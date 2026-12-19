import { z } from 'zod';
import { CHART_MARKETS, ChartMarket } from '../../types/market';
import { logger } from '../../utils/logger';
import type { Candlestick } from '../market-data/types';
import { normalizeSymbol } from '../market-data/symbol';
import { candlesticks as fetchYahooCandlesticks } from '../market-data/public-fallback';
import {
  calculateBacktestIndicators,
  evaluateCondition,
  evaluateStrategy,
  isRsiTurningUpFromOversold,
  isUptrendRegime,
  quantStrategySchema,
  validateBars,
} from './backtest';
import { fetchHistoricalBarsWithFallback } from './history-provider';
import { PaperTrader, PaperTrade, paperResetSchema } from './paper-trader';

export const STRATEGY_PRESETS = ['ema_cross', 'kdj_cross', 'macd_cross', 'rsi_range', 'ema_kdj_and', 'macd_rsi_or'] as const;
export type StrategyPreset = typeof STRATEGY_PRESETS[number];
export const DEFAULT_REGRESSION_SYMBOLS = [
  { symbol: 'AAPL', market: 'us' }, { symbol: 'SPY', market: 'us' },
  { symbol: '700.HK', market: 'hk' }, { symbol: '3033.HK', market: 'hk' },
  { symbol: 'GC=F', market: 'commodity' },
] as const;
const candleSchema = z.object({ timestamp: z.number().finite().nonnegative(), open: z.number().finite().positive(),
  high: z.number().finite().positive(), low: z.number().finite().positive(), close: z.number().finite().positive(),
  volume: z.number().finite().nonnegative() }).strict();
const STOP_LOSS_COOLDOWN_BARS = 5;
export const regressionRequestSchema = paperResetSchema.extend({
  rounds: z.number().int().min(1).max(50).default(10),
  inSampleBars: z.number().int().min(120).max(2000).default(120),
  symbols: z.array(z.object({ symbol: z.string().trim().min(1).max(32), market: z.enum(CHART_MARKETS),
    candlesticks: z.array(candleSchema).min(1).max(5000).optional() }).strict()).min(1).max(20)
    .default(() => DEFAULT_REGRESSION_SYMBOLS.map(item => ({ ...item }))),
  strategies: z.array(z.enum(STRATEGY_PRESETS)).min(1).max(6).default(() => [...STRATEGY_PRESETS]),
  fetchMarketData: z.boolean().default(false),
  stopLossPct: z.number().finite().positive().lt(100).default(5),
  takeProfitPct: z.number().finite().positive().max(10000).default(10),
  cooldownBars: z.number().int().min(0).max(50).default(STOP_LOSS_COOLDOWN_BARS),
  positionScale: z.number().finite().positive().max(1).default(1),
}).strict().superRefine((input, context) => {
  const keys = new Set<string>();
  input.symbols.forEach((item, index) => {
    try {
      const key = `${item.market}:${normalizeSymbol(item.symbol, item.market)}`;
      if (keys.has(key)) context.addIssue({ code: 'custom', path: ['symbols', index], message: 'Duplicate instrument' });
      keys.add(key);
    } catch { context.addIssue({ code: 'custom', path: ['symbols', index], message: 'Invalid symbol for market' }); }
  });
  if (new Set(input.strategies).size !== input.strategies.length) context.addIssue({ code: 'custom', path: ['strategies'], message: 'Duplicate strategy' });
});
export type RegressionOptions = z.input<typeof regressionRequestSchema> & {
  fetchCandlesticks?: (symbol: string, market: ChartMarket) => Promise<Candlestick[]>;
};
export interface RegressionMetrics {
  returnPct: number; benchmarkReturnPct: number; alphaPct: number; sharpe: number;
  winRatePct: number; maxDrawdownPct: number; paperTrades: number; closedTrades: number; finalEquity: number;
}
export interface RegressionRound {
  round: number; symbol: string; market: ChartMarket; strategy: StrategyPreset;
  dataSource: 'provided' | 'fetched' | 'synthetic';
  // Indices refer to the original history; end indices are exclusive.
  inSample: { start: number; end: number }; outOfSample: { start: number; end: number };
  testStartTime: number; testEndTime: number; metrics: RegressionMetrics; ledger: PaperTrade[];
}
export interface RegressionReport {
  rounds: number; results: RegressionRound[]; warnings: string[];
  summary: { sampleCount: number; excludedSynthetic: number; totalPaperTrades: number;
    bestStrategyByMarket: Partial<Record<ChartMarket, StrategyPreset>> } & (
    | { hasSamples: true; avgReturnPct: number; avgAlphaPct: number; avgSharpe: number;
        avgWinRatePct: number; worstMaxDrawdownPct: number }
    | { hasSamples: false; avgReturnPct: null; avgAlphaPct: null; avgSharpe: null;
        avgWinRatePct: null; worstMaxDrawdownPct: null }
  );
}
export function strategyPreset(name: StrategyPreset) {
  const cross = (type: 'ema_cross' | 'kdj_cross' | 'macd_cross', direction: 'golden' | 'death') => ({ type, direction });
  const rsi = (mode: 'oversold' | 'overbought') => ({ type: 'rsi_range' as const, mode, threshold: mode === 'oversold' ? 35 : 65 });
  const conditions = (exit: boolean) => {
    const direction = exit ? 'death' : 'golden';
    if (name === 'rsi_range') return [rsi(exit ? 'overbought' : 'oversold')];
    if (name === 'ema_kdj_and') return [cross('ema_cross', direction), cross('kdj_cross', direction)];
    if (name === 'macd_rsi_or') return [cross('macd_cross', direction), rsi(exit ? 'overbought' : 'oversold')];
    return [cross(name, direction)];
  };
  return quantStrategySchema.parse({ operator: name === 'macd_rsi_or' ? 'OR' : 'AND', conditions: conditions(false),
    exit: { operator: name === 'ema_kdj_and' || name === 'macd_rsi_or' ? 'OR' : 'AND', conditions: conditions(true) } });
}

