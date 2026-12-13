import express, { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import { Server } from 'http';
import tradeRouter from '../src/api/routes/trade';
import { config } from '../src/config';
import { getUserById } from '../src/db/queries';
import { redisClient } from '../src/db/redis';
import { query } from '../src/db/postgres';
import { AIProviderFactory } from '../src/services/ai/base';
import { calculateRSI, calculateMA, calculateBollingerBands, calculateTechnicalIndicators, scoreSymbolTechnicals } from '../src/services/indicators';
import { Candlestick, getCandlesticks, getQuote, getSecurityInfo } from '../src/services/market-data';
import { getMarketAnalysis } from '../src/services/market-data/analysis';
import { User } from '../src/models/user';

jest.mock('../src/config', () => ({ config: {
  JWT_SECRET: 'stock-analysis-secret-at-least-32-characters', AI_PROVIDER: 'anthropic', AI_API_KEY: '', AI_DAILY_CALL_LIMIT: 100,
} }));
jest.mock('../src/db/queries', () => ({ getUserById: jest.fn() }));
jest.mock('../src/db/postgres', () => ({ query: jest.fn() }));
jest.mock('../src/db/redis', () => ({ redisClient: { get: jest.fn(), incr: jest.fn(), expire: jest.fn() } }));
jest.mock('../src/services/market-data', () => ({
  normalizeSymbol: jest.requireActual('../src/services/market-data/symbol').normalizeSymbol,
  getCandlesticks: jest.fn(), getQuote: jest.fn(), getSecurityInfo: jest.fn(),
}));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/trading', () => ({ TradeError: class extends Error {
  constructor(public status: number, message: string) { super(message); }
} }));
jest.mock('../src/services/ai/base', () => ({ AIProviderFactory: { create: jest.fn() } }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const bar = (close: number, index = 0): Candlestick => ({ timestamp: 1_700_000_000 + index * 86400, open: close, high: close, low: close, close, volume: 100 });
const history = (prices: number[]) => prices.map(bar);
const trend = (direction: number) => history(Array.from({ length: 140 }, (_, i) => 200 + direction * i));
const signal = (bars: Candlestick[]) => calculateTechnicalIndicators(bars).technicalSignal;

describe('RSI with Wilder smoothing', () => {
  it('seeds with period changes and matches subsequent hand-calculated Wilder values', () => {
    const bars = history([1, 2, 1, 3, 2, 4]);
    const result = calculateRSI(bars, 3);
    expect(result.series.map(point => point.timestamp)).toEqual(bars.slice(3).map(point => point.timestamp));
    expect(result.series[0].value).toBeCloseTo(75, 10);
    expect(result.series[1].value).toBeCloseTo(600 / 11, 10);
    expect(result.series[2].value).toBeCloseTo(75, 10);
    expect(result.latest).toBe(result.series[2]);
    expect(result.latest?.zone).toBe('overbought');
  });

  it('handles warm-up, flat prices, and one-sided moves without NaN', () => {
    expect(calculateRSI([])).toEqual({ series: [], latest: null });
    expect(calculateRSI(history(Array(14).fill(10))).latest).toBeNull();
    expect(calculateRSI(history(Array(15).fill(10))).latest).toMatchObject({ value: 50, zone: 'neutral' });
    expect(calculateRSI(trend(1)).latest).toMatchObject({ value: 100, zone: 'overbought' });
    expect(calculateRSI(trend(-1)).latest).toMatchObject({ value: 0, zone: 'oversold' });
    expect(calculateRSI(history([1, 2]), 1).latest?.value).toBe(100);
  });

  it('uses inclusive 30/70 zone boundaries and rejects invalid arguments', () => {
    expect(calculateRSI(history([100, 103, 96]), 2).latest).toMatchObject({ value: 30, zone: 'oversold' });
    expect(calculateRSI(history([100, 107, 104]), 2).latest).toMatchObject({ value: 70, zone: 'overbought' });
    for (const period of [0, -1, 1.5, NaN, Infinity]) expect(() => calculateRSI([], period)).toThrow(RangeError);
    expect(() => calculateRSI(history([NaN]))).toThrow(RangeError);
  });
});

describe('simple MA and Bollinger math', () => {
  it('returns complete rolling windows for every requested period', () => {
    const bars = history([1, 2, 3, 4]);
    const result = calculateMA(bars, [2, 3, 5]);
    expect(result[2].series.map(point => point.value)).toEqual([1.5, 2.5, 3.5]);
    expect(result[3].series.map(point => point.value)).toEqual([2, 3]);
    expect(result[3].latest).toEqual({ timestamp: bars[3].timestamp, value: 3 });
    expect(result[5]).toEqual({ series: [], latest: null });
    const defaults = calculateMA(history(Array.from({ length: 120 }, (_, i) => i + 1)));
    expect(Object.keys(defaults)).toEqual(['20', '60', '120']);
    expect(defaults[20].latest?.value).toBe(110.5);
    expect(defaults[60].latest?.value).toBe(90.5);
    expect(defaults[120].latest?.value).toBe(60.5);
  });

  it('uses population deviation, handles zero-width bands, and leaves inputs unchanged', () => {
    const bars = history([1, 2, 3, 4]);
    const snapshot = structuredClone(bars);
    const result = calculateBollingerBands(bars, 3, 2);
    expect(result.series).toHaveLength(2);
    expect(result.latest?.middle).toBe(3);
    expect(result.latest?.upper).toBeCloseTo(3 + 2 * Math.sqrt(2 / 3), 12);
    expect(result.latest?.lower).toBeCloseTo(3 - 2 * Math.sqrt(2 / 3), 12);
    expect(calculateBollingerBands(history([10, 10, 10]), 3).latest).toMatchObject({ lower: 10, middle: 10, upper: 10 });
    expect(calculateBollingerBands(bars, 3, 0).latest).toMatchObject({ lower: 3, middle: 3, upper: 3 });
    expect(calculateBollingerBands(bars, 1).latest).toMatchObject({ lower: 4, middle: 4, upper: 4 });
    expect(calculateBollingerBands([])).toEqual({ series: [], latest: null });
    expect(calculateBollingerBands(bars).latest).toBeNull();
    expect(bars).toEqual(snapshot);
  });

  it('rejects invalid periods, multipliers and non-finite closes', () => {
    for (const period of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => calculateMA([], [period])).toThrow(RangeError);
      expect(() => calculateBollingerBands([], period)).toThrow(RangeError);
    }
    for (const multiplier of [-1, NaN, Infinity]) expect(() => calculateBollingerBands([], 20, multiplier)).toThrow(RangeError);
    expect(() => calculateMA(history([Infinity]))).toThrow(RangeError);
    expect(() => calculateBollingerBands(history([NaN]))).toThrow(RangeError);
  });
});

describe('composite technical scorer', () => {
  it.each([1, -1])('produces directional signals, risk levels and chart markers for trend %s', direction => {
    const bars = trend(direction);
    const snapshot = structuredClone(bars);
    const result = signal(bars);
    const buy = direction === 1;
    expect(result.action).toBe(buy ? 'buy' : 'sell');
    expect(result.bias).toBe(buy ? 'bullish' : 'bearish');
    expect(result.score).toBe(buy ? 81 : 19);
    expect(result.confidence).toBe(63);
    expect(result.reasons).toHaveLength(5);
    expect(result.suggestedEntryPrice).toBe(bars.at(-1)!.close);
    expect((result.suggestedEntryPrice! - result.suggestedStopLossPrice!) * direction).toBeGreaterThan(0);
    expect((result.suggestedTakeProfitPrice! - result.suggestedEntryPrice!) * direction).toBeGreaterThan(0);
    expect(Math.abs(result.suggestedStopLossPrice! / result.suggestedEntryPrice! - 1) * 100).toBeCloseTo(result.stopLossPct!);
    expect(result.takeProfitPct).toBe(result.stopLossPct! * 2);
    expect(result.chartMarkers.at(-1)).toMatchObject({ timestamp: bars.at(-1)!.timestamp, price: bars.at(-1)!.close,
      action: buy ? 'buy' : 'sell', source: 'composite', shape: buy ? 'arrowUp' : 'arrowDown', position: buy ? 'belowBar' : 'aboveBar' });
    expect(bars).toEqual(snapshot);
  });

  it('includes mature MACD crossing markers on actual bars', () => {
    const bars = history([...Array.from({ length: 60 }, (_, i) => 100 + i),
      ...Array.from({ length: 40 }, (_, i) => 160 - i), ...Array.from({ length: 40 }, (_, i) => 120 + i)]);
    const markers = signal(bars).chartMarkers.filter(marker => marker.source === 'macd');
    expect(markers.map(marker => marker.action)).toEqual(['sell', 'buy']);
    for (const marker of markers) expect(marker.price).toBe(bars.find(bar => bar.timestamp === marker.timestamp)!.close);
    expect(markers[0].timestamp).toBeLessThan(markers[1].timestamp);
  });

  it('holds on flat, empty, short, or non-positive-price histories', () => {
    for (const bars of [[], history([10]), history(Array(140).fill(10)), history([-10, -11])]) {
      const result = signal(bars);
      expect(result).toMatchObject({ score: 50, bias: 'neutral', action: 'hold', confidence: 0,
        suggestedEntryPrice: null, suggestedStopLossPrice: null, suggestedTakeProfitPrice: null, stopLossPct: null, takeProfitPct: null });
      expect(result.chartMarkers).toEqual([]);
    }
  });

  it('does not inflate missing components and keeps scores/confidence bounded', () => {
    const bars = trend(1);
    const indicators = calculateTechnicalIndicators(bars);
    const result = scoreSymbolTechnicals({ bars, ...indicators,
      macd: { series: [], latest: null }, rsi: { series: [], latest: null }, ma: {}, bollinger: { series: [], latest: null } });
    expect(result).toMatchObject({ score: 60, confidence: 20, action: 'hold' });
    for (const prices of [trend(1), trend(-1), history(Array(140).fill(10))]) {
      const scored = signal(prices);
      expect(scored.score).toBeGreaterThanOrEqual(0);
      expect(scored.score).toBeLessThanOrEqual(100);
      expect(scored.confidence).toBeGreaterThanOrEqual(0);
      expect(scored.confidence).toBeLessThanOrEqual(100);
    }
  });
});

describe('POST /api/market/analyze', () => {
  const owner = '00000000-0000-4000-8000-000000000001';
  const token = jwt.sign({ userId: owner }, config.JWT_SECRET);
  const sendMessage = jest.fn();
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', tradeRouter);
    app.use((_err: unknown, _req: Request, res: Response, _next: NextFunction) => { res.status(500).json({ error: 'Internal server error' }); });
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  beforeEach(() => {
    jest.resetAllMocks();
    config.AI_API_KEY = '';
    config.ANTHROPIC_API_KEY = undefined;
    config.AI_PROVIDER = 'anthropic';
    config.AI_API_BASE_URL = undefined;
    jest.mocked(getUserById).mockResolvedValue({ id: owner, isActive: true } as User);
    jest.mocked(getCandlesticks).mockResolvedValue(trend(1));
    jest.mocked(getQuote).mockResolvedValue(null);
    jest.mocked(getSecurityInfo).mockResolvedValue(null);
    jest.mocked(redisClient.get).mockResolvedValue(null);
    jest.mocked(query).mockResolvedValue([]);
    jest.mocked(AIProviderFactory.create).mockReturnValue({ sendMessage, getProviderName: () => 'test', estimateCost: () => 0 });
    sendMessage.mockResolvedValue({ content: 'Trend is bullish with overbought RSI risk.', model: 'test', usage: { inputTokens: 10, outputTokens: 20 } });
  });

  async function analyze(body: unknown = { symbol: 'AAPL', market: 'us' }, auth: string | null = token) {
    const response = await fetch(`${base}/market/analyze`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, headers: response.headers,
      body: await response.json() as Awaited<ReturnType<typeof getMarketAnalysis>> & { aiSynthesis: { status: string; reason?: string; summary?: string; model?: string } } };
  }

  it('archives explicit analyses under the authenticated owner and handles storage outages', async () => {
    jest.mocked(query).mockResolvedValueOnce([{ id: 'archived' }]);
    expect((await analyze()).body).toMatchObject({ decisionId: 'archived' });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO technical_decisions'),
      [owner, 'AAPL.US', 'us', '1d', 'buy', expect.stringContaining('composite-v1')]);
    jest.mocked(query).mockRejectedValueOnce(new Error('storage error'));
    expect((await analyze()).body).toMatchObject({ decisionId: null, technicalSignal: { action: 'buy' } });
  });

  it('returns full technical analysis with daily defaults and skips AI unless requested', async () => {
    const result = await analyze();
    expect(result.status).toBe(200);
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(result.body).toEqual({ ...await getMarketAnalysis('AAPL.US', 'us', '1d'), aiSynthesis: { status: 'skipped', reason: 'not_requested' } });
    expect(result.body.technicalSignal.action).toBe('buy');
    expect(result.body.rsi.latest).not.toBeNull();
    expect(result.body.ma[120].latest).not.toBeNull();
    expect(result.body.bollinger.latest).not.toBeNull();
    expect(getCandlesticks).toHaveBeenCalledWith('AAPL.US', 'us', '1d');
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it.each(['1w', '1m'] as const)('accepts timeframe %s and tolerates unavailable optional data', async timeframe => {
    jest.mocked(getQuote).mockRejectedValue(new Error('offline'));
    jest.mocked(getSecurityInfo).mockRejectedValue(new Error('offline'));
    const result = await analyze({ symbol: 'US.AAPL', market: 'us', timeframe });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ symbol: 'AAPL.US', timeframe, quote: null, changePct: null, technicalSignal: { action: 'buy' } });
    expect(getCandlesticks).toHaveBeenCalledWith('AAPL.US', 'us', timeframe);
  });

  it.each([
    {}, { symbol: '', market: 'us' }, { symbol: 'AAPL' }, { symbol: 'AAPL', market: 'invalid' },
    { symbol: 'AAPL', market: 'us', timeframe: '1h' }, { symbol: 'AAPL', market: 'us', includeAi: 'true' },
    { symbol: 'AAPL', market: 'us', extra: true }, { symbol: 'BTC', market: 'hk' },
  ])('rejects invalid body %j before fetching data', async body => {
    expect((await analyze(body)).status).toBe(400);
    expect(getCandlesticks).not.toHaveBeenCalled();
  });

  it('requires valid authentication and an active user', async () => {
    expect((await analyze(undefined, null)).status).toBe(401);
    expect((await analyze(undefined, 'invalid')).status).toBe(401);
    jest.mocked(getUserById).mockResolvedValue(null);
    expect((await analyze()).status).toBe(401);
    expect(getCandlesticks).not.toHaveBeenCalled();
  });

  it('annotates unconfigured AI without contacting a provider', async () => {
    const result = await analyze({ symbol: 'AAPL', market: 'us', includeAi: true });
    expect(result.status).toBe(200);
    expect(result.body.aiSynthesis).toEqual({ status: 'skipped', reason: 'provider_unconfigured' });
    expect(result.body.technicalSignal.action).toBe('buy');
    expect(sendMessage).not.toHaveBeenCalled();
    expect(redisClient.incr).not.toHaveBeenCalled();
  });

  it('includes optional AI commentary without altering the technical signal', async () => {
    config.AI_API_KEY = 'test-key';
    const result = await analyze({ symbol: 'AAPL', market: 'us', includeAi: true });
    expect(result.status).toBe(200);
    expect(result.body.aiSynthesis).toEqual({ status: 'completed', summary: 'Trend is bullish with overbought RSI risk.', model: 'test' });
    expect(result.body.technicalSignal).toEqual(signal(trend(1)));
    expect(sendMessage).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ timeoutMs: 10_000 }));
    expect(sendMessage.mock.calls[0][0][0].content).toContain('"rsi"');
    expect(query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO ai_cost_logs'), expect.arrayContaining(['stock_analysis']));
  });

  it('preserves technical results on provider failure without leaking its error', async () => {
    config.AI_API_KEY = 'test-key';
    sendMessage.mockRejectedValue(new Error('Secret provider detail'));
    const result = await analyze({ symbol: 'AAPL', market: 'us', includeAi: true });
    expect(result.status).toBe(200);
    expect(result.body.aiSynthesis).toEqual({ status: 'failed', reason: 'provider_unavailable' });
    expect(result.body.technicalSignal.action).toBe('buy');
    expect(JSON.stringify(result.body)).not.toContain('Secret provider detail');
  });

  it('preserves technical results when AI quota is exhausted or the response is empty', async () => {
    config.AI_API_KEY = 'test-key';
    jest.mocked(redisClient.get).mockResolvedValue('100');
    expect((await analyze({ symbol: 'AAPL', market: 'us', includeAi: true })).body.aiSynthesis.status).toBe('failed');
    expect(sendMessage).not.toHaveBeenCalled();
    jest.mocked(redisClient.get).mockResolvedValue(null);
    sendMessage.mockResolvedValue({ content: ' ', model: 'test', usage: { inputTokens: 1, outputTokens: 1 } });
    expect((await analyze({ symbol: 'AAPL', market: 'us', includeAi: true })).body.aiSynthesis.status).toBe('failed');
  });

  it('returns neutral analysis on empty data and does not ask AI to invent a result', async () => {
    config.AI_API_KEY = 'test-key';
    jest.mocked(getCandlesticks).mockResolvedValue([]);
    const result = await analyze({ symbol: 'AAPL', market: 'us', includeAi: true });
    expect(result.status).toBe(200);
    expect(result.body.technicalSignal).toMatchObject({ action: 'hold', score: 50 });
    expect(result.body.aiSynthesis).toEqual({ status: 'skipped', reason: 'insufficient_history' });
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
