import axios from 'axios';
import { parseTreasury, treasuryHistory } from '../src/services/market-data/treasury';
const { paired, parseCsv, bp, csv, windowRows, valid } = require('../public/js/treasury.js');

jest.mock('axios');
const header = 'Date,"10 Yr","7 Yr","2 Yr","3 Mo"';
it('reads maturities by header, rejects invalid dates and never fills a missing yield with zero', () => {
  const rows = parseTreasury([header, '02/30/2026,3,4,2,5', '12/31/2025,3,4,2,5',
    '02/02/2026,4.88,4.80,4.74,4.37', '01/02/2026,3,,N/A,0', '01/03/2026,3,,-0.01,'].join('\r\n'), 2026);
  expect(rows.map(r => r.day)).toEqual(['2026-01-02', '2026-01-03', '2026-02-02']);
  expect(paired(rows, '10Y', '2Y').map(bp)).toEqual([301, 14]);
  expect(paired(rows, '10Y', '3M').map(bp)).toEqual([300, 51]);
  expect(() => parseTreasury('<html>error</html>', 2026)).toThrow();
});

it('coalesces concurrent requests and falls back to previously fetched years on outage', async () => {
  jest.useFakeTimers().setSystemTime(new Date('2026-12-01'));
  const get = jest.mocked(axios.get);
  try {
    let attempts = 0;
    get.mockImplementation(async url => {
      if (!url.includes('/2026/')) throw new Error('down');
      if (++attempts === 1) throw new Error('transient outage');
      return { data: header + '\n01/02/2026,3.22,,4.30,4.40' };
    });
    const [a, b] = await Promise.all([treasuryHistory(), treasuryHistory()]);
    expect(a).toEqual(b);
    expect(get).toHaveBeenCalledTimes(7);
    expect(attempts).toBe(2);
    expect(a.unavailable).toHaveLength(5);
    jest.advanceTimersByTime(3600001);
    get.mockRejectedValue(new Error('down'));
    const stale = await treasuryHistory();
    expect(stale.unavailable).toHaveLength(6);
    expect(stale.rows).toEqual(a.rows);
  } finally { jest.useRealTimers(); }
});

it('imports and exports the selected tenors with negative, flat and positive spreads', () => {
  const data = parseCsv('Date,2Y,10Y,30Y\n2026-03-31,4.02%,4.02,4.6\n2026-02-28,4.1,4.01,5\n2026-02-27,4,4.11,5');
  const rows = paired(data, '10Y', '2Y');
  expect(rows.map(bp)).toEqual([11, -9, 0]);
  expect(windowRows(rows, 1).map(bp)).toEqual([-9, 0]);
  expect(parseCsv(csv(rows, '10Y', '2Y'))).toEqual(data);
});
it.each(['2026-01-01,,3', '2026-01-01,3,=4', '2026-02-30,4,3', '2026-01-01,4,3\n2026-01-01,5,4'])(
  'rejects invalid or ambiguous local data %s', line => expect(() => parseCsv('Date,2Y,10Y\n' + line)).toThrow());
it('validates saved settings including term ordering and at least one visible section', () => {
  const prefs = { name: 'long', long: '30Y', short: '2Y', months: 36, summary: false, history: false, spread: true, curve: false, grid: false };
  expect(valid(prefs)).toBe(true);
  expect(valid({ ...prefs, spread: false })).toBe(false);
  expect(valid({ ...prefs, long: '1Y' })).toBe(false);
});
