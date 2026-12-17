jest.mock('../src/config', () => ({
  config: {
    REDIS_URL: 'redis://localhost:6379',
    ENABLE_AI_SIGNAL: false,
    AI_DAILY_CALL_LIMIT: 100,
    PUBLIC_BASE_URL: 'https://market.example',
    BARK_SERVER_URL: 'https://api.day.app',
  },
}));
jest.mock('../src/db/redis', () => ({
  redisClient: {
    get: jest.fn(),
    set: jest.fn(),
    setEx: jest.fn(),
    incr: jest.fn(),
    expire: jest.fn(),
  },
}));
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
jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({ add: jest.fn() })),
  Worker: jest.fn().mockImplementation(() => ({ on: jest.fn() })),
}));

import { redisClient } from '../src/db/redis';
import { getAllUsers, getNewsItem } from '../src/db/queries';
import { notificationRegistry } from '../src/services/notification/registry';
import { scoreNewsImportance, priorityNews, isHighSignalNews } from '../src/services/news/quality-filter';
import {
  areSemanticallyDuplicate,
  buildSemanticFingerprint,
  stripHeadlineDecorations,
} from '../src/services/news/event';
import { formatNewsPushBody } from '../src/services/news/impact-analyzer';
import {
  pushRawNewsToSubscribers,
  pushVipBreakingNewsToSubscribers,
  resetNewsPushGateStateForTests,
} from '../src/services/notification/pusher';
import { processNewsItem } from '../src/queues/news-queue';
import type { NewsItem } from '../src/models/signal';
import type { User } from '../src/models/user';

const redisStore = new Map<string, string>();

const testUser: User = {
  id: 'user-push-gate-1',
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

function makeNews(overrides: Partial<NewsItem>): NewsItem {
  return {
    id: `news-${Math.random().toString(36).slice(2, 8)}`,
    source: 'reuters',
    title: 'Fed cuts interest rates by 25 bps',
    market: 'macro',
    symbols: [],
    aiProcessed: false,
    publishedAt: new Date(),
    createdAt: new Date(),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  redisStore.clear();
  resetNewsPushGateStateForTests();

  jest.mocked(getAllUsers).mockResolvedValue([testUser]);
  jest.mocked(redisClient.get).mockImplementation(async (...args: unknown[]) => redisStore.get(String(args[0])) ?? null);
  jest.mocked(redisClient.set).mockImplementation(async (...args: unknown[]) => {
    const k = String(args[0]);
    const val = args[1];
    const opts = args[2];
    if (opts && typeof opts === 'object' && 'NX' in opts && (opts as { NX?: boolean }).NX && redisStore.has(k)) {
      return null;
    }
    redisStore.set(k, String(val));
    return 'OK';
  });
  jest.mocked(redisClient.setEx).mockImplementation(async (...args: unknown[]) => {
    redisStore.set(String(args[0]), String(args[2]));
    return 'OK';
  });
  jest.mocked(redisClient.incr).mockImplementation(async (...args: unknown[]) => {
    const k = String(args[0]);
    const next = Number(redisStore.get(k) || '0') + 1;
    redisStore.set(k, String(next));
    return next;
  });
  jest.mocked(redisClient.expire).mockResolvedValue(true as never);
});

describe('Strict Institutional Push Gate — Real DB Garbage Blocked', () => {
  const realGarbageCases: Array<[string, Partial<NewsItem>]> = [
    [
      'VIP TradingView retail gold tutorial',
      {
        source: 'vip_social',
        title: '[VIP·美联储] 我如何围绕 CPI、NFP 和 FOMC（真实例子）交易黄金以换取 OANDA:XAUUSD by TGSignals - TradingView',
        market: 'macro',
      },
    ],
    [
      'Editorial about Fed Chair Kevin Warsh',
      {
        source: 'google_news_macro',
        title: 'Editorial: Credit Fed Chair Kevin Warsh for defying Donald Trump’s interest-rate bluster - Scranton Times-Tribune',
        market: 'macro',
      },
    ],
    [
      'Facebook comment link spam',
      {
        source: 'google_news',
        title: 'Market update on stocks | 通过 ANC 24/7 链接到评论部分的完整故事。 - Facebook',
        market: 'us',
      },
    ],
    [
      'Markets Pulse opinion/poll',
      {
        source: 'bloomberg',
        title: '市场脉搏：标准普尔 500 指数将无法在 2027 年重回历史高位',
        market: 'us',
      },
    ],
    [
      'Generic France macro opinion',
      {
        source: 'bloomberg',
        title: '法国经济低迷将持续到总统选举',
        market: 'macro',
      },
    ],
    [
      'Routine daily market wrap (News4JAX)',
      {
        source: 'google_news',
        title: '尽管美国股市大部分下跌，英伟达仍引领华尔街走高 - News4JAX',
        market: 'us',
      },
    ],
    [
      'Minor regional central bank personnel news (Ukraine)',
      {
        source: 'bloomberg',
        title: 'Ukraine Looks to Replace Likely Next Acting Central Bank Chief',
        market: 'macro',
      },
    ],
    [
      'Minor private asset-backed bond deal (Altum Digital)',
      {
        source: 'bloomberg',
        title: 'Altum Digital 考虑出售与美国数据中心相关的资产支持债券',
        market: 'us',
      },
    ],
  ];

  it.each(realGarbageCases)('blocks %s from push gate and priority alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    await pushVipBreakingNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('rejects hard noise even in isHighSignalNews (no VIP free pass)', () => {
    expect(isHighSignalNews({
      source: 'vip_social',
      title: '[VIP·美联储] 我如何围绕 CPI、NFP 和 FOMC（真实例子）交易黄金以换取 OANDA:XAUUSD by TGSignals - TradingView',
    }).pass).toBe(false);
  });
});

