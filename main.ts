// Adaptive Multi-Horizon Breakout, Efficiency-Ratio & Drawdown-Budgeted Strategy (v4)
// Protocol: agent-fun/btc-ledger/v1 (stdin/stdout JSON lines, lockstep, deterministic)
//
// Quantitative architecture:
// 1. Exact BigInt internal ledger mirror (zero rejected orders, exact holdings E & live drawdown).
// 2. Entry filter: 36-bar (9h) Donchian breakout + multi-horizon EMA alignment (3h > 6h > 12h)
//    + rising 12h EMA + Kaufman Efficiency Ratio (ER24/ER32) + fee-hurdle momentum confirmation.
//    Separates genuine multi-hour trends from 15m noise, choppy whipsaws, and bear bounces.
// 3. Asymmetric drawdown-budgeted risk management:
//    - Tight initial hard stop (vol-scaled 1.2%-1.9%) caps failed-breakout portfolio loss to ~0.5%.
//    - Breakeven ratchet once unrealized gain >= 2.0% prevents winners from turning into losers.
//    - Volatility-scaled trailing stop once in profit rides sustained trends without noise shakeouts.
//    - Crash-bar shock exit & portfolio drawdown brake.
// 4. Inverse-volatility initial sizing + profit-cushioned pyramiding into confirmed leaders.
// 5. Minimum-bar guarantee: if 0 trades filled by step 282, execute a single 20% probe.

const SCALE = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const STEP_MS = 15 * 60_000;
const HOLD = { action: 'hold' } as const;

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  t: number;
  spend: bigint;
  sellQty: bigint;
}

interface AssetState {
  qty: bigint;
  latestClose: bigint;
  closes: number[];
  emaFast: number;   // 12 bars (3h)
  emaMed: number;    // 24 bars (6h)
  emaSlow: number;   // 48 bars (12h)
  prevEmaSlow: number;
  vol: number;       // EWMA 15m log-return std
  entryPrice: number;
  highWater: number;
  barsHeld: number;
  cooldownUntilStep: number;
  pyramided: boolean;
}

const assets = new Map<string, AssetState>();
let btcBalance: bigint = SCALE;
let filledTrades = 0;
let currentStepT = -1;
let stepCount = 0;
let portfolioPeak: bigint = SCALE;
let prevStepPending: PendingOrder[] = [];
let currStepPending: PendingOrder[] = [];

function valueOf(q: bigint, p: bigint): bigint {
  return (q * p) / SCALE;
}

function getOrCreateAsset(name: string): AssetState {
  let st = assets.get(name);
  if (st === undefined) {
    st = {
      qty: 0n,
      latestClose: 0n,
      closes: [],
      emaFast: 0,
      emaMed: 0,
      emaSlow: 0,
      prevEmaSlow: 0,
      vol: 0.0035,
      entryPrice: 0,
      highWater: 0,
      barsHeld: 0,
      cooldownUntilStep: 0,
      pyramided: false,
    };
    assets.set(name, st);
  }
  return st;
}

function estimateTotalHoldings(): bigint {
  let e = btcBalance;
  for (const st of assets.values()) {
    if (st.qty > 0n && st.latestClose > 0n) {
      e += valueOf(st.qty, st.latestClose);
    }
  }
  return e;
}

