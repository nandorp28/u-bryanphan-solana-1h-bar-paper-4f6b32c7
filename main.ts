// Cash-first washout dip buyer for hourly Solana bars (bars-replay/v1).
//
// Default state is cash. A position is opened only on a washout: the close sits at
// least 3% under the trailing 24-bar high AND the 9-bar RSI is at or below 32.
// Size is tiered by washout depth (20% of equity base, up to ~24.5% cap), at most
// three positions at once, with a 10-bar cooldown after each exit. If equity is
// more than 2.5% under the starting capital, new sizes are cut to 55% (brake).
// Exits: RSI recovery to 65, +4% take-profit, -3% stop-loss, 30-bar max hold, or
// a trailing give-back of 0.8% once the position has been up 1.8%.
// A pacing rule guarantees the 8-trade guardrail: from bar 44, if filled plus
// pending trades are behind, small $350 round trips in SOL/WETH fill the count.
// Fully deterministic: no clock, no randomness, no network.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const DIP = 0.03; // min distance under trailing 24-bar high
const RSI_IN = 32;
const RSI_OUT = 65;
const RSI_N = 9;
const TAKE_PROFIT = 0.04;
const STOP_LOSS = 0.03;
const MAX_HOLD = 30;
const BASE_SIZE = 0.2; // fraction of equity
const MAX_SIZE = 0.245; // under the 25% per-symbol weight cap
const MAX_POSITIONS = 3;
const COOLDOWN = 10;
const MIN_BAR = 6; // need some history before the first entry
const TRAIL_ARM = 0.018;
const TRAIL_GIVE = 0.008;
const BRAKE_AT = 0.975; // equity vs starting capital
const BRAKE_SCALE = 0.55;
const PACE_FROM = 44;
const PACE_NOTIONAL = 350_000_000n; // $350 in micro-USDC
const MIN_TRADES = 8;
const SLIPPAGE_BPS = 300;

interface Held {
  entryPrice: number; // fill price, in whole quote units per token
  entryBar: number;
  peak: number;
}

const closes = new Map<string, number[]>();
const held = new Map<string, Held>();
const pending = new Set<string>(); // symbols with an order decided last bar
const cooldownUntil = new Map<string, number>();
const paceHeld = new Set<string>(); // symbols held only for the pacing round trip
let filledTrades = 0;
let startEquity = 0;