describe('Strict Institutional Push Gate — Genuine Core Market-Moving Catalysts Pass', () => {
  const coreCatalysts: Array<[string, Partial<NewsItem>, string]> = [
    [
      'FOMC rate decision',
      { source: 'fed_official', title: 'FOMC cuts interest rates by 25 bps to 4.25%-4.50%', market: 'macro' },
      'central_bank',
    ],
    [
      'US CPI surprise',
      { source: 'reuters', title: 'US CPI rises 3.5% YoY in March, beating estimates', market: 'macro' },
      'macro_data',
    ],
    [
      'NVDA earnings beat & guidance raise',
      { source: 'bloomberg', title: 'Nvidia beats Q4 earnings and raises revenue guidance by 18%', market: 'us', symbols: ['NVDA.US'] },
      'corporate_catalyst',
    ],
    [
      'Trump 60% tariff on China imports',
      { source: 'vip_social', title: '[VIP·特朗普] 特朗普宣布对中国进口商品加征60%关税', market: 'macro' },
      'geopolitics_trade',
    ],
    [
      'Trump/Xi US-China computing chip export policy',
      { source: 'vip_social', title: '[VIP·特朗普] 中国习近平称唐纳德·特朗普告诉他美国可以向中国出口更多计算芯片 - WETM', market: 'macro' },
      'geopolitics_trade',
    ],
    [
      '$780M Bitcoin spot ETF outflow',
      { source: 'coindesk', title: 'Bitcoin spot ETF sees $780 million single-day outflow', market: 'btc', symbols: ['BTC-USD'] },
      'crypto_shock',
    ],
  ];

  it.each(coreCatalysts)('scores %s as pushEligible (score >= 75, category=%s)', (_label, item, expectedCategory) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(scored.coreEventCategory).toBe(expectedCategory);
    expect(['high', 'critical']).toContain(scored.tier);
  });

  it('gives Tier-1 authoritative sources a higher authority bonus than unverified sources', () => {
    const reuters = scoreNewsImportance({
      source: 'reuters',
      title: 'US CPI rises 3.5% YoY, above estimates',
      market: 'macro',
    });
    const unverified = scoreNewsImportance({
      source: 'google_news',
      title: 'US CPI rises 3.5% YoY, above estimates',
      market: 'macro',
    });
    expect(reuters.sourceTier).toBe('tier1');
    expect(unverified.sourceTier).toBe('unverified');
    expect(reuters.score).toBeGreaterThan(unverified.score);
  });
});

