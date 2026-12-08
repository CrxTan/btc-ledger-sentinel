// BTC Ledger Bot (agent-fun/btc-ledger/v1)
// Final v9: Exact BigInt pBTC Ledger Mirror + Multi-Horizon 3-EMA & 9h-High Breadth Filter,
// Asymmetric Volatility-Scaled Allocation, Trailing Stops (2.2-2.5%), 2.0% Portfolio Circuit
// Breaker, Adaptive Stop-Out Risk Budget, and Non-Interfering Gap-Proof Minimum-Trade Guard.
// Targets Node 22 (erasable TypeScript), zero external dependencies, deterministic, no network.

const PBTC_PER_BTC = 10n ** 12n;
const START_PBTC = PBTC_PER_BTC;
const QTY_PER_UNIT = 10n ** 12n;
const FEE_BPS = 30n;
const BPS = 10_000n;
const STEP_MS = 15 * 60_000;
const MIN_PCT = 20;
const MAX_PCT = 100;

const HOLD_JSON = '{"action":"hold"}\n';

// Principled multi-regime parameters (72h = 288 x 15m candles, 0.6% round-trip fee)
const WARMUP_BARS = 20;          // 5 hours warmup
const MOM_SHORT = 12;            // 3-hour momentum thrust
const MOM_MED = 24;              // 6-hour trend confirmation
const MOM_LONG = 36;             // 9-hour macro trend (rejects bear dead-cat bounces)
const RANGE_LOOKBACK = 36;       // 9-hour rolling high breakout filter
const MIN_HOLD_BARS = 8;         // 2-hour minimum hold before soft trend exits
const ASSET_COOLDOWN_BARS = 16;  // 4-hour cooldown after stop-out
const CB_DRAWDOWN_BPS = 200n;    // 2.00% portfolio equity drawdown circuit breaker
const CB_COOLDOWN_BARS = 18;     // 4.5-hour cooldown after circuit breaker
const MIN_TRADE_STEP = 240;      // Step 240 guaranteed minimum-trade guard
const LAST_SAFE_ENTRY_STEP = 284;// Leave room for fill before window end

interface AssetConfig {
  basePct: number;
  minPct: number;
  maxPct: number;
  refVol: number;
  hardStop: number;
  trailStop: number;
  tightTrail: number;
  hurdle12: number;
  hurdle24: number;
  zHurdle: number;
  minBreadth: number;
}

// Asymmetric sizing & risk budgets reflecting structural volatility hierarchy (ETH < SOL < RAY).
const ASSET_CONFIG: Record<string, AssetConfig> = {
  ETH: {
    basePct: 50,
    minPct: 40,
    maxPct: 60,
    refVol: 0.0032,
    hardStop: 0.018,
    trailStop: 0.022,
    tightTrail: 0.018,
    hurdle12: 0.012,
    hurdle24: 0.016,
    zHurdle: 1.75,
    minBreadth: 2,
  },
  SOL: {
    basePct: 32,
    minPct: 26,
    maxPct: 42,
    refVol: 0.0038,
    hardStop: 0.020,
    trailStop: 0.024,
    tightTrail: 0.020,
    hurdle12: 0.015,
    hurdle24: 0.020,
    zHurdle: 1.80,
    minBreadth: 2,
  },
  RAY: {
    basePct: 20,
    minPct: 20,
    maxPct: 25,
    refVol: 0.0048,
    hardStop: 0.022,
    trailStop: 0.025,
    tightTrail: 0.020,
    hurdle12: 0.021,
    hurdle24: 0.026,
    zHurdle: 1.95,
    minBreadth: 3, // High-volatility RAY enters only on 3/3 broad alt-vs-BTC trend confirmation
  },
};

const DEFAULT_CONFIG: AssetConfig = {
  basePct: 24,
  minPct: 20,
  maxPct: 30,
  refVol: 0.0040,
  hardStop: 0.020,
  trailStop: 0.024,
  tightTrail: 0.020,
  hurdle12: 0.016,
  hurdle24: 0.022,
  zHurdle: 1.80,
  minBreadth: 2,
};

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
  isMinTrade: boolean;
}

