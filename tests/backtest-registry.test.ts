import { mkdtemp, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  BacktestRunRecord, getBacktestRun, listBacktestRuns, listBacktestStrategies, makeRunId, saveBacktestRun,
} from '../src/services/quant/backtest-registry';

function record(strategyId: string, runId: string, totalReturnPct: number): BacktestRunRecord {
  return {
    schemaVersion: 1, strategyId, strategyName: `S ${strategyId}`, runId, generatedAt: new Date(2026, 0, 1).toISOString(),
    period: { start: '2020-01-01', end: '2020-01-10' }, universe: ['AAPL.US'], market: 'us', initialCapital: 1000,
    stats: { totalReturnPct, cagrPct: 1, maxDrawdownPct: 2, sharpe: 0.5, trades: 1, winRatePct: 100, profitFactor: null, avgTradePct: 1 },
    benchmark: { symbol: 'SPY', totalReturnPct: 3, curve: [{ date: '2020-01-01', equity: 1000 }, { date: '2020-01-10', equity: 1030 }] },
    equityCurve: [
      { date: '2020-01-01', equity: 1000 }, { date: '2020-01-02', equity: 1010 }, // 同一周
      { date: '2020-01-06', equity: 1020 }, { date: '2020-01-10', equity: 1050 },
    ],
    trades: [], signals: [],
  };
}

describe('backtest registry', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'bt-registry-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('formats run ids as sortable local timestamps', () => {
    expect(makeRunId(new Date(2026, 11, 20, 1, 2, 3))).toBe('20261220-010203');
  });

  it('stores multiple runs per strategy and returns the latest by default', async () => {
    await saveBacktestRun(record('alpha', '20260101-000000', 1), dir);
    await saveBacktestRun(record('alpha', '20260102-000000', 2), dir);
    await saveBacktestRun(record('beta', '20260101-120000', 5), dir);
    expect((await getBacktestRun('alpha', undefined, dir))!.stats.totalReturnPct).toBe(2);
    expect((await getBacktestRun('alpha', '20260101-000000', dir))!.stats.totalReturnPct).toBe(1);
    expect(await getBacktestRun('alpha', '20990101-000000', dir)).toBeNull();
    expect((await listBacktestRuns('alpha', dir)).map(r => r.runId)).toEqual(['20260102-000000', '20260101-000000']);

    const strategies = await listBacktestStrategies(dir);
    expect(strategies.map(s => s.latest.strategyId).sort()).toEqual(['alpha', 'beta']);
    const alpha = strategies.find(s => s.latest.strategyId === 'alpha')!;
    expect(alpha.runCount).toBe(2);
    // 按周抽样并归一到 100
    expect(alpha.curve).toEqual([{ date: '2020-01-02', value: 101 }, { date: '2020-01-10', value: 105 }]);
    expect(alpha.latest).not.toHaveProperty('trades');
  });

  it('rejects path traversal in ids', async () => {
    await expect(getBacktestRun('../etc', undefined, dir)).rejects.toThrow(RangeError);
    await expect(saveBacktestRun(record('ok', '../../x', 1), dir)).rejects.toThrow(RangeError);
  });
});
