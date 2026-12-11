(function () {
const { analyzeProject, getUnitColor, summarizeAllProjects } = window.HPTAnalytics;
const {
  createTooltip,
  renderElevationMatrix,
  renderFloorLineChart,
  renderHedonicFloorCurve,
  renderTimeCalibrationChart,
  renderUnitDiffChart,
  renderSingleUnitHistoryChart,
  renderUnitLineTimeChart,
} = window.HPTCharts;

const tooltip = createTooltip();

const appState = {
  serverOnline: false,
  projects: [],
  currentProjectId: null,
  showOverview: false,
  activeTab: 'matrix',

  // Analysis & calibration settings
  datasetMode: 'merged',
  calibMode: 'smooth',
  manualAnnualPct: 3.0,
  refDateMode: 'latest',
  baselineMode: 'floor_median',
  excludeCappedFromTrend: true,
  excludeRoughShell: false,
  excludeCancelled: true,
  excludeRelatedParty: true,
  excludeNonResidential: true,
  excludeUnsplitCar: false,
  smartSplitCar: true,
  selectedUnits: new Set(),
  floorMin: null,
  floorMax: null,

  // View-specific sub-states
  matrixColorMode: 'delta',
  matrixShowTooltip: true,
  floorLineMetric: 'adj',
  focusedUnit: null,
  highlightFloor: null,
  tableSearch: '',
  tableSortKey: 'date',
  tableSortDir: 'desc',

  // Cached latest analysis
  lastAnalysis: null,
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtSign(v, d = 2) {
  if (v === null || v === undefined || Number.isNaN(v)) return '-';
  const s = Number(v).toFixed(d);
  return v > 0 ? `+${s}` : s;
}

function getCurrentProject() {
  return appState.projects.find(p => p.id === appState.currentProjectId) || appState.projects[0] || null;
}

async function loadWorkspaceData(forceRescan = false) {
  let loaded = null;
  try {
    const endpoint = forceRescan ? '/api/rescan' : '/api/projects';
    const resp = await fetch(endpoint, { method: forceRescan ? 'POST' : 'GET' });
    if (resp.ok) {
      loaded = await resp.json();
      appState.serverOnline = true;
    }
  } catch {
    appState.serverOnline = false;
  }

  if (!loaded && window.__PRELOADED_PROJECTS__) {
    loaded = window.__PRELOADED_PROJECTS__;
  }

  if (!loaded || !Array.isArray(loaded.projects)) {
    appState.projects = [];
    return;
  }

  appState.projects = loaded.projects;
  if (!appState.currentProjectId || !appState.projects.some(p => p.id === appState.currentProjectId)) {
    appState.currentProjectId = appState.projects[0]?.id || null;
    initProjectDefaults(getCurrentProject());
  } else {
    // Ensure selected units still exist
    const proj = getCurrentProject();
    if (proj && !appState.selectedUnits.size) {
      initProjectDefaults(proj);
    }
  }
}

function getVisibleProjectUnits(proj) {
  if (!proj) return [];
  const resUnits = proj.units.filter(u => !u.commercial_only);
  return (appState.excludeNonResidential && resUnits.length) ? resUnits : proj.units;
}

function initProjectDefaults(proj) {
  if (!proj) return;
  appState.selectedUnits = new Set(getVisibleProjectUnits(proj).map(u => u.unit));
  appState.floorMin = null;
  appState.floorMax = null;
  appState.focusedUnit = null;
  appState.highlightFloor = null;
  appState.baselineMode = 'floor_median';
  appState.excludeUnsplitCar = false;
  appState.datasetMode = proj.has_presale ? 'merged' : 'sales';

  document.getElementById('floor-min-input').value = '';
  document.getElementById('floor-max-input').value = '';
}

function renderTopbar() {
  const sel = document.getElementById('project-select');
  const badge = document.getElementById('project-meta-badge');
  const rescanBtn = document.getElementById('btn-rescan');
  const importBtn = document.getElementById('btn-import');
  const importLbl = document.getElementById('btn-import-label');
  const previewBanner = document.getElementById('client-preview-banner');

  rescanBtn.style.display = appState.serverOnline ? '' : 'none';
  importBtn.style.display = '';
  if (importLbl) {
    importLbl.textContent = appState.serverOnline ? '匯入實價檔案' : '試算我的建案（本機）';
  }

  sel.innerHTML = appState.projects.map(p => {
    const tag = p.is_client_preview ? ' [本機預覽]' : (p.is_private ? ' [私人]' : '');
    return `<option value="${esc(p.id)}" ${p.id === appState.currentProjectId ? 'selected' : ''}>${esc(p.name)}${tag}（${p.stats.active_count}戶）</option>`;
  }).join('');

  const proj = getCurrentProject();
  if (previewBanner) {
    previewBanner.classList.toggle('hidden', !proj || !proj.is_client_preview || appState.showOverview);
  }
  if (!proj) {
    badge.textContent = '尚無建案資料';
    return;
  }
  const parts = [];
  if (proj.location) parts.push(proj.location);
  parts.push(`${proj.floors_min}F～${proj.floors_max}F`);
  if (proj.completion_date) parts.push(`完工 ${proj.completion_date}`);
  if (proj.has_presale && proj.has_sales) {
    parts.push(`預售 ${proj.stats.presale_count} · 交屋配對 ${proj.stats.matched_handover_count}`);
  }
  badge.textContent = parts.join(' ｜ ');
}

function renderControlRibbon(proj, analysis) {
  // Dataset switcher visibility
  const dsGroup = document.getElementById('dataset-mode-group');
  if (proj.has_presale && proj.has_sales) {
    dsGroup.classList.remove('hidden');
    dsGroup.querySelectorAll('.seg-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.ds === appState.datasetMode);
    });
  } else {
    dsGroup.classList.add('hidden');
  }

  // Calibration buttons
  document.querySelectorAll('#calib-mode-group .seg-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.mode === appState.calibMode);
  });
  const manualWrap = document.getElementById('manual-rate-wrap');
  manualWrap.classList.toggle('hidden', appState.calibMode !== 'manual');
  document.getElementById('manual-rate-slider').value = appState.manualAnnualPct;
  document.getElementById('manual-rate-val').textContent = `${appState.manualAnnualPct >= 0 ? '+' : ''}${Number(appState.manualAnnualPct).toFixed(1)}%/年`;

  document.getElementById('ref-date-select').value = appState.refDateMode;

  // Baseline select (including individual units!)
  const visibleUnits = getVisibleProjectUnits(proj);
  const baseSel = document.getElementById('baseline-select');
  const unitOptions = visibleUnits.map(u =>
    `<option value="unit:${esc(u.unit)}">以 ${esc(u.unit)}${u.door ? ` (${esc(u.door)})` : ''} 為基準</option>`
  ).join('');
  baseSel.innerHTML = `
    <option value="floor_median">同樓層中位數（推薦）</option>
    <option value="floor_mean">同樓層平均值</option>
    ${unitOptions}
  `;
  baseSel.value = appState.baselineMode;

  // Calibration summary pill
  const pill = document.getElementById('calib-summary-pill');
  const cal = analysis.calibration;
  if (cal.mode === 'none') {
    pill.className = 'calib-pill is-off';
    pill.textContent = cal.fallbackReason || '未啟用時間校正（顯示原始單價）';
  } else {
    pill.className = 'calib-pill';
    const r2Part = cal.r2 !== null ? ` · R² ${(cal.r2 * 100).toFixed(1)}%` : '';
    pill.textContent = `純時間漲幅 ${fmtSign(cal.totalSpanPct, 1)}%（年化 ${fmtSign(cal.annualizedPct, 1)}%）${r2Part}`;
  }

  // Unit chips
  const allUnitNames = proj.units.map(u => u.unit);
  const chipsWrap = document.getElementById('unit-chips');
  chipsWrap.innerHTML = visibleUnits.map(u => {
    const active = appState.selectedUnits.has(u.unit);
    const col = getUnitColor(u.unit, allUnitNames);
    const capDot = u.cap_count >= 4 ? ' <small style="color:#B45309">封頂</small>' : '';
    return `<button class="unit-chip ${active ? 'active' : ''}" data-unit="${esc(u.unit)}">
      <span class="unit-dot" style="background:${col}"></span>${esc(u.unit)}${capDot}
    </button>`;
  }).join('');

  chipsWrap.querySelectorAll('.unit-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const u = btn.dataset.unit;
      if (appState.selectedUnits.has(u)) {
        if (appState.selectedUnits.size > 1) appState.selectedUnits.delete(u);
      } else {
        appState.selectedUnits.add(u);
      }
      renderAll();
    });
  });

  // Show "排除封頂戶" shortcut button if project has luxury-capped units
  const hasCapped = proj.units.some(u => u.cap_count >= 4);
  document.getElementById('btn-units-uncapped').classList.toggle('hidden', !hasCapped);

  // Checkboxes
  document.getElementById('chk-exclude-cap-trend').checked = appState.excludeCappedFromTrend;
  document.getElementById('chk-exclude-rough').checked = appState.excludeRoughShell;
  document.getElementById('chk-exclude-cancel').checked = appState.excludeCancelled;
  const hasRelated = (proj.stats?.related_party_count || 0) > 0;
  document.getElementById('wrap-exclude-related').classList.toggle('hidden', !hasRelated);
  document.getElementById('chk-exclude-related').checked = appState.excludeRelatedParty;
  const hasUnsplit = (proj.stats?.car_unsplit_count || 0) > 0;
  document.getElementById('wrap-smart-split').classList.toggle('hidden', !hasUnsplit);
  document.getElementById('chk-smart-split').checked = appState.smartSplitCar;
  document.getElementById('wrap-exclude-unsplit').classList.toggle('hidden', !hasUnsplit);
  document.getElementById('chk-exclude-unsplit').checked = appState.excludeUnsplitCar;
}

