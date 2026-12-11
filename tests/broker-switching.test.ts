import { FutuAdapter } from '../src/services/futu/adapter';
import { BinanceAdapter } from '../src/services/binance/adapter';
import { FutuMcpClient } from '../src/services/futu/mcp-client';
import { BinanceMcpClient } from '../src/services/binance/mcp-client';
import { getBrokerAccount } from '../src/db/queries';
import { decryptFutuOAuthCredentials, ensureFutuOAuth } from '../src/services/futu/oauth';
import { ensureBinanceOAuth } from '../src/services/binance/oauth';
import { decrypt } from '../src/utils/encryption';
import { config } from '../src/config';
import { BrokerAdapter } from '../src/services/broker/types';
import { mcpOrderResult } from '../src/services/broker/mcp-order';
import { User, BrokerAccount } from '../src/models/user';
import { Order } from '../src/models/order';
import { authorizeMcpOrderPreview, McpExecutionConfirmation } from '../src/services/broker/order-confirmation';
import { OrderPreview } from '../src/services/trading/order-preview';
import { normalizeSymbol } from '../src/services/market-data/symbol';

jest.mock('../src/config', () => ({ config: { COLD_START_MODE: false } }));
jest.mock('../src/db/queries', () => ({ getBrokerAccount: jest.fn() }));
jest.mock('../src/utils/encryption', () => ({ decrypt: jest.fn() }));
jest.mock('../src/services/market-data', () => ({}));
jest.mock('../src/services/futu/order', () => ({ executeFutuOrder: jest.fn(), cancelFutuOrder: jest.fn() }));
jest.mock('../src/services/futu/position', () => ({ getAccountSnapshot: jest.fn(), getAccountSnapshotForOrder: jest.fn(), invalidatePositionCache: jest.fn() }));
jest.mock('../src/services/binance/position', () => ({ getBinanceSnapshot: jest.fn() }));
jest.mock('../src/services/futu/mcp-client', () => ({ FutuMcpClient: jest.fn() }));
jest.mock('../src/services/binance/mcp-client', () => ({ BinanceMcpClient: jest.fn() }));
jest.mock('../src/services/futu/oauth', () => ({ decryptFutuOAuthCredentials: jest.fn(), ensureFutuOAuth: jest.fn() }));
jest.mock('../src/services/binance/oauth', () => ({
  ...jest.requireActual('../src/services/binance/oauth'), ensureBinanceOAuth: jest.fn(),
}));

const credentials = { authType: 'oauth_mcp' as const, clientId: 'client', mcpUrl: 'https://broker.example/mcp',
  accessToken: 'fresh-token', expiresAt: Date.now() + 3600000 };
const user = { id: 'user' } as User;
const order = { id: 'c9c493af-830c-42b4-b16d-d347dc31266a', userId: user.id, symbol: 'AAPL.US', market: 'us',
  direction: 'buy', quantity: 10, referencePrice: 100, limitPrice: 99 } as Order;
const futuClient = { listTools: jest.fn(), callTool: jest.fn() };
const binanceClient = { listTools: jest.fn(), callTool: jest.fn() };

// Unit fixture for authority normally issued by consumeOrderPreview. End-to-end
// token verification is covered in order-preview-confirmation.test.ts.
function confirmation(broker: 'futu' | 'binance', order: Order): McpExecutionConfirmation {
  const preview = { broker, symbol: broker === 'futu' ? normalizeSymbol(order.symbol, order.market) : order.symbol,
    direction: order.direction, normalizedQuantity: order.quantity, price: order.limitPrice ?? order.referencePrice,
    expiresAt: new Date(Date.now() + 60000).toISOString() } as OrderPreview;
  authorizeMcpOrderPreview(user.id, preview);
  return { confirmed: true, preview };
}

beforeEach(() => {
  jest.resetAllMocks();
  config.COLD_START_MODE = false;
  jest.mocked(getBrokerAccount).mockResolvedValue({ isActive: true, encryptedCredentials: 'encrypted' } as BrokerAccount);
  jest.mocked(decrypt).mockReturnValue(JSON.stringify(credentials));
  jest.mocked(decryptFutuOAuthCredentials).mockReturnValue({ ...credentials, orderMode: 'B' });
  jest.mocked(ensureFutuOAuth).mockResolvedValue({ ...credentials, orderMode: 'B' });
  jest.mocked(ensureBinanceOAuth).mockResolvedValue(credentials);
  jest.mocked(FutuMcpClient).mockImplementation(() => futuClient as unknown as FutuMcpClient);
  jest.mocked(BinanceMcpClient).mockImplementation(() => binanceClient as unknown as BinanceMcpClient);
  futuClient.listTools.mockResolvedValue([{ name: 'trade_place_order' }]);
  futuClient.callTool.mockImplementation(async name => name === 'account_authorized_trd_accs'
    ? { accounts: [{ acc_id: '90071992547409931' }] }
    : { ret_code: 0, data: [{ order_id: '90071992547409932', order_status: 'SUBMITTED' }] });
  binanceClient.listTools.mockResolvedValue([{ name: 'binance_spot_new_order' }]);
  binanceClient.callTool.mockResolvedValue({ orderId: 123, status: 'NEW' });
});

