// Early-momentum Pump.fun curve bot with cluster-priced core sizing.
//
// Two tiers share one replay:
//   core — a strict early-momentum screen (a handful of trades, many
//          distinct buyers, strong recent net inflow, price still near
//          birth, creator not dumping). Core size is priced against the
//          harness buy cap and topped up toward a fixed SOL target
//          while inflow stays alive and price is at or below entry.
//   pace — a small-stake tier on a looser screen whose job is keeping
//          the round-trip guardrail comfortably satisfied.
//
// Core size also carries a loss-streak governor: bleed windows produce
// clustered losing round trips, so consecutive losing *core* round
// trips shrink new core size (half after two, quarter after four)
// until a winning core round trip restores full size. Pace round
// trips never move the streak — they are frequent, small and
// loss-prone by design, and letting them drive the signal would keep
// core size halved almost permanently.
//
// Determinism: slot numbers, trade counts, fills and curve prices
// only. No clock, no environment, no randomness. Candidates sort by
// score with mint as the tie-break.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type BotState,
  type Batch,
  type ChainEvent,
  type Fill,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------
// Tunables. Every threshold the strategy uses lives here, named, so a
// revision cycle changes numbers in exactly one place.
// ------------------------------------------------------------------

const SOL = Number(LAMPORTS_PER_SOL);

// Core screen: the early-momentum shape.
const CORE_MIN_TRADES = 6;
const CORE_MAX_TRADES = 10;
const CORE_MIN_BUYERS = 7;
const CORE_FLOW_WINDOW = 5; // trades in the recent-flow window
const CORE_MIN_FLOW_SOL = 1.0; // net inflow over that window
const CORE_MAX_PRICE_MULT = 1.8; // price vs birth price ceiling

// Core sizing: a fraction of the harness buy cap, topped up toward a
// target while the position is not underwater versus entry.
const CORE_CAP_FRACTION = 0.5;
const CORE_TARGET_SOL = 0.5;
const CORE_MIN_ORDER_SOL = 0.02;

// Pace screen: looser, smaller, faster.
const PACE_MIN_TRADES = 3;
const PACE_MAX_TRADES = 14;
const PACE_MIN_BUYERS = 3;
const PACE_MIN_FLOW_SOL = 0.15;
const PACE_MAX_PRICE_MULT = 2.5;
const PACE_ORDER_SOL = 0.02;

// Exit ladder, as multiples of average entry price.
const TAKE_HALF_MULT = 3.0; // bank half the position here
const TRAIL_ARM_MULT = 3.0; // trailing stop arms once this is seen
const TRAIL_KEEP = 0.6; // exit when price falls to this share of peak
const STOP_MULT = 0.6; // hard stop for core
const PACE_STOP_MULT = 0.7;
const PACE_TAKE_MULT = 2.0;

// Dead-curve fuse: slots without a trade before we walk away.
const CORE_DEAD_SLOTS = 1500;
const PACE_DEAD_SLOTS = 600;

// Loss-streak governor (core round trips only).
const STREAK_HALF_AT = 2;
const STREAK_QUARTER_AT = 4;

// Slippage tolerance handed to the harness on every order.
const SLIPPAGE_BPS = 800;

// Cash we refuse to commit, so a late core candidate can still size.
const CASH_RESERVE_SOL = 0.05;

// ------------------------------------------------------------------
// Per-mint bookkeeping the shim does not keep for us.
// ------------------------------------------------------------------

interface CurveMemory {
  birthPrice: number; // SOL per token at creation (0 until known)
  buyers: Set<string>; // distinct buyers seen
  creatorSold: boolean; // creator has sold into the curve
  recentFlow: number[]; // signed SOL flow of the last trades
  lastTradeSlot: number;
  entered: boolean; // we have bought this mint before
}

interface PositionMemory {
  tier: 'core' | 'pace';
  halfTaken: boolean;
  peakMult: number; // best price multiple of entry seen so far
  adds: number; // top-ups sent
}

interface LedgerEntry {
  tier: 'core' | 'pace';
  tokens: bigint; // tokens currently accounted
  costLamports: bigint; // SOL cost still attached to those tokens
  proceedsLamports: bigint; // SOL banked from sells so far
  spentLamports: bigint; // SOL spent on buys so far
}

const curves = new Map<string, CurveMemory>();
const positions = new Map<string, PositionMemory>();
const ledger = new Map<string, LedgerEntry>();
const orderTier = new Map<string, 'core' | 'pace'>();
const sellPending = new Set<string>();

// Consecutive losing core round trips; the governor's only state.
let coreLossStreak = 0;

