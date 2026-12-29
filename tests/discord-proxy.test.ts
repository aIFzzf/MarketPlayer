import { ProxyAgent } from 'undici';

const mockRestPost = jest.fn();
const mockSetToken = jest.fn(() => ({ post: mockRestPost }));
const mockRestCtor = jest.fn((_options?: unknown) => ({ setToken: mockSetToken }));
let clientReady = false;
const mockUsersFetch = jest.fn();
const mockClientCtor = jest.fn((options?: unknown) => ({
  options,
  isReady: () => clientReady,
  once: jest.fn(),
  on: jest.fn(),
  login: jest.fn(),
  destroy: jest.fn(),
  users: { fetch: mockUsersFetch },
  channels: { fetch: jest.fn() },
}));

// The proxy tests never enqueue reminders. Importing the real worker here
// would connect to the developer's Redis instance and keep Jest running.
jest.mock('../src/queues/remind-queue', () => ({ remindQueue: { add: jest.fn() } }));

jest.mock('discord.js', () => {
  const actual = jest.requireActual('discord.js');
  return {
    ...actual,
    Client: mockClientCtor,
    REST: mockRestCtor,
  };
});

import {
  buildDiscordRestOptions,
  isDiscordSnowflake,
  resetDiscordProxyCacheForTests,
  resolveDiscordProxyUrl,
  sendSignalToUser,
} from '../src/services/discord/bot';

describe('Discord REST proxy support', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    clientReady = false;
    resetDiscordProxyCacheForTests();
    mockRestCtor.mockClear();
    mockSetToken.mockClear();
    mockRestPost.mockReset();
    mockUsersFetch.mockReset();
    delete process.env.https_proxy;
    delete process.env.HTTPS_PROXY;
    delete process.env.http_proxy;
    delete process.env.HTTP_PROXY;
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  test('wires discordClient with default REST options on import', () => {
    expect(mockClientCtor).toHaveBeenCalledTimes(1);
    const clientOpts = mockClientCtor.mock.calls[0]?.[0] as { rest?: { version?: string } };
    expect(clientOpts?.rest).toEqual({ version: '10' });
  });

  test('resolves HTTPS/HTTP proxy URLs and ignores non-HTTP or malformed values', () => {
    expect(resolveDiscordProxyUrl({ https_proxy: 'http://127.0.0.1:7897' })).toBe('http://127.0.0.1:7897');
    expect(resolveDiscordProxyUrl({ HTTP_PROXY: 'https://proxy.internal:8443' })).toBe('https://proxy.internal:8443');
    expect(resolveDiscordProxyUrl({ https_proxy: 'socks5://127.0.0.1:7897' })).toBeUndefined();
    expect(resolveDiscordProxyUrl({ https_proxy: 'not-a-valid-url' })).toBeUndefined();
  });

  test('respects NO_PROXY / no_proxy overrides for Discord hosts', () => {
    expect(resolveDiscordProxyUrl({
      https_proxy: 'http://127.0.0.1:7897',
      NO_PROXY: 'localhost,discord.com',
    })).toBeUndefined();
    expect(resolveDiscordProxyUrl({
      https_proxy: 'http://127.0.0.1:7897',
      no_proxy: '.discordapp.com',
    })).toBeUndefined();
    expect(resolveDiscordProxyUrl({
      https_proxy: 'http://127.0.0.1:7897',
      NO_PROXY: '*',
    })).toBeUndefined();
    expect(resolveDiscordProxyUrl({
      https_proxy: 'http://127.0.0.1:7897',
      NO_PROXY: 'localhost,127.0.0.1',
    })).toBe('http://127.0.0.1:7897');
  });

  test('builds REST options with cached ProxyAgent outside test mode and omits it in test mode', () => {
    expect(buildDiscordRestOptions({
      NODE_ENV: 'test',
      https_proxy: 'http://127.0.0.1:7897',
    })).toEqual({ version: '10' });

    const first = buildDiscordRestOptions({
      NODE_ENV: 'production',
      https_proxy: 'http://127.0.0.1:7897',
    });
    const second = buildDiscordRestOptions({
      NODE_ENV: 'production',
      https_proxy: 'http://127.0.0.1:7897',
    });

    expect(first.version).toBe('10');
    expect(first.agent).toBeInstanceOf(ProxyAgent);
    expect(second.agent).toBe(first.agent);
  });

  test('sendSignalToUser passes proxy-aware REST options when falling back to REST DM', async () => {
    process.env.NODE_ENV = 'production';
    process.env.https_proxy = 'http://127.0.0.1:7897';
    clientReady = true;
    mockUsersFetch.mockRejectedValueOnce(new Error('gateway fetch failed'));
    mockRestPost
      .mockResolvedValueOnce({ id: 'dm-channel-1' })
      .mockResolvedValueOnce({ id: 'dm-message-1' });

    const receipt = await sendSignalToUser('1028509142110978089', 'Test alert');

    expect(receipt).toEqual({ messageId: 'dm-message-1', channelId: 'dm-channel-1' });
    expect(mockRestCtor).toHaveBeenCalledTimes(1);
    const passedOptions = mockRestCtor.mock.calls[0]?.[0] as { version?: string; agent?: unknown };
    expect(passedOptions?.version).toBe('10');
    expect(passedOptions?.agent).toBeInstanceOf(ProxyAgent);
    expect(mockRestPost).toHaveBeenCalledTimes(2);
  });

  test('isDiscordSnowflake validates 17-20 digit numeric IDs and rejects synthetic/malformed IDs', () => {
    expect(isDiscordSnowflake('1028509142110978089')).toBe(true);
    expect(isDiscordSnowflake(' 1028509142110978089 ')).toBe(true);
    expect(isDiscordSnowflake('paper-bt-weekly-momentum-reserve')).toBe(false);
    expect(isDiscordSnowflake('paper-backtest-fib-pullback')).toBe(false);
    expect(isDiscordSnowflake('test_user_123')).toBe(false);
    expect(isDiscordSnowflake('12345')).toBe(false);
    expect(isDiscordSnowflake('')).toBe(false);
    expect(isDiscordSnowflake(null)).toBe(false);
  });

  test('sendSignalToUser skips gateway and REST calls for non-snowflake user IDs', async () => {
    clientReady = true;
    for (const invalidId of ['paper-bt-weekly-momentum', 'paper-backtest-fib-pullback', 'test_user_123', '']) {
      await expect(sendSignalToUser(invalidId, 'Test alert')).resolves.toBeNull();
    }
    expect(mockUsersFetch).not.toHaveBeenCalled();
    expect(mockRestCtor).not.toHaveBeenCalled();
    expect(mockRestPost).not.toHaveBeenCalled();
  });
});
