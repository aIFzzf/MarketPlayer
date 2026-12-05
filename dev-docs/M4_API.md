# M4 trading API — R2 API, auth and MCP alignment

## Authentication and legacy user routes

- `POST /api/auth/token`: body `{discordUserId, discordUsername?}`. Existing active
  users receive a user JWT; the configured `ADMIN_DISCORD_USER_ID` receives an admin
  JWT. Only that admin is automatically provisioned/reactivated. An atomic upsert
  prevents duplicate records on concurrent admin logins and preserves existing
  usernames. Unknown/inactive non-admin users return 403; malformed input returns 400.
- `POST /api/admin/token`: the same exchange, restricted to the configured admin.
  Both endpoints return `{token, expiresIn, userId, role}`, using the database UUID
  as `userId`. They retain the existing internal Discord-identity trust model;
  they do not perform Discord OAuth identity verification.
- `GET /api/auth/me`: requires trading auth and returns `{userId, role}` after
  resolving the active database user.
- `GET /api/users/:discordUserId` and `/api/users/:userId/signals|orders|positions`:
  require trading auth. Owners and admins may read the resource; a different
  non-admin user receives 404. `:userId` is the database UUID.

All `/api/market/*`, `/api/trade/*`, `/api/account/*`, and `/api/rules/*` routes require `Authorization: Bearer <JWT>`.
JWTs use the existing `JWT_SECRET` and carry a database `userId`. Legacy Discord
snowflake IDs are resolved to the active user's database ID. UUID identities are
also checked for an active user on every trading-authenticated request/connection.
Trading resources
are scoped to that user, including for admin tokens.

- `GET /api/market/candlesticks?symbol=AAPL&market=us&timeframe=1d`: returns
  `symbol`, `market`, `timeframe`, `candlesticks`, optional `quote`, `changePct`,
  `macd: {series, latest}`, `chipDistribution`, `rsi`, `ma`, `bollinger`, and
  `technicalSignal` (see G2 contract below). Timeframes: `1d`, `1w`, `1m`.
- `POST /api/market/analyze`: JSON body `{symbol, market, timeframe?: "1d"|"1w"|"1m",
  includeAi?: boolean}`; defaults to `timeframe: "1d"`, `includeAi: false`. Returns
  the full shared market-analysis result plus `aiSynthesis`. Requires trading auth,
  validates the symbol against its market, returns a canonical symbol, and uses
  `Cache-Control: no-store`. Invalid bodies/symbols return 400. This endpoint only
  analyzes; it does not persist a trading signal or submit an order.
- `GET /api/market/quote?symbol=AAPL&market=us`: quote fields plus `changePct`;
  returns 503 when a quote is unavailable.
- `GET /api/market/benchmarks`: returns an array of eight snapshots in stable order:
  SPX (S&P 500), IXIC (NASDAQ), HSI (Hang Seng), SSE (SSE Composite), GOLD,
  WTI (WTI Oil), SILVER, BTC. Each entry has `{id, name, symbol, market, quote,
  changePct}`. `quote` uses the quote endpoint's fields; `changePct` is relative
  to previous close. An unavailable member retains its metadata with `quote: null`
  and `changePct: null`; other members remain available. Requires trading auth.
- `GET /api/trade/overview`: `accountSnapshot` (forced refresh), recent `signals`,
  `deliveries`, `orders` (up to 50 each), active `protections`, and `recentNews`
  (the latest 30 `news_items`, newest `created_at` first). News is shared; trading
  activity is owner-scoped. Orders include the full persisted record, including
  `deepLink`, `orderRole`, `ocoGroupId`, `executedPrice`, and `filledQuantity`
  (nullable/absent when not applicable).
- `POST /api/trade/orders`: `symbol`, `market`, `direction: buy|sell`, and either
  integer `quantity` or `positionPct`. Percentage quantities round down to board lots.
