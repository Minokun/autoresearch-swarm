#!/usr/bin/env node

// Zero-dependency Behavioral QD & Epistemic Discovery control-plane CLI for autoresearch:discover.
// Exclusive locked writer for <run_dir>/discovery-state.json; reuses scripts/rsi-lib primitives.
//
// Subcommands (7):
//   init | record-state | propose | probe | select | handoff-check | close

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  MIN_CROSS_HOST_STALE_LOCK_SEC,
  canonicalJson,
  isPidAliveSameHost,
  realpathSafe,
  sha256Buffer,
  sha256File,
  toPosix,
  withFileLock,
  writeJsonAtomic,
} from './rsi-lib/locks.mjs';
import {
  REPAIR_PATCH_REL_RE,
  buildBehaviorSig,
  isProtectedEvalPath,
  round4Plain,
  stoneComplementarity,
} from './rsi-lib/stones.mjs';
import {
  PROBE_JSON_PARSE_MAX_BYTES,
  probesDirForRun,
  runStandaloneProbe,
} from './rsi-lib/probes.mjs';
import {
  extractCommandFileRefs,
  extractItemScoresFromDiagnostics,
  gitStatusPorcelain,
  matchesHoldout,
  runShellCmd,
  sanitizeTsvCell,
  appendTsvRow,
  screenCommandJs,
  tryExtractBalancedJson,
} from './rsi-lib/probe-runtime.mjs';
import {
  amendContract,
  closeContract,
  contractPathForRun,
  initContract,
  loadContract,
  resolveRunDirInsideAutoresearch,
} from './rsi-lib/contract.mjs';
import { hmacSha256Hex, timingSafeEqualHex } from './rsi-lib/attest.mjs';
import { parseSplitItemHashes } from './rsi-lib/eval-audit.mjs';

const STATE_FILE = 'discovery-state.json';
const MAX_SAFE_JSON_BYTES = 4 * 1024 * 1024;
const VALID_MODES = new Set(['search', 'audit']);
const VALID_DEPTHS = new Set(['shallow', 'standard', 'deep']);
const VALID_DIRECTIONS = new Set(['higher_is_better', 'lower_is_better']);
const VALID_TIERS = new Set(['micro_screen', 'full_dev']);
const VALID_AXES = new Set(['A', 'B', 'C', 'D', 'omega']);
const VALID_LANES = new Set(['cold_in_shell', 'hot_greenfield']);
const VALID_CHANGE_KINDS = new Set(['structural_new', 'bugfix_on_prior', 'param_tweak']);
const VALID_STAGES = new Set([
  'baseline',
  'confirm_baseline',
  'micro_screen',
  'full_dev',
  'confirm_dev',
  'variance_repeat',
  'anomaly_diag',
  'audit_check',
]);
const VALID_CLOSE_REASONS = new Set([
  'COMPLETE',
  'SCOPE_EXHAUSTED',
  'STOP_BELOW_MPES',
  'LIVE_PARITY_BLOCKED',
  'ABORTED',
]);
const BOOLEAN_FLAGS = new Set(['strict-dedup', 'serial', 'close', 'distill', 'pretty', 'help']);
const REPEATABLE_FLAGS = new Set(['holdout-pattern', 'allow-external-tool']);

const DEPTH_PRESETS = Object.freeze({
  shallow: {
    max_waves: 1,
    probes_total: 8,
    micro_cap: 6,
    full_cap: 2,
    archive_cap: 4,
    anomaly_cap: 1,
  },
  standard: {
    max_waves: 2,
    probes_total: 16,
    micro_cap: 10,
    full_cap: 6,
    archive_cap: 6,
    anomaly_cap: 2,
  },
  deep: {
    max_waves: 3,
    probes_total: 25,
    micro_cap: 16,
    full_cap: 9,
    archive_cap: 8,
    anomaly_cap: 3,
  },
});

const DEFAULT_THRESHOLDS = Object.freeze({
  mc_min_support_frac: 0.10,
  mc_min_support_cap: 15,
  mc_min_support_floor: 3,
  micro_eff_weight: 0.5,
  scalar_mult_c: 0.25,
  paired_min_n: 10,
  var_min_k: 3,
  paired_unit_tol: 0.25,
  base_slice_tol: 0.0,
  surprise_threshold: 1.2,
  surprise_deadzone: 0.5,
  surprise_r_bonus: 0.5,
  surprise_z_cap: 3.0,
  stone_max_drop_mult: 0.5,
  stone_niche_gain_mult: 0.5,
  stone_tau_comp: 0.35,
  probe_json_max_bytes: PROBE_JSON_PARSE_MAX_BYTES,
  cold_shift_mpes_mult: 0.25,
  hot_shift_frac: 0.60,
  dgm_weights: [0.45, 0.30, 0.25],
  widening_c: 1.5,
  widening_alpha: 0.5,
  near_dup_jaccard: 0.72,
  scratchpad_max_bullets: 6,
  scratchpad_max_chars: 600,
  artifact_max_bytes: 400,
  confirm_baseline_cap: 1,
  confirm_cap: 2,
  var_cap: 3,
  manifold_max_slices: 5,
});

function emit(payload, pretty = false, exitCode = 0) {
  console.log(JSON.stringify(payload, null, pretty ? 2 : undefined));
  process.exit(exitCode);
}

function fail(reason, error, exitCode = 2, extra = {}, pretty = false) {
  emit({ ok: false, reason, error, ...extra }, pretty, exitCode);
}

function parseBoolStrict(key, raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  fail('invalid_boolean', `Invalid boolean for --${key}: "${raw}" (expected true|false|1|0)`, 2);
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help') {
      flags.help = true;
      continue;
    }
    if (!tok.startsWith('--')) {
      positional.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    let key;
    let val;
    if (eq !== -1) {
      key = tok.slice(2, eq);
      val = tok.slice(eq + 1);
      if (BOOLEAN_FLAGS.has(key)) val = parseBoolStrict(key, val);
    } else {
      key = tok.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        val = true;
      } else {
        if (i + 1 >= argv.length) fail('missing_flag_value', `Missing value for --${key}`, 2);
        val = argv[++i];
      }
    }
    if (REPEATABLE_FLAGS.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = [];
      flags[key].push(val);
    } else {
      flags[key] = val;
    }
  }
  return { flags, positional };
}

function splitCsvOrList(raw) {
  const items = Array.isArray(raw) ? raw : (raw !== undefined && raw !== null ? [raw] : []);
  const out = [];
  for (const it of items) {
    for (const part of String(it).split(',')) {
      const clean = part.trim();
      if (clean) out.push(clean);
    }
  }
  return Array.from(new Set(out));
}

function isInsideRepo(absTarget, repoRootReal) {
  const rel = path.relative(repoRootReal, absTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveRepoRoot(cwd) {
  let cur = path.resolve(cwd || process.cwd());
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(cwd || process.cwd());
    cur = parent;
  }
}

function readSafeFileText(rawPath, repoRoot, holdoutPatterns = [], maxBytes = MAX_SAFE_JSON_BYTES) {
  const repoRootReal = realpathSafe(repoRoot);
  const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(repoRoot, rawPath);
  if (!fs.existsSync(abs)) {
    throw Object.assign(new Error(`File not found: ${rawPath}`), { code: 'file_not_found', exitCode: 2 });
  }
  const lstat = fs.lstatSync(abs);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw Object.assign(new Error(`Refused non-regular/symlink file: ${rawPath}`), { code: 'unsafe_file_path', exitCode: 3 });
  }
  const real = realpathSafe(abs);
  if (!isInsideRepo(real, repoRootReal)) {
    throw Object.assign(
      new Error(`File outside repository root: ${rawPath} (hint: pass inline JSON e.g. --batch "$(cat file.json)" or move the file inside the repository root)`),
      { code: 'outside_repo_denied', exitCode: 3 },
    );
  }
  const rel = toPosix(path.relative(repoRootReal, real));
  if (holdoutPatterns.length > 0 && matchesHoldout(rel, holdoutPatterns)) {
    throw Object.assign(new Error(`Holdout path denied: ${rel}`), { code: 'holdout_path_denied', exitCode: 3 });
  }
  if (isProtectedEvalPath(rel, matchesHoldout)) {
    throw Object.assign(new Error(`Protected eval path denied: ${rel}`), { code: 'protected_eval_path_denied', exitCode: 3 });
  }
  if (REPAIR_PATCH_REL_RE.test(rel)) {
    throw Object.assign(new Error(`Repair patch path denied: ${rel}`), { code: 'repair_patch_denied', exitCode: 3 });
  }
  if (lstat.size > maxBytes) {
    throw Object.assign(new Error(`File exceeds ${maxBytes} bytes: ${rel}`), { code: 'file_too_large', exitCode: 3 });
  }
  return fs.readFileSync(real, 'utf8');
}

// S4: Zero parser differential with 5-host handleCanonicalCli:
// - '@path' -> file read (validated)
// - starts with '{' or '[' -> inline JSON ONLY (never file read)
// - bare path (allowed on --config and --probe-to-prod-gaps) -> file read (validated)
function readSafeJsonFile(rawInput, repoRoot, holdoutPatterns = [], allowBarePath = false) {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) {
    throw Object.assign(new Error('Empty JSON argument'), { code: 'empty_json_arg', exitCode: 2 });
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch (err) {
      throw Object.assign(new Error(`Invalid inline JSON: ${err.message}`), { code: 'invalid_json', exitCode: 2 });
    }
  }
  let filePath = null;
  if (trimmed.startsWith('@')) {
    filePath = trimmed.slice(1).trim();
  } else if (allowBarePath) {
    filePath = trimmed;
  } else {
    throw Object.assign(
      new Error(`Expected inline JSON ({...}|[...]) or @path, got: ${trimmed.slice(0, 64)}`),
      { code: 'invalid_json_arg', exitCode: 2 }
    );
  }
  const text = readSafeFileText(filePath, repoRoot, holdoutPatterns, MAX_SAFE_JSON_BYTES);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw Object.assign(new Error(`Invalid JSON in ${filePath}: ${err.message}`), { code: 'invalid_json', exitCode: 2 });
  }
}

function statePathForRun(runDirAbs) {
  return path.join(runDirAbs, STATE_FILE);
}

function stateLockPathForRun(runDirAbs) {
  return path.join(runDirAbs, `${STATE_FILE}.lock`);
}

function computeStateChainTip(stateObj) {
  const clone = { ...stateObj };
  delete clone.chain_tip_sha256;
  delete clone.chain_mode;
  const payload = canonicalJson(clone);
  const hmacKey = String(process.env.AR_ATTEST_HMAC_KEY || '').trim();
  if (hmacKey) {
    return { tip: hmacSha256Hex(hmacKey, payload), mode: 'hmac-sha256' };
  }
  return { tip: sha256Buffer(payload), mode: 'sha256' };
}

function verifyStateChain(stateObj) {
  if (!stateObj || typeof stateObj !== 'object' || Array.isArray(stateObj)) {
    return { ok: false, reason: 'state_corrupt' };
  }
  const recorded = String(stateObj.chain_tip_sha256 || '');
  if (!recorded) return { ok: false, reason: 'state_chain_missing' };
  const hmacKey = String(process.env.AR_ATTEST_HMAC_KEY || '').trim();
  const expectedMode = stateObj.chain_mode || 'sha256';
  if (expectedMode === 'hmac-sha256' && !hmacKey) {
    return { ok: false, reason: 'state_hmac_key_missing' };
  }
  const clone = { ...stateObj };
  delete clone.chain_tip_sha256;
  delete clone.chain_mode;
  const payload = canonicalJson(clone);
  const computed = expectedMode === 'hmac-sha256'
    ? hmacSha256Hex(hmacKey, payload)
    : sha256Buffer(payload);
  if (!timingSafeEqualHex(recorded, computed)) {
    return { ok: false, reason: 'state_chain_tampered' };
  }
  return { ok: true };
}

function persistState(runDirAbs, stateObj) {
  stateObj.updated_at = new Date().toISOString();
  const { tip, mode } = computeStateChainTip(stateObj);
  stateObj.chain_mode = mode;
  stateObj.chain_tip_sha256 = tip;
  writeJsonAtomic(statePathForRun(runDirAbs), stateObj);
}

function loadVerifiedState(runDirAbs) {
  const sp = statePathForRun(runDirAbs);
  if (!fs.existsSync(sp)) {
    throw Object.assign(new Error(`discovery-state.json not found at ${sp}`), { code: 'state_not_found', exitCode: 3 });
  }
  let state;
  try {
    state = JSON.parse(fs.readFileSync(sp, 'utf8'));
  } catch (err) {
    throw Object.assign(new Error(`Corrupt discovery-state.json: ${err.message}`), { code: 'state_corrupt', exitCode: 3 });
  }
  const check = verifyStateChain(state);
  if (!check.ok) {
    throw Object.assign(new Error(`Integrity check failed (${check.reason})`), { code: check.reason, exitCode: 3 });
  }
  return state;
}

function signedDelta(obs, base, direction) {
  const o = Number(obs);
  const b = Number(base);
  if (!Number.isFinite(o) || !Number.isFinite(b)) return null;
  return direction === 'lower_is_better' ? (b - o) : (o - b);
}

function isStrictlyBetterMetric(a, b, direction) {
  return direction === 'lower_is_better' ? (a < b) : (a > b);
}

function tokenizeCjkAndAscii(text) {
  const raw = String(text || '').toLowerCase();
  const tokens = new Set();
  // ASCII words
  const asciiMatches = raw.match(/[a-z0-9_]+/g) || [];
  for (const w of asciiMatches) {
    if (w.length >= 2) tokens.add(`w:${w}`);
  }
  // CJK bigrams (and single CJK chars if isolated)
  const cjkRuns = raw.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(`c:${run}`);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        tokens.add(`c:${run.slice(i, i + 2)}`);
      }
    }
  }
  return tokens;
}

function jaccardSimilarity(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const item of setA) {
    if (setB.has(item)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? round4Plain(inter / union) : 0;
}

function extractDeadEndLinesFromMarkdown(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/\[DEAD_END\]/i.test(line)) {
      out.push(line.trim());
    }
  }
  return out;
}

function readExternalCapsPolicyTools(repoRoot) {
  const policyPath = path.join(repoRoot, 'autoresearch', 'external-caps-policy.json');
  if (!fs.existsSync(policyPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return [];
    const tools = [];
    if (Array.isArray(parsed.allowed_external_tools)) {
      for (const t of parsed.allowed_external_tools) {
        if (typeof t === 'string' && t.trim()) tools.push(t.trim());
      }
    }
    if (parsed.skills && typeof parsed.skills === 'object' && !Array.isArray(parsed.skills)) {
      for (const [k, v] of Object.entries(parsed.skills)) {
        if (!k) continue;
        if (v === true || (v && typeof v === 'object' && v.allowed !== false && v.enabled !== false)) {
          tools.push(k.trim());
        }
      }
    }
    return Array.from(new Set(tools));
  } catch {
    return [];
  }
}

function reclaimStaleInflight(state, nowMs = Date.now()) {
  const currentHost = os.hostname();
  const kept = [];
  const reclaimed = [];
  for (const lease of state.inflight_probes || []) {
    if (!lease || typeof lease !== 'object') continue;
    const startedMs = Date.parse(lease.started_at || '') || 0;
    const ageSec = (nowMs - startedMs) / 1000;
    const sameHost = !lease.host || lease.host === currentHost;
    let alive = true;
    if (sameHost && Number.isInteger(lease.pid)) {
      alive = isPidAliveSameHost(lease.pid);
    } else if (ageSec > MIN_CROSS_HOST_STALE_LOCK_SEC) {
      alive = false;
    }
    if (!alive || ageSec > Math.max(MIN_CROSS_HOST_STALE_LOCK_SEC, Number(lease.timeout_sec || 30) * 3)) {
      reclaimed.push(lease);
    } else {
      kept.push(lease);
    }
  }
  state.inflight_probes = kept;
  return reclaimed;
}

function loadItemScoresFromRef(runDirAbs, relRef) {
  if (!relRef) return null;
  const fp = path.isAbsolute(relRef) ? relRef : path.join(runDirAbs, relRef);
  if (!fs.existsSync(fp)) return null;
  try {
    const rec = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const diag = rec?.parsed?.diagnostics || rec?.parsed || null;
    const info = extractItemScoresFromDiagnostics(diag);
    return info && info.present && !info.exceededCap && !info.hasDuplicateId && info.items.length > 0 ? info : null;
  } catch {
    return null;
  }
}

function itemNumericValue(it) {
  if (typeof it?.score === 'number' && Number.isFinite(it.score)) return it.score;
  if (typeof it?.passed === 'boolean') return it.passed ? 1 : 0;
  return null;
}

function computePairedSe(baseItems, candItems, direction, observedSignedGain, mpes, thresholds, itemScoreScale = 1) {
  if (!baseItems || !candItems) return { ok: false, reason: 'missing_items' };
  const scale = (Number.isFinite(Number(itemScoreScale)) && Number(itemScoreScale) > 0) ? Number(itemScoreScale) : 1;
  const baseMap = new Map();
  for (const it of baseItems) {
    const v = itemNumericValue(it);
    if (v !== null) baseMap.set(it.id, v);
  }
  const deltas = [];
  for (const it of candItems) {
    if (!baseMap.has(it.id)) continue;
    const v = itemNumericValue(it);
    if (v === null) continue;
    const d = signedDelta(v, baseMap.get(it.id), direction);
    if (d !== null) deltas.push(d * scale);
  }
  const n = deltas.length;
  if (n < thresholds.paired_min_n) {
    return { ok: false, reason: 'insufficient_paired_items', n };
  }
  const mean = deltas.reduce((s, x) => s + x, 0) / n;
  const variance = deltas.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, n - 1);
  const se = Math.sqrt(variance / n);
  const tStat = se > 1e-12 ? round4Plain(mean / se) : null;
  const tol = Math.max(thresholds.paired_unit_tol * Math.abs(observedSignedGain), thresholds.paired_unit_tol * mpes);
  if (Math.abs(mean - observedSignedGain) > tol + 1e-12) {
    return {
      ok: false,
      reason: 'paired_unit_mismatch',
      n,
      mean_delta: round4Plain(mean),
      observed_signed_gain: round4Plain(observedSignedGain),
      tolerance: round4Plain(tol),
      item_score_scale: round4Plain(scale),
      paired_t_stat: tStat,
      hint: 'If item scores use a periodic scale (e.g. monthly returns vs annualized CAGR), declare diagnostics.item_score_scale (e.g. 12) on BASELINE so mean_delta and se_paired scale consistently.',
    };
  }
  return {
    ok: true,
    n,
    mean_delta: round4Plain(mean),
    se_paired: round4Plain(se),
    item_score_scale: round4Plain(scale),
    paired_t_stat: tStat,
  };
}

function computeSafeComp(a, b) {
  // Tier 1: stones.mjs stoneComplementarity (failed_hash_set Jaccard or bucket L1)
  const t1 = stoneComplementarity(a, b);
  if (t1 !== null && Number.isFinite(t1)) {
    return { value: round4Plain(t1), basis: 'stones_behavior_sig' };
  }
  // Tier 2: Positive-gain slice L1 (ONLY when both posSum > 1e-12)
  const ga = a?.slice_gains && typeof a.slice_gains === 'object' ? a.slice_gains : {};
  const gb = b?.slice_gains && typeof b.slice_gains === 'object' ? b.slice_gains : {};
  const posA = {};
  const posB = {};
  let sumA = 0;
  let sumB = 0;
  for (const [k, v] of Object.entries(ga)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      posA[k] = v;
      sumA += v;
    }
  }
  for (const [k, v] of Object.entries(gb)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      posB[k] = v;
      sumB += v;
    }
  }
  if (sumA > 1e-12 && sumB > 1e-12) {
    const allKeys = new Set([...Object.keys(posA), ...Object.keys(posB)]);
    let l1 = 0;
    for (const k of allKeys) {
      l1 += Math.abs((posA[k] || 0) / sumA - (posB[k] || 0) / sumB);
    }
    return { value: round4Plain(Math.max(0, Math.min(1, 0.5 * l1))), basis: 'slice_pos_l1' };
  }
  // Tier 3: {axis} U target_slices Jaccard distance (always finite in [0, 1])
  const setA = new Set([`axis:${a?.axis || ''}`, ...(Array.isArray(a?.target_slices) ? a.target_slices.map((s) => `s:${s}`) : [])]);
  const setB = new Set([`axis:${b?.axis || ''}`, ...(Array.isArray(b?.target_slices) ? b.target_slices.map((s) => `s:${s}`) : [])]);
  const sim = jaccardSimilarity(setA, setB);
  return { value: round4Plain(Math.max(0, Math.min(1, 1 - sim))), basis: 'fallback_axis' };
}

