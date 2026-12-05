import { executeFutuOrder, cancelFutuOrder } from './order';
import { BrokerAdapter } from '../broker/types';
import { getAccountSnapshot, getAccountSnapshotForOrder, invalidatePositionCache } from './position';

export class FutuAdapter implements BrokerAdapter {
  readonly broker = 'futu';
  executeOrder = executeFutuOrder;
  cancelOrder = cancelFutuOrder;

  getAccountSnapshot(userId: string, forceRefresh = false) {
    return getAccountSnapshot(userId, this.broker, forceRefresh);
  }

  getAccountSnapshotForOrder(userId: string) {
    return getAccountSnapshotForOrder(userId, this.broker);
  }

  invalidatePositionCache(userId: string) {
    return invalidatePositionCache(userId, this.broker);
  }
}
