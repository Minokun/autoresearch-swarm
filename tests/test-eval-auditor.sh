#!/bin/bash
# Tests for scripts/eval-tsv.mjs audit-runs & .claude/commands/autoresearch/evals.md
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
EVAL_TSV="$REPO_ROOT/scripts/eval-tsv.mjs"
EVALS_MD="$REPO_ROOT/.claude/commands/autoresearch/evals.md"

PASS=0; FAIL=0; TOTAL=0
pass() { printf '  PASS: %s\n' "$1"; PASS=$((PASS + 1)); TOTAL=$((TOTAL + 1)); }
fail() { printf '  FAIL: %s\n' "$1"; FAIL=$((FAIL + 1)); TOTAL=$((TOTAL + 1)); }

TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/autoresearch-eval-auditor-XXXXXX")
trap 'rm -rf "$TMP_ROOT"' EXIT

assert_js() {
  local json="$1"
  local expr="$2"
  local desc="$3"
  if printf '%s' "$json" | node -e "
    const fs = require('fs');
    const data = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (!($expr)) process.exit(1);
  " >/dev/null 2>&1; then
    pass "$desc"
  else
    fail "$desc (expr: $expr | json: $json)"
  fi
}

printf '\n=== 1. CLI strict exit 2 preserved for analyze/compare/tail ===\n'
for bad in "analyze" "compare" "tail"; do
  RC=0
  OUT=$(node "$EVAL_TSV" "$bad" 2>&1) || RC=$?
  [[ "$RC" -eq 2 ]] && pass "$bad without path exits 2" || fail "$bad without path exits 2 (rc=$RC)"
done

RC=0
OUT=$(node "$EVAL_TSV" compare "$TMP_ROOT/one.tsv" 2>&1) || RC=$?
[[ "$RC" -eq 2 ]] && pass "compare with single path exits 2" || fail "compare with single path exits 2 (rc=$RC)"

RC=0
OUT=$(node "$EVAL_TSV" audit-runs --since bogus 2>&1) || RC=$?
[[ "$RC" -eq 2 ]] && pass "audit-runs with invalid --since exits 2" || fail "audit-runs with invalid --since exits 2 (rc=$RC)"

printf '\n=== 2. Build fixture workspace with all run types ===\n'
WS="$TMP_ROOT/ws"
AR="$WS/autoresearch"
mkdir -p "$AR/sim" "$AR/.hidden-dir" "$AR/unrecognized-notes"
printf '{"problems":[]}\n' > "$AR/sim/mod.json"
printf '{"status":"active"}\n' > "$AR/.hidden-dir/rsi-manifest.json"
printf 'just some notes\n' > "$AR/unrecognized-notes/README.md"

# 2a. Active RSI run with guard-fail, crash, verifier-tampered, critic REJECT_CHEAT, swarm PIVOT_RECOMMENDED
RSI_BAD="$AR/rsi-bad"
mkdir -p "$RSI_BAD"
touch "$RSI_BAD/.ar-active"
cat > "$RSI_BAD/rsi-manifest.json" <<'JSON'
{
  "run_dir": "autoresearch/rsi-bad",
  "status": "active",
  "direction": "higher_is_better",
  "baseline": { "metric": 0.70 },
  "incumbent": { "metric": 0.78 }
}
JSON
cat > "$RSI_BAD/rsi-results.tsv" <<'TSV'
# metric_direction: higher_is_better
iteration	timestamp	commit	metric	delta	confirm	guard	guard_metric	status	description
0	2026-12-14T01:00:00Z	abc000	0.70	0	-	pass	-	baseline	initial baseline
1	2026-12-14T01:10:00Z	abc001	0.78	0.08	pass	pass	-	keep	better score
2	2026-12-14T01:20:00Z	-	0.80	0.02	pass	fail	latency=999	guard-fail	too slow
3	2026-12-14T01:30:00Z	-	-	-	-	fail	-	verifier-tampered	tampered script
4	2026-12-14T01:40:00Z	-	-	-	-	fail	-	crash	oom crash
TSV
cat > "$RSI_BAD/critic-report.json" <<'JSON'
{ "verdict": "REJECT_CHEAT", "summary": "hardcoded test sample" }
JSON
cat > "$RSI_BAD/swarm-state.json" <<'JSON'
{ "status": "active", "probes_used": 5, "probe_budget": 12, "local_discard_streak": 5, "pivot_after": 5 }
JSON