interface AssetState {
  closes: number[];
  emaFast: number;   // 10-bar EMA (2.5h)
  emaMid: number;    // 20-bar EMA (5h)
  emaSlow: number;   // 40-bar EMA (10h)
  ewmaVar: number;   // EWMA close-to-close return variance
  lastRet: number;
  peakClose: number;
  entryStep: number;
  entryPrice: number;
  cooldownUntil: number;
  lastStepSeen: number;
  isMinTradePos: boolean;
}

type Decision = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };

const valueOf = (q: bigint, price: bigint): bigint => (q * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;

// Exact BigInt ledger mirror
let btc: bigint = START_PBTC;
const qty = new Map<string, bigint>([
  ['ETH', 0n],
  ['SOL', 0n],
  ['RAY', 0n],
]);
const latest = new Map<string, bigint>();
let pendingPrev: PendingOrder[] = [];
let pendingCurr: PendingOrder[] = [];
let t0: number | null = null;
let currStepT: number | null = null;
let stepIdx = -1;
let filledTrades = 0;

// Equity, circuit-breaker, and adaptive drawdown-budget tracking
let localPeakEquity: bigint = START_PBTC;
let cbFlattenMode = false;
let cbCooldownUntil = -1;
let cbTriggers = 0;
let lossExits = 0;

// Per-asset indicator state
const states = new Map<string, AssetState>();

function getConfig(asset: string): AssetConfig {
  return ASSET_CONFIG[asset] ?? DEFAULT_CONFIG;
}

function getAssetState(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    const cfg = getConfig(asset);
    s = {
      closes: [],
      emaFast: 0,
      emaMid: 0,
      emaSlow: 0,
      ewmaVar: cfg.refVol * cfg.refVol,
      lastRet: 0,
      peakClose: 0,
      entryStep: -1,
      entryPrice: 0,
      cooldownUntil: -1,
      lastStepSeen: -1,
      isMinTradePos: false,
    };
    states.set(asset, s);
  }
  return s;
}

function hasAnyOpenPosition(): boolean {
  for (const q of qty.values()) {
    if (q > 0n) return true;
  }
  return false;
}

function hasPendingBuy(): boolean {
  for (const p of pendingPrev) if (p.side === 'buy') return true;
  for (const p of pendingCurr) if (p.side === 'buy') return true;
  return false;
}

function estimateEquity(): bigint {
  let e = btc;
  for (const [a, q] of qty) {
    if (q > 0n) {
      const p = latest.get(a);
      if (p !== undefined) e += valueOf(q, p);
    }
  }
  for (const p of pendingPrev) {
    const px = latest.get(p.asset);
    if (px === undefined || px <= 0n) continue;
    if (p.side === 'buy') {
      const estQ = (afterFee(p.amount) * QTY_PER_UNIT) / px;
      if (estQ > 0n) {
        e -= p.amount;
        e += valueOf(estQ, px);
      }
    } else {
      const gross = valueOf(p.amount, px);
      const proceeds = afterFee(gross);
      e -= gross;
      e += proceeds;
    }
  }
  return e;
}

function safeAvailableBtc(): bigint {
  let avail = btc;
  for (const p of pendingPrev) {
    if (p.side === 'buy') avail -= p.amount;
  }
  for (const p of pendingCurr) {
    if (p.side === 'buy') avail -= p.amount;
  }
  return avail > 0n ? avail : 0n;
}

function advanceStepIfNeeded(t: number): void {
  if (currStepT === null) {
    t0 = t;
    currStepT = t;
    stepIdx = 0;
    return;
  }
  if (t === currStepT) return;

  // Unsettled pendingPrev had no candle at currStepT -> rejected (no_candle).
  pendingPrev = [];

  const stepEq = estimateEquity();
  if (!hasAnyOpenPosition() && pendingCurr.length === 0) {
    cbFlattenMode = false;
    localPeakEquity = stepEq;
  } else if (stepEq > localPeakEquity) {
    localPeakEquity = stepEq;
  }

  if (t === currStepT + STEP_MS) {
    pendingPrev = pendingCurr;
  } else {
    pendingPrev = [];
  }
  pendingCurr = [];
  currStepT = t;
  stepIdx = Math.round((t - (t0 as number)) / STEP_MS);
}

