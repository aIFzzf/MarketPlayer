import { z } from 'zod';
import { Candlestick } from '../market-data/types';
import { normalizeSymbol } from '../market-data/symbol';
import { CHART_MARKETS } from '../../types/market';
import { calculateEMA } from '../indicators/ema';
import { calculateKDJ } from '../indicators/kdj';
import { calculateMACD } from '../indicators/macd';
import { calculateRSI } from '../indicators/rsi';
import { calculateBollingerBands } from '../indicators/ma-boll';

const oscillator = z.number().finite().min(0).max(100);
export const quantConditionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ema_cross'), direction: z.enum(['golden', 'death']).default('golden') }).strict(),
  z.object({ type: z.literal('kdj_cross'), direction: z.enum(['golden', 'death', 'oversold']).default('golden'),
    threshold: oscillator.optional() }).strict(),
  z.object({ type: z.literal('macd_cross'), direction: z.enum(['golden', 'death']).default('golden') }).strict(),
  z.object({ type: z.literal('rsi_range'), mode: z.enum(['range', 'oversold', 'overbought']).default('range'),
    min: oscillator.optional(), max: oscillator.optional(), threshold: oscillator.optional() }).strict(),
  z.object({ type: z.literal('boll_breakout'), band: z.enum(['upper', 'middle', 'lower']).default('upper'),
    operator: z.enum(['above', 'below', 'cross_above', 'cross_below']).default('above') }).strict(),
]).superRefine((condition, context) => {
  if (condition.type === 'rsi_range') {
    if (condition.mode === 'range' && (condition.threshold !== undefined || (condition.min ?? 0) > (condition.max ?? 100))) {
      context.addIssue({ code: 'custom', message: 'RSI range requires min <= max and no threshold' });
    }
    if (condition.mode !== 'range' && (condition.min !== undefined || condition.max !== undefined)) {
      context.addIssue({ code: 'custom', message: 'Use threshold for RSI oversold/overbought' });
    }
  }
  if (condition.type === 'kdj_cross' && condition.direction !== 'oversold' && condition.threshold !== undefined) {
    context.addIssue({ code: 'custom', message: 'KDJ threshold applies only to oversold' });
  }
});

export const quantConditionGroupSchema = z.object({
  operator: z.enum(['AND', 'OR']).default('AND'),
  conditions: z.array(quantConditionSchema).min(1).max(50),
}).strict();

export const quantStrategySchema = quantConditionGroupSchema.extend({ exit: quantConditionGroupSchema.optional() }).strict();
const basisPoints = z.number().finite().min(0).lt(10000).default(5);

/**
 * POST /api/trade/quant/backtest (Bearer trading JWT).
 * Entry conditions are required; optional strategy.exit uses the same group format.
 * Example body:
 * { symbol: 'AAPL', market: 'us', timeframe: '1d', initialCapital: 100000,
 *   stopLossPct: 5, takeProfitPct: 10, strategy: { operator: 'AND', conditions: [
 *     { type: 'ema_cross', direction: 'golden' },
 *     { type: 'rsi_range', min: 30, max: 70 }
 *   ], exit: { operator: 'OR', conditions: [{ type: 'macd_cross', direction: 'death' }] } } }
 */
export const backtestRequestSchema = z.object({
  symbol: z.string().trim().min(1).max(32),
  market: z.enum(CHART_MARKETS),
  timeframe: z.enum(['1d', '1w', '1m']).default('1d'),
  strategy: quantStrategySchema,
  commissionBps: basisPoints,
  slippageBps: basisPoints,
  stopLossPct: z.number().finite().positive().lt(100).optional(),
  takeProfitPct: z.number().finite().positive().optional(),
  initialCapital: z.number().finite().positive().default(100000),
}).strict().transform((request, context) => {
  try { return { ...request, symbol: normalizeSymbol(request.symbol, request.market) }; }
  catch {
    context.addIssue({ code: 'custom', path: ['symbol'], message: 'Invalid symbol for market' });
    return z.NEVER;
  }
});

