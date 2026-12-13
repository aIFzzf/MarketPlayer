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
