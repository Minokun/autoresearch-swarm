import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  MIN_CROSS_HOST_STALE_LOCK_SEC,
  isPidAliveSameHost,
  realpathSafe,
  sha256Buffer,
  sha256File,
  toPosix,
  writeFileAtomic,
} from './locks.mjs';
import { isProtectedEvalPath } from './stones.mjs';
import { buildSanitizedSubprocessEnv } from './attest.mjs';

export const DEFAULT_CLEAN_EVAL_MAX_COPY_BYTES = 1048576;
export const CLEAN_EVAL_ROOT_DIR = '.autoresearch-worktrees';
export const CLEAN_EVAL_NAMESPACE = '_eval';
export const CLEAN_EVAL_DEP_DIRS = Object.freeze(['.venv', 'venv', 'node_modules']);

function defaultRunGit(args, cwd) {
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    env: buildSanitizedSubprocessEnv(process.env),
  });
}

export function sanitizeEvalRunSlug(runDir) {
  const base = path.basename(toPosix(runDir) || 'run');
  const clean = base.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!clean || clean === '.' || clean === '..') return 'run';
  return clean;
}

export function evalBaseDir(repoRoot) {
  return path.resolve(repoRoot, CLEAN_EVAL_ROOT_DIR, CLEAN_EVAL_NAMESPACE);
}

export function evalRunDirForManifest(manifest) {
  return path.join(evalBaseDir(manifest.repo_root), sanitizeEvalRunSlug(manifest.run_dir));
}

export function buildEvalWorktreePath(manifest, iteration, opts = {}) {
  const host = opts.host || os.hostname();
  const pid = Number.isInteger(opts.pid) ? opts.pid : process.pid;
  const nonce8 = opts.nonce || crypto.randomBytes(4).toString('hex');
  const hostHash8 = sha256Buffer(host).slice(0, 8);
  const runDir = evalRunDirForManifest(manifest);
  const dirName = `eval-${iteration}-${hostHash8}-${pid}-${nonce8}`;
  return {
    runDir,
    dirName,
    wtPath: path.join(runDir, dirName),
    ownerPath: path.join(runDir, `${dirName}.owner.json`),
    linksPath: path.join(runDir, `${dirName}.links.json`),
    nonce: nonce8,
    host,
    pid,
  };
}

export function isDepDirPath(relPath) {
  const norm = toPosix(relPath);
  if (!norm) return false;
  return CLEAN_EVAL_DEP_DIRS.some((d) => norm === d || norm.startsWith(d + '/'));
}

