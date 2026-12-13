import { getLongbridgeContext } from './connection';
import { executeLongbridgeOrder, cancelLongbridgeOrder } from './order';
import { BrokerOrderUpdate } from '../broker/types';
import { BrokerAdapter } from '../broker/types';
import { getLongbridgeSnapshot, getLongbridgeSnapshotForOrder, invalidateLongbridgeCache } from './position';

export class LongbridgeAdapter implements BrokerAdapter {
  readonly broker = 'longbridge';
  executeOrder = executeLongbridgeOrder;
  cancelOrder = cancelLongbridgeOrder;
  async orderDetail(orderId: string, userId?: string) { return (await getLongbridgeContext(userId)).orderDetail(orderId); }
  async subscribeOrderUpdates(callback: (update: BrokerOrderUpdate) => void, userId?: string) {
    return (await getLongbridgeContext(userId)).subscribeOrderUpdates(callback);
  }
  getAccountSnapshot = getLongbridgeSnapshot;
  getAccountSnapshotForOrder = getLongbridgeSnapshotForOrder;
  invalidatePositionCache = invalidateLongbridgeCache;
}
