import { randomUUID } from 'crypto';
import { z } from 'zod';
import { config } from '../../config';
import { CHART_MARKETS, ChartMarket } from '../../types/market';
import { logger } from '../../utils/logger';
import { normalizeSymbol } from '../market-data/symbol';
import type { Candlestick } from '../market-data/types';
import {
  DEFAULT_REGRESSION_SYMBOLS,
  RegressionOptions,
  RegressionReport,
  STRATEGY_PRESETS,
  StrategyPreset,
  runQuantAutoRegression,
} from './regression';

const MAX_IN_MEMORY_RUNS = 100;

export type FindingSeverity = 'info' | 'warning' | 'critical';

export interface TrainingFinding {
  id: string;
  code:
    | 'SYNTHETIC_DATA_FALLBACK'
    | 'ZERO_TRADE_STRATEGY'
    | 'NEGATIVE_ALPHA'
    | 'HIGH_DRAWDOWN'
    | 'PERFORMANCE_REGRESSION';
  severity: FindingSeverity;
  title: string;
  description: string;
  affectedSymbols?: string[];
  affectedStrategies?: StrategyPreset[];
  metrics?: Record<string, number>;
}

export interface TrainingComparison {
  previousRunId: string;
  avgReturnPctDelta: number;
  avgAlphaPctDelta: number;
  avgSharpeDelta: number;
  worstMaxDrawdownPctDelta: number;
  totalPaperTradesDelta: number;
}

export interface ContinuousTrainingRun {
  runId: string;
  startedAt: string;
  finishedAt: string;
  rounds: number;
  summary: RegressionReport['summary'];
  bestStrategyByMarket: RegressionReport['summary']['bestStrategyByMarket'];
  findings: TrainingFinding[];
  comparison?: TrainingComparison;
}

export interface TrainingStatus {
  running: boolean;
  lastRunAt: string | null;
  latestRun: ContinuousTrainingRun | null;
  findingsCount: number;
  cron: string;
  enabled: boolean;
}

const extraSymbolSchema = z.object({
  symbol: z.string().trim().min(1).max(32),
  market: z.enum(CHART_MARKETS),
}).strict();

export const continuousTrainingRequestSchema = z.object({
  rounds: z.number().int().min(1).max(50).optional(),
  inSampleBars: z.number().int().min(120).max(2000).optional(),
  fetchMarketData: z.boolean().optional(),
  extraSymbols: z.array(extraSymbolSchema).max(15).optional(),
  strategies: z.array(z.enum(STRATEGY_PRESETS)).min(1).max(6).optional(),
}).strict();

export type ContinuousTrainingOptions = z.input<typeof continuousTrainingRequestSchema> & {
  extraSymbols?: Array<{
    symbol: string;
    market: ChartMarket;
    candlesticks?: Candlestick[];
  }>;
  fetchCandlesticks?: RegressionOptions['fetchCandlesticks'];
};

interface DbTrainingRunRow {
  run_id: string;
  started_at: Date | string;
  finished_at: Date | string;
  rounds: number;
  summary: RegressionReport['summary'];
  best_strategy_by_market: RegressionReport['summary']['bestStrategyByMarket'];
  findings: TrainingFinding[];
}

const inMemoryRuns: ContinuousTrainingRun[] = [];
let activeTrainingCount = 0;

