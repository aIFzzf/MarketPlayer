import { logger } from '../src/utils/logger';
import { RssFeedCache, parseRetryAfterMs } from '../src/services/news/utils/rss-feed-cache';
import { fetchMacroNews, resetMacroNewsCacheForTests } from '../src/services/news/sources/macro';
import { fetchCryptoExtraNews } from '../src/services/news/sources/crypto-extra';
import {
  fetchAStockNewsViaGoogle,
  fetchHKMarketNewsViaGoogle,
  fetchUSMarketNewsViaGoogle,
  resetGoogleNewsCacheForTests,
} from '../src/services/news/sources/google-news';

jest.mock('../src/utils/logger', () => ({
  logger: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

const feed = (...items: string[]) => `<rss version="2.0"><channel>${items.join('')}</channel></rss>`;
const article = (title: string, link: string, date = 'Thu, 17 Dec 2026 00:00:00 GMT') =>
  `<item><title><![CDATA[${title}]]></title><link>${link}</link><pubDate>${date}</pubDate></item>`;

describe('parseRetryAfterMs', () => {
  it('parses delta-seconds and HTTP-date values and ignores invalid headers', () => {
    const now = Date.UTC(2026, 11, 17, 0, 0, 0);
    expect(parseRetryAfterMs('120', now)).toBe(120_000);
    expect(parseRetryAfterMs('0', now)).toBeNull();
    expect(parseRetryAfterMs(new Date(now + 90_000).toUTCString(), now)).toBe(90_000);
    expect(parseRetryAfterMs(new Date(now - 5_000).toUTCString(), now)).toBeNull();
    expect(parseRetryAfterMs('invalid-date', now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();
  });
});

describe('RssFeedCache', () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('serves cached items within TTL and deduplicates concurrent in-flight requests', async () => {
    let now = 1_000_000;
    const cache = new RssFeedCache(() => now);
    fetchMock.mockImplementation(async () => new Response(feed(article('Fed holds rates', 'https://example.com/1')), { status: 200 }));

    const [first, second] = await Promise.all([
      cache.getOrFetch('fed', 'https://example.com/rss', { cacheTtlMs: 240_000 }),
      cache.getOrFetch('fed', 'https://example.com/rss', { cacheTtlMs: 240_000 }),
    ]);

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Still inside 4-minute TTL -> no upstream fetch
    now += 120_000;
    const third = await cache.getOrFetch('fed', 'https://example.com/rss', { cacheTtlMs: 240_000 });
    expect(third).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After TTL expires -> refetches
    now += 121_000;
    await cache.getOrFetch('fed', 'https://example.com/rss', { cacheTtlMs: 240_000 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('backs off exponentially on HTTP 429, preserves stale cache, and recovers after cooldown', async () => {
    let now = 2_000_000;
    const cache = new RssFeedCache(() => now);
    const onFailure = jest.fn();

    fetchMock
      .mockResolvedValueOnce(new Response(feed(article('Cached Headline', 'https://example.com/cached')), { status: 200 }))
      .mockResolvedValueOnce(new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '420' } }))
      .mockResolvedValueOnce(new Response(feed(article('Fresh Headline', 'https://example.com/fresh')), { status: 200 }));

    // Initial prime
    const initial = await cache.getOrFetch('us-q1', 'https://news.google.com/rss/search?q=test', {
      cacheTtlMs: 60_000,
      rateLimitBackoffMs: 300_000,
      onFailure,
    });
    expect(initial.map(i => i.title)).toEqual(['Cached Headline']);

    // Expire TTL and hit 429 with Retry-After: 420s
    now += 61_000;
    const duringFailure = await cache.getOrFetch('us-q1', 'https://news.google.com/rss/search?q=test', {
      cacheTtlMs: 60_000,
      rateLimitBackoffMs: 300_000,
      onFailure,
    });
    expect(duringFailure.map(i => i.title)).toEqual(['Cached Headline']);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0][0]).toMatchObject({
      key: 'us-q1',
      status: 429,
      cooldownMs: 420_000,
      newlyEntered: true,
    });

    // Polling during cooldown returns stale cache without hitting upstream
    now += 200_000;
    const duringCooldown = await cache.getOrFetch('us-q1', 'https://news.google.com/rss/search?q=test', {
      cacheTtlMs: 60_000,
      rateLimitBackoffMs: 300_000,
      onFailure,
    });
    expect(duringCooldown.map(i => i.title)).toEqual(['Cached Headline']);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // After cooldown expires -> refetches and clears failure state
    now += 225_000;
    const recovered = await cache.getOrFetch('us-q1', 'https://news.google.com/rss/search?q=test', {
      cacheTtlMs: 60_000,
      rateLimitBackoffMs: 300_000,
      onFailure,
    });
    expect(recovered.map(i => i.title)).toEqual(['Fresh Headline']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('applies extended cooldown on HTTP 404 without spamming onFailure while cooling down', async () => {
    let now = 3_000_000;
    const cache = new RssFeedCache(() => now);
    const onFailure = jest.fn();

    fetchMock.mockResolvedValue(new Response('Not Found', { status: 404 }));

    await cache.getOrFetch('dead', 'https://example.com/missing.rss', {
      notFoundBackoffMs: 900_000,
      onFailure,
    });
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls[0][0].cooldownMs).toBe(900_000);

    // Subsequent polls within 15 minutes are skipped
    now += 300_000;
    const res = await cache.getOrFetch('dead', 'https://example.com/missing.rss', {
      notFoundBackoffMs: 900_000,
      onFailure,
    });
    expect(res).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledTimes(1);
  });
});

describe('Macro & Google News sources', () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    resetMacroNewsCacheForTests();
    resetGoogleNewsCacheForTests();
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('uses working ECB press.html and IMF Google News RSS URLs and caches repeated macro polls', async () => {
    fetchMock.mockImplementation(async url => {
      const target = String(url);
      if (target === 'https://www.federalreserve.gov/feeds/press_all.xml') {
        return new Response(feed(article('Fed Statement', 'https://www.federalreserve.gov/newsevents/pressreleases/1.htm')), { status: 200 });
      }
      if (target === 'https://www.ecb.europa.eu/rss/press.html') {
        return new Response(feed(article('ECB Policy Decision', 'https://www.ecb.europa.eu/press/pr/1.html')), { status: 200 });
      }
      if (target.includes('site:imf.org')) {
        return new Response(feed(article('IMF World Economic Outlook', 'https://news.google.com/rss/articles/imf1')), { status: 200 });
      }
      if (target.includes('central+bank')) {
        return new Response(feed(article('Macro Central Bank Headline', 'https://news.google.com/rss/articles/gmacro1')), { status: 200 });
      }
      return new Response(feed(article('Economic Data Headline', 'https://news.google.com/rss/articles/gecon1')), { status: 200 });
    });

    const first = await fetchMacroNews();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toContain('https://www.ecb.europa.eu/rss/press.html');
    expect(urls).not.toContain('https://www.ecb.europa.eu/rss/pressrelease.en.rss');
    expect(urls).not.toContain('https://www.imf.org/en/News/rss');
    expect(first.map(i => i.source)).toEqual(
      expect.arrayContaining(['federal_reserve', 'ecb', 'imf', 'google_news_macro', 'google_news_economic']),
    );
    expect(first.every(i => i.market === 'macro')).toBe(true);

    // Second immediate poll hits TTL cache with 0 additional HTTP calls
    const second = await fetchMacroNews();
    expect(second).toHaveLength(first.length);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('cools down rate-limited Google News queries without warning spam on subsequent polls', async () => {
    fetchMock.mockImplementation(async url => {
      const target = String(url);
      if (target.includes('bloomberg')) {
        return new Response('Rate limited', { status: 429 });
      }
      return new Response(feed(article('Market Rally', `https://news.google.com/rss/articles/${target.length}`)), { status: 200 });
    });

    const us1 = await fetchUSMarketNewsViaGoogle();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(us1.length).toBeGreaterThan(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Second poll within TTL/cooldown does zero upstream fetches and logs zero extra warnings
    const us2 = await fetchUSMarketNewsViaGoogle();
    expect(us2).toHaveLength(us1.length);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // HK and A-share markets remain independently functional
    const hk = await fetchHKMarketNewsViaGoogle();
    const aShare = await fetchAStockNewsViaGoogle();
    expect(hk.every(i => i.market === 'hk')).toBe(true);
    expect(aShare.every(i => i.market === 'a')).toBe(true);
  });

  it('sanitizes HTML tags and Google News stubs across Cointelegraph, Google News, and Macro RSS feeds', async () => {
    fetchMock.mockImplementation(async url => {
      const target = String(url);
      if (target.includes('cointelegraph.com')) {
        return new Response(
          feed(
            `<item><title><![CDATA[Aptos approves quantum signatures]]></title><link>https://cointelegraph.com/news/aptos</link><description><![CDATA[<p style="float:right"><img src="https://img.example.com/a.jpg"></p><p>AIP-137&nbsp;adds&nbsp;quantum-safe&nbsp;keys.</p>]]></description><pubDate>Thu, 17 Dec 2026 00:00:00 GMT</pubDate></item>`,
          ),
          { status: 200 },
        );
      }
      if (target.includes('theblock.co')) {
        return new Response(feed(), { status: 200 });
      }
      if (target.includes('news.google.com')) {
        return new Response(
          feed(
            `<item><title><![CDATA[Southbound inflows hit HK$1.35B - BigGo Finance]]></title><link>https://news.google.com/rss/articles/CBMiTest?oc=5</link><description><![CDATA[<a href="https://news.google.com/rss/articles/CBMiTest?oc=5">Southbound inflows hit HK$1.35B</a>&amp;nbsp;&amp;nbsp;<font color="#6f6f6f">BigGo Finance</font>]]></description><pubDate>Thu, 17 Dec 2026 00:00:00 GMT</pubDate></item>`,
          ),
          { status: 200 },
        );
      }
      return new Response(
        feed(
          `<item><title><![CDATA[Fed Policy Statement]]></title><link>https://www.federalreserve.gov/1.htm</link><description><![CDATA[<p>FOMC held rates steady.</p>]]></description><pubDate>Thu, 17 Dec 2026 00:00:00 GMT</pubDate></item>`,
        ),
        { status: 200 },
      );
    });

    const crypto = await fetchCryptoExtraNews();
    expect(crypto).toHaveLength(1);
    expect(crypto[0].content).toBe('AIP-137 adds quantum-safe keys.');

    const googleUs = await fetchUSMarketNewsViaGoogle();
    expect(googleUs.length).toBeGreaterThan(0);
    expect(googleUs[0].content).toBeUndefined();

    const macro = await fetchMacroNews();
    const fed = macro.find(i => i.source === 'federal_reserve');
    const gMacro = macro.find(i => i.source === 'google_news_macro');
    expect(fed?.content).toBe('FOMC held rates steady.');
    expect(gMacro?.content).toBeUndefined();
  });
});
