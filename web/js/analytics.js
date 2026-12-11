/**
 * Real Estate Hedonic Time-Calibration & Floor/Unit Differential Analytics Engine
 * Pure ES Module — runs live in <5ms on every filter/calibration change.
 */

(function (global) {
const UNIT_PALETTE = [
  '#0F6B6E', // Deep Architectural Teal
  '#D95F3B', // Warm Terracotta
  '#2E5FA8', // Slate Cobalt
  '#B8860B', // Burnished Ochre
  '#7A4E9D', // Muted Plum
  '#2F855A', // Forest Sage
  '#C2416E', // Crimson Rose
  '#4A6B82', // Steel Blue
  '#8C5A3C', // Umber
  '#0E7490', // Deep Cyan
  '#65A30D', // Olive Green
  '#9333EA', // Violet
];

function getUnitColor(unitName, allUnits) {
  const idx = allUnits.indexOf(unitName);
  return UNIT_PALETTE[(idx >= 0 ? idx : 0) % UNIT_PALETTE.length];
}

function parseDateMs(iso) {
  if (!iso) return 0;
  const [y, m, d] = iso.split('-').map(Number);
  return Date.UTC(y, (m || 1) - 1, d || 1);
}

function formatRocDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return `${y - 1911}/${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}`;
}

function formatRocYm(year, month) {
  return `${year - 1911}/${String(month).padStart(2, '0')}`;
}

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function mean(arr) {
  if (!arr.length) return null;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

/** Gaussian elimination with partial pivoting for A * x = b */
function solveLinearSystem(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivot = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivot = r;
      }
    }
    if (maxAbs < 1e-12) continue;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const div = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) {
        M[r][j] -= factor * M[col][j];
      }
    }
  }
  return M.map(row => row[n]);
}

/**
 * Fit joint hedonic model:
 *   log(unit_price) = intercept + time_effect(t) + unit_effect(u) + floor_effect(f) + rough_effect
 */