function roundMetric(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function recordInMemory(run: ContinuousTrainingRun): void {
  inMemoryRuns.unshift(run);
  if (inMemoryRuns.length > MAX_IN_MEMORY_RUNS) {
    inMemoryRuns.length = MAX_IN_MEMORY_RUNS;
  }
}

function buildComparison(current: RegressionReport['summary'], previous: ContinuousTrainingRun): TrainingComparison | undefined {
  // Pre-migration summaries may include synthetic bars. Never compare them.
  if (!current.hasSamples || !previous.summary.hasSamples) return undefined;
  return {
    previousRunId: previous.runId,
    avgReturnPctDelta: roundMetric(current.avgReturnPct - previous.summary.avgReturnPct),
    avgAlphaPctDelta: roundMetric(current.avgAlphaPct - previous.summary.avgAlphaPct),
    avgSharpeDelta: roundMetric(current.avgSharpe - previous.summary.avgSharpe),
    worstMaxDrawdownPctDelta: roundMetric(current.worstMaxDrawdownPct - previous.summary.worstMaxDrawdownPct),
    totalPaperTradesDelta: current.totalPaperTrades - previous.summary.totalPaperTrades,
  };
}

export function detectTrainingFindings(
  report: RegressionReport,
  previousRun?: ContinuousTrainingRun | null,
): TrainingFinding[] {
  const findings: TrainingFinding[] = [];

  const syntheticSymbols = [
    ...new Set(
      report.results
        .filter(row => row.dataSource === 'synthetic')
        .map(row => `${row.market}:${row.symbol}`),
    ),
  ];
  if (syntheticSymbols.length > 0) {
    findings.push({
      id: 'synthetic-data-fallback',
      code: 'SYNTHETIC_DATA_FALLBACK',
      severity: 'warning',
      title: `Synthetic market data fallback used for ${syntheticSymbols.length} instrument(s)`,
      description: `Continuous quant training fell back to synthetic bars for: ${syntheticSymbols.join(', ')}. Live/historical quote feeds should be verified.`,
      affectedSymbols: syntheticSymbols,
      metrics: { syntheticInstruments: syntheticSymbols.length },
    });
  }

  if (!report.summary.hasSamples) return findings;
  const eligible = report.results.filter(row => row.dataSource !== 'synthetic');
  const strategiesInReport = [...new Set(eligible.map(row => row.strategy))];
  for (const strategy of strategiesInReport) {
    const strategyRounds = eligible.filter(row => row.strategy === strategy);
    const totalTrades = strategyRounds.reduce((sum, row) => sum + row.metrics.paperTrades, 0);
    if (totalTrades === 0) {
      findings.push({
        id: `zero-trade-${strategy}`,
        code: 'ZERO_TRADE_STRATEGY',
        severity: 'warning',
        title: `Strategy ${strategy} executed 0 trades across ${report.rounds} rounds`,
        description: `Strategy preset "${strategy}" generated zero paper trades across ${strategyRounds.length} evaluation slices (${report.rounds} rounds). Entry conditions may be overly restrictive.`,
        affectedStrategies: [strategy],
        metrics: { totalTrades: 0, rounds: report.rounds },
      });
    }
  }

  if (report.summary.avgAlphaPct <= -3) {
    findings.push({
      id: 'negative-avg-alpha',
      code: 'NEGATIVE_ALPHA',
      severity: 'warning',
      title: `Average out-of-sample alpha (${report.summary.avgAlphaPct.toFixed(2)}%) is <= -3%`,
      description: `Mean alpha across all markets and strategies dropped to ${report.summary.avgAlphaPct.toFixed(2)}%, underperforming buy-and-hold benchmarks by more than 3%.`,
      metrics: { avgAlphaPct: roundMetric(report.summary.avgAlphaPct) },
    });
  }

  if (report.summary.worstMaxDrawdownPct >= 15) {
    findings.push({
      id: 'high-max-drawdown',
      code: 'HIGH_DRAWDOWN',
      severity: 'critical',
      title: `Worst max drawdown (${report.summary.worstMaxDrawdownPct.toFixed(2)}%) >= 15%`,
      description: `At least one strategy/instrument slice experienced a maximum drawdown of ${report.summary.worstMaxDrawdownPct.toFixed(2)}%, exceeding the 15% risk threshold.`,
      metrics: { worstMaxDrawdownPct: roundMetric(report.summary.worstMaxDrawdownPct) },
    });
  }

  if (previousRun?.summary.hasSamples) {
    const alphaDelta = report.summary.avgAlphaPct - previousRun.summary.avgAlphaPct;
    const drawdownDelta = report.summary.worstMaxDrawdownPct - previousRun.summary.worstMaxDrawdownPct;
    if (alphaDelta <= -2 || drawdownDelta >= 5) {
      findings.push({
        id: 'performance-regression',
        code: 'PERFORMANCE_REGRESSION',
        severity: 'warning',
        title: 'Quant performance regressed compared to previous training run',
        description: `Compared to run ${previousRun.runId}, avgAlphaPct changed by ${alphaDelta.toFixed(2)}% and worstMaxDrawdownPct changed by ${drawdownDelta.toFixed(2)}%.`,
        metrics: {
          avgAlphaPctDelta: roundMetric(alphaDelta),
          worstMaxDrawdownPctDelta: roundMetric(drawdownDelta),
        },
      });
    }
  }

  return findings;
}

async function persistRunToDb(run: ContinuousTrainingRun): Promise<void> {
  try {
    const { getPool } = await import('../../db/postgres');
    const pool = getPool();
    await pool.query(
      `INSERT INTO quant_training_runs (
        run_id, started_at, finished_at, rounds, summary, best_strategy_by_market, findings
      ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb)`,
      [
        run.runId,
        run.startedAt,
        run.finishedAt,
        run.rounds,
        JSON.stringify(run.summary),
        JSON.stringify(run.bestStrategyByMarket),
        JSON.stringify(run.findings),
      ],
    );
  } catch (error) {
    logger.warn('Quant training DB persistence unavailable, using in-memory store', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function mapDbRow(row: DbTrainingRunRow): ContinuousTrainingRun {
  return {
    runId: row.run_id,
    startedAt: row.started_at instanceof Date ? row.started_at.toISOString() : String(row.started_at),
    finishedAt: row.finished_at instanceof Date ? row.finished_at.toISOString() : String(row.finished_at),
    rounds: Number(row.rounds),
    summary: row.summary,
    bestStrategyByMarket: row.best_strategy_by_market,
    findings: Array.isArray(row.findings) ? row.findings : [],
  };
}

export async function getTrainingHistory(limit = 20): Promise<ContinuousTrainingRun[]> {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  try {
    const { getPool } = await import('../../db/postgres');
    const pool = getPool();
    const result = await pool.query<DbTrainingRunRow>(
      `SELECT run_id, started_at, finished_at, rounds, summary, best_strategy_by_market, findings
       FROM quant_training_runs
       ORDER BY finished_at DESC
       LIMIT $1`,
      [safeLimit],
    );
    if (result.rows.length > 0) {
      return result.rows.map(mapDbRow);
    }
  } catch {
    // Graceful in-memory fallback when PostgreSQL is unavailable.
  }
  return inMemoryRuns.slice(0, safeLimit);
}

export async function getLatestTrainingRun(): Promise<ContinuousTrainingRun | null> {
  const history = await getTrainingHistory(1);
  return history[0] ?? null;
}

export async function getTrainingStatus(): Promise<TrainingStatus> {
  const latestRun = await getLatestTrainingRun();
  const cronExpr = config.QUANT_TRAIN_CRON ?? process.env.QUANT_TRAIN_CRON ?? '0 * * * *';
  const disabled = (config.DISABLE_QUANT_TRAINER ?? process.env.DISABLE_QUANT_TRAINER === 'true') || config.COLD_START_MODE;
  return {
    running: activeTrainingCount > 0,
    lastRunAt: latestRun?.finishedAt ?? null,
    latestRun,
    findingsCount: latestRun?.findings.length ?? 0,
    cron: cronExpr,
    enabled: !disabled,
  };
}

export async function runContinuousQuantTraining(
  options: ContinuousTrainingOptions = {},
): Promise<ContinuousTrainingRun> {
  activeTrainingCount += 1;
  const startedAt = new Date().toISOString();
  try {
    const previousRun = await getLatestTrainingRun();

    const symbolMap = new Map<string, { symbol: string; market: ChartMarket; candlesticks?: Candlestick[] }>();
    for (const item of DEFAULT_REGRESSION_SYMBOLS) {
      const key = `${item.market}:${normalizeSymbol(item.symbol, item.market)}`;
      symbolMap.set(key, { ...item });
    }
    for (const extra of options.extraSymbols ?? []) {
      const key = `${extra.market}:${normalizeSymbol(extra.symbol, extra.market)}`;
      symbolMap.set(key, { ...extra });
    }

    const rounds = options.rounds ?? 10;
    const report = await runQuantAutoRegression({
      rounds,
      symbols: [...symbolMap.values()],
      fetchMarketData: options.fetchMarketData ?? (process.env.NODE_ENV !== 'test'),
      ...(options.inSampleBars !== undefined ? { inSampleBars: options.inSampleBars } : {}),
      ...(options.strategies !== undefined ? { strategies: options.strategies } : {}),
      ...(options.fetchCandlesticks !== undefined ? { fetchCandlesticks: options.fetchCandlesticks } : {}),
    });

    const finishedAt = new Date().toISOString();
    const findings = detectTrainingFindings(report, previousRun);
    const run: ContinuousTrainingRun = {
      runId: `quant-${randomUUID()}`,
      startedAt,
      finishedAt,
      rounds: report.rounds,
      summary: report.summary,
      bestStrategyByMarket: report.summary.bestStrategyByMarket,
      findings,
      ...(previousRun ? { comparison: buildComparison(report.summary, previousRun) } : {}),
    };

    recordInMemory(run);
    await persistRunToDb(run);

    logger.info('Continuous quant training run completed', {
      runId: run.runId,
      rounds: run.rounds,
      findingsCount: run.findings.length,
      avgAlphaPct: run.summary.avgAlphaPct,
      worstMaxDrawdownPct: run.summary.worstMaxDrawdownPct,
    });

    return run;
  } finally {
    activeTrainingCount = Math.max(0, activeTrainingCount - 1);
  }
}

export function resetInMemoryTrainingStoreForTest(): void {
  inMemoryRuns.length = 0;
  activeTrainingCount = 0;
}
