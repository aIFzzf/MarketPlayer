import { Order } from '../../models/order';
import { SignalDelivery } from '../../models/signal';
import { updateOrderStatus } from '../../db/queries';
import { publishTradingEvent } from '../notification/events';
import type { BrokerOrderResult } from '../broker/types';
import { setDeliveryStatus } from './lifecycle';
import { TradeError } from './errors';

/** Once the broker call starts, a transport error is not proof of rejection. */
export async function submitOnce(order: Order, delivery: SignalDelivery,
  send: () => Promise<BrokerOrderResult>): Promise<BrokerOrderResult> {
  let result: BrokerOrderResult | undefined;
  try { result = await send(); } catch { /* unknown outcome */ }
  if (result && (result.success || result.failureType === 'insufficient_funds' ||
    result.failureType === 'price_deviation' || result.brokerOrderId)) return result;

  const failureMessage = '委托结果待核对，请先在券商端核实，勿重复提交';
  await updateOrderStatus(order.id, 'reconciliation', { failureMessage });
  await setDeliveryStatus(delivery, 'reconciliation');
  publishTradingEvent('order', { ...order, status: 'reconciliation', failureMessage }, order.userId);
  throw new TradeError(409, failureMessage, { orderId: order.id, status: 'reconciliation' });
}
