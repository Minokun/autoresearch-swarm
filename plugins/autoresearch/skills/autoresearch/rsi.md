---
name: autoresearch:rsi
description: "RSI (Recursive Self-Improvement) & CRSI (Continual RSI) module-improvement system: 4-Gate readiness audit, immutable verifier lock, Self-Improvement Memory (SIM), diagnostics-driven bounded loop, adversarial Critic audit, and human promotion brief"
argument-hint: "[Goal: <text>] [Scope: <glob>] [Metric: <text>] [Verify: <cmd>] [Confirm: <cmd>] [Guard: <cmd>] [Guard-Metric: <rule>] [Dataset: <label>] [Policy: <label>] [Carry-SIM: auto|none|<path>] [Iterations: N] [--no-swarm] [--swarm] [Swarm-Workers: N]"
disable-model-invocation: true
---

EXECUTE IMMEDIATELY — do not deliberate before reading this protocol and (unless `--no-swarm`/`--serial` is passed) `references/swarm-protocol.md`.

All `scripts/...`, `references/...`, and `workflows/...` paths below resolve relative to the `autoresearch` skill directory (`<skill_dir>`), never the caller's working directory.

## Parse Arguments

Extract from `$ARGUMENTS` (any missing required items are derived in Phases 0–1):
- `Goal:` — what module/capability to improve (or full `$ARGUMENTS` if unkeyed)
- `Module:` — short module identifier (optional; derived from `Scope:` if omitted)
- `Scope:` or `--scope` — editable file globs (white-list)
- `Metric:` — primary objective metric name
- `Direction:` — `higher_is_better` (default) or `lower_is_better`
- `Min-Delta:` — minimum gain required to beat incumbent on `Verify` (default `0`)
- `Verify:` — fast search-fold evaluation command (Diagnostics JSON or scalar number)
- `Confirm:` — confirmation command (supports `{seed}` placeholder with `--confirm-seeds`, or held-out dev slice; optional)
- `Confirm-Seeds:` — comma-separated seeds for built-in multi-seed `1.5σ` confirmation, e.g. `42,123,2026` (optional)
- `Confirm-Min-Delta:` — minimum gain required on `Confirm` (default `0`)
- `Guard:` — safety/test/contract command (optional)
- `Guard-Metric:` — quantitative guardrail bounds, e.g. `latency_ms <= 200; avg_boxes <= 15` (optional)
- `Protect:` — extra evaluator/fixture paths to SHA256-lock beyond commands (optional)
- `Holdout:` — holdout paths/patterns forbidden from reads/writes (optional)
- `Holdout-Cmd:` — optional one-shot sealed holdout command executed ONLY by `rsi-gate.mjs finalize` (never run inside the loop)
- `Dataset:` — evaluation dataset/split label for SIM provenance (optional, default `default`)
- `Policy:` — active model/policy label for SIM provenance (optional, default `unspecified`)
- `Carry-SIM:` — `auto` (default; inherits `autoresearch/sim/<module>.json` if present), `none` (cold start), or explicit path to a prior `sim-memory.json`
- `Timeout:` — per-command timeout in seconds (default `300`)
- `Confirm-Timeout:` or `--confirm-timeout <sec>` — optional timeout in seconds dedicated to `Confirm:` runs (defaults to `Timeout:` when omitted)
- `Iterations:` or `--iterations` — bounded iteration count (default `20`)
- `--allow-dirty` — allow starting on a dirty tracked tree (pre-existing edits are hashed and protected from rollback; default refuses dirty trees)
- `--no-fork`, `--fork-after N` (default `5`), `--early-stop-after N` (default `8`), `--post-fork-stop-after N` (default `3`), `Forks: K`, `Guided: R`, `--shared-resource`, `--persist-memory`
- `--no-swarm` / `--serial` — opt out of Swarm Mode and run the sequential Phase 2 RSI loop below
- `--swarm` — explicit backward-compatible alias for Mode A-RSI Swarm (`references/swarm-protocol.md`; already **ON by default** on Swarm-capable hosts)
- `Swarm-Workers: N` — number of parallel explorer workers when Swarm Mode is active (default `3`)

## Upstream Handoff Ingestion