function fitHedonicModel(trainRecords, allRecords, options) {
  const { calibMode, manualAnnualPct, refDateMode } = options;

  const validAll = allRecords.filter(r => r.unit_price > 0 && r.date);
  if (!validAll.length) {
    return {
      mode: calibMode,
      r2: null,
      annualizedPct: 0,
      monthlyPct: 0,
      totalSpanPct: 0,
      refDate: '',
      refDateRoc: '',
      trainCount: 0,
      excludedCapCount: 0,
      timeCurve: [],
      unitEffects: {},
      floorEffects: {},
      adjustRecord: (r) => ({ adjPrice: r.unit_price, timeFactor: 1, timeDelta: 0, timeDeltaPct: 0 }),
    };
  }

  const allMs = validAll.map(r => parseDateMs(r.date)).sort((a, b) => a - b);
  const minMs = allMs[0];
  const maxMs = allMs[allMs.length - 1];
  const medMs = allMs[Math.floor(allMs.length / 2)];
  const refMs = refDateMode === 'earliest' ? minMs : (refDateMode === 'median' ? medMs : maxMs);
  const refIso = new Date(refMs).toISOString().slice(0, 10);

  const MS_PER_MONTH = 30.4375 * 86400 * 1000;
  const spanMonths = Math.max(0.01, (maxMs - minMs) / MS_PER_MONTH);

  // Build period buckets (monthly if <= 42 months, quarterly if > 42 months)
  const useQuarterly = spanMonths > 42;
  const minDt = new Date(minMs);
  const maxDt = new Date(maxMs);
  const buckets = [];
  if (!useQuarterly) {
    let y = minDt.getUTCFullYear();
    let m = minDt.getUTCMonth() + 1;
    const endY = maxDt.getUTCFullYear();
    const endM = maxDt.getUTCMonth() + 1;
    while (y < endY || (y === endY && m <= endM)) {
      const midMs = Date.UTC(y, m - 1, 15);
      buckets.push({
        key: `${y}-${String(m).padStart(2, '0')}`,
        label: formatRocYm(y, m),
        year: y,
        month: m,
        midMs,
      });
      m++;
      if (m > 12) { m = 1; y++; }
    }
  } else {
    let y = minDt.getUTCFullYear();
    let q = Math.floor(minDt.getUTCMonth() / 3) + 1;
    const endY = maxDt.getUTCFullYear();
    const endQ = Math.floor(maxDt.getUTCMonth() / 3) + 1;
    while (y < endY || (y === endY && q <= endQ)) {
      const midMonth = (q - 1) * 3 + 2;
      buckets.push({
        key: `${y}-Q${q}`,
        label: `${y - 1911}Q${q}`,
        year: y,
        quarter: q,
        midMs: Date.UTC(y, midMonth - 1, 15),
      });
      q++;
      if (q > 4) { q = 1; y++; }
    }
  }

  const bucketKeyOf = (iso) => {
    const [y, m] = iso.split('-').map(Number);
    if (!useQuarterly) return `${y}-${String(m).padStart(2, '0')}`;
    const q = Math.floor((m - 1) / 3) + 1;
    return `${y}-Q${q}`;
  };
  const bucketIdxMap = new Map(buckets.map((b, i) => [b.key, i]));

  // Raw bucket averages (across all active filtered records)
  const rawByBucket = buckets.map(() => []);
  for (const r of validAll) {
    const bi = bucketIdxMap.get(bucketKeyOf(r.date));
    if (bi !== undefined) rawByBucket[bi].push(r.unit_price);
  }

  // Calibration training set
  const train = trainRecords.filter(r => r.unit_price > 0 && r.date && r.floor !== null && r.floor !== undefined);
  const excludedCapCount = validAll.length - train.length;

  // Helper to fit unit + floor effects given a fixed time log-index function tauFn(ms)
  const fitUnitFloorEffects = (recs, tauFn) => {
    const uList = [...new Set(recs.map(r => r.unit))].sort();
    const fList = [...new Set(recs.map(r => r.floor))].sort((a, b) => a - b);
    if (!recs.length || uList.length < 1 || fList.length < 1) {
      return { unitEffects: {}, floorEffects: {}, r2: null };
    }
    const U = uList.length;
    const F = fList.length;
    const P = 1 + Math.max(0, U - 1) + Math.max(0, F - 1);
    const A = Array.from({ length: P }, () => new Array(P).fill(0));
    const bVec = new Array(P).fill(0);

    for (const r of recs) {
      const y = Math.log(r.unit_price) - tauFn(parseDateMs(r.date));
      const idx = [0];
      const ui = uList.indexOf(r.unit);
      if (ui > 0) idx.push(ui);
      const fi = fList.indexOf(r.floor);
      if (fi > 0) idx.push((U - 1) + fi);
      for (const i of idx) {
        bVec[i] += y;
        for (const j of idx) A[i][j] += 1;
      }
    }
    for (let j = 1; j < P; j++) A[j][j] += 1e-3;
    const beta = solveLinearSystem(A, bVec);

    const rawU = { [uList[0]]: 0 };
    for (let i = 1; i < U; i++) rawU[uList[i]] = beta[i];
    const meanU = mean(Object.values(rawU)) || 0;
    const unitEffects = {};
    for (const u of uList) unitEffects[u] = (Math.exp(rawU[u] - meanU) - 1) * 100;

    const rawF = { [fList[0]]: 0 };
    for (let i = 1; i < F; i++) rawF[fList[i]] = beta[(U - 1) + i];
    const medFVal = rawF[fList[Math.floor(F / 2)]] || 0;
    const floorEffects = {};
    for (const f of fList) floorEffects[f] = (Math.exp(rawF[f] - medFVal) - 1) * 100;

    // R2 on original log(unit_price)
    const ys = recs.map(r => Math.log(r.unit_price));
    const yMean = mean(ys);
    let ssTot = 0, ssRes = 0;
    for (let k = 0; k < recs.length; k++) {
      const r = recs[k];
      const ui = uList.indexOf(r.unit);
      const fi = fList.indexOf(r.floor);
      const pred = beta[0] + tauFn(parseDateMs(r.date)) + (ui > 0 ? beta[ui] : 0) + (fi > 0 ? beta[(U - 1) + fi] : 0);
      ssTot += (ys[k] - yMean) ** 2;
      ssRes += (ys[k] - pred) ** 2;
    }
    const r2 = ssTot > 1e-10 ? Math.max(0, 1 - ssRes / ssTot) : null;
    return { unitEffects, floorEffects, r2 };
  };

  // Mode: NONE
  if (calibMode === 'none' || train.length < 4 || spanMonths < 0.5) {
    const { unitEffects, floorEffects, r2 } = fitUnitFloorEffects(train.length ? train : validAll, () => 0);
    const baseRaw = mean(validAll.map(r => r.unit_price)) || 1;
    const timeCurve = buckets.map((bk, i) => ({
      ...bk,
      count: rawByBucket[i].length,
      rawAvg: rawByBucket[i].length ? mean(rawByBucket[i]) : null,
      indexPct: 0,
      modelPrice: baseRaw,
    }));
    return {
      mode: calibMode === 'none' ? 'none' : 'none',
      fallbackReason: calibMode !== 'none' ? '樣本數或時間跨度不足，改顯示原始單價' : '',
      r2,
      annualizedPct: 0,
      monthlyPct: 0,
      totalSpanPct: 0,
      refDate: refIso,
      refDateRoc: formatRocDate(refIso),
      trainCount: train.length,
      excludedCapCount,
      useQuarterly,
      timeCurve,
      unitEffects,
      floorEffects,
      adjustRecord: (r) => ({ adjPrice: r.unit_price, timeFactor: 1, timeDelta: 0, timeDeltaPct: 0 }),
    };
  }

  // Mode: MANUAL
  if (calibMode === 'manual') {
    const annualRate = (manualAnnualPct || 0) / 100;
    const monthlyLogRate = Math.log(Math.max(0.1, 1 + annualRate)) / 12;
    const tauFn = (ms) => monthlyLogRate * ((ms - minMs) / MS_PER_MONTH);
    const tauRef = tauFn(refMs);
    const { unitEffects, floorEffects, r2 } = fitUnitFloorEffects(train, tauFn);

    const refAvgPrice = mean(validAll.map(r => r.unit_price * Math.exp(tauRef - tauFn(parseDateMs(r.date))))) || 1;
    const timeCurve = buckets.map((bk, i) => {
      const tVal = tauFn(bk.midMs);
      return {
        ...bk,
        count: rawByBucket[i].length,
        rawAvg: rawByBucket[i].length ? mean(rawByBucket[i]) : null,
        indexPct: (Math.exp(tVal) - 1) * 100,
        modelPrice: refAvgPrice * Math.exp(tVal - tauRef),
      };
    });

    return {
      mode: 'manual',
      r2,
      annualizedPct: manualAnnualPct || 0,
      monthlyPct: (Math.exp(monthlyLogRate) - 1) * 100,
      totalSpanPct: (Math.exp(tauFn(maxMs)) - 1) * 100,
      refDate: refIso,
      refDateRoc: formatRocDate(refIso),
      trainCount: train.length,
      excludedCapCount,
      useQuarterly,
      timeCurve,
      unitEffects,
      floorEffects,
      adjustRecord: (r) => {
        const t = tauFn(parseDateMs(r.date));
        const factor = Math.exp(tauRef - t);
        const adj = r.unit_price * factor;
        return {
          adjPrice: adj,
          timeFactor: factor,
          timeDelta: adj - r.unit_price,
          timeDeltaPct: (factor - 1) * 100,
        };
      },
    };
  }

  // Joint Hedonic Models (LINEAR or SMOOTH)
  const uList = [...new Set(train.map(r => r.unit))].sort();
  const fList = [...new Set(train.map(r => r.floor))].sort((a, b) => a - b);
  const hasRough = train.some(r => r.rough_shell) && train.some(r => !r.rough_shell);
  const U = uList.length;
  const F = fList.length;

  if (calibMode === 'linear' || buckets.length < 3) {
    // log(P) = b0 + r * months + unit_dummies + floor_dummies + rough_dummy
    const P = 2 + (U - 1) + (F - 1) + (hasRough ? 1 : 0);
    const A = Array.from({ length: P }, () => new Array(P).fill(0));
    const bVec = new Array(P).fill(0);

    for (const r of train) {
      const months = (parseDateMs(r.date) - minMs) / MS_PER_MONTH;
      const vec = new Array(P).fill(0);
      vec[0] = 1;
      vec[1] = months;
      const ui = uList.indexOf(r.unit);
      if (ui > 0) vec[1 + ui] = 1;
      const fi = fList.indexOf(r.floor);
      if (fi > 0) vec[1 + (U - 1) + fi] = 1;
      if (hasRough && r.rough_shell) vec[P - 1] = 1;

      const y = Math.log(r.unit_price);
      for (let j = 0; j < P; j++) {
        if (vec[j] === 0) continue;
        bVec[j] += vec[j] * y;
        for (let k = 0; k < P; k++) {
          if (vec[k] === 0) continue;
          A[j][k] += vec[j] * vec[k];
        }
      }
    }
    for (let j = 1; j < P; j++) A[j][j] += 1e-4;
    const beta = solveLinearSystem(A, bVec);

    const rSlope = beta[1];
    const tauFn = (ms) => rSlope * ((ms - minMs) / MS_PER_MONTH);
    const tauRef = tauFn(refMs);

    // Compute R2
    const ys = train.map(r => Math.log(r.unit_price));
    const yMean = mean(ys);
    let ssTot = 0, ssRes = 0;
    for (let i = 0; i < train.length; i++) {
      const r = train[i];
      const ui = uList.indexOf(r.unit);
      const fi = fList.indexOf(r.floor);
      let pred = beta[0] + tauFn(parseDateMs(r.date));
      if (ui > 0) pred += beta[1 + ui];
      if (fi > 0) pred += beta[1 + (U - 1) + fi];
      if (hasRough && r.rough_shell) pred += beta[P - 1];
      ssTot += (ys[i] - yMean) ** 2;
      ssRes += (ys[i] - pred) ** 2;
    }
    const r2 = ssTot > 1e-10 ? Math.max(0, 1 - ssRes / ssTot) : null;

    // Unit & Floor effects
    const rawU = { [uList[0]]: 0 };
    for (let i = 1; i < U; i++) rawU[uList[i]] = beta[1 + i];
    const meanU = mean(Object.values(rawU)) || 0;
    const unitEffects = {};
    for (const u of uList) unitEffects[u] = (Math.exp(rawU[u] - meanU) - 1) * 100;

    const rawF = { [fList[0]]: 0 };
    for (let i = 1; i < F; i++) rawF[fList[i]] = beta[1 + (U - 1) + i];
    const medFVal = rawF[fList[Math.floor(F / 2)]] || 0;
    const floorEffects = {};
    for (const f of fList) floorEffects[f] = (Math.exp(rawF[f] - medFVal) - 1) * 100;

    const refAvgPrice = mean(validAll.map(r => r.unit_price * Math.exp(tauRef - tauFn(parseDateMs(r.date))))) || 1;
    const timeCurve = buckets.map((bk, i) => {
      const tVal = tauFn(bk.midMs);
      return {
        ...bk,
        count: rawByBucket[i].length,
        rawAvg: rawByBucket[i].length ? mean(rawByBucket[i]) : null,
        indexPct: (Math.exp(tVal) - 1) * 100,
        modelPrice: refAvgPrice * Math.exp(tVal - tauRef),
      };
    });

    return {
      mode: 'linear',
      r2,
      annualizedPct: (Math.exp(rSlope * 12) - 1) * 100,
      monthlyPct: (Math.exp(rSlope) - 1) * 100,
      totalSpanPct: (Math.exp(tauFn(maxMs)) - 1) * 100,
      refDate: refIso,
      refDateRoc: formatRocDate(refIso),
      trainCount: train.length,
      excludedCapCount,
      useQuarterly,
      timeCurve,
      unitEffects,
      floorEffects,
      adjustRecord: (r) => {
        const t = tauFn(parseDateMs(r.date));
        const factor = Math.exp(tauRef - t);
        const adj = r.unit_price * factor;
        return {
          adjPrice: adj,
          timeFactor: factor,
          timeDelta: adj - r.unit_price,
          timeDeltaPct: (factor - 1) * 100,
        };
      },
    };
  }

  // SMOOTH MONTHLY/QUARTERLY HEDONIC TIME INDEX
  // Parameters: [0]=intercept, [1..M-1]=tau[1..M-1] (tau[0]=0), [M..M+U-2]=units, [M+U-1..]=floors, [last]=rough
  const M = buckets.length;
  const P = 1 + (M - 1) + (U - 1) + (F - 1) + (hasRough ? 1 : 0);
  const A = Array.from({ length: P }, () => new Array(P).fill(0));
  const bVec = new Array(P).fill(0);

  for (const r of train) {
    const idx = [0];
    const mi = bucketIdxMap.get(bucketKeyOf(r.date));
    if (mi > 0) idx.push(mi);
    const ui = uList.indexOf(r.unit);
    if (ui > 0) idx.push((M - 1) + ui);
    const fi = fList.indexOf(r.floor);
    if (fi > 0) idx.push((M - 1) + (U - 1) + fi);
    if (hasRough && r.rough_shell) idx.push(P - 1);

    const y = Math.log(r.unit_price);
    for (const j of idx) {
      bVec[j] += y;
      for (const k of idx) A[j][k] += 1;
    }
  }

  // Second-difference smoothness penalty on time index tau[0..M-1] (tau[0] = 0)
  const lam2 = train.length < 30 ? 5.0 : 2.8;
  for (let t = 1; t < M - 1; t++) {
    const terms = [];
    if (t - 1 > 0) terms.push([t - 1, 1]);
    terms.push([t, -2]);
    terms.push([t + 1, 1]);
    for (const [i1, c1] of terms) {
      for (const [i2, c2] of terms) {
        A[i1][i2] += lam2 * c1 * c2;
      }
    }
  }
  // Gentle first-difference damping at sparse boundaries so single-sample ends stay stable
  const lam1 = 0.08;
  for (let t = 0; t < M - 1; t++) {
    const terms = [];
    if (t > 0) terms.push([t, -1]);
    terms.push([t + 1, 1]);
    for (const [i1, c1] of terms) {
      for (const [i2, c2] of terms) {
        A[i1][i2] += lam1 * c1 * c2;
      }
    }
  }
  // Tiny ridge for numerical stability on unit/floor dummies
  for (let j = M; j < P; j++) A[j][j] += 1e-3;

  const beta = solveLinearSystem(A, bVec);
  const taus = [0];
  for (let t = 1; t < M; t++) taus.push(beta[t]);

  // Smooth piecewise-linear interpolation of tau(ms) across bucket midpoints
  const tauFn = (ms) => {
    if (ms <= buckets[0].midMs) return taus[0];
    if (ms >= buckets[M - 1].midMs) return taus[M - 1];
    let lo = 0, hi = M - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (buckets[mid].midMs <= ms) lo = mid;
      else hi = mid;
    }
    const span = buckets[hi].midMs - buckets[lo].midMs;
    const w = span > 0 ? (ms - buckets[lo].midMs) / span : 0;
    return taus[lo] * (1 - w) + taus[hi] * w;
  };
  const tauRef = tauFn(refMs);

  // Compute R2
  const ys = train.map(r => Math.log(r.unit_price));
  const yMean = mean(ys);
  let ssTot = 0, ssRes = 0;
  for (let i = 0; i < train.length; i++) {
    const r = train[i];
    const mi = bucketIdxMap.get(bucketKeyOf(r.date));
    const ui = uList.indexOf(r.unit);
    const fi = fList.indexOf(r.floor);
    let pred = beta[0] + (mi > 0 ? taus[mi] : 0);
    if (ui > 0) pred += beta[(M - 1) + ui];
    if (fi > 0) pred += beta[(M - 1) + (U - 1) + fi];
    if (hasRough && r.rough_shell) pred += beta[P - 1];
    ssTot += (ys[i] - yMean) ** 2;
    ssRes += (ys[i] - pred) ** 2;
  }
  const r2 = ssTot > 1e-10 ? Math.max(0, 1 - ssRes / ssTot) : null;

  // Unit & floor effects
  const rawU = { [uList[0]]: 0 };
  for (let i = 1; i < U; i++) rawU[uList[i]] = beta[(M - 1) + i];
  const meanU = mean(Object.values(rawU)) || 0;
  const unitEffects = {};
  for (const u of uList) unitEffects[u] = (Math.exp(rawU[u] - meanU) - 1) * 100;

  const rawF = { [fList[0]]: 0 };
  for (let i = 1; i < F; i++) rawF[fList[i]] = beta[(M - 1) + (U - 1) + i];
  const medFVal = rawF[fList[Math.floor(F / 2)]] || 0;
  const floorEffects = {};
  for (const f of fList) floorEffects[f] = (Math.exp(rawF[f] - medFVal) - 1) * 100;

  const totalLogSpan = tauFn(maxMs) - tauFn(minMs);
  const totalSpanPct = (Math.exp(totalLogSpan) - 1) * 100;
  const annualizedPct = (Math.exp((totalLogSpan / spanMonths) * 12) - 1) * 100;
  const monthlyPct = (Math.exp(totalLogSpan / spanMonths) - 1) * 100;

  const refAvgPrice = mean(validAll.map(r => r.unit_price * Math.exp(tauRef - tauFn(parseDateMs(r.date))))) || 1;
  const timeCurve = buckets.map((bk, i) => ({
    ...bk,
    count: rawByBucket[i].length,
    rawAvg: rawByBucket[i].length ? mean(rawByBucket[i]) : null,
    indexPct: (Math.exp(taus[i]) - 1) * 100,
    modelPrice: refAvgPrice * Math.exp(taus[i] - tauRef),
  }));

  return {
    mode: 'smooth',
    r2,
    annualizedPct,
    monthlyPct,
    totalSpanPct,
    refDate: refIso,
    refDateRoc: formatRocDate(refIso),
    trainCount: train.length,
    excludedCapCount,
    useQuarterly,
    timeCurve,
    unitEffects,
    floorEffects,
    adjustRecord: (r) => {
      const t = tauFn(parseDateMs(r.date));
      const factor = Math.exp(tauRef - t);
      const adj = r.unit_price * factor;
      return {
        adjPrice: adj,
        timeFactor: factor,
        timeDelta: adj - r.unit_price,
        timeDeltaPct: (factor - 1) * 100,
      };
    },
  };
}