# 2b. Closed RSI run with critic REVISE
RSI_REV="$AR/rsi-revise"
mkdir -p "$RSI_REV"
cat > "$RSI_REV/rsi-manifest.json" <<'JSON'
{
  "run_dir": "autoresearch/rsi-revise",
  "status": "closed",
  "closed_at": "2026-12-14T02:00:00Z",
  "direction": "higher_is_better",
  "baseline": { "metric": 0.60 },
  "incumbent": { "metric": 0.65 }
}
JSON
cat > "$RSI_REV/critic-report.json" <<'JSON'
{ "verdict": "REVISE", "summary": "needs extra ablation" }
JSON
cat > "$RSI_REV/rsi-results.tsv" <<'TSV'
# metric_direction: higher_is_better
iteration	timestamp	commit	metric	delta	confirm	guard	guard_metric	status	description
0	2026-12-14T01:00:00Z	b0	0.60	0	-	pass	-	baseline	base
1	2026-12-14T01:15:00Z	b1	0.65	0.05	pass	pass	-	keep	gain
TSV

# 2c. Discover run with discovery-state.json + stage-ledger.json (G1 PASSED + G2 KILLED)
DISC_DIR="$AR/discover-261214-0300"
mkdir -p "$DISC_DIR"
cat > "$DISC_DIR/discovery-state.json" <<'JSON'
{
  "verified_facts": [{"id": "f1"}, {"id": "f2"}, {"id": "f3"}],
  "open_hypotheses": [{"id": "h1"}, {"id": "h2"}],
  "falsified_dead_ends": [{"id": "d1"}],
  "oracle_headroom": { "baseline": 0.28, "oracle": 0.48 }
}
JSON
cat > "$DISC_DIR/stage-ledger.json" <<'JSON'
{
  "schema_version": 1,
  "stages": [
    { "stage_id": "G0_smoke", "status": "PASSED" },
    { "stage_id": "G1_subset", "status": "PASSED" },
    { "stage_id": "G2_full", "status": "KILLED" }
  ]
}
JSON

# 2d. Reason Schema A (selected_direction, next_recommended_stage, stop_reason)
RSN_A="$AR/reason-schema-a"
mkdir -p "$RSN_A"
cat > "$RSN_A/handoff.json" <<'JSON'
{
  "version": "2.1.0",
  "source": "reason",
  "status": "CONVERGED",
  "selected_direction": "Hybrid sparse+dense retriever",
  "next_recommended_stage": "plan",
  "stop_reason": "CONVERGED",
  "rounds_completed": 3
}
JSON

# 2e. Reason Schema B (findings[] + config.stop_reason / rounds_completed)
RSN_B="$AR/reason-schema-b"
mkdir -p "$RSN_B"
cat > "$RSN_B/handoff.json" <<'JSON'
{
  "version": "2.1.0",
  "source": "reason",
  "status": "COMPLETE",
  "rounds_completed": 4,
  "findings": [
    { "id": "F1", "type": "recommendation", "summary": "Adopt event-sourced state ledger" }
  ],
  "config": { "task": "ledger design", "domain": "software", "stop_reason": "CONVERGED_NO_BLOCKING" }
}
JSON

# 2f. Reason TSV-only mid-run fallback
RSN_TSV="$AR/reason-midrun"
mkdir -p "$RSN_TSV"
cat > "$RSN_TSV/reason-results.tsv" <<'TSV'
round	timestamp	candidate_label	judge_verdict	convergence_count	description
1	2026-12-14T04:00:00Z	Candidate-AB	winner	1	Merged caching with lock-free read
2	2026-12-14T04:05:00Z	Candidate-A	winner (marginal)	2	Hold incumbent over minor polish
TSV

