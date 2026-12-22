#!/usr/bin/env bash
# Verification suite for antigravity-plugin/ (manifest, skills, hooks.json, and hook runtime).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PLUGIN_DIR="$REPO_ROOT/antigravity-plugin"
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
assert_contains() { printf '%s' "$2" | grep -qE "$1" && pass "$3" || fail "$3 (missing '$1')"; }

printf '\n--- antigravity-plugin: manifest & skill structure ---\n'

node -e '
const fs = require("fs");
const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!p.name || !p.version) process.exit(1);
const h = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const g = h["autoresearch-guardrails"];
if (!g || !Array.isArray(g.PreToolUse) || !Array.isArray(g.PreInvocation)) process.exit(1);
' "$PLUGIN_DIR/plugin.json" "$PLUGIN_DIR/hooks.json" \
  && pass "plugin.json and hooks.json are valid JSON with expected structure" \
  || fail "plugin.json or hooks.json invalid"

for f in SKILL.md autoresearch.md rsi.md plan.md debug.md fix.md security.md ship.md \
  scenario.md predict.md learn.md reason.md probe.md improve.md evals.md regression.md \
  references/algorithm-experiment-protocol.md references/product-optimization-zh.md \
  references/knowledge-loop.md references/rsi-critic-protocol.md references/swarm-protocol.md \
  workflows/fork-and-flush.py workflows/multi-seed-confirm.py workflows/rsi-critic.py workflows/reason-round.py \
  scripts/orchestrate.sh scripts/score-regression.sh scripts/eval-tsv.mjs scripts/blind-judge.mjs \
  scripts/fork-select.mjs scripts/learnings.mjs scripts/rsi-gate.mjs scripts/swarm-ctl.mjs scripts/assert-eval.mjs; do
  [[ -f "$SKILL_DIR/$f" ]] && pass "skill file exists: $f" || fail "missing skill file: $f"
done

! grep -q "AskUserQuestion" "$SKILL_DIR/SKILL.md" "$SKILL_DIR"/*.md \
  && pass "AskUserQuestion fully adapted to ask_question" \
  || fail "AskUserQuestion leftover found in antigravity skill"

! grep -q "WebSearch" "$SKILL_DIR/improve.md" \
  && pass "WebSearch adapted to search_web in improve.md" \
  || fail "WebSearch leftover found in improve.md"

grep -q "search_web" "$SKILL_DIR/improve.md" \
  && pass "improve.md references search_web" \
  || fail "improve.md missing search_web"

grep -q "Pre-mortem" "$SKILL_DIR/improve.md" \
  && pass "improve.md includes Pre-mortem & Falsification" \
  || fail "improve.md missing Pre-mortem"

grep -q 'autoresearch/\*/handoff.json' "$SKILL_DIR/improve.md" \
  && grep -q "Verification Bridge" "$SKILL_DIR/improve.md" \
  && grep -q "experiment_seed" "$SKILL_DIR/improve.md" \
  && grep -q "Upstream Handoff Ingestion" "$SKILL_DIR/plan.md" \
  && pass "M7: improve.md and plan.md include Verification Bridge + experiment_seed ingestion" \
  || fail "M7: improve.md or plan.md bridge incomplete"

grep -q "Early Rollback Dispatch" "$SKILL_DIR/ship.md" \
  && pass "ship.md has early rollback guard before Phase 1" \
  || fail "ship.md missing early rollback guard"

grep -q "Verify-before-Commit" "$SKILL_DIR/autoresearch.md" \
  && grep -q "Verify-before-Commit" "$SKILL_DIR/fix.md" \
  && pass "autoresearch.md and fix.md use Verify-before-Commit" \
  || fail "Verify-before-Commit missing from autoresearch.md or fix.md"

grep -q '\.tsx' "$SKILL_DIR/learn.md" \
  && grep -q 'skip `Phase 2: Generate/Update`' "$SKILL_DIR/learn.md" \
  && pass "learn.md includes .tsx discovery and check-mode no-write guard" \
  || fail "learn.md missing .tsx or check-mode guard"

grep -q "Score: 42.0" "$SKILL_DIR/references/security-checklist.md" \
  && pass "security-checklist.md has corrected score arithmetic (42.0)" \
  || fail "security-checklist.md score example wrong"

grep -q "ask_question" "$SKILL_DIR/SKILL.md" \
  && pass "SKILL.md references ask_question" \
  || fail "SKILL.md missing ask_question"

ORCH_OUT=$(bash "$SKILL_DIR/scripts/orchestrate.sh" classify "优化模型准确率")
assert_eq "optimize-metric" "$ORCH_OUT" "bundled orchestrate.sh classifies Chinese algorithm goal"

printf '\n--- antigravity-plugin: hook runtime contracts ---\n'

TMP_WS=$(mktemp -d /tmp/agy-hook-ws-XXXXXX)
mkdir -p "$TMP_WS/autoresearch/loop-261130-0001"
printf '# metric_direction: higher_is_better\niteration\ttimestamp\tcommit\tmetric\tdelta\tguard\tguard-metric\tstatus\tdescription\n0\t2026-11-30T00:00:00Z\tabc1234\t0.81\t0.0\tpass\t-\tbaseline\tinitial\n' \
  > "$TMP_WS/autoresearch/loop-261130-0001/loop-results.tsv"

TMP_INACTIVE=$(mktemp -d /tmp/agy-hook-idle-XXXXXX)

run_hook() {
  local hook="$1"
  local json="$2"
  (cd "$PLUGIN_DIR" && printf '%s' "$json" | node "./hooks/$hook")
}

# 1. dangerous-cmd-block: blocks rm -rf during active run, allows force-with-lease, allows when idle
OUT=$(run_hook "dangerous-cmd-block.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"rm -rf ./tmp\"}}}")
assert_contains '"decision":"deny"' "$OUT" "dangerous-cmd-block: denies rm -rf in active run"

OUT=$(run_hook "dangerous-cmd-block.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"git push --force-with-lease\"}}}")
assert_eq '{"decision":"allow"}' "$OUT" "dangerous-cmd-block: allows --force-with-lease"

OUT=$(run_hook "dangerous-cmd-block.cjs" "{\"cwd\":\"$TMP_INACTIVE\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"rm -rf ./tmp\"}}}")
assert_eq '{"decision":"allow"}' "$OUT" "dangerous-cmd-block: allows when no active run"

OUT=$(run_hook "dangerous-cmd-block.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"rm -rf .autoresearch-worktrees/rsi-1/explorer-1/tmp_cache\"}}}")
assert_eq '{"decision":"allow"}' "$OUT" "dangerous-cmd-block: allows literal rm -rf inside .autoresearch-worktrees"

OUT=$(run_hook "dangerous-cmd-block.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"git -C .autoresearch-worktrees/rsi-1/explorer-1 reset --hard abc123\"}}}")
assert_eq '{"decision":"allow"}' "$OUT" "dangerous-cmd-block: allows git -C worktree reset --hard"

OUT=$(run_hook "dangerous-cmd-block.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"git branch -D rsi-cand-c001 ar-tmp-1\"}}}")
assert_eq '{"decision":"allow"}' "$OUT" "dangerous-cmd-block: allows git branch -D on temporary candidate branches"

OUT=$(run_hook "dangerous-cmd-block.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"rm -rf .autoresearch-worktrees\"}}}")
assert_contains '"decision":"deny"' "$OUT" "dangerous-cmd-block: still denies rm -rf .autoresearch-worktrees root"

OUT=$(run_hook "dangerous-cmd-block.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"rm -rf .autoresearch-worktrees/../src\"}}}")
assert_contains '"decision":"deny"' "$OUT" "dangerous-cmd-block: still denies traversal out of .autoresearch-worktrees"

OUT=$(run_hook "dangerous-cmd-block.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"git branch -D rsi-cand-c001 main\"}}}")
assert_contains '"decision":"deny"' "$OUT" "dangerous-cmd-block: still denies mixed temp and main branch deletion"

# 2. privacy-block: asks on .env, allows .env.example, asks on cat .env
OUT=$(run_hook "privacy-block.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"read_file\",\"args\":{\"Path\":\"$TMP_WS/.env\"}}}")
assert_contains '"decision":"ask"' "$OUT" "privacy-block: asks on .env read"

OUT=$(run_hook "privacy-block.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"read_file\",\"args\":{\"Path\":\"$TMP_WS/.env.example\"}}}")
assert_eq '{"decision":"allow"}' "$OUT" "privacy-block: allows .env.example"

OUT=$(run_hook "privacy-block.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"cat .env.production\"}}}")
assert_contains '"decision":"ask"' "$OUT" "privacy-block: asks on cat .env.production"

# 3. eval-guard: asks on holdout edits during active run, allows regular source edit, allows when idle
OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"edit_file\",\"args\":{\"Path\":\"$TMP_WS/data/holdout_eval.jsonl\"}}}")
assert_contains '"decision":"ask"' "$OUT" "eval-guard: asks on holdout file edit in active run"

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$TMP_WS\",\"toolCall\":{\"name\":\"edit_file\",\"args\":{\"Path\":\"$TMP_WS/src/ranker.py\"}}}")
assert_eq '{"decision":"allow"}' "$OUT" "eval-guard: allows non-holdout file edit"

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$TMP_INACTIVE\",\"toolCall\":{\"name\":\"edit_file\",\"args\":{\"Path\":\"$TMP_INACTIVE/data/holdout_eval.jsonl\"}}}")
assert_eq '{"decision":"allow"}' "$OUT" "eval-guard: allows when no active run"

# 3b. eval-guard + agy-hook-utils: linked-worktree guardrail enforcement
TMP_WT_REPO=$(mktemp -d /tmp/agy-hook-wt-XXXXXX)
mkdir -p "$TMP_WT_REPO/src" "$TMP_WT_REPO/eval" "$TMP_WT_REPO/holdout"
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
  --goal "Linked worktree hook test" \
  --scope "src/**" \
  --metric score \
  --verify "node eval/verify.mjs" \
  --holdout "holdout/**" >/dev/null)

WT_WORKER="$TMP_WT_REPO/.autoresearch-worktrees/rsi-wt1/explorer-1"
mkdir -p "$(dirname "$WT_WORKER")"
git -C "$TMP_WT_REPO" worktree add -q --detach "$WT_WORKER" HEAD

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$WT_WORKER\",\"toolCall\":{\"name\":\"read_file\",\"args\":{\"Path\":\"$WT_WORKER/holdout/sealed.json\"}}}")
assert_contains '"decision":"deny"' "$OUT" "eval-guard linked-worktree: denies read_file on holdout"

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$WT_WORKER\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$WT_WORKER/eval/verify.mjs\"}}}")
assert_contains '"decision":"deny"' "$OUT" "eval-guard linked-worktree: denies write_file on pinned verifier"

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$WT_WORKER\",\"toolCall\":{\"name\":\"edit_file\",\"args\":{\"Path\":\"$WT_WORKER/README.md\"}}}")
assert_contains '"decision":"ask"' "$OUT" "eval-guard linked-worktree: asks on write outside scope"

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$WT_WORKER\",\"toolCall\":{\"name\":\"edit_file\",\"args\":{\"Path\":\"$WT_WORKER/src/mod.json\"}}}")
assert_eq '{"decision":"allow"}' "$OUT" "eval-guard linked-worktree: allows write inside scope"

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$WT_WORKER\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$TMP_WT_REPO/autoresearch/rsi-wt1/swarm-state.json\"}}}")
assert_contains '"decision":"deny"' "$OUT" "eval-guard linked-worktree: denies write to swarm-state.json"

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$WT_WORKER\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$TMP_WT_REPO/autoresearch/rsi-wt1/swarm-board.jsonl\"}}}")
assert_contains '"decision":"deny"' "$OUT" "eval-guard linked-worktree: denies write to swarm-board.jsonl"

