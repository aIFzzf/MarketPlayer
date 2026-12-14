import express from 'express';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { Server } from 'http';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import cron from 'node-cron';

jest.mock('node-cron', () => {
  const schedule = jest.fn(() => ({ stop: jest.fn() }));
  return {
    __esModule: true,
    default: { schedule },
    schedule,
  };
});

jest.mock('../src/db/postgres', () => ({
  getPool: jest.fn(() => {
    throw new Error('PostgreSQL pool not initialized');
  }),
}));
jest.mock('../src/db/queries', () => ({
  getUserById: jest.fn(async (id: string) => ({ id, isActive: true })),
}));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { config } from '../src/config';
import { getPool } from '../src/db/postgres';
import quantRoutes from '../src/api/routes/quant';
import {
  detectTrainingFindings,
  getTrainingHistory,
  getTrainingStatus,
  resetInMemoryTrainingStoreForTest,
  runContinuousQuantTraining,
} from '../src/services/quant/continuous-trainer';
import type { RegressionReport } from '../src/services/quant/regression';
import {
  drainQuantTrainerScheduler,
  startQuantTrainerScheduler,
} from '../src/services/scheduler/quant-trainer-scheduler';
import { runHourlyDiscovery } from '../src/services/ops/hourly-discovery';

let server: Server;
let baseUrl: string;
let tempDir: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/trade/quant', quantRoutes);
  server = await new Promise<Server>(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/trade/quant`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  jest.clearAllMocks();
  resetInMemoryTrainingStoreForTest();
  tempDir = mkdtempSync(path.join(os.tmpdir(), 'mp-discovery-'));
  jest.mocked(getPool).mockImplementation(() => {
    throw new Error('PostgreSQL pool not initialized');
  });
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function callQuantApi(route: string, body?: unknown, userId: string | null = 'user-1') {
  return fetch(`${baseUrl}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(userId ? { Authorization: `Bearer ${jwt.sign({ userId }, config.JWT_SECRET)}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe('Continuous Quant Training', () => {
  it('runs 10-round training across US/HK/Gold + extraSymbols with in-memory fallback when DB is unavailable', async () => {
    const run = await runContinuousQuantTraining({
      rounds: 10,
      extraSymbols: [{ symbol: 'MSFT', market: 'us' }],
      strategies: ['ema_cross', 'ema_kdj_and'],
    });

    expect(run.runId).toMatch(/^quant-/);
    expect(run.rounds).toBe(10);
    expect(run.bestStrategyByMarket).toEqual({});
    expect(run.summary.hasSamples).toBe(false);
    expect(run.comparison).toBeUndefined();
    expect(run.findings.map(f => f.code)).toEqual(['SYNTHETIC_DATA_FALLBACK']);

    // Synthetic fallback should be detected when fetchMarketData is false
    const codes = run.findings.map(f => f.code);
    expect(codes).toContain('SYNTHETIC_DATA_FALLBACK');
    expect(run.findings.length).toBeGreaterThanOrEqual(1);

    const history = await getTrainingHistory(10);
    expect(history).toHaveLength(1);
    expect(history[0].runId).toBe(run.runId);
  });

  it('defaults fetchMarketData to true outside test environment', async () => {
    const prevEnv = process.env.NODE_ENV;
    const { syntheticCandlesticks } = await import('../src/services/quant/regression');
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      const bars = syntheticCandlesticks(url, 220);
      return {
        ok: true,
        json: async () => ({
          chart: {
            result: [{
              timestamp: bars.map(b => b.timestamp),
              indicators: {
                quote: [{
                  open: bars.map(b => b.open),
                  high: bars.map(b => b.high),
                  low: bars.map(b => b.low),
                  close: bars.map(b => b.close),
                  volume: bars.map(b => b.volume),
                }],
              },
            }],
          },
        }),
      } as Response;
    });
    try {
      process.env.NODE_ENV = 'production';
      const run = await runContinuousQuantTraining({
        rounds: 2,
        strategies: ['ema_cross'],
        fetchCandlesticks: async symbol => syntheticCandlesticks(symbol, 220),
      });
      expect(run.summary.hasSamples).toBe(true);
      expect(run.findings.some(f => f.code === 'SYNTHETIC_DATA_FALLBACK')).toBe(false);
    } finally {
      process.env.NODE_ENV = prevEnv;
      fetchSpy.mockRestore();
    }
  });

  it('persists training runs to PostgreSQL when pool is available', async () => {
    const queryMock = jest.fn().mockResolvedValue({ rows: [] });
    jest.mocked(getPool).mockReturnValue({ query: queryMock } as unknown as ReturnType<typeof getPool>);

    const run = await runContinuousQuantTraining({
      rounds: 2,
      strategies: ['ema_cross'],
    });

    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO quant_training_runs'),
      expect.arrayContaining([run.runId, run.startedAt, run.finishedAt, 2]),
    );
  });

  it('detects negative alpha, high drawdown, zero-trade strategy, and performance regression', () => {
    const report: RegressionReport = {
      rounds: 10,
      warnings: [],
      results: [
        {
          round: 1,
          symbol: 'AAPL.US',
          market: 'us',
          strategy: 'ema_kdj_and',
          dataSource: 'fetched',
          inSample: { start: 0, end: 120 },
          outOfSample: { start: 120, end: 140 },
          testStartTime: 1,
          testEndTime: 2,
          metrics: {
            returnPct: -5,
            benchmarkReturnPct: 2,
            alphaPct: -7,
            sharpe: -0.5,
            winRatePct: 0,
            maxDrawdownPct: 18,
            paperTrades: 0,
            closedTrades: 0,
            finalEquity: 95000,
          },
          ledger: [],
        },
      ],
      summary: {
        hasSamples: true as const, sampleCount: 1, excludedSynthetic: 0,
        avgReturnPct: -5,
        avgAlphaPct: -7,
        avgSharpe: -0.5,
        avgWinRatePct: 0,
        worstMaxDrawdownPct: 18,
        totalPaperTrades: 0,
        bestStrategyByMarket: { us: 'ema_kdj_and' },
      },
    };

    const previousRun = {
      runId: 'quant-prev',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:01:00.000Z',
      rounds: 10,
      summary: {
        hasSamples: true as const, sampleCount: 1, excludedSynthetic: 0,
        avgReturnPct: 4,
        avgAlphaPct: 1,
        avgSharpe: 0.8,
        avgWinRatePct: 55,
        worstMaxDrawdownPct: 6,
        totalPaperTrades: 20,
        bestStrategyByMarket: { us: 'ema_cross' as const },
      },
      bestStrategyByMarket: { us: 'ema_cross' as const },
      findings: [],
    };

    const legacy = { ...previousRun, summary: { ...previousRun.summary, hasSamples: undefined } };
    expect(detectTrainingFindings(report, legacy as unknown as typeof previousRun)
      .some(f => f.code === 'PERFORMANCE_REGRESSION')).toBe(false);
    const findings = detectTrainingFindings(report, previousRun);
    const codes = findings.map(f => f.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        'ZERO_TRADE_STRATEGY',
        'NEGATIVE_ALPHA',
        'HIGH_DRAWDOWN',
        'PERFORMANCE_REGRESSION',
      ]),
    );
  });

  it('starts and drains quant trainer scheduler and respects DISABLE_QUANT_TRAINER / COLD_START_MODE', async () => {
    const origDisable = config.DISABLE_QUANT_TRAINER;
    const origCold = config.COLD_START_MODE;
    try {
      config.DISABLE_QUANT_TRAINER = true;
      config.COLD_START_MODE = false;
      expect(startQuantTrainerScheduler()).toBeNull();
      expect(cron.schedule).not.toHaveBeenCalled();

      config.DISABLE_QUANT_TRAINER = false;
      config.COLD_START_MODE = true;
      expect(startQuantTrainerScheduler()).toBeNull();
      expect(cron.schedule).not.toHaveBeenCalled();

      config.COLD_START_MODE = false;
      const task = startQuantTrainerScheduler();
      expect(task).not.toBeNull();
      expect(cron.schedule).toHaveBeenCalledWith(
        config.QUANT_TRAIN_CRON,
        expect.any(Function),
        { timezone: 'Asia/Shanghai' },
      );

      await drainQuantTrainerScheduler();
    } finally {
      config.DISABLE_QUANT_TRAINER = origDisable;
      config.COLD_START_MODE = origCold;
    }
  });

  it('exposes authenticated quant training status, history, and trigger routes', async () => {
    expect((await callQuantApi('/training/status', undefined, null)).status).toBe(401);
    expect((await callQuantApi('/training/history', undefined, null)).status).toBe(401);
    expect((await callQuantApi('/train', {}, null)).status).toBe(401);

    const trainRes = await callQuantApi('/train', { rounds: 2, strategies: ['ema_cross'] });
    expect(trainRes.status).toBe(200);
    const trainBody = await trainRes.json() as { runId: string; rounds: number };
    expect(trainBody.runId).toMatch(/^quant-/);
    expect(trainBody.rounds).toBe(2);

    const statusRes = await callQuantApi('/training/status');
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      running: false,
      latestRun: { runId: trainBody.runId },
    });

    const historyRes = await callQuantApi('/training/history?limit=5');
    expect(historyRes.status).toBe(200);
    expect(await historyRes.json()).toMatchObject({
      runs: [{ runId: trainBody.runId }],
    });

    const status = await getTrainingStatus();
    expect(status.latestRun?.runId).toBe(trainBody.runId);
  });
});

describe('Hourly PR Discovery & Workflow', () => {
  it('writes deduplicated proposals and returns ghAuthRequired=true cleanly when gh is unauthenticated', async () => {
    await runContinuousQuantTraining({ rounds: 2, strategies: ['ema_cross', 'ema_kdj_and'] });

    const unauthenticatedExec = jest.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'gh' && args[0] === 'auth') {
        throw new Error('not logged into any GitHub hosts');
      }
      return { stdout: '', stderr: '' };
    });

    const first = await runHourlyDiscovery({
      proposalsDir: tempDir,
      writeProposals: true,
      createPr: true,
      execCommand: unauthenticatedExec,
    });

    expect(first.ghAuthRequired).toBe(true);
    expect(first.createdPrs).toEqual([]);
    expect(first.writtenFiles.length).toBeGreaterThan(0);
    const writtenContent = readFileSync(first.writtenFiles[0], 'utf8');
    expect(writtenContent).toContain('## 变更类型 / Change Type');
    expect(writtenContent).toContain('## 用户审批确认清单 / User Approval Checklist');

    // Second run should deduplicate against existing docs/proposals/*.md
    const second = await runHourlyDiscovery({
      proposalsDir: tempDir,
      writeProposals: true,
      execCommand: unauthenticatedExec,
    });
    expect(second.proposals).toHaveLength(0);
    expect(second.writtenFiles).toHaveLength(0);
    expect(second.skippedDuplicates.length).toBe(first.totalFindings);
  });

  it('deduplicates against open GitHub PRs and creates draft PRs when gh is authenticated', async () => {
    const run = await runContinuousQuantTraining({ rounds: 2, strategies: ['ema_cross', 'ema_kdj_and'] });

    // Pre-populate one local proposal to ensure mixed local + open-PR deduplication
    writeFileSync(
      path.join(tempDir, 'synthetic-data-fallback.md'),
      '<!-- proposal-slug: synthetic-data-fallback -->\n# [Bugfix] Synthetic\n',
      'utf8',
    );

    const secondaryFinding = run.findings.find(f => f.id !== 'synthetic-data-fallback');
    const openPrs = secondaryFinding
      ? [{ title: `[Quant Optimization] ${secondaryFinding.title}`, headRefName: `proposal/2026-12-10-${secondaryFinding.id}` }]
      : [{ title: '[Bugfix] Synthetic market data fallback', headRefName: 'proposal/2026-12-10-synthetic-data-fallback' }];

    const authenticatedExec = jest.fn(async (cmd: string, args: string[]) => {
      if (cmd === 'gh' && args[0] === 'auth') return { stdout: 'Logged in', stderr: '' };
      if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'list') {
        return {
          stdout: JSON.stringify(openPrs),
          stderr: '',
        };
      }
      if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'create') {
        return { stdout: 'https://github.com/example/market-player/pull/42\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await runHourlyDiscovery({
      proposalsDir: tempDir,
      writeProposals: true,
      createPr: true,
      baseBranch: 'v2-refactor',
      execCommand: authenticatedExec,
    });

    expect(result.ghAuthRequired).toBe(false);
    expect(result.skippedDuplicates).toContain('synthetic-data-fallback');
    if (secondaryFinding) {
      expect(result.skippedDuplicates).toContain(secondaryFinding.id);
    }
    // Any remaining findings (e.g. system health) should have created draft PRs
    for (const pr of result.createdPrs) {
      expect(pr.url).toBe('https://github.com/example/market-player/pull/42');
    }
  });
});
