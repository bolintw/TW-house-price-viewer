/**
 * Interactive Zero-Dependency SVG & Matrix Visualizations
 * Designed for Taiwan Real Price Registration (實價登錄) Floor/Unit Analysis.
 */

(function (global) {
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtSign(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(v)) return '-';
  const s = Number(v).toFixed(digits);
  return v > 0 ? `+${s}` : s;
}

/** Diverging color scale for floor delta: Teal (cheaper) <-> White <-> Terracotta (pricier) */
function deltaBgColor(delta, maxAbs = 2.5) {
  if (delta === null || delta === undefined || Number.isNaN(delta)) return '#F3F2EE';
  const norm = Math.max(-1, Math.min(1, delta / Math.max(0.8, maxAbs)));
  const mag = Math.abs(norm);
  if (mag < 0.06) return '#FAF9F6';
  if (norm < 0) {
    // Cool teal/emerald tint for lower-priced units
    const alpha = 0.12 + mag * 0.42;
    return `rgba(13, 148, 136, ${alpha.toFixed(3)})`;
  } else {
    // Warm terracotta/coral tint for higher-priced units
    const alpha = 0.12 + mag * 0.40;
    return `rgba(217, 79, 59, ${alpha.toFixed(3)})`;
  }
}

/** Sequential color scale for absolute unit/total prices */
function sequentialBgColor(val, minV, maxV) {
  if (val === null || val === undefined || maxV <= minV) return '#F5F4F0';
  const t = Math.max(0, Math.min(1, (val - minV) / (maxV - minV)));
  // Soft pale teal -> warm sand -> muted coral
  if (t < 0.5) {
    const k = t * 2;
    const r = Math.round(212 + (250 - 212) * k);
    const g = Math.round(238 + (246 - 238) * k);
    const b = Math.round(235 + (232 - 235) * k);
    return `rgb(${r},${g},${b})`;
  } else {
    const k = (t - 0.5) * 2;
    const r = Math.round(250 + (242 - 250) * k);
    const g = Math.round(246 + (192 - 246) * k);
    const b = Math.round(232 + (182 - 232) * k);
    return `rgb(${r},${g},${b})`;
  }
}

/** Shared floating tooltip manager */
function createTooltip() {
  let el = document.getElementById('chart-tooltip');
  if (!el) {
    el = document.createElement('div');
    el.id = 'chart-tooltip';
    el.className = 'chart-tooltip';
    document.body.appendChild(el);
  }
  return {
    show(html, evt) {
      el.innerHTML = html;
      el.classList.add('visible');
      this.move(evt);
    },
    showAvoidingRow(html, cellEl) {
      el.innerHTML = html;
      el.classList.add('visible');
      const cellRect = cellEl.getBoundingClientRect();
      const rowRect = cellEl.parentElement ? cellEl.parentElement.getBoundingClientRect() : cellRect;
      const ttRect = el.getBoundingClientRect();
      const gap = 8;
      let y = rowRect.bottom + gap;
      if (y + ttRect.height > window.innerHeight - 10) {
        y = rowRect.top - ttRect.height - gap;
      }
      let x = cellRect.left + cellRect.width / 2 - ttRect.width / 2;
      x = Math.max(10, Math.min(window.innerWidth - ttRect.width - 10, x));
      el.style.left = `${x}px`;
      el.style.top = `${Math.max(8, y)}px`;
    },
    move(evt) {
      const pad = 14;
      const rect = el.getBoundingClientRect();
      let x = evt.clientX + pad;
      let y = evt.clientY + pad;
      if (x + rect.width > window.innerWidth - 10) x = evt.clientX - rect.width - pad;
      if (y + rect.height > window.innerHeight - 10) y = evt.clientY - rect.height - pad;
      el.style.left = `${Math.max(8, x)}px`;
      el.style.top = `${Math.max(8, y)}px`;
    },
    hide() {
      el.classList.remove('visible');
    },
  };
}

/**
 * 1. ELEVATION FLOOR x UNIT HEATMAP MATRIX
 */
function renderElevationMatrix(container, analysis, opts) {
  const { colorMode = 'delta', showTooltip = true, onSelectRecord, onSelectUnitHeader, tooltip, highlightFloor = null } = opts;
  const { activeUnits, floorsDesc, cellMap, floorStatsMap, unitAnalysis, calibration, anomalies } = analysis;

  if (!activeUnits.length || !floorsDesc.length) {
    container.innerHTML = `<div class="empty-state">目前篩選條件下無符合的交易紀錄，請放寬篩選條件。</div>`;
    return;
  }

  const uaMap = new Map(unitAnalysis.map(u => [u.unit, u]));
  const anomalyFloors = new Map();
  for (const a of anomalies) {
    if (a.type === 'floor_jump' || a.type === 'floor_dip' || a.type === 'low_floor_premium') {
      if (!anomalyFloors.has(a.floor)) anomalyFloors.set(a.floor, a);
    }
  }

  // Compute color bounds
  const allCells = [];
  for (const fl of floorsDesc) {
    for (const u of activeUnits) {
      const c = cellMap.get(`${fl}|${u}`);
      if (c) allCells.push(c.primary);
    }
  }
  const maxAbsDelta = Math.max(1.8, ...allCells.map(r => Math.abs(r.floor_delta || 0)));
  const minAdj = Math.min(...allCells.map(r => r.adj_price));
  const maxAdj = Math.max(...allCells.map(r => r.adj_price));
  const minRaw = Math.min(...allCells.map(r => r.unit_price));
  const maxRaw = Math.max(...allCells.map(r => r.unit_price));
  const minTot = Math.min(...allCells.map(r => r.total_price));
  const maxTot = Math.max(...allCells.map(r => r.total_price));
  const minEstTot = Math.min(...allCells.map(r => r.est_total_price ?? r.total_price));
  const maxEstTot = Math.max(...allCells.map(r => r.est_total_price ?? r.total_price));

  const legendHtml = colorMode === 'delta'
    ? `<div class="matrix-legend">
         <span><i class="swatch" style="background:rgba(13,148,136,0.48)"></i> 明顯偏低（-${maxAbsDelta.toFixed(1)}萬）</span>
         <span><i class="swatch" style="background:#FAF9F6;border:1px solid #DDD"></i> 同層基準附近</span>
         <span><i class="swatch" style="background:rgba(217,79,59,0.46)"></i> 明顯溢價（+${maxAbsDelta.toFixed(1)}萬）</span>
         <span class="legend-sep">|</span>
         <span class="tag-pill cap">封頂</span> 總價近豪宅線
         <span class="tag-pill rough">毛胚</span> 毛胚屋
         <span class="tag-pill car2">2車位</span> 雙車位（含藍邊標示）
       </div>`
    : `<div class="matrix-legend">
         <span><i class="swatch" style="background:rgb(212,238,235)"></i> 較低</span>
         <span><i class="swatch" style="background:rgb(250,246,232)"></i> 中段</span>
         <span><i class="swatch" style="background:rgb(242,192,182)"></i> 較高</span>
         <span class="legend-sep">|</span>
         <span class="tag-pill car2">2車位</span> 雙車位戶（左側藍線標示，總價含多車位）
         <span class="legend-sep">|</span>
         <span>點擊任意戶別格子可展開預售／實測交屋完整明細</span>
       </div>`;

  let html = `${legendHtml}<div class="matrix-scroll"><table class="elevation-table"><thead><tr>`;
  html += `<th class="col-floor">樓層</th>`;
  for (const u of activeUnits) {
    const ua = uaMap.get(u);
    const doorStr = ua?.door ? `<span class="th-door">${escapeHtml(ua.door)}</span>` : '';
    const areaStr = ua?.avgHouseArea ? `<span class="th-meta">${ua.avgHouseArea}坪</span>` : '';
    html += `<th class="col-unit col-unit-clickable" data-unit="${escapeHtml(u)}" title="點擊查看 ${escapeHtml(u)} 過往交易走勢圖">
      <div class="th-unit-title"><span class="unit-dot" style="background:${ua?.color || '#0F6B6E'}"></span>${escapeHtml(u)} ${doorStr}</div>
      <div class="th-unit-sub">${areaStr} <span class="th-trend-hint">走勢↗</span></div>
    </th>`;
  }
  html += `<th class="col-summary">同層基準 / 價差</th></tr></thead><tbody>`;

  for (const fl of floorsDesc) {
    const fs = floorStatsMap.get(fl);
    const anom = anomalyFloors.get(fl);
    const isHighlighted = highlightFloor === fl;
    html += `<tr data-floor="${fl}" class="${isHighlighted ? 'row-highlight' : ''}">`;
    html += `<td class="cell-floor">
      <div class="floor-label">${fl}F${anom ? `<span class="anom-dot ${anom.type}" title="${escapeHtml(anom.title)}"></span>` : ''}</div>
      ${anom ? `<div class="floor-anom-tag ${anom.type}">${anom.type === 'floor_jump' ? '跳漲' : anom.type === 'floor_dip' ? '折價' : '低高價'}</div>` : ''}
    </td>`;

    for (const u of activeUnits) {
      const entry = cellMap.get(`${fl}|${u}`);
      if (!entry) {
        html += `<td class="cell-empty" data-unit="${escapeHtml(u)}">—</td>`;
        continue;
      }
      const r = entry.primary;
      let bg = '#FAF9F6';
      let mainVal = '';
      let subBadge = '';

      if (colorMode === 'delta') {
        bg = deltaBgColor(r.floor_delta, maxAbsDelta);
        mainVal = `${r.adj_price.toFixed(1)}`;
        const dCls = r.floor_delta <= -0.15 ? 'neg' : (r.floor_delta >= 0.15 ? 'pos' : 'neu');
        subBadge = `<span class="cell-delta ${dCls}">${fmtSign(r.floor_delta, 1)}</span>`;
      } else if (colorMode === 'adj') {
        bg = sequentialBgColor(r.adj_price, minAdj, maxAdj);
        mainVal = `${r.adj_price.toFixed(1)}`;
        subBadge = calibration.mode !== 'none'
          ? `<span class="cell-delta neu">原 ${r.unit_price.toFixed(1)}</span>`
          : `<span class="cell-delta neu">${r.house_area || '-'}坪</span>`;
      } else if (colorMode === 'est_total') {
        const estT = r.est_total_price ?? Math.round(r.total_price);
        bg = sequentialBgColor(estT, minEstTot, maxEstTot);
        mainVal = `${estT.toLocaleString()}`;
        const carBadge = r.car_count >= 2 ? `<span class="cell-car-hi">${r.car_count}車</span> ` : (r.car_count === 0 ? '<span class="cell-car-zero">無車</span> ' : '');
        subBadge = `<span class="cell-delta neu">${carBadge}${(calibration.mode !== 'none' ? r.adj_price : r.unit_price).toFixed(1)}萬</span>`;
      } else if (colorMode === 'raw') {
        bg = sequentialBgColor(r.unit_price, minRaw, maxRaw);
        mainVal = `${r.unit_price.toFixed(1)}`;
        subBadge = `<span class="cell-delta neu">${r.total_price.toLocaleString()}萬</span>`;
      } else {
        bg = sequentialBgColor(r.total_price, minTot, maxTot);
        mainVal = `${Math.round(r.total_price).toLocaleString()}`;
        const carBadge = r.car_count >= 2 ? `<span class="cell-car-hi">${r.car_count}車</span> ` : (r.car_count === 0 ? '<span class="cell-car-zero">無車</span> ' : '');
        subBadge = `<span class="cell-delta neu">${carBadge}${r.adj_price.toFixed(1)}萬</span>`;
      }

      const tags = [];
      const effCarCount = Math.max(r.car_count || 0, r.handover?.car_count || 0);
      if (effCarCount >= 2) tags.push(`<span class="micro-tag car2">${effCarCount}車位</span>`);
      else if (effCarCount === 0) tags.push('<span class="micro-tag car0">無車</span>');
      if (r.near_luxury_cap) tags.push('<span class="micro-tag cap">封頂</span>');
      if (r.rough_shell) tags.push('<span class="micro-tag rough">毛胚</span>');
      if (r.car_restored) tags.push('<span class="micro-tag" style="background:#E6F4F3;color:#0F6B6E" title="已依該戶車位面積智慧還原純房屋單價">還原</span>');
      else if (r.car_unsplit) tags.push('<span class="micro-tag rough" title="含車位但未拆車位價，單價可能偏低">未拆車</span>');
      if (r.record_type === 'resale') tags.push('<span class="micro-tag resale">轉售</span>');
      if (r.is_related_party) tags.push('<span class="micro-tag cancel">親友</span>');
      if (r.cancelled) tags.push('<span class="micro-tag cancel">解約</span>');
      if (entry.all.length > 1) tags.push(`<span class="micro-tag multi">×${entry.all.length}</span>`);

      const multiCarCls = effCarCount >= 2 ? 'has-multi-car' : '';
      html += `<td class="cell-data ${r.cancelled ? 'is-cancelled' : ''} ${multiCarCls}"
        style="background:${bg}"
        data-floor="${fl}"
        data-unit="${escapeHtml(u)}"
        data-key="${fl}|${escapeHtml(u)}">
        <div class="cell-top">
          <span class="cell-price">${mainVal}</span>
          ${subBadge}
        </div>
        <div class="cell-bottom">
          <span class="cell-date">${escapeHtml(r.ym)}</span>
          <span class="cell-tags">${tags.join('')}</span>
        </div>
      </td>`;
    }

    html += `<td class="cell-summary">
      <div class="sum-base">${fs?.baseline != null ? fs.baseline.toFixed(1) : '-'} <small>萬</small></div>
      <div class="sum-spread">${fs?.spread > 0 ? `差 ${fs.spread.toFixed(1)}萬` : '單戶'}</div>
    </td>`;
    html += `</tr>`;
  }

  // Footer summary row
  html += `</tbody><tfoot><tr class="footer-row">`;
  html += `<td class="cell-floor">各戶均差</td>`;
  for (const u of activeUnits) {
    const ua = uaMap.get(u);
    const dCls = ua.meanDelta <= -0.2 ? 'neg' : (ua.meanDelta >= 0.2 ? 'pos' : 'neu');
    html += `<td class="cell-footer" data-unit="${escapeHtml(u)}">
      <div class="foot-delta ${dCls}">${fmtSign(ua.meanDelta, 2)} <small>萬/坪</small></div>
      <div class="foot-sub">低層 ${fmtSign(ua.lowMeanDelta, 1)} ｜ 高層 ${fmtSign(ua.highMeanDelta, 1)}</div>
      <div class="foot-sub">${ua.belowRatio}% 層低於基準</div>
    </td>`;
  }
  html += `<td class="cell-summary"><div class="sum-base">均 ${analysis.kpis.avgAdj ?? '-'}</div><div class="sum-spread">共 ${analysis.kpis.count} 戶</div></td>`;
  html += `</tr></tfoot></table></div>`;

  container.innerHTML = html;

  // Bind column header clicks + cell hover highlight & tooltips + click drawer
  const table = container.querySelector('.elevation-table');
  if (onSelectUnitHeader) {
    table.querySelectorAll('th.col-unit-clickable').forEach(th => {
      th.addEventListener('click', () => onSelectUnitHeader(th.dataset.unit));
    });
  }
  const cells = table.querySelectorAll('.cell-data');
  cells.forEach(td => {
    td.addEventListener('mouseenter', (evt) => {
      const key = td.dataset.key;
      const u = td.dataset.unit;
      const entry = cellMap.get(key);
      if (!entry) return;
      table.querySelectorAll(`th[data-unit="${CSS.escape(u)}"], td[data-unit="${CSS.escape(u)}"]`)
        .forEach(el => el.classList.add('col-hover'));
      td.parentElement.classList.add('row-hover');

      if (showTooltip) {
        const r = entry.primary;
        const timeStr = calibration.mode !== 'none'
          ? `<div class="tt-row"><span>時間校正調整</span><b>${fmtSign(r.time_delta, 2)} 萬/坪 (${fmtSign(r.time_delta_pct, 1)}%)</b></div>`
          : '';
        const hoStr = r.handover
          ? `<div class="tt-note">已交屋實測：${r.handover.unit_price} 萬/坪（實測 ${r.handover.total_area} 坪${r.handover.extra_car_added ? '，交屋加購第2車位' : ''}）</div>`
          : '';
        const restoredStr = r.car_restored
          ? `<div class="tt-note">智慧拆車位：實登未拆 ${r.raw_moi_unit_price.toFixed(2)} → 純屋 ${r.unit_price.toFixed(2)} 萬/坪（扣估車位 ${r.est_car_price_tx} 萬）</div>`
          : '';
        const carCountLabel = r.car_count >= 2 ? `【${r.car_count} 車位】` : (r.car_count === 0 ? '【無車位】' : '1 車位');
        const estTotStr = calibration.mode !== 'none' && r.est_total_price
          ? `<div class="tt-row"><span>預估基準日總價</span><b class="tt-hi">${r.est_total_price.toLocaleString()} 萬（含${r.car_count}車 ${r.est_car_price} 萬，${fmtSign(r.est_total_delta, 0)} 萬）</b></div>`
          : '';
        tooltip.showAvoidingRow(`
          <div class="tt-title">${escapeHtml(r.unit)} ${r.floor}F ${r.door ? `(${escapeHtml(r.door)})` : ''} ${r.car_count >= 2 ? `<span style="color:#A5B4FC;font-size:11.5px;">· ${r.car_count}車位</span>` : ''}</div>
          <div class="tt-row"><span>校正後單價</span><b class="tt-hi">${r.adj_price.toFixed(2)} 萬/坪</b></div>
          ${estTotStr}
          <div class="tt-row"><span>原始成交單價</span><b>${r.unit_price.toFixed(2)} 萬/坪</b></div>
          ${timeStr}
          <div class="tt-row"><span>同樓層價差</span><b class="${r.floor_delta < 0 ? 'tt-neg' : 'tt-pos'}">${fmtSign(r.floor_delta, 2)} 萬/坪 (${fmtSign(r.floor_delta_pct, 1)}%)</b></div>
          <div class="tt-row"><span>原成交總價 / 車位</span><b>${r.total_price.toLocaleString()} 萬（${carCountLabel} ${r.car_price ? r.car_price + ' 萬' : '未拆'}）</b></div>
          <div class="tt-row"><span>房屋面積 / 主建比</span><b>${r.house_area ?? '-'} 坪 / ${r.main_ratio ?? '-'}%</b></div>
          <div class="tt-row"><span>交易日期</span><b>${escapeHtml(r.date_roc)}</b></div>
          ${restoredStr}
          ${r.note ? `<div class="tt-note">備註：${escapeHtml(r.note)}</div>` : ''}
          ${hoStr}
          <div class="tt-hint">點擊查看完整明細</div>
        `, td);
      }
    });
    td.addEventListener('mouseleave', () => {
      table.querySelectorAll('.col-hover').forEach(el => el.classList.remove('col-hover'));
      td.parentElement.classList.remove('row-hover');
      tooltip.hide();
    });
    td.addEventListener('click', () => {
      const entry = cellMap.get(td.dataset.key);
      if (entry && onSelectRecord) onSelectRecord(entry);
    });
  });
}

/**
 * 2. UNIT PRICE DIFFERENTIAL HORIZONTAL BAR + LOW/HIGH FLOOR SPLIT CHART
 */
function renderUnitDiffChart(container, analysis, opts) {
  const { tooltip, onToggleUnit } = opts;
  const units = [...analysis.unitAnalysis].sort((a, b) => a.meanDelta - b.meanDelta);
  if (!units.length) {
    container.innerHTML = `<div class="empty-state">無可比較的戶別資料</div>`;
    return;
  }

  const maxAbs = Math.max(
    1.5,
    ...units.flatMap(u => [Math.abs(u.meanDelta), Math.abs(u.lowMeanDelta ?? 0), Math.abs(u.highMeanDelta ?? 0)])
  ) * 1.15;

  const rowH = 54;
  const padT = 36, padB = 34, padL = 108, padR = 195;
  const W = 780;
  const H = padT + units.length * rowH + padB;
  const plotW = W - padL - padR;
  const xOf = (val) => padL + ((val + maxAbs) / (2 * maxAbs)) * plotW;
  const xZero = xOf(0);

  // Ticks
  const step = maxAbs <= 2 ? 0.5 : (maxAbs <= 4 ? 1 : 2);
  const ticks = [];
  for (let v = -Math.floor(maxAbs / step) * step; v <= maxAbs; v += step) {
    ticks.push(Number(v.toFixed(1)));
  }

  let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart" role="img" aria-label="各戶別同樓層價差對比">`;

  // Grid lines & top axis labels
  for (const t of ticks) {
    const x = xOf(t);
    const isZero = Math.abs(t) < 1e-6;
    svg += `<line x1="${x}" y1="${padT - 8}" x2="${x}" y2="${H - padB}" stroke="${isZero ? '#5F6672' : '#E6E4DD'}" stroke-width="${isZero ? 1.5 : 1}" stroke-dasharray="${isZero ? '' : '3,3'}"/>`;
    svg += `<text x="${x}" y="${padT - 14}" text-anchor="middle" class="axis-label">${t === 0 ? '基準 0' : `${t > 0 ? '+' : ''}${t}萬`}</text>`;
  }

  // Rows
  units.forEach((u, i) => {
    const cy = padT + i * rowH + rowH / 2;
    const xBar = xOf(u.meanDelta);
    const bx = Math.min(xZero, xBar);
    const bw = Math.max(2, Math.abs(xBar - xZero));
    const barColor = u.meanDelta <= -0.15 ? '#0D9488' : (u.meanDelta >= 0.15 ? '#D94F3B' : '#94A3B8');

    // Subtle row stripe
    if (i % 2 === 1) {
      svg += `<rect x="0" y="${padT + i * rowH}" width="${W}" height="${rowH}" fill="#FAFAF8"/>`;
    }

    // Unit label on left
    svg += `<g class="unit-bar-row" data-unit="${escapeHtml(u.unit)}">`;
    svg += `<circle cx="16" cy="${cy - 6}" r="5" fill="${u.color}"/>`;
    svg += `<text x="27" y="${cy - 2}" class="bar-unit-name">${escapeHtml(u.unit)}</text>`;
    svg += `<text x="27" y="${cy + 14}" class="bar-unit-sub">${u.door ? escapeHtml(u.door) + ' · ' : ''}${u.avgHouseArea}坪</text>`;

    // Connector line between low-floor and high-floor means
    if (u.lowMeanDelta !== null && u.highMeanDelta !== null) {
      svg += `<line x1="${xOf(u.lowMeanDelta)}" y1="${cy}" x2="${xOf(u.highMeanDelta)}" y2="${cy}" stroke="#94A3B8" stroke-width="2" stroke-dasharray="2,2"/>`;
    }

    // Main average bar
    svg += `<rect x="${bx}" y="${cy - 10}" width="${bw}" height="20" rx="4" fill="${barColor}" opacity="0.82"/>`;

    // Low-floor & High-floor split markers
    if (u.lowMeanDelta !== null) {
      svg += `<circle cx="${xOf(u.lowMeanDelta)}" cy="${cy}" r="5" fill="#FFFFFF" stroke="#2E5FA8" stroke-width="2.2"/>`;
    }
    if (u.highMeanDelta !== null) {
      const hx = xOf(u.highMeanDelta);
      svg += `<polygon points="${hx},${cy - 6} ${hx + 6},${cy} ${hx},${cy + 6} ${hx - 6},${cy}" fill="#D97706" stroke="#FFFFFF" stroke-width="1.2"/>`;
    }

    // Value + Verdict on right
    const valColor = u.meanDelta <= -0.15 ? '#0F766E' : (u.meanDelta >= 0.15 ? '#B91C1C' : '#475569');
    svg += `<text x="${W - padR + 12}" y="${cy - 3}" class="bar-val" fill="${valColor}">${fmtSign(u.meanDelta, 2)} 萬/坪 <tspan class="bar-pct">(${fmtSign(u.meanDeltaPct, 1)}%)</tspan></text>`;
    svg += `<text x="${W - padR + 12}" y="${cy + 14}" class="bar-verdict">${escapeHtml(u.verdict)}</text>`;

    // Transparent hover hit area
    svg += `<rect x="0" y="${padT + i * rowH}" width="${W}" height="${rowH}" fill="transparent" class="hit-row" data-unit="${escapeHtml(u.unit)}"/>`;
    svg += `</g>`;
  });

  // Legend at bottom
  const ly = H - 10;
  svg += `<g transform="translate(${padL}, ${ly})">
    <rect x="0" y="-9" width="14" height="10" rx="2" fill="#0D9488" opacity="0.82"/>
    <text x="18" y="0" class="legend-text">全樓層均差（低於基準）</text>
    <rect x="155" y="-9" width="14" height="10" rx="2" fill="#D94F3B" opacity="0.82"/>
    <text x="173" y="0" class="legend-text">全樓層均差（高於基準）</text>
    <circle cx="318" cy="-4" r="4.5" fill="#FFF" stroke="#2E5FA8" stroke-width="2"/>
    <text x="328" y="0" class="legend-text">低樓層 (≤${analysis.midFloor}F)</text>
    <polygon points="434,-9 439,-4 434,1 429,-4" fill="#D97706"/>
    <text x="444" y="0" class="legend-text">高樓層 (>${analysis.midFloor}F)</text>
  </g>`;

  svg += `</svg>`;
  container.innerHTML = svg;

  const uaMap = new Map(units.map(u => [u.unit, u]));
  container.querySelectorAll('.hit-row').forEach(rect => {
    rect.addEventListener('mouseenter', (evt) => {
      const u = uaMap.get(rect.dataset.unit);
      if (!u) return;
      tooltip.show(`
        <div class="tt-title">${escapeHtml(u.unit)} ${u.door ? `(${escapeHtml(u.door)})` : ''}</div>
        <div class="tt-row"><span>全樓層平均價差</span><b>${fmtSign(u.meanDelta, 2)} 萬/坪 (${fmtSign(u.meanDeltaPct, 1)}%)</b></div>
        <div class="tt-row"><span>中位數價差</span><b>${fmtSign(u.medianDelta, 2)} 萬/坪</b></div>
        <div class="tt-row"><span>低樓層 (≤${analysis.midFloor}F)</span><b>${fmtSign(u.lowMeanDelta, 2)} 萬/坪</b></div>
        <div class="tt-row"><span>高樓層 (>${analysis.midFloor}F)</span><b>${fmtSign(u.highMeanDelta, 2)} 萬/坪</b></div>
        <div class="tt-row"><span>低於同層基準比例</span><b>${u.belowRatio}% (${u.belowCount}/${u.comparedCount} 層)</b></div>
        <div class="tt-row"><span>平均房屋面積 / 主建</span><b>${u.avgHouseArea} 坪 / ${u.avgMainRatio}%</b></div>
        <div class="tt-row"><span>總價範圍</span><b>${u.minTotalPrice.toLocaleString()} ～ ${u.maxTotalPrice.toLocaleString()} 萬</b></div>
        <div class="tt-note">診斷：${escapeHtml(u.verdict)}</div>
      `, evt);
    });
    rect.addEventListener('mousemove', (evt) => tooltip.move(evt));
    rect.addEventListener('mouseleave', () => tooltip.hide());
    if (onToggleUnit) {
      rect.style.cursor = 'pointer';
      rect.addEventListener('click', () => onToggleUnit(rect.dataset.unit));
    }
  });
}

/**
 * 3. MULTI-SERIES LINE CHART BY FLOOR (Used for both Floor Trajectory & Floor-by-Floor Unit Delta)
 */
function renderFloorLineChart(container, analysis, opts) {
  const {
    metric = 'adj', // 'adj' | 'raw' | 'delta' | 'step'
    focusedUnit = null,
    onFocusUnit,
    onSelectRecord,
    tooltip,
  } = opts;
  const { floorsAsc, unitAnalysis, anomalies, cellMap } = analysis;

  if (!floorsAsc.length || !unitAnalysis.length) {
    container.innerHTML = `<div class="empty-state">無足夠樓層資料可繪製走勢圖</div>`;
    return;
  }

  // Build series per unit
  const series = unitAnalysis.map(ua => {
    const pts = [];
    const rawPts = ua.floorSeries;
    for (let i = 0; i < rawPts.length; i++) {
      const p = rawPts[i];
      let val = null;
      if (metric === 'adj') val = p.adj_price;
      else if (metric === 'raw') val = p.raw_price;
      else if (metric === 'delta') val = p.floor_delta;
      else if (metric === 'step') {
        if (i > 0 && p.floor - rawPts[i - 1].floor === 1) {
          val = Number((p.adj_price - rawPts[i - 1].adj_price).toFixed(2));
        }
      }
      if (val !== null && val !== undefined) {
        pts.push({ floor: p.floor, value: val, record: p.record });
      }
    }
    return { unit: ua.unit, door: ua.door, color: ua.color, points: pts };
  });

  const allVals = series.flatMap(s => s.points.map(p => p.value));
  if (!allVals.length) {
    container.innerHTML = `<div class="empty-state">目前模式無足夠相鄰樓層資料</div>`;
    return;
  }

  let yMin = Math.min(...allVals);
  let yMax = Math.max(...allVals);
  if (metric === 'delta' || metric === 'step') {
    const m = Math.max(1.2, Math.abs(yMin), Math.abs(yMax)) * 1.15;
    yMin = -m;
    yMax = m;
  } else {
    const pad = Math.max(0.8, (yMax - yMin) * 0.14);
    yMin = Math.floor((yMin - pad) * 2) / 2;
    yMax = Math.ceil((yMax + pad) * 2) / 2;
  }

  const minFl = floorsAsc[0];
  const maxFl = floorsAsc[floorsAsc.length - 1];
  const flSpan = Math.max(1, maxFl - minFl);

  const W = 820, H = 370;
  const padT = 26, padR = 26, padB = 42, padL = 56;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const xOf = (fl) => padL + ((fl - minFl) / flSpan) * plotW;
  const yOf = (v) => padT + (1 - (v - yMin) / Math.max(1e-6, yMax - yMin)) * plotH;

  // Interactive Legend HTML above SVG
  let legendHtml = `<div class="chart-legend-bar">`;
  for (const s of series) {
    const isDim = focusedUnit && focusedUnit !== s.unit;
    const isAct = focusedUnit === s.unit;
    legendHtml += `<button class="legend-chip ${isAct ? 'active' : ''} ${isDim ? 'dimmed' : ''}" data-unit="${escapeHtml(s.unit)}">
      <span class="unit-dot" style="background:${s.color}"></span>
      ${escapeHtml(s.unit)}${s.door ? ` <small>${escapeHtml(s.door)}</small>` : ''}
    </button>`;
  }
  if (focusedUnit) {
    legendHtml += `<button class="legend-chip reset-chip" data-unit="">顯示全部</button>`;
  }
  legendHtml += `</div>`;

  let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart">`;

  // Highlight special anomaly floors in background
  const specialFloors = anomalies.filter(a => a.type === 'floor_jump' || a.type === 'floor_dip' || a.type === 'low_floor_premium');
  const seenSpecial = new Set();
  for (const a of specialFloors) {
    if (seenSpecial.has(a.floor) || a.floor < minFl || a.floor > maxFl) continue;
    seenSpecial.add(a.floor);
    const x = xOf(a.floor);
    const col = a.type === 'floor_jump' ? '#D97706' : (a.type === 'floor_dip' ? '#0D9488' : '#7A4E9D');
    svg += `<rect x="${x - 10}" y="${padT}" width="20" height="${plotH}" fill="${col}" opacity="0.08" rx="3"/>`;
    svg += `<text x="${x}" y="${padT - 8}" text-anchor="middle" class="anom-band-label" fill="${col}">${a.floor}F ${a.type === 'floor_jump' ? '跳漲' : a.type === 'floor_dip' ? '折價' : '露台?'}</text>`;
  }

  // Horizontal Y grid lines
  const ySteps = 5;
  for (let i = 0; i <= ySteps; i++) {
    const val = yMin + ((yMax - yMin) * i) / ySteps;
    const y = yOf(val);
    svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#ECEAE4" stroke-width="1"/>`;
    svg += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" class="axis-label">${val.toFixed(1)}</text>`;
  }
  if (metric === 'delta' || metric === 'step') {
    const y0 = yOf(0);
    svg += `<line x1="${padL}" y1="${y0}" x2="${W - padR}" y2="${y0}" stroke="#5F6672" stroke-width="1.4" stroke-dasharray="4,3"/>`;
  }

  // Vertical X floor ticks
  const flTickStep = flSpan > 24 ? 2 : 1;
  for (let fl = minFl; fl <= maxFl; fl += flTickStep) {
    const x = xOf(fl);
    svg += `<line x1="${x}" y1="${padT}" x2="${x}" y2="${H - padB}" stroke="#F3F2EE" stroke-width="1"/>`;
    svg += `<text x="${x}" y="${H - padB + 18}" text-anchor="middle" class="axis-label">${fl}F</text>`;
  }
  svg += `<text x="${padL - 38}" y="${padT + plotH / 2}" text-anchor="middle" transform="rotate(-90 ${padL - 38} ${padT + plotH / 2})" class="axis-title">${
    metric === 'delta' ? '相對同層基準 (萬/坪)' : metric === 'step' ? '較下一層漲跌 (萬/坪)' : '單價 (萬/坪)'
  }</text>`;

  // Hover crosshair line (updated dynamically)
  svg += `<line class="crosshair-line" x1="${padL}" y1="${padT}" x2="${padL}" y2="${H - padB}" stroke="#94A3B8" stroke-width="1.2" stroke-dasharray="3,3" opacity="0"/>`;

  // Draw series lines (dimmed first, focused on top)
  const orderedSeries = [...series].sort((a, b) => (a.unit === focusedUnit ? 1 : b.unit === focusedUnit ? -1 : 0));
  for (const s of orderedSeries) {
    if (!s.points.length) continue;
    const isDim = focusedUnit && focusedUnit !== s.unit;
    const isAct = focusedUnit === s.unit;
    const opacity = isDim ? 0.16 : 0.94;
    const sw = isAct ? 3.2 : 2.2;

    const pathD = s.points.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(p.floor).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ');
    svg += `<path d="${pathD}" fill="none" stroke="${s.color}" stroke-width="${sw}" opacity="${opacity}" stroke-linejoin="round" stroke-linecap="round"/>`;

    for (const p of s.points) {
      const cx = xOf(p.floor);
      const cy = yOf(p.value);
      const isCap = p.record.near_luxury_cap;
      svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${isAct ? 4.5 : 3.4}"
        fill="${isCap ? '#FFFFFF' : s.color}" stroke="${s.color}" stroke-width="${isCap ? 2.2 : 1.2}"
        opacity="${opacity}" class="pt-dot"
        data-floor="${p.floor}" data-unit="${escapeHtml(s.unit)}"/>`;
    }
  }

  // Interactive column hit zones per floor for smooth crosshair hover
  const colW = plotW / Math.max(1, flSpan);
  for (const fl of floorsAsc) {
    const x = xOf(fl);
    svg += `<rect x="${Math.max(padL, x - colW / 2)}" y="${padT}" width="${colW}" height="${plotH}" fill="transparent" class="floor-hover-col" data-floor="${fl}"/>`;
  }

  svg += `</svg>`;
  container.innerHTML = legendHtml + svg;

  // Legend click handlers
  container.querySelectorAll('.legend-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const u = btn.dataset.unit;
      if (onFocusUnit) onFocusUnit(focusedUnit === u ? null : (u || null));
    });
  });

  // Floor hover crosshair + tooltip
  const crosshair = container.querySelector('.crosshair-line');
  container.querySelectorAll('.floor-hover-col').forEach(rect => {
    rect.addEventListener('mouseenter', (evt) => {
      const fl = Number(rect.dataset.floor);
      const x = xOf(fl);
      crosshair.setAttribute('x1', x);
      crosshair.setAttribute('x2', x);
      crosshair.setAttribute('opacity', '1');

      const items = series
        .map(s => {
          const pt = s.points.find(p => p.floor === fl);
          return pt ? { ...s, pt } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.pt.value - a.pt.value);

      if (!items.length) return;
      const rowsHtml = items.map(it => {
        const valStr = (metric === 'delta' || metric === 'step')
          ? `${fmtSign(it.pt.value, 2)} 萬/坪`
          : `${it.pt.value.toFixed(2)} 萬/坪`;
        const extra = it.pt.record.near_luxury_cap ? ' [封頂]' : (it.pt.record.rough_shell ? ' [毛胚]' : '');
        return `<div class="tt-row">
          <span><i class="unit-dot-sm" style="background:${it.color}"></i> ${escapeHtml(it.unit)}${extra}</span>
          <b>${valStr}</b>
        </div>`;
      }).join('');

      const spread = items.length >= 2 ? (items[0].pt.value - items[items.length - 1].pt.value).toFixed(2) : null;
      tooltip.show(`
        <div class="tt-title">${fl}F 各戶別對照</div>
        ${rowsHtml}
        ${spread !== null && metric !== 'step' ? `<div class="tt-note">同層最高與最低差：${spread} 萬/坪</div>` : ''}
      `, evt);
    });
    rect.addEventListener('mousemove', (evt) => tooltip.move(evt));
    rect.addEventListener('mouseleave', () => {
      crosshair.setAttribute('opacity', '0');
      tooltip.hide();
    });
    rect.addEventListener('click', () => {
      const fl = Number(rect.dataset.floor);
      const targetU = focusedUnit || series[0]?.unit;
      const entry = targetU ? cellMap.get(`${fl}|${targetU}`) : null;
      if (entry && onSelectRecord) onSelectRecord(entry);
    });
  });
}

/**
 * 4. HEDONIC PURE FLOOR EFFECT BAR/AREA CURVE
 */
function renderHedonicFloorCurve(container, analysis, opts) {
  const { tooltip } = opts;
  const pts = analysis.floorStats.filter(f => f.hedonicFloorPct !== null);
  if (pts.length < 3) {
    container.innerHTML = `<div class="empty-state">樓層數不足以估算純樓層溢價曲線</div>`;
    return;
  }

  const W = 820, H = 220;
  const padT = 20, padR = 24, padB = 36, padL = 56;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = pts.map(p => p.hedonicFloorPct);
  const yMin = Math.min(-1, Math.floor(Math.min(...vals) - 0.8));
  const yMax = Math.max(1, Math.ceil(Math.max(...vals) + 0.8));
  const xStep = plotW / pts.length;
  const xOf = (i) => padL + (i + 0.5) * xStep;
  const yOf = (v) => padT + (1 - (v - yMin) / Math.max(1e-6, yMax - yMin)) * plotH;
  const yZero = yOf(0);

  let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart">`;
  for (let i = 0; i <= 4; i++) {
    const v = yMin + ((yMax - yMin) * i) / 4;
    const y = yOf(v);
    svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#ECEAE4" stroke-width="1"/>`;
    svg += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" class="axis-label">${v > 0 ? '+' : ''}${v.toFixed(1)}%</text>`;
  }
  svg += `<line x1="${padL}" y1="${yZero}" x2="${W - padR}" y2="${yZero}" stroke="#64748B" stroke-width="1.2" stroke-dasharray="3,3"/>`;

  // Bars + connecting line
  const barW = Math.max(8, Math.min(26, xStep * 0.56));
  pts.forEach((p, i) => {
    const cx = xOf(i);
    const cy = yOf(p.hedonicFloorPct);
    const by = Math.min(cy, yZero);
    const bh = Math.max(1.5, Math.abs(cy - yZero));
    const fill = p.hedonicFloorPct < 0 ? '#0D9488' : '#D95F3B';
    svg += `<rect x="${cx - barW / 2}" y="${by}" width="${barW}" height="${bh}" rx="3" fill="${fill}" opacity="0.72" class="hf-bar" data-idx="${i}"/>`;
    if (pts.length <= 25 || i % 2 === 0) {
      svg += `<text x="${cx}" y="${H - padB + 16}" text-anchor="middle" class="axis-label">${p.floor}F</text>`;
    }
  });

  const lineD = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.hedonicFloorPct).toFixed(1)}`).join(' ');
  svg += `<path d="${lineD}" fill="none" stroke="#1E293B" stroke-width="2" opacity="0.75"/>`;
  svg += `</svg>`;
  container.innerHTML = svg;

  container.querySelectorAll('.hf-bar').forEach(bar => {
    bar.addEventListener('mouseenter', (evt) => {
      const p = pts[Number(bar.dataset.idx)];
      tooltip.show(`
        <div class="tt-title">${p.floor}F 純樓層效應（相對中位樓層）</div>
        <div class="tt-row"><span>聯合迴歸樓層溢折價</span><b>${fmtSign(p.hedonicFloorPct, 2)}%</b></div>
        <div class="tt-row"><span>較下一層平均跳幅</span><b>${p.stepFromPrev != null ? fmtSign(p.stepFromPrev, 2) + ' 萬/坪' : '-'}</b></div>
        <div class="tt-row"><span>偏離上下相鄰層趨勢</span><b>${p.neighborDev != null ? fmtSign(p.neighborDev, 2) + ' 萬/坪' : '-'}</b></div>
      `, evt);
    });
    bar.addEventListener('mousemove', (evt) => tooltip.move(evt));
    bar.addEventListener('mouseleave', () => tooltip.hide());
  });
}

/**
 * 5. TIME APPRECIATION CURVE & SCATTER PLOT
 */
function renderTimeCalibrationChart(container, analysis, opts) {
  const { tooltip, onSelectRecord } = opts;
  const { records, calibration, allUnits, cellMap } = analysis;
  const curve = calibration.timeCurve || [];

  if (!records.length || !curve.length) {
    container.innerHTML = `<div class="empty-state">無交易日期資料</div>`;
    return;
  }

  const W = 840, H = 360;
  const padT = 28, padR = 54, padB = 46, padL = 56;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const parseMs = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    return Date.UTC(y, (m || 1) - 1, d || 1);
  };
  const allMs = records.map(r => parseMs(r.date));
  const minMs = Math.min(...allMs, curve[0].midMs);
  const maxMs = Math.max(...allMs, curve[curve.length - 1].midMs);
  const spanMs = Math.max(86400 * 1000, maxMs - minMs);

  const allPrices = [
    ...records.map(r => r.unit_price),
    ...curve.map(c => c.modelPrice).filter(Boolean),
    ...curve.map(c => c.rawAvg).filter(Boolean),
  ];
  const yMin = Math.floor((Math.min(...allPrices) - 1.2) * 2) / 2;
  const yMax = Math.ceil((Math.max(...allPrices) + 1.2) * 2) / 2;

  const xOf = (ms) => padL + ((ms - minMs) / spanMs) * plotW;
  const yOf = (v) => padT + (1 - (v - yMin) / Math.max(1e-6, yMax - yMin)) * plotH;
  const maxCnt = Math.max(1, ...curve.map(c => c.count));

  const colorMap = new Map(analysis.unitAnalysis.map(u => [u.unit, u.color]));

  let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart">`;

  // Horizontal grid
  for (let i = 0; i <= 5; i++) {
    const v = yMin + ((yMax - yMin) * i) / 5;
    const y = yOf(v);
    svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#ECEAE4" stroke-width="1"/>`;
    svg += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" class="axis-label">${v.toFixed(1)}</text>`;
  }

  // Monthly volume bars at bottom (max 18% of plotH)
  const barW = Math.max(6, Math.min(24, (plotW / Math.max(1, curve.length)) * 0.55));
  curve.forEach((bk, i) => {
    const x = xOf(bk.midMs);
    const bh = (bk.count / maxCnt) * (plotH * 0.18);
    if (bk.count > 0) {
      svg += `<rect x="${x - barW / 2}" y="${H - padB - bh}" width="${barW}" height="${bh}" rx="2" fill="#CBD5E1" opacity="0.55"/>`;
    }
    const labelEvery = curve.length > 16 ? Math.ceil(curve.length / 10) : (curve.length > 10 ? 2 : 1);
    if (i % labelEvery === 0 || i === curve.length - 1) {
      svg += `<text x="${x}" y="${H - padB + 18}" text-anchor="middle" class="axis-label">${escapeHtml(bk.label)}</text>`;
    }
  });

  // Reference date vertical line
  if (calibration.refDate) {
    const xRef = xOf(parseMs(calibration.refDate));
    svg += `<line x1="${xRef}" y1="${padT}" x2="${xRef}" y2="${H - padB}" stroke="#0F6B6E" stroke-width="1.4" stroke-dasharray="4,3"/>`;
    svg += `<text x="${Math.min(W - padR - 4, xRef)}" y="${padT - 8}" text-anchor="end" class="ref-date-label">校正基準日 ${escapeHtml(calibration.refDateRoc)}</text>`;
  }

  // Scatter dots of actual transactions (raw price!)
  records.forEach((r, idx) => {
    const cx = xOf(parseMs(r.date));
    const cy = yOf(r.unit_price);
    const col = colorMap.get(r.unit) || '#64748B';
    const isCap = r.near_luxury_cap;
    svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.2"
      fill="${isCap ? '#FFFFFF' : col}" stroke="${col}" stroke-width="${isCap ? 1.8 : 1}"
      opacity="${isCap ? 0.65 : 0.72}" class="time-dot" data-idx="${idx}"/>`;
  });

  // Naive raw monthly average (dashed slate line)
  const rawPts = curve.filter(c => c.rawAvg !== null);
  if (rawPts.length >= 2) {
    const rawD = rawPts.map((c, i) => `${i === 0 ? 'M' : 'L'}${xOf(c.midMs).toFixed(1)},${yOf(c.rawAvg).toFixed(1)}`).join(' ');
    svg += `<path d="${rawD}" fill="none" stroke="#94A3B8" stroke-width="2" stroke-dasharray="5,4"/>`;
  }

  // Pure Hedonic Time Trend Line (solid bold deep teal)
  if (curve.length >= 2) {
    const modD = curve.map((c, i) => `${i === 0 ? 'M' : 'L'}${xOf(c.midMs).toFixed(1)},${yOf(c.modelPrice).toFixed(1)}`).join(' ');
    svg += `<path d="${modD}" fill="none" stroke="#0F6B6E" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round"/>`;
    curve.forEach((c, i) => {
      const cx = xOf(c.midMs);
      const cy = yOf(c.modelPrice);
      svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4" fill="#FFFFFF" stroke="#0F6B6E" stroke-width="2.2" class="curve-pt" data-idx="${i}"/>`;
    });
  }

  svg += `<text x="${padL - 38}" y="${padT + plotH / 2}" text-anchor="middle" transform="rotate(-90 ${padL - 38} ${padT + plotH / 2})" class="axis-title">原始成交單價 (萬/坪)</text>`;
  svg += `</svg>`;

  const legend = `<div class="time-legend">
    <span><i class="line-swatch solid"></i> 純時間漲幅趨勢（已扣除樓層與戶別混雜）</span>
    <span><i class="line-swatch dashed"></i> 原始成交月均價（易受高樓層晚售拉高）</span>
    <span><i class="dot-swatch hollow"></i> 豪宅線總價封頂戶（空心圓）</span>
    <span><i class="bar-swatch"></i> 當月成交戶數</span>
  </div>`;

  container.innerHTML = legend + svg;

  // Tooltips for scatter points
  container.querySelectorAll('.time-dot').forEach(dot => {
    dot.addEventListener('mouseenter', (evt) => {
      const r = records[Number(dot.dataset.idx)];
      tooltip.show(`
        <div class="tt-title">${escapeHtml(r.unit)} ${r.floor}F（${escapeHtml(r.date_roc)}）</div>
        <div class="tt-row"><span>原始成交單價</span><b>${r.unit_price.toFixed(2)} 萬/坪</b></div>
        <div class="tt-row"><span>時間校正後單價</span><b class="tt-hi">${r.adj_price.toFixed(2)} 萬/坪</b></div>
        <div class="tt-row"><span>時間校正幅度</span><b>${fmtSign(r.time_delta, 2)} 萬/坪 (${fmtSign(r.time_delta_pct, 1)}%)</b></div>
        <div class="tt-row"><span>成交總價</span><b>${r.total_price.toLocaleString()} 萬</b></div>
        ${r.near_luxury_cap ? '<div class="tt-note">此戶總價近豪宅線封頂</div>' : ''}
      `, evt);
    });
    dot.addEventListener('mousemove', (evt) => tooltip.move(evt));
    dot.addEventListener('mouseleave', () => tooltip.hide());
    dot.addEventListener('click', () => {
      const r = records[Number(dot.dataset.idx)];
      const entry = cellMap.get(`${r.floor}|${r.unit}`);
      if (entry && onSelectRecord) onSelectRecord(entry);
    });
  });

  // Tooltips for curve knots
  container.querySelectorAll('.curve-pt').forEach(pt => {
    pt.addEventListener('mouseenter', (evt) => {
      const c = curve[Number(pt.dataset.idx)];
      tooltip.show(`
        <div class="tt-title">${escapeHtml(c.label)} 時間指數</div>
        <div class="tt-row"><span>純時間累計漲幅</span><b class="tt-hi">${fmtSign(c.indexPct, 2)}%</b></div>
        <div class="tt-row"><span>該期原始月均價</span><b>${c.rawAvg != null ? c.rawAvg.toFixed(2) + ' 萬/坪' : '無成交'}</b></div>
        <div class="tt-row"><span>該期成交戶數</span><b>${c.count} 戶</b></div>
      `, evt);
    });
    pt.addEventListener('mousemove', (evt) => tooltip.move(evt));
    pt.addEventListener('mouseleave', () => tooltip.hide());
  });
}

/**
 * 6. SINGLE SPECIFIC UNIT (UNIT + FLOOR) HISTORICAL TRANSACTION TIMELINE CHART
 */
function renderSingleUnitHistoryChart(container, historyRecs, analysis, opts) {
  const { tooltip } = opts;
  if (!historyRecs || !historyRecs.length) {
    container.innerHTML = `<div class="empty-state">查無此戶過往交易紀錄</div>`;
    return;
  }

  const cal = analysis.calibration;
  const parseMs = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    return Date.UTC(y, (m || 1) - 1, d || 1);
  };

  const sorted = [...historyRecs].sort((a, b) => a.date.localeCompare(b.date));
  const latestActive = [...sorted].reverse().find(r => !r.cancelled) || sorted[sorted.length - 1];

  // Build plotted points
  const pts = sorted.map(r => {
    const adj = cal.adjustRecord(r);
    return {
      ...r,
      ms: parseMs(r.date),
      adjPrice: Number(adj.adjPrice.toFixed(2)),
      timeDelta: Number(adj.timeDelta.toFixed(2)),
      tag: r.cancelled ? '已解約' : (r.record_type === 'resale' ? '成屋轉售' : (r.source === 'presale' ? '預售成交' : '成屋買賣')),
    };
  });

  const hasMultiDates = new Set(pts.map(p => p.date)).size >= 2;
  const refMs = cal.refDate ? parseMs(cal.refDate) : pts[pts.length - 1].ms;
  const showProjection = !hasMultiDates && cal.mode !== 'none' && Math.abs(refMs - pts[0].ms) > 15 * 86400 * 1000;

  // Build benchmark community curve anchored to first point if multi-date
  const benchmarkPts = [];
  if (hasMultiDates && cal.timeCurve && cal.timeCurve.length >= 2 && cal.mode !== 'none') {
    const first = pts[0];
    const firstAdj = cal.adjustRecord(first);
    // Anchor at first.unit_price on first.date: predicted(t) = first.unit_price * (factor(first) / factor(t))
    for (const bk of cal.timeCurve) {
      if (bk.midMs >= first.ms - 45 * 86400 * 1000 && bk.midMs <= pts[pts.length - 1].ms + 45 * 86400 * 1000) {
        const fakeRec = { date: `${bk.year}-${String(bk.month || ((bk.quarter - 1) * 3 + 2)).padStart(2, '0')}-15`, unit_price: 100 };
        const bkFactor = cal.adjustRecord(fakeRec).timeFactor;
        const estPrice = first.unit_price * (firstAdj.timeFactor / bkFactor);
        benchmarkPts.push({ ms: bk.midMs, price: estPrice, label: bk.label });
      }
    }
  }

  // Compute axis bounds
  const xVals = pts.map(p => p.ms);
  if (showProjection) xVals.push(refMs);
  if (benchmarkPts.length) xVals.push(...benchmarkPts.map(b => b.ms));
  let minMs = Math.min(...xVals);
  let maxMs = Math.max(...xVals);
  if (maxMs - minMs < 30 * 86400 * 1000) {
    minMs -= 30 * 86400 * 1000;
    maxMs += 30 * 86400 * 1000;
  } else {
    const xPad = (maxMs - minMs) * 0.14;
    minMs -= xPad;
    maxMs += xPad;
  }

  const yVals = pts.map(p => p.unit_price);
  if (showProjection) yVals.push(pts[0].adjPrice);
  if (latestActive.handover) yVals.push(latestActive.handover.unit_price);
  if (benchmarkPts.length) yVals.push(...benchmarkPts.map(b => b.price));
  const yMinRaw = Math.min(...yVals);
  const yMaxRaw = Math.max(...yVals);
  const yPad = Math.max(1.2, (yMaxRaw - yMinRaw) * 0.35);
  const yMin = Math.floor((yMinRaw - yPad) * 2) / 2;
  const yMax = Math.ceil((yMaxRaw + yPad) * 2) / 2;

  const W = 460, H = 215;
  const padT = 26, padR = 26, padB = 34, padL = 48;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xOf = (ms) => padL + ((ms - minMs) / Math.max(1, maxMs - minMs)) * plotW;
  const yOf = (v) => padT + (1 - (v - yMin) / Math.max(1e-6, yMax - yMin)) * plotH;

  let summaryHtml = '';
  if (hasMultiDates) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    const upDiff = last.unit_price - first.unit_price;
    const upPct = first.unit_price ? (upDiff / first.unit_price) * 100 : 0;
    const tpDiff = last.total_price - first.total_price;
    const days = Math.max(1, Math.round((last.ms - first.ms) / 86400000));
    const spanStr = days >= 365
      ? `${Math.floor(days / 365)}年${Math.round((days % 365) / 30)}個月`
      : `${Math.max(1, Math.round(days / 30.4))}個月`;
    summaryHtml = `<div class="drawer-mini-kpis">
      <div class="d-kpi"><span>歷次筆數</span><b>${pts.length} 筆</b></div>
      <div class="d-kpi"><span>單價變化</span><b class="${upDiff >= 0 ? 'txt-pos' : 'txt-neg'}">${fmtSign(upDiff, 2)} 萬 (${fmtSign(upPct, 1)}%)</b></div>
      <div class="d-kpi"><span>總價差 / 間隔</span><b>${fmtSign(tpDiff, 0)}萬 · ${spanStr}</b></div>
    </div>`;
  } else {
    const p0 = pts[0];
    summaryHtml = `<div class="drawer-info-banner">
      本戶目前僅有 <strong>1 筆</strong>實登交易（${escapeHtml(p0.date_roc)}，${p0.unit_price.toFixed(2)} 萬/坪${p0.handover ? `；交屋實測 ${p0.handover.unit_price.toFixed(2)} 萬/坪` : ''}）。${showProjection ? `虛線為依全社區漲幅推算至 ${escapeHtml(cal.refDateRoc)} 之校正走勢（${p0.adjPrice.toFixed(2)} 萬/坪）。` : ''}
    </div>`;
  }

  let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart">`;

  // Y grid
  for (let i = 0; i <= 4; i++) {
    const v = yMin + ((yMax - yMin) * i) / 4;
    const y = yOf(v);
    svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#ECEAE4" stroke-width="1"/>`;
    svg += `<text x="${padL - 7}" y="${y + 4}" text-anchor="end" class="axis-label">${v.toFixed(1)}</text>`;
  }

  // X ticks (3~4 date labels)
  for (let i = 0; i <= 3; i++) {
    const ms = minMs + ((maxMs - minMs) * i) / 3;
    const dt = new Date(ms);
    const lbl = `${dt.getUTCFullYear() - 1911}/${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
    const x = xOf(ms);
    svg += `<line x1="${x}" y1="${padT}" x2="${x}" y2="${H - padB}" stroke="#F3F2EE" stroke-width="1"/>`;
    svg += `<text x="${x}" y="${H - padB + 16}" text-anchor="middle" class="axis-label">${lbl}</text>`;
  }

  // Community benchmark dashed curve (when multi-date)
  if (benchmarkPts.length >= 2) {
    const bD = benchmarkPts.map((b, i) => `${i === 0 ? 'M' : 'L'}${xOf(b.ms).toFixed(1)},${yOf(b.price).toFixed(1)}`).join(' ');
    svg += `<path d="${bD}" fill="none" stroke="#94A3B8" stroke-width="1.8" stroke-dasharray="4,4"/>`;
  }

  // Projection line if single deal
  if (showProjection) {
    const p0 = pts[0];
    const x1 = xOf(p0.ms), y1 = yOf(p0.unit_price);
    const x2 = xOf(refMs), y2 = yOf(p0.adjPrice);
    svg += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#0F6B6E" stroke-width="2.2" stroke-dasharray="5,4"/>`;
    svg += `<circle cx="${x2}" cy="${y2}" r="4.5" fill="#FFFFFF" stroke="#0F6B6E" stroke-width="2.2"/>`;
    svg += `<text x="${x2}" y="${y2 - 9}" text-anchor="middle" class="axis-label" fill="#0F6B6E" font-weight="700">校正 ${p0.adjPrice.toFixed(1)}萬</text>`;
  }

  // Handover surveyed marker if present
  if (latestActive.handover) {
    const hx = xOf(parseMs(latestActive.date));
    const hy = yOf(latestActive.handover.unit_price);
    svg += `<polygon points="${hx},${hy - 5.5} ${hx + 5.5},${hy} ${hx},${hy + 5.5} ${hx - 5.5},${hy}" fill="#D97706" stroke="#FFFFFF" stroke-width="1.2"/>`;
    svg += `<text x="${hx + 8}" y="${hy + 4}" class="axis-label" fill="#B45309">實測 ${latestActive.handover.unit_price.toFixed(1)}</text>`;
  }

  // Actual transactions line
  if (pts.length >= 2) {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], b = pts[i];
      const isCancelSeg = a.cancelled || b.cancelled;
      svg += `<line x1="${xOf(a.ms)}" y1="${yOf(a.unit_price)}" x2="${xOf(b.ms)}" y2="${yOf(b.unit_price)}"
        stroke="${isCancelSeg ? '#D94F3B' : '#0F6B6E'}" stroke-width="2.6" ${isCancelSeg ? 'stroke-dasharray="4,3"' : ''}/>`;
    }
  }

  // Actual transaction points + labels
  pts.forEach((p, idx) => {
    const cx = xOf(p.ms);
    const cy = yOf(p.unit_price);
    const isCancel = p.cancelled;
    svg += `<circle cx="${cx}" cy="${cy}" r="5.5"
      fill="${isCancel ? '#FFFFFF' : '#0F6B6E'}"
      stroke="${isCancel ? '#D94F3B' : '#FFFFFF'}"
      stroke-width="2.2" class="su-pt" data-idx="${idx}" style="cursor:pointer"/>`;
    const anchor = idx === 0 && pts.length > 1 ? 'start' : (idx === pts.length - 1 && pts.length > 1 ? 'end' : 'middle');
    const lblY = cy < padT + 22 ? cy + 16 : cy - 10;
    svg += `<text x="${cx}" y="${lblY}" text-anchor="${anchor}" class="axis-label" fill="${isCancel ? '#B91C1C' : '#1A1D21'}" font-weight="700">${p.unit_price.toFixed(2)}萬 (${p.tag})</text>`;
  });

  svg += `</svg>`;

  const legendHtml = `<div class="mini-legend">
    <span><i class="unit-dot-sm" style="background:#0F6B6E"></i> 實際交易</span>
    ${pts.some(p => p.cancelled) ? '<span><i class="dot-swatch hollow" style="border-color:#D94F3B"></i> 解約紀錄</span>' : ''}
    ${latestActive.handover ? '<span><b style="color:#D97706">◆</b> 交屋實測單價</span>' : ''}
    ${hasMultiDates && benchmarkPts.length >= 2 ? '<span><i class="line-swatch dashed"></i> 社區漲幅參考線</span>' : ''}
  </div>`;

  container.innerHTML = summaryHtml + svg + legendHtml;

  container.querySelectorAll('.su-pt').forEach(dot => {
    dot.addEventListener('mouseenter', (evt) => {
      const p = pts[Number(dot.dataset.idx)];
      tooltip.show(`
        <div class="tt-title">${escapeHtml(p.unit)} ${p.floor}F · ${escapeHtml(p.tag)}</div>
        <div class="tt-row"><span>交易日期</span><b>${escapeHtml(p.date_roc)}</b></div>
        <div class="tt-row"><span>成交單價</span><b class="tt-hi">${p.unit_price.toFixed(2)} 萬/坪</b></div>
        <div class="tt-row"><span>時間校正單價</span><b>${p.adjPrice.toFixed(2)} 萬/坪 (${fmtSign(p.timeDelta, 2)})</b></div>
        <div class="tt-row"><span>成交總價</span><b>${p.total_price.toLocaleString()} 萬（車 ${p.car_price} 萬）</b></div>
        ${p.cancel_note ? `<div class="tt-note">解約：${escapeHtml(p.cancel_note)}</div>` : ''}
        ${p.note ? `<div class="tt-note">備註：${escapeHtml(p.note)}</div>` : ''}
      `, evt);
    });
    dot.addEventListener('mousemove', (evt) => tooltip.move(evt));
    dot.addEventListener('mouseleave', () => tooltip.hide());
  });
}

