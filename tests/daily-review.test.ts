import cron from 'node-cron';
import { getBenchmarks } from '../src/services/market-data';
import { BENCHMARKS } from '../src/services/market-data/benchmarks';
import { BenchmarkSnapshot } from '../src/services/market-data/types';
import { buildDailyMarketReview, dailyReviewDate, pushDailyMarketReview } from '../src/services/market-data/daily-review';
import { runDailyReview, startDailyReviewScheduler, drainDailyReviewScheduler } from '../src/services/scheduler/daily-review-scheduler';
import { getAllUsers, getRecentNews } from '../src/db/queries';
import { redisClient } from '../src/db/redis';
import { pushNotification } from '../src/services/notification/pusher';
import { publishTradingEvent } from '../src/services/notification/events';
import { User } from '../src/models/user';
import { NewsItem } from '../src/models/signal';

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../src/config', () => ({ config: { DAILY_REVIEW_CRON: '0 8 * * *', PUBLIC_BASE_URL: 'https://market.example' } }));
jest.mock('../src/services/market-data', () => ({ getBenchmarks: jest.fn() }));
jest.mock('../src/db/queries', () => ({ getRecentNews: jest.fn(), getAllUsers: jest.fn() }));
jest.mock('../src/db/redis', () => ({ redisClient: { set: jest.fn() } }));
jest.mock('../src/services/notification/pusher', () => ({ pushNotification: jest.fn() }));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const now = new Date('2026-12-10T00:00:00Z');
const user = { id: 'user-1', isActive: true, notificationChannels: ['bark', 'email'] } as User;
const news = (title: string, ageHours = 1): NewsItem => ({ id: title, title, source: '快讯',
  publishedAt: new Date(now.getTime() - ageHours * 3600_000) } as NewsItem);
const snapshots = (): BenchmarkSnapshot[] => BENCHMARKS.map(item => ({ ...item, marketLabel: item.group,
  quote: { symbol: item.symbol, market: item.market,
    price: item.symbol === '^TNX' ? 4.25 : item.symbol === '^IRX' ? 4.5 : 123.4567,
    timestamp: now.getTime() / 1000, open: 100, high: 125, low: 99, volume: 100 }, changePct: 1.25 }));

beforeEach(() => {
  jest.resetAllMocks(); jest.useFakeTimers().setSystemTime(now);
  jest.mocked(getBenchmarks).mockResolvedValue(snapshots());
  jest.mocked(getRecentNews).mockResolvedValue([
    news('观点：如何看待美联储降息', 0.1), news('美联储公布利率决议', 0.5),
    news('美联储公布利率决议', 0.6), news('苹果财报营收增长', 1), news('欧洲央行降息', 2),
    news('日本央行加息', 3), news('过期快讯', 25), news('未来快讯', -1),
  ]);
  jest.mocked(getAllUsers).mockResolvedValue([user]);
  jest.mocked(pushNotification).mockResolvedValue({ bark: { status: 'sent' }, email: { status: 'sent' } });
  const claims = new Set<string>();
  jest.mocked(redisClient.set).mockImplementation(async (...args: unknown[]) => {
    const key = String(args[0]); if (claims.has(key)) return null;
    claims.add(key); return 'OK';
  });
});
afterEach(() => { jest.useRealTimers(); });

it('covers every required index, commodity, yield and FX quote with correct units and spread', async () => {
  const review = await buildDailyMarketReview();
  expect(review).toMatchObject({ title: '每日市场复盘 · 2026-12-10', generatedAt: now.toISOString(), benchmarksCount: BENCHMARKS.length });
  expect(review.sections.map(item => item.title)).toEqual(['全球大盘', '大宗商品', '美元与美债', '主要汇率', '重点快讯摘要']);
  for (const symbol of ['^GSPC', '^IXIC', '^HSI', '^HSTECH', '000001.SS', '^N225', '^STOXX50E', '^KS11',
    'BTC-USD', 'ETH-USD', 'GC=F', 'CL=F', 'SI=F', 'DX-Y.NYB', '^TNX', '^IRX', 'JPY=X', 'EUR=X', 'EURUSD=X', 'CNY=X']) {
    expect(BENCHMARKS.some(item => item.symbol === symbol)).toBe(true);
    expect(review.summaryText).toContain(symbol);
  }
  expect(review.summaryText).toContain('黄金 (GC=F)：123.46 · +1.25%');
  expect(review.summaryText).toContain('10年期美债收益率 (^TNX)：4.250%');
  expect(review.summaryText).toContain('10Y-3M 美债利差：-25.0 bps');
  expect(review.summaryText).toContain('USD/JPY 美元/日元 (JPY=X)：123.4567');
});

it('selects the three latest distinct high-signal headlines within 24 hours', async () => {
  const review = await buildDailyMarketReview();
  expect(review.sections.at(-1)?.items).toEqual(['美联储公布利率决议（快讯）', '苹果财报营收增长（快讯）', '欧洲央行降息（快讯）']);
  expect(getRecentNews).toHaveBeenCalledWith(100);
});

