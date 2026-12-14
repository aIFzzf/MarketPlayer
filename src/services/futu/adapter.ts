import { executeFutuOrder, cancelFutuOrder } from './order';
import { BrokerAdapter, BrokerOrderContext, BrokerOrderResult, BrokerOrderUpdate } from '../broker/types';
import { User } from '../../models/user';
import { getAccountSnapshot, getAccountSnapshotForOrder, invalidatePositionCache } from './position';
import { z } from 'zod';
import { config } from '../../config';
import { getBrokerAccount } from '../../db/queries';
import { decryptFutuOAuthCredentials, ensureFutuOAuth } from './oauth';
import { FutuMcpClient } from './mcp-client';
import { findOrderTool, mcpOrderFailure, mcpOrderResult, orderPayload, reconcileMcpOrder } from '../broker/mcp-order';
import { consumeMcpOrderConfirmation } from '../broker/order-confirmation';
import { TradeError } from '../trading/validation';
import { normalizeSymbol } from '../market-data/symbol';

const EQUITY_MARKETS = new Set([1, 2, 4, 10, 14, 15]);
const accountIdSchema = z.union([z.string().min(1), z.number().finite().transform(value => String(value))]);

async function resolveFutuAccountId(client: FutuMcpClient): Promise<string> {
  const rawAccounts = z.array(z.record(z.unknown()))
    .parse(orderPayload(await client.callTool('account_authorized_trd_accs')).accounts);
  const accounts = rawAccounts.map(row => ({
    accId: accountIdSchema.parse(row.acc_id ?? row.account_id),
    enableMarket: Array.isArray(row.enable_market) ? row.enable_market : undefined,
  }));
  const selected = accounts.length === 1
    ? accounts[0]
    : (() => {
        const equity = accounts.filter(row => row.enableMarket?.some(m => EQUITY_MARKETS.has(Number(m))));
        if (equity.length !== 1) throw new TradeError(409, 'Futu direct execution requires exactly one authorized trading account');
        return equity[0];
      })();
  return selected.accId;
}

function resolveFutuExchange(context?: BrokerOrderContext): string | undefined {
  const rawSymbol = context?.symbol?.trim().toUpperCase();
  if (rawSymbol) {
    const suffixMatch = rawSymbol.match(/\.(US|HK|SH|SZ)$/);
    if (suffixMatch) return suffixMatch[1];
    const prefixMatch = rawSymbol.match(/^(US|HK|SH|SZ)\./);
    if (prefixMatch) return prefixMatch[1];
  }
  const market = context?.market?.trim().toLowerCase();
  if (market === 'us') return 'US';
  if (market === 'hk') return 'HK';
  if (market === 'a' && rawSymbol) return rawSymbol.startsWith('6') ? 'SH' : 'SZ';
  return undefined;
}

function classifyFutuMcpError(error: unknown): BrokerOrderResult {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const lower = message.toLowerCase();
  if (lower.includes('insufficient') || lower.includes('buying power') || lower.includes('balance') || lower.includes('fund') || lower.includes('cash')) {
    return { success: false, mode: 'A', orderStatus: 'failed', failureType: 'insufficient_funds',
      failureMessage: 'Futu rejected order: insufficient funds' };
  }
  if (lower.includes('price') || lower.includes('deviation') || lower.includes('tick') || lower.includes('lot') || lower.includes('notional')) {
    return { success: false, mode: 'A', orderStatus: 'failed', failureType: 'price_deviation',
      failureMessage: 'Futu rejected order: price or order rule rejected' };
  }
  if (lower.includes('broker rejected') || lower.includes('rejected') || lower.includes('unsupported') || lower.includes('mismatch') || lower.includes('missing')) {
    return { success: false, mode: 'A', orderStatus: 'failed', failureType: 'price_deviation',
      failureMessage: `Futu rejected order: ${message}` };
  }
  return mcpOrderFailure('Futu');
}

export class FutuAdapter implements BrokerAdapter {
  readonly broker = 'futu';
  executeOrder = executeFutuOrder;