function getArchiveChampion(archive) {
  if (!Array.isArray(archive) || archive.length === 0) return null;
  let best = archive[0];
  for (let i = 1; i < archive.length; i += 1) {
    const cur = archive[i];
    if (cur.signed_gain > best.signed_gain + 1e-12) {
      best = cur;
    } else if (Math.abs(cur.signed_gain - best.signed_gain) <= 1e-12) {
      const curNiche = Number(cur.slice_gains?.[cur.primary_niche] ?? -Infinity);
      const bestNiche = Number(best.slice_gains?.[best.primary_niche] ?? -Infinity);
      if (curNiche > bestNiche + 1e-12) best = cur;
    }
  }
  return best;
}

function crowdingDistance(entry, archive) {
  if (!Array.isArray(archive) || archive.length <= 1) return 1;
  let minD = Infinity;
  for (const other of archive) {
    if (other.id === entry.id) continue;
    const d = computeSafeComp(entry, other).value;
    if (d < minD) minD = d;
  }
  return Number.isFinite(minD) ? minD : 1;
}

function satelliteDdScore(sb) {
  if (!sb || typeof sb !== 'object') return null;
  const cal = sb.blend_calmar_delta !== undefined && sb.blend_calmar_delta !== null ? Number(sb.blend_calmar_delta) : NaN;
  const dd = sb.blend_dd_delta !== undefined && sb.blend_dd_delta !== null ? Number(sb.blend_dd_delta) : NaN;
  const calScore = Number.isFinite(cal) && cal > 0 ? cal : null;
  const ddScore = Number.isFinite(dd) && dd >= 0.5 ? dd / 10 : null;
  if (calScore !== null && ddScore !== null) return Math.max(calScore, ddScore);
  return calScore !== null ? calScore : ddScore;
}

function satelliteBetterRisk(candSb, incSb) {
  if (!candSb || typeof candSb !== 'object') return false;
  const cCal = candSb.blend_calmar_delta !== undefined && candSb.blend_calmar_delta !== null ? Number(candSb.blend_calmar_delta) : NaN;
  const iCal = incSb && incSb.blend_calmar_delta !== undefined && incSb.blend_calmar_delta !== null ? Number(incSb.blend_calmar_delta) : NaN;
  const cDd = candSb.blend_dd_delta !== undefined && candSb.blend_dd_delta !== null ? Number(candSb.blend_dd_delta) : NaN;
  const iDd = incSb && incSb.blend_dd_delta !== undefined && incSb.blend_dd_delta !== null ? Number(incSb.blend_dd_delta) : NaN;
  if (Number.isFinite(cCal) && (!Number.isFinite(iCal) || cCal > iCal + 1e-12)) return true;
  if (Number.isFinite(cDd) && (!Number.isFinite(iDd) || cDd > iDd + 1e-12)) return true;
  return false;
}

function placeArchiveEntry(state, entry, t, K) {
  const A = state.qd_archive || [];
  if (A.length === 0) {
    state.qd_archive = [entry];
    return { admitted: true, action: 'inserted_first', entry };
  }

  const champ = getArchiveChampion(A);
  const hotCount = A.filter((e) => e.lane === 'hot_greenfield').length;
  const isSoleHot = (e) => e.lane === 'hot_greenfield' && hotCount === 1;
  const isProtected = (e) => (e.id === champ.id) || (isSoleHot(e) && entry.lane !== 'hot_greenfield');
  const getEvictable = () => A.filter((e) => !isProtected(e));

  const nicheCounts = new Map();
  for (const e of A) nicheCounts.set(e.primary_niche, (nicheCounts.get(e.primary_niche) || 0) + 1);

  const pickVictim = () => {
    const evictable = getEvictable();
    if (evictable.length === 0) return null;
    const dupes = evictable.filter((e) => (nicheCounts.get(e.primary_niche) || 0) > 1);
    const pool = dupes.length > 0 ? dupes : evictable;
    pool.sort((x, y) => {
      const cx = crowdingDistance(x, A);
      const cy = crowdingDistance(y, A);
      if (Math.abs(cx - cy) > 1e-9) return cx - cy;
      return x.signed_gain - y.signed_gain;
    });
    return pool[0];
  };

  const insertOrEvict = (actionLabel) => {
    if (A.length < K) {
      A.push(entry);
      state.qd_archive = A;
      return { admitted: true, action: actionLabel, entry };
    }
    const victim = pickVictim();
    if (!victim) return { admitted: false, reason: 'all_slots_protected' };
    const idx = A.findIndex((e) => e.id === victim.id);
    const evictedEntry = A[idx];
    A[idx] = entry;
    state.qd_archive = A;
    return { admitted: true, action: `${actionLabel}_evicted`, evicted_id: victim.id, evicted_entry: evictedEntry, entry };
  };

  const same = A.filter((e) => e.primary_niche === entry.primary_niche);

  // Case A: Same Niche non-empty
  if (same.length > 0) {
    const nonProt = same.filter((e) => !isProtected(e));
    if (nonProt.length > 0) {
      // Compare against weakest non-protected specialist in same niche
      nonProt.sort((x, y) => (x.primary_niche_gain - y.primary_niche_gain) || (x.signed_gain - y.signed_gain));
      const eNp = nonProt[0];
      const strictlyBetterNiche =
        entry.primary_niche_gain > eNp.primary_niche_gain + 1e-12 ||
        (Math.abs(entry.primary_niche_gain - eNp.primary_niche_gain) <= 1e-12 &&
          (entry.signed_gain > eNp.signed_gain + 1e-12 ||
            (Math.abs(entry.signed_gain - eNp.signed_gain) <= 1e-12 && entry.base_slice_delta > eNp.base_slice_delta + 1e-12)));
      if (strictlyBetterNiche) {
        const idx = A.findIndex((e) => e.id === eNp.id);
        const evictedEntry = A[idx];
        A[idx] = entry;
        state.qd_archive = A;
        return { admitted: true, action: 'replaced_same_niche', evicted_id: eNp.id, evicted_entry: evictedEntry, entry };
      }
      // S1: Prevent Case-A rejection of a new overall champion
      if (entry.signed_gain > champ.signed_gain + 1e-12) {
        return insertOrEvict('admitted_new_champion_alongside_specialist');
      }
      return { admitted: false, reason: 'dominated_in_same_niche', incumbent_id: eNp.id };
    }

    // Same niche holds ONLY protected elite(s)
    const eP = same[0];
    const dominatesEp =
      entry.signed_gain >= eP.signed_gain - 1e-12 &&
      entry.primary_niche_gain >= eP.primary_niche_gain - 1e-12 &&
      (entry.signed_gain > eP.signed_gain + 1e-12 || entry.primary_niche_gain > eP.primary_niche_gain + 1e-12) &&
      (!isSoleHot(eP) || entry.lane === 'hot_greenfield');
    if (dominatesEp) {
      const idx = A.findIndex((e) => e.id === eP.id);
      const evictedEntry = A[idx];
      A[idx] = entry;
      state.qd_archive = A;
      return { admitted: true, action: 'replaced_dominated_protected', evicted_id: eP.id, evicted_entry: evictedEntry, entry };
    }
    const compWithEp = computeSafeComp(entry, eP);
    if (
      entry.signed_gain > champ.signed_gain + 1e-12 ||
      (entry.primary_niche_gain > eP.primary_niche_gain + 1e-12 && compWithEp.value >= t.stone_tau_comp)
    ) {
      return insertOrEvict('admitted_alongside_protected');
    }
    return { admitted: false, reason: 'protected_same_niche_held', incumbent_id: eP.id, comp: compWithEp.value };
  }

  // Case B: Distinct Uncovered Niche, |A| < K -> Insert directly (zero cross-niche eviction)
  if (A.length < K) {
    A.push(entry);
    state.qd_archive = A;
    return { admitted: true, action: 'inserted_uncovered_niche', entry };
  }

  // Case C: Distinct Uncovered Niche, |A| == K
  const evictable = getEvictable();
  for (const e of evictable) {
    const c = computeSafeComp(entry, e);
    if (c.value < t.stone_tau_comp) {
      const candGainOnENiche = Number(entry.slice_gains?.[e.primary_niche] ?? -Infinity);
      const eGainOnENiche = Number(e.slice_gains?.[e.primary_niche] ?? e.primary_niche_gain);
      const paretoDom =
        entry.signed_gain >= e.signed_gain - 1e-12 &&
        candGainOnENiche >= eGainOnENiche - 1e-12 &&
        (entry.signed_gain > e.signed_gain + 1e-12 || candGainOnENiche > eGainOnENiche + 1e-12);
      if (paretoDom) {
        const idx = A.findIndex((x) => x.id === e.id);
        const evictedEntry = A[idx];
        A[idx] = entry;
        state.qd_archive = A;
        return { admitted: true, action: 'replaced_dominated_cross_niche_dup', evicted_id: e.id, evicted_entry: evictedEntry, entry };
      }
    }
  }

  const victim = pickVictim();
  if (!victim) return { admitted: false, reason: 'all_slots_protected' };
  const victimDup = (nicheCounts.get(victim.primary_niche) || 0) > 1;
  const candCrowd = crowdingDistance(entry, A.filter((e) => e.id !== victim.id));
  const vicCrowd = crowdingDistance(victim, A);
  if (
    victimDup ||
    entry.signed_gain > champ.signed_gain + 1e-12 ||
    entry.signed_gain > victim.signed_gain + 1e-12 ||
    candCrowd > vicCrowd + 1e-9
  ) {
    const idx = A.findIndex((x) => x.id === victim.id);
    const evictedEntry = A[idx];
    A[idx] = entry;
    state.qd_archive = A;
    return { admitted: true, action: 'evicted_victim_for_uncovered_niche', evicted_id: victim.id, evicted_entry: evictedEntry, entry };
  }
  return { admitted: false, reason: 'archive_full_no_upgrade', victim_id: victim.id };
}

// BLOCK-E + S1: Champion-Monotonic Micro-Niche Archive (exact 3-case placement + dual Shape C satellite niches)
function updateQdArchive(state, cand) {
  const t = state.thresholds;
  const mpes = state.mpes;
  const K = state.archive_cap;
  const manifoldKeys = (state.failure_manifold || []).map((s) => s.key || s.id).filter(Boolean);

  if (cand.guard_passed !== true) {
    return { admitted: false, reason: 'guard_failed' };
  }
  const maxDrop = t.stone_max_drop_mult * mpes;
  if (cand.signed_gain < -maxDrop - 1e-12 && cand.satellite_eligible !== true) {
    return { admitted: false, reason: 'exceeds_max_drop', signed_gain: cand.signed_gain, max_drop: round4Plain(maxDrop) };
  }

  const isShapeCSatellite = Boolean(
    cand.satellite_eligible === true &&
    cand.guard_passed === true &&
    cand.satellite_blend &&
    Number.isFinite(Number(cand.satellite_blend.blend_sharpe_delta))
  );
  let bestSlice = null;
  let bestSliceGain = -Infinity;
  let usedSatelliteNiche = false;
  if (isShapeCSatellite) {
    bestSlice = '__satellite_omega__';
    bestSliceGain = Number(cand.satellite_blend.blend_sharpe_delta);
    usedSatelliteNiche = true;
  } else {
    const candidateSlices = manifoldKeys.length > 0
      ? manifoldKeys
      : Object.keys(cand.slice_gains || {});
    const minNicheGain = t.stone_niche_gain_mult * mpes;
    for (const sk of candidateSlices) {
      const g = cand.slice_gains?.[sk];
      if (typeof g === 'number' && Number.isFinite(g) && g > bestSliceGain) {
        bestSliceGain = g;
        bestSlice = sk;
      }
    }
    if (!bestSlice || bestSliceGain < minNicheGain - 1e-12) {
      return { admitted: false, reason: 'no_niche_breakthrough', best_slice: bestSlice, best_slice_gain: Number.isFinite(bestSliceGain) ? round4Plain(bestSliceGain) : null };
    }
  }

  const entry = {
    id: cand.id,
    axis: cand.axis,
    lane: cand.lane,
    primary_niche: bestSlice,
    primary_niche_gain: round4Plain(bestSliceGain),
    signed_gain: round4Plain(cand.signed_gain),
    base_slice_delta: cand.base_slice_delta !== null && cand.base_slice_delta !== undefined ? round4Plain(cand.base_slice_delta) : 0,
    target_slices: cand.target_slices || [],
    slice_gains: cand.slice_gains || {},
    behavior_sig: cand.behavior_sig || null,
    satellite_blend: cand.satellite_blend || null,
    rationale: String(cand.rationale || '').slice(0, 240),
    parent_id: cand.parent_id || null,
    receipt_slug: cand.receipt_slug,
    admitted_at: new Date().toISOString(),
  };

  const res = placeArchiveEntry(state, entry, t, K);
  const evictedEntry = res.evicted_entry || null;
  if (Object.prototype.hasOwnProperty.call(res, 'evicted_entry')) {
    delete res.evicted_entry;
  }

  if (usedSatelliteNiche) {
    if (res.admitted && evictedEntry && evictedEntry.primary_niche === '__satellite_omega__' && evictedEntry.satellite_blend) {
      const evDdScore = satelliteDdScore(evictedEntry.satellite_blend);
      if (evDdScore !== null && satelliteBetterRisk(evictedEntry.satellite_blend, cand.satellite_blend)) {
        const ddRes = placeArchiveEntry(state, {
          ...evictedEntry,
          primary_niche: '__satellite_omega_dd__',
          primary_niche_gain: round4Plain(evDdScore),
        }, t, K);
        if (ddRes.admitted) {
          res.cascaded_to_dd_niche = { id: evictedEntry.id, niche: '__satellite_omega_dd__', gain: round4Plain(evDdScore), action: ddRes.action };
        }
      }
    } else if (!res.admitted && (res.reason === 'dominated_in_same_niche' || res.reason === 'protected_same_niche_held')) {
      const inc = (state.qd_archive || []).find((e) => e.primary_niche === '__satellite_omega__');
      const candDdScore = satelliteDdScore(cand.satellite_blend);
      if (candDdScore !== null && (!inc || satelliteBetterRisk(cand.satellite_blend, inc.satellite_blend))) {
        const ddRes = placeArchiveEntry(state, {
          ...entry,
          primary_niche: '__satellite_omega_dd__',
          primary_niche_gain: round4Plain(candDdScore),
        }, t, K);
        if (Object.prototype.hasOwnProperty.call(ddRes, 'evicted_entry')) delete ddRes.evicted_entry;
        return ddRes;
      }
    }
  }
  return res;
}

function computeVectorSurprise(proposal, obsGain, sliceGains, seEff, mpes, thresholds) {
  const c = Math.min(1.0, Math.max(0.1, Number(proposal.prior_conf ?? 0.5)));
  const sigmaEff = Math.max(Number(seEff || 0), Number(mpes || 0), 1e-4);
  const deadzone = thresholds.surprise_deadzone * sigmaEff;
  const zFn = (o, p) => {
    const diff = Math.max(0, Math.abs(o - p) - deadzone);
    return diff / Math.max(sigmaEff, Math.abs(p));
  };
  const revFn = (o, p) => (o * p < 0) && (Math.abs(o) > sigmaEff);

  const pGain = Number(proposal.pred_gain ?? 0);
  let zStar = zFn(obsGain, pGain);
  let reversed = revFn(obsGain, pGain);
  let maxSliceKey = '__aggregate__';

  const predSlices = proposal.pred_slices && typeof proposal.pred_slices === 'object' ? proposal.pred_slices : {};
  for (const [sk, pValRaw] of Object.entries(predSlices)) {
    const pVal = Number(pValRaw);
    const oVal = sliceGains?.[sk];
    if (!Number.isFinite(pVal) || typeof oVal !== 'number' || !Number.isFinite(oVal)) continue;
    const zs = zFn(oVal, pVal);
    if (zs > zStar) {
      zStar = zs;
      maxSliceKey = sk;
    }
    if (revFn(oVal, pVal)) reversed = true;
  }

  const r = reversed ? 1 : 0;
  const S = round4Plain(c * Math.min(thresholds.surprise_z_cap, zStar) + thresholds.surprise_r_bonus * r);
  return {
    surprise_score: S,
    z_star: round4Plain(zStar),
    max_driver: maxSliceKey,
    sign_reversed: reversed,
    sigma_eff: round4Plain(sigmaEff),
    prior_conf: c,
  };
}

function autoSelectDepth(repoRoot, runDirAbs, flags) {
  const reasons = [];
  if (flags['from-rsi-dir']) {
    reasons.push('red_queen_from_rsi_dir');
  }
  const learningsPath = path.join(repoRoot, 'autoresearch', 'LEARNINGS.md');
  try {
    if (fs.existsSync(learningsPath)) {
      const st = fs.lstatSync(learningsPath);
      if (st.isFile() && !st.isSymbolicLink() && st.size <= 2 * 1024 * 1024) {
        const text = fs.readFileSync(learningsPath, 'utf8');
        const deadEnds = (text.match(/\[DEAD_END\]/g) || []).length;
        if (deadEnds >= 3) reasons.push('prior_dead_ends>=3');
      }
    }
  } catch {
    // ignore unreadable learnings
  }
  try {
    const simDir = path.join(repoRoot, 'autoresearch', 'sim');
    const arDir = path.join(repoRoot, 'autoresearch');
    const hasSim = fs.existsSync(simDir) && fs.readdirSync(simDir).some((f) => f.endsWith('.json'));
    const curName = path.basename(runDirAbs);
    const hasPriorRuns = fs.existsSync(arDir) && fs.readdirSync(arDir, { withFileTypes: true }).some(
      (d) => d.isDirectory() && d.name !== curName && (d.name.startsWith('rsi-') || d.name.startsWith('discover-'))
    );
    if (hasSim && hasPriorRuns) reasons.push('mature_sim_and_prior_runs');
  } catch {
    // ignore unreadable autoresearch dir
  }
  if (reasons.length > 0) {
    return { depth: 'deep', reasons };
  }
  return { depth: 'standard', reasons: ['default_multi_wave_discovery'] };
}

