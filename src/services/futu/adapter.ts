import { executeFutuOrder, cancelFutuOrder } from './order';
import { BrokerAdapter, BrokerOrderResult } from '../broker/types';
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
  cancelOrder = cancelFutuOrder;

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
      const accId = selected.accId;
      return {
        broker: this.broker, getAccountSnapshot: this.getAccountSnapshot.bind(this),
        getAccountSnapshotForOrder: this.getAccountSnapshotForOrder.bind(this),
        invalidatePositionCache: this.invalidatePositionCache.bind(this), cancelOrder: this.cancelOrder,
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
