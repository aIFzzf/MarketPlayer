jest.mock('../src/services/news/translator', () => ({ translateNewsItemsToChinese: async (items: unknown[]) => items }));
import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { Worker } from 'bullmq';
import { parseNaturalLanguageRule } from '../src/services/rules/nl-parser';
import rulesRouter from '../src/api/routes/rules';
import { config } from '../src/config';
import { query, queryOne } from '../src/db/postgres';
import * as db from '../src/db/queries';
import { freshNewsItems, runUSStockFetch } from '../src/services/scheduler/news-fetcher';
import { newsService } from '../src/services/news/adapters/service';
import { preFilter } from '../src/services/news/filter';
import { enqueueNewsItem, processNewsItem, newsQueue } from '../src/queues/news-queue';
import { analyzeNewsItem } from '../src/services/ai/analyzer';
import { createSignalFromAnalysis } from '../src/services/trading/signals';
import { publishTradingEvent } from '../src/services/notification/events';
import { redisClient } from '../src/db/redis';
import { enqueueNewsOnlyDeliveries, enqueueSignalDeliveries } from '../src/queues/delivery-queue';
import { NewsItem } from '../src/models/signal';

jest.mock('../src/config', () => ({ config: {
  ENABLE_AI_SIGNAL: false, NEWS_MAX_AGE_HOURS: 48, REDIS_URL: 'redis://localhost:6379',
  NEWS_SYMBOLS_US: ['AAPL'], JWT_SECRET: 'nl-rules-test-secret-at-least-32-characters',
} }));
jest.mock('../src/db/postgres', () => ({ query: jest.fn(), queryOne: jest.fn() }));
jest.mock('../src/db/redis', () => ({ redisClient: { set: jest.fn() } }));
jest.mock('../src/services/ai/analyzer', () => ({ analyzeNewsItem: jest.fn() }));
jest.mock('../src/services/trading/signals', () => ({ createSignalFromAnalysis: jest.fn() }));
jest.mock('../src/services/trading', () => ({ TradeError: class extends Error {} }));
jest.mock('../src/services/rules/engine', () => ({ evaluateTradingRule: jest.fn(), evaluateAllTradingRules: jest.fn() }));
jest.mock('../src/services/news/adapters/service', () => ({ newsService: { fetchNews: jest.fn() } }));
jest.mock('../src/services/news/filter', () => ({ preFilter: jest.fn(), markAsProcessed: jest.fn() }));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
// Keep ingestion tests independent of push deduplication and notification workers.
jest.mock('../src/services/notification/pusher', () => ({ pushRawNewsToSubscribers: jest.fn(async () => {}) }));
jest.mock('../src/queues/delivery-queue', () => ({ enqueueNewsOnlyDeliveries: jest.fn(), enqueueSignalDeliveries: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('bullmq', () => ({ Queue: jest.fn(() => ({ add: jest.fn() })), Worker: jest.fn(() => ({ on: jest.fn() })) }));

const workerHandler = jest.mocked(Worker).mock.calls[0][1]!;
beforeEach(() => {
  jest.clearAllMocks();
  config.ENABLE_AI_SIGNAL = false;
  config.NEWS_MAX_AGE_HOURS = 48;
});

describe('local natural language rules', () => {
  it('parses the Chinese RSI example with automatic sizing and protections, retaining dryRun', () => {
    const parsed = parseNaturalLanguageRule('当AAPL RSI低于30且止损3%止盈8%自动买入10%');
    expect(parsed.rule).toMatchObject({ symbol: 'AAPL.US', market: 'us', conditionType: 'rsi_oversold',
      conditionParams: { threshold: 30 }, stopLossPct: 3, takeProfitPct: 8, positionPct: 10,
      direction: 'buy', actionType: 'signal_only', dryRun: true });
    expect(parsed.explanation).toContain('RSI 低于或等于 30');
    expect(parsed.warnings.join()).toContain('模拟');
  });
  it('parses Tencent MACD alerts and Nvidia breakouts', () => {
    expect(parseNaturalLanguageRule('腾讯700.HK MACD金叉时提醒我').rule).toMatchObject({
      symbol: '700.HK', market: 'hk', conditionType: 'macd_golden_cross', conditionParams: {}, actionType: 'signal_only' });
    expect(parseNaturalLanguageRule('英伟达价格突破150做多5%').rule).toMatchObject({
      symbol: 'NVDA.US', conditionType: 'price_above', conditionParams: { price: 150 }, positionPct: 5, actionType: 'signal_only' });
  });
  it.each([
    ['苹果 RSI超卖', 'AAPL.US', 'us'], ['特斯拉 RSI超买', 'TSLA.US', 'us'],
    ['茅台价格跌破1500', '600519.SH', 'a'], ['比特币价格突破90000', 'BTC-USD', 'btc'],
    ['黄金 MACD金叉', 'GLD.US', 'us'], ['600519价格突破1500', '600519.SH', 'a'],
    ['比特币价格突破100000', 'BTC-USD', 'btc'],
    ['HK.00700 MACD死叉', '700.HK', 'hk'],
  ])('recognizes %s', (text, symbol, market) => {
    expect(parseNaturalLanguageRule(text).rule).toMatchObject({ symbol, market });
  });
  it('warns about gold ETF mapping', () => {
    expect(parseNaturalLanguageRule('黄金价格突破200').warnings.join()).toContain('GLD');
  });
  it('extracts English conditions, short sizing, trailing stops and explicit live execution', () => {
    const parsed = parseNaturalLanguageRule('When TSLA price below 200 automatically sell 5% stop loss 3% take profit 8% trailing stop 2% live trading');
    expect(parsed.rule).toMatchObject({ symbol: 'TSLA.US', market: 'us', conditionType: 'price_below',
      conditionParams: { price: 200 }, direction: 'sell', positionPct: 5, stopLossPct: 3,
      takeProfitPct: 8, trailingStopPct: 2, actionType: 'signal_only', dryRun: false });
    expect(parseNaturalLanguageRule('When Nvidia RSI below 30 buy 5% stop-loss 3%').rule.symbol).toBe('NVDA.US');
    expect(parseNaturalLanguageRule('When Apple price crosses above 200 buy 5%').rule.conditionParams).toEqual({ price: 200 });
    expect(parseNaturalLanguageRule('When Apple RSI is below 30 buy 5%').rule.conditionParams).toEqual({ threshold: 30 });
  });
  it.each([
    ['MSFT MACD death cross notify me', 'macd_death_cross', {}],
    ['AAPL technical score above 75 alert me', 'tech_score_above', { score: 75 }],
    ['AAPL BOLL lower band buy 5%', 'boll_lower_touch', {}],
    ['苹果 RSI高于70移动止损2%', 'rsi_overbought', { threshold: 70 }],
  ])('supports %s', (text, conditionType, conditionParams) => {
    expect(parseNaturalLanguageRule(text).rule).toMatchObject({ conditionType, conditionParams });
  });
  it('uses supplied defaults only for omitted fields and gives alerts precedence over auto orders', () => {
    const defaults = { symbol: 'AAPL', market: 'us' as const, positionPct: 7, stopLossPct: 2, dryRun: true };
    expect(parseNaturalLanguageRule('RSI低于25', defaults).rule).toMatchObject({ symbol: 'AAPL.US', positionPct: 7, stopLossPct: 2 });
    const parsed = parseNaturalLanguageRule('苹果 RSI低于30 自动买入5%并提醒我', defaults);
    expect(parsed.rule).toMatchObject({ positionPct: 5, actionType: 'signal_only' });
    expect(parsed.warnings.join()).toContain('同时出现');
  });
  it('keeps negated auto/live instructions and trailing-only protection distinct', () => {
    expect(parseNaturalLanguageRule('苹果 RSI低于30，不要自动下单，不要实盘，移动止损2%').rule)
      .toMatchObject({ actionType: 'signal_only', dryRun: true, stopLossPct: null, trailingStopPct: 2 });
    expect(parseNaturalLanguageRule('苹果 RSI低于30自动买入5%关闭模拟').rule)
      .toMatchObject({ actionType: 'signal_only', dryRun: false });
  });
  it.each(['', '随便买点', 'AAPL 买入5%', 'AAPL RSI低于300', 'AAPL价格突破0',
    'AAPL RSI低于30止损100%', 'AAPL RSI低于30买入101%', 'AAPL RSI低于30买入-1%',
    'AAPL RSI低于30且价格突破150', 'AAPL RSI低于30买入5%卖出5%', 'AAPL RSI低于30模拟实盘'])('rejects invalid or ambiguous input %s', text => {
    expect(() => parseNaturalLanguageRule(text)).toThrow(z.ZodError);
  });
});

describe('news ingestion and disabled AI', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const news = (id: string, hours?: number): Partial<NewsItem> => ({ id, title: id, source: 'wire',
    externalId: id, market: 'us', publishedAt: hours === undefined ? undefined : new Date(now - hours * 3600_000) });
  it('drops stale dates, keeps the 48h boundary and unknown dates, and sorts without mutating input', () => {
    const input = [news('unknown'), news('old', 49), news('boundary', 48), news('new', 1),
      { ...news('invalid'), publishedAt: new Date('invalid') }, news('older', 24)];
    const result = freshNewsItems(input, now);
    expect(result.map(row => row.id)).toEqual(['new', 'older', 'boundary', 'unknown', 'invalid']);
    expect(result.at(-1)!.publishedAt).toBeUndefined();
    expect(input[0].id).toBe('unknown');
    config.NEWS_MAX_AGE_HOURS = 12;
    expect(freshNewsItems(input, now).map(row => row.id)).toEqual(['new', 'unknown', 'invalid']);
  });
  it('persists freshest first and broadcasts every captured article without analysis cooldown or Redis', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const items = [news('stale', 72), news('yesterday', 24), news('latest', 1)];
    jest.mocked(newsService.fetchNews).mockResolvedValue({ items, source: 'wire', fetchedAt: new Date(now) });
    jest.mocked(queryOne).mockImplementation(async (sql, args = []) => {
      if (sql.includes('INSERT INTO news_items')) return { ...items.find(row => row.id === args[1]) };
      if (sql.includes('FROM news_items')) return items.find(row => row.id === args[0]);
      return null;
    });
    try {
      expect(await runUSStockFetch()).toBe(2);
      const inserts = jest.mocked(queryOne).mock.calls.filter(([sql]) => sql.includes('INSERT INTO news_items'));
      expect(inserts.map(([, args]) => args![1])).toEqual(['latest', 'yesterday']);
      expect(publishTradingEvent).toHaveBeenCalledTimes(2);
      expect(preFilter).not.toHaveBeenCalled();
      expect(redisClient.set).not.toHaveBeenCalled();
      expect(newsQueue.add).not.toHaveBeenCalled();
      expect(analyzeNewsItem).not.toHaveBeenCalled();
      expect(createSignalFromAnalysis).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });
  it('enqueues higher-importance catalysts before lower-scored newer items in the same batch', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const newerStandard: Partial<NewsItem> = {
      ...news('std-newer', 1),
      source: 'google_news',
      title: 'Company files for bankruptcy after debt default',
      symbols: ['XYZ.US'],
    };
    const olderCritical: Partial<NewsItem> = {
      ...news('crit-older', 3),
      source: 'reuters',
      title: 'FOMC cuts interest rates by 50 bps in emergency decision',
      market: 'macro',
      symbols: [],
    };
    jest.mocked(newsService.fetchNews).mockResolvedValue({ items: [newerStandard, olderCritical], source: 'wire', fetchedAt: new Date(now) });
    jest.mocked(queryOne).mockImplementation(async (sql, args = []) => {
      if (sql.includes('INSERT INTO news_items')) return { ...[newerStandard, olderCritical].find(row => row.id === args[1]) };
      if (sql.includes('FROM news_items')) return [newerStandard, olderCritical].find(row => row.id === args[0]);
      return null;
    });
    try {
      expect(await runUSStockFetch()).toBe(2);
      const inserts = jest.mocked(queryOne).mock.calls.filter(([sql]) => sql.includes('INSERT INTO news_items'));
      expect(inserts.map(([, args]) => args![1])).toEqual(['std-newer', 'crit-older']);
      const broadcastIds = jest.mocked(publishTradingEvent).mock.calls
        .filter(([event]) => event === 'news')
        .map(([, payload]) => (payload as { newsItem: NewsItem }).newsItem.id);
      expect(broadcastIds).toEqual(['crit-older', 'std-newer']);
    } finally { clock.mockRestore(); }
  });
  it('broadcasts queued legacy jobs too, without analysis, signals or delivery jobs', async () => {
    const item = news('queued', 1) as NewsItem;
    jest.mocked(queryOne).mockResolvedValue(item);
    await (workerHandler as (job: unknown) => Promise<void>)({ data: { newsItemId: 'queued' } });
    expect(publishTradingEvent).toHaveBeenCalledWith('news', { newsItem: item });
    expect(analyzeNewsItem).not.toHaveBeenCalled();
    expect(createSignalFromAnalysis).not.toHaveBeenCalled();
    expect(enqueueSignalDeliveries).not.toHaveBeenCalled();
    expect(enqueueNewsOnlyDeliveries).not.toHaveBeenCalled();
  });
  it.each([true, false])('discards legacy demo jobs before broadcasting or analyzing (AI %s)', async enabled => {
    config.ENABLE_AI_SIGNAL = enabled;
    jest.mocked(queryOne).mockResolvedValue({ ...news('demo', 1), url: 'https://example.com/news/6' });
    await processNewsItem('demo');
    expect(publishTradingEvent).not.toHaveBeenCalled();
    expect(analyzeNewsItem).not.toHaveBeenCalled();
    expect(createSignalFromAnalysis).not.toHaveBeenCalled();
  });
  it('retains the explicitly enabled AI pipeline', async () => {
    config.ENABLE_AI_SIGNAL = true;
    const item = news('enabled', 1) as NewsItem;
    const analysis = { summary: 'summary', impact: 'impact', sentiment: 'positive' as const, importance: 'high' as const };
    jest.mocked(queryOne).mockResolvedValue(item);
    jest.mocked(query).mockResolvedValue([]);
    jest.mocked(analyzeNewsItem).mockResolvedValue(analysis);
    jest.mocked(createSignalFromAnalysis).mockResolvedValue(null);
    await processNewsItem('enabled');
    expect(analyzeNewsItem).toHaveBeenCalledWith(item);
    expect(createSignalFromAnalysis).toHaveBeenCalledWith(item, analysis);
    jest.mocked(redisClient.set).mockResolvedValue('OK');
    await enqueueNewsItem('enabled');
    expect(newsQueue.add).toHaveBeenCalledWith('process-news', { newsItemId: 'enabled' });
  });
  it('queries by publication time before ingestion time with the default 30-item limit', async () => {
    await db.getRecentNewsItems();
    expect(query).toHaveBeenCalledWith(expect.stringContaining('SELECT * FROM news_items ORDER BY published_at DESC NULLS LAST, created_at DESC LIMIT $1'), [30]);
  });
});

describe('authenticated preview API', () => {
  let server: Server, base: string;
  const owner = '00000000-0000-4000-8000-000000000001';
  beforeAll(async () => {
    const app = express(); app.use(express.json()); app.use('/api/rules', rulesRouter);
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  async function api(body: unknown, auth = true) {
    jest.mocked(queryOne).mockResolvedValue({ id: owner, isActive: true });
    const response = await fetch(base + '/api/rules/parse-nl', { method: 'POST', headers: {
      'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${jwt.sign({ userId: owner }, config.JWT_SECRET)}` } : {}),
    }, body: JSON.stringify(body) });
    return { response, body: await response.json() as any };
  }
  it('returns a validated preview with warnings and no database mutations or AI calls', async () => {
    const result = await api({ text: '腾讯700.HK MACD金叉时提醒我' });
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get('cache-control')).toBe('no-store');
    expect(result.body.rule).toMatchObject({ symbol: '700.HK', actionType: 'signal_only', dryRun: true });
    expect(typeof result.body.explanation).toBe('string');
    expect(Array.isArray(result.body.warnings)).toBe(true);
    expect(jest.mocked(queryOne).mock.calls.every(([sql]) => sql.trimStart().startsWith('SELECT'))).toBe(true);
    expect(analyzeNewsItem).not.toHaveBeenCalled();
  });
  it('requires trading authentication', async () => {
    expect((await api({ text: '苹果 RSI超卖' }, false)).response.status).toBe(401);
  });
  it.each([{ text: 'AAPL买入' }, { text: '' }, { text: 123 }, { text: 'x'.repeat(2001) },
    { text: 'AAPL RSI超卖', defaults: { positionPct: 500 } }])('returns 400 for %j', async body => {
    expect((await api(body)).response.status).toBe(400);
  });
});
