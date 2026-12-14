import { submitOnce } from './submission';
import { config } from '../../config';
import { queueBinding } from './queued-intent';
import { randomUUID } from 'crypto';
import { consumeOrderPreview, verifyPreviewBinding, runPreTradeRisk, reserveOrderSubmission, OrderPreview, PreviewRiskCheck, PREVIEW_TTL_MS } from './order-preview';
import { authorizeMcpOrderPreview, McpExecutionConfirmation } from '../broker/order-confirmation';
import { orderPayload } from '../broker/mcp-order';
import { getLongbridgeCredentials } from '../longbridge/connection';
import { ensureLongbridgeOAuth } from '../longbridge/oauth';
import { LongbridgeMcpClient } from '../longbridge/mcp-client';
import { normalizeSymbol } from '../market-data/symbol';
import * as db from '../../db/queries';
import { queryOne } from '../../db/postgres';
import { Order } from '../../models/order';
import { Signal, SignalDelivery } from '../../models/signal';
import { User } from '../../models/user';
import { getBrokerAdapter } from '../broker';
import type { BrokerOrderResult } from '../broker/types';
import { checkRisk } from '../risk/engine';
import { slTpEngine } from '../sl-tp/engine';
import { logger } from '../../utils/logger';
import { publishTradingEvent } from '../notification/events';
import { createEntryProtection, requireAcceptedRisk, setDeliveryStatus, withUserTradingLock } from './lifecycle';
import { directOrderSchema, DirectOrderInput, orderOptionsSchema, OrderOptions, resolveProtection,
  sizeOrder, TradeError, validateActiveUser, validateSignal, validatePositionPct } from './validation';

export { directOrderSchema, orderOptionsSchema, OrderOptions, TradeError } from './validation';

export interface QueuedConfirmation {
  orderToken: string;
  enqueue: (delivery: SignalDelivery) => Promise<void>;
}

export async function placeDirectOrder(userId: string, input: DirectOrderInput): Promise<Order> {
  const parsed = directOrderSchema.parse(input);
  return submitOrder(userId, parsed) as Promise<Order>;
}

export function confirmDeliveryOrder(userId: string, deliveryId: string, input?: OrderOptions): Promise<Order>;
export function confirmDeliveryOrder(userId: string, deliveryId: string, input: OrderOptions, queued: QueuedConfirmation): Promise<SignalDelivery>;
export async function confirmDeliveryOrder(userId: string, deliveryId: string, input: OrderOptions = {}, queued?: QueuedConfirmation): Promise<Order | SignalDelivery> {
  return submitOrder(userId, orderOptionsSchema.parse(input), deliveryId, queued);
}

// Compatibility for existing API callers; routes will be migrated in R2.
export function placeWebOrder(userId: string, input: OrderOptions & {
  symbol?: string; market?: Signal['market']; direction?: Order['direction'];
}, deliveryId?: string): Promise<Order> {
  return deliveryId ? confirmDeliveryOrder(userId, deliveryId, input) : placeDirectOrder(userId, input as DirectOrderInput);
}

