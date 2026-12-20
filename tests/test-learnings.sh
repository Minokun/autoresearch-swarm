#!/usr/bin/env bash
# Verification suite for scripts/learnings.mjs (Upgrade 2 + deterministic memory metabolism).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
LEARNINGS_JS="$REPO_ROOT/scripts/learnings.mjs"
KNOWLEDGE_LOOP_MD="$REPO_ROOT/.claude/skills/autoresearch/references/knowledge-loop.md"

PASS=0; FAIL=0; TOTAL=0
pass() { printf '  PASS: %s\n' "$1"; PASS=$((PASS + 1)); TOTAL=$((TOTAL + 1)); }
fail() { printf '  FAIL: %s\n' "$1"; FAIL=$((FAIL + 1)); TOTAL=$((TOTAL + 1)); }

TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/autoresearch-learnings-test-XXXXXX")
trap 'rm -rf "$TMP_ROOT"' EXIT

printf '\n--- learnings.mjs: basic query & legacy compatibility ---\n'

MISSING_FILE="$TMP_ROOT/missing/LEARNINGS.md"
Q_EMPTY=$(node "$LEARNINGS_JS" query "$MISSING_FILE" --query "reranker")
node -e '
const d = JSON.parse(process.argv[1]);
if (d.total !== 0 || d.matched !== 0 || d.pinned_tokens !== 0 || d.total_tokens_est !== 0 || d.superseded_filtered !== 0) process.exit(1);
' "$Q_EMPTY" \
  && pass "query on missing file exits 0 with zero counts and extended schema" \
  || fail "query on missing file failed"

[[ ! -e "$MISSING_FILE" && ! -e "$(dirname "$MISSING_FILE")/.learnings.lock" ]] \
  && pass "query on missing file performs zero writes" \
  || fail "query on missing file created files"

LEGACY_FILE="$TMP_ROOT/legacy/LEARNINGS.md"
mkdir -p "$(dirname "$LEGACY_FILE")"
cat > "$LEGACY_FILE" <<'EOF'
# Autoresearch Learnings

- [2026-11-28] [VALIDATED] (loop-01) Legacy validated rule one
- [2026-11-29] [DEAD_END] (loop-02) Legacy dead end two
- [2026-11-30] [DECISION] (loop-03) Legacy decision three
EOF

Q_LEG=$(node "$LEARNINGS_JS" query "$LEGACY_FILE" --query "validated")
node -e '
const d = JSON.parse(process.argv[1]);
if (d.total !== 3 || d.matched !== 3) process.exit(1);
if (!d.entries.some(e => e.id === null && e.scope === "*" && e.summary === "Legacy validated rule one")) process.exit(1);
' "$Q_LEG" \
  && pass "parseEntries/query backward-compatible with legacy 4-group lines" \
  || fail "legacy 4-group parsing failed"

APP_LEG=$(node "$LEARNINGS_JS" append "$LEGACY_FILE" --type CORRECTION --source loop-04 --summary "Always validate scope tokens")
node -e '
const d = JSON.parse(process.argv[1]);
if (d.status !== "appended" || d.id !== "L-004" || d.next_id !== 5 || d.total !== 4) process.exit(1);
if (!d.entry.includes("[L-004] [CORRECTION] (loop-04) Always validate scope tokens")) process.exit(1);
' "$APP_LEG" \
  && pass "append on legacy file without next_id computes max(ids, len)+1 (L-004) and omits default * scope" \
  || fail "append on legacy file failed"

grep -q '<!-- next_id: 5 -->' "$LEGACY_FILE" \
  && pass "next_id comment persisted in LEARNINGS.md" \
  || fail "next_id comment missing"

printf '\n--- learnings.mjs: scope validation, dedup, and antigravity compat ---\n'

SCOPED_FILE="$TMP_ROOT/scoped/LEARNINGS.md"
! node "$LEARNINGS_JS" append "$SCOPED_FILE" --type VALIDATED --source r1 --scope "bad scope" --summary "x" >/dev/null 2>&1 \
  && ! node "$LEARNINGS_JS" append "$SCOPED_FILE" --type VALIDATED --source r1 --scope "bad]scope" --summary "x" >/dev/null 2>&1 \
  && ! node "$LEARNINGS_JS" append "$SCOPED_FILE" --type VALIDATED --source r1 --scope "" --summary "x" >/dev/null 2>&1 \
  && pass "invalid --scope (whitespace, ']', empty) rejected with non-zero exit" \
  || fail "invalid --scope was not rejected"

S1=$(node "$LEARNINGS_JS" append "$SCOPED_FILE" --type VALIDATED --source r1 --scope "scripts/*.mjs" --summary "Use atomic rename on writes")
S2=$(node "$LEARNINGS_JS" append "$SCOPED_FILE" --type VALIDATED --source r2 --scope "hooks/*.cjs" --summary "Use atomic rename on writes")
S3=$(node "$LEARNINGS_JS" append "$SCOPED_FILE" --type VALIDATED --source r3 --scope "*" --summary "Use atomic rename on writes")
S_DUP=$(node "$LEARNINGS_JS" append "$SCOPED_FILE" --type VALIDATED --source r4 --scope "scripts/*.mjs" --summary "  use   atomic rename on writes ")
node -e '
const s1 = JSON.parse(process.argv[1]);
const s2 = JSON.parse(process.argv[2]);
const s3 = JSON.parse(process.argv[3]);
const sd = JSON.parse(process.argv[4]);
if (s1.status !== "appended" || s2.status !== "appended" || s3.status !== "appended") process.exit(1);
if (!s1.entry.includes("[scope:scripts/*.mjs]") || s3.entry.includes("[scope:")) process.exit(1);
if (sd.status !== "duplicate" || sd.total !== 3) process.exit(1);
' "$S1" "$S2" "$S3" "$S_DUP" \
  && pass "dedup keys on (type, scope, normalized_summary) without cross-scope false positives" \
  || fail "scope-aware dedup failed"

