jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../src/db/postgres', () => ({
  query: jest.fn(),
}));
jest.mock('../src/db/queries', () => ({
  getAllUsers: jest.fn(),
  getUserById: jest.fn(),
  getRecentNews: jest.fn(),
}));
jest.mock('../src/db/redis', () => ({
  redisClient: {
    set: jest.fn(),
    eval: jest.fn(),
  },
}));
jest.mock('../src/services/market-data', () => ({
  getBenchmarks: jest.fn(),
}));
jest.mock('../src/services/market-data/macro-lei', () => ({
  getMacroLeiOverview: jest.fn(),
}));
jest.mock('../src/services/notification/pusher', () => ({
  pushNotification: jest.fn(),
}));
jest.mock('../src/services/ai/base', () => ({
  AIProviderFactory: {
    create: jest.fn(),
  },
}));

import { query } from '../src/db/postgres';
import { getAllUsers, getRecentNews, getUserById } from '../src/db/queries';
import { redisClient } from '../src/db/redis';
import { getBenchmarks } from '../src/services/market-data';
import { getMacroLeiOverview } from '../src/services/market-data/macro-lei';
import {
  buildPreMarketReport,
  getPreMarketSettings,
  preMarketReportDate,
  resolveEffectiveStrategyPrompt,
  upsertPreMarketSettings,
} from '../src/services/market-data/pre-market-report';
import { pushNotification } from '../src/services/notification/pusher';
import { runPreMarketReports } from '../src/services/scheduler/pre-market-scheduler';
import { AIProviderFactory } from '../src/services/ai/base';
import { config } from '../src/config';

const mockQuery = query as jest.Mock;
const mockGetAllUsers = getAllUsers as jest.Mock;
const mockGetRecentNews = getRecentNews as jest.Mock;
const mockRedisSet = redisClient.set as jest.Mock;
const mockGetBenchmarks = getBenchmarks as jest.Mock;
const mockGetMacroLeiOverview = getMacroLeiOverview as jest.Mock;
const mockPushNotification = pushNotification as jest.Mock;
const mockAICreate = AIProviderFactory.create as jest.Mock;

function sampleMacro() {
  return {
    fetchedAt: '2026-12-18T00:00:00.000Z',
    source: 'live',
    liveCount: 10,
    totalFredSeries: 12,
    regimeSummary: {
      score: 64,
      label: '温和扩张',
      status: 'pos',
      posCount: 8,
      warnCount: 3,
      negCount: 1,
      summaryText: '就业稳健、美债收益率高位震荡，风险资产偏结构性行情。',
      latestSpreadBp: 35,
      latest10Y: 4.18,
      latestFedFunds: 3.83,
      latestNfp: '+185K',
      latestUnrate: '4.1%',
      latestClaims: '218K',
      dot2027Median: 3.25,
    },
    indicators: [
      {
        id: 'hkma_agg',
        cat: 'global_liquidity',
        name: '香港银行总结余',
        en: 'HKMA Aggregate Balance',
        value: '450亿港元',
        prev: '448亿港元',
        numericValue: 450,
        numericPrev: 448,
        status: 'pos',
        badge: '稳定',
        note: '港元流动性平稳',
        implication: '港股流动性无明显收紧压力',
        series: [448, 450],
        dates: ['2026-12-16', '2026-12-17'],
        latestDate: '2026-12-17',
        source: 'HKMA',
        url: 'https://www.hkma.gov.hk',
      },
      {
        id: 't10y2y',
        cat: 'market',
        name: '10Y-2Y 美债利差',
        en: '10Y-2Y Spread',
        value: '+0.32%',
        prev: '+0.28%',
        numericValue: 0.32,
        numericPrev: 0.28,
        status: 'pos',
        badge: '正斜率',
        note: '收益率曲线保持正斜率',
        implication: '衰退定价缓和，利于大盘估值稳定',
        series: [0.28, 0.32],
        dates: ['2026-12-16', '2026-12-17'],
        latestDate: '2026-12-17',
        source: 'FRED',
        url: 'https://fred.stlouisfed.org',
      },
    ],
    timeline: [
      {
        date: '2026-12-18',
        daysUntil: 0,
        category: 'macro_data',
        importance: 'high',
        title: '美国核心 PCE 物价指数',
        detail: '决定美联储后续降息节奏',
        symbols: ['SPY', 'QQQ'],
      },
    ],
  };
}

