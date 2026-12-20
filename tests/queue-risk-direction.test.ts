import { stepPreOrderRisk } from '../src/queues/steps/order-risk';
import { checkRisk } from '../src/services/risk/engine';
import { User } from '../src/models/user';
import { Signal, SignalDelivery } from '../src/models/signal';
import { AccountSnapshot } from '../src/models/position';

jest.mock('../src/db/queries', () => ({ getManualPositions: async () => [] }));
jest.mock('../src/services/broker', () => ({
  getBrokerAdapter: () => ({ getAccountSnapshotForOrder: async () => mockSnapshot }),
}));
jest.mock('../src/services/broker/fx', () => ({
  getUsdExchangeRates: jest.fn(async () => ({ USD: 1, USDT: 1, USDC: 1, HKD: 7.8, CNY: 7.2 })),
}));
jest.mock('../src/services/notification/pusher', () => ({ pushOrderNotification: jest.fn() }));
jest.mock('../src/services/notification/events', () => ({}));
jest.mock('../src/services/sl-tp/engine', () => ({}));
jest.mock('../src/services/longbridge/connection', () => ({}));
jest.mock('../src/services/market-data', () => ({}));
jest.mock('../src/services/trading/quantity', () => ({}));
jest.mock('../src/db/postgres', () => ({ queryOne: jest.fn(async () => ({ startedAt: new Date() })) }));
jest.mock('../src/utils/idempotency', () => ({}));

const mockSnapshot: AccountSnapshot = {
  broker: 'longbridge', source: 'live', fetchedAt: new Date(), totalAssets: 10000,
  availableCash: 0, totalPositionPct: 5,
  positions: [{ symbol: 'AAPL.US', market: 'us', quantity: 5, marketValue: 500, positionPct: 5 }],
};
const user = { id: 'test', isActive: true, riskPreference: 'balanced' } as User;

it.each([
  ['long', 2, 500, 7], ['short', 2, 0, 3], ['short', 5, 0, 0],
  // Existing short-side policy counts exposure beyond zero by absolute value and checks margin for new short leg.
  ['short', 7, 200, 2],
] as const)('rechecks %s %d%% against the same exposure as direct orders', async (direction, pct, cash, expected) => {
  mockSnapshot.availableCash = cash;
  const signal = { symbol: 'AAPL.US', market: 'us', direction, status: 'sent',
    expiresAt: new Date(Date.now() + 60000), suggestedPositionPct: 4 } as Signal;
  const delivery = { adjustedPositionPct: pct } as SignalDelivery;
  const direct = await checkRisk({ user, symbol: signal.symbol, market: signal.market,
    direction: direction === 'long' ? 'buy' : 'sell', suggestedPositionPct: pct,
    accountSnapshot: mockSnapshot, manualPositions: [] });
  const { riskCheck } = await stepPreOrderRisk(user, signal, delivery);
  expect(riskCheck).toMatchObject({ status: direct.status, projectedSinglePositionPct: expected,
    projectedTotalPositionPct: expected, blockReasons: direct.blockReasons });
});

it('converts queued intent notional from HKD to USD account currency before evaluating risk', async () => {
  mockSnapshot.currency = 'USD';
  mockSnapshot.totalAssets = 31887;
  mockSnapshot.availableCash = 17727;
  mockSnapshot.positions = [];
  const hkSignal = {
    symbol: '3968.HK', market: 'hk', direction: 'long', status: 'sent',
    expiresAt: new Date(Date.now() + 60000), suggestedPositionPct: 10,
  } as Signal;
  const delivery = {
    adjustedPositionPct: 10,
    queuedIntent: {
      broker: 'longbridge', binding: 'b1', symbol: '3968.HK', market: 'hk',
      direction: 'buy', orderType: 'LO', quantity: 500, price: 51, expires: Date.now() + 60000,
    },
  } as unknown as SignalDelivery;
  // 500 * 51 = 25,500 HKD / 7.8 = 3,269.23 USD -> 10.25% of 31,887 USD (not 80%!)
  const { riskCheck } = await stepPreOrderRisk({ ...user, riskPreference: 'aggressive' }, hkSignal, delivery);
  expect(riskCheck.status).toBe('pass');
  expect(riskCheck.projectedSinglePositionPct).toBeCloseTo(10.25, 1);
  expect(riskCheck.blockReasons).toEqual([]);
});