async function submitOrder(userId: string, input: OrderOptions & Partial<DirectOrderInput>, deliveryId?: string, queued?: QueuedConfirmation): Promise<Order | SignalDelivery> {
  return withUserTradingLock(userId, async () => {
    const user = await db.getUserById(userId);
    validateActiveUser(user);
    const preview = !deliveryId ? await consumeOrderPreview(userId, input as DirectOrderInput) : undefined;
    if (deliveryId && input.previewToken) throw new TradeError(400, 'Preview tokens must be confirmed through the direct orders endpoint');
    let delivery: SignalDelivery | null = null;
    let signal: Signal | null = null;
    if (deliveryId) {
      delivery = await db.getDelivery(deliveryId);
      if (!delivery || delivery.userId !== userId) throw new TradeError(404, 'Delivery not found');
      if (!['pending', 'order_failed'].includes(delivery.status)) throw new TradeError(409, 'Delivery cannot be confirmed in its current state', { currentStatus: delivery.status });
      if (queued && delivery.orderToken !== queued.orderToken) throw new TradeError(409, 'Order token mismatch');
      signal = await db.getSignal(delivery.signalId);
      validateSignal(signal);
      const existing = await queryOne<Order>("SELECT * FROM orders WHERE delivery_id = $1 AND order_role = 'entry' ORDER BY created_at DESC LIMIT 1", [delivery.id]);
      // An ambiguous or failed submission requires reconciliation before another confirmation.
      if (existing) throw new TradeError(409, 'Delivery already has an order', { orderId: existing.id });
    }
    const symbol = signal?.symbol ?? preview!.symbol;
    const market = signal?.market ?? input.market!;
    const direction = signal ? (signal.direction === 'long' ? 'buy' : 'sell') : input.direction!;
    const broker = queued ? config.PREFERRED_BROKER : input.broker ?? 'longbridge';
    if (queued && input.broker !== undefined) throw new TradeError(400, 'Broker selection requires immediate order execution');
    if (broker === 'binance' && market !== 'btc') throw new TradeError(400, 'Binance orders require the btc market');
    if (broker === 'futu' && market === 'btc') throw new TradeError(400, 'Futu does not support the btc market');
    const binding = queued ? await queueBinding(userId, config.PREFERRED_BROKER) : undefined;
    const baseAdapter = getBrokerAdapter(broker);
    const adapter = await baseAdapter.prepareOrder?.(userId) ?? baseAdapter;
    const snapshot = await adapter.getAccountSnapshotForOrder(userId).catch(error => {
      if (broker !== 'longbridge') throw new TradeError(409, `${broker} account unavailable; reconnect the broker before trading`);
      throw error;
    });
    if (queued && (snapshot.source !== 'live' || snapshot.broker !== broker || adapter.broker !== broker)) {
      throw new TradeError(409, 'Broker snapshot does not match confirmation');
    }
    const rawPct = input.positionPct ?? delivery?.adjustedPositionPct ?? signal?.suggestedPositionPct;
    const requestedPct = rawPct == null ? undefined : Number(rawPct);
    if (requestedPct !== undefined) validatePositionPct(requestedPct);
    const { referencePrice, quantity, positionPct } = preview
      ? await sizeOrder(symbol, market, snapshot, { ...input, broker, quantity: preview.normalizedQuantity, entryPrice: preview.price, price: preview.price }, userId)
      : await sizeOrder(symbol, market, snapshot, { ...input, broker, positionPct: requestedPct }, userId);
    if (preview && quantity !== preview.normalizedQuantity) throw new TradeError(409, 'Lot rules changed; request a fresh preview');
    const protection = resolveProtection(signal ?? { direction: direction === 'buy' ? 'long' : 'short' }, input, referencePrice);
    const risk = preview
      ? await runPreTradeRisk(user, preview, snapshot, positionPct)
      : await checkRisk({ user, symbol, market, direction, suggestedPositionPct: positionPct,
      accountSnapshot: snapshot, manualPositions: await db.getManualPositions(userId) });
    requireAcceptedRisk(risk, input.overrideWarning);
    if (preview) {
      await verifyPreviewBinding(userId, preview);
      await reserveOrderSubmission(userId, preview);
    }
    if (!signal) signal = await db.createSignal({ symbol, market, direction: direction === 'buy' ? 'long' : 'short',
      confidence: 100, suggestedPositionPct: positionPct, reasoning: 'Direct order',
      expiresAt: new Date(), ...protection });
    if (!delivery) delivery = await db.createSignalDelivery({ userId, signalId: signal.id, orderToken: randomUUID(),
      riskCheckResult: risk, sentAt: new Date(), status: 'pending' });
    // Expiry/ignore/confirm all use conditional updates: only one can win this claim.
    // Recheck expiry in the UPDATE because quotes and risk checks may take time.
    const orderType = (preview?.orderType ?? input.orderType ?? 'LO') as 'LO' | 'MO';
    const limitPrice = orderType === 'MO' ? undefined : (preview?.price ?? input.entryPrice ?? input.price ?? referencePrice);
    let confirmation: McpExecutionConfirmation | undefined;
    if (preview) {
      confirmation = { confirmed: true, preview };
    } else if (!queued) {
      const confirmationSymbol = adapter.broker === 'binance' ? symbol : normalizeSymbol(symbol, market);
      let confirmationCode: string | undefined;
      if (adapter.broker === 'longbridge') {
        const credentials = await getLongbridgeCredentials(userId);
        if (credentials && 'authType' in credentials && credentials.authType === 'oauth_mcp') {
          try {
            const ready = await ensureLongbridgeOAuth(userId, credentials);
            const client = new LongbridgeMcpClient(ready.mcpUrl, ready.accessToken);
            const mcpArgs: Record<string, unknown> = {
              symbol: confirmationSymbol,
              side: direction === 'buy' ? 'Buy' : 'Sell',
              order_type: orderType,
              submitted_quantity: String(quantity),
              time_in_force: 'Day',
            };
            if (orderType === 'LO') mcpArgs.submitted_price = String(limitPrice);
            const mcpPreview = orderPayload(await client.callTool('submit_order', mcpArgs));
            const code = mcpPreview.confirmation_code ?? mcpPreview.confirmationCode;
            if (typeof code !== 'string' || !code.trim()) throw new Error('Missing confirmation code');
            confirmationCode = code;
          } catch {
            throw new TradeError(502, 'Longbridge official order preview unavailable');
          }
        }
      }
      const deliveryPreview: OrderPreview = {
        previewToken: randomUUID(),
        broker: adapter.broker,
        symbol: confirmationSymbol,
        market,
        direction,
        orderType,
        requestedQuantity: quantity,
        normalizedQuantity: quantity,
        price: limitPrice ?? referencePrice,
        estimatedNotional: quantity * (limitPrice ?? referencePrice),
        lotRuleNote: 'Confirmed delivery order',
        adjustmentWarnings: [],
        riskCheck: risk as PreviewRiskCheck,
        ...(confirmationCode ? { confirmationCode } : {}),
        expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(),
      };
      authorizeMcpOrderPreview(userId, deliveryPreview);
      confirmation = { confirmed: true, preview: deliveryPreview };
    }
    const orderToken = delivery.status === 'order_failed' ? randomUUID() : delivery.orderToken;
    const claimed = await queryOne<SignalDelivery>(`UPDATE signal_deliveries SET status = 'confirmed', confirmed_at = NOW(),
      adjusted_position_pct = $3, override_risk_warning = $4, order_token = $5, queued_intent = $7::jsonb, next_dispatch_at = NULL,
      override_risk_warning_at = CASE WHEN $4 THEN NOW() ELSE NULL END
      WHERE id = $1 AND user_id = $2 AND status IN ('pending', 'order_failed')
      AND ($6::boolean OR EXISTS (SELECT 1 FROM signals s WHERE s.id = signal_deliveries.signal_id
        AND s.status IN ('generated', 'sent') AND s.expires_at > NOW())) RETURNING *`,
    [delivery.id, userId, queued ? requestedPct : positionPct, input.overrideWarning ?? false, orderToken, !deliveryId,
      queued ? JSON.stringify({ broker, binding, symbol, market, direction, orderType, quantity, price: referencePrice,
        expires: new Date(signal.expiresAt).getTime() }) : null]);
    if (!claimed) throw new TradeError(409, 'Delivery already handled or signal expired');
    publishTradingEvent('delivery', claimed, userId);
    if (queued) {
      try { await queued.enqueue(claimed); }
      catch { logger.warn(`Confirmed delivery ${claimed.id} awaiting queue recovery`); }
      return claimed;
    }
    let order = await db.createOrder({ deliveryId: delivery.id, userId, broker: adapter.broker,
      symbol, market, direction, quantity, referencePrice,
      limitPrice,
      orderType, orderRole: 'entry', preOrderRiskCheck: risk });
    const automatic = await createEntryProtection(order, { ...signal, ...protection });
    const result = await submitOnce(order, claimed, () => adapter.executeOrder(user, order, confirmation));
    if (!result.success) {
      await db.updateOrderStatus(order.id, 'failed', { failureType: result.failureType, failureMessage: result.failureMessage });
      publishTradingEvent('order', { ...order, status: 'failed', failureMessage: result.failureMessage }, userId);
      await setDeliveryStatus(delivery, 'order_failed');
      throw new TradeError(502, result.failureMessage ?? 'Broker rejected order', { orderId: order.id });
    }
    order = { ...order, status: result.orderStatus ?? 'submitted', brokerOrderId: result.brokerOrderId,
      executedPrice: result.executedPrice, filledQuantity: result.executedQty, deepLink: result.deepLink };
    await db.updateOrderStatus(order.id, order.status, order);
    publishTradingEvent('order', order, userId);
    await setDeliveryStatus(delivery, order.status === 'filled' ? 'completed' : 'order_placed');
    await adapter.invalidatePositionCache(userId).catch(error => logger.warn('Order cache invalidation deferred', error));
    if (automatic) await slTpEngine.poll().catch(error => logger.warn('Order protection reconciliation deferred', error));
    return order;
  });
}

