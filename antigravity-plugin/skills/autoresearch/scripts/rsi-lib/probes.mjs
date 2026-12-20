import fs from 'node:fs';
import path from 'node:path';
import { toPosix, withFileLock, writeJsonAtomic } from './locks.mjs';
import { isProtectedEvalPath, REPAIR_PATCH_REL_RE } from './stones.mjs';

export const PROBES_DIR_NAME = 'probes';
export const PROBES_INDEX_FILE = 'index.json';
export const MAX_PROBE_RECORDS = 50;
export const PROBE_OUTPUT_MAX_BYTES = 65536;
export const PROBE_DIGEST_MAX_CHARS = 600;

const PROBE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/i;
const PROBE_CONTROL_PLANE_RE = /(?:^|\/)(?:rsi-manifest\.json|guard-margins\.jsonl|guard-margin-drift\.json|pareto-frontier\.json|holdout-ledger\.json|LEARNINGS\.utility\.json|index\.json|[^/]+\.result\.json)$/i;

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

export function screenProbeCommand(cmd, manifest, deps) {
  const { screenCommandJs, matchesHoldout, extractCommandFileRefs } = deps;
  const raw = String(cmd || '').trim();
  if (!raw) return { ok: false, reason: 'empty-probe-command' };
  if (typeof screenCommandJs === 'function') {
    const jsRes = screenCommandJs(raw);
    if (!jsRes.ok) return { ok: false, reason: `unsafe-command:${jsRes.reason}` };
  }
  const rawRefs = typeof extractCommandFileRefs === 'function' ? extractCommandFileRefs(raw, manifest.repo_root) : [];
  const refs = Array.isArray(rawRefs)
    ? rawRefs
    : [...(Array.isArray(rawRefs?.repoFiles) ? rawRefs.repoFiles : []), ...(Array.isArray(rawRefs?.externalFiles) ? rawRefs.externalFiles : [])];
  const holdoutPatterns = Array.isArray(manifest.holdout_patterns) ? manifest.holdout_patterns : [];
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

export function runIsolatedProbe(manifest, runDirAbs, opts, deps) {
  const {
    screenCommandJs,
    matchesHoldout,
    extractCommandFileRefs,
    gitStatusPorcelain,
    runShellCmd,
    tryExtractBalancedJson,
    appendTsvRow,
    sanitizeTsvCell,
  } = deps;

  if (manifest.status === 'closed' || manifest.closed_at) {
    return {
      exitCode: 3,
      payload: { ok: false, reason: 'run_already_closed', error: 'Cannot run probe on a closed RSI run.' },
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
  const screen = screenProbeCommand(cmd, manifest, { screenCommandJs, matchesHoldout, extractCommandFileRefs });
  if (!screen.ok) {
    return {
      exitCode: 3,
      payload: { ok: false, reason: 'probe_cmd_denied', error: `Refused probe command (${screen.reason})` },
    };
  }

  const timeoutRaw = opts.timeout !== undefined ? Number(opts.timeout) : 30;
  const timeoutSec = Number.isFinite(timeoutRaw) ? Math.min(120, Math.max(1, Math.floor(timeoutRaw))) : 30;
  const runDirRel = toPosix(manifest.run_dir);
  const allowedUntrackedPrefix = `${runDirRel}/${PROBES_DIR_NAME}/`;

  const preStatus = gitStatusPorcelain(manifest.repo_root);
  const preTracked = normalizeGitFileList(preStatus.trackedChanged);
  const preUntracked = normalizeGitFileList(preStatus.untracked);

  const probesDir = probesDirForRun(runDirAbs);
  fs.mkdirSync(probesDir, { recursive: true });

  const t0 = Date.now();
  const res = runShellCmd(cmd, manifest.repo_root, timeoutSec);
  const elapsedMs = Date.now() - t0;

  const postStatus = gitStatusPorcelain(manifest.repo_root);
  const postTracked = normalizeGitFileList(postStatus.trackedChanged);
  const postUntracked = normalizeGitFileList(postStatus.untracked);

  const dirtyTracked = [];
  for (const f of postTracked) {
    if (!preTracked.has(f)) dirtyTracked.push(f);
  }
  const dirtyUntracked = [];
  for (const f of postUntracked) {
    if (!preUntracked.has(f) && !f.startsWith(allowedUntrackedPrefix)) {
      dirtyUntracked.push(f);
    }
  }
  const dirtyMutation = dirtyTracked.length > 0 || dirtyUntracked.length > 0;

  const rawStdout = String(res.stdout || '').slice(0, PROBE_OUTPUT_MAX_BYTES);
  const rawStderr = String(res.stderr || '').slice(0, PROBE_OUTPUT_MAX_BYTES);
  const parsedJson = typeof tryExtractBalancedJson === 'function' ? tryExtractBalancedJson(rawStdout) : null;
  let summary = '';
  if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
    if (typeof parsedJson.summary === 'string' && parsedJson.summary.trim()) {
      summary = parsedJson.summary.trim();
    } else {
      summary = JSON.stringify(parsedJson);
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
    base_sha: String(manifest.incumbent?.sha || manifest.baseline_sha || '').slice(0, 12).toLowerCase() || null,
    axis: opts.axis ? String(opts.axis).trim() : null,
    problem_id: opts.problemId ? String(opts.problemId).trim() : null,
    note: opts.note ? String(opts.note).trim().slice(0, 240) : null,
    summary,
    parsed: parsedJson && typeof parsedJson === 'object' ? parsedJson : null,
    stdout_tail: rawStdout.slice(-400),
    stderr_tail: rawStderr.slice(-400),
    ...(dirtyMutation ? { dirty_tracked: dirtyTracked, dirty_untracked: dirtyUntracked } : {}),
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
  if (!fs.existsSync(probeLedgerPath)) {
    fs.writeFileSync(
      probeLedgerPath,
      'timestamp\tround\tproblem_id\tworker\taxis\tchange_kind\tmetric\tstatus\twhat\treason\n',
      'utf8'
    );
  }
  const roundNum = Number.isInteger(manifest.last_iteration) ? manifest.last_iteration : (Number(manifest.evaluations_count) || 0);
  appendTsvRow(probeLedgerPath, [
    nowIso,
    roundNum,
    resultRecord.problem_id || '-',
    '-',
    resultRecord.axis || '-',
    'isolated-probe',
    parsedJson && typeof parsedJson.metric === 'number' ? parsedJson.metric : '-',
    status,
    sanitizeTsvCell(`probe:${slug}`),
    sanitizeTsvCell(summary || status),
  ]);

  return {
    exitCode: dirtyMutation ? 3 : (ok ? 0 : 1),
    payload: {
      ok,
      status,
      ...(dirtyMutation ? { reason: 'probe_dirty_mutation', dirty_tracked: dirtyTracked, dirty_untracked: dirtyUntracked } : {}),
      probe: resultRecord,
      result_path: resultPath,
      index_path: idxPath,
    },
  };
}
