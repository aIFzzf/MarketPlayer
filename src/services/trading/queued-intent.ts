import { createHash } from 'crypto';
import { config } from '../../config';
import { getBrokerAccount } from '../../db/queries';
import { Signal, SignalDelivery } from '../../models/signal';
import { getLongbridgeCredentials, getLongbridgeOrderMode } from '../longbridge/connection';
import { TradeError } from './errors';

export interface QueuedIntent {
  broker: 'longbridge' | 'futu';
  binding: string;
  symbol: string;
  market: Signal['market'];
  direction: 'buy' | 'sell';
  orderType?: 'LO' | 'MO';
  quantity: number;
  price: number;
  expires: number;
}

export async function queueBinding(userId: string, broker: QueuedIntent['broker']): Promise<string> {
  // An asynchronous worker cannot carry the in-process MCP preview authority.
  if (broker === 'futu') throw new TradeError(409, 'Futu requires direct order preview and confirmation');
  const account = await getBrokerAccount(userId, broker);
  if (!account?.isActive || account.broker !== broker || config.COLD_START_MODE) {
    throw new TradeError(409, 'An active broker binding is required for queued orders');
  }
  const credentials = await getLongbridgeCredentials(userId);
  if (credentials && 'authType' in credentials && credentials.authType === 'oauth_mcp') {
    throw new TradeError(409, 'OAuth trading requires direct order preview and confirmation');
  }
  const mode = await getLongbridgeOrderMode(userId);
  return createHash('sha256').update(JSON.stringify([userId, account.id, account.encryptedCredentials, mode])).digest('hex');
}

export async function verifyQueuedIntent(delivery: SignalDelivery, signal: Signal): Promise<QueuedIntent> {
  const intent = delivery.queuedIntent;
  if (!intent || (intent.orderType != null && !['LO','MO'].includes(intent.orderType)) || intent.broker !== config.PREFERRED_BROKER || intent.symbol !== signal.symbol ||
      intent.market !== signal.market || intent.direction !== (signal.direction === 'long' ? 'buy' : 'sell') ||
      !Number.isFinite(intent.quantity) || intent.quantity <= 0 || !Number.isFinite(intent.price) || intent.price <= 0 ||
      intent.expires !== new Date(signal.expiresAt).getTime() || intent.expires <= Date.now() ||
      intent.binding !== await queueBinding(delivery.userId, intent.broker)) {
    throw new TradeError(409, 'Order terms or binding changed; request fresh confirmation');
  }
  return intent;
}
