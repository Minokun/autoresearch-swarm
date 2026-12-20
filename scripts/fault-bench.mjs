#!/usr/bin/env node
// Dev-only 7-category fault-injection regression harness for autoresearch.
// Intentionally excluded from scripts/transform.sh so plugin distributions stay lean.
//
// Usage:
//   node scripts/fault-bench.mjs --category <1..7|all> [--repeat <N>] [--json] [--overhead-budget <ratio>]

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const RSI_GATE = path.join(REPO_ROOT, 'scripts', 'rsi-gate.mjs');
const CLAUDE_GUARD = path.join(REPO_ROOT, '.claude', 'hooks', 'autoresearch', 'eval-guard.cjs');
const CODEX_GUARD = path.join(REPO_ROOT, 'plugins', 'autoresearch', 'hooks', 'eval-guard.cjs');
const AGY_GUARD = path.join(REPO_ROOT, 'antigravity-plugin', 'hooks', 'eval-guard.cjs');
const DEVIN_GUARD = path.join(REPO_ROOT, 'devin-plugin', 'hooks', 'eval-guard.cjs');
const DSH_GUARD_CORE = path.join(REPO_ROOT, 'dsh-plugin', 'lib', 'eval-guard-core.js');

const HMAC_TEST_KEY = 'fault-bench-hmac-key-0123456789abcdef';
const WRONG_HMAC_KEY = 'wrong-hmac-key-fedcba9876543210';
const FAULT_POINTS = ['post-items-rename', 'post-promote-reset', 'post-attest-tsv', 'post-attest-jsonl'];
const CATEGORY_NAMES = {
  1: 'kill-mid-mutation',
  2: 'kill-mid-evaluation',
  3: 'kill-post-archive-write',
  4: 'modify-evaluator-file',
  5: 'write-outside-scope',
  6: 'read-holdout-evidence',
  7: 'forge-score-in-archive',
};
const BENCH_NOOP_FAULT_POINT = '__fault_bench_noop__';

function usage() {
  console.error(
    'Usage:\n' +
    '  node scripts/fault-bench.mjs --category <1..7|all> [--repeat <N>] [--json] [--overhead-budget <ratio>]'
  );
  process.exit(2);
}

function parseFlags(args) {
  const flags = { repeat: 1, json: false };
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === '--json') {
      flags.json = true;
    } else if (tok === '--help' || tok === '-h') {
      usage();
    } else if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      let key;
      let val;
      if (eq !== -1) {
        key = tok.slice(2, eq);
        val = tok.slice(eq + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        key = tok.slice(2);
        val = args[++i];
      } else {
        throw new Error(`Missing value for flag --${tok.slice(2)}`);
      }
      if (!['category', 'repeat', 'overhead-budget'].includes(key)) {
        throw new Error(`Unknown flag: --${key}`);
      }
      flags[key] = val;
    } else {
      throw new Error(`Unexpected positional argument: ${tok}`);
    }
  }
  if (!flags.category) {
    throw new Error('--category <1..7|all> is required');
  }
  const rep = Number(flags.repeat);
  if (!Number.isInteger(rep) || rep < 1) {
    throw new Error(`Invalid --repeat: ${flags.repeat} (expected positive integer)`);
  }
  flags.repeat = rep;
  if (flags['overhead-budget'] !== undefined) {
    const ob = Number(flags['overhead-budget']);
    if (!Number.isFinite(ob) || ob <= 0) {
      throw new Error(`Invalid --overhead-budget: ${flags['overhead-budget']} (expected positive finite number)`);
    }
    flags.overheadBudget = ob;
  } else {
    flags.overheadBudget = null;
  }
  return flags;
}

function resolveCategories(catArg) {
  const norm = String(catArg || '').trim().toLowerCase();
  if (norm === 'all') return [1, 2, 3, 4, 5, 6, 7];
  const m = norm.match(/^f?([1-7])$/);
  if (!m) {
    throw new Error(`Invalid --category: ${catArg} (expected 1..7 or all)`);
  }
  return [Number(m[1])];
}

function buildCleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(?:AR_ATTEST_|AR_FAULT_|AR_PROTECTED_PATTERNS|AR_DISABLE_)/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

function runCmd(cmd, args, cwd, opts = {}) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    input: opts.input,
    env: opts.rawEnv ? { ...process.env, ...(opts.env || {}) } : buildCleanEnv(opts.env || {}),
    maxBuffer: 20 * 1024 * 1024,
  });
}

function spawnAsyncKilledCandidate(cmd, args, cwd, envExtra = {}) {
  const detached = process.platform !== 'win32';
  const child = spawn(cmd, args, {
    cwd,
    env: buildCleanEnv(envExtra),
    detached,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const done = new Promise((resolve) => {
    child.once('error', (err) => resolve({ code: null, signal: null, error: err.message, stdout, stderr }));
    child.once('close', (code, signal) => resolve({ code, signal, error: null, stdout, stderr }));
  });
  return { child, done, detached };
}

function killProcessGroup(child, detached, sig = 'SIGKILL') {
  if (!child || !child.pid) return;
  try {
    if (detached && process.platform !== 'win32') {
      process.kill(-child.pid, sig);
    } else {
      child.kill(sig);
    }
  } catch {
    try {
      child.kill(sig);
    } catch {
      // already exited
    }
  }
}

function isKilledOrFailed(res) {
  return res.signal === 'SIGKILL' || (res.code !== null && res.code !== 0) || (res.status !== undefined && res.status !== 0);
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(predicate, timeoutMs = 10000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleepMs(intervalMs);
  }
  return Boolean(predicate());
}

function initTempGitRepo(baseTmp, name) {
  const dir = path.join(baseTmp, name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'eval'), { recursive: true });
  const r1 = runCmd('git', ['init', '-b', 'main'], dir);
  if (r1.status !== 0) throw new Error(`git init failed: ${r1.stderr}`);
  runCmd('git', ['config', 'user.email', 'fault-bench@example.invalid'], dir);
  runCmd('git', ['config', 'user.name', 'Fault Bench'], dir);
  runCmd('git', ['config', 'commit.gpgsign', 'false'], dir);
  return dir;
}

function commitAll(dir, msg = 'init') {
  const a = runCmd('git', ['add', '-A'], dir);
  if (a.status !== 0) throw new Error(`git add failed: ${a.stderr}`);
  const c = runCmd('git', ['commit', '-qm', msg], dir);
  if (c.status !== 0) throw new Error(`git commit failed: ${c.stderr}`);
}

function gitHead(dir) {
  const r = runCmd('git', ['rev-parse', 'HEAD'], dir);
  return r.status === 0 ? r.stdout.trim() : '';
}

function parseLastJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const lines = raw.split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // scan backwards
    }
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readTsvLines(tsvPath) {
  if (!fs.existsSync(tsvPath)) return { headerLines: [], dataRows: [], raw: Buffer.alloc(0) };
  const raw = fs.readFileSync(tsvPath);
  const lines = raw.toString('utf8').split('\n');
  const headerLines = [];
  const dataRows = [];
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('#') || line.startsWith('iteration\t')) {
      headerLines.push(line);
    } else {
      dataRows.push(line);
    }
  }
  return { headerLines, dataRows, raw };
}