// ------------------------------------------------------------------
// Small helpers.
// ------------------------------------------------------------------

function curveMemory(mint: string): CurveMemory {
  let mem = curves.get(mint);
  if (mem === undefined) {
    mem = {
      birthPrice: 0,
      buyers: new Set<string>(),
      creatorSold: false,
      recentFlow: [],
      lastTradeSlot: -1,
      entered: false,
    };
    curves.set(mint, mem);
  }
  return mem;
}

/** Spot price in SOL per token from virtual reserves. */
function spotPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** Net signed SOL flow over the last `window` trades we recorded. */
function windowFlow(mem: CurveMemory, window: number): number {
  let total = 0;
  const start = Math.max(0, mem.recentFlow.length - window);
  for (let i = start; i < mem.recentFlow.length; i++) total += mem.recentFlow[i];
  return total;
}

/**
 * The streak governor: how much of full core size a new core entry
 * may use right now. Two straight losing core round trips halve it,
 * four quarter it; any winning core round trip resets the streak.
 */
function streakFactor(): number {
  if (coreLossStreak >= STREAK_QUARTER_AT) return 0.25;
  if (coreLossStreak >= STREAK_HALF_AT) return 0.5;
  return 1;
}

function solToLamports(sol: number): bigint {
  return BigInt(Math.round(sol * SOL));
}

function lamportsToSol(lamports: bigint): number {
  return Number(lamports) / SOL;
}

// ------------------------------------------------------------------
// Event intake: fold this batch's chain events into curve memory.
// ------------------------------------------------------------------

function ingestEvent(event: ChainEvent): void {
  if (event.event === 'CreateEvent') {
    const mem = curveMemory(event.mint);
    const vt = Number(BigInt(event.virtual_token_reserves));
    const vq = Number(BigInt(event.virtual_quote_reserves));
    if (vt > 0) mem.birthPrice = vq / vt;
    mem.lastTradeSlot = event.slot;
    return;
  }
  if (event.event !== 'TradeEvent') return;
  const mem = curveMemory(event.mint);
  if (mem.birthPrice === 0) {
    // First sight through a trade: anchor birth to the earliest
    // reserves we can see so the price-multiple screen still works.
    const vt = Number(BigInt(event.virtual_token_reserves));
    const vq = Number(BigInt(event.virtual_quote_reserves));
    if (vt > 0) mem.birthPrice = vq / vt;
  }
  const sol = Number(BigInt(event.sol_amount)) / SOL;
  mem.recentFlow.push(event.is_buy ? sol : -sol);
  if (mem.recentFlow.length > 24) mem.recentFlow.shift();
  if (event.is_buy) mem.buyers.add(event.user);
  if (!event.is_buy && event.user === event.creator) mem.creatorSold = true;
  mem.lastTradeSlot = event.slot;
}

// ------------------------------------------------------------------
// Fill intake: the realized-PnL ledger that feeds the streak.
// Buys attach cost to tokens; sells remove cost in proportion to
// the tokens sold. A round trip closes when the ledger's token
// balance reaches zero, and only core round trips move the streak.
// ------------------------------------------------------------------

function ingestFill(fill: Fill): void {
  sellPending.delete(fill.mint);
  if (fill.status !== 'filled') return;
  let entry = ledger.get(fill.mint);
  if (entry === undefined) {
    entry = {
      tier: orderTier.get(fill.client_id) ?? 'pace',
      tokens: 0n,
      costLamports: 0n,
      proceedsLamports: 0n,
      spentLamports: 0n,
    };
    ledger.set(fill.mint, entry);
  }
  const tokens = BigInt(fill.token_amount);
  const quote = BigInt(fill.quote_lamports);
  if (fill.side === 'buy') {
    entry.tokens += tokens;
    entry.costLamports += quote;
    entry.spentLamports += quote;
    return;
  }
  // Sell: remove the sold share of attached cost.
  if (entry.tokens > 0n) {
    const removed = (entry.costLamports * tokens) / entry.tokens;
    entry.costLamports -= removed;
  }
  entry.tokens -= tokens;
  entry.proceedsLamports += quote;
  if (entry.tokens <= 0n) {
    const pnl = entry.proceedsLamports - entry.spentLamports;
    if (entry.tier === 'core') {
      coreLossStreak = pnl > 0n ? 0 : coreLossStreak + 1;
    }
    ledger.delete(fill.mint);
    positions.delete(fill.mint);
  }
}

// ------------------------------------------------------------------
// Screens. Each returns a score for ranking, or null for no entry.
// ------------------------------------------------------------------

