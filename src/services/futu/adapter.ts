import { executeFutuOrder, cancelFutuOrder } from './order';
import { BrokerAdapter } from '../broker/types';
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
      const tool = findOrderTool(tools, ['trade_place_order', 'place_order', 'order_place']);
      if (!tool) throw new TradeError(409, 'Futu order permission unavailable; reconnect with trading permission');
      const accounts = z.array(z.object({ acc_id: z.string().min(1) }).passthrough())
        .parse(orderPayload(await client.callTool('account_authorized_trd_accs')).accounts);
      // The current API has no account selector; do not choose an arbitrary account.
      if (accounts.length !== 1) throw new TradeError(409, 'Futu direct execution requires exactly one authorized trading account');
      const accId = accounts[0].acc_id;
      return {
        broker: this.broker, getAccountSnapshot: this.getAccountSnapshot.bind(this),
        getAccountSnapshotForOrder: this.getAccountSnapshotForOrder.bind(this),
        invalidatePositionCache: this.invalidatePositionCache.bind(this), cancelOrder: this.cancelOrder,
        executeOrder: async (user, order, confirmation) => {
          try {
            if (user.id !== userId || order.userId !== userId || (order.orderType ?? 'LO') !== 'LO') throw new Error('Order account or type mismatch');
            if (order.market === 'btc') throw new Error('Unsupported Futu market');
            const normalized = normalizeSymbol(order.symbol, order.market);
            const separator = normalized.lastIndexOf('.');
            const code = `${normalized.slice(separator + 1)}.${normalized.slice(0, separator)}`;
            const price = order.limitPrice ?? order.referencePrice;
            if (!price || !Number.isFinite(price)) throw new Error('Missing Futu limit price');
            consumeMcpOrderConfirmation(userId, { broker: this.broker, symbol: normalized, direction: order.direction,
              normalizedQuantity: order.quantity, price }, confirmation);
            const result = mcpOrderResult(await client.callTool(tool.name, {
              acc_id: accId, code, trd_side: order.direction.toUpperCase(), order_type: 'NORMAL',
              qty: order.quantity, price, remark: `MarketPlayer order=${order.id}`,
            }));
            if (!result.success) return result;
            const query = findOrderTool(tools, ['trade_order_list', 'order_list', 'get_order', 'order_detail']);
            return reconcileMcpOrder(this, userId, result, query ? async () => {
              const payload = orderPayload(await client.callTool(query.name, { acc_id: accId, order_id: result.brokerOrderId }));
              const orders = payload.orders ?? payload.order_list;
              const item = Array.isArray(orders) ? orders.find(row => String(row.order_id ?? row.orderId) === result.brokerOrderId) : payload;
              return mcpOrderResult(item);
            } : undefined);
          } catch { return mcpOrderFailure('Futu'); }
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