it('handles absent quotes, invalid numbers, proxy prices and negative moves without inventing data', async () => {
  const data = snapshots().filter(item => !['^IRX', 'CNY=X'].includes(item.symbol));
  data.find(item => item.symbol === '^GSPC')!.quote!.sourceSymbol = 'SPY';
  data.find(item => item.symbol === 'GC=F')!.quote = null;
  data.find(item => item.symbol === 'CL=F')!.quote!.price = NaN;
  data.find(item => item.symbol === 'SI=F')!.changePct = -2.3;
  data.find(item => item.symbol === 'EUR=X')!.changePct = null;
  jest.mocked(getBenchmarks).mockResolvedValue(data);
  const review = await buildDailyMarketReview();
  expect(review.benchmarksCount).toBe(data.length - 2);
  for (const symbol of ['GC=F', 'CL=F', '^IRX', 'CNY=X']) expect(review.summaryText).toContain(`(${symbol})：暂无行情`);
  expect(review.summaryText).toContain('10Y-3M 美债利差：暂无数据');
  expect(review.summaryText).toContain('代理报价 SPY');
  expect(review.summaryText).toContain('-2.30%');
  expect(review.summaryText).toContain('涨跌幅暂无');
  expect(review.summaryText).not.toMatch(/NaN|Infinity|undefined/);
});

it('keeps all sections usable when upstream data fails or no recent news exists', async () => {
  jest.mocked(getBenchmarks).mockRejectedValue(new Error('offline'));
  jest.mocked(getRecentNews).mockRejectedValue(new Error('offline'));
  const review = await buildDailyMarketReview();
  expect(review.sections).toHaveLength(5); expect(review.benchmarksCount).toBe(0);
  expect(review.sections.at(-1)?.items).toEqual(['快讯暂不可用']);
  jest.mocked(getRecentNews).mockResolvedValue([news('旧新闻', 48)]);
  expect((await buildDailyMarketReview()).summaryText).toContain('近24小时暂无高信号快讯');
});

it('dispatches a generated or supplied recap through the omnichannel payload and private event', async () => {
  const review = await buildDailyMarketReview(); jest.mocked(getBenchmarks).mockClear();
  expect(await pushDailyMarketReview(user, review)).toEqual({ bark: { status: 'sent' }, email: { status: 'sent' } });
  expect(getBenchmarks).not.toHaveBeenCalled();
  expect(pushNotification).toHaveBeenCalledWith(user, expect.objectContaining({ eventType: 'daily_review',
    title: review.title, body: review.summaryText, urgency: 'normal', metadata: { generatedAt: review.generatedAt, benchmarksCount: review.benchmarksCount } }));
  expect(publishTradingEvent).toHaveBeenCalledWith('daily_review', expect.objectContaining({ review }), user.id);
  await pushDailyMarketReview(user); expect(getBenchmarks).toHaveBeenCalledTimes(1);
});

it('atomically deduplicates concurrent scheduler runs per user and Shanghai date', async () => {
  await Promise.all([runDailyReview(now), runDailyReview(now)]);
  expect(pushNotification).toHaveBeenCalledTimes(1);
  expect(redisClient.set).toHaveBeenCalledWith('daily:review:user-1:2026-12-10', '1', { NX: true, EX: 172800 });
  expect(dailyReviewDate(new Date('2026-12-10T16:00:00Z'))).toBe('2026-12-11');
  await runDailyReview(new Date('2026-12-10T16:00:00Z'));
  expect(pushNotification).toHaveBeenCalledTimes(2);
});

it('builds once for eligible users, skips opt-outs/inactive/synthetic users and deduplicates each user independently', async () => {
  jest.mocked(getAllUsers).mockResolvedValue([user, { ...user, id: 'user-2' },
    { ...user, id: 'bt-1', discordUserId: 'paper-bt-weekly-momentum' },
    { ...user, id: 'bt-2', discordUserId: 'paper-backtest-fib-pullback' },
    { ...user, id: 'test-1', discordUserId: 'test_user_123' },
    { ...user, id: 'off', notificationPreferences: { events: { daily_review: false } } },
    { ...user, id: 'inactive', isActive: false }, { ...user, id: 'no-channel', notificationChannels: [] }]);
  await runDailyReview(); expect(getBenchmarks).toHaveBeenCalledTimes(1);
  expect(pushNotification).toHaveBeenCalledTimes(2);
  expect(redisClient.set).not.toHaveBeenCalledWith(expect.stringContaining('bt-1'), expect.anything(), expect.anything());
  expect(redisClient.set).not.toHaveBeenCalledWith(expect.stringContaining('bt-2'), expect.anything(), expect.anything());
  expect(redisClient.set).not.toHaveBeenCalledWith(expect.stringContaining('test-1'), expect.anything(), expect.anything());
  await runDailyReview(); expect(pushNotification).toHaveBeenCalledTimes(2);
});

it('fails closed on Redis outages, isolates user failures, and retains claims after delivery failures', async () => {
  jest.mocked(redisClient.set).mockRejectedValueOnce(new Error('Redis down'));
  await runDailyReview(); expect(pushNotification).not.toHaveBeenCalled();
  jest.mocked(getAllUsers).mockResolvedValue([user, { ...user, id: 'user-2' }]);
  jest.mocked(pushNotification).mockRejectedValueOnce(new Error('transport failed'));
  await runDailyReview(); expect(pushNotification).toHaveBeenCalledTimes(2);
  await runDailyReview(); expect(pushNotification).toHaveBeenCalledTimes(2);
});

it('registers the configured cron in Shanghai and drains in-flight work on shutdown', async () => {
  startDailyReviewScheduler();
  expect(cron.schedule).toHaveBeenCalledWith('0 8 * * *', expect.any(Function), { timezone: 'Asia/Shanghai' });
  let finish!: (users: User[]) => void;
  jest.mocked(getAllUsers).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const callback = jest.mocked(cron.schedule).mock.calls[0][1] as () => void;
  callback(); const draining = drainDailyReviewScheduler();
  finish([user]); await draining; expect(pushNotification).toHaveBeenCalledTimes(1);
});
