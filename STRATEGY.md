# Strategy: early-momentum curve bot with a guardrail pace lane

## Why this shape

The final grading window is a hidden future 6 hours of pump.fun chain
data, so the entry is built for a transferable per-window edge, not for
the published dev window's headline. Measured evidence on this harness
family (prior sprints on the same template and dev dataset) showed:

- Strict early-momentum screens (several distinct buyers, strong net
  inflow within the first 6–10 trades, price not yet multiplied, creator
  not selling) carry a repeatable edge.
- High trip counts with low win rates pay multiples in fees and bleed on
  rebuilt windows even when the dev headline looks better. Fee load and
  win rate carry the tail; dev PnL alone does not.
- Ultra-strict screens fail the 20-coin round-trip guardrail on 6h
  slices, so a small-stake pace lane is mandatory insurance — and a
  second concurrent pace position only adds drag.

## Design

Core tier: curves with 6–10 trades, at least 7 distinct buyers, net
inflow of 2–6.5 SOL, last-5-trade flow above 1 SOL, born within 9 slots,
price below 1.8x birth, at most 2 sells, creator net not negative.
Sized at 0.6x (1.0x for strong scores) of the harness 1%-of-reserve buy
cap, with a fee-aware minimum stake and a guarded top-up toward 0.5 SOL
while inflow stays positive and price has not run past entry.

Pace tier: looser shape (4–14 trades, 4+ buyers, flow above 0.6 SOL),
0.04 SOL stakes, at most one concurrent while round-trip pace is
healthy, widening only when pace falls behind schedule; stops opening
once 24 round trips are banked ahead of pace.

Exits (both tiers, tier-tuned constants): hard stop, half off at a
take-profit, trailing stop once armed, creator-dump exit (core), a
trade-count hold limit, and a dead-curve exit.

## Measured evidence (official grade-local, process driver)

- Cycle 1 (extra-strict screens/exits): +0.013 SOL, 24 round trips —
  rejected; the stricter screens starved entries.
- Cycle 2 (evidence-proven region): +1.036 SOL, 50 round trips, win
  rate 0.34, max drawdown 1.57%, fees 0.120 SOL, +0.904 SOL at 2x fees,
  guardrails met, L1 regrade byte-identical. Stress-6: median -0.31,
  p10 -0.32, 5 of 6 copies lost money.
- Cycle 3 (tighter pace exits, 0.04 SOL pace stake): +1.034 SOL, 50
  round trips, win rate 0.34, max drawdown 1.47%, +0.903 SOL at 2x
  fees. Stress-6: median -0.30, p10 -0.34, 4 of 6 lost; paired copies
  vs cycle 2: wins 4, loses 1, ties 1 — adopted at no dev cost.
  Against the proven prior-sprint reference on the same copies
  (median -0.26, p10 -0.35, 4 of 6 lost, dev +0.890), cycle 3's tail
  is reference-class while its dev score and 2x-fee PnL are higher.
- Flow-score alternative family (single tier, score-proportional
  stakes): -0.935 SOL (178 round trips) and -0.711 SOL after tightening
  (146 round trips) — rejected; it overtrades and pays for it in fees.

Stress-copy arbitration against the proven prior-sprint reference is
recorded in the lane report; the shipped parameters are the ones that
survive rebuilt windows, not only the dev window.

## Determinism

No clock, no environment, no randomness. Every decision is a pure
function of the batches seen so far, and candidate lists sort by score
with a mint tie-break, so the grader's two executions produce
byte-identical action logs.