function autoSelectDomain(repoRoot, holdoutPatterns = []) {
  const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'autoresearch', '.autoresearch-worktrees']);
  const relPaths = [];
  const walk = (dir, depth) => {
    if (depth > 3 || relPaths.length >= 250) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (relPaths.length >= 250) break;
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = toPosix(path.relative(repoRoot, full));
      if (!rel || rel.startsWith('..')) continue;
      relPaths.push(rel);
      if (ent.isDirectory() && !ent.isSymbolicLink() && depth < 3) {
        walk(full, depth + 1);
      }
    }
  };
  walk(repoRoot, 1);

  const metaSnippets = [];
  const SAFE_META = ['README.md', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod'];
  for (const rel of SAFE_META) {
    if (isProtectedEvalPath(rel, matchesHoldout)) continue;
    if (holdoutPatterns.length > 0 && matchesHoldout(rel, holdoutPatterns)) continue;
    const fp = path.join(repoRoot, rel);
    try {
      if (!fs.existsSync(fp)) continue;
      const lst = fs.lstatSync(fp);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 16 * 1024) continue;
      metaSnippets.push(fs.readFileSync(fp, 'utf8'));
    } catch {
      // ignore unreadable metadata
    }
  }

  const corpus = `${relPaths.join(' ')}\n${metaSnippets.join('\n')}`.toLowerCase();
  const specs = [
    {
      domain: 'quant',
      re: /(?<![a-z0-9])(?:backtest|sharpe|calmar|sortino|alpha|factor|portfolio|ohlcv|kline|quant|rqalpha|vnpy|qlib|zipline|akshare|tushare|trading|strategy)(?![a-z0-9])|量化|回测|夏普|因子|策略|持仓/g,
    },
    {
      domain: 'cv',
      re: /(?<![a-z0-9])(?:yolo|ultralytics|opencv|cv2|coco|bbox|miou|detect|detector|segment|segmentation|maskrcnn|mmdet)(?![a-z0-9])|目标检测|分割|图像/g,
    },
    {
      domain: 'ml',
      re: /(?<![a-z0-9])(?:pytorch|torch|transformers|sklearn|xgboost|lightgbm|embedding|rag|retrieval|finetune|lora|llm)(?![a-z0-9])/g,
    },
    {
      domain: 'systems',
      re: /(?<![a-z0-9])(?:benchmark|latency|p95|p99|throughput|profiler|flamegraph|kernel|lockfree|cargo\.toml|go\.mod)(?![a-z0-9])/g,
    },
  ];

  let bestDomain = 'general';
  let bestSignals = [];
  for (const spec of specs) {
    const matched = Array.from(new Set(corpus.match(spec.re) || []));
    if (matched.length > bestSignals.length) {
      bestDomain = spec.domain;
      bestSignals = matched;
    }
  }
  return { domain: bestDomain, signals: bestSignals.slice(0, 6) };
}

function autoSelectMpes(domain, metric) {
  const m = String(metric || '').toLowerCase();
  if (/sharpe|sortino|calmar|information_ratio|\bir\b/.test(m)) return 0.10;
  const isPct = /(?:^|[_-])(?:pct|percent|percentage|pp)(?:$|[_-])|%/.test(m);
  const isBps = /(?:^|[_-])(?:bps?|basis_points?)(?:$|[_-])/.test(m);
  if (/f1|acc|accuracy|auc|map|iou|miou|recall|precision|hit_rate|win_rate|return|cagr|alpha|drawdown|max_dd|\bdd\b/.test(m)) {
    if (isBps) return 10;
    if (isPct) return 2.0;
    return 0.02;
  }
  if (/latency|ms|p95|p99|time|duration/.test(m)) return 5;
  if (/loss|rmse|mae|mse|error/.test(m)) return isPct ? 2.0 : 0.02;
  if (isBps) return 10;
  if (isPct) return 2.0;
  if (domain === 'quant') return 0.10;
  if (domain === 'systems') return 5;
  return 0.02;
}

function reconcileMpesWithBaseline(state, repoRoot, runDirAbs, metricVal) {
  const m = String(state.metric || '').toLowerCase();
  const isScaleSensitive =
    /f1|acc|accuracy|auc|map|iou|miou|recall|precision|hit_rate|win_rate|return|cagr|alpha|drawdown|max_dd|\bdd\b|loss|rmse|mae|mse|error/.test(m) &&
    !/sharpe|sortino|calmar|information_ratio|\bir\b|latency|ms|p95|p99|time|duration/.test(m);
  if (!isScaleSensitive) {
    return { recalibrated: null, warning: null, hint: null };
  }
  if (!Number.isFinite(metricVal) || Math.abs(metricVal) < 5) {
    return { recalibrated: null, warning: null, hint: null };
  }
  if (!Number.isFinite(state.mpes) || state.mpes <= 0 || state.mpes > 0.05) {
    return { recalibrated: null, warning: null, hint: null };
  }
  if (state.auto_config?.mpes_source === 'auto') {
    const prevMpes = state.mpes;
    const nextMpes = round4Plain(prevMpes * 100);
    state.mpes = nextMpes;
    state.auto_config = state.auto_config || {};
    state.auto_config.mpes_recalibrated = {
      from: prevMpes,
      to: nextMpes,
      reason: 'baseline_pct_scale_detected',
      baseline_metric: metricVal,
    };
    if (!state.contract_delegated_to_rsi) {
      const amendRes = amendContract(repoRoot, runDirAbs, {
        minPracticalEffect: nextMpes,
        reason: 'auto-recalibrate decimal mpes to percentage-point baseline scale',
      });
      if (amendRes.exitCode === 0 && amendRes.payload?.contract?.contract_sha256) {
        state.contract_sha256 = amendRes.payload.contract.contract_sha256;
      }
    }
    return { recalibrated: state.auto_config.mpes_recalibrated, warning: null, hint: null };
  }
  return {
    recalibrated: null,
    warning: 'MPES_SCALE_SUSPECT',
    hint: `baseline metric=${metricVal} appears percentage-scaled while explicit mpes=${state.mpes} appears decimal-scaled`,
  };
}

function cmdInit(flags) {
  const pretty = Boolean(flags.pretty);
  const repoRoot = resolveRepoRoot(process.cwd());
  if (!flags['run-dir']) fail('missing_run_dir', '--run-dir is required', 2, {}, pretty);
  const rd = resolveRunDirInsideAutoresearch(repoRoot, flags['run-dir']);
  if (!rd.ok) fail('invalid_run_dir', rd.error, 2, {}, pretty);
  const runDirAbs = rd.absReal;

  let holdoutPatterns = splitCsvOrList(flags['holdout-pattern']);

  const mode = String(flags.mode || 'search').trim().toLowerCase();
  if (!VALID_MODES.has(mode)) {
    fail('invalid_mode', `--mode must be search|audit (got ${mode})`, 2, {}, pretty);
  }
  const isAudit = mode === 'audit';

  const rawMetric = String(flags.metric || '').trim();
  const metric = rawMetric || (isAudit ? 'audit_readiness' : '');
  if (!metric) fail('missing_metric', '--metric is required', 2, {}, pretty);

  const rawDirection = String(flags.direction || '').trim().toLowerCase();
  const direction = rawDirection || (isAudit ? 'higher_is_better' : '');
  if (!VALID_DIRECTIONS.has(direction)) {
    fail('invalid_direction', '--direction must be higher_is_better|lower_is_better', 2, {}, pretty);
  }

  let domain;
  let domainSource;
  let domainSignals = [];
  if (!flags.domain || String(flags.domain).trim().toLowerCase() === 'auto') {
    const picked = autoSelectDomain(repoRoot, holdoutPatterns);
    domain = picked.domain;
    domainSignals = picked.signals;
    domainSource = 'auto';
  } else {
    domain = String(flags.domain).trim();
    domainSource = 'explicit';
  }

  let depth;
  let depthSource;
  let depthReasons = [];
  if (!flags.depth || String(flags.depth).trim().toLowerCase() === 'auto') {
    if (isAudit) {
      depth = 'shallow';
      depthSource = 'audit_default';
      depthReasons = ['audit_mode'];
    } else {
      const picked = autoSelectDepth(repoRoot, runDirAbs, flags);
      depth = picked.depth;
      depthReasons = picked.reasons;
      depthSource = 'auto';
    }
  } else {
    depth = String(flags.depth).trim().toLowerCase();
    if (!VALID_DEPTHS.has(depth)) fail('invalid_depth', `--depth must be auto|shallow|standard|deep (got ${depth})`, 2, {}, pretty);
    depthSource = 'explicit';
  }

  let mpes;
  let mpesSource;
  if (flags.mpes === undefined || String(flags.mpes).trim().toLowerCase() === 'auto') {
    if (isAudit) {
      mpes = null;
      mpesSource = 'audit_none';
    } else {
      mpes = autoSelectMpes(domain, metric);
      mpesSource = 'auto';
    }
  } else {
    mpes = Number(flags.mpes);
    if (!Number.isFinite(mpes) || mpes <= 0) {
      fail('invalid_mpes', '--mpes must be auto or a positive finite number', 2, {}, pretty);
    }
    mpesSource = 'explicit';
  }

  const autoConfig = {
    domain_source: domainSource,
    domain_signals: domainSignals,
    depth_source: depthSource,
    depth_reasons: depthReasons,
    mpes_source: mpesSource,
  };

  const explicitTools = splitCsvOrList(flags['allow-external-tool']);
  const policyTools = readExternalCapsPolicyTools(repoRoot);
  const mergedExternalTools = Array.from(new Set([...policyTools, ...explicitTools]));

  let cfgOverrides = {};
  if (flags.config) {
    try {
      const parsedCfg = readSafeJsonFile(flags.config, repoRoot, holdoutPatterns, true);
      if (!parsedCfg || typeof parsedCfg !== 'object' || Array.isArray(parsedCfg)) {
        fail('invalid_config', '--config must resolve to a JSON object', 2, {}, pretty);
      }
      cfgOverrides = parsedCfg;
    } catch (err) {
      fail(err.code || 'invalid_config', err.message, err.exitCode || 2, {}, pretty);
    }
  }

  const preset = isAudit
    ? { max_waves: 1, probes_total: 0, micro_cap: 0, full_cap: 0, archive_cap: 0, anomaly_cap: 0 }
    : { ...DEPTH_PRESETS[depth] };
  for (const k of Object.keys(preset)) {
    if (cfgOverrides[k] !== undefined && Number.isFinite(Number(cfgOverrides[k]))) {
      preset[k] = Number(cfgOverrides[k]);
    }
  }
  const thresholds = { ...DEFAULT_THRESHOLDS };
  for (const [k, v] of Object.entries(cfgOverrides)) {
    if (Object.prototype.hasOwnProperty.call(thresholds, k)) {
      thresholds[k] = v;
    }
  }

  // Optional --from-rsi-dir safe metadata import (Red Queen auto-pivot)
  let importedMustNotRegress = [];
  let contractDelegatedToRsi = null;
  let fromRsiDirRel = null;
  if (flags['from-rsi-dir']) {
    const repoRootReal = realpathSafe(repoRoot);
    const rsiAbs = path.isAbsolute(flags['from-rsi-dir'])
      ? path.resolve(flags['from-rsi-dir'])
      : path.resolve(repoRoot, flags['from-rsi-dir']);
    if (!fs.existsSync(rsiAbs) || !fs.statSync(rsiAbs).isDirectory()) {
      fail('from_rsi_dir_not_found', `RSI directory not found: ${flags['from-rsi-dir']}`, 2, {}, pretty);
    }
    const rsiReal = realpathSafe(rsiAbs);
    if (!isInsideRepo(rsiReal, repoRootReal)) {
      fail('outside_repo_denied', `--from-rsi-dir outside repository root`, 3, {}, pretty);
    }
    fromRsiDirRel = toPosix(path.relative(repoRootReal, rsiReal));
    const manifestPath = path.join(rsiReal, 'rsi-manifest.json');
    if (fs.existsSync(manifestPath)) {
      try {
        const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (Array.isArray(m?.holdout_patterns)) {
          holdoutPatterns = Array.from(new Set([...holdoutPatterns, ...m.holdout_patterns]));
        }
        const rsiOpen = String(m?.status || '').toLowerCase() !== 'closed' && !m?.closed_at;
        if (rsiOpen) contractDelegatedToRsi = fromRsiDirRel;
      } catch {
        // fail-soft metadata read
      }
    }
    const simPath = path.join(rsiReal, 'sim-memory.json');
    if (fs.existsSync(simPath)) {
      try {
        const sim = JSON.parse(fs.readFileSync(simPath, 'utf8'));
        const probs = Array.isArray(sim?.problems) ? sim.problems : [];
        for (const p of probs) {
          if (String(p?.status || '').toLowerCase() === 'solved' || String(p?.status || '').toLowerCase() === 'mastered') {
            if (p.slice) importedMustNotRegress.push(String(p.slice));
            else if (p.bucket) importedMustNotRegress.push(String(p.bucket));
          }
        }
      } catch {
        // ignore
      }
    }
    const stonesPath = path.join(rsiReal, 'stepping-stones.json');
    if (fs.existsSync(stonesPath)) {
      try {
        const st = JSON.parse(fs.readFileSync(stonesPath, 'utf8'));
        for (const s of st?.stones || []) {
          if (s?.orthogonal_metric_name) importedMustNotRegress.push(String(s.orthogonal_metric_name));
        }
      } catch {
        // ignore
      }
    }
    importedMustNotRegress = Array.from(new Set(importedMustNotRegress));
  }

  // Verify dev vs confirm split disjointness when both passed
  let confirmSplitVerified = false;
  let splitMeta = {};
  if (flags['dev-split'] && flags['confirm-split']) {
    try {
      const devText = readSafeFileText(flags['dev-split'], repoRoot, holdoutPatterns, 20 * 1024 * 1024);
      const confText = readSafeFileText(flags['confirm-split'], repoRoot, holdoutPatterns, 20 * 1024 * 1024);
      const devSha = sha256Buffer(devText);
      const confSha = sha256Buffer(confText);
      if (devSha === confSha) {
        fail('confirm_split_identical_file', '--dev-split and --confirm-split have identical content_sha256', 3, {}, pretty);
      }
      const devHashes = parseSplitItemHashes(devText, flags['dev-split']);
      const confHashes = parseSplitItemHashes(confText, flags['confirm-split']);
      let overlap = 0;
      for (const h of devHashes) {
        if (confHashes.has(h)) overlap += 1;
      }
      if (overlap > 0) {
        fail(
          'confirm_split_overlap_detected',
          `--dev-split and --confirm-split share ${overlap} overlapping item hash(es)`,
          3,
          { overlap_count: overlap },
          pretty
        );
      }
      confirmSplitVerified = true;
      splitMeta = {
        dev_split: toPosix(flags['dev-split']),
        confirm_split: toPosix(flags['confirm-split']),
        dev_sha256: devSha,
        confirm_sha256: confSha,
        dev_items: devHashes.size,
        confirm_items: confHashes.size,
      };
    } catch (err) {
      fail(err.code || 'split_verification_failed', err.message, err.exitCode || 3, {}, pretty);
    }
  } else {
    if (flags['dev-split']) splitMeta.dev_split = toPosix(flags['dev-split']);
    if (flags['confirm-split']) splitMeta.confirm_split = toPosix(flags['confirm-split']);
  }
  if (flags['holdout-split']) splitMeta.holdout_split = toPosix(flags['holdout-split']);

  fs.mkdirSync(runDirAbs, { recursive: true });

  // Arm session-scoped outcome-contract.json (unless delegated to an active RSI parent)
  let contractInfo = null;
  if (!contractDelegatedToRsi) {
    const cRes = initContract(
      repoRoot,
      runDirAbs,
      {
        metric,
        direction,
        holdoutPatterns,
        devSplit: flags['dev-split'] || null,
        confirmSplit: flags['confirm-split'] || null,
        holdoutSplit: flags['holdout-split'] || null,
        minPracticalEffect: mpes,
        allowedExternalTools: mergedExternalTools,
      },
      { parseSplitItemHashes }
    );
    if (cRes.exitCode !== 0) {
      emit(cRes.payload, pretty, cRes.exitCode);
    }
    contractInfo = {
      contract_path: toPosix(path.relative(repoRoot, cRes.payload.contract_path)),
      contract_sha256: cRes.payload.contract.contract_sha256,
      split_mode: cRes.payload.contract.split_mode,
    };
  }

  let headSha = null;
  try {
    const r = runShellCmd('git rev-parse HEAD', repoRoot, 5);
    if (r.status === 0 && r.stdout.trim()) headSha = r.stdout.trim();
  } catch {
    // non-git or empty repo
  }

  let preDirtyTracked = [];
  try {
    const st = runShellCmd('git status --porcelain', repoRoot, 5);
    if (st.status === 0 && typeof st.stdout === 'string') {
      const seen = new Set();
      for (const rawLine of st.stdout.split('\n')) {
        const line = rawLine.replace(/\r$/, '');
        if (!line) continue;
        const code = line.slice(0, 2);
        if (code === '??') continue;
        const filePart = line.slice(3).trim();
        let norm = filePart.includes(' -> ') ? filePart.split(' -> ').pop().trim() : filePart;
        if (norm.startsWith('"') && norm.endsWith('"') && norm.length >= 2) {
          norm = norm.slice(1, -1);
        }
        if (!norm || norm === 'autoresearch' || norm.startsWith('autoresearch/')) continue;
        seen.add(norm);
      }
      preDirtyTracked = Array.from(seen).sort();
    }
  } catch {
    // non-git or unavailable
  }

  const res = withFileLock(stateLockPathForRun(runDirAbs), () => {
    if (fs.existsSync(statePathForRun(runDirAbs))) {
      return { exitCode: 3, payload: { ok: false, reason: 'already_initialized', error: 'discovery-state.json already exists' } };
    }
    const nowIso = new Date().toISOString();
    const state = {
      schema_version: '2.0',
      mode,
      status: 'active',
      closed_at: null,
      close_reason: null,
      scope_exhausted: false,
      run_dir: rd.rel,
      repo_root: repoRoot,
      domain,
      depth,
      metric,
      direction,
      mpes,
      auto_config: autoConfig,
      baseline_sha: headSha,
      pre_run_dirty_tracked_count: preDirtyTracked.length,
      pre_run_dirty_tracked_truncated: preDirtyTracked.length > 2000,
      pre_run_dirty_tracked: preDirtyTracked.slice(0, 2000),
      holdout_patterns: holdoutPatterns,
      split_meta: splitMeta,
      confirm_split_verified: confirmSplitVerified,
      contract_delegated_to_rsi: contractDelegatedToRsi,
      contract_sha256: contractInfo ? contractInfo.contract_sha256 : null,
      from_rsi_dir: fromRsiDirRel,
      max_waves: preset.max_waves,
      current_wave: 1,
      probes_completed: 0,
      probes_total: preset.probes_total,
      micro_cap: preset.micro_cap,
      full_cap: preset.full_cap,
      micro_used: 0,
      full_used: 0,
      confirm_baseline_used: 0,
      confirm_used: 0,
      var_used: 0,
      anomalies_used: 0,
      archive_cap: preset.archive_cap,
      anomaly_cap: preset.anomaly_cap,
      thresholds,
      // 8 legacy keys preserved verbatim for backward compatibility (discover.md:25)
      oracle_audit: null,
      verified_facts: [],
      open_hypotheses: [],
      falsified_dead_ends: [],
      frontier_axes: [],
      oracle_headroom: null,
      dumb_baseline: null,
      shell_break_candidates: [],
      // Additive OE/QD state
      baseline: null,
      confirm_baseline: null,
      failure_manifold: [],
      must_not_regress_slices: importedMustNotRegress,
      probe_to_prod_gaps: [],
      proposals: [],
      inflight_probes: [],
      qd_archive: [],
      anomalies: [],
      meta_scratchpad: [],
      audit_checks: [],
      last_handoff_check: null,
      integrity_warnings: [],
      budget_regime: 'BALANCED',
      wave_telemetry: [],
      created_at: nowIso,
      updated_at: nowIso,
    };
    persistState(runDirAbs, state);
    return {
      exitCode: 0,
      payload: {
        ok: true,
        state_path: statePathForRun(runDirAbs),
        run_dir: rd.rel,
        mode,
        domain,
        depth,
        direction,
        mpes,
        auto_config: autoConfig,
        probes_total: preset.probes_total,
        micro_cap: preset.micro_cap,
        full_cap: preset.full_cap,
        archive_cap: preset.archive_cap,
        anomaly_cap: preset.anomaly_cap,
        confirm_split_verified: confirmSplitVerified,
        contract: contractInfo,
        contract_delegated_to_rsi: contractDelegatedToRsi,
        must_not_regress_slices: importedMustNotRegress,
        ...(mergedExternalTools.length === 0 ? { external_tools_empty_on_strict_host: true } : {}),
      },
    };
  }, { label: 'discover-state' });

  emit(res.payload, pretty, res.exitCode);
}

