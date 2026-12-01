// BTC 4h scalp race bot — "DipPyramid + pace churn" (v2.1).
//
// What the data said (dev window 2026-11-30 17:00 WIB -> 2026-12-01 17:00 WIB,
// 1440 one-minute cbBTC bars; second dev window 29 Nov race for cross-check):
//   - 1-minute returns are ~a random walk with slight momentum (lag-1 autocorr
//     +0.10); no dip/momentum bucket shows a forward edge above ~40 bps, while
//     a $1,000 round trip costs ~26 bps (4 fee + 2 slip + ~7 impact per side).
//     Every active indicator strategy in the kit loses big on dev
//     (ema-cross -$74.32, adx-momentum -$53.91, rsi-bollinger -$13.57).
//   - The only reliable profit is the window's drift itself, and the cheapest
//     way to buy it is a staged entry: the dev window rallied +73 bps in its
//     first hour, then ground down to -232 bps by bar 629, then rallied to
//     +290 bps. Buying the dip instead of all-in at bar 0 lowers the average
//     entry price by ~1 bp per bp of dip on the capital held back.
//   - So: buy 40% at bar 0, buy 25% of the cash that is left when the price
//     is 150 bps under the bar-0 close, buy the rest when it is 225 bps under
//     it (or at bar 720 at the latest). No breakout buying: the early rally
//     was a fake-out, and buying breakouts lost ~$10 in backtest.
//   - The 20+ trades come from the cheapest possible churn: trim $110 of the
//     position and buy it back one bar later, paced to ~1 trade per 14 bars
//     with a +4 buffer (~21 trades per 240-bar race window, 107 on the
//     1440-bar dev window). One trim cycle costs ~$0.15 in fees/slip/impact,
//     and the pace controller self-corrects after any rejected fill. The
//     churn is NOT gated on the entry being finished: it runs on whatever
//     position exists, so the 20-trade guardrail holds in any 240-bar window
//     even when the entry is still staged.
//   - Backtest (exact harness fill math, validated against kit grade-local
//     on the v1 bot to the cent): dev +$30.58, 107 trades; second window
//     -$1.72; rolling 240-bar slices over both dev windows (42 slices):
//     mean -$1.66, worst slice -$9.72, min 21 trades/slice, none under 20.
//     Kit grade-local is the ground truth — see README.
//
// Causal, deterministic, no wall clock, no network, no randomness: every
// decision is a pure function of the bars and fills seen so far. All
// arithmetic is integer (BigInt); 1 bar = 1 minute, timing from bar order.
// Orders carry unique client_ids (entry-N / trim-N / rebuy-N) so fills are
// matched exactly; a rebuy is only marked done when its fill is observed,
// and an entry tranche advances its stage only when its fill is observed,
// so a rejection retries instead of stranding cash.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Fraction of cash bought at bar 0: 40% (v2.1: down from 45% — holding more
    cash for the dip lowers the average entry; the dev window dips to -232 bps
    then rallies to +290 bps, so the extra dip-bought capital earns more). */
const ENTRY_F1_NUM = 40n;
const ENTRY_F1_DEN = 100n;
/** Dip thresholds vs the bar-0 close, in bps: tranche 2 at -150, tranche 3 at -225. */
const DIP1_BPS = 150n;
const DIP2_BPS = 225n;
/** Tranche 2 buys this fraction of the cash that is left: 25% (the rest waits for the deeper dip). */
const T2_NUM = 25n;
const T2_DEN = 100n;
/** Bar by which all remaining cash is deployed, whatever the price. */
const DEPLOY_BAR = 720;
/** Trades per 240-bar race window target: 1 per PACE_BARS bars, plus buffer. */
const PACE_BARS = 14;
const PACE_BUFFER = 4;
/** Trim/rebuy slice, micro-USDC ($110). Min notional is $100. */
const TRIM_QUOTE = 110_000_000n;
/** Bars to wait after a fill before trimming again. */
const MIN_GAP = 6;
/** Bars to wait after a trim fill before buying it back (0 = same batch). */
const REBUY_BARS = 0;
/** Fills are rejected past this move from the last close; matches the backtest. */
const MAX_SLIPPAGE_BPS = 100;

