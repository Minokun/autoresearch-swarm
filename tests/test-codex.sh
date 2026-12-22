#!/usr/bin/env bash
# Verification suite for OpenAI Codex support (manifest, agents TOML, generated skills,
# native hooks, linked-worktree guardrails, and installer).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PLUGIN_DIR="$REPO_ROOT/plugins/autoresearch"
SKILL_DIR="$PLUGIN_DIR/skills/autoresearch"
AGENTS_SKILL_DIR="$REPO_ROOT/.agents/skills/autoresearch"
AGENTS_DIR="$PLUGIN_DIR/agents"
HOOKS_DIR="$PLUGIN_DIR/hooks"
INSTALL="$REPO_ROOT/scripts/install.sh"

PASS=0; FAIL=0; TOTAL=0
PYTHON_BIN=""
for cand in python3 python; do
  if command -v "$cand" >/dev/null 2>&1 && "$cand" -c "import sys" >/dev/null 2>&1; then
    PYTHON_BIN="$cand"
    break
  fi
done
[[ -n "$PYTHON_BIN" ]] || { printf '  FAIL: python3/python unavailable\n' >&2; exit 1; }
pass() { printf '  PASS: %s\n' "$1"; PASS=$((PASS + 1)); TOTAL=$((TOTAL + 1)); }
fail() { printf '  FAIL: %s\n' "$1"; FAIL=$((FAIL + 1)); TOTAL=$((TOTAL + 1)); }
assert_eq() { [[ "$1" == "$2" ]] && pass "$3" || fail "$3 (expected '$1', got '$2')"; }
assert_contains() { printf '%s' "$2" | grep -qE -- "$1" && pass "$3" || fail "$3 (missing '$1'; got '$2')"; }

printf '\n--- codex: manifest & hooks.json schema ---\n'

node - <<'NODE' "$PLUGIN_DIR/.codex-plugin/plugin.json" "$PLUGIN_DIR/hooks.json"
const fs = require('fs');
const [pluginFile, hooksFile] = process.argv.slice(2);
const plugin = JSON.parse(fs.readFileSync(pluginFile, 'utf8'));
if (plugin.name !== 'autoresearch') throw new Error('bad plugin name');
if (plugin.version !== '2.3.11-codex.0') throw new Error('bad plugin version');
if (plugin.repository !== 'https://github.com/Minokun/autoresearch-swarm') throw new Error('bad repository');
if (plugin.hooks !== './hooks.json') throw new Error('missing hooks field');
if (!plugin.description.includes('15 commands') || !plugin.description.includes('regression')) {
  throw new Error('description missing parity markers');
}
const hooksDoc = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
if (!hooksDoc.hooks || typeof hooksDoc.hooks !== 'object' || Array.isArray(hooksDoc.hooks)) {
  throw new Error('hooks.json must wrap events under top-level hooks');
}
const h = hooksDoc.hooks;
if (!Array.isArray(h.PreToolUse) || !Array.isArray(h.UserPromptSubmit) || !Array.isArray(h.SubagentStart)) {
  throw new Error('missing PreToolUse/UserPromptSubmit/SubagentStart');
}
const pre = h.PreToolUse;
if (!pre.some((g) => g.matcher.includes('Bash') && g.matcher.includes('exec_command'))) {
  throw new Error('missing shell matcher');
}
if (!pre.some((g) => g.matcher.includes('apply_patch') && g.matcher.includes('Write'))) {
  throw new Error('missing file/patch matcher');
}
const serialized = JSON.stringify(hooksDoc);
for (const name of [
  'dangerous-cmd-block.cjs',
  'privacy-block.cjs',
  'eval-guard.cjs',
  'iteration-context.cjs',
  'subagent-context.cjs'
]) {
  if (!serialized.includes(`./hooks/${name}`)) throw new Error(`missing ${name}`);
}
if (!serialized.includes('./hooks/node-hook-runner.sh')) throw new Error('missing node-hook-runner');
NODE
if [[ $? -eq 0 ]]; then pass "plugin.json and hooks.json match Codex schema"; else fail "plugin.json and hooks.json match Codex schema"; fi

printf '\n--- codex: custom agent TOML templates ---\n'

for spec in \
  "autoresearch-explorer:workspace-write" \
  "autoresearch-wildcard:workspace-write" \
  "autoresearch-scout:read-only" \
  "autoresearch-critic:read-only" \
  "autoresearch-blind-judge:read-only"; do
  name="${spec%%:*}"
  mode="${spec##*:}"
  toml="$AGENTS_DIR/${name}.toml"
  [[ -f "$toml" ]] && pass "agent template exists: ${name}.toml" || fail "agent template exists: ${name}.toml"
  grep -q "^name = \"${name}\"$" "$toml" \
    && grep -q '^description = ' "$toml" \
    && grep -q '^developer_instructions = ' "$toml" \
    && grep -q "^sandbox_mode = \"${mode}\"$" "$toml" \
    && pass "${name}.toml has valid fields & sandbox_mode=${mode}" \
    || fail "${name}.toml has valid fields & sandbox_mode=${mode}"
  ! grep -qE '^\s*model\s*=' "$toml" \
    && pass "${name}.toml omits hardcoded model" \
    || fail "${name}.toml omits hardcoded model"
done

printf '\n--- codex: generated skill surface & host adaptations ---\n'

for root in "$SKILL_DIR" "$AGENTS_SKILL_DIR"; do
  label="${root#$REPO_ROOT/}"
  for f in autoresearch.md plan.md rsi.md discover.md debug.md fix.md security.md ship.md scenario.md predict.md learn.md reason.md probe.md evals.md improve.md regression.md SKILL.md; do
    [[ -f "$root/$f" ]] && pass "$label/$f exists" || fail "$label/$f exists"
  done
  for f in swarm-protocol.md fork-and-flush.md research-charter-protocol.md domain-anti-goodhart.md staged-research-protocol.md; do
    [[ -f "$root/references/$f" ]] && pass "$label/references/$f exists" || fail "$label/references/$f exists"
  done
  for f in orchestrate.sh score-regression.sh eval-tsv.mjs blind-judge.mjs fork-select.mjs learnings.mjs rsi-gate.mjs swarm-ctl.mjs assert-eval.mjs; do
    [[ -x "$root/scripts/$f" ]] && pass "$label/scripts/$f executable" || fail "$label/scripts/$f executable"
  done
done

grep -q 'request_user_input' "$SKILL_DIR/SKILL.md" \
  && pass "SKILL.md uses request_user_input" \
  || fail "SKILL.md uses request_user_input"
grep -q '\$autoresearch rsi' "$SKILL_DIR/SKILL.md" \
  && grep -q '\$autoresearch plan' "$SKILL_DIR/SKILL.md" \
  && pass "SKILL.md uses Codex \$autoresearch space-separated syntax" \
  || fail "SKILL.md uses Codex \$autoresearch space-separated syntax"
! grep -R 'AskUserQuestion' "$SKILL_DIR" >/dev/null \
  && pass "no AskUserQuestion leftovers in Codex skill" \
  || fail "no AskUserQuestion leftovers in Codex skill"
! grep -R '/autoresearch:' "$SKILL_DIR" >/dev/null \
  && pass "no slash-colon /autoresearch: leftovers in Codex skill" \
  || fail "no slash-colon /autoresearch: leftovers in Codex skill"

grep -q 'OpenAI Codex Native Implementation' "$SKILL_DIR/references/swarm-protocol.md" \
  && grep -q 'spawn_agent' "$SKILL_DIR/references/swarm-protocol.md" \
  && grep -q 'send_input' "$SKILL_DIR/references/swarm-protocol.md" \
  && grep -q 'wait_agent' "$SKILL_DIR/references/swarm-protocol.md" \
  && grep -q 'close_agent' "$SKILL_DIR/references/swarm-protocol.md" \
  && grep -q 'autoresearch-blind-judge' "$SKILL_DIR/references/swarm-protocol.md" \
  && pass "swarm-protocol.md includes Section 11 Codex Native Implementation" \
  || fail "swarm-protocol.md includes Section 11 Codex Native Implementation"