describe('Cross-Source & Cross-Language Semantic Deduplication (7x Trump/Xi -> 1 Push)', () => {
  const sevenSyndicatedVariants = [
    {
      source: 'vip_social',
      title: '[VIP·特朗普] 中国习近平称唐纳德·特朗普告诉他美国可以向中国出口更多计算芯片 - WETM',
    },
    {
      source: 'bloomberg',
      title: '[VIP·特朗普] 北京称特朗普告诉习近平美国“愿意向中国出口更多芯片”',
    },
    {
      source: 'google_news',
      title: '[VIP·特朗普] 中国习近平称唐纳德·特朗普告诉他美国可以向中国出口更多计算芯片 - 密苏里州',
    },
    {
      source: 'reuters',
      title: "[VIP·特朗普] China's Xi Jinping says Donald Trump told him the US could export more computing chips to China - The Herald Journal",
    },
    {
      source: 'google_news',
      title: "[VIP·特朗普] China's Xi Jinping says Donald Trump told him the US could export more computing chips to China - Press Democrat",
    },
    {
      source: 'google_news',
      title: "[VIP·特朗普] China's Xi Jinping says Donald Trump told him the US could export more computing chips to China - Boston Herald",
    },
    {
      source: 'google_news',
      title: "[VIP·特朗普] China's Xi Jinping says Donald Trump told him the US could export more computing chips to China - WHDH",
    },
  ];

  it('strips publisher suffixes and [VIP·xxx] prefixes cleanly', () => {
    expect(stripHeadlineDecorations(sevenSyndicatedVariants[0].title))
      .toBe('中国习近平称唐纳德·特朗普告诉他美国可以向中国出口更多计算芯片');
    expect(stripHeadlineDecorations(sevenSyndicatedVariants[3].title))
      .toBe("China's Xi Jinping says Donald Trump told him the US could export more computing chips to China");
  });

  it('maps English and Chinese variants to identical canonical tokens and marks them semantically duplicate', () => {
    const firstFp = buildSemanticFingerprint(sevenSyndicatedVariants[0]);
    expect(firstFp.canonicalTokens).toEqual(expect.arrayContaining(['china', 'xi', 'trump', 'us', 'export', 'chip']));

    for (const variant of sevenSyndicatedVariants.slice(1)) {
      const fp = buildSemanticFingerprint(variant);
      expect(areSemanticallyDuplicate(firstFp, fp)).toBe(true);
    }
  });

  it('collapses all 7 syndicated Trump/Xi stories across sources into exactly 1 push', async () => {
    for (const variant of sevenSyndicatedVariants) {
      await pushVipBreakingNewsToSubscribers(makeNews({
        source: variant.source,
        title: variant.title,
        market: 'macro',
      }));
    }
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
  });

  it('also deduplicates across news-queue processNewsItem within 12h window', async () => {
    const itemA = makeNews({
      id: 'q-1',
      source: 'reuters',
      title: 'FOMC cuts interest rates by 25 bps',
      market: 'macro',
    });
    const itemB = makeNews({
      id: 'q-2',
      source: 'bloomberg',
      title: '美联储宣布降息25个基点 - 彭博社',
      market: 'macro',
    });
    jest.mocked(getNewsItem)
      .mockResolvedValueOnce(itemA)
      .mockResolvedValueOnce(itemB);

    await processNewsItem('q-1');
    await processNewsItem('q-2');

    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('Per-User Push Rate Limiter & Structured Formatting', () => {
  it('enforces max 3 standard pushes per hour, allowing up to 2 extra critical (score >= 90) slots', async () => {
    // 3 high-priority (score 75..89) distinct events -> all 3 should pass
    const standardEvents = [
      makeNews({ source: 'google_news', title: 'Apple shares jump 6% after product demand surge', market: 'us', symbols: ['AAPL.US'] }),
      makeNews({ source: 'google_news', title: 'FDA approves new treatment for cancer therapy', market: 'us', symbols: ['PFE.US'] }),
      makeNews({ source: 'google_news', title: 'Company files for bankruptcy after debt default', market: 'us', symbols: ['XYZ.US'] }),
    ];
    for (const ev of standardEvents) {
      const s = scoreNewsImportance(ev);
      expect(s.pushEligible).toBe(true);
      expect(s.score).toBeLessThan(90);
      await pushRawNewsToSubscribers(ev);
    }
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(3);

    // 4th standard event (< 90) in the same hour -> MUST be rate-limited
    const fourthStandard = makeNews({
      source: 'google_news',
      title: 'GameStop 申请发行 6 亿股新股',
      market: 'us',
      symbols: ['GME.US'],
    });
    expect(scoreNewsImportance(fourthStandard).score).toBeLessThan(90);
    await pushRawNewsToSubscribers(fourthStandard);
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(3);

    // 2 critical tier-0 shocks (score >= 90) -> allowed via the 2 extra critical slots (slots 4 and 5)
    const critical1 = makeNews({
      source: 'reuters',
      title: 'FOMC cuts interest rates by 50 bps in emergency decision',
      market: 'macro',
    });
    const critical2 = makeNews({
      source: 'bloomberg',
      title: 'OPEC+ announces 2 million barrel oil output cut',
      market: 'macro',
    });
    const critical3 = makeNews({
      source: 'wsj',
      title: 'Nvidia beats Q4 earnings by 25% and raises guidance',
      market: 'us',
      symbols: ['NVDA.US'],
    });
    expect(scoreNewsImportance(critical1).score).toBeGreaterThanOrEqual(90);
    expect(scoreNewsImportance(critical2).score).toBeGreaterThanOrEqual(90);
    expect(scoreNewsImportance(critical3).score).toBeGreaterThanOrEqual(90);

    await pushRawNewsToSubscribers(critical1);
    await pushRawNewsToSubscribers(critical2);
    await pushRawNewsToSubscribers(critical3); // 6th push in 1h -> blocked even for critical!

    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(5);
  });

  it('formats pushed news body with 【权威来源】【核心事件】【方向与影响】【涉及标的】', () => {
    const body = formatNewsPushBody({
      source: 'reuters',
      title: 'FOMC cuts interest rates by 25 bps - Reuters',
      market: 'macro',
      symbols: ['SPY.US', 'TLT.US'],
    });
    expect(body).toContain('【权威来源】路透社 (Reuters)');
    expect(body).toContain('【核心事件】FOMC cuts interest rates by 25 bps');
    expect(body).toContain('【方向与影响】偏多');
    expect(body).toContain('【涉及标的】SPY.US, TLT.US');
  });
});

describe('Central Bank Supervision & Minor Regional Central Bank Push Guard', () => {
  const falsePositiveCentralBankItems: Array<[string, Partial<NewsItem>]> = [
    [
      'Fed routine bank enforcement termination (CN)',
      {
        source: 'fed_official',
        title: '美联储宣布终止与 Peoples-Marion Bancorp, Inc. 和人民银行的执法行动',
        market: 'macro',
      },
    ],
    [
      'Fed routine bank enforcement termination (EN)',
      {
        source: 'federal_reserve',
        title: 'Federal Reserve Board announces termination of enforcement action with Peoples-Marion Bancorp, Inc.',
        market: 'macro',
      },
    ],
    [
      'Fed former employee enforcement action',
      {
        source: 'fed_official',
        title: '美联储对遗产州立银行前雇员采取执法行动',
        market: 'macro',
      },
    ],
    [
      'Minor regional CB implied-path commentary (RBNZ CN)',
      {
        source: 'bloomberg',
        title: '新西兰经济缓慢扩张意味着新西兰央行将逐步加息',
        market: 'macro',
      },
    ],
    [
      'Minor regional CB implied-path commentary (RBNZ EN)',
      {
        source: 'bloomberg',
        title: 'Slow New Zealand Expansion Means RBNZ Will Gradually Hike Rates',
        market: 'macro',
      },
    ],
    [
      'Minor regional CB decision (Chile)',
      {
        source: 'bloomberg',
        title: '智利央行宣布维持基准利率在5.0%不变',
        market: 'macro',
      },
    ],
    [
      'Look-at explainer wrapper on ECB hike (CN)',
      {
        source: 'reuters',
        title: '查看欧洲央行今年第三次加息',
        market: 'macro',
      },
    ],
    [
      'Take-a-look-at explainer wrapper (EN)',
      {
        source: 'reuters',
        title: "Take a look at the ECB's third interest rate hike this year",
        market: 'macro',
      },
    ],
    [
      'Pundit commentary column attributed with em-dash (Kitco)',
      {
        source: 'google_news_macro',
        title: '美联储在加息的同一周“大幅放松”，通胀“如鱼得水”——Steve Hanke - Kitco',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositiveCentralBankItems)('blocks %s from critical/high push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to pass genuine G5 central bank policy decisions (Fed, ECB, BOE, PBOC)', () => {
    const genuineDecisions: Array<Partial<NewsItem>> = [
      { source: 'fed_official', title: '美联储宣布降息25个基点', market: 'macro' },
      { source: 'ft', title: '欧洲央行将利率上调四分之一个百分点至2.75%', market: 'macro' },
      { source: 'bloomberg', title: '英国央行宣布维持利率不变，令市场大吃一惊，英国国债下跌', market: 'macro' },
      { source: 'wallstreetcn', title: '中国央行宣布降准50个基点', market: 'macro' },
    ];

    for (const item of genuineDecisions) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe('central_bank');
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});
