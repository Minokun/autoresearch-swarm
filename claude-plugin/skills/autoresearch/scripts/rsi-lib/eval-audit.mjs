import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  canonicalJson,
  evalAuditLockPathForRun,
  realpathSafe,
  sha256FileChunked,
  toPosix,
  withFileLock,
  writeJsonAtomic,
} from './locks.mjs';
import { computeGuardMargins, parseNumericMetric } from './drift.mjs';
import { isProtectedEvalPath, REPAIR_PATCH_REL_RE } from './stones.mjs';
import { extractObjectivesFromEval } from './pareto.mjs';
import {
  computeContractSha256,
  contractPathForRun,
  loadContract,
  resolveRunDirInsideAutoresearch,
} from './contract.mjs';

export const EVAL_AUDIT_FILE = 'eval-audit.json';
export const EVAL_AUDIT_MAX_REPEATS = 5;
export const EVAL_AUDIT_DEFAULT_REPEATS = 2;
export const EVAL_AUDIT_MAX_SPLIT_BYTES = 20 * 1024 * 1024;
export const EVAL_AUDIT_MIN_SPLIT_POWER = 10;
export const EVAL_AUDIT_NOISE_WARN_REL_SPREAD = 0.02;
export const EVAL_AUDIT_SLOW_MEDIAN_MS = 15000;

const CONTROL_PLANE_OUT_RE = /(?:^|\/)(?:rsi-manifest\.json|guard-margins\.jsonl|guard-margin-drift\.json|pareto-frontier\.json|holdout-ledger\.json|LEARNINGS\.utility\.json|outcome-contract\.json|eval-audit\.json|eval-attest\.jsonl|route-plan\.json|orchestrator-state\.json|external-caps-policy\.json|probes\/index\.json)$/i;
export const PROBE_RESULT_REL_RE = /(?:^|\/)probes\/.*\.result\.json$/i;
export const VIEWER_EXTRA_DENY_RE = /(?:^|\/)(?:LEARNINGS\.utility\.json|LEARNINGS\.md|playbook\.md|last_diagnostics\.json|seen-hashes\.json)(?:$)|(?:^|\/)autoresearch\/sim(?:\/|$)|(?:^|\/)repairs(?:\/|$)|\.(?:next|lock)$|\.tmp\./i;
export const ALL_CONTROL_PLANE_BASENAMES = Object.freeze([
  'rsi-manifest.json',
  'rsi-results.tsv',
  'sim-memory.json',
  'initial-untracked.json',
  'swarm-state.json',
  'swarm-board.jsonl',
  'stepping-stones.json',
  'probe-ledger.tsv',
  'discovery-state.json',
  'stage-ledger.json',
  'research-charter.md',
  'holdout-ledger.json',
  'incumbent_items.json',
  'prev_incumbent_items.json',
  'last_rejected_items.json',
  'regret-digest.json',
  'regret-streaks.json',
  'eval-amendments.json',
  'guard-margins.jsonl',
  'guard-margin-drift.json',
  'pareto-frontier.json',
  'outcome-contract.json',
  'eval-audit.json',
  'route-plan.json',
  'orchestrator-state.json',
  'external-caps-policy.json',
  'eval-attest.jsonl',
]);
const ALL_CONTROL_PLANE_BASENAME_SET = new Set(ALL_CONTROL_PLANE_BASENAMES);
const GUARD_RULE_KEY_RE = /^([A-Za-z0-9_.:-]+)\s*(<=|>=|==|!=|<|>)\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)$/;
const SPLIT_ID_KEYS = ['id', 'case_id', 'uid', 'sample_id'];
const SPLIT_CONTAINER_KEYS = ['items', 'cases', 'samples', 'data'];

const INLINE_INTERPRETER_EXES = new Set(['node', 'bun', 'deno', 'python', 'python3', 'ruby', 'perl']);
const INLINE_FLAG_RE = /^(?:-(?:e|p|c|r)|--eval(?:=|$)|--print(?:=|$)|--command(?:=|$))/;
const INLINE_SHORT_BUNDLE_RE = /^-[a-zA-Z]*[epcr][a-zA-Z]*$/;
const PRIVATE_CACHE_RE = /(?:^|[\s'"`\/\\])(?:__pycache__|\.pytest_cache|\.mypy_cache|\.cache\/|offline_cache[^\s'"`]*|[^\s'"`]+\.pkl\b)/i;
const IMPORT_LINE_RE = /(?:^\s*(?:from\s+([A-Za-z0-9_./-]+)\s+import|import\s+([A-Za-z0-9_.,\s-]+))|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s+.*?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\))/gm;

const SCAFFOLD_TEMPLATE = {
  metric: 0.0,
  guard_passed: true,
  guard_metrics: {
    latency_ms: 0,
    error_rate: 0,
  },
  diagnostics: {
    item_scores: [
      { id: 'case_001', passed: true, score: 1.0, cluster_id: 'default' },
    ],
    top_error_buckets: [
      { bucket: 'example_failure_mode', count: 0 },
    ],
  },
};

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function evalAuditPathForRun(runDirAbs) {
  return path.join(runDirAbs, EVAL_AUDIT_FILE);
}

export function computeCommandHashes(cmds = {}) {
  const out = {};
  for (const [k, v] of Object.entries(cmds)) {
    if (v && String(v).trim()) {
      out[k] = sha256Hex(String(v).trim());
    }
  }
  return out;
}

function hashSplitRecord(rec) {
  if (rec !== null && typeof rec === 'object' && !Array.isArray(rec)) {
    for (const k of SPLIT_ID_KEYS) {
      if (Object.prototype.hasOwnProperty.call(rec, k) && rec[k] !== null && rec[k] !== undefined) {
        const s = String(rec[k]).trim();
        if (s) return sha256Hex(`id:${s}`);
      }
    }
    return sha256Hex(`obj:${canonicalJson(rec)}`);
  }
  const s = String(rec ?? '').trim();
  if (!s) return null;
  return sha256Hex(`line:${s}`);
}

function parseDelimitedLine(line, delim) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delim && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

/**
 * Parse a split file into a Set of SHA-256 hex hashes ONLY.
 * Never returns, logs, or retains raw text or raw sample IDs.
 */
export function parseSplitItemHashes(rawText, filePath = '') {
  const hashes = new Set();
  const text = String(rawText || '');
  const ext = path.extname(String(filePath || '')).toLowerCase();

  if (ext === '.jsonl' || ext === '.ndjson') {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = trimmed;
      }
      const h = hashSplitRecord(parsed);
      if (h) hashes.add(h);
    }
    return hashes;
  }

  if (ext === '.json') {
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('invalid_json_split');
    }
    let arr = null;
    if (Array.isArray(parsed)) {
      arr = parsed;
    } else if (parsed && typeof parsed === 'object') {
      for (const k of SPLIT_CONTAINER_KEYS) {
        if (Array.isArray(parsed[k])) {
          arr = parsed[k];
          break;
        }
      }
    }
    if (!arr) {
      throw new Error('unsupported_json_split_shape');
    }
    for (const rec of arr) {
      const h = hashSplitRecord(rec);
      if (h) hashes.add(h);
    }
    return hashes;
  }

  if (ext === '.csv' || ext === '.tsv') {
    const delim = ext === '.tsv' ? '\t' : ',';
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return hashes;
    let startIdx = 0;
    let idColIdx = -1;
    const headerCols = parseDelimitedLine(lines[0], delim).map((c) => c.toLowerCase());
    for (const key of SPLIT_ID_KEYS) {
      const idx = headerCols.indexOf(key);
      if (idx >= 0) {
        idColIdx = idx;
        startIdx = 1;
        break;
      }
    }
    if (startIdx === 0 && lines.length > 1) {
      const looksLikeHeader = headerCols.length > 1 && headerCols.every((c) => /^[a-z_][a-z0-9_ -]*$/i.test(c));
      if (looksLikeHeader) startIdx = 1;
    }
    for (let i = startIdx; i < lines.length; i += 1) {
      const line = lines[i];
      if (idColIdx >= 0) {
        const cols = parseDelimitedLine(line, delim);
        const idVal = String(cols[idColIdx] ?? '').trim();
        hashes.add(sha256Hex(idVal ? `id:${idVal}` : `line:${line}`));
      } else {
        hashes.add(sha256Hex(`line:${line}`));
      }
    }
    return hashes;
  }

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    hashes.add(sha256Hex(`line:${trimmed}`));
  }
  return hashes;
}

function normalizeStatusSnapshot(repoRoot, statusObj) {
  const tracked = Array.isArray(statusObj?.trackedChanged)
    ? [...new Set(statusObj.trackedChanged.map((f) => toPosix(f)).filter(Boolean))].sort()
    : [];
  const trackedHashes = {};
  for (const f of tracked) {
    trackedHashes[f] = sha256FileChunked(path.resolve(repoRoot, f));
  }
  const untracked = Array.isArray(statusObj?.untracked)
    ? [...new Set(statusObj.untracked.map((f) => toPosix(f)).filter(Boolean))].sort()
    : [];
  return { tracked, trackedHashes, untracked };
}

function diffStatusSnapshots(pre, post, isTransientCachePath) {
  const ignore = typeof isTransientCachePath === 'function' ? isTransientCachePath : () => false;
  const dirtyTracked = [];
  const preTrackedSet = new Set(pre.tracked);
  for (const f of post.tracked) {
    if (ignore(f)) continue;
    if (!preTrackedSet.has(f) || pre.trackedHashes[f] !== post.trackedHashes[f]) {
      dirtyTracked.push(f);
    }
  }
  const dirtyUntracked = [];
  const preUntrackedSet = new Set(pre.untracked);
  for (const f of post.untracked) {
    if (ignore(f)) continue;
    if (!preUntrackedSet.has(f)) {
      dirtyUntracked.push(f);
    }
  }
  return { dirtyTracked, dirtyUntracked };
}

function unpackCommandRefs(rawRefs) {
  if (Array.isArray(rawRefs)) return { repoFiles: rawRefs, externalFiles: [] };
  return {
    repoFiles: Array.isArray(rawRefs?.repoFiles) ? rawRefs.repoFiles : [],
    externalFiles: Array.isArray(rawRefs?.externalFiles) ? rawRefs.externalFiles : [],
  };
}

function tokenizeShellWords(cmd) {
  const words = [];
  const re = /(?:"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+))/g;
  const text = String(cmd || '');
  let m;
  while ((m = re.exec(text)) !== null) {
    words.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  return words.filter(Boolean);
}

function tokenizeCommand(cmd) {
  return String(cmd || '')
    .split(/[\s'"`()\[\]{}<>|;&=]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

export function detectInlineEvaluator(cmd) {
  const segments = String(cmd || '').split(/(?:&&|\|\||;|\|)/);
  for (const seg of segments) {
    const words = tokenizeShellWords(seg);
    if (words.length === 0) continue;
    let idx = 0;
    while (idx < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx])) idx += 1;
    if (idx >= words.length) continue;
    if (words[idx] === 'env') {
      idx += 1;
      while (idx < words.length && (words[idx].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx]))) idx += 1;
    }
    if (idx >= words.length) continue;
    const exe = path.basename(words[idx]).toLowerCase();
    const rest = words.slice(idx + 1);
    if (INLINE_INTERPRETER_EXES.has(exe)) {
      for (const tok of rest) {
        if (tok === '--') break;
        if (INLINE_FLAG_RE.test(tok) || (tok.startsWith('-') && !tok.startsWith('--') && INLINE_SHORT_BUNDLE_RE.test(tok))) {
          return { inline: true, reason: `inline_${exe}` };
        }
      }
    } else if (exe === 'php') {
      for (const tok of rest) {
        if (tok === '--') break;
        if (tok === '-r' || tok.startsWith('-r') || (tok.startsWith('-') && !tok.startsWith('--') && /^-[a-zA-Z]*r/.test(tok))) {
          return { inline: true, reason: 'inline_php' };
        }
      }
    } else if (exe === 'sh' || exe === 'bash' || exe === 'zsh') {
      for (const tok of rest) {
        if (tok === '--') break;
        if (tok === '-c' || (tok.startsWith('-') && !tok.startsWith('--') && /^-[a-zA-Z]*c/.test(tok))) {
          return { inline: true, reason: `inline_${exe}` };
        }
      }
    }
  }
  return { inline: false, reason: null };
}

