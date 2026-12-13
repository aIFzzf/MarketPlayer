import { fingerprint, technicalSteps, trial } from '../src/services/research/decisions';
import { getMarketAnalysis } from '../src/services/market-data/analysis';
import { getCandlesticks } from '../src/services/market-data';

jest.mock('../src/services/market-data', () => ({
  getCandlesticks: jest.fn(), getQuote: async () => null, getSecurityInfo: async () => ({ circulatingShares: 1000000 }),
}));

async function example(n = 140) {
  const candles = Array.from({ length: n }, (_, i) => ({ timestamp: 1700000000 + i * 86400,
    open: 200+i, close: 200+i, high: 200+i, low: 200+i, volume: 100 }));
  jest.mocked(getCandlesticks).mockResolvedValue(candles);
  const analysis = await getMarketAnalysis('AAPL.US', 'us', '1d');
  const steps = technicalSteps(analysis, { status: 'skipped', reason: 'not_requested' });
  return { steps, analysis, candles };
}
const exclude = (step: string) => ({ step, revision: 1, verdict: 'exclude', note: '复核' });

it('records the exact score inputs, observed bars, and separate commentary', async () => {
  const { steps, analysis, candles } = await example();
  expect(steps[0].facts).toMatchObject({ bars: candles, circulatingShares: 1000000 });
  const votes = steps.flatMap(s => s.vote ? [s.vote] : []);
  expect(votes.map(v => v.weight)).toEqual([30,15,25,10,20]);
  expect(Math.round(50 + votes.reduce((sum,v) => sum + v.weight * v.value / 2, 0))).toBe(analysis.technicalSignal.score);
  expect(steps.at(-1)?.key).toBe('ai');
  expect(fingerprint(steps[0])).not.toEqual(fingerprint({ ...steps[0], facts: null }));
});

it('applies only latest exclusions, preserves the coverage gate and never mutates the decision', async () => {
  const { steps } = await example();
  const original = structuredClone(steps);
  const corrections = [exclude('MACD'), exclude('MA')];
  expect(trial(steps, corrections)).toMatchObject({ coverage: 45, action: 'hold', ready: false });
  const restore = corrections.map(c => ({ ...c, revision: 2, verdict: 'agree' }));
  expect(trial(steps, [...restore, ...corrections])).toBeNull();
  expect(steps).toEqual(original);
});

it('does not assign votes to missing indicators', async () => {
  const { steps } = await example(0);
  expect(steps.some(s => s.vote)).toBe(false);
  expect(trial(steps, [exclude('MACD')])).toBeNull();
});
