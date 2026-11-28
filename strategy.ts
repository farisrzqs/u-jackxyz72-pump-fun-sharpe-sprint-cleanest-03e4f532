// Dip-bounce strategy for the pump.fun replay (paper only).
//
// What the dev data showed (offline simulation with realistic fills:
// 2-slot latency, curve impact, 125 bps/side fees, tx fees): chasing
// momentum and sniping the first reserve crossing both lose money after
// fees. The least-bad family is buying deep retracements: a coin that
// pumped at least +100% from its first price, then fell at least 55% from
// its peak, still holds at least 2 SOL of real reserve, and shows fresh
// buy pressure with the price already turning up. Exits are quick:
// +20% take-profit, -15% stop-loss, or a time stop.
//
// The guardrail needs round trips on at least 20 distinct coins, and the
// strict dip rule alone does not trade often enough in a 6-hour window.
// So the bot paces itself: if completed plus open round trips fall behind
// one per 2,200 slots, a second, looser dip tier (35% retracement, 1 SOL
// reserve, smaller stake) fills the quota. Filler trades are kept small
// so their cost stays bounded.
//
// Everything is deterministic: decisions use only batch data and state
// tracked from it. No wall clock, no randomness.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---- tunables -----------------------------------------------------------

/** Stakes per tier; the per-mint size cap usually binds first. */
const STAKE_TIER1 = LAMPORTS_PER_SOL / 20n; // 0.05 SOL
const STAKE_TIER2 = LAMPORTS_PER_SOL / 50n; // 0.02 SOL
/** Guardrail minimum buy for a round trip to count. */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
/** Recent-trade window used for buy-pressure checks. */
const FLOW_WINDOW = 8;
/** Tier 1 (quality dip): peak gain, dip depth, reserve floor, flow. */
const T1_MIN_TRADES = 20;
const T1_MIN_PEAK_GAIN_BPS = 10_000; // +100%
const T1_MIN_DIP_BPS = 5_500; // -55% from peak
const T1_MIN_RESERVE = LAMPORTS_PER_SOL * 2n; // 2 SOL
const T1_MIN_BUYS = 5;
/** Tier 2 (pacing filler): looser dip, smaller stake. */
const T2_MIN_TRADES = 12;
const T2_MIN_PEAK_GAIN_BPS = 6_000; // +60%
const T2_MIN_DIP_BPS = 3_500; // -35% from peak
const T2_MIN_RESERVE = LAMPORTS_PER_SOL; // 1 SOL
const T2_MIN_BUYS = 4;
/** Pacing: aim for one round trip per this many slots. */
const PACE_SLOTS_PER_TRIP = 2_200;
/** Exits as multiples of cost (bps of cost). */
const TAKE_PROFIT_BPS = 12_000; // +20%
const STOP_LOSS_BPS = 8_500; // -15%
/** Time stop: this many trades on the coin since entry, or this many slots. */
const MAX_HOLD_TRADES = 45;
const MAX_HOLD_SLOTS = 7_000;
/** Haircut applied to the spot mark for fees and sell impact (bps kept). */
const MARK_KEEP_BPS = 9_600n;
const BUY_SLIPPAGE_BPS = 2_500;
const SELL_SLIPPAGE_BPS = 4_000;

// ---- per-mint tracking ----------------------------------------------------

interface MintTrack {
  firstPriceE18: bigint;
  peakPriceE18: bigint;
  /** Last few prices (scaled 1e18), oldest first, for the bounce check. */
  recentPrices: bigint[];
  /** Last FLOW_WINDOW trade sides, oldest first. */
  recentSides: boolean[]; // true = buy
  /** Slot of our filled buy, for the time stop. */
  boughtSlot: number | null;
  /** Trades seen on this mint since our buy filled. */
  tradesSinceBuy: number;
  /** We already traded this mint and are done with it. */
  spent: boolean;
}

const tracks = new Map<string, MintTrack>();
const roundTripMints = new Set<string>();
let firstBatchSlot: number | null = null;

function priceE18(virtualQuote: bigint, virtualToken: bigint): bigint {
  if (virtualToken <= 0n) return 0n;
  return (virtualQuote * 1_000_000_000_000_000_000n) / virtualToken;
}

function trackFor(state: BotState, mint: string): MintTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    const curve = state.curves.get(mint);
    const p =
      curve === undefined
        ? 0n
        : priceE18(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    t = {
      firstPriceE18: p,
      peakPriceE18: p,
      recentPrices: [],
      recentSides: [],
      boughtSlot: null,
      tradesSinceBuy: 0,
      spent: false,
    };
    tracks.set(mint, t);
  }
  return t;
}

/** Spot value of a holding in lamports, after the fee/impact haircut. */
function markValueLamports(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves <= 0n) return 0n;
  const spot = (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  return (spot * MARK_KEEP_BPS) / 10_000n;
}