  async cancelOrder(user: User, brokerOrderId: string, context?: BrokerOrderContext): Promise<BrokerOrderResult> {
    const account = await getBrokerAccount(user.id, this.broker);
    const stored = account?.isActive ? decryptFutuOAuthCredentials(account.encryptedCredentials) : null;
    if (!stored) {
      return cancelFutuOrder(user, brokerOrderId);
    }
    if (config.COLD_START_MODE) {
      return {
        success: false, mode: 'A', orderStatus: 'failed', failureType: 'system_error',
        failureMessage: 'Futu is not connected; cold start mode enabled',
      };
    }
    try {
      const credentials = await ensureFutuOAuth(user.id, stored);
      const client = new FutuMcpClient(credentials.mcpUrl, credentials.accessToken);
      const tools = await client.listTools();
      const tool = findOrderTool(tools, ['trading_order_cancel', 'trade_cancel_order', 'cancel_order', 'order_cancel', 'trading_order_modify']);
      if (!tool) {
        return {
          success: false, mode: 'A', orderStatus: 'failed', failureType: 'system_error',
          failureMessage: 'Futu cancel order permission unavailable; reconnect with trading permission',
        };
      }
      const accId = await resolveFutuAccountId(client);
      const exchange = resolveFutuExchange(context);
      const cancelArgs = tool.name === 'trading_order_modify'
        ? { acc_id: accId, order_id: brokerOrderId, modify_op: 'CANCEL', ...(exchange ? { exchange } : {}) }
        : { acc_id: accId, order_id: brokerOrderId, ...(exchange ? { exchange } : {}) };
      const raw = await client.callTool(tool.name, cancelArgs);
      if (raw && typeof raw === 'object') orderPayload(raw);
      await this.invalidatePositionCache(user.id).catch(() => undefined);
      return { success: true, mode: 'A', brokerOrderId, orderStatus: 'cancelled' };
    } catch (error) {
      return classifyFutuMcpError(error);
    }
  }

  async getOrderDetail(userId: string, brokerOrderId: string, context?: BrokerOrderContext): Promise<BrokerOrderUpdate> {
    const account = await getBrokerAccount(userId, this.broker);
    if (!account || !account.isActive || config.COLD_START_MODE) {
      throw new TradeError(409, 'Futu is not connected; connect Futu before querying orders');
    }
    const stored = decryptFutuOAuthCredentials(account.encryptedCredentials);
    if (!stored) {
      throw new TradeError(409, 'Futu MCP order detail requires an active Futu OAuth MCP connection');
    }
    const credentials = await ensureFutuOAuth(userId, stored);
    const client = new FutuMcpClient(credentials.mcpUrl, credentials.accessToken);
    const tools = await client.listTools();
    const query = findOrderTool(tools, ['account_orders_detail', 'trade_order_list', 'order_list', 'get_order', 'order_detail']);
    if (!query) {
      throw new TradeError(409, 'Futu order query permission unavailable; reconnect with trading permission');
    }
    const accId = await resolveFutuAccountId(client);
    const exchange = resolveFutuExchange(context);
    const queryArgs = query.name === 'account_orders_detail'
      ? { acc_id: accId, order_ids: [brokerOrderId], ...(exchange ? { exchange } : {}) }
      : { acc_id: accId, order_id: brokerOrderId, ...(exchange ? { exchange } : {}) };
    const payload = orderPayload(await client.callTool(query.name, queryArgs));
    const orders = payload.orders ?? payload.order_list;
    const item = Array.isArray(orders)
      ? orders.find(row => String((row as Record<string, unknown>).order_id ?? (row as Record<string, unknown>).orderId) === brokerOrderId)
      : payload;
    if (!item) throw new TradeError(404, `Futu order ${brokerOrderId} not found`);
    const parsed = mcpOrderResult(item);
    return {
      orderId: parsed.brokerOrderId ?? brokerOrderId,
      status: parsed.orderStatus ?? 'submitted',
      executedPrice: parsed.executedPrice,
      filledQuantity: parsed.executedQty ?? 0,
    };
  }

  async orderDetail(brokerOrderId: string, userId?: string, context?: BrokerOrderContext): Promise<BrokerOrderUpdate> {
    if (!userId) throw new TradeError(400, 'userId is required to query Futu order detail');
    return this.getOrderDetail(userId, brokerOrderId, context);
  }

