import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { realpathSafe, toPosix, writeFileAtomic } from './locks.mjs';
import { isProtectedEvalPath, REPAIR_PATCH_REL_RE } from './stones.mjs';
import {
  ALL_CONTROL_PLANE_BASENAMES,
  validateOutPath,
  VIEWER_EXTRA_DENY_RE,
} from './eval-audit.mjs';
import {
  attestPathForRun,
  buildSanitizedSubprocessEnv,
  readTsvInfo,
  verifyAttestation,
} from './attest.mjs';
import { loadStageLedger } from './stage-holdout.mjs';
import { PARETO_FRONTIER_FILE } from './pareto.mjs';

export const VIEWER_DEFAULT_FILENAME = 'lineage.html';
export const VIEWER_DEFAULT_MAX_DIFF_CHARS = 100000;
export const VIEWER_MAX_DIFF_BATCH_PATHS = 64;
export const VIEWER_MAX_DIFF_BATCH_ARGV_BYTES = 32768;
export const VIEWER_MAX_SVG_NODES = 200;
export const VIEWER_MAX_TABLE_ROWS = 500;
export const VIEWER_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:;";
const REPAIRS_DIR_RE = /(?:^|\/)repairs(?:\/|$)/i;
const SAFE_SHA_RE = /^[0-9a-f]{4,64}$/i;
const ALL_CONTROL_PLANE_BASENAME_SET = new Set(ALL_CONTROL_PLANE_BASENAMES);
const MAX_SYMLINK_HOPS = 16;

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildProtectedKeySet(manifest) {
  const set = new Set();
  const ph = manifest?.protected_hashes;
  if (ph && typeof ph === 'object' && !Array.isArray(ph)) {
    for (const k of Object.keys(ph)) {
      const norm = toPosix(k);
      if (norm) set.add(norm);
    }
  }
  return set;
}

export function isViewerExcludedPath(rel, manifest, matchesHoldout, protectedKeySet = null) {
  const norm = toPosix(rel);
  if (!norm) return true;
  const pSet = protectedKeySet || buildProtectedKeySet(manifest);
  if (pSet.has(norm)) return true;
  const holdoutPatterns = Array.isArray(manifest?.holdout_patterns) ? manifest.holdout_patterns : [];
  if (holdoutPatterns.length > 0 && typeof matchesHoldout === 'function' && matchesHoldout(norm, holdoutPatterns)) {
    return true;
  }
  if (isProtectedEvalPath(norm, matchesHoldout)) return true;
  if (REPAIR_PATCH_REL_RE.test(norm) || REPAIRS_DIR_RE.test(norm)) return true;
  if (ALL_CONTROL_PLANE_BASENAME_SET.has(path.posix.basename(norm))) return true;
  return false;
}

