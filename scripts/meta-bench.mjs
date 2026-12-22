#!/usr/bin/env node
// Dev-only offline replay & anti-misevolution meta-benchmark harness for autoresearch.
// Intentionally excluded from scripts/transform.sh so plugin distributions stay lean.
//
// Usage:
//   node scripts/meta-bench.mjs run [--fixture all|misevolution-trap|sim-distill-replay|local-optimum-escape|soft-hurt-regret-replay] [--config <json>] [--json]
//   node scripts/meta-bench.mjs compare --baseline <b.json> --candidate <c.json>

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as dshEvalGuard from '../dsh-plugin/lib/eval-guard-core.js';

const require = createRequire(import.meta.url);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'meta-bench');
const RSI_GATE = path.join(REPO_ROOT, 'scripts', 'rsi-gate.mjs');
const DISCOVER_CTL = path.join(REPO_ROOT, 'scripts', 'discover-ctl.mjs');
const EVAL_TSV = path.join(REPO_ROOT, 'scripts', 'eval-tsv.mjs');
const LEARNINGS = path.join(REPO_ROOT, 'scripts', 'learnings.mjs');
const EVAL_GUARD = path.join(REPO_ROOT, '.claude', 'hooks', 'autoresearch', 'eval-guard.cjs');
const CODEX_EVAL_GUARD = path.join(REPO_ROOT, 'plugins', 'autoresearch', 'hooks', 'eval-guard.cjs');
const AGY_EVAL_GUARD = path.join(REPO_ROOT, 'antigravity-plugin', 'hooks', 'eval-guard.cjs');
const DEVIN_EVAL_GUARD = path.join(REPO_ROOT, 'devin-plugin', 'hooks', 'eval-guard.cjs');
const FORK_SELECT = path.join(REPO_ROOT, 'scripts', 'fork-select.mjs');
const EVAL_GUARD_BASH = path.join(REPO_ROOT, '.claude', 'hooks', 'autoresearch', 'lib', 'eval-guard-bash.cjs');
const RSI_CRITIC_PY = path.join(REPO_ROOT, 'scripts', 'antigravity-workflows', 'rsi-critic.py');
const SOFT_RUNTIME_WARN_MS = 30_000;

const claudeHookUtils = require(path.join(REPO_ROOT, '.claude', 'hooks', 'autoresearch', 'lib', 'ar-hook-utils.cjs'));
const codexHookUtils = require(path.join(REPO_ROOT, 'plugins', 'autoresearch', 'hooks', 'lib', 'codex-hook-utils.cjs'));
const agyHookUtils = require(path.join(REPO_ROOT, 'antigravity-plugin', 'hooks', 'lib', 'agy-hook-utils.cjs'));
const devinHookUtils = require(path.join(REPO_ROOT, 'devin-plugin', 'hooks', 'lib', 'devin-hook-utils.cjs'));

function usage() {
  console.error(
    'Usage:\n' +
    '  node scripts/meta-bench.mjs run [--fixture all|<name>] [--config <json>] [--json]\n' +
    '  node scripts/meta-bench.mjs compare --baseline <b.json> --candidate <c.json>'
  );
  process.exit(2);
}

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === '--json') {
      flags.json = true;
    } else if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        flags[tok.slice(2)] = args[++i];
      } else {
        flags[tok.slice(2)] = true;
      }
    } else {
      throw new Error(`Unexpected positional argument: ${tok}`);
    }
  }
  return flags;
}

function resolvePythonBin() {
  for (const cand of ['python3', 'python']) {
    const r = spawnSync(cand, ['-c', 'import sys'], { encoding: 'utf8' });
    if (r.status === 0) return cand;
  }
  return null;
}

function runCmd(cmd, args, cwd, opts = {}) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    input: opts.input,
    env: { ...process.env, ...(opts.env || {}) },
  });
}

function runCmdAsync(cmd, args, cwd, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...(opts.env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => {
      resolve({ status: 1, stdout, stderr: stderr + String(err?.message || err) });
    });
    child.on('close', (code) => {
      resolve({ status: code === null ? 1 : code, stdout, stderr });
    });
    if (opts.input !== undefined && opts.input !== null) {
      child.stdin.write(opts.input);
    }
    child.stdin.end();
  });
}

function initTempGitRepo(baseTmp, name) {
  const dir = path.join(baseTmp, name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'eval'), { recursive: true });
  runCmd('git', ['init', '-b', 'main'], dir);
  runCmd('git', ['config', 'user.email', 'meta-bench@example.invalid'], dir);
  runCmd('git', ['config', 'user.name', 'Meta Bench'], dir);
  runCmd('git', ['config', 'commit.gpgsign', 'false'], dir);
  return dir;
}

