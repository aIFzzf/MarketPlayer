jest.mock('../src/queues/remind-queue', () => ({ remindQueue: { add: jest.fn() } }));
jest.mock('../src/queues/steps/order-interact', () => ({}));
jest.mock('discord.js', () => {
  const actual = jest.requireActual('discord.js');
  return {
    ...actual,
    Client: jest.fn(() => ({ isReady: () => false, once: jest.fn(), off: jest.fn(), on: jest.fn(), login: jest.fn(), destroy: jest.fn() })),
  };
});

import { discordRetryDelayMs, startDiscordBotInBackground, stopDiscordBotRetry } from '../src/services/discord/bot';

describe('Discord background reconnect', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => { stopDiscordBotRetry(); jest.useRealTimers(); });

  it('backs off 1, 2, 4, 8 minutes and caps at 15', () => {
    expect([1, 2, 3, 4, 5, 6].map(discordRetryDelayMs)).toEqual([60e3, 120e3, 240e3, 480e3, 900e3, 900e3]);
  });

  it('keeps retrying transient failures until the bot comes online', async () => {
    const start = jest.fn()
      .mockRejectedValueOnce(new Error('Discord login timeout after 20s'))
      .mockRejectedValueOnce(new Error('Opening handshake has timed out'))
      .mockResolvedValueOnce(undefined);
    await expect(startDiscordBotInBackground(start)).resolves.toBe(false);
    expect(start).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(60e3);
    expect(start).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(119e3);
    expect(start).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1e3);
    expect(start).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(60 * 60e3);
    expect(start).toHaveBeenCalledTimes(3);
  });

  it('does not retry an invalid token', async () => {
    const start = jest.fn().mockRejectedValue(Object.assign(new Error('An invalid token was provided.'), { code: 'TokenInvalid' }));
    await startDiscordBotInBackground(start);
    await jest.advanceTimersByTimeAsync(60 * 60e3);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('stops retrying on shutdown', async () => {
    const start = jest.fn().mockRejectedValue(new Error('timeout'));
    await startDiscordBotInBackground(start);
    stopDiscordBotRetry();
    await jest.advanceTimersByTimeAsync(60 * 60e3);
    expect(start).toHaveBeenCalledTimes(1);
  });
});