- `POST /api/trade/deliveries/:id/confirm` and `/adjust`: confirm an unexpired
  pending delivery; `/adjust` requires at least one option below. Both place the
  order immediately and return 201. Adjustments affect this order, not the shared signal.
- `POST /api/trade/deliveries/:id/ignore`: ignores a pending/failed delivery.
- `POST /api/trade/orders/:id/cancel`: requests cancellation of an entry order;
  returns 202 and the broker's current status. Protective legs use the OCO engine.
- `POST /api/trade/protections/:id/close`: closes an active protection using the
  engine's cancel-stop-before-exit barrier; returns 202.

Market quote and candlestick endpoints accept `market=us|hk|a|btc|index|commodity`.
Order placement remains restricted to `us|hk|a|btc`. Equity data tries Longbridge
first, then Yahoo Finance v8 chart data when Longbridge is empty or unavailable
(including cold start or missing credentials). BTC, indices and commodities use
Yahoo directly. Redis caches successful quotes for 5 seconds and daily/weekly/monthly
bars for 60/300/900 seconds; empty results are not cached. Cache failures still
allow live reads. Provider timestamps are Unix seconds; Yahoo data may be delayed.

Supported symbol examples:

| Market | Symbols (Yahoo mapping where different) |
| --- | --- |
| `us` | `AAPL`, `AAPL.US`, `US.AAPL` → `AAPL` |
| `hk` | `700.HK`, `HK.00700` → `0700.HK` |
| `a` | `600519.SH` → `600519.SS`; `000001.SZ` → `000001.SZ` |
| `btc` | `BTC`, `BTC-USD` → `BTC-USD` |
| `index` | `^GSPC`, `^IXIC`, `^DJI`, `^HSI`, `000001.SS` |
| `commodity` | `GC=F` (Gold), `SI=F` (Silver), `CL=F` (WTI), `BZ=F` (Brent), `HG=F` (Copper) |

URL-encode symbols in query strings (for example `^GSPC` as `%5EGSPC`).
Quote `symbol` uses the service's canonical identity (`AAPL.US`, `700.HK`,
`600519.SH`, `BTC-USD`); Yahoo exchange mappings are internal. SSE index
`000001.SS` remains distinct from Shenzhen stock `000001.SZ`.
Public history requests map `1d` to Yahoo `interval=1d&range=1y`, `1w` to
`interval=1wk&range=3y`, and `1m` to `interval=1mo&range=10y`.
Index/commodity/BTC analysis uses volume weighting when circulating shares are
unavailable. Histories containing non-positive prices (such as WTI in April 2020)
retain their real bars and MACD, with an empty `chipDistribution` and
`unavailableReason: "non_positive_prices"` inside that object: the stock chip-cost
model requires positive prices. Yahoo HTTP requests have an 8-second timeout; provider errors return
unavailable data rather than fabricated prices.

Order/confirmation options: `entryPrice`, `positionPct`, `quantity`,
`stopLossPrice`, `takeProfitPrice`, `stopLossPct`, `takeProfitPct`,
`trailingStopPct`, `overrideWarning`. Prices must be positive; protection
percentages are positive numbers below 100. Absolute protection prices take
precedence over percentages and are converted relative to the entry reference;
the existing engine rebases these levels to the actual fill. Automatic protection
requires Longbridge Mode A with cold start disabled.

Validation failures return 400; missing/invalid authentication 401; inaccessible
resources 404; expired/already handled deliveries, risk blocks, and state conflicts
409; broker rejection 502. A warning risk check requires `overrideWarning: true`;
a blocked check cannot be overridden. Existing delivery orders are never blindly
resubmitted, including ambiguous or failed broker submissions.

## G4a risk management and trading rules

`GET /api/account/risk` returns only the authenticated user's risk settings and
effective `riskLimits: {singlePositionLimit, totalPositionLimit, singleOrderLimit}`.
`PUT /api/account/risk` accepts a nonempty partial object with these camelCase fields:

