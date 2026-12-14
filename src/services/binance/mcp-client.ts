import { z } from 'zod';
import { proxyAwareFetch, safeOAuthUrl } from './oauth';

class McpSessionExpired extends Error {}

const rpcSchema = z.object({ jsonrpc: z.literal('2.0'), id: z.number(), result: z.unknown().optional(), error: z.unknown().optional() });
const toolResultSchema = z.object({ isError: z.boolean().optional(), structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional() });
export interface BinanceTool { name: string; inputSchema?: { required?: string[] }; }

/** Streamable HTTP supports both JSON responses and SSE POST responses, with per-session headers. */
export class BinanceMcpClient {
  private id = 0;
  private sessionId?: string;
  private protocolVersion = '2025-03-26';
  private ready?: Promise<Set<string>>;
  private readonly tools = new Map<string, BinanceTool>();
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
    if (!response.ok) throw new Error(response.status === 401 ? 'Binance authorization requires login' : 'Binance MCP request failed');
    const session = response.headers.get('mcp-session-id');
    if (session) this.sessionId = session;
    if (notification) { await response.body?.cancel(); return undefined; }
    const validate = (value: unknown) => {
      const message = rpcSchema.parse(value);
      if (message.id !== id || message.error || message.result === undefined) throw new Error('Invalid Binance MCP response');
      return message.result;
    };
    if (!response.headers.get('content-type')?.includes('text/event-stream')) return validate(await response.json());
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Missing Binance MCP stream');
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        buffer = (buffer + decoder.decode(value, { stream: !done })).replace(/\r\n/g, '\n');
        if (buffer.length > 8 * 1024 * 1024) throw new Error('Binance MCP response too large');
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const event = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const data = event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          const message = JSON.parse(data) as { id?: unknown };
          if (message.id === id) return validate(message);
        }
        if (done) throw new Error('Binance MCP stream ended without a response');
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
        this.tools.clear();
        const names = new Set<string>(), cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = z.object({ tools: z.array(z.object({ name: z.string(), inputSchema: z.object({ required: z.array(z.string()).optional() }).passthrough().optional() })), nextCursor: z.string().optional() })
            .parse(await this.rpc('tools/list', cursor ? { cursor } : {}));
          page.tools.forEach(tool => { names.add(tool.name); this.tools.set(tool.name, tool); }); cursor = page.nextCursor;
          if (cursor && cursors.has(cursor)) throw new Error('Invalid MCP tools pagination');
          if (cursor) cursors.add(cursor);
        } while (cursor);
        return names;
      })().catch(() => { this.ready = undefined; this.sessionId = undefined; throw new Error('Unable to initialize Binance MCP'); });
    }
    return this.ready;
  }
  async listTools(): Promise<BinanceTool[]> { await this.initialize(); return [...this.tools.values()]; }
  async callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    try { return await this.callReadyTool(name, args); }
    catch (error) {
      // The server may discard idle sessions while the application is closed.
      // Portfolio reads are safe to replay once after a new initialize handshake.
      if (!(error instanceof McpSessionExpired)) throw error;
      this.ready = undefined; this.sessionId = undefined;
      // Only known portfolio reads may be replayed. Unknown tools fail closed.
      const normalized = name.replace(/^binance[_-]/i, '').toLowerCase();
      if (!['spot_account', 'get_spot_account', 'get_account', 'account_information', 'get_account_information',
        'spot_account_information', 'get_spot_account_info', 'futures_account', 'get_futures_account',
        'futures_account_information', 'get_futures_account_info', 'get_futures_balance', 'futures_account_balance',
        'get_futures_account_balance', 'usdm_account', 'futures_positions', 'get_futures_positions', 'get_position_risk',
        'futures_position_information', 'get_futures_position_risk', 'get_futures_position_information', 'position_risk',
        'wallet_balance', 'wallet_balances', 'get_wallet_balance', 'get_wallet_balances', 'get_account_balance',
        'account_balance', 'get_user_asset', 'get_user_assets', 'ticker_price', 'get_ticker_price', 'get_symbol_price_ticker',
        'symbol_price_ticker', 'get_price', 'get_spot_price', 'get_symbol_price',
        'spot_get_order', 'get_spot_order', 'spot_query_order', 'query_order', 'get_order'].includes(normalized)) throw error;
      return this.callReadyTool(name, args);
    }
  }
  private async callReadyTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!(await this.initialize()).has(name)) throw new Error('Binance account tool unavailable for this authorization');
    const result = toolResultSchema.parse(await this.rpc('tools/call', { name, arguments: args }));
    if (result.isError) throw new Error('Binance account tool failed');
    if (result.structuredContent !== undefined) return result.structuredContent;
    const text = result.content?.filter(item => item.type === 'text').map(item => item.text ?? '').join('\n');
    if (!text) throw new Error('Missing Binance tool result');
    try {
      const safeText = text.replace(/"(orderId|order_id)"\s*:\s*(\d{16,})/g, '"$1":"$2"');
      return JSON.parse(safeText) as unknown;
    } catch { throw new Error('Invalid Binance tool result'); }
  }
}

