import type { Order, OrderStatus } from '../../models/order';
import type { BrokerOrderResult } from '../broker/types';
import { queryOne } from '../../db/postgres';
import { logger } from '../../utils/logger';
import { TradeError } from './errors';
import { applyOrderUpdate } from './order-state';
import { assertSubmissionsEnabled, isBrokerId, orderAccountBinding } from './order-mode';

const unknownMessage = '委托结果待核对，请先在券商端核实，勿重复提交';

export function classifySubmission(order: Order, result?: BrokerOrderResult): Partial<Order> & {status: OrderStatus} {
  const mode = result?.mode;
  const id = result?.brokerOrderId;
  const unknown: Partial<Order> & {status: OrderStatus} = {
    status: 'reconciliation', executionMode: mode === 'B' || mode === 'C' ? null : 'A', failureMessage: unknownMessage,
    ...(isBrokerId(id) ? { brokerOrderId: id } : {}),
  };
  if (!result) return unknown;
  if ((mode === 'B' || mode === 'C') && order.orderRole !== 'exit' && result.success && !id) {
    if (mode === 'B' && !result.deepLink) return unknown;
    return {
      executionMode: mode, localReference: order.id, status: mode === 'B' ? 'handoff' : 'notify_only',
      deepLink: mode === 'B' ? result.deepLink : null, notificationState: mode === 'C' ? 'pending' : null,
    };
  }
  if (!result.success && !id && (result.failureType === 'insufficient_funds' || result.failureType === 'price_deviation')) {
    return { status: 'failed', executionMode: 'A', failureType: result.failureType, failureMessage: result.failureMessage };
  }
  if (mode !== 'A' || !result.success || !isBrokerId(id)) return unknown;
  const status = result.orderStatus ?? 'submitted';
  const qty = result.executedQty ?? (status === 'filled' ? Number(order.quantity) : 0);
  if (!['submitted','partial_filled','filled','cancelled'].includes(status) ||
      !Number.isFinite(qty) || qty < 0 || qty > Number(order.quantity) ||
      !Number.isSafeInteger(Math.round(qty * 1e6)) || Math.round(qty * 1e6) / 1e6 !== qty ||
      (status === 'filled' && qty !== Number(order.quantity)) ||
      (status === 'partial_filled' && (!qty || qty === Number(order.quantity)))) return unknown;
  return { status, executionMode: 'A', brokerOrderId: id, executedPrice: result.executedPrice, filledQuantity: qty };
}

/** A committed sending marker is never a retry ticket, even after a process crash. */
export async function sendOrderOnce(order: Order, send: () => Promise<BrokerOrderResult>): Promise<Order> {
  assertSubmissionsEnabled();
  if (order.accountBinding && order.accountBinding !== await orderAccountBinding(order.userId, order.broker, true)) {
    throw new TradeError(409, 'Broker binding changed; request a fresh confirmation');
  }
  const sending = await queryOne<Order>(`UPDATE orders SET send_state='sending',version=version+1,updated_at=NOW()
    WHERE id=$1 AND user_id=$2 AND intent_id=$3 AND version=$4 AND status='pending'
      AND send_state='prepared' AND broker_order_id IS NULL
      AND (order_role<>'entry' OR EXISTS (
        SELECT 1 FROM signal_deliveries d JOIN signals s ON s.id=d.signal_id
        WHERE d.id=orders.delivery_id AND d.order_token=orders.intent_id AND d.user_id=orders.user_id
          AND d.status='confirmed' AND s.status IN ('generated','sent')
          AND (d.queued_intent IS NULL OR s.expires_at>clock_timestamp())
      )) RETURNING *`,
    [order.id, order.userId, order.intentId, order.version]);
  if (!sending) throw new TradeError(409, 'Order is no longer available to submit', { orderId: order.id });
  let result: BrokerOrderResult | undefined;
  try { result = await send(); } catch { /* The transport cannot establish non-acceptance. */ }
  const fields = classifySubmission(sending, result);
  let saved: Order | null = null;
  try {
    saved = await applyOrderUpdate(sending, fields.status, fields);
  } catch (error) {
    logger.warn('Submission record requires reconciliation', { orderId: order.id, error });
    // Same version predicate protects an acceptance whose COMMIT reply was lost.
    try {
      saved = await applyOrderUpdate(sending, 'reconciliation', {
        executionMode: fields.executionMode, brokerOrderId: fields.brokerOrderId, failureMessage: unknownMessage,
      });
    } catch { /* A stale sending marker is recovered separately. */ }
  }
  if (!saved || saved.status === 'reconciliation') {
    throw new TradeError(409, unknownMessage, { orderId: order.id, status: 'reconciliation' });
  }
  return saved;
}
