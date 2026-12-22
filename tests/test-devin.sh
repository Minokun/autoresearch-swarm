#!/usr/bin/env bash
# Verification suite for devin-plugin/ (manifest, generated skill surface, hooks, and installer).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PLUGIN_DIR="$REPO_ROOT/devin-plugin"
SKILL_DIR="$PLUGIN_DIR/skills/autoresearch"
HOOKS_DIR="$PLUGIN_DIR/hooks"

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
assert_contains() { printf '%s' "$2" | grep -qE "$1" && pass "$3" || fail "$3 (missing '$1'; got '$2')"; }

printf '\n--- devin-plugin: manifest & hooks schema ---\n'

node - <<'NODE' "$PLUGIN_DIR/.devin-plugin/plugin.json" "$PLUGIN_DIR/hooks.json"
const fs = require('fs');
const [pluginFile, hooksFile] = process.argv.slice(2);
const plugin = JSON.parse(fs.readFileSync(pluginFile, 'utf8'));
if (plugin.name !== 'autoresearch') throw new Error('bad plugin name');
if (plugin.version !== '2.3.11-devin.1') throw new Error('bad plugin version');
if (!Array.isArray(plugin.platforms) || !plugin.platforms.includes('local') || !plugin.platforms.includes('cloud')) throw new Error('bad platforms');
const hooks = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
if (hooks.hooks) throw new Error('hooks.json must not use a wrapper');
if (!Array.isArray(hooks.PreToolUse) || !Array.isArray(hooks.UserPromptSubmit)) throw new Error('missing hook arrays');
const pre = hooks.PreToolUse;
const execGroup = pre.find((g) => g.matcher === '^exec$');
if (!execGroup) throw new Error('missing exec matcher');
if (!JSON.stringify(execGroup).includes('./hooks/eval-guard.cjs')) throw new Error('exec matcher missing eval-guard.cjs');
if (!pre.some((g) => g.matcher === '^(read|write|edit|apply_patch|notebook_read|notebook_edit|grep|glob|find_file_by_name)$')) throw new Error('missing file tool matcher');
const commands = JSON.stringify(hooks);
for (const name of ['dangerous-cmd-block.cjs', 'privacy-block.cjs', 'eval-guard.cjs', 'iteration-context.cjs']) {
  if (!commands.includes(`./hooks/${name}`)) throw new Error(`missing ${name}`);
}
if (!commands.includes('./hooks/node-hook-runner.sh')) throw new Error('missing node-hook-runner');
NODE
if [[ $? -eq 0 ]]; then pass "plugin.json and hooks.json are valid with expected Devin structure"; else fail "plugin.json and hooks.json are valid with expected Devin structure"; fi

printf '\n--- devin-plugin: generated skill structure ---\n'

for f in autoresearch.md plan.md rsi.md debug.md fix.md security.md ship.md scenario.md predict.md learn.md reason.md probe.md evals.md improve.md regression.md; do
  [[ -f "$SKILL_DIR/$f" ]] && pass "command file exists: $f" || fail "missing command file: $f"
done
[[ -f "$SKILL_DIR/SKILL.md" ]] && pass "skill file exists: SKILL.md" || fail "missing skill file: SKILL.md"
for f in algorithm-experiment-protocol.md behavior-preserving-optimization.md fork-and-flush.md knowledge-loop.md orchestrator-routing.md predict-personas.md product-optimization-zh.md reason-judge-protocol.md rsi-critic-protocol.md security-checklist.md; do
  [[ -f "$SKILL_DIR/references/$f" ]] && pass "reference exists: $f" || fail "missing reference: $f"
done
for f in orchestrate.sh score-regression.sh eval-tsv.mjs blind-judge.mjs fork-select.mjs learnings.mjs rsi-gate.mjs swarm-ctl.mjs assert-eval.mjs; do
  [[ -x "$SKILL_DIR/scripts/$f" ]] && pass "executable helper exists: $f" || fail "missing executable helper: $f"
done

printf '\n--- devin-plugin: platform adaptations ---\n'

grep -q "ask_user_question" "$SKILL_DIR/SKILL.md" \
  && pass "SKILL.md uses ask_user_question" \
  || fail "SKILL.md uses ask_user_question"
grep -q "web_search" "$SKILL_DIR/improve.md" \
  && pass "improve.md uses web_search" \
  || fail "improve.md uses web_search"
! grep -R "AskUserQuestion" "$SKILL_DIR" >/dev/null \
  && pass "no AskUserQuestion leftovers" \
  || fail "no AskUserQuestion leftovers"
! grep -R "WebSearch" "$SKILL_DIR" >/dev/null \
  && pass "no WebSearch leftovers" \
  || fail "no WebSearch leftovers"
! grep -R "WebFetch" "$SKILL_DIR" >/dev/null \
  && pass "no WebFetch leftovers" \
  || fail "no WebFetch leftovers"
grep -q '/autoresearch rsi' "$SKILL_DIR/SKILL.md" \
  && grep -q '/autoresearch plan' "$SKILL_DIR/SKILL.md" \
  && pass "skill uses Devin space-separated subcommands" \
  || fail "skill uses Devin space-separated subcommands"
! grep -R '/autoresearch:' "$SKILL_DIR" >/dev/null \
  && pass "no slash-colon command leftovers" \
  || fail "no slash-colon command leftovers"
ORCH_OUT=$(bash "$SKILL_DIR/scripts/orchestrate.sh" classify "优化模型准确率")
assert_eq "optimize-metric" "$ORCH_OUT" "bundled orchestrate.sh classifies Chinese algorithm goal"

printf '\n--- devin-plugin: dangerous-cmd-block hook ---\n'

TMP_ROOT=$(mktemp -d /tmp/devin-hook-test-XXXXXX)
trap 'rm -rf "$TMP_ROOT"' EXIT
TMP_WS="$TMP_ROOT/active"
TMP_INACTIVE="$TMP_ROOT/inactive"
mkdir -p "$TMP_WS/autoresearch/loop-261204-0001" "$TMP_INACTIVE"
cat > "$TMP_WS/autoresearch/loop-261204-0001/loop-results.tsv" <<'TSV'
iteration	timestamp	commit	metric	delta	status	description
0	2026-12-04T00:00:00Z	abc1234	0.81	0.0	baseline	initial
TSV

run_hook() {
  local hook="$1"
  local json="$2"
  local cwd="$3"
  printf '%s' "$json" | DEVIN_PROJECT_DIR="$cwd" bash "$HOOKS_DIR/node-hook-runner.sh" "$HOOKS_DIR/$hook"
}

pre_json() {
  local tool="$1" input="$2"
  printf '{"hook_event_name":"PreToolUse","tool_name":"%s","tool_input":%s,"cwd":"%s"}' "$tool" "$input" "$TMP_WS"
}

