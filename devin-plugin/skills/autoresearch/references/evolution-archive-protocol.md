# Evolution Archive, Novelty Rejection, Auto-Pivot & Two-Level Playbook Protocol

Companion reference to `autoresearch:rsi`, `autoresearch:discover`, `scripts/swarm-ctl.mjs`, and `scripts/rsi-gate.mjs` implementing sample-efficient open-ended evolution (adapted from **ShinkaEvolve**, **TS-RSI**, **SIM/CRSI**, and **Harness²**).

---

## 1. Tiered Novelty Rejection Gate (Prevent Micro-Tuning Loops)

Before burning evaluation compute, classify every Swarm proposal using `--axis` and `--change-kind` in `swarm-ctl.mjs propose`:

| `--change-kind` | Meaning | Control-Plane Rule |
|---|---|---|
| **`structural_new`** | Introduces a new mechanism, feature signal, algorithmic structure, or architecture | **Allowed** (unless exact `mechanism_sig` already tested) |
| **`bugfix_on_prior`** | Fixes a verified bug, leak, edge-case, or accounting flaw discovered in a prior run | **Always Allowed** (bypasses `param_tweak` cap and `mechanism_sig` lock so valid fixes like subtracting double-counted reserves are never blocked) |
| **`param_tweak`** | Pure numeric threshold/multiplier/weight adjustment inside an existing mechanism | **Capped at 1 per `axis`** (`low_novelty_param_tweak` exit 3 on 2nd attempt); forces workers to change axis or invent new structure instead of grid-searching constants |

---

## 2. Mandatory Local Failure Accounting (Zero Lost Experiments)

In Swarm Mode, whenever a worker tests an idea locally in its worktree and rejects it (fails fast `Verify`, triggers 0 times, or regresses a core guard):

1. **NEVER silently revert and walk away.**
2. Immediately close the `IMPLEMENTING` proposal on the control plane to free `problem_id` and `write_scopes` locks and update probe accounting:
   ```bash
   node <skill_dir>/scripts/swarm-ctl.mjs discard-local --slim \
     --state <run_dir>/swarm-state.json --proposal <P-001> --worker <worker> \
     --reason "<concise mechanism why it failed>" [--fast-metric <num>] [--axis <axis>] [--change-kind <kind>]
   ```
3. Immediately log the failure mechanism into SIM + `probe-ledger.tsv` so peer workers and future runs inherit the negative lesson:
   ```bash
   node <skill_dir>/scripts/rsi-gate.mjs sim record-probe \
     --manifest <run_dir>/rsi-manifest.json --problem-id <P_k|new> \
     --what "<hypothesis>" --reason "<measured failure mechanism>" \
     --axis "<axis>" --worker <worker> [--metric <num>] [--evidence "<slice counts>"]
   ```

---

## 3. Pareto Stepping-Stone Archive (`stepping-stones.json`, Max 4)

Do not discard an experiment solely because its primary scalar is slightly below incumbent if it yields a major breakthrough on an orthogonal dimension (e.g., halves max drawdown, doubles `recall@0.75`, or cuts OOD errors) while passing all `Guard`/`Guard-Metric` constraints:

1. **Admission & Capacity Cap**: Record via `rsi-gate.mjs stepping-stone add --manifest ... --sha <sha> --metric <primary> --orthogonal-metric <name=val> --axis <axis> --summary "<text>" --guard-passed true [--files "<list>"] [--max-drop <num>]`. Max **4** stones are retained; dominated same-niche candidates are rejected.
2. **Safe Crossover (`Compose`)**: Run `rsi-gate.mjs stepping-stone list` to inspect `disjoint_pairs`. Prioritize composing two stones whose edited `files` are **disjoint** (`disjoint: true`). If `files` overlap, synthesize cleanly on a fresh branch from `incumbent_sha` rather than blind cherry-picking.

---

## 4. Auto-Pivot Circuit Breaker (Break Out of Exhausted Scopes)

When `swarm-ctl.mjs discard-local` / `status` emits `pivot_recommended: true` (`local_discard_streak >= pivot_after`, default `5`, or `probe_budget` exhausted) OR `iteration-context` raises `ACTION=PIVOT_RECOMMENDED`:

1. **Halt repetitive tuning immediately** (`swarm-ctl.mjs close --reason pivot_scope` or pause).
2. Summarize the shared failure mechanisms across `probe-ledger.tsv` and `sim-memory.json` (why the current `Scope` or axes hit diminishing returns).
3. Escalate back to **`/autoresearch discover` (Phases 2–5)** using Red Queen handoff (`node <skill_dir>/scripts/discover-ctl.mjs init --from-rsi-dir <rsi_dir> ...` — reads only safe metadata while `<rsi_dir>/rsi-manifest.json` is open, importing solved slices into `must_not_regress_slices[]` and rotating Phase 1 onto unsolved dev pockets):
   - Re-check `Oracle Headroom` and run targeted `web_search` / Wiki retrieval for cross-boundary alternatives (upstream data, features, architecture, or staged training).
   - Present the empirical failure evidence + proposed **expanded `Scope` / Staged Track** to the user via `ask_user_question` before crossing original `Scope` boundaries.

---

## 5. Harness² Two-Level Self-Evolution Boundary

Adapted from *Harness²: Recursive Agent Harnessing for an Open World* (arXiv:2610.14224):

- **Level 1 (Project Playbook — Auto-Evolving)**: At the end of a `discover`, `rsi`, or `staged-research` run, distill reusable **methodology insights** into project-local `autoresearch/playbook.md` (with `YYYY-MM-DD`, run provenance, and empirical evidence):
  - High-signal error slicing queries & diagnostic probes that exposed real bugs quickly;
  - Domain-specific external search terms / literature families that worked;
  - Validated "dumb structural baselines" for future comparisons;
  - Recurring false-positive traps or premature parameter dead-ends.
- **Level 2 (Global Plugin Source — Proposal-Only Safety Boundary)**: NEVER silently modify installed global plugin code (`~/.claude/plugins/`, `~/.gemini/config/plugins/`, or `autoresearch` skill scripts) during a user domain run. If a framework limitation is discovered during research, emit an explicit, evidence-backed **Framework Improvement Proposal** for user review.
