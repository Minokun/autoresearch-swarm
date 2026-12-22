import fs from 'node:fs';
import path from 'node:path';
import { realpathSafe, sha256NullableFile, toPosix, withFileLock, writeJsonAtomic } from './locks.mjs';
import { isProtectedEvalPath, REPAIR_PATCH_REL_RE } from './stones.mjs';
import {
  appendTsvRow as defaultAppendTsvRow,
  extractCommandFileRefs as defaultExtractCommandFileRefs,
  gitStatusPorcelain as defaultGitStatusPorcelain,
  matchesHoldout as defaultMatchesHoldout,
  parseLastJsonLine,
  runShellCmd as defaultRunShellCmd,
  sanitizeTsvCell as defaultSanitizeTsvCell,
  screenCommandJs as defaultScreenCommandJs,
  tryExtractBalancedJson as defaultTryExtractBalancedJson,
} from './probe-runtime.mjs';

export const PROBES_DIR_NAME = 'probes';
export const PROBES_INDEX_FILE = 'index.json';
export const MAX_PROBE_RECORDS = 50;
export const PROBE_OUTPUT_MAX_BYTES = 65536;
export const PROBE_JSON_PARSE_MAX_BYTES = 4 * 1024 * 1024;
export const PROBE_DIGEST_MAX_CHARS = 600;

const PROBE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i;
const PROBE_CONTROL_PLANE_RE = /(?:^|\/)(?:rsi-manifest\.json|guard-margins\.jsonl|guard-margin-drift\.json|pareto-frontier\.json|holdout-ledger\.json|LEARNINGS\.utility\.json|discovery-state\.json|outcome-contract\.json|probe-ledger\.tsv|index\.json|[^/]+\.result\.json)$/i;

export function probesDirForRun(runDirAbs) {
  return path.join(runDirAbs, PROBES_DIR_NAME);
}

export function probesIndexPathForRun(runDirAbs) {
  return path.join(probesDirForRun(runDirAbs), PROBES_INDEX_FILE);
}

export function validateProbeSlug(name) {
  const slug = String(name || '').trim();
  if (!PROBE_SLUG_RE.test(slug)) {
    return { ok: false, error: `Invalid probe --name "${slug}"; expected /^[a-z0-9][a-z0-9._-]{0,47}$/i` };
  }
  if (slug.includes('..')) {
    return { ok: false, error: `Invalid probe --name "${slug}"; cannot contain ".."` };
  }
  return { ok: true, slug };
}

