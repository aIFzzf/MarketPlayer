import { Candlestick } from '../market-data/types';
import { MACDResult } from './macd';
import { RSIResult } from './rsi';
import { MAResult, BollingerResult } from './ma-boll';
import { ChipDistribution } from './chip-distribution';

export interface TechnicalInputs {
  bars: readonly Candlestick[];
  macd: MACDResult;
  rsi: RSIResult;
  ma: MAResult;
  bollinger: BollingerResult;
  chipDistribution: ChipDistribution;
}
export interface TechnicalChartMarker {
  timestamp: number;
  price: number;
  action: 'buy' | 'sell';
  source: 'macd' | 'composite';
  position: 'belowBar' | 'aboveBar';
  shape: 'arrowUp' | 'arrowDown';
  color: string;
  text: string;
}
export interface TechnicalSignal {
  score: number;
  bias: 'bullish' | 'bearish' | 'neutral';
  action: 'buy' | 'sell' | 'hold';
  confidence: number;
  reasons: string[];
  votes: { key: string; weight: number; value: number; reason: string }[];
  coverage: number;
  suggestedEntryPrice: number | null;
  suggestedStopLossPrice: number | null;
  suggestedTakeProfitPrice: number | null;
  stopLossPct: number | null;
  takeProfitPct: number | null;
  chartMarkers: TechnicalChartMarker[];
}

export function technicalVerdict(delta: number, coverage: number, barCount: number) {
  const score = Math.round(Math.max(0, Math.min(100, 50 + delta / 2)));
  const ready = barCount >= 26 && coverage >= 60;
  const bias: TechnicalSignal['bias'] = ready && score >= 65 ? 'bullish' : ready && score <= 35 ? 'bearish' : 'neutral';
  const action: TechnicalSignal['action'] = bias === 'bullish' ? 'buy' : bias === 'bearish' ? 'sell' : 'hold';
  return { score, bias, action, ready };
}

/** Deterministic heuristic, not a probability or an order. Weights: MACD 30, RSI 15,
 * MA 25, BOLL 10, chips 20. Missing components contribute zero (neutral), not a
 * reweighted vote. Buy >=65 / sell <=35 require 26 bars and >=60% coverage.
 * Confidence (0..100) is absolute weighted agreement, penalized by missing data.
 */
export function scoreSymbolTechnicals({ bars, macd, rsi, ma, bollinger, chipDistribution: chips }: TechnicalInputs): TechnicalSignal {
  const reasons: string[] = [];
  const votes: TechnicalSignal['votes'] = [];
  let delta = 0;
  let coverage = 0;
  const price = bars.at(-1)?.close;
  const vote = (key: string, weight: number, value: number, reason: string) => {
    votes.push({ key, weight, value, reason });
    coverage += weight;
    delta += weight * value;
    reasons.push(reason);
  };
  const compare = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, Math.abs(b)) * 1e-10 ? 0 : Math.sign(a - b);
  if (price != null && Number.isFinite(price) && price > 0) {
    if (macd.latest && bars.length >= 26) {
      const value = macd.latest.crossSignal === 'golden' ? 1 : macd.latest.crossSignal === 'death' ? -1
        : (compare(macd.latest.histogram, 0) + compare(macd.latest.dif, 0)) / 2;
      vote('MACD', 30, value, `MACD: ${macd.latest.crossSignal !== 'none' ? `${macd.latest.crossSignal} cross` : value > 0 ? 'positive momentum' : value < 0 ? 'negative momentum' : 'mixed/flat momentum'}`);
    }
    if (rsi.latest) {
      const value = rsi.latest.zone === 'oversold' ? 1 : rsi.latest.zone === 'overbought' ? -1 : compare(rsi.latest.value, 50) * 0.35;
      vote('RSI', 15, value, `RSI: ${rsi.latest.value.toFixed(1)} (${rsi.latest.zone})`);
    }
    const averages = Object.entries(ma).filter(([, result]) => result.latest).sort(([a], [b]) => Number(a) - Number(b));
    if (averages.length) {
      const comparisons = averages.map(([, result]) => compare(price, result.latest!.value));
      for (let i = 1; i < averages.length; i++) comparisons.push(compare(averages[i - 1][1].latest!.value, averages[i][1].latest!.value));
      const value = comparisons.reduce((sum, item) => sum + item, 0) / comparisons.length;
      vote('MA', 25, value, `MA: ${value > 0 ? 'bullish' : value < 0 ? 'bearish' : 'mixed/flat'} price and average alignment`);
    }
    if (bollinger.latest) {
      const { lower, upper, middle } = bollinger.latest;
      const value = compare(upper, lower) === 0 ? 0 : price <= lower ? 1 : price >= upper ? -1 : compare(price, middle) * 0.25;
      vote('Bollinger', 10, value, `Bollinger: ${value === 1 ? 'at/below lower band' : value === -1 ? 'at/above upper band' : 'inside bands'}`);
    }
    if (chips.bins.length && !chips.unavailableReason) {
      const costSide = compare(price, chips.avgCost);
      const value = costSide === 0 ? 0 : (costSide + compare(chips.profitRatio, 0.5)) / 2;
      vote('Chips', 20, value, `Chips: price ${costSide > 0 ? 'above' : costSide < 0 ? 'below' : 'at'} estimated average cost`);
    }
  }
  const { score, bias, action, ready } = technicalVerdict(delta, coverage, bars.length);
  if (!ready) reasons.push('Insufficient history or indicator coverage; hold');
  else if (action === 'hold') reasons.push('Indicators do not agree strongly enough; hold');

  const chartMarkers: TechnicalChartMarker[] = [];
  const marker = (timestamp: number, markerPrice: number, side: 'buy' | 'sell', source: 'macd' | 'composite') => {
    chartMarkers.push({ timestamp, price: markerPrice, action: side, source,
      position: side === 'buy' ? 'belowBar' : 'aboveBar', shape: side === 'buy' ? 'arrowUp' : 'arrowDown',
      color: side === 'buy' ? '#16a34a' : '#dc2626', text: source === 'macd' ? `MACD ${side}` : `${side.toUpperCase()} (${score})` });
  };
  const closes = new Map(bars.map(bar => [bar.timestamp, bar.close]));
  // Omit seed-period crosses; markers only reference actual bars, in chronological order.
  for (const point of macd.series.slice(25)) {
    const close = closes.get(point.timestamp);
    if (close != null && close > 0 && point.crossSignal !== 'none') marker(point.timestamp, close, point.crossSignal === 'golden' ? 'buy' : 'sell', 'macd');
  }
  let entry: number | null = null;
  let stop: number | null = null;
  let target: number | null = null;
  let stopLossPct: number | null = null;
  let takeProfitPct: number | null = null;
  if (action !== 'hold' && price != null) {
    entry = price;
    const band = bollinger.latest;
    stopLossPct = Math.max(2, Math.min(10, band ? (band.upper - band.lower) / (4 * price) * 100 : 5));
    // Risk/reward 1:2. Sell uses a directional short reference; no order is submitted.
    takeProfitPct = stopLossPct * 2;
    const direction = action === 'buy' ? 1 : -1;
    stop = price * (1 - direction * stopLossPct / 100);
    target = price * (1 + direction * takeProfitPct / 100);
    marker(bars[bars.length - 1].timestamp, price, action, 'composite');
  }
  return { score, bias, action, votes, coverage, confidence: Math.round(Math.abs(delta)), reasons,
    suggestedEntryPrice: entry, suggestedStopLossPrice: stop, suggestedTakeProfitPrice: target,
    stopLossPct, takeProfitPct, chartMarkers };
}
