import { randomUUID } from 'crypto';
import { z } from 'zod';
import { ChartMarket } from '../../types/market';
import type { Candlestick } from '../market-data/types';
import { logger } from '../../utils/logger';
import {
  aggregateSymbolStrategyMatrix,
  BestSymbolStrategy,
  computeCompositeScore,
  DetailedMatrixCell,
  LoopCandidate,
  LoopIterationResult,
  loopRequestBaseSchema,
  refineLoopRequest,
  resolveLoopCandidates,
  selectBestStrategyBySymbol,
} from './loop-optimizer';
import { runQuantAutoRegression } from './regression';

const MAX_HISTORY_PER_USER = 10;

export const loopJobStartSchema = loopRequestBaseSchema.extend({
  continuous: z.boolean().default(false),
  intervalSeconds: z.number().int().min(10).max(3600).default(300),
}).strict().superRefine(refineLoopRequest);

export type LoopJobStartInput = z.input<typeof loopJobStartSchema> & {
  fetchCandlesticks?: (symbol: string, market: ChartMarket) => Promise<Candlestick[]>;
};

export type LoopJobStatus = 'running' | 'scheduled' | 'completed' | 'stopped' | 'failed';

export interface LoopJob {
  jobId: string;
  userId: string;
  status: LoopJobStatus;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  nextRunAt: string | null;
  currentIteration: number;
  totalIterations: number;
  cycleCount: number;
  continuous: boolean;
  intervalSeconds: number;
  rounds: number;
  instrumentsCount: number;
  strategiesCount: number;
  iterations: LoopIterationResult[];
  baselineIteration: LoopIterationResult | null;
  bestIteration: LoopIterationResult | null;
  bestMatrix: DetailedMatrixCell[];
  bestStrategyBySymbol: Record<string, BestSymbolStrategy>;
  warnings: string[];
  error: string | null;
}

export interface LoopJobStatusResponse {
  activeJob: LoopJob | null;
  latestJob: LoopJob | null;
  history: LoopJob[];
}

export class LoopJobConflictError extends Error {
  readonly statusCode = 409;

  constructor(message = '已有后台寻优任务运行中，请先停止后再启动') {
    super(message);
    this.name = 'LoopJobConflictError';
  }
}

interface ActiveJobRuntime {
  job: LoopJob;
  stopRequested: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  immediate: ReturnType<typeof setImmediate> | null;
}

interface UserLoopStore {
  activeRuntime: ActiveJobRuntime | null;
  latestJob: LoopJob | null;
  history: LoopJob[];
}

const userStores = new Map<string, UserLoopStore>();

