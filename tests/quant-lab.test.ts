import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EquityArchive, parseDaily, ticker } from '../src/services/research/equities';
import { labParams, runLab, simulate } from '../src/services/research/lab';
import { ResearchWarehouse } from '../src/services/research/warehouse';

const params = labParams.parse({ market: 'us', symbol: 'AAPL', fast: 2, slow: 3, feeBps: 0, slipBps: 0 });
const bars = Array.from({ length: 26 }, (_, i) => ({
  day: '2026-01-' + String(i + 1).padStart(2, '0'), open: 100 + i, close: 100 + i,
  high: 101 + i, low: 99 + i, volume: 100, adjustment: 1,
}));
it('uses local exchange dates, ignores the current session and rejects missing adjustments', () => {
  const series = { meta: { symbol: 'AAPL', exchangeTimezoneName: 'America/New_York' },
    timestamp: [1767225600, 1767312000], indicators: { quote: [
      { open: [8, 8], high: [10, 10], low: [8, 8], close: [10, 10], volume: [99, 99] }],
    adjclose: [{ adjclose: [5, 5] }] } };
  expect(parseDaily(series, 'AAPL', 1767312000000)).toEqual([expect.objectContaining({ day: '2025-12-31', adjustment: 0.5 })]);
  series.indicators.adjclose[0].adjclose = [];
  expect(() => parseDaily(series, 'AAPL', 1767312000000)).toThrow();
  expect(ticker('700', 'hk')).toBe('0700.HK');
  expect(ticker('600519', 'a')).toBe('600519.SS');
  expect(ticker('BRK.B', 'us')).toBe('BRK-B');
});
it('rejects paths, mismatched markets, inverted periods and conflicting snapshot parameters', () => {
  for (const bad of [{ symbol: '../x' }, { market: 'hk' }, { slow: 2 }, { feeBps: -1 },
    { from: '2026-02-30' }, { version: '1790000000000-' + 'a'.repeat(64), refresh: true }]) {
    expect(labParams.safeParse({ ...params, ...bad }).success).toBe(false);
  }
});
it('uses prior closes, executes at next open, marks gaps, deducts costs on both sides', async () => {
  const crash = bars.map((bar, i) => i === 21 ? { ...bar, close: 80, low: 80 } : bar);
  const job = { bars: crash, spread: {}, params: { ...params, feeBps: 10, slipBps: 20, to: '2026-01-23' } };
  const result = await simulate(job);
  expect(result.trades).toEqual([
    expect.objectContaining({ signalDay: '2026-01-21', day: '2026-01-22', side: 'buy', fill: 121 * 1.002 }),
    expect.objectContaining({ day: '2026-01-23', side: 'sell', fill: 122 * 0.998 }),
  ]);
  expect(result.net).toBeCloseTo(100 * (122 * .998 * .999 / (121 * 1.002 * 1.001) - 1));
  expect(result.maxDrawdown).toBeCloseTo(100 * (80 / (121 * 1.002 * 1.001) - 1));
  expect(result.benchmark).toBeCloseTo(100 * (122 / (121 * 1.002 * 1.001) - 1));
});
it('rejects future or old macro observations and applies a one-session lag to momentum', async () => {
  const job = { bars, params: { ...params, strategy: 'momentum' as const, gate: true } };
  await expect(simulate({ ...job, spread: { '2026-01-01': 50, '2026-02-01': 100 } })).rejects.toThrow('利差');
  const result = await simulate({ ...job, spread: { '2026-01-21': 10 } });
  expect(result.missing).toBe(1);
  expect(result.trades).toEqual([expect.objectContaining({ day: '2026-01-23', macroDay: '2026-01-21' })]);
});
it('reopens exact versions without network, preserves mixed numeric precision and reproduces the curve', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mp-lab-'));
  try {
    const store = new ResearchWarehouse(root, async id => ({
      fetchedAt: Date.now(), stale: false, rows: [{ day: '2026-01-20', value: 4 }, { day: '2026-01-21', value: id === 'US10Y' ? 4.12 : 4.05 }],
    }));
    await store.sync();
    const dir = path.join(root, 'equities');
    const fetcher = jest.fn(async () => bars.map((b, i) => i ? { ...b, close: b.close + 0.125 } : b));
    const stocks = new EquityArchive(dir, fetcher);
    const first = await runLab(params, store, stocks);
    const saved = await stocks.load('AAPL', 'us', first.params.version);
    expect(saved.bars[1].close).toBe(101.125);
    expect((await store.read()).data.US10Y.rows[1].value).toBe(4.12);
    const replay = await runLab(first.params, new ResearchWarehouse(root), new EquityArchive(dir));
    expect(replay).toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(stocks.load('NVDA', 'us', first.params.version)).rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
}, 15000);