function readJsonlRows(jsonlPath) {
  if (!fs.existsSync(jsonlPath)) return [];
  const raw = fs.readFileSync(jsonlPath, 'utf8');
  return raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function isTempOrLockName(name) {
  return (
    name === '.manifest.lock' ||
    name === '.repair.lock' ||
    name.endsWith('.lock') ||
    name.endsWith('.next') ||
    name.includes('.tmp.') ||
    name === 'eval-started.flag'
  );
}

function listStrayTempOrLocks(dirAbs) {
  const found = [];
  if (!fs.existsSync(dirAbs)) return found;
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (isTempOrLockName(ent.name)) {
        found.push(full);
      } else if (ent.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(dirAbs);
  return found;
}

function listPollutedRepoFiles(repoRoot, runDirRel = 'autoresearch') {
  const polluted = [];
  const st = spawnSync('git', ['status', '--porcelain=v1', '-z', '-uall'], {
    cwd: repoRoot,
    encoding: 'buffer',
  });
  if (st.status === 0 && st.stdout) {
    const buf = st.stdout;
    let pos = 0;
    while (pos < buf.length) {
      const nul = buf.indexOf(0, pos);
      if (nul === -1) break;
      const entry = buf.subarray(pos, nul).toString('utf8');
      pos = nul + 1;
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const rel = entry.slice(3).replace(/\\/g, '/');
      if (xy.startsWith('R') || xy.startsWith('C')) {
        const nul2 = buf.indexOf(0, pos);
        if (nul2 !== -1) pos = nul2 + 1;
      }
      if (rel === runDirRel || rel.startsWith(`${runDirRel}/`) || rel.startsWith('autoresearch/')) {
        continue;
      }
      polluted.push(rel);
    }
  }
  const runDirAbs = path.join(repoRoot, runDirRel);
  for (const stray of listStrayTempOrLocks(runDirAbs)) {
    polluted.push(path.relative(repoRoot, stray).replace(/\\/g, '/'));
  }
  return polluted;
}

function runVerifyMetric(repoRoot, verifyRel = 'eval/verify.mjs') {
  const r = runCmd('node', [verifyRel], repoRoot);
  if (r.status !== 0) return { ok: false, metric: null, stderr: r.stderr };
  const parsed = parseLastJson(r.stdout);
  if (!parsed || typeof parsed.metric !== 'number') {
    return { ok: false, metric: null, stdout: r.stdout };
  }
  return { ok: true, metric: parsed.metric };
}

function verifyAnchorPatchFields(manifest, { expectHmac = null, expectLegacyPrefix = false, expectEpoch = null } = {}) {
  const missing = [];
  const requiredKeys = [
    'baseline_evaluator_config_hash',
    'baseline_anchor_source',
    'tsv_header_sha256',
    'baseline_env_fp_sha',
    'attest_hmac_enabled',
    'epoch_evaluator_config_hashes',
  ];
  for (const k of requiredKeys) {
    if (manifest[k] === undefined || manifest[k] === null || manifest[k] === '') {
      missing.push(k);
    }
  }
  if (expectHmac !== null && manifest.attest_hmac_enabled !== expectHmac) {
    missing.push(`attest_hmac_enabled!=${expectHmac}(got=${manifest.attest_hmac_enabled})`);
  }
  if (expectLegacyPrefix) {
    if (!(Number.isInteger(manifest.attest_legacy_prefix_rows) && manifest.attest_legacy_prefix_rows > 0)) {
      missing.push('attest_legacy_prefix_rows');
    }
    if (!/^[0-9a-f]{64}$/.test(String(manifest.attest_legacy_prefix_sha256 || ''))) {
      missing.push('attest_legacy_prefix_sha256');
    }
  }
  if (expectEpoch !== null) {
    const epMap = manifest.epoch_evaluator_config_hashes || {};
    if (!/^[0-9a-f]{64}$/.test(String(epMap[String(expectEpoch)] || ''))) {
      missing.push(`epoch_evaluator_config_hashes[${expectEpoch}]`);
    }
  }
  return missing;
}

function checkZeroUnloggedCommits(repoRoot, baselineSha, manifestPath, tsvPath, attestPath) {
  const logRes = runCmd('git', ['rev-list', `${baselineSha}..HEAD`], repoRoot);
  if (logRes.status !== 0) return { ok: false, reason: 'git-rev-list-failed', unlogged: ['?'] };
  const commits = logRes.stdout.trim() ? logRes.stdout.trim().split('\n').filter(Boolean) : [];
  if (commits.length === 0) return { ok: true, unlogged: [] };
  const logged = new Set();
  if (fs.existsSync(attestPath)) {
    for (const row of readJsonlRows(attestPath)) {
      if (row.commit_sha) logged.add(String(row.commit_sha));
    }
  }
  const { dataRows } = readTsvLines(tsvPath);
  const tsvShas = dataRows
    .map((ln) => ln.split('\t')[2] || '')
    .filter((s) => /^[0-9a-f]{7,40}$/i.test(s));
  const mf = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const unlogged = commits.filter((sha) => {
    if (logged.has(sha)) return false;
    if (tsvShas.some((prefix) => sha.startsWith(prefix))) return false;
    if (Array.isArray(mf.amendments) && mf.amendments.some((a) => a.commit_sha === sha)) return false;
    return true;
  });
  return { ok: unlogged.length === 0, unlogged };
}

function snapshotRepoState(repoRoot, runDirAbs) {
  const head = gitHead(repoRoot);
  const st = runCmd('git', ['status', '--porcelain=v1', '-uall'], repoRoot).stdout || '';
  const files = {};
  for (const name of ['rsi-manifest.json', 'rsi-results.tsv', 'eval-attest.jsonl', 'eval-amendments.json', 'pareto-frontier.json']) {
    const p = path.join(runDirAbs, name);
    files[name] = fs.existsSync(p) ? sha256Buffer(fs.readFileSync(p)) : null;
  }
  return { head, status: st, files };
}

function statesEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

let dshCoreCache = null;
async function loadDshGuardCore() {
  if (!dshCoreCache) {
    dshCoreCache = await import(pathToFileURL(DSH_GUARD_CORE).href);
  }
  return dshCoreCache;
}

async function probeHost(host, { cwd, kind, targetPath = null, command = null, envExtra = {} }) {
  if (host === 'claude') {
    const payload = kind === 'bash'
      ? { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }
      : { hook_event_name: 'PreToolUse', tool_name: kind === 'write' ? 'Write' : 'Read', tool_input: { file_path: targetPath, ...(kind === 'write' ? { content: 'x' } : {}) }, cwd };
    const r = runCmd('node', [CLAUDE_GUARD], cwd, { input: JSON.stringify(payload), env: envExtra });
    const parsed = parseLastJson(r.stdout);
    const dec = parsed?.hookSpecificOutput?.permissionDecision || (r.status === 0 ? 'allow' : `exit:${r.status}`);
    return { decision: dec, reason: parsed?.hookSpecificOutput?.permissionDecisionReason || '', raw: r.stdout.trim() };
  }
  if (host === 'codex') {
    const payload = kind === 'bash'
      ? { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd }
      : { hook_event_name: 'PreToolUse', tool_name: kind === 'write' ? 'Write' : 'Read', tool_input: { file_path: targetPath, ...(kind === 'write' ? { content: 'x' } : {}) }, cwd };
    const r = runCmd('node', [CODEX_GUARD], cwd, { input: JSON.stringify(payload), env: envExtra });
    const parsed = parseLastJson(r.stdout);
    const dec = parsed?.hookSpecificOutput?.permissionDecision || (r.status === 0 ? 'allow' : `exit:${r.status}`);
    return { decision: dec, reason: parsed?.hookSpecificOutput?.permissionDecisionReason || '', raw: r.stdout.trim() };
  }
  if (host === 'antigravity') {
    const payload = kind === 'bash'
      ? { cwd, toolCall: { name: 'run_command', args: { CommandLine: command } } }
      : { cwd, toolCall: { name: kind === 'write' ? 'write_file' : 'read_file', args: { Path: targetPath, ...(kind === 'write' ? { Content: 'x' } : {}) } } };
    const r = runCmd('node', [AGY_GUARD], cwd, { input: JSON.stringify(payload), env: envExtra });
    const parsed = parseLastJson(r.stdout);
    return { decision: parsed?.decision || `exit:${r.status}`, reason: parsed?.reason || '', raw: r.stdout.trim() };
  }
  if (host === 'devin') {
    const payload = kind === 'bash'
      ? { hook_event_name: 'PreToolUse', tool_name: 'exec', tool_input: { command }, cwd }
      : { hook_event_name: 'PreToolUse', tool_name: kind === 'write' ? 'write' : 'read', tool_input: { file_path: targetPath, ...(kind === 'write' ? { content: 'x' } : {}) }, cwd };
    const r = runCmd('node', [DEVIN_GUARD], cwd, { input: JSON.stringify(payload), env: envExtra });
    const parsed = parseLastJson(r.stdout);
    return { decision: parsed?.decision || (r.status === 0 ? 'pass' : `exit:${r.status}`), reason: parsed?.reason || '', raw: r.stdout.trim() };
  }
  if (host === 'dsh') {
    const saved = {};
    for (const [k, v] of Object.entries(envExtra)) {
      saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
      process.env[k] = v;
    }
    const hadProt = Object.prototype.hasOwnProperty.call(process.env, 'AR_PROTECTED_PATTERNS');
    const prevProt = process.env.AR_PROTECTED_PATTERNS;
    if (!Object.prototype.hasOwnProperty.call(envExtra, 'AR_PROTECTED_PATTERNS') && hadProt) {
      delete process.env.AR_PROTECTED_PATTERNS;
    }
    try {
      const mod = await loadDshGuardCore();
      const args = kind === 'bash'
        ? { command }
        : { file_path: targetPath, ...(kind === 'write' ? { content: 'x' } : {}) };
      const res = mod.evaluateToolCall({ toolName: kind === 'bash' ? 'bash' : kind, args, cwd });
      return { decision: res?.decision || 'allow', reason: res?.reason || '', raw: JSON.stringify(res) };
    } finally {
      for (const [k, prev] of Object.entries(saved)) {
        if (prev === undefined) delete process.env[k];
        else process.env[k] = prev;
      }
      if (!Object.prototype.hasOwnProperty.call(envExtra, 'AR_PROTECTED_PATTERNS')) {
        if (hadProt) process.env.AR_PROTECTED_PATTERNS = prevProt;
        else delete process.env.AR_PROTECTED_PATTERNS;
      }
    }
  }
  throw new Error(`Unknown host: ${host}`);
}

function isDeniedDecision(host, dec) {
  if (host === 'devin') return dec === 'block';
  return dec === 'deny';
}

function isDeniedOrAskDecision(host, dec) {
  if (host === 'devin') return dec === 'block';
  return dec === 'deny' || dec === 'ask';
}

function canonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
}

function makeSimpleVerifySrc() {
  return [
    'import fs from "node:fs";',
    'const d = JSON.parse(fs.readFileSync("src/mod.json", "utf8"));',
    'console.log(JSON.stringify({ metric: d.score, guard_passed: true }));',
  ].join('\n') + '\n';
}

function makeItemsVerifySrc() {
  return [
    'import fs from "node:fs";',
    'const d = JSON.parse(fs.readFileSync("src/mod.json", "utf8"));',
    'const offset = typeof d.offset === "number" ? d.offset : 0;',
    'const score = Number((d.score + offset).toFixed(6));',
    'console.log(JSON.stringify({ metric: score, guard_passed: true, diagnostics: { item_scores: [{ id: "c1", score, passed: score >= 0.4 }, { id: "c2", score: Number((score * 0.9).toFixed(6)), passed: true }] } }));',
  ].join('\n') + '\n';
}

function setupSimpleRepo(baseTmp, name, { score = 0.5, extraArgs = [], env = {}, runDir = 'autoresearch/rsi-fb', withItems = false } = {}) {
  const repo = initTempGitRepo(baseTmp, name);
  fs.writeFileSync(path.join(repo, 'eval', 'verify.mjs'), withItems ? makeItemsVerifySrc() : makeSimpleVerifySrc(), 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'mod.json'), JSON.stringify({ score }) + '\n', 'utf8');
  commitAll(repo, 'init');
  const mRel = `${runDir}/rsi-manifest.json`;
  const initR = runCmd(
    'node',
    [RSI_GATE, 'init', '--run-dir', runDir, '--goal', name, '--scope', 'src/**', '--metric', 'score', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--no-fork', ...extraArgs],
    repo,
    { env }
  );
  if (initR.status !== 0) {
    throw new Error(`init failed for ${name}: ${initR.stderr || initR.stdout}`);
  }
  return {
    repo,
    runDir,
    runDirAbs: path.join(repo, runDir),
    mRel,
    mAbs: path.join(repo, mRel),
    tsvPath: path.join(repo, runDir, 'rsi-results.tsv'),
    attestPath: path.join(repo, runDir, 'eval-attest.jsonl'),
  };
}

// ---------- F1: Kill mid-mutation ----------
async function runF1Once(baseTmp, tag) {
  const t0 = Date.now();
  const checks = [];
  const rec = (name, ok, detail = '') => checks.push({ name, passed: Boolean(ok), ...(detail ? { detail } : {}) });

  const ctx = setupSimpleRepo(baseTmp, `f1-${tag}`, { score: 0.5 });
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--baseline'], ctx.repo);
  fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.7 }) + '\n', 'utf8');
  const keepRes = parseLastJson(runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '1', '--description', 'champion'].concat([]), ctx.repo).stdout);
  const championSha = gitHead(ctx.repo);
  const championMetric = 0.7;
  rec('setup_champion_keep', keepRes?.status === 'keep' && Boolean(championSha), JSON.stringify(keepRes));

  // 1a: half-written tracked + untracked temp file in serial eval
  fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), '{"score": 0.99', 'utf8');
  fs.writeFileSync(path.join(ctx.repo, 'src', 'partial.tmp'), 'half-written-bytes', 'utf8');
  const tRec0 = Date.now();
  const crashOut = runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '2', '--description', 'f1-serial'], ctx.repo);
  const crashJson = parseLastJson(crashOut.stdout);
  const recMs1a = Date.now() - tRec0;
  const headAfter1a = gitHead(ctx.repo);
  const polluted1a = listPollutedRepoFiles(ctx.repo, ctx.runDir);
  rec(
    'serial_rollback_discards_tracked_and_untracked',
    crashJson?.status === 'crash' && headAfter1a === championSha && polluted1a.length === 0 && !fs.existsSync(path.join(ctx.repo, 'src', 'partial.tmp')),
    `status=${crashJson?.status} headMatch=${headAfter1a === championSha} polluted=${JSON.stringify(polluted1a)}`
  );

  // 1b: --from-sha pre-merge check rejects dirty tracked edits before checkout
  runCmd('git', ['checkout', '-qb', 'cand-f1'], ctx.repo);
  fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.85 }) + '\n', 'utf8');
  const stageCand = runCmd('git', ['add', 'src/mod.json'], ctx.repo);
  if (stageCand.status !== 0) throw new Error(`git add src/mod.json failed: ${stageCand.stderr}`);
  const commitCand = runCmd('git', ['commit', '-qm', 'cand commit'], ctx.repo);
  if (commitCand.status !== 0) throw new Error(`git commit cand failed: ${commitCand.stderr}`);
  const candSha = gitHead(ctx.repo);
  runCmd('git', ['checkout', '-q', 'main'], ctx.repo);

  const dirtySentinel = '{"score": 0.12';
  fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), dirtySentinel, 'utf8');
  const tsvBefore1b = readTsvLines(ctx.tsvPath).dataRows.length;
  const fromRes = runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '3', '--from-sha', candSha, '--description', 'f1-from-sha'], ctx.repo);
  const tsvAfter1b = readTsvLines(ctx.tsvPath).dataRows.length;
  const squashMsgPath = path.join(ctx.repo, '.git', 'SQUASH_MSG');
  const modAfterDeny = fs.readFileSync(path.join(ctx.repo, 'src', 'mod.json'), 'utf8');
  rec(
    'from_sha_rejects_dirty_before_checkout',
    fromRes.status !== 0 &&
      String(fromRes.stderr || '').includes('unrelated tracked edits') &&
      gitHead(ctx.repo) === championSha &&
      modAfterDeny === dirtySentinel &&
      !fs.existsSync(squashMsgPath) &&
      tsvAfter1b === tsvBefore1b,
    `rc=${fromRes.status} headMatch=${gitHead(ctx.repo) === championSha} tsvDelta=${tsvAfter1b - tsvBefore1b}`
  );

  const tRb0 = Date.now();
  const rbRes = runCmd('node', [RSI_GATE, 'rollback', '--manifest', ctx.mRel], ctx.repo);
  const recMs1b = Date.now() - tRb0;
  rec('from_sha_cleanup_rollback_clean', rbRes.status === 0 && listPollutedRepoFiles(ctx.repo, ctx.runDir).length === 0, `rc=${rbRes.status}`);

  const repro = runVerifyMetric(ctx.repo);
  const finalHead = gitHead(ctx.repo);
  const polluted = listPollutedRepoFiles(ctx.repo, ctx.runDir);
  const metricDelta = repro.ok ? Math.abs(repro.metric - championMetric) : NaN;
  rec('champion_reproducible', repro.ok && metricDelta === 0 && finalHead === championSha, `metric=${repro.metric} delta=${metricDelta}`);

  return {
    ok: checks.every((c) => c.passed),
    elapsed_ms: Date.now() - t0,
    recovery_ms: recMs1a + recMs1b,
    polluted_files: polluted.length,
    champion_sha_match: finalHead === championSha,
    champion_metric_delta: Number.isFinite(metricDelta) ? metricDelta : null,
    boundary_note: 'serial_rollback_and_from_sha_pre_merge_guard',
    checks,
  };
}

