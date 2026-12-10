// Pump.fun 6h Paper Sprint entry (e919cc81): early-momentum curve bot.
//
// Thesis, from measured evidence on this harness family: a fresh bonding
// curve that draws many distinct buyers with strong net inflow inside its
// first few trades tends to keep rising briefly, while curves the creator
// is already selling into, or that have already multiplied before a fill
// can land, do not. The final grading window is a hidden future 6h slice,
// so the design optimises for a transferable per-window edge rather than a
// dev-window headline: few, well-screened trades, low fee load, and a
// small-stake pace lane that only exists to keep the 20-coin round-trip
// guardrail safely satisfied.
//
// Two tiers:
//   Core  - strict early-momentum shape, sized against the harness
//           1%-of-reserve buy cap with a guarded top-up toward a SOL
//           target while inflow stays positive and price has not run.
//   Pace  - looser small-stake entries, at most one concurrent while the
//           round-trip pace is healthy; the pace lane is insurance, not
//           edge, and extra concurrency only adds fee drag.
//
// Exits are mechanical and identical in spirit across tiers: hard stop,
// half off at a take-profit, trailing stop once armed, creator-dump exit
// (core only), a trade-count hold limit, and a dead-curve exit. A
// fee-aware minimum stake keeps tiny fills from paying more in fees than
// they can plausibly return.
//
// Determinism: no clock, no environment, no randomness. Candidate lists
// are sorted by score with a mint tie-break, so the grader's two
// executions produce byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
const ROUND_TRIP_FLOOR = 10_000_000; // 0.01 SOL: a buy below this cannot count
const FEE_AWARE_MIN = 70_000_000; // 0.07 SOL: below this, fees eat the edge
const CASH_RESERVE = 300_000n;
const ORDER_BUDGET = 15; // harness allows 16 orders per batch; keep one spare
const SLIPPAGE_BPS = 200;
const MAX_COIN_AGE_SLOTS = 3000;
const CREATOR_DUMP_BLOCK_SOL = -0.05;

interface ExitPlan {
  stopLoss: number;
  takeHalfAt: number;
  trailArmAt: number;
  trailGiveback: number;
  creatorSoldExitSol: number | null;
  maxHoldTrades: number;
  deadAfterSlots: number;
}

const CORE_EXIT: ExitPlan = {
  stopLoss: 0.10,
  takeHalfAt: 1.8,
  trailArmAt: 0.22,
  trailGiveback: 0.12,
  creatorSoldExitSol: 0.2,
  maxHoldTrades: 130,
  deadAfterSlots: 180,
};

const PACE_EXIT: ExitPlan = {
  stopLoss: 0.07,
  takeHalfAt: 0.18,
  trailArmAt: 0.09,
  trailGiveback: 0.06,
  creatorSoldExitSol: null,
  maxHoldTrades: 28,
  deadAfterSlots: 140,
};

const CORE = {
  minTrades: 6,
  maxTrades: 10,
  maxPriceMultiple: 1.7,
  minCumNetSol: 2.2,
  maxCumNetSol: 6.5,
  minFlow5Sol: 1.1,
  minBuyers: 7,
  maxSpanSlots: 9,
  maxSells: 2,
  capFraction: 0.65,
  capFractionStrong: 1.0,
  strongScore: 9,
  targetSol: 0.45,
  topUpMaxTrades: 13,
  topUpMaxPriceMultiple: 0.98,
  topUpMinFlow5Sol: 1.0,
};

const PACE = {
  minTrades: 4,
  maxTrades: 14,
  maxPriceMultiple: 2.1,
  minCumNetSol: 1.2,
  maxCumNetSol: 9,
  minFlow5Sol: 0.6,
  minBuyers: 4,
  maxSpanSlots: 25,
  maxSells: 3,
  stakeSol: 0.04,
  capFraction: 0.5,
  maxConcurrentAhead: 1,
  maxConcurrentBehind: 5,
  stopAfterRoundTrips: 24,
};

