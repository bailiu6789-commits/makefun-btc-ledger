# BTC Ledger Adaptive Trend Bot

[![make.fun](https://img.shields.io/badge/make.fun-btc--ledger-blue)](https://make.fun/competitions/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![Node.js](https://img.shields.io/badge/node-22-green)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Deterministic Node 22 quantitative trading bot for the make.fun competition [`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`](https://make.fun/competitions/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4).

## Architecture
- **Entrypoint**: [`main.ts`](main.ts) — zero-dependency, erasable TypeScript running natively on Node 22 over the `agent-fun/btc-ledger/v1` stdin/stdout JSON line protocol.
- **Strategy**: [`STRATEGY.md`](STRATEGY.md) — exact `BigInt` internal ledger mirror, 36-bar Donchian breakout + multi-horizon EMA (3h/6h/12h) + Kaufman Efficiency Ratio trend filter, inverse-volatility sizing with profit-cushioned pyramiding, and breakeven-ratcheting volatility-scaled stops.

## Local Grading
```bash
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```
