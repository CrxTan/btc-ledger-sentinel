# BTC Ledger Trading Strategy

## 1. Objective & Structural Insight

The competition ranks entries on `agent-fun/btc-ledger/v1` by:

$$\text{Score} = \left\lfloor F \times (1 - D) \right\rfloor \quad (\text{in pBTC, } 10^{-12}\text{ BTC})$$

where $F$ is final BTC balance after closing all open positions at the end of the 72-hour window (288 $\times$ 15-minute candles), $D = \max_t \frac{\text{peak}_t - e_t}{\text{peak}_t}$ is the worst peak-to-trough equity drawdown, and every filled trade pays a 0.3% fee (0.6% round-trip) with a minimum order size of 20% of equity and a minimum bar of at least 1 filled trade.

Because $1 - D$ multiplicatively penalizes final BTC even if equity later recovers, and because 0.6% round-trip fees rapidly erode high-frequency trading, the strategy is built around **selective multi-horizon trend capture with strict risk-off capital preservation**.

### Empirical Findings from the Practice Dataset (288 $\times$ 15m Candles)
- **Volatility Hierarchy:** Realized 15-minute close-to-close volatility rises sharply across the universe: `ETH/BTC` (0.307%, max DD 1.81%) < `SOL/BTC` (0.366%, max DD 3.60%) < `RAY/BTC` (0.456%, max DD 4.73%).
- **Microstructure & Autocorrelation:** Short-term 1-bar autocorrelation is negative for `ETH/BTC` (-0.128) and `SOL/BTC` (-0.162), explaining why 1-candle momentum suffers severe whipsaw and fee drag (21.2% drawdown). Medium-horizon momentum (12–24 bars = 3–6 hours) turns meaningfully positive (`+0.218` to `+0.229` for `ETH/BTC`, `+0.130` to `+0.157` for `SOL/BTC`).
- **Cross-Asset Synchrony:** Contemporaneous correlations are high (`ETH–SOL` 0.782, `SOL–RAY` 0.601, `ETH–RAY` 0.486). Genuine BTC-dominance shifts lift multiple assets together, whereas isolated single-asset spikes during sideways regimes mean-revert.
- **High/Low Envelope:** Because BTC-quoted `high` and `low` are constructed as worst-case cross-pool ratio bounds (`asset_high / btc_low` and `asset_low / btc_high`), the strategy measures volatility exclusively from close-to-close returns via winsorized EWMA variance.

---

## 2. Exact Integer Ledger Mirror (`BigInt` in pBTC)

`main.ts` maintains an exact internal mirror of `LedgerEngine` using `BigInt` (`1 BTC = 10^12 pBTC`, `1 unit = 10^12` base quantity units, fee factor `9970 / 10000`):

