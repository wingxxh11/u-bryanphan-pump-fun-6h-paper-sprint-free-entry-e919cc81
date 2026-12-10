# Strategy — early-momentum bot with equity circuit breaker

## Edge

Fresh Pump.fun curves that attract several distinct buyers with strong
net inflow inside their first few trades tend to keep running long
enough for a mechanical exit ladder to bank a multiple. The bot's
core tier screens for exactly that shape (6–10 trades, at least 7
distinct buyers, last-5 flow above 1 SOL, price below 1.8x birth,
creator not dumping), sizes against the harness buy cap, and tops up
toward a 0.5 SOL target while inflow stays alive and price is at or
below entry. The top-up is the winner-riding mechanism: on the dev
window the top 3 coins make 89% of the gains, and removing the adds
was measured to destroy the dev edge. A small-stake pace tier on a
looser screen keeps the 20-coin round-trip guardrail satisfied.

## Why a circuit breaker (this revision)

The counted incumbent's weakness is its rebuilt-window tail: on the
kit's 6 block-surrogate stress copies it posts median -0.30 and p10
-0.34 SOL. Tightening per-position loser exits (closer stops, shorter
dead-curve fuse, stall exits) improved the median but worsened p10 —
the worst blocks bleed through many small losses, not one blowup, so
exit tightening mostly forfeits recoveries. This revision attacks the
bleed at portfolio level: when marked equity (cash plus positions at
curve price) falls 0.15 SOL below starting capital, new core entries
stop for the rest of the window. Open positions keep their exits and
guarded top-ups, and the pace tier keeps running, so winner-riding
and the guardrail are untouched.

## Measured evidence (dev kit, official grade-local, process driver)

| Entry | Dev PnL | 2x-fee | Stress median | Stress p10 | Stress p90 |
|---|---|---|---|---|---|
| Counted incumbent | +1.034 | +0.903 | -0.30 | -0.34 | +0.12 |
| Loser-cut revision (prior lane) | +1.126 | +0.992 | -0.28 | -0.38 | +0.13 |
| This revision (breaker 0.15) | +1.126 | +0.992 | -0.16 | -0.18 | +0.13 |

Dev action log is byte-identical to the loser-cut revision (the
breaker never trips on the dev window), guardrails met, L1 regrade
reproduced byte for byte. Stress blocks for this revision:
-0.18, +0.13, -0.16, -0.14, -0.16, -0.16 SOL — the bleed floor is
capped near the breaker threshold instead of compounding to -0.38.

## Determinism

Slot numbers, trade counts, fills, and curve prices only. No clock,
no environment, no randomness. Candidates sort by score with mint as
the tie-break.
