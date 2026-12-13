import { query } from '../src/db/postgres';
import { orderQueue } from '../src/queues/order-queue';
import { recoverOrders } from '../src/services/scheduler/order-recovery';

jest.mock('../src/db/postgres', () => ({ query: jest.fn() }));
jest.mock('../src/queues/order-queue', () => ({ orderQueue: { add: jest.fn() } }));
jest.mock('../src/utils/logger', () => ({ logger: { warn: jest.fn() } }));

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
