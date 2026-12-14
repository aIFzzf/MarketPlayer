import { z } from 'zod';
import { proxyAwareFetch, safeOAuthUrl } from './oauth';
import { AccountSnapshot, Position } from '../../models/position';
import { marketFromSymbol, normalizeSymbol } from '../market-data/symbol';

class McpSessionExpired extends Error {}
export class FutuUnauthorizedError extends Error {
  constructor(message = 'Futu authorization requires login') {
    super(message);
    this.name = 'FutuUnauthorizedError';
  }
}

const rpcSchema = z.object({ jsonrpc: z.literal('2.0'), id: z.number(), result: z.unknown().optional(), error: z.unknown().optional() });
const toolResultSchema = z.object({ isError: z.boolean().optional(), structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional() });
const record = z.record(z.unknown());
const numeric = z.union([z.number(), z.string().trim().min(1)]).pipe(z.coerce.number().finite());
function optionalNumber(value: unknown): number | undefined { return value == null ? undefined : numeric.parse(value); }
function rows(value: unknown): Record<string, unknown>[] { return z.array(record).parse(value); }

/** Streamable HTTP supports both JSON responses and SSE POST responses, with per-session headers. */
export class FutuMcpClient {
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
    if (response.status === 401) throw new FutuUnauthorizedError('Futu authorization requires login');
    if (!response.ok) throw new Error('Futu MCP request failed');
    const session = response.headers.get('mcp-session-id');
    if (session) this.sessionId = session;
    if (notification) { await response.body?.cancel(); return undefined; }
    const validate = (value: unknown) => {
      const message = rpcSchema.parse(value);
      if (message.id !== id || message.error || message.result === undefined) throw new Error('Invalid Futu MCP response');
      return message.result;
    };
    if (!response.headers.get('content-type')?.includes('text/event-stream')) return validate(await response.json());
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Missing Futu MCP stream');
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        buffer = (buffer + decoder.decode(value, { stream: !done })).replace(/\r\n/g, '\n');
        if (buffer.length > 8 * 1024 * 1024) throw new Error('Futu MCP response too large');
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const event = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const data = event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          const message = JSON.parse(data) as { id?: unknown };
          if (message.id === id) return validate(message);
        }
        if (done) throw new Error('Futu MCP stream ended without a response');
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
      })().catch(() => { this.ready = undefined; this.sessionId = undefined; throw new Error('Unable to initialize Futu MCP'); });
    }
    return this.ready;
  }
  async listTools(): Promise<{ name: string }[]> {
    return [...await this.initialize()].map(name => ({ name }));
  }
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    try { return await this.callReadyTool(name, args); }
    catch (error) {
      // The server may discard idle sessions while the application is closed.
      // Portfolio reads are safe to replay once after a new initialize handshake.
      if (!(error instanceof McpSessionExpired)) throw error;
      this.ready = undefined; this.sessionId = undefined;
      if (!['account_authorized_trd_accs', 'account_funds', 'account_positions',
        'account_orders_detail', 'trade_order_list', 'order_list', 'get_order', 'order_detail'].includes(name)) throw error;
      return this.callReadyTool(name, args);
    }
  }
  private async callReadyTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!(await this.initialize()).has(name)) throw new Error('Futu account tool unavailable for this authorization');
    const result = toolResultSchema.parse(await this.rpc('tools/call', { name, arguments: args }));
    if (result.isError) throw new Error('Futu account tool failed');
    if (result.structuredContent !== undefined) return result.structuredContent;
    const text = result.content?.filter(item => item.type === 'text').map(item => item.text ?? '').join('\n');
    if (!text) throw new Error('Missing Futu tool result');
    try {
      // Preserve 64-bit integer account/order IDs (> Number.MAX_SAFE_INTEGER) as strings before JSON.parse.
      const safeText = text.replace(/"(account_id|acc_id|order_id|orderId)"\s*:\s*(\d{16,})/g, '"$1":"$2"');
      return JSON.parse(safeText) as unknown;
    } catch { throw new Error('Invalid Futu tool result'); }
  }
}

// Futu publishes these tool names and fields in its official MCP tool catalog.
// Do not use the similarly named OpenD SDK methods on the hosted MCP endpoint.
function payloadRaw(value: unknown): unknown {
  const result = record.parse(value);
  const code = result.ret_code ?? result.retCode ?? result.code;
  if (code != null && numeric.parse(code) !== 0) throw new Error('Futu account tool failed');
  if (result.s === 'error') throw new Error('Futu account tool failed');
  const inner = result.data ?? result.d;
  return inner === undefined ? result : inner;
}
function payload(value: unknown): Record<string, unknown> {
  return record.parse(payloadRaw(value));
}

/** Read-only portfolios, aggregated across authorized business accounts in USD. */
export class FutuMcpContext {
  private readonly client: FutuMcpClient;
  constructor(mcpUrl: string, accessToken: string) { this.client = new FutuMcpClient(mcpUrl, accessToken); }

