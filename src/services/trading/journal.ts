import { z } from 'zod';
import { query } from '../../db/postgres';
import { TradeError } from './errors';

export const journalPeriod = z.object({
  date: z.string().regex(/^\d{4}-\d\d-\d\d$/).refine(value => {
    const date = new Date(value);
    return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value && date.getUTCFullYear() >= 2000;
  }),
  period: z.enum(['day', 'week']),
}).strict();

const entrySchema = z.object({
  note: z.string().trim().max(2000),
  fee: z.number().finite().nonnegative().max(99999999999).nullable(),
  feeCurrency: z.string().regex(/^[A-Z]{3,8}$/).nullable(),
}).strict().refine(row => (row.fee == null) === (row.feeCurrency == null));

interface JournalRow {
  id: string;
  status: string;
  filledQuantity: number;
  direction: 'buy' | 'sell';
  referencePrice: number | null;
  executedPrice: number | null;
  fee: number | null;
  feeCurrency: string | null;
  confirmedAt: Date | null;
}

export function executionSummary(rows: JournalRow[]) {
  const fees: Record<string, number> = {};
  const deviations: number[] = [];
  let filled = 0, missingFees = 0;
  for (const row of rows) {
    if (row.status !== 'filled' && !(row.filledQuantity > 0)) continue;
    filled++;
    if (row.fee == null || !row.feeCurrency) missingFees++;
    else fees[row.feeCurrency] = (fees[row.feeCurrency] ?? 0) + row.fee;
    if (row.referencePrice && row.referencePrice > 0 && row.executedPrice && row.executedPrice > 0) {
      deviations.push((row.executedPrice / row.referencePrice - 1) * (row.direction === 'buy' ? 1 : -1) * 10000);
    }
  }
  return { orders: rows.length, filled, missingFees, fees,
    pendingReview: rows.filter(row => row.status === 'reconciliation').length,
    priced: deviations.length,
    meanCostBps: deviations.length ? deviations.reduce((sum, v) => sum + v, 0) / deviations.length : null };
}

export async function readJournal(userId: string, input: unknown) {
  const { period, date } = journalPeriod.parse(input);
  const first = new Date(date);
  if (period === 'week') first.setUTCDate(first.getUTCDate() - (first.getUTCDay() + 6) % 7);
  const start = first.toISOString().slice(0, 10);
  first.setUTCDate(first.getUTCDate() + (period === 'week' ? 6 : 0));
  const end = first.toISOString().slice(0, 10);
  const rows = await query<JournalRow>(`SELECT o.id, o.created_at, o.symbol, o.market, o.broker,
    o.status, o.direction, o.order_role, o.parent_order_id, o.reference_price::float8 AS reference_price,
    o.executed_price::float8 AS executed_price, o.filled_quantity::float8 AS filled_quantity,
    o.quantity::float8 AS quantity, d.confirmed_at, d.override_risk_warning, d.adjusted_position_pct,
    s.id AS signal_id, s.reasoning, s.confidence, s.research->>'model' AS model,
    n.title AS headline, n.source, n.url, j.note, j.fee::float8 AS fee, j.fee_currency,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'role', x.order_role,
      'status', x.status, 'price', x.executed_price, 'quantity', x.filled_quantity) ORDER BY x.created_at)
      FROM orders x WHERE x.parent_order_id = o.id AND x.user_id = o.user_id), '[]'::jsonb) AS exits
    FROM orders o
    LEFT JOIN signal_deliveries d ON d.id = o.delivery_id AND d.user_id = o.user_id
    LEFT JOIN signals s ON s.id = d.signal_id LEFT JOIN news_items n ON n.id = s.news_item_id
    LEFT JOIN trade_journal j ON j.order_id = o.id AND j.user_id = o.user_id
    WHERE o.user_id = $1 AND o.created_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Shanghai')
      AND o.created_at < (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')
    ORDER BY o.created_at DESC, o.id`, [userId, start, end]);
  return { start, end, rows, summary: executionSummary(rows) };
}

export async function saveJournalEntry(userId: string, orderId: string, input: unknown) {
  const { note, fee, feeCurrency } = entrySchema.parse(input);
  const [saved] = await query(`INSERT INTO trade_journal (order_id, user_id, note, fee, fee_currency)
    SELECT id, user_id, $3, $4, $5 FROM orders WHERE user_id = $1 AND id = $2
    ON CONFLICT (order_id) DO UPDATE SET note = EXCLUDED.note, fee = EXCLUDED.fee,
      fee_currency = EXCLUDED.fee_currency, updated_at = NOW()
    WHERE trade_journal.user_id = EXCLUDED.user_id RETURNING order_id`,
  [userId, orderId, note, fee, feeCurrency]);
  if (!saved) throw new TradeError(404, 'Order not found');
  return saved;
}