function isSubpathInside(parentDir, childPath) {
  const parentAbs = path.resolve(parentDir);
  const childAbs = path.resolve(childPath);
  const rel = path.relative(parentAbs, childAbs);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function tryRmdirIfEmpty(dirPath) {
  try {
    if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {
    // non-fatal if non-empty or concurrently modified
  }
}

function unlinkSymlinkOrJunction(absPath) {
  try {
    fs.unlinkSync(absPath);
    return true;
  } catch (err) {
    if (err && (err.code === 'EISDIR' || err.code === 'EPERM')) {
      try {
        fs.rmdirSync(absPath);
        return true;
      } catch {
        return false;
      }
    }
    if (err && err.code === 'ENOENT') return true;
    return false;
  }
}

function removeEvalWorktreeLinks(evalWtPath, linksPath) {
  const removed = [];
  if (linksPath && fs.existsSync(linksPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(linksPath, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const rawRel of parsed) {
          const rel = toPosix(rawRel);
          if (!rel) continue;
          const abs = path.resolve(evalWtPath, rel);
          if (!isSubpathInside(evalWtPath, abs)) continue;
          try {
            const st = fs.lstatSync(abs);
            if (st.isSymbolicLink()) {
              if (unlinkSymlinkOrJunction(abs)) removed.push(rel);
            }
          } catch {
            // already gone
          }
        }
      }
    } catch {
      // ignore corrupt links file; top-level scan still runs below
    }
  }

  if (fs.existsSync(evalWtPath)) {
    try {
      for (const entry of fs.readdirSync(evalWtPath)) {
        const abs = path.join(evalWtPath, entry);
        try {
          const st = fs.lstatSync(abs);
          if (st.isSymbolicLink()) {
            if (unlinkSymlinkOrJunction(abs)) removed.push(toPosix(entry));
          }
        } catch {
          // ignore race
        }
      }
    } catch {
      // ignore unreadable worktree dir
    }
  }
  return Array.from(new Set(removed));
}

export function safeRemoveEvalWorktree(evalWtPath, repoRoot, opts = {}) {
  const runGit = typeof opts.runGit === 'function' ? opts.runGit : defaultRunGit;
  const wtAbs = path.resolve(evalWtPath);
  const baseDir = evalBaseDir(repoRoot);
  if (!isSubpathInside(baseDir, wtAbs)) {
    throw new Error(`Refusing to remove eval worktree outside ${baseDir}: ${wtAbs}`);
  }
  const runDir = path.dirname(wtAbs);
  const linksPath = opts.linksPath || `${wtAbs}.links.json`;
  const ownerPath = opts.ownerPath || `${wtAbs}.owner.json`;

  // Always unlink recorded symlinks/junctions + top-level symlinks BEFORE git worktree remove
  const unlinked = removeEvalWorktreeLinks(wtAbs, linksPath);

  if (fs.existsSync(wtAbs)) {
    const rmRes = runGit(['worktree', 'remove', '--force', wtAbs], repoRoot);
    if (rmRes.status !== 0 && fs.existsSync(wtAbs)) {
      // Re-scan top-level symlinks defensively before recursive fallback removal
      removeEvalWorktreeLinks(wtAbs, linksPath);
      fs.rmSync(wtAbs, { recursive: true, force: true });
    }
  }

  runGit(['worktree', 'prune'], repoRoot);

  for (const meta of [linksPath, ownerPath]) {
    try { fs.rmSync(meta, { force: true }); } catch { /* ignore */ }
  }
  tryRmdirIfEmpty(runDir);
  tryRmdirIfEmpty(baseDir);

  return { ok: true, path: wtAbs, unlinked };
}

function readOwnerDoc(ownerPath) {
  try {
    const raw = fs.readFileSync(ownerPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { valid: false, doc: null };
    }
    return { valid: true, doc: parsed };
  } catch {
    return { valid: false, doc: null };
  }
}

function isEvalEntryStale({ ownerPath, targetStat, hostname, nowMs }) {
  const hasOwner = fs.existsSync(ownerPath);
  if (!hasOwner) {
    const ageSec = targetStat ? (nowMs - targetStat.mtimeMs) / 1000 : Infinity;
    return ageSec >= MIN_CROSS_HOST_STALE_LOCK_SEC;
  }
  const ownerRes = readOwnerDoc(ownerPath);
  if (!ownerRes.valid) {
    let mtimeMs = targetStat ? targetStat.mtimeMs : 0;
    try {
      const ost = fs.statSync(ownerPath);
      mtimeMs = Math.max(mtimeMs, ost.mtimeMs);
    } catch { /* ignore */ }
    const ageSec = mtimeMs > 0 ? (nowMs - mtimeMs) / 1000 : Infinity;
    return ageSec >= MIN_CROSS_HOST_STALE_LOCK_SEC;
  }
  const owner = ownerRes.doc;
  const ownerHost = typeof owner.host === 'string' ? owner.host : '';
  const ownerPid = Number(owner.pid);
  const leaseRaw = Number(owner.lease_sec || 0);
  const leaseSec = Number.isFinite(leaseRaw) && leaseRaw > 0 ? leaseRaw : 0;
  const thresholdSec = Math.max(MIN_CROSS_HOST_STALE_LOCK_SEC, leaseSec);
  const startedMs = Date.parse(String(owner.started_at || ''));
  const ageSec = Number.isFinite(startedMs)
    ? (nowMs - startedMs) / 1000
    : (targetStat ? (nowMs - targetStat.mtimeMs) / 1000 : Infinity);

  if (ownerHost && ownerHost === hostname) {
    return !isPidAliveSameHost(ownerPid);
  }
  return ageSec >= thresholdSec;
}

export function cleanStaleEvalWorktrees(repoRoot, runSlug, opts = {}) {
  const runGit = typeof opts.runGit === 'function' ? opts.runGit : defaultRunGit;
  const hostname = opts.hostname || os.hostname();
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const baseDir = evalBaseDir(repoRoot);
  const runDir = path.join(baseDir, sanitizeEvalRunSlug(runSlug));
  const reclaimed = [];
  const kept = [];

  if (!fs.existsSync(runDir)) {
    return { reclaimed, kept };
  }

  let entries = [];
  try {
    entries = fs.readdirSync(runDir, { withFileTypes: true });
  } catch {
    return { reclaimed, kept };
  }

  const dirNames = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith('eval-')) continue;
    dirNames.add(entry.name);
    const wtPath = path.join(runDir, entry.name);
    const ownerPath = `${wtPath}.owner.json`;
    const linksPath = `${wtPath}.links.json`;
    let st = null;
    try { st = fs.statSync(wtPath); } catch { continue; }
    if (isEvalEntryStale({ ownerPath, targetStat: st, hostname, nowMs })) {
      safeRemoveEvalWorktree(wtPath, repoRoot, { runGit, ownerPath, linksPath });
      reclaimed.push({ name: entry.name, path: wtPath });
    } else {
      kept.push({ name: entry.name, path: wtPath });
    }
  }

  // Reap orphaned .owner.json / .links.json whose directory no longer exists
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    let baseName = null;
    if (entry.name.endsWith('.owner.json')) baseName = entry.name.slice(0, -'.owner.json'.length);
    else if (entry.name.endsWith('.links.json')) baseName = entry.name.slice(0, -'.links.json'.length);
    if (!baseName || !baseName.startsWith('eval-') || dirNames.has(baseName)) continue;
    const wtPath = path.join(runDir, baseName);
    if (fs.existsSync(wtPath)) continue;
    const ownerPath = path.join(runDir, `${baseName}.owner.json`);
    const linksPath = path.join(runDir, `${baseName}.links.json`);
    let fileStat = null;
    try { fileStat = fs.statSync(path.join(runDir, entry.name)); } catch { continue; }
    if (isEvalEntryStale({ ownerPath, targetStat: fileStat, hostname, nowMs })) {
      try { fs.rmSync(ownerPath, { force: true }); } catch { /* ignore */ }
      try { fs.rmSync(linksPath, { force: true }); } catch { /* ignore */ }
      reclaimed.push({ name: entry.name, orphan: true });
    }
  }

  if (reclaimed.length > 0) {
    runGit(['worktree', 'prune'], repoRoot);
  }
  tryRmdirIfEmpty(runDir);
  tryRmdirIfEmpty(baseDir);

  return { reclaimed, kept };
}

