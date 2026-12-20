import { sendOrderOnce } from './submission';
import { applyOrderUpdate } from './order-state';
import { assertSubmissionsEnabled, isBrokerOrder, orderAccountBinding } from './order-mode';
import { boundSnapshot, reservationSnapshotStart, reserveOrder } from './reservations';
import { deliverOrderNotice } from './order-notice';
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
import { queryOne, transaction } from '../../db/postgres';
import { Order } from '../../models/order';
import { Signal, SignalDelivery } from '../../models/signal';
import { User } from '../../models/user';
import { getBrokerAdapter } from '../broker';
import type { BrokerOrderResult } from '../broker/types';
import { checkRisk } from '../risk/engine';
import { slTpEngine } from '../sl-tp/engine';
import { logger } from '../../utils/logger';
import { publishTradingEvent } from '../notification/events';
import { createEntryProtection, requireAcceptedRisk, withUserTradingLock } from './lifecycle';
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
  const options = orderOptionsSchema.parse(input);
  if (options.orderType === 'MO' && (options.entryPrice !== undefined || options.price !== undefined)) {
    throw new TradeError(400, 'Market orders must not specify a limit price');
  }
  return submitOrder(userId, options, deliveryId, queued);
}

// Compatibility for existing API callers; routes will be migrated in R2.
export function placeWebOrder(userId: string, input: OrderOptions & {
  symbol?: string; market?: Signal['market']; direction?: Order['direction'];
}, deliveryId?: string): Promise<Order> {
  return deliveryId ? confirmDeliveryOrder(userId, deliveryId, input) : placeDirectOrder(userId, input as DirectOrderInput);
}

async function submitOrder(userId: string, input: OrderOptions & Partial<DirectOrderInput>, deliveryId?: string, queued?: QueuedConfirmation): Promise<Order | SignalDelivery> {
  return withUserTradingLock(userId, async () => {
    assertSubmissionsEnabled();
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
    const accountBinding = await orderAccountBinding(userId, broker, true);
    const baseAdapter = getBrokerAdapter(broker);
    const adapter = await baseAdapter.prepareOrder?.(userId) ?? baseAdapter;
    const snapshotStartedAt = await reservationSnapshotStart();
    const snapshot = await adapter.getAccountSnapshotForOrder(userId).catch(error => {
      if (broker !== 'longbridge') throw new TradeError(409, `${broker} account unavailable; reconnect the broker before trading`);
      throw error;
    });
    if (snapshot.source !== 'live' || snapshot.broker !== broker || adapter.broker !== broker) {
      throw new TradeError(409, 'Broker snapshot does not match confirmation');
    }
    const rawPct = input.positionPct ?? delivery?.adjustedPositionPct ?? signal?.suggestedPositionPct;
    const requestedPct = rawPct == null ? undefined : Number(rawPct);
    if (requestedPct !== undefined) validatePositionPct(requestedPct);
    const confirmedLimit = preview?.orderType === 'MO' ? undefined : preview?.price;
    const { referencePrice, quantity, positionPct } = preview
      ? await sizeOrder(symbol, market, snapshot, { ...input, broker, quantity: preview.normalizedQuantity, entryPrice: confirmedLimit, price: confirmedLimit }, userId)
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
    const prepared = await transaction(async client => {
      assertSubmissionsEnabled();
      const source = signal ?? await db.createSignal({ symbol, market, direction: direction === 'buy' ? 'long' : 'short',
        confidence: 100, suggestedPositionPct: positionPct, reasoning: 'Direct order',
        expiresAt: new Date(), ...protection }, client);
      const target = delivery ?? await db.createSignalDelivery({ userId, signalId: source.id, orderToken: randomUUID(),
        riskCheckResult: risk, sentAt: new Date(), status: 'pending' }, client);
      const orderToken = target.status === 'order_failed' ? randomUUID() : target.orderToken;
      const claimed = await queryOne<SignalDelivery>(`UPDATE signal_deliveries SET status = 'confirmed', confirmed_at = NOW(),
        adjusted_position_pct = $3, override_risk_warning = $4, order_token = $5, queued_intent = $7::jsonb, next_dispatch_at = NULL,
        override_risk_warning_at = CASE WHEN $4 THEN NOW() ELSE NULL END
        WHERE id = $1 AND user_id = $2 AND status IN ('pending', 'order_failed')
        AND order_token = $8
        AND ($6::boolean OR EXISTS (SELECT 1 FROM signals s WHERE s.id = signal_deliveries.signal_id
          AND s.status IN ('generated', 'sent') AND s.expires_at > NOW())) RETURNING *`,
      [target.id, userId, queued ? requestedPct : positionPct, input.overrideWarning ?? false, orderToken, !deliveryId,
        queued ? JSON.stringify({ broker, binding, symbol, market, direction, orderType, quantity, price: referencePrice,
          expires: new Date(source.expiresAt).getTime() }) : null, target.orderToken], client);
      if (!claimed) throw new TradeError(409, 'Delivery already handled or signal expired');
      const terms = { deliveryId: target.id, userId, broker: adapter.broker, symbol, market, direction, quantity,
        referencePrice, limitPrice, orderType, orderRole: 'entry' as const, preOrderRiskCheck: risk,
        intentId: orderToken, accountBinding };
      await reserveOrder(client, terms, boundSnapshot(snapshot, snapshotStartedAt), positionPct);
      const entry = queued ? null : await db.createOrder(terms, client);
      return { entry, claimed, source };
    });
    const { claimed, entry, source } = prepared;
    publishTradingEvent('delivery', claimed, userId);
    if (queued) {
      try { await queued.enqueue(claimed); }
      catch { logger.warn(`Confirmed delivery ${claimed.id} awaiting queue recovery`); }
      return claimed;
    }
    if (!entry) throw new TradeError(409, 'Missing immediate order');
    const automatic = await createEntryProtection(entry, { ...source, ...protection });
    const order = await sendOrderOnce(entry, () => adapter.executeOrder(user, entry, confirmation));
    if (order.status === 'failed') {
      throw new TradeError(502, order.failureMessage ?? 'Broker rejected order', { orderId: order.id });
    }
    if (order.status === 'notify_only') return deliverOrderNotice(claimed, order);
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
    if ((order.orderRole && order.orderRole !== 'entry') || !['submitted', 'partial_filled'].includes(order.status) || !isBrokerOrder(order)) {
      throw new TradeError(409, 'Order cannot be cancelled directly');
    }
    const binding = await orderAccountBinding(userId, order.broker, true);
    if (order.accountBinding && order.accountBinding !== binding) {
      throw new TradeError(409, 'Broker binding changed; verify order before cancellation');
    }
    const adapter = getBrokerAdapter(order.broker);
    const cancelOrder = adapter.cancelOrder.bind(adapter) as CancelOrderWithContext;
    const result = await cancelOrder(user, order.brokerOrderId, { symbol: order.symbol, market: order.market });
    if (!result.success) throw new TradeError(502, result.failureMessage ?? 'Cancellation failed');
    const context = { symbol: order.symbol, market: order.market };
    const detail = await (adapter.getOrderDetail
      ? adapter.getOrderDetail(userId, order.brokerOrderId, context)
      : adapter.orderDetail?.(order.brokerOrderId, userId, context))?.catch(() => null);
    const changed = detail && detail.orderId === order.brokerOrderId && Number.isFinite(detail.filledQuantity)
      && (!order.accountBinding || order.accountBinding === await orderAccountBinding(userId, order.broker))
      ? await applyOrderUpdate(order, detail.status, { executedPrice: detail.executedPrice, filledQuantity: detail.filledQuantity })
      : null;
    await adapter.invalidatePositionCache(userId).catch(error => logger.warn('Order cache invalidation deferred', error));
    return { orderId, status: changed?.status ?? order.status, cancellationRequested: true };
  });
}

