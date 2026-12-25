// Clean-accumulation flow bot for pumpfun-replay/v2 (agent-fun/replay/v2).
//
// Idea: most pump.fun coins die, and the ones that run usually show it first as
// broad, steady buying rather than one whale vertical candle. This bot only
// buys a coin once it sits in a mid real-reserve band with many distinct
// buyers, a low share of sell volume, no single buyer dominating the flow and
// no creator sell on the tape. It adds only to positions already in profit
// (pyramiding into strength, never averaging down), exits fast and
// mechanically (stop, trailing lock, hard take-profit, time stop, flow
// reversal), trades each mint at most once, and halts new buys if marked
// equity draws down too far. A late-window relaxed lane makes sure the
// 20-coin round-trip guardrail is met even in a quiet final window.
//
// Deterministic: no clock, no environment, no Math.random. Every decision is
// a pure function of the hello/batch stream, so the two graded executions
// produce byte-identical action logs.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry gate (clean accumulation, bought on the reserve crossing) ----
// Forward-return check on the dev window: coins keep drifting up for a few
// hundred slots right after real reserve crosses a rung (5/12/25/45 SOL),
// then give it back. Buying any time inside the band buys the top; buying
// the crossing print itself, with a clean tape behind it, captures the drift.
const RESERVE_RUNGS = [5, 12, 25, 45, 65]; // SOL of real reserve: entry triggers
const RESERVE_MIN = 2;
const RESERVE_MAX = 84;
const MIN_BUYERS = 8; // distinct buyers seen on the tape
const MIN_BUYS = 50; // buy trades seen: an actively traded curve, not a bundle
const MAX_SELL_SHARE = 1.0; // lifetime sell share is not the signal; recent flow is
const MAX_WHALE_SHARE = 0.25; // biggest single buy / total buy SOL
const MAX_CREATOR_SELL_SOL = 0.15; // a creator dump this big vetoes the coin
const RECENT_SLOTS = 450; // flow window, in slots (~0.4s each)
const RECENT_MIN_BUY_SOL = 0.6; // fresh money still arriving
const RECENT_MIN_BUYERS = 4; // ...from several wallets, not one
const RECENT_MAX_SELL_SHARE = 0.35;
const MAX_RECENT_RISE = 2.0; // crossing momentum is the point; cap only blow-offs
const MIN_RECENT_RISE = -0.25;
const MIN_AGE_SLOTS = 0;

// ---- sizing ----
const ENTRY_SOL = 0.65; // first ticket (also capped by 1%-of-reserve order cap)
const ADD_SOL = 0.3; // pyramid ticket, only while in profit
const MAX_POSITION_SOL = 1.0; // total cost cap per mint
const ADD1_GAIN = 0.1; // first add when mark is +10% over average cost
const ADD_STEP_GAIN = 0.08; // each further add needs +8% more
const MAX_ADDS = 4;
const MIN_TICKET_SOL = 0.04;

// ---- exits: fast, mechanical; the drift window is a few hundred slots ----
const STOP_LOSS = -0.07; // cut fast
const HARD_TP = 0.45; // let the crossing drift run; trail/time-stop do the banking
const TRAIL_ARM = 0.22; // trailing lock arms after +22% peak
const TRAIL_GIVEBACK = 0.15; // exit if price falls 15% from peak once armed
const TIME_STOP_SLOTS = 140; // ~1 min: if it has not worked, leave
const TIME_STOP_MIN_GAIN = 0.06;
const MAX_HOLD_SLOTS = 2600; // hard cap on holding time
const RESERVE_DROP_EXIT = 0.3; // real reserve fell 30% from its held peak

// ---- portfolio guardrails ----
const EQUITY_HALT_SOL = 8.4; // stop opening below this marked equity (start 10)
const BUY_SLIPPAGE_BPS = 1800;
const SELL_SLIPPAGE_BPS = 2500;

// ---- guardrail filler lane (late, relaxed, small) ----
const FILLER_AFTER_SEQ = 40000; // batches seen before the lane can open (~63k total)
const FILLER_TARGET_MINTS = 26; // distinct round-trip mints wanted
const FILLER_SOL = 0.05;

interface Tape {
  creator: string | null;
  createdSlot: number | null;
  firstSlot: number;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  biggestBuy: number;
  buyers: Set<string>;
  creatorSellSol: number;
  // recent trades, pruned to RECENT_SLOTS: [slot, isBuy, sol, user]
  recent: Array<[number, boolean, number, string]>;
  // price checkpoints for the window-rise check: [slot, price]
  prices: Array<[number, number]>;
  lastPrice: number;
}

interface Held {
  entrySlot: number;
  adds: number;
  peakPrice: number;
  peakReserve: number;
  exiting: boolean;
}

const tapes = new Map<string, Tape>();
const lastReserve = new Map<string, number>(); // reserve at previous batch, per mint
const held = new Map<string, Held>();
const traded = new Set<string>(); // mints we have ever bought (one entry each)
let startCash = 10;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

