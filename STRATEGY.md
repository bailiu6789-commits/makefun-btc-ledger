# Strategy: Adaptive Cross-Sectional Leader, Multi-Horizon Breakout & Drawdown-Throttled Trend Following

## Objective & Market Physics
This bot trades ETH, SOL, and RAY quoted in BTC on 15-minute candles over a 72-hour (288-step) window, optimizing the exact competition objective:

$$\text{Score} = \left\lfloor F \times (1 - D) \right\rfloor$$

where $F$ is final BTC after closing open positions and $D$ is the worst equity-curve drawdown from peak. Because every trade incurs a **0.3% fee** (0.6% round-trip) while typical 15-minute BTC-quoted return standard deviations are ~0.30%–0.46% with negative lag-1 autocorrelation, high-frequency candle-flipping bleeds capital. Sustainable live-forward performance requires operating on multi-hour trend timescales that clear `> 3×` the round-trip fee hurdle, concentrating capital in cross-sectional leaders, and sheltering in BTC (cash) during downtrends and chop.

## 1. Exact Internal Ledger Mirror
The bot maintains a deterministic `BigInt` mirror of the competition ledger (`10^12` pBTC scale, `9970/10000` fee multiplier, exact floor division):
- Tracks live BTC balance, per-asset quantities, latest closes, and pending orders across step boundaries.
- Settles pending orders at the next step's exact `open` when `t === order.t + 15m`, and expires orders cleanly if a candle is missing.
- Reserves pending buy spend with a 1% cross-asset open-drift safety margin when other assets have unsettled fills, guaranteeing **zero rejected orders**.
- Tracks live portfolio equity, deployed exposure fraction, and peak equity at every step to enforce real-time drawdown controls.

## 2. Cross-Sectional Leader & Multi-Horizon Breakout Entry Filter
New positions are only opened after a 24-bar (6-hour) warm-up when an asset exhibits a clean, fee-clearing directional breakout:
- **Cross-sectional relative strength ranking**: Ranks all observed assets by volatility-normalized 8-hour momentum (`ret32 / (vol * sqrt(32))`). In narrow or choppy regimes (`bullishCount < 3`), new entries are restricted to the top 1–2 leaders and total deployed exposure is capped at `62%` to prevent 3× correlated reversal drawdowns. During broad 3-asset altcoin rallies with clean equity (`liveDD < 0.8%`), exposure scales up to `92%`.
- **Multi-horizon EMA alignment**: `close > EMA(12) > EMA(24) > EMA(48)` (3h > 6h > 12h) with a strictly rising slow EMA (`EMA(48) > prevEMA(48)`).
- **36-bar (9-hour) Donchian breakout**: `close >= 0.996 * rollingHigh(36)`, filtering out bear-market dead-cat bounces.
- **Kaufman Efficiency Ratio (ER)**: `max(ER(24), ER(32)) >= 0.36` (broad breadth) or `>= 0.42` (narrow breadth), directly separating persistent directional trends from choppy whipsaws.
- **>3× round-trip fee hurdle**: 4-hour return `> max(1.2%, 3.0 * vol)`, 8-hour return `> max(1.8%, 4.8 * vol)` (`>= 2.2%` when narrow breadth), and EMA spread `> max(0.7%, 2.0 * vol)`.
- **Anti-chase spike guard**: Rejects entries on parabolic 15-minute spikes (`barRet >= max(1.4%, 3.3 * vol)`).

## 3. Asymmetric Drawdown-Throttled Risk Management
Because drawdown permanently penalizes the score, exits and sizing are strictly asymmetric:
- **Continuous drawdown throttle**: Scales initial position sizes smoothly by `clamp(1 - liveDD / 0.020, 0.65, 1.0)` and halts new entries if `liveDD >= 1.4%`.
- **Tight initial hard stop**: `clamp(3.6 * vol, 1.2%, 1.9%)` below entry price, capping failed-breakout portfolio drawdown to ~0.5% per trade.
- **Underwater stagnation exit**: Exits stale breakouts held `>= 24` bars (6 hours) that never reached `+1.0%` peak gain and remain underwater (`unrealPnl < 0`).
- **Breakeven ratchet & trailing stop**: Once unrealized profit reaches `+2.0%`, the stop floor ratchets to `+0.2%`. Once peak gain reaches `+2.6%` (held `>= 6` bars), trails `highWater` by `clamp(5.2 * vol, 2.0%, 3.4%)`.
- **Crash shock & portfolio brake**: Exits immediately on a single-bar drop exceeding `max(1.5%, 4.0 * vol)` below `EMA(24)`, on a structural trend break (`EMA(12) < EMA(24)`, `close < EMA(48)`, `ret16 < -1.0%`), or if live portfolio drawdown hits `2.2%` on a losing position. Stopped-out assets enter an 18-bar (4.5-hour) cooldown.

## 4. Inverse-Volatility Sizing, Pyramiding & Eligibility Guardrail
- **Initial sizing**: `22%–36%` of total holdings `E`, scaled inversely with online EWMA volatility (`vol`), boosted modestly by Efficiency Ratio, and throttled continuously by live drawdown.
- **Profit-cushioned pyramiding**: Once an open top-2 leader reaches `+2.4%` unrealized profit with `liveDD < 0.8%` and intact trend/ER (`>= 0.36`), adds a single second tranche (`22%`, or `26%` for a solo leader).
- **Minimal-drag minimum-bar guardrail**: If a sustained bear or flat market produces zero filled trades by step 285–286, executes a single `20%` probe on the cross-sectional leader so the entry always satisfies `min_trades >= 1` with ~0.12% fee drag.
