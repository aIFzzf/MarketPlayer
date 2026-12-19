import { query } from '../src/db/postgres';
import { orderQueue } from '../src/queues/order-queue';
import { getBrokerAdapter } from '../src/services/broker';
import { publishTradingEvent } from '../src/services/notification/events';
import { logger } from '../src/utils/logger';
import { recoverOrders, syncSubmittedOrders } from '../src/services/scheduler/order-recovery';

jest.mock('../src/db/postgres', () => ({ query: jest.fn() }));
jest.mock('../src/queues/order-queue', () => ({ orderQueue: { add: jest.fn() } }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { warn: jest.fn(), error: jest.fn() } }));

beforeEach(() => {
  jest.clearAllMocks();
});

it('leases only undelivered intents and reuses their tokens across Redis failure', async () => {
  const row = { deliveryId: 'id', orderToken: 'token' };
  jest.mocked(query).mockImplementation(async sql => sql.includes('WITH due') ? [row] : []);
  jest.mocked(orderQueue.add).mockRejectedValueOnce(new Error('offline'));
  await recoverOrders();
  await recoverOrders();
  expect(orderQueue.add).toHaveBeenCalledTimes(2);
  for (const call of jest.mocked(orderQueue.add).mock.calls) expect(call).toEqual(['place-order', row, { jobId: 'token' }]);
  expect(query).toHaveBeenCalledWith(expect.stringMatching(/NOT EXISTS .*FROM orders .*order_role = 'entry'[\s\S]*SKIP LOCKED/));
});

it('syncs submitted orders older than 15s across Longbridge, Futu, and Binance adapters', async () => {
  const activeOrders = [
    {
      id: 'ord-lb', deliveryId: 'del-lb', userId: 'u1', broker: 'longbridge',
      symbol: '700.HK', market: 'hk', status: 'submitted', brokerOrderId: 'lb-100',
      filledQuantity: 0, executedPrice: null,
    },
    {
      id: 'ord-futu', deliveryId: 'del-futu', userId: 'u2', broker: 'futu',
      symbol: 'AAPL', market: 'us', status: 'submitted', brokerOrderId: 'ft-200',
      filledQuantity: 0, executedPrice: null,
    },
    {
      id: 'ord-bn', deliveryId: 'del-bn', userId: 'u3', broker: 'binance',
      symbol: 'BTCUSDT', market: 'btc', status: 'submitted', brokerOrderId: 'bn-300',
      filledQuantity: 0, executedPrice: null,
    },
    {
      id: 'ord-exp', deliveryId: 'del-exp', userId: 'u4', broker: 'binance',
      symbol: 'ETHUSDT', market: 'btc', status: 'submitted', brokerOrderId: 'bn-400',
      filledQuantity: 0, executedPrice: null,
    },
    {
      id: 'ord-rej', deliveryId: 'del-rej', userId: 'u5', broker: 'futu',
      symbol: 'TSLA', market: 'us', status: 'submitted', brokerOrderId: 'ft-500',
      filledQuantity: 0, executedPrice: null,
    },
  ];

  const lbAdapter = {
    broker: 'longbridge',
    orderDetail: jest.fn().mockResolvedValue({ orderId: 'lb-100', status: 'filled', filledQuantity: 100, executedPrice: 380.5 }),
    invalidatePositionCache: jest.fn().mockResolvedValue(undefined),
  };
  const futuAdapter = {
    broker: 'futu',
    getOrderDetail: jest.fn()
      .mockResolvedValueOnce({ orderId: 'ft-200', status: 'partial_filled', filledQuantity: 5, executedPrice: 210 })
      .mockResolvedValueOnce({ orderId: 'ft-500', status: 'rejected', filledQuantity: 0 }),
    invalidatePositionCache: jest.fn().mockResolvedValue(undefined),
  };
  const binanceAdapter = {
    broker: 'binance',
    getOrderDetail: jest.fn()
      .mockResolvedValueOnce({ orderId: 'bn-300', status: 'cancelled', filledQuantity: 0 })
      .mockResolvedValueOnce({ orderId: 'bn-400', status: 'expired', filledQuantity: 0 }),
    invalidatePositionCache: jest.fn().mockResolvedValue(undefined),
  };

  jest.mocked(getBrokerAdapter).mockImplementation(broker => {
    if (broker === 'longbridge') return lbAdapter as never;
    if (broker === 'futu') return futuAdapter as never;
    return binanceAdapter as never;
  });

  jest.mocked(query).mockImplementation(async sql => {
    if (sql.includes("INTERVAL '15 seconds'")) return activeOrders;
    return [];
  });

  await recoverOrders();

  expect(lbAdapter.orderDetail).toHaveBeenCalledWith('lb-100', 'u1');
  expect(futuAdapter.getOrderDetail).toHaveBeenCalledWith('u2', 'ft-200', { symbol: 'AAPL', market: 'us' });
  expect(binanceAdapter.getOrderDetail).toHaveBeenCalledWith('u3', 'bn-300', { symbol: 'BTCUSDT', market: 'btc' });
  expect(binanceAdapter.getOrderDetail).toHaveBeenCalledWith('u4', 'bn-400', { symbol: 'ETHUSDT', market: 'btc' });
  expect(futuAdapter.getOrderDetail).toHaveBeenCalledWith('u5', 'ft-500', { symbol: 'TSLA', market: 'us' });

  // Verify DB updates for each status mapping:
  expect(query).toHaveBeenCalledWith(
    expect.stringMatching(/UPDATE orders SET status = \$1, filled_quantity = \$2, updated_at = NOW\(\), executed_price = \$3 WHERE id = \$4/),
    ['filled', 100, 380.5, 'ord-lb'],
  );
  expect(query).toHaveBeenCalledWith(
    expect.stringMatching(/UPDATE orders SET status = \$1, filled_quantity = \$2, updated_at = NOW\(\), executed_price = \$3 WHERE id = \$4/),
    ['partial_filled', 5, 210, 'ord-futu'],
  );
  expect(query).toHaveBeenCalledWith(
    expect.stringMatching(/UPDATE orders SET status = \$1, filled_quantity = \$2, updated_at = NOW\(\) WHERE id = \$3/),
    ['cancelled', 0, 'ord-bn'],
  );
  expect(query).toHaveBeenCalledWith(
    expect.stringMatching(/UPDATE orders SET status = \$1, filled_quantity = \$2, updated_at = NOW\(\) WHERE id = \$3/),
    ['cancelled', 0, 'ord-exp'],
  );
  expect(query).toHaveBeenCalledWith(
    expect.stringMatching(/UPDATE orders SET status = \$1, filled_quantity = \$2, updated_at = NOW\(\), failure_message = \$3 WHERE id = \$4/),
    ['failed', 0, 'Order rejected by broker', 'ord-rej'],
  );

  // Position cache invalidated on filled & partial_filled only.
  expect(lbAdapter.invalidatePositionCache).toHaveBeenCalledWith('u1');
  expect(futuAdapter.invalidatePositionCache).toHaveBeenCalledWith('u2');
  expect(binanceAdapter.invalidatePositionCache).not.toHaveBeenCalled();

  // Trading events published for all 5 updated orders.
  expect(publishTradingEvent).toHaveBeenCalledTimes(5);
});

