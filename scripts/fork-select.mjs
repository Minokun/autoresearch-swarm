#!/usr/bin/env node

// Deterministic branch-budget planner, winner selector, and multi-seed confirmer
// for autoresearch Fork-and-Flush and algorithm experiments.
//
// Usage:
//   node scripts/fork-select.mjs plan-branches [--iterations N] [--forks K] [--guided R] [--guided-history <tsv>] [--alpha A] [--shared-resource]
//   node scripts/fork-select.mjs select <results.json> --incumbent <num> [--direction higher_is_better|lower_is_better]
//   node scripts/fork-select.mjs confirm-seeds <seeds.json> --incumbent <num> [--direction higher_is_better|lower_is_better] [--min-delta D]

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_PROTECTED_RE = /(^|[\/_-])(holdout|heldout|ground[-_]?truth|golden|eval[-_]?set|test[-_]?labels)([\/._-]|$)/i;
const REPAIR_PATCH_REL_RE = /(?:^|\/)repairs\/.*\.patch$/i;
const FORK_SELECT_DESC_RE = /^winner=([^\s]+)\s+kind=(guided|random|unknown|none)\s+beat=(true|false)(?:\s|$)/;
const GUIDED_HISTORY_MAX_BYTES = 2 * 1024 * 1024;

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isProtectedHistoryPath(rawPath) {
  const cwdReal = realpathSafe(process.cwd());
  const abs = realpathSafe(path.resolve(cwdReal, rawPath));
  const rel = toPosix(path.relative(cwdReal, abs));
  const checkTarget = (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel))
    ? toPosix(path.basename(abs))
    : rel;
  if (REPAIR_PATCH_REL_RE.test(checkTarget)) return true;
  if (DEFAULT_PROTECTED_RE.test(checkTarget)) return true;
  const extraRaw = String(process.env.AR_PROTECTED_PATTERNS || '').trim();
  if (extraRaw) {
    for (const pat of extraRaw.split(',').map((s) => s.trim()).filter(Boolean)) {
      const esc = pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*');
      if (new RegExp(`^${esc}$`, 'i').test(checkTarget) || checkTarget.includes(pat)) return true;
    }
  }
  return false;
}

function parseForkSelectHistory(tsvPath) {
  const abs = realpathSafe(path.resolve(tsvPath));
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new Error(`Missing --guided-history file: ${tsvPath}`);
  }
  if (!stat.isFile()) throw new Error(`--guided-history must be a regular file: ${tsvPath}`);
  if (stat.size > GUIDED_HISTORY_MAX_BYTES) {
    throw new Error(`--guided-history exceeds ${GUIDED_HISTORY_MAX_BYTES} bytes: ${tsvPath}`);
  }
  if (isProtectedHistoryPath(tsvPath)) {
    throw new Error(`--guided-history matches protected/repair path pattern: ${tsvPath}`);
  }
  const text = fs.readFileSync(abs, 'utf8');
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
  let winsGuided = 0;
  let winsRandom = 0;
  let unknownKindRows = 0;
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split('\t');
    if (cols.length < 10) continue;
    if (String(cols[8] || '').trim() !== 'fork-select') continue;
    const desc = String(cols[9] || '').trim();
    const m = desc.match(FORK_SELECT_DESC_RE);
    if (!m) {
      unknownKindRows += 1;
      continue;
    }
    const kind = m[2];
    const beat = m[3] === 'true';
    if (kind === 'unknown' || kind === 'none') {
      unknownKindRows += 1;
      continue;
    }
    if (beat) {
      if (kind === 'guided') winsGuided += 1;
      else if (kind === 'random') winsRandom += 1;
    }
  }
  return { wins_guided: winsGuided, wins_random: winsRandom, unknown_kind_rows: unknownKindRows };
}