export async function ignoreDelivery(userId: string, deliveryId: string): Promise<SignalDelivery> {
  return withUserTradingLock(userId, async () => {
    validateActiveUser(await db.getUserById(userId));
    const delivery = await db.getDelivery(deliveryId);
    if (!delivery || delivery.userId !== userId) throw new TradeError(404, 'Delivery not found');
    const ignored = await queryOne<SignalDelivery>(`UPDATE signal_deliveries SET status = 'ignored', ignored_at = NOW()
      WHERE id = $1 AND user_id = $2 AND status IN ('pending', 'order_failed') RETURNING *`, [deliveryId, userId]);
    if (!ignored) throw new TradeError(409, 'Delivery already handled');
    publishTradingEvent('delivery', ignored, userId);
    return ignored;
  });
}

export const abandonDelivery = ignoreDelivery;

type CancelOrderWithContext = (
  user: User,
  brokerOrderId: string,
  context?: { symbol?: string; market?: string },
) => Promise<BrokerOrderResult>;

export async function cancelEntryOrder(userId: string, orderId: string) {
  return withUserTradingLock(userId, async () => {
    const user = await db.getUserById(userId);
    validateActiveUser(user);
    const order = await db.getOrder(orderId);
    if (!order || order.userId !== userId) throw new TradeError(404, 'Order not found');
    if ((order.orderRole && order.orderRole !== 'entry') || !['submitted', 'partial_filled'].includes(order.status) || !order.brokerOrderId || order.deepLink) {
      throw new TradeError(409, 'Order cannot be cancelled directly');
    }
    const adapter = getBrokerAdapter(order.broker);
    const cancelOrder = adapter.cancelOrder.bind(adapter) as CancelOrderWithContext;
    const result = await cancelOrder(user, order.brokerOrderId, { symbol: order.symbol, market: order.market });
    if (!result.success) throw new TradeError(502, result.failureMessage ?? 'Cancellation failed');
    const detail = await adapter.orderDetail?.(order.brokerOrderId, userId);
    if (detail) {
      await db.updateOrderStatus(order.id, detail.status, { executedPrice: detail.executedPrice, filledQuantity: detail.filledQuantity });
      publishTradingEvent('order', { ...order, ...detail, id: order.id }, userId);
      if (order.broker === 'longbridge') await slTpEngine.handleOrderUpdate(detail);
    }
    await adapter.invalidatePositionCache(userId).catch(error => logger.warn('Order cache invalidation deferred', error));
    return { orderId, status: detail?.status ?? order.status, cancellationRequested: true };
  });
}