function buysInWindow(t: MintTrack): number {
  let buys = 0;
  for (const isBuy of t.recentSides) if (isBuy) buys += 1;
  return buys;
}

// ---- the strategy -----------------------------------------------------------

export function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstBatchSlot === null) firstBatchSlot = batch.slot;
  const elapsed = batch.slot - firstBatchSlot;

  // Fold fills into tracking: a filled sell after a filled buy is a round trip.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const t = trackFor(state, f.mint);
    if (f.side === 'buy') {
      t.boughtSlot = f.slot;
      t.tradesSinceBuy = 0;
    } else {
      roundTripMints.add(f.mint);
      t.spent = true;
      t.boughtSlot = null;
    }
  }

  // Fold trade flow and prices into tracking.
  for (const e of batch.events) {
    const t = trackFor(state, e.mint);
    if (e.event === 'TradeEvent') {
      const p = priceE18(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (t.firstPriceE18 === 0n) t.firstPriceE18 = p;
      if (p > t.peakPriceE18) t.peakPriceE18 = p;
      t.recentPrices.push(p);
      if (t.recentPrices.length > 6) t.recentPrices.shift();
      t.recentSides.push(e.is_buy);
      if (t.recentSides.length > FLOW_WINDOW) t.recentSides.shift();
      if (t.boughtSlot !== null) t.tradesSinceBuy += 1;
    } else if (e.event === 'CompleteEvent') {
      t.spent = true;
    }
  }

  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;
  const txFee = state.txFeeLamports();

  // 1) Exits first: free the position slots before looking for entries.
  for (const [mint, holding] of state.positions) {
    if (orders.length >= orderCap) break;
    const t = trackFor(state, mint);
    if (t.boughtSlot === null) t.boughtSlot = batch.slot;
    const value = markValueLamports(state, mint, holding.token_amount);
    const cost = holding.cost_lamports;
    const takeProfit = cost > 0n && value * 10_000n >= cost * BigInt(TAKE_PROFIT_BPS);
    const stopLoss = cost > 0n && value * 10_000n <= cost * BigInt(STOP_LOSS_BPS);
    const timeStop =
      t.tradesSinceBuy >= MAX_HOLD_TRADES || batch.slot - t.boughtSlot >= MAX_HOLD_SLOTS;
    if (takeProfit || stopLoss || timeStop) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  // 2) Entries. Tier 2 opens only when the round-trip pace is behind.
  const paceNeeded = Math.floor(elapsed / PACE_SLOTS_PER_TRIP);
  const paceHave = roundTripMints.size + state.positions.size;
  const behindPace = paceHave < paceNeeded;

  let free = state.freeCashLamports();
  let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();

  for (const e of batch.events) {
    if (orders.length >= orderCap || slotsLeft <= 0) break;
    if (e.event !== 'TradeEvent') continue;
    const mint = e.mint;
    if (state.positions.has(mint)) continue;
    const t = trackFor(state, mint);
    if (t.spent || t.boughtSlot !== null) continue;
    let pendingBuy = false;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
    }
    if (pendingBuy) continue;

    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (t.firstPriceE18 <= 0n || t.peakPriceE18 <= 0n) continue;

    const nowPrice = priceE18(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const peakGainBps = Number(((t.peakPriceE18 - t.firstPriceE18) * 10_000n) / t.firstPriceE18);
    const dipBps = Number(((t.peakPriceE18 - nowPrice) * 10_000n) / t.peakPriceE18);
    const buys = buysInWindow(t);
    const bouncing =
      t.recentPrices.length >= 6 && nowPrice > t.recentPrices[0];

    const tier1 =
      curve.trades >= T1_MIN_TRADES &&
      peakGainBps >= T1_MIN_PEAK_GAIN_BPS &&
      dipBps >= T1_MIN_DIP_BPS &&
      curve.real_quote_reserves >= T1_MIN_RESERVE &&
      buys >= T1_MIN_BUYS &&
      bouncing;
    const tier2 =
      behindPace &&
      curve.trades >= T2_MIN_TRADES &&
      peakGainBps >= T2_MIN_PEAK_GAIN_BPS &&
      dipBps >= T2_MIN_DIP_BPS &&
      curve.real_quote_reserves >= T2_MIN_RESERVE &&
      buys >= T2_MIN_BUYS;
    if (!tier1 && !tier2) continue;

    const cap = state.maxBuyLamports(mint);
    if (cap < MIN_BUY_LAMPORTS) continue;
    const stake = tier1 ? STAKE_TIER1 : STAKE_TIER2;
    const amount = cap < stake ? cap : stake;
    if (free < amount + txFee) continue;

    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= amount + txFee;
    slotsLeft -= 1;
    t.boughtSlot = batch.slot; // provisional; the fill confirms it
    t.tradesSinceBuy = 0;
  }

  return orders;
}