function settlePrevOrderForAsset(asset: string, openPrice: bigint): void {
  if (pendingPrev.length === 0) return;
  const remaining: PendingOrder[] = [];
  for (const p of pendingPrev) {
    if (p.asset !== asset) {
      remaining.push(p);
      continue;
    }
    const curQ = qty.get(asset) ?? 0n;
    if (p.side === 'buy') {
      const q = (afterFee(p.amount) * QTY_PER_UNIT) / openPrice;
      if (q > 0n) {
        btc -= p.amount;
        qty.set(asset, curQ + q);
        filledTrades += 1;
        const st = getAssetState(asset);
        if (curQ === 0n) {
          st.entryStep = stepIdx;
          st.entryPrice = Number(openPrice) / 1e12;
          st.peakClose = st.entryPrice;
          st.isMinTradePos = p.isMinTrade;
        }
      }
    } else {
      const sellQ = p.amount > curQ ? curQ : p.amount;
      if (sellQ > 0n) {
        const gross = valueOf(sellQ, openPrice);
        const proceeds = afterFee(gross);
        btc += proceeds;
        const leftQ = curQ - sellQ;
        qty.set(asset, leftQ);
        filledTrades += 1;
        if (leftQ === 0n) {
          const st = getAssetState(asset);
          const exitPx = Number(openPrice) / 1e12;
          if (!st.isMinTradePos && st.entryPrice > 0 && exitPx < st.entryPrice * 1.002) {
            lossExits += 1;
          }
          st.entryStep = -1;
          st.entryPrice = 0;
          st.peakClose = 0;
          st.isMinTradePos = false;
        }
      }
    }
  }
  pendingPrev = remaining;
}

function tryBuy(asset: string, targetPct: number, closePrice: bigint, isMinTrade = false): Decision {
  const E = estimateEquity();
  if (E <= 0n || closePrice <= 0n) return { action: 'hold' };

  let pct = Math.floor(targetPct);
  if (pct < MIN_PCT) return { action: 'hold' };
  if (pct > MAX_PCT) pct = MAX_PCT;

  const avail = safeAvailableBtc();
  let maxPct = Number((avail * 100n) / E);
  if (pendingPrev.length > 0 && maxPct > 0) maxPct -= 1;
  if (maxPct < MIN_PCT) return { action: 'hold' };
  if (pct > maxPct) pct = maxPct;

  let want = (E * BigInt(pct)) / 100n;
  while (pct >= MIN_PCT && want > avail) {
    pct -= 1;
    want = (E * BigInt(pct)) / 100n;
  }
  if (pct < MIN_PCT || want <= 0n) return { action: 'hold' };

  const estQty = (afterFee(want) * QTY_PER_UNIT) / closePrice;
  if (estQty <= 0n) return { action: 'hold' };

  pendingCurr.push({ asset, side: 'buy', amount: want, isMinTrade });
  return { action: 'buy', pct };
}

function trySell(asset: string, targetPct: number, closePrice: bigint): Decision {
  const heldQ = qty.get(asset) ?? 0n;
  if (heldQ <= 0n || closePrice <= 0n) return { action: 'hold' };

  const E = estimateEquity();
  if (E <= 0n) return { action: 'hold' };

  const posVal = valueOf(heldQ, closePrice);
  let pct = Math.floor(targetPct);
  if (pct >= 100 || posVal * 100n < E * BigInt(MIN_PCT)) {
    pct = MAX_PCT;
  } else if (pct < MIN_PCT) {
    pct = MIN_PCT;
  }

  const want = (E * BigInt(pct)) / 100n;
  const rawQ = (want * QTY_PER_UNIT) / closePrice;
  if (rawQ <= 0n) return { action: 'hold' };

  const sellQ = rawQ >= heldQ ? heldQ : rawQ;
  pendingCurr.push({ asset, side: 'sell', amount: sellQ, isMinTrade: false });
  return { action: 'sell', pct };
}

