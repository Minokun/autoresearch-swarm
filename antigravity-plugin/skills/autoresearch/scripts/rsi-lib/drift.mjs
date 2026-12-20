import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './locks.mjs';

export const GUARD_MARGINS_LOG_FILE = 'guard-margins.jsonl';
export const GUARD_MARGIN_DRIFT_FILE = 'guard-margin-drift.json';
export const GUARD_MARGINS_TAIL_MAX_BYTES = 262144;
export const GUARD_MARGINS_MAX_KEEP_ROWS = 60;
export const GUARD_MARGIN_DRIFT_MAX_CHARS = 600;
const GUARD_RULE_RE = /^([A-Za-z0-9_.:-]+)\s*(<=|>=|==|!=|<|>)\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)$/;

export function guardMarginsPathForRun(runDirAbs) {
  return path.join(runDirAbs, GUARD_MARGINS_LOG_FILE);
}

export function guardMarginDriftPathForRun(runDirAbs) {
  return path.join(runDirAbs, GUARD_MARGIN_DRIFT_FILE);
}

export function roundSig4(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (Object.is(v, -0) || v === 0) return 0;
  return Number(v.toPrecision(4));
}

export function parseNumericMetric(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) {
    return Number(raw);
  }
  return null;
}

export function computeGuardMargins(rules, metricsMap) {
  const out = [];
  for (const rawRule of rules || []) {
    const rule = String(rawRule || '').trim();
    if (!rule) continue;
    const m = rule.match(GUARD_RULE_RE);
    if (!m) continue;
    const [, key, op, numStr] = m;
    const bound = Number(numStr);
    const actual = parseNumericMetric(metricsMap ? metricsMap[key] : undefined);
    if ((op === '==' || op === '!=') || actual === null || !Number.isFinite(bound)) {
      out.push({
        k: key,
        op,
        b: bound,
        actual,
        margin: null,
        rel: null,
        strict_boundary: false,
        w: null,
      });
      continue;
    }
    const margin = (op === '<=' || op === '<') ? (bound - actual) : (actual - bound);
    const strictBoundary = (op === '<' || op === '>') && Math.abs(margin) <= 1e-12;
    const rel = bound !== 0 ? roundSig4(margin / Math.abs(bound)) : null;
    out.push({
      k: key,
      op,
      b: bound,
      actual,
      margin,
      rel,
      strict_boundary: strictBoundary,
      w: null,
    });
  }
  return out;
}

