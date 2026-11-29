// Core-and-churn scalper for btc-race-4h-20261129-1500 (cbBTC/USDC, 1m bars).
//
// Why this shape: on the kit dev window (1,440 bars, +1.04% drift, 5.7 bps
// per-bar sigma, 30% flat bars) the only reliable profit is the drift itself.
// Buy-and-hold makes +$6.39; every frequent-trading baseline loses $41-91
// because a full-size round trip costs ~40 bps while only 0.7% of bars move
// 26 bps. Small-size dip-cycling loses too: the 5-bar dip bounce averages
// +7 bps, under the ~15 bps a $100 round trip costs. So this bot:
//
//   1. Buys the core with all cash on the first batch and rides the drift.
//   2. Churns $110 slices to bank the 20-trade race guardrail cheaply:
//      sells a slice after a +10 bps 5-bar rip (mean reversion fades rips),
//      or at most 12 bars after the previous sell; rebuys it after a
//      <=0 bps 5-bar return, or at most 6 bars after the sell, so exposure
//      is only briefly light. Stops after 25 orders (core + 12 cycles),
//      then holds to the flatten. A $110 slice's sell proceeds (~$109.9
//      after fees) still fund a >=$100 rebuy with ~$10 margin. The churn
//      captures ~$0 gross per cycle and costs ~$0.18, so the tax is paid
//      with fewer, smaller cycles: 25 orders at $110 beats 31 at $120
//      (+$4.10 vs +$3.71 dev) while keeping 5 spare orders over the
//      20-trade guardrail.
//   3. Hard stop: if the whole position falls 8% under its cost, sell all
//      and sit out (max drawdown stays far under the 25% cap).
//
// Everything is integer BigInt math on the wire scales (no floats, no clock,
// no randomness, no environment, no files): the same bars give the same
// orders on every run. Decisions use closed bars only; fills land at the
// next bar's open, one bar later, by the harness's own rules.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;
/** Slice notional per churn trade, quote units ($110). */
const SLICE = 110_000_000n;
/** Sell a slice when the 5-bar return reaches this, in bps. */
const SELL_RIP_BPS = 10n;
/** Or at the latest this many bars after the previous sell. */
const SELL_EVERY_BARS = 12;
/** Rebuy the slice when the 5-bar return is at or under this, in bps. */
const BUY_DIP_BPS = 0n;
/** Or at the latest this many bars after the sell. */
const BUY_TIMEOUT_BARS = 6;
/** Stop churning after this many orders decided (core buy + churn). */
const STOP_ORDERS = 25;
/** Hard stop: sell all when value <= cost * (1 - 8%). */
const HARD_STOP_BPS = 800n;
const MAX_SLIPPAGE_BPS = 100;

/** Trailing 5-bar return in bps, truncated toward zero; null without 6 closes. */
function ret5Bps(closes: bigint[]): bigint | null {
  if (closes.length < 6) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 6]!;
  return ((now - then) * BPS) / then;
}

/** Quantity of the symbol worth `notional` quote units at `price`, rounded up
 * so the slice never truncates below the $100 minimum notional. */
function qtyFor(notional: bigint, price: bigint): bigint {
  const num = notional * 10n ** 13n;
  const den = price * 10n ** 6n;
  return (num + den - 1n) / den;
}

const closes: bigint[] = [];
let coreBought = false;
let corePending = false;
let coreAttempt = 0;
let phase: 'core' | 'buyback' | 'done' = 'core';
let sellSeq = -1_000_000_000;
let orders = 0;

await runBars({
  onBatch(state: BarsState, batch) {
    // The core buy is confirmed through fills: a rejection (a >1% gap to the
    // next open) retries on the next bar instead of stranding the bot in cash.
    for (const f of batch.fills) {
      if (!f.client_id.startsWith('core')) continue;
      if (f.status === 'filled') {
        coreBought = true;
        corePending = false;
      } else if (f.status === 'rejected') {
        corePending = false;
      }
    }
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) closes.push(BigInt(bar.c));
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const close = state.close(SYMBOL);
    if (close === null) return [];

    // Hard stop on the whole position, before anything else.
    if (held !== undefined) {
      const val = state.value(SYMBOL, held.qty);
      if (val * BPS <= held.cost * (BPS - HARD_STOP_BPS)) {
        phase = 'done';
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
    }
    if (phase === 'done') return [];

    // 1. Establish the core with all cash on the first tradable batch.
    if (!coreBought && !corePending) {
      if (state.cash <= 0n) return [];
      corePending = true;
      coreAttempt += 1;
      orders += 1;
      return [{
        side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash,
        max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core${coreAttempt}`,
      } satisfies BuyInput];
    }
    if (!coreBought) return [];

    // 2. Churn $110 slices until the order budget is spent, then hold.
    if (orders >= STOP_ORDERS) {
      phase = 'done';
      return [];
    }
    const r5 = ret5Bps(closes);
    if (phase === 'core') {
      if (held === undefined) return [];
      const due = sellSeq > -100_000_000
        ? state.seq - sellSeq >= SELL_EVERY_BARS
        : state.seq >= SELL_EVERY_BARS;
      if (!((r5 !== null && r5 >= SELL_RIP_BPS) || due)) return [];
      const q = qtyFor(SLICE, close);
      if (q <= 0n || q >= held.qty) return [];
      if (state.value(SYMBOL, q) < BigInt(state.hello.fees.min_notional_quote_units)) return [];
      phase = 'buyback';
      sellSeq = state.seq;
      orders += 1;
      return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }
    // phase === 'buyback': restore the slice on a dip, or on timeout.
    if ((r5 !== null && r5 <= BUY_DIP_BPS) || state.seq - sellSeq >= BUY_TIMEOUT_BARS) {
      phase = 'core';
      orders += 1;
      const amt = SLICE < state.cash ? SLICE : state.cash;
      if (amt < BigInt(state.hello.fees.min_notional_quote_units)) {
        phase = 'done';
        return [];
      }
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
    }
    return [];
  },
});
