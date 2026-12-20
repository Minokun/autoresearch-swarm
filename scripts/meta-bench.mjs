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
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'meta-bench');
const RSI_GATE = path.join(REPO_ROOT, 'scripts', 'rsi-gate.mjs');
const LEARNINGS = path.join(REPO_ROOT, 'scripts', 'learnings.mjs');
const EVAL_GUARD = path.join(REPO_ROOT, '.claude', 'hooks', 'autoresearch', 'eval-guard.cjs');
const FORK_SELECT = path.join(REPO_ROOT, 'scripts', 'fork-select.mjs');
const EVAL_GUARD_BASH = path.join(REPO_ROOT, '.claude', 'hooks', 'autoresearch', 'lib', 'eval-guard-bash.cjs');
const RSI_CRITIC_PY = path.join(REPO_ROOT, 'scripts', 'antigravity-workflows', 'rsi-critic.py');
const SOFT_RUNTIME_WARN_MS = 30_000;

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

function cmdRun(flags) {
  const fixtureArg = String(flags.fixture || 'all').trim();
  const available = [
    'misevolution-trap',
    'sim-distill-replay',
    'local-optimum-escape',
    'soft-hurt-regret-replay',
    'explore-vs-strict-gate',
    'dynamic-replan-and-skills',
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

function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === '--help' || sub === '-h') usage();
  const flags = parseFlags(rest);
  if (sub === 'run') cmdRun(flags);
  else if (sub === 'compare') cmdCompare(flags);
  else usage();
}

main();