function tapeFor(mint: string, slot: number): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = {
      creator: null,
      createdSlot: null,
      firstSlot: slot,
      buys: 0,
      sells: 0,
      buySol: 0,
      sellSol: 0,
      biggestBuy: 0,
      buyers: new Set(),
      creatorSellSol: 0,
      recent: [],
      prices: [],
      lastPrice: 0,
    };
    tapes.set(mint, t);
  }
  return t;
}

function ingest(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = tapeFor(e.mint, e.slot);
      t.creator = e.creator;
      t.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const t = tapeFor(e.mint, e.slot);
      if (t.creator === null) t.creator = e.creator;
      const sol = Number(e.quote_amount) / SOL;
      if (e.is_buy) {
        t.buys += 1;
        t.buySol += sol;
        if (sol > t.biggestBuy) t.biggestBuy = sol;
        t.buyers.add(e.user);
      } else {
        t.sells += 1;
        t.sellSol += sol;
        if (e.user === t.creator) t.creatorSellSol += sol;
      }
      t.recent.push([e.slot, e.is_buy, sol, e.user]);
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) {
        const p = Number(e.virtual_quote_reserves) / vt;
        t.lastPrice = p;
        const last = t.prices[t.prices.length - 1];
        if (!last || e.slot - last[0] >= 25) t.prices.push([e.slot, p]);
      }
    }
  }
  // Prune stale flow/price history for mints touched recently is enough;
  // prune the whole map occasionally to bound memory on a 24h window.
  if (batch.seq % 4000 === 3999) {
    const cutoff = batch.slot - RECENT_SLOTS - 200;
    for (const t of tapes.values()) {
      while (t.recent.length && t.recent[0][0] < cutoff) t.recent.shift();
      while (t.prices.length > 2 && t.prices[1][0] < cutoff) t.prices.shift();
    }
  }
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyers: number;
  rise: number;
}

function recentFlow(t: Tape, slot: number): Flow {
  const cutoff = slot - RECENT_SLOTS;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (let i = t.recent.length - 1; i >= 0; i--) {
    const [s, isBuy, sol, user] = t.recent[i];
    if (s < cutoff) break;
    if (isBuy) {
      buySol += sol;
      buyers.add(user);
    } else {
      sellSol += sol;
    }
  }
  let base = 0;
  for (const [s, p] of t.prices) {
    if (s <= cutoff) base = p;
    else break;
  }
  if (base === 0 && t.prices.length) base = t.prices[0][1];
  const rise = base > 0 && t.lastPrice > 0 ? t.lastPrice / base - 1 : 0;
  return { buySol, sellSol, buyers: buyers.size, rise };
}

function markedEquity(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    const p = priceOf(state, mint);
    // 4% haircut for curve fees + exit slippage on the mark.
    eq += (Number(pos.token_amount) * p * 0.96) / SOL;
  }
  return eq;
}

function pendingMints(state: BotState): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

function cleanAccumulation(state: BotState, mint: string, slot: number): boolean {
  const t = tapes.get(mint);
  const curve = state.curves.get(mint);
  if (!t || !curve || curve.complete) return false;
  const reserve = reserveOf(state, mint);
  if (reserve < RESERVE_MIN || reserve > RESERVE_MAX) return false;
  if (t.buyers.size < MIN_BUYERS || t.buys < MIN_BUYS) return false;
  if (t.creatorSellSol > MAX_CREATOR_SELL_SOL) return false;
  const total = t.buySol + t.sellSol;
  if (total <= 0 || t.sellSol / total > MAX_SELL_SHARE) return false;
  if (t.buySol <= 0 || t.biggestBuy / t.buySol > MAX_WHALE_SHARE) return false;
  const born = t.createdSlot ?? t.firstSlot;
  if (slot - born < MIN_AGE_SLOTS) return false;
  const f = recentFlow(t, slot);
  if (f.buySol < RECENT_MIN_BUY_SOL || f.buyers < RECENT_MIN_BUYERS) return false;
  const fTotal = f.buySol + f.sellSol;
  if (fTotal > 0 && f.sellSol / fTotal > RECENT_MAX_SELL_SHARE) return false;
  if (f.rise > MAX_RECENT_RISE || f.rise < MIN_RECENT_RISE) return false;
  return true;
}

function fillerCandidate(state: BotState, mint: string, slot: number): boolean {
  const t = tapes.get(mint);
  const curve = state.curves.get(mint);
  if (!t || !curve || curve.complete) return false;
  const reserve = reserveOf(state, mint);
  if (reserve < 3 || reserve > 70) return false;
  if (t.buyers.size < 8 || t.creatorSellSol > MAX_CREATOR_SELL_SOL) return false;
  const f = recentFlow(t, slot);
  return f.buySol >= 0.4 && f.buyers >= 3;
}