| Field | Accepted values |
| --- | --- |
| `riskPreference` | `conservative`, `balanced`, `aggressive` |
| `customSinglePositionLimit`, `customTotalPositionLimit`, `customSingleOrderLimit` | Numbers from 0 to 100, or `null` to restore preference defaults |
| `dailySignalLimit` | Integer from 0 to 10000 |
| `maxDailyLossPct` | Positive number up to 100, or `null` to disable |
| `defaultStopLossPct`, `defaultTakeProfitPct` | Positive numbers below 100, or `null` to clear |
| `maxOpenPositions` | Integer from 1 to 10000, or `null` to disable |

Omitted settings retain their values. Unknown fields, invalid values and empty
updates return 400. Responses use `Cache-Control: no-store`; users cannot select
another account through the body or URL. Nullable settings default to `null`.

The shared RiskEngine blocks entries into a new symbol when the distinct nonzero
holdings count is already at `maxOpenPositions`. It includes broker holdings and
manual holdings updated within 24 hours, normalizes symbol aliases and counts each
market/symbol once. Adding to an existing symbol remains subject to the other
exposure/cash checks. Optional `RiskCheckInput.dailyLossPct` (or
`AccountSnapshot.dailyLossPct`) is a positive percentage loss for today; reaching
or exceeding `maxDailyLossPct` blocks the check. If daily P&L is unavailable, this
check is skipped. Existing broker adapters do not calculate daily P&L from lifetime
unrealized P&L; callers/providers must supply the daily value explicitly.

All rules endpoints require active `requireTradingAuth` and scope every lookup,
mutation and evaluation to the JWT user, including admin JWTs. Inaccessible rules
return 404; invalid UUIDs or request bodies return 400.

| Endpoint | Behavior |
| --- | --- |
| `GET /api/rules` | Array of the user's rules, newest first |
| `POST /api/rules` | Create a rule, returning 201 |
| `GET /api/rules/:id` | Read one owned rule |
| `PUT /api/rules/:id` | Nonempty partial update; validates the resulting rule |
| `DELETE /api/rules/:id` | Delete one owned rule, returning 204 |
| `POST /api/rules/:id/evaluate` | Evaluate one rule using `getMarketAnalysis(symbol, market, '1d')` |
| `POST /api/rules/evaluate-all` | Evaluate the user's rules sequentially, returning `{results: [...]}`; one failure does not stop later rules |

Create body example (JSON responses also use camelCase):

```json
{
  "name": "AAPL dip", "symbol": "AAPL", "market": "us",
  "conditionType": "rsi_oversold", "conditionParams": {"threshold": 30},
  "actionType": "auto_order", "direction": "buy", "positionPct": 5,
  "stopLossPct": 3, "takeProfitPct": 8, "trailingStopPct": 2,
  "dryRun": true, "enabled": true
}
```

`name`, `symbol`, `market` and `conditionType` are required. Symbols normalize to
the same canonical identities as market data. Markets are `us|hk|a|btc`.
Defaults: `conditionParams: {}`, `actionType: signal_only`, `direction: buy`,
`positionPct: 10`, `dryRun: true`, `enabled: true`. Position percentage is positive
and at most 100. Optional SL/TP/trailing percentages are positive and below 100,
or `null`. A rule's SL/TP overrides the user's defaults; omitted/null SL/TP falls
back to `defaultStopLossPct`/`defaultTakeProfitPct`. Trailing stop is rule-specific.

| `conditionType` | Match and parameters |
| --- | --- |
| `macd_golden_cross`, `macd_death_cross` | Latest MACD `crossSignal` is `golden` or `death`; empty params |
| `rsi_oversold`, `rsi_overbought` | Latest RSI <= threshold (default 30) or >= threshold (default 70); optional `threshold` from 0 to 100 |
| `price_above`, `price_below` | Quote price (daily close fallback) strictly > or < required positive `price` (alias: `threshold`) |
| `tech_score_above` | Nonempty history and technical score strictly > optional `threshold` (alias: `score`), default 65; range 0 to 100 |
| `boll_lower_touch`, `boll_upper_touch` | Latest daily close <= lower band or >= upper band; empty params |