function updateIndicators(asset: string, closeNum: number): AssetState {
  const st = getAssetState(asset);
  const n = st.closes.length;
  if (n === 0) {
    st.emaFast = closeNum;
    st.emaMid = closeNum;
    st.emaSlow = closeNum;
    st.lastRet = 0;
  } else {
    const prev = st.closes[n - 1]!;
    const ret = prev > 0 ? (closeNum - prev) / prev : 0;
    st.lastRet = ret;
    const aFast = 2 / (10 + 1);
    const aMid = 2 / (20 + 1);
    const aSlow = 2 / (40 + 1);
    st.emaFast = aFast * closeNum + (1 - aFast) * st.emaFast;
    st.emaMid = aMid * closeNum + (1 - aMid) * st.emaMid;
    st.emaSlow = aSlow * closeNum + (1 - aSlow) * st.emaSlow;
    const clippedRet = Math.max(-0.04, Math.min(0.04, ret));
    st.ewmaVar = 0.08 * clippedRet * clippedRet + 0.92 * st.ewmaVar;
  }
  st.closes.push(closeNum);
  st.lastStepSeen = stepIdx;
  if ((qty.get(asset) ?? 0n) > 0n && closeNum > st.peakClose) {
    st.peakClose = closeNum;
  }
  return st;
}

function getMomentum(st: AssetState, lookback: number): number {
  const n = st.closes.length;
  if (n < 2) return 0;
  const idx = Math.max(0, n - 1 - lookback);
  const base = st.closes[idx]!;
  const cur = st.closes[n - 1]!;
  return base > 0 ? (cur - base) / base : 0;
}

function getRollingHigh(st: AssetState, lookback: number): number {
  const n = st.closes.length;
  const start = Math.max(0, n - lookback);
  let hi = 0;
  for (let i = start; i < n; i++) {
    const c = st.closes[i]!;
    if (c > hi) hi = c;
  }
  return hi;
}

function getEfficiencyRatio(st: AssetState, lookback: number): number {
  const n = st.closes.length;
  if (n < 3) return 0;
  const start = Math.max(0, n - 1 - lookback);
  const net = Math.abs(st.closes[n - 1]! - st.closes[start]!);
  let path = 0;
  for (let i = start + 1; i < n; i++) {
    path += Math.abs(st.closes[i]! - st.closes[i - 1]!);
  }
  return path > 0 ? net / path : 0;
}

function computeBreadth(): { posCount: number; majorPosCount: number; avgMajorMom12: number; avgMom12: number; avgMom24: number } {
  let posCount = 0;
  let majorPosCount = 0;
  let activeCount = 0;
  let majorCount = 0;
  let sum12 = 0;
  let sum24 = 0;
  let sumMajor12 = 0;
  for (const a of ['ETH', 'SOL', 'RAY']) {
    const st = states.get(a);
    if (st === undefined || st.closes.length < WARMUP_BARS) continue;
    if (stepIdx - st.lastStepSeen > 2) continue;
    activeCount += 1;
    const cur = st.closes[st.closes.length - 1]!;
    const m12 = getMomentum(st, MOM_SHORT);
    const m24 = getMomentum(st, MOM_MED);
    sum12 += m12;
    sum24 += m24;
    if (a === 'ETH' || a === 'SOL') {
      majorCount += 1;
      sumMajor12 += m12;
    }
    const isPos = st.emaFast > st.emaSlow && cur > st.emaMid && m12 > 0.004 && m24 > 0.005;
    if (isPos) {
      posCount += 1;
      if (a === 'ETH' || a === 'SOL') majorPosCount += 1;
    }
  }
  return {
    posCount,
    majorPosCount,
    avgMajorMom12: majorCount > 0 ? sumMajor12 / majorCount : 0,
    avgMom12: activeCount > 0 ? sum12 / activeCount : 0,
    avgMom24: activeCount > 0 ? sum24 / activeCount : 0,
  };
}

function checkCircuitBreaker(): void {
  const liveEq = estimateEquity();
  if (!hasAnyOpenPosition()) {
    if (cbFlattenMode) cbFlattenMode = false;
    localPeakEquity = liveEq;
    return;
  }
  if (liveEq > localPeakEquity) localPeakEquity = liveEq;

  if (!cbFlattenMode && liveEq * BPS < localPeakEquity * (BPS - CB_DRAWDOWN_BPS)) {
    cbFlattenMode = true;
    cbTriggers += 1;
    cbCooldownUntil = Math.max(cbCooldownUntil, stepIdx + CB_COOLDOWN_BARS);
  }
}