export async function resolveReconciliationOrder(
  userId: string,
  orderId: string,
  input: { resolution: 'cancelled' | 'filled'; version: number; filledQuantity: number; evidenceRef: string },
): Promise<Order> {
  return withUserTradingLock(userId, async () => {
    validateActiveUser(await db.getUserById(userId));
    const order = await db.getOrder(orderId);
    if (!order || order.userId !== userId) throw new TradeError(404, 'Order not found');
    if ((order.status !== 'reconciliation' && !order.reviewRequired) || order.version !== input.version) {
      throw new TradeError(409, 'Order changed; reload before reconciliation');
    }
    const { resolution, filledQuantity } = input;
    if (!input.evidenceRef?.trim() || input.evidenceRef.trim().length > 256 || !Number.isFinite(filledQuantity)
        || Math.round(filledQuantity * 1e6) / 1e6 !== filledQuantity || filledQuantity < Number(order.filledQuantity ?? 0)
        || filledQuantity > Number(order.quantity) || (resolution === 'filled') !== (filledQuantity === Number(order.quantity))) {
      throw new TradeError(400, 'Verified quantity and evidence are required');
    }
    const updated = await applyOrderUpdate(order, resolution, { filledQuantity, failureMessage: '已人工核对' },
      { evidence: { actorId: userId, reference: input.evidenceRef.trim() } });
    if (!updated) throw new TradeError(409, 'Order changed; reload before reconciliation');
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
    if (protection.status !== 'active' && !(protection.status === 'triggered' && protection.takeProfitOrderId)) {
      throw new TradeError(409, 'Protection is not active');
    }
    const exit = await slTpEngine.closePositionNow(protectionId);
    return { protectionId, closeRequested: !!exit, orderId: exit?.id, status: exit?.status };
  });
}