OUT=$(run_hook dangerous-cmd-block.cjs "$(pre_json exec '{"command":"rm -rf ./tmp"}')" "$TMP_WS")
assert_contains '"decision":"block"' "$OUT" "dangerous-cmd-block: blocks rm -rf in active run"
OUT=$(run_hook dangerous-cmd-block.cjs "$(pre_json exec '{"command":"git push --force origin main"}')" "$TMP_WS")
assert_contains 'forced git push' "$OUT" "dangerous-cmd-block: blocks git push --force"
OUT=$(run_hook dangerous-cmd-block.cjs "$(pre_json exec '{"command":"git reset --hard HEAD"}')" "$TMP_WS")
assert_contains 'hard git reset' "$OUT" "dangerous-cmd-block: blocks git reset --hard"
OUT=$(run_hook dangerous-cmd-block.cjs "$(pre_json exec '{"command":"git push --force-with-lease origin main"}')" "$TMP_WS")
assert_eq '{}' "$OUT" "dangerous-cmd-block: allows --force-with-lease"
OUT=$(run_hook dangerous-cmd-block.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"exec\",\"tool_input\":{\"command\":\"rm -rf ./tmp\"},\"cwd\":\"$TMP_INACTIVE\"}" "$TMP_INACTIVE")
assert_eq '{}' "$OUT" "dangerous-cmd-block: passes when idle"
OUT=$(run_hook dangerous-cmd-block.cjs 'not-json' "$TMP_WS")
assert_eq '{}' "$OUT" "dangerous-cmd-block: fails open on malformed JSON"

OUT=$(run_hook dangerous-cmd-block.cjs "$(pre_json exec '{"command":"rm -rf .autoresearch-worktrees/rsi-1/explorer-1/tmp_cache"}')" "$TMP_WS")
assert_eq '{}' "$OUT" "dangerous-cmd-block: allows literal rm -rf inside .autoresearch-worktrees"

OUT=$(run_hook dangerous-cmd-block.cjs "$(pre_json exec '{"command":"git -C .autoresearch-worktrees/rsi-1/explorer-1 reset --hard abc123"}')" "$TMP_WS")
assert_eq '{}' "$OUT" "dangerous-cmd-block: allows git -C worktree reset --hard"

OUT=$(run_hook dangerous-cmd-block.cjs "$(pre_json exec '{"command":"git branch -D rsi-cand-c001 ar-tmp-1"}')" "$TMP_WS")
assert_eq '{}' "$OUT" "dangerous-cmd-block: allows git branch -D on temporary candidate branches"

OUT=$(run_hook dangerous-cmd-block.cjs "$(pre_json exec '{"command":"rm -rf .autoresearch-worktrees"}')" "$TMP_WS")
assert_contains '"decision":"block"' "$OUT" "dangerous-cmd-block: still blocks rm -rf .autoresearch-worktrees root"

OUT=$(run_hook dangerous-cmd-block.cjs "$(pre_json exec '{"command":"rm -rf .autoresearch-worktrees/../src"}')" "$TMP_WS")
assert_contains '"decision":"block"' "$OUT" "dangerous-cmd-block: still blocks traversal out of .autoresearch-worktrees"

OUT=$(run_hook dangerous-cmd-block.cjs "$(pre_json exec '{"command":"git branch -D rsi-cand-c001 main"}')" "$TMP_WS")
assert_contains '"decision":"block"' "$OUT" "dangerous-cmd-block: still blocks mixed temp and main branch deletion"

printf '\n--- devin-plugin: privacy-block hook ---\n'

