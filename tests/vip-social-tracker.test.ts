jest.mock('../src/config', () => ({
  config: {
    NEWS_POLL_CRON: '*/1 * * * *',
    MACRO_POLL_CRON: '*/5 * * * *',
    VIP_SOCIAL_CRON: '*/3 * * * *',
    NEWS_MAX_AGE_HOURS: 48,
    NEWS_FILTER_COMMENTARY: true,
    ENABLE_AI_SIGNAL: false,
    COLD_START_MODE: false,
    PUBLIC_BASE_URL: 'http://localhost:3000',
    PORT: 3000,
    BARK_SERVER_URL: 'https://api.day.app',
    REDIS_URL: 'redis://localhost:6379',
  },
}));
jest.mock('../src/services/discord/bot', () => ({ sendSignalToUser: jest.fn(), editMessage: jest.fn() }));
jest.mock('../src/services/feishu/bot', () => ({ sendMessageToUser: jest.fn(), updateMessage: jest.fn() }));
jest.mock('../src/services/email/mailer', () => ({ sendEmail: jest.fn() }));
jest.mock('../src/utils/http', () => ({ proxyAwareFetch: jest.fn() }));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../src/db/queries', () => ({
  createNewsItem: jest.fn(),
  getAllUsers: jest.fn(),
  getUserById: jest.fn(),
  getOrder: jest.fn(),
  getSignal: jest.fn(),
}));
jest.mock('../src/db/redis', () => ({
  redisClient: { get: jest.fn(async () => null), set: jest.fn(async () => 'OK') },
}));
jest.mock('../src/queues/news-queue', () => ({ enqueueNewsItem: jest.fn(async () => {}) }));
jest.mock('../src/services/news/filter', () => ({
  preFilter: jest.fn(async () => ({ pass: true })),
  markAsProcessed: jest.fn(async () => {}),
}));
jest.mock('../src/services/news/adapters/service', () => ({ newsService: { fetchNews: jest.fn() } }));
jest.mock('../src/services/news/translator', () => ({
  translateNewsItem: jest.fn(async (item: { title?: string; content?: string | null }) => ({
    ...item,
    title: item.title ? item.title.replace('Trump announces 60% tariff on China imports', '特朗普宣布对中国进口商品加征60%关税') : item.title,
  })),
  translateNewsItemsToChinese: jest.fn(async (items: unknown[]) => items),
}));
jest.mock('../src/services/notification/registry', () => ({
  notificationRegistry: { dispatch: jest.fn(async () => ({ bark: { status: 'sent' }, email: { status: 'sent' } })) },
}));
jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));

import cron from 'node-cron';
import { config } from '../src/config';
import { proxyAwareFetch } from '../src/utils/http';
import { createNewsItem, getAllUsers } from '../src/db/queries';
import { redisClient } from '../src/db/redis';
import { enqueueNewsItem } from '../src/queues/news-queue';
import { notificationRegistry } from '../src/services/notification/registry';
import {
  DEFAULT_VIP_ACCOUNTS,
  fetchVipSocialNews,
  getVipAccounts,
  isMarketMovingVipPost,
  resetVipSocialCacheForTests,
  setVipAccounts,
} from '../src/services/news/sources/vip-social';
import { runVipSocialFetch, startVipSocialFetcher } from '../src/services/scheduler/news-fetcher';
import { isHighSignalNews, priorityNews } from '../src/services/news/quality-filter';
import type { NewsItem } from '../src/models/signal';
import type { User } from '../src/models/user';

function makeResponse(body: string, status = 200, headers?: Record<string, string>) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => body,
    json: async () => JSON.parse(body),
  } as unknown as Response;
}