function isInsideRoot(repoReal, absPath) {
  const rel = toPosix(path.relative(repoReal, absPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveSymlinkChainInsideRepo(repoReal, candidateAbs) {
  // Walk component by component from filesystem root (or deepest existing ancestor)
  // so both existing and dangling symlinks (leaf or ancestor) are followed and checked.
  const abs = path.resolve(candidateAbs);
  const parts = [];
  let cur = abs;
  while (true) {
    const parent = path.dirname(cur);
    if (!parent || parent === cur) {
      parts.unshift(cur);
      break;
    }
    parts.unshift(path.basename(cur));
    cur = parent;
  }

  let resolved = parts[0];
  for (let i = 1; i < parts.length; i++) {
    let target = path.join(resolved, parts[i]);
    for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
      let lst;
      try {
        lst = fs.lstatSync(target);
      } catch {
        break;
      }
      if (!lst.isSymbolicLink()) break;
      let linkVal;
      try {
        linkVal = fs.readlinkSync(target);
      } catch {
        return { ok: false, reason: 'out_path_symlink_unreadable', error: '--out symlink cannot be read' };
      }
      const nextAbs = path.isAbsolute(linkVal)
        ? path.resolve(linkVal)
        : path.resolve(path.dirname(target), linkVal);
      const nextReal = realpathSafe(nextAbs);
      // Only enforce repo containment once we are under repoReal (or on the candidate itself / its parent inside repo).
      const targetRealDir = realpathSafe(path.dirname(target));
      const underRepo = isInsideRoot(repoReal, targetRealDir) || targetRealDir === repoReal || i === parts.length - 1;
      if (underRepo && !isInsideRoot(repoReal, nextReal) && nextReal !== repoReal) {
        return { ok: false, reason: 'out_path_outside_repo', error: '--out symlink resolves outside git repo root' };
      }
      if (hop === MAX_SYMLINK_HOPS - 1) {
        return { ok: false, reason: 'out_path_symlink_loop', error: '--out symlink chain exceeds hop limit' };
      }
      target = nextAbs;
    }
    resolved = target;
  }
  return { ok: true, resolvedAbs: path.resolve(resolved) };
}

export function validateViewerOutPath(repoRoot, outPath, manifest, matchesHoldout) {
  const repoReal = realpathSafe(repoRoot);
  const candidateAbs = path.isAbsolute(outPath) ? path.resolve(outPath) : path.resolve(repoRoot, outPath);
  const symCheck = resolveSymlinkChainInsideRepo(repoReal, candidateAbs);
  if (!symCheck.ok) return symCheck;
  const holdoutPatterns = Array.isArray(manifest?.holdout_patterns) ? manifest.holdout_patterns : [];
  const normProtected = {};
  if (manifest?.protected_hashes && typeof manifest.protected_hashes === 'object' && !Array.isArray(manifest.protected_hashes)) {
    for (const [k, v] of Object.entries(manifest.protected_hashes)) {
      const nk = toPosix(k);
      if (nk) normProtected[nk] = v;
    }
  }
  return validateOutPath(repoRoot, symCheck.resolvedAbs, holdoutPatterns, matchesHoldout, {
    allowedExts: ['.html', '.htm'],
    protectedHashes: normProtected,
    denyAllControlPlane: true,
    extraDenyRe: VIEWER_EXTRA_DENY_RE,
  });
}

export function chunkPathsForGitDiff(paths, baseArgsBytes = 0, opts = {}) {
  const maxPaths = Math.max(1, Number(opts.maxPaths ?? VIEWER_MAX_DIFF_BATCH_PATHS));
  const maxArgvBytes = Math.max(1024, Number(opts.maxArgvBytes ?? VIEWER_MAX_DIFF_BATCH_ARGV_BYTES));
  const usableBudget = Math.max(512, maxArgvBytes - Math.max(0, Number(baseArgsBytes) || 0));
  const batches = [];
  let cur = [];
  let curBytes = 0;
  for (const p of paths) {
    const pBytes = Buffer.byteLength(p, 'utf8') + 1;
    if (cur.length > 0 && (cur.length >= maxPaths || curBytes + pBytes > usableBudget)) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(p);
    curBytes += pBytes;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

export function collectCumulativeDiff(repoRoot, manifest, matchesHoldout, maxDiffChars = VIEWER_DEFAULT_MAX_DIFF_CHARS) {
  const baselineSha = String(manifest?.baseline_sha || manifest?.baseline?.sha || '').trim();
  const incumbentSha = String(manifest?.incumbent?.sha || baselineSha || '').trim();
  const empty = {
    baseline_sha: baselineSha || null,
    incumbent_sha: incumbentSha || null,
    total_changed_paths: 0,
    safe_path_count: 0,
    redacted_path_count: 0,
    batch_count: 0,
    diffed_batch_count: 0,
    diff_chars: 0,
    max_diff_chars: maxDiffChars,
    truncated: false,
    diff_text: '',
    diff_error: null,
    skipped_reason: null,
  };

  if (!baselineSha || !incumbentSha) {
    return { ...empty, skipped_reason: 'missing_shas' };
  }
  if (!SAFE_SHA_RE.test(baselineSha) || !SAFE_SHA_RE.test(incumbentSha)) {
    return { ...empty, skipped_reason: 'invalid_sha_format' };
  }
  if (baselineSha === incumbentSha) {
    return { ...empty, skipped_reason: 'baseline_equals_incumbent' };
  }

  const sanitizedEnv = buildSanitizedSubprocessEnv(process.env);
  const range = `${baselineSha}..${incumbentSha}`;
  const nameRes = spawnSync('git', ['diff', '--name-only', '--no-renames', '-z', range], {
    cwd: repoRoot,
    encoding: 'buffer',
    maxBuffer: 20 * 1024 * 1024,
    env: sanitizedEnv,
  });
  if (nameRes.error || nameRes.status !== 0) {
    const errText = nameRes.error
      ? nameRes.error.message
      : (nameRes.stderr ? nameRes.stderr.toString('utf8').trim() : 'git diff --name-only failed');
    return { ...empty, diff_error: errText.slice(0, 300), skipped_reason: 'git_diff_failed' };
  }

  const buf = nameRes.stdout || Buffer.alloc(0);
  const rawPaths = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      if (i > start) rawPaths.push(buf.subarray(start, i).toString('utf8'));
      start = i + 1;
    }
  }
  if (start < buf.length) rawPaths.push(buf.subarray(start).toString('utf8'));

  const protectedKeySet = buildProtectedKeySet(manifest);
  const safePaths = [];
  let redactedCount = 0;
  for (const rawRel of rawPaths) {
    if (isViewerExcludedPath(rawRel, manifest, matchesHoldout, protectedKeySet)) {
      redactedCount += 1;
    } else {
      safePaths.push(rawRel);
    }
  }

  if (safePaths.length === 0) {
    return {
      ...empty,
      total_changed_paths: rawPaths.length,
      redacted_path_count: redactedCount,
      skipped_reason: rawPaths.length === 0 ? 'no_changes' : 'all_paths_redacted',
    };
  }

  if (maxDiffChars <= 0) {
    return {
      ...empty,
      total_changed_paths: rawPaths.length,
      safe_path_count: safePaths.length,
      redacted_path_count: redactedCount,
      truncated: true,
      skipped_reason: 'max_diff_chars_zero',
    };
  }

  const baseArgs = ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', range, '--'];
  const baseArgsBytes = baseArgs.reduce((acc, a) => acc + Buffer.byteLength(a, 'utf8') + 1, 4);
  const batches = chunkPathsForGitDiff(safePaths, baseArgsBytes);

  let diffText = '';
  let truncated = false;
  let diffedBatchCount = 0;
  let diffError = null;
  for (const batch of batches) {
    if (diffText.length >= maxDiffChars) {
      truncated = true;
      break;
    }
    const dRes = spawnSync('git', [...baseArgs, ...batch], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      env: sanitizedEnv,
    });
    diffedBatchCount += 1;
    if (dRes.error || dRes.status !== 0) {
      const errText = dRes.error
        ? dRes.error.message
        : String(dRes.stderr || 'git diff batch failed').trim();
      diffError = errText.slice(0, 300);
      break;
    }
    const chunk = dRes.stdout || '';
    if (diffText.length + chunk.length > maxDiffChars) {
      diffText += chunk.slice(0, maxDiffChars - diffText.length);
      truncated = true;
      break;
    }
    diffText += chunk;
  }

  return {
    baseline_sha: baselineSha,
    incumbent_sha: incumbentSha,
    total_changed_paths: rawPaths.length,
    safe_path_count: safePaths.length,
    redacted_path_count: redactedCount,
    batch_count: batches.length,
    diffed_batch_count: diffedBatchCount,
    diff_chars: diffText.length,
    max_diff_chars: maxDiffChars,
    truncated,
    diff_text: diffText,
    diff_error: diffError,
    skipped_reason: null,
  };
}

function readAttestRowsSafe(runDirAbs) {
  const fp = attestPathForRun(runDirAbs);
  if (!fs.existsSync(fp)) return [];
  const rows = [];
  let raw = '';
  try {
    raw = fs.readFileSync(fp, 'utf8');
  } catch {
    return [];
  }
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rows.push(parsed);
    } catch {
      // Malformed line is surfaced by verifyAttestation banner.
    }
  }
  return rows;
}