function renderKPIsAndInsights(proj, analysis) {
  const { kpis, calibration, insights } = analysis;
  const kpiWrap = document.getElementById('kpi-strip');

  const cheapest = kpis.cheapestUnit;
  const priciest = kpis.priciestUnit;
  const maxSpread = kpis.maxFloorSpread;

  kpiWrap.innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">有效分析戶數</div>
      <div class="kpi-val">${kpis.count} <small>戶</small></div>
      <div class="kpi-sub">${analysis.activeUnits.length} 戶別 · ${analysis.floorsAsc[0] ?? '-'}F～${analysis.floorsAsc[analysis.floorsAsc.length - 1] ?? '-'}F</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">${calibration.mode === 'none' ? '全案平均單價' : '校正後平均單價'}</div>
      <div class="kpi-val">${kpis.avgAdj ?? '-'} <small>萬/坪</small></div>
      <div class="kpi-sub">原始均價 ${kpis.avgRaw ?? '-'} 萬 · 區間 ${kpis.minAdj ?? '-'}～${kpis.maxAdj ?? '-'}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">相對最低價戶別</div>
      <div class="kpi-val neg">${cheapest ? esc(cheapest.unit) : '-'} <small>${cheapest ? fmtSign(cheapest.meanDelta, 2) + '萬' : ''}</small></div>
      <div class="kpi-sub">${cheapest ? `${cheapest.belowRatio}% 樓層低於基準（${cheapest.verdict}）` : '-'}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">相對最高溢價戶別</div>
      <div class="kpi-val pos">${priciest ? esc(priciest.unit) : '-'} <small>${priciest ? fmtSign(priciest.meanDelta, 2) + '萬' : ''}</small></div>
      <div class="kpi-sub">最高與最低戶均差 ${kpis.unitGap.toFixed(2)} 萬/坪</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">單層最大戶別價差</div>
      <div class="kpi-val">${maxSpread ? maxSpread.spread.toFixed(2) : '-'} <small>萬/坪</small></div>
      <div class="kpi-sub">${maxSpread && maxSpread.spread > 0 ? `發生於 ${maxSpread.floor}F（${maxSpread.cheapestUnit} vs ${maxSpread.priciestUnit}）` : '-'}</div>
    </div>
  `;

  const insWrap = document.getElementById('insights-panel');
  insWrap.innerHTML = insights.map(ins => `
    <div class="insight-item tone-${ins.tone}">
      <span class="insight-badge">${esc(ins.badge)}</span>${esc(ins.text)}
    </div>
  `).join('');
}

function renderUnitTable(analysis) {
  const wrap = document.getElementById('unit-table-wrap');
  const sorted = [...analysis.unitAnalysis].sort((a, b) => a.meanDelta - b.meanDelta);

  wrap.innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>戶別</th>
          <th class="num">均坪</th>
          <th class="num">校正均價</th>
          <th class="num">同層均差</th>
          <th class="num">低層 / 高層</th>
          <th class="num">偏低樓層比</th>
          <th>系統診斷</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        ${sorted.map(u => {
          const dCls = u.meanDelta <= -0.2 ? 'txt-neg' : (u.meanDelta >= 0.2 ? 'txt-pos' : '');
          return `<tr class="clickable" data-unit="${esc(u.unit)}">
            <td>
              <span class="unit-dot-sm" style="background:${u.color}"></span>
              <strong>${esc(u.unit)}</strong>
              ${u.door ? `<span class="txt-muted"> ${esc(u.door)}</span>` : ''}
            </td>
            <td class="num">${u.avgHouseArea}</td>
            <td class="num">${u.avgAdjPrice.toFixed(2)}</td>
            <td class="num ${dCls}">${fmtSign(u.meanDelta, 2)}</td>
            <td class="num">${fmtSign(u.lowMeanDelta, 1)} / ${fmtSign(u.highMeanDelta, 1)}</td>
            <td class="num">${u.belowRatio}%</td>
            <td><span class="verdict-pill ${u.verdictTone}">${esc(u.verdict)}</span></td>
            <td><button class="btn btn-ghost btn-xs btn-unit-trend" data-unit="${esc(u.unit)}">過往走勢↗</button></td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>
  `;

  wrap.querySelectorAll('tbody tr').forEach(tr => {
    tr.addEventListener('click', (e) => {
      if (e.target.closest('.btn-unit-trend')) {
        openUnitHistoryDrawer(tr.dataset.unit, analysis);
        return;
      }
      openUnitHistoryDrawer(tr.dataset.unit, analysis);
    });
  });
}

function renderAnomaliesList(analysis) {
  const wrap = document.getElementById('anomalies-list');
  if (!analysis.anomalies.length) {
    wrap.innerHTML = `<div class="empty-state">目前篩選範圍內未偵測到顯著的特殊樓層或離群交易，各樓層定價相對平滑。</div>`;
    return;
  }

  wrap.innerHTML = analysis.anomalies.map((a, idx) => `
    <div class="anom-card type-${a.type}" data-idx="${idx}">
      <div class="anom-head">
        <span class="anom-title">${esc(a.title)}</span>
        <span class="anom-metric">${esc(a.metric)}</span>
      </div>
      <p class="anom-detail">${esc(a.detail)}</p>
    </div>
  `).join('');

  wrap.querySelectorAll('.anom-card').forEach(card => {
    card.addEventListener('click', () => {
      const a = analysis.anomalies[Number(card.dataset.idx)];
      if (a.type === 'unit_outlier' && a.units.length === 1) {
        const entry = analysis.cellMap.get(`${a.floor}|${a.units[0]}`);
        if (entry) openDetailDrawer(entry, analysis);
      } else {
        // Jump to matrix and highlight that floor
        appState.highlightFloor = a.floor;
        switchTab('matrix');
        setTimeout(() => {
          const row = document.querySelector(`tr[data-floor="${a.floor}"]`);
          row?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 60);
      }
    });
  });
}

function renderTimeTables(analysis) {
  // Top 15 biggest time shifts
  const shiftsWrap = document.getElementById('time-shifts-wrap');
  const sortedShifts = [...analysis.records]
    .sort((a, b) => Math.abs(b.time_delta) - Math.abs(a.time_delta))
    .slice(0, 15);

  shiftsWrap.innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>戶別 / 樓層</th>
          <th>交易日期</th>
          <th class="num">原始單價</th>
          <th class="num">時間校正</th>
          <th class="num">校正後單價</th>
        </tr>
      </thead>
      <tbody>
        ${sortedShifts.map(r => `
          <tr class="clickable" data-key="${r.floor}|${esc(r.unit)}">
            <td><strong>${esc(r.unit)} ${r.floor}F</strong> ${r.door ? `<span class="txt-muted">${esc(r.door)}</span>` : ''}</td>
            <td>${esc(r.date_roc)}</td>
            <td class="num">${r.unit_price.toFixed(2)}</td>
            <td class="num ${r.time_delta >= 0 ? 'txt-pos' : 'txt-neg'}">${fmtSign(r.time_delta, 2)} (${fmtSign(r.time_delta_pct, 1)}%)</td>
            <td class="num"><strong>${r.adj_price.toFixed(2)}</strong></td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;

  shiftsWrap.querySelectorAll('tbody tr').forEach(tr => {
    tr.addEventListener('click', () => {
      const entry = analysis.cellMap.get(tr.dataset.key);
      if (entry) openDetailDrawer(entry, analysis);
    });
  });

  // Model diagnostics
  const diagWrap = document.getElementById('time-diagnostics-wrap');
  const cal = analysis.calibration;
  const modeLabels = {
    smooth: '平滑時間曲線聯合迴歸（推薦）',
    linear: '線性時間趨勢聯合迴歸',
    manual: `自訂年化漲幅（${fmtSign(appState.manualAnnualPct, 1)}%/年）`,
    none: '已關閉時間校正',
  };

  const curveRows = (cal.timeCurve || []).filter(c => c.count > 0 || cal.timeCurve.length <= 24).map(c => `
    <tr>
      <td>${esc(c.label)}</td>
      <td class="num">${c.count}</td>
      <td class="num">${c.rawAvg != null ? c.rawAvg.toFixed(2) : '-'}</td>
      <td class="num ${c.indexPct >= 0 ? 'txt-pos' : 'txt-neg'}">${fmtSign(c.indexPct, 2)}%</td>
    </tr>
  `).join('');

  diagWrap.innerHTML = `
    <div class="diag-grid">
      <div class="diag-box">
        <div class="lbl">模型解釋力 (R²)</div>
        <div class="val">${cal.r2 !== null ? (cal.r2 * 100).toFixed(1) + '%' : '-'}</div>
      </div>
      <div class="diag-box">
        <div class="lbl">推估區間純漲幅</div>
        <div class="val">${fmtSign(cal.totalSpanPct, 2)}%</div>
      </div>
      <div class="diag-box">
        <div class="lbl">年化漲幅 / 訓練樣本</div>
        <div class="val">${fmtSign(cal.annualizedPct, 1)}% <small style="font-size:12px;font-weight:500;color:#7A828E">(${cal.trainCount}筆)</small></div>
      </div>
    </div>
    <div class="diag-formula">
      <strong>目前模式：</strong>${esc(modeLabels[cal.mode] || cal.mode)}<br/>
      <strong>迴歸方程式：</strong><code>ln(單價) = 截距 + 時間指數(t) + 戶別效應(u) + 樓層效應(f) + 毛胚效應</code><br/>
      <strong>為什麼不直接用月均價校正？</strong>因為建商常先賣低樓層、後賣高樓層，直接看月均價會把「高樓層溢價」誤算成房價暴漲。聯合迴歸會同時控制樓層與戶別，分離出真正的純時間漲幅，再將每筆單價換算至基準日 <strong>${esc(cal.refDateRoc || '-')}</strong>。
      ${cal.excludedCapCount > 0 ? `<br/><strong>封頂保護：</strong>已自動排除 ${cal.excludedCapCount} 筆總價封頂戶參與斜率估計，避免平盤封頂戶拉低真實市場漲幅。` : ''}
    </div>
    <div class="table-wrap" style="max-height:210px;overflow-y:auto;">
      <table class="data-table">
        <thead>
          <tr><th>期間</th><th class="num">成交戶數</th><th class="num">原始月均單價</th><th class="num">純時間累計漲幅</th></tr>
        </thead>
        <tbody>${curveRows}</tbody>
      </table>
    </div>
  `;
}