function isGitTrackedFile(relPath, repoRoot, runGit) {
  const ls = runGit(['ls-files', '--error-unmatch', '--', relPath], repoRoot);
  return ls.status === 0;
}

function isGitTrackedAnyUnder(relDir, repoRoot, runGit) {
  const ls = runGit(['ls-files', '--', relDir], repoRoot);
  return Boolean(ls.status === 0 && ls.stdout && ls.stdout.trim());
}

/**
 * Dynamically classify protected_hashes and evaluator command refs into:
 *   - holdoutOnlyPaths: never copied/symlinked into evalWtPath; verified on repo_root only
 *   - evalProtectedPaths: remaining protected_hashes + untracked non-dep evalCmdRefs
 *   - copyPaths: untracked non-dep evalProtectedPaths to copy (never symlink) into evalWtPath
 *   - depDirs: untracked dep dirs (.venv, venv, node_modules) to symlink into evalWtPath
 */
export function classifyCleanEvalPaths(manifest, deps = {}) {
  const repoRoot = manifest.repo_root;
  const runGit = typeof deps.runGit === 'function' ? deps.runGit : defaultRunGit;
  const extractExistingFilesFromCmd = deps.extractExistingFilesFromCmd;
  const matchesHoldout = deps.matchesHoldout;
  const matchesAnyGlob = deps.matchesAnyGlob;

  if (typeof extractExistingFilesFromCmd !== 'function' || typeof matchesHoldout !== 'function' || typeof matchesAnyGlob !== 'function') {
    throw new Error('classifyCleanEvalPaths requires extractExistingFilesFromCmd, matchesHoldout, and matchesAnyGlob');
  }

  const evalCmdRefs = new Set();
  for (const cmd of [manifest.verify_cmd, manifest.confirm_cmd, manifest.guard_cmd, manifest.smoke_cmd]) {
    if (!cmd) continue;
    for (const rel of extractExistingFilesFromCmd(cmd, repoRoot)) {
      const norm = toPosix(rel);
      if (norm) evalCmdRefs.add(norm);
    }
  }

  const holdoutCmdRefs = new Set();
  if (manifest.holdout_cmd) {
    for (const rel of extractExistingFilesFromCmd(manifest.holdout_cmd, repoRoot)) {
      const norm = toPosix(rel);
      if (norm) holdoutCmdRefs.add(norm);
    }
  }

  // Fail closed if any evaluator command ref overlaps manifest.holdout_patterns
  for (const rel of evalCmdRefs) {
    if (matchesHoldout(rel, manifest.holdout_patterns || [])) {
      return {
        ok: false,
        code: 'clean-eval-holdout-overlap',
        path: rel,
        error: `Evaluator command reference '${rel}' overlaps holdout_patterns; clean-copy evaluation refused.`,
      };
    }
  }

  const holdoutOnlyPaths = new Set();
  const evalProtectedSet = new Set();
  for (const rawRel of Object.keys(manifest.protected_hashes || {})) {
    const rel = toPosix(rawRel);
    if (!rel) continue;
    const isEvalRef = evalCmdRefs.has(rel);
    const isHoldoutOnly = !isEvalRef && (
      holdoutCmdRefs.has(rel) ||
      matchesHoldout(rel, manifest.holdout_patterns || []) ||
      isProtectedEvalPath(rel, matchesHoldout)
    );
    if (isHoldoutOnly) {
      holdoutOnlyPaths.add(rel);
    } else {
      evalProtectedSet.add(rel);
    }
  }

  const trackedCache = new Map();
  const isTrackedCached = (rel) => {
    if (!trackedCache.has(rel)) {
      trackedCache.set(rel, isGitTrackedFile(rel, repoRoot, runGit));
    }
    return trackedCache.get(rel);
  };

  for (const rel of evalCmdRefs) {
    if (isDepDirPath(rel)) continue;
    if (!isTrackedCached(rel)) {
      evalProtectedSet.add(rel);
    }
  }

  const evalProtectedPaths = Array.from(evalProtectedSet).sort();

  // Fail closed if any evalProtectedPath overlaps manifest.scope
  for (const rel of evalProtectedPaths) {
    if (matchesAnyGlob(rel, manifest.scope || [])) {
      return {
        ok: false,
        code: 'clean-eval-link-policy-violation',
        path: rel,
        error: `Protected evaluator path '${rel}' overlaps manifest.scope; clean-copy evaluation refused.`,
      };
    }
  }

  const copyPaths = [];
  for (const rel of evalProtectedPaths) {
    if (isDepDirPath(rel)) continue;
    if (!isTrackedCached(rel)) {
      copyPaths.push(rel);
    }
  }

  const depDirs = [];
  for (const d of CLEAN_EVAL_DEP_DIRS) {
    const abs = path.join(repoRoot, d);
    if (fs.existsSync(abs) && !isGitTrackedAnyUnder(d, repoRoot, runGit)) {
      depDirs.push(d);
    }
  }

  return {
    ok: true,
    evalCmdRefs: Array.from(evalCmdRefs).sort(),
    holdoutCmdRefs: Array.from(holdoutCmdRefs).sort(),
    holdoutOnlyPaths,
    evalProtectedPaths,
    copyPaths,
    depDirs,
  };
}