/** Deterministic oscillating/trending fixture, explicitly labeled in every result. */
export function syntheticCandlesticks(symbol: string, count = 520): Candlestick[] {
  const seed = [...symbol].reduce((sum, character) => sum + character.charCodeAt(0), 0);
  const base = symbol === 'GC=F' ? 2000 : symbol.endsWith('.HK') ? 80 : 150;
  let previous = base;
  return Array.from({ length: count }, (_, index) => {
    const close = base * (1 + index * 0.0002 + 0.14 * Math.sin(index / 13 + seed) + 0.025 * Math.sin(index / 3));
    const open = previous * (1 + Math.sin(index + seed) * 0.003);
    previous = close;
    return { timestamp: 1609459200 + index * 86400, open, high: Math.max(open, close) * 1.012,
      low: Math.min(open, close) * 0.988, close, volume: 100000 + index * 17 };
  });
}
/** Public history only, independent of app configuration, Redis and broker SDKs. */
export async function fetchPublicHistory(symbol: string, market: ChartMarket): Promise<Candlestick[]> {
  if (process.env.NODE_ENV !== 'test') {
    try {
      const viaAxios = await fetchYahooCandlesticks(symbol, market, '1d');
      if (viaAxios.length >= 2) return viaAxios;
    } catch {
      // Fall through to native fetch fallback below.
    }
  }
  const yahooSymbol = market === 'us' ? symbol.replace(/\.US$/, '').replace(/\./g, '-')
    : market === 'hk' ? `${symbol.slice(0, -3).padStart(4, '0')}.HK`
    : market === 'a' ? symbol.replace(/\.SH$/, '.SS') : symbol;
  const response = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=1d&range=2y`, {
    signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; MarketPlayer/1.0)' },
  });
  if (!response.ok) throw new Error('Historical quotes unavailable');
  const payload = await response.json() as { chart?: { error?: unknown; result?: Array<{
    timestamp?: number[]; indicators?: { quote?: Array<Record<string, Array<number | null>>> } } > } };
  if (payload.chart?.error) throw new Error('Historical quotes unavailable');
  const chart = payload.chart?.result?.[0], values = chart?.indicators?.quote?.[0];
  if (!Array.isArray(chart?.timestamp) || !values) throw new Error('Malformed historical quotes');
  const bars = new Map<number, Candlestick>();
  chart.timestamp.forEach((timestamp, index) => {
    const parsed = candleSchema.safeParse({ timestamp, open: values.open?.[index], high: values.high?.[index],
      low: values.low?.[index], close: values.close?.[index], volume: values.volume?.[index] ?? 0 });
    // Missing/suspended sessions are not prices; duplicate sessions keep the latest revision.
    if (parsed.success) bars.set(timestamp, parsed.data);
  });
  return [...bars.values()].sort((a, b) => a.timestamp - b.timestamp);
}

function average(values: number[]): number { return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0; }

/** Trade-weighted win rate across slices with closed trades, avoiding zero-trade dilution. */
export function weightedWinRatePct(rows: readonly RegressionRound[]): number {
  let totalClosed = 0;
  let totalWins = 0;
  for (const row of rows) {
    const closed = row.metrics.closedTrades;
    if (closed <= 0) continue;
    totalClosed += closed;
    const wins = row.ledger.length
      ? row.ledger.filter(trade => trade.side === 'sell' && trade.realizedPnl > 0).length
      : (row.metrics.winRatePct / 100) * closed;
    totalWins += wins;
  }
  return totalClosed > 0 ? (totalWins / totalClosed) * 100 : 0;
}

/**
 * Rank best strategy per market by mean out-of-sample alpha, excluding zero-trade
 * strategies whenever at least one strategy actually traded in that market so an
 * idle preset cannot win solely because the benchmark declined.
 */
export function selectBestStrategyByMarket(
  eligible: readonly RegressionRound[],
  strategies: readonly StrategyPreset[],
): Partial<Record<ChartMarket, StrategyPreset>> {
  const bestStrategyByMarket: Partial<Record<ChartMarket, StrategyPreset>> = {};
  for (const market of new Set(eligible.map(result => result.market))) {
    const ranked = strategies
      .map(strategy => {
        const slices = eligible.filter(result => result.market === market && result.strategy === strategy);
        if (!slices.length) return null;
        return {
          strategy,
          alpha: average(slices.map(result => result.metrics.alphaPct)),
          totalTrades: slices.reduce((sum, result) => sum + result.metrics.paperTrades, 0),
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    if (!ranked.length) continue;
    const active = ranked.filter(entry => entry.totalTrades > 0);
    const candidates = active.length > 0 ? active : ranked;
    candidates.sort((a, b) => (b.alpha - a.alpha) || (b.totalTrades - a.totalTrades));
    bestStrategyByMarket[market] = candidates[0].strategy;
  }
  return bestStrategyByMarket;
}

const MAX_SLICE_DRAWDOWN_PCT = 10;
const EMA_KDJ_CONFIRMATION_BARS = 5;
const MEAN_REVERSION_PRESETS = new Set<StrategyPreset>(['rsi_range', 'macd_rsi_or']);

function hasUptrendSlope(
  index: number,
  indicators: ReturnType<typeof calculateBacktestIndicators>,
): boolean {
  if (index < 119) return false;
  const ema20 = indicators.ema[20].series[index].value;
  const prevEma20 = indicators.ema[20].series[index - 1].value;
  const ema120 = indicators.ema[120].series[index].value;
  return ema20 > ema120 && ema20 > prevEma20;
}

function isMacdMomentumEntry(
  index: number,
  window: readonly Candlestick[],
  indicators: ReturnType<typeof calculateBacktestIndicators>,
): boolean {
  const rsi = indicators.rsi.get(window[index].timestamp)?.value;
  return evaluateCondition({ type: 'macd_cross', direction: 'golden' }, index, window, indicators)
    && isUptrendRegime(index, window, indicators)
    && hasUptrendSlope(index, indicators)
    && window[index].close > indicators.ema[20].series[index].value
    && indicators.macd[index].dif > 0
    && (rsi === undefined || rsi < 65);
}

function isRsiReboundEntry(
  index: number,
  window: readonly Candlestick[],
  indicators: ReturnType<typeof calculateBacktestIndicators>,
): boolean {
  const kdj = indicators.kdj[index];
  const macdRising = index > 0 && indicators.macd[index].histogram > indicators.macd[index - 1].histogram;
  const emaAligned = index < 119 || indicators.ema[20].series[index].value > indicators.ema[120].series[index].value;
  return isRsiTurningUpFromOversold(index, window, indicators, 35)
    && (index < 1 || window[index].close >= window[index - 1].close)
    && (kdj.k > kdj.d || macdRising)
    && (emaAligned || kdj.k > kdj.d);
}

function isMacdTrendBreakExit(
  index: number,
  window: readonly Candlestick[],
  indicators: ReturnType<typeof calculateBacktestIndicators>,
): boolean {
  const emaBreak = evaluateCondition({ type: 'ema_cross', direction: 'death' }, index, window, indicators);
  const macdDeath = evaluateCondition({ type: 'macd_cross', direction: 'death' }, index, window, indicators);
  const belowEma20 = index >= 19 && window[index].close < indicators.ema[20].series[index].value;
  return emaBreak || (macdDeath && belowEma20 && indicators.macd[index].dif < 0);
}

function isRsiReboundExit(
  index: number,
  window: readonly Candlestick[],
  indicators: ReturnType<typeof calculateBacktestIndicators>,
): boolean {
  const rsi = indicators.rsi.get(window[index].timestamp)?.value;
  const kdj = indicators.kdj[index];
  if (rsi !== undefined && rsi >= 72 && kdj.k < kdj.d) return true;
  if (index < 119) return false;
  const belowEma120 = window[index].close < indicators.ema[120].series[index].value;
  const belowEma20 = window[index].close < indicators.ema[20].series[index].value;
  return belowEma120 && belowEma20 && evaluateCondition({ type: 'kdj_cross', direction: 'death' }, index, window, indicators);
}

/** Causal preset entry evaluation using trend, slope, and momentum filters to prevent overbought/whipsaw entries. */
function evaluatePresetEntry(
  preset: StrategyPreset,
  strategy: ReturnType<typeof strategyPreset>,
  index: number,
  window: readonly Candlestick[],
  indicators: ReturnType<typeof calculateBacktestIndicators>,
): boolean {
  if (preset === 'ema_kdj_and') {
    const emaGolden = { type: 'ema_cross' as const, direction: 'golden' as const };
    const kdjGolden = { type: 'kdj_cross' as const, direction: 'golden' as const };
    let emaRecent = false;
    let kdjRecent = false;
    for (let offset = 0; offset < EMA_KDJ_CONFIRMATION_BARS; offset++) {
      const lookback = index - offset;
      if (lookback < 0) break;
      if (evaluateCondition(emaGolden, lookback, window, indicators)) emaRecent = true;
      if (evaluateCondition(kdjGolden, lookback, window, indicators)) kdjRecent = true;
    }
    if (!emaRecent || !kdjRecent) return false;
    const triggeredNow = evaluateCondition(emaGolden, index, window, indicators) || evaluateCondition(kdjGolden, index, window, indicators);
    const emaAligned = index >= 119 && indicators.ema[20].series[index].value > indicators.ema[120].series[index].value;
    const kdjAligned = index >= 8 && indicators.kdj[index].k > indicators.kdj[index].d;
    return triggeredNow && emaAligned && kdjAligned;
  }
  if (preset === 'kdj_cross') {
    const rsi = indicators.rsi.get(window[index].timestamp)?.value;
    const macdRising = index > 0 && indicators.macd[index].histogram > indicators.macd[index - 1].histogram;
    return evaluateCondition({ type: 'kdj_cross', direction: 'golden' }, index, window, indicators)
      && isUptrendRegime(index, window, indicators)
      && hasUptrendSlope(index, indicators)
      && indicators.kdj[index].k < 55
      && (rsi === undefined || rsi < 60)
      && macdRising;
  }
  if (preset === 'macd_cross') return isMacdMomentumEntry(index, window, indicators);
  if (preset === 'rsi_range') return isRsiReboundEntry(index, window, indicators);
  if (preset === 'macd_rsi_or') {
    return isMacdMomentumEntry(index, window, indicators) || isRsiReboundEntry(index, window, indicators);
  }
  return evaluateStrategy(strategy, index, window, indicators);
}

/** Causal preset exit evaluation avoiding premature oscillator whipsaws while price remains above trend support. */
function evaluatePresetExit(
  preset: StrategyPreset,
  strategy: ReturnType<typeof strategyPreset>,
  index: number,
  window: readonly Candlestick[],
  indicators: ReturnType<typeof calculateBacktestIndicators>,
): boolean {
  const belowEma20 = index >= 19 && window[index].close < indicators.ema[20].series[index].value;
  if (preset === 'ema_kdj_and') {
    return evaluateCondition({ type: 'ema_cross', direction: 'death' }, index, window, indicators)
      || (evaluateCondition({ type: 'kdj_cross', direction: 'death' }, index, window, indicators) && belowEma20);
  }
  if (preset === 'kdj_cross') {
    const emaBreak = evaluateCondition({ type: 'ema_cross', direction: 'death' }, index, window, indicators);
    const kdjDeath = evaluateCondition({ type: 'kdj_cross', direction: 'death' }, index, window, indicators);
    const emaDowntrend = index >= 119 && indicators.ema[20].series[index].value <= indicators.ema[120].series[index].value;
    return emaBreak || (kdjDeath && ((belowEma20 && emaDowntrend) || indicators.kdj[index].k >= 80));
  }
  if (preset === 'macd_cross') return isMacdTrendBreakExit(index, window, indicators);
  if (preset === 'rsi_range') return isRsiReboundExit(index, window, indicators);
  if (preset === 'macd_rsi_or') {
    return isMacdTrendBreakExit(index, window, indicators) || isRsiReboundExit(index, window, indicators);
  }
  return !!strategy.exit && evaluateStrategy(strategy.exit, index, window, indicators);
}

function positionAllocationFraction(
  preset: StrategyPreset,
  index: number,
  indicators: ReturnType<typeof calculateBacktestIndicators>,
  consecutiveStopLosses: number,
): number {
  let fraction = MEAN_REVERSION_PRESETS.has(preset) ? 0.5 : 1;
  if (MEAN_REVERSION_PRESETS.has(preset) && index >= 119) {
    const inDowntrend = indicators.ema[20].series[index].value < indicators.ema[120].series[index].value;
    if (inDowntrend) fraction = 0.35;
  }
  if (consecutiveStopLosses > 0) {
    fraction *= Math.pow(0.5, Math.min(consecutiveStopLosses, 2));
  }
  return fraction;
}

/**
 * Fixed presets: in-sample bars warm up causal indicators; no parameter fitting or future signals.
 * Test slices are disjoint and chronological; each uses a rolling in-sample lookback and fresh capital.
 * Signals from a close fill at the next open (including the last in-sample close).
 * Units are fractional, unlevered spot equivalents, including GC=F; no FX or futures multiplier.
 * Metrics are equally weighted across symbol/strategy/round, not a combined multicurrency portfolio.
 */
export async function runQuantAutoRegression(options: RegressionOptions = {}): Promise<RegressionReport> {
  const { fetchCandlesticks, ...input } = options;
  const request = regressionRequestSchema.parse(input);
  const results: RegressionRound[] = [], warnings: string[] = [];
  for (const item of request.symbols) {
    const symbol = normalizeSymbol(item.symbol, item.market), market = item.market;
    let bars: readonly Candlestick[] | undefined = item.candlesticks;
    let dataSource: RegressionRound['dataSource'] = 'provided';
    let fallbackReason: string | undefined;
    const minBars = request.inSampleBars + request.rounds * 2;
    if (!bars && (request.fetchMarketData || fetchCandlesticks)) {
      try {
        if (fetchCandlesticks) {
          bars = await fetchCandlesticks(symbol, market);
          validateBars(bars);
          if (bars.length < minBars) throw new RangeError('Insufficient fetched history');
          logger.info('Quant historical bars resolved', {
            provider: 'custom',
            symbol,
            market,
            barsCount: bars.length,
            fallbackReason: undefined,
          });
        } else {
          const resolved = await fetchHistoricalBarsWithFallback(symbol, market, { minBars });
          bars = resolved.bars;
        }
        dataSource = 'fetched';
      } catch (error) {
        fallbackReason = error instanceof Error ? error.message : 'Historical data unavailable';
        warnings.push(`${market}:${symbol}: historical data unavailable or insufficient; using deterministic synthetic bars`);
        bars = undefined;
      }
    }
    if (!bars) {
      bars = syntheticCandlesticks(symbol, request.inSampleBars + request.rounds * 40);
      dataSource = 'synthetic';
      if (request.fetchMarketData || fetchCandlesticks) {
        logger.warn('Quant historical bars fallback to synthetic', {
          provider: 'synthetic',
          symbol,
          market,
          barsCount: bars.length,
          fallbackReason: fallbackReason ?? 'Historical data unavailable',
        });
      }
    }
    validateBars(bars);
    if (bars.length < request.inSampleBars + request.rounds * 2) throw new RangeError(`Insufficient history for ${symbol}: require inSampleBars + rounds * 2 bars`);
    for (let round = 0; round < request.rounds; round++) {
      const start = request.inSampleBars + Math.floor((bars.length - request.inSampleBars) * round / request.rounds);
      const end = request.inSampleBars + Math.floor((bars.length - request.inSampleBars) * (round + 1) / request.rounds);
      const window = bars.slice(start - request.inSampleBars, end);
      const indicators = calculateBacktestIndicators(window);
      for (const preset of request.strategies) {
        const strategy = strategyPreset(preset), engine = new PaperTrader(), userId = 'offline-regression';
        await engine.reset(userId, { initialCapital: request.initialCapital, commissionBps: request.commissionBps, slippageBps: request.slippageBps });
        let pendingEntry = evaluatePresetEntry(preset, strategy, request.inSampleBars - 1, window, indicators), pendingExit = false;
        let previousEquity = request.initialCapital;
        let cooldownUntilIndex = -1;
        let consecutiveStopLosses = 0;
        const dailyReturns: number[] = [];
        for (let index = request.inSampleBars; index < window.length; index++) {
          const bar = window[index];
          let account = await engine.summary(userId);
          if (pendingEntry && !account.positions.length && account.cash > 0 && account.maxDrawdownPct < MAX_SLICE_DRAWDOWN_PCT) {
            const allocation = positionAllocationFraction(preset, index - 1, indicators, consecutiveStopLosses) * request.positionScale;
            const deployCash = account.cash * allocation;
            const quantity = deployCash / (bar.open * (1 + request.slippageBps / 10000) * (1 + request.commissionBps / 10000));
            await engine.placeOrder(userId, { symbol, market, side: 'buy', quantity, price: bar.open, timestamp: bar.timestamp,
              stopLossPct: request.stopLossPct, takeProfitPct: request.takeProfitPct }, 'signal');
          }
          const barExits = await engine.processBar(userId, symbol, market, bar, pendingExit);
          for (const exitTrade of barExits) {
            if (exitTrade.reason === 'stop_loss') {
              cooldownUntilIndex = index + request.cooldownBars;
              consecutiveStopLosses += 1;
            } else if (exitTrade.realizedPnl > 0) {
              consecutiveStopLosses = 0;
            }
          }
          account = await engine.summary(userId);
          if (index === window.length - 1 && account.positions.length) {
            await engine.placeOrder(userId, { symbol, market, side: 'sell', quantity: account.positions[0].quantity,
              price: bar.close, timestamp: bar.timestamp }, 'end_of_data');
            account = await engine.summary(userId);
          }
          dailyReturns.push(previousEquity > 0 ? account.equity / previousEquity - 1 : 0);
          previousEquity = account.equity;
          const canEnter = !account.positions.length && index >= cooldownUntilIndex && account.maxDrawdownPct < MAX_SLICE_DRAWDOWN_PCT;
          pendingEntry = canEnter && evaluatePresetEntry(preset, strategy, index, window, indicators);
          pendingExit = !!account.positions.length && evaluatePresetExit(preset, strategy, index, window, indicators);
        }
        const account = await engine.summary(userId);
        // Check the accounting identity for every complete round, rather than trusting a signal-only backtest.
        const scale = Math.max(1, request.initialCapital);
        if (account.positions.length || account.cash < 0 || Math.abs(account.equity - request.initialCapital - account.realizedPnl) > scale * 1e-9) {
          throw new Error('Paper regression accounting invariant failed');
        }
        const exits = account.ledger.filter(trade => trade.side === 'sell');
        const returnPct = (account.equity / request.initialCapital - 1) * 100;
        const benchmarkReturnPct = (bars[end - 1].close / bars[start].open - 1) * 100;
        const mean = average(dailyReturns);
        const variance = dailyReturns.length > 1 ? dailyReturns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (dailyReturns.length - 1) : 0;
        const metrics: RegressionMetrics = { returnPct, benchmarkReturnPct, alphaPct: returnPct - benchmarkReturnPct,
          sharpe: variance > 0 ? mean / Math.sqrt(variance) * Math.sqrt(['btc', 'crypto'].includes(market) ? 365 : 252) : 0,
          winRatePct: exits.length ? exits.filter(trade => trade.realizedPnl > 0).length / exits.length * 100 : 0,
          maxDrawdownPct: account.maxDrawdownPct, paperTrades: account.ledger.length, closedTrades: exits.length, finalEquity: account.equity };
        results.push({ round: round + 1, symbol, market, strategy: preset, dataSource,
          inSample: { start: start - request.inSampleBars, end: start }, outOfSample: { start, end },
          testStartTime: bars[start].timestamp, testEndTime: bars[end - 1].timestamp, metrics, ledger: account.ledger });
      }
    }
  }
  // Preserve all test ledgers for diagnostics, but never rank an internally generated series.
  const eligible = results.filter(row => row.dataSource !== 'synthetic');
  const excludedSynthetic = results.length - eligible.length;
  if (!eligible.length) {
    warnings.push('No eligible research samples. Synthetic results are for engineering checks only.');
    return { rounds: request.rounds, results, warnings, summary: {
      hasSamples: false, sampleCount: 0, excludedSynthetic, bestStrategyByMarket: {}, totalPaperTrades: 0,
      avgReturnPct: null, avgAlphaPct: null, avgSharpe: null, avgWinRatePct: null, worstMaxDrawdownPct: null,
    } };
  }
  const bestStrategyByMarket = selectBestStrategyByMarket(eligible, request.strategies);
  return { rounds: request.rounds, results, warnings, summary: { hasSamples: true, sampleCount: eligible.length, excludedSynthetic,
    avgReturnPct: average(eligible.map(result => result.metrics.returnPct)), avgAlphaPct: average(eligible.map(result => result.metrics.alphaPct)),
    avgSharpe: average(eligible.map(result => result.metrics.sharpe)), avgWinRatePct: weightedWinRatePct(eligible),
    worstMaxDrawdownPct: Math.max(...eligible.map(result => result.metrics.maxDrawdownPct)),
    totalPaperTrades: eligible.reduce((sum, result) => sum + result.metrics.paperTrades, 0), bestStrategyByMarket } };
}

export function regressionMarkdown(report: RegressionReport): string {
  const s = report.summary;
  const header = [`# Quant paper walk-forward regression (${report.rounds} rounds)`, '',
    `Eligible slices: ${s.sampleCount}. Excluded synthetic slices: ${s.excludedSynthetic}.`, ''];
  if (!s.hasSamples) return [...header, ...report.warnings].join('\n');
  return [...header,
    'Historical or synthetic verification only; figures are not forecasts. GC=F uses fractional spot equivalents.',
    'Each round starts with fresh capital. Fixed presets use in-sample bars for indicator warm-up; test slices do not overlap.',
    'Best strategy is ranked retrospectively by mean out-of-sample alpha among active strategies (falling back to all strategies only when none traded); averages weight each symbol/strategy/round equally.', '',
    '| Mean return | Mean alpha | Mean Sharpe | Mean win rate | Worst drawdown | Paper fills |',
    '| ---: | ---: | ---: | ---: | ---: | ---: |',
    `| ${s.avgReturnPct.toFixed(2)}% | ${s.avgAlphaPct.toFixed(2)}% | ${s.avgSharpe.toFixed(3)} | ${s.avgWinRatePct.toFixed(2)}% | ${s.worstMaxDrawdownPct.toFixed(2)}% | ${s.totalPaperTrades} |`, '',
    '| Market | Best strategy by average alpha | Data sources |', '| --- | --- | --- |',
    ...Object.entries(s.bestStrategyByMarket).map(([market, strategy]) => `| ${market === 'commodity' ? 'commodity (Gold)' : market.toUpperCase()} | ${strategy} | ${[...new Set(report.results.filter(row => row.market === market && row.dataSource !== 'synthetic').map(row => row.dataSource))].join(', ')} |`),
    ...report.warnings.map(warning => `\n- ${warning}`), '' ].join('\n');
}