function reservedBtc(): bigint {
  let r = 0n;
  for (const ord of prevStepPending) {
    if (ord.side === 'buy') r += ord.spend;
  }
  for (const ord of currStepPending) {
    if (ord.side === 'buy') r += ord.spend;
  }
  return r;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function efficiencyRatio(closes: number[], lookback: number): number {
  const n = closes.length;
  if (n < lookback + 1) return 0;
  const net = Math.abs(closes[n - 1] - closes[n - 1 - lookback]);
  let path = 0;
  for (let i = n - lookback; i < n; i++) {
    path += Math.abs(closes[i] - closes[i - 1]);
  }
  return path > 0 ? net / path : 0;
}

function rollingHigh(closes: number[], lookback: number): number {
  const n = closes.length;
  const start = Math.max(0, n - lookback);
  let hi = 0;
  for (let i = start; i < n; i++) {
    if (closes[i] > hi) hi = closes[i];
  }
  return hi;
}

function settlePendingForAsset(assetName: string, t: number, openP: bigint): void {
  const remaining: PendingOrder[] = [];
  for (const ord of prevStepPending) {
    if (ord.asset !== assetName) {
      if (ord.t + STEP_MS >= t) remaining.push(ord);
      continue;
    }
    if (ord.t + STEP_MS === t) {
      const st = getOrCreateAsset(assetName);
      if (ord.side === 'buy') {
        const afterFee = (ord.spend * FEE_NUM) / FEE_DEN;
        const q = (afterFee * SCALE) / openP;
        if (q > 0n && ord.spend <= btcBalance) {
          const prevQty = st.qty;
          const openNum = Number(openP);
          if (prevQty === 0n) {
            st.entryPrice = openNum;
            st.highWater = openNum;
            st.barsHeld = 0;
            st.pyramided = false;
          } else {
            const prevVal = Number(prevQty) * st.entryPrice;
            const addVal = Number(q) * openNum;
            st.entryPrice = (prevVal + addVal) / (Number(prevQty) + Number(q));
            if (openNum > st.highWater) st.highWater = openNum;
            st.pyramided = true;
          }
          btcBalance -= ord.spend;
          st.qty += q;
          filledTrades++;
        }
      } else {
        const sellQty = ord.sellQty >= st.qty ? st.qty : ord.sellQty;
        if (sellQty > 0n) {
          const proceeds = (valueOf(sellQty, openP) * FEE_NUM) / FEE_DEN;
          st.qty -= sellQty;
          btcBalance += proceeds;
          filledTrades++;
          if (st.qty === 0n) {
            st.entryPrice = 0;
            st.highWater = 0;
            st.barsHeld = 0;
            st.pyramided = false;
          }
        }
      }
    }
  }
  prevStepPending = remaining;
}

function computeBuyPct(targetPct: number): number {
  const E = estimateTotalHoldings();
  if (E <= 0n) return 0;
  const avail = btcBalance - reservedBtc();
  if (avail <= 0n) return 0;
  const maxAffordablePct = Number((avail * 100n) / E);
  const safeMax = prevStepPending.length > 0 ? Math.max(0, maxAffordablePct - 1) : maxAffordablePct;
  const pct = Math.min(Math.floor(targetPct), safeMax, 100);
  if (pct < 20) return 0;
  const spend = (E * BigInt(pct)) / 100n;
  if (spend <= 0n || spend > avail) return 0;
  return pct;
}

function issueBuy(assetName: string, t: number, targetPct: number): { action: 'buy'; pct: number } | typeof HOLD {
  const pct = computeBuyPct(targetPct);
  if (pct < 20) return HOLD;
  const E = estimateTotalHoldings();
  const spend = (E * BigInt(pct)) / 100n;
  currStepPending.push({ asset: assetName, side: 'buy', t, spend, sellQty: 0n });
  return { action: 'buy', pct };
}

function issueSell(assetName: string, t: number, pct: number): { action: 'sell'; pct: number } | typeof HOLD {
  const st = getOrCreateAsset(assetName);
  if (st.qty <= 0n || st.latestClose <= 0n) return HOLD;
  const E = estimateTotalHoldings();
  if (E <= 0n) return HOLD;
  const cleanPct = clamp(Math.floor(pct), 20, 100);
  const wantQty = (((E * BigInt(cleanPct)) / 100n) * SCALE) / st.latestClose;
  const sellQty = wantQty >= st.qty ? st.qty : wantQty;
  if (sellQty <= 0n) return HOLD;
  currStepPending.push({ asset: assetName, side: 'sell', t, spend: 0n, sellQty });
  return { action: 'sell', pct: cleanPct };
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }

  const ts = t as number;
  const openP = BigInt(open);
  const closeP = BigInt(close);
  if (openP <= 0n || closeP <= 0n) return HOLD;

  if (ts !== currentStepT) {
    if (currentStepT !== -1) {
      const prevE = estimateTotalHoldings();
      if (prevE > portfolioPeak) portfolioPeak = prevE;
      prevStepPending = prevStepPending.filter(ord => ord.t + STEP_MS >= ts).concat(currStepPending);
      currStepPending = [];
    }
    currentStepT = ts;
    stepCount++;
  }

  settlePendingForAsset(asset, ts, openP);

  const st = getOrCreateAsset(asset);
  st.latestClose = closeP;

  const openNum = Number(openP);
  const closeNum = Number(closeP);
  const prevClose = st.closes.length > 0 ? st.closes[st.closes.length - 1] : openNum;
  st.closes.push(closeNum);
  const n = st.closes.length;

  if (n === 1) {
    st.emaFast = closeNum;
    st.emaMed = closeNum;
    st.emaSlow = closeNum;
    st.prevEmaSlow = closeNum;
  } else {
    st.prevEmaSlow = st.emaSlow;
    const aFast = 2 / (12 + 1); // 3h
    const aMed = 2 / (24 + 1);  // 6h
    const aSlow = 2 / (48 + 1); // 12h
    st.emaFast = aFast * closeNum + (1 - aFast) * st.emaFast;
    st.emaMed = aMed * closeNum + (1 - aMed) * st.emaMed;
    st.emaSlow = aSlow * closeNum + (1 - aSlow) * st.emaSlow;

    const r1 = Math.log(closeNum / prevClose);
    const aVol = 2 / (20 + 1);
    st.vol = clamp(Math.sqrt(aVol * r1 * r1 + (1 - aVol) * st.vol * st.vol), 0.0020, 0.025);
  }

  if (st.qty > 0n) {
    st.barsHeld++;
    if (closeNum > st.highWater) st.highWater = closeNum;
  }

  const liveE = estimateTotalHoldings();
  const peakRef = liveE > portfolioPeak ? liveE : portfolioPeak;
  const liveDD = peakRef > 0n ? Number(peakRef - liveE) / Number(peakRef) : 0;

  const barRet = closeNum / openNum - 1;
  const ret16 = n >= 17 ? closeNum / st.closes[n - 17] - 1 : closeNum / st.closes[0] - 1;
  const ret32 = n >= 33 ? closeNum / st.closes[n - 33] - 1 : closeNum / st.closes[0] - 1;
  const er24 = efficiencyRatio(st.closes, Math.min(24, n - 1));
  const er32 = efficiencyRatio(st.closes, Math.min(32, n - 1));

  // Cross-sectional breadth: count assets in confirmed 12h uptrend
  let bullishCount = 0;
  for (const s of assets.values()) {
    if (s.closes.length >= 20 && s.closes[s.closes.length - 1] > s.emaSlow && s.emaFast > s.emaSlow) {
      bullishCount++;
    }
  }

  // =========================================================================
  // 1. EXIT LOGIC (asymmetric drawdown protection + breakeven ratchet)
  // =========================================================================
  if (st.qty > 0n) {
    const unrealPnl = st.entryPrice > 0 ? closeNum / st.entryPrice - 1 : 0;
    const peakGain = st.entryPrice > 0 ? st.highWater / st.entryPrice - 1 : 0;
    const dropFromHigh = st.highWater > 0 ? 1 - closeNum / st.highWater : 0;

    // Tight initial hard stop caps failed-breakout portfolio drawdown; breakeven ratchet protects winners
    const hardStop = clamp(3.6 * st.vol, 0.012, 0.019);
    const hitHardStop = unrealPnl <= -hardStop;
    const hitBreakevenRatchet = peakGain >= 0.020 && unrealPnl <= 0.002;
    const trailStop = clamp(5.2 * st.vol, 0.020, 0.034);
    const hitTrailStop = st.barsHeld >= 6 && peakGain >= 0.026 && dropFromHigh >= trailStop;
    const crashBar = clamp(4.0 * st.vol, 0.015, 0.030);
    const hitCrash = barRet <= -crashBar && closeNum < st.emaMed;
    const hitStructuralBreak =
      st.barsHeld >= 10 &&
      st.emaFast < st.emaMed &&
      closeNum < st.emaSlow &&
      ret16 < -0.010;
    const hitPortfolioBrake = liveDD >= 0.024 && unrealPnl < 0;

    if (hitHardStop || hitBreakevenRatchet || hitTrailStop || hitCrash || hitStructuralBreak || hitPortfolioBrake) {
      st.cooldownUntilStep = stepCount + (hitHardStop || hitCrash ? 16 : 8);
      return issueSell(asset, ts, 100);
    }

    // Profit-cushioned pyramid into a confirmed multi-hour winner
    if (
      !st.pyramided &&
      stepCount <= 250 &&
      liveDD < 0.010 &&
      unrealPnl >= 0.022 &&
      closeNum > st.emaFast &&
      st.emaFast > st.emaMed &&
      st.emaMed > st.emaSlow &&
      Math.max(er24, er32) >= 0.34
    ) {
      const addPct = bullishCount === 1 ? 28 : 22;
      return issueBuy(asset, ts, addPct);
    }

    return HOLD;
  }

  // =========================================================================
  // 2. MINIMUM BAR FALLBACK (only if 0 trades filled near end of window)
  // =========================================================================
  const hasAnyPendingBuy =
    prevStepPending.some(o => o.side === 'buy') || currStepPending.some(o => o.side === 'buy');
  if (filledTrades === 0 && !hasAnyPendingBuy && stepCount >= 282 && stepCount <= 286) {
    if (barRet >= 0 || stepCount >= 285) {
      return issueBuy(asset, ts, 20);
    }
  }

  // =========================================================================
  // 3. ENTRY LOGIC (36-bar breakout + rising slow EMA + efficiency ratio)
  // =========================================================================
  if (n < 24 || stepCount < st.cooldownUntilStep || stepCount > 265) {
    return HOLD;
  }
  if (liveDD >= 0.016) {
    return HOLD;
  }

  const emaSpread = (st.emaFast - st.emaSlow) / st.emaSlow;
  const distAboveFast = (closeNum - st.emaFast) / st.emaFast;
  const hi36 = rollingHigh(st.closes, Math.min(36, n));
  const atBreakout = closeNum >= hi36 * 0.996;
  const erBest = Math.max(er24, er32);

  // Narrow breadth (1 asset) requires slightly higher efficiency & 8h return than broad alt rally
  const minER = bullishCount >= 2 ? 0.34 : 0.38;
  const minRet32 = bullishCount >= 2 ? 0.016 : 0.020;

  const bullishStructure =
    closeNum > st.emaFast &&
    st.emaFast > st.emaMed &&
    st.emaMed > st.emaSlow &&
    st.emaSlow > st.prevEmaSlow;

  const clearsHurdle =
    emaSpread > Math.max(0.006, 1.8 * st.vol) &&
    ret16 > 0.012 &&
    ret32 > minRet32 &&
    erBest >= minER &&
    atBreakout;

  const notSpike =
    barRet < Math.max(0.015, 3.5 * st.vol) &&
    distAboveFast < Math.max(0.022, 4.5 * st.vol);

  if (bullishStructure && clearsHurdle && notSpike) {
    const invVol = clamp(0.0035 / st.vol, 0.72, 1.22);
    const erBoost = clamp(0.85 + 0.45 * erBest, 0.95, 1.20);
    const targetPct = clamp(Math.round(30 * invVol * erBoost), 24, 38);
    return issueBuy(asset, ts, targetPct);
  }

  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