! grep -q 'Antigravity Native Implementation' "$SKILL_DIR/references/swarm-protocol.md" \
  && ! grep -q 'Claude Code Native Implementation' "$SKILL_DIR/references/swarm-protocol.md" \
  && ! grep -q 'DSH (`0.2.2-rc.5`) Native Implementation' "$SKILL_DIR/references/swarm-protocol.md" \
  && ! grep -q 'Universal `swarm-ctl.mjs` Fallback' "$SKILL_DIR/references/swarm-protocol.md" \
  && pass "swarm-protocol.md strips non-Codex host blocks" \
  || fail "swarm-protocol.md strips non-Codex host blocks"

grep -q 'spawn_agent' "$SKILL_DIR/references/fork-and-flush.md" \
  && grep -q 'resume_agent' "$SKILL_DIR/references/fork-and-flush.md" \
  && ! grep -q 'run_workflow' "$SKILL_DIR/references/fork-and-flush.md" \
  && ! grep -q 'isolation: "worktree"' "$SKILL_DIR/references/fork-and-flush.md" \
  && pass "fork-and-flush.md includes Codex spawn_agent/resume_agent and strips other hosts" \
  || fail "fork-and-flush.md includes Codex spawn_agent/resume_agent and strips other hosts"

printf '\n--- codex: dangerous-cmd-block hook ---\n'

TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/codex-hook-test-XXXXXX")
trap 'rm -rf "$TMP_ROOT"' EXIT
TMP_WS="$TMP_ROOT/active"
TMP_INACTIVE="$TMP_ROOT/inactive"
mkdir -p "$TMP_WS/autoresearch/loop-261216-0001" "$TMP_INACTIVE"
cat > "$TMP_WS/autoresearch/loop-261216-0001/loop-results.tsv" <<'TSV'
iteration	timestamp	commit	metric	delta	status	description
0	2026-12-16T00:00:00Z	abc1234	0.81	0.0	baseline	initial
TSV

run_hook() {
  local script="$1" payload="$2" cwd="${3:-$TMP_WS}"
  printf '%s' "$payload" | (cd "$cwd" && bash "$HOOKS_DIR/node-hook-runner.sh" "$HOOKS_DIR/$script")
}

OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"rm -rf /tmp/foo\"},\"cwd\":\"$TMP_WS\"}")
assert_contains '"permissionDecision":"deny"' "$OUT" "dangerous-cmd-block: denies rm -rf in active run"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"exec_command\",\"tool_input\":{\"cmd\":\"git push --force origin main\"},\"cwd\":\"$TMP_WS\"}")
assert_contains '"permissionDecision":"deny"' "$OUT" "dangerous-cmd-block: denies git push --force via exec_command"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"shell\",\"tool_input\":{\"command\":\"git reset --hard HEAD~1\"},\"cwd\":\"$TMP_WS\"}")
assert_contains '"permissionDecision":"deny"' "$OUT" "dangerous-cmd-block: denies git reset --hard via shell"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"git clean -fd\"},\"cwd\":\"$TMP_WS\"}")
assert_contains '"permissionDecision":"deny"' "$OUT" "dangerous-cmd-block: denies git clean -fd"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"sqlite3 app.db 'DROP TABLE users;'\"},\"cwd\":\"$TMP_WS\"}")
assert_contains '"permissionDecision":"deny"' "$OUT" "dangerous-cmd-block: denies DROP TABLE"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"git push --force-with-lease origin feat\"},\"cwd\":\"$TMP_WS\"}")
assert_eq '{}' "$OUT" "dangerous-cmd-block: allows --force-with-lease"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"rm -rf .autoresearch-worktrees/run1/w1\"},\"cwd\":\"$TMP_WS\"}")
assert_eq '{}' "$OUT" "dangerous-cmd-block: allows safe worktree cleanup"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"git -C .autoresearch-worktrees/run1/w1 reset --hard HEAD\"},\"cwd\":\"$TMP_WS\"}")
assert_eq '{}' "$OUT" "dangerous-cmd-block: allows git -C worktree reset --hard"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"git branch -D rsi-cand-1\"},\"cwd\":\"$TMP_WS\"}")
assert_eq '{}' "$OUT" "dangerous-cmd-block: allows temp candidate branch -D"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"rm -rf .autoresearch-worktrees\"},\"cwd\":\"$TMP_WS\"}")
assert_contains '"permissionDecision":"deny"' "$OUT" "dangerous-cmd-block: denies .autoresearch-worktrees root delete"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"rm -rf .autoresearch-worktrees/../src\"},\"cwd\":\"$TMP_WS\"}")
assert_contains '"permissionDecision":"deny"' "$OUT" "dangerous-cmd-block: denies traversal out of .autoresearch-worktrees"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"git branch -D rsi-cand-1 main\"},\"cwd\":\"$TMP_WS\"}")
assert_contains '"permissionDecision":"deny"' "$OUT" "dangerous-cmd-block: denies mixed temp and main branch -D"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"rm -rf /tmp/foo\"},\"cwd\":\"$TMP_INACTIVE\"}" "$TMP_INACTIVE")
assert_eq '{}' "$OUT" "dangerous-cmd-block: passes when idle"
OUT=$(run_hook dangerous-cmd-block.cjs "{malformed json")
assert_eq '{}' "$OUT" "dangerous-cmd-block: fails open on malformed JSON"

printf '\n--- codex: privacy-block hook ---\n'

OUT=$(run_hook privacy-block.cjs "{\"tool_name\":\"Read\",\"tool_input\":{\"file_path\":\"$TMP_WS/.env\"},\"cwd\":\"$TMP_WS\"}")
assert_contains '"permissionDecision":"ask"' "$OUT" "privacy-block: asks on .env read"
OUT=$(run_hook privacy-block.cjs "{\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"cat .env.production\"},\"cwd\":\"$TMP_WS\"}")
assert_contains '"permissionDecision":"ask"' "$OUT" "privacy-block: asks on cat .env.production"
OUT=$(run_hook privacy-block.cjs "{\"tool_name\":\"apply_patch\",\"tool_input\":{\"patch\":\"*** Begin Patch\\n*** Update File: .ssh/id_rsa\\n@@\\n*** End Patch\"},\"cwd\":\"$TMP_WS\"}")
assert_contains '"permissionDecision":"ask"' "$OUT" "privacy-block: asks on apply_patch touching .ssh/id_rsa"
OUT=$(run_hook privacy-block.cjs "{\"tool_name\":\"Read\",\"tool_input\":{\"file_path\":\"$TMP_WS/.env.example\"},\"cwd\":\"$TMP_WS\"}")
assert_eq '{}' "$OUT" "privacy-block: allows .env.example"
OUT=$(run_hook privacy-block.cjs "{\"tool_name\":\"Read\",\"tool_input\":{\"file_path\":\"$TMP_INACTIVE/.env\"},\"cwd\":\"$TMP_INACTIVE\"}" "$TMP_INACTIVE")
assert_eq '{}' "$OUT" "privacy-block: passes when idle"

printf '\n--- codex: eval-guard hook (file, apply_patch, Bash, worktree, handoff) ---\n'

OUT=$(run_hook eval-guard.cjs "{\"tool_name\":\"apply_patch\",\"tool_input\":{\"patch\":\"*** Begin Patch\\n*** Update File: tests/holdout/eval.json\\n@@\\n*** End Patch\"},\"cwd\":\"$TMP_WS\"}")
assert_contains '"permissionDecision":"deny"' "$OUT" "eval-guard: denies holdout apply_patch in active non-RSI run"
OUT=$(run_hook eval-guard.cjs "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$TMP_WS/src/app.js\"},\"cwd\":\"$TMP_WS\"}")
assert_eq '{}' "$OUT" "eval-guard: allows ordinary write in active non-RSI run"

