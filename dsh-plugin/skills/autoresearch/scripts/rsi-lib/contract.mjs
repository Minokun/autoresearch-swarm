import fs from 'node:fs';
import path from 'node:path';
import {
  canonicalJson,
  contractLockPathForRun,
  realpathSafe,
  sha256Buffer,
  sha256FileChunked,
  toPosix,
  withFileLock,
  writeJsonAtomic,
} from './locks.mjs';

export const OUTCOME_CONTRACT_FILE = 'outcome-contract.json';
export const MAX_CONTRACT_SPLIT_BYTES = 20 * 1024 * 1024;

export function contractPathForRun(runDirAbs) {
  return path.join(runDirAbs, OUTCOME_CONTRACT_FILE);
}

export function resolveRunDirInsideAutoresearch(repoRoot, rawRunDir) {
  const repoReal = realpathSafe(repoRoot);
  const arRoot = path.join(repoReal, 'autoresearch');
  const candidate = path.isAbsolute(rawRunDir)
    ? path.resolve(rawRunDir)
    : path.resolve(repoReal, rawRunDir);
  const absReal = realpathSafe(candidate);
  const rel = toPosix(path.relative(repoReal, absReal));
  const relUnderAr = toPosix(path.relative(arRoot, absReal));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, reason: 'run_dir_outside_repo', error: '--run-dir must resolve inside git repo root' };
  }
  if (!relUnderAr || relUnderAr === '.' || relUnderAr.startsWith('..') || path.isAbsolute(relUnderAr)) {
    return { ok: false, reason: 'run_dir_must_be_autoresearch_subdir', error: '--run-dir must be a strict subdirectory of autoresearch/' };
  }
  return { ok: true, absReal, rel };
}

function normalizeStringList(items) {
  return Array.from(new Set((Array.isArray(items) ? items : []).map((s) => String(s || '').trim()).filter(Boolean))).sort();
}

function normalizeSplitHashesForSha(splitHashes) {
  if (!splitHashes || typeof splitHashes !== 'object') return {};
  const out = {};
  for (const key of Object.keys(splitHashes).sort()) {
    const entry = splitHashes[key];
    if (!entry || typeof entry !== 'object') continue;
    out[key] = key === 'holdout'
      ? { content_sha256_only: entry.content_sha256_only || null, item_count: Number(entry.item_count ?? 0) }
      : { content_sha256: entry.content_sha256 || null, item_count: Number(entry.item_count ?? 0) };
  }
  return out;
}

/**
 * Whitelist contract hash ONLY:
 * excludes contract_sha256, contract_epoch, history, timestamps, status, allowed_external_tools
 * so authorizing read-only diagnostic tools never invalidates baseline epochs.
 */
export function computeContractSha256(contract) {
  const payload = {
    schema_version: String(contract?.schema_version || '1.0'),
    input_manifest_sha: contract?.input_manifest_sha ?? null,
    split_mode: contract?.split_mode === 'none' ? 'none' : 'splits',
    split_hashes: normalizeSplitHashesForSha(contract?.split_hashes),
    holdout_patterns: normalizeStringList(contract?.holdout_patterns),
    primary_metric: String(contract?.primary_metric || '').trim(),
    direction: contract?.direction === 'lower_is_better' ? 'lower_is_better' : 'higher_is_better',
    guard_rules: normalizeStringList(contract?.guard_rules),
    dumb_baseline: contract?.dumb_baseline ?? null,
    min_practical_effect: contract?.min_practical_effect ?? null,
    timeout_budget_sec: Number.isFinite(Number(contract?.timeout_budget_sec)) ? Number(contract.timeout_budget_sec) : 60,
  };
  return sha256Buffer(canonicalJson(payload));
}

export function loadContract(contractPath) {
  if (!contractPath || !fs.existsSync(contractPath)) {
    return { exists: false, corrupt: false, contract: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, corrupt: true, contract: null, error: 'contract_not_object' };
    }
    return { exists: true, corrupt: false, contract: parsed };
  } catch (err) {
    return { exists: true, corrupt: true, contract: null, error: err?.message || 'parse_error' };
  }
}