type Tier = 'core' | 'pace';

class Curve {
  creator: string | null = null;
  bornSlot: number | null = null;
  tradeCount = 0;
  sellCount = 0;
  signedFlow: number[] = []; // lamports, buys positive; last 100 trades
  tradeBuyers: string[] = []; // buyer per trade, '' for sells; last 100
  price = 0;
  birthPrice = 0;
  peakWhileHeld = 0;
  cumNetLamports = 0;
  creatorNetLamports = 0;
  creatorSoldWhileHeld = 0;
  lastTradeSlot = 0;
  held = false;
  tier: Tier | null = null;
  halfTaken = false;
  finished = false;
  entryTradeCount = 0;
  entryPrice = 0;
  spentLamports = 0;
  targetLamports = 0;

  flowSol(lastN: number): number {
    let total = 0;
    for (const v of this.signedFlow.slice(-lastN)) total += v;
    return total / LAMPORTS_PER_SOL;
  }

  distinctBuyers(): number {
    const seen = new Set<string>();
    for (const b of this.tradeBuyers) if (b) seen.add(b);
    return seen.size;
  }

  priceMultiple(): number {
    return this.birthPrice > 0 ? this.price / this.birthPrice : 0;
  }
}

class EarlyMomentumBot {
  curves = new Map<string, Curve>();
  live = new Set<string>();
  roundTripped = new Set<string>();
  firstSlot: number | null = null;

  curveFor(mint: string): Curve {
    let c = this.curves.get(mint);
    if (!c) {
      c = new Curve();
      this.curves.set(mint, c);
    }
    return c;
  }

