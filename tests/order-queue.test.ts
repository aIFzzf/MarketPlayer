import { Job, UnrecoverableError } from 'bullmq';
import { orderWorker } from '../src/queues/order-queue';
import { stepExecuteOrder } from '../src/queues/steps/order-execute';
import { stepValidateDelivery } from '../src/queues/steps/order-validate';
import { stepPreOrderRisk } from '../src/queues/steps/order-risk';
import * as tokens from '../src/utils/idempotency';
import { logger } from '../src/utils/logger';
import { getDelivery, updateDeliveryStatus } from '../src/db/queries';
import { queryOne, withSessionLock } from '../src/db/postgres';

jest.mock('bullmq', () => ({ ...jest.requireActual('bullmq'),
  Queue: class { add = jest.fn(); },
  Worker: class { on = jest.fn(); constructor(public name: string, public process: (job: unknown) => Promise<void>) {} },
}));
jest.mock('../src/config', () => ({ config: { REDIS_URL: 'redis://localhost:6379' } }));
jest.mock('../src/db/queries', () => ({ updateDeliveryStatus: jest.fn(), getDelivery: jest.fn() }));
jest.mock('../src/db/postgres', () => ({ withSessionLock: jest.fn(), queryOne: jest.fn(), transaction: jest.fn(async fn => fn({ query: jest.fn() })) }));
jest.mock('../src/utils/idempotency', () => ({
  markOrderTokenProcessing: jest.fn(), markOrderTokenProcessed: jest.fn(), resetOrderTokenProcessing: jest.fn(),
  acquireDistributedLock: jest.fn(), releaseDistributedLock: jest.fn(),
}));
jest.mock('../src/queues/steps/order-execute', () => ({ stepExecuteOrder: jest.fn() }));
jest.mock('../src/queues/steps/order-risk', () => ({ stepPreOrderRisk: jest.fn() }));
jest.mock('../src/queues/steps/order-validate', () => ({ stepValidateDelivery: jest.fn() }));
jest.mock('../src/queues/steps/order-interact', () => ({}));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const processOrder = (orderWorker as unknown as { process: (job: Partial<Job>) => Promise<void> }).process;
const completed = (orderWorker.on as jest.Mock).mock.calls.find(([event]) => event === 'completed')![1];
const failed = (orderWorker.on as jest.Mock).mock.calls.find(([event]) => event === 'failed')![1];
const snapshotStartedAt = new Date('2026-01-01T03:04:05Z');
const job = { data: { deliveryId: 'delivery', orderToken: 'token' }, attemptsMade: 0, opts: { attempts: 3 } };

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(tokens.markOrderTokenProcessing).mockResolvedValue(true);
  jest.mocked(tokens.acquireDistributedLock).mockResolvedValue(true);
  jest.mocked(tokens.releaseDistributedLock).mockResolvedValue(undefined);
  jest.mocked(withSessionLock).mockImplementation(async (_key, run) => run());
  jest.mocked(queryOne).mockImplementation(async sql => sql.includes('SELECT d.user_id') ? { userId: 'user' } : null);
  jest.mocked(getDelivery).mockResolvedValue({ id: 'delivery', userId: 'user', orderToken: 'token', status: 'confirmed' } as Awaited<ReturnType<typeof getDelivery>>);
  jest.mocked(stepValidateDelivery).mockResolvedValue({ delivery: { id: 'delivery', userId: 'user', orderToken: 'token' }, user: {}, signal: {} } as Awaited<ReturnType<typeof stepValidateDelivery>>);
  jest.mocked(stepPreOrderRisk).mockResolvedValue({ liveSnapshot: {}, riskCheck: {}, marketReferencePrice: 12.5, snapshotStartedAt } as Awaited<ReturnType<typeof stepPreOrderRisk>>);
  jest.mocked(stepExecuteOrder).mockResolvedValue();
});

it('resets idempotency on retryable failures without marking order_failed', async () => {
  jest.mocked(stepExecuteOrder).mockRejectedValueOnce(new Error('network'));
  await expect(processOrder(job)).rejects.toThrow('network');
  expect(tokens.resetOrderTokenProcessing).toHaveBeenCalledWith('token');
  expect(tokens.markOrderTokenProcessed).not.toHaveBeenCalled();
  expect(updateDeliveryStatus).not.toHaveBeenCalled();
  expect(tokens.releaseDistributedLock).toHaveBeenCalledWith('lock:order:user');
  await processOrder({ ...job, attemptsMade: 1 });
  expect(stepExecuteOrder).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(), { attempt: 2, maxAttempts: 3, marketReferencePrice: 12.5, snapshotStartedAt });
  expect(tokens.markOrderTokenProcessed).toHaveBeenCalledWith('token');
});

