import { logger } from '../src/utils/logger';
import { NewsItem } from '../src/models/signal';
import {
  extractMentionedHKSymbols,
  fetchHKStockNewsResilient,
  HKStockResilientAdapter,
  parseWallstreetCNHKItems,
  resetHKStockResilientStateForTests,
  WSCN_HK_LIVE_URL,
} from '../src/services/news/adapters/hk-stock-resilient';
import { createNewsService, NewsService } from '../src/services/news/adapters/service';

jest.mock('../src/config', () => ({
  config: {
    NEWS_SYMBOLS_HK: ['0700.HK', '9988.HK', '3690.HK', '1810.HK'],
    NEWS_SYMBOLS_US: ['AAPL'],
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

const wscnPayload = (
  items: Array<{
    id?: string | number | null;
    title?: string;
    content_text?: string;
    uri?: string;
    display_time?: number;
  }>,
  code = 20000,
) => ({
  code,
  message: code === 20000 ? 'OK' : 'ERROR',
  data: { items },
});

const yahooRss = (title: string, link: string, pubDate = 'Sat, 02 Jan 2027 12:00:00 GMT') =>
  `<rss version="2.0"><channel><item><title><![CDATA[${title}]]></title><link>${link}</link><pubDate>${pubDate}</pubDate></item></channel></rss>`;

describe('HKStockResilientAdapter (Yahoo HK RSS circuit breaker + WallStreetCN HK fallback)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-01-03T00:00:00.000Z'));
    resetHKStockResilientStateForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  describe('extractMentionedHKSymbols', () => {
    const monitored = ['0700.HK', '9988.HK', '3690.HK', '0992.HK', '1810.HK', '0388.HK', '0005.HK'];

    it('matches explicit HK codes (padded and unpadded) and company aliases without false positives', () => {
      expect(
        extractMentionedHKSymbols('腾讯控股(0700.HK)与阿里巴巴宣布AI合作', ['0700.HK', '9988.HK', '3690.HK']),
      ).toEqual(['0700', '9988']);

      // Unpadded 700.HK and 388.HK must match default 4-digit monitored symbols (0700.HK, 0388.HK)
      expect(
        extractMentionedHKSymbols('700.HK and 388.HK rally in Hong Kong session', ['0700.HK', '0388.HK']),
      ).toEqual(['0700', '0388']);

      expect(
        extractMentionedHKSymbols('00700.HK and Xiaomi launch new EV ecosystem', ['700.HK', '1810.HK']),
      ).toEqual(['700', '1810']);

      // Separate HK issuers 阿里健康 (0241.HK) and 阿里影业 (1060.HK) must NOT be attributed to 9988.HK
      expect(
        extractMentionedHKSymbols('阿里健康与阿里影业发布中期业绩预告', ['9988.HK']),
      ).toEqual([]);

      // Bare short parenthesized number (5) must NOT false-match 0005.HK, while (0005), 5.HK, 0005 HK, 0700 HK, and 0700港股 do
      expect(extractMentionedHKSymbols('第(5)次政策例会召开', ['0005.HK'])).toEqual([]);
      expect(extractMentionedHKSymbols('汇丰控股(0005)公布季度派息', ['0005.HK'])).toEqual(['0005']);
      expect(extractMentionedHKSymbols('5.HK announces buyback', ['0005.HK'])).toEqual(['0005']);
      expect(extractMentionedHKSymbols('0700 HK and 0005 HK lead turnover', ['0700.HK', '0005.HK'])).toEqual([
        '0700',
        '0005',
      ]);
      expect(extractMentionedHKSymbols('0700港股尾盘放量拉升', ['0700.HK'])).toEqual(['0700']);

      // Must NOT false-match HKD/HK$/HKEX/decimal/breadth strings
      expect(
        extractMentionedHKSymbols(
          '目标价700 HKD，成交700HKD，388 HK$，12.5 HKD，top 5 HK stocks，超700港股上涨，跌1.5 港股',
          ['0700.HK', '0388.HK', '0005.HK'],
        ),
      ).toEqual([]);
      expect(extractMentionedHKSymbols('5 HKEX IPOs scheduled this week', ['0005.HK'])).toEqual([]);

      // Avoid false matches on generic words ("联想", "阿里山", "小米" grain) or embedded digits ("202700")
      expect(
        extractMentionedHKSymbols('市场联想阿里山旅游与小米价格，订单202700单', monitored),
      ).toEqual([]);
    });

    it('returns empty array when text or monitored list is empty', () => {
      expect(extractMentionedHKSymbols('', monitored)).toEqual([]);
      expect(extractMentionedHKSymbols('Tencent 0700.HK', [])).toEqual([]);
    });
  });

  describe('parseWallstreetCNHKItems', () => {
    it('normalizes titles, wire prefixes, bracketed headlines, HTML, URLs, timestamps, dedup, and symbols', () => {
      const now = Date.parse('2027-01-03T00:00:00.000Z');
      const items = parseWallstreetCNHKItems(
        wscnPayload([
          {
            id: 1001,
            title: '',
            content_text: '<p>【腾讯控股Q4游戏收入超预期】腾讯公布最新财报，净利润大增。</p>',
            uri: 'https://wallstreetcn.com/live/global/1001?utm_source=app&foo=1',
            display_time: 1798900000,
          },
          {
            // Duplicate by id should be ignored
            id: 1001,
            title: 'Duplicate ID',
            content_text: 'Duplicate',
            display_time: 1798900000,
          },
          {
            // Duplicate by title should be ignored even with different id
            id: 1002,
            title: '腾讯控股Q4游戏收入超预期',
            content_text: 'Different body',
            display_time: 1798900100,
          },
          {
            // Short untitled caption without digits/punctuation should be skipped
            id: 1003,
            title: '',
            content_text: '恒生指数今日走势图',
            display_time: 1798900200,
          },
          {
            // Wire prefix 【华尔街见闻】 must be stripped instead of truncating title to "华尔街见闻"
            id: 1005,
            title: '',
            content_text: '【华尔街见闻】腾讯控股宣布100亿港元回购计划',
            display_time: 1798904000,
          },
          {
            // Stacked wire prefix + bracketed lead headline
            id: 1006,
            title: '',
            content_text: '【快讯】【美团发布财报并宣布回购】美团公布季度业绩超预期。',
            display_time: 1798904500,
          },
          {
            // Wire-prefix-only title must still extract bracketed lead headline from content_text
            id: 1007,
            title: '【快讯】',
            content_text: '【阿里巴巴云业务收入加速增长】阿里云季度增速超预期。',
            display_time: 1798904800,
          },
          {
            id: 1004,
            title: '美团(03690.HK)启动百亿港元回购',
            content_text: '美团(03690.HK)启动百亿港元回购',
            display_time: 1798905000,
          },
        ]),
        ['0700.HK', '3690.HK', '9988.HK'],
        now,
      );

      expect(items).toHaveLength(5);
      // Sorted newest first
      expect(items[0]).toMatchObject({
        source: 'wallstreetcn',
        externalId: 'wscn:1004',
        title: '美团(03690.HK)启动百亿港元回购',
        content: undefined,
        url: 'https://wallstreetcn.com/live/global/1004',
        market: 'hk',
        symbols: ['3690'],
        triggerType: 'news',
        aiProcessed: false,
        publishedAt: new Date(1798905000 * 1000),
      });
      expect(items[1]).toMatchObject({
        externalId: 'wscn:1007',
        title: '阿里巴巴云业务收入加速增长',
        symbols: ['9988'],
      });
      expect(items[2]).toMatchObject({
        externalId: 'wscn:1006',
        title: '美团发布财报并宣布回购',
        symbols: ['3690'],
      });
      expect(items[3]).toMatchObject({
        externalId: 'wscn:1005',
        title: '腾讯控股宣布100亿港元回购计划',
        symbols: ['0700'],
      });
      expect(items[4]).toMatchObject({
        source: 'wallstreetcn',
        externalId: 'wscn:1001',
        title: '腾讯控股Q4游戏收入超预期',
        content: '【腾讯控股Q4游戏收入超预期】腾讯公布最新财报，净利润大增。',
        url: 'https://wallstreetcn.com/live/global/1001?foo=1',
        market: 'hk',
        symbols: ['0700'],
        publishedAt: new Date(1798900000 * 1000),
      });
    });

    it('falls back to url/title when entry.id is null or blank instead of emitting wscn:null/wscn:', () => {
      const items = parseWallstreetCNHKItems(
        wscnPayload([
          {
            id: null,
            title: '港交所公布新股结算优化方案',
            content_text: '港交所公布新股结算优化方案。',
            uri: 'https://wallstreetcn.com/articles/hkex-1',
            display_time: 1798906000,
          },
          {
            id: '   ',
            title: '恒生科技指数成份股季检出炉',
            content_text: '恒生科技指数成份股季检出炉。',
            display_time: 1798905900,
          },
        ]),
        ['0388.HK'],
      );

      expect(items).toHaveLength(2);
      expect(items[0].externalId).toBe('https://wallstreetcn.com/articles/hkex-1');
      expect(items[0].url).toBe('https://wallstreetcn.com/articles/hkex-1');
      expect(items[0].symbols).toEqual(['0388']);
      expect(items[1].externalId).toBe('恒生科技指数成份股季检出炉');
      expect(items[1].url).toBeUndefined();
    });

    it('throws on non-20000 API code or malformed payload', () => {
      expect(() => parseWallstreetCNHKItems(wscnPayload([], 40001), ['0700.HK'])).toThrow(/code=40001/);
      expect(() => parseWallstreetCNHKItems({ code: 20000, data: null }, ['0700.HK'])).toThrow(
        /Unexpected WallStreetCN HK response structure/,
      );
      expect(() => parseWallstreetCNHKItems(null, ['0700.HK'])).toThrow(/Unexpected WallStreetCN HK payload/);
    });
  });

  describe('circuit breaker, half-open rotating single-symbol probe, and fallback lifecycle', () => {
    it('caches healthy primary Yahoo HK items within 4m TTL and refreshes after TTL without invoking fallback', async () => {
      const yahooItems1: Partial<NewsItem>[] = [
        {
          source: 'yahoo_finance_hk',
          externalId: 'https://finance.yahoo.com/news/0700-ok-1',
          title: 'Tencent surges on AI growth',
          market: 'hk',
          symbols: ['0700'],
        },
      ];
      const yahooItems2: Partial<NewsItem>[] = [
        {
          source: 'yahoo_finance_hk',
          externalId: 'https://finance.yahoo.com/news/0700-ok-2',
          title: 'Tencent updates gaming pipeline',
          market: 'hk',
          symbols: ['0700'],
        },
      ];
      const fetchPrimary = jest.fn()
        .mockResolvedValueOnce(yahooItems1)
        .mockResolvedValueOnce(yahooItems2);
      const probeYahoo = jest.fn();
      const fetchFallbackRaw = jest.fn();

      const adapter = new HKStockResilientAdapter({
        fetchPrimary,
        probeYahoo,
        fetchFallbackRaw,
        getMonitoredSymbols: () => ['0700.HK', '9988.HK'],
      });

      const first = await adapter.fetchNews();
      expect(first.source).toBe('yahoo_finance_hk');
      expect(first.items).toEqual(yahooItems1);
      expect(fetchPrimary).toHaveBeenCalledTimes(1);

      // Within 4m TTL: returns cached primary items with zero upstream calls
      jest.advanceTimersByTime(2 * 60 * 1000);
      const cached = await adapter.fetchNews();
      expect(cached.items).toEqual(yahooItems1);
      expect(fetchPrimary).toHaveBeenCalledTimes(1);

      // After 4m TTL: refreshes primary cleanly
      jest.advanceTimersByTime(2 * 60 * 1000 + 1000);
      const refreshed = await adapter.fetchNews();
      expect(refreshed.items).toEqual(yahooItems2);
      expect(fetchPrimary).toHaveBeenCalledTimes(2);
      expect(probeYahoo).not.toHaveBeenCalled();
      expect(fetchFallbackRaw).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('opens circuit breaker on empty primary, rotates half-open probe symbols, backs off exponentially, and recovers cleanly', async () => {
      const fallbackItem: Partial<NewsItem> = {
        source: 'wallstreetcn',
        externalId: 'wscn:2001',
        title: '港股科技股午后拉升',
        market: 'hk',
        symbols: ['0700'],
      };
      const recoveredYahooItem: Partial<NewsItem> = {
        source: 'yahoo_finance_hk',
        externalId: 'https://finance.yahoo.com/news/0700-recovered',
        title: 'Tencent recovered via Yahoo RSS',
        market: 'hk',
        symbols: ['0700'],
      };

      let yahooHealthy = false;
      const fetchPrimary = jest.fn(async () => (yahooHealthy ? [recoveredYahooItem] : []));
      const probeYahoo = jest.fn(async () => yahooHealthy);
      const fetchFallbackRaw = jest.fn(async () => [fallbackItem]);

      const adapter = new HKStockResilientAdapter({
        fetchPrimary,
        probeYahoo,
        fetchFallbackRaw,
        getMonitoredSymbols: () => ['0700.HK', '9988.HK', '3690.HK'],
      });

      // 1. Initial call: primary returns [] -> opens 15m circuit breaker and falls back immediately
      const first = await adapter.fetchNews();
      expect(first.source).toBe('wallstreetcn_hk_fallback');
      expect(first.items).toEqual([fallbackItem]);
      expect(fetchPrimary).toHaveBeenCalledTimes(1);
      expect(probeYahoo).not.toHaveBeenCalled();
      expect(fetchFallbackRaw).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledTimes(1);

      // 2. Within 3m fallback TTL & 15m Yahoo cooldown: zero upstream calls to either primary or fallback
      jest.advanceTimersByTime(2 * 60 * 1000);
      const cached = await adapter.fetchNews();
      expect(cached.source).toBe('wallstreetcn_hk_fallback');
      expect(cached.items).toEqual([fallbackItem]);
      expect(fetchPrimary).toHaveBeenCalledTimes(1);
      expect(probeYahoo).not.toHaveBeenCalled();
      expect(fetchFallbackRaw).toHaveBeenCalledTimes(1);

      // 3. After 3m fallback TTL (t=4m), still in 15m Yahoo cooldown: refreshes fallback only, never touches Yahoo
      jest.advanceTimersByTime(2 * 60 * 1000);
      const refreshedFallback = await adapter.fetchNews();
      expect(refreshedFallback.source).toBe('wallstreetcn_hk_fallback');
      expect(fetchPrimary).toHaveBeenCalledTimes(1);
      expect(probeYahoo).not.toHaveBeenCalled();
      expect(fetchFallbackRaw).toHaveBeenCalledTimes(2);

      // 4. After 15m Yahoo cooldown expires: probes 0700.HK -> fails -> extends cooldown to 30m (1800s) and rotates probe index
      jest.advanceTimersByTime(11 * 60 * 1000 + 1000);
      const probeFail = await adapter.fetchNews();
      expect(probeFail.source).toBe('wallstreetcn_hk_fallback');
      expect(probeYahoo).toHaveBeenCalledTimes(1);
      expect(probeYahoo).toHaveBeenLastCalledWith('0700.HK');
      expect(fetchPrimary).toHaveBeenCalledTimes(1);
      expect(String(jest.mocked(logger.warn).mock.calls[1][0])).toContain('1800s');

      // 5. At +20m into the 30m cooldown: still OPEN, zero probes and zero fetchPrimary calls
      jest.advanceTimersByTime(20 * 60 * 1000);
      await adapter.fetchNews();
      expect(probeYahoo).toHaveBeenCalledTimes(1);
      expect(fetchPrimary).toHaveBeenCalledTimes(1);

      // 6. After full 30m cooldown expires: probe rotates to 9988.HK -> succeeds -> fetchPrimary runs -> closes breaker
      yahooHealthy = true;
      jest.advanceTimersByTime(10 * 60 * 1000 + 1000);
      const recovered = await adapter.fetchNews();
      expect(recovered.source).toBe('yahoo_finance_hk');
      expect(recovered.items).toEqual([recoveredYahooItem]);
      expect(probeYahoo).toHaveBeenCalledTimes(2);
      expect(probeYahoo).toHaveBeenLastCalledWith('9988.HK');
      expect(fetchPrimary).toHaveBeenCalledTimes(2);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('recovered'));

      // 7. After 4m primary TTL in CLOSED state: calls fetchPrimary directly without probing
      jest.advanceTimersByTime(4 * 60 * 1000 + 1000);
      const steady = await adapter.fetchNews();
      expect(steady.source).toBe('yahoo_finance_hk');
      expect(probeYahoo).toHaveBeenCalledTimes(2);
      expect(fetchPrimary).toHaveBeenCalledTimes(3);
    });

    it('catches primary exceptions, deduplicates concurrent callers, rotates probes across failures, and caps backoff at 120m', async () => {
      const fallbackItem: Partial<NewsItem> = {
        source: 'wallstreetcn',
        externalId: 'wscn:3001',
        title: 'Fallback live item',
        market: 'hk',
      };

      const fetchPrimary = jest.fn()
        .mockRejectedValueOnce(new Error('socket hang up'))
        .mockResolvedValueOnce([]); // probe passed, but full fan-out returned empty
      const probeYahoo = jest.fn().mockResolvedValue(true);
      const fetchFallbackRaw = jest.fn().mockResolvedValue([fallbackItem]);

      const adapter = new HKStockResilientAdapter({
        fetchPrimary,
        probeYahoo,
        fetchFallbackRaw,
        getMonitoredSymbols: () => ['0700.HK', '9988.HK', '3690.HK'],
      });

      // Concurrent calls share single in-flight promise
      const [a, b] = await Promise.all([adapter.fetchNews(), adapter.fetchNews()]);
      expect(a.items).toEqual([fallbackItem]);
      expect(b.items).toEqual([fallbackItem]);
      expect(fetchPrimary).toHaveBeenCalledTimes(1);
      expect(fetchFallbackRaw).toHaveBeenCalledTimes(1);

      // Advance past 15m cooldown: probe 0700.HK succeeds, primary returns [] -> re-opens circuit breaker to 30m & rotates
      jest.advanceTimersByTime(15 * 60 * 1000 + 1000);
      const retry = await adapter.fetchNews();
      expect(retry.source).toBe('wallstreetcn_hk_fallback');
      expect(probeYahoo).toHaveBeenNthCalledWith(1, '0700.HK');
      expect(fetchPrimary).toHaveBeenCalledTimes(2);

      // Verify probe rotation + exponential backoff cap (120m = 7200s) across repeated probe failures
      probeYahoo.mockResolvedValue(false);
      jest.advanceTimersByTime(30 * 60 * 1000 + 1000);
      await adapter.fetchNews(); // probes 9988.HK -> 60m
      expect(probeYahoo).toHaveBeenNthCalledWith(2, '9988.HK');
      jest.advanceTimersByTime(60 * 60 * 1000 + 1000);
      await adapter.fetchNews(); // probes 3690.HK -> 120m
      expect(probeYahoo).toHaveBeenNthCalledWith(3, '3690.HK');
      jest.advanceTimersByTime(120 * 60 * 1000 + 1000);
      await adapter.fetchNews(); // wraps to 0700.HK -> capped at 120m (7200s)
      expect(probeYahoo).toHaveBeenNthCalledWith(4, '0700.HK');
      const lastWarn = String(jest.mocked(logger.warn).mock.calls.at(-1)?.[0] ?? '');
      expect(lastWarn).toContain('7200s');
    });

    it('skips Yahoo primary and serves fallback directly when monitored HK symbol list is empty', async () => {
      const fetchPrimary = jest.fn();
      const fetchFallbackRaw = jest.fn().mockResolvedValue([
        { source: 'wallstreetcn', externalId: 'wscn:empty-1', title: '恒指高开', market: 'hk' },
      ]);

      const adapter = new HKStockResilientAdapter({
        fetchPrimary,
        fetchFallbackRaw,
        getMonitoredSymbols: () => [],
      });

      const result = await adapter.fetchNews();
      expect(result.source).toBe('wallstreetcn_hk_fallback');
      expect(result.items).toHaveLength(1);
      expect(fetchPrimary).not.toHaveBeenCalled();
    });
  });

  describe('default HTTP primary & fallback resilience (decoupled from hkFeedCache stale masking)', () => {
    it('transitions from healthy Yahoo to WallStreetCN fallback immediately when outage begins after 4m TTL without stale-cache masking', async () => {
      let yahooMode: 'ok' | 'timeout' | 'recovered' = 'ok';

      const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
        const target = String(url);
        if (target.includes('feeds.finance.yahoo.com')) {
          if (yahooMode === 'ok') {
            return new Response(
              yahooRss('Tencent Q4 gaming revenue beats estimates', 'https://finance.yahoo.com/news/0700-initial'),
              { status: 200 },
            );
          }
          if (yahooMode === 'recovered') {
            return new Response(
              yahooRss('Tencent AI cloud revenue accelerates', 'https://finance.yahoo.com/news/0700-after-outage'),
              { status: 200 },
            );
          }
          throw new Error('canceled');
        }
        if (target === WSCN_HK_LIVE_URL) {
          return new Response(
            JSON.stringify(
              wscnPayload([
                {
                  id: 7001,
                  title: '',
                  content_text: '【华尔街见闻】腾讯控股宣布100亿港元回购计划',
                  display_time: 1798906000,
                },
              ]),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('Not Found', { status: 404 });
      });

      // 1. Healthy initial fetch succeeds and caches for 4m
      const healthy = await fetchHKStockNewsResilient();
      expect(healthy.source).toBe('yahoo_finance_hk');
      expect(healthy.items.map(i => i.title)).toEqual(['Tencent Q4 gaming revenue beats estimates']);
      expect(healthy.items[0].symbols).toEqual(['0700']);
      expect(fetchMock).toHaveBeenCalledTimes(4);

      // 2. Within 4m TTL: returns cached healthy Yahoo items with 0 new requests
      jest.advanceTimersByTime(2 * 60 * 1000);
      const cachedHealthy = await fetchHKStockNewsResilient();
      expect(cachedHealthy.source).toBe('yahoo_finance_hk');
      expect(fetchMock).toHaveBeenCalledTimes(4);

      // 3. Yahoo outage starts after 4m TTL expires -> MUST NOT return stale Yahoo item; opens breaker & falls back immediately!
      yahooMode = 'timeout';
      jest.advanceTimersByTime(2 * 60 * 1000 + 1000);
      const degraded = await fetchHKStockNewsResilient();
      expect(degraded.source).toBe('wallstreetcn_hk_fallback');
      expect(degraded.items).toHaveLength(1);
      expect(degraded.items[0]).toMatchObject({
        source: 'wallstreetcn',
        externalId: 'wscn:7001',
        title: '腾讯控股宣布100亿港元回购计划',
        symbols: ['0700'],
      });
      // Single host-level warning (no 4x/8x per-symbol warning spam!)
      expect(logger.warn).toHaveBeenCalledTimes(1);

      // 4. Subsequent polls during 15m breaker cooldown never touch Yahoo
      const yahooCallsDuringOutage = fetchMock.mock.calls.filter(([u]) =>
        String(u).includes('feeds.finance.yahoo.com'),
      ).length;
      jest.advanceTimersByTime(10 * 60 * 1000);
      await fetchHKStockNewsResilient();
      const yahooCallsAfterCooldownPoll = fetchMock.mock.calls.filter(([u]) =>
        String(u).includes('feeds.finance.yahoo.com'),
      ).length;
      expect(yahooCallsAfterCooldownPoll).toBe(yahooCallsDuringOutage);

      // 5. After 15m cooldown expires, Yahoo recovers -> single-symbol probe succeeds -> fresh Yahoo items returned
      yahooMode = 'recovered';
      jest.advanceTimersByTime(5 * 60 * 1000 + 1000);
      const recovered = await fetchHKStockNewsResilient();
      expect(recovered.source).toBe('yahoo_finance_hk');
      expect(recovered.items.map(i => i.title)).toEqual(['Tencent AI cloud revenue accelerates']);
    });

    it('propagates Yahoo HTTP 429 Retry-After > 15m cleanly without probe/primary backoff desync', async () => {
      let yahooMode: 'rate_limit' | 'ok' = 'rate_limit';

      const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
        const target = String(url);
        if (target.includes('feeds.finance.yahoo.com')) {
          if (yahooMode === 'rate_limit') {
            return new Response('Too Many Requests', {
              status: 429,
              headers: { 'retry-after': '1800' }, // 30 minutes (> 15m base)
            });
          }
          return new Response(
            yahooRss('Alibaba cloud wins enterprise deal', 'https://finance.yahoo.com/news/9988-ok'),
            { status: 200 },
          );
        }
        if (target === WSCN_HK_LIVE_URL) {
          return new Response(
            JSON.stringify(
              wscnPayload([
                {
                  id: 8001,
                  title: '阿里巴巴宣布AI基础模型升级',
                  content_text: '阿里巴巴宣布AI基础模型升级。',
                  display_time: 1798906000,
                },
              ]),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('Not Found', { status: 404 });
      });

      // 1. Yahoo returns 429 Retry-After: 1800s -> circuit breaker honors 1800s (30m) and serves WSCN fallback
      const first = await fetchHKStockNewsResilient();
      expect(first.source).toBe('wallstreetcn_hk_fallback');
      expect(String(jest.mocked(logger.warn).mock.calls[0][0])).toContain('1800s');
      const yahooCallsAfter429 = fetchMock.mock.calls.filter(([u]) =>
        String(u).includes('feeds.finance.yahoo.com'),
      ).length;
      expect(yahooCallsAfter429).toBe(4);

      // 2. At t=20m (> 15m base, < 30m Retry-After): circuit MUST remain open (zero Yahoo probes!)
      yahooMode = 'ok';
      jest.advanceTimersByTime(20 * 60 * 1000);
      const stillCooling = await fetchHKStockNewsResilient();
      expect(stillCooling.source).toBe('wallstreetcn_hk_fallback');
      expect(
        fetchMock.mock.calls.filter(([u]) => String(u).includes('feeds.finance.yahoo.com')).length,
      ).toBe(4);

      // 3. After full 30m Retry-After elapses: single probe succeeds & full fetch recovers cleanly in one shot
      jest.advanceTimersByTime(10 * 60 * 1000 + 1000);
      const recovered = await fetchHKStockNewsResilient();
      expect(recovered.source).toBe('yahoo_finance_hk');
      expect(recovered.items.map(i => i.title)).toEqual(['Alibaba cloud wins enterprise deal']);
      expect(recovered.items[0].symbols).toEqual(['9988']);
    });

    it('handles WallStreetCN HTTP 429 Retry-After, preserves stale cache, and recovers via default fetch', async () => {
      let wscnMode: 'ok_1' | 'rate_limit' | 'ok_2' = 'ok_1';
      let yahooProbeOk = false;

      const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
        const target = String(url);
        if (target.includes('feeds.finance.yahoo.com')) {
          if (yahooProbeOk) {
            return new Response(
              yahooRss('Tencent Yahoo live headline', 'https://finance.yahoo.com/news/0700-live'),
              { status: 200 },
            );
          }
          throw new Error('canceled');
        }
        if (target === WSCN_HK_LIVE_URL) {
          if (wscnMode === 'ok_1') {
            return new Response(
              JSON.stringify(
                wscnPayload([
                  {
                    id: 5001,
                    title: '腾讯控股回购计划更新',
                    content_text: '腾讯控股(0700.HK)继续推进回购。',
                    display_time: 1798905600,
                  },
                ]),
              ),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (wscnMode === 'rate_limit') {
            return new Response('Too Many Requests', {
              status: 429,
              headers: { 'retry-after': '420' },
            });
          }
          return new Response(
            JSON.stringify(
              wscnPayload([
                {
                  id: 5002,
                  title: '阿里巴巴云业务增速提升',
                  content_text: '阿里巴巴(9988.HK)最新业绩更新。',
                  display_time: 1798909200,
                },
              ]),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('Not Found', { status: 404 });
      });

      // 1. Yahoo fails (all 4 configured symbols canceled) -> opens circuit breaker + loads WSCN HK live
      const first = await fetchHKStockNewsResilient();
      expect(first.source).toBe('wallstreetcn_hk_fallback');
      expect(first.items).toHaveLength(1);
      expect(first.items[0]).toMatchObject({
        source: 'wallstreetcn',
        externalId: 'wscn:5001',
        market: 'hk',
        symbols: ['0700'],
      });

      // 2. Fallback TTL expires (4m), WSCN returns 429 Retry-After: 420s -> preserves stale cache, logs cooldown once
      wscnMode = 'rate_limit';
      jest.advanceTimersByTime(4 * 60 * 1000);
      const rateLimited = await fetchHKStockNewsResilient();
      expect(rateLimited.items.map(i => i.externalId)).toEqual(['wscn:5001']);
      expect(
        jest.mocked(logger.warn).mock.calls.some(([msg]) =>
          String(msg).includes('WallStreetCN HK fallback failed: HTTP 429 (cooling down 420s)'),
        ),
      ).toBe(true);

      // 3. During 420s Retry-After cooldown: zero upstream calls to Yahoo or WSCN
      const callCountBeforeCooldown = fetchMock.mock.calls.length;
      jest.advanceTimersByTime(3 * 60 * 1000);
      const duringFallbackCooldown = await fetchHKStockNewsResilient();
      expect(duringFallbackCooldown.items.map(i => i.externalId)).toEqual(['wscn:5001']);
      expect(fetchMock.mock.calls.length).toBe(callCountBeforeCooldown);

      // 4. After 420s Retry-After expires (t=11m+1s, still within 15m Yahoo cooldown): WSCN recovers with fresh item
      wscnMode = 'ok_2';
      jest.advanceTimersByTime(4 * 60 * 1000 + 1000);
      const wscnRecovered = await fetchHKStockNewsResilient();
      expect(wscnRecovered.items.map(i => i.externalId)).toEqual(['wscn:5002']);
      expect(wscnRecovered.items[0].symbols).toEqual(['9988']);

      // 5. After 15m Yahoo cooldown expires: default single-symbol probe succeeds -> Yahoo recovers!
      yahooProbeOk = true;
      jest.advanceTimersByTime(4 * 60 * 1000 + 1000);
      const yahooRecovered = await fetchHKStockNewsResilient();
      expect(yahooRecovered.source).toBe('yahoo_finance_hk');
      expect(yahooRecovered.items.some(i => i.title === 'Tencent Yahoo live headline')).toBe(true);
    });

    it('wires hk-stock-builtin in createNewsService and deduplicates shared wscn IDs across adapters', async () => {
      jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
        const target = String(url);
        if (target.includes('feeds.finance.yahoo.com')) {
          return new Response('Bad Gateway', { status: 502 });
        }
        if (target === WSCN_HK_LIVE_URL) {
          return new Response(
            JSON.stringify(
              wscnPayload([
                {
                  id: 9001,
                  title: '恒生科技指数涨幅扩大至2%',
                  content_text: '恒生科技指数涨幅扩大至2%',
                  display_time: 1798905600,
                },
                {
                  id: 9002,
                  title: '小米集团(1810.HK)发布新车交付数据',
                  content_text: '小米集团(1810.HK)发布新车交付数据',
                  display_time: 1798905500,
                },
              ]),
            ),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('Not Found', { status: 404 });
      });

      const newsService = createNewsService();
      const hkBuiltin = newsService.getAdapters().get('hk-stock-builtin');
      expect(hkBuiltin).toBeDefined();

      // Directly invoke the wired hk-stock-builtin adapter from createNewsService()
      const builtinRes = await hkBuiltin!.fetchNews({ market: 'hk' });
      expect(builtinRes.source).toBe('wallstreetcn_hk_fallback');
      expect(builtinRes.items.map(i => i.externalId)).toEqual(['wscn:9001', 'wscn:9002']);

      // Probe failing with HTTP 502 after 15m cooldown extends breaker cleanly without throwing
      jest.advanceTimersByTime(15 * 60 * 1000 + 1000);
      const afterHttpProbeFail = await hkBuiltin!.fetchNews({ market: 'hk' });
      expect(afterHttpProbeFail.source).toBe('wallstreetcn_hk_fallback');
      expect(afterHttpProbeFail.items.map(i => i.externalId)).toEqual(['wscn:9001', 'wscn:9002']);

      // Verify NewsService deduplicates wallstreetcn_hk_fallback items sharing wscn:<id> with global-media
      const service = new NewsService({
        adapters: [
          {
            name: 'global-media',
            type: 'custom',
            markets: ['hk'],
            priority: 65,
            enabled: true,
            config: {
              name: 'global-media',
              fetchFunction: async () => ({
                source: 'global_media',
                fetchedAt: new Date(),
                items: [
                  {
                    source: 'wallstreetcn',
                    externalId: 'wscn:9001',
                    url: 'https://wallstreetcn.com/live/global/9001',
                    title: '恒生科技指数涨幅扩大至2%',
                    market: 'hk',
                  },
                ],
              }),
            },
          },
          {
            name: 'hk-stock-builtin',
            type: 'custom',
            markets: ['hk'],
            priority: 100,
            enabled: true,
            config: {
              name: 'hk-stock-builtin',
              fetchFunction: async () => builtinRes,
            },
          },
        ],
      });

      const aggregated = await service.fetchNews({ market: 'hk' });
      expect(aggregated.items).toHaveLength(2);
      expect(aggregated.items.map(i => i.externalId)).toEqual(['wscn:9001', 'wscn:9002']);
    });

    it('handles throwing Yahoo probe, empty fallback response, and HTTP 500 fallback errors gracefully', async () => {
      const fetchPrimary = jest.fn().mockResolvedValue([]);
      const probeYahoo = jest.fn().mockRejectedValue(new Error('DNS failure'));
      const fetchFallbackRaw = jest.fn()
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error('upstream 500'));

      const adapter = new HKStockResilientAdapter({
        fetchPrimary,
        probeYahoo,
        fetchFallbackRaw,
        getMonitoredSymbols: () => ['0700.HK'],
      });

      // Empty primary + empty fallback -> returns [] without caching empty
      const r1 = await adapter.fetchNews();
      expect(r1.source).toBe('wallstreetcn_hk_fallback');
      expect(r1.items).toEqual([]);

      // Past 15m Yahoo cooldown -> throwing probe caught, fallback error triggers 180s cooldown and returns []
      jest.advanceTimersByTime(15 * 60 * 1000 + 1000);
      const r2 = await adapter.fetchNews();
      expect(r2.source).toBe('wallstreetcn_hk_fallback');
      expect(r2.items).toEqual([]);
      expect(probeYahoo).toHaveBeenCalledTimes(1);
      expect(
        jest.mocked(logger.warn).mock.calls.some(([msg]) =>
          String(msg).includes('WallStreetCN HK fallback failed: upstream 500 (cooling down 180s)'),
        ),
      ).toBe(true);
    });
  });
});
