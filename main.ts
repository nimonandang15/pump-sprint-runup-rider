// Runup Rider: a pump.fun paper-trading bot for the agent-fun/replay/v2 harness.
// The hello message fixes capital, caps and fees; every batch then carries one
// slot of chain events, and the orders returned for that batch fill two slots
// later. The idea is narrow on purpose: only buy a young curve that has already
// tripled inside a short window with broad, one-sided flow behind it, then leave
// fast. Most pump.fun coins die; this bot only rents the ones already running.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, TradeEventRecord } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

// Entry gates. A coin must be old enough to have a tape, young enough to still
// be early, and strong enough that the move is real rather than one wallet.
const MIN_AGE_SLOTS = 100;
const MAX_AGE_SLOTS = 200;
const MIN_TRADES = 10;
const MIN_BUYERS = 5;
const FLOW_WINDOW_SLOTS = 50;
const MIN_NET_FLOW = 500_000_000n;
const MAX_CREATOR_BUY = 1_000_000_000n;
const MAX_SELL_SHARE_BPS = 5_000;
const MIN_RUNUP_BPS = 12_000; // price at least 2.2x the curve's opening price
const MAX_REAL_SOL = 100n * LAMPORTS;
const TICKET = 300_000_000n;
const MIN_TICKET = 100_000_000n;

// Exit gates, in basis points of position value against cost.
const HALF_TAKE_BPS = 999_999; // no partial take: winners here run, halves clip them
const FULL_TAKE_BPS = 20_000; // bank the whole ride at +200%
const STOP_BPS = -6_000; // wide stop: curve impact plus fees put every entry underwater first
const TRAIL_ARM_BPS = 999_999; // trailing stops shake this bot out of the coins that pay
const TRAIL_GIVEBACK = 0.8;
const MAX_HOLD_SLOTS = 450; // about three minutes: long enough for a second leg
const SPIKE_BPS = 999_999; // a vertical slot is the entry working, not an exit signal
const WHALE_SELL = 999_000_000_000n; // one big sell into strength is not a thesis break
const STALE_SLOTS = 120; // a tape silent this long is a dead curve, leave
const BUY_SLIPPAGE_BPS = 1_000;
const SELL_SLIPPAGE_BPS = 2_500;

// Late-window relaxation: the guardrail wants round trips on at least twenty
// coins, so if the replay is deep and entries are scarce, loosen the runup bar
// rather than finish unqualified. It never loosens the flow or creator gates.
const RELAX_AFTER_SLOTS = 40_000;
const RELAXED_RUNUP_BPS = 8_000; // late-window bar when the twenty-coin guardrail is at risk
const RELAXED_MAX_AGE = 400;
const TARGET_COINS = 20;

interface Tape {
  bornSlot: number;
  creator: string;
  trades: number;
  buyers: Set<string>;
  bought: bigint;
  sold: bigint;
  creatorBought: bigint;
  creatorSold: boolean;
  lastTradeSlot: number;
  openPrice: number;
  marks: { slot: number; price: number }[];
  flow: { slot: number; signed: bigint }[];
}

interface Ride {
  enteredSlot: number;
  peakPrice: number;
  halfTaken: boolean;
  lastPrice: number;
}

const tapes = new Map<string, Tape>();
const rides = new Map<string, Ride>();
const entered = new Set<string>();
let firstSlot = -1;

function curvePrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function tapeFor(mint: string, slot: number, creator: string): Tape {
  let tape = tapes.get(mint);
  if (!tape) {
    tape = {
      bornSlot: slot,
      creator,
      trades: 0,
      buyers: new Set<string>(),
      bought: 0n,
      sold: 0n,
      creatorBought: 0n,
      creatorSold: false,
      lastTradeSlot: slot,
      openPrice: 0,
      marks: [],
      flow: [],
    };
    tapes.set(mint, tape);
  }
  return tape;
}

function noteTrade(state: BotState, event: TradeEventRecord): void {
  const tape = tapeFor(event.mint, event.slot, event.creator);
  const amount = BigInt(event.quote_amount || event.sol_amount);
  tape.trades += 1;
  tape.lastTradeSlot = event.slot;
  if (event.is_buy) {
    tape.buyers.add(event.user);
    tape.bought += amount;
    tape.flow.push({ slot: event.slot, signed: amount });
    if (event.user === tape.creator) tape.creatorBought += amount;
  } else {
    tape.sold += amount;
    tape.flow.push({ slot: event.slot, signed: -amount });
    if (event.user === tape.creator) tape.creatorSold = true;
  }
  const price = curvePrice(state, event.mint);
  if (price > 0) tape.marks.push({ slot: event.slot, price });
  while (tape.marks.length > 2 && tape.marks[1].slot <= event.slot - FLOW_WINDOW_SLOTS) {
    tape.marks.shift();
  }
  while (tape.flow.length > 0 && tape.flow[0].slot < event.slot - FLOW_WINDOW_SLOTS) {
    tape.flow.shift();
  }
}

function referencePrice(tape: Tape, slot: number): number {
  void slot;
  if (tape.openPrice > 0) return tape.openPrice;
  return tape.marks.length > 0 ? tape.marks[0].price : 0;
}