ANTIGRAV_FILE="$TMP_ROOT/antigrav/LEARNINGS.md"
A1=$(node "$LEARNINGS_JS" append "$ANTIGRAV_FILE" --type VALIDATED --source loop-261130-01 --summary "Hybrid BM25+reranker improved recall by +8%")
A_DUP=$(node "$LEARNINGS_JS" append "$ANTIGRAV_FILE" --type VALIDATED --source loop-261130-02 --summary "hybrid bm25+reranker improved recall by +8%")
A2=$(node "$LEARNINGS_JS" append "$ANTIGRAV_FILE" --type DEAD_END --source loop-261130-03 --summary "Increasing chunk size to 4096 hurt latency without recall gain")
Q_AG=$(node "$LEARNINGS_JS" query "$ANTIGRAV_FILE" --query "reranker recall" --limit 1)
node -e '
const a1 = JSON.parse(process.argv[1]);
const ad = JSON.parse(process.argv[2]);
const a2 = JSON.parse(process.argv[3]);
const q = JSON.parse(process.argv[4]);
if (a1.status !== "appended" || ad.status !== "duplicate" || a2.total !== 2) process.exit(1);
if (q.matched !== 1 || !q.entries[0].summary.includes("BM25+reranker")) process.exit(1);
' "$A1" "$A_DUP" "$A2" "$Q_AG" \
  && pass "backward-compatible query --query --limit 1 matches test-antigravity.sh contract" \
  || fail "test-antigravity.sh compatibility failed"

printf '\n--- learnings.mjs: os.tmpdir() locking, stale recovery, concurrency ---\n'