function parseFiniteNum(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t || t === '-') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function normalizeShaShort(sha) {
  const s = String(sha || '').trim();
  if (!s || s === '-' || s === 'none') return null;
  return s.slice(0, 12);
}

function buildLineageRows(manifest, runDirAbs) {
  const tsvInfo = readTsvInfo(path.join(runDirAbs, 'rsi-results.tsv'));
  const attestRows = readAttestRowsSafe(runDirAbs);
  const legacyPrefixRows = Number.isInteger(manifest?.attest_legacy_prefix_rows)
    ? manifest.attest_legacy_prefix_rows
    : Math.max(0, tsvInfo.dataRows.length - attestRows.length);

  const count = Math.max(tsvInfo.dataRows.length, legacyPrefixRows + attestRows.length);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const tRow = tsvInfo.dataRows[i] || null;
    const aIdx = i - legacyPrefixRows;
    const aRow = (aIdx >= 0 && aIdx < attestRows.length) ? attestRows[aIdx] : null;
    const cols = tRow?.cols || [];
    const status = String(aRow?.status ?? cols[8] ?? 'unknown').trim() || 'unknown';
    const commitSha = aRow?.commit_sha ?? ((cols[2] && cols[2] !== '-') ? cols[2].trim() : null);
    const parentSha = aRow?.parent_sha ?? null;
    const iterRaw = aRow?.iteration ?? parseFiniteNum(cols[0]);
    rows.push({
      index: i,
      iteration: iterRaw !== null && iterRaw !== undefined ? iterRaw : i,
      ts: String(aRow?.ts ?? cols[1] ?? '').trim(),
      commit_sha: commitSha ? String(commitSha).trim() : null,
      parent_sha: parentSha ? String(parentSha).trim() : null,
      from_sha: aRow?.from_sha ? String(aRow.from_sha).trim() : null,
      rubric_epoch: Number(aRow?.rubric_epoch ?? 1) || 1,
      metric: aRow ? parseFiniteNum(aRow.metric) : parseFiniteNum(cols[3]),
      delta: String(cols[4] ?? '').trim(),
      status,
      description: String(cols[9] ?? '').trim(),
      env_drift_keys: Array.isArray(aRow?.env_drift_keys) ? aRow.env_drift_keys.map(String) : [],
      evaluator_config_drift: Boolean(aRow?.evaluator_config_drift),
      evaluator_config_drift_reason: aRow?.evaluator_config_drift_reason ? String(aRow.evaluator_config_drift_reason) : null,
      dataset_fp_mode: aRow?.dataset_fp_mode ? String(aRow.dataset_fp_mode) : null,
      attested: Boolean(aRow),
    });
  }
  return rows;
}

const ACCEPTED_STATUSES = new Set(['baseline', 'keep', 'amend', 'pareto-promote']);

function classifyNodeKind(status) {
  if (status === 'baseline') return 'baseline';
  if (status === 'amend') return 'amend';
  if (status === 'pareto-promote') return 'promote';
  if (status === 'keep') return 'keep';
  if (status === 'pareto-tradeoff') return 'tradeoff';
  return 'rejected';
}

function buildTreeLayout(rows, incumbentSha) {
  const truncated = rows.length > VIEWER_MAX_SVG_NODES;
  const shown = truncated ? rows.slice(rows.length - VIEWER_MAX_SVG_NODES) : rows;
  const shaToNodeIdx = new Map();
  let lastAcceptedIdx = -1;
  const nodes = [];
  const edges = [];

  for (let i = 0; i < shown.length; i++) {
    const r = shown[i];
    const kind = classifyNodeKind(r.status);
    let parentIdx = -1;
    const pShort = normalizeShaShort(r.parent_sha);
    if (pShort && shaToNodeIdx.has(pShort)) {
      parentIdx = shaToNodeIdx.get(pShort);
    } else if (lastAcceptedIdx >= 0 && r.status !== 'baseline') {
      parentIdx = lastAcceptedIdx;
    }

    const depth = parentIdx >= 0 ? nodes[parentIdx].depth + 1 : 0;
    const cShort = normalizeShaShort(r.commit_sha);
    const isIncumbent = Boolean(
      incumbentSha && cShort && normalizeShaShort(incumbentSha) === cShort && ACCEPTED_STATUSES.has(r.status)
    );
    nodes.push({
      idx: i,
      row: r,
      kind,
      depth,
      parentIdx,
      shaShort: cShort,
      isIncumbent,
      x: 0,
      y: 0,
    });
    if (parentIdx >= 0) {
      edges.push({ from: parentIdx, to: i, kind });
    }
    if (cShort && (ACCEPTED_STATUSES.has(r.status) || r.status === 'pareto-tradeoff')) {
      if (ACCEPTED_STATUSES.has(r.status) || !shaToNodeIdx.has(cShort)) {
        shaToNodeIdx.set(cShort, i);
      }
    }
    if (ACCEPTED_STATUSES.has(r.status)) {
      lastAcceptedIdx = i;
    }
  }

  // Group by depth column for deterministic DAG readability.
  const colCounts = new Map();
  let maxDepth = 0;
  let maxColLen = 1;
  for (const n of nodes) {
    const lane = colCounts.get(n.depth) || 0;
    colCounts.set(n.depth, lane + 1);
    n.lane = lane;
    if (n.depth > maxDepth) maxDepth = n.depth;
    if (lane + 1 > maxColLen) maxColLen = lane + 1;
  }

  const colW = 152;
  const rowH = 74;
  const padX = 24;
  const padY = 28;
  const nodeW = 122;
  const nodeH = 48;
  for (const n of nodes) {
    n.x = padX + n.depth * colW;
    n.y = padY + n.lane * rowH;
  }
  const width = Math.max(420, padX * 2 + (maxDepth + 1) * colW - (colW - nodeW));
  const height = Math.max(120, padY * 2 + maxColLen * rowH - (rowH - nodeH));
  return { nodes, edges, width, height, nodeW, nodeH, truncated, omitted: rows.length - shown.length };
}