# Worktree-initialized RSI run sets origin_repo_root: LEARNINGS.md allowed, holdout/sim denied
TMP_ORIGIN_REPO=$(mktemp -d /tmp/agy-hook-origin-XXXXXX)
mkdir -p "$TMP_ORIGIN_REPO/src" "$TMP_ORIGIN_REPO/eval" "$TMP_ORIGIN_REPO/holdout" "$TMP_ORIGIN_REPO/autoresearch/sim"
git -C "$TMP_ORIGIN_REPO" init -q
git -C "$TMP_ORIGIN_REPO" config user.email "hook-test@example.com"
git -C "$TMP_ORIGIN_REPO" config user.name "Hook Test"
printf '{"score":0.5}\n' > "$TMP_ORIGIN_REPO/src/mod.json"
printf 'console.log(JSON.stringify({metric:0.5,guard_passed:true}));\n' > "$TMP_ORIGIN_REPO/eval/verify.mjs"
printf '{"secret":true}\n' > "$TMP_ORIGIN_REPO/holdout/sealed.json"
git -C "$TMP_ORIGIN_REPO" add -A
git -C "$TMP_ORIGIN_REPO" commit -q -m "init"
TMP_OWN_WT=$(mktemp -d /tmp/agy-hook-ownwt-XXXXXX)
rmdir "$TMP_OWN_WT"
git -C "$TMP_ORIGIN_REPO" worktree add -q -b agy-own-wt "$TMP_OWN_WT" HEAD
(cd "$TMP_OWN_WT" && node "$REPO_ROOT/scripts/rsi-gate.mjs" init \
  --run-dir autoresearch/rsi-wt-own \
  --goal "Worktree-origin LEARNINGS test" \
  --scope "src/**" \
  --metric score \
  --verify "node eval/verify.mjs" \
  --holdout "holdout/**" >/dev/null)

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$TMP_OWN_WT\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$TMP_ORIGIN_REPO/autoresearch/LEARNINGS.md\"}}}")
assert_eq '{"decision":"allow"}' "$OUT" "eval-guard origin_repo_root: allows write_file to origin autoresearch/LEARNINGS.md"

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$TMP_OWN_WT\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$TMP_ORIGIN_REPO/autoresearch/playbook.md\"}}}")
assert_eq '{"decision":"allow"}' "$OUT" "eval-guard origin_repo_root: allows write_file to origin autoresearch/playbook.md"

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$TMP_OWN_WT\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$TMP_ORIGIN_REPO/autoresearch/rsi-wt-own/stepping-stones.json\"}}}")
assert_contains '"decision":"deny"' "$OUT" "eval-guard: denies write_file to stepping-stones.json"

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$TMP_OWN_WT\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$TMP_ORIGIN_REPO/autoresearch/rsi-wt-own/research-charter.md\"}}}")
assert_contains '"decision":"deny"' "$OUT" "eval-guard: denies write_file to research-charter.md"

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$TMP_OWN_WT\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$TMP_ORIGIN_REPO/holdout/sealed.json\"}}}")
assert_contains '"decision":"deny"' "$OUT" "eval-guard origin_repo_root: denies write_file to origin holdout"

OUT=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$TMP_OWN_WT\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$TMP_ORIGIN_REPO/autoresearch/sim/mod.json\"}}}")
assert_contains '"decision":"deny"' "$OUT" "eval-guard origin_repo_root: denies write_file to origin autoresearch/sim/"

git -C "$TMP_ORIGIN_REPO" worktree remove --force "$TMP_OWN_WT" >/dev/null 2>&1 || true
rm -rf "$TMP_ORIGIN_REPO" "$TMP_OWN_WT"

git -C "$TMP_WT_REPO" worktree remove --force "$WT_WORKER" >/dev/null 2>&1 || true
rm -rf "$TMP_WT_REPO"

# 4. iteration-context: injects systemMessage when active (dynamic TSV header), noop when idle, fail-open on bad JSON
OUT=$(run_hook "iteration-context.cjs" "{\"cwd\":\"$TMP_WS\",\"invocationNum\":2}")
assert_contains 'injectSteps.*autoresearch active.*last_iter=0 metric=0.81 status=baseline' "$OUT" "iteration-context: injects active loop context"

TMP_IMP=$(mktemp -d /tmp/agy-hook-imp-XXXXXX)
mkdir -p "$TMP_IMP/autoresearch/improve-261130-0001"
printf '# metric_direction: higher_is_better\niteration\ttimestamp\tcategory\tresearch_question\tstatus\tsource\tinsight_problem\tinsight_mechanism\tconfidence\tclassification\n9\t2026-11-30T00:00:00Z\tMarket trends\tHow do agents close loops?\tfound\tweb\tprob\tmech\tHIGH\tnew\n' \
  > "$TMP_IMP/autoresearch/improve-261130-0001/improve-results.tsv"
OUT=$(run_hook "iteration-context.cjs" "{\"cwd\":\"$TMP_IMP\",\"invocationNum\":2}")
assert_contains 'last_iter=9 status=found category=Market trends' "$OUT" "N2: iteration-context parses improve-results.tsv by header"
if printf '%s' "$OUT" | grep -q 'metric='; then
  fail "N2: improve-results.tsv must not emit metric="
else
  pass "N2: improve-results.tsv omits metric="
fi

TMP_RSN=$(mktemp -d /tmp/agy-hook-rsn-XXXXXX)
mkdir -p "$TMP_RSN/autoresearch/reason-261130-0001"
printf 'round\ttimestamp\tcandidate_label\tjudge_verdict\tconvergence_count\tdescription\n1\t2026-11-30T00:00:00Z\tCandidate-AB\twinner\t1\thybrid\n' \
  > "$TMP_RSN/autoresearch/reason-261130-0001/reason-results.tsv"
OUT=$(run_hook "iteration-context.cjs" "{\"cwd\":\"$TMP_RSN\",\"invocationNum\":2}")
assert_contains 'last_iter=1 status=winner' "$OUT" "N2: iteration-context parses reason-results.tsv round/judge_verdict"

printf '{"status":"IN_PROGRESS"}\n' > "$TMP_RSN/autoresearch/reason-261130-0001/handoff.json"
OUT=$(AR_DISABLE_DEDUP=1 run_hook "iteration-context.cjs" "{\"cwd\":\"$TMP_RSN\",\"invocationNum\":2}")
assert_contains 'last_iter=1 status=winner' "$OUT" "iteration-context: non-terminal handoff.json keeps non-RSI run active"
OUT=$(run_hook "dangerous-cmd-block.cjs" "{\"cwd\":\"$TMP_RSN\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"git push --force\"}}}")
assert_contains '"decision":"deny"' "$OUT" "dangerous-cmd-block: non-terminal handoff.json keeps non-RSI run active"

printf '{"status":"CONVERGED_NO_BLOCKING"}\n' > "$TMP_RSN/autoresearch/reason-261130-0001/handoff.json"
OUT=$(AR_DISABLE_DEDUP=1 run_hook "iteration-context.cjs" "{\"cwd\":\"$TMP_RSN\",\"invocationNum\":2}")
assert_eq "{}" "$OUT" "iteration-context: terminal handoff.json deactivates non-RSI run"

OUT=$(run_hook "dangerous-cmd-block.cjs" "{\"cwd\":\"$TMP_RSN\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"git push --force\"}}}")
assert_eq '{"decision":"allow"}' "$OUT" "dangerous-cmd-block: terminal handoff.json deactivates non-RSI run"

rm -rf "$TMP_IMP" "$TMP_RSN"

OUT=$(run_hook "iteration-context.cjs" "{\"cwd\":\"$TMP_INACTIVE\",\"invocationNum\":2}")
assert_eq "{}" "$OUT" "iteration-context: noop when no active run"

OUT=$(run_hook "dangerous-cmd-block.cjs" "not-json")
assert_eq '{"decision":"allow"}' "$OUT" "PreToolUse hooks fail-open with decision=allow on malformed stdin"

OUT=$(run_hook "iteration-context.cjs" "not-json")
assert_eq "{}" "$OUT" "PreInvocation hooks fail-open with {} on malformed stdin"

rm -rf "$TMP_WS" "$TMP_INACTIVE"

printf '\n--- scripts: eval-tsv.mjs, blind-judge.mjs, and score-regression.sh ---\n'

TMP_SCRIPTS=$(mktemp -d /tmp/agy-scripts-XXXXXX)
cat > "$TMP_SCRIPTS/base.tsv" <<'EOF'
# metric_direction: higher_is_better
iteration	timestamp	commit	metric	delta	guard	guard-metric	status	description
0	2026-11-30T00:00:00Z	a1	0.70	0.0	pass	-	baseline	initial
1	2026-11-30T00:01:00Z	a2	0.72	0.02	pass	-	keep	tune top-k
2	2026-11-30T00:02:00Z	-	0.71	-0.01	pass	-	discard	bad threshold
3	2026-11-30T00:03:00Z	-	0.71	-0.01	pass	-	discard	another miss
4	2026-11-30T00:04:00Z	-	0.72	0.00	pass	-	discard	flat
EOF

cat > "$TMP_SCRIPTS/cand.tsv" <<'EOF'
# metric_direction: higher_is_better
iteration	timestamp	commit	metric	delta	guard	guard-metric	status	description
0	2026-11-30T00:00:00Z	b1	0.70	0.0	pass	-	baseline	initial
1	2026-11-30T00:01:00Z	b2	0.82	0.12	pass	-	keep	hybrid reranker
2	2026-11-30T00:02:00Z	b3	0.84	0.02	pass	-	keep	query expansion
EOF

cat > "$TMP_SCRIPTS/noisy_tie.tsv" <<'EOF'
# metric_direction: higher_is_better
iteration	timestamp	commit	metric	delta	guard	guard-metric	status	description
0	2026-11-30T00:00:00Z	c1	0.70	0.0	pass	-	baseline	initial
1	2026-11-30T00:01:00Z	-	0.725	0.025	pass	-	discard-noise	noisy spike
EOF

EVAL_JSON=$(node "$SKILL_DIR/scripts/eval-tsv.mjs" analyze "$TMP_SCRIPTS/base.tsv" --format json)
node -e '
const d = JSON.parse(process.argv[1]);
if (d.best_metric !== 0.72 || d.keep_rate !== 25 || d.plateau_detected !== true) process.exit(1);
' "$EVAL_JSON" && pass "eval-tsv.mjs analyze: best=0.72, keep_rate=25%, plateau=true" || fail "eval-tsv.mjs analyze failed"

CMP_BETTER=$(node "$SKILL_DIR/scripts/eval-tsv.mjs" compare "$TMP_SCRIPTS/base.tsv" "$TMP_SCRIPTS/cand.tsv" --format json)
node -e '
const d = JSON.parse(process.argv[1]);
if (d.verdict !== "BETTER" || d.best_improvement_over_baseline <= 0.11) process.exit(1);
' "$CMP_BETTER" && pass "eval-tsv.mjs compare: cand beats base → BETTER" || fail "eval-tsv.mjs compare BETTER failed"

CMP_NOISE=$(node "$SKILL_DIR/scripts/eval-tsv.mjs" compare "$TMP_SCRIPTS/base.tsv" "$TMP_SCRIPTS/noisy_tie.tsv" --format json)
node -e '
const d = JSON.parse(process.argv[1]);
if (d.verdict !== "TIE_OR_NOISE") process.exit(1);
' "$CMP_NOISE" && pass "eval-tsv.mjs compare: small noisy diff → TIE_OR_NOISE" || fail "eval-tsv.mjs compare TIE_OR_NOISE failed"