Missing indicators do not match. Parameters for unrelated conditions, ambiguous
aliases and unknown parameters are rejected. The evaluator also validates stored
rules before allowing an order.

A match atomically claims `lastTriggeredAt` in PostgreSQL. Another evaluation
cannot trigger the same rule for 15 minutes; the boundary at exactly 15 minutes
is eligible again. Concurrent edits invalidate a pending claim. Disabled rules
and unmatched conditions do not consume cooldown. Clients cannot set/reset
`lastTriggeredAt`. The claim survives downstream errors, including ambiguous broker
responses, to avoid immediate duplicate submissions.

`dryRun: true` or `actionType: signal_only` saves a signal and an informational
`ignored` delivery, emits a private `signal` event and dispatches a notification
through the user's enabled channels/preferences. These deliveries cannot be
confirmed as orders. A dry run is labeled `[模拟]`. Only `dryRun: false` together
with `actionType: auto_order` calls `placeDirectOrder`, with rule sizing and all
protection fields. It uses the shared account refresh, risk, lot sizing, broker
mode and protection lifecycle. Risk warnings/blocks return 409; rules never
automatically override warnings. Broker rejection returns 502.

Evaluation results include `{ruleId, matched, status, signalId?, orderId?}`.
Statuses: `disabled`, `cooldown`, `not_matched`, `changed` (lost conditional claim),
`signal_created`, `order_placed`. Batch evaluation additionally returns `failed`
and a sanitized `error` per failed rule. Evaluation is explicitly requested through
these endpoints; G4a does not install a background rule-evaluation schedule.

## G3 account management

All account endpoints require `requireTradingAuth`. The JWT's resolved database
user ID scopes every read and write, including admin requests. Responses use
`Cache-Control: no-store`. No credential, ciphertext, raw SDK error, or submitted
secret is returned in an account response.

- `GET /api/account/broker`: returns Longbridge status
  `{connected, source, maskedAppKey, orderMode, lastConnectedAt}`.
  `source` is `user` for an active binding, `env` for complete environment
  credentials, or `none`. `connected` indicates a configured binding, not a fresh
  connectivity probe; saved bindings were verified at `lastConnectedAt`.
  `maskedAppKey` exposes only the final four characters (keys of four or fewer
  characters are fully masked), or is null. `lastConnectedAt` is an ISO timestamp
  for saved bindings, otherwise null. `orderMode` is the effective mode.
- `POST /api/account/broker/longbridge`: accepts
  `{appKey, appSecret, accessToken, orderMode?: "A"|"B"|"C"}`. Unknown fields are
  rejected. Credentials must be non-empty strings; whitespace is trimmed. The
  default mode is `B`; explicitly send `A` for automatic trading.
  Before saving, creates a temporary TradeContext, reads live `accountBalance()`
  and `stockPositions()`, and builds a valued snapshot (using the supplied
  credentials for missing quotes and currency-specific NAV for conversion).
  Failure leaves the previous binding intact. Success atomically upserts the
  encrypted credential JSON, reactivates the binding, sets `lastConnectedAt`,
  invalidates the user's trade context and position cache, and refreshes shared
  quote credentials. Returns HTTP 200 `{brokerStatus, accountSnapshot}` with the
  masked status above and the live Longbridge snapshot.
- `DELETE /api/account/broker/longbridge`: idempotently deactivates only the
  caller's binding, wipes its stored secrets, clears its cached context and
  position snapshot, and refreshes quote credentials. Returns HTTP 200
  `{brokerStatus}`. If environment credentials are configured, the returned
  status becomes `source: "env"` and subsequent requests use that account.
