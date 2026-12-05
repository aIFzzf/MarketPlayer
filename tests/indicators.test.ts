import { calculateMACD } from '../src/services/indicators/macd';
import { calculateChipDistribution } from '../src/services/indicators/chip-distribution';
import { analyzeSymbolIndicators } from '../src/services/indicators';
import { Candlestick, getCandlesticks, getSecurityInfo } from '../src/services/market-data';

jest.mock('../src/services/market-data', () => ({
  getCandlesticks: jest.fn(), getSecurityInfo: jest.fn(),
  normalizeSymbol: (symbol: string) => `${symbol}.US`,
}));
jest.mock('../src/utils/logger', () => ({ logger: { warn: jest.fn() } }));

function bar(close: number, volume = 100, timestamp = 1): Candlestick {
  return { timestamp, open: close, high: close, low: close, close, volume };
}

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
    expect(result.chipDistribution.avgCost).toBeCloseTo(19);
  });

  it('still analyzes bars when static share information is unavailable', async () => {
    jest.mocked(getCandlesticks).mockResolvedValue([bar(20), bar(10)]);
    jest.mocked(getSecurityInfo).mockRejectedValue(new Error('quote permission missing'));
    const result = await analyzeSymbolIndicators('AAPL', 'us', '1m');
    expect(result.chipDistribution.avgCost).toBeCloseTo(15);
  });
});
