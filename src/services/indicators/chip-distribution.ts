import { Candlestick } from '../market-data/types';

export interface ChipBin {
  price: number;
  weight: number; // Fraction of estimated outstanding chips; all weights sum to 1
}

export interface ChipDistribution {
  bins: ChipBin[];
  avgCost: number;
  profitRatio: number; // Fraction (0..1), including chips at the latest close
  concentration70: number;
  concentration90: number;
  supportLevel: number | null;
  resistanceLevel: number | null;
  unavailableReason?: 'non_positive_prices';
}

/** Futures history can contain real negative prices; preserve those bars for charts/MACD.
 * The stock chip-cost model and its relative concentration ratios require positive prices.
 */
export function calculateChartChipDistribution(bars: readonly Candlestick[], circulatingShares?: number): ChipDistribution {
  if (bars.some(bar => bar.low <= 0)) {
    return { ...calculateChipDistribution([]), unavailableReason: 'non_positive_prices' };
  }
  return calculateChipDistribution(bars, circulatingShares);
}

/** Estimated volume profile, not shareholder-level cost data.
 * Trades are uniform across each bar's low/high range. Initialize all chips from
 * the first traded bar, then replace turnoverRate (or volume / circulatingShares)
 * of existing chips per bar. Without turnover data, use a volume-weighted profile.
 * Concentrations use central quantiles: (upper - lower) / (upper + lower).
 */
export function calculateChipDistribution(bars: readonly Candlestick[], circulatingShares?: number, bins = 100): ChipDistribution {
  if (!Number.isInteger(bins) || bins < 2 || bins > 10000) throw new RangeError('Chip bins must be 2..10000');
  if (circulatingShares != null && (!Number.isFinite(circulatingShares) || circulatingShares <= 0)) {
    throw new RangeError('Circulating shares must be positive');
  }
  for (const bar of bars) {
    if (![bar.open, bar.high, bar.low, bar.close, bar.volume].every(Number.isFinite)
      || bar.low <= 0 || bar.high < bar.low || bar.close < bar.low || bar.close > bar.high
      || bar.open < bar.low || bar.open > bar.high || bar.volume < 0
      || (bar.turnoverRate != null && (!Number.isFinite(bar.turnoverRate) || bar.turnoverRate < 0 || bar.turnoverRate > 1))) {
      throw new RangeError('Invalid chip distribution bar');
    }
  }
  const traded = bars.filter(bar => bar.volume > 0);
  const empty: ChipDistribution = {
    bins: [], avgCost: 0, profitRatio: 0, concentration70: 0, concentration90: 0,
    supportLevel: null, resistanceLevel: null,
  };
  if (!traded.length) return empty;
  const low = Math.min(...traded.map(bar => bar.low));
  const high = Math.max(...traded.map(bar => bar.high));
  const count = high === low ? 1 : bins;
  const step = count === 1 ? 0 : (high - low) / (count - 1);
  const distribution: ChipBin[] = Array.from({ length: count }, (_, index) => ({ price: low + index * step, weight: 0 }));
  let observedVolume = 0;
  for (const bar of traded) {
    const replacement = observedVolume === 0 ? 1 : bar.turnoverRate
      ?? (circulatingShares ? Math.min(1, bar.volume / circulatingShares) : bar.volume / (observedVolume + bar.volume));
    for (const bin of distribution) bin.weight *= 1 - replacement;
    if (bar.high === bar.low || count === 1) {
      const index = step === 0 ? 0 : Math.round((bar.close - low) / step);
      distribution[index].weight += replacement;
    } else {
      for (const bin of distribution) {
        const overlap = Math.max(0, Math.min(bar.high, bin.price + step / 2) - Math.max(bar.low, bin.price - step / 2));
        bin.weight += replacement * overlap / (bar.high - bar.low);
      }
    }
    observedVolume += bar.volume;
  }
  const total = distribution.reduce((sum, bin) => sum + bin.weight, 0);
  for (const bin of distribution) bin.weight /= total;
  const quantile = (fraction: number): number => {
    let accumulated = 0;
    for (const bin of distribution) {
      accumulated += bin.weight;
      if (accumulated >= fraction) return bin.price;
    }
    return high;
  };
  const concentration = (fraction: number) => {
    const lower = quantile((1 - fraction) / 2);
    const upper = quantile((1 + fraction) / 2);
    return (upper - lower) / (upper + lower);
  };
  const latestPrice = bars[bars.length - 1].close;
  const peak = (predicate: (bin: ChipBin) => boolean): number | null => {
    let best: ChipBin | undefined;
    for (const bin of distribution) {
      if (bin.weight > 0 && predicate(bin) && (!best || bin.weight > best.weight)) best = bin;
    }
    return best?.price ?? null;
  };
  return {
    bins: distribution,
    avgCost: distribution.reduce((sum, bin) => sum + bin.price * bin.weight, 0),
    profitRatio: distribution.reduce((sum, bin) => sum + (bin.price <= latestPrice ? bin.weight : 0), 0),
    concentration70: concentration(0.7), concentration90: concentration(0.9),
    supportLevel: peak(bin => bin.price <= latestPrice),
    resistanceLevel: peak(bin => bin.price > latestPrice),
  };
}
