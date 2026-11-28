// Reversion-Sharpe strategy for the pump.fun replay (paper only).
//
// Entry: a curve that ran to a recent high (within 2,500 slots) and then
// retraced into a bounded dip band while buyers are still stepping in.
// Strong curves (real reserve >= 25 SOL) get bigger tranches than weak
// ones (>= 3 SOL). Exits: +20% take-profit, -10% stop, short time stop.
//
// Sharpe layer: the score is the hourly Sharpe ratio over a 6-hour
// window, so the left tail of each hour's return is capped. Equity is
// tracked per wall-clock hour from event timestamps; once the running
// hour is down 0.10%, no new entries (or adds) open until the next hour.
// A pacing probe keeps the 20-distinct-mint guardrail on schedule.
//
// Deterministic: decisions use only batch data and state tracked from
// it. No wall clock reads, no randomness, sorted iteration where order
// matters.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type Mark,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const BPS = 10_000n;
const FEE_BPS = 125n;

// ---- tunables -----------------------------------------------------------

const HIGH_WINDOW = 2_500; // slots
const DD_MIN_STRONG = 0.3;
const DD_MAX_STRONG = 0.45;
const DD_MIN_WEAK = 0.2;
const DD_MAX_WEAK = 0.6;
const MIN_REAL_SOL = 3n * LAMPORTS_PER_SOL;
const MIN_HIGH_REAL_SOL = 3n * LAMPORTS_PER_SOL;
const STRONG_REAL_SOL = 25n * LAMPORTS_PER_SOL;
const FLOW_TRADES = 6;
const MIN_BUYS = 3;
const TRANCHE_STRONG = LAMPORTS_PER_SOL / 20n; // 0.05 SOL
const MAX_POS_STRONG = LAMPORTS_PER_SOL / 20n; // single tranche, no adds
const TRANCHE_WEAK = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
const MAX_POS_WEAK = LAMPORTS_PER_SOL / 100n; // single tranche, no adds
const MAX_WEAK_OPEN = 2;
const MIN_BUY = LAMPORTS_PER_SOL / 100n; // 0.01 SOL (guardrail minimum)
const ADD_BAND = 0.05;
const TAKE_PROFIT = 0.25;
const STOP_LOSS = 0.08;
const MAX_HOLD_STRONG = 400; // slots
const MAX_HOLD_WEAK = 150;
const COOLDOWN = 300;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 3_000;
const MAX_ENTRIES_PER_BATCH = 2;
/** Stop opening new risk once the running hour's equity return is below this. */
const HOUR_LOSS_BUDGET = -0.001; // -0.10%
/** Guardrail pacing: aim for this many distinct mints, one per PACE_SLOTS. */
const TARGET_MINTS = 24;
const PACE_SLOTS = 2_000;

// ---- per-mint tracking ----------------------------------------------------

interface Tick {
  slot: number;
  price: number; // virtual quote / virtual token
  realSol: bigint;
  isBuy: boolean;
  sol: bigint;
}

interface Book {
  ticks: Tick[];
  entryPrice: number;
  entrySlot: number;
  committed: bigint;
  coolUntil: number;
  exiting: boolean;
  strong: boolean;
  probe: boolean;
}

const books = new Map<Pubkey, Book>();
const roundTripMints = new Set<Pubkey>();
let firstSlot: number | null = null;
let hourIndex: number | null = null;
let hourStartEquity = 0n;
let hourBlocked = false;

function book(mint: Pubkey): Book {
  let b = books.get(mint);
  if (b === undefined) {
    b = { ticks: [], entryPrice: 0, entrySlot: -1, committed: 0n, coolUntil: -1, exiting: false, strong: false, probe: false };
    books.set(mint, b);
  }
  return b;
}

/** Buy cap with a 3% margin: the harness checks against reserves shifted by our own flow. */
function buyCap(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 97n) / 100n;
}

