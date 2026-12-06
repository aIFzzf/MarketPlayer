import { AccountSnapshot, Position } from '../../models/position';
import { LongbridgeMcpContext } from './mcp-client';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { getLongbridgeContext, LongbridgeTradeContext, LongbridgeFundsInfo, LongbridgePositionItem } from './connection';
import { getBrokerAccount } from '../../db/queries';
import { Quote } from '../market-data/types';
import { hasLongbridgeCredentials, quote } from './quote';
import { marketFromSymbol } from '../market-data/symbol';

const POSITION_CACHE_TTL = 60;

export async function getLongbridgeSnapshot(
  userId: string,
  forceRefresh = false
): Promise<AccountSnapshot> {
  // A disabled account must never reuse or populate a live cache entry.
  if (config.COLD_START_MODE || (!hasLongbridgeCredentials() && !await getBrokerAccount(userId, 'longbridge'))) return emptySnapshot();
  // 尝试 Redis 缓存（与 futu/position.ts 保持一致）
  if (!forceRefresh) {
    try {
      const { redisClient } = await import('../../db/redis');
      const cacheKey = `position:cache:${userId}:longbridge`;
      const cached = await redisClient.get(cacheKey);
      if (cached) {
        const snapshot = JSON.parse(cached) as AccountSnapshot;
        snapshot.fetchedAt = new Date(snapshot.fetchedAt);
        if (!Number.isFinite(snapshot.fetchedAt.getTime())) throw new Error('Invalid snapshot timestamp');
        snapshot.source = 'cache';
        logger.info(`Using cached LongBridge position for user ${userId}`);
        return snapshot;
      }
    } catch {
      // Redis 不可用时跳过缓存
    }
  }

  const snapshot = await fetchLiveLongbridgeSnapshot(userId);

  // 写缓存
  try {
    const { redisClient } = await import('../../db/redis');
    const cacheKey = `position:cache:${userId}:longbridge`;
    await redisClient.setEx(cacheKey, POSITION_CACHE_TTL, JSON.stringify(snapshot));
  } catch {
    // 忽略缓存写入失败
  }

  return snapshot;
}

export async function getLongbridgeSnapshotForOrder(userId: string): Promise<AccountSnapshot> {
  return getLongbridgeSnapshot(userId, true);
}

export async function invalidateLongbridgeCache(userId: string): Promise<void> {
  try {
    const { redisClient } = await import('../../db/redis');
    await redisClient.del(`position:cache:${userId}:longbridge`);
    logger.info(`Invalidated LongBridge position cache for user ${userId}`);
  } catch {
    // 忽略
  }
}

function emptySnapshot(): AccountSnapshot {
  return {
    broker: 'longbridge',
    totalAssets: 0,
    availableCash: 0,
    cashByCurrency: [],
    positions: [],
    totalPositionPct: 0,
    fetchedAt: new Date(),
    source: 'live',
  };
}

export async function fetchLiveLongbridgeSnapshot(userId: string): Promise<AccountSnapshot> {
  if (config.COLD_START_MODE || (!hasLongbridgeCredentials() && !await getBrokerAccount(userId, 'longbridge'))) return emptySnapshot();
  const context = await getLongbridgeContext(userId);
  const [balances, holdings] = await Promise.all([context.accountBalance(), context.stockPositions()]);
  return buildLongbridgeSnapshot(context, balances, holdings, context instanceof LongbridgeMcpContext
    ? symbols => context.quotes(symbols) : quote);
}

/** Also used for the pre-save credential probe, so a failed valuation cannot save a binding. */
export async function buildLongbridgeSnapshot(
  context: LongbridgeTradeContext, balances: LongbridgeFundsInfo[], holdings: LongbridgePositionItem[],
  getQuotes: (symbols: string[]) => Promise<Quote[]> = quote,
): Promise<AccountSnapshot> {
  const balance = balances[0];
  if (!balance || balance.netAssets == null) throw new Error('Longbridge returned no account net assets');
  const totalAssets = balance.netAssets;
  const currency = balance.currency;
  const quotes = holdings.some(item => item.currentPrice == null && item.marketValue == null)
    ? await getQuotes(holdings.map(item => item.symbol)) : [];
  const prices = new Map(quotes.map(item => [item.symbol, item.price]));

  // NAV requested in another currency supplies a consistent conversion basis without
  // adding native-currency position values or cash balances directly to base totals.
  const currencies = new Set([
    ...holdings.map(item => item.currency ?? currency),
    ...(balance.cashInfos ?? []).map(item => item.currency),
  ].filter((value): value is string => Boolean(value)));
  const navByCurrency = new Map<string, number>();
  if (currency) navByCurrency.set(currency, totalAssets);
  await Promise.all([...currencies].filter(value => value !== currency).map(async value => {
    const converted = (await context.accountBalance(value)).find(item => item.currency === value);
    if (converted?.netAssets == null || converted.netAssets <= 0 || totalAssets <= 0) {
      throw new Error(`Cannot value Longbridge positions in ${value}`);
    }
    navByCurrency.set(value, converted.netAssets);
  }));
  const conversionRate = (value?: string) => value && value !== currency
    ? totalAssets / navByCurrency.get(value)! : 1;

  const positions: Position[] = holdings.map(item => {
    const currentPrice = item.currentPrice ?? prices.get(item.symbol)
      ?? (item.quantity !== 0 && item.marketValue != null ? item.marketValue / item.quantity : undefined);
    if (item.quantity !== 0 && currentPrice == null) throw new Error(`No Longbridge valuation for ${item.symbol}`);
    const marketValue = item.marketValue ?? item.quantity * (currentPrice ?? 0);
    const positionCurrency = item.currency ?? currency;
    return {
      symbol: item.symbol, market: marketFromSymbol(item.symbol), quantity: item.quantity,
      marketValue, costPrice: item.costPrice, currentPrice, currency: positionCurrency,
      unrealizedPnl: item.unrealizedPnl ?? (currentPrice != null && item.costPrice != null
        ? (currentPrice - item.costPrice) * item.quantity : undefined),
      positionPct: totalAssets > 0 ? marketValue * conversionRate(positionCurrency) / totalAssets * 100 : 0,
    };
  });
  const availableCash = balance.cashInfos?.length
    ? balance.cashInfos.reduce((total, item) => total + item.availableCash * conversionRate(item.currency), 0)
    : balance.totalCash ?? 0;
  return {
    broker: 'longbridge', totalAssets, availableCash, positions, currency,
    cashByCurrency: balance.cashInfos?.length ? balance.cashInfos.map(item => ({ ...item }))
      : currency ? [{ currency, availableCash, totalCash: balance.totalCash }] : [],
    totalPositionPct: positions.reduce((sum, item) => sum + item.positionPct, 0),
    unrealizedPnl: positions.every(item => item.unrealizedPnl != null)
      ? positions.reduce((sum, item) => sum + item.unrealizedPnl! * conversionRate(item.currency), 0) : undefined,
    fetchedAt: new Date(), source: 'live',
  };
}
