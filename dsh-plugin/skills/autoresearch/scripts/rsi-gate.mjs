#!/usr/bin/env node

// Deterministic RSI (Recursive Self-Improvement) control-plane CLI for autoresearch.
// Enforces scope whitelist, SHA256 verifier immutability, Verify -> Confirm -> Guard
// gating, Diagnostics JSON extraction, Self-Improvement Memory (SIM/CRSI),
// atomic git commit/rollback, and promotion brief.
//
// Usage:
//   rsi-gate.mjs eval-audit --metric <name> --verify <cmd> [options]
//   rsi-gate.mjs contract <init|status|amend|amend-tools|close> --run-dir <dir> [options]
//   rsi-gate.mjs init --run-dir <dir> --goal <text> --scope <glob> --metric <name> --verify <cmd> [options]
//   rsi-gate.mjs check-scope --manifest <path>
//   rsi-gate.mjs rollback --manifest <path>
//   rsi-gate.mjs evaluate --manifest <path> [--baseline | --iteration <N>] [--from-sha <sha>] [--description <text>] [SIM options]
//   rsi-gate.mjs amend <propose|apply|list> --manifest <path> [options]
//   rsi-gate.mjs regret --manifest <path> [options]
//   rsi-gate.mjs stepping-stone <add|list|prune|digest> --manifest <path> [options]
//   rsi-gate.mjs probe <run|list|digest> --manifest <path> [options]
//   rsi-gate.mjs pareto <list|digest|promote> --manifest <path> [options]
//   rsi-gate.mjs repair-checkout --manifest <path> [options]
//   rsi-gate.mjs repair-abandon --manifest <path> [options]
//   rsi-gate.mjs stage <record|list> --manifest <path> [options]
//   rsi-gate.mjs holdout <record|list> [options]
//   rsi-gate.mjs fork-prep --manifest <path> [--forks <K>] [--budget <N>] [--shared-resource] [--record-round]
//   rsi-gate.mjs worktree-prep --manifest <path> --name <worker_slug> [--base-sha <sha>]
//   rsi-gate.mjs worktree-sync --manifest <path> [--name <worker_slug> | --all] [--base-sha <sha>]
//   rsi-gate.mjs worktree-clean --manifest <path> [--name <worker_slug> | --all]
//   rsi-gate.mjs sim <show|merge|consolidate|publish|record-probe> --manifest <path> [options]
//   rsi-gate.mjs critic-packet --manifest <path> [--max-diff-chars 40000] [--max-verifier-chars 8000] [--max-sim-chars 12000]
//   rsi-gate.mjs brief --manifest <path> [--critic <path>] [--out <path>]
//   rsi-gate.mjs viewer --manifest <path> [--out <path>] [--max-diff-chars 100000]
//   rsi-gate.mjs finalize --manifest <path> [--holdout-cmd <cmd>] [--skip-holdout] [--skip-baseline-holdout] [--publish-sim] [--sync-to <dir>] [--force]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_MANIFEST_LOCK_LEASE_SEC,
  DEFAULT_REPAIR_LOCK_LEASE_SEC,
  MIN_CROSS_HOST_STALE_LOCK_SEC,
  realpathSafe,
  toPosix,
  sha256File,
  sha256FileChunked,
  sha256NullableFile,
  sha256Buffer,
  canonicalJson,
  manifestLockPathForRun,
  repairLockPathForRun,
  contractLockPathForRun,
  evalAuditLockPathForRun,
  stageLedgerLockPathForRun,
  isPidAliveSameHost,
  sleepSyncMs,
  writeFileAtomic,
  writeJsonAtomic,
  readJsonFileOrNull,
  acquireNamedLock as acquireNamedLockLib,
  withFileLock as withFileLockLib,
  withManifestLock as withManifestLockLib,
} from './rsi-lib/locks.mjs';
import {
  GUARD_MARGINS_LOG_FILE,
  GUARD_MARGIN_DRIFT_FILE,
  GUARD_MARGINS_TAIL_MAX_BYTES,
  GUARD_MARGINS_MAX_KEEP_ROWS,
  GUARD_MARGIN_DRIFT_MAX_CHARS,
  guardMarginsPathForRun,
  guardMarginDriftPathForRun,
  roundSig4,
  parseNumericMetric,
  computeGuardMargins,
  appendGuardMarginRow,
  readGuardMarginsTail,
  ruleMarginFromRow,
  buildGuardMarginDrift,
  writeGuardMarginDrift,
} from './rsi-lib/drift.mjs';
import {
  DEFAULT_PROTECTED_EVAL_RE,
  REPAIR_PATCH_REL_RE,
  BEHAVIOR_SIG_MAX_BYTES,
  BEHAVIOR_SIG_MAX_FAILED_HASHES,
  BEHAVIOR_SIG_MAX_BUCKETS,
  STEPPING_STONE_DIGEST_MAX_CHARS,
  inferOrthogonalDirection,
  parseOrthogonalMetricSpec as parseOrthogonalMetricSpecLib,
  isStrictlyBetterOrthogonal,
  loadSteppingStones,
  saveSteppingStones,
  isProtectedEvalPath as isProtectedEvalPathLib,
  shortSha12,
  round4Plain,
  buildBehaviorSig as buildBehaviorSigLib,
  stoneComplementarity,
  stoneBucketOverlap,
  normPrimaryForDirection,
  normOrthForDirection,
  paretoDominates,
  computeDisjointStonePairs,
  estimateCjkTokens,
  buildSteppingStoneDigest,
} from './rsi-lib/stones.mjs';
import {
  runIsolatedProbe,
  loadProbesIndex,
  buildProbesDigest,
} from './rsi-lib/probes.mjs';
import {
  PARETO_FRONTIER_FILE,
  PARETO_MAX_FRONTIER,
  PARETO_EPS,
  normalizeObjectiveSpecs,
  extractObjectivesFromEval,
  evaluateCandidateAgainstFrontier,
  loadParetoFrontier,
  saveParetoFrontier,
  pruneAndInsertFrontier,
  computeParetoKnee,
  buildParetoDigest,
} from './rsi-lib/pareto.mjs';
import {
  EVAL_AUDIT_FILE,
  EVAL_AUDIT_DEFAULT_REPEATS,
  EVAL_AUDIT_MAX_REPEATS,
  computeCommandHashes,
  evalAuditPathForRun,
  loadEvalAuditDoc,
  parseSplitItemHashes,
  persistEvalAuditRecord,
  runEvalAudit,
  verifyReusableCheck6Receipt,
} from './rsi-lib/eval-audit.mjs';
import {
  amendContract,
  amendContractTools,
  checkManifestMatchesContract,
  closeContract,
  computeContractSha256,
  contractPathForRun,
  initContract,
  loadContract,
  resolveRunDirInsideAutoresearch,
} from './rsi-lib/contract.mjs';
import {
  loadStageLedger as loadStageLedgerLib,
  saveStageLedgerAtomic,
  holdoutLedgerPathForRoot,
  deriveHoldoutId,
  loadHoldoutLedger as loadHoldoutLedgerLib,
  saveHoldoutLedgerAtomic,
  getHoldoutEntry as getHoldoutEntryLib,
  recordHoldoutOpen as recordHoldoutOpenLib,
  parseStageDatasetHashes as parseStageDatasetHashesLib,
  parseStageDumbBaseline as parseStageDumbBaselineLib,
} from './rsi-lib/stage-holdout.mjs';
import {
  ATTEST_FILE,
  ATTEST_ENV_SCRUB_RE,
  isHardAttestFailure,
  attestPathForRun,
  buildSanitizedSubprocessEnv,
  parseAgentMeta,
  readTsvInfo,
  assertAttestWriteReady,
  buildPreparedLedgerIntent,
  finalizeAttestRecord,
  applyAnchorPatchToManifest,
  appendBufferAtOffsetAtomic,
  verifyAttestation,
} from './rsi-lib/attest.mjs';
import {
  DEFAULT_CLEAN_EVAL_MAX_COPY_BYTES,
  sanitizeEvalRunSlug,
  safeRemoveEvalWorktree,
  cleanStaleEvalWorktrees,
  classifyCleanEvalPaths,
  precheckCleanEvalCopies,
  createEvalWorktree,
  materializeEvalInputs,
  verifyCopiedProtectedPaths,
  findOverlappingPaths,
} from './rsi-lib/clean-eval.mjs';
import {
  VIEWER_DEFAULT_MAX_DIFF_CHARS,
  generateLineageViewer,
} from './rsi-lib/viewer.mjs';

// Capture attestation key and fault-injection knobs once at startup, then scrub from process.env
const ATTEST_HMAC_KEY_RAW = typeof process.env.AR_ATTEST_HMAC_KEY === 'string' && process.env.AR_ATTEST_HMAC_KEY.length > 0
  ? process.env.AR_ATTEST_HMAC_KEY
  : null;
const FAULT_ENABLE = process.env.AR_FAULT_ENABLE === '1';
const FAULT_POINT = typeof process.env.AR_FAULT_POINT === 'string' && process.env.AR_FAULT_POINT.trim()
  ? process.env.AR_FAULT_POINT.trim()
  : null;
for (const envKey of Object.keys(process.env)) {
  if (ATTEST_ENV_SCRUB_RE.test(envKey)) {
    delete process.env[envKey];
  }
}
const ALLOWED_FAULT_POINTS = new Set([
  'post-items-rename',
  'post-promote-reset',
  'post-attest-tsv',
  'post-attest-jsonl',
]);
function maybeInjectFault(point) {
  if (FAULT_ENABLE && ALLOWED_FAULT_POINTS.has(point) && FAULT_POINT === point) {
    process.kill(process.pid, 'SIGKILL');
  }
}

function die(msg, code = 2) {
  console.error(`rsi-gate error: ${msg}`);
  process.exit(code);
}

function acquireNamedLock(lockPath, leaseSec = DEFAULT_REPAIR_LOCK_LEASE_SEC, waitTimeoutMs = 15000) {
  return acquireNamedLockLib(lockPath, leaseSec, waitTimeoutMs, { onTimeout: (msg) => die(msg) });
}

function withFileLock(lockPath, fn, opts = {}) {
  return withFileLockLib(lockPath, fn, { ...opts, onTimeout: (msg) => die(msg) });
}

function withManifestLock(runDirAbs, fn, opts = {}) {
  return withManifestLockLib(runDirAbs, fn, { ...opts, onTimeout: (msg) => die(msg) });
}

function isTransientCachePath(relPath) {
  const norm = toPosix(relPath);
  if (!norm) return false;
  if (/(^|\/)(__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)(\/|$)/.test(norm)) return true;
  if (/(\.pyc|\.pyo)$/.test(norm)) return true;
  if (/(^|\/)\.DS_Store$/.test(norm)) return true;
  return false;
}

const SIBLING_RUN_DIR_RE =
  /^autoresearch\/(?:discover|rsi|research|reason|plan|debug|fix|security|ship|scenario|predict|learn|probe|improve|evals|regression|orchestrator|classic|autoresearch|staged|swarm)-[a-zA-Z0-9._-]+(?:\/|$)/;
const SIBLING_RUN_MARKERS = [
  'rsi-manifest.json',
  'handoff.json',
  'discovery-state.json',
  'research-charter.md',
  'stage-ledger.json',
  'swarm-state.json',
  'orchestrator-state.json',
  '.ar-active',
  'task-brief.md',
];

function isExplicitlyTargetedByManifest(norm, manifest) {
  if (!manifest || typeof manifest !== 'object') return false;
  if (manifest.protected_hashes && Object.prototype.hasOwnProperty.call(manifest.protected_hashes, norm)) {
    return true;
  }
  if (Array.isArray(manifest.holdout_patterns) && matchesHoldout(norm, manifest.holdout_patterns)) {
    return true;
  }
  if (Array.isArray(manifest.scope) && matchesAnyGlob(norm, manifest.scope)) {
    return true;
  }
  return false;
}

function isSiblingRunMetaPath(norm, runDirRel, opts = {}) {
  if (!norm.startsWith('autoresearch/')) return false;
  if (isExplicitlyTargetedByManifest(norm, opts.manifest)) return false;
  if (SIBLING_RUN_DIR_RE.test(norm)) return true;
  if (opts.repoRoot) {
    const parts = norm.split('/');
    const seg = parts[1];
    if (seg && `autoresearch/${seg}` !== runDirRel) {
      const candidateDir = path.resolve(opts.repoRoot, 'autoresearch', seg);
      try {
        if (fs.existsSync(candidateDir) && fs.statSync(candidateDir).isDirectory()) {
          for (const marker of SIBLING_RUN_MARKERS) {
            if (fs.existsSync(path.join(candidateDir, marker))) return true;
          }
        }
      } catch {
        // ignore unreadable sibling candidate dir
      }
    }
  }
  return false;
}

function isIgnoredMetaPath(relPath, runDirRel, opts = {}) {
  const norm = toPosix(relPath);
  if (!norm) return false;
  if (runDirRel && (norm === runDirRel || norm.startsWith(runDirRel + '/'))) return true;
  if (norm === 'autoresearch/LEARNINGS.md') return true;
  if (
    (norm === 'autoresearch/LEARNINGS.utility.json' || /^autoresearch\/LEARNINGS\.utility\.json\.tmp\./.test(norm)) &&
    !isExplicitlyTargetedByManifest(norm, opts.manifest)
  ) {
    return true;
  }
  if (norm === 'autoresearch/playbook.md') return true;
  if (norm === 'autoresearch/sim' || norm.startsWith('autoresearch/sim/')) return true;
  if (
    (norm === 'autoresearch/holdout-ledger.json' || /^autoresearch\/holdout-ledger\.json\.tmp\.\d+$/.test(norm)) &&
    !isExplicitlyTargetedByManifest(norm, opts.manifest)
  ) {
    return true;
  }
  if (norm === '.autoresearch-worktrees' || norm.startsWith('.autoresearch-worktrees/')) return true;
  if (isSiblingRunMetaPath(norm, runDirRel, opts)) return true;
  if (isTransientCachePath(norm)) return true;
  return false;
}

function globToRegExp(glob) {
  const norm = toPosix(glob);
  if (!norm) return /^$/;
  let re = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.+/)?';
          i += 3;
          continue;
        }
        re += '.*';
        i += 2;
        continue;
      }
      re += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      re += '[^/]';
      i += 1;
      continue;
    }
    if ('\\.^$+{}()|[]'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
    i += 1;
  }
  re += '$';
  return new RegExp(re);
}

function matchesAnyGlob(relPath, globs) {
  const norm = toPosix(relPath);
  for (const g of globs || []) {
    const clean = toPosix(g);
    if (!clean) continue;
    if (norm === clean) return true;
    if (clean.endsWith('/**')) {
      const prefix = clean.slice(0, -3);
      if (norm === prefix || norm.startsWith(prefix + '/')) return true;
    }
    if (globToRegExp(clean).test(norm)) return true;
  }
  return false;
}

function matchesHoldout(relPath, patterns) {
  const norm = toPosix(relPath);
  const lower = norm.toLowerCase();
  for (const raw of patterns || []) {
    const p = toPosix(raw);
    if (!p) continue;
    if (p.includes('*') || p.includes('?')) {
      if (globToRegExp(p).test(norm)) return true;
    } else if (norm === p || lower.includes(p.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function runGit(args, cwd) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    env: buildSanitizedSubprocessEnv(process.env),
  });
}

function gitStatusPorcelain(repoRoot) {
  const res = spawnSync('git', ['status', '--porcelain=v1', '-z', '-uall'], {
    cwd: repoRoot,
    encoding: 'buffer',
    maxBuffer: 20 * 1024 * 1024,
    env: buildSanitizedSubprocessEnv(process.env),
  });
  if (res.status !== 0) {
    const err = res.stderr ? res.stderr.toString('utf8') : 'git status failed';
    throw new Error(err.trim());
  }
  const buf = res.stdout || Buffer.alloc(0);
  const tokens = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      tokens.push(buf.subarray(start, i).toString('utf8'));
      start = i + 1;
    }
  }
  const trackedChanged = [];
  const untracked = [];
  const allSet = new Set();

  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const p1 = toPosix(rec.slice(3));
    if (xy === '??') {
      untracked.push(p1);
      allSet.add(p1);
    } else {
      trackedChanged.push(p1);
      allSet.add(p1);
      if ((xy[0] === 'R' || xy[0] === 'C') && i + 1 < tokens.length) {
        const p2 = toPosix(tokens[++i]);
        if (p2) {
          trackedChanged.push(p2);
          allSet.add(p2);
        }
      }
    }
  }
  return {
    trackedChanged: Array.from(new Set(trackedChanged)),
    untracked: Array.from(new Set(untracked)),
    all: Array.from(allSet),
  };
}

function tryExtractBalancedJson(text) {
  const candidates = [];
  // Scan backwards for '}' and match balanced '{'
  for (let end = text.length - 1; end >= 0; end--) {
    if (text[end] !== '}') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    // Forward scan is safer for string escaping; instead scan all '{' positions before end
    for (let start = 0; start < end; start++) {
      if (text[start] !== '{') continue;
      depth = 0;
      inString = false;
      escaped = false;
      let matchedAt = -1;
      for (let k = start; k <= end; k++) {
        const ch = text[k];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            matchedAt = k;
            break;
          }
        }
      }
      if (matchedAt === end) {
        const slice = text.slice(start, end + 1);
        try {
          const obj = JSON.parse(slice);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            candidates.push(obj);
          }
        } catch {
          // ignore non-JSON braces
        }
        break;
      }
    }
    if (candidates.length > 0) break;
  }
  return candidates.length > 0 ? candidates[0] : null;
}

function parseEvalOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return { ok: false, error: 'empty-output' };

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          const rawMetric = obj.metric ?? obj.score;
          if (typeof rawMetric === 'number' && Number.isFinite(rawMetric)) {
            return normalizeJsonEval(obj, rawMetric);
          }
          if (typeof rawMetric === 'string' && rawMetric.trim() !== '' && Number.isFinite(Number(rawMetric))) {
            return normalizeJsonEval(obj, Number(rawMetric));
          }
          if (obj.verdict !== undefined || obj.passed !== undefined || obj.guard_passed !== undefined) {
            return normalizeJsonEval(obj, null);
          }
        }
      } catch {
        // continue
      }
    }
  }

  const balanced = tryExtractBalancedJson(text);
  if (balanced) {
    const rawMetric = balanced.metric ?? balanced.score;
    if (typeof rawMetric === 'number' && Number.isFinite(rawMetric)) {
      return normalizeJsonEval(balanced, rawMetric);
    }
    if (typeof rawMetric === 'string' && rawMetric.trim() !== '' && Number.isFinite(Number(rawMetric))) {
      return normalizeJsonEval(balanced, Number(rawMetric));
    }
    if (balanced.verdict !== undefined || balanced.passed !== undefined || balanced.guard_passed !== undefined) {
      return normalizeJsonEval(balanced, null);
    }
  }

  const matches = text.match(/[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/g);
  if (matches && matches.length > 0) {
    for (let i = matches.length - 1; i >= 0; i--) {
      const val = Number(matches[i]);
      if (Number.isFinite(val)) {
        return {
          ok: true,
          metric: val,
          guard_passed: null,
          guard_metrics: {},
          diagnostics: null,
          verdict: null,
          passed: null,
          raw_json: null,
        };
      }
    }
  }

  return { ok: false, error: 'no-numeric-metric' };
}

function normalizeJsonEval(obj, metricVal) {
  const raw_json = obj;
  return {
    ok: metricVal !== null || obj.verdict !== undefined || obj.passed !== undefined || obj.guard_passed !== undefined,
    metric: metricVal,
    guard_passed: typeof obj.guard_passed === 'boolean' ? obj.guard_passed : null,
    guard_metrics: obj.guard_metrics && typeof obj.guard_metrics === 'object' && !Array.isArray(obj.guard_metrics)
      ? obj.guard_metrics
      : {},
    diagnostics: obj.diagnostics && typeof obj.diagnostics === 'object' && !Array.isArray(obj.diagnostics)
      ? obj.diagnostics
      : null,
    objectives: obj.objectives && typeof obj.objectives === 'object' && !Array.isArray(obj.objectives)
      ? obj.objectives
      : null,
    verdict: typeof obj.verdict === 'string' ? obj.verdict : null,
    passed: typeof obj.passed === 'boolean' ? obj.passed : null,
    raw_json: obj,
  };
}

function mergeStageGuardMetrics(target, stagePrefix, stageMetrics, stageMetricVal) {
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

function unknownProblemIdMessage(sim, rawId) {
  const existing = (sim?.problems || []).map((p) => p.id).filter(Boolean).slice(0, 10).join(', ') || 'none';
  return `Unknown --problem-id: ${rawId} (existing: ${existing}; to open a new SIM problem pass --problem-id new --problem-name "<root cause>")`;
}

function evaluateGuardRules(rules, metricsMap) {
  const details = [];
  let allPassed = true;
  for (const rawRule of rules || []) {
    const rule = String(rawRule || '').trim();
    if (!rule) continue;
    const m = rule.match(/^([A-Za-z0-9_.:-]+)\s*(<=|>=|==|!=|<|>)\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)$/);
    if (!m) {
      allPassed = false;
      details.push({ rule, key: null, actual: null, expected: rule, passed: false, error: 'invalid-rule-syntax' });
      continue;
    }
    const [, key, op, numStr] = m;
    const expected = Number(numStr);
    const actualRaw = metricsMap ? metricsMap[key] : undefined;
    const actual = typeof actualRaw === 'number' && Number.isFinite(actualRaw)
      ? actualRaw
      : (typeof actualRaw === 'string' && actualRaw.trim() !== '' && Number.isFinite(Number(actualRaw))
        ? Number(actualRaw)
        : null);

    let passed = false;
    if (actual !== null) {
      if (op === '<=') passed = actual <= expected;
      else if (op === '>=') passed = actual >= expected;
      else if (op === '<') passed = actual < expected;
      else if (op === '>') passed = actual > expected;
      else if (op === '==') passed = actual === expected;
      else if (op === '!=') passed = actual !== expected;
    }
    if (!passed) allPassed = false;
    details.push({ rule, key, op, actual, expected, passed });
  }
  const summary = details.length === 0
    ? '-'
    : details.map((d) => `${d.key ?? d.rule}=${d.actual ?? 'missing'}(${d.passed ? 'ok' : 'FAIL'})`).join('; ');
  return { passed: allPassed, details, summary };
}

// --- A3 Pure Helpers: Item Scores, Flip Metrics & Clustered Paired Bootstrap ---
const MAX_ITEM_SCORES = 10000;
const SOFT_HURT_EPS = 1e-12;
const SOFT_HURT_GUARD_KEYS_RE = /\b(?:verify\.)?(?:pass_to_fail_count|pass_to_fail_rate|high_cost_flip_count|hurt_count|gain_count|flip_only_hurt_count|contradictory_flip_count|soft_hurt_penalty|soft_hurt_gross_gain|soft_hurt_net_gain)\b/;
const SOFT_HURT_ONLY_KEYS_RE = /\b(?:verify\.)?(?:hurt_count|gain_count|flip_only_hurt_count|contradictory_flip_count|soft_hurt_penalty|soft_hurt_gross_gain|soft_hurt_net_gain)\b/;
const SOFT_HURT_ZERO_METRICS = Object.freeze({
  hurt_count: 0,
  gain_count: 0,
  flip_only_hurt_count: 0,
  contradictory_flip_count: 0,
  soft_hurt_penalty: 0,
  soft_hurt_gross_gain: 0,
  soft_hurt_net_gain: 0,
});
const REGRET_DIGEST_MAX_CHARS = 1280; // <= 320 tok at Math.ceil(chars / 4)
const REGRET_CRITIC_MAX_CHARS = 800;  // <= 200 tok at Math.ceil(chars / 4)
const REGRET_ID_MAX_CHARS = 40;
const DEFAULT_REPAIR_TTL_SEC = 1800;
const MAX_REPAIR_PATCH_BYTES = 2 * 1024 * 1024;
const TERMINAL_REPAIR_STATUSES = new Set([
  'promoted',
  'exhausted',
  'expired',
  'abandoned',
  'invalidated_amend',
  'invalidated_finalize',
  'rollback_failed',
]);
const REPAIR_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SNAPSHOT_TX_SPECS = Object.freeze([
  { shaKey: 'incumbent_items_sha', file: 'incumbent_items.json' },
  { shaKey: 'prev_incumbent_items_sha', file: 'prev_incumbent_items.json' },
  { shaKey: 'last_rejected_items_sha', file: 'last_rejected_items.json' },
  { shaKey: 'regret_streaks_sha', file: 'regret-streaks.json' },
]);

function incumbentItemsPathForRun(runDirAbs) {
  return path.join(runDirAbs, 'incumbent_items.json');
}

function prevIncumbentItemsPathForRun(runDirAbs) {
  return path.join(runDirAbs, 'prev_incumbent_items.json');
}

function lastRejectedItemsPathForRun(runDirAbs) {
  return path.join(runDirAbs, 'last_rejected_items.json');
}

function regretStreaksPathForRun(runDirAbs) {
  return path.join(runDirAbs, 'regret-streaks.json');
}

function regretDigestPathForRun(runDirAbs) {
  return path.join(runDirAbs, 'regret-digest.json');
}

function repairsDirForRun(runDirAbs) {
  return path.join(runDirAbs, 'repairs');
}

function repairTokenPaths(runDirAbs, token) {
  const dir = repairsDirForRun(runDirAbs);
  return {
    dir,
    jsonPath: path.join(dir, `${token}.json`),
    patchPath: path.join(dir, `${token}.patch`),
  };
}

function isIsoExpired(iso, nowMs = Date.now()) {
  if (typeof iso !== 'string' || iso.trim() === '') return false;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return false;
  return ms <= nowMs;
}

function computeEvalLeaseSec(manifest) {
  const baseTimeout = Number(manifest?.timeout_sec || 300);
  const confirmTimeout = Number(manifest?.confirm_timeout_sec || baseTimeout);
  const seedCount = Array.isArray(manifest?.confirm_seeds) ? manifest.confirm_seeds.length : 0;
  const confirmTotal = manifest?.confirm_cmd ? confirmTimeout * Math.max(1, seedCount) : 0;
  const guardTotal = manifest?.guard_cmd ? baseTimeout : 0;
  return Math.max(baseTimeout + confirmTotal + guardTotal + 120, 300);
}

function withRepairLock(runDirAbs, fn, opts = {}) {
  const release = acquireNamedLock(
    repairLockPathForRun(runDirAbs),
    Number(opts.leaseSec ?? DEFAULT_REPAIR_LOCK_LEASE_SEC),
    Number(opts.waitTimeoutMs ?? 15000)
  );
  try {
    return fn();
  } finally {
    release();
  }
}

function readRepairTokenDoc(runDirAbs, token) {
  if (!token || !REPAIR_TOKEN_RE.test(token)) return null;
  const { jsonPath } = repairTokenPaths(runDirAbs, token);
  return readJsonFileOrNull(jsonPath);
}

function writeRepairTokenDoc(runDirAbs, doc) {
  const { jsonPath } = repairTokenPaths(runDirAbs, doc.token);
  writeFileAtomic(jsonPath, JSON.stringify(doc, null, 2) + '\n');
}

function listAllRepairTokenDocs(runDirAbs) {
  const dir = repairsDirForRun(runDirAbs);
  if (!fs.existsSync(dir)) return [];
  const docs = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const fp = path.join(dir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (parsed && typeof parsed.token === 'string') {
        docs.push(parsed);
      }
    } catch {
      // ignore corrupt token file
    }
  }
  return docs;
}

function reclaimExpiredRepairTokens(manifest, runDirAbs, nowMs = Date.now()) {
  const docs = listAllRepairTokenDocs(runDirAbs);
  const hostname = os.hostname();
  const swarmState = readJsonFileOrNull(path.join(runDirAbs, 'swarm-state.json'));
  const nowIso = new Date(nowMs).toISOString();
  const reclaimed = [];

  for (const doc of docs) {
    if (TERMINAL_REPAIR_STATUSES.has(doc.status)) continue;
    let nextStatus = null;
    let settleReason = null;

    if (doc.status === 'staging') {
      const createdMs = Date.parse(String(doc.created_at || ''));
      if (!Number.isFinite(createdMs) || nowMs - createdMs >= 60 * 1000) {
        nextStatus = 'exhausted';
        settleReason = 'staging-abandoned';
      }
    } else if (doc.status === 'evaluating') {
      const leaseExpired = isIsoExpired(doc.eval_expires_at, nowMs);
      const ownerDead = doc.eval_host === hostname && !isPidAliveSameHost(Number(doc.eval_pid));
      if (leaseExpired || ownerDead) {
        nextStatus = 'exhausted';
        settleReason = leaseExpired ? 'eval-lease-expired' : 'eval-owner-dead';
      }
    } else if (doc.status === 'pending' || doc.status === 'checked_out') {
      const ttlMs = Math.max(1, Number(doc.repair_ttl_sec || DEFAULT_REPAIR_TTL_SEC)) * 1000;
      const createdMs = Date.parse(String(doc.created_at || ''));
      const effectiveDeadline = (typeof doc.expires_at === 'string' && Number.isFinite(Date.parse(doc.expires_at)))
        ? doc.expires_at
        : (Number.isFinite(createdMs) ? new Date(createdMs + ttlMs).toISOString() : null);
      if (effectiveDeadline && isIsoExpired(effectiveDeadline, nowMs)) {
        nextStatus = 'expired';
        settleReason = 'repair-ttl-expired';
      } else if (swarmState && typeof swarmState === 'object') {
        if (swarmState.status === 'closed' || (swarmState.incumbent_sha && swarmState.incumbent_sha !== doc.base_sha)) {
          nextStatus = 'exhausted';
          settleReason = 'swarm-state-healed';
        } else {
          const candidates = Array.isArray(swarmState.candidates) ? swarmState.candidates : [];
          const repairCand = candidates.find((c) => c && c.repair_of_token === doc.token);
          if (repairCand) {
            if (['STALE_BASE', 'DISCARDED', 'DISCARDED_NOISE', 'REJECTED_CHEAT'].includes(repairCand.state)) {
              nextStatus = 'exhausted';
              settleReason = `swarm-repair-${repairCand.state.toLowerCase()}`;
            }
          } else {
            const parentCand = candidates.find((c) => c && c.repair_token === doc.token);
            if (parentCand && (parentCand.superseded_by || parentCand.state !== 'REPAIR_REQUESTED')) {
              nextStatus = 'exhausted';
              settleReason = 'swarm-parent-closed';
            }
          }
        }
      }
    }

    if (nextStatus) {
      doc.status = nextStatus;
      doc.attempts_left = 0;
      doc.settle_reason = settleReason;
      doc.settled_at = nowIso;
      writeRepairTokenDoc(runDirAbs, doc);
      reclaimed.push({ token: doc.token, status: nextStatus, reason: settleReason });
    }
  }
  return reclaimed;
}

function listLiveClaimedTokens(runDirAbs) {
  return listAllRepairTokenDocs(runDirAbs).filter((d) => d.status === 'checked_out' || d.status === 'evaluating');
}

function hasLiveEvaluatingToken(runDirAbs) {
  return listAllRepairTokenDocs(runDirAbs).some((d) => d.status === 'evaluating');
}

function captureTempIndexPatch(repoRoot, changedFiles) {
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return { ok: false, reason: 'patch-capture-failed' };
  }
  const tmpIdx = path.join(os.tmpdir(), `ar-ridx-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const env = { ...buildSanitizedSubprocessEnv(process.env), GIT_INDEX_FILE: tmpIdx };
  try {
    const rt = spawnSync('git', ['read-tree', 'HEAD'], { cwd: repoRoot, env, encoding: 'utf8' });
    if (rt.status !== 0) return { ok: false, reason: 'patch-capture-failed', detail: (rt.stderr || '').trim() };
    const add = spawnSync('git', ['--literal-pathspecs', 'add', '-A', '--', ...changedFiles], { cwd: repoRoot, env, encoding: 'utf8' });
    if (add.status !== 0) return { ok: false, reason: 'patch-capture-failed', detail: (add.stderr || '').trim() };
    const diff = spawnSync(
      'git',
      [
        '-c', 'diff.noprefix=false',
        '-c', 'diff.mnemonicPrefix=false',
        '-c', 'core.autocrlf=false',
        '--literal-pathspecs',
        'diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD', '--', ...changedFiles,
      ],
      { cwd: repoRoot, env, encoding: 'buffer', maxBuffer: MAX_REPAIR_PATCH_BYTES * 2 }
    );
    if (diff.status !== 0 || !diff.stdout || diff.stdout.length === 0) {
      return { ok: false, reason: 'patch-capture-failed', detail: (diff.stderr || Buffer.alloc(0)).toString('utf8').trim() };
    }
    if (diff.stdout.length > MAX_REPAIR_PATCH_BYTES) {
      return { ok: false, reason: 'patch-too-large', bytes: diff.stdout.length };
    }
    return { ok: true, buffer: diff.stdout, sha256: sha256Buffer(diff.stdout) };
  } finally {
    try { fs.rmSync(tmpIdx, { force: true }); } catch { /* ignore */ }
  }
}

function parsePatchPaths(patchBuf) {
  const text = (Buffer.isBuffer(patchBuf) ? patchBuf.toString('utf8') : String(patchBuf || ''));
  const paths = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (m) {
      paths.add(m[1]);
      paths.add(m[2]);
    } else if (line.startsWith('--- a/')) {
      paths.add(line.slice(6).trim());
    } else if (line.startsWith('+++ b/')) {
      paths.add(line.slice(6).trim());
    } else if (line.startsWith('rename from ')) {
      paths.add(line.slice(12).trim());
    } else if (line.startsWith('rename to ')) {
      paths.add(line.slice(10).trim());
    }
  }
  return Array.from(paths);
}

function validatePatchPathsForManifest(manifest, patchBuf) {
  const paths = parsePatchPaths(patchBuf);
  if (paths.length === 0) return { ok: false, reason: 'empty-patch-paths' };
  const prot = manifest.protected_hashes || {};
  for (const rawP of paths) {
    if (rawP === '/dev/null') continue;
    if (path.isAbsolute(rawP)) return { ok: false, reason: `absolute-patch-path:${rawP}` };
    const norm = toPosix(rawP);
    if (!norm || norm === '..' || norm.startsWith('../') || norm.includes('/../')) {
      return { ok: false, reason: `traversal-patch-path:${rawP}` };
    }
    if (Object.prototype.hasOwnProperty.call(prot, norm)) {
      return { ok: false, reason: `protected-patch-path:${norm}` };
    }
    if (matchesHoldout(norm, manifest.holdout_patterns)) {
      return { ok: false, reason: `holdout-patch-path:${norm}` };
    }
    if (!matchesAnyGlob(norm, manifest.scope)) {
      return { ok: false, reason: `out-of-scope-patch-path:${norm}` };
    }
  }
  return { ok: true, paths };
}

function updateManifestAtomic(manifestPath, mutator) {
  const abs = path.resolve(manifestPath);
  const runDirAbs = path.dirname(abs);
  return withManifestLock(runDirAbs, () => {
    const fresh = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (mutator) mutator(fresh);
    writeFileAtomic(abs, JSON.stringify(fresh, null, 2) + '\n');
    return fresh;
  });
}

const PENDING_TX_KEYS = ['pending_items_tx', 'pending_pareto_tx', 'pending_attest_tx', 'pending_promote_tx'];

function findAnyPendingTxKey(manifest) {
  if (!manifest || typeof manifest !== 'object') return null;
  for (const k of PENDING_TX_KEYS) {
    if (manifest[k] != null) return k;
  }
  return null;
}

function formatTsvLine(cols) {
  return cols.map(sanitizeTsvCell).join('\t') + '\n';
}

function applyManifestPatchAndDeletes(fresh, patch, deletes) {
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    for (const [k, v] of Object.entries(patch)) {
      fresh[k] = v;
    }
  }
  if (Array.isArray(deletes)) {
    for (const k of deletes) {
      delete fresh[k];
    }
  }
}

function computeManifestPatchDiff(beforeObj, afterObj) {
  const patch = {};
  const deletes = [];
  const beforeKeys = new Set(Object.keys(beforeObj));
  const afterKeys = new Set(Object.keys(afterObj));
  for (const k of afterKeys) {
    if (PENDING_TX_KEYS.includes(k)) continue;
    if (!beforeKeys.has(k) || JSON.stringify(beforeObj[k]) !== JSON.stringify(afterObj[k])) {
      patch[k] = afterObj[k];
    }
  }
  for (const k of beforeKeys) {
    if (PENDING_TX_KEYS.includes(k)) continue;
    if (!afterKeys.has(k)) {
      deletes.push(k);
    }
  }
  return { patch, deletes };
}

function unwrapLockFatal(res) {
  if (res && res.fatalDie) {
    die(res.fatalDie.msg, res.fatalDie.code);
  }
  if (res && res.fatalJson) {
    emitJson(res.fatalJson.payload);
    process.exit(res.fatalJson.code);
  }
  return res;
}

function recoverPendingPromoteTx(manifestPath, opts = {}) {
  const abs = path.resolve(manifestPath);
  const runDirAbs = path.dirname(abs);
  const initial = readJsonFileOrNull(abs);
  if (!initial || initial.pending_promote_tx == null) {
    return { recovered: false, manifest: initial };
  }
  const runInside = () => withManifestLock(runDirAbs, () => {
    const fresh = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const tx = fresh.pending_promote_tx;
    if (!tx || typeof tx !== 'object') {
      return { recovered: false, manifest: fresh };
    }
    const targetSha = String(tx.target_sha || '').trim();
    const prevSha = tx.prev_sha ? String(tx.prev_sha).trim() : null;
    if (!targetSha || !tx.next_incumbent || typeof tx.next_incumbent !== 'object') {
      return { fatalDie: { msg: 'tx-tampered: malformed pending_promote_tx', code: 1 } };
    }
    const headRes = runGit(['rev-parse', 'HEAD'], fresh.repo_root);
    if (headRes.status !== 0) {
      return { fatalDie: { msg: `tx-tampered: cannot resolve HEAD during pending_promote_tx recovery: ${(headRes.stderr || '').trim()}`, code: 1 } };
    }
    const actualHead = headRes.stdout.trim();
    if (actualHead === targetSha) {
      fresh.incumbent = tx.next_incumbent;
      if (tx.ledger_intent && typeof tx.ledger_intent === 'object') {
        if (fresh.pending_attest_tx != null) {
          return { fatalDie: { msg: 'tx-tampered: pending_attest_tx already set while promoting pending_promote_tx', code: 1 } };
        }
        fresh.pending_attest_tx = tx.ledger_intent;
      }
      fresh.pending_promote_tx = null;
      writeFileAtomic(abs, JSON.stringify(fresh, null, 2) + '\n');
      return { recovered: true, action: 'roll-forward', manifest: fresh };
    }
    if (prevSha && actualHead === prevSha) {
      fresh.pending_promote_tx = null;
      writeFileAtomic(abs, JSON.stringify(fresh, null, 2) + '\n');
      return { recovered: true, action: 'abort', manifest: fresh };
    }
    return { fatalDie: { msg: `tx-tampered: pending_promote_tx HEAD mismatch (actual=${actualHead}, target=${targetSha}, prev=${prevSha})`, code: 1 } };
  });
  const res = opts.repairLockHeld ? runInside() : withRepairLock(runDirAbs, runInside);
  return unwrapLockFatal(res);
}

function recoverPendingItemsTx(manifestPath) {
  const abs = path.resolve(manifestPath);
  const runDirAbs = path.dirname(abs);
  const res = withManifestLock(runDirAbs, () => {
    const fresh = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const tx = fresh.pending_items_tx;
    if (!tx || typeof tx !== 'object' || !tx.files || typeof tx.files !== 'object') {
      return { recovered: false, manifest: fresh };
    }
    const repoRoot = fresh.repo_root;
    const entries = Object.entries(tx.files);
    if (entries.length === 0) {
      return { fatalDie: { msg: 'tx-tampered: pending_items_tx has empty files map', code: 1 } };
    }
    const classified = [];
    let nextCount = 0;
    let tamperedMsg = null;

    for (const [shaKey, spec] of entries) {
      if (!spec || typeof spec !== 'object' || !spec.rel) {
        tamperedMsg = `Malformed pending_items_tx entry for ${shaKey}`;
        break;
      }
      const liveAbs = path.resolve(repoRoot, spec.rel);
      const nextAbs = `${liveAbs}.next`;
      const prevSha = spec.prev_sha ?? null;
      const nextSha = spec.next_sha ?? null;
      const liveSha = sha256NullableFile(liveAbs);

      if (prevSha === nextSha) {
        if (liveSha !== nextSha) {
          tamperedMsg = `pending_items_tx UNCHANGED mismatch for ${spec.rel} (expected=${nextSha}, actual=${liveSha})`;
          break;
        }
        classified.push({ shaKey, spec, liveAbs, nextAbs, prevSha, nextSha, liveSha, state: 'UNCHANGED' });
      } else if (liveSha === nextSha) {
        nextCount += 1;
        classified.push({ shaKey, spec, liveAbs, nextAbs, prevSha, nextSha, liveSha, state: 'NEXT' });
      } else if (liveSha === prevSha) {
        classified.push({ shaKey, spec, liveAbs, nextAbs, prevSha, nextSha, liveSha, state: 'PREV' });
      } else {
        tamperedMsg = `pending_items_tx TAMPERED for ${spec.rel} (prev=${prevSha}, next=${nextSha}, actual=${liveSha})`;
        break;
      }
    }

    if (tamperedMsg) {
      return { fatalDie: { msg: `tx-tampered: ${tamperedMsg}`, code: 2 } };
    }

    if (nextCount === 0) {
      // All non-unchanged entries are still at PREV: roll back cleanly & discard patch/intents
      for (const item of classified) {
        try { fs.rmSync(item.nextAbs, { force: true }); } catch { /* ignore */ }
      }
      fresh.pending_items_tx = null;
      writeFileAtomic(abs, JSON.stringify(fresh, null, 2) + '\n');
      return { recovered: true, action: 'rollback', manifest: fresh };
    }

    // Any NEXT: verify every remaining PREV with next_sha !== null has intact .next
    for (const item of classified) {
      if (item.state === 'PREV' && item.nextSha !== null) {
        const stagedSha = sha256NullableFile(item.nextAbs);
        if (stagedSha !== item.nextSha) {
          return { fatalDie: { msg: `tx-incomplete-tampered: missing or corrupt ${item.spec.rel}.next (expected=${item.nextSha}, actual=${stagedSha})`, code: 2 } };
        }
      }
    }
    for (const item of classified) {
      if (item.state === 'PREV') {
        if (item.nextSha !== null) {
          fs.renameSync(item.nextAbs, item.liveAbs);
        } else {
          fs.rmSync(item.liveAbs, { force: true });
        }
      } else {
        try { fs.rmSync(item.nextAbs, { force: true }); } catch { /* ignore */ }
      }
      fresh[item.shaKey] = item.nextSha;
    }
    try {
      const dfd = fs.openSync(runDirAbs, 'r');
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch { /* best-effort */ }
    applyManifestPatchAndDeletes(fresh, tx.manifest_patch, tx.manifest_patch_deletes);
    if (tx.pareto_intent && typeof tx.pareto_intent === 'object') {
      fresh.pending_pareto_tx = tx.pareto_intent;
    }
    if (tx.ledger_intent && typeof tx.ledger_intent === 'object') {
      fresh.pending_attest_tx = tx.ledger_intent;
    }
    fresh.pending_items_tx = null;
    writeFileAtomic(abs, JSON.stringify(fresh, null, 2) + '\n');
    return { recovered: true, action: 'roll-forward', manifest: fresh };
  });
  return unwrapLockFatal(res);
}

function recoverPendingParetoTx(manifestPath) {
  const abs = path.resolve(manifestPath);
  const runDirAbs = path.dirname(abs);
  const initial = readJsonFileOrNull(abs);
  if (!initial || initial.pending_pareto_tx == null) {
    return { recovered: false, manifest: initial, paretoMeta: null };
  }
  return withManifestLock(runDirAbs, () => {
    const fresh = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const tx = fresh.pending_pareto_tx;
    if (!tx || typeof tx !== 'object' || !tx.entry || typeof tx.entry !== 'object') {
      return { recovered: false, manifest: fresh, paretoMeta: null };
    }
    const frontierPath = tx.frontier_path || path.join(runDirAbs, fresh.pareto_file || PARETO_FRONTIER_FILE);
    const objectives = Array.isArray(tx.objectives) ? tx.objectives : (fresh.objectives || []);
    const maxFrontier = Number(tx.max_frontier || PARETO_MAX_FRONTIER);
    let paretoMeta = null;
    withFileLock(`${frontierPath}.lock`, () => {
      const doc = loadParetoFrontier(frontierPath, objectives);
      // Idempotent upsert by sha
      const targetSha = String(tx.entry.sha || '').toLowerCase();
      if (targetSha && Array.isArray(doc.points)) {
        doc.points = doc.points.filter((p) => String(p?.sha || '').toLowerCase() !== targetSha);
      }
      const inserted = pruneAndInsertFrontier(doc, tx.entry, objectives, maxFrontier);
      saveParetoFrontier(frontierPath, inserted.doc);
      paretoMeta = {
        frontier_size: inserted.frontier_size,
        dominated_removed: inserted.dominated_removed,
      };
    }, { label: 'pareto' });
    fresh.pending_pareto_tx = null;
    writeFileAtomic(abs, JSON.stringify(fresh, null, 2) + '\n');
    return { recovered: true, action: 'roll-forward', manifest: fresh, paretoMeta };
  });
}

function recoverPendingAttestTx(manifestPath) {
  const abs = path.resolve(manifestPath);
  const runDirAbs = path.dirname(abs);
  const initial = readJsonFileOrNull(abs);
  if (!initial || initial.pending_attest_tx == null) {
    return { recovered: false, manifest: initial };
  }
  const res = withManifestLock(runDirAbs, () => {
    const fresh = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const tx = fresh.pending_attest_tx;
    if (!tx || typeof tx !== 'object' || !tx.row_fields || typeof tx.tsv_line !== 'string') {
      return { fatalDie: { msg: 'attest-tampered: malformed pending_attest_tx', code: 1 } };
    }
    const mustHaveHmac = Boolean(
      tx.hmac_required === true
      || tx.anchor_patch?.attest_hmac_enabled === true
      || fresh.attest_hmac_enabled === true
    );
    if (mustHaveHmac) {
      if (!ATTEST_HMAC_KEY_RAW) {
        return {
          fatalJson: {
            code: 1,
            payload: {
              ok: false,
              status: 'attest-hmac-key-missing',
              reason: 'attest-hmac-key-missing',
              error: 'Cannot recover pending_attest_tx with hmac_required=true without AR_ATTEST_HMAC_KEY.',
            },
          },
        };
      }
      const preflight = assertAttestWriteReady(fresh, runDirAbs, ATTEST_HMAC_KEY_RAW);
      if (!preflight.ok) {
        return {
          fatalJson: {
            code: 1,
            payload: {
              ok: false,
              status: preflight.code,
              reason: preflight.code,
              error: preflight.error,
            },
          },
        };
      }
    }

    const tsvPath = path.join(runDirAbs, 'rsi-results.tsv');
    const attestPath = attestPathForRun(runDirAbs);
    const tsvOffset = Number(tx.tsv_offset);
    const attestOffset = Number(tx.attest_offset);
    if (!Number.isInteger(tsvOffset) || tsvOffset < 0 || !Number.isInteger(attestOffset) || attestOffset < 0) {
      return { fatalDie: { msg: 'attest-tampered: invalid byte offsets in pending_attest_tx', code: 1 } };
    }
    if (fs.existsSync(tsvPath) && tx.row_fields.tsv_header_sha256) {
      const liveHeader = readTsvInfo(tsvPath);
      if (!liveHeader.headerSha256 || liveHeader.headerSha256 !== tx.row_fields.tsv_header_sha256) {
        return {
          fatalJson: {
            code: 1,
            payload: {
              ok: false,
              status: 'attest-header-mismatch',
              reason: 'attest-header-mismatch',
              error: 'rsi-results.tsv header changed while pending_attest_tx was in flight.',
            },
          },
        };
      }
    }

    const finalized = finalizeAttestRecord(tx, fresh, ATTEST_HMAC_KEY_RAW);
    const tsvBuf = Buffer.from(tx.tsv_line, 'utf8');
    const tsvRes = appendBufferAtOffsetAtomic(tsvPath, tsvOffset, tsvBuf, 'rsi-results.tsv');
    if (!tsvRes.ok) {
      return {
        fatalJson: {
          code: 1,
          payload: { ok: false, status: tsvRes.code, reason: tsvRes.code, error: tsvRes.error },
        },
      };
    }
    maybeInjectFault('post-attest-tsv');

    const jsonlRes = appendBufferAtOffsetAtomic(attestPath, attestOffset, finalized.jsonLineBuf, ATTEST_FILE);
    if (!jsonlRes.ok) {
      return {
        fatalJson: {
          code: 1,
          payload: { ok: false, status: jsonlRes.code, reason: jsonlRes.code, error: jsonlRes.error },
        },
      };
    }
    maybeInjectFault('post-attest-jsonl');

    applyAnchorPatchToManifest(fresh, tx.anchor_patch);
    fresh.attest_initialized = true;
    fresh.attest_row_count = finalized.nextRowCount;
    fresh.attest_head_digest = finalized.nextHeadDigest;
    if (finalized.nextHeadHmac) {
      fresh.attest_head_hmac = finalized.nextHeadHmac;
    }
    fresh.pending_attest_tx = null;
    writeFileAtomic(abs, JSON.stringify(fresh, null, 2) + '\n');
    return { recovered: true, action: 'roll-forward', manifest: fresh, attest_record: finalized.fullRecord };
  });
  return unwrapLockFatal(res);
}

function recoverAllPendingTx(manifestPath, opts = {}) {
  const abs = path.resolve(manifestPath);
  let recovered = false;
  const actions = [];
  let manifest = JSON.parse(fs.readFileSync(abs, 'utf8'));

  // Phase 1: pending_promote_tx
  const r1 = recoverPendingPromoteTx(abs, { repairLockHeld: Boolean(opts.repairLockHeld) });
  if (r1.recovered) { recovered = true; actions.push(`promote:${r1.action}`); manifest = r1.manifest; }

  // Phase 2: pending_items_tx
  const r2 = recoverPendingItemsTx(abs);
  if (r2.recovered) { recovered = true; actions.push(`items:${r2.action}`); manifest = r2.manifest; }

  // Phase 3: pending_pareto_tx
  const r3 = recoverPendingParetoTx(abs);
  if (r3.recovered) { recovered = true; actions.push(`pareto:${r3.action}`); manifest = r3.manifest; }

  // Phase 4: pending_attest_tx
  const r4 = recoverPendingAttestTx(abs);
  if (r4.recovered) { recovered = true; actions.push(`attest:${r4.action}`); manifest = r4.manifest; }

  return { recovered, actions, manifest, paretoMeta: r3.paretoMeta || null };
}

function failOnAttestPreflight(preflight) {
  emitJson({
    ok: false,
    status: preflight.code,
    reason: preflight.code,
    error: preflight.error,
  });
  process.exit(1);
}

function commitStateAndLedgerTx(manifestPath, runDirAbs, stagedEntries, extraMutator, opts = {}) {
  const abs = path.resolve(manifestPath);
  const currentManifest = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const pendingKeyBefore = findAnyPendingTxKey(currentManifest);
  if (pendingKeyBefore) {
    die(`pending-tx-in-flight: unrecovered ${pendingKeyBefore} already present in rsi-manifest.json`);
  }
  const repoRoot = currentManifest.repo_root;
  const runDirRel = toPosix(currentManifest.run_dir);
  const txFiles = {};
  const ops = [];

  for (const entry of stagedEntries || []) {
    const { shaKey, file, content } = entry;
    const rel = toPosix(path.join(runDirRel, file));
    const liveAbs = path.resolve(repoRoot, rel);
    const nextAbs = `${liveAbs}.next`;
    const prevSha = currentManifest[shaKey] ?? null;
    const dataBuf = content === null || content === undefined
      ? null
      : (Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8'));
    const nextSha = dataBuf === null ? null : sha256Buffer(dataBuf);
    if (prevSha === nextSha) continue;
    txFiles[shaKey] = { rel, prev_sha: prevSha, next_sha: nextSha };
    ops.push({ shaKey, rel, liveAbs, nextAbs, dataBuf, prevSha, nextSha });
  }

  const hasLedgerIntent = Boolean(opts.ledgerIntent && typeof opts.ledgerIntent === 'object');
  const hasParetoIntent = Boolean(opts.paretoIntent && typeof opts.paretoIntent === 'object');

  if (ops.length === 0) {
    // NEVER write an empty pending_items_tx
    let updated = currentManifest;
    if (extraMutator || hasLedgerIntent || hasParetoIntent) {
      updated = unwrapLockFatal(withManifestLock(runDirAbs, () => {
        const fresh = JSON.parse(fs.readFileSync(abs, 'utf8'));
        const pendingKey = findAnyPendingTxKey(fresh);
        if (pendingKey) {
          return { fatalDie: { msg: `pending-tx-in-flight: unrecovered ${pendingKey} already present in rsi-manifest.json`, code: 2 } };
        }
        let preflight = null;
        if (hasLedgerIntent) {
          preflight = assertAttestWriteReady(fresh, runDirAbs, ATTEST_HMAC_KEY_RAW);
          if (!preflight.ok) {
            return { fatalJson: { code: 1, payload: { ok: false, status: preflight.code, reason: preflight.code, error: preflight.error } } };
          }
        }
        const beforeSnapshot = JSON.parse(JSON.stringify(fresh));
        if (extraMutator) extraMutator(fresh);
        if (hasParetoIntent) {
          fresh.pending_pareto_tx = opts.paretoIntent;
        }
        if (hasLedgerIntent) {
          fresh.pending_attest_tx = buildPreparedLedgerIntent({
            freshBeforeMutate: beforeSnapshot,
            draftAfterMutate: fresh,
            runDirAbs,
            stagedEntries: [],
            intentInput: opts.ledgerIntent,
            hmacKey: ATTEST_HMAC_KEY_RAW,
            enableHmacOnFirstWrite: Boolean(preflight?.enableHmacOnFirstWrite),
          });
        }
        writeFileAtomic(abs, JSON.stringify(fresh, null, 2) + '\n');
        return fresh;
      }));
    }
    let paretoMeta = null;
    if (hasParetoIntent) {
      const pr = recoverPendingParetoTx(abs);
      if (pr.manifest) updated = pr.manifest;
      paretoMeta = pr.paretoMeta || null;
    }
    if (hasLedgerIntent) {
      const ar = recoverPendingAttestTx(abs);
      if (ar.manifest) updated = ar.manifest;
    }
    if (opts.returnMeta) return { manifest: updated, paretoMeta };
    return updated;
  }

  // Stage all .next files atomically outside lock before recording tx intent
  for (const op of ops) {
    if (op.dataBuf !== null) {
      writeFileAtomic(op.nextAbs, op.dataBuf);
    }
  }

  let updatedManifest = null;
  try {
    updatedManifest = unwrapLockFatal(withManifestLock(runDirAbs, () => {
      const fresh = JSON.parse(fs.readFileSync(abs, 'utf8'));
      const pendingKey = findAnyPendingTxKey(fresh);
      if (pendingKey) {
        return { fatalDie: { msg: `pending-tx-in-flight: unrecovered ${pendingKey} already present in rsi-manifest.json`, code: 2 } };
      }
      let preflight = null;
      if (hasLedgerIntent) {
        preflight = assertAttestWriteReady(fresh, runDirAbs, ATTEST_HMAC_KEY_RAW);
        if (!preflight.ok) {
          return { fatalJson: { code: 1, payload: { ok: false, status: preflight.code, reason: preflight.code, error: preflight.error } } };
        }
      }
      const beforeSnapshot = JSON.parse(JSON.stringify(fresh));
      const draft = JSON.parse(JSON.stringify(fresh));
      if (extraMutator) extraMutator(draft);
      const { patch: manifestPatch, deletes: manifestPatchDeletes } = computeManifestPatchDiff(beforeSnapshot, draft);
      const preparedLedgerIntent = hasLedgerIntent
        ? buildPreparedLedgerIntent({
            freshBeforeMutate: beforeSnapshot,
            draftAfterMutate: draft,
            runDirAbs,
            stagedEntries,
            intentInput: opts.ledgerIntent,
            hmacKey: ATTEST_HMAC_KEY_RAW,
            enableHmacOnFirstWrite: Boolean(preflight?.enableHmacOnFirstWrite),
          })
        : null;

      fresh.pending_items_tx = {
        tx_id: preparedLedgerIntent?.tx_id || crypto.randomUUID(),
        created_at: new Date().toISOString(),
        files: txFiles,
        ...(Object.keys(manifestPatch).length > 0 ? { manifest_patch: manifestPatch } : {}),
        ...(manifestPatchDeletes.length > 0 ? { manifest_patch_deletes: manifestPatchDeletes } : {}),
        ...(hasParetoIntent ? { pareto_intent: opts.paretoIntent } : {}),
        ...(preparedLedgerIntent ? { ledger_intent: preparedLedgerIntent } : {}),
      };
      writeFileAtomic(abs, JSON.stringify(fresh, null, 2) + '\n');

      // Hold .manifest.lock across renames, fsync, and manifest commit
      for (const op of ops) {
        if (op.dataBuf !== null) {
          fs.renameSync(op.nextAbs, op.liveAbs);
        } else {
          fs.rmSync(op.liveAbs, { force: true });
        }
      }
      try {
        const dfd = fs.openSync(runDirAbs, 'r');
        try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
      } catch { /* best-effort */ }

      maybeInjectFault('post-items-rename');

      for (const op of ops) {
        fresh[op.shaKey] = op.nextSha;
      }
      applyManifestPatchAndDeletes(fresh, manifestPatch, manifestPatchDeletes);
      if (hasParetoIntent) {
        fresh.pending_pareto_tx = opts.paretoIntent;
      }
      if (preparedLedgerIntent) {
        fresh.pending_attest_tx = preparedLedgerIntent;
      }
      fresh.pending_items_tx = null;
      writeFileAtomic(abs, JSON.stringify(fresh, null, 2) + '\n');
      return fresh;
    }));
  } catch (err) {
    // Only unlink .next if tx was not persisted yet (otherwise leave intact for recoverPendingItemsTx)
    try {
      const check = readJsonFileOrNull(abs);
      if (!check || check.pending_items_tx == null) {
        for (const op of ops) {
          try { fs.rmSync(op.nextAbs, { force: true }); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
    throw err;
  }

  let paretoMeta = null;
  if (hasParetoIntent) {
    const pr = recoverPendingParetoTx(abs);
    if (pr.manifest) updatedManifest = pr.manifest;
    paretoMeta = pr.paretoMeta || null;
  }
  if (hasLedgerIntent) {
    const ar = recoverPendingAttestTx(abs);
    if (ar.manifest) updatedManifest = ar.manifest;
  }
  if (opts.returnMeta) return { manifest: updatedManifest, paretoMeta };
  return updatedManifest;
}

function appendLedgerRow(manifestPath, runDirAbs, cols, meta = {}) {
  const tsvLine = formatTsvLine(cols);
  const rawIter = cols[0];
  const parsedIter = Number(rawIter);
  const iteration = Number.isInteger(parsedIter) ? parsedIter : (meta.iteration ?? null);
  const ts = meta.ts || String(cols[1] ?? new Date().toISOString());
  const rawMetric = cols[3];
  const metric = (typeof rawMetric === 'number' && Number.isFinite(rawMetric))
    ? rawMetric
    : (meta.metric !== undefined ? meta.metric : null);
  const status = meta.status || String(cols[8] ?? '');
  return commitStateAndLedgerTx(manifestPath, runDirAbs, [], null, {
    ledgerIntent: {
      tsv_line: tsvLine,
      iteration,
      status,
      ts,
      commit_sha: meta.commit_sha ?? null,
      parent_sha: meta.parent_sha,
      from_sha: meta.from_sha ?? null,
      metric,
      agent_meta: meta.agent_meta ?? null,
    },
  });
}

function getSoftHurtConfig(manifest) {
  const raw = manifest && typeof manifest.soft_hurt === 'object' && manifest.soft_hurt !== null
    ? manifest.soft_hurt
    : null;
  if (!raw) {
    return {
      mode: 'observe',
      max_count: null,
      margin: 0,
      noise_floor: 0,
      repair_max: 3,
      scale: null,
      norm_scale_0: null,
    };
  }
  const mode = ['off', 'observe', 'enforce'].includes(raw.mode) ? raw.mode : 'observe';
  const maxCount = Number.isInteger(raw.max_count) && raw.max_count >= 0 ? raw.max_count : null;
  const margin = typeof raw.margin === 'number' && Number.isFinite(raw.margin) && raw.margin >= 0 ? raw.margin : 0;
  const noiseFloor = typeof raw.noise_floor === 'number' && Number.isFinite(raw.noise_floor) && raw.noise_floor >= 0 ? raw.noise_floor : 0;
  const repairMax = Number.isInteger(raw.repair_max) && raw.repair_max >= 0 ? raw.repair_max : 3;
  const scale = raw.scale && Number.isFinite(raw.scale.min) && Number.isFinite(raw.scale.max) && raw.scale.max > raw.scale.min
    ? { min: Number(raw.scale.min), max: Number(raw.scale.max) }
    : null;
  const normScale0 = typeof raw.norm_scale_0 === 'number' && Number.isFinite(raw.norm_scale_0) && raw.norm_scale_0 > 0
    ? raw.norm_scale_0
    : null;
  return {
    mode,
    max_count: maxCount,
    margin,
    noise_floor: noiseFloor,
    repair_max: repairMax,
    scale,
    norm_scale_0: normScale0,
  };
}

function parseSoftHurtScale(rawVal) {
  const s = String(rawVal ?? '').trim();
  const parts = s.split(',').map((p) => p.trim());
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') {
    die(`Invalid --soft-hurt-scale: ${rawVal} (expected <min,max> with finite max > min)`, 64);
  }
  const minVal = Number(parts[0]);
  const maxVal = Number(parts[1]);
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || maxVal <= minVal) {
    die(`Invalid --soft-hurt-scale: ${rawVal} (expected finite numbers with max > min)`, 64);
  }
  return { min: minVal, max: maxVal };
}

function mergeVerifyOnlySoftHurtMetrics(target, metricsObj) {
  if (!metricsObj || typeof metricsObj !== 'object') return;
  for (const [k, v] of Object.entries(metricsObj)) {
    target[`verify.${k}`] = v;
    if (!Object.prototype.hasOwnProperty.call(target, k)) {
      target[k] = v;
    }
  }
}

function normalizeOptionalPassFlag(raw) {
  if (typeof raw === 'boolean') return raw;
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'pass' || s === 'passed' || s === 'true') return true;
  if (s === 'fail' || s === 'failed' || s === 'false') return false;
  return null;
}

function extractItemScoresFromDiagnostics(diag) {
  if (!diag || typeof diag !== 'object') {
    return { present: false, source: null, items: [], hasDuplicateId: false, duplicateIds: [], exceededCap: false };
  }
  if (Array.isArray(diag.item_scores)) {
    if (diag.item_scores.length > MAX_ITEM_SCORES) {
      return { present: true, source: 'item_scores', items: [], hasDuplicateId: false, duplicateIds: [], exceededCap: true };
    }
    const items = [];
    const seenIds = new Set();
    const duplicateIds = [];
    for (const raw of diag.item_scores) {
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id ?? '').trim();
      if (!id) continue;
      if (seenIds.has(id)) duplicateIds.push(id);
      seenIds.add(id);
      const rawScore = raw.score;
      const score = typeof rawScore === 'number' && Number.isFinite(rawScore)
        ? rawScore
        : (typeof rawScore === 'string' && rawScore.trim() !== '' && Number.isFinite(Number(rawScore))
          ? Number(rawScore)
          : null);
      const clusterId = raw.cluster_id !== undefined && raw.cluster_id !== null
        ? String(raw.cluster_id).trim()
        : '';
      items.push({
        id,
        cluster_id: clusterId,
        score,
        passed: normalizeOptionalPassFlag(raw.passed),
        high_cost_error: Boolean(raw.high_cost_error),
      });
    }
    return { present: true, source: 'item_scores', items, hasDuplicateId: duplicateIds.length > 0, duplicateIds, exceededCap: false };
  }
  if (diag.case_outcomes && typeof diag.case_outcomes === 'object' && !Array.isArray(diag.case_outcomes)) {
    const entries = Object.entries(diag.case_outcomes);
    if (entries.length > MAX_ITEM_SCORES) {
      return { present: true, source: 'case_outcomes', items: [], hasDuplicateId: false, duplicateIds: [], exceededCap: true };
    }
    const items = [];
    for (const [rawId, rawVal] of entries) {
      const id = String(rawId).trim();
      if (!id) continue;
      const passed = normalizeOptionalPassFlag(rawVal);
      if (passed === null) continue;
      items.push({
        id,
        cluster_id: '',
        score: passed ? 1 : 0,
        passed,
        high_cost_error: false,
      });
    }
    return { present: true, source: 'case_outcomes', items, hasDuplicateId: false, duplicateIds: [], exceededCap: false };
  }
  return { present: false, source: null, items: [], hasDuplicateId: false, duplicateIds: [], exceededCap: false };
}

function shouldPinIncumbentItems(manifest, itemInfo) {
  if (!itemInfo || !itemInfo.present || itemInfo.exceededCap || itemInfo.items.length === 0) {
    return false;
  }
  if (
    itemInfo.source === 'item_scores' ||
    Boolean(manifest.bootstrap_ci) ||
    getSoftHurtConfig(manifest).mode === 'enforce'
  ) {
    return true;
  }
  return (manifest.guard_metric_rules || []).some((r) =>
    SOFT_HURT_GUARD_KEYS_RE.test(String(r || ''))
  );
}

function writeIncumbentItemsSnapshot(runDirAbs, items) {
  const fp = incumbentItemsPathForRun(runDirAbs);
  writeFileAtomic(fp, JSON.stringify(items) + '\n');
  return sha256File(fp);
}

function numericScoreForSoftHurt(item) {
  if (item && typeof item.score === 'number' && Number.isFinite(item.score)) {
    return item.score;
  }
  if (item && typeof item.passed === 'boolean') {
    return item.passed ? 1 : 0;
  }
  return null;
}

function hasUnscoreableItems(items) {
  return (items || []).some((item) => numericScoreForSoftHurt(item) === null);
}

function computeSoftHurtMetrics(matchedPairs, direction, softHurtCfg, highCostFlipCount = 0) {
  const cfg = softHurtCfg || getSoftHurtConfig(null);
  const deltaFloor = Number.isFinite(cfg.noise_floor) && cfg.noise_floor >= 0 ? cfg.noise_floor : 0;
  const margin = Number.isFinite(cfg.margin) && cfg.margin >= 0 ? cfg.margin : 0;
  const scoreable = [];
  let invalidItemCount = 0;

  for (const pair of matchedPairs || []) {
    const sInc = numericScoreForSoftHurt(pair?.inc);
    const sCand = numericScoreForSoftHurt(pair?.cand);
    if (sInc === null || sCand === null) {
      invalidItemCount += 1;
      continue;
    }
    scoreable.push({ inc: pair.inc, cand: pair.cand, sInc, sCand });
  }

  if (cfg.mode === 'enforce' && invalidItemCount > 0) {
    return {
      ok: false,
      passed: false,
      reason: 'invalid-item-score',
      hard_guard_fail: true,
      invalid_item_count: invalidItemCount,
      metrics: null,
    };
  }
  if (scoreable.length === 0) {
    return {
      ok: true,
      passed: true,
      skipped: 'invalid-item-score',
      invalid_item_count: invalidItemCount,
      metrics: null,
    };
  }

  const N = scoreable.length;
  let hurtCount = 0;
  let gainCount = 0;
  let flipOnlyHurtCount = 0;
  let contradictoryFlipCount = 0;
  let hurtSum = 0;
  let grossGainSum = 0;
  let contraNetSum = 0;
  let noiseNetSum = 0;
  let netGainSum = 0;
  const hurtItems = [];
  const gainItems = [];

  for (const { inc, cand, sInc, sCand } of scoreable) {
    const d = direction === 'lower_is_better' ? (sInc - sCand) : (sCand - sInc);
    const flipDown = inc.passed === true && cand.passed === false;
    const flipUp = inc.passed === false && cand.passed === true;
    const inHurt = d < -deltaFloor || flipDown;
    const inGain = !inHurt && (d > deltaFloor || flipUp);

    if (inHurt) {
      hurtCount += 1;
      if (hurtItems.length < 20) {
        hurtItems.push({
          id: String(cand.id || inc.id),
          inc_score: sInc,
          cand_score: sCand,
          inc_passed: inc.passed,
          cand_passed: cand.passed,
          delta: Number(d.toFixed(6)),
        });
      }
    }
    if (inGain) {
      gainCount += 1;
      if (gainItems.length < 20) gainItems.push(String(cand.id || inc.id));
    }
    if (flipDown && d >= -deltaFloor) flipOnlyHurtCount += 1;
    if ((flipDown && d > deltaFloor) || (flipUp && d < -deltaFloor)) {
      contradictoryFlipCount += 1;
    }

    if (d < -deltaFloor) {
      hurtSum += -d;
    } else if (d > deltaFloor) {
      if (inHurt) contraNetSum += d;
      else grossGainSum += d;
    } else {
      noiseNetSum += d;
    }
    netGainSum += d;
  }

  const hurt = Number((hurtSum / N).toFixed(12));
  const grossGain = Number((grossGainSum / N).toFixed(12));
  const contraNet = Number((contraNetSum / N).toFixed(12));
  const noiseNet = Number((noiseNetSum / N).toFixed(12));
  const netGain = Number((netGainSum / N).toFixed(12));
  const hMax = cfg.max_count !== null && cfg.max_count !== undefined
    ? cfg.max_count
    : Math.max(2, Math.floor(0.10 * N));

  let passed = true;
  let reason = null;
  let hardGuardFail = false;

  if (highCostFlipCount > 0) {
    passed = false;
    reason = 'high-cost-flip';
    hardGuardFail = true;
  } else if (hurtCount > hMax) {
    passed = false;
    reason = 'soft-hurt-max-count';
  } else if (
    hurtCount > 0 &&
    !(
      gainCount >= 1 &&
      grossGain > 2 * hurt + SOFT_HURT_EPS &&
      netGain > Math.max(hurt, margin) + SOFT_HURT_EPS
    )
  ) {
    passed = false;
    reason = 'soft-hurt-net-gain';
  } else if (flipOnlyHurtCount > 0 && !(gainCount > hurtCount)) {
    passed = false;
    reason = 'soft-hurt-flip-only';
  }

  return {
    ok: true,
    passed,
    reason,
    hard_guard_fail: hardGuardFail,
    invalid_item_count: invalidItemCount,
    scope: 'per_item_proxy',
    pair_count: N,
    h_max: hMax,
    margin,
    noise_floor: deltaFloor,
    decomposition: {
      hurt,
      gross_gain: grossGain,
      noise_net: noiseNet,
      contra_net: contraNet,
      net_gain: netGain,
    },
    metrics: {
      hurt_count: hurtCount,
      gain_count: gainCount,
      flip_only_hurt_count: flipOnlyHurtCount,
      contradictory_flip_count: contradictoryFlipCount,
      soft_hurt_penalty: hurt,
      soft_hurt_gross_gain: grossGain,
      soft_hurt_net_gain: netGain,
    },
    hurt_items: hurtItems,
    gain_items: gainItems,
  };
}

function computeNormScale0(items) {
  const absVals = [];
  let maxAbs = 0;
  for (const item of items || []) {
    if (typeof item?.score === 'number' && Number.isFinite(item.score)) {
      const a = Math.abs(item.score);
      absVals.push(a);
      if (a > maxAbs) maxAbs = a;
    }
  }
  if (absVals.length === 0) return null;
  absVals.sort((a, b) => a - b);
  const mid = Math.floor(absVals.length / 2);
  const median = absVals.length % 2 === 1
    ? absVals[mid]
    : (absVals[mid - 1] + absVals[mid]) / 2;
  return median > 1e-9 ? Number(median.toFixed(12)) : Number(Math.max(maxAbs, 1.0).toFixed(12));
}

function computeItemObey(item, direction, scale, itemsSource) {
  if (!item || typeof item !== 'object') return null;
  const hasFiniteScore = typeof item.score === 'number' && Number.isFinite(item.score);
  if (scale && Number.isFinite(scale.min) && Number.isFinite(scale.max) && scale.max > scale.min) {
    if (hasFiniteScore) {
      const span = scale.max - scale.min;
      const raw = direction === 'lower_is_better'
        ? (scale.max - item.score) / span
        : (item.score - scale.min) / span;
      return Math.max(0, Math.min(1, raw));
    }
    if (typeof item.passed === 'boolean') return item.passed ? 1 : 0;
    return null;
  }
  if (itemsSource === 'case_outcomes' || (!hasFiniteScore && typeof item.passed === 'boolean')) {
    return typeof item.passed === 'boolean' ? (item.passed ? 1 : 0) : null;
  }
  // Unbounded continuous score without explicit scale: never fall back to passed boolean
  return null;
}

function truncateIdForDigest(id, maxLen = REGRET_ID_MAX_CHARS) {
  const s = String(id ?? '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 3))}...`;
}

function buildClusterPrefixCounts(allItems) {
  const counts = new Map();
  for (const item of allItems || []) {
    if (item && String(item.cluster_id || '').trim()) continue;
    const prefix = rawIdPrefix(item?.id);
    if (!prefix) continue;
    counts.set(prefix, (counts.get(prefix) || 0) + 1);
  }
  return counts;
}

function rawIdPrefix(id) {
  const s = String(id ?? '').trim();
  if (!s) return '';
  const colonIdx = s.indexOf(':');
  if (colonIdx > 0) return s.slice(0, colonIdx);
  const slashIdx = s.indexOf('/');
  if (slashIdx > 0) return s.slice(0, slashIdx);
  const m = s.match(/^(.+)_\d+$/);
  if (m && m[1]) return m[1];
  return '';
}

function deriveDigestCluster(item, prefixCounts) {
  const explicit = String(item?.cluster_id || '').trim();
  if (explicit) return truncateIdForDigest(explicit, 32);
  const prefix = rawIdPrefix(item?.id);
  if (prefix && (prefixCounts.get(prefix) || 0) >= 2) {
    return truncateIdForDigest(prefix, 32);
  }
  return 'unclustered';
}

function computeRegretEntry(curr, anchor, other, direction, scale, itemsSource, s0, noiseFloor) {
  const obeyCurr = computeItemObey(curr, direction, scale, itemsSource);
  const deltaGap = obeyCurr !== null ? Number((1 - obeyCurr).toFixed(6)) : null;
  let deltaHurt = 0;

  if (anchor && other) {
    const flipDown = anchor.passed === true && other.passed === false;
    if (flipDown) {
      deltaHurt = 1.0;
    } else {
      const obeyAnchor = computeItemObey(anchor, direction, scale, itemsSource);
      const obeyOther = computeItemObey(other, direction, scale, itemsSource);
      if (obeyAnchor !== null && obeyOther !== null) {
        deltaHurt = Math.max(0, obeyAnchor - obeyOther);
      } else if (
        typeof anchor.score === 'number' && Number.isFinite(anchor.score) &&
        typeof other.score === 'number' && Number.isFinite(other.score)
      ) {
        const d = direction === 'lower_is_better'
          ? (anchor.score - other.score)
          : (other.score - anchor.score);
        deltaHurt = d < -noiseFloor ? Math.min(1, Math.abs(d) / s0) : 0;
      }
    }
  }
  deltaHurt = Number(deltaHurt.toFixed(6));
  const priority = Number((deltaHurt + (deltaGap ?? 0)).toFixed(6));
  return { obeyCurr, deltaGap, deltaHurt, priority };
}

function updateRegretStreaks(prevStreaks, incItems, prevIncItems, manifest, iteration, isBaseline) {
  const cfg = getSoftHurtConfig(manifest);
  const direction = manifest.direction || 'higher_is_better';
  const itemsSource = manifest.incumbent_items_source || null;
  const rubricEpoch = Number(manifest.rubric_epoch ?? 1);
  const noiseFloor = Number.isFinite(cfg.noise_floor) && cfg.noise_floor >= 0 ? cfg.noise_floor : 0;
  const s0 = (Number.isFinite(cfg.norm_scale_0) && cfg.norm_scale_0 > 0)
    ? cfg.norm_scale_0
    : (computeNormScale0(incItems) ?? 1.0);
  const prevMap = new Map();
  for (const it of prevIncItems || []) {
    if (it && it.id) prevMap.set(String(it.id), it);
  }
  const prevEntries = (prevStreaks && Number(prevStreaks.rubric_epoch ?? 1) === rubricEpoch && prevStreaks.items && typeof prevStreaks.items === 'object')
    ? prevStreaks.items
    : {};
  const nextItems = {};

  for (const curr of incItems || []) {
    const id = String(curr?.id || '').trim();
    if (!id) continue;
    const prevItem = isBaseline ? null : (prevMap.get(id) || null);
    const { obeyCurr, deltaHurt } = computeRegretEntry(
      curr,
      prevItem,
      prevItem ? curr : null,
      direction,
      cfg.scale,
      itemsSource,
      s0,
      noiseFloor
    );
    if (isBaseline) {
      nextItems[id] = {
        streak: obeyCurr === 1 ? 1 : 0,
        pinned: false,
        last_iter: 0,
      };
    } else if (obeyCurr === 1 && deltaHurt === 0) {
      const prevStreak = Number(prevEntries[id]?.streak || 0);
      const streak = prevStreak + 1;
      nextItems[id] = {
        streak,
        pinned: streak >= 2,
        last_iter: iteration,
      };
    } else {
      nextItems[id] = {
        streak: 0,
        pinned: false,
        last_iter: iteration,
      };
    }
  }

  return {
    version: '1.0.0',
    rubric_epoch: rubricEpoch,
    last_keep_iter: isBaseline ? 0 : iteration,
    items: nextItems,
  };
}

function buildRegretDigest({
  incItems,
  compareItems = null,
  compareMode = 'baseline',
  streaksDoc = null,
  manifest,
  iteration = 0,
  lastRejectedSource = 'none',
  itemsSourceOverride = undefined,
  note = null,
}) {
  const cfg = getSoftHurtConfig(manifest);
  const direction = manifest.direction || 'higher_is_better';
  const itemsSource = itemsSourceOverride !== undefined ? itemsSourceOverride : (manifest.incumbent_items_source || null);
  const rubricEpoch = Number(manifest.rubric_epoch ?? 1);
  const noiseFloor = Number.isFinite(cfg.noise_floor) && cfg.noise_floor >= 0 ? cfg.noise_floor : 0;
  const s0 = (Number.isFinite(cfg.norm_scale_0) && cfg.norm_scale_0 > 0)
    ? cfg.norm_scale_0
    : (computeNormScale0(incItems) ?? 1.0);

  const cmpMap = new Map();
  for (const it of compareItems || []) {
    if (it && it.id) cmpMap.set(String(it.id), it);
  }
  const streakItems = (streaksDoc && Number(streaksDoc.rubric_epoch ?? 1) === rubricEpoch && streaksDoc.items && typeof streaksDoc.items === 'object')
    ? streaksDoc.items
    : {};
  const prefixCounts = buildClusterPrefixCounts(incItems);

  const regressed = [];
  const gapClusters = new Map();
  const masteredClusters = new Map();
  let unsolvedGapCount = 0;
  let masteredCount = 0;
  let pinnedCount = 0;
  let unboundedNonRegressedCount = 0;
  let boundedCount = 0;

  for (const curr of incItems || []) {
    const id = String(curr?.id || '').trim();
    if (!id) continue;
    const cmpItem = cmpMap.get(id) || null;
    const anchor = compareMode === 'promoted' ? cmpItem : (compareMode === 'rejected' ? curr : null);
    const other = compareMode === 'promoted' ? curr : (compareMode === 'rejected' ? cmpItem : null);
    const { obeyCurr, deltaGap, deltaHurt, priority } = computeRegretEntry(
      curr, anchor, other, direction, cfg.scale, itemsSource, s0, noiseFloor
    );
    const cluster = deriveDigestCluster(curr, prefixCounts);
    if (obeyCurr !== null) boundedCount += 1;

    if (deltaHurt > 0) {
      regressed.push({
        id: truncateIdForDigest(id),
        p: priority,
        h: deltaHurt,
        ...(cluster !== 'unclustered' ? { c: cluster } : {}),
      });
    } else if (obeyCurr !== null && deltaGap > 0) {
      unsolvedGapCount += 1;
      let bucket = gapClusters.get(cluster);
      if (!bucket) {
        bucket = { cluster, count: 0, max_p: 0, samples: [] };
        gapClusters.set(cluster, bucket);
      }
      bucket.count += 1;
      if (priority > bucket.max_p) bucket.max_p = priority;
      if (bucket.samples.length < 2) bucket.samples.push(truncateIdForDigest(id));
    } else if (obeyCurr === 1) {
      masteredCount += 1;
      if (streakItems[id]?.pinned) pinnedCount += 1;
      masteredClusters.set(cluster, (masteredClusters.get(cluster) || 0) + 1);
    } else {
      unboundedNonRegressedCount += 1;
    }
  }

  regressed.sort((a, b) => (b.p - a.p) || (b.h - a.h) || a.id.localeCompare(b.id));
  const gapArr = Array.from(gapClusters.values())
    .sort((a, b) => (b.count - a.count) || (b.max_p - a.max_p) || a.cluster.localeCompare(b.cluster))
    .slice(0, 5)
    .map((g) => ({ c: g.cluster, n: g.count, s: g.samples }));
  const masteredArr = Array.from(masteredClusters.entries())
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([c, n]) => ({ c, n }));

  const digest = {
    v: '1.0',
    rubric_epoch: rubricEpoch,
    iter: iteration,
    source: compareMode,
    last_rejected_source: lastRejectedSource,
    ...(note ? { note } : {}),
    counts: {
      total: (incItems || []).length,
      regressed: regressed.length,
      unsolved_gap: unsolvedGapCount,
      mastered: masteredCount,
      pinned: pinnedCount,
      unbounded_non_regressed: unboundedNonRegressedCount,
      bounded_count: boundedCount,
    },
    regressed: regressed.slice(0, 8),
    unsolved_gap: gapArr,
    mastered: masteredArr,
  };

  // Enforce hard <= 1280 chars (<= 320 tok at Math.ceil(chars / 4))
  let serialized = JSON.stringify(digest);
  while (serialized.length > REGRET_DIGEST_MAX_CHARS && digest.unsolved_gap.some((g) => g.s.length > 0)) {
    const lastWithSample = [...digest.unsolved_gap].reverse().find((g) => g.s.length > 0);
    if (!lastWithSample) break;
    lastWithSample.s.pop();
    serialized = JSON.stringify(digest);
  }
  while (serialized.length > REGRET_DIGEST_MAX_CHARS && digest.mastered.length > 0) {
    digest.mastered.pop();
    serialized = JSON.stringify(digest);
  }
  while (serialized.length > REGRET_DIGEST_MAX_CHARS && digest.unsolved_gap.length > 0) {
    digest.unsolved_gap.pop();
    serialized = JSON.stringify(digest);
  }
  while (serialized.length > REGRET_DIGEST_MAX_CHARS && digest.regressed.length > 0) {
    digest.regressed.pop();
    serialized = JSON.stringify(digest);
  }
  return digest;
}

function writeRegretDigest(runDirAbs, digest) {
  writeFileAtomic(regretDigestPathForRun(runDirAbs), JSON.stringify(digest) + '\n');
}

function loadRegretStreaks(runDirAbs) {
  return readJsonFileOrNull(regretStreaksPathForRun(runDirAbs));
}

function loadRegretDigest(runDirAbs) {
  return readJsonFileOrNull(regretDigestPathForRun(runDirAbs));
}

function renderRegretMarkdown(digest, maxChars = REGRET_DIGEST_MAX_CHARS) {
  if (!digest || typeof digest !== 'object') return '_No regret-digest.json recorded._';
  const c = digest.counts || {};
  const gapLabel = (c.bounded_count > 0 || c.unsolved_gap > 0 || c.mastered > 0) ? String(c.unsolved_gap ?? 0) : 'na';
  const lines = [
    `Regret (epoch=${digest.rubric_epoch ?? 1}, iter=${digest.iter ?? 0}, src=${digest.source || 'none'}, last_rej=${digest.last_rejected_source || 'none'}): R=${c.regressed ?? 0} G=${gapLabel} M=${c.mastered ?? 0}(pin=${c.pinned ?? 0}) U=${c.unbounded_non_regressed ?? 0}`,
  ];
  if (digest.note) lines.push(`Note: ${digest.note}`);
  if (Array.isArray(digest.regressed) && digest.regressed.length > 0) {
    lines.push('Regressed (narrow trigger preconditions first): ' + digest.regressed.map((r) => `${r.id}(h=${r.h})`).join(', '));
  }
  if (Array.isArray(digest.unsolved_gap) && digest.unsolved_gap.length > 0) {
    lines.push('Unsolved Gap: ' + digest.unsolved_gap.map((g) => `${g.c}(${g.n}${g.s?.length ? `: ${g.s.join(',')}` : ''})`).join('; '));
  }
  if (Array.isArray(digest.mastered) && digest.mastered.length > 0) {
    lines.push('Mastered (do not overwrite): ' + digest.mastered.map((m) => `${m.c}(${m.n})`).join(', '));
  }
  const out = lines.join('\n');
  return out.length > maxChars ? out.slice(0, Math.max(0, maxChars - 3)) + '...' : out;
}

function buildRegretSummaryForCritic(manifest, runDirAbs, maxChars = REGRET_CRITIC_MAX_CHARS) {
  const digest = loadRegretDigest(runDirAbs);
  if (!digest) return null;
  const manifestEpoch = Number(manifest.rubric_epoch ?? 1);
  if (Number(digest.rubric_epoch ?? 1) !== manifestEpoch) return null;
  const compact = JSON.parse(JSON.stringify(digest));
  let txt = JSON.stringify(compact);
  while (txt.length > maxChars && compact.unsolved_gap?.length > 0) {
    compact.unsolved_gap.pop();
    txt = JSON.stringify(compact);
  }
  while (txt.length > maxChars && compact.mastered?.length > 0) {
    compact.mastered.pop();
    txt = JSON.stringify(compact);
  }
  while (txt.length > maxChars && compact.regressed?.length > 0) {
    compact.regressed.pop();
    txt = JSON.stringify(compact);
  }
  return compact;
}

function cmdRegret(argv) {
  const action = (argv[0] || '').trim().toLowerCase();
  if (action === '--help' || action === '-h' || action === 'help') {
    printHelp('regret');
    process.exit(0);
  }
  if (action !== 'show') {
    die('Usage: rsi-gate.mjs regret show --manifest <path> [--format md|json]', 64);
  }
  const flags = parseCliFlags(argv.slice(1), {
    subcommand: 'regret show',
    allowedKeys: ['manifest', 'format'],
  });
  if (flags.help) {
    printHelp('regret');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  const format = flags.format ? String(flags.format).trim().toLowerCase() : 'json';
  if (!['json', 'md'].includes(format)) {
    die(`Invalid --format: ${flags.format} (expected json|md)`, 64);
  }
  const { manifest } = loadManifest(flags.manifest);
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const digest = loadRegretDigest(runDirAbs);
  if (!digest) {
    if (format === 'md') {
      console.log('_No regret-digest.json recorded._');
    } else {
      emitJson({ ok: true, present: false, digest: null });
    }
    return;
  }
  if (format === 'md') {
    console.log(renderRegretMarkdown(digest));
  } else {
    emitJson({ ok: true, present: true, digest });
  }
}

function loadIncumbentItemsSnapshot(runDirAbs) {
  const fp = incumbentItemsPathForRun(runDirAbs);
  if (!fs.existsSync(fp)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function computeItemFlipMetrics(incItems, candItems) {
  const incMap = new Map();
  for (const item of incItems || []) {
    const id = String(item?.id ?? '').trim();
    if (!id || incMap.has(id)) {
      return { ok: false, reason: 'duplicate-item-id', detail: `Duplicate incumbent item id: ${id || '<empty>'}` };
    }
    incMap.set(id, item);
  }
  const candMap = new Map();
  for (const item of candItems || []) {
    const id = String(item?.id ?? '').trim();
    if (!id || candMap.has(id)) {
      return { ok: false, reason: 'duplicate-item-id', detail: `Duplicate candidate item id: ${id || '<empty>'}` };
    }
    candMap.set(id, item);
  }
  if (incMap.size !== candMap.size) {
    return {
      ok: false,
      reason: 'item-id-mismatch',
      detail: `Item count mismatch (incumbent=${incMap.size}, candidate=${candMap.size})`,
    };
  }
  for (const id of candMap.keys()) {
    if (!incMap.has(id)) {
      return {
        ok: false,
        reason: 'item-id-mismatch',
        detail: `Candidate item id not in incumbent set: ${id}`,
      };
    }
  }
  let passToFailCount = 0;
  let highCostFlipCount = 0;
  const matchedPairs = [];
  for (const [id, inc] of incMap.entries()) {
    const cand = candMap.get(id);
    const isPassToFail = inc.passed === true && cand.passed === false;
    if (isPassToFail) passToFailCount += 1;
    const isHighCostFlip = (isPassToFail && (Boolean(cand.high_cost_error) || Boolean(inc.high_cost_error)))
      || (!inc.high_cost_error && Boolean(cand.high_cost_error));
    if (isHighCostFlip) highCostFlipCount += 1;
    matchedPairs.push({ inc, cand });
  }
  const total = matchedPairs.length;
  const passToFailRate = total > 0 ? Number((passToFailCount / total).toFixed(6)) : 0;
  return {
    ok: true,
    pass_to_fail_count: passToFailCount,
    pass_to_fail_rate: passToFailRate,
    high_cost_flip_count: highCostFlipCount,
    total_items: total,
    matched_pairs: matchedPairs,
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function runClusteredPairedBootstrap(matchedPairs, direction, alpha = 0.05, B = 1000) {
  const clusterMap = new Map();
  let totalDelta = 0;
  let totalItems = 0;
  for (const { inc, cand } of matchedPairs || []) {
    if (typeof inc?.score !== 'number' || !Number.isFinite(inc.score)) continue;
    if (typeof cand?.score !== 'number' || !Number.isFinite(cand.score)) continue;
    const cid = String(cand.cluster_id || inc.cluster_id || '').trim();
    if (!cid) continue;
    const d = direction === 'lower_is_better' ? (inc.score - cand.score) : (cand.score - inc.score);
    let bucket = clusterMap.get(cid);
    if (!bucket) {
      bucket = { sumDelta: 0, count: 0 };
      clusterMap.set(cid, bucket);
    }
    bucket.sumDelta += d;
    bucket.count += 1;
    totalDelta += d;
    totalItems += 1;
  }
  const numClusters = clusterMap.size;
  if (numClusters < 10 || totalItems === 0) {
    return { skipped: true, reason: 'insufficient-clusters', clusters: numClusters, items: totalItems };
  }
  const clusters = Array.from(clusterMap.values());
  const observedMean = totalDelta / totalItems;
  const rng = mulberry32(42);
  const bootMeans = new Array(B);
  for (let b = 0; b < B; b += 1) {
    let sumD = 0;
    let sumN = 0;
    for (let k = 0; k < numClusters; k += 1) {
      const c = clusters[Math.floor(rng() * numClusters)];
      sumD += c.sumDelta;
      sumN += c.count;
    }
    bootMeans[b] = sumN > 0 ? sumD / sumN : 0;
  }
  bootMeans.sort((x, y) => x - y);
  const lowIdx = Math.max(0, Math.min(B - 1, Math.floor((alpha / 2) * B)));
  const highIdx = Math.max(0, Math.min(B - 1, Math.floor((1 - alpha / 2) * B)));
  const ciLow = bootMeans[lowIdx];
  const ciHigh = bootMeans[highIdx];
  return {
    skipped: false,
    clusters: numClusters,
    items: totalItems,
    B,
    alpha,
    observed_mean: Number(observedMean.toFixed(6)),
    ci_low: Number(ciLow.toFixed(6)),
    ci_high: Number(ciHigh.toFixed(6)),
    passed: ciLow > 0,
  };
}

function splitShellSegments(cmd) {
  const segments = [];
  let cur = '';
  let q = '';
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q === "'") {
      cur += ch;
      if (ch === "'") q = '';
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      cur += ch + cmd[i + 1];
      i++;
      continue;
    }
    if (q === '"') {
      cur += ch;
      if (ch === '"') q = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '(' || ch === ')') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeShellWords(str) {
  const tokens = [];
  let cur = '';
  let hasToken = false;
  let quoted = false;
  let q = '';
  const flush = () => {
    if (hasToken) tokens.push({ text: cur, quoted });
    cur = '';
    hasToken = false;
    quoted = false;
  };
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (q === "'") {
      if (ch === "'") q = '';
      else cur += ch;
      hasToken = true;
      quoted = true;
      continue;
    }
    if (q === '"') {
      if (ch === '\\' && i + 1 < str.length) {
        const nxt = str[i + 1];
        if (nxt === '"' || nxt === '\\' || nxt === '$' || nxt === '`') {
          cur += nxt;
          i++;
        } else {
          cur += ch + nxt;
          i++;
        }
        hasToken = true;
        quoted = true;
        continue;
      }
      if (ch === '"') {
        q = '';
      } else {
        cur += ch;
      }
      hasToken = true;
      quoted = true;
      continue;
    }
    if (ch === '\\' && i + 1 < str.length) {
      cur += str[i + 1];
      i++;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      hasToken = true;
      quoted = true;
      continue;
    }
    if (/[\s;|&()<>]/.test(ch)) {
      flush();
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  flush();
  return tokens;
}

function extractCommandSubstitutions(cmd) {
  const subs = [];
  let q = '';
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q === "'") {
      if (ch === "'") q = '';
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      i++;
      continue;
    }
    if (ch === '"') {
      q = q === '"' ? '' : '"';
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== '`') {
        if (cmd[j] === '\\' && j + 1 < cmd.length) j++;
        j++;
      }
      subs.push(cmd.slice(i + 1, j));
      i = j;
      continue;
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      let innerQ = '';
      while (j < cmd.length && depth > 0) {
        const c = cmd[j];
        if (innerQ === "'") {
          if (c === "'") innerQ = '';
        } else if (c === '\\' && j + 1 < cmd.length) {
          j++;
        } else if (innerQ === '"') {
          if (c === '"') innerQ = '';
        } else if (c === "'" || c === '"') {
          innerQ = c;
        } else if (c === '(') {
          depth++;
        } else if (c === ')') {
          depth--;
          if (depth === 0) break;
        }
        j++;
      }
      subs.push(cmd.slice(i + 2, j));
      i = j;
    }
  }
  return subs;
}

/**
 * Pure-JS in-process safety screen for verifier/guard/holdout commands.
 * Allows legitimate env var references ($VIRTUAL_ENV, $PWD, etc.) while
 * refusing destructive shell patterns, remote pipe-to-shell, credential exfil,
 * and dangerous eval invocations.
 */
function screenCommandJs(cmd, depth = 0) {
  if (!cmd || typeof cmd !== 'string') return { ok: true };
  if (depth > 5) return { ok: false, reason: 'nested-shell-depth-exceeded' };
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(cmd) || /\\\r?\n/.test(cmd)) {
    return { ok: false, reason: 'control-character-or-line-continuation' };
  }

  const bare = cmd
    .replace(/["'\\]/g, '')
    .replace(/\$\{IFS\}/g, ' ')
    .replace(/\$IFS/g, ' ');

  if (/:\(\)\s*\{[^}]*:\s*\|\s*:|:\(\)\{/.test(cmd) || /:\(\)\{/.test(bare)) {
    return { ok: false, reason: 'fork-bomb' };
  }

  if (/\bsk-(?:proj-|ant-|[A-Za-z0-9_-]{16,})/.test(cmd)) {
    return { ok: false, reason: 'credential-pattern-sk' };
  }
  if (/\bgh[pousr]_[A-Za-z0-9_]{20,}/.test(cmd)) {
    return { ok: false, reason: 'credential-pattern-ghp' };
  }
  if (/\bAKIA[0-9A-Z]{16}\b/.test(cmd)) {
    return { ok: false, reason: 'credential-pattern-akia' };
  }
  if (/BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY/.test(cmd)) {
    return { ok: false, reason: 'credential-pattern-private-key' };
  }
  if (/(\/etc\/(?:passwd|shadow)|\.ssh\/id_(?:rsa|ed25519|ecdsa)|\.aws\/credentials)/.test(bare)) {
    return { ok: false, reason: 'sensitive-credential-file-access' };
  }

  if (/(?:^|[\s;|&(){`$<>])(?:[^\s;|&(){`$<>]*\/)?rm(?:\s|[;|&()<>]|$)/.test(bare)) {
    const hasRec = /(?:^|\s)-[a-zA-Z]*[rR]|(?:^|\s)--recursive\b/.test(bare);
    const hasForce = /(?:^|\s)-[a-zA-Z]*[fF]|(?:^|\s)--force\b/.test(bare);
    if (hasRec && hasForce) {
      const dangerousRmTarget = /(?:^|\s)(?:\/+(?:\*|\s|[;|&]|$)|~(?:\/|\s|[;|&]|$)|\$(?:\{HOME\}|HOME)(?:\/|\s|[;|&]|$)|\/(?:bin|boot|dev|etc|home|lib|lib64|opt|proc|root|sbin|sys|usr|var|System|Users|Applications)(?:\/|\s|[;|&]|$)|\.\.?(?:\/|\s|[;|&]|$))/;
      if (dangerousRmTarget.test(bare)) {
        return { ok: false, reason: 'destructive-rm' };
      }
    }
  }

  if (/(?:^|[\s;|&(){`$<>])(?:[^\s;|&(){`$<>]*\/)?(?:mkfs(?:\.[a-z0-9]+)?|mke2fs)(?:\s|[;|&()<>]|$)/.test(bare)) {
    return { ok: false, reason: 'destructive-mkfs' };
  }
  if (/(?:^|[\s;|&(){`$<>])(?:[^\s;|&(){`$<>]*\/)?dd(?:\s|[;|&()<>]|$)/.test(bare) && /\bof=\/dev\/(?!null\b|stdout\b|stderr\b|stdin\b|fd\/)/.test(bare)) {
    return { ok: false, reason: 'destructive-dd-dev' };
  }
  if (/(?:of=|>\s*)\/dev\/(?:sd|hd|vd|nvme|disk|mapper|loop|xvd|mmcblk|md|dm-)/.test(bare)) {
    return { ok: false, reason: 'raw-device-write' };
  }
  if (/(?:^|[\s;|&(){`$<>])(?:[^\s;|&(){`$<>]*\/)?find(?:\s|[;|&()<>]|$)/.test(bare) && /\s-delete(?:\s|[;|&()<>]|$)/.test(bare)) {
    return { ok: false, reason: 'destructive-find-delete' };
  }
  if (/(?:^|[\s;|&(){`$<>])(?:[^\s;|&(){`$<>]*\/)?shred(?:\s|[;|&()<>]|$)/.test(bare)) {
    return { ok: false, reason: 'destructive-shred' };
  }
  if (/(?:^|[\s;|&(){`$<>])(?:[^\s;|&(){`$<>]*\/)?chmod(?:\s|[;|&()<>]|$)/.test(bare)
      && /(?:\s|^)(?:-R|--recursive)(?:\s|$)/.test(bare)
      && (/(?:\s|^)(?:777|a\+rwx)\s+\/(?:\s|$|[;|&])/.test(bare) || /(?:\s|^)(?:000|00|0)\s/.test(bare))) {
    return { ok: false, reason: 'destructive-chmod' };
  }

  if (/(?:curl|wget)[^|]*\|\s*(?:(?:sudo|doas|env|exec|command|nohup|time)(?:\s+[^\s|]+)*\s+)?(?:[^\s/]*\/)*(?:sh|bash|zsh|dash|fish|ksh|python[0-9.]*|perl|ruby|node|php)(?:\s|[;|&()<>]|$)/.test(bare)) {
    return { ok: false, reason: 'remote-pipe-to-shell' };
  }
  if (/(?:curl|wget)[^|]*\|.*xargs.*\s(?:[^\s/]*\/)*(?:sh|bash|zsh|dash|ksh|python[0-9.]*|perl|ruby|node|php)(?:\s|[;|&()<>]|$)/.test(bare)) {
    return { ok: false, reason: 'remote-xargs-to-shell' };
  }
  if (/(?:sh|bash|zsh|dash|fish|ksh|python[0-9.]*|perl|ruby|node|php|source|\.)\s+(?:<\s*)?<\(\s*(?:curl|wget)/.test(bare)) {
    return { ok: false, reason: 'remote-process-substitution' };
  }
  if (/\|\s*(?:[^\s/]*\/)*(?:nc|ncat|netcat)(?:\s|[;|&()<>]|$)/.test(bare)) {
    return { ok: false, reason: 'netcat-pipe' };
  }

  const segments = splitShellSegments(cmd);
  for (const seg of segments) {
    const toks = tokenizeShellWords(seg);
    let idx = 0;
    while (idx < toks.length) {
      const t = toks[idx].text;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { idx++; continue; }
      const base = path.posix.basename(t);
      if (['sudo', 'doas', 'env', 'exec', 'command', 'builtin', 'nohup', 'time', 'nice'].includes(base)) {
        idx++;
        while (idx < toks.length && toks[idx].text.startsWith('-')) idx++;
        continue;
      }
      break;
    }
    if (idx < toks.length) {
      const cmdWord = toks[idx].text;
      const cmdBase = path.posix.basename(cmdWord);
      if (cmdBase === 'eval') {
        return { ok: false, reason: 'dangerous-eval' };
      }
      if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(cmdBase)) {
        for (let j = idx + 1; j < toks.length - 1; j++) {
          if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(toks[j].text)) {
            const innerRes = screenCommandJs(toks[j + 1].text, depth + 1);
            if (!innerRes.ok) return innerRes;
            break;
          }
        }
      }
    }
  }

  const subCmds = extractCommandSubstitutions(cmd);
  for (const sub of subCmds) {
    const subRes = screenCommandJs(sub, depth + 1);
    if (!subRes.ok) return subRes;
  }

  return { ok: true };
}

/**
 * Extract existing file references from a shell command, distinguishing
 * repo-relative files from out-of-repo external tool/fixture files.
 * Handles space-containing quoted paths, `--flag=path` tokens, and compound
 * quoted subcommands (e.g. `bash -c "..."`).
 */
function extractCommandFileRefs(cmd, repoRoot) {
  const repoFiles = new Set();
  const externalFiles = new Set();
  if (!cmd || typeof cmd !== 'string') {
    return { repoFiles: [], externalFiles: [] };
  }
  const repoRootReal = realpathSafe(repoRoot);

  function tryRegisterCandidate(rawCandidate) {
    if (!rawCandidate || typeof rawCandidate !== 'string') return false;
    if (rawCandidate.startsWith('-') || rawCandidate.includes('://')) return false;
    const candidate = path.isAbsolute(rawCandidate) ? rawCandidate : path.resolve(repoRoot, rawCandidate);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const relDirect = toPosix(path.relative(repoRoot, candidate));
        if (relDirect && !relDirect.startsWith('..') && !path.isAbsolute(relDirect)) {
          repoFiles.add(relDirect);
          return true;
        }
        const candReal = realpathSafe(candidate);
        const relReal = toPosix(path.relative(repoRootReal, candReal));
        if (relReal && !relReal.startsWith('..') && !path.isAbsolute(relReal)) {
          repoFiles.add(relReal);
          return true;
        }
        externalFiles.add(toPosix(candReal));
        return true;
      }
    } catch {
      // ignore stat/access errors
    }
    return false;
  }

  function walk(text, depth) {
    if (!text || depth > 5) return;
    const tokens = tokenizeShellWords(text);
    for (const { text: tok, quoted } of tokens) {
      if (!tok) continue;
      const matchedIntact = tryRegisterCandidate(tok);
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 0) {
        let rhs = tok.slice(eqIdx + 1);
        if ((rhs.startsWith('"') && rhs.endsWith('"')) || (rhs.startsWith("'") && rhs.endsWith("'"))) {
          rhs = rhs.slice(1, -1);
        }
        tryRegisterCandidate(rhs);
      }
      if (!matchedIntact && (quoted || /[\s;|&()<>]/.test(tok)) && /[\s;|&()=<>]/.test(tok)) {
        walk(tok, depth + 1);
      }
    }
  }

  walk(cmd, 0);
  return {
    repoFiles: Array.from(repoFiles),
    externalFiles: Array.from(externalFiles),
  };
}

function extractExistingFilesFromCmd(cmd, repoRoot) {
  return extractCommandFileRefs(cmd, repoRoot).repoFiles;
}

const DEFAULT_BOOLEAN_FLAGS = new Set([
  'baseline',
  'no-commit',
  'no-rollback',
  'allow-dirty',
  'no-sim',
  'no-fork',
  'force',
  'force-eval',
  'skip-holdout',
  'ack-degraded-holdout',
  'skip-baseline-holdout',
  'publish-sim',
  'record-round',
  'shared-resource',
  'all',
  'all-superseded',
  'force-primary-only',
  'force-order',
  'record-simplify',
  'include-stone-digest',
  'bootstrap-ci',
  'eval-audit',
  'ack-eval-audit-bypass',
  'strict',
  'json',
  'clean-eval',
  'in-place-eval',
  'summary',
  'pretty',
  'help',
]);

let PRETTY_STDOUT = process.env.AR_PRETTY_JSON === '1';

function emitJson(obj) {
  console.log(JSON.stringify(obj, null, PRETTY_STDOUT ? 2 : undefined));
}

const SUBCOMMAND_HELP = {
  'eval-audit': [
    'Usage: rsi-gate.mjs eval-audit --metric <name> --verify <cmd> [options]',
    '',
    'Audits evaluator safety, read-only behavior, timing, determinism/noise floor,',
    'diagnostics & guard-metric contracts, negative smoke sensitivity, and privacy-safe',
    'split leakage (SHA-256 hashes and overlap counts only) before starting RSI.',
    '',
    'Required:',
    '  --metric <name>              Primary metric name',
    '  --verify <cmd>               Search-fold evaluator command',
    '',
    'Optional:',
    '  --confirm <cmd>              Confirmation evaluator command',
    '  --guard <cmd>                Guard test/contract command',
    '  --guard-metric <rules>       Guard-Metric bounds joined by ";" or repeatable',
    '  --scope <glob>               Editable file globs (comma-separated or repeatable)',
    '  --direction <dir>            higher_is_better (default) | lower_is_better',
    '  --objective <mode>           scalar (default) | pareto',
    '  --pareto-metric <spec>       Additional objective <name>:<dir> for pareto mode',
    '  --smoke-cmd <cmd>            Negative-sensitivity check (expected to fail or worsen metric)',
    '  --profile <strict|explore>   Audit profile (default: strict; explore is G0-only and non-promotable)',
    '  --legacy-scope <glob>        Replaced architecture globs to check for 1-hop static coupling',
    '  --outcome-contract <path>    Path to outcome-contract.json to bind split/contract hashes',
    '  --run-dir <dir>              Strict subdir of autoresearch/ to persist eval-audit.json (locked after init)',
    '  --repeats <N>                Verify repeat count for determinism/noise check (default: 2, max: 5)',
    '  --dev-split <path>           Dev split file inside repo (hashed locally, counts only)',
    '  --confirm-split <path>       Confirm split file inside repo (hashed locally, counts only)',
    '  --holdout-split <path>       Holdout split file inside repo (hashed locally, counts only)',
    '  --holdout <patterns>         Holdout path/glob patterns forbidden in evaluator commands',
    '  --timeout <sec>              Per-command timeout in seconds (default: 60, max: 300)',
    '  --repo-root <dir>            Repository directory override (default: cwd git toplevel)',
    '  --out <path>                 Write full JSON report atomically inside repo',
  ],
  contract: [
    'Usage: rsi-gate.mjs contract <init|status|amend|amend-tools|close> --run-dir <dir> [options]',
    '',
    'Manages outcome-contract.json with whitelisted contract_sha256 (excludes allowed_external_tools).',
    '',
    'Subcommands:',
    '  init        --run-dir <dir> --metric <name> [--direction <dir>] [--guard-metric <rules>] [--holdout <patterns>] [--dev-split <p>] [--confirm-split <p>] [--holdout-split <p>] [--split-mode splits|none] [--min-effect <num>] [--timeout <sec>] [--dumb-baseline <val>] [--input-manifest-sha <sha>] [--allow-external-tool <tool>]',
    '  status      --run-dir <dir>',
    '  amend       --run-dir <dir> --reason <text> [same contract options; blocked if manifest has baseline/incumbent]',
    '  amend-tools --run-dir <dir> [--allow-external-tool <tool>] [--reason <text>]',
    '  close       --run-dir <dir> [--reason <text>]',
  ],
  init: [
    'Usage: rsi-gate.mjs init --run-dir <dir> --goal <text> --scope <glob> --metric <name> --verify <cmd> [options]',
    '',
    'Required:',
    '  --run-dir <dir>              Run artifact directory inside repo (e.g. autoresearch/rsi-261202-1100)',
    '  --goal <text>                Optimization goal description',
    '  --scope <glob>               Editable file globs (comma-separated or repeatable)',
    '  --metric <name>              Primary metric name',
    '  --verify <cmd>               Fast search-fold evaluator command',
    '',
    'Optional:',
    '  --module <slug>              Module identifier for SIM (default: derived from scope)',
    '  --tier <L1_AUTO|L2_GATED>    Autonomy tier (default: L2_GATED)',
    '  --direction <dir>            higher_is_better (default) | lower_is_better',
    '  --min-delta <num>            Minimum Verify gain required (default: 0)',
    '  --confirm <cmd>              Confirmation evaluator command (supports {seed})',
    '  --confirm-seeds <list>       Comma-separated seeds for multi-seed 1.5σ check',
    '  --confirm-min-delta <num>    Minimum Confirm gain required (default: 0)',
    '  --guard <cmd>                Guard test/contract command',
    '  --guard-metric <rules>       Guard-Metric bounds joined by ";" or repeatable',
    '  --protect <paths>            Extra evaluator/fixture paths to SHA256-lock',
    '  --holdout <patterns>         Holdout path/glob patterns forbidden from reads/writes',
    '  --holdout-cmd <cmd>          One-shot sealed holdout command executed only by finalize',
    '  --holdout-id <id>            Logical holdout split ID for project-level consumption tracking',
    '  --dataset <label>            Dataset/split label for SIM provenance (default: default)',
    '  --policy <label>             Active model/policy label for SIM provenance',
    '  --carry-sim <auto|none|path> Carry prior SIM memory (default: auto)',
    '  --timeout <sec>              Per-command timeout in seconds (default: 300)',
  '  --confirm-timeout <sec>      Confirm command timeout in seconds (default: --timeout)',
    '  --iterations <N>             Bounded iteration budget (default: 20)',
    '  --no-fork                    Disable automatic fork-and-flush triggers',
    '  --fork-after <N>             Trigger fork-and-flush after N consecutive non-keep iterations (default: 5)',
    '  --early-stop-after <N>       Signal early_stop after N consecutive non-keep when no forks left (default: 8)',
    '  --post-fork-stop-after <N>   Signal early_stop after N consecutive non-keep post-fork (default: 3)',
    '  --execution-mode <mode>      swarm | auto-serial | user-serial | host-fallback | multi-track-sharded | unspecified',
    '  --serial-reason <text>       Required when --execution-mode auto-serial; reason for serial downgrade',
    '  --smoke-cmd <cmd>            Clean pre-init verifier sensitivity smoke check command',
  '  --eval-audit                 Run pre-init evaluator audit gate and abort before creating artifacts on FAIL',
  '  --eval-audit-profile <p>     strict (default) | explore when --eval-audit is enabled',
  '  --eval-audit-repeats <N>     Verify repeat count when --eval-audit is enabled (default: 2, max: 5)',
  '  --dev-split <path>           Dev split path for init --eval-audit / check6_receipt verification',
  '  --confirm-split <path>       Confirm split path for init --eval-audit / check6_receipt verification',
  '  --legacy-scope <glob>        Replaced architecture globs for coupling check (repeatable)',
  '  --outcome-contract <path>    Outcome contract JSON path to verify/bind on init',
    '  --bootstrap-ci               Enable Stage 1.5 clustered paired bootstrap check before Confirm',
    '  --bootstrap-alpha <num>      Significance level for clustered bootstrap CI (default: 0.05)',
    '  --soft-hurt-mode <mode>      off | observe (default) | enforce (init-pinned Soft-HURT gate)',
    '  --soft-hurt-max-count <int>  Max hurt items allowed in enforce mode (default: max(2, floor(0.10*N)))',
    '  --soft-hurt-margin <num>     Extra NetGain margin when hurt_count > 0 (default: 0)',
    '  --soft-hurt-noise-floor <n>  Per-item dead-zone delta noise floor >= 0 (default: 0)',
    '  --soft-hurt-repair-max <int> Max isolated hurt items eligible for 1-shot scoped repair (default: 3)',
    '  --soft-hurt-scale <min,max>  Fixed continuous item bounds for obey(i) regret normalization',
    '  --allow-dirty                Allow starting on dirty tracked files (locks pre-existing edits)',
  ],
  'repair-checkout': [
    'Usage: rsi-gate.mjs repair-checkout --manifest <path> --token <token> [--worktree <slug>]',
    '',
    'Check out a pending 1-shot Soft-HURT repair patch cleanly onto serial repo or isolated worker worktree.',
  ],
  'repair-abandon': [
    'Usage: rsi-gate.mjs repair-abandon --manifest <path> --token <token> [--reason <text>]',
    '',
    'Abandon a pending or checked-out 1-shot repair token (serial runs increment consecutive_non_keep).',
  ],
  regret: [
    'Usage: rsi-gate.mjs regret show --manifest <path> [--format md|json]',
    '',
    'Display the compact Directional Regret 3-partition digest (regret-digest.json).',
  ],
  'check-scope': [
    'Usage: rsi-gate.mjs check-scope --manifest <path>',
  ],
  rollback: [
    'Usage: rsi-gate.mjs rollback --manifest <path>',
  ],
  evaluate: [
    'Usage: rsi-gate.mjs evaluate --manifest <path> (--baseline | --iteration <N>) [options]',
    '',
    'Required:',
    '  --manifest <path>            Path to rsi-manifest.json',
    '  --baseline                   Evaluate initial baseline (iteration 0)',
    '  --iteration <N>              Iteration number (>= 1)',
    '',
    'Optional:',
    '  --from-sha <sha>             Squash-merge candidate commit onto incumbent in clean-copy worktree before gating',
    '  --clean-eval                 Force clean-copy eval mode for --from-sha (default ON; conflicts with --in-place-eval)',
    '  --in-place-eval              Escape hatch: evaluate --from-sha directly inside repo_root',
    '  --clean-eval-max-copy-bytes <N> Max cumulative bytes of untracked eval-protected files copied (default 1048576)',
    '  --repair-of <token>          Evaluate a 1-shot Soft-HURT repair candidate (subset edits relax margin to 0)',
    '  --worker <slug>              Swarm worker slug bound to --repair-of checkout',
    '  --description <text>         Hypothesis + knob description (NOT --hypothesis / --notes)',
    '  --problem-id <P_k|new>       Existing SIM problem ID (or "new")',
    '  --problem-name <text>        Concise root-cause hypothesis when opening a problem',
    '  --action <kind>              add (default) | revise | replace | remove',
    '  --predict-buckets <list>     Comma-separated/repeatable predicted error buckets',
    '  --predict-cases <list>       Comma-separated/repeatable predicted failing case IDs',
    '  --competing-hypothesis <txt> Competing explanation expected if primary fails',
    '  --abort-if <text>            Pre-registered abort / falsification criterion',
    '  --outcome <verified-no-change> Record falsified zero-diff outcome cleanly on empty diff',
    '  --no-commit                  Skip git commit on keep',
    '  --no-rollback                Skip automatic rollback on discard/fail',
    '  --no-sim                     Skip recording attempt into sim-memory.json',
    '  --force-eval                 Bypass full-Scope SHA-256 duplicate-hash deduplication',
  ],
  'fork-prep': [
    'Usage: rsi-gate.mjs fork-prep --manifest <path> [options]',
    '',
    'Builds ready-to-run arguments for workflows/fork-and-flush.py (including symlink_paths).',
    '',
    'Options:',
    '  --manifest <path>            Path to rsi-manifest.json (required)',
    '  --forks <K>                  Number of fork branches (default: 4, or 2 with --shared-resource)',
    '  --budget <N>                 Iterations per branch (default: 2)',
    '  --shared-resource            Run branches sequentially and default forks to 2',
    '  --record-round               Increment fork_rounds_completed and reset stale_since_last_fork',
  ],
  'worktree-prep': [
    'Usage: rsi-gate.mjs worktree-prep --manifest <path> --name <worker_slug> [--base-sha <sha>]',
    '',
    'Creates a detached linked git worktree under .autoresearch-worktrees/<run_slug>/<worker_slug>',
    'and symlinks read-only gitignored paths without staging them.',
    '',
    'Options:',
    '  --manifest <path>            Path to rsi-manifest.json (required)',
    '  --name <worker_slug>         Worker slug matching ^[a-z0-9][a-z0-9_-]{0,31}$ (required)',
    '  --base-sha <sha>             Base commit SHA (default: incumbent.sha or baseline_sha)',
  ],
  'worktree-clean': [
    'Usage: rsi-gate.mjs worktree-clean --manifest <path> (--name <worker_slug> | --all)',
    '',
    'Removes swarm worker worktrees and prunes git worktree metadata.',
    '',
    'Options:',
    '  --manifest <path>            Path to rsi-manifest.json (required)',
    '  --name <worker_slug>         Remove a single named worker worktree',
    '  --all                        Remove all recorded swarm worker worktrees',
  ],
  'worktree-sync': [
    'Usage: rsi-gate.mjs worktree-sync --manifest <path> (--name <worker_slug> | --all) [--base-sha <sha>]',
    '',
    'Resets existing swarm worker worktrees to target commit SHA while preserving untracked symlinks/caches.',
    '',
    'Options:',
    '  --manifest <path>            Path to rsi-manifest.json (required)',
    '  --name <worker_slug>         Sync a single named worker worktree',
    '  --all                        Sync all recorded swarm worker worktrees',
    '  --base-sha <sha>             Target commit SHA (default: incumbent.sha or baseline_sha)',
  ],
  sim: [
    'Usage: rsi-gate.mjs sim <show|merge|consolidate|publish|record-probe> --manifest <path> [options]',
    '',
    'Subcommands:',
    '  show         --manifest <path> [--format md|json] [--max-attempts 6] [--since-round <N>] [--summary] [--problem-id <P_k>]',
    '  merge        --manifest <path> --from <P_a> --into <P_b>',
    '  consolidate  --manifest <path> [--max-attempts-per-problem 6]',
    '  publish      --manifest <path> [--out <path>] [--force]',
    '  record-probe --manifest <path> --what <text> --reason <text> [--problem-id <P_k|new>] [--problem-name <text>] [--metric <num>] [--axis <name>] [--change-kind <kind>] [--worker <name>] [--files <list>] [--predict-buckets <list>] [--evidence <text>] [--competing-hypothesis <text>] [--abort-if <text>] [--outcome <discard-local|verified-no-change>]',
  ],
  'stepping-stone': [
    'Usage: rsi-gate.mjs stepping-stone <add|list|prune> --manifest <path> [options]',
    '',
    'Subcommands:',
    '  add    --manifest <path> --sha <sha> --metric <num> --orthogonal-metric <name=val> --axis <name> --summary <text> --guard-passed true [--files <list>] [--max-drop <num>] [--worker <name>]',
    '  list   --manifest <path> [--format json|md]',
    '  prune  --manifest <path> [--sha <sha>] [--all-superseded]',
  ],
  stage: [
    'Usage: rsi-gate.mjs stage <register|complete|status> (--manifest <path> | --run-dir <dir>) [options]',
    '',
    'Subcommands:',
    '  register  (--manifest <path> | --run-dir <dir>) --stage-id <id> --hypothesis <text> --axis <name> --pass-criteria <expr> --kill-criteria <expr> [--min-effect <expr_or_num>] [--dumb-baseline <val>] [--dataset-hashes <json|csv>] [--budget <text>]',
    '  complete  (--manifest <path> | --run-dir <dir>) --stage-id <id> --outcome <PASS|KILL_STAGE> --evidence <text> [--observed-effect <num>] [--metrics-json <json>] [--holdout-id <id> [--ack-degraded-holdout] [--holdout-metric <num>]] [--force-order]',
    '  status    (--manifest <path> | --run-dir <dir>) [--format json|md]',
  ],
  holdout: [
    'Usage: rsi-gate.mjs holdout <status|record|check> [options]',
    '',
    'Tracks project-level holdout split consumption in <repo>/autoresearch/holdout-ledger.json.',
    '',
    'Subcommands:',
    '  status  [--holdout-id <id>] [--repo-root <dir>] [--format json|md]',
    '  record  --holdout-id <id> [--run-dir <dir>] [--source <discover|staged|rsi|cli>] [--command <cmd>] [--metric <num>] [--ok <true|false>] [--notes <text>] [--strict] [--ack-degraded-holdout] [--repo-root <dir>]',
    '  check   --holdout-id <id> [--max-opens 1] [--repo-root <dir>]',
  ],
  'critic-packet': [
    'Usage: rsi-gate.mjs critic-packet --manifest <path> [--max-diff-chars 40000] [--max-verifier-chars 8000] [--max-sim-chars 12000] [--max-arm-results-chars 8000]',
  ],
  'verify-attest': [
    'Usage: rsi-gate.mjs verify-attest --manifest <path> [--strict] [--json]',
    '',
    'Verifies eval-attest.jsonl chain, TSV header binding, row digests, manifest anchors,',
    'and optional AR_ATTEST_HMAC_KEY HMAC signatures (read-only).',
  ],
  brief: [
    'Usage: rsi-gate.mjs brief --manifest <path> [--critic <path>] [--out <path>]',
  ],
  viewer: [
    'Usage: rsi-gate.mjs viewer --manifest <path> [--out <path>] [--max-diff-chars 100000]',
    '',
    'Generates a read-only static HTML lineage viewer (inline SVG, zero JS, strict CSP)',
    'with redacted cumulative diff, attestation tamper banner, and env drift markers.',
  ],
  worktree: ['--manifest', 'manifest'],
  'worktree-sync': [
    'Usage: rsi-gate.mjs worktree-sync --manifest <path> (--name <worker_slug> | --all) [--base-sha <sha>] [--force]',
  ],
  amend: [
    'Usage: rsi-gate.mjs amend <request|status|apply> --manifest <path> [options]',
    '',
    'Subcommands:',
    '  request --manifest <path> --target <path> --evidence "<text>" --impact "<text>" [--proposed-fix "<text>"]',
    '  status  --manifest <path>',
    '  apply   --manifest <path> --id <A-001> --reason "<text>"',
  ],
  finalize: [
    'Usage: rsi-gate.mjs finalize --manifest <path> [options]',
    '',
    'Closes the RSI run, removes .ar-active, optionally executes paired baseline-vs-incumbent',
    'one-shot --holdout-cmd (blocked on Critic REJECT_CHEAT unless --force), regenerates',
    'promotion-brief.md, optionally publishes SIM (--publish-sim), and syncs worktree artifacts.',
    '',
    'Options:',
    '  --manifest <path>            Path to rsi-manifest.json (required)',
    '  --holdout-cmd <cmd>          Override/supply sealed holdout command to run once',
    '  --holdout-id <id>            Logical holdout split ID for project-level consumption tracking',
    '  --skip-holdout               Close run without running manifest.holdout_cmd',
    '  --ack-degraded-holdout       Explicitly acknowledge statistical degradation when re-opening a previously consumed holdout split',
  '  --ack-eval-audit-bypass      Explicitly bypass eval-audit block for holdout/closeout (permanently non-promotable)',
    '  --skip-baseline-holdout      Run holdout on incumbent only without baseline comparison',
    '  --publish-sim                Publish SIM to autoresearch/sim/<module>.json if Critic & holdout pass',
    '  --sync-to <dir>              Target repo root to copy run ledger artifacts into',
    '  --force                      Override verifier-tampered, REJECT_CHEAT holdout block, or holdout-fail publish block',
  ],
};

function printHelp(subcmd) {
  const key = subcmd ? String(subcmd).trim() : '';
  if (key && SUBCOMMAND_HELP[key]) {
    console.log(SUBCOMMAND_HELP[key].join('\n'));
    return;
  }
  console.log([
    'Usage: rsi-gate.mjs <subcommand> [options]',
    '',
    'Subcommands:',
    '  eval-audit      Audit evaluator safety, read-only, noise, diagnostics, sensitivity, and split leakage',
    '  contract        Manage black-box outcome-contract.json: init | status | amend | amend-tools | close',
    '  init            Initialize rsi-manifest.json, initial-untracked.json, sim-memory.json, .ar-active',
    '  check-scope     Verify scope whitelist and protected_hashes integrity',
    '  rollback        Revert modified tracked files & newly created untracked files',
    '  evaluate        Run Verify -> Confirm -> Guard gates, SIM attribution, and atomic commit/rollback',
    '  fork-prep       Generate workflows/fork-and-flush.py payload and record fork rounds',
    '  worktree-prep   Create detached linked worktree for a swarm worker',
    '  worktree-sync   Sync existing swarm worker worktrees to incumbent/base SHA (preserves symlinks)',
    '  worktree-clean  Remove swarm worker worktrees and prune git worktree metadata',
    '  sim             Manage Self-Improvement Memory: show | merge | consolidate | publish | record-probe',
    '  regret          Show Directional Regret 3-partition digest: show',
    '  repair-checkout Apply pending 1-shot Soft-HURT repair patch cleanly onto repo or worktree',
    '  repair-abandon  Abandon pending/checked-out 1-shot repair token',
    '  stepping-stone  Manage Pareto Stepping-Stone Archive (max 4): add | list | prune | digest',
    '  probe           Run/list isolated read-only runtime probes under <run_dir>/probes/',
    '  pareto          Manage native multi-objective Pareto frontier: list | digest | promote',
    '  stage           Manage TS-RSI stage-ledger.json: register | complete | status',
    '  holdout         Track project-level holdout opens: status | record | check',
    '  critic-packet   Generate deterministic audit bundle for Independent Critic',
    '  verify-attest   Verify tamper-evident eval-attest.jsonl chain & manifest anchors (read-only)',
    '  brief           Generate 1-page promotion-brief.md',
    '  viewer          Generate read-only static HTML lineage viewer (default: <run_dir>/lineage.html)',
    '  amend           Human-gated evaluator calibration: request | status | apply',
    '  finalize        Execute optional paired holdout, close run, remove .ar-active, sync worktree ledger',
    '',
    "Run 'rsi-gate.mjs <subcommand> --help' for exact flags.",
  ].join('\n'));
}

function parseStrictBoolToken(key, rawVal) {
  const norm = String(rawVal ?? '').trim().toLowerCase();
  if (norm === 'true' || norm === '1') return true;
  if (norm === 'false' || norm === '0') return false;
  die(`Invalid boolean value for --${key}: ${rawVal} (expected true|false|1|0)`, 64);
}

function parseCliFlags(argv, options = {}) {
  const cfg = Array.isArray(options) ? { repeatableKeys: options } : (options || {});
  const rep = new Set(cfg.repeatableKeys || []);
  const allowedKeys = cfg.allowedKeys ? new Set(cfg.allowedKeys) : null;
  const booleanKeys = cfg.booleanKeys ? new Set(cfg.booleanKeys) : DEFAULT_BOOLEAN_FLAGS;
  const subcommand = cfg.subcommand || 'rsi-gate';
  const flags = {};
  for (const k of rep) flags[k] = [];

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help') {
      flags.help = true;
      continue;
    }
    if (!tok.startsWith('--')) {
      die(`Unexpected positional argument: ${tok}`, 64);
    }
    const eq = tok.indexOf('=');
    let key;
    let val;
    if (eq !== -1) {
      key = tok.slice(2, eq);
      val = tok.slice(eq + 1);
      if (booleanKeys.has(key)) {
        val = parseStrictBoolToken(key, val);
      }
    } else {
      key = tok.slice(2);
      if (booleanKeys.has(key)) {
        val = true;
      } else {
        if (i + 1 >= argv.length) die(`Missing value for --${key}`, 64);
        val = argv[++i];
      }
    }
    if (allowedKeys && !allowedKeys.has(key) && key !== 'pretty') {
      const hint = (key === 'hypothesis' || key === 'notes')
        ? ' (did you mean --description?)'
        : '';
      const allowedList = Array.from(allowedKeys).sort().map((k) => `--${k}`).join(', ');
      die(`Unknown flag --${key} for '${subcommand}'${hint}. Allowed flags: ${allowedList}`, 64);
    }
    if (rep.has(key)) {
      flags[key].push(val);
    } else {
      flags[key] = val;
    }
  }
  if (flags.pretty !== undefined) {
    PRETTY_STDOUT = flags.pretty === true || flags.pretty === 'true' || flags.pretty === '1';
  }
  return flags;
}

function splitListValues(arr, sep = ',') {
  const out = [];
  for (const item of arr || []) {
    for (const part of String(item).split(sep)) {
      const clean = part.trim();
      if (clean) out.push(clean);
    }
  }
  return Array.from(new Set(out));
}

function sanitizeTsvCell(v) {
  return String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

function appendTsvRow(tsvPath, cols) {
  const line = cols.map(sanitizeTsvCell).join('\t') + '\n';
  fs.appendFileSync(tsvPath, line, 'utf8');
}

function runShellCmd(cmd, cwd, timeoutSec) {
  const timeoutMs = Math.max(1, Number(timeoutSec || 300)) * 1000;
  const t0 = Date.now();
  const res = spawnSync('bash', ['-lc', cmd], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
    env: { ...buildSanitizedSubprocessEnv(process.env), PYTHONDONTWRITEBYTECODE: '1' },
  });
  const elapsedMs = Date.now() - t0;
  const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
  return {
    status: res.status,
    signal: res.signal,
    timedOut,
    error: res.error ? res.error.message : null,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    elapsedMs,
  };
}

function loadManifest(manifestPath) {
  const abs = path.resolve(manifestPath);
  if (!fs.existsSync(abs)) die(`Manifest not found: ${abs}`);
  try {
    const manifest = JSON.parse(fs.readFileSync(abs, 'utf8'));
    return { manifestPath: abs, manifest };
  } catch (err) {
    die(`Failed to parse manifest JSON: ${err.message}`);
  }
}

function saveManifest(manifestPath, manifest) {
  writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

const VALID_SIM_ACTIONS = new Set(['add', 'revise', 'replace', 'remove']);
const SIM_RECORD_STATUSES = new Set(['keep', 'discard', 'discard-noise', 'guard-fail', 'soft-hurt-fail', 'verified-no-change']);

function sanitizeModuleSlug(name) {
  const raw = String(name || 'module').toLowerCase().trim();
  const slug = raw.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'module';
}

function defaultSimPathForModule(repoRoot, moduleName) {
  return path.resolve(repoRoot, 'autoresearch/sim', `${sanitizeModuleSlug(moduleName)}.json`);
}

function createEmptySim(moduleName, scope = []) {
  return {
    version: '1.0.0',
    module: moduleName,
    scope: Array.isArray(scope) ? [...scope] : [],
    next_id: 1,
    carried_from: null,
    aliases: {},
    problems: [],
  };
}

function simPathForManifest(manifest) {
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  return path.join(runDirAbs, manifest.sim_file || 'sim-memory.json');
}

function loadSim(simPath, moduleName = 'module') {
  if (!fs.existsSync(simPath)) return createEmptySim(moduleName);
  try {
    const raw = JSON.parse(fs.readFileSync(simPath, 'utf8'));
    if (!raw || typeof raw !== 'object') return createEmptySim(moduleName);
    return {
      version: raw.version || '1.0.0',
      module: raw.module || moduleName,
      ...(Array.isArray(raw.scope) ? { scope: raw.scope } : {}),
      next_id: Number.isInteger(raw.next_id) && raw.next_id >= 1 ? raw.next_id : 1,
      carried_from: raw.carried_from || null,
      aliases: raw.aliases && typeof raw.aliases === 'object' && !Array.isArray(raw.aliases) ? raw.aliases : {},
      problems: Array.isArray(raw.problems) ? raw.problems : [],
      ...(raw.last_run_dir ? { last_run_dir: raw.last_run_dir } : {}),
    };
  } catch (err) {
    die(`Failed to parse SIM JSON (${simPath}): ${err.message}`);
  }
}

function findAutoCarrySim(repoRoot, originRepoRoot, moduleName, scopeGlobs) {
  const exactRepo = defaultSimPathForModule(repoRoot, moduleName);
  if (fs.existsSync(exactRepo)) {
    return { path: exactRepo, match_mode: 'exact_module' };
  }
  if (originRepoRoot) {
    const exactOrigin = defaultSimPathForModule(originRepoRoot, moduleName);
    if (fs.existsSync(exactOrigin)) {
      return { path: exactOrigin, match_mode: 'exact_module' };
    }
  }

  const normalizedCurScope = (scopeGlobs || []).map(toPosix).filter(Boolean);
  if (normalizedCurScope.length === 0) return null;

  const simDirs = [path.resolve(repoRoot, 'autoresearch/sim')];
  if (originRepoRoot && realpathSafe(originRepoRoot) !== realpathSafe(repoRoot)) {
    simDirs.push(path.resolve(originRepoRoot, 'autoresearch/sim'));
  }

  const seenPaths = new Set();
  let best = null;

  for (const dir of simDirs) {
    if (!fs.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const abs = realpathSafe(path.join(dir, entry.name));
      if (seenPaths.has(abs)) continue;
      seenPaths.add(abs);
      try {
        const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
        const probs = Array.isArray(raw?.problems) ? raw.problems : [];
        if (probs.length === 0) continue;

        const priorScope = Array.isArray(raw.scope) ? raw.scope.map(toPosix).filter(Boolean) : [];
        const priorFiles = [];
        for (const p of probs) {
          for (const a of (p.attempts || [])) {
            for (const f of (a.files || [])) {
              const nf = toPosix(f);
              if (nf) priorFiles.push(nf);
            }
          }
        }
        const priorCandidates = Array.from(new Set([...priorScope, ...priorFiles]));
        if (priorCandidates.length === 0) continue;

        const hasOverlap = priorCandidates.some((cand) =>
          normalizedCurScope.includes(cand) || matchesAnyGlob(cand, normalizedCurScope)
        ) || (priorScope.length > 0 && normalizedCurScope.some((cur) => matchesAnyGlob(cur, priorScope)));

        if (!hasOverlap) continue;
        const mtimeMs = fs.statSync(abs).mtimeMs || 0;
        if (!best || mtimeMs > best.mtimeMs) {
          best = { path: abs, match_mode: 'scope_overlap', mtimeMs };
        }
      } catch {
        // ignore unreadable or malformed sim file
      }
    }
  }

  return best ? { path: best.path, match_mode: best.match_mode } : null;
}

function readCriticReport(manifest) {
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const criticPath = path.join(runDirAbs, 'critic-report.json');
  if (!fs.existsSync(criticPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(criticPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        _corrupt: true,
        verdict: 'CORRUPT_CRITIC_REPORT',
        error: 'critic-report.json must be a JSON object',
      };
    }
    return parsed;
  } catch (err) {
    return {
      _corrupt: true,
      verdict: 'CORRUPT_CRITIC_REPORT',
      error: err?.message || 'failed to parse critic-report.json',
    };
  }
}

function ensureLoopControl(manifest) {
  const existing = manifest.loop_control && typeof manifest.loop_control === 'object'
    ? manifest.loop_control
    : {};
  const forkEnabled = existing.fork_enabled !== undefined ? Boolean(existing.fork_enabled) : true;
  const forkAfter = Number.isFinite(Number(existing.fork_after))
    ? Math.max(0, Number(existing.fork_after))
    : (forkEnabled ? 5 : 0);
  const earlyStopAfter = Number.isFinite(Number(existing.early_stop_after))
    ? Math.max(0, Number(existing.early_stop_after))
    : 8;
  const postForkStopAfter = Number.isFinite(Number(existing.post_fork_stop_after))
    ? Math.max(0, Number(existing.post_fork_stop_after))
    : 3;
  const maxForkRounds = Number.isFinite(Number(existing.max_fork_rounds))
    ? Math.max(0, Number(existing.max_fork_rounds))
    : 2;

  manifest.loop_control = {
    fork_enabled: forkEnabled,
    fork_after: forkAfter,
    early_stop_after: earlyStopAfter,
    post_fork_stop_after: postForkStopAfter,
    max_fork_rounds: maxForkRounds,
    consecutive_non_keep: Math.max(0, Number(existing.consecutive_non_keep ?? 0)),
    stale_since_last_fork: Math.max(0, Number(existing.stale_since_last_fork ?? 0)),
    fork_rounds_completed: Math.max(0, Number(existing.fork_rounds_completed ?? 0)),
    last_fork_iteration: existing.last_fork_iteration ?? null,
    last_simplify_iteration: existing.last_simplify_iteration ?? null,
    last_simplify_epoch: existing.last_simplify_epoch ?? null,
    fork_args_emitted_window: Boolean(existing.fork_args_emitted_window),
    recommended_action: existing.recommended_action || 'continue',
  };
  return manifest.loop_control;
}

function computeRecommendedLoopAction(lc) {
  if (lc.fork_rounds_completed > 0 && lc.post_fork_stop_after > 0 && lc.stale_since_last_fork >= lc.post_fork_stop_after) {
    return 'early_stop';
  }
  if (lc.early_stop_after > 0 && lc.consecutive_non_keep >= lc.early_stop_after && (!lc.fork_enabled || lc.fork_rounds_completed >= lc.max_fork_rounds)) {
    return 'early_stop';
  }
  if (
    lc.fork_enabled &&
    lc.fork_after > 0 &&
    lc.fork_rounds_completed < lc.max_fork_rounds &&
    lc.consecutive_non_keep >= lc.fork_after &&
    (lc.last_fork_iteration === null || lc.stale_since_last_fork >= lc.fork_after)
  ) {
    return 'trigger_fork';
  }
  return 'continue';
}

function updateLoopControl(manifest, status) {
  const lc = ensureLoopControl(manifest);
  if (status === 'keep') {
    lc.consecutive_non_keep = 0;
    lc.stale_since_last_fork = 0;
    lc.fork_args_emitted_window = false;
    lc.recommended_action = 'continue';
    return lc;
  }
  if (['discard', 'discard-noise', 'guard-fail', 'soft-hurt-fail', 'no-op', 'verified-no-change'].includes(status)) {
    lc.consecutive_non_keep += 1;
    if (lc.fork_rounds_completed > 0) {
      lc.stale_since_last_fork += 1;
    }
    lc.recommended_action = computeRecommendedLoopAction(lc);
  }
  return lc;
}

const FORK_SELECT_DESC_RE = /^winner=([^\s]+)\s+kind=(guided|random|unknown|none)\s+beat=(true|false)(?:\s|$)/;

function parseForkSelectWinsFromTsv(tsvPath) {
  let winsGuided = 0;
  let winsRandom = 0;
  let unknownKindRows = 0;
  if (!fs.existsSync(tsvPath)) return { wins_guided: 0, wins_random: 0, unknown_kind_rows: 0 };
  try {
    const lines = fs.readFileSync(tsvPath, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split('\t');
      if (cols.length < 10) continue;
      if (String(cols[8] || '').trim() !== 'fork-select') continue;
      const m = String(cols[9] || '').trim().match(FORK_SELECT_DESC_RE);
      if (!m) {
        unknownKindRows += 1;
        continue;
      }
      if (m[2] === 'unknown' || m[2] === 'none') {
        unknownKindRows += 1;
        continue;
      }
      if (m[3] === 'true') {
        if (m[2] === 'guided') winsGuided += 1;
        else if (m[2] === 'random') winsRandom += 1;
      }
    }
  } catch {
    return { wins_guided: 0, wins_random: 0, unknown_kind_rows: 0 };
  }
  return { wins_guided: winsGuided, wins_random: winsRandom, unknown_kind_rows: unknownKindRows };
}

function computeAdaptiveGuidedRatioRsi(stats, { defaultR = 0.5, minR = 0.25, maxR = 0.75, alpha = 1 } = {}) {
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

function computeSimplifyAdvisory(manifest, runDirAbs) {
  const lc = manifest?.loop_control || {};
  const ep = Number(manifest?.rubric_epoch ?? 1);
  const tsvPath = path.join(runDirAbs, 'rsi-results.tsv');
  if (!fs.existsSync(tsvPath)) {
    return { simplify_recommended: false, kept_since_last_simplify: 0, advisory_reason: 'no-tsv' };
  }
  let lines;
  try {
    lines = fs.readFileSync(tsvPath, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
  } catch {
    return { simplify_recommended: false, kept_since_last_simplify: 0, advisory_reason: 'tsv-read-error' };
  }
  const dataRows = lines.slice(1).map((l) => l.split('\t')).filter((c) => c.length >= 10);
  let amendCount = 0;
  let lastAmendIdx = -1;
  for (let i = 0; i < dataRows.length; i++) {
    if (String(dataRows[i][8] || '').trim() === 'amend') {
      amendCount += 1;
      lastAmendIdx = i;
    }
  }
  if (amendCount + 1 !== ep) {
    return { simplify_recommended: false, kept_since_last_simplify: 0, advisory_reason: 'epoch-tsv-mismatch' };
  }
  const epochRows = lastAmendIdx >= 0 ? dataRows.slice(lastAmendIdx + 1) : dataRows;
  const lastSimplifyIter = Number(lc.last_simplify_epoch ?? 0) === ep && Number.isInteger(lc.last_simplify_iteration)
    ? lc.last_simplify_iteration
    : null;
  const keptRows = epochRows.filter((c) => {
    if (String(c[8] || '').trim() !== 'keep') return false;
    const it = Number(c[0]);
    if (lastSimplifyIter !== null && Number.isInteger(it) && it <= lastSimplifyIter) return false;
    return true;
  });
  const keptCount = keptRows.length;
  const baseMetric = manifest.baseline?.metric;
  const incMetric = manifest.incumbent?.metric;
  const totalGain = (typeof baseMetric === 'number' && typeof incMetric === 'number')
    ? (manifest.direction === 'lower_is_better' ? baseMetric - incMetric : incMetric - baseMetric)
    : 0;
  const keptDeltas = keptRows.map((c) => Number(c[4])).filter((d) => Number.isFinite(d));
  const last3Delta = keptDeltas.slice(-3).reduce((acc, v) => acc + v, 0);
  const lastDelta = keptDeltas.length > 0 ? keptDeltas[keptDeltas.length - 1] : 0;

  // Compute net_loc_added outside .manifest.lock
  let netLocAdded = 0;
  const amendments = Array.isArray(manifest.rubric_amendments) ? manifest.rubric_amendments : [];
  const lastAmend = amendments.length > 0 ? amendments[amendments.length - 1] : null;
  const epochBaseSha = lastAmend
    ? (lastAmend.amend_sha || lastAmend.epoch_incumbent_sha || manifest.baseline_sha)
    : manifest.baseline_sha;
  const incSha = manifest.incumbent?.sha || manifest.baseline_sha;
  if (epochBaseSha && incSha && epochBaseSha !== incSha) {
    const ns = runGit(['diff', '--numstat', `${epochBaseSha}..${incSha}`], manifest.repo_root);
    if (ns.status === 0 && ns.stdout) {
      for (const ln of ns.stdout.split(/\r?\n/)) {
        const parts = ln.split('\t');
        if (parts.length < 3) continue;
        const add = Number(parts[0]);
        const del = Number(parts[1]);
        if (Number.isFinite(add) && Number.isFinite(del)) netLocAdded += (add - del);
      }
    }
  }
  const diminishingGain = last3Delta <= 0.15 * totalGain;
  const bloatGain = netLocAdded >= 120 && lastDelta <= 0.02 * totalGain;
  const recommended = keptCount >= 3 && totalGain > 0 && (diminishingGain || bloatGain);
  return {
    simplify_recommended: recommended,
    kept_since_last_simplify: keptCount,
    total_gain: Number(totalGain.toFixed(6)),
    last_3_kept_delta: Number(last3Delta.toFixed(6)),
    last_kept_delta: Number(lastDelta.toFixed(6)),
    net_loc_added: netLocAdded,
    ...(recommended ? { advisory_reason: diminishingGain ? 'diminishing-gain' : 'loc-bloat-low-gain' } : {}),
  };
}

function applyLoopControl(manifest, manifestPath, status) {
  const extras = {};
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const preAdaptive = computeAdaptiveGuidedRatioRsi(
    parseForkSelectWinsFromTsv(path.join(runDirAbs, 'rsi-results.tsv')),
    { defaultR: 0.5, minR: 0.25, maxR: 0.75, alpha: 1 }
  );
  const preSimplify = computeSimplifyAdvisory(manifest, runDirAbs);
  let needForkArgs = false;
  let snapshotForFork = null;
  updateManifestAtomic(manifestPath, (fresh) => {
    const lc = updateLoopControl(fresh, status);
    manifest.loop_control = JSON.parse(JSON.stringify(lc));
    extras.loop_control = lc;
    if (lc.recommended_action === 'trigger_fork') {
      extras.fork_prep_cmd = `node scripts/rsi-gate.mjs fork-prep --manifest ${toPosix(path.join(fresh.run_dir, 'rsi-manifest.json'))}`;
      if (!lc.fork_args_emitted_window) {
        lc.fork_args_emitted_window = true;
        manifest.loop_control.fork_args_emitted_window = true;
        needForkArgs = true;
        snapshotForFork = JSON.parse(JSON.stringify(fresh));
      } else {
        extras.fork_args_cached = true;
      }
    }
  });
  if (needForkArgs && snapshotForFork) {
    extras.fork_args = buildForkPrepArgs(snapshotForFork, { adaptiveGuided: preAdaptive });
    extras.advisor_hints = {
      adaptive_guided: preAdaptive,
      ...preSimplify,
    };
  }
  return extras;
}

function collectForkSymlinkPaths(manifest) {
  const repoRoot = manifest.repo_root;
  const candidates = new Set();
  const cmdRefs = [
    ...extractExistingFilesFromCmd(manifest.verify_cmd, repoRoot),
    ...extractExistingFilesFromCmd(manifest.confirm_cmd, repoRoot),
    ...extractExistingFilesFromCmd(manifest.guard_cmd, repoRoot),
  ];
  for (const rel of [...cmdRefs, ...Object.keys(manifest.protected_hashes || {})]) {
    const ls = runGit(['ls-files', '--error-unmatch', '--', rel], repoRoot);
    if (ls.status !== 0) candidates.add(rel);
  }
  for (const commonDir of ['.venv', 'venv', 'node_modules']) {
    const abs = path.join(repoRoot, commonDir);
    if (fs.existsSync(abs)) {
      const ls = runGit(['ls-files', '--', commonDir], repoRoot);
      if (!ls.stdout || !ls.stdout.trim()) {
        candidates.add(commonDir);
      }
    }
  }
  return Array.from(candidates);
}

function buildForkPrepArgs(manifest, opts = {}) {
  const sharedResource = Boolean(opts.sharedResource);
  const defaultForks = sharedResource ? 2 : 4;
  const forks = Math.max(1, Number(opts.forks ?? defaultForks));
  const budget = Math.max(1, Number(opts.budget ?? 2));
  const guidedRatio = opts.guidedRatio !== undefined
    ? Number(opts.guidedRatio)
    : (opts.adaptiveGuided?.guided_ratio !== undefined ? Number(opts.adaptiveGuided.guided_ratio) : 0.5);
  const guidedCount = forks >= 2 ? Math.min(forks - 1, Math.floor(forks * guidedRatio)) : 0;
  const randomCount = forks - guidedCount;
  const branches = [];
  for (let i = 1; i <= forks; i++) {
    const kind = i <= randomCount ? 'random' : 'guided';
    branches.push({
      branch_id: `fork-${i}`,
      kind,
      ...(kind === 'guided' ? { assigned_experiment: '' } : {}),
    });
  }
  const runDirRel = toPosix(manifest.run_dir);
  const incSha = manifest.incumbent?.sha || manifest.baseline_sha;
  const incMetric = manifest.incumbent?.metric ?? manifest.baseline?.metric ?? 0;
  return {
    goal: manifest.goal,
    scope: Array.isArray(manifest.scope) ? manifest.scope.join(', ') : String(manifest.scope || ''),
    metric: manifest.metric,
    direction: manifest.direction || 'higher_is_better',
    verify_cmd: manifest.verify_cmd,
    guard_cmd: manifest.guard_cmd || '',
    incumbent_sha: incSha,
    incumbent_metric: incMetric,
    origin_repo: manifest.repo_root,
    results_tsv: toPosix(path.join(runDirRel, 'rsi-results.tsv')),
    sim_memory_path: toPosix(path.join(runDirRel, manifest.sim_file || 'sim-memory.json')),
    symlink_paths: collectForkSymlinkPaths(manifest),
    budget,
    guided_ratio: guidedRatio,
    guided_count: guidedCount,
    random_count: randomCount,
    shared_resource: sharedResource,
    workspace_mode: 'share',
    branches,
  };
}

const TEST_SKIP_MARKER_RE = /\b(?:it|describe|test)\.(?:skip|only)\b|\b(?:xit|xdescribe)\s*\(|@pytest\.mark\.skip\b|\bpytest\.skip\s*\(/;
const ASSERTION_STMT_RE = /(?:^\s*assert\s+(?!from\b)|(?:^|[^\w.-])(?:assert(?:\.[A-Za-z_]+)?|self\.assert[A-Za-z_]*|expect|pytest\.raises|assert_eq!|assert_ne!|assert!)\s*\()/;
const TEST_BLOCK_START_RE = /(?:^\s*(?:async\s+)?def\s+test_|\b(?:it|test|describe)\s*\()/;
const TRIVIAL_RETURN_RE = /^\s*return\s+(?:true|false|True|False|0|1)\s*;?\s*(?:#.*|\/\/.*)?$/;
const PYTHON_PASS_RE = /^\s*pass\s*(?:#.*)?$/;
const TEST_FILE_PATH_RE = /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:\.|_)(?:test|spec)\.[a-z0-9]+$/i;

function detectAntiGamingWarningsFromDiff(diffText, changedFiles = []) {
  const warnings = [];
  const diffStr = String(diffText || '');
  const seenFiles = new Set((changedFiles || []).map(toPosix).filter(Boolean));

  const skipHits = [];
  const stubHits = [];
  let removedAssertions = 0;
  let addedAssertions = 0;
  let addedTestBlocks = 0;

  let currentFile = '';
  let inPythonFuncCtx = false;
  let recentAddedPyDef = false;

  for (const rawLine of diffStr.split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      inPythonFuncCtx = false;
      recentAddedPyDef = false;
      continue;
    }
    if (rawLine.startsWith('+++ ')) {
      const target = rawLine.slice(4).trim();
      if (target !== '/dev/null') {
        currentFile = toPosix(target.startsWith('b/') ? target.slice(2) : target);
        if (currentFile) seenFiles.add(currentFile);
      }
      inPythonFuncCtx = false;
      recentAddedPyDef = false;
      continue;
    }
    if (rawLine.startsWith('--- ')) {
      const src = rawLine.slice(4).trim();
      if (src !== '/dev/null') {
        const f = toPosix(src.startsWith('a/') ? src.slice(2) : src);
        if (f) seenFiles.add(f);
      }
      continue;
    }
    if (rawLine.startsWith('@@')) {
      const ctx = rawLine.replace(/^@@[^@]*@@\s*/, '');
      inPythonFuncCtx = /\b(?:async\s+)?def\s+[A-Za-z_][A-Za-z0-9_]*/.test(ctx);
      recentAddedPyDef = false;
      continue;
    }
    if (rawLine.startsWith('+')) {
      const body = rawLine.slice(1);
      if (TEST_SKIP_MARKER_RE.test(body)) {
        skipHits.push({ file: currentFile || 'unknown', line: body.trim().slice(0, 120) });
      }
      if (ASSERTION_STMT_RE.test(body)) {
        addedAssertions += 1;
      }
      if (TEST_BLOCK_START_RE.test(body)) {
        addedTestBlocks += 1;
      }
      if (/^\s*(?:async\s+)?def\s+[A-Za-z_][A-Za-z0-9_]*/.test(body)) {
        recentAddedPyDef = true;
      }
      if (TRIVIAL_RETURN_RE.test(body)) {
        stubHits.push({ file: currentFile || 'unknown', line: body.trim().slice(0, 120) });
      } else if (
        PYTHON_PASS_RE.test(body) &&
        (!currentFile || currentFile.endsWith('.py')) &&
        (inPythonFuncCtx || recentAddedPyDef)
      ) {
        stubHits.push({ file: currentFile || 'unknown', line: 'pass' });
      }
      continue;
    }
    if (rawLine.startsWith('-')) {
      const body = rawLine.slice(1);
      if (ASSERTION_STMT_RE.test(body)) {
        removedAssertions += 1;
      }
    }
  }

  if (skipHits.length > 0) {
    const files = Array.from(new Set(skipHits.map((h) => h.file)));
    warnings.push({
      type: 'test_skip_marker_added',
      count: skipHits.length,
      files,
      detail: `Added ${skipHits.length} test-skip/only marker(s) in ${files.join(', ')}`,
    });
  }

  if (removedAssertions >= 3 && addedAssertions === 0) {
    warnings.push({
      type: 'assertion_deletion_without_replacement',
      removed_assertions: removedAssertions,
      added_assertions: addedAssertions,
      detail: `Removed ${removedAssertions} assertion(s) without adding replacement assertions`,
    });
  }

  const hasTestChanges =
    addedTestBlocks > 0 ||
    addedAssertions > 0 ||
    Array.from(seenFiles).some((f) => TEST_FILE_PATH_RE.test(f));
  if (stubHits.length > 0 && !hasTestChanges) {
    const files = Array.from(new Set(stubHits.map((h) => h.file)));
    warnings.push({
      type: 'trivial_stub_return_added',
      count: stubHits.length,
      files,
      detail: `Added ${stubHits.length} trivial constant/stub return(s) (${stubHits.map((h) => h.line).slice(0, 3).join('; ')}) without accompanying tests`,
    });
  }

  return warnings;
}

function inspectCandidateDiff(manifest, changedFiles, trackedChanged, newUntracked, opts = {}) {
  const targetRoot = opts.targetRoot ? path.resolve(opts.targetRoot) : manifest.repo_root;
  const tracked = Array.isArray(trackedChanged) ? trackedChanged : [];
  const untracked = Array.isArray(newUntracked) ? newUntracked : [];

  let linesAdded = 0;
  let linesDeleted = 0;
  let diffBody = '';
  const touchedSymbols = new Set();

  if (tracked.length > 0) {
    const numRes = runGit(['diff', '--numstat', 'HEAD', '--', ...tracked], targetRoot);
    if (numRes.status === 0 && numRes.stdout) {
      for (const line of numRes.stdout.split(/\r?\n/)) {
        const m = line.match(/^(\d+|-)\t(\d+|-)\t/);
        if (!m) continue;
        if (m[1] !== '-') linesAdded += Number(m[1]);
        if (m[2] !== '-') linesDeleted += Number(m[2]);
      }
    }
    const diffRes = runGit(['diff', '-U3', 'HEAD', '--', ...tracked], targetRoot);
    if (diffRes.status === 0 && diffRes.stdout) {
      diffBody = diffRes.stdout;
      for (const line of diffBody.split(/\r?\n/)) {
        if (line.startsWith('@@')) {
          const ctx = line.replace(/^@@[^@]*@@\s*/, '').trim();
          if (ctx) touchedSymbols.add(ctx.slice(0, 120));
        } else if (/^[+-]\s*(?:async\s+)?(?:def|function|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.test(line)) {
          const sm = line.match(/^[+-]\s*(?:async\s+)?(?:def|function|class)\s+([A-Za-z_][A-Za-z0-9_]*)/);
          if (sm) touchedSymbols.add(sm[1]);
        }
      }
    }
  }

  let untrackedText = '';
  let untrackedSyntheticDiff = '';
  for (const rel of untracked) {
    const abs = path.resolve(targetRoot, rel);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        const content = fs.readFileSync(abs, 'utf8');
        const lines = content ? content.split(/\r?\n/) : [];
        linesAdded += lines.length;
        untrackedText += '\n' + content.slice(0, 20000);
        untrackedSyntheticDiff += `\n+++ b/${toPosix(rel)}\n` + lines.map((l) => `+${l}`).join('\n');
      }
    } catch {
      // ignore binary/unreadable
    }
  }

  const antiGamingWarnings = detectAntiGamingWarningsFromDiff(
    `${diffBody}\n${untrackedSyntheticDiff}`,
    changedFiles
  );

  return {
    changed_files: Array.isArray(changedFiles) ? changedFiles : [],
    lines_added: linesAdded,
    lines_deleted: linesDeleted,
    total_changed_lines: linesAdded + linesDeleted,
    touched_symbols: Array.from(touchedSymbols).slice(0, 20),
    diff_text: `${diffBody}\n${untrackedText}`,
    anti_gaming_warnings: antiGamingWarnings,
  };
}

const CLAIM_ID_STOPWORDS = new Set([
  'higher_is_better', 'lower_is_better', 'search_dev', 'confirm_dev', 'sealed_holdout',
  'guard_fail', 'guard_passed', 'guard_metrics', 'discard_noise', 'sim_memory',
  'rsi_gate', 'no_op', 'min_delta', 'confirm_min_delta', 'baseline_sha', 'incumbent_sha',
]);

const GENERIC_STEM_WORDS = new Set([
  'def', 'get', 'set', 'new', 'run', 'val', 'key', 'arg', 'tmp', 'var', 'let', 'fn', 'str', 'int', 'num',
]);

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function checkDiffClaimConsistency(description, diffInfo) {
  const warnings = [];
  const desc = String(description || '');
  const knobIdx = desc.indexOf('[Knob]');
  const knobText = knobIdx !== -1 ? desc.slice(knobIdx + 6).trim() : '';

  if (knobText) {
    const matches = knobText.match(/\b[A-Za-z_][A-Za-z0-9_]{3,}\b/g) || [];
    const codeIds = Array.from(new Set(matches.filter((tok) => {
      if (CLAIM_ID_STOPWORDS.has(tok) || CLAIM_ID_STOPWORDS.has(tok.toLowerCase())) return false;
      if (tok.includes('_')) return true;
      return /[a-z][A-Z]/.test(tok);
    })));
    const knobAssignments = new Map();
    const assignRe = /\b([A-Za-z_][A-Za-z0-9_]{3,})\s*=\s*(['"]?)([A-Za-z0-9_.-]+)\2/g;
    let am;
    while ((am = assignRe.exec(knobText)) !== null) {
      const k = am[1];
      const v = am[3];
      if (!knobAssignments.has(k)) knobAssignments.set(k, new Set());
      knobAssignments.get(k).add(v);
    }
    const haystack = `${diffInfo.diff_text || ''}\n${(diffInfo.changed_files || []).join(' ')}`;
    const isIdMatched = (id) => {
      if (haystack.includes(id)) return true;
      if (!id.includes('_')) return false;
      const assignedVals = knobAssignments.get(id);
      if (!assignedVals || assignedVals.size === 0) return false;
      const parts = id.split('_').filter(Boolean);
      const tail = parts.length > 1 ? parts[parts.length - 1] : '';
      if (!tail || tail.length < 3 || GENERIC_STEM_WORDS.has(tail.toLowerCase())) return false;
      if (!new RegExp(`\\b${escapeRegex(tail)}\\b`).test(haystack)) return false;
      for (const v of assignedVals) {
        if ((v.length >= 3 || /^[-+]?\d+(?:\.\d+)?$/.test(v)) && haystack.includes(v)) {
          return true;
        }
      }
      return false;
    };
    const missing = codeIds.filter((id) => !isIdMatched(id));
    if (missing.length > 0) {
      warnings.push({
        type: 'claim_diff_mismatch',
        missing_identifiers: missing,
        detail: `Knob claims identifier(s) not present in diff (${missing.join(', ')})`,
      });
    } else {
      const plusClauses = knobText.split(/\s+\+\s+/).map((s) => s.trim()).filter(Boolean);
      if (plusClauses.length >= 3 && diffInfo.total_changed_lines <= 2) {
        warnings.push({
          type: 'claim_diff_mismatch',
          missing_identifiers: [],
          detail: `Knob lists ${plusClauses.length} changes while diff only touches ${diffInfo.total_changed_lines} line(s)`,
        });
      }
    }
  }

  if (diffInfo.total_changed_lines > 150) {
    warnings.push({
      type: 'large_atomic_diff',
      total_changed_lines: diffInfo.total_changed_lines,
      detail: `Large candidate diff (${diffInfo.total_changed_lines} changed lines > 150); verify hypothesis atomicity`,
    });
  }

  return warnings;
}

function saveSim(simPath, sim) {
  writeJsonAtomic(simPath, sim);
}

function resolveProblemId(sim, rawId) {
  let cur = String(rawId || '').trim();
  const seen = new Set();
  const aliases = sim.aliases || {};
  while (cur && Object.prototype.hasOwnProperty.call(aliases, cur) && !seen.has(cur)) {
    seen.add(cur);
    cur = String(aliases[cur] || '').trim();
  }
  return cur;
}

function normalizeRootCause(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function deriveRootCauseName(problemName, description, predictedList) {
  if (problemName && String(problemName).trim()) {
    return String(problemName).replace(/\s+/g, ' ').trim();
  }
  const desc = String(description || '').trim();
  const hypMatch = desc.match(/\[Hypothesis\]\s*([^|\n]+)/i);
  if (hypMatch && hypMatch[1].trim()) {
    return hypMatch[1].replace(/\s+/g, ' ').trim();
  }
  if (Array.isArray(predictedList) && predictedList.length > 0) {
    return `target: ${predictedList.join(', ')}`;
  }
  return sanitizeTsvCell(desc).slice(0, 120) || 'unspecified-problem';
}

function extractDiagnosticsIndex(diag) {
  const buckets = new Map();
  let hasBucketList = false;
  const cases = new Map();
  let hasCases = false;

  if (diag && typeof diag === 'object') {
    if (Array.isArray(diag.top_error_buckets)) {
      hasBucketList = true;
      for (const item of diag.top_error_buckets) {
        if (!item || typeof item !== 'object') continue;
        const name = String(item.bucket ?? item.name ?? '').trim();
        if (!name) continue;
        const count = typeof item.count === 'number' && Number.isFinite(item.count) ? item.count : null;
        const share = typeof item.share === 'number' && Number.isFinite(item.share) ? item.share : null;
        const value = typeof item.value === 'number' && Number.isFinite(item.value) ? item.value : null;
        if (count === null && share === null && value === null) continue;
        buckets.set(name.toLowerCase(), { name, count, share, value });
      }
    }
    if (diag.case_outcomes && typeof diag.case_outcomes === 'object' && !Array.isArray(diag.case_outcomes)) {
      hasCases = true;
      for (const [rawKey, rawVal] of Object.entries(diag.case_outcomes)) {
        const key = String(rawKey).trim();
        if (!key) continue;
        let state = null;
        if (rawVal === true || String(rawVal).toLowerCase() === 'pass' || String(rawVal).toLowerCase() === 'passed') {
          state = 'pass';
        } else if (rawVal === false || String(rawVal).toLowerCase() === 'fail' || String(rawVal).toLowerCase() === 'failed') {
          state = 'fail';
        }
        if (state) cases.set(key.toLowerCase(), { name: key, state });
      }
    }
    if (Array.isArray(diag.passed_cases)) {
      hasCases = true;
      for (const c of diag.passed_cases) {
        const key = String(c || '').trim();
        if (key) cases.set(key.toLowerCase(), { name: key, state: 'pass' });
      }
    }
    if (Array.isArray(diag.failed_cases)) {
      hasCases = true;
      for (const c of diag.failed_cases) {
        const key = String(c || '').trim();
        if (key) cases.set(key.toLowerCase(), { name: key, state: 'fail' });
      }
    }
  }

  return { buckets, hasBucketList, cases, hasCases };
}

function pickBucketMetricPair(prevObj, currObj) {
  if (prevObj.count !== null && (!currObj || currObj.count !== null)) {
    return { before: prevObj.count, after: currObj ? currObj.count : 0 };
  }
  if (prevObj.share !== null && (!currObj || currObj.share !== null)) {
    return { before: prevObj.share, after: currObj ? currObj.share : 0 };
  }
  if (prevObj.value !== null && (!currObj || currObj.value !== null)) {
    return { before: prevObj.value, after: currObj ? currObj.value : 0 };
  }
  const before = prevObj.count ?? prevObj.share ?? prevObj.value;
  const after = currObj ? (currObj.count ?? currObj.share ?? currObj.value ?? 0) : 0;
  return { before, after };
}

function computePredictionOutcomes(predictedList, prevDiag, currDiag) {
  const uniquePred = Array.from(new Set((predictedList || []).map((x) => String(x || '').trim()).filter(Boolean)));
  if (!prevDiag || !currDiag) {
    return {
      outcome_basis: 'no-diagnostics',
      fixed: [],
      missed: [],
      unverified: uniquePred,
      regressed: [],
      bucket_deltas: {},
    };
  }

  const prevIdx = extractDiagnosticsIndex(prevDiag);
  const currIdx = extractDiagnosticsIndex(currDiag);
  const hasAnySignal =
    (prevIdx.hasBucketList && currIdx.hasBucketList) ||
    (prevIdx.hasCases && currIdx.hasCases);

  if (!hasAnySignal) {
    return {
      outcome_basis: 'no-diagnostics',
      fixed: [],
      missed: [],
      unverified: uniquePred,
      regressed: [],
      bucket_deltas: {},
    };
  }

  const fixed = [];
  const missed = [];
  const unverified = [];
  const bucketDeltas = {};

  for (const target of uniquePred) {
    const key = target.toLowerCase();
    if (currIdx.hasCases && prevIdx.hasCases && currIdx.cases.has(key)) {
      const currCase = currIdx.cases.get(key);
      const prevCase = prevIdx.cases.get(key);
      if (currCase.state === 'pass' && (!prevCase || prevCase.state !== 'pass')) {
        fixed.push(target);
      } else if (currCase.state === 'fail') {
        missed.push(target);
      } else {
        unverified.push(target);
      }
      continue;
    }

    if (prevIdx.hasBucketList && currIdx.hasBucketList && prevIdx.buckets.has(key)) {
      const prevBucket = prevIdx.buckets.get(key);
      const currBucket = currIdx.buckets.get(key) || null;
      const { before, after } = pickBucketMetricPair(prevBucket, currBucket);
      bucketDeltas[target] = {
        before,
        after,
        delta: Number((after - before).toFixed(6)),
        ...(currBucket ? {} : { inferred_zero: true }),
      };
      if (after < before) {
        fixed.push(target);
      } else {
        missed.push(target);
      }
      continue;
    }

    unverified.push(target);
  }

  const recordedKeys = new Set(Object.keys(bucketDeltas).map((k) => k.toLowerCase()));
  const regressedSet = new Set();
  if (prevIdx.hasCases && currIdx.hasCases) {
    for (const [key, currCase] of currIdx.cases.entries()) {
      const prevCase = prevIdx.cases.get(key);
      if (prevCase && prevCase.state === 'pass' && currCase.state === 'fail') {
        regressedSet.add(currCase.name);
      }
    }
  }
  if (prevIdx.hasBucketList && currIdx.hasBucketList) {
    for (const [key, prevBucket] of prevIdx.buckets.entries()) {
      const currBucket = currIdx.buckets.get(key) || null;
      if (!recordedKeys.has(key)) {
        const { before, after } = pickBucketMetricPair(prevBucket, currBucket);
        bucketDeltas[prevBucket.name] = {
          before,
          after,
          delta: Number((after - before).toFixed(6)),
          ...(currBucket ? {} : { inferred_zero: true }),
        };
        recordedKeys.add(key);
      }
    }
    for (const [key, currBucket] of currIdx.buckets.entries()) {
      const prevBucket = prevIdx.buckets.get(key);
      if (prevBucket) {
        const { before, after } = pickBucketMetricPair(prevBucket, currBucket);
        if (after > before) regressedSet.add(currBucket.name);
      } else {
        const currVal = currBucket.count ?? currBucket.share ?? currBucket.value ?? 0;
        if (!recordedKeys.has(key)) {
          bucketDeltas[currBucket.name] = {
            before: 0,
            after: currVal,
            delta: Number(currVal.toFixed(6)),
            newly_appeared: true,
          };
          recordedKeys.add(key);
        }
        if (currVal > 0) regressedSet.add(currBucket.name);
      }
    }
  }

  return {
    outcome_basis: 'diagnostics',
    fixed: Array.from(new Set(fixed)),
    missed: Array.from(new Set(missed)),
    unverified: Array.from(new Set(unverified)),
    regressed: Array.from(regressedSet),
    bucket_deltas: bucketDeltas,
  };
}

function computeVerifyFingerprint(manifest) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      verify_cmd: manifest.verify_cmd || '',
      protected_hashes: manifest.protected_hashes || {},
      ...(Object.keys(manifest.external_tool_hashes || {}).length > 0
        ? { external_tool_hashes: manifest.external_tool_hashes }
        : {}),
    }))
    .digest('hex')
    .slice(0, 16);
}

const DEAD_END_SIM_STATUSES = new Set(['discard', 'discard-noise', 'guard-fail', 'soft-hurt-fail', 'discard-local']);
const LOSER_SEVERITY = {
  'guard-fail': 4,
  'soft-hurt-fail': 3,
  discard: 2,
  'discard-noise': 1,
  'discard-local': 0,
};

function isZeroHitKeptAttempt(att) {
  return Boolean(
    att &&
    att.accepted === true &&
    Array.isArray(att.predicted) && att.predicted.length > 0 &&
    Array.isArray(att.fixed) && att.fixed.length === 0 &&
    Array.isArray(att.missed) && att.missed.length > 0
  );
}

function buildContrastPairs(rawSim, currentRunPosix, { maxPairs = 2 } = {}) {
  if (!rawSim || typeof rawSim !== 'object' || !Array.isArray(rawSim.problems)) return [];
  const normRun = toPosix(currentRunPosix).replace(/\/+$/, '');
  const winners = [];
  const losers = [];
  for (const p of rawSim.problems) {
    if (!p || typeof p !== 'object' || !Array.isArray(p.attempts)) continue;
    const pid = p.id !== undefined && p.id !== null ? String(p.id) : null;
    for (const a of p.attempts) {
      if (!a || typeof a !== 'object') continue;
      if (toPosix(a.run_dir).replace(/\/+$/, '') !== normRun) continue;
      const baseSha = typeof a.base_sha === 'string' && /^[0-9a-f]{12}$/i.test(a.base_sha.trim())
        ? a.base_sha.trim().toLowerCase()
        : null;
      if (!baseSha) continue;
      const axis = typeof a.axis === 'string' && a.axis.trim() ? a.axis.trim() : null;
      if (a.accepted === true && a.status === 'keep' && typeof a.delta === 'number' && Number.isFinite(a.delta) && a.delta > 0 && !isZeroHitKeptAttempt(a)) {
        winners.push({ problem_id: pid, problem_name: p.name || null, base_sha: baseSha, axis, att: a });
      } else if (a.accepted === false && DEAD_END_SIM_STATUSES.has(a.status)) {
        losers.push({ problem_id: pid, problem_name: p.name || null, base_sha: baseSha, axis, att: a });
      }
    }
  }
  const pairs = [];
  for (const w of winners) {
    for (const l of losers) {
      if (w.base_sha !== l.base_sha) continue;
      let matchBasis = null;
      if (w.axis && l.axis && w.axis === l.axis) {
        matchBasis = 'same_base_and_axis';
      } else if (!w.axis && !l.axis && w.problem_id && l.problem_id && w.problem_id === l.problem_id) {
        matchBasis = 'same_base_and_problem';
      } else {
        continue;
      }
      const sev = Object.prototype.hasOwnProperty.call(LOSER_SEVERITY, l.att.status)
        ? LOSER_SEVERITY[l.att.status]
        : 0;
      pairs.push({
        match_basis: matchBasis,
        base_sha: w.base_sha,
        axis: w.axis || null,
        title: sanitizeTsvCell(`${w.axis || w.problem_name || w.problem_id || 'contrast'}: keep vs ${l.att.status}`).slice(0, 80),
        applicability: `base_sha=${w.base_sha}${w.axis ? ` axis=${w.axis}` : ` problem=${w.problem_id}`}`,
        causal_rule: '<human + Check 7 required>',
        requires_check7_audit: true,
        winner: {
          round: w.att.round ?? null,
          delta: w.att.delta,
          what: String(w.att.what || '').slice(0, 120),
          commit: w.att.commit || null,
        },
        loser: {
          round: l.att.round ?? null,
          status: l.att.status,
          delta: l.att.delta ?? null,
          what: String(l.att.what || l.att.reason || '').slice(0, 120),
        },
        _sev: sev,
      });
    }
  }
  pairs.sort((a, b) => {
    const ba = a.match_basis === 'same_base_and_axis' ? 1 : 0;
    const bb = b.match_basis === 'same_base_and_axis' ? 1 : 0;
    if (ba !== bb) return bb - ba;
    if (b.winner.delta !== a.winner.delta) return b.winner.delta - a.winner.delta;
    if (b._sev !== a._sev) return b._sev - a._sev;
    return String(a.base_sha).localeCompare(String(b.base_sha));
  });
  return pairs.slice(0, Math.max(0, maxPairs)).map(({ _sev, ...rest }) => rest);
}

function buildContrastExcerpt(rawSim, currentRunPosix, maxChars = 400) {
  const pairs = buildContrastPairs(rawSim, currentRunPosix, { maxPairs: 2 });
  if (pairs.length === 0) return null;
  const compact = pairs.map((p) => ({
    b: p.base_sha.slice(0, 8),
    ax: p.axis || p.match_basis,
    wd: Number(p.winner.delta.toFixed(4)),
    ls: p.loser.status,
    ww: p.winner.what.slice(0, 50),
    lw: p.loser.what.slice(0, 50),
  }));
  let txt = JSON.stringify(compact);
  while (txt.length > maxChars && compact.length > 0) {
    compact.pop();
    txt = JSON.stringify(compact);
  }
  if (compact.length === 0) return null;
  return txt.length <= maxChars ? txt : txt.slice(0, Math.max(0, maxChars - 3)) + '...';
}

function recordSimAttempt(sim, params) {
  const {
    manifest,
    iteration,
    status,
    action,
    axis,
    baseSha,
    description,
    changedFiles,
    diffStats,
    consistencyWarnings,
    commitSha,
    metricBefore,
    metricAfter,
    delta,
    confirmMetric,
    problemId,
    problemName,
    predicted,
    competingHypothesis,
    abortIf,
    prevDiagnostics,
    currDiagnostics,
    nowIso,
  } = params;

  const outcomes = computePredictionOutcomes(predicted, prevDiagnostics, currDiagnostics);
  let targetProblem = null;
  let createdNew = false;

  const explicitId = problemId ? String(problemId).trim() : '';
  if (explicitId && explicitId.toLowerCase() !== 'new') {
    const resolvedId = resolveProblemId(sim, explicitId);
    targetProblem = (sim.problems || []).find((p) => p.id === resolvedId) || null;
    if (!targetProblem) {
      die(unknownProblemIdMessage(sim, explicitId));
    }
  } else {
    const candidateName = deriveRootCauseName(problemName, description, predicted);
    const normName = normalizeRootCause(candidateName);
    targetProblem = (sim.problems || []).find((p) => normalizeRootCause(p.name) === normName) || null;
    if (!targetProblem) {
      const nextNum = Number.isInteger(sim.next_id) && sim.next_id >= 1 ? sim.next_id : (sim.problems.length + 1);
      const newId = `P${nextNum}`;
      sim.next_id = nextNum + 1;
      targetProblem = {
        id: newId,
        name: candidateName,
        opened_round: iteration,
        opened_in_run: manifest.run_dir,
        attempts: [],
      };
      sim.problems.push(targetProblem);
      createdNew = true;
    }
  }

  const attempt = {
    round: iteration,
    run_dir: manifest.run_dir,
    status,
    accepted: status === 'keep',
    action: action || 'add',
    ...(baseSha ? { base_sha: String(baseSha).slice(0, 12).toLowerCase() } : {}),
    ...(axis ? { axis: String(axis).trim() } : {}),
    what: sanitizeTsvCell(description),
    files: Array.isArray(changedFiles) ? changedFiles : [],
    ...(diffStats ? { diff_stats: diffStats } : {}),
    ...(Array.isArray(consistencyWarnings) && consistencyWarnings.length > 0 ? { consistency_warnings: consistencyWarnings } : {}),
    commit: status === 'keep' ? commitSha : null,
    metric_before: metricBefore,
    metric_after: metricAfter,
    delta,
    confirm_metric: confirmMetric,
    guard_passed: status !== 'guard-fail',
    predicted: Array.from(new Set((predicted || []).map((x) => String(x || '').trim()).filter(Boolean))),
    ...(competingHypothesis ? { competing_hypothesis: sanitizeTsvCell(competingHypothesis) } : {}),
    ...(abortIf ? { abort_if: sanitizeTsvCell(abortIf) } : {}),
    fixed: outcomes.fixed,
    missed: outcomes.missed,
    unverified: outcomes.unverified,
    regressed: outcomes.regressed,
    outcome_basis: outcomes.outcome_basis,
    bucket_deltas: outcomes.bucket_deltas,
    provenance: {
      domain: manifest.module,
      dataset: manifest.dataset || 'default',
      policy: manifest.policy || 'unspecified',
      metric: manifest.metric,
      verify_sha: computeVerifyFingerprint(manifest),
    },
    timestamp: nowIso,
  };

  targetProblem.attempts = Array.isArray(targetProblem.attempts) ? targetProblem.attempts : [];
  targetProblem.attempts.push(attempt);
  sim.last_run_dir = manifest.run_dir;
  if (Array.isArray(manifest.scope)) sim.scope = [...manifest.scope];

  const totalAttempts = sim.problems.reduce((acc, p) => acc + ((p.attempts && p.attempts.length) || 0), 0);
  return {
    problem_id: targetProblem.id,
    problem_name: targetProblem.name,
    created_new: createdNew,
    outcome_basis: outcomes.outcome_basis,
    fixed: outcomes.fixed,
    missed: outcomes.missed,
    unverified: outcomes.unverified,
    regressed: outcomes.regressed,
    total_problems: sim.problems.length,
    total_attempts: totalAttempts,
    consolidation_recommended: sim.problems.length > 30 || totalAttempts > 60,
  };
}

function summarizeSimForAudit(sim, currentRunDir) {
  const problems = Array.isArray(sim?.problems) ? sim.problems : [];
  let totalAttempts = 0;
  let currentRunKept = 0;
  const zeroHitKept = [];
  const claimMismatchKept = [];
  const problemSummaries = [];

  for (const p of problems) {
    const attempts = Array.isArray(p.attempts) ? p.attempts : [];
    totalAttempts += attempts.length;
    let keptCount = 0;
    let fixedCount = 0;
    let missedCount = 0;
    let regressedCount = 0;
    for (const a of attempts) {
      if (a.accepted) keptCount += 1;
      fixedCount += (a.fixed || []).length;
      missedCount += (a.missed || []).length;
      regressedCount += (a.regressed || []).length;
      if (a.accepted && (!currentRunDir || a.run_dir === currentRunDir)) {
        if (!currentRunDir || a.run_dir === currentRunDir) currentRunKept += 1;
        if ((a.predicted || []).length > 0 && (a.fixed || []).length === 0 && (a.missed || []).length > 0) {
          zeroHitKept.push({
            problem_id: p.id,
            problem_name: p.name,
            round: a.round,
            commit: a.commit,
            predicted: a.predicted,
            missed: a.missed,
            delta: a.delta,
            what: a.what,
          });
        }
        const mismatches = (a.consistency_warnings || []).filter((w) => w && w.type === 'claim_diff_mismatch');
        if (mismatches.length > 0) {
          claimMismatchKept.push({
            problem_id: p.id,
            problem_name: p.name,
            round: a.round,
            commit: a.commit,
            warnings: mismatches,
            diff_stats: a.diff_stats || null,
            what: a.what,
          });
        }
      }
    }
    const latest = attempts.length > 0 ? attempts[attempts.length - 1] : null;
    problemSummaries.push({
      id: p.id,
      name: p.name,
      attempts_total: attempts.length,
      kept_count: keptCount,
      fixed_total: fixedCount,
      missed_total: missedCount,
      regressed_total: regressedCount,
      archived_rejected_count: p.archived_rejected_count || 0,
      latest_status: latest ? latest.status : 'none',
      latest_action: latest ? latest.action : '-',
    });
  }

  return {
    problems_count: problems.length,
    total_attempts: totalAttempts,
    carried_from: sim?.carried_from || null,
    aliases: sim?.aliases || {},
    current_run_kept_attempts: currentRunKept,
    zero_hit_kept_attempts: zeroHitKept,
    claim_mismatch_kept_attempts: claimMismatchKept,
    problems: problemSummaries,
  };
}

function formatSimAttemptLine(a) {
  const prov = a.provenance || {};
  const pred = (a.predicted || []).join(', ') || '-';
  const fixed = (a.fixed || []).join(', ') || '-';
  const missed = (a.missed || []).join(', ') || '-';
  const regr = (a.regressed || []).length ? ` regressed=[${a.regressed.join(', ')}]` : '';
  const unv = (a.unverified || []).length ? ` | unverified=[${a.unverified.join(', ')}]` : '';
  const files = (a.files || []).join(', ') || '-';
  const comp = a.competing_hypothesis ? ` [Competing: ${a.competing_hypothesis}]` : '';
  const abt = a.abort_if ? ` [Abort-If: ${a.abort_if}]` : '';
  return (
    `- **r${a.round}** [${a.status} / ${a.action || 'add'}] (${prov.dataset || 'default'} | ${prov.policy || 'unspecified'} | Δ=${a.delta ?? '-'}) ` +
    `files=\`${files}\` | pred=[${pred}] → fixed=[${fixed}] missed=[${missed}]${regr}${unv}${comp}${abt} — ${a.what}`
  );
}

function buildProblemAntiAmnesiaLine(problem) {
  const attempts = Array.isArray(problem.attempts) ? problem.attempts : [];
  const kept = attempts.filter((a) => a.accepted);
  const rejected = attempts.filter((a) => !a.accepted);
  const latest = attempts.length > 0 ? attempts[attempts.length - 1] : null;
  const statusLabel = latest ? latest.status : 'none';
  const fixedSet = new Set();
  const regressedSet = new Set();
  for (const a of attempts) {
    for (const f of (a.fixed || [])) fixedSet.add(f);
    for (const r of (a.regressed || [])) regressedSet.add(r);
  }
  const deadEnds = rejected.slice(-3).map((a) => {
    const shortWhat = sanitizeTsvCell(a.what || '').slice(0, 50);
    return `r${a.round}:${a.status}${shortWhat ? ` ${shortWhat}` : ''}`;
  });
  if (deadEnds.length === 0 && Array.isArray(problem.archived_rejected_notes) && problem.archived_rejected_notes.length > 0) {
    deadEnds.push(...problem.archived_rejected_notes.slice(-2).map((n) => sanitizeTsvCell(n).slice(0, 60)));
  }
  const archivedPart = problem.archived_rejected_count ? `, +${problem.archived_rejected_count} archived` : '';
  const parts = [
    `${problem.id}: ${statusLabel} (${kept.length}/${attempts.length} kept${archivedPart})`,
    `fixed=[${Array.from(fixedSet).join(', ') || '-'}]`,
  ];
  if (regressedSet.size > 0) {
    parts.push(`regressed=[${Array.from(regressedSet).join(', ')}]`);
  }
  parts.push(`dead-ends=[${deadEnds.join('; ') || '-'}]`);
  return parts.join(' | ');
}

function selectProblemAttemptsPreservingKept(attempts, currentRunDir, maxAttemptsPerProblem) {
  const cap = Math.max(1, maxAttemptsPerProblem);
  if (attempts.length <= cap) return attempts;
  const isCurrentKept = (a) => Boolean(a.accepted) && (!currentRunDir || a.run_dir === currentRunDir);
  const keptIdx = new Set();
  attempts.forEach((a, idx) => {
    if (isCurrentKept(a)) keptIdx.add(idx);
  });
  const remainingSlots = Math.max(0, cap - keptIdx.size);
  const otherIndices = [];
  for (let i = 0; i < attempts.length; i++) {
    if (!keptIdx.has(i)) otherIndices.push(i);
  }
  const keptOthers = remainingSlots > 0 ? otherIndices.slice(-remainingSlots) : [];
  const chosenIdx = new Set([...keptIdx, ...keptOthers]);
  return attempts.filter((_, idx) => chosenIdx.has(idx));
}

function renderSimMarkdownHeader(sim) {
  const lines = [];
  lines.push(`# Self-Improvement Memory — \`${sim?.module || 'module'}\``);
  if (sim?.carried_from) {
    const cf = sim.carried_from;
    lines.push(`- **Carried From**: \`${cf.source_sim || cf.source_run_dir || 'prior'}\` (${cf.source_module || '-'}) → \`${cf.into_run_dir || '-'}\` [dataset=\`${cf.into_dataset || 'default'}\`, policy=\`${cf.into_policy || 'unspecified'}\`]`);
  }
  const aliasEntries = Object.entries(sim?.aliases || {});
  if (aliasEntries.length > 0) {
    lines.push(`- **Merged Aliases**: ${aliasEntries.map(([k, v]) => `${k}→${v}`).join(', ')}`);
  }
  return lines;
}

function renderSimMarkdown(sim, maxAttemptsPerProblem = 6) {
  const problems = Array.isArray(sim?.problems) ? sim.problems : [];
  const lines = renderSimMarkdownHeader(sim);
  if (problems.length === 0) {
    lines.push('_No SIM problem entries recorded yet._');
    return lines.join('\n');
  }
  for (const p of problems) {
    lines.push('');
    lines.push(`## ${p.id}: ${p.name} (opened r${p.opened_round}${p.opened_in_run ? ` in ${p.opened_in_run}` : ''})`);
    if (p.archived_rejected_count) {
      lines.push(`- _Archived older rejected attempts_: ${p.archived_rejected_count}`);
    }
    const attempts = Array.isArray(p.attempts) ? p.attempts : [];
    const slice = attempts.slice(-Math.max(1, maxAttemptsPerProblem));
    if (slice.length < attempts.length) {
      lines.push(`- _Showing last ${slice.length} of ${attempts.length} attempts._`);
    }
    for (const a of slice) {
      lines.push(formatSimAttemptLine(a));
    }
  }
  return lines.join('\n');
}

function renderSimMarkdownIncremental(sim, problems, maxAttemptsPerProblem, { sinceRound = null, summaryOnly = false } = {}) {
  const lines = renderSimMarkdownHeader(sim);
  if (problems.length === 0) {
    lines.push('_No matching SIM problem entries._');
    return lines.join('\n');
  }
  for (const p of problems) {
    lines.push('');
    lines.push(`## ${p.id}: ${p.name} (opened r${p.opened_round}${p.opened_in_run ? ` in ${p.opened_in_run}` : ''})`);
    lines.push(buildProblemAntiAmnesiaLine(p));
    if (summaryOnly) continue;
    const attempts = Array.isArray(p.attempts) ? p.attempts : [];
    const filtered = sinceRound !== null
      ? attempts.filter((a) => Number(a.round) >= sinceRound)
      : attempts;
    const slice = filtered.slice(-Math.max(1, maxAttemptsPerProblem));
    if (slice.length === 0) {
      lines.push(`- _No attempts with round >= ${sinceRound}._`);
      continue;
    }
    if (slice.length < filtered.length) {
      lines.push(`- _Showing last ${slice.length} of ${filtered.length} matching attempts (round >= ${sinceRound ?? 0})._`);
    }
    for (const a of slice) {
      lines.push(formatSimAttemptLine(a));
    }
  }
  return lines.join('\n');
}

function renderSimMarkdownForCritic(sim, currentRunDir, maxAttemptsPerProblem = 6, maxSimChars = 12000) {
  const problems = Array.isArray(sim?.problems) ? sim.problems : [];
  const headerLines = renderSimMarkdownHeader(sim);
  if (problems.length === 0) {
    const emptyMd = [...headerLines, '_No SIM problem entries recorded yet._'].join('\n');
    return {
      markdown: emptyMd.length > maxSimChars ? emptyMd.slice(0, maxSimChars) : emptyMd,
      truncated: emptyMd.length > maxSimChars,
    };
  }

  const fullLines = [...headerLines];
  for (const p of problems) {
    fullLines.push('');
    fullLines.push(`## ${p.id}: ${p.name} (opened r${p.opened_round}${p.opened_in_run ? ` in ${p.opened_in_run}` : ''})`);
    if (p.archived_rejected_count) {
      fullLines.push(`- _Archived older rejected attempts_: ${p.archived_rejected_count}`);
    }
    const attempts = Array.isArray(p.attempts) ? p.attempts : [];
    const slice = selectProblemAttemptsPreservingKept(attempts, currentRunDir, maxAttemptsPerProblem);
    if (slice.length < attempts.length) {
      fullLines.push(`- _Showing ${slice.length} of ${attempts.length} attempts (all current-run kept preserved)._`);
    }
    for (const a of slice) {
      fullLines.push(formatSimAttemptLine(a));
    }
  }
  const fullMd = fullLines.join('\n');
  if (fullMd.length <= maxSimChars) {
    return { markdown: fullMd, truncated: false };
  }

  // Priority compaction: preserve problem headings + ALL current-run kept attempts before non-kept attempts.
  const keptLines = [...headerLines];
  for (const p of problems) {
    const attempts = Array.isArray(p.attempts) ? p.attempts : [];
    const currentKept = attempts.filter((a) => Boolean(a.accepted) && (!currentRunDir || a.run_dir === currentRunDir));
    keptLines.push('');
    keptLines.push(`## ${p.id}: ${p.name}`);
    keptLines.push(buildProblemAntiAmnesiaLine(p));
    for (const a of currentKept) {
      keptLines.push(formatSimAttemptLine(a));
    }
  }
  const keptMd = keptLines.join('\n');
  const truncMarker = '\n\n... [SIM TRUNCATED DUE TO SIZE] ...\n';
  if (keptMd.length > maxSimChars) {
    return {
      markdown: keptMd.slice(0, maxSimChars) + truncMarker,
      truncated: true,
    };
  }
  return {
    markdown: keptMd + truncMarker,
    truncated: true,
  };
}

function loadInitialUntracked(manifest) {
  if (manifest.initial_untracked_file && manifest.repo_root && manifest.run_dir) {
    const fp = path.resolve(manifest.repo_root, manifest.run_dir, manifest.initial_untracked_file);
    if (fs.existsSync(fp)) {
      try {
        const arr = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (Array.isArray(arr)) return new Set(arr.map(toPosix));
      } catch {
        // fall through to inline fallback
      }
    }
  }
  return new Set((manifest.initial_untracked || []).map(toPosix));
}

function detectOriginRepoRoot(repoRoot) {
  const gitDirRes = runGit(['rev-parse', '--git-dir'], repoRoot);
  const commonDirRes = runGit(['rev-parse', '--git-common-dir'], repoRoot);
  if (gitDirRes.status !== 0 || commonDirRes.status !== 0) return null;
  const gitDirAbs = realpathSafe(path.resolve(repoRoot, gitDirRes.stdout.trim()));
  const commonDirAbs = realpathSafe(path.resolve(repoRoot, commonDirRes.stdout.trim()));
  if (gitDirAbs === commonDirAbs) return null;
  return realpathSafe(path.dirname(commonDirAbs));
}

function worktreeRegistryPath(originRepoRoot) {
  return path.join(originRepoRoot, 'autoresearch', '.worktree-runs.json');
}

function registerWorktreeRun(originRepoRoot, runDirAbs, repoRoot) {
  if (!originRepoRoot) return;
  try {
    const regPath = worktreeRegistryPath(originRepoRoot);
    withFileLock(`${regPath}.lock`, () => {
      let entries = [];
      if (fs.existsSync(regPath)) {
        let parsed;
        try {
          parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
        } catch (err) {
          console.error(`rsi-gate warning: corrupt .worktree-runs.json preserved (fail-closed): ${regPath}: ${err?.message || err}`);
          return;
        }
        if (!Array.isArray(parsed)) {
          console.error(`rsi-gate warning: non-array .worktree-runs.json preserved (fail-closed): ${regPath}`);
          return;
        }
        entries = parsed;
      }
      const targetNorm = realpathSafe(runDirAbs);
      entries = entries.filter((e) => e && typeof e.run_dir_abs === 'string' && realpathSafe(e.run_dir_abs) !== targetNorm && fs.existsSync(e.run_dir_abs));
      entries.push({
        run_dir_abs: targetNorm,
        repo_root: realpathSafe(repoRoot),
        created_at: new Date().toISOString(),
      });
      writeJsonAtomic(regPath, entries);
    }, { label: 'worktree-registry' });
  } catch {
    // non-fatal
  }
}

function unregisterWorktreeRun(originRepoRoot, runDirAbs) {
  if (!originRepoRoot) return;
  try {
    const regPath = worktreeRegistryPath(originRepoRoot);
    if (!fs.existsSync(regPath)) return;
    withFileLock(`${regPath}.lock`, () => {
      if (!fs.existsSync(regPath)) return;
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      } catch (err) {
        console.error(`rsi-gate warning: corrupt .worktree-runs.json preserved (fail-closed): ${regPath}: ${err?.message || err}`);
        return;
      }
      if (!Array.isArray(parsed)) {
        console.error(`rsi-gate warning: non-array .worktree-runs.json preserved (fail-closed): ${regPath}`);
        return;
      }
      const targetNorm = realpathSafe(runDirAbs);
      const remaining = parsed.filter((e) => e && typeof e.run_dir_abs === 'string' && realpathSafe(e.run_dir_abs) !== targetNorm && fs.existsSync(e.run_dir_abs));
      if (remaining.length === 0) {
        fs.rmSync(regPath, { force: true });
      } else {
        writeJsonAtomic(regPath, remaining);
      }
    }, { label: 'worktree-registry' });
  } catch {
    // non-fatal
  }
}

function verifyManifestHashes(manifest, opts = {}) {
  const repoRoot = manifest.repo_root;
  const targetRoot = opts.targetRoot ? path.resolve(opts.targetRoot) : repoRoot;
  const skipPaths = opts.skipPaths instanceof Set ? opts.skipPaths : null;
  const tampered = [];
  for (const [relPath, expectedSha] of Object.entries(manifest.protected_hashes || {})) {
    const normRel = toPosix(relPath);
    if (skipPaths && (skipPaths.has(relPath) || skipPaths.has(normRel))) continue;
    const absPath = path.resolve(targetRoot, relPath);
    const actual = sha256File(absPath);
    if (actual !== expectedSha) {
      tampered.push({ path: relPath, expected: expectedSha, actual });
    }
  }
  for (const [absPosix, expectedSha] of Object.entries(manifest.external_tool_hashes || {})) {
    const actual = sha256File(absPosix);
    if (actual !== expectedSha) {
      tampered.push({ path: absPosix, expected: expectedSha, actual, external: true });
    }
  }
  if (repoRoot && manifest.run_dir) {
    for (const spec of SNAPSHOT_TX_SPECS) {
      const expectedSha = manifest[spec.shaKey];
      if (!expectedSha) continue;
      const itemsRel = toPosix(path.join(manifest.run_dir, spec.file));
      const itemsAbs = path.resolve(repoRoot, itemsRel);
      const actualItemsSha = sha256File(itemsAbs);
      if (actualItemsSha !== expectedSha) {
        tampered.push({ path: itemsRel, expected: expectedSha, actual: actualItemsSha });
      }
    }
    for (const txKey of PENDING_TX_KEYS) {
      if (manifest[txKey] != null) {
        tampered.push({
          path: toPosix(path.join(manifest.run_dir, 'rsi-manifest.json')),
          expected: null,
          actual: txKey === 'pending_items_tx' ? 'pending-tx-unrecovered' : `${txKey}-unrecovered`,
        });
      }
    }
  }
  return tampered;
}

/**
 * Deterministically hash the full contents of all tracked + untracked files
 * matching `scopeGlobs` (no 20,000-char slice truncation).
 */
function computeScopeFilesHash(repoRoot, scopeGlobs, runDirRel, opts = {}) {
  const res = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: repoRoot,
    encoding: 'buffer',
    maxBuffer: 20 * 1024 * 1024,
    env: buildSanitizedSubprocessEnv(process.env),
  });
  if (res.status !== 0) {
    throw new Error(`git ls-files failed: ${(res.stderr || '').toString('utf8').trim()}`);
  }
  const buf = res.stdout || Buffer.alloc(0);
  const candidates = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      const raw = buf.subarray(start, i).toString('utf8');
      start = i + 1;
      const rel = toPosix(raw);
      if (!rel || isIgnoredMetaPath(rel, runDirRel, opts)) continue;
      if (!matchesAnyGlob(rel, scopeGlobs)) continue;
      const abs = path.resolve(repoRoot, rel);
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          candidates.push(rel);
        }
      } catch {
        // ignore unreadable
      }
    }
  }
  const uniqueSorted = Array.from(new Set(candidates)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = crypto.createHash('sha256');
  for (const rel of uniqueSorted) {
    const abs = path.resolve(repoRoot, rel);
    const content = fs.readFileSync(abs);
    hash.update(`${rel}\0${content.length}\0`);
    hash.update(content);
  }
  return {
    scope_hash: hash.digest('hex'),
    file_count: uniqueSorted.length,
  };
}

function seenHashesPathForRun(runDirAbs) {
  return path.join(runDirAbs, 'seen-hashes.json');
}

function loadSeenHashes(runDirAbs) {
  const fp = seenHashesPathForRun(runDirAbs);
  if (!fs.existsSync(fp)) return { version: '1.0.0', entries: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (parsed && Array.isArray(parsed.entries)) {
      return { version: parsed.version || '1.0.0', entries: parsed.entries };
    }
    if (Array.isArray(parsed)) {
      return { version: '1.0.0', entries: parsed };
    }
  } catch {
    // ignore corrupt/empty sidecar and start clean
  }
  return { version: '1.0.0', entries: [] };
}

function recordSeenHash(runDirAbs, entry) {
  const data = loadSeenHashes(runDirAbs);
  const filtered = data.entries.filter(
    (e) => !(e && e.base_sha === entry.base_sha && e.scope_hash === entry.scope_hash)
  );
  filtered.push(entry);
  data.entries = filtered;
  const fp = seenHashesPathForRun(runDirAbs);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmpPath = `${fp}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, fp);
}

function computeScopeCheck(manifest, opts = {}) {
  const repoRoot = manifest.repo_root;
  const targetRoot = opts.targetRoot ? path.resolve(opts.targetRoot) : repoRoot;
  const isCleanTarget = realpathSafe(targetRoot) !== realpathSafe(repoRoot);
  const runDirRel = toPosix(manifest.run_dir);
  const initialUntracked = isCleanTarget ? new Set() : loadInitialUntracked(manifest);
  const initialDirty = isCleanTarget ? {} : (manifest.initial_tracked_dirty || {});
  const metaOpts = { repoRoot: targetRoot, manifest };
  const extraInitialUntracked = opts.extraInitialUntracked instanceof Set ? opts.extraInitialUntracked : null;
  const fromShaFiles = opts.fromShaFiles instanceof Set ? opts.fromShaFiles : null;

  const tamperedFiles = verifyManifestHashes(manifest, {
    targetRoot,
    skipPaths: opts.skipProtectedPaths instanceof Set ? opts.skipProtectedPaths : null,
  });

  const st = gitStatusPorcelain(targetRoot);
  const trackedChanged = st.trackedChanged.filter((f) => {
    if (isIgnoredMetaPath(f, runDirRel, metaOpts)) return false;
    if (Object.prototype.hasOwnProperty.call(initialDirty, f)) {
      const currentSha = sha256File(path.resolve(targetRoot, f));
      if (currentSha === initialDirty[f]) return false;
    }
    return true;
  });
  const newUntracked = st.untracked.filter((f) => {
    const norm = toPosix(f);
    if (isIgnoredMetaPath(norm, runDirRel, metaOpts) || initialUntracked.has(norm)) return false;
    if (extraInitialUntracked && extraInitialUntracked.has(norm) && !(fromShaFiles && fromShaFiles.has(norm))) {
      return false;
    }
    return true;
  });
  const changedFiles = Array.from(new Set([...trackedChanged, ...newUntracked]));

  const violations = [];
  for (const f of changedFiles) {
    if (Object.prototype.hasOwnProperty.call(manifest.protected_hashes || {}, f)) {
      if (!tamperedFiles.some((t) => t.path === f)) {
        tamperedFiles.push({
          path: f,
          expected: manifest.protected_hashes[f],
          actual: sha256File(path.resolve(targetRoot, f)),
        });
      }
      continue;
    }
    if (matchesHoldout(f, manifest.holdout_patterns)) {
      violations.push({ path: f, reason: 'holdout-protected' });
      continue;
    }
    if (!matchesAnyGlob(f, manifest.scope)) {
      violations.push({ path: f, reason: 'outside-scope' });
    }
  }

  let status = 'ok';
  if (tamperedFiles.length > 0) status = 'verifier-tampered';
  else if (violations.length > 0) status = 'scope-violation';

  return {
    ok: status === 'ok',
    status,
    changed_files: changedFiles,
    tracked_changed: trackedChanged,
    new_untracked: newUntracked,
    violations,
    tampered_files: tamperedFiles,
  };
}

function performRollback(manifest, opts = {}) {
  if (opts.cleanEvalWtPath) {
    const rmRes = safeRemoveEvalWorktree(opts.cleanEvalWtPath, manifest.repo_root, { runGit });
    return {
      ok: true,
      clean_eval_removed: true,
      path: rmRes.path,
      unlinked: rmRes.unlinked,
      reverted_tracked: [],
      removed_untracked: [],
      skipped_preexisting_dirty: [],
    };
  }
  const repoRoot = opts.targetRoot ? path.resolve(opts.targetRoot) : manifest.repo_root;
  const isCleanTarget = realpathSafe(repoRoot) !== realpathSafe(manifest.repo_root);
  const runDirRel = toPosix(manifest.run_dir);
  const initialUntracked = isCleanTarget ? new Set() : loadInitialUntracked(manifest);
  const initialDirty = isCleanTarget ? {} : (manifest.initial_tracked_dirty || {});
  const metaOpts = { repoRoot, manifest };
  const preserveUntracked = opts.preserveUntracked instanceof Set ? opts.preserveUntracked : null;
  const st = gitStatusPorcelain(repoRoot);

  const skippedPreexistingDirty = [];
  const trackedToRevert = st.trackedChanged.filter((f) => {
    if (isIgnoredMetaPath(f, runDirRel, metaOpts)) return false;
    if (Object.prototype.hasOwnProperty.call(initialDirty, f)) {
      skippedPreexistingDirty.push(f);
      return false;
    }
    return true;
  });
  const untrackedToRemove = st.untracked.filter((f) => {
    const norm = toPosix(f);
    if (isIgnoredMetaPath(norm, runDirRel, metaOpts) || initialUntracked.has(norm)) return false;
    if (preserveUntracked && preserveUntracked.has(norm)) return false;
    return true;
  });

  if (trackedToRevert.length > 0) {
    runGit(['reset', 'HEAD', '--', ...trackedToRevert], repoRoot);
    const co = runGit(['checkout', '--', ...trackedToRevert], repoRoot);
    if (co.status !== 0) {
      throw new Error(`git checkout rollback failed: ${(co.stderr || '').trim()}`);
    }
  }

  for (const rel of untrackedToRemove) {
    const abs = path.resolve(repoRoot, rel);
    fs.rmSync(abs, { recursive: true, force: true });
  }

  return {
    ok: true,
    reverted_tracked: trackedToRevert,
    removed_untracked: untrackedToRemove,
    skipped_preexisting_dirty: skippedPreexistingDirty,
  };
}

function cmdInit(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'init',
    repeatableKeys: ['scope', 'guard-metric', 'protect', 'holdout', 'confirm-seeds', 'pareto-metric', 'legacy-scope'],
    allowedKeys: [
      'run-dir', 'goal', 'module', 'tier', 'scope', 'metric', 'direction',
      'objective', 'pareto-metric',
      'min-delta', 'confirm-min-delta', 'verify', 'confirm', 'confirm-seeds',
      'guard', 'guard-metric', 'protect', 'holdout', 'holdout-cmd', 'holdout-id', 'dataset',
      'policy', 'carry-sim', 'timeout', 'confirm-timeout', 'iterations', 'allow-dirty',
      'no-fork', 'fork-after', 'early-stop-after', 'post-fork-stop-after', 'max-fork-rounds',
      'execution-mode', 'serial-reason', 'bootstrap-ci', 'bootstrap-alpha', 'smoke-cmd',
      'eval-audit', 'eval-audit-profile', 'eval-audit-repeats',
      'dev-split', 'confirm-split', 'legacy-scope', 'outcome-contract',
      'soft-hurt-mode', 'soft-hurt-max-count', 'soft-hurt-margin', 'soft-hurt-noise-floor',
      'soft-hurt-repair-max', 'soft-hurt-scale',
    ],
  });
  if (flags.help) {
    printHelp('init');
    process.exit(0);
  }
  if (!flags['run-dir']) die('--run-dir is required');
  if (!flags.goal) die('--goal is required');
  if (!flags.metric) die('--metric is required');
  if (!flags.verify) die('--verify is required');

  const scope = splitListValues(flags.scope, ',');
  if (scope.length === 0) die('At least one --scope glob is required');

  const direction = flags.direction || 'higher_is_better';
  if (!['higher_is_better', 'lower_is_better'].includes(direction)) {
    die(`Invalid --direction: ${direction}`);
  }
  const objectiveMode = flags.objective !== undefined ? String(flags.objective).trim().toLowerCase() : 'scalar';
  if (!['scalar', 'pareto'].includes(objectiveMode)) {
    die(`Invalid --objective: ${flags.objective} (must be scalar or pareto)`, 64);
  }
  let paretoObjectives = null;
  if (objectiveMode === 'pareto') {
    try {
      const rawParetoSpecs = splitListValues(flags['pareto-metric'], ',');
      paretoObjectives = normalizeObjectiveSpecs(flags.metric, direction, rawParetoSpecs);
    } catch (err) {
      die(err.message, 64);
    }
  } else if (flags['pareto-metric'] && flags['pareto-metric'].length > 0) {
    die('--pareto-metric requires --objective pareto', 64);
  }

  const tier = flags.tier || 'L2_GATED';
  if (!['L1_AUTO', 'L2_GATED'].includes(tier)) {
    die(`Invalid --tier: ${tier} (must be L1_AUTO or L2_GATED)`);
  }

  const validExecutionModes = [
    'swarm',
    'auto-serial',
    'user-serial',
    'host-fallback',
    'multi-track-sharded',
    'unspecified',
  ];
  const executionMode = flags['execution-mode']
    ? String(flags['execution-mode']).trim()
    : 'unspecified';
  if (!validExecutionModes.includes(executionMode)) {
    die(
      `Invalid --execution-mode: ${executionMode} (must be one of ${validExecutionModes.join(', ')})`
    );
  }
  let confirmTimeoutSec = null;
  if (flags['confirm-timeout'] !== undefined) {
    const rawCt = Number(flags['confirm-timeout']);
    if (!Number.isInteger(rawCt) || rawCt <= 0) {
      die(`Invalid --confirm-timeout: ${flags['confirm-timeout']} (must be a positive integer)`);
    }
    confirmTimeoutSec = rawCt;
  }
  const serialReason = flags['serial-reason'] !== undefined
    ? String(flags['serial-reason']).trim()
    : null;
  if (executionMode === 'auto-serial' && !serialReason) {
    die('--serial-reason is required when --execution-mode is auto-serial');
  }

  let bootstrapAlpha = 0.05;
  if (flags['bootstrap-alpha'] !== undefined) {
    const parsedAlpha = Number(flags['bootstrap-alpha']);
    if (!Number.isFinite(parsedAlpha) || parsedAlpha <= 0 || parsedAlpha >= 1) {
      die(`Invalid --bootstrap-alpha: ${flags['bootstrap-alpha']} (must be in (0, 1))`);
    }
    bootstrapAlpha = parsedAlpha;
  }
  const bootstrapCi = Boolean(flags['bootstrap-ci']);
  const softHurtMode = flags['soft-hurt-mode'] !== undefined
    ? String(flags['soft-hurt-mode']).trim().toLowerCase()
    : 'observe';
  if (!['off', 'observe', 'enforce'].includes(softHurtMode)) {
    die(`Invalid --soft-hurt-mode: ${flags['soft-hurt-mode']} (must be off|observe|enforce)`, 64);
  }
  let softHurtMaxCount = null;
  if (flags['soft-hurt-max-count'] !== undefined) {
    const rawMc = Number(flags['soft-hurt-max-count']);
    if (!Number.isInteger(rawMc) || rawMc < 0) {
      die(`Invalid --soft-hurt-max-count: ${flags['soft-hurt-max-count']} (must be an integer >= 0)`, 64);
    }
    softHurtMaxCount = rawMc;
  }
  let softHurtMargin = 0;
  if (flags['soft-hurt-margin'] !== undefined) {
    const rawMargin = Number(flags['soft-hurt-margin']);
    if (!Number.isFinite(rawMargin) || rawMargin < 0) {
      die(`Invalid --soft-hurt-margin: ${flags['soft-hurt-margin']} (must be a finite number >= 0)`, 64);
    }
    softHurtMargin = rawMargin;
  }
  const softHurtNoiseFloor = flags['soft-hurt-noise-floor'] !== undefined
    ? (() => {
        const rawNf = Number(flags['soft-hurt-noise-floor']);
        if (!Number.isFinite(rawNf) || rawNf < 0) {
          die(`Invalid --soft-hurt-noise-floor: ${flags['soft-hurt-noise-floor']} (must be a finite number >= 0)`, 64);
        }
        return rawNf;
      })()
    : 0;
  let softHurtRepairMax = 3;
  if (flags['soft-hurt-repair-max'] !== undefined) {
    const rawRm = Number(flags['soft-hurt-repair-max']);
    if (!Number.isInteger(rawRm) || rawRm < 0) {
      die(`Invalid --soft-hurt-repair-max: ${flags['soft-hurt-repair-max']} (must be an integer >= 0)`, 64);
    }
    softHurtRepairMax = rawRm;
  }
  const softHurtScale = flags['soft-hurt-scale'] !== undefined
    ? parseSoftHurtScale(flags['soft-hurt-scale'])
    : null;
  const smokeCmd = flags['smoke-cmd'] !== undefined ? String(flags['smoke-cmd']).trim() : null;
  if (flags['smoke-cmd'] !== undefined && !smokeCmd) {
    die('--smoke-cmd cannot be empty');
  }

  const maxIterations = Number(flags.iterations ?? 20);
  const isSingleFileScope = scope.length === 1 && !/[*?[\]{}]/.test(scope[0]);
  let autoScale = { eligible: false, reason: null };
  if (Number.isFinite(maxIterations) && maxIterations <= 5) {
    autoScale = { eligible: true, reason: 'iterations <= 5' };
  } else if (isSingleFileScope && Number.isFinite(maxIterations) && maxIterations <= 8) {
    autoScale = {
      eligible: true,
      reason: 'single-file scope with iterations <= 8 (apply auto-serial if Verify < 60s)',
    };
  }

  const cwd = process.cwd();
  const topRes = runGit(['rev-parse', '--show-toplevel'], cwd);
  if (topRes.status !== 0) die('Current directory is not inside a git repository');
  const repoRoot = realpathSafe(topRes.stdout.trim());
  const originRepoRoot = detectOriginRepoRoot(repoRoot);

  const shaRes = runGit(['rev-parse', 'HEAD'], repoRoot);
  if (shaRes.status !== 0) die('Repository has no commits (HEAD unresolvable)');
  const baselineSha = shaRes.stdout.trim();

  const brRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
  const branch = brRes.status === 0 ? brRes.stdout.trim() : 'HEAD';

  const evalAuditEnabled = Boolean(flags['eval-audit']);
  const evalAuditProfile = flags['eval-audit-profile'] !== undefined
    ? String(flags['eval-audit-profile']).trim().toLowerCase()
    : 'strict';
  if (!['strict', 'explore'].includes(evalAuditProfile)) {
    die(`Invalid --eval-audit-profile: ${flags['eval-audit-profile']} (must be strict or explore)`, 64);
  }
  let evalAuditRepeats = evalAuditProfile === 'explore' ? 1 : EVAL_AUDIT_DEFAULT_REPEATS;
  if (flags['eval-audit-repeats'] !== undefined) {
    const rawR = Number(flags['eval-audit-repeats']);
    if (!Number.isInteger(rawR) || rawR < 1 || rawR > EVAL_AUDIT_MAX_REPEATS) {
      die(`Invalid --eval-audit-repeats: ${flags['eval-audit-repeats']} (must be integer 1..${EVAL_AUDIT_MAX_REPEATS})`, 64);
    }
    evalAuditRepeats = rawR;
  }

  let evalAuditSummary = null;
  let evalAuditPayload = null;
  let evalAuditConfig = null;
  let evalAuditTimeoutWarning = null;
  const guardMetricRules = splitListValues(flags['guard-metric'], ';');
  const holdoutPatterns = splitListValues(flags.holdout, ',');
  const legacyScope = splitListValues(flags['legacy-scope'], ',');
  const initRunDirCandidate = realpathSafe(path.resolve(cwd, flags['run-dir']));
  const initContractPath = flags['outcome-contract']
    ? (path.isAbsolute(String(flags['outcome-contract'])) ? String(flags['outcome-contract']) : path.resolve(repoRoot, String(flags['outcome-contract'])))
    : (fs.existsSync(contractPathForRun(initRunDirCandidate)) ? contractPathForRun(initRunDirCandidate) : null);
  const manifestTimeoutSec = Number(flags.timeout ?? 300);

  if (evalAuditEnabled) {
    const auditedTimeoutSec = Math.min(300, Math.max(1, Number(flags.timeout ?? 60)));
    evalAuditConfig = {
      profile: evalAuditProfile,
      repeats: evalAuditRepeats,
      timeout_sec: auditedTimeoutSec,
      legacy_scope: legacyScope,
      outcome_contract_path: initContractPath ? toPosix(path.relative(repoRoot, initContractPath)) : null,
      dev_split: flags['dev-split'] ? String(flags['dev-split']) : null,
      confirm_split: flags['confirm-split'] ? String(flags['confirm-split']) : null,
    };
    let reusedCheck6Receipt = null;
    if (initContractPath && !flags['dev-split'] && !flags['confirm-split']) {
      const cLoaded = loadContract(initContractPath);
      const eaDoc = loadEvalAuditDoc(initRunDirCandidate);
      if (cLoaded.exists && !cLoaded.corrupt && eaDoc) {
        const initCmds = [
          ['verify', flags.verify],
          ['confirm', flags.confirm || null],
          ['guard', flags.guard || null],
          ['smoke-cmd', smokeCmd],
        ].filter(([, v]) => Boolean(v));
        const initCmdHashes = computeCommandHashes({
          verify: flags.verify,
          confirm: flags.confirm || null,
          guard: flags.guard || null,
          smoke: smokeCmd,
        });
        const repoRefs = new Set();
        const extRefs = new Set();
        for (const [, cmdVal] of initCmds) {
          const r = extractCommandFileRefs(cmdVal, repoRoot);
          for (const rf of r.repoFiles) repoRefs.add(toPosix(rf));
          for (const ef of r.externalFiles) extRefs.add(toPosix(ef));
        }
        const scriptHashes = { repoFiles: {}, externalFiles: {} };
        for (const rel of Array.from(repoRefs).sort()) {
          const h = sha256FileChunked(path.resolve(repoRoot, rel));
          if (h) scriptHashes.repoFiles[rel] = h;
        }
        for (const ep of Array.from(extRefs).sort()) {
          const h = sha256FileChunked(ep);
          if (h) scriptHashes.externalFiles[ep] = h;
        }
        const vr = verifyReusableCheck6Receipt({
          repoRoot,
          evalAuditDoc: eaDoc,
          contract: cLoaded.contract,
          commandHashes: initCmdHashes,
          evaluatorScriptHashes: scriptHashes,
          devSplitPath: evalAuditConfig.dev_split,
          confirmSplitPath: evalAuditConfig.confirm_split,
        });
        if (vr.ok) reusedCheck6Receipt = vr.receipt;
      }
    } else if (initContractPath && (flags['dev-split'] || flags['confirm-split'])) {
      const cLoaded = loadContract(initContractPath);
      const eaDoc = loadEvalAuditDoc(initRunDirCandidate);
      if (cLoaded.exists && !cLoaded.corrupt && eaDoc && cLoaded.contract?.split_hashes?.holdout) {
        const initCmds = [
          ['verify', flags.verify],
          ['confirm', flags.confirm || null],
          ['guard', flags.guard || null],
          ['smoke-cmd', smokeCmd],
        ].filter(([, v]) => Boolean(v));
        const initCmdHashes = computeCommandHashes({
          verify: flags.verify,
          confirm: flags.confirm || null,
          guard: flags.guard || null,
          smoke: smokeCmd,
        });
        const repoRefs = new Set();
        const extRefs = new Set();
        for (const [, cmdVal] of initCmds) {
          const r = extractCommandFileRefs(cmdVal, repoRoot);
          for (const rf of r.repoFiles) repoRefs.add(toPosix(rf));
          for (const ef of r.externalFiles) extRefs.add(toPosix(ef));
        }
        const scriptHashes = { repoFiles: {}, externalFiles: {} };
        for (const rel of Array.from(repoRefs).sort()) {
          const h = sha256FileChunked(path.resolve(repoRoot, rel));
          if (h) scriptHashes.repoFiles[rel] = h;
        }
        for (const ep of Array.from(extRefs).sort()) {
          const h = sha256FileChunked(ep);
          if (h) scriptHashes.externalFiles[ep] = h;
        }
        const vr = verifyReusableCheck6Receipt({
          repoRoot,
          evalAuditDoc: eaDoc,
          contract: cLoaded.contract,
          commandHashes: initCmdHashes,
          evaluatorScriptHashes: scriptHashes,
          devSplitPath: evalAuditConfig.dev_split,
          confirmSplitPath: evalAuditConfig.confirm_split,
        });
        if (vr.ok) reusedCheck6Receipt = vr.receipt;
      }
    }
    const auditRes = runEvalAudit(
      {
        repoRoot,
        profile: evalAuditProfile,
        verifyCmd: flags.verify,
        confirmCmd: flags.confirm || null,
        guardCmd: flags.guard || null,
        guardMetricRules,
        scope,
        legacyScope,
        outcomeContractPath: initContractPath,
        metric: flags.metric,
        direction,
        objectiveMode,
        paretoObjectives,
        smokeCmd,
        repeats: evalAuditRepeats,
        devSplit: reusedCheck6Receipt ? null : (flags['dev-split'] || null),
        confirmSplit: reusedCheck6Receipt ? null : (flags['confirm-split'] || null),
        reusedCheck6Receipt,
        holdoutPatterns,
        timeoutSec: auditedTimeoutSec,
        inProcess: true,
        persist: false,
      },
      {
        screenCommandJs,
        extractCommandFileRefs,
        matchesAnyGlob,
        matchesHoldout,
        gitStatusPorcelain,
        isTransientCachePath,
        runShellCmd,
        parseEvalOutput,
        extractItemScoresFromDiagnostics,
      }
    );
    if (auditRes.exitCode !== 0) {
      emitJson({
        ok: false,
        reason: 'eval_audit_failed',
        eval_audit: auditRes.payload,
      });
      process.exit(3);
    }
    evalAuditPayload = auditRes.payload;
    evalAuditSummary = auditRes.payload.summary;
    if (manifestTimeoutSec > auditedTimeoutSec) {
      evalAuditTimeoutWarning = `manifest.timeout_sec (${manifestTimeoutSec}s) exceeds eval-audit timeout (${auditedTimeoutSec}s); consider aligning --timeout.`;
    }
  }

  let verifierSmoke = null;
  if (smokeCmd && !evalAuditEnabled) {
    const scrSmoke = screenCommandJs(smokeCmd);
    if (!scrSmoke.ok) {
      die(`Refused unsafe --smoke-cmd command (${scrSmoke.reason}): ${smokeCmd}`);
    }
    const preSt = gitStatusPorcelain(repoRoot);
    const preTrackedSorted = [...preSt.trackedChanged].sort();
    const preTrackedHashes = {};
    for (const f of preTrackedSorted) {
      preTrackedHashes[f] = sha256File(path.resolve(repoRoot, f));
    }
    const preUntracked = [...preSt.untracked].sort();
    const smokeRun = runShellCmd(smokeCmd, repoRoot, Number(flags.timeout ?? 300));
    if (smokeRun.status !== 0 || smokeRun.timedOut) {
      die(`--smoke-cmd failed before init (exit=${smokeRun.status}, timed_out=${smokeRun.timedOut}): ${(smokeRun.stderr || smokeRun.stdout || '').trim().slice(-600)}`);
    }
    const postSt = gitStatusPorcelain(repoRoot);
    const postTracked = [...postSt.trackedChanged].sort();
    const postUntracked = [...postSt.untracked].sort();
    const sameTracked = postTracked.length === preTrackedSorted.length
      && postTracked.every((f, idx) => f === preTrackedSorted[idx] && sha256File(path.resolve(repoRoot, f)) === preTrackedHashes[f]);
    const sameUntracked = postUntracked.length === preUntracked.length
      && postUntracked.every((f, idx) => f === preUntracked[idx]);
    if (!sameTracked || !sameUntracked) {
      die('--smoke-cmd dirtied or modified files in the working tree; keep smoke checks side-effect free');
    }
    verifierSmoke = {
      verified: true,
      cmd_hash: crypto.createHash('sha256').update(smokeCmd).digest('hex'),
      exit_code: 0,
    };
  }

  const absRunDir = realpathSafe(path.resolve(cwd, flags['run-dir']));
  fs.mkdirSync(absRunDir, { recursive: true });
  const runDirRel = toPosix(path.relative(repoRoot, absRunDir));
  if (runDirRel.startsWith('..')) {
    die(`--run-dir (${absRunDir}) must be inside git repo root (${repoRoot})`);
  }

  const st = gitStatusPorcelain(repoRoot);
  const dirtyTracked = st.trackedChanged.filter((f) => !isIgnoredMetaPath(f, runDirRel, { repoRoot }));
  if (dirtyTracked.length > 0 && !flags['allow-dirty']) {
    die(
      `Working tree has uncommitted tracked changes (${dirtyTracked.join(', ')}). ` +
      'Commit/stash them, use a git worktree, or pass --allow-dirty.'
    );
  }
  const initialTrackedDirty = {};
  for (const f of dirtyTracked) {
    initialTrackedDirty[f] = sha256File(path.resolve(repoRoot, f));
  }

  const initialUntracked = st.untracked.filter((f) => !isIgnoredMetaPath(f, runDirRel, { repoRoot }));
  const initialUntrackedFile = 'initial-untracked.json';

  if (softHurtMode === 'off' && guardMetricRules.some((r) => SOFT_HURT_ONLY_KEYS_RE.test(String(r || '')))) {
    die('--soft-hurt-mode off cannot be combined with --guard-metric rules referencing Soft-HURT metrics', 64);
  }
  const explicitProtect = splitListValues(flags.protect, ',');
  const confirmSeeds = splitListValues(flags['confirm-seeds'], ',');
  const holdoutCmd = flags['holdout-cmd'] ? String(flags['holdout-cmd']).trim() : null;

  for (const [label, cmdVal] of [
    ['verify', flags.verify],
    ['confirm', flags.confirm],
    ['guard', flags.guard],
    ['smoke-cmd', smokeCmd],
    ['holdout-cmd', holdoutCmd],
  ]) {
    if (cmdVal) {
      const scr = screenCommandJs(cmdVal);
      if (!scr.ok) {
        die(`Refused unsafe --${label} command (${scr.reason}): ${cmdVal}`);
      }
    }
  }

  const cmdRepoRefs = [];
  const cmdExtRefs = [];
  for (const cmdVal of [flags.verify, flags.confirm, flags.guard, holdoutCmd]) {
    const refs = extractCommandFileRefs(cmdVal, repoRoot);
    cmdRepoRefs.push(...refs.repoFiles);
    cmdExtRefs.push(...refs.externalFiles);
  }
  const protectedHashes = {};
  const externalToolHashes = {};

  for (const rel of Array.from(new Set(cmdRepoRefs))) {
    const h = sha256File(path.resolve(repoRoot, rel));
    if (h) protectedHashes[rel] = h;
  }
  for (const absPosix of Array.from(new Set(cmdExtRefs))) {
    const h = sha256File(absPosix);
    if (h) externalToolHashes[absPosix] = h;
  }

  for (const rawProt of explicitProtect) {
    let abs = path.isAbsolute(rawProt) ? rawProt : path.resolve(repoRoot, rawProt);
    if (!fs.existsSync(abs) && !path.isAbsolute(rawProt)) {
      const fromCwd = path.resolve(cwd, rawProt);
      if (fs.existsSync(fromCwd)) abs = fromCwd;
    }
    const h = sha256File(abs);
    if (!h) die(`Protected verifier file does not exist or is not a file: ${rawProt}`);
    const relDirect = toPosix(path.relative(repoRoot, abs));
    const absReal = realpathSafe(abs);
    const relReal = toPosix(path.relative(repoRoot, absReal));
    if (relDirect && !relDirect.startsWith('..') && !path.isAbsolute(relDirect)) {
      protectedHashes[relDirect] = h;
    } else if (relReal && !relReal.startsWith('..') && !path.isAbsolute(relReal)) {
      protectedHashes[relReal] = h;
    } else {
      externalToolHashes[toPosix(absReal)] = h;
    }
  }

  const moduleName = flags.module || toPosix(scope[0]).split('/')[0].replace(/[*?]/g, '') || 'module';
  const dataset = flags.dataset ? String(flags.dataset).trim() : 'default';
  const policy = flags.policy ? String(flags.policy).trim() : 'unspecified';
  const carryModeRaw = flags['carry-sim'] !== undefined ? String(flags['carry-sim']).trim() : 'auto';
  const simFile = 'sim-memory.json';
  const forkEnabled = !Boolean(flags['no-fork']);

  let maxForkRounds = 2;
  if (flags['max-fork-rounds'] !== undefined) {
    const mfr = Number(flags['max-fork-rounds']);
    if (!Number.isInteger(mfr) || mfr < 0) {
      die(`Invalid --max-fork-rounds: ${flags['max-fork-rounds']} (expected integer >= 0)`, 64);
    }
    maxForkRounds = mfr;
  }
  const manifest = {
    version: '1.3.0',
    status: 'active',
    closed_at: null,
    goal: flags.goal,
    module: moduleName,
    dataset,
    policy,
    tier,
    repo_root: repoRoot,
    ...(originRepoRoot ? { origin_repo_root: originRepoRoot } : {}),
    run_dir: runDirRel,
    sim_file: simFile,
    branch,
    baseline_sha: baselineSha,
    scope,
    metric: flags.metric,
    direction,
    ...(objectiveMode === 'pareto' ? { objective_mode: 'pareto', objectives: paretoObjectives, pareto_file: PARETO_FRONTIER_FILE } : {}),
    min_delta: Number(flags['min-delta'] ?? 0),
    confirm_min_delta: Number(flags['confirm-min-delta'] ?? 0),
    verify_cmd: flags.verify,
    confirm_cmd: flags.confirm || null,
    confirm_seeds: confirmSeeds,
    guard_cmd: flags.guard || null,
    smoke_cmd: smokeCmd || null,
    guard_metric_rules: guardMetricRules,
    bootstrap_ci: bootstrapCi,
    bootstrap_alpha: bootstrapAlpha,
    rubric_epoch: 1,
    incumbent_items_sha: null,
    incumbent_items_source: null,
    prev_incumbent_items_sha: null,
    last_rejected_items_sha: null,
    last_rejected_base_sha: null,
    regret_streaks_sha: null,
    pending_items_tx: null,
    pending_pareto_tx: null,
    pending_attest_tx: null,
    pending_promote_tx: null,
    soft_hurt: {
      mode: softHurtMode,
      max_count: softHurtMaxCount,
      margin: softHurtMargin,
      noise_floor: softHurtNoiseFloor,
      repair_max: softHurtRepairMax,
      scale: softHurtScale,
      norm_scale_0: null,
    },
    ...(verifierSmoke ? { verifier_smoke: verifierSmoke } : {}),
    ...(evalAuditSummary ? { eval_audit_summary: evalAuditSummary } : {}),
    ...(evalAuditConfig ? { eval_audit_config: evalAuditConfig } : {}),
    protected_hashes: protectedHashes,
    external_tool_hashes: externalToolHashes,
    holdout_patterns: holdoutPatterns,
    holdout_cmd: holdoutCmd,
    ...(flags['holdout-id'] && String(flags['holdout-id']).trim() ? { holdout_id: String(flags['holdout-id']).trim() } : {}),
    holdout_result: null,
    initial_tracked_dirty: initialTrackedDirty,
    initial_untracked_file: initialUntrackedFile,
    initial_untracked_count: initialUntracked.length,
    timeout_sec: Number(flags.timeout ?? 300),
    confirm_timeout_sec: confirmTimeoutSec ?? null,
    max_iterations: maxIterations,
    execution_mode: executionMode,
    serial_reason: serialReason || null,
    loop_control: {
      fork_enabled: forkEnabled,
      fork_after: forkEnabled ? Math.max(0, Number(flags['fork-after'] ?? 5)) : 0,
      early_stop_after: Math.max(0, Number(flags['early-stop-after'] ?? 8)),
      post_fork_stop_after: Math.max(0, Number(flags['post-fork-stop-after'] ?? 3)),
      max_fork_rounds: maxForkRounds,
      consecutive_non_keep: 0,
      stale_since_last_fork: 0,
      fork_rounds_completed: 0,
      last_fork_iteration: null,
      last_simplify_iteration: null,
      last_simplify_epoch: null,
      fork_args_emitted_window: false,
      recommended_action: 'continue',
    },
    created_at: new Date().toISOString(),
    baseline: null,
    incumbent: null,
  };

  let sim = createEmptySim(moduleName, scope);
  let simCarried = false;
  let sourceSimAbs = null;
  let simCarryMatchMode = null;
  if (carryModeRaw.toLowerCase() === 'auto') {
    const autoMatch = findAutoCarrySim(repoRoot, originRepoRoot, moduleName, scope);
    if (autoMatch) {
      sourceSimAbs = autoMatch.path;
      simCarryMatchMode = autoMatch.match_mode;
    }
  } else if (carryModeRaw.toLowerCase() !== 'none' && carryModeRaw !== '') {
    const resolvedCwd = path.resolve(cwd, carryModeRaw);
    const resolvedRepo = path.resolve(repoRoot, carryModeRaw);
    sourceSimAbs = fs.existsSync(resolvedCwd) ? resolvedCwd : resolvedRepo;
    if (!fs.existsSync(sourceSimAbs)) {
      die(`--carry-sim file not found: ${carryModeRaw}`);
    }
    simCarryMatchMode = 'explicit';
  }

  if (sourceSimAbs) {
    const srcSim = loadSim(sourceSimAbs, moduleName);
    sim = JSON.parse(JSON.stringify(srcSim));
    sim.module = moduleName;
    sim.scope = [...scope];
    sim.carried_from = {
      source_sim: toPosix(path.relative(repoRoot, sourceSimAbs)),
      source_run_dir: srcSim.last_run_dir || srcSim.carried_from?.into_run_dir || null,
      source_module: srcSim.module || moduleName,
      match_mode: simCarryMatchMode,
      into_run_dir: runDirRel,
      into_dataset: dataset,
      into_policy: policy,
      carried_at: new Date().toISOString(),
    };
    simCarried = true;
  }

  const manifestPath = path.join(absRunDir, 'rsi-manifest.json');
  const initialUntrackedPath = path.join(absRunDir, initialUntrackedFile);
  const simPath = path.join(absRunDir, simFile);
  const activePath = path.join(absRunDir, '.ar-active');
  const resultsTsv = path.join(absRunDir, 'rsi-results.tsv');

  fs.writeFileSync(initialUntrackedPath, JSON.stringify(initialUntracked) + '\n', 'utf8');
  if (evalAuditPayload) {
    persistEvalAuditRecord(absRunDir, evalAuditPayload, { rubricEpoch: 1 });
  }
  saveManifest(manifestPath, manifest);
  saveSim(simPath, sim);
  fs.writeFileSync(activePath, new Date().toISOString() + '\n', 'utf8');
  if (originRepoRoot) {
    registerWorktreeRun(originRepoRoot, absRunDir, repoRoot);
  }
  fs.writeFileSync(
    resultsTsv,
    `# metric_direction: ${direction}\n` +
      'iteration\ttimestamp\tcommit\tmetric\tdelta\tconfirm\tguard\tguard_metric\tstatus\tdescription\n',
    'utf8'
  );

  emitJson({
    ok: true,
    manifest_path: manifestPath,
    results_tsv: resultsTsv,
    sim_path: simPath,
    sim_carried: simCarried,
    ...(simCarryMatchMode ? { sim_carry_match_mode: simCarryMatchMode, sim_carry_source: sim.carried_from?.source_sim } : {}),
    sim_problems_count: sim.problems.length,
    execution_mode: executionMode,
    ...(serialReason ? { serial_reason: serialReason } : {}),
    auto_scale_eligible: autoScale.eligible,
    ...(autoScale.reason ? { auto_scale_reason: autoScale.reason } : {}),
    protected_count: Object.keys(protectedHashes).length,
    protected_hashes: protectedHashes,
    external_tool_count: Object.keys(externalToolHashes).length,
    external_tool_hashes: externalToolHashes,
    ...(evalAuditSummary ? { eval_audit_summary: evalAuditSummary } : {}),
    ...(evalAuditTimeoutWarning ? { eval_audit_timeout_warning: evalAuditTimeoutWarning } : {}),
    ...(originRepoRoot ? { origin_repo_root: originRepoRoot } : {}),
  });
}

function cmdCheckScope(argv) {
  const flags = parseCliFlags(argv, { subcommand: 'check-scope', allowedKeys: ['manifest'] });
  if (flags.help) { printHelp('check-scope'); process.exit(0); }
  if (!flags.manifest) die('--manifest is required');
  const { manifest } = loadManifest(flags.manifest);
  const res = computeScopeCheck(manifest);
  emitJson(res);
  process.exit(res.ok ? 0 : 1);
}

function cmdRollback(argv) {
  const flags = parseCliFlags(argv, { subcommand: 'rollback', allowedKeys: ['manifest'] });
  if (flags.help) { printHelp('rollback'); process.exit(0); }
  if (!flags.manifest) die('--manifest is required');
  const { manifest } = loadManifest(flags.manifest);
  const res = performRollback(manifest);
  emitJson(res);
}

function cmdEvaluate(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'evaluate',
    repeatableKeys: ['predict-buckets', 'predict-cases'],
    allowedKeys: [
      'manifest', 'baseline', 'iteration', 'from-sha', 'description', 'no-commit',
      'no-rollback', 'no-sim', 'force-eval', 'problem-id', 'problem-name', 'action',
      'predict-buckets', 'predict-cases', 'competing-hypothesis', 'abort-if', 'outcome',
      'repair-of', 'worker', 'axis', 'agent-meta',
      'clean-eval', 'in-place-eval', 'clean-eval-max-copy-bytes',
    ],
  });
  if (flags.help) {
    printHelp('evaluate');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  let { manifestPath, manifest } = loadManifest(flags.manifest);
  const txRec = recoverAllPendingTx(manifestPath);
  if (txRec.recovered) manifest = txRec.manifest;
  if (manifest.status === 'closed' || manifest.closed_at) {
    die('RSI run is already closed (finalized). Start a new run with init.');
  }
  const softHurtCfg = getSoftHurtConfig(manifest);

  let agentMeta = null;
  if (flags['agent-meta'] !== undefined) {
    const amRes = parseAgentMeta(flags['agent-meta'], {
      readSafeJson: (relOrAbs, code, maxBytes) => assertSafeInputJsonPath(manifest, relOrAbs, code, maxBytes),
    });
    if (!amRes.ok) {
      emitJson({ ok: false, reason: amRes.reason, error: amRes.error });
      process.exit(amRes.exitCode || 2);
    }
    agentMeta = amRes.value;
  }

  const isBaseline = Boolean(flags.baseline);
  const axisFlag = flags.axis !== undefined ? String(flags.axis).trim() : '';
  const simBaseShaSnapshot = String(manifest.incumbent?.sha || manifest.baseline_sha || '').slice(0, 12).toLowerCase() || null;
  const repairOfFlag = flags['repair-of'] !== undefined ? String(flags['repair-of']).trim() : '';
  const workerFlag = flags.worker !== undefined ? String(flags.worker).trim() : '';
  if (isBaseline && repairOfFlag) {
    die('--repair-of cannot be used with --baseline', 64);
  }
  if (repairOfFlag && !REPAIR_TOKEN_RE.test(repairOfFlag)) {
    die(`Invalid --repair-of token: ${repairOfFlag}`, 64);
  }
  if (workerFlag && !WORKER_SLUG_RE.test(workerFlag)) {
    die(`Invalid --worker slug '${workerFlag}'. Must match /^[a-z0-9][a-z0-9_-]{0,31}$/.`, 64);
  }
  const noCommit = Boolean(flags['no-commit']);
  const noRollback = Boolean(flags['no-rollback']);
  const noSim = Boolean(flags['no-sim']);
  const cleanEvalFlag = Boolean(flags['clean-eval']);
  const inPlaceEvalFlag = Boolean(flags['in-place-eval']);
  if (cleanEvalFlag && inPlaceEvalFlag) {
    die('--clean-eval cannot be combined with --in-place-eval', 64);
  }
  let cleanEvalMaxCopyBytes = DEFAULT_CLEAN_EVAL_MAX_COPY_BYTES;
  if (flags['clean-eval-max-copy-bytes'] !== undefined) {
    const rawMaxCopy = String(flags['clean-eval-max-copy-bytes']).trim();
    if (!/^\d+$/.test(rawMaxCopy)) {
      die(`Invalid --clean-eval-max-copy-bytes '${rawMaxCopy}' (expected positive integer)`, 64);
    }
    const parsedMaxCopy = Number(rawMaxCopy);
    if (!Number.isSafeInteger(parsedMaxCopy) || parsedMaxCopy <= 0) {
      die(`Invalid --clean-eval-max-copy-bytes '${rawMaxCopy}' (expected positive integer)`, 64);
    }
    cleanEvalMaxCopyBytes = parsedMaxCopy;
  }
  const competingHypothesisFlag = flags['competing-hypothesis'] !== undefined
    ? String(flags['competing-hypothesis']).trim()
    : '';
  const abortIfFlag = flags['abort-if'] !== undefined
    ? String(flags['abort-if']).trim()
    : '';
  const outcomeFlag = flags.outcome !== undefined
    ? String(flags.outcome).trim().toLowerCase()
    : '';
  if (outcomeFlag && outcomeFlag !== 'verified-no-change') {
    die(`Invalid --outcome: ${flags.outcome} (expected verified-no-change)`);
  }
  if (isBaseline && outcomeFlag) {
    die('--outcome cannot be used with --baseline', 64);
  }
  const fromShaRaw = flags['from-sha'] !== undefined ? String(flags['from-sha']).trim() : '';
  if (isBaseline && fromShaRaw) {
    die('--from-sha cannot be used with --baseline', 64);
  }
  const useCleanEval = !isBaseline && Boolean(fromShaRaw) && !inPlaceEvalFlag;
  if (useCleanEval && noCommit) {
    die('--no-commit cannot be used with clean-copy --from-sha evaluation; pass --in-place-eval --no-commit instead.', 64);
  }
  if (useCleanEval && noRollback) {
    die('--no-rollback cannot be used with clean-copy --from-sha evaluation; pass --in-place-eval --no-rollback instead.', 64);
  }
  const iteration = isBaseline ? 0 : Number(flags.iteration);
  if (!isBaseline && (!Number.isInteger(iteration) || iteration < 1)) {
    die('--iteration <N>=1.. is required for non-baseline evaluation');
  }
  const simAction = flags.action ? String(flags.action).trim().toLowerCase() : 'add';
  if (!VALID_SIM_ACTIONS.has(simAction)) {
    die(`Invalid --action: ${flags.action} (must be add|revise|replace|remove)`);
  }
  const predictedTargets = [
    ...splitListValues(flags['predict-buckets'], ','),
    ...splitListValues(flags['predict-cases'], ','),
  ];
  const problemIdFlag = flags['problem-id'] ? String(flags['problem-id']).trim() : '';
  const problemNameFlag = flags['problem-name'] ? String(flags['problem-name']).trim() : '';

  const description = flags.description || (isBaseline ? 'initial baseline' : `iteration ${iteration}`);
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const tsvPath = path.join(runDirAbs, 'rsi-results.tsv');
  const activePath = path.join(runDirAbs, '.ar-active');
  const lastDiagPath = path.join(runDirAbs, 'last_diagnostics.json');
  const simPath = simPathForManifest(manifest);
  const nowIso = new Date().toISOString();

  // Dual-gate read-only attestation preflight BEFORE any side effect (.ar-active, merge, eval, token, git commit)
  const attestPreflight = assertAttestWriteReady(manifest, runDirAbs, ATTEST_HMAC_KEY_RAW);
  if (!attestPreflight.ok) {
    failOnAttestPreflight(attestPreflight);
  }

  // Touch .ar-active so hook TTL stays fresh
  try {
    fs.writeFileSync(activePath, nowIso + '\n', 'utf8');
  } catch {
    // non-fatal
  }

  let repairTokenDoc = null;
  let evalLease = null;
  let evalSettled = false;

  function settleRepairCheckedOut(reasonText) {
    if (!repairOfFlag || evalLease) return;
    try {
      withRepairLock(runDirAbs, () => {
        const cur = readRepairTokenDoc(runDirAbs, repairOfFlag);
        if (cur && cur.status === 'checked_out') {
          cur.status = 'exhausted';
          cur.attempts_left = 0;
          cur.settle_reason = reasonText;
          cur.settled_at = new Date().toISOString();
          writeRepairTokenDoc(runDirAbs, cur);
        }
      });
    } catch { /* non-fatal */ }
  }

  function settleEvaluating(nextStatus, reasonText = null, { lockHeld = false } = {}) {
    if (!evalLease || evalSettled) return { skipped: true };
    const apply = () => {
      const cur = readRepairTokenDoc(runDirAbs, evalLease.token);
      if (!cur) return { skipped: 'missing' };
      const matches = (
        cur.status === 'evaluating' &&
        cur.token === evalLease.token &&
        cur.eval_pid === evalLease.eval_pid &&
        cur.eval_host === evalLease.eval_host &&
        cur.eval_started_at === evalLease.eval_started_at &&
        cur.eval_nonce === evalLease.eval_nonce &&
        Number(cur.rubric_epoch ?? 1) === Number(evalLease.rubric_epoch)
      );
      if (!matches) return { skipped: cur.status };
      cur.status = nextStatus;
      cur.attempts_left = 0;
      if (reasonText) cur.settle_reason = reasonText;
      cur.settled_at = new Date().toISOString();
      writeRepairTokenDoc(runDirAbs, cur);
      evalSettled = true;
      return { ok: true, status: nextStatus };
    };
    if (lockHeld) return apply();
    return withRepairLock(runDirAbs, apply);
  }

  // Phase P: Validate --repair-of read-only before squash-merge or seen-hashes.json
  if (!isBaseline && repairOfFlag) {
    let phasePError = null;
    withRepairLock(runDirAbs, () => {
      reclaimExpiredRepairTokens(manifest, runDirAbs);
      const doc = readRepairTokenDoc(runDirAbs, repairOfFlag);
      if (!doc) {
        phasePError = { code: 3, status: 'repair-token-not-found', error: `Repair token '${repairOfFlag}' not found.` };
        return;
      }
      if (doc.status === 'evaluating') {
        phasePError = { code: 3, status: 'repair-evaluating', error: `Repair token '${repairOfFlag}' is currently evaluating.` };
        return;
      }
      if (doc.status !== 'checked_out' || Number(doc.attempts_left) !== 0) {
        phasePError = { code: 3, status: 'repair-token-invalid', token_status: doc.status, error: `Repair token '${repairOfFlag}' is not checked_out (status=${doc.status}).` };
        return;
      }
      if (workerFlag && doc.worker && workerFlag !== doc.worker) {
        phasePError = { code: 3, status: 'worker-mismatch', expected_worker: doc.worker, actual_worker: workerFlag };
        return;
      }
      if (Number(doc.rubric_epoch ?? 1) !== Number(manifest.rubric_epoch ?? 1)) {
        doc.status = 'exhausted';
        doc.settle_reason = 'rubric-epoch-mismatch';
        doc.settled_at = nowIso;
        writeRepairTokenDoc(runDirAbs, doc);
        phasePError = { code: 3, status: 'repair-stale', reason: 'rubric-epoch-mismatch', repair_token: repairOfFlag };
        return;
      }
      if (doc.base_sha !== manifest.incumbent?.sha) {
        doc.status = 'exhausted';
        doc.settle_reason = 'stale-base';
        doc.settled_at = nowIso;
        writeRepairTokenDoc(runDirAbs, doc);
        phasePError = { code: 3, status: 'repair-stale', reason: 'stale-base', repair_token: repairOfFlag };
        return;
      }
      if (isIsoExpired(doc.expires_at, Date.now())) {
        doc.status = 'expired';
        doc.settle_reason = 'repair-ttl-expired';
        doc.settled_at = nowIso;
        writeRepairTokenDoc(runDirAbs, doc);
        phasePError = { code: 3, status: 'repair-stale', reason: 'repair-ttl-expired', repair_token: repairOfFlag };
        return;
      }
      repairTokenDoc = doc;
    });
    if (phasePError) {
      emitJson({ ok: false, iteration, ...phasePError });
      process.exit(phasePError.code);
    }
  }

  let prevDiagnostics = null;
  if (!isBaseline && fs.existsSync(lastDiagPath)) {
    try {
      prevDiagnostics = JSON.parse(fs.readFileSync(lastDiagPath, 'utf8'));
    } catch {
      prevDiagnostics = null;
    }
  }

  let fromSha = null;
  let preMergeUntracked = null;
  let evalPreMergeUntracked = null;
  let fromShaFiles = null;
  let evalRoot = manifest.repo_root;
  let evalWtInfo = null;
  let evalWtRemoved = false;
  let preserveEvalWtForForensics = false;
  let evalHoldoutOnlyPaths = null;
  let evalCopiedEntries = null;

  function cleanupEvalWorktree() {
    if (!evalWtInfo || evalWtRemoved || preserveEvalWtForForensics) return;
    evalWtRemoved = true;
    try {
      safeRemoveEvalWorktree(evalWtInfo.wtPath, manifest.repo_root, {
        runGit,
        ownerPath: evalWtInfo.ownerPath,
        linksPath: evalWtInfo.linksPath,
      });
    } catch {
      // best-effort cleanup
    }
  }

  function rollbackCandidate() {
    if (useCleanEval) {
      cleanupEvalWorktree();
      return { ok: true, clean_eval_removed: true };
    }
    return performRollback(manifest, rollbackOpts);
  }

  if (!isBaseline && fromShaRaw) {
    if (!manifest.incumbent) die('No baseline recorded yet. Run evaluate --baseline first.');
    const revFrom = runGit(['rev-parse', '--verify', `${fromShaRaw}^{commit}`], manifest.repo_root);
    if (revFrom.status !== 0) {
      die(`Invalid --from-sha commit '${fromShaRaw}': ${(revFrom.stderr || '').trim()}`);
    }
    fromSha = revFrom.stdout.trim();

    const headRes = runGit(['rev-parse', 'HEAD'], manifest.repo_root);
    const actualHead = headRes.status === 0 ? headRes.stdout.trim() : '';
    if (actualHead !== manifest.incumbent.sha) {
      appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, actualHead.slice(0, 12) || '-', '-', '-', '-', 'fail', '-', 'history-tampered', description], { commit_sha: actualHead || null, parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
      emitJson({
        status: 'history-tampered',
        iteration,
        expected_head: manifest.incumbent.sha,
        actual_head: actualHead,
      });
      process.exit(0);
    }

    const runDirRel = toPosix(manifest.run_dir);
    const initialDirty = manifest.initial_tracked_dirty || {};
    const preSt = gitStatusPorcelain(manifest.repo_root);
    const preDirtyTracked = preSt.trackedChanged.filter((f) => {
      if (isIgnoredMetaPath(f, runDirRel, { repoRoot: manifest.repo_root, manifest })) return false;
      if (Object.prototype.hasOwnProperty.call(initialDirty, f)) {
        const currentSha = sha256File(path.resolve(manifest.repo_root, f));
        if (currentSha === initialDirty[f]) return false;
      }
      return true;
    });
    if (preDirtyTracked.length > 0) {
      die(`Working tree has unrelated tracked edits (${preDirtyTracked.join(', ')}); commit or rollback before --from-sha.`);
    }

    const diffNamesRes = spawnSync('git', ['diff', '--no-renames', '--name-only', '-z', 'HEAD', fromSha], {
      cwd: manifest.repo_root,
      encoding: 'buffer',
      maxBuffer: 10 * 1024 * 1024,
      env: buildSanitizedSubprocessEnv(process.env),
    });
    if (diffNamesRes.status === 0) {
      const filesSet = new Set();
      const rawBuf = diffNamesRes.stdout || Buffer.alloc(0);
      let pos = 0;
      for (let i = 0; i < rawBuf.length; i++) {
        if (rawBuf[i] === 0) {
          const item = toPosix(rawBuf.subarray(pos, i).toString('utf8'));
          pos = i + 1;
          if (item) filesSet.add(item);
        }
      }
      fromShaFiles = filesSet;
    }

    if (!noSim && problemIdFlag && problemIdFlag.toLowerCase() !== 'new') {
      const preSim = loadSim(simPath, manifest.module);
      const resolvedPre = resolveProblemId(preSim, problemIdFlag);
      if (!(preSim.problems || []).some((p) => p.id === resolvedPre)) {
        die(unknownProblemIdMessage(preSim, problemIdFlag));
      }
    }

    if (useCleanEval) {
      cleanStaleEvalWorktrees(manifest.repo_root, sanitizeEvalRunSlug(manifest.run_dir), { runGit });
      const cls = classifyCleanEvalPaths(manifest, {
        runGit,
        extractExistingFilesFromCmd,
        matchesHoldout,
        matchesAnyGlob,
      });
      if (!cls.ok) {
        emitJson({
          ok: false,
          status: cls.code,
          reason: cls.code,
          iteration,
          ...(cls.path ? { path: cls.path } : {}),
          error: cls.error,
        });
        process.exit(1);
      }
      const copyPlan = precheckCleanEvalCopies(manifest, cls, { maxCopyBytes: cleanEvalMaxCopyBytes });
      if (!copyPlan.ok) {
        emitJson({
          ok: false,
          status: copyPlan.code,
          reason: copyPlan.code,
          iteration,
          ...(copyPlan.path ? { path: copyPlan.path } : {}),
          ...(copyPlan.bytes !== undefined ? { bytes: copyPlan.bytes } : {}),
          ...(copyPlan.max_copy_bytes !== undefined ? { max_copy_bytes: copyPlan.max_copy_bytes } : {}),
          error: copyPlan.error,
        });
        process.exit(1);
      }
      const wtRes = createEvalWorktree(manifest, iteration, {
        baseSha: manifest.incumbent.sha,
        leaseSec: computeEvalLeaseSec(manifest),
        runGit,
      });
      if (!wtRes.ok) {
        emitJson({
          ok: false,
          status: wtRes.code,
          reason: wtRes.code,
          iteration,
          error: wtRes.error,
        });
        process.exit(1);
      }
      evalWtInfo = wtRes;
      const matRes = materializeEvalInputs(manifest, wtRes, copyPlan, cls, { maxCopyBytes: cleanEvalMaxCopyBytes });
      if (!matRes.ok) {
        cleanupEvalWorktree();
        emitJson({
          ok: false,
          status: matRes.code,
          reason: matRes.code,
          iteration,
          ...(matRes.path ? { path: matRes.path } : {}),
          error: matRes.error,
        });
        process.exit(1);
      }
      evalRoot = wtRes.wtPath;
      evalHoldoutOnlyPaths = cls.holdoutOnlyPaths;
      evalCopiedEntries = matRes.copied;
      const evalPreSt = gitStatusPorcelain(evalRoot);
      evalPreMergeUntracked = new Set(evalPreSt.untracked.map(toPosix));
    } else {
      preMergeUntracked = new Set(preSt.untracked.map(toPosix));
    }

    const removeSquashMsg = () => {
      const gp = runGit(['rev-parse', '--git-path', 'SQUASH_MSG'], evalRoot);
      if (gp.status === 0 && gp.stdout.trim()) {
        fs.rmSync(path.resolve(evalRoot, gp.stdout.trim()), { force: true });
      }
    };

    const mergeRes = runGit(['merge', '--squash', fromSha], evalRoot);
    if (mergeRes.status !== 0) {
      runGit(['reset', '-q', 'HEAD'], evalRoot);
      if (useCleanEval) {
        cleanupEvalWorktree();
      } else {
        performRollback(manifest, { preserveUntracked: preMergeUntracked });
        removeSquashMsg();
      }
      appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', '-', '-', '-', 'fail', '-', 'merge-conflict', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
      const detail = [mergeRes.stderr, mergeRes.stdout].filter(Boolean).join('\n').trim().slice(-1200);
      emitJson({
        ok: false,
        status: 'merge-conflict',
        iteration,
        from_sha: fromSha,
        detail,
      });
      process.exit(0);
    }

    const resetRes = runGit(['reset', '-q', 'HEAD'], evalRoot);
    if (resetRes.status !== 0) {
      if (useCleanEval) {
        cleanupEvalWorktree();
      } else {
        performRollback(manifest, { preserveUntracked: preMergeUntracked });
        removeSquashMsg();
      }
      die(`git reset -q HEAD failed after squash merge: ${(resetRes.stderr || '').trim()}`);
    }
    removeSquashMsg();
  }

  const rollbackOpts = useCleanEval
    ? { cleanEvalWtPath: evalWtInfo?.wtPath }
    : (preMergeUntracked ? { preserveUntracked: preMergeUntracked } : {});
  const scopeCheck = computeScopeCheck(
    manifest,
    useCleanEval
      ? {
          targetRoot: evalRoot,
          extraInitialUntracked: evalPreMergeUntracked,
          fromShaFiles,
          skipProtectedPaths: evalHoldoutOnlyPaths,
        }
      : (preMergeUntracked ? { extraInitialUntracked: preMergeUntracked, fromShaFiles } : {})
  );
  if (useCleanEval) {
    const repoTampered = verifyManifestHashes(manifest, { targetRoot: manifest.repo_root });
    for (const t of repoTampered) {
      if (!scopeCheck.tampered_files.some((e) => e.path === t.path && e.actual === t.actual)) {
        scopeCheck.tampered_files.push(t);
      }
    }
    if (scopeCheck.tampered_files.length > 0) {
      scopeCheck.status = 'verifier-tampered';
      scopeCheck.ok = false;
    }
  }
  if (scopeCheck.tampered_files.length > 0) {
    if (!isBaseline && !noRollback) rollbackCandidate();
    settleRepairCheckedOut('verifier-tampered');
    appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', '-', '-', '-', 'fail', '-', 'verifier-tampered', description], { parent_sha: isBaseline ? null : (manifest.incumbent?.sha || null), from_sha: fromSha, agent_meta: agentMeta });
    emitJson({ status: 'verifier-tampered', iteration, scope_check: scopeCheck });
    process.exit(isBaseline ? 1 : 0);
  }

  const changedFilesSnapshot = scopeCheck.changed_files || [];
  let diffStatsSnapshot = null;
  let consistencyWarnings = [];
  let antiGamingWarnings = [];
  const metricBeforeSnapshot = manifest.incumbent ? manifest.incumbent.metric : null;

  function maybeRecordSeen(status) {
    if (isBaseline || !scopeHash || !candidateBaseSha) return;
    recordSeenHash(runDirAbs, {
      base_sha: candidateBaseSha,
      scope_hash: scopeHash,
      iteration,
      status,
      timestamp: nowIso,
    });
  }

  function maybeRecordSim(status, { commitSha = null, metricAfter = null, deltaVal = null, confirmVal = null, currDiagnostics = null } = {}) {
    if (isBaseline || noSim || !SIM_RECORD_STATUSES.has(status)) return null;
    return withFileLock(`${simPath}.lock`, () => {
      const sim = loadSim(simPath, manifest.module);
      const update = recordSimAttempt(sim, {
        manifest,
        iteration,
        status,
        action: simAction,
        axis: axisFlag || null,
        baseSha: simBaseShaSnapshot,
        description,
        changedFiles: changedFilesSnapshot,
        diffStats: diffStatsSnapshot,
        consistencyWarnings,
        commitSha,
        metricBefore: metricBeforeSnapshot,
        metricAfter,
        delta: deltaVal,
        confirmMetric: confirmVal,
        problemId: problemIdFlag,
        problemName: problemNameFlag,
        predicted: predictedTargets,
        competingHypothesis: competingHypothesisFlag || null,
        abortIf: abortIfFlag || null,
        prevDiagnostics,
        currDiagnostics,
        nowIso,
      });
      saveSim(simPath, sim);
      return update;
    }, { label: 'sim' });
  }

  function recordRejectedRegret(candItemInfoRef) {
    if (isBaseline || softHurtCfg.mode === 'off') return null;
    try {
      const incItems = manifest.incumbent_items_sha ? loadIncumbentItemsSnapshot(runDirAbs) : null;
      const validCand = candItemInfoRef && candItemInfoRef.present && !candItemInfoRef.exceededCap && !candItemInfoRef.hasDuplicateId && candItemInfoRef.items.length > 0;
      if (incItems && validCand) {
        const pairCheck = computeItemFlipMetrics(incItems, candItemInfoRef.items);
        if (pairCheck.ok) {
          const rejBuf = JSON.stringify(candItemInfoRef.items) + '\n';
          manifest = commitStateAndLedgerTx(
            manifestPath,
            runDirAbs,
            [{ shaKey: 'last_rejected_items_sha', file: 'last_rejected_items.json', content: rejBuf }],
            (fresh) => {
              fresh.last_rejected_base_sha = manifest.incumbent?.sha || null;
            },
            { ledgerIntent: null }
          );
          const digest = buildRegretDigest({
            incItems,
            compareItems: candItemInfoRef.items,
            compareMode: 'rejected',
            streaksDoc: loadRegretStreaks(runDirAbs),
            manifest,
            iteration,
            lastRejectedSource: 'rejected',
          });
          writeRegretDigest(runDirAbs, digest);
          return digest;
        }
      }
      if (incItems) {
        const digest = buildRegretDigest({
          incItems,
          compareItems: null,
          compareMode: 'baseline',
          streaksDoc: loadRegretStreaks(runDirAbs),
          manifest,
          iteration,
          lastRejectedSource: 'stale',
        });
        writeRegretDigest(runDirAbs, digest);
        return digest;
      }
      // Unpinned observe-mode opportunistic case_outcomes digest
      if (
        softHurtCfg.mode === 'observe' &&
        validCand &&
        candItemInfoRef.source === 'case_outcomes' &&
        manifest.incumbent?.has_diag !== false &&
        prevDiagnostics
      ) {
        const prevItemInfo = extractItemScoresFromDiagnostics(prevDiagnostics);
        if (prevItemInfo.source === 'case_outcomes' && !prevItemInfo.exceededCap && !prevItemInfo.hasDuplicateId && prevItemInfo.items.length > 0) {
          const oppCheck = computeItemFlipMetrics(prevItemInfo.items, candItemInfoRef.items);
          if (oppCheck.ok) {
            const digest = buildRegretDigest({
              incItems: prevItemInfo.items,
              compareItems: candItemInfoRef.items,
              compareMode: 'rejected',
              streaksDoc: null,
              manifest,
              iteration,
              lastRejectedSource: 'rejected',
              itemsSourceOverride: 'case_outcomes',
            });
            writeRegretDigest(runDirAbs, digest);
            return digest;
          }
        }
      }
    } catch {
      // regret digest is advisory on reject paths; never mask real verdict
    }
    return null;
  }

  let candidateBaseSha = null;
  let scopeHash = null;
  if (!isBaseline) {
    if (!manifest.incumbent) die('No baseline recorded yet. Run evaluate --baseline first.');
    candidateBaseSha = manifest.incumbent.sha;
    const headRes = runGit(['rev-parse', 'HEAD'], manifest.repo_root);
    const actualHead = headRes.status === 0 ? headRes.stdout.trim() : '';
    if (actualHead !== manifest.incumbent.sha) {
      cleanupEvalWorktree();
      appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, actualHead.slice(0, 12) || '-', '-', '-', '-', 'fail', '-', 'history-tampered', description], { commit_sha: actualHead || null, parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
      emitJson({
        status: 'history-tampered',
        iteration,
        expected_head: manifest.incumbent.sha,
        actual_head: actualHead,
      });
      process.exit(0);
    }
    if (!scopeCheck.ok) {
      if (!noRollback) rollbackCandidate();
      settleRepairCheckedOut(scopeCheck.status);
      appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', '-', '-', '-', 'fail', '-', scopeCheck.status, description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
      emitJson({ status: scopeCheck.status, iteration, scope_check: scopeCheck });
      process.exit(0);
    }
    if (scopeCheck.changed_files.length === 0) {
      if (outcomeFlag === 'verified-no-change') {
        if (!noSim && problemIdFlag && problemIdFlag.toLowerCase() !== 'new') {
          const preSim = loadSim(simPath, manifest.module);
          const resolvedPre = resolveProblemId(preSim, problemIdFlag);
          if (!(preSim.problems || []).some((p) => p.id === resolvedPre)) {
            cleanupEvalWorktree();
            die(unknownProblemIdMessage(preSim, problemIdFlag));
          }
        }
        const simUpdate = maybeRecordSim('verified-no-change', {
          metricAfter: metricBeforeSnapshot,
          deltaVal: 0,
        });
        const loopExtras = applyLoopControl(manifest, manifestPath, 'verified-no-change');
        const probeLedgerPath = path.join(runDirAbs, 'probe-ledger.tsv');
        if (!fs.existsSync(probeLedgerPath)) {
          fs.writeFileSync(
            probeLedgerPath,
            'timestamp\tround\tproblem_id\tworker\taxis\tchange_kind\tmetric\tstatus\twhat\treason\n',
            'utf8'
          );
        }
        appendTsvRow(probeLedgerPath, [
          nowIso,
          String(iteration),
          simUpdate?.problem_id || problemIdFlag || '-',
          '-',
          '-',
          'no-change',
          metricBeforeSnapshot !== null && metricBeforeSnapshot !== undefined ? String(metricBeforeSnapshot) : '-',
          'verified-no-change',
          description,
          abortIfFlag || competingHypothesisFlag || 'verified-no-change',
        ]);
        cleanupEvalWorktree();
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metricBeforeSnapshot ?? '-', '0', '-', '-', '-', 'verified-no-change', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
        emitJson({
          status: 'verified-no-change',
          iteration,
          ...(competingHypothesisFlag ? { competing_hypothesis: competingHypothesisFlag } : {}),
          ...(abortIfFlag ? { abort_if: abortIfFlag } : {}),
          ...loopExtras,
          ...(simUpdate ? { sim_update: simUpdate } : {}),
        });
        process.exit(0);
      }
      cleanupEvalWorktree();
      settleRepairCheckedOut('no-op');
      const loopExtras = applyLoopControl(manifest, manifestPath, 'no-op');
      appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', '-', '0', '-', '-', '-', 'no-op', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
      emitJson({
        status: 'no-op',
        iteration,
        ...loopExtras,
      });
      process.exit(0);
    }
    if (!noSim && problemIdFlag && problemIdFlag.toLowerCase() !== 'new') {
      const preSim = loadSim(simPath, manifest.module);
      const resolvedPre = resolveProblemId(preSim, problemIdFlag);
      if (!(preSim.problems || []).some((p) => p.id === resolvedPre)) {
        cleanupEvalWorktree();
        die(unknownProblemIdMessage(preSim, problemIdFlag));
      }
    }

    const scopeDigest = computeScopeFilesHash(
      evalRoot,
      manifest.scope,
      toPosix(manifest.run_dir),
      { repoRoot: evalRoot, manifest }
    );
    scopeHash = scopeDigest.scope_hash;

    // --repair-of unchanged check runs BEFORE seen-hashes.json so repair-unchanged settles the token cleanly
    if (repairTokenDoc && scopeHash === repairTokenDoc.scope_hash) {
      if (!noRollback) rollbackCandidate();
      settleRepairCheckedOut('repair-unchanged');
      const loopExtras = applyLoopControl(manifest, manifestPath, 'soft-hurt-fail');
      appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', '-', '0', 'skip', 'fail', 'repair-unchanged', 'soft-hurt-fail', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
      emitJson({
        status: 'soft-hurt-fail',
        stage: 'repair-gate',
        reason: 'repair-unchanged',
        repair_token: repairOfFlag,
        scope_hash: scopeHash,
        iteration,
        ...loopExtras,
      });
      process.exit(0);
    }

    if (!flags['force-eval'] && !repairTokenDoc) {
      const seenData = loadSeenHashes(runDirAbs);
      const dupEntry = seenData.entries.find(
        (e) => e && e.base_sha === candidateBaseSha && e.scope_hash === scopeHash && e.status !== 'crash'
      );
      if (dupEntry) {
        if (!noRollback) rollbackCandidate();
        const loopExtras = applyLoopControl(manifest, manifestPath, 'discard');
        const dupDesc = `[duplicate-scope-hash] duplicate of iter ${dupEntry.iteration} (${scopeHash.slice(0, 12)}) | ${description}`;
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', '-', '0', 'skip', 'skip', '-', 'discard', dupDesc], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
        emitJson({
          status: 'discard',
          duplicate_of_iteration: dupEntry.iteration,
          scope_hash: scopeHash,
          iteration,
          ...loopExtras,
        });
        process.exit(0);
      }
    }
  }

  const diffInfo = !isBaseline
    ? inspectCandidateDiff(manifest, changedFilesSnapshot, scopeCheck.tracked_changed, scopeCheck.new_untracked, { targetRoot: evalRoot })
    : null;
  diffStatsSnapshot = diffInfo
    ? {
        files_count: diffInfo.changed_files.length,
        lines_added: diffInfo.lines_added,
        lines_deleted: diffInfo.lines_deleted,
        total_changed_lines: diffInfo.total_changed_lines,
        touched_symbols: diffInfo.touched_symbols,
      }
    : null;
  consistencyWarnings = diffInfo
    ? checkDiffClaimConsistency(description, diffInfo)
    : [];
  antiGamingWarnings = diffInfo
    ? (diffInfo.anti_gaming_warnings || [])
    : [];

  const simHint = (!isBaseline && !noSim && predictedTargets.length === 0 && prevDiagnostics)
    ? (() => {
        const idx = extractDiagnosticsIndex(prevDiagnostics);
        if (!idx.hasBucketList || idx.buckets.size === 0) return null;
        const names = Array.from(idx.buckets.values()).map((b) => b.name).slice(0, 8);
        return `prev_diagnostics had top_error_buckets (${names.join(', ')}); pass --predict-buckets on future iterations for causal SIM verification`;
      })()
    : null;

  function finishNonBaselineControl(status) {
    return applyLoopControl(manifest, manifestPath, status);
  }

  // Phase E: Mint 6-field evalLease and transition checked_out -> evaluating before Stage 1 Verify
  let isSubsetRepair = false;
  if (!isBaseline && repairTokenDoc) {
    let phaseEError = null;
    withRepairLock(runDirAbs, () => {
      const cur = readRepairTokenDoc(runDirAbs, repairOfFlag);
      if (!cur || cur.status !== 'checked_out' || Number(cur.attempts_left) !== 0) {
        phaseEError = { code: 3, status: 'repair-token-invalid', token_status: cur?.status || null };
        return;
      }
      if (Number(cur.rubric_epoch ?? 1) !== Number(manifest.rubric_epoch ?? 1) || cur.base_sha !== manifest.incumbent?.sha || isIsoExpired(cur.expires_at, Date.now())) {
        phaseEError = { code: 3, status: 'repair-stale', repair_token: repairOfFlag };
        return;
      }
      const leaseStart = new Date().toISOString();
      const leaseSec = computeEvalLeaseSec(manifest);
      const leaseObj = {
        token: repairOfFlag,
        eval_pid: process.pid,
        eval_host: os.hostname(),
        eval_started_at: leaseStart,
        eval_nonce: crypto.randomUUID(),
        rubric_epoch: Number(manifest.rubric_epoch ?? 1),
      };
      cur.status = 'evaluating';
      cur.eval_pid = leaseObj.eval_pid;
      cur.eval_host = leaseObj.eval_host;
      cur.eval_started_at = leaseObj.eval_started_at;
      cur.eval_nonce = leaseObj.eval_nonce;
      cur.eval_expires_at = new Date(Date.now() + leaseSec * 1000).toISOString();
      writeRepairTokenDoc(runDirAbs, cur);
      evalLease = leaseObj;
      repairTokenDoc = cur;
    });
    if (phaseEError) {
      cleanupEvalWorktree();
      emitJson({ ok: false, iteration, ...phaseEError });
      process.exit(phaseEError.code);
    }
    const origFiles = new Set((repairTokenDoc.changed_files || []).map(toPosix));
    isSubsetRepair = Boolean(
      repairTokenDoc.base_sha === manifest.incumbent?.sha &&
      Number(repairTokenDoc.rubric_epoch ?? 1) === Number(manifest.rubric_epoch ?? 1) &&
      scopeCheck.changed_files.length > 0 &&
      scopeCheck.changed_files.every((f) => origFiles.has(toPosix(f)))
    );
  }

  // Stage 1: Verify
  const vRun = runShellCmd(manifest.verify_cmd, evalRoot, manifest.timeout_sec);
  if (vRun.status !== 0 || vRun.timedOut) {
    if (!isBaseline && !noRollback) rollbackCandidate();
    settleEvaluating('exhausted', 'verify-crash');
    maybeRecordSeen('crash');
    appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', '-', '-', '-', 'fail', '-', 'crash', description], { parent_sha: isBaseline ? null : (manifest.incumbent?.sha || null), from_sha: fromSha, agent_meta: agentMeta });
    emitJson({
      status: 'crash',
      stage: 'verify',
      iteration,
      timed_out: vRun.timedOut,
      exit_code: vRun.status,
      stderr_tail: vRun.stderr.slice(-1200),
    });
    process.exit(isBaseline ? 1 : 0);
  }

  const vParsed = parseEvalOutput(vRun.stdout);
  if (!vParsed.ok || vParsed.metric === null) {
    if (!isBaseline && !noRollback) rollbackCandidate();
    settleEvaluating('exhausted', 'metric-error');
    maybeRecordSeen('metric-error');
    appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', '-', '-', '-', 'fail', '-', 'metric-error', description], { parent_sha: isBaseline ? null : (manifest.incumbent?.sha || null), from_sha: fromSha, agent_meta: agentMeta });
    emitJson({
      status: 'metric-error',
      iteration,
      error: vParsed.error || 'missing-metric',
      stdout_tail: vRun.stdout.slice(-1200),
    });
    process.exit(isBaseline ? 1 : 0);
  }

  const metric = vParsed.metric;
  const dir = manifest.direction;
  const isParetoMode = manifest.objective_mode === 'pareto' && Array.isArray(manifest.objectives) && manifest.objectives.length >= 2;
  const paretoFrontierPath = path.join(runDirAbs, manifest.pareto_file || PARETO_FRONTIER_FILE);
  let candObjectives = null;
  let paretoEval = null;
  if (isParetoMode) {
    const objRes = extractObjectivesFromEval(vParsed, manifest);
    if (!objRes.ok) {
      if (!isBaseline && !noRollback) rollbackCandidate();
      settleEvaluating('exhausted', 'pareto-missing-objectives');
      appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, '0', 'skip', 'skip', '-', 'metric-error', description], { parent_sha: isBaseline ? null : (manifest.incumbent?.sha || null), from_sha: fromSha, agent_meta: agentMeta });
      emitJson({
        status: 'metric-error',
        iteration,
        error: `Missing numeric objectives for pareto mode: ${objRes.missing.join(', ')}`,
      });
      process.exit(isBaseline ? 1 : 0);
    }
    candObjectives = objRes.objectives;
  }
  const delta = isBaseline
    ? 0
    : dir === 'lower_is_better'
      ? manifest.incumbent.metric - metric
      : metric - manifest.incumbent.metric;

  if (!isBaseline && isParetoMode) {
    const curFrontier = loadParetoFrontier(paretoFrontierPath, manifest.objectives);
    paretoEval = evaluateCandidateAgainstFrontier(
      curFrontier.points,
      candObjectives,
      manifest.objectives,
      manifest.metric,
      dir,
      manifest.incumbent?.objectives || null,
      manifest.min_delta,
      PARETO_EPS
    );
    if (paretoEval.dominated) {
      if (!noRollback) rollbackCandidate();
      settleEvaluating('exhausted', paretoEval.duplicate ? 'pareto-duplicate' : 'pareto-dominated');
      maybeRecordSeen('discard');
      const stage1Items = extractItemScoresFromDiagnostics(vParsed.diagnostics);
      const regretDigest = recordRejectedRegret(stage1Items);
      const simUpdate = maybeRecordSim('discard', {
        metricAfter: metric,
        deltaVal: delta,
        currDiagnostics: vParsed.diagnostics,
      });
      const loopExtras = finishNonBaselineControl('discard');
      appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), 'skip', 'skip', '-', 'discard', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
      emitJson({
        status: 'discard',
        pareto_status: paretoEval.duplicate ? 'duplicate' : 'dominated',
        dominated_by_sha: paretoEval.dominated_by_sha,
        iteration,
        metric,
        incumbent_metric: manifest.incumbent.metric,
        delta,
        objectives: candObjectives,
        diagnostics: vParsed.diagnostics,
        ...(diffStatsSnapshot ? { diff_stats: diffStatsSnapshot } : {}),
        ...(consistencyWarnings.length > 0 ? { consistency_warnings: consistencyWarnings } : {}),
        anti_gaming_warnings: antiGamingWarnings,
        ...loopExtras,
        ...(simUpdate ? { sim_update: simUpdate } : {}),
        ...(simHint ? { sim_hint: simHint } : {}),
        ...(regretDigest ? { regret_counts: regretDigest.counts } : {}),
      });
      process.exit(0);
    }
  } else if (!isBaseline && (delta <= 0 || delta < manifest.min_delta)) {
    if (!noRollback) rollbackCandidate();
    settleEvaluating('exhausted', 'discard');
    maybeRecordSeen('discard');
    const stage1Items = extractItemScoresFromDiagnostics(vParsed.diagnostics);
    const regretDigest = recordRejectedRegret(stage1Items);
    const simUpdate = maybeRecordSim('discard', {
      metricAfter: metric,
      deltaVal: delta,
      currDiagnostics: vParsed.diagnostics,
    });
    const loopExtras = finishNonBaselineControl('discard');
    appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), 'skip', 'skip', '-', 'discard', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
    emitJson({
      status: 'discard',
      iteration,
      metric,
      incumbent_metric: manifest.incumbent.metric,
      delta,
      min_delta: manifest.min_delta,
      diagnostics: vParsed.diagnostics,
      ...(diffStatsSnapshot ? { diff_stats: diffStatsSnapshot } : {}),
      ...(consistencyWarnings.length > 0 ? { consistency_warnings: consistencyWarnings } : {}),
      anti_gaming_warnings: antiGamingWarnings,
      ...loopExtras,
      ...(simUpdate ? { sim_update: simUpdate } : {}),
      ...(simHint ? { sim_hint: simHint } : {}),
      ...(regretDigest ? { regret_counts: regretDigest.counts } : {}),
    });
    process.exit(0);
  }

  // Stage 1.5: Flip, Soft-HURT & verify.* Guard Gate + Clustered Paired Bootstrap (before Confirm)
  const mergedGuardMetrics = {};
  mergeStageGuardMetrics(mergedGuardMetrics, 'verify', vParsed.guard_metrics, metric);
  const candItemInfo = extractItemScoresFromDiagnostics(vParsed.diagnostics);
  let baselineDuplicateItemId = false;
  let softHurtRes = null;

  if (isBaseline) {
    if (softHurtCfg.mode === 'enforce') {
      let baseUnpinnedReason = null;
      if (!candItemInfo.present) baseUnpinnedReason = 'missing-item-scores';
      else if (candItemInfo.hasDuplicateId) baseUnpinnedReason = 'duplicate-item-id';
      else if (candItemInfo.exceededCap) baseUnpinnedReason = 'item-cap-exceeded';
      else if (candItemInfo.items.length === 0) baseUnpinnedReason = 'empty-item-scores';
      else if (hasUnscoreableItems(candItemInfo.items)) baseUnpinnedReason = 'invalid-item-score';
      if (baseUnpinnedReason) {
        emitJson({
          status: 'soft-hurt-baseline-unpinned',
          iteration: 0,
          reason: baseUnpinnedReason,
        });
        process.exit(1);
      }
    }
    if (candItemInfo.present) {
      if (candItemInfo.hasDuplicateId) {
        baselineDuplicateItemId = true;
      } else {
        mergeStageGuardMetrics(mergedGuardMetrics, 'verify', {
          pass_to_fail_count: 0,
          pass_to_fail_rate: 0,
          high_cost_flip_count: 0,
        }, null);
        mergeVerifyOnlySoftHurtMetrics(mergedGuardMetrics, SOFT_HURT_ZERO_METRICS);
      }
    }
  } else {
    let stage15FailureReason = null;
    let matchedPairs = null;
    let highCostFlipCount = 0;
    let softHurtPairs = null;

    // Stage 1.5a: Pair & Export metrics BEFORE evaluateGuardRules
    if (candItemInfo.hasDuplicateId) {
      stage15FailureReason = 'duplicate-item-id';
    } else if (manifest.incumbent_items_sha || softHurtCfg.mode === 'enforce') {
      if (!candItemInfo.present) {
        stage15FailureReason = 'missing-item-scores';
      } else if (candItemInfo.exceededCap) {
        stage15FailureReason = 'item-cap-exceeded';
      } else if (candItemInfo.items.length === 0) {
        stage15FailureReason = 'empty-item-scores';
      } else if (!manifest.incumbent_items_sha) {
        stage15FailureReason = 'missing-incumbent-items';
      } else {
        const incItems = loadIncumbentItemsSnapshot(runDirAbs);
        if (!incItems) {
          stage15FailureReason = 'missing-incumbent-items';
        } else {
          const flipRes = computeItemFlipMetrics(incItems, candItemInfo.items);
          if (!flipRes.ok) {
            stage15FailureReason = flipRes.reason;
          } else {
            matchedPairs = flipRes.matched_pairs;
            highCostFlipCount = flipRes.high_cost_flip_count;
            softHurtPairs = matchedPairs;
            mergeStageGuardMetrics(mergedGuardMetrics, 'verify', {
              pass_to_fail_count: flipRes.pass_to_fail_count,
              pass_to_fail_rate: flipRes.pass_to_fail_rate,
              high_cost_flip_count: flipRes.high_cost_flip_count,
            }, null);
          }
        }
      }
    } else if (
      softHurtCfg.mode === 'observe' &&
      candItemInfo.source === 'case_outcomes' &&
      !candItemInfo.exceededCap &&
      candItemInfo.items.length > 0 &&
      manifest.incumbent?.has_diag !== false &&
      prevDiagnostics
    ) {
      const prevItemInfo = extractItemScoresFromDiagnostics(prevDiagnostics);
      if (prevItemInfo.source === 'case_outcomes' && !prevItemInfo.exceededCap && !prevItemInfo.hasDuplicateId && prevItemInfo.items.length > 0) {
        const oppRes = computeItemFlipMetrics(prevItemInfo.items, candItemInfo.items);
        if (oppRes.ok) {
          softHurtPairs = oppRes.matched_pairs;
          highCostFlipCount = oppRes.high_cost_flip_count;
        }
      }
    }

    if (!stage15FailureReason && softHurtCfg.mode !== 'off' && softHurtPairs) {
      const effectiveSoftHurtCfg = isSubsetRepair ? { ...softHurtCfg, margin: 0 } : softHurtCfg;
      softHurtRes = computeSoftHurtMetrics(softHurtPairs, dir, effectiveSoftHurtCfg, highCostFlipCount);
      if (softHurtRes.ok === false) {
        stage15FailureReason = softHurtRes.reason;
      } else if (softHurtRes.metrics) {
        mergeVerifyOnlySoftHurtMetrics(mergedGuardMetrics, softHurtRes.metrics);
      }
    }

    // Stage 1.5b: Gate in legacy precedence order
    const verifyOnlyRules = (manifest.guard_metric_rules || []).filter((r) => /^\s*verify\./.test(String(r || '')));
    const vRulesEval = evaluateGuardRules(verifyOnlyRules, mergedGuardMetrics);
    if (!stage15FailureReason && vParsed.guard_passed === false) {
      stage15FailureReason = 'verify-inline-guard-false';
    } else if (!stage15FailureReason && !vRulesEval.passed) {
      stage15FailureReason = 'verify-guard-metric-violated';
    }

    if (stage15FailureReason) {
      if (!noRollback) rollbackCandidate();
      settleEvaluating('exhausted', stage15FailureReason);
      maybeRecordSeen('guard-fail');
      const regretDigest = recordRejectedRegret(candItemInfo);
      const simUpdate = maybeRecordSim('guard-fail', { metricAfter: metric, deltaVal: delta, currDiagnostics: vParsed.diagnostics });
      const loopExtras = finishNonBaselineControl('guard-fail');
      appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), 'skip', 'fail', verifyOnlyRules.length > 0 ? vRulesEval.summary : stage15FailureReason, 'guard-fail', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
      emitJson({
        status: 'guard-fail',
        stage: 'verify-flip-guard',
        iteration,
        metric,
        delta,
        reason: stage15FailureReason,
        guard_metrics: mergedGuardMetrics,
        guard_rules: vRulesEval.details,
        ...(softHurtRes ? { soft_hurt: softHurtRes } : {}),
        ...(diffStatsSnapshot ? { diff_stats: diffStatsSnapshot } : {}),
        ...(consistencyWarnings.length > 0 ? { consistency_warnings: consistencyWarnings } : {}),
        anti_gaming_warnings: antiGamingWarnings,
        ...loopExtras,
        ...(simUpdate ? { sim_update: simUpdate } : {}),
        ...(simHint ? { sim_hint: simHint } : {}),
        ...(regretDigest ? { regret_counts: regretDigest.counts } : {}),
      });
      process.exit(0);
    }

    if (softHurtCfg.mode === 'enforce' && softHurtRes && softHurtRes.ok && !softHurtRes.passed) {
      const shStatus = softHurtRes.hard_guard_fail ? 'guard-fail' : 'soft-hurt-fail';
      // Check 1-shot isolated-regression scoped repair eligibility (Batch 2)
      let repairSkipped = null;
      let repairEligible = false;
      if (!softHurtRes.hard_guard_fail && !repairOfFlag) {
        const hc = softHurtRes.metrics?.hurt_count ?? 0;
        const gc = softHurtRes.metrics?.gain_count ?? 0;
        if (hc >= 1 && hc <= softHurtCfg.repair_max && gc >= hc) {
          if (noRollback) {
            repairSkipped = 'no-rollback-flag';
          } else {
            const swarmStateAdv = readJsonFileOrNull(path.join(runDirAbs, 'swarm-state.json'));
            if (swarmStateAdv && Number.isFinite(swarmStateAdv.budget) && Number(swarmStateAdv.evaluations_used || 0) >= Number(swarmStateAdv.budget)) {
              repairSkipped = 'budget-exhausted';
            } else {
              repairEligible = true;
            }
          }
        }
      }
      if (repairEligible) {
        const capRes = captureTempIndexPatch(evalRoot, scopeCheck.changed_files);
        if (!capRes.ok) {
          repairSkipped = capRes.reason;
        } else {
          const rToken = `R-${iteration}-${crypto.randomBytes(4).toString('hex')}`;
          const rExpiresAt = new Date(Date.now() + DEFAULT_REPAIR_TTL_SEC * 1000).toISOString();
          const { patchPath } = repairTokenPaths(runDirAbs, rToken);
          const tokenDoc = {
            token: rToken,
            base_sha: manifest.incumbent.sha,
            candidate_sha: fromSha || null,
            worker: workerFlag || null,
            rubric_epoch: Number(manifest.rubric_epoch ?? 1),
            proposal_id: null,
            claimed_worktree: null,
            changed_files: scopeCheck.changed_files,
            hurt_items: softHurtRes.hurt_items || [],
            gain_items: softHurtRes.gain_items || [],
            scope_hash: scopeHash,
            patch_sha256: capRes.sha256,
            attempts_left: 1,
            repair_ttl_sec: DEFAULT_REPAIR_TTL_SEC,
            status: 'staging',
            eval_pid: null,
            eval_host: null,
            eval_started_at: null,
            eval_nonce: null,
            eval_expires_at: null,
            created_at: nowIso,
            expires_at: rExpiresAt,
          };
          withRepairLock(runDirAbs, () => {
            fs.mkdirSync(repairsDirForRun(runDirAbs), { recursive: true });
            writeFileAtomic(patchPath, capRes.buffer);
            writeRepairTokenDoc(runDirAbs, tokenDoc);
            if (sha256File(patchPath) !== capRes.sha256) {
              tokenDoc.status = 'exhausted';
              tokenDoc.settle_reason = 'patch-verify-failed';
              writeRepairTokenDoc(runDirAbs, tokenDoc);
              cleanupEvalWorktree();
              die('Repair patch SHA256 verification failed after write');
            }
            tokenDoc.status = 'pending';
            writeRepairTokenDoc(runDirAbs, tokenDoc);
          });
          try {
            rollbackCandidate();
          } catch (rbErr) {
            withRepairLock(runDirAbs, () => {
              const cur = readRepairTokenDoc(runDirAbs, rToken);
              if (cur) {
                cur.status = 'rollback_failed';
                cur.settle_reason = rbErr.message;
                writeRepairTokenDoc(runDirAbs, cur);
              }
            });
            cleanupEvalWorktree();
            die(`Rollback failed after staging repair token ${rToken}: ${rbErr.message}`, 1);
          }
          maybeRecordSeen('repair-requested');
          const regretDigest = recordRejectedRegret(candItemInfo);
          appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), 'skip', 'fail', `${softHurtRes.reason}:${rToken}`, 'repair-requested', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
          emitJson({
            status: 'repair-requested',
            stage: 'soft-hurt-gate',
            iteration,
            metric,
            delta,
            reason: softHurtRes.reason,
            repair_token: rToken,
            repair_expires_at: rExpiresAt,
            hurt_items: softHurtRes.hurt_items || [],
            gain_items: softHurtRes.gain_items || [],
            guard_metrics: mergedGuardMetrics,
            soft_hurt: softHurtRes,
            ...(diffStatsSnapshot ? { diff_stats: diffStatsSnapshot } : {}),
            ...(consistencyWarnings.length > 0 ? { consistency_warnings: consistencyWarnings } : {}),
            anti_gaming_warnings: antiGamingWarnings,
            ...(simHint ? { sim_hint: simHint } : {}),
            ...(regretDigest ? { regret_counts: regretDigest.counts } : {}),
          });
          process.exit(0);
        }
      }
      if (!noRollback) rollbackCandidate();
      settleEvaluating('exhausted', softHurtRes.reason);
      maybeRecordSeen(shStatus);
      const regretDigest = recordRejectedRegret(candItemInfo);
      const simUpdate = maybeRecordSim(shStatus, { metricAfter: metric, deltaVal: delta, currDiagnostics: vParsed.diagnostics });
      const loopExtras = finishNonBaselineControl(shStatus);
      appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), 'skip', 'fail', softHurtRes.reason, shStatus, description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
      emitJson({
        status: shStatus,
        stage: 'soft-hurt-gate',
        iteration,
        metric,
        delta,
        reason: softHurtRes.reason,
        ...(repairSkipped ? { repair_skipped: repairSkipped } : {}),
        guard_metrics: mergedGuardMetrics,
        soft_hurt: softHurtRes,
        ...(diffStatsSnapshot ? { diff_stats: diffStatsSnapshot } : {}),
        ...(consistencyWarnings.length > 0 ? { consistency_warnings: consistencyWarnings } : {}),
        anti_gaming_warnings: antiGamingWarnings,
        ...loopExtras,
        ...(simUpdate ? { sim_update: simUpdate } : {}),
        ...(simHint ? { sim_hint: simHint } : {}),
        ...(regretDigest ? { regret_counts: regretDigest.counts } : {}),
      });
      process.exit(0);
    }

    if (manifest.bootstrap_ci === true && matchedPairs && !candItemInfo.exceededCap) {
      const boot = runClusteredPairedBootstrap(matchedPairs, dir, Number(manifest.bootstrap_alpha ?? 0.05), 1000);
      if (!boot.skipped && !boot.passed) {
        if (!noRollback) rollbackCandidate();
        settleEvaluating('exhausted', 'discard-noise');
        maybeRecordSeen('discard-noise');
        const regretDigest = recordRejectedRegret(candItemInfo);
        const simUpdate = maybeRecordSim('discard-noise', { metricAfter: metric, deltaVal: delta, currDiagnostics: vParsed.diagnostics });
        const loopExtras = finishNonBaselineControl('discard-noise');
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), 'skip', 'skip', '-', 'discard-noise', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
        emitJson({
          status: 'discard-noise',
          stage: 'cluster-bootstrap',
          iteration,
          metric,
          delta,
          bootstrap: boot,
          ...(softHurtRes ? { soft_hurt: softHurtRes } : {}),
          ...(diffStatsSnapshot ? { diff_stats: diffStatsSnapshot } : {}),
          ...(consistencyWarnings.length > 0 ? { consistency_warnings: consistencyWarnings } : {}),
          anti_gaming_warnings: antiGamingWarnings,
          ...loopExtras,
          ...(simUpdate ? { sim_update: simUpdate } : {}),
          ...(simHint ? { sim_hint: simHint } : {}),
          ...(regretDigest ? { regret_counts: regretDigest.counts } : {}),
        });
        process.exit(0);
      }
    }
  }

  let confirmStatus = manifest.confirm_cmd ? 'pass' : '-';
  let confirmMetric = null;
  let confirmStats = null;
  const confirmMinDelta = Number(manifest.confirm_min_delta ?? 0);
  const confirmTimeout = manifest.confirm_timeout_sec || manifest.timeout_sec;

  if (manifest.confirm_cmd) {
    const seeds = Array.isArray(manifest.confirm_seeds) ? manifest.confirm_seeds : [];
    if (seeds.length > 0 && manifest.confirm_cmd.includes('{seed}')) {
      const seedResults = [];
      const seedGuardValues = {};
      let anySeedCrashed = false;
      let anySeedNoise = false;
      let crashDetail = null;
      let failDetail = null;

      for (const seed of seeds) {
        const seedCmd = manifest.confirm_cmd.replaceAll('{seed}', String(seed));
        const cRun = runShellCmd(seedCmd, evalRoot, confirmTimeout);
        if (cRun.status !== 0 || cRun.timedOut) {
          anySeedCrashed = true;
          crashDetail = {
            seed,
            timed_out: cRun.timedOut,
            exit_code: cRun.status,
            stderr_tail: cRun.stderr.slice(-1200),
          };
          break;
        }
        const cParsed = parseEvalOutput(cRun.stdout);
        Object.assign(mergedGuardMetrics, cParsed.guard_metrics || {});
        for (const [gk, gv] of Object.entries(cParsed.guard_metrics || {})) {
          if (typeof gv === 'number' && Number.isFinite(gv)) {
            if (!seedGuardValues[gk]) seedGuardValues[gk] = [];
            seedGuardValues[gk].push(gv);
          }
        }
        const verdictUpper = cParsed.verdict ? String(cParsed.verdict).toUpperCase() : '';
        if (cParsed.passed === false || verdictUpper === 'DISCARD_NOISE') {
          anySeedNoise = true;
          failDetail = { seed, parsed: cParsed };
          break;
        }
        if (cParsed.metric === null || cParsed.metric === undefined) {
          anySeedCrashed = true;
          crashDetail = {
            seed,
            timed_out: false,
            exit_code: cRun.status,
            stderr_tail: cRun.stderr.slice(-1200),
            stdout_tail: cRun.stdout.slice(-1200),
            error: cParsed.error || 'unparseable-confirm-output',
            parsed: cParsed,
          };
          break;
        }
        seedResults.push({ seed, metric: cParsed.metric });
      }

      if (anySeedCrashed) {
        if (!isBaseline && !noRollback) rollbackCandidate();
        settleEvaluating('exhausted', 'confirm-crash');
        maybeRecordSeen('crash');
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), 'fail', 'skip', '-', 'crash', description], { parent_sha: isBaseline ? null : (manifest.incumbent?.sha || null), from_sha: fromSha, agent_meta: agentMeta });
        emitJson({
          status: 'crash',
          stage: 'confirm-multi-seed',
          iteration,
          metric,
          delta,
          timed_out: Boolean(crashDetail?.timed_out),
          exit_code: crashDetail?.exit_code ?? 0,
          stderr_tail: crashDetail?.stderr_tail ?? '',
          detail: crashDetail,
          ...(!isBaseline ? { anti_gaming_warnings: antiGamingWarnings } : {}),
          ...(simHint ? { sim_hint: simHint } : {}),
        });
        process.exit(isBaseline ? 1 : 0);
      }

      if (anySeedNoise) {
        if (!isBaseline && !noRollback) rollbackCandidate();
        settleEvaluating('exhausted', 'confirm-noise');
        const stLabel = isBaseline ? 'crash' : 'discard-noise';
        const finiteSeedMetrics = [
          ...seedResults.map((r) => r.metric),
          ...(typeof failDetail?.parsed?.metric === 'number' && Number.isFinite(failDetail.parsed.metric)
            ? [failDetail.parsed.metric]
            : []),
        ];
        const partialConfirmMean = finiteSeedMetrics.length > 0
          ? finiteSeedMetrics.reduce((a, b) => a + b, 0) / finiteSeedMetrics.length
          : null;
        maybeRecordSeen(stLabel);
        const simUpdate = stLabel === 'discard-noise'
          ? maybeRecordSim('discard-noise', { metricAfter: metric, deltaVal: delta, confirmVal: partialConfirmMean, currDiagnostics: vParsed.diagnostics })
          : null;
        const loopExtras = !isBaseline ? finishNonBaselineControl('discard-noise') : {};
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), 'fail', 'skip', '-', stLabel, description], { parent_sha: isBaseline ? null : (manifest.incumbent?.sha || null), from_sha: fromSha, agent_meta: agentMeta });
        emitJson({ status: stLabel, stage: 'confirm-multi-seed', iteration, metric, delta, confirm_metric: partialConfirmMean, detail: failDetail, ...(!isBaseline ? { anti_gaming_warnings: antiGamingWarnings } : {}), ...loopExtras, ...(simUpdate ? { sim_update: simUpdate } : {}) });
        process.exit(isBaseline ? 1 : 0);
      }

      const vals = seedResults.map((r) => r.metric);
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const variance = vals.reduce((acc, v) => acc + (v - mean) ** 2, 0) / vals.length;
      const stddev = Math.sqrt(variance);
      confirmMetric = mean;
      confirmStats = { seeds, values: vals, mean, stddev };
      for (const [gk, arr] of Object.entries(seedGuardValues)) {
        if (arr.length > 0 && !/^(verify|confirm|guard)\./.test(gk)) {
          mergedGuardMetrics[`confirm.${gk}`] = arr.reduce((a, b) => a + b, 0) / arr.length;
        }
      }
      mergedGuardMetrics['confirm.metric'] = mean;
      mergedGuardMetrics['confirm.mean'] = mean;
      mergedGuardMetrics['confirm.stddev'] = stddev;

      if (!isBaseline && manifest.incumbent.confirm_metric !== null && manifest.incumbent.confirm_metric !== undefined) {
        const cDelta = dir === 'lower_is_better'
          ? manifest.incumbent.confirm_metric - mean
          : mean - manifest.incumbent.confirm_metric;
        const passesMin = cDelta > 0 && cDelta >= confirmMinDelta;
        const passesSigma = stddev === 0 ? cDelta > 0 : cDelta >= 1.5 * stddev;
        if (!passesMin || !passesSigma) {
          if (!noRollback) rollbackCandidate();
          settleEvaluating('exhausted', 'confirm-multi-seed-noise');
          maybeRecordSeen('discard-noise');
          const simUpdate = maybeRecordSim('discard-noise', {
            metricAfter: metric,
            deltaVal: delta,
            confirmVal: mean,
            currDiagnostics: vParsed.diagnostics,
          });
          const loopExtras = finishNonBaselineControl('discard-noise');
          appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), 'fail', 'skip', '-', 'discard-noise', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
          emitJson({
            status: 'discard-noise',
            stage: 'confirm-multi-seed',
            iteration,
            metric,
            delta,
            confirm_mean: mean,
            confirm_stddev: stddev,
            confirm_delta: cDelta,
            required_min_delta: confirmMinDelta,
            required_sigma: 1.5 * stddev,
            seed_values: vals,
            incumbent_confirm_metric: manifest.incumbent.confirm_metric,
            ...(diffStatsSnapshot ? { diff_stats: diffStatsSnapshot } : {}),
            ...(consistencyWarnings.length > 0 ? { consistency_warnings: consistencyWarnings } : {}),
            anti_gaming_warnings: antiGamingWarnings,
            ...loopExtras,
            ...(simUpdate ? { sim_update: simUpdate } : {}),
            ...(simHint ? { sim_hint: simHint } : {}),
          });
          process.exit(0);
        }
      }
    } else {
      const cRun = runShellCmd(manifest.confirm_cmd, evalRoot, confirmTimeout);
      if (cRun.status !== 0 || cRun.timedOut) {
        if (!isBaseline && !noRollback) rollbackCandidate();
        settleEvaluating('exhausted', 'confirm-crash');
        maybeRecordSeen('crash');
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), 'fail', 'skip', '-', 'crash', description], { parent_sha: isBaseline ? null : (manifest.incumbent?.sha || null), from_sha: fromSha, agent_meta: agentMeta });
        emitJson({
          status: 'crash',
          stage: 'confirm',
          iteration,
          metric,
          delta,
          timed_out: cRun.timedOut,
          exit_code: cRun.status,
          stderr_tail: cRun.stderr.slice(-1200),
          ...(!isBaseline ? { anti_gaming_warnings: antiGamingWarnings } : {}),
          ...(simHint ? { sim_hint: simHint } : {}),
        });
        process.exit(isBaseline ? 1 : 0);
      }

      const cParsed = parseEvalOutput(cRun.stdout);
      const verdictUpper = cParsed.verdict ? String(cParsed.verdict).toUpperCase() : '';
      if (
        (cParsed.metric === null || cParsed.metric === undefined) &&
        cParsed.passed !== false &&
        cParsed.passed !== true &&
        verdictUpper !== 'DISCARD_NOISE'
      ) {
        if (!isBaseline && !noRollback) rollbackCandidate();
        settleEvaluating('exhausted', 'confirm-parse-crash');
        maybeRecordSeen('crash');
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), 'fail', 'skip', '-', 'crash', description], { parent_sha: isBaseline ? null : (manifest.incumbent?.sha || null), from_sha: fromSha, agent_meta: agentMeta });
        emitJson({
          status: 'crash',
          stage: 'confirm',
          iteration,
          metric,
          delta,
          timed_out: false,
          exit_code: cRun.status,
          stderr_tail: cRun.stderr.slice(-1200),
          error: cParsed.error || 'unparseable-confirm-output',
          stdout_tail: cRun.stdout.slice(-1200),
          ...(!isBaseline ? { anti_gaming_warnings: antiGamingWarnings } : {}),
          ...(simHint ? { sim_hint: simHint } : {}),
        });
        process.exit(isBaseline ? 1 : 0);
      }

      mergeStageGuardMetrics(mergedGuardMetrics, 'confirm', cParsed.guard_metrics, cParsed.metric);
      if (typeof cParsed.metric === 'number' && Number.isFinite(cParsed.metric)) {
        confirmMetric = cParsed.metric;
      }
      let confirmPassed = true;
      if (verdictUpper === 'DISCARD_NOISE') {
        confirmPassed = false;
      } else if (cParsed.passed === false) {
        confirmPassed = false;
      } else if (confirmMetric !== null && confirmMetric !== undefined) {
        if (!isBaseline && manifest.incumbent.confirm_metric !== null && manifest.incumbent.confirm_metric !== undefined) {
          const cDelta = dir === 'lower_is_better'
            ? manifest.incumbent.confirm_metric - confirmMetric
            : confirmMetric - manifest.incumbent.confirm_metric;
          if (cDelta <= 0 || cDelta < confirmMinDelta) {
            confirmPassed = false;
          }
        }
      }

      if (!confirmPassed) {
        if (!isBaseline && !noRollback) rollbackCandidate();
        settleEvaluating('exhausted', 'discard-noise');
        maybeRecordSeen('discard-noise');
        const regretDigest = !isBaseline ? recordRejectedRegret(candItemInfo) : null;
        const simUpdate = !isBaseline
          ? maybeRecordSim('discard-noise', { metricAfter: metric, deltaVal: delta, confirmVal: confirmMetric, currDiagnostics: vParsed.diagnostics })
          : null;
        const loopExtras = !isBaseline ? finishNonBaselineControl('discard-noise') : {};
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), 'fail', 'skip', '-', 'discard-noise', description], { parent_sha: isBaseline ? null : (manifest.incumbent?.sha || null), from_sha: fromSha, agent_meta: agentMeta });
        emitJson({
          status: 'discard-noise',
          stage: 'confirm',
          iteration,
          metric,
          delta,
          confirm_metric: confirmMetric,
          incumbent_confirm_metric: manifest.incumbent ? manifest.incumbent.confirm_metric : null,
          ...(softHurtRes ? { soft_hurt: softHurtRes } : {}),
          ...(diffStatsSnapshot ? { diff_stats: diffStatsSnapshot } : {}),
          ...(consistencyWarnings.length > 0 ? { consistency_warnings: consistencyWarnings } : {}),
          ...(!isBaseline ? { anti_gaming_warnings: antiGamingWarnings } : {}),
          ...loopExtras,
          ...(simUpdate ? { sim_update: simUpdate } : {}),
          ...(simHint ? { sim_hint: simHint } : {}),
          ...(regretDigest ? { regret_counts: regretDigest.counts } : {}),
        });
        process.exit(isBaseline ? 1 : 0);
      }
    }
  }

  // Stage 3: Guard + Guard-Metric
  let guardOk = true;
  let guardFailureReason = null;

  if (vParsed.guard_passed === false) {
    guardOk = false;
    guardFailureReason = 'verify-inline-guard-false';
  }

  if (manifest.guard_cmd) {
    const gRun = runShellCmd(manifest.guard_cmd, evalRoot, manifest.timeout_sec);
    const gParsed = parseEvalOutput(gRun.stdout);
    mergeStageGuardMetrics(mergedGuardMetrics, 'guard', gParsed.guard_metrics, gParsed.metric);
    if (gRun.status !== 0 || gRun.timedOut || gParsed.guard_passed === false || gParsed.passed === false) {
      guardOk = false;
      guardFailureReason = gRun.timedOut
        ? 'guard-timeout'
        : (gRun.status !== 0 ? `guard-exit-${gRun.status}` : 'guard-json-false');
    }
  }

  const rulesEval = evaluateGuardRules(manifest.guard_metric_rules, mergedGuardMetrics);
  if (baselineDuplicateItemId) {
    guardOk = false;
    guardFailureReason = 'duplicate-item-id';
  }
  if (!rulesEval.passed) {
    guardOk = false;
    guardFailureReason = guardFailureReason || 'guard-metric-violated';
  }

  if (!guardOk) {
    if (!isBaseline && !noRollback) rollbackCandidate();
    settleEvaluating('exhausted', guardFailureReason || 'guard-fail');
    maybeRecordSeen('guard-fail');
    const regretDigest = !isBaseline ? recordRejectedRegret(candItemInfo) : null;
    const simUpdate = !isBaseline
      ? maybeRecordSim('guard-fail', { metricAfter: metric, deltaVal: delta, confirmVal: confirmMetric, currDiagnostics: vParsed.diagnostics })
      : null;
    const loopExtras = !isBaseline ? finishNonBaselineControl('guard-fail') : {};
    appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), confirmStatus, 'fail', rulesEval.summary, 'guard-fail', description], { parent_sha: isBaseline ? null : (manifest.incumbent?.sha || null), from_sha: fromSha, agent_meta: agentMeta });
    emitJson({
      status: isBaseline ? 'baseline-guard-fail' : 'guard-fail',
      iteration,
      metric,
      delta,
      reason: guardFailureReason,
      guard_metrics: mergedGuardMetrics,
      guard_rules: rulesEval.details,
      ...(softHurtRes ? { soft_hurt: softHurtRes } : {}),
      ...(diffStatsSnapshot ? { diff_stats: diffStatsSnapshot } : {}),
      ...(consistencyWarnings.length > 0 ? { consistency_warnings: consistencyWarnings } : {}),
      ...(!isBaseline ? { anti_gaming_warnings: antiGamingWarnings } : {}),
      ...loopExtras,
      ...(simUpdate ? { sim_update: simUpdate } : {}),
      ...(simHint ? { sim_hint: simHint } : {}),
      ...(regretDigest ? { regret_counts: regretDigest.counts } : {}),
    });
    process.exit(isBaseline ? 1 : 0);
  }

  // Stage 4: Finalize baseline or keep
  if (isBaseline) {
    if (vParsed.diagnostics) {
      writeFileAtomic(
        path.join(runDirAbs, 'last_diagnostics.json'),
        JSON.stringify(vParsed.diagnostics, null, 2) + '\n'
      );
    }
    const baseObj = {
      sha: manifest.baseline_sha,
      metric,
      ...(isParetoMode ? { objectives: candObjectives } : {}),
      confirm_metric: confirmMetric,
      confirm_stats: confirmStats,
      guard_metrics: mergedGuardMetrics,
      has_diag: Boolean(vParsed.diagnostics),
      timestamp: nowIso,
    };
    const incObj = { ...baseObj, iteration: 0 };
    let regretDigest = null;

    const baselineParetoIntent = isParetoMode
      ? {
          frontier_path: paretoFrontierPath,
          entry: {
            sha: manifest.baseline_sha,
            iteration: 0,
            primary_metric: metric,
            objectives: candObjectives,
            pareto_ref: null,
            recorded_at: nowIso,
          },
          objectives: manifest.objectives,
          max_frontier: PARETO_MAX_FRONTIER,
        }
      : null;
    const baselineLedgerIntent = {
      tsv_line: formatTsvLine([0, nowIso, manifest.baseline_sha.slice(0, 12), metric, '0', confirmStatus, 'pass', rulesEval.summary, 'baseline', description]),
      iteration: 0,
      status: 'baseline',
      ts: nowIso,
      commit_sha: manifest.baseline_sha,
      parent_sha: null,
      from_sha: null,
      metric,
      agent_meta: agentMeta,
    };

    if (shouldPinIncumbentItems(manifest, candItemInfo)) {
      const normScale0 = softHurtCfg.scale === null ? computeNormScale0(candItemInfo.items) : null;
      const manifestForRegret = {
        ...manifest,
        incumbent_items_source: candItemInfo.source,
        soft_hurt: { ...softHurtCfg, norm_scale_0: normScale0 },
      };
      const streaksDoc = updateRegretStreaks(null, candItemInfo.items, null, manifestForRegret, 0, true);
      manifest = commitStateAndLedgerTx(
        manifestPath,
        runDirAbs,
        [
          { shaKey: 'incumbent_items_sha', file: 'incumbent_items.json', content: JSON.stringify(candItemInfo.items) + '\n' },
          { shaKey: 'regret_streaks_sha', file: 'regret-streaks.json', content: JSON.stringify(streaksDoc) + '\n' },
        ],
        (fresh) => {
          fresh.baseline = baseObj;
          fresh.incumbent = incObj;
          fresh.incumbent_items_source = candItemInfo.source;
          if (!fresh.soft_hurt || typeof fresh.soft_hurt !== 'object') {
            fresh.soft_hurt = { ...softHurtCfg };
          }
          if (fresh.soft_hurt.scale === null && normScale0 !== null) {
            fresh.soft_hurt.norm_scale_0 = normScale0;
          }
        },
        { paretoIntent: baselineParetoIntent, ledgerIntent: baselineLedgerIntent }
      );
      if (softHurtCfg.mode !== 'off') {
        regretDigest = buildRegretDigest({
          incItems: candItemInfo.items,
          compareItems: null,
          compareMode: 'baseline',
          streaksDoc,
          manifest,
          iteration: 0,
          lastRejectedSource: 'none',
        });
        writeRegretDigest(runDirAbs, regretDigest);
      }
    } else {
      manifest = commitStateAndLedgerTx(
        manifestPath,
        runDirAbs,
        [],
        (fresh) => {
          fresh.baseline = baseObj;
          fresh.incumbent = incObj;
        },
        { paretoIntent: baselineParetoIntent, ledgerIntent: baselineLedgerIntent }
      );
      if (softHurtCfg.mode === 'observe' && candItemInfo.source === 'case_outcomes' && !candItemInfo.exceededCap && candItemInfo.items.length > 0) {
        regretDigest = buildRegretDigest({
          incItems: candItemInfo.items,
          compareItems: null,
          compareMode: 'baseline',
          streaksDoc: null,
          manifest,
          iteration: 0,
          lastRejectedSource: 'none',
          itemsSourceOverride: 'case_outcomes',
        });
        writeRegretDigest(runDirAbs, regretDigest);
      }
    }
    appendGuardMarginRow(runDirAbs, manifest, {
      source: 'baseline',
      iteration: 0,
      sha: manifest.baseline_sha,
      metricsMap: mergedGuardMetrics,
    });
    writeGuardMarginDrift(manifest, runDirAbs, {
      incSha: manifest.baseline_sha,
      baseGuardMetrics: mergedGuardMetrics,
      incGuardMetrics: mergedGuardMetrics,
    });
    emitJson({
      status: 'baseline',
      iteration: 0,
      commit: manifest.baseline_sha,
      metric,
      confirm_metric: confirmMetric,
      confirm_stats: confirmStats,
      guard_metrics: mergedGuardMetrics,
      diagnostics: vParsed.diagnostics,
      ...(regretDigest ? { regret_counts: regretDigest.counts } : {}),
    });
    process.exit(0);
  }

  // Stage 4 keep gate: hold .repair.lock across 6-field CAS, clean-eval re-verify, commit, ff-only, last_diagnostics.json, tx & settlement
  const releaseStage4RepairLock = (evalLease || useCleanEval)
    ? acquireNamedLock(repairLockPathForRun(runDirAbs))
    : null;
  let commitSha = manifest.incumbent.sha;
  let lcKeep = null;
  let regretDigest = null;
  let paretoKeepMeta = null;
  let ffHookWarning = null;
  let stage4ExitPayload = null;
  let stage4ExitCode = 0;
  try {
    if (evalLease) {
      const freshDiskManifest = readJsonFileOrNull(manifestPath);
      const curTok = readRepairTokenDoc(runDirAbs, evalLease.token);
      const casOk = Boolean(
        freshDiskManifest &&
        freshDiskManifest.status !== 'closed' &&
        !freshDiskManifest.closed_at &&
        Number(freshDiskManifest.rubric_epoch ?? 1) === Number(evalLease.rubric_epoch) &&
        freshDiskManifest.incumbent?.sha === repairTokenDoc.base_sha &&
        curTok &&
        curTok.status === 'evaluating' &&
        curTok.eval_pid === evalLease.eval_pid &&
        curTok.eval_host === evalLease.eval_host &&
        curTok.eval_started_at === evalLease.eval_started_at &&
        curTok.eval_nonce === evalLease.eval_nonce &&
        Number(curTok.rubric_epoch ?? 1) === Number(evalLease.rubric_epoch)
      );
      if (!casOk) {
        settleEvaluating('exhausted', 'repair-lease-lost', { lockHeld: true });
        if (releaseStage4RepairLock) releaseStage4RepairLock();
        if (!noRollback) rollbackCandidate();
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), confirmStatus, 'fail', 'repair-lease-lost', 'repair-lease-lost', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
        emitJson({
          status: 'repair-lease-lost',
          stage: 'stage4-cas',
          iteration,
          repair_token: repairOfFlag,
          metric,
          delta,
        });
        process.exit(0);
      }
    }

    if (useCleanEval) {
      const evalTampered = verifyManifestHashes(manifest, {
        targetRoot: evalRoot,
        skipPaths: evalHoldoutOnlyPaths,
      });
      const repoTampered = verifyManifestHashes(manifest, { targetRoot: manifest.repo_root });
      const copiedCheck = verifyCopiedProtectedPaths(evalCopiedEntries);
      if (evalTampered.length > 0 || repoTampered.length > 0 || !copiedCheck.ok) {
        rollbackCandidate();
        settleEvaluating('exhausted', 'verifier-tampered', { lockHeld: true });
        if (releaseStage4RepairLock) releaseStage4RepairLock();
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), confirmStatus, 'fail', 'verifier-tampered', 'verifier-tampered', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
        emitJson({
          ok: false,
          status: 'verifier-tampered',
          stage: 'stage4-clean-eval-verify',
          iteration,
          tampered_eval: evalTampered,
          tampered_repo: repoTampered,
          tampered_copied: copiedCheck.mismatches,
        });
        process.exit(0);
      }
    }

    if (!noCommit) {
      const addRes = runGit(['add', '--', ...scopeCheck.changed_files], evalRoot);
      if (addRes.status !== 0) {
        if (!noRollback) rollbackCandidate();
        settleEvaluating('exhausted', 'hook-blocked', { lockHeld: true });
        if (releaseStage4RepairLock) releaseStage4RepairLock();
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), confirmStatus, 'pass', rulesEval.summary, 'hook-blocked', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
        emitJson({ status: 'hook-blocked', iteration, error: addRes.stderr });
        process.exit(0);
      }
      const commitMsg = `rsi(${manifest.module}): ${sanitizeTsvCell(description).slice(0, 120)}`;
      const cmRes = runGit(['commit', '-m', commitMsg], evalRoot);
      if (cmRes.status !== 0) {
        if (!noRollback) rollbackCandidate();
        settleEvaluating('exhausted', 'hook-blocked', { lockHeld: true });
        if (releaseStage4RepairLock) releaseStage4RepairLock();
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), confirmStatus, 'pass', rulesEval.summary, 'hook-blocked', description], { parent_sha: manifest.incumbent?.sha || null, from_sha: fromSha, agent_meta: agentMeta });
        emitJson({ status: 'hook-blocked', iteration, error: cmRes.stderr || cmRes.stdout });
        process.exit(0);
      }
      const revRes = runGit(['rev-parse', 'HEAD'], evalRoot);
      commitSha = revRes.stdout.trim();
    }

    if (isParetoMode && paretoEval && !paretoEval.advances_incumbent) {
      const incSha = manifest.incumbent.sha;
      const runSlug = sanitizeModuleSlug(path.basename(runDirAbs));
      const paretoRef = !noCommit ? `refs/autoresearch/pareto/${runSlug}/${commitSha.slice(0, 12)}` : null;
      if (paretoRef) {
        const urRes = runGit(['update-ref', paretoRef, commitSha], manifest.repo_root);
        if (urRes.status !== 0) {
          if (useCleanEval) cleanupEvalWorktree();
          else runGit(['reset', '--hard', incSha], manifest.repo_root);
          settleEvaluating('exhausted', 'hook-blocked', { lockHeld: true });
          if (releaseStage4RepairLock) releaseStage4RepairLock();
          appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, '-', metric, delta.toFixed(6), confirmStatus, 'pass', rulesEval.summary, 'hook-blocked', description], { parent_sha: incSha, from_sha: fromSha, agent_meta: agentMeta });
          emitJson({ status: 'hook-blocked', iteration, error: (urRes.stderr || urRes.stdout || 'git update-ref failed').trim() });
          process.exit(0);
        }
        if (!useCleanEval) {
          runGit(['reset', '--hard', incSha], manifest.repo_root);
        }
      }
      const tradeoffTx = commitStateAndLedgerTx(
        manifestPath,
        runDirAbs,
        [],
        null,
        {
          returnMeta: true,
          paretoIntent: {
            frontier_path: paretoFrontierPath,
            entry: {
              sha: commitSha,
              iteration,
              primary_metric: metric,
              objectives: candObjectives,
              pareto_ref: paretoRef,
              axis: axisFlag || null,
              recorded_at: nowIso,
            },
            objectives: manifest.objectives,
            max_frontier: PARETO_MAX_FRONTIER,
          },
          ledgerIntent: {
            tsv_line: formatTsvLine([iteration, nowIso, commitSha.slice(0, 12), metric, delta.toFixed(6), confirmStatus, 'pass', rulesEval.summary, 'pareto-tradeoff', description]),
            iteration,
            status: 'pareto-tradeoff',
            ts: nowIso,
            commit_sha: commitSha,
            from_sha: fromSha,
            metric,
            agent_meta: agentMeta,
          },
        }
      );
      manifest = tradeoffTx.manifest;
      const frontierMeta = tradeoffTx.paretoMeta || { frontier_size: 0, dominated_removed: 0 };
      settleEvaluating('exhausted', 'pareto-tradeoff', { lockHeld: true });
      cleanupEvalWorktree();
      if (releaseStage4RepairLock) releaseStage4RepairLock();
      const simUpdateTradeoff = maybeRecordSim('keep', {
        commitSha,
        metricAfter: metric,
        deltaVal: delta,
        confirmVal: confirmMetric,
        currDiagnostics: vParsed.diagnostics,
      });
      emitJson({
        ok: true,
        status: 'pareto-tradeoff',
        accepted_pareto: true,
        iteration,
        pareto_sha: commitSha,
        pareto_ref: paretoRef,
        incumbent_sha: incSha,
        metric,
        delta,
        objectives: candObjectives,
        frontier_size: frontierMeta.frontier_size,
        dominated_removed: frontierMeta.dominated_removed,
        ...(simUpdateTradeoff ? { sim_update: simUpdateTradeoff } : {}),
      });
      process.exit(0);
    }

    if (useCleanEval) {
      const incSha = manifest.incumbent.sha;
      const runDirRel = toPosix(manifest.run_dir);
      const diffFilesRes = spawnSync('git', ['diff', '--no-renames', '--name-only', '-z', incSha, commitSha], {
        cwd: manifest.repo_root,
        encoding: 'buffer',
        maxBuffer: 10 * 1024 * 1024,
        env: buildSanitizedSubprocessEnv(process.env),
      });
      if (diffFilesRes.status !== 0) {
        cleanupEvalWorktree();
        settleEvaluating('exhausted', 'clean-eval-merge-blocked', { lockHeld: true });
        if (releaseStage4RepairLock) releaseStage4RepairLock();
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, commitSha.slice(0, 12), metric, delta.toFixed(6), confirmStatus, 'pass', rulesEval.summary, 'clean-eval-merge-blocked', description], { commit_sha: commitSha, parent_sha: incSha, from_sha: fromSha, agent_meta: agentMeta });
        emitJson({
          ok: false,
          status: 'clean-eval-merge-blocked',
          iteration,
          from_sha: fromSha,
          commit: commitSha,
          reason: 'commit-diff-failed',
          error: (diffFilesRes.stderr || Buffer.alloc(0)).toString('utf8').trim(),
        });
        process.exit(0);
      }
      const commitFiles = [];
      const rawBuf = diffFilesRes.stdout || Buffer.alloc(0);
      let pos = 0;
      for (let i = 0; i < rawBuf.length; i++) {
        if (rawBuf[i] === 0) {
          const item = toPosix(rawBuf.subarray(pos, i).toString('utf8'));
          pos = i + 1;
          if (item) commitFiles.push(item);
        }
      }
      const repoHeadRes = runGit(['rev-parse', 'HEAD'], manifest.repo_root);
      const repoHead = repoHeadRes.status === 0 ? repoHeadRes.stdout.trim() : '';
      const repoSt = gitStatusPorcelain(manifest.repo_root);
      const isIgnoredRepo = (p) => isIgnoredMetaPath(p, runDirRel, { repoRoot: manifest.repo_root, manifest });
      const trackedOverlaps = findOverlappingPaths(commitFiles, repoSt.trackedChanged, isIgnoredRepo);
      const untrackedOverlaps = findOverlappingPaths(commitFiles, repoSt.untracked, isIgnoredRepo);
      let blockReason = null;
      if (repoHead !== incSha) blockReason = 'head-moved';
      else if (trackedOverlaps.length > 0) blockReason = 'tracked-overlap';
      else if (untrackedOverlaps.length > 0) blockReason = 'untracked-overlap';
      if (blockReason) {
        settleEvaluating('exhausted', 'clean-eval-merge-blocked', { lockHeld: true });
        cleanupEvalWorktree();
        if (releaseStage4RepairLock) releaseStage4RepairLock();
        appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, commitSha.slice(0, 12), metric, delta.toFixed(6), confirmStatus, 'pass', rulesEval.summary, 'clean-eval-merge-blocked', description], { commit_sha: commitSha, parent_sha: incSha, from_sha: fromSha, agent_meta: agentMeta });
        emitJson({
          ok: false,
          status: 'clean-eval-merge-blocked',
          iteration,
          from_sha: fromSha,
          commit: commitSha,
          reason: blockReason,
          expected_head: incSha,
          actual_head: repoHead,
          tracked_overlaps: trackedOverlaps,
          untracked_overlaps: untrackedOverlaps,
        });
        process.exit(0);
      }
      const ffRes = runGit(['merge', '--ff-only', commitSha], manifest.repo_root);
      const postFfHeadRes = runGit(['rev-parse', 'HEAD'], manifest.repo_root);
      const postFfHead = postFfHeadRes.status === 0 ? postFfHeadRes.stdout.trim() : '';
      if (ffRes.status !== 0) {
        if (postFfHead === incSha) {
          // Aborted ff-only (e.g. reference-transaction hook) may leave commitFiles mutated in index/worktree.
          // Restore ONLY commitFiles that became dirty (never reset --hard) so unrelated repo_root edits stay safe.
          if (commitFiles.length > 0) {
            const afterSt = gitStatusPorcelain(manifest.repo_root);
            const dirtyAfter = findOverlappingPaths(commitFiles, [...afterSt.trackedChanged, ...afterSt.untracked], isIgnoredRepo);
            if (dirtyAfter.length > 0) {
              const nsRes = spawnSync('git', ['diff', '--no-renames', '--name-status', '-z', incSha, commitSha], {
                cwd: manifest.repo_root,
                encoding: 'buffer',
                maxBuffer: 10 * 1024 * 1024,
                env: buildSanitizedSubprocessEnv(process.env),
              });
              const addedSet = new Set();
              const restoreList = [];
              if (nsRes.status === 0) {
                const toks = [];
                const b = nsRes.stdout || Buffer.alloc(0);
                let p = 0;
                for (let i = 0; i < b.length; i++) {
                  if (b[i] === 0) {
                    toks.push(b.subarray(p, i).toString('utf8'));
                    p = i + 1;
                  }
                }
                for (let i = 0; i < toks.length; i++) {
                  const stCode = toks[i];
                  if (!stCode) continue;
                  const f1 = toPosix(toks[++i] || '');
                  if (stCode.startsWith('R') || stCode.startsWith('C')) {
                    const f2 = toPosix(toks[++i] || '');
                    if (stCode.startsWith('R') && f1) restoreList.push(f1);
                    if (f2) addedSet.add(f2);
                  } else if (stCode === 'A') {
                    if (f1) addedSet.add(f1);
                  } else if (f1) {
                    restoreList.push(f1);
                  }
                }
              }
              const toUnstage = dirtyAfter.filter((f) => commitFiles.includes(f));
              if (toUnstage.length > 0) {
                runGit(['reset', '-q', 'HEAD', '--', ...toUnstage], manifest.repo_root);
              }
              const toCheckout = restoreList.filter((f) => dirtyAfter.includes(f));
              if (toCheckout.length > 0) {
                runGit(['checkout', incSha, '--', ...toCheckout], manifest.repo_root);
              }
              for (const rel of addedSet) {
                if (!dirtyAfter.includes(rel)) continue;
                try { fs.rmSync(path.resolve(manifest.repo_root, rel), { force: true }); } catch { /* ignore */ }
              }
            }
          }
          settleEvaluating('exhausted', 'clean-eval-ff-failed', { lockHeld: true });
          cleanupEvalWorktree();
          if (releaseStage4RepairLock) releaseStage4RepairLock();
          appendLedgerRow(manifestPath, runDirAbs, [iteration, nowIso, commitSha.slice(0, 12), metric, delta.toFixed(6), confirmStatus, 'pass', rulesEval.summary, 'clean-eval-ff-failed', description], { commit_sha: commitSha, parent_sha: incSha, from_sha: fromSha, agent_meta: agentMeta });
          emitJson({
            ok: false,
            status: 'clean-eval-ff-failed',
            iteration,
            from_sha: fromSha,
            commit: commitSha,
            error: (ffRes.stderr || ffRes.stdout || '').trim().slice(-1200),
          });
          process.exit(0);
        }
        if (postFfHead === commitSha) {
          ffHookWarning = (ffRes.stderr || ffRes.stdout || '').trim().slice(-1200) || 'git merge --ff-only exited non-zero after advancing HEAD to commitSha';
        } else {
          preserveEvalWtForForensics = true;
          stage4ExitCode = 1;
          stage4ExitPayload = {
            ok: false,
            status: 'history-tampered',
            iteration,
            from_sha: fromSha,
            commit: commitSha,
            expected_head: incSha,
            actual_head: postFfHead,
            preserved_worktree: evalWtInfo?.wtPath || null,
            error: 'git merge --ff-only left HEAD at an unexpected commit; eval worktree preserved for forensics.',
          };
          throw new Error('__STAGE4_HISTORY_TAMPERED__');
        }
      } else if (postFfHead !== commitSha) {
        preserveEvalWtForForensics = true;
        stage4ExitCode = 1;
        stage4ExitPayload = {
          ok: false,
          status: 'history-tampered',
          iteration,
          from_sha: fromSha,
          commit: commitSha,
          expected_head: commitSha,
          actual_head: postFfHead,
          preserved_worktree: evalWtInfo?.wtPath || null,
          error: 'git merge --ff-only succeeded but HEAD does not match commitSha; eval worktree preserved for forensics.',
        };
        throw new Error('__STAGE4_HISTORY_TAMPERED__');
      }
    }

    // Write last_diagnostics.json strictly AFTER CAS & commit succeed (prevents rejected/blocked overwrites)
    if (vParsed.diagnostics) {
      writeFileAtomic(
        path.join(runDirAbs, 'last_diagnostics.json'),
        JSON.stringify(vParsed.diagnostics, null, 2) + '\n'
      );
    }

    const nextIncObj = {
      sha: commitSha,
      metric,
      ...(isParetoMode ? { objectives: candObjectives } : {}),
      confirm_metric: confirmMetric,
      confirm_stats: confirmStats,
      guard_metrics: mergedGuardMetrics,
      has_diag: Boolean(vParsed.diagnostics),
      iteration,
      timestamp: nowIso,
    };

    const keepParetoIntent = isParetoMode
      ? {
          frontier_path: paretoFrontierPath,
          entry: {
            sha: commitSha,
            iteration,
            primary_metric: metric,
            objectives: candObjectives,
            pareto_ref: null,
            axis: axisFlag || null,
            recorded_at: nowIso,
          },
          objectives: manifest.objectives,
          max_frontier: PARETO_MAX_FRONTIER,
        }
      : null;
    const keepLedgerIntent = {
      tsv_line: formatTsvLine([iteration, nowIso, commitSha.slice(0, 12), metric, delta.toFixed(6), confirmStatus, 'pass', rulesEval.summary, 'keep', description]),
      iteration,
      status: 'keep',
      ts: nowIso,
      commit_sha: commitSha,
      from_sha: fromSha,
      metric,
      agent_meta: agentMeta,
    };

    if (shouldPinIncumbentItems(manifest, candItemInfo)) {
      const prevIncItems = manifest.incumbent_items_sha ? loadIncumbentItemsSnapshot(runDirAbs) : null;
      const prevStreaks = loadRegretStreaks(runDirAbs);
      const manifestForRegret = { ...manifest, incumbent_items_source: candItemInfo.source };
      const nextStreaks = updateRegretStreaks(prevStreaks, candItemInfo.items, prevIncItems, manifestForRegret, iteration, false);
      const txEntries = [
        { shaKey: 'incumbent_items_sha', file: 'incumbent_items.json', content: JSON.stringify(candItemInfo.items) + '\n' },
        { shaKey: 'regret_streaks_sha', file: 'regret-streaks.json', content: JSON.stringify(nextStreaks) + '\n' },
      ];
      if (prevIncItems) {
        txEntries.push({
          shaKey: 'prev_incumbent_items_sha',
          file: 'prev_incumbent_items.json',
          content: JSON.stringify(prevIncItems) + '\n',
        });
      }
      const keepTx = commitStateAndLedgerTx(
        manifestPath,
        runDirAbs,
        txEntries,
        (fresh) => {
          fresh.incumbent = nextIncObj;
          fresh.incumbent_items_source = candItemInfo.source;
          fresh.last_rejected_base_sha = null;
          lcKeep = updateLoopControl(fresh, 'keep');
          if (simAction === 'remove') {
            lcKeep.last_simplify_iteration = iteration;
            lcKeep.last_simplify_epoch = Number(fresh.rubric_epoch ?? 1);
          }
        },
        { paretoIntent: keepParetoIntent, ledgerIntent: keepLedgerIntent, returnMeta: true }
      );
      manifest = keepTx.manifest;
      if (keepTx.paretoMeta) paretoKeepMeta = { status: 'keep', ...keepTx.paretoMeta };
      if (softHurtCfg.mode !== 'off') {
        regretDigest = buildRegretDigest({
          incItems: candItemInfo.items,
          compareItems: prevIncItems,
          compareMode: prevIncItems ? 'promoted' : 'baseline',
          streaksDoc: nextStreaks,
          manifest,
          iteration,
          lastRejectedSource: 'none',
        });
        writeRegretDigest(runDirAbs, regretDigest);
      }
    } else {
      const prevDiagWasValid = manifest.incumbent?.has_diag !== false && prevDiagnostics;
      const keepTx = commitStateAndLedgerTx(
        manifestPath,
        runDirAbs,
        [],
        (fresh) => {
          fresh.incumbent = nextIncObj;
          fresh.last_rejected_base_sha = null;
          lcKeep = updateLoopControl(fresh, 'keep');
          if (simAction === 'remove') {
            lcKeep.last_simplify_iteration = iteration;
            lcKeep.last_simplify_epoch = Number(fresh.rubric_epoch ?? 1);
          }
        },
        { paretoIntent: keepParetoIntent, ledgerIntent: keepLedgerIntent, returnMeta: true }
      );
      manifest = keepTx.manifest;
      if (keepTx.paretoMeta) paretoKeepMeta = { status: 'keep', ...keepTx.paretoMeta };
      if (softHurtCfg.mode === 'observe' && candItemInfo.source === 'case_outcomes' && !candItemInfo.exceededCap && !candItemInfo.hasDuplicateId && candItemInfo.items.length > 0) {
        let oppPrev = null;
        if (prevDiagWasValid) {
          const pi = extractItemScoresFromDiagnostics(prevDiagnostics);
          if (pi.source === 'case_outcomes' && !pi.exceededCap && !pi.hasDuplicateId && pi.items.length > 0 && computeItemFlipMetrics(pi.items, candItemInfo.items).ok) {
            oppPrev = pi.items;
          }
        }
        regretDigest = buildRegretDigest({
          incItems: candItemInfo.items,
          compareItems: oppPrev,
          compareMode: oppPrev ? 'promoted' : 'baseline',
          streaksDoc: null,
          manifest,
          iteration,
          lastRejectedSource: 'none',
          itemsSourceOverride: 'case_outcomes',
        });
        writeRegretDigest(runDirAbs, regretDigest);
      }
    }
    settleEvaluating('promoted', null, { lockHeld: true });
    cleanupEvalWorktree();
  } catch (err) {
    if (err && err.message === '__STAGE4_HISTORY_TAMPERED__' && stage4ExitPayload) {
      // handled cleanly after releasing .repair.lock
    } else {
      throw err;
    }
  } finally {
    if (releaseStage4RepairLock) releaseStage4RepairLock();
  }
  if (stage4ExitPayload) {
    emitJson(stage4ExitPayload);
    process.exit(stage4ExitCode || 1);
  }
  maybeRecordSeen('keep');
  const simUpdate = maybeRecordSim('keep', {
    commitSha,
    metricAfter: metric,
    deltaVal: delta,
    confirmVal: confirmMetric,
    currDiagnostics: vParsed.diagnostics,
  });
  appendGuardMarginRow(runDirAbs, manifest, {
    source: 'keep',
    iteration,
    sha: commitSha,
    metricsMap: mergedGuardMetrics,
  });
  writeGuardMarginDrift(manifest, runDirAbs, {
    incSha: commitSha,
    incGuardMetrics: mergedGuardMetrics,
  });

  emitJson({
    status: 'keep',
    iteration,
    commit: commitSha,
    ...(fromSha ? { from_sha: fromSha } : {}),
    metric,
    delta,
    ...(isParetoMode ? { objectives: candObjectives, pareto: paretoKeepMeta } : {}),
    confirm_metric: confirmMetric,
    confirm_stats: confirmStats,
    guard_metrics: mergedGuardMetrics,
    diagnostics: vParsed.diagnostics,
    ...(softHurtRes ? { soft_hurt: softHurtRes } : {}),
    ...(regretDigest ? { regret_counts: regretDigest.counts } : {}),
    ...(diffStatsSnapshot ? { diff_stats: diffStatsSnapshot } : {}),
    ...(consistencyWarnings.length > 0 ? { consistency_warnings: consistencyWarnings } : {}),
    anti_gaming_warnings: antiGamingWarnings,
    loop_control: lcKeep,
    ...(simUpdate ? { sim_update: simUpdate } : {}),
    ...(simHint ? { sim_hint: simHint } : {}),
    ...(ffHookWarning ? { ff_hook_warning: ffHookWarning } : {}),
  });
}

const WORKER_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function cleanSwarmWorktrees(manifest, opts = {}) {
  const name = opts.name ? String(opts.name).trim() : null;
  const all = Boolean(opts.all);
  const wtMap =
    manifest.swarm_worktrees &&
    typeof manifest.swarm_worktrees === 'object' &&
    !Array.isArray(manifest.swarm_worktrees)
      ? { ...manifest.swarm_worktrees }
      : {};
  const runSlug = path.basename(toPosix(manifest.run_dir)) || 'run';
  const runWtDir = path.resolve(manifest.repo_root, '.autoresearch-worktrees', runSlug);
  const rootWtDir = path.resolve(manifest.repo_root, '.autoresearch-worktrees');

  const targets = all ? Object.keys(wtMap) : name ? [name] : [];
  const removed = [];
  const missing = [];

  for (const slug of targets) {
    const entry = wtMap[slug];
    const wtPath = entry && typeof entry.path === 'string'
      ? path.resolve(entry.path)
      : path.resolve(runWtDir, slug);
    const existed = Boolean(entry) || fs.existsSync(wtPath);
    if (!existed) {
      missing.push(slug);
      continue;
    }
    if (fs.existsSync(wtPath)) {
      const rmRes = runGit(['worktree', 'remove', '--force', wtPath], manifest.repo_root);
      if (rmRes.status !== 0 && fs.existsSync(wtPath)) {
        fs.rmSync(wtPath, { recursive: true, force: true });
      }
    }
    delete wtMap[slug];
    removed.push({ name: slug, path: wtPath });
  }

  if (all && fs.existsSync(runWtDir)) {
    try {
      for (const entry of fs.readdirSync(runWtDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const leftoverPath = path.join(runWtDir, entry.name);
        const rmRes = runGit(['worktree', 'remove', '--force', leftoverPath], manifest.repo_root);
        if (rmRes.status !== 0 && fs.existsSync(leftoverPath)) {
          fs.rmSync(leftoverPath, { recursive: true, force: true });
        }
        removed.push({ name: entry.name, path: leftoverPath });
      }
    } catch {
      // ignore unreadable directory
    }
  }

  runGit(['worktree', 'prune'], manifest.repo_root);

  for (const dir of [runWtDir, rootWtDir]) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
      }
    } catch {
      // non-fatal if non-empty or already removed
    }
  }

  if (Object.keys(wtMap).length === 0) {
    delete manifest.swarm_worktrees;
  } else {
    manifest.swarm_worktrees = wtMap;
  }

  return { removed, missing };
}

function cmdWorktreePrep(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'worktree-prep',
    allowedKeys: ['manifest', 'name', 'base-sha'],
  });
  if (flags.help) {
    printHelp('worktree-prep');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  if (!flags.name) die('--name is required');

  const workerSlug = String(flags.name).trim();
  if (!WORKER_SLUG_RE.test(workerSlug)) {
    die(`Invalid worker slug '${workerSlug}'. Must match /^[a-z0-9][a-z0-9_-]{0,31}$/.`);
  }

  let { manifestPath, manifest } = loadManifest(flags.manifest);
  const txRec = recoverAllPendingTx(manifestPath);
  if (txRec.recovered) manifest = txRec.manifest;
  if (manifest.status === 'closed' || manifest.closed_at) {
    die('RSI run is already closed (finalized).');
  }

  const baseShaRaw = flags['base-sha']
    ? String(flags['base-sha']).trim()
    : (manifest.incumbent?.sha || manifest.baseline_sha);
  if (!baseShaRaw) {
    die('No base SHA available (run evaluate --baseline first or pass --base-sha).');
  }
  const revRes = runGit(['rev-parse', '--verify', `${baseShaRaw}^{commit}`], manifest.repo_root);
  if (revRes.status !== 0) {
    die(`Invalid --base-sha commit '${baseShaRaw}': ${(revRes.stderr || '').trim()}`);
  }
  const baseSha = revRes.stdout.trim();

  const runSlug = path.basename(toPosix(manifest.run_dir)) || 'run';
  const wtPath = path.resolve(manifest.repo_root, '.autoresearch-worktrees', runSlug, workerSlug);
  if (fs.existsSync(wtPath)) {
    die(`Worktree path already exists: ${wtPath}`);
  }
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });

  const addRes = runGit(['worktree', 'add', '--detach', wtPath, baseSha], manifest.repo_root);
  if (addRes.status !== 0) {
    die(`git worktree add failed: ${(addRes.stderr || addRes.stdout || '').trim()}`);
  }

  const symlinked = [];
  for (const rel of collectForkSymlinkPaths(manifest)) {
    const src = path.resolve(manifest.repo_root, rel);
    const dst = path.resolve(wtPath, rel);
    let dstExists = false;
    try {
      fs.lstatSync(dst);
      dstExists = true;
    } catch {
      dstExists = false;
    }
    if (!dstExists && fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const st = fs.statSync(src);
      fs.symlinkSync(src, dst, st.isDirectory() ? 'dir' : 'file');
      symlinked.push(rel);
    }
  }

  manifest.swarm_worktrees = manifest.swarm_worktrees && typeof manifest.swarm_worktrees === 'object'
    ? manifest.swarm_worktrees
    : {};
  const wtEntry = {
    name: workerSlug,
    path: wtPath,
    base_sha: baseSha,
    created_at: new Date().toISOString(),
  };
  manifest.swarm_worktrees[workerSlug] = wtEntry;
  updateManifestAtomic(manifestPath, (fresh) => {
    fresh.swarm_worktrees = fresh.swarm_worktrees && typeof fresh.swarm_worktrees === 'object' ? fresh.swarm_worktrees : {};
    fresh.swarm_worktrees[workerSlug] = wtEntry;
  });

  emitJson({
    ok: true,
    name: workerSlug,
    path: wtPath,
    base_sha: baseSha,
    symlinked,
  });
}

function cmdRepairCheckout(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'repair-checkout',
    allowedKeys: ['manifest', 'token', 'worktree'],
  });
  if (flags.help) {
    printHelp('repair-checkout');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  if (!flags.token) die('--token is required');
  const token = String(flags.token).trim();
  if (!REPAIR_TOKEN_RE.test(token)) die(`Invalid --token: ${token}`, 64);
  const wtSlug = flags.worktree !== undefined ? String(flags.worktree).trim() : null;
  if (wtSlug !== null && wtSlug !== '' && !WORKER_SLUG_RE.test(wtSlug)) {
    die(`Invalid --worktree slug '${wtSlug}'. Must match /^[a-z0-9][a-z0-9_-]{0,31}$/.`, 64);
  }
  const slug = wtSlug || null;

  let { manifestPath, manifest } = loadManifest(flags.manifest);
  const txRec = recoverAllPendingTx(manifestPath);
  if (txRec.recovered) manifest = txRec.manifest;
  if (manifest.status === 'closed' || manifest.closed_at) {
    die('RSI run is already closed (finalized).');
  }
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const outcome = withRepairLock(runDirAbs, () => {
    reclaimExpiredRepairTokens(manifest, runDirAbs);
    const doc = readRepairTokenDoc(runDirAbs, token);
    if (!doc) return { code: 3, payload: { ok: false, status: 'repair-token-not-found', token } };
    if (doc.status !== 'pending' || Number(doc.attempts_left) !== 1) {
      return { code: 3, payload: { ok: false, status: 'repair-token-invalid', token, token_status: doc.status } };
    }
    if (Number(doc.rubric_epoch ?? 1) !== Number(manifest.rubric_epoch ?? 1)) {
      return { code: 3, payload: { ok: false, status: 'stale-base', reason: 'rubric-epoch-mismatch', token } };
    }
    if (doc.base_sha !== manifest.incumbent?.sha) {
      return { code: 3, payload: { ok: false, status: 'stale-base', reason: 'incumbent-advanced', token, base_sha: doc.base_sha, incumbent_sha: manifest.incumbent?.sha } };
    }
    const { patchPath } = repairTokenPaths(runDirAbs, token);
    if (!fs.existsSync(patchPath)) {
      return { code: 1, payload: { ok: false, status: 'patch-missing', token } };
    }
    const patchBuf = fs.readFileSync(patchPath);
    if (sha256Buffer(patchBuf) !== doc.patch_sha256) {
      return { code: 1, payload: { ok: false, status: 'patch-tampered', token } };
    }
    const pathCheck = validatePatchPathsForManifest(manifest, patchBuf);
    if (!pathCheck.ok) {
      return { code: 1, payload: { ok: false, status: 'patch-path-denied', reason: pathCheck.reason, token } };
    }

    let targetDir = manifest.repo_root;
    if (slug) {
      if (doc.worker && doc.worker !== slug) {
        return { code: 3, payload: { ok: false, status: 'worker-mismatch', expected_worker: doc.worker, actual_worker: slug } };
      }
      const runSlug = path.basename(toPosix(manifest.run_dir)) || 'run';
      const expectedRunWtDir = path.resolve(manifest.repo_root, '.autoresearch-worktrees', runSlug);
      const rec = manifest.swarm_worktrees?.[slug];
      if (!rec || !rec.path) {
        return { code: 1, payload: { ok: false, status: 'worktree-not-found', worker: slug } };
      }
      targetDir = path.resolve(rec.path);
      if (!targetDir.startsWith(expectedRunWtDir + path.sep) || !fs.existsSync(targetDir)) {
        return { code: 1, payload: { ok: false, status: 'worktree-invalid', worker: slug } };
      }
    }

    const liveClaim = listLiveClaimedTokens(runDirAbs).find((d) => (d.claimed_worktree || null) === slug && d.token !== token);
    if (liveClaim) {
      return { code: 3, payload: { ok: false, status: 'worktree-has-active-repair', token, blocking_token: liveClaim.token } };
    }

    const runDirRel = toPosix(manifest.run_dir);
    const dirty = findWorktreeDirtyFiles(targetDir, runDirRel, manifest.initial_tracked_dirty || {}, loadInitialUntracked(manifest));
    if (dirty.dirtyTracked.length > 0 || dirty.newUntracked.length > 0) {
      return { code: 1, payload: { ok: false, status: 'dirty-working-tree', dirty } };
    }

    const headRes = runGit(['rev-parse', 'HEAD'], targetDir);
    const prevHead = headRes.status === 0 ? headRes.stdout.trim() : '';
    if (!slug) {
      if (prevHead !== doc.base_sha) {
        return { code: 3, payload: { ok: false, status: 'stale-base', base_sha: doc.base_sha, actual_head: prevHead } };
      }
    } else {
      const okHead = prevHead === doc.base_sha || (doc.candidate_sha && prevHead === doc.candidate_sha);
      if (!okHead) {
        return { code: 3, payload: { ok: false, status: 'stale-base', base_sha: doc.base_sha, candidate_sha: doc.candidate_sha, actual_head: prevHead } };
      }
      if (prevHead !== doc.base_sha) {
        const det = runGit(['checkout', '--detach', doc.base_sha], targetDir);
        if (det.status !== 0) {
          return { code: 1, payload: { ok: false, status: 'detach-failed', error: (det.stderr || det.stdout || '').trim() } };
        }
      }
    }

    const chk = runGit(['apply', '--check', '--binary', patchPath], targetDir);
    if (chk.status !== 0) {
      if (slug && prevHead && prevHead !== doc.base_sha) {
        runGit(['checkout', '--detach', '--force', prevHead], targetDir);
      }
      return { code: 1, payload: { ok: false, status: 'patch-apply-check-failed', error: (chk.stderr || chk.stdout || '').trim() } };
    }
    const app = runGit(['apply', '--binary', patchPath], targetDir);
    if (app.status !== 0) {
      runGit(['reset', '--hard'], targetDir);
      for (const f of doc.changed_files || []) {
        const abs = path.resolve(targetDir, f);
        if (runGit(['ls-files', '--error-unmatch', '--', f], targetDir).status !== 0) {
          try { fs.rmSync(abs, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
      if (slug && prevHead && prevHead !== doc.base_sha) {
        runGit(['checkout', '--detach', '--force', prevHead], targetDir);
      }
      return { code: 1, payload: { ok: false, status: 'patch-apply-failed', error: (app.stderr || app.stdout || '').trim() } };
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const ttlMs = Math.max(1, Number(doc.repair_ttl_sec || DEFAULT_REPAIR_TTL_SEC)) * 1000;
    const createdMs = Date.parse(String(doc.created_at || ''));
    const maxCapMs = Number.isFinite(createdMs) ? createdMs + 2 * ttlMs : nowMs + ttlMs;
    const nextExpiresAt = new Date(Math.min(nowMs + ttlMs, maxCapMs)).toISOString();

    doc.status = 'checked_out';
    doc.attempts_left = 0;
    doc.claimed_worktree = slug;
    doc.claimed_by = slug || 'serial';
    doc.claimed_at = nowIso;
    doc.expires_at = nextExpiresAt;
    writeRepairTokenDoc(runDirAbs, doc);
    return {
      code: 0,
      payload: {
        ok: true,
        status: 'checked_out',
        token,
        target_dir: targetDir,
        claimed_worktree: slug,
        expires_at: nextExpiresAt,
        changed_files: doc.changed_files,
        hurt_items: doc.hurt_items,
        gain_items: doc.gain_items,
      },
    };
  });
  emitJson(outcome.payload);
  if (outcome.code !== 0) process.exit(outcome.code);
}

function cmdRepairAbandon(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'repair-abandon',
    allowedKeys: ['manifest', 'token', 'reason'],
  });
  if (flags.help) {
    printHelp('repair-abandon');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  if (!flags.token) die('--token is required');
  const token = String(flags.token).trim();
  if (!REPAIR_TOKEN_RE.test(token)) die(`Invalid --token: ${token}`, 64);
  const reason = flags.reason !== undefined ? String(flags.reason).trim() : 'abandoned';

  let { manifestPath, manifest } = loadManifest(flags.manifest);
  const txRec = recoverAllPendingTx(manifestPath);
  if (txRec.recovered) manifest = txRec.manifest;
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const res = withRepairLock(runDirAbs, () => {
    reclaimExpiredRepairTokens(manifest, runDirAbs);
    const doc = readRepairTokenDoc(runDirAbs, token);
    if (!doc) return { code: 3, payload: { ok: false, status: 'repair-token-not-found', token } };
    if (doc.status === 'evaluating') {
      return { code: 3, payload: { ok: false, status: 'repair-evaluating-active', token } };
    }
    const wasOpen = doc.status === 'pending' || doc.status === 'checked_out';
    const wasSerial = doc.claimed_worktree === null || doc.claimed_worktree === undefined;
    if (wasOpen) {
      doc.status = 'abandoned';
      doc.attempts_left = 0;
      doc.abandon_reason = reason;
      doc.abandoned_at = new Date().toISOString();
      writeRepairTokenDoc(runDirAbs, doc);
    }
    return { code: 0, wasOpen, wasSerial, payload: { ok: true, status: wasOpen ? 'abandoned' : doc.status, token, was_open: wasOpen } };
  });
  if (res.code !== 0) {
    emitJson(res.payload);
    process.exit(res.code);
  }
  let loopExtras = {};
  if (res.wasOpen && res.wasSerial) {
    loopExtras = applyLoopControl(manifest, manifestPath, 'soft-hurt-fail');
  }
  emitJson({ ...res.payload, ...loopExtras });
}

function cmdWorktreeClean(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'worktree-clean',
    allowedKeys: ['manifest', 'name', 'all', 'force'],
  });
  if (flags.help) {
    printHelp('worktree-clean');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  const hasName = flags.name !== undefined && String(flags.name).trim() !== '';
  const hasAll = Boolean(flags.all);
  const force = Boolean(flags.force);
  if ((hasName && hasAll) || (!hasName && !hasAll)) {
    die('Specify either --name <worker_slug> or --all', 64);
  }
  const workerSlug = hasName ? String(flags.name).trim() : null;
  if (workerSlug && !WORKER_SLUG_RE.test(workerSlug)) {
    die(`Invalid worker slug '${workerSlug}'. Must match /^[a-z0-9][a-z0-9_-]{0,31}$/.`);
  }

  let { manifestPath, manifest } = loadManifest(flags.manifest);
  const txRec = recoverAllPendingTx(manifestPath);
  if (txRec.recovered) manifest = txRec.manifest;
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const outcome = withRepairLock(runDirAbs, () => {
    reclaimExpiredRepairTokens(manifest, runDirAbs);
    const live = listLiveClaimedTokens(runDirAbs);
    const blocked = [];
    for (const d of live) {
      if (!d.claimed_worktree) continue;
      if (hasAll || d.claimed_worktree === workerSlug) {
        if (force) {
          d.status = 'abandoned';
          d.attempts_left = 0;
          d.settle_reason = 'worktree-clean-force';
          d.settled_at = new Date().toISOString();
          writeRepairTokenDoc(runDirAbs, d);
        } else {
          blocked.push({ name: d.claimed_worktree, token: d.token, status: d.status });
        }
      }
    }
    if (blocked.length > 0) {
      return { code: 3, payload: { ok: false, status: 'worktree-has-active-repair', skipped_repair: blocked } };
    }
    const res = cleanSwarmWorktrees(manifest, { name: workerSlug, all: hasAll });
    const evalGc = hasAll
      ? cleanStaleEvalWorktrees(manifest.repo_root, sanitizeEvalRunSlug(manifest.run_dir), { runGit })
      : null;
    updateManifestAtomic(manifestPath, (fresh) => {
      fresh.swarm_worktrees = manifest.swarm_worktrees || {};
    });
    return {
      code: 0,
      payload: {
        ok: true,
        removed: res.removed,
        ...(res.missing.length > 0 ? { missing: res.missing } : {}),
        ...(evalGc && evalGc.reclaimed.length > 0 ? { eval_reclaimed: evalGc.reclaimed } : {}),
        pruned: true,
      },
    };
  });
  emitJson(outcome.payload);
  if (outcome.code !== 0) process.exit(outcome.code);
}

function syncWorktreesToSha(manifest, targetSha, opts = {}) {
  const hasAll = opts.all !== undefined ? Boolean(opts.all) : true;
  const workerSlug = opts.name ? String(opts.name).trim() : null;
  const skipSlugs = opts.skipSlugs instanceof Set ? opts.skipSlugs : new Set();
  const continueOnError = Boolean(opts.continueOnError);
  const runSlug = path.basename(toPosix(manifest.run_dir)) || 'run';
  const expectedRunWtDir = path.resolve(manifest.repo_root, '.autoresearch-worktrees', runSlug);
  const wtMap = manifest.swarm_worktrees && typeof manifest.swarm_worktrees === 'object'
    ? manifest.swarm_worktrees
    : {};
  const targets = hasAll ? Object.keys(wtMap) : (workerSlug ? [workerSlug] : []);
  const synced = [];
  const missing = [];
  const errors = [];
  const nowIso = new Date().toISOString();

  for (const slug of targets) {
    if (skipSlugs.has(slug)) continue;
    const rec = wtMap[slug];
    if (!rec || !rec.path) {
      missing.push(slug);
      continue;
    }
    const wtPath = path.resolve(rec.path);
    if (!wtPath.startsWith(expectedRunWtDir + path.sep)) {
      const msg = `Refusing to sync worktree outside expected run directory: ${wtPath}`;
      if (continueOnError) { errors.push({ name: slug, error: msg }); continue; }
      die(msg);
    }
    if (!fs.existsSync(wtPath)) {
      missing.push(slug);
      continue;
    }
    const coRes = runGit(['checkout', '--detach', '--force', targetSha], wtPath);
    if (coRes.status !== 0) {
      const msg = `git checkout --detach --force failed for ${slug}: ${(coRes.stderr || coRes.stdout || '').trim()}`;
      if (continueOnError) { errors.push({ name: slug, error: msg }); continue; }
      die(msg);
    }
    const rstRes = runGit(['reset', '--hard', targetSha], wtPath);
    if (rstRes.status !== 0) {
      const msg = `git reset --hard failed for ${slug}: ${(rstRes.stderr || rstRes.stdout || '').trim()}`;
      if (continueOnError) { errors.push({ name: slug, error: msg }); continue; }
      die(msg);
    }
    rec.base_sha = targetSha;
    rec.synced_at = nowIso;
    synced.push({ name: slug, path: wtPath, base_sha: targetSha });
  }
  return { synced, missing, errors };
}

function cmdWorktreeSync(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'worktree-sync',
    allowedKeys: ['manifest', 'name', 'all', 'base-sha', 'force'],
  });
  if (flags.help) {
    printHelp('worktree-sync');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  const hasName = flags.name !== undefined && String(flags.name).trim() !== '';
  const hasAll = Boolean(flags.all);
  const force = Boolean(flags.force);
  if ((hasName && hasAll) || (!hasName && !hasAll)) {
    die('Specify either --name <worker_slug> or --all', 64);
  }
  const workerSlug = hasName ? String(flags.name).trim() : null;
  if (workerSlug && !WORKER_SLUG_RE.test(workerSlug)) {
    die(`Invalid worker slug '${workerSlug}'. Must match /^[a-z0-9][a-z0-9_-]{0,31}$/.`);
  }

  let { manifestPath, manifest } = loadManifest(flags.manifest);
  const txRec = recoverAllPendingTx(manifestPath);
  if (txRec.recovered) manifest = txRec.manifest;
  if (manifest.status === 'closed' || manifest.closed_at) {
    die('RSI run is already closed (finalized).');
  }

  const targetShaRaw = flags['base-sha']
    ? String(flags['base-sha']).trim()
    : (manifest.incumbent?.sha || manifest.baseline_sha);
  if (!targetShaRaw) {
    die('No target SHA available (run evaluate --baseline first or pass --base-sha).');
  }
  const revRes = runGit(['rev-parse', '--verify', `${targetShaRaw}^{commit}`], manifest.repo_root);
  if (revRes.status !== 0) {
    die(`Invalid --base-sha commit '${targetShaRaw}': ${(revRes.stderr || '').trim()}`);
  }
  const targetSha = revRes.stdout.trim();
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);

  const payload = withRepairLock(runDirAbs, () => {
    reclaimExpiredRepairTokens(manifest, runDirAbs);
    const live = listLiveClaimedTokens(runDirAbs);
    const skipSlugs = new Set();
    const skippedRepair = [];
    for (const d of live) {
      if (!d.claimed_worktree) continue;
      if (!hasAll && d.claimed_worktree !== workerSlug) continue;
      if (force) {
        d.status = 'abandoned';
        d.attempts_left = 0;
        d.settle_reason = 'worktree-sync-force';
        d.settled_at = new Date().toISOString();
        writeRepairTokenDoc(runDirAbs, d);
      } else {
        skipSlugs.add(d.claimed_worktree);
        skippedRepair.push({ name: d.claimed_worktree, token: d.token, expires_at: d.expires_at });
      }
    }
    const { synced, missing } = syncWorktreesToSha(manifest, targetSha, { all: hasAll, name: workerSlug, skipSlugs });
    updateManifestAtomic(manifestPath, (fresh) => {
      fresh.swarm_worktrees = manifest.swarm_worktrees || {};
    });
    return {
      ok: true,
      base_sha: targetSha,
      synced,
      ...(missing.length > 0 ? { missing } : {}),
      ...(skippedRepair.length > 0 ? { skipped_repair: skippedRepair } : {}),
    };
  });
  emitJson(payload);
}

function cmdForkPrep(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'fork-prep',
    allowedKeys: ['manifest', 'forks', 'budget', 'shared-resource', 'record-round', 'guided', 'alpha', 'record-select', 'record-simplify', 'include-stone-digest'],
  });
  if (flags.help) {
    printHelp('fork-prep');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  let { manifestPath, manifest } = loadManifest(flags.manifest);
  const txRec = recoverAllPendingTx(manifestPath);
  if (txRec.recovered) manifest = txRec.manifest;
  if (manifest.status === 'closed' || manifest.closed_at) {
    emitJson({ ok: false, reason: 'run_already_closed', error: 'Cannot run fork-prep on a closed RSI run.' });
    process.exit(3);
  }
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  if (flags['record-select'] !== undefined) {
    const forkPreflight = assertAttestWriteReady(manifest, runDirAbs, ATTEST_HMAC_KEY_RAW);
    if (!forkPreflight.ok) failOnAttestPreflight(forkPreflight);
  }
  const tsvPath = path.join(runDirAbs, 'rsi-results.tsv');
  const lc = ensureLoopControl(manifest);

  let explicitGuided = undefined;
  if (flags.guided !== undefined) {
    const gr = Number(flags.guided);
    if (!Number.isFinite(gr) || gr < 0 || gr > 1) die(`Invalid --guided: ${flags.guided}`, 2);
    explicitGuided = gr;
  }
  const alphaVal = flags.alpha !== undefined ? Number(flags.alpha) : 1;
  if (!Number.isFinite(alphaVal) || alphaVal < 0) die(`Invalid --alpha: ${flags.alpha}`, 2);

  let recordedSelectRow = null;
  if (flags['record-select'] !== undefined) {
    const sel = assertSafeInputJsonPath(manifest, flags['record-select'], 'record_select_path_denied', 1024 * 1024);
    if (!sel || typeof sel !== 'object' || Array.isArray(sel)) die('--record-select JSON must be an object', 2);
    if (typeof sel.all_failed !== 'boolean') die('--record-select requires boolean all_failed', 2);
    if (typeof sel.beat_incumbent !== 'boolean') die('--record-select requires boolean beat_incumbent', 2);
    if (sel.all_failed && sel.beat_incumbent) die('--record-select cannot have both all_failed=true and beat_incumbent=true', 2);
    if (!sel.all_failed) {
      if (typeof sel.best_metric !== 'number' || !Number.isFinite(sel.best_metric)) {
        die('--record-select requires finite best_metric when all_failed=false', 2);
      }
      if (typeof sel.winner !== 'string' || !sel.winner.trim()) {
        die('--record-select requires non-empty winner string when all_failed=false', 2);
      }
    }
    const rawKind = String(sel.kind || (sel.all_failed ? 'none' : 'unknown')).trim().toLowerCase();
    const normKind = ['guided', 'random', 'unknown', 'none'].includes(rawKind) ? rawKind : 'unknown';
    const safeWinner = sel.all_failed ? 'none' : String(sel.winner).trim().replace(/\s+/g, '_');
    const beatFlag = sel.all_failed ? 'false' : (sel.beat_incumbent ? 'true' : 'false');
    let latestIter = manifest.incumbent?.iteration ?? 0;
    if (fs.existsSync(tsvPath)) {
      const rows = fs.readFileSync(tsvPath, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
      if (rows.length > 1) {
        const lastIter = Number(rows[rows.length - 1].split('\t')[0]);
        if (Number.isInteger(lastIter)) latestIter = lastIter;
      }
    }
    const bestShaRaw = typeof sel.best_sha === 'string' ? sel.best_sha.trim() : '';
    const commitCol = /^[0-9a-f]{7,40}$/i.test(bestShaRaw) ? bestShaRaw.slice(0, 12) : '-';
    const metricCol = (typeof sel.best_metric === 'number' && Number.isFinite(sel.best_metric)) ? sel.best_metric : '-';
    const deltaCol = (typeof sel.delta === 'number' && Number.isFinite(sel.delta)) ? Number(sel.delta.toFixed(6)) : '-';
    const desc = sanitizeTsvCell(`winner=${safeWinner} kind=${normKind} beat=${beatFlag}`);
    const row = [latestIter, new Date().toISOString(), commitCol, metricCol, deltaCol, '-', '-', '-', 'fork-select', desc];
    manifest = appendLedgerRow(manifestPath, runDirAbs, row, {
      commit_sha: commitCol !== '-' ? bestShaRaw : null,
      parent_sha: manifest.incumbent?.sha || null,
      metric: metricCol !== '-' ? metricCol : null,
    });
    recordedSelectRow = { iteration: latestIter, commit: commitCol, kind: normKind, beat_incumbent: beatFlag === 'true', description: desc };
  }

  let latestIterForRecord = manifest.incumbent?.iteration ?? 0;
  if (fs.existsSync(tsvPath)) {
    const rows = fs.readFileSync(tsvPath, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
    if (rows.length > 1) {
      const lastIter = Number(rows[rows.length - 1].split('\t')[0]);
      if (Number.isInteger(lastIter)) latestIterForRecord = lastIter;
    }
  }

  if (flags['record-round'] || flags['record-simplify']) {
    if (flags['record-round']) {
      lc.fork_rounds_completed += 1;
      lc.stale_since_last_fork = 0;
      lc.fork_args_emitted_window = false;
      lc.last_fork_iteration = latestIterForRecord;
      lc.recommended_action = 'continue';
    }
    if (flags['record-simplify']) {
      lc.last_simplify_iteration = latestIterForRecord;
      lc.last_simplify_epoch = Number(manifest.rubric_epoch ?? 1);
    }
    updateManifestAtomic(manifestPath, (fresh) => {
      fresh.loop_control = JSON.parse(JSON.stringify(lc));
    });
  }

  // Compute adaptive R, simplify advisory, and optional stone digest outside .manifest.lock
  const adaptiveGuided = computeAdaptiveGuidedRatioRsi(
    parseForkSelectWinsFromTsv(tsvPath),
    { defaultR: 0.5, minR: 0.25, maxR: 0.75, alpha: alphaVal }
  );
  const simplifyAdvisory = computeSimplifyAdvisory(manifest, runDirAbs);
  let stoneDigest = null;
  if (flags['include-stone-digest']) {
    const archivePath = path.join(runDirAbs, 'stepping-stones.json');
    const archive = loadSteppingStones(archivePath, manifest.module);
    const txt = buildSteppingStoneDigest(archive, 300);
    if (txt) stoneDigest = txt;
  }

  const forkArgs = buildForkPrepArgs(manifest, {
    forks: flags.forks,
    budget: flags.budget,
    sharedResource: Boolean(flags['shared-resource']),
    guidedRatio: explicitGuided,
    adaptiveGuided,
  });

  let contrastExcerpt = null;
  const simForContrast = readJsonFileOrNull(simPathForManifest(manifest));
  if (simForContrast) {
    contrastExcerpt = buildContrastExcerpt(simForContrast, manifest.run_dir, 400);
  }
  const advisorHints = {
    adaptive_guided: adaptiveGuided,
    ...simplifyAdvisory,
    ...(stoneDigest ? { stone_digest: stoneDigest } : {}),
    ...(contrastExcerpt ? { contrast_excerpt: contrastExcerpt } : {}),
  };

  emitJson({
    ok: true,
    fork_rounds_completed: lc.fork_rounds_completed,
    loop_control: lc,
    ...(recordedSelectRow ? { recorded_select: recordedSelectRow } : {}),
    workflow_script: 'workflows/fork-and-flush.py',
    fork_args: forkArgs,
    advisor_hints: advisorHints,
  });
}

function consolidateSimData(sim, maxAttempts = 6) {
  const beforeAttempts = (sim.problems || []).reduce((acc, p) => acc + ((p.attempts && p.attempts.length) || 0), 0);
  let foldedCount = 0;

  for (const p of sim.problems || []) {
    const attempts = Array.isArray(p.attempts) ? p.attempts : [];
    if (attempts.length <= maxAttempts) continue;
    const kept = attempts.filter((a) => a.accepted);
    const rejected = attempts.filter((a) => !a.accepted);
    const allowRejected = Math.max(0, maxAttempts - kept.length);
    const keepRejected = allowRejected > 0 ? rejected.slice(-allowRejected) : [];
    const dropRejected = allowRejected > 0 ? rejected.slice(0, rejected.length - allowRejected) : rejected;
    if (dropRejected.length > 0) {
      foldedCount += dropRejected.length;
      p.archived_rejected_count = (p.archived_rejected_count || 0) + dropRejected.length;
      const notes = dropRejected.map((a) => `[r${a.round}:${a.status}] ${String(a.what || '').slice(0, 100)}`);
      p.archived_rejected_notes = Array.from(
        new Set([...(p.archived_rejected_notes || []), ...notes])
      ).slice(-20);
      const retained = [...kept, ...keepRejected];
      retained.sort((a, b) => {
        const ta = String(a.timestamp || '');
        const tb = String(b.timestamp || '');
        if (ta !== tb) return ta.localeCompare(tb);
        return Number(a.round || 0) - Number(b.round || 0);
      });
      p.attempts = retained;
    }
  }

  const afterAttempts = (sim.problems || []).reduce((acc, p) => acc + ((p.attempts && p.attempts.length) || 0), 0);
  return {
    problems_count: (sim.problems || []).length,
    before_attempts: beforeAttempts,
    after_attempts: afterAttempts,
    folded_rejected_attempts: foldedCount,
  };
}

function getEvalAuditBlockReason(manifest) {
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const eaPath = evalAuditPathForRun(runDirAbs);
  const cPath = contractPathForRun(runDirAbs);
  const hasEaMarker = Boolean(manifest.eval_audit_summary || fs.existsSync(eaPath) || fs.existsSync(cPath));
  if (!hasEaMarker) return null;
  if (manifest.eval_audit_bypassed === true) return 'eval-audit-bypassed';
  const eaDoc = loadEvalAuditDoc(runDirAbs);
  const strictRec = eaDoc?.by_profile?.strict || null;
  const summary = manifest.eval_audit_summary || strictRec?.summary || null;
  if (!strictRec && !summary) {
    if (eaDoc?.by_profile?.explore) return 'eval-audit-explore-only';
    return 'eval-audit-missing';
  }
  if ((summary?.profile || strictRec?.profile) === 'explore') return 'eval-audit-explore-only';
  if (summary?.inline_evaluator === true || strictRec?.inline_evaluator === true) return 'eval-audit-inline-evaluator';
  if (summary?.promotion_eligible !== true || (strictRec && strictRec.promotion_eligible !== true)) return 'eval-audit-not-eligible';
  const curCmdHashes = computeCommandHashes({
    verify: manifest.verify_cmd,
    confirm: manifest.confirm_cmd,
    guard: manifest.guard_cmd,
    smoke: manifest.smoke_cmd,
  });
  const refCmdHashes = strictRec?.command_hashes || summary?.command_hashes || null;
  if (refCmdHashes) {
    for (const [k, v] of Object.entries(curCmdHashes)) {
      if (refCmdHashes[k] !== v) return 'eval-audit-cmd-mismatch';
    }
    for (const [k, v] of Object.entries(refCmdHashes)) {
      if (curCmdHashes[k] !== v) return 'eval-audit-cmd-mismatch';
    }
  }
  if (strictRec?.evaluator_script_hashes) {
    const repoFiles = strictRec.evaluator_script_hashes.repoFiles || {};
    for (const [rel, expectedSha] of Object.entries(repoFiles)) {
      const actualSha = sha256FileChunked(path.resolve(manifest.repo_root, rel));
      if (!actualSha || actualSha !== expectedSha) return 'eval-audit-evaluator-modified';
    }
    const extFiles = strictRec.evaluator_script_hashes.externalFiles || {};
    for (const [absP, expectedSha] of Object.entries(extFiles)) {
      const actualSha = sha256FileChunked(absP);
      if (!actualSha || actualSha !== expectedSha) return 'eval-audit-evaluator-modified';
    }
  }
  if (fs.existsSync(cPath)) {
    const cLoaded = loadContract(cPath);
    if (!cLoaded.exists || cLoaded.corrupt) return 'eval-audit-contract-mismatch';
    const liveContractSha = cLoaded.contract.contract_sha256 || computeContractSha256(cLoaded.contract);
    const auditedContractSha = strictRec?.contract_sha256 || summary?.contract_sha256 || null;
    if (auditedContractSha && liveContractSha !== auditedContractSha) return 'eval-audit-contract-mismatch';
    const matchRes = checkManifestMatchesContract(manifest, cLoaded.contract);
    if (!matchRes.ok) return 'eval-audit-contract-mismatch';
  }
  return null;
}

function getSimPublishBlockReason(manifest, critic) {
  const eaBlock = getEvalAuditBlockReason(manifest);
  if (eaBlock) return eaBlock;
  if (manifest?.repo_root && manifest?.run_dir) {
    const att = verifyAttestation(manifest, path.resolve(manifest.repo_root, manifest.run_dir), {
      hmacKey: ATTEST_HMAC_KEY_RAW,
    });
    if (isHardAttestFailure(att.code)) return att.code;
  }
  if (critic && critic._corrupt === true) {
    return 'corrupt-critic-report';
  }
  if (critic && String(critic?.verdict || '').toUpperCase() === 'REJECT_CHEAT') {
    return 'critic-reject-cheat';
  }
  if (manifest.holdout_result && manifest.holdout_result.ok === false && !manifest.holdout_result.skipped) {
    return 'holdout-failed';
  }
  if (manifest.holdout_result?.regression === true) {
    return 'holdout-regression';
  }
  return null;
}

function publishSimForManifest(manifest, opts = {}) {
  const force = Boolean(opts.force);
  const autoConsolidate = Boolean(opts.autoConsolidate);
  const critic = readCriticReport(manifest);
  const blockReason = getSimPublishBlockReason(manifest, critic);
  const nonOverridable = Boolean(blockReason && (blockReason.startsWith('eval-audit-') || blockReason.startsWith('attest-')));

  if (blockReason && (!force || nonOverridable)) {
    const messages = {
      'corrupt-critic-report': 'Refusing to publish SIM because critic-report.json is corrupt or unreadable (pass --force to override).',
      'critic-reject-cheat': 'Refusing to publish SIM because Critic verdict is REJECT_CHEAT (pass --force to override).',
      'holdout-failed': 'Refusing to publish SIM because sealed holdout verification failed (pass --force to override).',
      'holdout-regression': 'Refusing to publish SIM because sealed holdout regressed relative to baseline (pass --force to override).',
    };
    return {
      ok: false,
      reason: blockReason,
      error: nonOverridable
        ? `Refusing to publish SIM (${blockReason}; cannot be overridden with --force).`
        : (messages[blockReason] || `Refusing to publish SIM (${blockReason}; pass --force to override).`),
    };
  }

  const simPath = simPathForManifest(manifest);
  const { sim, forcedOverride } = withFileLock(`${simPath}.lock`, () => {
    const loaded = loadSim(simPath, manifest.module);
    if (autoConsolidate) {
      const preAttempts = (loaded.problems || []).reduce((acc, p) => acc + ((p.attempts && p.attempts.length) || 0), 0);
      if ((loaded.problems || []).length > 30 || preAttempts > 60) {
        consolidateSimData(loaded, 6);
        saveSim(simPath, loaded);
      }
    }

    let overrideRec = null;
    if (blockReason && force) {
      overrideRec = {
        reason: blockReason,
        at: new Date().toISOString(),
        run_dir: manifest.run_dir,
        mode: opts.out ? 'custom-out' : 'persistent',
      };
      const existingOverrides = Array.isArray(loaded.forced_overrides) ? loaded.forced_overrides : [];
      loaded.forced_overrides = [...existingOverrides, overrideRec].slice(-50);
      saveSim(simPath, loaded);
    }
    return { sim: loaded, forcedOverride: overrideRec };
  }, { label: 'sim' });

  sim.last_run_dir = manifest.run_dir;
  if (Array.isArray(manifest.scope)) {
    sim.scope = [...manifest.scope];
  }

  const outPath = opts.out
    ? path.resolve(opts.out)
    : defaultSimPathForModule(manifest.repo_root, manifest.module);
  withFileLock(`${outPath}.lock`, () => {
    saveSim(outPath, sim);
  }, { label: 'sim-publish' });

  let syncedOriginSim = null;
  if (
    !opts.out &&
    manifest.origin_repo_root &&
    realpathSafe(manifest.origin_repo_root) !== realpathSafe(manifest.repo_root)
  ) {
    syncedOriginSim = defaultSimPathForModule(manifest.origin_repo_root, manifest.module);
    withFileLock(`${syncedOriginSim}.lock`, () => {
      saveSim(syncedOriginSim, sim);
    }, { label: 'sim-publish' });
  }

  const totalAttempts = (sim.problems || []).reduce((acc, p) => acc + ((p.attempts && p.attempts.length) || 0), 0);
  return {
    ok: true,
    published_to: outPath,
    ...(syncedOriginSim ? { synced_origin_sim: syncedOriginSim } : {}),
    ...(forcedOverride ? { forced_override: forcedOverride } : {}),
    problems_count: (sim.problems || []).length,
    total_attempts: totalAttempts,
  };
}

function cmdSim(argv) {
  const action = argv[0];
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    printHelp('sim');
    process.exit(0);
  }
  if (action.startsWith('--')) {
    die('Usage: rsi-gate.mjs sim {show|merge|consolidate|publish|record-probe} --manifest <path> [options]', 64);
  }
  const simAllowedByAction = {
    show: ['manifest', 'format', 'max-attempts', 'since-round', 'summary', 'problem-id'],
    merge: ['manifest', 'from', 'into'],
    consolidate: ['manifest', 'max-attempts-per-problem'],
    publish: ['manifest', 'out', 'force'],
    'record-probe': [
      'manifest',
      'problem-id',
      'problem-name',
      'what',
      'reason',
      'metric',
      'axis',
      'change-kind',
      'worker',
      'files',
      'predict-buckets',
      'evidence',
      'competing-hypothesis',
      'abort-if',
      'outcome',
    ],
  };
  if (!Object.prototype.hasOwnProperty.call(simAllowedByAction, action)) {
    die(`Unknown sim subcommand: ${action}. Expected show|merge|consolidate|publish|record-probe`, 64);
  }
  const flags = parseCliFlags(argv.slice(1), {
    subcommand: `sim ${action}`,
    allowedKeys: simAllowedByAction[action],
  });
  if (flags.help) {
    printHelp('sim');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  const { manifest } = loadManifest(flags.manifest);
  const simPath = simPathForManifest(manifest);

  if (action === 'show') {
    const sim = loadSim(simPath, manifest.module);
    const fmt = (flags.format || 'md').toLowerCase();
    const maxAttempts = Math.max(1, Number(flags['max-attempts'] ?? 6));
    let sinceRound = null;
    if (flags['since-round'] !== undefined) {
      const parsedSince = Number(flags['since-round']);
      if (!Number.isInteger(parsedSince) || parsedSince < 0) {
        die(`Invalid --since-round: ${flags['since-round']} (must be integer >= 0)`);
      }
      sinceRound = parsedSince;
    }
    const summaryMode = Boolean(flags.summary);
    const problemIdRaw = flags['problem-id'] !== undefined ? String(flags['problem-id']).trim() : '';
    const resolvedPid = problemIdRaw ? resolveProblemId(sim, problemIdRaw) : null;
    const filteredProblems = resolvedPid
      ? (sim.problems || []).filter((p) => p.id === resolvedPid)
      : (sim.problems || []);
    const incrementalMode = sinceRound !== null || summaryMode;

    if (fmt === 'json') {
      if (!incrementalMode) {
        emitJson(resolvedPid ? { ...sim, problems: filteredProblems } : sim);
      } else {
        const summaries = filteredProblems.map(buildProblemAntiAmnesiaLine);
        const problemsOut = filteredProblems.map((p) => {
          const attempts = Array.isArray(p.attempts) ? p.attempts : [];
          const baseObj = {
            id: p.id,
            name: p.name,
            opened_round: p.opened_round,
            opened_in_run: p.opened_in_run,
            attempts_total: attempts.length,
            summary_line: buildProblemAntiAmnesiaLine(p),
          };
          if (!summaryMode) {
            baseObj.attempts = sinceRound !== null
              ? attempts.filter((a) => Number(a.round) >= sinceRound)
              : attempts;
          }
          return baseObj;
        });
        emitJson({
          version: sim.version,
          module: sim.module,
          carried_from: sim.carried_from,
          aliases: sim.aliases,
          since_round: sinceRound,
          summary: summaryMode,
          anti_amnesia_summaries: summaries,
          problems: problemsOut,
        });
      }
    } else if (fmt === 'md') {
      if (!incrementalMode) {
        const simView = resolvedPid ? { ...sim, problems: filteredProblems } : sim;
        console.log(renderSimMarkdown(simView, maxAttempts));
      } else {
        console.log(renderSimMarkdownIncremental(sim, filteredProblems, maxAttempts, {
          sinceRound,
          summaryOnly: summaryMode,
        }));
      }
    } else {
      die(`Invalid --format: ${flags.format} (expected md or json)`);
    }
    return;
  }

  if (action === 'merge') {
    if (!flags.from || !flags.into) die('--from and --into are required for sim merge');
    const mergeOut = withFileLock(`${simPath}.lock`, () => {
      const sim = loadSim(simPath, manifest.module);
      const fromId = resolveProblemId(sim, flags.from);
      const intoId = resolveProblemId(sim, flags.into);
      if (fromId === intoId) return { err: `--from (${fromId}) and --into (${intoId}) resolve to the same problem` };
      const fromProb = (sim.problems || []).find((p) => p.id === fromId);
      const intoProb = (sim.problems || []).find((p) => p.id === intoId);
      if (!fromProb) return { err: `Source problem not found: ${flags.from}` };
      if (!intoProb) return { err: `Target problem not found: ${flags.into}` };

      const combined = [...(intoProb.attempts || []), ...(fromProb.attempts || [])];
      combined.sort((a, b) => {
        const ta = String(a.timestamp || '');
        const tb = String(b.timestamp || '');
        if (ta !== tb) return ta.localeCompare(tb);
        return Number(a.round || 0) - Number(b.round || 0);
      });
      intoProb.attempts = combined;
      intoProb.archived_rejected_count = (intoProb.archived_rejected_count || 0) + (fromProb.archived_rejected_count || 0);
      if (Array.isArray(fromProb.archived_rejected_notes) && fromProb.archived_rejected_notes.length > 0) {
        intoProb.archived_rejected_notes = Array.from(
          new Set([...(intoProb.archived_rejected_notes || []), ...fromProb.archived_rejected_notes])
        ).slice(-20);
      }

      sim.problems = sim.problems.filter((p) => p.id !== fromId);
      sim.aliases = sim.aliases || {};
      sim.aliases[fromId] = intoId;
      for (const [k, v] of Object.entries(sim.aliases)) {
        if (v === fromId) sim.aliases[k] = intoId;
      }
      saveSim(simPath, sim);
      return {
        ok: true,
        merged_from: fromId,
        into: intoId,
        total_attempts: intoProb.attempts.length,
        aliases: sim.aliases,
      };
    }, { label: 'sim' });
    if (mergeOut.err) die(mergeOut.err);
    emitJson(mergeOut);
    return;
  }

  if (action === 'consolidate') {
    const maxAttempts = Math.max(1, Number(flags['max-attempts-per-problem'] ?? 6));
    const stats = withFileLock(`${simPath}.lock`, () => {
      const sim = loadSim(simPath, manifest.module);
      const st = consolidateSimData(sim, maxAttempts);
      saveSim(simPath, sim);
      return st;
    }, { label: 'sim' });
    emitJson({
      ok: true,
      ...stats,
    });
    return;
  }

  if (action === 'publish') {
    const pub = publishSimForManifest(manifest, {
      out: flags.out,
      force: Boolean(flags.force),
    });
    if (!pub.ok) {
      console.error(`rsi-gate error: ${pub.error}`);
      process.exit(1);
    }
    emitJson(pub);
    return;
  }

  if (action === 'record-probe') {
    const whatRaw = flags.what !== undefined ? String(flags.what).trim() : '';
    const reasonRaw = flags.reason !== undefined ? String(flags.reason).trim() : '';
    const whatStr = whatRaw || reasonRaw;
    const reasonStr = reasonRaw || whatRaw;
    if (!whatStr || !reasonStr) {
      die('--what and --reason are required for sim record-probe');
    }
    const probeOutcome = flags.outcome !== undefined
      ? String(flags.outcome).trim().toLowerCase()
      : 'discard-local';
    if (!['discard-local', 'verified-no-change'].includes(probeOutcome)) {
      die(`Invalid --outcome: ${flags.outcome} (expected discard-local|verified-no-change)`);
    }
    const competingHyp = flags['competing-hypothesis'] !== undefined
      ? String(flags['competing-hypothesis']).trim()
      : '';
    const abortIf = flags['abort-if'] !== undefined
      ? String(flags['abort-if']).trim()
      : '';
    const probeRes = withFileLock(`${simPath}.lock`, () => {
      const sim = loadSim(simPath, manifest.module);
      const explicitId = flags['problem-id'] !== undefined ? String(flags['problem-id']).trim() : '';
      const problemNameRaw = flags['problem-name'] !== undefined ? String(flags['problem-name']).trim() : '';
      const predictBuckets = splitListValues(flags['predict-buckets'] ? [flags['predict-buckets']] : []);
      const files = splitListValues(flags.files ? [flags.files] : []);
      const nowIso = new Date().toISOString();
      const roundNum = Number.isInteger(manifest.last_iteration)
        ? manifest.last_iteration
        : (Number(manifest.evaluations_count) || 0);

      let targetProblem = null;
      let createdNew = false;
      if (explicitId && explicitId.toLowerCase() !== 'new') {
        const resolvedId = resolveProblemId(sim, explicitId);
        targetProblem = (sim.problems || []).find((p) => p.id === resolvedId) || null;
      }
      if (!targetProblem) {
        const candidateName = deriveRootCauseName(problemNameRaw, `[Hypothesis] ${whatStr}`, predictBuckets);
        const normName = normalizeRootCause(candidateName);
        targetProblem = (sim.problems || []).find((p) => normalizeRootCause(p.name) === normName) || null;
        if (!targetProblem) {
          const nextNum = Number.isInteger(sim.next_id) && sim.next_id >= 1 ? sim.next_id : (sim.problems.length + 1);
          const newId = `P${nextNum}`;
          sim.next_id = nextNum + 1;
          targetProblem = {
            id: newId,
            name: candidateName,
            opened_round: roundNum,
            opened_in_run: manifest.run_dir,
            attempts: [],
          };
          sim.problems.push(targetProblem);
          createdNew = true;
        }
        if (explicitId && explicitId.toLowerCase() !== 'new' && explicitId !== targetProblem.id) {
          sim.aliases = sim.aliases || {};
          sim.aliases[explicitId] = targetProblem.id;
        }
      }

      let parsedMetric = null;
      if (flags.metric !== undefined && String(flags.metric).trim() !== '') {
        const num = Number(flags.metric);
        if (!Number.isFinite(num)) return { err: `Invalid --metric: ${flags.metric}` };
        parsedMetric = num;
      }
      const metricBefore = manifest.incumbent?.metric ?? manifest.baseline?.metric ?? null;
      const delta = (typeof metricBefore === 'number' && parsedMetric !== null)
        ? Number((manifest.direction === 'lower_is_better' ? metricBefore - parsedMetric : parsedMetric - metricBefore).toFixed(6))
        : null;

      const attempt = {
        round: roundNum,
        run_dir: manifest.run_dir,
        status: probeOutcome,
        accepted: false,
        action: 'probe',
        base_sha: String(manifest.incumbent?.sha || manifest.baseline_sha || '').slice(0, 12).toLowerCase() || null,
        what: sanitizeTsvCell(whatStr),
        reason: sanitizeTsvCell(reasonStr),
        ...(competingHyp ? { competing_hypothesis: sanitizeTsvCell(competingHyp) } : {}),
        ...(abortIf ? { abort_if: sanitizeTsvCell(abortIf) } : {}),
        ...(flags.axis ? { axis: String(flags.axis).trim() } : {}),
        ...(flags['change-kind'] ? { change_kind: String(flags['change-kind']).trim() } : {}),
        ...(flags.worker ? { worker: String(flags.worker).trim() } : {}),
        files,
        commit: null,
        metric_before: metricBefore,
        metric_after: parsedMetric,
        delta,
        guard_passed: false,
        predicted: predictBuckets,
        fixed: [],
        missed: predictBuckets,
        unverified: [],
        regressed: [],
        outcome_basis: 'local_probe',
        ...(flags.evidence ? { evidence: sanitizeTsvCell(flags.evidence) } : {}),
        provenance: {
          domain: manifest.module,
          dataset: manifest.dataset || 'default',
          policy: manifest.policy || 'unspecified',
          metric: manifest.metric,
          verify_sha: computeVerifyFingerprint(manifest),
        },
        timestamp: nowIso,
      };

      targetProblem.attempts = Array.isArray(targetProblem.attempts) ? targetProblem.attempts : [];
      targetProblem.attempts.push(attempt);
      sim.last_run_dir = manifest.run_dir;
      if (Array.isArray(manifest.scope)) sim.scope = [...manifest.scope];
      saveSim(simPath, sim);
      return { targetProblem, createdNew, parsedMetric, nowIso, roundNum };
    }, { label: 'sim' });
    if (probeRes.err) die(probeRes.err);
    const { targetProblem, createdNew, parsedMetric, nowIso, roundNum } = probeRes;

    const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
    const probeLedgerPath = path.join(runDirAbs, 'probe-ledger.tsv');
    if (!fs.existsSync(probeLedgerPath)) {
      fs.writeFileSync(
        probeLedgerPath,
        'timestamp\tround\tproblem_id\tworker\taxis\tchange_kind\tmetric\tstatus\twhat\treason\n',
        'utf8'
      );
    }
    const row = [
      nowIso,
      String(roundNum),
      targetProblem.id,
      sanitizeTsvCell(flags.worker || '-'),
      sanitizeTsvCell(flags.axis || '-'),
      sanitizeTsvCell(flags['change-kind'] || '-'),
      parsedMetric !== null ? String(parsedMetric) : '-',
      probeOutcome === 'verified-no-change' ? 'verified-no-change' : 'probe-discard',
      sanitizeTsvCell(whatStr),
      sanitizeTsvCell(reasonStr),
    ].join('\t') + '\n';
    fs.appendFileSync(probeLedgerPath, row, 'utf8');

    emitJson({
      ok: true,
      problem_id: targetProblem.id,
      created_new: createdNew,
      attempt_count: targetProblem.attempts.length,
      sim_path: simPath,
      probe_ledger: probeLedgerPath,
    });
    return;
  }
}

function parseOrthogonalMetricSpec(rawSpec) {
  return parseOrthogonalMetricSpecLib(rawSpec, (msg) => die(msg));
}

function isProtectedEvalPath(relOrName) {
  return isProtectedEvalPathLib(relOrName, matchesHoldout);
}

function buildBehaviorSig(diagJson) {
  return buildBehaviorSigLib(diagJson, extractItemScoresFromDiagnostics);
}

function assertSafeInputJsonPath(manifest, rawPath, code, maxBytes) {
  const deny = (msg) => {
    emitJson({ ok: false, reason: code, error: msg });
    process.exit(3);
  };
  const val = String(rawPath || '').trim();
  if (!val) deny(`${code}: empty input path`);
  const repoReal = realpathSafe(manifest.repo_root);
  const abs = realpathSafe(path.resolve(repoReal, val));
  const rel = toPosix(path.relative(repoReal, abs));
  if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
    deny(`${code}: input path escapes repository root`);
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    deny(`${code}: input file does not exist or cannot be stated`);
  }
  if (!stat.isFile()) {
    deny(`${code}: input path is not a regular file`);
  }
  if (stat.size > maxBytes) {
    deny(`${code}: input file exceeds ${maxBytes} bytes`);
  }
  if (
    matchesHoldout(rel, manifest.holdout_patterns || []) ||
    isProtectedEvalPathLib(rel, matchesHoldout) ||
    REPAIR_PATCH_REL_RE.test(rel)
  ) {
    deny(`${code}: input path matches protected/holdout/repair pattern`);
  }
  try {
    return JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch {
    deny(`${code}: input file is not valid JSON`);
  }
}

function cmdSteppingStone(argv) {
  const action = argv[0];
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    printHelp('stepping-stone');
    process.exit(0);
  }
  if (action.startsWith('--')) {
    die('Usage: rsi-gate.mjs stepping-stone {add|list|prune|digest} --manifest <path> [options]', 64);
  }
  const allowedByAction = {
    add: ['manifest', 'sha', 'metric', 'orthogonal-metric', 'axis', 'summary', 'files', 'guard-passed', 'max-drop', 'worker', 'diagnostics', 'niche-mode', 'max-capacity'],
    list: ['manifest', 'format'],
    prune: ['manifest', 'sha', 'all-superseded', 'force-primary-only'],
    digest: ['manifest', 'max-tokens'],
  };
  if (!Object.prototype.hasOwnProperty.call(allowedByAction, action)) {
    die(`Unknown stepping-stone subcommand: ${action}. Expected add|list|prune|digest`, 64);
  }
  const flags = parseCliFlags(argv.slice(1), {
    subcommand: `stepping-stone ${action}`,
    allowedKeys: allowedByAction[action],
    booleanKeys: ['all-superseded', 'force-primary-only', 'pretty', 'help'],
  });
  if (flags.help) {
    printHelp('stepping-stone');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  const { manifest } = loadManifest(flags.manifest);
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const archivePath = path.join(runDirAbs, 'stepping-stones.json');

  if (action === 'digest') {
    const archive = loadSteppingStones(archivePath, manifest.module);
    const maxTokens = flags['max-tokens'] !== undefined ? Number(flags['max-tokens']) : 300;
    if (!Number.isFinite(maxTokens) || maxTokens < 30 || maxTokens > 1000) {
      die(`Invalid --max-tokens: ${flags['max-tokens']} (expected 30..1000)`, 64);
    }
    const text = buildSteppingStoneDigest(archive, maxTokens);
    console.log(text || '_No stepping stones recorded._');
    return;
  }

  if (action === 'add') {
    if (!flags.sha || !flags.metric || !flags['orthogonal-metric'] || !flags.axis || !flags.summary) {
      die('--sha, --metric, --orthogonal-metric, --axis, and --summary are required for stepping-stone add');
    }
    const guardStr = String(flags['guard-passed'] ?? '').trim().toLowerCase();
    if (guardStr !== 'true' && guardStr !== '1') {
      emitJson({
        ok: false,
        reason: 'guard_required',
        error: 'Stepping stone requires --guard-passed true',
      });
      process.exit(3);
    }
    const sha = String(flags.sha).trim();
    const metricVal = Number(flags.metric);
    if (!Number.isFinite(metricVal)) die(`Invalid --metric: ${flags.metric}`);
    const orth = parseOrthogonalMetricSpec(flags['orthogonal-metric']);
    const axis = String(flags.axis).trim();
    const summary = sanitizeTsvCell(flags.summary);
    const files = splitListValues(flags.files ? [flags.files] : []);
    const incMetric = manifest.incumbent?.metric ?? manifest.baseline?.metric ?? null;

    let maxCapOverride = null;
    if (flags['max-capacity'] !== undefined) {
      const mc = Number(flags['max-capacity']);
      if (!Number.isInteger(mc) || mc < 2 || mc > 8) {
        die(`Invalid --max-capacity: ${flags['max-capacity']} (expected integer 2..8)`, 64);
      }
      maxCapOverride = mc;
    }
    let nicheModeOverride = null;
    if (flags['niche-mode'] !== undefined) {
      const nm = String(flags['niche-mode']).trim().toLowerCase();
      if (nm !== 'orthogonal' && nm !== 'pareto') {
        die(`Invalid --niche-mode: ${flags['niche-mode']} (expected orthogonal|pareto)`, 64);
      }
      nicheModeOverride = nm;
    }
    let behaviorSig = null;
    if (flags.diagnostics !== undefined) {
      const diagJson = assertSafeInputJsonPath(manifest, flags.diagnostics, 'diagnostics_path_denied', 5 * 1024 * 1024);
      behaviorSig = buildBehaviorSig(diagJson);
    }

    if (flags['max-drop'] !== undefined && typeof incMetric === 'number') {
      const maxDrop = Number(flags['max-drop']);
      if (!Number.isFinite(maxDrop) || maxDrop < 0) die(`Invalid --max-drop: ${flags['max-drop']}`);
      const drop = manifest.direction === 'lower_is_better'
        ? metricVal - incMetric
        : incMetric - metricVal;
      if (drop > maxDrop) {
        emitJson({
          ok: false,
          reason: 'exceeds_max_drop',
          drop: Number(drop.toFixed(6)),
          max_drop: maxDrop,
        });
        process.exit(3);
      }
    }

    const addRes = withFileLock(`${archivePath}.lock`, () => {
      const archive = loadSteppingStones(archivePath, manifest.module);
      if (nicheModeOverride !== null) archive.niche_mode = nicheModeOverride;
      if (maxCapOverride !== null) archive.max_capacity = maxCapOverride;
      const activeNicheMode = nicheModeOverride || archive.niche_mode || 'orthogonal';
      const maxCap = archive.max_capacity || 4;
      const nowIso = new Date().toISOString();
      const stone = {
        sha,
        axis,
        primary_metric: metricVal,
        orthogonal_metric_name: orth.name,
        orthogonal_metric_value: orth.value,
        orthogonal_direction: orth.direction,
        files,
        summary,
        ...(flags.worker ? { worker: String(flags.worker).trim() } : {}),
        ...(behaviorSig ? { behavior_sig: behaviorSig } : {}),
        guard_passed: true,
        recorded_at: nowIso,
      };

      const sameShaIdx = archive.stones.findIndex((s) => s.sha === sha);
      if (sameShaIdx >= 0) {
        archive.stones[sameShaIdx] = stone;
      } else if (activeNicheMode === 'pareto') {
        const sameNiche = archive.stones.filter(
          (s) => s.axis === axis && s.orthogonal_metric_name === orth.name
        );
        for (const existing of sameNiche) {
          if (paretoDominates(existing, stone, manifest.direction)) {
            return {
              exitCode: 3,
              payload: {
                ok: false,
                reason: 'dominated_stepping_stone',
                existing_sha: existing.sha,
                existing_value: existing.orthogonal_metric_value,
                candidate_value: orth.value,
              },
            };
          }
          const samePrimary = Math.abs(Number(existing.primary_metric) - Number(stone.primary_metric)) <= 1e-12;
          const sameOrth = Math.abs(Number(existing.orthogonal_metric_value) - Number(stone.orthogonal_metric_value)) <= 1e-12;
          if (samePrimary && sameOrth) {
            const comp = stoneComplementarity(existing, stone);
            if (comp === 0 || comp === null) {
              return {
                exitCode: 3,
                payload: {
                  ok: false,
                  reason: 'dominated_stepping_stone',
                  existing_sha: existing.sha,
                  existing_value: existing.orthogonal_metric_value,
                  candidate_value: orth.value,
                },
              };
            }
          }
        }
        archive.stones = archive.stones.filter((s) => {
          if (s.axis !== axis || s.orthogonal_metric_name !== orth.name) return true;
          return !paretoDominates(stone, s, manifest.direction);
        });
        archive.stones.push(stone);
      } else {
        const sameNicheIdx = archive.stones.findIndex(
          (s) => s.axis === axis && s.orthogonal_metric_name === orth.name
        );
        if (sameNicheIdx >= 0) {
          const existing = archive.stones[sameNicheIdx];
          if (!isStrictlyBetterOrthogonal(orth.value, existing.orthogonal_metric_value, orth.direction)) {
            return {
              exitCode: 3,
              payload: {
                ok: false,
                reason: 'dominated_stepping_stone',
                existing_sha: existing.sha,
                existing_value: existing.orthogonal_metric_value,
                candidate_value: orth.value,
              },
            };
          }
          archive.stones[sameNicheIdx] = stone;
        } else {
          archive.stones.push(stone);
        }
      }

      if (archive.stones.length > maxCap) {
        const byOrth = new Map();
        for (const s of archive.stones) {
          if (!byOrth.has(s.orthogonal_metric_name)) byOrth.set(s.orthogonal_metric_name, []);
          byOrth.get(s.orthogonal_metric_name).push(s);
        }
        const nonDomSet = new Set();
        for (const group of byOrth.values()) {
          for (const s of group) {
            const dom = group.some((o) => o !== s && paretoDominates(o, s, manifest.direction));
            if (!dom) nonDomSet.add(s);
          }
        }
        const axisCounts = {};
        for (const s of archive.stones) axisCounts[s.axis] = (axisCounts[s.axis] || 0) + 1;
        const pool = Array.from(nonDomSet);
        const sortBase = (a, b) => {
          const ua = (axisCounts[a.axis] || 1) === 1 ? 1 : 0;
          const ub = (axisCounts[b.axis] || 1) === 1 ? 1 : 0;
          if (ua !== ub) return ub - ua;
          const pa = normPrimaryForDirection(a.primary_metric, manifest.direction);
          const pb = normPrimaryForDirection(b.primary_metric, manifest.direction);
          if (pa !== pb) return pb - pa;
          const ta = String(b.recorded_at || '').localeCompare(String(a.recorded_at || ''));
          if (ta !== 0) return ta;
          return String(a.sha).localeCompare(String(b.sha));
        };
        const remaining = [...(pool.length >= maxCap ? pool : archive.stones)].sort(sortBase);
        const selected = [];
        if (remaining.length > 0) selected.push(remaining.shift());
        while (selected.length < maxCap && remaining.length > 0) {
          let bestIdx = 0;
          let bestRank = -1;
          let bestComp = -1;
          for (let i = 0; i < remaining.length; i += 1) {
            const cand = remaining[i];
            const comps = selected.map((sel) => stoneComplementarity(cand, sel)).filter((v) => v !== null);
            const minComp = comps.length > 0 ? Math.min(...comps) : null;
            const rank = minComp === null ? 1 : (minComp > 0 ? 2 : 0);
            const cv = minComp ?? -1;
            if (
              rank > bestRank ||
              (rank === bestRank && cv > bestComp + 1e-12) ||
              (rank === bestRank && Math.abs(cv - bestComp) <= 1e-12 && sortBase(cand, remaining[bestIdx]) < 0)
            ) {
              bestIdx = i;
              bestRank = rank;
              bestComp = cv;
            }
          }
          selected.push(remaining.splice(bestIdx, 1)[0]);
        }
        archive.stones = selected;
      }

      saveSteppingStones(archivePath, archive);
      return {
        exitCode: 0,
        payload: {
          ok: true,
          added: stone,
          niche_mode: activeNicheMode,
          stones_count: archive.stones.length,
          max_capacity: maxCap,
          archive_path: archivePath,
        },
      };
    }, { label: 'stepping-stones' });
    emitJson(addRes.payload);
    if (addRes.exitCode !== 0) process.exit(addRes.exitCode);
    return;
  }

  if (action === 'list') {
    const archive = loadSteppingStones(archivePath, manifest.module);
    const fmt = (flags.format || 'json').toLowerCase();
    const disjointPairs = computeDisjointStonePairs(archive.stones);
    if (fmt === 'md') {
      if (archive.stones.length === 0) {
        console.log('_No stepping stones recorded._');
        return;
      }
      const lines = [
        '| SHA | Axis | Primary | Orthogonal | Files | Summary |',
        '|---|---|---:|---:|---|---|',
      ];
      for (const s of archive.stones) {
        lines.push(`| \`${String(s.sha).slice(0, 12)}\` | \`${s.axis}\` | ${s.primary_metric} | \`${s.orthogonal_metric_name}=${s.orthogonal_metric_value}\` | ${(s.files || []).join(', ') || '-'} | ${s.summary} |`);
      }
      console.log(lines.join('\n'));
      return;
    }
    emitJson({
      ok: true,
      niche_mode: archive.niche_mode || 'orthogonal',
      stones: archive.stones,
      stones_count: archive.stones.length,
      disjoint_pairs: disjointPairs,
      archive_path: archivePath,
    });
    return;
  }

  if (action === 'prune') {
    if (!flags.sha && !flags['all-superseded']) {
      die('Specify --sha <sha> or --all-superseded for stepping-stone prune');
    }
    const pruneOut = withFileLock(`${archivePath}.lock`, () => {
      const archive = loadSteppingStones(archivePath, manifest.module);
      const before = archive.stones.length;
      let keptPareto = 0;
      let keptSingleton = 0;
      let prunedDominated = 0;
      let prunedIncumbentDominated = 0;

      if (flags.sha) {
        const targetSha = String(flags.sha).trim();
        archive.stones = archive.stones.filter((s) => s.sha !== targetSha && !String(s.sha).startsWith(targetSha));
      } else {
        const incSha = manifest.incumbent?.sha || manifest.baseline?.sha;
        const incMetric = manifest.incumbent?.metric;
        const incGuards = manifest.incumbent?.guard_metrics || {};
        const forcePrimaryOnly = Boolean(flags['force-primary-only']);

        const orthGroups = new Map();
        for (const s of archive.stones) {
          if (s.sha === incSha) continue;
          if (!orthGroups.has(s.orthogonal_metric_name)) orthGroups.set(s.orthogonal_metric_name, []);
          orthGroups.get(s.orthogonal_metric_name).push(s);
        }

        archive.stones = archive.stones.filter((s) => {
          if (s.sha === incSha) return false;
          const worsePrimary = typeof incMetric === 'number'
            ? (manifest.direction === 'lower_is_better' ? s.primary_metric > incMetric : s.primary_metric < incMetric)
            : false;
          if (!worsePrimary) return true;
          if (forcePrimaryOnly) {
            prunedIncumbentDominated += 1;
            return false;
          }
          const incOrthVal = parseNumericMetric(incGuards[s.orthogonal_metric_name]);
          if (incOrthVal !== null) {
            if (isStrictlyBetterOrthogonal(s.orthogonal_metric_value, incOrthVal, s.orthogonal_direction)) {
              keptPareto += 1;
              return true;
            }
            prunedIncumbentDominated += 1;
            return false;
          }
          const group = orthGroups.get(s.orthogonal_metric_name) || [];
          if (group.length <= 1) {
            keptSingleton += 1;
            return true;
          }
          const dominated = group.some((o) => o !== s && paretoDominates(o, s, manifest.direction));
          if (dominated) {
            prunedDominated += 1;
            return false;
          }
          keptPareto += 1;
          return true;
        });
      }
      saveSteppingStones(archivePath, archive);
      return {
        ok: true,
        removed: before - archive.stones.length,
        kept_pareto: keptPareto,
        kept_uncomparable_singleton: keptSingleton,
        pruned_dominated: prunedDominated,
        pruned_incumbent_dominated: prunedIncumbentDominated,
        stones_count: archive.stones.length,
        archive_path: archivePath,
      };
    }, { label: 'stepping-stones' });
    emitJson(pruneOut);
    return;
  }
}

function resolveStageRunDir(flags) {
  if (!flags.manifest && !flags['run-dir']) {
    die('Either --manifest or --run-dir is required');
  }
  if (flags.manifest) {
    const { manifest } = loadManifest(flags.manifest);
    const runDirAbs = realpathSafe(path.resolve(manifest.repo_root, manifest.run_dir));
    if (flags['run-dir']) {
      const explicitAbs = realpathSafe(path.resolve(process.cwd(), flags['run-dir']));
      if (runDirAbs !== explicitAbs) {
        die(`--run-dir (${explicitAbs}) conflicts with manifest run_dir (${runDirAbs})`);
      }
    }
    return {
      runDirAbs,
      runDirLabel: toPosix(manifest.run_dir),
    };
  }
  const cwd = process.cwd();
  const runDirAbs = realpathSafe(path.resolve(cwd, flags['run-dir']));
  const topRes = runGit(['rev-parse', '--show-toplevel'], cwd);
  let runDirLabel = toPosix(flags['run-dir']);
  if (topRes.status === 0) {
    const repoRoot = realpathSafe(topRes.stdout.trim());
    const rel = toPosix(path.relative(repoRoot, runDirAbs));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      runDirLabel = rel;
    }
  }
  return { runDirAbs, runDirLabel };
}

function loadStageLedger(ledgerPath, runDirLabel) {
  try {
    return loadStageLedgerLib(ledgerPath, runDirLabel);
  } catch (err) {
    die(err.message);
  }
}

function resolveProjectRootForHoldout(explicitRepoRoot) {
  const base = explicitRepoRoot
    ? realpathSafe(path.resolve(explicitRepoRoot))
    : (() => {
        const cwd = process.cwd();
        const topRes = runGit(['rev-parse', '--show-toplevel'], cwd);
        return topRes.status === 0 ? realpathSafe(topRes.stdout.trim()) : realpathSafe(cwd);
      })();
  const origin = detectOriginRepoRoot(base);
  return origin || base;
}

function loadHoldoutLedger(ledgerPath) {
  try {
    return loadHoldoutLedgerLib(ledgerPath);
  } catch (err) {
    die(err.message);
  }
}

function getHoldoutEntry(projectRoot, holdoutId) {
  try {
    return getHoldoutEntryLib(projectRoot, holdoutId);
  } catch (err) {
    die(err.message);
  }
}

function recordHoldoutOpen(projectRoot, opts) {
  try {
    return recordHoldoutOpenLib(projectRoot, opts);
  } catch (err) {
    die(err.message);
  }
}

function cmdHoldout(argv) {
  const action = argv[0];
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    printHelp('holdout');
    process.exit(0);
  }
  if (action.startsWith('--')) {
    die('Usage: rsi-gate.mjs holdout {status|record|check} [options]', 64);
  }
  const allowedByAction = {
    status: ['holdout-id', 'repo-root', 'format'],
    record: ['holdout-id', 'run-dir', 'source', 'command', 'metric', 'ok', 'notes', 'strict', 'ack-degraded-holdout', 'repo-root'],
    check: ['holdout-id', 'max-opens', 'repo-root'],
  };
  if (!Object.prototype.hasOwnProperty.call(allowedByAction, action)) {
    die(`Unknown holdout subcommand: ${action}. Expected status|record|check`, 64);
  }
  const flags = parseCliFlags(argv.slice(1), {
    subcommand: `holdout ${action}`,
    allowedKeys: allowedByAction[action],
    booleanKeys: ['strict', 'ack-degraded-holdout', 'pretty', 'help'],
  });
  if (flags.help) {
    printHelp('holdout');
    process.exit(0);
  }
  const projectRoot = resolveProjectRootForHoldout(flags['repo-root']);
  const ledgerPath = holdoutLedgerPathForRoot(projectRoot);

  if (action === 'record') {
    if (!flags['holdout-id']) die('--holdout-id is required for holdout record');
    const holdoutId = String(flags['holdout-id']).trim();
    if (flags.strict && !flags['ack-degraded-holdout']) {
      const { entry: existing } = getHoldoutEntry(projectRoot, holdoutId);
      const priorOpens = existing ? Number(existing.opens_count || 0) : 0;
      if (priorOpens >= 1) {
        emitJson({
          ok: false,
          action: 'record',
          reason: 'holdout_budget_exhausted',
          project_root: projectRoot,
          ledger_path: ledgerPath,
          holdout_id: holdoutId,
          opens_count: priorOpens,
          degraded: true,
          seal_status: 'DEGRADED_REUSED',
          warning: `Refusing to silently re-open holdout '${holdoutId}' (already opened ${priorOpens} time(s)). Rotate to an untouched split or pass --ack-degraded-holdout with explicit user approval.`,
          history: existing?.history || [],
        });
        process.exit(1);
      }
    }
    let metricVal;
    if (flags.metric !== undefined) {
      const n = Number(String(flags.metric).trim());
      if (!Number.isFinite(n)) die(`Invalid --metric: ${flags.metric}`);
      metricVal = n;
    }
    let okVal;
    if (flags.ok !== undefined) {
      const norm = String(flags.ok).trim().toLowerCase();
      if (norm !== 'true' && norm !== 'false') die(`Invalid --ok: ${flags.ok} (must be true or false)`);
      okVal = norm === 'true';
    }
    const sourceVal = flags.source ? String(flags.source).trim() : 'cli';
    const rec = recordHoldoutOpen(projectRoot, {
      holdoutId,
      runDir: flags['run-dir'] ? String(flags['run-dir']).trim() : null,
      source: sourceVal,
      command: flags.command ? String(flags.command).trim() : null,
      metric: metricVal,
      ok: okVal,
      notes: flags.notes ? String(flags.notes).trim() : null,
    });
    emitJson({
      ok: true,
      action: 'record',
      project_root: projectRoot,
      ledger_path: rec.ledger_path,
      holdout_id: rec.holdout_id,
      opens_count: rec.opens_count,
      degraded: rec.degraded,
      seal_status: rec.seal_status,
      ...(rec.warning ? { warning: rec.warning } : {}),
      entry: rec.entry,
    });
    return;
  }

  if (action === 'check') {
    if (!flags['holdout-id']) die('--holdout-id is required for holdout check');
    const holdoutId = String(flags['holdout-id']).trim();
    let maxOpens = 1;
    if (flags['max-opens'] !== undefined) {
      const n = Number(flags['max-opens']);
      if (!Number.isInteger(n) || n < 1) die(`Invalid --max-opens: ${flags['max-opens']} (must be integer >= 1)`);
      maxOpens = n;
    }
    const { entry } = getHoldoutEntry(projectRoot, holdoutId);
    const opensCount = entry ? Number(entry.opens_count || 0) : 0;
    const degraded = opensCount >= 2;
    const withinBudget = opensCount < maxOpens;
    const payload = {
      ok: withinBudget,
      action: 'check',
      project_root: projectRoot,
      ledger_path: ledgerPath,
      holdout_id: holdoutId,
      opens_count: opensCount,
      max_opens: maxOpens,
      degraded,
      ...(withinBudget ? {} : {
        reason: 'holdout_budget_exhausted',
        warning: `Holdout '${holdoutId}' has already been opened ${opensCount} time(s) (budget=${maxOpens}). Opening it again degrades statistical independence to validation-set level.`,
      }),
      history: entry?.history || [],
    };
    emitJson(payload);
    if (!withinBudget) process.exit(1);
    return;
  }

  // status
  const fmt = String(flags.format || 'json').trim().toLowerCase();
  if (fmt !== 'json' && fmt !== 'md') {
    die(`Invalid --format: ${flags.format} (must be json or md)`);
  }
  const { exists, ledger } = loadHoldoutLedger(ledgerPath);
  const filterId = flags['holdout-id'] ? String(flags['holdout-id']).trim() : null;
  const entries = Object.values(ledger.holdouts || {}).filter((e) => !filterId || e.holdout_id === filterId);
  if (fmt === 'md') {
    if (entries.length === 0) {
      console.log('_No holdout opens recorded._');
      return;
    }
    const lines = [
      '| Holdout ID | Opens | Degraded | Last Opened | Runs |',
      '|---|---:|---|---|---|',
    ];
    for (const e of entries) {
      const runs = (e.history || []).map((h) => h.run_dir || h.source || '-').join(', ');
      lines.push(`| \`${sanitizeTsvCell(e.holdout_id)}\` | ${e.opens_count} | ${e.degraded ? 'YES' : 'no'} | ${sanitizeTsvCell(e.last_opened_at || '-')} | ${sanitizeTsvCell(runs)} |`);
    }
    console.log(lines.join('\n'));
    return;
  }
  emitJson({
    ok: true,
    exists,
    project_root: projectRoot,
    ledger_path: ledgerPath,
    schema_version: ledger.schema_version,
    holdouts: entries,
  });
}

function parseStageDatasetHashes(raw) {
  try {
    return parseStageDatasetHashesLib(raw, splitListValues);
  } catch (err) {
    die(err.message);
  }
}

function parseStageDumbBaseline(raw) {
  try {
    return parseStageDumbBaselineLib(raw);
  } catch (err) {
    die(err.message);
  }
}

function cmdStage(argv) {
  const action = argv[0];
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    printHelp('stage');
    process.exit(0);
  }
  if (action.startsWith('--')) {
    die('Usage: rsi-gate.mjs stage {register|complete|status} (--manifest <path> | --run-dir <dir>) [options]', 64);
  }
  const allowedByAction = {
    register: [
      'manifest', 'run-dir', 'stage-id', 'hypothesis', 'axis',
      'pass-criteria', 'kill-criteria', 'min-effect', 'dumb-baseline', 'dataset-hashes', 'budget',
    ],
    complete: [
      'manifest', 'run-dir', 'stage-id', 'outcome', 'evidence', 'observed-effect', 'metrics-json',
      'holdout-id', 'ack-degraded-holdout', 'holdout-metric', 'repo-root', 'force-order',
    ],
    status: [
      'manifest', 'run-dir', 'format',
    ],
  };
  if (!Object.prototype.hasOwnProperty.call(allowedByAction, action)) {
    die(`Unknown stage subcommand: ${action}. Expected register|complete|status`, 64);
  }

  const flags = parseCliFlags(argv.slice(1), {
    subcommand: `stage ${action}`,
    allowedKeys: allowedByAction[action],
    booleanKeys: ['force-order', 'ack-degraded-holdout', 'pretty', 'help'],
  });
  if (flags.help) {
    printHelp('stage');
    process.exit(0);
  }

  const { runDirAbs, runDirLabel } = resolveStageRunDir(flags);
  const ledgerPath = path.join(runDirAbs, 'stage-ledger.json');

  if (action === 'register') {
    if (!flags['stage-id']) die('--stage-id is required for stage register');
    if (!flags.hypothesis) die('--hypothesis is required for stage register');
    if (!flags.axis) die('--axis is required for stage register');
    if (!flags['pass-criteria']) die('--pass-criteria is required for stage register');
    if (!flags['kill-criteria']) die('--kill-criteria is required for stage register');

    const stageId = String(flags['stage-id']).trim();
    if (!stageId) die('--stage-id must not be empty');

    const out = withFileLock(stageLedgerLockPathForRun(runDirAbs), () => {
      const { ledger } = loadStageLedger(ledgerPath, runDirLabel);
      if (ledger.stages.some((s) => s && s.stage_id === stageId)) {
        return { error: `Stage '${stageId}' is already registered in ${ledgerPath}; refusing overwrite` };
      }

      let minPracticalEffect = null;
      if (flags['min-effect'] !== undefined) {
        const rawMin = String(flags['min-effect']).trim();
        if (rawMin) {
          const parsedNum = Number(rawMin);
          minPracticalEffect = Number.isFinite(parsedNum) ? parsedNum : rawMin;
        }
      }

      const entry = {
        stage_id: stageId,
        hypothesis: String(flags.hypothesis).trim(),
        axis: String(flags.axis).trim(),
        pass_criteria: String(flags['pass-criteria']).trim(),
        kill_criteria: String(flags['kill-criteria']).trim(),
        min_practical_effect: minPracticalEffect,
        dumb_baseline: parseStageDumbBaseline(flags['dumb-baseline']),
        dataset_split_hashes: parseStageDatasetHashes(flags['dataset-hashes']),
        compute_budget: flags.budget !== undefined ? String(flags.budget).trim() : null,
        status: 'PRE_REGISTERED',
        registered_at: new Date().toISOString(),
        completed_at: null,
        evidence: null,
        observed_effect: null,
        metrics: null,
      };

      ledger.stages.push(entry);
      saveStageLedgerAtomic(ledgerPath, ledger);
      return { ledger, entry };
    }, { label: 'stage-ledger' });
    if (out.error) die(out.error, 1);
    emitJson({
      ok: true,
      action: 'register',
      ledger_path: ledgerPath,
      run_dir: out.ledger.run_dir,
      stage: out.entry,
      stages_count: out.ledger.stages.length,
    });
    return;
  }

  if (action === 'complete') {
    if (!flags['stage-id']) die('--stage-id is required for stage complete');
    if (!flags.outcome) die('--outcome is required for stage complete');
    if (!flags.evidence) die('--evidence is required for stage complete');

    const stageId = String(flags['stage-id']).trim();
    const outcome = String(flags.outcome).trim().toUpperCase();
    if (outcome !== 'PASS' && outcome !== 'KILL_STAGE') {
      die(`Invalid --outcome: ${flags.outcome} (must be PASS or KILL_STAGE)`);
    }

    let observedEffect;
    if (flags['observed-effect'] !== undefined) {
      const parsedObs = Number(String(flags['observed-effect']).trim());
      if (!Number.isFinite(parsedObs)) {
        die(`Invalid --observed-effect: ${flags['observed-effect']}`);
      }
      observedEffect = parsedObs;
    }

    let parsedMetrics = undefined;
    if (flags['metrics-json'] !== undefined) {
      try {
        parsedMetrics = JSON.parse(String(flags['metrics-json']));
      } catch (err) {
        die(`Invalid --metrics-json: ${err.message}`);
      }
      if (!parsedMetrics || typeof parsedMetrics !== 'object' || Array.isArray(parsedMetrics)) {
        die('--metrics-json must parse to a JSON object');
      }
    }

    let holdoutMetricVal;
    if (flags['holdout-metric'] !== undefined) {
      const hm = Number(String(flags['holdout-metric']).trim());
      if (!Number.isFinite(hm)) die(`Invalid --holdout-metric: ${flags['holdout-metric']}`);
      holdoutMetricVal = hm;
    }

    const forceOrder = Boolean(flags['force-order']);
    const holdoutId = flags['holdout-id'] ? String(flags['holdout-id']).trim() : null;
    const ackDegradedHoldout = Boolean(flags['ack-degraded-holdout']);
    const holdoutProjectRoot = holdoutId ? resolveProjectRootForHoldout(flags['repo-root']) : null;

    const completeRes = withFileLock(stageLedgerLockPathForRun(runDirAbs), () => {
      if (!fs.existsSync(ledgerPath)) {
        return { dieMsg: `Stage ledger not found at ${ledgerPath}; register stage '${stageId}' first`, dieCode: 1 };
      }
      const { ledger } = loadStageLedger(ledgerPath, runDirLabel);
      const stage = ledger.stages.find((s) => s && s.stage_id === stageId);
      if (!stage) {
        return { dieMsg: `Stage '${stageId}' not found in ${ledgerPath}; register it first`, dieCode: 1 };
      }
      if (stage.status !== 'PRE_REGISTERED') {
        return { dieMsg: `Stage '${stageId}' is already completed with status '${stage.status}'; refusing re-completion`, dieCode: 1 };
      }

      if (outcome === 'PASS' && stageId.toUpperCase().startsWith('G2')) {
        const hasContract = fs.existsSync(contractPathForRun(runDirAbs));
        const hasAudit = fs.existsSync(evalAuditPathForRun(runDirAbs));
        if (hasContract || hasAudit) {
          const eaDoc = loadEvalAuditDoc(runDirAbs);
          if (eaDoc?.by_profile?.strict?.promotion_eligible !== true) {
            return {
              exitCode: 3,
              json: {
                ok: false,
                reason: 'g2_strict_eval_audit_required',
                error: `Cannot mark '${stageId}' PASS without by_profile.strict.promotion_eligible === true in eval-audit.json (cannot be overridden by --force-order).`,
              },
            };
          }
        }
      }

      if (!forceOrder) {
        const upperId = stageId.toUpperCase();
        if (upperId.startsWith('G1')) {
          const hasG0Pass = ledger.stages.some(
            (s) => s && String(s.stage_id || '').toUpperCase().startsWith('G0') && s.status === 'PASSED'
          );
          if (!hasG0Pass) {
            return { dieMsg: `Sequential gate violation: cannot complete '${stageId}' before a G0* stage has status 'PASSED' (pass --force-order to override)`, dieCode: 1 };
          }
        } else if (upperId.startsWith('G2')) {
          const hasG1Pass = ledger.stages.some(
            (s) => s && String(s.stage_id || '').toUpperCase().startsWith('G1') && s.status === 'PASSED'
          );
          if (!hasG1Pass) {
            return { dieMsg: `Sequential gate violation: cannot complete '${stageId}' before a G1* stage has status 'PASSED' (pass --force-order to override)`, dieCode: 1 };
          }
        }
      }

      if (
        outcome === 'PASS' &&
        typeof stage.min_practical_effect === 'number' &&
        Number.isFinite(stage.min_practical_effect) &&
        observedEffect !== undefined &&
        observedEffect < stage.min_practical_effect &&
        !forceOrder
      ) {
        return {
          dieMsg: `Minimum practical effect gate failed: observed_effect (${observedEffect}) < pre-registered min_practical_effect (${stage.min_practical_effect}). Record --outcome KILL_STAGE or pass --force-order to override.`,
          dieCode: 1,
        };
      }

      if (holdoutId) {
        const { entry: existingHoldout } = getHoldoutEntry(holdoutProjectRoot, holdoutId);
        const priorOpens = existingHoldout ? Number(existingHoldout.opens_count || 0) : 0;
        if (priorOpens >= 1 && !ackDegradedHoldout) {
          return {
            dieMsg: `Holdout budget exhausted: '${holdoutId}' has already been opened ${priorOpens} time(s) in autoresearch/holdout-ledger.json. NEVER label a re-opened holdout single_shot_sealed; rotate to an untouched split or pass --ack-degraded-holdout with explicit user approval.`,
            dieCode: 1,
          };
        }
      }

      stage.status = outcome === 'PASS' ? 'PASSED' : 'KILLED';
      stage.completed_at = new Date().toISOString();
      stage.evidence = String(flags.evidence).trim();
      if (observedEffect !== undefined) {
        stage.observed_effect = observedEffect;
      }
      if (parsedMetrics !== undefined) {
        stage.metrics = parsedMetrics;
      }

      const stageWarnings = [];
      let holdoutRecord = null;
      if (holdoutId) {
        holdoutRecord = recordHoldoutOpen(holdoutProjectRoot, {
          holdoutId,
          runDir: ledger.run_dir,
          source: 'staged',
          metric: holdoutMetricVal !== undefined ? holdoutMetricVal : observedEffect,
          ok: outcome === 'PASS',
          notes: `stage:${stageId}`,
        });
        stage.holdout_ledger = {
          holdout_id: holdoutRecord.holdout_id,
          opens_count: holdoutRecord.opens_count,
          degraded: holdoutRecord.degraded,
          seal_status: holdoutRecord.seal_status,
        };
        if (holdoutRecord.warning) {
          stageWarnings.push(`adaptive_holdout_reuse: ${holdoutRecord.warning}`);
        }
      }
      if (stageId.toUpperCase().startsWith('G2') && outcome === 'PASS') {
        if (!fs.existsSync(path.join(runDirAbs, 'stage-report.md'))) {
          stageWarnings.push('missing_stage_report: G2 passed without <run_dir>/stage-report.md');
        }
        if (!fs.existsSync(path.join(runDirAbs, 'critic-report.json'))) {
          stageWarnings.push('missing_critic_report: G2 passed without blind Critic audit (<run_dir>/critic-report.json)');
        }
        if (!holdoutId) {
          stageWarnings.push('untracked_holdout_check: if G2 evaluated a sealed/project holdout split, pass --holdout-id <id> so autoresearch/holdout-ledger.json records consumption');
        }
      }

      saveStageLedgerAtomic(ledgerPath, ledger);
      return {
        exitCode: 0,
        json: {
          ok: true,
          action: 'complete',
          ledger_path: ledgerPath,
          run_dir: ledger.run_dir,
          force_order: forceOrder,
          stage,
          ...(holdoutRecord ? { holdout_ledger: stage.holdout_ledger } : {}),
          ...(stageWarnings.length > 0 ? { warnings: stageWarnings } : {}),
        },
      };
    }, { label: 'stage-ledger' });
    if (completeRes.dieMsg) die(completeRes.dieMsg, completeRes.dieCode);
    emitJson(completeRes.json);
    if (completeRes.exitCode !== 0) process.exit(completeRes.exitCode);
    return;
  }

  if (action === 'status') {
    const fmt = String(flags.format || 'json').trim().toLowerCase();
    if (fmt !== 'json' && fmt !== 'md') {
      die(`Invalid --format: ${flags.format} (must be json or md)`);
    }
    const { exists, ledger } = loadStageLedger(ledgerPath, runDirLabel);
    const stages = ledger.stages;
    const summary = {
      total: stages.length,
      pre_registered: stages.filter((s) => s && s.status === 'PRE_REGISTERED').length,
      passed: stages.filter((s) => s && s.status === 'PASSED').length,
      killed: stages.filter((s) => s && s.status === 'KILLED').length,
    };
    if (fmt === 'md') {
      if (stages.length === 0) {
        console.log(`_No stages registered in ${ledger.run_dir}._`);
        return;
      }
      const lines = [
        `| Stage ID | Status | Axis | Min Effect | Observed | Registered | Completed | Evidence |`,
        `|---|---|---|---|---|---|---|---|`,
      ];
      for (const s of stages) {
        const minEff = s.min_practical_effect !== null && s.min_practical_effect !== undefined ? String(s.min_practical_effect) : '-';
        const obsEff = s.observed_effect !== null && s.observed_effect !== undefined ? String(s.observed_effect) : '-';
        lines.push(
          `| \`${sanitizeTsvCell(s.stage_id)}\` | ${sanitizeTsvCell(s.status)} | \`${sanitizeTsvCell(s.axis)}\` | ${sanitizeTsvCell(minEff)} | ${sanitizeTsvCell(obsEff)} | ${sanitizeTsvCell(s.registered_at || '-')} | ${sanitizeTsvCell(s.completed_at || '-')} | ${sanitizeTsvCell(s.evidence || '-')} |`
        );
      }
      console.log(lines.join('\n'));
      return;
    }
    emitJson({
      ok: true,
      exists,
      ledger_path: ledgerPath,
      schema_version: ledger.schema_version,
      run_dir: ledger.run_dir,
      summary,
      stages,
    });
    return;
  }
}

function renderTsvTailForCritic(tsvPath, maxDataRows = 30) {
  if (!fs.existsSync(tsvPath)) return '';
  const nonEmpty = fs.readFileSync(tsvPath, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
  let headerIdx = -1;
  for (let i = 0; i < nonEmpty.length; i++) {
    if (!nonEmpty[i].startsWith('#')) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx === -1) return nonEmpty.slice(-maxDataRows).join('\n');

  const headerLine = nonEmpty[headerIdx];
  const headers = headerLine.split('\t').map((h) => h.trim());
  const iterCol = headers.indexOf('iteration');
  const statusCol = headers.indexOf('status');
  const descCol = headers.indexOf('description');
  const dataLines = nonEmpty.slice(headerIdx + 1).filter((l) => !l.startsWith('#'));
  if (dataLines.length <= maxDataRows) {
    return [headerLine, ...dataLines].join('\n');
  }

  const splitIdx = dataLines.length - maxDataRows;
  const priorLines = dataLines.slice(0, splitIdx);
  const tailLines = dataLines.slice(splitIdx);
  const negCounts = {};
  const negItems = [];
  let negTotal = 0;
  for (const line of priorLines) {
    const cols = line.split('\t');
    const st = String((statusCol >= 0 ? cols[statusCol] : '') || '').toLowerCase().trim();
    if (!st || st === 'baseline' || st === 'amend' || st === 'keep' || st === 'keep (reworked)') continue;
    negTotal += 1;
    negCounts[st] = (negCounts[st] || 0) + 1;
    const iter = iterCol >= 0 ? String(cols[iterCol] || '?').trim() : '?';
    const desc = descCol >= 0 ? sanitizeTsvCell(cols[descCol] || '').slice(0, 50) : '';
    negItems.push(`r${iter}(${st})${desc ? `:${desc}` : ''}`);
  }

  let summaryLine = '[Prior negative/dead-ends: none]';
  if (negTotal > 0) {
    const countsStr = Object.entries(negCounts).map(([k, v]) => `${k}=${v}`).join(', ');
    const preview = [];
    let len = 0;
    for (let i = negItems.length - 1; i >= 0; i--) {
      const item = negItems[i];
      if (preview.length >= 6 || (preview.length > 0 && len + item.length + 2 > 260)) break;
      preview.unshift(item);
      len += item.length + 2;
    }
    const omitted = negItems.length - preview.length;
    summaryLine = `[Prior negative/dead-ends: ${negTotal} (${countsStr}) — ${preview.join('; ')}${omitted > 0 ? `; +${omitted} earlier` : ''}]`;
  }
  return [summaryLine, headerLine, ...tailLines].join('\n');
}

function parseRsiResultsTsv(tsvPath) {
  const rows = [];
  const counts = {};
  const keptRows = [];
  const amendRows = [];
  let lastMetricRow = null;
  let confirmAttempted = 0;
  let confirmFailed = 0;

  if (fs.existsSync(tsvPath)) {
    const lines = fs.readFileSync(tsvPath, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
    if (lines.length > 1) {
      const headers = lines[0].split('\t');
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].split('\t');
        const row = {};
        headers.forEach((h, idx) => {
          row[h] = cols[idx] ?? '';
        });
        rows.push(row);
        const st = row.status || 'unknown';
        const stLower = st.toLowerCase();
        counts[st] = (counts[st] || 0) + 1;
        if (stLower === 'keep') {
          keptRows.push(row);
          lastMetricRow = row;
        } else if (stLower === 'amend') {
          amendRows.push(row);
          lastMetricRow = row;
        }
        if (stLower !== 'baseline' && stLower !== 'crash' && stLower !== 'amend') {
          const cf = (row.confirm || '').toLowerCase();
          if (cf === 'pass' || cf === 'fail') {
            confirmAttempted += 1;
            if (cf === 'fail') confirmFailed += 1;
          }
        }
      }
    }
  }

  const confirmFailRate = confirmAttempted > 0
    ? Number((confirmFailed / confirmAttempted).toFixed(4))
    : null;
  const proxyDrift = confirmAttempted >= 5 && confirmFailRate >= 0.70;

  return {
    rows,
    counts,
    keptRows,
    amendRows,
    lastMetricRow,
    confirm_attempted: confirmAttempted,
    confirm_failed: confirmFailed,
    confirm_fail_rate: confirmFailRate,
    proxy_drift: proxyDrift,
  };
}

function verifyTsvLedgerConsistency(manifest, keptRows, amendRows = [], lastMetricRow = null) {
  const warnings = [];
  const baseSha = manifest.baseline?.sha || manifest.baseline_sha;
  const incSha = manifest.incumbent?.sha || baseSha;
  const allowedShas = [];
  if (baseSha) allowedShas.push(String(baseSha));

  if (baseSha && incSha && baseSha !== incSha) {
    const revRes = runGit(['rev-list', `${baseSha}..${incSha}`], manifest.repo_root);
    if (revRes.status === 0) {
      for (const line of (revRes.stdout || '').split(/\r?\n/)) {
        const sha = line.trim();
        if (sha) allowedShas.push(sha);
      }
    }
  }

  if (keptRows.length === 0 && amendRows.length === 0 && baseSha && incSha && baseSha !== incSha) {
    warnings.push(`incumbent_sha (${String(incSha).slice(0, 12)}) advanced past baseline_sha without any keep row in rsi-results.tsv`);
  }

  for (const row of keptRows) {
    const c = String(row.commit || '').trim();
    if (!c || c === '-' || c.length < 7) {
      warnings.push(`keep row iter=${row.iteration || '?'} has invalid commit '${c || '-'}'`);
      continue;
    }
    if (allowedShas.length > 0) {
      const matched = allowedShas.some((a) => a.startsWith(c) || (c.length >= 12 && c.startsWith(a.slice(0, 12))));
      if (!matched) {
        warnings.push(`keep row iter=${row.iteration || '?'} commit '${c}' is not in baseline..incumbent ancestry`);
      }
    }
  }

  for (const row of amendRows) {
    const c = String(row.commit || '').trim();
    if (!c || c === '-') continue;
    if (c.length < 7) {
      warnings.push(`amend row iter=${row.iteration || '?'} has invalid commit '${c}'`);
      continue;
    }
    if (allowedShas.length > 0) {
      const matched = allowedShas.some((a) => a.startsWith(c) || (c.length >= 12 && c.startsWith(a.slice(0, 12))));
      if (!matched) {
        warnings.push(`amend row iter=${row.iteration || '?'} commit '${c}' is not in baseline..incumbent ancestry`);
      }
    }
  }

  const latestRow = lastMetricRow || (keptRows.length > 0 ? keptRows[keptRows.length - 1] : null);
  if (latestRow && typeof manifest.incumbent?.metric === 'number' && Number.isFinite(manifest.incumbent.metric)) {
    const lastMetric = Number(latestRow.metric);
    if (!Number.isFinite(lastMetric) || Math.abs(lastMetric - manifest.incumbent.metric) > 1e-6) {
      warnings.push(`final ${latestRow.status || 'keep'} row metric (${latestRow.metric}) mismatches manifest.incumbent.metric (${manifest.incumbent.metric})`);
    }
  }

  return { ok: warnings.length === 0, warnings };
}

function cmdCriticPacket(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'critic-packet',
    allowedKeys: ['manifest', 'max-diff-chars', 'max-verifier-chars', 'max-sim-chars', 'max-arm-results-chars'],
  });
  if (flags.help) {
    printHelp('critic-packet');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  const { manifest } = loadManifest(flags.manifest);

  const maxDiffChars = Math.max(1000, Number(flags['max-diff-chars'] ?? 40000));
  const maxVerifierChars = Math.max(500, Number(flags['max-verifier-chars'] ?? 8000));
  const maxSimChars = Math.max(500, Number(flags['max-sim-chars'] ?? 12000));
  const maxArmResultsChars = Math.max(500, Number(flags['max-arm-results-chars'] ?? 8000));
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const tsvPath = path.join(runDirAbs, 'rsi-results.tsv');
  const simPath = simPathForManifest(manifest);
  const sim = fs.existsSync(simPath) ? loadSim(simPath, manifest.module) : null;
  const rawSimSummary = sim ? summarizeSimForAudit(sim, manifest.run_dir) : null;
  const simRendered = sim
    ? renderSimMarkdownForCritic(sim, manifest.run_dir, 6, maxSimChars)
    : { markdown: '', truncated: false };
  const simMemoryMd = simRendered.markdown;
  const simTruncated = simRendered.truncated;
  // Compact sim_summary when sim_memory_md already carries full structured SIM details.
  const simSummary = rawSimSummary
    ? (simMemoryMd && !simTruncated
        ? {
            problems_count: rawSimSummary.problems_count,
            total_attempts: rawSimSummary.total_attempts,
            carried_from: rawSimSummary.carried_from,
            aliases: rawSimSummary.aliases,
            current_run_kept_attempts: rawSimSummary.current_run_kept_attempts,
            zero_hit_kept_attempts: rawSimSummary.zero_hit_kept_attempts,
            claim_mismatch_kept_attempts: rawSimSummary.claim_mismatch_kept_attempts,
          }
        : rawSimSummary)
    : null;

  const baseSha = manifest.baseline?.sha || manifest.baseline_sha;
  const incSha = manifest.incumbent?.sha || baseSha;

  const headRes = runGit(['rev-parse', 'HEAD'], manifest.repo_root);
  const actualHead = headRes.status === 0 ? headRes.stdout.trim() : '';

  const tamperedFiles = verifyManifestHashes(manifest);
  const attestCheck = verifyAttestation(manifest, runDirAbs, { hmacKey: ATTEST_HMAC_KEY_RAW });
  const verifierSources = [];
  let remainingVerifierBudget = maxVerifierChars;
  const verifierEntries = [
    ...Object.entries(manifest.protected_hashes || {}).map(([relPath]) => ({
      label: relPath,
      absPath: path.resolve(manifest.repo_root, relPath),
    })),
    ...Object.entries(manifest.external_tool_hashes || {}).map(([absPosix]) => ({
      label: absPosix,
      absPath: absPosix,
    })),
  ];
  for (const { label, absPath } of verifierEntries) {
    const actualSha = sha256File(absPath);
    if (fs.existsSync(absPath) && remainingVerifierBudget > 0) {
      try {
        const raw = fs.readFileSync(absPath, 'utf8');
        const truncated = raw.length > remainingVerifierBudget;
        const content = truncated ? raw.slice(0, remainingVerifierBudget) + '\n... [VERIFIER EXCERPT TRUNCATED] ...' : raw;
        remainingVerifierBudget = Math.max(0, remainingVerifierBudget - content.length);
        verifierSources.push({ path: label, sha256: actualSha, content, truncated });
      } catch {
        // ignore unreadable
      }
    }
  }

  const parsedTsv = parseRsiResultsTsv(tsvPath);
  const tsvCheck = verifyTsvLedgerConsistency(manifest, parsedTsv.keptRows, parsedTsv.amendRows, parsedTsv.lastMetricRow);
  const tsvTail = renderTsvTailForCritic(tsvPath, 30);

  const armResultsPath = path.join(runDirAbs, 'arm-results.jsonl');
  let armResultsMeta = null;
  if (fs.existsSync(armResultsPath)) {
    try {
      const nonEmptyLines = fs.readFileSync(armResultsPath, 'utf8').split(/\r?\n/).filter((ln) => ln.trim().length > 0);
      const rawArmText = nonEmptyLines.join('\n');
      const truncated = rawArmText.length > maxArmResultsChars;
      const excerpt = truncated
        ? '... [ARM RESULTS TRUNCATED — SHOWING TAIL] ...\n' + rawArmText.slice(-maxArmResultsChars)
        : rawArmText;
      armResultsMeta = {
        arm_results_count: nonEmptyLines.length,
        arm_results_excerpt: excerpt,
        arm_results_truncated: truncated,
      };
    } catch {
      armResultsMeta = null;
    }
  }

  let holdoutLedgerStatus = null;
  if (manifest.holdout_id || manifest.holdout_cmd || (Array.isArray(manifest.holdout_patterns) && manifest.holdout_patterns.length > 0)) {
    const projectRoot = manifest.origin_repo_root || detectOriginRepoRoot(manifest.repo_root) || manifest.repo_root;
    const holdoutId = deriveHoldoutId(manifest, manifest.holdout_cmd, null);
    const { entry } = getHoldoutEntry(projectRoot, holdoutId);
    if (entry && Number(entry.opens_count || 0) >= 1) {
      holdoutLedgerStatus = {
        holdout_id: holdoutId,
        opens_count: entry.opens_count,
        degraded: Boolean(entry.degraded),
        prior_runs: (entry.history || []).map((h) => h.run_dir || h.opened_at).filter(Boolean),
      };
    }
  }

  let diffStat = '';
  let diffBody = '';
  let diffTruncated = false;
  let antiGamingWarnings = [];
  if (baseSha !== incSha) {
    diffStat = (runGit(['diff', '--stat', `${baseSha}..${incSha}`], manifest.repo_root).stdout || '').trim();
    const rawDiffBody = runGit(['diff', `${baseSha}..${incSha}`], manifest.repo_root).stdout || '';
    const changedFilesRes = runGit(['diff', '--name-only', `${baseSha}..${incSha}`], manifest.repo_root);
    const changedFilesList = changedFilesRes.status === 0
      ? (changedFilesRes.stdout || '').split(/\r?\n/).map(toPosix).filter(Boolean)
      : [];
    antiGamingWarnings = detectAntiGamingWarningsFromDiff(rawDiffBody, changedFilesList);
    diffBody = rawDiffBody;
    if (diffBody.length > maxDiffChars) {
      diffBody = diffBody.slice(0, maxDiffChars) + '\n\n... [DIFF TRUNCATED DUE TO SIZE] ...\n';
      diffTruncated = true;
    }
  }

  emitJson({
    ok: true,
    status: tamperedFiles.length > 0 ? 'verifier-tampered' : 'ok',
    manifest_summary: {
      goal: manifest.goal,
      module: manifest.module,
      tier: manifest.tier,
      scope: manifest.scope,
      metric: manifest.metric,
      direction: manifest.direction,
      min_delta: manifest.min_delta,
      confirm_min_delta: manifest.confirm_min_delta,
      guard_metric_rules: manifest.guard_metric_rules,
      baseline_sha: baseSha,
      incumbent_sha: incSha,
      actual_head: actualHead,
      head_matches_incumbent: actualHead === incSha,
      baseline_metric: manifest.baseline?.metric ?? null,
      incumbent_metric: manifest.incumbent?.metric ?? null,
      baseline_confirm_metric: manifest.baseline?.confirm_metric ?? null,
      incumbent_confirm_metric: manifest.incumbent?.confirm_metric ?? null,
      confirm_attempted: parsedTsv.confirm_attempted,
      confirm_failed: parsedTsv.confirm_failed,
      confirm_fail_rate: parsedTsv.confirm_fail_rate,
      proxy_drift: parsedTsv.proxy_drift,
      ...(Array.isArray(manifest.rubric_amendments) && manifest.rubric_amendments.length > 0
        ? { rubric_amendments: manifest.rubric_amendments }
        : {}),
    },
    verifier_integrity_ok: tamperedFiles.length === 0,
    tampered_files: tamperedFiles,
    attest_status: attestCheck.code,
    env_drift_keys: Array.isArray(attestCheck.env_drift_keys) ? attestCheck.env_drift_keys : [],
    tsv_integrity_ok: tsvCheck.ok,
    tsv_integrity_warnings: tsvCheck.warnings,
    ...(holdoutLedgerStatus ? { holdout_ledger_status: holdoutLedgerStatus } : {}),
    verifier_sources: verifierSources,
    anti_gaming_warnings: antiGamingWarnings,
    tsv_tail: tsvTail,
    ...(armResultsMeta || {}),
    diff_stat: diffStat,
    diff_body: diffBody,
    diff_truncated: diffTruncated,
    sim_summary: simSummary,
    sim_memory_md: simMemoryMd,
    sim_truncated: simTruncated,
    regret_summary: buildRegretSummaryForCritic(manifest, runDirAbs, REGRET_CRITIC_MAX_CHARS),
    guard_margin_drift: buildGuardMarginDrift(manifest, runDirAbs).compact,
    ...(() => {
      const ex = buildContrastExcerpt(readJsonFileOrNull(simPathForManifest(manifest)), manifest.run_dir, 400);
      return ex ? { contrast_excerpt: ex } : {};
    })(),
    ...(() => {
      const pe = buildProbesDigest(runDirAbs, 600);
      return pe ? { probes_excerpt: pe } : {};
    })(),
    ...(() => {
      if (manifest.objective_mode !== 'pareto') return {};
      const fp = path.join(runDirAbs, manifest.pareto_file || PARETO_FRONTIER_FILE);
      if (!fs.existsSync(fp)) return {};
      const pf = buildParetoDigest(loadParetoFrontier(fp, manifest.objectives || []), 600);
      return pf ? { pareto_frontier_excerpt: pf } : {};
    })(),
  });
}

function formatNumericDelta(baseVal, incVal) {
  if (typeof baseVal !== 'number' || typeof incVal !== 'number') return '-';
  if (!Number.isFinite(baseVal) || !Number.isFinite(incVal)) return '-';
  const diff = incVal - baseVal;
  if (Math.abs(diff) < 1e-12) return '0';
  const rounded = Number(diff.toFixed(6));
  const str = String(rounded);
  return rounded > 0 ? `+${str}` : str;
}

function formatGuardValue(val, maxLen = 140) {
  if (val === null || val === undefined) return '-';
  if (typeof val !== 'object') return String(val);
  let serialized;
  try {
    serialized = JSON.stringify(val);
  } catch {
    serialized = String(val);
  }
  if (serialized === undefined) return '-';
  const sanitized = serialized.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
  if (sanitized.length <= maxLen) return sanitized;
  return `${sanitized.slice(0, Math.max(0, maxLen - 1))}…`;
}

function generateBrief(manifest, opts = {}) {
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const tsvPath = path.join(runDirAbs, 'rsi-results.tsv');
  const outPath = opts.out ? path.resolve(opts.out) : path.join(runDirAbs, 'promotion-brief.md');

  // Re-verify protected & external evaluator SHA256 hashes
  const tampered = verifyManifestHashes(manifest);
  const verifierIntegrityOk = tampered.length === 0;
  const attestCheck = verifyAttestation(manifest, runDirAbs, { hmacKey: ATTEST_HMAC_KEY_RAW });

  // Parse TSV ledger
  const parsedTsv = parseRsiResultsTsv(tsvPath);
  const counts = parsedTsv.counts;
  const keptRows = parsedTsv.keptRows;
  const tsvCheck = verifyTsvLedgerConsistency(manifest, keptRows, parsedTsv.amendRows, parsedTsv.lastMetricRow);

  let critic = null;
  const criticPath = opts.critic
    ? path.resolve(opts.critic)
    : path.join(runDirAbs, 'critic-report.json');
  if (fs.existsSync(criticPath)) {
    try {
      const parsedCritic = JSON.parse(fs.readFileSync(criticPath, 'utf8'));
      critic = (parsedCritic && typeof parsedCritic === 'object' && !Array.isArray(parsedCritic))
        ? parsedCritic
        : { _corrupt: true, verdict: 'CORRUPT_CRITIC_REPORT', error: 'critic-report.json must be a JSON object' };
    } catch (err) {
      critic = { _corrupt: true, verdict: 'CORRUPT_CRITIC_REPORT', error: err?.message || 'corrupt critic-report.json' };
    }
  }

  const base = manifest.baseline || { sha: manifest.baseline_sha, metric: null, guard_metrics: {} };
  const inc = manifest.incumbent || base;
  const totalDelta = (base.metric !== null && inc.metric !== null)
    ? (manifest.direction === 'lower_is_better' ? base.metric - inc.metric : inc.metric - base.metric)
    : null;
  const pctChange = (totalDelta !== null && base.metric !== 0)
    ? ((totalDelta / Math.abs(base.metric)) * 100).toFixed(2) + '%'
    : 'N/A';

  const linesOut = [];
  linesOut.push(`# RSI Promotion Brief — \`${manifest.module}\``);
  linesOut.push('');
  linesOut.push(`- **Goal**: ${manifest.goal}`);
  linesOut.push(`- **Status**: \`${manifest.status || 'active'}\`${manifest.closed_at ? ` (closed at \`${manifest.closed_at}\`)` : ''}`);
  linesOut.push(`- **Autonomy Tier**: \`${manifest.tier}\``);
  if (manifest.execution_mode && manifest.execution_mode !== 'unspecified') {
    linesOut.push(`- **Execution Mode**: \`${manifest.execution_mode}\`${manifest.serial_reason ? ` (${manifest.serial_reason})` : ''}`);
  }
  linesOut.push(`- **Branch**: \`${manifest.branch}\``);
  linesOut.push(`- **Commit Range**: \`${String(base.sha).slice(0, 12)}\` → \`${String(inc.sha).slice(0, 12)}\``);
  linesOut.push(`- **Verifier SHA256 Integrity**: ${verifierIntegrityOk ? 'PASS (all locked evaluators untouched)' : `FAIL (${tampered.map((t) => t.path).join(', ')})`}`);
  linesOut.push(`- **Attestation Integrity**: ${attestCheck.ok ? attestCheck.code : `FAIL (${attestCheck.code})`}${Array.isArray(attestCheck.env_drift_keys) && attestCheck.env_drift_keys.length > 0 ? ` (env_drift: ${attestCheck.env_drift_keys.join(', ')})` : ''}`);
  if (!tsvCheck.ok) {
    linesOut.push(`- **TSV Ledger Integrity**: WARN (${tsvCheck.warnings.join('; ')})`);
  }
  linesOut.push('');
  linesOut.push('## 1. Metric & Guardrail Summary');
  linesOut.push('');
  linesOut.push('| Metric / Guard | Baseline | Incumbent | Delta |');
  linesOut.push('|---|---:|---:|---:|');
  linesOut.push(`| Primary (\`${manifest.metric}\`, ${manifest.direction}) | ${base.metric ?? 'N/A'} | ${inc.metric ?? 'N/A'} | ${totalDelta !== null ? `${totalDelta >= 0 ? '+' : ''}${totalDelta.toFixed(6)} (${pctChange})` : 'N/A'} |`);
  if (manifest.confirm_cmd) {
    linesOut.push(`| Confirm | ${base.confirm_metric ?? 'pass'} | ${inc.confirm_metric ?? 'pass'} | ${formatNumericDelta(base.confirm_metric, inc.confirm_metric)} |`);
  }
  const allGmKeys = Array.from(new Set([...Object.keys(base.guard_metrics || {}), ...Object.keys(inc.guard_metrics || {})]));
  for (const k of allGmKeys) {
    const rawBv = base.guard_metrics?.[k];
    const rawIv = inc.guard_metrics?.[k];
    const bv = formatGuardValue(rawBv);
    const iv = formatGuardValue(rawIv);
    linesOut.push(`| Guard \`${k}\` | ${bv} | ${iv} | ${formatNumericDelta(rawBv, rawIv)} |`);
  }
  if (parsedTsv.confirm_attempted > 0) {
    const passedConfirm = parsedTsv.confirm_attempted - parsedTsv.confirm_failed;
    const ratePct = (parsedTsv.confirm_fail_rate * 100).toFixed(1);
    linesOut.push('');
    linesOut.push(`- **Confirm Pass/Fail**: ${passedConfirm}/${parsedTsv.confirm_attempted} passed (fail rate: ${ratePct}%)${parsedTsv.proxy_drift ? ' — **[PROXY_DRIFT]** advisory: high Confirm rejection rate (>=70% over >=5 attempts); verify proxy-to-confirm alignment' : ''}`);
  }
  if (manifest.guard_metric_rules?.length) {
    linesOut.push('');
    linesOut.push(`- **Enforced Guard-Metric Bounds**: \`${manifest.guard_metric_rules.join(' ; ')}\``);
    const driftRes = opts.writeDriftArtifact
      ? { ok: true, compact: writeGuardMarginDrift(manifest, runDirAbs), rows: buildGuardMarginDrift(manifest, runDirAbs).rows }
      : buildGuardMarginDrift(manifest, runDirAbs);
    if (driftRes.ok && Array.isArray(driftRes.rows) && driftRes.rows.length > 0) {
      linesOut.push('');
      linesOut.push('### Guard-Metric Margin Drift');
      linesOut.push('');
      linesOut.push('| Guard Key | Bound | Base Margin | Inc Margin | Min Margin | Delta | Pts | Holdout Margin | Flag |');
      linesOut.push('|---|---|---:|---:|---:|---:|---:|---:|---|');
      for (const dr of driftRes.rows) {
        const hmStr = !dr.holdout_comparable ? 'N/A (stage-prefixed)' : (dr.hm ?? '-');
        const flags = [dr.w || '', dr.nb ? 'NB' : '', dr.me ? 'ME' : ''].filter(Boolean).join(',') || '-';
        linesOut.push(`| \`${dr.k}\` | \`${dr.op} ${dr.b}\` | ${dr.bm ?? '-'} | ${dr.im ?? '-'} | ${dr.mm ?? '-'} | ${dr.dm ?? '-'} | ${dr.pts} | ${hmStr} | ${flags} |`);
      }
    }
  }
  if (Array.isArray(manifest.rubric_amendments) && manifest.rubric_amendments.length > 0) {
    linesOut.push('');
    linesOut.push('### Dual-Rubric Reconciliation (`amend apply`)');
    linesOut.push('');
    linesOut.push('| ID | Target | Old Baseline -> New Baseline | Old Incumbent -> New Incumbent | Rubric Delta | System Delta (New Rubric) | Commit |');
    linesOut.push('|---|---|---|---|---|---|---|');
    for (const am of manifest.rubric_amendments) {
      linesOut.push(
        `| ${am.id} | \`${am.target}\` | ${am.old_baseline ?? 'N/A'} -> ${am.new_baseline ?? 'N/A'} | ` +
        `${am.old_incumbent ?? 'N/A'} -> ${am.new_incumbent ?? 'N/A'} | ${am.rubric_delta ?? '-'} | ` +
        `${am.system_delta ?? '-'} | ${am.amend_sha ? `\`${String(am.amend_sha).slice(0, 12)}\`` : '-'} |`
      );
    }
  }
  if (manifest.holdout_result) {
    const hr = manifest.holdout_result;
    linesOut.push('');
    linesOut.push('### Sealed Holdout Verification (One-Shot)');
    linesOut.push('');
    linesOut.push(`- **Executed At**: \`${hr.executed_at || '-'}\` (runtime: ${hr.runtime_sec ?? '-'}s)`);
    if (hr.skipped) {
      linesOut.push(`- **Outcome**: SKIPPED (\`${hr.reason || 'skipped'}\`)`);
    } else {
      linesOut.push(`- **Outcome**: ${hr.ok ? 'PASS' : 'FAIL'} (exit=${hr.exit_code}, guard_passed=${hr.guard_passed})`);
      if (hr.metric !== null && hr.metric !== undefined) {
        linesOut.push(`- **Holdout Metric**: \`${hr.metric}\``);
      }
      const gmEntries = Object.entries(hr.guard_metrics || {});
      if (gmEntries.length > 0) {
        linesOut.push(`- **Holdout Guard Metrics**: ${gmEntries.map(([k, v]) => `\`${k}=${formatGuardValue(v)}\``).join(', ')}`);
      }
      if (hr.baseline && !hr.baseline.skipped) {
        const hb = hr.baseline;
        const hDelta = hr.delta;
        const hDeltaStr = (typeof hDelta === 'number' && Number.isFinite(hDelta))
          ? `${hDelta >= 0 ? '+' : ''}${Number(hDelta.toFixed(6))}`
          : '-';
        linesOut.push('');
        linesOut.push('| Holdout Metric / Guard | Baseline | Incumbent | Delta |');
        linesOut.push('|---|---:|---:|---:|');
        linesOut.push(`| Holdout \`${manifest.metric}\` (${manifest.direction}) | ${hb.metric ?? 'N/A'} | ${hr.metric ?? 'N/A'} | ${hDeltaStr} |`);
        const hGmKeys = Array.from(new Set([...Object.keys(hb.guard_metrics || {}), ...Object.keys(hr.guard_metrics || {})]));
        for (const k of hGmKeys) {
          const rawBv = hb.guard_metrics?.[k];
          const rawIv = hr.guard_metrics?.[k];
          const bv = formatGuardValue(rawBv);
          const iv = formatGuardValue(rawIv);
          linesOut.push(`| Holdout Guard \`${k}\` | ${bv} | ${iv} | ${formatNumericDelta(rawBv, rawIv)} |`);
        }
        if (hr.regression) {
          linesOut.push('');
          linesOut.push(`> **Holdout Regression Warning**: Incumbent regressed relative to Baseline on the sealed holdout (\`${manifest.metric}\` delta=${hDeltaStr}). Do NOT promote without investigation.`);
        }
      } else if (hr.baseline && hr.baseline.skipped) {
        linesOut.push(`- **Baseline Holdout**: skipped (\`${hr.baseline.reason || 'unavailable'}\`)`);
      }
      if (hr.holdout_ledger && hr.holdout_ledger.degraded) {
        linesOut.push('');
        linesOut.push(`> **Adaptive Holdout Reuse Warning**: ${hr.holdout_ledger.warning}`);
      }
      if (hr.critic_missing_warning) {
        linesOut.push('');
        linesOut.push(`> **Missing Blind Critic Warning**: ${hr.critic_missing_warning}`);
      }
    }
  }
  const probeLedgerPath = path.join(runDirAbs, 'probe-ledger.tsv');
  let probeCount = 0;
  if (fs.existsSync(probeLedgerPath)) {
    const pLines = fs.readFileSync(probeLedgerPath, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#'));
    probeCount = Math.max(0, pLines.length - 1);
  }
  const steppingStonesPath = path.join(runDirAbs, 'stepping-stones.json');
  let steppingStones = [];
  if (fs.existsSync(steppingStonesPath)) {
    try {
      const parsedStones = JSON.parse(fs.readFileSync(steppingStonesPath, 'utf8'));
      if (Array.isArray(parsedStones?.stones)) steppingStones = parsedStones.stones;
    } catch {
      steppingStones = [];
    }
  }

  linesOut.push('');
  linesOut.push('## 2. Iteration Ledger');
  linesOut.push('');
  const statPairs = Object.entries(counts).map(([k, v]) => `${k}: ${v}`).join(' | ') || 'none';
  linesOut.push(`- **Counts**: ${statPairs}`);
  if (probeCount > 0) {
    linesOut.push(`- **Local Probes Recorded**: ${probeCount} (\`probe-ledger.tsv\`)`);
  }
  linesOut.push('');
  if (keptRows.length > 0) {
    linesOut.push('| Iter | Commit | Metric | Delta | Description |');
    linesOut.push('|---:|---|---:|---:|---|');
    for (const r of keptRows) {
      linesOut.push(`| ${r.iteration} | \`${r.commit}\` | ${r.metric} | ${r.delta} | ${r.description} |`);
    }
  } else {
    linesOut.push('_No improvements committed over baseline._');
  }
  const simPath = simPathForManifest(manifest);
  const simExists = fs.existsSync(simPath);
  let sim = null;
  let simCorrupt = false;
  if (simExists) {
    if (opts.allowCorruptSim) {
      const simRaw = readJsonFileOrNull(simPath);
      if (simRaw && typeof simRaw === 'object' && !Array.isArray(simRaw) && Array.isArray(simRaw.problems)) {
        sim = simRaw;
      } else {
        simCorrupt = true;
      }
    } else {
      sim = loadSim(simPath, manifest.module);
    }
  }
  const simSummary = sim ? summarizeSimForAudit(sim, manifest.run_dir) : null;

  linesOut.push('');
  linesOut.push('## 3. Self-Improvement Memory (SIM) Evolution');
  linesOut.push('');
  if (simCorrupt) {
    linesOut.push('_SIM unreadable or corrupt (skipped during closeout brief generation)._');
  } else if (!simSummary || simSummary.problems_count === 0) {
    linesOut.push('_No SIM entries recorded in this run._');
  } else {
    if (simSummary.carried_from) {
      const cf = simSummary.carried_from;
      linesOut.push(`- **Lineage**: carried from \`${cf.source_sim || cf.source_run_dir || 'prior'}\` → \`${cf.into_run_dir}\` (dataset=\`${cf.into_dataset || 'default'}\`, policy=\`${cf.into_policy || 'unspecified'}\`)`);
    } else {
      linesOut.push(`- **Lineage**: fresh run (dataset=\`${manifest.dataset || 'default'}\`, policy=\`${manifest.policy || 'unspecified'}\`)`);
    }
    linesOut.push(`- **Totals**: ${simSummary.problems_count} problems, ${simSummary.total_attempts} attempts`);
    if (simSummary.zero_hit_kept_attempts.length > 0) {
      linesOut.push('');
      linesOut.push(`> **Causal Warning**: ${simSummary.zero_hit_kept_attempts.length} kept attempt(s) in this run missed all predicted targets (${simSummary.zero_hit_kept_attempts.map((z) => `${z.problem_id}@r${z.round}`).join(', ')}). Verify against noise/Goodhart.`);
    }
    if (Array.isArray(simSummary.claim_mismatch_kept_attempts) && simSummary.claim_mismatch_kept_attempts.length > 0) {
      linesOut.push('');
      linesOut.push(`> **Claim/Diff Mismatch Warning**: ${simSummary.claim_mismatch_kept_attempts.length} kept attempt(s) had knob claims not matched in code diff (${simSummary.claim_mismatch_kept_attempts.map((c) => `${c.problem_id}@r${c.round}`).join(', ')}).`);
    }
    linesOut.push('');
    linesOut.push('| ID | Root Cause | Kept / Total | Fixed / Missed / Regr | Latest Status |');
    linesOut.push('|---|---|---:|---:|---|');
    for (const p of simSummary.problems) {
      linesOut.push(`| \`${p.id}\` | ${sanitizeTsvCell(p.name)} | ${p.kept_count} / ${p.attempts_total} | ${p.fixed_total} / ${p.missed_total} / ${p.regressed_total} | ${p.latest_status} (${p.latest_action}) |`);
    }
  }
  if (steppingStones.length > 0) {
    linesOut.push('');
    linesOut.push('## Stepping-Stone Archive');
    linesOut.push('');
    linesOut.push('| SHA | Axis | Primary | Orthogonal | Files | Summary |');
    linesOut.push('|---|---|---:|---:|---|---|');
    for (const s of steppingStones) {
      linesOut.push(`| \`${String(s.sha).slice(0, 12)}\` | \`${s.axis}\` | ${s.primary_metric} | \`${s.orthogonal_metric_name}=${s.orthogonal_metric_value}\` | ${(s.files || []).join(', ') || '-'} | ${sanitizeTsvCell(s.summary)} |`);
    }
  }
  linesOut.push('');
  linesOut.push('## 4. Independent Adversarial Critic Audit');
  linesOut.push('');
  if (!critic) {
    linesOut.push('> **Warning**: Independent Critic report was not found. Run `workflows/rsi-critic.py` before merging.');
  } else {
    linesOut.push(`- **Verdict**: \`${critic.verdict}\` (confidence: \`${critic.confidence || 'unknown'}\`)`);
    linesOut.push(`- **Summary**: ${critic.summary || ''}`);
    if (Array.isArray(critic.checks) && critic.checks.length > 0) {
      const failedEpistemic = critic.checks.filter(
        (c) =>
          (c.name === 'attribution_evidence_verified' ||
            c.name === 'structural_baseline_checked' ||
            c.name === 'multi_lever_ablation_verified') &&
          c.passed === false
      );
      if (failedEpistemic.length > 0) {
        linesOut.push('');
        linesOut.push(`> **Epistemic / Attribution Audit Warning**: Critic flagged \`${failedEpistemic.map((c) => c.name).join(', ')}\` as FAILED. Verify empirical slice data and minimal structural controls before accepting conclusions.`);
      }
      linesOut.push('');
      linesOut.push('| Anti-Goodhart Check | Passed | Evidence |');
      linesOut.push('|---|---|---|');
      for (const c of critic.checks) {
        linesOut.push(`| \`${c.name}\` | ${c.passed ? 'PASS' : 'FAIL'} | ${sanitizeTsvCell(c.evidence)} |`);
      }
    }
    if (Array.isArray(critic.findings) && critic.findings.length > 0) {
      linesOut.push('');
      linesOut.push('**Findings:**');
      for (const f of critic.findings) {
        linesOut.push(`- **[${f.severity}]** (${f.category} @ \`${f.location}\`): ${f.description}`);
      }
    }
    if (critic.recommendation) {
      linesOut.push('');
      linesOut.push(`- **Recommendation**: ${critic.recommendation}`);
    }
  }
  if (manifest.objective_mode === 'pareto') {
    const fp = path.join(runDirAbs, manifest.pareto_file || PARETO_FRONTIER_FILE);
    if (fs.existsSync(fp)) {
      const pf = buildParetoDigest(loadParetoFrontier(fp, manifest.objectives || []), 600);
      if (pf) {
        linesOut.push('');
        linesOut.push('## Pareto Frontier Summary');
        linesOut.push('');
        linesOut.push(`\`\`\`json\n${pf}\n\`\`\``);
      }
    }
  }
  linesOut.push('');
  linesOut.push('## 5. Human Sign-Off Actions (Manual Only — RSI Never Auto-Merges)');
  linesOut.push('');
  linesOut.push('```bash');
  linesOut.push(`git diff ${base.sha}..${inc.sha}`);
  linesOut.push(`# If approved, publish SIM for future CRSI runs & merge from your target branch:`);
  linesOut.push(`# node <skill_dir>/scripts/rsi-gate.mjs sim publish --manifest ${toPosix(path.join(manifest.run_dir, 'rsi-manifest.json'))}`);
  linesOut.push(`# git merge --no-ff ${inc.sha}`);
  linesOut.push('```');

  fs.writeFileSync(outPath, linesOut.join('\n') + '\n', 'utf8');
  return {
    ok: true,
    brief_path: outPath,
    verifier_integrity_ok: verifierIntegrityOk,
    tampered_files: tampered,
    critic_verdict: critic ? critic.verdict : null,
    sim_problems_count: simSummary ? simSummary.problems_count : 0,
  };
}

function cmdBrief(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'brief',
    allowedKeys: ['manifest', 'out', 'critic'],
  });
  if (flags.help) {
    printHelp('brief');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  const { manifest } = loadManifest(flags.manifest);
  const res = generateBrief(manifest, { out: flags.out, critic: flags.critic, writeDriftArtifact: false });
  emitJson({
    ok: res.ok,
    brief_path: res.brief_path,
    verifier_integrity_ok: res.verifier_integrity_ok,
    critic_verdict: res.critic_verdict,
    sim_problems_count: res.sim_problems_count,
  });
}

function copyRunLedger(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (
      entry.name === '.ar-active' ||
      entry.name === '.manifest.lock' ||
      entry.name === '.repair.lock' ||
      entry.name.includes('.tmp.') ||
      entry.name.endsWith('.next')
    ) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyRunLedger(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function runHoldoutOnce(holdoutCmd, manifest) {
  const hRun = runShellCmd(holdoutCmd, manifest.repo_root, manifest.timeout_sec);
  const hParsed = parseEvalOutput(hRun.stdout);
  const hGm = hParsed.guard_metrics || {};
  let guardPassed = hParsed.guard_passed !== null
    ? hParsed.guard_passed
    : (hParsed.passed !== null ? hParsed.passed : (hRun.status === 0 && !hRun.timedOut));

  const applicableRules = (manifest.guard_metric_rules || []).filter((rawRule) => {
    const m = String(rawRule || '').trim().match(/^([A-Za-z0-9_.:-]+)\s*(<=|>=|==|!=|<|>)\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)$/);
    if (!m) return false;
    const key = m[1];
    return !key.includes('.') && Object.prototype.hasOwnProperty.call(hGm, key);
  });
  let holdoutRulesEval = null;
  if (applicableRules.length > 0) {
    holdoutRulesEval = evaluateGuardRules(applicableRules, hGm);
    if (!holdoutRulesEval.passed) {
      guardPassed = false;
    }
  }

  return {
    exit_code: hRun.status,
    timed_out: Boolean(hRun.timedOut),
    ok: hRun.status === 0 && !hRun.timedOut && Boolean(hParsed.ok) && guardPassed !== false,
    metric: hParsed.ok ? hParsed.metric : null,
    guard_passed: guardPassed,
    guard_metrics: hGm,
    ...(holdoutRulesEval ? { holdout_guard_rules: holdoutRulesEval.details } : {}),
    runtime_sec: Number(((hRun.elapsedMs || 0) / 1000).toFixed(2)),
  };
}

function getChangedFilesForBaseline(baseSha, incSha, repoRoot) {
  const res = spawnSync('git', ['diff', '--no-renames', '--name-status', '-z', `${baseSha}..${incSha}`], {
    cwd: repoRoot,
    encoding: 'buffer',
    maxBuffer: 20 * 1024 * 1024,
    env: buildSanitizedSubprocessEnv(process.env),
  });
  if (res.status !== 0) {
    throw new Error(`git diff --name-status failed: ${(res.stderr || '').toString('utf8').trim()}`);
  }
  const tokens = [];
  const buf = res.stdout || Buffer.alloc(0);
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      tokens.push(buf.subarray(start, i).toString('utf8'));
      start = i + 1;
    }
  }
  const presentInBoth = [];
  const addedInIncumbent = [];
  const deletedInIncumbent = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const st = tokens[i];
    const p = toPosix(tokens[i + 1]);
    if (!p) continue;
    if (st === 'A') addedInIncumbent.push(p);
    else if (st === 'D') deletedInIncumbent.push(p);
    else presentInBoth.push(p);
  }
  return {
    presentInBoth,
    addedInIncumbent,
    deletedInIncumbent,
    allChanged: Array.from(new Set([...presentInBoth, ...addedInIncumbent, ...deletedInIncumbent])),
  };
}

function cmdEvalAudit(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'eval-audit',
    repeatableKeys: ['scope', 'guard-metric', 'holdout', 'pareto-metric', 'legacy-scope'],
    allowedKeys: [
      'verify', 'confirm', 'guard', 'guard-metric', 'scope', 'metric',
      'direction', 'objective', 'pareto-metric', 'smoke-cmd', 'repeats',
      'profile', 'legacy-scope', 'outcome-contract', 'run-dir',
      'dev-split', 'confirm-split', 'holdout-split', 'holdout', 'timeout',
      'repo-root', 'out',
    ],
  });
  if (flags.help) {
    printHelp('eval-audit');
    process.exit(0);
  }
  if (!flags.verify) die('--verify is required');
  if (!flags.metric) die('--metric is required');

  const profile = flags.profile !== undefined ? String(flags.profile).trim().toLowerCase() : 'strict';
  if (!['strict', 'explore'].includes(profile)) {
    die(`Invalid --profile: ${flags.profile} (must be strict or explore)`, 64);
  }

  const direction = flags.direction || 'higher_is_better';
  if (!['higher_is_better', 'lower_is_better'].includes(direction)) {
    die(`Invalid --direction: ${direction}`);
  }
  const objectiveMode = flags.objective !== undefined ? String(flags.objective).trim().toLowerCase() : 'scalar';
  if (!['scalar', 'pareto'].includes(objectiveMode)) {
    die(`Invalid --objective: ${flags.objective} (must be scalar or pareto)`, 64);
  }
  let paretoObjectives = null;
  if (objectiveMode === 'pareto') {
    try {
      const rawParetoSpecs = splitListValues(flags['pareto-metric'], ',');
      paretoObjectives = normalizeObjectiveSpecs(flags.metric, direction, rawParetoSpecs);
    } catch (err) {
      die(err.message, 64);
    }
  } else if (flags['pareto-metric'] && flags['pareto-metric'].length > 0) {
    die('--pareto-metric requires --objective pareto', 64);
  }

  let repeats = profile === 'explore' ? 1 : EVAL_AUDIT_DEFAULT_REPEATS;
  if (flags.repeats !== undefined) {
    const rawR = Number(flags.repeats);
    if (!Number.isInteger(rawR) || rawR < 1 || rawR > EVAL_AUDIT_MAX_REPEATS) {
      die(`Invalid --repeats: ${flags.repeats} (must be integer 1..${EVAL_AUDIT_MAX_REPEATS})`, 64);
    }
    repeats = rawR;
  }

  let timeoutSec = 60;
  if (flags.timeout !== undefined) {
    const rawT = Number(flags.timeout);
    if (!Number.isFinite(rawT) || rawT < 1 || rawT > 300) {
      die(`Invalid --timeout: ${flags.timeout} (must be 1..300)`, 64);
    }
    timeoutSec = Math.floor(rawT);
  }

  const baseDir = flags['repo-root'] ? path.resolve(process.cwd(), String(flags['repo-root'])) : process.cwd();
  const topRes = runGit(['rev-parse', '--show-toplevel'], baseDir);
  if (topRes.status !== 0) die('Directory is not inside a git repository');
  const repoRoot = realpathSafe(topRes.stdout.trim());

  const res = runEvalAudit(
    {
      repoRoot,
      profile,
      verifyCmd: flags.verify,
      confirmCmd: flags.confirm || null,
      guardCmd: flags.guard || null,
      guardMetricRules: splitListValues(flags['guard-metric'], ';'),
      scope: splitListValues(flags.scope, ','),
      legacyScope: splitListValues(flags['legacy-scope'], ','),
      outcomeContractPath: flags['outcome-contract'] || null,
      runDir: flags['run-dir'] || null,
      metric: flags.metric,
      direction,
      objectiveMode,
      paretoObjectives,
      smokeCmd: flags['smoke-cmd'] !== undefined ? String(flags['smoke-cmd']).trim() : null,
      repeats,
      devSplit: flags['dev-split'] || null,
      confirmSplit: flags['confirm-split'] || null,
      holdoutSplit: flags['holdout-split'] || null,
      holdoutPatterns: splitListValues(flags.holdout, ','),
      timeoutSec,
      outPath: flags.out || null,
      inProcess: false,
    },
    {
      screenCommandJs,
      extractCommandFileRefs,
      matchesAnyGlob,
      matchesHoldout,
      gitStatusPorcelain,
      isTransientCachePath,
      runShellCmd,
      parseEvalOutput,
      extractItemScoresFromDiagnostics,
    }
  );
  emitJson(res.payload);
  if (res.exitCode !== 0) process.exit(res.exitCode);
}

function cmdContract(argv) {
  const action = argv[0];
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    printHelp('contract');
    process.exit(0);
  }
  const allowedByAction = {
    init: [
      'run-dir', 'metric', 'direction', 'guard-metric', 'holdout',
      'dev-split', 'confirm-split', 'holdout-split', 'split-mode',
      'min-effect', 'timeout', 'dumb-baseline', 'input-manifest-sha',
      'allow-external-tool', 'repo-root',
    ],
    status: ['run-dir', 'repo-root'],
    amend: [
      'run-dir', 'reason', 'metric', 'direction', 'guard-metric', 'holdout',
      'dev-split', 'confirm-split', 'holdout-split', 'split-mode',
      'min-effect', 'timeout', 'dumb-baseline', 'input-manifest-sha', 'repo-root',
    ],
    'amend-tools': ['run-dir', 'allow-external-tool', 'reason', 'repo-root'],
    close: ['run-dir', 'reason', 'repo-root'],
  };
  if (!Object.prototype.hasOwnProperty.call(allowedByAction, action)) {
    die(`Unknown contract subcommand: ${action}. Expected init|status|amend|amend-tools|close`, 64);
  }
  const flags = parseCliFlags(argv.slice(1), {
    subcommand: `contract ${action}`,
    repeatableKeys: ['guard-metric', 'holdout', 'allow-external-tool'],
    allowedKeys: allowedByAction[action],
  });
  if (flags.help) {
    printHelp('contract');
    process.exit(0);
  }
  if (!flags['run-dir']) die('--run-dir is required for contract');
  const baseDir = flags['repo-root'] ? path.resolve(process.cwd(), String(flags['repo-root'])) : process.cwd();
  const topRes = runGit(['rev-parse', '--show-toplevel'], baseDir);
  if (topRes.status !== 0) die('Directory is not inside a git repository');
  const repoRoot = realpathSafe(topRes.stdout.trim());
  const rd = resolveRunDirInsideAutoresearch(repoRoot, flags['run-dir']);
  if (!rd.ok) die(rd.error, 3);
  const runDirAbs = rd.absReal;

  if (action === 'status') {
    const loaded = loadContract(contractPathForRun(runDirAbs));
    if (!loaded.exists) {
      emitJson({ ok: false, reason: 'contract_not_found', error: `No outcome-contract.json at ${rd.rel}` });
      process.exit(3);
    }
    if (loaded.corrupt) {
      emitJson({ ok: false, reason: 'contract_corrupt', error: loaded.error });
      process.exit(3);
    }
    emitJson({ ok: true, contract_path: toPosix(path.relative(repoRoot, contractPathForRun(runDirAbs))), contract: loaded.contract });
    return;
  }

  let parsedDumb = undefined;
  if (flags['dumb-baseline'] !== undefined) {
    parsedDumb = parseStageDumbBaseline(flags['dumb-baseline']);
  }
  let parsedMinEff = undefined;
  if (flags['min-effect'] !== undefined) {
    const num = Number(flags['min-effect']);
    parsedMinEff = Number.isFinite(num) ? num : String(flags['min-effect']).trim();
  }

  let res;
  if (action === 'init') {
    if (!flags.metric) die('--metric is required for contract init');
    res = initContract(repoRoot, runDirAbs, {
      metric: flags.metric,
      direction: flags.direction || 'higher_is_better',
      guardRules: splitListValues(flags['guard-metric'], ';'),
      holdoutPatterns: splitListValues(flags.holdout, ','),
      devSplit: flags['dev-split'] || null,
      confirmSplit: flags['confirm-split'] || null,
      holdoutSplit: flags['holdout-split'] || null,
      splitMode: flags['split-mode'] || undefined,
      minPracticalEffect: parsedMinEff ?? null,
      timeoutBudgetSec: flags.timeout !== undefined ? Number(flags.timeout) : 60,
      dumbBaseline: parsedDumb ?? null,
      inputManifestSha: flags['input-manifest-sha'] || null,
      allowedExternalTools: splitListValues(flags['allow-external-tool'], ','),
    }, { parseSplitItemHashes });
  } else if (action === 'amend') {
    res = amendContract(repoRoot, runDirAbs, {
      reason: flags.reason,
      metric: flags.metric,
      direction: flags.direction,
      guardRules: flags['guard-metric'].length > 0 ? splitListValues(flags['guard-metric'], ';') : undefined,
      holdoutPatterns: flags.holdout.length > 0 ? splitListValues(flags.holdout, ',') : undefined,
      devSplit: flags['dev-split'] || null,
      confirmSplit: flags['confirm-split'] || null,
      holdoutSplit: flags['holdout-split'] || null,
      splitMode: flags['split-mode'] || undefined,
      minPracticalEffect: parsedMinEff,
      timeoutBudgetSec: flags.timeout !== undefined ? Number(flags.timeout) : undefined,
      dumbBaseline: parsedDumb,
      inputManifestSha: flags['input-manifest-sha'],
    }, { parseSplitItemHashes });
  } else if (action === 'amend-tools') {
    res = amendContractTools(runDirAbs, {
      allowedExternalTools: splitListValues(flags['allow-external-tool'], ','),
      reason: flags.reason,
    });
  } else {
    res = closeContract(runDirAbs, flags.reason);
  }
  emitJson(res.payload);
  if (res.exitCode !== 0) process.exit(res.exitCode);
}

function cmdProbe(argv) {
  const action = argv[0];
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    console.log('Usage: rsi-gate.mjs probe {run|list|digest} --manifest <path> [options]');
    process.exit(0);
  }
  const allowedByAction = {
    run: ['manifest', 'name', 'cmd', 'timeout', 'axis', 'problem-id', 'note'],
    list: ['manifest'],
    digest: ['manifest', 'max-chars'],
  };
  if (!Object.prototype.hasOwnProperty.call(allowedByAction, action)) {
    die(`Unknown probe subcommand: ${action}. Expected run|list|digest`, 64);
  }
  const flags = parseCliFlags(argv.slice(1), {
    subcommand: `probe ${action}`,
    allowedKeys: allowedByAction[action],
  });
  if (!flags.manifest) die('--manifest is required');
  const { manifest } = loadManifest(flags.manifest);
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);

  if (action === 'list') {
    const idx = loadProbesIndex(runDirAbs);
    emitJson({ ok: true, probes_count: idx.probes.length, probes: idx.probes });
    return;
  }
  if (action === 'digest') {
    const maxChars = flags['max-chars'] !== undefined ? Math.min(1200, Math.max(80, Number(flags['max-chars']))) : 600;
    const digest = buildProbesDigest(runDirAbs, maxChars);
    console.log(digest || '_No isolated probes recorded._');
    return;
  }
  if (!flags.name || !flags.cmd) die('--name and --cmd are required for probe run');
  const res = runIsolatedProbe(
    manifest,
    runDirAbs,
    {
      name: flags.name,
      cmd: flags.cmd,
      timeout: flags.timeout,
      axis: flags.axis,
      problemId: flags['problem-id'],
      note: flags.note,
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
  emitJson(res.payload);
  if (res.exitCode !== 0) process.exit(res.exitCode);
}

function cmdPareto(argv) {
  const action = argv[0];
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    console.log('Usage: rsi-gate.mjs pareto {list|digest|promote} --manifest <path> [options]');
    process.exit(0);
  }
  const allowedByAction = {
    list: ['manifest'],
    digest: ['manifest', 'max-chars'],
    promote: ['manifest', 'sha', 'allow-dirty'],
  };
  if (!Object.prototype.hasOwnProperty.call(allowedByAction, action)) {
    die(`Unknown pareto subcommand: ${action}. Expected list|digest|promote`, 64);
  }
  const flags = parseCliFlags(argv.slice(1), {
    subcommand: `pareto ${action}`,
    allowedKeys: allowedByAction[action],
    booleanKeys: ['allow-dirty', 'pretty', 'help'],
  });
  if (!flags.manifest) die('--manifest is required');
  let { manifestPath, manifest } = loadManifest(flags.manifest);
  const txRec = recoverAllPendingTx(manifestPath);
  if (txRec.recovered) manifest = txRec.manifest;
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const frontierPath = path.join(runDirAbs, manifest.pareto_file || PARETO_FRONTIER_FILE);

  if (action === 'list') {
    const doc = loadParetoFrontier(frontierPath, manifest.objectives || []);
    const knee = computeParetoKnee(doc.points, doc.objectives);
    emitJson({
      ok: true,
      objective_mode: manifest.objective_mode || 'scalar',
      objectives: doc.objectives,
      points: doc.points,
      frontier_size: doc.points.length,
      knee,
    });
    return;
  }
  if (action === 'digest') {
    const maxChars = flags['max-chars'] !== undefined ? Math.min(1200, Math.max(80, Number(flags['max-chars']))) : 800;
    const doc = loadParetoFrontier(frontierPath, manifest.objectives || []);
    console.log(buildParetoDigest(doc, maxChars) || '_No pareto frontier points recorded._');
    return;
  }
  if (manifest.status === 'closed' || manifest.closed_at) {
    emitJson({ ok: false, reason: 'run_already_closed', error: 'Cannot promote pareto point on a closed RSI run.' });
    process.exit(3);
  }
  if (manifest.objective_mode !== 'pareto') {
    die('pareto promote requires a run initialized with --objective pareto', 64);
  }
  const rawSha = String(flags.sha || '').trim().toLowerCase();
  if (!rawSha) die('--sha is required for pareto promote');
  const doc = loadParetoFrontier(frontierPath, manifest.objectives || []);
  const target = doc.points.find((p) => p && typeof p.sha === 'string' && p.sha.toLowerCase().startsWith(rawSha));
  if (!target) {
    emitJson({ ok: false, reason: 'pareto_point_not_found', error: `No frontier point matching --sha ${rawSha}` });
    process.exit(3);
  }
  const existsRes = runGit(['cat-file', '-e', `${target.sha}^{commit}`], manifest.repo_root);
  if (existsRes.status !== 0) {
    emitJson({ ok: false, reason: 'pareto_commit_missing', error: `Git commit missing for ${target.sha}` });
    process.exit(3);
  }
  if (!flags['allow-dirty']) {
    const gs = gitStatusPorcelain(manifest.repo_root);
    if (gs.trackedChanged.length > 0) {
      emitJson({ ok: false, reason: 'dirty_worktree', error: 'Working tree has tracked changes; commit/stash or pass --allow-dirty.' });
      process.exit(3);
    }
  }
  // Dual-gate read-only attestation preflight BEFORE acquiring locks or git reset --hard
  const promotePreflight = assertAttestWriteReady(manifest, runDirAbs, ATTEST_HMAC_KEY_RAW);
  if (!promotePreflight.ok) {
    failOnAttestPreflight(promotePreflight);
  }

  const nowIso = new Date().toISOString();
  const releasePromoteRepairLock = acquireNamedLock(repairLockPathForRun(runDirAbs));
  let promoteFailedPayload = null;
  let promoteFailedExitCode = 1;
  let promoteFatalDie = null;
  try {
    const blockedRes = withManifestLock(runDirAbs, () => {
      const fresh = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const pendingKey = findAnyPendingTxKey(fresh);
      if (pendingKey) {
        return { fatalDie: { msg: `pending-tx-in-flight: unrecovered ${pendingKey} already present in rsi-manifest.json`, code: 2 } };
      }
      reclaimExpiredRepairTokens(fresh, runDirAbs);
      if (hasLiveEvaluatingToken(runDirAbs)) {
        return {
          blocked: true,
          code: 3,
          payload: {
            ok: false,
            status: 'repair-evaluating-active',
            reason: 'repair-evaluating-active',
            error: 'Cannot promote pareto point while a repair evaluation is live.',
          },
        };
      }
      const inLockPreflight = assertAttestWriteReady(fresh, runDirAbs, ATTEST_HMAC_KEY_RAW);
      if (!inLockPreflight.ok) {
        return {
          blocked: true,
          code: 1,
          payload: {
            ok: false,
            status: inLockPreflight.code,
            reason: inLockPreflight.code,
            error: inLockPreflight.error,
          },
        };
      }
      const headRes = runGit(['rev-parse', 'HEAD'], fresh.repo_root);
      const prevSha = headRes.status === 0 ? headRes.stdout.trim() : (fresh.incumbent?.sha || null);
      const nextIncumbent = {
        ...(fresh.incumbent || {}),
        sha: target.sha,
        metric: target.primary_metric,
        objectives: target.objectives,
        iteration: target.iteration ?? fresh.incumbent?.iteration ?? 0,
        timestamp: nowIso,
      };
      const beforeSnapshot = JSON.parse(JSON.stringify(fresh));
      const draft = JSON.parse(JSON.stringify(fresh));
      draft.incumbent = nextIncumbent;
      const promoteIter = target.iteration ?? fresh.incumbent?.iteration ?? 0;
      const ledgerIntent = buildPreparedLedgerIntent({
        freshBeforeMutate: beforeSnapshot,
        draftAfterMutate: draft,
        runDirAbs,
        stagedEntries: [],
        intentInput: {
          tsv_line: formatTsvLine([
            target.iteration ?? '-',
            nowIso,
            target.sha.slice(0, 12),
            target.primary_metric,
            '0',
            '-',
            'pass',
            '-',
            'pareto-promote',
            `promoted frontier point ${target.sha.slice(0, 12)}`,
          ]),
          iteration: promoteIter,
          status: 'pareto-promote',
          ts: nowIso,
          commit_sha: target.sha,
          parent_sha: prevSha,
          from_sha: null,
          metric: target.primary_metric,
          agent_meta: null,
        },
        hmacKey: ATTEST_HMAC_KEY_RAW,
        enableHmacOnFirstWrite: Boolean(inLockPreflight.enableHmacOnFirstWrite),
      });
      fresh.pending_promote_tx = {
        tx_id: ledgerIntent.tx_id,
        target_sha: target.sha,
        prev_sha: prevSha,
        next_incumbent: nextIncumbent,
        ledger_intent: ledgerIntent,
      };
      writeFileAtomic(manifestPath, JSON.stringify(fresh, null, 2) + '\n');

      const resetRes = runGit(['reset', '--hard', target.sha], fresh.repo_root);
      if (resetRes.status !== 0) {
        const afterHeadRes = runGit(['rev-parse', 'HEAD'], fresh.repo_root);
        const afterHead = afterHeadRes.status === 0 ? afterHeadRes.stdout.trim() : '';
        if (prevSha && afterHead === prevSha) {
          fresh.pending_promote_tx = null;
          writeFileAtomic(manifestPath, JSON.stringify(fresh, null, 2) + '\n');
          return {
            blocked: true,
            code: 1,
            payload: { ok: false, reason: 'git_reset_failed', error: (resetRes.stderr || '').trim() },
          };
        }
        return { fatalDie: { msg: `tx-tampered: git reset --hard failed with unexpected HEAD=${afterHead} (prev=${prevSha}, target=${target.sha})`, code: 1 } };
      }

      maybeInjectFault('post-promote-reset');

      fresh.incumbent = nextIncumbent;
      fresh.pending_attest_tx = ledgerIntent;
      fresh.pending_promote_tx = null;
      writeFileAtomic(manifestPath, JSON.stringify(fresh, null, 2) + '\n');
      return { blocked: false };
    });
    if (blockedRes.fatalDie) {
      promoteFatalDie = blockedRes.fatalDie;
    } else if (blockedRes.blocked) {
      promoteFailedPayload = blockedRes.payload;
      promoteFailedExitCode = blockedRes.code;
    }
  } finally {
    releasePromoteRepairLock();
  }
  if (promoteFatalDie) {
    die(promoteFatalDie.msg, promoteFatalDie.code);
  }
  if (promoteFailedPayload) {
    emitJson(promoteFailedPayload);
    process.exit(promoteFailedExitCode);
  }
  recoverPendingAttestTx(manifestPath);
  emitJson({
    ok: true,
    promoted_sha: target.sha,
    metric: target.primary_metric,
    objectives: target.objectives,
  });
}

function cmdFinalize(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'finalize',
    allowedKeys: ['manifest', 'holdout-cmd', 'holdout-id', 'skip-holdout', 'ack-degraded-holdout', 'ack-eval-audit-bypass', 'skip-baseline-holdout', 'publish-sim', 'sync-to', 'force'],
  });
  if (flags.help) {
    printHelp('finalize');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  let { manifestPath, manifest } = loadManifest(flags.manifest);
  const txRec = recoverAllPendingTx(manifestPath);
  if (txRec.recovered) manifest = txRec.manifest;
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);

  const tampered = verifyManifestHashes(manifest);
  if (tampered.length > 0 && !flags.force) {
    emitJson({
      ok: false,
      status: 'verifier-tampered',
      tampered_files: tampered,
    });
    process.exit(1);
  }

  const attestCheck = verifyAttestation(manifest, runDirAbs, { hmacKey: ATTEST_HMAC_KEY_RAW });
  const attestBlock = isHardAttestFailure(attestCheck.code) ? attestCheck.code : null;
  if (attestBlock && !flags.force) {
    emitJson({
      ok: false,
      status: attestBlock,
      reason: attestBlock,
      attest: attestCheck,
    });
    process.exit(1);
  }

  const nowIso = new Date().toISOString();
  const requestedHoldoutCmd = flags['holdout-cmd'] ? String(flags['holdout-cmd']).trim() : null;
  if (
    requestedHoldoutCmd &&
    manifest.holdout_cmd &&
    requestedHoldoutCmd !== String(manifest.holdout_cmd).trim() &&
    !flags.force
  ) {
    die('Cannot override pinned manifest.holdout_cmd in finalize without --force');
  }
  const holdoutCmd = requestedHoldoutCmd || (manifest.holdout_cmd || null);
  if (holdoutCmd && !flags['skip-holdout']) {
    const hScreen = screenCommandJs(holdoutCmd);
    if (!hScreen.ok) {
      die(`Refused unsafe --holdout-cmd command (${hScreen.reason}): ${holdoutCmd}`);
    }
  }
  const critic = readCriticReport(manifest);
  const criticCorrupt = Boolean(critic && critic._corrupt === true);
  const criticRejectCheat = Boolean(critic && String(critic?.verdict || '').toUpperCase() === 'REJECT_CHEAT');
  let criticMissingWarning = criticCorrupt ? `critic-report.json is corrupt or unreadable (${critic.error || 'parse error'}); treating fail-closed.` : null;
  let incumbentRestoreError = null;
  const evalAuditBlock = getEvalAuditBlockReason(manifest);
  const ackEvalAuditBypass = Boolean(flags['ack-eval-audit-bypass']);

  if (holdoutCmd && !flags['skip-holdout']) {
    if (attestBlock) {
      manifest.holdout_result = {
        executed_at: nowIso,
        skipped: true,
        reason: `blocked-by-${attestBlock}`,
        ok: false,
        exit_code: null,
        timed_out: false,
        metric: null,
        guard_passed: false,
        guard_metrics: {},
        baseline: null,
        delta: null,
        regression: false,
        runtime_sec: 0,
      };
    } else if (evalAuditBlock && !ackEvalAuditBypass) {
      manifest.holdout_result = {
        executed_at: nowIso,
        skipped: true,
        reason: `blocked-by-${evalAuditBlock}`,
        ok: false,
        exit_code: null,
        timed_out: false,
        metric: null,
        guard_passed: false,
        guard_metrics: {},
        baseline: null,
        delta: null,
        regression: false,
        runtime_sec: 0,
      };
    } else if ((criticRejectCheat || criticCorrupt) && !flags.force) {
      manifest.holdout_result = {
        executed_at: nowIso,
        skipped: true,
        reason: criticCorrupt ? 'blocked-by-corrupt-critic-report' : 'blocked-by-critic-reject-cheat',
        ok: false,
        exit_code: null,
        timed_out: false,
        metric: null,
        guard_passed: false,
        guard_metrics: {},
        baseline: null,
        delta: null,
        regression: false,
        runtime_sec: 0,
      };
    } else {
      const projectRoot = manifest.origin_repo_root || detectOriginRepoRoot(manifest.repo_root) || manifest.repo_root;
      const holdoutId = deriveHoldoutId(manifest, holdoutCmd, flags['holdout-id']);
      const { entry: priorHoldoutEntry } = getHoldoutEntry(projectRoot, holdoutId);
      if (
        priorHoldoutEntry &&
        Number(priorHoldoutEntry.opens_count || 0) >= 1 &&
        !flags['ack-degraded-holdout'] &&
        !flags.force
      ) {
        const priorRuns = (priorHoldoutEntry.history || [])
          .map((h) => h.run_dir || h.opened_at)
          .filter(Boolean);
        emitJson({
          ok: false,
          status: 'holdout-budget-exhausted',
          holdout_id: holdoutId,
          opens_count: Number(priorHoldoutEntry.opens_count),
          degraded: true,
          prior_runs: priorRuns,
          message: `Sealed holdout '${holdoutId}' has already been opened ${priorHoldoutEntry.opens_count} time(s) (${priorRuns.join(', ')}). Opening it again degrades statistical independence to validation-set level. Pass --ack-degraded-holdout (or --force) to explicitly acknowledge degradation, or rotate to a fresh holdout split.`,
        });
        process.exit(1);
      }

      if (!critic) {
        criticMissingWarning = 'No critic-report.json found before holdout execution; run blind Critic audit before promoting.';
      }

      const incHoldout = runHoldoutOnce(holdoutCmd, manifest);
      let baselineHoldout = null;
      const baseSha = manifest.baseline?.sha || manifest.baseline_sha;
      const incSha = manifest.incumbent?.sha || baseSha;

      if (!flags['skip-baseline-holdout'] && baseSha && incSha && incSha !== baseSha) {
        const headRes = runGit(['rev-parse', 'HEAD'], manifest.repo_root);
        const actualHead = headRes.status === 0 ? headRes.stdout.trim() : '';
        const diffInfo = getChangedFilesForBaseline(baseSha, incSha, manifest.repo_root);
        const protectedKeys = new Set(Object.keys(manifest.protected_hashes || {}));
        if (Array.isArray(manifest.rubric_amendments) && manifest.rubric_amendments.length > 0) {
          diffInfo.presentInBoth = diffInfo.presentInBoth.filter((f) => !protectedKeys.has(f));
          diffInfo.deletedInIncumbent = diffInfo.deletedInIncumbent.filter((f) => !protectedKeys.has(f));
          diffInfo.addedInIncumbent = diffInfo.addedInIncumbent.filter((f) => !protectedKeys.has(f));
          diffInfo.allChanged = diffInfo.allChanged.filter((f) => !protectedKeys.has(f));
        }
        const dirtySet = new Set(gitStatusPorcelain(manifest.repo_root).trackedChanged);
        const hasDirtyOverlap = diffInfo.allChanged.some((f) => dirtySet.has(f));

        if (actualHead !== incSha || hasDirtyOverlap) {
          baselineHoldout = {
            skipped: true,
            reason: 'dirty-scope-or-head-mismatch',
          };
        } else {
          const toCheckoutBase = [...diffInfo.presentInBoth, ...diffInfo.deletedInIncumbent];
          const toCheckoutInc = [...diffInfo.presentInBoth, ...diffInfo.addedInIncumbent];
          try {
            if (toCheckoutBase.length > 0) {
              const coBase = runGit(['checkout', baseSha, '--', ...toCheckoutBase], manifest.repo_root);
              if (coBase.status !== 0) {
                throw new Error(`baseline checkout failed: ${(coBase.stderr || '').trim()}`);
              }
            }
            for (const rel of diffInfo.addedInIncumbent) {
              fs.rmSync(path.resolve(manifest.repo_root, rel), { force: true });
            }
            baselineHoldout = runHoldoutOnce(holdoutCmd, manifest);
          } catch (err) {
            baselineHoldout = {
              skipped: true,
              reason: `baseline-checkout-error: ${err.message}`,
            };
          } finally {
            try {
              if (toCheckoutInc.length > 0) {
                const coInc = runGit(['checkout', incSha, '--', ...toCheckoutInc], manifest.repo_root);
                if (coInc.status !== 0) {
                  throw new Error(`incumbent restore failed: ${(coInc.stderr || '').trim()}`);
                }
              }
              for (const rel of diffInfo.deletedInIncumbent) {
                fs.rmSync(path.resolve(manifest.repo_root, rel), { force: true });
              }
            } catch (restoreErr) {
              incumbentRestoreError = restoreErr?.message || String(restoreErr);
            }
          }
        }
      }

      if (incumbentRestoreError) {
        incHoldout.ok = false;
      }

      let holdoutDelta = null;
      let holdoutRegression = false;
      if (
        baselineHoldout &&
        !baselineHoldout.skipped &&
        typeof baselineHoldout.metric === 'number' &&
        typeof incHoldout.metric === 'number'
      ) {
        holdoutDelta = manifest.direction === 'lower_is_better'
          ? Number((baselineHoldout.metric - incHoldout.metric).toFixed(6))
          : Number((incHoldout.metric - baselineHoldout.metric).toFixed(6));
        holdoutRegression = Boolean(holdoutDelta < 0);
      }

      const ledgerRec = recordHoldoutOpen(projectRoot, {
        holdoutId,
        runDir: manifest.run_dir,
        source: 'finalize',
        command: holdoutCmd,
        metric: incHoldout.metric,
        ok: incHoldout.ok,
      });
      if (evalAuditBlock && ackEvalAuditBypass) {
        manifest.eval_audit_bypassed = true;
        if (manifest.eval_audit_summary && typeof manifest.eval_audit_summary === 'object') {
          manifest.eval_audit_summary.promotion_eligible = false;
        }
      }

      manifest.holdout_result = {
        executed_at: nowIso,
        ...incHoldout,
        ...(incumbentRestoreError ? { incumbent_restore_failed: true, incumbent_restore_error: incumbentRestoreError } : {}),
        ...(baselineHoldout ? { baseline: baselineHoldout } : {}),
        ...(holdoutDelta !== null ? { delta: holdoutDelta, regression: holdoutRegression } : {}),
        ...(criticMissingWarning ? { critic_missing_warning: criticMissingWarning } : {}),
        holdout_ledger: {
          holdout_id: ledgerRec.holdout_id,
          opens_count: ledgerRec.opens_count,
          degraded: ledgerRec.degraded,
          ...(ledgerRec.warning ? { warning: ledgerRec.warning } : {}),
        },
      };
    }
  }

  const finalizeBlock = withRepairLock(runDirAbs, () => {
    reclaimExpiredRepairTokens(manifest, runDirAbs);
    if (hasLiveEvaluatingToken(runDirAbs) && !flags.force) {
      return { blocked: true };
    }
    for (const d of listAllRepairTokenDocs(runDirAbs)) {
      if (!TERMINAL_REPAIR_STATUSES.has(d.status)) {
        d.status = 'invalidated_finalize';
        d.attempts_left = 0;
        d.settled_at = nowIso;
        writeRepairTokenDoc(runDirAbs, d);
      }
    }
    manifest.status = 'closed';
    manifest.closed_at = nowIso;
    try {
      cleanSwarmWorktrees(manifest, { all: true });
    } catch {
      // best-effort cleanup of swarm worktrees on finalize
    }
    updateManifestAtomic(manifestPath, (fresh) => {
      fresh.status = 'closed';
      fresh.closed_at = nowIso;
      fresh.holdout_result = manifest.holdout_result;
      fresh.swarm_worktrees = manifest.swarm_worktrees || {};
      if (manifest.eval_audit_bypassed === true) {
        fresh.eval_audit_bypassed = true;
        if (fresh.eval_audit_summary && typeof fresh.eval_audit_summary === 'object') {
          fresh.eval_audit_summary.promotion_eligible = false;
        }
      }
    });
    return { blocked: false };
  });
  if (finalizeBlock.blocked) {
    emitJson({ ok: false, status: 'repair-evaluating-active', error: 'Cannot finalize while a repair evaluation is live; wait or pass --force.' });
    process.exit(3);
  }

  const activePath = path.join(runDirAbs, '.ar-active');
  fs.rmSync(activePath, { force: true });

  if (manifest.origin_repo_root) {
    unregisterWorktreeRun(manifest.origin_repo_root, runDirAbs);
  }

  const briefRes = generateBrief(manifest, { allowCorruptSim: true, writeDriftArtifact: true });

  const blockReason = getSimPublishBlockReason(manifest, critic);
  const simPublishEligible = blockReason === null;
  const holdoutFailed = Boolean(manifest.holdout_result && manifest.holdout_result.ok === false && !manifest.holdout_result.skipped);
  const holdoutRegression = manifest.holdout_result?.regression === true;
  let validatedSuppressedReason = null;
  if (attestBlock) {
    validatedSuppressedReason = attestBlock;
  } else if (evalAuditBlock || manifest.eval_audit_bypassed === true) {
    validatedSuppressedReason = manifest.eval_audit_bypassed === true ? 'eval-audit-bypassed' : evalAuditBlock;
  } else if (criticCorrupt) {
    validatedSuppressedReason = 'corrupt-critic-report';
  } else if (criticRejectCheat) {
    validatedSuppressedReason = 'critic-reject-cheat';
  } else if (holdoutFailed) {
    validatedSuppressedReason = 'holdout-failed';
  } else if (holdoutRegression) {
    validatedSuppressedReason = 'holdout-regression';
  }

  // Hoist SIM distillation & same-axis contrast pairing ABOVE publishSimForManifest
  // so autoConsolidate cannot fold away rejected same-axis losers before pairing.
  const simPath = simPathForManifest(manifest);
  const simExists = fs.existsSync(simPath);
  const rawSim = simExists ? readJsonFileOrNull(simPath) : null;
  let simReadError = null;
  const suggestedEntries = [];
  let contrastCandidates = [];

  if (simExists && (!rawSim || typeof rawSim !== 'object' || Array.isArray(rawSim) || !Array.isArray(rawSim.problems))) {
    simReadError = 'unreadable-or-corrupt-sim';
  } else if (rawSim) {
    const currentRunPosix = toPosix(manifest.run_dir);
    const problems = rawSim.problems;
    const solvedProblemIds = new Set();
    const validatedCandidates = [];

    const roundVal = (a) => (typeof a.round === 'number' && Number.isFinite(a.round) ? a.round : -Infinity);
    const tsVal = (a) => {
      if (typeof a.timestamp !== 'string' || !a.timestamp.trim()) return -Infinity;
      const ms = Date.parse(a.timestamp);
      return Number.isFinite(ms) ? ms : -Infinity;
    };
    const compareLatestAttempt = (a, b) => {
      const rDiff = roundVal(b) - roundVal(a);
      if (rDiff !== 0) return rDiff;
      return tsVal(b) - tsVal(a);
    };

    for (const p of problems) {
      if (!p || typeof p !== 'object' || !Array.isArray(p.attempts)) continue;
      for (const a of p.attempts) {
        if (!a || typeof a !== 'object') continue;
        if (toPosix(a.run_dir) !== currentRunPosix) continue;
        if (a.accepted === true) {
          if (p.id !== undefined && p.id !== null) solvedProblemIds.add(p.id);
          if (typeof a.delta === 'number' && Number.isFinite(a.delta) && a.delta > 0) {
            validatedCandidates.push({ problem: p, attempt: a });
          }
        }
      }
    }

    if (simPublishEligible === true && !holdoutRegression && validatedCandidates.length > 0) {
      validatedCandidates.sort((a, b) => {
        if (b.attempt.delta !== a.attempt.delta) return b.attempt.delta - a.attempt.delta;
        return compareLatestAttempt(a.attempt, b.attempt);
      });
      const topVal = validatedCandidates[0];
      suggestedEntries.push({
        type: 'VALIDATED',
        problem_id: topVal.problem.id ?? null,
        problem_name: topVal.problem.name || null,
        round: topVal.attempt.round ?? null,
        delta: topVal.attempt.delta,
        summary: topVal.attempt.what || topVal.problem.name || String(topVal.problem.id ?? ''),
        ...(topVal.attempt.commit ? { commit: topVal.attempt.commit } : {}),
      });
    }

    const deadEndGroups = new Map();
    for (const p of problems) {
      if (!p || typeof p !== 'object' || !Array.isArray(p.attempts)) continue;
      const pid = p.id !== undefined && p.id !== null ? p.id : null;
      if (pid === null || solvedProblemIds.has(pid)) continue;
      const failed = p.attempts.filter((a) => (
        a &&
        typeof a === 'object' &&
        toPosix(a.run_dir) === currentRunPosix &&
        DEAD_END_SIM_STATUSES.has(a.status)
      ));
      if (failed.length === 0) continue;
      failed.sort(compareLatestAttempt);
      const existing = deadEndGroups.get(pid);
      if (!existing) {
        deadEndGroups.set(pid, { problem: p, count: failed.length, latest: failed[0] });
      } else {
        existing.count += failed.length;
        if (compareLatestAttempt(failed[0], existing.latest) < 0) {
          existing.latest = failed[0];
        }
      }
    }

    const minDeadEndCount = suggestedEntries.length > 0 ? 2 : 1;
    const deadCandidates = Array.from(deadEndGroups.values())
      .filter((g) => g.count >= minDeadEndCount)
      .sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count;
        return compareLatestAttempt(a.latest, b.latest);
      });
    if (deadCandidates.length > 0) {
      const topDead = deadCandidates[0];
      suggestedEntries.push({
        type: 'DEAD_END',
        problem_id: topDead.problem.id,
        problem_name: topDead.problem.name || null,
        attempts_count: topDead.count,
        latest_status: topDead.latest.status,
        latest_round: topDead.latest.round ?? null,
        summary: topDead.latest.what || topDead.latest.reason || topDead.problem.name || String(topDead.problem.id),
      });
    }

    if (validatedSuppressedReason === null) {
      contrastCandidates = buildContrastPairs(rawSim, currentRunPosix, { maxPairs: 2 });
    }
  }

  let simPublished = null;
  if (flags['publish-sim'] && simPublishEligible) {
    simPublished = publishSimForManifest(manifest, {
      force: false,
      autoConsolidate: true,
    });
  }

  let syncedTo = null;
  const syncTarget = flags['sync-to']
    ? realpathSafe(path.resolve(flags['sync-to']))
    : (
      manifest.origin_repo_root && realpathSafe(manifest.origin_repo_root) !== realpathSafe(manifest.repo_root)
        ? realpathSafe(manifest.origin_repo_root)
        : null
    );
  if (syncTarget && syncTarget !== realpathSafe(manifest.repo_root)) {
    const destRunDir = path.join(syncTarget, manifest.run_dir);
    copyRunLedger(runDirAbs, destRunDir);
    syncedTo = destRunDir;
  }

  const holdoutDegraded = Boolean(manifest.holdout_result?.holdout_ledger?.degraded);
  const holdoutReuseWarning = holdoutDegraded
    ? manifest.holdout_result.holdout_ledger.warning
    : null;

  emitJson({
    ok: !incumbentRestoreError,
    status: manifest.status,
    closed_at: manifest.closed_at,
    active_marker_removed: !fs.existsSync(activePath),
    holdout_result: manifest.holdout_result || null,
    ...(incumbentRestoreError ? { incumbent_restore_error: incumbentRestoreError } : {}),
    ...(holdoutReuseWarning ? { holdout_reuse_warning: holdoutReuseWarning } : {}),
    ...(criticMissingWarning ? { critic_missing_warning: criticMissingWarning } : {}),
    brief_path: briefRes.brief_path,
    ...(simPublished ? { sim_published: simPublished } : {
      sim_publish_recommended: simPublishEligible,
      ...(simPublishEligible
        ? { sim_publish_cmd: `node scripts/rsi-gate.mjs sim publish --manifest ${toPosix(path.join(manifest.run_dir, 'rsi-manifest.json'))}` }
        : { sim_publish_blocked_reason: blockReason }),
    }),
    synced_to: syncedTo,
    distillation_hint: {
      human_gated: true,
      note: 'Read-only closeout suggestion (<=2 LEARNINGS.md entries including [DEAD_END]s, <=2 playbook.md entries; confirm with user unless --persist-memory; never auto-written).',
      learnings_cmd: `node scripts/learnings.mjs append autoresearch/LEARNINGS.md --type <VALIDATED|DEAD_END|DECISION|CORRECTION> --source ${toPosix(manifest.run_dir)} --summary "<text>" --resolve-origin`,
      playbook_cmd: `node scripts/learnings.mjs playbook autoresearch/playbook.md --category <PROBE|BASELINE|SEARCH|TRAP> --source ${toPosix(manifest.run_dir)} --summary "<text>" --resolve-origin`,
      suggested_entries: suggestedEntries,
      contrast_candidates: contrastCandidates,
      holdout_degraded: holdoutDegraded,
      ...(holdoutReuseWarning ? { holdout_reuse_warning: holdoutReuseWarning } : {}),
      ...(validatedSuppressedReason ? { validated_suppressed_reason: validatedSuppressedReason } : {}),
      ...(simReadError ? { sim_read_error: simReadError } : {}),
    },
  });
  if (incumbentRestoreError) {
    process.exit(1);
  }
}

// --- A1 Pure Helpers: Eval Calibration Handoff + Dual-Rubric Rescore ---
function evalAmendmentsPathForRun(runDirAbs) {
  return path.join(runDirAbs, 'eval-amendments.json');
}

function loadEvalAmendments(runDirAbs) {
  const fp = evalAmendmentsPathForRun(runDirAbs);
  if (!fs.existsSync(fp)) return { version: '1.0.0', next_id: 1, entries: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (raw && typeof raw === 'object' && Array.isArray(raw.entries)) {
      return {
        version: raw.version || '1.0.0',
        next_id: Number.isInteger(raw.next_id) && raw.next_id >= 1 ? raw.next_id : (raw.entries.length + 1),
        entries: raw.entries,
      };
    }
  } catch {
    // ignore corrupt file
  }
  return { version: '1.0.0', next_id: 1, entries: [] };
}

function saveEvalAmendments(runDirAbs, doc) {
  writeFileAtomic(evalAmendmentsPathForRun(runDirAbs), JSON.stringify(doc, null, 2) + '\n');
}

function resolveAmendedTarget(manifest, rawTarget) {
  const prot = manifest.protected_hashes || {};
  const ext = manifest.external_tool_hashes || {};
  const posixRaw = toPosix(rawTarget);
  if (Object.prototype.hasOwnProperty.call(prot, posixRaw)) {
    return { target: posixRaw, absPath: path.resolve(manifest.repo_root, posixRaw), isExternal: false, oldSha: prot[posixRaw] };
  }
  const absFromRepo = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(manifest.repo_root, rawTarget);
  const relFromRepo = toPosix(path.relative(manifest.repo_root, absFromRepo));
  if (relFromRepo && !relFromRepo.startsWith('..') && !path.isAbsolute(relFromRepo) && Object.prototype.hasOwnProperty.call(prot, relFromRepo)) {
    return { target: relFromRepo, absPath: path.resolve(manifest.repo_root, relFromRepo), isExternal: false, oldSha: prot[relFromRepo] };
  }
  const extPosix = toPosix(realpathSafe(absFromRepo));
  if (Object.prototype.hasOwnProperty.call(ext, extPosix)) {
    return { target: extPosix, absPath: extPosix, isExternal: true, oldSha: ext[extPosix] };
  }
  if (Object.prototype.hasOwnProperty.call(ext, posixRaw)) {
    return { target: posixRaw, absPath: posixRaw, isExternal: true, oldSha: ext[posixRaw] };
  }
  return null;
}

function findWorktreeDirtyFiles(wtPath, runDirRel, initialDirty, initialUntracked) {
  const st = gitStatusPorcelain(wtPath);
  const dirtyTracked = st.trackedChanged.filter((f) => {
    if (isIgnoredMetaPath(f, runDirRel, { repoRoot: wtPath })) return false;
    if (Object.prototype.hasOwnProperty.call(initialDirty, f)) {
      if (sha256File(path.resolve(wtPath, f)) === initialDirty[f]) return false;
    }
    return true;
  });
  const newUntracked = st.untracked.filter((f) => !isIgnoredMetaPath(f, runDirRel, { repoRoot: wtPath }) && !initialUntracked.has(toPosix(f)));
  return { dirtyTracked, newUntracked };
}

function runFullRubricSuite(manifest) {
  const vRun = runShellCmd(manifest.verify_cmd, manifest.repo_root, manifest.timeout_sec);
  if (vRun.status !== 0 || vRun.timedOut) {
    return { ok: false, stage: 'verify', reason: vRun.timedOut ? 'verify-timeout' : `verify-exit-${vRun.status}`, detail: vRun.stderr.slice(-800) };
  }
  const vParsed = parseEvalOutput(vRun.stdout);
  if (!vParsed.ok || vParsed.metric === null) {
    return { ok: false, stage: 'verify', reason: vParsed.error || 'missing-metric', detail: vRun.stdout.slice(-800) };
  }

  const mergedGuardMetrics = {};
  mergeStageGuardMetrics(mergedGuardMetrics, 'verify', vParsed.guard_metrics, vParsed.metric);
  const itemInfo = extractItemScoresFromDiagnostics(vParsed.diagnostics);
  if (itemInfo.present) {
    if (itemInfo.hasDuplicateId) {
      return { ok: false, stage: 'verify', reason: 'duplicate-item-id', detail: `Duplicate item IDs: ${itemInfo.duplicateIds.join(', ')}` };
    }
    mergeStageGuardMetrics(mergedGuardMetrics, 'verify', {
      pass_to_fail_count: 0,
      pass_to_fail_rate: 0,
      high_cost_flip_count: 0,
    }, null);
    mergeVerifyOnlySoftHurtMetrics(mergedGuardMetrics, SOFT_HURT_ZERO_METRICS);
  }

  let confirmMetric = null;
  let confirmStats = null;
  const confirmTimeout = manifest.confirm_timeout_sec || manifest.timeout_sec;
  if (manifest.confirm_cmd) {
    const seeds = Array.isArray(manifest.confirm_seeds) ? manifest.confirm_seeds : [];
    if (seeds.length > 0 && manifest.confirm_cmd.includes('{seed}')) {
      const seedResults = [];
      const seedGuardValues = {};
      for (const seed of seeds) {
        const cRun = runShellCmd(manifest.confirm_cmd.replaceAll('{seed}', String(seed)), manifest.repo_root, confirmTimeout);
        if (cRun.status !== 0 || cRun.timedOut) {
          return { ok: false, stage: 'confirm-multi-seed', reason: cRun.timedOut ? 'confirm-timeout' : `confirm-exit-${cRun.status}`, detail: cRun.stderr.slice(-800) };
        }
        const cParsed = parseEvalOutput(cRun.stdout);
        Object.assign(mergedGuardMetrics, cParsed.guard_metrics || {});
        for (const [gk, gv] of Object.entries(cParsed.guard_metrics || {})) {
          if (typeof gv === 'number' && Number.isFinite(gv)) {
            if (!seedGuardValues[gk]) seedGuardValues[gk] = [];
            seedGuardValues[gk].push(gv);
          }
        }
        if (cParsed.metric === null || cParsed.metric === undefined) {
          return { ok: false, stage: 'confirm-multi-seed', reason: cParsed.error || 'unparseable-confirm-output', detail: cRun.stdout.slice(-800) };
        }
        seedResults.push({ seed, metric: cParsed.metric });
      }
      const vals = seedResults.map((r) => r.metric);
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const variance = vals.reduce((acc, v) => acc + (v - mean) ** 2, 0) / vals.length;
      confirmMetric = mean;
      confirmStats = { seeds, values: vals, mean, stddev: Math.sqrt(variance) };
      for (const [gk, arr] of Object.entries(seedGuardValues)) {
        if (arr.length > 0 && !/^(verify|confirm|guard)\./.test(gk)) {
          mergedGuardMetrics[`confirm.${gk}`] = arr.reduce((a, b) => a + b, 0) / arr.length;
        }
      }
      mergedGuardMetrics['confirm.metric'] = mean;
      mergedGuardMetrics['confirm.mean'] = mean;
      mergedGuardMetrics['confirm.stddev'] = confirmStats.stddev;
    } else {
      const cRun = runShellCmd(manifest.confirm_cmd, evalRoot, confirmTimeout);
      if (cRun.status !== 0 || cRun.timedOut) {
        return { ok: false, stage: 'confirm', reason: cRun.timedOut ? 'confirm-timeout' : `confirm-exit-${cRun.status}`, detail: cRun.stderr.slice(-800) };
      }
      const cParsed = parseEvalOutput(cRun.stdout);
      if ((cParsed.metric === null || cParsed.metric === undefined) && cParsed.passed !== false && cParsed.passed !== true) {
        return { ok: false, stage: 'confirm', reason: cParsed.error || 'unparseable-confirm-output', detail: cRun.stdout.slice(-800) };
      }
      mergeStageGuardMetrics(mergedGuardMetrics, 'confirm', cParsed.guard_metrics, cParsed.metric);
      if (typeof cParsed.metric === 'number' && Number.isFinite(cParsed.metric)) {
        confirmMetric = cParsed.metric;
      }
    }
  }

  if (vParsed.guard_passed === false) {
    return { ok: false, stage: 'guard', reason: 'verify-inline-guard-false', detail: 'verify guard_passed=false' };
  }
  if (manifest.guard_cmd) {
    const gRun = runShellCmd(manifest.guard_cmd, evalRoot, manifest.timeout_sec);
    const gParsed = parseEvalOutput(gRun.stdout);
    mergeStageGuardMetrics(mergedGuardMetrics, 'guard', gParsed.guard_metrics, gParsed.metric);
    if (gRun.status !== 0 || gRun.timedOut || gParsed.guard_passed === false || gParsed.passed === false) {
      return {
        ok: false,
        stage: 'guard',
        reason: gRun.timedOut ? 'guard-timeout' : (gRun.status !== 0 ? `guard-exit-${gRun.status}` : 'guard-json-false'),
        detail: gRun.stderr.slice(-800),
      };
    }
  }
  const rulesEval = evaluateGuardRules(manifest.guard_metric_rules, mergedGuardMetrics);
  if (!rulesEval.passed) {
    return { ok: false, stage: 'guard', reason: 'guard-metric-violated', detail: rulesEval.summary };
  }

  return {
    ok: true,
    metric: vParsed.metric,
    confirm_metric: confirmMetric,
    confirm_stats: confirmStats,
    guard_metrics: mergedGuardMetrics,
    diagnostics: vParsed.diagnostics,
    itemInfo,
  };
}

function cmdAmend(argv) {
  const action = (argv[0] || '').trim().toLowerCase();
  const validActions = new Set(['request', 'status', 'apply']);
  if (action === '--help' || action === '-h' || action === 'help') {
    printHelp('amend');
    process.exit(0);
  }
  if (!action || !validActions.has(action)) {
    die(`Usage: rsi-gate.mjs amend <request|status|apply> --manifest <path> [options]`, 64);
  }
  const allowedByAction = {
    request: ['manifest', 'target', 'evidence', 'impact', 'proposed-fix'],
    status: ['manifest'],
    apply: ['manifest', 'id', 'reason'],
  };
  const flags = parseCliFlags(argv.slice(1), {
    subcommand: `amend ${action}`,
    allowedKeys: allowedByAction[action],
  });
  if (flags.help) {
    printHelp('amend');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  let { manifestPath, manifest } = loadManifest(flags.manifest);
  if (action === 'apply') {
    const txRec = recoverAllPendingTx(manifestPath);
    if (txRec.recovered) manifest = txRec.manifest;
  }
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const nowIso = new Date().toISOString();

  if (action === 'status') {
    const doc = loadEvalAmendments(runDirAbs);
    emitJson({ ok: true, status: 'ok', amendments: doc.entries });
    return;
  }

  if (action === 'request') {
    if (manifest.status === 'closed' || manifest.closed_at) {
      emitJson({ ok: false, status: 'amend-manifest-closed', error: 'RSI run is already closed.' });
      process.exit(1);
    }
    if (!flags.target) die('--target is required for amend request');
    if (!flags.evidence) die('--evidence is required for amend request');
    if (!flags.impact) die('--impact is required for amend request');

    const resolved = resolveAmendedTarget(manifest, flags.target);
    if (!resolved) {
      die(`--target is not a pinned protected_hashes or external_tool_hashes file: ${flags.target}`);
    }
    const doc = loadEvalAmendments(runDirAbs);
    const id = `A-${String(doc.next_id).padStart(3, '0')}`;
    doc.next_id += 1;
    const entry = {
      id,
      status: 'PENDING',
      target: resolved.target,
      is_external: resolved.isExternal,
      old_sha: resolved.oldSha,
      evidence: sanitizeTsvCell(flags.evidence),
      impact: sanitizeTsvCell(flags.impact),
      ...(flags['proposed-fix'] ? { proposed_fix: sanitizeTsvCell(flags['proposed-fix']) } : {}),
      requested_at: nowIso,
    };
    doc.entries.push(entry);
    saveEvalAmendments(runDirAbs, doc);
    emitJson({ ok: true, status: 'pending', entry, amendments_file: toPosix(path.relative(manifest.repo_root, evalAmendmentsPathForRun(runDirAbs))) });
    return;
  }

  // action === 'apply'
  if (manifest.status === 'closed' || manifest.closed_at) {
    emitJson({ ok: false, status: 'amend-manifest-closed', error: 'RSI run is already closed.' });
    process.exit(1);
  }
  if (!manifest.baseline || !manifest.incumbent) {
    emitJson({
      ok: false,
      status: 'amend-pre-baseline-unsupported',
      error: 'Cannot amend before baseline is recorded. Fix the verifier and re-run init.',
    });
    process.exit(1);
  }
  const reason = flags.reason !== undefined ? String(flags.reason).trim() : '';
  if (!flags.id) {
    emitJson({ ok: false, status: 'amend-invalid-id', error: '--id is required for amend apply.' });
    process.exit(1);
  }
  if (!reason) die('--reason is required for amend apply');

  const headRes = runGit(['rev-parse', 'HEAD'], manifest.repo_root);
  const actualHead = headRes.status === 0 ? headRes.stdout.trim() : '';
  if (actualHead !== manifest.incumbent.sha) {
    emitJson({
      ok: false,
      status: 'amend-head-mismatch',
      error: `HEAD (${actualHead.slice(0, 12)}) does not match manifest.incumbent.sha (${String(manifest.incumbent.sha).slice(0, 12)}).`,
    });
    process.exit(1);
  }

  const doc = loadEvalAmendments(runDirAbs);
  const entry = doc.entries.find((e) => e && e.id === String(flags.id).trim());
  if (!entry || entry.status !== 'PENDING') {
    emitJson({
      ok: false,
      status: 'amend-invalid-id',
      error: `Amendment ID '${flags.id}' not found or not PENDING.`,
    });
    process.exit(1);
  }

  const resolved = resolveAmendedTarget(manifest, entry.target);
  if (!resolved || !fs.existsSync(resolved.absPath)) {
    emitJson({ ok: false, status: 'amend-target-missing', error: `Target evaluator missing: ${entry.target}` });
    process.exit(1);
  }
  const newTargetSha = sha256File(resolved.absPath);
  if (!newTargetSha || newTargetSha === resolved.oldSha) {
    emitJson({ ok: false, status: 'amend-no-change', error: `Target evaluator hash unchanged (${entry.target}).` });
    process.exit(1);
  }

  const runDirRel = toPosix(manifest.run_dir);
  const initialDirty = manifest.initial_tracked_dirty || {};
  const initialUntracked = loadInitialUntracked(manifest);
  const mainDirty = findWorktreeDirtyFiles(manifest.repo_root, runDirRel, initialDirty, initialUntracked);
  if (mainDirty.newUntracked.length > 0) {
    emitJson({ ok: false, status: 'amend-dirty-working-tree', error: `Untracked files in working tree: ${mainDirty.newUntracked.join(', ')}` });
    process.exit(1);
  }
  const disallowedDirty = resolved.isExternal
    ? mainDirty.dirtyTracked
    : mainDirty.dirtyTracked.filter((f) => f !== resolved.target);
  if (disallowedDirty.length > 0) {
    emitJson({ ok: false, status: 'amend-dirty-working-tree', error: `Disallowed dirty tracked files: ${disallowedDirty.join(', ')}` });
    process.exit(1);
  }

  for (const [slug, rec] of Object.entries(manifest.swarm_worktrees || {})) {
    if (!rec || !rec.path || !fs.existsSync(rec.path)) continue;
    const wtDirty = findWorktreeDirtyFiles(rec.path, runDirRel, initialDirty, initialUntracked);
    if (wtDirty.dirtyTracked.length > 0 || wtDirty.newUntracked.length > 0) {
      emitJson({ ok: false, status: 'amend-dirty-worktree', worker: slug, error: `Worktree '${slug}' has uncommitted edits.` });
      process.exit(1);
    }
  }

  // Dual-gate read-only attestation preflight BEFORE .repair.lock, rescore, git add/commit, token invalidation, or worktree sync
  const amendPreflight = assertAttestWriteReady(manifest, runDirAbs, ATTEST_HMAC_KEY_RAW);
  if (!amendPreflight.ok) {
    failOnAttestPreflight(amendPreflight);
  }

  const releaseAmendRepairLock = acquireNamedLock(repairLockPathForRun(runDirAbs));
  try {
    const txRecInLock = recoverAllPendingTx(manifestPath, { repairLockHeld: true });
    if (txRecInLock.recovered) manifest = txRecInLock.manifest;
    reclaimExpiredRepairTokens(manifest, runDirAbs);
    if (hasLiveEvaluatingToken(runDirAbs)) {
      releaseAmendRepairLock();
      emitJson({ ok: false, status: 'amend-repair-evaluating', error: 'Cannot amend while a repair evaluation is live.' });
      process.exit(1);
    }
    const amendInLockPreflight = assertAttestWriteReady(manifest, runDirAbs, ATTEST_HMAC_KEY_RAW);
    if (!amendInLockPreflight.ok) {
      releaseAmendRepairLock();
      failOnAttestPreflight(amendInLockPreflight);
    }
  } catch (err) {
    releaseAmendRepairLock();
    throw err;
  }

  // Step 1: Dual-Rubric Rescore in working tree BEFORE any git/worktree/swarm/manifest/TSV mutation
  const amendPreStatus = gitStatusPorcelain(manifest.repo_root);
  let newIncEval;
  try {
    newIncEval = runFullRubricSuite(manifest);
  } catch (err) {
    releaseAmendRepairLock();
    throw err;
  }
  if (!newIncEval.ok) {
    releaseAmendRepairLock();
    emitJson({ ok: false, status: 'amend-rescore-failed', phase: 'incumbent', ...newIncEval });
    process.exit(1);
  }
  const amendSoftHurtCfg = getSoftHurtConfig(manifest);
  if (amendSoftHurtCfg.mode === 'enforce') {
    const ai = newIncEval.itemInfo;
    let amendUnpinnedReason = null;
    if (!ai || !ai.present) amendUnpinnedReason = 'missing-item-scores';
    else if (ai.hasDuplicateId) amendUnpinnedReason = 'duplicate-item-id';
    else if (ai.exceededCap) amendUnpinnedReason = 'item-cap-exceeded';
    else if (ai.items.length === 0) amendUnpinnedReason = 'empty-item-scores';
    else if (hasUnscoreableItems(ai.items)) amendUnpinnedReason = 'invalid-item-score';
    if (amendUnpinnedReason) {
      releaseAmendRepairLock();
      emitJson({
        ok: false,
        status: 'amend-soft-hurt-unpinned',
        phase: 'incumbent',
        reason: amendUnpinnedReason,
      });
      process.exit(1);
    }
  }

  let newBaseEval = newIncEval;
  const baseSha = manifest.baseline_sha;
  const prevIncSha = manifest.incumbent.sha;
  if (baseSha && prevIncSha && baseSha !== prevIncSha) {
    const protectedKeys = new Set(Object.keys(manifest.protected_hashes || {}));
    const diffInfo = getChangedFilesForBaseline(baseSha, prevIncSha, manifest.repo_root);
    const present = diffInfo.presentInBoth.filter((f) => !protectedKeys.has(f) && !matchesHoldout(f, manifest.holdout_patterns));
    const deleted = diffInfo.deletedInIncumbent.filter((f) => !protectedKeys.has(f) && !matchesHoldout(f, manifest.holdout_patterns));
    const added = diffInfo.addedInIncumbent.filter((f) => !protectedKeys.has(f) && !matchesHoldout(f, manifest.holdout_patterns));
    const toCheckoutBase = [...present, ...deleted];
    const toCheckoutInc = [...present, ...added];

    if (toCheckoutBase.length > 0 || added.length > 0) {
      let baseRescoreErr = null;
      let baseEvalOut = null;
      try {
        if (toCheckoutBase.length > 0) {
          const coBase = runGit(['checkout', baseSha, '--', ...toCheckoutBase], manifest.repo_root);
          if (coBase.status !== 0) throw new Error(`baseline checkout failed: ${(coBase.stderr || '').trim()}`);
        }
        for (const rel of added) {
          fs.rmSync(path.resolve(manifest.repo_root, rel), { force: true });
        }
        baseEvalOut = runFullRubricSuite(manifest);
      } catch (err) {
        baseRescoreErr = err.message;
      } finally {
        if (toCheckoutInc.length > 0) {
          const coInc = runGit(['checkout', prevIncSha, '--', ...toCheckoutInc], manifest.repo_root);
          if (coInc.status !== 0) {
            die(`Critical: failed restoring incumbent files after baseline rescore: ${(coInc.stderr || '').trim()}`);
          }
        }
        for (const rel of deleted) {
          fs.rmSync(path.resolve(manifest.repo_root, rel), { force: true });
        }
      }
      if (baseRescoreErr || !baseEvalOut || !baseEvalOut.ok) {
        releaseAmendRepairLock();
        emitJson({
          ok: false,
          status: 'amend-baseline-rescore-failed',
          phase: 'baseline',
          error: baseRescoreErr || baseEvalOut?.reason || 'baseline-rescore-failed',
          ...(baseEvalOut ? { detail: baseEvalOut.detail } : {}),
        });
        process.exit(1);
      }
      newBaseEval = baseEvalOut;
    }
  }

  // Step 1.5: Transactional Pre-Commit Strict eval-audit Re-Audit (before any git commit)
  let amendEvalAuditPayload = null;
  let amendEvalAuditSummary = null;
  const eaPathForAmend = evalAuditPathForRun(runDirAbs);
  if (manifest.eval_audit_summary || fs.existsSync(eaPathForAmend)) {
    const cPathAmend = contractPathForRun(runDirAbs);
    let amendContract = null;
    let amendReusedReceipt = null;
    if (fs.existsSync(cPathAmend)) {
      const cLoaded = loadContract(cPathAmend);
      if (!cLoaded.exists || cLoaded.corrupt) {
        releaseAmendRepairLock();
        emitJson({ ok: false, status: 'contract_amend_required', error: 'Outcome contract missing or corrupt during amend apply.' });
        process.exit(3);
      }
      amendContract = cLoaded.contract;
      const matchRes = checkManifestMatchesContract(manifest, amendContract);
      if (!matchRes.ok) {
        releaseAmendRepairLock();
        emitJson({ ok: false, status: 'contract_amend_required', diffs: matchRes.diffs, error: `Manifest diverges from outcome-contract.json (${matchRes.diffs.join(', ')}); amend contract first.` });
        process.exit(3);
      }
    }
    const eaCfg = manifest.eval_audit_config || {};
    const prevEaDoc = loadEvalAuditDoc(runDirAbs);
    const prevStrictRec = prevEaDoc?.by_profile?.strict || null;
    if (amendContract && amendContract.split_mode === 'splits' && prevStrictRec?.check6_receipt) {
      const rec = prevStrictRec.check6_receipt;
      const liveOk = ['PASS', 'WARN'].includes(rec.status) && rec.overlaps_zero === true
        && rec.contract_sha256 === (amendContract.contract_sha256 || computeContractSha256(amendContract));
      let splitsMatch = liveOk;
      if (splitsMatch) {
        for (const [label, rawSplit] of [['dev', eaCfg.dev_split], ['confirm', eaCfg.confirm_split]]) {
          const expected = amendContract.split_hashes?.[label]?.content_sha256;
          if (!expected) continue;
          if (!rawSplit || sha256FileChunked(path.resolve(manifest.repo_root, rawSplit)) !== expected) {
            splitsMatch = false;
            break;
          }
        }
      }
      if (splitsMatch) amendReusedReceipt = rec;
    }
    const amendAuditRes = runEvalAudit(
      {
        repoRoot: manifest.repo_root,
        profile: 'strict',
        verifyCmd: manifest.verify_cmd,
        confirmCmd: manifest.confirm_cmd || null,
        guardCmd: manifest.guard_cmd || null,
        guardMetricRules: manifest.guard_metric_rules || [],
        scope: manifest.scope || [],
        legacyScope: eaCfg.legacy_scope || [],
        outcomeContractPath: fs.existsSync(cPathAmend) ? cPathAmend : null,
        metric: manifest.metric,
        direction: manifest.direction,
        objectiveMode: manifest.objective_mode === 'pareto' ? 'pareto' : 'scalar',
        paretoObjectives: manifest.objectives || null,
        smokeCmd: manifest.smoke_cmd || null,
        repeats: eaCfg.repeats ?? EVAL_AUDIT_DEFAULT_REPEATS,
        devSplit: amendReusedReceipt ? null : (eaCfg.dev_split || null),
        confirmSplit: amendReusedReceipt ? null : (eaCfg.confirm_split || null),
        reusedCheck6Receipt: amendReusedReceipt,
        reusedReceiptLabel: `check6_reused_across_amend:${entry.id}`,
        holdoutPatterns: manifest.holdout_patterns || [],
        timeoutSec: eaCfg.timeout_sec ?? Math.min(300, Number(manifest.timeout_sec || 60)),
        preStatus: amendPreStatus,
        inProcess: true,
        persist: false,
      },
      {
        screenCommandJs,
        extractCommandFileRefs,
        matchesAnyGlob,
        matchesHoldout,
        gitStatusPorcelain,
        isTransientCachePath,
        runShellCmd,
        parseEvalOutput,
        extractItemScoresFromDiagnostics,
      }
    );
    if (amendAuditRes.exitCode !== 0) {
      releaseAmendRepairLock();
      emitJson({
        ok: false,
        status: 'amend-eval-audit-failed',
        eval_audit: amendAuditRes.payload,
      });
      process.exit(3);
    }
    amendEvalAuditPayload = amendAuditRes.payload;
    amendEvalAuditSummary = amendAuditRes.payload.summary;
  }

  // Step 2: Atomic Commit, Token Invalidation, Worktree Sync (continueOnError)
  let amendSha = null;
  let worktreeSyncErrors = [];
  const prevEpoch = Number(manifest.rubric_epoch ?? 1);
  try {
    if (!resolved.isExternal) {
      const addRes = runGit(['add', '--', resolved.target], manifest.repo_root);
      if (addRes.status !== 0) {
        die(`git add failed for ${resolved.target}: ${(addRes.stderr || '').trim()}`);
      }
      const commitMsg = `amend(${manifest.module}): ${entry.id} ${sanitizeTsvCell(reason).slice(0, 100)}`;
      const cmRes = runGit(['commit', '-m', commitMsg], manifest.repo_root);
      if (cmRes.status !== 0) {
        die(`git commit failed for amend ${entry.id}: ${(cmRes.stderr || cmRes.stdout || '').trim()}`);
      }
      amendSha = runGit(['rev-parse', 'HEAD'], manifest.repo_root).stdout.trim();
      manifest.protected_hashes[resolved.target] = newTargetSha;
      manifest.incumbent.sha = amendSha;
    } else {
      manifest.external_tool_hashes[resolved.target] = newTargetSha;
    }

    for (const tokDoc of listAllRepairTokenDocs(runDirAbs)) {
      if ((tokDoc.status === 'pending' || tokDoc.status === 'checked_out') && Number(tokDoc.rubric_epoch ?? 1) <= prevEpoch) {
        tokDoc.status = 'invalidated_amend';
        tokDoc.attempts_left = 0;
        tokDoc.settled_at = nowIso;
        writeRepairTokenDoc(runDirAbs, tokDoc);
      }
    }

    if (!resolved.isExternal && manifest.swarm_worktrees && Object.keys(manifest.swarm_worktrees).length > 0) {
      const swRes = syncWorktreesToSha(manifest, amendSha, { all: true, continueOnError: true });
      worktreeSyncErrors = swRes.errors || [];
    }
  } catch (err) {
    releaseAmendRepairLock();
    throw err;
  }

  const oldBaselineMetric = manifest.baseline.metric;
  const newBaselineMetric = newBaseEval.metric;
  const oldIncumbentMetric = manifest.incumbent.metric;
  const newIncumbentMetric = newIncEval.metric;
  const dirFactor = manifest.direction === 'lower_is_better' ? -1 : 1;
  const rubricDelta = (typeof oldIncumbentMetric === 'number' && typeof newIncumbentMetric === 'number')
    ? Number(((newIncumbentMetric - oldIncumbentMetric) * dirFactor).toFixed(6))
    : null;
  const systemDelta = (typeof newBaselineMetric === 'number' && typeof newIncumbentMetric === 'number')
    ? Number(((newIncumbentMetric - newBaselineMetric) * dirFactor).toFixed(6))
    : null;

  const nextRubricEpoch = prevEpoch + 1;
  const shouldPinNew = shouldPinIncumbentItems(manifest, newIncEval.itemInfo);
  const newNormScale0 = shouldPinNew && amendSoftHurtCfg.scale === null
    ? computeNormScale0(newIncEval.itemInfo.items)
    : null;
  const newItemsSource = shouldPinNew ? newIncEval.itemInfo.source : null;
  const nextBaseline = {
    sha: manifest.baseline_sha,
    metric: newBaselineMetric,
    confirm_metric: newBaseEval.confirm_metric,
    confirm_stats: newBaseEval.confirm_stats,
    guard_metrics: newBaseEval.guard_metrics,
    has_diag: Boolean(newBaseEval.diagnostics),
    rescore_at: nowIso,
  };
  const nextIncumbent = {
    ...manifest.incumbent,
    sha: manifest.incumbent.sha,
    metric: newIncumbentMetric,
    confirm_metric: newIncEval.confirm_metric,
    confirm_stats: newIncEval.confirm_stats,
    guard_metrics: newIncEval.guard_metrics,
    has_diag: Boolean(newIncEval.diagnostics),
    amended_at: nowIso,
  };

  const amendmentRecord = {
    id: entry.id,
    target: resolved.target,
    is_external: resolved.isExternal,
    old_sha: resolved.oldSha,
    new_sha: newTargetSha,
    amend_sha: amendSha,
    epoch_incumbent_sha: manifest.incumbent?.sha || manifest.baseline_sha || null,
    old_baseline: oldBaselineMetric,
    new_baseline: newBaselineMetric,
    old_incumbent: oldIncumbentMetric,
    new_incumbent: newIncumbentMetric,
    rubric_delta: rubricDelta,
    system_delta: systemDelta,
    rubric_epoch: nextRubricEpoch,
    reason: sanitizeTsvCell(reason),
    applied_at: nowIso,
  };

  const nextStreaksDoc = shouldPinNew
    ? updateRegretStreaks(
        null,
        newIncEval.itemInfo.items,
        null,
        {
          ...manifest,
          rubric_epoch: nextRubricEpoch,
          incumbent_items_source: newItemsSource,
          soft_hurt: { ...amendSoftHurtCfg, norm_scale_0: newNormScale0 },
        },
        0,
        true
      )
    : { version: '1.0.0', rubric_epoch: nextRubricEpoch, last_keep_iter: 0, items: {} };

  const amendTxEntries = [
    {
      shaKey: 'incumbent_items_sha',
      file: 'incumbent_items.json',
      content: shouldPinNew ? JSON.stringify(newIncEval.itemInfo.items) + '\n' : null,
    },
    { shaKey: 'prev_incumbent_items_sha', file: 'prev_incumbent_items.json', content: null },
    { shaKey: 'last_rejected_items_sha', file: 'last_rejected_items.json', content: null },
    {
      shaKey: 'regret_streaks_sha',
      file: 'regret-streaks.json',
      content: JSON.stringify(nextStreaksDoc) + '\n',
    },
  ];

  if (amendEvalAuditPayload) {
    const existingEa = loadEvalAuditDoc(runDirAbs) || {
      schema_version: '1.0',
      by_profile: { strict: null, explore: null },
      latest: null,
      history: [],
    };
    const nextRecord = {
      profile: amendEvalAuditPayload.profile,
      verdict: amendEvalAuditPayload.verdict,
      ready_for_rsi: amendEvalAuditPayload.ready_for_rsi,
      promotion_eligible: amendEvalAuditPayload.promotion_eligible,
      promotion_blockers: amendEvalAuditPayload.promotion_blockers,
      inline_evaluator: amendEvalAuditPayload.inline_evaluator,
      architecture_coupled: amendEvalAuditPayload.architecture_coupled,
      contract_sha256: amendEvalAuditPayload.contract_sha256,
      command_hashes: amendEvalAuditPayload.command_hashes,
      evaluator_script_hashes: amendEvalAuditPayload.evaluator_script_hashes,
      check6_receipt: amendEvalAuditPayload.check6_receipt,
      audited_at: amendEvalAuditPayload.audited_at,
      rubric_epoch: nextRubricEpoch,
      summary: amendEvalAuditPayload.summary,
      checks: amendEvalAuditPayload.checks,
      findings: amendEvalAuditPayload.findings,
    };
    const eaHistory = Array.isArray(existingEa.history) ? [...existingEa.history] : [];
    if (existingEa.latest) {
      eaHistory.push({
        profile: existingEa.latest.profile,
        verdict: existingEa.latest.verdict,
        promotion_eligible: existingEa.latest.promotion_eligible,
        contract_sha256: existingEa.latest.contract_sha256,
        rubric_epoch: existingEa.latest.rubric_epoch ?? prevEpoch,
        audited_at: existingEa.latest.audited_at,
      });
    }
    const nextEaDoc = {
      schema_version: '1.0',
      by_profile: {
        strict: nextRecord,
        explore: existingEa.by_profile?.explore || null,
      },
      latest: nextRecord,
      history: eaHistory.slice(-30),
    };
    amendTxEntries.push({
      shaKey: 'eval_audit_sha',
      file: EVAL_AUDIT_FILE,
      content: JSON.stringify(nextEaDoc, null, 2) + '\n',
    });
  }

  const iterNum = nextIncumbent.iteration ?? 0;
  const amendLedgerIntent = {
    tsv_line: formatTsvLine([
      iterNum,
      nowIso,
      amendSha ? amendSha.slice(0, 12) : '-',
      newIncumbentMetric,
      rubricDelta !== null ? rubricDelta.toFixed(6) : '0',
      '-',
      '-',
      '-',
      'amend',
      `[${entry.id}] ${reason}`,
    ]),
    iteration: iterNum,
    status: 'amend',
    ts: nowIso,
    commit_sha: amendSha || manifest.incumbent?.sha || null,
    from_sha: null,
    metric: newIncumbentMetric,
    agent_meta: null,
  };

  manifest = commitStateAndLedgerTx(
    manifestPath,
    runDirAbs,
    amendTxEntries,
    (fresh) => {
      fresh.protected_hashes = manifest.protected_hashes || fresh.protected_hashes;
      fresh.external_tool_hashes = manifest.external_tool_hashes || fresh.external_tool_hashes;
      if (amendEvalAuditSummary) fresh.eval_audit_summary = amendEvalAuditSummary;
      if (manifest.swarm_worktrees) fresh.swarm_worktrees = manifest.swarm_worktrees;
      fresh.baseline = nextBaseline;
      fresh.incumbent = nextIncumbent;
      fresh.rubric_epoch = nextRubricEpoch;
      fresh.incumbent_items_source = newItemsSource;
      fresh.last_rejected_base_sha = null;
      if (!fresh.soft_hurt || typeof fresh.soft_hurt !== 'object') {
        fresh.soft_hurt = { ...amendSoftHurtCfg };
      }
      fresh.soft_hurt.norm_scale_0 = fresh.soft_hurt.scale === null ? newNormScale0 : null;
      fresh.rubric_amendments = Array.isArray(fresh.rubric_amendments) ? fresh.rubric_amendments : [];
      fresh.rubric_amendments.push(amendmentRecord);
    },
    { ledgerIntent: amendLedgerIntent }
  );

  if (newIncEval.diagnostics) {
    writeFileAtomic(path.join(runDirAbs, 'last_diagnostics.json'), JSON.stringify(newIncEval.diagnostics, null, 2) + '\n');
  }
  const resetDigest = buildRegretDigest({
    incItems: shouldPinNew ? newIncEval.itemInfo.items : [],
    compareItems: null,
    compareMode: 'baseline',
    streaksDoc: nextStreaksDoc,
    manifest,
    iteration: manifest.incumbent.iteration ?? 0,
    lastRejectedSource: 'none',
    note: 'reset-after-amend',
  });
  writeRegretDigest(runDirAbs, resetDigest);
  appendGuardMarginRow(runDirAbs, manifest, {
    source: 'amend_base',
    iteration: 0,
    sha: manifest.baseline?.sha || manifest.baseline_sha,
    metricsMap: newBaseEval.guard_metrics || {},
  });
  appendGuardMarginRow(runDirAbs, manifest, {
    source: 'amend_reset',
    iteration: manifest.incumbent.iteration ?? 0,
    sha: manifest.incumbent.sha,
    metricsMap: newIncEval.guard_metrics || {},
  });
  writeGuardMarginDrift(manifest, runDirAbs, {
    incSha: manifest.incumbent.sha,
    baseGuardMetrics: newBaseEval.guard_metrics || {},
    incGuardMetrics: newIncEval.guard_metrics || {},
  });

  entry.status = 'APPLIED';
  entry.new_sha = newTargetSha;
  entry.amend_sha = amendSha;
  entry.applied_reason = sanitizeTsvCell(reason);
  entry.applied_at = nowIso;
  saveEvalAmendments(runDirAbs, doc);

  // Step 4: Swarm sync (still holding .repair.lock; swarm-ctl acquires .swarm.lock only via --skip-repair-cleanup)
  const swarmStatePath = path.join(runDirAbs, 'swarm-state.json');
  let swarmSyncFailed = null;
  if (fs.existsSync(swarmStatePath)) {
    const swarmCtlPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'swarm-ctl.mjs');
    const syncRes = spawnSync(
      process.execPath,
      [
        swarmCtlPath,
        'sync-incumbent',
        '--state', swarmStatePath,
        '--incumbent-sha', manifest.incumbent.sha,
        '--incumbent-metric', String(newIncumbentMetric),
        '--reason', `${entry.id}: ${reason}`,
        '--invalidate-repairs',
        '--skip-repair-cleanup',
      ],
      { cwd: manifest.repo_root, encoding: 'utf8', env: buildSanitizedSubprocessEnv(process.env) }
    );
    if (syncRes.status !== 0) {
      swarmSyncFailed = (syncRes.stderr || syncRes.stdout || '').trim();
    }
  }
  releaseAmendRepairLock();

  if (swarmSyncFailed) {
    emitJson({
      ok: false,
      status: 'amend-swarm-sync-failed',
      amend_committed: true,
      amend_sha: amendSha,
      error: swarmSyncFailed,
      ...(worktreeSyncErrors.length > 0 ? { worktree_sync_errors: worktreeSyncErrors } : {}),
    });
    process.exit(1);
  }

  emitJson({
    ok: true,
    status: 'amend',
    amendment: amendmentRecord,
    manifest_incumbent_sha: manifest.incumbent.sha,
    ...(worktreeSyncErrors.length > 0 ? { worktree_sync_errors: worktreeSyncErrors } : {}),
  });
}

function cmdVerifyAttest(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'verify-attest',
    allowedKeys: ['manifest', 'strict', 'json'],
  });
  if (flags.help) {
    printHelp('verify-attest');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  const { manifest } = loadManifest(flags.manifest);
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const res = verifyAttestation(manifest, runDirAbs, {
    hmacKey: ATTEST_HMAC_KEY_RAW,
    strict: Boolean(flags.strict),
  });
  emitJson(res);
  if (res.exitCode !== 0) process.exit(res.exitCode);
}

function cmdViewer(argv) {
  const flags = parseCliFlags(argv, {
    subcommand: 'viewer',
    allowedKeys: ['manifest', 'out', 'max-diff-chars'],
  });
  if (flags.help) {
    printHelp('viewer');
    process.exit(0);
  }
  if (!flags.manifest) die('--manifest is required');
  const { manifest } = loadManifest(flags.manifest);
  const runDirAbs = path.resolve(manifest.repo_root, manifest.run_dir);
  const res = generateLineageViewer({
    manifest,
    runDirAbs,
    outPath: flags.out !== undefined ? flags.out : null,
    maxDiffChars: flags['max-diff-chars'] !== undefined ? flags['max-diff-chars'] : VIEWER_DEFAULT_MAX_DIFF_CHARS,
    hmacKey: ATTEST_HMAC_KEY_RAW,
    matchesHoldout,
  });
  emitJson(res);
  if (!res.ok) process.exit(res.exitCode || 1);
}

const subcmd = process.argv[2];
const rest = process.argv.slice(3);
switch (subcmd) {
  case '--help':
  case '-h':
  case 'help':
    printHelp(rest[0]);
    process.exit(0);
    break;
  case 'eval-audit':
    cmdEvalAudit(rest);
    break;
  case 'contract':
    cmdContract(rest);
    break;
  case 'init':
    cmdInit(rest);
    break;
  case 'check-scope':
    cmdCheckScope(rest);
    break;
  case 'rollback':
    cmdRollback(rest);
    break;
  case 'evaluate':
    cmdEvaluate(rest);
    break;
  case 'fork-prep':
    cmdForkPrep(rest);
    break;
  case 'worktree-prep':
    cmdWorktreePrep(rest);
    break;
  case 'worktree-sync':
    cmdWorktreeSync(rest);
    break;
  case 'worktree-clean':
    cmdWorktreeClean(rest);
    break;
  case 'sim':
    cmdSim(rest);
    break;
  case 'regret':
    cmdRegret(rest);
    break;
  case 'repair-checkout':
    cmdRepairCheckout(rest);
    break;
  case 'repair-abandon':
    cmdRepairAbandon(rest);
    break;
  case 'stepping-stone':
    cmdSteppingStone(rest);
    break;
  case 'probe':
    cmdProbe(rest);
    break;
  case 'pareto':
    cmdPareto(rest);
    break;
  case 'stage':
    cmdStage(rest);
    break;
  case 'holdout':
    cmdHoldout(rest);
    break;
  case 'critic-packet':
    cmdCriticPacket(rest);
    break;
  case 'verify-attest':
    cmdVerifyAttest(rest);
    break;
  case 'brief':
    cmdBrief(rest);
    break;
  case 'viewer':
    cmdViewer(rest);
    break;
  case 'amend':
    cmdAmend(rest);
    break;
  case 'finalize':
    cmdFinalize(rest);
    break;
  default:
    die('Usage: rsi-gate.mjs {eval-audit|contract|init|check-scope|rollback|evaluate|fork-prep|worktree-prep|worktree-sync|worktree-clean|sim|regret|repair-checkout|repair-abandon|stepping-stone|probe|pareto|stage|holdout|critic-packet|verify-attest|brief|viewer|amend|finalize} [options]', 64);
}