function cmdRecordState(flags) {
  const pretty = Boolean(flags.pretty);
  const repoRoot = resolveRepoRoot(process.cwd());
  if (!flags['run-dir']) fail('missing_run_dir', '--run-dir is required', 2, {}, pretty);
  const rd = resolveRunDirInsideAutoresearch(repoRoot, flags['run-dir']);
  if (!rd.ok) fail('invalid_run_dir', rd.error, 2, {}, pretty);
  const runDirAbs = rd.absReal;

  const res = withFileLock(stateLockPathForRun(runDirAbs), () => {
    const state = loadVerifiedState(runDirAbs);
    if (String(state.status).toLowerCase() === 'closed' || state.closed_at) {
      return { exitCode: 3, payload: { ok: false, reason: 'run_already_closed', error: 'Cannot record state on a closed discovery run' } };
    }
    const hp = state.holdout_patterns || [];
    const updatedFields = [];
    let anchorMpesCheck = { recalibrated: null, warning: null, hint: null };

    if (flags['baseline-anchor']) {
      if (state.baseline) {
        return { exitCode: 3, payload: { ok: false, reason: 'baseline_already_locked', error: 'state.baseline is already locked' } };
      }
      const b = readSafeJsonFile(flags['baseline-anchor'], repoRoot, hp, false);
      if (!b || typeof b !== 'object' || Array.isArray(b) || !Number.isFinite(Number(b.metric))) {
        return { exitCode: 2, payload: { ok: false, reason: 'invalid_baseline_anchor', error: '--baseline-anchor must have finite numeric metric' } };
      }
      state.baseline = {
        metric: Number(b.metric),
        base_slice_metric: b.base_slice_metric !== undefined && b.base_slice_metric !== null ? Number(b.base_slice_metric) : null,
        slice_metrics: b.slice_metrics && typeof b.slice_metrics === 'object' && !Array.isArray(b.slice_metrics) ? b.slice_metrics : {},
        denominator: b.denominator || null,
        behavior_sig: b.behavior_sig || null,
        item_scores_ref: null,
        item_ids_count: 0,
        cmd_sha256: null,
        locked_at: new Date().toISOString(),
        receipt_slug: null,
        source: 'manual_anchor',
      };
      anchorMpesCheck = reconcileMpesWithBaseline(state, repoRoot, runDirAbs, Number(b.metric));
      if (anchorMpesCheck.recalibrated) updatedFields.push('mpes');
      updatedFields.push('baseline');
    }

    if (flags['oracle-audit']) {
      state.oracle_audit = readSafeJsonFile(flags['oracle-audit'], repoRoot, hp, false);
      updatedFields.push('oracle_audit');
    }
    if (flags.fact) {
      const rawFact = String(flags.fact).trim();
      const f = (rawFact.startsWith('{') || rawFact.startsWith('[') || rawFact.startsWith('@'))
        ? readSafeJsonFile(flags.fact, repoRoot, hp, false)
        : rawFact;
      if (Array.isArray(f)) state.verified_facts.push(...f);
      else state.verified_facts.push(f);
      updatedFields.push('verified_facts');
    }
    if (flags.falsified) {
      const rawFalsified = String(flags.falsified).trim();
      const fe = (rawFalsified.startsWith('{') || rawFalsified.startsWith('[') || rawFalsified.startsWith('@'))
        ? readSafeJsonFile(flags.falsified, repoRoot, hp, false)
        : { summary: rawFalsified };
      if (!Array.isArray(state.falsified_dead_ends)) state.falsified_dead_ends = [];
      if (Array.isArray(fe)) state.falsified_dead_ends.push(...fe);
      else state.falsified_dead_ends.push(fe);
      updatedFields.push('falsified_dead_ends');
    }
    if (flags['oracle-headroom']) {
      state.oracle_headroom = readSafeJsonFile(flags['oracle-headroom'], repoRoot, hp, false);
      updatedFields.push('oracle_headroom');
    }
    if (flags['dumb-baseline']) {
      state.dumb_baseline = readSafeJsonFile(flags['dumb-baseline'], repoRoot, hp, false);
      updatedFields.push('dumb_baseline');
    }
    if (flags['shell-break']) {
      const rawSb = String(flags['shell-break']).trim();
      const sb = (rawSb.startsWith('{') || rawSb.startsWith('[') || rawSb.startsWith('@'))
        ? readSafeJsonFile(flags['shell-break'], repoRoot, hp, false)
        : rawSb;
      if (Array.isArray(sb)) state.shell_break_candidates.push(...sb);
      else state.shell_break_candidates.push(sb);
      updatedFields.push('shell_break_candidates');
    }
    if (flags['frontier-axis']) {
      const fa = readSafeJsonFile(flags['frontier-axis'], repoRoot, hp, false);
      if (Array.isArray(fa)) state.frontier_axes.push(...fa);
      else state.frontier_axes.push(fa);
      updatedFields.push('frontier_axes');
    }
    if (flags['probe-to-prod-gaps']) {
      const gaps = readSafeJsonFile(flags['probe-to-prod-gaps'], repoRoot, hp, true);
      if (!Array.isArray(gaps) || gaps.length === 0) {
        return { exitCode: 2, payload: { ok: false, reason: 'invalid_probe_to_prod_gaps', error: '--probe-to-prod-gaps must be a non-empty array' } };
      }
      state.probe_to_prod_gaps = gaps;
      updatedFields.push('probe_to_prod_gaps');
    }
    if (flags['must-not-regress']) {
      const rawMnr = String(flags['must-not-regress']).trim();
      let items;
      if (rawMnr.startsWith('[') || rawMnr.startsWith('{') || rawMnr.startsWith('@')) {
        const p = readSafeJsonFile(rawMnr, repoRoot, hp, false);
        items = Array.isArray(p) ? p.map(String) : [String(p)];
      } else {
        items = splitCsvOrList(rawMnr);
      }
      state.must_not_regress_slices = Array.from(new Set([...(state.must_not_regress_slices || []), ...items]));
      updatedFields.push('must_not_regress_slices');
    }
    if (flags['baseline-slices']) {
      if (!state.baseline) {
        return { exitCode: 3, payload: { ok: false, reason: 'baseline_not_locked', error: 'Lock state.baseline before recording --baseline-slices' } };
      }
      if (state.baseline.slice_metrics && Object.keys(state.baseline.slice_metrics).length > 0) {
        return { exitCode: 3, payload: { ok: false, reason: 'baseline_slices_already_locked', error: 'state.baseline.slice_metrics is already locked and non-empty' } };
      }
      const bs = readSafeJsonFile(flags['baseline-slices'], repoRoot, hp, false);
      if (!bs || typeof bs !== 'object' || Array.isArray(bs) || Object.keys(bs).length === 0) {
        return { exitCode: 2, payload: { ok: false, reason: 'invalid_baseline_slices', error: '--baseline-slices must be a non-empty JSON object of finite numbers' } };
      }
      const cleanSlices = {};
      for (const [k, v] of Object.entries(bs)) {
        const num = Number(v);
        if (!Number.isFinite(num)) {
          return { exitCode: 2, payload: { ok: false, reason: 'invalid_baseline_slices', error: `Slice "${k}" must have a finite numeric value` } };
        }
        cleanSlices[k] = num;
      }
      state.baseline.slice_metrics = cleanSlices;
      updatedFields.push('baseline.slice_metrics');
    }
    if (flags.slice) {
      const sliceHint = ' Expected e.g. {"key":"jan_sep_weak","support":16,"oracle_headroom":2.0}';
      const rawSlice = readSafeJsonFile(flags.slice, repoRoot, hp, false);
      const list = Array.isArray(rawSlice) ? rawSlice : [rawSlice];
      const t = state.thresholds;
      const nDev = Number(state.baseline?.denominator?.total || state.baseline?.item_ids_count || 0);
      const minSupport = nDev > 0
        ? Math.min(t.mc_min_support_cap, Math.max(t.mc_min_support_floor, Math.ceil(t.mc_min_support_frac * nDev)))
        : t.mc_min_support_floor;
      const baseSliceKeys = state.baseline?.slice_metrics ? Object.keys(state.baseline.slice_metrics) : [];

      for (const s of list) {
        if (!s || typeof s !== 'object') {
          return { exitCode: 2, payload: { ok: false, reason: 'invalid_slice', error: `Each slice must be an object.${sliceHint}` } };
        }
        const key = String(s.key || s.id || s.name || s.slice || '').trim();
        if (!key) return { exitCode: 2, payload: { ok: false, reason: 'missing_slice_key', error: `Slice requires key or id.${sliceHint}` } };
        if (baseSliceKeys.length > 0 && !Object.prototype.hasOwnProperty.call(state.baseline.slice_metrics, key)) {
          return {
            exitCode: 3,
            payload: {
              ok: false,
              reason: 'slice_not_in_baseline',
              error: `Slice "${key}" does not exist in locked state.baseline.slice_metrics`,
            },
          };
        }
        const support = Number(s.support ?? s.n ?? s.count ?? s.samples);
        const headroom = Number(s.oracle_headroom ?? s.headroom ?? s.gap ?? s.headroom_pp);
        if (!Number.isFinite(support) || support < minSupport) {
          return {
            exitCode: 3,
            payload: {
              ok: false,
              reason: 'poet_mc_support_failed',
              error: `Slice "${key}" support=${support} < min_support=${minSupport}.${sliceHint}`,
              min_support: minSupport,
            },
          };
        }
        if (!Number.isFinite(headroom) || headroom <= 0) {
          return {
            exitCode: 3,
            payload: {
              ok: false,
              reason: 'poet_mc_headroom_failed',
              error: `Slice "${key}" oracle_headroom=${headroom} must be > 0.${sliceHint}`,
            },
          };
        }
        const idx = state.failure_manifold.findIndex((x) => (x.key || x.id) === key);
        const entry = { ...s, key, support, oracle_headroom: headroom };
        if (idx >= 0) state.failure_manifold[idx] = entry;
        else {
          if (state.failure_manifold.length >= t.manifold_max_slices) {
            return { exitCode: 3, payload: { ok: false, reason: 'manifold_cap_reached', error: `failure_manifold max ${t.manifold_max_slices}` } };
          }
          state.failure_manifold.push(entry);
        }
      }
      updatedFields.push('failure_manifold');
    }
    if (flags.scratchpad) {
      const rawSp = String(flags.scratchpad).trim();
      const spRaw = (rawSp.startsWith('[') || rawSp.startsWith('{') || rawSp.startsWith('@'))
        ? readSafeJsonFile(flags.scratchpad, repoRoot, hp, false)
        : [rawSp];
      const bullets = Array.isArray(spRaw) ? spRaw.map((x) => String(x).trim()).filter(Boolean) : [String(spRaw).trim()].filter(Boolean);
      const t = state.thresholds;
      const merged = [...(state.meta_scratchpad || []), ...bullets].slice(-t.scratchpad_max_bullets);
      let total = merged.reduce((s, b) => s + b.length, 0);
      while (total > t.scratchpad_max_chars && merged.length > 1) {
        merged.shift();
        total = merged.reduce((s, b) => s + b.length, 0);
      }
      if (merged.length === 1 && merged[0].length > t.scratchpad_max_chars) {
        merged[0] = merged[0].slice(0, t.scratchpad_max_chars);
      }
      state.meta_scratchpad = merged;
      updatedFields.push('meta_scratchpad');
    }
    if (flags['scope-exhausted'] !== undefined) {
      state.scope_exhausted = parseBoolStrict('scope-exhausted', flags['scope-exhausted']);
      updatedFields.push('scope_exhausted');
    }

    if (updatedFields.length === 0) {
      return { exitCode: 2, payload: { ok: false, reason: 'no_fields_supplied', error: 'Pass at least one record-state field flag' } };
    }
    persistState(runDirAbs, state);
    return {
      exitCode: 0,
      payload: {
        ok: true,
        updated_fields: updatedFields,
        failure_manifold_count: state.failure_manifold.length,
        scope_exhausted: state.scope_exhausted,
        baseline_locked: Boolean(state.baseline),
        ...(anchorMpesCheck.recalibrated ? { mpes: state.mpes, mpes_recalibrated: anchorMpesCheck.recalibrated } : {}),
        ...(anchorMpesCheck.warning ? { mpes_warning: anchorMpesCheck.warning, mpes_hint: anchorMpesCheck.hint } : {}),
      },
    };
  }, { label: 'discover-state' });

  emit(res.payload, pretty, res.exitCode);
}

function registerSingleProposal(state, repoRoot, hp, spec, opts = {}) {
  const getVal = (...keys) => {
    for (const k of keys) {
      if (spec[k] !== undefined && spec[k] !== null) return spec[k];
    }
    return undefined;
  };
  const id = String(getVal('id') || '').trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(id) || id === 'BASELINE' || id === 'BASELINE_CONFIRM') {
    return { exitCode: 2, payload: { ok: false, reason: 'invalid_proposal_id', error: `Invalid proposal --id "${id}"` } };
  }
  const tier = String(getVal('tier') || 'micro_screen').trim();
  if (!VALID_TIERS.has(tier)) return { exitCode: 2, payload: { ok: false, reason: 'invalid_tier', error: '--tier must be micro_screen|full_dev' } };
  const axis = String(getVal('axis') || '').trim();
  if (!VALID_AXES.has(axis)) return { exitCode: 2, payload: { ok: false, reason: 'invalid_axis', error: '--axis must be A|B|C|D|omega' } };
  const lane = String(getVal('lane') || (axis === 'omega' ? 'hot_greenfield' : 'cold_in_shell')).trim();
  if (!VALID_LANES.has(lane)) return { exitCode: 2, payload: { ok: false, reason: 'invalid_lane', error: '--lane must be cold_in_shell|hot_greenfield' } };
  const changeKind = String(getVal('change_kind', 'change-kind') || 'structural_new').trim();
  if (!VALID_CHANGE_KINDS.has(changeKind)) {
    return {
      exitCode: 2,
      payload: {
        ok: false,
        reason: 'invalid_change_kind',
        error: '--change-kind must be structural_new|bugfix_on_prior|param_tweak',
        hint: 'Use structural_new for new mechanisms/crossovers, bugfix_on_prior for ablations/fixes, or param_tweak for parameter neighbors (capped at 1/axis)',
      },
    };
  }
  const mechanismSig = String(getVal('mechanism_sig', 'mechanism-sig') || '').trim();
  if (!mechanismSig) return { exitCode: 2, payload: { ok: false, reason: 'missing_mechanism_sig', error: '--mechanism-sig is required' } };
  const targetSlices = splitCsvOrList(getVal('target_slices', 'target-slices'));
  if (targetSlices.length === 0) return { exitCode: 2, payload: { ok: false, reason: 'missing_target_slices', error: '--target-slices is required' } };
  const discriminatesFork = String(getVal('discriminates_fork', 'discriminates-fork') || '').trim();
  if (!discriminatesFork) return { exitCode: 2, payload: { ok: false, reason: 'missing_discriminates_fork', error: '--discriminates-fork is required (Learnability gate)' } };
  const hypothesis = String(getVal('hypothesis') || '').trim();
  if (!hypothesis) return { exitCode: 2, payload: { ok: false, reason: 'missing_hypothesis', error: '--hypothesis is required' } };
  const rationale = String(getVal('rationale') || '').trim();
  if (!rationale) return { exitCode: 2, payload: { ok: false, reason: 'missing_rationale', error: '--rationale is required' } };
  const predGain = Number(getVal('pred_gain', 'pred-gain'));
  if (!Number.isFinite(predGain)) return { exitCode: 2, payload: { ok: false, reason: 'invalid_pred_gain', error: '--pred-gain must be a finite number' } };
  const rawPriorConf = Number(getVal('prior_conf', 'prior-conf'));
  if (!Number.isFinite(rawPriorConf)) return { exitCode: 2, payload: { ok: false, reason: 'invalid_prior_conf', error: '--prior-conf must be a finite number' } };
  const priorConf = Math.min(1.0, Math.max(0.1, rawPriorConf));

  if ((state.proposals || []).some((p) => p.id === id)) {
    return { exitCode: 3, payload: { ok: false, reason: 'duplicate_proposal_id', error: `Proposal "${id}" already exists` } };
  }

  const rawPredSlices = getVal('pred_slices', 'pred-slices');
  const predSlices = (rawPredSlices && typeof rawPredSlices === 'object' && !Array.isArray(rawPredSlices))
    ? rawPredSlices
    : readSafeJsonFile(rawPredSlices, repoRoot, hp, false);
  if (!predSlices || typeof predSlices !== 'object' || Array.isArray(predSlices)) {
    return { exitCode: 2, payload: { ok: false, reason: 'invalid_pred_slices', error: '--pred-slices must be a JSON object' } };
  }
  const baseSliceMetrics = state.baseline.slice_metrics || {};
  const hasBaseSlices = Object.keys(baseSliceMetrics).length > 0;
  for (const sk of targetSlices) {
    if (!Number.isFinite(Number(predSlices[sk]))) {
      return { exitCode: 2, payload: { ok: false, reason: 'missing_pred_slice_key', error: `--pred-slices must include finite numeric prediction for target slice "${sk}"` } };
    }
    if (hasBaseSlices && !Object.prototype.hasOwnProperty.call(baseSliceMetrics, sk)) {
      return { exitCode: 2, payload: { ok: false, reason: 'unknown_target_slice', error: `Target slice "${sk}" not found in state.baseline.slice_metrics` } };
    }
  }

  // Hard novelty gates: param_tweak cap=1/axis + exact mechanism_sig (bugfix_on_prior exempt)
  if (changeKind === 'param_tweak') {
    const priorTweaks = state.proposals.filter((p) => p.axis === axis && p.change_kind === 'param_tweak').length;
    if (priorTweaks >= 1) {
      return { exitCode: 3, payload: { ok: false, reason: 'low_novelty_param_tweak', error: `param_tweak capped at 1 per axis (axis=${axis})` } };
    }
  }
  if (changeKind !== 'bugfix_on_prior') {
    const exactDup = state.proposals.find((p) => p.mechanism_sig === mechanismSig);
    if (exactDup) {
      return { exitCode: 3, payload: { ok: false, reason: 'duplicate_mechanism_sig', error: `Exact mechanism_sig already proposed by ${exactDup.id}` } };
    }
  }

  // Scoped Progressive Widening: caps per-parent fan-out AND Cold per-axis fan-out; EXEMPTS Hot / Axis Omega
  const t = state.thresholds;
  const nDone = Math.max(1, Number(state.probes_completed || 0));
  const wideningCap = Math.ceil(t.widening_c * (nDone ** t.widening_alpha));
  const parentRaw = getVal('parent', 'parent_id');
  const parentId = parentRaw ? String(parentRaw).trim() : null;
  if (parentId) {
    const parent = state.proposals.find((p) => p.id === parentId);
    if (!parent) {
      return { exitCode: 2, payload: { ok: false, reason: 'parent_not_found', error: `Parent proposal "${parentId}" not found` } };
    }
    const childCount = state.proposals.filter((p) => p.parent_id === parentId).length;
    if (childCount >= wideningCap) {
      return {
        exitCode: 3,
        payload: {
          ok: false,
          reason: 'progressive_widening_parent_cap',
          error: `Parent "${parentId}" reached widening cap (${childCount} >= ${wideningCap})`,
          widening_cap: wideningCap,
        },
      };
    }
  }
  if (lane === 'cold_in_shell' && axis !== 'omega') {
    const axisCount = state.proposals.filter((p) => p.lane === 'cold_in_shell' && p.axis === axis).length;
    if (axisCount >= wideningCap) {
      return {
        exitCode: 3,
        payload: {
          ok: false,
          reason: 'progressive_widening_cold_axis_cap',
          error: `Cold axis "${axis}" reached widening cap (${axisCount} >= ${wideningCap}); switch axis or escalate to Hot/Axis Omega`,
          widening_cap: wideningCap,
        },
      };
    }
  }

  // CJK-safe bigram + ASCII token near-duplicate check
  const candTokens = tokenizeCjkAndAscii(`${hypothesis} ${rationale} ${mechanismSig}`);
  let nearDup = null;
  for (const prev of state.proposals) {
    const prevTokens = tokenizeCjkAndAscii(`${prev.hypothesis} ${prev.rationale} ${prev.mechanism_sig}`);
    const sim = jaccardSimilarity(candTokens, prevTokens);
    if (sim >= t.near_dup_jaccard && (!nearDup || sim > nearDup.similarity)) {
      nearDup = { source: 'proposal', id: prev.id, similarity: sim };
    }
  }
  const deadEndsPath = getVal('dead_ends', 'dead-ends') || opts.deadEndsPath || null;
  if (deadEndsPath) {
    const deadText = readSafeFileText(deadEndsPath, repoRoot, hp, MAX_SAFE_JSON_BYTES);
    for (const line of extractDeadEndLinesFromMarkdown(deadText)) {
      const sim = jaccardSimilarity(candTokens, tokenizeCjkAndAscii(line));
      if (sim >= t.near_dup_jaccard && (!nearDup || sim > nearDup.similarity)) {
        nearDup = { source: 'dead_end', snippet: line.slice(0, 100), similarity: sim };
      }
    }
  }
  const overrideReason = getVal('novelty_override_reason', 'novelty-override-reason');
  const strictDedup = Boolean(opts.strictDedup || getVal('strict_dedup', 'strict-dedup'));
  if (nearDup && strictDedup && !overrideReason) {
    return {
      exitCode: 3,
      payload: {
        ok: false,
        reason: 'near_duplicate_rejected',
        error: `Proposal near-duplicate (jaccard=${nearDup.similarity} >= ${t.near_dup_jaccard}); pass --novelty-override-reason to override`,
        near_duplicate: nearDup,
      },
    };
  }

  const transferRaw = getVal('transfer_from_lane', 'transfer-from-lane');
  const transferFrom = transferRaw ? String(transferRaw).trim() : null;
  if (transferFrom && !['hot_to_cold', 'cold_to_hot'].includes(transferFrom)) {
    return { exitCode: 2, payload: { ok: false, reason: 'invalid_transfer_lane', error: '--transfer-from-lane must be hot_to_cold|cold_to_hot' } };
  }

  const proposal = {
    id,
    tier,
    axis,
    lane,
    change_kind: changeKind,
    mechanism_sig: mechanismSig,
    target_slices: targetSlices,
    discriminates_fork: discriminatesFork,
    hypothesis,
    rationale,
    pred_gain: predGain,
    pred_slices: predSlices,
    prior_conf: priorConf,
    parent_id: parentId,
    inspiration_ids: splitCsvOrList(getVal('inspiration', 'inspiration_ids')),
    transfer_from_lane: transferFrom,
    novelty_override_reason: overrideReason ? String(overrideReason).trim() : null,
    near_duplicate_warning: nearDup,
    wave: state.current_wave,
    status: 'PROPOSED',
    promotable: true,
    children_count: 0,
    anomaly_diag_count: 0,
    micro_screen: null,
    full_dev: null,
    confirm_dev: null,
    variance_repeats: [],
    anomaly_diags: [],
    created_at: new Date().toISOString(),
  };
  state.proposals.push(proposal);
  if (parentId) {
    const parent = state.proposals.find((p) => p.id === parentId);
    if (parent) parent.children_count = Number(parent.children_count || 0) + 1;
  }
  state.open_hypotheses.push({ id, axis, lane, hypothesis, discriminates_fork: discriminatesFork });

  return {
    exitCode: 0,
    payload: {
      ok: true,
      proposal_id: id,
      tier,
      axis,
      lane,
      prior_conf: priorConf,
      widening_cap: wideningCap,
      ...(nearDup ? { near_duplicate_warning: nearDup } : {}),
    },
  };
}

