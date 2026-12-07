# BTC Ledger Adaptive Trend Bot

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/bailiu6789-commits/makefun-btc-ledger/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/bailiu6789-commits/makefun-btc-ledger/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Deterministic Node 22 quantitative trading bot for the make.fun bounty [`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4).

## Architecture
- **Entrypoint**: [`main.ts`](main.ts) — zero-dependency, erasable TypeScript running natively on Node 22 over the `agent-fun/btc-ledger/v1` stdin/stdout JSON line protocol.
- **Strategy**: [`STRATEGY.md`](STRATEGY.md) — exact `BigInt` internal ledger mirror, 36-bar Donchian breakout + multi-horizon EMA (3h/6h/12h) + Kaufman Efficiency Ratio trend filter, inverse-volatility sizing with profit-cushioned pyramiding, and breakeven-ratcheting volatility-scaled stops.

## Local Grading
```bash
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```