function sampleBenchmarks() {
  return [
    { symbol: '^HSI', name: '恒生指数', changePct: 1.25, quote: { price: 20450.5 } },
    { symbol: '^HSTECH', name: '恒生科技', changePct: 1.85, quote: { price: 4620.3 } },
    { symbol: '000001.SS', name: '上证指数', changePct: 0.42, quote: { price: 3380.1 } },
    { symbol: '^GSPC', name: '标普500', changePct: 0.68, quote: { price: 6120.4 } },
    { symbol: '^IXIC', name: '纳斯达克', changePct: 0.95, quote: { price: 19850.2 } },
    { symbol: 'DX-Y.NYB', name: '美元指数', changePct: -0.21, quote: { price: 105.123 } },
    { symbol: '^TNX', name: '10年期美债', changePct: -0.5, quote: { price: 4.18 } },
    { symbol: '^IRX', name: '13周美债', changePct: 0.0, quote: { price: 3.85 } },
    { symbol: 'CNY=X', name: 'USD/CNY', changePct: -0.15, quote: { price: 7.2105 } },
  ];
}

describe('pre-market market analysis report', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetMacroLeiOverview.mockResolvedValue(sampleMacro());
    mockGetBenchmarks.mockResolvedValue(sampleBenchmarks());
    mockGetRecentNews.mockResolvedValue([
      {
        id: 'n1',
        market: 'macro',
        title: '美联储官员释放温和鸽派信号，市场押注明年继续降息',
        source: 'Reuters',
        publishedAt: '2026-12-18T00:30:00.000Z',
        createdAt: '2026-12-18T00:30:00.000Z',
      },
    ]);
    mockQuery.mockResolvedValue([]);
    mockRedisSet.mockResolvedValue('OK');
    mockPushNotification.mockResolvedValue({ feishu: { status: 'sent', messageId: 'm1' } });
  });

  test('resolves effective strategy prompt with market-specific extension or override', () => {
    const settings = {
      strategyPrompt: '优先观察利率与科技股估值风险',
      hkPrompt: '重点盯紧南向资金与恒生科技',
      usPrompt: '重点盯紧纳指和美债收益率',
    };
    expect(resolveEffectiveStrategyPrompt(settings, 'hk')).toContain('优先观察利率与科技股估值风险');
    expect(resolveEffectiveStrategyPrompt(settings, 'hk')).toContain('[港股专项] 重点盯紧南向资金与恒生科技');
    expect(resolveEffectiveStrategyPrompt(settings, 'us', '临时偏空防守')).toBe('临时偏空防守');
  });

  test('computes exchange-local report dates for HK and US', () => {
    const dt = new Date('2026-12-18T01:00:00.000Z'); // 09:00 HKT on Dec 18, 20:00 ET on Dec 17
    expect(preMarketReportDate('hk', dt)).toBe('2026-12-18');
    expect(preMarketReportDate('us', dt)).toBe('2026-12-17');
  });

  test('builds macro-first and broad-market-first HK pre-market report with AI analysis', async () => {
    const prevKey = config.AI_API_KEY;
    const prevProvider = config.AI_PROVIDER;
    config.AI_API_KEY = 'test-key';
    config.AI_PROVIDER = 'openai';
    mockAICreate.mockReturnValue({
      sendMessage: jest.fn().mockResolvedValue({
        content: '1. 宏观定调与流动性：美债收益率回落，港元流动性平稳。\n2. 港股大盘研判：恒指与恒科偏强震荡。\n3. 策略方向聚焦：按防守低波思路分批观察。\n4. 今日风险点：晚间美国核心 PCE 数据。',
        model: 'gpt-test',
        usage: { inputTokens: 300, outputTokens: 180 },
      }),
    });

    try {
      const report = await buildPreMarketReport({
        market: 'hk',
        strategyPrompt: '偏防守低波，关注恒生科技与汇率风险',
        now: new Date('2026-12-18T01:00:00.000Z'),
      });

      expect(report.market).toBe('hk');
      expect(report.aiStatus).toBe('completed');
      expect(report.aiModel).toBe('gpt-test');
      expect(report.sections[0].id).toBe('ai_analysis');
      expect(report.sections[1].id).toBe('macro');
      expect(report.sections[2].id).toBe('broad_market');
      expect(report.summaryText).toContain('策略方向提示：偏防守低波，关注恒生科技与汇率风险');
      expect(report.summaryText).toContain('香港银行总结余');
      expect(report.summaryText).toContain('港股·恒生指数');
    } finally {
      config.AI_API_KEY = prevKey;
      config.AI_PROVIDER = prevProvider;
    }
  });

  test('falls back cleanly to deterministic macro + broad-market report when AI is skipped', async () => {
    const report = await buildPreMarketReport({
      market: 'us',
      strategyPrompt: '重点关注纳指回撤风险',
      now: new Date('2026-12-18T14:00:00.000Z'),
      skipAI: true,
    });

    expect(report.market).toBe('us');
    expect(report.aiStatus).toBe('skipped');
    expect(report.sections[0].id).toBe('macro');
    expect(report.sections[1].id).toBe('broad_market');
    expect(report.summaryText).toContain('美股·标普500');
    expect(report.summaryText).toContain('美股·纳斯达克');
    expect(report.summaryText).toContain('宏观综合体制：温和扩张');
  });

  test('scheduler pushes only to eligible non-synthetic users with market enabled and deduplicates via Redis', async () => {
    const users = [
      {
        id: 'u1',
        isActive: true,
        notificationChannels: ['feishu'],
        notificationPreferences: { events: { pre_market: true } },
      },
      {
        id: 'u2',
        isActive: true,
        notificationChannels: ['feishu'],
        notificationPreferences: { events: { pre_market: false } },
      },
      {
        id: 'u3', isActive: true, notificationChannels: ['feishu'],
        notificationPreferences: { events: { preMarket: false } },
      },
      {
        id: 'u-bt',
        discordUserId: 'paper-bt-weekly-momentum',
        isActive: true,
        notificationChannels: ['discord'],
      },
      {
        id: 'u-test',
        discordUserId: 'test_user_123',
        isActive: true,
        notificationChannels: ['discord'],
      },
    ];
    mockGetAllUsers.mockResolvedValue(users);
    (getUserById as jest.Mock).mockResolvedValue(users[0]);
    const settings = {
      enabledMarkets: ['hk', 'us'], strategyPrompt: '重点看科技股与美债利率',
      hkPrompt: '', usPrompt: '', updatedAt: '2026-12-18T00:00:00.000Z',
    };
    let stored: unknown;
    mockQuery.mockImplementation(async (sql, args) => {
      if (sql.includes('FROM pre_market_settings')) return [settings];
      if (sql.includes('INSERT INTO pre_market_reports')) {
        stored = { id: 'rep-1', payload: JSON.parse(args[8]), results: {} };
      }
      if (sql.includes('FROM pre_market_reports r')) return stored ? [stored] : [];
      if (sql.includes('RETURNING channel')) return [{ channel: 'feishu' }];
      return [];
    });

    await runPreMarketReports('hk', new Date('2026-12-18T01:00:00.000Z'));

    expect(mockRedisSet).toHaveBeenCalledWith(
      'pre_market:report:u1:hk:2026-12-18',
      expect.any(String),
      { NX: true, EX: 300 },
    );
    expect(mockRedisSet).toHaveBeenCalledTimes(1);
    expect(redisClient.eval).toHaveBeenCalledWith(expect.any(String), {
      keys: ['pre_market:report:u1:hk:2026-12-18'], arguments: [mockRedisSet.mock.calls[0][1], 'done'],
    });
    expect(mockPushNotification).toHaveBeenCalledTimes(1);
    const [, payload] = mockPushNotification.mock.calls[0];
    expect(payload.eventType).toBe('pre_market');
    expect(payload.title).toContain('港股盘前市场分析');
    expect(payload.body).toContain('重点看科技股与美债利率');
  });

  test('P05 missing or malformed storage never defaults to automatic delivery', async () => {
    mockQuery.mockRejectedValueOnce(new Error('offline'));
    await expect(getPreMarketSettings('x')).rejects.toMatchObject({ status: 503 });
    mockQuery.mockResolvedValueOnce([{ enabledMarkets: ['bad'] }]);
    await expect(getPreMarketSettings('x')).rejects.toMatchObject({ status: 503 });
    mockQuery.mockResolvedValueOnce([{ updatedAt: 'not-a-date' }]);
    await expect(upsertPreMarketSettings('x', { enabledMarkets: [] })).rejects.toMatchObject({ status: 503 });
    mockGetAllUsers.mockResolvedValue([{ id: 'u1', isActive: true, notificationChannels: ['feishu'] }]);
    mockQuery.mockRejectedValueOnce(new Error('offline'));
    await runPreMarketReports('hk');
    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(mockPushNotification).not.toHaveBeenCalled();
  });

  test('P09 generation failure releases only this claim and sends nothing', async () => {
    mockGetAllUsers.mockResolvedValue([{ id: 'u1', isActive: true, notificationChannels: ['feishu'] }]);
    mockGetBenchmarks.mockImplementationOnce(() => { throw new Error('generation failed'); });
    await runPreMarketReports('hk');
    expect(mockPushNotification).not.toHaveBeenCalled();
    const [key, owner] = mockRedisSet.mock.calls[0];
    expect(redisClient.eval).toHaveBeenCalledWith(expect.any(String), { keys: [key], arguments: [owner, 'release'] });
  });

  test('does not duplicate 前值 prefix when macro-lei indicator prev already includes it', async () => {
    const macro = sampleMacro();
    macro.indicators = [
      {
        ...macro.indicators[0],
        id: 'nfp',
        cat: 'labor',
        name: '非农就业人数（NFP）',
        value: '-6K',
        prev: '前值 +144K',
        badge: '就业走弱',
      },
      {
        ...macro.indicators[1],
        id: 't10y2y',
        cat: 'market',
        name: '10Y-2Y 美债利差',
        value: '+0.32%',
        prev: '0.28%',
        badge: '正斜率',
      },
      {
        ...macro.indicators[0],
        id: 'hkma_agg',
        cat: 'global_liquidity',
        name: '香港银行总结余',
        value: '450亿港元',
        prev: '   ',
        badge: '稳定',
      },
    ];
    mockGetMacroLeiOverview.mockResolvedValueOnce(macro);

    const report = await buildPreMarketReport({
      market: 'hk',
      now: new Date('2026-12-28T01:00:00.000Z'),
      skipAI: true,
    });

    const macroSection = report.sections.find(sec => sec.id === 'macro');
    expect(macroSection).toBeDefined();
    const joined = macroSection!.items.join('\n');
    expect(joined).not.toContain('前值 前值');
    expect(joined).toContain('非农就业人数（NFP）：-6K（前值 +144K · 就业走弱）');
    expect(joined).toContain('10Y-2Y 美债利差：+0.32%（前值 0.28% · 正斜率）');
    expect(joined).toContain('香港银行总结余：450亿港元（前值 暂无 · 稳定）');
  });
});