function inspectAndMeasureCopyTarget(srcAbs, relRoot) {
  let lst;
  try {
    lst = fs.lstatSync(srcAbs);
  } catch (err) {
    return {
      ok: false,
      code: 'clean-eval-copy-failed',
      path: relRoot,
      error: `Failed to stat '${relRoot}': ${err.message}`,
    };
  }
  if (lst.isSymbolicLink()) {
    return {
      ok: false,
      code: 'clean-eval-link-policy-violation',
      path: relRoot,
      error: `Refusing to copy/follow symlinked protected evaluator path '${relRoot}'.`,
    };
  }
  if (lst.isFile()) {
    return {
      ok: true,
      isDir: false,
      totalBytes: lst.size,
      files: [{ rel: relRoot, srcAbs, size: lst.size }],
    };
  }
  if (lst.isDirectory()) {
    let totalBytes = 0;
    const files = [];
    const stack = [{ dirAbs: srcAbs, relPrefix: relRoot }];
    while (stack.length > 0) {
      const { dirAbs, relPrefix } = stack.pop();
      let children;
      try {
        children = fs.readdirSync(dirAbs);
      } catch (err) {
        return {
          ok: false,
          code: 'clean-eval-copy-failed',
          path: relPrefix,
          error: `Failed to read directory '${relPrefix}': ${err.message}`,
        };
      }
      children.sort();
      for (const name of children) {
        const childAbs = path.join(dirAbs, name);
        const childRel = toPosix(path.join(relPrefix, name));
        let cst;
        try {
          cst = fs.lstatSync(childAbs);
        } catch (err) {
          return {
            ok: false,
            code: 'clean-eval-copy-failed',
            path: childRel,
            error: `Failed to stat '${childRel}': ${err.message}`,
          };
        }
        if (cst.isSymbolicLink()) {
          return {
            ok: false,
            code: 'clean-eval-link-policy-violation',
            path: childRel,
            error: `Refusing to copy/follow symlink inside protected evaluator directory '${childRel}'.`,
          };
        }
        if (cst.isDirectory()) {
          stack.push({ dirAbs: childAbs, relPrefix: childRel });
        } else if (cst.isFile()) {
          totalBytes += cst.size;
          files.push({ rel: childRel, srcAbs: childAbs, size: cst.size });
        } else {
          return {
            ok: false,
            code: 'clean-eval-link-policy-violation',
            path: childRel,
            error: `Unsupported non-regular file inside protected evaluator path '${childRel}'.`,
          };
        }
      }
    }
    files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    return { ok: true, isDir: true, totalBytes, files };
  }
  return {
    ok: false,
    code: 'clean-eval-link-policy-violation',
    path: relRoot,
    error: `Protected evaluator path '${relRoot}' is not a regular file or directory.`,
  };
}