function renderLineageSvg(rows, incumbentSha) {
  if (rows.length === 0) {
    return '<div class="empty">No evaluation rows recorded yet.</div>';
  }
  const layout = buildTreeLayout(rows, incumbentSha);
  const { nodes, edges, width, height, nodeW, nodeH } = layout;
  const parts = [];
  if (layout.truncated) {
    parts.push(`<p class="muted">Showing latest ${nodes.length} of ${rows.length} rows (${layout.omitted} earlier omitted from SVG).</p>`);
  }
  parts.push(`<div class="svg-wrap"><svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Lineage tree">`);
  parts.push('<defs><marker id="arr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,1 L7,4 L0,7 z" class="edge-arrow"/></marker></defs>');

  for (const e of edges) {
    const a = nodes[e.from];
    const b = nodes[e.to];
    const x1 = a.x + nodeW;
    const y1 = a.y + nodeH / 2;
    const x2 = b.x;
    const y2 = b.y + nodeH / 2;
    const mx = (x1 + x2) / 2;
    const cls = e.kind === 'rejected' ? 'edge edge-dashed' : (e.kind === 'tradeoff' ? 'edge edge-tradeoff' : 'edge edge-solid');
    parts.push(`<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}" class="${cls}" marker-end="url(#arr)"/>`);
  }

  for (const n of nodes) {
    const r = n.row;
    const metricLabel = r.metric !== null ? r.metric.toFixed(4) : '—';
    const shaLabel = n.shaShort ? n.shaShort.slice(0, 7) : 'no-sha';
    const titleBits = [
      `iter ${r.iteration} (${r.status})`,
      `epoch E${r.rubric_epoch}`,
      `metric: ${r.metric !== null ? r.metric : 'n/a'}`,
      `commit: ${r.commit_sha || 'none'}`,
      `parent: ${r.parent_sha || 'none'}`,
    ];
    if (r.env_drift_keys.length > 0) titleBits.push(`env_drift: ${r.env_drift_keys.join(', ')}`);
    if (r.evaluator_config_drift) titleBits.push(`config_drift: ${r.evaluator_config_drift_reason || 'yes'}`);
    const cls = `node node-${n.kind}${n.isIncumbent ? ' node-incumbent' : ''}`;
    parts.push(`<g class="${cls}">`);
    parts.push(`<title>${escapeHtml(titleBits.join(' | '))}</title>`);
    parts.push(`<rect x="${n.x}" y="${n.y}" width="${nodeW}" height="${nodeH}" rx="7" ry="7"/>`);
    parts.push(`<text x="${n.x + 8}" y="${n.y + 17}" class="node-title">${escapeHtml(`#${r.iteration} ${r.status.slice(0, 12)}`)}</text>`);
    parts.push(`<text x="${n.x + 8}" y="${n.y + 33}" class="node-sub">${escapeHtml(`${metricLabel} · ${shaLabel}`)}</text>`);
    parts.push(`<text x="${n.x + nodeW - 8}" y="${n.y + 15}" text-anchor="end" class="node-epoch">${escapeHtml(`E${r.rubric_epoch}`)}</text>`);
    if (r.env_drift_keys.length > 0) {
      parts.push(`<polygon points="${n.x + nodeW - 14},${n.y + 42} ${n.x + nodeW - 8},${n.y + 31} ${n.x + nodeW - 2},${n.y + 42}" class="drift-tri"/>`);
    }
    if (r.evaluator_config_drift) {
      parts.push(`<circle cx="${n.x + nodeW - 22}" cy="${n.y + 37}" r="4" class="cfg-dot"/>`);
    }
    parts.push('</g>');
  }

  parts.push('</svg></div>');
  return parts.join('\n');
}

function renderScoreTrajectorySvg(rows, direction) {
  const pts = rows.filter((r) => r.metric !== null);
  if (pts.length === 0) {
    return '<div class="empty">No numeric metric observations recorded yet.</div>';
  }
  const width = 760;
  const height = 240;
  const padL = 62;
  const padR = 24;
  const padT = 32;
  const padB = 34;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const vals = pts.map((p) => p.metric);
  let minV = Math.min(...vals);
  let maxV = Math.max(...vals);
  if (Math.abs(maxV - minV) < 1e-12) {
    const pad = Math.max(1, Math.abs(minV) * 0.1);
    minV -= pad;
    maxV += pad;
  } else {
    const pad = (maxV - minV) * 0.08;
    minV -= pad;
    maxV += pad;
  }

  const xOf = (idx) => (pts.length === 1 ? padL + plotW / 2 : padL + (idx / (pts.length - 1)) * plotW);
  const yOf = (v) => padT + plotH - ((v - minV) / (maxV - minV)) * plotH;

  const parts = [`<div class="svg-wrap"><svg viewBox="0 0 ${width} ${height}" width="100%" class="chart-svg" role="img" aria-label="Score trajectory">`];
  const dirLabel = direction === 'lower_is_better' ? 'lower is better' : 'higher is better';
  parts.push(`<text x="${padL}" y="16" class="axis-label">${escapeHtml(`Metric trajectory (${dirLabel})`)}</text>`);

  // Horizontal grid lines
  for (let g = 0; g <= 4; g++) {
    const v = minV + ((maxV - minV) * g) / 4;
    const y = yOf(v);
    parts.push(`<line x1="${padL}" y1="${y.toFixed(1)}" x2="${width - padR}" y2="${y.toFixed(1)}" class="grid-line"/>`);
    parts.push(`<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="axis-tick">${escapeHtml(v.toFixed(3))}</text>`);
  }

  // Epoch change and env_drift vertical markers
  let prevEpoch = pts[0].rubric_epoch;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const x = xOf(i);
    if (i > 0 && p.rubric_epoch !== prevEpoch) {
      parts.push(`<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + plotH}" class="epoch-line"/>`);
      parts.push(`<text x="${(x + 3).toFixed(1)}" y="${padT + 11}" class="epoch-tag">${escapeHtml(`E${p.rubric_epoch}`)}</text>`);
      prevEpoch = p.rubric_epoch;
    }
    if (p.env_drift_keys.length > 0) {
      parts.push(`<g class="drift-marker"><title>${escapeHtml(`Row #${p.iteration} env drift: ${p.env_drift_keys.join(', ')}`)}</title>`);
      parts.push(`<line x1="${x.toFixed(1)}" y1="${padT - 8}" x2="${x.toFixed(1)}" y2="${padT + plotH}" class="drift-line"/>`);
      parts.push(`<polygon points="${(x - 5).toFixed(1)},${padT - 2} ${x.toFixed(1)},${padT - 10} ${(x + 5).toFixed(1)},${padT - 2}" class="drift-tri"/>`);
      parts.push(`<text x="${x.toFixed(1)}" y="${padT - 13}" text-anchor="middle" class="drift-label">D</text></g>`);
    }
  }

  // Accepted path polyline
  const accCoords = [];
  for (let i = 0; i < pts.length; i++) {
    if (ACCEPTED_STATUSES.has(pts[i].status)) {
      accCoords.push(`${xOf(i).toFixed(1)},${yOf(pts[i].metric).toFixed(1)}`);
    }
  }
  if (accCoords.length >= 2) {
    parts.push(`<polyline points="${accCoords.join(' ')}" class="traj-line"/>`);
  }

  // Data points
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const kind = classifyNodeKind(p.status);
    const x = xOf(i).toFixed(1);
    const y = yOf(p.metric).toFixed(1);
    const tip = `#${p.iteration} ${p.status} | metric=${p.metric} | E${p.rubric_epoch}`
      + (p.env_drift_keys.length > 0 ? ` | drift: ${p.env_drift_keys.join(', ')}` : '');
    parts.push(`<circle cx="${x}" cy="${y}" r="${kind === 'rejected' ? 3.5 : 4.5}" class="pt pt-${kind}"><title>${escapeHtml(tip)}</title></circle>`);
  }

  // X-axis endpoints
  parts.push(`<text x="${padL}" y="${height - 10}" class="axis-tick">${escapeHtml(`#${pts[0].iteration}`)}</text>`);
  if (pts.length > 1) {
    parts.push(`<text x="${width - padR}" y="${height - 10}" text-anchor="end" class="axis-tick">${escapeHtml(`#${pts[pts.length - 1].iteration}`)}</text>`);
  }
  parts.push('</svg></div>');
  return parts.join('\n');
}

function renderDiffHtml(diffInfo) {
  const metaBits = [];
  if (diffInfo.baseline_sha && diffInfo.incumbent_sha) {
    metaBits.push(`<span>Range: <code>${escapeHtml(diffInfo.baseline_sha.slice(0, 12))}..${escapeHtml(diffInfo.incumbent_sha.slice(0, 12))}</code></span>`);
  }
  metaBits.push(`<span>Changed: <strong>${diffInfo.total_changed_paths}</strong></span>`);
  metaBits.push(`<span>Shown paths: <strong>${diffInfo.safe_path_count}</strong></span>`);
  metaBits.push(`<span>Redacted paths: <strong>${diffInfo.redacted_path_count}</strong></span>`);
  metaBits.push(`<span>Batches: <strong>${diffInfo.diffed_batch_count}/${diffInfo.batch_count}</strong></span>`);
  if (diffInfo.truncated) {
    metaBits.push(`<span class="pill pill-warn">${escapeHtml(`truncated at ${diffInfo.diff_chars} / ${diffInfo.max_diff_chars} chars`)}</span>`);
  }
  const metaBar = `<div class="meta-strip">${metaBits.join('')}</div>`;
  if (diffInfo.diff_error) {
    return `${metaBar}<div class="banner banner-warn">Diff unavailable: ${escapeHtml(diffInfo.diff_error)}</div>`;
  }
  if (!diffInfo.diff_text) {
    const reason = diffInfo.skipped_reason === 'all_paths_redacted'
      ? 'All changed paths were redacted by holdout/protected/control-plane/repair policies.'
      : `No diff displayed (${diffInfo.skipped_reason || 'empty'}).`;
    return `${metaBar}<div class="empty">${escapeHtml(reason)}</div>`;
  }
  const lines = diffInfo.diff_text.split('\n');
  const rendered = lines.map((line) => {
    const esc = escapeHtml(line);
    if (line.startsWith('diff --git ') || line.startsWith('+++ ') || line.startsWith('--- ')) {
      return `<span class="dl dl-hdr">${esc}</span>`;
    }
    if (line.startsWith('@@ ')) return `<span class="dl dl-hunk">${esc}</span>`;
    if (line.startsWith('+')) return `<span class="dl dl-add">${esc}</span>`;
    if (line.startsWith('-')) return `<span class="dl dl-del">${esc}</span>`;
    return `<span class="dl">${esc}</span>`;
  }).join('\n');
  return `${metaBar}<pre class="diff">${rendered}</pre>`;
}

function readStagesSafe(runDirAbs, runDirLabel) {
  const fp = path.join(runDirAbs, 'stage-ledger.json');
  if (!fs.existsSync(fp)) return [];
  try {
    const { ledger } = loadStageLedger(fp, runDirLabel || '');
    return Array.isArray(ledger.stages) ? ledger.stages : [];
  } catch {
    return [];
  }
}

function readParetoSafe(runDirAbs) {
  const fp = path.join(runDirAbs, PARETO_FRONTIER_FILE);
  if (!fs.existsSync(fp)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.points)) return parsed.points;
    if (Array.isArray(parsed?.entries)) return parsed.entries;
    if (Array.isArray(parsed?.frontier)) return parsed.frontier;
    return [];
  } catch {
    return [];
  }
}