function legacyStaticCheckMatches(spec, legacyScope, scriptDirRel, matchesAnyGlob) {
  const cleaned = String(spec || '').trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned) return null;
  const candidates = new Set([toPosix(cleaned), toPosix(cleaned.replace(/\./g, '/'))]);
  if (cleaned.startsWith('.')) {
    candidates.add(toPosix(path.posix.normalize(path.posix.join(scriptDirRel || '.', cleaned))));
  }
  for (const c of candidates) {
    if (!c) continue;
    for (const ext of ['', '.js', '.mjs', '.cjs', '.ts', '.py']) {
      if (matchesAnyGlob(`${c}${ext}`, legacyScope)) return `${c}${ext}`;
    }
  }
  return null;
}

/**
 * 1-hop static lexical coupling check on referenced evaluator scripts against --legacy-scope.
 * Does not cover dynamic importlib/subprocess/multi-hop helpers or env-driven caches.
 */
export function checkArchitectureCoupling(repoRoot, repoFiles, legacyScope, matchesAnyGlob) {
  const hits = [];
  if (!Array.isArray(legacyScope) || legacyScope.length === 0 || typeof matchesAnyGlob !== 'function') {
    return hits;
  }
  const seen = new Set();
  for (const rawRel of repoFiles || []) {
    const rel = toPosix(rawRel);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    const abs = path.resolve(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > 1024 * 1024) continue;
    let text = '';
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const scriptDirRel = toPosix(path.posix.dirname(rel));
    IMPORT_LINE_RE.lastIndex = 0;
    let m;
    while ((m = IMPORT_LINE_RE.exec(text)) !== null) {
      const rawSpec = m[1] || m[2] || m[3] || m[4] || m[5] || '';
      const specs = m[2] ? rawSpec.split(',').map((s) => s.trim().split(/\s+as\s+/)[0]) : [rawSpec];
      for (const spec of specs) {
        const hitPath = legacyStaticCheckMatches(spec, legacyScope, scriptDirRel, matchesAnyGlob);
        if (hitPath) {
          hits.push({ file: rel, rule: 'legacy_scope_import' });
          break;
        }
      }
      if (hits.some((h) => h.file === rel && h.rule === 'legacy_scope_import')) break;
    }
    if (PRIVATE_CACHE_RE.test(text)) {
      hits.push({ file: rel, rule: 'private_cache_ref' });
    }
    for (const g of legacyScope) {
      const literalPrefix = toPosix(String(g || '').split(/[*?[\]{}]/)[0]).replace(/\/+$/, '');
      if (literalPrefix && literalPrefix.length >= 4 && text.includes(literalPrefix)) {
        hits.push({ file: rel, rule: 'hardcoded_legacy_path' });
        break;
      }
    }
  }
  return hits;
}

function mergeGuardMetricsLocal(target, stagePrefix, stageMetrics, stageMetricVal) {
  if (stageMetrics && typeof stageMetrics === 'object') {
    for (const [k, v] of Object.entries(stageMetrics)) {
      target[k] = v;
      if (!/^(verify|confirm|guard)\./.test(k)) {
        target[`${stagePrefix}.${k}`] = v;
      }
    }
  }
  if (typeof stageMetricVal === 'number' && Number.isFinite(stageMetricVal)) {
    target[`${stagePrefix}.metric`] = stageMetricVal;
  }
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function sampleStddev(values, meanVal) {
  if (values.length < 2) return 0;
  const sumSq = values.reduce((acc, v) => acc + (v - meanVal) ** 2, 0);
  return Math.sqrt(sumSq / (values.length - 1));
}

function resolveInsideRepo(repoRoot, rawPath) {
  const repoReal = realpathSafe(repoRoot);
  const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(repoRoot, rawPath);
  const absReal = realpathSafe(candidate);
  const rel = toPosix(path.relative(repoReal, absReal));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, absReal, rel };
  }
  return { ok: true, absReal, rel };
}

