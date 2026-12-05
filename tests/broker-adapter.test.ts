import type { PushQuoteEvent } from 'longport';
import { config } from '../src/config';
import { redisClient } from '../src/db/redis';
import { getBrokerAdapter, getAccountSnapshot, getAccountSnapshotForOrder, invalidatePositionCache } from '../src/services/broker';
import { getLongbridgeContext, LongbridgeFundsInfo, LongbridgePositionItem } from '../src/services/longbridge/connection';
import * as futu from '../src/services/futu/position';
import * as quotes from '../src/services/longbridge/quote';
import * as marketData from '../src/services/market-data';

jest.mock('../src/config', () => ({ config: {
  PREFERRED_BROKER: 'longbridge', COLD_START_MODE: false,
  LONGPORT_APP_KEY: 'key', LONGPORT_APP_SECRET: 'secret', LONGPORT_ACCESS_TOKEN: 'token',
} }));
jest.mock('../src/db/queries', () => ({ getBrokerAccount: jest.fn(async () => null) }));
jest.mock('../src/db/redis', () => ({ redisClient: { get: jest.fn(), setEx: jest.fn(), del: jest.fn() } }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../src/services/longbridge/connection', () => ({ getLongbridgeContext: jest.fn() }));
jest.mock('../src/services/market-data/public-fallback', () => ({
  quote: jest.fn(async () => null), candlesticks: jest.fn(async () => []),
}));
jest.mock('../src/services/futu/position', () => ({
  getAccountSnapshot: jest.fn(), getAccountSnapshotForOrder: jest.fn(), invalidatePositionCache: jest.fn(),
}));
jest.mock('longport', () => ({
  Config: { fromEnv: jest.fn() },
  QuoteContext: { new: jest.fn(async () => mockQuoteContext) },
}));

const entries = new Map<string, string>();
const decimal = (value: number) => ({ toNumber: () => value });
const mockQuoteData = {
  symbol: 'AAPL.US', lastDone: decimal(20), prevClose: decimal(18),
  open: decimal(18), high: decimal(21), low: decimal(17), volume: 100, turnover: decimal(2000),
  timestamp: new Date('2026-01-01T00:00:00Z'),
};
let mockPush: (error: Error | null, event: PushQuoteEvent) => void;
const mockQuoteContext = {
  quote: jest.fn(async () => [mockQuoteData]),
  candlesticks: jest.fn(async () => [{ ...mockQuoteData, close: decimal(20) }]),
  staticInfo: jest.fn(async () => [{ symbol: 'AAPL.US', currency: 'USD', lotSize: 1, totalShares: 200, circulatingShares: 100 }]),
  calcIndexes: jest.fn(async () => [{ symbol: 'AAPL.US', turnoverRate: decimal(2) }]),
  setOnQuote: jest.fn((callback: typeof mockPush) => { mockPush = callback; }),
  subscribe: jest.fn<Promise<void>, [string[], number[]]>(async () => {}),
  unsubscribe: jest.fn<Promise<void>, [string[], number[]]>(async () => {}),
};
const balance: LongbridgeFundsInfo = {
  netAssets: 1000, totalCash: 800, currency: 'USD', cashInfos: [{ currency: 'USD', availableCash: 750 }],
};
const holding: LongbridgePositionItem = { symbol: 'AAPL.US', quantity: 10, costPrice: 15, currency: 'USD' };
const mockTradeContext = {
  accountBalance: jest.fn<Promise<LongbridgeFundsInfo[]>, [string?]>(async () => [balance]),
  stockPositions: jest.fn<Promise<LongbridgePositionItem[]>, []>(async () => [holding]),
  submitOrder: jest.fn(), cancelOrder: jest.fn(), todayOrders: jest.fn(), close: jest.fn(),
  orderDetail: jest.fn(), subscribeOrderUpdates: jest.fn(),
};

beforeEach(() => {
  jest.clearAllMocks();
  entries.clear();
  config.PREFERRED_BROKER = 'longbridge';
  config.COLD_START_MODE = false;
  config.LONGPORT_APP_KEY = 'key';
  jest.mocked(getLongbridgeContext).mockResolvedValue(mockTradeContext);
  mockTradeContext.accountBalance.mockResolvedValue([balance]);
  mockTradeContext.stockPositions.mockResolvedValue([holding]);
  jest.mocked(redisClient.get).mockImplementation(async (...args: unknown[]) => entries.get(String(args[0])) ?? null);
  jest.mocked(redisClient.setEx).mockImplementation(async (...args: unknown[]) => {
    entries.set(String(args[0]), String(args[2]));
    return 'OK';
  });
  jest.mocked(redisClient.del).mockImplementation(async (...args: unknown[]) => Number(entries.delete(String(args[0]))));
});

describe('broker adapter routing and live snapshots', () => {
  it('routes to the preferred broker and values actual Longbridge holdings', async () => {
    const snapshot = await getAccountSnapshot('user');
    expect(getBrokerAdapter().broker).toBe('longbridge');
    expect(mockTradeContext.accountBalance).toHaveBeenCalledWith();
    expect(mockTradeContext.stockPositions).toHaveBeenCalledWith();
    expect(snapshot).toMatchObject({ broker: 'longbridge', totalAssets: 1000, availableCash: 750, currency: 'USD', totalPositionPct: 20, unrealizedPnl: 50, source: 'live' });
    expect(snapshot.positions[0]).toMatchObject({ symbol: 'AAPL.US', market: 'us', quantity: 10, costPrice: 15, currentPrice: 20, marketValue: 200, unrealizedPnl: 50, positionPct: 20, currency: 'USD' });
    expect(futu.getAccountSnapshot).not.toHaveBeenCalled();
  });

  it('supports Futu defaults, explicit broker overrides, fresh reads and invalidation', async () => {
    config.PREFERRED_BROKER = 'futu';
    expect(getBrokerAdapter().broker).toBe('futu');
    await getAccountSnapshot('user', undefined, true);
    expect(futu.getAccountSnapshot).toHaveBeenCalledWith('user', 'futu', true);
    await getAccountSnapshotForOrder('user');
    expect(futu.getAccountSnapshotForOrder).toHaveBeenCalledWith('user', 'futu');
    await invalidatePositionCache('user');
    expect(futu.invalidatePositionCache).toHaveBeenCalledWith('user', 'futu');
    await getAccountSnapshot('user', 'longbridge');
    expect(getLongbridgeContext).toHaveBeenCalledTimes(1);
  });

  it('hydrates cached Dates, bypasses cache before orders and invalidates the right key', async () => {
    await getAccountSnapshot('user');
    const cached = await getAccountSnapshot('user');
    expect(cached.source).toBe('cache');
    expect(cached.fetchedAt).toBeInstanceOf(Date);
    expect(getLongbridgeContext).toHaveBeenCalledTimes(1);
    await getAccountSnapshotForOrder('user');
    expect(getLongbridgeContext).toHaveBeenCalledTimes(2);
    await invalidatePositionCache('user');
    expect(redisClient.del).toHaveBeenCalledWith('position:cache:user:longbridge');
    await getAccountSnapshot('user');
    expect(getLongbridgeContext).toHaveBeenCalledTimes(3);
  });

  it.each(['cold', 'credentials'])('does not call live APIs or cache when disabled by %s', async mode => {
    if (mode === 'cold') config.COLD_START_MODE = true;
    else config.LONGPORT_APP_KEY = undefined;
    expect((await getAccountSnapshot('user')).positions).toEqual([]);
    expect(getLongbridgeContext).not.toHaveBeenCalled();
    expect(redisClient.get).not.toHaveBeenCalled();
    expect(redisClient.setEx).not.toHaveBeenCalled();
  });

  it('keeps live reads working without Redis and refreshes malformed cache entries', async () => {
    jest.mocked(redisClient.get).mockRejectedValueOnce(new Error('offline'));
    jest.mocked(redisClient.setEx).mockRejectedValueOnce(new Error('offline'));
    expect((await getAccountSnapshot('user')).source).toBe('live');
    entries.set('position:cache:user:longbridge', 'invalid JSON');
    expect((await getAccountSnapshot('user')).totalAssets).toBe(1000);
  });

  it('propagates broker failures and missing valuations instead of caching an empty account', async () => {
    mockTradeContext.accountBalance.mockRejectedValueOnce(new Error('account unavailable'));
    await expect(getAccountSnapshot('user')).rejects.toThrow('account unavailable');
    expect(redisClient.setEx).not.toHaveBeenCalled();
    mockTradeContext.stockPositions.mockResolvedValueOnce([{ ...holding, symbol: 'UNKNOWN.US' }]);
    await expect(getAccountSnapshotForOrder('user')).rejects.toThrow('No Longbridge valuation');
  });

  it('uses currency-specific NAV to value mixed-currency positions and available cash', async () => {
    mockTradeContext.accountBalance.mockImplementation(async currency => currency === 'HKD'
      ? [{ netAssets: 7800, currency: 'HKD' }]
      : [{ ...balance, cashInfos: [{ currency: 'USD', availableCash: 100 }, { currency: 'HKD', availableCash: 780 }] }]);
    mockTradeContext.stockPositions.mockResolvedValueOnce([{ symbol: '700.HK', quantity: 10, costPrice: 78, currentPrice: 156, currency: 'HKD' }]);
    const snapshot = await getAccountSnapshotForOrder('user');
    expect(snapshot.totalAssets).toBe(1000);
    expect(snapshot.availableCash).toBeCloseTo(200);
    expect(snapshot.totalPositionPct).toBeCloseTo(20);
    expect(snapshot.unrealizedPnl).toBeCloseTo(100);
    expect(snapshot.positions[0].marketValue).toBe(1560);
    expect(snapshot.positions[0].market).toBe('hk');
    expect(mockTradeContext.accountBalance).toHaveBeenCalledWith('HKD');
  });
});

describe('Longbridge QuoteContext wrapper', () => {
  it.each([['1d', 14], ['1w', 15], ['1m', 16]] as const)('maps %s to the SDK period and converts decimal/date values', async (timeframe, period) => {
    const bars = await quotes.candlesticks('AAPL.US', timeframe);
    expect(mockQuoteContext.candlesticks).toHaveBeenCalledWith('AAPL.US', period, 300, 1, 0);
    expect(bars[0]).toEqual({ timestamp: 1767225600, open: 18, high: 21, low: 17, close: 20, volume: 100, turnover: 2000 });
  });

  it('normalizes quotes, static shares and percentage turnover rates', async () => {
    expect((await quotes.quote(['AAPL.US']))[0]).toMatchObject({ symbol: 'AAPL.US', price: 20, prevClose: 18, market: 'us' });
    expect((await quotes.staticInfo(['AAPL.US']))[0].circulatingShares).toBe(100);
    expect(await quotes.calcIndexes(['AAPL.US'])).toEqual([{ symbol: 'AAPL.US', turnoverRate: 0.02 }]);
    expect(mockQuoteContext.calcIndexes).toHaveBeenCalledWith(['AAPL.US'], [6]);
  });

  it('shares overlapping subscriptions, isolates callback errors and cleans up once', async () => {
    const first = jest.fn(() => { throw new Error('consumer failed'); });
    const second = jest.fn();
    const unsubscribeFirst = await quotes.subscribeQuotes(['AAPL.US'], first);
    const unsubscribeSecond = await quotes.subscribeQuotes(['AAPL.US'], second);
    expect(mockQuoteContext.subscribe).toHaveBeenCalledTimes(1);
    mockPush(null, { symbol: 'AAPL.US', data: mockQuoteData } as unknown as PushQuoteEvent);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledWith(expect.objectContaining({ symbol: 'AAPL.US', price: 20 }));
    mockPush(new Error('push failed'), {} as PushQuoteEvent);
    expect(second).toHaveBeenCalledTimes(1);
    await unsubscribeFirst();
    expect(mockQuoteContext.unsubscribe).not.toHaveBeenCalled();
    await unsubscribeSecond();
    await unsubscribeSecond();
    expect(mockQuoteContext.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent subscriptions and rolls back a failed subscription', async () => {
    mockQuoteContext.subscribe.mockRejectedValueOnce(new Error('permission denied'));
    await expect(quotes.subscribeQuotes(['AAPL.US'], jest.fn())).rejects.toThrow('permission denied');
    const unsubscribers = await Promise.all([
      quotes.subscribeQuotes(['AAPL.US'], jest.fn()), quotes.subscribeQuotes(['AAPL.US'], jest.fn()),
    ]);
    expect(mockQuoteContext.subscribe).toHaveBeenCalledTimes(2);
    await Promise.all(unsubscribers.map(unsubscribe => unsubscribe()));
  });

  it.each(['cold', 'credentials'])('returns empty data and no-op subscriptions without %s access', async mode => {
    if (mode === 'cold') config.COLD_START_MODE = true;
    else config.LONGPORT_APP_KEY = undefined;
    expect(await quotes.quote(['AAPL.US'])).toEqual([]);
    expect(await quotes.candlesticks('AAPL.US', '1d')).toEqual([]);
    expect(await quotes.staticInfo(['AAPL.US'])).toEqual([]);
    expect(await quotes.calcIndexes(['AAPL.US'])).toEqual([]);
    await (await quotes.subscribeQuotes(['AAPL.US'], jest.fn()))();
    expect(mockQuoteContext.quote).not.toHaveBeenCalled();
    expect(mockQuoteContext.subscribe).not.toHaveBeenCalled();
  });
});

describe('market data cache and symbol normalization', () => {
  it.each([
    ['aapl', 'us', 'AAPL.US'], ['US.AAPL', 'us', 'AAPL.US'], ['BRK.B', 'us', 'BRK.B.US'],
    ['0700.HK', 'hk', '700.HK'], ['HK.00700', 'hk', '700.HK'],
    ['600519', 'a', '600519.SH'], ['000001', 'a', '000001.SZ'], ['SH.600519', 'a', '600519.SH'],
  ] as const)('normalizes %s', (symbol, market, expected) => {
    expect(marketData.normalizeSymbol(symbol, market)).toBe(expected);
  });

  it('rejects wrong markets and invalid symbols', () => {
    expect(() => marketData.normalizeSymbol('AAPL.US', 'hk')).toThrow();
    expect(marketData.normalizeSymbol('BTC', 'btc')).toBe('BTC-USD');
    expect(() => marketData.normalizeSymbol('', 'us')).toThrow();
  });

  it('caches each timeframe independently using the normalized symbol and timeframe TTL', async () => {
    for (const [timeframe, ttl] of [['1d', 60], ['1w', 300], ['1m', 900]] as const) {
      const bars = await marketData.getCandlesticks('AAPL', 'us', timeframe);
      expect(await marketData.getCandlesticks('US.AAPL', 'us', timeframe)).toEqual(bars);
      expect(redisClient.setEx).toHaveBeenCalledWith(`market-data:bars:us:AAPL.US:${timeframe}`, ttl, JSON.stringify(bars));
    }
    expect(mockQuoteContext.candlesticks).toHaveBeenCalledTimes(3);
  });

  it('caches quotes and static info and obtains latest price from the same quote cache', async () => {
    await marketData.getQuote('AAPL', 'us');
    expect(await marketData.getLatestPrice('AAPL.US', 'us')).toBe(20);
    expect(mockQuoteContext.quote).toHaveBeenCalledTimes(1);
    await marketData.getSecurityInfo('AAPL', 'us');
    await marketData.getSecurityInfo('AAPL.US', 'us');
    expect(mockQuoteContext.staticInfo).toHaveBeenCalledTimes(1);
  });

  it('refreshes quote cache from WebSocket pushes', async () => {
    const callback = jest.fn();
    const unsubscribe = await marketData.subscribeQuotes(['AAPL', 'AAPL.US'], 'us', callback);
    mockPush(null, { symbol: 'AAPL.US', data: mockQuoteData } as unknown as PushQuoteEvent);
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ price: 20 }));
    expect(await marketData.getLatestPrice('AAPL', 'us')).toBe(20);
    expect(mockQuoteContext.quote).not.toHaveBeenCalled();
    await unsubscribe();
  });

  it('does not cache unavailable data and continues when Redis fails', async () => {
    config.LONGPORT_APP_KEY = undefined;
    expect(await marketData.getQuote('AAPL', 'us')).toBeNull();
    expect(await marketData.getCandlesticks('AAPL', 'us', '1d')).toEqual([]);
    expect(redisClient.setEx).not.toHaveBeenCalled();
    config.LONGPORT_APP_KEY = 'key';
    jest.mocked(redisClient.get).mockRejectedValueOnce(new Error('offline'));
    jest.mocked(redisClient.setEx).mockRejectedValueOnce(new Error('offline'));
    expect(await marketData.getLatestPrice('AAPL', 'us')).toBe(20);
  });
});
