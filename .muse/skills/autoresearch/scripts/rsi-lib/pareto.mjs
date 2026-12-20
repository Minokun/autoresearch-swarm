import fs from 'node:fs';
import { writeJsonAtomic } from './locks.mjs';

export const PARETO_FRONTIER_FILE = 'pareto-frontier.json';
export const PARETO_MAX_FRONTIER = 16;
export const PARETO_EPS = 1e-9;
const METRIC_NAME_RE = /^[a-zA-Z0-9_.-]+$/;

export function parseParetoMetricSpec(rawSpec) {
  const s = String(rawSpec || '').trim();
  const idx = s.indexOf(':');
  if (idx <= 0) {
    throw new Error(`Invalid --pareto-metric "${s}". Expected <name>:<higher_is_better|lower_is_better>`);
  }
  const name = s.slice(0, idx).trim();
  const rawDir = s.slice(idx + 1).trim().toLowerCase();
  if (!METRIC_NAME_RE.test(name)) {
    throw new Error(`Invalid metric name in --pareto-metric "${s}"`);
  }
  let direction = null;
  if (rawDir === 'higher' || rawDir === 'higher_is_better') direction = 'higher_is_better';
  else if (rawDir === 'lower' || rawDir === 'lower_is_better') direction = 'lower_is_better';
  else throw new Error(`Invalid direction "${rawDir}" in --pareto-metric "${s}"; expected higher_is_better or lower_is_better`);
  return { name, direction };
}

export function normalizeObjectiveSpecs(primaryMetric, primaryDirection, rawSpecs = []) {
  const pName = String(primaryMetric || '').trim();
  const pDir = primaryDirection === 'lower_is_better' ? 'lower_is_better' : 'higher_is_better';
  if (!METRIC_NAME_RE.test(pName)) {
    throw new Error(`Invalid primary metric name for pareto objective: "${pName}"`);
  }
  const byName = new Map();
  byName.set(pName, { name: pName, direction: pDir });
  for (const raw of rawSpecs || []) {
    const spec = typeof raw === 'string' ? parseParetoMetricSpec(raw) : raw;
    if (!spec || !spec.name || !spec.direction) {
      throw new Error(`Invalid objective spec: ${JSON.stringify(raw)}`);
    }
    if (byName.has(spec.name)) {
      if (byName.get(spec.name).direction !== spec.direction) {
        throw new Error(`Conflicting direction for objective "${spec.name}"`);
      }
      continue;
    }
    byName.set(spec.name, { name: spec.name, direction: spec.direction });
  }
  const specs = Array.from(byName.values());
  if (specs.length < 2 || specs.length > 4) {
    throw new Error(`--objective pareto requires 2..4 unique objectives (got ${specs.length}; add --pareto-metric <name>:<dir>)`);
  }
  return specs;
}

export function extractObjectivesFromEval(vParsed, manifest) {
  const specs = Array.isArray(manifest?.objectives) ? manifest.objectives : [];
  const rawObj =
    (vParsed?.objectives && typeof vParsed.objectives === 'object' && !Array.isArray(vParsed.objectives) ? vParsed.objectives : null) ||
    (vParsed?.raw?.objectives && typeof vParsed.raw.objectives === 'object' && !Array.isArray(vParsed.raw.objectives) ? vParsed.raw.objectives : null) ||
    (vParsed?.diagnostics?.objectives && typeof vParsed.diagnostics.objectives === 'object' && !Array.isArray(vParsed.diagnostics.objectives) ? vParsed.diagnostics.objectives : null) ||
    {};
  const out = {};
  const missing = [];
  for (const spec of specs) {
    let val = rawObj[spec.name];
    if (val === undefined && spec.name === manifest.metric) {
      val = vParsed?.metric;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      out[spec.name] = val;
    } else if (typeof val === 'string' && val.trim() !== '' && Number.isFinite(Number(val))) {
      out[spec.name] = Number(val);
    } else {
      missing.push(spec.name);
    }
  }
  if (missing.length > 0) {
    return { ok: false, missing };
  }
  return { ok: true, objectives: out };
}

