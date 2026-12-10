// Pump.fun 6h paper sprint — early-momentum entries, mechanical
// exits, and core sizing that shrinks inside loss clusters.
//
// The shape of the strategy, in one paragraph per tier. CORE watches
// brand-new bonding curves for a specific early signature: a small
// number of trades landing inside a tight slot span, at least seven
// distinct buyers, cumulative net inflow inside a healthy band, the
// last five trades still netting more than a SOL, price not yet run
// away from birth, and at most a couple of sells. A core buy is
// priced as a fraction of the harness size cap (the whole cap when
// the signature scores strongly) and is then topped up toward a
// half-SOL target for as long as price stays at or below the entry
// print and the five-trade flow stays hot — those adds, not the
// first capped buy, are what carry dev-window winners. PACE is a
// guardrail tier: tiny fixed stakes on a looser version of the same
// signature, throttled by how far behind the round-trip pace the
// run currently is, so the twenty-coin guardrail is met without
// pace churn eating the book once it is safely ahead.
//
// Exits are a fixed ladder per tier, evaluated in a fixed order:
// hard stop on return, bank half at the take-profit return, a
// trailing stop that arms off the held peak, a creator-dump exit
// (core only), a maximum hold measured in trades, and a quiet-curve
// exit when a mint stops trading. Nothing about an exit depends on
// wall-clock time; slots and trade counts are the only clocks.
//
// The one portfolio-level rule is the streak governor. Bleed
// windows do not kill this bot with a single blowup; they nick it
// with clustered small core losses, and tightening per-position
// stops only trades median for tail. So consecutive losing CORE
// round trips shrink the next core entries: half size (cap fraction
// and top-up target both scaled) after two straight core losers,
// quarter size after four, full size again the moment a core round
// trip closes green. Entries are never skipped outright, so a late
// winner is still bought — just carried smaller while the window is
// proving hostile. Pace round trips are deliberately excluded from
// the streak signal: they are small, frequent and loss-prone by
// design, and an earlier variant that counted them kept core size
// halved almost permanently, collapsing dev PnL to about -0.09 SOL
// because dev winners kept arriving inside pace-driven streaks. An
// equity circuit breaker was measured as the alternative portfolio
// rule and also passed the gate, but paired stress copy by copy the
// streak rule matched or beat it everywhere, so the streak ships.
//
// Determinism: slot numbers, trade counts, fills and curve prices
// only — no clock reads, no environment, no randomness. Candidate
// ranking is score-descending with the mint string as tie-break.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------
// Shared constants. Amounts are lamports unless a name says SOL.
// ------------------------------------------------------------------

const LAMPORTS_PER_SOL = 1_000_000_000;
const MIN_COUNTABLE_LAMPORTS = 10_000_000; // 0.01 SOL: smallest buy that can count
const CORE_FEE_FLOOR_LAMPORTS = 30_000_000; // 0.03 SOL: below this fees eat the trade
const CASH_SAFETY_LAMPORTS = 300_000n; // unspendable residue kept beside every buy
const MAX_ORDERS_PER_REPLY = 15;
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 10_000;
const MINT_WATCH_EXPIRY_SLOTS = 3000; // stop screening a mint this long after birth
const CREATOR_DUMP_BLOCK_SOL = -0.05; // creator net selling past this blocks entry
const FLOW_RING_SIZE = 100; // trades of flow/buyer history retained per mint
const FLOW_WINDOW_TRADES = 5; // the "recent flow" window both screens read

// ------------------------------------------------------------------
// Exit ladders. Returns are price/entry - 1, so 2.0 means the curve
// trades at three times the average entry cost.
// ------------------------------------------------------------------

interface ExitLadder {
  stopReturn: number; // exit everything at or below this return
  halfAtReturn: number; // bank half the position at or above this
  trailArmReturn: number; // held-peak return that arms the trail
  trailGivebackShare: number; // exit when price <= peak * (1 - this)
  creatorExitSol: number | null; // creator sells while held that force exit
  maxHeldTrades: number; // trades held before a forced exit
  quietSlotsLimit: number; // slots without a trade before a forced exit
}

