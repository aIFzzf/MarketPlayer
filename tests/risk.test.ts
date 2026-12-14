import { getRiskLimits, RISK_LIMITS_BY_PREFERENCE } from '../src/models/user';
import { User } from '../src/models/user';

describe('Risk Limits', () => {
  it('should return correct limits for conservative preference', () => {
    const user: User = {
      id: '1',
      discordUserId: '123',
      discordUsername: 'test',
      notificationChannels: ['discord'],
      riskPreference: 'conservative',
      dailySignalLimit: 20,
      riskAgreementSigned: true,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const limits = getRiskLimits(user);
    expect(limits.singlePositionLimit).toBe(10);
    expect(limits.totalPositionLimit).toBe(60);
    expect(limits.singleOrderLimit).toBe(5);
  });

  it('should use custom limits when provided', () => {
    const user: User = {
      id: '1',
      discordUserId: '123',
      discordUsername: 'test',
      notificationChannels: ['discord'],
      riskPreference: 'balanced',
      customSinglePositionLimit: 15,
      customTotalPositionLimit: 70,
      customSingleOrderLimit: 8,
      dailySignalLimit: 20,
      riskAgreementSigned: true,
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const limits = getRiskLimits(user);
    expect(limits.singlePositionLimit).toBe(15);
    expect(limits.totalPositionLimit).toBe(70);
    expect(limits.singleOrderLimit).toBe(8);
  });

  it('should have all risk preferences defined', () => {
    expect(RISK_LIMITS_BY_PREFERENCE.conservative).toBeDefined();
    expect(RISK_LIMITS_BY_PREFERENCE.balanced).toBeDefined();
    expect(RISK_LIMITS_BY_PREFERENCE.aggressive).toBeDefined();
  });
});


import { checkRisk } from '../src/services/risk/engine';
import { AccountSnapshot } from '../src/models/position';

const baseUser: User = {
  id: 'user', discordUserId: 'discord', discordUsername: 'test', notificationChannels: [],
  riskPreference: 'balanced', dailySignalLimit: 20, riskAgreementSigned: true,
  isActive: true, createdAt: new Date(), updatedAt: new Date(),
};
const baseSnapshot: AccountSnapshot = {
  broker: 'longbridge', totalAssets: 100000, availableCash: 100000, positions: [],
  totalPositionPct: 0, fetchedAt: new Date(), source: 'live',
};

it.each([
  [{ customSinglePositionLimit: 15 }, { singlePositionLimit: 15, totalPositionLimit: 80, singleOrderLimit: 10 }],
  [{ customTotalPositionLimit: 70 }, { singlePositionLimit: 20, totalPositionLimit: 70, singleOrderLimit: 10 }],
  [{ customSingleOrderLimit: 0 }, { singlePositionLimit: 20, totalPositionLimit: 80, singleOrderLimit: 0 }],
])('merges partial custom limits %j with preference defaults', (overrides, expected) => {
  expect(getRiskLimits({ ...baseUser, ...overrides })).toEqual(expected);
});

it.each([0, -100, NaN, Infinity])('blocks totalAssets=%s with finite risk metrics', async totalAssets => {
  const result = await checkRisk({ user: baseUser, symbol: 'AAPL', market: 'us', suggestedPositionPct: 5,
    accountSnapshot: { ...baseSnapshot, totalAssets }, manualPositions: [] });
  expect(result.status).toBe('blocked');
  expect(result.blockReasons).not.toHaveLength(0);
  for (const value of [result.currentSinglePositionPct, result.projectedSinglePositionPct, result.currentTotalPositionPct, result.projectedTotalPositionPct]) {
    expect(Number.isFinite(value)).toBe(true);
  }
});

it.each([['longbridge', '长桥'], ['futu', '富途']])('describes %s coverage correctly', async (broker, name) => {
  const result = await checkRisk({ user: baseUser, symbol: 'AAPL', market: 'us', suggestedPositionPct: 5,
    accountSnapshot: { ...baseSnapshot, broker }, manualPositions: [] });
  expect(result.coverageNote).toContain(name);
  expect(result.status).toBe('pass');
});

describe('Short Position Risk Math', () => {
  it('increases exposure when adding to an existing short (even if broker reports positive marketValue)', async () => {
    const snapshot: AccountSnapshot = {
      ...baseSnapshot,
      broker: 'binance',
      totalAssets: 10000,
      availableCash: 5000,
      positions: [{ symbol: 'ETHUSDT', market: 'btc', quantity: -1, marketValue: 1500, positionPct: 15, currency: 'USDT' }],
    };
    const result = await checkRisk({
      user: baseUser, symbol: 'ETHUSDT', market: 'btc', direction: 'sell',
      suggestedPositionPct: 10, accountSnapshot: snapshot, manualPositions: [],
    });
    expect(result.currentSinglePositionPct).toBeCloseTo(15);
    expect(result.projectedSinglePositionPct).toBeCloseTo(25);
    expect(result.projectedTotalPositionPct).toBeCloseTo(25);
    expect(result.status).toBe('warning');
  });

  it('exempts buying to cover a short from max-position and cash blocking', async () => {
    const snapshot: AccountSnapshot = {
      ...baseSnapshot,
      broker: 'binance',
      totalAssets: 10000,
      availableCash: 0,
      positions: [
        { symbol: 'ETHUSDT', market: 'btc', quantity: -2, marketValue: -2500, positionPct: 25, currency: 'USDT' },
        { symbol: 'BTCUSDT', market: 'btc', quantity: 1, marketValue: 6000, positionPct: 60, currency: 'USDT' },
      ],
    };
    const result = await checkRisk({
      user: baseUser, symbol: 'ETHUSDT', market: 'btc', direction: 'buy',
      suggestedPositionPct: 5, accountSnapshot: snapshot, manualPositions: [],
    });
    expect(result.currentSinglePositionPct).toBeCloseTo(25);
    expect(result.projectedSinglePositionPct).toBeCloseTo(20);
    expect(result.currentTotalPositionPct).toBeCloseTo(85);
    expect(result.projectedTotalPositionPct).toBeCloseTo(80);
    expect(result.blockReasons).toEqual([]);
    expect(result.warningMessages).toEqual([]);
    expect(result.status).toBe('pass');
  });

  it('checks required margin when opening a new short instead of treating requiredCash as 0', async () => {
    const snapshot: AccountSnapshot = {
      ...baseSnapshot,
      broker: 'binance',
      totalAssets: 10000,
      availableCash: 500,
      positions: [],
    };
    const result = await checkRisk({
      user: baseUser, symbol: 'ETHUSDT', market: 'btc', direction: 'sell',
      suggestedPositionPct: 10, accountSnapshot: snapshot, manualPositions: [],
    });
    expect(result.projectedSinglePositionPct).toBeCloseTo(10);
    expect(result.status).toBe('blocked');
    expect(result.blockReasons.some(r => r.includes('可用资金不足'))).toBe(true);
  });
});

describe('Single Order Limit', () => {
  it('blocks opening or adding orders exceeding singleOrderLimit', async () => {
    const result = await checkRisk({
      user: { ...baseUser, customSingleOrderLimit: 5 },
      symbol: 'AAPL', market: 'us', direction: 'buy',
      suggestedPositionPct: 6, accountSnapshot: baseSnapshot, manualPositions: [],
    });
    expect(result.status).toBe('blocked');
    expect(result.blockReasons.some(r => r.includes('单笔上限5%'))).toBe(true);
  });

  it('exempts risk-reducing orders from singleOrderLimit', async () => {
    const snapshot: AccountSnapshot = {
      ...baseSnapshot,
      positions: [{ symbol: 'AAPL.US', market: 'us', quantity: 200, marketValue: 20000, positionPct: 20 }],
    };
    const result = await checkRisk({
      user: { ...baseUser, customSingleOrderLimit: 5 },
      symbol: 'AAPL', market: 'us', direction: 'sell',
      suggestedPositionPct: 12, accountSnapshot: snapshot, manualPositions: [],
    });
    expect(result.status).toBe('pass');
    expect(result.blockReasons).toEqual([]);
  });
});