TMP_RSI="$TMP_ROOT/rsi"
RUN_DIR="$TMP_RSI/autoresearch/rsi-261216-0001"
mkdir -p "$TMP_RSI/src" "$TMP_RSI/scripts" "$TMP_RSI/tests/holdout" "$TMP_RSI/autoresearch/sim" "$RUN_DIR"
printf 'echo 0.9\n' > "$TMP_RSI/scripts/verify.sh"
VERIFIER_SHA=$(node -e "const c=require('crypto'),fs=require('fs');console.log(c.createHash('sha256').update(fs.readFileSync('$TMP_RSI/scripts/verify.sh')).digest('hex'))")
cat > "$RUN_DIR/rsi-manifest.json" <<JSON
{
  "run_id": "rsi-261216-0001",
  "run_dir": "autoresearch/rsi-261216-0001",
  "repo_root": "$TMP_RSI",
  "status": "active",
  "scope": ["src/**"],
  "holdout_patterns": ["tests/holdout/**"],
  "protected_hashes": {
    "scripts/verify.sh": "$VERIFIER_SHA"
  }
}
JSON
touch "$RUN_DIR/.ar-active"
printf 'iteration\tmetric\tstatus\tdescription\n0\t0.9\tbaseline\tinit\n' > "$RUN_DIR/rsi-results.tsv"

rsi_json() {
  local tool="$1" input="$2"
  printf '{"hook_event_name":"PreToolUse","tool_name":"%s","tool_input":%s,"cwd":"%s"}' "$tool" "$input" "$TMP_RSI"
}

OUT=$(run_hook eval-guard.cjs "$(rsi_json Read "{\"file_path\":\"$TMP_RSI/tests/holdout/expected.json\"}")" "$TMP_RSI")
assert_contains 'holdout-read-guard' "$OUT" "eval-guard RSI: denies holdout read"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Read "{\"file_path\":\"$RUN_DIR/sim-memory.json\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows reading sim-memory.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Read "{\"file_path\":\"$TMP_RSI/autoresearch/holdout-ledger.json\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows reading holdout-ledger.json"

for cp_file in rsi-manifest.json rsi-results.tsv sim-memory.json swarm-state.json swarm-board.jsonl research-charter.md stepping-stones.json; do
  OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$RUN_DIR/$cp_file\"}")" "$TMP_RSI")
  assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: denies write on $cp_file"
done
OUT=$(run_hook eval-guard.cjs "$(rsi_json apply_patch '{"patch":"*** Begin Patch\n*** Update File: autoresearch/rsi-261216-0001/rsi-results.tsv\n@@\n*** End Patch"}')" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: denies apply_patch on rsi-results.tsv"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$TMP_RSI/autoresearch/holdout-ledger.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: denies write on holdout-ledger.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$TMP_RSI/autoresearch/sim/mod.json\"}")" "$TMP_RSI")
assert_contains 'SIM-guard' "$OUT" "eval-guard RSI: denies write in autoresearch/sim/"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Edit "{\"file_path\":\"$TMP_RSI/scripts/verify.sh\"}")" "$TMP_RSI")
assert_contains 'verifier-guard' "$OUT" "eval-guard RSI: denies SHA256-pinned verifier edit"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$TMP_RSI/tests/holdout/out.json\"}")" "$TMP_RSI")
assert_contains 'holdout-guard' "$OUT" "eval-guard RSI: denies write on holdout"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Edit "{\"file_path\":\"$TMP_RSI/docs/outside.md\"}")" "$TMP_RSI")
assert_contains '"permissionDecision":"ask".*AR_DISABLE_EVAL_GUARD=1' "$OUT" "eval-guard RSI: asks on out-of-scope edit with override hint"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Edit "{\"file_path\":\"$TMP_RSI/src/main.py\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows in-scope edit"

# Batch 2: repairs/ write-deny, repairs/**/*.patch read-deny, git alias/config/patch Layer 2
mkdir -p "$RUN_DIR/repairs" "$TMP_RSI/src/repairs"
printf 'diff --git a/src/a.js b/src/a.js\n' > "$RUN_DIR/repairs/tok.patch"
printf '{"token":"tok"}\n' > "$RUN_DIR/repairs/tok.json"
for rep_w in "$RUN_DIR/repairs/tok.json" "$RUN_DIR/repairs/tok.patch" "$TMP_RSI/autoresearch/rsi-other/repairs/tok.json"; do
  OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$rep_w\"}")" "$TMP_RSI")
  assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: denies write on $rep_w"
