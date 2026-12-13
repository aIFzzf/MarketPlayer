# Paper trading and walk-forward verification

The paper engine has no broker execution dependencies and only writes to `paper_accounts`.
Run the normal migration runner to apply `012_paper_trading.sql` before using the API.
Each PostgreSQL mutation locks the authenticated user's paper row in a transaction;
reset replaces that user's account and clears its positions, ledger and drawdown history.
Regression runs always use temporary in-memory accounts and never reset saved paper accounts.

## Authenticated HTTP API

Use a trading Bearer JWT, as for the existing quant backtest routes. Requests reject
unknown fields, including caller-supplied `userId`; ownership comes from the JWT.

- `GET /api/trade/paper/summary` creates an account if absent and returns cash, equity,
  realized/unrealized PnL, positions, peak equity, maximum drawdown and the trade ledger.
- `POST /api/trade/paper/reset` accepts
  `{"initialCapital":100000,"commissionBps":5,"slippageBps":5}` (all fields optional).
- `POST /api/trade/paper/order` accepts
  `{"symbol":"AAPL","market":"us","side":"buy","quantity":10,"price":100,"stopLossPct":5,"takeProfitPct":10}`.
  It returns HTTP 201 with `{ "trade": ... }`. Sell orders use the same shape without
  SL/TP fields. Price is an explicit simulated reference price, not a live quote.
- `POST /api/trade/quant/regression` accepts `{}` for ten rounds over AAPL, SPY,
  700.HK, 3033.HK and GC=F with all six strategy presets. Optional fields include
  `rounds` (1–50), `inSampleBars` (120–2000), `initialCapital`, `commissionBps`,
  `slippageBps`, `stopLossPct`, `takeProfitPct`, `strategies`, `fetchMarketData`, and
  `symbols: [{symbol, market, candlesticks?: [...] }]`. Gold uses market `commodity`.
  Each candle contains Unix-second `timestamp`, positive `open/high/low/close`, and
  nonnegative `volume`; provide chronological, strictly increasing timestamps.
  Explicit history must have at least `inSampleBars + 2 * rounds` bars.

## Accounting and protection semantics

Accounts are long-only and unlevered, with fractional units in a single denomination.
Buys fill at reference price × (1 + slippage), sells at reference price × (1 − slippage).
Commission applies to each fill's notional. Position `averageCost` is the weighted
fill price excluding fees; `costBasis` includes entry commissions. Partial sells
release proportional cost basis. Unrealized PnL uses the latest explicit mark minus
remaining cost basis; realized PnL also deducts exit fees. Summary does not fetch prices.

`PaperTrader.markToMarket(userId, marks)` updates marks; `processBar` applies SL/TP and
marks remaining positions at the close. These are explicit engine methods: submitting
an API order does not start a price watcher. SL/TP levels are percentages of average
fill price. Adding to a position recalculates that average and retains existing
protection percentages unless the new buy supplies replacements. Gaps fill at the
open; when both intrabar levels are touched, stop loss wins. Slippage and commission
also apply to protective fills. Drawdown samples fill and close equity, retaining the
largest decline from a prior peak until reset.

## Offline report and supplied history

```sh
npm run build
node dist/scripts/quant-regression.js > /tmp/quant-regression-report.txt
# Or run directly from TypeScript:
npx ts-node src/scripts/quant-regression.ts
# Optional public Yahoo historical data, with synthetic fallback:
node dist/scripts/quant-regression.js --live
```

The CLI runs without application credentials, PostgreSQL or Redis. `--live`
fetches public Yahoo historical candles with an eight-second timeout per symbol.
Unavailable, malformed
or insufficient fetched history falls back to deterministic synthetic candles, with
warnings and `dataSource` labels. Invalid explicitly supplied candles fail the run.
Results contain a JSON report followed by a Markdown summary.

Programmatic usage:

```ts
const engine = new PaperTrader(); // in-memory, no database or provider I/O
await engine.reset('offline', { initialCapital: 100000 });
const report = await runQuantAutoRegression({
  rounds: 10,
  symbols: [{ symbol: 'AAPL', market: 'us', candlesticks: history }],
  strategies: ['ema_cross', 'macd_rsi_or'],
});
```

An optional programmatic `fetchCandlesticks(symbol, market)` callback can provide real
or fixture history without the public market-data fetcher.

## Window and metric definitions

The first `inSampleBars` candles warm up causal indicators. Remaining candles are
partitioned into the requested number of chronological, non-overlapping test slices;
any remainder is distributed across those slices. Each round uses a rolling lookback
of exactly `inSampleBars`, fresh capital, and a separate paper engine for each preset.
Presets are fixed: in-sample data warms indicators and does not fit parameters.
Signals from a close execute at the next open, including the final in-sample close.
Positions still open at the end of a test slice liquidate at its final close.

The engine checks cash/equity/realized-PnL conservation for every completed round.
Returns include commissions and slippage. Benchmark return is gross buy-and-hold
from the first test open to final test close; alpha is strategy return minus that
benchmark. Sharpe uses daily equity returns, sample deviation, zero risk-free rate
and 252 periods (365 for crypto), returning zero for constant returns. Win rate uses
profitable sell fills; no closed trades gives zero. `totalPaperTrades` counts both
buy and sell fills. Aggregate averages weight each symbol/strategy/round equally.
Best strategy per market is a retrospective ranking by average out-of-sample alpha.

These are independent simulations, not a combined multicurrency portfolio. GC=F is
modeled as fractional spot-equivalent units; futures multipliers, margin, expiry,
FX conversions, exchange lot sizes and market calendars are not modeled. Synthetic
results verify execution and accounting behavior; they do not establish performance
on historical markets.