export type QuantCondition = z.infer<typeof quantConditionSchema>;
export type QuantConditionGroup = z.infer<typeof quantConditionGroupSchema>;
export type BacktestRequest = z.input<typeof backtestRequestSchema>;
export type ExitReason = 'signal' | 'stop_loss' | 'take_profit' | 'end_of_data';
export interface BacktestTrade {
  entryTime: number; exitTime: number; entryPrice: number; exitPrice: number;
  quantity: number; pnl: number; returnPct: number; exitReason: ExitReason;
}
export interface BacktestMarker {
  time: number; price: number; side: 'buy' | 'sell'; reason: 'signal' | ExitReason;
}
export interface BacktestResult {
  symbol: string; market: z.infer<typeof backtestRequestSchema>['market'];
  timeframe: z.infer<typeof backtestRequestSchema>['timeframe']; barCount: number;
  metrics: {
    totalReturnPct: number; annualizedReturnPct: number | null; maxDrawdownPct: number;
    winRatePct: number; profitFactor: number | null; tradeCount: number;
    sharpeRatio: number; benchmarkReturnPct: number; alphaPct: number;
  };
  trades: BacktestTrade[]; markers: BacktestMarker[];
}

/** All series are causal. RSI/BOLL omit their warm-up points, so align by timestamp. */
export function calculateBacktestIndicators(bars: readonly Candlestick[]) {
  return {
    ema: calculateEMA(bars), kdj: calculateKDJ(bars).series, macd: calculateMACD(bars).series,
    rsi: new Map(calculateRSI(bars).series.map(point => [point.timestamp, point])),
    boll: new Map(calculateBollingerBands(bars).series.map(point => [point.timestamp, point])),
  };
}
type Indicators = ReturnType<typeof calculateBacktestIndicators>;

function crosses(current: number, previous: number, direction: 'golden' | 'death'): boolean {
  return direction === 'golden' ? current > 0 && previous <= 0 : current < 0 && previous >= 0;
}

export function evaluateCondition(condition: QuantCondition, index: number, bars: readonly Candlestick[], indicators: Indicators): boolean {
  if (!Number.isInteger(index) || index < 0 || index >= bars.length) return false;
  const timestamp = bars[index].timestamp;
  switch (condition.type) {
    case 'ema_cross':
      return index >= 119 && crosses(indicators.ema[20].series[index].value - indicators.ema[120].series[index].value,
        indicators.ema[20].series[index - 1].value - indicators.ema[120].series[index - 1].value, condition.direction);
    case 'kdj_cross': {
      if (index < 8) return false;
      const point = indicators.kdj[index];
      if (condition.direction === 'oversold') return point.k <= (condition.threshold ?? 20) && point.d <= (condition.threshold ?? 20);
      const previous = indicators.kdj[index - 1];
      return crosses(point.k - point.d, previous.k - previous.d, condition.direction);
    }
    case 'macd_cross':
      return index >= 33 && indicators.macd[index].crossSignal === condition.direction;
    case 'rsi_range': {
      const point = indicators.rsi.get(timestamp);
      if (!point) return false;
      if (condition.mode === 'oversold') return point.value <= (condition.threshold ?? 30);
      if (condition.mode === 'overbought') return point.value >= (condition.threshold ?? 70);
      return point.value >= (condition.min ?? 0) && point.value <= (condition.max ?? 100);
    }
    case 'boll_breakout': {
      const point = indicators.boll.get(timestamp);
      if (!point) return false;
      const delta = bars[index].close - point[condition.band];
      if (condition.operator === 'above') return delta > 0;
      if (condition.operator === 'below') return delta < 0;
      const previous = index > 0 ? indicators.boll.get(bars[index - 1].timestamp) : undefined;
      return !!previous && crosses(delta, bars[index - 1].close - previous[condition.band],
        condition.operator === 'cross_above' ? 'golden' : 'death');
    }
  }
}