function coreScore(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  const mem = curves.get(mint);
  if (curve === undefined || mem === undefined || curve.complete) return null;
  if (mem.entered) return null;
  if (curve.trades < CORE_MIN_TRADES || curve.trades > CORE_MAX_TRADES) return null;
  if (mem.buyers.size < CORE_MIN_BUYERS) return null;
  if (mem.creatorSold) return null;
  const flow = windowFlow(mem, CORE_FLOW_WINDOW);
  if (flow <= CORE_MIN_FLOW_SOL) return null;
  const price = spotPrice(state, mint);
  if (price <= 0 || mem.birthPrice <= 0) return null;
  if (price >= mem.birthPrice * CORE_MAX_PRICE_MULT) return null;
  // Rank by inflow strength, then breadth of buyers.
  return flow * 10 + mem.buyers.size;
}

function paceScore(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  const mem = curves.get(mint);
  if (curve === undefined || mem === undefined || curve.complete) return null;
  if (mem.entered) return null;
  if (curve.trades < PACE_MIN_TRADES || curve.trades > PACE_MAX_TRADES) return null;
  if (mem.buyers.size < PACE_MIN_BUYERS) return null;
  const flow = windowFlow(mem, CORE_FLOW_WINDOW);
  if (flow <= PACE_MIN_FLOW_SOL) return null;
  const price = spotPrice(state, mint);
  if (price <= 0 || mem.birthPrice <= 0) return null;
  if (price >= mem.birthPrice * PACE_MAX_PRICE_MULT) return null;
  return flow * 10 + mem.buyers.size;
}

// ------------------------------------------------------------------
// Order construction.
// ------------------------------------------------------------------