/**
 * Full analytical pipeline for a single project + user filter/calibration state.
 */
function analyzeProject(project, state) {
  const sourceRecords =
    state.datasetMode === 'sales' && project.sales_records && project.sales_records.length
      ? project.sales_records
      : project.records;

  const allUnits = project.units.map(u => u.unit);
  const selectedSet = state.selectedUnits && state.selectedUnits.size
    ? state.selectedUnits
    : new Set(allUnits);

  // 1. Filter records & optionally restore unsplit-car pure-house unit price
  const medianSpot = project.stats?.median_car_spot_price || 0;
  const smartSplit = state.smartSplitCar !== false;

  const rawFiltered = sourceRecords.filter(r => {
    if (state.excludeCancelled && r.cancelled) return false;
    if (state.excludeRelatedParty !== false && r.is_related_party) return false;
    if (state.excludeRoughShell && r.rough_shell) return false;
    if (state.excludeNonResidential && r.non_residential) return false;
    if (state.excludeUnsplitCar && r.car_unsplit) return false;
    if (!selectedSet.has(r.unit)) return false;
    if (r.floor === null || r.floor === undefined) return false;
    if (state.floorMin != null && r.floor < state.floorMin) return false;
    if (state.floorMax != null && r.floor > state.floorMax) return false;
    return true;
  });

  const applySmartCarSplit = (recs, carScaleFn) => recs.map(r => {
    const carArea = r.car_area || r.inferred_car_area || 0;
    const houseArea = r.house_area || (r.total_area && carArea > 0 ? Number((r.total_area - carArea).toFixed(2)) : r.total_area);
    if (smartSplit && r.car_unsplit && carArea > 0 && houseArea > 5 && (r.prior_car_price > 0 || medianSpot > 0)) {
      const baseCar = r.prior_car_price > 0 ? r.prior_car_price : (r.car_count * medianSpot);
      const scale = carScaleFn ? carScaleFn(r) : 1.25;
      const estCar = Math.round(baseCar * scale);
      const restoredUp = Number(((r.total_price - estCar) / houseArea).toFixed(2));
      if (restoredUp > 0 && restoredUp < r.unit_price * 1.8) {
        return {
          ...r,
          raw_moi_unit_price: r.unit_price,
          unit_price: restoredUp,
          house_area: houseArea,
          est_car_price_tx: estCar,
          car_restored: true,
        };
      }
    }
    return {
      ...r,
      raw_moi_unit_price: r.unit_price,
      est_car_price_tx: r.car_price || 0,
      car_restored: false,
    };
  });

  const hasUnsplitInFiltered = smartSplit && rawFiltered.some(r => r.car_unsplit);
  let filtered = applySmartCarSplit(rawFiltered, () => 1.25);

  // 2. Fit time calibration on training subset (optionally excluding luxury-capped units from slope)
  const pickTrainSet = (recs) => {
    if (state.excludeCappedFromTrend) {
      const uncapped = recs.filter(r => !r.near_luxury_cap);
      if (uncapped.length >= 8) return uncapped;
    }
    return recs;
  };

  let calibration = fitHedonicModel(pickTrainSet(filtered), filtered, {
    calibMode: state.calibMode,
    manualAnnualPct: state.manualAnnualPct,
    refDateMode: state.refDateMode,
  });

  // Pass 2 refinement for unsplit-car resales using fitted house time appreciation
  if (hasUnsplitInFiltered && calibration.mode !== 'none' && calibration.timeCurve?.length >= 2) {
    const firstMs = parseDateMs(filtered[0]?.date || project.date_min);
    const firstFactor = calibration.adjustRecord({ date: filtered[0]?.date || project.date_min, unit_price: 100 }).timeFactor;
    filtered = applySmartCarSplit(rawFiltered, (r) => {
      const curFactor = calibration.adjustRecord({ date: r.date, unit_price: 100 }).timeFactor;
      // House growth ratio from project start to this resale date
      const growthRatio = curFactor > 0 ? (firstFactor / curFactor) : 1;
      // Parking typically appreciates ~40% as fast as housing
      return Math.max(0.95, Math.min(1.85, 1 + 0.4 * (growthRatio - 1)));
    });
    calibration = fitHedonicModel(pickTrainSet(filtered), filtered, {
      calibMode: state.calibMode,
      manualAnnualPct: state.manualAnnualPct,
      refDateMode: state.refDateMode,
    });
  }

  // 3. Enrich every filtered record with adjusted price & estimated current total price
  const enriched = filtered.map(r => {
    const adj = calibration.adjustRecord(r);
    const adjPrice = Number(adj.adjPrice.toFixed(2));
    const txCar = r.car_price > 0
      ? r.car_price
      : (r.est_car_price_tx > 0 ? r.est_car_price_tx : (r.prior_car_price > 0 ? r.prior_car_price : r.car_count * medianSpot));
    const carFactor = calibration.mode === 'none'
      ? 1.0
      : Math.max(0.85, 1 + 0.35 * (adj.timeFactor - 1));
    const estCarPrice = r.car_count > 0 ? Math.round(txCar * carFactor) : 0;
    const estTotalPrice = calibration.mode === 'none'
      ? Math.round(r.total_price)
      : (r.house_area > 0
          ? Math.round(adjPrice * r.house_area + estCarPrice)
          : Math.round(r.total_price * adj.timeFactor));

    return {
      ...r,
      adj_price: adjPrice,
      time_factor: adj.timeFactor,
      time_delta: Number(adj.timeDelta.toFixed(2)),
      time_delta_pct: Number(adj.timeDeltaPct.toFixed(2)),
      est_car_price: estCarPrice,
      est_total_price: estTotalPrice,
      est_total_delta: Math.round(estTotalPrice - r.total_price),
    };
  });

  // 4. Build Floor x Unit grid (latest active tx as primary cell, keep history array)
  const activeUnits = allUnits.filter(u => selectedSet.has(u) && enriched.some(r => r.unit === u));
  const floorsAsc = [...new Set(enriched.map(r => r.floor))].sort((a, b) => a - b);
  const floorsDesc = [...floorsAsc].reverse();

  const cellMap = new Map(); // `${floor}|${unit}` -> { primary, all: [] }
  for (const r of enriched) {
    const key = `${r.floor}|${r.unit}`;
    if (!cellMap.has(key)) cellMap.set(key, { primary: r, all: [r] });
    else {
      const entry = cellMap.get(key);
      entry.all.push(r);
      // Prefer non-cancelled, then latest date
      if (entry.primary.cancelled && !r.cancelled) {
        entry.primary = r;
      } else if (r.cancelled === entry.primary.cancelled && r.date >= entry.primary.date) {
        entry.primary = r;
      }
    }
  }

  // 5. Compute per-floor baselines & per-cell deltas
  const baselineMode = state.baselineMode || 'floor_median';
  const baselineUnit = baselineMode.startsWith('unit:') ? baselineMode.slice(5) : null;

  const floorStats = [];
  const floorStatsMap = new Map();

  for (const fl of floorsAsc) {
    const cellsOnFloor = [];
    for (const u of activeUnits) {
      const c = cellMap.get(`${fl}|${u}`);
      if (c) cellsOnFloor.push(c.primary);
    }
    const adjVals = cellsOnFloor.map(r => r.adj_price);
    const rawVals = cellsOnFloor.map(r => r.unit_price);

    let baselinePrice = null;
    if (baselineUnit) {
      const bCell = cellMap.get(`${fl}|${baselineUnit}`);
      baselinePrice = bCell ? bCell.primary.adj_price : null;
    } else if (baselineMode === 'floor_mean') {
      baselinePrice = mean(adjVals);
    } else {
      baselinePrice = median(adjVals);
    }

    // Attach floor_delta onto primary cell record
    for (const r of cellsOnFloor) {
      if (baselinePrice !== null && cellsOnFloor.length >= 2) {
        r.floor_baseline = Number(baselinePrice.toFixed(2));
        r.floor_delta = Number((r.adj_price - baselinePrice).toFixed(2));
        r.floor_delta_pct = Number(((r.adj_price / baselinePrice - 1) * 100).toFixed(2));
      } else {
        r.floor_baseline = baselinePrice ? Number(baselinePrice.toFixed(2)) : null;
        r.floor_delta = 0;
        r.floor_delta_pct = 0;
      }
    }

    let cheapest = null, priciest = null;
    for (const r of cellsOnFloor) {
      if (!cheapest || r.adj_price < cheapest.adj_price) cheapest = r;
      if (!priciest || r.adj_price > priciest.adj_price) priciest = r;
    }

    const fs = {
      floor: fl,
      count: cellsOnFloor.length,
      avgAdj: adjVals.length ? Number(mean(adjVals).toFixed(2)) : null,
      medianAdj: adjVals.length ? Number(median(adjVals).toFixed(2)) : null,
      avgRaw: rawVals.length ? Number(mean(rawVals).toFixed(2)) : null,
      baseline: baselinePrice !== null ? Number(baselinePrice.toFixed(2)) : null,
      minAdj: cheapest ? cheapest.adj_price : null,
      maxAdj: priciest ? priciest.adj_price : null,
      spread: cheapest && priciest && cellsOnFloor.length >= 2
        ? Number((priciest.adj_price - cheapest.adj_price).toFixed(2))
        : 0,
      cheapestUnit: cheapest ? cheapest.unit : null,
      priciestUnit: priciest ? priciest.unit : null,
      hedonicFloorPct: calibration.floorEffects[fl] !== undefined
        ? Number(calibration.floorEffects[fl].toFixed(2))
        : null,
      stepFromPrev: null,
      neighborDev: null,
    };
    floorStats.push(fs);
    floorStatsMap.set(fl, fs);
  }

  // 6. Unit Price Differential Analysis (Answering Q1: 哪一戶可能格局差或價格低?)
  const midFloor = floorsAsc.length ? floorsAsc[Math.floor(floorsAsc.length / 2)] : 10;
  const unitMetaMap = new Map(project.units.map(u => [u.unit, u]));
  const scaleBase = Math.max(40, mean(enriched.map(r => r.adj_price)) || 60);
  const epsDelta = Math.max(0.15, scaleBase * 0.003);
  const lowThresh1 = -Math.max(0.4, scaleBase * 0.0065);
  const lowThresh2 = -Math.max(0.3, scaleBase * 0.005);
  const highThresh1 = Math.max(0.5, scaleBase * 0.008);
  const highThresh2 = Math.max(0.4, scaleBase * 0.0065);

  const unitAnalysis = activeUnits.map(u => {
    const uRecs = floorsAsc
      .map(fl => cellMap.get(`${fl}|${u}`)?.primary)
      .filter(Boolean);
    const compared = uRecs.filter(r => {
      const fs = floorStatsMap.get(r.floor);
      return fs && fs.count >= 2 && fs.baseline !== null;
    });
    const deltas = compared.map(r => r.floor_delta);
    const deltaPcts = compared.map(r => r.floor_delta_pct);
    const lowDeltas = compared.filter(r => r.floor <= midFloor).map(r => r.floor_delta);
    const highDeltas = compared.filter(r => r.floor > midFloor).map(r => r.floor_delta);

    const meanDelta = deltas.length ? Number(mean(deltas).toFixed(2)) : 0;
    const medianDelta = deltas.length ? Number(median(deltas).toFixed(2)) : 0;
    const meanDeltaPct = deltaPcts.length ? Number(mean(deltaPcts).toFixed(2)) : 0;
    const lowMeanDelta = lowDeltas.length ? Number(mean(lowDeltas).toFixed(2)) : null;
    const highMeanDelta = highDeltas.length ? Number(mean(highDeltas).toFixed(2)) : null;
    const belowCount = deltas.filter(d => d < -epsDelta).length;
    const aboveCount = deltas.filter(d => d > epsDelta).length;
    const belowRatio = deltas.length ? Math.round((belowCount / deltas.length) * 100) : 0;

    const capCount = uRecs.filter(r => r.near_luxury_cap).length;
    const roughCount = uRecs.filter(r => r.rough_shell).length;
    const meta = unitMetaMap.get(u) || {};

    // Diagnosis verdict (scale-aware across 20萬~250萬/坪 projects)
    let verdict = '價格居中';
    let verdictTone = 'neutral';
    if (capCount >= 4 && lowMeanDelta !== null && highMeanDelta !== null && (lowMeanDelta - highMeanDelta) > Math.max(1.0, scaleBase * 0.015)) {
      verdict = '高樓撞總價封頂壓低單價';
      verdictTone = 'warn';
    } else if (meanDelta <= lowThresh1 && belowRatio >= 60) {
      verdict = '各樓層普遍偏低（留意格局/條件）';
      verdictTone = 'low';
    } else if (meanDelta <= lowThresh2) {
      verdict = '整體略偏低';
      verdictTone = 'low';
    } else if (meanDelta >= highThresh1 && (aboveCount / Math.max(1, deltas.length)) >= 0.6) {
      verdict = '條件較佳・穩定溢價';
      verdictTone = 'high';
    } else if (meanDelta >= highThresh2) {
      verdict = '整體偏高溢價';
      verdictTone = 'high';
    }

    // Also compute per-unit floor trajectory slope (萬/層)
    const pairs = uRecs.map(r => [r.floor, r.adj_price]);
    let slopePerFloor = null;
    if (pairs.length >= 3) {
      const mx = mean(pairs.map(p => p[0]));
      const my = mean(pairs.map(p => p[1]));
      let num = 0, den = 0;
      for (const [x, y] of pairs) {
        num += (x - mx) * (y - my);
        den += (x - mx) ** 2;
      }
      slopePerFloor = den > 0 ? Number((num / den).toFixed(3)) : 0;
    }

    return {
      unit: u,
      door: meta.door || uRecs[0]?.door || '',
      color: getUnitColor(u, allUnits),
      count: uRecs.length,
      comparedCount: compared.length,
      avgAdjPrice: Number((mean(uRecs.map(r => r.adj_price)) || 0).toFixed(2)),
      avgRawPrice: Number((mean(uRecs.map(r => r.unit_price)) || 0).toFixed(2)),
      avgHouseArea: Number((mean(uRecs.map(r => r.house_area).filter(Boolean)) || 0).toFixed(2)),
      avgMainRatio: Number((mean(uRecs.map(r => r.main_ratio).filter(Boolean)) || 0).toFixed(2)),
      minTotalPrice: Math.min(...uRecs.map(r => r.total_price)),
      maxTotalPrice: Math.max(...uRecs.map(r => r.total_price)),
      meanDelta,
      medianDelta,
      meanDeltaPct,
      minDelta: deltas.length ? Number(Math.min(...deltas).toFixed(2)) : 0,
      maxDelta: deltas.length ? Number(Math.max(...deltas).toFixed(2)) : 0,
      lowMeanDelta,
      highMeanDelta,
      belowCount,
      aboveCount,
      belowRatio,
      hedonicUnitPct: calibration.unitEffects[u] !== undefined
        ? Number(calibration.unitEffects[u].toFixed(2))
        : null,
      slopePerFloor,
      capCount,
      roughCount,
      verdict,
      verdictTone,
      floorSeries: uRecs.map(r => ({
        floor: r.floor,
        adj_price: r.adj_price,
        raw_price: r.unit_price,
        floor_delta: r.floor_delta,
        total_price: r.total_price,
        house_area: r.house_area,
        date: r.date,
        date_roc: r.date_roc,
        record: r,
      })),
    };
  });

  // 7. Floor Step Changes & Special Floor Anomaly Detection (Answering Q2!)
  const anomalies = [];
  const floorStepsAll = [];

  for (let idx = 0; idx < floorsAsc.length; idx++) {
    const fl = floorsAsc[idx];
    const prevFl = idx > 0 ? floorsAsc[idx - 1] : null;
    const nextFl = idx < floorsAsc.length - 1 ? floorsAsc[idx + 1] : null;
    const fs = floorStatsMap.get(fl);

    // Step from prev floor across shared uncapped units (or all units if all capped)
    if (prevFl !== null && fl - prevFl === 1) {
      const steps = [];
      for (const u of activeUnits) {
        const cur = cellMap.get(`${fl}|${u}`)?.primary;
        const prv = cellMap.get(`${prevFl}|${u}`)?.primary;
        if (cur && prv && (!cur.near_luxury_cap || activeUnits.every(uu => cellMap.get(`${fl}|${uu}`)?.primary?.near_luxury_cap))) {
          steps.push(cur.adj_price - prv.adj_price);
        }
      }
      if (steps.length) {
        fs.stepFromPrev = Number(mean(steps).toFixed(2));
        floorStepsAll.push(fs.stepFromPrev);
      }
    }

    // Deviation from linear interpolation of immediate neighbor floors
    if (prevFl !== null && nextFl !== null && fl - prevFl <= 2 && nextFl - fl <= 2) {
      const devs = [];
      const w = (fl - prevFl) / (nextFl - prevFl);
      for (const u of activeUnits) {
        const cur = cellMap.get(`${fl}|${u}`)?.primary;
        const prv = cellMap.get(`${prevFl}|${u}`)?.primary;
        const nxt = cellMap.get(`${nextFl}|${u}`)?.primary;
        if (cur && prv && nxt) {
          const expected = prv.adj_price * (1 - w) + nxt.adj_price * w;
          devs.push(cur.adj_price - expected);
        }
      }
      if (devs.length) {
        fs.neighborDev = Number(mean(devs).toFixed(2));
      }
    }
  }

  const typicalStep = floorStepsAll.length ? (median(floorStepsAll) || 0.35) : 0.35;

  // Scale-invariant thresholds so 25萬/坪 and 240萬/坪 projects both surface only meaningful anomalies
  const lowPremMin = Math.max(0.75, scaleBase * 0.015);
  const jumpMin = Math.max(1.25, scaleBase * 0.025, typicalStep + Math.max(1.0, scaleBase * 0.02));
  const jumpUnitMin = Math.max(1.0, scaleBase * 0.018);
  const dipDevMin = -Math.max(0.55, scaleBase * 0.012);
  const dipStepMin = -Math.max(0.25, scaleBase * 0.006);
  const dipUnitMin = -Math.max(0.4, scaleBase * 0.008);
  const topFloorMin = -Math.max(0.6, scaleBase * 0.012);
  const outlierMin = Math.max(1.55, scaleBase * 0.032);

  // Detect Building-wide & Per-unit Special Floor Anomalies
  // A. Low-floor premium (疑似露台戶: 2F/3F/4F pricier than floor above!)
  for (const fl of floorsAsc.filter(f => f <= 4)) {
    const affected = [];
    for (const u of activeUnits) {
      const cur = cellMap.get(`${fl}|${u}`)?.primary;
      const above = cellMap.get(`${fl + 1}|${u}`)?.primary;
      if (cur && above && (cur.adj_price - above.adj_price) >= lowPremMin) {
        const areaExtra = cur.house_area && above.house_area ? Number((cur.house_area - above.house_area).toFixed(2)) : 0;
        affected.push({ unit: u, diff: Number((cur.adj_price - above.adj_price).toFixed(2)), areaExtra, cur, above });
      }
    }
    if (affected.length >= 1) {
      const avgDiff = Number(mean(affected.map(a => a.diff)).toFixed(2));
      const hasLargerArea = affected.some(a => a.areaExtra > 0.3);
      anomalies.push({
        type: 'low_floor_premium',
        severity: affected.length >= 2 || avgDiff >= lowPremMin * 2 ? 'high' : 'medium',
        floor: fl,
        units: affected.map(a => a.unit),
        metric: `+${avgDiff.toFixed(2)} 萬/坪`,
        title: `${fl}F 低樓層反高於 ${fl + 1}F${hasLargerArea ? '（疑似露台／退縮戶）' : ''}`,
        detail: `${affected.map(a => `${a.unit}(高 +${a.diff}萬${a.areaExtra > 0.3 ? `, 多${a.areaExtra}坪` : ''})`).join('、')}，打破「樓層越低越便宜」常態。`,
      });
    }
  }

  // B. Sharp step-up jump floor (跳階大漲層 — cap at top 4 strongest jumps)
  const jumpAnoms = [];
  for (const fs of floorStats) {
    if (fs.stepFromPrev !== null && fs.stepFromPrev >= jumpMin && fs.floor >= 5) {
      const jumpers = [];
      for (const u of activeUnits) {
        const cur = cellMap.get(`${fs.floor}|${u}`)?.primary;
        const prv = cellMap.get(`${fs.floor - 1}|${u}`)?.primary;
        if (cur && prv && (cur.adj_price - prv.adj_price) >= jumpUnitMin) {
          jumpers.push(`${u}(+${(cur.adj_price - prv.adj_price).toFixed(1)}萬)`);
        }
      }
      if (jumpers.length >= 2) {
        jumpAnoms.push({
          score: fs.stepFromPrev,
          item: {
            type: 'floor_jump',
            severity: fs.stepFromPrev >= jumpMin * 1.5 ? 'high' : 'medium',
            floor: fs.floor,
            units: activeUnits,
            metric: `+${fs.stepFromPrev.toFixed(2)} 萬/坪`,
            title: `${fs.floor}F 出現明顯跳階大漲（較 ${fs.floor - 1}F）`,
            detail: `跨戶平均單層跳升 +${fs.stepFromPrev.toFixed(2)} 萬/坪（全棟中位層差僅 ${typicalStep.toFixed(2)} 萬）：${jumpers.join('、')}，可能為越過鄰棟視野線或建商分層定價門檻。`,
          },
        });
      }
    }
  }
  jumpAnoms.sort((a, b) => b.score - a.score).slice(0, 4).forEach(x => anomalies.push(x.item));

  // C. Dip / discount floor (異常凹陷低谷層，必須真的低於樓下 f-1 — cap at top 4 strongest dips)
  const dipAnoms = [];
  for (const fs of floorStats) {
    if (fs.neighborDev !== null && fs.neighborDev <= dipDevMin && fs.stepFromPrev !== null && fs.stepFromPrev <= dipStepMin) {
      const dipUnits = [];
      for (const u of activeUnits) {
        const cur = cellMap.get(`${fs.floor}|${u}`)?.primary;
        const prv = cellMap.get(`${fs.floor - 1}|${u}`)?.primary;
        const nxt = cellMap.get(`${fs.floor + 1}|${u}`)?.primary;
        if (cur && prv && nxt) {
          const d = cur.adj_price - (prv.adj_price + nxt.adj_price) / 2;
          if (d <= dipUnitMin) dipUnits.push(`${u}(${d.toFixed(1)}萬)`);
        }
      }
      if (dipUnits.length >= 2) {
        const isTaboo = fs.floor === 4 || fs.floor === 14;
        dipAnoms.push({
          score: Math.abs(fs.neighborDev) + (isTaboo ? 1 : 0),
          item: {
            type: 'floor_dip',
            severity: fs.neighborDev <= dipDevMin * 1.6 || isTaboo ? 'high' : 'medium',
            floor: fs.floor,
            units: activeUnits,
            metric: `${fs.neighborDev.toFixed(2)} 萬/坪`,
            title: `${fs.floor}F 相對上下相鄰樓層明顯折價${isTaboo ? '（常見忌諱樓層效應）' : ''}`,
            detail: `相較 ${fs.floor - 1}F 與 ${fs.floor + 1}F 均價偏低 ${fs.neighborDev.toFixed(2)} 萬/坪：${dipUnits.join('、')}。`,
          },
        });
      }
    }
  }
  dipAnoms.sort((a, b) => b.score - a.score).slice(0, 4).forEach(x => anomalies.push(x.item));

  // D. Luxury-cap plateau per unit (總價豪宅線封頂平台)
  const cappedUnits = unitAnalysis.filter(u => u.capCount >= 4);
  if (cappedUnits.length) {
    const th = project.stats.luxury_cap_threshold || 4000;
    const capFloors = cappedUnits.flatMap(u =>
      u.floorSeries.filter(p => p.record.near_luxury_cap).map(p => p.floor)
    );
    const minCapFl = Math.min(...capFloors);
    const maxCapFl = Math.max(...capFloors);
    anomalies.push({
      type: 'luxury_cap',
      severity: 'high',
      floor: minCapFl,
      units: cappedUnits.map(u => u.unit),
      metric: `總價封頂 ${th.toLocaleString()} 萬`,
      title: `${cappedUnits.map(u => u.unit).join('、')} 高樓層撞到 ${th.toLocaleString()} 萬豪宅限貸線`,
      detail: `${minCapFl}F～${maxCapFl}F 共 ${cappedUnits.reduce((s, u) => s + u.capCount, 0)} 戶總價緊貼 ${th.toLocaleString()} 萬門檻（單價被壓平、幾乎無樓層價差），使這些大坪數戶別在中高樓層出現「單價反而比小坪數便宜」的特殊結構！`,
    });
  }

  // E. Top-floor discount or surge
  if (floorsAsc.length >= 4) {
    const topFl = floorsAsc[floorsAsc.length - 1];
    const subTopFl = floorsAsc[floorsAsc.length - 2];
    if (topFl - subTopFl === 1) {
      const diffs = [];
      for (const u of activeUnits) {
        const t = cellMap.get(`${topFl}|${u}`)?.primary;
        const s = cellMap.get(`${subTopFl}|${u}`)?.primary;
        if (t && s && !t.near_luxury_cap) {
          diffs.push({ unit: u, diff: Number((t.adj_price - s.adj_price).toFixed(2)) });
        }
      }
      const negs = diffs.filter(d => d.diff <= topFloorMin);
      if (negs.length >= 2) {
        anomalies.push({
          type: 'top_floor',
          severity: 'medium',
          floor: topFl,
          units: negs.map(n => n.unit),
          metric: `${mean(negs.map(n => n.diff)).toFixed(2)} 萬/坪`,
          title: `頂樓 ${topFl}F 出現低於次頂樓 ${subTopFl}F 現象`,
          detail: `${negs.map(n => `${n.unit}(${n.diff}萬)`).join('、')}，可能反映買方對頂樓日曬／漏水顧慮或銷售時間點差異。`,
        });
      }
    }
  }

  // F. Individual single-unit outlier deals (deviating strongly from own unit's adjacent floors)
  const unitOutliers = [];
  for (const ua of unitAnalysis) {
    const ser = ua.floorSeries;
    for (let i = 1; i < ser.length - 1; i++) {
      const prv = ser[i - 1], cur = ser[i], nxt = ser[i + 1];
      if (cur.floor - prv.floor <= 2 && nxt.floor - cur.floor <= 2) {
        if (cur.record.near_luxury_cap && prv.record.near_luxury_cap && nxt.record.near_luxury_cap) {
          continue; // Avoid false time-adjustment spikes inside flat luxury-cap plateaus
        }
        const w = (cur.floor - prv.floor) / (nxt.floor - prv.floor);
        const expected = prv.adj_price * (1 - w) + nxt.adj_price * w;
        const dev = cur.adj_price - expected;
        if (Math.abs(dev) >= outlierMin) {
          unitOutliers.push({
            unit: ua.unit,
            floor: cur.floor,
            dev: Number(dev.toFixed(2)),
            adjPrice: cur.adj_price,
            rawPrice: cur.raw_price,
            dateRoc: cur.date_roc,
            note: cur.record.note,
          });
        }
      }
    }
  }
  unitOutliers.sort((a, b) => Math.abs(b.dev) - Math.abs(a.dev));
  for (const out of unitOutliers.slice(0, 4)) {
    anomalies.push({
      type: 'unit_outlier',
      severity: Math.abs(out.dev) >= outlierMin * 1.4 ? 'high' : 'low',
      floor: out.floor,
      units: [out.unit],
      metric: `${out.dev > 0 ? '+' : ''}${out.dev.toFixed(2)} 萬/坪`,
      title: `單戶異常：${out.unit} ${out.floor}F ${out.dev > 0 ? '顯著偏高' : '顯著偏低'}`,
      detail: `校正單價 ${out.adjPrice} 萬/坪（原始 ${out.rawPrice} 萬，${out.dateRoc}），偏離同戶相鄰樓層趨勢 ${out.dev > 0 ? '+' : ''}${out.dev} 萬/坪${out.note ? `（備註：${out.note}）` : ''}。`,
    });
  }

  // 8. Generate Executive Insights
  const insights = buildExecutiveInsights(project, unitAnalysis, floorStats, calibration, anomalies, state);

  // 9. Overall KPIs
  const allAdj = enriched.map(r => r.adj_price);
  const allRaw = enriched.map(r => r.unit_price);
  const sortedByDelta = [...unitAnalysis].sort((a, b) => a.meanDelta - b.meanDelta);
  const cheapestUnitObj = sortedByDelta[0] || null;
  const priciestUnitObj = sortedByDelta[sortedByDelta.length - 1] || null;
  const maxFloorSpreadObj = [...floorStats].sort((a, b) => b.spread - a.spread)[0] || null;

  return {
    records: enriched,
    allUnits,
    activeUnits,
    floorsAsc,
    floorsDesc,
    midFloor,
    cellMap,
    floorStats,
    floorStatsMap,
    unitAnalysis,
    calibration,
    anomalies,
    unitOutliers,
    insights,
    kpis: {
      count: enriched.length,
      avgAdj: allAdj.length ? Number(mean(allAdj).toFixed(2)) : null,
      avgRaw: allRaw.length ? Number(mean(allRaw).toFixed(2)) : null,
      minAdj: allAdj.length ? Math.min(...allAdj) : null,
      maxAdj: allAdj.length ? Math.max(...allAdj) : null,
      cheapestUnit: cheapestUnitObj,
      priciestUnit: priciestUnitObj,
      unitGap: cheapestUnitObj && priciestUnitObj
        ? Number((priciestUnitObj.meanDelta - cheapestUnitObj.meanDelta).toFixed(2))
        : 0,
      maxFloorSpread: maxFloorSpreadObj,
    },
  };
}

