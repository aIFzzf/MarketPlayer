import { z } from 'zod';
import type { LongbridgeTradeContext, LongbridgeFundsInfo, LongbridgePositionItem, LongbridgePlaceOrderRequest, LongbridgeOrderResult } from './connection';
import type { BrokerOrderUpdate } from '../broker/types';
import type { Quote } from '../market-data/types';
import { marketFromSymbol } from '../market-data/symbol';
import { proxyAwareFetch, safeOAuthUrl } from './oauth';
import { orderPayload } from '../broker/mcp-order';
import { consumeMcpOrderConfirmation, McpExecutionConfirmation } from '../broker/order-confirmation';

class McpSessionExpired extends Error {}

const rpcSchema = z.object({ jsonrpc: z.literal('2.0'), id: z.number(), result: z.unknown().optional(), error: z.unknown().optional() });
const toolResultSchema = z.object({ isError: z.boolean().optional(), structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional() });
const record = z.record(z.unknown());
const numeric = z.coerce.number().finite();
function optionalNumber(value: unknown): number | undefined { return value == null ? undefined : numeric.parse(value); }
function rows(value: unknown): Record<string, unknown>[] { return z.array(record).parse(value); }
function unwrapRows(value: unknown, keys: string[], allowSingleRecord = false): Record<string, unknown>[] {
  if (Array.isArray(value)) return rows(value);
  const obj = record.parse(value);
  for (const key of keys) {
    const nested = obj[key];
    if (nested !== undefined) {
      if (Array.isArray(nested)) return rows(nested);
      const nestedObj = record.parse(nested);
      for (const innerKey of keys) {
        if (Array.isArray(nestedObj[innerKey])) return rows(nestedObj[innerKey]);
      }
      return [nestedObj];
    }
  }
  return allowSingleRecord ? [obj] : rows(value);
}

/** Streamable HTTP supports both JSON responses and SSE POST responses, with per-session headers. */
export class LongbridgeMcpClient {
  private id = 0;
  private sessionId?: string;
  private protocolVersion = '2025-03-26';
  private ready?: Promise<Set<string>>;
  constructor(private readonly mcpUrl: string, private readonly accessToken: string) { safeOAuthUrl(mcpUrl); }