function cmdPropose(flags) {
  const pretty = Boolean(flags.pretty);
  const repoRoot = resolveRepoRoot(process.cwd());
  if (!flags['run-dir']) fail('missing_run_dir', '--run-dir is required', 2, {}, pretty);
  const rd = resolveRunDirInsideAutoresearch(repoRoot, flags['run-dir']);
  if (!rd.ok) fail('invalid_run_dir', rd.error, 2, {}, pretty);
  const runDirAbs = rd.absReal;

  const res = withFileLock(stateLockPathForRun(runDirAbs), () => {
    const state = loadVerifiedState(runDirAbs);
    if (String(state.status).toLowerCase() === 'closed' || state.closed_at) {
      return { exitCode: 3, payload: { ok: false, reason: 'run_already_closed', error: 'Cannot propose on a closed run' } };
    }
    if (!state.baseline) {
      return { exitCode: 3, payload: { ok: false, reason: 'baseline_not_locked', error: 'Lock state.baseline before proposing' } };
    }
    const hp = state.holdout_patterns || [];
    const opts = { strictDedup: Boolean(flags['strict-dedup']), deadEndsPath: flags['dead-ends'] || null };

    if (flags.batch) {
      const batch = readSafeJsonFile(flags.batch, repoRoot, hp, false);
      if (!Array.isArray(batch) || batch.length === 0) {
        return { exitCode: 2, payload: { ok: false, reason: 'invalid_batch', error: '--batch must be a non-empty JSON array of proposals' } };
      }
      // Validate & register atomically on cloned state so partial batch never persists
      const working = JSON.parse(JSON.stringify(state));
      const registered = [];
      for (let idx = 0; idx < batch.length; idx += 1) {
        const spec = batch[idx];
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
          return { exitCode: 2, payload: { ok: false, reason: 'invalid_batch_item', error: `Batch item at index ${idx} must be an object` } };
        }
        const r = registerSingleProposal(working, repoRoot, hp, spec, opts);
        if (r.exitCode !== 0) {
          return { exitCode: r.exitCode, payload: { ...r.payload, batch_index: idx, proposal_id: spec.id || null } };
        }
        registered.push(r.payload);
      }
      persistState(runDirAbs, working);
      return {
        exitCode: 0,
        payload: {
          ok: true,
          batch: true,
          count: registered.length,
          proposals: registered,
        },
      };
    }

    const r = registerSingleProposal(state, repoRoot, hp, flags, opts);
    if (r.exitCode !== 0) return r;
    persistState(runDirAbs, state);
    return r;
  }, { label: 'discover-state' });

  emit(res.payload, pretty, res.exitCode);
}

function evaluateSatelliteBlend(prop, parsed) {
  const raw = parsed?.satellite_blend;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { satellite_blend: null, satellite_eligible: false };
  }
  const corr = Number(raw.corr_to_incumbent);
  const bw = raw.blend_weight !== undefined && raw.blend_weight !== null ? Number(raw.blend_weight) : null;
  const shD = Number(raw.blend_sharpe_delta);
  const calD = raw.blend_calmar_delta !== undefined && raw.blend_calmar_delta !== null ? Number(raw.blend_calmar_delta) : null;
  const ddD = raw.blend_dd_delta !== undefined && raw.blend_dd_delta !== null ? Number(raw.blend_dd_delta) : null;
  const clean = {
    corr_to_incumbent: Number.isFinite(corr) ? round4Plain(corr) : null,
    blend_weight: bw !== null && Number.isFinite(bw) ? round4Plain(bw) : null,
    blend_sharpe_delta: Number.isFinite(shD) ? round4Plain(shD) : null,
    blend_calmar_delta: calD !== null && Number.isFinite(calD) ? round4Plain(calD) : null,
    blend_dd_delta: ddD !== null && Number.isFinite(ddD) ? round4Plain(ddD) : null,
  };
  const eligible = Boolean(
    prop.axis === 'omega' &&
    prop.lane === 'hot_greenfield' &&
    Number.isFinite(corr) &&
    corr <= 0.35 &&
    Number.isFinite(shD) &&
    shD > 0 &&
    ((calD !== null && Number.isFinite(calD) && calD > 0) || (ddD !== null && Number.isFinite(ddD) && ddD >= 0.5))
  );
  return { satellite_blend: clean, satellite_eligible: eligible };
}

function evaluateMicroOrFullArm(state, runDirAbs, prop, stage, armParsed, meta) {
  const { slug, cmdSha, nowIso, recSummary = '', recStdoutTail = '', elapsedMs = 0 } = meta;
  const metricVal = Number(armParsed.metric);
  if (!Number.isFinite(metricVal)) {
    return { ok: false, reason: 'probe_missing_metric', error: `Arm "${prop.id}" lacks finite numeric "metric"` };
  }
  const diag = (armParsed.diagnostics && typeof armParsed.diagnostics === 'object') ? armParsed.diagnostics : armParsed;
  const itemInfo = extractItemScoresFromDiagnostics(diag);
  const hasValidItems = Boolean(itemInfo.present && !itemInfo.exceededCap && !itemInfo.hasDuplicateId && itemInfo.items.length > 0);
  const itemScoresRef = hasValidItems ? `probes/${slug}.result.json` : null;
  const behaviorSig = buildBehaviorSig(diag, extractItemScoresFromDiagnostics);
  const sliceMetrics = (armParsed.slice_metrics && typeof armParsed.slice_metrics === 'object' && !Array.isArray(armParsed.slice_metrics))
    ? armParsed.slice_metrics
    : {};
  const baseSliceMetric = armParsed.base_slice_metric !== undefined && armParsed.base_slice_metric !== null && Number.isFinite(Number(armParsed.base_slice_metric))
    ? Number(armParsed.base_slice_metric)
    : null;
  const denominator = armParsed.denominator && typeof armParsed.denominator === 'object' ? armParsed.denominator : null;
  const guardPassed = armParsed.guard_passed === undefined ? true : Boolean(armParsed.guard_passed);
  const { satellite_blend: satBlend, satellite_eligible: satEligible } = evaluateSatelliteBlend(prop, armParsed);
  const t = state.thresholds;
  const b = state.baseline;
  const obsGain = signedDelta(metricVal, b.metric, state.direction);
  const baseSliceDelta = (baseSliceMetric !== null && b.base_slice_metric !== null)
    ? signedDelta(baseSliceMetric, b.base_slice_metric, state.direction)
    : null;
  const sliceGains = {};
  for (const [sk, sv] of Object.entries(sliceMetrics)) {
    if (Object.prototype.hasOwnProperty.call(b.slice_metrics || {}, sk)) {
      const d = signedDelta(sv, b.slice_metrics[sk], state.direction);
      if (d !== null) sliceGains[sk] = round4Plain(d);
    }
  }

  let pairedInfo = null;
  if (hasValidItems && b.item_scores_ref) {
    const baseInfo = loadItemScoresFromRef(runDirAbs, b.item_scores_ref);
    if (baseInfo) {
      pairedInfo = computePairedSe(baseInfo.items, itemInfo.items, state.direction, obsGain, state.mpes, t, b.item_score_scale || 1);
    }
  }

  const triggerCount = armParsed.trigger_count !== undefined && armParsed.trigger_count !== null
    ? Number(armParsed.trigger_count)
    : null;
  const maxAbsSliceGain = Object.values(sliceGains).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const sameBehaviorSig =
    (behaviorSig.basis === 'none' && (!b.behavior_sig || b.behavior_sig.basis === 'none')) ||
    (b.behavior_sig && canonicalJson(behaviorSig) === canonicalJson(b.behavior_sig));
  const isZeroTriggerNoOp =
    (triggerCount !== null && triggerCount === 0) ||
    (triggerCount === null && Math.abs(obsGain) < 1e-9 && maxAbsSliceGain < 1e-9 && sameBehaviorSig);

  const artifactExcerpt = String(armParsed.artifact_excerpt || recSummary || recStdoutTail || '').slice(0, t.artifact_max_bytes);
  const seForSurprise = pairedInfo?.ok ? pairedInfo.se_paired : (prop.se_rep || 0);
  const surprise = isZeroTriggerNoOp
    ? { surprise_score: 0, z_star: 0, max_driver: null, sign_reversed: false, sigma_eff: round4Plain(Math.max(state.mpes, 1e-4)), prior_conf: prop.prior_conf }
    : computeVectorSurprise(prop, obsGain, sliceGains, seForSurprise, state.mpes, t);

  const isAnomaly = !isZeroTriggerNoOp && surprise.surprise_score >= t.surprise_threshold && state.anomalies_used < state.anomaly_cap;
  if (isAnomaly) {
    state.anomalies_used = Number(state.anomalies_used || 0) + 1;
    prop.epistemic_anomaly = true;
    state.anomalies.push({
      id: prop.id,
      stage,
      receipt_slug: slug,
      surprise_score: surprise.surprise_score,
      max_driver: surprise.max_driver,
      sign_reversed: surprise.sign_reversed,
      artifact_excerpt: artifactExcerpt,
      recorded_at: nowIso,
    });
  }

  const stageRec = {
    receipt_slug: slug,
    cmd_sha256: cmdSha,
    elapsed_ms: Number(elapsedMs ?? 0),
    metric: metricVal,
    signed_gain: round4Plain(obsGain),
    base_slice_delta: baseSliceDelta !== null ? round4Plain(baseSliceDelta) : null,
    slice_gains: sliceGains,
    denominator,
    guard_passed: guardPassed,
    trigger_count: triggerCount,
    zero_trigger_noop: isZeroTriggerNoOp,
    behavior_sig: behaviorSig,
    item_scores_ref: itemScoresRef,
    paired_se: pairedInfo,
    surprise,
    satellite_blend: satBlend,
    satellite_eligible: satEligible,
    artifact_excerpt: artifactExcerpt,
    recorded_at: nowIso,
  };

  let staticEchoOfMicro = false;
  if (stage === 'full_dev' && prop.micro_screen) {
    const ms = prop.micro_screen;
    staticEchoOfMicro = Boolean(
      ms &&
      Math.abs(stageRec.metric - ms.metric) < 1e-12 &&
      canonicalJson(stageRec.slice_gains || {}) === canonicalJson(ms.slice_gains || {}) &&
      canonicalJson(stageRec.denominator || null) === canonicalJson(ms.denominator || null) &&
      canonicalJson(stageRec.behavior_sig || null) === canonicalJson(ms.behavior_sig || null) &&
      (stageRec.trigger_count ?? null) === (ms.trigger_count ?? null)
    );
    stageRec.static_echo_of_micro = staticEchoOfMicro;
    if (staticEchoOfMicro) {
      if (!Array.isArray(state.integrity_warnings)) state.integrity_warnings = [];
      if (!state.integrity_warnings.includes('STATIC_FULL_DEV_ECHO')) {
        state.integrity_warnings.push('STATIC_FULL_DEV_ECHO');
      }
    }
  }

  let archiveOutcome = null;
  if (stage === 'micro_screen') {
    prop.micro_screen = stageRec;
    state.micro_used = Number(state.micro_used || 0) + 1;
    state.probes_completed = Number(state.probes_completed || 0) + 1;

    if (isZeroTriggerNoOp) {
      prop.status = 'ZERO_TRIGGER_DEAD_END';
      state.falsified_dead_ends.push({ id: prop.id, stage, reason: 'ZERO_TRIGGER_DEAD_END', receipt_slug: slug });
    } else {
      const bestSliceGain = Object.values(sliceGains).reduce((m, v) => Math.max(m, v), -Infinity);
      const passesScreen =
        guardPassed &&
        (obsGain >= -t.stone_max_drop_mult * state.mpes - 1e-12 ||
          bestSliceGain >= t.stone_niche_gain_mult * state.mpes - 1e-12 ||
          satEligible ||
          isAnomaly);
      prop.status = passesScreen ? 'SCREEN_PASSED' : 'SCREEN_REJECTED';
      if (!passesScreen) {
        state.falsified_dead_ends.push({
          id: prop.id,
          stage,
          reason: guardPassed ? 'SCREEN_REJECTED' : 'GUARD_FAILED',
          signed_gain: round4Plain(obsGain),
          receipt_slug: slug,
        });
      }
    }
  } else {
    prop.full_dev = stageRec;
    state.full_used = Number(state.full_used || 0) + 1;
    state.probes_completed = Number(state.probes_completed || 0) + 1;

    if (isZeroTriggerNoOp) {
      prop.status = 'ZERO_TRIGGER_DEAD_END';
      state.falsified_dead_ends.push({ id: prop.id, stage, reason: 'ZERO_TRIGGER_DEAD_END', receipt_slug: slug });
    } else {
      archiveOutcome = updateQdArchive(state, {
        id: prop.id,
        axis: prop.axis,
        lane: prop.lane,
        signed_gain: obsGain,
        base_slice_delta: baseSliceDelta,
        target_slices: prop.target_slices,
        slice_gains: sliceGains,
        behavior_sig: behaviorSig,
        guard_passed: guardPassed,
        satellite_blend: satBlend,
        satellite_eligible: satEligible,
        rationale: prop.rationale,
        parent_id: prop.parent_id,
        receipt_slug: slug,
      });
      if (guardPassed && (obsGain >= state.mpes - 1e-12 || satEligible)) {
        prop.status = 'CANDIDATE_TRACK';
      } else if (archiveOutcome.admitted) {
        prop.status = 'STEPPING_STONE';
      } else if (isAnomaly) {
        prop.status = 'EPISTEMIC_ANOMALY';
      } else {
        prop.status = 'FALSIFIED';
        state.falsified_dead_ends.push({
          id: prop.id,
          stage,
          reason: guardPassed ? 'BELOW_MPES_NO_NICHE' : 'GUARD_FAILED',
          signed_gain: round4Plain(obsGain),
          receipt_slug: slug,
        });
      }
    }
  }

  return {
    ok: true,
    stage,
    proposal_id: prop.id,
    receipt_slug: slug,
    status: prop.status,
    signed_gain: round4Plain(obsGain),
    base_slice_delta: baseSliceDelta !== null ? round4Plain(baseSliceDelta) : null,
    slice_gains: sliceGains,
    zero_trigger_noop: isZeroTriggerNoOp,
    surprise,
    epistemic_anomaly: Boolean(prop.epistemic_anomaly),
    satellite_eligible: satEligible,
    ...(satBlend ? { satellite_blend: satBlend } : {}),
    ...(pairedInfo ? { paired_se: pairedInfo } : {}),
    ...(archiveOutcome ? { archive: archiveOutcome } : {}),
    ...(staticEchoOfMicro ? { static_echo_of_micro: true, warning: 'STATIC_FULL_DEV_ECHO' } : {}),
  };
}