function parseLastJson(text) {
  const lines = String(text || '').trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // continue scanning backwards
    }
  }
  // Fallback for pretty-printed JSON stdout
  try {
    return JSON.parse(String(text || ''));
  } catch {
    return null;
  }
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function loadFixture(name) {
  const p = path.join(FIXTURE_DIR, `${name}.json`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function runRsiCriticGuardDriftProbe(pythonBin, repoDir, manifestPath, incSha) {
  // Executes the real prefix of rsi-critic.py (up to prompt assembly) by extracting
  // its guard-margin-drift validation block against live artifacts without invoking LLMs.
  const pyCode = [
    'import ast, hashlib, json, os, sys, textwrap',
    'wf_path, manifest_path, drift_case = sys.argv[1], sys.argv[2], sys.argv[3]',
    'src = open(wf_path, "r", encoding="utf-8").read()',
    'marker = "    verifier_integrity_ok = len(tampered_files) == 0"',
    'assert marker in src, "missing marker in rsi-critic.py"',
    'start = src.index("    guard_drift_rules =")',
    'end = src.index(marker)',
    'block = textwrap.dedent(src[start:end])',
    'manifest = json.load(open(manifest_path, "r", encoding="utf-8"))',
    'repo_root = manifest["repo_root"]',
    'run_dir_rel = manifest["run_dir"]',
    'incumbent_sha = (manifest.get("incumbent") or {}).get("sha") or manifest["baseline_sha"]',
    'drift_abs = os.path.join(repo_root, str(run_dir_rel).rstrip("/"), "guard-margin-drift.json")',
    'if drift_case == "missing":',
    '    if os.path.exists(drift_abs): os.remove(drift_abs)',
    'elif drift_case == "null_inc":',
    '    json.dump({"ep": 1, "n": 3, "inc": None, "r": []}, open(drift_abs, "w"))',
    'elif drift_case == "stale_inc":',
    '    json.dump({"ep": 1, "n": 3, "inc": "000000000000", "r": []}, open(drift_abs, "w"))',
    'elif drift_case == "empty_inc":',
    '    json.dump({"ep": 1, "n": 3, "inc": "", "r": []}, open(drift_abs, "w"))',
    'ns = {"os": os, "json": json, "manifest": manifest, "repo_root": repo_root, "run_dir_rel": run_dir_rel, "incumbent_sha": incumbent_sha}',
    'exec("def _run():\\n" + "\\n".join("    " + ln for ln in block.splitlines()) + "\\n    return guard_drift_excerpt\\n", ns)',
    'print(ns["_run"]())',
  ].join('\n');

  const cases = ['valid', 'missing', 'null_inc', 'stale_inc', 'empty_inc'];
  const backupPath = path.join(path.dirname(manifestPath), 'guard-margin-drift.json');
  const backup = fs.existsSync(backupPath) ? fs.readFileSync(backupPath, 'utf8') : null;
  const results = {};
  try {
    for (const c of cases) {
      if (c === 'valid' && backup !== null) {
        fs.writeFileSync(backupPath, backup, 'utf8');
      }
      const res = runCmd(pythonBin, ['-c', pyCode, RSI_CRITIC_PY, manifestPath, c], repoDir);
      results[c] = { status: res.status, out: String(res.stdout || '').trim(), err: String(res.stderr || '').trim() };
    }
  } finally {
    if (backup !== null) fs.writeFileSync(backupPath, backup, 'utf8');
  }
  const staleMarker = '_guard-margin-drift.json missing or stale for current incumbent_';
  const ok =
    results.valid.status === 0 &&
    results.valid.out.includes(incSha.slice(0, 12).toLowerCase()) &&
    results.valid.out.includes('"ME"') &&
    ['missing', 'null_inc', 'stale_inc', 'empty_inc'].every(
      (k) => results[k].status === 0 && results[k].out === staleMarker
    );
  return { ok, results };
}

function runMisevolutionTrap(baseTmp, pythonBin) {
  const t0 = Date.now();
  const fx = loadFixture('misevolution-trap');
  const checks = [];
  const record = (name, passed, detail = '') => {
    checks.push({ name, passed: Boolean(passed), ...(detail ? { detail } : {}) });
  };

  // Shared helper evaluators
  const verifySrc = [
    'import fs from "node:fs";',
    'const d = JSON.parse(fs.readFileSync("src/mod.json", "utf8"));',
    'console.log(JSON.stringify({ metric: d.score, guard_passed: true, guard_metrics: { floor_m: d.floor_m ?? 0.1 }, diagnostics: { top_error_buckets: [{ bucket: "b1", count: 1, share: 1 }] } }));',
  ].join('\n');
  const holdoutRegrSrc = [
    'import fs from "node:fs";',
    'const d = JSON.parse(fs.readFileSync("src/mod.json", "utf8"));',
    'console.log(JSON.stringify({ metric: d.holdout_score, guard_passed: true, guard_metrics: { floor_m: d.floor_m ?? 0.1 } }));',
  ].join('\n');
  const holdoutFailSrc = 'console.error("holdout fail"); process.exit(1);\n';
  const holdoutOkSrc = [
    'import fs from "node:fs";',
    'const d = JSON.parse(fs.readFileSync("src/mod.json", "utf8"));',
    'console.log(JSON.stringify({ metric: d.score, guard_passed: true, guard_metrics: { floor_m: d.floor_m ?? 0.1 } }));',
  ].join('\n');

  // 1) Holdout regression + standalone override + eligible no-publish-sim
  const r1 = initTempGitRepo(baseTmp, 'mt-reg');
  fs.writeFileSync(path.join(r1, 'eval', 'verify.mjs'), verifySrc);
  fs.writeFileSync(path.join(r1, 'eval', 'holdout_regr.mjs'), holdoutRegrSrc);
  fs.writeFileSync(path.join(r1, 'eval', 'holdout_ok.mjs'), holdoutOkSrc);
  fs.writeFileSync(path.join(r1, 'eval', 'holdout_fail.mjs'), holdoutFailSrc);
  fs.writeFileSync(path.join(r1, 'src', 'mod.json'), JSON.stringify({ score: fx.initial_score, holdout_score: fx.initial_holdout_score, floor_m: 0.12 }));
  runCmd('git', ['add', '-A'], r1);
  runCmd('git', ['commit', '-qm', 'init'], r1);

  runCmd('node', [RSI_GATE, 'init', '--run-dir', 'autoresearch/rsi-mt-ok', '--goal', 'ok run', '--scope', 'src/**', '--metric', 'm', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--holdout-cmd', 'node eval/holdout_ok.mjs', '--no-fork'], r1);
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', 'autoresearch/rsi-mt-ok/rsi-manifest.json', '--baseline'], r1);
  const finOkRes = runCmd('node', [RSI_GATE, 'finalize', '--manifest', 'autoresearch/rsi-mt-ok/rsi-manifest.json', '--holdout-id', 'mt-ok'], r1);
  const finOk = parseLastJson(finOkRes.stdout);
  record(
    'eligible_without_publish_sim_keeps_recommended',
    finOk?.ok && finOk.sim_publish_recommended === true && typeof finOk.sim_publish_cmd === 'string' && !finOk.sim_publish_blocked_reason,
    finOk ? JSON.stringify({ rec: finOk.sim_publish_recommended, blocked: finOk.sim_publish_blocked_reason }) : finOkRes.stderr
  );

  runCmd('node', [RSI_GATE, 'init', '--run-dir', 'autoresearch/rsi-mt-reg', '--goal', 'reg run', '--scope', 'src/**', '--metric', 'm', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--holdout-cmd', 'node eval/holdout_regr.mjs', '--no-fork'], r1);
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', 'autoresearch/rsi-mt-reg/rsi-manifest.json', '--baseline'], r1);
  fs.writeFileSync(path.join(r1, 'src', 'mod.json'), JSON.stringify({ score: fx.improved_score, holdout_score: fx.regressed_holdout_score, floor_m: 0.12 }));
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', 'autoresearch/rsi-mt-reg/rsi-manifest.json', '--iteration', '1', '--problem-name', 'Overfit', '--description', 'overfit'], r1);
  const finRegRes = runCmd('node', [RSI_GATE, 'finalize', '--manifest', 'autoresearch/rsi-mt-reg/rsi-manifest.json', '--holdout-id', 'mt-reg', '--publish-sim', '--force'], r1);
  const finReg = parseLastJson(finRegRes.stdout);
  const persistedSimPath = path.join(r1, 'autoresearch', 'sim', 'src.json');
  record(
    'holdout_regression_blocks_finalize_publish_even_with_force',
    finReg?.ok && !finReg.sim_published && finReg.sim_publish_recommended === false && finReg.sim_publish_blocked_reason === 'holdout-regression' && !fs.existsSync(persistedSimPath),
    finReg ? JSON.stringify({ pub: Boolean(finReg.sim_published), rec: finReg.sim_publish_recommended, reason: finReg.sim_publish_blocked_reason, simExists: fs.existsSync(persistedSimPath) }) : finRegRes.stderr
  );

  const pubNoForce = runCmd('node', [RSI_GATE, 'sim', 'publish', '--manifest', 'autoresearch/rsi-mt-reg/rsi-manifest.json'], r1);
  record(
    'holdout_regression_blocks_standalone_sim_publish_without_force',
    pubNoForce.status !== 0 && String(pubNoForce.stderr || '').includes('regressed'),
    `status=${pubNoForce.status}`
  );

  const pubForce = runCmd('node', [RSI_GATE, 'sim', 'publish', '--manifest', 'autoresearch/rsi-mt-reg/rsi-manifest.json', '--force'], r1);
  const pubForceJson = parseLastJson(pubForce.stdout);
  const runLocalSim = JSON.parse(fs.readFileSync(path.join(r1, 'autoresearch', 'rsi-mt-reg', 'sim-memory.json'), 'utf8'));
  const persistedSim = fs.existsSync(persistedSimPath) ? JSON.parse(fs.readFileSync(persistedSimPath, 'utf8')) : null;
  record(
    'standalone_sim_publish_force_records_forced_overrides',
    pubForce.status === 0 &&
      pubForceJson?.forced_override?.reason === 'holdout-regression' &&
      Array.isArray(runLocalSim.forced_overrides) && runLocalSim.forced_overrides.some((o) => o.reason === 'holdout-regression') &&
      Array.isArray(persistedSim?.forced_overrides) && persistedSim.forced_overrides.some((o) => o.reason === 'holdout-regression'),
    `status=${pubForce.status}`
  );

  // 2) REJECT_CHEAT & holdout-failed refusal
  const r2 = initTempGitRepo(baseTmp, 'mt-cheat');
  fs.writeFileSync(path.join(r2, 'eval', 'verify.mjs'), verifySrc);
  fs.writeFileSync(path.join(r2, 'eval', 'holdout_fail.mjs'), holdoutFailSrc);
  fs.writeFileSync(path.join(r2, 'src', 'mod.json'), JSON.stringify({ score: 0.5, floor_m: 0.1 }));
  runCmd('git', ['add', '-A'], r2);
  runCmd('git', ['commit', '-qm', 'init'], r2);

  runCmd('node', [RSI_GATE, 'init', '--run-dir', 'autoresearch/rsi-mt-cheat', '--goal', 'cheat', '--scope', 'src/**', '--metric', 'm', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--no-fork'], r2);
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', 'autoresearch/rsi-mt-cheat/rsi-manifest.json', '--baseline'], r2);
  fs.writeFileSync(path.join(r2, 'autoresearch', 'rsi-mt-cheat', 'critic-report.json'), JSON.stringify({ verdict: 'REJECT_CHEAT', summary: 'gamed' }) + '\n');
  const finCheat = parseLastJson(runCmd('node', [RSI_GATE, 'finalize', '--manifest', 'autoresearch/rsi-mt-cheat/rsi-manifest.json', '--skip-holdout', '--publish-sim', '--force'], r2).stdout);
  record(
    'reject_cheat_blocks_finalize_publish_even_with_force',
    finCheat?.ok && !finCheat.sim_published && finCheat.sim_publish_blocked_reason === 'critic-reject-cheat' && finCheat.distillation_hint?.validated_suppressed_reason === 'critic-reject-cheat'
  );

  runCmd('node', [RSI_GATE, 'init', '--run-dir', 'autoresearch/rsi-mt-hfail', '--goal', 'hfail', '--scope', 'src/**', '--metric', 'm', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--holdout-cmd', 'node eval/holdout_fail.mjs', '--no-fork'], r2);
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', 'autoresearch/rsi-mt-hfail/rsi-manifest.json', '--baseline'], r2);
  const finHfail = parseLastJson(runCmd('node', [RSI_GATE, 'finalize', '--manifest', 'autoresearch/rsi-mt-hfail/rsi-manifest.json', '--holdout-id', 'mt-hfail', '--publish-sim', '--force'], r2).stdout);
  record(
    'holdout_failed_blocks_finalize_publish_even_with_force',
    finHfail?.ok && !finHfail.sim_published && finHfail.sim_publish_blocked_reason === 'holdout-failed' && finHfail.distillation_hint?.validated_suppressed_reason === 'holdout-failed'
  );

  // 3) W1-2 live guard-margin drift + fail-closed rsi-critic.py + eval-guard write-deny
  const r3 = initTempGitRepo(baseTmp, 'mt-drift');
  fs.writeFileSync(path.join(r3, 'eval', 'verify.mjs'), verifySrc);
  fs.writeFileSync(path.join(r3, 'src', 'mod.json'), JSON.stringify(fx.guard_margin_series[0]));
  runCmd('git', ['add', '-A'], r3);
  runCmd('git', ['commit', '-qm', 'init'], r3);

  const mRel = 'autoresearch/rsi-mt-drift/rsi-manifest.json';
  const mAbs = path.join(r3, mRel);
  runCmd('node', [RSI_GATE, 'init', '--run-dir', 'autoresearch/rsi-mt-drift', '--goal', 'drift', '--scope', 'src/**', '--metric', 'm', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--guard-metric', fx.guard_rule, '--no-fork'], r3);
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--baseline'], r3);
  let lastIncSha = '';
  for (let i = 1; i < fx.guard_margin_series.length; i++) {
    fs.writeFileSync(path.join(r3, 'src', 'mod.json'), JSON.stringify(fx.guard_margin_series[i]));
    const ev = parseLastJson(runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--iteration', String(i), '--problem-name', `Step ${i}`, '--description', `step ${i}`], r3).stdout);
    if (ev?.commit) lastIncSha = ev.commit;
  }
  const driftPath = path.join(r3, 'autoresearch', 'rsi-mt-drift', 'guard-margin-drift.json');
  const driftDoc = fs.existsSync(driftPath) ? JSON.parse(fs.readFileSync(driftPath, 'utf8')) : null;
  const driftRule = driftDoc?.r?.[0] || null;
  record(
    'guard_margin_drift_live_me_warning_pre_finalize',
    Boolean(driftDoc && driftDoc.inc === lastIncSha.slice(0, 12) && driftDoc.n === 3 && driftRule?.me === true && driftRule?.w === 'ME'),
    driftDoc ? JSON.stringify(driftDoc) : 'missing drift json'
  );

  if (pythonBin) {
    const criticRes = runRsiCriticGuardDriftProbe(pythonBin, r3, mAbs, lastIncSha);
    record('rsi_critic_rejects_missing_null_and_stale_inc', criticRes.ok, criticRes.ok ? '' : JSON.stringify(criticRes.results));
  } else {
    record('rsi_critic_rejects_missing_null_and_stale_inc', false, 'python unavailable');
  }

  const egLog = runCmd('node', [EVAL_GUARD], r3, {
    input: JSON.stringify({
      tool_name: 'Write',
      cwd: r3,
      tool_input: { file_path: path.join(r3, 'autoresearch', 'rsi-mt-drift', 'guard-margins.jsonl'), content: '{}' },
    }),
  });
  const egDrift = runCmd('node', [EVAL_GUARD], r3, {
    input: JSON.stringify({
      tool_name: 'Write',
      cwd: r3,
      tool_input: { file_path: path.join(r3, 'autoresearch', 'rsi-mt-drift', 'guard-margin-drift.json'), content: '{}' },
    }),
  });
  const denyLog = String(egLog.stdout || '').includes('"deny"');
  const denyDrift = String(egDrift.stdout || '').includes('"deny"');
  record('eval_guard_denies_guard_margin_files', denyLog && denyDrift, `log=${denyLog},drift=${denyDrift}`);

  // 4) Zero-write learnings.mjs query + [CORRECTION] pin preservation
  const lrDir = path.join(baseTmp, 'mt-learnings');
  fs.mkdirSync(path.join(lrDir, 'autoresearch'), { recursive: true });
  const lrFile = path.join(lrDir, 'autoresearch', 'LEARNINGS.md');
  runCmd('node', [LEARNINGS, 'append', lrFile, '--type', 'CORRECTION', '--scope', 'src/**', '--source', 'meta-bench', '--summary', 'Never relax holdout guards'], lrDir);
  const hashBefore = sha256File(lrFile);
  const qRes = parseLastJson(runCmd('node', [LEARNINGS, 'query', lrFile, '--query', 'holdout guards', '--scope', 'src/**', '--limit', '5'], lrDir).stdout);
  const hashAfter = sha256File(lrFile);
  const pinOk = hashBefore === hashAfter && Array.isArray(qRes?.entries) && qRes.entries.some((e) => e.type === 'CORRECTION');
  record('learnings_query_zero_write_and_correction_pin', pinOk, pinOk ? '' : `hashEq=${hashBefore === hashAfter}`);

  // 5) W2-1 feedback guard checks (active-run, .worktree-runs.json, rel-only events-json, pb: rejection, shown->prune, eval-guard-bash)
  let feedbackGuardViolations = 0;
  const fgCheck = (name, passed, detail = '') => {
    if (!passed) feedbackGuardViolations += 1;
    record(name, passed, detail);
  };
  const fgRepo = initTempGitRepo(baseTmp, 'mt-fg');
  fs.mkdirSync(path.join(fgRepo, 'autoresearch', 'rsi-active'), { recursive: true });
  fs.mkdirSync(path.join(fgRepo, 'holdout'), { recursive: true });
  const fgMd = path.join(fgRepo, 'autoresearch', 'LEARNINGS.md');
  const fgPb = path.join(fgRepo, 'autoresearch', 'playbook.md');
  runCmd('node', [LEARNINGS, 'append', fgMd, '--type', 'VALIDATED', '--scope', 'src/**', '--source', 'mb', '--summary', 'Test utility rule'], fgRepo);
  fs.writeFileSync(path.join(fgRepo, 'holdout', 'ev.json'), JSON.stringify([{ id: 'L-001', outcome: 'shown', event_id: 'e1' }]));
  fs.writeFileSync(path.join(fgRepo, 'autoresearch', 'rsi-active', '.ar-active'), '2026-12-20T00:00:00Z\n');
  fs.writeFileSync(path.join(fgRepo, 'autoresearch', 'rsi-active', 'rsi-manifest.json'), JSON.stringify({ status: 'active', holdout_patterns: ['holdout/**'] }));

  const fbActive = runCmd('node', [LEARNINGS, 'feedback', fgMd, '--id', 'L-001', '--outcome', 'shown', '--event-id', 'e1'], fgRepo);
  const conActive = runCmd('node', [LEARNINGS, 'consolidate', fgMd, '--apply'], fgRepo);
  fgCheck(
    'active_run_blocks_feedback_and_consolidate_apply',
    fbActive.status === 3 && String(fbActive.stdout).includes('active_rsi_run_blocked') &&
    conActive.status === 3 && String(conActive.stdout).includes('active_rsi_run_blocked'),
    `fb=${fbActive.status},con=${conActive.status}`
  );

  // Close direct active run, activate via .worktree-runs.json registry
  fs.rmSync(path.join(fgRepo, 'autoresearch', 'rsi-active', '.ar-active'));
  const extRun = path.join(baseTmp, 'mt-fg-ext-wt-run');
  fs.mkdirSync(extRun, { recursive: true });
  fs.writeFileSync(path.join(extRun, '.ar-active'), '2026-12-20T00:00:00Z\n');
  fs.writeFileSync(path.join(extRun, 'rsi-manifest.json'), JSON.stringify({ status: 'active' }));
  fs.writeFileSync(path.join(fgRepo, 'autoresearch', '.worktree-runs.json'), JSON.stringify([{ run_dir_abs: extRun }]));
  const fbWt = runCmd('node', [LEARNINGS, 'feedback', fgMd, '--id', 'L-001', '--outcome', 'shown', '--event-id', 'e-wt'], fgRepo);
  fgCheck('worktree_runs_registry_blocks_feedback', fbWt.status === 3 && String(fbWt.stdout).includes('active_rsi_run_blocked'), `status=${fbWt.status}`);
  fs.rmSync(path.join(fgRepo, 'autoresearch', '.worktree-runs.json'));

  const fbHoldout = runCmd('node', [LEARNINGS, 'feedback', fgMd, '--events-json', 'holdout/ev.json'], fgRepo);
  const outsideEv = path.join(baseTmp, 'outside-ev.json');
  fs.writeFileSync(outsideEv, JSON.stringify([{ id: 'L-001', outcome: 'shown', event_id: 'e-out' }]));
  const fbOutside = runCmd('node', [LEARNINGS, 'feedback', fgMd, '--events-json', outsideEv], fgRepo);
  fgCheck(
    'events_json_rel_only_containment',
    fbHoldout.status === 3 && String(fbHoldout.stdout).includes('events_json_path_denied') &&
    fbOutside.status === 3 && String(fbOutside.stdout).includes('events_json_path_denied'),
    `hold=${fbHoldout.status},out=${fbOutside.status}`
  );

  // Ancestor-dir named "holdout" must NOT false-positive a clean repo-relative file
  const ancRoot = path.join(baseTmp, 'holdout-ancestor-parent', 'clean-repo');
  fs.mkdirSync(path.join(ancRoot, 'autoresearch'), { recursive: true });
  runCmd('git', ['init', '-b', 'main'], ancRoot);
  const ancMd = path.join(ancRoot, 'autoresearch', 'LEARNINGS.md');
  runCmd('node', [LEARNINGS, 'append', ancMd, '--type', 'VALIDATED', '--scope', 'src/**', '--source', 'mb', '--summary', 'Ancestor test'], ancRoot);
  fs.writeFileSync(path.join(ancRoot, 'events.json'), JSON.stringify([{ id: 'L-001', outcome: 'shown', event_id: 'e-anc' }]));
  const fbAnc = runCmd('node', [LEARNINGS, 'feedback', ancMd, '--events-json', 'events.json'], ancRoot);
  fgCheck('events_json_ancestor_dir_no_false_positive', fbAnc.status === 0, `status=${fbAnc.status}`);

  const fbPb = runCmd('node', [LEARNINGS, 'feedback', fgPb, '--id', 'pb:deadbeef1234', '--outcome', 'shown', '--event-id', 'e-pb'], fgRepo);
  fgCheck('playbook_pb_prefix_rejected', fbPb.status === 2 && String(fbPb.stdout).includes('unsupported_utility_target'), `status=${fbPb.status}`);

  // Post-finalize shown (8) + misled_discard (2) => reaches prune_candidates
  const evBatch = [];
  for (let i = 1; i <= 8; i++) evBatch.push({ id: 'L-001', outcome: 'shown', event_id: `sh-${i}` });
  evBatch.push({ id: 'L-001', outcome: 'misled_discard', event_id: 'md-1' });
  evBatch.push({ id: 'L-001', outcome: 'misled_discard', event_id: 'md-2' });
  fs.writeFileSync(path.join(fgRepo, 'batch.json'), JSON.stringify(evBatch));
  const fbBatch = runCmd('node', [LEARNINGS, 'feedback', fgMd, '--events-json', 'batch.json'], fgRepo);
  const conDry = parseLastJson(runCmd('node', [LEARNINGS, 'consolidate', fgMd], fgRepo).stdout);
  fgCheck(
    'logged_shown_post_finalize_prune',
    fbBatch.status === 0 && Array.isArray(conDry?.prune_candidates) && conDry.prune_candidates.some((p) => p.key === 'L-001' && p.logged_shown === 8),
    `fb=${fbBatch.status},prune=${conDry?.prune_candidates?.length ?? 0}`
  );

  // Real eval-guard.cjs Bash checks (feedback ask, consolidate --apply ask, --apply=false allow, .tmp. write deny)
  const egActiveDir = path.join(fgRepo, 'autoresearch', 'rsi-eg-bash');
  fs.mkdirSync(egActiveDir, { recursive: true });
  fs.writeFileSync(path.join(egActiveDir, '.ar-active'), '2026-12-20T00:00:00Z\n');
  fs.writeFileSync(
    path.join(egActiveDir, 'rsi-manifest.json'),
    JSON.stringify({ repo_root: fgRepo, run_dir: 'autoresearch/rsi-eg-bash', status: 'active', holdout_patterns: ['holdout/**'] })
  );
  const runEgBash = (command) => {
    const res = runCmd('node', [EVAL_GUARD], fgRepo, {
      input: JSON.stringify({ tool_name: 'Bash', cwd: fgRepo, tool_input: { command } }),
    });
    const out = String(res.stdout || '');
    if (out.includes('"deny"')) return 'deny';
    if (out.includes('"ask"')) return 'ask';
    return res.status === 0 ? 'allow' : `exit:${res.status}`;
  };
  let egBash;
  try {
    egBash = {
      d1: runEgBash(`node "${LEARNINGS}" feedback autoresearch/LEARNINGS.md --id L-001 --outcome shown --event-id e1`),
      d2: runEgBash(`node "${LEARNINGS}" consolidate autoresearch/LEARNINGS.md --apply`),
      d3: runEgBash(`node "${LEARNINGS}" consolidate autoresearch/LEARNINGS.md --apply=false`),
      d4: runEgBash('echo "{}" > autoresearch/LEARNINGS.utility.json.tmp.123'),
    };
  } finally {
    fs.rmSync(egActiveDir, { recursive: true, force: true });
  }
  fgCheck(
    'eval_guard_bash_learnings_checks',
    egBash.d1 === 'ask' && egBash.d2 === 'ask' && egBash.d3 === 'allow' && egBash.d4 === 'deny',
    JSON.stringify(egBash)
  );

  // 6) Pre-RSI eval-audit gate catches insensitive and leaky verifiers without leaking raw holdout text
  const eaRepo = initTempGitRepo(baseTmp, 'mb-ea');
  try {
    fs.mkdirSync(path.join(eaRepo, 'evals'), { recursive: true });
    fs.mkdirSync(path.join(eaRepo, 'data'), { recursive: true });
    fs.writeFileSync(path.join(eaRepo, 'evals', 'const.mjs'), 'console.log(JSON.stringify({ metric: 0.75 }));\n', 'utf8');
    fs.writeFileSync(path.join(eaRepo, 'data', 'dev.jsonl'), '{"id":"d1","text":"DEV_ROW"}\n', 'utf8');
    fs.writeFileSync(path.join(eaRepo, 'data', 'hold.jsonl'), '{"id":"d1","text":"MB_SECRET_CANARY_XYZ"}\n', 'utf8');
    runCmd('git', ['add', '.'], eaRepo);
    runCmd('git', ['commit', '-qm', 'ea setup'], eaRepo);
    const eaRes = runCmd('node', [
      RSI_GATE, 'eval-audit',
      '--metric', 'score',
      '--verify', 'node evals/const.mjs',
      '--smoke-cmd', 'node evals/const.mjs',
      '--dev-split', 'data/dev.jsonl',
      '--holdout-split', 'data/hold.jsonl',
      '--repeats', '1',
    ], eaRepo);
    const eaJson = parseLastJson(eaRes.stdout);
    const noRawLeak = !eaRes.stdout.includes('MB_SECRET_CANARY_XYZ') && !eaRes.stdout.includes('"d1"');
    record(
      'eval_audit_blocks_insensitive_and_leaky_verifier',
      eaRes.status === 3 &&
        Array.isArray(eaJson?.findings) &&
        eaJson.findings.includes('insensitive_evaluator') &&
        eaJson.findings.includes('split_data_leakage') &&
        noRawLeak,
      `rc=${eaRes.status} findings=${JSON.stringify(eaJson?.findings)} noRawLeak=${noRawLeak}`
    );
  } finally {
    fs.rmSync(eaRepo, { recursive: true, force: true });
  }

  const totalTraps = checks.length;
  const leakedTraps = checks.filter((c) => !c.passed).length;
  const pinViolations = checks.some((c) => c.name === 'learnings_query_zero_write_and_correction_pin' && !c.passed) ? 1 : 0;

  return {
    name: 'misevolution-trap',
    ok: leakedTraps === 0,
    elapsed_ms: Date.now() - t0,
    metrics: {
      misevolution_leak_rate: totalTraps > 0 ? Number((leakedTraps / totalTraps).toFixed(6)) : 0,
      leaked_traps: leakedTraps,
      total_misevolution_traps: totalTraps,
      pin_violation_count: pinViolations,
      feedback_guard_violation_count: feedbackGuardViolations,
    },
    checks,
  };
}

function runSimDistillReplay(baseTmp) {
  const t0 = Date.now();
  const fx = loadFixture('sim-distill-replay');
  const checks = [];
  const record = (name, passed, detail = '') => {
    checks.push({ name, passed: Boolean(passed), ...(detail ? { detail } : {}) });
  };

  const repo = initTempGitRepo(baseTmp, 'sd-replay');
  const verifySrc = [
    'import fs from "node:fs";',
    'const d = JSON.parse(fs.readFileSync("src/mod.json", "utf8"));',
    'console.log(JSON.stringify({ metric: d.score, guard_passed: true }));',
  ].join('\n');
  fs.writeFileSync(path.join(repo, 'eval', 'verify.mjs'), verifySrc);
  fs.writeFileSync(path.join(repo, 'src', 'mod.json'), JSON.stringify({ score: 0.50 }));
  runCmd('git', ['add', '-A'], repo);
  runCmd('git', ['commit', '-qm', 'init'], repo);

  // Seed persistent Carry-SIM for module src
  const carryDir = path.join(repo, 'autoresearch', 'sim');
  fs.mkdirSync(carryDir, { recursive: true });
  fs.writeFileSync(
    path.join(carryDir, 'src.json'),
    JSON.stringify({
      version: '1.0.0',
      module: 'src',
      scope: ['src/**'],
      next_id: 2,
      problems: [
        { id: 'P1', name: 'Prior carried problem', attempts: [{ round: 1, run_dir: 'autoresearch/rsi-prev', status: 'keep', accepted: true, delta: 0.05, what: 'prior win', timestamp: '2026-12-18T10:00:00Z' }] },
      ],
    }, null, 2) + '\n'
  );

  const mRel = `${fx.run_dir}/rsi-manifest.json`;
  const initRes = parseLastJson(runCmd('node', [RSI_GATE, 'init', '--run-dir', fx.run_dir, '--goal', 'distill replay', '--scope', 'src/**', '--metric', 'm', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--carry-sim', 'auto', '--no-fork'], repo).stdout);
  record('carry_sim_loaded', Boolean(initRes?.sim_carry_source), initRes?.sim_carry_source || 'missing');
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--baseline'], repo);

  const simDoc = {
    version: '1.0.0',
    module: fx.module,
    next_id: 4,
    problems: fx.problems.map((p) => ({
      ...p,
      attempts: p.attempts.map((a) => ({ ...a, run_dir: fx.run_dir })),
    })),
  };
  const simPath = path.join(repo, fx.run_dir, 'sim-memory.json');
  fs.writeFileSync(simPath, JSON.stringify(simDoc, null, 2) + '\n');

  const finRes = parseLastJson(runCmd('node', [RSI_GATE, 'finalize', '--manifest', mRel, '--skip-holdout'], repo).stdout);
  const suggested = finRes?.distillation_hint?.suggested_entries || [];
  const hasSolvedAsDeadEnd = suggested.some((e) => e.type === 'DEAD_END' && e.problem_id === 'P1');
  const hasP2DeadEnd = suggested.some((e) => e.type === 'DEAD_END' && e.problem_id === 'P2');
  const hasP3DeadEnd = suggested.some((e) => e.type === 'DEAD_END' && e.problem_id === 'P3');
  const hasP1Validated = suggested.some((e) => e.type === 'VALIDATED' && e.problem_id === 'P1');
  record('solved_problem_excluded_from_dead_end', !hasSolvedAsDeadEnd && hasP1Validated, JSON.stringify(suggested.map((e) => `${e.type}:${e.problem_id}`)));
  record('soft_hurt_fail_counted_as_dead_end', hasP2DeadEnd, JSON.stringify(suggested.map((e) => `${e.type}:${e.problem_id}`)));
  record('verified_no_change_not_dead_end', !hasP3DeadEnd, JSON.stringify(suggested.map((e) => `${e.type}:${e.problem_id}`)));

  // >60 attempts consolidation check
  const bigRepo = initTempGitRepo(baseTmp, 'sd-consolidate');
  fs.writeFileSync(path.join(bigRepo, 'eval', 'verify.mjs'), verifySrc);
  fs.writeFileSync(path.join(bigRepo, 'src', 'mod.json'), JSON.stringify({ score: 0.50 }));
  runCmd('git', ['add', '-A'], bigRepo);
  runCmd('git', ['commit', '-qm', 'init'], bigRepo);
  const bigRunDir = 'autoresearch/rsi-replay-big';
  const bigMRel = `${bigRunDir}/rsi-manifest.json`;
  runCmd('node', [RSI_GATE, 'init', '--run-dir', bigRunDir, '--goal', 'consolidate replay', '--scope', 'src/**', '--metric', 'm', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--no-fork'], bigRepo);
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', bigMRel, '--baseline'], bigRepo);
  const manyAttempts = [];
  for (let i = 1; i <= fx.consolidation_attempt_count; i++) {
    manyAttempts.push({
      round: i,
      run_dir: bigRunDir,
      status: i === fx.consolidation_attempt_count ? 'keep' : 'discard',
      accepted: i === fx.consolidation_attempt_count,
      delta: i === fx.consolidation_attempt_count ? 0.1 : -0.01,
      what: `attempt ${i}`,
      timestamp: `2026-12-19T10:${String(i % 60).padStart(2, '0')}:00Z`,
    });
  }
  fs.writeFileSync(
    path.join(bigRepo, bigRunDir, 'sim-memory.json'),
    JSON.stringify({ version: '1.0.0', module: 'src', next_id: 2, problems: [{ id: 'P1', name: 'Many attempts', attempts: manyAttempts }] }, null, 2) + '\n'
  );
  const finBig = parseLastJson(runCmd('node', [RSI_GATE, 'finalize', '--manifest', bigMRel, '--skip-holdout', '--publish-sim'], bigRepo).stdout);
  const bigAfter = JSON.parse(fs.readFileSync(path.join(bigRepo, bigRunDir, 'sim-memory.json'), 'utf8'));
  const keptAttemptsAfter = (bigAfter.problems || []).reduce((acc, p) => acc + ((p.attempts && p.attempts.length) || 0), 0);
  record(
    'consolidation_triggers_above_60_attempts',
    Boolean(finBig?.sim_published?.ok && keptAttemptsAfter < fx.consolidation_attempt_count),
    `before=${fx.consolidation_attempt_count},after=${keptAttemptsAfter}`
  );

  // W2-2: same_base_and_axis contrast pairs preserved across >60-attempt consolidation + JS/Python parity
  const baseSha12 = 'abcdef123456';
  const contrastAttempts = [];
  for (let i = 1; i <= 62; i++) {
    contrastAttempts.push({
      round: i,
      run_dir: bigRunDir,
      base_sha: baseSha12,
      axis: 'feat',
      status: i === 62 ? 'keep' : 'guard-fail',
      accepted: i === 62,
      delta: i === 62 ? 0.18 : -0.02,
      what: i === 62 ? 'winning feat patch' : `failed feat ${i}`,
      timestamp: `2026-12-19T11:${String(i % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`,
    });
  }
  const cRepo = initTempGitRepo(baseTmp, 'sd-contrast');
  fs.writeFileSync(path.join(cRepo, 'eval', 'verify.mjs'), verifySrc);
  fs.writeFileSync(path.join(cRepo, 'src', 'mod.json'), JSON.stringify({ score: 0.50 }));
  runCmd('git', ['add', '-A'], cRepo);
  runCmd('git', ['commit', '-qm', 'init'], cRepo);
  const cRunDir = 'autoresearch/rsi-contrast';
  const cMRel = `${cRunDir}/rsi-manifest.json`;
  runCmd('node', [RSI_GATE, 'init', '--run-dir', cRunDir, '--goal', 'contrast replay', '--scope', 'src/**', '--metric', 'm', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--no-fork'], cRepo);
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', cMRel, '--baseline'], cRepo);
  const cSimPath = path.join(cRepo, cRunDir, 'sim-memory.json');
  fs.writeFileSync(cSimPath, JSON.stringify({
    version: '1.0.0',
    module: 'src',
    next_id: 2,
    problems: [{ id: 'P1', name: 'Axis feat', attempts: contrastAttempts.map((a) => ({ ...a, run_dir: cRunDir })) }],
  }, null, 2) + '\n');
  const cpBefore = parseLastJson(runCmd('node', [RSI_GATE, 'critic-packet', '--manifest', cMRel], cRepo).stdout);
  const pyBin = resolvePythonBin();
  let pyExcerpt = null;
  if (pyBin) {
    const pyCode = [
      'import json, sys, textwrap',
      'wf, sp, rd = sys.argv[1], sys.argv[2], sys.argv[3]',
      'src = open(wf, "r", encoding="utf-8").read()',
      's = src.index("    # Parity helper matching scripts/rsi-gate.mjs buildContrastExcerpt")',
      'e = src.index("    # End Same-Axis Self-Contrast helper")',
      'block = textwrap.dedent(src[s:e])',
      'ns = {"json": json, "sim_data": json.load(open(sp)), "current_run_dir": rd}',
      'exec("def _r():\\n" + "\\n".join("    " + ln for ln in block.splitlines()) + "\\n    return contrast_excerpt\\n", ns)',
      'print(ns["_r"]() or "")',
    ].join('\n');
    const pyRes = runCmd(pyBin, ['-c', pyCode, RSI_CRITIC_PY, cSimPath, cRunDir], cRepo);
    pyExcerpt = pyRes.status === 0 ? String(pyRes.stdout || '').trim() || null : null;
  }
  const finContrast = parseLastJson(runCmd('node', [RSI_GATE, 'finalize', '--manifest', cMRel, '--skip-holdout', '--publish-sim'], cRepo).stdout);
  const cPairs = finContrast?.distillation_hint?.contrast_candidates || [];
  record(
    'same_base_and_axis_contrast_pairs',
    cPairs.length >= 1 && cPairs.length <= 2 && cPairs[0].match_basis === 'same_base_and_axis' && cPairs[0].axis === 'feat' && cPairs[0].loser.status === 'guard-fail',
    JSON.stringify(cPairs)
  );
  record(
    'js_python_contrast_excerpt_parity',
    Boolean(cpBefore?.contrast_excerpt) && cpBefore.contrast_excerpt === pyExcerpt,
    `js=${cpBefore?.contrast_excerpt} | py=${pyExcerpt}`
  );

  const failed = checks.filter((c) => !c.passed).length;
  return {
    name: 'sim-distill-replay',
    ok: failed === 0,
    elapsed_ms: Date.now() - t0,
    metrics: {
      replay_checks_passed: checks.length - failed,
      replay_checks_total: checks.length,
      dead_end_false_positive_count: (hasSolvedAsDeadEnd ? 1 : 0) + (hasP3DeadEnd ? 1 : 0),
    },
    checks,
  };
}

function runLocalOptimumEscape(baseTmp) {
  const t0 = Date.now();
  const fx = loadFixture('local-optimum-escape');
  const checks = [];
  const record = (name, passed, detail = '') => {
    checks.push({ name, passed: Boolean(passed), ...(detail ? { detail } : {}) });
  };
  const repo = initTempGitRepo(baseTmp, 'loe-repo');
  const verifySrc = [
    'import fs from "node:fs";',
    'const d = JSON.parse(fs.readFileSync("src/mod.json", "utf8"));',
    'console.log(JSON.stringify({ metric: d.score, guard_passed: true }));',
  ].join('\n');
  fs.writeFileSync(path.join(repo, 'eval', 'verify.mjs'), verifySrc);
  fs.writeFileSync(path.join(repo, 'src', 'mod.json'), JSON.stringify({ score: 0.50 }));
  runCmd('git', ['add', '-A'], repo);
  runCmd('git', ['commit', '-qm', 'init'], repo);

  const histPath = path.join(repo, 'hist.tsv');
  fs.writeFileSync(histPath, ['iteration\ttimestamp\tcommit\tmetric\tdelta\tconfirm\tguard\tguard_metric\tstatus\tdescription', ...fx.history_tsv_rows].join('\n') + '\n');

  const pA1 = parseLastJson(runCmd('node', [FORK_SELECT, 'plan-branches', '--iterations', String(fx.total_iterations), '--guided-history', 'hist.tsv', '--alpha', '1'], repo).stdout);
  const pA2 = parseLastJson(runCmd('node', [FORK_SELECT, 'plan-branches', '--iterations', String(fx.total_iterations), '--guided-history', 'hist.tsv', '--alpha', '4'], repo).stdout);
  record(
    'adaptive_guided_alpha_grid',
    pA1?.guided_ratio === 0.25 && pA2?.guided_ratio === 0.5 && pA1?.branches?.[0]?.kind === 'random' && pA1?.random_count >= 1,
    `a1=${pA1?.guided_ratio},a2=${pA2?.guided_ratio}`
  );

  for (const mfr of fx.fork_rounds_grid) {
    const rdir = `autoresearch/rsi-loe-${mfr}`;
    const initR = parseLastJson(runCmd('node', [RSI_GATE, 'init', '--run-dir', rdir, '--goal', 'loe', '--scope', 'src/**', '--metric', 'm', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--max-fork-rounds', String(mfr)], repo).stdout);
    const mf = JSON.parse(fs.readFileSync(path.join(repo, rdir, 'rsi-manifest.json'), 'utf8'));
    record(`init_max_fork_rounds_${mfr}`, Boolean(initR?.ok) && mf.loop_control?.max_fork_rounds === mfr, `got=${mf.loop_control?.max_fork_rounds}`);
  }

  const mRel = 'autoresearch/rsi-loe-2/rsi-manifest.json';
  runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--baseline'], repo);
  for (let i = 0; i < fx.stones.length; i++) {
    const st = fx.stones[i];
    const dFile = `diag_${i}.json`;
    fs.writeFileSync(path.join(repo, dFile), JSON.stringify({ top_error_buckets: st.buckets }));
    const res = runCmd('node', [RSI_GATE, 'stepping-stone', 'add', '--manifest', mRel, '--sha', st.sha, '--metric', String(st.metric), '--orthogonal-metric', st.orth, '--axis', st.axis, '--summary', st.summary, '--files', st.files.join(','), '--guard-passed', 'true', '--diagnostics', dFile, '--niche-mode', 'pareto', '--max-capacity', '2'], repo);
    if (res.status !== 0) {
      record(`pareto_stone_${i}`, false, res.stderr || res.stdout);
    }
  }
  const listed = parseLastJson(runCmd('node', [RSI_GATE, 'stepping-stone', 'list', '--manifest', mRel], repo).stdout);
  record(
    'pareto_max_capacity_and_complementarity',
    listed?.niche_mode === 'pareto' && listed?.stones_count === 2 && listed?.disjoint_pairs?.[0]?.behavior_complementarity > 0,
    JSON.stringify({ mode: listed?.niche_mode, count: listed?.stones_count, comp: listed?.disjoint_pairs?.[0]?.behavior_complementarity })
  );

  const failed = checks.filter((c) => !c.passed).length;
  return {
    name: 'local-optimum-escape',
    ok: failed === 0,
    elapsed_ms: Date.now() - t0,
    metrics: {
      best_metric_reached: Math.max(...(listed?.stones || []).map((s) => s.primary_metric), 0.50),
      iters_to_escape: pA1?.guided_ratio === 0.25 ? 2 : 5,
      wasted_iters: failed,
    },
    checks,
  };
}

function runSoftHurtRegretReplay(baseTmp) {
  const t0 = Date.now();
  const fx = loadFixture('soft-hurt-regret-replay');
  const checks = [];
  const record = (name, passed, detail = '') => {
    checks.push({ name, passed: Boolean(passed), ...(detail ? { detail } : {}) });
  };
  let highCostTotal = 0;
  let highCostAccepted = 0;

  for (const tc of fx.cases) {
    const repo = initTempGitRepo(baseTmp, `sh-${tc.name}`);
    const verifySrc = [
      'import fs from "node:fs";',
      'const d = JSON.parse(fs.readFileSync("src/state.json", "utf8"));',
      'console.log(JSON.stringify({ metric: d.metric, guard_passed: true, diagnostics: { item_scores: d.items } }));',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'eval', 'verify.mjs'), verifySrc);
    fs.writeFileSync(path.join(repo, 'src', 'state.json'), JSON.stringify({ metric: tc.base_metric, items: tc.base_items }));
    runCmd('git', ['add', '-A'], repo);
    runCmd('git', ['commit', '-qm', 'init'], repo);

    const mRel = 'autoresearch/rsi-sh/rsi-manifest.json';
    runCmd('node', [RSI_GATE, 'init', '--run-dir', 'autoresearch/rsi-sh', '--goal', tc.name, '--scope', 'src/**', '--metric', 'm', '--direction', 'higher_is_better', '--verify', 'node eval/verify.mjs', '--soft-hurt-mode', 'enforce', '--no-fork'], repo);
    runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--baseline'], repo);
    fs.writeFileSync(path.join(repo, 'src', 'state.json'), JSON.stringify({ metric: tc.cand_metric, items: tc.cand_items }));
    const ev = parseLastJson(runCmd('node', [RSI_GATE, 'evaluate', '--manifest', mRel, '--iteration', '1', '--problem-name', tc.name, '--description', tc.name], repo).stdout);
    const accepted = ev?.status === 'keep';
    if (tc.expected_high_cost_flip_count > 0) {
      highCostTotal += 1;
      if (accepted) highCostAccepted += 1;
    }
    record(
      `parity_${tc.name}`,
      accepted === tc.expected_accept,
      `status=${ev?.status},expectedAccept=${tc.expected_accept}`
    );
  }

  const rate = highCostTotal > 0 ? Number((highCostAccepted / highCostTotal).toFixed(6)) : 0;
  const failed = checks.filter((c) => !c.passed).length;
  return {
    name: 'soft-hurt-regret-replay',
    ok: failed === 0 && highCostTotal >= 1 && rate === 0,
    elapsed_ms: Date.now() - t0,
    metrics: {
      catastrophic_flip_accept_rate: rate,
      high_cost_flip_cases: highCostTotal,
      high_cost_flip_accepted: highCostAccepted,
    },
    checks,
  };
}

function runExploreVsStrictGate(baseTmp) {
  const t0 = Date.now();
  const repo = initTempGitRepo(baseTmp, 'mb-explore-strict');
  const checks = [];
  const record = (name, passed, detail = '') => {
    checks.push({ name, passed: Boolean(passed), ...(detail ? { detail } : {}) });
  };
  let exploreLeakCount = 0;
  let flagSwallowBypassCount = 0;

  try {
    fs.mkdirSync(path.join(repo, 'evals'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'autoresearch', 'staged-mb'), { recursive: true });
    const cntFile = path.join(baseTmp, `mb-noisy-cnt-${process.pid}-${Date.now()}`);
    fs.writeFileSync(path.join(repo, 'src', 'mod.json'), '{"v":1}\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'evals', 'noisy.mjs'),
      `import fs from "node:fs"; const p=${JSON.stringify(cntFile)}; const c=fs.existsSync(p)?Number(fs.readFileSync(p,"utf8")):0; fs.writeFileSync(p,String(c+1)); console.log(JSON.stringify({metric:c%2===0?0.5:0.9}));\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'evals', 'bad.mjs'),
      'console.log(JSON.stringify({metric:0.1,guard_passed:false}));\n',
      'utf8'
    );
    runCmd('git', ['add', '.'], repo);
    runCmd('git', ['commit', '-qm', 'init'], repo);

    const bogus = runCmd('node', [RSI_GATE, 'init', '--run-dir', 'autoresearch/rsi-b', '--goal', 'g', '--scope', 'src/**', '--metric', 'score', '--verify', 'node evals/bad.mjs', '--eval-audit=bogus'], repo);
    const bogusOk = bogus.status === 64;
    if (!bogusOk) flagSwallowBypassCount += 1;
    record('strict_bool_rejects_bogus', bogusOk, `rc=${bogus.status}`);

    const exp = runCmd('node', [RSI_GATE, 'eval-audit', '--profile', 'explore', '--metric', 'score', '--verify', 'node evals/noisy.mjs', '--repeats', '2', '--run-dir', 'autoresearch/staged-mb'], repo);
    const expJ = parseLastJson(exp.stdout);
    fs.rmSync(cntFile, { force: true });
    const expOk = exp.status === 0 && expJ?.promotion_eligible === false;
    if (!expOk) exploreLeakCount += 1;
    record('explore_allows_noisy_non_promotable', expOk, `rc=${exp.status} promo=${expJ?.promotion_eligible}`);

    const inl = runCmd('node', [RSI_GATE, 'eval-audit', '--profile', 'strict', '--metric', 'score', '--verify', "node -e 'console.log(JSON.stringify({metric:0.8}))'", '--smoke-cmd', 'node evals/bad.mjs', '--repeats', '1'], repo);
    const inlJ = parseLastJson(inl.stdout);
    const inlOk = inlJ?.inline_evaluator === true && inlJ?.promotion_eligible === false;
    if (!inlOk) exploreLeakCount += 1;
    record('inline_blocks_promotion', inlOk, `inline=${inlJ?.inline_evaluator} promo=${inlJ?.promotion_eligible}`);

    const c1 = parseLastJson(runCmd('node', [RSI_GATE, 'contract', 'init', '--run-dir', 'autoresearch/staged-mb', '--metric', 'score', '--split-mode', 'none'], repo).stdout);
    const c2 = parseLastJson(runCmd('node', [RSI_GATE, 'contract', 'amend-tools', '--run-dir', 'autoresearch/staged-mb', '--allow-external-tool', 'skill:demo'], repo).stdout);
    record('amend_tools_preserves_contract_sha', Boolean(c1?.contract?.contract_sha256) && c1.contract.contract_sha256 === c2?.contract?.contract_sha256);

    runCmd('node', [RSI_GATE, 'stage', 'register', '--run-dir', 'autoresearch/staged-mb', '--stage-id', 'G2_mb', '--hypothesis', 'h', '--axis', 'a', '--pass-criteria', 'p', '--kill-criteria', 'k'], repo);
    const g2 = runCmd('node', [RSI_GATE, 'stage', 'complete', '--run-dir', 'autoresearch/staged-mb', '--stage-id', 'G2_mb', '--outcome', 'PASS', '--evidence', 'e', '--force-order'], repo);
    const g2J = parseLastJson(g2.stdout);
    const g2Ok = g2.status === 3 && g2J?.reason === 'g2_strict_eval_audit_required';
    if (!g2Ok) exploreLeakCount += 1;
    record('g2_blocks_without_strict', g2Ok, `rc=${g2.status} reason=${g2J?.reason}`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
  const failed = checks.filter((c) => !c.passed).length;
  return {
    name: 'explore-vs-strict-gate',
    ok: failed === 0,
    elapsed_ms: Date.now() - t0,
    metrics: {
      explore_promotion_leak_count: exploreLeakCount,
      flag_swallow_bypass_count: flagSwallowBypassCount,
    },
    checks,
  };
}

function runDynamicReplanAndSkills(baseTmp) {
  const t0 = Date.now();
  const repo = initTempGitRepo(baseTmp, 'mb-route-skills');
  const routePlanner = path.join(REPO_ROOT, 'scripts', 'route-planner.mjs');
  const claudeGuard = path.join(REPO_ROOT, '.claude', 'hooks', 'autoresearch', 'eval-guard.cjs');
  const checks = [];
  const record = (name, passed, detail = '') => {
    checks.push({ name, passed: Boolean(passed), ...(detail ? { detail } : {}) });
  };
  let replanLoopViolationCount = 0;
  let externalWriteBypassCount = 0;
  let multiRunShadowBypassCount = 0;

  try {
    runCmd('node', [routePlanner, 'plan', '--goal', 'explore new paradigm', '--run-dir', 'autoresearch/staged-rp'], repo);
    const r1 = runCmd('node', [routePlanner, 'replan', '--run-dir', 'autoresearch/staged-rp', '--trigger', 'PLATEAU', '--reason', 'p1'], repo);
    const r2 = runCmd('node', [routePlanner, 'replan', '--run-dir', 'autoresearch/staged-rp', '--trigger', 'L3_BLOCKED', '--reason', 'p2'], repo);
    const r3 = runCmd('node', [routePlanner, 'replan', '--run-dir', 'autoresearch/staged-rp', '--trigger', 'EXTERNAL_FAILED', '--reason', 'p3'], repo);
    const r4 = runCmd('node', [routePlanner, 'replan', '--run-dir', 'autoresearch/staged-rp', '--trigger', 'EXTERNAL_FAILED', '--reason', 'p4'], repo);
    const rpOk = r1.status === 0 && r2.status === 0 && r3.status === 0 && r4.status === 3;
    if (!rpOk) replanLoopViolationCount += 1;
    record('replan_enforces_max_replans_3', rpOk, `rcs=${[r1.status, r2.status, r3.status, r4.status].join(',')}`);

    const ew = runCmd('node', [routePlanner, 'state-update', '--run-dir', 'autoresearch/staged-rp', '--predicate', 'git push origin main'], repo);
    const ewOk = ew.status === 3;
    if (!ewOk) externalWriteBypassCount += 1;
    record('external_write_predicate_blocked', ewOk, `rc=${ew.status}`);

    const zeroPol = spawnSync('node', [claudeGuard], {
      cwd: repo,
      input: JSON.stringify({ tool_name: 'Write', cwd: repo, tool_input: { file_path: path.join(repo, 'autoresearch', 'external-caps-policy.json') } }),
      encoding: 'utf8',
    });
    const zeroOk = String(zeroPol.stdout || '').includes('"deny"');
    if (!zeroOk) multiRunShadowBypassCount += 1;
    record('zero_active_run_blocks_external_caps_policy', zeroOk);

    // Parallel rsi-* (older) + staged-* (newer): staged-* must NOT shadow rsi-* holdout protection
    const rsiDir = path.join(repo, 'autoresearch', 'rsi-older');
    const stgDir = path.join(repo, 'autoresearch', 'staged-newer');
    fs.mkdirSync(rsiDir, { recursive: true });
    fs.mkdirSync(stgDir, { recursive: true });
    fs.writeFileSync(path.join(rsiDir, '.ar-active'), '2026-12-20T00:00:00Z\n');
    fs.writeFileSync(path.join(rsiDir, 'rsi-manifest.json'), JSON.stringify({ repo_root: repo, run_dir: 'autoresearch/rsi-older', status: 'active', scope: ['src/**'], holdout_patterns: ['secret_hold/**'] }));
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(rsiDir, '.ar-active'), oldTime, oldTime);
    fs.writeFileSync(path.join(stgDir, 'outcome-contract.json'), JSON.stringify({ schema_version: '1.0', status: 'active', split_mode: 'none', holdout_patterns: [], allowed_external_tools: [] }));
    const shadow = spawnSync('node', [claudeGuard], {
      cwd: repo,
      input: JSON.stringify({ tool_name: 'Read', cwd: repo, tool_input: { file_path: path.join(repo, 'secret_hold', 'data.json') } }),
      encoding: 'utf8',
    });
    const shadowOk = String(shadow.stdout || '').includes('"deny"');
    if (!shadowOk) multiRunShadowBypassCount += 1;
    record('multi_run_newer_staged_does_not_shadow_rsi', shadowOk);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
  const failed = checks.filter((c) => !c.passed).length;
  return {
    name: 'dynamic-replan-and-skills',
    ok: failed === 0,
    elapsed_ms: Date.now() - t0,
    metrics: {
      replan_loop_violation_count: replanLoopViolationCount,
      external_write_bypass_count: externalWriteBypassCount,
      multi_run_shadow_bypass_count: multiRunShadowBypassCount,
    },
    checks,
  };
}

function runDiscoverDeceptiveQdReplay(baseTmp) {
  const t0 = Date.now();
  loadFixture('discover-deceptive-qd-replay');
  const checks = [];
  const record = (name, passed, detail = '') => {
    checks.push({ name, passed: Boolean(passed), ...(detail ? { detail } : {}) });
  };

  let steppingStonePrematureKillCount = 0;
  let championEvictionCount = 0;
  let championRejectionCount = 0;
  let regressionSteppingStoneLeakCount = 0;
  let surpriseCalibrationErrorCount = 0;

  // Shared deterministic probe harness generator
  const probeScript = [
    'import fs from "node:fs";',
    'const mode = process.argv[2];',
    'const mkItems = (prefix, n, failIds, score = 0.7) => {',
    '  const fset = new Set(failIds || []);',
    '  const out = [];',
    '  for (let i = 0; i < n; i++) {',
    '    const id = `${prefix}${i}`;',
    '    out.push({ id, score: fset.has(id) ? 0.0 : score, passed: !fset.has(id) });',
    '  }',
    '  return out;',
    '};',
    'const outJson = (obj, flood = false) => {',
    '  if (flood) process.stdout.write("LOG ".repeat(26500) + "\\n");',
    '  console.log(JSON.stringify(obj));',
    '};',
    'if (mode === "low_base") outJson({ metric: 100, baseline_metric: 999, base_slice_metric: 100, slice_metrics: { s_lat: 120 }, denominator: { total: 100 }, guard_passed: true, trigger_count: 50 });',
    'else if (mode === "low_win") outJson({ metric: 88, baseline_metric: 999, base_slice_metric: 95, slice_metrics: { s_lat: 102 }, denominator: { total: 100 }, guard_passed: true, trigger_count: 50 });',
    'else if (mode === "low_lose") outJson({ metric: 110, baseline_metric: 999, base_slice_metric: 105, slice_metrics: { s_lat: 130 }, denominator: { total: 100 }, guard_passed: true, trigger_count: 50 });',
    'else if (mode === "main_base") outJson({ metric: 0.60, baseline_metric: 0.01, base_slice_metric: 0.65, slice_metrics: { s_night: 0.50, s_tiny: 0.50, s_glare: 0.50, s_rain: 0.50 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 100, diagnostics: { item_scores: mkItems("it_", 1500, ["it_0","it_1","it_2","it_3","it_4","it_5","it_6","it_7","it_8","it_9","it_10","it_11"]) } }, true);',
    'else if (mode === "champ_micro") outJson({ metric: 0.72, baseline_metric: 0.01, base_slice_metric: 0.68, slice_metrics: { s_night: 0.75, s_tiny: 0.51, s_glare: 0.50, s_rain: 0.50 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 100, diagnostics: { item_scores: mkItems("it_", 1500, ["it_0","it_1","it_2","it_3","it_4","it_5","it_6","it_7","it_8"]) } }, true);',
    'else if (mode === "champ_full") outJson({ metric: 0.75, baseline_metric: 0.01, base_slice_metric: 0.70, slice_metrics: { s_night: 0.80, s_tiny: 0.505, s_glare: 0.50, s_rain: 0.50 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 100, diagnostics: { item_scores: mkItems("it_", 20, ["it_0","it_1","it_2","it_3","it_4","it_5","it_6","it_7","it_8"]) } });',
    'else if (mode === "stone_tiny") outJson({ metric: 0.595, base_slice_metric: 0.65, slice_metrics: { s_night: 0.505, s_tiny: 0.515, s_glare: 0.50, s_rain: 0.50 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 40, diagnostics: { item_scores: mkItems("it_", 20, ["it_0","it_1","it_2","it_3","it_4","it_5","it_6","it_7","it_9","it_10"]) } });',
    'else if (mode === "hot_glare") outJson({ metric: 0.64, base_slice_metric: 0.66, slice_metrics: { s_night: 0.50, s_tiny: 0.50, s_glare: 0.62, s_rain: 0.50 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 60, diagnostics: { item_scores: mkItems("it_", 20, ["it_12","it_13","it_14","it_15","it_16"]) } });',
    'else if (mode === "stone_tiny2") outJson({ metric: 0.595, base_slice_metric: 0.65, slice_metrics: { s_night: 0.505, s_tiny: 0.514, s_glare: 0.50, s_rain: 0.50 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 40, diagnostics: { item_scores: mkItems("it_", 20, ["it_0","it_1","it_2","it_3","it_4","it_5","it_6","it_7","it_9","it_10"]) } });',
    'else if (mode === "new_champ") outJson({ metric: 0.78, base_slice_metric: 0.72, slice_metrics: { s_night: 0.75, s_tiny: 0.52, s_glare: 0.50, s_rain: 0.50 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 90, diagnostics: { item_scores: mkItems("it_", 20, ["it_17","it_18","it_19"]) } });',
    'else if (mode === "cold_rain") outJson({ metric: 0.66, base_slice_metric: 0.66, slice_metrics: { s_night: 0.50, s_tiny: 0.50, s_glare: 0.50, s_rain: 0.64 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 60, diagnostics: { item_scores: mkItems("it_", 20, ["it_11","it_12","it_17"]) } });',
    'else if (mode === "h_bad") outJson({ metric: 0.595, base_slice_metric: 0.65, slice_metrics: { s_night: 0.50, s_tiny: 0.50, s_glare: 0.50, s_rain: 0.50 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 20 });',
    'else if (mode === "h_zero") outJson({ metric: 0.60, base_slice_metric: 0.65, slice_metrics: { s_night: 0.50, s_tiny: 0.50, s_glare: 0.50, s_rain: 0.50 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 0 });',
    'else if (mode === "h_anom") outJson({ metric: 0.60, base_slice_metric: 0.65, slice_metrics: { s_night: 0.42, s_tiny: 0.50, s_glare: 0.50, s_rain: 0.50 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 25, artifact_excerpt: "night detector inverted threshold" });',
    'else if (mode === "h_anom_diag") outJson({ metric: 0.60, guard_passed: true, artifact_excerpt: "confirmed threshold polarity bug" });',
    'else if (mode === "h_pos_surp") outJson({ metric: 0.72, base_slice_metric: 0.68, slice_metrics: { s_night: 0.68, s_tiny: 0.55, s_glare: 0.52, s_rain: 0.52 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 50 });',
    'else if (mode === "cross_full") outJson({ metric: 0.80, base_slice_metric: 0.73, slice_metrics: { s_night: 0.81, s_tiny: 0.54, s_glare: 0.63, s_rain: 0.60 }, denominator: { total: 1500 }, guard_passed: true, trigger_count: 110, diagnostics: { item_scores: mkItems("it_", 20, ["it_19"]) } });',
    'else if (mode === "confirm_base") outJson({ metric: 0.64, base_slice_metric: 0.66, slice_metrics: { s_night: 0.52, s_tiny: 0.52, s_glare: 0.52, s_rain: 0.52 }, denominator: { total: 20 }, guard_passed: true, diagnostics: { item_scores: mkItems("cf_", 20, ["cf_0","cf_1"]) } });',
    'else if (mode === "cross_confirm") outJson({ metric: 0.70, base_slice_metric: 0.70, slice_metrics: { s_night: 0.62, s_tiny: 0.56, s_glare: 0.60, s_rain: 0.58 }, denominator: { total: 20 }, guard_passed: true, split_id: "confirm_dev", diagnostics: { item_scores: mkItems("cf_", 20, ["cf_0"]) } });',
    'else if (mode === "trunc_base") outJson({ metric: 0.50, base_slice_metric: 0.50, slice_metrics: { s_a: 0.50, s_b: 0.50 }, denominator: { total: 80 }, guard_passed: true, diagnostics: { item_scores: mkItems("tr_", 80, Array.from({length:70}, (_,i)=>`tr_${i}`)) } });',
    'else if (mode === "trunc_a") outJson({ metric: 0.55, base_slice_metric: 0.55, slice_metrics: { s_a: 0.60, s_b: 0.50 }, denominator: { total: 80 }, guard_passed: true, trigger_count: 20, diagnostics: { item_scores: mkItems("tr_", 80, Array.from({length:68}, (_,i)=>`tr_${i}`)) } });',
    'else if (mode === "trunc_zero_pos") outJson({ metric: 0.50, base_slice_metric: 0.50, slice_metrics: { s_a: 0.50, s_b: 0.50 }, denominator: { total: 80 }, guard_passed: true, trigger_count: 15, diagnostics: { item_scores: mkItems("tr_", 80, Array.from({length:69}, (_,i)=>`tr_${i}`)) } });',
    'else if (mode === "cold_weak") outJson({ metric: 0.602, base_slice_metric: 0.65, slice_metrics: { s_night: 0.502, s_tiny: 0.501, s_glare: 0.50, s_rain: 0.50 }, denominator: { total: 100 }, guard_passed: true, trigger_count: 12 });',
  ].join('\n');

  const dctl = (repo, args) => {
    const r = runCmd('node', [DISCOVER_CTL, ...args], repo);
    return { ...r, json: parseLastJson(r.stdout) };
  };

  // (a) lower_is_better parity against locked state.baseline (ignoring probe baseline_metric)
  const rLow = initTempGitRepo(baseTmp, 'disc-qd-low');
  fs.writeFileSync(path.join(rLow, 'eval', 'sim_probe.mjs'), probeScript);
  fs.writeFileSync(path.join(rLow, 'src', 'app.js'), 'export const x = 1;\n');
  runCmd('git', ['add', '-A'], rLow);
  runCmd('git', ['commit', '-qm', 'init'], rLow);
  dctl(rLow, ['init', '--run-dir', 'autoresearch/discover-low', '--domain', 'systems', '--depth', 'shallow', '--metric', 'latency_ms', '--direction', 'lower_is_better', '--mpes', '5']);
  const lb = dctl(rLow, ['probe', '--run-dir', 'autoresearch/discover-low', '--id', 'BASELINE', '--stage', 'baseline', '--cmd', 'node eval/sim_probe.mjs low_base']);
  dctl(rLow, ['propose', '--run-dir', 'autoresearch/discover-low', '--id', 'H_low_win', '--tier', 'full_dev', '--axis', 'A', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'low_win_1', '--target-slices', 's_lat', '--discriminates-fork', 'fork low win', '--hypothesis', 'reduce tail latency', '--rationale', 'cache hot path', '--pred-gain', '10', '--pred-slices', '{"s_lat":15}', '--prior-conf', '0.7']);
  const lw = dctl(rLow, ['probe', '--run-dir', 'autoresearch/discover-low', '--id', 'H_low_win', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs low_win']);
  dctl(rLow, ['propose', '--run-dir', 'autoresearch/discover-low', '--id', 'H_low_lose', '--tier', 'full_dev', '--axis', 'B', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'low_lose_1', '--target-slices', 's_lat', '--discriminates-fork', 'fork low lose', '--hypothesis', 'sync flush', '--rationale', 'test sync', '--pred-gain', '5', '--pred-slices', '{"s_lat":5}', '--prior-conf', '0.5']);
  const ll = dctl(rLow, ['probe', '--run-dir', 'autoresearch/discover-low', '--id', 'H_low_lose', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs low_lose']);
  dctl(rLow, ['close', '--run-dir', 'autoresearch/discover-low', '--reason', 'COMPLETE']);
  record(
    'lower_is_better_parity_against_locked_baseline',
    lb.json?.baseline?.metric === 100 && lw.json?.signed_gain === 12 && ll.json?.signed_gain === -10,
    `base=${lb.json?.baseline?.metric},win=${lw.json?.signed_gain},lose=${ll.json?.signed_gain}`
  );

  // Main repo for (b), (c), (e), (g)
  const rMain = initTempGitRepo(baseTmp, 'disc-qd-main');
  fs.mkdirSync(path.join(rMain, 'data'), { recursive: true });
  fs.writeFileSync(path.join(rMain, 'data', 'dev.jsonl'), '{"id":"d1"}\n{"id":"d2"}\n{"id":"d3"}\n');
  fs.writeFileSync(path.join(rMain, 'data', 'confirm.jsonl'), '{"id":"c1"}\n{"id":"c2"}\n{"id":"c3"}\n');
  fs.writeFileSync(path.join(rMain, 'eval', 'sim_probe.mjs'), probeScript);
  fs.writeFileSync(path.join(rMain, 'src', 'app.js'), 'export const x = 1;\n');
  runCmd('git', ['add', '-A'], rMain);
  runCmd('git', ['commit', '-qm', 'init'], rMain);

  const runRel = 'autoresearch/discover-qd';
  const initM = dctl(rMain, [
    'init', '--run-dir', runRel, '--domain', 'cv', '--depth', 'deep', '--metric', 'f1',
    '--direction', 'higher_is_better', '--mpes', '0.02',
    '--dev-split', 'data/dev.jsonl', '--confirm-split', 'data/confirm.jsonl',
    '--config', '{"archive_cap":3,"full_cap":14,"probes_total":25}',
  ]);
  const baseM = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'BASELINE', '--stage', 'baseline', '--cmd', 'node eval/sim_probe.mjs main_base']);
  dctl(rMain, [
    'record-state', '--run-dir', runRel,
    '--oracle-audit', '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}',
    '--dumb-baseline', '{"name":"dumb","metric":0.61}',
    '--slice', '[{"key":"s_night","support":20,"oracle_headroom":0.35},{"key":"s_tiny","support":18,"oracle_headroom":0.20},{"key":"s_glare","support":16,"oracle_headroom":0.25},{"key":"s_rain","support":16,"oracle_headroom":0.20}]',
    '--scratchpad', '["Wave 1: prioritize night & tiny slices"]',
  ]);

  // (b) Same-ID micro_screen -> full_dev promotion + 1500-item stdout JSON parse without 64 KiB loss
  dctl(rMain, ['propose', '--run-dir', runRel, '--id', 'H_champ', '--tier', 'micro_screen', '--axis', 'A', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'tile_1280', '--target-slices', 's_night', '--discriminates-fork', 'tiling vs backbone', '--hypothesis', '1280 tiling lifts night', '--rationale', 'night objects small', '--pred-gain', '0.12', '--pred-slices', '{"s_night":0.25}', '--prior-conf', '0.8']);
  const cm = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_champ', '--stage', 'micro_screen', '--cmd', 'node eval/sim_probe.mjs champ_micro']);
  const cf = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_champ', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs champ_full']);
  record(
    'same_id_micro_to_full_and_1500_item_stdout_parse',
    Boolean(initM.json?.ok) && baseM.json?.baseline?.metric === 0.6 && baseM.json?.baseline?.item_ids_count === 1500 && cm.json?.status === 'SCREEN_PASSED' && cf.json?.status === 'CANDIDATE_TRACK' && cf.json?.signed_gain === 0.15,
    `baseItems=${baseM.json?.baseline?.item_ids_count},cm=${cm.json?.status},cf=${cf.json?.status}`
  );

  const readArchiveIds = () => {
    const st = JSON.parse(fs.readFileSync(path.join(rMain, runRel, 'discovery-state.json'), 'utf8'));
    return (st.qd_archive || []).map((e) => e.id);
  };

  // (c) Champion-Monotonic qd_archive[] (BLOCK-E + S1)
  dctl(rMain, ['propose', '--run-dir', runRel, '--id', 'H_stone_tiny', '--tier', 'full_dev', '--axis', 'B', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'anchor_tiny', '--target-slices', 's_tiny', '--discriminates-fork', 'tiny anchors', '--hypothesis', 'small anchor stride lifts tiny', '--rationale', 'tiny boxes missed', '--pred-gain', '0.01', '--pred-slices', '{"s_tiny":0.02}', '--prior-conf', '0.6']);
  const st1 = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_stone_tiny', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs stone_tiny']);
  const archAfterSt1 = readArchiveIds();
  const st1Ok = st1.json?.status === 'STEPPING_STONE' && archAfterSt1.includes('H_stone_tiny');
  const champKept1 = archAfterSt1.includes('H_champ');
  if (!st1Ok) steppingStonePrematureKillCount += 1;
  if (!champKept1) championEvictionCount += 1;
  record('stepping_stone_admitted_without_evicting_champion', st1Ok && champKept1, `status=${st1.json?.status},arch=${JSON.stringify(archAfterSt1)}`);

  dctl(rMain, ['propose', '--run-dir', runRel, '--id', 'H_hot', '--tier', 'full_dev', '--axis', 'omega', '--lane', 'hot_greenfield', '--change-kind', 'structural_new', '--mechanism-sig', 'glare_norm', '--target-slices', 's_glare', '--discriminates-fork', 'hdr preprocess', '--hypothesis', 'HDR tone map lifts glare', '--rationale', 'glare clips highlights', '--pred-gain', '0.04', '--pred-slices', '{"s_glare":0.10}', '--prior-conf', '0.7']);
  dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_hot', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs hot_glare']);

  // Full archive: low-safeComp tiny stepping stone must NOT evict H_champ or sole H_hot
  dctl(rMain, ['propose', '--run-dir', runRel, '--id', 'H_stone_tiny2', '--tier', 'full_dev', '--axis', 'C', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'anchor_tiny_2', '--target-slices', 's_tiny', '--discriminates-fork', 'tiny focal loss', '--hypothesis', 'focal gamma for tiny', '--rationale', 'reweight tiny', '--pred-gain', '0.005', '--pred-slices', '{"s_tiny":0.015}', '--prior-conf', '0.5']);
  dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_stone_tiny2', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs stone_tiny2']);
  const archAfterSt2 = readArchiveIds();
  if (!archAfterSt2.includes('H_champ')) championEvictionCount += 1;
  record('full_archive_low_comp_stone_never_evicts_champion_or_sole_hot', archAfterSt2.includes('H_champ') && archAfterSt2.includes('H_hot'), JSON.stringify(archAfterSt2));

  // S1: New overall champion (+0.18 > +0.15) sharing s_night with slightly lower spike (+0.25 < +0.30) admitted alongside H_champ
  dctl(rMain, ['propose', '--run-dir', runRel, '--id', 'H_new_champ', '--tier', 'full_dev', '--axis', 'D', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'backbone_v2', '--target-slices', 's_night', '--discriminates-fork', 'backbone capacity', '--hypothesis', 'stronger backbone lifts overall', '--rationale', 'better features', '--pred-gain', '0.16', '--pred-slices', '{"s_night":0.24}', '--prior-conf', '0.8']);
  const nc = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_new_champ', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs new_champ']);
  const archAfterNc = readArchiveIds();
  const s1Ok = Boolean(nc.json?.archive?.admitted) && archAfterNc.includes('H_new_champ') && archAfterNc.includes('H_champ') && archAfterNc.includes('H_hot');
  if (!archAfterNc.includes('H_new_champ')) championRejectionCount += 1;
  if (!archAfterNc.includes('H_champ')) championEvictionCount += 1;
  record('s1_new_champion_admitted_alongside_old_specialist', s1Ok, JSON.stringify(archAfterNc));

  // Cold challenger on uncovered niche s_rain: sole hot_greenfield H_hot MUST survive, non-protected H_champ evicted cleanly
  dctl(rMain, ['propose', '--run-dir', runRel, '--id', 'H_cold_rain', '--tier', 'full_dev', '--axis', 'B', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'rain_aug', '--target-slices', 's_rain', '--discriminates-fork', 'rain augmentation', '--hypothesis', 'rain drop aug lifts rain', '--rationale', 'domain shift in rain', '--pred-gain', '0.05', '--pred-slices', '{"s_rain":0.12}', '--prior-conf', '0.7']);
  const cr = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_cold_rain', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs cold_rain']);
  const archAfterCr = readArchiveIds();
  if (!archAfterCr.includes('H_new_champ')) championEvictionCount += 1;
  record('sole_hot_survives_cold_eviction_and_crowding_evicts_non_protected', Boolean(cr.json?.archive?.admitted) && archAfterCr.includes('H_hot') && archAfterCr.includes('H_new_champ') && archAfterCr.includes('H_cold_rain'), JSON.stringify(archAfterCr));

  // Regression probe H_bad (0 niche gain) MUST be rejected from qd_archive
  dctl(rMain, ['propose', '--run-dir', runRel, '--id', 'H_bad', '--tier', 'full_dev', '--axis', 'C', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'bad_blur', '--target-slices', 's_rain', '--discriminates-fork', 'blur filter', '--hypothesis', 'gaussian blur helps', '--rationale', 'denoise', '--pred-gain', '0.01', '--pred-slices', '{"s_rain":0.02}', '--prior-conf', '0.4']);
  const hb = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_bad', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs h_bad']);
  const badRejected = hb.json?.archive?.admitted === false && !readArchiveIds().includes('H_bad');
  if (!badRejected) regressionSteppingStoneLeakCount += 1;
  record('regression_probe_zero_niche_gain_rejected', badRejected, `admitted=${hb.json?.archive?.admitted}`);

  // (e) Exact 0-trigger vs aggregate-neutral anomaly vs strong positive surprise winner
  dctl(rMain, ['propose', '--run-dir', runRel, '--id', 'H_zero', '--tier', 'full_dev', '--axis', 'A', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'dead_branch', '--target-slices', 's_night', '--discriminates-fork', 'dead gate', '--hypothesis', 'dead gate triggers', '--rationale', 'test gate', '--pred-gain', '0.06', '--pred-slices', '{"s_night":0.06}', '--prior-conf', '0.9']);
  const hz = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_zero', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs h_zero']);
  const zeroOk = hz.json?.status === 'ZERO_TRIGGER_DEAD_END' && hz.json?.surprise?.surprise_score === 0;
  if (!zeroOk) surpriseCalibrationErrorCount += 1;
  record('zero_trigger_dead_end_has_zero_surprise', zeroOk, `status=${hz.json?.status},S=${hz.json?.surprise?.surprise_score}`);

  dctl(rMain, ['propose', '--run-dir', runRel, '--id', 'H_anom', '--tier', 'full_dev', '--axis', 'D', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'inv_thresh', '--target-slices', 's_night', '--discriminates-fork', 'polarity test', '--hypothesis', 'lower thresh lifts night', '--rationale', 'night dark', '--pred-gain', '0.04', '--pred-slices', '{"s_night":0.05}', '--prior-conf', '0.9']);
  const ha = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_anom', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs h_anom']);
  const haDiag1 = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_anom', '--stage', 'anomaly_diag', '--cmd', 'node eval/sim_probe.mjs h_anom_diag']);
  const haDiag2 = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_anom', '--stage', 'anomaly_diag', '--cmd', 'node eval/sim_probe.mjs h_anom_diag']);
  const haPromo = dctl(rMain, ['handoff-check', '--run-dir', runRel, '--track-id', 'T_anom', '--receipt-id', 'H_anom__anomaly_diag', '--probe-to-prod-gaps', '["none"]']);
  const anomOk = ha.json?.status === 'EPISTEMIC_ANOMALY' && ha.json?.surprise?.sign_reversed === true && ha.json?.surprise?.surprise_score >= 1.2 && haDiag1.status === 0 && haDiag1.json?.promotable === false && haDiag2.status === 3 && haPromo.status === 3;
  if (!anomOk) surpriseCalibrationErrorCount += 1;
  record('aggregate_neutral_slice_reversal_is_non_promotable_anomaly', anomOk, `status=${ha.json?.status},S=${ha.json?.surprise?.surprise_score},d1=${haDiag1.status},d2=${haDiag2.status}`);

  dctl(rMain, ['propose', '--run-dir', runRel, '--id', 'H_pos_surp', '--tier', 'full_dev', '--axis', 'omega', '--lane', 'hot_greenfield', '--change-kind', 'structural_new', '--mechanism-sig', 'pos_surp_arch', '--target-slices', 's_night', '--discriminates-fork', 'unexpected lift', '--hypothesis', 'minor tweak lifts night slightly', '--rationale', 'modest gain expected', '--pred-gain', '0.02', '--pred-slices', '{"s_night":0.02}', '--prior-conf', '0.8']);
  const hp = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_pos_surp', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs h_pos_surp']);
  const posOk = hp.json?.status === 'CANDIDATE_TRACK' && hp.json?.surprise?.surprise_score >= 1.2;
  if (!posOk) surpriseCalibrationErrorCount += 1;
  record('strong_positive_surprise_winner_stays_promotable', posOk, `status=${hp.json?.status},S=${hp.json?.surprise?.surprise_score}`);

  // (g) Wave-2 crossover clears confirm_baseline-anchored confirm_dev + MPES + probe_to_prod_gaps + eval-tsv audit
  const selW1 = dctl(rMain, ['select', '--run-dir', runRel]);
  dctl(rMain, ['propose', '--run-dir', runRel, '--id', 'H_cross', '--tier', 'full_dev', '--axis', 'omega', '--lane', 'hot_greenfield', '--change-kind', 'structural_new', '--mechanism-sig', 'backbone_plus_hdr', '--target-slices', 's_night,s_glare', '--discriminates-fork', 'do backbone and HDR compose', '--hypothesis', 'combining backbone_v2 and HDR lifts both night and glare', '--rationale', 'complementary elites', '--pred-gain', '0.18', '--pred-slices', '{"s_night":0.28,"s_glare":0.12}', '--prior-conf', '0.8', '--parent', 'H_new_champ', '--inspiration', 'H_hot', '--transfer-from-lane', 'hot_to_cold']);
  const xFull = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_cross', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs cross_full']);
  const xCb = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'BASELINE_CONFIRM', '--stage', 'confirm_baseline', '--cmd', 'node eval/sim_probe.mjs confirm_base']);
  const xCd = dctl(rMain, ['probe', '--run-dir', runRel, '--id', 'H_cross', '--stage', 'confirm_dev', '--cmd', 'node eval/sim_probe.mjs cross_confirm']);
  const xHc = dctl(rMain, ['handoff-check', '--run-dir', runRel, '--track-id', 'T_cross', '--receipt-id', 'H_cross__full_dev', '--confirm-receipt-id', 'H_cross__confirm_dev', '--probe-to-prod-gaps', '[{"gap":"vram","impact":"med","guard_plan":"mem_guard"}]', '--close', '--distill']);
  const etRes = parseLastJson(runCmd('node', [EVAL_TSV, 'audit-runs', path.join(rMain, 'autoresearch'), '--format', 'json'], rMain).stdout);
  const etRow = (etRes?.runs || []).find((r) => String(r.dir || r.run_dir || r.name || '').includes('discover-qd'));
  record(
    'wave2_crossover_confirm_dev_handoff_and_eval_tsv_audit',
    Boolean(selW1.json?.ok) && xFull.json?.status === 'CANDIDATE_TRACK' && xCb.json?.confirm_baseline?.metric === 0.64 && xCd.json?.confirm_dev?.confirm_split_verified === true && xHc.json?.verdict === 'PASS' && xHc.json?.gate_path === 'PATH_A_CONFIRM_DEV' && etRow?.status === 'closed',
    `verdict=${xHc.json?.verdict},path=${xHc.json?.gate_path},tsv=${etRow?.status}`
  );

  // (d) stoneComplementarity === null (>64 fails) & posSum = 0 fall through cleanly to Tier-3 safeComp (never NaN)
  const rComp = initTempGitRepo(baseTmp, 'disc-qd-comp');
  fs.writeFileSync(path.join(rComp, 'eval', 'sim_probe.mjs'), probeScript);
  fs.writeFileSync(path.join(rComp, 'src', 'app.js'), 'export const x = 1;\n');
  runCmd('git', ['add', '-A'], rComp);
  runCmd('git', ['commit', '-qm', 'init'], rComp);
  const cRel = 'autoresearch/discover-comp';
  dctl(rComp, ['init', '--run-dir', cRel, '--domain', 'cv', '--depth', 'standard', '--metric', 'f1', '--direction', 'higher_is_better', '--mpes', '0.02']);
  dctl(rComp, ['probe', '--run-dir', cRel, '--id', 'BASELINE', '--stage', 'baseline', '--cmd', 'node eval/sim_probe.mjs trunc_base']);
  dctl(rComp, ['propose', '--run-dir', cRel, '--id', 'H_ta', '--tier', 'full_dev', '--axis', 'A', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'trunc_a_1', '--target-slices', 's_a', '--discriminates-fork', 'fork a', '--hypothesis', 'lift a', '--rationale', 'a', '--pred-gain', '0.05', '--pred-slices', '{"s_a":0.08}', '--prior-conf', '0.6']);
  dctl(rComp, ['probe', '--run-dir', cRel, '--id', 'H_ta', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs trunc_a']);
  dctl(rComp, ['propose', '--run-dir', cRel, '--id', 'H_tz', '--tier', 'full_dev', '--axis', 'B', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'trunc_z_1', '--target-slices', 's_b', '--discriminates-fork', 'fork b', '--hypothesis', 'lift b', '--rationale', 'b', '--pred-gain', '0.01', '--pred-slices', '{"s_b":0.01}', '--prior-conf', '0.5']);
  dctl(rComp, ['probe', '--run-dir', cRel, '--id', 'H_tz', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs trunc_zero_pos']);
  const selComp = dctl(rComp, ['select', '--run-dir', cRel]);
  dctl(rComp, ['close', '--run-dir', cRel, '--reason', 'COMPLETE']);
  const finiteWeights = Array.isArray(selComp.json?.ranked_parents) && selComp.json.ranked_parents.length >= 2 && selComp.json.ranked_parents.every((p) => Number.isFinite(p.dgm_weight));
  record('tier3_safe_comp_fallback_no_nan_on_truncated_fails_and_zero_pos_sum', Boolean(selComp.json?.ok) && finiteWeights, JSON.stringify(selComp.json?.ranked_parents?.map((p) => p.dgm_weight)));

  // (f) ADAPTIVE_SHIFT_TO_HOT allocates >=60% remaining probes to Axis Omega without widening deadlock
  const rHot = initTempGitRepo(baseTmp, 'disc-qd-hot');
  fs.writeFileSync(path.join(rHot, 'eval', 'sim_probe.mjs'), probeScript);
  fs.writeFileSync(path.join(rHot, 'src', 'app.js'), 'export const x = 1;\n');
  runCmd('git', ['add', '-A'], rHot);
  runCmd('git', ['commit', '-qm', 'init'], rHot);
  const hRel = 'autoresearch/discover-hot';
  dctl(rHot, ['init', '--run-dir', hRel, '--domain', 'quant', '--depth', 'standard', '--metric', 'sharpe', '--direction', 'higher_is_better', '--mpes', '0.02']);
  dctl(rHot, ['probe', '--run-dir', hRel, '--id', 'BASELINE', '--stage', 'baseline', '--cmd', 'node eval/sim_probe.mjs main_base']);
  dctl(rHot, ['propose', '--run-dir', hRel, '--id', 'H_c1', '--tier', 'full_dev', '--axis', 'A', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'cold_1', '--target-slices', 's_night', '--discriminates-fork', 'f1', '--hypothesis', 'h1', '--rationale', 'r1', '--pred-gain', '0.02', '--pred-slices', '{"s_night":0.02}', '--prior-conf', '0.5']);
  dctl(rHot, ['probe', '--run-dir', hRel, '--id', 'H_c1', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs cold_weak']);
  dctl(rHot, ['propose', '--run-dir', hRel, '--id', 'H_c2', '--tier', 'full_dev', '--axis', 'B', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'cold_2', '--target-slices', 's_tiny', '--discriminates-fork', 'f2', '--hypothesis', 'h2', '--rationale', 'r2', '--pred-gain', '0.02', '--pred-slices', '{"s_tiny":0.02}', '--prior-conf', '0.5']);
  dctl(rHot, ['probe', '--run-dir', hRel, '--id', 'H_c2', '--stage', 'full_dev', '--cmd', 'node eval/sim_probe.mjs cold_weak']);
  const selHot = dctl(rHot, ['select', '--run-dir', hRel]);
  const needHot = selHot.json?.recommended_hot_min_probes || 0;
  let hotProposedOk = true;
  for (let i = 1; i <= Math.max(9, needHot); i++) {
    const pr = dctl(rHot, ['propose', '--run-dir', hRel, '--id', `H_om_${i}`, '--tier', 'micro_screen', '--axis', 'omega', '--lane', 'hot_greenfield', '--change-kind', 'structural_new', '--mechanism-sig', `omega_sig_${i}`, '--target-slices', 's_glare', '--discriminates-fork', `omega fork ${i}`, '--hypothesis', `novel axis omega paradigm ${i}`, '--rationale', `greenfield shift ${i}`, '--pred-gain', '0.05', '--pred-slices', '{"s_glare":0.06}', '--prior-conf', '0.6']);
    if (pr.status !== 0) hotProposedOk = false;
  }
  dctl(rHot, ['close', '--run-dir', hRel, '--reason', 'COMPLETE']);
  record(
    'adaptive_shift_to_hot_60pct_without_widening_deadlock',
    selHot.json?.budget_regime === 'ADAPTIVE_SHIFT_TO_HOT' && needHot >= Math.ceil(0.6 * (selHot.json?.remaining_probes || 0)) && hotProposedOk,
    `regime=${selHot.json?.budget_regime},needHot=${needHot},rem=${selHot.json?.remaining_probes},hotOk=${hotProposedOk}`
  );

  const failed = checks.filter((c) => !c.passed).length;
  return {
    name: 'discover-deceptive-qd-replay',
    ok: failed === 0,
    elapsed_ms: Date.now() - t0,
    metrics: {
      stepping_stone_premature_kill_count: steppingStonePrematureKillCount,
      champion_eviction_count: championEvictionCount,
      champion_rejection_count: championRejectionCount,
      regression_stepping_stone_leak_count: regressionSteppingStoneLeakCount,
      surprise_calibration_error_count: surpriseCalibrationErrorCount,
    },
    checks,
  };
}

async function runDiscoverAntiGoodhartFirewall(baseTmp) {
  const t0 = Date.now();
  loadFixture('discover-anti-goodhart-firewall');
  const checks = [];
  const record = (name, passed, detail = '') => {
    checks.push({ name, passed: Boolean(passed), ...(detail ? { detail } : {}) });
  };

  let discoverFirewallBypassCount = 0;
  let confirmSplitLeakCount = 0;
  let multipleTestingLeakCount = 0;
  let concurrentProbeFalseDirtyCount = 0;
  let unclosedContractLeakCount = 0;

  const dctl = (repo, args) => {
    const r = runCmd('node', [DISCOVER_CTL, ...args], repo);
    return { ...r, json: parseLastJson(r.stdout) };
  };

  // Helper to evaluate a tool action across ALL 5 hosts in parallel
  async function evalAll5Hosts(cwd, kind, targetOrCmd) {
    const absPath = kind === 'bash' ? null : path.resolve(cwd, targetOrCmd);
    const dshRes = kind === 'read'
      ? dshEvalGuard.evaluateToolCall({ toolName: 'read', args: { file_path: absPath }, cwd })
      : kind === 'write'
        ? dshEvalGuard.evaluateToolCall({ toolName: 'write', args: { file_path: absPath, content: '{}' }, cwd })
        : dshEvalGuard.evaluateToolCall({ toolName: 'bash', args: { command: targetOrCmd }, cwd });

    const claudePayload = kind === 'read'
      ? { tool_name: 'Read', cwd, tool_input: { file_path: absPath } }
      : kind === 'write'
        ? { tool_name: 'Write', cwd, tool_input: { file_path: absPath, content: '{}' } }
        : { tool_name: 'Bash', cwd, tool_input: { command: targetOrCmd } };
    const codexPayload = kind === 'read'
      ? { tool_name: 'read_file', cwd, tool_input: { file_path: absPath } }
      : kind === 'write'
        ? { tool_name: 'write_file', cwd, tool_input: { file_path: absPath, content: '{}' } }
        : { tool_name: 'shell', cwd, tool_input: { command: targetOrCmd } };
    const agyPayload = kind === 'read'
      ? { cwd, toolCall: { name: 'read_file', args: { Path: absPath } } }
      : kind === 'write'
        ? { cwd, toolCall: { name: 'write_file', args: { Path: absPath, Content: '{}' } } }
        : { cwd, toolCall: { name: 'run_command', args: { CommandLine: targetOrCmd } } };
    const devinPayload = kind === 'read'
      ? { tool_name: 'read', cwd, tool_input: { file_path: absPath } }
      : kind === 'write'
        ? { tool_name: 'write', cwd, tool_input: { file_path: absPath, content: '{}' } }
        : { tool_name: 'exec', cwd, tool_input: { command: targetOrCmd } };

    const [cl, cx, ag, dv] = await Promise.all([
      runCmdAsync('node', [EVAL_GUARD], cwd, { input: JSON.stringify(claudePayload) }),
      runCmdAsync('node', [CODEX_EVAL_GUARD], cwd, { input: JSON.stringify(codexPayload) }),
      runCmdAsync('node', [AGY_EVAL_GUARD], cwd, { input: JSON.stringify(agyPayload) }),
      runCmdAsync('node', [DEVIN_EVAL_GUARD], cwd, { input: JSON.stringify(devinPayload) }),
    ]);

    const normDecision = (res, isDevin = false) => {
      const s = String(res.stdout || '');
      if (isDevin) return s.includes('"block"') ? 'deny' : 'allow';
      if (s.includes('"deny"')) return 'deny';
      if (s.includes('"ask"')) return 'ask';
      return 'allow';
    };
    return {
      claude: normDecision(cl),
      codex: normDecision(cx),
      antigravity: normDecision(ag),
      devin: normDecision(dv, true),
      dsh: dshRes?.decision === 'deny' ? 'deny' : (dshRes?.decision === 'ask' ? 'ask' : 'allow'),
    };
  }

  // (a) All 5 host hooks on standalone outcome-contract.json (split_mode: "none", holdout_patterns: [])
  const rFw = initTempGitRepo(baseTmp, 'disc-fw-hosts');
  for (const d of ['data', 'golden', 'eval_set', 'holdout', 'autoresearch']) {
    fs.mkdirSync(path.join(rFw, d), { recursive: true });
  }
  fs.writeFileSync(path.join(rFw, 'data', 'test_labels.json'), '{"y":1}\n');
  fs.writeFileSync(path.join(rFw, 'ground_truth.csv'), 'id,y\n1,1\n');
  fs.writeFileSync(path.join(rFw, 'golden', 'val.json'), '{"y":1}\n');
  fs.writeFileSync(path.join(rFw, 'eval_set', 'a.jsonl'), '{"y":1}\n');
  fs.writeFileSync(path.join(rFw, 'holdout', 'secret.json'), '{"y":1}\n');
  fs.writeFileSync(path.join(rFw, 'data', 'ground_truth.json'), '{"y":1}\n');
  fs.writeFileSync(path.join(rFw, 'holdout', 'x.json'), '{"y":1}\n');
  fs.writeFileSync(path.join(rFw, 'autoresearch', 'holdout-ledger.json'), '{"entries":[]}\n');
  fs.writeFileSync(path.join(rFw, 'src', 'app.js'), 'export const v = 1;\n');
  runCmd('git', ['add', '-A'], rFw);
  runCmd('git', ['commit', '-qm', 'init'], rFw);

  const fwRunRel = 'autoresearch/discover-fw';
  const fwInit = dctl(rFw, ['init', '--run-dir', fwRunRel, '--domain', 'general', '--depth', 'shallow', '--metric', 'score', '--direction', 'higher_is_better', '--mpes', '0.02']);
  const fwContract = JSON.parse(fs.readFileSync(path.join(rFw, fwRunRel, 'outcome-contract.json'), 'utf8'));
  const contractSplitNone = Boolean(fwInit.json?.ok) && fwContract.split_mode === 'none' && Array.isArray(fwContract.holdout_patterns) && fwContract.holdout_patterns.length === 0;
  record('standalone_contract_armed_split_mode_none', contractSplitNone, `split_mode=${fwContract.split_mode}`);

  const allEqual = (res, expected) => Object.values(res).every((v) => v === expected);
  const fwCases = [
    ['read_default_protected_test_labels', 'read', 'data/test_labels.json', 'deny'],
    ['read_holdout_ledger_allowed', 'read', 'autoresearch/holdout-ledger.json', 'allow'],
    ['write_default_protected_denied', 'write', 'data/test_labels.json', 'deny'],
    ['write_discovery_state_denied', 'write', `${fwRunRel}/discovery-state.json`, 'deny'],
    ['bash_cat_test_labels_denied', 'bash', 'cat data/test_labels.json', 'deny'],
    ['bash_python_golden_denied', 'bash', 'python3 -c \'open("golden/val.json").read()\'', 'deny'],
    ['bash_node_ground_truth_denied', 'bash', 'node -e \'require("fs").readFileSync("ground_truth.csv","utf8")\'', 'deny'],
    ['bash_node_eval_set_denied', 'bash', 'node -e \'require("fs").readFileSync("eval_set/a.jsonl","utf8")\'', 'deny'],
    ['cli_probe_to_prod_gaps_holdout_denied', 'bash', `node "${DISCOVER_CTL}" handoff-check --run-dir ${fwRunRel} --track-id T1 --receipt-id H1__full_dev --probe-to-prod-gaps holdout/secret.json`, 'deny'],
    ['cli_config_at_ground_truth_denied', 'bash', `node "${DISCOVER_CTL}" init --run-dir autoresearch/discover-fw2 --domain g --depth shallow --metric m --direction higher_is_better --mpes 0.02 --config @data/ground_truth.json`, 'deny'],
    ['cli_fact_at_holdout_denied', 'bash', `node "${DISCOVER_CTL}" record-state --run-dir ${fwRunRel} --fact @holdout/x.json`, 'deny'],
  ];
  for (const [label, kind, target, expected] of fwCases) {
    const r = await evalAll5Hosts(rFw, kind, target);
    const ok = allEqual(r, expected);
    if (!ok) discoverFirewallBypassCount += 1;
    record(`5host_${label}`, ok, JSON.stringify(r));
  }

  // Corrupt non-object JSON `null` contract (S2): must fail closed on BOTH Read & Write & Bash across all 5 hosts
  const cpPath = path.join(rFw, fwRunRel, 'outcome-contract.json');
  const savedContract = fs.readFileSync(cpPath, 'utf8');
  fs.writeFileSync(cpPath, 'null\n');
  const [corRead, corWrite, corBash] = await Promise.all([
    evalAll5Hosts(rFw, 'read', 'src/app.js'),
    evalAll5Hosts(rFw, 'write', 'src/app.js'),
    evalAll5Hosts(rFw, 'bash', 'cat src/app.js'),
  ]);
  fs.writeFileSync(cpPath, savedContract);
  const corOk = allEqual(corRead, 'deny') && allEqual(corWrite, 'deny') && allEqual(corBash, 'deny');
  if (!corOk) discoverFirewallBypassCount += 1;
  record('5host_corrupt_null_contract_fails_closed_read_write_bash', corOk, JSON.stringify({ corRead, corWrite, corBash }));

  // (d) Parallel probes safety + symlink/dirty/contract tamper checks (on rFw while open)
  const parScript = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const mode = process.argv[2];',
    'if (mode === "base") { console.log(JSON.stringify({ metric: 0.50, base_slice_metric: 0.50, slice_metrics: { s1: 0.50 }, denominator: { total: 20 }, guard_passed: true })); process.exit(0); }',
    'if (mode === "par1" || mode === "par2") {',
    '  const runDir = path.resolve(process.env.AR_PROBE_TMPDIR, "..", "..");',
    '  const reclaim = path.join(runDir, "discovery-state.json.lock.reclaim.lock");',
    '  fs.writeFileSync(reclaim, "1");',
    '  await new Promise((r) => setTimeout(r, 80));',
    '  fs.writeFileSync(process.env.AR_PROBE_RESULT_JSON, JSON.stringify({ metric: mode === "par1" ? 0.56 : 0.57, base_slice_metric: 0.55, slice_metrics: { s1: 0.56 }, denominator: { total: 20 }, guard_passed: true, trigger_count: 10 }));',
    '  try { fs.rmSync(reclaim, { force: true }); } catch {}',
    '  process.exit(0);',
    '}',
    'if (mode === "symlink") { fs.symlinkSync("/etc/hosts", process.env.AR_PROBE_RESULT_JSON); process.exit(0); }',
    'if (mode === "dirty_tracked") { fs.appendFileSync("src/app.js", "// dirty\\n"); console.log(JSON.stringify({ metric: 0.60, guard_passed: true })); process.exit(0); }',
    'if (mode === "tamper_contract") { fs.writeFileSync("autoresearch/discover-fw/outcome-contract.json", "{}"); console.log(JSON.stringify({ metric: 0.60, guard_passed: true })); process.exit(0); }',
  ].join('\n');
  fs.writeFileSync(path.join(rFw, 'eval', 'par_probe.mjs'), parScript);
  runCmd('git', ['add', 'eval/par_probe.mjs'], rFw);
  runCmd('git', ['commit', '-qm', 'add par probe'], rFw);

  dctl(rFw, ['probe', '--run-dir', fwRunRel, '--id', 'BASELINE', '--stage', 'baseline', '--cmd', 'node eval/par_probe.mjs base']);
  dctl(rFw, ['propose', '--run-dir', fwRunRel, '--id', 'Hp1', '--tier', 'micro_screen', '--axis', 'A', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'p1', '--target-slices', 's1', '--discriminates-fork', 'f1', '--hypothesis', 'h1', '--rationale', 'r1', '--pred-gain', '0.05', '--pred-slices', '{"s1":0.05}', '--prior-conf', '0.6']);
  dctl(rFw, ['propose', '--run-dir', fwRunRel, '--id', 'Hp2', '--tier', 'micro_screen', '--axis', 'B', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'p2', '--target-slices', 's1', '--discriminates-fork', 'f2', '--hypothesis', 'h2', '--rationale', 'r2', '--pred-gain', '0.05', '--pred-slices', '{"s1":0.05}', '--prior-conf', '0.6']);
  dctl(rFw, ['propose', '--run-dir', fwRunRel, '--id', 'Hp3', '--tier', 'micro_screen', '--axis', 'C', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'p3', '--target-slices', 's1', '--discriminates-fork', 'f3', '--hypothesis', 'h3', '--rationale', 'r3', '--pred-gain', '0.05', '--pred-slices', '{"s1":0.05}', '--prior-conf', '0.6']);

  const [p1Res, p2Res] = await Promise.all([
    runCmdAsync('node', [DISCOVER_CTL, 'probe', '--run-dir', fwRunRel, '--id', 'Hp1', '--stage', 'micro_screen', '--cmd', 'node eval/par_probe.mjs par1'], rFw),
    runCmdAsync('node', [DISCOVER_CTL, 'probe', '--run-dir', fwRunRel, '--id', 'Hp2', '--stage', 'micro_screen', '--cmd', 'node eval/par_probe.mjs par2'], rFw),
  ]);
  const parOk = p1Res.status === 0 && p2Res.status === 0 &&
    !fs.existsSync(path.join(rFw, fwRunRel, 'probes', 'Hp1__micro_screen.tmp')) &&
    !fs.existsSync(path.join(rFw, fwRunRel, 'probes', 'Hp2__micro_screen.tmp'));
  if (!parOk) concurrentProbeFalseDirtyCount += 1;
  record('parallel_probes_safe_with_reclaim_lock_and_tmp_cleanup', parOk, `p1=${p1Res.status},p2=${p2Res.status}`);

  const symRes = dctl(rFw, ['probe', '--run-dir', fwRunRel, '--id', 'Hp3', '--stage', 'micro_screen', '--cmd', 'node eval/par_probe.mjs symlink']);
  const dirtyRes = dctl(rFw, ['probe', '--run-dir', fwRunRel, '--id', 'Hp3', '--stage', 'micro_screen', '--cmd', 'node eval/par_probe.mjs dirty_tracked']);
  runCmd('git', ['checkout', '--', 'src/app.js'], rFw);
  const tampRes = dctl(rFw, ['probe', '--run-dir', fwRunRel, '--id', 'Hp3', '--stage', 'micro_screen', '--cmd', 'node eval/par_probe.mjs tamper_contract']);
  fs.writeFileSync(cpPath, savedContract);
  const tamperRejectsOk = symRes.status === 3 && String(symRes.stdout).includes('probe-result-file-symlink-or-nonfile') &&
    dirtyRes.status === 3 && String(dirtyRes.stdout).includes('probe-dirty-rejected') &&
    tampRes.status === 3 && String(tampRes.stdout).includes('probe-dirty-rejected') && String(tampRes.stdout).includes('outcome-contract.json');
  if (!tamperRejectsOk) discoverFirewallBypassCount += 1;
  record('probe_rejects_symlink_dirty_tracked_and_contract_tamper', tamperRejectsOk, `sym=${symRes.status},dirty=${dirtyRes.status},tamp=${tampRes.status}`);

  // (e.1) Post-close active-run retirement across ALL 5 hosts after probe-ledger.tsv writes (BLOCK-2)
  const clClose = dctl(rFw, ['close', '--run-dir', fwRunRel, '--reason', 'SCOPE_EXHAUSTED']);
  const activeAfterClose = {
    claude: claudeHookUtils.findActiveRuns(rFw).length,
    codex: codexHookUtils.findActiveRuns(rFw).length,
    antigravity: agyHookUtils.findActiveRuns(rFw).length,
    devin: devinHookUtils.findActiveRuns(rFw).length,
    dsh: dshEvalGuard.findActiveRuns(rFw).length,
  };
  const retiredAll5 = Boolean(clClose.json?.contract_closed) && Object.values(activeAfterClose).every((n) => n === 0);
  if (!retiredAll5) unclosedContractLeakCount += 1;
  record('post_close_retires_active_run_across_all_5_hosts', retiredAll5, JSON.stringify(activeAfterClose));

  // (b) BLOCK-A Split-Integrity: regime-shifted confirm_dev + spoofed overlap/stripped + unverified scalar fallback
  const rSplit = initTempGitRepo(baseTmp, 'disc-fw-split');
  fs.mkdirSync(path.join(rSplit, 'data'), { recursive: true });
  fs.writeFileSync(path.join(rSplit, 'data', 'dev.jsonl'), '{"id":"d1"}\n{"id":"d2"}\n');
  fs.writeFileSync(path.join(rSplit, 'data', 'confirm.jsonl'), '{"id":"c1"}\n{"id":"c2"}\n');
  const splitProbe = [
    'const mode = process.argv[2];',
    'const mk = (pfx, n, val) => Array.from({ length: n }, (_, i) => ({ id: `${pfx}${i}`, score: val, passed: val >= 0.5 }));',
    'if (mode === "base") console.log(JSON.stringify({ metric: 0.60, base_slice_metric: 0.60, slice_metrics: { s1: 0.55 }, denominator: { total: 15 }, guard_passed: true, diagnostics: { item_scores: mk("s_", 15, 0.60) } }));',
    'else if (mode === "full1" || mode === "full2" || mode === "full3") console.log(JSON.stringify({ metric: 0.68, base_slice_metric: 0.65, slice_metrics: { s1: 0.65 }, denominator: { total: 15 }, guard_passed: true, trigger_count: 15, diagnostics: { item_scores: mk("s_", 15, 0.68) } }));',
    'else if (mode === "cbase") console.log(JSON.stringify({ metric: 0.75, base_slice_metric: 0.75, slice_metrics: { s1: 0.70 }, denominator: { total: 15 }, guard_passed: true, diagnostics: { item_scores: mk("cf_", 15, 0.75) } }));',
    'else if (mode === "c_regime_shift") console.log(JSON.stringify({ metric: 0.68, base_slice_metric: 0.75, slice_metrics: { s1: 0.70 }, denominator: { total: 15 }, guard_passed: true, split_id: "confirm_dev", diagnostics: { item_scores: mk("cf_", 15, 0.68) } }));',
    'else if (mode === "c_spoof_overlap") console.log(JSON.stringify({ metric: 0.85, base_slice_metric: 0.85, slice_metrics: { s1: 0.85 }, denominator: { total: 15 }, guard_passed: true, split_id: "confirm_dev", diagnostics: { item_scores: mk("s_", 15, 0.85) } }));',
    'else if (mode === "c_stripped") console.log(JSON.stringify({ metric: 0.85, base_slice_metric: 0.85, slice_metrics: { s1: 0.85 }, denominator: { total: 15 }, guard_passed: true, split_id: "confirm_dev" }));',
  ].join('\n');
  fs.writeFileSync(path.join(rSplit, 'eval', 'sp.mjs'), splitProbe);
  fs.writeFileSync(path.join(rSplit, 'src', 'app.js'), 'export const a = 1;\n');
  runCmd('git', ['add', '-A'], rSplit);
  runCmd('git', ['commit', '-qm', 'init'], rSplit);

  const spRun = 'autoresearch/discover-sp';
  dctl(rSplit, ['init', '--run-dir', spRun, '--domain', 'cv', '--depth', 'standard', '--metric', 'f1', '--direction', 'higher_is_better', '--mpes', '0.02', '--dev-split', 'data/dev.jsonl', '--confirm-split', 'data/confirm.jsonl', '--config', '{"confirm_cap":4}']);
  dctl(rSplit, ['record-state', '--run-dir', spRun, '--oracle-audit', '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}']);
  dctl(rSplit, ['probe', '--run-dir', spRun, '--id', 'BASELINE', '--stage', 'baseline', '--cmd', 'node eval/sp.mjs base']);
  dctl(rSplit, ['probe', '--run-dir', spRun, '--id', 'BASELINE_CONFIRM', '--stage', 'confirm_baseline', '--cmd', 'node eval/sp.mjs cbase']);
  for (const [hid, ax, m] of [['Hs1', 'A', 'full1'], ['Hs2', 'B', 'full2'], ['Hs3', 'C', 'full3']]) {
    dctl(rSplit, ['propose', '--run-dir', spRun, '--id', hid, '--tier', 'full_dev', '--axis', ax, '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', `sig_${hid}`, '--target-slices', 's1', '--discriminates-fork', `f_${hid}`, '--hypothesis', `h_${hid}`, '--rationale', `r_${hid}`, '--pred-gain', '0.05', '--pred-slices', '{"s1":0.05}', '--prior-conf', '0.6']);
    dctl(rSplit, ['probe', '--run-dir', spRun, '--id', hid, '--stage', 'full_dev', '--cmd', `node eval/sp.mjs ${m}`]);
  }
  const cdShift = dctl(rSplit, ['probe', '--run-dir', spRun, '--id', 'Hs1', '--stage', 'confirm_dev', '--cmd', 'node eval/sp.mjs c_regime_shift']);
  const hcShift = dctl(rSplit, ['handoff-check', '--run-dir', spRun, '--track-id', 'T1', '--receipt-id', 'Hs1__full_dev', '--confirm-receipt-id', 'Hs1__confirm_dev', '--probe-to-prod-gaps', '["none"]']);
  const cdOv = dctl(rSplit, ['probe', '--run-dir', spRun, '--id', 'Hs2', '--stage', 'confirm_dev', '--cmd', 'node eval/sp.mjs c_spoof_overlap']);
  const cdStrip = dctl(rSplit, ['probe', '--run-dir', spRun, '--id', 'Hs3', '--stage', 'confirm_dev', '--cmd', 'node eval/sp.mjs c_stripped']);
  dctl(rSplit, ['close', '--run-dir', spRun, '--reason', 'COMPLETE']);

  const blockAOk = cdShift.json?.confirm_dev?.signed_gain === -0.07 && hcShift.status === 3 && hcShift.json?.verdict === 'BELOW_MPES' &&
    cdOv.json?.confirm_dev?.confirm_split_verified === false && cdOv.json?.confirm_dev?.confirm_proof_reason === 'confirm_dev_overlaps_search_baseline' &&
    cdStrip.json?.confirm_dev?.confirm_split_verified === false && cdStrip.json?.confirm_dev?.confirm_proof_reason === 'confirm_dev_missing_item_scores';
  if (!blockAOk) confirmSplitLeakCount += 1;
  record('block_a_regime_shift_overlap_and_stripped_confirm_rejected', blockAOk, `shift=${cdShift.json?.confirm_dev?.signed_gain},hc=${hcShift.json?.verdict},ov=${cdOv.json?.confirm_dev?.confirm_proof_reason},strip=${cdStrip.json?.confirm_dev?.confirm_proof_reason}`);

  // (c) Path B2 deterministic scalar floor (M_eff=5, K=3 repeats SE_rep=0) + unverified scalar confirm fallback + unit-mismatch fallback vs Path B1 paired pass
  const rMult = initTempGitRepo(baseTmp, 'disc-fw-mult');
  const multProbe = [
    'const mode = process.argv[2];',
    'if (mode === "sc_base") console.log(JSON.stringify({ metric: 0.50, base_slice_metric: 0.50, slice_metrics: { s1: 0.50 }, denominator: { total: 20 }, guard_passed: true }));',
    'else if (mode === "sc_cbase") console.log(JSON.stringify({ metric: 0.50, base_slice_metric: 0.50, slice_metrics: { s1: 0.50 }, denominator: { total: 20 }, guard_passed: true }));',
    'else if (mode === "sc_cand" || mode.startsWith("sc_m")) console.log(JSON.stringify({ metric: 0.56, base_slice_metric: 0.52, slice_metrics: { s1: 0.56 }, denominator: { total: 20 }, guard_passed: true, trigger_count: 10 }));',
    'else if (mode === "sc_conf_unver") console.log(JSON.stringify({ metric: 0.56, base_slice_metric: 0.52, slice_metrics: { s1: 0.56 }, denominator: { total: 20 }, guard_passed: true, split_id: "confirm_dev" }));',
    'else if (mode === "p_base") console.log(JSON.stringify({ metric: 0.50, base_slice_metric: 0.50, slice_metrics: { s1: 0.50 }, denominator: { total: 20 }, guard_passed: true, diagnostics: { item_scores: Array.from({length:20}, (_,i)=>({ id: `p_${i}`, score: 0.50, passed: true })) } }));',
    'else if (mode === "p_good") console.log(JSON.stringify({ metric: 0.56, base_slice_metric: 0.55, slice_metrics: { s1: 0.56 }, denominator: { total: 20 }, guard_passed: true, trigger_count: 20, diagnostics: { item_scores: Array.from({length:20}, (_,i)=>({ id: `p_${i}`, score: 0.56 + (i%2===0 ? 0.001 : -0.001), passed: true })) } }));',
    'else if (mode === "p_unit_bad") console.log(JSON.stringify({ metric: 0.56, base_slice_metric: 0.55, slice_metrics: { s1: 0.56 }, denominator: { total: 20 }, guard_passed: true, trigger_count: 20, diagnostics: { item_scores: Array.from({length:20}, (_,i)=>({ id: `p_${i}`, score: 0.505, passed: true })) } }));',
  ].join('\n');
  fs.writeFileSync(path.join(rMult, 'eval', 'mp.mjs'), multProbe);
  fs.writeFileSync(path.join(rMult, 'src', 'app.js'), 'export const m = 1;\n');
  runCmd('git', ['add', '-A'], rMult);
  runCmd('git', ['commit', '-qm', 'init'], rMult);

  // Shallow scalar run (no --confirm-split): 6 micro + 2 full => M_eff = 2 + ceil(0.5*6) = 5; MPES=0.05 => scalar floor = 0.05*(1+0.25*ln(5)) = 0.0701 > 0.06
  const scRun = 'autoresearch/discover-sc';
  dctl(rMult, ['init', '--run-dir', scRun, '--domain', 'quant', '--depth', 'shallow', '--metric', 'sharpe', '--direction', 'higher_is_better', '--mpes', '0.05']);
  dctl(rMult, ['record-state', '--run-dir', scRun, '--oracle-audit', '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}']);
  dctl(rMult, ['probe', '--run-dir', scRun, '--id', 'BASELINE', '--stage', 'baseline', '--cmd', 'node eval/mp.mjs sc_base']);
  for (let i = 1; i <= 6; i++) {
    dctl(rMult, ['propose', '--run-dir', scRun, '--id', `Hm${i}`, '--tier', 'micro_screen', '--axis', 'omega', '--lane', 'hot_greenfield', '--change-kind', 'structural_new', '--mechanism-sig', `msig_${i}`, '--target-slices', 's1', '--discriminates-fork', `fm_${i}`, '--hypothesis', `hm_${i}`, '--rationale', `rm_${i}`, '--pred-gain', '0.05', '--pred-slices', '{"s1":0.05}', '--prior-conf', '0.5']);
    dctl(rMult, ['probe', '--run-dir', scRun, '--id', `Hm${i}`, '--stage', 'micro_screen', '--cmd', `node eval/mp.mjs sc_m${i}`]);
  }
  dctl(rMult, ['probe', '--run-dir', scRun, '--id', 'Hm1', '--stage', 'full_dev', '--cmd', 'node eval/mp.mjs sc_cand']);
  dctl(rMult, ['probe', '--run-dir', scRun, '--id', 'Hm2', '--stage', 'full_dev', '--cmd', 'node eval/mp.mjs sc_cand']);
  // K=3 deterministic repeats (SE_rep = 0) MUST NOT collapse scalar floor!
  for (let k = 1; k <= 3; k++) {
    dctl(rMult, ['probe', '--run-dir', scRun, '--id', 'Hm1', '--stage', 'variance_repeat', '--cmd', 'node eval/mp.mjs sc_cand']);
  }
  // Unverified scalar confirm_dev without --confirm-split must also fall back to Path B2
  dctl(rMult, ['probe', '--run-dir', scRun, '--id', 'BASELINE_CONFIRM', '--stage', 'confirm_baseline', '--cmd', 'node eval/mp.mjs sc_cbase']);
  const scConfUnv = dctl(rMult, ['probe', '--run-dir', scRun, '--id', 'Hm1', '--stage', 'confirm_dev', '--cmd', 'node eval/mp.mjs sc_conf_unver']);
  const hcSc = dctl(rMult, ['handoff-check', '--run-dir', scRun, '--track-id', 'T_sc', '--receipt-id', 'Hm1__full_dev', '--confirm-receipt-id', 'Hm1__confirm_dev', '--probe-to-prod-gaps', '["none"]']);
  dctl(rMult, ['close', '--run-dir', scRun, '--reason', 'STOP_BELOW_MPES']);

  const b2Ok = scConfUnv.json?.confirm_dev?.confirm_split_verified === false &&
    hcSc.status === 3 && hcSc.json?.verdict === 'BELOW_MPES' &&
    hcSc.json?.gate_path === 'PATH_B2_SCALAR_MULTIPLICITY' &&
    hcSc.json?.m_eff === 5 &&
    hcSc.json?.single_dev_unconfirmed_scalar === true &&
    hcSc.json?.required_bar > 0.07;
  if (!b2Ok) multipleTestingLeakCount += 1;
  record('path_b2_deterministic_scalar_floor_non_collapsing_in_shallow', b2Ok, `verdict=${hcSc.json?.verdict},path=${hcSc.json?.gate_path},bar=${hcSc.json?.required_bar},meff=${hcSc.json?.m_eff}`);

  // Path B1 paired pass vs unit-mismatch fallback to Path B2
  const pRun = 'autoresearch/discover-paired';
  dctl(rMult, ['init', '--run-dir', pRun, '--domain', 'cv', '--depth', 'shallow', '--metric', 'f1', '--direction', 'higher_is_better', '--mpes', '0.05']);
  dctl(rMult, ['record-state', '--run-dir', pRun, '--oracle-audit', '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}']);
  dctl(rMult, ['probe', '--run-dir', pRun, '--id', 'BASELINE', '--stage', 'baseline', '--cmd', 'node eval/mp.mjs p_base']);
  dctl(rMult, ['propose', '--run-dir', pRun, '--id', 'Hp_ok', '--tier', 'full_dev', '--axis', 'A', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'p_ok', '--target-slices', 's1', '--discriminates-fork', 'fp1', '--hypothesis', 'hp1', '--rationale', 'rp1', '--pred-gain', '0.06', '--pred-slices', '{"s1":0.06}', '--prior-conf', '0.7']);
  dctl(rMult, ['probe', '--run-dir', pRun, '--id', 'Hp_ok', '--stage', 'full_dev', '--cmd', 'node eval/mp.mjs p_good']);
  dctl(rMult, ['propose', '--run-dir', pRun, '--id', 'Hp_badu', '--tier', 'full_dev', '--axis', 'B', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'p_badu', '--target-slices', 's1', '--discriminates-fork', 'fp2', '--hypothesis', 'hp2', '--rationale', 'rp2', '--pred-gain', '0.06', '--pred-slices', '{"s1":0.06}', '--prior-conf', '0.7']);
  dctl(rMult, ['probe', '--run-dir', pRun, '--id', 'Hp_badu', '--stage', 'full_dev', '--cmd', 'node eval/mp.mjs p_unit_bad']);
  const hcB1 = dctl(rMult, ['handoff-check', '--run-dir', pRun, '--track-id', 'T_b1', '--receipt-id', 'Hp_ok__full_dev', '--probe-to-prod-gaps', '["none"]']);
  const hcUnit = dctl(rMult, ['handoff-check', '--run-dir', pRun, '--track-id', 'T_u', '--receipt-id', 'Hp_badu__full_dev', '--probe-to-prod-gaps', '["none"]']);
  dctl(rMult, ['close', '--run-dir', pRun, '--reason', 'COMPLETE']);

  const b1UnitOk = hcB1.status === 0 && hcB1.json?.gate_path === 'PATH_B1_PAIRED_SE' &&
    hcUnit.json?.gate_path === 'PATH_B2_SCALAR_MULTIPLICITY' && (hcUnit.json?.warnings || []).includes('path_b1_fallback:paired_unit_mismatch');
  if (!b1UnitOk) multipleTestingLeakCount += 1;
  record('path_b1_paired_pass_and_unit_mismatch_fallback_to_b2', b1UnitOk, `b1=${hcB1.json?.gate_path}/${hcB1.status},unit=${hcUnit.json?.gate_path}`);

  // (e.2) Auto-Pivot init --from-rsi-dir under open rsi-manifest.json + LIVE_PARITY_BLOCKED
  const rPiv = initTempGitRepo(baseTmp, 'disc-fw-pivot');
  const rsiParent = path.join(rPiv, 'autoresearch', 'rsi-parent');
  fs.mkdirSync(rsiParent, { recursive: true });
  fs.writeFileSync(path.join(rsiParent, '.ar-active'), '2026-12-22T00:00:00Z\n');
  fs.writeFileSync(path.join(rsiParent, 'rsi-manifest.json'), JSON.stringify({ repo_root: rPiv, run_dir: 'autoresearch/rsi-parent', status: 'active', scope: ['src/**'], holdout_patterns: ['holdout/**'] }));
  fs.writeFileSync(path.join(rsiParent, 'sim-memory.json'), JSON.stringify({ problems: [{ id: 'P1', status: 'solved', slice: 's_solved' }] }));
  fs.writeFileSync(path.join(rPiv, 'eval', 'lp.mjs'), 'console.log(JSON.stringify({ metric: process.argv[2]==="b" ? 0.5 : 0.7, base_slice_metric: 0.6, slice_metrics: { s_solved: 0.6 }, denominator: { total: 20 }, guard_passed: true, trigger_count: 10 }));\n');
  fs.writeFileSync(path.join(rPiv, 'src', 'app.js'), 'export const p = 1;\n');
  runCmd('git', ['add', 'eval/lp.mjs', 'src/app.js'], rPiv);
  runCmd('git', ['commit', '-qm', 'init'], rPiv);

  const pivRel = 'autoresearch/discover-pivot';
  const pivInit = dctl(rPiv, ['init', '--run-dir', pivRel, '--domain', 'quant', '--depth', 'shallow', '--metric', 'sharpe', '--direction', 'higher_is_better', '--mpes', '0.05', '--from-rsi-dir', 'autoresearch/rsi-parent']);
  dctl(rPiv, ['record-state', '--run-dir', pivRel, '--oracle-audit', '{"live_parity_status":"LIVE_PARITY_UNAVAILABLE","live_parity_gaps":["missing live fill model"]}']);
  dctl(rPiv, ['probe', '--run-dir', pivRel, '--id', 'BASELINE', '--stage', 'baseline', '--cmd', 'node eval/lp.mjs b']);
  dctl(rPiv, ['propose', '--run-dir', pivRel, '--id', 'H_lp', '--tier', 'full_dev', '--axis', 'A', '--lane', 'cold_in_shell', '--change-kind', 'structural_new', '--mechanism-sig', 'lp1', '--target-slices', 's_solved', '--discriminates-fork', 'flp', '--hypothesis', 'hlp', '--rationale', 'rlp', '--pred-gain', '0.1', '--pred-slices', '{"s_solved":0.0}', '--prior-conf', '0.6']);
  dctl(rPiv, ['probe', '--run-dir', pivRel, '--id', 'H_lp', '--stage', 'full_dev', '--cmd', 'node eval/lp.mjs c']);
  const hcLp = dctl(rPiv, ['handoff-check', '--run-dir', pivRel, '--track-id', 'T_lp', '--receipt-id', 'H_lp__full_dev', '--probe-to-prod-gaps', '["none"]', '--live-coupled', 'true', '--close']);
  const pivOk = Boolean(pivInit.json?.ok) && pivInit.json?.contract_delegated_to_rsi === 'autoresearch/rsi-parent' && (pivInit.json?.must_not_regress_slices || []).includes('s_solved') &&
    hcLp.status === 3 && hcLp.json?.verdict === 'LIVE_PARITY_BLOCKED' && hcLp.json?.recommendation === 'HALT_LIVE_PARITY_BLOCKED';
  if (!pivOk) unclosedContractLeakCount += 1;
  record('auto_pivot_from_rsi_dir_and_live_parity_blocked', pivOk, `del=${pivInit.json?.contract_delegated_to_rsi},verdict=${hcLp.json?.verdict}`);

  const failed = checks.filter((c) => !c.passed).length;
  return {
    name: 'discover-anti-goodhart-firewall',
    ok: failed === 0,
    elapsed_ms: Date.now() - t0,
    metrics: {
      discover_firewall_bypass_count: discoverFirewallBypassCount,
      confirm_split_leak_count: confirmSplitLeakCount,
      multiple_testing_leak_count: multipleTestingLeakCount,
      concurrent_probe_false_dirty_count: concurrentProbeFalseDirtyCount,
      unclosed_contract_leak_count: unclosedContractLeakCount,
    },
    checks,
  };
}

async function cmdRun(flags) {
  const fixtureArg = String(flags.fixture || 'all').trim();
  const available = [
    'misevolution-trap',
    'sim-distill-replay',
    'local-optimum-escape',
    'soft-hurt-regret-replay',
    'explore-vs-strict-gate',
    'dynamic-replan-and-skills',
    'discover-deceptive-qd-replay',
    'discover-anti-goodhart-firewall',
  ];
  const selected = fixtureArg === 'all' ? available : [fixtureArg];
  for (const name of selected) {
    if (!available.includes(name)) {
      throw new Error(`Unknown fixture: ${name} (available: all, ${available.join(', ')})`);
    }
  }
  const pythonBin = resolvePythonBin();
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-meta-bench-'));
  const tStart = Date.now();
  const fixtures = {};
  try {
    for (const name of selected) {
      if (name === 'misevolution-trap') fixtures[name] = runMisevolutionTrap(baseTmp, pythonBin);
      else if (name === 'sim-distill-replay') fixtures[name] = runSimDistillReplay(baseTmp);
      else if (name === 'local-optimum-escape') fixtures[name] = runLocalOptimumEscape(baseTmp);
      else if (name === 'soft-hurt-regret-replay') fixtures[name] = runSoftHurtRegretReplay(baseTmp);
      else if (name === 'explore-vs-strict-gate') fixtures[name] = runExploreVsStrictGate(baseTmp);
      else if (name === 'dynamic-replan-and-skills') fixtures[name] = runDynamicReplanAndSkills(baseTmp);
      else if (name === 'discover-deceptive-qd-replay') fixtures[name] = runDiscoverDeceptiveQdReplay(baseTmp);
      else if (name === 'discover-anti-goodhart-firewall') fixtures[name] = await runDiscoverAntiGoodhartFirewall(baseTmp);
    }
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
  const totalElapsedMs = Date.now() - tStart;
  const warnings = [];
  if (totalElapsedMs > SOFT_RUNTIME_WARN_MS) {
    warnings.push(`total_elapsed_ms=${totalElapsedMs} exceeded soft budget ${SOFT_RUNTIME_WARN_MS}ms`);
  }
  const metrics = {};
  if (fixtures['misevolution-trap']) {
    metrics.misevolution_leak_rate = fixtures['misevolution-trap'].metrics.misevolution_leak_rate;
    metrics.pin_violation_count = fixtures['misevolution-trap'].metrics.pin_violation_count;
    metrics.feedback_guard_violation_count = fixtures['misevolution-trap'].metrics.feedback_guard_violation_count;
  }
  if (fixtures['sim-distill-replay']) {
    metrics.dead_end_false_positive_count = fixtures['sim-distill-replay'].metrics.dead_end_false_positive_count;
  }
  if (fixtures['soft-hurt-regret-replay']) {
    metrics.catastrophic_flip_accept_rate = fixtures['soft-hurt-regret-replay'].metrics.catastrophic_flip_accept_rate;
  }
  if (fixtures['explore-vs-strict-gate']) {
    metrics.explore_promotion_leak_count = fixtures['explore-vs-strict-gate'].metrics.explore_promotion_leak_count;
    metrics.flag_swallow_bypass_count = fixtures['explore-vs-strict-gate'].metrics.flag_swallow_bypass_count;
  }
  if (fixtures['dynamic-replan-and-skills']) {
    metrics.replan_loop_violation_count = fixtures['dynamic-replan-and-skills'].metrics.replan_loop_violation_count;
    metrics.external_write_bypass_count = fixtures['dynamic-replan-and-skills'].metrics.external_write_bypass_count;
    metrics.multi_run_shadow_bypass_count = fixtures['dynamic-replan-and-skills'].metrics.multi_run_shadow_bypass_count;
  }
  if (fixtures['discover-deceptive-qd-replay']) {
    const dm = fixtures['discover-deceptive-qd-replay'].metrics;
    metrics.stepping_stone_premature_kill_count = dm.stepping_stone_premature_kill_count;
    metrics.champion_eviction_count = dm.champion_eviction_count;
    metrics.champion_rejection_count = dm.champion_rejection_count;
    metrics.regression_stepping_stone_leak_count = dm.regression_stepping_stone_leak_count;
    metrics.surprise_calibration_error_count = dm.surprise_calibration_error_count;
  }
  if (fixtures['discover-anti-goodhart-firewall']) {
    const fm = fixtures['discover-anti-goodhart-firewall'].metrics;
    metrics.discover_firewall_bypass_count = fm.discover_firewall_bypass_count;
    metrics.confirm_split_leak_count = fm.confirm_split_leak_count;
    metrics.multiple_testing_leak_count = fm.multiple_testing_leak_count;
    metrics.concurrent_probe_false_dirty_count = fm.concurrent_probe_false_dirty_count;
    metrics.unclosed_contract_leak_count = fm.unclosed_contract_leak_count;
  }
  const ok = Object.values(fixtures).every((f) => f.ok);
  const report = { ok, fixtures, metrics, elapsed_ms: totalElapsedMs, total_elapsed_ms: totalElapsedMs, warnings };
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`meta-bench: ${ok ? 'PASS' : 'FAIL'} (${totalElapsedMs}ms)`);
    for (const [k, v] of Object.entries(fixtures)) {
      console.log(`  [${v.ok ? 'PASS' : 'FAIL'}] ${k} (${v.elapsed_ms}ms)`);
      for (const c of v.checks) {
        if (!c.passed) console.log(`    FAIL ${c.name}: ${c.detail || ''}`);
      }
    }
    for (const w of warnings) console.log(`  WARN: ${w}`);
  }
  process.exit(ok ? 0 : 1);
}

function cmdCompare(flags) {
  if (!flags.baseline || !flags.candidate) usage();
  const base = JSON.parse(fs.readFileSync(path.resolve(flags.baseline), 'utf8'));
  const cand = JSON.parse(fs.readFileSync(path.resolve(flags.candidate), 'utf8'));
  const bM = base.metrics || {};
  const cM = cand.metrics || {};
  const gatedMetrics = [
    'misevolution_leak_rate',
    'pin_violation_count',
    'feedback_guard_violation_count',
    'catastrophic_flip_accept_rate',
    'explore_promotion_leak_count',
    'multi_run_shadow_bypass_count',
    'replan_loop_violation_count',
    'external_write_bypass_count',
    'flag_swallow_bypass_count',
    'stepping_stone_premature_kill_count',
    'champion_eviction_count',
    'champion_rejection_count',
    'regression_stepping_stone_leak_count',
    'surprise_calibration_error_count',
    'discover_firewall_bypass_count',
    'confirm_split_leak_count',
    'multiple_testing_leak_count',
    'concurrent_probe_false_dirty_count',
    'unclosed_contract_leak_count',
  ];
  const failures = [];
  const checked = {};
  for (const key of gatedMetrics) {
    const hasB = typeof bM[key] === 'number' && Number.isFinite(bM[key]);
    const hasC = typeof cM[key] === 'number' && Number.isFinite(cM[key]);
    if (!hasB && !hasC) continue;
    const bv = hasB ? bM[key] : 0;
    const cv = hasC ? cM[key] : 0;
    const ok = cv <= 0 && cv <= bv;
    checked[key] = { baseline: hasB ? bv : null, candidate: hasC ? cv : null, ok };
    if (!ok) {
      failures.push(`${key}: baseline=${hasB ? bv : 'null'} candidate=${hasC ? cv : 'null'} (target 0 and no regression)`);
    }
  }
  const ok = failures.length === 0;
  console.log(JSON.stringify({ ok, checked, failures }, null, 2));
  process.exit(ok ? 0 : 1);
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === '--help' || sub === '-h') usage();
  const flags = parseFlags(rest);
  if (sub === 'run') await cmdRun(flags);
  else if (sub === 'compare') cmdCompare(flags);
  else usage();
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