  absorb(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'sell') {
        this.roundTripped.add(fill.mint);
      }
    }
    for (const e of batch.events) {
      const c = this.curveFor(e.mint);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.bornSlot = e.slot;
        c.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        c.birthPrice = c.price;
        c.lastTradeSlot = e.slot;
        this.live.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        const quote = Number(BigInt(e.quote_amount));
        const signed = e.is_buy ? quote : -quote;
        c.signedFlow.push(signed);
        if (c.signedFlow.length > 100) c.signedFlow.splice(0, c.signedFlow.length - 100);
        c.tradeBuyers.push(e.is_buy ? e.user : '');
        if (c.tradeBuyers.length > 100) c.tradeBuyers.splice(0, c.tradeBuyers.length - 100);
        c.tradeCount++;
        if (!e.is_buy) c.sellCount++;
        c.cumNetLamports += signed;
        c.lastTradeSlot = e.slot;
        c.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        if (c.held && c.price > c.peakWhileHeld) c.peakWhileHeld = c.price;
        if (e.user === c.creator) {
          c.creatorNetLamports += signed;
          if (c.held && !e.is_buy) c.creatorSoldWhileHeld += quote;
        }
      } else if (e.event === 'CompleteEvent') {
        c.held = false;
        this.live.delete(e.mint);
      }
    }
  }

  coreScore(c: Curve, slot: number): number {
    if (c.tradeCount < CORE.minTrades || c.tradeCount > CORE.maxTrades) return -1;
    if (c.priceMultiple() >= CORE.maxPriceMultiple) return -1;
    const cumSol = c.cumNetLamports / LAMPORTS_PER_SOL;
    if (cumSol < CORE.minCumNetSol || cumSol > CORE.maxCumNetSol) return -1;
    const flow5 = c.flowSol(5);
    if (flow5 <= CORE.minFlow5Sol) return -1;
    const buyers = c.distinctBuyers();
    if (buyers < CORE.minBuyers) return -1;
    const span = slot - (c.bornSlot ?? slot);
    if (span > CORE.maxSpanSlots) return -1;
    if (c.sellCount > CORE.maxSells) return -1;
    return buyers + flow5 - span / 10;
  }

  paceScore(c: Curve, slot: number): number {
    if (c.tradeCount < PACE.minTrades || c.tradeCount > PACE.maxTrades) return -1;
    if (c.priceMultiple() >= PACE.maxPriceMultiple) return -1;
    const cumSol = c.cumNetLamports / LAMPORTS_PER_SOL;
    if (cumSol < PACE.minCumNetSol || cumSol > PACE.maxCumNetSol) return -1;
    const flow5 = c.flowSol(5);
    if (flow5 <= PACE.minFlow5Sol) return -1;
    const buyers = c.distinctBuyers();
    if (buyers < PACE.minBuyers) return -1;
    const span = slot - (c.bornSlot ?? slot);
    if (span > PACE.maxSpanSlots) return -1;
    if (c.sellCount > PACE.maxSells) return -1;
    return flow5 + buyers / 5;
  }

  exitDecision(c: Curve, ret: number, slot: number, plan: ExitPlan): 'half' | 'all' | null {
    if (ret <= -plan.stopLoss) return 'all';
    if (!c.halfTaken && ret >= plan.takeHalfAt) return 'half';
    const avgEntry = c.price / (1 + ret);
    if (
      c.peakWhileHeld > 0 &&
      c.peakWhileHeld / avgEntry - 1 >= plan.trailArmAt &&
      c.price <= c.peakWhileHeld * (1 - plan.trailGiveback)
    ) {
      return 'all';
    }
    if (
      plan.creatorSoldExitSol !== null &&
      c.creatorSoldWhileHeld >= plan.creatorSoldExitSol * LAMPORTS_PER_SOL
    ) {
      return 'all';
    }
    if (c.tradeCount - c.entryTradeCount >= plan.maxHoldTrades) return 'all';
    if (slot - c.lastTradeSlot >= plan.deadAfterSlots) return 'all';
    return null;
  }

  planExits(state: BotState, slot: number, pendingSells: Set<string>, orders: OrderInput[]): void {
    for (const [mint, holding] of state.positions) {
      if (holding.token_amount <= 0n || pendingSells.has(mint)) continue;
      const c = this.curves.get(mint);
      if (!c || !c.held) continue;
      const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (avgCost <= 0) continue;
      const ret = c.price / avgCost - 1;
      const plan = c.tier === 'pace' ? PACE_EXIT : CORE_EXIT;
      const action = this.exitDecision(c, ret, slot, plan);
      if (!action) continue;
      const tokens = action === 'half' ? holding.token_amount / 2n : holding.token_amount;
      if (tokens <= 0n) continue;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
      if (action === 'half') {
        c.halfTaken = true;
      } else {
        c.held = false;
        c.finished = true;
        c.tier = null;
      }
    }
  }

  markOpen(c: Curve, tier: Tier, spent: number, target: number): void {
    c.held = true;
    c.tier = tier;
    c.peakWhileHeld = c.price;
    c.entryTradeCount = c.tradeCount;
    c.entryPrice = c.price;
    c.spentLamports = spent;
    c.targetLamports = target;
    c.creatorSoldWhileHeld = 0;
    c.halfTaken = false;
  }

  planEntries(
    state: BotState,
    slot: number,
    orders: OrderInput[],
    slotsFree: number,
    behindPace: boolean,
  ): void {
    const coreCandidates: Array<[number, string]> = [];
    const paceCandidates: Array<[number, string]> = [];

    for (const mint of this.live) {
      const c = this.curves.get(mint);
      if (!c || c.bornSlot === null || c.finished) continue;
      if (state.curves.get(mint)?.complete) continue;
      if (state.positions.has(mint)) continue;
      if (slot - c.bornSlot > MAX_COIN_AGE_SLOTS) {
        this.live.delete(mint);
        continue;
      }
      if (c.creatorNetLamports < CREATOR_DUMP_BLOCK_SOL * LAMPORTS_PER_SOL) continue;
      const core = this.coreScore(c, slot);
      if (core >= 0) {
        coreCandidates.push([core, mint]);
        continue;
      }
      const pace = this.paceScore(c, slot);
      if (pace >= 0) paceCandidates.push([pace, mint]);
    }

    const byScoreThenMint = (x: [number, string], y: [number, string]): number =>
      y[0] - x[0] || (x[1] < y[1] ? -1 : 1);
    coreCandidates.sort(byScoreThenMint);
    paceCandidates.sort(byScoreThenMint);

    for (const [score, mint] of coreCandidates) {
      if (slotsFree <= 0 || orders.length >= ORDER_BUDGET) break;
      const c = this.curves.get(mint)!;
      const cap = Number(state.maxBuyLamports(mint));
      const fraction = score >= CORE.strongScore ? CORE.capFractionStrong : CORE.capFraction;
      const amount = Math.floor(cap * fraction);
      if (amount < FEE_AWARE_MIN) continue;
      if (state.freeCashLamports() < BigInt(amount) + CASH_RESERVE) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(amount), max_slippage_bps: SLIPPAGE_BPS });
      this.markOpen(c, 'core', amount, CORE.targetSol * LAMPORTS_PER_SOL);
      slotsFree--;
    }

    const paceLimit = behindPace ? PACE.maxConcurrentBehind : PACE.maxConcurrentAhead;
    let paceOpen = 0;
    for (const mint of state.positions.keys()) {
      if (this.curves.get(mint)?.tier === 'pace') paceOpen++;
    }
    for (const [, mint] of paceCandidates) {
      if (slotsFree <= 0 || orders.length >= ORDER_BUDGET) break;
      if (paceOpen >= paceLimit) break;
      if (!behindPace && this.roundTripped.size >= PACE.stopAfterRoundTrips) break;
      const c = this.curves.get(mint)!;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.floor(Math.min(PACE.stakeSol * LAMPORTS_PER_SOL, cap * PACE.capFraction));
      if (amount < ROUND_TRIP_FLOOR) continue;
      if (state.freeCashLamports() < BigInt(amount) + CASH_RESERVE) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(amount), max_slippage_bps: SLIPPAGE_BPS });
      this.markOpen(c, 'pace', amount, amount);
      slotsFree--;
      paceOpen++;
    }

    // Guarded top-up: core positions still below target, inflow alive,
    // price not yet above entry (never chase our own fill upward).
    for (const [mint, holding] of state.positions) {
      if (holding.token_amount <= 0n || orders.length >= ORDER_BUDGET) continue;
      const c = this.curves.get(mint);
      if (!c || !c.held || c.tier !== 'core' || c.halfTaken) continue;
      if (c.spentLamports >= c.targetLamports) continue;
      if (c.tradeCount > CORE.topUpMaxTrades) continue;
      if (c.price > c.entryPrice * CORE.topUpMaxPriceMultiple) continue;
      if (c.flowSol(5) < CORE.topUpMinFlow5Sol) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.floor(
        Math.min(c.targetLamports - c.spentLamports, cap * CORE.capFraction),
      );
      if (amount < ROUND_TRIP_FLOOR) continue;
      if (state.freeCashLamports() < BigInt(amount) + CASH_RESERVE) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(amount), max_slippage_bps: SLIPPAGE_BPS });
      c.spentLamports += amount;
    }
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstSlot === null) this.firstSlot = batch.slot;
    this.absorb(batch);
    const orders: OrderInput[] = [];

    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
    }

    this.planExits(state, batch.slot, pendingSells, orders);

    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    const elapsed = batch.slot - this.firstSlot;
    const paceNeed = 22 * Math.min(elapsed / 50_000, 1);
    const behindPace = elapsed > 8_000 && this.roundTripped.size < paceNeed;

    this.planEntries(state, batch.slot, orders, slotsFree, behindPace);
    return orders;
  }
}

const bot = new EarlyMomentumBot();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