function hashSplitFile(repoRoot, rawPath, label, parseSplitItemHashes) {
  const repoReal = realpathSafe(repoRoot);
  const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(repoReal, rawPath);
  const absReal = realpathSafe(candidate);
  const rel = toPosix(path.relative(repoReal, absReal));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: `${label}:outside_repo` };
  }
  if (!fs.existsSync(absReal)) {
    return { ok: false, error: `${label}:not_found` };
  }
  const st = fs.statSync(absReal);
  if (!st.isFile()) return { ok: false, error: `${label}:not_a_file` };
  if (st.size > MAX_CONTRACT_SPLIT_BYTES) return { ok: false, error: `${label}:exceeds_20mib_cap` };
  const contentSha = sha256FileChunked(absReal);
  const raw = fs.readFileSync(absReal, 'utf8');
  const hashes = typeof parseSplitItemHashes === 'function' ? parseSplitItemHashes(raw, absReal) : new Set();
  const entry = label === 'holdout'
    ? { content_sha256_only: contentSha, item_count: hashes.size }
    : { content_sha256: contentSha, item_count: hashes.size };
  return { ok: true, entry };
}

function buildSplitHashes(repoRoot, opts, parseSplitItemHashes) {
  const entries = [
    ['dev', opts.devSplit],
    ['confirm', opts.confirmSplit],
    ['holdout', opts.holdoutSplit],
  ].filter(([, p]) => Boolean(p && String(p).trim()));

  if (entries.length === 0) {
    return { ok: true, splitMode: 'none', splitHashes: {} };
  }
  const splitHashes = {};
  for (const [label, rawPath] of entries) {
    const res = hashSplitFile(repoRoot, rawPath, label, parseSplitItemHashes);
    if (!res.ok) return { ok: false, error: res.error };
    splitHashes[label] = res.entry;
  }
  return { ok: true, splitMode: 'splits', splitHashes };
}

export function initContract(repoRoot, runDirAbs, opts, deps = {}) {
  const cp = contractPathForRun(runDirAbs);
  const parseSplit = deps.parseSplitItemHashes;
  return withFileLock(contractLockPathForRun(runDirAbs), () => {
    if (fs.existsSync(cp)) {
      return {
        exitCode: 3,
        payload: { ok: false, reason: 'contract_already_exists', error: `Outcome contract already exists at ${cp}; use contract amend.` },
      };
    }
    const splitRes = opts.splitMode === 'none'
      ? { ok: true, splitMode: 'none', splitHashes: {} }
      : buildSplitHashes(repoRoot, opts, parseSplit);
    if (!splitRes.ok) {
      return {
        exitCode: 3,
        payload: { ok: false, reason: 'contract_split_error', error: splitRes.error },
      };
    }
    const splitMode = opts.splitMode ? (opts.splitMode === 'none' ? 'none' : 'splits') : splitRes.splitMode;
    const nowIso = new Date().toISOString();
    const contract = {
      schema_version: '1.0',
      status: 'active',
      contract_epoch: 1,
      contract_sha256: '',
      input_manifest_sha: opts.inputManifestSha ?? null,
      split_mode: splitMode,
      split_hashes: splitRes.splitHashes,
      holdout_patterns: normalizeStringList(opts.holdoutPatterns),
      primary_metric: String(opts.metric || '').trim(),
      direction: opts.direction === 'lower_is_better' ? 'lower_is_better' : 'higher_is_better',
      guard_rules: normalizeStringList(opts.guardRules),
      dumb_baseline: opts.dumbBaseline ?? null,
      min_practical_effect: opts.minPracticalEffect ?? null,
      timeout_budget_sec: Number.isFinite(Number(opts.timeoutBudgetSec)) ? Number(opts.timeoutBudgetSec) : 60,
      allowed_external_tools: normalizeStringList(opts.allowedExternalTools),
      created_at: nowIso,
      updated_at: nowIso,
      history: [],
    };
    contract.contract_sha256 = computeContractSha256(contract);
    writeJsonAtomic(cp, contract);
    return {
      exitCode: 0,
      payload: { ok: true, contract_path: cp, contract },
    };
  }, { label: 'contract' });
}

