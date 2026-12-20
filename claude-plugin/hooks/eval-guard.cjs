'use strict';

// Claude Code PreToolUse hook (Read|Glob|Grep|Write|Edit):
// Enforces RSI manifest scope, pinned-verifier integrity, holdout isolation,
// and control-plane immutability (including across linked git worktrees).
// Always fails open on unexpected errors.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  isEnabled,
  safeParseStdin,
  realpathSafe,
  resolveGitWorktreeContext,
  findActiveRun,
  shellSegments,
  shellSegmentsWithEnv,
  askPermission,
  denyPermission,
  log,
  failOpen
} = require('./lib/ar-hook-utils.cjs');
const { createBashEvaluator } = require('./lib/eval-guard-bash.cjs');

const HOOK_NAME = 'eval-guard';
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep']);
const WRITE_TOOLS = new Set(['Write', 'Edit']);
const CONTROL_PLANE_FILES = new Set([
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
  'pareto-frontier.json'
]);
const DEFAULT_PROTECTED_RE = /(^|[\/_-])(holdout|heldout|ground[-_]?truth|golden|eval[-_]?set|test[-_]?labels)([\/._-]|$)/i;
const SIBLING_RUN_DIR_RE =
  /^autoresearch\/(?:discover|rsi|research|reason|plan|debug|fix|security|ship|scenario|predict|learn|probe|improve|evals|regression|orchestrator|classic|autoresearch|staged|swarm)-[a-zA-Z0-9._-]+(?:\/|$)/;
const SIBLING_CLI_CONTROL_FILES = new Set([
  'rsi-manifest.json',
  'rsi-results.tsv',
  'sim-memory.json',
  'initial-untracked.json',
  'swarm-state.json',
  'swarm-board.jsonl',
  'stage-ledger.json',
  'holdout-ledger.json',
  'incumbent_items.json',
  'prev_incumbent_items.json',
  'last_rejected_items.json',
  'regret-digest.json',
  'regret-streaks.json',
  'eval-amendments.json',
  'guard-margins.jsonl',
  'guard-margin-drift.json',
  'pareto-frontier.json'
]);

function isProbeResultRel(rel) {
  return /^probes\/(?:index\.json|[^/]+\.result\.json)$/i.test(toPosix(rel));
}