function buildExecutiveInsights(project, unitAnalysis, floorStats, calibration, anomalies, state) {
  const out = [];

  if (unitAnalysis.length >= 2) {
    const sortedAll = [...unitAnalysis].sort((a, b) => a.meanDelta - b.meanDelta);
    const uncapped = unitAnalysis.filter(u => u.capCount < 4).sort((a, b) => a.meanDelta - b.meanDelta);
    const capped = unitAnalysis.filter(u => u.capCount >= 4);

    if (capped.length && uncapped.length >= 2) {
      const lowUncapped = uncapped[0];
      const highUncapped = uncapped[uncapped.length - 1];
      const gap = (highUncapped.meanDelta - lowUncapped.meanDelta).toFixed(2);
      out.push({
        badge: '戶別價差',
        tone: 'teal',
        text: `排除撞到總價封頂的 ${capped.map(u => u.unit).join('、')} 後，同類坪數中以「${lowUncapped.unit}」價格最低（低於同層基準 ${Math.abs(lowUncapped.meanDelta).toFixed(2)} 萬/坪，${lowUncapped.belowRatio}% 樓層低於基準），較最高的「${highUncapped.unit}」平均便宜約 ${gap} 萬/坪，建議優先檢查 ${lowUncapped.unit} 的格局、棟距、朝向或車道位置。`,
      });
    } else {
      const low = sortedAll[0];
      const high = sortedAll[sortedAll.length - 1];
      const gap = (high.meanDelta - low.meanDelta).toFixed(2);
      out.push({
        badge: '戶別價差',
        tone: 'teal',
        text: `全棟各樓層比較中，「${low.unit}」相對同層基準最低（平均 ${low.meanDelta > 0 ? '+' : ''}${low.meanDelta} 萬/坪，${low.belowRatio}% 樓層低於基準），與最高的「${high.unit}」平均相差 ${gap} 萬/坪。`,
      });
    }

    if (capped.length) {
      const th = project.stats.luxury_cap_threshold || 4000;
      const sample = capped[0];
      out.push({
        badge: '總價封頂結構',
        tone: 'amber',
        text: `${capped.map(u => u.unit).join('、')}（平均 ${sample.avgHouseArea} 坪）於低樓層單價並不低（均差 ${sample.lowMeanDelta >= 0 ? '+' : ''}${sample.lowMeanDelta ?? '-'} 萬/坪），但高樓層因總價觸及 ${th.toLocaleString()} 萬豪宅線封頂，單價被壓至 ${sample.highMeanDelta ?? '-'} 萬/坪——這並非格局差，而是大坪數的總價天花板紅利！`,
      });
    }
  }

  // Highlight top special floor anomaly
  const floorHighlight = anomalies.find(a => a.type === 'floor_jump' || a.type === 'floor_dip' || a.type === 'low_floor_premium');
  if (floorHighlight) {
    out.push({
      badge: '特殊樓層',
      tone: 'coral',
      text: `${floorHighlight.title}：${floorHighlight.detail}`,
    });
  }

  // Calibration explanation
  if (calibration.mode === 'none') {
    out.push({
      badge: '時間校正未啟用',
      tone: 'slate',
      text: `目前顯示未校正原始單價。不同樓層與戶別的成交時間跨越 ${project.date_min.slice(0, 7)} 至 ${project.date_max.slice(0, 7)}，建議切換「平滑曲線」或「線性迴歸」校正時間漲幅。`,
    });
  } else {
    const r2Str = calibration.r2 !== null ? `模型解釋力 R² = ${(calibration.r2 * 100).toFixed(1)}%` : '';
    const capNote = calibration.excludedCapCount > 0 ? `（已排除 ${calibration.excludedCapCount} 筆封頂戶避免拉低漲幅斜率）` : '';
    out.push({
      badge: '時間漲幅校正',
      tone: 'indigo',
      text: `扣除樓層與戶別差異後，推估本案銷售期間純時間漲幅約 ${calibration.totalSpanPct >= 0 ? '+' : ''}${calibration.totalSpanPct.toFixed(2)}%（年化 ${calibration.annualizedPct >= 0 ? '+' : ''}${calibration.annualizedPct.toFixed(2)}%/年，${r2Str}）${capNote}，所有單價已統一校正至基準日 ${calibration.refDateRoc}。`,
    });
  }

  return out;
}