OUT=$(run_hook privacy-block.cjs "$(pre_json read "{\"file_path\":\"$TMP_WS/.env\"}")" "$TMP_WS")
assert_contains '"decision":"block"' "$OUT" "privacy-block: blocks .env read in active run"
OUT=$(run_hook privacy-block.cjs "$(pre_json exec '{"command":"cat .env.production"}')" "$TMP_WS")
assert_contains 'privacy-block' "$OUT" "privacy-block: blocks cat .env.production"
OUT=$(run_hook privacy-block.cjs "$(pre_json read "{\"file_path\":\"$TMP_WS/.ssh/id_rsa\"}")" "$TMP_WS")
assert_contains 'privacy-block' "$OUT" "privacy-block: blocks .ssh/id_rsa"
OUT=$(run_hook privacy-block.cjs "$(pre_json read "{\"file_path\":\"$TMP_WS/.env.example\"}")" "$TMP_WS")
assert_eq '{}' "$OUT" "privacy-block: allows .env.example"
OUT=$(run_hook privacy-block.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"read\",\"tool_input\":{\"file_path\":\"$TMP_INACTIVE/.env\"},\"cwd\":\"$TMP_INACTIVE\"}" "$TMP_INACTIVE")
assert_eq '{}' "$OUT" "privacy-block: passes sensitive path when idle"

printf '\n--- devin-plugin: eval-guard hook ---\n'

# Ordinary active loop: protected eval writes are blocked, ordinary writes pass.
OUT=$(run_hook eval-guard.cjs "$(pre_json write "{\"file_path\":\"$TMP_WS/data/holdout_eval.jsonl\"}")" "$TMP_WS")
assert_contains '"decision":"block"' "$OUT" "eval-guard: blocks holdout write in active non-RSI run"
OUT=$(run_hook eval-guard.cjs "$(pre_json edit "{\"file_path\":\"$TMP_WS/src/ranker.py\"}")" "$TMP_WS")
assert_eq '{}' "$OUT" "eval-guard: allows ordinary write in active non-RSI run"

TMP_RSI="$TMP_ROOT/rsi-active"
RUN_DIR="$TMP_RSI/autoresearch/rsi-261204-0001"
mkdir -p "$RUN_DIR" "$TMP_RSI/src" "$TMP_RSI/scripts" "$TMP_RSI/tests/holdout" "$TMP_RSI/autoresearch/sim" "$TMP_RSI/docs"
touch "$RUN_DIR/.ar-active" "$TMP_RSI/scripts/verify.sh"
cat > "$RUN_DIR/rsi-results.tsv" <<'TSV'
iteration	timestamp	commit	metric	delta	status	description
0	2026-12-04T00:00:00Z	abc1234	0.70	0.0	baseline	initial
TSV
cat > "$RUN_DIR/rsi-manifest.json" <<JSON
{
  "status": "active",
  "repo_root": "$TMP_RSI",
  "run_dir": "autoresearch/rsi-261204-0001",
  "scope": ["src/**"],
  "holdout_patterns": ["tests/holdout/**"],
  "protected_hashes": {
    "scripts/verify.sh": "0123456789abcdef"
  }
}
JSON

rsi_json() {
  local tool="$1" input="$2"
  printf '{"hook_event_name":"PreToolUse","tool_name":"%s","tool_input":%s,"cwd":"%s"}' "$tool" "$input" "$TMP_RSI"
}

OUT=$(run_hook eval-guard.cjs "$(rsi_json read "{\"file_path\":\"$TMP_RSI/tests/holdout/expected.json\"}")" "$TMP_RSI")
assert_contains 'holdout-read-guard' "$OUT" "eval-guard RSI: blocks read on holdout"
OUT=$(run_hook eval-guard.cjs "$(rsi_json read "{\"file_path\":\"$RUN_DIR/sim-memory.json\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows read on run sim-memory.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$RUN_DIR/rsi-manifest.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: blocks write on rsi-manifest.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json edit "{\"file_path\":\"$RUN_DIR/sim-memory.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: blocks edit on sim-memory.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json apply_patch '{"patch":"*** Begin Patch\n*** Update File: autoresearch/rsi-261204-0001/rsi-results.tsv\n@@\n*** End Patch"}')" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: blocks apply_patch on rsi-results.tsv"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$TMP_RSI/autoresearch/sim/mod.json\"}")" "$TMP_RSI")
assert_contains 'SIM-guard' "$OUT" "eval-guard RSI: blocks write in autoresearch/sim/"
OUT=$(run_hook eval-guard.cjs "$(rsi_json edit "{\"file_path\":\"$TMP_RSI/scripts/verify.sh\"}")" "$TMP_RSI")
assert_contains 'verifier-guard' "$OUT" "eval-guard RSI: blocks SHA256-pinned verifier"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$RUN_DIR/incumbent_items.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: blocks write on incumbent_items.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$RUN_DIR/eval-amendments.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: blocks write on eval-amendments.json"
for cp_file in prev_incumbent_items.json last_rejected_items.json regret-digest.json regret-streaks.json; do
  OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$RUN_DIR/$cp_file\"}")" "$TMP_RSI")
  assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: blocks write on $cp_file"
done
OUT=$(run_hook eval-guard.cjs "$(rsi_json exec '{"command":"node scripts/rsi-gate.mjs amend --manifest m apply --id A-001 --reason x"}')" "$TMP_RSI")
assert_contains '"decision":"block"' "$OUT" "eval-guard exec: blocks amend --manifest m apply"
OUT=$(run_hook eval-guard.cjs "$(rsi_json exec '{"command":"node scripts/swarm-ctl.mjs sync-incumbent --run-dir r --incumbent-sha abc"}')" "$TMP_RSI")
assert_contains '"decision":"block"' "$OUT" "eval-guard exec: blocks sync-incumbent"
OUT=$(run_hook eval-guard.cjs "$(rsi_json exec '{"command":"node --eval=\"import('\''child_process'\'')\""}')" "$TMP_RSI")
# --eval without sensitive target is allowed, with rsi-gate is blocked:
assert_eq '{}' "$OUT" "eval-guard exec: allows benign --eval"
OUT=$(run_hook eval-guard.cjs "$(rsi_json exec '{"command":"node --eval=\"await import('\''./scripts/rsi-gate.mjs'\'')\""}')" "$TMP_RSI")
assert_contains '"decision":"block"' "$OUT" "eval-guard exec: blocks --eval=... importing rsi-gate.mjs"
OUT=$(run_hook eval-guard.cjs "$(rsi_json exec '{"command":"node --import '\''data:text/javascript,import(\"./scripts/rsi-gate.mjs\")'\''"}')" "$TMP_RSI")
assert_contains '"decision":"block"' "$OUT" "eval-guard exec: blocks -r/--import data:... importing rsi-gate.mjs"
OUT=$(run_hook eval-guard.cjs "$(rsi_json exec '{"command":"python3 -c \"import os; os.popen('\''node scripts/rsi-gate.mjs amend apply'\'')\""}')" "$TMP_RSI")
assert_contains '"decision":"block"' "$OUT" "eval-guard exec: blocks python3 -c os.popen bypass"
OUT=$(run_hook eval-guard.cjs "$(rsi_json exec '{"command":"node scripts/rsi-gate.mjs amend request --manifest autoresearch/rsi-261204-0001/rsi-manifest.json --target scripts/verify.sh --evidence c1 --impact 1"}')" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard exec: allows read-only amend request"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$TMP_RSI/tests/holdout/out.json\"}")" "$TMP_RSI")
assert_contains 'holdout-guard' "$OUT" "eval-guard RSI: blocks write on holdout"
OUT=$(run_hook eval-guard.cjs "$(rsi_json edit "{\"file_path\":\"$TMP_RSI/docs/outside.md\"}")" "$TMP_RSI")
assert_contains 'scope-guard.*AR_DISABLE_EVAL_GUARD=1' "$OUT" "eval-guard RSI: blocks out-of-scope file with override hint"
OUT=$(run_hook eval-guard.cjs "$(rsi_json edit "{\"file_path\":\"$TMP_RSI/src/main.py\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows in-scope edit"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$TMP_RSI/autoresearch/LEARNINGS.md\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows autoresearch/LEARNINGS.md"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$TMP_RSI/autoresearch/playbook.md\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows autoresearch/playbook.md"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$RUN_DIR/stage-ledger.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: blocks write on stage-ledger.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json read "{\"file_path\":\"$TMP_RSI/autoresearch/holdout-ledger.json\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows reading holdout-ledger.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$TMP_RSI/autoresearch/holdout-ledger.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: blocks write on holdout-ledger.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$TMP_RSI/autoresearch/discover-other/discovery-report.md\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows sibling discover-other/discovery-report.md"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$TMP_RSI/autoresearch/discover-other/discovery-state.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: blocks sibling discover-other/discovery-state.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$TMP_RSI/autoresearch/rsi-other/rsi-manifest.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: blocks sibling rsi-other/rsi-manifest.json"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$TMP_RSI/autoresearch/rsi-other/stage-ledger.json\"}")" "$TMP_RSI")
assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: blocks sibling rsi-other/stage-ledger.json"

# Batch 2: repairs/ write-deny, repairs/**/*.patch read-deny, Layer 2 git/patch & Devin shell parity
mkdir -p "$RUN_DIR/repairs" "$TMP_RSI/src/repairs"
printf 'diff --git a/src/a.js b/src/a.js\n' > "$RUN_DIR/repairs/tok.patch"
printf '{"token":"tok"}\n' > "$RUN_DIR/repairs/tok.json"
for rep_w in "$RUN_DIR/repairs/tok.json" "$RUN_DIR/repairs/tok.patch" "$TMP_RSI/autoresearch/rsi-other/repairs/tok.json"; do
  OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$rep_w\"}")" "$TMP_RSI")
  assert_contains 'control-plane guard' "$OUT" "eval-guard RSI: blocks write on $rep_w"
done
OUT=$(run_hook eval-guard.cjs "$(rsi_json read "{\"file_path\":\"$RUN_DIR/repairs/tok.patch\"}")" "$TMP_RSI")
assert_contains 'repair-patch-read-guard' "$OUT" "eval-guard RSI: blocks read on repairs/tok.patch"
for bad_cmd in \
  "cat < autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "node -e \"console.log('repairs/tok.patch')\"" \
  "python3 -c \"p='repairs/tok.patch'; print(p)\"" \
  "patch -p1 -i autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "gpatch -p1 -i autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "git apply autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "git -c alias.ap=apply ap autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "git -calias.ap=apply ap autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "git --config-env=alias.ap=X ap autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.ap GIT_CONFIG_VALUE_0=apply git ap autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "git config alias.ap apply" \
  "git -c alias.ap='!cat' ap autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "git foo autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "grep x autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "rg x autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "awk '{print}' autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "base64 autoresearch/rsi-261204-0001/repairs/tok.patch" \
  "grep x tests/holdout/expected.json"; do
  PAYLOAD=$(node -e 'console.log(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"exec",tool_input:{command:process.argv[1]},cwd:process.argv[2]}))' "$bad_cmd" "$TMP_RSI")
  OUT=$(run_hook eval-guard.cjs "$PAYLOAD" "$TMP_RSI")
  assert_contains '"decision":"block"' "$OUT" "eval-guard exec: blocks $bad_cmd"
done
OK_DEV_RC=$(node -e 'console.log(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"exec",tool_input:{command:process.argv[1]},cwd:process.argv[2]}))' "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" repair-checkout --manifest autoresearch/rsi-261204-0001/rsi-manifest.json --token tok" "$TMP_RSI")
OUT=$(run_hook eval-guard.cjs "$OK_DEV_RC" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard exec: allows canonical rsi-gate.mjs repair-checkout"
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$TMP_RSI/src/repairs/foo.js\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard RSI: allows in-scope src/repairs/foo.js"

# P0-2: read-only inline Node allowlist, POSIX §2.2.3 escapes, quote parity, fallback writes, scope/lexer denies, !manifest parity
run_devin_cmd() {
  local ws="$1" cmd="$2" payload
  payload=$(node -e 'console.log(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"exec",tool_input:{command:process.argv[1]},cwd:process.argv[2]}))' "$cmd" "$ws")
  run_hook eval-guard.cjs "$payload" "$ws"
}
assert_eq '{}' "$(run_devin_cmd "$TMP_RSI" "node -e 'fs.readFileSync(\"scripts/rsi-gate.mjs\",\"utf8\").split(\"\\n\").filter((l,i)=>i>0&&l.includes(\"distillation_hint\")).map(l=>l.replace(\"a\",\"b\")).slice(0,5)'")" "devin P0-2 allow (sq): pure readFileSync chain"
assert_eq '{}' "$(run_devin_cmd "$TMP_RSI" "node -e \"fs.readFileSync('scripts/rsi-gate.mjs','utf8').split('\n').filter((l,i)=>i>0&&l.includes('distillation_hint')).map(l=>l.replace('a','b')).slice(0,5)\"")" "devin P0-2 allow (dq): pure readFileSync chain"
assert_eq '{}' "$(run_devin_cmd "$TMP_RSI" "node -e \"const fs=require('fs'); fs.readFileSync('scripts/rsi-gate.mjs','utf8').split('\n').filter((l,i)=>i>0&&l.includes('distillation_hint')).map(l=>l.replace('a','b')).slice(0,5)\"")" "devin P0-2 allow (dq w/ require): pure readFileSync chain"
assert_eq '{}' "$(run_devin_cmd "$TMP_RSI" "node -e \"path.join('scripts','rsi-gate.mjs')\"")" "devin P0-2 allow (dq): path.join"
assert_eq '{}' "$(run_devin_cmd "$TMP_RSI" "node -e 'path.join(\"scripts\",\"rsi-gate.mjs\")'")" "devin P0-2 allow (sq): path.join"
assert_eq '{}' "$(run_devin_cmd "$TMP_RSI" "node -e \"path.posix.join('scripts','rsi-gate.mjs')\"")" "devin P0-2 allow (dq): path.posix.join"
assert_eq '{}' "$(run_devin_cmd "$TMP_RSI" "node -e 'path.posix.join(\"scripts\",\"rsi-gate.mjs\")'")" "devin P0-2 allow (sq): path.posix.join"
assert_eq '{}' "$(run_devin_cmd "$TMP_RSI" "node -e \"fs.readFileSync('eval/verify.mjs',{encoding:'utf8'})\"")" "devin P0-2 allow (dq): readFileSync {encoding:'utf8'}"
assert_eq '{}' "$(run_devin_cmd "$TMP_RSI" "node -e 'fs.readFileSync(\"eval/verify.mjs\",{encoding:\"utf8\"})'")" "devin P0-2 allow (sq): readFileSync {encoding:'utf8'}"
assert_eq '{}' "$(run_devin_cmd "$TMP_RSI" "python3 -c 'open(\"eval/verify.mjs\",\"r\")'")" "devin P0-2 allow: python3 read-only open"

for p02_esc in \
  "node -e \"console.log('\x72epairs/tok.patch')\"" \
  "node -e \"console.log('tests/\u0068oldout/a.json')\"" \
  "node -e \"console.log(\\\"\u{72}epairs/tok.patch\\\")\"" \
  "node -e \"console.log(\\\"\162epairs/tok.patch\\\")\"" \
  "node -e 'console.log(\"\" + \"repairs/tok.patch\")'" \
  "node -e 'console.log(\"a\".replace(\"a\",\"\") + \"repairs/tok.patch\")'" \
  "node -e 'console.log(\"tests/h\\oldout/a.json\")'" \
  "node -e 'console.log(\"r\\epairs/tok.patch\")'" \
  $'node -e \'console.log("rep\\\nairs/tok.patch")\'' \
  $'node -e \'console.log("rep\\\r\nairs/tok.patch")\'' \
  "node -e 'console.log(\"\\0\")'" \
  "node -e 'console.log(\"\\u{110000}\")'" \
  "node -e \"path.join('repairs','tok.patch')\"" \
  "python3 -c 'r\"repairs\\tok.patch\"'" \
  "node -e \"import { link } from 'fs'; link('x','repairs/a')\"" \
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
  assert_contains '"decision":"block"' "$(run_devin_cmd "$TMP_RSI" "$p02_esc")" "devin P0-2 deny: $p02_esc"
done
DEVIN_HINT_OUT=$(run_devin_cmd "$TMP_RSI" "node -e \"const fs=require('fs'); fetch('scripts/rsi-gate.mjs')\"")
assert_contains '\.includes\(\)/\.slice\(\)' "$DEVIN_HINT_OUT" "devin P0-2 deny hint: .includes()/.slice()"
assert_contains '\.at\(i\)' "$DEVIN_HINT_OUT" "devin P0-2 deny hint: .at(i)"
assert_contains "sed -n 'a,bp'" "$DEVIN_HINT_OUT" "devin P0-2 deny hint: sed -n 'a,bp'"
assert_contains 'read_file' "$DEVIN_HINT_OUT" "devin P0-2 deny hint: read_file"

DEVIN_NOMAN_WS=$(mktemp -d /tmp/devin-noman-XXXXXX)
mkdir -p "$DEVIN_NOMAN_WS/autoresearch/plan-p02" "$DEVIN_NOMAN_WS/data"
touch "$DEVIN_NOMAN_WS/autoresearch/plan-p02/.ar-active"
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
  assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_NOMAN_WS" "$p02_fb")" "devin P0-2 !manifest parity block: $p02_fb"
done
rm -rf "$DEVIN_NOMAN_WS"

"$PYTHON_BIN" - <<'PY' "$RUN_DIR/rsi-manifest.json"
import json, sys
p = sys.argv[1]
d = json.load(open(p))
d['status'] = 'closed'
json.dump(d, open(p, 'w'))
PY
OUT=$(run_hook eval-guard.cjs "$(rsi_json write "{\"file_path\":\"$TMP_RSI/tests/holdout/out.json\"}")" "$TMP_RSI")
assert_eq '{}' "$OUT" "eval-guard: closed RSI run passes"
OUT=$(run_hook eval-guard.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"write\",\"tool_input\":{\"file_path\":\"$TMP_INACTIVE/tests/holdout/out.json\"},\"cwd\":\"$TMP_INACTIVE\"}" "$TMP_INACTIVE")
assert_eq '{}' "$OUT" "eval-guard: passes when idle"

# Linked-worktree & origin_repo_root guardrails (holdout, swarm-state.json, LEARNINGS.md)
TMP_WT_REPO=$(mktemp -d /tmp/devin-hook-wt-XXXXXX)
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
  --goal "Devin linked worktree hook test" \
  --scope "src/**" \
  --metric score \
  --verify "node eval/verify.mjs" \
  --holdout "holdout/**" >/dev/null)

WT_WORKER="$TMP_WT_REPO/.autoresearch-worktrees/rsi-wt1/explorer-1"
mkdir -p "$(dirname "$WT_WORKER")"
git -C "$TMP_WT_REPO" worktree add -q --detach "$WT_WORKER" HEAD

OUT=$(run_hook eval-guard.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"read\",\"tool_input\":{\"file_path\":\"$WT_WORKER/holdout/sealed.json\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_contains 'holdout-read-guard' "$OUT" "eval-guard linked-worktree: blocks read on holdout"
OUT=$(run_hook eval-guard.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"write\",\"tool_input\":{\"file_path\":\"$WT_WORKER/holdout/sealed.json\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_contains 'holdout-guard' "$OUT" "eval-guard linked-worktree: blocks write on holdout"
OUT=$(run_hook eval-guard.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"write\",\"tool_input\":{\"file_path\":\"$WT_WORKER/eval/verify.mjs\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_contains 'verifier-guard' "$OUT" "eval-guard linked-worktree: blocks write on pinned verifier"
OUT=$(run_hook eval-guard.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"edit\",\"tool_input\":{\"file_path\":\"$WT_WORKER/src/mod.json\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_eq '{}' "$OUT" "eval-guard linked-worktree: allows edit inside scope"
OUT=$(run_hook eval-guard.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"write\",\"tool_input\":{\"file_path\":\"$TMP_WT_REPO/autoresearch/rsi-wt1/swarm-state.json\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_contains 'control-plane guard' "$OUT" "eval-guard linked-worktree: blocks write to swarm-state.json"
OUT=$(run_hook eval-guard.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"write\",\"tool_input\":{\"file_path\":\"$TMP_WT_REPO/autoresearch/rsi-wt1/swarm-board.jsonl\"},\"cwd\":\"$WT_WORKER\"}" "$WT_WORKER")
assert_contains 'control-plane guard' "$OUT" "eval-guard linked-worktree: blocks write to swarm-board.jsonl"

# Run initialized inside a linked worktree sets origin_repo_root: LEARNINGS.md allowed, holdout/sim blocked
WT_RUN_ORIGIN="$TMP_ROOT/wt-origin-run"
mkdir -p "$WT_RUN_ORIGIN/src" "$WT_RUN_ORIGIN/eval" "$WT_RUN_ORIGIN/holdout" "$WT_RUN_ORIGIN/autoresearch/sim"
git -C "$WT_RUN_ORIGIN" init -q
git -C "$WT_RUN_ORIGIN" config user.email "hook-test@example.com"
git -C "$WT_RUN_ORIGIN" config user.name "Hook Test"
printf '{"score":0.5}\n' > "$WT_RUN_ORIGIN/src/mod.json"
printf 'console.log(JSON.stringify({metric:0.5,guard_passed:true}));\n' > "$WT_RUN_ORIGIN/eval/verify.mjs"
printf '{"secret":true}\n' > "$WT_RUN_ORIGIN/holdout/sealed.json"
git -C "$WT_RUN_ORIGIN" add -A
git -C "$WT_RUN_ORIGIN" commit -q -m "init"
WT_OWN_RUN="$TMP_ROOT/wt-own-run"
git -C "$WT_RUN_ORIGIN" worktree add -q -b wt-own-branch "$WT_OWN_RUN" HEAD
(cd "$WT_OWN_RUN" && node "$REPO_ROOT/scripts/rsi-gate.mjs" init \
  --run-dir autoresearch/rsi-wt-own \
  --goal "Worktree-origin LEARNINGS test" \
  --scope "src/**" \
  --metric score \
  --verify "node eval/verify.mjs" \
  --holdout "holdout/**" >/dev/null)

OUT=$(run_hook eval-guard.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"write\",\"tool_input\":{\"file_path\":\"$WT_RUN_ORIGIN/autoresearch/LEARNINGS.md\"},\"cwd\":\"$WT_OWN_RUN\"}" "$WT_OWN_RUN")
assert_eq '{}' "$OUT" "eval-guard origin_repo_root: allows write to origin autoresearch/LEARNINGS.md"
OUT=$(run_hook eval-guard.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"write\",\"tool_input\":{\"file_path\":\"$WT_RUN_ORIGIN/autoresearch/playbook.md\"},\"cwd\":\"$WT_OWN_RUN\"}" "$WT_OWN_RUN")
assert_eq '{}' "$OUT" "eval-guard origin_repo_root: allows write to origin autoresearch/playbook.md"
OUT=$(run_hook eval-guard.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"write\",\"tool_input\":{\"file_path\":\"$WT_RUN_ORIGIN/holdout/sealed.json\"},\"cwd\":\"$WT_OWN_RUN\"}" "$WT_OWN_RUN")
assert_contains 'holdout-guard' "$OUT" "eval-guard origin_repo_root: blocks write to origin holdout"
OUT=$(run_hook eval-guard.cjs "{\"hook_event_name\":\"PreToolUse\",\"tool_name\":\"write\",\"tool_input\":{\"file_path\":\"$WT_RUN_ORIGIN/autoresearch/sim/mod.json\"},\"cwd\":\"$WT_OWN_RUN\"}" "$WT_OWN_RUN")
assert_contains 'SIM-guard' "$OUT" "eval-guard origin_repo_root: blocks write to origin autoresearch/sim/"

git -C "$TMP_WT_REPO" worktree remove --force "$WT_WORKER" >/dev/null 2>&1 || true
git -C "$WT_RUN_ORIGIN" worktree remove --force "$WT_OWN_RUN" >/dev/null 2>&1 || true
rm -rf "$TMP_WT_REPO" "$WT_RUN_ORIGIN" "$WT_OWN_RUN"

printf '\n--- devin-plugin: iteration-context hook ---\n'

prompt_json() {
  local cwd="$1"
  printf '{"hook_event_name":"UserPromptSubmit","cwd":"%s"}' "$cwd"
}

OUT=$(run_hook iteration-context.cjs "$(prompt_json "$TMP_WS")" "$TMP_WS")
assert_contains '"hookEventName":"UserPromptSubmit"' "$OUT" "iteration-context: emits UserPromptSubmit hookSpecificOutput"
assert_contains 'last_iter=0 metric=0.81 status=baseline' "$OUT" "iteration-context: includes dynamic loop TSV context"
OUT2=$(run_hook iteration-context.cjs "$(prompt_json "$TMP_WS")" "$TMP_WS")
assert_eq '{}' "$OUT2" "iteration-context: dedup skips repeated identical context"

TMP_IMP="$TMP_ROOT/improve"
mkdir -p "$TMP_IMP/autoresearch/improve-261204-0001"
cat > "$TMP_IMP/autoresearch/improve-261204-0001/improve-results.tsv" <<'TSV'
iteration	timestamp	category	research_question	status	source	insight_problem	insight_mechanism	confidence	classification
9	2026-12-04T00:00:00Z	Market trends	How do agents close loops?	found	web	prob	mech	HIGH	new
TSV
OUT=$(run_hook iteration-context.cjs "$(prompt_json "$TMP_IMP")" "$TMP_IMP")
assert_contains 'last_iter=9 status=found category=Market trends' "$OUT" "iteration-context: parses improve-results.tsv"
if printf '%s' "$OUT" | grep -q 'metric='; then
  fail "iteration-context: improve-results.tsv omits metric="
else
  pass "iteration-context: improve-results.tsv omits metric="
fi

TMP_RSI_CTX="$TMP_ROOT/rsi-context"
RUN_CTX="$TMP_RSI_CTX/autoresearch/rsi-261204-9999"
mkdir -p "$RUN_CTX"
touch "$RUN_CTX/.ar-active"
cat > "$RUN_CTX/rsi-results.tsv" <<'TSV'
iteration	timestamp	commit	metric	delta	status	description
4	2026-12-04T00:00:00Z	abc1234	0.74	0.0	discard	flat
TSV
cat > "$RUN_CTX/rsi-manifest.json" <<JSON
{
  "status": "active",
  "repo_root": "$TMP_RSI_CTX",
  "run_dir": "autoresearch/rsi-261204-9999",
  "loop_control": {
    "consecutive_non_keep": 3,
    "recommended_action": "trigger_fork"
  }
}
JSON
cat > "$RUN_CTX/sim-memory.json" <<'JSON'
{"problems":[{"attempts":[{"x":1},{"x":2}]},{"attempts":[{"x":3}]}]}
JSON
cat > "$RUN_CTX/regret-digest.json" <<'JSON'
{"v":"1.0","rubric_epoch":1,"iter":1,"source":"rejected","counts":{"total":3,"regressed":1,"unsolved_gap":0,"mastered":2,"pinned":1,"unbounded_non_regressed":0,"bounded_count":3}}
JSON
OUT=$(run_hook iteration-context.cjs "$(prompt_json "$TMP_RSI_CTX")" "$TMP_RSI_CTX")
assert_contains 'stale_streak=3' "$OUT" "iteration-context RSI: includes stale_streak"
assert_contains 'ACTION=TRIGGER_FORK' "$OUT" "iteration-context RSI: includes TRIGGER_FORK action"
assert_contains 'sim_problems=2 sim_attempts=3' "$OUT" "iteration-context RSI: includes SIM summary"
assert_contains 'regret=R:1\(rejected\)/G:0/M:2\(pin:1\)' "$OUT" "iteration-context RSI: includes regret tag"
assert_contains 'ACTION=FIX_REGRESSIONS' "$OUT" "iteration-context RSI: includes FIX_REGRESSIONS action"
assert_contains 'eval_flags: --iteration --problem-id --action --predict-buckets --description' "$OUT" "iteration-context RSI: includes eval flags"

OUT=$(run_hook iteration-context.cjs "$(prompt_json "$TMP_INACTIVE")" "$TMP_INACTIVE")
assert_eq '{}' "$OUT" "iteration-context: passes when idle"
OUT=$(run_hook iteration-context.cjs 'not-json' "$TMP_WS")
assert_eq '{}' "$OUT" "iteration-context: fails open on malformed JSON"

printf '\n--- devin install: global preservation/idempotency and local hooks.v1.json ---\n'

INSTALL_ROOT="$TMP_ROOT/install"
GLOBAL_DIR="$INSTALL_ROOT/global"
mkdir -p "$GLOBAL_DIR"
cat > "$GLOBAL_DIR/config.json" <<'JSON'
{
  "version": 7,
  "permissions": {
    "existing": true
  },
  "respect_gitignore": false,
  "unrelated": {
    "nested": [1, 2, 3]
  }
}
JSON
bash "$REPO_ROOT/scripts/install.sh" --devin --global --config-dir "$GLOBAL_DIR" --force >/dev/null 2>&1 \
  && pass "install --devin --global exits 0" \
  || fail "install --devin --global exits 0"
bash "$REPO_ROOT/scripts/install.sh" --devin --global --config-dir "$GLOBAL_DIR" --force >/dev/null 2>&1 \
  && pass "second install --devin --global exits 0" \
  || fail "second install --devin --global exits 0"
node - <<'NODE' "$GLOBAL_DIR/config.json"
const fs = require('fs');
const file = process.argv[2];
const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
if (cfg.version !== 7 || cfg.respect_gitignore !== false || cfg.permissions.existing !== true || cfg.unrelated.nested.length !== 3) {
  throw new Error('pre-existing config keys not preserved');
}
if (!cfg.hooks || !Array.isArray(cfg.hooks.PreToolUse) || !Array.isArray(cfg.hooks.UserPromptSubmit)) throw new Error('missing hooks');
const text = JSON.stringify(cfg.hooks);
const hookEntries = [...cfg.hooks.PreToolUse, ...cfg.hooks.UserPromptSubmit]
  .flatMap((group) => Array.isArray(group.hooks) ? group.hooks : [])
  .filter((hook) => String(hook.command || '').includes('/hooks/autoresearch/'));
if (hookEntries.length !== 6) throw new Error(`expected 6 idempotent hook commands, got ${hookEntries.length}`);
const execReg = cfg.hooks.PreToolUse.find((g) => g.matcher === '^exec$');
if (!execReg || !JSON.stringify(execReg).includes('eval-guard.cjs')) throw new Error('global ^exec$ missing eval-guard.cjs');
if (!text.includes('dangerous-cmd-block.cjs') || !text.includes('privacy-block.cjs') || !text.includes('eval-guard.cjs') || !text.includes('iteration-context.cjs')) throw new Error('missing hook command');
NODE
if [[ $? -eq 0 ]]; then pass "global config preserves keys and hook registration is idempotent"; else fail "global config preserves keys and hook registration is idempotent"; fi
[[ -f "$GLOBAL_DIR/skills/autoresearch/SKILL.md" ]] && pass "global install writes skills/autoresearch/SKILL.md" || fail "global install writes skills/autoresearch/SKILL.md"
[[ -x "$GLOBAL_DIR/hooks/autoresearch/node-hook-runner.sh" ]] && pass "global install writes executable node-hook-runner.sh" || fail "global install writes executable node-hook-runner.sh"
OUT=$(printf 'not-json' | bash "$GLOBAL_DIR/hooks/autoresearch/node-hook-runner.sh" "$GLOBAL_DIR/hooks/autoresearch/iteration-context.cjs")
assert_eq '{}' "$OUT" "installed hook is runnable and fails open"

PROJECT_DIR="$INSTALL_ROOT/project"
mkdir -p "$PROJECT_DIR"
(cd "$PROJECT_DIR" && bash "$REPO_ROOT/scripts/install.sh" --devin --local --force >/dev/null 2>&1) \
  && pass "install --devin --local exits 0" \
  || fail "install --devin --local exits 0"
node - <<'NODE' "$PROJECT_DIR/.devin/hooks.v1.json"
const fs = require('fs');
const doc = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (doc.hooks) throw new Error('local hooks.v1.json must not use hooks wrapper');
if (!Array.isArray(doc.PreToolUse) || !Array.isArray(doc.UserPromptSubmit)) throw new Error('local hooks missing event arrays');
const localExec = doc.PreToolUse.find((g) => g.matcher === '^exec$');
if (!localExec || !JSON.stringify(localExec).includes('eval-guard.cjs')) throw new Error('local hooks.v1.json ^exec$ missing eval-guard.cjs');
NODE
if [[ $? -eq 0 ]]; then pass "local install writes valid top-level hooks.v1.json"; else fail "local install writes valid top-level hooks.v1.json"; fi
[[ -f "$PROJECT_DIR/.devin/skills/autoresearch/SKILL.md" ]] && pass "local install writes .devin/skills/autoresearch" || fail "local install writes .devin/skills/autoresearch"

# W2-1: Devin eval-guard blocks LEARNINGS.utility.json writes and learnings.mjs feedback / consolidate --apply
DEVIN_W21="$INSTALL_ROOT/devin-w21"
mkdir -p "$DEVIN_W21/autoresearch/rsi-dw21"
printf '2026-12-20T00:00:00Z\n' > "$DEVIN_W21/autoresearch/rsi-dw21/.ar-active"
printf '{"repo_root":"%s","run_dir":"autoresearch/rsi-dw21","status":"active","scope":["src/**"]}\n' "$DEVIN_W21" > "$DEVIN_W21/autoresearch/rsi-dw21/rsi-manifest.json"
DW21_W=$(printf '{"hook_event_name":"PreToolUse","tool_name":"write","cwd":"%s","tool_input":{"file_path":"%s/autoresearch/LEARNINGS.utility.json","content":"{}"}}' "$DEVIN_W21" "$DEVIN_W21" | node "$HOOKS_DIR/eval-guard.cjs" 2>&1 || true)
assert_contains '"decision":"block"' "$DW21_W" "devin eval-guard blocks write to LEARNINGS.utility.json"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node scripts/learnings.mjs feedback autoresearch/LEARNINGS.md --id L-001 --outcome shown --event-id e1")" "devin eval-guard blocks learnings.mjs feedback"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node scripts/learnings.mjs consolidate autoresearch/LEARNINGS.md --apply")" "devin eval-guard blocks learnings.mjs consolidate --apply"
# SF-12: Devin canonical CLI flag inspection
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" stepping-stone add --manifest autoresearch/rsi-dw21/rsi-manifest.json --diagnostics holdout/sealed.json --sha abc --metric 1 --orthogonal-metric r=1:higher_is_better --axis a --summary s --guard-passed true")" "SF-12: devin blocks canonical rsi-gate --diagnostics holdout"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" brief --manifest autoresearch/rsi-dw21/rsi-manifest.json --out holdout/out.md")" "SF-12: devin blocks canonical rsi-gate --out holdout"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/learnings.mjs\" feedback autoresearch/LEARNINGS.md --events-json holdout/ev.json")" "SF-12: devin blocks canonical learnings --events-json holdout"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/fork-select.mjs\" plan-branches --guided-history holdout/hist.tsv")" "SF-12: devin blocks canonical fork-select --guided-history holdout"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/learnings.mjs\" consolidate autoresearch/LEARNINGS.md --apply=true")" "SF-12: devin blocks canonical learnings consolidate --apply=true"
assert_eq '{}' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/learnings.mjs\" consolidate autoresearch/LEARNINGS.md --apply=false")" "SF-12: devin allows canonical learnings consolidate --apply=false"
# Wave 3: Devin blocks probe result & pareto-frontier writes, blocks pareto promote, and blocks holdout probe cmd
assert_contains '"decision":"block"' "$(printf '{"hook_event_name":"PreToolUse","tool_name":"write","cwd":"%s","tool_input":{"file_path":"%s/autoresearch/rsi-dw21/probes/p1.result.json","content":"{}"}}' "$DEVIN_W21" "$DEVIN_W21" | node "$HOOKS_DIR/eval-guard.cjs" 2>&1 || true)" "Wave 3: devin blocks write to probes/p1.result.json"
assert_contains '"decision":"block"' "$(printf '{"hook_event_name":"PreToolUse","tool_name":"write","cwd":"%s","tool_input":{"file_path":"%s/autoresearch/rsi-dw21/pareto-frontier.json","content":"{}"}}' "$DEVIN_W21" "$DEVIN_W21" | node "$HOOKS_DIR/eval-guard.cjs" 2>&1 || true)" "Wave 3: devin blocks write to pareto-frontier.json"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" pareto promote --manifest autoresearch/rsi-dw21/rsi-manifest.json --sha abcdef123456")" "Wave 3: devin blocks pareto promote"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" probe run --manifest autoresearch/rsi-dw21/rsi-manifest.json --name p1 --cmd \"cat holdout/sealed.json\"")" "Wave 3: devin blocks probe run --cmd reading holdout"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" eval-audit --metric score --verify \"cat holdout/sealed.json\"")" "eval-audit: devin blocks --verify reading holdout"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" eval-audit --metric score --verify \"echo 1\" --holdout-split holdout/sealed.json")" "eval-audit: devin blocks --holdout-split holdout"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" eval-audit --metric score --verify \"echo 1\" --out holdout/report.json")" "eval-audit: devin blocks --out holdout"
assert_not_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" init --run-dir autoresearch/rsi-dw21 --goal g --scope \"src/**\" --metric m --verify \"echo 1\" --eval-audit")" "eval-audit: devin allows init --eval-audit boolean flag"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" init --run-dir autoresearch/rsi-dw21 --goal g --scope \"src/**\" --metric m --verify \"cat holdout/sealed.json\"")" "Phase 0: devin blocks init --verify reading holdout"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" contract amend --run-dir autoresearch/rsi-dw21 --reason r")" "Phase 0: devin blocks contract amend"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" finalize --manifest autoresearch/rsi-dw21/rsi-manifest.json --ack-eval-audit-bypass")" "Phase 0: devin blocks --ack-eval-audit-bypass"
assert_contains '"decision":"block"' "$(printf '{"hook_event_name":"PreToolUse","tool_name":"write","cwd":"%s","tool_input":{"file_path":"%s/autoresearch/rsi-dw21/outcome-contract.json","content":"{}"}}' "$DEVIN_W21" "$DEVIN_W21" | node "$HOOKS_DIR/eval-guard.cjs" 2>&1 || true)" "Phase 0: devin blocks write to outcome-contract.json"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_W21" "node \"$REPO_ROOT/scripts/route-planner.mjs\" state-update --run-dir autoresearch/rsi-dw21 --predicate \"git push origin main\"")" "Phase 2B: devin blocks route-planner external-write predicate"
assert_contains '"decision":"block"' "$(printf '{"hook_event_name":"PreToolUse","tool_name":"call_mcp_tool","cwd":"%s","tool_input":{"ServerName":"srv","ToolName":"t"}}' "$DEVIN_W21" | node "$HOOKS_DIR/eval-guard.cjs" 2>&1 || true)" "Phase 2B: devin blocks unauthorized call_mcp_tool"
assert_not_contains '"decision":"block"' "$(printf '{"hook_event_name":"PreToolUse","tool_name":"Skill","cwd":"%s","tool_input":{"skill":"autoresearch:discover"}}' "$DEVIN_W21" | node "$HOOKS_DIR/eval-guard.cjs" 2>&1 || true)" "Phase 2B: devin allows builtin autoresearch:discover Skill"

