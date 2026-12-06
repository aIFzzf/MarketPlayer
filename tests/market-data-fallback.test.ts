import axios from 'axios';
import express, { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { createServer } from 'http';
import { once } from 'events';
import { AddressInfo } from 'net';
import router from '../src/api/routes/trade';
import { redisClient } from '../src/db/redis';
import { getUserById } from '../src/db/queries';
import * as longbridge from '../src/services/longbridge/quote';
import * as publicFallback from '../src/services/market-data/public-fallback';
import { getBenchmarks, getCandlesticks, getQuote, getSecurityInfo, normalizeSymbol, ChartMarket } from '../src/services/market-data';
import { getMarketAnalysis } from '../src/services/market-data/analysis';
import { analyzeSymbolIndicators } from '../src/services/indicators';
import { directOrderSchema } from '../src/services/trading/validation';
import { User } from '../src/models/user';

jest.mock('axios');
jest.mock('../src/config', () => ({ config: { JWT_SECRET: 'market-fallback-test-secret' } }));
jest.mock('../src/db/redis', () => ({ redisClient: { get: jest.fn(), setEx: jest.fn() } }));
jest.mock('../src/db/queries', () => ({ getUserById: jest.fn(), getUserByDiscordId: jest.fn() }));
jest.mock('../src/db/postgres', () => ({ query: jest.fn() }));
jest.mock('../src/services/longbridge/quote', () => ({ quote: jest.fn(), candlesticks: jest.fn(), staticInfo: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/notification/registry', () => ({ notificationRegistry: {} }));
jest.mock('../src/services/trading', () => ({ ...jest.requireActual('../src/services/trading/validation') }));
jest.mock('../src/utils/logger', () => ({ logger: { warn: jest.fn(), error: jest.fn() } }));

const entries = new Map<string, string>();
const first = 1735776000;
const last = first + 86400;
const expectedBars = [
  { timestamp: first, open: 100, high: 110, low: 95, close: 105, volume: 1000 },
  { timestamp: last, open: 105, high: 115, low: 100, close: 110, volume: 2000 },
];
function chartResponse() {
  return { chart: { error: null, result: [{
    meta: { regularMarketPrice: 111, regularMarketTime: last + 100, chartPreviousClose: 105,
      regularMarketDayHigh: 116, regularMarketDayLow: 100, regularMarketVolume: 2100 },
    // Unsorted timestamps and null OHLC sessions exercise cleaning and chronological ordering.
    timestamp: [last, first + 10, first],
    indicators: { quote: [{ open: [105, null, 100], high: [115, null, 110], low: [100, null, 95],
      close: [110, null, 105], volume: [2000, null, 1000] }] },
  }] } };
}

beforeEach(() => {
  jest.restoreAllMocks();
  jest.resetAllMocks();
  entries.clear();
  jest.mocked(redisClient.get).mockImplementation(async (...args: unknown[]) => entries.get(String(args[0])) ?? null);
  jest.mocked(redisClient.setEx).mockImplementation(async (...args: unknown[]) => {
    entries.set(String(args[0]), String(args[2]));
    return 'OK';
  });
  jest.mocked(longbridge.quote).mockResolvedValue([]);
  jest.mocked(longbridge.candlesticks).mockResolvedValue([]);
  jest.mocked(axios.get).mockResolvedValue({ data: chartResponse() });
});

describe('Yahoo chart adapter', () => {
  it.each(['1d', '1m'] as const)('deduplicates unsorted %s sessions using the last valid revision', async timeframe => {
    const data = chartResponse();
    Object.assign(data.chart.result[0], {
      timestamp: [last, first, last, first, last],
      indicators: { quote: [{ open: [104, 100, 105, null, 999], high: [115, 110, 115, null, 115],
        low: [100, 95, 100, null, 100], close: [109, 105, 110, null, 110], volume: [1900, 1000, 2000, null, 2000] }] },
    });
    jest.mocked(axios.get).mockResolvedValue({ data });
    expect(await publicFallback.candlesticks('AAPL', 'us', timeframe)).toEqual(expectedBars);
    expect(await publicFallback.quote('AAPL', 'us')).toMatchObject({ open: 105, low: 100, high: 116 });
  });

  it.each([
    ['1d', '1d', '1y'], ['1w', '1wk', '3y'], ['1m', '1mo', '10y'],
  ] as const)('parses %s OHLCV without null sessions', async (timeframe, interval, range) => {
    expect(await publicFallback.candlesticks('AAPL.US', 'us', timeframe)).toEqual(expectedBars);
    expect(axios.get).toHaveBeenCalledWith('https://query1.finance.yahoo.com/v8/finance/chart/AAPL', {
      params: { interval, range }, timeout: 8000,
      headers: { 'User-Agent': expect.any(String), Accept: 'application/json' },
    });
  });

  it('uses session metadata for real quotes and percentage changes', async () => {
    const quote = await publicFallback.quote('US.AAPL', 'us');
    expect(quote).toEqual({ symbol: 'AAPL.US', market: 'us', price: 111, timestamp: last + 100,
      prevClose: 105, open: 105, high: 116, low: 100, volume: 2100 });
    expect(axios.get).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ params: { interval: '1d', range: '1d' } }));
  });

  it('uses actual bar values when quote metadata is absent, without inventing a timestamp', async () => {
    const data = chartResponse();
    Object.assign(data.chart.result[0], { meta: {} });
    jest.mocked(axios.get).mockResolvedValue({ data });
    expect(await publicFallback.quote('BTC', 'btc')).toMatchObject({ symbol: 'BTC-USD', price: 110, timestamp: last });
    Object.assign(data.chart.result[0], { timestamp: [], meta: { regularMarketPrice: 100 } });
    expect(await publicFallback.quote('BTC', 'btc')).toBeNull();
  });

  it.each([
    ['AAPL', 'us', 'AAPL'], ['BRK.B', 'us', 'BRK-B'], ['700.HK', 'hk', '0700.HK'],
    ['HK.00700', 'hk', '0700.HK'], ['600519.SH', 'a', '600519.SS'], ['000001.SZ', 'a', '000001.SZ'],
    ['BTC', 'btc', 'BTC-USD'], ['^GSPC', 'index', '^GSPC'], ['^IXIC', 'index', '^IXIC'],
    ['^DJI', 'index', '^DJI'], ['^HSI', 'index', '^HSI'], ['000001.SS', 'index', '000001.SS'],
    ['GC=F', 'commodity', 'GC=F'], ['SI=F', 'commodity', 'SI=F'], ['CL=F', 'commodity', 'CL=F'],
    ['BZ=F', 'commodity', 'BZ=F'], ['HG=F', 'commodity', 'HG=F'],
  ] as const)('maps %s in %s to Yahoo %s', async (symbol, market, yahoo) => {
    expect(publicFallback.toYahooSymbol(symbol, market)).toBe(yahoo);
    expect((await publicFallback.quote(symbol, market))?.market).toBe(market);
    expect(axios.get).toHaveBeenCalledWith(expect.stringContaining(encodeURIComponent(yahoo)), expect.any(Object));
  });

  it.each([null, {}, { chart: { error: { code: 'Not Found' }, result: null } }, { chart: { result: [] } },
    { chart: { result: [{ timestamp: [first], indicators: { quote: [{ close: [null] }] } }] } },
  ])('gracefully handles empty or malformed Yahoo data: %j', async data => {
    jest.mocked(axios.get).mockResolvedValue({ data });
    expect(await publicFallback.quote('AAPL', 'us')).toBeNull();
    expect(await publicFallback.candlesticks('AAPL', 'us', '1d')).toEqual([]);
  });

  it('returns unavailable values on timeout, rate limiting or other HTTP failures', async () => {
    jest.mocked(axios.get).mockRejectedValue(new Error('timeout / HTTP 429'));
    expect(await publicFallback.quote('AAPL', 'us')).toBeNull();
    expect(await publicFallback.candlesticks('AAPL', 'us', '1d')).toEqual([]);
  });
});

describe('provider routing and Redis caching', () => {
  it.each(['us', 'hk', 'a'] as const)('falls back from empty Longbridge %s reads and caches public data', async market => {
    const symbol = market === 'us' ? 'AAPL' : market === 'hk' ? '700.HK' : '600519.SH';
    const normalized = normalizeSymbol(symbol, market);
    const quote = await getQuote(symbol, market);
    expect(quote).toMatchObject({ symbol: normalized, market, price: 111 });
    expect(await getQuote(normalized, market)).toEqual(quote);
    expect(longbridge.quote).toHaveBeenCalledTimes(1);
    expect(longbridge.quote).toHaveBeenCalledWith([normalized]);
    expect(redisClient.setEx).toHaveBeenCalledWith(`market-data:quote:${market}:${normalized}`, 5, JSON.stringify(quote));
    for (const [timeframe, ttl] of [['1d', 60], ['1w', 300], ['1m', 900]] as const) {
      expect(await getCandlesticks(symbol, market, timeframe)).toEqual(expectedBars);
      expect(await getCandlesticks(normalized, market, timeframe)).toEqual(expectedBars);
      expect(redisClient.setEx).toHaveBeenCalledWith(`market-data:bars:${market}:${normalized}:${timeframe}`, ttl, JSON.stringify(expectedBars));
    }
    expect(longbridge.candlesticks).toHaveBeenCalledTimes(3);
    expect(axios.get).toHaveBeenCalledTimes(4);
  });

  it('prefers nonempty Longbridge data', async () => {
    const quote = { symbol: 'AAPL.US', market: 'us' as const, price: 110, timestamp: last,
      open: 105, high: 115, low: 100, volume: 2000 };
    jest.mocked(longbridge.quote).mockResolvedValue([quote]);
    jest.mocked(longbridge.candlesticks).mockResolvedValue(expectedBars);
    expect(await getQuote('AAPL', 'us')).toEqual(quote);
    expect(await getCandlesticks('AAPL', 'us', '1d')).toEqual(expectedBars);
    expect(axios.get).not.toHaveBeenCalled();
  });

  it('falls back on Longbridge errors and tolerates Redis read/write failures', async () => {
    jest.mocked(longbridge.quote).mockRejectedValue(new Error('permission denied'));
    jest.mocked(longbridge.candlesticks).mockRejectedValue(new Error('offline'));
    jest.mocked(redisClient.get).mockRejectedValue(new Error('Redis offline'));
    jest.mocked(redisClient.setEx).mockRejectedValue(new Error('Redis offline'));
    expect((await getQuote('AAPL', 'us'))?.price).toBe(111);
    expect(await getCandlesticks('AAPL', 'us', '1d')).toEqual(expectedBars);
  });

  it.each([['BTC', 'btc'], ['^GSPC', 'index'], ['GC=F', 'commodity']] as const)('routes %s directly to public data, including analysis', async (symbol, market) => {
    const result = await getMarketAnalysis(symbol, market, '1w');
    expect(result.candlesticks).toEqual(expectedBars);
    expect(result.quote?.market).toBe(market);
    expect(result.changePct).toBeCloseTo((111 / 105 - 1) * 100);
    expect(result.macd.latest).not.toBeNull();
    expect((await analyzeSymbolIndicators(symbol, market, '1m')).bars).toEqual(expectedBars);
    expect(await getSecurityInfo(symbol, market)).toBeNull();
    expect(longbridge.quote).not.toHaveBeenCalled();
    expect(longbridge.candlesticks).not.toHaveBeenCalled();
    expect(longbridge.staticInfo).not.toHaveBeenCalled();
  });

  it('never caches empty data and retries on the next read', async () => {
    jest.mocked(axios.get).mockRejectedValue(new Error('offline'));
    expect(await getQuote('AAPL', 'us')).toBeNull();
    expect(await getCandlesticks('AAPL', 'us', '1d')).toEqual([]);
    expect(redisClient.setEx).not.toHaveBeenCalled();
    jest.mocked(axios.get).mockResolvedValue({ data: chartResponse() });
    expect((await getQuote('AAPL', 'us'))?.price).toBe(111);
  });

  it('preserves real negative WTI history and keeps monthly charts/MACD usable', async () => {
    const data = chartResponse();
    data.chart.result[0].indicators.quote[0].low[0] = -40.32;
    jest.mocked(axios.get).mockResolvedValue({ data });
    const result = await getMarketAnalysis('CL=F', 'commodity', '1m');
    expect(result.candlesticks[1].low).toBe(-40.32);
    expect(result.macd.series).toHaveLength(2);
    expect(result.chipDistribution).toMatchObject({ bins: [], unavailableReason: 'non_positive_prices' });
    expect((await analyzeSymbolIndicators('CL=F', 'commodity', '1m')).chipDistribution)
      .toMatchObject({ bins: [], unavailableReason: 'non_positive_prices' });
  });

  it('keeps index/commodity identities separate from A shares and order markets', () => {
    expect(normalizeSymbol('600519.SS', 'a')).toBe('600519.SH');
    expect(normalizeSymbol('000001.SS', 'index')).toBe('000001.SS');
    expect(normalizeSymbol('000001', 'a')).toBe('000001.SZ');
    expect(() => normalizeSymbol('^GSPC', 'us')).toThrow();
    expect(() => normalizeSymbol('GC=F', 'a')).toThrow();
    for (const market of ['index', 'commodity']) {
      expect(directOrderSchema.safeParse({ market, symbol: 'GC=F', direction: 'buy', quantity: 1 }).success).toBe(false);
    }
  });
});

describe('benchmark snapshots', () => {
  it('retains all eight members when one provider call rejects and another returns null', async () => {
    const original = publicFallback.quote;
    jest.spyOn(publicFallback, 'quote').mockImplementation(async (symbol, market) => {
      if (symbol === '^IXIC') throw new Error('unavailable');
      if (symbol === 'SI=F') return null;
      return original(symbol, market);
    });
    const snapshots = await getBenchmarks();
    expect(snapshots.map(item => item.id)).toEqual(['SPX', 'IXIC', 'HSI', 'SSE', 'GOLD', 'WTI', 'SILVER', 'BTC']);
    expect(snapshots.filter(item => item.quote)).toHaveLength(6);
    expect(snapshots[1]).toMatchObject({ quote: null, changePct: null });
    expect(snapshots[6]).toMatchObject({ quote: null, changePct: null });
    expect(snapshots[0].changePct).toBeCloseTo((111 / 105 - 1) * 100);
    const requestCount = jest.mocked(axios.get).mock.calls.length;
    await getBenchmarks();
    expect(axios.get).toHaveBeenCalledTimes(requestCount); // Available members use their Redis quote cache.
  });

  it('returns the stable list with null snapshots during a total public outage', async () => {
    jest.mocked(axios.get).mockRejectedValue(new Error('offline'));
    expect(await getBenchmarks()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'SPX', quote: null, changePct: null }),
      expect.objectContaining({ id: 'BTC', quote: null, changePct: null }),
    ]));
    expect(redisClient.setEx).not.toHaveBeenCalled();
  });
});

