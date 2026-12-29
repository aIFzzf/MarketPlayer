import { logger } from '../src/utils/logger';
import {
  isGoogleNewsCoolingDown,
  isGoogleNewsUrl,
  recordGoogleNewsRateLimit,
  recordGoogleNewsSuccess,
  resetGoogleNewsThrottleForTests,
  runWithGoogleNewsThrottle,
} from '../src/services/news/utils/google-news-throttle';
import {
  fetchUSMarketNewsViaGoogle,
  resetGoogleNewsCacheForTests,
} from '../src/services/news/sources/google-news';
import { fetchMacroNews, resetMacroNewsCacheForTests } from '../src/services/news/sources/macro';
import {
  fetchGlobalMediaNews,
  resetGlobalMediaCache,
  type GlobalMediaFeedConfig,
} from '../src/services/news/sources/global-media';
import {
  DEFAULT_VIP_ACCOUNTS,
  fetchVipSocialNews,
  resetVipSocialCacheForTests,
} from '../src/services/news/sources/vip-social';
import {
  fetchBloombergNews,
  resetBloombergFeedCache,
} from '../src/services/news/sources/bloomberg';

jest.mock('../src/utils/logger', () => ({
  logger: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

const rssDoc = (...items: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>${items.join('')}</channel></rss>`;

const rssItem = (
  title: string,
  link: string,
  pubDate = new Date().toUTCString(),
  sourceTag = '<source url="https://www.reuters.com">Reuters</source>',
) =>
  `<item><title><![CDATA[${title}]]></title><link>${link}</link><pubDate>${pubDate}</pubDate>${sourceTag}</item>`;

describe('Shared Google News RSS throttle and cross-module 429 cooldown', () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    resetGoogleNewsThrottleForTests();
    resetGoogleNewsCacheForTests();
    resetMacroNewsCacheForTests();
    resetGlobalMediaCache();
    resetVipSocialCacheForTests();
    resetBloombergFeedCache();
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('identifies news.google.com URLs and skips non-Google hosts', () => {
    expect(isGoogleNewsUrl('https://news.google.com/rss/search?q=fed')).toBe(true);
    expect(isGoogleNewsUrl('https://www.federalreserve.gov/feeds/press_all.xml')).toBe(false);
    expect(isGoogleNewsUrl('not-a-url')).toBe(false);
  });

  it('caps concurrent in-flight news.google.com requests at 2 and aborts queued requests on 429 cooldown', async () => {
    let active = 0;
    let maxActive = 0;
    const now = 5_000_000;

    const tasks = [0, 1, 2, 3].map(idx =>
      runWithGoogleNewsThrottle(
        `https://news.google.com/rss/search?q=query-${idx}`,
        async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await Promise.resolve();
          if (idx === 0) {
            recordGoogleNewsRateLimit({ retryAfterMs: 120_000, now });
          }
          active -= 1;
          return idx;
        },
        () => now,
      ),
    );

    const results = await Promise.all(tasks);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(results[0]).toEqual({ skipped: false, value: 0 });
    expect(results.slice(2).every(r => r.skipped)).toBe(true);
  });

  it('shares Google News 429 cooldown across google-news, macro, global-media, bloomberg, and vip-social without blocking direct feeds', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-24T04:00:00Z') });

    fetchMock.mockImplementation(async input => {
      const url = String(input);
      if (url.includes('news.google.com')) {
        return new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '180' } });
      }
      if (url.includes('federalreserve.gov')) {
        return new Response(rssDoc(rssItem('Fed holds policy rate', 'https://www.federalreserve.gov/newsevents/pressreleases/1.htm')), { status: 200 });
      }
      if (url.includes('ecb.europa.eu')) {
        return new Response(rssDoc(rssItem('ECB keeps deposit rate unchanged', 'https://www.ecb.europa.eu/press/pr/1.html')), { status: 200 });
      }
      if (url.includes('feeds.content.dowjones.io')) {
        return new Response(rssDoc(rssItem('US Treasuries steady ahead of auction', 'https://www.wsj.com/articles/1')), { status: 200 });
      }
      if (url.includes('feeds.bloomberg.com')) {
        return new Response('Blocked', { status: 403 });
      }
      return new Response(rssDoc(), { status: 200 });
    });

    // Global media hits 429 with Retry-After on Reuters Google News feed; direct WSJ feed still succeeds.
    const testMediaFeeds: GlobalMediaFeedConfig[] = [
      {
        id: 'reuters_markets',
        source: 'reuters',
        sourceTier: 'tier1',
        url: 'https://news.google.com/rss/search?q=site:reuters.com+markets',
        format: 'rss',
        defaultMarket: 'us',
        limit: 10,
      },
      {
        id: 'wsj_markets',
        source: 'wsj',
        sourceTier: 'tier1',
        url: 'https://feeds.content.dowjones.io/public/rss/RSSMarketsMain',
        format: 'rss',
        defaultMarket: 'us',
        limit: 10,
      },
    ];

    const mediaItems = await fetchGlobalMediaNews(undefined, testMediaFeeds);
    expect(mediaItems.map(i => i.source)).toEqual(['wsj']);
    expect(isGoogleNewsCoolingDown()).toBe(true);

    const callsBeforeOtherModules = fetchMock.mock.calls.length;

    // During shared Google News cooldown, google-news, vip-social, macro (Google feeds), and bloomberg (Google fallback)
    // must NOT hit news.google.com, while direct Fed/ECB feeds in macro still succeed.
    const usGoogle = await fetchUSMarketNewsViaGoogle();
    expect(usGoogle).toEqual([]);

    const vipItems = await fetchVipSocialNews([DEFAULT_VIP_ACCOUNTS[0]]);
    expect(vipItems).toEqual([]);

    const macroItems = await fetchMacroNews();
    expect(macroItems.map(i => i.source)).toEqual(['federal_reserve', 'ecb']);

    const bbgItems = await fetchBloombergNews();
    expect(bbgItems).toEqual([]);

    const newUrlsCalled = fetchMock.mock.calls
      .slice(callsBeforeOtherModules)
      .map(([url]) => String(url));
    expect(newUrlsCalled.some(url => url.includes('news.google.com'))).toBe(false);
    expect(newUrlsCalled).toEqual(
      expect.arrayContaining([
        'https://www.federalreserve.gov/feeds/press_all.xml',
        'https://www.ecb.europa.eu/rss/press.html',
      ]),
    );

    // After 5 minutes (base backoff > 180s Retry-After), Google News recovers across modules.
    jest.advanceTimersByTime(5 * 60_000 + 1_000);
    fetchMock.mockImplementation(async input => {
      const url = String(input);
      if (url.includes('news.google.com')) {
        return new Response(
          rssDoc(rssItem('Trump announces 25% tariff on imports', 'https://news.google.com/rss/articles/recovered-1')),
          { status: 200 },
        );
      }
      return new Response(rssDoc(), { status: 200 });
    });

    const recoveredVip = await fetchVipSocialNews([DEFAULT_VIP_ACCOUNTS[0]]);
    expect(recoveredVip).toHaveLength(1);
    expect(isGoogleNewsCoolingDown()).toBe(false);
  });

  it('recovers cleanly via recordGoogleNewsSuccess after repeated rate limits', () => {
    const t0 = 10_000_000;
    expect(recordGoogleNewsRateLimit({ now: t0 })).toBe(0);
    expect(recordGoogleNewsRateLimit({ now: t0 })).toBe(0);
    const until = recordGoogleNewsRateLimit({ now: t0 });
    expect(until).toBeGreaterThan(t0);
    expect(isGoogleNewsCoolingDown(t0 + 1_000)).toBe(true);

    recordGoogleNewsSuccess();
    expect(isGoogleNewsCoolingDown(t0 + 1_000)).toBe(false);
    expect(logger.error).not.toHaveBeenCalled();
  });
});
