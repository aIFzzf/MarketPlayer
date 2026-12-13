import { Candlestick } from '../market-data/types';
import { MAResult } from './ma-boll';

/** Seed each EMA with the first close, matching MACD. Early bars include warm-up. */
export function calculateEMA(
  bars: readonly Pick<Candlestick, 'timestamp' | 'close'>[],
  periods: readonly number[] = [20, 120],
): MAResult {
  if (!periods.every(period => Number.isInteger(period) && period > 0)) {
    throw new RangeError('EMA periods must be positive integers');
  }
  if (bars.some(bar => !Number.isFinite(bar.close))) throw new RangeError('EMA close must be finite');
  const result: MAResult = {};
  for (const period of new Set(periods)) {
    let value = bars[0]?.close ?? 0;
    const series = bars.map(bar => {
      value += (bar.close - value) * 2 / (period + 1);
      return { timestamp: bar.timestamp, value };
    });
    result[period] = { series, latest: series.at(-1) ?? null };
  }
  return result;
}
