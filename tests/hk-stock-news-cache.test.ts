import { logger } from '../src/utils/logger';
import { fetchHKStockNews, resetHKStockNewsCacheForTests } from '../src/services/news/sources/hk-stock';

jest.mock('../src/config', () => ({
  config: {
    NEWS_SYMBOLS_HK: ['0700.HK', '3690.HK'],
  },
}));

jest.mock('../src/utils/logger', () => ({
  logger: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

const feed = (...items: string[]) => `<rss version="2.0"><channel>${items.join('')}</channel></rss>`;
const article = (title: string, link: string, date = 'Fri, 18 Dec 2026 00:00:00 GMT') =>
  `<item><title><![CDATA[${title}]]></title><link>${link}</link><pubDate>${date}</pubDate></item>`;

describe('HK stock Yahoo RSS source caching and cooldown', () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-18T00:00:00.000Z'));
    resetHKStockNewsCacheForTests();
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('caches symbol feeds within TTL and deduplicates concurrent fetchHKStockNews calls', async () => {
    fetchMock.mockImplementation(async url => {
      const target = String(url);
      if (target.includes('0700.HK')) {
        return new Response(feed(article('Tencent AI update', 'https://finance.yahoo.com/news/0700-1')), { status: 200 });
      }
      return new Response(feed(article('Meituan delivery update', 'https://finance.yahoo.com/news/3690-1')), { status: 200 });
    });

    const [first, second] = await Promise.all([fetchHKStockNews(), fetchHKStockNews()]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);
    expect(first.every(item => item.source === 'yahoo_finance_hk' && item.market === 'hk')).toBe(true);
    expect(first.map(item => item.symbols?.[0])).toEqual(['0700', '3690']);

    // Polling again within the 4-minute TTL returns cached entries without upstream requests
    jest.advanceTimersByTime(2 * 60 * 1000);
    const cached = await fetchHKStockNews();
    expect(cached).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // After TTL expires, fetches fresh items
    jest.advanceTimersByTime(3 * 60 * 1000);
    await fetchHKStockNews();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('cools down symbols on HTTP 502/429 without warning spam and preserves stale cache', async () => {
    let tencentMode: 'ok_cached' | 'rate_limit' | 'ok_fresh' = 'ok_cached';
    let meituanMode: 'bad_gateway' | 'ok_recovered' = 'bad_gateway';

    fetchMock.mockImplementation(async url => {
      const target = String(url);
      if (target.includes('0700.HK')) {
        if (tencentMode === 'ok_cached') {
          return new Response(feed(article('Tencent cached', 'https://finance.yahoo.com/news/0700-cached')), { status: 200 });
        }
        if (tencentMode === 'rate_limit') {
          return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '420' } });
        }
        return new Response(feed(article('Tencent fresh', 'https://finance.yahoo.com/news/0700-fresh')), { status: 200 });
      }
      if (meituanMode === 'bad_gateway') {
        return new Response('Bad Gateway', { status: 502 });
      }
      return new Response(feed(article('Meituan recovered', 'https://finance.yahoo.com/news/3690-ok')), { status: 200 });
    });

    // Initial poll: 0700 succeeds, 3690 fails with HTTP 502 (logs cooldown once)
    const initial = await fetchHKStockNews();
    expect(initial.map(item => item.title)).toEqual(['Tencent cached']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(String(jest.mocked(logger.warn).mock.calls[0][0])).toContain('3690.HK');
    expect(String(jest.mocked(logger.warn).mock.calls[0][0])).toContain('HTTP 502');

    // Immediate retry within 3690 cooldown + 0700 TTL -> zero upstream HTTP calls, zero extra warnings
    jest.advanceTimersByTime(60 * 1000);
    const duringCooldown = await fetchHKStockNews();
    expect(duringCooldown.map(item => item.title)).toEqual(['Tencent cached']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // After 0700 TTL (4m total) expires, 0700 hits 429 with Retry-After: 420s -> returns stale cache
    // Meanwhile 3690 cooldown (3m) also expired and recovers
    tencentMode = 'rate_limit';
    meituanMode = 'ok_recovered';
    jest.advanceTimersByTime(3 * 60 * 1000 + 1000);
    const afterTtl = await fetchHKStockNews();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(afterTtl.map(item => item.title)).toEqual(['Tencent cached', 'Meituan recovered']);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(String(jest.mocked(logger.warn).mock.calls[1][0])).toContain('0700.HK');
    expect(String(jest.mocked(logger.warn).mock.calls[1][0])).toContain('HTTP 429');

    // During 0700's 420s Retry-After cooldown, 0700 is skipped while 3690 uses TTL cache
    jest.advanceTimersByTime(2 * 60 * 1000);
    const duringRetryAfter = await fetchHKStockNews();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(duringRetryAfter.map(item => item.title)).toEqual(['Tencent cached', 'Meituan recovered']);

    // Once 420s Retry-After expires, 0700 recovers with fresh data
    tencentMode = 'ok_fresh';
    jest.advanceTimersByTime(5 * 60 * 1000 + 1000);
    const recovered = await fetchHKStockNews();
    expect(recovered.map(item => item.title)).toEqual(['Tencent fresh', 'Meituan recovered']);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
});