it.each([false, true])('finalizes terminal failure (unrecoverable=%s)', async unrecoverable => {
  jest.mocked(stepExecuteOrder).mockRejectedValueOnce(unrecoverable ? new UnrecoverableError('blocked') : new Error('exhausted'));
  await expect(processOrder({ ...job, attemptsMade: unrecoverable ? 0 : 2 })).rejects.toThrow();
  expect(tokens.markOrderTokenProcessed).toHaveBeenCalledWith('token');
  expect(queryOne).toHaveBeenCalledWith(expect.stringMatching(/SET status='order_failed'[\s\S]*NOT EXISTS[\s\S]*UPDATE order_reservations/), ['delivery', 'token']);
  expect(updateDeliveryStatus).not.toHaveBeenCalled();
  expect(tokens.resetOrderTokenProcessing).not.toHaveBeenCalled();
});

it('preserves broker-accepted orders after an ancillary worker failure', async () => {
  jest.mocked(stepExecuteOrder).mockRejectedValueOnce(new Error('redis cache unavailable'));
  jest.mocked(queryOne).mockImplementation(async sql => sql.includes('SELECT d.user_id') ?
    { userId: 'user' } : { id: 'entry', status: 'filled', brokerOrderId: 'accepted' });
  await processOrder(job);
  expect(queryOne).toHaveBeenCalledWith(expect.stringContaining("status='confirmed' AND order_token=$4"),
    ['delivery','completed','user','token','entry','filled']);
  expect(tokens.markOrderTokenProcessed).toHaveBeenCalledWith('token');
  expect(tokens.resetOrderTokenProcessing).not.toHaveBeenCalled();
});

it('recovers an abandoned processing marker only for the same confirmed, unsubmitted intent', async () => {
  jest.mocked(tokens.markOrderTokenProcessing).mockResolvedValueOnce(false);
  await processOrder(job);
  const checks = jest.mocked(queryOne).mock.calls.filter(([sql]) => sql.includes('SELECT d.user_id'));
  expect(checks).toHaveLength(2);
  for (const [sql, args] of checks) {
    expect(args).toEqual(['delivery', 'token']);
    expect(sql).toContain("d.order_token = $2 AND d.status = 'confirmed'");
    expect(sql).toContain('d.queued_intent IS NOT NULL AND s.expires_at > NOW()');
    expect(sql).toContain("o.delivery_id = d.id AND o.order_role = 'entry'");
    expect(sql).toContain('o.intent_id = d.order_token');
  }
  expect(withSessionLock).toHaveBeenCalledWith('trading:user', expect.any(Function));
  expect(stepExecuteOrder).toHaveBeenCalledTimes(1);
  expect(tokens.markOrderTokenProcessed).toHaveBeenCalledWith('token');
});

it('does not submit if a different worker created an order before the lock was acquired', async () => {
  jest.mocked(tokens.markOrderTokenProcessing).mockResolvedValueOnce(false);
  jest.mocked(queryOne).mockResolvedValueOnce({ userId: 'user' }).mockResolvedValueOnce(null);
  await processOrder(job);
  expect(stepPreOrderRisk).not.toHaveBeenCalled();
  expect(stepExecuteOrder).not.toHaveBeenCalled();
  expect(tokens.markOrderTokenProcessed).not.toHaveBeenCalled();
  expect(tokens.resetOrderTokenProcessing).not.toHaveBeenCalled();
});

it('fails closed on an unavailable or ineligible PostgreSQL intent, even without a Redis marker', async () => {
  jest.mocked(queryOne).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(null);
  await expect(processOrder(job)).rejects.toThrow('offline');
  await processOrder(job);
  expect(tokens.markOrderTokenProcessing).not.toHaveBeenCalled();
  expect(stepExecuteOrder).not.toHaveBeenCalled();
});

it('leaves a busy trading lock and its reservation intact on the last queue attempt', async () => {
  jest.mocked(tokens.markOrderTokenProcessing).mockResolvedValueOnce(false);
  jest.mocked(tokens.acquireDistributedLock).mockResolvedValueOnce(false);
  await processOrder({ ...job, attemptsMade: 2 });
  expect(queryOne).toHaveBeenCalledTimes(1);
  expect(tokens.resetOrderTokenProcessing).not.toHaveBeenCalled();
  expect(tokens.markOrderTokenProcessed).not.toHaveBeenCalled();
  expect(tokens.releaseDistributedLock).not.toHaveBeenCalled();
  expect(stepExecuteOrder).not.toHaveBeenCalled();
});

it('keeps job identifiers, tokens and raw failure messages out of worker logs', async () => {
  const orderToken = 'private-order-identifier';
  const task = { ...job, id: orderToken, data: { ...job.data, orderToken } };
  jest.mocked(stepValidateDelivery).mockResolvedValueOnce({ delivery: { userId: 'user', orderToken }, user: {}, signal: {} } as Awaited<ReturnType<typeof stepValidateDelivery>>);
  await processOrder(task);
  completed(task);
  failed(task, new Error(orderToken));
  for (const method of [logger.info, logger.warn, logger.error]) {
    expect(JSON.stringify((method as jest.Mock).mock.calls)).not.toContain(orderToken);
  }
});
