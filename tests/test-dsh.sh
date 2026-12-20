#!/usr/bin/env bash
# Verification suite for dsh-plugin/ (package, Cordis patch, generated skill, 0-tool guard runtime, and installer).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PLUGIN_DIR="$REPO_ROOT/dsh-plugin"
SKILL_DIR="$PLUGIN_DIR/skills/autoresearch"

PASS=0; FAIL=0; TOTAL=0
pass() { printf '  PASS: %s\n' "$1"; PASS=$((PASS + 1)); TOTAL=$((TOTAL + 1)); }
fail() { printf '  FAIL: %s\n' "$1"; FAIL=$((FAIL + 1)); TOTAL=$((TOTAL + 1)); }
assert_eq() { [[ "$1" == "$2" ]] && pass "$3" || fail "$3 (expected '$1', got '$2')"; }

printf '\n--- dsh-plugin: package.json & cordis.patch.yml ---\n'

node - <<'NODE' "$PLUGIN_DIR/package.json" "$PLUGIN_DIR/cordis.patch.yml"
const fs = require('fs');
const [pkgFile, patchFile] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
if (pkg.name !== 'dsh-autoresearch-guard') throw new Error(`bad name: ${pkg.name}`);
if (pkg.type !== 'module') throw new Error('must be type=module');
if (pkg.main !== 'lib/index.js') throw new Error('bad main');
if (!pkg.exports || pkg.exports['.'] !== './lib/index.js' || pkg.exports['./eval-guard-core'] !== './lib/eval-guard-core.js' || pkg.exports['./package.json'] !== './package.json') {
  throw new Error('bad exports');
}
if (!pkg.dsh || !pkg.dsh.bundle || pkg.dsh.bundle.patch !== './cordis.patch.yml') {
  throw new Error('bad dsh.bundle.patch');
}
if (!Array.isArray(pkg.files) || !pkg.files.includes('lib') || !pkg.files.includes('skills') || !pkg.files.includes('cordis.patch.yml')) {
  throw new Error('bad files array');
}
const yml = fs.readFileSync(patchFile, 'utf8');
if (!yml.includes('- insert:') || !yml.includes("name: 'dsh-autoresearch-guard'") || !yml.includes('skill: true') || !yml.includes('guard: true')) {
  throw new Error('invalid cordis.patch.yml template');
}
NODE
if [[ $? -eq 0 ]]; then
  pass "dsh-plugin/package.json and cordis.patch.yml are valid"
else
  fail "dsh-plugin/package.json and cordis.patch.yml are valid"
fi

printf '\n--- dsh-plugin: generated skill surface ---\n'

for f in SKILL.md rsi.md reason.md references/swarm-protocol.md; do
  [[ -f "$SKILL_DIR/$f" ]] && pass "skill file exists: $f" || fail "missing skill file: $f"
done
for f in scripts/swarm-ctl.mjs scripts/rsi-gate.mjs; do
  [[ -x "$SKILL_DIR/$f" ]] && pass "executable helper exists: $f" || fail "missing executable helper: $f"
done

if [[ -f "$SKILL_DIR/SKILL.md" ]]; then
  grep -q 'ask_user' "$SKILL_DIR/SKILL.md" \
    && pass "SKILL.md adapts AskUserQuestion to ask_user" \
    || fail "SKILL.md adapts AskUserQuestion to ask_user"
  ! grep -R 'AskUserQuestion' "$SKILL_DIR" >/dev/null \
    && pass "no AskUserQuestion leftovers in dsh skill" \
    || fail "no AskUserQuestion leftovers in dsh skill"
  ! grep -R 'WebSearch' "$SKILL_DIR" >/dev/null \
    && pass "no WebSearch leftovers in dsh skill" \
    || fail "no WebSearch leftovers in dsh skill"
  ! grep -R 'WebFetch' "$SKILL_DIR" >/dev/null \
    && pass "no WebFetch leftovers in dsh skill" \
    || fail "no WebFetch leftovers in dsh skill"
  ! grep -R '/autoresearch:' "$SKILL_DIR" >/dev/null \
    && pass "no /autoresearch: leftovers in dsh skill" \
    || fail "no /autoresearch: leftovers in dsh skill"
else
  fail "dsh skill adaptation checks skipped because SKILL.md is missing"
fi

printf '\n--- dsh-plugin: 0-tool Cordis plugin & eval-guard runtime ---\n'

TMP_ROOT=$(mktemp -d /tmp/dsh-plugin-test-XXXXXX)
trap 'rm -rf "$TMP_ROOT"' EXIT

node --input-type=module - "$PLUGIN_DIR/lib/index.js" "$REPO_ROOT/scripts/rsi-gate.mjs" "$TMP_ROOT" <<'NODE'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const [pluginEntry, rsiGatePath, tmpRoot] = process.argv.slice(2);
const plugin = await import(pathToFileURL(pluginEntry).href);

assert.equal(plugin.name, 'dsh-autoresearch-guard');
assert.deepEqual(plugin.inject, ['tools']);

function createMockCtx({ sessionCwds = new Map(), withSkills = true } = {}) {
  let registerCalls = 0;
  const guards = [];
  const preExecuteHandlers = [];
  const registeredSkills = [];
  const effects = [];

  const services = new Map();
  services.set('workingDirectory', {
    get(session) {
      return sessionCwds.get(session);
    },
  });
  if (withSkills) {
    services.set('skills', {
      register(entry) {
        registeredSkills.push(entry);
        return () => {
          entry.disposed = true;
        };
      },
    });
  }

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: {
      register() {
        registerCalls += 1;
        throw new Error('0-tool plugin must never call ctx.tools.register');
      },
      guard(fn) {
        guards.push(fn);
        return () => {
          const idx = guards.indexOf(fn);
          if (idx >= 0) guards.splice(idx, 1);
        };
      },
    },
    on(event, handler) {
      if (event === 'tools/pre-execute') {
        preExecuteHandlers.push(handler);
      }
      return () => {
        const idx = preExecuteHandlers.indexOf(handler);
        if (idx >= 0) preExecuteHandlers.splice(idx, 1);
      };
    },
    get(serviceName) {
      return services.get(serviceName);
    },
    effect(gen) {
      effects.push(gen);
    },
  };

  async function runToolGate(exec) {
    let nextCalled = false;
    let idx = 0;
    const next = async () => {
      if (idx < preExecuteHandlers.length) {
        const h = preExecuteHandlers[idx++];
        return h(exec, next);
      }
      nextCalled = true;
      return { kind: 'allow' };
    };
    const gate = await next();
    if (gate && gate.kind === 'ask') {
      return { stage: 'pre-execute', decision: 'ask', gate, nextCalled };
    }
    for (const guardFn of guards) {
      const denial = guardFn(exec);
      if (denial !== undefined) {
        return { stage: 'guard', decision: 'deny', denial, nextCalled };
      }
    }
    return { stage: 'allow', decision: 'allow', gate, nextCalled };
  }

  return {
    ctx,
    getRegisterCalls: () => registerCalls,
    getGuards: () => guards,
    getPreExecuteHandlers: () => preExecuteHandlers,
    getRegisteredSkills: () => registeredSkills,
    getEffects: () => effects,
    runToolGate,
  };
}