MISS_EVAL_CODE=0
node "$SKILL_DIR/scripts/eval-tsv.mjs" analyze "$TMP_SCRIPTS/missing.tsv" >/dev/null 2>&1 || MISS_EVAL_CODE=$?
assert_eq 2 "$MISS_EVAL_CODE" "eval-tsv.mjs missing file → exit 2"

cat > "$TMP_SCRIPTS/candidates.json" <<'EOF'
{
  "Candidate-A": "Approach A",
  "Candidate-B": "Approach B",
  "Candidate-AB": "Synthesized AB"
}
EOF

node "$SKILL_DIR/scripts/blind-judge.mjs" prepare "$TMP_SCRIPTS/candidates.json" --seed 42 > "$TMP_SCRIPTS/prep.json"
node -e '
const fs = require("fs");
const prep = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const vals = Object.values(prep.mapping).sort();
if (JSON.stringify(vals) !== JSON.stringify(["Candidate-A", "Candidate-AB", "Candidate-B"])) process.exit(1);
const abLabel = Object.keys(prep.mapping).find((k) => prep.mapping[k] === "Candidate-AB");
const aLabel = Object.keys(prep.mapping).find((k) => prep.mapping[k] === "Candidate-A");
const bLabel = Object.keys(prep.mapping).find((k) => prep.mapping[k] === "Candidate-B");
fs.writeFileSync(process.argv[2], JSON.stringify([
  { judge: 1, winner: abLabel, ranking: [abLabel, aLabel, bLabel] },
  { judge: 2, winner: aLabel, ranking: [aLabel, abLabel, bLabel] },
  { judge: 3, winner: bLabel, ranking: [bLabel, aLabel, abLabel] }
]));
' "$TMP_SCRIPTS/prep.json" "$TMP_SCRIPTS/votes.json" \
  && pass "blind-judge.mjs prepare produces full randomized bijection" \
  || fail "blind-judge.mjs prepare failed"

TALLY_OUT=$(node "$SKILL_DIR/scripts/blind-judge.mjs" tally "$TMP_SCRIPTS/prep.json" "$TMP_SCRIPTS/votes.json")
node -e '
const d = JSON.parse(process.argv[1]);
if (d.winner !== "Candidate-AB" || d.tie !== true || d.tie_broken !== "synthesized") process.exit(1);
' "$TALLY_OUT" && pass "blind-judge.mjs tally de-anonymizes and breaks ties in favor of Candidate-AB" || fail "blind-judge.mjs tally failed"

cat > "$TMP_SCRIPTS/hard-only.tsv" <<'EOF'
# metric_direction: higher_is_better
iteration	timestamp	dimension	axis	tier	classification	baseline	candidate	delta	regressed	subscore	severity	status	file_line	description
1	2026-11-30T00:00:00Z	functional	diff	HARD	regression-eligible	pass	pass	0	false	100	none	green	-	all unit tests pass
EOF

HARD_ONLY_OUT=$(bash "$SKILL_DIR/scripts/score-regression.sh" verdict "$TMP_SCRIPTS/hard-only.tsv" 2>/dev/null)
assert_contains "VERDICT: STABLE" "$HARD_ONLY_OUT" "score-regression.sh HARD-only verdict stays STABLE"
assert_contains "score=N/A" "$HARD_ONLY_OUT" "score-regression.sh HARD-only reports score=N/A"
assert_contains "score_basis=hard-only" "$HARD_ONLY_OUT" "score-regression.sh HARD-only reports score_basis=hard-only"

printf '\n--- M1 & M4: fork-select.mjs, workflow templates, and learnings.mjs ---\n'

PLAN_SMALL=$(node "$SKILL_DIR/scripts/fork-select.mjs" plan-branches --iterations 12)
node -e '
const d = JSON.parse(process.argv[1]);
if (d.forks !== 2 || d.branch_budget !== 2 || d.total_round_iterations > 4 || d.execution_mode !== "parallel") process.exit(1);
' "$PLAN_SMALL" && pass "M1: fork-select plan-branches caps small N=12 to K=2, budget=2" || fail "M1: plan-branches small N failed"

PLAN_SHARED=$(node "$SKILL_DIR/scripts/fork-select.mjs" plan-branches --iterations 25 --shared-resource)
node -e '
const d = JSON.parse(process.argv[1]);
if (d.forks !== 2 || d.execution_mode !== "pipeline") process.exit(1);
' "$PLAN_SHARED" && pass "M1: fork-select plan-branches switches to pipeline when --shared-resource" || fail "M1: plan-branches shared-resource failed"

cat > "$TMP_SCRIPTS/fork-res.json" <<'EOF'
[
  {"branch_id": "fork-1", "kind": "random", "status": "ok", "best_metric": 0.80, "best_sha": "aaa111", "kept_commits": ["aaa111"]},
  {"branch_id": "fork-2", "kind": "guided", "status": "crash", "best_metric": null, "best_sha": null, "kept_commits": []}
]
EOF
SEL_TIE=$(node "$SKILL_DIR/scripts/fork-select.mjs" select "$TMP_SCRIPTS/fork-res.json" --incumbent 0.80 --direction higher_is_better)
node -e '
const d = JSON.parse(process.argv[1]);
if (d.winner !== "fork-1" || d.beat_incumbent !== false || d.adopt_commits !== true || d.handover_winner !== true) process.exit(1);
' "$SEL_TIE" && pass "M1: fork-select elects fresh branch on tie and ignores crashed sibling" || fail "M1: select tie failed"

cat > "$TMP_SCRIPTS/fork-crash.json" <<'EOF'
[
  {"branch_id": "fork-1", "kind": "random", "status": "error", "best_metric": null}
]
EOF
SEL_CRASH=$(node "$SKILL_DIR/scripts/fork-select.mjs" select "$TMP_SCRIPTS/fork-crash.json" --incumbent 0.80)
node -e '
const d = JSON.parse(process.argv[1]);
if (d.winner !== null || d.all_failed !== true) process.exit(1);
' "$SEL_CRASH" && pass "M1: fork-select handles all-crash gracefully" || fail "M1: select all-crash failed"

cat > "$TMP_SCRIPTS/seeds-ok.json" <<'EOF'
[{"seed": 42, "metric": 0.85}, {"seed": 123, "metric": 0.86}, {"seed": 2026, "metric": 0.85}]
EOF
CONF_OK=$(node "$SKILL_DIR/scripts/fork-select.mjs" confirm-seeds "$TMP_SCRIPTS/seeds-ok.json" --incumbent 0.80 --min-delta 0.02)
node -e '
const d = JSON.parse(process.argv[1]);
if (d.verdict !== "CONFIRMED") process.exit(1);
' "$CONF_OK" && pass "M1: fork-select confirm-seeds CONFIRMED when mean_delta >= 1.5*std & min-delta" || fail "M1: confirm-seeds OK failed"

cat > "$TMP_SCRIPTS/seeds-noise.json" <<'EOF'
[{"seed": 42, "metric": 0.90}, {"seed": 123, "metric": 0.72}, {"seed": 2026, "metric": 0.81}]
EOF
CONF_NOISE=$(node "$SKILL_DIR/scripts/fork-select.mjs" confirm-seeds "$TMP_SCRIPTS/seeds-noise.json" --incumbent 0.80)
node -e '
const d = JSON.parse(process.argv[1]);
if (d.verdict !== "DISCARD_NOISE") process.exit(1);
' "$CONF_NOISE" && pass "M1: fork-select confirm-seeds rejects high-variance gain as DISCARD_NOISE" || fail "M1: confirm-seeds noise failed"

for wf in fork-and-flush.py multi-seed-confirm.py; do
  grep -q "await parallel" "$SKILL_DIR/workflows/$wf" \
    && grep -q "await pipeline" "$SKILL_DIR/workflows/$wf" \
    && grep -q "except Exception" "$SKILL_DIR/workflows/$wf" \
    && pass "M1: workflow $wf enforces parallel/pipeline fallback and branch fault isolation" \
    || fail "M1: workflow $wf missing isolation or parallel/pipeline contract"
done

Q_EMPTY=$(node "$SKILL_DIR/scripts/learnings.mjs" query "$TMP_SCRIPTS/LEARNINGS.md" --query "reranker")
node -e 'const d = JSON.parse(process.argv[1]); if (d.total !== 0) process.exit(1);' "$Q_EMPTY" \
  && pass "M4: learnings.mjs query on missing file exits 0 with total=0" || fail "M4: learnings query missing failed"

APP1=$(node "$SKILL_DIR/scripts/learnings.mjs" append "$TMP_SCRIPTS/LEARNINGS.md" --type VALIDATED --source loop-261130-01 --summary "Hybrid BM25+reranker improved recall by +8%")
APP_DUP=$(node "$SKILL_DIR/scripts/learnings.mjs" append "$TMP_SCRIPTS/LEARNINGS.md" --type VALIDATED --source loop-261130-02 --summary "hybrid bm25+reranker improved recall by +8%")
APP2=$(node "$SKILL_DIR/scripts/learnings.mjs" append "$TMP_SCRIPTS/LEARNINGS.md" --type DEAD_END --source loop-261130-03 --summary "Increasing chunk size to 4096 hurt latency without recall gain")
Q_HIT=$(node "$SKILL_DIR/scripts/learnings.mjs" query "$TMP_SCRIPTS/LEARNINGS.md" --query "reranker recall" --limit 1)
node -e '
const a1 = JSON.parse(process.argv[1]);
const ad = JSON.parse(process.argv[2]);
const a2 = JSON.parse(process.argv[3]);
const q = JSON.parse(process.argv[4]);
if (a1.status !== "appended" || ad.status !== "duplicate" || a2.total !== 2) process.exit(1);
if (q.matched !== 1 || !q.entries[0].summary.includes("BM25+reranker")) process.exit(1);
' "$APP1" "$APP_DUP" "$APP2" "$Q_HIT" \
  && pass "M4: learnings.mjs append, deduplication, and keyword-ranked query work" \
  || fail "M4: learnings.mjs append/query failed"

# Antigravity RSI + Swarm Protocol flow & authorization checks
grep -q 'references/swarm-protocol.md' "$SKILL_DIR/rsi.md" \
  && head -n 12 "$SKILL_DIR/rsi.md" | grep -q 'references/swarm-protocol.md' \
  && pass "antigravity rsi.md includes references/swarm-protocol.md in upfront read directive" \
  || fail "antigravity rsi.md missing upfront references/swarm-protocol.md directive"

node -e '
const fs = require("fs");
const rsi = fs.readFileSync(process.argv[1], "utf8");
const i20 = rsi.indexOf("### Phase 2.0: Execution Mode Decision Gate");
const i2a = rsi.indexOf("### Phase 2A: Mode A-RSI Swarm");
const i2b = rsi.indexOf("### Phase 2B: Sequential RSI Loop");
if (i20 < 0 || i2a < 0 || i2b < 0 || !(i20 < i2a && i2a < i2b)) process.exit(1);
if (!rsi.includes("Iterations <= 8") || !rsi.includes("Multi-Track")) process.exit(1);
' "$SKILL_DIR/rsi.md" \
  && pass "antigravity rsi.md places Phase 2.0 -> Phase 2A before Phase 2B with single-file <=8 & Multi-Track rules" \
  || fail "antigravity rsi.md Phase 2 ordering or Auto-Scale/Multi-Track rules missing"

grep -q 'Explicit Skill Authorization' "$SKILL_DIR/references/swarm-protocol.md" \
  && grep -q 'Multi-Track / Multi-Milestone Parallelism' "$SKILL_DIR/references/swarm-protocol.md" \
  && pass "antigravity swarm-protocol.md includes Explicit Skill Authorization and Multi-Track Parallelism" \
  || fail "antigravity swarm-protocol.md missing Explicit Skill Authorization or Multi-Track Parallelism"

