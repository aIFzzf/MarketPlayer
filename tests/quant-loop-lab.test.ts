import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import { existsSync, readFileSync } from 'fs';
import { spawnSync } from 'child_process';
import path from 'path';
import quantRoutes from '../src/api/routes/quant';
import { config } from '../src/config';
import { getUserById } from '../src/db/queries';
import { getBrokerAdapter } from '../src/services/broker';
import { placeDirectOrder } from '../src/services/trading/orders';
import {
  computeCompositeScore,
  loopRequestSchema,
  runQuantBacktestLoop,
} from '../src/services/quant/loop-optimizer';
import {
  drainLoopJobs,
  getLoopJobStatus,
  LoopJobConflictError,
  loopJobStartSchema,
  startLoopJob,
  stopLoopJob,
} from '../src/services/quant/loop-job-manager';
import { syntheticCandlesticks } from '../src/services/quant/regression';

jest.mock('../src/config', () => ({ config: { JWT_SECRET: 'quant-loop-test-secret-at-least-32-chars' } }));
jest.mock('../src/db/queries', () => ({
  getUserById: jest.fn(),
  getUserByDiscordId: jest.fn(),
  createOrder: jest.fn(() => { throw new Error('Live orders forbidden'); }),
}));
jest.mock('../src/services/broker', () => ({
  getBrokerAdapter: jest.fn(() => { throw new Error('Live broker forbidden'); }),
}));
jest.mock('../src/services/trading/orders', () => ({
  placeDirectOrder: jest.fn(() => { throw new Error('Live execution forbidden'); }),
}));
jest.mock('../src/services/quant/scanner', () => ({
  scanRequestSchema: {},
  scanWatchlistStrategy: jest.fn(),
}));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

