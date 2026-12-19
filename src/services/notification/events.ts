import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import type { RedisClientType } from 'redis';
import { logger } from '../../utils/logger';

export type TradingEventType = 'quote' | 'signal' | 'news' | 'order' | 'protection' | 'delivery' | 'daily_review' | 'pre_market';
export interface TradingEvent {
  type: TradingEventType;
  data: unknown;
  userId?: string;
  timestamp: string;
}

const channel = 'market-player:trading-events:v1';
const eventTypes: TradingEventType[] = ['quote', 'signal', 'news', 'order', 'protection', 'delivery', 'daily_review', 'pre_market'];

/** Local delivery is immediate. Redis transports events to other processes only. */
export class TradingEventBus {
  private readonly events = new EventEmitter();
  private readonly origin = randomUUID();
  private publisher?: RedisClientType;
  private subscriber?: RedisClientType;
  private starting?: Promise<void>;
  private readonly pending = new Set<Promise<unknown>>();

  constructor() { this.events.setMaxListeners(0); }

  private emit(event: TradingEvent): void {
    for (const listener of this.events.listeners('event')) {
      try { listener(event); } catch (error) { logger.warn('Trading event listener failed', error); }
    }
  }

  publish(type: TradingEventType, data: unknown, userId?: string): void {
    const event: TradingEvent = { type, data, userId, timestamp: new Date().toISOString() };
    this.emit(event);
    if (!this.publisher?.isReady) return;
    try {
      const publishing = this.publisher.publish(channel, JSON.stringify({ origin: this.origin, event }))
        .catch(error => { logger.warn('Trading event Redis publish failed; local delivery completed', error); });
      this.pending.add(publishing);
      void publishing.finally(() => this.pending.delete(publishing));
    } catch (error) { logger.warn('Trading event Redis serialization/publish failed', error); }
  }

  subscribe(listener: (event: TradingEvent) => void): () => void {
    this.events.on('event', listener);
    return () => { this.events.off('event', listener); };
  }

  // Explicit initialization avoids network access on import, including in tests.
  // Reuse the application's publisher and own a separate subscription connection.
  async start(publisher?: RedisClientType): Promise<void> {
    if (!publisher?.isReady || this.publisher) return;
    if (this.starting) return this.starting;
    this.starting = this.connect(publisher);
    try { await this.starting; } finally { this.starting = undefined; }
  }

  private async connect(publisher: RedisClientType): Promise<void> {
    let subscriber: RedisClientType | undefined;
    try {
      subscriber = publisher.duplicate({ socket: { reconnectStrategy: false, connectTimeout: 2000 } });
      this.subscriber = subscriber;
      subscriber.on('error', error => logger.warn('Trading event Redis subscriber unavailable; local fanout remains active', error));
      await subscriber.connect();
      await subscriber.subscribe(channel, message => {
        try {
          const payload: unknown = JSON.parse(message);
          if (!payload || typeof payload !== 'object' || !('origin' in payload) || typeof payload.origin !== 'string' || !('event' in payload) || payload.origin === this.origin) return;
          const event = payload.event;
          if (!event || typeof event !== 'object' || !('type' in event) || !eventTypes.includes(event.type as TradingEventType) ||
            !('timestamp' in event) || typeof event.timestamp !== 'string' || !('data' in event) ||
            ('userId' in event && typeof event.userId !== 'string')) return;
          this.emit(event as TradingEvent);
        } catch (error) { logger.warn('Invalid trading event Redis message ignored', error); }
      });
      this.publisher = publisher;
    } catch (error) {
      logger.warn('Trading event Redis startup failed; using local fanout', error);
      if (subscriber?.isOpen) await subscriber.disconnect().catch(() => {});
      this.subscriber = undefined;
    }
  }

  async stop(): Promise<void> {
    await this.starting;
    this.publisher = undefined;
    await Promise.allSettled([...this.pending]);
    const subscriber = this.subscriber;
    this.subscriber = undefined;
    if (subscriber?.isOpen) {
      try {
        if (subscriber.isReady) await subscriber.quit();
        else await subscriber.disconnect();
      } catch (error) {
        logger.warn('Trading event Redis shutdown failed', error);
        if (subscriber.isOpen) await subscriber.disconnect().catch(() => {});
      }
    }
  }
}

const bus = new TradingEventBus();
export function publishTradingEvent(type: TradingEventType, data: unknown, userId?: string): void { bus.publish(type, data, userId); }
export function subscribeTradingEvents(listener: (event: TradingEvent) => void): () => void { return bus.subscribe(listener); }
export async function startTradingEventBus(publisher?: RedisClientType): Promise<void> { await bus.start(publisher); }
export async function closeTradingEventBus(): Promise<void> { await bus.stop(); }
