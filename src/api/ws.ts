import { Server, IncomingMessage } from 'http';
import { Duplex } from 'stream';
import WebSocket, { WebSocketServer } from 'ws';
import { z } from 'zod';
import { AuthPayload, verifyToken, resolveTradingAuth } from './auth';
import { subscribeQuotes, UnsubscribeQuotes } from '../services/market-data';
import { subscribeTradingEvents, TradingEvent } from '../services/notification/events';
import { logger } from '../utils/logger';

const subscriptionSchema = z.object({
  type: z.enum(['subscribe', 'unsubscribe']), market: z.enum(['us', 'hk', 'a', 'btc']),
  symbols: z.array(z.string().trim().min(1).max(32)).min(1).max(50),
}).strict();

/** /ws?token=JWT, Authorization: Bearer JWT, or Sec-WebSocket-Protocol: JWT.
 * Browsers may also offer ['bearer', JWT]; only the marker is negotiated back.
 * Messages: {type:'subscribe'|'unsubscribe', market:'us', symbols:['AAPL']}.
 * Events: {type, data, timestamp}; private events are delivered only to their owner.
 */
export type TradingWebSocketHub = WebSocketServer & { shutdown(): Promise<void> };

export function attachWebSocketHub(server: Server): TradingWebSocketHub {
  const hub = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024,
    handleProtocols: protocols => protocols.has('bearer') ? 'bearer' : protocols.values().next().value ?? false,
  }) as TradingWebSocketHub;
  const pendingCleanup = new Set<Promise<void>>();
  let shutdownTask: Promise<void> | undefined;
  let shuttingDown = false;
  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname !== '/ws' || shuttingDown) { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return; }
      const bearer = request.headers.authorization;
      const protocols = request.headers['sec-websocket-protocol']?.split(',').map(value => value.trim()) ?? [];
      const protocolToken = protocols.find(value => value !== 'bearer');
      const auth = verifyToken(bearer?.startsWith('Bearer ') ? bearer.slice(7)
        : url.searchParams.get('token') ?? protocolToken ?? '');
      void resolveTradingAuth(auth).then(identity => {
        if (socket.destroyed || shuttingDown) { socket.destroy(); return; }
        hub.handleUpgrade(request, socket, head, ws => { hub.emit('connection', ws, request, identity); });
      }).catch(() => { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); });
    } catch {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    }
  };
  server.on('upgrade', upgrade);
  hub.on('connection', (socket: WebSocket, _request: IncomingMessage, auth: AuthPayload) => {
    const subscriptions = new Map<string, UnsubscribeQuotes>();
    let operations: Promise<void> = Promise.resolve();
    let alive = true;
    const send = (event: unknown): void => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > 1024 * 1024) { socket.terminate(); return; }
      socket.send(JSON.stringify(event));
    };
    const offEvents = subscribeTradingEvents((event: TradingEvent) => {
      if (!event.userId || event.userId === auth.userId) send(event);
    });
    const expiry = auth.exp === undefined ? undefined : setTimeout(() => {
      socket.close(1008, 'Token expired');
    }, Math.min(Math.max(0, auth.exp * 1000 - Date.now()), 2_147_483_647));
    expiry?.unref();
    const heartbeat = setInterval(() => {
      if (!alive) { socket.terminate(); return; }
      alive = false;
      socket.ping();
    }, 30_000);
    heartbeat.unref();
    socket.on('pong', () => { alive = true; });
    socket.on('message', raw => {
      // Serialize subscription changes so close/unsubscribe cannot leak an in-flight subscription.
      operations = operations.then(async () => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const parsed = subscriptionSchema.parse(JSON.parse(raw.toString()));
        for (const symbol of [...new Set(parsed.symbols)]) {
          const key = `${parsed.market}:${symbol.toUpperCase()}`;
          if (parsed.type === 'unsubscribe') {
            await subscriptions.get(key)?.();
            subscriptions.delete(key);
          } else if (!subscriptions.has(key)) {
            if (subscriptions.size >= 50) throw new Error('Subscription limit reached');
            const unsubscribe = await subscribeQuotes([symbol], parsed.market, quote => {
              send({ type: 'quote', data: quote, timestamp: new Date().toISOString() });
            });
            subscriptions.set(key, unsubscribe);
          }
        }
        send({ type: 'subscribed', data: { subscriptions: [...subscriptions.keys()] } });
      }).catch(() => { send({ type: 'error', data: { message: 'Invalid or unavailable subscription' } }); });
    });
    socket.on('error', error => { logger.warn('WebSocket client error', error.message); });
    socket.once('close', () => {
      offEvents();
      clearInterval(heartbeat);
      if (expiry) clearTimeout(expiry);
      const cleanup = operations.then(async () => {
        await Promise.allSettled([...subscriptions.values()].map(unsubscribe => unsubscribe()));
        subscriptions.clear();
      });
      pendingCleanup.add(cleanup);
      void cleanup.finally(() => pendingCleanup.delete(cleanup));
    });
    send({ type: 'ready', data: { userId: auth.userId } });
  });
  hub.once('close', () => { shuttingDown = true; server.off('upgrade', upgrade); });
  hub.shutdown = () => {
    if (shutdownTask) return shutdownTask;
    shuttingDown = true;
    server.off('upgrade', upgrade);
    for (const client of hub.clients) client.terminate();
    shutdownTask = new Promise<void>((resolve, reject) => {
      hub.close(error => error && error.message !== 'The server is not running' ? reject(error) : resolve());
    }).then(async () => { await Promise.allSettled([...pendingCleanup]); });
    return shutdownTask;
  };
  server.once('close', () => { void hub.shutdown().catch(error => logger.warn('WebSocket shutdown failed', error)); });
  return hub;
}