function toPosix(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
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
    re += '\\.^$+{}()|[]'.includes(ch) ? '\\' + ch : ch;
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
    if (p.endsWith('/**')) {
      const prefix = p.slice(0, -3);
      if (norm === prefix || norm.startsWith(prefix + '/')) return true;
    }
    if (p.includes('*') || p.includes('?')) {
      if (globToRegExp(p).test(norm)) return true;
    } else if (norm === p || lower.includes(p.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function isProtectedEvalPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const normalized = filePath.replace(/\\/g, '/');
  if (DEFAULT_PROTECTED_RE.test(normalized)) return true;

  const extra = process.env.AR_PROTECTED_PATTERNS;
  if (extra && extra.trim()) {
    const lower = normalized.toLowerCase();
    for (const raw of extra.split(',')) {
      const pattern = raw.trim();
      if (!pattern) continue;
      if (lower.includes(pattern.toLowerCase())) return true;
    }
  }
  return false;
}

function isInsideDir(absTarget, absRoot) {
  const rel = toPosix(path.relative(absRoot, absTarget));
  return Boolean(rel && rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel));
}

function readOpenManifest(activeDir) {
  const manifestPath = path.join(activeDir, 'rsi-manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }
  if (!manifest || manifest.status === 'closed' || manifest.closed_at) {
    return null;
  }
  return manifest;
}

function normalizeRunDirRel(manifest, manifestRepoRoot) {
  const raw = manifest && manifest.run_dir ? String(manifest.run_dir) : '';
  if (!raw) return '';
  if (!path.isAbsolute(raw)) return toPosix(raw);
  const rel = toPosix(path.relative(manifestRepoRoot, realpathSafe(raw)));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : toPosix(raw);
}

function isRepairDirRel(rel) {
  const norm = toPosix(rel);
  return norm === 'repairs' || norm.startsWith('repairs/');
}

function isRepairPatchRel(rel) {
  const norm = toPosix(rel);
  return /^repairs\/.*\.patch$/i.test(norm);
}

function checkRsiManifestGuard(activeDir, cwd, modeOrToolName, targetPath) {
  const manifest = readOpenManifest(activeDir);
  if (!manifest) return null;

  const isRead = modeOrToolName === 'read' || READ_TOOLS.has(modeOrToolName);
  const isWrite = modeOrToolName === 'write' || WRITE_TOOLS.has(modeOrToolName);
  if (!isRead && !isWrite) return null;

  const manifestRepoRoot = realpathSafe(manifest.repo_root || cwd);
  const originRepoRoot = manifest.origin_repo_root ? realpathSafe(manifest.origin_repo_root) : null;
  const absActiveDir = realpathSafe(activeDir);
  const wtCtx = resolveGitWorktreeContext(cwd);
  const absTarget = path.isAbsolute(targetPath)
    ? realpathSafe(targetPath)
    : realpathSafe(path.resolve(cwd, targetPath));

  // Protect control-plane files and repairs/ under the active run directory even if effectiveRoot differs.
  if (isInsideDir(absTarget, absActiveDir)) {
    const base = path.basename(absTarget);
    const relInActive = toPosix(path.relative(absActiveDir, absTarget));
    if (isWrite && (CONTROL_PLANE_FILES.has(base) || isRepairDirRel(relInActive) || isProbeResultRel(relInActive))) {
      return {
        decision: 'deny',
        category: 'control-plane-guard',
        reason: `Autoresearch RSI control-plane guard: '${relInActive || base}' is managed exclusively by rsi-gate.mjs / swarm-ctl.mjs and cannot be hand-edited.`
      };
    }
    if (isRead && isRepairPatchRel(relInActive)) {
      return {
        decision: 'deny',
        category: 'repair-patch-read-guard',
        reason: `Autoresearch RSI repair-patch-read-guard: reading repair patch '${relInActive}' directly is forbidden during an active RSI run; use 'rsi-gate.mjs repair-checkout'.`
      };
    }
  }

  const inferredOriginRoot =
    originRepoRoot ||
    (wtCtx && wtCtx.isLinkedWorktree && wtCtx.worktreeRoot === manifestRepoRoot
      ? wtCtx.originRepoRoot
      : null);

  const wtMatchesOrigin = Boolean(
    wtCtx &&
      wtCtx.isLinkedWorktree &&
      (wtCtx.originRepoRoot === manifestRepoRoot ||
        (inferredOriginRoot && wtCtx.originRepoRoot === inferredOriginRoot))
  );

  // Check linked worktree root before manifestRepoRoot because swarm worktrees
  // reside under <manifestRepoRoot>/.autoresearch-worktrees/<run>/<worker>.
  let effectiveRoot = null;
  if (wtMatchesOrigin && isInsideDir(absTarget, wtCtx.worktreeRoot)) {
    effectiveRoot = wtCtx.worktreeRoot;
  } else if (isInsideDir(absTarget, manifestRepoRoot)) {
    effectiveRoot = manifestRepoRoot;
  } else if (inferredOriginRoot && isInsideDir(absTarget, inferredOriginRoot)) {
    effectiveRoot = inferredOriginRoot;
  } else {
    return { decision: 'allow' };
  }

  const relTarget = toPosix(path.relative(effectiveRoot, absTarget));
  if (!relTarget || relTarget.startsWith('..')) {
    return { decision: 'allow' };
  }

  const protectedHashes = manifest.protected_hashes || {};
  const isPinnedVerifier = Object.prototype.hasOwnProperty.call(protectedHashes, relTarget);

  const runDirRel = normalizeRunDirRel(manifest, manifestRepoRoot);
  const isRunSim = runDirRel && relTarget === `${runDirRel}/sim-memory.json`;
  const isPersistentSim = relTarget === 'autoresearch/sim' || relTarget.startsWith('autoresearch/sim/');
  const isHoldoutLedger =
    relTarget === 'autoresearch/holdout-ledger.json' ||
    (inferredOriginRoot && absTarget === path.join(inferredOriginRoot, 'autoresearch', 'holdout-ledger.json'));
  const utilityRoots = [effectiveRoot, manifestRepoRoot, inferredOriginRoot, wtMatchesOrigin ? wtCtx.originRepoRoot : null].filter(Boolean);
  const isUtilitySidecar = utilityRoots.some((rootDir) => {
    const r = toPosix(path.relative(rootDir, absTarget));
    return r === 'autoresearch/LEARNINGS.utility.json' || /^autoresearch\/LEARNINGS\.utility\.json\.tmp\./.test(r);
  });
  const isUtilitySidecarJson = utilityRoots.some((rootDir) => toPosix(path.relative(rootDir, absTarget)) === 'autoresearch/LEARNINGS.utility.json');

  if (isRead) {
    if (isRunSim || isPersistentSim || isHoldoutLedger || isUtilitySidecarJson) {
      return { decision: 'allow' };
    }
    if (runDirRel && relTarget.startsWith(runDirRel + '/') && isRepairPatchRel(relTarget.slice(runDirRel.length + 1))) {
      return {
        decision: 'deny',
        category: 'repair-patch-read-guard',
        reason: `Autoresearch RSI repair-patch-read-guard: reading repair patch '${relTarget}' directly is forbidden during an active RSI run; use 'rsi-gate.mjs repair-checkout'.`
      };
    }
    const sibReadMatch = relTarget.match(SIBLING_RUN_DIR_RE);
    if (sibReadMatch && isRepairPatchRel(relTarget.slice(sibReadMatch[0].length))) {
      return {
        decision: 'deny',
        category: 'repair-patch-read-guard',
        reason: `Autoresearch RSI repair-patch-read-guard: reading repair patch '${relTarget}' directly is forbidden during an active RSI run.`
      };
    }
    if (matchesHoldout(relTarget, manifest.holdout_patterns) || (!isPinnedVerifier && isProtectedEvalPath(relTarget))) {
      return {
        decision: 'deny',
        category: 'holdout-read-guard',
        reason: `Autoresearch RSI holdout-read-guard: reading protected holdout data '${relTarget}' is forbidden during an active RSI run.`
      };
    }
    return { decision: 'allow' };
  }

  if (runDirRel && (relTarget === runDirRel || relTarget.startsWith(runDirRel + '/'))) {
    const base = path.posix.basename(relTarget);
    const relInRun = relTarget === runDirRel ? '' : relTarget.slice(runDirRel.length + 1);
    if (CONTROL_PLANE_FILES.has(base) || isRepairDirRel(relInRun) || isProbeResultRel(relInRun)) {
      return {
        decision: 'deny',
        category: 'control-plane-guard',
        reason: `Autoresearch RSI control-plane guard: '${relTarget}' is managed exclusively by rsi-gate.mjs / swarm-ctl.mjs and cannot be hand-edited.`
      };
    }
    return { decision: 'allow' };
  }

  if (isPersistentSim) {
    return {
      decision: 'deny',
      category: 'sim-guard',
      reason: `Autoresearch RSI SIM-guard: '${relTarget}' is managed exclusively by 'rsi-gate.mjs sim publish' and cannot be hand-edited during an active RSI run.`
    };
  }

  if (isHoldoutLedger) {
    return {
      decision: 'deny',
      category: 'control-plane-guard',
      reason: `Autoresearch RSI control-plane guard: '${relTarget}' is managed exclusively by 'rsi-gate.mjs holdout' / 'finalize' and cannot be hand-edited during an active RSI run.`
    };
  }

  if (isUtilitySidecar) {
    return {
      decision: 'deny',
      category: 'control-plane-guard',
      reason: `Autoresearch RSI control-plane guard: '${relTarget}' is managed exclusively by 'learnings.mjs feedback' / 'consolidate --apply' and cannot be hand-edited during an active RSI run.`
    };
  }

  if (
    relTarget === 'autoresearch/LEARNINGS.md' ||
    relTarget === 'autoresearch/playbook.md' ||
    (originRepoRoot && (
      absTarget === path.join(originRepoRoot, 'autoresearch', 'LEARNINGS.md') ||
      absTarget === path.join(originRepoRoot, 'autoresearch', 'playbook.md')
    ))
  ) {
    return { decision: 'allow' };
  }

  if (isPinnedVerifier) {
    return {
      decision: 'deny',
      category: 'verifier-guard',
      reason: `Autoresearch RSI verifier-guard: '${relTarget}' is SHA256-pinned in rsi-manifest.json and cannot be modified during an active RSI run.`
    };
  }

  if (matchesHoldout(relTarget, manifest.holdout_patterns) || isProtectedEvalPath(relTarget)) {
    return {
      decision: 'deny',
      category: 'holdout-guard',
      reason: `Autoresearch RSI holdout-guard: '${relTarget}' is protected holdout/evaluation data and cannot be modified during an active RSI run.`
    };
  }

  const sibWriteMatch = relTarget.match(SIBLING_RUN_DIR_RE);
  if (sibWriteMatch) {
    const base = path.posix.basename(relTarget);
    const sibRel = relTarget.slice(sibWriteMatch[0].length);
    if (SIBLING_CLI_CONTROL_FILES.has(base) || isRepairDirRel(sibRel) || isProbeResultRel(sibRel)) {
      return {
        decision: 'deny',
        category: 'control-plane-guard',
        reason: `Autoresearch RSI control-plane guard: '${relTarget}' is managed exclusively by rsi-gate.mjs / swarm-ctl.mjs and cannot be hand-edited.`
      };
    }
    return { decision: 'allow' };
  }

  if (Array.isArray(manifest.scope) && manifest.scope.length > 0 && !matchesAnyGlob(relTarget, manifest.scope)) {
    return {
      decision: 'ask',
      category: 'scope-guard',
      reason: `Autoresearch RSI scope-guard: '${relTarget}' is outside the pinned RSI Scope (${manifest.scope.join(', ')}). Confirm if intentional.`
    };
  }

  return { decision: 'allow' };
}

const evaluateBashCommand = createBashEvaluator({
  fs,
  path,
  crypto,
  shellSegments,
  shellSegmentsWithEnv,
  realpathSafe,
  readOpenManifest,
  checkRsiManifestGuard,
  matchesHoldout,
  isProtectedEvalPath,
  CONTROL_PLANE_FILES,
  hookDir: __dirname
});

try {
  if (!isEnabled(HOOK_NAME)) process.exit(0);

  const stdin = safeParseStdin(HOOK_NAME);
  if (!stdin) process.exit(0);

  const toolName = stdin.tool_name;
  const toolInput = stdin.tool_input;
  if (!toolInput || (!READ_TOOLS.has(toolName) && !WRITE_TOOLS.has(toolName) && toolName !== 'Bash')) {
    process.exit(0);
  }

  const cwd = stdin.cwd || process.cwd();
  const active = findActiveRun(cwd);
  if (!active) process.exit(0);

  if (toolName === 'Bash') {
    const command = typeof toolInput.command === 'string' ? toolInput.command : '';
    if (!command) process.exit(0);
    const bashRes = evaluateBashCommand(active.dir, cwd, command);
    if (!bashRes || bashRes.decision === 'allow') process.exit(0);
    log(HOOK_NAME, { action: bashRes.decision, tool: toolName, category: bashRes.category || 'bash-eval-guard' });
    if (bashRes.decision === 'deny') {
      denyPermission(bashRes.reason);
    }
    askPermission(bashRes.reason);
  }

  const targetPath = toolInput.file_path || toolInput.path || '';
  if (!targetPath) process.exit(0);

  const rsiCheck = checkRsiManifestGuard(active.dir, cwd, toolName, targetPath);
  if (rsiCheck) {
    if (rsiCheck.decision === 'allow') process.exit(0);
    log(HOOK_NAME, { action: rsiCheck.decision, tool: toolName, category: rsiCheck.category });
    if (rsiCheck.decision === 'deny') {
      denyPermission(rsiCheck.reason);
    }
    askPermission(rsiCheck.reason);
  }

  if (READ_TOOLS.has(toolName)) process.exit(0);

  if (isProtectedEvalPath(targetPath)) {
    log(HOOK_NAME, { action: 'ask', tool: toolName, category: 'protected-eval-path' });
    askPermission(
      'Autoresearch eval-guard: editing a protected holdout/evaluation file during an active experiment run. Confirm this is intentional (or set AR_DISABLE_EVAL_GUARD=1).'
    );
  }

  process.exit(0);
} catch {
  failOpen(HOOK_NAME, 'internal-error');
}