function coreEntryOrder(state: BotState, mint: string): OrderInput | null {
  const cap = state.maxBuyLamports(mint);
  if (cap <= 0n) return null;
  const factor = streakFactor();
  const byCap = lamportsToSol(cap) * CORE_CAP_FRACTION * factor;
  const byTarget = CORE_TARGET_SOL * factor;
  const free = lamportsToSol(state.freeCashLamports()) - CASH_RESERVE_SOL;
  const size = Math.min(byCap, byTarget, free);
  if (size < CORE_MIN_ORDER_SOL) return null;
  return {
    side: 'buy',
    mint,
    quote_lamports: solToLamports(size),
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

function paceEntryOrder(state: BotState, mint: string): OrderInput | null {
  const cap = state.maxBuyLamports(mint);
  if (cap <= 0n) return null;
  const free = lamportsToSol(state.freeCashLamports()) - CASH_RESERVE_SOL;
  const size = Math.min(PACE_ORDER_SOL, lamportsToSol(cap), free);
  if (size < PACE_ORDER_SOL * 0.5) return null;
  return {
    side: 'buy',
    mint,
    quote_lamports: solToLamports(size),
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

/**
 * Top-up: while a core position's price sits at or below entry and
 * inflow is still alive, add toward the (streak-scaled) target. The
 * adds are the winner-riding mechanism — winners are carried at
 * full target size, not at whatever the first capped buy managed.
 */
function topUpOrder(state: BotState, mint: string): OrderInput | null {
  const holding = state.positions.get(mint);
  const mem = curves.get(mint);
  if (holding === undefined || mem === undefined) return null;
  if (holding.token_amount === 0n) return null;
  const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
  const price = spotPrice(state, mint);
  if (price <= 0 || entryPrice <= 0 || price > entryPrice) return null;
  if (windowFlow(mem, CORE_FLOW_WINDOW) <= 0) return null;
  const target = CORE_TARGET_SOL * streakFactor();
  const spent = lamportsToSol(holding.cost_lamports);
  const missing = target - spent;
  if (missing < CORE_MIN_ORDER_SOL) return null;
  const cap = lamportsToSol(state.maxBuyLamports(mint));
  const free = lamportsToSol(state.freeCashLamports()) - CASH_RESERVE_SOL;
  const size = Math.min(missing, cap * CORE_CAP_FRACTION, free);
  if (size < CORE_MIN_ORDER_SOL) return null;
  return {
    side: 'buy',
    mint,
    quote_lamports: solToLamports(size),
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

/** Exit ladder for one held position; null means hold. */
function exitOrder(state: BotState, mint: string): OrderInput | null {
  const holding = state.positions.get(mint);
  const pos = positions.get(mint);
  const mem = curves.get(mint);
  if (holding === undefined || pos === undefined || mem === undefined) return null;
  if (holding.token_amount === 0n || sellPending.has(mint)) return null;
  const entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
  const price = spotPrice(state, mint);
  if (price <= 0 || entryPrice <= 0) return null;
  const mult = price / entryPrice;
  if (mult > pos.peakMult) pos.peakMult = mult;
  const quiet = state.slot - mem.lastTradeSlot;
  const sellAll = (): OrderInput => ({
    side: 'sell',
    mint,
    token_amount: holding.token_amount,
    max_slippage_bps: SLIPPAGE_BPS,
  });
  if (pos.tier === 'pace') {
    if (mult >= PACE_TAKE_MULT) return sellAll();
    if (mult <= PACE_STOP_MULT) return sellAll();
    if (quiet > PACE_DEAD_SLOTS) return sellAll();
    return null;
  }
  if (!pos.halfTaken && mult >= TAKE_HALF_MULT) {
    pos.halfTaken = true;
    return {
      side: 'sell',
      mint,
      token_amount: holding.token_amount / 2n,
      max_slippage_bps: SLIPPAGE_BPS,
    };
  }
  if (pos.peakMult >= TRAIL_ARM_MULT && mult <= pos.peakMult * TRAIL_KEEP) return sellAll();
  if (mult <= STOP_MULT) return sellAll();
  if (quiet > CORE_DEAD_SLOTS) return sellAll();
  return null;
}

// ------------------------------------------------------------------
// Batch driver: exits first, then top-ups, then new entries ranked
// by score. Order budget and position caps are respected by
// construction; the harness caps are also checked directly.
// ------------------------------------------------------------------

function decideBatch(state: BotState, batch: Batch): OrderInput[] {
  for (const event of batch.events) ingestEvent(event);
  for (const fill of batch.fills) ingestFill(fill);

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const room = (): boolean => orders.length < maxOrders;

  // 1) Exits on everything we hold.
  for (const mint of state.positions.keys()) {
    if (!room()) break;
    const order = exitOrder(state, mint);
    if (order !== null) {
      orders.push(order);
      sellPending.add(mint);
    }
  }

  // 2) Top-ups on core positions still below target.
  for (const [mint, pos] of positions) {
    if (!room()) break;
    if (pos.tier !== 'core') continue;
    if (!state.positions.has(mint)) continue;
    const order = topUpOrder(state, mint);
    if (order !== null) {
      orders.push(order);
      pos.adds++;
    }
  }

  // 3) New entries. Core candidates outrank pace candidates; within
  // a tier, score decides and mint breaks ties deterministically.
  const slotsLeft = (): number =>
    state.hello.caps.max_open_positions - state.committedPositionCount() - countNewBuys(orders);

  const coreCandidates: Array<{ mint: string; score: number }> = [];
  const paceCandidates: Array<{ mint: string; score: number }> = [];
  for (const mint of state.curves.keys()) {
    const core = coreScore(state, mint);
    if (core !== null) {
      coreCandidates.push({ mint, score: core });
      continue;
    }
    const pace = paceScore(state, mint);
    if (pace !== null) paceCandidates.push({ mint, score: pace });
  }
  const byScore = (a: { mint: string; score: number }, b: { mint: string; score: number }): number =>
    b.score - a.score || (a.mint < b.mint ? -1 : 1);
  coreCandidates.sort(byScore);
  paceCandidates.sort(byScore);

  for (const cand of coreCandidates) {
    if (!room() || slotsLeft() <= 0) break;
    const order = coreEntryOrder(state, cand.mint);
    if (order === null) continue;
    orders.push(order);
    markEntered(cand.mint, 'core');
  }
  for (const cand of paceCandidates) {
    if (!room() || slotsLeft() <= 0) break;
    const order = paceEntryOrder(state, cand.mint);
    if (order === null) continue;
    orders.push(order);
    markEntered(cand.mint, 'pace');
  }

  return orders;
}

function countNewBuys(orders: OrderInput[]): number {
  let count = 0;
  for (const order of orders) if (order.side === 'buy') count++;
  return count;
}

function markEntered(mint: string, tier: 'core' | 'pace'): void {
  curveMemory(mint).entered = true;
  positions.set(mint, { tier, halfTaken: false, peakMult: 0, adds: 0 });
  const entry = ledger.get(mint);
  if (entry === undefined) {
    ledger.set(mint, {
      tier,
      tokens: 0n,
      costLamports: 0n,
      proceedsLamports: 0n,
      spentLamports: 0n,
    });
  } else {
    entry.tier = tier;
  }
}

// ------------------------------------------------------------------
// Entrypoint. onHello/onDone need no work: all state is built from
// batches, and the harness flattens what is left at the end.
// ------------------------------------------------------------------

await runBot({
  onBatch(state, batch) {
    return decideBatch(state, batch);
  },
});