/**
 * Pre-flight copy policy check (runs before creating evalWtPath so oversize or
 * symlinked protected files fail fast without spawning a git worktree).
 */
export function precheckCleanEvalCopies(manifest, classification, opts = {}) {
  const maxCopyBytes = Number.isInteger(opts.maxCopyBytes) && opts.maxCopyBytes > 0
    ? opts.maxCopyBytes
    : DEFAULT_CLEAN_EVAL_MAX_COPY_BYTES;
  const repoRoot = manifest.repo_root;
  const plans = [];
  let cumulativeBytes = 0;

  for (const rel of classification.copyPaths || []) {
    const srcAbs = path.resolve(repoRoot, rel);
    if (!isSubpathInside(repoRoot, srcAbs)) {
      return {
        ok: false,
        code: 'clean-eval-link-policy-violation',
        path: rel,
        error: `Protected evaluator path '${rel}' escapes repo_root.`,
      };
    }
    if (!fs.existsSync(srcAbs)) {
      const pinned = manifest.protected_hashes?.[rel];
      if (pinned) {
        return {
          ok: false,
          code: 'verifier-tampered',
          path: rel,
          error: `Protected evaluator file '${rel}' is missing on repo_root.`,
        };
      }
      continue;
    }
    const measured = inspectAndMeasureCopyTarget(srcAbs, rel);
    if (!measured.ok) return measured;
    cumulativeBytes += measured.totalBytes;
    if (measured.totalBytes > maxCopyBytes || cumulativeBytes > maxCopyBytes) {
      return {
        ok: false,
        code: 'clean-eval-verifier-too-large',
        path: rel,
        bytes: cumulativeBytes,
        max_copy_bytes: maxCopyBytes,
        error: `Untracked protected evaluator files exceed clean-eval-max-copy-bytes (${cumulativeBytes} > ${maxCopyBytes}).`,
      };
    }
    plans.push({ rel, srcAbs, ...measured });
  }

  return { ok: true, plans, totalBytes: cumulativeBytes, maxCopyBytes };
}