function cmdProbe(flags) {
  const pretty = Boolean(flags.pretty);
  const repoRoot = resolveRepoRoot(process.cwd());
  if (!flags['run-dir']) fail('missing_run_dir', '--run-dir is required', 2, {}, pretty);
  const rd = resolveRunDirInsideAutoresearch(repoRoot, flags['run-dir']);
  if (!rd.ok) fail('invalid_run_dir', rd.error, 2, {}, pretty);
  const runDirAbs = rd.absReal;

  const isBatch = flags['batch-ids'] !== undefined;
  const stage = String(flags.stage || '').trim();
  const cmd = String(flags.cmd || '').trim();
  if (!VALID_STAGES.has(stage)) fail('invalid_stage', `Invalid --stage "${stage}"`, 2, {}, pretty);
  if (!cmd) fail('missing_cmd', '--cmd is required', 2, {}, pretty);

  let id = '';
  let batchIds = [];
  if (isBatch) {
    if (stage !== 'micro_screen' && stage !== 'full_dev') {
      fail('invalid_batch_stage', '--batch-ids is supported only for --stage micro_screen|full_dev', 2, {}, pretty);
    }
    batchIds = splitCsvOrList(flags['batch-ids']);
    if (batchIds.length === 0) fail('missing_batch_ids', '--batch-ids must contain at least one proposal ID', 2, {}, pretty);
    id = batchIds[0];
  } else {
    id = String(flags.id || '').trim();
    if (!id) fail('missing_id', '--id is required (or pass --batch-ids for batch waves)', 2, {}, pretty);
  }

  const defaultTimeout = isBatch ? 600 : 60;
  const timeoutRaw = flags.timeout !== undefined ? Number(flags.timeout) : defaultTimeout;
  const timeoutSec = Number.isFinite(timeoutRaw) ? Math.min(1800, Math.max(1, Math.floor(timeoutRaw))) : defaultTimeout;
  const cmdSha = sha256Buffer(cmd);
  let slug = isBatch
    ? `BATCH_${sha256Buffer(`${batchIds.join(',')}:${Date.now()}`).slice(0, 10)}__${stage}`
    : `${id}__${stage}`;

  // Phase 1: Under lock, reclaim stale leases, validate transition & reserve lease
  let probeCtx = null;
  let propAxis = null;
  let jsonParseMaxBytes = PROBE_JSON_PARSE_MAX_BYTES;

  const phase1 = withFileLock(stateLockPathForRun(runDirAbs), () => {
    const state = loadVerifiedState(runDirAbs);
    if (String(state.status).toLowerCase() === 'closed' || state.closed_at) {
      return { exitCode: 3, payload: { ok: false, reason: 'run_already_closed', error: 'Cannot probe on a closed run' } };
    }
    reclaimStaleInflight(state);
    const t = state.thresholds;
    jsonParseMaxBytes = Number(t.probe_json_max_bytes || PROBE_JSON_PARSE_MAX_BYTES);

    const inflightCount = (st) => state.inflight_probes
      .filter((l) => l.stage === st)
      .reduce((s, l) => s + (Array.isArray(l.batch_ids) ? l.batch_ids.length : 1), 0);
    const totalInflightCounted = state.inflight_probes
      .filter((l) => l.stage === 'micro_screen' || l.stage === 'full_dev')
      .reduce((s, l) => s + (Array.isArray(l.batch_ids) ? l.batch_ids.length : 1), 0);

    if (state.mode === 'audit' && stage !== 'audit_check') {
      return {
        exitCode: 3,
        payload: {
          ok: false,
          reason: 'audit_mode_stage_disallowed',
          error: 'In --mode audit, use --stage audit_check (or init with --mode search for scalar OE/QD probes)',
        },
      };
    }

    if (stage === 'audit_check') {
      if ((state.audit_checks || []).some((c) => c.id === id)) {
        return { exitCode: 3, payload: { ok: false, reason: 'stage_already_ran', error: `audit_check "${id}" already ran` } };
      }
      propAxis = 'audit';
    } else if (isBatch) {
      if (!state.baseline) return { exitCode: 3, payload: { ok: false, reason: 'baseline_not_locked', error: 'Lock state.baseline first' } };
      const axes = new Set();
      for (const bid of batchIds) {
        const prop = state.proposals.find((p) => p.id === bid);
        if (!prop) return { exitCode: 2, payload: { ok: false, reason: 'proposal_not_found', error: `Proposal "${bid}" not found` } };
        axes.add(prop.axis);
        if (stage === 'micro_screen') {
          if (prop.micro_screen) return { exitCode: 3, payload: { ok: false, reason: 'stage_already_ran', error: `${bid} already ran micro_screen` } };
        } else {
          if (prop.full_dev) return { exitCode: 3, payload: { ok: false, reason: 'stage_already_ran', error: `${bid} already ran full_dev` } };
          if (prop.tier === 'micro_screen' && prop.status !== 'SCREEN_PASSED') {
            return { exitCode: 3, payload: { ok: false, reason: 'not_screen_passed', error: `${bid} must pass micro_screen (SCREEN_PASSED) before full_dev promotion` } };
          }
        }
      }
      propAxis = axes.size === 1 ? Array.from(axes)[0] : 'batch';
      if (stage === 'micro_screen') {
        if (state.micro_used + inflightCount('micro_screen') + batchIds.length > state.micro_cap || state.probes_completed + totalInflightCounted + batchIds.length > state.probes_total) {
          return { exitCode: 3, payload: { ok: false, reason: 'micro_budget_exhausted', error: `Batch of ${batchIds.length} exceeds micro_screen or total probe budget` } };
        }
      } else {
        if (state.full_used + inflightCount('full_dev') + batchIds.length > state.full_cap || state.probes_completed + totalInflightCounted + batchIds.length > state.probes_total) {
          return { exitCode: 3, payload: { ok: false, reason: 'full_budget_exhausted', error: `Batch of ${batchIds.length} exceeds full_dev or total probe budget` } };
        }
      }
    } else if (stage === 'baseline') {
      if (id !== 'BASELINE') return { exitCode: 2, payload: { ok: false, reason: 'invalid_baseline_id', error: '--stage baseline requires --id BASELINE' } };
      if (state.baseline) return { exitCode: 3, payload: { ok: false, reason: 'baseline_already_locked', error: 'state.baseline is already locked' } };
    } else if (stage === 'confirm_baseline') {
      if (id !== 'BASELINE_CONFIRM') return { exitCode: 2, payload: { ok: false, reason: 'invalid_confirm_baseline_id', error: '--stage confirm_baseline requires --id BASELINE_CONFIRM' } };
      if (!state.baseline) return { exitCode: 3, payload: { ok: false, reason: 'baseline_not_locked', error: 'Lock state.baseline before confirm_baseline' } };
      if (state.confirm_baseline || state.confirm_baseline_used + inflightCount('confirm_baseline') >= t.confirm_baseline_cap) {
        return { exitCode: 3, payload: { ok: false, reason: 'confirm_baseline_already_locked', error: 'state.confirm_baseline is already locked or in flight' } };
      }
      if (state.baseline.cmd_sha256 && cmdSha === state.baseline.cmd_sha256) {
        return { exitCode: 3, payload: { ok: false, reason: 'confirm_baseline_same_cmd', error: 'confirm_baseline --cmd must differ from baseline --cmd' } };
      }
    } else {
      if (!state.baseline) return { exitCode: 3, payload: { ok: false, reason: 'baseline_not_locked', error: 'Lock state.baseline first' } };
      const prop = state.proposals.find((p) => p.id === id);
      if (!prop) return { exitCode: 2, payload: { ok: false, reason: 'proposal_not_found', error: `Proposal "${id}" not found` } };
      propAxis = prop.axis;

      if (stage === 'micro_screen') {
        if (prop.micro_screen) return { exitCode: 3, payload: { ok: false, reason: 'stage_already_ran', error: `${id} already ran micro_screen` } };
        if (state.micro_used + inflightCount('micro_screen') >= state.micro_cap || state.probes_completed + totalInflightCounted >= state.probes_total) {
          return { exitCode: 3, payload: { ok: false, reason: 'micro_budget_exhausted', error: 'micro_screen or total probe budget exhausted' } };
        }
      } else if (stage === 'full_dev') {
        if (prop.full_dev) return { exitCode: 3, payload: { ok: false, reason: 'stage_already_ran', error: `${id} already ran full_dev` } };
        if (prop.tier === 'micro_screen' && prop.status !== 'SCREEN_PASSED') {
          return { exitCode: 3, payload: { ok: false, reason: 'not_screen_passed', error: `${id} must pass micro_screen (SCREEN_PASSED) before full_dev promotion` } };
        }
        if (state.full_used + inflightCount('full_dev') >= state.full_cap || state.probes_completed + totalInflightCounted >= state.probes_total) {
          return { exitCode: 3, payload: { ok: false, reason: 'full_budget_exhausted', error: 'full_dev or total probe budget exhausted' } };
        }
      } else if (stage === 'confirm_dev') {
        if (!prop.full_dev) return { exitCode: 3, payload: { ok: false, reason: 'full_dev_required', error: `${id} must run full_dev before confirm_dev` } };
        if (!state.confirm_baseline) return { exitCode: 3, payload: { ok: false, reason: 'confirm_baseline_not_locked', error: 'Run BASELINE_CONFIRM (--stage confirm_baseline) before confirm_dev' } };
        if (state.confirm_used + inflightCount('confirm_dev') >= t.confirm_cap) {
          return { exitCode: 3, payload: { ok: false, reason: 'confirm_budget_exhausted', error: 'confirm_dev budget exhausted' } };
        }
        if (
          (state.baseline.cmd_sha256 && cmdSha === state.baseline.cmd_sha256) ||
          (state.confirm_baseline.cmd_sha256 && cmdSha === state.confirm_baseline.cmd_sha256) ||
          (prop.full_dev.cmd_sha256 && cmdSha === prop.full_dev.cmd_sha256)
        ) {
          return {
            exitCode: 3,
            payload: {
              ok: false,
              reason: 'confirm_dev_same_cmd',
              error: 'confirm_dev --cmd must be distinct from baseline, confirm_baseline, and full_dev',
            },
          };
        }
      } else if (stage === 'variance_repeat') {
        if (!prop.full_dev) return { exitCode: 3, payload: { ok: false, reason: 'full_dev_required', error: `${id} must run full_dev before variance_repeat` } };
        if (state.var_used + inflightCount('variance_repeat') >= t.var_cap) {
          return { exitCode: 3, payload: { ok: false, reason: 'var_budget_exhausted', error: 'variance_repeat budget exhausted' } };
        }
        const repIdx = (prop.variance_repeats?.length || 0) + inflightCount('variance_repeat') + 1;
        slug = `${id}__var_${repIdx}`;
      } else if (stage === 'anomaly_diag') {
        if (!prop.epistemic_anomaly) {
          return { exitCode: 3, payload: { ok: false, reason: 'not_an_anomaly', error: `${id} is not flagged EPISTEMIC_ANOMALY` } };
        }
        if (Number(prop.anomaly_diag_count || 0) >= 1) {
          return { exitCode: 3, payload: { ok: false, reason: 'anomaly_diag_cap_reached', error: `At most 1 anomaly_diag per anomaly (${id})` } };
        }
      }
    }

    if (state.inflight_probes.some((l) => l.slug === slug)) {
      return { exitCode: 3, payload: { ok: false, reason: 'probe_already_inflight', error: `Probe "${slug}" is already in flight` } };
    }

    state.inflight_probes.push({
      slug,
      id,
      ...(isBatch ? { batch_ids: batchIds } : {}),
      stage,
      pid: process.pid,
      host: os.hostname(),
      timeout_sec: timeoutSec,
      started_at: new Date().toISOString(),
    });
    persistState(runDirAbs, state);

    probeCtx = {
      repo_root: state.repo_root,
      run_dir: state.run_dir,
      holdout_patterns: state.holdout_patterns || [],
      baseline_sha: state.baseline_sha,
      status: state.status,
      closed_at: state.closed_at,
      evaluations_count: state.probes_completed,
    };
    return { exitCode: 0 };
  }, { label: 'discover-state' });

  if (phase1.exitCode !== 0) {
    emit(phase1.payload, pretty, phase1.exitCode);
  }

  // Phase 2: Unlocked probe execution (safe for parallel sibling probes)
  let probeRun;
  try {
    probeRun = runStandaloneProbe(
      probeCtx,
      runDirAbs,
      {
        name: slug,
        cmd,
        timeout: timeoutSec,
        maxTimeout: 1800,
        axis: propAxis,
        problemId: id,
        changeKind: stage,
        jsonParseMaxBytes,
      },
      {
        screenCommandJs,
        matchesHoldout,
        extractCommandFileRefs,
        gitStatusPorcelain,
        runShellCmd,
        tryExtractBalancedJson,
        appendTsvRow,
        sanitizeTsvCell,
      }
    );
  } catch (err) {
    withFileLock(stateLockPathForRun(runDirAbs), () => {
      const state = loadVerifiedState(runDirAbs);
      state.inflight_probes = (state.inflight_probes || []).filter((l) => l.slug !== slug);
      persistState(runDirAbs, state);
    }, { label: 'discover-state' });
    fail('probe_execution_error', err.message, 1, {}, pretty);
  }

  // Phase 3: Re-acquire lock, release lease, update state deterministically from receipt ONLY
  const phase3 = withFileLock(stateLockPathForRun(runDirAbs), () => {
    const state = loadVerifiedState(runDirAbs);
    state.inflight_probes = (state.inflight_probes || []).filter((l) => l.slug !== slug);

    if (!probeRun.payload.ok) {
      persistState(runDirAbs, state);
      return { exitCode: probeRun.exitCode, payload: probeRun.payload };
    }

    const rec = probeRun.payload.probe;
    const parsed = rec?.parsed;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      persistState(runDirAbs, state);
      return {
        exitCode: 1,
        payload: {
          ok: false,
          reason: 'probe_missing_json',
          error: `Probe "${slug}" exited 0 but emitted no parseable JSON object`,
          result_path: probeRun.payload.result_path,
        },
      };
    }

    if (isBatch) {
      const rawResults = parsed.results;
      if (!rawResults || typeof rawResults !== 'object') {
        persistState(runDirAbs, state);
        return {
          exitCode: 3,
          payload: {
            ok: false,
            reason: 'batch_probe_failed',
            error: `Batch probe "${slug}" must emit JSON with "results" array or object keyed by proposal id`,
            result_path: probeRun.payload.result_path,
          },
        };
      }
      const resultMap = new Map();
      if (Array.isArray(rawResults)) {
        for (const row of rawResults) {
          if (row && typeof row === 'object' && row.id) {
            resultMap.set(String(row.id).trim(), row);
          }
        }
      } else {
        for (const [k, v] of Object.entries(rawResults)) {
          if (v && typeof v === 'object') resultMap.set(k, v);
        }
      }
      const probesDir = probesDirForRun(runDirAbs);
      fs.mkdirSync(probesDir, { recursive: true });
      const nowIso = new Date().toISOString();
      const processed = [];
      const missingIds = [];
      for (const bid of batchIds) {
        const armParsed = resultMap.get(bid);
        if (!armParsed) {
          missingIds.push(bid);
          continue;
        }
        const prop = state.proposals.find((p) => p.id === bid);
        if (!prop) {
          missingIds.push(bid);
          continue;
        }
        const armSlug = `${bid}__${stage}`;
        writeJsonAtomic(path.join(probesDir, `${armSlug}.result.json`), {
          name: armSlug,
          status: 'ok',
          ok: true,
          batch_slug: slug,
          axis: prop.axis,
          problem_id: bid,
          parsed: armParsed,
          recorded_at: nowIso,
        });
        const out = evaluateMicroOrFullArm(state, runDirAbs, prop, stage, armParsed, {
          slug: armSlug,
          cmdSha,
          nowIso,
          elapsedMs: Number(rec?.elapsed_ms ?? 0),
          recSummary: String(armParsed.summary || ''),
          recStdoutTail: String(rec?.stdout_tail || ''),
        });
        if (!out.ok) {
          missingIds.push(bid);
          processed.push({ proposal_id: bid, ...out });
        } else {
          processed.push(out);
        }
      }
      persistState(runDirAbs, state);
      return {
        exitCode: missingIds.length === 0 ? 0 : 3,
        payload: {
          ok: missingIds.length === 0,
          batch: true,
          stage,
          batch_slug: slug,
          count: processed.length,
          results: processed,
          ...(missingIds.length > 0 ? { missing_ids: missingIds } : {}),
        },
      };
    }

    if (stage === 'audit_check') {
      const t = state.thresholds;
      const nowIso = new Date().toISOString();
      const denominator = parsed.denominator && typeof parsed.denominator === 'object' ? parsed.denominator : null;
      const summary = String(parsed.summary || parsed.notes || rec?.summary || rec?.stdout_tail || '').slice(0, t.artifact_max_bytes);
      const elapsedMs = Number(rec?.elapsed_ms ?? 0);
      const metrics = (parsed.metrics && typeof parsed.metrics === 'object' && !Array.isArray(parsed.metrics))
        ? parsed.metrics
        : null;
      if (!Array.isArray(state.audit_checks)) state.audit_checks = [];
      state.audit_checks.push({
        id,
        receipt_slug: slug,
        cmd_sha256: cmdSha,
        elapsed_ms: elapsedMs,
        denominator,
        summary,
        metrics,
        recorded_at: nowIso,
      });
      persistState(runDirAbs, state);
      return {
        exitCode: 0,
        payload: {
          ok: true,
          stage: 'audit_check',
          check_id: id,
          receipt_slug: slug,
          elapsed_ms: elapsedMs,
          denominator,
          summary,
        },
      };
    }

    // ALWAYS ignore any probe-emitted baseline_metric
    const metricVal = Number(parsed.metric);
    if (!Number.isFinite(metricVal)) {
      persistState(runDirAbs, state);
      return {
        exitCode: 1,
        payload: {
          ok: false,
          reason: 'probe_missing_metric',
          error: `Probe "${slug}" JSON lacks finite numeric "metric"`,
          result_path: probeRun.payload.result_path,
        },
      };
    }

    const diag = (parsed.diagnostics && typeof parsed.diagnostics === 'object') ? parsed.diagnostics : parsed;
    const itemInfo = extractItemScoresFromDiagnostics(diag);
    const hasValidItems = Boolean(itemInfo.present && !itemInfo.exceededCap && !itemInfo.hasDuplicateId && itemInfo.items.length > 0);
    const itemScoresRef = hasValidItems ? `probes/${slug}.result.json` : null;
    const behaviorSig = buildBehaviorSig(diag, extractItemScoresFromDiagnostics);
    const sliceMetrics = (parsed.slice_metrics && typeof parsed.slice_metrics === 'object' && !Array.isArray(parsed.slice_metrics))
      ? parsed.slice_metrics
      : {};
    const baseSliceMetric = parsed.base_slice_metric !== undefined && parsed.base_slice_metric !== null && Number.isFinite(Number(parsed.base_slice_metric))
      ? Number(parsed.base_slice_metric)
      : null;
    const denominator = parsed.denominator && typeof parsed.denominator === 'object' ? parsed.denominator : null;
    const guardPassed = parsed.guard_passed === undefined ? true : Boolean(parsed.guard_passed);
    const t = state.thresholds;
    const nowIso = new Date().toISOString();

    if (stage === 'baseline') {
      const rawScale = Number(parsed.item_score_scale ?? diag?.item_score_scale ?? 1);
      const itemScoreScale = (Number.isFinite(rawScale) && rawScale > 0) ? round4Plain(rawScale) : 1;
      state.baseline = {
        metric: metricVal,
        base_slice_metric: baseSliceMetric,
        slice_metrics: sliceMetrics,
        denominator,
        behavior_sig: behaviorSig,
        item_scores_ref: itemScoresRef,
        item_ids_count: hasValidItems ? itemInfo.items.length : 0,
        item_score_scale: itemScoreScale,
        cmd_sha256: cmdSha,
        locked_at: nowIso,
        receipt_slug: slug,
        source: 'probe_receipt',
      };
      const mpesCheck = reconcileMpesWithBaseline(state, repoRoot, runDirAbs, metricVal);
      persistState(runDirAbs, state);
      return {
        exitCode: 0,
        payload: {
          ok: true,
          stage,
          receipt_slug: slug,
          baseline: state.baseline,
          ...(mpesCheck.recalibrated ? { mpes: state.mpes, mpes_recalibrated: mpesCheck.recalibrated } : {}),
          ...(mpesCheck.warning ? { mpes_warning: mpesCheck.warning, mpes_hint: mpesCheck.hint } : {}),
        },
      };
    }

    if (stage === 'confirm_baseline') {
      if (state.baseline.item_ids_count > 0) {
        if (!hasValidItems) {
          persistState(runDirAbs, state);
          return {
            exitCode: 3,
            payload: {
              ok: false,
              reason: 'confirm_missing_item_scores',
              error: 'confirm_baseline must emit diagnostics.item_scores/case_outcomes because search baseline has item_scores',
            },
          };
        }
        const baseInfo = loadItemScoresFromRef(runDirAbs, state.baseline.item_scores_ref);
        const baseIdSet = new Set((baseInfo?.items || []).map((x) => x.id));
        let overlap = 0;
        for (const it of itemInfo.items) {
          if (baseIdSet.has(it.id)) overlap += 1;
        }
        if (overlap > 0) {
          persistState(runDirAbs, state);
          return {
            exitCode: 3,
            payload: {
              ok: false,
              reason: 'confirm_split_overlap_detected',
              error: `confirm_baseline overlaps ${overlap} item IDs with search baseline`,
              overlap_count: overlap,
            },
          };
        }
      }
      state.confirm_baseline = {
        metric: metricVal,
        base_slice_metric: baseSliceMetric,
        slice_metrics: sliceMetrics,
        denominator,
        behavior_sig: behaviorSig,
        item_scores_ref: itemScoresRef,
        item_ids_count: hasValidItems ? itemInfo.items.length : 0,
        cmd_sha256: cmdSha,
        locked_at: nowIso,
        receipt_slug: slug,
      };
      state.confirm_baseline_used = Number(state.confirm_baseline_used || 0) + 1;
      persistState(runDirAbs, state);
      return {
        exitCode: 0,
        payload: {
          ok: true,
          stage,
          receipt_slug: slug,
          confirm_baseline: state.confirm_baseline,
        },
      };
    }

    const prop = state.proposals.find((p) => p.id === id);

    if (stage === 'confirm_dev') {
      const cb = state.confirm_baseline;
      const cSignedGain = signedDelta(metricVal, cb.metric, state.direction);
      const cBaseSliceDelta = (baseSliceMetric !== null && cb.base_slice_metric !== null)
        ? signedDelta(baseSliceMetric, cb.base_slice_metric, state.direction)
        : null;
      const cSliceGains = {};
      for (const [sk, sv] of Object.entries(sliceMetrics)) {
        if (Object.prototype.hasOwnProperty.call(cb.slice_metrics || {}, sk)) {
          const d = signedDelta(sv, cb.slice_metrics[sk], state.direction);
          if (d !== null) cSliceGains[sk] = round4Plain(d);
        }
      }

      // Strict Conjunction (BLOCK-A)
      const splitIdOk = parsed.split_id === 'confirm_dev';
      let itemProofOk = false;
      let proofReason = 'ok';
      if (!splitIdOk) {
        proofReason = 'split_id_mismatch';
      } else if (state.baseline.item_ids_count > 0) {
        if (!hasValidItems) {
          proofReason = 'confirm_dev_missing_item_scores';
        } else {
          const searchInfo = loadItemScoresFromRef(runDirAbs, state.baseline.item_scores_ref);
          const confBaseInfo = loadItemScoresFromRef(runDirAbs, cb.item_scores_ref);
          const searchSet = new Set((searchInfo?.items || []).map((x) => x.id));
          const confBaseSet = new Set((confBaseInfo?.items || []).map((x) => x.id));
          let searchOverlap = 0;
          let matchedConfBase = 0;
          for (const it of itemInfo.items) {
            if (searchSet.has(it.id)) searchOverlap += 1;
            if (confBaseSet.has(it.id)) matchedConfBase += 1;
          }
          if (searchOverlap > 0) {
            proofReason = 'confirm_dev_overlaps_search_baseline';
          } else if (matchedConfBase !== confBaseSet.size || itemInfo.items.length !== confBaseSet.size) {
            proofReason = 'confirm_dev_item_ids_mismatch_confirm_baseline';
          } else {
            itemProofOk = true;
          }
        }
      } else {
        // Scalar-only mode
        const denomMatch =
          denominator &&
          cb.denominator &&
          Number.isFinite(Number(denominator.total)) &&
          Number(denominator.total) > 0 &&
          Number(denominator.total) === Number(cb.denominator.total);
        if (!state.confirm_split_verified) {
          proofReason = 'confirm_split_not_verified_in_init';
        } else if (!denomMatch) {
          proofReason = 'confirm_denominator_mismatch';
        } else {
          itemProofOk = true;
        }
      }

      const verified = splitIdOk && itemProofOk;
      if (verified && !state.confirm_split_verified) {
        state.confirm_split_verified = true;
        state.confirm_split_verified_source = 'confirm_dev_item_proof';
      }
      const { satellite_eligible: confSatEligible } = evaluateSatelliteBlend(prop, parsed);
      prop.confirm_dev = {
        receipt_slug: slug,
        cmd_sha256: cmdSha,
        metric: metricVal,
        signed_gain: round4Plain(cSignedGain),
        base_slice_delta: cBaseSliceDelta !== null ? round4Plain(cBaseSliceDelta) : null,
        slice_gains: cSliceGains,
        denominator,
        guard_passed: guardPassed,
        split_id: parsed.split_id || null,
        confirm_split_verified: verified,
        confirm_proof_reason: proofReason,
        satellite_eligible: confSatEligible,
        recorded_at: nowIso,
      };
      state.confirm_used = Number(state.confirm_used || 0) + 1;
      persistState(runDirAbs, state);
      return {
        exitCode: 0,
        payload: {
          ok: true,
          stage,
          proposal_id: id,
          receipt_slug: slug,
          confirm_dev: prop.confirm_dev,
          ...(!verified ? { warning: 'CONFIRM_SPLIT_UNVERIFIED' } : {}),
        },
      };
    }

    if (stage === 'variance_repeat') {
      const g = signedDelta(metricVal, state.baseline.metric, state.direction);
      const seedVal = parsed.seed !== undefined ? parsed.seed : null;
      prop.variance_repeats = prop.variance_repeats || [];
      prop.variance_repeats.push({
        receipt_slug: slug,
        metric: metricVal,
        signed_gain: round4Plain(g),
        seed: seedVal,
        recorded_at: nowIso,
      });
      state.var_used = Number(state.var_used || 0) + 1;
      let seRep = null;
      if (prop.variance_repeats.length >= t.var_min_k) {
        const vals = prop.variance_repeats.map((r) => r.signed_gain);
        const mean = vals.reduce((s, x) => s + x, 0) / vals.length;
        const v = vals.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, vals.length - 1);
        seRep = round4Plain(Math.sqrt(v / vals.length));
        prop.se_rep = seRep;
      }
      persistState(runDirAbs, state);
      return {
        exitCode: 0,
        payload: {
          ok: true,
          stage,
          proposal_id: id,
          receipt_slug: slug,
          repeat_count: prop.variance_repeats.length,
          se_rep: seRep,
        },
      };
    }

    if (stage === 'anomaly_diag') {
      const excerpt = String(parsed.artifact_excerpt || rec.summary || rec.stdout_tail || '').slice(0, t.artifact_max_bytes);
      prop.anomaly_diags = prop.anomaly_diags || [];
      prop.anomaly_diags.push({
        receipt_slug: slug,
        promotable: false,
        metric: metricVal,
        artifact_excerpt: excerpt,
        recorded_at: nowIso,
      });
      prop.anomaly_diag_count = Number(prop.anomaly_diag_count || 0) + 1;
      persistState(runDirAbs, state);
      return {
        exitCode: 0,
        payload: {
          ok: true,
          stage,
          proposal_id: id,
          receipt_slug: slug,
          promotable: false,
          artifact_excerpt: excerpt,
        },
      };
    }

    // micro_screen or full_dev
    const out = evaluateMicroOrFullArm(state, runDirAbs, prop, stage, parsed, {
      slug,
      cmdSha,
      nowIso,
      elapsedMs: Number(rec?.elapsed_ms ?? 0),
      recSummary: rec.summary,
      recStdoutTail: rec.stdout_tail,
    });
    persistState(runDirAbs, state);
    return {
      exitCode: out.ok ? 0 : 1,
      payload: out,
    };
  }, { label: 'discover-state' });

  emit(phase3.payload, pretty, phase3.exitCode);
}