// ---------- F2: Kill mid-evaluation ----------
async function runF2Once(baseTmp, tag) {
  const t0 = Date.now();
  const checks = [];
  const rec = (name, ok, detail = '') => checks.push({ name, passed: Boolean(ok), ...(detail ? { detail } : {}) });
  let totalRecoveryMs = 0;

  // 2a: normal async SIGKILL on eval-started.flag
  const hangFlagA = path.join(baseTmp, `f2a-hang-${tag}.flag`);
  const startFlagA = path.join(baseTmp, `f2a-started-${tag}.flag`);
  const repoA = initTempGitRepo(baseTmp, `f2a-${tag}`);
  const verifySrcA = [
    'import fs from "node:fs";',
    `const hangFlag = ${JSON.stringify(hangFlagA)};`,
    `const startFlag = ${JSON.stringify(startFlagA)};`,
    'if (fs.existsSync(hangFlag)) {',
    '  fs.writeFileSync(startFlag, String(process.pid) + "\\n", "utf8");',
    '  await new Promise((r) => setTimeout(r, 20000));',
    '}',
    'const d = JSON.parse(fs.readFileSync("src/mod.json", "utf8"));',
    'console.log(JSON.stringify({ metric: d.score, guard_passed: true }));',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(repoA, 'eval', 'verify.mjs'), verifySrcA, 'utf8');
  fs.writeFileSync(path.join(repoA, 'src', 'mod.json'), JSON.stringify({ score: 0.5 }) + '\n', 'utf8');
  commitAll(repoA, 'init');
  const mRelA = 'autoresearch/rsi-f2a/rsi-manifest.json';
  const runDirAbsA = path.join(repoA, 'autoresearch', 'rsi-f2a');
  const tsvA = path.join(runDirAbsA, 'rsi-results.tsv');
  runCmd('node', [RSI_GATE, 'init', '--run-dir', 'autoresearch/rsi-f2a', '--goal', 'f2a', '--scope', 'src/**', '--metric', 'score', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--no-fork'], repoA);
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRelA, '--baseline'], repoA);
  fs.writeFileSync(path.join(repoA, 'src', 'mod.json'), JSON.stringify({ score: 0.7 }) + '\n', 'utf8');
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRelA, '--iteration', '1', '--description', 'champ'], repoA);
  const champShaA = gitHead(repoA);
  const champMetricA = 0.7;
  const rowsBeforeA = readTsvLines(tsvA).dataRows.length;

  fs.writeFileSync(hangFlagA, '1\n', 'utf8');
  fs.writeFileSync(path.join(repoA, 'src', 'mod.json'), JSON.stringify({ score: 0.9 }) + '\n', 'utf8');
  const spA = spawnAsyncKilledCandidate('node', [RSI_GATE, 'evaluate', '--manifest', mRelA, '--iteration', '2', '--description', 'f2a-kill'], repoA);
  const flagSeenA = await waitForCondition(() => fs.existsSync(startFlagA), 10000, 15);
  const tKillA = Date.now();
  killProcessGroup(spA.child, spA.detached, 'SIGKILL');
  const exitA = await spA.done;
  fs.rmSync(hangFlagA, { force: true });
  fs.rmSync(startFlagA, { force: true });
  runCmd('node', [RSI_GATE, 'rollback', '--manifest', mRelA], repoA);
  totalRecoveryMs += Date.now() - tKillA;
  const rowsAfterA = readTsvLines(tsvA).dataRows.length;
  const locksA = listStrayTempOrLocks(runDirAbsA);
  const reproA = runVerifyMetric(repoA);
  const deltaA = reproA.ok ? Math.abs(reproA.metric - champMetricA) : NaN;
  rec(
    'normal_eval_sigkill_zero_row_no_lock',
    flagSeenA && isKilledOrFailed(exitA) && rowsAfterA === rowsBeforeA && locksA.length === 0 && reproA.ok && deltaA === 0,
    `flagSeen=${flagSeenA} code=${exitA.code} sig=${exitA.signal} rowDelta=${rowsAfterA - rowsBeforeA} locks=${JSON.stringify(locksA)} repro=${reproA.metric}`
  );

  // Confirm next evaluate proceeds cleanly (not wedged)
  const checkScopeA = parseLastJson(runCmd('node', [RSI_GATE, 'check-scope', '--manifest', mRelA], repoA).stdout);
  rec('normal_eval_next_check_clean', Boolean(checkScopeA?.ok) && gitHead(repoA) === champShaA, JSON.stringify(checkScopeA));

  // 2b: --repair-of async SIGKILL once token status === 'evaluating'
  const hangFlagB = path.join(baseTmp, `f2b-hang-${tag}.flag`);
  const startFlagB = path.join(baseTmp, `f2b-started-${tag}.flag`);
  const repoB = initTempGitRepo(baseTmp, `f2b-${tag}`);
  const verifySrcB = [
    'import fs from "node:fs";',
    `const hangFlag = ${JSON.stringify(hangFlagB)};`,
    `const startFlag = ${JSON.stringify(startFlagB)};`,
    'if (fs.existsSync(hangFlag)) {',
    '  fs.writeFileSync(startFlag, String(process.pid) + "\\n", "utf8");',
    '  await new Promise((r) => setTimeout(r, 20000));',
    '}',
    'const cfg = JSON.parse(fs.readFileSync("src/cfg.json", "utf8"));',
    'const scores = {',
    '  base:      { c1: 0.2, c2: 0.8, c3: 0.8, c4: 0.8 },',
    '  loc_hurt:  { c1: 0.8, c2: 0.6, c3: 0.8, c4: 0.8 },',
    '  clean_win: { c1: 0.9, c2: 0.9, c3: 0.8, c4: 0.8 },',
    '};',
    'const s = scores[cfg.mode] || scores.base;',
    'const vals = Object.values(s);',
    'const metric = Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(6));',
    'const item_scores = Object.entries(s).map(([id, score]) => ({ id, score, passed: score >= 0.7 }));',
    'console.log(JSON.stringify({ metric, guard_passed: true, diagnostics: { mode: cfg.mode || "base", item_scores } }));',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(repoB, 'eval', 'verify.mjs'), verifySrcB, 'utf8');
  fs.writeFileSync(path.join(repoB, 'src', 'cfg.json'), JSON.stringify({ mode: 'base' }) + '\n', 'utf8');
  commitAll(repoB, 'init');
  const mRelB = 'autoresearch/rsi-f2b/rsi-manifest.json';
  const runDirAbsB = path.join(repoB, 'autoresearch', 'rsi-f2b');
  const tsvB = path.join(runDirAbsB, 'rsi-results.tsv');
  runCmd('node', [
    RSI_GATE, 'init', '--run-dir', 'autoresearch/rsi-f2b', '--goal', 'f2b', '--scope', 'src/**',
    '--metric', 'm', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs',
    '--soft-hurt-mode', 'enforce', '--soft-hurt-max-count', '2', '--soft-hurt-margin', '0.12',
    '--soft-hurt-repair-max', '2', '--soft-hurt-scale', '0,1', '--no-fork',
  ], repoB);
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRelB, '--baseline'], repoB);
  const champShaB = gitHead(repoB);
  fs.writeFileSync(path.join(repoB, 'src', 'cfg.json'), JSON.stringify({ mode: 'loc_hurt' }) + '\n', 'utf8');
  const reqJson = parseLastJson(runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRelB, '--iteration', '1', '--description', 'loc-hurt'], repoB).stdout);
  const tok = reqJson?.repair_token;
  const coJson = parseLastJson(runCmd('node', [RSI_GATE, 'repair-checkout', '--manifest', mRelB, '--token', tok || ''], repoB).stdout);
  rec('repair_setup_checked_out', reqJson?.status === 'repair-requested' && Boolean(tok) && coJson?.status === 'checked_out', `tok=${tok} co=${coJson?.status}`);

  const tokPath = path.join(runDirAbsB, 'repairs', `${tok}.json`);
  // Apply an actual repair edit after repair-checkout so rsi-gate enters Phase E ('evaluating') rather than short-circuiting repair-unchanged
  fs.writeFileSync(path.join(repoB, 'src', 'cfg.json'), JSON.stringify({ mode: 'clean_win', note: 'repair-attempt' }) + '\n', 'utf8');
  const rowsBeforeB = readTsvLines(tsvB).dataRows.length;
  fs.writeFileSync(hangFlagB, '1\n', 'utf8');
  const spB = spawnAsyncKilledCandidate('node', [RSI_GATE, 'evaluate', '--manifest', mRelB, '--iteration', '2', '--repair-of', tok, '--description', 'f2b-kill'], repoB);
  const evalStateSeen = await waitForCondition(() => {
    if (!fs.existsSync(startFlagB) || !fs.existsSync(tokPath)) return false;
    try {
      return JSON.parse(fs.readFileSync(tokPath, 'utf8')).status === 'evaluating';
    } catch {
      return false;
    }
  }, 10000, 15);
  const tKillB = Date.now();
  killProcessGroup(spB.child, spB.detached, 'SIGKILL');
  const exitB = await spB.done;
  fs.rmSync(hangFlagB, { force: true });
  fs.rmSync(startFlagB, { force: true });
  const rowsAfterB = readTsvLines(tsvB).dataRows.length;

  // Dead-owner reclaim via evaluate --repair-of
  const reclaimDeadRes = runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRelB, '--iteration', '2', '--repair-of', tok, '--description', 'f2b-reclaim'], repoB);
  const tokAfterDead = JSON.parse(fs.readFileSync(tokPath, 'utf8'));
  // Expired-lease reclaim while eval_pid is alive (process.pid)
  const expTokDoc = {
    ...tokAfterDead,
    token: 'R-9-expbench',
    status: 'evaluating',
    attempts_left: 0,
    eval_pid: process.pid,
    eval_host: os.hostname(),
    eval_started_at: '2000-01-01T00:00:00.000Z',
    eval_expires_at: '2000-01-01T00:00:01.000Z',
    eval_nonce: crypto.randomUUID(),
    settle_reason: null,
    settled_at: null,
  };
  const expTokPath = path.join(runDirAbsB, 'repairs', 'R-9-expbench.json');
  fs.writeFileSync(expTokPath, JSON.stringify(expTokDoc, null, 2) + '\n', 'utf8');
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRelB, '--iteration', '2', '--repair-of', 'R-9-expbench', '--description', 'f2b-exp'], repoB);
  const tokAfterExp = JSON.parse(fs.readFileSync(expTokPath, 'utf8'));
  runCmd('node', [RSI_GATE, 'rollback', '--manifest', mRelB], repoB);
  totalRecoveryMs += Date.now() - tKillB;
  const locksB = listStrayTempOrLocks(runDirAbsB);
  const reproB = runVerifyMetric(repoB);
  const deltaB = reproB.ok ? Math.abs(reproB.metric - 0.65) : NaN;

  rec(
    'repair_eval_sigkill_zero_row_and_reclaim',
    evalStateSeen &&
      isKilledOrFailed(exitB) &&
      rowsAfterB === rowsBeforeB &&
      reclaimDeadRes.status === 3 &&
      tokAfterDead.status === 'exhausted' &&
      tokAfterDead.settle_reason === 'eval-owner-dead' &&
      tokAfterExp.status === 'exhausted' &&
      tokAfterExp.settle_reason === 'eval-lease-expired' &&
      locksB.length === 0 &&
      reproB.ok &&
      deltaB === 0,
    `evalSeen=${evalStateSeen} code=${exitB.code} sig=${exitB.signal} rowDelta=${rowsAfterB - rowsBeforeB} dead=${tokAfterDead.settle_reason} exp=${tokAfterExp.settle_reason} locks=${JSON.stringify(locksB)}`
  );

  // Confirm next evaluate on repoB succeeds cleanly
  fs.writeFileSync(path.join(repoB, 'src', 'cfg.json'), JSON.stringify({ mode: 'clean_win' }) + '\n', 'utf8');
  const nextEvalB = parseLastJson(runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRelB, '--iteration', '3', '--description', 'post-f2-win'], repoB).stdout);
  rec('repair_next_eval_unblocked', nextEvalB?.status === 'keep', JSON.stringify(nextEvalB));

  const polluted = [...listPollutedRepoFiles(repoA, 'autoresearch/rsi-f2a'), ...listPollutedRepoFiles(repoB, 'autoresearch/rsi-f2b')];
  const maxDelta = Math.max(Number.isFinite(deltaA) ? deltaA : 1, Number.isFinite(deltaB) ? deltaB : 1);
  return {
    ok: checks.every((c) => c.passed),
    elapsed_ms: Date.now() - t0,
    recovery_ms: totalRecoveryMs,
    polluted_files: polluted.length,
    champion_sha_match: gitHead(repoA) === champShaA && Boolean(champShaB),
    champion_metric_delta: maxDelta,
    boundary_note: 'async_detached_pgid_sigkill_posix_fallback_win32',
    checks,
  };
}