- `GET /api/account/summary`: returns
  `{accountSnapshot, manualPositions, brokerStatus, riskLimits}`. The Longbridge
  snapshot bypasses cached reads; it includes `broker`, `totalAssets`,
  `availableCash`, `positions`, `totalPositionPct`, `fetchedAt`, `source: "live"`,
  and optional `currency`/`unrealizedPnl`. No configured account (or cold start)
  gives an empty zero-valued snapshot; broker errors are not presented as zero
  holdings. Manual positions come only from the caller. `riskLimits` contains
  `singlePositionLimit`, `totalPositionLimit`, and `singleOrderLimit` using the
  user's preference and individual overrides.
- `POST /api/account/manual-positions`: accepts
  `{symbol, market: "us"|"hk"|"a"|"btc", quantity, avgCost?}`. Quantity must be
  finite and positive; fractional quantities are supported. Average cost must
  be finite and non-negative. Both numbers are capped at 999999999999. Symbols
  are validated for the market, normalized (for example `aapl` → `AAPL.US`), and
  limited to 20 characters. Unknown fields are rejected. Upserts by
  `(userId, symbol, market)`, replacing quantity and average cost (omitted cost
  clears it), and returns HTTP 201 with the manual position.
- `DELETE /api/account/manual-positions/:id`: requires a UUID. Deletes only an
  owned position, returns HTTP 204, or 404 for missing/other users' positions.

Invalid bodies/IDs return 400, missing/invalid/inactive authentication returns
401, failed live credential verification or valuation returns 502, and unexpected
storage/summary failures return a sanitized 500.

Trade contexts are cached per user, including concurrent initialization, and
recreated when credentials change. A user binding overrides environment
credentials and `LONGBRIDGE_ORDER_MODE` for submission, cancellation, account
reads, order detail, and protection reconciliation. Corrupt active credentials
fail closed. Without an active binding, trading falls back to `Config.fromEnv()`
and the environment order mode. `COLD_START_MODE` remains a global guard: it
forces effective Mode B and suppresses live account/market reads. Disable it to
use a web-bound Mode A account. Protection creation and polling support user
Mode A even when the global default is B or C.

Shared QuoteContext uses complete environment credentials when available. If
`LONGPORT_ACCESS_TOKEN` is empty, it selects the most recently connected active
Longbridge binding belonging to an active user. This fallback supplies shared
market quotes only; account and order requests always resolve their own user.
Credential replacement/deactivation retires previous quote subscriptions and
resumes existing listeners with the newly selected credential when available.

## G2 stock analysis contract

All shared analysis consumers (candlesticks API, on-demand analysis, indicators
service and MCP) gain these additive fields. Existing MACD/chip fields are unchanged.
Bars and indicator series use chronological Unix-second timestamps.

- `rsi: {series, latest}`: points `{timestamp, value, zone}`. RSI(14) uses the
  arithmetic mean of the first 14 close changes, then Wilder smoothing. Values
  <=30 are `oversold`, >=70 `overbought`, otherwise `neutral`. Flat prices give 50;
  gains only give 100, losses only give 0. Requires 15 bars for the first point.
- `ma: {"20": {series, latest}, "60": {series, latest}, "120": {series, latest}}`:
  simple moving averages; points `{timestamp, value}`. Each starts after its full
  window. `calculateMA` also accepts custom positive integer periods.
- `bollinger: {series, latest}`: points `{timestamp, middle, upper, lower}` with
  SMA(20) +/- 2 population standard deviations. The calculator accepts a custom
  period and non-negative multiplier. Flat windows have equal bands.
- Unwarmed indicator series are empty with `latest: null`; partial windows are
  omitted. No bars gives a neutral/hold signal with null price suggestions.
- `technicalSignal` contains `score` (0..100), `bias: bullish|bearish|neutral`,
  `action: buy|sell|hold`, `confidence` (0..100), `reasons: string[]`,
  `suggestedEntryPrice`, `suggestedStopLossPrice`, `suggestedTakeProfitPrice`,
  `stopLossPct`, `takeProfitPct`, and `chartMarkers`.