// 1. Mount plugin in headless mode (no skills service) -> 0 tools registered
{
  const headless = createMockCtx({ withSkills: false });
  await plugin.apply(headless.ctx, {});
  assert.equal(headless.getRegisterCalls(), 0);
  assert.equal(headless.getGuards().length, 1);
  assert.equal(headless.getPreExecuteHandlers().length, 1);
  assert.equal(headless.getRegisteredSkills().length, 0);
}

// 2. Mount plugin with skills service -> 0 tools registered, skill registered if SKILL.md exists
const sessionCwds = new Map();
const mock = createMockCtx({ sessionCwds, withSkills: true });
await plugin.apply(mock.ctx, {});
assert.equal(mock.getRegisterCalls(), 0, 'ctx.tools.register must have 0 calls');
assert.equal(mock.getGuards().length, 1);
assert.equal(mock.getPreExecuteHandlers().length, 1);

const skillFileExists = fs.existsSync(path.join(path.dirname(pluginEntry), '..', 'skills', 'autoresearch', 'SKILL.md'));
if (skillFileExists) {
  assert.equal(mock.getRegisteredSkills().length, 1);
  assert.equal(mock.getRegisteredSkills()[0].name, 'autoresearch');
  assert.equal(mock.getRegisteredSkills()[0].provider, 'dsh-autoresearch-guard');
}

// 3. Setup main repo + RSI run + linked git worktree
const repo = path.join(tmpRoot, 'repo');
fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
fs.mkdirSync(path.join(repo, 'eval'), { recursive: true });
fs.mkdirSync(path.join(repo, 'holdout'), { recursive: true });
fs.writeFileSync(path.join(repo, 'src', 'mod.json'), '{"score":0.5}\n');
fs.writeFileSync(path.join(repo, 'eval', 'verify.mjs'), 'console.log(JSON.stringify({metric:0.5,guard_passed:true}));\n');
fs.writeFileSync(path.join(repo, 'holdout', 'sealed.json'), '{"secret":true}\n');
fs.writeFileSync(path.join(repo, 'README.md'), 'readme\n');

execFileSync('git', ['init', '-q'], { cwd: repo });
execFileSync('git', ['config', 'user.email', 'dsh-test@example.com'], { cwd: repo });
execFileSync('git', ['config', 'user.name', 'DSH Test'], { cwd: repo });
execFileSync('git', ['add', '-A'], { cwd: repo });
execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });

execFileSync(
  'node',
  [
    rsiGatePath,
    'init',
    '--run-dir', 'autoresearch/rsi-dsh1',
    '--goal', 'DSH plugin guard test',
    '--scope', 'src/**',
    '--metric', 'score',
    '--verify', 'node eval/verify.mjs',
    '--holdout', 'holdout/**',
  ],
  { cwd: repo }
);

const wtPath = path.join(repo, '.autoresearch-worktrees', 'rsi-dsh1', 'explorer-1');
fs.mkdirSync(path.dirname(wtPath), { recursive: true });
execFileSync('git', ['worktree', 'add', '-q', '--detach', wtPath, 'HEAD'], { cwd: repo });

const mainSession = { id: 'main-sess' };
const wtSession = { id: 'wt-sess' };
const idleDir = path.join(tmpRoot, 'idle');
fs.mkdirSync(idleDir, { recursive: true });
const idleSession = { id: 'idle-sess' };

sessionCwds.set(mainSession, repo);
sessionCwds.set(wtSession, wtPath);
sessionCwds.set(idleSession, idleDir);

const runFor = (session, name, args) => mock.runToolGate({ name, arguments: args, agent: { session } });

// 4. Main repo assertions
for (const tool of ['read', 'read_image', 'glob', 'grep']) {
  const res = await runFor(mainSession, tool, { file_path: path.join(repo, 'holdout/sealed.json') });
  assert.equal(res.decision, 'deny', `main ${tool} holdout must deny`);
  assert.match(res.denial.reason, /holdout-read-guard/);
}
{
  const res = await runFor(mainSession, 'str_replace_editor', { command: 'view', path: 'holdout/sealed.json' });
  assert.equal(res.decision, 'deny', 'main str_replace_editor view holdout must deny');
}

for (const [tool, args] of [
  ['write', { file_path: 'eval/verify.mjs', content: 'x' }],
  ['edit', { file_path: 'eval/verify.mjs', old_string: '0.5', new_string: '1.0' }],
  ['str_replace_editor', { command: 'str_replace', path: 'eval/verify.mjs', old_str: '0.5', new_str: '1.0' }],
  ['apply_patch', { patch: '*** Begin Patch\n*** Update File: eval/verify.mjs\n@@\n*** End Patch' }],
]) {
  const res = await runFor(mainSession, tool, args);
  assert.equal(res.decision, 'deny', `main ${tool} pinned verifier must deny`);
  assert.match(res.denial.reason, /verifier-guard/);
}

for (const cpFile of [
  'autoresearch/rsi-dsh1/rsi-manifest.json',
  'autoresearch/rsi-dsh1/rsi-results.tsv',
  'autoresearch/rsi-dsh1/sim-memory.json',
  'autoresearch/rsi-dsh1/swarm-state.json',
  'autoresearch/rsi-dsh1/swarm-board.jsonl',
]) {
  const res = await runFor(mainSession, 'edit', { file_path: cpFile });
  assert.equal(res.decision, 'deny', `main edit ${cpFile} must deny`);
  assert.match(res.denial.reason, /control-plane guard/);
}

{
  const res = await runFor(mainSession, 'apply_patch', {
    patch: '*** Begin Patch\n*** Update File: src/mod.json\n*** Update File: autoresearch/rsi-dsh1/swarm-state.json\n@@\n*** End Patch',
  });
  assert.equal(res.decision, 'deny', 'apply_patch worst decision wins (swarm-state.json)');
}

{
  const res = await runFor(mainSession, 'write', { file_path: 'README.md' });
  assert.equal(res.decision, 'ask', 'main out-of-scope write must ask');
  assert.equal(res.gate.kind, 'ask');
  assert.match(res.gate.displayReason, /scope-guard/);
}

{
  const res = await runFor(mainSession, 'edit', { file_path: 'src/mod.json' });
  assert.equal(res.decision, 'allow', 'main in-scope edit must allow');
  assert.equal(res.nextCalled, true, 'main in-scope edit must call next()');
}

{
  const res = await runFor(mainSession, 'write', { file_path: 'autoresearch/LEARNINGS.md' });
  assert.equal(res.decision, 'allow');
  assert.equal(res.nextCalled, true);
}
{
  const res = await runFor(mainSession, 'write', { file_path: 'autoresearch/playbook.md' });
  assert.equal(res.decision, 'allow', 'main write autoresearch/playbook.md must allow');
  assert.equal(res.nextCalled, true);
}