export function amendContract(repoRoot, runDirAbs, opts, deps = {}) {
  const cp = contractPathForRun(runDirAbs);
  const manifestPath = path.join(runDirAbs, 'rsi-manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (m && (m.baseline || m.incumbent)) {
        return {
          exitCode: 3,
          payload: {
            ok: false,
            reason: 'use_manifest_amend',
            error: 'Active RSI run already has baseline/incumbent; use rsi-gate.mjs amend instead of contract amend.',
          },
        };
      }
    } catch {
      return {
        exitCode: 3,
        payload: { ok: false, reason: 'corrupt_manifest', error: 'Cannot amend contract while rsi-manifest.json is unreadable.' },
      };
    }
  }
  const reason = String(opts.reason || '').trim();
  if (!reason) {
    return { exitCode: 2, payload: { ok: false, reason: 'missing_reason', error: '--reason is required for contract amend.' } };
  }
  return withFileLock(contractLockPathForRun(runDirAbs), () => {
    const loaded = loadContract(cp);
    if (!loaded.exists) {
      return { exitCode: 3, payload: { ok: false, reason: 'contract_not_found', error: `Contract not found at ${cp}` } };
    }
    if (loaded.corrupt) {
      return { exitCode: 3, payload: { ok: false, reason: 'contract_corrupt', error: loaded.error } };
    }
    const c = loaded.contract;
    if (c.status === 'closed') {
      return { exitCode: 3, payload: { ok: false, reason: 'contract_closed', error: 'Cannot amend a closed outcome contract.' } };
    }
    const prevSha = c.contract_sha256 || computeContractSha256(c);
    const prevEpoch = Number(c.contract_epoch ?? 1);
    const nowIso = new Date().toISOString();

    const next = { ...c };
    if (opts.guardRules !== undefined) next.guard_rules = normalizeStringList(opts.guardRules);
    if (opts.holdoutPatterns !== undefined) next.holdout_patterns = normalizeStringList(opts.holdoutPatterns);
    if (opts.minPracticalEffect !== undefined) next.min_practical_effect = opts.minPracticalEffect;
    if (opts.timeoutBudgetSec !== undefined && Number.isFinite(Number(opts.timeoutBudgetSec))) {
      next.timeout_budget_sec = Number(opts.timeoutBudgetSec);
    }
    if (opts.dumbBaseline !== undefined) next.dumb_baseline = opts.dumbBaseline;
    if (opts.metric !== undefined && String(opts.metric).trim()) next.primary_metric = String(opts.metric).trim();
    if (opts.direction !== undefined) next.direction = opts.direction === 'lower_is_better' ? 'lower_is_better' : 'higher_is_better';
    if (opts.inputManifestSha !== undefined) next.input_manifest_sha = opts.inputManifestSha;
    if (opts.devSplit || opts.confirmSplit || opts.holdoutSplit) {
      const mergedSplits = { ...next.split_hashes };
      for (const [label, rawPath] of [
        ['dev', opts.devSplit],
        ['confirm', opts.confirmSplit],
        ['holdout', opts.holdoutSplit],
      ]) {
        if (!rawPath) continue;
        const r = hashSplitFile(repoRoot, rawPath, label, deps.parseSplitItemHashes);
        if (!r.ok) {
          return { exitCode: 3, payload: { ok: false, reason: 'contract_split_error', error: r.error } };
        }
        mergedSplits[label] = r.entry;
      }
      next.split_hashes = mergedSplits;
      next.split_mode = 'splits';
    } else if (opts.splitMode === 'none') {
      next.split_hashes = {};
      next.split_mode = 'none';
    }

    next.contract_epoch = prevEpoch + 1;
    next.contract_sha256 = computeContractSha256(next);
    next.updated_at = nowIso;
    next.history = [
      ...(Array.isArray(c.history) ? c.history : []),
      {
        action: 'amend',
        prev_epoch: prevEpoch,
        prev_sha256: prevSha,
        next_epoch: next.contract_epoch,
        next_sha256: next.contract_sha256,
        reason,
        at: nowIso,
      },
    ];
    writeJsonAtomic(cp, next);
    return { exitCode: 0, payload: { ok: true, contract_path: cp, contract: next } };
  }, { label: 'contract' });
}

