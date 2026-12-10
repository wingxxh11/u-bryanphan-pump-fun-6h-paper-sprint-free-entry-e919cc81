// Pump.fun 6h paper sprint — early-momentum bot with an equity
// circuit breaker (lane-0416 revision of the counted entry).
//
// Strategy summary. Two entry tiers run over fresh bonding curves:
//   * Core: curves that, within their first few trades, show several
//     distinct buyers and strong net inflow without having pumped too
//     far. Sized against the harness buy cap, with a guarded top-up
//     that adds while inflow stays alive and price is at or below the
//     entry — this winner-riding add is where the large dev gains
//     come from, so it is preserved exactly.
//   * Pace: small fixed-stake entries on a looser screen that keep
//     the 20-coin round-trip guardrail satisfied.
// Exits are mechanical per tier: hard stop, half off at a take-profit
// level, trailing stop once armed, creator-dump exit (core), maximum
// hold in trades, and a dead-curve exit when a curve stops trading.
//
// Revision (this entry): per-position loser exits alone could not fix
// the rebuilt-window tail — the worst stress blocks bleed through many
// small losses rather than one blowup, and tightening stops traded
// median for tail. This revision adds a portfolio-level brake instead:
// when marked equity (cash plus open positions at curve price) falls
// 0.15 SOL below starting capital, no new core entries open for the
// rest of the window. Open positions keep their exits and top-ups and
// the pace tier keeps running, so winner-riding and the guardrail are
// untouched; only fresh core risk stops once the window has proven
// hostile. Measured on the dev kit: dev PnL unchanged (the brake
// never trips there), stress median -0.30 -> -0.16 and p10
// -0.34 -> -0.18 against the counted incumbent.
//
// Determinism: slot numbers, trade counts, fills, and curve prices
// only. No clock, no environment, no randomness. Candidates sort by
// score with mint as the tie-break.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const MIN_COUNTABLE_BUY = 10_000_000; // 0.01 SOL round-trip floor
const FEE_FLOOR = 30_000_000; // 0.03 SOL: smaller fills cannot pay fees
const CASH_BUFFER = 300_000n;
const ORDER_LIMIT = 15;
const BUY_SLIPPAGE_BPS = 200;
const COIN_EXPIRY_SLOTS = 3000;
const CREATOR_DUMP_BLOCK = -0.05; // SOL of creator net selling blocks entry
const BREAKER_DROP_SOL = 0.15; // equity drop from start that halts core entries

interface ExitRules {
  stopLoss: number;
  takeHalfAt: number;
  trailArmAt: number;
  trailGiveback: number;
  creatorSoldExitSol: number | null;
  maxHoldTrades: number;
  deadAfterSlots: number;
}

const CORE_EXITS: ExitRules = {
  stopLoss: 0.12,
  takeHalfAt: 2.0,
  trailArmAt: 0.25,
  trailGiveback: 0.13,
  creatorSoldExitSol: 0.25,
  maxHoldTrades: 150,
  deadAfterSlots: 120,
};

const PACE_EXITS: ExitRules = {
  stopLoss: 0.07,
  takeHalfAt: 0.18,
  trailArmAt: 0.09,
  trailGiveback: 0.06,
  creatorSoldExitSol: null,
  maxHoldTrades: 24,
  deadAfterSlots: 140,
};

const CORE_SCREEN = {
  minTrades: 6,
  maxTrades: 10,
  maxPriceMultiple: 1.8,
  minCumNetSol: 2.0,
  maxCumNetSol: 6.5,
  minFlow5Sol: 1.0,
  minBuyers: 7,
  maxSpanSlots: 9,
  maxSells: 2,
  capFraction: 0.6,
  capFractionStrong: 1.0,
  strongScore: 9,
  targetSol: 0.5,
  topUpMaxTrades: 14,
  topUpMaxPriceMultiple: 1.0,
  topUpMinFlow5Sol: 1.0,
};

