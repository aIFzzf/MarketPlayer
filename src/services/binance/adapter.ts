import { getBrokerAccount } from '../../db/queries';
import { config } from '../../config';
import { Order } from '../../models/order';
import { User } from '../../models/user';
import { decrypt } from '../../utils/encryption';
import { BrokerAdapter, BrokerOrderResult } from '../broker/types';
import { findOrderTool, mcpOrderFailure, mcpOrderResult, reconcileMcpOrder } from '../broker/mcp-order';
import { consumeMcpOrderConfirmation, McpExecutionConfirmation } from '../broker/order-confirmation';
import { TradeError } from '../trading/validation';
import { BinanceMcpClient } from './mcp-client';
import { ensureBinanceOAuth, oauthCredentialsSchema } from './oauth';
import { getBinanceSnapshot } from './position';

function classifyBinanceMcpError(error: unknown): BrokerOrderResult {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const lower = message.toLowerCase();
  if (lower.includes('insufficient') || lower.includes('balance') || lower.includes('fund') || lower.includes('cash') || lower.includes('-2010')) {
    return { success: false, mode: 'A', orderStatus: 'failed', failureType: 'insufficient_funds',
      failureMessage: 'Binance rejected order: insufficient funds' };
  }
  if (lower.includes('price') || lower.includes('deviation') || lower.includes('tick') || lower.includes('notional') || lower.includes('lot_size') || lower.includes('filter')) {
    return { success: false, mode: 'A', orderStatus: 'failed', failureType: 'price_deviation',
      failureMessage: 'Binance rejected order: price or filter rule rejected' };
  }
  if (lower.includes('broker rejected') || lower.includes('rejected') || lower.includes('unsupported') || lower.includes('mismatch') || lower.includes('missing')) {
    return { success: false, mode: 'A', orderStatus: 'failed', failureType: 'price_deviation',
      failureMessage: `Binance rejected order: ${message}` };
  }
  return mcpOrderFailure('Binance');
}

export class BinanceAdapter implements BrokerAdapter {
  readonly broker = 'binance';
  getAccountSnapshot = getBinanceSnapshot;
  getAccountSnapshotForOrder = getBinanceSnapshot;
  async invalidatePositionCache(): Promise<void> { /* Binance snapshots are always live. */ }

  private async connection(userId: string) {
    const account = await getBrokerAccount(userId, this.broker);
    if (!account || !account.isActive || config.COLD_START_MODE) {
      throw new TradeError(409, 'Binance is not connected; connect Binance before trading');
    }
    try {
      const credentials = await ensureBinanceOAuth(userId,
        oauthCredentialsSchema.parse(JSON.parse(decrypt(account.encryptedCredentials))));
      const client = new BinanceMcpClient(credentials.mcpUrl, credentials.accessToken);
      return { client, tools: await client.listTools() };
    } catch {
      throw new TradeError(409, 'Binance connection unavailable; reconnect Binance before trading');
    }
  }

  async prepareOrder(userId: string): Promise<BrokerAdapter> {
    const { client, tools } = await this.connection(userId);
    // Spot execution is explicit: never choose a futures/leverage tool implicitly.
    const tool = findOrderTool(tools, ['spot_new_order', 'new_spot_order', 'spot_place_order', 'new_order', 'place_order']);
    if (!tool) throw new TradeError(409, 'Binance spot order permission unavailable; reconnect with trading permission');
    return {
      broker: this.broker, getAccountSnapshot: this.getAccountSnapshot,
      getAccountSnapshotForOrder: this.getAccountSnapshotForOrder, invalidatePositionCache: this.invalidatePositionCache,
      cancelOrder: this.cancelOrder.bind(this),
      executeOrder: async (user, order, confirmation) => {
        try {
          const orderType = order.orderType ?? 'LO';
          if (user.id !== userId || order.userId !== userId || !['LO', 'MO'].includes(orderType)) throw new Error('Order account or type mismatch');
          if (order.market !== 'btc') throw new Error('Unsupported Binance market');
          const symbol = order.symbol.trim().toUpperCase().replace(/[-/]USD(T)?$/, 'USDT');
          const pair = symbol === 'BTC' ? 'BTCUSDT' : symbol;
          if (!/^[A-Z0-9]+USDT$/.test(pair)) throw new Error('Unsupported Binance spot symbol');
          const price = order.limitPrice ?? order.referencePrice;
          if (orderType === 'LO' && (!price || !Number.isFinite(price))) throw new Error('Missing Binance limit price');
          consumeMcpOrderConfirmation(userId, { broker: this.broker, symbol: order.symbol, direction: order.direction,
            normalizedQuantity: order.quantity, orderType: orderType as 'LO' | 'MO',
            ...(orderType === 'LO' ? { price } : {}) }, confirmation);
          const placeArgs = orderType === 'MO'
            ? {
                symbol: pair, side: order.direction.toUpperCase(), type: 'MARKET',
                quantity: String(order.quantity), newClientOrderId: order.id,
              }
            : {
                symbol: pair, side: order.direction.toUpperCase(), type: 'LIMIT', timeInForce: 'GTC',
                quantity: String(order.quantity), price: String(price), newClientOrderId: order.id,
              };
          const result = mcpOrderResult(await client.callTool(tool.name, placeArgs));
          if (!result.success) return result;
          const query = findOrderTool(tools, ['spot_get_order', 'get_spot_order', 'spot_query_order', 'query_order', 'get_order']);
          return reconcileMcpOrder(this, userId, result, query ? async () =>
            mcpOrderResult(await client.callTool(query.name, { symbol: pair, orderId: result.brokerOrderId })) : undefined);
        } catch (error) { return classifyBinanceMcpError(error); }
      },
    };
  }

  async executeOrder(user: User, order: Order, confirmation?: McpExecutionConfirmation): Promise<BrokerOrderResult> {
    try { return await (await this.prepareOrder(user.id)).executeOrder(user, order, confirmation); }
    catch (error) { return classifyBinanceMcpError(error); }
  }

  async cancelOrder(_user: User, _brokerOrderId: string): Promise<BrokerOrderResult> {
    // Binance cancellation requires the symbol as well as the broker order ID.
    return { success: false, mode: 'A', failureType: 'system_error',
      failureMessage: 'Cancel this order in Binance; direct cancellation requires its trading symbol' };
  }
}