export function isUptrendRegime(index: number, bars: readonly Candlestick[], indicators: Indicators): boolean {
  if (!Number.isInteger(index) || index < 119 || index >= bars.length) return false;
  return bars[index].close > indicators.ema[120].series[index].value;
}

export function isRsiTurningUpFromOversold(
  index: number,
  bars: readonly Candlestick[],
  indicators: Indicators,
  threshold = 35,
): boolean {
  if (!Number.isInteger(index) || index < 1 || index >= bars.length) return false;
  const current = indicators.rsi.get(bars[index].timestamp);
  const previous = indicators.rsi.get(bars[index - 1].timestamp);
  return !!current && !!previous && previous.value <= threshold && current.value > previous.value;
}

export function evaluateStrategy(group: QuantConditionGroup, index: number, bars: readonly Candlestick[], indicators: Indicators): boolean {
  if (!group.conditions.length) return false;
  const evaluate = (condition: QuantCondition) => evaluateCondition(condition, index, bars, indicators);
  return group.operator === 'AND' ? group.conditions.every(evaluate) : group.conditions.some(evaluate);
}

export function validateBars(bars: readonly Candlestick[]): void {
  bars.forEach((bar, index) => {
    if (!Number.isFinite(bar.timestamp) || bar.timestamp < 0 ||
        (index > 0 && bar.timestamp <= bars[index - 1].timestamp) ||
        ![bar.open, bar.high, bar.low, bar.close].every(value => Number.isFinite(value) && value > 0) ||
        bar.low > Math.min(bar.open, bar.close) || bar.high < Math.max(bar.open, bar.close)) {
      throw new RangeError('Backtest requires positive, valid OHLC bars with strictly increasing Unix-second timestamps');
    }
  });
}

/**
 * Simulation only: one long position, fractional units, all cash reinvested.
 * Commission is charged on each side's notional; slippage raises buys and lowers sells.
 * Close signals fill at the NEXT open. Stops/targets apply from that open, including entry bars.
 * Gaps fill at open; if both levels are touched intrabar, the stop wins conservatively.
 * Remaining positions close at the final close. Drawdown samples close/realized equity.
 * Annualization uses elapsed calendar seconds (365.25 days/year), including warm-up.
 * Profit factor is null for profits without losses, zero for no profits; annualization
 * is null only when its mathematical result exceeds the finite number range.
 * Sharpe uses close-to-close equity returns, zero risk-free rate and sample deviation;
 * annual periods are 252 (365 for crypto), 52 or 12. Insufficient/constant returns give 0.
 * Benchmark is gross first-close to last-close buy-and-hold, including warm-up bars.
 */
