import { stepPreOrderRisk } from '../src/queues/steps/order-risk';
import { checkRisk } from '../src/services/risk/engine';
import { User } from '../src/models/user';
import { Signal, SignalDelivery } from '../src/models/signal';
import { AccountSnapshot } from '../src/models/position';

jest.mock('../src/db/queries', () => ({ getManualPositions: async () => [] }));
jest.mock('../src/services/broker', () => ({
  getBrokerAdapter: () => ({ getAccountSnapshotForOrder: async () => mockSnapshot }),
}));
jest.mock('../src/services/notification/pusher', () => ({ pushOrderNotification: jest.fn() }));
jest.mock('../src/services/notification/events', () => ({}));
jest.mock('../src/services/sl-tp/engine', () => ({}));
jest.mock('../src/services/longbridge/connection', () => ({}));
jest.mock('../src/services/market-data', () => ({}));
jest.mock('../src/services/trading/quantity', () => ({}));
jest.mock('../src/db/postgres', () => ({}));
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