export function createEvalWorktree(manifest, iteration, opts = {}) {
  const runGit = typeof opts.runGit === 'function' ? opts.runGit : defaultRunGit;
  const baseSha = opts.baseSha || manifest.incumbent?.sha || manifest.baseline_sha;
  const leaseSec = Number(opts.leaseSec || 300);
  const paths = buildEvalWorktreePath(manifest, iteration, opts);

  fs.mkdirSync(paths.runDir, { recursive: true });
  const addRes = runGit(['worktree', 'add', '--detach', paths.wtPath, baseSha], manifest.repo_root);
  if (addRes.status !== 0) {
    return {
      ok: false,
      code: 'clean-eval-worktree-failed',
      error: `git worktree add failed: ${(addRes.stderr || addRes.stdout || '').trim()}`,
    };
  }

  const ownerDoc = {
    host: paths.host,
    pid: paths.pid,
    started_at: new Date().toISOString(),
    lease_sec: leaseSec,
    iter: iteration,
    nonce: paths.nonce,
  };
  writeFileAtomic(paths.ownerPath, JSON.stringify(ownerDoc, null, 2) + '\n');

  return {
    ok: true,
    ...paths,
    owner: ownerDoc,
  };
}

export function materializeEvalInputs(manifest, evalWtInfo, copyPlan, classification, opts = {}) {
  const repoRoot = manifest.repo_root;
  const evalWtPath = evalWtInfo.wtPath;
  const maxCopyBytes = Number.isInteger(opts.maxCopyBytes) && opts.maxCopyBytes > 0
    ? opts.maxCopyBytes
    : DEFAULT_CLEAN_EVAL_MAX_COPY_BYTES;
  const copied = [];
  const linked = [];
  let copiedBytes = 0;

  for (const plan of copyPlan.plans || []) {
    for (const fileItem of plan.files) {
      const dstAbs = path.resolve(evalWtPath, fileItem.rel);
      if (!isSubpathInside(evalWtPath, dstAbs)) {
        return {
          ok: false,
          code: 'clean-eval-link-policy-violation',
          path: fileItem.rel,
          error: `Protected evaluator copy destination escapes eval worktree: '${fileItem.rel}'.`,
        };
      }
      let lst;
      try {
        lst = fs.lstatSync(fileItem.srcAbs);
      } catch (err) {
        return {
          ok: false,
          code: 'clean-eval-copy-failed',
          path: fileItem.rel,
          error: `Failed to re-stat '${fileItem.rel}': ${err.message}`,
        };
      }
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return {
          ok: false,
          code: 'clean-eval-link-policy-violation',
          path: fileItem.rel,
          error: `Refusing to copy symlink or non-regular file '${fileItem.rel}'.`,
        };
      }
      copiedBytes += lst.size;
      if (copiedBytes > maxCopyBytes) {
        return {
          ok: false,
          code: 'clean-eval-verifier-too-large',
          path: fileItem.rel,
          bytes: copiedBytes,
          max_copy_bytes: maxCopyBytes,
          error: `Untracked protected evaluator files exceeded clean-eval-max-copy-bytes during copy (${copiedBytes} > ${maxCopyBytes}).`,
        };
      }
      const preSha = sha256File(fileItem.srcAbs);
      const pinnedSha = manifest.protected_hashes?.[fileItem.rel] || null;
      if (!preSha || (pinnedSha && preSha !== pinnedSha)) {
        return {
          ok: false,
          code: 'verifier-tampered',
          path: fileItem.rel,
          expected: pinnedSha,
          actual: preSha,
          error: `Protected evaluator file '${fileItem.rel}' failed pre-copy SHA-256 verification.`,
        };
      }
      fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
      fs.copyFileSync(fileItem.srcAbs, dstAbs);
      const postDstSha = sha256File(dstAbs);
      const postSrcSha = sha256File(fileItem.srcAbs);
      if (postDstSha !== preSha || postSrcSha !== preSha) {
        return {
          ok: false,
          code: 'verifier-tampered',
          path: fileItem.rel,
          expected: preSha,
          actual: postDstSha !== preSha ? postDstSha : postSrcSha,
          error: `Protected evaluator file '${fileItem.rel}' failed post-copy SHA-256 verification.`,
        };
      }
      copied.push({
        rel: fileItem.rel,
        srcAbs: fileItem.srcAbs,
        dstAbs,
        sha256: preSha,
        pinnedSha,
      });
    }
  }

  for (const depDir of classification.depDirs || []) {
    const srcAbs = path.resolve(repoRoot, depDir);
    const dstAbs = path.resolve(evalWtPath, depDir);
    if (!fs.existsSync(srcAbs) || fs.existsSync(dstAbs)) continue;
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      const target = realpathSafe(srcAbs);
      fs.symlinkSync(target, dstAbs, linkType);
      linked.push(depDir);
    } catch (err) {
      if (err && err.code === 'EPERM') {
        fs.cpSync(srcAbs, dstAbs, { recursive: true });
      } else {
        return {
          ok: false,
          code: 'clean-eval-link-failed',
          path: depDir,
          error: `Failed to link dependency directory '${depDir}': ${err.message}`,
        };
      }
    }
  }

  writeFileAtomic(evalWtInfo.linksPath, JSON.stringify(linked, null, 2) + '\n');

  return {
    ok: true,
    copied,
    linked,
    copiedBytes,
  };
}

