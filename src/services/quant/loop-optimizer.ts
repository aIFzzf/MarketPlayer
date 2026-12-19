import { randomUUID } from 'crypto';
import { z } from 'zod';
import { CHART_MARKETS, ChartMarket } from '../../types/market';
import type { Candlestick } from '../market-data/types';
import { normalizeSymbol } from '../market-data/symbol';
import { paperResetSchema } from './paper-trader';
import {
  fetchPublicHistory,
  RegressionRound,
  runQuantAutoRegression,
  STRATEGY_PRESETS,
  StrategyPreset,
  weightedWinRatePct,
} from './regression';

const candleSchema = z.object({
  timestamp: z.number().finite().nonnegative(),
  open: z.number().finite().positive(),
  high: z.number().finite().positive(),
  low: z.number().finite().positive(),
  close: z.number().finite().positive(),
  volume: z.number().finite().nonnegative(),
}).strict();

export const DEFAULT_LOOP_INSTRUMENTS: ReadonlyArray<{ symbol: string; market: ChartMarket }> = [
  { symbol: 'AAPL.US', market: 'us' },
  { symbol: 'SPY.US', market: 'us' },
  { symbol: '700.HK', market: 'hk' },
  { symbol: '3033.HK', market: 'hk' },
  { symbol: 'GC=F', market: 'commodity' },
];

export interface LoopCandidate {
  label: string;
  stopLossPct: number;
  takeProfitPct: number;
  cooldownBars: number;
}

export const DEFAULT_LOOP_CANDIDATES: readonly LoopCandidate[] = [
  { label: 'Baseline', stopLossPct: 5, takeProfitPct: 12, cooldownBars: 5 },
  { label: 'Tight', stopLossPct: 4, takeProfitPct: 10, cooldownBars: 6 },
  { label: 'Trend', stopLossPct: 6, takeProfitPct: 16, cooldownBars: 4 },
  { label: 'Balanced', stopLossPct: 4.5, takeProfitPct: 14, cooldownBars: 5 },
  { label: 'Conservative', stopLossPct: 3.5, takeProfitPct: 9, cooldownBars: 7 },
  { label: 'Wide', stopLossPct: 7, takeProfitPct: 20, cooldownBars: 3 },
];

const loopInstrumentSchema = z.object({
  symbol: z.string().trim().min(1).max(32),
  market: z.enum(CHART_MARKETS),
  candlesticks: z.array(candleSchema).min(1).max(5000).optional(),
}).strict();

const loopCandidateSchema = z.object({
  label: z.string().trim().min(1).max(64).optional(),
  stopLossPct: z.number().finite().positive().lt(100),
  takeProfitPct: z.number().finite().positive().max(10000),
  cooldownBars: z.number().int().min(0).max(50),
}).strict();

export const loopRequestBaseSchema = paperResetSchema.extend({
  rounds: z.number().int().min(2).max(10).default(10),
  iterations: z.number().int().min(1).max(6).default(4),
  inSampleBars: z.number().int().min(120).max(2000).default(120),
  instruments: z.array(loopInstrumentSchema).min(1).max(20)
    .default(() => DEFAULT_LOOP_INSTRUMENTS.map(item => ({ ...item }))),
  strategies: z.array(z.enum(STRATEGY_PRESETS)).min(1).max(6)
    .default(() => [...STRATEGY_PRESETS]),
  fetchMarketData: z.boolean().default(false),
  candidates: z.array(loopCandidateSchema).min(1).max(6).optional(),
}).strict();

export function refineLoopRequest(
  input: {
    instruments: Array<{ symbol: string; market: ChartMarket }>;
    strategies: StrategyPreset[];
  },
  context: z.RefinementCtx,
): void {
  const keys = new Set<string>();
  input.instruments.forEach((item, index) => {
    try {
      const key = `${item.market}:${normalizeSymbol(item.symbol, item.market)}`;
      if (keys.has(key)) {
        context.addIssue({ code: 'custom', path: ['instruments', index], message: 'Duplicate instrument' });
      }
      keys.add(key);
    } catch {
      context.addIssue({ code: 'custom', path: ['instruments', index], message: 'Invalid symbol for market' });
    }
  });
  if (new Set(input.strategies).size !== input.strategies.length) {
    context.addIssue({ code: 'custom', path: ['strategies'], message: 'Duplicate strategy' });
  }
}

export const loopRequestSchema = loopRequestBaseSchema.superRefine(refineLoopRequest);

