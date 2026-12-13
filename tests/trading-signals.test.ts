import { createSignalFromAnalysis } from '../src/services/trading/signals';
import * as db from '../src/db/queries';
import { transaction } from '../src/db/postgres';
import { generateSignal } from '../src/services/ai/analyzer';
import { NewsItem, Signal } from '../src/models/signal';

jest.mock('../src/db/queries', () => ({ getActiveSignalForSymbol: jest.fn(), getSignal: jest.fn(), createSignal: jest.fn() }));
jest.mock('../src/db/postgres', () => ({ transaction: jest.fn() }));
jest.mock('../src/services/ai/analyzer', () => ({ generateSignal: jest.fn() }));
const news = { id: 'news', market: 'us', symbols: ['AAPL'] } as NewsItem;
const analysis = { summary: 'Results', impact: 'Growth', sentiment: 'positive' as const, importance: 'high' as const };
const signal = { id: 'signal' } as Signal;
const lockQuery = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(transaction).mockImplementation(async fn => fn({ query: lockQuery } as unknown as Parameters<Parameters<typeof transaction>[0]>[0]));
  jest.mocked(db.getActiveSignalForSymbol).mockResolvedValue(null);
  jest.mocked(db.createSignal).mockResolvedValue(signal);
  jest.mocked(generateSignal).mockResolvedValue({ shouldGenerate: true, keyRisk: 'Reversal', direction: 'long', confidence: 90, suggestedPositionPct: 5, reasoning: 'Growth', stopLossPct: 4, takeProfitPct: 12 });
});

it('persists protection percentages and a 15-minute expiry', async () => {
  const before = Date.now();
  expect(await createSignalFromAnalysis(news, analysis)).toBe(signal);
  expect(db.createSignal).toHaveBeenCalledWith(expect.objectContaining({ newsItemId: news.id, symbol: 'AAPL', market: 'us', stopLossPct: 4, takeProfitPct: 12 }));
  const expires = jest.mocked(db.createSignal).mock.calls[0][0].expiresAt!.getTime();
  expect(expires).toBeGreaterThanOrEqual(before + 15 * 60 * 1000);
  expect(expires).toBeLessThanOrEqual(Date.now() + 15 * 60 * 1000);
});

it('reuses an active signal under the symbol advisory lock without another AI call or write', async () => {
  jest.mocked(db.getActiveSignalForSymbol).mockResolvedValue({ id: signal.id });
  jest.mocked(db.getSignal).mockResolvedValue(signal);
  expect(await createSignalFromAnalysis(news, analysis)).toBe(signal);
  expect(lockQuery).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), ['signal:us:AAPL']);
  expect(generateSignal).not.toHaveBeenCalled();
  expect(db.createSignal).not.toHaveBeenCalled();
});

it.each([{ ...news, market: 'macro' }, { ...news, symbols: [] }])('skips non-trading news %s', async item => {
  expect(await createSignalFromAnalysis(item as NewsItem, analysis)).toBeNull();
  expect(generateSignal).not.toHaveBeenCalled();
});

it('does not persist low-confidence analysis', async () => {
  jest.mocked(generateSignal).mockResolvedValue(null);
  expect(await createSignalFromAnalysis(news, analysis)).toBeNull();
  expect(db.createSignal).not.toHaveBeenCalled();
});
