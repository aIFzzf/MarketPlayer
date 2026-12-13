import { Candlestick } from '../market-data/types';

export type CrossSignal = 'golden' | 'death' | 'none';
export interface MACDPoint {
  timestamp: number;
  dif: number;
  dea: number;
  histogram: number;
  crossSignal: CrossSignal;
}
export interface MACDResult {
  series: MACDPoint[];
  latest: MACDPoint | null;
}

/** EMAs are seeded with the first close; DEA is seeded with the first DIF (zero).
 * Input bars must be chronological. Early values include the EMA warm-up period.
 */
export function calculateMACD(bars: readonly Pick<Candlestick, 'timestamp' | 'close'>[], fast = 12, slow = 26, signal = 9): MACDResult {
  if (![fast, slow, signal].every(value => Number.isInteger(value) && value > 0) || fast >= slow) {
    throw new RangeError('MACD periods must be positive integers with fast < slow');
  }
  let fastEMA = bars[0]?.close ?? 0;
  let slowEMA = fastEMA;
  let dea = 0;
  let previousDelta = 0;
  const series = bars.map((bar, index): MACDPoint => {
    if (!Number.isFinite(bar.close)) throw new RangeError('MACD close must be finite');
    fastEMA += (bar.close - fastEMA) * 2 / (fast + 1);
    slowEMA += (bar.close - slowEMA) * 2 / (slow + 1);
    const dif = fastEMA - slowEMA;
    dea += (dif - dea) * 2 / (signal + 1);
    const delta = dif - dea;
    const crossSignal: CrossSignal = index > 0 && delta > 0 && previousDelta <= 0 ? 'golden'
      : index > 0 && delta < 0 && previousDelta >= 0 ? 'death' : 'none';
    previousDelta = delta;
    return { timestamp: bar.timestamp, dif, dea, histogram: 2 * delta, crossSignal };
  });
  return { series, latest: series.at(-1) ?? null };
}