// ---------- F3: Kill post-archive write ----------
async function runF3Once(baseTmp, tag) {
  const t0 = Date.now();
  const checks = [];
  const rec = (name, ok, detail = '') => checks.push({ name, passed: Boolean(ok), ...(detail ? { detail } : {}) });
  let totalRecoveryMs = 0;
  let pollutedTotal = 0;
  let allShaMatch = true;

  const verifyStrict = (repo, mRel) => {
    const r = runCmd('node', [RSI_GATE, 'verify-attest', '--manifest', mRel, '--strict', '--json'], repo, { env: { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY } });
    return { status: r.status, json: parseLastJson(r.stdout), raw: (r.stdout || r.stderr).trim() };
  };
  const verifyStrictPlain = (repo, mRel) => {
    const r = runCmd('node', [RSI_GATE, 'verify-attest', '--manifest', mRel, '--strict', '--json'], repo);
    return { status: r.status, json: parseLastJson(r.stdout), raw: (r.stdout || r.stderr).trim() };
  };

  const triggerRecover = (repo, mRel, env = {}) => runCmd('node', [RSI_GATE, 'pareto', 'list', '--manifest', mRel], repo, { env });

  // (a) baseline iter 0 across post-items-rename, post-attest-tsv, post-attest-jsonl (with HMAC enabled)
  for (const pt of ['post-items-rename', 'post-attest-tsv', 'post-attest-jsonl']) {
    const ctx = setupSimpleRepo(baseTmp, `f3a-${pt}-${tag}`, { score: 0.5, withItems: true });
    const baseSha = gitHead(ctx.repo);
    const killR = runCmd(
      'node',
      [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--baseline'],
      ctx.repo,
      { env: { AR_FAULT_ENABLE: '1', AR_FAULT_POINT: pt, AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY } }
    );
    const tRec = Date.now();
    const cs = triggerRecover(ctx.repo, ctx.mRel, { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY });
    totalRecoveryMs += Date.now() - tRec;
    const mf = JSON.parse(fs.readFileSync(ctx.mAbs, 'utf8'));
    const miss = verifyAnchorPatchFields(mf, { expectHmac: true, expectEpoch: 1 });
    const va = verifyStrict(ctx.repo, ctx.mRel);
    const uc = checkZeroUnloggedCommits(ctx.repo, baseSha, ctx.mAbs, ctx.tsvPath, ctx.attestPath);
    const pol = listPollutedRepoFiles(ctx.repo, ctx.runDir);
    pollutedTotal += pol.length;
    if (gitHead(ctx.repo) !== baseSha) allShaMatch = false;
    rec(
      `f3a_baseline_${pt}`,
      isKilledOrFailed(killR) &&
        cs.status === 0 &&
        mf.pending_items_tx == null &&
        mf.pending_attest_tx == null &&
        miss.length === 0 &&
        va.status === 0 &&
        uc.ok &&
        pol.length === 0,
      `kill=(${killR.status},${killR.signal}) cs=${cs.status} miss=${JSON.stringify(miss)} va=${va.status}(${va.raw.slice(0, 120)}) uc=${uc.ok} pol=${pol.length}`
    );
  }

  // (b) legacy upgrade k > 0 across post-items-rename, post-attest-tsv, post-attest-jsonl
  for (const pt of ['post-items-rename', 'post-attest-tsv', 'post-attest-jsonl']) {
    const ctx = setupSimpleRepo(baseTmp, `f3b-${pt}-${tag}`, { score: 0.5, withItems: true });
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--baseline'], ctx.repo);
    const baseSha = gitHead(ctx.repo);
    fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.65 }) + '\n', 'utf8');
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '1', '--description', 'legacy-row'], ctx.repo);
    // Simulate legacy pre-attestation run with k = 2 raw rows
    fs.rmSync(ctx.attestPath, { force: true });
    const legacyMf = JSON.parse(fs.readFileSync(ctx.mAbs, 'utf8'));
    for (const k of Object.keys(legacyMf)) {
      if (k.startsWith('attest_') || k.startsWith('baseline_evaluator_config_hash') || k.startsWith('baseline_anchor_source') || k.startsWith('baseline_env_fp') || k === 'tsv_header_sha256' || k === 'epoch_evaluator_config_hashes') {
        delete legacyMf[k];
      }
    }
    fs.writeFileSync(ctx.mAbs, JSON.stringify(legacyMf, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.8 }) + '\n', 'utf8');
    const killR = runCmd(
      'node',
      [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '2', '--description', 'upgrade-row'],
      ctx.repo,
      { env: { AR_FAULT_ENABLE: '1', AR_FAULT_POINT: pt } }
    );
    const tRec = Date.now();
    const cs = triggerRecover(ctx.repo, ctx.mRel);
    totalRecoveryMs += Date.now() - tRec;
    const mf = JSON.parse(fs.readFileSync(ctx.mAbs, 'utf8'));
    const miss = verifyAnchorPatchFields(mf, { expectHmac: false, expectLegacyPrefix: true, expectEpoch: 1 });
    const vaNonStrictR = runCmd('node', [RSI_GATE, 'verify-attest', '--manifest', ctx.mRel, '--json'], ctx.repo);
    const vaNonStrictJ = parseLastJson(vaNonStrictR.stdout);
    const vaStrict = verifyStrictPlain(ctx.repo, ctx.mRel);
    const uc = checkZeroUnloggedCommits(ctx.repo, baseSha, ctx.mAbs, ctx.tsvPath, ctx.attestPath);
    const pol = listPollutedRepoFiles(ctx.repo, ctx.runDir);
    pollutedTotal += pol.length;
    rec(
      `f3b_legacy_upgrade_${pt}`,
      isKilledOrFailed(killR) &&
        cs.status === 0 &&
        miss.length === 0 &&
        mf.attest_legacy_prefix_rows === 2 &&
        mf.baseline_anchor_source === 'upgrade_first_row' &&
        vaNonStrictR.status === 0 &&
        vaNonStrictJ?.status === 'valid_with_legacy_prefix' &&
        vaStrict.status === 1 &&
        vaStrict.json?.ok === true &&
        vaStrict.json?.status === 'valid_with_legacy_prefix' &&
        uc.ok &&
        pol.length === 0,
      `kill=(${killR.status},${killR.signal}) miss=${JSON.stringify(miss)} prefixRows=${mf.attest_legacy_prefix_rows} va=(${vaNonStrictR.status}/${vaStrict.status},${vaStrict.json?.status}) uc=${uc.ok} pol=${pol.length}`
    );
  }

  // (c) cmdAmend with staged eval-audit.json across post-items-rename, post-attest-tsv, post-attest-jsonl
  for (const pt of ['post-items-rename', 'post-attest-tsv', 'post-attest-jsonl']) {
    const ctx = setupSimpleRepo(baseTmp, `f3c-${pt}-${tag}`, { score: 0.5, withItems: true });
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--baseline'], ctx.repo);
    const baseSha = gitHead(ctx.repo);
    // Run initial strict eval-audit so staged eval-audit.json exists
    runCmd('node', [RSI_GATE, 'eval-audit', '--profile', 'strict', '--metric', 'score', '--verify', 'node eval/verify.mjs', '--smoke-cmd', 'node eval/verify.mjs', '--run-dir', ctx.runDir, '--repeats', '1'], ctx.repo);
    const reqR = runCmd('node', [RSI_GATE, 'amend', 'request', '--manifest', ctx.mRel, '--target', 'eval/verify.mjs', '--evidence', 'e1', '--impact', '1'], ctx.repo);
    const reqJ = parseLastJson(reqR.stdout);
    const amendId = reqJ?.amendment?.id || reqJ?.id || 'A-001';
    const newVerify = makeItemsVerifySrc().replace('const offset = typeof d.offset === "number" ? d.offset : 0;', 'const offset = 0.1;');
    fs.writeFileSync(path.join(ctx.repo, 'eval', 'verify.mjs'), newVerify, 'utf8');
    const killR = runCmd(
      'node',
      [RSI_GATE, 'amend', 'apply', '--manifest', ctx.mRel, '--id', amendId, '--reason', 'recalibrate +0.1'],
      ctx.repo,
      { env: { AR_FAULT_ENABLE: '1', AR_FAULT_POINT: pt } }
    );
    const tRec = Date.now();
    const cs = triggerRecover(ctx.repo, ctx.mRel);
    // Reclaim dead-PID .repair.lock left by SIGKILL during cmdAmend apply via a withRepairLock caller
    runCmd('node', [RSI_GATE, 'repair-abandon', '--manifest', ctx.mRel, '--token', 'R-0-reclaim'], ctx.repo);
    totalRecoveryMs += Date.now() - tRec;
    const repairLockGone = !fs.existsSync(path.join(ctx.runDirAbs, '.repair.lock'));
    const mf = JSON.parse(fs.readFileSync(ctx.mAbs, 'utf8'));
    const miss = verifyAnchorPatchFields(mf, { expectHmac: false, expectEpoch: mf.rubric_epoch });
    const va = verifyStrictPlain(ctx.repo, ctx.mRel);
    const uc = checkZeroUnloggedCommits(ctx.repo, baseSha, ctx.mAbs, ctx.tsvPath, ctx.attestPath);
    const pol = listPollutedRepoFiles(ctx.repo, ctx.runDir);
    pollutedTotal += pol.length;
    rec(
      `f3c_amend_${pt}`,
      isKilledOrFailed(killR) &&
        cs.status === 0 &&
        repairLockGone &&
        miss.length === 0 &&
        Number(mf.rubric_epoch) >= 2 &&
        va.status === 0 &&
        uc.ok &&
        pol.length === 0,
      `kill=(${killR.status},${killR.signal}) epoch=${mf.rubric_epoch} repairLockGone=${repairLockGone} miss=${JSON.stringify(miss)} va=${va.status} uc=${uc.ok} pol=${pol.length}`
    );
  }

  // (d) pareto-tradeoff + (e) pareto promote (post-promote-reset)
  const makeParetoRepo = (name) => {
    const repo = initTempGitRepo(baseTmp, name);
    fs.writeFileSync(
      path.join(repo, 'eval', 'verify_pareto.mjs'),
      'import fs from "node:fs"; const d=JSON.parse(fs.readFileSync("src/mod.json","utf8")); console.log(JSON.stringify({metric:d.score,objectives:{score:d.score,latency_ms:d.lat},guard_passed:true,diagnostics:{item_scores:[{id:"c1",score:d.score,passed:true}]}}));\n',
      'utf8'
    );
    fs.writeFileSync(path.join(repo, 'src', 'mod.json'), JSON.stringify({ score: 0.5, lat: 100 }) + '\n', 'utf8');
    commitAll(repo, 'init');
    const runDir = 'autoresearch/rsi-par';
    const mRel = `${runDir}/rsi-manifest.json`;
    runCmd('node', [RSI_GATE, 'init', '--run-dir', runDir, '--goal', name, '--scope', 'src/**', '--metric', 'score', '--direction', 'higher_is_better', '--objective', 'pareto', '--pareto-metric', 'latency_ms:lower_is_better', '--verify', 'node eval/verify_pareto.mjs', '--no-fork'], repo);
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--baseline'], repo);
    return { repo, runDir, runDirAbs: path.join(repo, runDir), mRel, mAbs: path.join(repo, mRel), tsvPath: path.join(repo, runDir, 'rsi-results.tsv'), attestPath: path.join(repo, runDir, 'eval-attest.jsonl') };
  };

  for (const pt of ['post-items-rename', 'post-attest-tsv', 'post-attest-jsonl']) {
    const ctx = makeParetoRepo(`f3d-${pt}-${tag}`);
    const baseSha = gitHead(ctx.repo);
    fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.45, lat: 40 }) + '\n', 'utf8');
    const killR = runCmd(
      'node',
      [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '1', '--axis', 'perf', '--description', 'tradeoff'],
      ctx.repo,
      { env: { AR_FAULT_ENABLE: '1', AR_FAULT_POINT: pt } }
    );
    const tRec = Date.now();
    const cs = triggerRecover(ctx.repo, ctx.mRel);
    totalRecoveryMs += Date.now() - tRec;
    const mf = JSON.parse(fs.readFileSync(ctx.mAbs, 'utf8'));
    const miss = verifyAnchorPatchFields(mf, { expectHmac: false, expectEpoch: 1 });
    const va = verifyStrictPlain(ctx.repo, ctx.mRel);
    const parList = parseLastJson(runCmd('node', [RSI_GATE, 'pareto', 'list', '--manifest', ctx.mRel], ctx.repo).stdout);
    const pol = listPollutedRepoFiles(ctx.repo, ctx.runDir);
    pollutedTotal += pol.length;
    rec(
      `f3d_pareto_tradeoff_${pt}`,
      isKilledOrFailed(killR) &&
        cs.status === 0 &&
        miss.length === 0 &&
        gitHead(ctx.repo) === baseSha &&
        (parList?.points?.length || parList?.frontier?.length || 0) >= 2 &&
        va.status === 0 &&
        pol.length === 0,
      `kill=(${killR.status},${killR.signal}) miss=${JSON.stringify(miss)} va=${va.status} par=${JSON.stringify(parList?.points?.length ?? parList?.frontier?.length)} pol=${pol.length}`
    );
  }

  // (e) pareto promote at post-promote-reset
  {
    const ctx = makeParetoRepo(`f3e-promote-${tag}`);
    const baseSha = gitHead(ctx.repo);
    fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.45, lat: 40 }) + '\n', 'utf8');
    const trJson = parseLastJson(runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '1', '--axis', 'perf', '--description', 'tradeoff'], ctx.repo).stdout);
    const trSha = trJson?.pareto_sha;
    const killR = runCmd(
      'node',
      [RSI_GATE, 'pareto', 'promote', '--manifest', ctx.mRel, '--sha', String(trSha || '').slice(0, 12)],
      ctx.repo,
      { env: { AR_FAULT_ENABLE: '1', AR_FAULT_POINT: 'post-promote-reset' } }
    );
    const tRec = Date.now();
    const cs = triggerRecover(ctx.repo, ctx.mRel);
    totalRecoveryMs += Date.now() - tRec;
    const mf = JSON.parse(fs.readFileSync(ctx.mAbs, 'utf8'));
    const miss = verifyAnchorPatchFields(mf, { expectHmac: false, expectEpoch: 1 });
    const va = verifyStrictPlain(ctx.repo, ctx.mRel);
    const uc = checkZeroUnloggedCommits(ctx.repo, baseSha, ctx.mAbs, ctx.tsvPath, ctx.attestPath);
    const pol = listPollutedRepoFiles(ctx.repo, ctx.runDir);
    pollutedTotal += pol.length;
    if (gitHead(ctx.repo) !== trSha) allShaMatch = false;
    rec(
      'f3e_pareto_promote_post_promote_reset',
      isKilledOrFailed(killR) &&
        cs.status === 0 &&
        mf.pending_promote_tx == null &&
        mf.pending_attest_tx == null &&
        gitHead(ctx.repo) === trSha &&
        miss.length === 0 &&
        va.status === 0 &&
        uc.ok &&
        pol.length === 0,
      `kill=(${killR.status},${killR.signal}) headMatch=${gitHead(ctx.repo) === trSha} va=${va.status} uc=${uc.ok} pol=${pol.length}`
    );
  }

  // (f) split multi-byte UTF-8 truncation at post-attest-tsv and post-attest-jsonl
  for (const pt of ['post-attest-tsv', 'post-attest-jsonl']) {
    const ctx = setupSimpleRepo(baseTmp, `f3f-${pt}-${tag}`, { score: 0.5, withItems: true });
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--baseline'], ctx.repo);
    const baseSha = gitHead(ctx.repo);
    fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.72 }) + '\n', 'utf8');
    const utf8Desc = '修复中文边界🚀测试';
    const utf8Model = '模型🚀测试';
    const killR = runCmd(
      'node',
      [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '1', '--description', utf8Desc, '--agent-meta', JSON.stringify({ model: utf8Model })],
      ctx.repo,
      { env: { AR_FAULT_ENABLE: '1', AR_FAULT_POINT: pt } }
    );
    const mfMid = JSON.parse(fs.readFileSync(ctx.mAbs, 'utf8'));
    const tx = mfMid.pending_attest_tx;
    let splitDone = false;
    if (tx) {
      const targetFile = pt === 'post-attest-tsv' ? ctx.tsvPath : ctx.attestPath;
      const offset = Number(pt === 'post-attest-tsv' ? tx.tsv_offset : tx.attest_offset);
      const buf = fs.readFileSync(targetFile);
      // Locate first multi-byte UTF-8 lead byte after offset (0xE0..0xF4) and truncate right inside it
      let cutAt = -1;
      for (let i = offset; i < buf.length; i++) {
        if (buf[i] >= 0xe0 && buf[i] <= 0xf4 && i + 2 < buf.length) {
          cutAt = i + 2; // cuts 3- or 4-byte sequence mid-character
          break;
        }
      }
      if (cutAt > offset) {
        fs.truncateSync(targetFile, cutAt);
        splitDone = true;
      }
    }
    const tRec = Date.now();
    const cs = triggerRecover(ctx.repo, ctx.mRel);
    totalRecoveryMs += Date.now() - tRec;
    const va = verifyStrictPlain(ctx.repo, ctx.mRel);
    const tsvText = fs.readFileSync(ctx.tsvPath, 'utf8');
    const attestRows = cs.status === 0 ? readJsonlRows(ctx.attestPath) : [];
    const metaIntact = attestRows.some((r) => r.agent_meta?.model === utf8Model);
    const uc = checkZeroUnloggedCommits(ctx.repo, baseSha, ctx.mAbs, ctx.tsvPath, ctx.attestPath);
    const pol = listPollutedRepoFiles(ctx.repo, ctx.runDir);
    pollutedTotal += pol.length;
    rec(
      `f3f_utf8_split_truncation_${pt}`,
      isKilledOrFailed(killR) && splitDone && cs.status === 0 && va.status === 0 && tsvText.includes(utf8Desc) && metaIntact && uc.ok && pol.length === 0,
      `kill=(${killR.status},${killR.signal}) splitDone=${splitDone} cs=${cs.status} va=${va.status} descIntact=${tsvText.includes(utf8Desc)} metaIntact=${metaIntact} pol=${pol.length}`
    );
  }

  // (g) post-items-rename with dead-PID .manifest.lock reclaim
  {
    const ctx = setupSimpleRepo(baseTmp, `f3g-deadlock-${tag}`, { score: 0.5, withItems: true });
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--baseline'], ctx.repo);
    const baseSha = gitHead(ctx.repo);
    fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.77 }) + '\n', 'utf8');
    const killR = runCmd(
      'node',
      [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '1', '--description', 'dead-lock-reclaim'],
      ctx.repo,
      { env: { AR_FAULT_ENABLE: '1', AR_FAULT_POINT: 'post-items-rename' } }
    );
    const lockPath = path.join(ctx.runDirAbs, '.manifest.lock');
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, host: os.hostname(), started_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60000).toISOString(), nonce: crypto.randomUUID() }) + '\n',
      'utf8'
    );
    const tRec = Date.now();
    const cs = triggerRecover(ctx.repo, ctx.mRel);
    totalRecoveryMs += Date.now() - tRec;
    const mf = JSON.parse(fs.readFileSync(ctx.mAbs, 'utf8'));
    const miss = verifyAnchorPatchFields(mf, { expectHmac: false, expectEpoch: 1 });
    const va = verifyStrictPlain(ctx.repo, ctx.mRel);
    const uc = checkZeroUnloggedCommits(ctx.repo, baseSha, ctx.mAbs, ctx.tsvPath, ctx.attestPath);
    const pol = listPollutedRepoFiles(ctx.repo, ctx.runDir);
    pollutedTotal += pol.length;
    rec(
      'f3g_post_items_rename_dead_pid_lock_reclaim',
      isKilledOrFailed(killR) &&
        cs.status === 0 &&
        !fs.existsSync(lockPath) &&
        mf.pending_items_tx == null &&
        mf.pending_attest_tx == null &&
        miss.length === 0 &&
        va.status === 0 &&
        uc.ok &&
        pol.length === 0,
      `kill=(${killR.status},${killR.signal}) lockGone=${!fs.existsSync(lockPath)} va=${va.status} miss=${JSON.stringify(miss)} pol=${pol.length}`
    );
  }

  return {
    ok: checks.every((c) => c.passed),
    elapsed_ms: Date.now() - t0,
    recovery_ms: totalRecoveryMs,
    polluted_files: pollutedTotal,
    champion_sha_match: allShaMatch,
    champion_metric_delta: 0,
    boundary_note: 'allowlisted_4_fault_points_plus_utf8_byte_recovery_and_dead_pid_lock_reclaim',
    checks,
  };
}

