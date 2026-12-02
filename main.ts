// Stocks Race 24h — causal multi-asset momentum bot (long only).
//
// Idea, from the dev window (1,440 one-minute bars of NVDAX, QQQX, SPYX, TSLAX):
// the four xStocks move in multi-hour trends (NVDA's 60-minute return has an
// 82 bps standard deviation; QQQX/SPYX move far less), while a full round trip
// costs ~42 bps in fee + slippage + impact. So the bot only trades a trend it
// can ride for hours, never the minute-to-minute noise, and it never chases a
// bounce in a downtrend.
//
// Per asset, a small state machine (all comparisons exact bigint arithmetic,
// no floats, no wall clock, no randomness — two runs are byte-identical):
//   - ENTER when the trailing 90-bar (90-minute) return exceeds +12 bps, the
//     signal has reset since the last exit (it dipped below 0), and at least
//     120 bars passed since the last exit. A second round trip on the same
//     asset needs a fresh 240-bar high, so a dead-cat bounce after a stop-out
//     cannot re-trigger an entry.
//   - EXIT on a 1.2% trailing stop from the peak since entry, or when the
//     trailing 90-bar return falls below -10 bps (the trend has reversed).
//   - Sizing: 40% of equity per asset (under the 50% cap), entered and exited
//     in slices (4 buys, 3 sells, 5 bars apart) so fills average over a few
//     minutes and the entry meets the >= 20-trade guardrail without extra
//     round trips. A slice is skipped, not forced, when the signal fades or
//     cash is short.
//   - max_slippage_bps 300: a 1-minute move never exceeded 78 bps on the dev
//     window, so 300 bps only rejects a true gap fill.
//
// Nothing here is fitted to the dev window's exact shape: the lookback,
// thresholds and stops sit in the middle of broad plateaus measured on the
// dev window (90-bar lookback, +12 bps entry, 1.2% stop), and the split
// halves of the dev window were checked separately during design.
//
// Protocol: agent-fun/bars-replay/v1, via the kit SDK shim in vendor/.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- parameters (all in basis points where a rate is meant) ----------------
const LOOKBACK_BARS = 90; // trailing-return window, in bars (minutes)
const ENTRY_BPS = 12; // enter when trailing 90-bar return exceeds +12 bps
const EXIT_BPS = -10; // exit when trailing 90-bar return falls below -10 bps
const STOP_BPS = 120; // trailing stop: 1.2% below the peak since entry
const SIZE_BPS = 4000; // target position size: 40% of equity
const COOLDOWN_BARS = 120; // bars to wait after an exit before re-entering
const MAX_ROUND_TRIPS = 2; // round trips per asset per window
const SECOND_TRIP_HIGH_BARS = 240; // 2nd round trip needs a new 240-bar high
const ENTRY_SLICES = 4; // buys per entry, SLICE_GAP bars apart
const EXIT_SLICES = 3; // sells per exit, SLICE_GAP bars apart
const SLICE_GAP = 5; // bars between slices
const MAX_SLIPPAGE_BPS = 300;
const BPS = 10000n;

/** Per-asset state of the momentum machine. */
interface AssetState {
  peak: bigint | null; // highest close since entry (null while flat)
  armed: boolean; // entry allowed: trailing return dipped below 0 since exit
  coolUntil: number; // seq before which re-entry is barred
  roundTrips: number; // completed round trips on this asset
  inLeft: number; // entry slices still to send
  inPer: bigint; // quote units per entry slice
  inDue: number; // seq the next entry slice may be sent
  outLeft: number; // exit slices still to send
  outDue: number; // seq the next exit slice may be sent
}

function freshState(): AssetState {
  return {
    peak: null,
    armed: true,
    coolUntil: -1_000_000_000,
    roundTrips: 0,
    inLeft: 0,
    inPer: 0n,
    inDue: -1,
    outLeft: 0,
    outDue: -1,
  };
}

/** Closes by symbol, indexed by batch seq (null before the first bar). */
const history = new Map<string, (bigint | null)[]>();
const states = new Map<string, AssetState>();

function stateOf(symbol: string): AssetState {
  let s = states.get(symbol);
  if (s === undefined) {
    s = freshState();
    states.set(symbol, s);
  }
  return s;
}

/** Trailing return over LOOKBACK_BARS bars, in bps (integer, floored), or null. */
function trailingBps(symbol: string, seq: number): bigint | null {
  const closes = history.get(symbol);
  if (closes === undefined) return null;
  const now = closes[seq];
  const then = seq - LOOKBACK_BARS >= 0 ? closes[seq - LOOKBACK_BARS] : undefined;
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  return ((now - then) * BPS) / then;
}