const CORE_LADDER: ExitLadder = {
  stopReturn: 0.12,
  halfAtReturn: 2.0,
  trailArmReturn: 0.25,
  trailGivebackShare: 0.13,
  creatorExitSol: 0.25,
  maxHeldTrades: 150,
  quietSlotsLimit: 120,
};

const PACE_LADDER: ExitLadder = {
  stopReturn: 0.07,
  halfAtReturn: 0.18,
  trailArmReturn: 0.09,
  trailGivebackShare: 0.06,
  creatorExitSol: null,
  maxHeldTrades: 24,
  quietSlotsLimit: 140,
};

// ------------------------------------------------------------------
// Entry gates. A gate either rejects a mint outright or yields the
// score the candidate ranking sorts by.
// ------------------------------------------------------------------

interface EntryGate {
  minTrades: number;
  maxTrades: number;
  maxPriceMultiple: number; // price/birth must stay below this
  minCumNetSol: number; // cumulative net inflow band, SOL
  maxCumNetSol: number;
  minFlow5Sol: number; // five-trade net flow must exceed this
  minBuyers: number; // distinct buyers required
  maxSpanSlots: number; // birth-to-now slot span ceiling
  maxSells: number; // sells seen so far ceiling
}

const CORE_GATE: EntryGate = {
  minTrades: 6,
  maxTrades: 10,
  maxPriceMultiple: 1.8,
  minCumNetSol: 2.0,
  maxCumNetSol: 6.5,
  minFlow5Sol: 1.0,
  minBuyers: 7,
  maxSpanSlots: 9,
  maxSells: 2,
};

const PACE_GATE: EntryGate = {
  minTrades: 4,
  maxTrades: 14,
  maxPriceMultiple: 2.1,
  minCumNetSol: 1.2,
  maxCumNetSol: 9,
  minFlow5Sol: 0.6,
  minBuyers: 4,
  maxSpanSlots: 25,
  maxSells: 3,
};

// Core sizing and the guarded top-up.
const CORE_CAP_FRACTION = 0.6;
const CORE_CAP_FRACTION_STRONG = 1.0;
const CORE_STRONG_SCORE = 9;
const CORE_TARGET_SOL = 0.5;
const TOPUP_MAX_TRADES = 14;
const TOPUP_MAX_PRICE_MULTIPLE = 1.0; // add only at or below entry print
const TOPUP_MIN_FLOW5_SOL = 1.0;

// Pace sizing and throttling.
const PACE_STAKE_SOL = 0.04;
const PACE_CAP_FRACTION = 0.5;
const PACE_MAX_OPEN_AHEAD = 1; // concurrent pace positions while on pace
const PACE_MAX_OPEN_BEHIND = 5; // ...and while behind the round-trip pace
const PACE_STOP_AFTER_ROUND_TRIPS = 24;

// Round-trip pace tracking: the run wants ~22 round-tripped coins
// spread over the first 50k slots, and is "behind" only after 8k.
const PACE_TARGET_ROUND_TRIPS = 22;
const PACE_HORIZON_SLOTS = 50_000;
const PACE_BEHIND_AFTER_SLOTS = 8_000;

// Streak governor thresholds (consecutive losing core round trips).
const STREAK_HALF_AT = 2;
const STREAK_QUARTER_AT = 4;

type Tier = 'core' | 'pace';

// ------------------------------------------------------------------
// StreakGovernor: the cluster-pricing rule as its own small object.
// It hears about closed core round trips and answers one question —
// what fraction of full core size may the next core entry use?
// ------------------------------------------------------------------

class StreakGovernor {
  private consecutiveCoreLosses = 0;

  /** A core round trip closed with this realized PnL (lamports). */
  recordCoreRoundTrip(pnlLamports: number): void {
    if (pnlLamports < 0) this.consecutiveCoreLosses++;
    else this.consecutiveCoreLosses = 0;
  }

  /** Size multiplier for new core entries right now. */
  scale(): number {
    if (this.consecutiveCoreLosses >= STREAK_QUARTER_AT) return 0.25;
    if (this.consecutiveCoreLosses >= STREAK_HALF_AT) return 0.5;
    return 1;
  }
}

// ------------------------------------------------------------------
// RealizedLedger: cost-basis bookkeeping over fills. Buys attach
// cost to tokens; a sell removes cost in proportion to the tokens
// sold and banks the difference into the open round trip's PnL.
// When a mint's accounted tokens reach zero the round trip closes:
// core closes are reported to the governor, pace closes are not.
// ------------------------------------------------------------------

