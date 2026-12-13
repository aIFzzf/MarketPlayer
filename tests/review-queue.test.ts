const queue = require('../public/js/review-queue.js');
const day = '2026-01-02';
const now = Date.parse('2026-01-09T17:00Z');

it('requires five weekdays strictly between generation and exchange-local today', () => {
  expect(queue.eligible({ day, code: 'AAPL' }, now)).toBe(false);
  expect(queue.eligible({ day, code: 'AAPL' }, now + 86400000)).toBe(true);
  expect(queue.eligible({ day, code: '0700.HK' }, now)).toBe(true);
  expect(queue.eligible({ day, code: '600519.SS' }, now)).toBe(true);
  expect(queue.eligible({ day, code: '0700.HK', change: 0 }, now)).toBe(false);
  expect(queue.eligible({ day, code: '0700.HK', to: day }, now)).toBe(false);
});
it('groups by observation end month and omits flat, pending, neutral and legacy rows', () => {
  const item = { day, direction: -1, change: 1, to: '2026-02-01' };
  expect(queue.monthly([item, { ...item, to: day, change: -1 }, { ...item, change: 0 },
    { ...item, direction: 0 }, { ...item, to: undefined }, { ...item, direction: null }]))
    .toEqual([{ month: '2026-01', hits: 1, count: 1 }, { month: '2026-02', hits: 0, count: 1 }]);
});
it('separates unavailable bars from failures, stopping on rate limits', async () => {
  const progress = jest.fn();
  const result = await queue.run([422,503,200,429,200], async (status: number) =>
    ({ ok: status === 200, status }), progress, () => false);
  expect(result.map((r: { status: string }) => r.status)).toEqual(['waiting','failed','done','failed']);
  expect(progress).toHaveBeenCalledTimes(4);
});
it('honours stop after the current item and propagates account cancellation', async () => {
  let stopped = false;
  const review = jest.fn(async () => { stopped = true; return { ok: true }; });
  await queue.run([1,2], review, () => {}, () => stopped);
  expect(review).toHaveBeenCalledTimes(1);
  await expect(queue.run([1], async () => { throw new DOMException('reset', 'AbortError'); },
    () => {}, () => false)).rejects.toMatchObject({ name: 'AbortError' });
});
export {};