When chained from `discover`, `plan`, `improve`, `reason`, `probe`, or Orchestrator (via `--chain` or latest `autoresearch/*/handoff.json`):
- Read `handoff.json` (including `charter_path` → `research-charter.md` if present, plus any linked `experiment_seed`, `selected_direction`, or `plan` `config`) to pre-populate `Goal`, `Scope`, `Metric`, `Direction`, `Verify`, `Confirm`, `Guard`, `Guard-Metric`, `Holdout`, `Dataset`, and `Policy`.
- If upstream marked `measurable == false` or omitted a verified `Verify`, derive/scaffold a clean read-only Diagnostics verifier in Phase 1 (or stop cleanly at `L3_BLOCKED` — never fabricate a proxy metric).
- Upstream handoff only pre-fills context and never bypasses RSI safety gates: ALWAYS run Phase 0 Gate 0–4 Audit, `orchestrate.sh screen-cmd`, and SHA256 immutable lock. Phase 1 confirmation may be skipped **ONLY** under **Conditional Seamless Handoff** (when ALL 4 conditions in Phase 1 Step 3 hold).

## Phase 0: 4-Gate RSI Readiness Audit

1. Load domain reference only if applicable:
   - `references/algorithm-experiment-protocol.md` if the goal targets ML, clustering, ranking, retrieval, prompts, or heuristics;
   - `references/behavior-preserving-optimization.md` if the goal targets latency, throughput, memory, or runtime;
   - `references/domain-anti-goodhart.md` if the goal targets Quant/Portfolio/Trading or CV/Detection/ML during Gate 1/2 guard setup.
2. Inspect the target codebase and existing tests/evals to evaluate **Gate 0 (Upstream Input Sanity)** + **Gates 1–4**:
   - **Safe Auto-Discovery**: run `bash <skill_dir>/scripts/orchestrate.sh screen-cmd "<cmd>"` BEFORE probing/executing any auto-discovered repository test or benchmark command; check `baseline < 100%` headroom ONLY for pass-rate metrics (never reject 100%-passing test suites on latency, throughput, memory, or other behavior-preserving goals).
   - Gate 0 (Upstream Sanity, Oracle Headroom & Dumb Baseline): spot-check 10–20 real failure samples AND verify theoretical **Oracle Headroom** of the target `Scope` plus a minimal non-LLM **Dumb Structural Baseline** (if `Scope` headroom is exhausted, escalate to `$autoresearch discover` / `references/staged-research-protocol.md` instead of tuning inside a dead-end cage).
   - Gate 1: Mechanical Verifiability
   - Gate 2: Split & Leakage Firewall (`search_dev` vs `confirm_dev` vs `sealed_holdout`; verify `sealed_holdout` sample size and `active_branch_coverage` in Phase 3/4 so the new algorithm branch actually triggers on holdout rather than silently falling back to baseline)
   - Gate 3: Multi-Metric Guardrails (`Guard` / `Guard-Metric` / trivial floor — MUST explicitly lock every user-stated core pain point, e.g. `oversize_rate`, `confirm.recall_50`, alongside aggregate composite scores)
   - Gate 4: Cheap & Reversible Rollback (git-revertable, no irreversible side effects)
3. Assign **Autonomy Tier**: `L1_AUTO`, `L2_GATED`, or `L3_BLOCKED`.
4. **Hard Stop on `L3_BLOCKED`**: If Gate 1 or Gate 4 fails, STOP immediately. Never fabricate a proxy metric; report the exact missing prerequisites to unblock RSI.

## Phase 1: Verifier Scaffolding, Safety Screen & Immutable Lock

1. Derive or scaffold clean, read-only verifier scripts (preferring Diagnostics JSON: `{metric, guard_passed, guard_metrics, diagnostics}` — see `rsi-gate.mjs eval-audit` `scaffold_template` if missing `item_scores` / `top_error_buckets`) if the user only provided a natural-language goal. **Anti-Pre-Baking Rule:** expose clean modular hooks/interfaces in `Scope`, NOT 10 pre-wired boolean parameter switches before exploratory probing (`references/evolution-archive-protocol.md`). When wrapping regex, JSONPath, or numeric assertions, prefer `<skill_dir>/scripts/assert-eval.mjs` (`stdin`-only via pipe, `--config <rules.json>`, emits exit-0 Diagnostics JSON unless `--strict-exit` is passed for `Guard`; verify negative sensitivity cleanly using `init --smoke-cmd "<bad-fixture | assert-eval.mjs --config <rules.json> --expect-fail>"` instead of temporary source edits). Never place evaluators inside `Scope`. When optimizing a composite metric (`F1`, `Sharpe`, composite score) with a `Confirm` split, lock **both** splits' core floor metrics in `Guard-Metric` via stage-namespaced keys (e.g., `verify.recall_50 >= ...; confirm.recall_50 >= ...` or `confirm.max_dd >= ...`) so silent `Confirm` degradation fails in-loop before burning `Holdout`. Also enforce:
   - **Search-to-Holdout Safety Buffer**: set in-loop `--guard-metric` and internal runtime caps tighter than the hard holdout cap (e.g., 10–15% headroom or internal `<= 22%` target for a hard `<= 25%` cap) to absorb out-of-sample drift.
   - **No Ungated Safety Metrics**: every pain-point or safety failure metric emitted in `guard_metrics` MUST either be enforced in `--guard-metric` / `guard_passed` or explicitly marked informational-only.
