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
