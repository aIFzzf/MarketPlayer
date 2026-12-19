import { parseRetryAfterMs, SourceCooldownStore, TtlSingleFlightCache } from '../src/services/news/utils/cooldown';
import { fetchBTCNews, resetBTCNewsStateForTests } from '../src/services/news/sources/btc';
import { fetchUSStockNews, resetUSStockNewsStateForTests } from '../src/services/news/sources/us-stock';
import { proxyAwareFetch } from '../src/utils/http';
import { logger } from '../src/utils/logger';

jest.mock('../src/utils/http', () => ({
  proxyAwareFetch: jest.fn(),
}));

jest.mock('../src/config', () => ({
  config: {
    COINGECKO_API_KEY: 'demo-key',
    ALPHA_VANTAGE_API_KEY: 'av-demo-key',
    NEWS_SYMBOLS_US: ['AAPL', 'NVDA'],
  },
}));

jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const fetchMock = jest.mocked(proxyAwareFetch);

const makeRssXml = (title: string, link: string) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <item>
    <title>${title}</title>
    <link>${link}</link>
    <description>Summary for ${title}</description>
    <pubDate>Wed, 16 Dec 2026 19:00:00 GMT</pubDate>
  </item>
</channel></rss>`;

const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

const textResponse = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers });

describe('news cooldown & cache utilities', () => {
  it('parses Retry-After seconds and HTTP dates accurately', () => {
    const now = Date.UTC(2026, 11, 16, 20, 0, 0);
    expect(parseRetryAfterMs('120', now)).toBe(120_000);
    expect(parseRetryAfterMs('Wed, 16 Dec 2026 20:05:00 GMT', now)).toBe(300_000);
    expect(parseRetryAfterMs('Wed, 16 Dec 2026 19:59:00 GMT', now)).toBeNull();
    expect(parseRetryAfterMs('invalid', now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();
  });

  it('tracks exponential backoff and resets on success', () => {
    const store = new SourceCooldownStore();
    const t0 = 1_000_000;
    const first = store.markFailure('feed', { baseMs: 60_000, maxMs: 600_000, now: t0 });
    expect(first.newlyEntered).toBe(true);
    expect(first.cooldownMs).toBe(60_000);
    expect(store.isCoolingDown('feed', t0 + 30_000)).toBe(true);

    const second = store.markFailure('feed', {
      baseMs: 60_000,
      maxMs: 600_000,
      retryAfterHeader: '180',
      now: t0 + 61_000,
    });
    expect(second.newlyEntered).toBe(true);
    expect(second.cooldownMs).toBe(180_000);

    store.markSuccess('feed');
    expect(store.isCoolingDown('feed', t0 + 62_000)).toBe(false);
  });

  it('deduplicates concurrent in-flight loads and caches non-empty values for TTL', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-16T20:00:00Z') });
    try {
      const cache = new TtlSingleFlightCache<string[]>(180_000, v => v.length > 0);
      let calls = 0;
      const loader = async () => {
        calls += 1;
        return ['item-1'];
      };

      const [a, b] = await Promise.all([cache.getOrLoad(loader), cache.getOrLoad(loader)]);
      expect(a).toEqual(['item-1']);
      expect(b).toEqual(['item-1']);
      expect(calls).toBe(1);

      jest.advanceTimersByTime(60_000);
      expect(await cache.getOrLoad(loader)).toEqual(['item-1']);
      expect(calls).toBe(1);

      jest.advanceTimersByTime(125_000);
      expect(await cache.getOrLoad(loader)).toEqual(['item-1']);
      expect(calls).toBe(2);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('fetchBTCNews rate-limit cooldown and fallback', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-16T20:00:00Z') });
    jest.clearAllMocks();
    resetBTCNewsStateForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('cools down CoinGecko on 401, cools down CoinDesk RSS on 429, and falls back to Yahoo BTC RSS without error spam', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('api.coingecko.com/api/v3/news')) {
        return jsonResponse(401, { error: 'Unauthorized' });
      }
      if (url.includes('coindesk.com')) {
        return textResponse(429, 'Too Many Requests', { 'retry-after': '1200' });
      }
      if (url.includes('feeds.finance.yahoo.com') && url.includes('BTC-USD')) {
        return textResponse(200, makeRssXml('Bitcoin holds key support', 'https://finance.yahoo.com/news/btc-1'));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const first = await fetchBTCNews();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      source: 'yahoo_finance_btc',
      market: 'btc',
      symbols: ['BTC'],
      title: 'Bitcoin holds key support',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(logger.error).not.toHaveBeenCalled();

    // Within 3-minute cache TTL, no upstream calls happen at all.
    jest.advanceTimersByTime(60_000);
    const cached = await fetchBTCNews();
    expect(cached).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // After 3-minute cache expires, CoinGecko (6h cooldown) and CoinDesk (20m cooldown) are skipped directly.
    jest.advanceTimersByTime(180_000);
    const afterTtl = await fetchBTCNews();
    expect(afterTtl).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(String(fetchMock.mock.calls[3][0])).toContain('BTC-USD');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent fetchBTCNews calls into one upstream round', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, {
      data: [{ id: 'cg-1', title: 'BTC ETF inflows surge', url: 'https://coingecko.com/news/1', updated_at: 1797447600 }],
    }));

    const [r1, r2] = await Promise.all([fetchBTCNews(), fetchBTCNews()]);
    expect(r1).toHaveLength(1);
    expect(r2).toHaveLength(1);
    expect(r1[0].source).toBe('coingecko');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('fetchUSStockNews rate-limit cooldown and Yahoo RSS fallback', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-16T20:00:00Z') });
    jest.clearAllMocks();
    resetUSStockNewsStateForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('cools down Alpha Vantage on daily Information limit and falls back to Yahoo Finance RSS', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('alphavantage.co')) {
        return jsonResponse(200, {
          Information: 'Thank you for using Alpha Vantage! Our standard API rate limit is 25 requests per day.',
        });
      }
      if (url.includes('feeds.finance.yahoo.com') && url.includes('AAPL')) {
        return textResponse(200, makeRssXml('Apple unveils new chip roadmap', 'https://finance.yahoo.com/news/aapl-1'));
      }
      if (url.includes('feeds.finance.yahoo.com') && url.includes('NVDA')) {
        return textResponse(200, makeRssXml('Nvidia datacenter demand remains strong', 'https://finance.yahoo.com/news/nvda-1'));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const first = await fetchUSStockNews();
    expect(first.length).toBe(2);
    expect(first.every(item => item.source === 'yahoo_finance_us' && item.market === 'us')).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();

    // After 4 minutes, US news cache expires and Alpha Vantage is still in 60m cooldown -> only Yahoo RSS is called.
    jest.advanceTimersByTime(4 * 60_000);
    fetchMock.mockClear();
    const second = await fetchUSStockNews();
    expect(second).toHaveLength(2);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('alphavantage.co'))).toBe(false);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('feeds.finance.yahoo.com'))).toBe(true);
  });

  it('falls back to Yahoo Finance RSS when Alpha Vantage returns HTTP 429 or throws', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('alphavantage.co')) {
        return jsonResponse(429, { error: 'rate limit' });
      }
      if (url.includes('feeds.finance.yahoo.com')) {
        return textResponse(200, makeRssXml('US equities rally', 'https://finance.yahoo.com/news/us-1'));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const items = await fetchUSStockNews();
    expect(items).toHaveLength(1);
    expect(items[0].source).toBe('yahoo_finance_us');
    expect(logger.error).not.toHaveBeenCalled();
  });
});