export function verifyCopiedProtectedPaths(copiedEntries) {
  const mismatches = [];
  for (const entry of copiedEntries || []) {
    const dstSha = sha256File(entry.dstAbs);
    const srcSha = sha256File(entry.srcAbs);
    if (dstSha !== entry.sha256 || srcSha !== entry.sha256 || (entry.pinnedSha && dstSha !== entry.pinnedSha)) {
      mismatches.push({
        path: entry.rel,
        expected: entry.sha256,
        eval_actual: dstSha,
        repo_actual: srcSha,
      });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

export function pathsOverlap(a, b) {
  const pa = toPosix(a);
  const pb = toPosix(b);
  if (!pa || !pb) return false;
  return pa === pb || pa.startsWith(pb + '/') || pb.startsWith(pa + '/');
}

export function findOverlappingPaths(commitFiles, statusPaths, isIgnoredFn) {
  const overlaps = [];
  const seen = new Set();
  for (const rawS of statusPaths || []) {
    const sp = toPosix(rawS);
    if (!sp) continue;
    if (typeof isIgnoredFn === 'function' && isIgnoredFn(sp)) continue;
    for (const rawC of commitFiles || []) {
      const cp = toPosix(rawC);
      if (pathsOverlap(sp, cp)) {
        if (!seen.has(sp)) {
          seen.add(sp);
          overlaps.push(sp);
        }
        break;
      }
    }
  }
  return overlaps;
}
