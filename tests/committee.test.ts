import { assess, debate, measure, review } from '../src/services/research/committee';
import { EquityArchive } from '../src/services/research/equities';
import { queryOne } from '../src/db/postgres';

jest.mock('../src/db/postgres', () => ({ queryOne: jest.fn() }));

const now = Date.parse('2026-01-02T14:00Z');
const point = { day: '2026-01-02', signalDay: '2025-12-31', fast: 12, slow: 10,
  momentum: -3, volatility: 11, spread: 30, macroDay: '2025-12-30' };
const lab = { code: 'AAPL', params: { market: 'us', symbol: 'AAPL' }, engine: 'abc', runId: '123',
  net: 12, benchmark: 11, maxDrawdown: -10, curve: Array(120).fill(point) };
const event = { title: 'Apple raises earnings guidance', source: 'wire', publishedAt: new Date(now) };
const report = assess(lab, [event], now);

it('excludes demo, low signal, duplicate headlines and non-web links', () => {
  const result = assess(lab, [{ ...event, url: 'https://example.com/news/1' },
    { ...event, title: 'My weekly picks' }, { ...event, url: 'javascript:alert(1)' }, event], now);
  expect(result.events).toEqual([{ title: event.title, day: event.publishedAt.toISOString(), source: 'wire' }]);
  expect(result.verdict).toBe('需要复核');
  expect(result.disagreements).toHaveLength(1);
});

it('keeps risk vetoes ahead of gaps and disagreements', () => {
  const missing = { ...point, spread: null, macroDay: null };
  const risk = assess({ ...lab, maxDrawdown: -30, curve: [point, missing] }, null, now + 8 * 86400000);
  expect(risk.blockers).toHaveLength(3);
  expect(risk.gaps).toHaveLength(2);
  expect(risk.verdict).toBe('研究否决');
  expect(assess(lab, [], now).verdict).toBe('证据不足');
  expect(assess({ ...lab, curve: Array(120).fill({ ...point, momentum: 2 }) }, [event], now).verdict).toBe('可继续研究');
});

it('only shares prior comments with the chair and rejects unsupported citations', async () => {
  const prompts: string[] = [];
  const replies = await debate(report, async prompt => {
    prompts.push(prompt);
    return { model: 'test', text: JSON.stringify({ text: 'comment' + prompts.length, refs: ['T'] }) };
  });
  expect(replies.map(r => r.role)).toEqual(['正方', '反方', '主席']);
  expect(prompts[1]).not.toContain('comment1');
  expect(prompts[2]).toContain('comment1');
  expect(prompts[2]).toContain('comment2');
  await expect(debate(report, async () => ({ model: 'test', text: '{"text":"bad","refs":["X"]}' }))).rejects.toThrow();
});

const row = { report, createdAt: new Date('2026-01-06T01:00Z'), outcome: null, id: 'test' };
const daily = { code: 'AAPL', version: 'v', versions: [], bars: [2,5,6,7,8,9,12,13].map(i => ({
  day: '2026-01-' + String(i).padStart(2, '0'), open: 100, close: i === 12 ? 55 : 50,
  high: 100, low: 50, volume: 1, adjustment: i === 6 ? 0.5 : 1,
})) };
it('starts after the local session and measures only five adjusted bars', () => {
  const o = measure(row, daily);
  expect(o).toMatchObject({ from: '2026-01-06', to: '2026-01-12', trendHit: true, momentumHit: false });
  expect(o.change).toBeCloseTo(10);
  expect(() => measure(row, { ...daily, bars: daily.bars.slice(0, 6) })).toThrow('5 个');
  expect(() => measure(row, { ...daily, bars: daily.bars.slice(1) })).toThrow('基准日');
  expect(measure(row, { ...daily, bars: daily.bars.map(b => ({ ...b, close: 50 })) }).trendHit).toBeNull();
});

it('scopes reads and never refreshes missing or already reviewed reports', async () => {
  const archive = new EquityArchive();
  const load = jest.spyOn(archive, 'load').mockResolvedValue(daily);
  jest.mocked(queryOne).mockResolvedValueOnce(null).mockResolvedValueOnce({ ...row, outcome: {} });
  expect(await review('other', 'test', archive)).toBeNull();
  expect(queryOne).toHaveBeenCalledWith(expect.stringContaining('user_id=$1 AND id=$2'), ['other', 'test']);
  await review('owner', 'test', archive);
  expect(load).not.toHaveBeenCalled();
});

it('preserves all eight comparisons and applies the first matching stage without rounding', () => {
  const result = assess({ ...lab, maxDrawdown: -29.999, net: -0.001 }, [], Date.parse(point.day) + 7 * 86400000);
  const { stages } = result.trace;
  expect(stages.flatMap(s => s.checks).map(c => c.triggered))
    .toEqual([false, false, false, false, true, true, true, true]);
  expect(result.verdict).toBe(stages[1].verdict);
  expect(result.trace.newsCount).toBe(0);
  const missing = assess(lab, null, now);
  expect(missing.trace.newsCount).toBeNull();
  expect(missing.trace.assessedAt).toBe(new Date(now).toISOString());
  expect(report.trace.stages[2].checks[0]).toMatchObject({ ref: 'T', observed: '向上 / 向下' });
});

it('keeps a news snapshot after filtering and does not feed event interpretation into votes', () => {
  const id = '903eef55-a4e0-4d73-b2a7-37ba35cda3f1';
  const source = { ...event, id, symbols: ['AAPL', 'AAPL.US'], content: 'record high' };
  const result = assess(lab, [{ ...source, url: 'https://example.com/news/3' }, source, event], now);
  expect(result.events).toHaveLength(1);
  expect(result.events[0]).toMatchObject({ id, impact: { symbols: expect.arrayContaining(['AAPL.US']),
    directionLabel: expect.any(String), analysis: expect.any(String) } });
  expect(result.events[0].impact?.symbols).not.toContain('AAPL');
  expect(result.events[0]).not.toHaveProperty('content');
  expect(result.verdict).toBe(report.verdict);
  expect(result.trend).toBe(report.trend);
  expect(result.momentum).toBe(report.momentum);
});