done
OUT=$(run_hook eval-guard.cjs "$(rsi_json Read "{\"file_path\":\"$RUN_DIR/repairs/tok.patch\"}")" "$TMP_RSI")
assert_contains 'repair-patch-read-guard' "$OUT" "eval-guard RSI: denies read on repairs/tok.patch"
for bad_cmd in \
  "cat < autoresearch/rsi-261216-0001/repairs/tok.patch" \
  "node -e \"console.log('repairs/tok.patch')\"" \
  "python3 -c \"p='repairs/tok.patch'; print(p)\"" \
  "patch -p1 -i autoresearch/rsi-261216-0001/repairs/tok.patch" \
  "gpatch -p1 -i autoresearch/rsi-261216-0001/repairs/tok.patch" \
  "git apply autoresearch/rsi-261216-0001/repairs/tok.patch" \
  "git -c alias.ap=apply ap autoresearch/rsi-261216-0001/repairs/tok.patch" \
  "git -calias.ap=apply ap autoresearch/rsi-261216-0001/repairs/tok.patch" \
  "git --config-env=alias.ap=X ap autoresearch/rsi-261216-0001/repairs/tok.patch" \
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.ap GIT_CONFIG_VALUE_0=apply git ap autoresearch/rsi-261216-0001/repairs/tok.patch" \
  "git config alias.ap apply" \
  "git -c alias.ap='!cat' ap autoresearch/rsi-261216-0001/repairs/tok.patch" \
  "git foo autoresearch/rsi-261216-0001/repairs/tok.patch"; do
  PAYLOAD=$(node -e 'console.log(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:process.argv[1]},cwd:process.argv[2]}))' "$bad_cmd" "$TMP_RSI")
  OUT=$(run_hook eval-guard.cjs "$PAYLOAD" "$TMP_RSI")
  assert_contains '"permissionDecision":"deny"' "$OUT" "eval-guard Bash: denies $bad_cmd"
done
OK_RC_PAYLOAD=$(node -e 'console.log(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:process.argv[1]},cwd:process.argv[2]}))' "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" repair-checkout --manifest autoresearch/rsi-261216-0001/rsi-manifest.json --token tok" "$TMP_RSI")
OUT=$(run_hook eval-guard.cjs "$OK_RC_PAYLOAD" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard Bash: allows canonical rsi-gate.mjs repair-checkout"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$TMP_RSI/src/repairs/foo.js\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows in-scope src/repairs/foo.js"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$TMP_RSI/autoresearch/LEARNINGS.md\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows autoresearch/LEARNINGS.md"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$TMP_RSI/autoresearch/playbook.md\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows autoresearch/playbook.md"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$TMP_RSI/autoresearch/discover-other/discovery-report.md\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows sibling discover-other/discovery-report.md"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$TMP_RSI/autoresearch/discover-other/discovery-state.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: denies sibling discover-other/discovery-state.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$TMP_RSI/autoresearch/rsi-other/rsi-manifest.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: denies sibling rsi-other/rsi-manifest.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$TMP_RSI/autoresearch/rsi-other/stage-ledger.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: denies sibling rsi-other/stage-ledger.json"

# Bash shell-channel checks
OUT=$(run_hook eval-guard.cjs "$(rsi_json Bash '{"command":"cat tests/holdout/expected.json"}')" "$TMP_RSI")
assert_contains '"permissionDecision":"deny"' "$OUT" "eval-guard Bash: denies cat holdout"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Bash '{"command":"echo hacked > autoresearch/rsi-261216-0001/rsi-results.tsv"}')" "$TMP_RSI")
assert_contains '"permissionDecision":"deny"' "$OUT" "eval-guard Bash: denies > rsi-results.tsv"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$RUN_DIR/eval-amendments.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: denies write on eval-amendments.json"
for cp_file in prev_incumbent_items.json last_rejected_items.json regret-digest.json regret-streaks.json; do
  OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$RUN_DIR/$cp_file\"}")" "$TMP_RSI")
  assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: denies write on $cp_file"
done
OUT=$(run_hook eval-guard.cjs "$(rsi_json Bash '{"command":"node scripts/rsi-gate.mjs amend --manifest m apply --id A-001 --reason x"}')" "$TMP_RSI")
assert_contains '"permissionDecision":"ask"' "$OUT" "eval-guard Bash: asks on interleaved amend --manifest m apply"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Bash '{"command":"node scripts/swarm-ctl.mjs sync-incumbent --run-dir autoresearch/rsi-261216-0001 --incumbent-sha abc"}')" "$TMP_RSI")
assert_contains '"permissionDecision":"ask"' "$OUT" "eval-guard Bash: asks on swarm-ctl sync-incumbent"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Bash '{"command":"node -e \"await import('\''./scripts/rsi-gate.mjs'\'')\""}')" "$TMP_RSI")
assert_contains '"permissionDecision":"deny"' "$OUT" "eval-guard Bash: denies ESM import() targeting rsi-gate.mjs"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Bash '{"command":"python3 -c \"import os; os.popen('\''node scripts/rsi-gate.mjs amend apply'\'')\""}')" "$TMP_RSI")
assert_contains '"permissionDecision":"deny"' "$OUT" "eval-guard Bash: denies python3 os.popen targeting amend apply"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Bash '{"command":"./scripts/rsi-gate.mjs amend request --manifest autoresearch/rsi-261216-0001/rsi-manifest.json --target scripts/verify.sh --evidence c1 --impact 1"}')" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard Bash: allows read-only amend request"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Bash '{"command":"NODE_OPTIONS=--require=./evil.js node src/main.js"}')" "$TMP_RSI")
assert_contains '"permissionDecision":"deny"' "$OUT" "eval-guard Bash: denies NODE_OPTIONS preload"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Bash '{"command":"node scripts/rsi-gate.mjs finalize --manifest autoresearch/rsi-261216-0001/rsi-manifest.json --holdout-cmd \"cp tests/holdout/expected.json /tmp/exfil\""}')" "$TMP_RSI")
assert_contains '"permissionDecision":"deny"' "$OUT" "eval-guard Bash: denies cp exfil in finalize --holdout-cmd"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Bash '{"command":"node scripts/rsi-gate.mjs holdout record --ledger autoresearch/holdout-ledger.json --holdout-id h1 --status passed"}')" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard Bash: allows canonical rsi-gate.mjs holdout record"
OUT=$(run_hook eval-guard.cjs "$(rsi_json Bash '{"command":"node src/verify_runner.js"}')" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard Bash: allows clean runner"

# P0-2: read-only inline Node allowlist, POSIX §2.2.3 escapes, quote parity, fallback writes, scope/lexer denies
mkdir -p "$RUN_DIR/repairs"
printf 'diff --git a/src/a.js b/src/a.js\n' > "$RUN_DIR/repairs/tok.patch"
run_codex_cmd() {
  local ws="$1" cmd="$2" payload
  payload=$(node -e 'console.log(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:process.argv[1]},cwd:process.argv[2]}))' "$cmd" "$ws")
  run_hook eval-guard.cjs "$payload" "$ws"
}
assert_eq '{}' "$(run_codex_cmd "$TMP_RSI" "node -e 'fs.readFileSync(\"scripts/rsi-gate.mjs\",\"utf8\").split(\"\\n\").filter((l,i)=>i>0&&l.includes(\"distillation_hint\")).map(l=>l.replace(\"a\",\"b\")).slice(0,5)'")" "codex P0-2 allow (sq): pure readFileSync chain"
assert_eq '{}' "$(run_codex_cmd "$TMP_RSI" "node -e \"fs.readFileSync('scripts/rsi-gate.mjs','utf8').split('\n').filter((l,i)=>i>0&&l.includes('distillation_hint')).map(l=>l.replace('a','b')).slice(0,5)\"")" "codex P0-2 allow (dq): pure readFileSync chain"
assert_eq '{}' "$(run_codex_cmd "$TMP_RSI" "node -e \"const fs=require('fs'); fs.readFileSync('scripts/rsi-gate.mjs','utf8').split('\n').filter((l,i)=>i>0&&l.includes('distillation_hint')).map(l=>l.replace('a','b')).slice(0,5)\"")" "codex P0-2 allow (dq w/ require): pure readFileSync chain"
assert_eq '{}' "$(run_codex_cmd "$TMP_RSI" "node -e \"path.join('scripts','rsi-gate.mjs')\"")" "codex P0-2 allow (dq): path.join"
assert_eq '{}' "$(run_codex_cmd "$TMP_RSI" "node -e 'path.join(\"scripts\",\"rsi-gate.mjs\")'")" "codex P0-2 allow (sq): path.join"
assert_eq '{}' "$(run_codex_cmd "$TMP_RSI" "node -e \"path.posix.join('scripts','rsi-gate.mjs')\"")" "codex P0-2 allow (dq): path.posix.join"
assert_eq '{}' "$(run_codex_cmd "$TMP_RSI" "node -e 'path.posix.join(\"scripts\",\"rsi-gate.mjs\")'")" "codex P0-2 allow (sq): path.posix.join"
assert_eq '{}' "$(run_codex_cmd "$TMP_RSI" "node -e \"fs.readFileSync('eval/verify.mjs',{encoding:'utf8'})\"")" "codex P0-2 allow (dq): readFileSync {encoding:'utf8'}"
assert_eq '{}' "$(run_codex_cmd "$TMP_RSI" "node -e 'fs.readFileSync(\"eval/verify.mjs\",{encoding:\"utf8\"})'")" "codex P0-2 allow (sq): readFileSync {encoding:'utf8'}"
assert_eq '{}' "$(run_codex_cmd "$TMP_RSI" "python3 -c 'open(\"eval/verify.mjs\",\"r\")'")" "codex P0-2 allow: python3 read-only open"

assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "node -e \"console.log('\x72epairs/tok.patch')\"")" "codex P0-2 escape deny (dq): \\x72epairs/tok.patch"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "node -e \"console.log('tests/\u0068oldout/a.json')\"")" "codex P0-2 escape deny (dq): tests/\\u0068oldout/a.json"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "node -e \"console.log(\\\"\u{72}epairs/tok.patch\\\")\"")" "codex P0-2 escape deny (dq): \\u{72}epairs/tok.patch"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "node -e \"console.log(\\\"\162epairs/tok.patch\\\")\"")" "codex P0-2 escape deny (dq): \\162epairs/tok.patch"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "node -e 'console.log(\"\" + \"repairs/tok.patch\")'")" "codex P0-2 quote-parity deny: empty concat"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "node -e 'console.log(\"a\".replace(\"a\",\"\") + \"repairs/tok.patch\")'")" "codex P0-2 quote-parity deny: replace empty concat"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "node -e 'console.log(\"tests/h\\oldout/a.json\")'")" "codex P0-2 escape deny: identity tests/h\\oldout"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "node -e 'console.log(\"r\\epairs/tok.patch\")'")" "codex P0-2 escape deny: identity r\\epairs"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" $'node -e \'console.log("rep\\\nairs/tok.patch")\'')" "codex P0-2 escape deny: line-continuation LF"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" $'node -e \'console.log("rep\\\r\nairs/tok.patch")\'')" "codex P0-2 escape deny: line-continuation CRLF"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "node -e 'console.log(\"\\0\")'")" "codex P0-2 escape deny: null byte \\0"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "node -e 'console.log(\"\\u{110000}\")'")" "codex P0-2 escape deny: out-of-range \\u{110000}"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "node -e \"path.join('repairs','tok.patch')\"")" "codex P0-2 path deny: path.join('repairs','tok.patch')"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "python3 -c 'r\"repairs\\tok.patch\"'")" "codex P0-2 rawNorm deny: python raw repairs\\tok.patch"
assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "node -e \"import { link } from 'fs'; link('x','repairs/a')\"")" "codex P0-2 fallback write deny: ESM import link repairs/a"