/** 0-based index of the tradeable bar being answered (-1 before the first). */
let barIdx = -1;
/** The bar-0 close, the dip reference (set on the first bar that has a close). */
let refClose: bigint | null = null;
/** Entry stage: 0 = nothing bought, 1 = tranche 1 filled, 2 = tranche 2 filled, 3 = fully invested. */
let stage = 0;
/** client_id of the entry buy currently in flight (null = none). */
let pendingEntryId: string | null = null;
/** Stage the pending entry buy advances to when its fill is observed. */
let pendingEntryStage = 0;
/** Filled orders observed so far. */
let fills = 0;
/** barIdx of the most recent fill. */
let lastFillBar = -100;
/** Trim notional awaiting rebuy (0 = none). Set only when a trim FILL is seen. */
let owed = 0n;
/** barIdx of the trim fill that created `owed`. */
let trimBar = -100;
/** client_id of the rebuy order currently in flight (null = none). */
let pendingRebuyId: string | null = null;
/** Monotonic counters so every client_id is unique within the run. */
let entrySeq = 0;
let trimSeq = 0;
let rebuySeq = 0;

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fills of the previous reply's orders arrive with this batch, before
    // this batch's bar is answered. A stage advances only when its fill is
    // observed; a rejection clears the pending id so the order retries.
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        fills += 1;
        lastFillBar = barIdx + 1; // the fill lands on this batch's bar
        if (f.client_id === pendingEntryId) {
          stage = pendingEntryStage;
          pendingEntryId = null;
        } else if (f.client_id === pendingRebuyId) {
          owed = 0n;
          pendingRebuyId = null;
        } else if (f.client_id.startsWith('trim-')) {
          owed = TRIM_QUOTE;
          trimBar = barIdx + 1;
        }
      } else {
        if (f.client_id === pendingEntryId) pendingEntryId = null;
        else if (f.client_id === pendingRebuyId) pendingRebuyId = null;
      }
    }

    if (state.warmingUp) return [];
    barIdx += 1;

    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;
    const close = state.close(SYMBOL);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    if (refClose === null && close !== null) refClose = close;

    // Entry, staged. Only one entry order in flight at a time.
    if (pendingEntryId === null && stage < 3) {
      if (stage === 0) {
        // Tranche 1: 40% of cash at bar 0.
        if (qty === 0n && state.cash >= minNotional) {
          const room = state.weightRoom(SYMBOL);
          let amount = (state.cash * ENTRY_F1_NUM) / ENTRY_F1_DEN;
          if (amount < minNotional) amount = state.cash;
          if (amount > room) amount = room;
          if (amount >= minNotional) {
            entrySeq += 1;
            pendingEntryId = `entry-${entrySeq}`;
            pendingEntryStage = 1;
            return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: pendingEntryId }];
          }
        }
      } else {
        // Tranches 2 and 3: buy on a dip vs the bar-0 close, or when the
        // deploy deadline arrives.
        const dipBps = stage === 1 ? DIP1_BPS : DIP2_BPS;
        const dipped = refClose !== null && close !== null && close * 10000n <= refClose * (10000n - dipBps);
        const deadline = barIdx >= DEPLOY_BAR;
        if ((dipped || deadline) && state.cash >= minNotional) {
          const room = state.weightRoom(SYMBOL);
          let amount: bigint;
          let targetStage: number;
          if (stage === 1) {
            amount = (state.cash * T2_NUM) / T2_DEN;
            if (amount < minNotional) {
              amount = state.cash;
              targetStage = 3;
            } else {
              targetStage = 2;
            }
          } else {
            amount = state.cash;
            targetStage = 3;
          }
          if (amount > room) amount = room;
          if (amount >= minNotional) {
            entrySeq += 1;
            pendingEntryId = `entry-${entrySeq}`;
            pendingEntryStage = targetStage;
            return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: pendingEntryId }];
          }
          // Cash is below min notional and cannot be deployed; treat the
          // entry as done so the bot does not stall on it.
          stage = 3;
        }
      }
    }

    // Rebuy a filled trim. Only clears `owed` when the fill is actually
    // observed, so a rejection retries instead of stranding cash.
    if (qty > 0n && owed > 0n && barIdx - trimBar >= REBUY_BARS) {
      const amount = owed < state.cash ? owed : state.cash;
      if (amount >= minNotional) {
        rebuySeq += 1;
        pendingRebuyId = `rebuy-${rebuySeq}`;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: pendingRebuyId }];
      }
      owed = 0n;
      return [];
    }

    // Pace churn: trim $110 of the position while the fill count trails the
    // pace target. The pace controller, not a fixed timer, guarantees the
    // 20-trade guardrail in any 240-bar window at the lowest churn cost.
    // It runs on whatever position exists, even while the entry is staged.
    if (qty > 0n && close !== null && barIdx - lastFillBar >= MIN_GAP) {
      const target = Math.floor((barIdx + 1) / PACE_BARS) + PACE_BUFFER;
      if (fills < target) {
        const worth = state.value(SYMBOL, qty);
        if (worth >= TRIM_QUOTE + minNotional) {
          // qty whose value at the latest close is TRIM_QUOTE (ceil):
          // value = qty * price / 10^(qty_scale + price_scale - quote_scale).
          const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL)!;
          const scale = 10n ** BigInt(sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale);
          let sellQty = (TRIM_QUOTE * scale + close - 1n) / close;
          if (sellQty > qty) sellQty = qty;
          // Integer edge guard: never send a trim worth under TRIM_QUOTE.
          if (state.value(SYMBOL, sellQty) < TRIM_QUOTE && sellQty < qty) sellQty += 1n;
          if (sellQty > 0n && state.value(SYMBOL, sellQty) >= minNotional) {
            trimSeq += 1;
            return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `trim-${trimSeq}` }];
          }
        }
      }
    }

    return [];
  },
});
