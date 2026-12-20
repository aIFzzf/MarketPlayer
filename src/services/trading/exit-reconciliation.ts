import type { PoolClient } from 'pg';
import { query, queryOne, transaction } from '../../db/postgres';
import { createOrder } from '../../db/queries';
import type { Order, PositionProtection } from '../../models/order';
import type { AccountSnapshot } from '../../models/position';
import { normalizeSymbol } from '../market-data/symbol';
import { TradeError } from './errors';
import { assertSubmissionsEnabled, isBrokerOrder } from './order-mode';
import { reserveOrder } from './reservations';

const invalid = (message: string) => new TradeError(409, message);

/** All order quantities are NUMERIC(18,6). Do not round an ambiguous residual up. */
function units(value: number | undefined): number {
  const amount = Number(value);
  const result = Math.round(amount * 1_000_000);
  if (value == null || !Number.isSafeInteger(result) || amount < 0 || result / 1_000_000 !== amount) {
    throw invalid('Unverified filled quantity; reconcile before closing');
  }
  return result;
}

function filled(order: Order): number {
  const quantity = units(order.quantity);
  const done = units(order.filledQuantity);
  if (quantity <= 0 || done > quantity || (order.status === 'filled' && done !== quantity)) {
    throw invalid('Conflicting broker fill; reconcile before closing');
  }
  return done;
}

export function validateProtectionLeg(p: PositionProtection, order: Order, entry: boolean): void {
  const direction = p.direction === 'long' ? 'buy' : 'sell';
  const expected = entry ? direction : direction === 'buy' ? 'sell' : 'buy';
  if (order.userId !== p.userId || order.broker !== 'longbridge' || order.market !== p.market ||
      normalizeSymbol(order.symbol, order.market) !== normalizeSymbol(p.symbol, p.market) ||
      order.direction !== expected || order.localReference ||
      (order.executionMode && order.executionMode !== 'A') || order.deepLink ||
      (order.protectionId && order.protectionId !== p.id) ||
      (entry ? order.id !== p.entryOrderId || (order.orderRole ?? 'entry') !== 'entry'
        : (order.parentOrderId && order.parentOrderId !== p.entryOrderId) ||
          (order.ocoGroupId && order.ocoGroupId !== p.ocoGroupId))) {
    throw invalid('Order does not belong to this protection');
  }
}

export function validateClosingEntry(p: PositionProtection, entry: Order): void {
  validateProtectionLeg(p, entry, true);
  if (!['filled', 'cancelled', 'failed'].includes(entry.status) || !isBrokerOrder(entry) ||
      entry.sendState === 'unknown' || filled(entry) <= 0) {
    throw invalid('Confirm the final entry fill before closing');
  }
}

/** Count the cumulative fill of each local order exactly once, including older attempts. */
export async function remainingExitQuantity(p: PositionProtection, client?: PoolClient, currentId?: string): Promise<number> {
  const rows = await query<Order & { needsReview: boolean }>(`SELECT o.*,
    EXISTS (SELECT 1 FROM order_review_issues i WHERE i.order_id = o.id AND i.resolved_at IS NULL) AS needs_review
    FROM orders o WHERE o.id IN ($1, $2, $3)
    OR (order_role IN ('stop_loss','take_profit','exit') AND (parent_order_id = $1 OR protection_id = $4))`,
  [p.entryOrderId, p.stopLossOrderId ?? null, p.takeProfitOrderId ?? null, p.id], client);
  // Continue recording actual fills on a linked exit, but never start a new one on disputed history.
  if ((!currentId || currentId === p.stopLossOrderId) && rows.some(row => row.needsReview || row.reviewRequired)) {
    throw invalid('Resolve conflicting broker reports before closing');
  }
  const entry = rows.find(o => o.id === p.entryOrderId);
  if (!entry || [p.stopLossOrderId, p.takeProfitOrderId].some(id => id && !rows.some(row => row.id === id))) {
    throw invalid('Protection has a missing order');
  }
  validateClosingEntry(p, entry);
  let remaining = filled(entry);
  for (const row of rows) {
    if (row.id === entry.id) continue;
    validateProtectionLeg(p, row, false);
    if (row.deliveryId !== entry.deliveryId || !['exit', 'take_profit', 'stop_loss'].includes(row.orderRole ?? '') ||
        (row.id === p.stopLossOrderId && row.orderRole !== 'stop_loss') ||
        (row.id === p.takeProfitOrderId && row.orderRole === 'stop_loss') ||
        (entry.accountBinding && row.accountBinding && entry.accountBinding !== row.accountBinding)) {
      throw invalid('Inconsistent protection history');
    }
    if (row.id !== currentId && (!['filled', 'cancelled', 'failed'].includes(row.status) ||
        row.sendState === 'unknown' || row.sendState === 'sending' ||
        (row.status === 'failed' && row.sendState !== 'settled' && !isBrokerOrder(row)))) {
      throw invalid('Exit already exists; reconcile before submitting another order');
    }
    remaining -= filled(row);
    if (remaining < 0) throw invalid('Exit fills exceed the confirmed entry quantity');
  }
  return remaining / 1_000_000;
}