2. **Safety Screen & Pre-RSI Evaluator Audit**: run `bash <skill_dir>/scripts/orchestrate.sh screen-cmd "<cmd>"` on every derived `Verify`, `Confirm`, and `Guard` command (refuse on `refuse`). Then run `node <skill_dir>/scripts/rsi-gate.mjs eval-audit --metric "<metric>" --verify "<verify_cmd>" [--confirm "<confirm_cmd>"] [--guard "<guard_cmd>"] [--guard-metric "<rules>"] [--scope "<glob1,glob2>"] [--smoke-cmd "<negative_cmd>"] [--dev-split "<path>"] [--confirm-split "<path>"] [--holdout-split "<path>"] [--holdout "<patterns>"]` while evaluators are still unlocked so broken, side-effecting, noisy, insensitive, leaky, or diagnostics-poor evaluators are repaired before starting RSI (split paths are SHA-256 hashed locally and only overlap counts are reported).
3. **Single Upfront Confirmation (`request_user_input`) or Conditional Seamless Handoff**: check whether `autoresearch/sim/<module>.json` (or an overlapping-`Scope` persistent SIM) exists (or explicit `Carry-SIM:`). If no upstream `charter_path` (`research-charter.md`) exists and `$autoresearch rsi` was invoked directly with a brief/underspecified goal (and `--no-charter` is NOT set), embed the concise 6-block Expert Research Charter (`references/research-charter-protocol.md`) in this same confirmation and save it to `<run_dir>/research-charter.md` (copying any upstream charter into `<run_dir>/research-charter.md` so `eval-guard` locks it).
   - **Conditional Seamless Handoff**: skip `request_user_input` ONLY when ALL 4 hold: (a) upstream `discover` / `plan` `handoff.json` sets `user_approved_launch: true` with concrete `Scope`, `Metric`, `Direction`, `Guard-Metric`, `Holdout`, and `Verify`; (b) Phase 0 Gate 0–4 passes (`L1_AUTO` / `L2_GATED`); (c) `orchestrate.sh screen-cmd` returns `ok` on all commands; (d) Phase 1 scaffolding made **zero material deviations** to `Scope`, `Metric`, `Guard-Metric`, or `Holdout`. Otherwise ask once (2–4 concise option labels, details in description) covering:
   - Autonomy Tier (`L1_AUTO` / `L2_GATED`)
   - Editable `Scope:` whitelist globs
   - `Metric` + `Direction` + `Min-Delta`
   - `Verify:` / `Confirm:` / `Guard:` / `Guard-Metric:`
   - SHA256-locked `Protect:` files, `Holdout:` patterns, & optional one-shot `Holdout-Cmd:`
   - SIM / CRSI lineage (`Carry-SIM:` status + `Dataset:` + `Policy:` provenance)
   - `Iterations:` budget (default 20)
   - `Execution Topology`: `Mode A-RSI Swarm` (default, with `Swarm-Workers: N`), `Multi-Track Mode C Sharded` (for 2+ disjoint tracks), or `Auto-Serial` (`[swarm] auto-serial: <reason>`)
4. Create an isolated experiment branch (never run RSI directly on `main`/`master`):
   `git checkout -b rsi/<module>-{YYMMDD}-{HHMM}`