it.each([
  ['futu', () => new FutuAdapter(), futuClient],
  ['binance', () => new BinanceAdapter(), binanceClient],
] as const)('%s rejects missing, inactive, disabled and expired connections', async (broker, create, client) => {
  const adapter = create();
  for (const account of [null, { isActive: false, encryptedCredentials: 'encrypted' } as BrokerAccount]) {
    jest.mocked(getBrokerAccount).mockResolvedValue(account);
    await expect(adapter.prepareOrder(user.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('not connected') });
  }
  jest.mocked(getBrokerAccount).mockResolvedValue({ isActive: true, encryptedCredentials: 'encrypted' } as BrokerAccount);
  config.COLD_START_MODE = true;
  await expect(adapter.prepareOrder(user.id)).rejects.toMatchObject({ status: 409 });
  config.COLD_START_MODE = false;
  jest.mocked(ensureFutuOAuth).mockRejectedValue(new Error('token expired'));
  jest.mocked(ensureBinanceOAuth).mockRejectedValue(new Error('token expired'));
  await expect(adapter.prepareOrder(user.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('reconnect') });
  expect(getBrokerAccount).toHaveBeenCalledWith(user.id, broker);
  expect(client.callTool).not.toHaveBeenCalled();
});

it.each([
  ['futu', () => new FutuAdapter(), futuClient],
  ['binance', () => new BinanceAdapter(), binanceClient],
] as const)('%s requires trading permission instead of returning a redirect', async (_broker, create, client) => {
  client.listTools.mockResolvedValue([{ name: 'account_balance' }, { name: 'futures_new_order' }]);
  await expect(create().prepareOrder(user.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('permission') });
  expect(client.callTool).not.toHaveBeenCalled();
});

it.each([
  ['AAPL.US', 'us', 'US.AAPL'], ['HK.00700', 'hk', 'HK.700'], ['600519.SH', 'a', 'SH.600519'],
] as const)('places Futu %s through the bound MCP account with its exact account ID', async (symbol, market, code) => {
  const adapter = await new FutuAdapter().prepareOrder(user.id);
  const input = { ...order, symbol, market };
  expect(await adapter.executeOrder(user, input, confirmation('futu', input))).toMatchObject({ success: true, brokerOrderId: '90071992547409932', orderStatus: 'submitted' });
  expect(FutuMcpClient).toHaveBeenCalledWith(credentials.mcpUrl, credentials.accessToken);
  expect(futuClient.callTool).toHaveBeenLastCalledWith('trade_place_order', {
    acc_id: '90071992547409931', code, trd_side: 'BUY', order_type: 'NORMAL', qty: 10, price: 99,
    remark: `MarketPlayer order=${order.id}`,
  });
});

it('refuses to pick an arbitrary Futu account or fall back to another account', async () => {
  futuClient.callTool.mockResolvedValue({ accounts: [{ acc_id: 'one' }, { acc_id: 'two' }] });
  await expect(new FutuAdapter().prepareOrder(user.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('exactly one') });
  futuClient.callTool.mockResolvedValue({
    accounts: [{ acc_id: 'one', enable_market: [1, 2] }, { acc_id: 'two', enable_market: [1, 4] }],
  });
  await expect(new FutuAdapter().prepareOrder(user.id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('exactly one') });
  jest.mocked(decryptFutuOAuthCredentials).mockReturnValue(null);
  await expect(new FutuAdapter().prepareOrder(user.id)).rejects.toMatchObject({ status: 409 });
});