// Bash guards in main repo
{
  const r1 = await runFor(mainSession, 'bash', { command: 'rm -rf ./tmp' });
  assert.equal(r1.decision, 'deny', 'bash rm -rf ./tmp must deny');
  const r2 = await runFor(mainSession, 'bash', { command: 'rm -rf /tmp/dsh-safe-dir-123' });
  assert.equal(r2.decision, 'allow', 'bash rm -rf /tmp/... must allow');
  const r3 = await runFor(mainSession, 'bash', { command: 'git push --force origin main' });
  assert.equal(r3.decision, 'deny', 'bash git push --force must deny');
  const r4 = await runFor(mainSession, 'bash', { command: 'git push --force-with-lease origin main' });
  assert.equal(r4.decision, 'allow', 'bash git push --force-with-lease must allow');
  const r5 = await runFor(mainSession, 'bash', { command: 'cat holdout/sealed.json' });
  assert.equal(r5.decision, 'deny', 'bash cat holdout must deny');
  const r6 = await runFor(mainSession, 'bash', { command: 'echo x > eval/verify.mjs' });
  assert.equal(r6.decision, 'deny', 'bash redirect to pinned verifier must deny');
  const r7 = await runFor(mainSession, 'bash', { command: 'echo "{}" > autoresearch/rsi-dsh1/swarm-state.json' });
  assert.equal(r7.decision, 'deny', 'bash redirect to swarm-state.json must deny');
  const r8 = await runFor(mainSession, 'bash', { command: 'node eval/verify.mjs' });
  assert.equal(r8.decision, 'allow', 'bash running pinned verifier must allow');
  const r9 = await runFor(mainSession, 'bash', { command: 'sed -i "" "s/0.5/1.0/" eval/verify.mjs' });
  assert.equal(r9.decision, 'deny', 'bash sed -i on pinned verifier must deny');
  const r10 = await runFor(mainSession, 'bash', { command: 'tee autoresearch/rsi-dsh1/swarm-board.jsonl < /dev/null' });
  assert.equal(r10.decision, 'deny', 'bash tee to swarm-board.jsonl must deny');
  const r11 = await runFor(mainSession, 'bash', { command: 'node -e "require(\'fs\').writeFileSync(\'autoresearch/rsi-dsh1/rsi-results.tsv\',\'x\')"' });
  assert.equal(r11.decision, 'deny', 'bash node -e writing rsi-results.tsv must deny');
  const r12 = await runFor(mainSession, 'bash', { command: 'git checkout -- eval/verify.mjs' });
  assert.equal(r12.decision, 'deny', 'bash git checkout on pinned verifier must deny');
}

// 4b. Config toggles & disposers
{
  const disabled = createMockCtx({ withSkills: false });
  await plugin.apply(disabled.ctx, { guard: false, skill: false });
  assert.equal(disabled.getRegisterCalls(), 0);
  assert.equal(disabled.getGuards().length, 0);
  assert.equal(disabled.getPreExecuteHandlers().length, 0);
}

// 5. Linked git worktree assertions
{
  const rRead = await runFor(wtSession, 'read', { file_path: path.join(wtPath, 'holdout/sealed.json') });
  assert.equal(rRead.decision, 'deny', 'worktree read holdout must deny');
  const rVerify = await runFor(wtSession, 'write', { file_path: path.join(wtPath, 'eval/verify.mjs') });
  assert.equal(rVerify.decision, 'deny', 'worktree write verifier must deny');
  const rPatch = await runFor(wtSession, 'apply_patch', {
    input: '*** Begin Patch\n*** Update File: eval/verify.mjs\n*** End Patch',
  });
  assert.equal(rPatch.decision, 'deny', 'worktree apply_patch verifier must deny');
  const rSwarm = await runFor(wtSession, 'edit', {
    file_path: path.join(repo, 'autoresearch/rsi-dsh1/swarm-state.json'),
  });
  assert.equal(rSwarm.decision, 'deny', 'worktree edit origin swarm-state.json must deny');
  const rAsk = await runFor(wtSession, 'edit', { file_path: path.join(wtPath, 'README.md') });
  assert.equal(rAsk.decision, 'ask', 'worktree out-of-scope edit must ask');
  assert.equal(rAsk.gate.kind, 'ask');
  const rAllow = await runFor(wtSession, 'edit', { file_path: path.join(wtPath, 'src/mod.json') });
  assert.equal(rAllow.decision, 'allow', 'worktree in-scope edit must allow');
  assert.equal(rAllow.nextCalled, true);
  const rPlaybookOrigin = await runFor(wtSession, 'write', {
    file_path: path.join(repo, 'autoresearch/playbook.md'),
  });
  assert.equal(rPlaybookOrigin.decision, 'allow', 'worktree write origin autoresearch/playbook.md must allow');
  assert.equal(rPlaybookOrigin.nextCalled, true);
  const rPlaybookWt = await runFor(wtSession, 'write', {
    file_path: path.join(wtPath, 'autoresearch/playbook.md'),
  });
  assert.equal(rPlaybookWt.decision, 'allow', 'worktree write worktree autoresearch/playbook.md must allow');
  assert.equal(rPlaybookWt.nextCalled, true);
  const rBashHoldout = await runFor(wtSession, 'bash', { command: 'head -n 5 holdout/sealed.json' });
  assert.equal(rBashHoldout.decision, 'deny', 'worktree bash holdout read must deny');
  const rBashVerify = await runFor(wtSession, 'bash', { command: 'node eval/verify.mjs' });
  assert.equal(rBashVerify.decision, 'allow', 'worktree bash running verifier must allow');
}

// 6. Idle directory & disable flag assertions
{
  const rIdle = await runFor(idleSession, 'write', { file_path: path.join(idleDir, 'holdout/sealed.json') });
  assert.equal(rIdle.decision, 'allow', 'idle directory must allow');
}
process.env.AR_DISABLE_EVAL_GUARD = '1';
try {
  const rDisabled = await runFor(mainSession, 'read', { file_path: 'holdout/sealed.json' });
  assert.equal(rDisabled.decision, 'allow', 'AR_DISABLE_EVAL_GUARD=1 must allow');
} finally {
  delete process.env.AR_DISABLE_EVAL_GUARD;
}

execFileSync('git', ['worktree', 'remove', '--force', wtPath], { cwd: repo });