export type LoopRequestInput = z.input<typeof loopRequestSchema> & {
  fetchCandlesticks?: (symbol: string, market: ChartMarket) => Promise<Candlestick[]>;
};

export interface MatrixCell {
  symbol: string;
  market: ChartMarket;
  strategy: StrategyPreset;
  rounds: number;
  avgReturnPct: number;
  avgAlphaPct: number;
  avgSharpe: number;
  avgWinRatePct: number;
  worstMaxDrawdownPct: number;
  totalTrades: number;
  dataSource: RegressionRound['dataSource'];
  compositeScore: number;
}

export interface DetailedMatrixCell extends MatrixCell {
  roundDetails: RegressionRound[];
}

export interface LoopIterationResult {
  iteration: number;
  label: string;
  params: {
    stopLossPct: number;
    takeProfitPct: number;
    cooldownBars: number;
  };
  avgReturnPct: number;
  avgAlphaPct: number;
  avgSharpe: number;
  avgWinRatePct: number;
  worstMaxDrawdownPct: number;
  totalTrades: number;
  compositeScore: number;
  returnDeltaPct: number;
  sharpeDelta: number;
  winRateDeltaPct: number;
  drawdownDeltaPct: number;
  isBest: boolean;
  matrix: MatrixCell[];
}

export interface BestSymbolStrategy {
  symbol: string;
  market: ChartMarket;
  strategy: StrategyPreset;
  avgReturnPct: number;
  avgAlphaPct: number;
  avgSharpe: number;
  avgWinRatePct: number;
  worstMaxDrawdownPct: number;
  totalTrades: number;
  compositeScore: number;
  dataSource: RegressionRound['dataSource'];
}

export interface QuantBacktestLoopReport {
  loopId: string;
  completedAt: string;
  rounds: number;
  iterations: LoopIterationResult[];
  bestIteration: LoopIterationResult;
  baselineIteration: LoopIterationResult;
  bestMatrix: DetailedMatrixCell[];
  bestStrategyBySymbol: Record<string, BestSymbolStrategy>;
  warnings: string[];
}

