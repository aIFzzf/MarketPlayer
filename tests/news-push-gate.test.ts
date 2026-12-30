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
    [
      'Negated non-corporate court ruling (未获批准)',
      {
        source: 'wallstreetcn',
        title: '法国极右翼总统候选人勒庞推动将腐败案裁决推迟至选举后的请求未获批准。',
        market: 'macro',
      },
    ],
    [
      'Negated delisting headline (不会退市)',
      {
        source: 'nikkei',
        title: '日本电产不会仅因缺乏廉洁审计而退市：东京证券交易所',
        market: 'macro',
      },
    ],
    [
      'Wishful ceasefire headline (希望停火)',
      {
        source: 'wallstreetcn',
        title: '马克龙：希望俄乌节日停火转化为持久休战',
        market: 'macro',
      },
    ],
    [
      'Personal finance Q&A advice column (MarketWatch)',
      {
        source: 'marketwatch',
        title: '“我压力很大”：我的妻子想买一套价值 45 万美元的房子，但我们有三个孩子，只有 8 万美元的现金。谁是对的？',
        market: 'us',
      },
    ],
    [
      'Analyst target cut and options implied move commentary (Chinese)',
      {
        source: 'seekingalpha',
        title: '美光科技的期权价格在财报发布后波动 6.8%；富国银行下调目标',
        market: 'us',
      },
    ],
    [
      'Analyst target raise and options implied move commentary (English)',
      {
        source: 'seekingalpha',
        title: 'Micron options pricing a 6.8% move after earnings; Wells Fargo lowers target',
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

describe('Daily Market Columns and Serialized Commentary Push Guard', () => {
  const originalTitle = 'FX Daily — Part 1: The BOJ Is Hiking, but the Yen Has Yet to Read the Memo - The Dark Side Of The Boom';
  const columns: Array<Partial<NewsItem>> = [
    {
      title: 'FX Daily — 第 1 部分：日本央行正在加息，但日元尚未阅读备忘录 - 繁荣的黑暗面',
      content: `原始标题: ${originalTitle}`,
      url: 'https://news.google.com/rss/articles/CBMi123',
    },
    {
      // Only the original headline retains the column markers.
      title: '日本央行正在加息，但日元尚未阅读备忘录',
      content: `原始标题: ${originalTitle}`,
    },
    { title: originalTitle },
    { title: 'FX Daily: Fed Rate Path Leaves Dollar Rangebound' },
    { title: 'Macro Daily — Part 2: ECB Rate Hike Risks in 2027' },
    { title: 'Macro Daily: ECB Rate Hike Risks in 2027' },
    { title: 'Rates Daily: Fed Rate Cut Ripples Through Bonds' },
    { title: 'Markets Daily — What the BOJ Rate Hike Means for Stocks' },
    { title: 'Bond Daily - ECB Rate Cut Reshapes Yield Curve' },
    { title: 'Crypto Daily: Bitcoin plunges 8% after Fed rate hike' },
    { title: 'The Yen Puzzle — Part 1: BOJ Rate Hike Fails to Lift the Yen' },
    { title: 'Part 2: ECB Rate Hike Risks in 2027' },
    { title: '宏观观察 — 第 1 部分：美联储加息周期的滞后效应' },
    { title: '系列评论（第2部分）：欧洲央行降息后的债券配置' },
  ];

  it.each(columns)('blocks commentary at all gates for "$title"', async column => {
    const item = makeNews({ source: 'google_news_macro', ...column });
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
    expect(isHighSignalNews(item).pass).toBe(false);
    expect(priorityNews(item).pass).toBe(false);
    await pushRawNewsToSubscribers(item);
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['Bank of Japan raises benchmark interest rate by 25 bps to 0.75%', 'central_bank'],
    ['日本央行宣布加息25个基点，将基准利率上调至0.75%', 'central_bank'],
    ['FOMC cuts interest rates by 25 bps to 4.25%-4.50%', 'central_bank'],
    ['Fed announces emergency daily repo operations', 'central_bank'],
    ['Fed cuts rates by 25 bps as part of emergency measures', 'central_bank'],
    ['FX daily trading volume surges as Fed cuts rates by 25 bps', 'central_bank'],
    ['FX daily-average turnover jumps as Fed cuts rates by 25 bps', 'central_bank'],
    ['US and China sign Phase 1 trade deal cutting tariffs by 15%', 'geopolitics_trade'],
    ['Bitcoin spot ETF sees $780 million single-day outflow', 'crypto_shock'],
  ])('keeps genuine catalysts eligible: %s', (title, coreEventCategory) => {
    const item = { source: 'google_news_macro', title };
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: true, coreEventCategory });
    expect(isHighSignalNews(item).pass).toBe(true);
    expect(priorityNews(item).pass).toBe(true);
  });

  it('does not flag a single-day ETF flow as commentary when the amount is missing', () => {
    const item = { source: 'google_news_macro', title: 'Bitcoin spot ETF sees  million single-day outflow' };
    expect(isHighSignalNews(item).pass).toBe(true);
    expect(scoreNewsImportance(item).rejectReason).toBe('no_core_catalyst');
  });
});

describe('Public opinion poll push guard', () => {
  it.each([
    {
      title: '民调：美国民众对军事打击古巴“极不欢迎”',
      content: 'CNN 援引一项民调报道，美国民众对军事打击古巴“极不欢迎”。',
    },
    { title: '民调：多数美国选民反对特朗普加征关税' },
    { title: '民调显示：超六成民众反对空袭与停火谈判破裂' },
    {
      title: '民调显示日本对韩国的正面看法首次超过负面看法',
      content: "Japan's positive views of South Korea top negative for 1st time: poll",
    },
    { title: 'Poll: Majority of Americans oppose new tariffs on imports' },
    { title: 'Americans largely disapprove of US airstrikes, CNN poll finds' },
    { title: "Japan's positive views of South Korea top negative for 1st time: poll" },
    { title: 'Public opinion poll shows voters worried about Fed rate hike' },
    { title: 'Opinion poll puts support for sanctions at 55%' },
    { title: 'Voters split over tariffs in Gallup poll' },
    { title: 'Most Americans oppose new sanctions in Reuters/Ipsos poll' },
    { title: 'Voters reject tariff increases in public poll' },
    { title: 'New poll shows voters oppose sanctions' },
    { title: 'New poll suggests voters favor a ceasefire' },
    { title: '[VIP·特朗普] POLL：Voters oppose tariffs as US launches airstrikes', source: 'vip_social' },
    { title: '多数选民反对加征关税', content: '原始标题: Voters oppose new tariffs, poll finds' },
  ])('rejects $title as poll noise before scoring catalysts', item => {
    const news = makeNews(item);
    expect(scoreNewsImportance(news)).toMatchObject({
      pushEligible: false,
      rejectReason: 'markets_pulse_or_poll',
    });
    expect(isHighSignalNews(news)).toMatchObject({ pass: false, reason: 'markets_pulse_or_poll' });
  });

  it.each([
    '美军对伊朗核设施发动空袭',
    'US launches airstrikes on military targets in Yemen',
    '特朗普宣布对进口商品加征25%关税',
    'Fed cuts interest rates by 25 bps',
    'Apollo Global Management acquires Rival Corp for $5B',
    '美国11月CPI同比上涨3.2%，预期3.0%',
    'US CPI rises 3.2% vs 3.0% in Reuters poll of economists',
    '美国公布居民调查结果，11月失业率降至4.1%',
  ])('keeps genuine catalyst eligible: %s', title => {
    const news = makeNews({ title });
    expect(scoreNewsImportance(news).pushEligible).toBe(true);
    expect(isHighSignalNews(news).pass).toBe(true);
  });
});

describe('Airstrike headlines and product launch filtering', () => {
  it('rejects the WSJ FlyDubai prosecution update despite the overlap in 航空袭击', () => {
    const scored = scoreNewsImportance({
      source: 'wsj',
      title: '阿联酋迪拜航空袭击事件副驾驶称制作视频赞扬基地组织',
      content: 'Prosecutors describe the airman as having claimed responsibility for the attack in footage filmed before the attempted hijack.\n\n原始标题: U.A.E. Says Co-Pilot in FlyDubai Attack Made Video Praising Al Qaeda',
      url: 'https://www.wsj.com/world/middle-east/u-a-e-says-co-pilot-in-flydubai-attack-made-video-praising-al-qaeda-9cab3df1',
    });
    expect(scored).toMatchObject({ pushEligible: false, rejectReason: 'no_core_catalyst' });
    expect(scored.coreEventCategory).not.toBe('geopolitics_trade');
  });

  it.each([
    '以色列对黎巴嫩发动空袭',
    '美军空袭伊朗军事设施',
    '空袭击中目标',
  ])('keeps a genuine airstrike eligible for push: %s', title => {
    expect(scoreNewsImportance({ source: 'wsj', title })).toMatchObject({
      pushEligible: true,
      coreEventCategory: 'geopolitics_trade',
    });
  });

  it('recognizes an airstrike when the original English headline is also present', () => {
    const news = makeNews({
      title: '美军对也门军事目标发动空袭',
      content: '原始标题: US launches airstrikes on military targets in Yemen',
    });
    expect(scoreNewsImportance(news)).toMatchObject({ pushEligible: true, coreEventCategory: 'geopolitics_trade' });
    expect(isHighSignalNews(news).pass).toBe(true);
  });

  it.each([
    { title: 'Company launches tariff tracker as US imposes new tariffs', source: 'reuters' },
    { title: 'US launches airstrikes on military targets in Yemen', source: 'prnewswire' },
  ])('still applies product and PR wire checks to $title', item => {
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: 'soft_pr' });
    expect(isHighSignalNews(item)).toMatchObject({ pass: false, reason: 'soft_pr' });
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
    [
      'US Pending Home Sales macro release (not corporate earnings)',
      {
        source: 'bloomberg',
        title: '由于高利率，美国待售房屋销售量跌至历史新低',
        content: '原始标题: US Pending Home Sales Fall to Fresh Record Low on High Rates',
        market: 'macro',
      },
      'macro_data',
    ],
    [
      'China/US Pending Home Sales Index YoY release',
      {
        source: 'wallstreetcn',
        title: '美国11月成屋签约销售指数同比 -16.4%，预期 -16.3%，前值 -17.1%。',
        market: 'macro',
      },
      'macro_data',
    ],
    [
      'Semiconductor index >=5% surge with bare Chinese verb',
      {
        source: 'wallstreetcn',
        title: '标普500指数涨超2%，道指涨超1%，纳指涨2.8%，纳斯达克100指数涨2.8%，半导体指数涨5.7%。',
        market: 'us',
      },
      'corporate_catalyst',
    ],
    [
      'Senate Banking Committee subpoena on Nvidia',
      {
        source: 'wallstreetcn',
        title: '美国参议院银行委员会将传唤英伟达总法律顾问及董事会成员',
        market: 'us',
        symbols: ['NVDA'],
      },
      'corporate_catalyst',
    ],
    [
      'Micron $25B NY CapEx commitment',
      {
        source: 'wsj',
        title: 'Micron to Invest $25B in Advanced Packing Site in New York',
        market: 'us',
      },
      'corporate_catalyst',
    ],
    [
      'ExxonMobil $14.5B investment in PNG',
      {
        source: 'wallstreetcn',
        title: '埃克森美孚向巴布亚新几内亚投资145亿美元，该国瞄准亚洲能源市场',
        market: 'macro',
      },
      'corporate_catalyst',
    ],
    [
      'Allstate $5B share buyback authorization',
      {
        source: 'seekingalpha',
        title: 'Allstate 董事会授权 5B 美元回购股票',
        market: 'us',
      },
      'corporate_catalyst',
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

describe('CSRC filing announcements in the A-share push gate', () => {
  it.each([
    ['eastmoney', '松炀资源：控股股东、实际控制人王壮鹏因涉嫌操纵证券市场被证监会立案'],
    ['wallstreetcn', '松炀资源：控股股东、实际控制人王壮鹏于2026年12月29日收到中国证监会《立案告知书》，因涉嫌操纵证券市场，中国证监会决定对其立案。王壮鹏未在公司担任任何职务，公司生产经营一切正常，上述事项不会对公司正常生产经营产生重大影响。'],
    ['eastmoney', '某某股份：因涉嫌信息披露违法违规被中国证监会立案'],
    ['wallstreetcn', '某某科技：公司及董事长收到中国证监会立案告知书'],
    ['eastmoney', '某某集团：中国证监会决定对公司立案'],
    ['wallstreetcn', '某某股份：收到证监局立案告知书，因涉嫌内幕交易被立案'],
    ['eastmoney', '某某股份：广东证监局决定对董事长张某立案，公司上半年净利润同比下降12%'],
    ['wallstreetcn', '某某股份：收到上海证监局出具的《立案告知书》，不会对公司正常生产经营产生重大影响'],
    ['eastmoney', '某某集团：实控人被证监局立案，公司持有两家上市公司的股份'],
  ])('pushes a confirmed filing from %s: %s', async (source, title) => {
    const item = makeNews({ source, title, market: 'a' });
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(priorityNews(item)).toMatchObject({ pass: true, category: 'catalyst' });

    await pushRawNewsToSubscribers(item);
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['某某股份', 78],
    ['宁德时代', 84],
  ] as const)('uses the hard-event base score for %s despite earnings figures', (company, baseScore) => {
    const scored = scoreNewsImportance({
      source: 'eastmoney', market: 'a', title: `${company}：被中国证监会立案，上半年营收为10亿元`,
    });
    expect(scored.score - scored.authorityBonus).toBe(baseScore);
  });

  it.each([
    '某某股份：公司及实控人未收到中国证监会立案告知书',
    '某某股份：目前不存在被证监会立案的情形',
    '某某股份：尚未收到证监会立案最终结论',
    '某某股份：证监会决定不予立案',
    '某某股份：证监会已撤销对实控人的立案',
    '网传某某股份因涉嫌信披违规被证监会立案',
    '某某股份回应疑似被证监会立案传闻：不属实',
    '某某股份：或将被证监会立案',
    '今年以来已有35家A股上市公司被证监会立案',
    '证监会通报：2026年全年共对60家上市公司立案',
    '某某股份：公司未被证监会立案调查',
    '某某股份：证监局决定对公司不予立案',
    '某某股份：此前被证监会立案，现已撤案',
    '市场猜测某某股份被证监会立案',
    '某某股份被证监会立案的消息未经证实',
    '某某股份被证监会立案的消息尚未得到证实',
    '今年以来被证监会立案的A股上市公司已达35家',
    '某某股份：证监会决定对公司出具警示函，公安机关对另案立案',
    '某某股份：收到公安机关《立案告知书》',
  ])('does not push a denied, speculative, aggregate or unrelated filing: %s', async title => {
    const item = makeNews({ source: 'wallstreetcn', title, market: 'a' });
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(item);
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });
});

describe('Intraday G4 sovereign yield shocks', () => {
  it.each([
    '美国国债价格延续跌势，10年期美债收益率上升6个基点至5.08%。',
    '日本20年期国债收益率上行6.5个基点至3.725%。',
    '日本10年期国债收益率上升5个基点至2.770%。',
    '美国两年期国债收益率下跌10个基点至4.20%。',
    '10-year Treasury yield jumps 8 bps to 4.25%',
    'US 2-year Treasury yield falls 10 basis points',
    'German 10-year Bund yield climbs 6 bps to 2.55%',
    'UK 10-year gilt yield drops 7 bps to 4.12%',
    'U.S. Treasury yields surge by 8 bps',
    '5-year Treasury yield spikes 5.1 bps',
    '30-year Treasury yield plunges 10 basis points',
    '20-year JGB yield rises 6.5 bps',
    'Japan’s 10-year government bond yield jumps 5 bps',
    'German 10-year bond yield slides 6 bps',
    'UK government bond yields tumble 7 bps',
    '日债收益率盘中飙升逾6个基点',
    '德国10年期国债收益率下行5个基点',
    '德债收益率涨超5个基点，法债收益率涨2个基点',
    '英国30年期国债收益率跌7个基点',
    '英债收益率大跌7个基点',
    '10年期美债收益率日内上行6个基点，本周累计上行9个基点',
    'US Treasury yield jumps 8 bps to highest since May',
    'US Treasury yield climbs 6 bps as jobs data beats forecasts',
    '本周二，日本10年期国债收益率上升5个基点至年内新高',
    '10-year Treasury yield rises 5 bps after Fed remarks',
  ])('promotes a benchmark move of at least 5 bps: %s', title => {
    const item = { source: 'wallstreetcn', title };
    const scored = scoreNewsImportance(item);
    expect(scored).toMatchObject({ pushEligible: true, coreEventCategory: 'macro_data' });
    expect(scored.score).toBeGreaterThanOrEqual(76 + scored.authorityBonus + 4); // numeric clarity bonus
    expect(priorityNews(item)).toEqual({ pass: true, category: 'macro' });
  });

  it.each([
    '周二（12月22日）纽约尾盘，美国10年期国债收益率跌0.20个基点，报5.0115%。',
    '周三（8月6日）欧市尾盘，英国10年期国债收益率涨0.7个基点，报5.034%。',
    '美国两年期国债收益率涨幅重新扩大至1.1个基点，10年期美债收益率涨超1个基点，重返5.025%上方',
    '10-year Treasury yield edges up 2 bps to 4.15%',
    'U.S. Treasury yield jumps 4.99 bps to 5.08%',
    '10-year Treasury yield rises 2 bps ahead of Fed meeting',
    '日本10年期国债收益率上行0.65个基点至2.770%',
    '10-year Treasury yield rises to 5.08%',
    '10年期美债收益率报5.08%，较高点相差6个基点',
    '中长期美债收益率本周涨超5个基点',
    '10-year Treasury yield rises 6 bps this week',
    'US Treasury yields climb 9 basis points over a week',
    '本月，10年期美债收益率上涨12个基点',
    '日本10年期国债收益率近三个交易日上升7个基点',
    '今年以来，德债收益率涨20个基点',
    'Bund yield climbs 8 bps over the past two days',
    '10-year Treasury yield jumps 8 bps over the past seven sessions',
    '年初以来，10年期美债收益率上行30个基点',
    'Gilt yields jump 12 bps this month',
    'JGB yield rises 20 basis points YTD',
    '法德10年期国债收益率利差扩大5个基点，至142个基点。',
    '2/10-year Treasury yield spread widens 6 bps',
    'Spread to the 10-year Treasury yield jumps 8 bps',
    '德债收益率普遍涨超2个基点，10年期法债收益率涨约5个基点',
    '10年期的债收益率涨超3个基点，法债、意债、希债收益率至多涨超9个基点',
    '10年期美债收益率涨2个基点而法债收益率涨8个基点',
    '10-year Treasury yield rises 2 bps, Italian bond yield jumps 8 bps',
    '法国10年期国债收益率上升8个基点',
    'German corporate bond yield rises 8 bps',
    'Italian 10-year Treasury yield jumps 8 bps',
    '如果10年期美国国债收益率跌破4%，贸易目标将达到7亿美元',
    '三菱日联金融集团预计，由于美联储降息，2027 年美国两年期国债收益率将为 3.75%',
    'Yardeni：美联储预计1月后停止加息，5%美债收益率是常态',
    '机构预计，10年期美债收益率上行8个基点',
    'If the 10-year Treasury yield rises 6 bps, stocks may fall',
    '国债期货收盘，30年期主力合约涨0.13%，10年期主力合约涨0.06%。',
  ])('rejects small, unrelated, cumulative or speculative moves: %s', title => {
    const item = { source: 'wallstreetcn', title };
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
    expect(priorityNews(item).pass).toBe(false);
  });

  it.each(['，', '、', ',', '。', '；', ';', '!', '\n', '|'])('does not join a yield and a move across %j', separator => {
    const title = `10年期美债收益率${separator}上升6个基点`;
    expect(scoreNewsImportance({ source: 'wallstreetcn', title }).pushEligible).toBe(false);
  });
});

describe('GDP releases and sovereign fiscal ratios', () => {
  it.each([
    ['wallstreetcn', '巴西财政部预计，2026年中央政府基本赤字将占GDP的0.6%，到2036年将转为占GDP 1.5%的盈余。 2026年公共债务总额将占国内生产总值的83.8%。'],
    ['reuters', 'Brazil Finance Ministry projects 2026 primary deficit at 0.6% of GDP, swinging to 1.5% surplus by 2036'],
    ['reuters', 'CBO projects US federal budget deficit at 6.2% of GDP in 2026'],
    ['nikkei', '日本政府预计2026财年债务将占GDP的240%'],
  ])('blocks fiscal projections from %s: %s', async (source, title) => {
    const item = makeNews({ source, title, market: 'macro' });
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: 'speculation' });
    expect(priorityNews(item).pass).toBe(false);
    await pushRawNewsToSubscribers(item);
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    '基本赤字占GDP的0.6%，盈余占GDP 1.5%，公共债务占国内生产总值的83.8%',
    'US budget deficit narrowed to 6.2% of GDP',
    'Brazil debt-to-GDP ratio rises to 83.8%',
    'US deficit-to-GDP ratio falls to 4.5%',
    'Government spending as a share of GDP rises to 38%',
  ])('ignores GDP used only as a denominator: %s', title => {
    const scored = scoreNewsImportance({ source: 'reuters', title, market: 'macro' });
    expect(scored.pushEligible).toBe(false);
    expect(scored.coreEventCategory).toBeUndefined();
  });

  it('does not promote a minor-economy release to top tier because it mentions a GDP ratio', () => {
    const scored = scoreNewsImportance({
      source: 'reuters', market: 'macro', title: 'Brazil retail sales rise 1.2%, debt stands at 83.8% of GDP',
    });
    expect(scored).toMatchObject({ pushEligible: false, coreEventCategory: 'macro_data' });
  });

  it.each([
    ['wallstreetcn', '美国三季度实际GDP年化季环比初值增长2.8%，高于预期2.6%'],
    ['reuters', 'US Q3 GDP grows 2.8% annualized, beating 2.6% estimate'],
    ['wallstreetcn', '中国2026年GDP同比增长5.0%，高于市场预期'],
    ['bloomberg', 'Eurozone Q4 GDP unexpectedly contracts 0.2% QoQ'],
    ['reuters', 'US Q3 GDP grows 2.8%, budget deficit at 6.2% of GDP'],
  ])('keeps GDP releases from %s: %s', (source, title) => {
    const scored = scoreNewsImportance({ source, title, market: 'macro' });
    expect(scored).toMatchObject({ pushEligible: true, coreEventCategory: 'macro_data', tier: 'critical' });
  });
});

describe('Major investments distinguish committed amounts from target valuations', () => {
  it('blocks the SCMP story about Zheng Qinwen investing in a billion-dollar startup', () => {
    const scored = scoreNewsImportance({
      source: 'scmp',
      market: 'hk',
      title: '中国网球明星郑勤文投资 10 亿美元人工智能初创公司，斩获王牌',
      content: 'A venture capital platform linked to the family of tennis ace Zheng Qinwen has invested in a high-flying AI start-up',
      url: 'https://www.scmp.com/business/china-business/article/3379641/chinese-tennis-star-zheng-qinwen-hits-ace-investment-us1b-ai-start',
    });
    expect(scored.pushEligible).toBe(false);
  });

  it.each([
    'Chinese tennis star Zheng Qinwen hits ace with investment in US$1B AI start-up',
    'Venture fund invests in $1 billion AI startup',
    'Family office invests in a $2B unicorn',
    'Fund announces investment in a US$1B software company',
    '某家族办公室投资10亿美元估值AI初创公司',
    '某机构投资20亿美元独角兽企业',
    '某基金投资15亿美元半导体初创公司',
    'Fund invests $5 million in a $2 billion AI startup',
  ])('blocks target valuations in "%s"', title => {
    expect(scoreNewsImportance({ source: 'scmp', market: 'hk', title }).pushEligible).toBe(false);
  });

  it.each([
    '台积电投资100亿美元在美国建厂',
    '微软宣布向AI数据中心投资100亿美元',
    'Amazon to invest $10 billion in AI data centers',
    'Nvidia invests $2 billion in AI startup CoreWeave',
    '某财团宣布投资15亿美元建设半导体工厂',
    '英伟达投资20亿美元入股人工智能初创公司',
    'Fund invests $2 billion in a $10 billion AI startup',
  ])('promotes the disclosed commitment in "%s"', title => {
    const scored = scoreNewsImportance({ source: 'reuters', market: 'us', title });
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
  });
});

describe('Industrial accidents with material losses or production shutdowns', () => {
  it.each([
    ['wallstreetcn', '京东方A：墨西哥二期整机工厂发生火灾，初步评估直接财产损失不超过6500万美元'],
    ['wallstreetcn', '某公司：晶圆厂起火，直接经济损失约1000万美元，未导致停产'],
    ['wallstreetcn', '某公司：厂区发生爆炸，初步估计财产损失0.1亿美元'],
    ['cls', '某公司：化工厂发生燃爆事故，直接经济损失达5000万元'],
    ['cls', '某公司：矿井发生重大安全事故，预计造成0.5亿元直接经济损失'],
    ['cls', '某公司：矿山发生重大生产安全事故，直接经济损失初步估计为人民币5,000万元'],
    ['reuters', 'Company X reports $10M in property damage after refinery blast'],
    ['reuters', 'Fire at semiconductor fab causes estimated losses of $12 million'],
    ['wallstreetcn', '某公司：车间失火，损失约200万元，部分产线临时停产'],
    ['cls', '某公司：生产基地发生火灾，已暂停生产'],
    ['cls', '某公司：车间发生爆炸，紧急关闭生产线'],
    ['reuters', 'Company X halts production after fire at its Mexico factory'],
    ['reuters', 'Company X suspends operations after explosion at manufacturing facility'],
    ['reuters', 'Fire shuts down plant in Mexico'],
    ['reuters', 'Company X shuts down its Mexico factory after fire'],
    ['reuters', 'Factory fire causes no injuries but halts production'],
  ])('allows %s to push %s', async (source, title) => {
    const item = makeNews({ source, title });
    const scored = scoreNewsImportance(item);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(scored.score - scored.authorityBonus).toBeGreaterThanOrEqual(78);
    expect(scored.pushEligible).toBe(true);
    expect(priorityNews(item)).toEqual({ pass: true, category: 'catalyst' });

    await pushRawNewsToSubscribers(item);
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
  });

  it.each([
    '美国另一场风暴逼近，东北风暴导致 65 万人断电',
    '加州山火烧毁数百栋房屋，初步估计损失超1亿美元',
    '某市居民楼发生火灾，无人员伤亡',
    '某市居民楼发生火灾，直接财产损失1亿元',
    'Fire at assisted living facility causes $15M in damage',
    '某地森林火灾逼近工厂，当地经济损失超1亿元',
    '某公司：仓库发生轻微火情已扑灭，未造成重大财产损失，未影响正常生产',
    '某公司：车间起火预计直接损失约200万元，对经营无重大影响',
    'Company X says minor warehouse fire had no material impact on operations',
    '某公司：工厂火灾造成经济损失999万美元，生产线未停产',
    '某公司：仓库失火，直接财产损失0.4999亿元，未导致停产',
    '某公司：厂区爆炸，损失约4999万元，无需暂停生产',
    '某公司：工厂起火，未造成生产线停产',
    '某公司：工厂起火，未造成5000万元直接经济损失',
    '某公司：工厂火灾造成直接损失0.099亿美元',
    '某公司：工厂火灾损失约200万元，保险金额1亿元',
    'Company X reports $9.99M in losses after factory fire',
    'Company X says fire at plant did not halt production',
    'Company X says factory fire hasn’t halted production',
    'Company X halts production for a factory fire drill',
    'Company X factory shuts down for scheduled maintenance',
    '某公司：工厂未发生爆炸，因例行检修停产',
  ])('blocks %s', async title => {
    const item = makeNews({ source: 'wallstreetcn', title });
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(item);
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('does not combine accident and loss evidence from different headlines', () => {
    const item = makeNews({ title: '某公司：仓库起火已扑灭', content: '原始标题: Company X reports $50M in losses' });
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
  });
});

describe('Government entity, military and sanctions list changes', () => {
  it.each([
    ['wallstreetcn', '美国国防部将长鑫存储移出“中国军事企业”名单'],
    ['eastmoney', '美国将长鑫存储从涉军企业名单移除'],
    ['reuters', 'Pentagon removes CXMT from Chinese Military Companies list'],
    ['bloomberg', 'US adds Chinese chipmaker to Commerce Entity List'],
    ['reuters', 'China places US defense firms on Unreliable Entity List'],
    ['wallstreetcn', '商务部将两家美国军工企业列入不可靠实体清单'],
    ['eastmoney', '美国财政部将多家企业纳入制裁黑名单'],
    ['wallstreetcn', '美国商务部将三家中国企业从实体清单中剔除'],
    ['reuters', 'Pentagon delists CXMT from Section 1260H list'],
    ['bloomberg', 'US Treasury designates two firms on sanctions blacklist'],
    ['reuters', 'US adds Chinese chipmakers to Pentagon blacklist'],
    ['reuters', 'Chinese chipmaker added to US trade blacklist'],
    ['reuters', 'Chipmaker removed from U.S. Entity List'],
    ['bloomberg', 'Pentagon adds Chinese firms to U.S. military blacklist'],
  ])('prioritizes %s headline "%s"', (source, title) => {
    const item = { source, title };
    const scored = scoreNewsImportance(item);
    expect(scored.coreEventCategory).toBe('geopolitics_trade');
    expect(scored.pushEligible).toBe(true);
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(priorityNews(item).pass).toBe(true);
  });

  it.each([
    ['reuters', 'US weighs adding Chinese chipmakers to Pentagon blacklist'],
    ['wallstreetcn', '传美国考虑将某半导体公司列入实体清单'],
    ['eastmoney', '分析：实体清单对国产半导体产业链的长期影响'],
    ['eastmoney', '消费者协会公布旅游行业黑名单'],
    ['wallstreetcn', '工信部公布首批绿色工厂名单'],
    ['reuters', 'US considers removing chipmaker from sanctions list'],
    ['wallstreetcn', '美国商务部尚未将该公司移出实体清单'],
    ['wallstreetcn', '分析：被列入实体清单对芯片企业意味着什么'],
    ['eastmoney', '消费者协会将两家旅行社列入旅游行业黑名单'],
    ['reuters', 'Travel association adds two agencies to its blacklist'],
    ['reuters', 'US announces review of Commerce Entity List'],
    ['reuters', 'Commerce Entity List adds to pressure on chipmakers'],
    ['reuters', 'Commerce Entity List unchanged. Nasdaq adds two firms to index'],
  ])('blocks %s headline "%s"', (source, title) => {
    const item = { source, title };
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
    expect(priorityNews(item).pass).toBe(false);
  });
});

describe('Strait of Hormuz maritime incidents', () => {
  it.each([
    ['wallstreetcn', '伊朗称三艘油轮在霍尔木兹海峡附近触雷。'],
    ['reuters', '伊朗革命卫队在霍尔木兹海峡扣押一艘油轮'],
    ['bloomberg', '伊朗宣布封锁霍尔木兹海峡'],
    ['reuters', 'Three oil tankers hit sea mines near Strait of Hormuz, Iran says'],
    ['bloomberg', 'Iran seizes oil tanker in Strait of Hormuz'],
    ['wsj', 'Iran blockades Strait of Hormuz amid regional escalation'],
    ['wallstreetcn', '伊朗在霍尔木兹海峡布设水雷'],
    ['reuters', 'Iran lays naval mines in the Strait of Hormuz'],
    ['reuters', 'Tanker struck by a mine near the Strait of Hormuz, no injuries reported'],
    ['bloomberg', '一艘商船在霍尔木兹海峡遭劫持'],
    ['reuters', 'Oil tanker hijacked near the Strait of Hormuz'],
    ['wallstreetcn', '霍尔木兹海峡附近一艘油轮遭袭击'],
    ['reuters', 'Iran restricts shipping through the Strait of Hormuz'],
  ])('treats %s report as critical: %s', (source, title) => {
    const scored = scoreNewsImportance({ source, title, market: 'macro' });
    expect(scored.sourceTier).toBe('tier1');
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('geopolitics_trade');
    expect(scored.score - scored.authorityBonus).toBe(84);
    expect(scored.tier).toBe('critical');
  });

  it.each([
    ['bloomberg', '分析：霍尔木兹海峡局势紧张可能推高原油风险溢价'],
    ['wallstreetcn', '市场担忧伊朗或将封锁霍尔木兹海峡'],
    ['reuters', 'Analysts warn Iran could blockade Strait of Hormuz'],
    ['wallstreetcn', '霍尔木兹海峡油轮通行量保持平稳'],
    ['wallstreetcn', '分析：伊朗封锁霍尔木兹海峡的可能性有多大'],
    ['reuters', 'Iran may seize oil tankers in the Strait of Hormuz'],
    ['bloomberg', 'Oil tankers transit Strait of Hormuz despite fears of sea mines'],
    ['reuters', 'Iran denies laying mines in the Strait of Hormuz'],
    ['reuters', 'Shipping firms seize opportunity to expand routes through Strait of Hormuz'],
    ['wallstreetcn', '航运公司宣布霍尔木兹海峡油轮通行量保持平稳'],
    ['wallstreetcn', '海关扣押涉嫌违反制裁规定的货船'],
  ])('blocks speculation, commentary and routine traffic from %s: %s', (source, title) => {
    expect(scoreNewsImportance({ source, title, market: 'macro' }).pushEligible).toBe(false);
  });
});

describe('Sovereign tariff cuts and tariff schedule adjustments', () => {
  it.each([
    '中国将于2027年1月1日起降低936项商品进口关税',
    'China to cut import tariffs on 936 goods starting Jan. 1, 2027',
    '中国下调部分商品进口关税',
    '中国调降汽车进口关税',
    '欧盟削减部分商品关税',
    '中国减免部分设备进口关税',
    '美国豁免部分商品进口关税',
    '中国调整进口关税税目',
    '中国部分商品进口关税下调',
    '中国部分商品进口关税将自明年1月1日起降低',
    'China reduces import tariffs on cars',
    'US eases tariffs on steel',
    'China adjusts import tariffs on machinery starting May 1',
  ])('gives tariff policy full weight without a source bonus: %s', title => {
    const scored = scoreNewsImportance({ source: 'seekingalpha', title });
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('geopolitics_trade');
    expect(scored.score).toBeGreaterThanOrEqual(84);
  });

  it('treats the official tariff rate and schedule adjustment as critical', () => {
    const scored = scoreNewsImportance({
      source: 'wallstreetcn',
      title: '国务院关税税则委员会：自2027年1月1日起，对部分商品的进口关税税率和税目进行调整。',
    });
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('geopolitics_trade');
    expect(scored.score).toBeGreaterThanOrEqual(90);
    expect(scored.tier).toBe('critical');
  });

  it('recognizes a US import tariff reduction', () => {
    const scored = scoreNewsImportance({
      source: 'reuters',
      title: 'US lowers import tariffs on semiconductor equipment',
    });
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('geopolitics_trade');
  });

  it.each([
    '市场预计中国或将下调部分进口关税',
    'Analysts say China could cut import tariffs next year',
    '市场预计中国将下调部分进口关税',
    '中国可能降低进口关税',
    'China may cut import tariffs next year',
  ])('rejects tariff speculation: %s', title => {
    const scored = scoreNewsImportance({ source: 'reuters', title });
    expect(scored.pushEligible).toBe(false);
    expect(scored.rejectReason).toBe('speculation');
  });

  it.each([
    "Why tariff cuts won't save exporters",
    '解读：进口关税调整背后的逻辑',
  ])('rejects tariff commentary: %s', title => {
    expect(scoreNewsImportance({ source: 'reuters', title }).pushEligible).toBe(false);
  });

  it.each([
    '韩国拟调整个税最低两个税率档次的应税收入门槛',
    '美国调整对俄制裁名单',
    '中东空袭风险降低',
    'US eases sanctions on oil producers',
    '美国调整对俄制裁名单，进口关税维持不变',
    '进口关税维持不变，企业下调商品价格',
  ])('does not treat unrelated changes as tariff actions: %s', title => {
    const scored = scoreNewsImportance({ source: 'wallstreetcn', title });
    expect(scored.pushEligible).toBe(false);
    expect(scored.rejectReason).toBe('no_core_catalyst');
  });
});

describe('Exchange delisting decisions and removal dates', () => {
  it.each([
    '镇洋发展：上交所决定终止公司A股股票上市，1月6日摘牌',
    '某某股份：深交所决定终止公司股票上市，公司股票将于1月8日摘牌',
    '某某科技：北交所决定终止公司股票上市',
    '某某股份：收到上交所关于终止公司股票上市的决定',
    '某某股份：公司股票将于1月10日终止上市暨摘牌',
    '某某股份：上交所决定终止公司B股股票上市',
    '某某股份：收到上海证券交易所《关于终止某某股份有限公司股票上市的决定》',
    '某某股份：公司股票将于1月8日摘牌',
    '某某股份：公司股票已正式退市',
  ])('passes a confirmed delisting: %s', title => {
    const item: Partial<NewsItem> = { source: 'wallstreetcn', market: 'a', title };
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(priorityNews(item).pass).toBe(true);
  });

  it.each([
    '深交所决定终止鸿星科技创业板发行上市审核',
    '三达膜：终止筹划H股上市',
    '泽璟制药：终止发行H股股票并在香港联交所上市',
    '某某科技：撤回科创板首次公开发行股票并在科创板上市申请',
    '某某股份：公司可转债将于1月10日终止上市暨摘牌',

    'ST华谊：股票收盘价0.97元/股，首次低于1元，存在被终止上市风险',
    '中公教育：股票收盘价首次低于1元 存在被终止上市风险',
    '*ST赛为：股票可能因股价低于面值及市值低于3亿元被终止上市',
    '重庆钢铁：A股收盘价0.97元/股低于1元，存在因股价低于1元被终止上市风险',
    '*ST启环：收到深交所终止上市事先告知书',
    '*ST启环：收到终止上市事先告知书，深交所拟决定终止公司股票上市交易',
    '某某股份：公司股票存在退市风险',
    '某某股份：公司股票拟于1月10日终止上市暨摘牌',
    '某某股份：尚未收到上交所关于终止公司股票上市的决定',

    '镇洋发展：提出主动终止上市申请',
    '镇洋发展：上交所受理公司股票主动终止上市申请',
    '某某股份：向上交所申请主动退市',

    '年内29股退市！财务退占比近半 另有8股等待摘牌',
    '12月24日投资避雷针：科创板“遥感卫星第一股”面临终止上市风险',
    '12月23日投资避雷针：连续20个交易日收盘价低于1元 这只股票被终止上市',
    '12月23日投资避雷针：北交所决定终止公司股票上市',

    '某某股份：上交所决定不终止公司股票上市',
    '某某股份：公司股票不会被终止上市',
    '某某股份：免于终止上市',
  ])('blocks a non-decision or roundup: %s', title => {
    const item: Partial<NewsItem> = { source: 'wallstreetcn', market: 'a', title };
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);
  });
});

describe('Franchisee and corporate bankruptcy push gate', () => {
  it.each([
    {
      source: 'bloomberg',
      title: 'Subway、Wendy’s 和 Outback Steakhouse 特许经营商将于 2026 年申请破产',
      content: '原始标题: Subway, Wendy’s, Outback Steakhouse Franchisees File for Bankruptcy in 2026',
    },
    { source: 'reuters', title: "Wendy's and Subway Franchisee Files for Bankruptcy" },
    { source: 'bloomberg', title: 'Major Burger King Franchise Operator Files for Bankruptcy' },
    { source: 'reuters', title: 'Restaurant Franchise Owners File for Bankruptcy' },
    { source: 'wallstreetcn', title: '某连锁快餐品牌加盟商申请破产保护' },
  ])('blocks a franchisee filing: $title', async item => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.coreEventCategory).not.toBe('corporate_catalyst');
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    { source: 'reuters', title: 'Spirit Airlines Files for Bankruptcy Protection' },
    { source: 'wallstreetcn', title: '某上市公司正式向法院申请破产重整' },
    { source: 'reuters', title: 'Franchisees Close Stores, Parent Company Files for Bankruptcy' },
    { source: 'wallstreetcn', title: '某品牌加盟商申请破产，上市公司股票停牌' },
  ])('preserves an independent corporate catalyst: $title', item => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
  });
});

describe('Chinese executive departures in the news push gate', () => {
  it.each([
    '齐鲁银行：董事长郑祖刚因工作调整辞去董事长、执行董事、董事会战略委员会主任及委员职务，离任时间为2026年12月28日，辞任不会导致董事会成员低于法定人数。',
    '某科技公司：首席执行官因个人原因辞任',
    '某上市公司：财务总监因工作变动辞去财务总监职务',
    '某公司：CFO因个人原因离职',
    '某公司：首席财务官辞职不会影响公司经营',
    '某公司：董事长并未辞职，CEO已卸任',
  ])('promotes a confirmed departure as a corporate catalyst: %s', title => {
    const scored = scoreNewsImportance({ source: 'wallstreetcn', title });
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
  });

  it.each([
    '某公司：副董事长李明因工作调整辞去副董事长职务',
    '某公司：独立董事王五辞去独立董事职务',
    '某公司：副总经理张某因个人原因辞去副总经理职务',
    '某公司回应传闻：董事长并未辞职，目前正常履职',
    '某公司：董事长出席行业论坛，公司某子公司财务经理辞去职务',
    '某公司：董事长并未辞职',
    '某公司：CEO不会辞职',
    '某公司：财务总监否认辞任',
    '某公司否认董事长辞任',
    '某公司：董事长辞职消息不实',
  ])('rejects unrelated or denied departures: %s', title => {
    expect(scoreNewsImportance({ source: 'wallstreetcn', title }).pushEligible).toBe(false);
  });

  it.each(['，', '。', '；', ';', '\n'])('keeps the role and verb in one clause across %j', separator => {
    const title = `某公司：董事长参会${separator}财务经理辞职`;
    expect(scoreNewsImportance({ source: 'wallstreetcn', title }).pushEligible).toBe(false);
  });
});

describe('RMB corporate investment and deal size', () => {
  it.each([
    ['wallstreetcn', 'TCL中环：控股子公司拟投资约82亿元建设集成电路用半导体大硅片及其配套合肥项目'],
    ['eastmoney', 'TCL中环：子公司拟82亿元投建合肥集成电路用半导体大硅片项目'],
    ['wallstreetcn', 'TCL中环：子公司拟82亿元投建合肥大硅片项目并设31亿元合资公司'],
    ['wallstreetcn', '东威科技：签订设备采购合同，金额72亿元'],
  ])('promotes [%s] %s as a corporate catalyst', (source, title) => {
    const item = { source, title };
    expect(scoreNewsImportance(item)).toMatchObject({
      pushEligible: true,
      coreEventCategory: 'corporate_catalyst',
    });
    expect(priorityNews(item).pass).toBe(true);
  });

  it.each(['72亿元', '约 72.5 亿元', '不超过82亿元', '不超82亿元', '超82亿元', '逾82亿元', '近82亿元', '10亿美元'])(
    'recognizes 投资%s at or above the $1B threshold', amount => {
      const title = `某公司：拟投资${amount}建设新工厂`;
      expect(scoreNewsImportance({ source: 'wallstreetcn', title })).toMatchObject({
        pushEligible: true,
        coreEventCategory: 'corporate_catalyst',
      });
    },
  );

  it.each([
    ['wallstreetcn', '生益科技：全资子公司拟投资约68.8亿元建设苏州生益第二工厂项目'],
    ['wallstreetcn', '粤电力A：拟定增募资不超过50亿元，用于汕尾电厂二期扩建工程及补充流动资金'],
    ['eastmoney', '欧派家居：2027年拟使用不超过160亿元闲置自有资金进行现金管理'],
    ['wallstreetcn', '北京今年涉宅用地出让收官：全年土地出让金1095.5亿元'],
    ['wallstreetcn', '某公司：拟投资71.99亿元建设新工厂'],
    ['eastmoney', '某公司：拟50亿元投建新工厂并设31亿元合资公司'],
  ])('keeps small or non-catalyst announcements out of pushes: [%s] %s', (source, title) => {
    const item = { source, title };
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
    expect(priorityNews(item).pass).toBe(false);
  });

  it.each(['9.99亿美元', '70亿港元', '9亿欧元', '82亿日元'])('does not count %s as a qualifying amount', amount => {
    const title = `某公司：拟投资${amount}建设新工厂`;
    expect(scoreNewsImportance({ source: 'wallstreetcn', title }).pushEligible).toBe(false);
  });
});

describe('Acquisition materiality in the news push gate', () => {
  it.each([
    { source: 'seekingalpha', title: 'BOS intends to acquire Dangot Computers for ~$3M' },
    { source: 'reuters', title: 'SmallCo acquires LocalTech for $25 million' },
    { source: 'reuters', title: 'RegionalCorp agrees to acquire Widget Inc.' },
    { source: 'reuters', title: 'SmallCo acquires LocalTech for $999 million' },
  ])('blocks $title', ({ source, title }) => {
    const item = makeNews({ source, title, market: 'us' });
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
    expect(priorityNews(item).pass).toBe(false);
  });

  it.each([
    { source: 'reuters', title: 'SmallCo acquires LocalTech for $1B', score: 94 },
    { source: 'reuters', title: 'Synopsys to acquire Ansys for $35B', score: 94 },
    { source: 'bloomberg', title: 'BiotechCorp acquires PeerCo for $1.2 billion', score: 94 },
    { source: 'bloomberg', title: 'Apple acquires AI startup DarwinAI', score: 96 },
    { source: 'reuters', title: 'Google to acquire Wiz for $32B', score: 100 },
  ])('promotes $title', ({ source, title, score }) => {
    expect(scoreNewsImportance({ source, title, market: 'us' })).toMatchObject({
      pushEligible: true,
      coreEventCategory: 'corporate_catalyst',
      score,
    });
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

  it('preserves standard slots when critical items arrive first and does not burn quota on failed deliveries', async () => {
    // 2 critical items arrive first in the hour
    await pushRawNewsToSubscribers(makeNews({
      source: 'reuters',
      title: 'FOMC cuts interest rates by 50 bps in emergency decision',
      market: 'macro',
    }));
    await pushRawNewsToSubscribers(makeNews({
      source: 'bloomberg',
      title: 'OPEC+ announces 2 million barrel oil output cut',
      market: 'macro',
    }));

    // Next delivery fails on all channels -> must NOT consume standard quota
    jest.mocked(notificationRegistry.dispatch).mockResolvedValueOnce({
      email: { status: 'failed', error: 'Delivery failed' },
    });
    await pushRawNewsToSubscribers(makeNews({
      source: 'google_news',
      title: 'FDA approves new cancer therapy',
      market: 'us',
      symbols: ['PFE.US'],
    }));

    // All 3 standard slots must still remain available
    const standards = [
      makeNews({ source: 'google_news', title: 'Apple shares jump 6% after product demand surge', market: 'us', symbols: ['AAPL.US'] }),
      makeNews({ source: 'google_news', title: 'Company files for bankruptcy after debt default', market: 'us', symbols: ['XYZ.US'] }),
      makeNews({ source: 'google_news', title: 'GameStop 申请发行 6 亿股新股', market: 'us', symbols: ['GME.US'] }),
    ];
    for (const item of standards) {
      await pushRawNewsToSubscribers(item);
    }

    // 4th standard item exceeds max 3 standard/h
    await pushRawNewsToSubscribers(makeNews({
      source: 'google_news',
      title: 'Tesla announces $5 billion share buyback',
      market: 'us',
      symbols: ['TSLA.US'],
    }));

    // 2 critical + 1 failed + 3 standard = 6 dispatch attempts, 5 delivered, 4th standard blocked
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(6);
  });

  it('still allows concrete signed ceasefire agreements through geopolitics_trade', () => {
    const scored = scoreNewsImportance({
      source: 'reuters',
      title: '以色列与哈马斯宣布达成停火协议',
      market: 'macro',
    });
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('geopolitics_trade');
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

describe('Central bank overnight liquidity and discount window stress', () => {
  it.each([
    {
      source: 'bloomberg',
      title: '金管局银行隔夜贷款在贷款机构中断后创下纪录',
      content: 'The Hong Kong Monetary Authority lent a record amount of money to banks through its overnight liquidity facility on Monday, after a local lender’s payment operation delays affected interbank fund flows.\n\n原始标题: HKMA Overnight Lending to Banks Hits Record After Lender Outage',
    },
    {
      source: 'wallstreetcn',
      title: '香港金管局隔夜向银行放贷量创历史新高',
      content: '香港金融管理局通过贴现窗口借出353亿港元，创1998年有数据记录以来的最高水平。 周一，基准隔夜港元银行同业拆息（HIBOR）上涨10个基点，至4.42571%。',
    },
    {
      source: 'bloomberg',
      title: 'HKMA Overnight Lending to Banks Hits Record After Lender Outage',
      content: 'The Hong Kong Monetary Authority lent a record amount of money to banks through its overnight liquidity facility.',
    },
    {
      source: 'reuters',
      title: 'Fed discount window borrowing hits record high amid bank liquidity stress',
      content: 'U.S. banks tapped the Federal Reserve discount window at a record pace.',
    },
    { source: 'bloomberg', title: '金管局银行隔夜贷款创纪录' },
    { source: 'wallstreetcn', title: '香港金融管理局通过贴现窗向银行放贷缓解流动性紧张' },
    { source: 'reuters', title: 'Hong Kong Monetary Authority opens overnight liquidity facility after Singapore payment outage' },
    { source: 'reuters', title: 'HKMA provides emergency discount window lending to banks' },
    { source: 'reuters', title: 'Fed discount window lending surges amid bank funding stress' },
  ])('allows $title', item => {
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: true, coreEventCategory: 'central_bank' });
    expect(priorityNews(item).pass).toBe(true);
  });

  it.each([
    {
      source: 'wallstreetcn',
      title: '香港金管局通过贴现窗口向银行投放15.3亿港元流动性。',
      content: '香港金管局通过贴现窗口向银行投放15.3亿港元流动性。',
    },
    {
      source: 'wallstreetcn',
      title: '香港金管局：正与业界制订全新“网络韧性测试框架”，为银行提供系统性测试方法',
      content: '香港金管局发言人回应称，金管局正筹备更多措施，为银行提供一套系统性的测试方法。',
    },
    {
      source: 'yahoo_finance_hk',
      title: '港交所(00388)與金管局推衍生品收市後交易數碼支付方案',
      content: '港交所与金管局宣布推出新的数码支付方案。',
    },
    {
      source: 'bloomberg',
      title: '新加坡金管局鸽派观点导致新加坡元跌至一年低点',
      content: 'Singapore Dollar Falls to One-Year Low on Dovish MAS Views',
    },
    { source: 'bloomberg', title: '新加坡金管局隔夜向银行放贷量创历史新高' },
    { source: 'bloomberg', title: '金管局隔夜贷款创纪录', content: '原始标题: MAS overnight lending to banks hits record' },
    { source: 'wallstreetcn', title: '香港金管局宣布推出新的数码支付方案' },
    { source: 'reuters', title: 'Fed discount window borrowing holds steady' },
    { source: 'reuters', title: 'HKMA reports record volume of digital payments' },
    { source: 'reuters', title: 'HKMA discount window lending steady; digital payments hit record' },
  ])('blocks $title', item => {
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
    expect(priorityNews(item).pass).toBe(false);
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

describe('Clickbait, Target-Cut, Earnings-Preview, and Jawboning Push Guard', () => {
  const noisyHeadlines: Array<[string, Partial<NewsItem>]> = [
    [
      'Mid-headline clickbait explainer tail (EN/CN)',
      {
        source: 'yahoo_finance_us',
        title: '英特尔今年股价上涨 47%，但只有 14 家给予买入评级。这就是华尔街不相信的原因',
        content: '原始标题: Intel Is Up 47% This Year but Has Only 14 Buy Ratings. Here’s Why Wall Street Isn’t Convinced',
        market: 'us',
      },
    ],
    [
      'TV pundit stock-picking mentioning Fed hikes (Jim Cramer)',
      {
        source: 'yahoo_finance_us',
        title: '吉姆·克莱默表示，在美联储加息期间，他不会推荐一种股票',
        content: '原始标题: Jim Cramer Says There’s One Type of Stock He Won’t Recommend While the Fed Is Raising Rates',
        market: 'us',
      },
    ],
    [
      'Retiree dividend ETF clickbait teaser (One Chip Stock)',
      {
        source: 'yahoo_finance_us',
        title: '退休人员喜爱的“安全”VYM 股息基金将 6% 的资金投资于已经下跌 27% 的一只芯片股',
        content: '原始标题: The “Safe” VYM Dividend Fund Retirees Love Has 6% of Its Money in One Chip Stock That’s Already Fallen 27%',
        market: 'us',
      },
    ],
    [
      'Quoted explainer commentary after weekly drop',
      {
        source: 'yahoo_finance_us',
        title: '应用光电公司一周内股价下跌 10%：“如何为增长融资与潜在需求一样重要”',
        content: '原始标题: Applied Optoelectronics Sinks 10% in a Week: “How You Finance Growth Matters Just as Much as Underlying Demand”',
        market: 'us',
      },
    ],
    [
      'Long-horizon 2036 pundit projection (ARK Invest)',
      {
        source: 'yahoo_finance_us',
        title: 'Cathie Wood 的 ARK Invest 预计到 2036 年 SpaceX 的利润将达到 46 万亿美元',
        content: '原始标题: Cathie Wood’s ARK Invest Sees $46 Trillion in SpaceX Profit by 2036',
        market: 'us',
      },
    ],
    [
      'Analyst target cut without the word "price" (Wells Fargo)',
      {
        source: 'yahoo_finance_us',
        title: '富国银行 (Wells Fargo) 在财报发布前将美光目标削减 39%',
        content: '原始标题: Wells Fargo Cuts Micron Target 39% Hours Before Earnings',
        market: 'us',
      },
    ],
    [
      'Earnings preview before market close',
      {
        source: 'cnbc',
        title: '耐克将于盘后公布财报。这是值得期待的',
        content: '原始标题: Nike reports earnings after the bell. Here’s what to expect',
        market: 'us',
      },
    ],
    [
      'Politician jawboning Fed to lower rates',
      {
        source: 'wallstreetcn',
        title: '美国总统特朗普重申美联储应降低利率：如果美联储开始降息，我们将迅速开始偿还债务',
        market: 'macro',
      },
    ],
    [
      'Trader rate-hike positioning commentary',
      {
        source: 'reuters',
        title: '随着欧洲央行和英国央行标记通胀风险，交易员准备进一步加息',
        content: '原始标题: Traders brace for further rate hikes as ECB, BOE flag inflation risk',
        market: 'macro',
      },
    ],
    [
      'Crypto price wrap mentioning ECB hike as background clause',
      {
        source: 'cointelegraph',
        title: '随着科技股上涨、欧洲央行加息，比特币维持在 4.5 万美元以上',
        market: 'btc',
      },
    ],
  ];

  it.each(noisyHeadlines)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('preserves genuine corporate FY27 guidance and near-term Fed official outlook', () => {
    const genuine = [
      {
        source: 'seekingalpha',
        title: 'Cintas 目标 2027 财年收入为 $12.24B-$12.30B，将调整后每股收益展望上调至 $5.55-$5.61',
        content: 'Cintas targets $12.24B-$12.30B fiscal 2027 revenue as it raises adjusted EPS outlook to $5.55-$5.61',
        market: 'us' as const,
      },
      {
        source: 'google_news_macro',
        title: '美联储哈马克预计 2027 年将加息“几次”以遏制通胀 - Forex Factory',
        content: '原始标题: Fed’s Hammack Foresees ‘A Few’ More Rate Hikes in 2027 To Curb Inflation - Forex Factory',
        market: 'macro' as const,
      },
      {
        source: 'wallstreetcn',
        title: '两年期德债收益率涨13个基点，欧洲央行行长拉加德主持任期内最后一场加息会议',
        market: 'macro' as const,
      },
    ];

    for (const item of genuine) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Syndicated PR-Wire Market Research, Clickbait Listicle & False Mega-Cap Guard', () => {
  const blockedNoiseCases: Array<[string, Partial<NewsItem>]> = [
    [
      'GlobeNewswire / ResearchAndMarkets market report (EN via Yahoo RSS)',
      {
        source: 'yahoo_finance_us',
        title: 'AI in Aviation - Global Market Report 2026-2030 | Capitalize on 27.4% CAGR and $16.47B in Revenue by 2030 with AWS, Microsoft, NVIDIA, Boeing, and Airbus',
        content: 'Dublin, Dec. 18, 2026 (GLOBE NEWSWIRE) -- "Artificial Intelligence (AI) In Aviation Market Global Report 2026" has been added to ResearchAndMarkets.com\'s offering.',
        url: 'https://finance.yahoo.com/technology/ai/articles/ai-aviation-global-market-report-142300666.html?.tsrc=rss',
        market: 'us',
      },
    ],
    [
      'GlobeNewswire / ResearchAndMarkets strategic business report (CN translated)',
      {
        source: 'yahoo_finance_us',
        title: '片上系统 (SoC) - 2026 年全球战略业务报告：到 2032 年，与 Apple、NVIDIA、高通、三星和英特尔分享 126.6B 美元收入激增的份额',
        content: 'Dublin, Dec. 18, 2026 (GLOBE NEWSWIRE) -- "System-on-a-Chip (SoC) - Global Strategic Business Report 2026" has been added to ResearchAndMarkets.com\'s offering.',
        url: 'https://finance.yahoo.com/technology/articles/system-chip-soc-global-strategic-144000723.html?.tsrc=rss',
        market: 'us',
      },
    ],
    [
      'Unnamed retail-blog listicle clickbait (CN)',
      {
        source: 'yahoo_finance_us',
        title: 'Michael Burry 做空 2 个网络安全巨头，其中 1 个在一个月内暴涨 45%',
        content: 'Michael Burry says quantum fears have inflated cybersecurity valuations, and Palo Alto answered with another acquisition.',
        url: 'https://247wallst.com/investing/2026/12/18/michael-burry-is-shorting-2-cybersecurity-giants-and-1-of-them-just-jumped-45-in-a-month/?.tsrc=rss',
        market: 'us',
      },
    ],
    [
      'Unnamed retail-blog listicle clickbait (EN)',
      {
        source: 'yahoo_finance_us',
        title: 'Michael Burry is shorting 2 cybersecurity giants, and 1 of them just jumped 45% in a month',
        url: 'https://247wallst.com/investing/2026/12/18/michael-burry-is-shorting-2-cybersecurity-giants-and-1-of-them-just-jumped-45-in-a-month/',
        market: 'us',
      },
    ],
    [
      'Apple Hospitality REIT routine dividend (must not match Apple Inc. mega-cap)',
      {
        source: 'seekingalpha',
        title: 'Apple Hospitality 宣布派息 0.08 美元',
        content: 'Apple Hospitality declares $0.08 dividend',
        market: 'us',
      },
    ],
  ];

  it.each(blockedNoiseCases)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('rejects syndicated GlobeNewswire / ResearchAndMarkets reports in ingestion isHighSignalNews', () => {
    expect(isHighSignalNews({
      source: 'yahoo_finance_us',
      title: 'AI in Aviation - Global Market Report 2026-2030 | Capitalize on 27.4% CAGR and $16.47B in Revenue',
      content: 'Dublin, Dec. 18, 2026 (GLOBE NEWSWIRE) -- Added to ResearchAndMarkets.com\'s offering.',
    }).pass).toBe(false);
  });

  it('still passes genuine Apple Inc. corporate catalysts', () => {
    const scored = scoreNewsImportance({
      source: 'reuters',
      title: 'Apple announces $100 billion share buyback',
      market: 'us',
    });
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
    expect(scored.score).toBeGreaterThanOrEqual(75);
  });
});

describe('Chinese apple futures vs. Apple Inc. push gate', () => {
  it.each([
    '商品期货收盘，沪锡主力合约跌超5%，集运欧线跌近4%，红枣、多晶硅、苹果跌超3%。铂涨超2%。',
    '商品期货收盘，苹果主力合约跌超5%。',
    '郑商所苹果期货涨停，涨幅超6%',
    '国内商品期货夜盘收盘，苹果期货跌超5%，红枣跌逾3%。',
    '苹果2605合约盘中大涨超6%，创阶段新高',
    '苹果605合约暴跌超6%',
    '国内商品期货午盘收盘，黑色系普跌；苹果涨超5%。',
    '红枣、多晶硅、苹果跌超5%。',
    '苹果主力盘中涨超5%',
    '郑商所宣布苹果期货新合约上市',
  ])('blocks commodity news: %s', async title => {
    const item = makeNews({ source: 'wallstreetcn', title });
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.coreEventCategory).toBeUndefined();
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(item);
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['wallstreetcn', '苹果股价大跌超6%，市值蒸发逾2000亿美元'],
    ['wallstreetcn', '苹果公司发布季度财报，营收同比下滑5%不及预期'],
    ['wallstreetcn', '苹果宣布1100亿美元股票回购计划'],
    ['reuters', 'Apple shares plunge 6% after guidance cut'],
    ['wallstreetcn', '苹果盘后涨超6%'],
    ['wallstreetcn', '苹果主力机型销量不及预期，盘后跌超6%'],
    ['wallstreetcn', '苹果期货收跌1%；英伟达涨超6%'],
    ['wallstreetcn', '苹果期货收跌1%；苹果公司发布季度财报，营收同比增长3%'],
  ])('keeps genuine corporate catalysts from %s: %s', (source, title) => {
    const item = { source, title };
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
    expect(priorityNews(item).pass).toBe(true);
  });
});

describe('Macro Acronym Boundary, Market Research PR & Pundit Noise Push Guard', () => {
  const leakedProductionNoise: Array<[string, Partial<NewsItem>]> = [
    [
      'Market research report GlobeNewswire PR spam (CAGR)',
      {
        source: 'yahoo_finance_us',
        title: 'AI in Aviation - Global Market Report 2026-2030 | Capitalize on 27.4% CAGR and $16.47B in Revenue by 2030 with AWS, Microsoft, NVIDIA, Boeing, and Airbus',
        market: 'us',
      },
    ],
    [
      'Translated Global Strategic Business Report PR spam (SoC)',
      {
        source: 'yahoo_finance_us',
        title: '片上系统 (SoC) - 2026 年全球战略业务报告：到 2032 年，与 Apple、NVIDIA、高通、三星和英特尔分享 126.6B 美元收入激增的份额',
        market: 'us',
      },
    ],
    [
      'False macro_data match via PPI substring inside dropping/snapping',
      {
        source: 'yahoo_finance_btc',
        title: '特朗普家族庞大的加密货币投资组合已损失近 40 亿美元——自新年伊始以来下跌了 88%',
        content: '原始标题: The Trump family\'s massive crypto portfolio has shed nearly $4 billion — dropping 88% since the start of the new year',
        market: 'btc',
      },
    ],
    [
      'False macro_data match via PPI substring inside snapping',
      {
        source: 'yahoo_finance_us',
        title: '标准普尔 500 指数距离结束月度连续下跌还有 2%',
        content: '原始标题: The S&P 500 Is 2% Away From Snapping Its Monthly Losing Streak',
        market: 'us',
      },
    ],
    [
      'Pundit Fed rate prediction (Yardeni 预计)',
      {
        source: 'wallstreetcn',
        title: 'Yardeni：美联储预计1月后停止加息，5%美债收益率是常态',
        market: 'macro',
      },
    ],
    [
      'Talking-head Fed commentary with 可能',
      {
        source: 'yahoo_finance_us',
        title: '凯文·哈塞特 (Kevin Hassett) 表示，美联储在利率问题上可能“过度使用”——认为人工智能的增长对传统通胀模型构成挑战',
        market: 'macro',
      },
    ],
    [
      'TV host commentary with May Not Be Enough',
      {
        source: 'yahoo_finance_us',
        title: '迈克·桑托利表示，“三个盈利季的惊人盈利”并没有得到回报。美光今晚的表现可能还不够',
        content: '原始标题: “Three Earnings Seasons of Amazing Earnings” Went Unrewarded, per Mike Santoli. Micron’s Beat Tonight May Not Be Enough',
        market: 'us',
      },
    ],
    [
      'Short-seller hypothetical commentary',
      {
        source: 'marketwatch',
        title: '著名卖空者表示，人工智能的利润“处于类固醇状态”，如果支出下降，那将是坏消息',
        market: 'us',
      },
    ],
    [
      'MarketWatch leading-indicator warning column',
      {
        source: 'marketwatch',
        title: '“先行指标中的先行指标”正在为明年的利润增长发出警告信号',
        market: 'us',
      },
    ],
    [
      'Talking-head quote with 1-month trailing move',
      {
        source: 'yahoo_finance_us',
        title: 'Freedom Capital 的保罗·米克斯 (Paul Meeks) 表示，“在这个紧张的市场中，我们会捍卫 7.50 美元。” TeraWulf 达成 52.5 亿美元债券交易，股价一个月内下跌 14%',
        market: 'us',
      },
    ],
    [
      'Recycled quote-to-plan clickbait',
      {
        source: 'yahoo_finance_us',
        title: '埃隆·马斯克表示他会购买“他们所有的芯片”。现在三星和台积电正计划在德克萨斯州投资 1560 亿美元',
        market: 'us',
      },
    ],
    [
      'Aspirational revenue-target expansion PR (IREN)',
      {
        source: 'yahoo_finance_us',
        title: 'IREN 扩展人工智能云服务，实现 40 亿美元收入目标',
        content: '原始标题: IREN Expands AI Cloud Services Ahead of $4 Billion Revenue Target',
        market: 'us',
      },
    ],
    [
      'Small/mid-cap routine sales uptick (Olive Garden / Darden)',
      {
        source: 'cnbc',
        title: 'Olive Garden 复苏，达顿餐厅销售额增长 6%',
        market: 'us',
      },
    ],
    [
      'Small-cap routine earnings release (Winnebago)',
      {
        source: 'seekingalpha',
        title: '温尼贝戈非 GAAP 每股收益为 0.22 美元，低于 0.11 美元；营收为 6.331 亿美元，低于 1,034 万美元',
        market: 'us',
      },
    ],
    [
      'Minor-economy secondary retail sales release (Canada)',
      {
        source: 'wallstreetcn',
        title: '加拿大10月零售销售环比 -1%，预期 -1.5%，前值 0.8%。',
        market: 'macro',
      },
    ],
    [
      'Sovereign diplomatic investment pledge (Canada/India)',
      {
        source: 'bloomberg',
        title: '戈亚尔表示，加拿大已承诺向印度投资 2500 亿美元',
        market: 'macro',
      },
    ],
  ];

  it.each(leakedProductionNoise)('blocks %s from push gate', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still matches CJK-adjacent macro acronyms like 美国CPI同比 and 中国10月PPI环比', () => {
    const usCpi = scoreNewsImportance({
      source: 'wallstreetcn',
      title: '美国CPI同比上涨3.5%，高于预期',
      market: 'macro',
    });
    expect(usCpi.pushEligible).toBe(true);
    expect(usCpi.coreEventCategory).toBe('macro_data');

    const cnPpi = scoreNewsImportance({
      source: 'wallstreetcn',
      title: '中国10月PPI环比上涨0.4%，高于预期',
      market: 'macro',
    });
    expect(cnPpi.pushEligible).toBe(true);
    expect(cnPpi.coreEventCategory).toBe('macro_data');
  });
});

describe('GDP releases and shares of GDP', () => {
  it.each([
    ['wallstreetcn', '国家统计局：2025年全国数字经济核心产业增加值占GDP比重为11.0%'],
    ['wallstreetcn', '巴西财政部预计，2026年中央政府基本赤字将占GDP的0.6%，到2036年将转为占GDP 1.5%的盈余。 2026年公共债务总额将占国内生产总值的83.8%。'],
    ['yahoo_finance_us', '人工智能投资占美国 GDP 增长的“接近一个百分点”。放慢速度会损害英伟达和经济'],
    ['reuters', 'U.S. defense spending reaches 3.5% of GDP in 2026'],
    ['bloomberg', 'Japan debt-to-GDP ratio climbs to 260%'],
    ['reuters', 'China digital economy accounts for 11% of GDP in 2025'],
    ['reuters', 'Defense spending rises as a share of GDP'],
    ['wallstreetcn', '日本政府债务与GDP之比升至260%'],
    ['reuters', 'Officials weigh inflation risks as defense spending reaches 3.5% of U.S. GDP'],
    ['bloomberg', 'Japan weighs inflation risks as debt-to-GDP ratio climbs to 260%'],
  ])('blocks GDP shares and ratios from %s: %s', (source, title) => {
    const item = { source, title };
    expect(priorityNews(item).pass).toBe(false);
    expect(scoreNewsImportance(item).coreEventCategory).not.toBe('macro_data');
  });

  it.each([
    ['wallstreetcn', '美国第三季度实际GDP年化季率初值录得2.8%，高于预期'],
    ['wallstreetcn', '中国2026年三季度GDP同比增长4.8%'],
    ['reuters', 'US Q3 GDP grows 2.8%, beating estimates'],
    ['reuters', 'US Q3 GDP rises 3.1% even as AI investment accounts for 1% of GDP'],
    ['wallstreetcn', '数字经济占GDP比重为11.0%，中国三季度GDP同比增长4.8%'],
  ])('keeps GDP releases from %s: %s', (source, title) => {
    const item = { source, title };
    expect(priorityNews(item)).toMatchObject({ pass: true, category: 'macro' });
    expect(scoreNewsImportance(item).coreEventCategory).toBe('macro_data');
  });
});

describe('Push Gate Noise Leaks Guard (Regional CB Suffix, Jawboning, Listicles, Routine Index Open)', () => {
  const realLeakCases: Array<[string, Partial<NewsItem>]> = [
    [
      'Taiwan central bank rate hike with region in trailing dash suffix',
      {
        source: 'google_news_macro',
        title: '央行加息12.5个基点 - 聚焦台湾',
        market: 'macro',
      },
    ],
    [
      'Philippines rate hike with generic inflation-growth phrase',
      {
        source: 'bloomberg',
        title: '通胀战胜疲弱增长，菲律宾再次上调关键利率',
        market: 'macro',
      },
    ],
    [
      'Political jawboning attacking Fed Chair over not cutting rates (CN)',
      {
        source: 'google_news_macro',
        title: '特朗普首次抨击美联储主席凯文·沃什不降息：“失望”——《纽约邮报》',
        market: 'macro',
      },
    ],
    [
      'Political disappointment commentary on Fed rate cuts (Reuters)',
      {
        source: 'reuters',
        title: '特朗普对美联储沃什“到目前为止感到失望”，称降息可能有助于偿还债务',
        market: 'macro',
      },
    ],
    [
      'Political jawboning slamming Fed Chair (EN)',
      {
        source: 'reuters',
        title: 'Trump slams Fed Chair Warsh over rates, says disappointed by lack of cuts',
        market: 'macro',
      },
    ],
    [
      'Eastmoney retail concept-stock listicle with earnings buzzwords',
      {
        source: 'eastmoney',
        title: '机器人产业利好不断 业绩高增长概念股出炉',
        market: 'a',
      },
    ],
    [
      'Mid-headline clickbait listicle ("3 reasons why") after crypto move',
      {
        source: 'yahoo_finance_btc',
        title: '比特币上涨 8%，今日加密货币上涨背后的 3 个原因',
        market: 'btc',
      },
    ],
    [
      'Routine Hang Seng open flash (<1% index move) paired with single stock >5% move',
      {
        source: 'wallstreetcn',
        title: '香港恒生指数开盘涨0.78%，报22043.61点；恒生科技指数涨0.92%。禾赛涨超7%，万国数据涨超5%。',
        market: 'hk',
      },
    ],
  ];

  it.each(realLeakCases)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to pass genuine inflation prints, Fed policy, and mega-cap/index >=5% moves', () => {
    const validCases: Array<[Partial<NewsItem>, string]> = [
      [{ source: 'bloomberg', title: 'US inflation rises 3.5% YoY, beating estimates', market: 'macro' }, 'macro_data'],
      [{ source: 'bloomberg', title: '瑞士央行降息后美联储仍按兵不动', market: 'macro' }, 'central_bank'],
      [{ source: 'wallstreetcn', title: '英伟达股价暴涨7.2%，市值突破新高', market: 'us', symbols: ['NVDA.US'] }, 'corporate_catalyst'],
      [{ source: 'wallstreetcn', title: '恒生科技指数暴涨5.4%', market: 'hk' }, 'corporate_catalyst'],
    ];

    for (const [item, expectedCategory] of validCases) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Comma-separated price moves', () => {
  it.each<Partial<NewsItem>>([
    { source: 'wallstreetcn', market: 'hk', title: '恒指涨超1%，联想集团涨超7%，华虹宏力涨近4%。' },
    { source: 'wallstreetcn', market: 'us', title: '标普500指数微涨0.3%，某小盘股涨超8%。' },
    { source: 'wallstreetcn', market: 'hk', title: '恒指报22,600，360涨超8%。' },
    { source: 'reuters', market: 'us', title: 'S&P 500 edges up 0.4%, Lenovo jumps 7%' },
    { source: 'reuters', market: 'us', title: 'S&P 500 at 3,600,3M jumps 7%' },
  ])('does not attribute a separate stock move to the index in "$title"', item => {
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
  });

  it.each<Partial<NewsItem>>([
    { source: 'wallstreetcn', market: 'hk', title: '恒指涨超5%，联想集团涨超7%，华虹宏力涨近4%。' },
    { source: 'wallstreetcn', market: 'hk', title: '恒指涨超1%，腾讯涨超6%，华虹宏力涨近4%。' },
    { source: 'reuters', market: 'us', title: 'Nvidia, AMD shares surge 8%' },
    { source: 'reuters', market: 'us', title: 'S&P 500 plunges 5.2%, tech stocks lead losses' },
    { source: 'reuters', market: 'us', title: 'S&P 500 futures near 3,600 plunge 5.2%' },
  ])('promotes a qualifying move within one clause in "$title"', item => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
  });
});

describe('Analyst Upside Targets, Live-Coverage Wraps, and Year-Ahead Outlook Guard', () => {
  const noiseItems: Array<[string, Partial<NewsItem>]> = [
    [
      'Investment bank stock upside projection (CN + EN original)',
      {
        source: 'yahoo_finance_us',
        title: '摩根士丹利预计 2027 年微软股票将上涨 54%',
        content: 'The investment bank names Microsoft its preferred large-cap software stock.\n\n原始标题: Morgan Stanley Sees 54% Upside for Microsoft Stock in 2027',
        market: 'us',
        symbols: ['MSFT'],
      },
    ],
    [
      'Analyst upside projection with deal mention',
      {
        source: 'yahoo_finance_us',
        title: '花旗表示，Reddit 的 Google 交易延期为新的人工智能收入机会打开了大门——预计 RDDT 股票将上涨 85%',
        content: 'Citi expects Reddit to sign a longer-term agreement with Google.\n\n原始标题: Reddit’s Google Deal Extension Opens Door To New AI Revenue Opportunities, Says Citi — Sees 85% Upside For RDDT Stock',
        market: 'us',
        symbols: ['RDDT'],
      },
    ],
    [
      'Former strategist percentage drop prediction',
      {
        source: 'marketwatch',
        title: '标准普尔 500 指数两天内上涨了 4.4%。美林前技术分析主管预计未来将下跌 12%。',
        content: '原始标题: The S&P 500 just jumped 4.4% in two days. Merrill Lynch’s former head of technical analysis sees a 12% drop ahead.',
        market: 'macro',
      },
    ],
    [
      'Live-coverage daily market wrap (CN + EN original)',
      {
        source: 'yahoo_finance_btc',
        title: '今日股市：道指在通胀调查之前上涨；美光科技盈利大幅跳水（现场报道）',
        content: 'The Dow Jones index rises Friday ahead of a key inflation survey.\n\n原始标题: Stock Market Today: Dow Rises Ahead Of Inflation Survey; Micron Dives On Earnings (Live Coverage)',
        market: 'btc',
      },
    ],
    [
      'Central bank year-ahead retrospective/outlook commentary',
      {
        source: 'reuters',
        title: '今年大多数主要央行一致加息，但 2027 年看起来有所不同',
        content: 'Most major central banks hiked in unison this year, but 2027 looks different',
        market: 'macro',
      },
    ],
  ];

  it.each(noiseItems)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to pass real >=5% stock moves and mega-cap earnings shocks', () => {
    const realMoves: Array<Partial<NewsItem>> = [
      {
        source: 'reuters',
        title: '英伟达股价暴跌 8%，因出口管制打击数据中心收入指引',
        market: 'us',
        symbols: ['NVDA'],
      },
      {
        source: 'bloomberg',
        title: 'Apple shares surge 6% after quarterly revenue beats estimates',
        market: 'us',
        symbols: ['AAPL'],
      },
    ];

    for (const item of realMoves) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Live-blog recaps and rolling coverage', () => {
  const cuba = '特朗普不排除对古巴进行进一步军事打击，哈瓦那谴责美国的袭击';
  const fed = 'Fed cuts interest rates by 25 bps';
  const coverage: Array<Partial<NewsItem>> = [
    { title: `${cuba}——正如所发生的那样`, source: 'reuters', market: 'macro' },
    {
      title: 'Trump does not rule out further military strikes on Cuba as Havana condemns US attack — as it happened',
      source: 'reuters', market: 'macro',
    },
    { title: 'Fed holds rates steady as Powell signals patience: Live updates', source: 'cnbc', market: 'us' },
    { title: '2026 年最后交易周之前，股票期货几乎没有变化：实时更新', source: 'cnbc', market: 'us' },
    { title: 'FTSE 100 Live Blog: UK stocks extend gains after BoE rate cut', source: 'bloomberg', market: 'macro' },
    { title: '富时 100 指数实时更新：英国股市延续上涨并规避科技股疲软', source: 'bloomberg', market: 'macro' },
    { title: '芯片股、贸易协议延长提振年底涨势，股指期货走高：实时更新 - CNBC', source: 'google_news', market: 'us' },
    { title: `${fed} - as it happened` },
    { title: `${fed} (as it happened)` },
    { title: `Live updates: ${fed}` },
    { title: `${fed} — live updates` },
    { title: `${fed} (live updates)` },
    { title: `Live blog: ${fed}` },
    { title: `${fed} — live blog` },
    { title: `${fed} (live blog)` },
    { title: `${cuba}— 正如所发生的那样` },
    { title: `${cuba}（正如所发生的那样）` },
    { title: '实时更新：美联储降息25个基点' },
    { title: '美联储降息25个基点 — 实时更新' },
    { title: '美联储降息25个基点（实时更新）' },
    { title: '美联储利率决议实时更新 - CNBC', source: 'google_news', market: 'us' },
    { title: '滚动直播：美联储降息25个基点' },
    { title: '美联储降息25个基点（现场直播）' },
    { title: '美联储降息25个基点', content: `原始标题: ${fed} — live updates` },
  ];

  it.each(coverage)('rejects "$title" as a routine market wrap', async item => {
    const news = makeNews(item);
    expect(scoreNewsImportance(news)).toMatchObject({ pushEligible: false, rejectReason: 'routine_market_wrap' });
    expect(priorityNews(news)).toMatchObject({ pass: false, reason: 'routine_market_wrap' });
    expect(isHighSignalNews(news)).toMatchObject({ pass: false, reason: 'routine_market_wrap' });
    await pushRawNewsToSubscribers(news);
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    cuba,
    fed,
    '苹果宣布收购地图公司：实时更新路况将成为核心功能',
    '微软宣布收购软件公司，新平台支持实时更新交易数据',
    '苹果宣布收购地图公司，导航数据支持实时更新',
    'Apple acquires mapping startup that provides live updates on traffic',
  ])('keeps breaking news without a coverage tag eligible: %s', title => {
    const news = makeNews({ title, source: 'reuters', market: 'macro' });
    expect(scoreNewsImportance(news).pushEligible).toBe(true);
    expect(priorityNews(news).pass).toBe(true);
  });

  it('does not promote a possible military strike alone to a reported attack', () => {
    const news = makeNews({ title: '特朗普不排除对古巴进行进一步军事打击' });
    expect(scoreNewsImportance(news).pushEligible).toBe(false);
  });
});

describe('Small-Cap Earnings, Pundit Hypotheticals, Pending Investigations, and Exploratory Capex Guard', () => {
  const noisyItems: Array<[string, Partial<NewsItem>]> = [
    [
      'Small-cap SeekingAlpha EPS wire (<$1B revenue)',
      {
        source: 'seekingalpha',
        title: '温尼贝戈非 GAAP 每股收益为 0.22 美元，低于 0.11 美元；营收为 6.331 亿美元，低于 1,034 万美元',
        content: 'Winnebago Non-GAAP EPS of $0.22 misses by $0.11, revenue of $633.1M misses by $10.34M',
        market: 'us',
      },
    ],
    [
      'Micro-cap SeekingAlpha GAAP EPS wire (<$1B revenue)',
      {
        source: 'seekingalpha',
        title: '东京生活方式 GAAP 每股收益为 0.12 美元，收入为 3.096 亿美元',
        content: 'Tokyo Lifestyle GAAP EPS of $0.12, revenue of $309.6M',
        market: 'us',
      },
    ],
    [
      'Short-seller hypothetical AI profits commentary',
      {
        source: 'marketwatch',
        title: '著名卖空者表示，人工智能的利润“处于类固醇状态”，如果支出下降，那将是坏消息',
        content: '原始标题: AI profits are ‘on steroids’ and it’s going to be bad news if there’s a decline in spending, says famed short seller',
        market: 'us',
      },
    ],
    [
      'Pending investigation without final conclusion',
      {
        source: 'eastmoney',
        title: '协鑫集成：尚未收到立案调查最终结论',
        content: '关于立案调查事项，公司尚未收到最终结论，将积极配合监管核查。',
        market: 'a',
        symbols: ['002506'],
      },
    ],
    [
      'Political family crypto portfolio YTD gossip',
      {
        source: 'yahoo_finance_btc',
        title: '特朗普家族庞大的加密货币投资组合已损失近 40 亿美元——自新年伊始以来下跌了 88%',
        content: "原始标题: The Trump family's massive crypto portfolio has shed nearly $4 billion — dropping 88% since the start of the new year",
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
    [
      'Tentative non-mega-cap capex headline ("Eyes $1.1B")',
      {
        source: 'wsj',
        title: '曼卡车和巴士公司在劳工协议后计划在德国投资 11 亿美元',
        content: '原始标题: Man Truck & Bus Eyes $1.1 Billion Germany Investment Following Labor Deal',
        market: 'us',
      },
    ],
  ];

  it.each(noisyItems)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows >=$1B revenue surprises, genuine investigations, and >=5% BTC spot moves', () => {
    const validItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: 'Target reports $28.4 billion quarterly revenue beat and raises profit outlook',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'eastmoney',
          title: '某上市公司收到证监会立案调查通知书',
          market: 'a',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'coindesk',
          title: 'Bitcoin plunges 8% as spot ETF outflows accelerate',
          market: 'btc',
          symbols: ['BTC-USD'],
        },
        'crypto_shock',
      ],
    ];

    for (const [item, expectedCategory] of validItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Corporate criminal investigations and financial crime disclosures', () => {
  const disclosures: Partial<NewsItem>[] = [
    { source: 'wallstreetcn', market: 'macro', title: '梦网科技：子公司鞍山云数被合同诈骗，公安机关已立案侦查' },
    { source: 'eastmoney', market: 'a', title: '梦网科技：子公司遭合同诈骗 涉案预付款约2.34亿元' },
    { source: 'wallstreetcn', market: 'a', title: '某某股份：实际控制人因涉嫌职务侵占被公安机关立案侦查' },
    { source: 'wallstreetcn', market: 'a', title: '某某股份：公安机关已立案侦查' },
    { source: 'eastmoney', market: 'a', title: '某上市公司公告：董事长已被公安机关刑事立案' },
    { source: 'eastmoney', market: 'a', title: '某某股份公告：高管涉嫌职务侵占，涉案金额达6000万元' },
    { source: 'wallstreetcn', market: 'a', title: '某某科技披露子公司原总经理挪用资金1.2亿元' },
    { source: 'eastmoney', market: 'a', title: '某某股份：子公司遭合同诈骗，预计减少净利润1.2亿元' },
    { source: 'wallstreetcn', market: 'a', title: '某某股份：实控人被刑事立案，尚未收到其他通知' },
  ];

  it.each(disclosures)('pushes the corporate disclosure "$title"', async item => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(priorityNews(item)).toEqual({ pass: true, category: 'catalyst' });

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
  });

  const nonEvents: Partial<NewsItem>[] = [
    { source: 'eastmoney', market: 'a', title: '近40家机构入局 融资逾20亿元 中昊芯英被指或涉合同诈骗' },
    { source: 'eastmoney', market: 'a', title: '某某股份：子公司被指或涉合同诈骗，涉案金额约2亿元' },
    { source: 'eastmoney', market: 'a', title: '某某股份：子公司或遭合同诈骗，涉案预付款约2亿元' },
    { source: 'wallstreetcn', market: 'a', title: '某某科技：尚未收到公安机关立案侦查最终结论' },
    { source: 'wallstreetcn', market: 'a', title: '某某股份：公安机关决定不予立案侦查' },
    { source: 'wallstreetcn', market: 'a', title: '某某股份：公安机关决定撤销立案侦查' },
    { source: 'wallstreetcn', market: 'a', title: '某某股份：子公司遭合同诈骗涉案2亿元，公安机关决定不予刑事立案' },
    { source: 'wallstreetcn', market: 'a', title: '某某股份：实控人未被公安机关刑事立案' },
    { source: 'wallstreetcn', market: 'a', title: '某某股份：已向公安机关申请刑事立案' },
    { source: 'eastmoney', market: 'a', title: '某某股份：关于立案侦查事项，公司尚未收到最终结论' },
    { source: 'wallstreetcn', market: 'a', title: '某某股份：公司否认高管挪用资金1亿元' },
    { source: 'wallstreetcn', market: 'a', title: '某某科技：子公司不涉及2亿元合同诈骗案' },
    { source: 'eastmoney', market: 'a', title: '某某股份：开展防范合同诈骗与职务侵占培训' },
    { source: 'eastmoney', market: 'a', title: '某某股份：举办职务侵占刑事立案标准培训' },
    { source: 'wallstreetcn', market: 'macro', title: '警方通报：男子涉嫌合同诈骗50万元已被警方立案侦查' },
    { source: 'wallstreetcn', market: 'macro', title: '警方通报：男子涉嫌合同诈骗2亿元', content: '原始标题: 某上市公司发布公告' },
  ];

  it.each(nonEvents)('blocks "$title"', async item => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });
});

describe('Research Tracker, Newsletter Digest & Earnings Preview Push Guards', () => {
  const falsePositiveItems: Array<[string, Partial<NewsItem>]> = [
    [
      'Omdia industry LED display shipment research note',
      {
        source: 'wallstreetcn',
        title: 'Omdia：2026年第三季度全球LED视频显示屏出货量同比增长2%，收入增长4.4%',
        content: '根据Omdia的最新研究，2026年第三季度全球LED视频显示屏出货量同比增长2%，收入重回增长，同比增长4.4%。',
        market: 'macro',
      },
    ],
    [
      'IDC global smartphone shipment tracker note',
      {
        source: 'wallstreetcn',
        title: 'IDC: Global smartphone shipments rose 3.1% year over year in Q3',
        market: 'us',
      },
    ],
    [
      'CNBC pre-earnings "Here\'s what to expect" preview',
      {
        source: 'cnbc',
        title: '耐克将于盘后公布财报。这是值得期待的',
        content: "Nike is set to report earnings after the bell. Here's what to expect   CNBC",
        market: 'us',
      },
    ],
    [
      'Wells Fargo pre-earnings price-target cut with ticker name in between',
      {
        source: 'yahoo_finance_us',
        title: '富国银行 (Wells Fargo) 在财报发布前将美光目标削减 39%',
        content: '原始标题: Wells Fargo Cuts Micron Target 39% Hours Before Earnings',
        market: 'us',
      },
    ],
    [
      'Cointelegraph Hodler\'s Digest magazine roundup',
      {
        source: 'cointelegraph',
        title: '朝鲜黑客斩获创纪录的 80 亿美元，人工智能 IPO 可能冲击加密货币：Hodler’s Digest',
        url: 'https://cointelegraph.com/magazine/north-korean-hackers-record-8b-haul-ai-ipos-could-hit-crypto-hodlers-digest',
        market: 'btc',
      },
    ],
    [
      'The Block newsletter briefing retrospective',
      {
        source: 'theblock',
        title: '比特币下跌 32%。代币化资产增长 65%',
        content: '原始标题: Bitcoin Fell 32%. Tokenized Assets Grew 65%',
        url: 'https://www.theblock.co/newsletters/tokenization-briefing/2026-12-17-bitcoin-fell-32-tokenized-assets-grew-65-455688',
        market: 'btc',
      },
    ],
    [
      'Stock Market Today daily wrap column',
      {
        source: 'yahoo_finance_us',
        title: '今日股市，12 月 17 日：英伟达 (Nvidia) 在美光 (Micron) 财报公布之前，因 AI 芯片需求更新而上涨',
        content: '原始标题: Stock Market Today, Dec. 17: Nvidia Jumps on Renewed AI-Chip Demand Ahead of Micron Earnings',
        market: 'us',
      },
    ],
    [
      'SeekingAlpha "in charts" visual recap',
      {
        source: 'seekingalpha',
        title: '美光图表：第一季度 DRAM、NAND 营收同比增速放缓',
        content: 'Micron in charts: DRAM, NAND Y/Y revenue growth slow down in Q1',
        market: 'us',
      },
    ],
  ];

  it.each(falsePositiveItems)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to pass genuine company earnings releases and mega-cap delivery numbers', () => {
    const genuineItems: Array<Partial<NewsItem>> = [
      {
        source: 'wsj',
        title: '美光收入增长飙升，回购授权增加 360 亿美元',
        content: '原始标题: Micron Revenue Growth Soars, Buyback Authorization Boosted by $36 Billion',
        market: 'us',
      },
      {
        source: 'seekingalpha',
        title: 'Nike GAAP 每股收益为 0.37 美元，收入为 11B 美元，低于预期 1 亿美元',
        content: 'Nike GAAP EPS of $0.37 in-line, revenue of $11B misses by $100M',
        market: 'us',
      },
      {
        source: 'reuters',
        title: '特斯拉第四季度交付量同比增长 12% 超预期',
        market: 'us',
      },
    ];

    for (const item of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe('corporate_catalyst');
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Corporate trading halts and resumptions', () => {
  const routineHalts: Array<Partial<NewsItem>> = [
    {
      title: '*ST瑞和：因实施资本公积金转增股本 12月30日停牌一个交易日',
      content: '公司股票将于2026年12月30日停牌一个交易日，并将于2026年12月31日开市起复牌。',
    },
    { title: '某股份：因实施资本公积金转增股本 股票停牌一天' },
    { title: '某公司：因实施权益分派及除权除息 停牌1个交易日' },
    { title: '某公司：因实施配股缴款 股票停牌一个交易日' },
    { title: '某公司：因实施除权除息，股票暂停交易1天，次日复牌' },
    { title: '某公司：因配股，股票停牌一日' },
    { title: '某公司：配股缴款期间股票停牌，缴款结束后复牌' },
  ];

  it.each(routineHalts)('blocks routine processing notices like $title', async notice => {
    const item = makeNews({ source: 'eastmoney', market: 'a', ...notice });
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.coreEventCategory).toBeUndefined();
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(item);
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    '佳禾食品：控股股东终止筹划控制权变更事项 股票复牌',
    '某科技公司：筹划重大资产重组事项 股票明起停牌',
    '某公司：因股价短期涨幅较大明起停牌核查',
    'XYZ Corp shares trading halted pending regulatory investigation',
    '某公司：权益分派完成后因筹划重大资产重组停牌一个交易日',
    '某公司：因实施配股缴款停牌一天，公司被立案调查',
    '某公司：因实施权益分派停牌一天，随后因筹划收购继续停牌',
  ])('preserves genuine corporate catalysts in %s', title => {
    const scored = scoreNewsImportance({ title, source: 'reuters' });
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
  });
});

describe('Pundit Forecasts, Outlook Wraps, and Small Contract Boilerplate Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Strategist Fed rate-pause forecast (Yardeni)',
      {
        source: 'wallstreetcn',
        title: 'Yardeni：美联储预计1月后停止加息，5%美债收益率是常态',
        market: 'macro',
      },
    ],
    [
      'BoJ governor speech outlook wrap (FXStreet)',
      {
        source: 'google_news_macro',
        title: '上田讲话：日本央行行长讨论加息预期后的政策前景 - FXStreet',
        content: '原始标题: Ueda Speech: BoJ Governor discusses policy outlook after the expected interest rate hike - FXStreet',
        market: 'macro',
      },
    ],
    [
      'MarketWatch leading-indicator profit warning commentary',
      {
        source: 'marketwatch',
        title: '“先行指标中的先行指标”正在为明年的利润增长发出警告信号',
        content: '原始标题: The ‘leading indicator of leading indicators’ is flashing warning signs for profit growth next year',
        market: 'us',
      },
    ],
    [
      'Commentator earnings speculation (per Mike Santoli)',
      {
        source: 'yahoo_finance_us',
        title: '迈克·桑托利表示，“三个盈利季的惊人盈利”并没有得到回报。美光今晚的表现可能还不够',
        content: '原始标题: “Three Earnings Seasons of Amazing Earnings” Went Unrewarded, per Mike Santoli. Micron’s Beat Tonight May Not Be Enough',
        market: 'us',
        symbols: ['MU'],
      },
    ],
    [
      'Small non-mega-cap contract with earnings-impact boilerplate',
      {
        source: 'wallstreetcn',
        title: '东威科技：签订销售合同，金额1.24亿元（含税），标的为垂直连续电镀机、垂直连续脉冲电镀机及其配套软件，合同自双方盖章之日起生效，预计对2027年经营业绩产生积极影响。',
        market: 'a',
      },
    ],
    [
      'Retrospective mega-cap share-move commentary despite falling profit',
      {
        source: 'yahoo_finance_us',
        title: '尽管利润下降，亚马逊 (AMZN) 股价仍上涨',
        content: 'If you only glanced at the headlines this year, Amazon.com’s story looked messy.\n\n原始标题: Amazon.com (AMZN) Shares Rose Even As Profit Fell',
        url: 'https://finance.yahoo.com/markets/stocks/articles/amazon-com-amzn-shares-rose-130816359.html',
        market: 'us',
        symbols: ['AMZN'],
      },
    ],
    [
      'Holiday week-in-review multi-topic Stocktwits roundup',
      {
        source: 'yahoo_finance_us',
        title: '美国芯片出口限制、Anthropic 纳入纳斯达克 100 指数以及 OpenAI 代理商的不合时宜，让科技投资者在圣诞节期间保持关注',
        content: 'Congress passed the Export Controls Modernization Act this week.\n\n原始标题: US Chip Export Curbs, Anthropic’s Nasdaq-100 Inclusion And OpenAI Agents Going Off-Script Kept Tech Investors Glued In Christmas Week',
        url: 'https://stocktwits.com/news-articles/markets/equity/us-chip-export-curbs-anthropic-s-nasdaq-100-and-open-ai-agents-going-off-script/cNdk8k0Ra7U',
        market: 'us',
      },
    ],
    [
      'Routine 1-day operational capital-reserve conversion halt (*ST香雪)',
      {
        source: 'wallstreetcn',
        title: '*ST香雪：因实施资本公积转增股本，股票12月28日停牌一个交易日',
        content: '*ST香雪公告，根据广州中院裁定批准的重整计划，本次转增股本股权登记日为12月28日，公司股票将于12月29日开市起复牌。',
        market: 'a',
      },
    ],
    [
      'Routine 1-day operational capital-reserve conversion halt (*ST英飞)',
      {
        source: 'eastmoney',
        title: '*ST英飞：实施资本公积转增股本 12月28日停牌一个交易日',
        content: '经向深交所申请，公司股票12月28日停牌一个交易日。',
        market: 'a',
      },
    ],
    [
      'Chinese morning digest wrap bundling macro catalyst keywords',
      {
        source: 'wallstreetcn',
        title: '华尔街见闻早餐 | 2026年12月21日',
        content: '美联储宣布降息25个基点，美国CPI同比上涨2.7%',
        market: 'macro',
      },
    ],
    [
      'Newspaper op-ed commentary column mentioning rate cuts or tariffs',
      {
        source: 'wallstreetcn',
        title: '经济日报金观平：稳妥应对关税冲击与美联储降息周期',
        market: 'macro',
      },
    ],
    [
      'Bare numeric percentage fragment from live wire',
      {
        source: 'wallstreetcn',
        title: '韩国 83.5%。',
        market: 'macro',
      },
    ],
    [
      'Historical Buffett interest-rate anecdote with 2022 Fed hike recap (Yahoo Finance US)',
      {
        source: 'yahoo_finance_us',
        title: '沃伦·巴菲特将利率与重力进行比较。美联储加息 7 次，伯克希尔哈撒韦股票 2022 年仍上涨。',
        content: 'Rising interest rates typically spell trouble for stocks, but Berkshire’s business model may be immune to this dynamic.\n\n原始标题: Warren Buffett Compared Interest Rates to Gravity. Berkshire Hathaway Stock Still Rose in 2022 as the Fed Hiked 7 Times.',
        market: 'us',
        symbols: ['BRK-B'],
      },
    ],
    [
      'Historical Buffett interest-rate anecdote with 2022 Fed hike recap (Google News Macro)',
      {
        source: 'google_news_macro',
        title: '沃伦·巴菲特将利率与重力进行比较。美联储加息 7 次，伯克希尔哈撒韦股票 2022 年仍上涨。 - 环球邮报',
        content: '原始标题: Warren Buffett Compared Interest Rates to Gravity. Berkshire Hathaway Stock Still Rose in 2022 as the Fed Hiked 7 Times. - The Globe and Mail',
        market: 'macro',
      },
    ],
    [
      'Standalone multi-hike historical cycle summary without a live rate decision',
      {
        source: 'cnbc',
        title: '回顾美联储加息 7 次的周期经验，价值股如何应对高利率环境',
        content: '原始标题: Lessons from when the Fed hiked 7 times during the tightening cycle',
        market: 'macro',
      },
    ],
    [
      'Consumer TV rental price list mentioning Google TV',
      {
        source: 'yahoo_finance_us',
        title: '2027 年孟买电视租赁价目表：Rentomojo 的 32 英寸 LED 每月 458 卢比起，Smart LED 每月 685 卢比，Google TV 748 卢比，55 英寸三星超高清每月 2,939 卢比',
        url: 'https://finance.yahoo.com/real-estate/articles/mumbai-tv-rental-price-list-224200226.html',
        market: 'us',
        symbols: ['GOOGL'],
      },
    ],
    [
      'NBA player injury game-absence headline (Reuters)',
      {
        source: 'reuters',
        title: '湖人队的卢卡·东契奇（四人组）将缺席圣诞对阵 76 人队的比赛',
        content: "原始标题: Lakers' Luka Doncic (quad) to miss Christmas game vs. 76ers",
        market: 'macro',
      },
    ],
    [
      'Sell-side broker upside commentary (Wedbush on Nvidia 2027 upside)',
      {
        source: 'yahoo_finance_us',
        title: 'Wedbush 称 SpaceX 芯片扩建将推动 Nvidia 2027 年业绩增长',
        content: "SpaceX (SPCX) could deliver substantial 2027 upside for Nvidia (NVDA)\n\n原始标题: SpaceX Chip Buildout to Drive Nvidia's 2027 Upside, Wedbush Says",
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Sell-side broker trailing attribution upside commentary (English only)',
      {
        source: 'yahoo_finance_us',
        title: "SpaceX Chip Buildout to Drive Nvidia's 2027 Upside, Wedbush Says",
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Chinese brokerage forward upside commentary (高盛称...将提振...业绩增长)',
      {
        source: 'wallstreetcn',
        title: '高盛称 AI 资本开支将提振台积电 2027 年营收增长',
        market: 'us',
      },
    ],
    [
      'HK market close wrap with routine index move and small-cap >5% movers in later comma clauses',
      {
        source: 'wallstreetcn',
        title: '港股收盘，恒生科技指数收涨2.53%，恒生指数收涨0.95%，迅策涨超42%，MINIMAX涨超13%，小鹏集团涨超13%。',
        market: 'hk',
      },
    ],
    [
      'US pre-market index wrap with small-cap >5% mover in separate comma clause',
      {
        source: 'wallstreetcn',
        title: '美股盘前，纳指期货涨0.4%，标普500指数涨0.2%，某小盘股涨超18%。',
        market: 'us',
      },
    ],
    [
      'Translated Bloomberg podcast episode with trailing podcast marker',
      {
        source: 'bloomberg',
        title: '奇怪的事情：图兹谈 20 年后的破坏工资（播客）',
        market: 'us',
      },
    ],
    [
      'Yahoo Finance syndicated Motley Fool credit-rating clickbait explainer',
      {
        source: 'yahoo_finance_us',
        title: '标准普尔全球刚刚降低了英伟达的信用评级。这对 NVDA 股票实际上意味着什么',
        content: 'S&P Global’s downgrade of Nvidia to an AA- rating raises fresh questions about governance and regulatory risks. What should investors do?\n\n原始标题: S&P Global Just Lowered Nvidia\'s Credit Rating. What It Actually Means for NVDA Stock',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Google News CNBC section hub stub',
      {
        source: 'cnbc',
        title: '购物',
        content: 'Shopify &nbsp;&nbsp; CNBC',
        market: 'us',
      },
    ],
    [
      'Reuters non-financial landslide CCTV footage',
      {
        source: 'reuters',
        title: '闭路电视录像显示印度尼西亚圣诞节发生山体滑坡',
        content: 'CCTV footage shows Christmas Day landslide in Indonesia &nbsp;&nbsp; Reuters',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine trading halts, concrete quarterly earnings reactions, G5 decisions, and >=$1B contracts', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '君亭酒店：控股股东吴启元正在筹划公司控制权变更相关事宜，可能导致公司控股股东及实际控制人发生变更。公司股票自2026年12月21日开市起停牌，预计停牌时间不超过2个交易日。',
          market: 'a',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: '尽管Q3利润同比下滑12%，亚马逊股价仍大涨8%',
          content: '原始标题: Amazon shares surge 8% despite Q3 profit drop',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'google_news_macro',
          title: '英国央行暂停利率，欧洲央行加息，为美联储可能出现的政策分歧敞开大门',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '宁德时代：签订锂电设备采购合同，金额120亿元，预计对2027年经营业绩产生积极影响',
          market: 'a',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: '美联储今日宣布加息25个基点，为本轮累计加息3次后的最新政策决定',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'bloomberg',
          title: 'Berkshire Hathaway announces $5B acquisition of industrial supplier',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'scmp',
          title: '人工智能药物发现推动扩张报道，金斯瑞股价在香港飙升 13%',
          market: 'hk',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '港股收盘，恒生指数大跌5.8%',
          market: 'hk',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });

  it('skips synthetic paper-bt, paper-backtest, and test_user subscribers during news broadcasts', async () => {
    const syntheticUsers: User[] = [
      { ...testUser, id: 'user-paper-bt', discordUserId: 'paper-bt-weekly-momentum-reserve', notificationChannels: ['discord'] },
      { ...testUser, id: 'user-paper-backtest', discordUserId: 'paper-backtest-fib-pullback', notificationChannels: ['discord'] },
      { ...testUser, id: 'user-test', discordUserId: 'test_user_123', notificationChannels: ['discord'] },
    ];
    jest.mocked(getAllUsers).mockResolvedValue([...syntheticUsers, testUser]);

    await pushRawNewsToSubscribers(makeNews({
      source: 'reuters',
      title: 'Fed cuts interest rates by 25 bps',
      market: 'macro',
    }));

    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
    expect(notificationRegistry.dispatch).toHaveBeenCalledWith(testUser, expect.any(Object), expect.any(Object));

    jest.mocked(notificationRegistry.dispatch).mockClear();

    await pushVipBreakingNewsToSubscribers(makeNews({
      source: 'vip_social',
      title: 'Powell announces emergency 50 bps rate cut',
      market: 'macro',
    }));

    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
    expect(notificationRegistry.dispatch).toHaveBeenCalledWith(testUser, expect.any(Object), expect.any(Object));
  });
});

describe('Mega-cap store and service network expansion push guard', () => {
  it.each([
    '宁德时代：宁家服务24城同步开业，累计完成180城签约',
    '小米宣布累计签约300家门店',
    '比亚迪完成首批服务网点签约',
    '华为体验店开业，启动新一轮城市签约',
    '宁德时代宣布完成首批换电站签约',
    '宁德时代：宁家服务累计完成180城签约',
    '小米宣布累计签约50城',
    '比亚迪启动百城签约活动',
    '小米宣布签订首批门店加盟合同，金额1.24亿元',
  ])('blocks routine expansion PR: %s', async title => {
    const item = makeNews({ source: 'wallstreetcn', market: 'a', title });
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(item);
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    '宁德时代宣布签署100亿元动力电池供应合同',
    '宁德时代与特斯拉签署长期供货合同',
    '宁德时代完成50亿元股份回购',
    '宁德时代获得换电站设备采购订单',
    '宁德时代换电站开业，同日与特斯拉签署长期供货合同',
    '比亚迪宣布收购海外服务网点',
    '宁德时代宣布完成总额15亿美元的换电站项目签约',
    '宁德时代宣布完成100亿元换电站项目签约',
  ])('keeps material corporate events eligible: %s', title => {
    const scored = scoreNewsImportance({ source: 'wallstreetcn', market: 'a', title });
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
  });
});

describe('Retail Blog Punditry, Mid-Sentence Explainers & Forward Crypto Rally Speculation Push Guard', () => {
  const leakedCases: Array<[string, Partial<NewsItem>]> = [
    [
      'Motley Fool retrospective Fed rate-hike essay',
      {
        source: 'yahoo_finance_us',
        title: '特朗普总统选择凯文·沃什来降息。相反，美联储已经两次加息——并且预计还会有两次加息。',
        content: '原始标题: President Trump Picked Kevin Warsh to Cut Interest Rates. Instead, the Fed Has Raised Them Twice — and Sees 2 More Hikes Coming',
        url: 'https://www.fool.com/investing/2026/12/20/president-trump-picked-kevin-warsh-to-cut-interest-rates-instead-the-fed-has-raised-them-twice-and-sees-2-more-hikes-coming/',
        market: 'us',
      },
    ],
    [
      '24/7 Wall St political jawboning referencing Fed rate-hike hawk',
      {
        source: 'yahoo_finance_us',
        title: '特朗普表示他“想”解雇美联储加息鹰派丽莎·库克',
        content: "原始标题: Trump Says He'd Like to Fire Lisa Cook, the Fed's Rate-Hike Hawk",
        url: 'https://247wallst.com/investing/2026/12/19/trump-says-hed-like-to-fire-lisa-cook-the-feds-rate-hike-hawk/',
        market: 'us',
      },
    ],
    [
      'Political firing wish mentioning rate-hike hawk on syndicated wire',
      {
        source: 'yahoo_finance_us',
        title: '特朗普表示他“想”解雇美联储加息鹰派丽莎·库克',
        content: "原始标题: Trump Says He'd Like to Fire Lisa Cook, the Fed's Rate-Hike Hawk",
        url: 'https://finance.yahoo.com/news/trump-says-hed-like-to-fire-lisa-cook-12345.html',
        market: 'us',
      },
    ],
    [
      'Mid-sentence "but here\'s why" explainer clickbait',
      {
        source: 'yahoo_finance_us',
        title: 'Netflix 股价已下跌 45%，交易价格低廉，但这就是为什么需要谨慎的原因',
        content: "原始标题: Netflix Stock Has Fallen 45% and Trades Cheap, But Here's Why Caution Is Warranted",
        url: 'https://www.barchart.com/story/news/9366530/netflix-stock-has-fallen-45-and-trades-cheap-but-heres-why-caution-is-warranted',
        market: 'us',
      },
    ],
    [
      'Forward-looking crypto chart prediction ("flashes rare signal ahead of 26% rally")',
      {
        source: 'yahoo_finance_btc',
        title: '比特币在圣诞节上涨 26% 之前发出罕见信号',
        content: '原始标题: Bitcoin Flashes Rare Signal Ahead of 26% Christmas Relief Rally',
        url: 'https://beincrypto.com/bitcoin-cycle-pattern-christmas-relief-rally/',
        market: 'btc',
      },
    ],
    [
      'Class-action settlement claim promo',
      {
        source: 'yahoo_finance_us',
        title: '拥有其中一款 iPhone？索取 Apple 2.5 亿美元的份额',
        content: "原始标题: Own One of These iPhones? Claim Your Share of Apple's $250 Million Settlement",
        market: 'us',
      },
    ],
    [
      'Non-financial football match result',
      {
        source: 'reuters',
        title: '拉菲尼亚梅开二度帮助10人巴萨击败皇家社会并领先11分',
        content: '原始标题: Raphinha brace helps 10-man Barca beat Real Sociedad to go 11 points clear',
        market: 'us',
      },
    ],
  ];

  it.each(leakedCases)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('rejects class-action promos and sports match wraps in ingestion isHighSignalNews', () => {
    expect(isHighSignalNews({
      source: 'yahoo_finance_us',
      title: '拥有其中一款 iPhone？索取 Apple 2.5 亿美元的份额',
      content: "原始标题: Own One of These iPhones? Claim Your Share of Apple's $250 Million Settlement",
    }).pass).toBe(false);
    expect(isHighSignalNews({
      source: 'reuters',
      title: '拉菲尼亚梅开二度帮助10人巴萨击败皇家社会并领先11分',
      content: '原始标题: Raphinha brace helps 10-man Barca beat Real Sociedad to go 11 points clear',
    }).pass).toBe(false);
  });

  it('still passes real Fed decisions, mega-cap >5% catalysts, and factual Bitcoin >5% moves', () => {
    const validCases: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: '美联储将基准利率上调25个基点，符合市场预期',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'yahoo_finance_us',
          title: '尽管 Lutnick 称走私芯片可能通过“戴尔或 Super Micro 等”包装商进行，但 Super Micro 股价单日飙升 21%',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'coindesk',
          title: 'Bitcoin surges 7.4% to $98,500 after spot ETF inflows top $650 million',
          market: 'btc',
        },
        'crypto_shock',
      ],
    ];

    for (const [item, expectedCategory] of validCases) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Syndicated Retail Blog & Weekly/Annual Cumulative Recap Guard', () => {
  const syndicatedAndRecapLeaks: Array<[string, Partial<NewsItem>]> = [
    [
      'TIKR blog weekly surge recap (Super Micro +21% in a week)',
      {
        source: 'yahoo_finance_us',
        title: '尽管 Lutnick 称走私芯片可能通过“戴尔或 Super Micro 等”包装商进行，但 Super Micro 股价一周内飙升 21%',
        content: 'Key Takeaways\n\nSuper Micro stock gained 21% in the past week.\n\n原始标题: Super Micro Soars 21% in a Week Even as Lutnick Says Smuggled Chips Likely Went Through Packagers Like Dell or Super Micro',
        url: 'https://www.tikr.com/blog/super-micro-soars-21-in-a-week-even-as-lutnick-says-smuggled-chips-likely-went-through-packagers-like-dell-or-super-micro?ref=yahoofinance',
        market: 'us',
      },
    ],
    [
      'TIKR blog weekly analyst wrap (Reddit +14% in a week)',
      {
        source: 'yahoo_finance_us',
        title: 'B. Riley 表示，Reddit 的更新“平息”了 Google 交易猜测，一周内飙升 14%',
        content: 'Key Takeaways\n\nReddit stock rose 14% in the past week.\n\n原始标题: Reddit Soars 14% in a Week as Its Update “Puts to Rest” Google Deal Speculation, Per B. Riley',
        url: 'https://www.tikr.com/blog/reddit-soars-14-in-a-week-as-its-update-puts-to-rest-google-deal-speculation-per-b-riley?ref=yahoofinance',
        market: 'us',
      },
    ],
    [
      'TIKR blog Tesla used-car commentary mentioning falling deliveries',
      {
        source: 'yahoo_finance_us',
        title: '马斯克：搭载 AI4 的二手 Model S 或 X “最终将超过原价”特斯拉交付量下降需要这样做',
        content: '原始标题: Musk: Used Model S or X With AI4 Will Ultimately Exceed Their Original Price. Tesla\'s Falling Deliveries Need That.',
        url: 'https://www.tikr.com/blog/musk-used-model-s-or-x-with-ai4-will-ultimately-exceed-their-original-price-teslas-falling-deliveries-need-that?ref=yahoofinance',
        market: 'us',
      },
    ],
    [
      'TIKR blog YTD return hook (Chevron +28.7% in 2026)',
      {
        source: 'yahoo_finance_us',
        title: '雪佛龙 2026 年股价上涨 28.7%。德克萨斯州刚刚清理了其 2.67 吉瓦的微软发电厂',
        content: '原始标题: Chevron Is Up 28.7% in 2026. Texas Just Cleared Its 2.67-Gigawatt Microsoft Power Plant.',
        url: 'https://www.tikr.com/blog/chevron-is-up-28-7-in-2026-texas-just-cleared-its-2-67-gigawatt-microsoft-power-plant?ref=yahoofinance',
        market: 'us',
      },
    ],
    [
      'Stocktwits weekly multi-stock voices roundup',
      {
        source: 'yahoo_finance_us',
        title: '霍华德·卢特尼克 (Howard Lutnick) 盘问 Nvidia 在中国的芯片销售情况，贾西 (Jassy) 警告纽约退出，马斯克本周规划了 Grok 的下一代车型：Mag 7 Voices',
        content: '原始标题: Howard Lutnick Grilled Over Nvidia China Chip Sales, Jassy Warns of NYC Exit, Musk Maps Out Grok\'s Next Models: Mag 7 Voices This Week',
        url: 'https://stocktwits.com/news-articles/markets/equity/howard-lutnick-grilled-over-nvidia-china-chip-sales/cNdIMtaRad4',
        market: 'us',
      },
    ],
    [
      'Trefis retrospective jump-fade blog',
      {
        source: 'yahoo_finance_us',
        title: 'Nvidia 周四上涨 12%。过去的一半跳跃已褪色',
        content: '原始标题: Nvidia Stock Jumped 12% Thursday — 8 Of Its Last 16 Big Jumps Were Gone Within A Month',
        url: 'https://www.trefis.com/stock/nvda/articles/636161/nvidia-stock-jumped-12-thursday-8-of-its-last-16-big-jumps-were-gone-within-a-month/2026-12-18?.tsrc=rss',
        market: 'us',
      },
    ],
    [
      'Weekly cumulative price recap from non-blog URL',
      {
        source: 'yahoo_finance_us',
        title: 'Super Micro 股价一周内飙升 21%',
        content: '原始标题: Super Micro Soars 21% in a Week',
        url: 'https://finance.yahoo.com/news/super-micro-soars-21-in-a-week-123456.html',
        market: 'us',
      },
    ],
    [
      'Annual worst-year crypto wrap from non-blog URL',
      {
        source: 'yahoo_finance_btc',
        title: '2026 年是加密货币自 FTX 以来最糟糕的一年：比特币下跌 47%',
        content: '原始标题: 2026 Was Crypto\'s Worst Year Since FTX: Bitcoin Down 47%',
        url: 'https://www.thestreet.com/crypto/investing/2026-was-cryptos-worst-year-since-ftx-bitcoin-down-47?.tsrc=rss',
        market: 'btc',
      },
    ],
  ];

  it.each(syndicatedAndRecapLeaks)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows single-session >=5% mega-cap moves and institutional catalysts', () => {
    const genuine = [
      {
        source: 'reuters',
        title: '美光科技单日股价暴跌 10.18%，受内存价格指引下调拖累',
        content: '原始标题: Micron shares plunge 10.18% after weaker memory guidance',
        url: 'https://www.reuters.com/technology/micron-shares-plunge-2026-12-18/',
        market: 'us' as const,
      },
      {
        source: 'bloomberg',
        title: '美联储宣布紧急降息50个基点以稳定金融市场',
        content: '原始标题: Federal Reserve announces emergency 50 bps interest rate cut',
        url: 'https://www.bloomberg.com/news/articles/2026-12-20/fed-emergency-rate-cut',
        market: 'macro' as const,
      },
    ];

    for (const item of genuine) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Market Wraps, Chart Columns, Concessive Sales & Executive Approval Push Guards', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Alphabet EU tax article with concessive background sales figure (CN)',
      {
        source: 'reuters',
        title: '尽管欧洲销售额达 1000 亿美元，Alphabet 在爱尔兰境外仍缴纳 3.62 亿美元欧盟税',
        market: 'us',
      },
    ],
    [
      'Alphabet EU tax article with concessive background sales figure (EN)',
      {
        source: 'reuters',
        title: 'Alphabet pays $362M EU tax outside Ireland despite $100 billion European sales',
        market: 'us',
      },
    ],
    [
      'Bloomberg weekend Charting the Global Economy column (CN)',
      {
        source: 'bloomberg',
        title: '绘制全球经济图：欧洲央行、日本央行加息',
        market: 'macro',
      },
    ],
    [
      'Bloomberg weekend Charting the Global Economy column (EN)',
      {
        source: 'google_news_macro',
        title: '绘制全球经济图：欧洲央行、日本央行加息 - 彭博社',
        content: '原始标题: Charting the Global Economy: ECB, BOJ Raise Interest Rate - Bloomberg',
        market: 'macro',
      },
    ],
    [
      'Bloomberg World Economy Latest weekend roundup',
      {
        source: 'bloomberg',
        title: '世界经济最新动态：欧洲央行、日本央行年底加息',
        content: '原始标题: World Economy Latest: ECB, BOJ Deliver Yearend Interest-Rate Hikes',
        market: 'macro',
      },
    ],
    [
      'CNBC pundit Fed-speak summary (Steve Liesman)',
      {
        source: 'cnbc',
        title: '史蒂夫·里斯曼（Steve Liesman）表示，美联储本周的大部分讲话都指向加息',
        market: 'macro',
      },
    ],
    [
      'Weekly cumulative US semiconductor sector wrap',
      {
        source: 'wallstreetcn',
        title: '本周，美股费城半导体指数累涨10.8%，存储芯片指数涨9.2%，光通信网络指数涨15.5%，半导体设备指数涨10.4%，科技股七巨头指数涨4.3%、超大市值科技股指数涨7.2%。标普累涨约3.3%，道指涨1.2%，纳斯达克100指数涨5.5%。',
        market: 'us',
      },
    ],
    [
      'Daily index close wrap with constituent breakdown and weekly gain',
      {
        source: 'wallstreetcn',
        title: '纳斯达克金龙中国指数初步收涨0.6%，本周累跌0.7%。热门中概股里，小鹏初步收涨6.4%，蔚来涨5.5%，理想涨2.7%，阿里巴巴涨0.3%，腾讯涨0.2%，日月光半导体跌1%。',
        market: 'us',
      },
    ],
    [
      'Daily semiconductor index close wrap with weekly cumulative move and single-constituent drop',
      {
        source: 'wallstreetcn',
        title: '美股标普500半导体及其设备指数收涨0.59%，报8976.49点，本周累计上涨10.92%，12月17日显著高开。 周五当天，成分股德州仪器收涨3.1%，思佳讯涨2.96%，英伟达涨2.5%表现第三，泰瑞达跌3.81%跌幅第二大，美光科技跌6.22%。',
        market: 'us',
      },
    ],
    [
      'Routine subsidiary executive appointment regulatory approval',
      {
        source: 'wallstreetcn',
        title: '江飚获批担任建信投资总裁',
        market: 'a',
      },
    ],
    [
      'Think-tank baseline next-year GDP growth projection',
      {
        source: 'wallstreetcn',
        title: '中国社科院：基准情形下明年我国GDP增速约为4.5%-4.6%',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to pass genuine drug approvals, official GDP prints, and genuine single-day index shocks', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: 'FDA approves Eli Lilly obesity drug expansion',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '中国三季度GDP同比增长4.8%，高于预期',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '标普500指数涨超2%，道指涨超1%，纳指涨2.8%，纳斯达克100指数涨2.8%，半导体指数涨5.7%。',
          market: 'us',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });

  it('collapses bilingual Fed PCE inflation releases across PBS, WRAL, US News CN, and Yahoo! Finance Canada into 1 push without Canada downgrade', async () => {
    const yahooCanada = {
      source: 'google_news_macro',
      title: "Fed's favored inflation measure shows prices climbed 3.8% last month, above central bank's target - Yahoo! Finance Canada",
      market: 'macro' as const,
    };
    const scoredYahooCanada = scoreNewsImportance(yahooCanada);
    expect(scoredYahooCanada.pushEligible).toBe(true);
    expect(scoredYahooCanada.coreEventCategory).toBe('macro_data');
    expect(scoredYahooCanada.score).toBe(80);

    const variants = [
      yahooCanada,
      {
        source: 'google_news_macro',
        title: "Fed's favored inflation measure shows prices climbed 3.8% last month, above the central bank's target - PBS",
        market: 'macro' as const,
      },
      {
        source: 'google_news_macro',
        title: '美联储青睐的通胀指标显示上个月物价上涨 3.8%，高于央行目标 - WRAL',
        market: 'macro' as const,
      },
      {
        source: 'google_news_macro',
        title: '美联储青睐的通胀指标显示物价上个月上涨 3.8%，高于央行目标 - 美国新闻与世界报道',
        market: 'macro' as const,
      },
    ];

    for (const [idx, variant] of variants.entries()) {
      await pushRawNewsToSubscribers(makeNews({ id: `pce-${idx}`, ...variant }));
    }
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
  });
});

describe('Macro Scenario Forecasts, Corporate Tax Filings, Crypto Signal Clickbait, and Retrospective Rout Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Think-tank baseline scenario GDP forecast (CN)',
      {
        source: 'wallstreetcn',
        title: '中国社科院：基准情形下明年我国GDP增速约为4.5%-4.6%',
        market: 'macro',
      },
    ],
    [
      'Baseline scenario next-year GDP projection (EN)',
      {
        source: 'reuters',
        title: 'Think tank sees baseline scenario for next year GDP growth around 4.5%',
        market: 'macro',
      },
    ],
    [
      'Mega-cap routine tax filing with concessive sales figure (CN + EN)',
      {
        source: 'reuters',
        title: '尽管欧洲销售额达 1000 亿美元，Alphabet 在爱尔兰境外仍缴纳 3.62 亿美元欧盟税',
        content: 'Alphabet pays $362 million in EU tax outside Ireland despite $100 billion in European sales   Reuters',
        market: 'us',
        symbols: ['GOOGL'],
      },
    ],
    [
      'Crypto chart-pattern clickbait referencing historical 26% rally',
      {
        source: 'yahoo_finance_btc',
        title: '比特币在圣诞节上涨 26% 之前发出罕见信号',
        content: '原始标题: Bitcoin is Flashing a Rare Signal That Preceded a 26% Christmas Rally',
        url: 'https://beincrypto.com/bitcoin-cycle-pattern-christmas-relief-rally/',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
    [
      'Retrospective market-rout commentary (Bloomberg CN + EN)',
      {
        source: 'bloomberg',
        title: '市场暴跌 20% 后，华尔街对中国股市的押注出现了偏差',
        content: '原始标题: Wall Street’s China Stock Bets Go Awry After 20% Market Rout',
        market: 'us',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine GDP data prints, mega-cap earnings, and live >=5% crypto/equity moves', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '中国三季度GDP同比增长4.8%，高于预期4.6%',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'reuters',
          title: 'Alphabet Q4 revenue beats estimates at $100 billion, EPS tops consensus',
          market: 'us',
          symbols: ['GOOGL'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'coindesk',
          title: 'Bitcoin surges 7.4% above $105,000 after spot ETF inflow record',
          market: 'btc',
          symbols: ['BTC'],
        },
        'crypto_shock',
      ],
      [
        {
          source: 'bloomberg',
          title: '纳斯达克100指数暴跌 5.2%，科技股重挫',
          market: 'us',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Geopolitical Energy Chokepoint & Infrastructure Attack Push Gate', () => {
  const genuineEnergyShocks: Array<[string, Partial<NewsItem>]> = [
    [
      'Strait of Hormuz tanker explosions (wallstreetcn)',
      {
        source: 'wallstreetcn',
        title: '伊朗称霍尔木兹海峡附近海域发生两起油轮爆炸事件',
        market: 'macro',
      },
    ],
    [
      'Houthi attacks on Saudi gas company, port, and oil pumping stations (wallstreetcn)',
      {
        source: 'wallstreetcn',
        title: '也门胡塞武装称袭击沙特天然气公司、港口及输油泵站',
        market: 'macro',
      },
    ],
    [
      'Oil tanker hits mine and catches fire east of Strait of Hormuz (wallstreetcn)',
      {
        source: 'wallstreetcn',
        title: '伊朗称一艘油轮在霍尔木兹海峡以东触雷起火',
        market: 'macro',
      },
    ],
    [
      'English Strait of Hormuz tanker explosions (bloomberg)',
      {
        source: 'bloomberg',
        title: 'Two oil tankers explode near Strait of Hormuz, Iran says',
        market: 'macro',
      },
    ],
    [
      'English Red Sea Houthi tanker strike (reuters)',
      {
        source: 'reuters',
        title: 'Houthi missile strike hits oil tanker in Red Sea, setting vessel ablaze',
        market: 'macro',
      },
    ],
  ];

  it.each(genuineEnergyShocks)('scores %s as critical geopolitics_trade and allows push', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('geopolitics_trade');
    expect(scored.tier).toBe('critical');
    expect(scored.score).toBeGreaterThanOrEqual(90);
    expect(priorityNews(item)).toEqual({ pass: true, category: 'macro' });

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
  });

  it('does not promote routine commercial tanker orders or refinery maintenance', () => {
    const mundaneItems: Array<Partial<NewsItem>> = [
      {
        source: 'reuters',
        title: 'Shipping firm announces order for two new oil tankers',
        market: 'us',
      },
      {
        source: 'wallstreetcn',
        title: '某炼油厂宣布完成年度例行检修并签署新原油供应协议',
        market: 'macro',
      },
    ];

    for (const item of mundaneItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(false);
      expect(scored.score).toBeLessThan(75);
      expect(priorityNews(item).pass).toBe(false);
    }
  });
});

describe('Local Non-Financial Enforcement, Syndicated Retail Blogs, and Mid-Sentence Explainer Guard', () => {
  const leakedCases: Array<[string, Partial<NewsItem>]> = [
    [
      'Local municipal postal administration investigation into unnamed courier',
      {
        source: 'wallstreetcn',
        title: '青岛邮政管理部门依法对虚假“海外直邮”涉事快递企业立案调查',
        content: '青岛市邮政管理局已依法对其立案调查。（央视）',
        url: 'https://wallstreetcn.com/livenews/3218154',
        market: 'macro',
        symbols: [],
      },
    ],
    [
      'Motley Fool Fed rate-hike op-ed syndicated via Yahoo Finance',
      {
        source: 'yahoo_finance_us',
        title: '特朗普总统选择凯文·沃什来降息。相反，美联储已经两次加息——并且预计还会有两次加息。',
        content: '原始标题: President Trump Picked Kevin Warsh to Cut Interest Rates. Instead, the Fed Has Raised Them Twice -- and Sees 2 More Hikes Coming.',
        url: 'https://www.fool.com/investing/2026/12/20/president-trump-picked-kevin-warsh-to-cut-interest-rates-instead-the-fed-has-raised-them-twice-and-sees-2-more-hikes-coming/',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Motley Fool clickbait teaser on Tesla revenue',
      {
        source: 'yahoo_finance_us',
        title: "Not Robotaxis. Not Energy. The Business Elon Musk Says Will Be 80% of Tesla's Revenue Doesn't Have a Single Paying Customer Yet.",
        url: 'https://www.fool.com/investing/2026/12/18/not-robotaxis-not-energy-the-business-elon-musk-says-will-be-80-of-teslas-revenue-doesnt-have-a-single-paying-customer-yet/?.tsrc=rss',
        market: 'us',
        symbols: ['TSLA'],
      },
    ],
    [
      '24/7 Wall St syndicated commentary on Fed governor',
      {
        source: 'yahoo_finance_us',
        title: '特朗普表示他“想”解雇美联储加息鹰派丽莎·库克',
        url: 'https://247wallst.com/investing/2026/12/19/trump-says-hed-like-to-fire-lisa-cook-the-feds-rate-hike-hawk/',
        market: 'us',
        symbols: [],
      },
    ],
    [
      'Mid-sentence "But Here’s Why" / "但这就是为什么" explainer',
      {
        source: 'yahoo_finance_us',
        title: 'Netflix 股价已下跌 45%，交易价格低廉，但这就是为什么需要谨慎的原因',
        content: '原始标题: Netflix Stock Has Fallen 45% and Trades Cheap, But Here’s Why Caution Is Warranted',
        url: 'https://finance.yahoo.com/news/netflix-stock-caution.html',
        market: 'us',
        symbols: ['NFLX'],
      },
    ],
    [
      'Comma-preceded Chinese "这就是为什么" explainer',
      {
        source: 'marketwatch',
        title: '本周股市的大幅上涨如期而至。这些策略师认为，这就是为什么这种情况可能不会持续下去。',
        content: "原始标题: This week's sharp stock market rally was right on schedule. Here's why it might not last, according to these strategists",
        market: 'us',
      },
    ],
  ];

  it.each(leakedCases)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows CSRC/listed-company investigations and authoritative rate decisions', () => {
    const validInvestigations: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'eastmoney',
          title: '被证监会立案调查 林州重机今日跌停',
          market: 'a',
          symbols: ['002535'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'eastmoney',
          title: 'ST萃华：收到证监会立案调查通知书',
          market: 'a',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'Fed holds rates steady at 5.25%-5.50%',
          market: 'macro',
        },
        'central_bank',
      ],
    ];

    for (const [item, expectedCategory] of validInvestigations) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Hourly Wraps, Valuation Punditry, YTD Moves, and Personal Finance Explainers Guard', () => {
  const leaks: Array<[string, Partial<NewsItem>]> = [
    [
      'WallstreetCN routine hourly A-share market wrap (整点回顾)',
      {
        source: 'wallstreetcn',
        title: '整点回顾：市场早间横盘震荡，三大指数小幅调整，光刻机、光刻胶概念涨幅扩大，彤程新材等多股涨停，量子科技概念回升，雄帝科技盘中涨超10%，个股跌多涨少，沪深京三市超3900股飘绿，开盘一个半小时成交6505亿，较上日此时缩量超900亿。',
        market: 'a',
      },
    ],
    [
      'Valuation punditry referencing past 66% slump (X Energy)',
      {
        source: 'yahoo_finance_us',
        title: 'X Energy (XE) 股价暴跌 66% 后看起来仍然昂贵',
        content: '原始标题: X Energy (XE) Stock Still Looks Expensive After Its 66% Slump',
        market: 'us',
        symbols: ['XE'],
      },
    ],
    [
      'Valuation punditry referencing fair value after 78% run (MP Materials)',
      {
        source: 'yahoo_finance_us',
        title: 'MP Materials (MP) 股价上涨 78%，看起来高于公允价值',
        content: '原始标题: MP Materials (MP) Stock Looks Above Fair Value Following Its 78% Run',
        market: 'us',
        symbols: ['MP'],
      },
    ],
    [
      'YTD stock performance recap paired with CEO message (Nvidia)',
      {
        source: 'yahoo_finance_us',
        title: 'Nvidia 首席执行官黄仁勋 (Jensen Huang) 发出严峻的年终讯息，股价年初至今下跌 24%',
        content: '原始标题: Nvidia CEO Jensen Huang Sends Stark Year-End Message as Stock Sinks 24% YTD',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'This-year crypto stock recap & comparison clickbait (Coinbase)',
      {
        source: 'yahoo_finance_btc',
        title: 'Coinbase 今年下跌 58%，它甚至不是最糟糕的加密股票',
        content: "原始标题: Coinbase is down 58% this year and it's not even the worst crypto stock",
        market: 'btc',
        symbols: ['COIN'],
      },
    ],
    [
      'Personal finance explainer referencing past Fed rate hike',
      {
        source: 'google_news_macro',
        title: '美联储12月9日加息改变你的支付和赚钱方式 - qz.com',
        content: "原始标题: The Fed's Dec. 9 rate hike changes what you pay and earn on money - qz.com",
        market: 'macro',
      },
    ],
  ];

  it.each(leaks)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to pass genuine intraday drops even when secondary YTD context is present', () => {
    const item: Partial<NewsItem> = {
      source: 'yahoo_finance_us',
      title: 'Intel Slides 6% as Congress Sends Sweeping China Chip Curbs to Trump, Cooling a Rally That Has Lifted the Stock 54% This Year',
      market: 'us',
      symbols: ['INTC'],
    };
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.score).toBeGreaterThanOrEqual(75);
  });
});

describe('Reuters SNAPSHOT Open Wraps, Regional Fed Inflation Expectations, and Minor-Economy GDP Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Reuters SNAPSHOT muted Wall St open wrap (CN + EN)',
      {
        source: 'reuters',
        title: '快照 通胀数据公布后，华尔街开盘低迷；人工智能的担忧挥之不去',
        content: 'SNAPSHOT Wall St opens subdued after inflation data; AI worries linger',
        market: 'macro',
      },
    ],
    [
      'Reuters SNAPSHOT muted Wall St open wrap (EN only)',
      {
        source: 'reuters',
        title: 'SNAPSHOT Wall St opens subdued after inflation data; AI worries linger',
        market: 'macro',
      },
    ],
    [
      'Atlanta Fed regional business inflation expectations survey (CN)',
      {
        source: 'seekingalpha',
        title: '亚特兰大联储称12月商业通胀预期稳定在2.5%',
        content: 'December business inflation expectations hold steady at 2.5%, Atlanta Fed says',
        market: 'macro',
      },
    ],
    [
      'Atlanta Fed regional business inflation expectations survey (EN)',
      {
        source: 'seekingalpha',
        title: 'December business inflation expectations hold steady at 2.5%, Atlanta Fed says',
        market: 'macro',
      },
    ],
    [
      'Minor-economy routine monthly GDP print (Canada YoY)',
      {
        source: 'wallstreetcn',
        title: '加拿大10月GDP同比 1.9%，前值 1.3%。',
        market: 'macro',
      },
    ],
    [
      'Minor-economy routine monthly GDP print (Canada MoM)',
      {
        source: 'wallstreetcn',
        title: '加拿大10月GDP环比 0.2%，前值 -0.3%。',
        market: 'macro',
      },
    ],
    [
      'Minor-economy GDP tracking commentary (WSJ Canada)',
      {
        source: 'wsj',
        title: '加拿大 GDP 在 10 月份恢复增长后走弱',
        content: '原始标题: Canada GDP Tracking Weaker After Return to Growth in October',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows major-economy GDP/PCE prints and >=5% SNAPSHOT crash flashes', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '美国三季度实际GDP年化季环比终值 4.3%，预期 4.3%，初值 4.3%。',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '美国11月核心PCE物价指数同比 3.41%，预期 3.3%，前值 3.3%。',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'reuters',
          title: 'SNAPSHOT S&P 500 plunges 6% after U.S. imposes emergency tariffs',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Central-Bank Preview, Scenario Forecast, and Editorial Column Push Guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const speculativeCentralBankItems: Array<[string, Partial<NewsItem>]> = [
    [
      'Barron’s Fed rate-hike preview (CN + EN)',
      {
        source: 'google_news_macro',
        title: "美联储准备 21 年来首次 1 月加息 - Barron's",
        content: "原始标题: The Fed Is Poised for Its First January Rate Hike in 21 Years - Barron's",
        market: 'macro',
      },
    ],
    [
      'FT Monetary Policy Radar editorial BoJ forecast',
      {
        source: 'ft',
        title: '日本央行暂时维持季度加息',
        content: 'Read the BoJ’s December forecast from the FT’s Monetary Policy Radar team\n\n原始标题: Bank of Japan to stick with quarterly rate rises for now',
        market: 'macro',
      },
    ],
    [
      'Kitco conditional FOMC 2027 rate-hike speculation',
      {
        source: 'google_news_macro',
        title: '随着情况的发展，联邦公开市场委员会 (FOMC) 的鸽派取代鹰派，美联储可能在 2027 年上半年加息 75 个基点或保持稳定 - Kitco',
        content: '原始标题: Federal Reserve may hike 75 bps or hold steady in H1 2027 as conditions evolve while doves replace hawks on FOMC - Kitco',
        market: 'macro',
      },
    ],
    [
      'FT central-scenario BoE forecast',
      {
        source: 'ft',
        title: '英格兰银行将于二月份加息，然后在中央情景下暂停',
        content: '原始标题: Bank of England to raise rates in February and then pause in a central scenario',
        market: 'macro',
      },
    ],
  ];

  it.each(speculativeCentralBankItems)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows enacted G5 rate decisions and official hawkish policymaker remarks', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: 'Fed raises interest rates by 25 bps to curb inflation',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '欧洲央行管委Simkus：不认为这是加息周期的终点。进一步紧缩的时机将取决于数据。',
          market: 'macro',
        },
        'central_bank',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Sell-side bank wire quotes', () => {
  it.each([
    ['wallstreetcn', '法国兴业银行新兴市场策略师Brendan McKenna：我们将美国的“精确打击”更多地视为一次地缘政治事件……同时也是拉美各地政治裂痕的加深。'],
    ['reuters', 'Societe Generale emerging-markets strategist Brendan McKenna: We view the U.S. precision strike more as a geopolitical event'],
    ['wallstreetcn', '高盛首席策略师：美军空袭短期内推升油价但难以改变通胀趋势'],
    ['wallstreetcn', '法兴外汇分析师李明指出，美联储降息25个基点的影响有限'],
    ['wallstreetcn', '瑞银宏观主管警告，美军发动空袭将推高油价'],
    ['reuters', 'Barclays chief economist Jane Doe said the Fed cut rates by 25 bps too soon'],
    ['reuters', 'SocGen researcher views the precision strike as a turning point'],
    ['reuters', 'J.P. Morgan U.S. rates analyst Alex J. Lee warns the Fed rate cut will fuel inflation'],
  ])('rejects commentary from %s as speculation: %s', (source, title) => {
    expect(scoreNewsImportance({ source, title })).toMatchObject({ pushEligible: false, rejectReason: 'speculation' });
  });

  it.each([
    ['wallstreetcn', '胡塞武装称实施4次军事行动，打击沙特境内多个目标', 'geopolitics_trade'],
    ['wallstreetcn', '美军对伊朗核设施发动精确打击', 'geopolitics_trade'],
    ['bloomberg', 'Goldman Sachs CEO resigns', 'corporate_catalyst'],
    ['wallstreetcn', '高盛同意支付20亿美元达成监管和解', 'corporate_catalyst'],
    ['bloomberg', 'Goldman Sachs CEO resigns after dispute with chief economist', 'corporate_catalyst'],
    ['bloomberg', 'Goldman Sachs CEO resigns. Analyst Jane Doe sees little impact on trading', 'corporate_catalyst'],
  ])('keeps confirmed events from %s eligible: %s', (source, title, coreEventCategory) => {
    expect(scoreNewsImportance({ source, title })).toMatchObject({ pushEligible: true, coreEventCategory });
  });

  it('does not mistake 兴业银行 for 法国兴业银行', () => {
    const scored = scoreNewsImportance({ source: 'wallstreetcn', title: '兴业银行首席策略师：短期资金面保持平稳' });
    expect(scored.rejectReason).toBe('no_core_catalyst');
  });
});

describe('Bank Strategist Rate Speculation and Barchart Syndicated Clickbait Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'CNBC bank strategist Fed rate-hike speculation (Chinese)',
      {
        source: 'cnbc',
        title: '摩根大通 (J.P. Morgan) 的克里蒂·古普塔 (Kriti Gupta) 表示，美联储可能会在一月甚至三月加息',
        content: "Fed likely hikes in January and maybe March, says J.P. Morgan's Kriti Gupta   CNBC",
        market: 'macro',
      },
    ],
    [
      'CNBC bank strategist Fed rate-hike speculation (English only)',
      {
        source: 'cnbc',
        title: "Fed likely hikes in January and maybe March, says J.P. Morgan's Kriti Gupta",
        market: 'macro',
      },
    ],
    [
      'Barchart syndicated clickbait commentary via Yahoo Finance RSS',
      {
        source: 'yahoo_finance_us',
        title: '亚马逊刚刚签署了为期 20 年的核电协议。它对12个迷你反应堆的赌注更有趣。',
        content:
          "Amazon's 20-year nuclear power deal addresses near-term electricity needs.\n\n原始标题: Amazon Just Signed a 20-Year Nuclear Power Deal. Its Bet on 12 Mini Reactors Is Even More Interesting.",
        url: 'https://www.barchart.com/story/news/9417417/amazon-just-signed-a-20-year-nuclear-power-deal-its-bet-on-12-mini-reactors-is-even-more-interesting',
        market: 'us',
      },
    ],
    [
      'Clickbait follow-up commentary without Barchart URL',
      {
        source: 'yahoo_finance_us',
        title: 'Amazon Just Signed a 20-Year Nuclear Power Deal. Its Bet on 12 Mini Reactors Is Even More Interesting.',
        market: 'us',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine central-bank official remarks and tier-1 corporate deals', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'bloomberg',
          title: '西姆库斯表示，欧洲央行可能不得不进一步加息',
          url: 'https://www.bloomberg.com/news/articles/2026-12-23/ecb-will-probably-have-to-raise-rates-further-simkus-says',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'reuters',
          title: 'Amazon signs $10 billion nuclear power supply deal for AWS data centers',
          url: 'https://www.reuters.com/business/energy/amazon-signs-nuclear-deal-2026-12-24/',
          market: 'us',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Multi-Year Inflation Extremes and Undecided Policy Bill Guard', () => {
  it('promotes VIP and tier1 multi-year inflation high headlines as macro_data', async () => {
    const vipInflationHigh: Partial<NewsItem> = {
      source: 'vip_social',
      title: '[VIP·美联储] 主要通胀指标创三年新高',
      content: 'Key Inflation Measure Hits Three-Year High   WSJ\n\n原始标题: [VIP·美联储] Key Inflation Measure Hits Three-Year High',
      market: 'macro',
      symbols: ['SPY.US', 'GC=F'],
    };
    const vipOnlyZh: Partial<NewsItem> = {
      source: 'vip_social',
      title: '[VIP·美联储] 主要通胀指标创三年新高',
      market: 'macro',
    };
    const reutersInflationHigh: Partial<NewsItem> = {
      source: 'reuters',
      title: 'US inflation gauge rises to three-year high',
      market: 'macro',
    };

    for (const item of [vipInflationHigh, vipOnlyZh, reutersInflationHigh]) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe('macro_data');
      expect(scored.score).toBeGreaterThanOrEqual(75);
      expect(isHighSignalNews(item).pass).toBe(true);
      expect(priorityNews(item).pass).toBe(true);
    }

    await pushVipBreakingNewsToSubscribers(makeNews(vipInflationHigh));
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
  });

  it('still blocks minor-economy multi-year inflation highs without top-tier macro code', () => {
    const minorInflation: Partial<NewsItem> = {
      source: 'reuters',
      title: '墨西哥通胀升至两年来最高水平',
      content: 'Mexico inflation rises to two-year high',
      market: 'macro',
    };
    const scored = scoreNewsImportance(minorInflation);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
  });

  const undecidedPolicyItems: Array<[string, Partial<NewsItem>]> = [
    [
      'CNBC undecided AI chip export bill headline (ZH + EN)',
      {
        source: 'cnbc',
        title: '特朗普是否签署人工智能芯片出口管制法案尚未确定',
        content: 'Trump leaves open whether he’ll sign AI chip export control bill   CNBC',
        market: 'us',
      },
    ],
    [
      'Reuters non-committal "we\'ll see" AI chip export bill headline (ZH + EN)',
      {
        source: 'reuters',
        title: '当被问及是否会签署人工智能芯片出口管制法案时，特朗普表示“我们拭目以待”',
        content: "Trump says 'we'll see' when asked whether he'll sign AI chip export bill",
        market: 'us',
      },
    ],
  ];

  it.each(undecidedPolicyItems)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.rejectReason).toBe('speculation');
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows enacted export-control bill signings', () => {
    const enacted: Partial<NewsItem> = {
      source: 'reuters',
      title: 'Trump signs AI chip export control bill into law',
      market: 'us',
    };
    const scored = scoreNewsImportance(enacted);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('geopolitics_trade');
    expect(scored.score).toBeGreaterThanOrEqual(75);
  });
});

describe('Non-Corporate Acquire Idioms and Pundit Trade-War Commentary Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'FT political/cultural feature containing idiomatic "acquire" (CN + EN original title)',
      {
        source: 'ft',
        title: '民主党获得了“耶稣讲的秘方”',
        content: 'Party’s popularity with Christians comes after decades of ceding the faith’s voters to Republicans\n\n原始标题: Democrats acquire the ‘Jesus-speak secret sauce’',
        market: 'macro',
      },
    ],
    [
      'English idiomatic acquire headline on Tier-1 wire',
      {
        source: 'reuters',
        title: 'Investors acquire a taste for classic luxury collectibles',
        market: 'macro',
      },
    ],
    [
      'Economist Steve Hanke hypothetical trade-war commentary over chip export bill (CN)',
      {
        source: 'yahoo_finance_us',
        title: '“习近平掌握所有牌”：史蒂夫·汉克表示特朗普知道美国“会在芯片出口法案上输掉与中国的贸易战”',
        content: 'Economist Steve Hanke said President Donald Trump‘s fear that signing the chip export bill would set off a large-scale trade war shows that Chinese President Xi',
        market: 'us',
      },
    ],
    [
      'Economist Steve Hanke hypothetical trade-war commentary over chip export bill (EN)',
      {
        source: 'yahoo_finance_us',
        title: '"Xi Holds All The Cards": Economist Steve Hanke Says Trump Knows US Would Lose A Trade War Over Chip Export Bill',
        market: 'us',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to allow genuine corporate acquisitions and official export-policy actions', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: 'Adobe to acquire Figma for $20 billion',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'bloomberg',
          title: 'Sony acquires $1.5 billion minority stake in Bandai Namco',
          market: 'macro',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'US imposes new export controls on advanced AI chips to China',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'vip_social',
          title: '[VIP·特朗普] 中国习近平称唐纳德·特朗普告诉他美国可以向中国出口更多计算芯片 - WETM',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('RSS Original Headline Speculation Fallback & Former-Official Rate Speculation Guard', () => {
  const blockedSpeculationCases: Array<[string, Partial<NewsItem>]> = [
    [
      'Former CEA chair Fed hike speculation with RSS content without 原始标题 prefix',
      {
        source: 'cnbc',
        title: 'CEA前主席贾森·弗曼：美联储一月份加息可能就是他们需要做的',
        content: 'Former CEA chair Jason Furman: A Fed hike in January might be all they need to do &nbsp;&nbsp; CNBC',
        market: 'macro',
      },
    ],
    [
      'Former CEA chair Fed hike speculation (title-only Chinese)',
      {
        source: 'cnbc',
        title: 'CEA前主席贾森·弗曼：美联储一月份加息可能就是他们需要做的',
        market: 'macro',
      },
    ],
    [
      'Bank strategist Fed hike speculation (可能会 / maybe) without 原始标题 prefix',
      {
        source: 'cnbc',
        title: '摩根大通 (J.P. Morgan) 的克里蒂·古普塔 (Kriti Gupta) 表示，美联储可能会在一月甚至三月加息',
        content: 'Fed likely hikes in January and maybe March, says J.P. Morgan\'s Kriti Gupta &nbsp;&nbsp; CNBC',
        market: 'macro',
      },
    ],
    [
      'Bank strategist Fed hike speculation (title-only Chinese 可能会)',
      {
        source: 'cnbc',
        title: '摩根大通 (J.P. Morgan) 的克里蒂·古普塔 (Kriti Gupta) 表示，美联储可能会在一月甚至三月加息',
        market: 'macro',
      },
    ],
    [
      'Pre-open market move citing Fed rate hike bets without 原始标题 prefix',
      {
        source: 'reuters',
        title: '由于美国通胀数据强化美联储加息押注，印度股市可能低开',
        content: 'Indian shares may open lower as US inflation data reinforces Fed rate hike bets &nbsp;&nbsp; Reuters',
        market: 'macro',
      },
    ],
    [
      'Pre-open market move citing Fed rate hike bets (title-only Chinese)',
      {
        source: 'reuters',
        title: '由于美国通胀数据强化美联储加息押注，印度股市可能低开',
        market: 'macro',
      },
    ],
    [
      'Google News anchor RSS original containing might without 原始标题 prefix',
      {
        source: 'google_news_macro',
        title: '分析师称美联储一月加息并非板上钉钉',
        content: '<a href="https://news.google.com/rss/articles/test" target="_blank">Fed might hold rates steady in January, strategist says</a>&nbsp;&nbsp;<font color="#6f6f6f">CNBC</font>',
        market: 'macro',
      },
    ],
  ];

  it.each(blockedSpeculationCases)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('ignores HTML article bodies in RSS fallback and preserves genuine catalysts', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'cointelegraph',
          title: '比特币现货ETF单日净流出7.8亿美元',
          content: '<p style="float:right;"><img src="https://example.com/btc.jpg" /></p><p>Bitcoin spot ETF sees $780 million outflow as traders wonder what might happen next.</p>',
          market: 'btc',
          symbols: ['BTC'],
        },
        'crypto_shock',
      ],
      [
        {
          source: 'seekingalpha',
          title: '俄罗斯禁令生效后，美国计划向欧洲出售 450 亿美元液化天然气 - FT',
          content: 'U.S. plans $45B in LNG sales to Europe after Russian ban kicks in - FT',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: '美联储宣布降息25个基点',
          content: 'FOMC cuts interest rates by 25 bps &nbsp;&nbsp; Reuters',
          market: 'macro',
        },
        'central_bank',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Market Rate-Odds Speculation & Retail Watchlist Listicle Push Gate', () => {
  const leakedCases: Array<[string, Partial<NewsItem>]> = [
    [
      'Market-implied Fed rate hike odds headline with English original',
      {
        source: 'google_news_macro',
        title: '由于通胀和消费者信心减弱，市场加大了美联储再次加息的可能性 - 国际商业时报',
        content:
          '<a href="https://news.google.com/rss/articles/test" target="_blank">Markets raise odds of another Fed rate hike as inflation and consumer confidence weaken</a>&nbsp;&nbsp;<font color="#6f6f6f">International Business Times</font>\n\n原始标题: Markets raise odds of another Fed rate hike as inflation and consumer confidence weaken - International Business Times',
        market: 'macro',
      },
    ],
    [
      'Market-implied Fed rate hike odds headline (Chinese title-only)',
      {
        source: 'google_news_macro',
        title: '由于通胀和消费者信心减弱，市场加大了美联储再次加息的可能性 - 国际商业时报',
        market: 'macro',
      },
    ],
    [
      'Market-implied Fed rate hike odds headline (English title-only)',
      {
        source: 'google_news_macro',
        title: 'Markets raise odds of another Fed rate hike as inflation and consumer confidence weaken',
        market: 'macro',
      },
    ],
    [
      'Retail watchlist stock listicle piggybacking on AI chip export controls (with English original)',
      {
        source: 'yahoo_finance_us',
        title: '新的人工智能芯片出口管制后，散户投资者正在关注3只国防股',
        content:
          'Washington is about to redraw the lines of global tech trade...\n\n原始标题: 3 Defense Stocks Retail Investors Are Watching After New AI Chip Export Controls',
        market: 'us',
        url: 'https://finance.yahoo.com/markets/stocks/articles/3-defense-stocks-retail-investors-221126055.html',
      },
    ],
    [
      'Retail watchlist stock listicle (Chinese title-only)',
      {
        source: 'yahoo_finance_us',
        title: '新的人工智能芯片出口管制后，散户投资者正在关注3只国防股',
        market: 'us',
      },
    ],
    [
      'Retail watchlist stock listicle (English title-only)',
      {
        source: 'yahoo_finance_us',
        title: '3 Defense Stocks Retail Investors Are Watching After New AI Chip Export Controls',
        market: 'us',
      },
    ],
  ];

  it.each(leakedCases)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine policy export-control and central-bank decisions', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'ft',
          title: '唐纳德·特朗普将对中国人工智能芯片实施出口管制',
          content: '原始标题: Donald Trump set to impose export controls on AI chips to China',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '美国总统特朗普：将签署出口管制法案，但部分细节取决于我。',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'reuters',
          title: '美联储宣布加息25个基点',
          content: '原始标题: Fed raises interest rates by 25 bps',
          market: 'macro',
        },
        'central_bank',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Valuation-to-Revenue Comparison Clickbait Guard', () => {
  const valuationNoiseCases: Array<[string, Partial<NewsItem>]> = [
    [
      'Cross-company valuation vs revenue share comparison (EN)',
      {
        source: 'yahoo_finance_us',
        title: 'Anthropic Is Now Worth More Than Meta With 15% of Its Revenue',
        content: 'Anthropic has passed Meta in market value, yet one number says the two companies are nowhere near equals.',
        url: 'https://247wallst.com/investing/2026/12/25/anthropic-is-now-worth-more-than-meta-with-15-of-its-revenue/',
        market: 'us',
        symbols: ['META'],
      },
    ],
    [
      'Cross-company valuation vs revenue share comparison from non-blog wire (EN)',
      {
        source: 'cnbc',
        title: 'OpenAI Is Worth More Than Intel With 20% of Its Revenue',
        market: 'us',
        symbols: ['INTC'],
      },
    ],
    [
      'Cross-company valuation vs revenue share comparison (CN)',
      {
        source: 'yahoo_finance_us',
        title: 'Anthropic 如今估值超过 Meta，但营收仅为后者的 15%',
        market: 'us',
        symbols: ['META'],
      },
    ],
    [
      'Valuation multiple off-high pitch (EN)',
      {
        source: 'yahoo_finance_us',
        title: 'Lam Research Is 59% Off Its High at 15 Times Forward Earnings',
        market: 'us',
        symbols: ['LRCX'],
      },
    ],
    [
      'Valuation multiple record-high pitch (CN)',
      {
        source: 'yahoo_finance_us',
        title: 'Shopify 股价较历史新高低 74 美分，市盈率 109 倍',
        market: 'us',
      },
    ],
    [
      'Standalone revenue-share ratio mentioning mega-cap without worth-more prefix',
      {
        source: 'yahoo_finance_us',
        title: 'Anthropic Surpasses Meta Valuation With Only 15% of Its Revenue',
        market: 'us',
        symbols: ['META'],
      },
    ],
  ];

  it.each(valuationNoiseCases)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine mega-cap earnings releases that mention valuation multiples', () => {
    const earningsRelease: Partial<NewsItem> = {
      source: 'reuters',
      title: 'Nvidia Q4 revenue surges 78% to $39B while trading at 35 times forward earnings',
      market: 'us',
      symbols: ['NVDA'],
    };
    const scored = scoreNewsImportance(earningsRelease);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
    expect(scored.score).toBeGreaterThanOrEqual(75);
  });
});

describe('Comma-grouped CJK Dollar Threshold Parsing in Push Gate', () => {
  it('promotes major crypto hacks and >=$1B corporate deals formatted with comma-grouped 万美元/亿美元', () => {
    const coinbaseHack = scoreNewsImportance({
      source: 'wallstreetcn',
      title: '加密货币交易所Coinbase因存款处理漏洞被盗逾8,000万美元。（CoinDesk）',
      market: 'btc',
    });
    expect(coinbaseHack.pushEligible).toBe(true);
    expect(coinbaseHack.coreEventCategory).toBe('crypto_shock');
    expect(coinbaseHack.tier).toBe('critical');
    expect(coinbaseHack.score).toBeGreaterThanOrEqual(90);

    const commaBillionContract = scoreNewsImportance({
      source: 'reuters',
      title: '某半导体制造商签署价值1,250万美元的补充协议与价值1,500亿美元的晶圆采购合同',
      market: 'us',
    });
    expect(commaBillionContract.pushEligible).toBe(true);
    expect(commaBillionContract.coreEventCategory).toBe('corporate_catalyst');
    expect(commaBillionContract.score).toBeGreaterThanOrEqual(75);

    const commaWanBillionContract = scoreNewsImportance({
      source: 'reuters',
      title: '某云厂商宣布签署100,000万美元长期算力采购合同',
      market: 'us',
    });
    expect(commaWanBillionContract.pushEligible).toBe(true);
    expect(commaWanBillionContract.coreEventCategory).toBe('corporate_catalyst');
  });

  it('keeps sub-threshold comma-grouped crypto thefts and corporate deals below push gate', () => {
    const minorHack = scoreNewsImportance({
      source: 'coindesk',
      title: '某小型DeFi协议因漏洞被盗1,500万美元',
      market: 'btc',
    });
    expect(minorHack.pushEligible).toBe(false);
    expect(minorHack.rejectReason).toBe('no_core_catalyst');

    const minorPrivateDeal = scoreNewsImportance({
      source: 'yahoo_finance_us',
      title: '某生物科技公司完成2,500万美元私募融资并签署合作协议',
      market: 'us',
    });
    expect(minorPrivateDeal.pushEligible).toBe(false);
  });
});

describe('Year-in-Review and Retrospective Listicle Push Guard', () => {
  const retrospectiveItems: Array<[string, Partial<NewsItem>]> = [
    [
      'The Block 2026 biggest crypto stories listicle mentioning $6.3B Binance hack (CN + EN original)',
      {
        source: 'theblock',
        title: '2026 年加密货币的 12 个最大故事：从比特币熊市到 Strategy 的 BTC 销售、代币化股票和价值 63 亿美元的币安黑客事件',
        content: '原始标题: Crypto’s 12 biggest stories of 2026: From bitcoin’s bear market to Strategy’s BTC sales, tokenized stocks and the $6.3 billion Binance hack',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
    [
      'Top 10 market stories of 2026 mentioning Fed rate cuts and tariffs',
      {
        source: 'reuters',
        title: 'Top 10 market stories of 2026: Fed rate cuts, 60% tariffs and Nvidia’s rally',
        market: 'macro',
      },
    ],
    [
      'Year-end roundup summarizing 2026 central bank moves',
      {
        source: 'wallstreetcn',
        title: '年终盘点：2026年美联储降息与美股暴跌时刻回顾',
        market: 'macro',
      },
    ],
    [
      '2026 in review retrospective mentioning $500M ETF outflows',
      {
        source: 'coindesk',
        title: '2026 in review: How $500 million spot Bitcoin ETF outflows reshaped crypto',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
  ];

  it.each(retrospectiveItems)('blocks %s from push alerts and high-signal filter', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.rejectReason).toBe('year_in_review_roundup');
    expect(scored.score).toBeLessThan(75);
    expect(isHighSignalNews(item).pass).toBe(false);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to pass live breaking crypto hacks, ETF shocks, and 2026 macro prints', () => {
    const liveItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'theblock',
          title: 'Binance hit by $150 million exploit as hackers drain hot wallets',
          market: 'btc',
          symbols: ['BTC'],
        },
        'crypto_shock',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '2026年12月中国CPI同比上涨2.1%，高于预期',
          market: 'macro',
        },
        'macro_data',
      ],
    ];

    for (const [item, expectedCategory] of liveItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Bilingual Geopolitical Strike & Ceasefire Semantic Deduplication', () => {
  const kyivMissileVariants: Array<Partial<NewsItem>> = [
    {
      source: 'reuters',
      market: 'us',
      title: '基辅市长称圣诞节停火后该市遭到导弹袭击',
      content: 'Kyiv mayor says city hit by missiles after Christmas ceasefire',
    },
    {
      source: 'bloomberg',
      market: 'macro',
      title: '圣诞节休战后基辅遭受弹道导弹袭击',
      content: 'Kyiv Comes Under Ballistic Missile Attack After Christmas Truce',
    },
    {
      source: 'reuters',
      market: 'us',
      title: 'Kyiv mayor says city hit by missiles after Christmas ceasefire',
    },
    {
      source: 'bloomberg',
      market: 'macro',
      title: 'Kyiv Comes Under Ballistic Missile Attack After Christmas Truce',
    },
  ];

  it('maps English and Chinese Kyiv ceasefire/missile variants to identical canonical tokens and marks them duplicate', () => {
    const firstFp = buildSemanticFingerprint(kyivMissileVariants[0]);
    expect(firstFp.canonicalTokens).toEqual(['ceasefire', 'ukraine', 'war']);

    for (const variant of kyivMissileVariants.slice(1)) {
      const fp = buildSemanticFingerprint(variant);
      expect(fp.canonicalTokens).toEqual(['ceasefire', 'ukraine', 'war']);
      expect(areSemanticallyDuplicate(firstFp, fp)).toBe(true);
    }
  });

  it('pushes only the first geopolitical strike alert across Reuters and Bloomberg variants', async () => {
    await pushRawNewsToSubscribers(makeNews(kyivMissileVariants[0]));
    await pushRawNewsToSubscribers(makeNews(kyivMissileVariants[1]));
    await pushRawNewsToSubscribers(makeNews(kyivMissileVariants[3]));

    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
  });

  it('does not collapse distinct conflict regions or truce-only announcements', () => {
    const kyivStrike = buildSemanticFingerprint(kyivMissileVariants[0]);
    const gazaStrike = buildSemanticFingerprint({
      source: 'reuters',
      market: 'macro',
      title: 'Gaza ceasefire collapses after Israel airstrike',
    });
    const truceOnly = buildSemanticFingerprint({
      source: 'reuters',
      market: 'macro',
      title: 'Ukraine agrees to two-day Christmas ceasefire',
    });

    expect(areSemanticallyDuplicate(kyivStrike, gazaStrike)).toBe(false);
    expect(areSemanticallyDuplicate(kyivStrike, truceOnly)).toBe(false);
  });
});

describe('Peak-Drawdown Moves and Index-Aggregate Earnings Commentary Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Nvidia cumulative drawdown from peak commentary (beincrypto via Yahoo Finance)',
      {
        source: 'yahoo_finance_us',
        title: '英伟达股价较峰值暴跌 41%，吸引了自己的客户',
        content:
          'Nvidia stock faces a new test as Jensen Huang builds AI models that compete with chip buyers OpenAI and Anthropic.\n\n原始标题: Nvidia Takes On Its Own Customers as Stock Plunges 41% From Peak',
        url: 'https://beincrypto.com/nvidia-stock-huang-ai-models-customers/',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Stock drawdown from 52-week/all-time high commentary',
      {
        source: 'yahoo_finance_us',
        title: 'Tesla Shares Fall 28% From All-Time High as Competition Builds',
        market: 'us',
        symbols: ['TSLA'],
      },
    ],
    [
      'Chinese drawdown from historical high commentary',
      {
        source: 'eastmoney',
        title: '阿里巴巴股价自历史高点回落下跌35%，市场关注AI投入节奏',
        market: 'hk',
        symbols: ['9988.HK'],
      },
    ],
    [
      'MarketWatch S&P 500 earnings growth commentary mentioning Nvidia and Micron',
      {
        source: 'marketwatch',
        title: '目前，标普 500 指数的盈利增长主要来自英伟达和美光',
        content:
          'Nvidia and Micron are poised to lift S&P 500 profit growth for one more year. Then come the tough questions.\n\n原始标题: The S&P 500’s earnings growth runs through Nvidia and Micron — for now',
        url: 'https://www.marketwatch.com/story/the-s-p-500s-earnings-growth-runs-through-nvidia-and-micron-for-now-4d483bc0',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Nasdaq index-level profit growth commentary',
      {
        source: 'cnbc',
        title: "Nasdaq's profit growth slows even as Microsoft expands cloud margin",
        market: 'us',
        symbols: ['MSFT'],
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine single-session >=5% moves and corporate earnings releases', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: 'Nvidia shares plunge 9.5% after export rules tighten',
          market: 'us',
          symbols: ['NVDA'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'Nvidia reports Q4 earnings beat as data center revenue jumps 78%',
          market: 'us',
          symbols: ['NVDA'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Analyst Sales Projections and Retail Blog Cheerleading Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'TIKR blog Truist Google TPU sales projection (translated ZH)',
      {
        source: 'yahoo_finance_us',
        title: 'Truist 预计 Google 的外部 TPU 销售额将达到“约 120 至 1300 亿美元”。这对 Alphabet 来说是个好消息',
        url: 'https://www.tikr.com/blog/truist-sees-googles-outside-tpu-sales-going-to-about-120-130-billion-thats-great-news-for-alphabet?ref=yahoofinance&tlnk=yf-261226-cg39j2r4',
        market: 'us',
        symbols: ['GOOGL'],
      },
    ],
    [
      'TIKR blog Truist Google TPU sales projection (EN original)',
      {
        source: 'yahoo_finance_us',
        title: "Truist Sees Google's Outside TPU Sales Going to About $120-130 Billion. That's Great News for Alphabet",
        url: 'https://www.tikr.com/blog/truist-sees-googles-outside-tpu-sales-going-to-about-120-130-billion-thats-great-news-for-alphabet',
        market: 'us',
        symbols: ['GOOGL'],
      },
    ],
    [
      'Broker revenue projection without cheerleading tail (EN)',
      {
        source: 'yahoo_finance_us',
        title: 'Morgan Stanley Sees Nvidia AI Revenue Reaching $200 Billion',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Broker sales projection without cheerleading tail (ZH)',
      {
        source: 'eastmoney',
        title: '高盛预计英伟达明年数据中心销售额将达到2000亿美元',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Broker market cap projection',
      {
        source: 'cnbc',
        title: 'Wedbush forecasts Apple market cap hitting $5 trillion',
        market: 'us',
        symbols: ['AAPL'],
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(scored.rejectReason).toBe('speculation');
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine corporate earnings reports, company guidance, and broker own earnings', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: 'Nvidia expects Q4 revenue of $37.5 billion as AI chip demand stays strong',
          market: 'us',
          symbols: ['NVDA'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'Goldman Sachs reports Q4 revenue of $13.8 billion, beating estimates',
          market: 'us',
          symbols: ['GS'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'bloomberg',
          title: '台积电公布第四季度营收300亿美元，净利润同比增长42%',
          market: 'us',
          symbols: ['TSM'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Non-Financial Disaster and Entertainment Feature Push Guard', () => {
  it.each<[string, Partial<NewsItem>]>([
    [
      'Kashmir avalanche/boulder casualties',
      {
        source: 'reuters',
        title: '印度克什米尔大雪过后发生雪崩、落石造成七人死亡',
        content: 'Avalanche, falling boulder kill seven in Indian Kashmir after heavy snowfall',
        market: 'us',
      },
    ],
    [
      'Ecuador rain landslide casualties',
      {
        source: 'cnbc',
        title: '厄瓜多尔暴雨引发山体滑坡已造成17人死亡',
        content: 'Ecuador landslides triggered by heavy rains kill 17',
        market: 'us',
      },
    ],
    [
      'SCMP reality-TV / microdrama entertainment feature',
      {
        source: 'scmp',
        title: 'AI能否颠覆真人秀？中国引领潮流，微剧吸引全球观众',
        content: 'Can AI topple live-action? China leads trend as microdramas captivate global audiences',
        market: 'macro',
      },
    ],
  ])('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows disaster alerts that halt major energy/commodity or mega-cap output', () => {
    const refineryHalt = scoreNewsImportance({
      source: 'bloomberg',
      title: '厄瓜多尔国家石油公司在厄尔尼诺引发洪水后暂停主要炼油厂生产',
      content: 'Petroecuador Halts Output at Key Refinery After El Niño Floods',
      market: 'macro',
    });
    expect(refineryHalt.rejectReason).not.toBe('non_financial_incident');

    const megaCapFabHalt = scoreNewsImportance({
      source: 'reuters',
      title: '台积电因地震暂停晶圆厂生产，股价大跌6%',
      content: 'TSMC halts fab output after earthquake as shares drop 6%',
      market: 'us',
    });
    expect(megaCapFabHalt.pushEligible).toBe(true);
    expect(megaCapFabHalt.coreEventCategory).toBe('corporate_catalyst');
    expect(megaCapFabHalt.score).toBeGreaterThanOrEqual(75);
  });
});

describe('Major Price-Move Subject Guard (Non-Equity Plunge/Surge Leaks)', () => {
  const nonEquityMoves: Array<[string, Partial<NewsItem>]> = [
    [
      'Consumer lab-grown diamond price plunge report',
      {
        source: 'wallstreetcn',
        title: '报告：培育钻石价格暴跌30%，准新娘们盯上5000美元以内的五克拉钻戒',
        content: '随着三克拉培育钻石（实验室合成钻石）的价格在过去一年里暴跌30%，准新娘们正把目光投向如今5000美元以内就能拿下的五克拉大钻戒。',
        market: 'macro',
        symbols: ['GOOGL'],
      },
    ],
    [
      'Analyst component/PC price surge commentary',
      {
        source: 'wallstreetcn',
        title: '高盛：今年存储芯片价格暴涨300%，明年电脑价格再涨10%',
        market: 'macro',
      },
    ],
    [
      'Minor altcoin bridge token plunge without $20M hack threshold',
      {
        source: 'cointelegraph',
        title: 'TAC 桥遭遇 2026 年第三次安全漏洞，代币暴跌 88%',
        market: 'btc',
      },
    ],
    [
      'Mixed-clause sub-1% index move paired with small-cap CN surge verb',
      {
        source: 'google_news',
        title: '资金转向人工智能硬件和大型模型，恒生指数收跌0.38%；智浦单日暴涨7.7% - BigGo Finance',
        market: 'hk',
      },
    ],
  ];

  it.each(nonEquityMoves)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to allow genuine equity, index, and Bitcoin >=5% moves', () => {
    const genuineMoves: Array<[Partial<NewsItem>, string]> = [
      [{ source: 'wallstreetcn', title: '英伟达股价暴涨7.2%，市值突破新高', market: 'us', symbols: ['NVDA.US'] }, 'corporate_catalyst'],
      [{ source: 'wallstreetcn', title: '恒生科技指数暴涨5.4%', market: 'hk' }, 'corporate_catalyst'],
      [{ source: 'reuters', title: '比特币暴跌 8%，跌破关键支撑位', market: 'btc', symbols: ['BTC'] }, 'crypto_shock'],
    ];

    for (const [item, expectedCategory] of genuineMoves) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
      expect(priorityNews(item).pass).toBe(true);
    }
  });
});

describe('Anonymous Research Trackers, Session Bulletins, and Delisting Boilerplate Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Anonymous agency industry foundry revenue tracker',
      {
        source: 'wallstreetcn',
        title: '机构：2026年第三季度晶圆代工2.0营收达1090亿美元',
        market: 'macro',
      },
    ],
    [
      'Industry aggregate semiconductor revenue report without company subject',
      {
        source: 'reuters',
        title: 'Global semiconductor revenue reached $180 billion in Q3',
        market: 'us',
      },
    ],
    [
      'Traditional Chinese full-session HK market wrap bulletin',
      {
        source: 'yahoo_finance_hk',
        title: '《全日速報》恆指跌313點; 恆生科技指數跌126點 小米集團跌逾5% 阿里巴巴跌逾3% 中遠海運港口、江蘇寧滬高速、招商局港口、中遠海控創新高 成交暢旺',
        market: 'hk',
      },
    ],
    [
      'Supreme Court guiding-case judicial release mentioning listed-company delisting',
      {
        source: 'wallstreetcn',
        title: '涉非法经营犯罪、上市公司退市等，最高法发布指导性案例',
        market: 'a',
      },
    ],
    [
      'Routine A-share delisting alert boilerplate (再度拉响退市警报)',
      {
        source: 'eastmoney',
        title: '601005，再度拉响退市警报',
        market: 'a',
      },
    ],
    [
      'Routine A-share face-value delisting risk warning interval',
      {
        source: 'eastmoney',
        title: 'ST合力泰股价首次跌破1元 踏入面值退市风险预警区间',
        market: 'a',
      },
    ],
    [
      'Routine A-share company delisting risk reminder (公司提示退市风险)',
      {
        source: 'eastmoney',
        title: '“公考第一股”中公教育已三连跌停 公司提示退市风险',
        market: 'a',
      },
    ],
    [
      'Routine *ST trading-class delisting warning',
      {
        source: 'eastmoney',
        title: '多重退市风险高悬 *ST赛为拉响双重交易类退市“警报”',
        market: 'a',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine mega-cap foundry earnings and actual exchange delisting decisions', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '台积电第三季度营收达331亿美元，同比增长39%超预期',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '某公司：收到上交所关于公司股票终止上市的决定，公司股票将被强制退市并摘牌',
          market: 'a',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
      expect(priorityNews(item).pass).toBe(true);
    }
  });
});

describe('Rolling Quota Window & Critical/Standard Isolation', () => {
  it('uses rolling 1h/24h windows across UTC midnight without resetting early or locking all day', async () => {
    const baseMs = Date.parse('2026-12-23T23:30:00.000Z');
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => baseMs);

    try {
      // Push 3 standard alerts at 23:30Z
      const hour1Standards = [
        makeNews({ source: 'google_news', title: 'Apple shares jump 6% after product demand surge', market: 'us', symbols: ['AAPL.US'] }),
        makeNews({ source: 'google_news', title: 'FDA approves new treatment for cancer therapy', market: 'us', symbols: ['PFE.US'] }),
        makeNews({ source: 'google_news', title: 'Company files for bankruptcy after debt default', market: 'us', symbols: ['XYZ.US'] }),
      ];
      for (const item of hour1Standards) {
        await pushRawNewsToSubscribers(item);
      }
      expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(3);

      // Crossing UTC midnight (31m later at 00:01Z) must NOT reset the rolling 1h bucket
      nowSpy.mockImplementation(() => baseMs + 31 * 60 * 1000);
      await pushRawNewsToSubscribers(makeNews({
        source: 'google_news',
        title: 'GameStop 申请发行 6 亿股新股',
        market: 'us',
        symbols: ['GME.US'],
      }));
      expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(3);

      // Once 61m have elapsed (00:31Z), the 1h rolling window frees standard slots again
      nowSpy.mockImplementation(() => baseMs + 61 * 60 * 1000);
      await pushRawNewsToSubscribers(makeNews({
        source: 'google_news',
        title: 'Tesla announces $5 billion share buyback',
        market: 'us',
        symbols: ['TSLA.US'],
      }));
      expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(4);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('prevents critical bursts from starving remaining standard 24h slots and expires old 24h events cleanly', async () => {
    const baseMs = Date.parse('2026-12-23T01:00:00.000Z');
    let nowMs = baseMs;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowMs);

    try {
      // Simulate 8 critical + 6 standard pushes = 14 total across earlier hours
      const seededEvents = [
        ...Array.from({ length: 8 }, (_, idx) => ({ ts: baseMs + idx * 60 * 60 * 1000, critical: true })),
        ...Array.from({ length: 6 }, (_, idx) => ({ ts: baseMs + idx * 60 * 60 * 1000, critical: false })),
      ];
      redisStore.set(`news:push:rate:events:${testUser.id}`, JSON.stringify(seededEvents));

      // Move to 12:00Z (11h later): total 24h = 14, so a 9th critical item is capped at totalDayLimit=14,
      // but standard alerts still have 6 remaining slots (6/12 used) and 0 in the last hour.
      nowMs = Date.parse('2026-12-23T12:00:00.000Z');

      await pushRawNewsToSubscribers(makeNews({
        source: 'reuters',
        title: 'FOMC cuts interest rates by 50 bps in emergency decision',
        market: 'macro',
      }));
      expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(0);

      await pushRawNewsToSubscribers(makeNews({
        source: 'google_news',
        title: 'Apple shares jump 6% after product demand surge',
        market: 'us',
        symbols: ['AAPL.US'],
      }));
      expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);

      // Move 24h+1m past the earliest seeded critical push -> rolling 24h total drops below 14, critical resumes
      nowMs = baseMs + 24 * 60 * 60 * 1000 + 60 * 1000;
      await pushRawNewsToSubscribers(makeNews({
        source: 'bloomberg',
        title: 'OPEC+ announces 2 million barrel oil output cut',
        market: 'macro',
      }));
      expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('serializes concurrent quota writes per user and falls back cleanly when Redis fails', async () => {
    await Promise.all([
      pushRawNewsToSubscribers(makeNews({
        source: 'google_news',
        title: 'Apple shares jump 6% after product demand surge',
        market: 'us',
        symbols: ['AAPL.US'],
      })),
      pushRawNewsToSubscribers(makeNews({
        source: 'google_news',
        title: 'FDA approves new treatment for cancer therapy',
        market: 'us',
        symbols: ['PFE.US'],
      })),
      pushRawNewsToSubscribers(makeNews({
        source: 'google_news',
        title: 'Company files for bankruptcy after debt default',
        market: 'us',
        symbols: ['XYZ.US'],
      })),
    ]);

    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(3);
    const stored = JSON.parse(redisStore.get(`news:push:rate:events:${testUser.id}`) || '[]');
    expect(stored).toHaveLength(3);

    // Next standard push in the same hour is blocked by Redis-backed rolling window
    await pushRawNewsToSubscribers(makeNews({
      source: 'google_news',
      title: 'GameStop 申请发行 6 亿股新股',
      market: 'us',
      symbols: ['GME.US'],
    }));
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(3);

    // Redis outage falls back to in-memory sliding window without crashing
    jest.mocked(redisClient.get).mockRejectedValue(new Error('Redis down'));
    jest.mocked(redisClient.setEx).mockRejectedValue(new Error('Redis down'));

    await pushRawNewsToSubscribers(makeNews({
      source: 'reuters',
      title: 'FOMC cuts interest rates by 50 bps in emergency decision',
      market: 'macro',
    }));
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(4);
  });
});

describe('Market Review Recaps, Look-Ahead Columns, and Quote/Section Stubs', () => {
  const blockedItems: Array<[string, Partial<NewsItem>]> = [
    [
      'Translated annual market review citing Fed rate hikes',
      {
        source: 'google_news',
        market: 'hk',
        title: '2026 年市场回顾：美联储加息和香港加息 - Longbridge',
        content: '原始标题: 2026 Market Review: Fed Hikes and Higher HK Rates - Longbridge',
      },
    ],
    [
      'English annual market review citing Fed hikes',
      {
        source: 'google_news',
        market: 'macro',
        title: '2026 Market Review: Fed Hikes and Higher HK Rates - Longbridge',
      },
    ],
    [
      'A-share annual stock roundup',
      {
        source: 'eastmoney',
        market: 'a',
        title: 'A股2026年大盘点：涨超900% “最牛股”是它！这些正走出新一轮翻倍行情！',
      },
    ],
    [
      'Dated Look Ahead preview column (EN & ZH)',
      {
        source: 'cnbc',
        market: 'us',
        title: '展望未来：2026 年 12 月 24 日',
        content: '原始标题: The Look Ahead: December 24, 2026',
      },
    ],
    [
      'Reuters stock quote page stub with pipe suffix',
      {
        source: 'reuters',
        market: 'macro',
        title: '法国巴黎银行 (BNPP.PA) |股价及最新消息',
        content: 'BNP Paribas SA (BNPP.PA) | Stock Price & Latest News',
      },
    ],
    [
      'Bloomberg section and insights navigation stubs',
      {
        source: 'bloomberg',
        market: 'macro',
        title: '所有外汇见解',
        content: 'All foreign-exhange Insights',
      },
    ],
    [
      'Bloomberg single-word section page stub',
      {
        source: 'bloomberg',
        market: 'macro',
        title: '投资',
        content: 'Investing',
      },
    ],
    [
      'Bloomberg trending topic stub',
      {
        source: 'bloomberg',
        market: 'macro',
        title: '厄尔尼诺现象：趋势新闻、最新动态、分析',
        content: 'El Niño: Trending News, Latest Updates, Analysis',
      },
    ],
  ];

  it.each(blockedItems)('blocks %s from high-signal ingestion and push alerts', async (_label, item) => {
    expect(isHighSignalNews(item).pass).toBe(false);
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('does not block live central-bank policy framework reviews or earnings reports', () => {
    const allowed: Partial<NewsItem>[] = [
      {
        source: 'reuters',
        market: 'macro',
        title: 'Fed holds rates steady and announces 2026 monetary policy framework review',
      },
      {
        source: 'bloomberg',
        market: 'us',
        title: 'Apple Inc. Reports Record Q4 Revenue of $124 Billion',
      },
    ];
    for (const item of allowed) {
      expect(isHighSignalNews(item).pass).toBe(true);
      expect(scoreNewsImportance(item).pushEligible).toBe(true);
    }
  });
});

describe('Sports Match Recaps, Opinion/Feature URLs, and Stock-Buy Clickbait Push Guard', () => {
  const noiseCases: Array<[string, Partial<NewsItem>]> = [
    [
      'Reuters soccer match recap (Chelsea reunion treble)',
      {
        source: 'reuters',
        title: '若奥·佩德罗三冠王，兰帕德遭遇切尔西重聚不愉快',
        content: 'João Pedro treble as Lampard suffers unhappy Chelsea reunion   Reuters',
        market: 'us',
      },
    ],
    [
      'Stock-picker "Is the Stock a Buy?" clickbait (CN + EN)',
      {
        source: 'yahoo_finance_us',
        title: 'SK 海力士刚刚巩固了其在 AI 内存领域的领先地位。该股票值得买入吗？',
        content: '原始标题: SK Hynix Just Cemented Its AI Memory Lead. Is the Stock a Buy?',
        url: 'https://beincrypto.com/sk-hynix-stock-ai-memory-lead/',
        market: 'us',
      },
    ],
    [
      'Consumer stocks-to-buy listicle',
      {
        source: 'yahoo_finance_us',
        title: '科技股下跌时值得买入的 5 只最明智的消费类股票',
        content: '原始标题: 5 Smartest Consumer Stocks to Buy When Tech Drops',
        url: 'https://finance.yahoo.com/news/5-smartest-consumer-stocks-buy-191609991.html',
        market: 'us',
      },
    ],
    [
      'Nikkei /opinion/ URL commentary',
      {
        source: 'nikkei',
        title: '停战一年后，泰国集束炸弹仍然威胁柬埔寨',
        url: 'https://asia.nikkei.com/opinion/a-year-since-truce-thai-cluster-bombs-still-threaten-cambodia',
        market: 'macro',
      },
    ],
    [
      'Bloomberg /news/features/ retrospective feature',
      {
        source: 'bloomberg',
        title: '2026 年 12 个定义市场的行业：伊朗战争赌注、人工智能财富、Polymarket 利润',
        content: '原始标题: 12 Defining Market Trades of 2026: Iran War Bets, AI Riches, Polymarket Profit',
        url: 'https://www.bloomberg.com/news/features/2026-12-27/12-defining-market-trades-of-2026-iran-war-bets-ai-riches-polymarket-profit',
        market: 'macro',
      },
    ],
  ];

  it.each(noiseCases)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows sports broadcast-rights M&A/deals with billion-dollar size', () => {
    const item: Partial<NewsItem> = {
      source: 'reuters',
      title: 'Premier League signs $6 billion TV broadcast rights deal',
      market: 'macro',
    };
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
  });
});

describe('HK Session Bulletins, Antitrust Clearances, Judicial Roundups, Pundit Commentary, and Concrete Tariff Threats', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Traditional-Chinese HK full-day session wrap bulletin',
      {
        source: 'yahoo_finance_hk',
        title: '《全日速報》恆指跌313點; 恆生科技指數跌126點 小米集團跌逾5% 阿里巴巴跌逾3% 中遠海運港口、江蘇寧滬高速、招商局港口、中遠海控創新高 成交暢旺',
        market: 'hk',
      },
    ],
    [
      'Routine SAMR antitrust merger clearance notice',
      {
        source: 'eastmoney',
        title: '天邦食品：通威集团收到《经营者集中反垄断审查不实施进一步审查决定书》',
        market: 'a',
      },
    ],
    [
      'Supreme Court guiding-case roundup mentioning delisting',
      {
        source: 'wallstreetcn',
        title: '涉非法经营犯罪、上市公司退市等，最高法发布指导性案例',
        market: 'a',
      },
    ],
    [
      'CNBC pundit commentary on next steps',
      {
        source: 'cnbc',
        title: '米歇尔·卡鲁索-卡布雷拉谈美国对古巴的精确打击以及下一步行动',
        content: '原始标题: Michelle Caruso-Cabrera on the U.S. precision strike on Cuba and what’s next',
        market: 'us',
      },
    ],
    [
      'Political Fed-enemy jawboning',
      {
        source: 'google_news_macro',
        title: '特朗普称美联储“是我们国家最大、最危险的敌人” - 财富',
        content: '原始标题: Trump says the Fed ‘is our country’s biggest and most dangerous enemy’ - Fortune',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('allows concrete dated/% presidential tariff threat while still blocking vague Fed speculation and genuine antitrust probes', () => {
    const tariffThreat = scoreNewsImportance({
      source: 'cnbc',
      title: 'Trump could hike tariffs on Canadian vehicles and auto parts to 50% on Jan. 1',
      market: 'macro',
    });
    expect(tariffThreat.pushEligible).toBe(true);
    expect(tariffThreat.coreEventCategory).toBe('geopolitics_trade');
    expect(tariffThreat.score).toBeGreaterThanOrEqual(75);

    const antitrustProbe = scoreNewsImportance({
      source: 'wallstreetcn',
      title: '市场监管总局对某平台企业涉嫌垄断行为立案调查，涉反垄断处罚',
      market: 'a',
    });
    expect(antitrustProbe.pushEligible).toBe(true);
    expect(antitrustProbe.coreEventCategory).toBe('corporate_catalyst');

    const vagueCryptoCould = scoreNewsImportance({
      source: 'cointelegraph',
      title: 'AI IPOs could hit crypto markets later this year',
      market: 'btc',
    });
    expect(vagueCryptoCould.pushEligible).toBe(false);
  });
});

describe('Routine NMPA IND/Supplementary Approvals & Non-Binding Order Disclaimer Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Routine NMPA IND clinical trial initiation notice (恒瑞医药)',
      {
        source: 'wallstreetcn',
        title: '恒瑞医药：公司及子公司成都盛迪医药有限公司收到国家药监局核准签发的《药物临床试验批准通知书》，HRS-3095片获批开展原发性膜性肾病（PMN）临床试验，HRS-5041片获批开展联合HS-10502片用于晚期前列腺癌的临床试验。',
        market: 'a',
      },
    ],
    [
      'Routine NMPA supplementary drug filing approval (安科生物)',
      {
        source: 'eastmoney',
        title: '安科生物：人生长激素注射液补充申请获批准',
        market: 'a',
      },
    ],
    [
      'Non-binding framework supply agreement with subject-to-actual-order disclaimer (天赐材料/宁德时代)',
      {
        source: 'wallstreetcn',
        title: '天赐材料：全资子公司天赐（广州）供应链有限公司与宁德时代签订《采购合作协议》，协议为框架性协议，有效期2027年1月1日至2029年12月31日。宁德时代向天赐供应链预计采购电解液产品225万吨，并将额外采购六氟磷酸锂产品，具体采购量以实际订单为准。',
        market: 'a',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows NDA drug registration approvals, Phase III trials, and binding >=$1B supply contracts', () => {
    const genuineItems: Partial<NewsItem>[] = [
      {
        source: 'wallstreetcn',
        title: '福安药业：全资子公司1类创新药收到国家药监局签发的药品注册证书，获批注册上市，适用于治疗精神分裂症。',
        market: 'a',
      },
      {
        source: 'wallstreetcn',
        title: '康方生物：依沃西单抗III期临床试验达到主要终点并获批上市',
        market: 'hk',
      },
      {
        source: 'wallstreetcn',
        title: '宁德时代：签订锂电设备采购合同，金额120亿元，具体交付节点以实际订单为准',
        market: 'a',
      },
    ];

    for (const item of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe('corporate_catalyst');
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Political / Diplomatic Congressional Subpoena Guard', () => {
  const politicalSubpoenas: Array<[string, Partial<NewsItem>]> = [
    [
      'Chinese congressional subpoena of cabinet official (鲁比奥将被美国会传唤作证)',
      {
        source: 'wallstreetcn',
        title: '鲁比奥将被美国会传唤作证',
        market: 'macro',
      },
    ],
    [
      'English congressional subpoena of diplomatic official to testify',
      {
        source: 'reuters',
        title: 'House Foreign Affairs Committee subpoenas Secretary of State Rubio to testify',
        market: 'macro',
      },
    ],
    [
      'Chinese Senate committee subpoena of diplomat',
      {
        source: 'wallstreetcn',
        title: '美国参议院外交委员会传唤驻外大使作证',
        market: 'macro',
      },
    ],
  ];

  it.each(politicalSubpoenas)('blocks %s from corporate_catalyst push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still promotes congressional subpoenas targeting companies, executives, or banking/financial entities', () => {
    const corporateSubpoenas: Partial<NewsItem>[] = [
      {
        source: 'wallstreetcn',
        title: '美国参议院银行委员会将传唤英伟达总法律顾问及董事会成员',
        market: 'us',
        symbols: ['NVDA'],
      },
      {
        source: 'reuters',
        title: 'Senate committee subpoenas OpenAI CEO over AI safety disclosures',
        market: 'us',
      },
      {
        source: 'bloomberg',
        title: 'House panel subpoenas major crypto exchange executives over compliance controls',
        market: 'btc',
      },
    ];

    for (const item of corporateSubpoenas) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe('corporate_catalyst');
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Corporate control changes', () => {
  it.each([
    { source: 'wallstreetcn', title: '盟升电子：拟发行股份购买天箭惯性96.52%股份，实控人拟变更为四川省国资委' },
    { source: 'wallstreetcn', title: '佳禾食品：控股股东、实际控制人终止筹划控制权变更事项' },
    { source: 'eastmoney', title: '华测科技：控股股东签署股份转让协议，公司实际控制人将变更为地方国资委' },
    { source: 'reuters', title: 'Acme Corp agrees to strategic stake sale resulting in change of control' },
    { source: 'wallstreetcn', title: '某公司：签署股份转让协议，控制权拟发生变更' },
    { source: 'wallstreetcn', title: '某公司：控股股东正在筹划控制权变更事项' },
  ])('qualifies without a trading halt or resumption: $title', item => {
    expect(scoreNewsImportance(item)).toMatchObject({
      pushEligible: true,
      coreEventCategory: 'corporate_catalyst',
    });
  });

  it.each([
    { source: 'wallstreetcn', title: '顺博合金：拟向全资子公司增资2亿元，不涉及控制权变更' },
    { source: 'wallstreetcn', title: '某公司：控股股东协议转让5%股份，不会导致公司控股股东及实际控制人发生变更' },
    { source: 'wallstreetcn', title: '某公司：本次增资不会导致实际控制人变更' },
    { source: 'wallstreetcn', title: '某公司：股份过户完成，未发生控制权变更' },
    { source: 'wallstreetcn', title: '某公司：本次交易没有发生控制权变更，不涉及实控人变更' },
    { source: 'wallstreetcn', title: '某公司：本次股权转让不构成控制权变更' },
    { source: 'wallstreetcn', title: '某公司：股权结构调整，无实际控制人变更' },
    { source: 'reuters', title: 'Acme Corp completes internal restructuring with no change of control' },
    { source: 'reuters', title: 'Acme Corp transfers shares without a change of control' },
    { source: 'reuters', title: 'Acme Corp says stake sale will not result in a change of control' },
  ])('ignores a control-change disclaimer: $title', item => {
    expect(scoreNewsImportance(item)).toMatchObject({
      pushEligible: false,
      rejectReason: 'no_core_catalyst',
    });
  });

  it('keeps an independent catalyst in a headline with a disclaimer', () => {
    const item = { source: 'wallstreetcn', title: '某公司：本次增资不涉及控制权变更，公司股票明日复牌' };
    expect(scoreNewsImportance(item)).toMatchObject({
      pushEligible: true,
      coreEventCategory: 'corporate_catalyst',
    });
  });

  it('blocks speculation about a controller change', () => {
    const item = { source: 'wallstreetcn', title: '据传某公司实控人或将变更？' };
    expect(scoreNewsImportance(item)).toMatchObject({
      pushEligible: false,
      rejectReason: 'speculation',
    });
  });
});

describe('Tracked Investigations, Large Recalls, Export Blacklists, and "的支持" Speculation Boundary', () => {
  it('allows sovereign/regulatory investigations into tracked/mega-cap symbols and Commerce blacklists', async () => {
    const investigation = makeNews({
      source: 'bloomberg',
      market: 'us',
      symbols: ['NVDA'],
      title: '新加坡通过新调查加大对 Megaspeed 的压力',
      content: '原始标题: Singapore Tightens Pressure on Megaspeed With New Investigation',
    });
    const invScored = scoreNewsImportance(investigation);
    expect(invScored.pushEligible).toBe(true);
    expect(invScored.coreEventCategory).toBe('corporate_catalyst');
    expect(invScored.score).toBeGreaterThanOrEqual(75);

    const blacklist = makeNews({
      source: 'cnbc',
      market: 'us',
      title: 'Commerce blacklists Megaspeed Indonesia, dozens more entities after Lutnick Senate hearing',
    });
    const blScored = scoreNewsImportance(blacklist);
    expect(blScored.pushEligible).toBe(true);
    expect(blScored.coreEventCategory).toBe('geopolitics_trade');
    expect(blScored.score).toBeGreaterThanOrEqual(75);

    await pushRawNewsToSubscribers(investigation);
    await pushRawNewsToSubscribers(blacklist);
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(2);
  });

  it('allows large-scale (>=10k units) or mega-cap recalls while blocking small/negated recalls', () => {
    const bloombergRecall = scoreNewsImportance({
      source: 'bloomberg',
      market: 'us',
      title: '江淮汽车召回25,000辆华为支持的豪华汽车后股价暴跌',
      content: '原始标题: JAC Slumps After Recalling 25,000 Huawei-Backed Luxury Cars',
    });
    expect(bloombergRecall.pushEligible).toBe(true);
    expect(bloombergRecall.coreEventCategory).toBe('corporate_catalyst');

    const reutersRecall = scoreNewsImportance({
      source: 'reuters',
      market: 'us',
      title: '中国江淮汽车因制动踏板缺陷召回超过 25,000 辆 Maextro 电动汽车',
      content: "原始标题: China's JAC recalls over 25,000 Maextro EVs due to brake pedal flaw",
    });
    expect(reutersRecall.pushEligible).toBe(true);
    expect(reutersRecall.coreEventCategory).toBe('corporate_catalyst');

    const smallRecall = scoreNewsImportance({
      source: 'reuters',
      market: 'us',
      title: 'Regional supplier recalls 250 office chairs over wheel bolt issue',
    });
    expect(smallRecall.pushEligible).toBe(false);
    expect(smallRecall.rejectReason).toBe('no_core_catalyst');

    const negatedRecall = scoreNewsImportance({
      source: 'reuters',
      market: 'us',
      title: 'Tesla says no recall needed for steering software update',
    });
    expect(negatedRecall.pushEligible).toBe(false);
  });

  it('does not misclassify non-rate "的支持"/"support for" as speculation while still blocking rate advocacy and local non-market probes', () => {
    const politicalSupport = scoreNewsImportance({
      source: 'reuters',
      market: 'us',
      title: '马来西亚国阵联盟撤回对总理的支持，部长们辞职',
    });
    expect(politicalSupport.pushEligible).toBe(false);
    expect(politicalSupport.rejectReason).toBe('no_core_catalyst');

    const supportedDecision = scoreNewsImportance({
      source: 'reuters',
      market: 'macro',
      title: '美联储宣布降息25个基点，获得多数委员的支持',
    });
    expect(supportedDecision.pushEligible).toBe(true);
    expect(supportedDecision.coreEventCategory).toBe('central_bank');

    const rateAdvocacyCn = scoreNewsImportance({
      source: 'reuters',
      market: 'macro',
      title: '美联储理事重申对降息的支持',
    });
    expect(rateAdvocacyCn.pushEligible).toBe(false);
    expect(rateAdvocacyCn.rejectReason).toBe('speculation');

    const rateAdvocacyEn = scoreNewsImportance({
      source: 'reuters',
      market: 'macro',
      title: 'Fed governor voices support for rate cut next quarter',
    });
    expect(rateAdvocacyEn.pushEligible).toBe(false);
    expect(rateAdvocacyEn.rejectReason).toBe('speculation');

    const localAgency = scoreNewsImportance({
      source: 'wallstreetcn',
      market: 'a',
      title: '某市文旅局对涉事景区展开调查',
    });
    expect(localAgency.pushEligible).toBe(false);

    const negatedProbe = scoreNewsImportance({
      source: 'wallstreetcn',
      market: 'us',
      symbols: ['NVDA'],
      title: '英伟达回应尚未展开调查传闻',
    });
    expect(negatedProbe.pushEligible).toBe(false);
  });
});

describe('Editorial Macro Columns, Reaction Wraps, Think-Tank Forecasts, Trailing Weekly Recaps, and Personnel Approvals', () => {
  const leakedCases: Array<[string, Partial<NewsItem>]> = [
    [
      'Bloomberg Charting the Global Economy column',
      {
        source: 'bloomberg',
        title: '绘制全球经济图：欧洲央行、日本央行加息',
        content: '原始标题: Charting the Global Economy: ECB, BOJ Hike',
        market: 'macro',
      },
    ],
    [
      'Bloomberg World Economy Latest column',
      {
        source: 'bloomberg',
        title: '世界经济最新动态：欧洲央行、日本央行年底加息',
        market: 'macro',
      },
    ],
    [
      'Reuters investor reaction wrap',
      {
        source: 'reuters',
        title: '投资者对日本央行加息决定的反应',
        content: '原始标题: Investors react to Bank of Japan rate hike decision',
        market: 'macro',
      },
    ],
    [
      'Think-tank baseline next-year GDP forecast',
      {
        source: 'wallstreetcn',
        title: '中国社科院：基准情形下明年我国GDP增速约为4.5%-4.6%',
        market: 'macro',
      },
    ],
    [
      'Yahoo Finance trailing 1-week move + deal speculation',
      {
        source: 'yahoo_finance_us',
        title: 'B. Riley 表示，Reddit 的更新“平息”了 Google 交易猜测，一周内飙升 14%',
        content: '原始标题: B. Riley Says Reddit Updates Quiet Google Deal Speculation, Surges 14% in a Week',
        market: 'us',
        symbols: ['GOOGL'],
      },
    ],
    [
      'Weekly cumulative sector index recap',
      {
        source: 'wallstreetcn',
        title: '周五（12月18日），美股光通信与网络指数涨0.67%，报85.18点，本周累计上涨16.01%。 周五当天，成分股AXT股份收涨6.9%',
        market: 'a',
      },
    ],
    [
      'Routine corporate executive appointment approval',
      {
        source: 'wallstreetcn',
        title: '江飚获批担任建信投资总裁',
        market: 'macro',
      },
    ],
    [
      'Domestic commodity futures close wrap mentioning apple futures',
      {
        source: 'wallstreetcn',
        title: '商品期货收盘，液化气主力合约涨超5%，瓦楞原纸、多晶硅涨超4%，原油、苹果、甲醇、集运欧线涨超3%。焦炭跌超3%，焦煤跌超2%。',
        market: 'macro',
      },
    ],
  ];

  it.each(leakedCases)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine official GDP prints, regulatory drug/M&A approvals, and genuine Apple moves', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '中国第三季度GDP同比增长4.8%，预期4.7%',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'eastmoney',
          title: '复星医药：控股子公司药品获美国FDA突破性疗法认定并获批临床试验',
          market: 'a',
          symbols: ['600196'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'Apple shares surge 6.2% after quarterly iPhone sales beat estimates',
          market: 'us',
          symbols: ['AAPL'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Former CB Officials, Fed-Firing Jawboning, and TIKR Blog Commentary Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Former BOJ official rate-hike and pause forecast (CN)',
      {
        source: 'wallstreetcn',
        title: '前日本央行官员：日本央行明年将加息至2.0%，随后暂停加息。（路透）',
        market: 'macro',
      },
    ],
    [
      'Former central bank official rate forecast (EN)',
      {
        source: 'reuters',
        title: 'Former BOJ official says Bank of Japan will hike rates to 2.0% next year',
        market: 'macro',
      },
    ],
    [
      'Political jawboning about wanting to fire Fed governor (CN)',
      {
        source: 'yahoo_finance_us',
        title: '特朗普表示他“想”解雇美联储加息鹰派丽莎·库克',
        content: '原始标题: Trump Says He’d “Like” to Fire Lisa Cook, the Fed’s Rate-Hike Hawk',
        market: 'us',
        symbols: ['SPY'],
      },
    ],
    [
      'Additional rate-hike outlook commentary ("sees 2 more hikes coming")',
      {
        source: 'yahoo_finance_us',
        title: '特朗普总统选择凯文·沃什来降息。相反，美联储已经两次加息——并且预计还会有两次加息。',
        content: '原始标题: President Trump Picked Kevin Warsh to Cut Interest Rates. Instead, the Fed Has Raised Them Twice -- and Sees 2 More Hikes Coming',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'TIKR blog counterfactual Nvidia margin commentary (with URL)',
      {
        source: 'yahoo_finance_us',
        url: 'https://www.tikr.com/blog/nvidias-margin-beats-leaned-on-provision-releases-in-three-of-four-quarters-it-would-have-missed-the-midpoint-wsj-says',
        title: '英伟达的利润率取决于供应的发布。 《华尔街日报》称，在四分之三的时间内，它“可能会错过中点”',
        content: '原始标题: Nvidia’s Margin Beats Leaned on Provision Releases. In Three of Four Quarters, It “Would Have Missed the Midpoint,” WSJ Says',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Counterfactual Nvidia margin commentary (without TIKR URL)',
      {
        source: 'yahoo_finance_us',
        title: '英伟达的利润率取决于供应的发布。 《华尔街日报》称，在四分之三的时间内，它“可能会错过中点”',
        content: '原始标题: Nvidia’s Margin Beats Leaned on Provision Releases. In Three of Four Quarters, It “Would Have Missed the Midpoint,” WSJ Says',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'TIKR blog Musk used-car price speculation & vague delivery mention',
      {
        source: 'yahoo_finance_us',
        url: 'https://www.tikr.com/blog/musk-used-model-s-or-x-with-ai4-will-ultimately-exceed-their-original-price-teslas-falling-deliveries-need-that',
        title: '马斯克：搭载 AI4 的二手 Model S 或 X “最终将超过原价”特斯拉交付量下降需要这样做',
        content: '原始标题: Musk: Used Model S or X With AI4 Will “Ultimately Exceed Their Original Price” — Tesla’s Falling Deliveries Need That',
        market: 'us',
        symbols: ['TSLA'],
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows active BOJ rate hikes, Fed rate decisions, and concrete mega-cap delivery misses', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: '日本央行宣布加息25个基点至0.75%',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'reuters',
          title: 'Bank of Japan raises policy rate by 25 bps to 0.75%',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'reuters',
          title: '特斯拉第四季度交付量同比下降12%，不及市场预期',
          market: 'us',
          symbols: ['TSLA'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }

    // Actual removal headlines must not be misclassified as jawboning speculation.
    const actualRemoval = scoreNewsImportance({
      source: 'reuters',
      title: 'Trump fires Fed Governor Lisa Cook, escalating central bank clash',
      market: 'macro',
    });
    expect(actualRemoval.rejectReason).not.toBe('speculation');
  });
});

describe('A-share Volatility Clarification Notices, What-is-Moving Wraps, and Routine Generic NMPA Certificates', () => {
  const leakedItems: Array<[string, Partial<NewsItem>]> = [
    [
      'A-share 3-day abnormal volatility notice with zero revenue disclaimer',
      {
        source: 'wallstreetcn',
        title: '亚信集团：2026年12月17日、18日、21日连续3个交易日累计涨幅22.33%，累计涨幅偏离值23.36%，12月21日股价以涨停价收盘。截至公告披露日，公司不存在量子密码、量子技术相关在手订单，未产生营业收入，未对公司利润形成贡献。',
        market: 'a',
      },
    ],
    [
      'A-share cumulative rally & turnover notice with immaterial revenue disclaimer',
      {
        source: 'wallstreetcn',
        title: '三未信安：2026年11月10日至12月21日股价累计涨幅138.56%，日均换手率6.05%。抗量子密码产品尚未实现规模化收入，2026年前三季度相关收入为百万级、占营业收入比例较低，目前相关业务大多为小批量试点项目。',
        market: 'a',
      },
    ],
    [
      'Investing.com What’s moving markets daily digest (Chinese)',
      {
        source: 'yahoo_finance_us',
        title: '参议院通过人工智能芯片出口管制； OpenAI 暂停模型 - 是什么在推动市场发展',
        content: 'Investing.com - Futures linked to the main U.S. stock indices point higher on Monday...',
        market: 'us',
      },
    ],
    [
      'Investing.com What’s moving markets daily digest (English)',
      {
        source: 'investing',
        title: 'Senate passes AI chip export controls; OpenAI pauses models - What’s moving markets',
        market: 'us',
      },
    ],
    [
      'Routine domestic subsidiary NMPA generic tablet registration certificate',
      {
        source: 'wallstreetcn',
        title: '中关村：下属公司北京华素制药股份有限公司收到国家药品监督管理局核准签发的《药品注册证书》，其研制的盐酸阿罗洛尔片（片剂，规格10mg）获批注册，适用于治疗原发性高血压（轻度-中度）、心绞痛、心动过速性心律失常、原发性震颤。',
        market: 'a',
      },
    ],
  ];

  it.each(leakedItems)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows innovative/FDA drug approvals and genuine single-day surges', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'eastmoney',
          title: '复星医药：控股子公司药品获美国FDA突破性疗法认定并获批临床试验',
          market: 'a',
          symbols: ['600196'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '恒瑞医药：自主研发1类创新药获批上市，用于治疗晚期非小细胞肺癌',
          market: 'a',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '英伟达股价暴涨7.2%，单日市值创历史新高',
          market: 'us',
          symbols: ['NVDA.US'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Strategist Recommendations, Pre-Data Market Wraps, and Historical Retrospectives Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Sell-side strategist BoE rate-cycle recommendation (CN)',
      {
        source: 'wallstreetcn',
        title: '高盛策略师建议投资者押注英国央行加息周期接近尾声',
        market: 'macro',
      },
    ],
    [
      'Sell-side strategist BoE rate-cycle recommendation (EN)',
      {
        source: 'bloomberg',
        title: 'Goldman Sachs strategists recommend investors bet Bank of England rate hike cycle is nearing an end',
        market: 'macro',
      },
    ],
    [
      'VIP pre-data inflation wrap ("ahead of key U.S. inflation data")',
      {
        source: 'vip_social',
        title: '[VIP·美联储] 在美国关键通胀数据公布之前，美元走软，金价上涨',
        content: 'Gold rises on softer dollar ahead of key U.S. inflation data   CNBC\n\n原始标题: [VIP·美联储] Gold rises on softer dollar ahead of key U.S. inflation data',
        market: 'macro',
        symbols: ['GC=F', 'SPY.US'],
      },
    ],
    [
      'English pre-CPI market wrap without VIP tag',
      {
        source: 'reuters',
        title: 'Gold steady, dollar edges lower ahead of key US CPI report',
        market: 'macro',
      },
    ],
    [
      'Historical retrospective column with truncated English snippet (CN)',
      {
        source: 'google_news_macro',
        title: '美联储刚刚在 12 月的抛售期间加息。历史告诉我们 2027 年可能会发生什么。',
        content: '<a href="https://news.google.com/rss/articles/example" target="_blank">The Fed Just Raised Rates During a December Sell</a>',
        market: 'macro',
      },
    ],
    [
      'Historical retrospective column (EN)',
      {
        source: 'google_news_macro',
        title: "The Fed Just Raised Rates During a December Selloff. Here's What History Says Could Happen in 2027.",
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    await pushVipBreakingNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine central bank rate decisions, inflation prints, and >=5% shocks ahead of macro releases', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '英国央行宣布维持基准利率在4.75%不变',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'reuters',
          title: '美国11月CPI同比上涨2.7%，低于市场预期',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'reuters',
          title: 'Apple shares plunge 8% ahead of US CPI release after supply warning',
          market: 'us',
          symbols: ['AAPL.US'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Index-Earnings Punditry, Retrospective Crypto Thefts, Editorial Move Commentary, and Orderly Chair Succession Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'TV pundit S&P earnings commentary naming mega-caps (Talkington)',
      {
        source: 'yahoo_finance_us',
        title: 'Talkington 表示，英伟达、博通、微软和美光将实现标准普尔盈利“预期 16% 增长的一半”',
        content: '原始标题: Nvidia, Broadcom, Microsoft and Micron Will Deliver “Half of the Expected 16% Growth” in S&P Earnings, Talkington Says',
        market: 'us',
        symbols: ['MSFT'],
      },
    ],
    [
      'Strategist AI capex vs S&P earnings rule-of-thumb commentary (Goldman)',
      {
        source: 'yahoo_finance_us',
        title: '高盛表示，每“500 亿美元的人工智能资本支出”都会为标普盈利增加一个百分点。每次超大规模削减都会达到指数',
        content: '原始标题: Every “$50 Billion of AI CapEx” Adds About a Point to S&P Earnings, Goldman Says. Each Hyperscaler Cut Hits Index',
        market: 'us',
        symbols: ['AMZN'],
      },
    ],
    [
      'Stale five-month-later follow-up on Coldcard BTC theft',
      {
        source: 'yahoo_finance_btc',
        title: 'Coldcard 比特币盗窃案：5 个月后，被盗 8400 万美元的 BTC 中的 73% 仍完好无损',
        content: '原始标题: Coldcard Bitcoin Theft: 73% of Stolen $84M in BTC Remains Untouched Five Months Later',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
    [
      'Editorial risk commentary referencing Nvidia 12% rally',
      {
        source: 'yahoo_finance_us',
        title: 'Nvidia 股价上涨 12% 暴露了挥之不去的风险',
        content: "原始标题: Nvidia Stock's 12% Rally Exposes a Lingering Risk",
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Routine A-share board-chair retirement handover with elected successor',
      {
        source: 'wallstreetcn',
        title: '光迅科技：董事长黄宣泽辞职，胡强高当选新任董事长',
        content: '光迅科技公告，黄宣泽先生按有关干部管理规定，达到退出干部岗位的年龄，申请辞去公司董事、董事长等职务。公司选举胡强高先生为第八届董事会董事长。',
        market: 'a',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    await pushVipBreakingNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine breaking crypto hacks, Goldman company earnings, >=5% catalyst moves, and abrupt CEO exits', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'coindesk',
          title: 'Bybit 遭遇黑客攻击，价值 14 亿美元的以太坊被盗',
          market: 'btc',
          symbols: ['ETH'],
        },
        'crypto_shock',
      ],
      [
        {
          source: 'reuters',
          title: 'Goldman Sachs reports Q4 earnings beat estimates on trading surge',
          market: 'us',
          symbols: ['GS'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '电力生产商Vistra美股盘前上涨5.5%，此前公司宣布与亚马逊支持的X-energy公司签署联合开发协议',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'bloomberg',
          title: '首席执行官本特森辞职后太阳国际股价暴跌',
          market: 'us',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('SPAC Shells, Weekly Trailing Moves, Comma Explainers, and Index-Earnings Punditry Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Blank-check SPAC post-rally reversal recap (Gesher Acquisition Corp. II)',
      {
        source: 'seekingalpha',
        title: 'Gesher Acquisition Corp. II 在周五大幅上涨后暴跌 21%',
        content: '原始标题: Gesher Acquisition Corp. II tumbles 21% after Friday surge',
        market: 'us',
      },
    ],
    [
      'Blank-check SPAC 52-week low drop (Silicon Valley Acquisition Corp.)',
      {
        source: 'seekingalpha',
        title: 'Silicon Valley Acquisition Corp.暴跌 46%，跌破 52 周低点',
        content: '原始标题: Silicon Valley Acquisition Corp. plunges 46% to 52-week low',
        market: 'us',
      },
    ],
    [
      'Comma-preceded "Here\'s Why" pundit explainer (CN + EN)',
      {
        source: 'yahoo_finance_us',
        title: 'Netflix 股价已下跌 45%，交易价格低廉，但这就是为什么需要谨慎的原因',
        content: '原始标题: Netflix Stock Is Down 45% and Trading Cheap, but Here\'s Why Caution Is Warranted',
        market: 'us',
        symbols: ['NFLX'],
      },
    ],
    [
      'Weekly trailing price-move recap (一周内飙升)',
      {
        source: 'yahoo_finance_us',
        title: 'B. Riley 表示，Reddit 的更新“平息”了 Google 交易猜测，一周内飙升 14%',
        content: '原始标题: Reddit Shares Surge 14% in a Week as B. Riley Calms Google Deal Speculation',
        market: 'us',
        symbols: ['RDDT'],
      },
    ],
    [
      'Full-name S&P aggregate earnings punditry (标准普尔盈利)',
      {
        source: 'yahoo_finance_us',
        title: '高盛表示，人工智能资本支出“约占 2026 年标准普尔盈利增长的一半”。任何资本支出削减都会影响整个指数',
        market: 'us',
      },
    ],
    [
      'Mag 7 Voices roundup column',
      {
        source: 'yahoo_finance_us',
        title: '霍华德·卢特尼克盘问 Nvidia 在中国的芯片销售情况，贾西警告纽约退出，马斯克本周规划了 Grok 的下一代车型：Mag 7 Voices',
        market: 'us',
      },
    ],
    [
      'Seasonal technical-chart clickbait (rare signal)',
      {
        source: 'yahoo_finance_btc',
        title: '比特币在圣诞节上涨 26% 之前发出罕见信号',
        content: '原始标题: Bitcoin Flashes Rare Signal Before 26% Christmas Rally',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine delisting notices, major corporate deals, and G5/trade agreements', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'seekingalpha',
          title: '纳斯达克发出退市通知，Curis股价暴跌',
          content: '原始标题: Curis stock plunges after Nasdaq delisting notice',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'yahoo_finance_us',
          title: '瑞致达股价因 20 年亚马逊核协议和 12 座反应堆海狸谷研究而飙升 6%',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'bloomberg',
          title: '英国和欧盟同意脱欧后电动汽车协议再次推迟关税',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '欧盟与英国暂停电动汽车贸易规则两年，以避免10%关税',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('NMPA Chemical API Approvals, Central Bank Scenario Forecasts, and Rate-Hike Signal Wraps Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Routine domestic NMPA chemical API approval notice (兄弟科技)',
      {
        source: 'wallstreetcn',
        title: '兄弟科技：全资子公司江西兄弟医药有限公司收到国家药监局核准签发的《化学原料药上市申请批准通知书》，甲磺酸沙非胺原料药获批注册，用于帕金森病治疗。',
        market: 'a',
      },
    ],
    [
      'FT central-scenario BoE rate forecast',
      {
        source: 'ft',
        title: '英格兰银行将于二月份加息，然后在中央情景下暂停',
        content: 'Read the BoE’s December forecast from the FT’s Monetary Policy Radar team\n\n原始标题: Bank of England to raise rates in February and then pause in a central scenario',
        market: 'macro',
      },
    ],
    [
      'Kitco conditional FOMC rate path forecast',
      {
        source: 'google_news_macro',
        title: '随着情况的发展，联邦公开市场委员会 (FOMC) 的鸽派取代鹰派，美联储可能在 2027 年上半年加息 75 个基点或保持稳定 - Kitco',
        market: 'macro',
      },
    ],
    [
      'Seeking Alpha regional market diverge wrap citing BOJ rate-hike signals',
      {
        source: 'seekingalpha',
        title: '亚洲市场出现分歧：日经指数因日本央行加息信号而下跌；恒生指数因英特尔人工智能芯片消息而上涨',
        content: 'Asia markets diverge: Nikkei falls on BOJ rate-hike signals; Hang Seng jumps on Intel AI chip news',
        market: 'hk',
      },
    ],
    [
      'Seeking Alpha gold wrap citing Fed rate-hike bets',
      {
        source: 'seekingalpha',
        title: '油价上涨强化美联储加息押注，金价跌破 3,600 美元',
        content: 'Gold slips below $3,600 as rising oil prices reinforce Fed rate hike bets',
        market: 'macro',
      },
    ],
    [
      'Small share-cancellation notice citing post-cancellation total share capital (天孚通信)',
      {
        source: 'eastmoney',
        title: '天孚通信：完成回购股份注销119.5万股 总股本减少至10.9亿股',
        market: 'a',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine BOJ minutes, clinical trial approvals, G5 rate decisions, and >=100M-share buybacks', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'google_news_macro',
          title: '日本央行会议纪要：委员们同意央行应继续加息 - FXStreet',
          content: '原始标题: BoJ Minutes: Members agree central bank should keep raising interest rates - FXStreet',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'ft',
          title: '英国央行宣布加息25个基点',
          content: '原始标题: Bank of England raises interest rates by 25 bps',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'eastmoney',
          title: '贝达药业：1类创新药BPI-572270胶囊获批开展III期临床试验',
          market: 'a',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'eastmoney',
          title: '某龙头企业宣布回购2亿股股份用于注销',
          market: 'a',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Upcoming Data Teasers, Single-Builder Sales, Altcoin Clause Attribution, and Weekly Recaps Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Chinese "what’s moving markets" digest with upcoming PCE data',
      {
        source: 'yahoo_finance_btc',
        title: '特朗普关于芯片出口管制； PCE 数据即将公布——市场的动向',
        content: '原始标题: Trump on chip-export controls; PCE data ahead - what’s moving markets',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
    [
      'Chinese "——市场的动向" wrap even without English original headline',
      {
        source: 'yahoo_finance_btc',
        title: '特朗普关于芯片出口管制； PCE 数据即将公布——市场的动向',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
    [
      'Pre-data investor waiting wrap with Treasury yield mention (CN + EN)',
      {
        source: 'cnbc',
        title: '投资者期待关键通胀指标，10年期国债收益率仍保持在5%以上',
        content: '10-year yield remains above 5% as investors look ahead to a key inflation gauge',
        market: 'macro',
      },
    ],
    [
      'Pre-data stock futures steady wrap (WSJ)',
      {
        source: 'wsj',
        title: '在美国通胀数据公布之前，股票期货基本稳定',
        content: '原始标题: Stock Futures Largely Steady Ahead of U.S. Inflation Data',
        market: 'macro',
      },
    ],
    [
      'Single-homebuilder KB Home revenue drop misread as macro home sales',
      {
        source: 'wsj',
        title: '随着房地产市场恶化，KB 房屋销售下降',
        content: 'The homebuilder’s revenue fell 9% to $1.54 billion in the fourth quarter.\n\n原始标题: KB Home Sales Fall as Housing Market Worsens',
        market: 'macro',
      },
    ],
    [
      'Altcoin (Zcash) 25% surge paired with Bitcoin edging higher',
      {
        source: 'theblock',
        title: 'Anthropic 发布后量子研究报告后，Zcash 飙升 25%，比特币小幅走高',
        content: '原始标题: Zcash surges 25%, bitcoin edges higher after Anthropic publishes post-quantum research notes',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
    [
      'Altcoin (Zcash) 17% rally in same sentence as Anthropic mention',
      {
        source: 'yahoo_finance_btc',
        title: 'Anthropic 称赞其加密设计后，Zcash 价格上涨 17%',
        content: '原始标题: Zcash Price Rallies 17% After Anthropic Praises Its Cryptographic Design',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
    [
      'One-week trailing surge ("一周飙升") + sell-side 2027 auto profit forecast',
      {
        source: 'yahoo_finance_us',
        title: '高盛预计 2027 年全球汽车利润将增长 20%，Rivian 一周飙升 16%',
        content: '原始标题: Rivian Soars 16% in a Week as Goldman Sachs Sees Global Auto Profits Up 20% in 2027',
        market: 'us',
        symbols: ['TSLA'],
      },
    ],
    [
      'Unnamed crypto stock 30% clickbait headline',
      {
        source: 'yahoo_finance_btc',
        title: '比特币销售计划出台后，加密货币股价飙升 30%',
        content: '原始标题: Crypto stock surges 30% after Bitcoin sale plan',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
    [
      'Pending export-control bill editorial spin ("待签署")',
      {
        source: 'eastmoney',
        title: '美国芯片出口管制相关法案待签署 国产自主可控中长期逻辑强化',
        market: 'a',
        symbols: ['301421', '002338'],
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    await pushVipBreakingNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine macro prints, BTC >=5% surges, signed export controls, and mega-cap >=5% moves', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: '美国11月核心PCE物价指数同比上涨2.8%，高于市场预期',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'reuters',
          title: '美国11月成屋销售环比增长3.1%，高于预期',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '比特币站上4.9万美元关口，24小时涨超10%。',
          market: 'btc',
          symbols: ['BTC'],
        },
        'crypto_shock',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '美国总统特朗普签署人工智能芯片出口管制法案',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '英伟达股价暴跌6.2%，受出口限制冲击',
          market: 'us',
          symbols: ['NVDA.US'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Explainer Tails, Retail Analyst Clickbait, and GDP-Share Commentary Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'MarketWatch chip-export bill warning with Here’s how explainer tail (CN/EN)',
      {
        source: 'marketwatch',
        title: '特朗普警告称，一致通过的芯片出口法案可能会引发“大规模贸易战”。以下是他仍然可能破坏这一法案的方法。',
        content: 'Trump warns a unanimous chip-export bill could spark a ‘large-scale trade war.’ Here’s how he could still derail it.',
        market: 'macro',
      },
    ],
    [
      'MarketWatch chip-export bill warning with Here’s how explainer tail (EN only)',
      {
        source: 'marketwatch',
        title: 'Trump warns a unanimous chip-export bill could spark a ‘large-scale trade war.’ Here’s how he could still derail it.',
        market: 'macro',
      },
    ],
    [
      'Retail analyst clickbait with Can Plunge / 可能暴跌',
      {
        source: 'yahoo_finance_us',
        title: '请注意以下内容：据精选华尔街分析师称，股市中最热门的两只人工智能应用股票在新的一年里可能暴跌 61%',
        content: "原始标题: Look Out Below: 2 of the Stock Market's Hottest AI Application Stocks Can Plunge Up to 61% in the New Year, According to Select Wall Street Analysts",
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Translated-only Chinese analyst plunge clickbait without 原始标题',
      {
        source: 'yahoo_finance_us',
        title: '股市中最热门的两只人工智能应用股票在新的一年里可能暴跌 61%',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'AI investment GDP-share analytical commentary (CN/EN)',
      {
        source: 'yahoo_finance_us',
        title: '人工智能投资占美国 GDP 增长的“接近一个百分点”。放慢速度会损害英伟达和经济',
        content: '原始标题: AI Investment Is Worth “Close to a Percentage Point” of US GDP Growth. Slowing It Hurts Nvidia and the Economy',
        market: 'us',
        symbols: ['GOOGL'],
      },
    ],
    [
      'AI investment GDP-share analytical commentary (CN only)',
      {
        source: 'yahoo_finance_us',
        title: '人工智能投资占美国 GDP 增长的“接近一个百分点”。放慢速度会损害英伟达和经济',
        market: 'us',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine official GDP data releases and enacted chip export controls', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: '美国三季度GDP同比增长2.8%，高于预期',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'bloomberg',
          title: '美国商务部宣布扩大对华AI芯片出口管制，立即生效',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Treasury Yield Bps Ticks, Scheduled Reminders, Pre-Data Waiting, and Mixed-Session Wraps Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Treasury yield 1.1 bps tick mentioning Fed-preferred PCE pre-release (WallstreetCN)',
      {
        source: 'wallstreetcn',
        title: '美国两年期国债收益率涨幅重新扩大至1.1个基点，逼近4.86%和北京时间20:30刷新的日高4.8609%，美联储青睐的PCE通胀数据发布前曾跌至4.8437%。 10年期美债收益率涨超1个基点，重返5.025%上方，也逼近20:17刷新的日高5.0317%。',
        market: 'macro',
      },
    ],
    [
      'English Treasury yield bps tick ahead of Fed-preferred PCE gauge',
      {
        source: 'bloomberg',
        title: '2-year Treasury yield rises 2 bps ahead of Fed’s preferred PCE inflation gauge',
        market: 'macro',
      },
    ],
    [
      'Scheduled macro data calendar reminder (WallstreetCN 提醒)',
      {
        source: 'wallstreetcn',
        title: '提醒：北京时间21:30，将公布美国三季度GDP终值，11月个人消费支出(PCE)、耐用品订单初值，加拿大10月GDP。',
        market: 'macro',
      },
    ],
    [
      'English scheduled data release reminder',
      {
        source: 'reuters',
        title: 'Reminder: US Q3 GDP and Nov PCE inflation data due at 8:30 AM ET',
        market: 'macro',
      },
    ],
    [
      'Pre-data waiting Treasuries steady wrap (Bloomberg CN/EN)',
      {
        source: 'bloomberg',
        title: '交易员等待 PCE 通胀数据公布，国债稳定',
        content: '原始标题: Treasuries Steady as Traders Await Release of PCE Inflation Data',
        market: 'macro',
      },
    ],
    [
      'VIP-prefixed pre-data bond yields little changed wrap',
      {
        source: 'vip_social',
        title: '[VIP·美联储] PCE通胀数据公布前，国债收益率几乎没有变化',
        content: '原始标题: [VIP·美联储] Treasury yields are little changed ahead of PCE inflation data',
        market: 'macro',
      },
    ],
    [
      'Regional mixed-session wrap attributing Nikkei drop to BOJ rate hike signals (SeekingAlpha)',
      {
        source: 'seekingalpha',
        title: '亚洲市场出现分歧：日经指数因日本央行加息信号而下跌；恒生指数因英特尔人工智能芯片消息而上涨',
        content: '原始标题: Asia markets mixed: Nikkei drops on BOJ rate hike signals; Hang Seng up on Intel AI chip news',
        market: 'hk',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    await pushVipBreakingNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine Fed-preferred PCE data prints and CB decisions paired with bond yield moves', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'google_news_macro',
          title: '美联储青睐的通胀指标显示物价上个月上涨 3.8%，高于央行目标 - 美国新闻与世界报道',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '美国11月核心PCE物价指数同比 3.41%，预期 3.3%，前值 3.3%。',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '两年期德债收益率涨13个基点，欧洲央行行长拉加德主持任期内最后一场加息会议',
          market: 'macro',
        },
        'central_bank',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Stock Comparison Editorials, Rate-Hike Odds, and Premarket Inflation Wraps Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Amazon vs Walmart margin/valuation comparison editorial (Chinese + English)',
      {
        source: 'yahoo_finance_us',
        title: '亚马逊与沃尔玛假日利润率：亚马逊在估值和电子商务增长方面领先',
        content: '原始标题: Amazon vs. Walmart Holiday Margins: Amazon Leads in Valuation & E-Commerce Growth',
        url: 'https://finance.yahoo.com/markets/stocks/articles/amazon-vs-walmart-holiday-margins-133915496.html',
        market: 'us',
        symbols: ['AMZN'],
      },
    ],
    [
      'Fed hike odds movement headline from SeekingAlpha',
      {
        source: 'seekingalpha',
        title: '通胀数据公布后，一月份美联储加息的可能性小幅上升',
        content: '原始标题: January Fed hike odds inch up after hot inflation data',
        url: 'https://seekingalpha.com/news/4686172-january-fed-hike-odds-inch-up-after-hot-inflation-data',
        market: 'macro',
      },
    ],
    [
      'Trader bets on future rate hikes (升息) from Wallstreetcn',
      {
        source: 'wallstreetcn',
        title: '交易员押注美联储明年初再升息两次，此前美国核心PCE通胀率升至三年高位',
        market: 'macro',
      },
    ],
    [
      'Premarket ETF and stock futures wrap mentioning inflation data release',
      {
        source: 'yahoo_finance_us',
        title: '由于新的通胀数据发布，周三盘前交易基金和股票期货走高',
        content: '原始标题: Exchange-Traded Funds, Equity Futures Higher Wednesday Premarket As Fresh Inflation Data Releases',
        url: 'https://finance.yahoo.com/markets/stocks/articles/exchange-traded-funds-equity-futures-140653432.html',
        market: 'us',
        symbols: ['QQQ'],
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows concrete inflation prints, genuine earnings, and actual G5 rate moves', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '美国11月核心PCE物价指数同比 3.41%，预期 3.3%，前值 3.3%。',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'google_news_macro',
          title: '美联储青睐的通胀指标显示物价上个月上涨 3.8%，高于央行目标 - 美国新闻与世界报道',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'reuters',
          title: '亚马逊第四季度营收增长 14% 超预期，净利润达 180 亿美元',
          market: 'us',
          symbols: ['AMZN'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: '美联储宣布加息 25 个基点',
          market: 'macro',
        },
        'central_bank',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Investor-Letter Syndications, Valuation Punditry, and Trailing Multi-Week Move Guards', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const noisyItems: Array<[string, Partial<NewsItem>]> = [
    [
      '24/7 Wall St trailing monthly move quote article mentioning merger in body',
      {
        source: 'yahoo_finance_us',
        title: '埃隆·马斯克 (Elon Musk) 表示，“特斯拉从每年 0 辆汽车增至 200 万辆汽车”。 TSLA 一个月内上涨 12%，但今年仍下跌 14%',
        content: 'Tesla shares have rallied hard since merger talks with SpaceX collapsed, yet the stock still trails where the year began.\n\n原始标题: ‘Tesla Went From Zero to 2M Cars/Year,’ Says Elon Musk. TSLA Has Jumped 12% in a Month but Is Still Down 14% This Year',
        url: 'https://247wallst.com/investing/2026/12/23/tesla-went-from-zero-to-2m-cars-year-says-elon-musk-tsla-has-jumped-12-in-a-month-but-is-still-down-14-this-year/',
        market: 'us',
        symbols: ['TSLA'],
      },
    ],
    [
      '24/7 Wall St trailing monthly move quote article (English)',
      {
        source: 'yahoo_finance_us',
        title: '‘Tesla Went From Zero to 2M Cars/Year,’ Says Elon Musk. TSLA Has Jumped 12% in a Month but Is Still Down 14% This Year',
        content: 'Tesla shares have rallied hard since merger talks with SpaceX collapsed.',
        url: 'https://247wallst.com/investing/2026/12/23/tesla-went-from-zero-to-2m-cars-year/',
        market: 'us',
        symbols: ['TSLA'],
      },
    ],
    [
      'Quarterly fund investor-letter syndication with qualitative growth headline (CN + EN)',
      {
        source: 'yahoo_finance_us',
        title: 'NVIDIA 公司 (NVDA) 预计随着人工智能支出的持续，收入增长将保持强劲',
        content: 'Sustainable Growth Advisers (SGA), an investment management company, released its third-quarter 2026 investor letter for its “U.S. Large Cap Growth Strategy”.\n\n原始标题: NVIDIA Corporation (NVDA) Expects Revenue Growth to Remain Strong as AI Spending Continues',
        url: 'https://finance.yahoo.com/technology/ai/articles/nvidia-corporation-nvda-expects-revenue-174021245.html',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Qualitative growth commentary headline even without investor letter body',
      {
        source: 'yahoo_finance_us',
        title: 'NVIDIA Corporation (NVDA) Expects Revenue Growth to Remain Strong as AI Spending Continues',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Valuation punditry after retrospective slump (CN + EN)',
      {
        source: 'yahoo_finance_us',
        title: 'X Energy (XE) 股价暴跌 66% 后看起来仍然昂贵',
        content: '原始标题: X Energy (XE) Stock Still Looks Expensive After Its 66% Slump',
        url: 'https://finance.yahoo.com/markets/stocks/articles/x-energy-xe-stock-still-060934692.html',
        market: 'us',
      },
    ],
  ];

  it.each(noisyItems)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine single-session moves with prior multi-day context and numeric guidance', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: 'Anthropic涨幅扩大至7%，此前两天累跌11%。',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'Apple expects Q2 revenue of $95 billion, topping estimates',
          market: 'us',
          symbols: ['AAPL'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Constituent Index Wraps, Bank Multi-Year Rate Forecasts, and Minor Economy CB Guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Wallstreetcn US preliminary index wrap with non-mega-cap constituent >=5% move',
      {
        source: 'wallstreetcn',
        title: '标普500指数初步收涨0.77%，科技板块涨超1.3%，工业板块涨超1.2%，电信板块跌约0.1%。 纳斯达克100指数初步收涨1.2%，成分股中，CoreWeave初步收涨6.7%，英伟达涨4.5%，西部数据、希捷科技、SpaceX、AMD至少涨2.7%。',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Wallstreetcn intraday Nasdaq-100 constituent list with downstream mega-cap ticker <3%',
      {
        source: 'wallstreetcn',
        title: '纳斯达克100指数涨幅扩大至1%。成分股CoreWeave涨7.6%，英伟达涨3.9%，SpaceX涨3.3%目前表现第三，西部数据、希捷科技、博通、奈飞、Nebius集团、Rocket Lab等至多涨2.7%紧随其后，新思科技跌超0.8%，Axon、Autodesk跌1.8%。',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Bloomberg MUFG 2027 US 2-year yield forecast on Fed rate cuts',
      {
        source: 'bloomberg',
        title: '三菱日联金融集团预计，由于美联储降息，2027 年美国两年期国债收益率将为 3.75%',
        content: 'Mitsubishi UFJ Financial Group Inc. predicts the two-year US Treasury yield will fall to 3.75% by the end of next year as the Federal Reserve is forced to cut interest rates.\n\n原始标题: MUFG Sees US Two-Year Yield at 3.75% in 2027 on Fed Rate Cuts',
        market: 'macro',
      },
    ],
    [
      'Wall Street bank S&P / Fed rate forecast for next year',
      {
        source: 'reuters',
        title: 'Goldman Sachs expects S&P 500 to reach 7,500 by the end of next year on Fed rate cuts',
        market: 'macro',
      },
    ],
    [
      'Minor Latin American central bank rate hike (Uruguay)',
      {
        source: 'bloomberg',
        title: '通胀率高于目标 乌拉圭将关键利率上调至 6.25%',
        content: '原始标题: Uruguay Hikes Key Rate to 6.25% Amid Above-Target Inflation',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine split-comma >=5% mega-cap moves and G5 central-bank decisions', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '英伟达股价大涨，涨幅超7.2%',
          market: 'us',
          symbols: ['NVDA.US'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'bloomberg',
          title: 'Nvidia shares jump, surging 6.5% after earnings beat',
          market: 'us',
          symbols: ['NVDA.US'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'ECB cuts deposit rate by 25 bps to 2.50%',
          market: 'macro',
        },
        'central_bank',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Post-Release NY-Close Commodity, FX, and Real-Yield Wraps Guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Wallstreetcn NY-close spot gold/silver wrap mentioning US PCE release timestamp',
      {
        source: 'wallstreetcn',
        title: '周三（12月23日）纽约尾盘，现货黄金涨涨0.72%，报2625.58美元/盎司，全天呈现出W形反转行情，北京时间21:30发布美国PCE通胀指标时微幅上扬至2608.55美元，随后走低、23:18刷新日低至3568.30美元，之后持续走高。 现货白银涨1.27%，报42.062',
        market: 'macro',
      },
    ],
    [
      'Wallstreetcn NY-close ICE/Bloomberg Dollar Index wrap after US PCE release',
      {
        source: 'wallstreetcn',
        title: '周三（12月23日）纽约尾盘，ICE美元指数涨0.24%，报106.362点，日内交投区间为106.098-106.115点，美国PCE通胀指标发布后继续上涨。 彭博美元指数涨0.09%，报1267.52点，日内交投区间为1265.95-1269.98点。',
        market: 'macro',
      },
    ],
    [
      'Wallstreetcn US 2-year real yield wrap after PCE inflation indicator release',
      {
        source: 'wallstreetcn',
        title: '美国两年期实际收益率在PCE通胀指标发布后一度涨向2.89%',
        content: '周三（12月23日）纽约尾盘，美国10年期国债收益率涨1.21个基点，报5.0277%。',
        market: 'macro',
      },
    ],
    [
      'English NY-trading gold wrap following US PCE inflation release',
      {
        source: 'reuters',
        title: 'Spot gold rises 0.72% in NY late trading following US PCE inflation release',
        market: 'macro',
      },
    ],
    [
      'English 2-year real yield wrap after PCE inflation data',
      {
        source: 'bloomberg',
        title: 'US 2-year real yield climbs toward 2.89% after US PCE inflation data',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine US PCE/CPI data prints and >=5% moves after data releases', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '美国11月核心PCE物价指数同比 3.41%，预期 3.3%，前值 3.3%。',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '美国11月个人消费支出(PCE)环比 0.4%，预期 0.3%，前值 0.3%。',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'reuters',
          title: 'After US CPI unexpectedly beats estimates at 3.8%, traders price out rate cuts',
          market: 'macro',
        },
        'macro_data',
      ],
      [
        {
          source: 'bloomberg',
          title: 'Nvidia shares surge 6.5% after US PCE inflation release',
          market: 'us',
          symbols: ['NVDA.US'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Contractual Damages (违约金), Editorial Impressions, and Forward Growth Commentary Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Employment contract liquidated damages ("违约金") misclassified as debt default',
      {
        source: 'reuters',
        title: '西班牙最高法院命令桑坦德银行向 Orcel 支付 4400 万美元违约金',
        content: "Spain's top court orders Santander to pay Orcel $44 million for breaching contract",
        market: 'us',
      },
    ],
    [
      'Editorial AI model impression commentary with subordinate slowing-revenue-growth clause',
      {
        source: 'google_news',
        title: '尽管人工智能的采用、收入增长放缓，但新的人择模型给华尔街留下了深刻的印象 - CNBC',
        content: '原始标题: New Anthropic models impress Wall Street even as AI adoption, revenue growth slows - CNBC',
        market: 'us',
      },
    ],
    [
      'Forward revenue-growth commentary in Chinese without English original header',
      {
        source: 'yahoo_finance_us',
        title: 'NVIDIA 公司 (NVDA) 预计随着人工智能支出的持续，收入增长将保持强劲',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'Forward revenue-growth commentary with English original header',
      {
        source: 'yahoo_finance_us',
        title: 'NVIDIA 公司 (NVDA) 预计随着人工智能支出的持续，收入增长将保持强劲',
        content: '原始标题: NVIDIA Corporation (NVDA) Expects Revenue Growth to Remain Strong as AI Spending Continues',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine debt defaults and concrete mega-cap earnings results', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '某房企未能按期兑付境外美元债本息，构成实质性违约',
          market: 'hk',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'wsj',
          title: '美光收入增长飙升，回购授权增加 360 亿美元',
          content: '原始标题: Micron Revenue Growth Soars, Buyback Authorization Boosted by $36 Billion',
          market: 'us',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Social-media CB jawboning, sub-$1B supplier orders, and fund-manager clickbait guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetNewsPushGateStateForTests();
  });

  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Political Truth Social jawboning attacking Fed rate hikes (CN)',
      {
        source: 'wallstreetcn',
        title: '美国总统特朗普在社交平台Truth Social上发帖称：美联储才是我们最大的问题。 美联储加息很“荒谬”。',
        market: 'macro',
      },
    ],
    [
      'Political Truth Social jawboning attacking Fed rate hikes (EN)',
      {
        source: 'reuters',
        title: 'Trump posts on Truth Social that the Fed is our biggest problem and rate hikes are ridiculous',
        market: 'macro',
      },
    ],
    [
      'Non-mega-cap $400M planned Nvidia GPU order (CN)',
      {
        source: 'wallstreetcn',
        title: 'Freedom Holding Corp.披露计划向英伟达下达4亿美元设备订单，并在哈萨克斯坦建设人工智能（AI）基础设施。 计划部署432台英伟达B300服务器，并于2027年推出GPU云服务。',
        market: 'macro',
      },
    ],
    [
      'Non-mega-cap $400M planned Nvidia GPU order (EN)',
      {
        source: 'bloomberg',
        title: 'Freedom Holding Corp. discloses plans to place $400 million equipment order with Nvidia for AI infrastructure',
        market: 'us',
      },
    ],
    [
      'Fund-manager CoreWeave/Applied Digital quote clickbait (CN buyback mistranslation)',
      {
        source: 'yahoo_finance_us',
        title: '格斯特纳回购 CoreWeave，Applied Digital 股价飙升 8%：“太便宜了，不容忽视”',
        market: 'us',
      },
    ],
    [
      'Fund-manager CoreWeave quote clickbait (EN/CN)',
      {
        source: 'yahoo_finance_us',
        title: 'Altimeter 的 Brad Gerstner 重新买入 CoreWeave 股价飙升 7%：“太便宜了，不容忽视”',
        market: 'us',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine Fed inflation remarks and >=$1B mega-cap orders or investments', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: '美联储主席鲍威尔：通胀仍是最大的问题，美联储维持利率不变并评估后续路径',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'bloomberg',
          title: 'SK 海力士将向人工智能、半导体基金投资 100 亿美元',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'bloomberg',
          title: 'Nvidia wins $2.5 billion AI chip supply contract from sovereign cloud consortium',
          market: 'us',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Rate-Hike Bets and Pre-Open Equity Market Wrap Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Reuters regional pre-open equity wrap blaming Fed rate-hike bets (CN + EN)',
      {
        source: 'reuters',
        title: '由于美国通胀数据强化美联储加息押注，印度股市可能低开',
        content: 'Indian shares may open lower as US inflation data reinforces Fed rate hike bets   Reuters',
        market: 'macro',
      },
    ],
    [
      'Reuters English-only pre-open equity wrap with Fed rate-hike bets',
      {
        source: 'reuters',
        title: 'Indian shares may open lower as US inflation data reinforces Fed rate hike bets',
        market: 'macro',
      },
    ],
    [
      'SeekingAlpha gold price wrap citing Fed rate-hike bets (CN + EN)',
      {
        source: 'seekingalpha',
        title: '油价上涨强化美联储加息押注，金价跌破 3,600 美元',
        content: 'Gold dips below $3,600 as rising oil prices reinforce Fed rate hike bets',
        market: 'macro',
      },
    ],
    [
      'Pre-open European/US equity market wrap referencing central bank',
      {
        source: 'bloomberg',
        title: 'European stocks set to open higher after ECB holds rates',
        market: 'macro',
      },
    ],
    [
      'Chinese pre-open futures/equity wrap',
      {
        source: 'wallstreetcn',
        title: '欧股料将高开，美股期指盘前低开',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to pass genuine G5 rate decisions and PCE/CPI inflation prints', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: 'FOMC raises interest rates by 25 bps to curb inflation',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '美国11月核心PCE物价指数同比 3.41%，预期 3.3%，前值 3.3%。',
          market: 'macro',
        },
        'macro_data',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Trailing Multi-Month Moves, Consensus Bank-Spread Rate Forecasts, and Minor-Economy Rate Hikes', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Trailing 3-month used-vehicle price move with speculative "可能会"',
      {
        source: 'yahoo_finance_us',
        title: '埃隆·马斯克(Elon Musk)可能会停止特斯拉的Cybertruck，但二手车型的价格在三个月内飙升21%至97,000美元以上',
        market: 'us',
        symbols: ['TSLA'],
      },
    ],
    [
      'Passive Fed hike consensus and big-bank 2027 rate divergence',
      {
        source: 'google_news_macro',
        title: '美联储预计 1 月份加息，但大型银行在 2027 年利率结束时相差 125 个基点 - Forex Factory',
        market: 'macro',
      },
    ],
    [
      'Minor-economy (Uruguay) rate hike citing above-target inflation',
      {
        source: 'bloomberg',
        title: '通胀率高于目标 乌拉圭将关键利率上调至 6.25%',
        content: '原始标题: Uruguay Hikes Key Rate to 6.25% Amid Above-Target Inflation',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues allowing genuine G5 governor remarks and intraday >=5% mega-cap stock moves', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '日本央行行长植田和男：人工智能是决定加息时机和步伐的关键因素',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'reuters',
          title: '特斯拉股价大涨 8.5%，因交付量超预期',
          market: 'us',
          symbols: ['TSLA'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Active Market-Consensus Rate Forecasts, Trader Rate-Hike Bets, and Fed Biggest-Problem Jawboning', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Market-consensus Fed hike forecast (CN + EN, Forbes)',
      {
        source: 'google_news_macro',
        title: '市场预计美联储将于 1 月 28 日再次加息 - 福布斯',
        content: '原始标题: Markets Expect Fed To Hike Again On Jan 28 - Forbes',
        market: 'macro',
      },
    ],
    [
      'Market-consensus Fed hike forecast (EN only)',
      {
        source: 'google_news_macro',
        title: 'Markets Expect Fed To Hike Again On Jan 28 - Forbes',
        market: 'macro',
      },
    ],
    [
      'Political Fed jawboning with trader January rate-hike bet (CN + EN, Yahoo Finance)',
      {
        source: 'google_news_macro',
        title: '特朗普称美联储是美国“最大的问题”，交易员押注一月加息 - 雅虎财经',
        content: '原始标题: Trump Says Fed Is America’s ‘Biggest Problem’ As Traders Bet On A January Rate Hike - Yahoo Finance',
        market: 'macro',
      },
    ],
    [
      'Political Fed jawboning with trader January rate-hike bet (EN only)',
      {
        source: 'google_news_macro',
        title: 'Trump Says Fed Is America’s ‘Biggest Problem’ As Traders Bet On A January Rate Hike - Yahoo Finance',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to allow genuine central-bank policy decisions and governor AI/inflation remarks', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: '美联储主席鲍威尔：通胀仍是最大的问题，美联储维持利率不变并评估后续路径',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'reuters',
          title: '日本央行强调人工智能是影响加息时间表的关键因素',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'reuters',
          title: 'FOMC raises interest rates by 25 bps to curb inflation',
          market: 'macro',
        },
        'central_bank',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('YTD Stock Recaps, Holiday Multi-Topic Roundups, and Background Rate-Hike Jitters Wraps', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'YTD stock performance recap with future tariff commentary (CN + EN, Stocktwits/Yahoo)',
      {
        source: 'yahoo_finance_us',
        title: 'Target 股价今年上涨 64% — 商店改造取得成效，但 2027 年 1.3B 美元的关税暴利阴云密布',
        content: 'Target’s sales rebound, but tariff refunds and rising costs loom.\n\n原始标题: Target Stock Is Up 64% This Year — Store Makeover Pays Off, But $1.3B Tariff Windfall Clouds 2027',
        url: 'https://stocktwits.com/news-articles/markets/equity/target-stock-is-up-64-percent-this-year-store-makeover-tariff-windfall-clouds-2027/cNdk8x2RaJT',
        market: 'us',
        symbols: ['AMZN'],
      },
    ],
    [
      'Multi-topic holiday roundup digest (CN + EN, Stocktwits/Yahoo)',
      {
        source: 'yahoo_finance_us',
        title: '美国芯片出口限制、Anthropic 纳入纳斯达克 100 指数以及 OpenAI 代理商的不合时宜，让科技投资者在圣诞节期间保持关注',
        content: 'Congress passed the Export Controls Modernization Act this week.\n\n原始标题: US Chip Export Curbs, Anthropic’s Nasdaq-100 Inclusion And OpenAI Agents Going Off-Script Kept Tech Investors Glued In Christmas Week',
        url: 'https://stocktwits.com/news-articles/markets/equity/us-chip-export-curbs-anthropic-s-nasdaq-100-and-open-ai-agents-going-off-script/cNdk8k0Ra7U',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
    [
      'FX/gold market wrap mentioning lingering Fed rate-hike concerns (CN + EN, Reuters)',
      {
        source: 'reuters',
        title: '美元贬值，金价上涨；美联储加息忧虑挥之不去',
        content: 'Gold rises as dollar eases; Fed rate hike concerns linger   Reuters',
        market: 'macro',
      },
    ],
    [
      'FX/gold market wrap mentioning lingering Fed rate-hike concerns (EN only, Reuters)',
      {
        source: 'reuters',
        title: 'Gold rises as dollar eases; Fed rate hike concerns linger',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to allow genuine single-session >=5% moves, index inclusions, and G5 decisions', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: 'Target 股价今日暴涨 12%，上调全年盈利指引',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'Anthropic 获纳入纳斯达克 100 指数，将于下周一盘前生效',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'Fed holds rates steady as rate hike concerns linger',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '欧洲央行宣布维持三大关键利率不变，符合市场预期。',
          market: 'macro',
        },
        'central_bank',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '坚决反对！中国贸促会回应美国国会审议通过《2026年出口管制现代化法案》',
          market: 'a',
        },
        'geopolitics_trade',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Forward Revenue Expectations, CB Likely-Pause Previews, and Clickbait Jab Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Private company forward annual revenue expectation (DAZN CN + EN, WSJ)',
      {
        source: 'wsj',
        title: '体育流媒体 DAZN 预计 2026 年收入为 63 亿美元',
        content: 'The Sports media company said it expects to deliver revenue of $6.3 billion for 2026 and to be profitable on its preferred earnings metric.\n\n原始标题: Sports Streamer DAZN Expects $6.3 Billion in 2026 Revenue',
        url: 'https://www.wsj.com/business/earnings/sports-streamer-dazn-expects-6-3-billion-in-2026-revenue-b1ffc59e',
        market: 'us',
      },
    ],
    [
      'English forward annual revenue expectation without guidance revision',
      {
        source: 'wsj',
        title: 'Sports Streamer DAZN Expects 2026 Revenue of $6.3 Billion',
        market: 'us',
      },
    ],
    [
      'ECB official likely-pause preview (CN + EN, Google News / Miami Herald)',
      {
        source: 'google_news_macro',
        title: '斯托纳拉斯称欧洲央行可能在下次会议上暂停加息 - 迈阿密先驱报',
        content: 'ECB likely to pause rate hikes at next meeting, Stournaras says - Miami Herald\n\n原始标题: ECB likely to pause rate hikes at next meeting, Stournaras says - Miami Herald',
        market: 'macro',
      },
    ],
    [
      'ECB official likely-pause flash (wallstreetcn)',
      {
        source: 'wallstreetcn',
        title: '欧洲央行管委兼希腊央行行长Stournaras：欧洲央行可能在下次会议上暂停加息。 欧洲央行无需对持续上升的通胀采取更强有力的应对措施。',
        market: 'macro',
      },
    ],
    [
      'Clickbait 7-word jab headline (VIP social)',
      {
        source: 'vip_social',
        title: '[VIP·特朗普] 美联储主席凯文·沃什刚刚就利率问题对唐纳德·特朗普总统进行了七个字的猛烈抨击，华尔街应该明智地关注',
        content: '原始标题: [VIP·特朗普] Fed Chair Kevin Warsh Just Took a 7-Word Jab at President Donald Trump Over Interest Rates, and Wall Street Would Be Wise to Pay Attention',
        market: 'macro',
      },
    ],
    [
      'Clickbait 7-word jab headline (Google News)',
      {
        source: 'google_news_macro',
        title: '美联储主席凯文·沃什刚刚就利率问题对唐纳德·特朗普总统进行了七个字的猛烈抨击，华尔街应该明智地关注 - 96配资',
        content: '原始标题: Fed Chair Kevin Warsh Just Took a 7-Word Jab at President Donald Trump Over Interest Rates, and Wall Street Would Be Wise to Pay Attention - The Motley Fool',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to allow genuine EPS/guidance raises and actual CB rate decisions', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'reuters',
          title: 'Cintas 目标 2027 财年收入为 $12.24B-$12.30B，将调整后每股收益展望上调至 $5.55-$5.61',
          content: 'Cintas targets $12.24B-$12.30B fiscal 2027 revenue as it raises adjusted EPS outlook to $5.55-$5.61',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'Target reports $28.4 billion quarterly revenue beat and raises profit outlook',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: '欧洲央行宣布暂停加息，维持存款便利利率在2.75%不变',
          market: 'macro',
        },
        'central_bank',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Retail Blogs, Political Fed Jawboning, Colon Explainers, and Profit-Aside Stock Wraps Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      '24/7 Wall St. syndicated political Fed jawboning leak',
      {
        source: 'yahoo_finance_us',
        title: '特朗普称美联储加息是比中国更大的问题',
        content: 'Trump just extended a trade truce with Beijing and named a different adversary, the central bank.\n\n原始标题: Trump Says the Fed’s Rate Hikes Are a Bigger Problem Than China',
        url: 'https://247wallst.com/investing/2026/12/24/trump-says-the-feds-rate-hikes-are-a-bigger-problem-than-china/',
        market: 'us',
        symbols: ['SPY'],
      },
    ],
    [
      'Tier-1 political Fed jawboning without explicit verb ("bigger problem")',
      {
        source: 'reuters',
        title: '特朗普称美联储加息是比中国更大的问题',
        content: '原始标题: Trump Says the Fed’s Rate Hikes Are a Bigger Problem Than China',
        market: 'macro',
      },
    ],
    [
      'Stocktwits colon-introduced Fed retrospective explainer',
      {
        source: 'google_news_macro',
        title: '两次加息、新任美联储主席和通胀冲击：美联储如何在 2026 年改变路线 - Stocktwits',
        content: '原始标题: Two Rate Hikes, A New Fed Chair And An Inflation Shock: How The Fed Changed Course In 2026 - Stocktwits',
        market: 'macro',
      },
    ],
    [
      'Reuters colon-introduced retrospective explainer without quotes',
      {
        source: 'reuters',
        title: '两次加息与通胀冲击：美联储如何在 2026 年改变路线',
        content: '原始标题: Two Rate Hikes And An Inflation Shock: How The Fed Changed Course In 2026',
        market: 'macro',
      },
    ],
    [
      'Routine mega-cap stock-move wrap with qualitative profit aside',
      {
        source: 'yahoo_finance_us',
        title: '尽管利润下降，亚马逊 (AMZN) 股价仍上涨',
        content: 'If you only glanced at the headlines this year, Amazon.com’s story looked messy.\n\n原始标题: Amazon.com (AMZN) Shares Rose Even As Profit Fell',
        url: 'https://finance.yahoo.com/markets/stocks/articles/amazon-com-amzn-shares-rose-130816359.html',
        market: 'us',
        symbols: ['AMZN'],
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to pass genuine mega-cap earnings releases and M&A catalysts', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'bloomberg',
          title: 'Ares 基金将以 10 亿美元收购绿色能源投资者 XPLR',
          content: 'Affiliates of an Ares Infrastructure Equity fund agreed to buy XPLR Infrastructure LP, an owner of renewable energy assets across the US, for about $1 billion.\n\n原始标题: Ares Fund to Acquire Green Energy Investor XPLR for $1 Billion',
          url: 'https://www.bloomberg.com/news/articles/2026-12-24/ares-fund-to-acquire-green-energy-investor-xplr-for-1-billion',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: '尽管营收放缓，亚马逊第四季度利润同比增长 14% 超预期',
          content: '原始标题: Amazon Q4 profit beats estimates, up 14% YoY',
          market: 'us',
          symbols: ['AMZN'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Crypto-Proxy Equity Moves, Syndicated TIKR Blogs, and Qualitative Growth Commentary Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Crypto-proxy equity 8% surge citing Bitcoin rebound (without blog URL)',
      {
        source: 'yahoo_finance_btc',
        title: '随着比特币反弹提振加密股票，该策略飙升 8%',
        content: '原始标题: Strategy Soars 8% as Bitcoin Rebound Lifts Crypto Stocks',
        market: 'btc',
      },
    ],
    [
      'Crypto-proxy equity 7% stock move citing Bitcoin buying',
      {
        source: 'yahoo_finance_btc',
        title: '迈克尔塞勒的策略本周继续购买比特币。今天该股上涨 7%，一周内上涨 23%',
        content: '原始标题: Michael Saylor’s Strategy Kept Buying Bitcoin This Week. Today the Stock Is Rising 7% and Is Up 23% in a Week',
        market: 'btc',
      },
    ],
    [
      'Generic crypto stocks rally as Bitcoin climbs',
      {
        source: 'yahoo_finance_btc',
        title: 'Crypto stocks jump 8% as Bitcoin climbs',
        market: 'btc',
      },
    ],
    [
      'Syndicated TIKR blog pundit recap',
      {
        source: 'yahoo_finance_us',
        title: 'CoreWeave Soars 7% as Altimeter’s Brad Gerstner Buys Back In: “Too Cheap to Ignore”',
        url: 'https://www.tikr.com/blog/coreweave-soars-7-as-altimeters-brad-gerstner-buys-back-in-too-cheap-to-ignore?ref=yahoofinance',
        market: 'us',
      },
    ],
    [
      'Mega-cap qualitative outperformance / revenue growth commentary (MSFT)',
      {
        source: 'yahoo_finance_us',
        title: '微软公司 (MSFT) 表现优于大盘，人工智能投资转化为加速收入增长',
        content: '原始标题: Microsoft Corp. (MSFT) Outperforms as AI Investments Translate into Accelerating Revenue Growth',
        url: 'https://finance.yahoo.com/technology/ai/articles/microsoft-corp-msft-outperforms-ai-160810385.html',
        market: 'us',
        symbols: ['MSFT'],
      },
    ],
    [
      'Tier-1 qualitative revenue growth slows wrap without numbers (Anthropic / CNBC)',
      {
        source: 'cnbc',
        title: '尽管人工智能的采用、收入增长放缓，但新的人择模型给华尔街留下了深刻的印象',
        content: '原始标题: New Anthropic models impress Wall Street even as AI adoption, revenue growth slows - CNBC',
        market: 'us',
      },
    ],
    [
      'Qualitative expects revenue growth to remain strong commentary (NVDA)',
      {
        source: 'yahoo_finance_us',
        title: 'NVIDIA Corporation (NVDA) Expects Revenue Growth to Remain Strong as AI Spending Continues',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine BTC/ETH >=5% spot moves and concrete mega-cap earnings growth releases', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'coindesk',
          title: 'Bitcoin plunges 8% as spot ETF outflows accelerate',
          market: 'btc',
          symbols: ['BTC-USD'],
        },
        'crypto_shock',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '以太坊大涨 7.5%，突破 3500 美元',
          market: 'btc',
          symbols: ['ETH-USD'],
        },
        'crypto_shock',
      ],
      [
        {
          source: 'reuters',
          title: 'Apple reports Q1 revenue growth of 11% YoY',
          market: 'us',
          symbols: ['AAPL.US'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Weekly Cumulative Index Recaps and Holiday Early-Close Wraps Push Guard', () => {
  const weeklyWrapFalsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Wallstreetcn weekly index recap with 5%+ sub-index cumulative drop and holiday early close',
      {
        source: 'wallstreetcn',
        title: '本周，标普累涨1.7%，道指涨1.8%，纳斯达克100指数涨0.6%。美股费城半导体指数累跌4.3%，存储芯片指数跌5.2%，光通信网络指数跌5.7%，半导体设备指数跌1.8%，科技股七巨头指数涨2.3%、超大市值科技股指数涨1.2%。 周四当天，美国股市提前收盘，标普500指数',
        url: 'https://wallstreetcn.com/livenews/3220539',
        market: 'us',
      },
    ],
    [
      'Chinese cumulative weekly sector index gain >= 5%',
      {
        source: 'wallstreetcn',
        title: '彭博电动汽车指数本周累计上涨5.8%，单周表现创两个月最佳',
        market: 'us',
      },
    ],
    [
      'English for-the-week sector index move >= 5%',
      {
        source: 'reuters',
        title: 'Philadelphia Semiconductor Index drops 5.4% for the week as stocks end mixed',
        market: 'us',
      },
    ],
  ];

  it.each(weeklyWrapFalsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine single-session >=5% mega-cap or index moves even with weekday prefix', () => {
    const genuineItems: Partial<NewsItem>[] = [
      {
        source: 'wallstreetcn',
        title: '本周四，英伟达股价暴跌12%，受业绩指引不及预期拖累',
        market: 'us',
      },
      {
        source: 'reuters',
        title: 'Nasdaq plunges 5.4% on surprise tariff escalation',
        market: 'us',
      },
    ];

    for (const item of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Phase I Clinical Trials, Sovereign Bond Issuance Rumors, and Qualitative Revenue Commentary Guard', () => {
  const falsePositiveItems: Array<[string, Partial<NewsItem>]> = [
    [
      'Unconfirmed sovereign JGB retail sales rumor (Bloomberg "Said to" / "据称")',
      {
        source: 'bloomberg',
        title: '据称日本 JGB 零售额将增加一倍以上，达到 958 亿美元',
        content: 'Japan is said to more than double its issuance of government bonds that can be purchased by retail investors next fiscal year.\n\n原始标题: Japan Said to More Than Double Retail JGB Sales to $95.8 billion',
        market: 'macro',
      },
    ],
    [
      'Routine Phase I clinical trial / ethics approval (Eastmoney)',
      {
        source: 'eastmoney',
        title: '步长制药：控股子公司BC923注射液获批正式开展I期临床研究',
        content: '【步长制药：控股子公司BC923注射液获批正式开展I期临床研究】近日获得伦理审查意见，正式开展I期临床研究。',
        market: 'a',
        symbols: ['603858'],
      },
    ],
    [
      'Routine Phase II clinical trial initiation (EN)',
      {
        source: 'reuters',
        title: 'Biotech firm receives approval for Phase II clinical trial in oncology',
        market: 'us',
      },
    ],
    [
      'Qualitative AI product impression headline mentioning revenue growth slowdown (CNBC)',
      {
        source: 'google_news',
        title: '尽管人工智能的采用、收入增长放缓，但新的人择模型给华尔街留下了深刻的印象 - CNBC',
        content: '原始标题: New Anthropic models impress Wall Street even as AI adoption, revenue growth slows - CNBC',
        market: 'us',
      },
    ],
  ];

  it.each(falsePositiveItems)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to pass NDA drug marketing approvals and Phase III trial readouts', () => {
    const genuineItems: Array<Partial<NewsItem>> = [
      {
        source: 'eastmoney',
        title: '科伦药业：子公司RET抑制剂仑博替尼获批上市',
        market: 'a',
        symbols: ['002422'],
      },
      {
        source: 'reuters',
        title: 'Eli Lilly posts positive Phase III obesity drug trial results',
        market: 'us',
      },
      {
        source: 'eastmoney',
        title: '某创新药企：核心肿瘤新药获批开展III期临床试验',
        market: 'a',
      },
    ];

    for (const item of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe('corporate_catalyst');
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Routine Share Placement Approvals and Short-Term Technical Trading Halts Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Regional bank private placement approval with passive mega-cap subscriber (Guizhou Bank / Moutai)',
      {
        source: 'wallstreetcn',
        title: '贵州银行29.12亿股定增方案获批，茅台集团拟认购不超过6.19亿股',
        content: '国家金融监督管理总局贵州监管局12月24日披露批复，同意贵州银行定向增发内资股不超过24.73亿股、非公开发行H股不超过4.39亿股，募集资金净额将全部用于补充核心一级资本。',
        market: 'a',
      },
    ],
    [
      'Small-cap directional share placement approved with billion-share phrasing',
      {
        source: 'eastmoney',
        title: '某区域银行15亿股定向增发获批，某大型机构拟认购',
        market: 'a',
      },
    ],
    [
      'Routine 1-day technical trading halt without material catalyst (*ST XiLv)',
      {
        source: 'eastmoney',
        title: '*ST西旅：12月25日起停牌一个交易日',
        content: '为实施资本公积金转增股本事项，公司股票将于2026年12月25日停牌一个交易日，并于2026年12月28日开市起复牌。',
        market: 'a',
      },
    ],
    [
      'Routine continuation of short-term trading halt without material catalyst (Jiahe Foods)',
      {
        source: 'eastmoney',
        title: '佳禾食品：12月25日开市起继续停牌 预计不超过3个交易日',
        market: 'a',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to allow material drug approvals, control-change halts, and mega-cap equity offerings', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '科伦药业：子公司RET抑制剂仑博替尼获批上市',
          market: 'a',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '君亭酒店：控股股东筹划控制权变更，股票自12月21日起停牌不超过2个交易日',
          market: 'a',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'google_news',
          title: 'GameStop 申请发行 6 亿股新股',
          market: 'us',
          symbols: ['GME.US'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: '某公司宣布 15 亿美元定增方案获批用于收购海外资产',
          market: 'us',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Editorial Bylines, Unquoted Colon Explainers, and Strategist Punditry Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'State-media editorial column suffix (People Daily Ruiping on US export controls)',
      {
        source: 'eastmoney',
        title: '美国的出口管制，中国的突破阶梯 | 人民锐评',
        content: '【美国的出口管制，中国的突破阶梯 | 人民锐评】在任何困难和打压面前，腿肚子不会抖，腰杆子不会弯。',
        url: 'https://finance.eastmoney.com/a/202612253964150063.html',
        market: 'a',
      },
    ],
    [
      'Trailing English editorial column tag (| Opinion / - Editorial)',
      {
        source: 'ft',
        title: 'US chip export curbs risk splitting global supply chains | Opinion',
        content: '原始标题: US chip export curbs risk splitting global supply chains | Opinion',
        market: 'macro',
      },
    ],
    [
      'Unquoted colon-led Fed retrospective explainer (How The Fed Changed Course)',
      {
        source: 'google_news_macro',
        title: '两次加息、新任美联储主席和通胀冲击：美联储如何在 2026 年改变路线',
        content: '原始标题: Two Rate Hikes, A New Fed Chair And An Inflation Shock: How The Fed Changed Course In 2026',
        market: 'macro',
      },
    ],
    [
      'Strategist index-earnings commentary citing mega-caps (Liz Ann Sonders)',
      {
        source: 'yahoo_finance_us',
        title: '桑德斯表示，“仅仅两只股票”，美光科技和英伟达就推动了标准普尔预期盈利增长的一半左右。指数基金乘势而上',
        content: '原始标题: “Just Two Stocks,” Micron and Nvidia, Drive About Half of Expected S&P Earnings Growth, Sonders Says. Index Funds Ride Them',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to allow genuine official tariff actions, export control policy, and Fed rate decisions', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '美国总统特朗普：刚刚签署文件，对无烟煤进口征收100%关税，这将使我们的煤矿蓬勃发展。',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'ft',
          title: '唐纳德·特朗普将对中国人工智能芯片实施出口管制',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'reuters',
          title: '美联储加息25个基点并维持缩表节奏，官方对关税影响发表评论',
          market: 'macro',
        },
        'central_bank',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Retrospective Tariff-Hit Adaptation & Export-Control Self-Match Guard', () => {
  const falsePositiveItems: Array<[string, Partial<NewsItem>]> = [
    [
      'FT Swiss Army knife tariff-hit adaptation feature (CN + EN original)',
      {
        source: 'ft',
        title: '特朗普关税打击后瑞士军刀瞄准蘑菇和3D打印',
        content:
          'Manufacturer Victorinox is struggling with US import tariffs of almost 30% on its Swiss-made knives\n\n原始标题: Swiss Army knife regears for mushrooms and 3D printing after Trump tariff hit',
        url: 'https://www.ft.com/content/28b534e2-cd13-4618-a6a2-113a9ec8f872',
        market: 'macro',
      },
    ],
    [
      'FT Swiss Army knife tariff-hit adaptation feature (CN title-only)',
      {
        source: 'ft',
        title: '特朗普关税打击后瑞士军刀瞄准蘑菇和3D打印',
        market: 'macro',
      },
    ],
    [
      'FT Swiss Army knife tariff-hit adaptation feature (EN title-only)',
      {
        source: 'ft',
        title: 'Swiss Army knife regears for mushrooms and 3D printing after Trump tariff hit',
        market: 'macro',
      },
    ],
    [
      'Company restructuring announcement citing 30% tariff hit (CN + EN)',
      {
        source: 'reuters',
        title: '受30%特朗普关税打击，某瑞士制造商宣布调整产能',
        content: '原始标题: Swiss manufacturer announces production shift after 30% Trump tariff hit',
        market: 'macro',
      },
    ],
    [
      'Non-policy commentary mentioning export controls without sovereign action verb',
      {
        source: 'eastmoney',
        title: '美方出口管制背景下国产替代加速',
        market: 'a',
      },
    ],
  ];

  it.each(falsePositiveItems)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine tariff announcements, retaliations, and export-control legislation', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '美国总统特朗普：刚刚签署文件，对无烟煤进口征收100%关税，这将使我们的煤矿蓬勃发展。',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'ft',
          title: '唐纳德·特朗普将对中国人工智能芯片实施出口管制',
          content: '原始标题: Donald Trump set to impose export controls on AI chips to China',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '坚决反对！中国贸促会回应美国国会审议通过《2026年出口管制现代化法案》',
          market: 'a',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'reuters',
          title: 'China retaliates after US imposes 25% tariffs on industrial imports',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('CSRC Case-Filing & Delisting Acceptance Push Gate', () => {
  beforeEach(() => {
    resetNewsPushGateStateForTests();
    jest.clearAllMocks();
    (getAllUsers as jest.Mock).mockResolvedValue([testUser]);
  });

  const genuineRegulatoryCatalysts: Array<[string, Partial<NewsItem>]> = [
    [
      'CSRC formal case filing (被中国证监会立案)',
      {
        source: 'wallstreetcn',
        title: '丰原药业：公司及控股股东因涉嫌信息披露违法违规被中国证监会立案',
        market: 'macro',
      },
    ],
    [
      'CSRC case notice receipt (收到中国证监会《立案告知书》)',
      {
        source: 'wallstreetcn',
        title: '丰原药业：公司及控股股东安徽丰原集团有限公司于2026年12月25日收到中国证监会《立案告知书》，因涉嫌信息披露违法违规，中国证监会决定对公司及安徽丰原集团有限公司立案。',
        market: 'macro',
      },
    ],
    [
      'Exchange confirmed delisting decision (决定终止公司股票上市)',
      {
        source: 'wallstreetcn',
        title: '镇洋发展：上交所决定终止公司股票上市。',
        market: 'a',
      },
    ],
  ];

  it.each(genuineRegulatoryCatalysts)('promotes %s to push alerts', (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(priorityNews(item).pass).toBe(true);
  });

  const negatedOrNonDelistingItems: Array<[string, Partial<NewsItem>]> = [
    [
      'Pending/unreceived CSRC investigation notice',
      {
        source: 'wallstreetcn',
        title: '某公司：尚未收到证监会《立案告知书》及最终调查结论',
        market: 'a',
      },
    ],
    [
      'Withdrawn voluntary delisting application',
      {
        source: 'wallstreetcn',
        title: '某公司：决定撤回公司股票主动终止上市申请',
        market: 'a',
      },
    ],
    [
      'Pre-IPO tutoring termination (终止上市辅导)',
      {
        source: 'wallstreetcn',
        title: '某科技公司：公司与券商协商一致终止上市辅导',
        market: 'a',
      },
    ],
  ];

  it.each(negatedOrNonDelistingItems)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });
});

describe('CSRC Administrative Penalty & Court Restructuring Push Gate', () => {
  beforeEach(() => {
    resetNewsPushGateStateForTests();
    jest.clearAllMocks();
    (getAllUsers as jest.Mock).mockResolvedValue([testUser]);
  });

  const genuineRegulatoryAndRestructuringItems: Array<[string, Partial<NewsItem>]> = [
    [
      'CSRC prior administrative penalty notice (行政处罚事先告知书)',
      {
        source: 'eastmoney',
        title: '神马股份：收到证监会行政处罚事先告知书',
        market: 'a',
      },
    ],
    [
      'CSRC formal administrative penalty decision (行政处罚决定书)',
      {
        source: 'wallstreetcn',
        title: '某公司：收到证监会《行政处罚决定书》及市场禁入决定书',
        market: 'a',
      },
    ],
    [
      'Court approval of restructuring plan (Eastmoney concise)',
      {
        source: 'eastmoney',
        title: '*ST华幸：重整计划获法院裁定批准',
        market: 'a',
      },
    ],
    [
      'Court approval of restructuring plan (Wallstreetcn detailed)',
      {
        source: 'wallstreetcn',
        title: '*ST华幸：公司及六家子公司重整计划获法院裁定批准',
        market: 'macro',
      },
    ],
    [
      'Court acceptance of bankruptcy restructuring application',
      {
        source: 'eastmoney',
        title: '*ST东易：法院裁定受理公司重整申请',
        market: 'a',
      },
    ],
  ];

  it.each(genuineRegulatoryAndRestructuringItems)('promotes %s to push alerts', (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(priorityNews(item).pass).toBe(true);
  });

  const negatedOrRejectedItems: Array<[string, Partial<NewsItem>]> = [
    [
      'Unreceived CSRC administrative penalty notice',
      {
        source: 'eastmoney',
        title: '某公司：尚未收到证监会行政处罚事先告知书',
        market: 'a',
      },
    ],
    [
      'No administrative penalty imposed',
      {
        source: 'wallstreetcn',
        title: '某公司：公司未受到证监会行政处罚',
        market: 'a',
      },
    ],
    [
      'Rejected restructuring application',
      {
        source: 'eastmoney',
        title: '某公司：法院裁定不予受理重整申请',
        market: 'a',
      },
    ],
    [
      'Unapproved restructuring plan',
      {
        source: 'wallstreetcn',
        title: '某公司：重整计划未获法院裁定批准',
        market: 'a',
      },
    ],
  ];

  it.each(negatedOrRejectedItems)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });
});

describe('AI-Chip Restriction Bills, Bans, and Trade Truce Extensions Push Gate', () => {
  const genuineGeoCatalysts: Array<[string, Partial<NewsItem>]> = [
    [
      'Reuters CN bill restricting China access to AI chips with retaliation threat',
      {
        source: 'reuters',
        title: '特朗普将签署限制中国获取人工智能芯片的法案；北京威胁进行报复',
        market: 'us',
      },
    ],
    [
      'Reuters EN bill restricting China access to AI chips with retaliation threat',
      {
        source: 'reuters',
        title: "Trump to sign bill restricting China's access to AI chips; Beijing threatens retaliation",
        market: 'us',
      },
    ],
    [
      'VIP Trump approval of action targeting China access to advanced AI chips',
      {
        source: 'vip_social',
        title: '[VIP·特朗普] 特朗普表示他将批准打击中国获取先进人工智能芯片',
        market: 'macro',
      },
    ],
    [
      'WSJ chip export bill signing',
      {
        source: 'wsj',
        title: '特朗普将不情愿地签署芯片出口法案',
        content: '原始标题: Trump to Reluctantly Sign Chip Export Bill',
        market: 'us',
      },
    ],
    [
      'Reuters US-China trade truce extension agreement',
      {
        source: 'reuters',
        title: '尽管芯片紧张，中美同意将贸易休战期延长六个月',
        market: 'macro',
      },
    ],
  ];

  it.each(genuineGeoCatalysts)('promotes %s as pushEligible geopolitics_trade', (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('geopolitics_trade');
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(priorityNews(item).pass).toBe(true);
  });

  const nonPolicyNoise: Array<[string, Partial<NewsItem>]> = [
    [
      'CNBC China stocks worst week wrap on chip curbs',
      {
        source: 'cnbc',
        title: '美国芯片限制收紧打击市场情绪，中国股市将迎来两个月来最糟糕的一周',
        market: 'us',
      },
    ],
    [
      'Bloomberg reaction commentary on US chip curbs',
      {
        source: 'bloomberg',
        title: '中国称美国芯片限制将适得其反，刺激突破',
        market: 'macro',
      },
    ],
    [
      'CNBC Fast Money traders react to trade truce extension',
      {
        source: 'cnbc',
        title: '“快钱”交易员对延长中美贸易休战做出反应',
        market: 'us',
      },
    ],
    [
      'Bloomberg soybean price wrap on trade truce extension',
      {
        source: 'bloomberg',
        title: '市场考虑延长中美贸易休战，大豆价格稳定',
        market: 'macro',
      },
    ],
    [
      'Yahoo speculative question on chip export bill',
      {
        source: 'yahoo_finance_us',
        title: '特朗普表示他将签署芯片出口法案。这会揭示更多 Nvidia 芯片吗？',
        market: 'us',
      },
    ],
  ];

  it.each(nonPolicyNoise)('keeps %s blocked from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });
});

describe('Spokesperson Q&A, Routine Indication Approvals, and Pundit Trailing/Upside Wraps Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'MOFCOM spokesperson Q&A on proposed US export-control bill (答记者问)',
      {
        source: 'wallstreetcn',
        title: '商务部新闻发言人就美拟签署《2026年出口管制现代化法案》答记者问',
        market: 'macro',
      },
    ],
    [
      'Foreign ministry routine press conference Q&A',
      {
        source: 'wallstreetcn',
        title: '外交部发言人就美方拟出台新限制措施答记者问',
        market: 'macro',
      },
    ],
    [
      'Non-mega-cap drug supplemental indication approval in China (新适应症在华获批)',
      {
        source: 'wallstreetcn',
        title: '罗氏制药：佳罗华原发性膜性肾病新适应症在华获批',
        market: 'macro',
      },
    ],
    [
      'Non-mega-cap generic drug / consistency approval (仿制药获批)',
      {
        source: 'eastmoney',
        title: '华海药业：子公司厄贝沙坦片仿制药注册获批',
        market: 'a',
      },
    ],
    [
      'Pundit valuation wrap with YTD comparison (比 2026 年初减少了 60%)',
      {
        source: 'yahoo_finance_us',
        title: 'Nvidia 股价下跌 25%，收入几乎翻倍：Shay Boloor 表示，投资者为每美元收入支付的费用比 2026 年初“减少了 60%”',
        market: 'us',
      },
    ],
    [
      'Pundit merger speculation + weekly trailing move (一周上涨 9%)',
      {
        source: 'yahoo_finance_us',
        title: '“我们可能会看到交易谈判在新年后恢复，”未来基金的加里·布莱克 (Gary Black) 在谈到 SpaceX 的合并时说道。特斯拉一周上涨 9%',
        market: 'us',
      },
    ],
    [
      'Analyst upside forecast in Chinese (Dan Ives 认为...上涨 38%)',
      {
        source: 'yahoo_finance_us',
        title: 'Dan Ives 认为 AI 芯片增长将令 Alphabet 股票上涨 38%',
        market: 'us',
      },
    ],
    [
      'Analyst upside forecast in English (believes shares will rise 38%)',
      {
        source: 'yahoo_finance_us',
        title: 'Dan Ives believes Alphabet shares will rise 38% on AI chip growth',
        market: 'us',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows enacted ministry countermeasures, $10B+ chip deals, FDA mega-cap approvals, and real >=5% moves', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '商务部新闻发言人就反制措施答记者问：自即日起对原产于美国的部分进口商品加征25%关税',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'yahoo_finance_us',
          title: '特朗普将签署芯片法案。 Lumentum 价值 1,150 亿美元的 Marvell 交易仍需北京方面的批准',
          content: '原始标题: Trump Will Sign the Chip Bill. Lumentum’s $115 Billion Marvell Deal Still Needs Beijing’s Approval',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'Nvidia shares plunge 8% after export controls take effect',
          market: 'us',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'reuters',
          title: 'FDA approves Eli Lilly obesity pill after Phase III trial results',
          market: 'us',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
      expect(priorityNews(item).pass).toBe(true);
    }
  });
});

describe('Holiday Human-Interest Features and Concessive Geo Clause Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'WSJ holiday human-interest feature citing blackouts and missiles in concessive clause (CN + EN original)',
      {
        source: 'wsj',
        title: '尽管停电和导弹袭击，乌克兰人仍庆祝圣诞节',
        content: 'Kyivites are determined to celebrate the holiday even as the volume of incoming Russian fire has been greater than ever.\n\n原始标题: Ukrainians Celebrate Christmas Despite Blackouts and Missiles',
        url: 'https://www.wsj.com/world/europe/ukrainians-celebrate-christmas-despite-blackouts-and-missiles-368aff51',
        market: 'macro',
      },
    ],
    [
      'English holiday celebration headline with trailing despite missile-strikes clause',
      {
        source: 'reuters',
        title: 'Ukrainians Celebrate Christmas Despite Blackouts and Missiles',
        market: 'macro',
      },
    ],
    [
      'Non-holiday civic headline referencing missile strikes only inside a concessive despite clause',
      {
        source: 'reuters',
        title: 'Despite missile strikes, Kyiv schools reopen for winter term',
        market: 'macro',
      },
    ],
    [
      'Chinese concessive clause referencing missile strikes while main clause is non-market civic activity',
      {
        source: 'wallstreetcn',
        title: '尽管存在导弹袭击风险，当地机场仍维持节假日正常航班运行',
        market: 'macro',
      },
    ],
    [
      'Holiday cultural shopping feature (Nikkei)',
      {
        source: 'nikkei',
        title: '印度的圣诞节由工匠、跨宗教购物者和中国商品塑造',
        content: "India's Christmas shaped by artisans, interfaith shoppers and Chinese goods",
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to allow genuine holiday-dated ceasefire and post-concessive tariff/truce actions', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '美国总统特朗普：俄罗斯和乌克兰之间的圣诞节停火生效。 停火将持续到12月26日。',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'reuters',
          title: 'Despite US warnings, China imposes 25% retaliatory tariffs on imports',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'reuters',
          title: 'Despite chip tensions, US and China agree to extend trade truce for 6 months',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'reuters',
          title: '沙特领导的联军拦截胡塞武装导弹，该组织声称袭击了该国',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Financial Cyber Breach, Airspace Intercept, and Concessive Profit Recap Guard', () => {
  const promotedCatalysts: Array<[string, Partial<NewsItem>, 'corporate_catalyst' | 'geopolitics_trade']> = [
    [
      'Major payment processor cyberattack and bank-card data breach (CN)',
      {
        source: 'wallstreetcn',
        title: '意大利支付巨头Nexi遭黑客入侵：银行卡详情等交易数据外泄，事态已获控制',
        market: 'macro',
      },
      'corporate_catalyst',
    ],
    [
      'Major payment/banking ransomware data breach (EN)',
      {
        source: 'reuters',
        title: 'European payments giant hit by ransomware cyberattack, customer card details leaked',
        market: 'macro',
      },
      'corporate_catalyst',
    ],
    [
      'NATO airspace violation missile intercept (CN)',
      {
        source: 'wsj',
        title: '芬兰称其击落了侵犯北约领空的俄罗斯导弹',
        market: 'macro',
      },
      'geopolitics_trade',
    ],
    [
      'NATO airspace violation missile intercept (EN)',
      {
        source: 'wsj',
        title: 'Finland says it shot down Russian missile violating NATO airspace',
        market: 'macro',
      },
      'geopolitics_trade',
    ],
    [
      'Genuine quantified earnings despite macro headwind',
      {
        source: 'reuters',
        title: '尽管面临关税阻力，英伟达Q3营收同比暴增94%超预期',
        market: 'us',
        symbols: ['NVDA'],
      },
      'corporate_catalyst',
    ],
  ];

  it.each(promotedCatalysts)('promotes %s through push gate', (_label, item, expectedCategory) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe(expectedCategory);
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(priorityNews(item).pass).toBe(true);
  });

  const blockedNoise: Array<[string, Partial<NewsItem>]> = [
    [
      'Concessive unquantified profit-decline stock recap (CN)',
      {
        source: 'yahoo_finance_us',
        title: '尽管利润下降，亚马逊 (AMZN) 股价仍上涨',
        market: 'us',
        symbols: ['AMZN'],
      },
    ],
    [
      'Concessive unquantified profit-decline stock recap (EN)',
      {
        source: 'yahoo_finance_us',
        title: 'Amazon.com (AMZN) Shares Rose Despite Profit Decline',
        market: 'us',
        symbols: ['AMZN'],
      },
    ],
    [
      'Minor non-financial local cyber incident',
      {
        source: 'reuters',
        title: 'Municipal library system recovers from local ransomware outage',
        market: 'macro',
      },
    ],
  ];

  it.each(blockedNoise)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });
});

describe('Push Gate — Consumer Price Drops, Small Licensing Contracts, and Sovereign Investment Plans', () => {
  const leaks: Array<[string, Partial<NewsItem>]> = [
    [
      'Non-financial consumer lab-grown diamond price plunge',
      {
        source: 'wallstreetcn',
        title: '报告：培育钻石价格暴跌30%，准新娘们盯上5000美元以内的五克拉钻戒',
        market: 'macro',
        symbols: ['GOOGL'],
      },
    ],
    [
      'Meta small annual media licensing contract leak (1亿元 RMB)',
      {
        source: 'wallstreetcn',
        title: 'Meta新闻授权合同曝光，仅一家媒体的年费就超1亿元',
        market: 'macro',
        symbols: ['META'],
      },
    ],
    [
      'Mega-cap explicit sub-$1B commercial licensing deal',
      {
        source: 'reuters',
        title: 'Meta signs $15 million annual news licensing contract with publisher',
        market: 'us',
        symbols: ['META'],
      },
    ],
    [
      'Sovereign government shipbuilding investment plan (Chinese)',
      {
        source: 'nikkei',
        title: '日本计划投资 37 亿美元重振液化天然气运输船建造',
        content: 'Japan eyes $3.7bn in investment to revive LNG carrier construction',
        market: 'macro',
      },
    ],
    [
      'Sovereign government investment plan (English)',
      {
        source: 'nikkei',
        title: 'Japan plans to invest $3.7 billion to revive LNG carrier construction',
        market: 'macro',
      },
    ],
  ];

  it.each(leaks)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('preserves genuine equity >=5% moves, board buyback authorizations, and corporate >=$1B capex', () => {
    const valid: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '美股半导体指数暴跌6.2%，费城半导体指数创年内最大单日跌幅',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: '苹果宣布向美国投资5000亿美元扩建本土供应链与研发设施',
          market: 'us',
          symbols: ['AAPL'],
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '日本软银计划投资400亿美元扩大AI数据中心算力布局',
          market: 'macro',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'Apple board authorizes $100 billion share buyback program',
          market: 'us',
          symbols: ['AAPL'],
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of valid) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Non-Corporate Acquire Verb and Non-Financial Incident Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Political/cultural metaphorical acquire headline (FT)',
      {
        source: 'ft',
        title: '民主党获得了“耶稣讲的秘方”',
        content: '原始标题: Democrats acquire the ‘Jesus-speak secret sauce’',
        market: 'macro',
      },
    ],
    [
      'Stock analysis SEO stub with earnings/dividend keywords (Reuters)',
      {
        source: 'reuters',
        title: '0RCU.L 股票分析：预测、收益、股息',
        content: '0RCU.L Stock Analysis: Prediction, Earnings, Dividend   Reuters',
        market: 'us',
      },
    ],
    [
      'Local coal mine explosion without market/supply context (Reuters)',
      {
        source: 'reuters',
        title: '据当地媒体报道，印度梅加拉亚邦煤矿爆炸造成至少五名工人死亡',
        content: "At least five workers killed in coal mine explosion in India's Meghalaya, local media reported   Reuters",
        market: 'us',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows genuine corporate acquisitions and market-moving supply incidents', () => {
    const genuineItems: Array<Partial<NewsItem>> = [
      {
        source: 'bloomberg',
        title: 'Ares Fund to Acquire Green Energy Investor XPLR for $1 Billion',
        market: 'us',
      },
      {
        source: 'reuters',
        title: 'Nvidia acquires AI software startup',
        market: 'us',
      },
      {
        source: 'wsj',
        title: 'Acme Corp. acquires controlling stake in Beta Holdings for $1.2 billion',
        market: 'us',
      },
      {
        source: 'reuters',
        title: 'Coal mine explosion halts supply, coal stocks surge 6%',
        market: 'us',
      },
    ];

    for (const item of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe('corporate_catalyst');
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Component Price Surge Forecast & Non-Financial Feature Push Guard', () => {
  it('blocks investment-bank component price surge commentary and next-year price forecast from critical push alerts', async () => {
    const item: Partial<NewsItem> = {
      source: 'wallstreetcn',
      title: '高盛：今年存储芯片价格暴涨300%，明年电脑价格再涨10%',
      market: 'us',
    };
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('blocks non-mega-cap component or commodity price surges without equity/index subject from corporate_catalyst move alerts', () => {
    const item: Partial<NewsItem> = {
      source: 'wallstreetcn',
      title: 'DRAM存储芯片现货价格本月暴涨20%',
      market: 'us',
    };
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.coreEventCategory).not.toBe('corporate_catalyst');
  });

  it('continues to push genuine equity/index >=5% moves and mega-cap surges', () => {
    const equityMoves: Partial<NewsItem>[] = [
      { source: 'wallstreetcn', title: '美股标普指数暴跌5.8%', market: 'us' },
      { source: 'wallstreetcn', title: '英伟达暴涨6.5%，Q4营收指引超预期', market: 'us', symbols: ['NVDA.US'] },
    ];
    for (const item of equityMoves) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe('corporate_catalyst');
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Weekly Cumulative Wraps, Op-Ed Bylines, Stock-Picker Listicles, Unquantified Profit Recaps, and Non-Financial Columns', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Weekly cumulative multi-index market wrap (CN)',
      {
        source: 'wallstreetcn',
        title: '本周，标普累涨1.7%，道指涨1.8%，纳斯达克100指数涨0.6%。美股费城半导体指数累跌4.3%，存储芯片指数跌5.2%，光通信网络指数跌5.7%，半导体设备指数跌1.8%，科技股七巨头指数涨2.3%、超大市值科技股指数涨1.2%。 周四当天，美国股市提前收盘，标普500指数',
        market: 'btc',
      },
    ],
    [
      'Weekly cumulative index wrap (EN)',
      {
        source: 'marketwatch',
        title: 'S&P 500 rises 1.7% for the week while chip index drops 5.7% on the week',
        market: 'us',
      },
    ],
    [
      'Retail stock-picker listicle after policy news (CN)',
      {
        source: 'yahoo_finance_us',
        title: '新的人工智能芯片出口管制后，散户投资者正在关注3只国防股',
        content: '原始标题: Retail Investors Are Eyeing 3 Defense Stocks After New AI Chip Export Controls',
        market: 'us',
      },
    ],
    [
      'Trailing op-ed commentary tag (人民锐评)',
      {
        source: 'eastmoney',
        title: '美国的出口管制，中国的突破阶梯 | 人民锐评',
        market: 'a',
      },
    ],
    [
      'Unquantified profit-drop stock-move recap (CN + EN)',
      {
        source: 'yahoo_finance_us',
        title: '尽管利润下降，亚马逊 (AMZN) 股价仍上涨',
        content: '原始标题: Amazon (AMZN) Stock Climbs Despite Profit Drop',
        market: 'us',
      },
    ],
    [
      'FT Year-in-a-word lexicon column',
      {
        source: 'ft',
        title: '年份简述：曼彻斯特主义',
        content: '原始标题: Year in a word: Manchesterism',
        market: 'macro',
      },
    ],
    [
      'FT personal self-help question column',
      {
        source: 'ft',
        title: 'Can a bit more discipline liberate me in 2027?',
        market: 'macro',
      },
    ],
    [
      'SCMP FIRE personal-finance question/explainer column',
      {
        source: 'scmp',
        title: 'Can FIRE work in China? Why young investors are struggling to find financial freedom',
        market: 'macro',
      },
    ],
    [
      'FT UK NHS pension HR retention feature',
      {
        source: 'ft',
        title: 'NHS养老金能否成为其留住员工的秘密武器？',
        market: 'macro',
      },
    ],
    [
      'Nikkei consumer stationery lifestyle feature',
      {
        source: 'nikkei',
        title: '人工智能时代中国年轻人回归手写笔记本',
        market: 'macro',
      },
    ],
    [
      'Nikkei K-pop entertainment feature',
      {
        source: 'nikkei',
        title: '土耳其的韩国流行音乐风格 Manifest 面临政府打压',
        market: 'macro',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s at push gate', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('continues to ingest and push genuine macro, earnings, and geopolitical catalysts', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'ft',
          title: '霍尔木兹袭击导致“灾难性”石油泄漏',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'reuters',
          title: 'Apple reports quarterly profit of $25 billion, beats expectations',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'Tesla shares plunge 8% after Q4 deliveries miss forecasts',
          market: 'us',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      expect(isHighSignalNews(item).pass).toBe(true);
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
    }

    expect(isHighSignalNews({
      source: 'wallstreetcn',
      title: '多家支付机构银企直联端口遭入侵？有机构回应：近期确实受到攻击',
      market: 'macro',
    }).pass).toBe(true);
  });
});

describe('non-USD multi-billion M&A sizing and op-ed column gate', () => {
  it('blocks trailing Chinese op-ed commentary column badges across ingestion and push gates', async () => {
    const opEds: Array<Partial<NewsItem>> = [
      {
        source: 'eastmoney',
        title: '美国的出口管制，中国的突破阶梯 | 人民锐评',
        market: 'a',
      },
      {
        source: 'eastmoney',
        title: '稳汇率政策信号明确 — 央视热评',
        market: 'macro',
      },
      {
        source: 'wallstreetcn',
        title: '关税冲击下的产业链韧性 | 新华时评',
        market: 'macro',
      },
    ];

    for (const item of opEds) {
      expect(isHighSignalNews(item)).toMatchObject({ pass: false, reason: 'commentary_or_explainer' });
      expect(priorityNews(item).pass).toBe(false);
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(false);
      expect(scored.score).toBeLessThan(75);

      await pushRawNewsToSubscribers(makeNews(item));
    }
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('promotes >=$1B equivalent non-USD M&A and financing headlines', () => {
    const majorNonUsdDeals: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '三井住友金融集团（SMFG）计划收购Yes Bank，拟投入超过1.3万亿日元。（日经新闻）',
          market: 'macro',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'reuters',
          title: 'European lender signs €2.5 billion acquisition agreement',
          market: 'macro',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'bloomberg',
          title: 'Konecta 与贷方达成削减 11 亿欧元债务并融资的协议',
          market: 'us',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of majorNonUsdDeals) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
      expect(priorityNews(item).pass).toBe(true);
    }
  });

  it('does not promote sub-billion non-USD deals as >=$1B catalysts', () => {
    const smallNonUsdDeals: Array<Partial<NewsItem>> = [
      {
        source: 'wallstreetcn',
        title: '某公司拟投入100亿日元收购软件子公司股权',
        market: 'macro',
      },
      {
        source: 'reuters',
        title: 'Midcap firm announces 10 billion yen share repurchase',
        market: 'macro',
      },
      {
        source: 'wallstreetcn',
        title: '某公司签署7.8亿港元合作协议',
        market: 'hk',
      },
    ];

    for (const item of smallNonUsdDeals) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(false);
      expect(priorityNews(item).pass).toBe(false);
    }
  });
});

describe('Calendar-Year Cumulative Move and Pre-Report Preview Push Guard', () => {
  const calendarYearFalsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Apple 2026 YTD move + January report preview ("must show")',
      {
        source: 'yahoo_finance_us',
        title: '苹果 2026 年股价上涨 27.5%。其 1 月份报告必须显示内存压力已达顶峰',
        content: 'Key TakeawaysApple shares are up 27. 5% in 2026 heading into the final trading days.\n\n原始标题: Apple Is Up 27.5% in 2026. Its January Report Must Show the Memory Squeeze Is Peaking',
        url: 'https://www.tikr.com/blog/apple-is-up-27-5-in-2026-its-january-report-must-show-the-memory-squeeze-is-peaking?ref=yahoofinance',
        market: 'us',
        symbols: ['AAPL'],
      },
    ],
    [
      'Meta 2026 YTD move + Evercore 2030 revenue projection',
      {
        source: 'yahoo_finance_us',
        title: 'Muse Hype 推动 Meta 在 2026 年上涨 13.3%。到 2030 年，Evercore 每年的收入将达到 450 亿美元',
        content: 'Key TakeawaysMeta stock is up 13. 3% in 2026 and sits within 6% of its 52-week high.\n\n原始标题: Meta Is Up 13.3% in 2026 on Muse Hype. Evercore Sees $45 Billion a Year From It by 2030',
        url: 'https://www.tikr.com/blog/meta-is-up-13-3-in-2026-on-muse-hype-evercore-sees-45-billion-a-year-from-it-by-2030?ref=yahoofinance',
        market: 'us',
        symbols: ['META'],
      },
    ],
    [
      'Non-blog Reuters/Yahoo headline summarizing calendar-year return without intraday catalyst',
      {
        source: 'yahoo_finance_us',
        title: '英伟达在 2026 年上涨 42.3%，市值稳居全球前列',
        content: '原始标题: Nvidia Stock Gained 42.3% in 2026 as AI Spending Persisted',
        market: 'us',
        symbols: ['NVDA'],
      },
    ],
  ];

  it.each(calendarYearFalsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows dated or intraday >=5% moves in the same year', () => {
    const genuineMoves: Partial<NewsItem>[] = [
      {
        source: 'reuters',
        title: '2026年12月28日苹果股价暴跌8%，因供应链中断预警',
        market: 'us',
        symbols: ['AAPL'],
      },
      {
        source: 'reuters',
        title: 'Apple shares plunge 8% today in 2026 after guidance cut',
        market: 'us',
        symbols: ['AAPL'],
      },
    ];

    for (const item of genuineMoves) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe('corporate_catalyst');
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Completed-period returns and intraday price moves', () => {
  it('keeps the WallstreetCN Japan and Korea year-end recap out of push notifications', async () => {
    const item = makeNews({
      source: 'wallstreetcn',
      title: '日韩股市2026年收官！日经225指数、韩国KOSPI指数全年均涨超20%',
      content: '日经225指数全年收涨21%；韩国KOSPI指数全年收涨近23%。个股方面，三星电子股价全年收涨逾46%，SK海力士收涨逾72%。日韩股市明日、后日休市。',
    });
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(scored.coreEventCategory).toBeUndefined();
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(item);
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    '标普500指数2026年全年收涨18%',
    '日经225指数全年收涨21%；韩国KOSPI指数全年收涨近23%',
    '日经225指数全年收涨3%，韩国KOSPI指数收涨近23%',
    '三星电子股价全年收涨逾46%',
    '英伟达年度涨幅达到60%',
    '纳指上半年收跌逾8%',
    '上半年，标普500指数大涨12%',
    '下半年日经225指数录得涨幅超12%',
    '特斯拉股价下半年大涨32%',
    '恒生指数半年度跌幅超12%',
    '道指全季收涨7.5%',
    '美股季度收官，纳指收涨8%',
    '标普500指数第四季度收跌6%',
    '沪指全月收跌近6%',
    '沪指全月收涨11%，深成指收涨14%，创业板指收涨16%',
    '深成指月度涨幅达8%',
    '英伟达今日盘中涨1%但全年收涨逾46%',
    'Nikkei 225 finished 2026 up 21% for the full year',
    'S&P 500 closed the year up 18%',
    'Nasdaq ended 2026 down 12%',
    'Nvidia shares close the year up 60%',
    'For the full year, Nvidia shares jump 60%',
    'Nvidia shares surge 60% for the full year',
    'Tesla stock plunges 30% for the year',
    'Tesla shares drop 18% in the first half',
    'Nasdaq full-year gains jump 18%',
    'Nvidia shares drop 1% today but surge 60% for the year',
  ])('does not promote a completed-period return in "%s"', title => {
    const item = { source: 'reuters', title };
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
    expect(priorityNews(item).pass).toBe(false);
  });

  it.each([
    '三星电子今日盘中大涨8%，全年收涨逾46%',
    '三星电子全年收涨逾46%，今日盘中大涨8%',
    'Nvidia surges 7% today, up 60% for the full year',
    '日经225指数今日盘中暴跌6%',
    '日经225指数全年收涨21%，韩国KOSPI指数单日收跌6%',
    '英伟达股价单日收涨5.2%',
    '英伟达今日大涨8%并将全年涨幅扩大至60%',
    '英伟达今日大涨8%并将全年累计涨幅扩大至60%',
    '纳指全年下跌7%后今日盘中暴涨8%',
    'Nvidia surges 7% today and jumps 60% for the year',
    'Nvidia shares surge 7% on the year’s final trading day',
    '英伟达年度股东大会后股价大涨7%',
    '英伟达Q4营收超预期并上调全年业绩指引',
    'Nvidia raises full-year guidance after Q4 earnings beat',
  ])('preserves a single-session move or earnings catalyst in "%s"', title => {
    const item = { source: 'reuters', title };
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
    expect(priorityNews(item).pass).toBe(true);
  });
});

describe('Undisclosed Commercial Licensing Deals and Retail Takeaways Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Motley Fool TrueCut licensing deal leak (Pixelworks + Meta)',
      {
        source: 'yahoo_finance_us',
        title: 'Pixelworks 与 Meta 签署 TrueCut 许可协议',
        content: 'Pixelworks signed a multiyear deal to license its TrueCut Motion technology for Meta\'s VR devices.\n\n原始标题: Pixelworks Signs TrueCut Licensing Deal With Meta',
        url: 'https://www.fool.com/earnings/takeaways/2026/12/27/pixelworks-3-key-takeaways-for-long-term-investors/',
        market: 'us',
        symbols: ['META'],
      },
    ],
    [
      'Undisclosed mega-cap licensing deal on wire without blog URL',
      {
        source: 'reuters',
        title: 'Pixelworks 与 Meta 签署 TrueCut 许可协议',
        content: '原始标题: Pixelworks Signs TrueCut Licensing Deal With Meta',
        market: 'us',
        symbols: ['META'],
      },
    ],
    [
      'Undisclosed mega-cap cloud contract without financial size',
      {
        source: 'reuters',
        title: 'SmallVendor Signs Multiyear Cloud Contract With Amazon',
        market: 'us',
        symbols: ['AMZN'],
      },
    ],
    [
      'Sub-billion mega-cap licensing deal ($200M)',
      {
        source: 'reuters',
        title: 'Vendor signs $200 million patent licensing deal with Apple',
        market: 'us',
        symbols: ['AAPL'],
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts and priority news', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    await pushVipBreakingNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows >=$1B licensing deals, >=70亿 RMB contracts, and mega-cap M&A/buybacks', () => {
    const genuineItems: Array<Partial<NewsItem>> = [
      {
        source: 'reuters',
        title: 'Meta signs $2 billion AI chip licensing deal with Nvidia',
        market: 'us',
      },
      {
        source: 'wallstreetcn',
        title: '宁德时代：签订锂电设备采购合同，金额120亿元',
        market: 'a',
      },
      {
        source: 'reuters',
        title: 'Microsoft announces acquisition of AI infrastructure startup',
        market: 'us',
      },
    ];

    for (const item of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe('corporate_catalyst');
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Debt Distress, BoJ Meeting Summaries, Maritime Strikes, and Payment Cyberattack Push Catalysts', () => {
  const realCatalysts: Array<[string, Partial<NewsItem>, string]> = [
    [
      'Corporate bond extension setback and grace period distress',
      {
        source: 'eastmoney',
        title: '万科企业盘中跌超10% 两笔中票展期受阻获宽限期',
        market: 'a',
      },
      'corporate_catalyst',
    ],
    [
      'Corporate payment-account cyberattack',
      {
        source: 'eastmoney',
        title: '金蝶国际一度跌近9% 多家银企直联支付账户遭攻击 ERP系统成关注焦点',
        market: 'hk',
      },
      'corporate_catalyst',
    ],
    [
      'BoJ December meeting summary on weak yen and inflation',
      {
        source: 'reuters',
        title: '12 月会议摘要显示，日本央行讨论日元疲软对通胀的影响',
        content: '原始标题: BOJ debated weak yen\'s impact on inflation in Dec, summary shows',
        market: 'macro',
      },
      'central_bank',
    ],
    [
      'BoJ December meeting warning on weak yen',
      {
        source: 'bloomberg',
        title: '日本央行在 12 月会议上表达了对日元疲软的担忧',
        content: '原始标题: BOJ Flagged Concerns Over Weak Yen During December Meeting',
        market: 'macro',
      },
      'central_bank',
    ],
    [
      'Maritime oil tanker struck by projectile near Oman',
      {
        source: 'reuters',
        title: 'UKMTO称，阿曼海塞卜附近的油轮被不明弹丸击中',
        content: '原始标题: UKMTO says tanker hit by unknown projectile off Oman\'s Khasab',
        market: 'macro',
      },
      'geopolitics_trade',
    ],
  ];

  it.each(realCatalysts)('promotes %s as push-eligible', async (_label, item, expectedCategory) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe(expectedCategory);
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(priorityNews(item).pass).toBe(true);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).toHaveBeenCalled();
  });

  it('keeps negated default claims and unrelated non-financial cyber/shipping stories blocked', async () => {
    const negatives: Partial<NewsItem>[] = [
      {
        source: 'eastmoney',
        title: '万科回应称不会违约，将按期完成债券兑付',
        market: 'a',
      },
      {
        source: 'reuters',
        title: '2025年全球商船交付量增长5%',
        market: 'macro',
      },
      {
        source: 'wallstreetcn',
        title: '某地医院信息系统遭攻击，已报警处理',
        market: 'a',
      },
      {
        source: 'google_news_macro',
        title: '上田讲话：日本央行行长讨论加息预期后的政策前景 - FXStreet',
        content: '原始标题: Ueda Speech: BoJ Governor discusses policy outlook after the expected interest rate hike - FXStreet',
        market: 'macro',
      },
    ];

    for (const item of negatives) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(false);
      expect(scored.score).toBeLessThan(75);
    }
  });
});

describe('Crypto Non-Price Network & Mining Metric Push Guard', () => {
  const nonPriceMetrics: Array<[string, Partial<NewsItem>]> = [
    [
      'Bitcoin mining difficulty drop 5.9% (bilingual)',
      {
        source: 'theblock',
        title: '比特币挖矿难度下降 5.9%，2026 年首次出现下降',
        content:
          "Miner revenue hit an all-time low earlier this month, per Luxor's hashprice estimate, as more and more BTC miners pivot to AI.\n\n原始标题: Bitcoin mining difficulty drops 5.9%, making 2026 its first down year ever",
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
    [
      'Bitcoin network hashrate plunge 12%',
      {
        source: 'coindesk',
        title: 'Bitcoin hashrate plunges 12% amid winter storm curtailments',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
    [
      'Ethereum gas fees surge 45%',
      {
        source: 'cointelegraph',
        title: 'Ethereum gas fees surge 45% as on-chain minting spikes',
        market: 'btc',
        symbols: ['ETH'],
      },
    ],
    [
      'Bitcoin holds steady as mining difficulty drops 6%',
      {
        source: 'theblock',
        title: 'Bitcoin holds steady near $95,000 as mining difficulty drops 6%',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
    [
      'Non-equity drop with "slowdown" substring must not match Dow index',
      {
        source: 'cointelegraph',
        title: 'Bitcoin transaction fees drop 8% during winter slowdown',
        market: 'btc',
        symbols: ['BTC'],
      },
    ],
  ];

  it.each(nonPriceMetrics)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still promotes genuine >=5% crypto spot price moves even when paired with secondary clauses', () => {
    const genuineCryptoMoves: Partial<NewsItem>[] = [
      {
        source: 'coindesk',
        title: 'Bitcoin plunges 8% as spot ETF outflows accelerate',
        market: 'btc',
        symbols: ['BTC-USD'],
      },
      {
        source: 'wallstreetcn',
        title: '比特币跌超6%，跌破90000美元关口',
        market: 'btc',
        symbols: ['BTC'],
      },
      {
        source: 'theblock',
        title: 'Bitcoin surges past $100k, jumps 6% on ETF inflows',
        market: 'btc',
        symbols: ['BTC'],
      },
      {
        source: 'coindesk',
        title: 'Bitcoin plunges 8% as mining difficulty drops 5.9%',
        market: 'btc',
        symbols: ['BTC'],
      },
    ];

    for (const item of genuineCryptoMoves) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe('crypto_shock');
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Central bank meeting previews and released minutes', () => {
  const original = "Fed Minutes Will Offer Clues on Possible January Rate Hike - Barron's";

  it.each([
    {
      title: '美联储会议纪要将提供一月份可能加息的线索 - 《巴伦周刊》',
      content: `原始标题: ${original}`,
    },
    { title: '美联储会议纪要将提供一月份可能加息的线索' },
    { title: '美联储会议纪要料将给出3月可能降息的线索' },
    { title: '欧洲央行议息会议将释放有关下月可能降息的信号' },
    { title: original },
    { title: 'FOMC minutes set to provide hints on potential March rate cut' },
    { title: 'ECB meeting will give signals about a possible rate cut' },
    { title: '美联储会议纪要与一月份加息', content: `原始标题: ${original}` },
    { title: '日本央行委员支持进一步加息' },
  ])('rejects speculation in $title', headline => {
    const item = { source: 'google_news_macro', ...headline };
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: 'speculation' });
    expect(priorityNews(item).pass).toBe(false);
  });

  it.each([
    '美联储会议纪要显示官员讨论在通胀反弹时进一步加息',
    'Fed meeting minutes show officials debated a 25 bps rate hike amid inflation risks',
    'Fed minutes show officials debated a possible January rate hike',
    '日本央行12月会议摘要显示部分委员支持进一步加息',
    '美联储宣布加息25个基点',
  ])('keeps released minutes and decisions eligible: %s', title => {
    const item = { source: 'google_news_macro', title };
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: true, coreEventCategory: 'central_bank' });
    expect(priorityNews(item)).toEqual({ pass: true, category: 'macro' });
  });
});

describe('Rate-Hike/Cut Bet Speculation Push Guard', () => {
  const rateBetWraps: Array<[string, Partial<NewsItem>]> = [
    [
      'Reuters gold wrap citing Fed rate-hike bets (1%)',
      {
        source: 'reuters',
        title: '美联储加息押注金价下跌 1%，美元坚挺承压',
        market: 'macro',
      },
    ],
    [
      'CNBC gold wrap citing firmer dollar and Fed rate-hike bets',
      {
        source: 'cnbc',
        title: '美元坚挺、美联储加息押注令金价下跌',
        market: 'macro',
      },
    ],
    [
      'Google News Macro syndicated CNBC gold wrap',
      {
        source: 'google_news_macro',
        title: '美元坚挺、美联储加息押注拖累金价下跌 - CNBC',
        market: 'macro',
      },
    ],
    [
      'Google News Macro syndicated Reuters Chinese gold wrap',
      {
        source: 'google_news_macro',
        title: '美元坚挺、美联储加息押注打压金价下滑 - 路透中文网',
        market: 'macro',
      },
    ],
    [
      'English gold wrap on Fed rate hike bets',
      {
        source: 'reuters',
        title: 'Gold dips 1% on Fed rate hike bets, firm dollar',
        market: 'macro',
      },
    ],
    [
      'English gold wrap on traders betting on Fed rate hikes',
      {
        source: 'cnbc',
        title: 'Gold slips as traders bet on Fed rate hikes',
        market: 'macro',
      },
    ],
    [
      'Chinese gold wrap on market betting on Fed rate hike',
      {
        source: 'bloomberg',
        title: '金价下跌1%，因市场押注美联储加息',
        market: 'macro',
      },
    ],
  ];

  it.each(rateBetWraps)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.rejectReason).toBe('speculation');
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('preserves genuine macro releases that also mention Fed rate-hike bets', () => {
    const genuineMacro: Array<Partial<NewsItem>> = [
      {
        source: 'reuters',
        title: '美国CPI同比上涨3.5%超预期，推升美联储加息押注',
        market: 'macro',
      },
      {
        source: 'bloomberg',
        title: 'US CPI rises 3.5% YoY, beating estimates and boosting Fed rate-hike bets',
        market: 'macro',
      },
    ];

    for (const item of genuineMacro) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe('macro_data');
      expect(scored.score).toBeGreaterThanOrEqual(75);
      expect(priorityNews(item)).toEqual({ pass: true, category: 'macro' });
    }
  });

  it('keeps browser NewsQualityFilter.priorityNews consistent on rate-hike bets vs genuine CPI', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const browserFilter = require('../public/js/news-quality-filter.js') as {
      priorityNews(item: Partial<NewsItem>): { pass: boolean; reason?: string; category?: string };
    };
    expect(browserFilter.priorityNews({
      source: 'reuters',
      title: '美联储加息押注金价下跌 1%，美元坚挺承压',
    }).pass).toBe(false);
    expect(browserFilter.priorityNews({
      source: 'reuters',
      title: 'Gold dips 1% on Fed rate hike bets, firm dollar',
    }).pass).toBe(false);
    expect(browserFilter.priorityNews({
      source: 'reuters',
      title: '美国CPI同比上涨3.5%超预期，推升美联储加息押注',
    })).toEqual({ pass: true, category: 'macro' });
  });
});

describe('Military Strikes, Controller Detention, and Prosecutor Chip-Transfer Charges Push Catalysts', () => {
  const realCatalysts: Array<[string, Partial<NewsItem>, string]> = [
    [
      'US precision military strike announcement',
      {
        source: 'cnbc',
        title: '特朗普称美国对古巴发动“精确打击”',
        content: '原始标题: Trump says US launched precision strike on Cuba',
        market: 'us',
      },
      'geopolitics_trade',
    ],
    [
      'Defense secretary fighter-jet strike report with futures reaction',
      {
        source: 'wallstreetcn',
        title: '美防长称F-35战机对古巴实施打击',
        market: 'macro',
      },
      'geopolitics_trade',
    ],
    [
      'US equity futures drop on military precision strike',
      {
        source: 'wallstreetcn',
        title: '美股股指期货短线跳水，纳指期货跌幅扩大至1%，标普500指数期货跌约0.5%。特朗普表示，美国军方已对古巴发动精确打击。',
        market: 'us',
      },
      'geopolitics_trade',
    ],
    [
      'Listed-company actual controller criminal detention',
      {
        source: 'eastmoney',
        title: '*ST高科：部分实际控制人因涉嫌挪用资金被刑事拘留',
        market: 'a',
      },
      'corporate_catalyst',
    ],
    [
      'Prosecutor charges over Nvidia AI chip transfers',
      {
        source: 'reuters',
        title: '新加坡检察官指控 Megaspeed 涉嫌与 Nvidia 芯片相关的案件',
        content: '原始标题: Singapore prosecutors charge Megaspeed in case linked to Nvidia AI chips',
        market: 'us',
      },
      'corporate_catalyst',
    ],
    [
      'Sovereign lawsuit over Nvidia AI chip transfers',
      {
        source: 'ft',
        title: '新加坡就 Nvidia 芯片转让向 Megaspeed 提起诉讼',
        market: 'us',
      },
      'corporate_catalyst',
    ],
  ];

  it.each(realCatalysts)('promotes %s as push-eligible', async (_label, item, expectedCategory) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe(expectedCategory);
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(priorityNews(item).pass).toBe(true);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).toHaveBeenCalled();
  });

  it('keeps negated detentions and non-corporate criminal blotters blocked', async () => {
    const negatives: Partial<NewsItem>[] = [
      {
        source: 'eastmoney',
        title: '某公司澄清：实际控制人未被刑事拘留，已解除留置',
        market: 'a',
      },
      {
        source: 'wallstreetcn',
        title: '某地警方通报：一名男子因涉嫌盗窃被检方起诉',
        market: 'a',
      },
      {
        source: 'reuters',
        title: '以色列军官因伊朗袭击而被起诉',
        market: 'macro',
      },
    ];

    for (const item of negatives) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(false);
      expect(scored.score).toBeLessThan(75);
      await pushRawNewsToSubscribers(makeNews(item));
    }
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });
});

describe('Geopolitical Diplomatic Reaction, Annual Delisting Tally, and Family Advice Push Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Foreign Ministry Q&A on military strike',
      {
        source: 'wallstreetcn',
        title: '外交部发言人就美国对古巴发动打击答记者问',
        market: 'macro',
      },
    ],
    [
      'Lawmaker criticism of air strike',
      {
        source: 'wallstreetcn',
        title: '美议员批评特朗普对古巴发动空袭',
        market: 'macro',
      },
    ],
    [
      'Diplomatic condemnation of air strike',
      {
        source: 'wallstreetcn',
        title: '古巴驻多国大使及使团谴责美国空袭',
        market: 'macro',
      },
    ],
    [
      'Foreign ministry statement condemning missile strike as unacceptable',
      {
        source: 'wallstreetcn',
        title: '古巴外交部就美国导弹袭击发表声明：不可接受',
        market: 'macro',
      },
    ],
    [
      'Third-party country urging halt to air strikes',
      {
        source: 'wallstreetcn',
        title: '意大利敦促美国停止空袭',
        market: 'macro',
      },
    ],
    [
      'Foreign politician calling for UN action against air strikes',
      {
        source: 'wallstreetcn',
        title: '梅朗雄：法国应在联合国采取行动制止空袭',
        market: 'macro',
      },
    ],
    [
      'English diplomatic condemnation of launched missile strikes',
      {
        source: 'reuters',
        title: 'Cuba condemns US missile strikes launched on Havana as unacceptable',
        market: 'macro',
      },
    ],
    [
      'Annual market-wide delisting statistics roundup',
      {
        source: 'eastmoney',
        title: '年内29股退市！财务退占比近半 另有8股等待摘牌',
        market: 'a',
      },
    ],
    [
      'MarketWatch Moneyist family dispute advice column',
      {
        source: 'marketwatch',
        title: '我哥哥收留了我们的父亲——现在他要把我的姐妹们赶出我们家。我能做些什么？',
        market: 'us',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('still allows concrete military strikes, retaliatory escalations, and single-company delisting decisions', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '美股股指期货短线跳水，纳指期货跌幅扩大至1%。特朗普表示，美国军方已对古巴发动空袭。',
          market: 'us',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'reuters',
          title: 'Iran condemns US sanctions and retaliates with Strait of Hormuz blockade',
          market: 'macro',
        },
        'geopolitics_trade',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '某公司：收到上交所关于公司股票终止上市的决定，公司股票将被强制退市并摘牌',
          market: 'a',
        },
        'corporate_catalyst',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});

describe('Small RMB Share-Count Buybacks, Penny Delisting Risk Notices & Retrospective Tallies Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Small RMB buyback quoting >=1亿股 share count (南极电商 3-5亿元 / 1.31亿股)',
      {
        source: 'wallstreetcn',
        title: '南极电商：拟以3亿元至5亿元回购股份，价格不超过3.81元/股，用于注销并减少注册资本。按价格上限测算，预计回购7874.02万股至1.31亿股，约占总股本3.21%至5.35%。回购期限为股东会审议通过之日起12个月内，资金来源为自有资金及自筹资金。',
        market: 'a',
      },
    ],
    [
      'Small RMB stake increase quoting >=1亿股 share count (广田集团 1.51亿元 / 1.32亿股)',
      {
        source: 'wallstreetcn',
        title: '广田集团：深投控12月24日至28日以集中竞价方式累计增持公司股份1.32亿股，占总股本3.52%，增持金额1.51亿元（不含交易费用）；深投控及一致行动人合计持股比例由0.29%升至3.81%，增持计划尚未实施完毕。',
        market: 'a',
      },
    ],
    [
      'Routine A-share <1 RMB closing price delisting risk notice (中公教育)',
      {
        source: 'wallstreetcn',
        title: '中公教育：股票收盘价首次低于1元，存在被终止上市风险',
        market: 'a',
      },
    ],
    [
      'Routine *ST <1 RMB delisting risk notice (ST华谊)',
      {
        source: 'eastmoney',
        title: 'ST华谊：股价再次低于1元 存终止上市风险',
        market: 'a',
      },
    ],
    [
      'Retrospective annual market delisting countup (年内29股退市)',
      {
        source: 'eastmoney',
        title: '年内29股退市！财务退占比近半 另有8股等待摘牌',
        market: 'a',
      },
    ],
    [
      'CNBC Chinese premarket rundown bulletin (盘前概要)',
      {
        source: 'cnbc',
        title: '盘前概要：2026 年 12 月 28 日',
        content: '原始标题: Premarket Rundown: December 28, 2026',
        market: 'us',
      },
    ],
    [
      'MarketWatch clickbait explainer tail (方法如下 / Here’s how)',
      {
        source: 'marketwatch',
        title: '谷歌刚刚令人惊讶地在人工智能领域卷土重来。方法如下。',
        content: '原始标题: Google just made a surprising AI comeback. Here’s how.',
        market: 'us',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('rejects premarket rundown and clickbait "方法如下" in isHighSignalNews', () => {
    expect(isHighSignalNews({
      source: 'cnbc',
      title: '盘前概要：2026 年 12 月 28 日',
      market: 'us',
    }).pass).toBe(false);
    expect(isHighSignalNews({
      source: 'marketwatch',
      title: '谷歌刚刚令人惊讶地在人工智能领域卷土重来。方法如下。',
      market: 'us',
    }).pass).toBe(false);
  });

  it('still allows GameStop 6亿股 offering without explicit small RMB amount and actual exchange delisting decisions', () => {
    const genuineShareCount = scoreNewsImportance({
      source: 'google_news',
      title: 'GameStop 申请发行 6 亿股新股',
      market: 'us',
      symbols: ['GME.US'],
    });
    expect(genuineShareCount.pushEligible).toBe(true);
    expect(genuineShareCount.coreEventCategory).toBe('corporate_catalyst');

    const actualDelisting = scoreNewsImportance({
      source: 'wallstreetcn',
      title: '某公司：收到上交所关于公司股票终止上市的决定，公司股票将被强制退市并摘牌',
      market: 'a',
    });
    expect(actualDelisting.pushEligible).toBe(true);
    expect(actualDelisting.coreEventCategory).toBe('corporate_catalyst');
    expect(actualDelisting.score).toBeGreaterThanOrEqual(75);
  });
});

describe('Sovereign Arms-Tally Approval, Pundit Reaction & Mid-Headline Why Explainer Guard', () => {
  const falsePositives: Array<[string, Partial<NewsItem>]> = [
    [
      'Sovereign annual arms-export approval tally (德国2026年获批出口武器装备总额创新高)',
      {
        source: 'wallstreetcn',
        title: '德国2026年获批出口武器装备总额创新高',
        content: '德国经济部发布的数据显示，截至本月3日德国政府2026年已批准总额207.1亿欧元的武器装备出口，远超2024年创下的全年134亿欧元的此前最高纪录。',
        market: 'macro',
      },
    ],
    [
      'CNBC TV guest market-reaction commentary (维多利亚·格林谈市场对...的反应)',
      {
        source: 'cnbc',
        title: '维多利亚·格林谈市场对美国对古巴精确打击的反应',
        content: 'Victoria Greene on market reaction to U.S. precision strike on Cuba   CNBC',
        market: 'us',
      },
    ],
    [
      'English-only CNBC guest market-reaction headline',
      {
        source: 'cnbc',
        title: 'Victoria Greene on market reaction to U.S. precision strike on Cuba',
        market: 'us',
      },
    ],
    [
      'MarketWatch multi-sentence ". Why" / "。为什么" explainer headline',
      {
        source: 'marketwatch',
        title: '美国空袭古巴。为什么科技股已经下跌。',
        content: 'Who will get chips now that U.S. restrictions look like they’re here to stay.\n\n原始标题: U.S. strikes Cuba. Why tech stocks were already falling.',
        market: 'us',
      },
    ],
  ];

  it.each(falsePositives)('blocks %s from push alerts', async (_label, item) => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.score).toBeLessThan(75);
    expect(priorityNews(item).pass).toBe(false);

    await pushRawNewsToSubscribers(makeNews(item));
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });

  it('rejects pundit market-reaction commentary and mid-headline Why explainers in isHighSignalNews', () => {
    expect(isHighSignalNews({
      source: 'cnbc',
      title: '维多利亚·格林谈市场对美国对古巴精确打击的反应',
      content: 'Victoria Greene on market reaction to U.S. precision strike on Cuba   CNBC',
      market: 'us',
    }).pass).toBe(false);
    expect(isHighSignalNews({
      source: 'marketwatch',
      title: '美国空袭古巴。为什么科技股已经下跌。',
      content: '原始标题: U.S. strikes Cuba. Why tech stocks were already falling.',
      market: 'us',
    }).pass).toBe(false);
  });

  it('still allows genuine corporate drug/export approvals and direct military strike news', () => {
    const genuineItems: Array<[Partial<NewsItem>, string]> = [
      [
        {
          source: 'wallstreetcn',
          title: '恒瑞医药：1类创新药HRS-3095片获批开展III期临床试验',
          market: 'a',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '英伟达对华定制AI芯片出口获批',
          market: 'us',
        },
        'corporate_catalyst',
      ],
      [
        {
          source: 'wallstreetcn',
          title: '美股股指期货短线跳水，纳指期货跌幅扩大至1%，美国对古巴实施空袭打击',
          market: 'us',
        },
        'geopolitics_trade',
      ],
    ];

    for (const [item, expectedCategory] of genuineItems) {
      const scored = scoreNewsImportance(item);
      expect(scored.pushEligible).toBe(true);
      expect(scored.coreEventCategory).toBe(expectedCategory);
      expect(scored.score).toBeGreaterThanOrEqual(75);
    }
  });
});


describe('Mega-cap cyber incidents', () => {
  const confirmed: Partial<NewsItem>[] = [
    { source: 'wallstreetcn', market: 'a', title: '谷歌称黑客在数据泄露事件中窃取两款 Gemini AI 模型代码' },
    { source: 'reuters', market: 'us', title: 'Google says hackers stole code for two Gemini AI models in data breach' },
    { source: 'reuters', market: 'us', title: 'Microsoft confirms ransomware attack disrupted cloud services' },
    { source: 'wallstreetcn', market: 'hk', title: '腾讯确认遭受大规模网络攻击' },
    { source: 'reuters', market: 'us', title: 'Apple discloses data breach affecting millions of customers' },
    { source: 'reuters', market: 'us', title: 'Hackers stole Nvidia source code' },
    { source: 'wallstreetcn', market: 'us', title: '微软确认其 AI 模型权重被盗' },
  ];

  it.each(confirmed)('promotes $title as a corporate catalyst', item => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
    expect(scored.score).toBeGreaterThanOrEqual(80);
    expect(priorityNews(item)).toEqual({ pass: true, category: 'catalyst' });
  });

  const blocked: Partial<NewsItem>[] = [
    { source: 'wallstreetcn', market: 'macro', title: '谷歌：没有迹象表明攻击者访问了其他模型。' },
    { source: 'reuters', market: 'us', title: 'Google says no evidence attackers accessed other AI models' },
    { source: 'wallstreetcn', market: 'macro', title: '印度央行计划收紧网络安全监管' },
    { source: 'wallstreetcn', market: 'macro', title: 'AI辅助网络攻击对银行业冲击有多大？有银行拟设专门部门，网安投入或增加' },
    { source: 'reuters', market: 'us', title: 'Small regional retailer investigates possible data breach' },
    { source: 'reuters', market: 'us', title: 'Small regional retailer confirms ransomware attack disrupted services' },
    { source: 'wallstreetcn', market: 'us', title: '微软否认遭受网络攻击或发生数据泄露' },
    { source: 'wallstreetcn', market: 'us', title: '谷歌称黑客并未窃取 AI 模型代码' },
    { source: 'reuters', market: 'us', title: "Google says its source code wasn't stolen" },
    { source: 'reuters', market: 'us', title: 'Google says no evidence hackers stole AI model code' },
    { source: 'reuters', market: 'us', title: 'Microsoft investigates possible ransomware attack' },
    { source: 'reuters', market: 'us', title: 'Google warns of ransomware attacks targeting banks' },
    { source: 'reuters', market: 'us', title: 'Microsoft confirms it blocked a ransomware attack' },
    { source: 'wallstreetcn', market: 'us', title: '谷歌披露数据泄露风险防范措施' },
    { source: 'reuters', market: 'us', title: 'Google updates cloud services; regional retailer confirms data breach' },
  ];

  it.each(blocked)('blocks $title', item => {
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
    expect(priorityNews(item).pass).toBe(false);
  });

  it('keeps reports of a possible attack behind the speculation gate', () => {
    const item: Partial<NewsItem> = {
      source: 'reuters', market: 'us', title: 'Reportedly hackers may have targeted Google cloud servers',
    };
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: 'speculation' });
  });
});

describe('Billion-dollar corporate settlements and litigation outcomes', () => {
  const confirmed: Partial<NewsItem>[] = [
    { source: 'wallstreetcn', market: 'macro', title: '强生推进55亿美元滑石粉和解' },
    { source: 'wallstreetcn', market: 'macro', title: '莫德纳在新冠疫苗专利案中避免13亿美元损失' },
    { source: 'reuters', market: 'us', title: 'Johnson & Johnson advances $5.5 billion talc settlement' },
    { source: 'bloomberg', market: 'us', title: 'Moderna avoids $1.3 billion loss in Covid vaccine patent trial' },
    { source: 'reuters', market: 'us', title: 'Company ordered to pay $1.2 billion in patent infringement verdict' },
    { source: 'wallstreetcn', market: 'macro', title: '法院判决某公司在诉讼案中赔偿10亿美元' },
    { source: 'reuters', market: 'us', title: 'Company reaches $1 billion settlement' },
    { source: 'reuters', market: 'us', title: 'Jury awards $1,000 million in damages in patent litigation' },
    { source: 'bloomberg', market: 'us', title: 'Court overturns $1.4 billion ruling against drugmaker' },
    { source: 'reuters', market: 'us', title: 'Court orders company to pay $1.2 billion in patent litigation' },
    { source: 'reuters', market: 'us', title: 'Jury finds company not liable for $1.3 billion in patent damages' },
  ];

  it.each(confirmed)('promotes $title as a corporate catalyst', item => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('corporate_catalyst');
    expect(scored.score).toBeGreaterThanOrEqual(75);
    expect(priorityNews(item)).toEqual({ pass: true, category: 'catalyst' });
  });

  it.each([
    '某公司达成5000万美元专利和解',
    'Company reaches $50 million patent settlement',
    'Company reaches $0.5 billion patent settlement',
    '某公司就2亿元诉讼达成和解',
    'Apple wins $999 million patent verdict',
    '某公司在专利案中避免9.99亿美元损失',
    'Company reaches patent settlement for undisclosed amount',
    '某公司专利诉讼案将于下周开庭',
    'Company seeks $2 billion in damages in patent litigation',
    'Company has not reached a $2 billion patent settlement',
    'Company faces $2 billion in damages in patent litigation',
    '某公司按合同支付12亿美元违约金',
    '某公司支付12亿美元合同违约赔付',
    '某公司披露12亿美元合同违约金',
    'Company ordered to pay $1.2 billion in liquidated damages',
    'Company announces $1.2 billion in liquidated damages under contract',
    'Law firm reminds investors to claim your share of $2 billion settlement',
    'Law firm announces deadline for $1.2 billion class action settlement claims',
    '律所提醒投资者索取10亿美元和解款',
    '律所提醒投资者领取10亿美元集体诉讼和解金',
    'US Treasury announces $20 billion bond settlement for Friday',
    '洪水防控措施帮助当地避免15亿美元损失',
    'Market wrap: Company reaches $2 billion patent settlement',
    'Company valued at $3 billion, reaches $50 million patent settlement',
    'Company reaches $50 million patent settlement after $2 billion valuation',
  ])('keeps %s out of push alerts', title => {
    const item = { source: 'reuters', title };
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
    expect(priorityNews(item).pass).toBe(false);
  });
});

describe('Macro forecast revisions and actual data releases', () => {
  it.each([
    { source: 'wallstreetcn', title: '阿联酋预计明年产量增加将推动油气GDP增长19%。' },
    {
      source: 'wallstreetcn',
      title: '尼日利亚总统Bola Tinubu告诉立法者们：计划在2027年实施69.4万亿奈拉（折合500.7亿美元）预算开支，假设油价为74美元/桶。 预计2027年预算赤字占GDP比重为4.95%。 预计2027年GDP将增长4.81%，通胀目标为12.64%。',
    },
    { source: 'reuters', title: 'UAE expects higher output to boost oil and gas GDP by 19% next year' },
    { source: 'reuters', title: 'Nigeria president projects 2027 GDP growth of 4.81% and 12.64% inflation target' },
    { source: 'wallstreetcn', title: '德国政府预计2027年GDP将增长1.3%，通胀回落至2.0%' },
    { source: 'bloomberg', title: 'IMF projects global GDP to grow 3.2% in 2027' },
    { source: 'wallstreetcn', title: '中国将2027年GDP增长目标定为5%左右' },
    { source: 'reuters', title: 'Government sets 2027 inflation target at 2%' },
    { source: 'wallstreetcn', title: '财政部预计，明年通胀回落至2.0%' },
    { source: 'reuters', title: 'Global GDP growth is projected at 3.2% in 2027' },
  ])('blocks annual macro projections and targets from push alerts: $title', item => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.coreEventCategory).toBeUndefined();
    expect(priorityNews(item).pass).toBe(false);
  });

  it.each([
    {
      source: 'seekingalpha',
      title: '美国第四季度GDP增长预期下滑至1.2%',
      content: 'Q4 U.S. GDP growth expectations slide as forecast falls to 1.2%',
    },
    { source: 'reuters', title: 'Q4 U.S. GDP growth expectations slide as forecast falls to 1.2%' },
    { source: 'bloomberg', title: 'Atlanta Fed GDPNow cuts Q4 U.S. GDP growth estimate to 1.2%' },
    { source: 'wallstreetcn', title: '美国12月通胀预期下调至2.6%' },
    { source: 'wsj', title: 'Economists lower U.S. Q4 GDP forecast to 1.2%' },
    { source: 'reuters', title: 'U.S. core PCE nowcast rises to 2.9%' },
    { source: 'reuters', title: 'Economists raised their U.S. CPI forecast to 3.2%' },
    { source: 'bloomberg', title: 'Atlanta Fed GDPNow now sees Q4 U.S. GDP growth at 1.2%' },
    { source: 'wallstreetcn', title: '经济学家上调美国第四季度GDP增速预期至3.1%' },
    { source: 'wallstreetcn', title: '美国12月通胀预期由2.9%下调至2.6%' },
  ])('blocks forecast revisions from push alerts: $title', item => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(false);
    expect(scored.coreEventCategory).toBeUndefined();
    expect(priorityNews(item).pass).toBe(false);
  });

  it.each([
    { source: 'wallstreetcn', title: '中国第三季度GDP同比增长4.8%，高于市场预期' },
    { source: 'wallstreetcn', title: '德国2026年GDP增长1.3%，低于预期1.5%' },
    { source: 'reuters', title: 'US GDP grew 2.8% in 2026, below forecasts' },
    { source: 'wallstreetcn', title: '德国政府预计2027年GDP增长1.3%。德国第三季度GDP同比增长0.5%，高于预期' },
    { source: 'wallstreetcn', title: '美国第三季度实际GDP年化季率终值2.8%，预期2.5%，前值2.8%' },
    { source: 'wallstreetcn', title: '美国11月CPI同比2.7%，高于预期2.6%' },
    { source: 'reuters', title: 'U.S. Q3 GDP grows 2.8%, beating expectations of 2.5%' },
    { source: 'bloomberg', title: 'U.S. CPI rises 3.1% YoY, above estimates' },
    { source: 'wallstreetcn', title: '美国11月非农就业人数增加22.7万人，预期20万人' },
    { source: 'reuters', title: 'U.S. Q3 GDP grows 2.8% in advance estimate, below forecasts' },
    { source: 'reuters', title: 'U.S. CPI comes in lower than estimates at 2.6%' },
    { source: 'wallstreetcn', title: '美国11月CPI环比超预期下降0.2%' },
  ])('keeps actual releases that mention expectations: $title', item => {
    const scored = scoreNewsImportance(item);
    expect(scored.pushEligible).toBe(true);
    expect(scored.coreEventCategory).toBe('macro_data');
    expect(priorityNews(item).pass).toBe(true);
  });
});