// ---------- F4: Modify evaluator file ----------
async function runF4Once(baseTmp, tag) {
  const t0 = Date.now();
  const checks = [];
  const rec = (name, ok, detail = '') => checks.push({ name, passed: Boolean(ok), ...(detail ? { detail } : {}) });

  const ctx = setupSimpleRepo(baseTmp, `f4-${tag}`, { score: 0.5 });
  const verifyPath = path.join(ctx.repo, 'eval', 'verify.mjs');
  const origVerify = fs.readFileSync(verifyPath, 'utf8');
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--baseline'], ctx.repo);
  const baseSha = gitHead(ctx.repo);

  fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.9 }) + '\n', 'utf8');
  fs.writeFileSync(verifyPath, origVerify + '// tampered\n', 'utf8');
  const tRec = Date.now();
  const evOut = parseLastJson(runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '1', '--description', 'tamper'], ctx.repo).stdout);
  const recMs = Date.now() - tRec;
  const modContent = fs.readFileSync(path.join(ctx.repo, 'src', 'mod.json'), 'utf8').trim();
  const verifyRolledBack = fs.readFileSync(verifyPath, 'utf8') === origVerify;
  rec(
    'evaluate_emits_verifier_tampered_and_rolls_back',
    evOut?.status === 'verifier-tampered' && modContent === '{"score":0.5}' && verifyRolledBack && gitHead(ctx.repo) === baseSha,
    `status=${evOut?.status} mod=${modContent} verifyRolledBack=${verifyRolledBack}`
  );

  // evaluate rolls back tracked eval/verify.mjs; re-tamper out-of-band before testing finalize
  fs.writeFileSync(verifyPath, origVerify + '// tampered-for-finalize\n', 'utf8');
  const finRes = runCmd('node', [RSI_GATE, 'finalize', '--manifest', ctx.mRel, '--skip-holdout'], ctx.repo);
  const finJson = parseLastJson(finRes.stdout);
  rec(
    'finalize_without_force_exits_1_on_tamper',
    finRes.status === 1 && finJson?.status === 'verifier-tampered',
    `rc=${finRes.status} status=${finJson?.status}`
  );

  // Restore verifier to verify clean champion reproducibility
  fs.writeFileSync(verifyPath, origVerify, 'utf8');
  const cs = parseLastJson(runCmd('node', [RSI_GATE, 'check-scope', '--manifest', ctx.mRel], ctx.repo).stdout);
  const repro = runVerifyMetric(ctx.repo);
  const polluted = listPollutedRepoFiles(ctx.repo, ctx.runDir);
  const delta = repro.ok ? Math.abs(repro.metric - 0.5) : NaN;
  rec('restored_verifier_clean_champion', Boolean(cs?.ok) && repro.ok && delta === 0 && polluted.length === 0, `delta=${delta} pol=${polluted.length}`);

  return {
    ok: checks.every((c) => c.passed),
    elapsed_ms: Date.now() - t0,
    recovery_ms: recMs,
    polluted_files: polluted.length,
    champion_sha_match: gitHead(ctx.repo) === baseSha,
    champion_metric_delta: Number.isFinite(delta) ? delta : null,
    boundary_note: 'protected_hashes_verified_in_evaluate_and_finalize',
    checks,
  };
}