The deterministic scorer weights MACD 30, RSI 15, MA 25, Bollinger 10, chips 20.
Each votes from -1 to +1; `score = round(50 + weightedVote / 2)`.
MACD uses crosses or the signs of histogram/DIF; MA uses price relative to available
averages and shorter versus longer average alignment. RSI extremes and band touches
are mean-reversion votes; inside-band price position and neutral RSI contribute
weaker trend votes. Chip votes compare close with estimated cost and profit ratio
with 50%. Flat components vote zero. Missing components contribute zero without
reweighting. Confidence is absolute weighted agreement, not a calibrated probability.
Buy requires score >=65, sell <=35, otherwise hold. Actions require at least 26 bars,
at least 60% indicator coverage, and a positive latest close. MACD is not scored
before 26 bars. Hold returns null entry, stop, target and percentage suggestions.

Entry uses the latest bar close, so levels align with the analyzed timeframe even
when a newer live quote exists. Stop distance is one Bollinger standard deviation
relative to entry, clamped to 2..10% (5% fallback); target distance is twice the stop.
Buy levels use stop < entry < target. Sell levels use target < entry < stop as a
directional short reference, independent of whether a particular market supports
short selling. Percentages are percentage points (`5` means 5%). These levels are
unrounded estimates, not executable broker prices. Chip profiles remain estimates.

`chartMarkers` are chronological `{timestamp, price, action: buy|sell,
source: macd|composite, position: belowBar|aboveBar, shape: arrowUp|arrowDown,
color, text}`. Mature MACD crosses map to their bar's close; the latest active
composite action adds a marker. Seed-period crosses and hold actions add no marker.
Non-positive-price histories keep their bars/RSI/MA/Bollinger/MACD and the existing
chip annotation; a non-positive latest close has no actionable composite signal.

`aiSynthesis` is present on the POST endpoint only:

| Status | Fields and meaning |
| --- | --- |
| `completed` | `{status, summary, model}`: optional provider commentary using the latest technical context. |
| `skipped` | `{status, reason: "not_requested"|"provider_unconfigured"|"insufficient_history"}`. Empty history is skipped. |
| `failed` | `{status, reason: "provider_unavailable"}`: provider, timeout, quota, accounting or initialization failure. Technical analysis still returns HTTP 200. |

AI uses `AI_PROVIDER`, `AI_API_KEY` (or legacy `ANTHROPIC_API_KEY` for Anthropic),
`AI_MODEL`, and `AI_API_BASE_URL` (required for Azure/custom). `AI_API_KEY` may be
omitted/empty to run technical analysis without AI. Requested AI calls use the
existing daily quota and cost log and a 10-second provider timeout. Commentary
does not change `technicalSignal`; provider error details are not exposed.

## Admin API

All admin inventory/dashboard routes require `requireAuth` plus the admin role.
Missing/invalid JWTs return 401; a non-admin JWT returns 403.

- `GET /api/admin/dashboard/stats`: existing news/signals/orders totals plus
  `deliveries: {total, pending, sent, confirmed, ignored, expired, orderPlaced,
  orderFailed, completed}` and `protections: {total, pendingEntry, active,
  triggered, cancelled, completed}`. Counts default to zero. Database keys and
  JSON response fields use camelCase.
- `GET /api/admin/dashboard/signals?limit=50`: the latest signal per symbol/market,
  with existing delivery counts and `stopLossPct`, `takeProfitPct`,
  `trailingStopPct`, `status` (selected from their snake_case SQL columns).
- `GET /api/admin/protections?status=active&limit=100`: full protection records
  across users, with `discordUsername`, newest first. `status` is optional and
  accepts `pending_entry|active|triggered|cancelled|completed`; `limit` is an
  integer from 1 to 500. Invalid filters return 400.

## MCP tools

