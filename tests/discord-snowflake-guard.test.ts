import { REST, Routes, type User } from 'discord.js';
import { discordClient, isValidDiscordSnowflake, sendSignalToUser } from '../src/services/discord/bot';
import { logger } from '../src/utils/logger';

jest.mock('../src/config', () => ({ config: { DISCORD_BOT_TOKEN: 'test-token' } }));
jest.mock('../src/queues/steps/order-interact', () => ({}));
jest.mock('../src/queues/remind-queue', () => ({}));
jest.mock('../src/utils/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() } }));

const snowflake = '123456789012345678';
const paperId = 'paper-bt-weekly-momentum-m03';

describe('isValidDiscordSnowflake', () => {
  it.each([
    '1'.repeat(17),
    snowflake,
    '1'.repeat(19),
    '1'.repeat(20),
    ` \t${snowflake}\n`,
  ])('accepts %p', userId => {
    expect(isValidDiscordSnowflake(userId)).toBe(true);
  });

  it.each([
    paperId,
    '',
    '   ',
    '1'.repeat(16),
    '1'.repeat(21),
    '12345678901234567x',
    null,
    undefined,
  ])('rejects %p', userId => {
    expect(isValidDiscordSnowflake(userId)).toBe(false);
  });
});

describe('sendSignalToUser', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(discordClient, 'isReady').mockReturnValue(true);
    jest.spyOn(discordClient.users, 'fetch').mockRejectedValue(new Error('Unexpected gateway fetch'));
    jest.spyOn(REST.prototype, 'post').mockResolvedValue({});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  it.each([paperId, ''])('warns and skips %p before contacting Discord', async userId => {
    await expect(sendSignalToUser(userId, 'Test alert')).resolves.toBeNull();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/skipping.*non-snowflake/i));
    expect(discordClient.isReady).not.toHaveBeenCalled();
    expect(discordClient.users.fetch).not.toHaveBeenCalled();
    expect(REST.prototype.post).not.toHaveBeenCalled();
  });

  it.each([snowflake, ` ${snowflake} `])('sends a gateway DM for %p', async userId => {
    const send = jest.fn().mockResolvedValue({ id: 'message', channelId: 'channel' });
    const user: Pick<User, 'createDM'> = { createDM: jest.fn().mockResolvedValue({ send }) };
    jest.mocked(discordClient.users.fetch).mockResolvedValueOnce(user as User);

    await expect(sendSignalToUser(userId, 'Test alert')).resolves.toEqual({
      messageId: 'message', channelId: 'channel',
    });
    expect(discordClient.users.fetch).toHaveBeenCalledWith(snowflake);
    expect(send).toHaveBeenCalledWith('Test alert');
    expect(REST.prototype.post).not.toHaveBeenCalled();
  });

  it('creates the REST DM using the trimmed snowflake when the gateway is offline', async () => {
    jest.mocked(discordClient.isReady).mockReturnValue(false);
    jest.mocked(REST.prototype.post)
      .mockResolvedValueOnce({ id: 'channel' })
      .mockResolvedValueOnce({ id: 'message' });

    await expect(sendSignalToUser(`\t${snowflake}\n`, 'Test alert')).resolves.toEqual({
      messageId: 'message', channelId: 'channel',
    });
    expect(REST.prototype.post).toHaveBeenNthCalledWith(1, Routes.userChannels(), {
      body: { recipient_id: snowflake },
    });
    expect(REST.prototype.post).toHaveBeenNthCalledWith(2, Routes.channelMessages('channel'), {
      body: { content: 'Test alert' },
    });
  });
});