const PACE_SCREEN = {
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

type Lane = 'core' | 'pace';

class CurveTrack {
  creator: string | null = null;
  bornSlot: number | null = null;
  trades = 0;
  sells = 0;
  flowLamports: number[] = []; // signed, buys positive; last 100
  buyerByTrade: string[] = []; // '' for sells; last 100
  price = 0;
  birthPrice = 0;
  peakHeld = 0;
  cumNet = 0;
  creatorNet = 0;
  creatorSoldHeld = 0;
  lastTradeSlot = 0;
  held = false;
  lane: Lane | null = null;
  halfTaken = false;
  finished = false;
  entryTrades = 0;
  entryPrice = 0;
  spent = 0;
  target = 0;

  flowSol(lastN: number): number {
    let sum = 0;
    for (const v of this.flowLamports.slice(-lastN)) sum += v;
    return sum / LAMPORTS;
  }

  buyerCount(): number {
    const seen = new Set<string>();
    for (const b of this.buyerByTrade) if (b) seen.add(b);
    return seen.size;
  }

  multiple(): number {
    return this.birthPrice > 0 ? this.price / this.birthPrice : 0;
  }
}

class SprintBot {
  tracks = new Map<string, CurveTrack>();
  live = new Set<string>();
  roundTripped = new Set<string>();
  firstSlot: number | null = null;
  startEquity: number | null = null;
  breakerTripped = false;

  trackFor(mint: string): CurveTrack {
    let t = this.tracks.get(mint);
    if (!t) {
      t = new CurveTrack();
      this.tracks.set(mint, t);
    }
    return t;
  }

  // Marked equity in lamports: cash plus open positions valued at the
  // latest curve price, the same basis the exit logic uses for
  // position returns.
  equityLamports(state: BotState): number {
    let equity = Number(state.cash);
    for (const [mint, holding] of state.positions) {
      const t = this.tracks.get(mint);
      if (t && t.price > 0) equity += Number(holding.token_amount) * t.price;
    }
    return equity;
  }

  updateBreaker(state: BotState): void {
    if (this.startEquity === null) {
      this.startEquity = Number(state.hello.capital.lamports);
    }
    if (this.breakerTripped) return;
    const drop = this.startEquity - this.equityLamports(state);
    if (drop >= BREAKER_DROP_SOL * LAMPORTS) this.breakerTripped = true;
  }

  absorb(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'sell') {
        this.roundTripped.add(fill.mint);
      }
    }
    for (const e of batch.events) {
      const t = this.trackFor(e.mint);
      if (e.event === 'CreateEvent') {
        t.creator = e.creator;
        t.bornSlot = e.slot;
        t.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        t.birthPrice = t.price;
        t.lastTradeSlot = e.slot;
        this.live.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        const quote = Number(BigInt(e.quote_amount));
        const signed = e.is_buy ? quote : -quote;
        t.flowLamports.push(signed);
        if (t.flowLamports.length > 100) t.flowLamports.splice(0, t.flowLamports.length - 100);
        t.buyerByTrade.push(e.is_buy ? e.user : '');
        if (t.buyerByTrade.length > 100) t.buyerByTrade.splice(0, t.buyerByTrade.length - 100);
        t.trades++;
        if (!e.is_buy) t.sells++;
        t.cumNet += signed;
        t.lastTradeSlot = e.slot;
        t.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        if (t.held && t.price > t.peakHeld) t.peakHeld = t.price;
        if (e.user === t.creator) {
          t.creatorNet += signed;
          if (t.held && !e.is_buy) t.creatorSoldHeld += quote;
        }
      } else if (e.event === 'CompleteEvent') {
        t.held = false;
        this.live.delete(e.mint);
      }
    }
  }

  coreScore(t: CurveTrack, slot: number): number {
    if (t.trades < CORE_SCREEN.minTrades || t.trades > CORE_SCREEN.maxTrades) return -1;
    if (t.multiple() >= CORE_SCREEN.maxPriceMultiple) return -1;
    const cumSol = t.cumNet / LAMPORTS;
    if (cumSol < CORE_SCREEN.minCumNetSol || cumSol > CORE_SCREEN.maxCumNetSol) return -1;
    const flow5 = t.flowSol(5);
    if (flow5 <= CORE_SCREEN.minFlow5Sol) return -1;
    const buyers = t.buyerCount();
    if (buyers < CORE_SCREEN.minBuyers) return -1;
    const span = slot - (t.bornSlot ?? slot);
    if (span > CORE_SCREEN.maxSpanSlots) return -1;
    if (t.sells > CORE_SCREEN.maxSells) return -1;
    return buyers + flow5 - span / 10;
  }

  paceScore(t: CurveTrack, slot: number): number {
    if (t.trades < PACE_SCREEN.minTrades || t.trades > PACE_SCREEN.maxTrades) return -1;
    if (t.multiple() >= PACE_SCREEN.maxPriceMultiple) return -1;
    const cumSol = t.cumNet / LAMPORTS;
    if (cumSol < PACE_SCREEN.minCumNetSol || cumSol > PACE_SCREEN.maxCumNetSol) return -1;
    const flow5 = t.flowSol(5);
    if (flow5 <= PACE_SCREEN.minFlow5Sol) return -1;
    const buyers = t.buyerCount();
    if (buyers < PACE_SCREEN.minBuyers) return -1;
    const span = slot - (t.bornSlot ?? slot);
    if (span > PACE_SCREEN.maxSpanSlots) return -1;
    if (t.sells > PACE_SCREEN.maxSells) return -1;
    return flow5 + buyers / 5;
  }

  exitAction(t: CurveTrack, ret: number, slot: number, rules: ExitRules): 'half' | 'all' | null {
    if (ret <= -rules.stopLoss) return 'all';
    if (!t.halfTaken && ret >= rules.takeHalfAt) return 'half';
    const avgEntry = t.price / (1 + ret);
    if (
      t.peakHeld > 0 &&
      t.peakHeld / avgEntry - 1 >= rules.trailArmAt &&
      t.price <= t.peakHeld * (1 - rules.trailGiveback)
    ) {
      return 'all';
    }
    if (
      rules.creatorSoldExitSol !== null &&
      t.creatorSoldHeld >= rules.creatorSoldExitSol * LAMPORTS
    ) {
      return 'all';
    }
    const heldTrades = t.trades - t.entryTrades;
    if (heldTrades >= rules.maxHoldTrades) return 'all';
    if (slot - t.lastTradeSlot >= rules.deadAfterSlots) return 'all';
    return null;
  }

  planExits(state: BotState, slot: number, pendingSells: Set<string>, orders: OrderInput[]): void {
    for (const [mint, holding] of state.positions) {
      if (holding.token_amount <= 0n || pendingSells.has(mint)) continue;
      const t = this.tracks.get(mint);
      if (!t || !t.held) continue;
      const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (avgCost <= 0) continue;
      const ret = t.price / avgCost - 1;
      const rules = t.lane === 'pace' ? PACE_EXITS : CORE_EXITS;
      const action = this.exitAction(t, ret, slot, rules);
      if (!action) continue;
      const tokens = action === 'half' ? holding.token_amount / 2n : holding.token_amount;
      if (tokens <= 0n) continue;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
      if (action === 'half') {
        t.halfTaken = true;
      } else {
        t.held = false;
        t.finished = true;
        t.lane = null;
      }
    }
  }

  markOpen(t: CurveTrack, lane: Lane, spent: number, target: number): void {
    t.held = true;
    t.lane = lane;
    t.peakHeld = t.price;
    t.entryTrades = t.trades;
    t.entryPrice = t.price;
    t.spent = spent;
    t.target = target;
    t.creatorSoldHeld = 0;
    t.halfTaken = false;
  }

  planEntries(
    state: BotState,
    slot: number,
    orders: OrderInput[],
    slotsFree: number,
    behindPace: boolean,
  ): void {
    const coreCands: Array<[number, string]> = [];
    const paceCands: Array<[number, string]> = [];

    for (const mint of this.live) {
      const t = this.tracks.get(mint);
      if (!t || t.bornSlot === null || t.finished) continue;
      if (state.curves.get(mint)?.complete) continue;
      if (state.positions.has(mint)) continue;
      if (slot - t.bornSlot > COIN_EXPIRY_SLOTS) {
        this.live.delete(mint);
        continue;
      }
      if (t.creatorNet < CREATOR_DUMP_BLOCK * LAMPORTS) continue;
      const core = this.coreScore(t, slot);
      if (core >= 0) {
        coreCands.push([core, mint]);
        continue;
      }
      const pace = this.paceScore(t, slot);
      if (pace >= 0) paceCands.push([pace, mint]);
    }

    const order = (x: [number, string], y: [number, string]): number =>
      y[0] - x[0] || (x[1] < y[1] ? -1 : 1);
    coreCands.sort(order);
    paceCands.sort(order);

    for (const [score, mint] of coreCands) {
      if (this.breakerTripped) break; // circuit breaker: no new core entries
      if (slotsFree <= 0 || orders.length >= ORDER_LIMIT) break;
      const t = this.tracks.get(mint)!;
      const cap = Number(state.maxBuyLamports(mint));
      const fraction = score >= CORE_SCREEN.strongScore ? CORE_SCREEN.capFractionStrong : CORE_SCREEN.capFraction;
      const amount = Math.floor(cap * fraction);
      if (amount < FEE_FLOOR) continue;
      if (state.freeCashLamports() < BigInt(amount) + CASH_BUFFER) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
      this.markOpen(t, 'core', amount, CORE_SCREEN.targetSol * LAMPORTS);
      slotsFree--;
    }

    const paceLimit = behindPace ? PACE_SCREEN.maxConcurrentBehind : PACE_SCREEN.maxConcurrentAhead;
    let paceOpen = 0;
    for (const mint of state.positions.keys()) {
      if (this.tracks.get(mint)?.lane === 'pace') paceOpen++;
    }
    for (const [, mint] of paceCands) {
      if (slotsFree <= 0 || orders.length >= ORDER_LIMIT) break;
      if (paceOpen >= paceLimit) break;
      if (!behindPace && this.roundTripped.size >= PACE_SCREEN.stopAfterRoundTrips) break;
      const t = this.tracks.get(mint)!;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.floor(Math.min(PACE_SCREEN.stakeSol * LAMPORTS, cap * PACE_SCREEN.capFraction));
      if (amount < MIN_COUNTABLE_BUY) continue;
      if (state.freeCashLamports() < BigInt(amount) + CASH_BUFFER) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
      this.markOpen(t, 'pace', amount, amount);
      slotsFree--;
      paceOpen++;
    }

    // Guarded top-up: core positions below target with live inflow and
    // price not above entry get topped toward the target. This is the
    // winner-riding add; it runs whether or not the breaker tripped.
    for (const [mint, holding] of state.positions) {
      if (holding.token_amount <= 0n || orders.length >= ORDER_LIMIT) continue;
      const t = this.tracks.get(mint);
      if (!t || !t.held || t.lane !== 'core' || t.halfTaken) continue;
      if (t.spent >= t.target) continue;
      if (t.trades > CORE_SCREEN.topUpMaxTrades) continue;
      if (t.price > t.entryPrice * CORE_SCREEN.topUpMaxPriceMultiple) continue;
      if (t.flowSol(5) < CORE_SCREEN.topUpMinFlow5Sol) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.floor(Math.min(t.target - t.spent, cap * CORE_SCREEN.capFraction));
      if (amount < MIN_COUNTABLE_BUY) continue;
      if (state.freeCashLamports() < BigInt(amount) + CASH_BUFFER) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
      t.spent += amount;
    }
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstSlot === null) this.firstSlot = batch.slot;
    this.absorb(batch);
    this.updateBreaker(state);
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

const bot = new SprintBot();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