CONC_FILE="$TMP_ROOT/conc/LEARNINGS.md"
mkdir -p "$(dirname "$CONC_FILE")"
touch "$CONC_FILE"
LOCK_PATH=$(node -e '
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const real = fs.realpathSync(process.argv[1]);
const hash = crypto.createHash("sha256").update(real).digest("hex");
process.stdout.write(path.join(os.tmpdir(), `ar-learnings-${hash}.lock`));
' "$CONC_FILE")

# Pre-create a stale lockfile (>30s old) in os.tmpdir()
node -e '
const fs = require("fs");
const p = process.argv[1];
const staleMs = Date.now() - 35000;
fs.writeFileSync(p, JSON.stringify({ pid: 999999, token: "stale-tok", timestamp: staleMs }), "utf8");
const past = new Date(staleMs);
fs.utimesSync(p, past, past);
' "$LOCK_PATH"

STALE_RES=$(node "$LEARNINGS_JS" append "$CONC_FILE" --type VALIDATED --source stale-test --summary "Recovered from stale lock")
node -e '
const d = JSON.parse(process.argv[1]);
if (d.status !== "appended" || d.id !== "L-001") process.exit(1);
' "$STALE_RES" && [[ ! -e "$LOCK_PATH" && ! -e "$(dirname "$CONC_FILE")/.learnings.lock" ]] \
  && pass "stale (>30s) lock in os.tmpdir() recovered and cleaned up with zero repo .learnings.lock" \
  || fail "stale lock recovery failed"

# Concurrent writers stress test (6 parallel processes)
PIDS=()
for i in 1 2 3 4 5 6; do
  node "$LEARNINGS_JS" append "$CONC_FILE" --type VALIDATED --source "worker-$i" --summary "Concurrent insight number $i" >/dev/null &
  PIDS+=($!)
done
ALL_OK=0
for pid in "${PIDS[@]}"; do
  wait "$pid" || ALL_OK=1
done

node -e '
const fs = require("fs");
const text = fs.readFileSync(process.argv[1], "utf8");
const ids = [...text.matchAll(/\[(L-\d+)\]/g)].map(m => m[1]);
const uniq = new Set(ids);
if (ids.length !== 7 || uniq.size !== 7) process.exit(1);
if (!text.includes("<!-- next_id: 8 -->")) process.exit(1);
' "$CONC_FILE" && [[ "$ALL_OK" == "0" && ! -e "$LOCK_PATH" && ! -e "$(dirname "$CONC_FILE")/.learnings.lock" ]] \
  && pass "6 concurrent appends serialized cleanly via os.tmpdir() lock with monotonic IDs L-001..L-007" \
  || fail "concurrent append locking failed"

printf '\n--- learnings.mjs: safe --resolve-origin in linked worktree ---\n'

ORIGIN_REPO="$TMP_ROOT/origin-repo"
WT_DIR="$TMP_ROOT/linked-wt"
mkdir -p "$ORIGIN_REPO/autoresearch"
git -C "$ORIGIN_REPO" init -q
git -C "$ORIGIN_REPO" config user.name test
git -C "$ORIGIN_REPO" config user.email test@example.com
echo "# Autoresearch Learnings" > "$ORIGIN_REPO/autoresearch/LEARNINGS.md"
git -C "$ORIGIN_REPO" add -A
git -C "$ORIGIN_REPO" commit -qm init
git -C "$ORIGIN_REPO" worktree add -q -b feat-mem "$WT_DIR"

# Without --resolve-origin: writes to worktree file
NO_ORIG=$(node "$LEARNINGS_JS" append "$WT_DIR/autoresearch/LEARNINGS.md" --type VALIDATED --source wt-local --summary "Worktree local only")
# With --resolve-origin on <wt>/autoresearch/LEARNINGS.md: redirects to origin repo
WITH_ORIG=$(node "$LEARNINGS_JS" append "$WT_DIR/autoresearch/LEARNINGS.md" --resolve-origin --type VALIDATED --source coord --summary "Redirected to origin repo")
# With --resolve-origin on arbitrary explicit path: NEVER hijacks
EXT_PATH="$TMP_ROOT/external/LEARNINGS.md"
EXT_RES=$(node "$LEARNINGS_JS" append "$EXT_PATH" --resolve-origin --type VALIDATED --source ext --summary "External path stays external")
# With --resolve-origin on non-standard path inside worktree: NEVER hijacks
WT_OTHER="$WT_DIR/notes/LEARNINGS.md"
WT_OTHER_RES=$(node "$LEARNINGS_JS" append "$WT_OTHER" --resolve-origin --type VALIDATED --source other --summary "Non-autoresearch path inside worktree stays local")

grep -q "Worktree local only" "$WT_DIR/autoresearch/LEARNINGS.md" \
  && ! grep -q "Redirected to origin repo" "$WT_DIR/autoresearch/LEARNINGS.md" \
  && grep -q "Redirected to origin repo" "$ORIGIN_REPO/autoresearch/LEARNINGS.md" \
  && [[ -f "$EXT_PATH" && -f "$WT_OTHER" ]] \
  && ! grep -q "External path stays external" "$ORIGIN_REPO/autoresearch/LEARNINGS.md" \
  && ! grep -q "Non-autoresearch path" "$ORIGIN_REPO/autoresearch/LEARNINGS.md" \
  && pass "--resolve-origin strictly redirects <worktree>/autoresearch/LEARNINGS.md without hijacking /tmp or other paths" \
  || fail "--resolve-origin path guard failed"

printf '\n--- learnings.mjs: CJK token budget, pinned <=40%%, scope tiering, BM25 ---\n'

BUDGET_FILE="$TMP_ROOT/budget/LEARNINGS.md"
# Unrelated scope correction (should NOT be pinned for scripts/learnings.mjs)
node "$LEARNINGS_JS" append "$BUDGET_FILE" --type CORRECTION --source r1 --scope "docs/*.md" --summary "Docs only correction should not pin for scripts" >/dev/null
# Wildcard correction (tier 1)
node "$LEARNINGS_JS" append "$BUDGET_FILE" --type CORRECTION --source r2 --scope "*" --summary "Global wildcard correction rule" >/dev/null
# Glob matching dead-end (tier 2)
node "$LEARNINGS_JS" append "$BUDGET_FILE" --type DEAD_END --source r3 --scope "scripts/*.mjs" --summary "Scripts glob dead end warning" >/dev/null
# Exact scope correction (tier 3)
node "$LEARNINGS_JS" append "$BUDGET_FILE" --type CORRECTION --source r4 --scope "scripts/learnings.mjs" --summary "Exact file correction must pin first" >/dev/null
# Long CJK correction to test <=40% pin cap (40 CJK chars ~ 60 tokens + header ~ 18 tokens = ~78 tokens)
CJK_STR="中文测试长规则提示用于验证令牌预算限制与置顶上限约束必须严格生效不超标"
node "$LEARNINGS_JS" append "$BUDGET_FILE" --type CORRECTION --source r5 --scope "scripts/learnings.mjs" --summary "$CJK_STR$CJK_STR" >/dev/null
# Validated entries for BM25 fill
node "$LEARNINGS_JS" append "$BUDGET_FILE" --type VALIDATED --source r6 --scope "scripts/learnings.mjs" --summary "BM25 ranking with scope bonus selects relevant validated rule" >/dev/null
node "$LEARNINGS_JS" append "$BUDGET_FILE" --type VALIDATED --source r7 --scope "other/*.py" --summary "Unrelated python rule" >/dev/null

BEFORE_HASH=$(shasum -a 256 "$BUDGET_FILE" | awk '{print $1}')
Q_BUDGET=$(node "$LEARNINGS_JS" query "$BUDGET_FILE" --scope "scripts/learnings.mjs" --query "BM25 scope" --max-tokens 250)
AFTER_HASH=$(shasum -a 256 "$BUDGET_FILE" | awk '{print $1}')

[[ "$BEFORE_HASH" == "$AFTER_HASH" ]] \
  && pass "query performs zero writes on LEARNINGS.md" \
  || fail "query modified LEARNINGS.md"

node -e '
const d = JSON.parse(process.argv[1]);
// max_tokens = 250 => pin budget = floor(250 * 0.4) = 100
if (d.pinned_tokens > 100) process.exit(1);
if (d.total_tokens_est > 250) process.exit(1);
if (d.pinned_tokens <= 0) process.exit(1);
const pinned = d.entries.filter(e => e.pinned);
if (pinned.length === 0) process.exit(1);
// Must not pin docs/*.md
if (pinned.some(e => e.scope === "docs/*.md")) process.exit(1);
// First pinned entry must be exact scope match (tier 3)
if (pinned[0].scope !== "scripts/learnings.mjs" || pinned[0].scope_tier !== 3) process.exit(1);
// BM25 + scope bonus entry should be present in non-pinned fill
if (!d.entries.some(e => !e.pinned && e.summary.includes("BM25 ranking"))) process.exit(1);
' "$Q_BUDGET" \
  && pass "query enforces <=40% pinned sub-budget, CJK token cap, exact>glob>* ordering, and BM25 fill" \
  || fail "query budget/pinning/ranking assertions failed"

printf '\n--- learnings.mjs: supersede & deterministic consolidate ---\n'

META_FILE="$TMP_ROOT/meta/LEARNINGS.md"
node "$LEARNINGS_JS" append "$META_FILE" --type VALIDATED --source m1 --summary "Old threshold 0.5 works" >/dev/null
node "$LEARNINGS_JS" append "$META_FILE" --type CORRECTION --source m2 --summary "Threshold 0.7 replaces 0.5" >/dev/null
node "$LEARNINGS_JS" append "$META_FILE" --type DECISION --source m3 --summary "Keep holdout isolated" >/dev/null
# Manually inject a normalized duplicate of L-003 (older date) to simulate pre-dedup history
cat >> "$META_FILE" <<'EOF'
- [2026-12-08] [L-004] [DECISION] (m4)   keep   holdout   isolated
EOF

! node "$LEARNINGS_JS" supersede "$META_FILE" --id L-001 --by L-999 >/dev/null 2>&1 \
  && ! node "$LEARNINGS_JS" supersede "$META_FILE" --id L-001 --by L-001 >/dev/null 2>&1 \
  && pass "supersede validates both IDs exist and rejects self-supersede" \
  || fail "supersede validation failed"

SUP_RES=$(node "$LEARNINGS_JS" supersede "$META_FILE" --id L-001 --by L-002)
node -e '
const d = JSON.parse(process.argv[1]);
if (d.status !== "superseded" || !d.entry.endsWith("[superseded_by:L-002]")) process.exit(1);
' "$SUP_RES" \
  && pass "supersede appends [superseded_by:L-002] preserving original line" \
  || fail "supersede output failed"

Q_SUP=$(node "$LEARNINGS_JS" query "$META_FILE" --query "threshold")
node -e '
const d = JSON.parse(process.argv[1]);
if (d.superseded_filtered !== 1) process.exit(1);
if (d.entries.some(e => e.id === "L-001")) process.exit(1);
if (!d.entries.some(e => e.id === "L-002")) process.exit(1);
' "$Q_SUP" \
  && pass "query filters out superseded_by entries and reports superseded_filtered" \
  || fail "query superseded filtering failed"

# Dry-run consolidate must not mutate files
META_HASH_BEFORE=$(shasum -a 256 "$META_FILE" | awk '{print $1}')
DRY_RES=$(node "$LEARNINGS_JS" consolidate "$META_FILE")
META_HASH_AFTER=$(shasum -a 256 "$META_FILE" | awk '{print $1}')
[[ "$META_HASH_BEFORE" == "$META_HASH_AFTER" && ! -e "$(dirname "$META_FILE")/LEARNINGS-archive.md" ]] \
  && node -e '
const d = JSON.parse(process.argv[1]);
if (d.applied !== false || d.duplicates_folded !== 1 || d.superseded_archived !== 1 || d.kept !== 2) process.exit(1);
' "$DRY_RES" \
  && pass "consolidate dry-run previews folded duplicates & archived entries with zero writes" \
  || fail "consolidate dry-run failed"

# Apply consolidation
APPLY_RES=$(node "$LEARNINGS_JS" consolidate "$META_FILE" --apply)
node -e '
const fs = require("fs");
const d = JSON.parse(process.argv[1]);
if (d.status !== "consolidated" || d.applied !== true || d.duplicates_folded !== 1 || d.superseded_archived !== 1 || d.kept !== 2 || d.next_id !== 5) process.exit(1);
const text = fs.readFileSync(process.argv[2], "utf8");
const i2 = text.indexOf("[L-002]");
const i4 = text.indexOf("[L-004]");
if (i2 < 0 || i4 < 0 || i2 >= i4) process.exit(1);
' "$APPLY_RES" "$META_FILE" \
  && grep -q '\[L-001\]' "$(dirname "$META_FILE")/LEARNINGS-archive.md" \
  && ! grep -q '\[L-001\]' "$META_FILE" \
  && ! grep -q '\[L-003\]' "$META_FILE" \
  && grep -q '\[L-004\]' "$META_FILE" \
  && grep -q '\[L-002\]' "$META_FILE" \
  && pass "consolidate --apply folds duplicates (keeps newest L-004 in original order), archives L-001, preserves active L-002" \
  || fail "consolidate --apply failed"

# Next append after consolidation must NOT reuse archived/folded IDs
AFTER_CONSOL=$(node "$LEARNINGS_JS" append "$META_FILE" --type VALIDATED --source m5 --summary "Post consolidation entry")
node -e '
const d = JSON.parse(process.argv[1]);
if (d.status !== "appended" || d.id !== "L-005" || d.next_id !== 6) process.exit(1);
' "$AFTER_CONSOL" \
  && pass "subsequent append after consolidate --apply assigns L-005 without reusing archived IDs" \
  || fail "monotonic next_id after consolidate failed"

# Also test --resolve-origin on supersede and consolidate --apply from linked worktree
WT_SUP=$(node "$LEARNINGS_JS" append "$WT_DIR/autoresearch/LEARNINGS.md" --resolve-origin --type CORRECTION --source coord2 --summary "Replaces first entry")
SUP_WT_RES=$(node "$LEARNINGS_JS" supersede "$WT_DIR/autoresearch/LEARNINGS.md" --resolve-origin --id L-001 --by L-002)
CON_WT_RES=$(node "$LEARNINGS_JS" consolidate "$WT_DIR/autoresearch/LEARNINGS.md" --resolve-origin --apply)
[[ -f "$ORIGIN_REPO/autoresearch/LEARNINGS-archive.md" ]] \
  && grep -q '\[L-001\]' "$ORIGIN_REPO/autoresearch/LEARNINGS-archive.md" \
  && ! grep -q '\[L-001\]' "$ORIGIN_REPO/autoresearch/LEARNINGS.md" \
  && grep -q '\[L-002\]' "$ORIGIN_REPO/autoresearch/LEARNINGS.md" \
  && pass "supersede & consolidate --apply support --resolve-origin into originRepoRoot" \
  || fail "supersede/consolidate --resolve-origin failed"

printf '\n--- knowledge-loop.md documentation check ---\n'
grep -q 'CORRECTION' "$KNOWLEDGE_LOOP_MD" \
  && grep -q 'scope:<glob>' "$KNOWLEDGE_LOOP_MD" \
  && grep -q '800' "$KNOWLEDGE_LOOP_MD" \
  && grep -q '320' "$KNOWLEDGE_LOOP_MD" \
  && grep -q '\-\-resolve-origin' "$KNOWLEDGE_LOOP_MD" \
  && grep -q 'supersede' "$KNOWLEDGE_LOOP_MD" \
  && grep -q 'consolidate.*--apply' "$KNOWLEDGE_LOOP_MD" \
  && pass "knowledge-loop.md documents all Upgrade 2 & metabolic loop contracts" \
  || fail "knowledge-loop.md missing required documentation"

L_COMPACT=$(node "$LEARNINGS_JS" query "$META_FILE" --query "threshold")
L_PRETTY=$(node "$LEARNINGS_JS" query "$META_FILE" --query "threshold" --pretty)
L_ENV_PRETTY=$(AR_PRETTY_JSON=1 node "$LEARNINGS_JS" query "$META_FILE" --query "threshold")
[[ "$(printf '%s\n' "$L_COMPACT" | wc -l | tr -d ' ')" -eq 1 ]] \
  && [[ "$(printf '%s\n' "$L_PRETTY" | wc -l | tr -d ' ')" -gt 1 ]] \
  && [[ "$(printf '%s\n' "$L_ENV_PRETTY" | wc -l | tr -d ' ')" -gt 1 ]] \
  && pass "learnings.mjs emits compact JSON by default and pretty JSON with --pretty or AR_PRETTY_JSON=1" \
  || fail "learnings.mjs compact vs --pretty failed"

printf '\n--- learnings.mjs: playbook subcommand (categories, pin, dedup, cap, prune, resolve-origin) ---\n'

PB_FILE="$TMP_ROOT/playbook/playbook.md"
# Reject DEAD_END and unknown categories
DEAD_END_ERR=$(node "$LEARNINGS_JS" playbook "$PB_FILE" --category DEAD_END --source r1 --summary "Should stay in LEARNINGS" 2>&1 || true)
! node "$LEARNINGS_JS" playbook "$PB_FILE" --category DEAD_END --source r1 --summary "Should stay in LEARNINGS" >/dev/null 2>&1 \
  && ! node "$LEARNINGS_JS" playbook "$PB_FILE" --category UNKNOWN --source r1 --summary "Invalid category" >/dev/null 2>&1 \
  && printf '%s' "$DEAD_END_ERR" | grep -q 'LEARNINGS.md' \
  && pass "playbook rejects DEAD_END (pointing to LEARNINGS.md) and unknown categories" \
  || fail "playbook category validation failed"

# Create + append with [PIN] and [scope:...]
PB1=$(node "$LEARNINGS_JS" playbook "$PB_FILE" --category PROBE --source run-01 --summary "Warmup cache before timing")
PB2=$(node "$LEARNINGS_JS" playbook "$PB_FILE" --category BASELINE --pin --scope "src/*.py" --source run-02 --summary "Keep deterministic seed 42")
PB3=$(node "$LEARNINGS_JS" playbook "$PB_FILE" --category SEARCH --scope "src/ranker.py" --source run-03 --summary "Sweep alpha in [0.1, 0.5]")
PB4=$(node "$LEARNINGS_JS" playbook "$PB_FILE" --category TRAP --pin --source run-04 --summary "Avoid empty batch norm on size 1")
PB_DUP=$(node "$LEARNINGS_JS" playbook "$PB_FILE" --category BASELINE --scope "src/*.py" --source run-05 --summary "  keep deterministic   seed 42 ")
PB_DIFF_SCOPE=$(node "$LEARNINGS_JS" playbook "$PB_FILE" --category BASELINE --scope "tests/*.py" --source run-05 --summary "Keep deterministic seed 42")

node -e '
const fs = require("fs");
const [pb1, pb2, pb3, pb4, dup, diffScope, file] = process.argv.slice(1).map((s, i) => i < 6 ? JSON.parse(s) : s);
if (!pb1.ok || pb1.status !== "appended" || pb1.written !== true) process.exit(1);
if (!pb2.ok || pb2.status !== "appended" || pb2.pinned !== true) process.exit(1);
if (!pb2.entry.includes("[BASELINE] [PIN] [scope:src/*.py] (run-02) Keep deterministic seed 42")) process.exit(1);
if (!pb3.entry.includes("[SEARCH] [scope:src/ranker.py] (run-03)")) process.exit(1);
if (!pb4.entry.includes("[TRAP] [PIN] (run-04)")) process.exit(1);
if (!dup.ok || dup.status !== "duplicate" || dup.written !== false) process.exit(1);
if (!diffScope.ok || diffScope.status !== "appended" || diffScope.written !== true) process.exit(1);
const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
// 2 header lines + 5 entries = 7 lines
if (lines.length !== 7) process.exit(1);
' "$PB1" "$PB2" "$PB3" "$PB4" "$PB_DUP" "$PB_DIFF_SCOPE" "$PB_FILE" \
  && pass "playbook creates file, formats [PIN] and [scope:...], and deduplicates on (category, scope, summary)" \
  || fail "playbook create/append/format/dedup failed"

# cap_exceeded fail-closed without --prune (current 7 lines, max-lines 7 => projected 8 > 7)
PB_BEFORE_HASH=$(shasum -a 256 "$PB_FILE" | awk '{print $1}')
PB_CAP=$(node "$LEARNINGS_JS" playbook "$PB_FILE" --category PROBE --source run-06 --summary "Exceeds cap without prune" --max-lines 7)
PB_AFTER_HASH=$(shasum -a 256 "$PB_FILE" | awk '{print $1}')
[[ "$PB_BEFORE_HASH" == "$PB_AFTER_HASH" ]] \
  && node -e '
const d = JSON.parse(process.argv[1]);
if (!d.ok || d.status !== "cap_exceeded" || d.written !== false) process.exit(1);
if (d.current_lines !== 7 || d.projected_lines !== 8 || d.max_lines !== 7) process.exit(1);
' "$PB_CAP" \
  && pass "playbook fails closed (exit 0, cap_exceeded, written=false) without --prune" \
  || fail "playbook cap_exceeded fail-closed failed"

# --prune evicts oldest non-[PIN] entries in FIFO order while preserving [PIN] entries
PB_PRUNE=$(node "$LEARNINGS_JS" playbook "$PB_FILE" --category PROBE --source run-07 --summary "Newest probe after prune" --prune --max-lines 6)
node -e '
const fs = require("fs");
const d = JSON.parse(process.argv[1]);
const text = fs.readFileSync(process.argv[2], "utf8");
if (!d.ok || d.status !== "appended" || d.written !== true) process.exit(1);
// 7 -> need <= 6 after adding 1 => must evict 2 oldest non-PIN entries (run-01 PROBE, run-03 SEARCH)
if (d.evicted_count !== 2 || d.evicted.length !== 2) process.exit(1);
if (!d.evicted[0].includes("Warmup cache before timing")) process.exit(1);
if (!d.evicted[1].includes("Sweep alpha in [0.1, 0.5]")) process.exit(1);
if (!text.includes("Keep deterministic seed 42") || !text.includes("Avoid empty batch norm on size 1")) process.exit(1);
if (text.includes("Warmup cache before timing") || text.includes("Sweep alpha in [0.1, 0.5]")) process.exit(1);
if (!text.includes("Newest probe after prune")) process.exit(1);
if (d.current_lines !== 6) process.exit(1);
' "$PB_PRUNE" "$PB_FILE" \
  && pass "playbook --prune evicts oldest non-[PIN] entries FIFO while preserving [PIN]" \
  || fail "playbook --prune FIFO eviction failed"

# cap_exceeded_all_pinned when all existing entries are [PIN]
PB_ALL_PIN="$TMP_ROOT/playbook/all-pinned.md"
node "$LEARNINGS_JS" playbook "$PB_ALL_PIN" --category BASELINE --pin --source p1 --summary "Pinned one" --max-lines 5 >/dev/null
node "$LEARNINGS_JS" playbook "$PB_ALL_PIN" --category TRAP --pin --source p2 --summary "Pinned two" --max-lines 5 >/dev/null
ALL_PIN_BEFORE=$(shasum -a 256 "$PB_ALL_PIN" | awk '{print $1}')
PB_ALL_PIN_RES=$(node "$LEARNINGS_JS" playbook "$PB_ALL_PIN" --category PROBE --source p3 --summary "Cannot evict pinned" --prune --max-lines 4)
ALL_PIN_AFTER=$(shasum -a 256 "$PB_ALL_PIN" | awk '{print $1}')
[[ "$ALL_PIN_BEFORE" == "$ALL_PIN_AFTER" ]] \
  && node -e '
const d = JSON.parse(process.argv[1]);
if (!d.ok || d.status !== "cap_exceeded_all_pinned" || d.written !== false) process.exit(1);
' "$PB_ALL_PIN_RES" \
  && pass "playbook --prune returns cap_exceeded_all_pinned without overwriting when only [PIN] entries remain" \
  || fail "playbook cap_exceeded_all_pinned failed"

# --resolve-origin on autoresearch/playbook.md from a linked git worktree
PB_WT_RES=$(node "$LEARNINGS_JS" playbook "$WT_DIR/autoresearch/playbook.md" --resolve-origin --category SEARCH --source wt-coord --summary "Origin playbook from worktree")
PB_EXT_PATH="$TMP_ROOT/external/playbook.md"
PB_EXT_RES=$(node "$LEARNINGS_JS" playbook "$PB_EXT_PATH" --resolve-origin --category PROBE --source ext --summary "External playbook stays external")
node -e '
const d = JSON.parse(process.argv[1]);
if (!d.ok || d.status !== "appended" || d.written !== true) process.exit(1);
' "$PB_WT_RES" \
  && [[ ! -e "$WT_DIR/autoresearch/playbook.md" ]] \
  && grep -q "Origin playbook from worktree" "$ORIGIN_REPO/autoresearch/playbook.md" \
  && [[ -f "$PB_EXT_PATH" ]] \
  && ! grep -q "External playbook stays external" "$ORIGIN_REPO/autoresearch/playbook.md" \
  && pass "playbook --resolve-origin redirects <worktree>/autoresearch/playbook.md to origin repo without hijacking external paths" \
  || fail "playbook --resolve-origin failed"

# ============================================================================
# W2-1: LEARNINGS.utility.json MemRL utility Q-value feedback, guards & pruning
# ============================================================================
W21_DIR="$TMP_ROOT/w21-repo"
mkdir -p "$W21_DIR/autoresearch" "$W21_DIR/holdout"
(cd "$W21_DIR" && git init -q -b main && git config user.email t@example.invalid && git config user.name T && git config commit.gpgsign false)
W21_MD="$W21_DIR/autoresearch/LEARNINGS.md"
W21_PB="$W21_DIR/autoresearch/playbook.md"
node "$LEARNINGS_JS" append "$W21_MD" --type VALIDATED --scope "src/**" --source w21 --summary "Alpha feature heuristic alpha token" >/dev/null
node "$LEARNINGS_JS" append "$W21_MD" --type VALIDATED --scope "src/**" --source w21 --summary "Beta feature heuristic alpha token" >/dev/null
node "$LEARNINGS_JS" append "$W21_MD" --type CORRECTION --scope "src/**" --source w21 --summary "Never relax core guard" >/dev/null

# playbook.md / pb: rejected (exit 2)
set +e
PB_REJ=$(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_PB" --id "pb:abcdef123456" --outcome shown --event-id e1 2>&1)
PB_RC=$?
set -e
if [[ "$PB_RC" -eq 2 ]] && printf '%s' "$PB_REJ" | grep -q 'unsupported_utility_target'; then
  pass "W2-1: feedback rejects playbook.md / pb: keys with exit 2"
else
  fail "W2-1: expected exit 2 for playbook/pb: (rc=$PB_RC, out=$PB_REJ)"
fi

# Active run (direct .ar-active) blocks feedback & consolidate --apply, dry-run allowed
mkdir -p "$W21_DIR/autoresearch/rsi-live"
printf '2026-12-20T00:00:00Z\n' > "$W21_DIR/autoresearch/rsi-live/.ar-active"
printf '{"status":"active","holdout_patterns":["holdout/**"]}\n' > "$W21_DIR/autoresearch/rsi-live/rsi-manifest.json"
set +e
FB_BLK=$(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-001 --outcome shown --event-id e-live 2>&1); FB_RC=$?
CA_BLK=$(cd "$W21_DIR" && node "$LEARNINGS_JS" consolidate "$W21_MD" --apply 2>&1); CA_RC=$?
DR_OK=$(cd "$W21_DIR" && node "$LEARNINGS_JS" consolidate "$W21_MD" 2>&1); DR_RC=$?
set -e
if [[ "$FB_RC" -eq 3 && "$CA_RC" -eq 3 && "$DR_RC" -eq 0 ]] && printf '%s' "$FB_BLK" | grep -q 'active_rsi_run_blocked' && printf '%s' "$CA_BLK" | grep -q 'active_rsi_run_blocked'; then
  pass "W2-1: active RSI run blocks feedback & consolidate --apply (exit 3) while dry-run stays allowed"
else
  fail "W2-1: active-run gate failed (fb=$FB_RC, ca=$CA_RC, dr=$DR_RC)"
fi
rm -f "$W21_DIR/autoresearch/rsi-live/.ar-active"

# .worktree-runs.json active run blocks feedback
W21_EXT="$TMP_ROOT/w21-ext-run"
mkdir -p "$W21_EXT"
printf '2026-12-20T00:00:00Z\n' > "$W21_EXT/.ar-active"
printf '{"status":"active"}\n' > "$W21_EXT/rsi-manifest.json"
printf '[{"run_dir_abs":"%s"}]\n' "$W21_EXT" > "$W21_DIR/autoresearch/.worktree-runs.json"
set +e
WT_BLK=$(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-001 --outcome shown --event-id e-wt 2>&1); WT_RC=$?
set -e
if [[ "$WT_RC" -eq 3 ]] && printf '%s' "$WT_BLK" | grep -q 'active_rsi_run_blocked'; then
  pass "W2-1: .worktree-runs.json active run blocks feedback (exit 3)"
else
  fail "W2-1: .worktree-runs.json gate failed (rc=$WT_RC, out=$WT_BLK)"
fi
rm -f "$W21_DIR/autoresearch/.worktree-runs.json"

# feedback updates utility_q, deduplicates event-id, keeps query zero-write, re-ranks unpinned pool, protects CORRECTION
(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-002 --outcome helped_keep --event-id hk1 >/dev/null)
(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-002 --outcome helped_keep --event-id hk2 >/dev/null)
DUP_OUT=$(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-002 --outcome helped_keep --event-id hk2)
(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-001 --outcome misled_discard --event-id md1 >/dev/null)
(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-001 --outcome misled_discard --event-id md2 >/dev/null)
(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-001 --outcome misled_discard --event-id md3 >/dev/null)
(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-003 --outcome misled_discard --event-id cm1 >/dev/null)
(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-003 --outcome misled_discard --event-id cm2 >/dev/null)
(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-003 --outcome misled_discard --event-id cm3 >/dev/null)

MD_SHA_1=$(node -e 'const c=require("crypto"),f=require("fs");console.log(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$W21_MD")
SC_SHA_1=$(node -e 'const c=require("crypto"),f=require("fs");console.log(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$W21_DIR/autoresearch/LEARNINGS.utility.json")
Q_OUT=$(cd "$W21_DIR" && node "$LEARNINGS_JS" query "$W21_MD" --query "alpha token" --scope "src/**" --limit 5)
MD_SHA_2=$(node -e 'const c=require("crypto"),f=require("fs");console.log(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$W21_MD")
SC_SHA_2=$(node -e 'const c=require("crypto"),f=require("fs");console.log(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$W21_DIR/autoresearch/LEARNINGS.utility.json")
DRY_PRUNE=$(cd "$W21_DIR" && node "$LEARNINGS_JS" consolidate "$W21_MD")
node -e '
const dup = JSON.parse(process.argv[1]);
const q = JSON.parse(process.argv[2]);
const dry = JSON.parse(process.argv[3]);
if (dup.deduped !== 1 || dup.applied !== 0) process.exit(1);
const unpinned = q.entries.filter(e => !e.pinned);
if (unpinned.length < 2 || unpinned[0].id !== "L-002" || unpinned[1].id !== "L-001") process.exit(2);
if (!q.entries.some(e => e.pinned && e.id === "L-003")) process.exit(3);
if (!dry.prune_candidates.some(p => p.key === "L-001")) process.exit(4);
if (dry.prune_candidates.some(p => p.key === "L-003")) process.exit(5);
if (!dry.review_only_corrections.some(p => p.key === "L-003")) process.exit(6);
' "$DUP_OUT" "$Q_OUT" "$DRY_PRUNE" \
  && [[ "$MD_SHA_1" == "$MD_SHA_2" && "$SC_SHA_1" == "$SC_SHA_2" ]] \
  && pass "W2-1: feedback dedupes, re-ranks unpinned pool via utility_q, preserves zero-write query & protects [CORRECTION] from prune_candidates" \
  || fail "W2-1: utility ranking/pruning check failed ($DUP_OUT | $Q_OUT | $DRY_PRUNE)"

# Duplicate fold merges sidecar counters without double-counting on repeat consolidate
node "$LEARNINGS_JS" append "$W21_MD" --type VALIDATED --scope "src/**" --source w21b --summary "Duplicate utility item" >/dev/null
(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-004 --outcome helped_keep --event-id d1 >/dev/null)
# Manually append an identical-summary newer entry so planConsolidation folds L-004 into L-005
printf -- '- [2026-12-20] [L-005] [VALIDATED] [scope:src/**] (w21c) Duplicate utility item\n' >> "$W21_MD"
(cd "$W21_DIR" && node "$LEARNINGS_JS" feedback "$W21_MD" --id L-005 --outcome helped_keep --event-id d2 >/dev/null)
(cd "$W21_DIR" && node "$LEARNINGS_JS" consolidate "$W21_MD" --apply >/dev/null)
(cd "$W21_DIR" && node "$LEARNINGS_JS" consolidate "$W21_MD" --apply >/dev/null)
node -e '
const fs = require("fs");
const sc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if ("L-004" in sc.entries || sc.entries["L-005"]?.helped_keep !== 2) process.exit(1);
' "$W21_DIR/autoresearch/LEARNINGS.utility.json" \
  && pass "W2-1: consolidate --apply merges folded duplicate utility counters idempotently" \
  || fail "W2-1: fold counter merge failed"

# SF-10: atomic stale-lock reclamation reclaims stale lock without touching fresh lock
SF10_DIR=$(mktemp -d)
SF10_MD="$SF10_DIR/autoresearch/LEARNINGS.md"
mkdir -p "$SF10_DIR/autoresearch"
SF10_LOCK=$(node -e '
const fs=require("fs"),os=require("os"),path=require("path"),crypto=require("crypto");
const canon=fs.realpathSync(process.argv[1]);
const h=crypto.createHash("sha256").update(canon).digest("hex");
console.log(path.join(os.tmpdir(),`ar-learnings-${h}.lock`));
' "$SF10_DIR/autoresearch")
node "$LEARNINGS_JS" append "$SF10_MD" --type VALIDATED --source sf10 --summary "Seed lock test" >/dev/null
SF10_FILE_LOCK=$(node -e '
const fs=require("fs"),os=require("os"),path=require("path"),crypto=require("crypto");
const canon=fs.realpathSync(process.argv[1]);
const h=crypto.createHash("sha256").update(canon).digest("hex");
console.log(path.join(os.tmpdir(),`ar-learnings-${h}.lock`));
' "$SF10_MD")
printf '{"pid":999999,"token":"stale-tok","timestamp":1}\n' > "$SF10_FILE_LOCK"
SF10_OUT=$(node "$LEARNINGS_JS" append "$SF10_MD" --type VALIDATED --source sf10 --summary "After stale lock" 2>&1)
[[ "$SF10_OUT" == *'"status":"appended"'* && ! -e "$SF10_FILE_LOCK" && ! -e "${SF10_FILE_LOCK}.reclaim.lock" ]] \
  && pass "SF-10: atomic stale-lock reclamation clears stale lock and reclaim lock cleanly" \
  || fail "SF-10 failed ($SF10_OUT)"
rm -rf "$SF10_DIR"

printf '\nSummary: %d passed, %d failed (total %d)\n' "$PASS" "$FAIL" "$TOTAL"
[[ "$FAIL" -eq 0 ]]