5. Initialize the immutable control plane (`run_dir = autoresearch/rsi-{YYMMDD}-{HHMM}`):
   ```bash
   node <skill_dir>/scripts/rsi-gate.mjs init \
     --run-dir <run_dir> \
     --goal "<goal>" --module "<module>" --tier "<L1_AUTO|L2_GATED>" \
     --scope "<glob1,glob2>" --metric "<metric>" --direction "<dir>" --min-delta "<d>" \
     --verify "<verify_cmd>" [--confirm "<confirm_cmd>"] \
     [--confirm-seeds "<42,123,2026>"] [--confirm-min-delta "<cd>"] \
     [--guard "<guard_cmd>"] [--guard-metric "<rules>"] \
     [--protect "<paths>"] [--holdout "<patterns>"] [--holdout-cmd "<cmd>"] [--smoke-cmd "<cmd>"] [--eval-audit [--eval-audit-repeats "<2>"]] [--allow-dirty] \
     [--bootstrap-ci [--bootstrap-alpha "<0.05>"]] \
     [--soft-hurt-mode "<off|observe|enforce>"] [--soft-hurt-max-count "<int>"] [--soft-hurt-margin "<num>"] [--soft-hurt-noise-floor "<num>"] [--soft-hurt-repair-max "<int>"] [--soft-hurt-scale "<min,max>"] \
     [--no-fork | --fork-after "<N>"] [--early-stop-after "<N>"] [--post-fork-stop-after "<N>"] \
     [--dataset "<dataset>"] [--policy "<policy>"] [--carry-sim "<auto|none|path>"] \
     [--execution-mode "<swarm|auto-serial|user-serial|host-fallback|multi-track-sharded>"] [--serial-reason "<reason>"] \
     --timeout "<sec>" [--confirm-timeout "<sec>"] --iterations "<N>"
   ```
   (If verifier scripts were newly scaffolded, commit or `--protect` them before `init` so dual-domain locking pins their exact SHA256; passing `--eval-audit` runs the pre-RSI evaluator audit before creating `rsi-manifest.json` or `.ar-active` and aborts with exit 3 on `FAIL`, while storing `eval_audit_summary` on `PASS`/`WARN`. `protected_hashes` pins repo-relative evaluator/fixture paths, while `external_tool_hashes` pins out-of-repo scripts/configs referenced by commands or `--protect`; `rsi-gate.mjs` verifies both domains on `evaluate`, `critic-packet`, and `finalize`. Note: `hooks/eval-guard.cjs` enforces at runtime that `read_file` on holdout paths is `deny`, `write_file`/`edit_file` on `rsi-manifest.json`/`rsi-results.tsv`/`sim-memory.json`/`swarm-state.json`/`swarm-board.jsonl`/`stepping-stones.json`/`probe-ledger.tsv`/verifiers/`autoresearch/sim/` is `deny`, and writes outside `Scope` trigger `ask`.)
6. Run Iteration 0 Baseline:
   ```bash
   node <skill_dir>/scripts/rsi-gate.mjs evaluate --manifest <run_dir>/rsi-manifest.json --baseline
   ```
   If baseline crashes or fails `Guard`, abort cleanly and report the broken baseline.

## Phase 2: Diagnostics-Driven Bounded RSI Loop

Before Iteration 1, recall prior lessons (`references/knowledge-loop.md`):
`node <skill_dir>/scripts/learnings.mjs query autoresearch/LEARNINGS.md --query "<goal>" --limit 5`

### Phase 2.0: Execution Mode Decision Gate (MANDATORY before Iteration 1)

**Never silently inject `--no-swarm` or `--serial`.** Evaluate in strict order (first match wins):

1. **Multi-Track / Multi-Milestone Goal (2+ independent tracks with disjoint scopes):**
   - Fan out independent tracks concurrently via **Mode C** (`swarm-ctl.mjs init --mode pipeline`, scheduling dependent waves in DAG order after shared setup).
   - Apply rules 2–5 independently inside each track (`--execution-mode multi-track-sharded` on per-track `rsi-gate.mjs init`).
2. **User Opt-Out (`--no-swarm` or `--serial` passed):**
   - Record `--execution-mode user-serial` in `rsi-gate.mjs init` and run **Phase 2B (Sequential RSI Loop)**.
3. **Host Lacks Native Swarm/Team Primitives:**
   - Record `--execution-mode host-fallback` and fall back gracefully to **Phase 2B**.