function renderHtmlDocument({ manifest, attest, rows, diffInfo, stages, paretoEntries, generatedAt }) {
  const moduleName = String(manifest?.module || 'module');
  const direction = manifest?.direction === 'lower_is_better' ? 'lower_is_better' : 'higher_is_better';
  const metricName = String(manifest?.metric || 'metric');
  const incSha = manifest?.incumbent?.sha || null;
  const incMetric = parseFiniteNum(manifest?.incumbent?.metric);
  const baseMetric = parseFiniteNum(manifest?.baseline?.metric);
  const delta = (incMetric !== null && baseMetric !== null) ? (incMetric - baseMetric) : null;
  const allDriftKeys = Array.isArray(attest?.all_env_drift_keys)
    ? attest.all_env_drift_keys
    : (Array.isArray(attest?.env_drift_keys) ? attest.env_drift_keys : []);

  let bannerClass = 'banner-ok';
  let bannerText = `Attestation: ${attest.code || attest.status}`;
  if (!attest.ok) {
    bannerClass = 'banner-danger';
    const rawErr = String(attest.error || 'attestation verification failed');
    const safeErr = rawErr.replace(/^(Malformed JSONL on line \d+ of [^:]+):.*$/s, '$1');
    bannerText = `TAMPER ALERT: ${attest.code} — ${safeErr}`;
  } else if (attest.code === 'legacy_unattested' || attest.code === 'valid_with_legacy_prefix') {
    bannerClass = 'banner-warn';
    bannerText = `Attestation: ${attest.code} (${attest.row_count || 0} attested, ${attest.legacy_prefix_rows || 0} legacy prefix rows)`;
  } else {
    bannerText = `Attestation: valid (${attest.row_count || 0} rows, HMAC ${attest.hmac_enabled ? 'enabled' : 'disabled'})`;
  }

  const holdoutResult = manifest?.holdout_result && typeof manifest.holdout_result === 'object'
    ? manifest.holdout_result
    : null;
  const holdoutSummary = holdoutResult
    ? (holdoutResult.skipped ? `skipped (${holdoutResult.reason || 'policy'})` : (holdoutResult.ok === false ? 'failed' : 'recorded'))
    : (manifest?.holdout_cmd ? 'configured [redacted]' : 'not configured');

  const envDriftBanner = allDriftKeys.length > 0
    ? `<div class="banner banner-warn">Environment drift detected: ${allDriftKeys.map((k) => `<code>${escapeHtml(k)}</code>`).join(' ')}</div>`
    : '';
  const cfgDriftBanner = Number(attest?.evaluator_config_drift_rows || 0) > 0
    ? `<div class="banner banner-warn">Evaluator config drift rows: <strong>${Number(attest.evaluator_config_drift_rows)}</strong></div>`
    : '';

  const tableSlice = rows.length > VIEWER_MAX_TABLE_ROWS ? rows.slice(rows.length - VIEWER_MAX_TABLE_ROWS) : rows;
  const tableRowsHtml = tableSlice.map((r) => {
    const kind = classifyNodeKind(r.status);
    const driftCell = r.env_drift_keys.length > 0 ? r.env_drift_keys.join(', ') : '—';
    return `<tr>
      <td>${escapeHtml(r.iteration)}</td>
      <td><span class="pill pill-${kind}">${escapeHtml(r.status)}</span></td>
      <td><code>${escapeHtml(normalizeShaShort(r.commit_sha) || '—')}</code></td>
      <td><code>${escapeHtml(normalizeShaShort(r.parent_sha) || '—')}</code></td>
      <td>E${escapeHtml(r.rubric_epoch)}</td>
      <td>${escapeHtml(r.metric !== null ? r.metric : '—')}</td>
      <td>${escapeHtml(r.delta || '—')}</td>
      <td>${escapeHtml(driftCell)}</td>
      <td>${escapeHtml(r.dataset_fp_mode || '—')}</td>
      <td>${escapeHtml(r.description.slice(0, 120))}</td>
    </tr>`;
  }).join('\n');

  const stagesHtml = stages.length === 0
    ? '<div class="empty">No stage-ledger entries.</div>'
    : `<table><thead><tr><th>Stage</th><th>Status</th><th>Metric</th><th>Completed</th></tr></thead><tbody>${
      stages.map((s) => `<tr><td>${escapeHtml(s.stage_id || s.name || '—')}</td><td>${escapeHtml(s.status || '—')}</td><td>${escapeHtml(s.metric ?? '—')}</td><td>${escapeHtml(s.completed_at || '—')}</td></tr>`).join('')
    }</tbody></table>`;

  const paretoHtml = paretoEntries.length === 0
    ? '<div class="empty">No Pareto frontier entries.</div>'
    : `<table><thead><tr><th>SHA</th><th>Iter</th><th>Objectives</th></tr></thead><tbody>${
      paretoEntries.map((p) => {
        const objStr = p?.objectives && typeof p.objectives === 'object'
          ? Object.entries(p.objectives).map(([k, v]) => `${k}=${v}`).join(', ')
          : '—';
        return `<tr><td><code>${escapeHtml(normalizeShaShort(p?.sha) || '—')}</code></td><td>${escapeHtml(p?.iteration ?? '—')}</td><td>${escapeHtml(objStr)}</td></tr>`;
      }).join('')
    }</tbody></table>`;

  const baseEnvFp = manifest?.baseline_env_fp && typeof manifest.baseline_env_fp === 'object'
    ? manifest.baseline_env_fp
    : null;
  const envFpRows = baseEnvFp
    ? Object.entries({
      node_version: baseEnvFp.node_version,
      git_version: baseEnvFp.git_version,
      python_version: baseEnvFp.python_version,
      platform: baseEnvFp.platform,
      arch: baseEnvFp.arch,
      release: baseEnvFp.release,
    }).map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td><code>${escapeHtml(v ?? 'null')}</code></td></tr>`).join('')
    : '<tr><td colspan="2" class="muted">No baseline environment fingerprint pinned.</td></tr>';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${VIEWER_CSP}">
<title>${escapeHtml(`RSI Lineage — ${moduleName}`)}</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--fg:#171a1f;--muted:#5c6470;--border:#d8dde6;--ok-bg:#e8f6ee;--ok-fg:#155d36;--warn-bg:#fff4df;--warn-fg:#7a4a00;--bad-bg:#fdeceb;--bad-fg:#8c1d18;--keep:#1c7c54;--base:#4b5563;--amend:#5b46b3;--promote:#1d4ed8;--trade:#0f766e;--rej:#9ca3af;--add-bg:#e6f6ea;--del-bg:#fde8e8;--hdr-bg:#edf2f7}
@media (prefers-color-scheme:dark){:root{--bg:#111317;--card:#191d24;--fg:#e5e7eb;--muted:#9ca3af;--border:#2d3440;--ok-bg:#122d1f;--ok-fg:#7ce0a8;--warn-bg:#33260f;--warn-fg:#f7cb73;--bad-bg:#3a1616;--bad-fg:#f8a5a0;--add-bg:#153120;--del-bg:#3b1a1a;--hdr-bg:#212631}}
*{box-sizing:border-box}body{margin:0;padding:20px;font:14px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg)}
.wrap{max-width:1180px;margin:0 auto}h1{margin:0 0 6px;font-size:20px}code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
.sub,.muted{color:var(--muted);font-size:12px}.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:14px 0}
.stat{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:10px 12px}.stat .k{font-size:11px;color:var(--muted);text-transform:uppercase;letter-spacing:.03em}.stat .v{font-size:15px;font-weight:600;margin-top:3px;word-break:break-word}
.banner{border-radius:8px;padding:10px 14px;margin:8px 0;border:1px solid transparent;font-weight:500}.banner-ok{background:var(--ok-bg);color:var(--ok-fg);border-color:color-mix(in srgb,var(--ok-fg) 25%,transparent)}.banner-warn{background:var(--warn-bg);color:var(--warn-fg);border-color:color-mix(in srgb,var(--warn-fg) 30%,transparent)}.banner-danger{background:var(--bad-bg);color:var(--bad-fg);border-color:color-mix(in srgb,var(--bad-fg) 40%,transparent)}
details.panel{background:var(--card);border:1px solid var(--border);border-radius:10px;margin:12px 0;overflow:hidden}
details.panel>summary{cursor:pointer;padding:11px 14px;font-weight:600;list-style:none;border-bottom:1px solid transparent;user-select:none}
details.panel[open]>summary{border-bottom-color:var(--border)}.panel-body{padding:12px 14px}
.svg-wrap{overflow-x:auto;padding-bottom:4px}.chart-svg{max-width:100%;height:auto}.edge{fill:none;stroke-width:1.6}.edge-solid{stroke:var(--keep)}.edge-tradeoff{stroke:var(--trade)}.edge-dashed{stroke:var(--rej);stroke-dasharray:4 3}.edge-arrow{fill:var(--muted)}
.node rect{fill:var(--card);stroke-width:1.6}.node-baseline rect{stroke:var(--base)}.node-keep rect{stroke:var(--keep)}.node-amend rect{stroke:var(--amend)}.node-promote rect{stroke:var(--promote)}.node-tradeoff rect{stroke:var(--trade)}.node-rejected rect{stroke:var(--rej);stroke-dasharray:4 3;opacity:.85}.node-incumbent rect{stroke-width:2.8}
.node-title{font-size:11px;font-weight:600;fill:var(--fg)}.node-sub{font-size:10px;fill:var(--muted);font-family:ui-monospace,monospace}.node-epoch{font-size:9px;fill:var(--muted);font-weight:600}
.drift-tri{fill:#d97706}.cfg-dot{fill:var(--amend)}.drift-line{stroke:#d97706;stroke-width:1.2;stroke-dasharray:3 3}.drift-label{font-size:9px;fill:#d97706;font-weight:700}.epoch-line{stroke:var(--amend);stroke-width:1.1;stroke-dasharray:2 3}.epoch-tag{font-size:9px;fill:var(--amend);font-weight:600}
.grid-line{stroke:var(--border);stroke-width:1}.axis-label{font-size:12px;fill:var(--fg);font-weight:600}.axis-tick{font-size:10px;fill:var(--muted)}.traj-line{fill:none;stroke:var(--keep);stroke-width:2}
.pt-baseline{fill:var(--base)}.pt-keep{fill:var(--keep)}.pt-amend{fill:var(--amend)}.pt-promote{fill:var(--promote)}.pt-tradeoff{fill:var(--trade)}.pt-rejected{fill:var(--card);stroke:var(--rej);stroke-width:1.5}
.meta-strip{display:flex;flex-wrap:wrap;gap:12px;font-size:12px;color:var(--muted);margin-bottom:8px}.diff{margin:0;padding:10px;border:1px solid var(--border);border-radius:6px;overflow-x:auto;max-height:540px;line-height:1.4}.dl{display:block;white-space:pre}.dl-add{background:var(--add-bg)}.dl-del{background:var(--del-bg)}.dl-hdr{background:var(--hdr-bg);font-weight:600}.dl-hunk{color:var(--promote)}
.pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:600;border:1px solid var(--border)}.pill-warn{background:var(--warn-bg);color:var(--warn-fg)}.pill-keep,.pill-promote{background:var(--ok-bg);color:var(--ok-fg)}.pill-rejected{color:var(--muted);border-style:dashed}
table{width:100%;border-collapse:collapse;font-size:12px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--border);vertical-align:top}th{color:var(--muted);font-weight:600}.empty{padding:14px;color:var(--muted);font-style:italic}
</style>
</head>
<body>
<div class="wrap">
  <h1>${escapeHtml(`RSI Lineage Viewer — ${moduleName}`)}</h1>
  <div class="sub">${escapeHtml(`Run: ${manifest?.run_dir || '.'} · Generated: ${generatedAt} · Static read-only snapshot (no active code)`)}</div>

  <div class="banner ${bannerClass}">${escapeHtml(bannerText)}</div>
  ${envDriftBanner}
  ${cfgDriftBanner}

  <div class="stats">
    <div class="stat"><div class="k">Metric (${escapeHtml(direction)})</div><div class="v">${escapeHtml(metricName)}</div></div>
    <div class="stat"><div class="k">Baseline → Incumbent</div><div class="v">${escapeHtml(`${baseMetric ?? '—'} → ${incMetric ?? '—'}`)}</div></div>
    <div class="stat"><div class="k">Delta</div><div class="v">${escapeHtml(delta !== null ? delta.toFixed(6) : '—')}</div></div>
    <div class="stat"><div class="k">Incumbent SHA</div><div class="v"><code>${escapeHtml(normalizeShaShort(incSha) || '—')}</code></div></div>
    <div class="stat"><div class="k">Rubric Epoch</div><div class="v">E${escapeHtml(manifest?.rubric_epoch ?? 1)}</div></div>
    <div class="stat"><div class="k">Holdout</div><div class="v">${escapeHtml(holdoutSummary)}</div></div>
    <div class="stat"><div class="k">Rows / Stages</div><div class="v">${rows.length} / ${stages.length}</div></div>
  </div>

  <details class="panel" open>
    <summary>Lineage Tree</summary>
    <div class="panel-body">${renderLineageSvg(rows, incSha)}</div>
  </details>

  <details class="panel" open>
    <summary>Score Trajectory</summary>
    <div class="panel-body">${renderScoreTrajectorySvg(rows, direction)}</div>
  </details>

  <details class="panel" open>
    <summary>Cumulative Diff vs Gen 0</summary>
    <div class="panel-body">${renderDiffHtml(diffInfo)}</div>
  </details>

  <details class="panel">
    <summary>${escapeHtml(`Evaluation History (${rows.length} rows)`)}</summary>
    <div class="panel-body">
      ${rows.length > VIEWER_MAX_TABLE_ROWS ? `<p class="muted">Showing latest ${VIEWER_MAX_TABLE_ROWS} of ${rows.length} rows.</p>` : ''}
      <table>
        <thead><tr><th>Iter</th><th>Status</th><th>Commit</th><th>Parent</th><th>Epoch</th><th>Metric</th><th>Delta</th><th>Env Drift</th><th>Dataset FP</th><th>Description</th></tr></thead>
        <tbody>${tableRowsHtml || '<tr><td colspan="10" class="muted">No rows.</td></tr>'}</tbody>
      </table>
    </div>
  </details>

  <details class="panel">
    <summary>${escapeHtml(`Stages (${stages.length}) & Pareto Frontier (${paretoEntries.length})`)}</summary>
    <div class="panel-body">
      <h3 style="margin:0 0 8px;font-size:13px">Stages</h3>
      ${stagesHtml}
      <h3 style="margin:14px 0 8px;font-size:13px">Pareto Frontier</h3>
      ${paretoHtml}
    </div>
  </details>

  <details class="panel">
    <summary>Run Metadata &amp; Redaction Policy</summary>
    <div class="panel-body">
      <table>
        <tbody>
          <tr><th>policy</th><td>${escapeHtml(manifest?.policy || 'unspecified')}</td></tr>
          <tr><th>execution_mode</th><td>${escapeHtml(manifest?.execution_mode || 'unspecified')}</td></tr>
          <tr><th>holdout_cmd</th><td><code>${escapeHtml(manifest?.holdout_cmd ? '[redacted]' : 'none')}</code></td></tr>
          <tr><th>redacted_policy</th><td>Excludes protected_hashes, holdout_patterns, protected eval paths, repairs/*, and control-plane files (incl. eval-attest.jsonl).</td></tr>
          ${envFpRows}
        </tbody>
      </table>
    </div>
  </details>
</div>
</body>
</html>
`;
}

