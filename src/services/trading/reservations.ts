import type { PoolClient } from 'pg';
import { queryOne } from '../../db/postgres';
import type { Order } from '../../models/order';
import type { AccountSnapshot } from '../../models/position';
import { accountCurrency } from '../broker/currency';
import { normalizeSymbol } from '../market-data/symbol';
import { TradeError } from './errors';

// Capture a conservative boundary BEFORE broker I/O. A receipt arriving while
// the adapter is assembling the snapshot cannot make a stale balance spendable.
export async function reservationSnapshotStart(): Promise<Date> {
  const clock = await queryOne<{ startedAt: Date }>('SELECT clock_timestamp() AS started_at');
  if (!clock?.startedAt) throw new TradeError(503, 'Could not establish a reservation snapshot boundary');
  return clock.startedAt;
}

export function boundSnapshot(snapshot: AccountSnapshot, startedAt: Date): AccountSnapshot {
  const asOf = Math.min(new Date(snapshot.fetchedAt).getTime(), startedAt.getTime());
  if (!Number.isFinite(asOf)) throw new TradeError(409, 'Unverified account snapshot time');
  return { ...snapshot, fetchedAt: new Date(asOf) };
}

type Intent = Pick<Order,'userId'|'broker'|'market'|'symbol'|'direction'|'quantity'|'deliveryId'|'intentId'>;

/** Serialize only the reservation write. No market data or broker I/O in this transaction. */
export async function reserveOrder(client: PoolClient, order: Intent, snapshot: AccountSnapshot,
  positionPct: number, closingOnly = false): Promise<void> {
  const { userId, broker, market, direction, intentId, deliveryId } = order;
  const qty = Number(order.quantity);
  if (!intentId || !Number.isFinite(qty) || qty <= 0 || snapshot.source !== 'live' || snapshot.broker !== broker ||
      !Number.isFinite(snapshot.availableCash) || !(snapshot.totalAssets > 0) || !Number.isFinite(snapshot.totalAssets) ||
      (!closingOnly && (!Number.isFinite(positionPct) || positionPct <= 0))) {
    throw new TradeError(409, 'Live broker snapshot and order intent required for reservation');
  }
  const currency = accountCurrency(snapshot);
  const symbol = normalizeSymbol(order.symbol, market);
  const holding = snapshot.positions.filter(pos => {
    if (pos.market !== market) return false;
    try { return normalizeSymbol(pos.symbol, market) === symbol; } catch { return false; }
  }).reduce((n, pos) => n + Number(pos.quantity), 0);
  if (!Number.isFinite(holding)) throw new TradeError(409, 'Position quantity unavailable');
  const closes = direction === 'buy' ? holding < 0 : holding > 0;
  const units = closes ? Math.min(qty, Math.abs(holding)) : 0;
  const cash = closingOnly ? 0 : snapshot.totalAssets * (positionPct / 100) * (qty - units) / qty;
  if (closingOnly && units !== qty) throw new TradeError(409, 'Insufficient position to close');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`reserve:${userId}:${broker}`]);
  const held = await client.query<{ cash: string; units: string; mismatch: boolean }>(`
    SELECT COALESCE(SUM(reserved_cash),0) AS cash,
           COALESCE(SUM(reserved_units) FILTER (WHERE market=$4 AND symbol=$5 AND direction=$6),0) AS units,
           COALESCE(BOOL_OR(currency <> $7 AND reserved_cash > 0),false) AS mismatch
      FROM order_reservations r
     WHERE user_id=$1 AND broker=$2 AND intent_id <> $3
       AND NOT EXISTS (
         SELECT 1 FROM orders o WHERE o.intent_id=r.intent_id AND o.user_id=r.user_id AND o.broker=r.broker
           AND o.execution_mode='A' AND o.broker_order_id=ANY($9::text[]) AND o.status IN ('submitted','partial_filled')
           AND NOT o.review_required AND o.send_state='settled'
       )
       AND (released_at IS NULL OR (release_reason IN ('filled','partial') AND released_at >= $8))`,
    [userId, broker, intentId, market, symbol, direction, currency, snapshot.fetchedAt, snapshot.reflectedBrokerOrderIds ?? []]);
  const prior = held.rows[0];
  if (cash > 0 && (prior.mismatch || Number(prior.cash) + cash > snapshot.availableCash + 1e-8)) {
    throw new TradeError(409, 'Available funds already reserved by another order');
  }
  if (units > 0 && Number(prior.units) + units > Math.abs(holding) + 1e-8) {
    throw new TradeError(409, 'Position already reserved by another order');
  }
  // A queue worker revalidates its own intent. It cannot reopen a released reservation.
  const claimed = await client.query(`INSERT INTO order_reservations
    (intent_id,delivery_id,user_id,broker,currency,market,symbol,direction,reserved_cash,reserved_units)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT(intent_id) DO UPDATE SET reserved_cash=EXCLUDED.reserved_cash, reserved_units=EXCLUDED.reserved_units
    WHERE order_reservations.released_at IS NULL
      AND (order_reservations.delivery_id,order_reservations.user_id,order_reservations.broker,
           order_reservations.currency,order_reservations.market,order_reservations.symbol,order_reservations.direction)
          = (EXCLUDED.delivery_id,EXCLUDED.user_id,EXCLUDED.broker,EXCLUDED.currency,EXCLUDED.market,EXCLUDED.symbol,EXCLUDED.direction)
    RETURNING intent_id`, [intentId,deliveryId,userId,broker,currency,market,symbol,direction,cash,units]);
  if (!claimed.rowCount) throw new TradeError(409, 'Order reservation no longer active');
}

export async function releaseReservation(client: PoolClient, order: Order): Promise<void> {
  if (!order.intentId || !['filled','failed','cancelled','handoff','notify_only'].includes(order.status)) return;
  const reason = order.status !== 'filled' && Number(order.filledQuantity) > 0 ? 'partial' : order.status;
  // A cancelled remainder is immediately available. Retain only the actual
  // consumption for snapshots that began before the terminal receipt.
  await client.query(`UPDATE order_reservations SET released_at=clock_timestamp(), release_reason=$2,
      initial_cash=COALESCE(initial_cash,reserved_cash), initial_units=COALESCE(initial_units,reserved_units),
      reserved_cash=CASE WHEN $2='partial' AND $3::numeric > reserved_units
        THEN reserved_cash * GREATEST(0,$4::numeric-reserved_units)/($3::numeric-reserved_units)
        ELSE reserved_cash END,
      reserved_units=CASE WHEN $2='partial' THEN LEAST(reserved_units,$4::numeric) ELSE reserved_units END
    WHERE intent_id=$1 AND released_at IS NULL`, [order.intentId,reason,order.quantity,order.filledQuantity ?? 0]);
}