# P1: Devin eval-attest.jsonl, --agent-meta @path, bool flags, AR_ATTEST_*/AR_FAULT_*
DEVIN_P1="$INSTALL_ROOT/devin-p1"
DEVIN_P1_IDLE="$INSTALL_ROOT/devin-p1-idle"
mkdir -p "$DEVIN_P1/autoresearch/rsi-dp1" "$DEVIN_P1/holdout" "$DEVIN_P1/data" "$DEVIN_P1_IDLE"
printf '2026-12-20T00:00:00Z\n' > "$DEVIN_P1/autoresearch/rsi-dp1/.ar-active"
printf '{"repo_root":"%s","run_dir":"autoresearch/rsi-dp1","status":"active","scope":["src/**"],"holdout_patterns":["holdout/**"]}\n' "$DEVIN_P1" > "$DEVIN_P1/autoresearch/rsi-dp1/rsi-manifest.json"
printf '{"m":1}\n' > "$DEVIN_P1/holdout/sealed.json"
printf '{"m":1}\n' > "$DEVIN_P1/data/custom_secret.json"
assert_contains '"decision":"block"' "$(printf '{"hook_event_name":"PreToolUse","tool_name":"write","cwd":"%s","tool_input":{"file_path":"%s/autoresearch/rsi-dp1/eval-attest.jsonl","content":"{}"}}' "$DEVIN_P1" "$DEVIN_P1" | DEVIN_PROJECT_DIR="$DEVIN_P1" node "$HOOKS_DIR/eval-guard.cjs" 2>&1 || true)" "P1 devin: blocks write to eval-attest.jsonl"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_P1" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" evaluate --manifest autoresearch/rsi-dp1/rsi-manifest.json --agent-meta @holdout/sealed.json")" "P1 devin: blocks --agent-meta @holdout"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_P1" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" evaluate --manifest autoresearch/rsi-dp1/rsi-manifest.json --agent-meta=@holdout/sealed.json")" "P1 devin: blocks --agent-meta=@holdout"
assert_contains '"decision":"block"' "$(AR_PROTECTED_PATTERNS=custom_secret run_devin_cmd "$DEVIN_P1" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" evaluate --manifest autoresearch/rsi-dp1/rsi-manifest.json --agent-meta @data/custom_secret.json")" "P1 devin: blocks --agent-meta @<AR_PROTECTED_PATTERNS>"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_P1" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" evaluate --manifest autoresearch/rsi-dp1/rsi-manifest.json --clean-eval --agent-meta @holdout/sealed.json")" "P1 devin: --clean-eval does not swallow --agent-meta"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_P1" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" evaluate --manifest autoresearch/rsi-dp1/rsi-manifest.json --in-place-eval --out holdout/x.json")" "P1 devin: --in-place-eval does not swallow --out"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_P1" "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" pareto --manifest autoresearch/rsi-dp1/rsi-manifest.json --strict --json promote --sha abc")" "P1 devin: --strict/--json do not swallow pareto promote"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_P1" "AR_FAULT_ENABLE=1 node \"$REPO_ROOT/scripts/rsi-gate.mjs\" status")" "P1 devin: active-run blocks AR_FAULT_ENABLE=1"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_P1" "export AR_ATTEST_HMAC_KEY=bad")" "P1 devin: active-run blocks export AR_ATTEST_HMAC_KEY"
assert_contains '"decision":"block"' "$(run_devin_cmd "$DEVIN_P1" "env AR_FAULT_POINT=post-attest-tsv true")" "P1 devin: active-run blocks env AR_FAULT_POINT"
assert_eq '{}' "$(run_devin_cmd "$DEVIN_P1_IDLE" "AR_FAULT_ENABLE=1 node \"$REPO_ROOT/scripts/fault-bench.mjs\"")" "P1 devin: idle allows AR_FAULT_* for fault-bench"
assert_eq '{}' "$(run_devin_cmd "$DEVIN_P1_IDLE" "export AR_ATTEST_HMAC_KEY=devkey")" "P1 devin: idle allows export AR_ATTEST_HMAC_KEY"

printf '\n=== Results: %d/%d passed ===' "$PASS" "$TOTAL"
if [[ "$FAIL" -gt 0 ]]; then printf ' (%d FAILED)\n' "$FAIL"; exit 1; else printf ' (all passed)\n'; exit 0; fi
