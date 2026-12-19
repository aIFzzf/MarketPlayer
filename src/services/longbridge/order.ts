import { Order } from '../../models/order';
import { User } from '../../models/user';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { getLongbridgeContext, getLongbridgeCredentials, getLongbridgeOrderMode, LongbridgePlaceOrderRequest } from './connection';
import { getLongbridgeSnapshot, invalidateLongbridgeCache } from './position';
import type { McpExecutionConfirmation } from '../broker/order-confirmation';
import { reconcileMcpOrder, mcpOrderFailure } from '../broker/mcp-order';
import type { BrokerOrderResult } from '../broker/types';

export type LongbridgeOrderResult = BrokerOrderResult;

// ─── 主入口：根据 LONGBRIDGE_ORDER_MODE 选择方案 ──────────────────────────────

export async function executeLongbridgeOrder(
  user: User,
  order: Order,
  confirmation?: McpExecutionConfirmation
): Promise<LongbridgeOrderResult> {
  const credentials = await getLongbridgeCredentials(user.id);
  if (credentials && 'authType' in credentials && credentials.authType === 'oauth_mcp') {
    if (config.LONGBRIDGE_ORDER_MODE === 'C') return executePlanC(order);
    if (config.LONGBRIDGE_ORDER_MODE === 'B') return executePlanB(order);
    if (config.COLD_START_MODE || !confirmation || order.userId !== user.id) return mcpOrderFailure('Longbridge');
    return executePlanA(user, order, confirmation);
  }
  const mode = await getLongbridgeOrderMode(user.id);

  switch (mode) {
    case 'A':
      return executePlanA(user, order);
    case 'C':
      return executePlanC(order);
    case 'B':
    default:
      return executePlanB(order);
  }
}

// 方案 A：全自动下单（需要 LongBridge API 交易权限）
async function executePlanA(user: User, order: Order, confirmation?: McpExecutionConfirmation): Promise<LongbridgeOrderResult> {
  try {
    const ctx = await getLongbridgeContext(user.id);
    const req = buildPlaceOrderRequest(order);
    const res = await ctx.submitOrder(req, confirmation);

    logger.info(`LongBridge order placed: orderId=${res.orderId} user=${user.id}`);
    const result = {
      success: true,
      mode: 'A' as const,
      brokerOrderId: res.orderId,
      orderStatus: 'submitted' as const,
    };
    if (confirmation) return reconcileMcpOrder({ invalidatePositionCache: invalidateLongbridgeCache,
      getAccountSnapshot: getLongbridgeSnapshot }, user.id, result, async () => {
      const detail = await ctx.orderDetail(res.orderId);
      return { success: detail.status !== 'failed', mode: 'A', brokerOrderId: detail.orderId,
        orderStatus: detail.status, executedPrice: detail.executedPrice, executedQty: detail.filledQuantity };
    });
    await invalidateLongbridgeCache(user.id).catch(error => logger.warn('Longbridge cache invalidation failed', error));
    return result;
  } catch (err: unknown) {
    return classifyError(err);
  }
}

// 方案 B：生成长桥 App 深链接（默认）
function executePlanB(order: Order): LongbridgeOrderResult {
  const symbol = normalizeLongbridgeSymbol(order.symbol, order.market);
  // 长桥深链接格式（参考长桥 App URL Scheme）
  const params = new URLSearchParams({
    symbol,
    side:  order.direction === 'buy' ? '1' : '2',
    qty:   String(Math.floor(order.quantity)),
    price: String(order.referencePrice ?? 0),
  });
  const deepLink = `longbridge://trade/order?${params.toString()}`;

  return {
    success: true,
    mode: 'B',
    orderStatus: 'submitted',
    brokerOrderId: `LB-DEEPLINK-${Date.now()}`,
    deepLink,
  };
}

// 方案 C：纯通知
function executePlanC(order: Order): LongbridgeOrderResult {
  logger.info(`LongBridge Plan C (notify only), order=${order.id}, symbol=${order.symbol}`);
  return {
    success: true,
    mode: 'C',
    orderStatus: 'submitted',
    brokerOrderId: `LB-MANUAL-${Date.now()}`,
  };
}

export async function cancelLongbridgeOrder(
  user: User,
  brokerOrderId: string
): Promise<LongbridgeOrderResult> {
  try {
    const ctx = await getLongbridgeContext(user.id);
    await ctx.cancelOrder(brokerOrderId);
    await invalidateLongbridgeCache(user.id).catch(error => logger.warn('Longbridge cache invalidation failed', error));
    return { success: true, mode: 'A', brokerOrderId, orderStatus: 'cancelled' };
  } catch (err: unknown) {
    return classifyError(err);
  }
}

// ─── 工具函数 ─────────────────────────────────────────────────────────────────

export function buildPlaceOrderRequest(order: Order): LongbridgePlaceOrderRequest {
  const slipPct = config.LONGBRIDGE_PRICE_SLIPPAGE_PCT;
  const ref = order.referencePrice ?? 0;
  const price = ref > 0
    ? ref * (order.direction === 'buy' ? (1 + slipPct) : (1 - slipPct))
    : undefined;

  const orderType = (order.orderType ?? (price != null ? 'LO' : 'MO')) as LongbridgePlaceOrderRequest['orderType'];
  return {
    symbol: normalizeLongbridgeSymbol(order.symbol, order.market),
    side: order.direction === 'buy' ? 'Buy' : 'Sell',
    orderType,
    quantity: order.quantity,
    price: orderType === 'MO'
      ? undefined
      : (order.limitPrice ?? (orderType === 'MIT' || price == null ? undefined : Number(price.toFixed(order.market === 'us' ? 4 : 3)))),
    triggerPrice: order.triggerPrice ?? undefined,
    trailingAmount: order.trailingAmount, trailingPercent: order.trailingPercent, limitOffset: order.limitOffset,
    outsideRth: order.outsideRth,
    timeInForce: (order.timeInForce ?? 'Day') as LongbridgePlaceOrderRequest['timeInForce'],
    remark: `MarketPlayer order=${order.id}`,
  };
}

function normalizeLongbridgeSymbol(symbol: string, market: string): string {
  // 若已有后缀（700.HK）直接返回
  if (/\.(HK|US|SH|SZ)$/i.test(symbol)) return symbol.toUpperCase();

  switch (market) {
    case 'us': return `${symbol.toUpperCase()}.US`;
    case 'hk': return `${symbol.toUpperCase()}.HK`;
    case 'a': {
      const s = symbol.toUpperCase();
      return s.startsWith('6') ? `${s}.SH` : `${s}.SZ`;
    }
    default: return symbol.toUpperCase();
  }
}

function classifyError(err: unknown): LongbridgeOrderResult {
  const message = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  const lower = message.toLowerCase();

  if (lower.includes('timeout') || lower.includes('network') || lower.includes('connection')) {
    return { success: false, mode: 'A', failureType: 'retryable', failureMessage: message, orderStatus: 'failed' };
  }
  if (lower.includes('price') || lower.includes('deviation')) {
    return { success: false, mode: 'A', failureType: 'price_deviation', failureMessage: message, orderStatus: 'failed' };
  }
  if (lower.includes('fund') || lower.includes('cash') || lower.includes('balance')) {
    return { success: false, mode: 'A', failureType: 'insufficient_funds', failureMessage: message, orderStatus: 'failed' };
  }
  return { success: false, mode: 'A', failureType: 'system_error', failureMessage: message, orderStatus: 'failed' };
}