function average(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function roundNum(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function getOrCreateStore(userId: string): UserLoopStore {
  let store = userStores.get(userId);
  if (!store) {
    store = { activeRuntime: null, latestJob: null, history: [] };
    userStores.set(userId, store);
  }
  return store;
}

function snapshotJob(job: LoopJob): LoopJob {
  return {
    ...job,
    iterations: job.iterations.map(item => ({
      ...item,
      params: { ...item.params },
      matrix: item.matrix.map(cell => ({ ...cell })),
    })),
    baselineIteration: job.baselineIteration
      ? {
        ...job.baselineIteration,
        params: { ...job.baselineIteration.params },
        matrix: job.baselineIteration.matrix.map(cell => ({ ...cell })),
      }
      : null,
    bestIteration: job.bestIteration
      ? {
        ...job.bestIteration,
        params: { ...job.bestIteration.params },
        matrix: job.bestIteration.matrix.map(cell => ({ ...cell })),
      }
      : null,
    bestMatrix: job.bestMatrix.map(cell => ({
      ...cell,
      roundDetails: [...cell.roundDetails],
    })),
    bestStrategyBySymbol: Object.fromEntries(
      Object.entries(job.bestStrategyBySymbol).map(([key, value]) => [key, { ...value }]),
    ),
    warnings: [...job.warnings],
  };
}

function yieldImmediate(runtime: ActiveJobRuntime): Promise<void> {
  return new Promise(resolve => {
    runtime.immediate = setImmediate(() => {
      runtime.immediate = null;
      resolve();
    });
  });
}

function markStopped(store: UserLoopStore, runtime: ActiveJobRuntime): void {
  if (runtime.timer) {
    clearTimeout(runtime.timer);
    runtime.timer = null;
  }
  if (runtime.immediate) {
    clearImmediate(runtime.immediate);
    runtime.immediate = null;
  }
  const now = new Date().toISOString();
  runtime.job.status = 'stopped';
  runtime.job.completedAt = now;
  runtime.job.nextRunAt = null;
  runtime.job.updatedAt = now;
  if (store.activeRuntime === runtime) {
    store.activeRuntime = null;
  }
}

async function runJobCycle(
  store: UserLoopStore,
  runtime: ActiveJobRuntime,
  request: z.infer<typeof loopJobStartSchema>,
  candidates: LoopCandidate[],
  fetchCandlesticks?: (symbol: string, market: ChartMarket) => Promise<Candlestick[]>,
): Promise<void> {
  const { job } = runtime;

  const barCache = new Map<string, Promise<Candlestick[]>>();
  const cachedFetcher = fetchCandlesticks
    ? (symbol: string, market: ChartMarket): Promise<Candlestick[]> => {
      const key = `${market}:${symbol}`;
      let pending = barCache.get(key);
      if (!pending) {
        pending = fetchCandlesticks(symbol, market);
        barCache.set(key, pending);
      }
      return pending;
    }
    : undefined;

  const warningsSet = new Set<string>();
  const iterationResults: LoopIterationResult[] = [];
  const detailedMatrices: DetailedMatrixCell[][] = [];

  try {
    for (let index = 0; index < candidates.length; index++) {
      if (runtime.stopRequested) {
        markStopped(store, runtime);
        return;
      }

      await yieldImmediate(runtime);

      if (runtime.stopRequested) {
        markStopped(store, runtime);
        return;
      }

      const candidate = candidates[index];
      const report = await runQuantAutoRegression({
        rounds: request.rounds,
        inSampleBars: request.inSampleBars,
        symbols: request.instruments,
        strategies: request.strategies,
        initialCapital: request.initialCapital,
        commissionBps: request.commissionBps,
        slippageBps: request.slippageBps,
        fetchMarketData: request.fetchMarketData,
        stopLossPct: candidate.stopLossPct,
        takeProfitPct: candidate.takeProfitPct,
        cooldownBars: candidate.cooldownBars,
        ...(cachedFetcher ? { fetchCandlesticks: cachedFetcher } : {}),
      });

      if (runtime.stopRequested) {
        markStopped(store, runtime);
        return;
      }

      for (const warning of report.warnings) warningsSet.add(warning);

      const { matrix, detailedMatrix } = aggregateSymbolStrategyMatrix(report.results);
      detailedMatrices.push(detailedMatrix);

      const avgReturnPct = roundNum(average(matrix.map(cell => cell.avgReturnPct)), 4);
      const avgAlphaPct = roundNum(average(matrix.map(cell => cell.avgAlphaPct)), 4);
      const avgSharpe = roundNum(average(matrix.map(cell => cell.avgSharpe)), 4);
      const avgWinRatePct = roundNum(average(matrix.map(cell => cell.avgWinRatePct)), 4);
      const worstMaxDrawdownPct = matrix.length
        ? roundNum(Math.max(...matrix.map(cell => cell.worstMaxDrawdownPct)), 4)
        : 0;
      const totalTrades = matrix.reduce((sum, cell) => sum + cell.totalTrades, 0);
      const compositeScore = computeCompositeScore({
        avgSharpe,
        avgReturnPct,
        avgWinRatePct,
        worstMaxDrawdownPct,
      });

      const baseline = iterationResults[0];
      const returnDeltaPct = baseline ? roundNum(avgReturnPct - baseline.avgReturnPct, 4) : 0;
      const sharpeDelta = baseline ? roundNum(avgSharpe - baseline.avgSharpe, 4) : 0;
      const winRateDeltaPct = baseline ? roundNum(avgWinRatePct - baseline.avgWinRatePct, 4) : 0;
      const drawdownDeltaPct = baseline ? roundNum(worstMaxDrawdownPct - baseline.worstMaxDrawdownPct, 4) : 0;

      iterationResults.push({
        iteration: index + 1,
        label: candidate.label,
        params: {
          stopLossPct: candidate.stopLossPct,
          takeProfitPct: candidate.takeProfitPct,
          cooldownBars: candidate.cooldownBars,
        },
        avgReturnPct,
        avgAlphaPct,
        avgSharpe,
        avgWinRatePct,
        worstMaxDrawdownPct,
        totalTrades,
        compositeScore,
        returnDeltaPct,
        sharpeDelta,
        winRateDeltaPct,
        drawdownDeltaPct,
        isBest: false,
        matrix,
      });

      let bestIndex = 0;
      for (let i = 1; i < iterationResults.length; i++) {
        if (iterationResults[i].compositeScore > iterationResults[bestIndex].compositeScore) {
          bestIndex = i;
        }
      }
      for (let i = 0; i < iterationResults.length; i++) {
        iterationResults[i].isBest = i === bestIndex;
      }

      job.currentIteration = index + 1;
      job.iterations = iterationResults;
      job.baselineIteration = iterationResults[0] ?? null;
      job.bestIteration = iterationResults[bestIndex] ?? null;
      job.bestMatrix = detailedMatrices[bestIndex] ?? [];
      job.bestStrategyBySymbol = selectBestStrategyBySymbol(job.bestMatrix);
      job.warnings = [...warningsSet];
      job.updatedAt = new Date().toISOString();
    }

    if (runtime.stopRequested) {
      markStopped(store, runtime);
      return;
    }

    if (job.continuous) {
      const nowMs = Date.now();
      job.status = 'scheduled';
      job.nextRunAt = new Date(nowMs + job.intervalSeconds * 1000).toISOString();
      job.updatedAt = new Date(nowMs).toISOString();

      runtime.timer = setTimeout(() => {
        runtime.timer = null;
        if (runtime.stopRequested || store.activeRuntime !== runtime) {
          return;
        }
        job.cycleCount += 1;
        job.status = 'running';
        job.nextRunAt = null;
        job.currentIteration = 0;
        job.updatedAt = new Date().toISOString();
        void runJobCycle(store, runtime, request, candidates, fetchCandlesticks);
      }, job.intervalSeconds * 1000);
      if (typeof runtime.timer.unref === 'function') {
        runtime.timer.unref();
      }
      return;
    }

    const completedAt = new Date().toISOString();
    job.status = 'completed';
    job.completedAt = completedAt;
    job.nextRunAt = null;
    job.updatedAt = completedAt;
    if (store.activeRuntime === runtime) {
      store.activeRuntime = null;
    }
  } catch (error) {
    if (runtime.stopRequested) {
      markStopped(store, runtime);
      return;
    }
    const failedAt = new Date().toISOString();
    job.status = 'failed';
    job.error = error instanceof Error ? error.message : String(error);
    job.completedAt = failedAt;
    job.nextRunAt = null;
    job.updatedAt = failedAt;
    if (store.activeRuntime === runtime) {
      store.activeRuntime = null;
    }
    logger.error(`Background quant loop job ${job.jobId} failed`, error);
  }
}

/**
 * Starts a server-side background paper-trading Loop optimization job for a user.
 * Returns immediately while iterations execute asynchronously. Never places real broker orders.
 */
export function startLoopJob(userId: string, input: LoopJobStartInput = {}): { job: LoopJob } {
  const { fetchCandlesticks, ...rawInput } = input;
  const request = loopJobStartSchema.parse(rawInput);
  const store = getOrCreateStore(userId);

  if (
    store.activeRuntime
    && (store.activeRuntime.job.status === 'running' || store.activeRuntime.job.status === 'scheduled')
  ) {
    throw new LoopJobConflictError();
  }

  const candidates = resolveLoopCandidates(request.iterations, request.candidates);
  const now = new Date().toISOString();
  const job: LoopJob = {
    jobId: randomUUID(),
    userId,
    status: 'running',
    startedAt: now,
    updatedAt: now,
    completedAt: null,
    nextRunAt: null,
    currentIteration: 0,
    totalIterations: candidates.length,
    cycleCount: 1,
    continuous: request.continuous,
    intervalSeconds: request.intervalSeconds,
    rounds: request.rounds,
    instrumentsCount: request.instruments.length,
    strategiesCount: request.strategies.length,
    iterations: [],
    baselineIteration: null,
    bestIteration: null,
    bestMatrix: [],
    bestStrategyBySymbol: {},
    warnings: [],
    error: null,
  };

  const runtime: ActiveJobRuntime = {
    job,
    stopRequested: false,
    timer: null,
    immediate: null,
  };

  store.activeRuntime = runtime;
  store.latestJob = job;
  store.history.unshift(job);
  if (store.history.length > MAX_HISTORY_PER_USER) {
    store.history.length = MAX_HISTORY_PER_USER;
  }

  runtime.immediate = setImmediate(() => {
    runtime.immediate = null;
    if (runtime.stopRequested) {
      markStopped(store, runtime);
      return;
    }
    void runJobCycle(store, runtime, request, candidates, fetchCandlesticks);
  });

  return { job: snapshotJob(job) };
}

export function getLoopJobStatus(userId: string): LoopJobStatusResponse {
  const store = userStores.get(userId);
  if (!store) {
    return { activeJob: null, latestJob: null, history: [] };
  }
  const activeJob = store.activeRuntime
    && (store.activeRuntime.job.status === 'running' || store.activeRuntime.job.status === 'scheduled')
    ? snapshotJob(store.activeRuntime.job)
    : null;
  const latestJob = store.latestJob ? snapshotJob(store.latestJob) : null;
  const history = store.history.map(snapshotJob);
  return { activeJob, latestJob, history };
}

export function stopLoopJob(userId: string): { stopped: boolean; job: LoopJob | null } {
  const store = userStores.get(userId);
  if (!store || !store.activeRuntime) {
    return {
      stopped: false,
      job: store?.latestJob ? snapshotJob(store.latestJob) : null,
    };
  }

  const runtime = store.activeRuntime;
  runtime.stopRequested = true;
  markStopped(store, runtime);
  return {
    stopped: true,
    job: snapshotJob(runtime.job),
  };
}

/**
 * Stops all active background loop jobs and clears all scheduled timers cleanly.
 * Used during graceful server shutdown and test teardown.
 */
export function drainLoopJobs(): void {
  for (const store of userStores.values()) {
    if (store.activeRuntime) {
      store.activeRuntime.stopRequested = true;
      markStopped(store, store.activeRuntime);
    }
  }
}