export function appendGuardMarginRow(runDirAbs, manifest, { source, iteration, sha, metricsMap }) {
  try {
    if (!Array.isArray(manifest?.guard_metric_rules) || manifest.guard_metric_rules.length === 0) return;
    const margins = computeGuardMargins(manifest.guard_metric_rules, metricsMap);
    const entry = {
      rubric_epoch: Number(manifest.rubric_epoch ?? 1),
      source: String(source || 'keep'),
      iteration: Number.isFinite(Number(iteration)) ? Number(iteration) : 0,
      sha: String(sha || '').slice(0, 12),
      at: new Date().toISOString(),
      margins: margins.map((m) => ({
        k: m.k,
        op: m.op,
        b: m.b,
        margin: m.margin === null ? null : roundSig4(m.margin),
        rel: m.rel,
        ...(m.strict_boundary ? { strict_boundary: true } : {}),
      })),
    };
    fs.mkdirSync(runDirAbs, { recursive: true });
    fs.appendFileSync(guardMarginsPathForRun(runDirAbs), JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // non-fatal telemetry append
  }
}

export function readGuardMarginsTail(runDirAbs, targetEpoch) {
  const logPath = guardMarginsPathForRun(runDirAbs);
  if (!fs.existsSync(logPath)) {
    return { exists: false, logTruncated: false, anchorRow: null, amendResetRow: null, keepRows: [] };
  }
  let buf;
  let logTruncated = false;
  let fd = null;
  try {
    const stat = fs.statSync(logPath);
    const size = stat.size;
    const offset = Math.max(0, size - GUARD_MARGINS_TAIL_MAX_BYTES);
    const len = size - offset;
    buf = Buffer.alloc(len);
    fd = fs.openSync(logPath, 'r');
    fs.readSync(fd, buf, 0, len, offset);
    logTruncated = offset > 0;
  } catch {
    return { exists: false, logTruncated: false, anchorRow: null, amendResetRow: null, keepRows: [] };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
  let text = buf.toString('utf8');
  if (logTruncated) {
    const firstNl = text.indexOf('\n');
    text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
  }
  const lines = text.split('\n');
  let anchorRow = null;
  let amendResetRow = null;
  const keepRows = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object') continue;
    if (Number(row.rubric_epoch ?? 1) !== targetEpoch) continue;
    if (row.source === 'baseline' || row.source === 'amend_base') {
      if (!logTruncated) anchorRow = row;
    } else if (row.source === 'amend_reset') {
      amendResetRow = row;
    } else if (row.source === 'keep') {
      keepRows.push(row);
    }
  }
  return {
    exists: true,
    logTruncated,
    anchorRow,
    amendResetRow,
    keepRows: keepRows.slice(-GUARD_MARGINS_MAX_KEEP_ROWS),
  };
}

export function ruleMarginFromRow(row, key, op) {
  if (!row || !Array.isArray(row.margins)) return null;
  const hit = row.margins.find((m) => m && m.k === key && m.op === op);
  return (hit && typeof hit.margin === 'number' && Number.isFinite(hit.margin)) ? hit.margin : null;
}

export function buildGuardMarginDrift(manifest, runDirAbs, opts = {}) {
  const rules = Array.isArray(manifest?.guard_metric_rules) ? manifest.guard_metric_rules : [];
  if (rules.length === 0) return { ok: false, skipped: 'no-rules', compact: null, rows: [] };
  const incRaw = String(opts.incSha || manifest?.incumbent?.sha || manifest?.baseline_sha || '').slice(0, 12);
  if (!/^[0-9a-f]{12}$/i.test(incRaw)) {
    return { ok: false, skipped: 'invalid-inc-sha', compact: null, rows: [] };
  }
  const ep = Number(manifest.rubric_epoch ?? 1);
  const tail = readGuardMarginsTail(runDirAbs, ep);
  const baseMetrics = opts.baseGuardMetrics ?? manifest?.baseline?.guard_metrics ?? null;
  const incMetrics = opts.incGuardMetrics ?? manifest?.incumbent?.guard_metrics ?? baseMetrics ?? {};
  const holdoutMetrics = manifest?.holdout_result?.guard_metrics || null;

  const baseComputed = computeGuardMargins(rules, baseMetrics || {});
  const incComputed = computeGuardMargins(rules, incMetrics || {});
  const detailedRows = [];
  const compactRules = [];

  for (let i = 0; i < incComputed.length; i++) {
    const ic = incComputed[i];
    const bc = baseComputed[i];
    if (ic.op === '==' || ic.op === '!=') continue;
    let bm = bc?.margin ?? null;
    if (bm === null && !tail.logTruncated && tail.anchorRow) {
      bm = ruleMarginFromRow(tail.anchorRow, ic.k, ic.op);
    }
    const im = ic.margin;
    const keepSeries = [];
    for (const kr of tail.keepRows) {
      const val = ruleMarginFromRow(kr, ic.k, ic.op);
      if (val !== null) keepSeries.push(val);
    }
    const pts = keepSeries.length;
    let mm = null;
    const allWindowVals = [
      ...(bm !== null ? [bm] : []),
      ...keepSeries,
      ...(im !== null ? [im] : []),
    ];
    if (allWindowVals.length > 0) {
      mm = Math.min(...allWindowVals);
    }
    const dm = (im !== null && bm !== null) ? (im - bm) : null;
    const nb = (im !== null) && (
      (ic.rel !== null && ic.rel <= 0.10) ||
      (ic.b === 0 && bm !== null && bm > 0 && im <= 0.20 * bm)
    );
    let me = false;
    if (pts >= 3 && dm !== null && dm < -1e-12) {
      let nonInc = true;
      for (let j = 1; j < keepSeries.length; j++) {
        if (keepSeries[j] > keepSeries[j - 1] + 1e-12) {
          nonInc = false;
          break;
        }
      }
      me = nonInc;
    }
    const w = ((dm !== null && dm < -1e-12 && nb) || me) ? 'ME' : null;
    const holdoutComparable = !ic.k.includes('.');
    let hm = null;
    if (holdoutComparable && holdoutMetrics && typeof holdoutMetrics === 'object') {
      const hActual = parseNumericMetric(holdoutMetrics[ic.k]);
      if (hActual !== null && Number.isFinite(ic.b)) {
        hm = (ic.op === '<=' || ic.op === '<') ? (ic.b - hActual) : (hActual - ic.b);
      }
    }
    detailedRows.push({
      k: ic.k,
      op: ic.op,
      b: roundSig4(ic.b),
      bm: roundSig4(bm),
      im: roundSig4(im),
      mm: roundSig4(mm),
      dm: roundSig4(dm),
      pts,
      me,
      nb,
      strict_boundary: Boolean(ic.strict_boundary),
      holdout_comparable: holdoutComparable,
      hm: roundSig4(hm),
      w,
    });
    const cr = {
      k: ic.k,
      op: ic.op,
      b: roundSig4(ic.b),
      ...(bm !== null ? { bm: roundSig4(bm) } : {}),
      ...(im !== null ? { im: roundSig4(im) } : {}),
      ...(mm !== null ? { mm: roundSig4(mm) } : {}),
      ...(dm !== null ? { dm: roundSig4(dm) } : {}),
      pts,
      ...(me ? { me: true } : {}),
      ...(nb ? { nb: true } : {}),
      ...(hm !== null ? { hm: roundSig4(hm) } : {}),
      ...(w ? { w } : {}),
    };
    compactRules.push(cr);
  }

  const tot = compactRules.length;
  compactRules.sort((a, b) => {
    const wa = a.w ? 1 : 0;
    const wb = b.w ? 1 : 0;
    if (wa !== wb) return wb - wa;
    const nba = a.nb ? 1 : 0;
    const nbb = b.nb ? 1 : 0;
    if (nba !== nbb) return nbb - nba;
    const mea = a.me ? 1 : 0;
    const meb = b.me ? 1 : 0;
    if (mea !== meb) return meb - mea;
    return (a.dm ?? 0) - (b.dm ?? 0);
  });

  const compact = {
    ep,
    n: tail.keepRows.length,
    inc: incRaw.toLowerCase(),
    ...(tail.logTruncated ? { log_tr: true } : {}),
    r: compactRules,
  };
  let serialized = JSON.stringify(compact);
  if (serialized.length > GUARD_MARGIN_DRIFT_MAX_CHARS) {
    for (const item of compact.r) {
      delete item.bm;
      delete item.mm;
    }
    serialized = JSON.stringify(compact);
  }
  while (serialized.length > GUARD_MARGIN_DRIFT_MAX_CHARS && compact.r.length > 0) {
    compact.r.pop();
    compact.tr = true;
    compact.tot = tot;
    serialized = JSON.stringify(compact);
  }
  return { ok: true, compact, rows: detailedRows, serialized };
}

export function writeGuardMarginDrift(manifest, runDirAbs, opts = {}) {
  try {
    if (!Array.isArray(manifest?.guard_metric_rules) || manifest.guard_metric_rules.length === 0) return null;
    const built = buildGuardMarginDrift(manifest, runDirAbs, opts);
    if (!built.ok) return null;
    writeFileAtomic(guardMarginDriftPathForRun(runDirAbs), built.serialized + '\n');
    return built.compact;
  } catch {
    return null;
  }
}
