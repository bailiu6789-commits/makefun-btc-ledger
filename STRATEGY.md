# Strategy: Adaptive Multi-Horizon Breakout & Efficiency-Ratio Trend Following

## Objective & Market Physics
This bot trades ETH, SOL, and RAY quoted in BTC on 15-minute candles over a 72-hour (288-step) window, optimizing the exact competition objective:

$$\text{Score} = \left\lfloor F \times (1 - D) \right\rfloor$$

where $F$ is final BTC after closing open positions and $D$ is the worst equity-curve drawdown from peak. Because every trade incurs a **0.3% fee** (0.6% round-trip) while typical 15-minute BTC-quoted return standard deviations are ~0.30%–0.46% with negative lag-1 autocorrelation, high-frequency candle-flipping is structurally unprofitable. Profitable trading requires operating on multi-hour trend timescales where directional signal clearly exceeds fee friction, while keeping BTC (cash) as the zero-drawdown numeraire during downtrends and chop.

## 1. Exact Internal Ledger Mirror
The bot maintains a deterministic `BigInt` mirror of the competition ledger (`10^12` pBTC scale, `9970/10000` fee multiplier, exact floor division):
- Tracks live BTC balance, per-asset quantities, latest closes, and pending orders across step boundaries.
- Settles pending orders at the next step's exact `open` when `t === order.t + 15m`, and expires orders cleanly if a candle is missing.
- Reserves pending buy spend with a 1% cross-asset open-drift safety margin when other assets have unsettled fills, guaranteeing **zero rejected orders**.
- Tracks live portfolio equity and peak equity at every step to enforce real-time drawdown controls.

## 2. Multi-Horizon Trend & Efficiency-Ratio Entry Filter
New positions are only opened after a 24-bar (6-hour) warm-up when an asset exhibits a clean, fee-clearing directional breakout:
- **Multi-horizon EMA alignment**: `close > EMA(12) > EMA(24) > EMA(48)` (3h > 6h > 12h) with a strictly rising slow EMA (`EMA(48) > prevEMA(48)`).
- **36-bar (9-hour) Donchian breakout**: `close >= 0.996 * rollingHigh(36)`, filtering out bear-market dead-cat bounces.
- **Kaufman Efficiency Ratio (ER)**: `max(ER(24), ER(32)) >= 0.34` (broad altcoin breadth, 2+ assets above slow EMA) or `>= 0.38` (narrow/solo-leader breadth), directly separating persistent trends from choppy whipsaws.
- **Fee-hurdle momentum**: 4-hour return `> 1.2%`, 8-hour return `> 1.6%` (`> 2.0%` if solo leader), and EMA spread `> max(0.6%, 1.8 * vol)`.
- **Anti-chase spike guard**: Rejects entries on parabolic 15-minute spikes (`barRet >= max(1.5%, 3.5 * vol)`) to avoid immediate mean-reversion traps.

## 3. Asymmetric Drawdown-Budgeted Risk Management
Because drawdown penalizes the score permanently, exits are asymmetric:
- **Tight initial hard stop**: `clamp(3.6 * vol, 1.2%, 1.9%)` below entry price, capping failed-breakout portfolio drawdown to ~0.5% per trade.
- **Breakeven ratchet**: Once unrealized profit reaches `+2.0%`, the stop floor ratchets to `+0.2%`, preventing winning trades from turning into losses.
- **Volatility-scaled trailing stop**: Once peak gain reaches `+2.6%` (and held at least 6 bars), trails `highWater` by `clamp(5.2 * vol, 2.0%, 3.4%)` so multi-hour trends can breathe through normal pullbacks while locking in profits on reversals.
- **Crash shock exit**: Exits immediately on a single-bar drop exceeding `max(1.5%, 4.0 * vol)` below `EMA(24)`.
- **Structural trend break & portfolio drawdown brake**: Exits if `EMA(12) < EMA(24)`, `close < EMA(48)`, and 4h return `< -1.0%` after 10+ bars, or if live portfolio drawdown hits `2.4%` on a losing position. New entries pause when live drawdown exceeds `1.6%`, and stopped-out assets enter a 16-bar (4-hour) cooldown.

## 4. Inverse-Volatility Sizing, Pyramiding & Eligibility Guarantee
- **Initial sizing**: `24%–38%` of total holdings `E`, scaled inversely with online EWMA volatility (`vol`) and boosted modestly by Efficiency Ratio.
- **Profit-cushioned pyramiding**: Once an open winner reaches `+2.2%` unrealized profit with live portfolio drawdown `< 1.0%` and intact trend/ER, the bot adds a single second tranche (`22%`, or `28%` for a solo leader).
- **Minimum-bar guarantee**: If a sustained bear market produces zero entries by step 282, the bot executes a single minimal `20%` probe before the final step so it always satisfies the `>= 1` filled trade requirement while preserving ~99.8%+ of starting BTC.
