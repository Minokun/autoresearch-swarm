# Fork-and-Flush

How a metric loop gets out of an idea basin. Sources: Cai et al., "Fork-and-Flush: Escaping Idea Basins in
Autoresearch Agents" ([arXiv:2610.07447](https://arxiv.org/abs/2610.07447)), for the random branches, and Zhang et
al., "Stateless Language Agents: Scaling Long-Horizon Automated Research"
([arXiv:2610.07625](https://arxiv.org/abs/2610.07625)), for the guided branches.

## Why

A single loop plateaus inside one idea basin because its chat history biases every new idea; compaction does not reset this. Two moves break out (Cai et al. [arXiv:2610.07447](https://arxiv.org/abs/2610.07447); Zhang et al. [arXiv:2610.07625](https://arxiv.org/abs/2610.07625)):
- **Flush:** start a fresh agent from repo artifacts only (no chat history).
- **Fork:** run K fresh branches from the same incumbent and keep the best.

## Random and guided branches

A round splits its K branches into two kinds:

| Kind | Told | Brings |
|---|---|---|
| **Random** | Nothing beyond the task. Works out what to try from the files. | Randomness: each fresh agent can land in a basin nobody planned for (fork-and-flush). |
| **Guided** | One concrete experiment, chosen by a stateless Advisor from the results so far. | Coverage: no two branches spend their budget on the same idea, and none repeats a logged failure (stateless agents). |

`Guided: R` sets the guided fraction. Guided branches = `floor(K × R)`; the rest are random. Default R = 0.5.

| K | R = 0.5 | R = 0 | R = 1 |
|---|---|---|---|
| 4 | 2 random + 2 guided | 4 random (fork-and-flush as published) | 4 guided |
| 3 | 2 random + 1 guided | 3 random | 3 guided |
| 2 | 1 random + 1 guided | 2 random | 2 guided |

Keep at least one random branch unless you have a reason not to. Random branches are the only source of ideas
the Advisor would not think of.

## When to run a round

In a metric loop, run rounds on a **fixed schedule**, not when a plateau is detected. The paper tried plateau triggers and
dropped them: small gains keep resetting the stall clock, so a loop creeping upward inside one basin never
triggers, and 15 of 25 plateau-triggered runs used up their budget before the trigger fired.

| Mode | Rounds |
|---|---|
| Bounded, N ≥ 12 iterations | after 33% and 66% of N |
| Bounded, N < 12 | one round, at 50% of N |
| Unbounded | every 20 iterations |

The orchestrator has no fixed iteration budget, so it uses its plateau signal instead (see Orchestrator below).

**Early trigger:** also run a round when 5 consecutive leader iterations since the last `keep` or the last completed fork-and-flush round produced no `keep`. Completing a fork-and-flush round resets that consecutive no-keep counter to `0` (even if no branch beat the incumbent), preventing immediate back-to-back re-fork loops; at most one early round may trigger between scheduled points, and each early round replaces the next scheduled one so the total number of rounds does not grow.

## One round

1. **Protect the incumbent.** The incumbent is the commit with the best metric so far. Tag it
   (`git -c tag.gpgsign=false tag -f autoresearch/incumbent <sha>`, safe even when `tag.gpgsign=true` is enabled globally). No branch may revert or overwrite it.
2. **Fork K branches.** Default K = 4, split into random and guided branches by `Guided: R`. Use K = 2 when `N < 16`, when one Verify run takes more than about 5 minutes, or when
   it needs a single shared resource such as one local stack or one test database. In that shared-resource case run the
   branches one after another.
   - Each branch is a fresh-context sub-agent in its own isolated checkout/worktree, starting at the incumbent:
<!-- host:claude -->
     - Use the `Agent` tool with `isolation: "worktree"`, one call per branch, all in one message when they can run in parallel.
<!-- /host -->
<!-- host:antigravity -->
     - Prefer `run_workflow(ScriptPath="<skill_dir>/workflows/fork-and-flush.py", Args=...)` (uses `parallel()` with `workspace="share"` or `"branch"`, falling back to `pipeline()` when `shared_resource=true`), or `invoke_subagent` with `Workspace: "share"` / `"branch"`.
<!-- /host -->
<!-- host:codex -->
     - Pre-create one detached git worktree per branch (`git worktree add --detach` or `rsi-gate.mjs worktree-prep`), launch each fresh-context branch via `spawn_agent` (`autoresearch-explorer` role) scoped strictly to its worktree path, wait via `wait_agent`, and release non-winning threads via `close_agent`.
<!-- /host -->
<!-- host:dsh,none -->
     - Start a sub-agent with an empty conversation on its own isolated checkout/worktree.
<!-- /host -->
   - Branch budget & split: use `node scripts/fork-select.mjs plan-branches --iterations <N> [--forks K] [--guided R] [--shared-resource]` to compute deterministic K, branch budget (`max(2, round(0.06 × N))`, capped to `K = 2, budget = 2` and `<= max(4, floor(0.35 × N))` for `N < 16`), and `random`/`guided` assignments.
3. **Ask the Advisor** (skip when there are no guided branches). One stateless call returns one experiment per
   guided branch. See Advisor below.
4. **Flush: what a branch is told.**
   - Give it: Goal, Scope, Metric, Direction, Verify, Guard, its iteration budget, the absolute path of the results TSV,
     and the rule that the incumbent tag is protected. When evaluators or datasets live in `.gitignore`d directories
     under `workspace="share"`, pass `origin_repo` and `symlink_paths` (e.g. `["autoresearch/rsi-verifiers", "tmp"]`)
     so fresh worktrees can read-only symlink them without committing. For RSI runs with `sim-memory.json`, also pass
     `sim_memory_path` as a read-only artifact so fresh branches see why inherited mechanisms exist and avoid
     breaking load-bearing fixes or repeating documented dead-ends.
   - A guided branch also gets its assigned experiment. Its first iteration tests that experiment. If it is
     kept, later iterations build on it; if not, the branch continues freely for the rest of its budget.
   - Do not give it: the leader's hypotheses, plans, ranking of ideas, or a summary of the conversation. The
     results TSV and `git log` are artifacts, so the branch may read them. That is the "files" half of
     fork-and-flush.
   - Do not tell random branches to "try something completely different". In the paper that directive had no
     measurable effect on which branch won. A concrete assignment is a different thing: in the stateless-agents
     paper, explicit experiment assignments helped.
5. **Each branch runs the core loop** (Phases 1–7) on its own branch, and returns its best metric and its kept
   commits.
6. **Select.** Use `node scripts/fork-select.mjs select <results.json> --incumbent <metric> --direction <dir>` (or the `fork-and-flush.py` workflow output): the branch with the best metric wins. On a tie with the incumbent, the branch still wins, because its context is fresh.
   - Bring the winner's kept commits onto the loop branch (fast-forward or cherry-pick). Discard the other
     branches and remove their worktrees.
   - If no branch beat the incumbent, the loop branch stays at the incumbent, and the winner's context still
     becomes the leader.
7. **Hand over leadership.** The winning branch's agent continues as the leader until the next round.
<!-- host:claude -->
   Resume it with `SendMessage` so its context carries on; if not resumable, re-read the TSV and `git log` and treat prior hypotheses as stale.
<!-- /host -->
<!-- host:antigravity -->
   Resume it with `send_message` so its context carries on; if not resumable, re-read the TSV and `git log` and treat prior hypotheses as stale.
<!-- /host -->
<!-- host:codex -->
   Resume the winning branch via `send_input` / `resume_agent` so its context carries on; if already closed, re-read the TSV and `git log` and treat prior hypotheses as stale.
<!-- /host -->
<!-- host:dsh,none -->
   If the platform can resume it, carry on its context; otherwise re-read the TSV and `git log` and treat earlier hypotheses as stale.
<!-- /host -->
8. **Log.**
   - One TSV row per branch with status `fork-{k}`, carrying that branch's best metric. Start the description
     with `random:` or `guided: <experiment>`.
   - One row with status `fork-select`, naming the winner, its kind, and whether it beat the incumbent — prefer the canonical writer `node <skill_dir>/scripts/rsi-gate.mjs fork-prep --manifest <run_dir>/rsi-manifest.json --record-select <results.json>` so the 10-cell TSV description matches `winner=<id> kind=<guided|random|unknown|none> beat=<true|false>`.

The loop's final result is the best metric any branch or the leader ever reached, not the leader's last value.

## Advisor

A fresh-context sub-agent, called once per round before the branches start. It plans; it never edits files.

- **Reads:** Goal, Scope, Metric, Direction, the results TSV, `git log`, the incumbent's diff against the
  baseline, and (for RSI runs) `sim-memory.json` as a read-only artifact (checking provenance before trusting
  prior entries). Not the leader's conversation, hypotheses, or plans: the Advisor is flushed too.
- **Returns:** exactly one experiment per guided branch. Each is one change, stated concretely enough to make in
  one iteration (what to change, where, and the expected effect on the metric).
- **Rules:** the experiments differ from each other, and none repeats a change the TSV already records as
  `discard`, `crash`, or `metric-error`. Prefer directions the TSV shows as untried or under-explored over more
  tuning of what already worked.

Over a run, compare wins by kind in the `fork-select` rows. If one kind never wins, move R toward the other (wired mechanically via `fork-select.mjs plan-branches --guided-history <tsv> --alpha <A>` and `rsi-gate.mjs fork-prep --alpha <A>`; Laplace prior `alpha = 1`, snapped across `0.25 / 0.5 / 0.75` while keeping at least 1 `random` branch for `K >= 2`). When `fork-prep` emits sibling `advisor_hints` (`simplify_recommended`, optional `--include-stone-digest`, or `contrast_excerpt`), pass them **only** to the stateless Advisor / Diagnostician — never into `branches[]` or `random` / `wildcard` workers.

## Orchestrator

The branch Metric is units remaining (lower is better) and Verify is the confirmed predicate command, so the round works for every archetype.

When `orchestrate.sh plateau` exits 0 (flat) and the cycle ceiling is not reached, run one round from the incumbent while
`fork_rounds_since_progress` is below 2, add 1 to it, and continue the loop. Reset it to 0 whenever units
improve. Once 2 rounds pass with no progress, stop and report `PLATEAU`. `orchestrate.sh verdict` follows
the same rule: it answers `FORK` while rounds remain and `PLATEAU` after. Under `--no-fork`, skip the rounds
and treat `FORK` as `PLATEAU`.

## Opt out

Use `--no-fork` for mechanical sweeps with no idea basin (e.g., parameter grids or fixed fix lists); when Verify is expensive, prefer `K = 2` over skipping rounds.