it('isolates per-order broker errors so one broker outage never blocks syncing other orders', async () => {
  const activeOrders = [
    {
      id: 'ord-futu-down', deliveryId: 'del-1', userId: 'u1', broker: 'futu',
      symbol: 'AAPL', market: 'us', status: 'submitted', brokerOrderId: 'ft-err',
      filledQuantity: 0, executedPrice: null,
    },
    {
      id: 'ord-bn-ok', deliveryId: 'del-2', userId: 'u2', broker: 'binance',
      symbol: 'BTCUSDT', market: 'btc', status: 'submitted', brokerOrderId: 'bn-ok',
      filledQuantity: 0, executedPrice: null,
    },
  ];

  const futuAdapter = {
    broker: 'futu',
    getOrderDetail: jest.fn().mockRejectedValue(new Error('Futu MCP timeout')),
    invalidatePositionCache: jest.fn().mockResolvedValue(undefined),
  };
  const binanceAdapter = {
    broker: 'binance',
    getOrderDetail: jest.fn().mockResolvedValue({ orderId: 'bn-ok', status: 'filled', filledQuantity: 0.5, executedPrice: 65000 }),
    invalidatePositionCache: jest.fn().mockResolvedValue(undefined),
  };

  jest.mocked(getBrokerAdapter).mockImplementation(broker => (broker === 'futu' ? futuAdapter : binanceAdapter) as never);
  jest.mocked(query).mockImplementation(async sql => (sql.includes("INTERVAL '15 seconds'") ? activeOrders : []));

  await syncSubmittedOrders();

  expect(logger.warn).toHaveBeenCalledWith(
    'Order status sync failed for futu order ord-futu-down',
    expect.any(Error),
  );
  expect(query).toHaveBeenCalledWith(
    expect.stringMatching(/UPDATE orders SET status = \$1, filled_quantity = \$2, updated_at = NOW\(\), executed_price = \$3 WHERE id = \$4/),
    ['filled', 0.5, 65000, 'ord-bn-ok'],
  );
  expect(binanceAdapter.invalidatePositionCache).toHaveBeenCalledWith('u2');
});
