import { generateSignal } from '../src/services/ai/analyzer';
import { AIProviderFactory, AIMessage } from '../src/services/ai/base';
import { getQuote, getCandlesticks, getSecurityInfo } from '../src/services/market-data';
import { processSignal } from '../src/queues/news-queue';
import * as db from '../src/db/queries';
import { Signal, NewsItem } from '../src/models/signal';

jest.mock('../src/config', () => ({ config: { AI_DAILY_CALL_LIMIT: 100, AI_PROVIDER: 'test', REDIS_URL: 'redis://localhost:6379' } }));
jest.mock('../src/db/redis', () => ({ redisClient: { get: jest.fn(async () => null), incr: jest.fn(), expire: jest.fn() } }));
jest.mock('../src/db/postgres', () => ({ query: jest.fn(), transaction: jest.fn(async fn => fn({ query: jest.fn() })) }));
jest.mock('../src/db/queries', () => ({ getNewsItem: jest.fn(), getActiveSignalForSymbol: jest.fn(), createSignal: jest.fn() }));
jest.mock('../src/services/ai/base', () => ({ AIProviderFactory: { create: jest.fn() } }));
jest.mock('../src/services/market-data', () => ({ getQuote: jest.fn(), getCandlesticks: jest.fn(), getSecurityInfo: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../src/queues/delivery-queue', () => ({ enqueueSignalDeliveries: jest.fn(), enqueueNewsOnlyDeliveries: jest.fn() }));
jest.mock('bullmq', () => ({ Queue: jest.fn(), Worker: jest.fn(() => ({ on: jest.fn() })) }));

const news = { id: 'news', title: 'Earnings', market: 'us', symbols: ['AAPL'] } as NewsItem;
const analysis = { summary: 'Results', impact: 'Growth', sentiment: 'positive' as const, importance: 'high' as const };
const sendMessage = jest.fn();
const generated = { should_generate: true, direction: 'long', confidence: 80, suggested_position_pct: 5,
  reasoning: 'Growth and support', key_risk: 'Reversal', entry_price: 100, stop_loss_pct: 5, take_profit_pct: 12 };

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(AIProviderFactory.create).mockReturnValue({ sendMessage, getProviderName: () => 'test', estimateCost: () => 0 });
  sendMessage.mockResolvedValue({ content: JSON.stringify(generated), model: 'test', usage: { inputTokens: 10, outputTokens: 20 } });
  jest.mocked(getQuote).mockResolvedValue({ symbol: 'AAPL.US', market: 'us', price: 105, prevClose: 100,
    timestamp: 1, open: 100, high: 106, low: 99, volume: 1000 });
  jest.mocked(getCandlesticks).mockResolvedValue([
    { timestamp: 1, open: 99, high: 101, low: 98, close: 100, volume: 1000 },
    { timestamp: 2, open: 100, high: 106, low: 99, close: 105, volume: 2000 },
  ]);
  jest.mocked(getSecurityInfo).mockResolvedValue(null);
});

it('injects live quote, change, daily/weekly MACD and chip levels, and parses entry and protection percentages', async () => {
  expect(await generateSignal(news, analysis)).toMatchObject({ entryPrice: 100, stopLossPct: 5, takeProfitPct: 12 });
  const prompt = (sendMessage.mock.calls[0][0] as AIMessage[])[0].content;
  expect(prompt).toContain('"price":105');
  expect(prompt).toContain('"changePct":5');
  for (const key of ['dailyMACD', 'weeklyMACD', 'dif', 'dea', 'histogram', 'avgCost', 'profitRatio', 'supportLevel', 'resistanceLevel']) {
    expect(prompt).toContain(`"${key}"`);
  }
  expect(getCandlesticks).toHaveBeenCalledWith('AAPL', 'us', '1d');
  expect(getCandlesticks).toHaveBeenCalledWith('AAPL', 'us', '1w');
});

it('continues with news-only context when every market read fails', async () => {
  jest.mocked(getQuote).mockRejectedValue(new Error('offline'));
  jest.mocked(getCandlesticks).mockRejectedValue(new Error('offline'));
  expect(await generateSignal(news, analysis)).toMatchObject({ confidence: 80 });
  expect(sendMessage.mock.calls[0][0][0].content).toContain('Market data unavailable');
});

it('keeps daily indicators and live quote when weekly bars fail', async () => {
  jest.mocked(getCandlesticks).mockImplementation(async (_symbol, _market, timeframe) => {
    if (timeframe === '1w') throw new Error('weekly offline');
    return [{ timestamp: 1, open: 100, low: 99, high: 101, close: 100, volume: 10 }];
  });
  await generateSignal(news, analysis);
  const prompt = sendMessage.mock.calls[0][0][0].content;
  expect(prompt).toContain('"weeklyMACD":null');
  expect(prompt).toContain('"dailyMACD":{');
  expect(prompt).toContain('"price":105');
});

it('accepts older responses and drops invalid optional protection values', async () => {
  sendMessage.mockResolvedValueOnce({ content: JSON.stringify({ ...generated, entry_price: -1, stop_loss_pct: 100, take_profit_pct: null }),
    model: 'test', usage: { inputTokens: 1, outputTokens: 1 } });
  expect(await generateSignal(news, analysis)).toMatchObject({ entryPrice: undefined, stopLossPct: undefined, takeProfitPct: undefined });
  sendMessage.mockResolvedValueOnce({ content: JSON.stringify({ ...generated, confidence: 10 }), model: 'test', usage: { inputTokens: 1, outputTokens: 1 } });
  expect(await generateSignal(news, analysis)).toBeNull();
});

it('persists generated stop-loss/take-profit percentages through the news queue', async () => {
  jest.mocked(db.getNewsItem).mockResolvedValue(news);
  jest.mocked(db.getActiveSignalForSymbol).mockResolvedValue(null);
  jest.mocked(db.createSignal).mockResolvedValue({ id: 'signal' } as Signal);
  expect(await processSignal('news', analysis)).toBe('signal');
  expect(db.createSignal).toHaveBeenCalledWith(expect.objectContaining({ stopLossPct: 5, takeProfitPct: 12 }));
});

it('separates an observed reference from the suggested entry and hashes the prompt template', async () => {
  const quoteAt = Math.floor(Date.now() / 1000) - 5;
  jest.mocked(getQuote).mockResolvedValue({ symbol: 'AAPL.US', market: 'us', price: 105,
    timestamp: quoteAt, open: 100, high: 106, low: 99, volume: 1000 });
  expect((await generateSignal(news, analysis))?.research).toMatchObject({
    referencePrice: 105, suggestedPrice: 100, quoteAt, model: 'test', promptHash: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
});
