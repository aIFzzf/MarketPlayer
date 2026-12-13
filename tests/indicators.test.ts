import { calculateMACD } from '../src/services/indicators/macd';
import { calculateChipDistribution } from '../src/services/indicators/chip-distribution';
import { analyzeSymbolIndicators, calculateEMA, calculateKDJ } from '../src/services/indicators';
import { Candlestick, getCandlesticks, getSecurityInfo } from '../src/services/market-data';

jest.mock('../src/services/market-data', () => ({
  getCandlesticks: jest.fn(), getSecurityInfo: jest.fn(),
  normalizeSymbol: (symbol: string) => `${symbol}.US`,
}));
jest.mock('../src/utils/logger', () => ({ logger: { warn: jest.fn() } }));

function bar(close: number, volume = 100, timestamp = 1): Candlestick {
  return { timestamp, open: close, high: close, low: close, close, volume };
}

describe('EMA20 / EMA120', () => {
  it('matches hand-calculated close-seeded EMAs for both default periods', () => {
    const bars = [10, 31, 10].map((close, i) => bar(close, 100, i + 1));
    const before = JSON.stringify(bars);
    const result = calculateEMA(bars);
    expect(result[20].series.map(point => point.timestamp)).toEqual([1, 2, 3]);
    expect(result[20].series[0].value).toBe(10);
    expect(result[20].series[1].value).toBe(12);
    expect(result[20].latest?.value).toBeCloseTo(12 - 4 / 21, 12);
    expect(result[120].series[1].value).toBeCloseTo(10 + 42 / 121, 12);
    expect(result[120].latest?.value).toBeCloseTo(10 + 42 / 121 * 119 / 121, 12);
    expect(result[120].latest).toBe(result[120].series[2]);
    expect(JSON.stringify(bars)).toBe(before);
  });

  it('handles empty, single, constant, long and custom-period histories', () => {
    expect(calculateEMA([])).toEqual({ 20: { series: [], latest: null }, 120: { series: [], latest: null } });
    expect(calculateEMA([bar(7)])[120].latest?.value).toBe(7);
    const result = calculateEMA(Array.from({ length: 600 }, (_, i) => bar(7, 100, i + 1)));
    for (const period of [20, 120]) {
      expect(result[period].series).toHaveLength(600);
      expect(result[period].series.every(point => point.value === 7)).toBe(true);
    }
    expect(calculateEMA([bar(1), bar(3)], [1, 1])[1].latest?.value).toBe(3);
    expect(calculateEMA([bar(7)], [])).toEqual({});
  });

  it('rejects invalid periods and non-finite closes', () => {
    for (const period of [0, -1, 1.5, NaN, Infinity]) expect(() => calculateEMA([], [period])).toThrow(RangeError);
    for (const close of [NaN, Infinity, -Infinity]) expect(() => calculateEMA([bar(close)])).toThrow(RangeError);
  });
});

describe('KDJ(9,3,3)', () => {
  it('matches hand-calculated neutral-seeded K, D and unclamped J', () => {
    const bars = [1, 2].map(timestamp => ({ ...bar(10, 100, timestamp), low: 0 }));
    const before = JSON.stringify(bars);
    const { series, latest } = calculateKDJ(bars);
    expect(series[0].k).toBeCloseTo(200 / 3, 12);
    expect(series[0].d).toBeCloseTo(500 / 9, 12);
    expect(series[0].j).toBeCloseTo(800 / 9, 12);
    expect(latest?.k).toBeCloseTo(700 / 9, 12);
    expect(latest?.d).toBeCloseTo(1700 / 27, 12);
    expect(latest?.j).toBeCloseTo(2900 / 27, 12);
    expect(latest).toBe(series[1]);
    expect(series.map(point => point.timestamp)).toEqual([1, 2]);
    expect(JSON.stringify(bars)).toBe(before);
  });

  it('uses only the rolling nine bars and supports custom smoothing', () => {
    const bars = Array.from({ length: 10 }, (_, i) => ({ ...bar(10, 100, i + 1), high: i === 0 ? 100 : 10, low: 0 }));
    const { series } = calculateKDJ(bars);
    expect(series[8].k).toBeCloseTo(10 + 40 * (2 / 3) ** 9, 12);
    expect(series[9].k).toBeCloseTo(series[8].k * 2 / 3 + 100 / 3, 12);
    expect(calculateKDJ(bars, 1, 1, 1).latest).toEqual({ timestamp: 10, k: 100, d: 100, j: 100 });
  });

  it('handles empty, short and flat windows without NaN', () => {
    expect(calculateKDJ([])).toEqual({ series: [], latest: null });
    expect(calculateKDJ([bar(10)]).latest).toEqual({ timestamp: 1, k: 50, d: 50, j: 50 });
    expect(calculateKDJ(Array.from({ length: 600 }, (_, i) => bar(10, 100, i + 1))).series.every(point => point.k === 50 && point.d === 50 && point.j === 50)).toBe(true);
  });

  it('rejects invalid periods and malformed OHLC inputs', () => {
    for (const period of [0, -1, 1.5, NaN]) {
      expect(() => calculateKDJ([], period)).toThrow(RangeError);
      expect(() => calculateKDJ([], 9, period)).toThrow(RangeError);
      expect(() => calculateKDJ([], 9, 3, period)).toThrow(RangeError);
    }
    for (const invalid of [{ high: NaN }, { low: Infinity }, { close: NaN }, { low: 11 }, { close: 11 }]) {
      expect(() => calculateKDJ([{ ...bar(10), ...invalid }])).toThrow(RangeError);
    }
  });
});