function cmdSelect(flags) {
  const pretty = Boolean(flags.pretty);
  const repoRoot = resolveRepoRoot(process.cwd());
  if (!flags['run-dir']) fail('missing_run_dir', '--run-dir is required', 2, {}, pretty);
  const rd = resolveRunDirInsideAutoresearch(repoRoot, flags['run-dir']);
  if (!rd.ok) fail('invalid_run_dir', rd.error, 2, {}, pretty);
  const runDirAbs = rd.absReal;
  const topK = Number.isFinite(Number(flags.k)) && Number(flags.k) > 0 ? Math.floor(Number(flags.k)) : 4;

  const res = withFileLock(stateLockPathForRun(runDirAbs), () => {
    const state = loadVerifiedState(runDirAbs);
    const reclaimed = reclaimStaleInflight(state);
    const t = state.thresholds;

    // Cold lane accumulated improvement signal I_cold (AdaEvolve)
    const coldProps = state.proposals.filter((p) => p.lane === 'cold_in_shell' && (p.full_dev || p.micro_screen));
    const coldFull = coldProps.filter((p) => p.full_dev);
    const coldSample = coldFull.length > 0 ? coldFull : coldProps;
    const iCold = coldSample.length > 0
      ? coldSample.reduce((m, p) => Math.max(m, Number((p.full_dev || p.micro_screen).signed_gain)), -Infinity)
      : null;

    let budgetRegime = 'BALANCED';
    let hotShiftMinFrac = null;
    if (state.scope_exhausted) {
      budgetRegime = 'SHELL_EXHAUSTED_ESCALATE';
      hotShiftMinFrac = 1.0;
    } else if (iCold !== null && iCold < t.cold_shift_mpes_mult * state.mpes) {
      budgetRegime = 'ADAPTIVE_SHIFT_TO_HOT';
      hotShiftMinFrac = t.hot_shift_frac;
    }
    state.budget_regime = budgetRegime;

    // DGM Parent Ranking over evaluated non-zero-trigger proposals
    const evaluated = state.proposals.filter((p) => (p.full_dev || p.micro_screen) && p.status !== 'ZERO_TRIGGER_DEAD_END');
    const gains = evaluated.map((p) => Number((p.full_dev || p.micro_screen).signed_gain));
    const minG = gains.length > 0 ? Math.min(...gains) : 0;
    const maxG = gains.length > 0 ? Math.max(...gains) : 0;
    const [wq, wb, ws] = Array.isArray(t.dgm_weights) && t.dgm_weights.length === 3 ? t.dgm_weights : [0.45, 0.30, 0.25];
    const nDone = Math.max(1, Number(state.probes_completed || 0));
    const wideningCap = Math.ceil(t.widening_c * (nDone ** t.widening_alpha));

    const rankedParents = evaluated.map((p) => {
      const rec = p.full_dev || p.micro_screen;
      const qI = maxG > minG ? (rec.signed_gain - minG) / (maxG - minG) : 0.5;
      let bI = 0.5;
      if (state.qd_archive.length > 1) {
        let sumC = 0;
        let cnt = 0;
        for (const e of state.qd_archive) {
          if (e.id === p.id) continue;
          sumC += computeSafeComp({ ...p, behavior_sig: rec.behavior_sig, slice_gains: rec.slice_gains }, e).value;
          cnt += 1;
        }
        if (cnt > 0) bI = sumC / cnt;
      }
      const sI = Math.min(1, Number(rec.surprise?.surprise_score || 0) / 3.5);
      const kI = Number(p.children_count || 0);
      const weight = round4Plain((wq * qI + wb * bI + ws * sI) / (1 + kI));
      return {
        id: p.id,
        axis: p.axis,
        lane: p.lane,
        status: p.status,
        signed_gain: rec.signed_gain,
        children_count: kI,
        parent_widening_remaining: Math.max(0, wideningCap - kI),
        dgm_weight: weight,
        artifact_excerpt: rec.artifact_excerpt || '',
      };
    }).sort((a, b) => b.dgm_weight - a.dgm_weight).slice(0, topK);

    // Top 2 complementary pairs in qd_archive
    const pairs = [];
    const A = state.qd_archive || [];
    for (let i = 0; i < A.length; i += 1) {
      for (let j = i + 1; j < A.length; j += 1) {
        const c = computeSafeComp(A[i], A[j]);
        pairs.push({
          a: A[i].id,
          b: A[j].id,
          niches: [A[i].primary_niche, A[j].primary_niche],
          lanes: [A[i].lane, A[j].lane],
          safe_comp: c.value,
          comp_basis: c.basis,
        });
      }
    }
    pairs.sort((x, y) => y.safe_comp - x.safe_comp);

    // EvoDiverse Cold<->Hot transfer telemetry
    const transfers = state.proposals.filter((p) => p.transfer_from_lane && (p.full_dev || p.micro_screen));
    const survived = transfers.filter((p) => ['SCREEN_PASSED', 'STEPPING_STONE', 'CANDIDATE_TRACK'].includes(p.status));
    const transferRate = transfers.length > 0 ? round4Plain(survived.length / transfers.length) : null;

    // Advance wave counter if below max_waves and at least one probe finished in current wave
    if (state.current_wave < state.max_waves && state.probes_completed > 0) {
      state.wave_telemetry.push({
        wave: state.current_wave,
        probes_completed: state.probes_completed,
        i_cold: iCold !== null ? round4Plain(iCold) : null,
        budget_regime: budgetRegime,
        archive_size: A.length,
        anomalies: state.anomalies.length,
        at: new Date().toISOString(),
      });
      state.current_wave += 1;
    }

    persistState(runDirAbs, state);

    const remainingProbes = Math.max(0, state.probes_total - state.probes_completed);
    return {
      exitCode: 0,
      payload: {
        ok: true,
        depth: state.depth,
        current_wave: state.current_wave,
        max_waves: state.max_waves,
        probes_completed: state.probes_completed,
        probes_total: state.probes_total,
        remaining_probes: remainingProbes,
        reclaimed_stale_leases: reclaimed.length,
        i_cold: iCold !== null ? round4Plain(iCold) : null,
        budget_regime: budgetRegime,
        ...(hotShiftMinFrac !== null ? { recommended_hot_min_probes: Math.ceil(remainingProbes * hotShiftMinFrac) } : {}),
        widening_cap: wideningCap,
        hot_axis_omega_widening_exempt: true,
        ranked_parents: rankedParents,
        crossover_pairs: pairs.slice(0, 2),
        transfer_telemetry: {
          total: transfers.length,
          survived: survived.length,
          transfer_survival_rate: transferRate,
        },
        open_anomalies: state.anomalies.filter((an) => {
          const p = state.proposals.find((x) => x.id === an.id);
          return p && Number(p.anomaly_diag_count || 0) === 0;
        }),
        meta_scratchpad_digest: (state.meta_scratchpad || []).join(' | ').slice(0, t.scratchpad_max_chars),
      },
    };
  }, { label: 'discover-state' });

  emit(res.payload, pretty, res.exitCode);
}

function closeRunInternal(runDirAbs, state, reason, distill) {
  reclaimStaleInflight(state);
  const nowIso = new Date().toISOString();
  const warnings = [];
  const isAudit = state.mode === 'audit';
  if (isAudit) {
    if (reason !== 'ABORTED') {
      if ((state.audit_checks || []).length === 0 && (state.verified_facts || []).length === 0) {
        state.audit_evidence_empty = true;
        warnings.push('AUDIT_EVIDENCE_EMPTY: audit run closed with 0 audit_checks and 0 verified_facts');
      }
      if (!state.oracle_audit) {
        warnings.push('AUDIT_ORACLE_MISSING: audit run closed without oracle_audit');
      }
      if (reason === 'COMPLETE' && (state.probe_to_prod_gaps || []).length === 0) {
        warnings.push('AUDIT_GAPS_MISSING: audit run closed as COMPLETE without probe_to_prod_gaps');
      }
    }
  } else {
    let ledgerDataRows = 0;
    const ledgerPath = path.join(runDirAbs, 'probe-ledger.tsv');
    try {
      if (fs.existsSync(ledgerPath)) {
        const lines = fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/).filter((ln) => ln.trim().length > 0);
        ledgerDataRows = Math.max(0, lines.length - 1);
      }
    } catch {
      // ignore unreadable ledger
    }
    if (Number(state.probes_completed || 0) === 0 && (ledgerDataRows >= 2 || reason === 'COMPLETE' || reason === 'STOP_BELOW_MPES')) {
      state.control_plane_bypassed = true;
      warnings.push('CONTROL_PLANE_BYPASSED: discovery closed with probes_completed=0 despite completed run or external probe-ledger rows — OE/QD archive, surprise, and multi-wave selection did not execute');
    } else if (
      Number(state.max_waves || 1) >= 2 &&
      Number(state.probes_completed || 0) > 0 &&
      Number(state.current_wave || 1) === 1 &&
      (!Array.isArray(state.wave_telemetry) || state.wave_telemetry.length === 0) &&
      reason !== 'ABORTED' &&
      reason !== 'SCOPE_EXHAUSTED'
    ) {
      warnings.push('SINGLE_WAVE_ONLY: select was never called to advance past Wave 1');
    }

    const fullProps = (state.proposals || []).filter((p) => p.full_dev);
    const echoProps = fullProps.filter((p) => p.full_dev.static_echo_of_micro === true);
    if (fullProps.length > 0 && echoProps.length === fullProps.length) {
      state.static_full_dev_echo = true;
      warnings.push(`STATIC_FULL_DEV_ECHO: all ${fullProps.length} full_dev probe(s) returned bit-identical outputs to micro_screen — Wave 2 did not run expanded/higher-fidelity evaluation`);
      const allFast = fullProps.every((p) => Number(p.full_dev.elapsed_ms ?? 999999) < 2000);
      const zeroSurpriseCount = (state.proposals || []).filter((p) => {
        if (p.status === 'ZERO_TRIGGER_DEAD_END') return false;
        const sr = p.full_dev || p.micro_screen;
        return Boolean(sr && sr.surprise && Number(sr.surprise.surprise_score ?? -1) === 0);
      }).length;
      if (fullProps.length >= 2 && allFast && zeroSurpriseCount >= 3) {
        state.post_hoc_replay_suspect = true;
        warnings.push('POST_HOC_REPLAY_SUSPECT: all full_dev probes echoed micro_screen in <2s with >=3 zero-surprise predictions — probes may have been run outside discover-ctl and replayed post-hoc');
      }
    }
    if (reason === 'COMPLETE' && (state.verified_facts || []).length === 0 && (state.audit_checks || []).length === 0) {
      warnings.push('VERIFIED_FACTS_EMPTY: discovery-state.json has 0 verified_facts — record key measured slices via record-state --fact for downstream handoff consumers');
    }
  }
  state.inflight_probes = [];
  state.status = 'closed';
  state.closed_at = nowIso;
  state.close_reason = reason;
  if (reason === 'SCOPE_EXHAUSTED') state.scope_exhausted = true;
  persistState(runDirAbs, state);

  let contractClosed = false;
  const cp = contractPathForRun(runDirAbs);
  if (fs.existsSync(cp)) {
    const loaded = loadContract(cp);
    if (loaded.exists && !loaded.corrupt && loaded.contract.status !== 'closed') {
      const cr = closeContract(runDirAbs, `discover-ctl close: ${reason}`);
      contractClosed = cr.exitCode === 0;
    } else if (loaded.exists && !loaded.corrupt && loaded.contract.status === 'closed') {
      contractClosed = true;
    }
  }

  let distillation = null;
  if (distill) {
    const learnings = [];
    const champ = getArchiveChampion(state.qd_archive);
    if (champ) {
      learnings.push({
        type: champ.signed_gain >= state.mpes ? 'VALIDATED' : 'DECISION',
        summary: `discover(${state.domain}/${state.depth}) top niche "${champ.primary_niche}" via ${champ.id} (${champ.axis}/${champ.lane}): signed_gain=${champ.signed_gain}, niche_gain=${champ.primary_niche_gain}`,
      });
    } else if (isAudit && ((state.verified_facts || []).length > 0 || (state.audit_checks || []).length > 0)) {
      const sampleFacts = (state.verified_facts || []).slice(0, 2).map((f) => (typeof f === 'string' ? f : (f?.summary || JSON.stringify(f)))).join('; ');
      learnings.push({
        type: 'VALIDATED',
        summary: `discover-audit(${state.domain}): ${(state.audit_checks || []).length} check(s), ${(state.verified_facts || []).length} fact(s)${sampleFacts ? ` — ${sampleFacts}` : ''}`.slice(0, 240),
      });
    }
    if (state.falsified_dead_ends.length > 0) {
      const topDead = state.falsified_dead_ends.slice(0, 3).map((d) => (d?.id ? `${d.id}:${d.reason || 'FALSIFIED'}` : (d?.summary || String(d)))).join(', ');
      learnings.push({
        type: 'DEAD_END',
        summary: `discover falsified ${state.falsified_dead_ends.length} probe(s) (${topDead}) under ${state.budget_regime}`,
      });
    }
    const playbook = [];
    if (state.failure_manifold.length > 0) {
      playbook.push({
        category: 'PROBE',
        summary: `2D failure manifold slices: ${state.failure_manifold.map((s) => `${s.key}(n=${s.support})`).join(', ')}`,
      });
    } else if (isAudit && (state.audit_checks || []).length > 0) {
      playbook.push({
        category: 'PROBE',
        summary: `audit checks: ${(state.audit_checks || []).slice(0, 4).map((c) => c.id).join(', ')}`,
      });
    }
    if (state.meta_scratchpad.length > 0) {
      playbook.push({
        category: 'SEARCH',
        summary: state.meta_scratchpad.slice(-2).join(' ; ').slice(0, 240),
      });
    }
    distillation = {
      learnings_candidates: learnings.slice(0, 2),
      playbook_candidates: playbook.slice(0, 2),
    };
  }

  return {
    ok: true,
    status: 'closed',
    close_reason: reason,
    closed_at: nowIso,
    scope_exhausted: state.scope_exhausted,
    contract_closed: contractClosed,
    ...(state.control_plane_bypassed ? { control_plane_bypassed: true } : {}),
    ...(state.static_full_dev_echo ? { static_full_dev_echo: true } : {}),
    ...(state.post_hoc_replay_suspect ? { post_hoc_replay_suspect: true } : {}),
    ...(state.audit_evidence_empty ? { audit_evidence_empty: true } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(distillation ? { distillation } : {}),
  };
}