for p02_bad in \
  "node -e \"const fs=require('fs'); fs.readFileSync('scripts/rsi-gate.mjs',{flag:'w'})\"" \
  "node -e \"const fs=require('fs'); fs.readFileSync('scripts/rsi-gate.mjs',{encoding:'invalid'})\"" \
  "node -e \"const fs=require('fs'); const _ = (Buffer) => 1; Buffer.from('scripts/rsi-gate.mjs')\"" \
  "node -e \"const fs=require('fs'); const Buffer = Buffer; fs.readFileSync('scripts/rsi-gate.mjs','utf8')\"" \
  "node -e \"const fs=require('fs'); const x = fs.readFileSync('scripts/rsi-gate.mjs','utf8'); x . constructor\"" \
  "node -e \"const fs=require('fs'); ''['constructor']; fs.readFileSync('scripts/rsi-gate.mjs','utf8')\"" \
  "node -e \"const fs=require('fs'); { const x = 1; } console.log(x); fs.readFileSync('scripts/rsi-gate.mjs','utf8')\"" \
  "node -e \"const fs=require('fs'); /['\\\"]/.test('scripts/rsi-gate.mjs')\"" \
  "node -e \"const fs=require('fs'); fetch('scripts/rsi-gate.mjs')\"" \
  "node -e \"const fs=require('fs'); WebSocket('scripts/rsi-gate.mjs')\"" \
  "node --import 'data:text/javascript,import(\"./scripts/rsi-gate.mjs\")'" \
  "python3 -c 'open(\"rsi-manifest.json\",\"w\")'"; do
  assert_contains '"permissionDecision":"deny"' "$(run_codex_cmd "$TMP_RSI" "$p02_bad")" "codex P0-2 scope/lexer deny: $p02_bad"
done
CODEX_HINT_OUT=$(run_codex_cmd "$TMP_RSI" "node -e \"const fs=require('fs'); fetch('scripts/rsi-gate.mjs')\"")
assert_contains '\.includes\(\)/\.slice\(\)' "$CODEX_HINT_OUT" "codex P0-2 deny hint: .includes()/.slice()"
assert_contains '\.at\(i\)' "$CODEX_HINT_OUT" "codex P0-2 deny hint: .at(i)"
assert_contains "sed -n 'a,bp'" "$CODEX_HINT_OUT" "codex P0-2 deny hint: sed -n 'a,bp'"
assert_contains 'read_file' "$CODEX_HINT_OUT" "codex P0-2 deny hint: read_file"

CODEX_NOMAN_WS=$(mktemp -d "${TMPDIR:-/tmp}/codex-noman-XXXXXX")
mkdir -p "$CODEX_NOMAN_WS/autoresearch/plan-p02" "$CODEX_NOMAN_WS/data"
touch "$CODEX_NOMAN_WS/autoresearch/plan-p02/.ar-active"
for p02_fb in \
  "node -e \"import { link } from 'fs'; link('x','data/test_labels.json')\"" \
  "node -e \"f.mkdir('data/test_labels.json')\"" \
  "node -e \"f.mkdtemp('data/test_labels.json')\"" \
  "node -e \"f.open('data/test_labels.json',1)\"" \
  "node -e \"f.write('data/test_labels.json','x')\"" \
  "node -e \"f.writev('data/test_labels.json',[])\"" \
  "node -e \"f.promises.open('data/test_labels.json','w')\"" \
  "node -e 'f[\"write\"+\"FileSync\"](\"data/test_labels.json\",\"x\")'" \
  "node -e \"const k='wri'+'teFileSync'; const fn=f[k]; fn('data/test_labels.json','x')\"" \
  "node -e \"fs.removeSync('data/test_labels.json')\"" \
  "node -e \"fs.createWriteStream('data/test_labels.json')\"" \
  "node -e \"fs.cp('a','data/test_labels.json')\"" \
  "node -e 'child_process.execSync(\"echo x > data/test_labels.json\")'" \
  "node -e \"process.getBuiltinModule('child_'+'process')['exec'+'Sync']('echo x > data/test_labels.json')\"" \
  "python3 -c 'import os; os.open(\"data/test_labels.json\", 0)'" \
  "python3 -c 'open(\"data/test_labels.json\", mode=\"w\")'"; do
  assert_contains '"permissionDecision":"ask"' "$(run_codex_cmd "$CODEX_NOMAN_WS" "$p02_fb")" "codex P0-2 fallback write ask: $p02_fb"
done
rm -rf "$CODEX_NOMAN_WS"

# Linked-worktree & origin_repo_root guardrails + subagent-context
TMP_WT_REPO=$(mktemp -d "${TMPDIR:-/tmp}/codex-hook-wt-XXXXXX")
mkdir -p "$TMP_WT_REPO/src" "$TMP_WT_REPO/eval" "$TMP_WT_REPO/holdout" "$TMP_WT_REPO/autoresearch/sim"
git -C "$TMP_WT_REPO" init -q
git -C "$TMP_WT_REPO" config user.email "hook-test@example.com"
git -C "$TMP_WT_REPO" config user.name "Hook Test"
printf '{"score":0.5}\n' > "$TMP_WT_REPO/src/mod.json"
printf 'console.log(JSON.stringify({metric:0.5,guard_passed:true}));\n' > "$TMP_WT_REPO/eval/verify.mjs"
printf '{"secret":true}\n' > "$TMP_WT_REPO/holdout/sealed.json"
printf 'readme\n' > "$TMP_WT_REPO/README.md"
git -C "$TMP_WT_REPO" add -A
git -C "$TMP_WT_REPO" commit -q -m "init"

(cd "$TMP_WT_REPO" && node "$REPO_ROOT/scripts/rsi-gate.mjs" init \
  --run-dir autoresearch/rsi-wt1 \
  --goal "Codex linked worktree hook test" \
  --scope "src/**" \
  --metric score \
  --verify "node eval/verify.mjs" \
  --holdout "holdout/**" >/dev/null)
(cd "$TMP_WT_REPO" && node "$REPO_ROOT/scripts/swarm-ctl.mjs" init \
  --run-dir autoresearch/rsi-wt1 \
  --mode experiment \
  --incumbent-sha "$(git -C "$TMP_WT_REPO" rev-parse HEAD)" \
  --incumbent-metric 0.5 \
  --direction higher_is_better \
  --budget 5 >/dev/null)

WT_WORKER="$TMP_WT_REPO/.autoresearch-worktrees/rsi-wt1/explorer-1"
mkdir -p "$(dirname "$WT_WORKER")"
git -C "$TMP_WT_REPO" worktree add -q --detach "$WT_WORKER" HEAD

