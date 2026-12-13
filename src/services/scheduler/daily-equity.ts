import cron from 'node-cron';
import { config } from '../../config';
import { query } from '../../db/postgres';
import { logger } from '../../utils/logger';
import { getAccountSnapshot } from '../broker';
import { EquityAccount, recordDailyEquity } from '../broker/daily-equity';
import { getUsdExchangeRates } from '../broker/fx';

let pending: Promise<void> | undefined;

export async function collectDailyEquity(): Promise<void> {
  if (config.COLD_START_MODE) return;
  const accounts = await query<EquityAccount>(`SELECT b.user_id, b.broker, b.id AS account_id
    FROM broker_accounts b JOIN users u ON u.id = b.user_id
    WHERE b.is_active AND u.is_active AND b.broker IN ('longbridge','futu','binance')`);
  for (const account of accounts) {
    try {
      const snapshot = await getAccountSnapshot(account.userId, account.broker, true);
      const currency = snapshot.currency?.trim().toUpperCase();
      if (!currency) throw new Error('Missing reporting currency');
      const rates = await getUsdExchangeRates([currency]);
      await recordDailyEquity(account, snapshot, rates[currency]);
    } catch {
      logger.warn(`Daily equity sample unavailable for ${account.broker} binding ${account.accountId}`);
    }
  }
}

export function startDailyEquityScheduler(): cron.ScheduledTask | undefined {
  const schedule = config.DAILY_EQUITY_CRON;
  if (!schedule || config.COLD_START_MODE) return;
  if (!cron.validate(schedule)) throw new Error('Invalid DAILY_EQUITY_CRON');
  return cron.schedule(schedule, () => {
    if (pending) return;
    pending = collectDailyEquity().catch(error => { logger.error('Daily equity collection failed', error); })
      .finally(() => { pending = undefined; });
  }, { timezone: 'Asia/Shanghai' });
}

export async function drainDailyEquity(): Promise<void> { await pending; }