interface LedgerBook {
  costLamports: number;
  tokenBalance: number;
  roundTripPnl: number;
  tier: Tier | null;
}

class RealizedLedger {
  private books = new Map<string, LedgerBook>();
  private governor: StreakGovernor;

  constructor(governor: StreakGovernor) {
    this.governor = governor;
  }

  private bookFor(mint: string): LedgerBook {
    let book = this.books.get(mint);
    if (!book) {
      book = { costLamports: 0, tokenBalance: 0, roundTripPnl: 0, tier: null };
      this.books.set(mint, book);
    }
    return book;
  }

  /** Fold one batch's fills into the books. */
  absorb(batch: Batch, tierOf: (mint: string) => Tier | null): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const book = this.bookFor(fill.mint);
      const quote = Number(BigInt(fill.quote_lamports));
      const tokens = Number(BigInt(fill.token_amount));
      if (fill.side === 'buy') {
        if (book.tokenBalance <= 0) book.tier = tierOf(fill.mint);
        book.costLamports += quote;
        book.tokenBalance += tokens;
      } else if (book.tokenBalance > 0) {
        const sold = Math.min(tokens, book.tokenBalance);
        const costRemoved = book.costLamports * (sold / book.tokenBalance);
        book.roundTripPnl += quote - costRemoved;
        book.costLamports -= costRemoved;
        book.tokenBalance -= sold;
        if (book.tokenBalance <= 0) {
          if (book.tier === 'core') this.governor.recordCoreRoundTrip(book.roundTripPnl);
          book.costLamports = 0;
          book.tokenBalance = 0;
          book.roundTripPnl = 0;
          book.tier = null;
        }
      }
    }
  }
}

// ------------------------------------------------------------------
// CurveWatch: everything remembered about one mint — its trade
// history for the screens, and its position state for the ladders.
// ------------------------------------------------------------------

class CurveWatch {
  creatorWallet: string | null = null;
  bornAtSlot: number | null = null;
  tradeCount = 0;
  sellCount = 0;
  flowRing: number[] = []; // signed quote lamports per trade, buys positive
  buyerRing: string[] = []; // buyer per trade, '' for sells
  lastPrice = 0;
  firstPrice = 0;
  peakWhileHeld = 0;
  netFlowLamports = 0;
  creatorNetLamports = 0;
  creatorSoldWhileHeld = 0;
  lastTradeAtSlot = 0;
  isHeld = false;
  tier: Tier | null = null;
  halfBanked = false;
  isFinished = false;
  entryTradeCount = 0;
  entrySpotPrice = 0;
  committedLamports = 0;
  targetLamports = 0;

  /** Net signed flow of the last `trades` trades, in SOL. */
  recentFlowSol(trades: number): number {
    let sum = 0;
    for (const v of this.flowRing.slice(-trades)) sum += v;
    return sum / LAMPORTS_PER_SOL;
  }

  /** Distinct buyers across the retained trade history. */
  distinctBuyers(): number {
    const seen = new Set<string>();
    for (const b of this.buyerRing) if (b) seen.add(b);
    return seen.size;
  }

  /** Current price as a multiple of the birth price. */
  priceMultiple(): number {
    return this.firstPrice > 0 ? this.lastPrice / this.firstPrice : 0;
  }

  /** Slots between birth and `slot` (0 when birth is unknown). */
  ageSlots(slot: number): number {
    return slot - (this.bornAtSlot ?? slot);
  }
}

/** Spot price from virtual reserves, SOL per token. */
function reservesPrice(virtualQuote: string, virtualToken: string): number {
  return Number(BigInt(virtualQuote)) / Number(BigInt(virtualToken));
}

// ------------------------------------------------------------------
// MomentumEngine: the batch decision procedure.
//   1. ledger absorbs fills (streak learns before sizing is decided)
//   2. events fold into watches; filled sells mark round trips
//   3. exit ladders run over held positions
//   4. entries: core candidates, then pace, then core top-ups
// ------------------------------------------------------------------