function average(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function roundNum(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function computeCompositeScore(metrics: {
  avgSharpe: number;
  avgReturnPct: number;
  avgWinRatePct: number;
  worstMaxDrawdownPct: number;
}): number {
  return roundNum(
    metrics.avgSharpe * 0.4
    + metrics.avgReturnPct * 0.3
    + (metrics.avgWinRatePct / 20) * 0.2
    - metrics.worstMaxDrawdownPct * 0.1,
    4,
  );
}

export function aggregateSymbolStrategyMatrix(results: RegressionRound[]): {
  matrix: MatrixCell[];
  detailedMatrix: DetailedMatrixCell[];
} {
  const grouped = new Map<string, RegressionRound[]>();
  for (const row of results) {
    const key = `${row.market}:${row.symbol}::${row.strategy}`;
    const list = grouped.get(key);
    if (list) list.push(row);
    else grouped.set(key, [row]);
  }

  const detailedMatrix: DetailedMatrixCell[] = [];
  for (const rows of grouped.values()) {
    const first = rows[0];
    const avgReturnPct = roundNum(average(rows.map(r => r.metrics.returnPct)), 4);
    const avgAlphaPct = roundNum(average(rows.map(r => r.metrics.alphaPct)), 4);
    const avgSharpe = roundNum(average(rows.map(r => r.metrics.sharpe)), 4);
    const avgWinRatePct = roundNum(weightedWinRatePct(rows), 4);
    const worstMaxDrawdownPct = roundNum(Math.max(...rows.map(r => r.metrics.maxDrawdownPct)), 4);
    const totalTrades = rows.reduce((sum, r) => sum + r.metrics.paperTrades, 0);
    const compositeScore = computeCompositeScore({
      avgSharpe,
      avgReturnPct,
      avgWinRatePct,
      worstMaxDrawdownPct,
    });
    detailedMatrix.push({
      symbol: first.symbol,
      market: first.market,
      strategy: first.strategy,
      rounds: rows.length,
      avgReturnPct,
      avgAlphaPct,
      avgSharpe,
      avgWinRatePct,
      worstMaxDrawdownPct,
      totalTrades,
      dataSource: first.dataSource,
      compositeScore,
      roundDetails: rows,
    });
  }

  const matrix: MatrixCell[] = detailedMatrix.map(({ roundDetails: _ignored, ...cell }) => cell);
  return { matrix, detailedMatrix };
}

export function resolveLoopCandidates(
  iterations: number,
  customCandidates?: Array<{ label?: string; stopLossPct: number; takeProfitPct: number; cooldownBars: number }>,
): LoopCandidate[] {
  if (customCandidates && customCandidates.length > 0) {
    return customCandidates.map((candidate, index) => ({
      label: candidate.label || `Iter #${index + 1}`,
      stopLossPct: candidate.stopLossPct,
      takeProfitPct: candidate.takeProfitPct,
      cooldownBars: candidate.cooldownBars,
    }));
  }
  return DEFAULT_LOOP_CANDIDATES.slice(0, iterations);
}

export function selectBestStrategyBySymbol(
  bestMatrix: DetailedMatrixCell[],
): Record<string, BestSymbolStrategy> {
  const bestStrategyBySymbol: Record<string, BestSymbolStrategy> = {};
  for (const cell of bestMatrix) {
    const current = bestStrategyBySymbol[cell.symbol];
    if (!current || cell.compositeScore > current.compositeScore) {
      bestStrategyBySymbol[cell.symbol] = {
        symbol: cell.symbol,
        market: cell.market,
        strategy: cell.strategy,
        avgReturnPct: cell.avgReturnPct,
        avgAlphaPct: cell.avgAlphaPct,
        avgSharpe: cell.avgSharpe,
        avgWinRatePct: cell.avgWinRatePct,
        worstMaxDrawdownPct: cell.worstMaxDrawdownPct,
        totalTrades: cell.totalTrades,
        compositeScore: cell.compositeScore,
        dataSource: cell.dataSource,
      };
    }
  }
  return bestStrategyBySymbol;
}

/**
 * Isolated paper-trading walk-forward loop optimizer.
 * Evaluates multiple risk-parameter candidates across all requested instruments and strategies.
 * Never places real broker orders.
 */
export async function runQuantBacktestLoop(input: LoopRequestInput = {}): Promise<QuantBacktestLoopReport> {
  const { fetchCandlesticks, ...rawInput } = input;
  const request = loopRequestSchema.parse(rawInput);
  const candidates = resolveLoopCandidates(request.iterations, request.candidates);

  // Memoize historical bar fetches per instrument (custom or public Yahoo) so all iterations compare on identical bars.
  const barCache = new Map<string, Promise<Candlestick[]>>();
  const baseFetcher = fetchCandlesticks ?? (request.fetchMarketData ? fetchPublicHistory : undefined);
  const cachedFetcher = baseFetcher
    ? (symbol: string, market: ChartMarket): Promise<Candlestick[]> => {
      const key = `${market}:${symbol}`;
      let pending = barCache.get(key);
      if (!pending) {
        pending = baseFetcher(symbol, market);
        barCache.set(key, pending);
      }
      return pending;
    }
    : undefined;

  const warningsSet = new Set<string>();
  const iterationResults: LoopIterationResult[] = [];
  const detailedMatrices: DetailedMatrixCell[][] = [];

  for (let index = 0; index < candidates.length; index++) {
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

    for (const warning of report.warnings) warningsSet.add(warning);

    const { matrix, detailedMatrix } = aggregateSymbolStrategyMatrix(report.results);
    detailedMatrices.push(detailedMatrix);

    const avgReturnPct = roundNum(average(matrix.map(cell => cell.avgReturnPct)), 4);
    const avgAlphaPct = roundNum(average(matrix.map(cell => cell.avgAlphaPct)), 4);
    const avgSharpe = roundNum(average(matrix.map(cell => cell.avgSharpe)), 4);
    const avgWinRatePct = roundNum(weightedWinRatePct(report.results), 4);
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
  }

  let bestIndex = 0;
  for (let i = 1; i < iterationResults.length; i++) {
    if (iterationResults[i].compositeScore > iterationResults[bestIndex].compositeScore) {
      bestIndex = i;
    }
  }
  iterationResults[bestIndex].isBest = true;

  const bestIteration = iterationResults[bestIndex];
  const baselineIteration = iterationResults[0];
  const bestMatrix = detailedMatrices[bestIndex];

  const bestStrategyBySymbol = selectBestStrategyBySymbol(bestMatrix);

  return {
    loopId: randomUUID(),
    completedAt: new Date().toISOString(),
    rounds: request.rounds,
    iterations: iterationResults,
    bestIteration,
    baselineIteration,
    bestMatrix,
    bestStrategyBySymbol,
    warnings: [...warningsSet],
  };
}