/**
 * Multi-project comparison summary for the All Projects view.
 */
function summarizeAllProjects(projects) {
  return projects.map(p => {
    const resUnits = p.units.filter(u => !u.commercial_only);
    const visUnits = resUnits.length ? resUnits : p.units;
    const res = analyzeProject(p, {
      datasetMode: p.has_presale ? 'merged' : 'sales',
      excludeCancelled: true,
      excludeRelatedParty: true,
      excludeRoughShell: false,
      excludeNonResidential: true,
      excludeUnsplitCar: false,
      excludeCappedFromTrend: true,
      smartSplitCar: true,
      selectedUnits: new Set(visUnits.map(u => u.unit)),
      floorMin: null,
      floorMax: null,
      baselineMode: 'floor_median',
      calibMode: 'smooth',
      manualAnnualPct: 3.0,
      refDateMode: 'latest',
    });
    return {
      id: p.id,
      name: p.name,
      location: p.location,
      completion_date: p.completion_date,
      date_min: p.date_min,
      date_max: p.date_max,
      unitCount: visUnits.length,
      activeCount: res.kpis.count,
      avgRaw: res.kpis.avgRaw,
      avgAdj: res.kpis.avgAdj,
      annualizedPct: res.calibration.annualizedPct,
      totalSpanPct: res.calibration.totalSpanPct,
      r2: res.calibration.r2,
      cheapestUnit: res.kpis.cheapestUnit?.unit || '-',
      cheapestDelta: res.kpis.cheapestUnit?.meanDelta ?? null,
      priciestUnit: res.kpis.priciestUnit?.unit || '-',
      priciestDelta: res.kpis.priciestUnit?.meanDelta ?? null,
      unitGap: res.kpis.unitGap,
      anomalyCount: res.anomalies.length,
    };
  });
}

global.HPTAnalytics = {
  UNIT_PALETTE,
  getUnitColor,
  formatRocDate,
  formatRocYm,
  analyzeProject,
  summarizeAllProjects,
};
})(typeof window !== 'undefined' ? window : globalThis);