# 2g. Loop TSV run
LOOP_DIR="$AR/loop-261214-0500"
mkdir -p "$LOOP_DIR"
cat > "$LOOP_DIR/loop-results.tsv" <<'TSV'
# metric_direction: lower_is_better
iteration	timestamp	commit	metric	delta	status	description
0	2026-12-14T05:00:00Z	c0	120	0	baseline	initial p99
1	2026-12-14T05:05:00Z	c1	85	35	keep	pool db connections
2	2026-12-14T05:10:00Z	-	90	-5	discard	extra cache layer
TSV

# 2h. Worktree runs: one external worktree run, one duplicate realpath to LOOP_DIR, one nonexistent
WT_EXT="$TMP_ROOT/wt-worker/autoresearch/rsi-wt-ext"
mkdir -p "$WT_EXT"
touch "$WT_EXT/.ar-active"
cat > "$WT_EXT/rsi-manifest.json" <<'JSON'
{
  "run_dir": "autoresearch/rsi-wt-ext",
  "status": "active",
  "direction": "higher_is_better",
  "baseline": { "metric": 0.50 },
  "incumbent": { "metric": 0.62 }
}
JSON
cat > "$WT_EXT/rsi-results.tsv" <<'TSV'
# metric_direction: higher_is_better
iteration	timestamp	commit	metric	delta	confirm	guard	guard_metric	status	description
0	2026-12-14T05:30:00Z	w0	0.50	0	-	pass	-	baseline	wt base
1	2026-12-14T05:35:00Z	w1	0.62	0.12	pass	pass	-	keep	wt gain
TSV

# Symlink pointing to LOOP_DIR to test realpath deduplication
ln -s "$LOOP_DIR" "$TMP_ROOT/loop-symlink"

node -e '
  const fs = require("fs");
  const entries = [
    { run_dir_abs: process.argv[1], repo_root: process.argv[2], created_at: "2026-12-14T05:30:00Z" },
    { run_dir_abs: process.argv[3], repo_root: process.argv[4], created_at: "2026-12-14T05:00:00Z" },
    { run_dir_abs: "/nonexistent/path/autoresearch/rsi-gone", repo_root: "/nonexistent", created_at: "2026-12-14T00:00:00Z" }
  ];
  fs.writeFileSync(process.argv[5], JSON.stringify(entries, null, 2));
' "$WT_EXT" "$TMP_ROOT/wt-worker" "$TMP_ROOT/loop-symlink" "$WS" "$AR/.worktree-runs.json"

printf '\n=== 3. Verify default root, explicit root, JSON/MD/TEXT outputs, and all artifact types ===\n'
RC=0
JSON_DEFAULT=$(cd "$WS" && node "$EVAL_TSV" audit-runs --format json --pretty) || RC=$?
[[ "$RC" -eq 0 ]] && pass "audit-runs default root exits 0" || fail "audit-runs default root exits 0 (rc=$RC)"

