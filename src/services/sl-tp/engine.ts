import { randomUUID } from 'crypto';
import { Order, PositionProtection } from '../../models/order';
import { Signal } from '../../models/signal';
import * as db from '../../db/queries';
import { query, queryOne, transaction } from '../../db/postgres';
import { getBrokerAdapter, BrokerOrderUpdate } from '../broker';
import { authorizeMcpOrderPreview, McpExecutionConfirmation } from '../broker/order-confirmation';
import { orderPayload } from '../broker/mcp-order';
import { getLongbridgeCredentials } from '../longbridge/connection';
import { ensureLongbridgeOAuth } from '../longbridge/oauth';
import { LongbridgeMcpClient } from '../longbridge/mcp-client';
import { normalizeSymbol } from '../market-data/symbol';
import type { OrderPreview, PreviewRiskCheck } from '../trading/order-preview';
import * as marketData from '../market-data';
import { logger } from '../../utils/logger';
import { config } from '../../config';
import { publishTradingEvent } from '../notification/events';
import type { ProtectionNotificationEvent } from '../notification/pusher';

const DEFAULT_ALERT_COOLDOWN_MS = 5 * 60_000;

export interface SlTpEngineOptions {
  alertCooldownMs?: number;
}

/** Advisory SL/TP tracking. Only a manual close can submit a new exit. */
export class SlTpEngine {
  private timer?: ReturnType<typeof setInterval>;
  private orderSubscriptions = new Map<string, () => Promise<void>>();
  private pushFailures = new Map<string, string>();
  private quoteSubscriptions = new Map<string, () => Promise<void>>();
  private alertCooldowns = new Map<string, number>();
  private alertCooldownMs: number;
  private polling = false;
  private pollTask?: Promise<void>;
  private starting?: Promise<void>;
  private stopped = false;
  private operationQueue: Promise<unknown> = Promise.resolve();

  constructor(options?: SlTpEngineOptions) {
    this.alertCooldownMs = Math.max(0, options?.alertCooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS);
  }

  setAlertCooldownMs(ms: number): void {
    this.alertCooldownMs = Math.max(0, ms);
  }

  clearAlertCooldowns(protectionId?: string): void {
    if (!protectionId) {
      this.alertCooldowns.clear();
      return;
    }
    const prefix = `${protectionId}:`;
    for (const key of this.alertCooldowns.keys()) {
      if (key.startsWith(prefix)) this.alertCooldowns.delete(key);
    }
  }

  private async notify(p: PositionProtection, event: ProtectionNotificationEvent, price?: number): Promise<void> {
    try {
      const { notifyProtectionUpdate } = await import('../notification/pusher');
      await notifyProtectionUpdate(p, event, price);
    } catch (error) { logger.warn('Protection notification deferred', error); }
  }

  private async updateProtectionState(id: string, data: Partial<PositionProtection>): Promise<void> {
    await db.updatePositionProtection(id, data);
    try {
      const current = await db.getPositionProtection(id);
      if (current) publishTradingEvent('protection', { ...current, ...data }, current.userId);
    } catch (error) { logger.warn('Protection event deferred', error); }
  }

  private async updateOrderState(id: string, status: Order['status'], data: Partial<Order> = {}): Promise<void> {
    await db.updateOrderStatus(id, status, data);
    try {
      const current = await db.getOrder(id);
      if (current) publishTradingEvent('order', { ...current, ...data, status }, current.userId);
    } catch (error) { logger.warn('Order event deferred', error); }
  }