export async function resolveReconciliationOrder(
  userId: string,
  orderId: string,
  resolution: 'cancelled' | 'filled',
): Promise<Order> {
  return withUserTradingLock(userId, async () => {
    validateActiveUser(await db.getUserById(userId));
    const order = await db.getOrder(orderId);
    if (!order || order.userId !== userId) throw new TradeError(404, 'Order not found');
    if (order.status !== 'reconciliation') {
      throw new TradeError(409, 'Order is not in reconciliation state', { currentStatus: order.status });
    }
    const failureMessage = resolution === 'filled'
      ? '用户已人工核对：标记已成交并解锁'
      : '用户已人工核对：标记已撤单并解锁';
    const extra = resolution === 'filled'
      ? { failureMessage, filledQuantity: order.filledQuantity || order.quantity }
      : { failureMessage };
    await db.updateOrderStatus(order.id, resolution, extra);
    if (order.deliveryId) {
      const delivery = await db.getDelivery(order.deliveryId);
      if (delivery && delivery.userId === userId && delivery.status === 'reconciliation') {
        await setDeliveryStatus(delivery, resolution === 'filled' ? 'completed' : 'order_failed');
      }
    }
    const updated: Order = { ...order, status: resolution, ...extra };
    logger.info('Reconciliation order resolved by user', {
      audit: 'reconciliation_resolved',
      userId,
      orderId: order.id,
      deliveryId: order.deliveryId,
      broker: order.broker,
      symbol: order.symbol,
      market: order.market,
      previousStatus: order.status,
      resolution,
      resolvedAt: new Date().toISOString(),
    });
    publishTradingEvent('order', updated, userId);
    await getBrokerAdapter(order.broker).invalidatePositionCache(userId)
      .catch(error => logger.warn('Order cache invalidation deferred', error));
    return updated;
  });
}

export async function closeProtection(userId: string, protectionId: string) {
  return withUserTradingLock(userId, async () => {
    validateActiveUser(await db.getUserById(userId));
    const protection = await db.getPositionProtection(protectionId);
    if (!protection || protection.userId !== userId) throw new TradeError(404, 'Protection not found');
    if (protection.status !== 'active') throw new TradeError(409, 'Protection is not active');
    await slTpEngine.closePositionNow(protectionId);
    const updated = await db.getPositionProtection(protectionId);
    if (updated) publishTradingEvent('protection', updated, userId);
    await getBrokerAdapter('longbridge').invalidatePositionCache(userId).catch(error => logger.warn('Position cache invalidation deferred', error));
    return { protectionId, closeRequested: true };
  });
}