4. **Auto-Scale Guard (Automatic Serial Downgrade):**
   - Triggers ONLY when `Iterations <= 5`, OR (**single-file `Scope`** with no multi-file glob AND `Iterations <= 8` AND single `Verify < 60s`), OR trivial single-parameter sweep.
   - Print `[swarm] auto-serial: <reason>`, record `--execution-mode auto-serial --serial-reason "<reason>"` in `rsi-gate.mjs init`, and run **Phase 2B** (tip: if 3+ consecutive `discard` iterations occur in a small serial track, run a single lightweight zero-history `wildcard` / `fork-and-flush` branch to escape local parameter tuning).
5. **Default (Swarm-Capable Host — Mode A-RSI Swarm ON by Default):**
   - Record `--execution-mode swarm` in `rsi-gate.mjs init` and execute **Phase 2A** immediately (`--swarm` accepted as explicit alias; if `--dry-run`, print planned topology without spawning).
   - Reading this skill explicitly authorizes invoking Antigravity's native `swarm` tool (or Claude Code Agent Teams / DSH `dsh-agent-team`).

### Phase 2A: Mode A-RSI Swarm (Default on Swarm-Capable Hosts)

Execute **Mode A-RSI** in `references/swarm-protocol.md` and `references/evolution-archive-protocol.md` (Phases 0, 1, 3, and 4 stay identical):
- Initialize `swarm-ctl.mjs init --mode experiment` + `rsi-gate.mjs worktree-prep`; spawn `diagnostician` (emitting `<=400 tok` `<run_dir>/diag-digest.md`), `explorer-1..M`, zero-history isolated `wildcard` (non-swarm on Antigravity/Claude), `live-critic` (`critique_cap = 1`, enforcing premise probes + `param_tweak` novelty cap), and optional `evaluator` (`--shared-resource`), using native `swarm` (`workspace:"share"`, `swarm{action:"models"}` dynamic routing, `swarm_monitor`) on Antigravity.
- Workers tag proposals with `--axis` and `--change-kind <structural_new|bugfix_on_prior|param_tweak>`, deduplicate `(base_sha, scope_hash)` via `swarm-ctl.mjs hash-files --root <worktree_root> --globs "<scope>"` before `submit --slim`, and **MUST record every failed local experiment** via `swarm-ctl.mjs discard-local --slim` + `rsi-gate.mjs sim record-probe` (never silently revert and leave proposals stuck in `IMPLEMENTING`).
- Only `coordinator` calls `rsi-gate.mjs evaluate --from-sha` + `resolve --slim`, archives Pareto orthogonal winners via `rsi-gate.mjs stepping-stone add`, triggers Auto-Pivot escalation to `$autoresearch discover` when `pivot_recommended: true`, stacks `STALE_BASE` runner-ups, runs Wildcard Flush, then closes (`swarm-ctl.mjs close`, `worktree-clean --all`) before mandatory Phase 3 (`workflows/rsi-critic.py` in `#blind`) and Phase 4 (`rsi-gate.mjs finalize`).

### Phase 2B: Sequential RSI Loop (Fallback / Auto-Serial / `--no-swarm`)

For `iteration = 1 .. max_iterations`:
1. **Fresh-Context Review**: inspect:
   - `node <skill_dir>/scripts/rsi-gate.mjs sim show --manifest <run_dir>/rsi-manifest.json --since-round <R> --summary --format md`
   - `node <skill_dir>/scripts/rsi-gate.mjs regret show --manifest <run_dir>/rsi-manifest.json --format md` (Directional Regret 3-partition digest: `Regressed` / `Unsolved Gap` / `Mastered`, prioritizing regressions without overwriting mastered items)
   - `node <skill_dir>/scripts/eval-tsv.mjs tail <run_dir>/rsi-results.tsv --rows 5` (includes Anti-Amnesia index of prior dead-ends)
   - Only when the prior round was `keep`: inspect `<run_dir>/last_diagnostics.json` (or `diag-digest.md`) and `git diff <prev_incumbent_sha>..<incumbent_sha>` — skip unchanged `last_diagnostics.json` and `git diff` on `discard` rounds
   - Recalled `LEARNINGS.md` `[DEAD_END]` constraints

   **SIM Reasoning Guidelines** (adapted from arXiv:2611.18856 Appendix D.2 & F.6):
   - Check `provenance` (`dataset`, `policy`, `metric`) before trusting any prior entry.
   - Reuse the **root-cause rationale** when it still explains current failures, but reassess the **implementation** whenever dataset or model changes.
   - Explicitly pick `--action add|revise|replace|remove` (prefer `remove` or `revise` when a stronger model renders old workarounds/guardrails counterproductive).
   - Revisit a previously failed direction only when new evidence justifies it.
   - Open a new problem entry (`--problem-id new --problem-name "..."`) when existing diagnoses do not fit; merge duplicate entries via `rsi-gate.mjs sim merge --from P_a --into P_b`.
   - When `Verify` is slow (`> 60s`), draft 2–3 candidate hypotheses and pre-screen them against SIM `missed`/`guard-fail` history before editing & running the strongest one.
