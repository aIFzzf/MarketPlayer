import { TradingMarket } from '../../types/market';
import { checkRisk } from '../../services/risk/engine';
import { getAccountSnapshotForOrder } from '../../services/broker';
import { config } from '../../config';
import { getUserById, getManualPositions } from '../../db/queries';
import { logger } from '../../utils/logger';

/**
 * check_risk — 对指定用户和交易意图执行风控检查
 */
export async function check_risk(params: {
  userId: string;
  symbol: string;
  market: TradingMarket;
  direction: 'long' | 'short';
  positionPct: number;
  broker?: 'futu' | 'longbridge';
}) {
  const { userId, symbol, market, direction, positionPct, broker = config.PREFERRED_BROKER } = params;
  logger.info(`[MCP] check_risk userId=${userId} symbol=${symbol} positionPct=${positionPct} broker=${broker}`);

  const user = await getUserById(userId);
  if (!user?.isActive) throw new Error(`User not found: ${userId}`);

  const [snapshot, manualPositions] = await Promise.all([
    getAccountSnapshotForOrder(userId, broker),
    getManualPositions(userId),
  ]);

  const result = await checkRisk({
    user,
    symbol,
    market,
    direction: direction === 'short' ? 'sell' : 'buy',
    suggestedPositionPct: positionPct,
    accountSnapshot: snapshot,
    manualPositions,
  });

  return { userId, symbol, direction, positionPct, ...result };
}
