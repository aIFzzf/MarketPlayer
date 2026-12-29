import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import { readFileSync } from 'fs';
import path from 'path';
import quantRoutes, { paperRoutes } from '../src/api/routes/quant';
import { config } from '../src/config';
import { getUserById } from '../src/db/queries';
import { transaction } from '../src/db/postgres';
import { getBrokerAdapter } from '../src/services/broker';
import { placeDirectOrder } from '../src/services/trading/orders';
import { getCandlesticks } from '../src/services/market-data';
import { PaperAccount, PaperTrader, PostgresPaperAccountStore } from '../src/services/quant/paper-trader';
import { clearQuantBarsCache } from '../src/services/quant/history-provider';
import { regressionMarkdown, resetPublicHistoryCacheForTests, runQuantAutoRegression, selectBestStrategyByMarket, syntheticCandlesticks, weightedWinRatePct } from '../src/services/quant/regression';
import type { Candlestick } from '../src/services/market-data/types';

jest.mock('../src/config', () => ({ config: { JWT_SECRET: 'paper-test-secret-at-least-32-characters' } }));
jest.mock('../src/db/queries', () => ({ getUserById: jest.fn(), getUserByDiscordId: jest.fn(),
  createOrder: jest.fn(() => { throw new Error('Live orders forbidden'); }) }));