2. **Atomic Modification**: form ONE clear hypothesis targeting a concrete error bucket or bottleneck, and edit ONLY files inside `Scope`. Never touch locked evaluators or holdouts (`hooks/eval-guard.cjs` enforces this at runtime).
3. **Gate & Commit via `rsi-gate.mjs` ONLY** (never commit manually or skip `rsi-gate.mjs`):
   ```bash
   node <skill_dir>/scripts/rsi-gate.mjs evaluate \
     --manifest <run_dir>/rsi-manifest.json \
     --iteration <iteration> \
     --problem-id <P_k|new> \
     [--problem-name "<concise root-cause hypothesis>"] \
     --action <add|revise|replace|remove> \
     [--predict-buckets "<b1,b2>"] \
     [--predict-cases "<c1,c2>"] \
     --description "[Hypothesis] <why> | [Knob] <exact change>"
   ```
   `rsi-gate.mjs` automatically enforces strict CLI flags (`--description` required; unknown flags like `--hypothesis` fail fast), scope check, SHA256 verifier integrity, Verify → Confirm → Guard/Guard-Metric, deterministic `fixed`/`missed`/`regressed` SIM attribution (workers/loop SHOULD pass `--predict-buckets` whenever `last_diagnostics.json` reports `top_error_buckets`), atomic commit on `keep`, and automatic rollback on `discard` / `discard-noise` / `guard-fail` / `scope-violation` / `verifier-tampered` / `crash`. Note: `Confirm` timeouts, non-zero exits, or unparseable output classify as `crash` (not `discard-noise`), rolling back without poisoning `seen-hashes.json` or incrementing `consecutive_non_keep`. Preserve this exact CLI flag template across plan/execute handoffs.
   - **1-Shot Scoped Soft-HURT Repair (`--soft-hurt-repair-max <int>`, default `3`, `0` disables):** In `enforce` mode (without `--no-rollback`), when a candidate beats the incumbent in Stage 1 and fails Stage 1.5 solely on Soft-HURT with `1 <= hurt_count <= repair_max` and `gain_count >= hurt_count`, `evaluate` emits `status: "repair-requested"` with `repair_token` and rolls back the working tree (no second repair token is ever emitted for a repair attempt). Run `rsi-gate.mjs repair-checkout --manifest <m> --token <t>` to reapply the patch cleanly, fix the regressions, and re-run `evaluate --manifest <m> --repair-of <t> ...` (edits kept within the original `changed_files` subset relax extra Soft-HURT `margin` to `0`; expanded edits keep strict margin; `rsi-gate.mjs repair-abandon --manifest <m> --token <t>` aborts and counts as non-keep). Direct reads of `<run_dir>/repairs/**/*.patch` and writes under `<run_dir>/repairs/` are denied by `eval-guard`.
4. **Escape Local Optima (`Fork-and-Flush`) & Plateau Stop**: unless `--no-fork`, follow `loop_control.recommended_action` emitted by `rsi-gate.mjs evaluate` (and `iteration-context` hook alerts):
   - Only when `recommended_action === "trigger_fork"` (default after 5 consecutive non-`keep` iterations, or at 33%/66% checkpoints): read `references/fork-and-flush.md`, run `node <skill_dir>/scripts/rsi-gate.mjs fork-prep --manifest <run_dir>/rsi-manifest.json --record-round` (pass `--shared-resource` if set) to get `fork_args`, and execute `workflows/fork-and-flush.py`. Bring any winner in via `git merge --squash <winner_sha>` and run `rsi-gate.mjs evaluate` (`--iteration <next_iter> ... --description "fork winner: ..."`).
   - When `recommended_action === "early_stop"`, stop the search loop cleanly and proceed to Phase 3 (Critic Audit).