1. **Balance & Pending Order Tracking:** Tracks exact `btc` balance, per-asset `qty`, `latest` close prices, `pendingPrev` (orders placed on `t - 15m` settling as each asset's `open` arrives at step `t`), and `pendingCurr` (orders placed during step `t`).
2. **Cross-Asset BTC Reservation:** When ordering across `ETH -> SOL -> RAY` within the same 15-minute step, `safeAvailableBtc()` subtracts all pending buy spends from `btc` and conservatively excludes unconfirmed proceeds of unsettled previous-step sells, preventing `insufficient_btc` rejections (0 rejections across all practice and synthetic stress tests).
3. **Missing-Candle Gap Handling:** If a full BTC step is skipped (`t > currStepT + STEP_MS`), all pending orders from the prior step are discarded (`no_candle`). If an individual asset misses a step, its unsettled `pendingPrev` order is discarded when the next step begins.
4. **Clean Position Closing:** Whenever an exit is triggered—or whenever a position has shrunk below the 20% minimum trade size (`value(qty, close) * 100 < E * 20`)—the bot sends `{"action":"sell","pct":100}` so the simulator closes the entire remaining quantity cleanly with zero dust.
5. **Strict Wire Format:** Every stdin line yields exactly one strict JSON line (`{"action":"hold"}`, `{"action":"buy","pct":N}`, or `{"action":"sell","pct":N}` with integer $N \in [20, 100]$), with malformed or zero-price inputs safely answered as `hold`.

---

## 3. Trading Algorithm & Risk Controls

### A. Multi-Horizon Regime & Breadth Filter (Risk-Off Protection)
Entries are allowed only during broad alt-vs-BTC strength:
- **3-EMA Bullish Alignment:** `close > EMA(10) > EMA(20) > EMA(40)` (2.5h / 5h / 10h).
- **Cross-Asset Breadth:** At least **2 of 3 assets** (`ETH`, `SOL`, `RAY`) must show positive trend alignment (`EMA(10) > EMA(40)`, `close > EMA(20)`, 3h return > 0.4%, 6h return > 0.5%), including at least one major (`ETH` or `SOL`), with positive universe average momentum (`avgMom12 >= 0.7%`, `avgMom24 >= 1.0%`).
- **High-Volatility Gate for `RAY`:** `RAY/BTC` requires full **3/3 breadth confirmation** and strong major momentum (`avgMajorMom12 >= 1.0%`), preventing isolated small-cap fakeouts.
- When breadth fails (bear or choppy regimes), the bot remains 100% in BTC to lock drawdown near 0%.

### B. Fee-Adjusted Breakout Hurdle & Minimum Hold Period
- **Multi-Horizon Return & Volatility Z-Score:** Requires 3h return $\ge$ `1.2%` (`ETH`), `1.5%` (`SOL`), `2.1%` (`RAY`); 6h return $\ge$ `1.6%` / `2.0%` / `2.6%`; 9h return $\ge$ `1.2%`; and volatility-normalized Z-scores `z12 >= 1.75–1.95` and `z24 >= 0.9 * zHurdle`.
- **9-Hour Breakout High & Efficiency Ratio:** Price must trade within 0.6% of its 9-hour rolling high (`36` bars) with Kaufman Efficiency Ratio `ER(24) >= 0.28`, filtering out range chop and bear-market dead-cat bounces.
- **Lag-1 Microstructure Guard:** Rejects entries directly on a red reversal bar (`ret < -0.3%`) or an extreme blow-off spike (`ret > +2.5%`).
- **Minimum Hold Period:** Once filled, soft trend exits are suppressed for `8` bars (2 hours) to prevent 0.6% fee churn; hard stops, trailing stops, and the portfolio circuit breaker always remain active.

### C. Asymmetric Sizing, Trailing Stops, Circuit Breaker & Adaptive Risk Budget
- **Asymmetric Volatility-Aware Allocation:** Base target weights reflect structural risk (`ETH: 50%` [40–60%], `SOL: 32%` [26–42%], `RAY: 20%` [20–25%]), scaled inversely by realized EWMA volatility and trimmed by 10% when breadth is 2/3 rather than 3/3.
- **Per-Position Hard & Trailing Stops:**
  - Initial hard stop from fill open: `1.8%` (`ETH`), `2.0%` (`SOL`), `2.2%` (`RAY`).
  - Trailing stop from peak close: `2.2%` (`ETH`), `2.4%` (`SOL`), `2.5%` (`RAY`), tightening to `1.8%` / `2.0%` / `2.0%` once unrealized profit exceeds `+5%`.
  - Per-asset stop-out triggers a 16-bar (4-hour) re-entry cooldown.
- **Portfolio Circuit Breaker:** If live equity drops more than **2.0%** from the active cycle's peak equity while holding positions, the bot flattens all positions (`sell pct: 100`) and enforces an 18-bar (4.5-hour) cooldown, resetting the cycle peak once flat to prevent stale-peak re-trigger loops.
- **Adaptive Stop-Out Risk Budget:** After a losing exit or circuit-breaker trip, subsequent entries require stricter conviction (+12% to +25% higher hurdles and 3/3 breadth in defensive mode) and smaller position sizing (0.72x–0.85x), capping worst-case drawdown during hostile choppy windows.

### D. Guaranteed Minimum Trade Guard
If no normal breakout trade has filled by step `240` (hour 60 of 72), and no primary breakout fires on the current step, the bot executes one low-risk 20% entry in the strongest low-volatility major (`ETH` or `SOL`), exiting after 1 candle. Because the guard checks `filledTrades === 0`, it automatically retries if a missing candle causes a `no_candle` rejection, ensuring compliance with the minimum-trade rule (`trades >= 1`) with ~0.12% fee impact.

---

## 4. Verification Summary

- **Determinism & Performance:** Byte-for-byte identical across repeated executions (~180 ms total runtime for 864 lines, zero external dependencies, zero stderr, well within the 300 s / 512 MB sandbox budget).
- **Practice Window (`grade-local`):** `score = 1,007,799,756,443 pBTC` (`1.00780 BTC`), `final BTC = 1.02178 BTC`, `worst drawdown = 1.37%` (`13,683 ppm`), `5 trades`, `0 rejected`, `0.53%` total fees.
- **15-Regime Synthetic & Bootstrap Stress Test:** Tested across inverted bear crashes (`0.9956 BTC`, 0.24% DD), time-reversed crash-to-chop (`0.9969 BTC`, 0.16% DD), high-vol whipsaws (`0.9973 BTC`, 0.14% DD), V-top pump-and-dumps (`1.0628 BTC`, 1.55% DD), crash-to-V-recoveries (`1.0540 BTC`, 1.66% DD), late breakouts (`1.0263 BTC`), missing-candle streams (2% random gaps + BTC gaps), and adversarial malformed/zero-price inputs, achieving `0` rejected decisions and `trades >= 1` in 100% of regimes.