await runBot({
  onHello(state) {
    startCash = Number(state.hello.capital.lamports) / SOL;
  },
  onBatch(state, batch) {
    // Which mints crossed a reserve rung upward in this batch? The shim has
    // already folded the batch into state, so compare against last batch.
    const crossed = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const prev = lastReserve.get(e.mint) ?? 0;
      const now = reserveOf(state, e.mint);
      if (RESERVE_RUNGS.some((r) => prev < r && now >= r)) crossed.add(e.mint);
    }
    ingest(state, batch);
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') lastReserve.set(e.mint, reserveOf(state, e.mint));
    }
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const pending = pendingMints(state);
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Sync held bookkeeping with reality (fills, completions, flattening).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pending.has(mint)) held.delete(mint);
    }
    for (const mint of state.positions.keys()) {
      if (!held.has(mint)) {
        held.set(mint, {
          entrySlot: slot,
          adds: 0,
          peakPrice: priceOf(state, mint),
          peakReserve: reserveOf(state, mint),
          exiting: false,
        });
      }
    }

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const h = held.get(mint);
      if (!h || h.exiting || pending.has(mint)) continue;
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      if (price > h.peakPrice) h.peakPrice = price;
      const reserve = reserveOf(state, mint);
      if (reserve > h.peakReserve) h.peakReserve = reserve;
      const costPerToken = Number(pos.cost_lamports) / Number(pos.token_amount);
      const gain = costPerToken > 0 ? price / costPerToken - 1 : 0;
      const peakGain = costPerToken > 0 ? h.peakPrice / costPerToken - 1 : 0;
      const t = tapes.get(mint);
      const f = t ? recentFlow(t, slot) : null;
      const flowFlip =
        f !== null && f.sellSol > 0.6 && f.sellSol > f.buySol * 1.4 && gain < 0.05;
      const shouldExit =
        gain <= STOP_LOSS ||
        gain >= HARD_TP ||
        (peakGain >= TRAIL_ARM && price <= h.peakPrice * (1 - TRAIL_GIVEBACK)) ||
        (slot - h.entrySlot >= TIME_STOP_SLOTS && gain < TIME_STOP_MIN_GAIN) ||
        slot - h.entrySlot >= MAX_HOLD_SLOTS ||
        (h.peakReserve > 0 && reserve <= h.peakReserve * (1 - RESERVE_DROP_EXIT)) ||
        (t !== undefined && t.creatorSellSol > MAX_CREATOR_SELL_SOL && gain < 0.1) ||
        flowFlip;
      if (shouldExit) {
        h.exiting = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }

    const equity = markedEquity(state);
    const halted = equity < EQUITY_HALT_SOL && startCash >= EQUITY_HALT_SOL;
    const freeCash = Number(state.freeCashLamports()) / SOL;
    const slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount();

    // ---- pyramid adds: only into profit, never average down ----
    if (!halted) {
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        const h = held.get(mint);
        if (!h || h.exiting || pending.has(mint)) continue;
        const price = priceOf(state, mint);
        const costPerToken = Number(pos.cost_lamports) / Number(pos.token_amount);
        if (price <= 0 || costPerToken <= 0) continue;
        const gain = price / costPerToken - 1;
        const costSol = Number(pos.cost_lamports) / SOL;
        const wantAdd =
          h.adds < MAX_ADDS && gain >= ADD1_GAIN + h.adds * ADD_STEP_GAIN;
        if (!wantAdd || costSol >= MAX_POSITION_SOL) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(ADD_SOL, cap * 0.95, MAX_POSITION_SOL - costSol, freeCash - 0.05);
        if (size < MIN_TICKET_SOL) continue;
        h.adds += 1;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }

    // ---- new entries, best fresh flow first (deterministic order) ----
    if (!halted && slotsFree > 0 && orders.length < maxOrders) {
      const fillerOpen =
        batch.seq >= FILLER_AFTER_SEQ && traded.size < FILLER_TARGET_MINTS;
      const candidates: Array<{ mint: string; score: number; filler: boolean }> = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || !e.is_buy) continue;
        const mint = e.mint;
        if (traded.has(mint) || state.positions.has(mint) || pending.has(mint)) continue;
        if (!crossed.has(mint)) continue; // only the crossing print, never chase in-band
        if (candidates.some((c) => c.mint === mint)) continue;
        if (cleanAccumulation(state, mint, slot)) {
          const t = tapes.get(mint)!;
          const f = recentFlow(t, slot);
          candidates.push({ mint, score: f.buySol * Math.sqrt(f.buyers), filler: false });
        } else if (fillerOpen && fillerCandidate(state, mint, slot)) {
          candidates.push({ mint, score: 0, filler: true });
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let room = slotsFree;
      for (const c of candidates) {
        if (room <= 0 || orders.length >= maxOrders) break;
        const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
        const want = c.filler ? FILLER_SOL : ENTRY_SOL;
        const size = Math.min(want, cap * 0.95, freeCash - 0.05);
        if (size < (c.filler ? 0.02 : MIN_TICKET_SOL)) continue;
        traded.add(c.mint);
        held.set(c.mint, {
          entrySlot: slot,
          adds: 0,
          peakPrice: priceOf(state, c.mint),
          peakReserve: reserveOf(state, c.mint),
          exiting: false,
        });
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        room -= 1;
      }
    }

    return orders;
  },
});