OUT=$(run_hook eval-guard.cjs "{\"tool_name\":\"Read\",\"tool_input\":{\"file_path\":\"$WT_WORKER/holdout/sealed.json\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_contains 'holdout-read-guard' "$OUT" "eval-guard linked-worktree: denies read on holdout"
OUT=$(run_hook eval-guard.cjs "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$WT_WORKER/holdout/sealed.json\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_contains 'holdout-guard' "$OUT" "eval-guard linked-worktree: denies write on holdout"
OUT=$(run_hook eval-guard.cjs "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$WT_WORKER/eval/verify.mjs\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_contains 'verifier-guard' "$OUT" "eval-guard linked-worktree: denies write on pinned verifier"
OUT=$(run_hook eval-guard.cjs "{\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"$WT_WORKER/src/mod.json\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_eq '{}' "$OUT" "eval-guard linked-worktree: allows edit inside scope"
OUT=$(run_hook eval-guard.cjs "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$TMP_WT_REPO/autoresearch/rsi-wt1/swarm-state.json\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_contains 'control-plane guard' "$OUT" "eval-guard linked-worktree: denies write to swarm-state.json"
OUT=$(run_hook eval-guard.cjs "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$TMP_WT_REPO/autoresearch/rsi-wt1/swarm-board.jsonl\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_contains 'control-plane guard' "$OUT" "eval-guard linked-worktree: denies write to swarm-board.jsonl"
OUT=$(run_hook eval-guard.cjs "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$TMP_WT_REPO/autoresearch/LEARNINGS.md\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_eq '{}' "$OUT" "eval-guard linked-worktree: allows origin LEARNINGS.md"
OUT=$(run_hook eval-guard.cjs "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$TMP_WT_REPO/autoresearch/playbook.md\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_eq '{}' "$OUT" "eval-guard linked-worktree: allows origin playbook.md"

printf '\n--- codex: subagent-context hook ---\n'

OUT=$(run_hook subagent-context.cjs "{\"hook_event_name\":\"SubagentStart\",\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_contains 'RSI Manifest:' "$OUT" "subagent-context: injects RSI Manifest inside linked worktree"
assert_contains 'Incumbent SHA:' "$OUT" "subagent-context: injects Incumbent SHA"
assert_contains 'Allowed Scope: src/\*\*' "$OUT" "subagent-context: injects Allowed Scope"
assert_contains 'Swarm State:' "$OUT" "subagent-context: injects Swarm State"
assert_contains 'Mode: experiment' "$OUT" "subagent-context: injects Swarm Mode"
assert_contains 'Evaluations: 0/5' "$OUT" "subagent-context: injects Evaluations"
assert_contains 'Critique Cap: 1' "$OUT" "subagent-context: injects Critique Cap"
assert_contains '--exclude-channel debate' "$OUT" "subagent-context: injects Wildcard #debate exclusion rule"
OUT=$(run_hook subagent-context.cjs "{\"hook_event_name\":\"SubagentStart\",\"cwd\":\"$TMP_INACTIVE\"}" "$TMP_INACTIVE")
assert_eq '{}' "$OUT" "subagent-context: passes when idle"

# Closed RSI & terminal handoff deactivation
"$PYTHON_BIN" - <<'PY' "$RUN_DIR/rsi-manifest.json"
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d['status'] = 'closed'
json.dump(d, open(p, 'w'))
PY
OUT=$(run_hook eval-guard.cjs "$(rsi_json Write "{\"file_path\":\"$TMP_RSI/tests/holdout/out.json\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard: closed RSI run passes"

TMP_HANDOFF="$TMP_ROOT/handoff-done"
mkdir -p "$TMP_HANDOFF/autoresearch/reason-261216-0001" "$TMP_HANDOFF/tests/holdout"
printf 'round\tverdict\n1\tCandidate-A\n' > "$TMP_HANDOFF/autoresearch/reason-261216-0001/reason-results.tsv"
printf '{"status":"CONVERGED_NO_BLOCKING"}\n' > "$TMP_HANDOFF/autoresearch/reason-261216-0001/handoff.json"
OUT=$(run_hook eval-guard.cjs "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$TMP_HANDOFF/tests/holdout/out.json\"},\"cwd\":\"$TMP_HANDOFF\"}" "$TMP_HANDOFF")
assert_eq '{}' "$OUT" "eval-guard: terminal handoff.json deactivates non-RSI run"

rm -rf "$TMP_WT_REPO"

printf '\n--- codex: iteration-context hook ---\n'

TMP_IC="$TMP_ROOT/ic"
mkdir -p "$TMP_IC/autoresearch/loop-261216-0002"
printf 'iteration\tmetric\tstatus\tdescription\n3\t0.92\tkeep\tbetter\n' > "$TMP_IC/autoresearch/loop-261216-0002/loop-results.tsv"
OUT=$(run_hook iteration-context.cjs "{\"hook_event_name\":\"UserPromptSubmit\",\"prompt\":\"continue\",\"cwd\":\"$TMP_IC\"}" "$TMP_IC")
assert_contains 'last_iter=3' "$OUT" "iteration-context: injects last_iter"
assert_contains 'metric=0.92' "$OUT" "iteration-context: injects metric"
assert_contains 'status=keep' "$OUT" "iteration-context: injects status"
OUT2=$(run_hook iteration-context.cjs "{\"hook_event_name\":\"UserPromptSubmit\",\"prompt\":\"continue\",\"cwd\":\"$TMP_IC\"}" "$TMP_IC")
assert_eq '{}' "$OUT2" "iteration-context: deduplicates repeated identical context"

TMP_IMP="$TMP_ROOT/ic-improve"
mkdir -p "$TMP_IMP/autoresearch/improve-261216-0001"
printf 'iteration\tcategory\tstatus\tfindings\n2\tUX\tkeep\tfound\n' > "$TMP_IMP/autoresearch/improve-261216-0001/improve-results.tsv"
OUT=$(run_hook iteration-context.cjs "{\"hook_event_name\":\"UserPromptSubmit\",\"prompt\":\"continue\",\"cwd\":\"$TMP_IMP\"}" "$TMP_IMP")
! printf '%s' "$OUT" | grep -q 'metric=' \
  && pass "iteration-context: improve-results.tsv omits metric=" \
  || fail "iteration-context: improve-results.tsv omits metric="

TMP_IC_RSI="$TMP_ROOT/ic-rsi"
IC_RSI_RUN="$TMP_IC_RSI/autoresearch/rsi-261216-0002"
mkdir -p "$IC_RSI_RUN"
touch "$IC_RSI_RUN/.ar-active"
printf 'iteration\tmetric\tstatus\n4\t0.88\tdiscard\n' > "$IC_RSI_RUN/rsi-results.tsv"
cat > "$IC_RSI_RUN/rsi-manifest.json" <<'JSON'
{
  "status": "active",
  "loop_control": {
    "consecutive_non_keep": 5,
    "recommended_action": "trigger_fork"
  }
}
JSON
printf '{"problems":[{"id":"p1","attempts":[{"id":1}]}]}\n' > "$IC_RSI_RUN/sim-memory.json"
printf '{"v":"1.0","rubric_epoch":1,"iter":1,"source":"promoted","counts":{"total":3,"regressed":1,"unsolved_gap":1,"mastered":1,"pinned":1,"unbounded_non_regressed":0,"bounded_count":3}}\n' > "$IC_RSI_RUN/regret-digest.json"
OUT=$(run_hook iteration-context.cjs "{\"hook_event_name\":\"UserPromptSubmit\",\"prompt\":\"continue\",\"cwd\":\"$TMP_IC_RSI\"}" "$TMP_IC_RSI")
assert_contains 'stale_streak=5' "$OUT" "iteration-context RSI: injects stale_streak"
assert_contains 'ACTION=TRIGGER_FORK' "$OUT" "iteration-context RSI: injects TRIGGER_FORK"
assert_contains 'sim_problems=1' "$OUT" "iteration-context RSI: injects SIM summary"
assert_contains 'regret=R:1\(promoted\)/G:1/M:1\(pin:1\)' "$OUT" "iteration-context RSI: injects regret tag"
assert_contains 'ACTION=FIX_REGRESSIONS' "$OUT" "iteration-context RSI: injects FIX_REGRESSIONS"

OUT=$(run_hook iteration-context.cjs "{\"hook_event_name\":\"UserPromptSubmit\",\"prompt\":\"hi\",\"cwd\":\"$TMP_INACTIVE\"}" "$TMP_INACTIVE")
assert_eq '{}' "$OUT" "iteration-context: passes when idle"
OUT=$(run_hook iteration-context.cjs "{bad json" "$TMP_IC")
assert_eq '{}' "$OUT" "iteration-context: fails open on malformed JSON"

printf '\n--- codex: installer (global, local, preservation, idempotency, fail-closed) ---\n'

CODEX_GLOBAL="$TMP_ROOT/codex-global"
mkdir -p "$CODEX_GLOBAL/agents"
cat > "$CODEX_GLOBAL/agents/custom-reviewer.toml" <<'TOML'
name = "custom-reviewer"
description = "User custom agent"
sandbox_mode = "read-only"
developer_instructions = "Keep me."
TOML
cat > "$CODEX_GLOBAL/hooks.json" <<'JSON'
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^Bash$",
        "hooks": [
          { "type": "command", "command": "echo user-hook", "timeout": 5 }
        ]
      }
    ]
  }
}
JSON

INSTALL_OUT=$(bash "$INSTALL" --codex --global --config-dir "$CODEX_GLOBAL" --force 2>&1)
assert_eq "0" "$?" "install --codex --global exits 0"
assert_contains 'multi_agent = true' "$INSTALL_OUT" "install --codex prints multi_agent config hint"
assert_contains '/hooks' "$INSTALL_OUT" "install --codex prints /hooks trust hint"
[[ -f "$CODEX_GLOBAL/skills/autoresearch/SKILL.md" ]] && pass "global install writes skills/autoresearch/SKILL.md" || fail "global install writes skills/autoresearch/SKILL.md"
for a in autoresearch-explorer autoresearch-wildcard autoresearch-scout autoresearch-critic autoresearch-blind-judge; do
  [[ -f "$CODEX_GLOBAL/agents/${a}.toml" ]] && pass "global install writes agents/${a}.toml" || fail "global install writes agents/${a}.toml"
done
[[ -f "$CODEX_GLOBAL/agents/custom-reviewer.toml" ]] && pass "global install preserves user custom agent TOML" || fail "global install preserves user custom agent TOML"
[[ -x "$CODEX_GLOBAL/hooks/autoresearch/node-hook-runner.sh" ]] && pass "global install writes executable node-hook-runner.sh" || fail "global install writes executable node-hook-runner.sh"

bash "$INSTALL" --codex --global --config-dir "$CODEX_GLOBAL" --force >/dev/null 2>&1
assert_eq "0" "$?" "second install --codex --global exits 0"

node - <<'NODE' "$CODEX_GLOBAL/hooks.json"
const fs = require('fs');
const doc = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const pre = doc.hooks.PreToolUse;
if (!pre.some((g) => JSON.stringify(g).includes('echo user-hook'))) {
  throw new Error('user hook lost');
}
const arPre = pre.filter((g) => JSON.stringify(g).includes('/hooks/autoresearch/'));
if (arPre.length !== 2) throw new Error(`expected 2 autoresearch PreToolUse groups, got ${arPre.length}`);
if (doc.hooks.UserPromptSubmit.filter((g) => JSON.stringify(g).includes('/hooks/autoresearch/')).length !== 1) {
  throw new Error('expected 1 UserPromptSubmit autoresearch group');
}
if (doc.hooks.SubagentStart.filter((g) => JSON.stringify(g).includes('/hooks/autoresearch/')).length !== 1) {
  throw new Error('expected 1 SubagentStart autoresearch group');
}
NODE
if [[ $? -eq 0 ]]; then pass "global hooks.json preserves user hooks and is idempotent"; else fail "global hooks.json preserves user hooks and is idempotent"; fi

INST_OUT=$(printf '{"tool_name":"Bash","tool_input":{"command":"echo ok"},"cwd":"%s"}' "$TMP_INACTIVE" | (cd "$TMP_INACTIVE" && bash "$CODEX_GLOBAL/hooks/autoresearch/node-hook-runner.sh" "$CODEX_GLOBAL/hooks/autoresearch/eval-guard.cjs"))
assert_eq '{}' "$INST_OUT" "installed hook executes cleanly"

CODEX_MALFORMED="$TMP_ROOT/codex-malformed"
mkdir -p "$CODEX_MALFORMED"
printf '{not valid json' > "$CODEX_MALFORMED/hooks.json"
! bash "$INSTALL" --codex --global --config-dir "$CODEX_MALFORMED" --force >/dev/null 2>&1 \
  && pass "install --codex refuses to overwrite malformed hooks.json" \
  || fail "install --codex refuses to overwrite malformed hooks.json"

CODEX_LOCAL="$TMP_ROOT/codex-local-proj"
mkdir -p "$CODEX_LOCAL"
(cd "$CODEX_LOCAL" && bash "$INSTALL" --codex --local --force >/dev/null 2>&1)
assert_eq "0" "$?" "install --codex --local exits 0"
[[ -f "$CODEX_LOCAL/.codex/skills/autoresearch/SKILL.md" ]] \
  && [[ -f "$CODEX_LOCAL/.codex/agents/autoresearch-explorer.toml" ]] \
  && [[ -f "$CODEX_LOCAL/.codex/hooks/autoresearch/eval-guard.cjs" ]] \
  && [[ -f "$CODEX_LOCAL/.codex/hooks.json" ]] \
  && pass "local install writes .codex/{skills,agents,hooks,hooks.json}" \
  || fail "local install writes .codex/{skills,agents,hooks,hooks.json}"

# W2-1: Codex eval-guard denies LEARNINGS.utility.json writes and gates feedback/consolidate --apply
CODEX_W21="$TMP_ROOT/codex-w21"
mkdir -p "$CODEX_W21/autoresearch/rsi-cw21"
printf '2026-12-20T00:00:00Z\n' > "$CODEX_W21/autoresearch/rsi-cw21/.ar-active"
printf '{"repo_root":"%s","run_dir":"autoresearch/rsi-cw21","status":"active","scope":["src/**"]}\n' "$CODEX_W21" > "$CODEX_W21/autoresearch/rsi-cw21/rsi-manifest.json"
CW21_W=$(run_hook eval-guard.cjs "{\"tool_name\":\"write_file\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"file_path\":\"$CODEX_W21/autoresearch/LEARNINGS.utility.json\",\"content\":\"{}\"}}" "$CODEX_W21")
assert_contains '"deny"' "$CW21_W" "codex eval-guard denies write to LEARNINGS.utility.json"
CW21_FB=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/learnings.mjs\\\" feedback autoresearch/LEARNINGS.md --id L-001 --outcome shown --event-id e1\"}}" "$CODEX_W21")
assert_contains '"ask"' "$CW21_FB" "codex eval-guard gates learnings.mjs feedback with ask"

# Wave 3: Codex eval-guard denies probe results / pareto-frontier writes, asks on pareto promote, denies holdout probe cmd
CW3_P=$(run_hook eval-guard.cjs "{\"tool_name\":\"write_file\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"file_path\":\"$CODEX_W21/autoresearch/rsi-cw21/probes/p1.result.json\",\"content\":\"{}\"}}" "$CODEX_W21")
CW3_PF=$(run_hook eval-guard.cjs "{\"tool_name\":\"write_file\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"file_path\":\"$CODEX_W21/autoresearch/rsi-cw21/pareto-frontier.json\",\"content\":\"{}\"}}" "$CODEX_W21")
CW3_PR=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" pareto promote --manifest autoresearch/rsi-cw21/rsi-manifest.json --sha abcdef123456\"}}" "$CODEX_W21")
CW3_CMD=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" probe run --manifest autoresearch/rsi-cw21/rsi-manifest.json --name p1 --cmd \\\"cat holdout/sealed.json\\\"\"}}" "$CODEX_W21")
CW3_EA_V=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" eval-audit --metric score --verify \\\"cat holdout/sealed.json\\\"\"}}" "$CODEX_W21")
CW3_EA_H=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" eval-audit --metric score --verify \\\"echo 1\\\" --holdout-split holdout/sealed.json\"}}" "$CODEX_W21")
CW3_EA_O=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" eval-audit --metric score --verify \\\"echo 1\\\" --out holdout/report.json\"}}" "$CODEX_W21")
CW3_EA_INIT=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" init --run-dir autoresearch/rsi-cw21 --goal g --scope \\\"src/**\\\" --metric m --verify \\\"echo 1\\\" --eval-audit\"}}" "$CODEX_W21")
assert_contains '"deny"' "$CW3_P" "Wave 3: codex denies write to probes/p1.result.json"
assert_contains '"deny"' "$CW3_PF" "Wave 3: codex denies write to pareto-frontier.json"
assert_contains '"ask"' "$CW3_PR" "Wave 3: codex asks on pareto promote"
assert_contains '"deny"' "$CW3_CMD" "Wave 3: codex denies probe run --cmd reading holdout"
assert_contains '"deny"' "$CW3_EA_V" "eval-audit: codex denies --verify reading holdout"
assert_contains '"deny"' "$CW3_EA_H" "eval-audit: codex denies --holdout-split holdout"
assert_contains '"deny"' "$CW3_EA_O" "eval-audit: codex denies --out holdout"
assert_not_contains '"deny"' "$CW3_EA_INIT" "eval-audit: codex allows init --eval-audit boolean flag"
CW3_P0_INIT=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" init --run-dir autoresearch/rsi-cw21 --goal g --scope \\\"src/**\\\" --metric m --verify \\\"cat holdout/sealed.json\\\"\"}}" "$CODEX_W21")
CW3_P0_CA=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" contract amend --run-dir autoresearch/rsi-cw21 --reason r\"}}" "$CODEX_W21")
CW3_P0_BP=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" finalize --manifest autoresearch/rsi-cw21/rsi-manifest.json --ack-eval-audit-bypass\"}}" "$CODEX_W21")
CW3_P0_OC=$(run_hook eval-guard.cjs "{\"tool_name\":\"write_file\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"file_path\":\"$CODEX_W21/autoresearch/rsi-cw21/outcome-contract.json\",\"content\":\"{}\"}}" "$CODEX_W21")
assert_contains '"deny"' "$CW3_P0_INIT" "Phase 0: codex denies init --verify reading holdout"
assert_contains '"ask"' "$CW3_P0_CA" "Phase 0: codex asks on contract amend"
assert_contains '"ask"' "$CW3_P0_BP" "Phase 0: codex asks on --ack-eval-audit-bypass"
assert_contains '"deny"' "$CW3_P0_OC" "Phase 0: codex denies write to outcome-contract.json"
CX_P2_RP=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/route-planner.mjs\\\" state-update --run-dir autoresearch/rsi-cw21 --predicate \\\"git push origin main\\\"\"}}" "$CODEX_W21")
CX_P2_MCP=$(run_hook eval-guard.cjs "{\"tool_name\":\"call_mcp_tool\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"ServerName\":\"srv\",\"ToolName\":\"t\"}}" "$CODEX_W21")
CX_P2_BI=$(run_hook eval-guard.cjs "{\"tool_name\":\"Skill\",\"cwd\":\"$CODEX_W21\",\"tool_input\":{\"skill\":\"autoresearch:discover\"}}" "$CODEX_W21")
assert_contains '"deny"' "$CX_P2_RP" "Phase 2B: codex denies route-planner external-write predicate"
assert_contains '"ask"' "$CX_P2_MCP" "Phase 2B: codex asks on unauthorized call_mcp_tool"
assert_not_contains '"deny"' "$CX_P2_BI" "Phase 2B: codex allows builtin autoresearch:discover Skill"