/** Commit the order, reservation and protection pointer before attempting any submission. */
export async function prepareExit(
  protection: PositionProtection, entry: Order, quantity: number, accountBinding: string, snapshot: AccountSnapshot,
): Promise<Order> {
  return transaction(async client => {
    assertSubmissionsEnabled();
    if (!accountBinding || (entry.accountBinding && entry.accountBinding !== accountBinding)) {
      throw invalid('Entry account changed before closing');
    }
    const p = await queryOne<PositionProtection>(`SELECT * FROM position_protections
      WHERE id = $1 AND user_id = $2 FOR UPDATE`, [protection.id, protection.userId], client);
    if (!p || p.status !== 'active' || p.entryOrderId !== entry.id || p.takeProfitOrderId !== protection.takeProfitOrderId ||
        p.stopLossOrderId !== protection.stopLossOrderId || quantity <= 0 ||
        quantity !== await remainingExitQuantity(p, client) || quantity > Number(p.quantity)) {
      throw invalid('Protection changed; verify quantity before closing');
    }
    validateClosingEntry(p, entry);
    const exit = await createOrder({
      deliveryId: entry.deliveryId, userId: p.userId, broker: 'longbridge', symbol: p.symbol, market: p.market,
      direction: p.direction === 'long' ? 'sell' : 'buy', quantity, orderRole: 'exit', parentOrderId: entry.id,
      ocoGroupId: p.ocoGroupId, orderType: 'MO', timeInForce: 'Day', protectionId: p.id,
      accountBinding, executionMode: 'A', sendState: 'prepared',
    }, client);
    await reserveOrder(client, exit, snapshot, 0, true);
    const binding = await client.query(`UPDATE position_protections
      SET take_profit_order_id = $1, status = 'triggered', quantity = $2, updated_at = NOW()
      WHERE id = $3 AND status = 'active' AND user_id = $4`, [exit.id, quantity, p.id, p.userId]);
    if (binding.rowCount !== 1) throw invalid('Failed to bind protective exit');
    return exit;
  });
}

/** Called in the order write transaction. A failed projection must roll back the resolution as well. */
export async function reconcileExitProtection(client: PoolClient, updated: Order): Promise<PositionProtection> {
  const p = await queryOne<PositionProtection>(`SELECT * FROM position_protections
    WHERE user_id = $1 AND entry_order_id = $2 AND take_profit_order_id = $3 FOR UPDATE`,
  [updated.userId, updated.parentOrderId, updated.id], client);
  if (!p || updated.orderRole !== 'exit') throw invalid('Exit is not linked to the expected protection');
  validateProtectionLeg(p, updated, false);
  const remaining = await remainingExitQuantity(p, client, updated.id);
  const terminal = ['filled', 'cancelled', 'failed'].includes(updated.status) && updated.sendState !== 'unknown';
  const status = !terminal ? 'triggered' : remaining > 0 ? 'active' : 'completed';
  const changed = await queryOne<PositionProtection>(`UPDATE position_protections
    SET quantity = $1, status = $2, updated_at = NOW()
    WHERE id = $3 AND take_profit_order_id = $4 RETURNING *`, [remaining, status, p.id, updated.id], client);
  if (!changed) throw invalid('Protection changed while reconciling this exit');
  return changed;
}