it('uses official trading_order_place schema, enable_market filtering, d-envelope unwrapping, and account_orders_detail reconciliation', async () => {
  futuClient.listTools.mockResolvedValue([{ name: 'trading_order_place' }, { name: 'account_orders_detail' }]);
  futuClient.callTool.mockImplementation(async name => {
    if (name === 'account_authorized_trd_accs') {
      return {
        d: {
          accounts: [
            { account_id: 1001, enable_market: [5] },
            { account_id: 2002, enable_market: [1, 2, 10] },
          ],
        },
      };
    }
    if (name === 'trading_order_place') {
      return { s: 'ok', d: { order_id: 'futu-ord-1', order_status: 'SUBMITTED' } };
    }
    return {
      s: 'ok',
      d: { order_list: [{ order_id: 'futu-ord-1', order_status: 'FILLED_ALL', dealt_qty: '10', dealt_avg_price: '99' }] },
    };
  });
  const adapter = await new FutuAdapter().prepareOrder(user.id);
  const input = { ...order, symbol: '3968.HK', market: 'hk' as const, quantity: 500 };
  const result = await adapter.executeOrder(user, input, confirmation('futu', input));
  expect(result).toMatchObject({ success: true, brokerOrderId: 'futu-ord-1', orderStatus: 'filled', executedQty: 500 - 490, executedPrice: 99 });
  expect(futuClient.callTool).toHaveBeenCalledWith('trading_order_place', {
    acc_id: '2002',
    code: 'HK.3968',
    side: 'BUY',
    order_type: 'LIMIT',
    qty: '500',
    price: '99',
    time_in_force: 'DAY',
    remark: `MarketPlayer order=${order.id}`,
  });
  expect(futuClient.callTool).toHaveBeenCalledWith('account_orders_detail', {
    acc_id: '2002',
    order_ids: ['futu-ord-1'],
    exchange: 'HK',
  });
});

it.each(['BTC', 'BTC-USD', 'BTCUSDT', 'BTC/USDT'])('places a Binance spot limit order for %s', async symbol => {
  const adapter = await new BinanceAdapter().prepareOrder(user.id);
  const input = { ...order, symbol, market: 'btc' as const, direction: 'sell' as const };
  expect(await adapter.executeOrder(user, input, confirmation('binance', input)))
    .toMatchObject({ success: true, brokerOrderId: '123', orderStatus: 'submitted' });
  expect(BinanceMcpClient).toHaveBeenCalledWith(credentials.mcpUrl, credentials.accessToken);
  expect(binanceClient.callTool).toHaveBeenCalledWith('binance_spot_new_order', {
    symbol: 'BTCUSDT', side: 'SELL', type: 'LIMIT', timeInForce: 'GTC', quantity: '10', price: '99', newClientOrderId: order.id,
  });
});

it.each([
  ['futu', () => new FutuAdapter(), futuClient],
  ['binance', () => new BinanceAdapter(), binanceClient],
] as const)('%s keeps broker errors and ambiguous responses failed without replaying placement', async (_broker, create, client) => {
  const adapter: BrokerAdapter = await create().prepareOrder(user.id);
  const input = { ...order, market: 'btc' as const, symbol: 'BTC-USD' };
  if (adapter.broker === 'futu') Object.assign(input, { market: 'us', symbol: 'AAPL' });
  client.callTool.mockClear();
  client.callTool.mockRejectedValueOnce(new Error('sensitive broker error'));
  expect(await adapter.executeOrder(user, input, confirmation(_broker, input))).toMatchObject({ success: false, failureMessage: expect.stringContaining('reconcile') });
  expect(client.callTool).toHaveBeenCalledTimes(1);
  client.callTool.mockResolvedValueOnce({ code: -2010, msg: 'insufficient funds' });
  expect((await adapter.executeOrder(user, input, confirmation(_broker, input))).success).toBe(false);
  client.callTool.mockResolvedValueOnce({ status: 'NEW' });
  expect((await adapter.executeOrder(user, input, confirmation(_broker, input))).success).toBe(false);
});

it('normalizes fills and rejection results without inventing executed quantity', () => {
  expect(mcpOrderResult({ orderId: 1, status: 'FILLED', executedQty: '2', cummulativeQuoteQty: '200' }))
    .toMatchObject({ orderStatus: 'filled', executedQty: 2, executedPrice: 100 });
  expect(mcpOrderResult({ order_id: '2', order_status: 'FILLED_PART', dealt_qty: '1' }))
    .toMatchObject({ orderStatus: 'partial_filled', executedQty: 1 });
  expect(mcpOrderResult({ orderId: 3, status: 'REJECTED' }).success).toBe(false);
  expect(mcpOrderResult({ orderId: 4, status: 'NEW' }).executedQty).toBeUndefined();
});