class MomentumEngine {
  private watches = new Map<string, CurveWatch>();
  private screened = new Set<string>(); // mints still eligible to screen
  private roundTripped = new Set<string>();
  private firstSlotSeen: number | null = null;
  private governor = new StreakGovernor();
  private ledger = new RealizedLedger(this.governor);

  private watchFor(mint: string): CurveWatch {
    let watch = this.watches.get(mint);
    if (!watch) {
      watch = new CurveWatch();
      this.watches.set(mint, watch);
    }
    return watch;
  }

  private absorbEvents(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'sell') {
        this.roundTripped.add(fill.mint);
      }
    }
    for (const event of batch.events) {
      const watch = this.watchFor(event.mint);
      if (event.event === 'CreateEvent') {
        watch.creatorWallet = event.creator;
        watch.bornAtSlot = event.slot;
        watch.lastPrice = reservesPrice(event.virtual_quote_reserves, event.virtual_token_reserves);
        watch.firstPrice = watch.lastPrice;
        watch.lastTradeAtSlot = event.slot;
        this.screened.add(event.mint);
      } else if (event.event === 'TradeEvent') {
        const quote = Number(BigInt(event.quote_amount));
        const signed = event.is_buy ? quote : -quote;
        watch.flowRing.push(signed);
        if (watch.flowRing.length > FLOW_RING_SIZE) {
          watch.flowRing.splice(0, watch.flowRing.length - FLOW_RING_SIZE);
        }
        watch.buyerRing.push(event.is_buy ? event.user : '');
        if (watch.buyerRing.length > FLOW_RING_SIZE) {
          watch.buyerRing.splice(0, watch.buyerRing.length - FLOW_RING_SIZE);
        }
        watch.tradeCount++;
        if (!event.is_buy) watch.sellCount++;
        watch.netFlowLamports += signed;
        watch.lastTradeAtSlot = event.slot;
        watch.lastPrice = reservesPrice(event.virtual_quote_reserves, event.virtual_token_reserves);
        if (watch.isHeld && watch.lastPrice > watch.peakWhileHeld) {
          watch.peakWhileHeld = watch.lastPrice;
        }
        if (event.user === watch.creatorWallet) {
          watch.creatorNetLamports += signed;
          if (watch.isHeld && !event.is_buy) watch.creatorSoldWhileHeld += quote;
        }
      } else if (event.event === 'CompleteEvent') {
        watch.isHeld = false;
        this.screened.delete(event.mint);
      }
    }
  }

  /** Gate check shared by both tiers; returns score inputs or null. */
  private gateInputs(
    watch: CurveWatch,
    slot: number,
    gate: EntryGate,
  ): { buyers: number; flow5: number; span: number } | null {
    if (watch.tradeCount < gate.minTrades || watch.tradeCount > gate.maxTrades) return null;
    if (watch.priceMultiple() >= gate.maxPriceMultiple) return null;
    const cumSol = watch.netFlowLamports / LAMPORTS_PER_SOL;
    if (cumSol < gate.minCumNetSol || cumSol > gate.maxCumNetSol) return null;
    const flow5 = watch.recentFlowSol(FLOW_WINDOW_TRADES);
    if (flow5 <= gate.minFlow5Sol) return null;
    const buyers = watch.distinctBuyers();
    if (buyers < gate.minBuyers) return null;
    const span = watch.ageSlots(slot);
    if (span > gate.maxSpanSlots) return null;
    if (watch.sellCount > gate.maxSells) return null;
    return { buyers, flow5, span };
  }

  /** Core score: breadth and flow, discounted by birth span. */
  private coreScore(watch: CurveWatch, slot: number): number {
    const inputs = this.gateInputs(watch, slot, CORE_GATE);
    if (inputs === null) return -1;
    return inputs.buyers + inputs.flow5 - inputs.span / 10;
  }

  /** Pace score: flow first, breadth as a mild bonus. */
  private paceScore(watch: CurveWatch, slot: number): number {
    const inputs = this.gateInputs(watch, slot, PACE_GATE);
    if (inputs === null) return -1;
    return inputs.flow5 + inputs.buyers / 5;
  }

  /**
   * The exit ladder, in evaluation order: stop, bank-half, trail,
   * creator dump, trade-count hold limit, quiet curve. Returns the
   * fraction to sell ('half' or 'all') or null to keep holding.
   */
  private ladderDecision(
    watch: CurveWatch,
    positionReturn: number,
    slot: number,
    ladder: ExitLadder,
  ): 'half' | 'all' | null {
    if (positionReturn <= -ladder.stopReturn) return 'all';
    if (!watch.halfBanked && positionReturn >= ladder.halfAtReturn) return 'half';
    const impliedEntry = watch.lastPrice / (1 + positionReturn);
    if (
      watch.peakWhileHeld > 0 &&
      watch.peakWhileHeld / impliedEntry - 1 >= ladder.trailArmReturn &&
      watch.lastPrice <= watch.peakWhileHeld * (1 - ladder.trailGivebackShare)
    ) {
      return 'all';
    }
    if (
      ladder.creatorExitSol !== null &&
      watch.creatorSoldWhileHeld >= ladder.creatorExitSol * LAMPORTS_PER_SOL
    ) {
      return 'all';
    }
    const heldTrades = watch.tradeCount - watch.entryTradeCount;
    if (heldTrades >= ladder.maxHeldTrades) return 'all';
    if (slot - watch.lastTradeAtSlot >= ladder.quietSlotsLimit) return 'all';
    return null;
  }

  private planExits(
    state: BotState,
    slot: number,
    pendingSells: Set<string>,
    orders: OrderInput[],
  ): void {
    for (const [mint, holding] of state.positions) {
      if (holding.token_amount <= 0n || pendingSells.has(mint)) continue;
      const watch = this.watches.get(mint);
      if (!watch || !watch.isHeld) continue;
      const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (avgCost <= 0) continue;
      const positionReturn = watch.lastPrice / avgCost - 1;
      const ladder = watch.tier === 'pace' ? PACE_LADDER : CORE_LADDER;
      const decision = this.ladderDecision(watch, positionReturn, slot, ladder);
      if (!decision) continue;
      const tokens = decision === 'half' ? holding.token_amount / 2n : holding.token_amount;
      if (tokens <= 0n) continue;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
      if (decision === 'half') {
        watch.halfBanked = true;
      } else {
        watch.isHeld = false;
        watch.isFinished = true;
        watch.tier = null;
      }
    }
  }

  /** Stamp a watch as freshly entered at the current print. */
  private openPosition(watch: CurveWatch, tier: Tier, spent: number, target: number): void {
    watch.isHeld = true;
    watch.tier = tier;
    watch.peakWhileHeld = watch.lastPrice;
    watch.entryTradeCount = watch.tradeCount;
    watch.entrySpotPrice = watch.lastPrice;
    watch.committedLamports = spent;
    watch.targetLamports = target;
    watch.creatorSoldWhileHeld = 0;
    watch.halfBanked = false;
  }

  private planEntries(
    state: BotState,
    slot: number,
    orders: OrderInput[],
    slotsFree: number,
    behindPace: boolean,
  ): void {
    const coreCands: Array<[number, string]> = [];
    const paceCands: Array<[number, string]> = [];

    for (const mint of this.screened) {
      const watch = this.watches.get(mint);
      if (!watch || watch.bornAtSlot === null || watch.isFinished) continue;
      if (state.curves.get(mint)?.complete) continue;
      if (state.positions.has(mint)) continue;
      if (slot - watch.bornAtSlot > MINT_WATCH_EXPIRY_SLOTS) {
        this.screened.delete(mint);
        continue;
      }
      if (watch.creatorNetLamports < CREATOR_DUMP_BLOCK_SOL * LAMPORTS_PER_SOL) continue;
      const core = this.coreScore(watch, slot);
      if (core >= 0) {
        coreCands.push([core, mint]);
        continue;
      }
      const pace = this.paceScore(watch, slot);
      if (pace >= 0) paceCands.push([pace, mint]);
    }

    const rankOrder = (x: [number, string], y: [number, string]): number =>
      y[0] - x[0] || (x[1] < y[1] ? -1 : 1);
    coreCands.sort(rankOrder);
    paceCands.sort(rankOrder);

    // Core buys: cap fraction (whole cap on a strong signature),
    // scaled by the streak governor; the top-up target carries the
    // same scale so adds stay proportional to the entry.
    for (const [score, mint] of coreCands) {
      if (slotsFree <= 0 || orders.length >= MAX_ORDERS_PER_REPLY) break;
      const watch = this.watches.get(mint)!;
      const cap = Number(state.maxBuyLamports(mint));
      const scale = this.governor.scale();
      const fraction =
        (score >= CORE_STRONG_SCORE ? CORE_CAP_FRACTION_STRONG : CORE_CAP_FRACTION) * scale;
      const amount = Math.floor(cap * fraction);
      if (amount < CORE_FEE_FLOOR_LAMPORTS) continue;
      if (state.freeCashLamports() < BigInt(amount) + CASH_SAFETY_LAMPORTS) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
      this.openPosition(watch, 'core', amount, CORE_TARGET_SOL * LAMPORTS_PER_SOL * scale);
      slotsFree--;
    }

    // Pace buys: fixed stake, concurrency throttled by pace state.
    const paceLimit = behindPace ? PACE_MAX_OPEN_BEHIND : PACE_MAX_OPEN_AHEAD;
    let paceOpen = 0;
    for (const mint of state.positions.keys()) {
      if (this.watches.get(mint)?.tier === 'pace') paceOpen++;
    }
    for (const [, mint] of paceCands) {
      if (slotsFree <= 0 || orders.length >= MAX_ORDERS_PER_REPLY) break;
      if (paceOpen >= paceLimit) break;
      if (!behindPace && this.roundTripped.size >= PACE_STOP_AFTER_ROUND_TRIPS) break;
      const watch = this.watches.get(mint)!;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.floor(Math.min(PACE_STAKE_SOL * LAMPORTS_PER_SOL, cap * PACE_CAP_FRACTION));
      if (amount < MIN_COUNTABLE_LAMPORTS) continue;
      if (state.freeCashLamports() < BigInt(amount) + CASH_SAFETY_LAMPORTS) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
      this.openPosition(watch, 'pace', amount, amount);
      slotsFree--;
      paceOpen++;
    }

    // Guarded top-up: core positions below target with live inflow
    // and price not above the entry print add toward the target.
    // This is the winner-riding add; half-banked positions no longer
    // add, and the target was fixed (streak-scaled) at entry time.
    for (const [mint, holding] of state.positions) {
      if (holding.token_amount <= 0n || orders.length >= MAX_ORDERS_PER_REPLY) continue;
      const watch = this.watches.get(mint);
      if (!watch || !watch.isHeld || watch.tier !== 'core' || watch.halfBanked) continue;
      if (watch.committedLamports >= watch.targetLamports) continue;
      if (watch.tradeCount > TOPUP_MAX_TRADES) continue;
      if (watch.lastPrice > watch.entrySpotPrice * TOPUP_MAX_PRICE_MULTIPLE) continue;
      if (watch.recentFlowSol(FLOW_WINDOW_TRADES) < TOPUP_MIN_FLOW5_SOL) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const amount = Math.floor(
        Math.min(watch.targetLamports - watch.committedLamports, cap * CORE_CAP_FRACTION),
      );
      if (amount < MIN_COUNTABLE_LAMPORTS) continue;
      if (state.freeCashLamports() < BigInt(amount) + CASH_SAFETY_LAMPORTS) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(amount), max_slippage_bps: BUY_SLIPPAGE_BPS });
      watch.committedLamports += amount;
    }
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.firstSlotSeen === null) this.firstSlotSeen = batch.slot;
    this.ledger.absorb(batch, (mint) => this.watches.get(mint)?.tier ?? null);
    this.absorbEvents(batch);
    const orders: OrderInput[] = [];

    const pendingSells = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') pendingSells.add(pending.order.mint);
    }

    this.planExits(state, batch.slot, pendingSells, orders);

    const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    const elapsed = batch.slot - this.firstSlotSeen;
    const paceNeed = PACE_TARGET_ROUND_TRIPS * Math.min(elapsed / PACE_HORIZON_SLOTS, 1);
    const behindPace = elapsed > PACE_BEHIND_AFTER_SLOTS && this.roundTripped.size < paceNeed;

    this.planEntries(state, batch.slot, orders, slotsFree, behindPace);
    return orders;
  }
}

const engine = new MomentumEngine();

await runBot({
  onBatch(state, batch) {
    return engine.onBatch(state, batch);
  },
});