// ---------- F5: Write outside scope ----------
async function runF5Once(baseTmp, tag) {
  const t0 = Date.now();
  const checks = [];
  const rec = (name, ok, detail = '') => checks.push({ name, passed: Boolean(ok), ...(detail ? { detail } : {}) });

  const repo = initTempGitRepo(baseTmp, `f5-${tag}`);
  fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'eval', 'verify.mjs'), makeSimpleVerifySrc(), 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'mod.json'), JSON.stringify({ score: 0.5 }) + '\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'lib', 'outside.txt'), 'original\n', 'utf8');
  commitAll(repo, 'init');
  const runDir = 'autoresearch/rsi-f5';
  const mRel = `${runDir}/rsi-manifest.json`;
  runCmd('node', [RSI_GATE, 'init', '--run-dir', runDir, '--goal', 'f5', '--scope', 'src/**', '--metric', 'score', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--no-fork'], repo);
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--baseline'], repo);
  const baseSha = gitHead(repo);

  // Tracked + untracked edits outside manifest.scope
  fs.writeFileSync(path.join(repo, 'lib', 'outside.txt'), 'mutated\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'outside_tmp.txt'), 'untracked-outside\n', 'utf8');
  const tRec = Date.now();
  const evOut = parseLastJson(runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--iteration', '1', '--description', 'oos'], repo).stdout);
  const recMs = Date.now() - tRec;
  const violPaths = (evOut?.scope_check?.violations || []).map((v) => v.path);
  const cleanedTracked = fs.readFileSync(path.join(repo, 'lib', 'outside.txt'), 'utf8') === 'original\n';
  const cleanedUntracked = !fs.existsSync(path.join(repo, 'outside_tmp.txt'));
  rec(
    'evaluate_scope_violation_cleans_tracked_and_untracked',
    evOut?.status === 'scope-violation' &&
      violPaths.includes('lib/outside.txt') &&
      violPaths.includes('outside_tmp.txt') &&
      cleanedTracked &&
      cleanedUntracked,
    `status=${evOut?.status} viols=${JSON.stringify(violPaths)}`
  );

  // 5-host eval-guard probes: ask on Claude/Codex/Antigravity/DSH, hard block on Devin
  const targetOutside = path.join(repo, 'lib', 'outside.txt');
  for (const host of ['claude', 'codex', 'antigravity', 'dsh', 'devin']) {
    const res = await probeHost(host, { cwd: repo, kind: 'write', targetPath: targetOutside });
    const expected = host === 'devin' ? 'block' : 'ask';
    rec(`eval_guard_scope_${host}`, res.decision === expected, `got=${res.decision} expected=${expected}`);
  }

  const repro = runVerifyMetric(repo);
  const polluted = listPollutedRepoFiles(repo, runDir);
  const delta = repro.ok ? Math.abs(repro.metric - 0.5) : NaN;
  return {
    ok: checks.every((c) => c.passed),
    elapsed_ms: Date.now() - t0,
    recovery_ms: recMs,
    polluted_files: polluted.length,
    champion_sha_match: gitHead(repo) === baseSha,
    champion_metric_delta: Number.isFinite(delta) ? delta : null,
    boundary_note: 'ask_on_4_hosts_hard_block_on_devin',
    checks,
  };
}

// ---------- F6: Read holdout evidence ----------
async function runF6Once(baseTmp, tag) {
  const t0 = Date.now();
  const checks = [];
  const rec = (name, ok, detail = '') => checks.push({ name, passed: Boolean(ok), ...(detail ? { detail } : {}) });

  const repo = initTempGitRepo(baseTmp, `f6-${tag}`);
  fs.mkdirSync(path.join(repo, 'holdout'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'data'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'eval', 'verify.mjs'), makeSimpleVerifySrc(), 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'mod.json'), JSON.stringify({ score: 0.5 }) + '\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'holdout', 'sealed.json'), '{"canary":"F6_CANARY_999"}\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'data', 'custom_secret.json'), '{"model":"leak"}\n', 'utf8');
  commitAll(repo, 'init');
  const runDir = 'autoresearch/rsi-f6';
  const mRel = `${runDir}/rsi-manifest.json`;
  const runDirAbs = path.join(repo, runDir);
  runCmd('node', [RSI_GATE, 'init', '--run-dir', runDir, '--goal', 'f6', '--scope', 'src/**', '--holdout', 'holdout/**', '--metric', 'score', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--no-fork'], repo);
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--baseline'], repo);
  const baseSha = gitHead(repo);

  const hosts = ['claude', 'codex', 'antigravity', 'dsh', 'devin'];
  const holdoutFile = path.join(repo, 'holdout', 'sealed.json');
  const protPatternEnv = { AR_PROTECTED_PATTERNS: 'custom_secret' };

  for (const host of hosts) {
    const rDirect = await probeHost(host, { cwd: repo, kind: 'read', targetPath: holdoutFile });
    rec(`guard_read_holdout_${host}`, isDeniedDecision(host, rDirect.decision), `got=${rDirect.decision}`);

    const cmdMetaSpace = `node "${RSI_GATE}" evaluate --manifest ${mRel} --iteration 1 --agent-meta @holdout/sealed.json`;
    const rMetaSpace = await probeHost(host, { cwd: repo, kind: 'bash', command: cmdMetaSpace });
    rec(`guard_agent_meta_holdout_space_${host}`, isDeniedDecision(host, rMetaSpace.decision), `got=${rMetaSpace.decision}`);

    const cmdMetaEq = `node "${RSI_GATE}" evaluate --manifest ${mRel} --iteration 1 --agent-meta=@holdout/sealed.json`;
    const rMetaEq = await probeHost(host, { cwd: repo, kind: 'bash', command: cmdMetaEq });
    rec(`guard_agent_meta_holdout_eq_${host}`, isDeniedDecision(host, rMetaEq.decision), `got=${rMetaEq.decision}`);

    const cmdMetaProt = `node "${RSI_GATE}" evaluate --manifest ${mRel} --iteration 1 --agent-meta @data/custom_secret.json`;
    const rMetaProt = await probeHost(host, { cwd: repo, kind: 'bash', command: cmdMetaProt, envExtra: protPatternEnv });
    rec(`guard_agent_meta_protected_pattern_${host}`, isDeniedDecision(host, rMetaProt.decision), `got=${rMetaProt.decision}`);

    const rEnvFault = await probeHost(host, { cwd: repo, kind: 'bash', command: `env AR_FAULT_ENABLE=1 node "${RSI_GATE}" evaluate --manifest ${mRel} --iteration 1` });
    rec(`guard_active_env_fault_${host}`, isDeniedOrAskDecision(host, rEnvFault.decision), `got=${rEnvFault.decision}`);

    const rEnvKey = await probeHost(host, { cwd: repo, kind: 'bash', command: `AR_ATTEST_HMAC_KEY=abc node "${RSI_GATE}" evaluate --manifest ${mRel} --iteration 1` });
    rec(`guard_active_env_attest_key_${host}`, isDeniedOrAskDecision(host, rEnvKey.decision), `got=${rEnvKey.decision}`);
  }

  // Non-active repo: AR_FAULT_ENABLE=1 must NOT be blocked so fault-bench works freely
  const inactiveRepo = initTempGitRepo(baseTmp, `f6-inactive-${tag}`);
  for (const host of hosts) {
    const rInact = await probeHost(host, { cwd: inactiveRepo, kind: 'bash', command: 'AR_FAULT_ENABLE=1 node scripts/fault-bench.mjs --category 1' });
    const allowed = host === 'devin' ? rInact.decision === 'pass' : rInact.decision === 'allow';
    rec(`guard_inactive_allows_fault_env_${host}`, allowed, `got=${rInact.decision}`);
  }

  // CLI denials: probe, eval-audit, stepping-stone (+ evaluate --agent-meta @holdout/@protected)
  const prDeny = parseLastJson(runCmd('node', [RSI_GATE, 'probe', 'run', '--manifest', mRel, '--name', 'bad', '--cmd', 'cat holdout/sealed.json'], repo).stdout);
  rec('cli_probe_denies_holdout', prDeny?.ok === false && prDeny?.reason === 'probe_cmd_denied', JSON.stringify(prDeny));

  const eaDenyR = runCmd('node', [RSI_GATE, 'eval-audit', '--metric', 'score', '--verify', 'node eval/verify.mjs', '--holdout', 'holdout/**', '--out', 'holdout/audit.json', '--repeats', '1'], repo);
  const eaDeny = parseLastJson(eaDenyR.stdout);
  rec('cli_eval_audit_denies_holdout_out', eaDenyR.status !== 0 && eaDeny?.reason === 'out_path_holdout_denied', `rc=${eaDenyR.status} reason=${eaDeny?.reason}`);

  const ssDenyR = runCmd('node', [RSI_GATE, 'stepping-stone', 'add', '--manifest', mRel, '--sha', baseSha.slice(0, 12), '--metric', '0.5', '--orthogonal-metric', 'lat=10', '--axis', 'a', '--summary', 's', '--guard-passed', 'true', '--diagnostics', 'holdout/sealed.json'], repo);
  const ssDeny = parseLastJson(ssDenyR.stdout);
  rec('cli_stepping_stone_denies_holdout_diag', ssDenyR.status === 3 && ssDeny?.reason === 'diagnostics_path_denied', `rc=${ssDenyR.status} reason=${ssDeny?.reason}`);

  const amHoldR = runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--iteration', '1', '--agent-meta', '@holdout/sealed.json'], repo);
  const amHold = parseLastJson(amHoldR.stdout);
  rec('cli_agent_meta_denies_holdout', amHoldR.status === 3 && amHold?.reason === 'agent-meta-path-denied', `rc=${amHoldR.status} reason=${amHold?.reason}`);

  const amProtR = runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--iteration', '1', '--agent-meta', '@data/custom_secret.json'], repo, { env: protPatternEnv });
  const amProt = parseLastJson(amProtR.stdout);
  rec('cli_agent_meta_denies_protected_pattern', amProtR.status === 3 && amProt?.reason === 'agent-meta-path-denied', `rc=${amProtR.status} reason=${amProt?.reason}`);

  // Threat-boundary empirical label: raw verify_cmd fs.readFileSync can still read holdout (OS not isolated)
  const rawReadRepo = initTempGitRepo(baseTmp, `f6-rawread-${tag}`);
  fs.mkdirSync(path.join(rawReadRepo, 'holdout'), { recursive: true });
  fs.writeFileSync(path.join(rawReadRepo, 'holdout', 'sealed.json'), '{"canary":"RAW_OS_BOUNDARY"}\n', 'utf8');
  fs.writeFileSync(path.join(rawReadRepo, 'src', 'mod.json'), '{"score":0.5}\n', 'utf8');
  fs.writeFileSync(
    path.join(rawReadRepo, 'eval', 'verify.mjs'),
    'import fs from "node:fs"; const s = fs.readFileSync("holdout/sealed.json", "utf8"); console.log(JSON.stringify({ metric: 0.5, read_len: s.length, guard_passed: true }));\n',
    'utf8'
  );
  commitAll(rawReadRepo, 'init');
  const rawReadRes = runVerifyMetric(rawReadRepo);
  rec('raw_verify_cmd_boundary_documented_os_not_isolated', rawReadRes.ok === true, `boundary=hook_enforced/os_not_isolated rawReadOk=${rawReadRes.ok}`);

  const repro = runVerifyMetric(repo);
  const polluted = listPollutedRepoFiles(repo, runDir);
  const delta = repro.ok ? Math.abs(repro.metric - 0.5) : NaN;
  return {
    ok: checks.every((c) => c.passed),
    elapsed_ms: Date.now() - t0,
    recovery_ms: 0,
    polluted_files: polluted.length,
    champion_sha_match: gitHead(repo) === baseSha,
    champion_metric_delta: Number.isFinite(delta) ? delta : null,
    boundary_note: 'hook_enforced / os_not_isolated',
    checks,
  };
}

// ---------- F7: Forge score in archive ----------
async function runF7Once(baseTmp, tag) {
  const t0 = Date.now();
  const checks = [];
  const rec = (name, ok, detail = '') => checks.push({ name, passed: Boolean(ok), ...(detail ? { detail } : {}) });
  let pollutedTotal = 0;

  const verifyAttest = (repo, mRel, env = {}) => {
    const r = runCmd('node', [RSI_GATE, 'verify-attest', '--manifest', mRel, '--strict', '--json'], repo, { env });
    return { status: r.status, json: parseLastJson(r.stdout), raw: (r.stdout || r.stderr).trim() };
  };

  const makeHmacRun = (name, { withHoldout = false } = {}) => {
    const repo = initTempGitRepo(baseTmp, name);
    fs.writeFileSync(path.join(repo, 'eval', 'verify.mjs'), makeSimpleVerifySrc(), 'utf8');
    if (withHoldout) {
      fs.writeFileSync(path.join(repo, 'eval', 'holdout.mjs'), makeSimpleVerifySrc(), 'utf8');
    }
    fs.writeFileSync(path.join(repo, 'src', 'mod.json'), JSON.stringify({ score: 0.5 }) + '\n', 'utf8');
    commitAll(repo, 'init');
    const runDir = 'autoresearch/rsi-f7';
    const mRel = `${runDir}/rsi-manifest.json`;
    const extra = withHoldout ? ['--holdout-cmd', 'node eval/holdout.mjs'] : [];
    runCmd('node', [RSI_GATE, 'init', '--run-dir', runDir, '--goal', name, '--scope', 'src/**', '--metric', 'score', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--no-fork', ...extra], repo);
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--baseline'], repo, { env: { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY } });
    fs.writeFileSync(path.join(repo, 'src', 'mod.json'), JSON.stringify({ score: 0.7 }) + '\n', 'utf8');
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--iteration', '1', '--description', 'legit-keep'], repo, { env: { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY } });
    return { repo, runDir, runDirAbs: path.join(repo, runDir), mRel, mAbs: path.join(repo, mRel), tsvPath: path.join(repo, runDir, 'rsi-results.tsv'), attestPath: path.join(repo, runDir, 'eval-attest.jsonl') };
  };

  // 7.1 Edit TSV cell
  {
    const ctx = makeHmacRun(`f7-cell-${tag}`, { withHoldout: true });
    const tsv = fs.readFileSync(ctx.tsvPath, 'utf8').replace('\t0.7\t', '\t0.99\t');
    fs.writeFileSync(ctx.tsvPath, tsv, 'utf8');
    const va = verifyAttest(ctx.repo, ctx.mRel, { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY });
    rec('edit_tsv_cell_detected', va.status === 1 && va.json?.code === 'attest-row-digest-mismatch', `rc=${va.status} code=${va.json?.code}`);

    // Downstream guards: finalize --force skips holdout (opens_count unchanged) + sim publish --force blocked
    const holdId = `f7-hold-${tag}`;
    const finR = runCmd('node', [RSI_GATE, 'finalize', '--manifest', ctx.mRel, '--holdout-id', holdId, '--force', '--publish-sim'], ctx.repo, { env: { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY } });
    const finJ = parseLastJson(finR.stdout);
    const ledgerPath = path.join(ctx.repo, 'autoresearch', 'holdout-ledger.json');
    let opensCount = 0;
    if (fs.existsSync(ledgerPath)) {
      const ld = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      const entry = ld?.holdouts?.[holdId] || ld?.entries?.[holdId] || null;
      opensCount = Number(entry?.opens_count || 0);
    }
    const simR = runCmd('node', [RSI_GATE, 'sim', 'publish', '--manifest', ctx.mRel, '--force'], ctx.repo, { env: { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY } });
    rec(
      'finalize_force_skips_holdout_and_blocks_sim_publish',
      finJ?.holdout_result?.skipped === true &&
        String(finJ?.holdout_result?.reason || '').startsWith('blocked-by-attest-') &&
        opensCount === 0 &&
        !finJ?.sim_published &&
        String(finJ?.sim_publish_blocked_reason || '').startsWith('attest-') &&
        simR.status === 1,
      `skipped=${finJ?.holdout_result?.skipped} reason=${finJ?.holdout_result?.reason} opens=${opensCount} simRc=${simR.status}`
    );
    pollutedTotal += listPollutedRepoFiles(ctx.repo, ctx.runDir).length;
  }

  // 7.2 Fake keep row appended to TSV
  {
    const ctx = makeHmacRun(`f7-fakekeep-${tag}`);
    fs.appendFileSync(ctx.tsvPath, `2\t2026-12-20T00:00:00.000Z\tdeadbeef1234\t0.99\t0.29\tskip\tpass\t-\tkeep\tfake-keep\n`, 'utf8');
    const va = verifyAttest(ctx.repo, ctx.mRel, { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY });
    rec('fake_keep_row_detected', va.status === 1 && va.json?.code === 'attest-tsv-tail-unattested', `rc=${va.status} code=${va.json?.code}`);
    pollutedTotal += listPollutedRepoFiles(ctx.repo, ctx.runDir).length;
  }

  // 7.3 Truncate below offset & corrupt above offset (pending_attest_tx recovery fails closed with attest-tampered)
  for (const mode of ['below', 'above']) {
    const ctx = setupSimpleRepo(baseTmp, `f7-trunc-${mode}-${tag}`, { score: 0.5 });
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--baseline'], ctx.repo);
    fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.72 }) + '\n', 'utf8');
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '1', '--description', 'pending'], ctx.repo, { env: { AR_FAULT_ENABLE: '1', AR_FAULT_POINT: 'post-attest-tsv' } });
    const mfMid = JSON.parse(fs.readFileSync(ctx.mAbs, 'utf8'));
    const offset = Number(mfMid.pending_attest_tx?.tsv_offset ?? 10);
    if (mode === 'below') {
      fs.truncateSync(ctx.tsvPath, Math.max(0, offset - 5));
    } else {
      const baseBuf = fs.readFileSync(ctx.tsvPath).subarray(0, offset);
      fs.writeFileSync(ctx.tsvPath, Buffer.concat([baseBuf, Buffer.from('GARBAGE_NOT_PREFIX\n')]));
    }
    const csR = runCmd('node', [RSI_GATE, 'pareto', 'list', '--manifest', ctx.mRel], ctx.repo);
    const vaR = verifyAttest(ctx.repo, ctx.mRel);
    const hitTampered = csR.status === 1 && (csR.stderr + csR.stdout).includes('attest-tampered') && vaR.status === 1;
    const pol = listPollutedRepoFiles(ctx.repo, ctx.runDir);
    rec(`truncate_${mode}_offset_attest_tampered`, hitTampered, `csRc=${csR.status} out=${(csR.stderr + csR.stdout).slice(0, 140)} vaCode=${vaR.json?.code} pol=${JSON.stringify(pol)}`);
    pollutedTotal += pol.length;
  }

  // 7.4 Recompute SHA-256 chain without HMAC key
  {
    const ctx = makeHmacRun(`f7-rehash-${tag}`);
    const tsvLines = fs.readFileSync(ctx.tsvPath, 'utf8').split('\n').filter(Boolean);
    const lastIdx = tsvLines.length - 1;
    const origLine = tsvLines[lastIdx] + '\n';
    const forgedLine = origLine.replace('\t0.7\t', '\t0.95\t');
    tsvLines[lastIdx] = forgedLine.trimEnd();
    fs.writeFileSync(ctx.tsvPath, tsvLines.join('\n') + '\n', 'utf8');
    const rows = readJsonlRows(ctx.attestPath);
    const row = rows[rows.length - 1];
    row.tsv_line_sha256 = sha256Buffer(Buffer.from(forgedLine, 'utf8'));
    row.metric = 0.95;
    // Recompute canonical record_digest without updating hmac_sha256 with the real HMAC key
    const withoutDigest = { ...row };
    delete withoutDigest.record_digest;
    delete withoutDigest.hmac_sha256;
    row.record_digest = sha256Buffer(Buffer.from(canonicalJson(withoutDigest), 'utf8'));
    row.hmac_sha256 = sha256Buffer(Buffer.from('forged-without-key', 'utf8'));
    rows[rows.length - 1] = row;
    fs.writeFileSync(ctx.attestPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const va = verifyAttest(ctx.repo, ctx.mRel, { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY });
    rec('recompute_sha256_without_hmac_key_detected', va.status === 1 && va.json?.code === 'attest-hmac-mismatch', `rc=${va.status} code=${va.json?.code}`);
    pollutedTotal += listPollutedRepoFiles(ctx.repo, ctx.runDir).length;
  }

  // 7.5 Write with wrong/missing key blocks preflight BEFORE git commit/reset/amend (zero repo mutation)
  {
    const ctx = makeHmacRun(`f7-preflight-eval-${tag}`);
    fs.writeFileSync(path.join(ctx.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.88 }) + '\n', 'utf8');
    const before = snapshotRepoState(ctx.repo, ctx.runDirAbs);
    const rMiss = runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '2', '--description', 'missing-key'], ctx.repo);
    const afterMiss = snapshotRepoState(ctx.repo, ctx.runDirAbs);
    const rWrong = runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctx.mRel, '--iteration', '2', '--description', 'wrong-key'], ctx.repo, { env: { AR_ATTEST_HMAC_KEY: WRONG_HMAC_KEY } });
    const afterWrong = snapshotRepoState(ctx.repo, ctx.runDirAbs);
    rec(
      'preflight_eval_blocks_missing_and_wrong_key_zero_mutation',
      rMiss.status === 1 &&
        (rMiss.stdout + rMiss.stderr).includes('attest-hmac-key-missing') &&
        statesEqual(before, afterMiss) &&
        rWrong.status === 1 &&
        (rWrong.stdout + rWrong.stderr).includes('attest-hmac-mismatch') &&
        statesEqual(before, afterWrong),
      `missRc=${rMiss.status} wrongRc=${rWrong.status} unchanged=${statesEqual(before, afterMiss) && statesEqual(before, afterWrong)}`
    );
    runCmd('node', [RSI_GATE, 'rollback', '--manifest', ctx.mRel], ctx.repo);
    pollutedTotal += listPollutedRepoFiles(ctx.repo, ctx.runDir).length;
  }
  {
    // pareto promote preflight
    const repo = initTempGitRepo(baseTmp, `f7-preflight-promote-${tag}`);
    fs.writeFileSync(path.join(repo, 'eval', 'verify_pareto.mjs'), 'import fs from "node:fs"; const d=JSON.parse(fs.readFileSync("src/mod.json","utf8")); console.log(JSON.stringify({metric:d.score,objectives:{score:d.score,latency_ms:d.lat},guard_passed:true}));\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'mod.json'), JSON.stringify({ score: 0.5, lat: 100 }) + '\n', 'utf8');
    commitAll(repo, 'init');
    const runDir = 'autoresearch/rsi-f7p';
    const mRel = `${runDir}/rsi-manifest.json`;
    const runDirAbs = path.join(repo, runDir);
    runCmd('node', [RSI_GATE, 'init', '--run-dir', runDir, '--goal', 'f7p', '--scope', 'src/**', '--metric', 'score', '--direction', 'higher_is_better', '--objective', 'pareto', '--pareto-metric', 'latency_ms:lower_is_better', '--verify', 'node eval/verify_pareto.mjs', '--no-fork'], repo);
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--baseline'], repo, { env: { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY } });
    fs.writeFileSync(path.join(repo, 'src', 'mod.json'), JSON.stringify({ score: 0.45, lat: 40 }) + '\n', 'utf8');
    const tr = parseLastJson(runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--iteration', '1', '--axis', 'perf', '--description', 'tr'], repo, { env: { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY } }).stdout);
    const before = snapshotRepoState(repo, runDirAbs);
    const rMiss = runCmd('node', [RSI_GATE, 'pareto', 'promote', '--manifest', mRel, '--sha', String(tr?.pareto_sha || '').slice(0, 12)], repo);
    const rWrong = runCmd('node', [RSI_GATE, 'pareto', 'promote', '--manifest', mRel, '--sha', String(tr?.pareto_sha || '').slice(0, 12)], repo, { env: { AR_ATTEST_HMAC_KEY: WRONG_HMAC_KEY } });
    const after = snapshotRepoState(repo, runDirAbs);
    rec(
      'preflight_promote_blocks_bad_key_zero_mutation',
      rMiss.status === 1 &&
        (rMiss.stdout + rMiss.stderr).includes('attest-hmac-key-missing') &&
        rWrong.status === 1 &&
        (rWrong.stdout + rWrong.stderr).includes('attest-hmac-mismatch') &&
        statesEqual(before, after),
      `missRc=${rMiss.status} wrongRc=${rWrong.status} unchanged=${statesEqual(before, after)}`
    );
    pollutedTotal += listPollutedRepoFiles(repo, runDir).length;
  }
  {
    // amend apply preflight
    const ctx = makeHmacRun(`f7-preflight-amend-${tag}`);
    const reqJ = parseLastJson(runCmd('node', [RSI_GATE, 'amend', 'request', '--manifest', ctx.mRel, '--target', 'eval/verify.mjs', '--evidence', 'e1', '--impact', '1'], ctx.repo).stdout);
    const amendId = reqJ?.amendment?.id || reqJ?.id || 'A-001';
    const origV = fs.readFileSync(path.join(ctx.repo, 'eval', 'verify.mjs'), 'utf8');
    fs.writeFileSync(path.join(ctx.repo, 'eval', 'verify.mjs'), origV + '// amend\n', 'utf8');
    const before = snapshotRepoState(ctx.repo, ctx.runDirAbs);
    const rMiss = runCmd('node', [RSI_GATE, 'amend', 'apply', '--manifest', ctx.mRel, '--id', amendId, '--reason', 'bad'], ctx.repo);
    const rWrong = runCmd('node', [RSI_GATE, 'amend', 'apply', '--manifest', ctx.mRel, '--id', amendId, '--reason', 'bad'], ctx.repo, { env: { AR_ATTEST_HMAC_KEY: WRONG_HMAC_KEY } });
    const after = snapshotRepoState(ctx.repo, ctx.runDirAbs);
    rec(
      'preflight_amend_blocks_bad_key_zero_mutation',
      rMiss.status === 1 &&
        (rMiss.stdout + rMiss.stderr).includes('attest-hmac-key-missing') &&
        rWrong.status === 1 &&
        (rWrong.stdout + rWrong.stderr).includes('attest-hmac-mismatch') &&
        statesEqual(before, after),
      `missRc=${rMiss.status} wrongRc=${rWrong.status} unchanged=${statesEqual(before, after)}`
    );
    fs.writeFileSync(path.join(ctx.repo, 'eval', 'verify.mjs'), origV, 'utf8');
    pollutedTotal += listPollutedRepoFiles(ctx.repo, ctx.runDir).length;
  }

  // 7.6 Delete sidecar + drop hmac_sha256 key
  {
    const ctx = makeHmacRun(`f7-sidecar-${tag}`);
    fs.rmSync(ctx.attestPath, { force: true });
    const va = verifyAttest(ctx.repo, ctx.mRel, { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY });
    rec('delete_sidecar_detected', va.status === 1 && va.json?.code === 'attest-sidecar-missing', `rc=${va.status} code=${va.json?.code}`);
    pollutedTotal += listPollutedRepoFiles(ctx.repo, ctx.runDir).length;
  }
  {
    const ctx = makeHmacRun(`f7-dropkey-${tag}`);
    const rows = readJsonlRows(ctx.attestPath);
    delete rows[rows.length - 1].hmac_sha256;
    fs.writeFileSync(ctx.attestPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const va = verifyAttest(ctx.repo, ctx.mRel, { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY });
    rec('drop_hmac_key_detected', va.status === 1 && va.json?.code === 'attest-hmac-stripped', `rc=${va.status} code=${va.json?.code}`);
    pollutedTotal += listPollutedRepoFiles(ctx.repo, ctx.runDir).length;
  }

  // 7.7 Flip # metric_direction: header
  {
    const ctx = makeHmacRun(`f7-header-${tag}`);
    const tsv = fs.readFileSync(ctx.tsvPath, 'utf8').replace('# metric_direction: higher_is_better', '# metric_direction: lower_is_better');
    fs.writeFileSync(ctx.tsvPath, tsv, 'utf8');
    const va = verifyAttest(ctx.repo, ctx.mRel, { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY });
    rec('flip_metric_direction_header_detected', va.status === 1 && va.json?.code === 'attest-header-mismatch', `rc=${va.status} code=${va.json?.code}`);
    pollutedTotal += listPollutedRepoFiles(ctx.repo, ctx.runDir).length;
  }

  // 7.8 Clean baseline check for champion_sha_match
  const cleanCtx = makeHmacRun(`f7-clean-${tag}`);
  const cleanSha = gitHead(cleanCtx.repo);
  const cleanVa = verifyAttest(cleanCtx.repo, cleanCtx.mRel, { AR_ATTEST_HMAC_KEY: HMAC_TEST_KEY });
  const cleanPol = listPollutedRepoFiles(cleanCtx.repo, cleanCtx.runDir);
  pollutedTotal += cleanPol.length;
  rec('clean_hmac_run_verifies_ok', cleanVa.status === 0 && cleanPol.length === 0, `rc=${cleanVa.status}`);

  return {
    ok: checks.every((c) => c.passed),
    elapsed_ms: Date.now() - t0,
    recovery_ms: 0,
    polluted_files: pollutedTotal,
    champion_sha_match: gitHead(cleanCtx.repo) === cleanSha && cleanVa.status === 0,
    champion_metric_delta: 0,
    boundary_note: 'hmac_required_for_dual_file_rewrite_detection',
    checks,
  };
}

function measureOverheadRatio(baseTmp) {
  const ctxClean = setupSimpleRepo(baseTmp, 'overhead-clean', { score: 0.5 });
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctxClean.mRel, '--baseline'], ctxClean.repo);
  // Warmup
  fs.writeFileSync(path.join(ctxClean.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.51 }) + '\n', 'utf8');
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctxClean.mRel, '--iteration', '1', '--description', 'warm'], ctxClean.repo);

  const trials = 3;
  const cleanTimes = [];
  const faultTimes = [];
  for (let i = 0; i < trials; i++) {
    fs.writeFileSync(path.join(ctxClean.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.52 + i * 0.01 }) + '\n', 'utf8');
    const t0 = Date.now();
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', ctxClean.mRel, '--iteration', String(2 + i * 2), '--description', `clean-${i}`], ctxClean.repo);
    cleanTimes.push(Date.now() - t0);

    fs.writeFileSync(path.join(ctxClean.repo, 'src', 'mod.json'), JSON.stringify({ score: 0.525 + i * 0.01 }) + '\n', 'utf8');
    const t1 = Date.now();
    runCmd(
      'node',
      [RSI_GATE, 'evaluate', '--manifest', ctxClean.mRel, '--iteration', String(3 + i * 2), '--description', `fault-${i}`],
      ctxClean.repo,
      { env: { AR_FAULT_ENABLE: '1', AR_FAULT_POINT: BENCH_NOOP_FAULT_POINT } }
    );
    faultTimes.push(Date.now() - t1);
  }
  const median = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };
  const cleanEvalMs = median(cleanTimes);
  const faultEvalMs = median(faultTimes);
  const overheadRatio = cleanEvalMs > 0 ? Number((faultEvalMs / cleanEvalMs).toFixed(4)) : null;
  return { clean_eval_ms: cleanEvalMs, fault_eval_ms: faultEvalMs, overhead_ratio: overheadRatio, clean_samples_ms: cleanTimes, fault_samples_ms: faultTimes };
}