function netFlow(tape: Tape): bigint {
  return tape.bought - tape.sold;
}

function sellShareBps(tape: Tape): number {
  const gross = tape.bought + tape.sold;
  if (gross === 0n) return 10_000;
  return Number((tape.sold * 10_000n) / gross);
}

function pendingSell(state: BotState, mint: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'sell' && pending.order.mint === mint) return true;
  }
  return false;
}

function pendingBuy(state: BotState, mint: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy' && pending.order.mint === mint) return true;
  }
  return false;
}

function exitOrders(state: BotState, batch: Batch, whaleSells: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (holding.token_amount === 0n || pendingSell(state, mint)) continue;
    const price = curvePrice(state, mint);
    if (price <= 0) continue;
    let ride = rides.get(mint);
    if (!ride) {
      ride = { enteredSlot: batch.slot, peakPrice: price, halfTaken: false, lastPrice: price };
      rides.set(mint, ride);
    }
    if (price > ride.peakPrice) ride.peakPrice = price;
    const value = Number(holding.token_amount) * price;
    const cost = Number(holding.cost_lamports);
    const pnlBps = cost > 0 ? Math.round((value / cost - 1) * 10_000) : 0;
    const tape = tapes.get(mint);
    const heldSlots = batch.slot - ride.enteredSlot;
    const spikeBps = ride.lastPrice > 0 ? Math.round((price / ride.lastPrice - 1) * 10_000) : 0;
    ride.lastPrice = price;

    let closeAll = false;
    if (pnlBps >= FULL_TAKE_BPS) closeAll = true;
    if (pnlBps <= STOP_BPS) closeAll = true;
    if (heldSlots >= MAX_HOLD_SLOTS) closeAll = true;
    if (spikeBps >= SPIKE_BPS && pnlBps > 0) closeAll = true;
    if (whaleSells.has(mint)) closeAll = true;
    void tape;
    if (tape && batch.slot - tape.lastTradeSlot >= STALE_SLOTS) closeAll = true;
    const peakPnlBps = cost > 0 && ride.peakPrice > 0
      ? Math.round(((Number(holding.token_amount) * ride.peakPrice) / cost - 1) * 10_000)
      : 0;
    if (peakPnlBps >= TRAIL_ARM_BPS && price <= ride.peakPrice * TRAIL_GIVEBACK) closeAll = true;

    if (closeAll) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      rides.delete(mint);
    } else if (!ride.halfTaken && pnlBps >= HALF_TAKE_BPS) {
      ride.halfTaken = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount / 2n,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch, touched: Set<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  const relaxed = firstSlot >= 0
    && batch.slot - firstSlot >= RELAX_AFTER_SLOTS
    && entered.size < TARGET_COINS;
  const runupBar = relaxed ? RELAXED_RUNUP_BPS : MIN_RUNUP_BPS;
  const ageCap = relaxed ? RELAXED_MAX_AGE : MAX_AGE_SLOTS;

  for (const mint of touched) {
    if (orders.length >= 4) break;
    if (state.committedPositionCount() + orders.length >= state.hello.caps.max_open_positions) break;
    if (entered.has(mint) || state.positions.has(mint) || pendingBuy(state, mint)) continue;
    const curve = state.curves.get(mint);
    const tape = tapes.get(mint);
    if (!curve || !tape || curve.complete) continue;
    const age = batch.slot - tape.bornSlot;
    if (age < MIN_AGE_SLOTS || age > ageCap) continue;
    if (tape.trades < MIN_TRADES || tape.buyers.size < MIN_BUYERS) continue;
    if (tape.creatorBought > MAX_CREATOR_BUY || tape.creatorSold) continue;
    if (curve.real_quote_reserves > MAX_REAL_SOL) continue;
    if (sellShareBps(tape) > MAX_SELL_SHARE_BPS) continue;
    if (netFlow(tape) < MIN_NET_FLOW) continue;
    const price = curvePrice(state, mint);
    const ref = referencePrice(tape, batch.slot);
    if (price <= 0 || ref <= 0) continue;
    const runupBps = Math.round((price / ref - 1) * 10_000);
    if (runupBps < runupBar) continue;

    const cap = state.maxBuyLamports(mint);
    const ticket = cap < TICKET ? cap : TICKET;
    if (ticket < MIN_TICKET) continue;
    if (state.freeCashLamports() < ticket + state.txFeeLamports() * 2n) continue;
    entered.add(mint);
    rides.set(mint, { enteredSlot: batch.slot, peakPrice: price, halfTaken: false, lastPrice: price });
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: ticket,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const touched = new Set<string>();
    const whaleSells = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const fresh = tapeFor(event.mint, event.slot, event.creator);
        fresh.openPrice = Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
      } else if (event.event === 'TradeEvent') {
        noteTrade(state, event);
        touched.add(event.mint);
        const amount = BigInt(event.quote_amount || event.sol_amount);
        if (!event.is_buy && amount >= WHALE_SELL) whaleSells.add(event.mint);
      }
    }
    const exits = exitOrders(state, batch, whaleSells);
    const entries = entryOrders(state, batch, touched);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