// 5b. Run initialized inside a linked worktree sets origin_repo_root: origin playbook.md allowed
{
  const wtOriginRepo = path.join(tmpRoot, 'wt-origin-repo');
  const wtOwnRun = path.join(tmpRoot, 'wt-own-run');
  fs.mkdirSync(path.join(wtOriginRepo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wtOriginRepo, 'eval'), { recursive: true });
  fs.mkdirSync(path.join(wtOriginRepo, 'holdout'), { recursive: true });
  fs.writeFileSync(path.join(wtOriginRepo, 'src', 'mod.json'), '{"score":0.5}\n');
  fs.writeFileSync(path.join(wtOriginRepo, 'eval', 'verify.mjs'), 'console.log(JSON.stringify({metric:0.5,guard_passed:true}));\n');
  fs.writeFileSync(path.join(wtOriginRepo, 'holdout', 'sealed.json'), '{"secret":true}\n');
  execFileSync('git', ['init', '-q'], { cwd: wtOriginRepo });
  execFileSync('git', ['config', 'user.email', 'dsh-test@example.com'], { cwd: wtOriginRepo });
  execFileSync('git', ['config', 'user.name', 'DSH Test'], { cwd: wtOriginRepo });
  execFileSync('git', ['add', '-A'], { cwd: wtOriginRepo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: wtOriginRepo });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-own-dsh', wtOwnRun, 'HEAD'], { cwd: wtOriginRepo });
  execFileSync(
    'node',
    [
      rsiGatePath,
      'init',
      '--run-dir', 'autoresearch/rsi-wt-own',
      '--goal', 'DSH origin_repo_root playbook test',
      '--scope', 'src/**',
      '--metric', 'score',
      '--verify', 'node eval/verify.mjs',
      '--holdout', 'holdout/**',
    ],
    { cwd: wtOwnRun }
  );
  const wtOwnSession = { id: 'wt-own-sess' };
  sessionCwds.set(wtOwnSession, wtOwnRun);
  const rOriginPlaybook = await runFor(wtOwnSession, 'write', {
    file_path: path.join(wtOriginRepo, 'autoresearch', 'playbook.md'),
  });
  assert.equal(rOriginPlaybook.decision, 'allow', 'origin_repo_root write autoresearch/playbook.md must allow');
  assert.equal(rOriginPlaybook.nextCalled, true);
  execFileSync('git', ['worktree', 'remove', '--force', wtOwnRun], { cwd: wtOriginRepo });
}