# v3 checks: discover.md, new references, non-swarm wildcard isolation, 9-point critic, and pivot hook alert
[[ -f "$SKILL_DIR/discover.md" ]] \
  && grep -q 'Propose–Probe–Compose' "$SKILL_DIR/discover.md" \
  && grep -q 'SCOPE_EXHAUSTED' "$SKILL_DIR/discover.md" \
  && pass "antigravity discover.md exists with Oracle headroom and Propose-Probe-Compose" \
  || fail "antigravity discover.md missing or incomplete"

[[ -f "$SKILL_DIR/references/staged-research-protocol.md" ]] \
  && [[ -f "$SKILL_DIR/references/evolution-archive-protocol.md" ]] \
  && [[ -f "$SKILL_DIR/references/research-charter-protocol.md" ]] \
  && pass "antigravity bundles staged-research-protocol.md, evolution-archive-protocol.md, and research-charter-protocol.md" \
  || fail "antigravity missing v3 protocol references"

! grep -q 'AskUserQuestion\|WebSearch' "$SKILL_DIR/references/research-charter-protocol.md" \
  && grep -q 'ask_question' "$SKILL_DIR/references/research-charter-protocol.md" \
  && grep -q 'search_web' "$SKILL_DIR/references/research-charter-protocol.md" \
  && pass "antigravity research-charter-protocol.md adapts ask_question and search_web" \
  || fail "antigravity research-charter-protocol.md tool adaptation failed"

grep -q 'research-charter-protocol.md' "$SKILL_DIR/discover.md" \
  && grep -q 'research-charter-protocol.md' "$SKILL_DIR/references/orchestrator-routing.md" \
  && pass "antigravity discover.md and orchestrator-routing.md wire Phase -1 Research Charter" \
  || fail "antigravity missing Research Charter wiring"

[[ "$(wc -l < "$SKILL_DIR/SKILL.md" | tr -d ' ')" -le 135 ]] \
  && pass "antigravity SKILL.md stays concise (<= 135 lines)" \
  || fail "antigravity SKILL.md exceeded 135 lines"

grep -q 'research-charter.md' "$SKILL_DIR/workflows/rsi-critic.py" \
  && pass "antigravity rsi-critic.py loads research-charter.md" \
  || fail "antigravity rsi-critic.py missing research-charter.md support"

grep -q 'Flushed Wildcard Isolation' "$SKILL_DIR/references/swarm-protocol.md" \
  && grep -q 'discard-local' "$SKILL_DIR/references/swarm-protocol.md" \
  && pass "antigravity swarm-protocol.md enforces non-swarm wildcard isolation and discard-local" \
  || fail "antigravity swarm-protocol.md missing non-swarm wildcard isolation or discard-local"

grep -q 'attribution_evidence_verified' "$SKILL_DIR/workflows/rsi-critic.py" \
  && grep -q 'structural_baseline_checked' "$SKILL_DIR/workflows/rsi-critic.py" \
  && grep -q 'multi_lever_ablation_verified' "$SKILL_DIR/workflows/rsi-critic.py" \
  && grep -q 'report_path' "$SKILL_DIR/workflows/rsi-critic.py" \
  && pass "antigravity rsi-critic.py includes 10-point epistemic & multi-lever checks and report_path audit" \
  || fail "antigravity rsi-critic.py missing 10-point checks or report_path audit"

grep -q 'probe_to_prod_gaps' "$SKILL_DIR/discover.md" \
  && grep -q 'user_approved_launch' "$SKILL_DIR/discover.md" \
  && grep -q 'Scope Anchor' "$SKILL_DIR/reason.md" \
  && grep -q 'material_upgrade' "$SKILL_DIR/reason.md" \
  && grep -q 'user_approved_launch' "$SKILL_DIR/rsi.md" \
  && grep -q 'multi_lever_ablation_verified' "$SKILL_DIR/rsi.md" \
  && ! grep -q 'AskUserQuestion\|WebSearch' "$SKILL_DIR/discover.md" \
  && ! grep -q 'AskUserQuestion\|WebSearch' "$SKILL_DIR/reason.md" \
  && ! grep -q 'AskUserQuestion\|WebSearch' "$SKILL_DIR/rsi.md" \
  && pass "antigravity discover/reason/rsi include P0-P1 gates and clean tool adaptation" \
  || fail "antigravity discover/reason/rsi missing P0-P1 gates or tool adaptation leaked"

TMP_V3_AGY=$(mktemp -d /tmp/agy-hook-v3-XXXXXX)
mkdir -p "$TMP_V3_AGY/autoresearch/rsi-v3"
printf '{"run_dir":"autoresearch/rsi-v3","repo_root":"%s","status":"active","execution_mode":"swarm","scope":["src/**"]}\n' "$TMP_V3_AGY" > "$TMP_V3_AGY/autoresearch/rsi-v3/rsi-manifest.json"
touch "$TMP_V3_AGY/autoresearch/rsi-v3/.ar-active"
printf 'iteration\tstatus\tmetric\n0\tbaseline\t0.5\n' > "$TMP_V3_AGY/autoresearch/rsi-v3/rsi-results.tsv"
printf '{"status":"active","probes_used":5,"probe_budget":12,"local_discard_streak":5,"pivot_after":5}\n' > "$TMP_V3_AGY/autoresearch/rsi-v3/swarm-state.json"
printf '{"stones":[{"sha":"abc"}]}\n' > "$TMP_V3_AGY/autoresearch/rsi-v3/stepping-stones.json"
OUT=$(run_hook "iteration-context.cjs" "{\"cwd\":\"$TMP_V3_AGY\",\"invocationNum\":2}")
assert_contains 'probes=5/12.*local_discard_streak=5.*ACTION=PIVOT_RECOMMENDED.*stepping_stones=1' "$OUT" "agy iteration-context injects probes, local_discard_streak, PIVOT_RECOMMENDED, and stepping_stones"
rm -rf "$TMP_V3_AGY"

[[ -f "$SKILL_DIR/references/domain-anti-goodhart.md" ]] \
  && grep -q 'Quant' "$SKILL_DIR/references/domain-anti-goodhart.md" \
  && grep -q 'CV' "$SKILL_DIR/references/domain-anti-goodhart.md" \
  && pass "antigravity bundles references/domain-anti-goodhart.md" \
  || fail "antigravity missing references/domain-anti-goodhart.md"

grep -q '\-\-audit-runs' "$SKILL_DIR/evals.md" \
  && ! grep -q 'AskUserQuestion\|WebSearch' "$SKILL_DIR/evals.md" \
  && pass "antigravity evals.md includes --audit-runs without AskUserQuestion leak" \
  || fail "antigravity evals.md missing --audit-runs or leaked AskUserQuestion"

grep -q 'Counter-Prior-First' "$SKILL_DIR/improve.md" \
  && grep -q 'USER_INTERRUPT' "$SKILL_DIR/improve.md" \
  && grep -q 'grounded_constraints' "$SKILL_DIR/reason.md" \
  && grep -q 'experiment_seed' "$SKILL_DIR/reason.md" \
  && grep -q 'Sub-Lane A' "$SKILL_DIR/references/orchestrator-routing.md" \
  && grep -q 'Bounded Compact Charter' "$SKILL_DIR/references/research-charter-protocol.md" \
  && grep -q 'search_web' "$SKILL_DIR/references/research-charter-protocol.md" \
  && ! grep -q 'AskUserQuestion\|WebSearch' "$SKILL_DIR/improve.md" "$SKILL_DIR/reason.md" "$SKILL_DIR/references/orchestrator-routing.md" "$SKILL_DIR/references/research-charter-protocol.md" \
  && pass "antigravity bundles lightweight product-decision lane cleanly without tool-name leaks" \
  || fail "antigravity lightweight product-decision lane missing markers or leaked tool names"

# v4 Antigravity run_command eval-guard parity + eval-tsv 10-col Confirm drift checks
node -e '
const fs = require("fs");
const h = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const runGroup = (h["autoresearch-guardrails"]?.PreToolUse || []).find(g => g.matcher === "run_command");
const ok = Boolean(runGroup && (runGroup.hooks || []).some(hk => String(hk.command || "").includes("eval-guard.cjs")));
process.exit(ok ? 0 : 1);
' "$PLUGIN_DIR/hooks.json" \
  && pass "antigravity hooks.json wires eval-guard.cjs under run_command" \
  || fail "antigravity hooks.json missing eval-guard.cjs under run_command"

AGY_BASH_WS=$(mktemp -d /tmp/agy-bash-XXXXXX)
mkdir -p "$AGY_BASH_WS/src" "$AGY_BASH_WS/eval" "$AGY_BASH_WS/holdout" "$AGY_BASH_WS/autoresearch/rsi-ab"
printf '{"score":0.5}\n' > "$AGY_BASH_WS/src/mod.json"
printf '{"secret":true}\n' > "$AGY_BASH_WS/holdout/sealed.json"
printf 'iteration\tstatus\tmetric\n0\tbaseline\t0.5\n' > "$AGY_BASH_WS/autoresearch/rsi-ab/rsi-results.tsv"
touch "$AGY_BASH_WS/autoresearch/rsi-ab/.ar-active"
printf '{"run_dir":"autoresearch/rsi-ab","repo_root":"%s","status":"active","scope":["src/**"],"protected_hashes":{},"holdout_patterns":["holdout/**"],"verify_cmd":"python3 eval/score.py < eval_set/dev.jsonl"}\n' "$AGY_BASH_WS" \
  > "$AGY_BASH_WS/autoresearch/rsi-ab/rsi-manifest.json"

run_agy_cmd() {
  local cmd="$1"
  local payload
  payload=$(node -e 'console.log(JSON.stringify({cwd:process.argv[1],toolCall:{name:"run_command",args:{CommandLine:process.argv[2]}}}))' "$AGY_BASH_WS" "$cmd")
  run_hook "eval-guard.cjs" "$payload"
}

OUT=$(run_agy_cmd "cat holdout/sealed.json")
assert_contains '"decision":"deny"' "$OUT" "agy eval-guard run_command: denies cat holdout"
OUT=$(run_agy_cmd "ls holdout")
assert_contains '"decision":"deny"' "$OUT" "agy eval-guard run_command: denies ls holdout (/** prefix match)"
OUT=$(run_agy_cmd "echo bad > autoresearch/rsi-ab/rsi-results.tsv")
assert_contains '"decision":"deny"' "$OUT" "agy eval-guard run_command: denies > rsi-results.tsv"
OUT=$(run_agy_cmd "bash -c 'NODE_OPTIONS=\"-r ./x.js\" node \"$REPO_ROOT/scripts/rsi-gate.mjs\" status'")
assert_contains '"decision":"deny"' "$OUT" "agy eval-guard run_command: denies nested NODE_OPTIONS preload"
OUT=$(run_agy_cmd "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" finalize --manifest autoresearch/rsi-ab/rsi-manifest.json --holdout-cmd \"cp holdout/sealed.json /tmp/x\"")
assert_contains '"decision":"deny"' "$OUT" "agy eval-guard run_command: denies cp exfil in finalize --holdout-cmd"

OUT=$(run_agy_cmd "rg --type=py golden src/")
assert_eq '{"decision":"allow"}' "$OUT" "agy eval-guard run_command: allows rg --type=py golden"
OUT=$(run_agy_cmd "grep -ne golden src/mod.json")
assert_eq '{"decision":"allow"}' "$OUT" "agy eval-guard run_command: allows grep -ne golden"
OUT=$(run_agy_cmd "python3 eval/score.py < eval_set/dev.jsonl")
assert_eq '{"decision":"allow"}' "$OUT" "agy eval-guard run_command: allows < redirected verify_cmd"
OUT=$(run_agy_cmd "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" finalize --manifest autoresearch/rsi-ab/rsi-manifest.json --holdout-cmd \"node eval_r15.mjs --holdout\"")
assert_eq '{"decision":"allow"}' "$OUT" "agy eval-guard run_command: allows clean runner in finalize --holdout-cmd"