assert_js "$JSON_DEFAULT" 'data.root_dir === "autoresearch" && data.total === 8 && typeof data.scanned_at === "string"' "default root discovers exactly 8 unique runs (skips sim, hidden, unrecognized, missing worktree, dedupes symlink)"
assert_js "$JSON_DEFAULT" 'data.runs.filter(r => r.run === "loop-261214-0500").length === 1 && data.runs.find(r => r.run === "loop-261214-0500").worktree === true' "realpath deduplication merges worktree:true without duplicate entry"
assert_js "$JSON_DEFAULT" 'data.runs.find(r => r.run === "rsi-wt-ext")?.worktree === true && data.runs.find(r => r.run === "rsi-wt-ext")?.status === "active"' "external worktree run discovered with worktree:true and status:active"
assert_js "$JSON_DEFAULT" '(() => {
  const r = data.runs.find(x => x.run === "rsi-bad");
  if (!r) return false;
  const b = r.blockers.join("|");
  return r.type === "rsi" && r.status === "needs-attention" &&
    b.includes("guard-fail(1)") && b.includes("verifier-tampered(1)") &&
    b.includes("crash(1)") && b.includes("latest:crash") &&
    b.includes("critic:REJECT_CHEAT") && b.includes("PIVOT_RECOMMENDED");
})()' "rsi-bad surfaces TSV guard-fail/verifier-tampered/crash + latest + critic REJECT_CHEAT + PIVOT_RECOMMENDED"
assert_js "$JSON_DEFAULT" '(() => {
  const r = data.runs.find(x => x.run === "rsi-revise");
  return r && r.status === "needs-attention" && r.blockers.includes("critic:REVISE");
})()' "rsi-revise surfaces critic:REVISE blocker"
assert_js "$JSON_DEFAULT" '(() => {
  const r = data.runs.find(x => x.run === "discover-261214-0300");
  return r && r.type === "discover" && r.status === "needs-attention" &&
    r.progress.includes("3/5 probes") && r.progress.includes("G2 KILLED") &&
    r.blockers.includes("stage:G2_full:KILLED") && r.headline_delta.includes("0.28 -> 0.48");
})()' "discover run surfaces discovery-state probes + oracle headroom + stage-ledger KILLED"
assert_js "$JSON_DEFAULT" '(() => {
  const r = data.runs.find(x => x.run === "reason-schema-a");
  return r && r.type === "reason" && r.status === "converged" &&
    r.headline_delta.includes("Hybrid sparse+dense") && r.next_action.includes("plan");
})()' "reason Schema A (selected_direction + next_recommended_stage + stop_reason) parsed"
assert_js "$JSON_DEFAULT" '(() => {
  const r = data.runs.find(x => x.run === "reason-schema-b");
  return r && r.type === "reason" && r.status === "converged" &&
    r.progress.includes("round 4") && r.headline_delta.includes("event-sourced");
})()' "reason Schema B (findings[] + config.stop_reason + rounds_completed) parsed"
assert_js "$JSON_DEFAULT" '(() => {
  const r = data.runs.find(x => x.run === "reason-midrun");
  return r && r.type === "reason" && r.status === "active" &&
    r.progress.includes("round 2") && r.headline_delta.includes("Candidate-A");
})()' "reason TSV-only mid-run fallback parsed"
assert_js "$JSON_DEFAULT" '(() => {
  const r = data.runs.find(x => x.run === "loop-261214-0500");
  return r && r.type === "loop" && r.status === "completed" &&
    r.progress.includes("iter 2 (1 keep)") && r.headline_delta.includes("120 -> 85");
})()' "loop TSV run parsed with lower_is_better best metric"

# Pretty JSON formatting check (multi-line)
LINE_COUNT=$(printf '%s\n' "$JSON_DEFAULT" | wc -l | tr -d ' ')
[[ "$LINE_COUNT" -gt 10 ]] && pass "--pretty produces multi-line JSON ($LINE_COUNT lines)" || fail "--pretty failed to indent JSON"

# Explicit root + default md format
RC=0
MD_OUT=$(node "$EVAL_TSV" audit-runs "$AR") || RC=$?
[[ "$RC" -eq 0 ]] && pass "audit-runs explicit root (default md) exits 0" || fail "audit-runs explicit root exits 0 (rc=$RC)"
if printf '%s' "$MD_OUT" | grep -q '| Run | Type | Status | Progress | Headline Delta | Blockers / Warnings | Next Action |'; then
  pass "md output includes 7-column triage table header"
else
  fail "md output missing expected 7-column header"
fi
MD_WORDS=$(printf '%s' "$MD_OUT" | wc -w | tr -d ' ')
[[ "$MD_WORDS" -lt 300 ]] && pass "md table stays compact ($MD_WORDS words for 8 runs)" || fail "md table too verbose ($MD_WORDS words)"

