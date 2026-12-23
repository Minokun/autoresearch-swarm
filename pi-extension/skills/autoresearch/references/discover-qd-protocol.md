# Behavioral QD & Epistemic Discovery Protocol (`autoresearch:discover`)

Companion reference to `pi-extension/prompts/autoresearch/discover.md` and `scripts/discover-ctl.mjs` (reusing `scripts/rsi-lib/{probe-runtime,probes,stones,contract,locks,attest,eval-audit}.mjs`).

---

## 1. Strict Boundary vs. `autoresearch:rsi`

- `discover` stays **read-only on tracked repository source files** (no git commits, no `rsi-manifest.json`, no `pareto.mjs`, no `eval-attest.jsonl`, no `sim-memory.json`).
- `discover-ctl.mjs` is the **exclusive locked writer** for `<run_dir>/discovery-state.json` (protected across all 5 host hooks alongside `probe-ledger.tsv` and session-scoped `outcome-contract.json`).
- Session-scoped `outcome-contract.json` is closed unconditionally via `discover-ctl.mjs close` on every terminal exit (`COMPLETE`, `SCOPE_EXHAUSTED`, `STOP_BELOW_MPES`, `LIVE_PARITY_BLOCKED`, `ABORTED`); downstream `rsi` opens a fresh RSI-local contract from `handoff.json`.

---

## 2. Depth Presets & 2-Tier Cascade Budgets

| `--depth` | Max Waves | Total Probes (`micro + full`) | Archive Cap (`K`) | Anomaly Cap | Outside-`N_full` Caps |
|---|---:|---|---:|---:|---|
| `shallow` | 1 | `8` (`6 micro_screen + 2 full_dev`) | 4 | 1 | `confirm_baseline=1`, `confirm_dev=2`, `var=3` |
| `standard` | 2 | `16` (`10 micro_screen + 6 full_dev`) | 6 | 2 | `confirm_baseline=1`, `confirm_dev=2`, `var=3` |
| `deep` | 3 | `25` (`16 micro_screen + 9 full_dev`) | 8 | 3 | `confirm_baseline=1`, `confirm_dev=2`, `var=3` |

All numeric defaults are `[UNVERIFIED_RULE_DELTA]` and overridable via `init --config <json|@file|file>`.

- **Zero-Config Auto-Selection (`auto`)**: Omitting `--depth`/`--domain`/`--mpes` (or passing `auto`) infers domain from repo paths & safe root metadata (never reading data/holdouts), picks a unit-aware metric-scale MPES fallback (`_pct`/`_percent`/`_pp` → `2.0`, `_bps`/`_bp` → `10`; auto-recalibrates decimal `0.02` → `2.0` and amends `outcome-contract.json` when a locked `BASELINE` is percentage-scaled with `|metric| >= 5`, or emits `MPES_SCALE_SUSPECT` for explicit decimal `--mpes`), and selects `deep` on `--from-rsi-dir`, `>= 3` `[DEAD_END]`s, or mature SIM + prior runs — otherwise `standard` (`shallow` is explicit opt-in only).

---

## 3. Core OE / QD Discovery Mechanics

1. **Direction-Symmetric Locked Baselines**:
   - Lock `state.baseline` once in Phase 1 via `discover-ctl.mjs probe --id BASELINE --stage baseline --cmd "<search_dev_cmd>"` (or `--baseline-anchor <json|@file>`). Probe-emitted `baseline_metric` is always ignored.
   - Lock `state.confirm_baseline` lazily (only when Path A is used) via receipt-only `probe --id BASELINE_CONFIRM --stage confirm_baseline --cmd "<confirm_dev_cmd>"` (distinct `cmd_sha256` + 0% item-ID overlap vs. `state.baseline`).
2. **Adaptive 2D Failure Manifold & DRQ Non-Regression (Phase 1–2)**:
   - Register 3–5 non-overlapping 2-factor failure slices via `record-state --slice` passing POET Minimal Criterion (`support >= min(15, max(3, ceil(0.10 * N_dev)))` AND `oracle_headroom > 0`).
   - Carry solved slices from prior runs or RSI Auto-Pivot (`init --from-rsi-dir <rsi_dir>`) into `must_not_regress_slices[]`.
3. **Pre-Probe Novelty, Learnability & Scoped Progressive Widening**:
   - `propose` requires `--discriminates-fork`, `--mechanism-sig`, `--pred-gain`, `--pred-slices` (covering every `--target-slices`), and `--prior-conf` (`[0.1, 1.0]`).
   - Hard-blocks exact `mechanism_sig` (except `bugfix_on_prior`) and `param_tweak > 1/axis`; emits CJK-safe bigram+token Jaccard near-dup warning (`>= 0.72`) against prior proposals and `--dead-ends`.
   - Enforces progressive widening `ceil(1.5 * max(1, N_done)^0.5)` on per-parent fan-out and Cold (`in_shell_probe`) axes (`A/B/C/D`), **exempting Hot (`Axis Ω` / `hot_greenfield`)** so AdaEvolve shifts never deadlock.
