import { randomUUID } from 'crypto';
import { Order, PositionProtection } from '../../models/order';
import { Signal } from '../../models/signal';
import * as db from '../../db/queries';
import { query, queryOne, withSessionLock } from '../../db/postgres';
import { getBrokerAdapter, BrokerOrderUpdate } from '../broker';
import { authorizeMcpOrderPreview, McpExecutionConfirmation } from '../broker/order-confirmation';
import { orderPayload } from '../broker/mcp-order';
import { getLongbridgeCredentials, getLongbridgeOrderMode } from '../longbridge/connection';
import { TradeError } from '../trading/errors';
import { assertSubmissionsEnabled, isBrokerOrder, orderAccountBinding } from '../trading/order-mode';
import { sendOrderOnce } from '../trading/submission';
import { boundSnapshot, reservationSnapshotStart } from '../trading/reservations';
import { applyOrderUpdate } from '../trading/order-state';
import { pollOrder } from '../trading/order-poll';
import { prepareExit, remainingExitQuantity, validateClosingEntry, validateProtectionLeg } from '../trading/exit-reconciliation';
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

  start(): Promise<void> {
    if (this.starting) return this.starting;
    this.starting = this.startEngine().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private async startEngine(): Promise<void> {
    if (this.timer || config.COLD_START_MODE) return;
    this.stopped = false;
    this.timer = setInterval(() => { void this.poll().catch(error => logger.error('SL/TP poll failed', error)); }, 5000);
    this.timer.unref();
    await this.poll();
  }

  private async connectOrderUpdates(userId: string): Promise<void> {
    const key = userId;
    if (this.orderSubscriptions.has(key)) return;
    try {
      await orderAccountBinding(userId, 'longbridge', true);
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
    if (entry.broker !== 'longbridge' || entry.deepLink || (entry.executionMode && entry.executionMode !== 'A') ||
        ![signal.stopLossPct, signal.takeProfitPct, signal.trailingStopPct].some(value => value != null)) return null;
    for (const value of [signal.stopLossPct, signal.takeProfitPct, signal.trailingStopPct]) {
      if (value != null && (!Number.isFinite(Number(value)) || Number(value) <= 0 || Number(value) >= 100)) throw new Error('Protection percentages must be between 0 and 100');
    }
    const binding = await orderAccountBinding(entry.userId, entry.broker, true);
    if (entry.accountBinding && entry.accountBinding !== binding) throw new TradeError(409, 'Protection account changed');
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
      JOIN users u ON u.id = p.user_id AND u.is_active
      JOIN broker_accounts b ON b.user_id = p.user_id AND b.broker = o.broker AND b.is_active
      WHERE o.broker = 'longbridge' AND o.user_id = p.user_id AND o.deep_link IS NULL
        AND (o.execution_mode IS NULL OR o.execution_mode = 'A') AND (p.status IN ('pending_entry', 'active')
        OR (p.status = 'triggered' AND p.take_profit_order_id IS NOT NULL))`);
  }

  // A session lock serializes projection and manual close without holding a transaction during broker I/O.
  private async locked<T>(id: string, work: (protection: PositionProtection) => Promise<T>): Promise<T | undefined> {
    if (this.stopped) return undefined;
    // Limit this process to one outstanding advisory lock so quote bursts cannot
    // occupy the entire connection pool waiting for the same protection.
    const result = this.operationQueue.then(() => withSessionLock(`protection:${id}`, async () => {
      const protection = await db.getPositionProtection(id);
      return protection ? work(protection) : undefined;
    }));
    this.operationQueue = result.catch(() => undefined);
    return result;
  }

  async handleOrderUpdate(update: BrokerOrderUpdate, userId?: string): Promise<void> {
    if (this.stopped || !userId || !Number.isFinite(update.filledQuantity)) return;
    // Broker references are scoped to an authenticated account and may be reused by other users.
    const order = await queryOne<Order>(`WITH matches AS (
      SELECT o.*, EXISTS (SELECT 1 FROM order_review_issues i WHERE i.order_id = o.id
        AND i.resolved_at IS NULL) AS needs_review FROM orders o WHERE broker = $1 AND broker_order_id = $2
      AND user_id = $3 LIMIT 2
    ) SELECT * FROM matches WHERE NOT needs_review AND (SELECT COUNT(*) FROM matches) = 1`,
    ['longbridge', update.orderId, userId]);
    if (!order || !isBrokerOrder(order) || this.stopped) return;
    if (update.status === 'partial_filled' && update.filledQuantity === 0) return;
    const binding = await orderAccountBinding(userId, order.broker, true);
    if (order.accountBinding && order.accountBinding !== binding) return;
    const changed = await applyOrderUpdate(order, update.status, {
      executedPrice: update.executedPrice, filledQuantity: update.filledQuantity,
    }, { skipProjection: true });
    if (!changed) return;
    if (Number(changed.filledQuantity) > Number(order.filledQuantity ?? 0)) {
      await getBrokerAdapter(changed.broker).invalidatePositionCache(changed.userId)
        .catch(error => logger.warn('Position cache refresh deferred', error));
    }
    await this.projectOrder(changed);
  }

  /** Mirror only committed outcomes. Exit projection already happened inside the order transaction. */
  async projectOrder(order: Order): Promise<void> {
    if (this.stopped || order.broker !== 'longbridge' || order.orderRole === 'exit') return;
    const match = await queryOne<{ id: string }>(`SELECT id FROM position_protections WHERE user_id = $1
      AND $2::uuid IN (entry_order_id, stop_loss_order_id, take_profit_order_id)
      AND status IN ('pending_entry', 'active', 'triggered')`, [order.userId, order.id]);
    if (match) await this.locked(match.id, p => this.projectLocked(p, order.id));
  }

  private async projectLocked(p: PositionProtection, orderId: string): Promise<void> {
    const order = await db.getOrder(orderId);
    if (!order || order.userId !== p.userId || order.orderRole === 'exit' || order.status === 'reconciliation') return;
    const effectiveFilledQty = Number(order.filledQuantity ?? 0);
    if (!Number.isFinite(effectiveFilledQty) || effectiveFilledQty < 0 || effectiveFilledQty > Number(order.quantity)) return;
    if (order.id === p.entryOrderId && p.status === 'pending_entry') {
      if (
        ['filled', 'partial_filled', 'cancelled', 'failed'].includes(order.status)
        && effectiveFilledQty > 0 && isBrokerOrder(order)
      ) {
        await this.activate(p, order);
      } else if (order.status === 'cancelled' || order.status === 'failed') {
        await this.updateProtectionState(p.id, { status: 'cancelled' });
        this.clearAlertCooldowns(p.id);
      }
    } else if (order.id === p.entryOrderId && p.status === 'active' && !p.takeProfitOrderId) {
      // After any exit, quantity is the residual, never the full original entry fill.
      const updates: Partial<PositionProtection> = {};
      if (!p.stopLossOrderId && effectiveFilledQty > Number(p.quantity)) {
        updates.quantity = effectiveFilledQty;
      }
      const nextExecPrice = Number(order.executedPrice);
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
    } else if (order.id === p.stopLossOrderId && p.status === 'active' && effectiveFilledQty > 0) {
      const remaining = await remainingExitQuantity(p, undefined, order.id);
      if (order.status === 'filled') {
        // A confirmed stop wins the OCO race. Never submit a competing exit.
        await this.updateProtectionState(p.id, { status: 'triggered', quantity: remaining });
        await this.notify({ ...p, status: 'triggered', quantity: remaining }, 'stop_loss', order.executedPrice);
        await this.unwatchQuotes(p.id);
      } else if (remaining !== Number(p.quantity)) {
        await this.updateProtectionState(p.id, { quantity: remaining });
      }
    } else if (order.id === p.takeProfitOrderId && order.status === 'filled') {
      await this.updateProtectionState(p.id, { status: 'completed', quantity: 0 });
      await this.unwatchQuotes(p.id);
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

  async closePosition(id: string): Promise<Order | undefined> {
    if (this.stopped) throw new TradeError(409, 'Protection engine is not running');
    const initial = await db.getPositionProtection(id);
    if (!initial) return undefined;
    return this.locked(id, async p => {
      if (p.userId !== initial.userId || p.entryOrderId !== initial.entryOrderId) {
        throw new TradeError(409, 'Protection changed before close');
      }
      if (p.takeProfitOrderId) {
        const previous = await db.getOrder(p.takeProfitOrderId);
        if (!previous || previous.userId !== p.userId || previous.parentOrderId !== p.entryOrderId ||
            !['exit', 'take_profit'].includes(previous.orderRole ?? '') || (previous.protectionId && previous.protectionId !== p.id)) {
          throw new TradeError(409, 'Exit link requires reconciliation');
        }
        // A concurrent close may already have settled by the time this lock is available.
        if (p.status === 'triggered' || initial.status === 'triggered' || initial.takeProfitOrderId !== p.takeProfitOrderId ||
            ['pending', 'submitted', 'partial_filled', 'reconciliation'].includes(previous.status) ||
            previous.sendState === 'sending' || previous.sendState === 'unknown') return previous;
      }
      if (p.status !== 'active') return undefined;
      return this.closeLocked(p);
    });
  }

  async closePositionNow(id: string): Promise<Order | undefined> {
    return this.closePosition(id);
  }

  private async closeLocked(p: PositionProtection): Promise<Order | undefined> {
    assertSubmissionsEnabled();
    const user = await db.getUserById(p.userId);
    const entry = await db.getOrder(p.entryOrderId);
    if (!user?.isActive || !entry) {
      throw new TradeError(409, 'Active user and Longbridge entry are required to close');
    }
    validateClosingEntry(p, entry);
    const accountBinding = await orderAccountBinding(p.userId, entry.broker, true);
    if ((entry.accountBinding && accountBinding !== entry.accountBinding) || await getLongbridgeOrderMode(p.userId) !== 'A') {
      throw new TradeError(409, 'Entry account or execution mode changed; verify before closing');
    }
    const baseAdapter = getBrokerAdapter('longbridge');
    const adapter = await baseAdapter.prepareOrder?.(p.userId) ?? baseAdapter;
    if (adapter.broker !== entry.broker) throw new TradeError(409, 'Exit broker changed');
    const credentials = await getLongbridgeCredentials(p.userId);
    if (!credentials) throw new TradeError(409, 'Longbridge account unavailable');
    const oauth = 'authType' in credentials && credentials.authType === 'oauth_mcp' ? credentials : null;
    if (oauth && config.LONGBRIDGE_ORDER_MODE !== 'A') {
      throw new TradeError(409, 'OAuth exits require direct execution');
    }
    if (p.stopLossOrderId) {
      await remainingExitQuantity(p, undefined, p.stopLossOrderId);
      const stop = await db.getOrder(p.stopLossOrderId);
      if (!stop?.brokerOrderId || stop.orderRole !== 'stop_loss' || !isBrokerOrder(stop) || !adapter.orderDetail ||
          stop.deliveryId !== entry.deliveryId || (stop.accountBinding && stop.accountBinding !== accountBinding)) {
        throw new TradeError(409, 'Cannot verify broker stop; refusing exit');
      }
      validateProtectionLeg(p, stop, false);
      const stopId = stop.brokerOrderId;
      let observed = Number(stop.filledQuantity ?? 0);
      const verifyStopAccount = async () => {
        if (await orderAccountBinding(p.userId, entry.broker, true) !== accountBinding) {
          throw new TradeError(409, 'Stop account changed during cancellation');
        }
      };
      const readStop = async () => {
        await verifyStopAccount();
        const detail = await adapter.orderDetail!(stopId, p.userId);
        if (!detail || detail.orderId !== stopId || !Number.isFinite(detail.filledQuantity) ||
            !['submitted', 'partial_filled', 'filled', 'cancelled'].includes(detail.status) ||
            (detail.status === 'filled' && detail.filledQuantity !== Number(stop.quantity)) ||
            detail.filledQuantity < observed || detail.filledQuantity > Number(stop.quantity)) {
          throw new TradeError(409, 'Conflicting stop details; reconcile before closing');
        }
        observed = detail.filledQuantity;
        return detail;
      };
      let detail = await readStop();
      if (detail.status !== 'filled' && detail.status !== 'cancelled') {
        if (['filled', 'cancelled', 'failed', 'reconciliation'].includes(stop.status)) {
          throw new TradeError(409, 'Conflicting stop status; reconcile before closing');
        }
        await verifyStopAccount();
        assertSubmissionsEnabled();
        const result = await adapter.cancelOrder(user, stopId);
        if (!result.success || (result.brokerOrderId && result.brokerOrderId !== stopId)) {
          throw new TradeError(409, result.failureMessage ?? 'Stop cancellation failed');
        }
        // An accepted cancellation is not the final broker outcome.
        for (let attempt = 0; attempt < 10; attempt++) {
          detail = await readStop();
          if (detail.status === 'cancelled' || detail.status === 'filled') break;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
      await verifyStopAccount();
      const observedStop = await applyOrderUpdate(stop, detail.status, {
        executedPrice: detail.executedPrice, filledQuantity: detail.filledQuantity,
      }, { skipProjection: true });
      if (observedStop && Number(observedStop.filledQuantity) > Number(stop.filledQuantity)) {
        await adapter.invalidatePositionCache(p.userId).catch(error => logger.warn('Stop cache refresh deferred', error));
      }
      await this.projectLocked(p, stop.id);
      const persisted = await db.getOrder(stop.id);
      if (detail.status === 'filled' || persisted?.status === 'filled') return undefined;
      if (detail.status !== 'cancelled' || persisted?.status !== 'cancelled' ||
          Number(persisted.filledQuantity) !== detail.filledQuantity) {
        throw new TradeError(409, 'Stop cancellation not confirmed; exit withheld');
      }
    }
    const remaining = await remainingExitQuantity(p);
    if (!remaining) {
      await this.updateProtectionState(p.id, { status: 'completed', quantity: 0 });
      return undefined;
    }
    const exitDirection = p.direction === 'long' ? 'sell' : 'buy';
    const normalizedSymbol = normalizeSymbol(p.symbol, p.market);
    const startedAt = await reservationSnapshotStart();
    const snapshot = boundSnapshot(await adapter.getAccountSnapshotForOrder(user.id), startedAt);
    const position = snapshot.positions
      .filter(item => {
        if (item.market !== p.market) return false;
        try { return normalizeSymbol(item.symbol, item.market) === normalizedSymbol; } catch { return false; }
      })
      .reduce((total, item) => total + Number(item.quantity), 0);
    if (snapshot.broker !== entry.broker || snapshot.source !== 'live' || !Number.isFinite(position) ||
        (p.direction === 'long' ? position : -position) < remaining) {
      throw new TradeError(409, 'Live position does not cover this exit');
    }
    let confirmationCode: string | undefined;
    if (oauth) {
      const ready = await ensureLongbridgeOAuth(p.userId, oauth);
      const client = new LongbridgeMcpClient(ready.mcpUrl, ready.accessToken);
      const mcpPreview = orderPayload(await client.callTool('submit_order', {
        symbol: normalizedSymbol, side: exitDirection === 'buy' ? 'Buy' : 'Sell', order_type: 'MO',
        submitted_quantity: String(remaining), time_in_force: 'Day',
      }));
      const code = mcpPreview.confirmation_code ?? mcpPreview.confirmationCode;
      if (typeof code !== 'string' || !code.trim()) throw new Error('Longbridge official exit preview unavailable');
      confirmationCode = code;
    }
    const exitPrice = Number(p.entryPrice ?? 0);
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
    if (await orderAccountBinding(user.id, entry.broker, true) !== accountBinding || await getLongbridgeOrderMode(user.id) !== 'A') {
      throw new TradeError(409, 'Order binding changed during exit checks');
    }
    const exit = await prepareExit(p, entry, remaining, accountBinding, snapshot);
    const submitted = await sendOrderOnce(exit, () =>
      adapter.executeOrder(user, { ...exit, symbol: normalizedSymbol }, confirmation));
    if (submitted.status === 'failed') {
      throw new TradeError(502, submitted.failureMessage ?? 'Exit rejected', { orderId: exit.id, status: submitted.status });
    }
    if (['submitted', 'partial_filled', 'filled'].includes(submitted.status)) {
      const status = submitted.status === 'filled' ? 'completed' : 'triggered';
      await this.notify({ ...p, status, quantity: remaining }, 'closed', submitted.executedPrice);
    }
    await adapter.invalidatePositionCache(p.userId).catch(error => logger.warn('Exit cache invalidation deferred', error));
    return submitted;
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
      const protections = await this.openProtections();
      // An exit can settle in a different worker, outside this instance's quote callbacks.
      const open = new Set(protections.map(p => p.id));
      for (const id of this.quoteSubscriptions.keys()) {
        if (!open.has(id)) await this.unwatchQuotes(id).catch(error => logger.warn('Quote cleanup deferred', error));
      }
      for (const p of protections) {
        if (this.stopped) break;
        try {
          await this.connectOrderUpdates(p.userId);
          let entryFilled = 0;
          for (const id of [p.entryOrderId, p.stopLossOrderId, p.takeProfitOrderId]) {
            if (!id) continue;
            const order = await db.getOrder(id);
            if (!order || order.userId !== p.userId || order.broker !== 'longbridge') continue;
            const needsPoll = isBrokerOrder(order) && ['submitted', 'partial_filled', 'reconciliation'].includes(order.status);
            if (needsPoll) await pollOrder(order);
            // A crash can occur just after the order commits but before its protection is projected.
            if (id === p.entryOrderId || id === p.stopLossOrderId) {
              const latest = needsPoll ? await db.getOrder(id) : order;
              if (latest && id === p.entryOrderId) entryFilled = Number(latest.filledQuantity ?? 0);
              if (latest && (
                (p.status === 'pending_entry' && ['failed', 'cancelled', 'partial_filled', 'filled'].includes(latest.status)) ||
                (p.status === 'active' && id === p.entryOrderId && !p.takeProfitOrderId && !p.stopLossOrderId &&
                  Number(latest.filledQuantity) > Number(p.quantity)) ||
                (p.status === 'active' && id === p.stopLossOrderId && (latest.status === 'filled' ||
                  (!p.takeProfitOrderId && Number(latest.filledQuantity) > 0 &&
                    entryFilled - Number(latest.filledQuantity) !== Number(p.quantity))))
              )) {
                await this.locked(p.id, current => this.projectLocked(current, id));
              }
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