describe('VIP Social / Celebrity Tracker', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
    jest.mocked(createNewsItem).mockReset();
    resetVipSocialCacheForTests();
    process.env = { ...originalEnv };
    delete process.env.X_BEARER_TOKEN;
    delete process.env.RSSHUB_BASE_URL;
    delete process.env.VIP_SOCIAL_CRON;
    setVipAccounts(DEFAULT_VIP_ACCOUNTS);
    (config as { COLD_START_MODE: boolean }).COLD_START_MODE = false;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('DEFAULT_VIP_ACCOUNTS & runtime customization', () => {
    it('includes Trump, Musk, Fed, and Treasury Secretary by default', () => {
      const handles = DEFAULT_VIP_ACCOUNTS.map(a => a.handle);
      expect(handles).toEqual(['realDonaldTrump', 'elonmusk', 'federalreserve', 'SecScottBessent']);
    });

    it('supports getVipAccounts and setVipAccounts without leaking internal references', () => {
      const custom = [{
        handle: 'federalreserve',
        name: '美联储',
        role: 'FOMC',
        platforms: ['rss' as const],
        googleNewsQuery: 'Federal Reserve rate cut',
      }];
      setVipAccounts(custom);
      const fetched = getVipAccounts();
      expect(fetched).toHaveLength(1);
      expect(fetched[0].handle).toBe('federalreserve');
      fetched[0].name = 'mutated';
      expect(getVipAccounts()[0].name).toBe('美联储');
    });
  });

  describe('isMarketMovingVipPost', () => {
    it('matches tariff, Fed, China, oil, gold, chip/AI, Tesla, and crypto posts and infers symbols', () => {
      const tariff = isMarketMovingVipPost('We will impose a 60% tariff on China imports next week');
      expect(tariff.match).toBe(true);
      expect(tariff.symbols).toEqual(expect.arrayContaining(['SPY.US', '3033.HK', 'GC=F']));
      expect(tariff.matchedKeywords.length).toBeGreaterThanOrEqual(2);

      const fed = isMarketMovingVipPost('The Fed should cut interest rates by 50 basis points immediately, Powell is too late');
      expect(fed.match).toBe(true);
      expect(fed.symbols).toEqual(expect.arrayContaining(['SPY.US', 'GC=F']));

      const crypto = isMarketMovingVipPost('Bitcoin and Dogecoin strategic crypto reserve coming soon');
      expect(crypto.match).toBe(true);
      expect(crypto.symbols).toContain('BTC-USD');

      const tech = isMarketMovingVipPost('Tesla Robotaxi fleet powered by Nvidia AI chips and semiconductors');
      expect(tech.match).toBe(true);
      expect(tech.symbols).toEqual(expect.arrayContaining(['TSLA.US', 'NVDA.US']));

      const oilGold = isMarketMovingVipPost('OPEC crude oil output cut pushes gold prices to record highs');
      expect(oilGold.match).toBe(true);
      expect(oilGold.symbols).toContain('GC=F');

      const apple = isMarketMovingVipPost('Apple iPhone earnings beat revenue guidance');
      expect(apple.match).toBe(true);
      expect(apple.symbols).toEqual(['AAPL.US']);
    });

    it('rejects casual, sports, food, and entertainment chatter', () => {
      const casualPosts = [
        'Great round of golf this morning with friends in Florida!',
        'Happy birthday to my wonderful family, best weekend ever!',
        'Just watched an amazing movie with potato chips and olive oil popcorn.',
        'Congratulations to the team on winning the gold medal in football!',
        'I fed my dog before heading out to dinner tonight.',
      ];
      for (const text of casualPosts) {
        const result = isMarketMovingVipPost(text);
        expect(result.match).toBe(false);
        expect(result.symbols).toEqual([]);
      }
    });
  });

  describe('fetchVipSocialNews', () => {
    it('parses Google News RSS, filters casual posts, formats [VIP·特朗普], and deduplicates', async () => {
      const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel>
          <item>
            <title>Trump announces 60% tariff on China imports</title>
            <link>https://news.example.com/trump-tariff-1</link>
            <description>Major tariff announcement targeting China trade.</description>
            <pubDate>${new Date().toUTCString()}</pubDate>
          </item>
          <item>
            <title>Trump announces 60% tariff on China imports</title>
            <link>https://news.example.com/trump-tariff-1</link>
            <description>Duplicate entry.</description>
            <pubDate>${new Date().toUTCString()}</pubDate>
          </item>
          <item>
            <title>Trump enjoys sunny weekend golf tournament</title>
            <link>https://news.example.com/trump-golf</link>
            <description>Casual weekend outing.</description>
            <pubDate>${new Date().toUTCString()}</pubDate>
          </item>
        </channel></rss>`;

      jest.mocked(proxyAwareFetch).mockResolvedValue(makeResponse(rssXml));

      const items = await fetchVipSocialNews([DEFAULT_VIP_ACCOUNTS[0]]);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        source: 'vip_social',
        market: 'macro',
        title: '[VIP·特朗普] Trump announces 60% tariff on China imports',
        externalId: 'https://news.example.com/trump-tariff-1',
        url: 'https://news.example.com/trump-tariff-1',
      });
      expect(items[0].symbols).toEqual(expect.arrayContaining(['SPY.US', '3033.HK', 'GC=F']));
    });

    it('supports X API v2 and RSSHub channels when env vars are configured', async () => {
      process.env.X_BEARER_TOKEN = 'test-x-token';
      process.env.RSSHUB_BASE_URL = 'https://rsshub.example.com/';

      const xJson = JSON.stringify({
        data: [{
          id: '19000001',
          text: 'We are slashing Treasury yields and cutting taxes for US markets',
          created_at: new Date().toISOString(),
        }],
      });
      const truthRss = `<?xml version="1.0"?><rss version="2.0"><channel>
        <item>
          <title>Reciprocal tariff plan starts tomorrow on all imports</title>
          <link>https://truthsocial.com/@realDonaldTrump/posts/999</link>
          <pubDate>${new Date().toUTCString()}</pubDate>
        </item>
      </channel></rss>`;

      jest.mocked(proxyAwareFetch).mockImplementation(async (url: string | URL | Request) => {
        const href = String(url);
        if (href.startsWith('https://api.twitter.com/2/')) return makeResponse(xJson);
        if (href.includes('/truthsocial/user/realDonaldTrump')) return makeResponse(truthRss);
        return makeResponse('<rss><channel></channel></rss>');
      });

      const items = await fetchVipSocialNews([DEFAULT_VIP_ACCOUNTS[0]]);
      expect(items).toHaveLength(2);
      expect(items.map(i => i.externalId)).toEqual(expect.arrayContaining([
        'x:19000001',
        'https://truthsocial.com/@realDonaldTrump/posts/999',
      ]));
      expect(items.every(i => i.title?.startsWith('[VIP·特朗普] '))).toBe(true);
    });

    it('remains resilient when all feeds fail offline', async () => {
      jest.mocked(proxyAwareFetch).mockRejectedValue(new Error('ETIMEDOUT'));
      const items = await fetchVipSocialNews();
      expect(items).toEqual([]);
    });
  });

  describe('runVipSocialFetch & omnichannel push', () => {
    const activeUser: User = {
      id: 'user-vip-1',
      email: 'trader@example.com',
      barkUrl: 'https://api.day.app/test-key',
      notificationChannels: ['bark', 'email'],
      notificationPreferences: { events: { news: true } },
      riskPreference: 'balanced',
      dailySignalLimit: 20,
      riskAgreementSigned: true,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    it('deduplicates persisted VIP items and triggers high-priority Bark/Email push only once', async () => {
      const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel>
          <item>
            <title>Trump announces 60% tariff on China imports</title>
            <link>https://news.example.com/trump-tariff-push</link>
            <description>Tariff shock hits global equities.</description>
            <pubDate>${new Date().toUTCString()}</pubDate>
          </item>
        </channel></rss>`;

      jest.mocked(proxyAwareFetch).mockResolvedValue(makeResponse(rssXml));
      setVipAccounts([DEFAULT_VIP_ACCOUNTS[0]]);

      const persisted: NewsItem = {
        id: 'news-vip-1',
        source: 'vip_social',
        externalId: 'https://news.example.com/trump-tariff-push',
        title: '[VIP·特朗普] 特朗普宣布对中国进口商品加征60%关税',
        content: 'Tariff shock hits global equities.',
        url: 'https://news.example.com/trump-tariff-push',
        market: 'macro',
        symbols: ['SPY.US', '3033.HK', 'GC=F'],
        triggerType: 'news',
        aiProcessed: false,
        publishedAt: new Date(),
        createdAt: new Date(),
        firstRevision: true,
      };

      jest.mocked(createNewsItem)
        .mockResolvedValueOnce(persisted)
        .mockResolvedValueOnce(null); // Second run: already in DB (ON CONFLICT DO NOTHING)
      jest.mocked(getAllUsers).mockResolvedValue([activeUser]);
      jest.mocked(redisClient.set).mockResolvedValue('OK');

      const firstCount = await runVipSocialFetch();
      expect(firstCount).toBe(1);
      expect(enqueueNewsItem).toHaveBeenCalledWith('news-vip-1');
      expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
      expect(notificationRegistry.dispatch).toHaveBeenCalledWith(
        activeUser,
        expect.objectContaining({
          eventType: 'news',
          urgency: 'high',
          title: '🔴 [VIP·特朗普] 特朗普宣布对中国进口商品加征60%关税 [偏空 📉]',
          body: expect.stringMatching(/【权威来源】.*\n【核心事件】.*加征60%关税.*\n【方向与影响】偏空.*\n【涉及标的】.*SPY.US/),
        }),
        {},
      );

      // Second fetch with the same post must NOT push again.
      const secondCount = await runVipSocialFetch();
      expect(secondCount).toBe(0);
      expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
    });

    it('fails gracefully without crashing when no users have notification channels configured', async () => {
      const rssXml = `<?xml version="1.0"?><rss version="2.0"><channel>
        <item>
          <title>Powell signals Fed rate cut on cooling CPI</title>
          <link>https://news.example.com/fed-cut</link>
          <pubDate>${new Date().toUTCString()}</pubDate>
        </item>
      </channel></rss>`;

      jest.mocked(proxyAwareFetch).mockResolvedValue(makeResponse(rssXml));
      setVipAccounts([DEFAULT_VIP_ACCOUNTS[2]]);
      jest.mocked(createNewsItem).mockResolvedValueOnce({
        id: 'news-vip-2',
        source: 'vip_social',
        externalId: 'https://news.example.com/fed-cut',
        title: '[VIP·美联储] Powell signals Fed rate cut on cooling CPI',
        market: 'macro',
        symbols: ['SPY.US', 'GC=F'],
        aiProcessed: false,
        publishedAt: new Date(),
        createdAt: new Date(),
        firstRevision: true,
      });
      jest.mocked(getAllUsers).mockResolvedValue([]);

      await expect(runVipSocialFetch()).resolves.toBe(1);
      expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
    });

    it('skips scheduling in COLD_START_MODE and schedules VIP_SOCIAL_CRON otherwise', () => {
      (config as { COLD_START_MODE: boolean }).COLD_START_MODE = true;
      expect(startVipSocialFetcher()).toBeNull();
      expect(cron.schedule).not.toHaveBeenCalled();

      (config as { COLD_START_MODE: boolean }).COLD_START_MODE = false;
      expect(startVipSocialFetcher()).not.toBeNull();
      expect(cron.schedule).toHaveBeenCalledWith('*/3 * * * *', expect.any(Function));
    });
  });

  describe('VIP social strict core-event push gate (no free pass)', () => {
    it('blocks speculative/commentary VIP posts while allowing concrete policy/tariff statements', () => {
      const speculativeVipBySource = {
        source: 'vip_social',
        title: 'Why Trump might be worried about yields?',
        content: 'Commentary-like phrasing that must be filtered even for VIP.',
        url: 'https://x.com/realDonaldTrump/status/123',
      };
      const vipByPrefix = {
        source: 'rss',
        title: '[VIP·马斯克] Could Dogecoin and Tesla partner on payments?',
        content: 'Speculative phrasing.',
        url: 'https://x.com/elonmusk/status/456',
      };
      const concreteVipTariff = {
        source: 'vip_social',
        title: '[VIP·特朗普] 特朗普宣布对中国进口商品加征60%关税',
        url: 'https://truthsocial.com/@realDonaldTrump/posts/999',
      };

      expect(isHighSignalNews(speculativeVipBySource).pass).toBe(false);
      expect(priorityNews(speculativeVipBySource).pass).toBe(false);
      expect(isHighSignalNews(vipByPrefix).pass).toBe(false);
      expect(priorityNews(vipByPrefix).pass).toBe(false);
      expect(isHighSignalNews(concreteVipTariff)).toEqual({ pass: true, category: 'vip' });
      expect(priorityNews(concreteVipTariff)).toEqual({ pass: true, category: 'vip' });
    });
  });

  describe('TTL cache, in-flight coalescing, and 429 rate-limit cooldown', () => {
    it('serves fresh TTL cache within 2m and coalesces concurrent fetchVipSocialNews calls', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-12-17T02:00:00.000Z'));

      const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel>
          <item>
            <title>Trump announces 60% tariff on China imports</title>
            <link>https://news.example.com/trump-cache-1</link>
            <pubDate>${new Date().toUTCString()}</pubDate>
          </item>
        </channel></rss>`;

      jest.mocked(proxyAwareFetch).mockImplementation(async () => makeResponse(rssXml));

      const [first, second] = await Promise.all([
        fetchVipSocialNews([DEFAULT_VIP_ACCOUNTS[0]]),
        fetchVipSocialNews([DEFAULT_VIP_ACCOUNTS[0]]),
      ]);
      expect(first).toHaveLength(1);
      expect(second).toHaveLength(1);
      expect(proxyAwareFetch).toHaveBeenCalledTimes(1);

      // Subsequent call within 2-minute TTL returns cached data without network I/O
      jest.advanceTimersByTime(90_000);
      const third = await fetchVipSocialNews([DEFAULT_VIP_ACCOUNTS[0]]);
      expect(third).toHaveLength(1);
      expect(proxyAwareFetch).toHaveBeenCalledTimes(1);

      // After 2-minute TTL expires, refreshes from upstream
      jest.advanceTimersByTime(40_000);
      const fourth = await fetchVipSocialNews([DEFAULT_VIP_ACCOUNTS[0]]);
      expect(fourth).toHaveLength(1);
      expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
    });

    it('applies shared Google News 429 cooldown across accounts, preserves stale cache, and recovers after backoff', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-12-17T02:00:00.000Z'));

      const trumpXml = `<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel>
          <item>
            <title>Trump announces 25% tariff on imports</title>
            <link>https://news.example.com/trump-stale-1</link>
            <pubDate>${new Date().toUTCString()}</pubDate>
          </item>
        </channel></rss>`;

      // Seed fresh cache for account 0
      jest.mocked(proxyAwareFetch).mockResolvedValueOnce(makeResponse(trumpXml));
      const seeded = await fetchVipSocialNews([DEFAULT_VIP_ACCOUNTS[0]]);
      expect(seeded).toHaveLength(1);

      // Advance past 2m TTL so next fetch hits upstream, then return HTTP 429
      jest.advanceTimersByTime(130_000);
      jest.mocked(proxyAwareFetch).mockResolvedValue(makeResponse('Too Many Requests', 429, { 'Retry-After': '240' }));

      // Fetch across all 4 accounts: once first batch hits 429 on Google News,
      // shared Google News cooldown blocks remaining accounts from piling on,
      // and stale cached items for account 0 are preserved!
      const during429 = await fetchVipSocialNews(DEFAULT_VIP_ACCOUNTS);
      expect(during429).toHaveLength(1);
      expect(during429[0].externalId).toBe('https://news.example.com/trump-stale-1');
      const callsAfterFirst429 = jest.mocked(proxyAwareFetch).mock.calls.length;
      expect(callsAfterFirst429).toBeLessThanOrEqual(3); // 1 seed + at most 2 in first concurrency batch

      // Calling again during cooldown makes zero additional HTTP requests
      jest.advanceTimersByTime(60_000);
      const stillCoolingDown = await fetchVipSocialNews(DEFAULT_VIP_ACCOUNTS);
      expect(stillCoolingDown).toHaveLength(1);
      expect(proxyAwareFetch).toHaveBeenCalledTimes(callsAfterFirst429);

      // Once 5-minute backoff expires, Google News recovers and fetches fresh items
      jest.advanceTimersByTime(5 * 60_000);
      const fedXml = `<?xml version="1.0" encoding="UTF-8"?>
        <rss version="2.0"><channel>
          <item>
            <title>Powell signals Fed rate cut of 25 bps</title>
            <link>https://news.example.com/fed-recovered-1</link>
            <pubDate>${new Date().toUTCString()}</pubDate>
          </item>
        </channel></rss>`;
      jest.mocked(proxyAwareFetch).mockImplementation(async url => {
        if (String(url).includes('Federal%20Reserve')) return makeResponse(fedXml);
        return makeResponse(trumpXml);
      });

      const recovered = await fetchVipSocialNews([DEFAULT_VIP_ACCOUNTS[0], DEFAULT_VIP_ACCOUNTS[2]]);
      expect(recovered.map(item => item.externalId)).toEqual(
        expect.arrayContaining(['https://news.example.com/trump-stale-1', 'https://news.example.com/fed-recovered-1']),
      );
      expect(jest.mocked(proxyAwareFetch).mock.calls.length).toBeGreaterThan(callsAfterFirst429);
    });
  });
});