4. **2-Tier Cascade, Vector Bayesian Surprise & 0-Trigger Guard**:
   - Proposals run `--stage micro_screen`; `SCREEN_PASSED` promotes the **same `--id`** to `--stage full_dev`.
   - Probes may emit JSON on stdout (parsed up to 4 MiB before 64 KiB log truncation) or write `$AR_PROBE_RESULT_JSON` inside `$AR_PROBE_TMPDIR`.
   - Exact 0-trigger (`trigger_count === 0`) or all-zero no-op (`trigger_count == null && |g_obs| < 1e-9 && max |slice_gain| < 1e-9 && same behavior_sig`) routes to `ZERO_TRIGGER_DEAD_END` (`S = 0`).
   - Otherwise symmetric deadzoned vector Bayesian Surprise scores `S = c * min(3.0, z*) + 0.5 * r`; `S >= 1.2` flags `EPISTEMIC_ANOMALY` (allowing at most 1 non-promotable `--stage anomaly_diag` follow-up while keeping winning `full_dev` proposals promotable).
5. **Champion-Monotonic Micro-Niche Archive & Multi-Wave Selection**:
   - `full_dev` probes passing `guard_passed`, `signed_gain >= -0.5 * MPES`, and `>= 0.5 * MPES` on a manifold slice enter `qd_archive[]` (`4/6/8` slots) using 3-tier `safeComp` (`stones.mjs` → positive-gain slice $L_1$ → axis/slice Jaccard). Overall champion and sole `hot_greenfield` elite are protected from cross-niche/Cold eviction.
   - Between waves, run `discover-ctl.mjs select`: checks Cold `I_cold < 0.25 * MPES` (`ADAPTIVE_SHIFT_TO_HOT` → `>= 60%` Hot / `Axis Ω` + fresh Phase-3 search), ranks DGM parents `W(i)/(1 + k_i)`, surfaces top-2 complementary crossover pairs + EvoDiverse `transfer_survival_rate`, and prints the bounded `meta_scratchpad` digest.
6. **Three-Path Anti-Goodhart Gate (`handoff-check`)**:
   - Whenever effective multiplicity `M_eff = N_full + ceil(0.5 * N_micro_eval) >= 2`, promotion requires full denominator, `base_slice` & `must_not_regress_slices` non-regression, `dumb_baseline` beat, `probe_to_prod_gaps`, AND:
     - **Path A (Preferred)**: `confirm_dev` receipt anchored to `state.confirm_baseline` clearing raw `MPES` with strict conjunction (distinct `cmd_sha256`, `split_id === "confirm_dev"`, 0% search overlap + exact `confirm_baseline` item-ID match, or verified disjoint split hashes + matching denominator);
     - **Path B1 (Paired Single-Dev)**: unit-consistent paired `item_scores` (`n >= 10`) clearing `max(MPES, SE_total * sqrt(2 * ln(max(2, M_eff))))`;
     - **Path B2 (Scalar Fallback)**: non-collapsing multiplicity floor `MPES * (1 + 0.25 * ln(max(2, M_eff)))` + `SINGLE_DEV_UNCONFIRMED_SCALAR` opt-in warning.
   - Always close via `discover-ctl.mjs close --reason <...> --distill` (or `handoff-check --close --distill`) before finishing so `outcome-contract.json` closes and all 5 hosts retire the run immediately.

---

## 4. Heavy-Panel Batch Waves, Frictionless Slicing, Shape C Satellites & Bypass Audit

