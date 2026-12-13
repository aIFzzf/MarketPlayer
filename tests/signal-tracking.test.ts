import { evaluateSignal, trackSignals, pathMetrics } from '../src/services/scheduler/signal-tracking';
import { query } from '../src/db/postgres';
import { fiveMinuteBars } from '../src/services/market-data/public-fallback';

jest.mock('../src/db/postgres', () => ({ query: jest.fn() }));
jest.mock('../src/services/market-data/public-fallback', () => ({ fiveMinuteBars: jest.fn(), candlesticks: async () => [] }));
jest.mock('../src/utils/logger', () => ({ logger: { warn: jest.fn() } }));

const signal = { id: 's', market: 'us', symbol: 'AAPL', direction: 'short', createdAt: new Date('2026-12-04T15:00:00Z'),
  research: { model: 'test', promptHash: 'test', referencePrice: 100 } } as const;
const origin = +signal.createdAt / 1000;
const bar = (offset: number, close = 90) => ({ timestamp: origin + offset, open: 95, high: 100, low: 80, close, volume: 1 });
const sessions = [3, 4, 5, 6, 7].map(n => bar(n * 86400));
const later = new Date('2026-12-12T15:00:00Z');

it('scores both wall-clock horizons and completed exchange sessions with the correct sign', () => {
  const points = evaluateSignal(signal, [bar(899), bar(900), bar(3610)], sessions, sessions, later);
  expect(points.map(p => p.horizon)).toEqual(['15m','1h','1d','3d','5d']);
  expect(points[0].signedReturnPct).toBeCloseTo(5);
  expect(points[4].signedReturnPct).toBeCloseTo(10);
  expect(evaluateSignal({ ...signal, direction: 'long' }, [], sessions, sessions, later)[0].signedReturnPct).toBeCloseTo(-10);
});
it('does not shift a suspended session or replace a missed target with a later price', () => {
  const points = evaluateSignal(signal, [bar(1200)], sessions.slice(1), sessions, new Date('2026-12-11T15:00:00Z'));
  expect(points.map(p => p.horizon)).toEqual(['3d']);
  expect(evaluateSignal(signal, [bar(900)], [], [], signal.createdAt)).toEqual([]);
});
it('uses calendar days for BTC and never fabricates a missing reference', () => {
  expect(evaluateSignal({ ...signal, market: 'btc' }, [], [bar(86400)], [], later)[0].horizon).toBe('1d');
  expect(evaluateSignal({ ...signal, research: undefined }, [], sessions, sessions, later)).toEqual([]);
});
it('backfills a missing baseline from the last already closed bar and inserts once per horizon', async () => {
  const research = { ...signal.research, referencePrice: undefined };
  jest.mocked(query).mockImplementation(async sql => {
    if (sql.includes('WITH due')) return [{ ...signal, research, status: 'expired' }];
    if (sql.includes('SET research')) return [{ research: signal.research }];
    return [];
  });
  jest.mocked(fiveMinuteBars).mockResolvedValueOnce([bar(-300, 100), bar(-60, 123), bar(900)]).mockResolvedValue([]);
  await trackSignals();
  expect(query).toHaveBeenCalledWith(expect.stringContaining('SET research'), ['s', 100, origin]);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('ON CONFLICT (signal_id,horizon) DO NOTHING'),
    ['s', '15m', new Date((origin + 900) * 1000), 95, expect.any(Number), null, null, null]);
});

it('uses only bars between creation and the horizon and reverses short excursions', () => {
  const point = evaluateSignal(signal, [bar(900)], [], [], later)[0];
  const path = [bar(-300), { ...bar(300), high: 110, low: 80 }, { ...bar(900), high: 999 }];
  const [best, worst] = pathMetrics(signal, point, path);
  expect(best).toBeCloseTo(20);
  expect(worst).toBeCloseTo(-10);
});