function computeAdaptiveGuidedRatio(stats, { defaultR = 0.5, minR = 0.25, maxR = 0.75, alpha = 1 } = {}) {
  const wg = Number(stats?.wins_guided || 0);
  const wr = Number(stats?.wins_random || 0);
  const denom = wg + wr + 2 * alpha;
  if (!(denom > 0)) {
    return {
      guided_ratio: defaultR,
      raw_ratio: defaultR,
      wins_guided: wg,
      wins_random: wr,
      unknown_kind_rows: Number(stats?.unknown_kind_rows || 0),
      alpha,
      source: 'default',
    };
  }
  const rawRatio = (wg + alpha) / denom;
  const snapped = rawRatio <= 0.375 ? minR : (rawRatio >= 0.625 ? maxR : 0.5);
  return {
    guided_ratio: snapped,
    raw_ratio: Number(rawRatio.toFixed(6)),
    wins_guided: wg,
    wins_random: wr,
    unknown_kind_rows: Number(stats?.unknown_kind_rows || 0),
    alpha,
    source: 'adaptive',
  };
}

function usage() {
  console.error(
    'Usage:\n' +
    '  fork-select.mjs plan-branches [--iterations N] [--forks K] [--guided R] [--guided-history <tsv>] [--alpha A] [--shared-resource]\n' +
    '  fork-select.mjs select <results.json> --incumbent <num> [--direction higher_is_better|lower_is_better]\n' +
    '  fork-select.mjs confirm-seeds <seeds.json> --incumbent <num> [--direction higher_is_better|lower_is_better] [--min-delta D]\n' +
    '  fork-select.mjs select-pareto <results.json> --objectives <name:dir,name:dir,...> [--frontier <pareto-frontier.json>]'
  );
  process.exit(2);
}

function isBetter(a, b, direction) {
  return direction === 'lower_is_better' ? a < b : a > b;
}

function isAtLeastAsGood(a, b, direction) {
  return direction === 'lower_is_better' ? a <= b : a >= b;
}

function deltaFromIncumbent(val, incumbent, direction) {
  return direction === 'lower_is_better' ? incumbent - val : val - incumbent;
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === '--shared-resource') {
      flags['shared-resource'] = true;
    } else if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        flags[tok.slice(2)] = args[++i];
      } else {
        flags[tok.slice(2)] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { flags, positional };
}

function planBranches(flags) {
  const rawN = flags.iterations;
  const bounded = rawN !== undefined && rawN !== 'unlimited';
  const totalN = bounded ? Number(rawN) : null;
  if (bounded && (!Number.isFinite(totalN) || totalN < 1)) {
    throw new Error(`Invalid --iterations: ${rawN}`);
  }

  const sharedResource = Boolean(flags['shared-resource']);
  let k = flags.forks !== undefined ? Number(flags.forks) : 4;
  if (!Number.isInteger(k) || k < 1) {
    throw new Error(`Invalid --forks: ${flags.forks}`);
  }

  let branchBudget = bounded ? Math.max(2, Math.round(0.06 * totalN)) : 2;
  if (bounded && totalN < 16) {
    if (flags.forks === undefined || k > 2) k = 2;
    branchBudget = 2;
    const cap = Math.max(4, Math.floor(0.35 * totalN));
    while (k > 1 && k * branchBudget > cap) {
      k -= 1;
    }
  }
  if (sharedResource && flags.forks === undefined && k > 2) {
    k = 2;
  }

  const alpha = flags.alpha !== undefined ? Number(flags.alpha) : 1;
  if (!Number.isFinite(alpha) || alpha < 0) {
    throw new Error(`Invalid --alpha: ${flags.alpha}`);
  }

  let guidedRatio = 0.5;
  let adaptiveMeta = null;
  if (flags.guided !== undefined) {
    guidedRatio = Number(flags.guided);
    if (!Number.isFinite(guidedRatio) || guidedRatio < 0 || guidedRatio > 1) {
      throw new Error(`Invalid --guided: ${flags.guided}`);
    }
  } else if (flags['guided-history'] !== undefined) {
    const histStats = parseForkSelectHistory(String(flags['guided-history']));
    adaptiveMeta = computeAdaptiveGuidedRatio(histStats, { defaultR: 0.5, minR: 0.25, maxR: 0.75, alpha });
    guidedRatio = adaptiveMeta.guided_ratio;
  }

  const guidedCount = k >= 2 ? Math.min(k - 1, Math.floor(k * guidedRatio)) : 0;
  const randomCount = k - guidedCount;
  const branches = [];
  for (let i = 0; i < randomCount; i++) {
    branches.push({ branch_id: `fork-${i + 1}`, kind: 'random', budget: branchBudget });
  }
  for (let i = 0; i < guidedCount; i++) {
    branches.push({ branch_id: `fork-${randomCount + i + 1}`, kind: 'guided', budget: branchBudget });
  }

  return {
    total_iterations: totalN,
    forks: k,
    branch_budget: branchBudget,
    total_round_iterations: k * branchBudget,
    guided_ratio: guidedRatio,
    guided_count: guidedCount,
    random_count: randomCount,
    ...(adaptiveMeta ? { adaptive_guided: adaptiveMeta } : {}),
    shared_resource: sharedResource,
    execution_mode: sharedResource ? 'pipeline' : 'parallel',
    branches
  };
}