export function generateLineageViewer({
  manifest,
  runDirAbs,
  outPath = null,
  maxDiffChars = VIEWER_DEFAULT_MAX_DIFF_CHARS,
  hmacKey = null,
  matchesHoldout,
}) {
  const repoRoot = realpathSafe(manifest.repo_root);
  let rawLimit = VIEWER_DEFAULT_MAX_DIFF_CHARS;
  if (maxDiffChars !== undefined && maxDiffChars !== null) {
    if (typeof maxDiffChars === 'boolean' || (typeof maxDiffChars === 'string' && !/^\d+$/.test(maxDiffChars.trim()))) {
      return {
        ok: false,
        exitCode: 64,
        reason: 'invalid_max_diff_chars',
        error: '--max-diff-chars must be a non-negative integer',
      };
    }
    rawLimit = Number(maxDiffChars);
  }
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 0) {
    return {
      ok: false,
      exitCode: 64,
      reason: 'invalid_max_diff_chars',
      error: '--max-diff-chars must be a non-negative integer',
    };
  }

  const targetOut = outPath ? String(outPath) : path.join(runDirAbs, VIEWER_DEFAULT_FILENAME);
  const validated = validateViewerOutPath(repoRoot, targetOut, manifest, matchesHoldout);
  if (!validated.ok) {
    return {
      ok: false,
      exitCode: 3,
      reason: validated.reason,
      error: validated.error,
    };
  }

  const attest = verifyAttestation(manifest, runDirAbs, {
    hmacKey: typeof hmacKey === 'string' && hmacKey.length > 0 ? hmacKey : null,
    strict: false,
  });
  const rows = buildLineageRows(manifest, runDirAbs);
  const diffInfo = collectCumulativeDiff(repoRoot, manifest, matchesHoldout, rawLimit);
  const stages = readStagesSafe(runDirAbs, manifest?.run_dir || '');
  const paretoEntries = readParetoSafe(runDirAbs);
  const generatedAt = new Date().toISOString();
  const html = renderHtmlDocument({
    manifest,
    attest,
    rows,
    diffInfo,
    stages,
    paretoEntries,
    generatedAt,
  });

  writeFileAtomic(validated.absPath, html);
  return {
    ok: true,
    exitCode: 0,
    out_path: validated.absPath,
    rel_path: validated.relPath,
    bytes: Buffer.byteLength(html, 'utf8'),
    rows: rows.length,
    attest_status: attest.code || attest.status,
    attest_ok: Boolean(attest.ok),
    env_drift_keys: attest.all_env_drift_keys || attest.env_drift_keys || [],
    diff_safe_paths: diffInfo.safe_path_count,
    diff_redacted_paths: diffInfo.redacted_path_count,
    diff_batches: diffInfo.batch_count,
    diff_truncated: diffInfo.truncated,
    diff_chars: diffInfo.diff_chars,
  };
}