describe('authenticated market API', () => {
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  app.use((_error: unknown, _req: Request, res: Response, _next: NextFunction) => { res.status(500).json({ error: 'Internal server error' }); });
  const server = createServer(app);
  let base: string;
  const token = jwt.sign({ userId: '00000000-0000-4000-8000-000000000001' }, 'market-fallback-test-secret');
  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  beforeEach(() => {
    jest.mocked(getUserById).mockResolvedValue({ id: '00000000-0000-4000-8000-000000000001', isActive: true } as User);
  });

  it('requires trading auth for GET /api/market/benchmarks and returns live/cached snapshots', async () => {
    expect((await fetch(`${base}/market/benchmarks`)).status).toBe(401);
    expect(axios.get).not.toHaveBeenCalled();
    const headers = { Authorization: `Bearer ${token}` };
    const response = await fetch(`${base}/market/benchmarks`, { headers });
    expect(response.status).toBe(200);
    const body = await response.json() as Awaited<ReturnType<typeof getBenchmarks>>;
    expect(body).toHaveLength(8);
    expect(body[0]).toMatchObject({ id: 'SPX', symbol: '^GSPC', market: 'index', quote: { price: 111 } });
    expect((await fetch(`${base}/market/benchmarks`, { headers })).status).toBe(200);
    expect(axios.get).toHaveBeenCalledTimes(8);
    jest.mocked(getUserById).mockResolvedValue({ isActive: false } as User);
    expect((await fetch(`${base}/market/benchmarks`, { headers })).status).toBe(401);
  });

  it.each([['AAPL', 'us'], ['700.HK', 'hk'], ['600519.SH', 'a'], ['BTC', 'btc'],
    ['^HSI', 'index'], ['GC=F', 'commodity']] satisfies [string, ChartMarket][])('serves quote and indicator charts for %s (%s)', async (symbol, market) => {
    for (const endpoint of ['quote', 'candlesticks']) {
      const response = await fetch(`${base}/market/${endpoint}?${new URLSearchParams({ symbol, market })}`, { headers: { Authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ market });
    }
  });

  it('rejects unsupported chart/order markets', async () => {
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    expect((await fetch(`${base}/market/quote?symbol=AAPL&market=macro`, { headers })).status).toBe(400);
    for (const market of ['index', 'commodity']) {
      expect((await fetch(`${base}/trade/orders`, { method: 'POST', headers,
        body: JSON.stringify({ symbol: 'GC=F', market, direction: 'buy', quantity: 1 }) })).status).toBe(400);
    }
  });
});