export function backtestCandlesticks(input: BacktestRequest, bars: readonly Candlestick[]): BacktestResult {
  const request = backtestRequestSchema.parse(input);
  validateBars(bars);
  const indicators = calculateBacktestIndicators(bars);
  const trades: BacktestTrade[] = [], markers: BacktestMarker[] = [];
  let cash = request.initialCapital, peak = cash, maxDrawdownPct = 0;
  let position: { entryTime: number; entryPrice: number; quantity: number; capital: number } | undefined;
  let pendingEntry = false, pendingExit = false;
  const commission = request.commissionBps / 10000, slippage = request.slippageBps / 10000;
  const returns: number[] = [];
  let previousEquity = cash;

  function close(price: number, timestamp: number, reason: ExitReason): void {
    if (!position) return;
    price *= 1 - slippage;
    cash = position.quantity * price * (1 - commission);
    trades.push({ entryTime: position.entryTime, exitTime: timestamp, entryPrice: position.entryPrice,
      exitPrice: price, quantity: position.quantity, pnl: cash - position.capital,
      returnPct: (cash / position.capital - 1) * 100, exitReason: reason });
    markers.push({ time: timestamp, price, side: 'sell', reason });
    position = undefined;
  }

  bars.forEach((bar, index) => {
    if (!position && pendingEntry && cash > 0) {
      const entryPrice = bar.open * (1 + slippage);
      position = { entryTime: bar.timestamp, entryPrice, quantity: cash / (entryPrice * (1 + commission)), capital: cash };
      cash = 0;
      markers.push({ time: bar.timestamp, price: entryPrice, side: 'buy', reason: 'signal' });
    }
    if (position) {
      const stop = request.stopLossPct === undefined ? undefined : position.entryPrice * (1 - request.stopLossPct / 100);
      const target = request.takeProfitPct === undefined ? undefined : position.entryPrice * (1 + request.takeProfitPct / 100);
      if (stop !== undefined && bar.open <= stop) close(bar.open, bar.timestamp, 'stop_loss');
      else if (target !== undefined && bar.open >= target) close(bar.open, bar.timestamp, 'take_profit');
      else if (pendingExit) close(bar.open, bar.timestamp, 'signal');
      else if (stop !== undefined && bar.low <= stop) close(stop, bar.timestamp, 'stop_loss');
      else if (target !== undefined && bar.high >= target) close(target, bar.timestamp, 'take_profit');
    }
    if (position && index === bars.length - 1) close(bar.close, bar.timestamp, 'end_of_data');
    const equity = position ? position.quantity * bar.close : cash;
    if (index > 0) returns.push(previousEquity > 0 ? equity / previousEquity - 1 : 0);
    previousEquity = equity;
    peak = Math.max(peak, equity);
    if (peak > 0) maxDrawdownPct = Math.max(maxDrawdownPct, (peak - equity) / peak * 100);
    pendingEntry = !position && evaluateStrategy(request.strategy, index, bars, indicators);
    pendingExit = !!position && !!request.strategy.exit && evaluateStrategy(request.strategy.exit, index, bars, indicators);
  });

  const gains = trades.reduce((sum, trade) => sum + Math.max(0, trade.pnl), 0);
  const losses = trades.reduce((sum, trade) => sum + Math.max(0, -trade.pnl), 0);
  const totalReturnPct = (cash / request.initialCapital - 1) * 100;
  const elapsed = bars.length > 1 ? bars[bars.length - 1].timestamp - bars[0].timestamp : 0;
  const annualized = elapsed > 0 ? Math.expm1(Math.log(cash / request.initialCapital) * 31557600 / elapsed) * 100 : 0;
  const mean = returns.length ? returns.reduce((sum, value) => sum + value, 0) / returns.length : 0;
  const variance = returns.length > 1 ? returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1) : 0;
  const periods = request.timeframe === '1m' ? 12 : request.timeframe === '1w' ? 52 : ['btc', 'crypto'].includes(request.market) ? 365 : 252;
  const sharpeRatio = variance > 0 ? mean / Math.sqrt(variance) * Math.sqrt(periods) : 0;
  const benchmarkReturnPct = bars.length > 1 ? (bars[bars.length - 1].close / bars[0].close - 1) * 100 : 0;
  return {
    symbol: request.symbol, market: request.market, timeframe: request.timeframe, barCount: bars.length,
    metrics: { totalReturnPct, annualizedReturnPct: Number.isFinite(annualized) ? annualized : null,
      sharpeRatio, benchmarkReturnPct, alphaPct: totalReturnPct - benchmarkReturnPct,
      maxDrawdownPct, winRatePct: trades.length ? trades.filter(trade => trade.pnl > 0).length / trades.length * 100 : 0,
      profitFactor: losses > 0 ? gains / losses : gains > 0 ? null : 0, tradeCount: trades.length },
    trades, markers,
  };
}

export async function runBacktest(input: BacktestRequest): Promise<BacktestResult> {
  const request = backtestRequestSchema.parse(input);
  const { getCandlesticks } = await import('../market-data');
  const bars = await getCandlesticks(request.symbol, request.market, request.timeframe);
  return backtestCandlesticks(request, bars);
}