function normVal(val, dir) {
  return dir === 'lower_is_better' ? -Number(val) : Number(val);
}

export function paretoDominatesVector(aObj, bObj, specs, eps = PARETO_EPS) {
  let strictlyBetter = false;
  for (const s of specs) {
    const a = normVal(aObj?.[s.name], s.direction);
    const b = normVal(bObj?.[s.name], s.direction);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    if (a < b - eps) return false;
    if (a > b + eps) strictlyBetter = true;
  }
  return strictlyBetter;
}

export function areObjectivesEqual(aObj, bObj, specs, eps = PARETO_EPS) {
  for (const s of specs) {
    const a = Number(aObj?.[s.name]);
    const b = Number(bObj?.[s.name]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    if (Math.abs(a - b) > eps) return false;
  }
  return true;
}

export function evaluateCandidateAgainstFrontier(
  frontierPoints,
  candObj,
  specs,
  primaryMetric,
  primaryDir,
  incumbentObj,
  minDelta = 0,
  eps = PARETO_EPS
) {
  let dominated = false;
  let duplicate = false;
  let dominatedBySha = null;
  const dominatesShas = [];

  for (const pt of frontierPoints || []) {
    if (!pt || !pt.objectives) continue;
    if (paretoDominatesVector(pt.objectives, candObj, specs, eps)) {
      dominated = true;
      dominatedBySha = pt.sha || null;
      break;
    }
    if (areObjectivesEqual(pt.objectives, candObj, specs, eps)) {
      dominated = true;
      duplicate = true;
      dominatedBySha = pt.sha || null;
      break;
    }
    if (paretoDominatesVector(candObj, pt.objectives, specs, eps)) {
      if (pt.sha) dominatesShas.push(pt.sha);
    }
  }

  let advancesIncumbent = false;
  if (!dominated) {
    if (!incumbentObj) {
      advancesIncumbent = true;
    } else {
      const pDelta = primaryDir === 'lower_is_better'
        ? Number(incumbentObj[primaryMetric]) - Number(candObj[primaryMetric])
        : Number(candObj[primaryMetric]) - Number(incumbentObj[primaryMetric]);
      if (pDelta > 0 && pDelta >= Number(minDelta || 0)) {
        advancesIncumbent = true;
      } else if (Math.abs(pDelta) <= eps) {
        const improvesSecondary = specs.some((s) => (
          s.name !== primaryMetric &&
          normVal(candObj[s.name], s.direction) > normVal(incumbentObj[s.name], s.direction) + eps
        ));
        if (improvesSecondary) advancesIncumbent = true;
      }
    }
  }

  return {
    dominated,
    duplicate,
    dominated_by_sha: dominatedBySha,
    advances_incumbent: advancesIncumbent,
    dominates_shas: dominatesShas,
  };
}

export function loadParetoFrontier(frontierPath, specs = []) {
  if (!fs.existsSync(frontierPath)) {
    return {
      version: '1.0.0',
      objectives: specs,
      points: [],
    };
  }
  const raw = JSON.parse(fs.readFileSync(frontierPath, 'utf8'));
  return {
    version: raw.version || '1.0.0',
    objectives: Array.isArray(raw.objectives) && raw.objectives.length > 0 ? raw.objectives : specs,
    points: Array.isArray(raw.points) ? raw.points : [],
  };
}

export function saveParetoFrontier(frontierPath, doc) {
  writeJsonAtomic(frontierPath, doc);
}

function crowdingDistances(points, specs) {
  const n = points.length;
  const dist = new Array(n).fill(0);
  if (n <= 2) return new Array(n).fill(Infinity);
  for (const s of specs) {
    const order = points
      .map((p, idx) => ({ idx, v: normVal(p.objectives?.[s.name], s.direction) }))
      .sort((a, b) => a.v - b.v);
    dist[order[0].idx] = Infinity;
    dist[order[n - 1].idx] = Infinity;
    const span = order[n - 1].v - order[0].v;
    if (!(span > 0)) continue;
    for (let i = 1; i < n - 1; i += 1) {
      if (!Number.isFinite(dist[order[i].idx])) continue;
      dist[order[i].idx] += (order[i + 1].v - order[i - 1].v) / span;
    }
  }
  return dist;
}

export function pruneAndInsertFrontier(frontierDoc, newPoint, specs, maxPoints = PARETO_MAX_FRONTIER) {
  const existing = Array.isArray(frontierDoc?.points) ? frontierDoc.points : [];
  const kept = [];
  let dominatedRemoved = 0;
  for (const pt of existing) {
    if (!pt || !pt.objectives) continue;
    if (pt.sha && newPoint.sha && pt.sha === newPoint.sha) continue;
    if (paretoDominatesVector(newPoint.objectives, pt.objectives, specs)) {
      dominatedRemoved += 1;
      continue;
    }
    kept.push(pt);
  }
  kept.push(newPoint);

  let finalPoints = kept;
  if (finalPoints.length > maxPoints) {
    const cd = crowdingDistances(finalPoints, specs);
    const ranked = finalPoints.map((pt, idx) => ({ pt, cd: cd[idx], idx }));
    ranked.sort((a, b) => {
      if (a.cd === b.cd) {
        return String(a.pt.sha || '').localeCompare(String(b.pt.sha || ''));
      }
      return b.cd - a.cd;
    });
    finalPoints = ranked.slice(0, maxPoints).map((r) => r.pt);
  }

  return {
    doc: {
      version: '1.0.0',
      objectives: specs,
      points: finalPoints,
    },
    dominated_removed: dominatedRemoved,
    frontier_size: finalPoints.length,
  };
}

export function computeParetoKnee(points, specs) {
  if (!Array.isArray(points) || points.length === 0) return null;
  if (points.length === 1) return points[0];
  const bounds = {};
  for (const s of specs) {
    const vals = points.map((p) => normVal(p.objectives?.[s.name], s.direction));
    bounds[s.name] = { min: Math.min(...vals), max: Math.max(...vals) };
  }
  let best = null;
  let bestMin = -Infinity;
  let bestSum = -Infinity;
  for (const pt of points) {
    let minNorm = Infinity;
    let sumNorm = 0;
    for (const s of specs) {
      const { min, max } = bounds[s.name];
      const nv = max > min ? (normVal(pt.objectives?.[s.name], s.direction) - min) / (max - min) : 1;
      if (nv < minNorm) minNorm = nv;
      sumNorm += nv;
    }
    if (
      minNorm > bestMin + 1e-12 ||
      (Math.abs(minNorm - bestMin) <= 1e-12 && sumNorm > bestSum + 1e-12) ||
      (Math.abs(minNorm - bestMin) <= 1e-12 && Math.abs(sumNorm - bestSum) <= 1e-12 && String(pt.sha || '') < String(best?.sha || ''))
    ) {
      best = pt;
      bestMin = minNorm;
      bestSum = sumNorm;
    }
  }
  return best;
}

export function buildParetoDigest(frontierDoc, maxChars = 800) {
  const pts = Array.isArray(frontierDoc?.points) ? frontierDoc.points : [];
  const specs = Array.isArray(frontierDoc?.objectives) ? frontierDoc.objectives : [];
  if (pts.length === 0) return null;
  const knee = computeParetoKnee(pts, specs);
  const compactPts = pts.slice(0, 6).map((p) => ({
    s: String(p.sha || '').slice(0, 8),
    o: p.objectives,
    ...(knee && p.sha === knee.sha ? { k: true } : {}),
  }));
  let txt = JSON.stringify({ n: pts.length, p: compactPts });
  while (txt.length > maxChars && compactPts.length > 1) {
    compactPts.pop();
    txt = JSON.stringify({ n: pts.length, p: compactPts });
  }
  return txt.length <= maxChars ? txt : txt.slice(0, Math.max(0, maxChars - 3)) + '...';
}
