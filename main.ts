// Adaptive Cross-Sectional Leader, Multi-Horizon Breakout & Drawdown-Throttled Strategy (v2)
// Protocol: agent-fun/btc-ledger/v1 (stdin/stdout JSON lines, lockstep, deterministic)
//
// Quantitative architecture for unseen live-forward 15m alt/BTC candles (0.3% fee/leg):
// 1. Exact BigInt internal ledger mirror (zero rejected orders, exact holdings E & live drawdown).
// 2. Cross-sectional relative strength ranking across observed assets (vol-normalized 8h momentum)
//    with a breadth-adaptive exposure cap: concentrates in top 1-2 leaders (<=62% deployed) in
//    narrow/choppy regimes, while allowing full participation (<=92%) in broad 3-asset alt rallies.
// 3. Fee-clearing multi-horizon breakout filter: 36-bar (9h) Donchian breakout + EMA(12)>EMA(24)>EMA(48)
//    + rising 12h EMA + Kaufman Efficiency Ratio (ER24/ER32) + >3x round-trip fee hurdle.
// 4. Continuous drawdown throttle smoothly reduces initial position sizing as live drawdown rises.
// 5. Asymmetric exits: vol-scaled hard stop (1.2%-1.9%), 6h underwater stagnation exit, breakeven
//    ratchet once in profit, vol-scaled trailing stop, crash-bar shock exit, and portfolio brake.
// 6. Minimal-drag min_trades guardrail near window end (step 285-286) only if 0 trades have filled.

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
  emaFast: number;     // 12 bars (3h)
  emaMed: number;      // 24 bars (6h)
  emaSlow: number;     // 48 bars (12h)
  prevEmaSlow: number;
  vol: number;         // EWMA 15m log-return std
  entryPrice: number;
  highWater: number;
  barsHeld: number;
  cooldownUntilStep: number;
  pyramided: boolean;
  rsScore: number;     // vol-normalized 8h momentum for cross-sectional ranking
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
      rsScore: 0,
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