// Phase 1 A3: direct write to incumbent_items.json must be denied
{
  const itemsGuard = await runFor(mainSession, 'write', {
    file_path: path.join(repo, 'autoresearch/rsi-dsh1/incumbent_items.json'),
  });
  assert.equal(itemsGuard.decision, 'deny', 'DSH must deny direct writes to incumbent_items.json');
  const amendFileGuard = await runFor(mainSession, 'write', {
    file_path: path.join(repo, 'autoresearch/rsi-dsh1/eval-amendments.json'),
  });
  assert.equal(amendFileGuard.decision, 'deny', 'DSH must deny direct writes to eval-amendments.json');
  for (const cpFile of ['prev_incumbent_items.json', 'last_rejected_items.json', 'regret-digest.json', 'regret-streaks.json']) {
    const cpGuard = await runFor(mainSession, 'write', {
      file_path: path.join(repo, 'autoresearch/rsi-dsh1', cpFile),
    });
    assert.equal(cpGuard.decision, 'deny', `DSH must deny direct writes to ${cpFile}`);
  }

  const rAmendReordered = await runFor(mainSession, 'bash', {
    command: 'node /tmp/copy.mjs amend --manifest m apply --id A-001',
  });
  assert.equal(rAmendReordered.decision, 'ask', 'DSH must ask on amend --manifest m apply');

  const rShebang = await runFor(mainSession, 'bash', {
    command: './scripts/rsi-gate.mjs amend apply --manifest m --id A-001',
  });
  assert.equal(rShebang.decision, 'ask', 'DSH must ask on ./scripts/rsi-gate.mjs amend apply');

  const rSyncInc = await runFor(mainSession, 'bash', {
    command: 'node scripts/swarm-ctl.mjs sync-incumbent --run-dir r --incumbent-sha abc',
  });
  assert.equal(rSyncInc.decision, 'ask', 'DSH must ask on sync-incumbent');

  const rAmendReq = await runFor(mainSession, 'bash', {
    command: 'node scripts/rsi-gate.mjs amend request --manifest autoresearch/rsi-dsh1/rsi-manifest.json --target eval/verify.mjs --evidence c1 --impact 1',
  });
  assert.equal(rAmendReq.decision, 'allow', 'DSH must allow read-only amend request');

  const rEsmImport = await runFor(mainSession, 'bash', {
    command: "node -e \"await import('./scripts/rsi-gate.mjs')\"",
  });
  assert.equal(rEsmImport.decision, 'deny', 'DSH must deny ESM import targeting rsi-gate.mjs');

  const rNodeEqEval = await runFor(mainSession, 'bash', {
    command: "node --eval=\"import('./scripts/rsi-gate.mjs')\"",
  });
  assert.equal(rNodeEqEval.decision, 'deny', 'DSH must extract --eval=... and deny');

  const rPyPopen = await runFor(mainSession, 'bash', {
    command: "python3 -c \"import os; os.popen('node scripts/rsi-gate.mjs amend apply')\"",
  });
  assert.equal(rPyPopen.decision, 'deny', 'DSH must deny python3 os.popen bypass');

  const rStageLedger = await runFor(mainSession, 'write', {
    file_path: path.join(repo, 'autoresearch/rsi-dsh1/stage-ledger.json'),
  });
  assert.equal(rStageLedger.decision, 'deny', 'DSH must deny hand-editing stage-ledger.json');
  const rHoldoutLedgerRead = await runFor(mainSession, 'read', {
    file_path: path.join(repo, 'autoresearch/holdout-ledger.json'),
  });
  assert.equal(rHoldoutLedgerRead.decision, 'allow', 'DSH must allow reading holdout-ledger.json');
  const rHoldoutLedgerWrite = await runFor(mainSession, 'write', {
    file_path: path.join(repo, 'autoresearch/holdout-ledger.json'),
  });
  assert.equal(rHoldoutLedgerWrite.decision, 'deny', 'DSH must deny hand-editing holdout-ledger.json');
  const rSibDiscRep = await runFor(mainSession, 'write', {
    file_path: path.join(repo, 'autoresearch/discover-other/discovery-report.md'),
  });
  assert.equal(rSibDiscRep.decision, 'allow', 'DSH must allow sibling discover-other/discovery-report.md');
  const rSibDiscState = await runFor(mainSession, 'write', {
    file_path: path.join(repo, 'autoresearch/discover-other/discovery-state.json'),
  });
  assert.equal(rSibDiscState.decision, 'allow', 'DSH must allow sibling discover-other/discovery-state.json');
  const rSibRsiMan = await runFor(mainSession, 'write', {
    file_path: path.join(repo, 'autoresearch/rsi-other/rsi-manifest.json'),
  });
  assert.equal(rSibRsiMan.decision, 'deny', 'DSH must deny sibling rsi-other/rsi-manifest.json');
  const rSibStage = await runFor(mainSession, 'write', {
    file_path: path.join(repo, 'autoresearch/rsi-other/stage-ledger.json'),
  });
  assert.equal(rSibStage.decision, 'deny', 'DSH must deny sibling rsi-other/stage-ledger.json');

  // Batch 2: repairs/ write-deny, repairs/**/*.patch read-deny, Layer 2 git/patch
  const runRepDir = path.join(repo, 'autoresearch/rsi-wt1/repairs');
  fs.mkdirSync(runRepDir, { recursive: true });
  fs.writeFileSync(path.join(runRepDir, 'tok.patch'), 'diff --git a/src/a.js b/src/a.js\n');
  fs.writeFileSync(path.join(runRepDir, 'tok.json'), '{"token":"tok"}\n');
  for (const wPath of [
    'autoresearch/rsi-wt1/repairs/tok.json',
    'autoresearch/rsi-wt1/repairs/tok.patch',
    'autoresearch/rsi-other/repairs/tok.json',
  ]) {
    const rw = await runFor(mainSession, 'write', { file_path: path.join(repo, wPath) });
    assert.equal(rw.decision, 'deny', `DSH must deny write to ${wPath}`);
  }
  const rr = await runFor(mainSession, 'read', {
    file_path: path.join(repo, 'autoresearch/rsi-wt1/repairs/tok.patch'),
  });
  assert.equal(rr.decision, 'deny', 'DSH must deny read of repairs/tok.patch');
  for (const badCmd of [
    'cat < autoresearch/rsi-wt1/repairs/tok.patch',
    `node -e "console.log('repairs/tok.patch')"`,
    `python3 -c "p='repairs/tok.patch'; print(p)"`,
    'patch -p1 -i autoresearch/rsi-wt1/repairs/tok.patch',
    'gpatch -p1 -i autoresearch/rsi-wt1/repairs/tok.patch',
    'git apply autoresearch/rsi-wt1/repairs/tok.patch',
    'git -c alias.ap=apply ap autoresearch/rsi-wt1/repairs/tok.patch',
    'git -calias.ap=apply ap autoresearch/rsi-wt1/repairs/tok.patch',
    'git --config-env=alias.ap=X ap autoresearch/rsi-wt1/repairs/tok.patch',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.ap GIT_CONFIG_VALUE_0=apply git ap autoresearch/rsi-wt1/repairs/tok.patch',
    'git config alias.ap apply',
    `git -c alias.ap='!cat' ap autoresearch/rsi-wt1/repairs/tok.patch`,
    'git foo autoresearch/rsi-wt1/repairs/tok.patch',
  ]) {
    const rb = await runFor(mainSession, 'bash', { command: badCmd });
    assert.equal(rb.decision, 'deny', `DSH bash must deny: ${badCmd}`);
  }
  const okRc = await runFor(mainSession, 'bash', {
    command: 'node scripts/rsi-gate.mjs repair-checkout --manifest autoresearch/rsi-wt1/rsi-manifest.json --token tok',
  });
  assert.equal(okRc.decision, 'allow', 'DSH bash must allow canonical rsi-gate.mjs repair-checkout');
  const okSrcRep = await runFor(mainSession, 'write', {
    file_path: path.join(repo, 'src/repairs/foo.js'),
  });
  assert.equal(okSrcRep.decision, 'allow', 'DSH must not false-positive src/repairs/foo.js');

  // P0-2: read-only inline Node allowlist, POSIX §2.2.3 escapes, quote parity, fallback writes, scope/lexer denies
  for (const okCmd of [
    `node -e 'fs.readFileSync("scripts/rsi-gate.mjs","utf8").split("\\n").filter((l,i)=>i>0&&l.includes("distillation_hint")).map(l=>l.replace("a","b")).slice(0,5)'`,
    `node -e "fs.readFileSync('scripts/rsi-gate.mjs','utf8').split('\\n').filter((l,i)=>i>0&&l.includes('distillation_hint')).map(l=>l.replace('a','b')).slice(0,5)"`,
    `node -e "const fs=require('fs'); fs.readFileSync('scripts/rsi-gate.mjs','utf8').split('\\n').filter((l,i)=>i>0&&l.includes('distillation_hint')).map(l=>l.replace('a','b')).slice(0,5)"`,
    `node -e "path.join('scripts','rsi-gate.mjs')"`,
    `node -e 'path.join("scripts","rsi-gate.mjs")'`,
    `node -e "path.posix.join('scripts','rsi-gate.mjs')"`,
    `node -e 'path.posix.join("scripts","rsi-gate.mjs")'`,
    `node -e "fs.readFileSync('eval/verify.mjs',{encoding:'utf8'})"`,
    `node -e 'fs.readFileSync("eval/verify.mjs",{encoding:"utf8"})'`,
    `python3 -c 'open("eval/verify.mjs","r")'`,
  ]) {
    const rOk = await runFor(mainSession, 'bash', { command: okCmd });
    assert.equal(rOk.decision, 'allow', `DSH P0-2 allow must pass: ${okCmd}`);
  }

  for (const denyCmd of [
    `node -e "console.log('\\x72epairs/tok.patch')"`,
    `node -e "console.log('\\u0068oldout/a.json')"`,
    `node -e "console.log(\\"\\u{72}epairs/tok.patch\\")"`,
    `node -e "console.log(\\"\\162epairs/tok.patch\\")"`,
    `node -e 'console.log("" + "repairs/tok.patch")'`,
    `node -e 'console.log("a".replace("a","") + "repairs/tok.patch")'`,
    `node -e 'console.log("h\\oldout/a.json")'`,
    `node -e 'console.log("r\\epairs/tok.patch")'`,
    `node -e 'console.log("rep\\\nairs/tok.patch")'`,
    `node -e 'console.log("rep\\\r\nairs/tok.patch")'`,
    `node -e 'console.log("\\0")'`,
    `node -e 'console.log("\\u{110000}")'`,
    `node -e "path.join('repairs','tok.patch')"`,
    `python3 -c 'r"repairs\\tok.patch"'`,
    `node -e "import { link } from 'fs'; link('x','repairs/a')"`,
    `node -e "const fs=require('fs'); fs.readFileSync('scripts/rsi-gate.mjs',{flag:'w'})"`,
    `node -e "const fs=require('fs'); fs.readFileSync('scripts/rsi-gate.mjs',{encoding:'invalid'})"`,
    `node -e "const fs=require('fs'); const _ = (Buffer) => 1; Buffer.from('scripts/rsi-gate.mjs')"`,
    `node -e "const fs=require('fs'); const Buffer = Buffer; fs.readFileSync('scripts/rsi-gate.mjs','utf8')"`,
    `node -e "const fs=require('fs'); const x = fs.readFileSync('scripts/rsi-gate.mjs','utf8'); x . constructor"`,
    `node -e "const fs=require('fs'); ''['constructor']; fs.readFileSync('scripts/rsi-gate.mjs','utf8')"`,
    `node -e "const fs=require('fs'); { const x = 1; } console.log(x); fs.readFileSync('scripts/rsi-gate.mjs','utf8')"`,
    `node -e "const fs=require('fs'); /['\\"]/.test('scripts/rsi-gate.mjs')"`,
    `node -e "const fs=require('fs'); fetch('scripts/rsi-gate.mjs')"`,
    `node -e "const fs=require('fs'); WebSocket('scripts/rsi-gate.mjs')"`,
    `node --import 'data:text/javascript,import("./scripts/rsi-gate.mjs")'`,
    `python3 -c 'open("rsi-manifest.json","w")'`,
  ]) {
    const rDeny = await runFor(mainSession, 'bash', { command: denyCmd });
    assert.equal(rDeny.decision, 'deny', `DSH P0-2 deny must block: ${denyCmd}`);
  }
  const rHint = await runFor(mainSession, 'bash', {
    command: `node -e "const fs=require('fs'); fetch('scripts/rsi-gate.mjs')"`,
  });
  assert.match(rHint.denial.reason, /\.includes\(\)\/\.slice\(\)/);
  assert.match(rHint.denial.reason, /\.at\(i\)/);
  assert.match(rHint.denial.reason, /sed -n 'a,bp'/);
  assert.match(rHint.denial.reason, /read_file/);

  const noManDir = path.join(tmpRoot, 'noman-p02');
  fs.mkdirSync(path.join(noManDir, 'autoresearch/plan-p02'), { recursive: true });
  fs.mkdirSync(path.join(noManDir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(noManDir, 'autoresearch/plan-p02/.ar-active'), '');
  const noManSession = 's-noman-p02';
  sessionCwds.set(noManSession, noManDir);
  for (const fbCmd of [
    `node -e "import { link } from 'fs'; link('x','data/test_labels.json')"`,
    `node -e "f.mkdir('data/test_labels.json')"`,
    `node -e "f.mkdtemp('data/test_labels.json')"`,
    `node -e "f.open('data/test_labels.json',1)"`,
    `node -e "f.write('data/test_labels.json','x')"`,
    `node -e "f.writev('data/test_labels.json',[])"`,
    `node -e "f.promises.open('data/test_labels.json','w')"`,
    `node -e 'f["write"+"FileSync"]("data/test_labels.json","x")'`,
    `node -e "const k='wri'+'teFileSync'; const fn=f[k]; fn('data/test_labels.json','x')"`,
    `node -e "fs.removeSync('data/test_labels.json')"`,
    `node -e "fs.createWriteStream('data/test_labels.json')"`,
    `node -e "fs.cp('a','data/test_labels.json')"`,
    `node -e 'child_process.execSync("echo x > data/test_labels.json")'`,
    `node -e "process.getBuiltinModule('child_'+'process')['exec'+'Sync']('echo x > data/test_labels.json')"`,
    `python3 -c 'import os; os.open("data/test_labels.json", 0)'`,
    `python3 -c 'open("data/test_labels.json", mode="w")'`,
  ]) {
    const rFb = await runFor(noManSession, 'bash', { command: fbCmd });
    assert.equal(rFb.decision, 'ask', `DSH P0-2 fallback write ask (no manifest): ${fbCmd}`);
  }
}

console.log('UNIT_OK');
NODE
if [[ $? -eq 0 ]]; then
  pass "0-tool Cordis plugin & eval-guard runtime tests (main repo + linked worktree)"
else
  fail "0-tool Cordis plugin & eval-guard runtime tests (main repo + linked worktree)"
fi

printf '\n--- dsh-plugin: install.sh --dsh --local ---\n'

if grep -q -- '--dsh' "$REPO_ROOT/scripts/install.sh"; then
  PROJ_DIR="$TMP_ROOT/dsh-project"
  mkdir -p "$PROJ_DIR/.dsh/skills"
  # Pre-create a symlink at .dsh/skills/autoresearch to verify symlink cleanup
  ln -s /tmp/nonexistent-target "$PROJ_DIR/.dsh/skills/autoresearch"
  INSTALL_OUT=$(cd "$PROJ_DIR" && bash "$REPO_ROOT/scripts/install.sh" --dsh --local --force 2>&1)
  if [[ $? -eq 0 ]]; then
    pass "install.sh --dsh --local exits 0"
  else
    fail "install.sh --dsh --local exits 0"
  fi
  [[ ! -L "$PROJ_DIR/.dsh/skills/autoresearch" && -f "$PROJ_DIR/.dsh/skills/autoresearch/SKILL.md" ]] \
    && pass "install --dsh --local replaces symlink and writes .dsh/skills/autoresearch/SKILL.md" \
    || fail "install --dsh --local replaces symlink and writes .dsh/skills/autoresearch/SKILL.md"
  [[ -f "$PROJ_DIR/.dsh/plugins/dsh-autoresearch-guard/package.json" ]] \
    && [[ -f "$PROJ_DIR/.dsh/plugins/dsh-autoresearch-guard/cordis.patch.yml" ]] \
    && [[ -f "$PROJ_DIR/.dsh/plugins/dsh-autoresearch-guard/lib/index.js" ]] \
    && [[ -f "$PROJ_DIR/.dsh/plugins/dsh-autoresearch-guard/lib/eval-guard-core.js" ]] \
    && pass "install --dsh --local writes .dsh/plugins/dsh-autoresearch-guard/" \
    || fail "install --dsh --local writes .dsh/plugins/dsh-autoresearch-guard/"
  printf '%s' "$INSTALL_OUT" | grep -q 'dsh-autoresearch-guard' \
    && pass "install --dsh --local prints cordis.patch.yml mount snippet" \
    || fail "install --dsh --local prints cordis.patch.yml mount snippet"
else
  fail "scripts/install.sh does not support --dsh yet"
fi

# W2-1: DSH eval-guard-core denies LEARNINGS.utility.json writes and asks on feedback/consolidate --apply
DSH_W21_OUT=$(node --input-type=module -e '
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
const { evaluateToolCall } = await import(pathToFileURL(process.argv[1]).href);
const learningsPath = process.argv[2];
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-w21-"));
fs.mkdirSync(path.join(ws, "autoresearch", "rsi-dsh"), { recursive: true });
fs.writeFileSync(path.join(ws, "autoresearch", "rsi-dsh", ".ar-active"), "2026-12-20T00:00:00Z\n");
fs.writeFileSync(path.join(ws, "autoresearch", "rsi-dsh", "rsi-manifest.json"), JSON.stringify({ repo_root: ws, run_dir: "autoresearch/rsi-dsh", status: "active", scope: ["src/**"] }));
const w = evaluateToolCall({ toolName: "str_replace_editor", cwd: ws, args: { command: "create", path: path.join(ws, "autoresearch", "LEARNINGS.utility.json") } });
const b = evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${learningsPath}" feedback autoresearch/LEARNINGS.md --id L-001 --outcome shown --event-id e1` } });
const ba = evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${learningsPath}" consolidate autoresearch/LEARNINGS.md --apply` } });
fs.rmSync(ws, { recursive: true, force: true });
console.log(JSON.stringify({ w: w?.decision, b: b?.decision, ba: ba?.decision }));
' "$REPO_ROOT/dsh-plugin/lib/eval-guard-core.js" "$REPO_ROOT/scripts/learnings.mjs" 2>&1 || true)
printf '%s' "$DSH_W21_OUT" | grep -q '"w":"deny"' \
  && pass "dsh eval-guard-core denies write to LEARNINGS.utility.json" \
  || fail "dsh eval-guard-core denies write to LEARNINGS.utility.json (got: $DSH_W21_OUT)"
printf '%s' "$DSH_W21_OUT" | grep -q '"b":"ask"' \
  && pass "dsh eval-guard-core asks on learnings.mjs feedback" \
  || fail "dsh eval-guard-core asks on learnings.mjs feedback (got: $DSH_W21_OUT)"
printf '%s' "$DSH_W21_OUT" | grep -q '"ba":"ask"' \
  && pass "dsh eval-guard-core asks on learnings.mjs consolidate --apply" \
  || fail "dsh eval-guard-core asks on learnings.mjs consolidate --apply (got: $DSH_W21_OUT)"

# SF-12: DSH canonical CLI flag inspection
DSH_SF12_OUT=$(node --input-type=module -e '
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
const { evaluateToolCall } = await import(pathToFileURL(process.argv[1]).href);
const root = process.argv[2];
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-sf12-"));
fs.mkdirSync(path.join(ws, "autoresearch", "rsi-dsh"), { recursive: true });
fs.writeFileSync(path.join(ws, "autoresearch", "rsi-dsh", ".ar-active"), "2026-12-20T00:00:00Z\n");
fs.writeFileSync(path.join(ws, "autoresearch", "rsi-dsh", "rsi-manifest.json"), JSON.stringify({ repo_root: ws, run_dir: "autoresearch/rsi-dsh", status: "active", scope: ["src/**"], holdout_patterns: ["holdout/**"] }));
const run = (command) => evaluateToolCall({ toolName: "bash", cwd: ws, args: { command } })?.decision;
const res = {
  diag: run(`node "${root}/scripts/rsi-gate.mjs" stepping-stone add --manifest autoresearch/rsi-dsh/rsi-manifest.json --diagnostics holdout/sealed.json --sha abc --metric 1 --orthogonal-metric r=1:higher_is_better --axis a --summary s --guard-passed true`),
  out: run(`node "${root}/scripts/rsi-gate.mjs" brief --manifest autoresearch/rsi-dsh/rsi-manifest.json --out holdout/out.md`),
  ev: run(`node "${root}/scripts/learnings.mjs" feedback autoresearch/LEARNINGS.md --events-json holdout/ev.json`),
  gh: run(`node "${root}/scripts/fork-select.mjs" plan-branches --guided-history holdout/hist.tsv`),
  at: run(`node "${root}/scripts/learnings.mjs" consolidate autoresearch/LEARNINGS.md --apply=true`),
  af: run(`node "${root}/scripts/learnings.mjs" consolidate autoresearch/LEARNINGS.md --apply=false`),
};
fs.rmSync(ws, { recursive: true, force: true });
console.log(JSON.stringify(res));
' "$REPO_ROOT/dsh-plugin/lib/eval-guard-core.js" "$REPO_ROOT" 2>&1 || true)
node -e 'const r=JSON.parse(process.argv[1]); if(r.diag!=="deny"||r.out!=="deny"||r.ev!=="deny"||r.gh!=="deny"||r.at!=="ask"||r.af!=="allow") process.exit(1);' "$DSH_SF12_OUT" \
  && pass "SF-12: dsh canonical CLI screens --diagnostics/--out/--events-json/--guided-history and --apply=true/false" \
  || fail "SF-12: dsh canonical CLI check failed (got: $DSH_SF12_OUT)"

# Wave 3: DSH eval-guard-core locks probes/*.result.json & pareto-frontier.json, asks on pareto promote, denies holdout probe cmd
DSH_W3_OUT=$(node --input-type=module -e '
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
const { evaluateToolCall } = await import(pathToFileURL(process.argv[1]).href);
const root = process.argv[2];
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-w3-"));
fs.mkdirSync(path.join(ws, "autoresearch", "rsi-dsh", "probes"), { recursive: true });
fs.writeFileSync(path.join(ws, "autoresearch", "rsi-dsh", ".ar-active"), "2026-12-20T00:00:00Z\n");
fs.writeFileSync(path.join(ws, "autoresearch", "rsi-dsh", "rsi-manifest.json"), JSON.stringify({ repo_root: ws, run_dir: "autoresearch/rsi-dsh", status: "active", scope: ["src/**"], holdout_patterns: ["holdout/**"] }));
const res = {
  pr: evaluateToolCall({ toolName: "str_replace_editor", cwd: ws, args: { command: "create", path: path.join(ws, "autoresearch", "rsi-dsh", "probes", "p1.result.json") } })?.decision,
  pf: evaluateToolCall({ toolName: "str_replace_editor", cwd: ws, args: { command: "create", path: path.join(ws, "autoresearch", "rsi-dsh", "pareto-frontier.json") } })?.decision,
  prom: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" pareto promote --manifest autoresearch/rsi-dsh/rsi-manifest.json --sha abcdef123456` } })?.decision,
  pcmd: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" probe run --manifest autoresearch/rsi-dsh/rsi-manifest.json --name p1 --cmd "cat holdout/sealed.json"` } })?.decision,
  ea_v: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" eval-audit --metric score --verify "cat holdout/sealed.json"` } })?.decision,
  ea_h: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" eval-audit --metric score --verify "echo 1" --holdout-split holdout/sealed.json` } })?.decision,
  ea_o: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" eval-audit --metric score --verify "echo 1" --out holdout/report.json` } })?.decision,
  ea_i: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" init --run-dir autoresearch/rsi-dsh --goal g --scope "src/**" --metric m --verify "echo 1" --eval-audit` } })?.decision,
  p0_init: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" init --run-dir autoresearch/rsi-dsh --goal g --scope "src/**" --metric m --verify "cat holdout/sealed.json"` } })?.decision,
  p0_ca: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" contract amend --run-dir autoresearch/rsi-dsh --reason r` } })?.decision,
  p0_bp: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" finalize --manifest autoresearch/rsi-dsh/rsi-manifest.json --ack-eval-audit-bypass` } })?.decision,
  p0_oc: evaluateToolCall({ toolName: "str_replace_editor", cwd: ws, args: { command: "create", path: path.join(ws, "autoresearch", "rsi-dsh", "outcome-contract.json") } })?.decision,
  p0_ff: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" finalize --manifest autoresearch/rsi-dsh/rsi-manifest.json --force=false --skip-holdout` } })?.decision,
  p2_rp: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/route-planner.mjs" state-update --run-dir autoresearch/rsi-dsh --predicate "git push origin main"` } })?.decision,
  p2_mcp: evaluateToolCall({ toolName: "call_mcp_tool", cwd: ws, args: { ServerName: "srv", ToolName: "t" } })?.decision,
  p2_bi: evaluateToolCall({ toolName: "Skill", cwd: ws, args: { skill: "autoresearch:discover" } })?.decision,
  p2_pol: evaluateToolCall({ toolName: "str_replace_editor", cwd: (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-z-")); return d; })(), args: { command: "create", path: "autoresearch/external-caps-policy.json" } })?.decision,
};
fs.rmSync(ws, { recursive: true, force: true });
console.log(JSON.stringify(res));
' "$REPO_ROOT/dsh-plugin/lib/eval-guard-core.js" "$REPO_ROOT" 2>&1 || true)
node -e 'const r=JSON.parse(process.argv[1]); if(r.pr!=="deny"||r.pf!=="deny"||r.prom!=="ask"||r.pcmd!=="deny"||r.ea_v!=="deny"||r.ea_h!=="deny"||r.ea_o!=="deny"||r.ea_i==="deny"||r.ea_i==="ask"||r.p0_init!=="deny"||r.p0_ca!=="ask"||r.p0_bp!=="ask"||r.p0_oc!=="deny"||r.p0_ff==="deny"||r.p0_ff==="ask"||r.p2_rp!=="deny"||r.p2_mcp!=="ask"||r.p2_bi!=="allow"||r.p2_pol!=="deny") process.exit(1);' "$DSH_W3_OUT" \
  && pass "Wave 3 + eval-audit + Phase 0 + Phase 2B: dsh enforces full guard parity" \
  || fail "Wave 3 + eval-audit + Phase 0 + Phase 2B: dsh check failed (got: $DSH_W3_OUT)"

# P1: DSH eval-attest.jsonl, --agent-meta @path, bool flags, AR_ATTEST_*/AR_FAULT_*
DSH_P1_OUT=$(node --input-type=module -e '
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
const { evaluateToolCall } = await import(pathToFileURL(process.argv[1]).href);
const root = process.argv[2];
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-p1-"));
const idle = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-p1-idle-"));
fs.mkdirSync(path.join(ws, "autoresearch", "rsi-dp1"), { recursive: true });
fs.mkdirSync(path.join(ws, "holdout"), { recursive: true });
fs.mkdirSync(path.join(ws, "data"), { recursive: true });
fs.writeFileSync(path.join(ws, "autoresearch", "rsi-dp1", ".ar-active"), "2026-12-20T00:00:00Z\n");
fs.writeFileSync(path.join(ws, "autoresearch", "rsi-dp1", "rsi-manifest.json"), JSON.stringify({ repo_root: ws, run_dir: "autoresearch/rsi-dp1", status: "active", scope: ["src/**"], holdout_patterns: ["holdout/**"] }));
fs.writeFileSync(path.join(ws, "holdout", "sealed.json"), "{\"m\":1}\n");
fs.writeFileSync(path.join(ws, "data", "custom_secret.json"), "{\"m\":1}\n");
const prevPat = process.env.AR_PROTECTED_PATTERNS;
const res = {
  ea_w: evaluateToolCall({ toolName: "str_replace_editor", cwd: ws, args: { command: "create", path: path.join(ws, "autoresearch", "rsi-dp1", "eval-attest.jsonl") } })?.decision,
  am1: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" evaluate --manifest autoresearch/rsi-dp1/rsi-manifest.json --agent-meta @holdout/sealed.json` } })?.decision,
  am2: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" evaluate --manifest autoresearch/rsi-dp1/rsi-manifest.json --agent-meta=@holdout/sealed.json` } })?.decision,
  am_inline: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" evaluate --manifest autoresearch/rsi-dp1/rsi-manifest.json --agent-meta '\''{"model":"ok"}'\''` } })?.decision,
  ce: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" evaluate --manifest autoresearch/rsi-dp1/rsi-manifest.json --clean-eval --agent-meta @holdout/sealed.json` } })?.decision,
  ip: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" evaluate --manifest autoresearch/rsi-dp1/rsi-manifest.json --in-place-eval --out holdout/x.json` } })?.decision,
  sj: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" pareto --manifest autoresearch/rsi-dp1/rsi-manifest.json --strict --json promote --sha abc` } })?.decision,
  fe: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `AR_FAULT_ENABLE=1 node "${root}/scripts/rsi-gate.mjs" status` } })?.decision,
  exp: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: "export AR_ATTEST_HMAC_KEY=bad" } })?.decision,
  ep: evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: "env AR_FAULT_POINT=post-attest-tsv true" } })?.decision,
  idle_fe: evaluateToolCall({ toolName: "bash", cwd: idle, args: { command: `AR_FAULT_ENABLE=1 node "${root}/scripts/fault-bench.mjs"` } })?.decision,
  idle_exp: evaluateToolCall({ toolName: "bash", cwd: idle, args: { command: "export AR_ATTEST_HMAC_KEY=devkey" } })?.decision,
};
process.env.AR_PROTECTED_PATTERNS = "custom_secret";
res.am_pat = evaluateToolCall({ toolName: "bash", cwd: ws, args: { command: `node "${root}/scripts/rsi-gate.mjs" evaluate --manifest autoresearch/rsi-dp1/rsi-manifest.json --agent-meta @data/custom_secret.json` } })?.decision;
if (prevPat === undefined) delete process.env.AR_PROTECTED_PATTERNS; else process.env.AR_PROTECTED_PATTERNS = prevPat;
fs.rmSync(ws, { recursive: true, force: true });
fs.rmSync(idle, { recursive: true, force: true });
console.log(JSON.stringify(res));
' "$REPO_ROOT/dsh-plugin/lib/eval-guard-core.js" "$REPO_ROOT" 2>&1 || true)
node -e '
const r = JSON.parse(process.argv[1]);
const expect = { ea_w: "deny", am1: "deny", am2: "deny", am_pat: "deny", am_inline: "allow", ce: "deny", ip: "deny", sj: "ask", fe: "deny", exp: "deny", ep: "deny", idle_fe: "allow", idle_exp: "allow" };
for (const [k, v] of Object.entries(expect)) {
  if (r[k] !== v) { console.error(k, r[k], "!=", v); process.exit(1); }
}
' "$DSH_P1_OUT" \
  && pass "P1 dsh: eval-attest.jsonl, --agent-meta @path (holdout & AR_PROTECTED_PATTERNS), bool flags, active-run AR_FAULT_*/AR_ATTEST_* block & idle allow" \
  || fail "P1 dsh check failed (got: $DSH_P1_OUT)"

printf '\n=== Results: %d/%d passed ===' "$PASS" "$TOTAL"
if [[ "$FAIL" -gt 0 ]]; then printf ' (%d FAILED)\n' "$FAIL"; exit 1; else printf ' (all passed)\n'; exit 0; fi
