import { SignalDelivery, Signal, RiskCheckResult } from '../../models/signal';
import { User } from '../../models/user';
import { AccountSnapshot } from '../../models/position';
import { getManualPositions } from '../../db/queries';
import { getBrokerAdapter } from '../../services/broker';
import { config } from '../../config';
import { getLatestPrice } from '../../services/market-data';
import { reservationSnapshotStart } from '../../services/trading/reservations';
import { checkRisk } from '../../services/risk/engine';
import { accountCurrency, convertCurrency, marketCurrency } from '../../services/broker/currency';
import { pushOrderNotification } from '../../services/notification/pusher';
import { UnrecoverableError } from 'bullmq';
import { requireAcceptedRisk } from '../../services/trading/lifecycle';
import { TradeError, validateTradingContext } from '../../services/trading/validation';
import { logger } from '../../utils/logger';

export interface RiskStepResult {
  liveSnapshot: AccountSnapshot;
  riskCheck: RiskCheckResult;
  snapshotStartedAt: Date;
  marketReferencePrice?: number;
}

export async function stepPreOrderRisk(
  user: User,
  signal: Signal,
  delivery: SignalDelivery
): Promise<RiskStepResult> {
  validateTradingContext(user, signal, Number(delivery.adjustedPositionPct ?? signal.suggestedPositionPct));
  // Step 4: 下单前二次实时拉取持仓（强制不用缓存）
  const intent = delivery.queuedIntent;
  const broker = intent?.broker ?? config.PREFERRED_BROKER;
  const snapshotStartedAt = await reservationSnapshotStart();
  const liveSnapshot = await getBrokerAdapter(broker).getAccountSnapshotForOrder(user.id);
  if (intent && (liveSnapshot.source !== 'live' || liveSnapshot.broker !== broker)) {
    throw new TradeError(409, 'Live snapshot does not match confirmed broker');
  }

  validateTradingContext(user, signal, Number(delivery.adjustedPositionPct ?? signal.suggestedPositionPct), liveSnapshot);
  // Step 5: 获取手动持仓，执行二次风控验证
  const manualPositions = await getManualPositions(user.id);

  let suggestedPositionPct: number;
  let marketReferencePrice: number | undefined;
  if (intent?.orderType === 'MO') {
    const current = await getLatestPrice(signal.symbol, signal.market);
    if (!current || !Number.isFinite(current) || current <= 0) throw new TradeError(503, 'Live market price required');
    marketReferencePrice = current;
  }
  if (intent) {
    const orderCurrency = marketCurrency(intent.market ?? signal.market);
    const targetCurrency = accountCurrency(liveSnapshot);
    const notionalInAccountCurrency = await convertCurrency(
      intent.quantity * (marketReferencePrice ?? intent.price),
      orderCurrency,
      targetCurrency,
    );
    suggestedPositionPct = (notionalInAccountCurrency / liveSnapshot.totalAssets) * 100;
  } else {
    suggestedPositionPct = Number(delivery.adjustedPositionPct ?? signal.suggestedPositionPct);
  }

  const riskCheck = await checkRisk({
    user,
    symbol: signal.symbol,
    market: signal.market,
    direction: signal.direction === 'short' ? 'sell' : 'buy',
    suggestedPositionPct,
    accountSnapshot: liveSnapshot,
    manualPositions,
  });

  // The queue owner closes the matching intent and releases its reservation in one statement.
  try { requireAcceptedRisk(riskCheck, delivery.overrideRiskWarning); } catch {
    await notifyRiskBlocked(delivery, riskCheck.blockReasons);
    throw new UnrecoverableError(`Risk check blocked for delivery ${delivery.id}`);
  }

  // pass / warning — 正常返回供后续步骤使用
  return { liveSnapshot, riskCheck, snapshotStartedAt, marketReferencePrice };
}

async function notifyRiskBlocked(
  delivery: SignalDelivery,
  blockReasons: string[]
): Promise<void> {
  try {
    const reasons =
      blockReasons.length > 0
        ? blockReasons.map((r) => `• ${r}`).join('\n')
        : '持仓已超过风控限额';

    await pushOrderNotification(delivery, `🚫 **下单已被风控阻止**\n${reasons}\n\n请调整持仓后再试，或联系管理员。`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(`notifyRiskBlocked: failed to push risk notification for delivery ${delivery.id}: ${msg}`);
  }
}
