import express from 'express';
import { Server } from 'http';
import { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import routes from '../src/api/routes';
import { config } from '../src/config';
import * as db from '../src/db/queries';
import { query, queryOne, transaction } from '../src/db/postgres';
import { User, TradingRule } from '../src/models/user';
import { AccountSnapshot } from '../src/models/position';
import { Order } from '../src/models/order';
import { checkRisk } from '../src/services/risk/engine';
import { getMarketAnalysis } from '../src/services/market-data/analysis';
import { calculateTechnicalIndicators } from '../src/services/indicators';
import { evaluateTradingRule, evaluateAllTradingRules, matchesRuleCondition, RULE_COOLDOWN_MS } from '../src/services/rules/engine';
import * as trading from '../src/services/trading/orders';
import { getBrokerAdapter } from '../src/services/broker';
import { getLatestPrice, getSecurityInfo } from '../src/services/market-data';
import { acquireDistributedLock, releaseDistributedLock } from '../src/utils/idempotency';
import { notificationRegistry } from '../src/services/notification/registry';
import { publishTradingEvent } from '../src/services/notification/events';

jest.mock('../src/config', () => ({ config: { JWT_SECRET: 'rules-secret-at-least-32-characters', PREFERRED_BROKER: 'longbridge' } }));
jest.mock('../src/db/postgres', () => ({ query: jest.fn(), queryOne: jest.fn(), transaction: jest.fn() }));
jest.mock('../src/services/feishu/handler', () => ({ handleFeishuEvent: jest.fn() }));
jest.mock('../src/services/sl-tp/engine', () => ({ slTpEngine: { disconnectUserOrderUpdates: jest.fn() } }));
jest.mock('../src/services/notification/registry', () => ({ notificationRegistry: { dispatch: jest.fn() } }));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
jest.mock('../src/services/market-data/analysis', () => ({ getMarketAnalysis: jest.fn() }));
jest.mock('../src/services/market-data', () => ({ getLatestPrice: jest.fn(), getSecurityInfo: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/utils/idempotency', () => ({ acquireDistributedLock: jest.fn(), releaseDistributedLock: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const owner = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const id = '00000000-0000-4000-8000-000000000003';
const baseUser: User = { id: owner, discordUserId: '123', discordUsername: 'owner', isActive: true,
  notificationChannels: [], riskPreference: 'balanced', dailySignalLimit: 20,
  riskAgreementSigned: true, createdAt: new Date(), updatedAt: new Date() };
const snapshot: AccountSnapshot = { broker: 'longbridge', totalAssets: 100000, availableCash: 100000,
  positions: [], totalPositionPct: 0, fetchedAt: new Date(), source: 'live' };
const baseRule: TradingRule = { id, userId: owner, name: 'Price entry', symbol: 'AAPL.US', market: 'us',
  conditionType: 'price_above', conditionParams: { price: 90 }, actionType: 'auto_order', direction: 'buy',
  positionPct: 5, stopLossPct: 3, takeProfitPct: 8, trailingStopPct: 2, dryRun: true, enabled: true,
  lastTriggeredAt: null, createdAt: new Date(), updatedAt: new Date() };
type Analysis = Awaited<ReturnType<typeof getMarketAnalysis>>;
function analysis(): Analysis {
  const bars = Array.from({ length: 30 }, (_, n) => ({ timestamp: n, open: 100, high: 101, low: 99, close: 100, volume: 10 }));
  return { symbol: 'AAPL.US', market: 'us', group: 'us', marketLabel: '美股', timeframe: '1d', candlesticks: bars, quote: null, changePct: null,
    ...calculateTechnicalIndicators(bars) };
}
let user: User;
let rules: TradingRule[];
let market: Analysis;
let server: Server;
let base: string;
let clock: number;
const executeOrder = jest.fn();
const actualPlaceDirectOrder = trading.placeDirectOrder;
let placeOrder: jest.SpyInstance;

const camel = (column: string) => column.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
function applyUpdate(target: object, sql: string, args: unknown[]) {
  const values = target as Record<string, unknown>;
  for (const match of sql.matchAll(/(\w+) = \$(\d+)/g)) {
    if (match[1] !== 'id' && match[1] !== 'user_id') values[camel(match[1])] = args[Number(match[2]) - 1];
  }
}
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', routes);
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
beforeEach(() => {
  jest.resetAllMocks();
  user = { ...baseUser };
  rules = [{ ...baseRule }];
  market = analysis();
  clock = Date.now();
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  placeOrder = jest.spyOn(trading, 'placeDirectOrder').mockResolvedValue({ id: 'order' } as Order);
  jest.mocked(notificationRegistry.dispatch).mockResolvedValue({});
  jest.mocked(getMarketAnalysis).mockImplementation(async () => market);
  jest.mocked(queryOne).mockImplementation(async (sql, args = []) => {
    if (sql.includes('FROM users')) return args[0] === owner ? user : args[0] === other ? { ...baseUser, id: other } : null;
    if (sql.startsWith('UPDATE users')) { applyUpdate(user, sql, args); return { ...user }; }
    if (sql.startsWith('SELECT * FROM trading_rules')) return rules.find(r => r.id === args[0] && r.userId === args[1]) ?? null;
    if (sql.includes('INSERT INTO trading_rules')) {
      const r: TradingRule = { ...baseRule, userId: args[0], name: args[1], symbol: args[2], market: args[3],
        conditionType: args[4], conditionParams: JSON.parse(args[5]), actionType: args[6], direction: args[7],
        positionPct: args[8], stopLossPct: args[9], takeProfitPct: args[10], trailingStopPct: args[11],
        dryRun: args[12], enabled: args[13], lastTriggeredAt: args[14] };
      rules.push(r); return r;
    }
    if (sql.startsWith('UPDATE trading_rules SET last_triggered_at')) {
      const r = rules.find(r => r.id === args[0] && r.userId === args[1]);
      if (!r?.enabled || (r.lastTriggeredAt && clock - r.lastTriggeredAt.getTime() < RULE_COOLDOWN_MS)) return null;
      // Simulates PostgreSQL's atomic conditional UPDATE for concurrent callers.
      r.lastTriggeredAt = new Date(clock); return { ...r };
    }
    if (sql.startsWith('UPDATE trading_rules')) {
      const r = rules.find(r => r.id === args[args.length - 2] && r.userId === args[args.length - 1]);
      if (!r) return null;
      applyUpdate(r, sql, args);
      if (typeof r.conditionParams === 'string') r.conditionParams = JSON.parse(r.conditionParams);
      return { ...r };
    }
    if (sql.startsWith('DELETE FROM trading_rules')) {
      const n = rules.findIndex(r => r.id === args[0] && r.userId === args[1]);
      return n < 0 ? null : rules.splice(n, 1)[0];
    }
    if (sql.includes('INSERT INTO signals')) return { id: 'signal', symbol: args[1], reasoning: args[6] };
    if (sql.includes('INSERT INTO signal_deliveries')) return { id: 'delivery', signalId: args[0], userId: args[1], status: args[5] };
    return null;
  });
  jest.mocked(query).mockImplementation(async (sql, args = []) => sql.includes('FROM trading_rules')
    ? rules.filter(r => r.userId === args[0]) : []);
});
afterEach(() => { jest.restoreAllMocks(); });

async function api(path: string, method = 'GET', body?: unknown, identity: string | null = owner, role = 'user') {
  const response = await fetch(`${base}${path}`, { method,
    headers: { 'Content-Type': 'application/json', ...(identity ? { Authorization: `Bearer ${jwt.sign({ userId: identity, role }, config.JWT_SECRET)}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, cache: response.headers.get('cache-control') };
}
function risk(overrides: Partial<Parameters<typeof checkRisk>[0]> = {}) {
  return checkRisk({ user, symbol: 'MSFT', market: 'us', suggestedPositionPct: 5,
    accountSnapshot: snapshot, manualPositions: [], ...overrides });
}

describe('risk limits', () => {
  it('counts distinct nonzero positions across broker and fresh manual holdings, normalizing aliases', async () => {
    user.maxOpenPositions = 2;
    const accountSnapshot = { ...snapshot, positions: [
      { symbol: 'AAPL.US', market: 'us' as const, quantity: 10, marketValue: 1000, positionPct: 1 },
      { symbol: 'EMPTY.US', market: 'us' as const, quantity: 0, marketValue: 0, positionPct: 0 },
    ] };
    const manualPositions = [{ id: 'p', userId: owner, symbol: 'US.AAPL', market: 'us' as const,
      quantity: 1, avgCost: 100, updatedAt: new Date(clock) }];
    expect((await risk({ accountSnapshot, manualPositions })).status).toBe('pass');
    manualPositions.push({ ...manualPositions[0], symbol: 'NVDA' });
    expect((await risk({ accountSnapshot, manualPositions })).status).toBe('blocked');
    expect((await risk({ symbol: 'AAPL', accountSnapshot, manualPositions })).status).toBe('pass');
    manualPositions[1].updatedAt = new Date(clock - 25 * 3600_000);
    expect((await risk({ accountSnapshot, manualPositions })).status).toBe('pass');
  });
  it('counts short holdings and distinguishes markets', async () => {
    user.maxOpenPositions = 1;
    const accountSnapshot = { ...snapshot, positions: [
      { symbol: 'AAPL', market: 'us' as const, quantity: -10, marketValue: -1000, positionPct: -1 },
    ] };
    expect((await risk({ accountSnapshot })).status).toBe('blocked');
    expect((await risk({ symbol: 'AAPL.US', accountSnapshot })).status).toBe('pass');
  });
  it('counts offsetting holdings as an open symbol and detects fresh manual holdings beside zero broker rows', async () => {
    user.maxOpenPositions = 1;
    const accountSnapshot = { ...snapshot, positions: [
      { symbol: 'AAPL.US', market: 'us' as const, quantity: -10, marketValue: -1000, positionPct: -1 },
    ] };
    const manualPositions = [{ id: 'manual', userId: owner, symbol: 'AAPL', market: 'us' as const,
      quantity: 10, avgCost: 100, updatedAt: new Date(clock) }];
    expect((await risk({ accountSnapshot, manualPositions })).status).toBe('blocked');
    accountSnapshot.positions[0].quantity = 0;
    expect((await risk({ accountSnapshot, manualPositions })).status).toBe('blocked');
  });
  it.each([undefined, -1, 0, 2.99, 3, 4])('enforces optional daily loss at the inclusive boundary (%s)', async dailyLossPct => {
    user.maxDailyLossPct = 3;
    expect((await risk({ dailyLossPct })).status).toBe(dailyLossPct != null && dailyLossPct >= 3 ? 'blocked' : 'pass');
  });
  it('uses provider daily loss when supplied and leaves unconfigured limits disabled', async () => {
    expect((await risk({ dailyLossPct: 50 })).status).toBe('pass');
    user.maxDailyLossPct = 3;
    expect((await risk({ accountSnapshot: { ...snapshot, dailyLossPct: 3 } })).status).toBe('blocked');
  });
  it('retains single-position, total exposure and cash checks alongside new limits', async () => {
    user.customSinglePositionLimit = 4;
    expect((await risk()).status).toBe('warning');
    user.customTotalPositionLimit = 0;
    expect((await risk()).status).toBe('blocked');
    user = { ...baseUser };
    expect((await risk({ accountSnapshot: { ...snapshot, availableCash: 0 } })).status).toBe('blocked');
  });
});

describe('/api/account/risk', () => {
  it('reads and updates all nine fields for the authenticated user, returning only risk settings', async () => {
    const settings = { riskPreference: 'aggressive', customSinglePositionLimit: 12, customTotalPositionLimit: 50,
      customSingleOrderLimit: 6, dailySignalLimit: 8, maxDailyLossPct: 3, defaultStopLossPct: 4,
      defaultTakeProfitPct: 10, maxOpenPositions: 5 };
    const saved = await api('/account/risk', 'PUT', settings);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ ...settings, riskLimits: { singlePositionLimit: 12, totalPositionLimit: 50, singleOrderLimit: 6 } });
    expect(saved.body).not.toHaveProperty('discordUserId');
    expect(saved.cache).toBe('no-store');
    expect((await api('/account/risk')).body).toEqual(saved.body);
    expect(queryOne).toHaveBeenCalledWith(expect.stringContaining('UPDATE users'), expect.arrayContaining([owner]));
  });
  it('supports partial updates and null resets without overwriting other settings', async () => {
    user.customSinglePositionLimit = 12;
    user.maxDailyLossPct = 3;
    const res = await api('/account/risk', 'PUT', { customSinglePositionLimit: null, maxOpenPositions: 4 });
    expect(res.body).toMatchObject({ customSinglePositionLimit: null, maxDailyLossPct: 3, maxOpenPositions: 4,
      riskLimits: { singlePositionLimit: 20 } });
  });
  it.each([{}, { riskPreference: 'reckless' }, { customSinglePositionLimit: -1 }, { customTotalPositionLimit: 101 },
    { customSingleOrderLimit: '5' }, { dailySignalLimit: 1.5 }, { dailySignalLimit: -1 }, { maxDailyLossPct: 0 },
    { defaultStopLossPct: 100 }, { defaultTakeProfitPct: -1 }, { maxOpenPositions: 0 }, { maxOpenPositions: 1.5 },
    { userId: other }, { lastTriggeredAt: new Date() }])('rejects invalid/extra fields %j', async body => {
    expect((await api('/account/risk', 'PUT', body)).status).toBe(400);
    expect(queryOne).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE users'), expect.anything());
  });
  it.each(['GET', 'PUT'])('requires active trading authentication for %s', async method => {
    expect((await api('/account/risk', method, method === 'PUT' ? { maxOpenPositions: 4 } : undefined, null)).status).toBe(401);
    user.isActive = false;
    expect((await api('/account/risk', method)).status).toBe(401);
  });
});

describe('all rule conditions', () => {
  it.each([
    ['macd_golden_cross', {}, true], ['macd_death_cross', {}, false],
    ['rsi_oversold', {}, true], ['rsi_overbought', {}, false],
    ['price_above', { price: 99 }, true], ['price_below', { price: 101 }, true],
    ['tech_score_above', { threshold: 79 }, true], ['boll_lower_touch', {}, true], ['boll_upper_touch', {}, false],
  ])('evaluates %s against the shared daily analysis', async (conditionType, conditionParams, expected) => {
    market.macd.latest!.crossSignal = 'golden';
    market.rsi.latest!.value = 30;
    market.technicalSignal.score = 80;
    market.bollinger.latest!.lower = 100;
    market.bollinger.latest!.upper = 110;
    rules[0] = { ...baseRule, conditionType: conditionType as string, conditionParams: conditionParams as Record<string, unknown> };
    const result = await evaluateTradingRule(owner, id);
    expect(result.matched).toBe(expected);
    expect(result.status).toBe(expected ? 'signal_created' : 'not_matched');
    expect(getMarketAnalysis).toHaveBeenCalledWith('AAPL.US', 'us', '1d');
    if (!expected) expect(rules[0].lastTriggeredAt).toBeNull();
  });
  it('handles opposite crosses, overbought RSI, upper band touch and custom thresholds', () => {
    market.macd.latest!.crossSignal = 'death';
    market.rsi.latest!.value = 70;
    market.bollinger.latest!.upper = 100;
    for (const conditionType of ['macd_death_cross', 'rsi_overbought', 'boll_upper_touch']) {
      expect(matchesRuleCondition({ conditionType, conditionParams: {} }, market)).toBe(true);
    }
    expect(matchesRuleCondition({ conditionType: 'rsi_oversold', conditionParams: { threshold: 75 } }, market)).toBe(true);
    expect(matchesRuleCondition({ conditionType: 'rsi_overbought', conditionParams: { threshold: 75 } }, market)).toBe(false);
    expect(matchesRuleCondition({ conditionType: 'tech_score_above', conditionParams: { score: 40 } }, market)).toBe(true);
  });
  it('uses strict above/below comparisons, handles absent data and unknown conditions', () => {
    for (const conditionType of ['price_above', 'price_below', 'tech_score_above']) {
      expect(matchesRuleCondition({ conditionType, conditionParams: { threshold: conditionType === 'tech_score_above' ? 50 : 100 } }, market)).toBe(false);
    }
    const empty = { ...market, candlesticks: [], macd: { latest: null, series: [] }, rsi: { latest: null, series: [] },
      bollinger: { latest: null, series: [] } };
    for (const conditionType of ['macd_golden_cross', 'macd_death_cross', 'rsi_oversold', 'rsi_overbought',
      'price_above', 'price_below', 'tech_score_above', 'boll_lower_touch', 'boll_upper_touch', 'unknown']) {
      expect(matchesRuleCondition({ conditionType, conditionParams: { threshold: 1 } }, empty)).toBe(false);
    }
  });
  it('prefers the quote for price comparisons, while bands use the daily close', () => {
    market.quote = { price: 120 } as NonNullable<Analysis['quote']>;
    expect(matchesRuleCondition({ conditionType: 'price_above', conditionParams: { price: 110 } }, market)).toBe(true);
    market.bollinger.latest!.upper = 110;
    expect(matchesRuleCondition({ conditionType: 'boll_upper_touch', conditionParams: {} }, market)).toBe(false);
  });
});

describe('rule actions and cooldown', () => {
  it.each([[true, 'auto_order'], [true, 'signal_only'], [false, 'signal_only']])('creates informational alerts for dryRun=%s action=%s', async (dryRun, actionType) => {
    rules[0] = { ...baseRule, dryRun: dryRun as boolean, actionType: actionType as string };
    expect(await evaluateTradingRule(owner, id)).toMatchObject({ matched: true, status: 'signal_created', signalId: 'signal' });
    expect(placeOrder).not.toHaveBeenCalled();
    expect(queryOne).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO signal_deliveries'),
      ['signal', owner, expect.any(String), '{}', expect.any(Date), 'ignored']);
    expect(publishTradingEvent).toHaveBeenCalledWith('signal', expect.objectContaining({ ruleId: id, dryRun }), owner);
    expect(notificationRegistry.dispatch).toHaveBeenCalledWith(user, expect.objectContaining({ eventType: 'signal' }));
  });
  it.each(['buy', 'sell'] as const)('delegates live %s orders with risk and all protection parameters', async direction => {
    rules[0] = { ...baseRule, dryRun: false, direction };
    expect(await evaluateTradingRule(owner, id)).toMatchObject({ matched: true, status: 'order_placed', orderId: 'order' });
    expect(placeOrder).toHaveBeenCalledWith(owner, { symbol: 'AAPL.US', market: 'us', direction, positionPct: 5,
      stopLossPct: 3, takeProfitPct: 8, trailingStopPct: 2 });
    expect(queryOne).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO signals'), expect.anything());
  });
  it('uses numeric PostgreSQL decimals and user default SL/TP when omitted', async () => {
    user.defaultStopLossPct = '4.50' as unknown as number;
    user.defaultTakeProfitPct = 9;
    rules[0] = { ...baseRule, dryRun: false, positionPct: '5.00' as unknown as number, stopLossPct: null, takeProfitPct: null };
    await evaluateTradingRule(owner, id);
    expect(placeOrder).toHaveBeenCalledWith(owner, expect.objectContaining({ positionPct: 5, stopLossPct: 4.5, takeProfitPct: 9 }));
  });
  it('prevents repeated and concurrent matches, permitting another trigger at exactly 15 minutes', async () => {
    const results = await Promise.all([evaluateTradingRule(owner, id), evaluateTradingRule(owner, id)]);
    expect(results.filter(r => r.status === 'signal_created')).toHaveLength(1);
    expect(notificationRegistry.dispatch).toHaveBeenCalledTimes(1);
    expect((await evaluateTradingRule(owner, id)).status).toBe('cooldown');
    clock += RULE_COOLDOWN_MS - 1;
    expect((await evaluateTradingRule(owner, id)).status).toBe('cooldown');
    clock += 1;
    expect((await evaluateTradingRule(owner, id)).status).toBe('signal_created');
    expect(queryOne).toHaveBeenCalledWith(expect.stringMatching(/UPDATE trading_rules[\s\S]*INTERVAL '15 minutes'[\s\S]*IS NOT DISTINCT FROM/), expect.any(Array));
  });
  it('does not evaluate disabled rules or place orders when a conditional claim is lost', async () => {
    rules[0].enabled = false;
    expect((await evaluateTradingRule(owner, id)).status).toBe('disabled');
    expect(getMarketAnalysis).not.toHaveBeenCalled();
    rules[0].enabled = true;
    jest.spyOn(db, 'claimTradingRule').mockResolvedValue(null);
    expect((await evaluateTradingRule(owner, id)).status).toBe('changed');
    expect(placeOrder).not.toHaveBeenCalled();
    expect(notificationRegistry.dispatch).not.toHaveBeenCalled();
  });
  it('retains cooldown after an ambiguous order failure', async () => {
    rules[0].dryRun = false;
    placeOrder.mockRejectedValue(new trading.TradeError(502, 'Broker unavailable'));
    await expect(evaluateTradingRule(owner, id)).rejects.toMatchObject({ status: 502 });
    expect((await evaluateTradingRule(owner, id)).status).toBe('cooldown');
    expect(placeOrder).toHaveBeenCalledTimes(1);
  });
  it.each(['positions', 'daily_loss', 'warning'])('blocks live rule orders through the actual RiskEngine (%s)', async constraint => {
    rules[0].dryRun = false;
    user.maxOpenPositions = constraint === 'positions' ? 1 : null;
    user.maxDailyLossPct = constraint === 'daily_loss' ? 3 : null;
    if (constraint === 'warning') user.customSinglePositionLimit = 1;
    placeOrder.mockImplementation(actualPlaceDirectOrder);
    jest.mocked(transaction).mockImplementation(async fn => fn({ query: jest.fn() } as unknown as Parameters<Parameters<typeof transaction>[0]>[0]));
    jest.mocked(acquireDistributedLock).mockResolvedValue(true);
    jest.mocked(releaseDistributedLock).mockResolvedValue(undefined);
    jest.mocked(getLatestPrice).mockResolvedValue(100);
    jest.mocked(getSecurityInfo).mockResolvedValue(null);
    const account = { ...snapshot, dailyLossPct: 3, positions: constraint === 'positions' ? [
      { symbol: 'MSFT.US', market: 'us' as const, quantity: 10, marketValue: 1000, positionPct: 1 },
    ] : [] };
    jest.mocked(getBrokerAdapter).mockReturnValue({ broker: 'longbridge',
      getAccountSnapshotForOrder: jest.fn(async () => account), executeOrder } as unknown as ReturnType<typeof getBrokerAdapter>);
    expect((await api(`/rules/${id}/evaluate`, 'POST')).status).toBe(409);
    expect(executeOrder).not.toHaveBeenCalled();
    expect(rules[0].lastTriggeredAt).not.toBeNull();
  });
  it('evaluate-all continues after individual failures and only loads the owner rules', async () => {
    rules[0].dryRun = false;
    rules.push({ ...baseRule, id: other }, { ...baseRule, id: owner, userId: other });
    placeOrder.mockRejectedValueOnce(new trading.TradeError(409, 'Risk check requires attention'));
    expect(await evaluateAllTradingRules(owner)).toEqual([
      expect.objectContaining({ ruleId: id, status: 'failed' }), expect.objectContaining({ ruleId: other, status: 'signal_created' }),
    ]);
  });
});

describe('/api/rules validation, ownership and authentication', () => {
  it('creates, lists, reads, partially updates, evaluates and deletes an owned rule', async () => {
    rules = [];
    const created = await api('/rules', 'POST', { name: 'Dip', symbol: 'aapl', market: 'us', conditionType: 'rsi_oversold' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ userId: owner, symbol: 'AAPL.US', dryRun: true, actionType: 'signal_only', positionPct: 10 });
    expect((await api('/rules')).body).toHaveLength(1);
    expect((await api(`/rules/${id}`)).body.name).toBe('Dip');
    const updated = await api(`/rules/${id}`, 'PUT', { name: 'Updated', conditionType: 'price_above', conditionParams: { threshold: 90 } });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ name: 'Updated', dryRun: true, actionType: 'signal_only', conditionParams: { threshold: 90 } });
    expect((await api(`/rules/${id}/evaluate`, 'POST')).body.status).toBe('signal_created');
    expect((await api('/rules/evaluate-all', 'POST')).body.results[0].status).toBe('cooldown');
    expect((await api(`/rules/${id}`, 'DELETE')).status).toBe(204);
    expect((await api(`/rules/${id}`)).status).toBe(404);
  });
  it.each([
    { conditionType: 'unknown' }, { actionType: 'transfer' }, { market: 'index' }, { symbol: '700.HK' },
    { positionPct: 0 }, { stopLossPct: 100 }, { trailingStopPct: -1 }, { dryRun: 'false' },
    { conditionType: 'price_above', conditionParams: {} }, { conditionParams: { price: -1 } },
    { conditionParams: { threshold: 90, price: 90 } }, { conditionType: 'rsi_oversold', conditionParams: { threshold: 101 } },
    { conditionType: 'macd_golden_cross', conditionParams: { threshold: 1 } },
    { userId: other }, { lastTriggeredAt: new Date() },
  ])('rejects invalid creation %j', async patch => {
    const body = { name: baseRule.name, symbol: baseRule.symbol, market: baseRule.market,
      conditionType: baseRule.conditionType, conditionParams: baseRule.conditionParams, ...patch };
    expect((await api('/rules', 'POST', body)).status).toBe(400);
  });
  it('validates the merged update and rejects attempts to reset cooldown', async () => {
    expect((await api(`/rules/${id}`, 'PUT', { conditionType: 'macd_golden_cross' })).status).toBe(400);
    expect((await api(`/rules/${id}`, 'PUT', { lastTriggeredAt: null })).status).toBe(400);
    expect((await api(`/rules/${id}`, 'PUT', {})).status).toBe(400);
    expect((await api('/rules/not-a-uuid/evaluate', 'POST')).status).toBe(400);
  });
  it.each(['user', 'admin'])('keeps another user\'s resources inaccessible even to %s tokens', async role => {
    expect((await api('/rules', 'GET', undefined, other, role)).body).toEqual([]);
    for (const [suffix, method, body] of [['', 'GET', undefined], ['', 'PUT', { name: 'stolen' }],
      ['', 'DELETE', undefined], ['/evaluate', 'POST', undefined]] as const) {
      expect((await api(`/rules/${id}${suffix}`, method, body, other, role)).status).toBe(404);
    }
    expect((await api('/rules/evaluate-all', 'POST', undefined, other, role)).body.results).toEqual([]);
    expect(placeOrder).not.toHaveBeenCalled();
    expect(getMarketAnalysis).not.toHaveBeenCalled();
  });
  it.each([['', 'GET'], ['', 'POST'], [`/${id}`, 'GET'], [`/${id}`, 'PUT'], [`/${id}`, 'DELETE'],
    [`/${id}/evaluate`, 'POST'], ['/evaluate-all', 'POST']])('requires auth on %s %s', async (suffix, method) => {
    expect((await api(`/rules${suffix}`, method, undefined, null)).status).toBe(401);
    user.isActive = false;
    expect((await api(`/rules${suffix}`, method)).status).toBe(401);
  });
});