jest.mock('../src/db/postgres', () => ({ transaction: jest.fn(), query: jest.fn(() => { throw new Error('Live SQL forbidden'); }) }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn(() => { throw new Error('Live broker forbidden'); }) }));
jest.mock('../src/services/trading/orders', () => ({ placeDirectOrder: jest.fn(() => { throw new Error('Live execution forbidden'); }) }));
jest.mock('../src/services/market-data', () => ({ getCandlesticks: jest.fn(() => { throw new Error('Provider I/O forbidden'); }) }));
jest.mock('../src/services/quant/scanner', () => ({ scanRequestSchema: {}, scanWatchlistStrategy: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const instrument = { symbol: 'AAPL', market: 'us' as const };
const buy = { ...instrument, side: 'buy' as const, quantity: 10, price: 100, timestamp: 1700000000 };
let engine: PaperTrader;
let persisted: Map<string, PaperAccount>;
const sqlCalls: { sql: string; args: any[] }[] = [];
beforeEach(() => {
  jest.clearAllMocks();
  engine = new PaperTrader();
  persisted = new Map(); sqlCalls.length = 0;
  jest.mocked(getUserById).mockImplementation(async id => ({ id, isActive: true } as any));
  jest.mocked(transaction).mockImplementation(async callback => {
    const working = structuredClone(persisted);
    const client = { query: async (sql: string, args: any[]) => {
      sqlCalls.push({ sql, args });
      if (sql.startsWith('INSERT')) { if (!working.has(args[0])) working.set(args[0], JSON.parse(args[1])); return { rows: [] }; }
      if (sql.startsWith('SELECT')) return { rows: [{ state: structuredClone(working.get(args[0])) }] };
      if (sql.startsWith('UPDATE')) { working.set(args[0], JSON.parse(args[1])); return { rows: [] }; }
      throw new Error('Unexpected SQL');
    } };
    const result = await callback(client as any);
    persisted = working;
    return result;
  });
});
afterEach(() => {
  expect(getBrokerAdapter).not.toHaveBeenCalled();
  expect(placeDirectOrder).not.toHaveBeenCalled();
  expect(getCandlesticks).not.toHaveBeenCalled();
  expect(sqlCalls.every(call => /paper_accounts/.test(call.sql) && !/\borders\b/.test(call.sql))).toBe(true);
});

it('creates and resets an isolated virtual account, with private snapshots per user', async () => {
  expect(await engine.summary('one')).toMatchObject({ initialCapital: 100000, cash: 100000, commissionBps: 5, slippageBps: 5, ledger: [] });
  await engine.placeOrder('one', buy);
  expect((await engine.summary('two')).positions).toEqual([]);
  const snapshot = await engine.summary('one'); snapshot.positions[0].quantity = 999;
  expect((await engine.summary('one')).positions[0].quantity).toBe(10);
  expect(await engine.reset('one', { initialCapital: 5000 })).toMatchObject({ cash: 5000, realizedPnl: 0, maxDrawdownPct: 0, positions: [], ledger: [] });
  expect(transaction).not.toHaveBeenCalled();
});

it('charges commission/slippage on both sides and accounts for partial closes and remaining fee-inclusive cost', async () => {
  await engine.reset('one', { initialCapital: 10000, commissionBps: 10, slippageBps: 20 });
  const entry = await engine.placeOrder('one', buy);
  expect(entry.fillPrice).toBeCloseTo(100.2);
  expect(entry.commission).toBeCloseTo(1.002);
  await engine.placeOrder('one', { ...buy, quantity: 10, price: 120 });
  const before = await engine.summary('one');
  expect(before.positions[0].averageCost).toBeCloseTo(110.22);
  expect(before.positions[0].costBasis).toBeCloseTo(2206.6044);
  const exit = await engine.placeOrder('one', { ...buy, side: 'sell', price: 130, quantity: 5 });
  const proceeds = 5 * 130 * 0.998 * 0.999;
  expect(exit.realizedPnl).toBeCloseTo(proceeds - 2206.6044 / 4);
  const marked = await engine.markToMarket('one', [{ ...instrument, price: 140 }]);
  expect(marked.positions[0].quantity).toBe(15);
  expect(marked.unrealizedPnl).toBeCloseTo(15 * 140 - 2206.6044 * 0.75);
  expect(marked.equity - marked.initialCapital).toBeCloseTo(marked.realizedPnl + marked.unrealizedPnl);
});

it('tracks mark-to-market drawdown and recovery without forgetting the historical maximum', async () => {
  await engine.reset('one', { initialCapital: 1000, commissionBps: 0, slippageBps: 0 });
  await engine.placeOrder('one', buy);
  expect((await engine.markToMarket('one', [{ ...instrument, price: 80 }])).maxDrawdownPct).toBeCloseTo(20);
  expect((await engine.markToMarket('one', [{ ...instrument, price: 120 }])).peakEquity).toBeCloseTo(1200);
  expect((await engine.markToMarket('one', [{ ...instrument, price: 90 }])).maxDrawdownPct).toBeCloseTo(25);
  expect((await engine.markToMarket('one', [{ ...instrument, price: 130 }])).maxDrawdownPct).toBeCloseTo(25);
});

it('rejects overspending, shorting and invalid inputs atomically, including simultaneous memory orders', async () => {
  await engine.reset('one', { initialCapital: 1000, commissionBps: 0, slippageBps: 0 });
  const outcomes = await Promise.allSettled([engine.placeOrder('one', buy), engine.placeOrder('one', buy)]);
  expect(outcomes.map(outcome => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
  const snapshot = await engine.summary('one');
  await expect(engine.placeOrder('one', { ...buy, side: 'sell', quantity: 11 })).rejects.toThrow('Insufficient paper position');
  await expect(engine.placeOrder('one', { ...buy, quantity: -1 })).rejects.toThrow();
  await expect(engine.placeOrder('one', { ...buy, price: NaN })).rejects.toThrow();
  await expect(engine.placeOrder('one', { ...buy, symbol: '700.HK' })).rejects.toThrow();
  await expect(engine.reset('one', { initialCapital: 0 })).rejects.toThrow();
  expect(await engine.summary('one')).toEqual(snapshot);
});

it.each([
  [100, 120, 90, 100, 'stop_loss', 95],
  [90, 100, 89, 95, 'stop_loss', 90],
  [120, 121, 100, 105, 'take_profit', 120],
  [100, 111, 99, 105, 'take_profit', 110],
] as const)('executes gap/intrabar SL/TP (%s, %s, %s) at the expected reference price', async (open, high, low, close, reason, price) => {
  await engine.reset('one', { commissionBps: 0, slippageBps: 0 });
  await engine.placeOrder('one', { ...buy, stopLossPct: 5, takeProfitPct: 10 });
  const exits = await engine.processBar('one', 'AAPL', 'us', { timestamp: 1700000100, open, high, low, close, volume: 1 });
  expect(exits).toHaveLength(1);
  expect(exits[0]).toMatchObject({ reason, referencePrice: expect.closeTo(price), realizedPnl: expect.closeTo((price - 100) * 10) });
  expect((await engine.summary('one')).positions).toEqual([]);
  expect(await engine.processBar('one', 'AAPL', 'us', { timestamp: 1700000200, open, high, low, close, volume: 1 })).toEqual([]);
});

it('persists across instances, locks owned paper rows, and rolls back invalid orders', async () => {
  const first = new PaperTrader(new PostgresPaperAccountStore());
  const second = new PaperTrader(new PostgresPaperAccountStore());
  await first.reset('one', { initialCapital: 2000 });
  await first.placeOrder('one', buy);
  expect((await second.summary('one')).ledger).toHaveLength(1);
  expect((await second.summary('two')).cash).toBe(100000);
  const before = structuredClone(persisted.get('one'));
  await expect(second.placeOrder('one', { ...buy, quantity: 10000 })).rejects.toThrow();
  expect(persisted.get('one')).toEqual(before);
  expect(sqlCalls.filter(call => call.sql.startsWith('SELECT')).every(call => call.sql.includes('WHERE user_id = $1 FOR UPDATE'))).toBe(true);
  const sql = readFileSync(path.join(__dirname, '../src/db/migrations/012_paper_trading.sql'), 'utf8');
  expect(sql).toContain('CREATE TABLE IF NOT EXISTS paper_accounts');
  expect(sql).toContain('REFERENCES users(id) ON DELETE CASCADE');
});

it('runs ten deterministic walk-forward rounds across US, HK and Gold with six presets', async () => {
  const report = await runQuantAutoRegression();
  expect(report.rounds).toBe(10);
  expect(report.results).toHaveLength(10 * 5 * 6);
  expect(new Set(report.results.map(row => row.market))).toEqual(new Set(['us', 'hk', 'commodity']));
  expect(report.summary).toMatchObject({ hasSamples: false, sampleCount: 0, excludedSynthetic: 300,
    totalPaperTrades: 0, bestStrategyByMarket: {}, avgReturnPct: null, worstMaxDrawdownPct: null });
  expect(report.results.some(row => row.ledger.length > 0)).toBe(true);
  for (const row of report.results) {
    expect(Object.values(row.metrics).every(Number.isFinite)).toBe(true);
    expect(row.dataSource).toBe('synthetic');
    expect(row.outOfSample.start).toBe(row.inSample.end);
    expect(row.inSample.end - row.inSample.start).toBe(120);
    expect(row.ledger.every(trade => trade.timestamp >= row.testStartTime && trade.timestamp <= row.testEndTime)).toBe(true);
    expect(row.ledger.filter(trade => trade.side === 'buy')).toHaveLength(row.metrics.closedTrades);
    expect(row.metrics.finalEquity - 100000).toBeCloseTo(row.ledger.reduce((sum, trade) => sum + trade.realizedPnl, 0), 6);
  }
  const aapl = report.results.filter(row => row.symbol === 'AAPL.US' && row.strategy === 'ema_cross');
  aapl.slice(1).forEach((row, index) => expect(row.outOfSample.start).toBe(aapl[index].outOfSample.end));
  expect(aapl.at(-1)!.outOfSample.end).toBe(520);
  const repeated = await runQuantAutoRegression();
  expect(repeated).toEqual(report);
  expect(Math.max(...report.results.map(row => row.metrics.maxDrawdownPct))).toBeLessThan(15);
  const emaKdj = report.results.filter(row => row.strategy === 'ema_kdj_and');
  expect(emaKdj.filter(row => row.market === 'us').reduce((sum, row) => sum + row.metrics.closedTrades, 0)).toBeGreaterThan(0);
  expect(emaKdj.filter(row => row.market === 'hk').reduce((sum, row) => sum + row.metrics.closedTrades, 0)).toBeGreaterThan(0);
  expect(emaKdj.filter(row => row.market === 'commodity').reduce((sum, row) => sum + row.metrics.closedTrades, 0)).toBeGreaterThan(0);
  expect(regressionMarkdown(report)).toContain('No eligible research samples');
  expect(transaction).not.toHaveBeenCalled();
}, 30000);

it('keeps fallback ledgers but excludes them from mixed research metrics and rankings', async () => {
  const bars = syntheticCandlesticks('AAPL.US', 160);
  const options = { rounds: 2, strategies: ['ema_cross' as const], symbols: [{ ...instrument, candlesticks: bars }] };
  const reference = await runQuantAutoRegression(options);
  const mixed = await runQuantAutoRegression({ ...options, symbols: [...options.symbols, { symbol: '700.HK', market: 'hk' }] });
  expect(mixed.results).toHaveLength(4);
  expect(mixed.summary).toEqual({ ...reference.summary, excludedSynthetic: 2 });
  expect(mixed.summary).toMatchObject({ hasSamples: true, sampleCount: 2 });
  expect(mixed.summary.bestStrategyByMarket.hk).toBeUndefined();
  expect(regressionMarkdown(mixed)).toContain('Excluded synthetic slices: 2');
});

it('uses supplied/fetched candles, reports offline fallback, and rejects malformed or insufficient explicit history', async () => {
  const bars = syntheticCandlesticks('AAPL.US', 140);
  const options = { rounds: 2, strategies: ['rsi_range' as const], symbols: [{ ...instrument, candlesticks: bars }] };
  const supplied = await runQuantAutoRegression(options);
  expect(supplied.results.every(row => row.dataSource === 'provided')).toBe(true);
  const fetched = await runQuantAutoRegression({ ...options, symbols: [instrument], fetchCandlesticks: async () => bars });
  expect(fetched.results.map(row => row.metrics)).toEqual(supplied.results.map(row => row.metrics));
  expect(fetched.results.every(row => row.dataSource === 'fetched')).toBe(true);
  const fallback = await runQuantAutoRegression({ ...options, symbols: [instrument], fetchCandlesticks: async () => { throw new Error('offline'); } });
  expect(fallback.warnings).toEqual([expect.stringContaining('historical data unavailable'), expect.stringContaining('No eligible research samples')]);
  expect(fallback.results[0].dataSource).toBe('synthetic');
  await expect(runQuantAutoRegression({ ...options, symbols: [{ ...instrument, candlesticks: bars.slice(0, 121) }] })).rejects.toThrow('Insufficient history');
  await expect(runQuantAutoRegression({ ...options, symbols: [{ ...instrument, candlesticks: [...bars].reverse() }] })).rejects.toThrow('strictly increasing');
  await expect(runQuantAutoRegression({ symbols: [instrument, { ...instrument, symbol: 'AAPL.US' }] })).rejects.toThrow('Duplicate instrument');
});

it('does not allow future test slices to change earlier fills or metrics', async () => {
  const original = syntheticCandlesticks('AAPL.US', 200);
  const altered = original.map((bar, index) => index < 160 ? bar : { ...bar, open: bar.open * 2, high: bar.high * 2, low: bar.low * 2, close: bar.close * 2 });
  const run = (candlesticks: Candlestick[]) => runQuantAutoRegression({ rounds: 2, strategies: ['macd_rsi_or'], symbols: [{ ...instrument, candlesticks }] });
  expect((await run(altered)).results[0]).toEqual((await run(original)).results[0]);
});

it.each(['stop_loss', 'take_profit'] as const)('replays next-open entries and paper %s exits in the regression harness', async reason => {
  // Downtrend into oversold, then a turn-up on bar 119 so rsi_range confirms rebound instead of catching a falling knife.
  const warmup = Array.from({ length: 120 }, (_, index) => {
    const price = index === 119 ? 105 : 220 - index;
    return { timestamp: 1700000000 + index * 86400, open: price, high: price, low: price, close: price, volume: 1 };
  });
  const bars = [...warmup, ...[0, 1].map(index => ({ timestamp: 1700000000 + (120 + index) * 86400,
    open: 100, high: reason === 'take_profit' ? 112 : 101, low: reason === 'stop_loss' ? 94 : 99, close: 100, volume: 1 }))];
  const report = await runQuantAutoRegression({ rounds: 1, strategies: ['rsi_range'], commissionBps: 0, slippageBps: 0,
    symbols: [{ ...instrument, candlesticks: bars }] });
  const ledger = report.results[0].ledger;
  expect(ledger[0]).toMatchObject({ side: 'buy', referencePrice: 100, timestamp: bars[120].timestamp });
  expect(ledger[1]).toMatchObject({ side: 'sell', reason, referencePrice: expect.closeTo(reason === 'stop_loss' ? 95 : 110) });
});

it('prevents rsi_range falling-knife entries, applies trend filter to kdj/macd, weights win rate by closed trades, and scales positions in PaperTrader', async () => {
  // 1) Monotonically falling knife should NOT trigger rsi_range entry
  const falling = Array.from({ length: 124 }, (_, index) => ({
    timestamp: 1700000000 + index * 86400,
    open: 250 - index, high: 250 - index, low: 250 - index, close: 250 - index, volume: 100,
  }));
  const knifeReport = await runQuantAutoRegression({
    rounds: 1, strategies: ['rsi_range'], commissionBps: 0, slippageBps: 0,
    symbols: [{ ...instrument, candlesticks: falling }],
  });
  expect(knifeReport.results[0].metrics.closedTrades).toBe(0);

  // 2) weightedWinRatePct ignores zero-trade slices instead of diluting with 0%
  const winSlice = {
    round: 1, symbol: 'AAPL.US', market: 'us' as const, strategy: 'ema_cross' as const, dataSource: 'provided' as const,
    inSample: { start: 0, end: 120 }, outOfSample: { start: 120, end: 130 }, testStartTime: 1, testEndTime: 2,
    metrics: { returnPct: 5, benchmarkReturnPct: 1, alphaPct: 4, sharpe: 1, winRatePct: 100, maxDrawdownPct: 1, paperTrades: 2, closedTrades: 1, finalEquity: 105000 },
    ledger: [
      { id: 1, symbol: 'AAPL.US', market: 'us' as const, side: 'buy' as const, quantity: 10, referencePrice: 100, fillPrice: 100, commission: 0, realizedPnl: 0, timestamp: 1, reason: 'signal' as const },
      { id: 2, symbol: 'AAPL.US', market: 'us' as const, side: 'sell' as const, quantity: 10, referencePrice: 110, fillPrice: 110, commission: 0, realizedPnl: 100, timestamp: 2, reason: 'signal' as const },
    ],
  };
  const idleSlice = {
    ...winSlice, round: 2,
    metrics: { ...winSlice.metrics, returnPct: 0, winRatePct: 0, paperTrades: 0, closedTrades: 0, finalEquity: 100000 },
    ledger: [],
  };
  expect(weightedWinRatePct([winSlice, idleSlice])).toBe(100);
  expect(weightedWinRatePct([idleSlice])).toBe(0);

  // 3) positionScale genuinely scales PaperTrader order quantities and PnL
  const warmup = Array.from({ length: 120 }, (_, index) => {
    const price = index === 119 ? 105 : 220 - index;
    return { timestamp: 1700000000 + index * 86400, open: price, high: price, low: price, close: price, volume: 1 };
  });
  const bars = [...warmup, { timestamp: 1700000000 + 120 * 86400, open: 100, high: 112, low: 99, close: 100, volume: 1 },
    { timestamp: 1700000000 + 121 * 86400, open: 100, high: 101, low: 99, close: 100, volume: 1 }];
  const fullScale = await runQuantAutoRegression({
    rounds: 1, strategies: ['rsi_range'], commissionBps: 0, slippageBps: 0, positionScale: 1,
    symbols: [{ ...instrument, candlesticks: bars }],
  });
  const halfScale = await runQuantAutoRegression({
    rounds: 1, strategies: ['rsi_range'], commissionBps: 0, slippageBps: 0, positionScale: 0.5,
    symbols: [{ ...instrument, candlesticks: bars }],
  });
  expect(halfScale.results[0].ledger[0].quantity).toBeCloseTo(fullScale.results[0].ledger[0].quantity * 0.5, 6);
  expect(halfScale.results[0].metrics.returnPct).toBeCloseTo(fullScale.results[0].metrics.returnPct * 0.5, 6);
});

it('filters overbought/counter-trend kdj_cross and macd_cross entries and avoids premature whipsaw exits above EMA20', async () => {
  // Steady rally keeps K/D and RSI overbought while EMA20 > EMA120, then a shallow 2-bar dip stays above EMA20.
  const uptrendWithShallowDip: Candlestick[] = Array.from({ length: 150 }, (_, index) => {
    const base = 100 + index * 0.9;
    const dip = index === 138 ? -0.4 : index === 139 ? -0.6 : 0;
    const close = base + dip;
    return {
      timestamp: 1700000000 + index * 86400,
      open: close - 0.2,
      high: close + 0.5,
      low: close - 0.5,
      close,
      volume: 1000,
    };
  });
  // Counter-trend bounce where EMA20 remains below EMA120 should never trigger kdj_cross or macd_cross entries.
  const downtrendBounce: Candlestick[] = Array.from({ length: 140 }, (_, index) => {
    const close = index < 120 ? 300 - index * 1.2 : 156 + (index - 120) * 0.8;
    return {
      timestamp: 1700000000 + index * 86400,
      open: close - 0.3,
      high: close + 0.6,
      low: close - 0.6,
      close,
      volume: 1000,
    };
  });

  const rallyReport = await runQuantAutoRegression({
    rounds: 1,
    strategies: ['kdj_cross', 'macd_cross'],
    commissionBps: 0,
    slippageBps: 0,
    symbols: [{ ...instrument, candlesticks: uptrendWithShallowDip }],
  });
  // Overbought steady rally must not chase KDJ>=55 entries
  const kdjRally = rallyReport.results.find(row => row.strategy === 'kdj_cross')!;
  expect(kdjRally.metrics.closedTrades).toBe(0);

  const downReport = await runQuantAutoRegression({
    rounds: 1,
    strategies: ['kdj_cross', 'macd_cross'],
    commissionBps: 0,
    slippageBps: 0,
    symbols: [{ ...instrument, candlesticks: downtrendBounce }],
  });
  for (const row of downReport.results) {
    expect(row.metrics.closedTrades).toBe(0);
  }
});

let server: Server, base: string;
beforeAll(async () => {
  const app = express(); app.use(express.json());
  app.use('/api/trade/paper', paperRoutes); app.use('/api/trade/quant', quantRoutes);
  server = await new Promise<Server>(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/trade`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
async function api(route: string, body?: unknown, user: string | null = 'one') {
  return fetch(base + route, { method: body === undefined ? 'GET' : 'POST', headers: {
    'Content-Type': 'application/json', ...(user ? { Authorization: `Bearer ${jwt.sign({ userId: user }, config.JWT_SECRET)}` } : {}),
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
it.each(['/paper/summary', '/paper/reset', '/paper/order', '/quant/regression'])('authenticates %s before any state or provider access', async route => {
  expect((await api(route, route.endsWith('summary') ? undefined : {}, null)).status).toBe(401);
  expect(transaction).not.toHaveBeenCalled();
});
it('exposes authenticated paper reset/order/summary and isolates each owner', async () => {
  expect((await api('/paper/reset', { initialCapital: 10000 })).status).toBe(200);
  const order = await api('/paper/order', buy);
  expect(order.status).toBe(201);
  expect(await order.json()).toMatchObject({ trade: { side: 'buy', quantity: 10 } });
  const summary = await api('/paper/summary');
  expect(summary.headers.get('cache-control')).toBe('no-store');
  expect(await summary.json()).toMatchObject({ userId: 'one', positions: [{ symbol: 'AAPL.US', quantity: 10 }] });
  expect(await (await api('/paper/summary', undefined, 'two')).json()).toMatchObject({ userId: 'two', positions: [] });
  expect((await api('/paper/order', { ...buy, userId: 'two' })).status).toBe(400);
  expect((await api('/paper/order', { ...buy, quantity: 1000000 })).status).toBe(400);
  expect((await api('/paper/reset', { initialCapital: -1 })).status).toBe(400);
  jest.mocked(getUserById).mockResolvedValueOnce({ isActive: false } as any);
  expect((await api('/paper/summary')).status).toBe(401);
});
it('runs authenticated regression and validates bounded requests without persisting regression accounts', async () => {
  const response = await api('/quant/regression', { rounds: 2, strategies: ['ema_cross'], symbols: [instrument] });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ rounds: 2, results: [{ round: 1 }, { round: 2 }] });
  expect(transaction).not.toHaveBeenCalled();
  for (const body of [{ rounds: 0 }, { rounds: 51 }, { symbols: [] }, { strategies: ['unknown'] }, { userId: 'two' }]) {
    expect((await api('/quant/regression', body)).status).toBe(400);
  }
});

it('fetches public historical candles without app/provider initialization, rotates Yahoo hosts, falls back to Eastmoney, and uses synthetic if all fail', async () => {
  await clearQuantBarsCache();
  resetPublicHistoryCacheForTests();
  const bars = syntheticCandlesticks('700.HK', 140);
  const chartPayload = (sourceBars: Candlestick[], meta?: Record<string, unknown>, omitLastClose = false) => ({
    chart: {
      result: [{
        ...(meta ? { meta } : {}),
        timestamp: sourceBars.map(bar => bar.timestamp),
        indicators: {
          quote: [{
            open: sourceBars.map(bar => bar.open),
            high: sourceBars.map(bar => bar.high),
            low: sourceBars.map(bar => bar.low),
            close: sourceBars.map((bar, idx) => (omitLastClose && idx === sourceBars.length - 1 ? null : bar.close)),
            volume: sourceBars.map(bar => bar.volume),
          }],
        },
      }],
    },
  });
  const toEastmoneyKlines = (sourceBars: Candlestick[]) =>
    sourceBars.map((bar, idx) => {
      const date = new Date((1700000000 + idx * 86400) * 1000).toISOString().slice(0, 10);
      return `${date},${bar.open},${bar.close},${bar.high},${bar.low},${bar.volume}`;
    });
  const fetchMock = jest.spyOn(globalThis, 'fetch');
  try {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => chartPayload(bars) } as Response);
    const options = { rounds: 2, strategies: ['ema_cross' as const], symbols: [{ symbol: '700.HK', market: 'hk' as const }], fetchMarketData: true };
    const report = await runQuantAutoRegression(options);
    expect(report.results.every(row => row.dataSource === 'fetched')).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('https://query1.finance.yahoo.com/v8/finance/chart/0700.HK?interval=1d&range=2y'),
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        headers: expect.objectContaining({ 'User-Agent': expect.stringContaining('Chrome/') }),
      }),
    );

    // When query1 returns HTTP 403, rotate to query2 and recover a null latest close from regularMarketPrice.
    await clearQuantBarsCache();
    const latest = bars[bars.length - 1];
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 403 } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => chartPayload(
          bars,
          { regularMarketPrice: latest.close, regularMarketTime: latest.timestamp + 60 },
          true,
        ),
      } as Response);
    const rotated = await runQuantAutoRegression(options);
    expect(rotated.results.every(row => row.dataSource === 'fetched')).toBe(true);
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining('https://query2.finance.yahoo.com/v8/finance/chart/0700.HK?interval=1d&range=2y'),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // Both Yahoo hosts HTTP 403 -> Eastmoney K-line fallback succeeds for HK and US (with secid prefix probe + cache)
    await clearQuantBarsCache();
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 403 } as Response)
      .mockResolvedValueOnce({ ok: false, status: 403 } as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { klines: toEastmoneyKlines(bars) } }) } as Response);
    const hkFallback = await runQuantAutoRegression(options);
    expect(hkFallback.results.every(row => row.dataSource === 'fetched')).toBe(true);
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining('push2his.eastmoney.com/api/qt/stock/kline/get?secid=116.00700'),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const spyBars = syntheticCandlesticks('SPY', 140);
    const spyOptions = { rounds: 2, strategies: ['ema_cross' as const], symbols: [{ symbol: 'SPY', market: 'us' as const }], fetchMarketData: true };
    await clearQuantBarsCache();
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 403 } as Response) // Yahoo query1 SPY 403
      .mockResolvedValueOnce({ ok: false, status: 403 } as Response) // Yahoo query2 SPY 403
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: null }) } as Response) // 105.SPY miss
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: null }) } as Response) // 106.SPY miss
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { klines: toEastmoneyKlines(spyBars) } }) } as Response); // 107.SPY hit
    const spyFallback = await runQuantAutoRegression(spyOptions);
    expect(spyFallback.results.every(row => row.dataSource === 'fetched')).toBe(true);
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining('secid=107.SPY'),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // Second US call uses cached secid 107.SPY first without re-probing 105/106.
    await clearQuantBarsCache();
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 403 } as Response)
      .mockResolvedValueOnce({ ok: false, status: 403 } as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { klines: toEastmoneyKlines(spyBars) } }) } as Response);
    const spyCached = await runQuantAutoRegression(spyOptions);
    expect(spyCached.results.every(row => row.dataSource === 'fetched')).toBe(true);
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining('secid=107.SPY'),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    await clearQuantBarsCache();
    fetchMock
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'));
    const fallback = await runQuantAutoRegression(options);
    expect(fallback.results.every(row => row.dataSource === 'synthetic')).toBe(true);
    expect(fallback.warnings).toEqual([expect.stringContaining('historical data unavailable'), expect.stringContaining('No eligible research samples')]);
  } finally {
    resetPublicHistoryCacheForTests();
    fetchMock.mockRestore();
    await clearQuantBarsCache();
  }
});

it('excludes zero-trade strategies from bestStrategyByMarket when active strategies exist', async () => {
  const baseSlice = {
    round: 1, symbol: '700.HK', market: 'hk' as const, dataSource: 'fetched' as const,
    inSample: { start: 0, end: 120 }, outOfSample: { start: 120, end: 140 }, testStartTime: 1, testEndTime: 2,
    ledger: [],
  };
  const idleWinner = {
    ...baseSlice, strategy: 'ema_kdj_and' as const,
    metrics: { returnPct: 0, benchmarkReturnPct: -5, alphaPct: 5, sharpe: 0, winRatePct: 0, maxDrawdownPct: 0, paperTrades: 0, closedTrades: 0, finalEquity: 100000 },
  };
  const activeRunner = {
    ...baseSlice, strategy: 'rsi_range' as const,
    metrics: { returnPct: -1, benchmarkReturnPct: -5, alphaPct: 4, sharpe: 0.4, winRatePct: 50, maxDrawdownPct: 2, paperTrades: 4, closedTrades: 2, finalEquity: 99000 },
  };
  const weakerActive = {
    ...baseSlice, strategy: 'kdj_cross' as const,
    metrics: { returnPct: -2.5, benchmarkReturnPct: -5, alphaPct: 2.5, sharpe: 0.1, winRatePct: 33, maxDrawdownPct: 3, paperTrades: 6, closedTrades: 3, finalEquity: 97500 },
  };

  expect(selectBestStrategyByMarket([idleWinner, activeRunner, weakerActive], ['ema_kdj_and', 'rsi_range', 'kdj_cross'])).toEqual({
    hk: 'rsi_range',
  });
  expect(selectBestStrategyByMarket([idleWinner, { ...idleWinner, strategy: 'ema_cross' }], ['ema_kdj_and', 'ema_cross'])).toEqual({
    hk: 'ema_kdj_and',
  });

  // End-to-end check: declining HK series where ema_kdj_and stays idle (0 trades, positive passive alpha)
  // while rsi_range executes trades; bestStrategyByMarket.hk must select the active strategy.
  const warmup = Array.from({ length: 120 }, (_, index) => {
    const price = index === 119 ? 105 : 220 - index;
    return { timestamp: 1700000000 + index * 86400, open: price, high: price, low: price, close: price, volume: 100 };
  });
  const testBars = [
    { timestamp: 1700000000 + 120 * 86400, open: 100, high: 101, low: 98, close: 99, volume: 100 },
    { timestamp: 1700000000 + 121 * 86400, open: 99, high: 100, low: 96, close: 97, volume: 100 },
    { timestamp: 1700000000 + 122 * 86400, open: 97, high: 98, low: 92, close: 93, volume: 100 },
  ];
  const report = await runQuantAutoRegression({
    rounds: 1,
    strategies: ['ema_kdj_and', 'rsi_range'],
    commissionBps: 0,
    slippageBps: 0,
    symbols: [{ symbol: '700.HK', market: 'hk', candlesticks: [...warmup, ...testBars] }],
  });
  const emaKdjRow = report.results.find(r => r.strategy === 'ema_kdj_and')!;
  const rsiRow = report.results.find(r => r.strategy === 'rsi_range')!;
  expect(emaKdjRow.metrics.paperTrades).toBe(0);
  expect(rsiRow.metrics.paperTrades).toBeGreaterThan(0);
  expect(report.summary.bestStrategyByMarket.hk).toBe('rsi_range');
});
