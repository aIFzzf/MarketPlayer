import type { TradeContext, OrderDetail, PushOrderChanged } from 'longport';
import {
  LongbridgeSdkContext,
  LongbridgePaperModeError,
  buildLongbridgeSdkConfigParams,
  getLongbridgeContext,
  resetLongbridgeContext,
  testLongbridgeCredentials,
} from '../src/services/longbridge/connection';
import { buildPlaceOrderRequest, executeLongbridgeOrder } from '../src/services/longbridge/order';
import { Order } from '../src/models/order';
import { BrokerAccount, User } from '../src/models/user';
import { config } from '../src/config';
import { invalidateLongbridgeCache } from '../src/services/longbridge/position';
import * as db from '../src/db/queries';
import { encrypt } from '../src/utils/encryption';

jest.mock('../src/db/queries', () => ({ getBrokerAccount: jest.fn(async () => null) }));
jest.mock('../src/config', () => ({ config: { LONGBRIDGE_ORDER_MODE: 'A', LONGBRIDGE_PRICE_SLIPPAGE_PCT: 0.01,
  ENCRYPTION_KEY: '11'.repeat(32), ENCRYPTION_IV: '22'.repeat(16) } }));
jest.mock('../src/services/longbridge/position', () => ({ invalidateLongbridgeCache: jest.fn(async () => {}) }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('longport', () => ({
  Decimal: class { constructor(public value: string) {} toNumber() { return Number(this.value); } },
  OrderType: { LO: 1, MO: 3, LIT: 7, MIT: 8, TSLPAMT: 9, TSLPPCT: 10 },
  OrderSide: { Buy: 1, Sell: 2 }, TimeInForceType: { Day: 1, GoodTilCanceled: 2 },
  OutsideRTH: { RTHOnly: 1, AnyTime: 2, Overnight: 3 }, TopicType: { Private: 0 },
  Config: { fromEnv: jest.fn() }, TradeContext: { new: jest.fn(async () => mockContext) },
}));

const mockContext = {
  submitOrder: jest.fn(async () => ({ orderId: 'broker' })),
  orderDetail: jest.fn(), setOnOrderChanged: jest.fn(), subscribe: jest.fn(), unsubscribe: jest.fn(),
};
const order = { id: 'entry', symbol: '700.HK', market: 'hk', direction: 'sell', quantity: 100, referencePrice: 100 } as Order;
let wrapper: LongbridgeSdkContext;

beforeEach(() => {
  jest.clearAllMocks();
  resetLongbridgeContext();
  config.LONGBRIDGE_ORDER_MODE = 'A';
  jest.mocked(db.getBrokerAccount).mockResolvedValue(null);
  wrapper = new LongbridgeSdkContext(mockContext as unknown as TradeContext);
});

it.each([['MIT', 8], ['LIT', 7], ['TSLPAMT', 9], ['TSLPPCT', 10]] as const)('maps %s and conditional fields to the SDK', async (orderType, type) => {
  const request = buildPlaceOrderRequest({ ...order, orderType, triggerPrice: 90, limitPrice: 89,
    outsideRth: 'AnyTime', trailingAmount: 2, trailingPercent: 5, limitOffset: 1, timeInForce: 'GTC' });
  await wrapper.submitOrder(request);
  expect(mockContext.submitOrder).toHaveBeenCalledWith(expect.objectContaining({
    symbol: '700.HK', orderType: type, side: 2, timeInForce: 2, outsideRth: 2,
    submittedQuantity: expect.objectContaining({ value: '100' }), triggerPrice: expect.objectContaining({ value: '90' }),
    trailingAmount: expect.objectContaining({ value: '2' }), trailingPercent: expect.objectContaining({ value: '5' }),
    limitOffset: expect.objectContaining({ value: '1' }), submittedPrice: expect.objectContaining({ value: '89' }),
  }));
});

it('does not attach a limit price to a market stop loss', () => {
  expect(buildPlaceOrderRequest({ ...order, orderType: 'MIT', triggerPrice: 90 })).toMatchObject({ orderType: 'MIT', triggerPrice: 90, price: undefined });
});

it('normalizes order details and distinguishes pending cancel from final cancellation', async () => {
  mockContext.orderDetail.mockResolvedValue({ orderId: 'broker', status: 13, executedQuantity: '30', executedPrice: '90' } as unknown as OrderDetail);
  expect(await wrapper.orderDetail('broker')).toEqual({ orderId: 'broker', status: 'submitted', filledQuantity: 30, executedPrice: 90 });
  mockContext.orderDetail.mockResolvedValue({ orderId: 'broker', status: 17, executedQuantity: '30' });
  expect(await wrapper.orderDetail('broker')).toMatchObject({ status: 'cancelled', filledQuantity: 30 });
});

it('subscribes to Private order pushes, fans out listeners and unsubscribes after the last listener', async () => {
  const first = jest.fn();
  const second = jest.fn();
  const offFirst = await wrapper.subscribeOrderUpdates(first);
  const offSecond = await wrapper.subscribeOrderUpdates(second);
  expect(mockContext.subscribe).toHaveBeenCalledWith([0]);
  expect(mockContext.subscribe).toHaveBeenCalledTimes(1);
  const callback = mockContext.setOnOrderChanged.mock.calls[0][0] as (error: Error | null, event: PushOrderChanged) => void;
  callback(null, { orderId: 'broker', status: 5, executedQuantity: '100', executedPrice: '90' } as unknown as PushOrderChanged);
  expect(first).toHaveBeenCalledWith({ orderId: 'broker', status: 'filled', filledQuantity: 100, executedPrice: 90 });
  expect(second).toHaveBeenCalledTimes(1);
  await offFirst();
  expect(mockContext.unsubscribe).not.toHaveBeenCalled();
  await offSecond();
  await offSecond();
  expect(mockContext.unsubscribe).toHaveBeenCalledTimes(1);
});

it('does not report broker failure when cache invalidation fails after a successful submission', async () => {
  process.env.LONGPORT_APP_KEY = 'test';
  process.env.LONGPORT_APP_SECRET = 'test';
  process.env.LONGPORT_ACCESS_TOKEN = 'test';
  jest.mocked(invalidateLongbridgeCache).mockRejectedValueOnce(new Error('redis unavailable'));
  const result = await executeLongbridgeOrder({ id: 'user' } as User, order);
  expect(result).toMatchObject({ success: true, brokerOrderId: 'broker' });
  expect(mockContext.submitOrder).toHaveBeenCalledTimes(1);
  expect(config.LONGBRIDGE_ORDER_MODE).toBe('A');
});

it('rejects Longbridge apiMode paper instead of silently routing to live production endpoints', async () => {
  const paperCreds = {
    appKey: 'app-key',
    appSecret: 'app-secret',
    accessToken: 'access-token',
    apiMode: 'paper' as const,
  };
  expect(() => buildLongbridgeSdkConfigParams(paperCreds)).toThrow(LongbridgePaperModeError);
  expect(() => buildLongbridgeSdkConfigParams(paperCreds)).toThrow(
    'Longbridge SDK paper mode is not supported; use built-in PaperTrader or LONGBRIDGE_ORDER_MODE=B/C',
  );
  await expect(testLongbridgeCredentials(paperCreds)).rejects.toThrow(
    'Longbridge SDK paper mode is not supported; use built-in PaperTrader or LONGBRIDGE_ORDER_MODE=B/C',
  );

  jest.mocked(db.getBrokerAccount).mockResolvedValueOnce({
    id: 'acc-paper',
    userId: 'user-paper',
    broker: 'longbridge',
    isActive: true,
    encryptedCredentials: encrypt(JSON.stringify({ ...paperCreds, orderMode: 'B' })),
  } as BrokerAccount);
  await expect(getLongbridgeContext('user-paper')).rejects.toThrow(
    'Longbridge SDK paper mode is not supported; use built-in PaperTrader or LONGBRIDGE_ORDER_MODE=B/C',
  );
  expect(mockContext.submitOrder).not.toHaveBeenCalled();
});

it.each(['B', 'C'] as const)('respects LONGBRIDGE_ORDER_MODE=%s before executing OAuth MCP orders', async mode => {
  config.LONGBRIDGE_ORDER_MODE = mode;
  jest.mocked(db.getBrokerAccount).mockResolvedValue({
    id: 'acc-oauth',
    userId: 'user-oauth',
    broker: 'longbridge',
    isActive: true,
    encryptedCredentials: encrypt(JSON.stringify({
      authType: 'oauth_mcp',
      region: 'global',
      mcpUrl: 'https://mcp.longbridge.com',
      clientId: 'client-1',
      accessToken: 'token-1',
      expiresAt: Date.now() + 3600_000,
      orderMode: 'A',
    })),
  } as BrokerAccount);

  const result = await executeLongbridgeOrder(
    { id: 'user-oauth' } as User,
    { ...order, userId: 'user-oauth' },
    { confirmed: true, preview: {} as never },
  );
  expect(result).toMatchObject({ success: true, mode, orderStatus: mode === 'B' ? 'handoff' : 'notify_only' });
  expect(result.brokerOrderId).toBeUndefined();
  if (mode === 'B') expect(result.deepLink).toContain('longbridge://trade/order?');
  expect(mockContext.submitOrder).not.toHaveBeenCalled();
});
