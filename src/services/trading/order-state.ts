import type { PoolClient } from 'pg';
import { queryOne, transaction } from '../../db/postgres';
import { publicOrder } from '../../models/order';
import type { Order, OrderStatus, PositionProtection } from '../../models/order';
import type { SignalDelivery } from '../../models/signal';
import { logger } from '../../utils/logger';
import { publishTradingEvent } from '../notification/events';
import { entryDeliveryStatus } from './order-mode';
import { reconcileExitProtection } from './exit-reconciliation';
import { releaseReservation } from './reservations';

interface WriteOptions {
  reread?: boolean;
  leaseToken?: string;
  skipProjection?: boolean;
  evidence?: { actorId: string; reference: string };
}

const terminal = new Set<OrderStatus>(['failed', 'cancelled', 'filled', 'handoff', 'notify_only']);

/** Compare against the snapshot observed by the caller. Never publish a losing write. */
export async function applyOrderUpdate(order: Order, status: OrderStatus, fields: Partial<Order> = {},
  options: WriteOptions = {}): Promise<Order | null> {
  const adjudicating = !!options.evidence && order.reviewRequired === true;
  if (order.reviewRequired && !adjudicating) return null;
  const priorQty = Number(order.filledQuantity ?? 0);
  const qty = Number(fields.filledQuantity ?? (status === 'filled' ? order.quantity : priorQty));
  const total = Number(order.quantity);
  const storedUnits = Math.round(qty * 1e6);
  const conflicted = !Number.isFinite(total) || total <= 0 || !Number.isSafeInteger(storedUnits) ||
    storedUnits / 1e6 !== qty || qty < 0 || qty > total ||
    (status === 'partial_filled' && qty === total) ||
    (!adjudicating && terminal.has(order.status) && qty > priorQty) ||
    (status === 'filled' && qty !== total) ||
    (!adjudicating && terminal.has(order.status) && order.status !== 'filled' && status === 'filled');
  if (conflicted) {
    // Freeze the amount and business status. Increment the version so an
    // in-flight normal report cannot race a human resolving the dispute.
    const disputed = await queryOne<Order>(`WITH disputed AS (
      UPDATE orders SET review_required=TRUE, version=version+1, updated_at=NOW(),
        failure_message='券商累计成交与已记录数量冲突，请核对回执'
      WHERE id=$1 AND version=$2 AND user_id=$3 AND NOT review_required
        AND ($4::uuid IS NULL OR (poll_lease_token=$4 AND poll_lease_until>clock_timestamp()))
      RETURNING *
    ), held AS (
      UPDATE order_reservations r SET released_at=NULL,release_reason=NULL,
        reserved_cash=COALESCE(r.initial_cash,r.reserved_cash), reserved_units=COALESCE(r.initial_units,r.reserved_units)
      FROM disputed d WHERE d.intent_id=r.intent_id AND r.released_at IS NOT NULL
    ), logged AS (
      INSERT INTO order_review_issues(order_id,reason,previous_status,previous_reference)
      SELECT id,'conflicting_fill',status,broker_order_id FROM disputed
      ON CONFLICT (order_id,reason) DO UPDATE SET resolved_at=NULL, recorded_at=NOW(),
        previous_status=EXCLUDED.previous_status,previous_reference=EXCLUDED.previous_reference
    ) SELECT * FROM disputed`, [order.id, order.version, order.userId, options.leaseToken]);
    if (disputed) publishTradingEvent('order', publicOrder(disputed), disputed.userId);
    return null;
  }
  if (status === 'pending' || (!adjudicating && terminal.has(order.status)) || (order.status === 'partial_filled' && status === 'submitted')) return null;
  if (qty < priorQty && !['cancelled','failed'].includes(status)) return null;
  if (status === 'submitted' && qty > 0) status = qty === total ? 'filled' : 'partial_filled';
  if (status === 'partial_filled' && qty <= 0) return null;
  const price = Number(fields.executedPrice);
  const hasPrice = Number.isFinite(price) && price > 0 && qty >= priorQty;
  if (!adjudicating && status === order.status && qty <= priorQty && (!hasPrice || price === Number(order.executedPrice)) &&
      !fields.brokerOrderId && !fields.failureMessage) return null;
  const sendState = status === 'reconciliation' ? 'unknown' : 'settled';
  let protection: PositionProtection | undefined;
  let delivery: SignalDelivery | null = null;
  const persist = async (client: PoolClient) => {
    const row = await queryOne<Order>(`UPDATE orders SET
      status=$3, review_required=FALSE, filled_quantity=GREATEST(filled_quantity, $4), executed_price=COALESCE($5,executed_price),
      broker_order_id=COALESCE($6,broker_order_id), execution_mode=COALESCE($7,execution_mode),
      deep_link=COALESCE($8,deep_link), local_reference=COALESCE($9,local_reference),
      failure_type=$10, failure_message=$11, send_state=$12, notification_state=COALESCE($13,notification_state),
      updated_at=NOW(), version=version+1
      WHERE id=$1 AND version=$2 AND status=$14 AND user_id=$15
        AND ($16::uuid IS NULL OR (poll_lease_token=$16 AND poll_lease_until>clock_timestamp()))
      RETURNING *`, [order.id, order.version, status, qty, hasPrice ? price : null, fields.brokerOrderId,
      fields.executionMode, fields.deepLink, fields.localReference, fields.failureType, fields.failureMessage, sendState,
      fields.notificationState, order.status, order.userId, options.leaseToken], client);
    if (!row) return null;
    if (options.evidence) {
      await client.query(`INSERT INTO order_reconciliation_log
        (order_id,version,actor_id,evidence_ref,resolution,filled_quantity) VALUES($1,$2,$3,$4,$5,$6)`,
        [row.id,row.version,options.evidence.actorId,options.evidence.reference,status,row.filledQuantity]);
      await client.query('UPDATE order_review_issues SET resolved_at=NOW() WHERE order_id=$1 AND resolved_at IS NULL', [row.id]);
    }
    if (row.orderRole === 'exit') {
      protection = await reconcileExitProtection(client, row);
    } else if (row.orderRole === 'entry') {
      delivery = await queryOne<SignalDelivery>(`UPDATE signal_deliveries SET status=$2
        WHERE id=$1 AND status IS DISTINCT FROM $2 AND user_id=$3 RETURNING *`,
        [row.deliveryId,entryDeliveryStatus(row),row.userId], client);
    }
    await releaseReservation(client, row);
    return row;
  };
  const updated = await transaction(persist);
  if (!updated) {
    // Retry only a broker event after a concurrent write. A lease, manual
    // resolution or initial send is valid only for the exact observed version.
    if (!options.leaseToken && !options.evidence && !options.reread && order.status !== 'pending') {
      const fresh = await queryOne<Order>('SELECT * FROM orders WHERE id=$1 AND user_id=$2', [order.id,order.userId]);
      if (fresh && fresh.version !== order.version && fresh.brokerOrderId === order.brokerOrderId &&
          fresh.accountBinding === order.accountBinding && fresh.status !== 'reconciliation') {
        return applyOrderUpdate(fresh, status, fields, { ...options, reread: true });
      }
    }
    return null;
  }
  try {
    publishTradingEvent('order', publicOrder(updated), updated.userId);
    if (delivery) publishTradingEvent('delivery', delivery, updated.userId);
    if (protection) publishTradingEvent('protection', protection, updated.userId);
  } catch (error) { logger.warn('Committed order event deferred', error); }
  if (!options.skipProjection && updated.broker === 'longbridge' &&
      ['entry','stop_loss'].includes(updated.orderRole ?? 'entry')) {
    try {
      const { slTpEngine } = await import('../sl-tp/engine');
      await slTpEngine.projectOrder(updated);
    } catch (error) { logger.warn('Committed protection update deferred', error); }
  }
  return updated;
}