describe('MACD', () => {
  it('matches hand-calculated EMA, DIF, DEA and doubled histogram values', () => {
    const result = calculateMACD([1, 2, 3].map((price, index) => bar(price, 100, index)), 2, 3, 2);
    expect(result.series[0]).toEqual({ timestamp: 0, dif: 0, dea: 0, histogram: 0, crossSignal: 'none' });
    expect(result.series[1].dif).toBeCloseTo(1 / 6, 12);
    expect(result.series[1].dea).toBeCloseTo(1 / 9, 12);
    expect(result.series[1].histogram).toBeCloseTo(1 / 9, 12);
    expect(result.latest?.dif).toBeCloseTo(11 / 36, 12);
    expect(result.latest?.dea).toBeCloseTo(13 / 54, 12);
    expect(result.latest?.histogram).toBeCloseTo(7 / 54, 12);
    expect(result.latest).toBe(result.series[2]);
  });

  it('identifies golden/death crosses only on the crossing bar', () => {
    const result = calculateMACD([1, 2, 3, 2, 1, 2, 3].map(price => bar(price)), 2, 3, 2);
    expect(result.series.map(point => point.crossSignal)).toEqual(['none', 'golden', 'none', 'death', 'none', 'golden', 'none']);
  });

  it('handles empty, single and constant-price histories', () => {
    expect(calculateMACD([])).toEqual({ series: [], latest: null });
    expect(calculateMACD([bar(10)]).latest?.histogram).toBe(0);
    const bars = Array.from({ length: 100 }, () => bar(10));
    expect(calculateMACD(bars).series.every(point => point.dif === 0 && point.dea === 0 && point.histogram === 0 && point.crossSignal === 'none')).toBe(true);
    expect(bars[0]).toEqual(bar(10));
  });

  it('rejects invalid periods and non-finite prices', () => {
    expect(() => calculateMACD([], 0)).toThrow(RangeError);
    expect(() => calculateMACD([], 26, 12)).toThrow(RangeError);
    expect(() => calculateMACD([], 2, 3, 1.5)).toThrow(RangeError);
    expect(() => calculateMACD([bar(NaN)])).toThrow(RangeError);
  });
});

