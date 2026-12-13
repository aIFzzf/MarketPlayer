import axios from 'axios';
import { macroHistory, macroIds, parseFred } from '../src/services/market-data/macro';
const { compare, triggered, ids } = require('../public/js/macro.js');
jest.mock('axios');

it('accepts only the dashboard indicators', async () => {
  expect([...ids].sort()).toEqual([...macroIds].sort());
  await expect(macroHistory('constructor')).rejects.toThrow('Unknown');
});
it('converts millions, ignores missing and invalid dates, checks headers', () => {
  expect(parseFred('observation_date,WALCL\n2026-01-01,2500\n2026-01-02,.\n2026-02-30,2', 'WALCL'))
    .toEqual([{ day: '2026-01-01', value: 2.5 }]);
  expect(() => parseFred('observation_date,WALCL', 'M2SL')).toThrow();
});
it('uses exact prior months and years even with gaps', () => {
  const csv = '\n2025-01-01,100\n2026-01-01,125\n2026-03-01,131\n2026-04-01,130';
  expect(parseFred('observation_date,CPIAUCSL' + csv, 'CPIAUCSL')).toEqual([{ day: '2026-01-01', value: 25 }]);
  expect(parseFred('observation_date,PAYEMS' + csv, 'PAYEMS')).toEqual([{ day: '2026-04-01', value: -1 }]);
});
it('shares a request, uses exchange dates, flags fallback and suppresses stale alerts', async () => {
  jest.useFakeTimers();
  try {
    const get = jest.mocked(axios.get);
    get.mockResolvedValueOnce({ data: { chart: { result: [{ meta: { exchangeTimezoneName: 'America/New_York' },
      timestamp: [1767225600, 1767312000], indicators: { quote: [{ close: [123, null] }] } }] } } });
    const [live] = await Promise.all([macroHistory('NASDAQ'), macroHistory('NASDAQ')]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(live.rows).toEqual([{ day: '2025-12-31', value: 123 }]);
    const rule = { above: true, limit: 123 };
    expect(triggered(rule, live)).toBe(true);
    jest.advanceTimersByTime(3600001);
    get.mockRejectedValueOnce(new Error('offline'));
    const stale = await macroHistory('NASDAQ');
    expect(stale.stale).toBe(true);
    expect(triggered(rule, stale)).toBe(false);
  } finally { jest.useRealTimers(); }
});
it('pairs only shared dates, normalizes after clipping and leaves zero divisors blank', () => {
  const a = [1, 2, 3, 4].map(value => ({ day: '2026-01-0' + value, value }));
  const b = [a[0], a[2], { ...a[3], value: 0 }];
  expect(compare(a, b, 'index', 1).map((r: any) => r.values)).toEqual([[100, 100], [400 / 3, 0]]);
  expect(compare(a, b, 'ratio', 90).map((r: any) => r.values)).toEqual([[1], [1], [null]]);
  expect(compare(a, b, 'diff', 90).at(-1).values).toEqual([4]);
  expect(compare(a, [], 'single', 90)).toHaveLength(4);
});