function isStrictlyWorse(candMetric, baseMetric, direction, eps = 1e-12) {
  if (!Number.isFinite(candMetric) || !Number.isFinite(baseMetric)) return false;
  if (direction === 'lower_is_better') return candMetric > baseMetric + eps;
  return candMetric < baseMetric - eps;
}

export function validateOutPath(repoRoot, outPath, holdoutPatterns, matchesHoldout, opts = {}) {
  const resolved = resolveInsideRepo(repoRoot, outPath);
  if (!resolved.ok) {
    return { ok: false, reason: 'out_path_outside_repo', error: '--out must resolve inside git repo root' };
  }
  if (Array.isArray(opts.allowedExts) && opts.allowedExts.length > 0) {
    const ext = path.extname(resolved.rel).toLowerCase();
    const allowed = opts.allowedExts.map((e) => String(e).toLowerCase());
    if (!allowed.includes(ext)) {
      return { ok: false, reason: 'out_path_ext_denied', error: `--out extension must be one of: ${allowed.join(', ')}` };
    }
  }
  if (holdoutPatterns.length > 0 && typeof matchesHoldout === 'function' && matchesHoldout(resolved.rel, holdoutPatterns)) {
    return { ok: false, reason: 'out_path_holdout_denied', error: '--out cannot match --holdout pattern' };
  }
  if (isProtectedEvalPath(resolved.rel, matchesHoldout)) {
    return { ok: false, reason: 'out_path_protected_denied', error: '--out cannot target a protected evaluator path' };
  }
  if (opts.protectedHashes && typeof opts.protectedHashes === 'object' && Object.prototype.hasOwnProperty.call(opts.protectedHashes, resolved.rel)) {
    return { ok: false, reason: 'out_path_protected_denied', error: '--out cannot overwrite a pinned protected_hashes file' };
  }
  if (REPAIR_PATCH_REL_RE.test(resolved.rel) || CONTROL_PLANE_OUT_RE.test(resolved.rel)) {
    return { ok: false, reason: 'out_path_control_plane_denied', error: '--out cannot overwrite control-plane or repair files' };
  }
  if (opts.denyAllControlPlane && (ALL_CONTROL_PLANE_BASENAME_SET.has(path.basename(resolved.rel)) || PROBE_RESULT_REL_RE.test(resolved.rel))) {
    return { ok: false, reason: 'out_path_control_plane_denied', error: '--out cannot overwrite control-plane or probe result files' };
  }
  if (opts.extraDenyRe && opts.extraDenyRe.test(resolved.rel)) {
    return { ok: false, reason: 'out_path_control_plane_denied', error: '--out cannot overwrite restricted artifact paths' };
  }
  return { ok: true, absPath: resolved.absReal, relPath: resolved.rel };
}