export function amendContractTools(runDirAbs, opts) {
  const cp = contractPathForRun(runDirAbs);
  const tools = normalizeStringList(opts.allowedExternalTools);
  const reason = String(opts.reason || 'operator tool authorization update').trim();
  return withFileLock(contractLockPathForRun(runDirAbs), () => {
    const loaded = loadContract(cp);
    if (!loaded.exists) {
      return { exitCode: 3, payload: { ok: false, reason: 'contract_not_found', error: `Contract not found at ${cp}` } };
    }
    if (loaded.corrupt) {
      return { exitCode: 3, payload: { ok: false, reason: 'contract_corrupt', error: loaded.error } };
    }
    const c = loaded.contract;
    if (c.status === 'closed') {
      return { exitCode: 3, payload: { ok: false, reason: 'contract_closed', error: 'Cannot update tools on a closed outcome contract.' } };
    }
    const nowIso = new Date().toISOString();
    const prevTools = normalizeStringList(c.allowed_external_tools);
    const next = {
      ...c,
      allowed_external_tools: tools,
      updated_at: nowIso,
      history: [
        ...(Array.isArray(c.history) ? c.history : []),
        {
          action: 'amend-tools',
          prev_tools: prevTools,
          next_tools: tools,
          reason,
          at: nowIso,
        },
      ],
    };
    // Whitelist hash intentionally invariant under allowed_external_tools changes.
    next.contract_sha256 = computeContractSha256(next);
    writeJsonAtomic(cp, next);
    return { exitCode: 0, payload: { ok: true, contract_path: cp, contract: next } };
  }, { label: 'contract' });
}

export function closeContract(runDirAbs, reason = 'closed by operator') {
  const cp = contractPathForRun(runDirAbs);
  return withFileLock(contractLockPathForRun(runDirAbs), () => {
    const loaded = loadContract(cp);
    if (!loaded.exists) {
      return { exitCode: 3, payload: { ok: false, reason: 'contract_not_found', error: `Contract not found at ${cp}` } };
    }
    if (loaded.corrupt) {
      return { exitCode: 3, payload: { ok: false, reason: 'contract_corrupt', error: loaded.error } };
    }
    const c = loaded.contract;
    const nowIso = new Date().toISOString();
    const next = {
      ...c,
      status: 'closed',
      closed_at: nowIso,
      updated_at: nowIso,
      history: [
        ...(Array.isArray(c.history) ? c.history : []),
        { action: 'close', reason: String(reason || '').trim(), at: nowIso },
      ],
    };
    writeJsonAtomic(cp, next);
    return { exitCode: 0, payload: { ok: true, contract_path: cp, contract: next } };
  }, { label: 'contract' });
}

export function checkManifestMatchesContract(manifest, contract) {
  if (!contract || typeof contract !== 'object') return { ok: true };
  const diffs = [];
  if (contract.primary_metric && manifest.metric !== contract.primary_metric) diffs.push('primary_metric');
  if (contract.direction && manifest.direction !== contract.direction) diffs.push('direction');
  const mGuards = normalizeStringList(manifest.guard_metric_rules);
  const cGuards = normalizeStringList(contract.guard_rules);
  if (canonicalJson(mGuards) !== canonicalJson(cGuards)) diffs.push('guard_rules');
  const mHold = normalizeStringList(manifest.holdout_patterns);
  const cHold = normalizeStringList(contract.holdout_patterns);
  if (canonicalJson(mHold) !== canonicalJson(cHold)) diffs.push('holdout_patterns');
  if (diffs.length > 0) {
    return { ok: false, reason: 'contract_amend_required', diffs };
  }
  return { ok: true };
}