# Text format
RC=0
TXT_OUT=$(node "$EVAL_TSV" audit-runs "$AR" --format text) || RC=$?
[[ "$RC" -eq 0 ]] && pass "audit-runs --format text exits 0" || fail "audit-runs --format text exits 0 (rc=$RC)"
if printf '%s' "$TXT_OUT" | grep -q 'rsi-bad' && printf '%s' "$TXT_OUT" | grep -q 'total=8'; then
  pass "text output lists runs and totals"
else
  fail "text output missing expected summary ($TXT_OUT)"
fi

printf '\n=== 4. Verify --since and --type filters ===\n'
# Backdate loop-261214-0500 to 10 days ago using node
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const old = new Date(Date.now() - 10 * 86400 * 1000);
  fs.utimesSync(p, old, old);
' "$LOOP_DIR/loop-results.tsv"

JSON_SINCE_24H=$(node "$EVAL_TSV" audit-runs "$AR" --since 24h --format json)
assert_js "$JSON_SINCE_24H" 'data.total === 7 && !data.runs.some(r => r.run === "loop-261214-0500")' "--since 24h excludes 10-day-old run"

JSON_SINCE_7D=$(node "$EVAL_TSV" audit-runs "$AR" --since 7d --format json)
assert_js "$JSON_SINCE_7D" 'data.total === 7 && !data.runs.some(r => r.run === "loop-261214-0500")' "--since 7d excludes 10-day-old run"

TODAY_UTC=$(node -e 'process.stdout.write(new Date().toISOString().slice(0, 10))')
JSON_SINCE_DATE=$(node "$EVAL_TSV" audit-runs "$AR" --since "$TODAY_UTC" --format json)
assert_js "$JSON_SINCE_DATE" 'data.total === 7 && !data.runs.some(r => r.run === "loop-261214-0500")' "--since YYYY-MM-DD excludes 10-day-old run"

JSON_TYPE=$(node "$EVAL_TSV" audit-runs "$AR" --type discover,reason --format json)
assert_js "$JSON_TYPE" 'data.total === 4 && data.runs.every(r => r.type === "discover" || r.type === "reason")' "--type discover,reason filters to 4 runs"

printf '\n=== 5. Verify fail-soft behavior on truncated/corrupt JSON ===\n'
CORRUPT_DIR="$AR/rsi-corrupt"
mkdir -p "$CORRUPT_DIR"
printf '{"status": "active", "incumbent": ' > "$CORRUPT_DIR/rsi-manifest.json"
printf '{bad worktree json' > "$AR/.worktree-runs.json"

RC=0
CORRUPT_JSON=$(node "$EVAL_TSV" audit-runs "$AR" --format json) || RC=$?
[[ "$RC" -eq 0 ]] && pass "corrupt JSON and corrupt .worktree-runs.json still exit 0" || fail "corrupt JSON caused non-zero exit ($RC)"
assert_js "$CORRUPT_JSON" '(() => {
  const r = data.runs.find(x => x.run === "rsi-corrupt");
  return r && r.status === "corrupt" && r.blockers.includes("corrupt/incomplete:rsi-manifest.json");
})()' "corrupt JSON recorded as corrupt/incomplete:rsi-manifest.json with status=corrupt"

printf '\n=== 6. Verify evals.md --audit-runs fast-path and AskUserQuestion literal ===\n'
if grep -q -- '--audit-runs' "$EVALS_MD" && grep -q 'eval-tsv.mjs audit-runs' "$EVALS_MD"; then
  pass "evals.md documents --audit-runs fast-path"
else
  fail "evals.md missing --audit-runs fast-path"
fi

AUDIT_LINE=$(grep -n -- '--audit-runs' "$EVALS_MD" | head -n1 | cut -d: -f1)
ASK_LINE=$(grep -n 'AskUserQuestion' "$EVALS_MD" | head -n1 | cut -d: -f1)
if [[ -n "$AUDIT_LINE" && -n "$ASK_LINE" && "$AUDIT_LINE" -lt "$ASK_LINE" ]]; then
  pass "--audit-runs fast-path appears before AskUserQuestion (line $AUDIT_LINE < $ASK_LINE)"
