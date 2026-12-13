const { score } = require('../public/js/insights.js');
it('uses only observed horizons, matching benchmark pairs and real path metrics', () => {
  const results = score([{ outcomes: {} }, ...[
    { signedReturnPct: 4, benchmarkReturnPct: 2, favorablePct: 8, adversePct: -1 },
    { signedReturnPct: -2, benchmarkReturnPct: null, favorablePct: null, adversePct: -3 },
  ].map(point => ({ outcomes: { '1d': point } }))], '1d');
  expect(results).toEqual({ count: 2, paired: 1, hit: 50, change: 1, excess: 2, best: 8, worst: -3 });
  expect(score([], '1d')).toMatchObject({ count: 0, hit: null, change: null, excess: null });
});
export {};

it('excludes missing accounts, missing rates and duplicate currency snapshots from history', () => {
  const { equitySeries } = require('../public/js/insights.js');
  const row = { day: '2026-01-02', sampledAt: '2026-01-02T06:00:00Z', broker: 'futu', equity: 780, rate: 7.8 };
  const result = equitySeries([row, { ...row, equity: 1 }, { ...row, broker: 'longbridge', rate: 1 },
    { ...row, day: '2026-01-03' }, { ...row, day: '2026-01-04', rate: null }, { ...row, broker: 'longbridge', day: '2026-01-04' }],
  [{ timestamp: Date.parse(row.sampledAt) / 1000, close: 4000 }]);
  expect(result.map((p: { value: number | null }) => p.value)).toEqual([880, null, null]);
  expect(result[0].benchmark).toBeNull();
});