  start(): Promise<void> {
    if (this.starting) return this.starting;
    this.starting = this.startEngine().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private async startEngine(): Promise<void> {
    if (this.timer || config.COLD_START_MODE) return;
    this.stopped = false;
    // A failed push connection must not disable recovery polling.
    await this.connectOrderUpdates();
    if (this.stopped) return;
    this.timer = setInterval(() => { void this.poll().catch(error => logger.error('SL/TP poll failed', error)); }, 5000);
    this.timer.unref();
    await this.poll();
  }

  private async connectOrderUpdates(userId?: string): Promise<void> {
    const key = userId ?? '__env__';
    if (this.orderSubscriptions.has(key)) return;
    try {
      const adapter = getBrokerAdapter('longbridge');
      const unsubscribe = await adapter.subscribeOrderUpdates?.(update => {
        void this.handleOrderUpdate(update, userId).catch(error => logger.error('SL/TP order update failed', error));
      }, userId);
      if (this.stopped) await unsubscribe?.();
      else if (unsubscribe) {
        this.orderSubscriptions.set(key, unsubscribe);
        this.pushFailures.delete(key);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (this.pushFailures.get(key) !== reason) {
        this.pushFailures.set(key, reason);
        logger.warn('SL/TP push unavailable; polling remains enabled', error);
      }
    }
  }

  async disconnectUserOrderUpdates(userId: string): Promise<void> {
    const unsubscribe = this.orderSubscriptions.get(userId);
    this.orderSubscriptions.delete(userId);
    this.pushFailures.delete(userId);
    await unsubscribe?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const results: PromiseSettledResult<unknown>[] = await Promise.allSettled([this.starting]);
    const cleanup = [...this.quoteSubscriptions.values()];
    this.quoteSubscriptions.clear();
    cleanup.push(...this.orderSubscriptions.values());
    this.orderSubscriptions.clear();
    this.pushFailures.clear();
    this.alertCooldowns.clear();
    results.push(...await Promise.allSettled(cleanup.map(unsubscribe => unsubscribe())));
    results.push(...await Promise.allSettled([this.pollTask, this.operationQueue]));
    const failure = results.find(result => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }

  async createProtection(entry: Order, signal: Signal): Promise<PositionProtection | null> {
    if (entry.broker !== 'longbridge' || ![signal.stopLossPct, signal.takeProfitPct, signal.trailingStopPct].some(value => value != null)) return null;
    for (const value of [signal.stopLossPct, signal.takeProfitPct, signal.trailingStopPct]) {
      if (value != null && (!Number.isFinite(Number(value)) || Number(value) <= 0 || Number(value) >= 100)) throw new Error('Protection percentages must be between 0 and 100');
    }
    const existing = await db.getPositionProtectionByEntryOrder(entry.id);
    if (existing) return existing;
    const price = Number(entry.referencePrice);
    if (!Number.isFinite(price) || !(price > 0)) throw new Error('Protection requires a positive entry reference price');
    const sign = entry.direction === 'buy' ? 1 : -1;
    const stopPct = signal.stopLossPct ?? signal.trailingStopPct;
    const protection = await db.createPositionProtection({
      userId: entry.userId, entryOrderId: entry.id, symbol: entry.symbol, market: entry.market,
      direction: sign === 1 ? 'long' : 'short', quantity: entry.quantity, entryPrice: price,
      stopLossPrice: stopPct == null ? undefined : price * (1 - sign * stopPct / 100),
      takeProfitPrice: signal.takeProfitPct == null ? undefined : price * (1 + sign * signal.takeProfitPct / 100),
      trailingStopPct: signal.trailingStopPct, status: 'pending_entry',
    });
    publishTradingEvent('protection', protection, entry.userId);
    return protection;
  }

  private openProtections(): Promise<PositionProtection[]> {
    return query<PositionProtection>(`SELECT p.* FROM position_protections p
      JOIN orders o ON o.id = p.entry_order_id
      WHERE o.broker = 'longbridge' AND (p.status IN ('pending_entry', 'active')
        OR (p.status = 'triggered' AND p.take_profit_order_id IS NOT NULL))`);
  }

  // Transaction-scoped advisory locks serialize quotes, push, polling and manual closes
  // across all worker processes without an expiring lock during broker I/O.
  private async locked<T>(id: string, work: (protection: PositionProtection) => Promise<T>): Promise<T | undefined> {
    if (this.stopped) return undefined;
    // Limit this process to one outstanding advisory lock so quote bursts cannot
    // occupy the entire connection pool waiting for the same protection.
    const result = this.operationQueue.then(() => transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`protection:${id}`]);
      const protection = await db.getPositionProtection(id);
      return protection ? work(protection) : undefined;
    }));
    this.operationQueue = result.catch(() => undefined);
    return result;
  }

  async handleOrderUpdate(update: BrokerOrderUpdate, userId?: string): Promise<void> {
    if (this.stopped) return;
    const order = await queryOne<Order>('SELECT * FROM orders WHERE broker = $1 AND broker_order_id = $2'
      + (userId ? ' AND user_id = $3' : ''), userId ? ['longbridge', update.orderId, userId] : ['longbridge', update.orderId]);
    if (!order || this.stopped) return; // A fill may arrive before submitOrder returns; polling reconciles it.
    let matched = false;
    for (const protection of await this.openProtections()) {
      if (this.stopped) return;
      if (![protection.entryOrderId, protection.stopLossOrderId, protection.takeProfitOrderId].includes(order.id)) continue;
      matched = true;
      await this.locked(protection.id, current => this.applyUpdate(current, order, update));
    }
    if (!this.stopped && !matched && !(order.status === 'filled' && update.status !== 'filled')
      && !(['cancelled', 'failed'].includes(order.status) && ['submitted', 'partial_filled'].includes(update.status))) {
      await this.updateOrderState(order.id, update.status, {
        executedPrice: update.executedPrice, filledQuantity: Math.max(Number(order.filledQuantity ?? 0), update.filledQuantity),
      });
    }
  }

  private async applyUpdate(p: PositionProtection, order: Order, update: BrokerOrderUpdate): Promise<void> {
    const fresh = await db.getOrder(order.id) ?? order;
    if (fresh.status === 'filled' && update.status !== 'filled') return;
    if (['cancelled', 'failed'].includes(fresh.status) && ['submitted', 'partial_filled'].includes(update.status)) return;
    const effectiveFilledQty = Math.max(Number(fresh.filledQuantity ?? 0), Number(update.filledQuantity ?? 0));
    await this.updateOrderState(order.id, update.status, {
      executedPrice: update.executedPrice, filledQuantity: effectiveFilledQty,
    });
    if (order.id === p.entryOrderId && p.status === 'pending_entry') {
      if (
        (update.status === 'filled' && effectiveFilledQty > 0)
        || (update.status === 'partial_filled' && effectiveFilledQty > 0)
        || ((update.status === 'cancelled' || update.status === 'failed') && effectiveFilledQty > 0)
      ) {
        await this.activate(p, {
          ...fresh,
          executedPrice: update.executedPrice ?? fresh.executedPrice,
          filledQuantity: effectiveFilledQty,
          status: update.status,
        });
      } else if (update.status === 'cancelled' || update.status === 'failed') {
        await this.updateProtectionState(p.id, { status: 'cancelled' });
        this.clearAlertCooldowns(p.id);
      }
    } else if (order.id === p.entryOrderId && p.status === 'active') {
      const updates: Partial<PositionProtection> = {};
      if (effectiveFilledQty > Number(p.quantity)) {
        updates.quantity = effectiveFilledQty;
      }
      const nextExecPrice = Number(update.executedPrice);
      const prevEntryPrice = Number(p.entryPrice);
      if (Number.isFinite(nextExecPrice) && nextExecPrice > 0 && Number.isFinite(prevEntryPrice) && prevEntryPrice > 0 && nextExecPrice !== prevEntryPrice) {
        const ratio = nextExecPrice / prevEntryPrice;
        updates.entryPrice = nextExecPrice;
        if (p.stopLossPrice != null) updates.stopLossPrice = Number((Number(p.stopLossPrice) * ratio).toFixed(6));
        if (p.takeProfitPrice != null) updates.takeProfitPrice = Number((Number(p.takeProfitPrice) * ratio).toFixed(6));
      }
      if (Object.keys(updates).length > 0) {
        await this.updateProtectionState(p.id, updates);
      }
      if (update.status === 'filled') {
        await db.updateDeliveryStatus(fresh.deliveryId, 'completed');
      }
    } else if (order.id === p.stopLossOrderId && update.status === 'filled' && p.status !== 'triggered' && p.status !== 'completed') {
      // Broker stop won the OCO race: never submit another exit.
      await this.updateProtectionState(p.id, { status: 'triggered' });
      await this.notify({ ...p, status: 'triggered' }, 'stop_loss', update.executedPrice);
      await this.unwatchQuotes(p.id);
      await getBrokerAdapter('longbridge').invalidatePositionCache(p.userId);
    } else if (order.id === p.takeProfitOrderId && update.status === 'filled') {
      await this.updateProtectionState(p.id, { status: 'completed' });
      await this.unwatchQuotes(p.id);
      await getBrokerAdapter('longbridge').invalidatePositionCache(p.userId);
    }
  }

  private async activate(p: PositionProtection, entry: Order): Promise<void> {
    const fillPrice = Number(entry.executedPrice ?? entry.referencePrice ?? p.entryPrice);
    if (!Number.isFinite(fillPrice) || !(fillPrice > 0) || !Number.isFinite(Number(entry.filledQuantity)) || !(Number(entry.filledQuantity) > 0)) throw new Error('Entry fill has no valid price/quantity');
    const ratio = fillPrice / Number(p.entryPrice);
    const stopLossPrice = p.stopLossPrice == null ? undefined : Number((Number(p.stopLossPrice) * ratio).toFixed(6));
    const takeProfitPrice = p.takeProfitPrice == null ? undefined : Number((Number(p.takeProfitPrice) * ratio).toFixed(6));
    // Protection tracking is advisory. Never submit broker stops from fills,
    // polling, or quote events: each new order requires user confirmation.
    const activated: PositionProtection = { ...p, status: 'active', entryPrice: fillPrice, quantity: Number(entry.filledQuantity),
      stopLossPrice, takeProfitPrice, highWaterMark: fillPrice };
    await this.updateProtectionState(p.id, { status: activated.status, entryPrice: fillPrice, quantity: activated.quantity,
      stopLossPrice, takeProfitPrice, highWaterMark: fillPrice });
    await this.notify(activated, 'activated');
    if (entry.status !== 'partial_filled') {
      await db.updateDeliveryStatus(entry.deliveryId, 'completed');
    }
    await this.watchQuotes(p);
  }

  private async watchQuotes(p: PositionProtection): Promise<void> {
    if (this.stopped || this.quoteSubscriptions.has(p.id)) return;
    try {
      const unsubscribe = await marketData.subscribeQuotes([p.symbol], p.market, quote => {
        void this.handleQuote(p.id, quote.price).catch(error => logger.error('SL/TP quote failed', error));
      });
      if (this.stopped) { await unsubscribe(); return; }
      this.quoteSubscriptions.set(p.id, unsubscribe);
    } catch (error) { logger.warn('SL/TP quotes unavailable; polling latest price', error); }
  }

  private async unwatchQuotes(id: string): Promise<void> {
    await this.quoteSubscriptions.get(id)?.();
    this.quoteSubscriptions.delete(id);
    this.clearAlertCooldowns(id);
  }

  async handleQuote(id: string, price: number): Promise<void> {
    if (this.stopped || !Number.isFinite(price) || price <= 0) return;
    await this.locked(id, async p => {
      if (p.status !== 'active') return;
      const long = p.direction === 'long';
      const previous = Number(p.highWaterMark ?? p.entryPrice ?? price);
      const highWaterMark = long ? Math.max(previous, price) : Math.min(previous, price);
      if (previous !== highWaterMark) await this.updateProtectionState(id, { highWaterMark });
      const tp = p.takeProfitPrice == null ? false : long ? price >= Number(p.takeProfitPrice) : price <= Number(p.takeProfitPrice);
      const trailing = p.trailingStopPct == null ? undefined : highWaterMark * (1 + (long ? -1 : 1) * Number(p.trailingStopPct) / 100);
      const sl = p.stopLossPrice == null ? false : long ? price <= Number(p.stopLossPrice) : price >= Number(p.stopLossPrice);
      if (sl || tp || (trailing != null && (long ? price <= trailing : price >= trailing))) {
        const triggerKind: ProtectionNotificationEvent = sl ? 'stop_loss' : tp ? 'take_profit' : 'trailing_stop';
        const cooldownKey = `${p.id}:${triggerKind}`;
        const now = Date.now();
        const lastAlertAt = this.alertCooldowns.get(cooldownKey);
        if (lastAlertAt !== undefined && now - lastAlertAt < this.alertCooldownMs) return;
        this.alertCooldowns.set(cooldownKey, now);
        await this.notify(p, triggerKind, price);
      }
    });
  }

  /** Manual close uses exactly the same cancellation barrier as TP/trailing. */
  async closePosition(id: string): Promise<void> {
    if (this.stopped) return;
    await this.locked(id, async p => {
      if (p.status === 'active') await this.closeLocked(p);
    });
  }

  async closePositionNow(id: string): Promise<void> {
    await this.closePosition(id);
  }

  private async closeLocked(p: PositionProtection, event: ProtectionNotificationEvent = 'closed', price?: number): Promise<void> {
    const adapter = getBrokerAdapter('longbridge');
    const user = await db.getUserById(p.userId);
    if (!user || !adapter.orderDetail) throw new Error('Cannot verify broker cancellation');
    let remaining = Number(p.quantity);
    if (p.stopLossOrderId) {
      const stop = await db.getOrder(p.stopLossOrderId);
      if (!stop?.brokerOrderId) throw new Error('Broker stop ID missing; refusing exit');
      let detail = await adapter.orderDetail(stop.brokerOrderId, p.userId);
      if (detail.status !== 'filled' && detail.status !== 'cancelled') {
        const result = await adapter.cancelOrder(user, stop.brokerOrderId);
        if (!result.success) throw new Error(result.failureMessage ?? 'Stop cancellation failed');
        // An accepted cancel request is not a final cancellation. Poll before exiting.
        for (let attempt = 0; attempt < 10; attempt++) {
          detail = await adapter.orderDetail(stop.brokerOrderId, p.userId);
          if (detail.status === 'cancelled' || detail.status === 'filled') break;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
      await this.applyUpdate(p, stop, detail);
      if (detail.status === 'filled') return;
      if (detail.status !== 'cancelled') throw new Error('Stop cancellation not confirmed; exit withheld');
      remaining -= detail.filledQuantity;
    }
    if (remaining <= 0) { await this.updateProtectionState(p.id, { status: 'triggered' }); return; }
    // A persisted exit is also an idempotency barrier after restart or a lost response.
    if (p.takeProfitOrderId) {
      const existingExit = await db.getOrder(p.takeProfitOrderId);
      if (!existingExit || existingExit.status !== 'failed' || existingExit.brokerOrderId) {
        throw new Error('Exit already exists; reconcile its status before resubmitting');
      }
    }
    const entry = await db.getOrder(p.entryOrderId);
    if (!entry) throw new Error('Entry order missing');
    const exitDirection: 'buy' | 'sell' = p.direction === 'long' ? 'sell' : 'buy';
    const normalizedSymbol = normalizeSymbol(p.symbol, p.market);
    let confirmationCode: string | undefined;
    if (typeof db.getBrokerAccount === 'function') {
      const credentials = await getLongbridgeCredentials(p.userId);
      if (credentials && 'authType' in credentials && credentials.authType === 'oauth_mcp') {
        const ready = await ensureLongbridgeOAuth(p.userId, credentials);
        const client = new LongbridgeMcpClient(ready.mcpUrl, ready.accessToken);
        const mcpPreview = orderPayload(await client.callTool('submit_order', {
          symbol: normalizedSymbol,
          side: exitDirection === 'buy' ? 'Buy' : 'Sell',
          order_type: 'MO',
          submitted_quantity: String(remaining),
          time_in_force: 'Day',
        }));
        const code = mcpPreview.confirmation_code ?? mcpPreview.confirmationCode;
        if (typeof code !== 'string' || !code.trim()) throw new Error('Longbridge official exit preview unavailable');
        confirmationCode = code;
      }
    }
    const exitPrice = price ?? Number(p.entryPrice ?? 0);
    const exitPreview: OrderPreview = {
      previewToken: randomUUID(),
      broker: 'longbridge',
      symbol: normalizedSymbol,
      market: p.market,
      direction: exitDirection,
      orderType: 'MO',
      requestedQuantity: remaining,
      normalizedQuantity: remaining,
      price: exitPrice,
      estimatedNotional: remaining * exitPrice,
      lotRuleNote: 'Protective exit order',
      adjustmentWarnings: [],
      riskCheck: {} as PreviewRiskCheck,
      ...(confirmationCode ? { confirmationCode } : {}),
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    };
    authorizeMcpOrderPreview(p.userId, exitPreview);
    const confirmation: McpExecutionConfirmation = { confirmed: true, preview: exitPreview };
    const exit = await db.createOrder({
      deliveryId: entry.deliveryId, userId: p.userId, broker: 'longbridge', symbol: p.symbol, market: p.market,
      direction: exitDirection, quantity: remaining,
      orderRole: 'exit', parentOrderId: entry.id, ocoGroupId: p.ocoGroupId, orderType: 'MO', timeInForce: 'Day',
    });
    let result;
    try {
      result = await adapter.executeOrder(user, exit, confirmation);
    } catch (err) {
      const failureMessage = err instanceof Error ? err.message : String(err);
      await this.updateOrderState(exit.id, 'failed', { failureType: 'retryable', failureMessage });
      throw err;
    }
    if (!result.success || result.mode !== 'A' || !result.brokerOrderId) {
      await this.updateOrderState(exit.id, 'failed', {
        failureType: result.failureType,
        failureMessage: result.failureMessage,
      });
      throw new Error(result.failureMessage ?? 'Exit placement failed');
    }
    await this.updateOrderState(exit.id, result.orderStatus ?? 'submitted', {
      brokerOrderId: result.brokerOrderId, executedPrice: result.executedPrice, filledQuantity: result.executedQty,
    });
    const nextStatus = result.orderStatus === 'filled' ? 'completed' : 'triggered';
    await this.updateProtectionState(p.id, { takeProfitOrderId: exit.id, status: nextStatus });
    await this.notify({ ...p, status: nextStatus, quantity: remaining }, event, price ?? result.executedPrice);
    await adapter.invalidatePositionCache(p.userId);
  }

  /** Recover pending entries and active legs on restart, and cover missed push events. */
  poll(): Promise<void> {
    if (this.stopped || this.pollTask) return this.pollTask ?? Promise.resolve();
    this.pollTask = this.runPoll().finally(() => { this.pollTask = undefined; });
    return this.pollTask;
  }

  private async runPoll(): Promise<void> {
    if (this.stopped || this.polling) return;
    this.polling = true;
    try {
      await this.connectOrderUpdates();
      for (const p of await this.openProtections()) {
        if (this.stopped) break;
        try {
          await this.connectOrderUpdates(p.userId);
          for (const id of [p.entryOrderId, p.stopLossOrderId, p.takeProfitOrderId]) {
            if (!id) continue;
            const order = await db.getOrder(id);
            const adapter = getBrokerAdapter('longbridge');
            if (order?.brokerOrderId && adapter.orderDetail) {
              await this.handleOrderUpdate(await adapter.orderDetail(order.brokerOrderId, order.userId), order.userId);
            } else if (order && id === p.entryOrderId && (order.status === 'failed' || order.status === 'cancelled')) {
              // BullMQ may still retry a retryable entry; keep its protection pending.
              if (order.failureType !== 'retryable') await this.locked(p.id, async current => {
                if (current.status === 'pending_entry') await this.updateProtectionState(p.id, { status: 'cancelled' });
              });
            }
          }
          const current = await db.getPositionProtection(p.id);
          if (current?.status === 'active') {
            await this.watchQuotes(current);
            const price = await marketData.getLatestPrice(p.symbol, p.market);
            if (price != null) await this.handleQuote(p.id, price);
          } else if (current && current.status !== 'pending_entry') {
            await this.unwatchQuotes(p.id);
          }
        } catch (error) { logger.error(`SL/TP reconciliation failed for ${p.id}`, error); }
      }
    } finally { this.polling = false; }
  }
}

export const slTpEngine = new SlTpEngine();
