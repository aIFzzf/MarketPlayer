import { Candlestick } from '../market-data/types';

export interface KDJPoint { timestamp: number; k: number; d: number; j: number }
export interface KDJResult { series: KDJPoint[]; latest: KDJPoint | null }

/** KDJ(9,3,3): RSV over the available rolling window, K/D seeded at 50.
 * A flat high/low window uses neutral RSV=50. J is deliberately not clamped.
 */
export function calculateKDJ(
  bars: readonly Pick<Candlestick, 'timestamp' | 'high' | 'low' | 'close'>[],
  period = 9, kPeriod = 3, dPeriod = 3,
): KDJResult {
  if (![period, kPeriod, dPeriod].every(value => Number.isInteger(value) && value > 0)) {
    throw new RangeError('KDJ periods must be positive integers');
  }
  let k = 50, d = 50;
  const series = bars.map((bar, index) => {
    if (![bar.high, bar.low, bar.close].every(Number.isFinite) || bar.high < bar.low
      || bar.close < bar.low || bar.close > bar.high) throw new RangeError('KDJ requires finite, valid high/low/close');
    let high = -Infinity, low = Infinity;
    for (let i = Math.max(0, index - period + 1); i <= index; i++) {
      high = Math.max(high, bars[i].high);
      low = Math.min(low, bars[i].low);
    }
    const rsv = high === low ? 50 : (bar.close - low) / (high - low) * 100;
    k += (rsv - k) / kPeriod;
    d += (k - d) / dPeriod;
    return { timestamp: bar.timestamp, k, d, j: 3 * k - 2 * d };
  });
  return { series, latest: series.at(-1) ?? null };
}