  private async rpc(method: string, params: Record<string, unknown>, notification = false): Promise<unknown> {
    const id = ++this.id;
    const response = await proxyAwareFetch(this.mcpUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Bearer ${this.accessToken}`, 'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(method !== 'initialize' ? { 'MCP-Protocol-Version': this.protocolVersion } : {}),
        ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id }), method, params }),
    });
    if (response.status === 404 && this.sessionId) throw new McpSessionExpired();
    if (!response.ok) throw new Error(response.status === 401 ? 'Longbridge authorization requires login' : 'Longbridge MCP request failed');
    const session = response.headers.get('mcp-session-id');
    if (session) this.sessionId = session;
    if (notification) { await response.body?.cancel(); return undefined; }
    const validate = (value: unknown) => {
      const message = rpcSchema.parse(value);
      if (message.id !== id || message.error || message.result === undefined) throw new Error('Invalid Longbridge MCP response');
      return message.result;
    };
    if (!response.headers.get('content-type')?.includes('text/event-stream')) return validate(await response.json());
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Missing Longbridge MCP stream');
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        buffer = (buffer + decoder.decode(value, { stream: !done })).replace(/\r\n/g, '\n');
        if (buffer.length > 8 * 1024 * 1024) throw new Error('Longbridge MCP response too large');
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const event = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const data = event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          const message = JSON.parse(data) as { id?: unknown };
          if (message.id === id) return validate(message);
        }
        if (done) throw new Error('Longbridge MCP stream ended without a response');
      }
    } finally { await reader.cancel().catch(() => undefined); }
  }
  private initialize(): Promise<Set<string>> {
    if (!this.ready) {
      this.ready = (async () => {
        const initialized = z.object({ protocolVersion: z.string() }).parse(await this.rpc('initialize', {
          protocolVersion: this.protocolVersion, capabilities: {}, clientInfo: { name: 'MarketPlayer', version: '1.0.0' },
        }));
        if (!['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(initialized.protocolVersion)) throw new Error('Unsupported MCP protocol');
        this.protocolVersion = initialized.protocolVersion;
        await this.rpc('notifications/initialized', {}, true);
        const names = new Set<string>(), cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = z.object({ tools: z.array(z.object({ name: z.string() })), nextCursor: z.string().optional() })
            .parse(await this.rpc('tools/list', cursor ? { cursor } : {}));
          page.tools.forEach(tool => names.add(tool.name)); cursor = page.nextCursor;
          if (cursor && cursors.has(cursor)) throw new Error('Invalid MCP tools pagination');
          if (cursor) cursors.add(cursor);
        } while (cursor);
        return names;
      })().catch(() => { this.ready = undefined; this.sessionId = undefined; throw new Error('Unable to initialize Longbridge MCP'); });
    }
    return this.ready;
  }
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    try { return await this.callReadyTool(name, args); }
    catch (error) {
      // The server may discard idle sessions while the application is closed.
      // Portfolio reads are safe to replay once after a new initialize handshake.
      if (!(error instanceof McpSessionExpired)) throw error;
      this.ready = undefined; this.sessionId = undefined;
      if (!['account_balance', 'stock_positions', 'quote', 'today_orders', 'order_detail'].includes(name)) throw error;
      return this.callReadyTool(name, args);
    }
  }
  private async callReadyTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!(await this.initialize()).has(name)) throw new Error('Longbridge account tool unavailable for this authorization');
    const result = toolResultSchema.parse(await this.rpc('tools/call', { name, arguments: args }));
    if (result.isError) throw new Error('Longbridge account tool failed');
    if (result.structuredContent !== undefined) return result.structuredContent;
    const text = result.content?.filter(item => item.type === 'text').map(item => item.text ?? '').join('\n');
    if (!text) throw new Error('Missing Longbridge tool result');
    try { return JSON.parse(text) as unknown; } catch { throw new Error('Invalid Longbridge tool result'); }
  }
}

/** OAuth tools execute only with authority from a confirmed, single-use preview. */
export class LongbridgeMcpContext implements LongbridgeTradeContext {
  private readonly client: LongbridgeMcpClient;
  constructor(mcpUrl: string, accessToken: string, private readonly userId?: string) { this.client = new LongbridgeMcpClient(mcpUrl, accessToken); }
  async accountBalance(currency?: string): Promise<LongbridgeFundsInfo[]> {
    const raw = await this.client.callTool('account_balance', currency ? { currency } : {});
    return unwrapRows(raw, ['list', 'balances', 'accounts', 'account_balance', 'accountBalance', 'data'], true).map(item => {
      const rawCashInfos = item.cash_infos ?? item.cashInfos;
      const cashInfos = rawCashInfos == null
        ? []
        : unwrapRows(rawCashInfos, ['list', 'cash_infos', 'cashInfos', 'data'], true).map(cash => ({
            currency: z.string().min(1).parse(cash.currency ?? item.currency),
            availableCash: numeric.parse(cash.available_cash ?? cash.availableCash ?? cash.total_cash ?? cash.totalCash),
            totalCash: optionalNumber(cash.total_cash ?? cash.totalCash),
          }));
      const totalCash = optionalNumber(item.total_cash ?? item.totalCash);
      return {
        currency: z.string().min(1).parse(item.currency ?? cashInfos[0]?.currency),
        netAssets: numeric.parse(item.net_assets ?? item.netAssets ?? totalCash),
        totalCash,
        maxFinanceAmount: optionalNumber(item.max_finance_amount ?? item.maxFinanceAmount),
        cashInfos,
      };
    });
  }
  async stockPositions(symbols?: string[]): Promise<LongbridgePositionItem[]> {
    const raw = await this.client.callTool('stock_positions');
    const items = unwrapRows(raw, ['list', 'channels', 'positions', 'data'], true);
    const holdings = items.flatMap(item => item.stock_info || item.positions ? rows(item.stock_info ?? item.positions) : [item]);
    return holdings.map(item => ({ symbol: z.string().min(1).parse(item.symbol), quantity: numeric.parse(item.quantity),
      costPrice: optionalNumber(item.cost_price ?? item.costPrice), currentPrice: optionalNumber(item.current_price ?? item.currentPrice ?? item.last_done ?? item.market_price),
      marketValue: optionalNumber(item.market_value ?? item.marketValue), unrealizedPnl: optionalNumber(item.unrealized_pnl ?? item.unrealizedPnl),
      currency: item.currency == null ? undefined : z.string().parse(item.currency) }))
      .filter(item => !symbols || symbols.includes(item.symbol));
  }
  async quotes(symbols: string[]): Promise<Quote[]> {
    return unwrapRows(await this.client.callTool('quote', { symbols }), ['list', 'quotes', 'quote', 'data'], true).map(item => ({
      symbol: z.string().parse(item.symbol), market: marketFromSymbol(String(item.symbol)),
      price: numeric.parse(item.last_done ?? item.price), timestamp: Date.now(),
      open: optionalNumber(item.open) ?? 0, high: optionalNumber(item.high) ?? 0, low: optionalNumber(item.low) ?? 0, volume: optionalNumber(item.volume) ?? 0,
    }));
  }
  async submitOrder(req: LongbridgePlaceOrderRequest, confirmation?: McpExecutionConfirmation): Promise<LongbridgeOrderResult> {
    if (!confirmation?.preview.confirmationCode?.trim()) throw new Error('Confirmed order preview with confirmationCode is required');
    // OAuth previews support day limit (LO) and day market (MO) orders. Reject
    // extra terms rather than silently changing the officially previewed order.
    if (!['LO', 'MO'].includes(req.orderType) || (req.timeInForce ?? 'Day') !== 'Day'
      || (req.orderType === 'LO' && (req.price == null || !Number.isFinite(req.price)))
      || (req.orderType === 'MO' && req.price != null)
      || [req.triggerPrice, req.outsideRth, req.trailingAmount, req.trailingPercent, req.limitOffset].some(value => value != null)) {
      throw new Error('Order does not match the confirmed preview');
    }
    const orderType = req.orderType as 'LO' | 'MO';
    const preview = consumeMcpOrderConfirmation(this.userId, { broker: 'longbridge', symbol: req.symbol,
      direction: req.side === 'Buy' ? 'buy' : 'sell', normalizedQuantity: req.quantity, orderType,
      ...(orderType === 'LO' ? { price: req.price! } : {}) }, confirmation);
    const args: Record<string, unknown> = {
      symbol: req.symbol, side: req.side, order_type: orderType,
      submitted_quantity: String(req.quantity), time_in_force: 'Day',
      execute: preview.confirmationCode,
    };
    if (orderType === 'LO') args.submitted_price = String(req.price);
    const result = orderPayload(await this.client.callTool('submit_order', args));
    return { orderId: z.string().min(1).parse(result.order_id ?? result.orderId) };
  }
  async cancelOrder(id: string): Promise<void> {
    const order_id = z.string().min(1).parse(id);
    const result = await this.client.callTool('cancel_order', { order_id });
    if (result != null) orderPayload(result);
  }
  async todayOrders(opts?: { symbol?: string }): Promise<unknown[]> {
    const result = await this.client.callTool('today_orders', opts?.symbol ? { symbol: opts.symbol } : {});
    if (Array.isArray(result)) return rows(result);
    const payload = orderPayload(result);
    return rows(payload.orders ?? payload.list);
  }
  async orderDetail(id: string): Promise<BrokerOrderUpdate> {
    const item = orderPayload(await this.client.callTool('order_detail', { order_id: z.string().min(1).parse(id) }));
    const status = String(item.status ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
    const statuses: Record<string, BrokerOrderUpdate['status']> = {
      filled: 'filled', '5': 'filled', partialfilled: 'partial_filled', '11': 'partial_filled',
      rejected: 'failed', '14': 'failed', canceled: 'cancelled', cancelled: 'cancelled', '15': 'cancelled',
      expired: 'cancelled', '16': 'cancelled', partialwithdrawal: 'cancelled', '17': 'cancelled',
    };
    return { orderId: z.string().min(1).parse(item.order_id ?? item.orderId), status: statuses[status] ?? 'submitted',
      executedPrice: optionalNumber(item.executed_price ?? item.executedPrice),
      filledQuantity: optionalNumber(item.executed_quantity ?? item.executedQuantity) ?? 0 };
  }
  async subscribeOrderUpdates(_callback: (update: BrokerOrderUpdate) => void): Promise<() => Promise<void>> { throw new Error('OAuth MCP order updates unavailable'); }
  close(): void {}
}
