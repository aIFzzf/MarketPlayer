import { Candlestick } from '../market-data/types';

type PriceBar = Pick<Candlestick, 'timestamp' | 'close'>;
export interface MAPoint { timestamp: number; value: number }
export type MAResult = Record<number, { series: MAPoint[]; latest: MAPoint | null }>;
export interface BollingerPoint { timestamp: number; middle: number; upper: number; lower: number }
export interface BollingerResult { series: BollingerPoint[]; latest: BollingerPoint | null }

function validate(bars: readonly PriceBar[], periods: readonly number[]): void {
  if (!periods.every(period => Number.isInteger(period) && period > 0)) {
    throw new RangeError('MA/Bollinger periods must be positive integers');
  }
  if (bars.some(bar => !Number.isFinite(bar.close))) throw new RangeError('MA/Bollinger close must be finite');
}

/** Simple moving averages keyed by period. Each series starts at its first complete window. */
export function calculateMA(bars: readonly PriceBar[], periods: readonly number[] = [20, 60, 120]): MAResult {
  validate(bars, periods);
  const result: MAResult = {};
  for (const period of new Set(periods)) {
    const series: MAPoint[] = [];
    let sum = 0;
    bars.forEach((bar, index) => {
      sum += bar.close;
      if (index >= period) sum -= bars[index - period].close;
      if (index >= period - 1) series.push({ timestamp: bar.timestamp, value: sum / period });
    });
    result[period] = { series, latest: series.at(-1) ?? null };
  }
  return result;
}

/** SMA +/- multiplier * population standard deviation (divide by period, not period - 1). */
export function calculateBollingerBands(bars: readonly PriceBar[], period = 20, stdDevMultiplier = 2): BollingerResult {
  validate(bars, [period]);
  if (!Number.isFinite(stdDevMultiplier) || stdDevMultiplier < 0) throw new RangeError('Bollinger multiplier must be finite and non-negative');
  const series = calculateMA(bars, [period])[period].series.map((point, index) => {
    // Center before squaring to avoid cancellation for large prices with small variance.
    let variance = 0;
    for (let i = index; i < index + period; i++) variance += (bars[i].close - point.value) ** 2 / period;
    const width = stdDevMultiplier * Math.sqrt(variance);
    return { timestamp: point.timestamp, middle: point.value, upper: point.value + width, lower: point.value - width };
  });
  return { series, latest: series.at(-1) ?? null };
}
