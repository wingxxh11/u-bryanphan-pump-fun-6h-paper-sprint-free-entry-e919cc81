# Strategy — early-momentum bot with loss-streak size scaling

## Edge

Fresh Pump.fun curves that attract several distinct buyers with strong
net inflow inside their first few trades tend to keep running long
enough for a mechanical exit ladder to bank a multiple. The bot's
core tier screens for exactly that shape (6–10 trades, at least 7
distinct buyers, last-5 flow above 1 SOL, price below 1.8x birth,
creator not dumping), sizes against the harness buy cap, and tops up
toward a 0.5 SOL target while inflow stays alive and price is at or
below entry. The top-up is the winner-riding mechanism: on the dev
window the top 3 coins make most of the gains, and removing the adds
was measured to destroy the dev edge. A small-stake pace tier on a
looser screen keeps the 20-coin round-trip guardrail satisfied.

## Why loss-streak scaling (this revision)

The counted incumbent's weakness is its rebuilt-window tail: on the
kit's 6 block-surrogate stress copies it posts median -0.30 and p10
-0.34 SOL. Tightening per-position loser exits (closer stops, shorter
dead-curve fuse, stall exits) improved the median but worsened p10 —
the worst blocks bleed through many small losses, not one blowup, so
exit tightening mostly forfeits recoveries. Losses in bleed blocks
arrive in clusters, so this revision prices the cluster instead of
the single position: after 2 consecutive losing core round trips,
new core entries are sized at half (cap fraction and target halved)
until a winning core round trip restores full size; after 4
consecutive losers, quarter size. Entries still happen, so a late
winner is never missed outright — it is carried smaller while the
window is proving hostile — and open positions keep their exits and
top-ups.

Two measured design points matter:

- Only core round trips move the streak. Pace round trips are small,
  frequent, and loss-prone by design; counting them kept core size
  halved almost permanently and dev PnL collapsed to -0.09 SOL
  because dev winners arrived during pace-driven streaks.
- An equity circuit breaker (halt core entries 0.15 SOL below start)
  was measured as an alternative and also passed the gate (stress
  median -0.16, p10 -0.18, dev unchanged at +1.126), but paired
  block-by-block the streak rule matched or beat the breaker and the
  breaker+streak combination on every stress copy, so the streak
  rule ships alone.

## Measured evidence (dev kit, official grade-local, process driver)

| Entry | Dev PnL | 2x-fee | Stress median | Stress p10 | Stress p90 |
|---|---|---|---|---|---|
| Counted incumbent | +1.034 | +0.903 | -0.30 | -0.34 | +0.12 |
| Loser-cut revision (prior lane) | +1.126 | +0.992 | -0.28 | -0.38 | +0.13 |
| Equity breaker variant | +1.126 | +0.992 | -0.16 | -0.18 | +0.13 |
| This revision (streak scaling) | +0.910 | +0.820 | -0.08 | -0.10 | +0.28 |

Stress blocks for this revision: -0.08, +0.28, +0.06, -0.04, -0.09,
-0.10 SOL — every copy beats the counted incumbent's paired copy
(-0.31, 0.00, +0.12, -0.34, -0.30, -0.22) except blocks-03, and the
worst copy improves from -0.34 to -0.10. Guardrails met (34 round
trips), L1 regrade reproduced byte for byte.

## Determinism

Slot numbers, trade counts, fills, and curve prices only. No clock,
no environment, no randomness. Candidates sort by score with mint as
the tie-break.
