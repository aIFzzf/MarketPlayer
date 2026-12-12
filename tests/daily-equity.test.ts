import { query } from '../src/db/postgres';
import { getAccountSnapshot } from '../src/services/broker';
import { recordDailyEquity } from '../src/services/broker/daily-equity';
import { collectDailyEquity } from '../src/services/scheduler/daily-equity';

jest.mock('../src/db/postgres', () => ({ query: jest.fn(), queryOne: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getAccountSnapshot: jest.fn() }));
jest.mock('../src/services/broker/fx', () => ({ getUsdExchangeRates: async () => ({ HKD: 7.8 }) }));
jest.mock('../src/config', () => ({ config: { COLD_START_MODE: false } }));
jest.mock('../src/utils/logger', () => ({ logger: { warn: jest.fn() } }));

const account = { userId: 'user', broker: 'futu' as const, accountId: 'binding' };
const snapshot = { broker: 'futu', totalAssets: 100, availableCash: 50, currency: 'HKD',
  positions: [], totalPositionPct: 0, source: 'live' as const, fetchedAt: new Date('2026-12-10T16:00:00Z') };
beforeEach(() => jest.clearAllMocks());

it('uses Shanghai reporting dates, preserves unknown inputs and accepts zero flow', async () => {
  await recordDailyEquity(account, snapshot, undefined, 0);
  expect(jest.mocked(query).mock.calls[0][1]).toEqual(['user', 'futu', 'binding', '2026-12-11', 'HKD', 100, snapshot.fetchedAt, 0, null]);
  await recordDailyEquity(account, { ...snapshot, fetchedAt: new Date(+snapshot.fetchedAt - 1) }, 7.8);
  expect(jest.mocked(query).mock.calls[1][1]?.[3]).toBe('2026-12-10');
});

it.each([{ broker: 'binance' }, { source: 'cache' as const }, { currency: '' }, { totalAssets: NaN }])('rejects invalid samples %j', async patch => {
  await expect(recordDailyEquity(account, { ...snapshot, ...patch })).rejects.toThrow('Invalid');
  expect(query).not.toHaveBeenCalled();
});

it('isolates broker failures and forces a live sample from the next account', async () => {
  jest.mocked(query).mockResolvedValueOnce([{ ...account, accountId: 'offline' }, account]);
  jest.mocked(getAccountSnapshot).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(snapshot);
  await collectDailyEquity();
  expect(getAccountSnapshot).toHaveBeenLastCalledWith('user', 'futu', true);
  expect(jest.mocked(query).mock.calls[1][1]).toEqual(['user', 'futu', 'binding', '2026-12-11', 'HKD', 100, snapshot.fetchedAt, null, 7.8]);
});

import { dailyLossFromEquity } from '../src/services/broker/daily-equity';
import { queryOne } from '../src/db/postgres';
import { checkRisk } from '../src/services/risk/engine';
import { User } from '../src/models/user';

describe('daily loss gate', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(+snapshot.fetchedAt);
    jest.mocked(queryOne).mockResolvedValue({ openingEquity: '100', openingCashFlow: '10' });
  });
  afterEach(() => jest.restoreAllMocks());
  it.each([[117, 30], [77, -10], [97, 10]])('removes deposits and withdrawals at equity %d', async (totalAssets, dailyNetCashFlow) => {
    expect(await dailyLossFromEquity('u', { ...snapshot, totalAssets, dailyNetCashFlow })).toBe(3);
    expect(queryOne).toHaveBeenCalledWith(expect.stringContaining('b.is_active'), ['u', 'futu', '2026-12-11', 'HKD', snapshot.fetchedAt]);
  });
  it('rejects yesterday and unknown cash flows without a lookup', async () => {
    expect(await dailyLossFromEquity('u', snapshot)).toBeUndefined();
    expect(await dailyLossFromEquity('u', { ...snapshot, fetchedAt: new Date(+snapshot.fetchedAt - 1), dailyNetCashFlow: 0 })).toBeUndefined();
    expect(queryOne).not.toHaveBeenCalled();
  });
  it.each(['buy','sell'] as const)('blocks missing or at-limit data for %s', async direction => {
    const input = { user: { id: 'u', maxDailyLossPct: 3, riskPreference: 'balanced' } as User,
      symbol: 'AAPL', market: 'us', direction, suggestedPositionPct: 1, manualPositions: [] };
    for (const dailyLossPct of [undefined, NaN, 3, 4]) {
      const result = await checkRisk({ ...input, accountSnapshot: { ...snapshot, dailyLossPct } });
      expect(result).toMatchObject({ status: 'blocked', dailyLossPassed: false });
    }
  });
});
