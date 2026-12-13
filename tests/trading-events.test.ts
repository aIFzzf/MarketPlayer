import { EventEmitter } from 'events';
import type { RedisClientType } from 'redis';
import { TradingEventBus } from '../src/services/notification/events';

jest.mock('../src/utils/logger', () => ({ logger: { warn: jest.fn() } }));

// Simulated Redis transport shared by independent event-bus instances/processes.
const transport = new EventEmitter();
class Subscriber extends EventEmitter {
  isOpen = false;
  isReady = false;
  listenersByChannel = new Map<string, (message: string) => void>();
  connect = jest.fn(async () => { this.isOpen = true; this.isReady = true; });
  subscribe = jest.fn(async (channel: string, receive: (message: string) => void) => {
    this.listenersByChannel.set(channel, receive);
    transport.on(channel, receive);
  });
  disconnect = jest.fn(async () => {
    this.isOpen = false; this.isReady = false;
    for (const [channel, listener] of this.listenersByChannel) transport.off(channel, listener);
  });
  quit = jest.fn(async () => this.disconnect());
}
function publisher() {
  const subscriber = new Subscriber();
  const client = { isReady: true,
    duplicate: jest.fn(() => subscriber),
    publish: jest.fn(async (channel: string, value: string) => { transport.emit(channel, value); return 1; }),
  };
  return { client, subscriber, redis: client as unknown as RedisClientType };
}
let buses: TradingEventBus[];
beforeEach(() => { buses = []; transport.removeAllListeners(); });
afterEach(async () => { await Promise.all(buses.map(bus => bus.stop())); });
function bus() { const instance = new TradingEventBus(); buses.push(instance); return instance; }

it('uses local fanout safely without initialized Redis and supports unsubscribe', async () => {
  const events = bus();
  await events.start();
  const listener = jest.fn();
  const off = events.subscribe(listener);
  events.publish('delivery', { id: 1 }, 'owner');
  expect(listener).toHaveBeenCalledWith(expect.objectContaining({ type: 'delivery', userId: 'owner', timestamp: expect.any(String) }));
  off(); off();
  events.publish('order', {});
  expect(listener).toHaveBeenCalledTimes(1);
});

it('isolates a failing local listener', () => {
  const events = bus();
  events.subscribe(() => { throw new Error('listener failed'); });
  const listener = jest.fn();
  events.subscribe(listener);
  expect(() => events.publish('quote', {})).not.toThrow();
  expect(listener).toHaveBeenCalledTimes(1);
});

it('fans out cross-process events exactly once, preserving ownership and without rebroadcast loops', async () => {
  const first = bus(); const second = bus();
  const a = publisher(); const b = publisher();
  await Promise.all([first.start(a.redis), second.start(b.redis)]);
  const local = jest.fn(); const remote = jest.fn();
  first.subscribe(local); second.subscribe(remote);
  first.publish('order', { id: 'entry' }, 'owner');
  expect(local).toHaveBeenCalledTimes(1);
  expect(remote).toHaveBeenCalledTimes(1);
  expect(remote).toHaveBeenCalledWith(local.mock.calls[0][0]);
  expect(b.client.publish).not.toHaveBeenCalled();
});

it('keeps local delivery working when Redis is offline or publishing fails', async () => {
  const events = bus(); const redis = publisher();
  await events.start(redis.redis);
  const listener = jest.fn(); events.subscribe(listener);
  redis.client.isReady = false;
  events.publish('signal', {});
  expect(redis.client.publish).not.toHaveBeenCalled();
  redis.client.isReady = true;
  redis.client.publish.mockRejectedValueOnce(new Error('Redis down'));
  events.publish('delivery', {}, 'owner');
  await events.stop();
  expect(listener).toHaveBeenCalledTimes(2);
  expect(redis.subscriber.quit).toHaveBeenCalledTimes(1);
});

it('falls back locally when the subscription connection fails and closes that connection', async () => {
  const events = bus(); const redis = publisher();
  redis.subscriber.connect.mockImplementationOnce(async () => { redis.subscriber.isOpen = true; throw new Error('cannot connect'); });
  await expect(events.start(redis.redis)).resolves.toBeUndefined();
  const listener = jest.fn(); events.subscribe(listener);
  events.publish('news', {});
  expect(listener).toHaveBeenCalledTimes(1);
  expect(redis.subscriber.disconnect).toHaveBeenCalledTimes(1);
  expect(redis.client.publish).not.toHaveBeenCalled();
});

it('ignores malformed messages and invalid event envelopes', async () => {
  const events = bus(); const redis = publisher();
  await events.start(redis.redis);
  const listener = jest.fn(); events.subscribe(listener);
  const receive = redis.subscriber.subscribe.mock.calls[0][1];
  for (const value of ['invalid JSON', 'null', '{}', JSON.stringify({ origin: 'remote', event: { type: 'not-an-event' } }),
    JSON.stringify({ origin: 'remote', event: { type: 'order', timestamp: 'now', data: {}, userId: 5 } })]) receive(value);
  expect(listener).not.toHaveBeenCalled();
});

it('starts once concurrently, shuts down idempotently, and can restart', async () => {
  const events = bus(); const redis = publisher();
  await Promise.all([events.start(redis.redis), events.start(redis.redis)]);
  expect(redis.client.duplicate).toHaveBeenCalledTimes(1);
  await events.stop(); await events.stop();
  expect(redis.subscriber.quit).toHaveBeenCalledTimes(1);
  const next = publisher();
  await events.start(next.redis);
  expect(next.subscriber.subscribe).toHaveBeenCalledTimes(1);
});

it('falls back locally if creating a Redis subscription client throws', async () => {
  const events = bus(); const redis = publisher();
  redis.client.duplicate.mockImplementationOnce(() => { throw new Error('client closed'); });
  await expect(events.start(redis.redis)).resolves.toBeUndefined();
  const listener = jest.fn(); events.subscribe(listener);
  events.publish('delivery', {}, 'owner');
  expect(listener).toHaveBeenCalledTimes(1);
});
