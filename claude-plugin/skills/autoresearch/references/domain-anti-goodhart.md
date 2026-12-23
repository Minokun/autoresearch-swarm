# Domain Anti-Goodhart Checklists & `Guard-Metric` Mappings

Conditionally loaded when the target project matches **Quant / Portfolio / Trading** or **CV / Detection / ML**.
Persist applicable traps and concrete `Guard-Metric` rules into `<run_dir>/research-charter.md` (Sections 4 & 6) so `rsi-critic` audits them automatically with zero inline bloat.

---

## 0. Pre-Existing Baseline & Oracle Integrity Audit (`Gate -0.5` — Never Presume Baseline Innocence)

Before trusting incumbent repo baseline metrics or launching optimization, run a read-only sanity check on the existing data panel, labels, and evaluator pipeline:
- **Quant / Portfolio**: verify delisted-stock financial coverage & forced liquidation (no 100% survivorship bias), contractual vs. actual ex-post maturity/redemption dates, point-in-time vs. final ex-post ratings, split/dividend QFQ continuity (catch extreme jumps like `-90% / +900%` or arithmetic dividend distortions), and strict `T-1` fill-price causality.
- **CV / Detection / ML**: verify whether fast/offline evaluators replay cached upstream artifacts (proposals, embeddings, vocab caches) that decouple from planned `Scope` edits (**`PROXY_LIVE_DECOUPLED`**), check ground-truth box/label noise, and inspect project-level `<repo>/autoresearch/holdout-ledger.json` (`rsi-gate.mjs holdout status`) for cross-run adaptive holdout reuse (`opens_count >= 2`).

---

## 1. Quant / Portfolio / Trading Checklist

1. **Lookahead, Survivorship & Delisting Bias**
   - *Trap*: Using `T`-day close or intraday prices for `T`-day fills, omitting delisted/matured/defaulted instruments, or leaking future index constituent lists.
   - *Enforcement*: Enforce strict `T-1` signal causality and point-in-time universe inclusion (delisted/expired instruments retained through exit).
   - *Slicer Check*: Audit signal timestamps vs execution timestamps and verify delisted/expired instruments appear in historical universe snapshots.
   - *Guard-Metric*: `confirm.net_after_cost_sharpe >= <threshold>; oos_subperiod_min_sharpe >= <threshold>`

2. **Fill-Price, Price-Limit & Cost Illusion**
   - *Trap*: Assuming mid/close fills on illiquid instruments, trading through price-limit locks or trading halts, or undercharging commissions and market impact.
   - *Enforcement*: Model bid-ask + impact slippage, block limit-locked/suspended fills, and stress-test `2x` transaction cost sensitivity.
   - *Slicer Check*: Count fills near daily high/low/limit and compare gross vs net PnL across cost multipliers (`1x` vs `2x`).
   - *Guard-Metric*: `net_after_cost_sharpe >= <threshold>; slippage_2x_sharpe >= <threshold>; limit_blocked_fill_count == 0`

3. **Turnover & Capacity Blowup**
   - *Trap*: Inflating backtest Sharpe via hyper-frequent churn or oversized allocations into micro-cap or low-liquidity instruments that cannot absorb real capital.
   - *Enforcement*: Cap daily/annual portfolio turnover, ADV participation rate, and minimum holding horizon.
   - *Slicer Check*: Measure actual vs target portfolio weight deployment, daily turnover distribution, and bottom-quintile liquidity PnL share.
   - *Guard-Metric*: `turnover <= <threshold>; adv_participation_max <= <threshold>; avg_holding_days >= <threshold>`

4. **Single-Regime, Outlier-Trade, or Single-Asset Concentration**
   - *Trap*: Aggregate Sharpe/CAGR comes almost entirely from one bull market, one sector squeeze, a few lucky outlier trades, or a single secular-bull asset/instrument inside a multi-asset or satellite pool (e.g., 70%+ confirm-window PnL from one ETF/commodity).
   - *Enforcement*: Require positive performance across non-overlapping subperiods/regimes, bound tail drawdown and single-trade PnL concentration, and run a **single-asset reversal counterfactual** (leave-one-out or sharp drawdown stress on the top-contributing asset) before promoting any multi-asset or satellite track.
   - *Slicer Check*: Slice annual/quarterly/regime PnL, inspect top-K trade PnL share, and report **top-1 asset PnL share** (full period & confirm window) plus **peak single-asset weight** before proposing thresholds.
   - *Guard-Metric*: `oos_subperiod_min_sharpe >= <threshold>; max_drawdown >= <threshold>; confirm.max_drawdown >= <threshold>; top3_trade_pnl_share <= <threshold>; top1_asset_pnl_share <= <threshold>; top1_asset_max_weight <= <threshold>`