function renderFullTable(analysis) {
  const wrap = document.getElementById('full-table-wrap');
  const q = appState.tableSearch.trim().toLowerCase();

  let rows = analysis.records.filter(r => {
    if (!q) return true;
    const hay = `${r.unit} ${r.door} ${r.floor}F ${r.date_roc} ${r.note} ${r.layout} ${r.near_luxury_cap ? '封頂' : ''} ${r.rough_shell ? '毛胚' : ''}`.toLowerCase();
    return hay.includes(q);
  });

  const key = appState.tableSortKey;
  const dir = appState.tableSortDir === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    const va = a[key] ?? '';
    const vb = b[key] ?? '';
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
    return String(va).localeCompare(String(vb), 'zh-Hant') * dir;
  });

  const cols = [
    { k: 'unit', label: '戶別' },
    { k: 'door', label: '門牌' },
    { k: 'floor', label: '樓層', num: true },
    { k: 'date', label: '交易日期' },
    { k: 'unit_price', label: '成交單價', num: true },
    { k: 'adj_price', label: '校正單價', num: true },
    { k: 'floor_delta', label: '同層價差', num: true },
    { k: 'total_price', label: '原總價(萬)', num: true },
    { k: 'est_total_price', label: '預估總價(萬)', num: true },
    { k: 'car_price', label: '車位(萬)', num: true },
    { k: 'house_area', label: '房屋坪數', num: true },
    { k: 'main_ratio', label: '主建%', num: true },
    { k: 'note', label: '標記 / 備註' },
  ];

  const sortArrow = (k) => key === k ? (appState.tableSortDir === 'asc' ? ' ▲' : ' ▼') : '';

  wrap.innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          ${cols.map(c => `<th class="sortable ${c.num ? 'num' : ''}" data-sort="${c.k}">${c.label}${sortArrow(c.k)}</th>`).join('')}
        </tr>
      </thead>
      <tbody>
        ${rows.map(r => {
          const tags = [];
          if (r.near_luxury_cap) tags.push('<span class="tag-pill cap">封頂</span>');
          if (r.rough_shell) tags.push('<span class="tag-pill rough">毛胚</span>');
          if (r.car_count >= 2 || r.handover?.extra_car_added) tags.push('<span class="tag-pill car2">2車</span>');
          if (r.car_restored) tags.push('<span class="tag-pill" style="background:#E6F4F3;color:#0F6B6E">已拆車位</span>');
          else if (r.car_unsplit) tags.push('<span class="tag-pill rough">未拆車</span>');
          if (r.record_type === 'resale') tags.push('<span class="tag-pill resale">轉售</span>');
          if (r.is_related_party) tags.push('<span class="tag-pill cancel">親友/特殊</span>');
          if (r.cancelled) tags.push('<span class="tag-pill cancel">解約</span>');
          const dCls = r.floor_delta <= -0.2 ? 'txt-neg' : (r.floor_delta >= 0.2 ? 'txt-pos' : '');
          return `<tr class="clickable" data-key="${r.floor}|${esc(r.unit)}">
            <td><strong>${esc(r.unit)}</strong></td>
            <td class="txt-muted">${esc(r.door || '-')}</td>
            <td class="num">${r.floor}F</td>
            <td>${esc(r.date_roc)}</td>
            <td class="num">${r.unit_price.toFixed(2)}</td>
            <td class="num"><strong>${r.adj_price.toFixed(2)}</strong></td>
            <td class="num ${dCls}">${fmtSign(r.floor_delta, 2)}</td>
            <td class="num">${r.total_price.toLocaleString()}</td>
            <td class="num"><strong>${(r.est_total_price ?? Math.round(r.total_price)).toLocaleString()}</strong></td>
            <td class="num">${r.car_count >= 2 ? `<span class="micro-tag car2">${r.car_count}車</span> ` : (r.car_count === 0 ? '<span class="micro-tag car0">無車</span> ' : '')}${r.car_price || (r.est_car_price_tx ? `~${r.est_car_price_tx}` : 0)}</td>
            <td class="num">${r.house_area ?? '-'}</td>
            <td class="num">${r.main_ratio != null ? r.main_ratio + '%' : '-'}</td>
            <td>${tags.join(' ')} <span class="txt-muted">${esc(r.note)}</span></td>
          </tr>`;
        }).join('')}
      </tbody>
    </table>
    <div style="margin-top:8px;font-size:12px;color:#7A828E;">顯示 ${rows.length} / ${analysis.records.length} 筆交易</div>
  `;

  wrap.querySelectorAll('th.sortable').forEach(th => {
    th.addEventListener('click', () => {
      const k = th.dataset.sort;
      if (appState.tableSortKey === k) {
        appState.tableSortDir = appState.tableSortDir === 'asc' ? 'desc' : 'asc';
      } else {
        appState.tableSortKey = k;
        appState.tableSortDir = (k === 'unit' || k === 'door') ? 'asc' : 'desc';
      }
      renderFullTable(analysis);
    });
  });

  wrap.querySelectorAll('tbody tr').forEach(tr => {
    tr.addEventListener('click', () => {
      const entry = analysis.cellMap.get(tr.dataset.key);
      if (entry) openDetailDrawer(entry, analysis);
    });
  });
}

function renderOverviewView() {
  const wrap = document.getElementById('overview-grid');
  const mapWrap = document.getElementById('overview-map-wrap');
  const summaries = summarizeAllProjects(appState.projects);
  if (!summaries.length) {
    if (mapWrap) mapWrap.innerHTML = '';
    wrap.innerHTML = `<div class="empty-state">目前尚無任何建案資料，請點擊右上角匯入實價檔案。</div>`;
    return;
  }

  const openProjectById = (pid) => {
    appState.currentProjectId = pid;
    appState.showOverview = false;
    initProjectDefaults(getCurrentProject());
    renderAll();
  };

  if (mapWrap && window.HPTMap) {
    window.HPTMap.renderOverviewMap(mapWrap, summaries, appState.projects, {
      serverOnline: appState.serverOnline,
      onSelectProject: openProjectById,
    });
  }

  const projById = new Map(appState.projects.map(p => [p.id, p]));
  wrap.innerHTML = summaries.map(s => {
    const rawP = projById.get(s.id);
    const badge = rawP?.is_client_preview
      ? ' <span class="micro-tag car2">本機預覽</span>'
      : (rawP?.is_private ? ' <span class="micro-tag rough">私人</span>' : '');
    return `
    <div class="proj-card" data-id="${esc(s.id)}">
      <div class="proj-card-head">
        <div>
          <div class="proj-card-title">${esc(s.name)}${badge}</div>
          <div class="proj-card-loc">${esc(rawP?.representative_address || s.location || '未標示區域')}${s.completion_date ? ` · 完工 ${esc(s.completion_date)}` : ''}</div>
        </div>
        <span class="verdict-pill neutral">${s.activeCount} 戶 / ${s.unitCount} 戶別</span>
      </div>
      <div class="proj-card-stats">
        <div class="proj-stat-box"><span>校正後均價</span><b>${s.avgAdj ?? '-'} 萬/坪</b></div>
        <div class="proj-stat-box"><span>純時間年化漲幅</span><b>${fmtSign(s.annualizedPct, 1)}% / 年</b></div>
        <div class="proj-stat-box"><span>相對最低價戶別</span><b class="txt-neg">${esc(s.cheapestUnit)} (${fmtSign(s.cheapestDelta, 2)})</b></div>
        <div class="proj-stat-box"><span>戶別平均最大差</span><b>${s.unitGap.toFixed(2)} 萬/坪</b></div>
      </div>
    </div>
  `;
  }).join('');

  wrap.querySelectorAll('.proj-card').forEach(card => {
    card.addEventListener('mouseenter', () => {
      if (window.HPTMap) window.HPTMap.highlightProject(card.dataset.id, false);
    });
    card.addEventListener('mouseleave', () => {
      if (window.HPTMap) window.HPTMap.highlightProject(null, false);
    });
    card.addEventListener('click', () => openProjectById(card.dataset.id));
  });
}

function getFullUnitFloorHistory(proj, unit, floor) {
  const source = (appState.datasetMode === 'sales' && proj.sales_records?.length)
    ? proj.sales_records
    : proj.records;
  return source
    .filter(r => r.unit === unit && r.floor === floor)
    .sort((a, b) => a.date.localeCompare(b.date));
}

function getFullUnitLineRecords(proj, analysis, unitName) {
  const source = (appState.datasetMode === 'sales' && proj.sales_records?.length)
    ? proj.sales_records
    : proj.records;
  return source
    .filter(r => r.unit === unitName && r.floor != null && (!appState.excludeCancelled || !r.cancelled))
    .map(r => {
      const adj = analysis.calibration.adjustRecord(r);
      return {
        ...r,
        adj_price: Number(adj.adjPrice.toFixed(2)),
        time_delta: Number(adj.timeDelta.toFixed(2)),
        time_delta_pct: Number(adj.timeDeltaPct.toFixed(2)),
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date) || (a.floor - b.floor));
}

function openUnitHistoryDrawer(unitName, analysis) {
  const proj = getCurrentProject();
  if (!proj) return;
  const ua = analysis.unitAnalysis.find(u => u.unit === unitName);
  const unitColor = ua?.color || getUnitColor(unitName, analysis.allUnits);
  const unitRecs = getFullUnitLineRecords(proj, analysis, unitName);

  const backdrop = document.getElementById('drawer-backdrop');
  const drawer = document.getElementById('detail-drawer');
  document.getElementById('drawer-title').textContent = `${unitName}${ua?.door ? ` · ${ua.door}` : ''} 過往交易走勢`;
  document.getElementById('drawer-sub').textContent =
    `${proj.name} ｜ 共 ${unitRecs.length} 筆交易 ｜ 平均 ${ua?.avgHouseArea ?? '-'} 坪 ｜ ${ua?.verdict || ''}`;

  let chartMetric = 'raw';

  const bodyEl = document.getElementById('drawer-body');
  const sortedNewest = [...unitRecs].sort((a, b) => b.date.localeCompare(a.date) || (b.floor - a.floor));

  bodyEl.innerHTML = `
    <div class="drawer-section" style="background:#FFFFFF;">
      <div class="drawer-chart-header">
        <h4>${esc(unitName)} 過往成交價格走勢（依交易時間）</h4>
        <div class="seg-group seg-sm" id="unit-drawer-metric-seg">
          <button class="seg-btn active" data-m="raw">原始單價</button>
          <button class="seg-btn" data-m="adj">校正單價</button>
          <button class="seg-btn" data-m="total">成交總價</button>
        </div>
      </div>
      <div id="unit-drawer-chart-box"></div>
    </div>

    ${ua ? `
    <div class="drawer-section">
      <h4>${esc(unitName)} 綜合價差指標</h4>
      <div class="kv-grid">
        <div class="kv-item"><span>校正後均價</span><b class="big">${ua.avgAdjPrice.toFixed(2)} 萬/坪</b></div>
        <div class="kv-item"><span>同樓層平均價差</span><b class="${ua.meanDelta < 0 ? 'txt-neg' : 'txt-pos'}" style="font-size:17px">${fmtSign(ua.meanDelta, 2)} 萬/坪</b></div>
        <div class="kv-item"><span>低樓層 / 高樓層均差</span><b>${fmtSign(ua.lowMeanDelta, 2)} / ${fmtSign(ua.highMeanDelta, 2)} 萬</b></div>
        <div class="kv-item"><span>低於同層基準比例</span><b>${ua.belowRatio}% (${ua.belowCount}/${ua.comparedCount} 層)</b></div>
        <div class="kv-item"><span>平均房屋面積 / 主建</span><b>${ua.avgHouseArea} 坪 / ${ua.avgMainRatio}%</b></div>
        <div class="kv-item"><span>總價帶</span><b>${ua.minTotalPrice.toLocaleString()} ～ ${ua.maxTotalPrice.toLocaleString()} 萬</b></div>
      </div>
    </div>` : ''}

    <div class="drawer-section">
      <h4>${esc(unitName)} 歷次成交紀錄（依時間由新到舊，點擊查看單戶明細）</h4>
      <div class="mini-peer-list">
        ${sortedNewest.map(r => {
          const tags = [];
          if (r.near_luxury_cap) tags.push('<span class="micro-tag cap">封頂</span>');
          if (r.rough_shell) tags.push('<span class="micro-tag rough">毛胚</span>');
          if (r.car_count >= 2 || r.handover?.extra_car_added) tags.push('<span class="micro-tag car2">2車</span>');
          if (r.record_type === 'resale') tags.push('<span class="micro-tag resale">轉售</span>');
          if (r.cancelled) tags.push('<span class="micro-tag cancel">解約</span>');
          return `<div class="mini-peer-row clickable" data-floor="${r.floor}" data-unit="${esc(r.unit)}">
            <span><strong>${r.floor}F</strong> · ${esc(r.date_roc)} ${tags.join(' ')}</span>
            <span><strong>${r.unit_price.toFixed(2)} 萬</strong> <small class="txt-muted">(校 ${r.adj_price.toFixed(1)} · 總 ${r.total_price.toLocaleString()}萬)</small></span>
          </div>`;
        }).join('')}
      </div>
    </div>
  `;

  const renderChart = () => {
    renderUnitLineTimeChart(document.getElementById('unit-drawer-chart-box'), unitRecs, analysis, {
      unitName,
      unitColor,
      metric: chartMetric,
      highlightFloor: null,
      tooltip,
      onSelectRecord: (entry) => openDetailDrawer(entry, analysis),
    });
  };
  renderChart();

  bodyEl.querySelectorAll('#unit-drawer-metric-seg .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      bodyEl.querySelectorAll('#unit-drawer-metric-seg .seg-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      chartMetric = btn.dataset.m;
      renderChart();
    });
  });

  bodyEl.querySelectorAll('.mini-peer-row.clickable').forEach(row => {
    row.addEventListener('click', () => {
      const entry = analysis.cellMap.get(`${row.dataset.floor}|${row.dataset.unit}`);
      if (entry) openDetailDrawer(entry, analysis);
    });
  });

  backdrop.classList.remove('hidden');
  drawer.classList.remove('hidden');
}

function openDetailDrawer(entry, analysis) {
  const proj = getCurrentProject();
  const r = entry.primary;
  const backdrop = document.getElementById('drawer-backdrop');
  const drawer = document.getElementById('detail-drawer');
  document.getElementById('drawer-title').textContent = `${r.unit} ${r.floor}F${r.door ? ` · ${r.door}` : ''}${r.car_count >= 2 ? `（${r.car_count}車位）` : ''}`;
  document.getElementById('drawer-sub').textContent =
    `${r.door_address || r.address || ''} ｜ ${r.car_count} 車位 ｜ 交易日 ${r.date_roc} ｜ ${r.layout || r.usage || ''}`;

  const singleHistory = proj ? getFullUnitFloorHistory(proj, r.unit, r.floor) : entry.all;
  const unitLineRecs = proj ? getFullUnitLineRecords(proj, analysis, r.unit) : [];
  const ua = analysis.unitAnalysis.find(u => u.unit === r.unit);
  const unitColor = ua?.color || getUnitColor(r.unit, analysis.allUnits);
  const hasMultiSelfDeals = new Set(singleHistory.map(x => x.date)).size >= 2;

  let historyChartMode = hasMultiSelfDeals ? 'self' : 'unit_line';
  let unitLineMetric = 'raw';

  const peers = analysis.activeUnits
    .map(u => analysis.cellMap.get(`${r.floor}|${u}`)?.primary)
    .filter(Boolean)
    .sort((a, b) => a.adj_price - b.adj_price);

  const carHtml = r.car_details && r.car_details.length
    ? r.car_details.map((c, idx) =>
        `<div class="mini-peer-row"><span>車位 ${idx + 1}：${esc(c.type)}（${esc(c.floor || '-')}）</span><strong>${c.price} 萬 · ${c.area} 坪</strong></div>`
      ).join('')
    : `<div class="txt-muted" style="font-size:12.5px">車位總價 ${r.car_price} 萬（共 ${r.car_count} 車位，${r.car_area} 坪）</div>`;

  const handoverHtml = r.handover ? `
    <div class="drawer-section" style="background:#FFFDF7;border-color:#F3E2B8;">
      <h4>預售合約 vs 交屋實測權狀對照</h4>
      <div class="kv-grid">
        <div class="kv-item"><span>實測門牌</span><b>${esc(r.handover.door || '-')}</b></div>
        <div class="kv-item"><span>建築完成日</span><b>${esc(r.handover.completion_date || '-')}</b></div>
        <div class="kv-item"><span>實測單價（vs 預售）</span><b>${r.handover.unit_price} 萬 (${fmtSign(r.handover.unit_price_diff, 2)})</b></div>
        <div class="kv-item"><span>實測總面積（差額）</span><b>${r.handover.total_area} 坪 (${fmtSign(r.handover.area_diff, 2)})</b></div>
        <div class="kv-item"><span>實測房屋面積</span><b>${r.handover.house_area} 坪 (${fmtSign(r.handover.house_area_diff, 2)})</b></div>
        <div class="kv-item"><span>交屋總價 / 車位</span><b>${r.handover.total_price.toLocaleString()} 萬 (${r.handover.car_count}車 ${r.handover.car_price}萬)</b></div>
      </div>
      ${r.handover.extra_car_added ? `<div style="margin-top:8px;font-size:12px;color:#B45309;font-weight:700;">★ 偵測到此戶於預售簽約後至交屋期間加購車位（總價增加 +${(r.handover.total_price - r.total_price).toFixed(0)} 萬）</div>` : ''}
    </div>
  ` : '';

  const historyHtml = singleHistory.length > 1 ? `
    <div class="drawer-section">
      <h4>本戶歷次實登紀錄（共 ${singleHistory.length} 筆）</h4>
      <div class="mini-peer-list">
        ${singleHistory.map(x => `
          <div class="mini-peer-row">
            <span>${esc(x.date_roc)} ${x.cancelled ? '<span class="tag-pill cancel">已解約</span>' : (x.record_type === 'resale' ? '<span class="tag-pill resale">轉售</span>' : '<span class="tag-pill" style="background:#E6F4F3;color:#0F6B6E">成交</span>')}</span>
            <strong>${x.unit_price.toFixed(2)} 萬/坪（總 ${x.total_price.toLocaleString()} 萬）</strong>
          </div>
        `).join('')}
      </div>
    </div>
  ` : '';

  const tags = [];
  if (r.near_luxury_cap) tags.push('<span class="tag-pill cap">疑似豪宅線封頂</span>');
  if (r.rough_shell) tags.push('<span class="tag-pill rough">毛胚屋</span>');
  if (r.car_count >= 2) tags.push(`<span class="tag-pill car2">${r.car_count} 車位</span>`);
  if (r.car_restored) tags.push(`<span class="tag-pill" style="background:#E6F4F3;color:#0F6B6E">已還原拆車位</span>`);
  if (r.is_related_party) tags.push(`<span class="tag-pill cancel">親友／特殊關係交易</span>`);
  if (r.cancelled) tags.push(`<span class="tag-pill cancel">已解約：${esc(r.cancel_note)}</span>`);

  const bodyEl = document.getElementById('drawer-body');
  bodyEl.innerHTML = `
    ${tags.length ? `<div style="display:flex;gap:6px;flex-wrap:wrap;">${tags.join('')}</div>` : ''}

    <div class="drawer-section" style="background:#FFFFFF;">
      <div class="drawer-chart-tabs">
        <div class="seg-group seg-sm" id="drawer-hist-mode-seg">
          <button class="seg-btn ${historyChartMode === 'unit_line' ? 'active' : ''}" data-hm="unit_line">全 ${esc(r.unit)} 過往走勢 (${unitLineRecs.length})</button>
          <button class="seg-btn ${historyChartMode === 'self' ? 'active' : ''}" data-hm="self">本戶 ${r.floor}F 歷次 (${singleHistory.length})</button>
        </div>
        <div class="seg-group seg-sm ${historyChartMode === 'unit_line' ? '' : 'hidden'}" id="drawer-ul-metric-seg">
          <button class="seg-btn active" data-m="raw">原始</button>
          <button class="seg-btn" data-m="adj">校正</button>
          <button class="seg-btn" data-m="total">總價</button>
        </div>
      </div>
      <div id="drawer-history-chart-box"></div>
    </div>

    <div class="drawer-section">
      <h4>價格與時間校正拆解（基準日：${esc(analysis.calibration.refDateRoc || '-')}）</h4>
      <div class="kv-grid">
        <div class="kv-item"><span>校正後單價</span><b class="big">${r.adj_price.toFixed(2)} 萬/坪</b></div>
        <div class="kv-item"><span>預估基準日總價（含${r.car_count}車位）</span><b class="big">${(r.est_total_price ?? Math.round(r.total_price)).toLocaleString()} 萬元</b></div>
        <div class="kv-item"><span>同樓層價差</span><b class="${r.floor_delta < 0 ? 'txt-neg' : 'txt-pos'}" style="font-size:16px">${fmtSign(r.floor_delta, 2)} 萬/坪</b></div>
        <div class="kv-item"><span>較原總價變動</span><b class="${(r.est_total_delta ?? 0) >= 0 ? 'txt-pos' : 'txt-neg'}">${fmtSign(r.est_total_delta ?? 0, 0)} 萬元（原 ${r.total_price.toLocaleString()} 萬）</b></div>
        <div class="kv-item"><span>${r.car_restored ? '還原純屋單價' : '原始成交單價'}</span><b>${r.unit_price.toFixed(2)} 萬/坪${r.car_restored ? ` <small class="txt-muted">(未拆 ${r.raw_moi_unit_price})</small>` : ''}</b></div>
        <div class="kv-item"><span>時間校正調整</span><b>${fmtSign(r.time_delta, 2)} 萬 (${fmtSign(r.time_delta_pct, 1)}%)</b></div>
      </div>
      <div style="margin-top:8px;font-size:11.5px;color:#5F6672;background:#FFFFFF;border:1px solid #E5E2D9;border-radius:5px;padding:6px 9px;font-variant-numeric:tabular-nums;">
        預估總價算式：${r.adj_price.toFixed(2)} 萬/坪 × ${r.house_area ?? '-'} 坪 ＋ 預估 ${r.car_count} 車位 ${r.est_car_price ?? 0} 萬 ≈ <strong>${(r.est_total_price ?? Math.round(r.total_price)).toLocaleString()} 萬</strong>
      </div>
    </div>

    <div class="drawer-section">
      <h4>坪數與公設結構</h4>
      <div class="kv-grid">
        <div class="kv-item"><span>房屋面積（不含車位）</span><b>${r.house_area ?? '-'} 坪</b></div>
        <div class="kv-item"><span>主建物佔比 / 估算主建</span><b>${r.main_ratio ?? '-'}% / ${r.main_area ?? '-'} 坪</b></div>
        <div class="kv-item"><span>總移轉面積（含車位）</span><b>${r.total_area ?? '-'} 坪</b></div>
        <div class="kv-item"><span>估算公設比</span><b>${r.public_ratio != null ? r.public_ratio + '%' : '-'}</b></div>
      </div>
    </div>

    <div class="drawer-section">
      <h4>車位明細</h4>
      <div class="mini-peer-list">${carHtml}</div>
    </div>

    ${handoverHtml}
    ${historyHtml}

    <div class="drawer-section">
      <h4>同樓層（${r.floor}F）所有戶別校正單價對照（點擊切換）</h4>
      <div class="mini-peer-list">
        ${peers.map(p => `
          <div class="mini-peer-row clickable ${p.unit === r.unit ? 'is-self' : ''}" data-peer-key="${p.floor}|${esc(p.unit)}">
            <span>${esc(p.unit)}${p.door ? ` (${esc(p.door)})` : ''} · ${p.house_area ?? '-'}坪 · ${esc(p.ym)}</span>
            <span><strong>${p.adj_price.toFixed(2)} 萬</strong> <small class="${p.floor_delta < 0 ? 'txt-neg' : 'txt-pos'}">(${fmtSign(p.floor_delta, 1)})</small></span>
          </div>
        `).join('')}
      </div>
    </div>

    ${r.note ? `<div class="drawer-section"><h4>實登備註</h4><div style="font-size:12.5px;color:#4A515C">${esc(r.note)}</div></div>` : ''}
  `;

  const renderDrawerChart = () => {
    const box = document.getElementById('drawer-history-chart-box');
    const ulMetricSeg = document.getElementById('drawer-ul-metric-seg');
    ulMetricSeg.classList.toggle('hidden', historyChartMode !== 'unit_line');
    if (historyChartMode === 'self') {
      renderSingleUnitHistoryChart(box, singleHistory, analysis, { tooltip });
    } else {
      renderUnitLineTimeChart(box, unitLineRecs, analysis, {
        unitName: r.unit,
        unitColor,
        metric: unitLineMetric,
        highlightFloor: r.floor,
        tooltip,
        onSelectRecord: (nextEntry) => openDetailDrawer(nextEntry, analysis),
      });
    }
  };
  renderDrawerChart();

  bodyEl.querySelectorAll('#drawer-hist-mode-seg .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      bodyEl.querySelectorAll('#drawer-hist-mode-seg .seg-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      historyChartMode = btn.dataset.hm;
      renderDrawerChart();
    });
  });

  bodyEl.querySelectorAll('#drawer-ul-metric-seg .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      bodyEl.querySelectorAll('#drawer-ul-metric-seg .seg-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      unitLineMetric = btn.dataset.m;
      renderDrawerChart();
    });
  });

  bodyEl.querySelectorAll('[data-peer-key]').forEach(row => {
    row.addEventListener('click', () => {
      const nextEntry = analysis.cellMap.get(row.dataset.peerKey);
      if (nextEntry) openDetailDrawer(nextEntry, analysis);
    });
  });

  backdrop.classList.remove('hidden');
  drawer.classList.remove('hidden');
}

function closeDetailDrawer() {
  document.getElementById('drawer-backdrop').classList.add('hidden');
  document.getElementById('detail-drawer').classList.add('hidden');
}

function switchTab(tabName) {
  appState.activeTab = tabName;
  appState.showOverview = false;
  document.querySelectorAll('#main-tabs .tab-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  renderAll();
}

function exportCurrentCsv() {
  const analysis = appState.lastAnalysis;
  const proj = getCurrentProject();
  if (!analysis || !proj) return;

  const headers = ['建案', '戶別', '門牌', '樓層', '交易日期', '實登原單價(萬/坪)', '純屋單價(萬/坪)', '時間校正調整(萬/坪)', '校正後單價(萬/坪)', '同樓層價差(萬/坪)', '原總價(萬)', '預估基準日總價(萬)', '原車位(萬)', '預估車位(萬)', '車位數', '房屋面積(坪)', '總面積(坪)', '主建物佔比(%)', '格局', '備註'];
  const lines = [headers.join(',')];
  for (const r of analysis.records) {
    const vals = [
      proj.name, r.unit, r.door, r.floor, r.date_roc, r.raw_moi_unit_price ?? r.unit_price, r.unit_price, r.time_delta, r.adj_price,
      r.floor_delta, r.total_price, r.est_total_price ?? r.total_price, r.car_price, r.est_car_price ?? r.car_price, r.car_count, r.house_area ?? '', r.total_area ?? '',
      r.main_ratio ?? '', r.layout ?? '', (r.note || '').replace(/,/g, '；')
    ];
    lines.push(vals.map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));
  }

  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${proj.name}_實價登錄校正分析.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function renderAll() {
  renderTopbar();

  const ribbon = document.getElementById('control-ribbon');
  const tabs = document.getElementById('main-tabs');
  const overviewEl = document.getElementById('view-overview');
  const viewIds = ['matrix', 'units', 'floors', 'time', 'table'];

  if (appState.showOverview || !appState.projects.length) {
    ribbon.classList.add('hidden');
    tabs.classList.add('hidden');
    viewIds.forEach(v => document.getElementById(`view-${v}`).classList.add('hidden'));
    overviewEl.classList.remove('hidden');
    renderOverviewView();
    return;
  }

  ribbon.classList.remove('hidden');
  tabs.classList.remove('hidden');
  overviewEl.classList.add('hidden');

  const proj = getCurrentProject();
  const analysis = analyzeProject(proj, appState);
  appState.lastAnalysis = analysis;

  renderControlRibbon(proj, analysis);

  viewIds.forEach(v => {
    document.getElementById(`view-${v}`).classList.toggle('hidden', appState.activeTab !== v);
  });

  if (appState.activeTab === 'matrix') {
    renderKPIsAndInsights(proj, analysis);
    renderElevationMatrix(document.getElementById('elevation-matrix-wrap'), analysis, {
      colorMode: appState.matrixColorMode,
      showTooltip: appState.matrixShowTooltip,
      highlightFloor: appState.highlightFloor,
      tooltip,
      onSelectRecord: (entry) => openDetailDrawer(entry, analysis),
      onSelectUnitHeader: (u) => openUnitHistoryDrawer(u, analysis),
    });
  } else if (appState.activeTab === 'units') {
    renderUnitDiffChart(document.getElementById('unit-diff-chart-wrap'), analysis, {
      tooltip,
      onToggleUnit: (u) => openUnitHistoryDrawer(u, analysis),
    });
    renderUnitTable(analysis);
    renderFloorLineChart(document.getElementById('unit-delta-floor-chart-wrap'), analysis, {
      metric: 'delta',
      focusedUnit: appState.focusedUnit,
      tooltip,
      onFocusUnit: (u) => { appState.focusedUnit = u; renderAll(); },
      onSelectRecord: (entry) => openDetailDrawer(entry, analysis),
    });
  } else if (appState.activeTab === 'floors') {
    renderFloorLineChart(document.getElementById('floor-trajectory-chart-wrap'), analysis, {
      metric: appState.floorLineMetric,
      focusedUnit: appState.focusedUnit,
      tooltip,
      onFocusUnit: (u) => { appState.focusedUnit = u; renderAll(); },
      onSelectRecord: (entry) => openDetailDrawer(entry, analysis),
    });
    renderAnomaliesList(analysis);
    renderHedonicFloorCurve(document.getElementById('hedonic-floor-chart-wrap'), analysis, { tooltip });
  } else if (appState.activeTab === 'time') {
    renderTimeCalibrationChart(document.getElementById('time-chart-wrap'), analysis, {
      tooltip,
      onSelectRecord: (entry) => openDetailDrawer(entry, analysis),
    });
    renderTimeTables(analysis);
  } else if (appState.activeTab === 'table') {
    renderFullTable(analysis);
  }
}

/* ==================== IMPORT MODAL LOGIC ==================== */
let pendingFiles = [];

function openImportModal() {
  pendingFiles = [];
  document.getElementById('import-project-name').value = '';
  document.getElementById('import-file-list').innerHTML = '';
  document.getElementById('import-submit').disabled = true;
  document.getElementById('import-submit').textContent = appState.serverOnline ? '開始解析並匯入' : '開始本機解析並預覽';
  const st = document.getElementById('import-status');
  st.classList.add('hidden');

  const isClientOnly = !appState.serverOnline;
  document.getElementById('import-modal-title').textContent = isClientOnly
    ? '試算我的建案（純瀏覽器本機解析）'
    : '匯入內政部實價登錄檔案';
  document.getElementById('import-client-notice').classList.toggle('hidden', !isClientOnly);
  document.getElementById('import-moi-steps').classList.toggle('hidden', !isClientOnly);
  document.getElementById('import-server-options').classList.toggle('hidden', isClientOnly);
  document.getElementById('import-local-tip').classList.toggle('hidden', isClientOnly);

  document.getElementById('import-modal').classList.remove('hidden');
}

function closeImportModal() {
  document.getElementById('import-modal').classList.add('hidden');
}

function addImportFiles(fileList) {
  for (const f of fileList) {
    if (!/\.(xls|xlsx|csv)$/i.test(f.name)) continue;
    if (!pendingFiles.some(x => x.name === f.name && x.size === f.size)) {
      pendingFiles.push(f);
    }
  }
  const listEl = document.getElementById('import-file-list');
  listEl.innerHTML = pendingFiles.map((f, i) => `
    <div class="import-file-item">
      <span>${esc(f.name)} <small class="txt-muted">(${(f.size / 1024).toFixed(1)} KB)</small></span>
      <button class="link-btn" data-rm="${i}">移除</button>
    </div>
  `).join('');
  listEl.querySelectorAll('[data-rm]').forEach(btn => {
    btn.addEventListener('click', () => {
      pendingFiles.splice(Number(btn.dataset.rm), 1);
      addImportFiles([]);
    });
  });

  const nameInput = document.getElementById('import-project-name');
  if (!nameInput.value.trim() && pendingFiles.length) {
    const base = pendingFiles[0].name.replace(/\.(xls|xlsx|csv)$/i, '');
    if (!/^(預售屋|買賣紀錄|買賣|實價|price)/i.test(base)) {
      nameInput.value = base;
    }
  }
  document.getElementById('import-submit').disabled = !pendingFiles.length;
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function submitImport() {
  const st = document.getElementById('import-status');
  const submitBtn = document.getElementById('import-submit');
  const rawName = document.getElementById('import-project-name').value.trim();
  const isClientOnly = !appState.serverOnline;

  submitBtn.disabled = true;
  submitBtn.textContent = '解析中...';
  st.classList.add('hidden');

  try {
    if (isClientOnly) {
      if (!window.HPTClientParser) {
        throw new Error('瀏覽器解析模組未載入，請重新整理網頁。');
      }
      const proj = await window.HPTClientParser.parseBrowserFiles(rawName, pendingFiles);
      const existingIdx = appState.projects.findIndex(p => p.is_client_preview && p.name === proj.name);
      if (existingIdx >= 0) appState.projects[existingIdx] = proj;
      else appState.projects.push(proj);

      appState.currentProjectId = proj.id;
      appState.showOverview = false;
      initProjectDefaults(getCurrentProject());
      closeImportModal();
      renderAll();
      return;
    }

    const projectName = rawName || '新建案';
    const saveToDisk = document.getElementById('import-save-disk').checked;
    const isPrivate = document.getElementById('import-is-private')?.checked || false;

    const filesPayload = [];
    for (const f of pendingFiles) {
      const b64 = await fileToBase64(f);
      filesPayload.push({ name: f.name, contentBase64: b64 });
    }

    const resp = await fetch('/api/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectName, saveToDisk, isPrivate, files: filesPayload }),
    });
    const result = await resp.json();
    if (!resp.ok || !result.ok) {
      throw new Error(result.error || '匯入失敗');
    }

    if (result.workspace && result.workspace.projects) {
      const previews = appState.projects.filter(p => p.is_client_preview);
      appState.projects = [...result.workspace.projects, ...previews];
    } else if (result.project) {
      const idx = appState.projects.findIndex(p => p.id === result.project.id);
      if (idx >= 0) appState.projects[idx] = result.project;
      else appState.projects.push(result.project);
    }

    appState.currentProjectId = result.project.id;
    appState.showOverview = false;
    initProjectDefaults(getCurrentProject());
    closeImportModal();
    renderAll();
  } catch (err) {
    st.className = 'import-status err';
    st.textContent = err.message;
    st.classList.remove('hidden');
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = appState.serverOnline ? '開始解析並匯入' : '開始本機解析並預覽';
  }
}

/* ==================== BIND ALL EVENTS ==================== */
function bindEvents() {
  document.getElementById('project-select').addEventListener('change', (e) => {
    appState.currentProjectId = e.target.value;
    appState.showOverview = false;
    initProjectDefaults(getCurrentProject());
    renderAll();
  });

  document.getElementById('btn-overview').addEventListener('click', () => {
    appState.showOverview = !appState.showOverview;
    renderAll();
  });
  document.getElementById('btn-back-project').addEventListener('click', () => {
    appState.showOverview = false;
    renderAll();
  });

  document.getElementById('btn-rescan').addEventListener('click', async () => {
    const btn = document.getElementById('btn-rescan');
    btn.textContent = '掃描中...';
    await loadWorkspaceData(true);
    btn.innerHTML = '<span class="btn-ico">↻</span> 重新掃描';
    renderAll();
  });

  // Tabs
  document.querySelectorAll('#main-tabs .tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Calibration controls
  document.querySelectorAll('#calib-mode-group .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      appState.calibMode = btn.dataset.mode;
      renderAll();
    });
  });

  document.getElementById('manual-rate-slider').addEventListener('input', (e) => {
    appState.manualAnnualPct = Number(e.target.value);
    renderAll();
  });

  document.getElementById('ref-date-select').addEventListener('change', (e) => {
    appState.refDateMode = e.target.value;
    renderAll();
  });

  document.getElementById('baseline-select').addEventListener('change', (e) => {
    appState.baselineMode = e.target.value;
    renderAll();
  });

  document.querySelectorAll('#dataset-seg .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      appState.datasetMode = btn.dataset.ds;
      renderAll();
    });
  });

  // Unit presets
  document.getElementById('btn-units-all').addEventListener('click', () => {
    const proj = getCurrentProject();
    if (!proj) return;
    appState.selectedUnits = new Set(getVisibleProjectUnits(proj).map(u => u.unit));
    renderAll();
  });
  document.getElementById('btn-units-uncapped').addEventListener('click', () => {
    const proj = getCurrentProject();
    if (!proj) return;
    const uncapped = getVisibleProjectUnits(proj).filter(u => u.cap_count < 4).map(u => u.unit);
    if (uncapped.length) {
      appState.selectedUnits = new Set(uncapped);
      renderAll();
    }
  });

  // Filter checkboxes & floor range
  document.getElementById('chk-exclude-cap-trend').addEventListener('change', (e) => {
    appState.excludeCappedFromTrend = e.target.checked;
    renderAll();
  });
  document.getElementById('chk-exclude-rough').addEventListener('change', (e) => {
    appState.excludeRoughShell = e.target.checked;
    renderAll();
  });
  document.getElementById('chk-exclude-cancel').addEventListener('change', (e) => {
    appState.excludeCancelled = e.target.checked;
    renderAll();
  });
  document.getElementById('chk-exclude-related').addEventListener('change', (e) => {
    appState.excludeRelatedParty = e.target.checked;
    renderAll();
  });
  document.getElementById('chk-smart-split').addEventListener('change', (e) => {
    appState.smartSplitCar = e.target.checked;
    renderAll();
  });
  document.getElementById('chk-exclude-unsplit').addEventListener('change', (e) => {
    appState.excludeUnsplitCar = e.target.checked;
    renderAll();
  });

  const fMinEl = document.getElementById('floor-min-input');
  const fMaxEl = document.getElementById('floor-max-input');
  const onFloorChange = () => {
    appState.floorMin = fMinEl.value !== '' ? Number(fMinEl.value) : null;
    appState.floorMax = fMaxEl.value !== '' ? Number(fMaxEl.value) : null;
    renderAll();
  };
  fMinEl.addEventListener('change', onFloorChange);
  fMaxEl.addEventListener('change', onFloorChange);
  document.getElementById('btn-floor-reset').addEventListener('click', () => {
    fMinEl.value = '';
    fMaxEl.value = '';
    appState.floorMin = null;
    appState.floorMax = null;
    appState.highlightFloor = null;
    renderAll();
  });

  // Matrix color mode & tooltip toggle
  document.getElementById('chk-matrix-tooltip').addEventListener('change', (e) => {
    appState.matrixShowTooltip = e.target.checked;
    if (!appState.matrixShowTooltip) tooltip.hide();
    renderAll();
  });
  document.querySelectorAll('#matrix-mode-group .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#matrix-mode-group .seg-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      appState.matrixColorMode = btn.dataset.mm;
      renderAll();
    });
  });

  // Floor trajectory metric
  document.querySelectorAll('#floor-metric-group .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#floor-metric-group .seg-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      appState.floorLineMetric = btn.dataset.fm;
      renderAll();
    });
  });

  // Table search & export
  document.getElementById('table-search').addEventListener('input', (e) => {
    appState.tableSearch = e.target.value;
    if (appState.lastAnalysis) renderFullTable(appState.lastAnalysis);
  });
  document.getElementById('btn-export-csv').addEventListener('click', exportCurrentCsv);

  // Drawer
  document.getElementById('drawer-backdrop').addEventListener('click', closeDetailDrawer);
  document.getElementById('drawer-close').addEventListener('click', closeDetailDrawer);

  // Import modal & preview removal
  document.getElementById('btn-import').addEventListener('click', openImportModal);
  document.getElementById('btn-remove-preview')?.addEventListener('click', () => {
    const proj = getCurrentProject();
    if (!proj || !proj.is_client_preview) return;
    appState.projects = appState.projects.filter(p => p.id !== proj.id);
    appState.currentProjectId = appState.projects[0]?.id || null;
    initProjectDefaults(getCurrentProject());
    renderAll();
  });
  document.getElementById('import-close').addEventListener('click', closeImportModal);
  document.getElementById('import-cancel').addEventListener('click', closeImportModal);
  document.getElementById('import-submit').addEventListener('click', submitImport);

  const dz = document.getElementById('dropzone');
  const fi = document.getElementById('import-file-input');
  dz.addEventListener('click', () => fi.click());
  fi.addEventListener('change', (e) => addImportFiles(e.target.files));
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('dragover'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('dragover');
    addImportFiles(e.dataTransfer.files);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeDetailDrawer();
      closeImportModal();
    }
  });
}

async function init() {
  bindEvents();
  await loadWorkspaceData(false);
  renderAll();
}

init();
})();
