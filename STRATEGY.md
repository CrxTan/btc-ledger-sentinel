# BTC Ledger Strategy

## Baseline v1 (Momentum + Volatility Breakout)

- **Exact Integer Ledger Mirror:** Tracks BTC balance (`pBTC`, $10^{12}$ scaling), asset positions (`10^-12` units), pending buys/sells across `ETH -> SOL -> RAY`, and 0.3% fee floor math using `BigInt` to match the simulator's `LedgerEngine`.
- **Entry Signal:** 12-bar (3-hour) return exceeding both a 1.5-sigma EWMA volatility breakout threshold and a 0.9% fee hurdle, with fast EMA (8) above slow EMA (24).
- **Exit Signal:** Fast EMA crossing below slow EMA, or a 2% trailing stop from peak close.
- **Sizing:** 33% of total holdings per asset, automatically capped to available BTC and closing small positions (<20% of equity) cleanly with `pct: 100`.
