import { config } from '../../config';
import { getBrokerAccount } from '../../db/queries';
import { AccountSnapshot } from '../../models/position';
import { logger } from '../../utils/logger';
import { getLongbridgeSnapshot } from '../longbridge/position';
import { hasLongbridgeCredentials } from '../longbridge/quote';
import { getAccountSnapshot as getFutuSnapshot } from '../futu/position';
import { getBinanceSnapshot } from '../binance/position';
import { getUsdExchangeRates } from './fx';

export type BaseCurrency = 'USD' | 'CNY' | 'HKD';
const brokers = ['longbridge', 'futu', 'binance'] as const;
type SummaryBroker = typeof brokers[number];

export interface AggregatedAccount {
  baseCurrency: BaseCurrency;
  unitsPerUsd: Record<string, number>;
  totalNetAssets: number;
  totalAvailableCash: number;
  totalPositionPct: number;
  totalUnrealizedPnl: number;
  /** Successfully read accounts, including connected accounts with zero balances. */
  connectedCount: number;
  /** Original snapshots in each broker's reporting currency; null if unavailable. */
  accounts: Record<SummaryBroker, AccountSnapshot | null>;
}

/** Fresh, parallel reads with independent credential, broker and valuation failures. */
export async function getAggregatedAccount(userId: string, baseCurrency: BaseCurrency = 'USD'): Promise<AggregatedAccount> {
  const results = await Promise.allSettled(brokers.map(async broker => {
    if (config.COLD_START_MODE) return null;
    if (!(broker === 'longbridge' && hasLongbridgeCredentials()) && !await getBrokerAccount(userId, broker)) return null;
    switch (broker) {
      case 'longbridge': return getLongbridgeSnapshot(userId, true);
      case 'futu': return getFutuSnapshot(userId, 'futu', true);
      case 'binance': return getBinanceSnapshot(userId);
    }
  }));
  const accounts: AggregatedAccount['accounts'] = { longbridge: null, futu: null, binance: null };
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') accounts[brokers[index]] = result.value;
    else logger.warn(`${brokers[index]} account summary unavailable: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
  });
  const currencyOf = (snapshot: AccountSnapshot) => snapshot.currency ?? (snapshot.broker === 'binance' ? 'USDT' : 'USD');
  const snapshots = Object.values(accounts).filter((snapshot): snapshot is AccountSnapshot => snapshot != null);
  const rates = await getUsdExchangeRates([baseCurrency, ...snapshots.flatMap(snapshot => [currencyOf(snapshot),
    ...(snapshot.unrealizedPnl == null ? snapshot.positions.filter(item => item.unrealizedPnl != null)
      .map(item => item.currency ?? currencyOf(snapshot)) : []),
  ])]);
  const convert = (value: number, currency: string): number => {
    const from = rates[currency.toUpperCase()], to = rates[baseCurrency];
    if (!from || !to || !Number.isFinite(value)) throw new Error('Invalid account valuation');
    return value / from * to;
  };
  let totalNetAssets = 0, totalAvailableCash = 0, exposure = 0, totalUnrealizedPnl = 0, connectedCount = 0;
  for (const broker of brokers) {
    const snapshot = accounts[broker];
    if (!snapshot) continue;
    try {
      const currency = currencyOf(snapshot);
      const assets = convert(snapshot.totalAssets, currency);
      // availableCash is already normalized by the adapter. Native breakdown rows
      // are informational and must never be added again (especially crypto coins).
      const cash = convert(snapshot.availableCash, currency);
      const positionValue = convert(snapshot.totalAssets * snapshot.totalPositionPct / 100, currency);
      const pnl = snapshot.unrealizedPnl != null ? convert(snapshot.unrealizedPnl, currency)
        : snapshot.positions.reduce((sum, item) => sum + (item.unrealizedPnl == null ? 0
          : convert(item.unrealizedPnl, item.currency ?? currency)), 0);
      totalNetAssets += assets;
      totalAvailableCash += cash;
      exposure += positionValue;
      totalUnrealizedPnl += pnl;
      connectedCount++;
    } catch {
      accounts[broker] = null;
      logger.warn(`${broker} account summary valuation unavailable`);
    }
  }
  return { baseCurrency, unitsPerUsd: rates, totalNetAssets, totalAvailableCash,
    totalPositionPct: totalNetAssets > 0 ? exposure / totalNetAssets * 100 : 0,
    totalUnrealizedPnl, connectedCount, accounts };
}
