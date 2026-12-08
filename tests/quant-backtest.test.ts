import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import routes from '../src/api/routes';
import { config } from '../src/config';
import { getUserById } from '../src/db/queries';
import { User } from '../src/models/user';
import { Candlestick, getCandlesticks } from '../src/services/market-data';
import { calculateEMA } from '../src/services/indicators/ema';
import { calculateKDJ } from '../src/services/indicators/kdj';
import { calculateMACD } from '../src/services/indicators/macd';
import { calculateRSI } from '../src/services/indicators/rsi';
import { calculateBollingerBands } from '../src/services/indicators/ma-boll';
import {
  BacktestRequest, backtestCandlesticks, backtestRequestSchema, calculateBacktestIndicators,
  evaluateCondition, evaluateStrategy, quantConditionSchema, runBacktest,
} from '../src/services/quant/backtest';

jest.mock('../src/config', () => ({ config: { JWT_SECRET: 'quant-test-secret-at-least-32-characters' } }));
jest.mock('../src/db/queries', () => ({ getUserById: jest.fn(), getUserByDiscordId: jest.fn() }));
jest.mock('../src/db/postgres', () => ({ query: jest.fn(), queryOne: jest.fn() }));
jest.mock('../src/services/market-data', () => ({ getCandlesticks: jest.fn() }));
jest.mock('../src/services/feishu/handler', () => ({ handleFeishuEvent: jest.fn() }));
jest.mock('../src/services/sl-tp/engine', () => ({ slTpEngine: {} }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
// A simulation must never call into execution, even when reached through the API.
jest.mock('../src/services/trading/orders', () => ({ placeDirectOrder: jest.fn(), confirmDeliveryOrder: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));

function bars(closes: number[], step = 86400): Candlestick[] {
  return closes.map((close, index) => ({ timestamp: 1700000000 + index * step,
    open: close, high: close, low: close, close, volume: 100 }));
}
function request(overrides: Partial<BacktestRequest> = {}): BacktestRequest {
  return { symbol: 'AAPL', market: 'us', timeframe: '1d',
    strategy: { operator: 'AND', conditions: [{ type: 'rsi_range', min: 0, max: 100 }] }, ...overrides };
}
const condition = (value: unknown) => quantConditionSchema.parse(value);

beforeEach(() => { jest.clearAllMocks(); });

describe('indicator conditions and combinators', () => {
  it('uses the existing indicator implementations and aligns compact RSI/BOLL series', () => {
    const history = bars(Array.from({ length: 180 }, (_, index) => 100 + Math.sin(index / 4) * 15));
    const calculated = calculateBacktestIndicators(history);
    expect(calculated.ema).toEqual(calculateEMA(history));
    expect(calculated.kdj).toEqual(calculateKDJ(history).series);
    expect(calculated.macd).toEqual(calculateMACD(history).series);
    expect([...calculated.rsi.values()]).toEqual(calculateRSI(history).series);
    expect([...calculated.boll.values()]).toEqual(calculateBollingerBands(history).series);
  });

  it.each(['ema_cross', 'kdj_cross', 'macd_cross'] as const)('recognizes golden/death %s only at the actual cross', type => {
    const history = bars([...Array(125).fill(100), 110, 110, 10]);
    const indicators = calculateBacktestIndicators(history);
    const golden = condition({ type, direction: 'golden' });
    const death = condition({ type, direction: 'death' });
    expect(evaluateCondition(golden, 125, history, indicators)).toBe(true);
    expect(evaluateCondition(golden, 126, history, indicators)).toBe(false);
    expect(evaluateCondition(death, 125, history, indicators)).toBe(false);
    expect(evaluateCondition(death, 127, history, indicators)).toBe(true);
    expect(evaluateCondition(golden, 127, history, indicators)).toBe(false);
    expect(evaluateCondition(golden, 0, history, indicators)).toBe(false);
  });

  it('recognizes KDJ oversold with default/custom inclusive thresholds', () => {
    const history = bars(Array.from({ length: 30 }, (_, index) => 100 - index));
    const indicators = calculateBacktestIndicators(history);
    expect(evaluateCondition(condition({ type: 'kdj_cross', direction: 'oversold' }), 29, history, indicators)).toBe(true);
    expect(evaluateCondition(condition({ type: 'kdj_cross', direction: 'oversold', threshold: 0 }), 29, history, indicators)).toBe(false);
    const point = indicators.kdj[29];
    expect(evaluateCondition(condition({ type: 'kdj_cross', direction: 'oversold', threshold: Math.max(point.k, point.d) }), 29, history, indicators)).toBe(true);
  });

  it('evaluates inclusive RSI ranges and oversold/overbought levels', () => {
    for (const [closes, mode, value] of [
      [Array(30).fill(100), 'range', 50],
      [Array.from({ length: 30 }, (_, i) => 100 - i), 'oversold', 0],
      [Array.from({ length: 30 }, (_, i) => 100 + i), 'overbought', 100],
    ] as const) {
      const history = bars([...closes]), indicators = calculateBacktestIndicators(history);
      expect(evaluateCondition(condition({ type: 'rsi_range', mode }), 29, history, indicators)).toBe(true);
      expect(evaluateCondition(condition({ type: 'rsi_range', min: value, max: value }), 29, history, indicators)).toBe(true);
      expect(evaluateCondition(condition({ type: 'rsi_range', min: value === 0 ? 1 : 0, max: value === 0 ? 100 : value - 1 }), 29, history, indicators)).toBe(false);
      expect(evaluateCondition(condition({ type: 'rsi_range', mode }), 13, history, indicators)).toBe(false);
    }
  });

  it.each(['upper', 'middle', 'lower'] as const)('compares BOLL %s and detects one-shot crossings', band => {
    const history = bars([...Array(25).fill(100), 200, 200, 1]);
    const indicators = calculateBacktestIndicators(history);
    expect(evaluateCondition(condition({ type: 'boll_breakout', band, operator: 'above' }), 25, history, indicators)).toBe(true);
    expect(evaluateCondition(condition({ type: 'boll_breakout', band, operator: 'cross_above' }), 25, history, indicators)).toBe(true);
    expect(evaluateCondition(condition({ type: 'boll_breakout', band, operator: 'cross_above' }), 26, history, indicators)).toBe(false);
    expect(evaluateCondition(condition({ type: 'boll_breakout', band, operator: 'below' }), 27, history, indicators)).toBe(true);
    expect(evaluateCondition(condition({ type: 'boll_breakout', band, operator: 'cross_below' }), 27, history, indicators)).toBe(true);
    expect(evaluateCondition(condition({ type: 'boll_breakout', band, operator: 'above' }), 18, history, indicators)).toBe(false);
  });

  it('combines conditions using AND/OR without treating empty groups as signals', () => {
    const history = bars(Array(30).fill(100)), indicators = calculateBacktestIndicators(history);
    const yes = condition({ type: 'rsi_range', min: 50, max: 50 });
    const no = condition({ type: 'rsi_range', mode: 'oversold' });
    for (const operator of ['AND', 'OR'] as const) {
      expect(evaluateStrategy({ operator, conditions: [yes, no] }, 20, history, indicators)).toBe(operator === 'OR');
      expect(evaluateStrategy({ operator, conditions: [yes, yes] }, 20, history, indicators)).toBe(true);
      expect(evaluateStrategy({ operator, conditions: [no, no] }, 20, history, indicators)).toBe(false);
      expect(evaluateStrategy({ operator, conditions: [] }, 20, history, indicators)).toBe(false);
    }
  });

  it('does not use future bars when evaluating historical signals', () => {
    const history = bars(Array.from({ length: 180 }, (_, i) => 100 + Math.sin(i / 5) * 10));
    const full = calculateBacktestIndicators(history);
    const conditions = ['ema_cross', 'kdj_cross', 'macd_cross', 'rsi_range', 'boll_breakout'].map(type => condition({ type }));
    for (let index = 120; index < 140; index++) {
      const prefix = history.slice(0, index + 1), partial = calculateBacktestIndicators(prefix);
      for (const item of conditions) expect(evaluateCondition(item, index, history, full)).toBe(evaluateCondition(item, index, prefix, partial));
    }
  });
});

describe('simulation and metrics', () => {
  it('fills at the next open, closes final exposure, and produces trades/markers with default capital', () => {
    const history = bars([...Array(16).fill(100), 120]);
    const before = JSON.stringify(history);
    const result = backtestCandlesticks(request(), history);
    expect(result).toMatchObject({ symbol: 'AAPL.US', market: 'us', timeframe: '1d', barCount: 17 });
    expect(result.trades).toEqual([{ entryTime: history[15].timestamp, exitTime: history[16].timestamp,
      entryPrice: 100, exitPrice: 120, quantity: 1000, pnl: 20000, returnPct: expect.closeTo(20), exitReason: 'end_of_data' }]);
    expect(result.markers).toEqual([
      { time: history[15].timestamp, price: 100, side: 'buy', reason: 'signal' },
      { time: history[16].timestamp, price: 120, side: 'sell', reason: 'end_of_data' },
    ]);
    expect(result.metrics).toEqual({ totalReturnPct: expect.closeTo(20), annualizedReturnPct: expect.closeTo((1.2 ** (365.25 / 16) - 1) * 100),
      maxDrawdownPct: 0, winRatePct: 100, profitFactor: null, tradeCount: 1 });
    expect(JSON.stringify(history)).toBe(before);
    const custom = backtestCandlesticks(request({ initialCapital: 25000 }), history);
    expect(custom.trades[0].quantity).toBe(250);
    expect(custom.trades[0].pnl).toBe(5000);
    expect(custom.metrics).toEqual(result.metrics);
  });

  it('uses the following open rather than the signal close', () => {
    const history = bars([...Array(15).fill(100), 200, 220]);
    expect(backtestCandlesticks(request(), history).trades[0]).toMatchObject({ entryPrice: 200, exitPrice: 220, quantity: 500 });
  });

  it.each([
    { low: 90, high: 101, stopLossPct: 5, takeProfitPct: undefined, price: 95, reason: 'stop_loss' },
    { low: 99, high: 120, stopLossPct: undefined, takeProfitPct: 10, price: 110, reason: 'take_profit' },
    { low: 90, high: 120, stopLossPct: 5, takeProfitPct: 10, price: 95, reason: 'stop_loss' },
  ])('handles intrabar protection: $reason at $price', ({ low, high, stopLossPct, takeProfitPct, price, reason }) => {
    const history = bars(Array(16).fill(100));
    history[15] = { ...history[15], low, high };
    const result = backtestCandlesticks(request({ stopLossPct, takeProfitPct }), history);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].exitPrice).toBeCloseTo(price);
    expect(result.trades[0].exitReason).toBe(reason);
    expect(result.markers[1].reason).toBe(reason);
  });

  it.each([[80, 'stop_loss'], [120, 'take_profit']] as const)('fills protection gaps at the open (%s)', (price, reason) => {
    const history = bars([...Array(16).fill(100), price]);
    const result = backtestCandlesticks(request({ stopLossPct: 5, takeProfitPct: 10 }), history);
    expect(result.trades[0]).toMatchObject({ entryPrice: 100, exitPrice: price, exitReason: reason });
  });

  it('computes compounded gains/losses, equity drawdown and exit condition fills', () => {
    const history = bars([...Array(16).fill(100), 120, 100, 90]);
    const input = request({ strategy: { operator: 'AND', conditions: [{ type: 'rsi_range' }],
      exit: { operator: 'OR', conditions: [{ type: 'rsi_range' }] } } });
    const result = backtestCandlesticks(input, history);
    expect(result.trades.map(trade => trade.pnl)).toEqual([20000, -12000]);
    expect(result.trades.map(trade => trade.exitReason)).toEqual(['signal', 'signal']);
    expect(result.metrics).toEqual({ totalReturnPct: expect.closeTo(8),
      annualizedReturnPct: expect.closeTo((1.08 ** (365.25 / 18) - 1) * 100), maxDrawdownPct: 10,
      winRatePct: 50, profitFactor: expect.closeTo(20000 / 12000), tradeCount: 2 });
    expect(result.markers).toHaveLength(4);
    const loss = backtestCandlesticks(request(), bars([...Array(16).fill(100), 90]));
    expect(loss.metrics).toMatchObject({ winRatePct: 0, profitFactor: 0, maxDrawdownPct: 10 });
  });

  it('measures unrealized drawdown from equity peaks while holding', () => {
    const result = backtestCandlesticks(request(), bars([...Array(16).fill(100), 120, 90, 110]));
    expect(result.metrics.maxDrawdownPct).toBe(25);
    expect(result.metrics.totalReturnPct).toBeCloseTo(10);
  });

  it('changes simulated entries when AND is switched to OR', () => {
    const conditions = [{ type: 'rsi_range', min: 50, max: 50 }, { type: 'rsi_range', mode: 'oversold' }] as const;
    const history = bars(Array(30).fill(100));
    expect(backtestCandlesticks(request({ strategy: { operator: 'AND', conditions: [...conditions] } }), history).metrics.tradeCount).toBe(0);
    expect(backtestCandlesticks(request({ strategy: { operator: 'OR', conditions: [...conditions] } }), history).metrics.tradeCount).toBe(1);
  });

  it.each([[], [100], Array(14).fill(100)].map(closes => ({ closes })))('returns safe zero metrics for insufficient history %#', ({ closes }) => {
    const result = backtestCandlesticks(request(), bars(closes));
    expect(result.trades).toEqual([]);
    expect(result.markers).toEqual([]);
    expect(Object.values(result.metrics).every(value => value === 0)).toBe(true);
  });

  it('waits for each indicator warm-up and does not fill a final-bar signal', () => {
    for (const [type, count] of [['ema_cross', 119], ['kdj_cross', 8], ['macd_cross', 33], ['rsi_range', 14], ['boll_breakout', 19]] as const) {
      expect(backtestCandlesticks(request({ strategy: { conditions: [{ type }] } }), bars(Array(count).fill(100))).metrics.tradeCount).toBe(0);
    }
    expect(backtestCandlesticks(request(), bars(Array(15).fill(100))).metrics.tradeCount).toBe(0);
  });

  it('handles no trades, breakeven trades, and short-period annualization overflow', () => {
    const result = backtestCandlesticks(request({ strategy: { conditions: [{ type: 'rsi_range', max: 30 }] } }), bars(Array(150).fill(100)));
    expect(Object.values(result.metrics).every(value => value === 0)).toBe(true);
    expect(backtestCandlesticks(request(), bars(Array(30).fill(100))).metrics).toMatchObject({ tradeCount: 1, profitFactor: 0, winRatePct: 0, totalReturnPct: 0 });
    const short = backtestCandlesticks(request(), bars([...Array(16).fill(100), 200], 1));
    expect(short.metrics.annualizedReturnPct).toBeNull();
    expect(JSON.parse(JSON.stringify(short))).toEqual(short);
  });

  it.each([{ close: 0 }, { open: -1 }, { high: 99 }, { low: 101 }, { close: NaN }, { timestamp: Infinity }])('rejects malformed historical bars: %p', invalid => {
    expect(() => backtestCandlesticks(request(), [{ ...bars([100])[0], ...invalid }])).toThrow(RangeError);
  });

  it('rejects duplicate or descending timestamps', () => {
    const history = bars([100, 101]);
    expect(() => backtestCandlesticks(request(), [history[0], history[0]])).toThrow(RangeError);
    expect(() => backtestCandlesticks(request(), history.reverse())).toThrow(RangeError);
  });

  it('loads historical data using the requested market and timeframe', async () => {
    jest.mocked(getCandlesticks).mockResolvedValue(bars(Array(30).fill(100)));
    const result = await runBacktest(request({ symbol: '700', market: 'hk', timeframe: '1w' }));
    expect(getCandlesticks).toHaveBeenCalledWith('700.HK', 'hk', '1w');
    expect(result).toMatchObject({ symbol: '700.HK', market: 'hk', timeframe: '1w', barCount: 30 });
  });
});

describe('request validation', () => {
  it.each([
    { initialCapital: 0 }, { initialCapital: -1 }, { initialCapital: Infinity },
    { stopLossPct: 0 }, { stopLossPct: 100 }, { takeProfitPct: -1 },
    { timeframe: '5m' }, { market: 'invalid' }, { symbol: '' }, { symbol: '700.HK' },
    { strategy: { operator: 'XOR', conditions: [{ type: 'ema_cross' }] } },
    { strategy: { conditions: [] } }, { strategy: { conditions: Array(51).fill({ type: 'ema_cross' }) } },
    { strategy: { conditions: [{ type: 'unknown' }] } },
    { strategy: { conditions: [{ type: 'rsi_range', min: 80, max: 20 }] } },
    { strategy: { conditions: [{ type: 'rsi_range', min: -1 }] } },
    { strategy: { conditions: [{ type: 'rsi_range', max: 101 }] } },
    { strategy: { conditions: [{ type: 'rsi_range', mode: 'oversold', min: 5 }] } },
    { strategy: { conditions: [{ type: 'rsi_range', threshold: 5 }] } },
    { strategy: { conditions: [{ type: 'kdj_cross', threshold: 5 }] } },
    { strategy: { conditions: [{ type: 'boll_breakout', band: 'invalid' }] } },
    { strategy: { conditions: [{ type: 'ema_cross', direction: 'invalid' }] } },
    { strategy: { conditions: [{ type: 'ema_cross' }], exit: { conditions: [] } } },
    { executeOrders: true },
  ])('rejects invalid input: %p', invalid => {
    expect(backtestRequestSchema.safeParse({ ...request(), ...invalid }).success).toBe(false);
  });
});

describe('POST /api/trade/quant/backtest', () => {
  let server: Server, base: string;
  const identity = '00000000-0000-4000-8000-000000000001';
  const token = jwt.sign({ userId: identity }, config.JWT_SECRET);
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', routes);
    await new Promise<void>((resolve, reject) => { server = app.listen(0, '127.0.0.1', resolve).once('error', reject); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/trade/quant/backtest`;
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
  beforeEach(() => {
    jest.mocked(getUserById).mockResolvedValue({ id: identity, isActive: true } as User);
    jest.mocked(getCandlesticks).mockResolvedValue(bars([...Array(16).fill(100), 120]));
  });
  async function post(body: unknown, auth: string | null = token) {
    const response = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json',
      ...(auth === null ? {} : { Authorization: `Bearer ${auth}` }) }, body: JSON.stringify(body) });
    return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
  }

  it('rejects missing/invalid/expired JWTs before fetching data', async () => {
    for (const auth of [null, 'bad-token', jwt.sign({ userId: identity }, config.JWT_SECRET, { expiresIn: -1 })]) {
      expect((await post(request(), auth)).status).toBe(401);
    }
    expect(getCandlesticks).not.toHaveBeenCalled();
  });
  it('rejects inactive and unknown trading users', async () => {
    jest.mocked(getUserById).mockResolvedValue({ id: identity, isActive: false } as User);
    expect((await post(request())).status).toBe(401);
    jest.mocked(getUserById).mockResolvedValue(null);
    expect((await post(request())).status).toBe(401);
    expect(getCandlesticks).not.toHaveBeenCalled();
  });
  it.each([{}, { initialCapital: 0 }, { strategy: { conditions: [] } }, { stopLossPct: 100 }, { symbol: '700.HK' }, { executeOrders: true }])('returns 400 with Zod details for %p', invalid => {
    return post(Object.keys(invalid).length ? { ...request(), ...invalid } : {}).then(response => {
      const body = response.body as { error: string; details: unknown[] };
      expect(response.status).toBe(400);
      expect(body.error).toBe('Invalid backtest request');
      expect(Array.isArray(body.details)).toBe(true);
      expect(body.details.length).toBeGreaterThan(0);
      expect(getCandlesticks).not.toHaveBeenCalled();
    });
  });
  it('returns 200 with metrics, trades and markers without executing orders', async () => {
    const response = await post(request({ initialCapital: 25000 }));
    expect(response.status).toBe(200);
    expect(response.cache).toBe('no-store');
    expect(response.body).toEqual(backtestCandlesticks(request({ initialCapital: 25000 }), bars([...Array(16).fill(100), 120])));
    expect(getCandlesticks).toHaveBeenCalledWith('AAPL.US', 'us', '1d');
    const execution = jest.requireMock('../src/services/trading/orders');
    expect(execution.placeDirectOrder).not.toHaveBeenCalled();
    expect(execution.confirmDeliveryOrder).not.toHaveBeenCalled();
    expect(jest.requireMock('../src/services/broker').getBrokerAdapter).not.toHaveBeenCalled();
  });
  it('handles empty data successfully and data provider failures as 500', async () => {
    jest.mocked(getCandlesticks).mockResolvedValueOnce([]);
    expect((await post(request())).body).toMatchObject({ barCount: 0, trades: [], markers: [], metrics: { tradeCount: 0 } });
    jest.mocked(getCandlesticks).mockRejectedValueOnce(new Error('provider credentials must not leak'));
    expect(await post(request())).toMatchObject({ status: 500, body: { error: 'Backtest unavailable' } });
  });
});