else
  fail "--audit-runs must appear before AskUserQuestion ($AUDIT_LINE vs $ASK_LINE)"
fi

if grep -q 'ask_question' "$EVALS_MD"; then
  fail "evals.md must NOT contain ask_question"
else
  pass "evals.md preserves literal AskUserQuestion (no ask_question)"
fi

printf '\n=== 7. Verify eval-audit.mjs P1/P4 exports & validateOutPath ===\n'
EA_EXPORTS=$(node --input-type=module -e '
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ALL_CONTROL_PLANE_BASENAMES,
  PROBE_RESULT_REL_RE,
  VIEWER_EXTRA_DENY_RE,
  validateOutPath,
} from "./scripts/rsi-lib/eval-audit.mjs";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ar-ea-exp-"));
const matchesHoldout = (rel, pats) => pats.some((p) => rel.includes(p));
const prev = process.env.AR_PROTECTED_PATTERNS;
process.env.AR_PROTECTED_PATTERNS = "secret_fixture";
try {
  const checks = {
    count: ALL_CONTROL_PLANE_BASENAMES.length,
    unique: new Set(ALL_CONTROL_PLANE_BASENAMES).size,
    hasAttest: ALL_CONTROL_PLANE_BASENAMES.includes("eval-attest.jsonl"),
    probeMatch: PROBE_RESULT_REL_RE.test("autoresearch/rsi-x/probes/p1.result.json"),
    viewerDenyMatch: VIEWER_EXTRA_DENY_RE.test("autoresearch/rsi-x/repairs/r.html"),
    denyAttest: !validateOutPath(tmp, "autoresearch/rsi-x/eval-attest.jsonl", [], matchesHoldout).ok,
    denyProbe: !validateOutPath(tmp, "autoresearch/rsi-x/probes/p1.result.json", [], matchesHoldout, { denyAllControlPlane: true }).ok,
    denyExt: !validateOutPath(tmp, "autoresearch/rsi-x/lineage.txt", [], matchesHoldout, { allowedExts: [".html", ".htm"] }).ok,
    denyProtHash: !validateOutPath(tmp, "evals/fix.html", [], matchesHoldout, { protectedHashes: { "evals/fix.html": "abc" }, allowedExts: [".html"] }).ok,
    denyArProt: !validateOutPath(tmp, "data/secret_fixture.html", [], matchesHoldout, { allowedExts: [".html"] }).ok,
    denyRepairHtml: !validateOutPath(tmp, "autoresearch/rsi-x/repairs/x.html", [], matchesHoldout, { allowedExts: [".html"], extraDenyRe: VIEWER_EXTRA_DENY_RE }).ok,
    allowHtml: validateOutPath(tmp, "autoresearch/rsi-x/lineage.html", [], matchesHoldout, { allowedExts: [".html", ".htm"], denyAllControlPlane: true, extraDenyRe: VIEWER_EXTRA_DENY_RE }).ok,
  };
  console.log(JSON.stringify(checks));
} finally {
  if (prev === undefined) delete process.env.AR_PROTECTED_PATTERNS; else process.env.AR_PROTECTED_PATTERNS = prev;
  fs.rmSync(tmp, { recursive: true, force: true });
}
')
assert_js "$EA_EXPORTS" 'data.count === 27 && data.unique === 27 && data.hasAttest && data.probeMatch && data.viewerDenyMatch && data.denyAttest && data.denyProbe && data.denyExt && data.denyProtHash && data.denyArProt && data.denyRepairHtml && data.allowHtml' "eval-audit.mjs exports 27 control-plane basenames, PROBE_RESULT_REL_RE, VIEWER_EXTRA_DENY_RE, and strict validateOutPath"

printf '\n=== Summary: %d/%d passed ===\n' "$PASS" "$TOTAL"
[[ "$FAIL" -eq 0 ]]