  async prepareOrder(userId: string): Promise<BrokerAdapter> {
    const account = await getBrokerAccount(userId, this.broker);
    if (!account || !account.isActive || config.COLD_START_MODE) {
      throw new TradeError(409, 'Futu is not connected; connect Futu before trading');
    }
    try {
      const stored = decryptFutuOAuthCredentials(account.encryptedCredentials);
      if (!stored) throw new TradeError(409, 'Connect a Futu MCP trading account before placing orders');
      const credentials = await ensureFutuOAuth(userId, stored);
      const client = new FutuMcpClient(credentials.mcpUrl, credentials.accessToken);
      const tools = await client.listTools();
      const tool = findOrderTool(tools, ['trading_order_place', 'trade_place_order', 'place_order', 'order_place']);
      if (!tool) throw new TradeError(409, 'Futu order permission unavailable; reconnect with trading permission');
      const accId = await resolveFutuAccountId(client);
      return {
        broker: this.broker, getAccountSnapshot: this.getAccountSnapshot.bind(this),
        getAccountSnapshotForOrder: this.getAccountSnapshotForOrder.bind(this),
        invalidatePositionCache: this.invalidatePositionCache.bind(this),
        cancelOrder: this.cancelOrder.bind(this),
        getOrderDetail: this.getOrderDetail.bind(this),
        orderDetail: this.orderDetail.bind(this),
        executeOrder: async (user, order, confirmation) => {
          try {
            const orderType = order.orderType ?? 'LO';
            if (user.id !== userId || order.userId !== userId || !['LO', 'MO'].includes(orderType)) throw new Error('Order account or type mismatch');
            if (order.market === 'btc') throw new Error('Unsupported Futu market');
            const normalized = normalizeSymbol(order.symbol, order.market);
            const separator = normalized.lastIndexOf('.');
            const exchange = normalized.slice(separator + 1);
            const code = `${exchange}.${normalized.slice(0, separator)}`;
            const price = order.limitPrice ?? order.referencePrice;
            if (orderType === 'LO' && (!price || !Number.isFinite(price))) throw new Error('Missing Futu limit price');
            consumeMcpOrderConfirmation(userId, { broker: this.broker, symbol: normalized, direction: order.direction,
              normalizedQuantity: order.quantity, orderType: orderType as 'LO' | 'MO',
              ...(orderType === 'LO' ? { price } : {}) }, confirmation);
            const placeArgs = tool.name === 'trading_order_place'
              ? {
                  acc_id: accId, code, side: order.direction.toUpperCase(),
                  order_type: orderType === 'MO' ? 'MARKET' : 'LIMIT',
                  qty: String(order.quantity),
                  ...(orderType === 'LO' ? { price: String(price) } : {}),
                  time_in_force: 'DAY',
                  remark: `MarketPlayer order=${order.id}`,
                }
              : {
                  acc_id: accId, code, trd_side: order.direction.toUpperCase(),
                  order_type: orderType === 'MO' ? 'MARKET' : 'NORMAL',
                  qty: order.quantity,
                  ...(orderType === 'LO' ? { price } : {}),
                  remark: `MarketPlayer order=${order.id}`,
                };
            const result = mcpOrderResult(await client.callTool(tool.name, placeArgs));
            if (!result.success) return result;
            const query = findOrderTool(tools, ['account_orders_detail', 'trade_order_list', 'order_list', 'get_order', 'order_detail']);
            return reconcileMcpOrder(this, userId, result, query ? async () => {
              const queryArgs = query.name === 'account_orders_detail'
                ? { acc_id: accId, order_ids: [result.brokerOrderId], exchange }
                : { acc_id: accId, order_id: result.brokerOrderId };
              const payload = orderPayload(await client.callTool(query.name, queryArgs));
              const orders = payload.orders ?? payload.order_list;
              const item = Array.isArray(orders) ? orders.find(row => String(row.order_id ?? row.orderId) === result.brokerOrderId) : payload;
              return mcpOrderResult(item);
            } : undefined);
          } catch (error) { return classifyFutuMcpError(error); }
        },
      };
    } catch (error) {
      if (error instanceof TradeError) throw error;
      throw new TradeError(409, 'Futu connection unavailable; reconnect Futu before trading');
    }
  }

  getAccountSnapshot(userId: string, forceRefresh = false) {
    return getAccountSnapshot(userId, this.broker, forceRefresh);
  }

  getAccountSnapshotForOrder(userId: string) {
    return getAccountSnapshotForOrder(userId, this.broker);
  }

  invalidatePositionCache(userId: string) {
    return invalidatePositionCache(userId, this.broker);
  }
}