describe('Quant Simulation Backtest & Loop Optimization Lab', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(getUserById).mockImplementation(async id => ({ id, isActive: true } as any));
  });

  afterEach(() => {
    drainLoopJobs();
    expect(getBrokerAdapter).not.toHaveBeenCalled();
    expect(placeDirectOrder).not.toHaveBeenCalled();
  });

  it('runs multi-iteration backtest loop, aggregates matrix, selects bestIteration and bestStrategyBySymbol', async () => {
    const report = await runQuantBacktestLoop({
      rounds: 3,
      iterations: 3,
      instruments: [
        { symbol: 'AAPL.US', market: 'us', candlesticks: syntheticCandlesticks('AAPL.US', 320) },
        { symbol: '700.HK', market: 'hk', candlesticks: syntheticCandlesticks('700.HK', 320) },
      ],
      strategies: ['ema_cross', 'kdj_cross', 'macd_cross'],
      fetchMarketData: false,
    });

    expect(report.loopId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(Number.isNaN(Date.parse(report.completedAt))).toBe(false);
    expect(report.rounds).toBe(3);
    expect(report.iterations).toHaveLength(3);

    // Baseline is always iteration 1 with zero deltas.
    expect(report.baselineIteration.iteration).toBe(1);
    expect(report.baselineIteration.returnDeltaPct).toBe(0);
    expect(report.baselineIteration.sharpeDelta).toBe(0);
    expect(report.baselineIteration.winRateDeltaPct).toBe(0);
    expect(report.baselineIteration.drawdownDeltaPct).toBe(0);

    // Verify matrix dimensions (2 symbols x 3 strategies = 6 cells) and composite score formula.
    for (const iter of report.iterations) {
      expect(iter.matrix).toHaveLength(6);
      const expectedScore = computeCompositeScore({
        avgSharpe: iter.avgSharpe,
        avgReturnPct: iter.avgReturnPct,
        avgWinRatePct: iter.avgWinRatePct,
        worstMaxDrawdownPct: iter.worstMaxDrawdownPct,
      });
      expect(iter.compositeScore).toBeCloseTo(expectedScore, 4);
      expect(iter.returnDeltaPct).toBeCloseTo(iter.avgReturnPct - report.baselineIteration.avgReturnPct, 3);
      expect(iter.sharpeDelta).toBeCloseTo(iter.avgSharpe - report.baselineIteration.avgSharpe, 3);
    }

    // Exactly one iteration is marked as best and has max compositeScore.
    const maxScore = Math.max(...report.iterations.map(i => i.compositeScore));
    expect(report.bestIteration.compositeScore).toBe(maxScore);
    expect(report.iterations.filter(i => i.isBest)).toHaveLength(1);
    expect(report.bestIteration.isBest).toBe(true);

    // bestMatrix carries roundDetails for the UI inline drawer.
    expect(report.bestMatrix).toHaveLength(6);
    for (const cell of report.bestMatrix) {
      expect(cell.rounds).toBe(3);
      expect(cell.dataSource).toBe('provided');
      expect(cell.roundDetails).toHaveLength(3);
    }

    // bestStrategyBySymbol maps each normalized symbol to its winning strategy.
    expect(Object.keys(report.bestStrategyBySymbol).sort()).toEqual(['700.HK', 'AAPL.US']);
    for (const sym of ['AAPL.US', '700.HK']) {
      const winner = report.bestStrategyBySymbol[sym];
      const symCells = report.bestMatrix.filter(c => c.symbol === sym);
      const bestCellScore = Math.max(...symCells.map(c => c.compositeScore));
      expect(winner.compositeScore).toBe(bestCellScore);
    }
  });

  it('supports custom candidates and cooldownBars overrides', async () => {
    const parsed = loopRequestSchema.parse({
      rounds: 2,
      iterations: 2,
      instruments: [{ symbol: 'GC=F', market: 'commodity' }],
      strategies: ['kdj_cross'],
      candidates: [
        { label: 'Custom A', stopLossPct: 3, takeProfitPct: 8, cooldownBars: 2 },
        { label: 'Custom B', stopLossPct: 6, takeProfitPct: 18, cooldownBars: 8 },
      ],
    });
    expect(parsed.candidates).toHaveLength(2);

    const report = await runQuantBacktestLoop({
      rounds: 2,
      instruments: [{ symbol: 'GC=F', market: 'commodity', candlesticks: syntheticCandlesticks('GC=F', 280) }],
      strategies: ['kdj_cross'],
      candidates: [
        { label: 'Custom A', stopLossPct: 3, takeProfitPct: 8, cooldownBars: 2 },
        { label: 'Custom B', stopLossPct: 6, takeProfitPct: 18, cooldownBars: 8 },
      ],
    });

    expect(report.iterations).toHaveLength(2);
    expect(report.iterations[0].label).toBe('Custom A');
    expect(report.iterations[0].params).toEqual({ stopLossPct: 3, takeProfitPct: 8, cooldownBars: 2 });
    expect(report.iterations[1].label).toBe('Custom B');
    expect(report.iterations[1].params).toEqual({ stopLossPct: 6, takeProfitPct: 18, cooldownBars: 8 });
  });

  it('caches public historical bars across candidate iterations when fetchMarketData is true', async () => {
    const bars = syntheticCandlesticks('AAPL.US', 240);
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        chart: {
          result: [{
            timestamp: bars.map(bar => bar.timestamp),
            indicators: {
              quote: [{
                open: bars.map(bar => bar.open),
                high: bars.map(bar => bar.high),
                low: bars.map(bar => bar.low),
                close: bars.map(bar => bar.close),
                volume: bars.map(bar => bar.volume),
              }],
            },
          }],
        },
      }),
    } as Response);

    try {
      const report = await runQuantBacktestLoop({
        rounds: 2,
        iterations: 3,
        instruments: [{ symbol: 'AAPL.US', market: 'us' }],
        strategies: ['ema_cross'],
        fetchMarketData: true,
      });

      expect(report.iterations).toHaveLength(3);
      expect(report.bestMatrix[0].dataSource).toBe('fetched');
      // Only 1 network fetch for AAPL.US across all 3 candidate iterations
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('exposes authenticated & Zod-validated POST /api/trade/quant/loop route', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/trade/quant', quantRoutes);

    const server: Server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${port}/api/trade/quant/loop`;
      const token = jwt.sign({ userId: 'loop-user-1' }, config.JWT_SECRET, { expiresIn: '1h' });

      // 1) Unauthenticated -> 401
      const unauthRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(unauthRes.status).toBe(401);

      // 2) Invalid payload -> 400
      const invalidRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ rounds: 99, iterations: 0 }),
      });
      expect(invalidRes.status).toBe(400);

      // 3) Valid authenticated request -> 200
      const okRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          rounds: 2,
          iterations: 2,
          instruments: [{ symbol: 'AAPL.US', market: 'us' }],
          strategies: ['ema_cross', 'kdj_cross'],
          fetchMarketData: false,
        }),
      });
      expect(okRes.status).toBe(200);
      const body = await okRes.json() as any;
      expect(body.loopId).toBeTruthy();
      expect(body.rounds).toBe(2);
      expect(body.iterations).toHaveLength(2);
      expect(body.bestIteration).toBeDefined();
      expect(body.baselineIteration).toBeDefined();
      expect(body.bestMatrix).toHaveLength(2);
      expect(body.bestStrategyBySymbol['AAPL.US']).toBeDefined();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('ships valid quant.html, quant.css, quant-lab.js and unified topbar nav links', () => {
    const root = path.resolve(__dirname, '..');
    const quantHtmlPath = path.join(root, 'public/quant.html');
    const quantCssPath = path.join(root, 'public/quant.css');
    const quantJsPath = path.join(root, 'public/js/quant-lab.js');
    const tradeHtmlPath = path.join(root, 'public/trade.html');
    const macroHtmlPath = path.join(root, 'public/macro.html');

    expect(existsSync(quantHtmlPath)).toBe(true);
    expect(existsSync(quantCssPath)).toBe(true);
    expect(existsSync(quantJsPath)).toBe(true);

    // Syntax-check frontend script with `node --check`.
    const syntax = spawnSync(process.execPath, ['--check', quantJsPath], { encoding: 'utf8' });
    expect(syntax.status).toBe(0);

    const quantHtml = readFileSync(quantHtmlPath, 'utf8');
    const tradeHtml = readFileSync(tradeHtmlPath, 'utf8');
    const macroHtml = readFileSync(macroHtmlPath, 'utf8');
    const quantJs = readFileSync(quantJsPath, 'utf8');

    // Unified topbar navigation links across trade.html, macro.html, and quant.html.
    expect(tradeHtml).toContain('<a href="/dashboard/quant.html">🧪 量化回测</a>');
    expect(macroHtml).toContain('<a href="/dashboard/quant.html">🧪 量化回测</a>');
    expect(quantHtml).toContain('<a class="active" href="/dashboard/quant.html" aria-current="page">🧪 量化回测</a>');
    expect(quantHtml).toContain('<a href="/dashboard/trade.html">交易工作台</a>');
    expect(quantHtml).toContain('<a href="/dashboard/macro.html">🌍 宏观看板</a>');
    expect(quantHtml).toContain('<a href="/dashboard/insights.html">📈 投资复盘</a>');
    expect(quantHtml).toContain('<a href="/dashboard/dashboard.html">🖥️ 后台监控</a>');

    // Core UI elements & API endpoints referenced.
    expect(quantHtml).toContain('/js/auth.js');
    expect(quantHtml).toContain('/js/quant-lab.js');
    expect(quantHtml).toContain('▶ 运行多品种 × 多策略回测');
    expect(quantHtml).toContain('🔁 启动自动 Loop 寻优');
    expect(quantHtml).toContain('id="loop-continuous"');
    expect(quantHtml).toContain('id="loop-interval"');
    expect(quantHtml).toContain('id="stop-loop-btn"');
    expect(quantHtml).toContain('id="bg-loop-banner"');
    expect(quantHtml).toContain('后台持续自循环');
    expect(quantHtml).toContain('⏹ 停止后台循环');
    expect(quantHtml).toContain('重置模拟盘 ($100,000)');
    expect(quantJs).toContain('window.MarketAuth');
    expect(quantJs).toContain('/api/trade/quant/regression');
    expect(quantJs).toContain('/api/trade/quant/loop');
    expect(quantJs).toContain('/api/trade/quant/loop/start');
    expect(quantJs).toContain('/api/trade/quant/loop/status');
    expect(quantJs).toContain('/api/trade/quant/loop/stop');
    expect(quantJs).toContain('beforeunload');
    expect(quantJs).toContain('/api/trade/paper/summary');
    expect(quantJs).toContain('/api/trade/paper/reset');
  });

  it('runs background loop jobs asynchronously with incremental progress, state persistence, and continuous timer cleanup', async () => {
    const parsed = loopJobStartSchema.parse({
      rounds: 2,
      iterations: 2,
      continuous: true,
      intervalSeconds: 60,
      instruments: [{ symbol: 'AAPL.US', market: 'us' }],
      strategies: ['ema_cross'],
    });
    expect(parsed.continuous).toBe(true);
    expect(parsed.intervalSeconds).toBe(60);

    const userId = 'bg-manager-user-1';
    const { job } = startLoopJob(userId, {
      rounds: 2,
      iterations: 2,
      continuous: false,
      instruments: [
        { symbol: 'AAPL.US', market: 'us', candlesticks: syntheticCandlesticks('AAPL.US', 260) },
      ],
      strategies: ['ema_cross', 'kdj_cross'],
      fetchMarketData: false,
    });

    // Returns immediately before iterations execute.
    expect(job.status).toBe('running');
    expect(job.currentIteration).toBe(0);
    expect(job.totalIterations).toBe(2);
    expect(job.cycleCount).toBe(1);
    expect(job.iterations).toEqual([]);
    expect(job.bestIteration).toBeNull();

    // Starting a second job while one is active throws conflict error.
    expect(() => startLoopJob(userId, {
      rounds: 2,
      iterations: 1,
      instruments: [{ symbol: 'AAPL.US', market: 'us' }],
      strategies: ['ema_cross'],
    })).toThrow(LoopJobConflictError);

    // Wait for background completion.
    const deadline = Date.now() + 15000;
    let status = getLoopJobStatus(userId);
    while (status.activeJob && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
      status = getLoopJobStatus(userId);
    }

    expect(status.activeJob).toBeNull();
    expect(status.latestJob).not.toBeNull();
    expect(status.latestJob?.status).toBe('completed');
    expect(status.latestJob?.currentIteration).toBe(2);
    expect(status.latestJob?.iterations).toHaveLength(2);
    expect(status.latestJob?.bestIteration).not.toBeNull();
    expect(status.latestJob?.bestMatrix).toHaveLength(2);
    expect(status.latestJob?.bestStrategyBySymbol['AAPL.US']).toBeDefined();
    expect(status.history.length).toBeGreaterThanOrEqual(1);

    // Continuous mode schedules next cycle and stopLoopJob cleans up timer immediately.
    const contUser = 'bg-manager-user-continuous';
    startLoopJob(contUser, {
      rounds: 2,
      iterations: 1,
      continuous: true,
      intervalSeconds: 300,
      instruments: [
        { symbol: 'AAPL.US', market: 'us', candlesticks: syntheticCandlesticks('AAPL.US', 260) },
      ],
      strategies: ['ema_cross'],
      fetchMarketData: false,
    });

    let contStatus = getLoopJobStatus(contUser);
    while (contStatus.activeJob?.status === 'running' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
      contStatus = getLoopJobStatus(contUser);
    }
    expect(contStatus.activeJob?.status).toBe('scheduled');
    expect(contStatus.activeJob?.nextRunAt).toBeTruthy();

    const stopRes = stopLoopJob(contUser);
    expect(stopRes.stopped).toBe(true);
    expect(stopRes.job?.status).toBe('stopped');
    expect(stopRes.job?.nextRunAt).toBeNull();
    expect(getLoopJobStatus(contUser).activeJob).toBeNull();
  });

  it('exposes authenticated /loop/start (202), /loop/status (200), and /loop/stop (200) routes', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/trade/quant', quantRoutes);

    const server: Server = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const { port } = server.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}/api/trade/quant`;
      const token = jwt.sign({ userId: 'bg-route-user-1' }, config.JWT_SECRET, { expiresIn: '1h' });
      const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

      // Unauthenticated -> 401
      const unauthStart = await fetch(`${base}/loop/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(unauthStart.status).toBe(401);

      // Invalid payload -> 400
      const invalidStart = await fetch(`${base}/loop/start`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ intervalSeconds: 5 }),
      });
      expect(invalidStart.status).toBe(400);

      // Valid start -> 202
      const startRes = await fetch(`${base}/loop/start`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          rounds: 2,
          iterations: 2,
          continuous: true,
          intervalSeconds: 300,
          instruments: [{ symbol: 'AAPL.US', market: 'us' }],
          strategies: ['ema_cross'],
          fetchMarketData: false,
        }),
      });
      expect(startRes.status).toBe(202);
      const startBody = await startRes.json() as any;
      expect(startBody.job.status).toBe('running');
      expect(startBody.job.continuous).toBe(true);
      expect(startBody.job.totalIterations).toBe(2);

      // Duplicate start while active -> 409
      const dupRes = await fetch(`${base}/loop/start`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          rounds: 2,
          iterations: 1,
          instruments: [{ symbol: 'AAPL.US', market: 'us' }],
          strategies: ['ema_cross'],
        }),
      });
      expect(dupRes.status).toBe(409);

      // Status -> 200
      const statusRes = await fetch(`${base}/loop/status`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(statusRes.status).toBe(200);
      const statusBody = await statusRes.json() as any;
      expect(statusBody.activeJob).not.toBeNull();
      expect(statusBody.latestJob.jobId).toBe(startBody.job.jobId);
      expect(Array.isArray(statusBody.history)).toBe(true);

      // Stop -> 200
      const stopRes = await fetch(`${base}/loop/stop`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(stopRes.status).toBe(200);
      const stopBody = await stopRes.json() as any;
      expect(stopBody.stopped).toBe(true);
      expect(stopBody.job.status).toBe('stopped');

      // Status after stop -> activeJob is null, latestJob preserved
      const afterStopRes = await fetch(`${base}/loop/status`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(afterStopRes.status).toBe(200);
      const afterStopBody = await afterStopRes.json() as any;
      expect(afterStopBody.activeJob).toBeNull();
      expect(afterStopBody.latestJob.status).toBe('stopped');
    } finally {
      drainLoopJobs();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
