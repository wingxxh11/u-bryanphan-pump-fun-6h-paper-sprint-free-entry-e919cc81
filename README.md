# u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/wingxxh11/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/wingxxh11/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

An early-momentum paper-trading bot for the Pump.fun 6h Paper Sprint, revised with loss-streak size scaling. It buys fresh bonding curves that draw several distinct buyers with strong net inflow in their first few trades — sized against the harness buy cap with a guarded top-up that rides winners while inflow stays alive — and refuses curves the creator is already dumping or that pumped too far before a fill can land. A small-stake pace tier keeps the 20-coin round-trip guardrail satisfied without diluting the main edge. Exits are mechanical: hard stop, half off at a take-profit, trailing stop, creator-dump exit, hold limit, and a dead-curve exit. After two consecutive losing core round trips, new core entries are sized at half (quarter after four) until a winning core round trip restores full size, shrinking exposure exactly while the window is proving hostile without ever skipping a late winner outright. See STRATEGY.md for the reasoning and measured evidence.

## Run it

```sh
node main.ts < batches.ndjson
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=pluckymen&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