describe('chip distribution', () => {
  it('uses cumulative volume weighting when turnover information is absent', () => {
    const bars = [bar(20, 100), bar(10, 300)];
    const result = calculateChipDistribution(bars, undefined, 2);
    expect(result.bins).toEqual([{ price: 10, weight: 0.75 }, { price: 20, weight: 0.25 }]);
    expect(result.avgCost).toBe(12.5);
    expect(result.profitRatio).toBe(0.75);
    expect(result.supportLevel).toBe(10);
    expect(result.resistanceLevel).toBe(20);
    expect(result.concentration70).toBeCloseTo(1 / 3);
    expect(result.concentration90).toBeCloseTo(1 / 3);
    expect(bars).toEqual([bar(20, 100), bar(10, 300)]);
  });

  it('decays previous chips by volume / circulating shares', () => {
    const result = calculateChipDistribution([bar(20, 100), bar(10, 10)], 100, 2);
    expect(result.bins[0].weight).toBeCloseTo(0.1);
    expect(result.bins[1].weight).toBeCloseTo(0.9);
    expect(result.avgCost).toBeCloseTo(19);
    expect(result.profitRatio).toBeCloseTo(0.1);
    expect(result.concentration70).toBe(0);
    expect(result.concentration90).toBeCloseTo(1 / 3);
  });

  it('uses explicit fractional turnover and bounds replacement at 100% of shares', () => {
    const result = calculateChipDistribution([bar(20), { ...bar(10), turnoverRate: 0.25 }], 100, 2);
    expect(result.avgCost).toBeCloseTo(17.5);
    expect(result.profitRatio).toBeCloseTo(0.25);
    expect(calculateChipDistribution([bar(20), bar(10, 200)], 100, 2).avgCost).toBe(10);
    expect(calculateChipDistribution([bar(20), { ...bar(10), turnoverRate: 0 }], 100, 2).avgCost).toBe(20);
  });

  it('distributes trades uniformly over the high/low range and normalizes weights', () => {
    const result = calculateChipDistribution([{ ...bar(15), low: 10, high: 20 }], undefined, 3);
    expect(result.bins.map(bin => bin.weight)).toEqual([0.25, 0.5, 0.25]);
    expect(result.avgCost).toBe(15);
    expect(result.profitRatio).toBe(0.75);
    expect(result.bins.reduce((sum, bin) => sum + bin.weight, 0)).toBeCloseTo(1, 12);
  });

  it('handles empty, zero volume, flat histories and a later untraded price', () => {
    expect(calculateChipDistribution([]).bins).toEqual([]);
    expect(calculateChipDistribution([bar(10, 0)]).avgCost).toBe(0);
    const flat = calculateChipDistribution([bar(10), bar(10)]);
    expect(flat.bins).toEqual([{ price: 10, weight: 1 }]);
    expect(flat.avgCost).toBe(10);
    expect(flat.profitRatio).toBe(1);
    expect(flat.concentration90).toBe(0);
    expect(flat.resistanceLevel).toBeNull();
    expect(calculateChipDistribution([bar(10), bar(5, 0)]).profitRatio).toBe(0);
  });

  it('rejects invalid inputs', () => {
    expect(() => calculateChipDistribution([bar(10)], 0)).toThrow(RangeError);
    expect(() => calculateChipDistribution([], undefined, 1)).toThrow(RangeError);
    expect(() => calculateChipDistribution([{ ...bar(10), low: 11 }])).toThrow(RangeError);
    expect(() => calculateChipDistribution([bar(10, -1)])).toThrow(RangeError);
    expect(() => calculateChipDistribution([{ ...bar(10), turnoverRate: 50 }])).toThrow(RangeError);
  });
});

describe('indicator service', () => {
  it('combines the requested timeframe and circulating shares', async () => {
    const bars = [bar(20, 100), bar(10, 10)];
    jest.mocked(getCandlesticks).mockResolvedValue(bars);
    jest.mocked(getSecurityInfo).mockResolvedValue({ symbol: 'AAPL.US', currency: 'USD', totalShares: 100, circulatingShares: 100, lotSize: 1 });
    const result = await analyzeSymbolIndicators('AAPL', 'us', '1w');
    expect(getCandlesticks).toHaveBeenCalledWith('AAPL', 'us', '1w');
    expect(result.symbol).toBe('AAPL.US');
    expect(result.macd.latest).not.toBeNull();
    expect(result.ema[20].series).toHaveLength(2);
    expect(result.ema[120].series).toHaveLength(2);
    expect(result.kdj.series).toHaveLength(2);
    expect(result.chipDistribution.avgCost).toBeCloseTo(19);
  });

  it('still analyzes bars when static share information is unavailable', async () => {
    jest.mocked(getCandlesticks).mockResolvedValue([bar(20), bar(10)]);
    jest.mocked(getSecurityInfo).mockRejectedValue(new Error('quote permission missing'));
    const result = await analyzeSymbolIndicators('AAPL', 'us', '1m');
    expect(result.chipDistribution.avgCost).toBeCloseTo(15);
  });
});