/**
 * 7. SPECIFIC UNIT LINE (e.g. ALL OF "A棟" OR "F棟") HISTORICAL TRANSACTION TREND OVER TIME
 */
function renderUnitLineTimeChart(container, unitRecords, analysis, opts) {
  const {
    unitName,
    unitColor = '#0F6B6E',
    metric = 'raw', // 'raw' | 'adj' | 'total'
    highlightFloor = null,
    onSelectRecord,
    tooltip,
  } = opts;

  if (!unitRecords || !unitRecords.length) {
    container.innerHTML = `<div class="empty-state">查無 ${escapeHtml(unitName)} 的過往交易紀錄</div>`;
    return;
  }

  const parseMs = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    return Date.UTC(y, (m || 1) - 1, d || 1);
  };

  const pts = [...unitRecords]
    .filter(r => r.date && r.unit_price > 0)
    .sort((a, b) => a.date.localeCompare(b.date) || (a.floor - b.floor))
    .map(r => ({
      ...r,
      ms: parseMs(r.date),
      val: metric === 'adj' ? r.adj_price : (metric === 'total' ? r.total_price : r.unit_price),
    }));

  if (!pts.length) {
    container.innerHTML = `<div class="empty-state">無有效日期與價格資料</div>`;
    return;
  }

  const activePts = pts.filter(p => !p.cancelled);
  const firstP = activePts[0] || pts[0];
  const lastP = activePts[activePts.length - 1] || pts[pts.length - 1];
  const vals = pts.map(p => p.val);
  const minVal = Math.min(...vals);
  const maxVal = Math.max(...vals);

  // Compute simple linear trend line over time on active points
  let trendStart = null, trendEnd = null;
  if (activePts.length >= 2) {
    const mx = activePts.reduce((s, p) => s + p.ms, 0) / activePts.length;
    const my = activePts.reduce((s, p) => s + p.val, 0) / activePts.length;
    let num = 0, den = 0;
    for (const p of activePts) {
      num += (p.ms - mx) * (p.val - my);
      den += (p.ms - mx) ** 2;
    }
    if (den > 0) {
      const slope = num / den;
      const intercept = my - slope * mx;
      trendStart = { ms: activePts[0].ms, val: intercept + slope * activePts[0].ms };
      trendEnd = { ms: activePts[activePts.length - 1].ms, val: intercept + slope * activePts[activePts.length - 1].ms };
    }
  }

  let minMs = Math.min(...pts.map(p => p.ms));
  let maxMs = Math.max(...pts.map(p => p.ms));
  const xSpan = Math.max(30 * 86400 * 1000, maxMs - minMs);
  minMs -= xSpan * 0.08;
  maxMs += xSpan * 0.08;

  const yPad = metric === 'total' ? Math.max(60, (maxVal - minVal) * 0.2) : Math.max(0.8, (maxVal - minVal) * 0.18);
  const yMin = metric === 'total' ? Math.floor((minVal - yPad) / 50) * 50 : Math.floor((minVal - yPad) * 2) / 2;
  const yMax = metric === 'total' ? Math.ceil((maxVal + yPad) / 50) * 50 : Math.ceil((maxVal + yPad) * 2) / 2;

  const W = 460, H = 235;
  const padT = 22, padR = 22, padB = 34, padL = metric === 'total' ? 54 : 46;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const xOf = (ms) => padL + ((ms - minMs) / Math.max(1, maxMs - minMs)) * plotW;
  const yOf = (v) => padT + (1 - (v - yMin) / Math.max(1e-6, yMax - yMin)) * plotH;

  const unitSuffix = metric === 'total' ? '萬' : '萬/坪';
  const summaryHtml = `<div class="drawer-mini-kpis">
    <div class="d-kpi"><span>成交筆數</span><b>${activePts.length} 筆</b></div>
    <div class="d-kpi"><span>最早 → 最新</span><b>${firstP.val.toFixed(metric === 'total' ? 0 : 1)} → ${lastP.val.toFixed(metric === 'total' ? 0 : 1)} <small>${unitSuffix}</small></b></div>
    <div class="d-kpi"><span>價格區間</span><b>${minVal.toFixed(metric === 'total' ? 0 : 1)}～${maxVal.toFixed(metric === 'total' ? 0 : 1)}</b></div>
  </div>`;

  let svg = `<svg viewBox="0 0 ${W} ${H}" class="svg-chart">`;

  // Y grid
  for (let i = 0; i <= 4; i++) {
    const v = yMin + ((yMax - yMin) * i) / 4;
    const y = yOf(v);
    svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#ECEAE4" stroke-width="1"/>`;
    svg += `<text x="${padL - 6}" y="${y + 4}" text-anchor="end" class="axis-label">${metric === 'total' ? Math.round(v) : v.toFixed(1)}</text>`;
  }

  // X ticks
  for (let i = 0; i <= 4; i++) {
    const ms = minMs + ((maxMs - minMs) * i) / 4;
    const dt = new Date(ms);
    const lbl = `${dt.getUTCFullYear() - 1911}/${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
    const x = xOf(ms);
    svg += `<line x1="${x}" y1="${padT}" x2="${x}" y2="${H - padB}" stroke="#F3F2EE" stroke-width="1"/>`;
    svg += `<text x="${x}" y="${H - padB + 16}" text-anchor="middle" class="axis-label">${lbl}</text>`;
  }

  // Luxury threshold guide line when viewing total price
  if (metric === 'total') {
    const capTh = analysis.records.find(r => r.luxury_cap_threshold)?.luxury_cap_threshold;
    if (capTh && capTh >= yMin && capTh <= yMax) {
      const yCap = yOf(capTh);
      svg += `<line x1="${padL}" y1="${yCap}" x2="${W - padR}" y2="${yCap}" stroke="#D97706" stroke-width="1.3" stroke-dasharray="4,3"/>`;
      svg += `<text x="${W - padR}" y="${yCap - 5}" text-anchor="end" class="axis-label" fill="#B45309" font-weight="700">豪宅線 ${capTh.toLocaleString()}萬</text>`;
    }
  }

  // Chronological connecting path (subtle)
  if (activePts.length >= 2) {
    const pathD = activePts.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(p.ms).toFixed(1)},${yOf(p.val).toFixed(1)}`).join(' ');
    svg += `<path d="${pathD}" fill="none" stroke="${unitColor}" stroke-width="1.6" opacity="0.38" stroke-linejoin="round"/>`;
  }

  // Linear regression trend line
  if (trendStart && trendEnd) {
    svg += `<line x1="${xOf(trendStart.ms)}" y1="${yOf(trendStart.val)}" x2="${xOf(trendEnd.ms)}" y2="${yOf(trendEnd.val)}"
      stroke="${unitColor}" stroke-width="2.4" stroke-dasharray="6,4" opacity="0.88"/>`;
  }

  // Points (non-highlighted first, highlighted floor on top)
  const placedLabels = [];
  pts.forEach((p, idx) => {
    const cx = xOf(p.ms);
    const cy = yOf(p.val);
    const isHi = highlightFloor !== null && p.floor === highlightFloor && !p.cancelled;
    const isCancel = p.cancelled;
    const isCap = p.near_luxury_cap;

    if (isHi) {
      svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="9.5" fill="${unitColor}" opacity="0.18"/>`;
    }
    svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${isHi ? 5.8 : 4.2}"
      fill="${isCancel ? '#FFFFFF' : (isCap ? '#FFFFFF' : unitColor)}"
      stroke="${isCancel ? '#D94F3B' : (isHi ? '#1A1D21' : unitColor)}"
      stroke-width="${isHi ? 2.2 : (isCap || isCancel ? 2 : 1.2)}"
      class="ul-pt" data-idx="${idx}" style="cursor:pointer"/>`;

    // Place concise floor label if it doesn't collide with prior labels (always label highlighted, first, last, min, max)
    const mustLabel = isHi || idx === 0 || idx === pts.length - 1 || p.val === maxVal || p.val === minVal;
    const lx = cx, ly = cy < padT + 18 ? cy + 13 : cy - 8;
    const collides = placedLabels.some(([ox, oy]) => Math.abs(ox - lx) < 24 && Math.abs(oy - ly) < 12);
    if (mustLabel || !collides) {
      placedLabels.push([lx, ly]);
      svg += `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" class="axis-label"
        fill="${isHi ? '#1A1D21' : (isCancel ? '#B91C1C' : '#5F6672')}"
        font-weight="${isHi ? '800' : '600'}">${p.floor}F</text>`;
    }
  });

  svg += `</svg>`;

  const legendHtml = `<div class="mini-legend">
    <span><i class="line-swatch dashed" style="border-top-color:${unitColor}"></i> ${escapeHtml(unitName)} 時間趨勢線</span>
    <span><i class="unit-dot-sm" style="background:${unitColor}"></i> 各樓層成交點（點擊可檢視該層）</span>
    ${highlightFloor !== null ? `<span><b style="color:#1A1D21">◎</b> 目前檢視：${highlightFloor}F</span>` : ''}
  </div>`;

  container.innerHTML = summaryHtml + svg + legendHtml;

  container.querySelectorAll('.ul-pt').forEach(dot => {
    dot.addEventListener('mouseenter', (evt) => {
      const p = pts[Number(dot.dataset.idx)];
      tooltip.show(`
        <div class="tt-title">${escapeHtml(p.unit)} ${p.floor}F（${escapeHtml(p.date_roc)}）</div>
        <div class="tt-row"><span>原始單價</span><b>${p.unit_price.toFixed(2)} 萬/坪</b></div>
        <div class="tt-row"><span>校正單價</span><b class="tt-hi">${p.adj_price.toFixed(2)} 萬/坪</b></div>
        <div class="tt-row"><span>成交總價</span><b>${p.total_price.toLocaleString()} 萬（車 ${p.car_price} 萬）</b></div>
        <div class="tt-row"><span>房屋面積</span><b>${p.house_area ?? '-'} 坪</b></div>
        ${p.cancelled ? `<div class="tt-note">已解約：${escapeHtml(p.cancel_note)}</div>` : ''}
        ${p.near_luxury_cap ? '<div class="tt-note">總價近豪宅線封頂</div>' : ''}
        <div class="tt-hint">點擊切換至 ${p.floor}F 明細</div>
      `, evt);
    });
    dot.addEventListener('mousemove', (evt) => tooltip.move(evt));
    dot.addEventListener('mouseleave', () => tooltip.hide());
    dot.addEventListener('click', () => {
      const p = pts[Number(dot.dataset.idx)];
      const entry = analysis.cellMap.get(`${p.floor}|${p.unit}`);
      if (entry && onSelectRecord) onSelectRecord(entry);
    });
  });
}

global.HPTCharts = {
  createTooltip,
  renderElevationMatrix,
  renderUnitDiffChart,
  renderFloorLineChart,
  renderHedonicFloorCurve,
  renderTimeCalibrationChart,
  renderSingleUnitHistoryChart,
  renderUnitLineTimeChart,
};
})(typeof window !== 'undefined' ? window : globalThis);