function isInsideDirStrict(absTarget, absRoot) {
  const rel = path.relative(absRoot, absTarget);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function screenProbeCommand(cmd, ctx, deps = {}) {
  const { screenCommandJs, matchesHoldout, extractCommandFileRefs } = deps;
  const raw = String(cmd || '').trim();
  if (!raw) return { ok: false, reason: 'empty-probe-command' };
  const holdoutPatterns = Array.isArray(ctx?.holdout_patterns) ? ctx.holdout_patterns : [];
  if (holdoutPatterns.length > 0 && (typeof matchesHoldout !== 'function' || typeof extractCommandFileRefs !== 'function')) {
    return { ok: false, reason: 'holdout-matcher-unavailable' };
  }
  if (typeof screenCommandJs === 'function') {
    const jsRes = screenCommandJs(raw);
    if (!jsRes.ok) return { ok: false, reason: `unsafe-command:${jsRes.reason}` };
  }
  const rawRefs = typeof extractCommandFileRefs === 'function' ? extractCommandFileRefs(raw, ctx.repo_root) : [];
  const refs = Array.isArray(rawRefs)
    ? rawRefs
    : [...(Array.isArray(rawRefs?.repoFiles) ? rawRefs.repoFiles : []), ...(Array.isArray(rawRefs?.externalFiles) ? rawRefs.externalFiles : [])];
  const extraTokens = raw.split(/[\s'"`()\[\]{}<>|;&]+/).filter(Boolean);
  for (const cand of new Set([...refs, ...extraTokens])) {
    const norm = toPosix(cand);
    if (!norm || norm.startsWith('-')) continue;
    if (holdoutPatterns.length > 0 && typeof matchesHoldout === 'function' && matchesHoldout(norm, holdoutPatterns)) {
      return { ok: false, reason: `holdout-pattern-denied:${norm}` };
    }
    if (isProtectedEvalPath(norm, matchesHoldout)) {
      return { ok: false, reason: `protected-eval-path-denied:${norm}` };
    }
    if (REPAIR_PATCH_REL_RE.test(norm)) {
      return { ok: false, reason: `repair-patch-denied:${norm}` };
    }
    if (PROBE_CONTROL_PLANE_RE.test(norm)) {
      return { ok: false, reason: `control-plane-path-denied:${norm}` };
    }
  }
  return { ok: true };
}

export function loadProbesIndex(runDirAbs) {
  const idxPath = probesIndexPathForRun(runDirAbs);
  if (!fs.existsSync(idxPath)) {
    return { version: '1.0.0', probes: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.probes)) {
      return { version: '1.0.0', probes: [] };
    }
    return { version: parsed.version || '1.0.0', probes: parsed.probes };
  } catch {
    return { version: '1.0.0', probes: [] };
  }
}

export function buildProbesDigest(runDirAbs, maxChars = PROBE_DIGEST_MAX_CHARS) {
  const idx = loadProbesIndex(runDirAbs);
  const valid = idx.probes.filter((p) => p && p.ok === true && p.status === 'ok');
  if (valid.length === 0) return null;
  const recent = valid.slice(-4).reverse().map((p) => ({
    n: String(p.name || '').slice(0, 32),
    st: p.status,
    ms: Number(p.elapsed_ms || 0),
    ...(p.axis ? { ax: String(p.axis).slice(0, 20) } : {}),
    ...(p.summary ? { s: String(p.summary).slice(0, 80) } : {}),
  }));
  let txt = JSON.stringify(recent);
  while (txt.length > maxChars && recent.length > 0) {
    recent.pop();
    txt = JSON.stringify(recent);
  }
  if (recent.length === 0) return null;
  return txt.length <= maxChars ? txt : txt.slice(0, Math.max(0, maxChars - 3)) + '...';
}

function normalizeGitFileList(list) {
  return new Set((Array.isArray(list) ? list : []).map((f) => toPosix(f)).filter(Boolean));
}

function isAllowedProbeUntracked(relPosix, runDirRel) {
  if (!relPosix || !runDirRel) return false;
  if (relPosix.startsWith(`${runDirRel}/${PROBES_DIR_NAME}/`)) return true;
  if (relPosix === `${runDirRel}/probe-ledger.tsv`) return true;
  if (relPosix === `${runDirRel}/probe-ledger.tsv.lock` || relPosix === `${runDirRel}/probe-ledger.tsv.lock.reclaim.lock`) {
    return true;
  }
  if (relPosix === `${runDirRel}/discovery-state.json.lock` || relPosix === `${runDirRel}/discovery-state.json.lock.reclaim.lock`) {
    return true;
  }
  if (relPosix.startsWith(`${runDirRel}/discovery-state.json.tmp.`)) return true;
  return false;
}

function readSafeProbeResultFile(resFile, tmpDirAbs, maxBytes) {
  if (!fs.existsSync(resFile)) {
    return { present: false, ok: true, parsed: null };
  }
  try {
    const lstat = fs.lstatSync(resFile);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return { present: true, ok: false, reason: 'probe-result-file-symlink-or-nonfile' };
    }
    const realTmp = realpathSafe(tmpDirAbs);
    const realRes = realpathSafe(resFile);
    if (!isInsideDirStrict(realRes, realTmp)) {
      return { present: true, ok: false, reason: 'probe-result-file-outside-tmpdir' };
    }
    if (lstat.size > maxBytes) {
      return { present: true, ok: false, reason: `probe-result-file-too-large:${lstat.size}` };
    }
    const raw = fs.readFileSync(realRes, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { present: true, ok: false, reason: 'probe-result-file-non-object' };
    }
    return { present: true, ok: true, parsed };
  } catch (err) {
    return { present: true, ok: false, reason: `probe-result-file-parse-error:${err.message}` };
  }
}

function executeProbeCore(probeCtx, runDirAbs, opts, deps = {}) {
  const screenCommandJs = deps.screenCommandJs ?? defaultScreenCommandJs;
  const matchesHoldout = deps.matchesHoldout ?? defaultMatchesHoldout;
  const extractCommandFileRefs = deps.extractCommandFileRefs ?? defaultExtractCommandFileRefs;
  const gitStatusPorcelain = deps.gitStatusPorcelain ?? defaultGitStatusPorcelain;
  const runShellCmd = deps.runShellCmd ?? defaultRunShellCmd;
  const tryExtractBalancedJson = deps.tryExtractBalancedJson ?? defaultTryExtractBalancedJson;
  const appendTsvRow = deps.appendTsvRow ?? defaultAppendTsvRow;
  const sanitizeTsvCell = deps.sanitizeTsvCell ?? defaultSanitizeTsvCell;

  if (String(probeCtx?.status || '').toLowerCase() === 'closed' || probeCtx?.closed_at) {
    return {
      exitCode: 3,
      payload: { ok: false, reason: 'run_already_closed', error: 'Cannot run probe on a closed run.' },
    };
  }

  const slugCheck = validateProbeSlug(opts.name);
  if (!slugCheck.ok) {
    return {
      exitCode: 2,
      payload: { ok: false, reason: 'invalid_probe_name', error: slugCheck.error },
    };
  }
  const slug = slugCheck.slug;
  const cmd = String(opts.cmd || '').trim();
  const screen = screenProbeCommand(cmd, probeCtx, { screenCommandJs, matchesHoldout, extractCommandFileRefs });
  if (!screen.ok) {
    return {
      exitCode: 3,
      payload: { ok: false, reason: 'probe_cmd_denied', error: `Refused probe command (${screen.reason})` },
    };
  }

  const maxTimeoutSec = Number.isFinite(Number(opts.maxTimeout)) && Number(opts.maxTimeout) >= 1
    ? Math.floor(Number(opts.maxTimeout))
    : 120;
  const timeoutRaw = opts.timeout !== undefined ? Number(opts.timeout) : 30;
  const timeoutSec = Number.isFinite(timeoutRaw) ? Math.min(maxTimeoutSec, Math.max(1, Math.floor(timeoutRaw))) : 30;
  const parseMaxBytes = Number.isFinite(Number(opts.jsonParseMaxBytes)) && Number(opts.jsonParseMaxBytes) >= PROBE_OUTPUT_MAX_BYTES
    ? Math.floor(Number(opts.jsonParseMaxBytes))
    : PROBE_JSON_PARSE_MAX_BYTES;
  const runDirRel = toPosix(probeCtx.run_dir || path.relative(probeCtx.repo_root, runDirAbs));

  const preStatus = gitStatusPorcelain(probeCtx.repo_root);
  const preTracked = normalizeGitFileList(preStatus.trackedChanged);
  const preUntracked = normalizeGitFileList(preStatus.untracked);

  const contractPath = path.join(runDirAbs, 'outcome-contract.json');
  const preContractSha = sha256NullableFile(contractPath);

  const probesDir = probesDirForRun(runDirAbs);
  fs.mkdirSync(probesDir, { recursive: true });
  const tmpDir = path.join(probesDir, `${slug}.tmp`);
  const resultFilePath = path.join(tmpDir, 'probe-output.json');
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  let res;
  let elapsedMs = 0;
  let parsedJson = null;
  let resultFileErr = null;
  try {
    const t0 = Date.now();
    res = runShellCmd(cmd, probeCtx.repo_root, timeoutSec, {
      AR_PROBE_TMPDIR: tmpDir,
      AR_PROBE_RESULT_JSON: resultFilePath,
    });
    elapsedMs = Date.now() - t0;

    const rf = readSafeProbeResultFile(resultFilePath, tmpDir, parseMaxBytes);
    if (rf.present) {
      if (rf.ok) {
        parsedJson = rf.parsed;
      } else {
        resultFileErr = rf.reason;
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }

  const postStatus = gitStatusPorcelain(probeCtx.repo_root);
  const postTracked = normalizeGitFileList(postStatus.trackedChanged);
  const postUntracked = normalizeGitFileList(postStatus.untracked);
  const postContractSha = sha256NullableFile(contractPath);
  const contractTampered = preContractSha !== postContractSha;

  const dirtyTracked = [];
  for (const f of postTracked) {
    if (!preTracked.has(f)) dirtyTracked.push(f);
  }
  const dirtyUntracked = [];
  for (const f of postUntracked) {
    if (!preUntracked.has(f) && !isAllowedProbeUntracked(f, runDirRel)) {
      dirtyUntracked.push(f);
    }
  }
  if (contractTampered) {
    dirtyUntracked.push(`${runDirRel}/outcome-contract.json`);
  }
  const dirtyMutation = dirtyTracked.length > 0 || dirtyUntracked.length > 0 || contractTampered;

  const fullStdout = String(res.stdout || '');
  const fullStderr = String(res.stderr || '');

  // Parse-before-truncate: O(N) reverse-line fast path on up to 4 MiB tail before falling back
  // to balanced JSON scanning on the last 64 KiB.
  if (!parsedJson && !resultFileErr && fullStdout) {
    const parseWindow = fullStdout.length > parseMaxBytes
      ? fullStdout.slice(-parseMaxBytes)
      : fullStdout;
    parsedJson = parseLastJsonLine(parseWindow);
    if (!parsedJson && typeof tryExtractBalancedJson === 'function') {
      const balancedWindow = fullStdout.length > PROBE_OUTPUT_MAX_BYTES
        ? fullStdout.slice(-PROBE_OUTPUT_MAX_BYTES)
        : fullStdout;
      parsedJson = tryExtractBalancedJson(balancedWindow);
    }
  }

  const rawStdout = fullStdout.slice(-PROBE_OUTPUT_MAX_BYTES);
  const rawStderr = fullStderr.slice(-PROBE_OUTPUT_MAX_BYTES);
  let summary = '';
  if (resultFileErr) {
    summary = resultFileErr;
  } else if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
    if (typeof parsedJson.summary === 'string' && parsedJson.summary.trim()) {
      summary = parsedJson.summary.trim();
    } else {
      const compact = { ...parsedJson };
      if (compact.diagnostics && typeof compact.diagnostics === 'object' && Array.isArray(compact.diagnostics.item_scores)) {
        compact.diagnostics = { ...compact.diagnostics, item_scores: `[${compact.diagnostics.item_scores.length} items]` };
      }
      summary = JSON.stringify(compact);
    }
  } else if (rawStdout.trim()) {
    summary = rawStdout.trim().split(/\r?\n/).slice(-1)[0];
  } else if (opts.note) {
    summary = String(opts.note).trim();
  }
  summary = summary.slice(0, 240);

  let status = 'ok';
  let ok = true;
  if (dirtyMutation) {
    status = 'probe-dirty-rejected';
    ok = false;
  } else if (resultFileErr) {
    status = 'probe-result-file-rejected';
    ok = false;
  } else if (res.timedOut) {
    status = 'timeout';
    ok = false;
  } else if (res.status !== 0) {
    status = 'error';
    ok = false;
  }

  const nowIso = new Date().toISOString();
  const resultRecord = {
    name: slug,
    status,
    ok,
    exit_code: res.status,
    timed_out: Boolean(res.timedOut),
    elapsed_ms: elapsedMs,
    base_sha: String(probeCtx.incumbent?.sha || probeCtx.baseline_sha || '').slice(0, 12).toLowerCase() || null,
    axis: opts.axis ? String(opts.axis).trim() : null,
    problem_id: opts.problemId ? String(opts.problemId).trim() : null,
    note: opts.note ? String(opts.note).trim().slice(0, 240) : null,
    summary,
    parsed: parsedJson && typeof parsedJson === 'object' ? parsedJson : null,
    stdout_tail: rawStdout.slice(-400),
    stderr_tail: rawStderr.slice(-400),
    ...(dirtyMutation ? { dirty_tracked: dirtyTracked, dirty_untracked: dirtyUntracked } : {}),
    ...(resultFileErr ? { result_file_error: resultFileErr } : {}),
    recorded_at: nowIso,
  };

  const resultPath = path.join(probesDir, `${slug}.result.json`);
  const idxPath = probesIndexPathForRun(runDirAbs);
  const indexEntry = {
    name: slug,
    status,
    ok,
    exit_code: res.status,
    elapsed_ms: elapsedMs,
    base_sha: resultRecord.base_sha,
    axis: resultRecord.axis,
    problem_id: resultRecord.problem_id,
    summary,
    result_file: `${PROBES_DIR_NAME}/${slug}.result.json`,
    recorded_at: nowIso,
  };

  withFileLock(`${idxPath}.lock`, () => {
    writeJsonAtomic(resultPath, resultRecord);
    const idx = loadProbesIndex(runDirAbs);
    idx.probes.push(indexEntry);
    if (idx.probes.length > MAX_PROBE_RECORDS) {
      idx.probes = idx.probes.slice(-MAX_PROBE_RECORDS);
    }
    writeJsonAtomic(idxPath, idx);
  }, { label: 'probes' });

  const probeLedgerPath = path.join(runDirAbs, 'probe-ledger.tsv');
  const roundNum = Number.isInteger(probeCtx.last_iteration)
    ? probeCtx.last_iteration
    : (Number(probeCtx.evaluations_count) || 0);
  const changeKind = opts.changeKind ? String(opts.changeKind).trim() : 'isolated-probe';
  withFileLock(`${probeLedgerPath}.lock`, () => {
    if (!fs.existsSync(probeLedgerPath)) {
      fs.writeFileSync(
        probeLedgerPath,
        'timestamp\tround\tproblem_id\tworker\taxis\tchange_kind\tmetric\tstatus\twhat\treason\n',
        'utf8'
      );
    }
    appendTsvRow(probeLedgerPath, [
      nowIso,
      roundNum,
      resultRecord.problem_id || '-',
      '-',
      resultRecord.axis || '-',
      changeKind,
      parsedJson && typeof parsedJson.metric === 'number' ? parsedJson.metric : '-',
      status,
      sanitizeTsvCell(`probe:${slug}`),
      sanitizeTsvCell(summary || status),
    ]);
  }, { label: 'probe-ledger' });

  return {
    exitCode: dirtyMutation || resultFileErr ? 3 : (ok ? 0 : 1),
    payload: {
      ok,
      status,
      ...(dirtyMutation ? { reason: 'probe_dirty_mutation', dirty_tracked: dirtyTracked, dirty_untracked: dirtyUntracked } : {}),
      ...(resultFileErr ? { reason: 'probe_result_file_rejected', error: resultFileErr } : {}),
      probe: resultRecord,
      result_path: resultPath,
      index_path: idxPath,
    },
  };
}

export function runIsolatedProbe(manifest, runDirAbs, opts, deps = {}) {
  return executeProbeCore(manifest, runDirAbs, opts, deps);
}

export function runStandaloneProbe(probeCtx, runDirAbs, opts, deps = {}) {
  return executeProbeCore(probeCtx, runDirAbs, opts, deps);
}