### Multi-Arm / Multi-Objective Sweep Protocol (Protocol-First — No `--no-commit`)

No new `rsi-gate.mjs` subcommand is required. **Ban `--no-commit` during competing multi-arm sweeps**: `evaluate --no-commit` keeps `commitSha = manifest.incumbent.sha` yet overwrites `manifest.incumbent`, `seen-hashes`, `sim-memory.json`, and TSV while leaving dirty tracked edits — causing later `--from-sha` to abort on dirty tracked edits, reject Pareto winners with `<= baseline` scalar `Metric`, and mint a new SHA via `merge --squash` + commit (and `stepping-stone` caps at `4`, evicting by unique axis then `primary_metric`).

1. **Isolated sweep**: keep the main worktree clean at `baseline_sha`. Evaluate each pre-registered arm in an isolated branch/worktree off `baseline_sha`, commit cleanly as `arm_sha`, run the locked read-only evaluator (no sealed holdout), and append objective vectors + `arm_sha` to unbounded `<run_dir>/arm-results.jsonl`. Record every rejected/failed sweep arm (or rejected arm family, noting failure mode such as plateau failure, guard fail, or negative attribution) into SIM via `node <skill_dir>/scripts/rsi-gate.mjs sim record-probe --manifest <run_dir>/rsi-manifest.json --what "<arm_id>" --reason "<why rejected>" --outcome discard-local` so `sim-memory.json` and CRSI capture sweep dead-ends instead of staying empty.
2. **Winner selection + single promotion**:
   - **Case A** (`C_win` satisfies `delta > 0 && delta >= min_delta` on scalar `Metric` and passes `Confirm`/`Guard`): run ONE `node <skill_dir>/scripts/rsi-gate.mjs evaluate --manifest <run_dir>/rsi-manifest.json --iteration 1 --from-sha <C_win_sha> --description "<winner>"` (without `--no-commit`).
   - **Case B** (Pareto-better `C_win` has `<= baseline` scalar `Metric`): never force `--from-sha` or inflate scalar `metric`. Either start a fresh run with multi-objective `Verify`, or escalate via `promotion-brief.md` + `arm-results.jsonl` (caveat: `manifest.incumbent.sha === manifest.baseline.sha` in Case B, so Phase 3's `incumbent.sha != baseline.sha` trigger does not auto-fire unless run explicitly on `promotion-brief.md`).
3. **Post-promotion assertions (MANDATORY before `#blind` Critic `rsi-critic.py` and `finalize`)**: verify `git rev-parse HEAD === manifest.incumbent.sha`, clean `git status --porcelain`, and `git diff --exit-code "<selected_winner_sha>" HEAD -- ':(glob)<glob1>' ':(glob)<glob2>'`. Both `rsi-critic.py` and `rsi-gate.mjs critic-packet` automatically attach `<run_dir>/arm-results.jsonl` (when present) alongside `rsi-results.tsv` for anti-Goodhart, multiple-testing, and LOO ablation auditing.

## Phase 3: Independent Adversarial Critic Audit (10-Point Checklist)

When the loop finishes, if `incumbent.sha != baseline.sha` (OR whenever a standalone `<run_dir>/promotion-brief.md` / `stage-report.md` makes empirical attribution claims):
- **Post-promotion sweep check**: after any multi-arm sweep promotion, confirm `git rev-parse HEAD === manifest.incumbent.sha`, clean `git status --porcelain`, and `git diff --exit-code "<selected_winner_sha>" HEAD -- ':(glob)<glob1>' ':(glob)<glob2>'` before launching `#blind` Critic.
- **Mandatory Multi-Lever Ablation Prerequisite**: whenever the incumbent combines `>= 2` distinct orthogonal mechanisms/modules, run and attach single-lever or Leave-One-Out (LOO) ablation evidence (e.g., via `report_path` or `dev-ablations.md`) BEFORE launching `#blind` Critic so Check 10 (`multi_lever_ablation_verified`) can verify every lever is load-bearing.
- On Antigravity: run the zero-history Critic workflow directly (`run_workflow(ScriptPath="<skill_dir>/workflows/rsi-critic.py", Args={"manifest_path": "<run_dir>/rsi-manifest.json", "report_path": "<optional_report>"})`, which embeds the 10-Point checklist including `attribution_evidence_verified`, `structural_baseline_checked`, and `multi_lever_ablation_verified`).
- On non-Antigravity hosts (or when `run_workflow` is unavailable): generate `node <skill_dir>/scripts/rsi-gate.mjs critic-packet --manifest <run_dir>/rsi-manifest.json`, lazy-load `references/rsi-critic-protocol.md` for the 10-Point Anti-Goodhart, SIM & Attribution Checklist, and pass the packet to a fresh non-swarm subagent writing `<run_dir>/critic-report.json`.

## Phase 4: Paired Sealed Holdout, Promotion Brief & CRSI Compounding

1. **Finalize & Paired Baseline-vs-Incumbent Sealed Holdout**: close the RSI run via the control plane BEFORE publishing SIM (if `critic-report.json` has `verdict: "REJECT_CHEAT"`, `finalize` automatically blocks running `holdout_cmd` so the sealed split is not burned; if `<repo>$autoresearch/holdout-ledger.json` shows `opens_count >= 1` for that `holdout_id`, `finalize` fails closed with `holdout-budget-exhausted` unless `--ack-degraded-holdout` is explicitly passed with user approval; otherwise it executes `holdout_cmd` on both incumbent and baseline-restored scope files without leaking raw holdout items, verifies `active_branch_coverage` when reported, removes `.ar-active`, sets `status: "closed"`, regenerates `promotion-brief.md` with the holdout Baseline-vs-Incumbent table, and syncs the run ledger back to the origin repo if in a linked worktree):
   ```bash
   node <skill_dir>/scripts/rsi-gate.mjs finalize --manifest <run_dir>/rsi-manifest.json [--holdout-cmd "<cmd>"] [--holdout-id <id>] [--ack-degraded-holdout] [--skip-baseline-holdout] [--publish-sim]
   ```
2. Present `<run_dir>/promotion-brief.md` to the user:
   - Baseline vs Incumbent metric + Guard-Metric compliance + Paired Sealed Holdout delta
   - SIM evolution summary, causal zero-hit warnings, and any `claim_diff_mismatch` warnings
   - Independent Critic verdict (`APPROVE` / `NEEDS_HUMAN_REVIEW` / `REJECT_CHEAT`) and any findings
   - Exact `git diff` / manual merge commands
   - **Never auto-merge, push, or deploy.**
3. **SIM Publish Gate (for future CRSI runs)**:
   - If Critic verdict is NOT `REJECT_CHEAT` and sealed holdout did NOT fail (unless `--force`), and `--publish-sim` was not already passed to `finalize`:
     - If `consolidation_recommended: true` (`> 30` problems or `> 60` attempts), run `node <skill_dir>/scripts/rsi-gate.mjs sim consolidate --manifest <run_dir>/rsi-manifest.json` first.
     - Confirm with the user via `request_user_input` (unless `--persist-memory` was passed) and publish to `autoresearch/sim/<module>.json` (which persists `scope` for future exact-module or scope-overlap `--carry-sim auto`):
       `node <skill_dir>/scripts/rsi-gate.mjs sim publish --manifest <run_dir>/rsi-manifest.json`
4. **Human-Gated Knowledge Distillation (`LEARNINGS.md` + `playbook.md` + `closeout-check`)** (`references/knowledge-loop.md` + `references/evolution-archive-protocol.md` Harness² Level-1 Playbook): propose at most `<= 2` concise `autoresearch/LEARNINGS.md` entries (including `[DEAD_END]`s) and at most `<= 2` `autoresearch/playbook.md` entries (`PROBE` / `BASELINE` / `SEARCH` / `TRAP`), confirm via `request_user_input` unless `--persist-memory` was passed, write approved entries via `node <skill_dir>/scripts/learnings.mjs append autoresearch/LEARNINGS.md --type <VALIDATED|DEAD_END|DECISION|CORRECTION> --source <run_dir> --summary "<text>" [--scope "<glob>"] --resolve-origin` and `node <skill_dir>/scripts/learnings.mjs playbook autoresearch/playbook.md --category <PROBE|BASELINE|SEARCH|TRAP> --source <run_dir> --summary "<text>" [--scope "<glob>"] [--pin] [--prune] --resolve-origin`, write `<run_dir>/handoff.json`, and run `bash <skill_dir>/scripts/orchestrate.sh closeout-check . --run-dir <run_dir>` surfacing any non-empty `warnings[]` (unmerged research branch, dirty worktree, degraded holdouts, missing learnings update) before concluding.