function selectWinner(resultsPath, flags) {
  if (!fs.existsSync(resultsPath)) {
    throw new Error(`Missing results JSON: ${resultsPath}`);
  }
  const inc = Number(flags.incumbent);
  if (!Number.isFinite(inc)) {
    throw new Error(`Valid --incumbent number is required (got ${flags.incumbent})`);
  }
  const direction = flags.direction || 'higher_is_better';
  if (direction !== 'higher_is_better' && direction !== 'lower_is_better') {
    throw new Error(`Invalid --direction: ${direction}`);
  }

  const raw = JSON.parse(fs.readFileSync(resultsPath, 'utf8'));
  const entries = Array.isArray(raw) ? raw : (Array.isArray(raw?.branches) ? raw.branches : null);
  if (!entries || entries.length === 0) {
    throw new Error('results.json must be a non-empty array of branch results');
  }

  const valid = entries.filter((b) => {
    const st = String(b?.status || '').toLowerCase();
    return st !== 'crash' && st !== 'error' && typeof b?.best_metric === 'number' && Number.isFinite(b.best_metric);
  });

  if (valid.length === 0) {
    return {
      winner: null,
      all_failed: true,
      beat_incumbent: false,
      handover_winner: false,
      incumbent_metric: inc,
      direction,
      valid_branches: 0,
      total_branches: entries.length
    };
  }

  let best = valid[0];
  for (let i = 1; i < valid.length; i++) {
    if (isBetter(valid[i].best_metric, best.best_metric, direction)) {
      best = valid[i];
    }
  }

  const beatIncumbent = isBetter(best.best_metric, inc, direction);
  const tiedOrBetter = isAtLeastAsGood(best.best_metric, inc, direction);

  return {
    winner: best.branch_id || null,
    kind: best.kind || 'unknown',
    best_metric: best.best_metric,
    best_sha: best.best_sha || null,
    kept_commits: Array.isArray(best.kept_commits) ? best.kept_commits : [],
    incumbent_metric: inc,
    delta: deltaFromIncumbent(best.best_metric, inc, direction),
    beat_incumbent: beatIncumbent,
    // Per Fork-and-Flush protocol: on a tie, fresh-context branch wins; even if none beat incumbent, handover leader.
    adopt_commits: beatIncumbent || (tiedOrBetter && Boolean(best.best_sha)),
    handover_winner: true,
    all_failed: false,
    valid_branches: valid.length,
    total_branches: entries.length
  };
}