printf '{"schema_version":1,"holdouts":{}}\n' > "$AGY_BASH_WS/autoresearch/holdout-ledger.json"
AGY_HL_R=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$AGY_BASH_WS\",\"toolCall\":{\"name\":\"read_file\",\"args\":{\"Path\":\"$AGY_BASH_WS/autoresearch/holdout-ledger.json\"}}}")
assert_eq '{"decision":"allow"}' "$AGY_HL_R" "agy eval-guard read_file: allows reading autoresearch/holdout-ledger.json"
AGY_HL_W=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$AGY_BASH_WS\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$AGY_BASH_WS/autoresearch/holdout-ledger.json\",\"Content\":\"{}\"}}}")
assert_contains '"decision":"deny"' "$AGY_HL_W" "agy eval-guard write_file: denies hand-editing autoresearch/holdout-ledger.json"
OUT=$(run_agy_cmd "echo '{}' > autoresearch/holdout-ledger.json")
assert_contains '"decision":"deny"' "$OUT" "agy eval-guard run_command: denies shell redirect write to holdout-ledger.json"
OUT=$(run_agy_cmd "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" holdout record --holdout-id core20 --ok true")
assert_eq '{"decision":"allow"}' "$OUT" "agy eval-guard run_command: allows canonical rsi-gate.mjs holdout record"

# Phase 2 A1: eval-amendments.json & privileged subcommands / inline bypasses
AGY_EA_W=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$AGY_BASH_WS\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$AGY_BASH_WS/autoresearch/rsi-ab/eval-amendments.json\",\"Content\":\"{}\"}}}")
assert_contains '"decision":"deny"' "$AGY_EA_W" "agy eval-guard write_file: denies hand-editing eval-amendments.json"
for cp_file in prev_incumbent_items.json last_rejected_items.json regret-digest.json regret-streaks.json; do
  AGY_CP_W=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$AGY_BASH_WS\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$AGY_BASH_WS/autoresearch/rsi-ab/$cp_file\",\"Content\":\"{}\"}}}")
  assert_contains '"decision":"deny"' "$AGY_CP_W" "agy eval-guard write_file: denies hand-editing $cp_file"
done
OUT=$(run_agy_cmd "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" amend --manifest m apply --id A-001 --reason ok")
assert_contains '"decision":"ask"' "$OUT" "agy eval-guard run_command: asks on amend --manifest m apply"
OUT=$(run_agy_cmd "./scripts/rsi-gate.mjs amend apply --manifest m --id A-001 --reason ok")
assert_contains '"decision":"ask"' "$OUT" "agy eval-guard run_command: asks on direct shebang amend apply"
OUT=$(run_agy_cmd "node \"$REPO_ROOT/scripts/swarm-ctl.mjs\" sync-incumbent --run-dir r --incumbent-sha abc")
assert_contains '"decision":"ask"' "$OUT" "agy eval-guard run_command: asks on sync-incumbent"
OUT=$(run_agy_cmd "node -e \"await import('./scripts/rsi-gate.mjs')\"")
assert_contains '"decision":"deny"' "$OUT" "agy eval-guard run_command: denies ESM import() targeting rsi-gate.mjs"
OUT=$(run_agy_cmd "python3 -c \"import os; os.popen('node scripts/rsi-gate.mjs amend apply')\"")
assert_contains '"decision":"deny"' "$OUT" "agy eval-guard run_command: denies python3 os.popen targeting amend apply"
OUT=$(run_agy_cmd "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" amend request --manifest autoresearch/rsi-ab/rsi-manifest.json --target eval/verify.mjs --evidence c1 --impact 1")
assert_eq '{"decision":"allow"}' "$OUT" "agy eval-guard run_command: allows amend request"

# Sibling run directory isolation
AGY_SIB1=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$AGY_BASH_WS\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$AGY_BASH_WS/autoresearch/discover-other/discovery-report.md\",\"Content\":\"ok\"}}}")
assert_eq '{"decision":"allow"}' "$AGY_SIB1" "agy eval-guard write_file: allows sibling discover-other/discovery-report.md"
AGY_SIB2=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$AGY_BASH_WS\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$AGY_BASH_WS/autoresearch/discover-other/discovery-state.json\",\"Content\":\"{}\"}}}")
assert_contains '"decision":"deny"' "$AGY_SIB2" "agy eval-guard write_file: denies sibling discover-other/discovery-state.json"
AGY_SIB3=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$AGY_BASH_WS\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$AGY_BASH_WS/autoresearch/rsi-other/rsi-manifest.json\",\"Content\":\"{}\"}}}")
assert_contains '"decision":"deny"' "$AGY_SIB3" "agy eval-guard write_file: denies sibling rsi-other/rsi-manifest.json"
AGY_SIB4=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$AGY_BASH_WS\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$AGY_BASH_WS/autoresearch/rsi-other/stage-ledger.json\",\"Content\":\"{}\"}}}")
assert_contains '"decision":"deny"' "$AGY_SIB4" "agy eval-guard write_file: denies sibling rsi-other/stage-ledger.json"

# Batch 2: repairs/ write-deny, repairs/**/*.patch read-deny, git alias/config/patch Layer 2
mkdir -p "$AGY_BASH_WS/autoresearch/rsi-ab/repairs" "$AGY_BASH_WS/src/repairs"
printf 'diff --git a/src/a.js b/src/a.js\n' > "$AGY_BASH_WS/autoresearch/rsi-ab/repairs/tok.patch"
printf '{"token":"tok"}\n' > "$AGY_BASH_WS/autoresearch/rsi-ab/repairs/tok.json"
for rep_w in "autoresearch/rsi-ab/repairs/tok.json" "autoresearch/rsi-ab/repairs/tok.patch" "autoresearch/rsi-other/repairs/tok.json"; do
  AGY_RW=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$AGY_BASH_WS\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$AGY_BASH_WS/$rep_w\",\"Content\":\"x\"}}}")
  assert_contains '"decision":"deny"' "$AGY_RW" "agy eval-guard write_file: denies $rep_w"
done
AGY_RR=$(run_hook "eval-guard.cjs" "{\"cwd\":\"$AGY_BASH_WS\",\"toolCall\":{\"name\":\"read_file\",\"args\":{\"Path\":\"$AGY_BASH_WS/autoresearch/rsi-ab/repairs/tok.patch\"}}}")
assert_contains '"decision":"deny"' "$AGY_RR" "agy eval-guard read_file: denies repairs/tok.patch"
assert_contains '"decision":"deny"' "$(run_agy_cmd "cat < autoresearch/rsi-ab/repairs/tok.patch")" "agy run_command: denies redirect read of repairs/tok.patch"
assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e \"console.log('repairs/tok.patch')\"")" "agy run_command: denies inline node referencing repairs/tok.patch"
assert_contains '"decision":"deny"' "$(run_agy_cmd "python3 -c \"p='repairs/tok.patch'; print(p)\"")" "agy run_command: denies inline python3 referencing repairs/tok.patch"
assert_contains '"decision":"deny"' "$(run_agy_cmd "patch -p1 -i autoresearch/rsi-ab/repairs/tok.patch")" "agy run_command: denies patch -i repairs/tok.patch"
assert_contains '"decision":"deny"' "$(run_agy_cmd "gpatch -p1 -i autoresearch/rsi-ab/repairs/tok.patch")" "agy run_command: denies gpatch -i repairs/tok.patch"
assert_contains '"decision":"deny"' "$(run_agy_cmd "git apply autoresearch/rsi-ab/repairs/tok.patch")" "agy run_command: denies git apply repairs/tok.patch"
assert_contains '"decision":"deny"' "$(run_agy_cmd "git -c alias.ap=apply ap autoresearch/rsi-ab/repairs/tok.patch")" "agy run_command: denies git -c alias.ap=apply"
assert_contains '"decision":"deny"' "$(run_agy_cmd "git -calias.ap=apply ap autoresearch/rsi-ab/repairs/tok.patch")" "agy run_command: denies bundled git -calias.ap=apply"
assert_contains '"decision":"deny"' "$(run_agy_cmd "git --config-env=alias.ap=X ap autoresearch/rsi-ab/repairs/tok.patch")" "agy run_command: denies git --config-env=alias.ap=X"
assert_contains '"decision":"deny"' "$(run_agy_cmd "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.ap GIT_CONFIG_VALUE_0=apply git ap autoresearch/rsi-ab/repairs/tok.patch")" "agy run_command: denies GIT_CONFIG_COUNT with git"
assert_contains '"decision":"deny"' "$(run_agy_cmd "git config alias.ap apply")" "agy run_command: denies git config alias.ap write"
assert_contains '"decision":"deny"' "$(run_agy_cmd "git -c alias.ap='!cat' ap autoresearch/rsi-ab/repairs/tok.patch")" "agy run_command: denies git shell alias !cat on repairs/tok.patch"
assert_contains '"decision":"deny"' "$(run_agy_cmd "git foo autoresearch/rsi-ab/repairs/tok.patch")" "agy run_command: denies unknown git subcommand reading repairs/tok.patch"
assert_eq '{"decision":"allow"}' "$(run_agy_cmd "node \"$REPO_ROOT/scripts/rsi-gate.mjs\" repair-checkout --manifest autoresearch/rsi-ab/rsi-manifest.json --token tok")" "agy run_command: allows canonical rsi-gate.mjs repair-checkout"
assert_eq '{"decision":"allow"}' "$(run_hook "eval-guard.cjs" "{\"cwd\":\"$AGY_BASH_WS\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$AGY_BASH_WS/src/repairs/foo.js\",\"Content\":\"ok\"}}}")" "agy eval-guard write_file: allows src/repairs/foo.js"

# P0-2: read-only inline Node allowlist, POSIX §2.2.3 escapes, quote parity, fallback writes, scope/lexer denies
assert_eq '{"decision":"allow"}' "$(run_agy_cmd "node -e 'fs.readFileSync(\"scripts/rsi-gate.mjs\",\"utf8\").split(\"\\n\").filter((l,i)=>i>0&&l.includes(\"distillation_hint\")).map(l=>l.replace(\"a\",\"b\")).slice(0,5)'")" "agy P0-2 allow (sq): pure readFileSync chain"
assert_eq '{"decision":"allow"}' "$(run_agy_cmd "node -e \"fs.readFileSync('scripts/rsi-gate.mjs','utf8').split('\n').filter((l,i)=>i>0&&l.includes('distillation_hint')).map(l=>l.replace('a','b')).slice(0,5)\"")" "agy P0-2 allow (dq): pure readFileSync chain"
assert_eq '{"decision":"allow"}' "$(run_agy_cmd "node -e \"const fs=require('fs'); fs.readFileSync('scripts/rsi-gate.mjs','utf8').split('\n').filter((l,i)=>i>0&&l.includes('distillation_hint')).map(l=>l.replace('a','b')).slice(0,5)\"")" "agy P0-2 allow (dq w/ require): pure readFileSync chain"
assert_eq '{"decision":"allow"}' "$(run_agy_cmd "node -e \"path.join('scripts','rsi-gate.mjs')\"")" "agy P0-2 allow (dq): path.join"
assert_eq '{"decision":"allow"}' "$(run_agy_cmd "node -e 'path.join(\"scripts\",\"rsi-gate.mjs\")'")" "agy P0-2 allow (sq): path.join"
assert_eq '{"decision":"allow"}' "$(run_agy_cmd "node -e \"path.posix.join('scripts','rsi-gate.mjs')\"")" "agy P0-2 allow (dq): path.posix.join"
assert_eq '{"decision":"allow"}' "$(run_agy_cmd "node -e 'path.posix.join(\"scripts\",\"rsi-gate.mjs\")'")" "agy P0-2 allow (sq): path.posix.join"
assert_eq '{"decision":"allow"}' "$(run_agy_cmd "node -e \"fs.readFileSync('eval/verify.mjs',{encoding:'utf8'})\"")" "agy P0-2 allow (dq): readFileSync {encoding:'utf8'}"
assert_eq '{"decision":"allow"}' "$(run_agy_cmd "node -e 'fs.readFileSync(\"eval/verify.mjs\",{encoding:\"utf8\"})'")" "agy P0-2 allow (sq): readFileSync {encoding:'utf8'}"
assert_eq '{"decision":"allow"}' "$(run_agy_cmd "python3 -c 'open(\"eval/verify.mjs\",\"r\")'")" "agy P0-2 allow: python3 read-only open"

assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e \"console.log('\x72epairs/tok.patch')\"")" "agy P0-2 escape deny (dq): \\x72epairs/tok.patch"
assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e \"console.log('\u0068oldout/a.json')\"")" "agy P0-2 escape deny (dq): \\u0068oldout/a.json"
assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e \"console.log(\\\"\u{72}epairs/tok.patch\\\")\"")" "agy P0-2 escape deny (dq): \\u{72}epairs/tok.patch"
assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e \"console.log(\\\"\162epairs/tok.patch\\\")\"")" "agy P0-2 escape deny (dq): \\162epairs/tok.patch"
assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e 'console.log(\"\" + \"repairs/tok.patch\")'")" "agy P0-2 quote-parity deny: empty concat"
assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e 'console.log(\"a\".replace(\"a\",\"\") + \"repairs/tok.patch\")'")" "agy P0-2 quote-parity deny: replace empty concat"
assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e 'console.log(\"h\\oldout/a.json\")'")" "agy P0-2 escape deny: identity h\\oldout"
assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e 'console.log(\"r\\epairs/tok.patch\")'")" "agy P0-2 escape deny: identity r\\epairs"
assert_contains '"decision":"deny"' "$(run_agy_cmd $'node -e \'console.log("rep\\\nairs/tok.patch")\'')" "agy P0-2 escape deny: line-continuation LF"
assert_contains '"decision":"deny"' "$(run_agy_cmd $'node -e \'console.log("rep\\\r\nairs/tok.patch")\'')" "agy P0-2 escape deny: line-continuation CRLF"
assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e 'console.log(\"\\0\")'")" "agy P0-2 escape deny: null byte \\0"
assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e 'console.log(\"\\u{110000}\")'")" "agy P0-2 escape deny: out-of-range \\u{110000}"
assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e \"path.join('repairs','tok.patch')\"")" "agy P0-2 path deny: path.join('repairs','tok.patch')"
assert_contains '"decision":"deny"' "$(run_agy_cmd "python3 -c 'r\"repairs\\tok.patch\"'")" "agy P0-2 rawNorm deny: python raw repairs\\tok.patch"
assert_contains '"decision":"deny"' "$(run_agy_cmd "node -e \"import { link } from 'fs'; link('x','repairs/a')\"")" "agy P0-2 fallback write deny: ESM import link repairs/a"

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
  assert_contains '"decision":"deny"' "$(run_agy_cmd "$p02_bad")" "agy P0-2 scope/lexer deny: $p02_bad"
done
AGY_HINT_OUT=$(run_agy_cmd "node -e \"const fs=require('fs'); fetch('scripts/rsi-gate.mjs')\"")
assert_contains '\.includes\(\)/\.slice\(\)' "$AGY_HINT_OUT" "agy P0-2 deny hint: .includes()/.slice()"
assert_contains '\.at\(i\)' "$AGY_HINT_OUT" "agy P0-2 deny hint: .at(i)"
assert_contains "sed -n 'a,bp'" "$AGY_HINT_OUT" "agy P0-2 deny hint: sed -n 'a,bp'"
assert_contains 'read_file' "$AGY_HINT_OUT" "agy P0-2 deny hint: read_file"

AGY_NOMAN_WS=$(mktemp -d /tmp/agy-noman-XXXXXX)
mkdir -p "$AGY_NOMAN_WS/autoresearch/plan-p02" "$AGY_NOMAN_WS/data"
touch "$AGY_NOMAN_WS/autoresearch/plan-p02/.ar-active"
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
  AGY_FB_PAYLOAD=$(node -e 'console.log(JSON.stringify({cwd:process.argv[1],toolCall:{name:"run_command",args:{CommandLine:process.argv[2]}}}))' "$AGY_NOMAN_WS" "$p02_fb")
  assert_contains '"decision":"ask"' "$(run_hook "eval-guard.cjs" "$AGY_FB_PAYLOAD")" "agy P0-2 fallback write ask: $p02_fb"
done
rm -rf "$AGY_NOMAN_WS"

# Boundary-breaking & anti-conservatism synced protocol markers
(grep -q "Axis Ω" "$PLUGIN_DIR/commands/autoresearch/discover.md" 2>/dev/null || grep -q "Axis Ω" "$SKILL_DIR/discover.md") \
  && grep -q "Gate -0.5" "$SKILL_DIR/references/research-charter-protocol.md" \
  && grep -q "Gate -0.5" "$SKILL_DIR/references/domain-anti-goodhart.md" \
  && grep -q "min_practical_effect" "$SKILL_DIR/references/staged-research-protocol.md" \
  && grep -q "core_differentiators" "$SKILL_DIR/improve.md" \
  && grep -q "Defensive Value Erosion" "$SKILL_DIR/references/reason-judge-protocol.md" \
  && pass "antigravity bundles boundary-breaking (Axis Ω, Gate -0.5, MPES) & anti-conservatism markers" \
  || fail "antigravity missing boundary-breaking or anti-conservatism protocol markers"

# Deep-research selective adaptation (M2/M3/M4) & portable tool hygiene
! grep -rnE '\b(WebFetch|browser)\b' \
  "$REPO_ROOT/.claude/commands/autoresearch/discover.md" \
  "$REPO_ROOT/.claude/commands/autoresearch/improve.md" \
  "$REPO_ROOT/.claude/skills/autoresearch/references/swarm-protocol.md" >/dev/null 2>&1 \
  && pass "canonical discover/improve/swarm-protocol omit non-portable WebFetch/browser tokens" \
  || fail "canonical discover/improve/swarm-protocol leaked WebFetch/browser tokens"

grep -q '\[snippet-only\]' "$SKILL_DIR/discover.md" \
  && grep -q '## Unresolved' "$SKILL_DIR/discover.md" \
  && grep -q '\[snippet-only\]' "$SKILL_DIR/improve.md" \
  && grep -q '## Unresolved' "$SKILL_DIR/improve.md" \
  && grep -q 'revise --action drop' "$SKILL_DIR/improve.md" \
  && grep -q '8–12' "$SKILL_DIR/improve.md" \
  && grep -q 'revise --action drop' "$SKILL_DIR/references/swarm-protocol.md" \
  && grep -q '8–12' "$SKILL_DIR/references/swarm-protocol.md" \
  && pass "antigravity bundles deep-research selective adaptations ([snippet-only], ## Unresolved, Mode C 8-12 & drop)" \
  || fail "antigravity missing deep-research M2/M3/M4 markers"

cat > "$AGY_BASH_WS/confirm-drift.tsv" <<'EOF'
# metric_direction: higher_is_better
iteration	timestamp	commit	metric	delta	confirm	guard	guard_metric	status	description
0	2026-12-14T00:00:00Z	abc1234	0.500000	0.000000	-	pass	-	baseline	initial baseline
1	2026-12-14T00:01:00Z	-	0.520000	0.020000	fail	skip	-	discard-noise	failed confirm 1
2	2026-12-14T00:02:00Z	-	0.530000	0.030000	fail	skip	-	discard-noise	failed confirm 2
3	2026-12-14T00:03:00Z	-	0.540000	0.040000	fail	skip	-	crash	confirm script timed out
4	2026-12-14T00:04:00Z	-	0.540000	0.040000	fail	skip	-	discard-noise	failed confirm 3
5	2026-12-14T00:05:00Z	-	0.550000	0.050000	fail	skip	-	discard-noise	failed confirm 4
6	2026-12-14T00:06:00Z	def5678	0.560000	0.060000	pass	pass	-	keep	passed confirm 1
7	2026-12-14T00:07:00Z	-	0.570000	0.010000	fail	skip	-	discard-noise	failed confirm 5
EOF

EV_DRIFT_JSON=$(node "$SKILL_DIR/scripts/eval-tsv.mjs" analyze "$AGY_BASH_WS/confirm-drift.tsv" --format json)
EV_DRIFT_TXT=$(node "$SKILL_DIR/scripts/eval-tsv.mjs" analyze "$AGY_BASH_WS/confirm-drift.tsv")
node -e '
const d = JSON.parse(process.argv[1]);
const txt = process.argv[2];
if (d.confirm_attempted !== 6 || d.confirm_failed !== 5) process.exit(1);
if (Math.abs(d.confirm_fail_rate - 0.8333) > 1e-4 || d.proxy_drift !== true) process.exit(2);
if (!txt.includes("Confirm: 1/6 passed") || !txt.includes("[PROXY_DRIFT]")) process.exit(3);
' "$EV_DRIFT_JSON" "$EV_DRIFT_TXT" \
  && pass "eval-tsv.mjs computes crash-excluded Confirm metrics and [PROXY_DRIFT]" \
  || fail "eval-tsv.mjs Confirm drift metrics failed"

rm -rf "$AGY_BASH_WS"

