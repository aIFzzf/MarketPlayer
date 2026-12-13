import { checkExpiredDeliveries, startExpiryChecker } from '../src/services/scheduler/expiry-checker';
import { query } from '../src/db/postgres';
import { redisClient } from '../src/db/redis';
import { editMessage } from '../src/services/discord/bot';
import { publishTradingEvent } from '../src/services/notification/events';
import cron from 'node-cron';

jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../src/db/postgres', () => ({ query: jest.fn() }));
jest.mock('../src/db/redis', () => ({ redisClient: { del: jest.fn() } }));
jest.mock('../src/services/discord/bot', () => ({ editMessage: jest.fn() }));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const expired = { id: 'delivery', userId: 'owner', status: 'expired', orderToken: 'token',
  discordMessageId: 'message', discordChannelId: 'channel', expiredAt: new Date() };
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(query).mockResolvedValue([expired]);
  jest.mocked(redisClient.del).mockResolvedValue(1);
  jest.mocked(editMessage).mockResolvedValue(undefined);
});

it('atomically expires only pending deliveries and publishes an owner-scoped event', async () => {
  await checkExpiredDeliveries();
  expect(query).toHaveBeenCalledWith(expect.stringMatching(/UPDATE signal_deliveries[\s\S]*d.status = 'pending'[\s\S]*s.expires_at <= NOW\(\)[\s\S]*RETURNING d\.\*/));
  expect(publishTradingEvent).toHaveBeenCalledWith('delivery', expired, 'owner');
  expect(redisClient.del).toHaveBeenCalledWith('order:token:token');
  expect(editMessage).toHaveBeenCalledWith('channel', 'message', expect.anything());
});

it('publishes no event when confirmation already won the claim', async () => {
  jest.mocked(query).mockResolvedValue([]);
  await checkExpiredDeliveries();
  expect(publishTradingEvent).not.toHaveBeenCalled();
});

it('continues expiry fanout and token cleanup after a message edit fails', async () => {
  jest.mocked(query).mockResolvedValue([expired, { ...expired, id: 'second', userId: 'other' }]);
  jest.mocked(editMessage).mockRejectedValue(new Error('Discord down'));
  await checkExpiredDeliveries();
  expect(publishTradingEvent).toHaveBeenCalledTimes(2);
  expect(redisClient.del).toHaveBeenCalledTimes(2);
});

it('schedules expiry checks every minute', () => {
  startExpiryChecker();
  expect(cron.schedule).toHaveBeenCalledWith('* * * * *', expect.any(Function));
});