function computeTargetPct(asset: string, vol: number, breadthPos: number): number {
  const cfg = getConfig(asset);
  const safeVol = Math.max(vol, 0.0020);
  const volScale = cfg.refVol / safeVol;
  let pct = Math.round(cfg.basePct * Math.max(0.80, Math.min(1.15, volScale)));
  if (breadthPos < 3) {
    pct = Math.round(pct * 0.90);
  }
  if (cbTriggers > 0 || lossExits >= 2) {
    pct = Math.round(pct * 0.72);
  } else if (lossExits === 1) {
    pct = Math.round(pct * 0.85);
  }
  return Math.max(cfg.minPct, Math.min(cfg.maxPct, pct));
}

function pickBestMinTradeAsset(): string {
  let bestAsset = 'ETH';
  let bestScore = -Infinity;
  const candidates = stepIdx < 265 ? ['ETH', 'SOL'] : ['ETH', 'SOL', 'RAY'];
  for (const a of candidates) {
    const st = states.get(a);
    if (st === undefined || st.closes.length < 4) continue;
    if (stepIdx - st.lastStepSeen > 2) continue;
    const vol = Math.sqrt(Math.max(st.ewmaVar, 1e-8));
    const m8 = getMomentum(st, 8);
    const sc = m8 - 0.5 * vol;
    if (sc > bestScore) {
      bestScore = sc;
      bestAsset = a;
    }
  }
  return bestAsset;
}

function isStrongBreakout(asset: string, st: AssetState, closeNum: number, breadth: ReturnType<typeof computeBreadth>): boolean {
  const cfg = getConfig(asset);
  if (st.closes.length < WARMUP_BARS || stepIdx < WARMUP_BARS) return false;
  if (stepIdx < cbCooldownUntil || stepIdx < st.cooldownUntil) return false;

  // Adaptive drawdown risk budget: tighten after losing exits or circuit-breaker trips.
  const liveEq = estimateEquity();
  const defensiveMode = cbTriggers > 0 || lossExits >= 2 || (filledTrades >= 2 && liveEq * 1000n < START_PBTC * 985n);
  const reqBreadth = defensiveMode ? 3 : cfg.minBreadth;
  const hurdleMult = defensiveMode ? 1.25 : lossExits === 1 ? 1.12 : 1.0;

  if (breadth.posCount < reqBreadth || breadth.majorPosCount < 1) return false;
  if (breadth.avgMom12 < 0.007 * hurdleMult || breadth.avgMom24 < 0.010 * hurdleMult) return false;
  if (asset === 'RAY' && breadth.avgMajorMom12 < 0.010 * hurdleMult) return false;

  // Strict 3-EMA bullish stack: close > fast(10) > mid(20) > slow(40).
  if (!(closeNum > st.emaFast && st.emaFast > st.emaMid && st.emaMid > st.emaSlow)) return false;

  // Macro 9h trend + 9h rolling high proximity (rejects bear dead-cat bounces and range chop).
  const mom12 = getMomentum(st, MOM_SHORT);
  const mom24 = getMomentum(st, MOM_MED);
  const mom36 = st.closes.length >= MOM_LONG ? getMomentum(st, MOM_LONG) : mom24;
  if (mom36 < 0.012 * hurdleMult) return false;

  const hi36 = getRollingHigh(st, RANGE_LOOKBACK);
  if (hi36 > 0 && closeNum < hi36 * 0.994) return false;

  // Directional smoothness (Efficiency Ratio): filters out choppy oscillations.
  const er24 = getEfficiencyRatio(st, MOM_MED);
  if (er24 < 0.28) return false;

  // Fee-adjusted momentum & volatility-normalized Z-score breakout hurdle.
  const vol = Math.sqrt(Math.max(st.ewmaVar, 1e-8));
  const z12 = mom12 / (vol * Math.sqrt(MOM_SHORT));
  const z24 = mom24 / (vol * Math.sqrt(MOM_MED));

  if (mom12 < cfg.hurdle12 * hurdleMult || mom24 < cfg.hurdle24 * hurdleMult) return false;
  if (z12 < cfg.zHurdle * hurdleMult || z24 < cfg.zHurdle * 0.90 * hurdleMult) return false;

  // Lag-1 microstructure guard: avoid entering into a red reversal candle or extreme blow-off spike.
  if (st.lastRet < -0.003 || st.lastRet > 0.025) return false;

  return true;
}