# reason-round.py workflow syntax, provenance wiring, lightweight mode & host-fence stripping
"$PYTHON_BIN" -c '
import ast, sys
p = sys.argv[1]
with open(p, "r", encoding="utf-8") as fh:
    compile(fh.read(), p, "exec", ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
' "$SKILL_DIR/workflows/reason-round.py" \
  && grep -q -- '--require-provenance' "$SKILL_DIR/workflows/reason-round.py" \
  && grep -q -- '--votes-dir' "$SKILL_DIR/workflows/reason-round.py" \
  && grep -q -- 'lightweight' "$SKILL_DIR/workflows/reason-round.py" \
  && grep -q -- 'judges_only' "$SKILL_DIR/workflows/reason-round.py" \
  && pass "antigravity reason-round.py compiles cleanly and wires provenance, lightweight, and judges_only modes" \
  || fail "antigravity reason-round.py syntax or wiring check failed"

grep -q 'workflows/reason-round.py' "$SKILL_DIR/reason.md" \
  && grep -q '"skill_dir": "<skill_dir>"' "$SKILL_DIR/reason.md" \
  && grep -q -- '--lightweight' "$SKILL_DIR/reason.md" \
  && ! grep -q 'workflows/reason-round.py' "$REPO_ROOT/claude-plugin/commands/autoresearch/reason.md" \
  && pass "reason.md includes workflows/reason-round.py with skill_dir on antigravity and strips host fence on claude-plugin" \
  || fail "reason.md host-fence, skill_dir, or --lightweight check failed"

# Verify reason-round.py resolves blind-judge.mjs without __file__ and fails fast before agent execution
"$PYTHON_BIN" - "$SKILL_DIR/workflows/reason-round.py" <<'PY' \
  && pass "antigravity reason-round.py resolves blind-judge.mjs without __file__ and fails fast before agent execution" \
  || fail "antigravity reason-round.py path-resolution or fail-fast test failed"
import ast, os, sys, tempfile, types

wf_path = sys.argv[1]
src = open(wf_path, "r", encoding="utf-8").read()
tree = ast.parse(src, filename=wf_path)

# Extract only up through resolved_blind_judge_script so we do not await top-level calls
with tempfile.TemporaryDirectory() as tmp:
    fake_skill = os.path.join(tmp, "skill")
    fake_script = os.path.join(fake_skill, "scripts", "blind-judge.mjs")
    os.makedirs(os.path.dirname(fake_script), exist_ok=True)
    open(fake_script, "w", encoding="utf-8").close()

    def load_prefix(args_dict, env_skill=None):
        old_env = os.environ.get("AUTORESEARCH_SKILL_DIR")
        old_home = os.environ.get("HOME")
        try:
            os.environ["HOME"] = os.path.join(tmp, "empty-home")
            if env_skill is None:
                os.environ.pop("AUTORESEARCH_SKILL_DIR", None)
            else:
                os.environ["AUTORESEARCH_SKILL_DIR"] = env_skill
            ns = {"args": args_dict}
            # Deliberately omit __file__ to mirror Antigravity run_workflow sandbox
            cut_nodes = []
            for node in tree.body:
                cut_nodes.append(node)
                if isinstance(node, ast.Assign) and any(
                    isinstance(t, ast.Name) and t.id == "resolved_blind_judge_script"
                    for t in node.targets
                ):
                    break
            mod = ast.Module(body=cut_nodes, type_ignores=[])
            exec(compile(mod, wf_path, "exec"), ns)
            assert "__file__" not in ns
            return ns
        finally:
            if old_env is None:
                os.environ.pop("AUTORESEARCH_SKILL_DIR", None)
            else:
                os.environ["AUTORESEARCH_SKILL_DIR"] = old_env
            if old_home is None:
                os.environ.pop("HOME", None)
            else:
                os.environ["HOME"] = old_home

    repo_dir = os.path.join(tmp, "repo")
    os.makedirs(repo_dir, exist_ok=True)

    # 1. Explicit args["skill_dir"] without __file__
    ns1 = load_prefix({"repo_root": repo_dir, "run_dir": "r1", "mode": "full", "skill_dir": fake_skill})
    assert ns1["resolved_blind_judge_script"] == os.path.abspath(fake_script), ns1["resolved_blind_judge_script"]

    # 2. AUTORESEARCH_SKILL_DIR env fallback without __file__
    ns2 = load_prefix({"repo_root": repo_dir, "run_dir": "r2", "mode": "full"}, env_skill=fake_skill)
    assert ns2["resolved_blind_judge_script"] == os.path.abspath(fake_script), ns2["resolved_blind_judge_script"]

    # 3. Fail-fast FileNotFoundError on startup when mode="full" and no script exists
    failed_fast = False
    try:
        load_prefix({"repo_root": repo_dir, "run_dir": "r3", "mode": "full"})
    except FileNotFoundError as exc:
        failed_fast = "skill_dir" in str(exc)
    assert failed_fast, "expected FileNotFoundError with skill_dir hint"

    # 4. Lightweight mode does not require blind-judge.mjs
    ns4 = load_prefix({"repo_root": repo_dir, "run_dir": "r4", "mode": "lightweight"})
    assert ns4["resolved_blind_judge_script"] is None
PY

"$PYTHON_BIN" -c '
import ast, sys
p = sys.argv[1]
with open(p, "r", encoding="utf-8") as fh:
    compile(fh.read(), p, "exec", ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
' "$SKILL_DIR/workflows/rsi-critic.py" \
  && grep -q 'arm-results.jsonl' "$SKILL_DIR/workflows/rsi-critic.py" \
  && grep -q 'Guard-Metric Margin Drift' "$SKILL_DIR/workflows/rsi-critic.py" \
  && grep -q 'sim record-probe' "$SKILL_DIR/rsi.md" \
  && grep -q 'arm-results.jsonl' "$SKILL_DIR/rsi.md" \
  && grep -q 'sim record-probe' "$SKILL_DIR/references/algorithm-experiment-protocol.md" \
  && grep -q 'arm-results.jsonl' "$SKILL_DIR/references/algorithm-experiment-protocol.md" \
  && pass "rsi-critic.py, rsi.md, and algorithm-experiment-protocol.md wire arm-results.jsonl and sim record-probe" \
  || fail "rsi-critic.py or multi-arm sweep protocol check failed"

# Verify rsi-critic.py fail-closed guard-margin-drift.json validation on missing/null/empty/stale inc
"$PYTHON_BIN" - "$SKILL_DIR/workflows/rsi-critic.py" <<'PY' \
  && pass "antigravity rsi-critic.py validates guard-margin-drift.json fail-closed on missing/null/empty/stale inc" \
  || fail "antigravity rsi-critic.py guard-margin-drift.json fail-closed check failed"
import json, os, sys, tempfile, textwrap

wf_path = sys.argv[1]
src = open(wf_path, "r", encoding="utf-8").read()
start = src.index("    guard_drift_rules =")
end = src.index("    verifier_integrity_ok = len(tampered_files) == 0")
block = textwrap.dedent(src[start:end])

def eval_case(doc_raw, rules=None, inc="abcdef1234567890", ep=1):
    with tempfile.TemporaryDirectory() as td:
        rd = os.path.join(td, "autoresearch", "rsi-t")
        os.makedirs(rd, exist_ok=True)
        if doc_raw is not None:
            with open(os.path.join(rd, "guard-margin-drift.json"), "w", encoding="utf-8") as fh:
                fh.write(doc_raw)
        manifest = {"guard_metric_rules": ["floor_m >= 0.05"] if rules is None else rules, "rubric_epoch": ep}
        ns = {"os": os, "json": json, "manifest": manifest, "repo_root": td, "run_dir_rel": "autoresearch/rsi-t", "incumbent_sha": inc}
        exec("def _f():\n" + "\n".join("    " + ln for ln in block.splitlines()) + "\n    return guard_drift_excerpt\n", ns)
        return ns["_f"]()

stale = "_guard-margin-drift.json missing or stale for current incumbent_"
assert eval_case(None) == stale
assert eval_case(json.dumps({"ep": 1, "n": 2, "inc": None, "r": []})) == stale
assert eval_case(json.dumps({"ep": 1, "n": 2, "inc": "", "r": []})) == stale
assert eval_case(json.dumps({"ep": 1, "n": 2, "inc": "000000000000", "r": []})) == stale
assert eval_case(json.dumps({"ep": True, "n": 2, "inc": "abcdef123456", "r": []})) == stale
assert eval_case(json.dumps({"ep": 1, "n": -1, "inc": "abcdef123456", "r": []})) == stale
assert eval_case(json.dumps({"ep": 1, "n": 2, "inc": "abcdef123456", "r": {}})) == stale
ok_out = eval_case(json.dumps({"ep": 1, "n": 2, "inc": "abcdef123456", "r": [{"k": "floor_m", "w": "ME"}]}))
assert '"w":"ME"' in ok_out and "abcdef123456" in ok_out
assert eval_case(None, rules=[]) == "_No guard_metric_rules configured._"
PY

# Verify rsi-critic.py _build_contrast_excerpt parity and W2-1 utility write-deny
"$PYTHON_BIN" - "$SKILL_DIR/workflows/rsi-critic.py" <<'PY' \
  && pass "antigravity rsi-critic.py computes Same-Axis Self-Contrast excerpt matching JS" \
  || fail "antigravity rsi-critic.py contrast excerpt check failed"
import json, sys, textwrap
wf = sys.argv[1]
src = open(wf, "r", encoding="utf-8").read()
s = src.index("    # Parity helper matching scripts/rsi-gate.mjs buildContrastExcerpt")
e = src.index("    # End Same-Axis Self-Contrast helper")
block = textwrap.dedent(src[s:e])
sim = {"problems": [{"id": "P1", "attempts": [
    {"run_dir": "autoresearch/rsi-c", "base_sha": "abcdef123456", "axis": "feat", "status": "guard-fail", "accepted": False, "delta": -0.02, "what": "bad feat"},
    {"run_dir": "autoresearch\\rsi-c\\", "base_sha": "abcdef123456", "axis": "feat", "status": "keep", "accepted": True, "delta": 0.15, "what": "good feat"},
]}]}
ns = {"json": json, "sim_data": sim, "current_run_dir": "autoresearch/rsi-c"}
exec("def _f():\n" + "\n".join("    " + ln for ln in block.splitlines()) + "\n    return contrast_excerpt\n", ns)
out = ns["_f"]()
assert out and "abcdef12" in out and "guard-fail" in out and "good feat" in out
PY

AGY_W21=$(mktemp -d)
mkdir -p "$AGY_W21/autoresearch/rsi-aw21"
printf '2026-12-20T00:00:00Z\n' > "$AGY_W21/autoresearch/rsi-aw21/.ar-active"
printf '{"repo_root":"%s","run_dir":"autoresearch/rsi-aw21","status":"active","scope":["src/**"]}\n' "$AGY_W21" > "$AGY_W21/autoresearch/rsi-aw21/rsi-manifest.json"
AGY_W21_OUT=$(printf '{"cwd":"%s","toolCall":{"name":"write_file","args":{"Path":"%s/autoresearch/LEARNINGS.utility.json","Content":"{}"}}}' "$AGY_W21" "$AGY_W21" | node "$HOOKS_DIR/eval-guard.cjs" 2>&1 || true)
rm -rf "$AGY_W21"
assert_contains '"deny"' "$AGY_W21_OUT" "antigravity eval-guard denies write to LEARNINGS.utility.json"

# SF-9: rsi-critic.py handles explicit null rubric_epoch and normalizes backslash run_dir
"$PYTHON_BIN" - "$SKILL_DIR/workflows/rsi-critic.py" <<'PY' \
  && pass "SF-9: antigravity rsi-critic.py handles null rubric_epoch and normalized run_dir" \
  || fail "SF-9: antigravity rsi-critic.py null rubric_epoch / run_dir normalization failed"
import json, os, sys, tempfile, textwrap
wf = sys.argv[1]
src = open(wf, "r", encoding="utf-8").read()
s = src.index("    regret_excerpt =")
e = src.index("    guard_drift_rules =")
block = textwrap.dedent(src[s:e])
with tempfile.TemporaryDirectory() as td:
    rd = os.path.join(td, "autoresearch", "rsi-sf9")
    os.makedirs(rd, exist_ok=True)
    with open(os.path.join(rd, "regret-digest.json"), "w", encoding="utf-8") as fh:
        json.dump({"rubric_epoch": None, "note": "ok"}, fh)
    ns = {"os": os, "json": json, "manifest": {"rubric_epoch": None}, "repo_root": td, "run_dir_rel": "autoresearch/rsi-sf9"}
    exec("def _f():\n" + "\n".join("    " + ln for ln in block.splitlines()) + "\n    return regret_excerpt\n", ns)
    out = ns["_f"]()
    assert "ok" in out, f"unexpected regret_excerpt: {out}"
assert 'norm_att_rd != norm_cur_rd' in src
PY

# Wave 3: rsi-critic.py loads probes/index.json & pareto-frontier.json excerpts + eval-guard locks
"$PYTHON_BIN" - "$SKILL_DIR/workflows/rsi-critic.py" <<'PY' \
  && pass "Wave 3: antigravity rsi-critic.py parses isolated probes and pareto frontier excerpts (<=600 chars)" \
  || fail "Wave 3: antigravity rsi-critic.py probes/pareto excerpt check failed"
import json, os, sys, tempfile, textwrap
wf = sys.argv[1]
src = open(wf, "r", encoding="utf-8").read()
ps = src.index("    # Isolated Probes helper")
pe = src.index("    # End Isolated Probes helper")
pblock = textwrap.dedent(src[ps:pe])
fs_ = src.index("    # Pareto Frontier helper")
fe_ = src.index("    # End Pareto Frontier helper")
fblock = textwrap.dedent(src[fs_:fe_])
with tempfile.TemporaryDirectory() as td:
    rd = os.path.join(td, "autoresearch", "rsi-w3a")
    os.makedirs(os.path.join(rd, "probes"), exist_ok=True)
    json.dump({"probes": [{"name": "p1", "ok": True, "status": "ok", "elapsed_ms": 12, "summary": "ok"}]}, open(os.path.join(rd, "probes", "index.json"), "w"))
    json.dump({"points": [{"sha": "abcdef123456", "objectives": {"score": 0.7, "lat": 50}}]}, open(os.path.join(rd, "pareto-frontier.json"), "w"))
    manifest = {"objective_mode": "pareto", "pareto_file": "pareto-frontier.json"}
    ns1 = {"os": os, "json": json, "repo_root": td, "run_dir_rel": "autoresearch/rsi-w3a"}
    exec("def _p():\n" + "\n".join("    " + ln for ln in pblock.splitlines()) + "\n    return probes_excerpt\n", ns1)
    pout = ns1["_p"]()
    assert pout and len(pout) <= 600 and "p1" in pout
    ns2 = {"os": os, "json": json, "manifest": manifest, "repo_root": td, "run_dir_rel": "autoresearch/rsi-w3a"}
    exec("def _f():\n" + "\n".join("    " + ln for ln in fblock.splitlines()) + "\n    return pareto_excerpt\n", ns2)
    fout = ns2["_f"]()
    assert fout and len(fout) <= 600 and "abcdef12" in fout
PY

AGY_W3=$(mktemp -d)
mkdir -p "$AGY_W3/autoresearch/rsi-aw3/probes"
printf '2026-12-20T00:00:00Z\n' > "$AGY_W3/autoresearch/rsi-aw3/.ar-active"
printf '{"repo_root":"%s","run_dir":"autoresearch/rsi-aw3","status":"active","scope":["src/**"]}\n' "$AGY_W3" > "$AGY_W3/autoresearch/rsi-aw3/rsi-manifest.json"
AGY_W3_P=$(printf '{"cwd":"%s","toolCall":{"name":"write_file","args":{"Path":"%s/autoresearch/rsi-aw3/probes/p1.result.json","Content":"{}"}}}' "$AGY_W3" "$AGY_W3" | node "$HOOKS_DIR/eval-guard.cjs" 2>&1 || true)
AGY_W3_PF=$(printf '{"cwd":"%s","toolCall":{"name":"write_file","args":{"Path":"%s/autoresearch/rsi-aw3/pareto-frontier.json","Content":"{}"}}}' "$AGY_W3" "$AGY_W3" | node "$HOOKS_DIR/eval-guard.cjs" 2>&1 || true)
AGY_W3_PR=$(printf '{"cwd":"%s","toolCall":{"name":"run_command","args":{"CommandLine":"node \\"%s/scripts/rsi-gate.mjs\\" pareto promote --manifest autoresearch/rsi-aw3/rsi-manifest.json --sha abcdef123456"}}}' "$AGY_W3" "$REPO_ROOT" | node "$HOOKS_DIR/eval-guard.cjs" 2>&1 || true)
rm -rf "$AGY_W3"
assert_contains '"deny"' "$AGY_W3_P" "Wave 3: antigravity denies write to probes/p1.result.json"
assert_contains '"deny"' "$AGY_W3_PF" "Wave 3: antigravity denies write to pareto-frontier.json"
assert_contains '"ask"' "$AGY_W3_PR" "Wave 3: antigravity asks on pareto promote"

AGY_P2=$(mktemp -d)
AGY_P2_ZERO=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P2\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$AGY_P2/autoresearch/external-caps-policy.json\"}}}" "$AGY_P2")
mkdir -p "$AGY_P2/autoresearch/rsi-old" "$AGY_P2/autoresearch/staged-new"
printf '2026-12-20T00:00:00Z\n' > "$AGY_P2/autoresearch/rsi-old/.ar-active"
printf '{"repo_root":"%s","run_dir":"autoresearch/rsi-old","status":"active","scope":["src/**"],"holdout_patterns":["secret_h/**"],"allowed_external_tools":["skill:shared"]}\n' "$AGY_P2" > "$AGY_P2/autoresearch/rsi-old/rsi-manifest.json"
printf '{"schema_version":"1.0","status":"active","split_mode":"none","holdout_patterns":[],"allowed_external_tools":["skill:shared"]}\n' > "$AGY_P2/autoresearch/staged-new/outcome-contract.json"
AGY_P2_SH=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P2\",\"toolCall\":{\"name\":\"read_file\",\"args\":{\"Path\":\"$AGY_P2/secret_h/a.json\"}}}" "$AGY_P2")
AGY_P2_MCP=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P2\",\"toolCall\":{\"name\":\"call_mcp_tool\",\"args\":{\"ServerName\":\"srv\",\"ToolName\":\"t\"}}}" "$AGY_P2")
AGY_P2_BI=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P2\",\"toolCall\":{\"name\":\"Skill\",\"args\":{\"skill\":\"autoresearch:discover\"}}}" "$AGY_P2")
AGY_P2_RP=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P2\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"node \\\"$REPO_ROOT/scripts/route-planner.mjs\\\" state-update --run-dir autoresearch/staged-new --predicate \\\"git push origin main\\\"\"}}}" "$AGY_P2")
assert_contains '"deny"' "$AGY_P2_ZERO" "Phase 2B: antigravity denies zero-active external-caps-policy.json"
assert_contains '"deny"' "$AGY_P2_SH" "Phase 2B: antigravity prevents staged-* from shadowing rsi-* holdout"
assert_contains '"ask"' "$AGY_P2_MCP" "Phase 2B: antigravity asks on unauthorized call_mcp_tool"
assert_contains '"allow"' "$AGY_P2_BI" "Phase 2B: antigravity allows builtin autoresearch:discover Skill"
assert_contains '"deny"' "$AGY_P2_RP" "Phase 2B: antigravity denies route-planner external-write predicate"
rm -rf "$AGY_P2"

