import { query } from '../src/db/postgres';
import { executionSummary, readJournal, saveJournalEntry } from '../src/services/trading/journal';
import { reviewExecution } from '../src/services/ai/analyzer';
import { AIProviderFactory } from '../src/services/ai/base';

jest.mock('../src/db/postgres', () => ({ query: jest.fn() }));
jest.mock('../src/db/redis', () => ({ redisClient: { get: async () => null, incr: jest.fn(), expire: jest.fn() } }));
jest.mock('../src/services/market-data', () => ({}));
jest.mock('../src/services/ai/base', () => ({ AIProviderFactory: { create: jest.fn() } }));
jest.mock('../src/config', () => ({ config: { AI_PROVIDER: 'test', AI_API_KEY: 'test', AI_DAILY_CALL_LIMIT: 50 } }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn() } }));

const row = { id: 'private-id', note: 'private-note', direction: 'buy' as const, status: 'filled', filledQuantity: 5,
  referencePrice: 100, executedPrice: 101, fee: 0, feeCurrency: 'USD', confirmedAt: null };
it('measures adverse fills on both sides, counts missing fees and separates currencies', () => {
  const s = executionSummary([row, { ...row, direction: 'sell', status: 'partial_filled', executedPrice: 99, fee: 10, feeCurrency: 'HKD' },
    { ...row, fee: null, executedPrice: null }, { ...row, filledQuantity: 0, status: 'reconciliation' }]);
  expect(s).toMatchObject({ orders: 4, filled: 3, pendingReview: 1, missingFees: 1, fees: { USD: 0, HKD: 10 }, priced: 2 });
  expect(s.meanCostBps).toBeCloseTo(100);
  expect(executionSummary([]).meanCostBps).toBeNull();
});
it('uses Monday through Sunday across a year boundary and validates dates', async () => {
  jest.mocked(query).mockResolvedValue([]);
  expect(await readJournal('owner', { date: '2027-01-03', period: 'week' })).toMatchObject({ start: '2026-12-28', end: '2027-01-03' });
  expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE o.user_id = $1'), ['owner', '2026-12-28', '2027-01-03']);
  await expect(readJournal('owner', { date: '2026-02-30', period: 'day' })).rejects.toThrow();
});
it('keeps an unknown fee distinct from zero and refuses a foreign order', async () => {
  jest.mocked(query).mockResolvedValueOnce([]);
  await expect(saveJournalEntry('other', 'id', { note: '', fee: null, feeCurrency: null })).rejects.toMatchObject({ status: 404 });
  await expect(saveJournalEntry('owner', 'id', { note: '', fee: 0, feeCurrency: null })).rejects.toThrow();
  await expect(saveJournalEntry('owner', 'id', { note: '', fee: -1, feeCurrency: 'USD' })).rejects.toThrow();
});
it('sends only aggregate execution fields to the optional reviewer', async () => {
  const sendMessage = jest.fn().mockResolvedValue({ model: 'stub', content: '结果', usage: { inputTokens: 10, outputTokens: 4 } });
  jest.mocked(AIProviderFactory.create).mockReturnValue({ sendMessage, getProviderName: () => 'test', estimateCost: () => 0 });
  expect(await reviewExecution(executionSummary([row]))).toMatchObject({ status: 'completed' });
  expect(JSON.stringify(sendMessage.mock.calls)).not.toMatch(/private|USD/);
  expect(JSON.stringify(sendMessage.mock.calls)).toContain('meanCostBps');
});
