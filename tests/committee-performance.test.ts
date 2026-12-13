import { freeze, performance, samples } from '../src/services/research/performance';
import { query } from '../src/db/postgres';
jest.mock('../src/db/postgres', () => ({ query: jest.fn() }));

const report = { params: { market: 'us' as const }, code: 'AAA', trend: 1, momentum: -1, regime: '倒挂',
  verdict: '可继续研究', reviews: [{ role: '主席', direction: 1 }, { role: '反方', direction: 0 }] };
const now = new Date('2026-03-01T12:00Z');
const rows = Array.from({ length: 10 }, (_, i) => ({ id: String(i), report,
  createdAt: new Date(Date.UTC(2026, 0, i + 1, 12)), outcome: { from: '2026-01-12', to: '2026-01-16', change: 2 } }));

it('uses prior same-market completed observations, smooths scores and gates paper exposure', () => {
  const future = { ...rows[0], createdAt: new Date('2026-02-28'), outcome: { ...rows[0].outcome, to: '2026-03-01' } };
  const other = { ...rows[0], report: { ...report, params: { market: 'hk' as const } } };
  const f = freeze(report, [...rows, future, other], now);
  expect(f.scope).toBe('同市场同利差环境');
  expect(f.weights.map(s => s.count)).toEqual([10,10,0,0,10]);
  expect(f.weights[0].weight).toBeCloseTo(3 / 7);
  expect(f.weights[1].weight).toBeCloseTo(1 / 7);
  expect(f.long).toBe(true);
  expect(freeze({ ...report, verdict: '研究否决' }, rows, now).long).toBe(false);
  expect(freeze({ ...report, reviews: [] }, rows.slice(1), now).direction).toBe(0);
  expect(freeze({ ...report, regime: '正利差' }, rows, now).scope).toBe('同市场');
});

it('deduplicates by exchange day, excludes flat or missing outcomes and never reconstructs old portfolios', () => {
  const pending = { ...rows[0], outcome: null };
  const later = { ...rows[0], createdAt: new Date('2026-01-02T01:00Z') };
  const flat = { ...rows[2], outcome: { ...rows[2].outcome, change: 0 } };
  const [all, segment] = performance([later, pending, rows[1], flat]);
  expect(all.duplicates).toBe(1);
  expect(all.completed).toBe(2);
  expect(all.stats.map(s => s.rate)).toEqual([1,0,null,null,1]);
  expect(segment.label).toBe('美股 · 倒挂');
  expect(segment.forward.mean).toBeNull();
});

it('charges both sides of long observations and keeps cash at zero', () => {
  const forward = freeze(report, [], now);
  const [all] = performance(rows.slice(0, 2).map((row, i) => ({ ...row,
    report: { ...report, forward: { ...forward, long: i === 0 } } })));
  expect(all.forward).toMatchObject({ count: 2, longs: 1, hits: 2, scored: 2 });
  expect(all.forward.mean).toBeCloseTo(0.9185, 3);
  expect(all.ledger[1].net).toBe(0);
});

it('restricts the history window to its owner', async () => {
  await samples('owner');
  expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE user_id=$1'), ['owner']);
});

it('retains an explicit AI forecast and rejects out-of-range directions', async () => {
  const { debate } = await import('../src/services/research/committee');
  const facts = { code: 'AAA', events: [], evidence: [] } as unknown as Parameters<typeof debate>[0];
  const reply = (direction: number) => async () => ({
    text: JSON.stringify({ text: '观点', refs: ['T'], direction }), model: 'fixture',
  });
  expect((await debate(facts, reply(-1))).map(r => r.direction)).toEqual([-1, -1, -1]);
  await expect(debate(facts, reply(2))).rejects.toThrow();
});
