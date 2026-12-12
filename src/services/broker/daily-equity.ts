import { query } from '../../db/postgres';
import { AccountSnapshot } from '../../models/position';
import type { Broker } from './types';

export interface EquityAccount { userId: string; broker: Broker; accountId: string }

// Portfolio reporting days use Shanghai time across brokers, not exchange sessions.
const reportingDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });

export async function recordDailyEquity(account: EquityAccount, snapshot: AccountSnapshot,
  unitsPerUsd?: number, netCashFlow?: number): Promise<void> {
  const currency = snapshot.currency?.trim().toUpperCase();
  if (snapshot.source !== 'live' || account.broker !== snapshot.broker ||
      !currency || !/^[A-Z]{3,8}$/.test(currency) || !Number.isFinite(snapshot.totalAssets) ||
      !Number.isFinite(snapshot.fetchedAt.getTime()) ||
      (netCashFlow != null && !Number.isFinite(netCashFlow))) throw new Error('Invalid daily equity sample');
  // Bind to an active account at write time. Flow is a cumulative daily figure, never a delta.
  await query(`INSERT INTO daily_equity AS d
    (user_id, broker, account_id, trading_day, currency, opening_equity, first_sample_at,
     latest_equity, sampled_at, net_cash_flow, units_per_usd)
    SELECT user_id, broker, id, $4, $5, $6, $7, $6, $7, $8, $9 FROM broker_accounts
    WHERE user_id = $1 AND broker = $2 AND id = $3 AND is_active
    ON CONFLICT (user_id, broker, account_id, trading_day, currency) DO UPDATE SET
      opening_equity = CASE WHEN EXCLUDED.first_sample_at < d.first_sample_at THEN EXCLUDED.opening_equity ELSE d.opening_equity END,
      first_sample_at = LEAST(d.first_sample_at, EXCLUDED.first_sample_at),
      latest_equity = CASE WHEN EXCLUDED.sampled_at >= d.sampled_at THEN EXCLUDED.latest_equity ELSE d.latest_equity END,
      units_per_usd = CASE WHEN EXCLUDED.sampled_at >= d.sampled_at THEN EXCLUDED.units_per_usd ELSE d.units_per_usd END,
      net_cash_flow = CASE WHEN EXCLUDED.sampled_at >= d.sampled_at THEN EXCLUDED.net_cash_flow ELSE d.net_cash_flow END,
      sampled_at = GREATEST(d.sampled_at, EXCLUDED.sampled_at)`,
  [account.userId, account.broker, account.accountId, reportingDay.format(snapshot.fetchedAt), currency,
    snapshot.totalAssets, snapshot.fetchedAt, netCashFlow ?? null,
    unitsPerUsd && Number.isFinite(unitsPerUsd) && unitsPerUsd > 0 ? unitsPerUsd : null]);
}