function confirmSeeds(seedsPath, flags) {
  if (!fs.existsSync(seedsPath)) {
    throw new Error(`Missing seeds JSON: ${seedsPath}`);
  }
  const inc = Number(flags.incumbent);
  if (!Number.isFinite(inc)) {
    throw new Error(`Valid --incumbent number is required (got ${flags.incumbent})`);
  }
  const direction = flags.direction || 'higher_is_better';
  if (direction !== 'higher_is_better' && direction !== 'lower_is_better') {
    throw new Error(`Invalid --direction: ${direction}`);
  }
  const minDelta = flags['min-delta'] !== undefined ? Number(flags['min-delta']) : 0;
  if (!Number.isFinite(minDelta) || minDelta < 0) {
    throw new Error(`Invalid --min-delta: ${flags['min-delta']}`);
  }

  const raw = JSON.parse(fs.readFileSync(seedsPath, 'utf8'));
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.seeds) ? raw.seeds : null);
  if (!list || list.length === 0) {
    throw new Error('seeds.json must be a non-empty array');
  }

  const parsed = list.map((item, idx) => {
    if (typeof item === 'number' && Number.isFinite(item)) {
      return { seed: idx, metric: item };
    }
    if (item && typeof item.metric === 'number' && Number.isFinite(item.metric)) {
      return { seed: item.seed ?? idx, metric: item.metric };
    }
    return null;
  }).filter(Boolean);

  if (parsed.length === 0) {
    return {
      verdict: 'DISCARD_NOISE',
      reason: 'no-valid-seed-metrics',
      samples: 0,
      incumbent_metric: inc
    };
  }

  const vals = parsed.map((p) => p.metric);
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const variance = vals.reduce((acc, v) => acc + (v - mean) ** 2, 0) / vals.length;
  const stddev = Math.sqrt(variance);
  const worst = direction === 'lower_is_better' ? Math.max(...vals) : Math.min(...vals);
  const meanDelta = deltaFromIncumbent(mean, inc, direction);

  const passesMinDelta = meanDelta > 0 && meanDelta >= minDelta;
  const passesSigma = stddev === 0 ? meanDelta > 0 : meanDelta >= 1.5 * stddev;
  const confirmed = passesMinDelta && passesSigma;

  return {
    verdict: confirmed ? 'CONFIRMED' : 'DISCARD_NOISE',
    direction,
    samples: parsed.length,
    incumbent_metric: inc,
    mean_metric: Number(mean.toPrecision(8)),
    stddev_metric: Number(stddev.toPrecision(8)),
    worst_seed_metric: worst,
    mean_delta: Number(meanDelta.toPrecision(8)),
    min_delta: minDelta,
    passes_min_delta: passesMinDelta,
    passes_1_5_sigma: passesSigma
  };
}

function parseObjectivesFlag(raw) {
  const parts = String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2 || parts.length > 4) {
    throw new Error(`--objectives requires 2..4 comma-separated <name>:<higher_is_better|lower_is_better> specs (got ${parts.length})`);
  }
  const seen = new Set();
  const specs = [];
  for (const p of parts) {
    const idx = p.indexOf(':');
    if (idx <= 0) throw new Error(`Invalid objective spec "${p}"`);
    const name = p.slice(0, idx).trim();
    const rawDir = p.slice(idx + 1).trim().toLowerCase();
    const direction = (rawDir === 'lower' || rawDir === 'lower_is_better')
      ? 'lower_is_better'
      : ((rawDir === 'higher' || rawDir === 'higher_is_better') ? 'higher_is_better' : null);
    if (!name || !direction) throw new Error(`Invalid objective direction in "${p}"`);
    if (seen.has(name)) continue;
    seen.add(name);
    specs.push({ name, direction });
  }
  if (specs.length < 2) throw new Error('--objectives requires at least 2 unique objectives');
  return specs;
}

function normObjVal(v, dir) {
  return dir === 'lower_is_better' ? -Number(v) : Number(v);
}

function dominatesObj(a, b, specs, eps = 1e-9) {
  let strict = false;
  for (const s of specs) {
    const av = normObjVal(a?.[s.name], s.direction);
    const bv = normObjVal(b?.[s.name], s.direction);
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return false;
    if (av < bv - eps) return false;
    if (av > bv + eps) strict = true;
  }
  return strict;
}

function eqObj(a, b, specs, eps = 1e-9) {
  for (const s of specs) {
    const av = Number(a?.[s.name]);
    const bv = Number(b?.[s.name]);
    if (!Number.isFinite(av) || !Number.isFinite(bv) || Math.abs(av - bv) > eps) return false;
  }
  return true;
}

