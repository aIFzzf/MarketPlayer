jest.mock('../src/db/queries', () => ({
  getAllUsers: jest.fn(),
  getNewsItem: jest.fn(),
  updateNewsItem: jest.fn(),
  getSignal: jest.fn(),
  getUserById: jest.fn(),
  getOrder: jest.fn(),
}));
jest.mock('../src/services/notification/registry', () => ({
  notificationRegistry: {
    dispatch: jest.fn(async () => ({ bark: { status: 'sent' } })),
  },
}));
jest.mock('../src/services/notification/events', () => ({
  publishTradingEvent: jest.fn(),
}));
jest.mock('../src/services/discord/bot', () => ({ sendSignalToUser: jest.fn(), editMessage: jest.fn() }));
jest.mock('../src/services/feishu/bot', () => ({ sendMessageToUser: jest.fn(), updateMessage: jest.fn() }));
jest.mock('../src/services/email/mailer', () => ({ sendEmail: jest.fn() }));
jest.mock('../src/services/market-data', () => ({ getLatestPrice: jest.fn() }));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { redisClient } from '../src/db/redis';
import { getAllUsers } from '../src/db/queries';
import { notificationRegistry } from '../src/services/notification/registry';
import { claimSemanticEvent, resetSemanticDedupCacheForTests } from '../src/services/news/event';
import {
  NEWS_PUSH_RATE_LIMITS,
  pushRawNewsToSubscribers,
  pushVipBreakingNewsToSubscribers,
  resetNewsPushGateStateForTests,
} from '../src/services/notification/pusher';
import type { NewsItem } from '../src/models/signal';
import type { User } from '../src/models/user';

const mockedGetAllUsers = getAllUsers as jest.MockedFunction<typeof getAllUsers>;
const mockedDispatch = notificationRegistry.dispatch as jest.MockedFunction<typeof notificationRegistry.dispatch>;

function makeUser(id = 'user-1'): User {
  return {
    id,
    isActive: true,
    notificationChannels: ['bark'],
    notificationPreferences: { events: { news: true } },
    barkKey: 'bark-test-key',
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as User;
}

function makeNews(id: string, title: string, overrides: Partial<NewsItem> = {}): NewsItem {
  return {
    id,
    source: 'reuters',
    externalId: id,
    title,
    market: 'macro',
    symbols: [],
    triggerType: 'news',
    aiProcessed: false,
    publishedAt: new Date(),
    createdAt: new Date(),
    ...overrides,
  };
}

describe('News semantic dedup and push quota fallback when Redis Proxy is uninitialized', () => {
  beforeEach(() => {
    resetSemanticDedupCacheForTests();
    resetNewsPushGateStateForTests();
    jest.clearAllMocks();
    mockedGetAllUsers.mockResolvedValue([makeUser()]);
    mockedDispatch.mockResolvedValue({ bark: { status: 'sent', messageId: 'm1' } });
  });

  it('keeps throwing on direct uninitialized redisClient access', () => {
    expect(() => redisClient.get).toThrow('Redis client not initialized. Call initRedis() first.');
  });

  it('claimSemanticEvent falls back to in-memory 12h dedup without throwing', async () => {
    const first = makeNews('n1', 'Fed cuts interest rates by 25 bps to 4.25%', { eventKey: 'ev-fed-25' });
    const duplicate = makeNews('n2', '美联储宣布降息25个基点至4.25%', { eventKey: 'ev-fed-25' });
    const distinct = makeNews('n3', 'US CPI rises 3.5% YoY in March, beating estimates', { eventKey: 'ev-cpi-35' });

    await expect(claimSemanticEvent('queue', first)).resolves.toBe(true);
    await expect(claimSemanticEvent('queue', duplicate)).resolves.toBe(false);
    await expect(claimSemanticEvent('queue', distinct)).resolves.toBe(true);
  });

  it('pushRawNewsToSubscribers and pushVipBreakingNewsToSubscribers fall back to in-memory quota sliding window without throwing', async () => {
    const standardHeadlines = [
      makeNews('s1', 'Apple announces share buyback authorization', { source: 'wire', market: 'us', symbols: ['AAPL.US'] }),
      makeNews('s2', 'Nvidia beats Q4 earnings and raises guidance', { source: 'wire', market: 'us', symbols: ['NVDA.US'] }),
      makeNews('s3', 'Amazon approves share repurchase program', { source: 'wire', market: 'us', symbols: ['AMZN.US'] }),
      makeNews('s4', 'Microsoft announces stock buyback plan', { source: 'wire', market: 'us', symbols: ['MSFT.US'] }),
    ];

    for (const item of standardHeadlines) {
      await expect(pushRawNewsToSubscribers(item)).resolves.toBeUndefined();
    }

    // Standard quota allows maxPerHour (3) and blocks the 4th standard push
    expect(mockedDispatch).toHaveBeenCalledTimes(NEWS_PUSH_RATE_LIMITS.maxPerHour);

    // Critical slot should still be allowed via in-memory sliding window
    const criticalItem = makeNews(
      'c1',
      '[VIP·特朗普] 特朗普宣布对中国进口商品加征60%关税',
      { source: 'vip_social', market: 'macro' },
    );
    await expect(pushVipBreakingNewsToSubscribers(criticalItem)).resolves.toBeUndefined();
    expect(mockedDispatch).toHaveBeenCalledTimes(NEWS_PUSH_RATE_LIMITS.maxPerHour + 1);
  });
});
