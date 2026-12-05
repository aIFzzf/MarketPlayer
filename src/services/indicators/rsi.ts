import { Candlestick } from '../market-data/types';

export interface RSIPoint {
  timestamp: number;
  value: number;
  zone: 'oversold' | 'neutral' | 'overbought';
}
export interface RSIResult { series: RSIPoint[]; latest: RSIPoint | null }

/** Chronological closes. Seed with `period` changes, then use Wilder's 1/period smoothing.
 * No partial-window points; a flat window is neutral (50), gains only 100, losses only 0.
 */
export function calculateRSI(bars: readonly Pick<Candlestick, 'timestamp' | 'close'>[], period = 14): RSIResult {
  if (!Number.isInteger(period) || period <= 0) throw new RangeError('RSI period must be a positive integer');
  if (bars.some(bar => !Number.isFinite(bar.close))) throw new RangeError('RSI close must be finite');
  const series: RSIPoint[] = [];
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < bars.length; i++) {
    const change = bars[i].close - bars[i - 1].close;
    const up = Math.max(0, change);
    const down = Math.max(0, -change);
    if (i <= period) {
      gain += up / period;
      loss += down / period;
    } else {
      gain = (gain * (period - 1) + up) / period;
      loss = (loss * (period - 1) + down) / period;
    }
    if (i < period) continue;
    const value = gain === 0 && loss === 0 ? 50 : loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
    series.push({ timestamp: bars[i].timestamp, value, zone: value <= 30 ? 'oversold' : value >= 70 ? 'overbought' : 'neutral' });
  }
  return { series, latest: series.at(-1) ?? null };
}