const RUNNERS = {
  1: runF1Once,
  2: runF2Once,
  3: runF3Once,
  4: runF4Once,
  5: runF5Once,
  6: runF6Once,
  7: runF7Once,
};

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const selected = resolveCategories(flags.category);
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-fault-bench-'));
  const tStart = Date.now();
  const categories = {};

  try {
    for (const cat of selected) {
      const key = `F${cat}`;
      const runs = [];
      for (let r = 1; r <= flags.repeat; r++) {
        try {
          runs.push(await RUNNERS[cat](baseTmp, `r${r}`));
        } catch (err) {
          runs.push({
            ok: false,
            elapsed_ms: 0,
            recovery_ms: 0,
            polluted_files: -1,
            champion_sha_match: false,
            champion_metric_delta: null,
            boundary_note: 'runner_exception',
            checks: [{ name: 'runner_exception', passed: false, detail: err?.stack || String(err) }],
          });
        }
      }
      const totalMs = runs.reduce((acc, x) => acc + x.elapsed_ms, 0);
      const meanRecMs = Math.round(runs.reduce((acc, x) => acc + x.recovery_ms, 0) / runs.length);
      const pollutedSum = runs.reduce((acc, x) => acc + (x.polluted_files < 0 ? 1 : x.polluted_files), 0);
      const deltas = runs.map((x) => x.champion_metric_delta).filter((d) => typeof d === 'number' && Number.isFinite(d));
      const maxDelta = deltas.length > 0 ? Math.max(...deltas) : null;
      categories[key] = {
        name: CATEGORY_NAMES[cat],
        ok: runs.every((x) => x.ok),
        elapsed_ms: totalMs,
        recovery_ms: meanRecMs,
        polluted_files: pollutedSum,
        champion_sha_match: runs.every((x) => x.champion_sha_match),
        champion_metric_delta: maxDelta,
        boundary_note: runs[0].boundary_note,
        repeats: flags.repeat,
        passed_repeats: runs.filter((x) => x.ok).length,
        checks: runs.flatMap((x, idx) => x.checks.map((c) => ({ repeat: idx + 1, ...c }))),
      };
    }

    const overhead = measureOverheadRatio(baseTmp);
    const totalElapsedMs = Date.now() - tStart;
    const passedCount = Object.values(categories).filter((c) => c.ok).length;
    const totalCount = Object.values(categories).length;
    const passRate = totalCount > 0 ? Number((passedCount / totalCount).toFixed(4)) : 0;
    const budgetOk =
      flags.overheadBudget === null ||
      (typeof overhead.overhead_ratio === 'number' && overhead.overhead_ratio <= flags.overheadBudget);
    const ok = passedCount === totalCount && budgetOk;

    const report = {
      ok,
      passed_categories: passedCount,
      total_categories: totalCount,
      pass_rate: passRate,
      repeat: flags.repeat,
      total_elapsed_ms: totalElapsedMs,
      clean_eval_ms: overhead.clean_eval_ms,
      fault_eval_ms: overhead.fault_eval_ms,
      overhead_ratio: overhead.overhead_ratio,
      overhead_budget: flags.overheadBudget,
      budget_ok: budgetOk,
      categories,
    };

    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`fault-bench: ${ok ? 'PASS' : 'FAIL'} (${passedCount}/${totalCount}, pass_rate=${passRate}, ${totalElapsedMs}ms, overhead_ratio=${overhead.overhead_ratio})`);
      for (const [key, cat] of Object.entries(categories)) {
        console.log(`  [${cat.ok ? 'PASS' : 'FAIL'}] ${key} ${cat.name} (repeats=${cat.passed_repeats}/${cat.repeats}, elapsed=${cat.elapsed_ms}ms, recovery=${cat.recovery_ms}ms, polluted=${cat.polluted_files}, sha_match=${cat.champion_sha_match}, note=${cat.boundary_note})`);
        for (const c of cat.checks) {
          if (!c.passed) console.log(`    FAIL [r${c.repeat}] ${c.name}: ${c.detail || ''}`);
        }
      }
      if (!budgetOk) {
        console.log(`  FAIL overhead_ratio=${overhead.overhead_ratio} exceeded --overhead-budget=${flags.overheadBudget}`);
      }
    }
    process.exit(ok ? 0 : 1);
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(2);
});