- **Baseline Slices & Slice Aliases**: If `state.baseline` was locked via scalar `--baseline-anchor`, attach baseline slice metrics once via `record-state --baseline-slices <json|@file>` (immutable once non-empty). `record-state --slice` accepts aliases `key|id|name|slice`, `support|n|count|samples`, and `oracle_headroom|headroom|gap|headroom_pp`.
- **Atomic Batch Propose (`propose --batch <json|@file>`)**: Register a wave's representative proposals in one locked call (all-or-nothing validation; accepts snake_case or kebab-case keys).
- **Single-Load Batch Probe (`probe --batch-ids H1,H2,... --stage micro_screen|full_dev --cmd "<wave_script>" [--timeout 600]`)**: Executes the heavy-panel script once (timeout cap `1800s`), reads `$AR_PROBE_RESULT_JSON` matching `{"results":[{"id":"H1","metric":...,"slice_metrics":{...},"trigger_count":...,"satellite_blend":{...}}]}`, writes per-arm receipts `probes/<id>__<stage>.result.json`, and updates surprise, `qd_archive[]`, and budgets identically to single-ID probes.
- **Shape C (`Axis Ω` Standalone Low-Correlation Satellite, Dual Niches)**: An `omega`/`hot_greenfield` proposal emitting `satellite_blend: { corr_to_incumbent, blend_weight, blend_sharpe_delta, blend_calmar_delta, blend_dd_delta }` with `corr_to_incumbent <= 0.35`, `blend_sharpe_delta > 0`, and (`blend_calmar_delta > 0` or `blend_dd_delta >= 0.5`) routes **directly** into `qd_archive[]` under `__satellite_omega__` (Sharpe-delta leader) or `__satellite_omega_dd__` (Calmar/DD-compression leader; order-independent cascade when a stronger Sharpe leader evicts a stronger risk-reduction satellite), ahead of ordinary Cold manifold slices so positive Cold slice gains cannot bypass the dual-slot satellite archive. It is exempt from full-portfolio `dumb_baseline` standalone comparison when `guard_passed`, and qualifies for Shape C `handoff-check` (`+SATELLITE_SHAPE_C`).
- **Scale-Aware Paired SE (`item_score_scale`)**: When `diagnostics.item_scores` use periodic units (e.g., monthly returns) while `metric` is annualized (e.g., CAGR), declare `diagnostics.item_score_scale` (e.g., `12`) on `BASELINE`. Both `mean_delta` and `se_paired` scale identically, and mismatch outputs include `paired_t_stat` plus a `hint`.
- **Control-Plane Bypass, Replay & Integrity Audits**:
  - Closing a `search` run with `probes_completed === 0` despite external `probe-ledger.tsv` rows (`>= 2`) or terminal `COMPLETE`/`STOP_BELOW_MPES` sets `control_plane_bypassed: true` and emits `CONTROL_PLANE_BYPASSED` (also surfaced by `orchestrate.sh closeout-check` as `discover_control_plane_bypassed`). Closing Wave 1 with `max_waves >= 2` and `probes_completed > 0` without running `select` emits `SINGLE_WAVE_ONLY`.
  - When all `full_dev` probes emit bit-identical results to `micro_screen` (same `metric`, `slice_gains`, `denominator`, `behavior_sig`, `trigger_count`), `probe`, `handoff-check`, `close`, and `closeout-check` emit the non-blocking warning `STATIC_FULL_DEV_ECHO` (`discover_static_full_dev_echo`). If `full_dev` has `>= 2` probes all finishing in `< 2s` with `>= 3` zero-surprise predictions, `close` and `closeout-check` also flag `POST_HOC_REPLAY_SUSPECT` (`discover_post_hoc_replay_suspect`).
  - Closing a `search` run as `COMPLETE` with `0` `verified_facts` and `0` `audit_checks` emits `VERIFIED_FACTS_EMPTY`.
- **Audit Mode (`--mode audit` + `--stage audit_check` + `AUDIT_EVIDENCE_GATE`)**:
  - For multi-subsystem readiness audits and gap assessments with no single scalar objective, initialize with `discover-ctl.mjs init --mode audit` (optional `--metric`/`--direction`/`--mpes`; scalar probe caps default to `0`). Run read-only check scripts via `probe --id <CHECK_ID> --stage audit_check --cmd "..."` (arbitrary JSON object; no scalar `metric` required; still screened by the holdout firewall). Record findings via `record-state --oracle-audit / --fact / --falsified / --shell-break / --probe-to-prod-gaps` (plain string fallbacks supported for `--fact`, `--falsified`, `--shell-break`, and `--scratchpad`).
  - `handoff-check` without `--receipt-id` runs `AUDIT_EVIDENCE_GATE` (requires `oracle_audit`, valid `probe_to_prod_gaps`, and at least 1 `audit_check` or `verified_fact`). `close` skips `CONTROL_PLANE_BYPASSED` and `SINGLE_WAVE_ONLY` in audit mode and instead warns on `AUDIT_EVIDENCE_EMPTY` (`discover_audit_evidence_empty`), `AUDIT_ORACLE_MISSING`, or `AUDIT_GAPS_MISSING`.
- **Closed-State Immutability & Blocked Handoff Close Guard**:
  - `handoff-check` persists `state.last_handoff_check`. When `verdict === "BLOCKED"`, `--close` leaves the run open (`close_skipped_due_to_blockers: true`), and `close --reason COMPLETE` is refused (`handoff_check_blocked` / `handoff_check_live_parity_blocked`).
  - Once closed, `close` is idempotent for the same `--reason` (`already_closed: true`) and refuses overwriting to a different `--reason` (`run_already_closed`, rc=3).
