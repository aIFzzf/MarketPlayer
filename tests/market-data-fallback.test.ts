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
import { BENCHMARKS, getMarketClassification, MARKET_LABELS } from '../src/services/market-data/benchmarks';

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
  publicFallback.resetPublicFallbackCooldownsForTests();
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
  it.each(['404', 'empty', 'invalid-quote'])('falls back from an HSTECH %s to the ETF price and session change', async failure => {
    jest.mocked(axios.get).mockImplementation(async url => {
      if (String(url).endsWith('%5EHSTECH')) {
        if (failure === '404') throw Object.assign(new Error('HTTP 404'), { response: { status: 404 } });
        return { data: { chart: { result: failure === 'empty' ? [] : [{ meta: {} }] } } };
      }
      const data = chartResponse();
      Object.assign(data.chart.result[0].meta, { regularMarketPrice: 5.5, chartPreviousClose: 5 });
      return { data };
    });
    const snapshots = await getBenchmarks();
    expect(snapshots.find(item => item.id === 'HSTECH')).toMatchObject({ symbol: '^HSTECH', market: 'index',
      quote: { symbol: '^HSTECH', sourceSymbol: '3033.HK', price: 5.5, prevClose: 5, timestamp: last + 100 },
      changePct: expect.any(Number) });
    expect(snapshots.find(item => item.id === 'HSTECH')?.changePct).toBeCloseTo(10);
    expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('/3033.HK'),
      expect.objectContaining({ params: { interval: '1d', range: '1d' } }));
  });

  it('prefers a valid HSTECH quote and returns null if both HSTECH and the ETF are unavailable', async () => {
    expect(await publicFallback.quote('^HSTECH', 'index')).toMatchObject({ symbol: '^HSTECH', price: 111 });
    expect(axios.get).toHaveBeenCalledTimes(1);
    jest.mocked(axios.get).mockClear().mockResolvedValue({ data: { chart: { result: null } } });
    expect(await publicFallback.quote('^HSTECH', 'index')).toBeNull();
    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  it('cools down ^HSTECH after HTTP 404 and falls back to 3033.HK for quote, candlesticks, and 5m bars', async () => {
    jest.mocked(axios.get).mockImplementation(async url => {
      if (String(url).endsWith('%5EHSTECH')) {
        throw Object.assign(new Error('Request failed with status code 404'), { response: { status: 404 } });
      }
      const data = chartResponse();
      Object.assign(data.chart.result[0].meta, { regularMarketPrice: 5.5, chartPreviousClose: 5 });
      return { data };
    });

    // First call hits ^HSTECH (404), enters 60m cooldown, and falls back to 3033.HK
    const firstQuote = await publicFallback.quote('^HSTECH', 'index');
    expect(firstQuote).toMatchObject({ symbol: '^HSTECH', sourceSymbol: '3033.HK', price: 5.5 });
    expect(axios.get).toHaveBeenCalledTimes(2);

    // Subsequent calls during cooldown skip ^HSTECH completely and fetch 3033.HK directly
    jest.mocked(axios.get).mockClear();
    const secondQuote = await publicFallback.quote('^HSTECH', 'index');
    expect(secondQuote).toMatchObject({ symbol: '^HSTECH', sourceSymbol: '3033.HK', price: 5.5 });
    expect(await publicFallback.candlesticks('^HSTECH', 'index', '1d')).toEqual(expectedBars);
    expect(await publicFallback.fiveMinuteBars('^HSTECH', 'index')).toEqual(expectedBars);
    expect(axios.get).toHaveBeenCalledTimes(3);
    for (const [url] of jest.mocked(axios.get).mock.calls) {
      expect(String(url)).toContain('/3033.HK');
      expect(String(url)).not.toContain('%5EHSTECH');
    }
  });

  it('falls back to 3033.HK for ^HSTECH candlesticks when Yahoo returns empty bars', async () => {
    jest.mocked(axios.get).mockImplementation(async url => {
      if (String(url).endsWith('%5EHSTECH')) {
        return { data: { chart: { result: [] } } };
      }
      return { data: chartResponse() };
    });
    const analysis = await getMarketAnalysis('^HSTECH', 'index', '1d');
    expect(analysis.candlesticks).toEqual(expectedBars);
    expect(analysis.quote).toMatchObject({ symbol: '^HSTECH', sourceSymbol: '3033.HK' });
    expect(analysis.macd).toBeDefined();
  });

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
    ['1d', '1d', '2y'], ['1w', '1wk', '10y'], ['1m', '1mo', 'max'],
  ] as const)('parses %s OHLCV without null sessions', async (timeframe, interval, range) => {
    expect(await publicFallback.candlesticks('AAPL.US', 'us', timeframe)).toEqual(expectedBars);
    expect(axios.get).toHaveBeenCalledWith('https://query1.finance.yahoo.com/v8/finance/chart/AAPL', {
      params: { interval, range }, timeout: 8000,
      headers: { 'User-Agent': expect.any(String), Accept: 'application/json' },
    });
  });

  it('recovers the latest bar close from meta.regularMarketPrice when Yahoo leaves latest close null, without filling mid-history or stale holes', async () => {
    const mid = first + 43200;
    const data = {
      chart: {
        error: null,
        result: [{
          meta: {
            regularMarketPrice: 118,
            regularMarketTime: last + 23400,
            regularMarketVolume: 2500,
          },
          timestamp: [first, mid, last],
          indicators: {
            quote: [{
              open: [100, 106, 110],
              high: [110, 108, 117],
              low: [95, 104, 109],
              close: [105, null, null],
              volume: [1000, null, null],
            }],
          },
        }],
      },
    };
    jest.mocked(axios.get).mockResolvedValue({ data });
    expect(await publicFallback.candlesticks('PLTR.US', 'us', '1d')).toEqual([
      { timestamp: first, open: 100, high: 110, low: 95, close: 105, volume: 1000 },
      { timestamp: last, open: 110, high: 118, low: 109, close: 118, volume: 2500 },
    ]);

    // If meta.regularMarketTime is outside the latest bar's session window, do not attach stale price.
    data.chart.result[0].meta.regularMarketTime = last + 200000;
    expect(await publicFallback.candlesticks('PLTR.US', 'us', '1d')).toEqual([
      { timestamp: first, open: 100, high: 110, low: 95, close: 105, volume: 1000 },
    ]);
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
    ['7203', 'jp', '7203.T'], ['7203.t', 'jp', '7203.T'], ['130a.t', 'jp', '130A.T'],
    ['SAP.DE', 'eu', 'SAP.DE'], ['SHEL.L', 'eu', 'SHEL.L'], ['MC.PA', 'eu', 'MC.PA'],
    ['005930', 'kr', '005930.KS'], ['005930.ks', 'kr', '005930.KS'], ['247540.kq', 'kr', '247540.KQ'],
    ['ETH', 'crypto', 'ETH-USD'], ['sol-usd', 'crypto', 'SOL-USD'], ['btc', 'crypto', 'BTC-USD'],
    ['^N225', 'jp', '^N225'], ['^GDAXI', 'eu', '^GDAXI'], ['^KS11', 'kr', '^KS11'],
    ['^tnx', 'macro', '^TNX'], ['IRX', 'macro', '^IRX'], ['dxy', 'macro', 'DX-Y.NYB'],
    ['dx-y.nyb', 'macro', 'DX-Y.NYB'], ['jpy=x', 'fx', 'JPY=X'], ['USD/JPY', 'fx', 'JPY=X'],
    ['EUR=X', 'fx', 'EUR=X'], ['USD/EUR', 'fx', 'EUR=X'], ['EUR/USD', 'fx', 'EURUSD=X'],
    ['EURUSD=X', 'fx', 'EURUSD=X'], ['USD/CNY', 'fx', 'CNY=X'], ['CNY=X', 'fx', 'CNY=X'],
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

  it('rotates from query1 to query2 when query1 returns a transient error', async () => {
    jest.mocked(axios.get).mockImplementation(async url => {
      if (String(url).includes('query1.finance.yahoo.com')) {
        throw Object.assign(new Error('HTTP 503'), { response: { status: 503 } });
      }
      return { data: chartResponse() };
    });
    expect(await publicFallback.candlesticks('AAPL', 'us', '1d')).toEqual(expectedBars);
    expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('query1.finance.yahoo.com'), expect.any(Object));
    expect(axios.get).toHaveBeenCalledWith(expect.stringContaining('query2.finance.yahoo.com'), expect.any(Object));
  });

  it('cools down Yahoo on HTTP 403 and falls back to Sina US for daily/weekly/monthly bars and quotes (preserving BRK.B)', async () => {
    jest.mocked(axios.get).mockImplementation(async (url, cfg) => {
      const target = String(url);
      if (target.includes('finance.yahoo.com')) {
        throw Object.assign(new Error('HTTP 403'), { response: { status: 403 } });
      }
      if (target.includes('stock.finance.sina.com.cn/usstock')) {
        const sym = (cfg?.params as { symbol?: string })?.symbol;
        const rows = [
          { d: '2026-12-18', o: '100', h: '105', l: '99', c: '104', v: '1000' },
          { d: '2026-12-21', o: '104', h: '110', l: '103', c: '108', v: '1200' },
          { d: '2026-12-22', o: '108', h: '112', l: '107', c: '111', v: '1500' },
        ];
        return { data: `/*guard*/\ndata(${JSON.stringify(rows)}); // ${sym}` };
      }
      throw new Error(`Unexpected URL: ${target}`);
    });

    const daily = await publicFallback.candlesticks('BRK.B', 'us', '1d');
    expect(daily).toHaveLength(3);
    expect(daily[2]).toEqual({
      timestamp: Date.parse('2026-12-22T00:00:00Z') / 1000,
      open: 108,
      high: 112,
      low: 107,
      close: 111,
      volume: 1500,
    });
    expect(axios.get).toHaveBeenCalledWith(
      expect.stringContaining('stock.finance.sina.com.cn/usstock'),
      expect.objectContaining({ params: expect.objectContaining({ symbol: 'BRK.B' }) }),
    );

    // Subsequent calls during 15m Yahoo cooldown skip Yahoo completely and aggregate weekly/monthly + quote
    jest.mocked(axios.get).mockClear();
    const weekly = await publicFallback.candlesticks('AAPL.US', 'us', '1w');
    expect(weekly).toEqual([
      {
        timestamp: Date.parse('2026-12-14T00:00:00Z') / 1000,
        open: 100,
        high: 105,
        low: 99,
        close: 104,
        volume: 1000,
      },
      {
        timestamp: Date.parse('2026-12-21T00:00:00Z') / 1000,
        open: 104,
        high: 112,
        low: 103,
        close: 111,
        volume: 2700,
      },
    ]);
    const monthly = await publicFallback.candlesticks('AAPL.US', 'us', '1m');
    expect(monthly).toEqual([
      {
        timestamp: Date.parse('2026-12-01T00:00:00Z') / 1000,
        open: 100,
        high: 112,
        low: 99,
        close: 111,
        volume: 3700,
      },
    ]);
    const q = await publicFallback.quote('AAPL', 'us');
    expect(q).toMatchObject({ symbol: 'AAPL.US', market: 'us', price: 111, prevClose: 108, open: 108 });
    for (const [calledUrl] of jest.mocked(axios.get).mock.calls) {
      expect(String(calledUrl)).not.toContain('finance.yahoo.com');
    }
  });

  it('falls back to Tencent for HK, A-share, and HSTECH/HSI bars and quotes on Yahoo 429', async () => {
    jest.mocked(axios.get).mockImplementation(async (url, cfg) => {
      const target = String(url);
      if (target.includes('finance.yahoo.com')) {
        throw Object.assign(new Error('HTTP 429'), { response: { status: 429 } });
      }
      if (target.includes('web.ifzq.gtimg.cn')) {
        const param = String((cfg?.params as { param?: string })?.param || '');
        const sym = param.split(',')[0];
        const qt: Record<number, string> = { 3: '359.5', 4: '355.0', 5: '356.0', 33: '362.0', 34: '354.5', 36: '12345' };
        const qtArr = Array.from({ length: 38 }, (_, i) => qt[i] ?? '0');
        return {
          data: {
            code: 0,
            data: {
              [sym]: {
                qfqday: [
                  ['2026-12-23', '350', '355', '358', '349', '10000'],
                  ['2026-12-24', '356', '359', '361', '354.5', '12000'],
                ],
                qt: { [sym]: qtArr },
              },
            },
          },
        };
      }
      throw new Error(`Unexpected URL: ${target}`);
    });

    const hkBars = await publicFallback.candlesticks('700.HK', 'hk', '1d');
    expect(hkBars).toHaveLength(2);
    expect(hkBars[1]).toMatchObject({ open: 356, close: 359, high: 361, low: 354.5, volume: 12000 });
    expect(await publicFallback.quote('700.HK', 'hk')).toMatchObject({
      symbol: '700.HK',
      price: 359.5,
      prevClose: 355,
      high: 362,
      low: 354.5,
      volume: 12345,
    });
    expect(await publicFallback.candlesticks('600519.SH', 'a', '1d')).toHaveLength(2);
    expect(await publicFallback.candlesticks('^HSTECH', 'index', '1d')).toHaveLength(2);
  });

  it('falls back to Sina futures (with HG=F cents-to-dollars scaling) and Coinbase crypto on Yahoo 403', async () => {
    jest.mocked(axios.get).mockImplementation(async (url, cfg) => {
      const target = String(url);
      if (target.includes('finance.yahoo.com')) {
        throw Object.assign(new Error('HTTP 403'), { response: { status: 403 } });
      }
      if (target.includes('GlobalFuturesService.getGlobalFuturesDailyKLine')) {
        const code = (cfg?.params as { symbol?: string })?.symbol;
        const rows = code === 'HG'
          ? [
              { date: '2026-12-23', open: '540', high: '548', low: '538', close: '545', volume: '0' },
              { date: '2026-12-24', open: '546', high: '555', low: '544', close: '551', volume: '0' },
            ]
          : [
              { date: '2026-12-23', open: '3610', high: '3640', low: '3580', close: '3635', volume: '0' },
              { date: '2026-12-24', open: '3640', high: '3677', low: '3621', close: '3651', volume: '0' },
            ];
        return { data: `var _x=(${JSON.stringify(rows)});` };
      }
      if (target.includes('api.exchange.coinbase.com/products/BTC-USD/candles')) {
        return {
          data: [
            [1798156800, 48000, 50000, 48500, 49500, 910],
            [1798070400, 47000, 49000, 47500, 48500, 820],
          ],
        };
      }
      throw new Error(`Unexpected URL: ${target}`);
    });

    const goldBars = await publicFallback.candlesticks('GC=F', 'commodity', '1d');
    expect(goldBars).toHaveLength(2);
    expect(goldBars[1].close).toBe(3651);

    const copperQuote = await publicFallback.quote('HG=F', 'commodity');
    expect(copperQuote).toMatchObject({ symbol: 'HG=F', market: 'commodity' });
    expect(copperQuote?.price).toBeCloseTo(5.51);
    expect(copperQuote?.prevClose).toBeCloseTo(5.45);

    const btcBars = await publicFallback.candlesticks('BTC', 'btc', '1d');
    expect(btcBars).toHaveLength(2);
    expect(btcBars[0].timestamp).toBe(1798070400);
    expect(btcBars[1].close).toBe(49500);
    expect(await publicFallback.quote('BTC', 'btc')).toMatchObject({
      symbol: 'BTC-USD',
      market: 'btc',
      price: 49500,
      prevClose: 48500,
    });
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

  it.each([['BTC', 'btc'], ['^GSPC', 'index'], ['GC=F', 'commodity'],
    ['7203.T', 'jp'], ['SAP.DE', 'eu'], ['005930.KS', 'kr'], ['247540.KQ', 'kr'],
    ['ETH-USD', 'crypto'], ['SOL-USD', 'crypto'],
    ['^TNX', 'macro'], ['^IRX', 'macro'], ['DX-Y.NYB', 'macro'],
    ['JPY=X', 'fx'], ['EUR=X', 'fx'], ['EURUSD=X', 'fx'], ['CNY=X', 'fx'],
  ] as const)('routes %s directly to public data, including analysis', async (symbol, market) => {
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

  it.each([
    ['7203.t', 'jp', '7203.T'], ['sap.de', 'eu', 'SAP.DE'], ['005930.ks', 'kr', '005930.KS'],
    ['247540.kq', 'kr', '247540.KQ'], ['eth', 'crypto', 'ETH-USD'],
    ['tnx', 'macro', '^TNX'], ['irx', 'macro', '^IRX'], ['dxy', 'macro', 'DX-Y.NYB'],
    ['USDJPY', 'fx', 'JPY=X'], ['USDEUR', 'fx', 'EUR=X'], ['EURUSD', 'fx', 'EURUSD=X'], ['USDCNY', 'fx', 'CNY=X'],
  ] as const)('shares cache identities and supports every timeframe for %s', async (symbol, market, normalized) => {
    const quote = await getQuote(symbol, market);
    expect(await getQuote(normalized, market)).toEqual(quote);
    for (const timeframe of ['1d', '1w', '1m'] as const) {
      expect(await getCandlesticks(symbol, market, timeframe)).toEqual(expectedBars);
      expect(await getCandlesticks(normalized, market, timeframe)).toEqual(expectedBars);
    }
    expect(axios.get).toHaveBeenCalledTimes(4);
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
    expect(normalizeSymbol(' dji ', 'index')).toBe('^DJI');
    expect(normalizeSymbol('SPX', 'index')).toBe('^GSPC');
    expect(normalizeSymbol('GSPC', 'index')).toBe('^GSPC');
    expect(normalizeSymbol('SSE', 'index')).toBe('000001.SS');
    expect(normalizeSymbol('DJI', 'us')).toBe('DJI.US');
    expect(() => normalizeSymbol('AAPL', 'index')).toThrow();
    expect(normalizeSymbol('600519.SS', 'a')).toBe('600519.SH');
    expect(normalizeSymbol('000001.SS', 'index')).toBe('000001.SS');
    expect(normalizeSymbol('000001', 'a')).toBe('000001.SZ');
    expect(() => normalizeSymbol('^GSPC', 'us')).toThrow();
    expect(() => normalizeSymbol('GC=F', 'a')).toThrow();
    for (const market of ['index', 'commodity', 'jp', 'eu', 'kr', 'crypto']) {
      expect(directOrderSchema.safeParse({ market, symbol: 'GC=F', direction: 'buy', quantity: 1 }).success).toBe(false);
    }
  });
});

describe('benchmark snapshots', () => {
  const expectedGroups = {
    us: ['^GSPC', '^IXIC', '^DJI'], hk: ['^HSI', '^HSTECH'], a: ['000001.SS', '399001.SZ'],
    jp: ['^N225'], eu: ['^STOXX50E', '^GDAXI', '^FTSE'], kr: ['^KS11', '^KQ11'],
    crypto: ['BTC-USD', 'ETH-USD', 'SOL-USD'], commodity: ['GC=F', 'CL=F', 'SI=F'],
    macro: ['^TNX', '^IRX', 'DX-Y.NYB', 'JPY=X', 'EUR=X', 'EURUSD=X', 'CNY=X'],
  };

  it.each(Object.entries(expectedGroups))('classifies and loads every %s benchmark and chart', async (group, symbols) => {
    const snapshots = (await getBenchmarks()).filter(item => item.group === group);
    expect(snapshots.map(item => item.symbol)).toEqual(symbols);
    for (const item of snapshots) {
      expect(item.marketLabel).toBe(MARKET_LABELS[item.group]);
      expect(item.quote?.price).toBe(111);
      expect(normalizeSymbol(item.symbol.toLowerCase(), item.market)).toBe(item.symbol);
      expect(getMarketClassification(item.symbol, item.market)).toEqual({ group, marketLabel: item.marketLabel });
      for (const timeframe of ['1d', '1w', '1m'] as const) {
        const analysis = await getMarketAnalysis(item.symbol, item.market, timeframe);
        expect(analysis).toMatchObject({ group, marketLabel: item.marketLabel, candlesticks: expectedBars });
        expect(axios.get).toHaveBeenCalledWith(expect.stringContaining(encodeURIComponent(item.symbol)), expect.any(Object));
      }
    }
    expect(longbridge.quote).not.toHaveBeenCalled();
    expect(longbridge.candlesticks).not.toHaveBeenCalled();
  });

  it('retains all members when one provider call rejects and another returns null', async () => {
    const original = publicFallback.quote;
    jest.spyOn(publicFallback, 'quote').mockImplementation(async (symbol, market) => {
      if (symbol === '^IXIC') throw new Error('unavailable');
      if (symbol === 'SI=F') return null;
      return original(symbol, market);
    });
    const snapshots = await getBenchmarks();
    expect(snapshots.map(item => item.id)).toEqual(BENCHMARKS.map(item => item.id));
    expect(snapshots.filter(item => item.quote)).toHaveLength(BENCHMARKS.length - 2);
    expect(snapshots[1]).toMatchObject({ quote: null, changePct: null });
    expect(snapshots.find(item => item.id === 'SILVER')).toMatchObject({ quote: null, changePct: null });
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
      expect.objectContaining({ id: 'TNX', quote: null, changePct: null, rateSpread: expect.objectContaining({ value: null }) }),
    ]));
    expect(redisClient.setEx).not.toHaveBeenCalled();
  });

  it.each([[4.25, 4.5, -25], [4.5, 4.25, 25], [0, 0, 0], [-0.1, 0, -10]])(
    'computes the 10Y-3M spread in basis points from %s%% and %s%% yields', async (long, short, expected) => {
      const original = publicFallback.quote;
      jest.spyOn(publicFallback, 'quote').mockImplementation(async (symbol, market) => {
        const quote = await original(symbol, market);
        return quote && { ...quote, price: symbol === '^TNX' ? long : symbol === '^IRX' ? short : quote.price };
      });
      const snapshot = (await getBenchmarks()).find(item => item.id === 'TNX')!;
      expect(snapshot.quote?.price).toBe(long); // No provider yield scaling.
      expect(snapshot.display).toMatchObject({ unit: 'percent', precision: 3 });
      expect(snapshot.rateSpread).toMatchObject({ label: '10Y-3M 美债利差', longSymbol: '^TNX', shortSymbol: '^IRX', unit: 'bp' });
      expect(snapshot.rateSpread?.value).toBeCloseTo(expected);
    },
  );

  it.each(['^TNX', '^IRX'])('leaves the spread unavailable when %s is missing and recovers on the next read', async missing => {
    const original = publicFallback.quote;
    const mock = jest.spyOn(publicFallback, 'quote').mockImplementation(async (symbol, market) =>
      symbol === missing ? null : original(symbol, market));
    expect((await getBenchmarks()).find(item => item.id === 'TNX')?.rateSpread?.value).toBeNull();
    mock.mockImplementation(original);
    expect((await getBenchmarks()).find(item => item.id === 'TNX')?.rateSpread?.value).toBe(0);
  });

  it('keeps USD/EUR and EUR/USD directions, quotes and cache keys distinct', async () => {
    jest.mocked(axios.get).mockImplementation(async url => {
      const data = chartResponse();
      data.chart.result[0].meta.regularMarketPrice = String(url).endsWith('EUR%3DX') ? 0.9234 : 1.083;
      return { data };
    });
    const snapshots = await getBenchmarks();
    expect(snapshots.find(item => item.id === 'USDEUR')).toMatchObject({ symbol: 'EUR=X', quote: { price: 0.9234 },
      display: { baseCurrency: 'USD', quoteCurrency: 'EUR' } });
    expect(snapshots.find(item => item.id === 'EURUSD')).toMatchObject({ symbol: 'EURUSD=X', quote: { price: 1.083 },
      display: { baseCurrency: 'EUR', quoteCurrency: 'USD' } });
    expect(entries.has('market-data:quote:fx:EUR=X')).toBe(true);
    expect(entries.has('market-data:quote:fx:EURUSD=X')).toBe(true);
  });
});