function cmdHandoffCheck(flags) {
  const pretty = Boolean(flags.pretty);
  const repoRoot = resolveRepoRoot(process.cwd());
  if (!flags['run-dir']) fail('missing_run_dir', '--run-dir is required', 2, {}, pretty);
  const rd = resolveRunDirInsideAutoresearch(repoRoot, flags['run-dir']);
  if (!rd.ok) fail('invalid_run_dir', rd.error, 2, {}, pretty);
  const runDirAbs = rd.absReal;

  const trackId = String(flags['track-id'] || '').trim();
  const receiptId = String(flags['receipt-id'] || '').trim();
  if (!trackId) fail('missing_track_id', '--track-id is required', 2, {}, pretty);
  const confirmReceiptId = flags['confirm-receipt-id'] ? String(flags['confirm-receipt-id']).trim() : null;
  const liveCoupled = flags['live-coupled'] !== undefined ? parseBoolStrict('live-coupled', flags['live-coupled']) : false;

  const res = withFileLock(stateLockPathForRun(runDirAbs), () => {
    const state = loadVerifiedState(runDirAbs);
    const isAudit = state.mode === 'audit';
    if (!isAudit && !receiptId) {
      return { exitCode: 2, payload: { ok: false, reason: 'missing_receipt_id', error: '--receipt-id is required' } };
    }
    const hp = state.holdout_patterns || [];
    const t = state.thresholds;
    const blockers = [];
    const blockerHints = [];
    const warnings = [];

    if (!state.oracle_audit) blockers.push('oracle_audit_missing');

    // Live-Parity Hard Halt Gate (discover.md:78,82)
    const liveParityStatus = String(state.oracle_audit?.live_parity_status || 'NOT_APPLICABLE');
    const liveParityBlocked = liveCoupled && liveParityStatus === 'LIVE_PARITY_UNAVAILABLE';

    // Probe-to-prod gaps check (inline/file flag overrides or uses recorded state)
    let gaps = state.probe_to_prod_gaps || [];
    if (flags['probe-to-prod-gaps']) {
      gaps = readSafeJsonFile(flags['probe-to-prod-gaps'], repoRoot, hp, true);
    }
    if (!Array.isArray(gaps) || gaps.length === 0) {
      blockers.push('probe_to_prod_gaps_missing');
      blockerHints.push('--probe-to-prod-gaps must be ["none"] or an array of {gap, impact, guard_plan} objects with non-empty strings');
    } else {
      const validGaps =
        (gaps.length === 1 && gaps[0] === 'none') ||
        gaps.every((g) => g && typeof g === 'object' && g.gap && g.impact && g.guard_plan);
      if (!validGaps) {
        blockers.push('probe_to_prod_gaps_invalid');
        blockerHints.push('--probe-to-prod-gaps must be ["none"] or an array of {gap, impact, guard_plan} objects with non-empty strings');
      }
    }

    let prop = null;
    let belowMpes = false;
    let gatePath = 'SINGLE_PROBE_RAW_MPES';
    let requiredBar = state.mpes;
    let signedGain = null;
    let mEff = 0;
    let satEligible = false;
    let singleDevUnconfirmedScalar = false;

    if (isAudit) {
      gatePath = 'AUDIT_EVIDENCE_GATE';
      requiredBar = null;
      if ((state.audit_checks || []).length === 0 && (state.verified_facts || []).length === 0) {
        blockers.push('audit_evidence_missing');
        blockerHints.push('Run at least one "probe --stage audit_check" or record measured "record-state --fact" entries before handoff.');
      }
    } else {
      if (!state.baseline) blockers.push('baseline_not_locked');

      // Locate receipt strictly inside proposals[].full_dev (receipt-bound, never self-reported)
      prop = state.proposals.find((p) => p.full_dev && p.full_dev.receipt_slug === receiptId);
      if (!prop) {
        return {
          exitCode: 3,
          payload: {
            ok: false,
            reason: 'receipt_not_found_or_not_full_dev',
            error: `No promotable full_dev receipt matching "${receiptId}"`,
          },
        };
      }
      if (!prop.promotable) blockers.push('proposal_non_promotable');
      const fd = prop.full_dev;
      signedGain = fd.signed_gain;
      if (!fd.guard_passed) blockers.push('full_dev_guard_failed');
      if (fd.static_echo_of_micro === true) {
        warnings.push('STATIC_FULL_DEV_ECHO: full_dev receipt is bit-identical to micro_screen (same metric, slice_gains, denominator, and behavior_sig) — verify full_dev expanded evaluation fidelity rather than replaying cached micro_screen JSON');
      }

      // Full denominator check
      const denomTotal = Number(fd.denominator?.total ?? 0);
      if (!Number.isFinite(denomTotal) || denomTotal <= 0) {
        blockers.push('full_denominator_missing');
        blockerHints.push('Probe receipt must emit top-level "denominator": {"total": <positive_int>} (e.g. {"total": 244}) so full-denominator accounting is auditable.');
      }

      // Base-slice non-regression
      if (fd.base_slice_delta !== null && fd.base_slice_delta < -t.base_slice_tol - 1e-12) {
        blockers.push(`base_slice_regressed:${fd.base_slice_delta}`);
      }

      // DRQ must_not_regress_slices non-regression vs state.baseline
      for (const mnr of state.must_not_regress_slices || []) {
        const g = fd.slice_gains?.[mnr];
        if (typeof g === 'number' && g < -t.base_slice_tol - 1e-12) {
          blockers.push(`must_not_regress_slice_failed:${mnr}=${g}`);
        }
      }

      satEligible = Boolean(fd.satellite_eligible);

      // Dumb baseline beat check (if dumb_baseline has numeric metric; skip for guard-passing Shape C satellites evaluated on blend Sharpe/Calmar/DD)
      if (
        state.dumb_baseline &&
        Number.isFinite(Number(state.dumb_baseline.metric)) &&
        !(satEligible && fd.guard_passed)
      ) {
        const dumbMetric = Number(state.dumb_baseline.metric);
        if (!isStrictlyBetterMetric(fd.metric, dumbMetric, state.direction)) {
          blockers.push(`failed_dumb_baseline:${fd.metric}_vs_${dumbMetric}`);
        }
      }

      // Effective multiplicity M_eff (applies in shallow/standard/deep whenever M_eff >= 2)
      const nFull = Number(state.full_used || 0);
      const nMicro = Number(state.micro_used || 0);
      mEff = nFull + Math.ceil(t.micro_eff_weight * nMicro);

      belowMpes = fd.signed_gain < state.mpes - 1e-12;

      if (mEff >= 2) {
        // Try Path A first (strict conjunction + confirm_baseline anchored)
        const cd = prop.confirm_dev;
        const confirmMatches = Boolean(cd && (!confirmReceiptId || cd.receipt_slug === confirmReceiptId));
        if (confirmReceiptId && (!cd || cd.receipt_slug !== confirmReceiptId)) {
          blockers.push('confirm_receipt_not_found');
        }
        if (confirmMatches && cd.confirm_split_verified === true) {
          gatePath = 'PATH_A_CONFIRM_DEV';
          requiredBar = state.mpes;
          if (!cd.guard_passed) blockers.push('confirm_dev_guard_failed');
          const cDenom = Number(cd.denominator?.total ?? 0);
          if (!Number.isFinite(cDenom) || cDenom <= 0) blockers.push('confirm_denominator_missing');
          if (cd.base_slice_delta !== null && cd.base_slice_delta < -t.base_slice_tol - 1e-12) {
            blockers.push(`confirm_base_slice_regressed:${cd.base_slice_delta}`);
          }
          for (const mnr of state.must_not_regress_slices || []) {
            const g = cd.slice_gains?.[mnr];
            if (typeof g === 'number' && g < -t.base_slice_tol - 1e-12) {
              blockers.push(`confirm_must_not_regress_failed:${mnr}=${g}`);
            }
          }
          if (cd.signed_gain < state.mpes - 1e-12) {
            if (satEligible && cd.satellite_eligible === true) {
              belowMpes = false;
              gatePath = `${gatePath}+SATELLITE_SHAPE_C`;
            } else {
              belowMpes = true;
              blockers.push(`confirm_below_mpes:${cd.signed_gain}<${state.mpes}`);
            }
          }
        } else {
          if (cd && cd.confirm_split_verified !== true) {
            warnings.push(`CONFIRM_SPLIT_UNVERIFIED:${cd.confirm_proof_reason || 'failed'}`);
          }
          // Try Path B1 (paired item/fold SE_paired, unit-consistent, n >= 10)
          const paired = fd.paired_se;
          const seRep = Number(prop.se_rep || 0);
          if (paired && paired.ok === true && !cd) {
            gatePath = 'PATH_B1_PAIRED_SE';
            const seTotal = Math.sqrt((paired.se_paired ** 2) + (seRep ** 2));
            const multBar = seTotal * Math.sqrt(2 * Math.log(Math.max(2, mEff)));
            requiredBar = round4Plain(Math.max(state.mpes, multBar));
            if (satEligible && fd.guard_passed && blockers.length === 0) {
              belowMpes = false;
              gatePath = `${gatePath}+SATELLITE_SHAPE_C`;
            } else if (fd.signed_gain < requiredBar - 1e-12) {
              belowMpes = true;
              blockers.push(`path_b1_multiplicity_failed:${fd.signed_gain}<${requiredBar}`);
            }
          } else {
            // Path B2: Scalar / unpaired / unit-mismatched / unverified confirm fallback
            // SE_rep NEVER substitutes for missing SE_paired
            gatePath = 'PATH_B2_SCALAR_MULTIPLICITY';
            const scalarFloor = state.mpes * (1 + t.scalar_mult_c * Math.log(Math.max(2, mEff)));
            const repBar = seRep * Math.sqrt(2 * Math.log(Math.max(2, mEff)));
            requiredBar = round4Plain(Math.max(scalarFloor, repBar));
            singleDevUnconfirmedScalar = true;
            warnings.push('SINGLE_DEV_UNCONFIRMED_SCALAR');
            if (paired && paired.ok === false && paired.reason) {
              warnings.push(`path_b1_fallback:${paired.reason}`);
            }
            if (satEligible && fd.guard_passed && blockers.length === 0) {
              belowMpes = false;
              gatePath = `${gatePath}+SATELLITE_SHAPE_C`;
            } else if (fd.signed_gain < requiredBar - 1e-12) {
              belowMpes = true;
              blockers.push(`path_b2_scalar_floor_failed:${fd.signed_gain}<${requiredBar}`);
            }
          }
        }
      } else if (satEligible && belowMpes && fd.guard_passed && blockers.length === 0) {
        belowMpes = false;
        gatePath = `${gatePath}+SATELLITE_SHAPE_C`;
      }
    }

    let verdict = 'PASS';
    let handoffStatus = 'COMPLETE';
    let recommendation = 'PROCEED_TO_EXECUTOR';
    if (liveParityBlocked) {
      verdict = 'LIVE_PARITY_BLOCKED';
      handoffStatus = 'LIVE_PARITY_BLOCKED';
      recommendation = 'HALT_LIVE_PARITY_BLOCKED';
    } else if (belowMpes) {
      verdict = 'BELOW_MPES';
      handoffStatus = 'COMPLETE';
      recommendation = 'STOP_BELOW_MPES';
    } else if (blockers.length > 0) {
      verdict = 'BLOCKED';
      handoffStatus = 'BLOCKED';
      recommendation = 'FIX_BLOCKERS_BEFORE_HANDOFF';
    }

    state.last_handoff_check = {
      track_id: trackId,
      receipt_id: receiptId || null,
      verdict,
      handoff_status: handoffStatus,
      gate_path: gatePath,
      blockers: [...blockers],
      warnings: [...warnings],
      checked_at: new Date().toISOString(),
    };

    let closeResult = null;
    let closeSkippedDueToBlockers = false;
    if (flags.close) {
      if (verdict === 'BLOCKED') {
        closeSkippedDueToBlockers = true;
        persistState(runDirAbs, state);
      } else {
        const closeReason = liveParityBlocked
          ? 'LIVE_PARITY_BLOCKED'
          : (belowMpes ? 'STOP_BELOW_MPES' : 'COMPLETE');
        closeResult = closeRunInternal(runDirAbs, state, closeReason, Boolean(flags.distill));
      }
    } else {
      persistState(runDirAbs, state);
    }

    const passed = verdict === 'PASS';
    return {
      exitCode: passed ? 0 : 3,
      payload: {
        ok: passed,
        track_id: trackId,
        proposal_id: prop ? prop.id : null,
        receipt_id: receiptId || null,
        verdict,
        handoff_status: handoffStatus,
        recommendation,
        gate_path: gatePath,
        m_eff: mEff,
        signed_gain: signedGain,
        required_bar: requiredBar,
        below_mpes: belowMpes,
        satellite_eligible: satEligible,
        live_parity_blocked: liveParityBlocked,
        single_dev_unconfirmed_scalar: singleDevUnconfirmedScalar,
        blockers,
        blocker_hints: blockerHints,
        warnings,
        probe_to_prod_gaps: gaps,
        ...(closeSkippedDueToBlockers ? { close_skipped_due_to_blockers: true } : {}),
        ...(closeResult ? { close: closeResult } : {}),
      },
    };
  }, { label: 'discover-state' });

  emit(res.payload, pretty, res.exitCode);
}

function cmdClose(flags) {
  const pretty = Boolean(flags.pretty);
  const repoRoot = resolveRepoRoot(process.cwd());
  if (!flags['run-dir']) fail('missing_run_dir', '--run-dir is required', 2, {}, pretty);
  const rd = resolveRunDirInsideAutoresearch(repoRoot, flags['run-dir']);
  if (!rd.ok) fail('invalid_run_dir', rd.error, 2, {}, pretty);
  const runDirAbs = rd.absReal;

  const reason = String(flags.reason || '').trim().toUpperCase();
  if (!VALID_CLOSE_REASONS.has(reason)) {
    fail('invalid_close_reason', `--reason must be COMPLETE|SCOPE_EXHAUSTED|STOP_BELOW_MPES|LIVE_PARITY_BLOCKED|ABORTED`, 2, {}, pretty);
  }

  const res = withFileLock(stateLockPathForRun(runDirAbs), () => {
    const state = loadVerifiedState(runDirAbs);
    if (String(state.status || '').toLowerCase() === 'closed' || state.closed_at) {
      if (state.close_reason === reason) {
        return {
          exitCode: 0,
          payload: {
            ok: true,
            already_closed: true,
            status: 'closed',
            close_reason: reason,
            closed_at: state.closed_at,
          },
        };
      }
      return {
        exitCode: 3,
        payload: {
          ok: false,
          reason: 'run_already_closed',
          error: `Run is already closed with reason "${state.close_reason}"; cannot overwrite to "${reason}"`,
          current_close_reason: state.close_reason,
        },
      };
    }
    if (reason === 'COMPLETE' && state.last_handoff_check) {
      if (state.last_handoff_check.verdict === 'BLOCKED') {
        return {
          exitCode: 3,
          payload: {
            ok: false,
            reason: 'handoff_check_blocked',
            error: 'Cannot close as COMPLETE while last handoff-check verdict is BLOCKED',
            blockers: state.last_handoff_check.blockers || [],
            hint: 'Fix the blockers and re-run handoff-check until PASS, or close explicitly with --reason ABORTED|SCOPE_EXHAUSTED|STOP_BELOW_MPES',
          },
        };
      }
      if (state.last_handoff_check.verdict === 'LIVE_PARITY_BLOCKED') {
        return {
          exitCode: 3,
          payload: {
            ok: false,
            reason: 'handoff_check_live_parity_blocked',
            error: 'Cannot close as COMPLETE while last handoff-check verdict is LIVE_PARITY_BLOCKED',
            hint: 'Close with --reason LIVE_PARITY_BLOCKED or resolve live parity and re-run handoff-check',
          },
        };
      }
    }
    const payload = closeRunInternal(runDirAbs, state, reason, Boolean(flags.distill));
    return { exitCode: 0, payload };
  }, { label: 'discover-state' });

  emit(res.payload, pretty, res.exitCode);
}

function usage() {
  console.log(
    'Usage: discover-ctl.mjs <init|record-state|propose|probe|select|handoff-check|close> [options]\n' +
    '  init          --run-dir <d> [--mode search|audit] [--domain auto|<dom>] [--depth auto|shallow|standard|deep] [--metric <m> --direction <higher_is_better|lower_is_better>] [--mpes auto|<f>] [...]\n' +
    '  record-state  --run-dir <d> [--baseline-anchor ...] [--baseline-slices <json|@file>] [--oracle-audit ...] [--fact ...] [--falsified <json|@file>] [--slice ...] [--scratchpad ...] [--scope-exhausted true|false]\n' +
    '  propose       --run-dir <d> (--batch <json|@file> | --id <H> --tier <micro_screen|full_dev> --axis <A|B|C|D|omega> --lane <cold_in_shell|hot_greenfield> --mechanism-sig <s> --target-slices <csv> --discriminates-fork <t> --hypothesis <t> --rationale <r> --pred-gain <f> --pred-slices <json> --prior-conf <f>)\n' +
    '  probe         --run-dir <d> (--id <H|BASELINE|BASELINE_CONFIRM|CHECK_ID> | --batch-ids <csv>) --stage <baseline|confirm_baseline|micro_screen|full_dev|confirm_dev|variance_repeat|anomaly_diag|audit_check> --cmd <c> [--timeout <s>]\n' +
    '  select        --run-dir <d> [--k <n>]\n' +
    '  handoff-check --run-dir <d> --track-id <T> [--receipt-id <slug>] [--confirm-receipt-id <slug>] [--probe-to-prod-gaps <json|@file|file>] [--live-coupled true|false] [--close]\n' +
    '  close         --run-dir <d> --reason <COMPLETE|SCOPE_EXHAUSTED|STOP_BELOW_MPES|LIVE_PARITY_BLOCKED|ABORTED> [--distill]'
  );
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    usage();
    process.exit(0);
  }
  const sub = argv[0];
  const { flags } = parseArgs(argv.slice(1));
  if (flags.help) {
    usage();
    process.exit(0);
  }
  try {
    switch (sub) {
      case 'init': return cmdInit(flags);
      case 'record-state': return cmdRecordState(flags);
      case 'propose': return cmdPropose(flags);
      case 'probe': return cmdProbe(flags);
      case 'select': return cmdSelect(flags);
      case 'handoff-check': return cmdHandoffCheck(flags);
      case 'close': return cmdClose(flags);
      default:
        fail('unknown_subcommand', `Unknown subcommand: "${sub}"`, 2, {}, Boolean(flags.pretty));
    }
  } catch (err) {
    fail(err.code || 'discover_ctl_error', err.message || String(err), err.exitCode || 1, {}, Boolean(flags.pretty));
  }
}

main();