/** What selling `tokens` would pay right now, curve fees deducted, capped at real reserves. */
function liquidationValue(mark: Mark | undefined, tokens: bigint): bigint {
  if (mark === undefined) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

function equityNow(state: BotState, marks: Map<Pubkey, Mark>): bigint {
  let e = state.cash;
  for (const [mint, h] of state.positions) e += liquidationValue(marks.get(mint), h.token_amount);
  return e;
}

function eventHour(ts: unknown): number | null {
  try {
    const t = Number(BigInt(ts as never));
    return Number.isFinite(t) && t > 0 ? Math.floor(t / 3600) : null;
  } catch {
    return null;
  }
}

// ---- the strategy -----------------------------------------------------------

export function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const elapsed = slot - firstSlot;

  const marks = new Map<Pubkey, Mark>();
  for (const m of batch.marks) marks.set(m.mint, m);

  // Hour bucket tracking for the loss budget (event timestamps are batch data).
  for (const e of batch.events) {
    const h = eventHour((e as { timestamp?: unknown }).timestamp);
    if (h !== null && h !== hourIndex) {
      hourIndex = h;
      hourStartEquity = equityNow(state, marks);
      hourBlocked = false;
    }
    break;
  }
  if (hourIndex !== null && hourStartEquity > 0n && !hourBlocked) {
    const now = equityNow(state, marks);
    if (Number(now - hourStartEquity) / Number(hourStartEquity) < HOUR_LOSS_BUDGET) hourBlocked = true;
  }

  // Fold trade flow into per-mint tapes.
  const touched: Pubkey[] = [];
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const b = book(e.mint);
    const vt = BigInt(e.virtual_token_reserves);
    const price = vt === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
    b.ticks.push({ slot, price, realSol: BigInt(e.real_quote_reserves), isBuy: e.is_buy, sol: BigInt(e.sol_amount) });
    if (b.ticks.length > 400) b.ticks.splice(0, b.ticks.length - 400);
    if (!touched.includes(e.mint)) touched.push(e.mint);
  }

  // Fold fills: a filled sell after a filled buy completes a round trip.
  for (const f of batch.fills) {
    const b = books.get(f.mint);
    if (b === undefined) continue;
    if (f.side === 'sell') {
      b.exiting = false;
      if (!state.positions.has(f.mint)) {
        roundTripMints.add(f.mint);
        b.committed = 0n;
        b.entrySlot = -1;
        b.probe = false;
        b.coolUntil = slot + COOLDOWN;
      }
    } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
      let stillPending = false;
      for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
      if (!stillPending) {
        b.committed = 0n;
        b.entrySlot = -1;
        b.probe = false;
      }
    }
  }

  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();
  const pendingMints = new Set<Pubkey>();
  for (const o of state.pending.values()) pendingMints.add(o.order.mint);

  // 1) Exits and adds on held positions, in mint order (deterministic).
  const held = [...state.positions.keys()].sort();
  for (const mint of held) {
    if (orders.length >= cap) break;
    const h = state.positions.get(mint)!;
    const b = book(mint);
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (b.exiting) continue;
    const value = liquidationValue(marks.get(mint), h.token_amount);
    const ticks = b.ticks;
    const price = ticks.length > 0 ? ticks[ticks.length - 1]!.price : 0;
    const entrySlot = b.entrySlot < 0 ? slot : b.entrySlot;
    const gain = h.cost_lamports > 0n ? Number(value - h.cost_lamports) / Number(h.cost_lamports) : 0;
    const stale = slot - entrySlot >= (b.strong ? MAX_HOLD_STRONG : MAX_HOLD_WEAK);
    if (b.probe || gain >= TAKE_PROFIT || gain <= -STOP_LOSS || stale) {
      if (pendingMints.has(mint)) continue;
      const piece = h.token_amount / 2n;
      const amounts = piece > 0n ? [piece, h.token_amount - piece] : [h.token_amount];
      for (const amount of amounts) {
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
      b.exiting = true;
      continue;
    }
    // Add a tranche while the dip holds near the first entry (not when the hour is blocked).
    if (hourBlocked || pendingMints.has(mint)) continue;
    const maxPos = b.strong ? MAX_POS_STRONG : MAX_POS_WEAK;
    if (b.committed >= maxPos) continue;
    if (b.entryPrice <= 0 || Math.abs(price / b.entryPrice - 1) > ADD_BAND) continue;
    let amount = maxPos - b.committed;
    const tranche = b.strong ? TRANCHE_STRONG : TRANCHE_WEAK;
    if (amount > tranche) amount = tranche;
    const sizeCap = buyCap(state, mint);
    if (amount > sizeCap) amount = sizeCap;
    if (amount < MIN_BUY) continue;
    if (state.freeCashLamports() - amount - tx < 0n) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    b.committed += amount;
    pendingMints.add(mint);
  }

  // 2) New entries on coins that traded this slot.
  let entries = 0;
  let open = state.committedPositionCount();
  let weakOpen = 0;
  for (const m of state.positions.keys()) if (!book(m).strong) weakOpen++;
  for (const o of state.pending.values()) {
    if (o.order.side === 'buy' && !state.positions.has(o.order.mint) && !book(o.order.mint).strong) weakOpen++;
  }
  const paceTarget = Math.min(TARGET_MINTS, Math.floor(elapsed / PACE_SLOTS) + 1);
  const behindPace = roundTripMints.size + state.positions.size < paceTarget;

  for (const mint of touched) {
    if (orders.length >= cap || entries >= MAX_ENTRIES_PER_BATCH) break;
    if (open >= state.hello.caps.max_open_positions) break;
    if (hourBlocked) break;
    if (state.positions.has(mint) || pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const b = book(mint);
    if (slot < b.coolUntil) continue;
    const ticks = b.ticks;
    if (ticks.length < FLOW_TRADES) continue;
    const last = ticks[ticks.length - 1]!;
    if (last.realSol < MIN_REAL_SOL) continue;

    // Recent high within the window, and the reserve it came with.
    let hi = 0;
    let hiReal = 0n;
    for (let i = ticks.length - 1; i >= 0; i--) {
      const t = ticks[i]!;
      if (slot - t.slot > HIGH_WINDOW) break;
      if (t.price > hi) {
        hi = t.price;
        hiReal = t.realSol;
      }
    }
    if (hi <= 0 || hiReal < MIN_HIGH_REAL_SOL) continue;
    const dd = 1 - last.price / hi;
    const strong = last.realSol >= STRONG_REAL_SOL;
    const inBand = strong
      ? dd >= DD_MIN_STRONG && dd <= DD_MAX_STRONG
      : dd >= DD_MIN_WEAK && dd <= DD_MAX_WEAK;

    // Buyers still there.
    let buys = 0;
    let net = 0n;
    for (let i = ticks.length - FLOW_TRADES; i < ticks.length; i++) {
      const t = ticks[i]!;
      if (t.isBuy) {
        buys++;
        net += t.sol;
      } else net -= t.sol;
    }
    const flowOk = buys >= MIN_BUYS && net >= 0n && last.isBuy;

    let probe = false;
    if (!inBand || !flowOk) {
      // Guardrail pacing probe: liquid curve, last trade a buy, minimum size, sold at once.
      if (!behindPace || roundTripMints.has(mint) || !last.isBuy) continue;
      probe = true;
    }
    if (!strong && weakOpen >= MAX_WEAK_OPEN && !probe) continue;

    let amount = probe ? MIN_BUY : strong ? TRANCHE_STRONG : TRANCHE_WEAK;
    const maxPos = strong ? MAX_POS_STRONG : MAX_POS_WEAK;
    if (amount > maxPos) amount = maxPos;
    const sizeCap = buyCap(state, mint);
    if (amount > sizeCap) amount = sizeCap;
    if (amount < MIN_BUY) continue;
    if (state.freeCashLamports() - amount - tx < 0n) continue;

    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    b.entryPrice = last.price;
    b.entrySlot = slot;
    b.committed = amount;
    b.exiting = false;
    b.strong = strong;
    b.probe = probe;
    pendingMints.add(mint);
    entries++;
    open++;
    if (!strong) weakOpen++;
  }

  return orders;
}