describe('multi-market symbol validation', () => {
  it.each([
    ['7203.KS', 'jp'], ['005930.T', 'kr'], ['247540.HK', 'kr'], ['7203.T', 'eu'],
    ['SAP', 'eu'], ['^N225', 'kr'], ['^KS11', 'eu'], ['^UNKNOWN', 'index'],
    ['ETH-USD', 'btc'], ['ETH-USDT', 'crypto'], ['../ETH', 'crypto'],
    ['7203.T', 'us'], ['005930.KS', 'us'], ['SAP.DE', 'us'],
    ['^TNX', 'fx'], ['JPY=X', 'macro'], ['DX-Y.NYB', 'fx'], ['^TNX', 'us'],
    ['CNY=X', 'us'], ['AAPL', 'macro'], ['GBP=X', 'fx'], ['../../JPY=X', 'fx'],
    ['EURUSD=X/../CNY=X', 'fx'], ['__proto__', 'fx'], ['^TNX?range=1y', 'macro'],
  ] as const)('rejects cross-market or malformed %s (%s)', (symbol, market) => {
    expect(() => normalizeSymbol(symbol, market)).toThrow();
  });

  it.each([
    [' us.aapl ', 'us', 'AAPL.US'], [' hk.00700 ', 'hk', '700.HK'], [' sh.600519 ', 'a', '600519.SH'],
    [' 7203.t ', 'jp', '7203.T'], [' sap.de ', 'eu', 'SAP.DE'], [' 005930.ks ', 'kr', '005930.KS'],
    [' eth-usd ', 'crypto', 'ETH-USD'],
    [' ^tnx ', 'macro', '^TNX'], [' tnx ', 'macro', '^TNX'], [' irx ', 'macro', '^IRX'],
    [' dxy ', 'macro', 'DX-Y.NYB'], [' dx-y.nyb ', 'macro', 'DX-Y.NYB'],
    [' jpy=x ', 'fx', 'JPY=X'], [' usd/jpy ', 'fx', 'JPY=X'], [' USDJPY ', 'fx', 'JPY=X'],
    [' eur=x ', 'fx', 'EUR=X'], [' usd/eur ', 'fx', 'EUR=X'], [' USDEUR ', 'fx', 'EUR=X'],
    [' eurusd=x ', 'fx', 'EURUSD=X'], [' eur/usd ', 'fx', 'EURUSD=X'], [' EURUSD ', 'fx', 'EURUSD=X'],
    [' cny=x ', 'fx', 'CNY=X'], [' usd/cny ', 'fx', 'CNY=X'], [' USDCNY ', 'fx', 'CNY=X'],
  ] as const)('normalizes %s (%s) idempotently', (symbol, market, expected) => {
    expect(normalizeSymbol(symbol, market)).toBe(expected);
    expect(normalizeSymbol(expected, market)).toBe(expected);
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

  it.each(['1d', '1w', '1m'])('preserves extended %s history and EMA/KDJ series through the API and cache', async timeframe => {
    const timestamps = Array.from({ length: 600 }, (_, i) => first + i * 86400);
    const values = (value: number) => timestamps.map(() => value);
    jest.mocked(axios.get).mockResolvedValue({ data: { chart: { result: [{ timestamp: timestamps,
      indicators: { quote: [{ open: values(100), high: values(110), low: values(90), close: values(105), volume: values(1000) }] },
    }] } } });
    const url = `${base}/market/candlesticks?symbol=AAPL&market=us&timeframe=${timeframe}`;
    const headers = { Authorization: `Bearer ${token}` };
    for (let request = 0; request < 2; request++) {
      const response = await fetch(url, { headers });
      expect(response.status).toBe(200);
      const body = await response.json() as Awaited<ReturnType<typeof getMarketAnalysis>>;
      expect(body.candlesticks).toHaveLength(600);
      expect(body.candlesticks[0].timestamp).toBe(timestamps[0]);
      expect(body.candlesticks[599].timestamp).toBe(timestamps[599]);
      expect(body.ema[20].series).toHaveLength(600);
      expect(body.ema[120].series).toHaveLength(600);
      expect(body.ema[120].latest?.value).toBe(105);
      expect(body.kdj.series).toHaveLength(600);
      expect(body.kdj.latest?.k).toBeCloseTo(75);
    }
    expect(longbridge.candlesticks).toHaveBeenCalledTimes(1);
    expect(axios.get).toHaveBeenCalledTimes(2); // One history and one session quote; second request is cached.
  });

  it('requires trading auth for GET /api/market/benchmarks and returns live/cached snapshots', async () => {
    expect((await fetch(`${base}/market/benchmarks`)).status).toBe(401);
    expect(axios.get).not.toHaveBeenCalled();
    const headers = { Authorization: `Bearer ${token}` };
    const response = await fetch(`${base}/market/benchmarks`, { headers });
    expect(response.status).toBe(200);
    const body = await response.json() as Awaited<ReturnType<typeof getBenchmarks>>;
    expect(body).toHaveLength(BENCHMARKS.length);
    expect(body[0]).toMatchObject({ id: 'SPX', symbol: '^GSPC', market: 'index', quote: { price: 111 } });
    expect(body.filter(item => item.group === 'macro').map(item => item.symbol))
      .toEqual(['^TNX', '^IRX', 'DX-Y.NYB', 'JPY=X', 'EUR=X', 'EURUSD=X', 'CNY=X']);
    expect(body.find(item => item.id === 'TNX')).toMatchObject({ marketLabel: '宏观/汇率', display: { unit: 'percent' },
      rateSpread: { label: '10Y-3M 美债利差', value: 0, unit: 'bp' } });
    expect((await fetch(`${base}/market/benchmarks`, { headers })).status).toBe(200);
    expect(axios.get).toHaveBeenCalledTimes(BENCHMARKS.length);
    jest.mocked(getUserById).mockResolvedValue({ isActive: false } as User);
    expect((await fetch(`${base}/market/benchmarks`, { headers })).status).toBe(401);
  });

  it.each([['AAPL', 'us'], ['700.HK', 'hk'], ['600519.SH', 'a'], ['BTC', 'btc'],
    ['^HSI', 'index'], ['GC=F', 'commodity'], ['7203.T', 'jp'], ['SAP.DE', 'eu'],
    ['005930.KS', 'kr'], ['247540.KQ', 'kr'], ['ETH-USD', 'crypto'], ['SOL-USD', 'crypto'],
    ['DXY', 'macro'], ['USD/JPY', 'fx'], ['USD/EUR', 'fx'], ['EUR/USD', 'fx'], ['USD/CNY', 'fx'],
    ...BENCHMARKS.map(item => [item.symbol, item.market] as [string, ChartMarket]),
  ] satisfies [string, ChartMarket][])('serves quote and indicator charts for %s (%s)', async (symbol, market) => {
    for (const endpoint of ['quote', 'candlesticks']) {
      const response = await fetch(`${base}/market/${endpoint}?${new URLSearchParams({ symbol, market })}`, { headers: { Authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ market, ...getMarketClassification(symbol, market) });
      if (market === 'macro' || market === 'fx') {
        expect(body).toMatchObject({ group: 'macro', marketLabel: '宏观/汇率', display: expect.objectContaining({ precision: expect.any(Number) }) });
      }
    }
  });

  it('resolves DJI to the US Dow Jones index on both chart and quote requests', async () => {
    for (const endpoint of ['quote', 'candlesticks']) {
      const response = await fetch(`${base}/market/${endpoint}?symbol=DJI&market=index`, { headers: { Authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ market: 'index', symbol: '^DJI', group: 'us' });
    }
  });

  it('rejects unsupported chart/order markets', async () => {
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    expect((await fetch(`${base}/market/quote?symbol=AAPL&market=macro`, { headers })).status).toBe(400);
    for (const market of ['index', 'commodity', 'jp', 'eu', 'kr', 'crypto', 'macro', 'fx']) {
      expect((await fetch(`${base}/trade/orders`, { method: 'POST', headers,
        body: JSON.stringify({ symbol: 'GC=F', market, direction: 'buy', quantity: 1 }) })).status).toBe(400);
    }
  });

  it.each([['7203.KS', 'jp'], ['SAP', 'eu'], ['005930.T', 'kr'], ['ETH-USDT', 'crypto'],
    ['JPY=X', 'macro'], ['^TNX', 'fx'], ['CNY=X', 'us'], ['../../EUR=X', 'fx'], ['^UNKNOWN', 'macro'],
  ])('rejects invalid symbols on quote and chart endpoints: %s (%s)', async (symbol, market) => {
    for (const endpoint of ['quote', 'candlesticks']) {
      const response = await fetch(`${base}/market/${endpoint}?${new URLSearchParams({ symbol, market })}`,
        { headers: { Authorization: `Bearer ${token}` } });
      expect(response.status).toBe(400);
    }
    expect(axios.get).not.toHaveBeenCalled();
  });
});