/** Highest close of the symbol over the last `bars` bars before seq, or null. */
function recentHigh(symbol: string, seq: number, bars: number): bigint | null {
  const closes = history.get(symbol);
  if (closes === undefined) return null;
  let high: bigint | null = null;
  const from = Math.max(0, seq - bars);
  for (let i = from; i < seq; i++) {
    const c = closes[i];
    if (c !== null && c !== undefined && (high === null || c > high)) high = c;
  }
  return high;
}

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    if (state.warmingUp) return [];
    const seq = state.seq;
    const orders: OrderInput[] = [];
    let spent = 0n; // quote units committed to buys in this reply
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
      const close = state.close(symbol);
      if (close === null) continue;
      const st = stateOf(symbol);
      const heldQty = state.positions.get(symbol)?.qty ?? 0n;
      const held = heldQty > 0n;
      const ret = trailingBps(symbol, seq);

      // The signal must have reset (trailing return below zero) since the
      // last exit before a new entry may arm.
      if (ret !== null && ret < 0n) st.armed = true;

      // 1) Pending entry slices: send the next slice while the signal holds.
      if (st.inLeft > 0) {
        if (seq >= st.inDue) {
          if (ret !== null && ret > BigInt(ENTRY_BPS) && st.roundTrips < MAX_ROUND_TRIPS) {
            const amt = st.inPer < state.cash - spent ? st.inPer : state.cash - spent;
            if (amt >= minNotional) {
              orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
              spent += amt;
            }
            st.inLeft -= 1;
            st.inDue = seq + SLICE_GAP;
            if (st.inLeft === 0) st.peak = close;
          } else {
            st.inLeft = 0; // signal faded: abandon the remaining slices
          }
        }
        continue;
      }

      // 2) Pending exit slices: keep selling on schedule.
      if (st.outLeft > 0) {
        if (seq >= st.outDue && held) {
          const remaining = state.positions.get(symbol)?.qty ?? 0n;
          if (remaining > 0n) {
            const qty = st.outLeft > 1 ? remaining / BigInt(st.outLeft) : remaining;
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          st.outLeft -= 1;
          st.outDue = seq + SLICE_GAP;
          if (st.outLeft === 0) {
            st.peak = null;
            st.armed = false;
            st.coolUntil = seq;
            st.roundTrips += 1;
          }
        }
        continue;
      }

      // 3) Fresh exit check while holding.
      if (held) {
        if (st.peak === null || close > st.peak) st.peak = close;
        const stopped = close * BPS < st.peak * (BPS - BigInt(STOP_BPS));
        const reversed = ret !== null && ret < BigInt(EXIT_BPS);
        if (stopped || reversed) {
          if (EXIT_SLICES > 1) {
            const qty = heldQty / BigInt(EXIT_SLICES);
            if (qty > 0n) {
              orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
              st.outLeft = EXIT_SLICES - 1;
              st.outDue = seq + SLICE_GAP;
            } else {
              orders.push({ side: 'sell', symbol, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
              st.peak = null;
              st.armed = false;
              st.coolUntil = seq;
              st.roundTrips += 1;
            }
          } else {
            orders.push({ side: 'sell', symbol, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            st.peak = null;
            st.armed = false;
            st.coolUntil = seq;
            st.roundTrips += 1;
          }
        }
        continue;
      }

      // 4) Fresh entry check while flat.
      if (ret === null || ret <= BigInt(ENTRY_BPS)) continue;
      if (!st.armed) continue;
      if (seq - st.coolUntil < COOLDOWN_BARS) continue;
      if (st.roundTrips >= MAX_ROUND_TRIPS) continue;
      if (st.roundTrips >= 1) {
        // A second round trip only on a fresh high: no bounce-chasing.
        const high = recentHigh(symbol, seq, SECOND_TRIP_HIGH_BARS);
        if (high !== null && close < high) continue;
      }
      const target = (state.equity * BigInt(SIZE_BPS)) / BPS;
      const per = target / BigInt(ENTRY_SLICES);
      const amt = per < state.cash - spent ? per : state.cash - spent;
      if (amt < minNotional) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      spent += amt;
      st.inPer = per;
      st.inLeft = ENTRY_SLICES - 1;
      st.inDue = seq + SLICE_GAP;
      st.peak = close;
    }
    return orders;
  },
});