grep -q 'full denominator' "$SKILL_DIR/discover.md" \
  && grep -q 'holdout record' "$SKILL_DIR/discover.md" \
  && grep -q 'closeout-check' "$SKILL_DIR/discover.md" \
  && grep -q 'closeout-check' "$SKILL_DIR/references/staged-research-protocol.md" \
  && grep -q 'closeout-check' "$SKILL_DIR/rsi.md" \
  && pass "discover/staged-research/rsi wire full-denominator check, holdout record, and closeout-check" \
  || fail "discover/staged-research/rsi missing denominator/holdout/closeout checks"

AGY_P1=$(mktemp -d)
AGY_P1_IDLE=$(mktemp -d)
mkdir -p "$AGY_P1/autoresearch/rsi-ap1" "$AGY_P1/holdout" "$AGY_P1/data"
printf '2026-12-20T00:00:00Z\n' > "$AGY_P1/autoresearch/rsi-ap1/.ar-active"
printf '{"repo_root":"%s","run_dir":"autoresearch/rsi-ap1","status":"active","scope":["src/**"],"holdout_patterns":["holdout/**"]}\n' "$AGY_P1" > "$AGY_P1/autoresearch/rsi-ap1/rsi-manifest.json"
printf '{"m":1}\n' > "$AGY_P1/holdout/sealed.json"
printf '{"m":1}\n' > "$AGY_P1/data/custom_secret.json"
AGY_P1_W=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P1\",\"toolCall\":{\"name\":\"write_file\",\"args\":{\"Path\":\"$AGY_P1/autoresearch/rsi-ap1/eval-attest.jsonl\",\"Content\":\"{}\"}}}" "$AGY_P1")
AGY_P1_AM1=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P1\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" evaluate --manifest autoresearch/rsi-ap1/rsi-manifest.json --agent-meta @holdout/sealed.json\"}}}" "$AGY_P1")
AGY_P1_AM2=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P1\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" evaluate --manifest autoresearch/rsi-ap1/rsi-manifest.json --agent-meta=@holdout/sealed.json\"}}}" "$AGY_P1")
AGY_P1_AMP=$(AR_PROTECTED_PATTERNS=custom_secret run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P1\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" evaluate --manifest autoresearch/rsi-ap1/rsi-manifest.json --agent-meta @data/custom_secret.json\"}}}" "$AGY_P1")
AGY_P1_CE=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P1\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" evaluate --manifest autoresearch/rsi-ap1/rsi-manifest.json --clean-eval --agent-meta @holdout/sealed.json\"}}}" "$AGY_P1")
AGY_P1_IP=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P1\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" evaluate --manifest autoresearch/rsi-ap1/rsi-manifest.json --in-place-eval --out holdout/x.json\"}}}" "$AGY_P1")
AGY_P1_SJ=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P1\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" pareto --manifest autoresearch/rsi-ap1/rsi-manifest.json --strict --json promote --sha abc\"}}}" "$AGY_P1")
AGY_P1_FE=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P1\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"AR_FAULT_ENABLE=1 node \\\"$REPO_ROOT/scripts/rsi-gate.mjs\\\" status\"}}}" "$AGY_P1")
AGY_P1_EX=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P1\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"export AR_ATTEST_HMAC_KEY=bad\"}}}" "$AGY_P1")
AGY_P1_EP=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P1\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"env AR_FAULT_POINT=post-attest-tsv true\"}}}" "$AGY_P1")
AGY_P1_IFE=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P1_IDLE\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"AR_FAULT_ENABLE=1 node \\\"$REPO_ROOT/scripts/fault-bench.mjs\\\"\"}}}" "$AGY_P1_IDLE")
AGY_P1_IEX=$(run_hook eval-guard.cjs "{\"cwd\":\"$AGY_P1_IDLE\",\"toolCall\":{\"name\":\"run_command\",\"args\":{\"CommandLine\":\"export AR_ATTEST_HMAC_KEY=devkey\"}}}" "$AGY_P1_IDLE")
assert_contains '"deny"' "$AGY_P1_W" "P1 antigravity: denies write to eval-attest.jsonl"
assert_contains '"deny"' "$AGY_P1_AM1" "P1 antigravity: denies --agent-meta @holdout"
assert_contains '"deny"' "$AGY_P1_AM2" "P1 antigravity: denies --agent-meta=@holdout"
assert_contains '"deny"' "$AGY_P1_AMP" "P1 antigravity: denies --agent-meta @<AR_PROTECTED_PATTERNS>"
assert_contains '"deny"' "$AGY_P1_CE" "P1 antigravity: --clean-eval does not swallow --agent-meta"
assert_contains '"deny"' "$AGY_P1_IP" "P1 antigravity: --in-place-eval does not swallow --out"
assert_contains '"ask"' "$AGY_P1_SJ" "P1 antigravity: --strict/--json do not swallow pareto promote"
assert_contains '"deny"' "$AGY_P1_FE" "P1 antigravity: active-run denies AR_FAULT_ENABLE=1"
assert_contains '"deny"' "$AGY_P1_EX" "P1 antigravity: active-run denies export AR_ATTEST_HMAC_KEY"
assert_contains '"deny"' "$AGY_P1_EP" "P1 antigravity: active-run denies env AR_FAULT_POINT"
assert_contains '"allow"' "$AGY_P1_IFE" "P1 antigravity: idle allows AR_FAULT_* for fault-bench"
assert_contains '"allow"' "$AGY_P1_IEX" "P1 antigravity: idle allows export AR_ATTEST_HMAC_KEY"
rm -rf "$AGY_P1" "$AGY_P1_IDLE"

rm -rf "$TMP_SCRIPTS"

printf '\n=== Results: %d/%d passed ===' "$PASS" "$TOTAL"
if [[ "$FAIL" -gt 0 ]]; then printf ' (%d FAILED)\n' "$FAIL"; exit 1; else printf ' (all passed)\n'; exit 0; fi