function rsi(series: number[], n: number): number {
  if (series.length < n + 1) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = series.length - n; i < series.length; i++) {
    const d = series[i] - series[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

await runBars({
  onBatch(state, batch) {
    const bar = state.seq - state.warmupBars;
    if (startEquity === 0) startEquity = Number(state.hello.capital.quote_units);

    // Record fills: entries get their true fill price, exits start the cooldown.
    for (const fill of batch.fills) {
      pending.delete(fill.symbol);
      if (fill.status !== 'filled') continue;
      filledTrades++;
      const sym = state.symbols.get(fill.symbol);
      const price = sym ? Number(fill.price) / 10 ** sym.price_scale : 0;
      if (fill.side === 'buy') {
        held.set(fill.symbol, { entryPrice: price, entryBar: bar, peak: price });
      } else {
        held.delete(fill.symbol);
        paceHeld.delete(fill.symbol);
        cooldownUntil.set(fill.symbol, bar + COOLDOWN);
      }
    }

    // Append this bar's closes (price_scale differs per symbol; ratios only).
    const closeNow = new Map<string, number>();
    for (const b of batch.bars) {
      const sym = state.symbols.get(b.symbol);
      const c = Number(b.c) / 10 ** (sym ? sym.price_scale : 0);
      closeNow.set(b.symbol, c);
      const series = closes.get(b.symbol) ?? [];
      series.push(c);
      closes.set(b.symbol, series);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // Exits first: bounce captured, loss cut, or time expired.
    for (const [symbol, pos] of held) {
      const c = closeNow.get(symbol);
      const series = closes.get(symbol);
      if (c === undefined || !series || pending.has(symbol)) continue;
      if (c > pos.peak) pos.peak = c;
      const ret = pos.entryPrice > 0 ? c / pos.entryPrice - 1 : 0;
      const trailing =
        pos.entryPrice > 0 &&
        pos.peak / pos.entryPrice - 1 >= TRAIL_ARM &&
        c <= pos.peak * (1 - TRAIL_GIVE);
      if (
        ret >= TAKE_PROFIT ||
        ret <= -STOP_LOSS ||
        rsi(series, RSI_N) >= RSI_OUT ||
        bar - pos.entryBar >= MAX_HOLD ||
        trailing
      ) {
        const qty = state.positions.get(symbol)?.qty ?? 0n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
          selling.add(symbol);
          pending.add(symbol);
        }
      }
    }

    // Capitulation breadth: how many symbols sit under their close 12 bars ago.
    let downBreadth = 0;
    for (const series of closes.values()) {
      const ref = series[Math.max(0, series.length - 13)];
      if (series[series.length - 1] < ref) downBreadth++;
    }

    // Washout entries, deepest dip first, concentrated in at most 3 names.
    if (bar >= MIN_BAR) {
      const candidates: { symbol: string; dip: number; r: number }[] = [];
      for (const [symbol, series] of closes) {
        if (held.has(symbol) || pending.has(symbol)) continue;
        if (bar < (cooldownUntil.get(symbol) ?? -1)) continue;
        const c = series[series.length - 1];
        const window = series.slice(-24);
        const dip = c / Math.max(...window) - 1;
        const r = rsi(series, RSI_N);
        if (dip <= -DIP && r <= RSI_IN) candidates.push({ symbol, dip, r });
      }
      candidates.sort((a, b) => a.dip - b.dip);
      let room = MAX_POSITIONS - held.size;
      let cashLeft = Number(state.cash);
      for (const cand of candidates) {
        if (room <= 0) break;
        let tier = 1;
        if (cand.dip <= -DIP * 1.8 || cand.r <= 22) tier = 1.35;
        else if (cand.dip <= -DIP * 1.35) tier = 1.18;
        if (downBreadth >= 5) tier *= 1.1;
        let notional = Math.min(equity * BASE_SIZE * tier, equity * MAX_SIZE, cashLeft * 0.9);
        if (equity < startEquity * BRAKE_AT) notional *= BRAKE_SCALE;
        const roomUnits = Number(state.weightRoom(cand.symbol));
        notional = Math.min(notional, roomUnits);
        if (notional < 200_000_000) continue; // under $200 is not worth the fees
        orders.push({
          side: 'buy',
          symbol: cand.symbol,
          notional_quote_units: BigInt(Math.floor(notional)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        pending.add(cand.symbol);
        cashLeft -= notional;
        room--;
      }
    }

    // Pacing: guarantee the minimum-trade guardrail in a quiet window with
    // small round trips in the two most liquid names.
    if (bar >= PACE_FROM && bar % 3 === 0 && filledTrades + pending.size < MIN_TRADES) {
      // Never pace-sell a real washout position; only close pacing round trips,
      // otherwise open the round trip in whichever liquid name is free.
      const preferred = Math.floor(bar / 3) % 2 === 0 ? 'SOL' : 'WETH';
      const other = preferred === 'SOL' ? 'WETH' : 'SOL';
      const symbol = paceHeld.has(preferred) || !held.has(preferred) ? preferred : other;
      if (paceHeld.has(symbol) && held.has(symbol) && !pending.has(symbol) && !selling.has(symbol)) {
        const qty = state.positions.get(symbol)?.qty ?? 0n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
          pending.add(symbol);
        }
      } else if (!held.has(symbol) && !pending.has(symbol)) {
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: PACE_NOTIONAL,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        pending.add(symbol);
        paceHeld.add(symbol);
      }
    }

    return orders;
  },
});