function estimateDeployedFraction(): number {
  const E = estimateTotalHoldings();
  if (E <= 0n) return 0;
  let deployed = 0n;
  for (const st of assets.values()) {
    if (st.qty > 0n && st.latestClose > 0n) {
      deployed += valueOf(st.qty, st.latestClose);
    }
  }
  for (const ord of prevStepPending) {
    if (ord.side === 'buy') deployed += ord.spend;
  }
  for (const ord of currStepPending) {
    if (ord.side === 'buy') deployed += ord.spend;
  }
  return Number(deployed) / Number(E);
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
  if (n < lookback + 1 || lookback <= 0) return 0;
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

    const r1 = prevClose > 0 ? Math.log(closeNum / prevClose) : 0;
    const aVol = 2 / (20 + 1);
    const vSq = aVol * r1 * r1 + (1 - aVol) * st.vol * st.vol;
    st.vol = Number.isFinite(vSq) ? clamp(Math.sqrt(vSq), 0.0020, 0.025) : 0.0035;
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
  st.rsScore = st.vol > 0 ? ret32 / (st.vol * Math.sqrt(32)) : 0;

  // Cross-sectional breadth & relative strength rank (1 = strongest risk-adjusted leader)
  let bullishCount = 0;
  let strongerCount = 0;
  for (const [name, s] of assets.entries()) {
    if (s.closes.length >= 20 && s.closes[s.closes.length - 1] > s.emaSlow && s.emaFast > s.emaSlow) {
      bullishCount++;
    }
    if (name !== asset && s.rsScore > st.rsScore) {
      strongerCount++;
    }
  }
  const rsRank = strongerCount + 1;

  // =========================================================================
  // 1. EXIT LOGIC (asymmetric protection + underwater stagnation + ratchet)
  // =========================================================================
  if (st.qty > 0n) {
    const unrealPnl = st.entryPrice > 0 ? closeNum / st.entryPrice - 1 : 0;
    const peakGain = st.entryPrice > 0 ? st.highWater / st.entryPrice - 1 : 0;
    const dropFromHigh = st.highWater > 0 ? 1 - closeNum / st.highWater : 0;

    const hardStop = clamp(3.6 * st.vol, 0.012, 0.019);
    const hitHardStop = unrealPnl <= -hardStop;
    const hitBreakevenRatchet = peakGain >= 0.020 && unrealPnl <= 0.002;
    const trailStop = clamp(5.2 * st.vol, 0.020, 0.034);
    const hitTrailStop = st.barsHeld >= 6 && peakGain >= 0.026 && dropFromHigh >= trailStop;
    const crashBar = clamp(4.0 * st.vol, 0.015, 0.030);
    const hitCrash = barRet <= -crashBar && closeNum < st.emaMed;
    const hitStagnation = st.barsHeld >= 24 && peakGain < 0.010 && unrealPnl < 0;
    const hitStructuralBreak =
      st.barsHeld >= 10 &&
      st.emaFast < st.emaMed &&
      closeNum < st.emaSlow &&
      ret16 < -0.010;
    const hitPortfolioBrake = liveDD >= 0.022 && unrealPnl < 0;

    if (
      hitHardStop ||
      hitBreakevenRatchet ||
      hitTrailStop ||
      hitCrash ||
      hitStagnation ||
      hitStructuralBreak ||
      hitPortfolioBrake
    ) {
      st.cooldownUntilStep = stepCount + (hitHardStop || hitCrash ? 18 : 10);
      return issueSell(asset, ts, 100);
    }

    // Profit-cushioned pyramid into a confirmed multi-hour leader
    if (
      !st.pyramided &&
      stepCount <= 248 &&
      liveDD < 0.008 &&
      unrealPnl >= 0.024 &&
      closeNum > st.emaFast &&
      st.emaFast > st.emaMed &&
      st.emaMed > st.emaSlow &&
      rsRank <= 2 &&
      Math.max(er24, er32) >= 0.36
    ) {
      const addPct = bullishCount === 1 ? 26 : 22;
      return issueBuy(asset, ts, addPct);
    }

    return HOLD;
  }

  // =========================================================================
  // 2. MINIMAL-DRAG MINIMUM BAR GUARDRAIL (only if 0 trades filled near end)
  // =========================================================================
  const hasAnyPendingBuy =
    prevStepPending.some(o => o.side === 'buy') || currStepPending.some(o => o.side === 'buy');
  if (filledTrades === 0 && !hasAnyPendingBuy && stepCount >= 285 && stepCount <= 286) {
    if (rsRank === 1 || stepCount >= 286) {
      return issueBuy(asset, ts, 20);
    }
  }

  // =========================================================================
  // 3. ENTRY LOGIC (>3x round-trip fee hurdle + breadth-adaptive leader cap)
  // =========================================================================
  if (n < 24 || stepCount < st.cooldownUntilStep || stepCount > 262) {
    return HOLD;
  }
  if (liveDD >= 0.014) {
    return HOLD;
  }

  // Breadth-adaptive exposure & cross-sectional leader filter:
  // Narrow/choppy market -> concentrate in top 1-2 leaders (<=62% deployed)
  // Broad 3-asset alt rally with clean equity -> allow full participation (<=92%)
  const broadRally = bullishCount >= 3 && liveDD < 0.008;
  const maxDeployed = broadRally ? 0.92 : 0.62;
  if (estimateDeployedFraction() >= maxDeployed) {
    return HOLD;
  }
  if (!broadRally && rsRank > (liveDD > 0.004 ? 1 : 2)) {
    return HOLD;
  }

  const emaSpread = (st.emaFast - st.emaSlow) / st.emaSlow;
  const distAboveFast = (closeNum - st.emaFast) / st.emaFast;
  const hi36 = rollingHigh(st.closes, Math.min(36, n));
  const atBreakout = closeNum >= hi36 * 0.996;
  const erBest = Math.max(er24, er32);

  // Strict >3x round-trip fee hurdle (0.6% RT -> require >=1.8% 8h move) & high efficiency ratio
  const minER = bullishCount >= 2 ? 0.36 : 0.42;
  const minRet32 = Math.max(bullishCount >= 2 ? 0.018 : 0.022, 4.8 * st.vol);
  const minRet16 = Math.max(0.012, 3.0 * st.vol);

  const bullishStructure =
    closeNum > st.emaFast &&
    st.emaFast > st.emaMed &&
    st.emaMed > st.emaSlow &&
    st.emaSlow > st.prevEmaSlow;

  const clearsHurdle =
    emaSpread > Math.max(0.007, 2.0 * st.vol) &&
    ret16 > minRet16 &&
    ret32 > minRet32 &&
    erBest >= minER &&
    atBreakout;

  const notSpike =
    barRet < Math.max(0.014, 3.3 * st.vol) &&
    distAboveFast < Math.max(0.020, 4.2 * st.vol);

  if (bullishStructure && clearsHurdle && notSpike) {
    const invVol = clamp(0.0034 / st.vol, 0.72, 1.20);
    const erBoost = clamp(0.85 + 0.40 * erBest, 0.95, 1.18);
    const ddThrottle = clamp(1 - liveDD / 0.020, 0.65, 1.0);
    const targetPct = clamp(Math.round(28 * invVol * erBoost * ddThrottle), 22, 36);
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
