import { config } from '../../config';
import { LongbridgeAdapter } from '../longbridge/adapter';
import { FutuAdapter } from '../futu/adapter';
import { BinanceAdapter } from '../binance/adapter';
import { Broker, BrokerAdapter } from './types';

export type { Broker, BrokerAdapter, BrokerOrderResult, BrokerOrderUpdate } from './types';

const adapters: Record<Broker, BrokerAdapter> = {
  longbridge: new LongbridgeAdapter(),
  futu: new FutuAdapter(),
  binance: new BinanceAdapter(),
};

export function getBrokerAdapter(broker: Broker = config.PREFERRED_BROKER): BrokerAdapter {
  const adapter = adapters[broker];
  if (!adapter) throw new Error(`Unsupported broker: ${broker}`);
  return adapter;
}

export function getAccountSnapshot(userId: string, broker: Broker = config.PREFERRED_BROKER, forceRefresh = false) {
  return getBrokerAdapter(broker).getAccountSnapshot(userId, forceRefresh);
}

export function getAccountSnapshotForOrder(userId: string, broker: Broker = config.PREFERRED_BROKER) {
  return getBrokerAdapter(broker).getAccountSnapshotForOrder(userId);
}

export function invalidatePositionCache(userId: string, broker: Broker = config.PREFERRED_BROKER) {
  return getBrokerAdapter(broker).invalidatePositionCache(userId);
}
