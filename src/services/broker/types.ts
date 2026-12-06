import { Order, OrderStatus, FailureType } from '../../models/order';
import { User } from '../../models/user';
import { AccountSnapshot } from '../../models/position';

export type Broker = 'longbridge' | 'futu' | 'binance';

export interface BrokerOrderResult {
  success: boolean;
  mode: 'A' | 'B' | 'C';
  brokerOrderId?: string;
  executedPrice?: number;
  executedQty?: number;
  orderStatus?: OrderStatus;
  failureType?: FailureType;
  failureMessage?: string;
  deepLink?: string;
}

export interface BrokerOrderUpdate {
  orderId: string;
  status: OrderStatus;
  executedPrice?: number;
  filledQuantity: number;
}

export interface BrokerAdapter {
  /** Validate the binding and return a request-scoped direct execution adapter. */
  prepareOrder?(userId: string): Promise<BrokerAdapter>;
  executeOrder(user: User, order: Order): Promise<BrokerOrderResult>;
  cancelOrder(user: User, brokerOrderId: string): Promise<BrokerOrderResult>;
  orderDetail?(brokerOrderId: string, userId?: string): Promise<BrokerOrderUpdate>;
  subscribeOrderUpdates?(callback: (update: BrokerOrderUpdate) => void, userId?: string): Promise<() => Promise<void>>;
  readonly broker: Broker;
  getAccountSnapshot(userId: string, forceRefresh?: boolean): Promise<AccountSnapshot>;
  getAccountSnapshotForOrder(userId: string): Promise<AccountSnapshot>;
  invalidatePositionCache(userId: string): Promise<void>;
}