5. **Multiple-Testing & Thin-Sample Overfit**
   - *Trap*: Tuning dozens of thresholds or rules on sparse trades until a tiny sample looks heroic in-sample.
   - *Enforcement*: Lock minimum trade counts on both `Verify` and `Confirm` splits and enforce the 1-`param_tweak`-per-axis novelty cap.
   - *Slicer Check*: Track trade count per parameter degree of freedom and flag any regime with `< 30` closed trades.
   - *Guard-Metric*: `trade_count_min >= <threshold>; confirm.trade_count_min >= <threshold>`

---

## 2. CV / Object Detection / ML Checklist

1. **Train / Val / Test Scene, Sequence or Group Leakage**
   - *Trap*: Random frame-level splits place adjacent frames from the same camera, video sequence, session, or physical group in both train and val/holdout.
   - *Enforcement*: Enforce group/entity/session-disjoint splits and verify zero group-hash overlap in Stage `G0`.
   - *Slicer Check*: Compute entity/camera/session ID intersection across train, `search_dev`, `confirm_dev`, and `sealed_holdout`.
   - *Guard-Metric*: `entity_overlap_count == 0; slice_coverage >= <threshold>`

2. **Class-Imbalance Precision / Recall Threshold Gaming**
   - *Trap*: Raising aggregate precision/F1 by shifting confidence thresholds, abstaining on hard classes, or flooding candidate predictions (`avg_boxes` spike).
   - *Enforcement*: Lock per-class minimum AP and recall at fixed false-positive rate on both `Verify` and `Confirm`, plus prediction-count ceilings.
   - *Slicer Check*: Inspect per-class PR curves, prediction-count histograms, and confirm-vs-verify recall parity.
   - *Guard-Metric*: `recall_at_fixed_fpr >= <threshold>; per_class_min_ap >= <threshold>; confirm.recall_50 >= <threshold>; avg_boxes_per_img <= <threshold>`

3. **Resolution, Crop & TTA Eval-Cost Inflation**
   - *Trap*: Buying minor AP gains by silently doubling input resolution, adding multi-scale crops, or stacking heavy TTA that violates deployment budgets.
   - *Enforcement*: Measure end-to-end inference latency and peak GPU memory under target production batch/device inside `Guard-Metric`.
   - *Slicer Check*: Profile full preprocess + forward + postprocess wall-clock `p95` latency and peak VRAM at target batch size.
   - *Guard-Metric*: `latency_ms_p95 <= <threshold>; vram_gb_max <= <threshold>`

4. **Domain-Shift & Hard-Negative Collapse**
   - *Trap*: High clean-val AP masks severe false-positive explosions on empty/glare/night backgrounds or recall collapse on unseen domains/environments.
   - *Enforcement*: Gate on dedicated hard-negative false-positive rate and empirical attribute/OOD slices (`luminance`, `domain`, `scale`).
   - *Slicer Check*: Slice recall/FPR across luminance quantiles, object area buckets, and held-out OOD domains/environments.
   - *Guard-Metric*: `hard_neg_fp_rate <= <threshold>; ood_slice_min_f1 >= <threshold>`

5. **Label-Noise & Box-Size Overfitting**
   - *Trap*: Fitting coarse or noisy ground-truth boxes with oversized/merged predictions that score high on `IoU@0.5` while failing tight localization.
   - *Enforcement*: Pair tight localization metrics (`IoU@0.75` or `matched_mIoU`) with an explicit oversize ceiling; never use a biased proxy alone.
   - *Slicer Check*: Measure `pred_area / gt_area` distribution (`oversize_rate`) and spot-check failure boxes for ground-truth noise.
   - *Guard-Metric*: `oversize_rate <= <threshold>; matched_miou >= <threshold>`

6. **Cross-Runtime & Export Preprocessing Parity**
   - *Trap*: Attributing PyTorch-vs-ONNX/TensorRT box-count or confidence drift to export operator/precision error when preprocessing differs (e.g., rectangular `rect=True` vs square `rect=False` letterbox, RGB/BGR order, or normalization).
   - *Enforcement*: Lock identical input preprocessing across runtimes and inspect pre-NMS raw tensor diff before blaming operator/NMS precision.
   - *Slicer Check*: Compare raw pre-NMS tensor max/mean abs diff on identical square-letterboxed inputs alongside post-NMS box-count match and `mean_iou`.
   - *Guard-Metric*: `exact_count_match_pct == 100; mean_iou_parity >= 0.99; max_conf_diff <= 0.01`