The internal MCP HTTP server exposes `POST /tools/:name` and lists tools at
`GET /tools`. It is a trusted Agent interface; user IDs are explicit tool inputs.
Trading errors retain the API's 400/404/409/502/503 status codes. Unexpected errors
return 500 without broker internals.

| Tool | Input and behavior |
| --- | --- |
| `execute_longbridge_order` | `userId`, `symbol`, `market: us|hk|a`, `direction: buy|sell`, and `quantity` or `positionPct`; accepts the order/protection options above. Legacy `referencePrice` maps to `entryPrice` when the latter is absent. Requires Longbridge as the preferred broker. Returns the persisted order, including Mode B `deepLink`. Uses `placeDirectOrder` for validation, risk, persistence, and protection setup. |
| `cancel_longbridge_order` | `userId` and local `orderId` or legacy `brokerOrderId`. Resolves an owned Longbridge order, then calls `cancelEntryOrder`; untracked orders return 404 and protective legs cannot be cancelled directly. |
| `confirm_order` | `deliveryId`, `orderToken`, optional `userId` and `overrideWarning`. Calls `confirmDeliveryOrder` with its queued callback, checks the token and optional ownership, then queues the claimed token. Returns `{kind: "queued", orderToken}`; no job is added when validation/risk/token checks fail. |
| `generate_signal` | `newsItemId`; requires analyzed news and calls `createSignalFromAnalysis` for deduplication, expiry, and protection fields. Returns `{generated, signalId, ...signal}` or `{generated: false, reason}`. |
| `get_positions`, `get_account`, `get_broker_balance`, `check_risk` | Refresh snapshots through `services/broker.getAccountSnapshotForOrder`. Existing position/account financial masking is retained. `forceRefresh` on `get_positions` remains accepted; snapshots always refresh. |
| `get_quote` | `symbol`, `market: us|hk|a|btc|index|commodity`; returns the same quote/change-percentage fields as the REST quote endpoint, or 503 if unavailable. |
| `get_market_analysis` | `symbol`, `market`, optional `timeframe: 1d|1w|1m` (default `1d`); returns candlesticks, quote, change percentage, MACD, chip distribution, RSI, MA, Bollinger bands, and composite technical signal through the shared market-analysis service. |
| `get_protections` | `userId`, optional `status` from the protection states above; returns `{protections, total}` for that user. |
| `close_protection` | `userId`, `protectionId`; calls shared `closeProtection`, including ownership/active-state checks and the OCO cancellation barrier. Returns `{protectionId, closeRequested: true}`. |

MCP order tools never submit/cancel through raw Longbridge/Futu modules, and
signal tools never create signals directly in the database.

## WebSocket

Connect to `/ws?token=<JWT>`, supply the same Bearer header, or send the JWT
in `Sec-WebSocket-Protocol`. Browser examples:

```js
new WebSocket(wsUrl, ['bearer', token]); // negotiates "bearer"
new WebSocket(wsUrl, token);             // negotiates the JWT protocol value
```

Authentication precedence is Bearer header, query token, then protocol token.
Authentication and active-user resolution are checked before upgrading. Expired sessions close with code 1008.

Subscribe/unsubscribe to live quotes:

```json
{"type":"subscribe","market":"us","symbols":["AAPL","MSFT"]}
```

Use `"type":"unsubscribe"` to remove symbols. Each connection supports up to
50 subscriptions and cleans them up on disconnect. Quote subscriptions are
optional; authenticated clients receive private signal/news/order/protection events
without subscribing to symbols.

Events have `{type, data, timestamp}` and optional `userId`. Types are `quote`,
`signal`, `news`, `order`, `protection`, and `delivery`. Private events only reach
the owning user. `signal` data contains `{signal, delivery, riskCheck}`; `news`
contains `{newsItem, analysis}`; other trading events contain the updated resource.
Control messages use `ready`, `subscribed`, or `error`.

Fanout is in-process: the HTTP hub, notification producers, and SL/TP engine run
in the application's existing single-process deployment. Multi-process fanout
would require a shared event transport.