function selectPareto(resultsPath, flags) {
  if (!flags.objectives) throw new Error('Missing required --objectives');
  const specs = parseObjectivesFlag(flags.objectives);
  const raw = JSON.parse(fs.readFileSync(path.resolve(resultsPath), 'utf8'));
  const items = Array.isArray(raw) ? raw : (Array.isArray(raw?.branches) ? raw.branches : (Array.isArray(raw?.results) ? raw.results : null));
  if (!items) throw new Error('results.json must be an array or contain branches[]/results[]');

  let frontierPoints = [];
  if (flags.frontier) {
    const fRaw = JSON.parse(fs.readFileSync(path.resolve(flags.frontier), 'utf8'));
    frontierPoints = Array.isArray(fRaw?.points) ? fRaw.points : (Array.isArray(fRaw) ? fRaw : []);
  }

  const valid = [];
  const rejected = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const id = item.branch_id || item.id || item.name || 'unknown';
    if (item.failed === true || item.guard_passed === false || item.status === 'crash' || item.status === 'guard-fail') {
      rejected.push({ id, reason: item.failed ? 'failed' : (item.guard_passed === false ? 'guard-fail' : item.status) });
      continue;
    }
    const obj = item.objectives && typeof item.objectives === 'object' ? item.objectives : null;
    if (!obj || specs.some((s) => typeof obj[s.name] !== 'number' || !Number.isFinite(obj[s.name]))) {
      rejected.push({ id, reason: 'missing-objectives' });
      continue;
    }
    valid.push({ ...item, id, objectives: obj });
  }

  const nonDominated = [];
  const dominated = [];
  for (let i = 0; i < valid.length; i += 1) {
    const c = valid[i];
    const domByFrontier = frontierPoints.find((fp) => fp && fp.objectives && (dominatesObj(fp.objectives, c.objectives, specs) || eqObj(fp.objectives, c.objectives, specs)));
    if (domByFrontier) {
      dominated.push({ id: c.id, dominated_by: domByFrontier.sha || 'frontier', objectives: c.objectives });
      continue;
    }
    const domByPeer = valid.find((p, j) => j !== i && (dominatesObj(p.objectives, c.objectives, specs) || (eqObj(p.objectives, c.objectives, specs) && j < i)));
    if (domByPeer) {
      dominated.push({ id: c.id, dominated_by: domByPeer.id, objectives: c.objectives });
      continue;
    }
    nonDominated.push(c);
  }

  let knee = null;
  if (nonDominated.length === 1) {
    knee = nonDominated[0];
  } else if (nonDominated.length > 1) {
    const bounds = {};
    for (const s of specs) {
      const vals = nonDominated.map((p) => normObjVal(p.objectives[s.name], s.direction));
      bounds[s.name] = { min: Math.min(...vals), max: Math.max(...vals) };
    }
    let bestMin = -Infinity;
    let bestSum = -Infinity;
    for (const pt of nonDominated) {
      let minN = Infinity;
      let sumN = 0;
      for (const s of specs) {
        const { min, max } = bounds[s.name];
        const nv = max > min ? (normObjVal(pt.objectives[s.name], s.direction) - min) / (max - min) : 1;
        if (nv < minN) minN = nv;
        sumN += nv;
      }
      if (minN > bestMin + 1e-12 || (Math.abs(minN - bestMin) <= 1e-12 && sumN > bestSum + 1e-12)) {
        knee = pt;
        bestMin = minN;
        bestSum = sumN;
      }
    }
  }

  return {
    ok: true,
    objectives: specs,
    non_dominated: nonDominated,
    dominated,
    rejected,
    knee,
    frontier_gain_count: nonDominated.length,
  };
}

try {
  const args = process.argv.slice(2);
  if (args.length < 1) usage();
  const cmd = args[0];
  const { flags, positional } = parseFlags(args.slice(1));

  if (cmd === 'plan-branches') {
    process.stdout.write(JSON.stringify(planBranches(flags), null, 2) + '\n');
  } else if (cmd === 'select') {
    if (positional.length !== 1) usage();
    process.stdout.write(JSON.stringify(selectWinner(positional[0], flags), null, 2) + '\n');
  } else if (cmd === 'confirm-seeds') {
    if (positional.length !== 1) usage();
    process.stdout.write(JSON.stringify(confirmSeeds(positional[0], flags), null, 2) + '\n');
  } else if (cmd === 'select-pareto') {
    if (positional.length !== 1) usage();
    process.stdout.write(JSON.stringify(selectPareto(positional[0], flags), null, 2) + '\n');
  } else {
    usage();
  }
} catch (err) {
  console.error(`ERROR: ${err.message}`);
  process.exit(2);
}
