#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DISCOVER_CTL="$REPO_ROOT/scripts/discover-ctl.mjs"
EVAL_TSV="$REPO_ROOT/scripts/eval-tsv.mjs"
ORCHESTRATE="$REPO_ROOT/scripts/orchestrate.sh"

PASS=0
FAIL=0

assert_ok() {
  local label="$1"
  local cond="$2"
  if [[ "$cond" == "1" ]]; then
    printf '  PASS: %s\n' "$label"
    PASS=$((PASS + 1))
  else
    printf '  FAIL: %s\n' "$label"
    FAIL=$((FAIL + 1))
  fi
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

printf '=== test-discover-ctl.sh ===\n'

# Init temp git repo
REPO="$TMP_DIR/repo"
mkdir -p "$REPO/data" "$REPO/eval" "$REPO/src"
git -C "$REPO" init -b main >/dev/null 2>&1
git -C "$REPO" config user.email "test@example.invalid"
git -C "$REPO" config user.name "Test"
git -C "$REPO" config commit.gpgsign false

cat > "$REPO/data/dev.jsonl" <<'EOF'
{"id":"d1","x":1}
{"id":"d2","x":2}
{"id":"d3","x":3}
EOF
cat > "$REPO/data/confirm.jsonl" <<'EOF'
{"id":"c1","x":1}
{"id":"c2","x":2}
{"id":"c3","x":3}
EOF
cat > "$REPO/data/overlap.jsonl" <<'EOF'
{"id":"d1","x":1}
{"id":"c9","x":9}
EOF
cat > "$REPO/data/test_labels.json" <<'EOF'
{"secret":"holdout"}
EOF
printf 'console.log("ok");\n' > "$REPO/src/app.js"
git -C "$REPO" add -A >/dev/null 2>&1
git -C "$REPO" commit -m "init" >/dev/null 2>&1

# 1. Reject overlapping --dev-split and --confirm-split
set +e
OV_OUT=$(cd "$REPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-ov --domain cv --depth standard --metric f1 --direction higher_is_better --mpes 0.02 --dev-split data/dev.jsonl --confirm-split data/overlap.jsonl 2>&1)
OV_RC=$?
set -e
assert_ok "init rejects overlapping dev/confirm splits (rc=3)" "$([[ $OV_RC -eq 3 && "$OV_OUT" == *confirm_split_overlap_detected* ]] && echo 1 || echo 0)"

# 2. Clean init with disjoint splits + outcome-contract armed
INIT_OUT=$(cd "$REPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-t1 --domain cv --depth standard --metric f1 --direction higher_is_better --mpes 0.02 --dev-split data/dev.jsonl --confirm-split data/confirm.jsonl --holdout-pattern "data/oos_*.json")
assert_ok "init succeeds with confirm_split_verified=true and open outcome-contract" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.ok && o.confirm_split_verified && o.contract && o.probes_total===16 ? 1 : 0)' "$INIT_OUT")"

# 3. orchestrate.sh closeout-check warns on unclosed outcome-contract
CC_OPEN=$(bash "$ORCHESTRATE" closeout-check "$REPO" --run-dir autoresearch/discover-t1)
assert_ok "closeout-check flags unclosed_outcome_contract while open" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.unclosed_outcome_contract===true && o.warnings.some(w=>w.includes("unclosed_outcome_contract")) ? 1 : 0)' "$CC_OPEN")"

# 4. Lock BASELINE via 1,500-item (~110KB) JSON + 100KB pre-JSON log flood (BLOCK-C)
cat > "$REPO/eval/big_probe.mjs" <<'EOF'
const mode = process.argv[2] || 'baseline';
if (mode === 'symlink') {
  const fs = await import('node:fs');
  fs.symlinkSync('/etc/hosts', process.env.AR_PROBE_RESULT_JSON);
  process.exit(0);
}
if (mode === 'result_file') {
  const fs = await import('node:fs');
  const items = Array.from({ length: 1500 }, (_, i) => ({ id: `it_${i}`, score: 0.70, passed: i % 5 !== 0 }));
  fs.writeFileSync(process.env.AR_PROBE_RESULT_JSON, JSON.stringify({
    metric: 0.70,
    base_slice_metric: 0.75,
    slice_metrics: { s_night: 0.65, s_tiny: 0.62 },
    denominator: { total: 1500 },
    guard_passed: true,
    trigger_count: 100,
    diagnostics: { item_scores: items },
  }));
  process.stdout.write('LOG '.repeat(30000) + '\n');
  process.exit(0);
}
// 100KB log flood before final ~110KB JSON line on stdout
process.stdout.write('X'.repeat(105000) + '\n');
const baseScore = mode === 'baseline' ? 0.60 : (mode === 'confirm_base' ? 0.65 : (mode === 'confirm_good' ? 0.69 : 0.66));
const prefix = (mode === 'confirm_base' || mode === 'confirm_good') ? 'cf_' : 'it_';
const items = Array.from({ length: 1500 }, (_, i) => ({ id: `${prefix}${i}`, score: baseScore, passed: i % 3 !== 0 }));
console.log(JSON.stringify({
  metric: baseScore,
  baseline_metric: 0.01, // must be ignored!
  base_slice_metric: baseScore + 0.05,
  slice_metrics: { s_night: baseScore - 0.1, s_tiny: baseScore - 0.08 },
  denominator: { total: 1500 },
  guard_passed: true,
  trigger_count: 80,
  ...(mode === 'confirm_good' ? { split_id: 'confirm_dev' } : {}),
  diagnostics: { item_scores: items },
}));
EOF

BASE_OUT=$(cd "$REPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-t1 --id BASELINE --stage baseline --cmd "node eval/big_probe.mjs baseline")
assert_ok "BASELINE parses 1500-item (~110KB) stdout JSON after 100KB log flood" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.ok && o.baseline.metric===0.6 && o.baseline.item_ids_count===1500 ? 1 : 0)' "$BASE_OUT")"

# 5. record-state: oracle_audit, dumb_baseline, 2D POET-MC failure_manifold slices, scratchpad
RS_OUT=$(cd "$REPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-t1 \
  --oracle-audit '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}' \
  --dumb-baseline '{"name":"dumb","metric":0.61}' \
  --slice '[{"key":"s_night","support":20,"oracle_headroom":0.25},{"key":"s_tiny","support":18,"oracle_headroom":0.20}]' \
  --scratchpad '["Wave 1: focus on night + tiny slices"]')
assert_ok "record-state persists oracle_audit, dumb_baseline, POET-MC slices, scratchpad" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.ok && o.failure_manifold_count===2 ? 1 : 0)' "$RS_OUT")"

# Reject slice below POET MC support floor
set +e
RS_BAD=$(cd "$REPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-t1 --slice '{"key":"s_night","support":2,"oracle_headroom":0.25}' 2>&1)
RS_BAD_RC=$?
set -e
assert_ok "record-state rejects slice failing POET MC support floor" "$([[ $RS_BAD_RC -eq 3 && "$RS_BAD" == *poet_mc_support_failed* ]] && echo 1 || echo 0)"

# 6. propose + same-ID micro_screen -> full_dev promotion + $AR_PROBE_RESULT_JSON + symlink rejection
PROP1=$(cd "$REPO" && node "$DISCOVER_CTL" propose --run-dir autoresearch/discover-t1 --id H1 --tier micro_screen --axis A --lane cold_in_shell --change-kind structural_new --mechanism-sig "tile_1280_v1" --target-slices "s_night,s_tiny" --discriminates-fork "Does 1280 tiling lift s_night?" --hypothesis "High-res tiling lifts night recall" --rationale "Small targets blur at 640" --pred-gain 0.05 --pred-slices '{"s_night":0.06,"s_tiny":0.04}' --prior-conf 0.8)
assert_ok "propose H1 succeeds" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.ok && o.proposal_id==="H1" ? 1 : 0)' "$PROP1")"

# Symlink attack on $AR_PROBE_RESULT_JSON must be rejected and tmp cleaned
set +e
SYM_OUT=$(cd "$REPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-t1 --id H1 --stage micro_screen --cmd "node eval/big_probe.mjs symlink" 2>&1)
SYM_RC=$?
set -e
assert_ok "probe rejects symlink AR_PROBE_RESULT_JSON and cleans tmp dir" "$([[ $SYM_RC -eq 3 && "$SYM_OUT" == *probe-result-file-symlink-or-nonfile* && ! -d "$REPO/autoresearch/discover-t1/probes/H1__micro_screen.tmp" ]] && echo 1 || echo 0)"

# Valid micro_screen via $AR_PROBE_RESULT_JSON -> SCREEN_PASSED -> promote same ID H1 to full_dev
M1=$(cd "$REPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-t1 --id H1 --stage micro_screen --cmd "node eval/big_probe.mjs result_file")
assert_ok "H1 micro_screen parses AR_PROBE_RESULT_JSON (1500 items) and reaches SCREEN_PASSED" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.ok && o.status==="SCREEN_PASSED" && Math.abs(o.signed_gain-0.1)<1e-6 ? 1 : 0)' "$M1")"

F1=$(cd "$REPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-t1 --id H1 --stage full_dev --cmd "node eval/big_probe.mjs full")
assert_ok "same-ID H1 promotes cleanly to full_dev and enters qd_archive" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.ok && o.status==="CANDIDATE_TRACK" && o.archive && o.archive.admitted ? 1 : 0)' "$F1")"

# 7. Path A lazy confirm_baseline + confirm_dev + handoff-check --close --distill
CB=$(cd "$REPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-t1 --id BASELINE_CONFIRM --stage confirm_baseline --cmd "node eval/big_probe.mjs confirm_base")
assert_ok "BASELINE_CONFIRM locks disjoint confirm_baseline" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.ok && o.confirm_baseline.metric===0.65 ? 1 : 0)' "$CB")"

CD=$(cd "$REPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-t1 --id H1 --stage confirm_dev --cmd "node eval/big_probe.mjs confirm_good")
assert_ok "confirm_dev passes strict conjunction (split_id + 0% overlap + exact confirm_baseline match)" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.ok && o.confirm_dev.confirm_split_verified===true && Math.abs(o.confirm_dev.signed_gain-0.04)<1e-6 ? 1 : 0)' "$CD")"

HC=$(cd "$REPO" && node "$DISCOVER_CTL" handoff-check --run-dir autoresearch/discover-t1 --track-id T1 --receipt-id H1__full_dev --confirm-receipt-id H1__confirm_dev --probe-to-prod-gaps '[{"gap":"vram","impact":"med","guard_plan":"guard_metric"}]' --live-coupled true --close --distill)
assert_ok "handoff-check PASS via PATH_A_CONFIRM_DEV + closes contract + emits distillation" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.ok && o.verdict==="PASS" && o.gate_path==="PATH_A_CONFIRM_DEV" && o.close && o.close.contract_closed && o.close.distillation.learnings_candidates.length<=2 ? 1 : 0)' "$HC")"

# 8. eval-tsv.mjs detects early-closed discovery run as status=closed and preserves SCOPE_EXHAUSTED
INIT2=$(cd "$REPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-t2 --domain quant --depth shallow --metric sharpe --direction higher_is_better --mpes 0.1)
CLOSE2=$(cd "$REPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-t2 --reason SCOPE_EXHAUSTED)
ET_ALL=$(node "$EVAL_TSV" audit-runs "$REPO/autoresearch" --format json)
assert_ok "eval-tsv renders closed discovery run without handoff.json as status=closed" "$(node -e 'const o=JSON.parse(process.argv[1]); const r=(o.runs||[]).find(x=>String(x.dir||x.run_dir||x.name||"").includes("discover-t1")); console.log(r && r.status==="closed" && String(r.progress||"").includes("2/16 probes") ? 1 : 0)' "$ET_ALL")"
assert_ok "eval-tsv preserves SCOPE_EXHAUSTED needs-attention blocker after close --reason SCOPE_EXHAUSTED" "$(node -e 'const o=JSON.parse(process.argv[1]); const r=(o.runs||[]).find(x=>String(x.dir||x.run_dir||x.name||"").includes("discover-t2")); console.log(r && r.status==="needs-attention" && (r.blockers||[]).includes("SCOPE_EXHAUSTED") ? 1 : 0)' "$ET_ALL")"

# 9. Dead-PID lease reclaim in select (with re-chained tamper seal)
INIT3=$(cd "$REPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-t3 --domain systems --depth shallow --metric latency_ms --direction lower_is_better --mpes 5)
node -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const p = process.argv[1];
const st = JSON.parse(fs.readFileSync(p, "utf8"));
st.inflight_probes = [{ slug: "H_dead__micro_screen", id: "H_dead", stage: "micro_screen", pid: 999999999, host: require("node:os").hostname(), timeout_sec: 1, started_at: "2020-01-01T00:00:00.000Z" }];
const copy = { ...st }; delete copy.chain_tip_sha256; delete copy.chain_mode;
const canon = (v) => v === null || typeof v !== "object" ? JSON.stringify(v) : Array.isArray(v) ? "[" + v.map(canon).join(",") + "]" : "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
st.chain_mode = "sha256";
st.chain_tip_sha256 = crypto.createHash("sha256").update(canon(copy)).digest("hex");
fs.writeFileSync(p, JSON.stringify(st, null, 2) + "\n");
' "$REPO/autoresearch/discover-t3/discovery-state.json"
SEL3=$(cd "$REPO" && node "$DISCOVER_CTL" select --run-dir autoresearch/discover-t3)
assert_ok "select reclaims dead-PID lease and works on lower_is_better shallow run" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.ok && o.reclaimed_stale_leases===1 && o.budget_regime==="BALANCED" && o.hot_axis_omega_widening_exempt===true ? 1 : 0)' "$SEL3")"
cd "$REPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-t3 --reason ABORTED >/dev/null

# 10. Zero-config auto selection (--domain/--depth/--mpes omitted or auto)
QREPO="$TMP_DIR/qrepo"
mkdir -p "$QREPO/src" "$QREPO/autoresearch"
git -C "$QREPO" init -b main >/dev/null 2>&1
git -C "$QREPO" config user.email "test@example.invalid"
git -C "$QREPO" config user.name "Test"
git -C "$QREPO" config commit.gpgsign false
printf 'def run_backtest_strategy(): pass\n' > "$QREPO/src/backtest_strategy.py"
git -C "$QREPO" add -A >/dev/null 2>&1
git -C "$QREPO" commit -m "init quant" >/dev/null 2>&1

AUTO1=$(cd "$QREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-auto1 --metric sharpe --direction higher_is_better)
assert_ok "init auto-selects quant/standard/0.1 when flags omitted" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.ok && o.domain==="quant" && o.depth==="standard" && o.mpes===0.1 && o.auto_config && o.auto_config.domain_source==="auto" && o.auto_config.depth_source==="auto" && o.auto_config.mpes_source==="auto" ? 1 : 0)' "$AUTO1")"
cd "$QREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-auto1 --reason ABORTED >/dev/null

cat > "$QREPO/autoresearch/LEARNINGS.md" <<'EOF'
- [DEAD_END] d1
- [DEAD_END] d2
- [DEAD_END] d3
EOF
AUTO2=$(cd "$QREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-auto2 --metric sharpe --direction higher_is_better --depth auto --domain auto --mpes auto)
assert_ok "init auto-upgrades to deep with >=3 DEAD_ENDs" "$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.ok && o.depth==="deep" && o.probes_total===25 && o.auto_config && (o.auto_config.depth_reasons||[]).includes("prior_dead_ends>=3") ? 1 : 0)' "$AUTO2")"
cd "$QREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-auto2 --reason ABORTED >/dev/null

set +e
(cd "$QREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-bad1 --metric sharpe --direction higher_is_better --depth bogus >/dev/null 2>&1)
BAD_DEPTH_RC=$?
(cd "$QREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-bad2 --metric sharpe --direction higher_is_better --mpes -1 >/dev/null 2>&1)
BAD_MPES_RC=$?
set -e
assert_ok "init rejects explicit invalid --depth bogus and --mpes -1 (rc=2)" "$([[ $BAD_DEPTH_RC -eq 2 && $BAD_MPES_RC -eq 2 ]] && echo 1 || echo 0)"

# 11. --baseline-slices one-shot attach + --slice alias keys (name, n, headroom)
BREPO="$TMP_DIR/brepo"
mkdir -p "$BREPO/src" "$BREPO/eval"
git -C "$BREPO" init -b main >/dev/null 2>&1
git -C "$BREPO" config user.email "test@example.invalid"
git -C "$BREPO" config user.name "Test"
git -C "$BREPO" config commit.gpgsign false
printf 'export const x = 1;\n' > "$BREPO/src/app.js"
git -C "$BREPO" add -A >/dev/null 2>&1
git -C "$BREPO" commit -m "init batch" >/dev/null 2>&1

(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-batch --domain quant --depth standard --metric cagr --direction higher_is_better --mpes 1.5 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-batch --baseline-anchor '{"metric":31.44}' --dumb-baseline '{"label":"april_unfiltered","metric":28.0}' --oracle-audit '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}' >/dev/null)
BS_OK=$(cd "$BREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-batch --baseline-slices '{"jan_sep":0.35,"apr_idle":1.49}')
set +e
BS_DUP=$(cd "$BREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-batch --baseline-slices '{"jan_sep":0.99}' 2>&1)
BS_DUP_RC=$?
set -e
SL_ALIAS=$(cd "$BREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-batch --slice '[{"name":"jan_sep","n":16,"headroom":2.1},{"name":"apr_idle","n":8,"headroom":0.96}]')
assert_ok "record-state --baseline-slices locks once and --slice accepts aliases (name/n/headroom)" "$(node -e 'const a=JSON.parse(process.argv[1]); const b=JSON.parse(process.argv[2]); console.log(a.ok && Number(process.argv[3])===3 && b.ok && b.failure_manifold_count===2 ? 1 : 0)' "$BS_OK" "$SL_ALIAS" "$BS_DUP_RC")"

# 12. propose --batch + probe --batch-ids (Wave 1 micro -> select -> Wave 2 full incl. Shape C satellite)
cat > "$BREPO/eval/wave.mjs" <<'EOF'
import fs from 'node:fs';
const stage = process.argv[2];
const outPath = process.env.AR_PROBE_RESULT_JSON;
if (stage === 'micro') {
  fs.writeFileSync(outPath, JSON.stringify({
    results: [
      { id: 'H_b1', metric: 32.1, slice_metrics: { jan_sep: 1.6, apr_idle: 1.5 }, denominator: { total: 100 }, guard_passed: true, trigger_count: 20 },
      { id: 'H_b2', metric: 14.73, slice_metrics: { jan_sep: 0.4, apr_idle: 1.5 }, denominator: { total: 43 }, guard_passed: true, trigger_count: 43, satellite_blend: { corr_to_incumbent: 0.28, blend_weight: 0.15, blend_sharpe_delta: 0.12, blend_calmar_delta: 0.18, blend_dd_delta: 0.6 } },
      { id: 'H_b3', metric: 25.0, slice_metrics: { jan_sep: -0.5, apr_idle: 0.2 }, denominator: { total: 100 }, guard_passed: true, trigger_count: 15 },
    ],
  }));
} else {
  fs.writeFileSync(outPath, JSON.stringify({
    results: [
      { id: 'H_b1', metric: 32.2, slice_metrics: { jan_sep: 1.8, apr_idle: 1.55 }, denominator: { total: 100 }, guard_passed: true, trigger_count: 22 },
      { id: 'H_b2', metric: 14.73, slice_metrics: { jan_sep: 0.4, apr_idle: 1.5 }, denominator: { total: 43 }, guard_passed: true, trigger_count: 43, satellite_blend: { corr_to_incumbent: 0.28, blend_weight: 0.15, blend_sharpe_delta: 0.12, blend_calmar_delta: 0.18, blend_dd_delta: 0.6 } },
    ],
  }));
}
EOF
PB_OUT=$(cd "$BREPO" && node "$DISCOVER_CTL" propose --run-dir autoresearch/discover-batch --batch '[
  {"id":"H_b1","tier":"micro_screen","axis":"A","lane":"cold_in_shell","mechanism_sig":"b1_sig","target_slices":["jan_sep"],"discriminates_fork":"f1","hypothesis":"lift jan sep","rationale":"weak months","pred_gain":0.8,"pred_slices":{"jan_sep":1.2},"prior_conf":0.6},
  {"id":"H_b2","tier":"micro_screen","axis":"omega","lane":"hot_greenfield","mechanism_sig":"b2_sat","target_slices":["jan_sep"],"discriminates_fork":"f2","hypothesis":"capitulation bounce satellite","rationale":"low corr bounce","pred_gain":-15.0,"pred_slices":{"jan_sep":0.2},"prior_conf":0.7},
  {"id":"H_b3","tier":"micro_screen","axis":"B","lane":"cold_in_shell","mechanism_sig":"b3_sig","target_slices":["apr_idle"],"discriminates_fork":"f3","hypothesis":"bad apr tweak","rationale":"test apr","pred_gain":0.5,"pred_slices":{"apr_idle":0.5},"prior_conf":0.5}
]')
PM_OUT=$(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-batch --batch-ids H_b1,H_b2,H_b3 --stage micro_screen --cmd "node eval/wave.mjs micro" --timeout 60)
SEL_B=$(cd "$BREPO" && node "$DISCOVER_CTL" select --run-dir autoresearch/discover-batch)
PF_OUT=$(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-batch --batch-ids H_b1,H_b2 --stage full_dev --cmd "node eval/wave.mjs full" --timeout 60)
HC_SAT=$(cd "$BREPO" && node "$DISCOVER_CTL" handoff-check --run-dir autoresearch/discover-batch --track-id T_SAT --receipt-id H_b2__full_dev --probe-to-prod-gaps '["none"]' --close --distill)
assert_ok "propose --batch + probe --batch-ids + select Wave 2 + Shape C satellite archive & handoff-check PASS" "$(node -e 'const pb=JSON.parse(process.argv[1]); const pm=JSON.parse(process.argv[2]); const sel=JSON.parse(process.argv[3]); const pf=JSON.parse(process.argv[4]); const hc=JSON.parse(process.argv[5]); const b2=pf.results.find(r=>r.proposal_id==="H_b2"); console.log(pb.ok && pb.count===3 && pm.ok && pm.count===3 && sel.current_wave===2 && pf.ok && b2 && b2.satellite_eligible===true && b2.archive && b2.archive.entry && b2.archive.entry.primary_niche==="__satellite_omega__" && hc.ok && hc.verdict==="PASS" && hc.satellite_eligible===true && hc.gate_path.includes("SATELLITE_SHAPE_C") ? 1 : 0)' "$PB_OUT" "$PM_OUT" "$SEL_B" "$PF_OUT" "$HC_SAT")"

# 13. CONTROL_PLANE_BYPASSED warning on close & orchestrate closeout-check
(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-bypass --domain quant --depth standard --metric cagr --direction higher_is_better --mpes 1.5 >/dev/null)
printf 'col\n1\n2\n' > "$BREPO/autoresearch/discover-bypass/probe-ledger.tsv"
BYP_CL=$(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-bypass --reason STOP_BELOW_MPES)
BYP_CC=$(bash "$ORCHESTRATE" closeout-check "$BREPO" --run-dir autoresearch/discover-bypass)
assert_ok "close and closeout-check flag CONTROL_PLANE_BYPASSED when probes_completed=0 with external ledger" "$(node -e 'const cl=JSON.parse(process.argv[1]); const cc=JSON.parse(process.argv[2]); console.log(cl.control_plane_bypassed===true && (cl.warnings||[]).some(w=>w.includes("CONTROL_PLANE_BYPASSED")) && cc.discover_control_plane_bypassed===true && (cc.warnings||[]).some(w=>w.includes("discover_control_plane_bypassed")) ? 1 : 0)' "$BYP_CL" "$BYP_CC")"

# 14. Dual-slot Shape C satellite archive (__satellite_omega__ + __satellite_omega_dd__, order-independent cascade)
cat > "$BREPO/eval/dual_sat.mjs" <<'EOF'
import fs from 'node:fs';
const mode = process.argv[2];
const outPath = process.env.AR_PROBE_RESULT_JSON;
const items = Array.from({ length: 12 }, (_, i) => ({ id: `m_${i}`, score: 2.0, passed: true }));
if (mode === 'dd_first') {
  fs.writeFileSync(outPath, JSON.stringify({
    results: [
      { id: 'H_dd', metric: 12.1, slice_metrics: { jan_sep: 0.2, apr_idle: 1.0 }, denominator: { total: 12 }, guard_passed: true, trigger_count: 100, diagnostics: { item_scores: items }, satellite_blend: { corr_to_incumbent: 0.24, blend_weight: 0.15, blend_sharpe_delta: 0.054, blend_calmar_delta: 0.335, blend_dd_delta: 2.26 } },
    ],
  }));
} else if (mode === 'sh_then_dom') {
  fs.writeFileSync(outPath, JSON.stringify({
    results: [
      { id: 'H_sh', metric: 15.9, slice_metrics: { jan_sep: 0.2, apr_idle: 1.0 }, denominator: { total: 12 }, guard_passed: true, trigger_count: 100, diagnostics: { item_scores: items }, satellite_blend: { corr_to_incumbent: 0.25, blend_weight: 0.15, blend_sharpe_delta: 0.089, blend_calmar_delta: 0.056, blend_dd_delta: 1.06 } },
      { id: 'H_weak', metric: 11.0, slice_metrics: { jan_sep: 0.1, apr_idle: 0.8 }, denominator: { total: 12 }, guard_passed: true, trigger_count: 80, diagnostics: { item_scores: items }, satellite_blend: { corr_to_incumbent: 0.26, blend_weight: 0.15, blend_sharpe_delta: 0.020, blend_calmar_delta: 0.010, blend_dd_delta: 0.20 } },
    ],
  }));
}
EOF
(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-dual-sat --domain quant --depth standard --metric cagr --direction higher_is_better --mpes 1.5 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-dual-sat --baseline-anchor '{"metric":31.44}' --baseline-slices '{"jan_sep":0.35,"apr_idle":1.49}' --oracle-audit '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}' >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" propose --run-dir autoresearch/discover-dual-sat --batch '[
  {"id":"H_dd","tier":"full_dev","axis":"omega","lane":"hot_greenfield","mechanism_sig":"sat_dd_leader","target_slices":["jan_sep"],"discriminates_fork":"dd","hypothesis":"dd leader","rationale":"dd","pred_gain":-19.0,"pred_slices":{"jan_sep":0.1},"prior_conf":0.6},
  {"id":"H_sh","tier":"full_dev","axis":"omega","lane":"hot_greenfield","mechanism_sig":"sat_sh_leader","target_slices":["jan_sep"],"discriminates_fork":"sh","hypothesis":"sh leader","rationale":"sh","pred_gain":-15.5,"pred_slices":{"jan_sep":0.1},"prior_conf":0.7},
  {"id":"H_weak","tier":"full_dev","axis":"omega","lane":"hot_greenfield","mechanism_sig":"sat_weak","target_slices":["jan_sep"],"discriminates_fork":"wk","hypothesis":"weak sat","rationale":"wk","pred_gain":-20.0,"pred_slices":{"jan_sep":0.1},"prior_conf":0.5}
]' >/dev/null)
DS1=$(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-dual-sat --batch-ids H_dd --stage full_dev --cmd "node eval/dual_sat.mjs dd_first" --timeout 60)
DS2=$(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-dual-sat --batch-ids H_sh,H_weak --stage full_dev --cmd "node eval/dual_sat.mjs sh_then_dom" --timeout 60)
DS_STATE=$(cat "$BREPO/autoresearch/discover-dual-sat/discovery-state.json")
assert_ok "dual-slot Shape C satellite archive keeps Sharpe and Calmar/DD leaders (order-independent)" "$(node -e 'const d2=JSON.parse(process.argv[1]); const st=JSON.parse(process.argv[2]); const sh=st.qd_archive.find(e=>e.primary_niche==="__satellite_omega__"); const dd=st.qd_archive.find(e=>e.primary_niche==="__satellite_omega_dd__"); const rSh=d2.results.find(r=>r.proposal_id==="H_sh"); const rWk=d2.results.find(r=>r.proposal_id==="H_weak"); console.log(sh && sh.id==="H_sh" && dd && dd.id==="H_dd" && rSh.archive && rSh.archive.cascaded_to_dd_niche && rSh.archive.cascaded_to_dd_niche.id==="H_dd" && rWk.archive && rWk.archive.admitted===false && ["dominated_in_same_niche","protected_same_niche_held"].includes(rWk.archive.reason) ? 1 : 0)' "$DS2" "$DS_STATE")"

# 15. CLI error hints (outside_repo_denied, invalid_change_kind in batch, probe_to_prod_gaps_invalid)
set +e
OUT_DENY=$(cd "$BREPO" && node "$DISCOVER_CTL" propose --run-dir autoresearch/discover-dual-sat --batch @/etc/hosts 2>&1)
BAD_CK=$(cd "$BREPO" && node "$DISCOVER_CTL" propose --run-dir autoresearch/discover-dual-sat --batch '[{"id":"H_bad","tier":"micro_screen","axis":"A","change_kind":"bogus_kind","mechanism_sig":"s","target_slices":["jan_sep"],"discriminates_fork":"f","hypothesis":"h","rationale":"r","pred_gain":1,"pred_slices":{"jan_sep":1},"prior_conf":0.5}]' 2>&1)
BAD_GAP=$(cd "$BREPO" && node "$DISCOVER_CTL" handoff-check --run-dir autoresearch/discover-dual-sat --track-id T_BAD --receipt-id H_sh__full_dev --probe-to-prod-gaps '["just a string"]' 2>&1)
set -e
assert_ok "CLI error hints emitted for outside_repo_denied, invalid_change_kind, and probe_to_prod_gaps_invalid" "$(node -e 'const a=JSON.parse(process.argv[1]); const b=JSON.parse(process.argv[2]); const c=JSON.parse(process.argv[3]); console.log(a.reason==="outside_repo_denied" && /--batch "\$\(cat/.test(a.error||"") && b.reason==="invalid_change_kind" && b.proposal_id==="H_bad" && b.batch_index===0 && /structural_new/.test(b.hint||"") && (c.blockers||[]).includes("probe_to_prod_gaps_invalid") && (c.blocker_hints||[]).some(h=>h.includes("{gap, impact, guard_plan}")) ? 1 : 0)' "$OUT_DENY" "$BAD_CK" "$BAD_GAP")"
(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-dual-sat --reason ABORTED >/dev/null)

# 16. Scale-aware paired SE (item_score_scale=12 on BASELINE vs unscaled mismatch hint)
cat > "$BREPO/eval/scale_probe.mjs" <<'EOF'
import fs from 'node:fs';
const mode = process.argv[2];
const outPath = process.env.AR_PROBE_RESULT_JSON;
if (mode === 'base_scaled') {
  const items = Array.from({ length: 12 }, (_, i) => ({ id: `m_${i}`, score: 2.0, passed: true }));
  fs.writeFileSync(outPath, JSON.stringify({ metric: 24.0, slice_metrics: { s1: 2.0 }, denominator: { total: 12 }, guard_passed: true, trigger_count: 12, diagnostics: { item_score_scale: 12, item_scores: items } }));
} else if (mode === 'base_unscaled') {
  const items = Array.from({ length: 12 }, (_, i) => ({ id: `m_${i}`, score: 2.0, passed: true }));
  fs.writeFileSync(outPath, JSON.stringify({ metric: 24.0, slice_metrics: { s1: 2.0 }, denominator: { total: 12 }, guard_passed: true, trigger_count: 12, diagnostics: { item_scores: items } }));
} else {
  const items = Array.from({ length: 12 }, (_, i) => ({ id: `m_${i}`, score: i % 2 === 0 ? 2.2 : 2.3, passed: true }));
  fs.writeFileSync(outPath, JSON.stringify({ metric: 27.0, slice_metrics: { s1: 2.25 }, denominator: { total: 12 }, guard_passed: true, trigger_count: 12, diagnostics: { item_scores: items } }));
}
EOF
(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-scale --domain quant --depth standard --metric cagr --direction higher_is_better --mpes 1.5 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-scale --id BASELINE --stage baseline --cmd "node eval/scale_probe.mjs base_scaled" --timeout 60 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-scale --oracle-audit '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}' >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" propose --run-dir autoresearch/discover-scale --id H_SC --tier micro_screen --axis A --mechanism-sig sc_sig --target-slices s1 --discriminates-fork f --hypothesis h --rationale r --pred-gain 3.0 --pred-slices '{"s1":0.25}' --prior-conf 0.6 >/dev/null)
SC_OK=$(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-scale --id H_SC --stage micro_screen --cmd "node eval/scale_probe.mjs cand" --timeout 60)
(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-scale --reason ABORTED >/dev/null)

(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-unscale --domain quant --depth standard --metric cagr --direction higher_is_better --mpes 1.5 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-unscale --id BASELINE --stage baseline --cmd "node eval/scale_probe.mjs base_unscaled" --timeout 60 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-unscale --oracle-audit '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}' >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" propose --run-dir autoresearch/discover-unscale --id H_UN --tier micro_screen --axis A --mechanism-sig un_sig --target-slices s1 --discriminates-fork f --hypothesis h --rationale r --pred-gain 3.0 --pred-slices '{"s1":0.25}' --prior-conf 0.6 >/dev/null)
SC_BAD=$(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-unscale --id H_UN --stage micro_screen --cmd "node eval/scale_probe.mjs cand" --timeout 60)
(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-unscale --reason ABORTED >/dev/null)
assert_ok "scale-aware paired SE succeeds with item_score_scale=12 and emits hint/t-stat when unscaled" "$(node -e 'const ok=JSON.parse(process.argv[1]).paired_se; const bad=JSON.parse(process.argv[2]).paired_se; console.log(ok && ok.ok===true && ok.item_score_scale===12 && Math.abs(ok.mean_delta-3.0)<1e-6 && Number.isFinite(ok.paired_t_stat) && bad && bad.ok===false && bad.reason==="paired_unit_mismatch" && Number.isFinite(bad.paired_t_stat) && /item_score_scale/.test(bad.hint||"") ? 1 : 0)' "$SC_OK" "$SC_BAD")"

# 17. Unit-aware --mpes auto and baseline percentage-scale recalibration
cat > "$BREPO/eval/mpes_probe.mjs" <<'EOF'
import fs from 'node:fs';
const outPath = process.env.AR_PROBE_RESULT_JSON;
fs.writeFileSync(outPath, JSON.stringify({ metric: 31.44, slice_metrics: { s1: 31.44 }, denominator: { total: 10 }, guard_passed: true, trigger_count: 10 }));
EOF
MP_PCT=$(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-mpes-pct --domain quant --depth standard --metric dev8_80k_unif10_cagr_pct --direction higher_is_better --mpes auto)
MP_BPS=$(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-mpes-bps --domain quant --depth standard --metric alpha_bps --direction higher_is_better --mpes auto)
MP_RECAL_INIT=$(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-mpes-recal --domain quant --depth standard --metric cagr --direction higher_is_better --mpes auto)
MP_RECAL_BASE=$(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-mpes-recal --id BASELINE --stage baseline --cmd "node eval/mpes_probe.mjs" --timeout 60)
MP_RECAL_CONTRACT=$(cat "$BREPO/autoresearch/discover-mpes-recal/outcome-contract.json")
MP_EXP_INIT=$(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-mpes-exp --domain quant --depth standard --metric cagr --direction higher_is_better --mpes 0.02)
MP_EXP_ANCHOR=$(cd "$BREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-mpes-exp --baseline-anchor '{"metric":31.44}')
MP_EXP_STATE=$(cat "$BREPO/autoresearch/discover-mpes-exp/discovery-state.json")
assert_ok "unit-aware --mpes auto handles pct/bps, recalibrates decimal baseline, and warns explicit decimal" "$(node -e '
  const pct=JSON.parse(process.argv[1]);
  const bps=JSON.parse(process.argv[2]);
  const rInit=JSON.parse(process.argv[3]);
  const rBase=JSON.parse(process.argv[4]);
  const rCon=JSON.parse(process.argv[5]);
  const eAnc=JSON.parse(process.argv[6]);
  const eSt=JSON.parse(process.argv[7]);
  const ok = pct.mpes === 2 && bps.mpes === 10 && rInit.mpes === 0.02 && rBase.mpes === 2 && rBase.mpes_recalibrated && rBase.mpes_recalibrated.from === 0.02 && rBase.mpes_recalibrated.to === 2 && rCon.min_practical_effect === 2 && eAnc.mpes_warning === "MPES_SCALE_SUSPECT" && eSt.mpes === 0.02;
  console.log(ok ? 1 : 0);
' "$MP_PCT" "$MP_BPS" "$MP_RECAL_INIT" "$MP_RECAL_BASE" "$MP_RECAL_CONTRACT" "$MP_EXP_ANCHOR" "$MP_EXP_STATE")"
(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-mpes-pct --reason ABORTED >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-mpes-bps --reason ABORTED >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-mpes-recal --reason ABORTED >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-mpes-exp --reason ABORTED >/dev/null)

# 18. Shape C dual-slot priority routing even with positive Cold manifold slices
cat > "$BREPO/eval/sat_prio.mjs" <<'EOF'
import fs from 'node:fs';
const outPath = process.env.AR_PROBE_RESULT_JSON;
const items = Array.from({ length: 12 }, (_, i) => ({ id: `it_${i}`, score: 1.0, passed: true }));
fs.writeFileSync(outPath, JSON.stringify({
  results: [
    { id: 'H_sh', metric: 19.6, slice_metrics: { s_dd_regime: -0.20 }, denominator: { total: 12 }, guard_passed: true, trigger_count: 100, diagnostics: { item_scores: items }, satellite_blend: { corr_to_incumbent: 0.22, blend_weight: 0.15, blend_sharpe_delta: 0.145, blend_calmar_delta: 0.160, blend_dd_delta: 1.23 } },
    { id: 'H_dd', metric: 6.1, slice_metrics: { s_dd_regime: -0.20 }, denominator: { total: 12 }, guard_passed: true, trigger_count: 100, diagnostics: { item_scores: items }, satellite_blend: { corr_to_incumbent: 0.05, blend_weight: 0.15, blend_sharpe_delta: 0.066, blend_calmar_delta: 0.099, blend_dd_delta: 1.85 } },
  ],
}));
EOF
(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-sat-prio --domain quant --depth standard --metric cagr --direction higher_is_better --mpes 0.5 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-sat-prio --baseline-anchor '{"metric":31.44}' --baseline-slices '{"s_dd_regime":-0.55}' --oracle-audit '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}' >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" propose --run-dir autoresearch/discover-sat-prio --batch '[
  {"id":"H_sh","tier":"full_dev","axis":"omega","lane":"hot_greenfield","mechanism_sig":"prio_sh","target_slices":["s_dd_regime"],"discriminates_fork":"sh","hypothesis":"sh","rationale":"sh","pred_gain":-11.8,"pred_slices":{"s_dd_regime":0.3},"prior_conf":0.7},
  {"id":"H_dd","tier":"full_dev","axis":"omega","lane":"hot_greenfield","mechanism_sig":"prio_dd","target_slices":["s_dd_regime"],"discriminates_fork":"dd","hypothesis":"dd","rationale":"dd","pred_gain":-25.3,"pred_slices":{"s_dd_regime":0.3},"prior_conf":0.6}
]' >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-sat-prio --batch-ids H_sh,H_dd --stage full_dev --cmd "node eval/sat_prio.mjs" --timeout 60 >/dev/null)
SP_STATE=$(cat "$BREPO/autoresearch/discover-sat-prio/discovery-state.json")
assert_ok "Shape C satellites route directly to dual satellite niches ahead of positive Cold slices" "$(node -e '
  const st=JSON.parse(process.argv[1]);
  const sh=st.qd_archive.find(e=>e.primary_niche==="__satellite_omega__");
  const dd=st.qd_archive.find(e=>e.primary_niche==="__satellite_omega_dd__");
  const cold=st.qd_archive.filter(e=>e.primary_niche==="s_dd_regime");
  console.log(sh && sh.id==="H_sh" && dd && dd.id==="H_dd" && Math.abs(dd.primary_niche_gain-0.185)<1e-6 && cold.length===0 ? 1 : 0);
' "$SP_STATE")"
(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-sat-prio --reason ABORTED >/dev/null)

# 19. Top-level state.confirm_split_verified syncs on item-proof confirm_dev
cat > "$BREPO/eval/confirm_sync.mjs" <<'EOF'
import fs from 'node:fs';
const mode = process.argv[2];
const outPath = process.env.AR_PROBE_RESULT_JSON;
if (mode === 'dev_base') {
  const items = Array.from({ length: 12 }, (_, i) => ({ id: `d_${i}`, score: 1.0, passed: true }));
  fs.writeFileSync(outPath, JSON.stringify({ metric: 1.0, slice_metrics: { s1: 1.0 }, denominator: { total: 12 }, guard_passed: true, trigger_count: 12, diagnostics: { item_scores: items } }));
} else if (mode === 'dev_cand') {
  const items = Array.from({ length: 12 }, (_, i) => ({ id: `d_${i}`, score: 1.2, passed: true }));
  fs.writeFileSync(outPath, JSON.stringify({ metric: 1.2, slice_metrics: { s1: 1.2 }, denominator: { total: 12 }, guard_passed: true, trigger_count: 12, diagnostics: { item_scores: items } }));
} else if (mode === 'conf_base') {
  const items = Array.from({ length: 12 }, (_, i) => ({ id: `c_${i}`, score: 1.0, passed: true }));
  fs.writeFileSync(outPath, JSON.stringify({ metric: 1.0, slice_metrics: { s1: 1.0 }, denominator: { total: 12 }, guard_passed: true, trigger_count: 12, diagnostics: { item_scores: items } }));
} else {
  const items = Array.from({ length: 12 }, (_, i) => ({ id: `c_${i}`, score: 1.25, passed: true }));
  fs.writeFileSync(outPath, JSON.stringify({ metric: 1.25, split_id: 'confirm_dev', slice_metrics: { s1: 1.25 }, denominator: { total: 12 }, guard_passed: true, trigger_count: 12, diagnostics: { item_scores: items } }));
}
EOF
CS_INIT=$(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-conf-sync --domain quant --depth standard --metric sharpe --direction higher_is_better --mpes 0.1)
(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-conf-sync --id BASELINE --stage baseline --cmd "node eval/confirm_sync.mjs dev_base" --timeout 60 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-conf-sync --oracle-audit '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}' >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" propose --run-dir autoresearch/discover-conf-sync --id H_cf --tier full_dev --axis A --mechanism-sig cf_sig --target-slices s1 --discriminates-fork f --hypothesis h --rationale r --pred-gain 0.2 --pred-slices '{"s1":0.2}' --prior-conf 0.6 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-conf-sync --id H_cf --stage full_dev --cmd "node eval/confirm_sync.mjs dev_cand" --timeout 60 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-conf-sync --id BASELINE_CONFIRM --stage confirm_baseline --cmd "node eval/confirm_sync.mjs conf_base" --timeout 60 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-conf-sync --id H_cf --stage confirm_dev --cmd "node eval/confirm_sync.mjs conf_cand" --timeout 60 >/dev/null)
CS_STATE=$(cat "$BREPO/autoresearch/discover-conf-sync/discovery-state.json")
assert_ok "top-level confirm_split_verified syncs to true on item-proof confirm_dev" "$(node -e '
  const init=JSON.parse(process.argv[1]);
  const st=JSON.parse(process.argv[2]);
  console.log(init.confirm_split_verified===false && st.confirm_split_verified===true && st.confirm_split_verified_source==="confirm_dev_item_proof" ? 1 : 0);
' "$CS_INIT" "$CS_STATE")"
(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-conf-sync --reason ABORTED >/dev/null)

# 20. orchestrate.sh closeout-check incremental dirty-tracked detection
CREPO="$TMP_DIR/crepo"
mkdir -p "$CREPO/src"
git -C "$CREPO" init -b main >/dev/null 2>&1
git -C "$CREPO" config user.email "test@example.invalid"
git -C "$CREPO" config user.name "Test"
git -C "$CREPO" config commit.gpgsign false
printf 'const a = 1;\n' > "$CREPO/src/app.js"
printf 'const b = 1;\n' > "$CREPO/src/other.js"
git -C "$CREPO" add -A >/dev/null 2>&1
git -C "$CREPO" commit -m "init" >/dev/null 2>&1
printf 'const a = 2;\n' > "$CREPO/src/app.js"
(cd "$CREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-dirty --domain general --depth shallow --metric score --direction higher_is_better --mpes 0.1 >/dev/null)
CC_PRE=$(bash "$ORCHESTRATE" closeout-check "$CREPO" --run-dir autoresearch/discover-dirty)
printf 'const b = 2;\n' > "$CREPO/src/other.js"
CC_POST=$(bash "$ORCHESTRATE" closeout-check "$CREPO" --run-dir autoresearch/discover-dirty)
assert_ok "closeout-check distinguishes pre-existing dirty files from run-added tracked edits" "$(node -e '
  const pre=JSON.parse(process.argv[1]);
  const post=JSON.parse(process.argv[2]);
  console.log(pre.pre_run_dirty_tracked_count===1 && pre.run_added_dirty_tracked_count===0 && !pre.warnings.some(w=>w.includes("discover_modified_tracked_files")) && post.pre_run_dirty_tracked_count===1 && post.run_added_dirty_tracked_count===1 && post.warnings.some(w=>w.includes("discover_modified_tracked_files") && w.includes("src/other.js")) ? 1 : 0);
' "$CC_PRE" "$CC_POST")"
(cd "$CREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-dirty --reason ABORTED >/dev/null)

# 21. --mode audit happy path (no synthetic metric, audit_check holdout firewall, plain-string record-state, AUDIT_EVIDENCE_GATE, closeout-check & eval-tsv)
AREPO="$TMP_DIR/arepo"
mkdir -p "$AREPO/src" "$AREPO/eval" "$AREPO/data"
git -C "$AREPO" init -b main >/dev/null 2>&1
git -C "$AREPO" config user.email "test@example.invalid"
git -C "$AREPO" config user.name "Test"
git -C "$AREPO" config commit.gpgsign false
printf 'export const a = 1;\n' > "$AREPO/src/app.js"
printf '{"secret":true}\n' > "$AREPO/data/oos_secret.json"
git -C "$AREPO" add -A >/dev/null 2>&1
git -C "$AREPO" commit -m "init audit" >/dev/null 2>&1
cat > "$AREPO/eval/audit_check.mjs" <<'EOF'
import fs from 'node:fs';
fs.writeFileSync(process.env.AR_PROBE_RESULT_JSON, JSON.stringify({
  summary: 'Checked 18 dev frames and 413 ignored clusters',
  denominator: { total: 413 },
  metrics: { ignored_pct: 80.7, recoverable_clusters: 19 },
}));
EOF

AUD_INIT=$(cd "$AREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-aud1 --mode audit --domain cv --holdout-pattern "data/oos_*.json")
set +e
AUD_DENY=$(cd "$AREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-aud1 --id CHK_BAD --stage audit_check --cmd "cat data/oos_secret.json" 2>&1)
AUD_DENY_RC=$?
AUD_DISALLOW=$(cd "$AREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-aud1 --id BASELINE --stage baseline --cmd "node eval/audit_check.mjs" 2>&1)
AUD_DISALLOW_RC=$?
set -e
AUD_CHK=$(cd "$AREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-aud1 --id CHK_IGN --stage audit_check --cmd "node eval/audit_check.mjs")
AUD_RS=$(cd "$AREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-aud1 \
  --oracle-audit '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}' \
  --fact "NX W3 has 413/512 ignored clusters" \
  --falsified "Inference-only SAHI crashed precision" \
  --scratchpad "Audit mode avoids synthetic composite scores")
AUD_HC=$(cd "$AREPO" && node "$DISCOVER_CTL" handoff-check --run-dir autoresearch/discover-aud1 --track-id T_AUDIT --probe-to-prod-gaps '[{"gap":"edge","impact":"high","guard_plan":"bench"}]' --close --distill)
AUD_CC=$(bash "$ORCHESTRATE" closeout-check "$AREPO" --run-dir autoresearch/discover-aud1)
AUD_ET=$(node "$EVAL_TSV" audit-runs "$AREPO/autoresearch" --format json)
assert_ok "--mode audit happy path: non-scalar audit_check, holdout firewall, AUDIT_EVIDENCE_GATE, closeout-check clean, eval-tsv progress" "$(node -e '
  const init=JSON.parse(process.argv[1]);
  const chk=JSON.parse(process.argv[2]);
  const rs=JSON.parse(process.argv[3]);
  const hc=JSON.parse(process.argv[4]);
  const cc=JSON.parse(process.argv[5]);
  const et=JSON.parse(process.argv[6]);
  const r=(et.runs||[]).find(x=>String(x.dir||x.run_dir||x.name||"").includes("discover-aud1"));
  const ok = init.ok && init.mode==="audit" && init.probes_total===0 &&
    Number(process.argv[7])===3 && /probe_cmd_denied/.test(process.argv[8]) &&
    Number(process.argv[9])===3 && /audit_mode_stage_disallowed/.test(process.argv[10]) &&
    chk.ok && chk.stage==="audit_check" && chk.denominator && chk.denominator.total===413 &&
    rs.ok && rs.updated_fields.includes("verified_facts") && rs.updated_fields.includes("falsified_dead_ends") &&
    hc.ok && hc.verdict==="PASS" && hc.gate_path==="AUDIT_EVIDENCE_GATE" && hc.close && hc.close.contract_closed &&
    hc.close.distillation && hc.close.distillation.learnings_candidates.length>=1 &&
    !cc.discover_control_plane_bypassed && !(cc.warnings||[]).some(w=>w.includes("discover_control_plane_bypassed")) &&
    r && r.status==="closed" && String(r.progress||"").includes("audit: 1 checks, 1 facts");
  console.log(ok ? 1 : 0);
' "$AUD_INIT" "$AUD_CHK" "$AUD_RS" "$AUD_HC" "$AUD_CC" "$AUD_ET" "$AUD_DENY_RC" "$AUD_DENY" "$AUD_DISALLOW_RC" "$AUD_DISALLOW")"

# 22. --mode audit empty-evidence blocker leaves run open on --close & blocks close --reason COMPLETE
(cd "$AREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-aud-empty --mode audit --domain cv >/dev/null)
(cd "$AREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-aud-empty --oracle-audit '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}' >/dev/null)
set +e
AE_HC=$(cd "$AREPO" && node "$DISCOVER_CTL" handoff-check --run-dir autoresearch/discover-aud-empty --track-id T_EMPTY --probe-to-prod-gaps '["none"]' --close 2>&1)
AE_HC_RC=$?
AE_CL_BAD=$(cd "$AREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-aud-empty --reason COMPLETE 2>&1)
AE_CL_BAD_RC=$?
set -e
AE_ST=$(cat "$AREPO/autoresearch/discover-aud-empty/discovery-state.json")
AE_CT=$(cat "$AREPO/autoresearch/discover-aud-empty/outcome-contract.json")
AE_CL_OK=$(cd "$AREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-aud-empty --reason ABORTED)
AE_CC=$(bash "$ORCHESTRATE" closeout-check "$AREPO" --run-dir autoresearch/discover-aud-empty)
assert_ok "--mode audit empty-evidence BLOCKED leaves run/contract open and refuses close --reason COMPLETE" "$(node -e '
  const hc=JSON.parse(process.argv[1]);
  const bad=JSON.parse(process.argv[2]);
  const st=JSON.parse(process.argv[3]);
  const ct=JSON.parse(process.argv[4]);
  const okCl=JSON.parse(process.argv[5]);
  const cc=JSON.parse(process.argv[6]);
  const ok = Number(process.argv[7])===3 && hc.verdict==="BLOCKED" && hc.blockers.includes("audit_evidence_missing") && hc.close_skipped_due_to_blockers===true &&
    st.status==="active" && ct.status==="active" &&
    Number(process.argv[8])===3 && bad.reason==="handoff_check_blocked" &&
    okCl.ok && okCl.close_reason==="ABORTED" &&
    !cc.discover_audit_evidence_empty && !cc.discover_blocked_handoff_bypassed;
  console.log(ok ? 1 : 0);
' "$AE_HC" "$AE_CL_BAD" "$AE_ST" "$AE_CT" "$AE_CL_OK" "$AE_CC" "$AE_HC_RC" "$AE_CL_BAD_RC")"

# 23. search mode BLOCKED handoff-check (full_denominator_missing hint) + closed-state immutability
cat > "$BREPO/eval/no_denom.mjs" <<'EOF'
import fs from 'node:fs';
fs.writeFileSync(process.env.AR_PROBE_RESULT_JSON, JSON.stringify({
  metric: 40.0,
  slice_metrics: { s1: 40.0 },
  guard_passed: true,
  trigger_count: 5,
}));
EOF
(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-blk --domain cv --depth standard --metric score --direction higher_is_better --mpes 2.0 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-blk --baseline-anchor '{"metric":30.0}' --baseline-slices '{"s1":30.0}' --oracle-audit '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}' >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" propose --run-dir autoresearch/discover-blk --id H_nd --tier full_dev --axis A --mechanism-sig nd_sig --target-slices s1 --discriminates-fork f --hypothesis h --rationale r --pred-gain 10.0 --pred-slices '{"s1":10.0}' --prior-conf 0.7 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-blk --id H_nd --stage full_dev --cmd "node eval/no_denom.mjs" --timeout 60 >/dev/null)
set +e
BK_HC=$(cd "$BREPO" && node "$DISCOVER_CTL" handoff-check --run-dir autoresearch/discover-blk --track-id T_BLK --receipt-id H_nd__full_dev --probe-to-prod-gaps '["none"]' --close 2>&1)
BK_HC_RC=$?
BK_CL_BAD=$(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-blk --reason COMPLETE 2>&1)
BK_CL_BAD_RC=$?
set -e
BK_ST=$(cat "$BREPO/autoresearch/discover-blk/discovery-state.json")
BK_CL_AB=$(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-blk --reason ABORTED)
set +e
BK_CL_OV=$(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-blk --reason COMPLETE 2>&1)
BK_CL_OV_RC=$?
set -e
BK_CL_IDEM=$(cd "$BREPO" && node "$DISCOVER_CTL" close --run-dir autoresearch/discover-blk --reason ABORTED)
assert_ok "search BLOCKED keeps run open with denominator hint, blocks COMPLETE, and enforces closed-state immutability" "$(node -e '
  const hc=JSON.parse(process.argv[1]);
  const bad=JSON.parse(process.argv[2]);
  const st=JSON.parse(process.argv[3]);
  const ab=JSON.parse(process.argv[4]);
  const ov=JSON.parse(process.argv[5]);
  const idem=JSON.parse(process.argv[6]);
  const ok = Number(process.argv[7])===3 && hc.verdict==="BLOCKED" && hc.blockers.includes("full_denominator_missing") &&
    (hc.blocker_hints||[]).some(h=>h.includes("denominator")) && hc.close_skipped_due_to_blockers===true && st.status==="active" &&
    Number(process.argv[8])===3 && bad.reason==="handoff_check_blocked" &&
    ab.ok && ab.close_reason==="ABORTED" &&
    Number(process.argv[9])===3 && ov.reason==="run_already_closed" && ov.current_close_reason==="ABORTED" &&
    idem.ok && idem.already_closed===true && idem.close_reason==="ABORTED";
  console.log(ok ? 1 : 0);
' "$BK_HC" "$BK_CL_BAD" "$BK_ST" "$BK_CL_AB" "$BK_CL_OV" "$BK_CL_IDEM" "$BK_HC_RC" "$BK_CL_BAD_RC" "$BK_CL_OV_RC")"

# 24. STATIC_FULL_DEV_ECHO, POST_HOC_REPLAY_SUSPECT & VERIFIED_FACTS_EMPTY warnings
cat > "$BREPO/eval/echo_wave.mjs" <<'EOF'
import fs from 'node:fs';
fs.writeFileSync(process.env.AR_PROBE_RESULT_JSON, JSON.stringify({
  results: [
    { id: 'E1', metric: 35.0, slice_metrics: { s1: 35.0 }, denominator: { total: 50 }, guard_passed: true, trigger_count: 5 },
    { id: 'E2', metric: 36.0, slice_metrics: { s1: 36.0 }, denominator: { total: 50 }, guard_passed: true, trigger_count: 5 },
    { id: 'E3', metric: 37.0, slice_metrics: { s1: 37.0 }, denominator: { total: 50 }, guard_passed: true, trigger_count: 5 },
  ],
}));
EOF
(cd "$BREPO" && node "$DISCOVER_CTL" init --run-dir autoresearch/discover-echo --domain cv --depth standard --metric score --direction higher_is_better --mpes 2.0 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" record-state --run-dir autoresearch/discover-echo --baseline-anchor '{"metric":30.0}' --baseline-slices '{"s1":30.0}' --oracle-audit '{"live_parity_status":"LIVE_PARITY_VERIFIED","live_parity_gaps":[]}' >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" propose --run-dir autoresearch/discover-echo --batch '[
  {"id":"E1","tier":"micro_screen","axis":"A","lane":"cold_in_shell","mechanism_sig":"e1_sig","target_slices":["s1"],"discriminates_fork":"f1","hypothesis":"h1","rationale":"r1","pred_gain":5.0,"pred_slices":{"s1":5.0},"prior_conf":0.8},
  {"id":"E2","tier":"micro_screen","axis":"B","lane":"cold_in_shell","mechanism_sig":"e2_sig","target_slices":["s1"],"discriminates_fork":"f2","hypothesis":"h2","rationale":"r2","pred_gain":6.0,"pred_slices":{"s1":6.0},"prior_conf":0.8},
  {"id":"E3","tier":"micro_screen","axis":"omega","lane":"hot_greenfield","mechanism_sig":"e3_sig","target_slices":["s1"],"discriminates_fork":"f3","hypothesis":"h3","rationale":"r3","pred_gain":7.0,"pred_slices":{"s1":7.0},"prior_conf":0.8}
]' >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-echo --batch-ids E1,E2,E3 --stage micro_screen --cmd "node eval/echo_wave.mjs" --timeout 60 >/dev/null)
(cd "$BREPO" && node "$DISCOVER_CTL" select --run-dir autoresearch/discover-echo >/dev/null)
EC_FULL=$(cd "$BREPO" && node "$DISCOVER_CTL" probe --run-dir autoresearch/discover-echo --batch-ids E1,E2,E3 --stage full_dev --cmd "node eval/echo_wave.mjs" --timeout 60)
EC_HC=$(cd "$BREPO" && node "$DISCOVER_CTL" handoff-check --run-dir autoresearch/discover-echo --track-id T_ECHO --receipt-id E3__full_dev --probe-to-prod-gaps '["none"]' --close --distill)
EC_CC=$(bash "$ORCHESTRATE" closeout-check "$BREPO" --run-dir autoresearch/discover-echo)
assert_ok "echoed full_dev in <2s with 0 surprise emits STATIC_FULL_DEV_ECHO, POST_HOC_REPLAY_SUSPECT & VERIFIED_FACTS_EMPTY" "$(node -e '
  const pf=JSON.parse(process.argv[1]);
  const hc=JSON.parse(process.argv[2]);
  const cc=JSON.parse(process.argv[3]);
  const e3=(pf.results||[]).find(r=>r.proposal_id==="E3");
  const clW=(hc.close && hc.close.warnings)||[];
  const ok = e3 && e3.static_echo_of_micro===true && e3.warning==="STATIC_FULL_DEV_ECHO" &&
    hc.ok && hc.verdict==="PASS" && (hc.warnings||[]).some(w=>w.includes("STATIC_FULL_DEV_ECHO")) &&
    hc.close.static_full_dev_echo===true && hc.close.post_hoc_replay_suspect===true &&
    clW.some(w=>w.includes("STATIC_FULL_DEV_ECHO")) && clW.some(w=>w.includes("POST_HOC_REPLAY_SUSPECT")) && clW.some(w=>w.includes("VERIFIED_FACTS_EMPTY")) &&
    cc.discover_static_full_dev_echo===true && cc.discover_post_hoc_replay_suspect===true &&
    (cc.warnings||[]).some(w=>w.includes("discover_static_full_dev_echo")) && (cc.warnings||[]).some(w=>w.includes("discover_post_hoc_replay_suspect"));
  console.log(ok ? 1 : 0);
' "$EC_FULL" "$EC_HC" "$EC_CC")"

printf '=== test-discover-ctl.sh: %d passed, %d failed ===\n' "$PASS" "$FAIL"
[[ $FAIL -eq 0 ]]