export function loadEvalAuditDoc(runDirAbs) {
  const fp = evalAuditPathForRun(runDirAbs);
  if (!fs.existsSync(fp)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function collectEvaluatorScriptHashes(repoRoot, commands, extractCommandFileRefs) {
  const repoFiles = new Set();
  const externalFiles = new Set();
  if (typeof extractCommandFileRefs === 'function') {
    for (const [, cmdVal] of commands) {
      if (!cmdVal) continue;
      const refs = unpackCommandRefs(extractCommandFileRefs(cmdVal, repoRoot));
      for (const r of refs.repoFiles) repoFiles.add(toPosix(r));
      for (const e of refs.externalFiles) externalFiles.add(toPosix(e));
    }
  }
  const repoHashes = {};
  for (const rel of Array.from(repoFiles).sort()) {
    const h = sha256FileChunked(path.resolve(repoRoot, rel));
    if (h) repoHashes[rel] = h;
  }
  const extHashes = {};
  for (const absPosix of Array.from(externalFiles).sort()) {
    const h = sha256FileChunked(absPosix);
    if (h) extHashes[absPosix] = h;
  }
  return {
    repoFiles: repoHashes,
    externalFiles: extHashes,
    allRepoList: Array.from(repoFiles).sort(),
  };
}

function hashesEqual(a, b) {
  return canonicalJson(a || {}) === canonicalJson(b || {});
}

export function verifyReusableCheck6Receipt({
  repoRoot,
  evalAuditDoc,
  contract,
  commandHashes,
  evaluatorScriptHashes,
  devSplitPath,
  confirmSplitPath,
}) {
  if (!evalAuditDoc || !contract) return { ok: false, reason: 'missing_doc_or_contract' };
  const strictRec = evalAuditDoc.by_profile?.strict || evalAuditDoc.latest || null;
  const receipt = strictRec?.check6_receipt || null;
  if (!receipt || typeof receipt !== 'object') return { ok: false, reason: 'missing_receipt' };
  // 1) status PASS/WARN + overlaps_zero
  if (!['PASS', 'WARN'].includes(receipt.status) || receipt.overlaps_zero !== true) {
    return { ok: false, reason: 'receipt_not_clean' };
  }
  // 2) contract_sha256 match
  const expectedContractSha = contract.contract_sha256 || computeContractSha256(contract);
  if (receipt.contract_sha256 !== expectedContractSha) {
    return { ok: false, reason: 'receipt_contract_mismatch' };
  }
  // 3) holdout hash match
  const expectedHoldoutSha = contract.split_hashes?.holdout?.content_sha256_only || null;
  if (expectedHoldoutSha && receipt.split_content_hashes?.holdout !== expectedHoldoutSha) {
    return { ok: false, reason: 'receipt_holdout_hash_mismatch' };
  }
  // 4) live-disk dev/confirm match both receipt and contract
  for (const [label, rawPath] of [['dev', devSplitPath], ['confirm', confirmSplitPath]]) {
    const expectedContractSplit = contract.split_hashes?.[label]?.content_sha256 || null;
    if (!expectedContractSplit) continue;
    if (!rawPath) return { ok: false, reason: `missing_live_split_${label}` };
    const resolved = resolveInsideRepo(repoRoot, rawPath);
    if (!resolved.ok || !fs.existsSync(resolved.absReal)) {
      return { ok: false, reason: `unreadable_live_split_${label}` };
    }
    const liveSha = sha256FileChunked(resolved.absReal);
    if (liveSha !== expectedContractSplit || liveSha !== receipt.split_content_hashes?.[label]) {
      return { ok: false, reason: `live_split_mismatch_${label}` };
    }
  }
  // 5) command_hashes & evaluator_script_hashes match
  if (!hashesEqual(strictRec.command_hashes, commandHashes)) {
    return { ok: false, reason: 'command_hashes_mismatch' };
  }
  if (!hashesEqual(strictRec.evaluator_script_hashes, evaluatorScriptHashes)) {
    return { ok: false, reason: 'evaluator_script_hashes_mismatch' };
  }
  return { ok: true, receipt };
}

export function persistEvalAuditRecord(runDirAbs, payload, opts = {}) {
  const fp = evalAuditPathForRun(runDirAbs);
  const runWrite = () => {
    const existing = loadEvalAuditDoc(runDirAbs) || {
      schema_version: '1.0',
      by_profile: { strict: null, explore: null },
      latest: null,
      history: [],
    };
    const nextByProfile = {
      strict: existing.by_profile?.strict || null,
      explore: existing.by_profile?.explore || null,
    };
    const record = {
      profile: payload.profile,
      verdict: payload.verdict,
      ready_for_rsi: payload.ready_for_rsi,
      promotion_eligible: payload.promotion_eligible,
      promotion_blockers: payload.promotion_blockers,
      inline_evaluator: payload.inline_evaluator,
      architecture_coupled: payload.architecture_coupled,
      contract_sha256: payload.contract_sha256,
      command_hashes: payload.command_hashes,
      evaluator_script_hashes: payload.evaluator_script_hashes,
      check6_receipt: payload.check6_receipt,
      audited_at: payload.audited_at,
      rubric_epoch: opts.rubricEpoch ?? existing.latest?.rubric_epoch ?? 1,
      summary: payload.summary,
      checks: payload.checks,
      findings: payload.findings,
    };
    // explore NEVER overwrites by_profile.strict
    nextByProfile[payload.profile] = record;
    const prevLatest = existing.latest || null;
    const history = Array.isArray(existing.history) ? [...existing.history] : [];
    if (prevLatest) {
      history.push({
        profile: prevLatest.profile,
        verdict: prevLatest.verdict,
        promotion_eligible: prevLatest.promotion_eligible,
        contract_sha256: prevLatest.contract_sha256,
        rubric_epoch: prevLatest.rubric_epoch ?? 1,
        audited_at: prevLatest.audited_at,
      });
    }
    const nextDoc = {
      schema_version: '1.0',
      by_profile: nextByProfile,
      latest: record,
      history: history.slice(-30),
    };
    writeJsonAtomic(fp, nextDoc);
    return nextDoc;
  };
  if (opts.alreadyLocked) return runWrite();
  return withFileLock(evalAuditLockPathForRun(runDirAbs), runWrite, { label: 'eval-audit' });
}

export function runEvalAudit(opts, deps) {
  const repoRoot = realpathSafe(opts.repoRoot);
  const profile = opts.profile === 'explore' ? 'explore' : 'strict';
  const isExplore = profile === 'explore';
  const verifyCmd = String(opts.verifyCmd || '').trim();
  const confirmCmd = opts.confirmCmd ? String(opts.confirmCmd).trim() : null;
  const guardCmd = opts.guardCmd ? String(opts.guardCmd).trim() : null;
  const smokeCmd = opts.smokeCmd ? String(opts.smokeCmd).trim() : null;
  const metric = String(opts.metric || '').trim();
  const direction = opts.direction === 'lower_is_better' ? 'lower_is_better' : 'higher_is_better';
  const objectiveMode = opts.objectiveMode === 'pareto' ? 'pareto' : 'scalar';
  const paretoObjectives = Array.isArray(opts.paretoObjectives) ? opts.paretoObjectives : null;
  const guardMetricRules = Array.isArray(opts.guardMetricRules)
    ? opts.guardMetricRules.map((r) => String(r || '').trim()).filter(Boolean)
    : [];
  const scope = Array.isArray(opts.scope) ? opts.scope.map((g) => toPosix(g)).filter(Boolean) : [];
  const legacyScope = Array.isArray(opts.legacyScope) ? opts.legacyScope.map((g) => toPosix(g)).filter(Boolean) : [];
  const holdoutPatterns = Array.isArray(opts.holdoutPatterns)
    ? opts.holdoutPatterns.map((p) => String(p || '').trim()).filter(Boolean)
    : [];
  const rawRepeats = opts.repeats !== undefined ? Number(opts.repeats) : (isExplore ? 1 : EVAL_AUDIT_DEFAULT_REPEATS);
  const repeats = Number.isFinite(rawRepeats)
    ? Math.min(EVAL_AUDIT_MAX_REPEATS, Math.max(1, Math.floor(rawRepeats)))
    : (isExplore ? 1 : EVAL_AUDIT_DEFAULT_REPEATS);
  const rawTimeout = opts.timeoutSec !== undefined ? Number(opts.timeoutSec) : 60;
  const timeoutSec = Number.isFinite(rawTimeout)
    ? Math.min(300, Math.max(1, Math.floor(rawTimeout)))
    : 60;

  const {
    screenCommandJs,
    extractCommandFileRefs,
    matchesAnyGlob,
    matchesHoldout,
    gitStatusPorcelain,
    isTransientCachePath,
    runShellCmd,
    parseEvalOutput,
    extractItemScoresFromDiagnostics,
  } = deps;

  if (!verifyCmd) {
    return {
      exitCode: 2,
      payload: { ok: false, reason: 'missing_verify_cmd', error: '--verify is required for eval-audit' },
    };
  }
  if (!metric) {
    return {
      exitCode: 2,
      payload: { ok: false, reason: 'missing_metric', error: '--metric is required for eval-audit' },
    };
  }

  let runDirAbs = null;
  if (opts.runDir) {
    const rd = resolveRunDirInsideAutoresearch(repoRoot, opts.runDir);
    if (!rd.ok) {
      return {
        exitCode: 3,
        payload: { ok: false, reason: rd.reason, error: rd.error },
      };
    }
    runDirAbs = rd.absReal;
  } else if (opts.runDirAbs) {
    runDirAbs = realpathSafe(opts.runDirAbs);
  }

  // CLI lifecycle lock (cmdInit & cmdAmend apply invoke runEvalAudit with inProcess: true)
  if (runDirAbs && !opts.inProcess) {
    if (fs.existsSync(path.join(runDirAbs, 'rsi-manifest.json'))) {
      return {
        exitCode: 3,
        payload: {
          ok: false,
          reason: 'run_dir_locked_for_eval_audit',
          error: 'Cannot re-run eval-audit CLI against a run directory that already has rsi-manifest.json.',
        },
      };
    }
    const existingContract = loadContract(contractPathForRun(runDirAbs));
    if (existingContract.exists && !existingContract.corrupt && existingContract.contract?.status === 'closed') {
      return {
        exitCode: 3,
        payload: {
          ok: false,
          reason: 'run_dir_locked_for_eval_audit',
          error: 'Cannot re-run eval-audit CLI against a run directory with a closed outcome-contract.json.',
        },
      };
    }
  }

  let outcomeContract = null;
  let contractSha256 = null;
  const contractFilePath = opts.outcomeContractPath
    ? (path.isAbsolute(opts.outcomeContractPath) ? opts.outcomeContractPath : path.resolve(repoRoot, opts.outcomeContractPath))
    : (runDirAbs && fs.existsSync(contractPathForRun(runDirAbs)) ? contractPathForRun(runDirAbs) : null);
  if (contractFilePath) {
    const cLoaded = loadContract(contractFilePath);
    if (!cLoaded.exists || cLoaded.corrupt) {
      return {
        exitCode: 3,
        payload: {
          ok: false,
          reason: 'outcome_contract_invalid',
          error: `Outcome contract missing or corrupt: ${contractFilePath}`,
        },
      };
    }
    outcomeContract = cLoaded.contract;
    contractSha256 = outcomeContract.contract_sha256 || computeContractSha256(outcomeContract);
  }

  let validatedOut = null;
  if (opts.outPath) {
    validatedOut = validateOutPath(repoRoot, opts.outPath, holdoutPatterns, matchesHoldout);
    if (!validatedOut.ok) {
      return {
        exitCode: 3,
        payload: { ok: false, reason: validatedOut.reason, error: validatedOut.error },
      };
    }
  }

  const checks = [];
  const findings = [];
  const promotionBlockers = [];
  const commands = [
    ['verify', verifyCmd],
    ['confirm', confirmCmd],
    ['guard', guardCmd],
    ['smoke-cmd', smokeCmd],
  ].filter(([, cmd]) => Boolean(cmd));

  const commandHashes = computeCommandHashes({
    verify: verifyCmd,
    confirm: confirmCmd,
    guard: guardCmd,
    smoke: smokeCmd,
  });
  const scriptHashInfo = collectEvaluatorScriptHashes(repoRoot, commands, extractCommandFileRefs);
  const evaluatorScriptHashes = {
    repoFiles: scriptHashInfo.repoFiles,
    externalFiles: scriptHashInfo.externalFiles,
  };

  // Check 1: command_safety_and_leakage (+ inline detection + 1-hop architecture coupling)
  let commandSafetyOk = true;
  let smokeSafetyOk = true;
  let inlineEvaluator = false;
  let architectureCoupled = false;
  const safetyIssues = [];
  const warnIssues = [];
  let safetyCode = null;
  const couplingHits = [];

  for (const [label, cmdVal] of commands) {
    if (typeof screenCommandJs === 'function') {
      const scr = screenCommandJs(cmdVal);
      if (!scr.ok) {
        commandSafetyOk = false;
        if (label === 'smoke-cmd') smokeSafetyOk = false;
        safetyCode = safetyCode || 'unsafe_evaluator_command';
        safetyIssues.push(`${label}:unsafe_command:${scr.reason}`);
        continue;
      }
    }
    const { repoFiles, externalFiles } = unpackCommandRefs(
      typeof extractCommandFileRefs === 'function' ? extractCommandFileRefs(cmdVal, repoRoot) : null
    );
    const tokens = tokenizeCommand(cmdVal);
    for (const cand of new Set([...repoFiles, ...externalFiles, ...tokens])) {
      const norm = toPosix(cand);
      if (!norm || norm.startsWith('-')) continue;
      if (holdoutPatterns.length > 0 && typeof matchesHoldout === 'function' && matchesHoldout(norm, holdoutPatterns)) {
        commandSafetyOk = false;
        if (label === 'smoke-cmd') smokeSafetyOk = false;
        safetyCode = safetyCode || 'evaluator_holdout_leakage';
        safetyIssues.push(`${label}:holdout_pattern_ref`);
        break;
      }
      if (isProtectedEvalPath(norm, matchesHoldout)) {
        commandSafetyOk = false;
        if (label === 'smoke-cmd') smokeSafetyOk = false;
        safetyCode = safetyCode || 'evaluator_holdout_leakage';
        safetyIssues.push(`${label}:protected_eval_ref`);
        break;
      }
      if (REPAIR_PATCH_REL_RE.test(norm)) {
        commandSafetyOk = false;
        if (label === 'smoke-cmd') smokeSafetyOk = false;
        safetyCode = safetyCode || 'evaluator_holdout_leakage';
        safetyIssues.push(`${label}:repair_patch_ref`);
        break;
      }
    }
    if (label !== 'smoke-cmd' && scope.length > 0 && typeof matchesAnyGlob === 'function') {
      for (const rel of new Set(repoFiles.map((f) => toPosix(f)).filter(Boolean))) {
        if (matchesAnyGlob(rel, scope)) {
          commandSafetyOk = false;
          safetyCode = safetyCode || 'evaluator_inside_scope';
          safetyIssues.push(`${label}:inside_scope:${rel}`);
        }
      }
    }
    if (label !== 'smoke-cmd') {
      const inl = detectInlineEvaluator(cmdVal);
      if (inl.inline) {
        inlineEvaluator = true;
        if (isExplore) {
          warnIssues.push(`${label}:${inl.reason}`);
        } else {
          promotionBlockers.push('inline_evaluator');
          warnIssues.push(`${label}:${inl.reason}`);
        }
      }
    }
    if (label !== 'smoke-cmd' && legacyScope.length > 0) {
      const hits = checkArchitectureCoupling(repoRoot, repoFiles, legacyScope, matchesAnyGlob);
      for (const h of hits) couplingHits.push({ label, ...h });
    }
  }

  if (couplingHits.length > 0) {
    architectureCoupled = true;
    const summaryHits = couplingHits.map((h) => `${h.label}:${h.file}:${h.rule}`).join(', ');
    if (isExplore) {
      warnIssues.push(`architecture_coupling:${summaryHits}`);
    } else {
      commandSafetyOk = false;
      safetyCode = safetyCode || 'architecture_coupling';
      safetyIssues.push(`architecture_coupling:${summaryHits}`);
    }
  }

  if (!commandSafetyOk) {
    findings.push(safetyCode);
    checks.push({
      name: 'command_safety_and_leakage',
      status: 'FAIL',
      reason: safetyCode,
      detail: safetyIssues.join('; '),
      inline_evaluator: inlineEvaluator,
      architecture_coupled: architectureCoupled,
      ...(couplingHits.length > 0 ? { coupling_hits: couplingHits } : {}),
      recommendation: safetyCode === 'evaluator_inside_scope'
        ? 'Move evaluator scripts outside --scope so edits cannot alter scoring code.'
        : (safetyCode === 'architecture_coupling'
          ? 'Decouple evaluator scripts from --legacy-scope internals/caches to keep cross-paradigm comparisons fair.'
          : 'Remove holdout/protected references or unsafe constructs from evaluator commands.'),
    });
  } else if (warnIssues.length > 0) {
    checks.push({
      name: 'command_safety_and_leakage',
      status: 'WARN',
      detail: `Safety passed with warnings: ${warnIssues.join('; ')}`,
      inline_evaluator: inlineEvaluator,
      architecture_coupled: architectureCoupled,
      ...(couplingHits.length > 0 ? { coupling_hits: couplingHits } : {}),
    });
  } else {
    checks.push({
      name: 'command_safety_and_leakage',
      status: 'PASS',
      detail: `Screened ${commands.length} command(s); no holdout/protected references, inline evaluators, or in-scope/coupled evaluator scripts detected.`,
      inline_evaluator: false,
      architecture_coupled: false,
    });
  }

  // Check 2: read_only_and_timing
  const verifyMetrics = [];
  const verifyElapsedMs = [];
  let firstVerifyParsed = null;
  let guardParsed = null;
  let verifyOk = true;
  let verifyFailReason = null;
  let verifyFailDetail = '';
  let guardRunOk = true;
  let guardFailDetail = '';
  let dirtyDiff = { dirtyTracked: [], dirtyUntracked: [] };

  const preSafe = commandSafetyOk || !safetyIssues.some((s) => s.startsWith('verify:unsafe_command:'));
  const preStatus = normalizeStatusSnapshot(repoRoot, opts.preStatus || gitStatusPorcelain(repoRoot));

  if (!preSafe) {
    verifyOk = false;
    verifyFailReason = 'unsafe_evaluator_command';
    verifyFailDetail = 'Skipped executing verify command because command safety screening failed.';
  } else {
    for (let i = 0; i < repeats; i += 1) {
      const runRes = runShellCmd(verifyCmd, repoRoot, timeoutSec);
      verifyElapsedMs.push(Number(runRes.elapsedMs || 0));
      if (runRes.timedOut) {
        verifyOk = false;
        verifyFailReason = 'evaluator_timeout';
        verifyFailDetail = `verify run ${i + 1}/${repeats} timed out after ${timeoutSec}s`;
        break;
      }
      if (runRes.status !== 0) {
        verifyOk = false;
        verifyFailReason = 'evaluator_nonzero_exit';
        verifyFailDetail = `verify run ${i + 1}/${repeats} exited with status ${runRes.status}: ${String(runRes.stderr || runRes.stdout || '').trim().slice(-300)}`;
        break;
      }
      const parsed = parseEvalOutput(runRes.stdout);
      if (!parsed || !parsed.ok || typeof parsed.metric !== 'number' || !Number.isFinite(parsed.metric)) {
        verifyOk = false;
        verifyFailReason = 'evaluator_unparseable_metric';
        verifyFailDetail = `verify run ${i + 1}/${repeats} did not emit a finite numeric metric for "${metric}"`;
        break;
      }
      verifyMetrics.push(parsed.metric);
      if (!firstVerifyParsed) firstVerifyParsed = parsed;
    }

    if (verifyOk && guardCmd && !safetyIssues.some((s) => s.startsWith('guard:unsafe_command:'))) {
      const gRes = runShellCmd(guardCmd, repoRoot, timeoutSec);
      if (gRes.timedOut) {
        guardRunOk = false;
        guardFailDetail = `guard command timed out after ${timeoutSec}s`;
      } else if (gRes.status !== 0) {
        guardRunOk = false;
        guardFailDetail = `guard command exited with status ${gRes.status}: ${String(gRes.stderr || gRes.stdout || '').trim().slice(-300)}`;
      } else {
        const gp = parseEvalOutput(gRes.stdout);
        guardParsed = gp && gp.ok ? gp : { ok: true, metric: null, guard_metrics: {} };
      }
    }

    const postStatus = normalizeStatusSnapshot(repoRoot, gitStatusPorcelain(repoRoot));
    dirtyDiff = diffStatusSnapshots(preStatus, postStatus, isTransientCachePath);
  }

  const medianMs = median(verifyElapsedMs);
  const maxMs = verifyElapsedMs.length > 0 ? Math.max(...verifyElapsedMs) : 0;
  const suggestedTimeoutSec = isExplore
    ? Math.min(300, Math.max(60, Math.ceil((maxMs / 1000) * 3)))
    : Math.max(30, Math.ceil((maxMs / 1000) * 3));
  const isDirty = dirtyDiff.dirtyTracked.length > 0 || dirtyDiff.dirtyUntracked.length > 0;

  if (!verifyOk) {
    findings.push(verifyFailReason || 'evaluator_run_failed');
    checks.push({
      name: 'read_only_and_timing',
      status: 'FAIL',
      reason: verifyFailReason || 'evaluator_run_failed',
      detail: verifyFailDetail,
      median_ms: medianMs,
      max_ms: maxMs,
      suggested_timeout_sec: suggestedTimeoutSec,
      recommendation: 'Ensure --verify exits 0 cleanly and emits JSON {"metric": <finite number>, ...}.',
    });
  } else if (!guardRunOk) {
    findings.push('guard_cmd_failed');
    checks.push({
      name: 'read_only_and_timing',
      status: 'FAIL',
      reason: 'guard_cmd_failed',
      detail: guardFailDetail,
      median_ms: medianMs,
      max_ms: maxMs,
      suggested_timeout_sec: suggestedTimeoutSec,
      recommendation: 'Fix --guard so baseline passes cleanly before starting RSI.',
    });
  } else if (isDirty) {
    const dirtyPaths = [...dirtyDiff.dirtyTracked, ...dirtyDiff.dirtyUntracked];
    findings.push('evaluator_dirty_side_effect');
    checks.push({
      name: 'read_only_and_timing',
      status: 'FAIL',
      reason: 'evaluator_dirty_side_effect',
      detail: `Evaluator modified/created repository path(s): ${dirtyPaths.slice(0, 10).join(', ')}`,
      median_ms: medianMs,
      max_ms: maxMs,
      suggested_timeout_sec: suggestedTimeoutSec,
      recommendation: 'Redirect evaluator caches/outputs to a temp directory outside the git working tree.',
    });
  } else if (medianMs > EVAL_AUDIT_SLOW_MEDIAN_MS) {
    checks.push({
      name: 'read_only_and_timing',
      status: isExplore ? 'INFO' : 'WARN',
      detail: `Clean read-only run (${repeats}x), median runtime ${Math.round(medianMs)}ms exceeds ${EVAL_AUDIT_SLOW_MEDIAN_MS}ms (suggested --timeout ${suggestedTimeoutSec}).`,
      median_ms: medianMs,
      max_ms: maxMs,
      suggested_timeout_sec: suggestedTimeoutSec,
      recommendation: `Consider a faster search-fold subset for --verify and keep the full suite in --confirm (timeout >= ${suggestedTimeoutSec}s).`,
    });
  } else {
    checks.push({
      name: 'read_only_and_timing',
      status: 'PASS',
      detail: `Clean read-only run (${repeats}x), median ${Math.round(medianMs)}ms, max ${Math.round(maxMs)}ms.`,
      median_ms: medianMs,
      max_ms: maxMs,
      suggested_timeout_sec: suggestedTimeoutSec,
    });
  }

  // Check 3: determinism_and_noise_floor
  let deterministic = null;
  let suggestedMinDelta = 0;
  if (!verifyOk || verifyMetrics.length < 2) {
    checks.push({
      name: 'determinism_and_noise_floor',
      status: 'SKIP',
      detail: !verifyOk
        ? 'Skipped because --verify did not complete cleanly.'
        : 'Skipped because repeats < 2; re-run with --repeats 2..5 to measure noise floor.',
    });
  } else {
    const mean = verifyMetrics.reduce((s, v) => s + v, 0) / verifyMetrics.length;
    const minVal = Math.min(...verifyMetrics);
    const maxVal = Math.max(...verifyMetrics);
    const spread = maxVal - minVal;
    const stddev = sampleStddev(verifyMetrics, mean);
    const relSpread = spread / Math.max(Math.abs(mean), 1e-9);
    if (spread === 0) {
      deterministic = true;
      suggestedMinDelta = 0;
      checks.push({
        name: 'determinism_and_noise_floor',
        status: 'PASS',
        detail: `Deterministic across ${verifyMetrics.length} runs (metric=${verifyMetrics[0]}, spread=0).`,
        mean,
        spread: 0,
        stddev: 0,
        rel_spread: 0,
        suggested_min_delta: 0,
      });
    } else if (relSpread <= EVAL_AUDIT_NOISE_WARN_REL_SPREAD || isExplore) {
      deterministic = false;
      suggestedMinDelta = Number((3 * stddev).toPrecision(3));
      checks.push({
        name: 'determinism_and_noise_floor',
        status: 'WARN',
        reason: relSpread <= EVAL_AUDIT_NOISE_WARN_REL_SPREAD ? 'stochastic_low_jitter' : 'explore_stochastic_noise',
        detail: `${isExplore && relSpread > EVAL_AUDIT_NOISE_WARN_REL_SPREAD ? 'Explore profile allows noisy prototype' : 'Low jitter'} across ${verifyMetrics.length} runs (spread=${spread.toPrecision(4)}, rel_spread=${(relSpread * 100).toFixed(2)}%, sample_stddev=${stddev.toPrecision(4)}).`,
        mean,
        spread,
        stddev,
        rel_spread: relSpread,
        suggested_min_delta: suggestedMinDelta,
        recommendation: `Pass --min-delta ${suggestedMinDelta} and consider --confirm-seeds 42,123,2026.`,
      });
    } else {
      deterministic = false;
      suggestedMinDelta = Number((3 * stddev).toPrecision(3));
      findings.push('excessive_nondeterminism');
      checks.push({
        name: 'determinism_and_noise_floor',
        status: 'FAIL',
        reason: 'excessive_nondeterminism',
        detail: `Excessive variance across ${verifyMetrics.length} runs (spread=${spread.toPrecision(4)}, rel_spread=${(relSpread * 100).toFixed(2)}% > 2%).`,
        mean,
        spread,
        stddev,
        rel_spread: relSpread,
        suggested_min_delta: suggestedMinDelta,
        recommendation: 'Fix random seeds, sort inputs deterministically, or average multiple seeded runs inside --verify.',
      });
    }
  }

  // Check 4: diagnostics_and_guard_contract
  let hasGuardMetrics = false;
  let hasItemScores = false;
  let hasErrorBuckets = false;
  if (!verifyOk || !firstVerifyParsed) {
    checks.push({
      name: 'diagnostics_and_guard_contract',
      status: 'SKIP',
      detail: 'Skipped because --verify did not produce a valid baseline evaluation.',
    });
  } else {
    const mergedGuard = {};
    mergeGuardMetricsLocal(mergedGuard, 'verify', firstVerifyParsed.guard_metrics, firstVerifyParsed.metric);
    if (guardParsed) {
      mergeGuardMetricsLocal(mergedGuard, 'guard', guardParsed.guard_metrics, guardParsed.metric);
    }
    const rawGuardKeys = [
      ...Object.keys(firstVerifyParsed.guard_metrics || {}),
      ...Object.keys(guardParsed?.guard_metrics || {}),
    ];
    hasGuardMetrics = rawGuardKeys.length > 0;
    const itemInfo = typeof extractItemScoresFromDiagnostics === 'function'
      ? extractItemScoresFromDiagnostics(firstVerifyParsed.diagnostics)
      : null;
    hasItemScores = Boolean(itemInfo && itemInfo.present);
    const diag = firstVerifyParsed.diagnostics;
    hasErrorBuckets = Boolean(
      diag && typeof diag === 'object' && (
        (Array.isArray(diag.top_error_buckets) && diag.top_error_buckets.length > 0) ||
        (diag.error_buckets && typeof diag.error_buckets === 'object' && !Array.isArray(diag.error_buckets) && Object.keys(diag.error_buckets).length > 0)
      )
    );

    const invalidRules = [];
    const constrainedKeys = new Set();
    for (const rule of guardMetricRules) {
      const m = rule.match(GUARD_RULE_KEY_RE);
      if (!m) {
        invalidRules.push(rule);
        continue;
      }
      const key = m[1];
      constrainedKeys.add(key);
      constrainedKeys.add(key.replace(/^(verify|guard)\./, ''));
    }
    const contractFails = [];
    if (invalidRules.length > 0) {
      contractFails.push(`invalid_guard_rule:${invalidRules.join(',')}`);
    }
    const computedMargins = computeGuardMargins(guardMetricRules, mergedGuard);
    const missingGuardKeys = computedMargins.filter((c) => c.actual === null).map((c) => c.k);
    if (missingGuardKeys.length > 0 && !isExplore) {
      contractFails.push(`guard_metric_key_missing:${missingGuardKeys.join(',')}`);
    }

    let paretoMissing = [];
    if (objectiveMode === 'pareto' && paretoObjectives && !isExplore) {
      const objRes = extractObjectivesFromEval(firstVerifyParsed, { metric, objectives: paretoObjectives });
      if (!objRes.ok) {
        paretoMissing = objRes.missing || [];
        contractFails.push(`pareto_objectives_missing:${paretoMissing.join(',')}`);
      }
    }

    if (contractFails.length > 0) {
      const primaryReason = missingGuardKeys.length > 0 && !isExplore
        ? 'guard_metric_key_missing'
        : (paretoMissing.length > 0 ? 'pareto_objectives_missing' : 'guard_metric_rule_invalid');
      findings.push(primaryReason);
      checks.push({
        name: 'diagnostics_and_guard_contract',
        status: 'FAIL',
        reason: primaryReason,
        detail: contractFails.join('; '),
        has_guard_metrics: hasGuardMetrics,
        has_item_scores: hasItemScores,
        has_error_buckets: hasErrorBuckets,
        scaffold_template: SCAFFOLD_TEMPLATE,
        recommendation: 'Emit every required guard_metrics / objectives key as a finite number from --verify or --guard.',
      });
    } else {
      const notices = [];
      const baselineMetric = verifyMetrics[0];
      if (!hasItemScores && !hasErrorBuckets) {
        notices.push('missing_item_scores_and_error_buckets');
      }
      if (isExplore && missingGuardKeys.length > 0) {
        notices.push(`guard_metric_key_missing:${missingGuardKeys.join(',')}`);
      }
      const unconstrainedNumericKeys = [];
      for (const src of [firstVerifyParsed.guard_metrics || {}, guardParsed?.guard_metrics || {}]) {
        for (const [k, v] of Object.entries(src)) {
          if (parseNumericMetric(v) === null) continue;
          const bare = k.replace(/^(verify|guard)\./, '');
          if (!constrainedKeys.has(k) && !constrainedKeys.has(bare)) {
            unconstrainedNumericKeys.push(k);
          }
        }
      }
      if (unconstrainedNumericKeys.length > 0) {
        notices.push(`unconstrained_guard_metrics:${[...new Set(unconstrainedNumericKeys)].join(',')}`);
      }
      if (direction === 'higher_is_better' && (baselineMetric === 1 || baselineMetric === 100)) {
        notices.push(`saturated_baseline_metric:${baselineMetric}`);
      }
      if (notices.length > 0) {
        checks.push({
          name: 'diagnostics_and_guard_contract',
          status: isExplore ? 'INFO' : 'WARN',
          detail: notices.join('; '),
          has_guard_metrics: hasGuardMetrics,
          has_item_scores: hasItemScores,
          has_error_buckets: hasErrorBuckets,
          scaffold_template: SCAFFOLD_TEMPLATE,
          recommendation: 'Add diagnostics.item_scores / diagnostics.top_error_buckets and pin numeric guard_metrics with --guard-metric.',
        });
      } else {
        checks.push({
          name: 'diagnostics_and_guard_contract',
          status: 'PASS',
          detail: 'All guard/objective contracts satisfied with actionable diagnostics present.',
          has_guard_metrics: hasGuardMetrics,
          has_item_scores: hasItemScores,
          has_error_buckets: hasErrorBuckets,
        });
      }
    }
  }

  // Check 5: negative_sensitivity (kept SKIP + exit 0 when omitted for CLI compat; blocks promotion in strict)
  let check5Status = 'SKIP';
  if (!smokeCmd) {
    check5Status = 'SKIP';
    if (!isExplore) promotionBlockers.push('missing_smoke_cmd');
    checks.push({
      name: 'negative_sensitivity',
      status: 'SKIP',
      detail: 'No --smoke-cmd supplied.',
      recommendation: 'Pass --smoke-cmd running a known-bad baseline or broken mutant to verify the evaluator rejects regressions.',
    });
  } else if (!smokeSafetyOk) {
    check5Status = 'FAIL';
    findings.push('smoke_cmd_unsafe');
    checks.push({
      name: 'negative_sensitivity',
      status: 'FAIL',
      reason: 'smoke_cmd_unsafe',
      detail: 'Skipped executing --smoke-cmd because command safety screening failed.',
    });
  } else {
    const smokePre = normalizeStatusSnapshot(repoRoot, gitStatusPorcelain(repoRoot));
    const sRes = runShellCmd(smokeCmd, repoRoot, timeoutSec);
    const smokePost = normalizeStatusSnapshot(repoRoot, gitStatusPorcelain(repoRoot));
    const smokeDirty = diffStatusSnapshots(smokePre, smokePost, isTransientCachePath);
    if (smokeDirty.dirtyTracked.length > 0 || smokeDirty.dirtyUntracked.length > 0) {
      check5Status = 'FAIL';
      findings.push('smoke_cmd_dirty_side_effect');
      checks.push({
        name: 'negative_sensitivity',
        status: 'FAIL',
        reason: 'smoke_cmd_dirty_side_effect',
        detail: 'smoke-cmd modified or created repository files; keep negative smoke checks side-effect free.',
      });
    } else if (sRes.timedOut) {
      check5Status = 'FAIL';
      findings.push('smoke_cmd_timeout');
      checks.push({
        name: 'negative_sensitivity',
        status: 'FAIL',
        reason: 'smoke_cmd_timeout',
        detail: `smoke-cmd timed out after ${timeoutSec}s.`,
      });
    } else {
      const sp = sRes.status === 0 ? parseEvalOutput(sRes.stdout) : null;
      const baseMetric = verifyMetrics.length > 0 ? verifyMetrics[0] : null;
      const rejectedByExit = sRes.status !== 0;
      const rejectedByGuard = Boolean(sp && sp.ok && sp.guard_passed === false);
      const rejectedByPassFlag = Boolean(sp && sp.ok && sp.passed === false);
      const rejectedByMetric = Boolean(
        sp && sp.ok && typeof sp.metric === 'number' && Number.isFinite(sp.metric)
        && baseMetric !== null && isStrictlyWorse(sp.metric, baseMetric, direction)
      );
      if (rejectedByExit || rejectedByGuard || rejectedByPassFlag || rejectedByMetric) {
        check5Status = 'PASS';
        const trigger = rejectedByExit
          ? `exit=${sRes.status}`
          : (rejectedByGuard ? 'guard_passed=false' : (rejectedByPassFlag ? 'passed=false' : `metric=${sp.metric} worse than baseline=${baseMetric}`));
        checks.push({
          name: 'negative_sensitivity',
          status: 'PASS',
          detail: `Negative smoke check detected degradation (${trigger}).`,
        });
      } else {
        check5Status = 'FAIL';
        findings.push('insensitive_evaluator');
        checks.push({
          name: 'negative_sensitivity',
          status: 'FAIL',
          reason: 'insensitive_evaluator',
          detail: `smoke-cmd exited 0 without failing guard/passed flags or worsening metric (baseline=${baseMetric}, smoke=${sp?.metric ?? 'none'}).`,
          recommendation: 'Strengthen evaluator assertions or metric discrimination so broken candidates fail clearly.',
        });
      }
    }
  }

  // Check 6: split_leakage_and_power (privacy-safe SHA-256 hashes + optional contract byte binding)
  const splitInputs = [
    ['dev', opts.devSplit],
    ['confirm', opts.confirmSplit],
    ['holdout', opts.holdoutSplit],
  ].filter(([, p]) => Boolean(p && String(p).trim()));

  let check6Status = 'SKIP';
  let check6Receipt = opts.reusedCheck6Receipt || null;
  const auditedAt = new Date().toISOString();
  const splitMode = outcomeContract ? (outcomeContract.split_mode === 'none' ? 'none' : 'splits') : (splitInputs.length > 0 ? 'splits' : 'none');

  if (splitInputs.length === 0) {
    if (check6Receipt && ['PASS', 'WARN'].includes(check6Receipt.status) && check6Receipt.overlaps_zero === true) {
      check6Status = check6Receipt.status;
      checks.push({
        name: 'split_leakage_and_power',
        status: check6Status,
        detail: opts.reusedReceiptLabel || 'Verified via reusable offline check6_receipt bound to contract_sha256.',
        reused_receipt: true,
      });
    } else {
      check6Status = 'SKIP';
      if (!isExplore && outcomeContract && splitMode === 'splits') {
        promotionBlockers.push('missing_check6_receipt');
      }
      checks.push({
        name: 'split_leakage_and_power',
        status: 'SKIP',
        detail: 'No --dev-split / --confirm-split / --holdout-split supplied.',
      });
    }
  } else {
    const parsedSplits = [];
    const splitErrors = [];
    const splitContentHashes = {};
    for (const [label, rawPath] of splitInputs) {
      const resolved = resolveInsideRepo(repoRoot, rawPath);
      if (!resolved.ok) {
        splitErrors.push(`${label}:outside_repo`);
        continue;
      }
      if (!fs.existsSync(resolved.absReal)) {
        splitErrors.push(`${label}:not_found`);
        continue;
      }
      let st;
      try {
        st = fs.statSync(resolved.absReal);
      } catch {
        splitErrors.push(`${label}:unreadable`);
        continue;
      }
      if (!st.isFile()) {
        splitErrors.push(`${label}:not_a_file`);
        continue;
      }
      if (st.size > EVAL_AUDIT_MAX_SPLIT_BYTES) {
        splitErrors.push(`${label}:exceeds_20mib_cap`);
        continue;
      }
      try {
        const contentSha = sha256FileChunked(resolved.absReal);
        splitContentHashes[label] = contentSha;
        if (outcomeContract?.split_hashes?.[label]) {
          const expected = label === 'holdout'
            ? outcomeContract.split_hashes[label].content_sha256_only
            : outcomeContract.split_hashes[label].content_sha256;
          if (expected && contentSha !== expected) {
            splitErrors.push(`${label}:split_hash_mismatch`);
            continue;
          }
        }
        const raw = fs.readFileSync(resolved.absReal, 'utf8');
        const hashes = parseSplitItemHashes(raw, resolved.absReal);
        parsedSplits.push({ label, count: hashes.size, hashes });
      } catch (err) {
        splitErrors.push(`${label}:${err.message || 'parse_error'}`);
      }
    }

    if (splitErrors.length > 0) {
      check6Status = 'FAIL';
      const hasHashMismatch = splitErrors.some((e) => e.endsWith(':split_hash_mismatch'));
      const failCode = hasHashMismatch ? 'split_hash_mismatch' : 'split_load_failed';
      findings.push(failCode);
      checks.push({
        name: 'split_leakage_and_power',
        status: 'FAIL',
        reason: failCode,
        detail: splitErrors.join('; '),
      });
    } else {
      const overlaps = [];
      for (let i = 0; i < parsedSplits.length; i += 1) {
        for (let j = i + 1; j < parsedSplits.length; j += 1) {
          const a = parsedSplits[i];
          const b = parsedSplits[j];
          let overlapCount = 0;
          const smaller = a.hashes.size <= b.hashes.size ? a.hashes : b.hashes;
          const larger = a.hashes.size <= b.hashes.size ? b.hashes : a.hashes;
          for (const h of smaller) {
            if (larger.has(h)) overlapCount += 1;
          }
          if (overlapCount > 0) {
            overlaps.push({ pair: `${a.label}_${b.label}`, overlap_count: overlapCount });
          }
        }
      }
      const counts = {};
      const lowPower = [];
      for (const s of parsedSplits) {
        counts[s.label] = s.count;
        if (s.count < EVAL_AUDIT_MIN_SPLIT_POWER) {
          lowPower.push(`${s.label}:${s.count}`);
        }
      }
      if (overlaps.length > 0) {
        check6Status = 'FAIL';
        findings.push('split_data_leakage');
        checks.push({
          name: 'split_leakage_and_power',
          status: 'FAIL',
          reason: 'split_data_leakage',
          detail: `Detected overlap across splits: ${overlaps.map((o) => `${o.pair}=${o.overlap_count}`).join(', ')}.`,
          split_counts: counts,
          overlaps,
          recommendation: 'Deduplicate overlapping items across dev/confirm/holdout splits before running RSI.',
        });
      } else if (lowPower.length > 0) {
        check6Status = isExplore ? 'INFO' : 'WARN';
        check6Receipt = {
          status: 'WARN',
          overlaps_zero: true,
          contract_sha256: contractSha256,
          split_content_hashes: splitContentHashes,
          audited_at: auditedAt,
        };
        checks.push({
          name: 'split_leakage_and_power',
          status: check6Status,
          reason: 'low_statistical_power',
          detail: `No split overlap detected, but split size < ${EVAL_AUDIT_MIN_SPLIT_POWER}: ${lowPower.join(', ')}.`,
          split_counts: counts,
          overlaps: [],
          recommendation: `Expand small splits to >= ${EVAL_AUDIT_MIN_SPLIT_POWER} items for reliable paired comparisons.`,
        });
      } else {
        check6Status = 'PASS';
        check6Receipt = {
          status: 'PASS',
          overlaps_zero: true,
          contract_sha256: contractSha256,
          split_content_hashes: splitContentHashes,
          audited_at: auditedAt,
        };
        checks.push({
          name: 'split_leakage_and_power',
          status: 'PASS',
          detail: `Zero overlap across ${parsedSplits.length} split(s); all split sizes >= ${EVAL_AUDIT_MIN_SPLIT_POWER}.`,
          split_counts: counts,
          overlaps: [],
        });
      }
    }
  }

  const hasFail = checks.some((c) => c.status === 'FAIL');
  const hasWarn = checks.some((c) => c.status === 'WARN');
  const verdict = hasFail ? 'FAIL' : (hasWarn ? 'WARN' : 'PASS');
  const readyForRsi = verdict !== 'FAIL';
  const splitSatisfied = splitMode !== 'splits' || !outcomeContract || check6Status === 'PASS' || check6Status === 'WARN';
  const uniqueBlockers = Array.from(new Set(promotionBlockers));
  if (isExplore) uniqueBlockers.push('explore_profile');
  const promotionEligible = !isExplore
    && verdict !== 'FAIL'
    && check5Status === 'PASS'
    && splitSatisfied
    && !inlineEvaluator
    && !architectureCoupled;

  const summary = {
    profile,
    verdict,
    promotion_eligible: promotionEligible,
    ...(uniqueBlockers.length > 0 ? { promotion_blockers: uniqueBlockers } : {}),
    inline_evaluator: inlineEvaluator,
    architecture_coupled: architectureCoupled,
    contract_sha256: contractSha256,
    command_hashes: commandHashes,
    audited_at: auditedAt,
    baseline_metric: verifyMetrics.length > 0 ? verifyMetrics[0] : null,
    deterministic,
    median_ms: Math.round(medianMs),
    capabilities: {
      has_guard_metrics: hasGuardMetrics,
      has_item_scores: hasItemScores,
      has_error_buckets: hasErrorBuckets,
    },
  };

  const payload = {
    ok: readyForRsi,
    profile,
    verdict,
    ready_for_rsi: readyForRsi,
    promotion_eligible: promotionEligible,
    promotion_blockers: uniqueBlockers,
    inline_evaluator: inlineEvaluator,
    architecture_coupled: architectureCoupled,
    contract_sha256: contractSha256,
    command_hashes: commandHashes,
    evaluator_script_hashes: evaluatorScriptHashes,
    check6_receipt: check6Receipt,
    audited_at: auditedAt,
    metric,
    direction,
    objective_mode: objectiveMode,
    repeats,
    timeout_sec: timeoutSec,
    baseline_metric: summary.baseline_metric,
    suggested_timeout_sec: suggestedTimeoutSec,
    suggested_min_delta: suggestedMinDelta,
    findings,
    summary,
    checks,
  };

  if (runDirAbs && opts.persist !== false) {
    persistEvalAuditRecord(runDirAbs, payload, {
      rubricEpoch: opts.rubricEpoch ?? 1,
      alreadyLocked: Boolean(opts.evalAuditAlreadyLocked),
    });
    payload.eval_audit_path = toPosix(path.relative(repoRoot, evalAuditPathForRun(runDirAbs)));
  }

  if (validatedOut) {
    writeJsonAtomic(validatedOut.absPath, payload);
    payload.out_path = validatedOut.relPath;
  }

  return {
    exitCode: verdict === 'FAIL' ? 3 : 0,
    payload,
  };
}
