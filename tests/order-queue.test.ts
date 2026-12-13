import { Job, UnrecoverableError } from 'bullmq';
import { orderWorker } from '../src/queues/order-queue';
import { stepExecuteOrder } from '../src/queues/steps/order-execute';
import { stepValidateDelivery } from '../src/queues/steps/order-validate';
import { stepPreOrderRisk } from '../src/queues/steps/order-risk';
import * as tokens from '../src/utils/idempotency';
import { getDelivery, updateDeliveryStatus } from '../src/db/queries';
import { queryOne } from '../src/db/postgres';

jest.mock('bullmq', () => ({ ...jest.requireActual('bullmq'),
  Queue: class { add = jest.fn(); },
  Worker: class { on = jest.fn(); constructor(public name: string, public process: (job: unknown) => Promise<void>) {} },
}));
jest.mock('../src/config', () => ({ config: { REDIS_URL: 'redis://localhost:6379' } }));
jest.mock('../src/db/queries', () => ({ updateDeliveryStatus: jest.fn(), getDelivery: jest.fn() }));
jest.mock('../src/db/postgres', () => ({ queryOne: jest.fn(), transaction: jest.fn(async fn => fn({ query: jest.fn() })) }));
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
const job = { data: { deliveryId: 'delivery', orderToken: 'token' }, attemptsMade: 0, opts: { attempts: 3 } };

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(tokens.markOrderTokenProcessing).mockResolvedValue(true);
  jest.mocked(tokens.acquireDistributedLock).mockResolvedValue(true);
  jest.mocked(tokens.releaseDistributedLock).mockResolvedValue(undefined);
  jest.mocked(queryOne).mockResolvedValue(null);
  jest.mocked(getDelivery).mockResolvedValue({ id: 'delivery', userId: 'user', orderToken: 'token', status: 'confirmed' } as Awaited<ReturnType<typeof getDelivery>>);
  jest.mocked(stepValidateDelivery).mockResolvedValue({ delivery: { id: 'delivery', userId: 'user', orderToken: 'token' }, user: {}, signal: {} } as Awaited<ReturnType<typeof stepValidateDelivery>>);
  jest.mocked(stepPreOrderRisk).mockResolvedValue({ liveSnapshot: {}, riskCheck: {} } as Awaited<ReturnType<typeof stepPreOrderRisk>>);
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
  expect(stepExecuteOrder).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(), { attempt: 2, maxAttempts: 3 });
  expect(tokens.markOrderTokenProcessed).toHaveBeenCalledWith('token');
});

it.each([false, true])('finalizes terminal failure (unrecoverable=%s)', async unrecoverable => {
  jest.mocked(stepExecuteOrder).mockRejectedValueOnce(unrecoverable ? new UnrecoverableError('blocked') : new Error('exhausted'));
  await expect(processOrder({ ...job, attemptsMade: unrecoverable ? 0 : 2 })).rejects.toThrow();
  expect(tokens.markOrderTokenProcessed).toHaveBeenCalledWith('token');
  expect(updateDeliveryStatus).toHaveBeenCalledWith('delivery', 'order_failed');
  expect(tokens.resetOrderTokenProcessing).not.toHaveBeenCalled();
});

it('preserves broker-accepted orders after an ancillary worker failure', async () => {
  jest.mocked(stepExecuteOrder).mockRejectedValueOnce(new Error('redis cache unavailable'));
  jest.mocked(queryOne).mockResolvedValue({ status: 'filled', brokerOrderId: 'accepted' });
  await processOrder(job);
  expect(updateDeliveryStatus).toHaveBeenCalledWith('delivery', 'completed');
  expect(tokens.markOrderTokenProcessed).toHaveBeenCalledWith('token');
  expect(tokens.resetOrderTokenProcessing).not.toHaveBeenCalled();
});
