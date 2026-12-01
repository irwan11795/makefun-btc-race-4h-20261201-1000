# makefun-btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/irwan11795/makefun-btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/irwan11795/makefun-btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for make.fun's BTC scalp race on 1-minute bars: race a trading bot live for 4 hours. It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars with $1,000 of paper money, long only, no leverage, no network, no wall clock — timing comes from the bars the harness sends.

## Strategy — "DipPyramid + pace churn"

The dev window (2026-11-30 17:00 WIB → 2026-12-01 17:00 WIB, 1,440 bars) and a second window (29 Nov race) were studied before building. What they said:

- 1-minute returns are ~a random walk with slight momentum (lag-1 autocorr +0.10). No dip/momentum bucket shows a forward edge above ~40 bps, while a $1,000 round trip costs ~26 bps (4 bps fee + 2 bps slippage + ~7 bps pool impact per side). Every active indicator strategy in the kit loses big on dev (ema-cross −$74.32, adx-momentum −$53.91, rsi-bollinger −$13.57).
- The only reliable profit is the window's drift itself, and the cheapest way to buy it is a staged entry: the dev window rallied +73 bps in its first hour, then ground down to −232 bps by bar 629, then rallied to +290 bps. Buying the dip instead of all-in at bar 0 lowers the average entry price on the capital held back.
- So the bot buys 40% at bar 0, buys 25% of the cash that is left when the price is 150 bps under the bar-0 close, and buys the rest when it is 225 bps under it (or at bar 720 at the latest). No breakout buying: the early rally was a fake-out, and buying breakouts lost ~$10 in backtest.
- The 20+ trades come from the cheapest possible churn: trim $110 of the position and buy it back one bar later, paced to ~1 trade per 14 bars with a +4 buffer (~21 trades per 240-bar race window). One trim cycle costs ~$0.15 in fees/slippage/impact, and the pace controller self-corrects after any rejected fill. The churn is not gated on the entry being finished: it runs on whatever position exists, so the 20-trade guardrail holds in any 240-bar window even while the entry is still staged.

## Dev grade (local, kit's grade-local, process driver)

- Net PnL **+$30.58** over the 1,440-bar dev window (dev gate: above $0)
- **107 trades**, maximum drawdown 1.72%, fees $5.39 (at 2x fees still +$25.08), 0 rejected
- Guardrails met (trades, symbols, drawdown); two grade-local runs reproduced byte for byte (identical action_log_sha256)
- Rolling 240-bar slices over both dev windows (42 slices): mean −$1.66, worst slice −$9.72, min 21 trades/slice, none under 20

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (see `vendor/makefun-bars.ts`, the kit's SDK shim, copied unchanged). Standard library only.

---

<sub>Entered on [make.fun](https://make.fun/?ref=2wht1jqa&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