function strategyDecide(asset: string, closeBig: bigint, closeNum: number): Decision {
  const st = updateIndicators(asset, closeNum);
  checkCircuitBreaker();

  const heldQ = qty.get(asset) ?? 0n;
  const cfg = getConfig(asset);
  const breadth = computeBreadth();

  // 1. Portfolio circuit breaker: flatten all open positions to BTC.
  if (cbFlattenMode && heldQ > 0n) {
    st.cooldownUntil = Math.max(st.cooldownUntil, stepIdx + ASSET_COOLDOWN_BARS);
    return trySell(asset, 100, closeBig);
  }

  // 2. Manage open position.
  if (heldQ > 0n) {
    const heldBars = st.entryStep >= 0 ? stepIdx - st.entryStep : 0;

    // Guaranteed-minimum-trade low-risk exit after 1 bar.
    if (st.isMinTradePos) {
      if (heldBars >= 1) {
        return trySell(asset, 100, closeBig);
      }
      return { action: 'hold' };
    }

    // Hard initial stop-loss from entry price (overrides min hold).
    const entryLoss = st.entryPrice > 0 ? (st.entryPrice - closeNum) / st.entryPrice : 0;
    if (entryLoss >= cfg.hardStop) {
      st.cooldownUntil = Math.max(st.cooldownUntil, stepIdx + ASSET_COOLDOWN_BARS);
      return trySell(asset, 100, closeBig);
    }

    // Per-position trailing stop from peak close (tightens after +5% gain).
    const gainFromEntry = st.entryPrice > 0 ? (st.peakClose - st.entryPrice) / st.entryPrice : 0;
    const activeTrail = gainFromEntry >= 0.05 ? cfg.tightTrail : cfg.trailStop;
    const trailDrop = st.peakClose > 0 ? (st.peakClose - closeNum) / st.peakClose : 0;
    if (trailDrop >= activeTrail) {
      st.cooldownUntil = Math.max(st.cooldownUntil, stepIdx + ASSET_COOLDOWN_BARS);
      return trySell(asset, 100, closeBig);
    }

    // Decisive trend breakdown after minimum hold period.
    const m12 = getMomentum(st, MOM_SHORT);
    if (heldBars >= MIN_HOLD_BARS && st.emaFast < st.emaSlow && closeNum < st.emaMid && m12 < -0.005 && breadth.posCount <= 1) {
      st.cooldownUntil = Math.max(st.cooldownUntil, stepIdx + 8);
      return trySell(asset, 100, closeBig);
    }

    return { action: 'hold' };
  }

  // 3. No entries at the very end of the window.
  if (stepIdx > LAST_SAFE_ENTRY_STEP) return { action: 'hold' };

  // 4. Primary High-Conviction Breakout Entry (checked before min-trade fallback).
  if (isStrongBreakout(asset, st, closeNum, breadth)) {
    const vol = Math.sqrt(Math.max(st.ewmaVar, 1e-8));
    const targetPct = computeTargetPct(asset, vol, breadth.posCount);
    return tryBuy(asset, targetPct, closeBig, false);
  }

  // 5. Guaranteed Minimum Trade Guard (fires only if no strong signal has traded by step 240).
  if (filledTrades === 0 && !hasPendingBuy() && stepIdx >= MIN_TRADE_STEP) {
    const targetAsset = pickBestMinTradeAsset();
    if (asset === targetAsset) {
      return tryBuy(asset, MIN_PCT, closeBig, true);
    }
  }

  return { action: 'hold' };
}

function decide(line: string): string {
  let msg: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    msg = JSON.parse(line);
  } catch {
    return HOLD_JSON;
  }
  if (msg === null || typeof msg !== 'object') return HOLD_JSON;
  const { asset, t, open, close } = msg;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^(0|[1-9][0-9]{0,19})$/.test(open) ||
    !/^(0|[1-9][0-9]{0,19})$/.test(close)
  ) {
    return HOLD_JSON;
  }

  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  if (openBig <= 0n || closeBig <= 0n) return HOLD_JSON;

  if (!qty.has(asset)) qty.set(asset, 0n);

  advanceStepIfNeeded(t as number);
  settlePrevOrderForAsset(asset, openBig);
  latest.set(asset, closeBig);

  const closeNum = Number(closeBig) / 1e12;
  const d = strategyDecide(asset, closeBig, closeNum);
  if (d.action === 'hold') return HOLD_JSON;
  return `{"action":"${d.action}","pct":${d.pct}}\n`;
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
  const out = decide(line);
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