  async snapshot(): Promise<AccountSnapshot> {
    const accounts = rows(payload(await this.client.callTool('account_authorized_trd_accs')).accounts);
    if (!accounts.length) throw new Error('Futu returned no authorized accounts');
    const idSchema = z.union([z.string().min(1), z.number().finite().transform(v => String(v))]);
    const ids = accounts.map(account => idSchema.parse(account.acc_id ?? account.account_id));
    if (new Set(ids).size !== ids.length) throw new Error('Duplicate Futu account');
    const snapshots = await Promise.all(ids.map(id => this.accountSnapshot(id)));
    const totalAssets = snapshots.reduce((sum, item) => sum + item.totalAssets, 0);
    const cash = new Map<string, { currency: string; availableCash: number; totalCash?: number }>();
    for (const snapshot of snapshots) for (const item of snapshot.cashByCurrency) {
      const previous = cash.get(item.currency);
      cash.set(item.currency, { currency: item.currency, availableCash: (previous?.availableCash ?? 0) + item.availableCash,
        totalCash: previous ? previous.totalCash == null || item.totalCash == null ? undefined : previous.totalCash + item.totalCash : item.totalCash });
    }
    const positions = snapshots.flatMap(item => item.positions).map(item => ({ ...item,
      positionPct: totalAssets > 0 ? item.baseMarketValue / totalAssets * 100 : 0,
    }));
    return {
      broker: 'futu', currency: 'USD', totalAssets,
      availableCash: snapshots.reduce((sum, item) => sum + item.availableCash, 0),
      cashByCurrency: [...cash.values()],
      positions: positions.map(({ baseMarketValue, basePnl, ...position }) => position),
      totalPositionPct: positions.reduce((sum, item) => sum + item.positionPct, 0),
      unrealizedPnl: positions.every(item => item.basePnl != null)
        ? positions.reduce((sum, item) => sum + item.basePnl!, 0) : undefined,
      fetchedAt: new Date(), source: 'live',
    };
  }

  private async funds(accId: string, currency: string) {
    const funds = payload(await this.client.callTool('account_funds', { acc_id: accId, currency }));
    if (funds.currency != null && funds.currency !== currency) throw new Error('Unexpected Futu account currency');
    const availableCash = numeric.parse(funds.available_funds ??
      (numeric.parse(funds.cash) - (optionalNumber(funds.frozen_cash) ?? 0)));
    const breakdown = funds.cashInfos ?? funds.cash_infos ?? funds.balances;
    const regionCashKeys: Array<[string, string, string]> = [
      ['USD', 'us_cash', 'us_avl_withdrawal_cash'],
      ['HKD', 'hk_cash', 'hk_avl_withdrawal_cash'],
      ['CNH', 'cn_cash', 'cn_avl_withdrawal_cash'],
      ['JPY', 'jp_cash', 'jp_avl_withdrawal_cash'],
      ['SGD', 'sg_cash', 'sg_avl_withdrawal_cash'],
      ['KRW', 'kr_cash', 'kr_avl_withdrawal_cash'],
      ['MYR', 'my_cash', 'my_avl_withdrawal_cash'],
      ['AUD', 'au_cash', 'au_avl_withdrawal_cash'],
    ];
    const regionRows = regionCashKeys.flatMap(([code, totalKey, avlKey]) => {
      const rawTotal = funds[totalKey];
      const rawAvl = funds[avlKey];
      const totalVal = rawTotal === '' || rawTotal == null ? undefined : optionalNumber(rawTotal);
      const avlVal = rawAvl === '' || rawAvl == null ? totalVal : optionalNumber(rawAvl);
      if (totalVal == null && avlVal == null) return [];
      if ((totalVal ?? 0) === 0 && (avlVal ?? 0) === 0) return [];
      return [{ currency: code, availableCash: avlVal ?? totalVal ?? 0, totalCash: totalVal }];
    });
    const cashByCurrency = breakdown == null
      ? (regionRows.length > 0 ? regionRows : [{ currency, availableCash, totalCash: optionalNumber(funds.cash) }])
      : rows(breakdown).map(item => {
        const totalCash = optionalNumber(item.totalCash ?? item.total_cash ?? item.cash ?? item.balance);
        return { currency: z.string().trim().min(1).parse(item.currency).toUpperCase(), totalCash,
          availableCash: numeric.parse(item.availableCash ?? item.available_cash ?? item.available_funds ?? item.free ??
            (totalCash == null ? undefined : totalCash - (optionalNumber(item.frozen_cash ?? item.locked) ?? 0))) };
      });
    return { totalAssets: numeric.parse(funds.total_assets), availableCash, cashByCurrency };
  }

  private async accountSnapshot(accId: string) {
    const [balance, holdings] = await Promise.all([
      this.funds(accId, 'USD'),
      this.client.callTool('account_positions', { acc_id: accId }).then(value => {
        const raw = payloadRaw(value);
        return rows(Array.isArray(raw) ? raw : record.parse(raw).positions);
      }),
    ]);
    const currencies = new Set(holdings.map(item => z.string().min(1).parse(item.currency)));
    const rates = new Map<string, number>([['USD', 1]]);
    await Promise.all([...currencies].filter(currency => currency !== 'USD').map(async currency => {
      const converted = await this.funds(accId, currency);
      if (converted.totalAssets <= 0 || balance.totalAssets <= 0) throw new Error('Cannot convert Futu position currency');
      rates.set(currency, balance.totalAssets / converted.totalAssets);
    }));
    const positions = holdings.map(item => {
      const code = z.string().min(1).parse(item.code);
      // AccountSnapshot currently supports these trading markets only.
      if (!/^(US|HK|SH|SZ)\./.test(code)) throw new Error('Unsupported Futu position market');
      const market = marketFromSymbol(code), currency = z.string().parse(item.currency);
      const quantity = numeric.parse(item.qty);
      const marketValue = numeric.parse(item.market_val);
      const currentPrice = optionalNumber(item.nominal_price);
      const costPrice = optionalNumber(item.cost_price);
      const unrealizedPnl = optionalNumber(item.unrealized_pl ?? item.pl_val);
      const position: Position = { symbol: normalizeSymbol(code, market), market, currency, quantity,
        marketValue, currentPrice, costPrice, unrealizedPnl, positionPct: 0 };
      return { ...position, baseMarketValue: marketValue * rates.get(currency)!,
        basePnl: unrealizedPnl == null ? undefined : unrealizedPnl * rates.get(currency)! };
    });
    return { ...balance, positions };
  }
}