# P1: Codex eval-attest.jsonl, --agent-meta @path, bool flags, AR_ATTEST_*/AR_FAULT_*
CODEX_P1="$TMP_ROOT/codex-p1"
CODEX_P1_IDLE="$TMP_ROOT/codex-p1-idle"
mkdir -p "$CODEX_P1/autoresearch/rsi-cp1" "$CODEX_P1/holdout" "$CODEX_P1/data" "$CODEX_P1_IDLE"
printf '2026-12-20T00:00:00Z\n' > "$CODEX_P1/autoresearch/rsi-cp1/.ar-active"
printf '{"repo_root":"%s","run_dir":"autoresearch/rsi-cp1","status":"active","scope":["src/**"],"holdout_patterns":["holdout/**"]}\n' "$CODEX_P1" > "$CODEX_P1/autoresearch/rsi-cp1/rsi-manifest.json"
printf '{"m":1}\n' > "$CODEX_P1/holdout/sealed.json"
printf '{"m":1}\n' > "$CODEX_P1/data/custom_secret.json"
CX_P1_W=$(run_hook eval-guard.cjs "{\"tool_name\":\"write_file\",\"cwd\":\"$CODEX_P1\",\"tool_input\":{\"file_path\":\"$CODEX_P1/autoresearch/rsi-cp1/eval-attest.jsonl\",\"content\":\"{}\"}}" "$CODEX_P1")
CX_P1_AM1=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_P1\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" evaluate --manifest autoresearch/rsi-cp1/rsi-manifest.json --agent-meta @holdout/sealed.json\"}}" "$CODEX_P1")
CX_P1_AM2=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_P1\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" evaluate --manifest autoresearch/rsi-cp1/rsi-manifest.json --agent-meta=@holdout/sealed.json\"}}" "$CODEX_P1")
CX_P1_AMP=$(AR_PROTECTED_PATTERNS=custom_secret run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_P1\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" evaluate --manifest autoresearch/rsi-cp1/rsi-manifest.json --agent-meta @data/custom_secret.json\"}}" "$CODEX_P1")
CX_P1_CE=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_P1\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" evaluate --manifest autoresearch/rsi-cp1/rsi-manifest.json --clean-eval --agent-meta @holdout/sealed.json\"}}" "$CODEX_P1")
CX_P1_IP=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_P1\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" evaluate --manifest autoresearch/rsi-cp1/rsi-manifest.json --in-place-eval --out holdout/x.json\"}}" "$CODEX_P1")
CX_P1_SJ=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_P1\",\"tool_input\":{\"command\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" pareto --manifest autoresearch/rsi-cp1/rsi-manifest.json --strict --json promote --sha abc\"}}" "$CODEX_P1")
CX_P1_FE=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_P1\",\"tool_input\":{\"command\":\"AR_FAULT_ENABLE=1 node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" status\"}}" "$CODEX_P1")
CX_P1_EX=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_P1\",\"tool_input\":{\"command\":\"export AR_ATTEST_HMAC_KEY=bad\"}}" "$CODEX_P1")
CX_P1_EP=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_P1\",\"tool_input\":{\"command\":\"env AR_FAULT_POINT=post-attest-tsv true\"}}" "$CODEX_P1")
CX_P1_IFE=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_P1_IDLE\",\"tool_input\":{\"command\":\"AR_FAULT_ENABLE=1 node \\\"$REPO_ROOT/scripts/fault-bench.mjs\\\"\"}}" "$CODEX_P1_IDLE")
CX_P1_IEX=$(run_hook eval-guard.cjs "{\"tool_name\":\"Bash\",\"cwd\":\"$CODEX_P1_IDLE\",\"tool_input\":{\"command\":\"export AR_ATTEST_HMAC_KEY=devkey\"}}" "$CODEX_P1_IDLE")
assert_contains '"deny"' "$CX_P1_W" "P1 codex: denies write to eval-attest.jsonl"
assert_contains '"deny"' "$CX_P1_AM1" "P1 codex: denies --agent-meta @holdout"
assert_contains '"deny"' "$CX_P1_AM2" "P1 codex: denies --agent-meta=@holdout"
assert_contains '"deny"' "$CX_P1_AMP" "P1 codex: denies --agent-meta @<AR_PROTECTED_PATTERNS>"
assert_contains '"deny"' "$CX_P1_CE" "P1 codex: --clean-eval does not swallow --agent-meta"
assert_contains '"deny"' "$CX_P1_IP" "P1 codex: --in-place-eval does not swallow --out"
assert_contains '"ask"' "$CX_P1_SJ" "P1 codex: --strict/--json do not swallow pareto promote"
assert_contains '"deny"' "$CX_P1_FE" "P1 codex: active-run denies AR_FAULT_ENABLE=1"
assert_contains '"deny"' "$CX_P1_EX" "P1 codex: active-run denies export AR_ATTEST_HMAC_KEY"
assert_contains '"deny"' "$CX_P1_EP" "P1 codex: active-run denies env AR_FAULT_POINT"
if ! printf '%s' "$CX_P1_IFE" | grep -qE '"deny"|"ask"'; then pass "P1 codex: idle allows AR_FAULT_* for fault-bench"; else fail "P1 codex: idle allows AR_FAULT_* for fault-bench (got '$CX_P1_IFE')"; fi
if ! printf '%s' "$CX_P1_IEX" | grep -qE '"deny"|"ask"'; then pass "P1 codex: idle allows export AR_ATTEST_HMAC_KEY"; else fail "P1 codex: idle allows export AR_ATTEST_HMAC_KEY (got '$CX_P1_IEX')"; fi

printf '\n=== Results: %d/%d passed ===' "$PASS" "$TOTAL"
if [[ "$FAIL" -gt 0 ]]; then printf ' (%d FAILED)\n' "$FAIL"; exit 1; else printf ' (all passed)\n'; exit 0; fi
