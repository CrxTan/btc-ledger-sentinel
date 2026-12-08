// BTC Ledger Bot (agent-fun/btc-ledger/v1)
// Baseline v1: Exact BigInt pBTC Ledger Tracker + Medium-Horizon Momentum & Volatility-Breakout Strategy.
// Node 22 erasable TypeScript, zero external dependencies, deterministic, no network.

const PBTC_PER_BTC = 10n ** 12n;
const START_PBTC = PBTC_PER_BTC;
const QTY_PER_UNIT = 10n ** 12n;
const FEE_BPS = 30n;
const BPS = 10_000n;
const STEP_MS = 15 * 60_000;
const MIN_PCT = 20;
const MAX_PCT = 100;

const HOLD_JSON = '{"action":"hold"}\n';

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  /** Spend in pBTC for buy, quantity in 1e-12 units for sell. */
  amount: bigint;
}

interface AssetState {
  closes: number[];
  rets: number[];
  emaFast: number;
  emaSlow: number;
  ewmaVar: number;
  peakClose: number;
  entryStep: number;
  entryPrice: number;
  lastStepSeen: number;
}

type Decision = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };

const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;

// Exact ledger mirror state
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

// Equity / drawdown tracking
let peakEquity: bigint = START_PBTC;

// Per-asset indicator state
const states = new Map<string, AssetState>();

function getAssetState(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    s = {
      closes: [],
      rets: [],
      emaFast: 0,
      emaSlow: 0,
      ewmaVar: 0,
      peakClose: 0,
      entryStep: -1,
      entryPrice: 0,
      lastStepSeen: -1,
    };
    states.set(asset, s);
  }
  return s;
}

/**
 * Exact equity E as defined by LedgerEngine, accounting for any orders from the previous step
 * that already filled at the start of the current step (using latest close as proxy until
 * that asset's candle arrives in the current step).
 */
function estimateEquity(): bigint {
  let e = btc;
  for (const [a, q] of qty) {
    if (q > 0n) {
      const p = latest.get(a);
      if (p !== undefined) e += valueOf(q, p);
    }
  }
  // Adjust for unsettled previous-step orders whose asset line has not arrived yet in this step.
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

/**
 * Safe spendable BTC right now, never exceeding simulator's (btc - waitingBuys).
 * When an unsettled previous-step sell exists for a later asset, we do not count its
 * unconfirmed proceeds to guarantee zero insufficient_btc rejections.
 */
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

  // Any remaining pendingPrev never saw a candle at currStepT -> rejected (no_candle).
  pendingPrev = [];

  // Record end-of-step equity for currStepT (all fills and closes of currStepT are settled).
  const stepEq = estimateEquity();
  if (stepEq > peakEquity) peakEquity = stepEq;

  // Move pendingCurr to pendingPrev only if the next step is contiguous (t === currStepT + STEP_MS).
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
          st.entryStep = -1;
          st.entryPrice = 0;
          st.peakClose = 0;
        }
      }
    }
  }
  pendingPrev = remaining;
}

function tryBuy(asset: string, targetPct: number, closePrice: bigint): Decision {
  const E = estimateEquity();
  if (E <= 0n || closePrice <= 0n) return { action: 'hold' };

  let pct = Math.floor(targetPct);
  if (pct < MIN_PCT) return { action: 'hold' };
  if (pct > MAX_PCT) pct = MAX_PCT;

  const avail = safeAvailableBtc();
  // Compute max affordable pct; keep 1% cushion if any previous-step order is still unsettled.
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

  pendingCurr.push({ asset, side: 'buy', amount: want });
  return { action: 'buy', pct };
}

function trySell(asset: string, targetPct: number, closePrice: bigint): Decision {
  const heldQ = qty.get(asset) ?? 0n;
  if (heldQ <= 0n || closePrice <= 0n) return { action: 'hold' };

  const E = estimateEquity();
  if (E <= 0n) return { action: 'hold' };

  const posVal = valueOf(heldQ, closePrice);
  let pct = Math.floor(targetPct);
  // If position has shrunk below 20% of E, or full exit requested, send pct: 100 to close cleanly.
  if (pct >= 100 || posVal * 100n < E * BigInt(MIN_PCT)) {
    pct = MAX_PCT;
  } else if (pct < MIN_PCT) {
    pct = MIN_PCT;
  }

  const want = (E * BigInt(pct)) / 100n;
  const rawQ = (want * QTY_PER_UNIT) / closePrice;
  if (rawQ <= 0n) return { action: 'hold' };

  const sellQ = rawQ >= heldQ ? heldQ : rawQ;
  pendingCurr.push({ asset, side: 'sell', amount: sellQ });
  return { action: 'sell', pct };
}

function updateIndicators(asset: string, closeNum: number): AssetState {
  const st = getAssetState(asset);
  const n = st.closes.length;
  if (n === 0) {
    st.emaFast = closeNum;
    st.emaSlow = closeNum;
    st.ewmaVar = 0.0035 * 0.0035;
  } else {
    const prev = st.closes[n - 1]!;
    const ret = prev > 0 ? (closeNum - prev) / prev : 0;
    st.rets.push(ret);
    const alphaFast = 2 / (8 + 1);
    const alphaSlow = 2 / (24 + 1);
    st.emaFast = alphaFast * closeNum + (1 - alphaFast) * st.emaFast;
    st.emaSlow = alphaSlow * closeNum + (1 - alphaSlow) * st.emaSlow;
    st.ewmaVar = 0.1 * ret * ret + 0.9 * st.ewmaVar;
  }
  st.closes.push(closeNum);
  st.lastStepSeen = stepIdx;
  if ((qty.get(asset) ?? 0n) > 0n && closeNum > st.peakClose) {
    st.peakClose = closeNum;
  }
  return st;
}

// Baseline v1 strategy: medium-horizon momentum + volatility breakout
function strategyDecide(asset: string, closeBig: bigint, closeNum: number): Decision {
  const st = updateIndicators(asset, closeNum);
  const heldQ = qty.get(asset) ?? 0n;
  const n = st.closes.length;

  // Warmup: wait for 12 bars (3 hours)
  if (n < 12) return { action: 'hold' };

  const lookback = 12;
  const basePrice = st.closes[n - 1 - lookback] ?? st.closes[0]!;
  const mom12 = basePrice > 0 ? (closeNum - basePrice) / basePrice : 0;
  const vol = Math.sqrt(Math.max(st.ewmaVar, 1e-8));
  const zBreakout = mom12 / (vol * Math.sqrt(lookback));

  if (heldQ > 0n) {
    // Exit on momentum reversal or trailing drop > 2%
    const trailDrop = st.peakClose > 0 ? (st.peakClose - closeNum) / st.peakClose : 0;
    if (st.emaFast < st.emaSlow || trailDrop > 0.02) {
      return trySell(asset, 100, closeBig);
    }
    return { action: 'hold' };
  }

  // Entry on positive EMA alignment + volatility-normalized breakout > 1.5 sigma + fee hurdle
  if (st.emaFast > st.emaSlow && zBreakout > 1.5 && mom12 > 0.009) {
    return tryBuy(asset, 33, closeBig);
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
