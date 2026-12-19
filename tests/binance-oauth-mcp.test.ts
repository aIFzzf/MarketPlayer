import express from 'express';
import { createServer } from 'http';
import { once } from 'events';
import { AddressInfo } from 'net';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import accountRoutes from '../src/api/routes/account';
import { config } from '../src/config';
import * as db from '../src/db/queries';
import { redisClient } from '../src/db/redis';
import { decrypt, encrypt } from '../src/utils/encryption';
import { BrokerAccount } from '../src/models/user';
import { BinanceOAuthCredentials, ensureBinanceOAuth, startBinanceOAuth, completeBinanceOAuth, discoverBinanceOAuth, filterBinanceOAuthScopes } from '../src/services/binance/oauth';
import { fetchLiveBinanceSnapshot, buildBinanceSnapshot } from '../src/services/binance/position';
import { BinanceMcpClient } from '../src/services/binance/mcp-client';
import { BinanceAdapter } from '../src/services/binance/adapter';
import { User } from '../src/models/user';

jest.mock('../src/config', () => ({ config: { PUBLIC_BASE_URL: 'http://localhost', JWT_SECRET: 'test-secret', COLD_START_MODE: false,
  ENCRYPTION_KEY: '11'.repeat(32), ENCRYPTION_IV: '22'.repeat(16), LONGBRIDGE_ORDER_MODE: 'B' } }));
jest.mock('../src/db/queries', () => ({ getUserById: jest.fn(), getBrokerAccount: jest.fn(), upsertBrokerAccount: jest.fn(),
  replaceBrokerCredentials: jest.fn(), deactivateBrokerAccount: jest.fn(), getManualPositions: jest.fn() }));
jest.mock('../src/db/redis', () => ({ redisClient: { get: jest.fn(), getDel: jest.fn(), setEx: jest.fn(), del: jest.fn() } }));
jest.mock('../src/services/sl-tp/engine', () => ({ slTpEngine: { disconnectUserOrderUpdates: jest.fn(async () => {}) } }));
jest.mock('../src/services/longbridge/position', () => ({ getLongbridgeSnapshot: jest.fn(async () => ({ broker: 'longbridge', positions: [] })) }));
jest.mock('../src/services/longbridge/quote', () => ({ hasLongbridgeCredentials: () => false, resetLongbridgeQuoteContext: jest.fn(async () => {}), quote: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const userId = '00000000-0000-4000-8000-000000000001';
const accounts = new Map<string, BrokerAccount>();
const requests: { path: string; body: any; headers: any }[] = [];
let origin: string, refreshFails = false, sse = false, rpcError = false, toolError = false;
let expireSessionOnce = false, registration = true, metadataDocument = false, challenge = 'S256';
let verifier: string | undefined;
const app = express();
app.use(express.json()); app.use(express.urlencoded({ extended: false }));
app.use('/api/account', accountRoutes);
app.get('/.well-known/oauth-authorization-server', (req, res) => {
  requests.push({ path: '/discovery', body: {}, headers: req.headers });
  res.json({ authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
    ...(registration ? { registration_endpoint: origin + '/register' } : {}),
    client_id_metadata_document_supported: metadataDocument, revocation_endpoint: origin + '/revoke',
    scopes_supported: ['read:account', 'read:market', 'trade', 'spot:trade', 'transfer', 'withdraw', 'margin:trade', 'futures:trade'], code_challenge_methods_supported: [challenge] });
});
app.post('/register', (req, res) => { requests.push({ path: '/register', body: req.body, headers: req.headers }); res.status(201).json({ client_id: 'dynamic-public-client' }); });
app.post('/token', (req, res) => {
  requests.push({ path: '/token', body: req.body, headers: req.headers });
  if (req.body.code === 'bad-code' || (req.body.grant_type === 'refresh_token' && refreshFails)) { res.status(400).json({ error: 'invalid_grant', error_description: 'SECRET' }); return; }
  verifier = req.body.code_verifier;
  res.json({ access_token: req.body.grant_type === 'refresh_token' ? 'renewed-token' : 'access-secret',
    refresh_token: req.body.grant_type === 'refresh_token' ? 'rotated-refresh' : 'refresh-secret', token_type: 'Bearer', expires_in: 3600 });
});
app.post('/revoke', (req, res) => { requests.push({ path: '/revoke', body: req.body, headers: req.headers }); res.sendStatus(200); });
app.post('/mcp/agentic', (req, res) => {
  requests.push({ path: '/mcp', body: req.body, headers: req.headers });
  const { id, method, params } = req.body;
  if (method === 'tools/call' && expireSessionOnce) { expireSessionOnce = false; res.sendStatus(404); return; }
  let result: any;
  if (method === 'initialize') { res.set('Mcp-Session-Id', 'binance-session'); result = { protocolVersion: '2025-03-26', capabilities: {} }; }
  else if (method === 'notifications/initialized') { res.sendStatus(202); return; }
  else if (method === 'tools/list') result = params.cursor ? { tools: [{ name: 'get_ticker_price', inputSchema: { required: ['symbol'] } }, { name: 'spot_cancel_order' }, { name: 'spot_get_order' }] }
    : { tools: [{ name: 'get_spot_account' }, { name: 'get_futures_account' }, { name: 'get_wallet_balances' }, { name: 'transfer' }], nextCursor: 'page-2' };
  else if (method === 'tools/call') {
    let data: any;
    if (params.name === 'get_spot_account') data = { balances: [{ asset: 'USDT', free: '750', locked: '50' }, { asset: 'BTC', free: '0.01', locked: '0' }] };
    else if (params.name === 'get_futures_account') data = { totalMarginBalance: '500', availableBalance: '400',
      positions: [{ symbol: 'ETHUSDT', positionAmt: '-0.1', entryPrice: '3200', markPrice: '3000', unRealizedProfit: '20' }] };
    else if (params.name === 'get_wallet_balances') data = [{ asset: 'USDT', balance: '1300' }];
    else if (params.name === 'spot_cancel_order') data = { orderId: params.arguments.orderId, symbol: params.arguments.symbol, status: 'CANCELED' };
    else if (params.name === 'spot_get_order') data = { orderId: params.arguments.orderId, symbol: params.arguments.symbol, status: 'PARTIALLY_FILLED', executedQty: '0.005', cummulativeQuoteQty: '300' };
    else data = { symbol: params.arguments.symbol, price: '20000' };
    result = { isError: toolError, content: [{ type: 'text', text: JSON.stringify({ code: '000000', data }) }] };
  }
  const message = { jsonrpc: '2.0', id, ...(rpcError ? { error: { code: -32000, message: 'SECRET' } } : { result }) };
  if (sse) res.type('text/event-stream').send('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress' }) + '\n\nevent: message\ndata: ' + JSON.stringify(message) + '\n\n');
  else res.json(message);
});
const server = createServer(app);
const auth = () => ({ Authorization: 'Bearer ' + jwt.sign({ userId }, config.JWT_SECRET) });
function oauth(overrides: Partial<BinanceOAuthCredentials> = {}): BinanceOAuthCredentials {
  return { authType: 'oauth_mcp', mcpUrl: origin + '/mcp/agentic', clientId: 'dynamic-public-client', accessToken: 'old-token',
    refreshToken: 'old-refresh', expiresAt: Date.now() + 3600000, ...overrides };
}
function bind(credentials = oauth()) {
  const account = { id: userId, userId, broker: 'binance', isActive: true, encryptedCredentials: encrypt(JSON.stringify(credentials)) } as BrokerAccount;
  accounts.set('binance', account); return account;
}
async function request(route: string, options: RequestInit = {}) { return fetch(origin + '/api/account' + route, { redirect: 'manual', ...options }); }
async function start() {
  const response = await request('/broker/binance/oauth/start', { method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: '{}' });
  expect(response.status).toBe(200);
  expect(response.headers.get('set-cookie')).toMatch(/HttpOnly/);
  return { url: new URL((await response.json() as any).authorizeUrl), cookie: response.headers.get('set-cookie')!.split(';')[0] };
}
beforeAll(async () => {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(config, { PUBLIC_BASE_URL: origin, BINANCE_MCP_URL: origin + '/mcp/agentic' });
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
beforeEach(() => {
  jest.clearAllMocks(); requests.length = 0; accounts.clear();
  refreshFails = sse = rpcError = toolError = expireSessionOnce = false;
  registration = true; metadataDocument = false; challenge = 'S256'; verifier = undefined;
  delete config.BINANCE_MCP_CLIENT_ID;
  jest.mocked(db.getUserById).mockResolvedValue({ id: userId, isActive: true, riskPreference: 'balanced' } as any);
  jest.mocked(db.getManualPositions).mockResolvedValue([]);
  jest.mocked(db.getBrokerAccount).mockImplementation(async (_id, broker) => accounts.get(broker) ?? null);
  jest.mocked(db.upsertBrokerAccount).mockImplementation(async (id, broker, encryptedCredentials) => {
    const account = { id, userId: id, broker, isActive: true, encryptedCredentials } as BrokerAccount; accounts.set(broker, account); return account;
  });
  jest.mocked(db.replaceBrokerCredentials).mockImplementation(async (_id, broker, old, next) => {
    const account = accounts.get(broker); if (!account || account.encryptedCredentials !== old) return false;
    account.encryptedCredentials = next; return true;
  });
  jest.mocked(db.deactivateBrokerAccount).mockImplementation(async (_id, broker) => { accounts.delete(broker); });
  jest.mocked(redisClient.get).mockResolvedValue(null);
  jest.mocked(redisClient.getDel).mockResolvedValue(null);
  jest.mocked(redisClient.setEx).mockRejectedValue(new Error('offline'));
});

it('authenticates private routes and leaves callback reachable without a Bearer token', async () => {
  for (const [route, method] of [['/broker/binance/oauth/start', 'POST'], ['/broker/binance', 'GET'], ['/broker/binance', 'DELETE']]) {
    expect((await request(route, { method })).status).toBe(401);
  }
  const callback = await request('/broker/binance/oauth/callback?state=bad&code=code');
  expect(callback.status).toBe(302); expect(callback.headers.get('location')).toContain('binance_oauth=error');
  expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
});
it('discovers on the derived origin, registers, uses PKCE S256 and persists encrypted credentials for Binance only', async () => {
  const { url, cookie } = await start();
  expect(requests.filter(item => item.path === '/discovery')).toHaveLength(1);
  expect(requests.find(item => item.path === '/register')!.body).toMatchObject({ token_endpoint_auth_method: 'none',
    redirect_uris: [origin + '/api/account/broker/binance/oauth/callback'] });
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.searchParams.get('resource')).toBe(origin + '/mcp/agentic');
  expect(url.searchParams.get('scope')).toBe('read:account read:market trade spot:trade');
  const route = '/broker/binance/oauth/callback?' + new URLSearchParams({ state: url.searchParams.get('state')!, code: 'once-code' });
  const callback = await request(route, { headers: { Cookie: cookie } });
  expect(callback.headers.get('location')).toBe('/dashboard/trade.html?binance_oauth=success');
  expect(createHash('sha256').update(verifier!).digest('base64url')).toBe(url.searchParams.get('code_challenge'));
  expect(verifier).toMatch(/^[\w-]{43}$/);
  const stored = accounts.get('binance')!.encryptedCredentials;
  expect(stored).not.toContain('access-secret');
  expect(JSON.parse(decrypt(stored))).toMatchObject({ authType: 'oauth_mcp', clientId: 'dynamic-public-client', accessToken: 'access-secret', refreshToken: 'refresh-secret' });
  expect(db.upsertBrokerAccount).toHaveBeenCalledWith(userId, 'binance', stored);
  expect((await request(route, { headers: { Cookie: cookie } })).headers.get('location')).toContain('binance_oauth=error');
});
it('rejects denied, expired and mismatched-browser state', async () => {
  const mismatch = await start();
  expect((await request('/broker/binance/oauth/callback?state=' + mismatch.url.searchParams.get('state') + '&code=test')).headers.get('location')).toContain('error');
  const denied = await start();
  expect((await request('/broker/binance/oauth/callback?state=' + denied.url.searchParams.get('state') + '&error=access_denied', { headers: { Cookie: denied.cookie } })).headers.get('location')).toContain('error');
  const flow = await startBinanceOAuth(userId, 'browser');
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 601000);
  try { await expect(completeBinanceOAuth(new URL(flow.authorizeUrl).searchParams.get('state')!, 'code', 'browser')).rejects.toThrow(); }
  finally { now.mockRestore(); }
  expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
});
it('stores encrypted state in Redis for ten minutes and consumes it once', async () => {
  const memory = new Map<string, string>();
  jest.mocked(redisClient.setEx).mockImplementation(async (...args: any[]) => { const [key, _ttl, value] = args; memory.set(key, value); return 'OK'; });
  jest.mocked(redisClient.getDel).mockImplementation(async (...args: any[]) => { const key = args[0]; const value = memory.get(key) ?? null; memory.delete(key); return value; });
  const flow = await startBinanceOAuth(userId, 'browser');
  const state = new URL(flow.authorizeUrl).searchParams.get('state')!;
  expect(redisClient.setEx).toHaveBeenCalledWith('binance:oauth:state:' + state, 600, expect.any(String));
  expect(memory.get('binance:oauth:state:' + state)).not.toContain('browser');
  await completeBinanceOAuth(state, 'code', 'browser');
  await expect(completeBinanceOAuth(state, 'code', 'browser')).rejects.toThrow();
});
it.each([61000, 0, -1000])('refreshes expiring tokens (%d ms), rotates and deduplicates refreshes', async remaining => {
  const credentials = oauth({ expiresAt: Date.now() + remaining }); bind(credentials);
  const results = await Promise.all([ensureBinanceOAuth(userId, credentials), ensureBinanceOAuth(userId, credentials)]);
  expect(requests.filter(item => item.path === '/token')).toHaveLength(remaining > 60000 ? 0 : 1);
  expect(results[0].accessToken).toBe(remaining > 60000 ? 'old-token' : 'renewed-token');
  if (remaining <= 60000) expect(JSON.parse(decrypt(accounts.get('binance')!.encryptedCredentials)).refreshToken).toBe('rotated-refresh');
});
it('marks failed renewal as requiring authorization without exposing token errors', async () => {
  bind(oauth({ expiresAt: 0 })); refreshFails = true;
  const response = await request('/broker/binance', { headers: auth() });
  const body: any = await response.json();
  expect(body).toMatchObject({ connected: false, authType: 'oauth_mcp', oauthNeedsReauth: true });
  expect(JSON.stringify(body)).not.toMatch(/SECRET|old-token|old-refresh/);
  expect(JSON.parse(decrypt(accounts.get('binance')!.encryptedCredentials)).oauthNeedsReauth).toBe(true);
});
it('cannot restore a removed binding during refresh', async () => {
  const credentials = oauth({ expiresAt: 0 }); bind(credentials);
  jest.mocked(db.replaceBrokerCredentials).mockImplementationOnce(async () => { accounts.clear(); return false; });
  await expect(ensureBinanceOAuth(userId, credentials)).rejects.toThrow('binding changed');
  expect(accounts.size).toBe(0); expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
});
it.each([false, true])('maps Spot, Futures and Wallet without double counting, including SSE=%s', async streaming => {
  sse = streaming; bind(oauth({ expiresAt: 0 }));
  const snapshot = await fetchLiveBinanceSnapshot(userId);
  expect(snapshot).toMatchObject({ broker: 'binance', currency: 'USDT', totalAssets: 1500, availableCash: 1150,
    positions: [{ symbol: 'BTCUSDT', quantity: 0.01, currentPrice: 20000, marketValue: 200 },
      { symbol: 'ETHUSDT', quantity: -0.1, costPrice: 3200, currentPrice: 3000, marketValue: -300, unrealizedPnl: 20 }] });
  expect(snapshot.totalPositionPct).toBeCloseTo(100 / 3);
  const calls = requests.filter(item => item.body.method === 'tools/call');
  expect(calls.map(item => item.body.params.name)).toEqual(expect.arrayContaining(['get_spot_account', 'get_futures_account', 'get_wallet_balances']));
  expect(calls.every(item => item.headers.authorization === 'Bearer renewed-token')).toBe(true);
  expect(calls.every(item => item.headers['mcp-session-id'] === 'binance-session')).toBe(true);
  expect(calls.map(item => item.body.params.name)).not.toContain('transfer');
  expect(requests.filter(item => item.body.method === 'initialize')).toHaveLength(1);
});
it('values wallet-only and futures asset responses with one USDT conversion basis', async () => {
  const getPrice = jest.fn(async () => 20000);
  const wallet = await buildBinanceSnapshot({ wallet: { data: [{ asset: 'BTC', free: '0.01', locked: '0' }, { asset: 'USDT', balance: '100' }] } }, getPrice);
  expect(wallet).toMatchObject({ totalAssets: 300, availableCash: 100 });
  const futures = await buildBinanceSnapshot({ futures: { assets: [{ asset: 'BTC', walletBalance: '0.01', unrealizedProfit: '0.001', availableBalance: '0.005' }] } }, getPrice);
  expect(futures.totalAssets).toBeCloseTo(220); expect(futures.availableCash).toBe(100);
  await expect(buildBinanceSnapshot({ spot: { balances: [{ asset: 'BTC', free: '1' }] } }, async () => NaN)).rejects.toThrow('valuation');
});
it('keeps existing Longbridge summary fields and tolerates Binance failures', async () => {
  bind();
  const response = await request('/summary', { headers: auth() });
  expect(await response.json()).toMatchObject({ accountSnapshot: { broker: 'longbridge' }, manualPositions: [],
    brokerStatus: { connected: false }, binanceStatus: { connected: true }, binanceSnapshot: { broker: 'binance', totalAssets: 1500 } });
  toolError = true;
  expect(await (await request('/summary', { headers: auth() })).json()).toMatchObject({ accountSnapshot: { broker: 'longbridge' }, binanceSnapshot: null });
});
it('rejects RPC and tool errors without echoing server details and reconnects expired sessions', async () => {
  rpcError = true;
  await expect(new BinanceMcpClient(origin + '/mcp/agentic', 'token').callTool('get_spot_account')).rejects.toThrow('Unable to initialize');
  rpcError = false; toolError = true;
  await expect(new BinanceMcpClient(origin + '/mcp/agentic', 'token').callTool('get_spot_account')).rejects.toThrow('account tool failed');
  toolError = false;
  const client = new BinanceMcpClient(origin + '/mcp/agentic', 'token');
  await client.callTool('get_spot_account'); expireSessionOnce = true;
  expect(await client.callTool('get_spot_account')).toHaveProperty('data.balances');
});
it('revokes both tokens, deactivates only Binance and handles corrupted credentials', async () => {
  bind();
  let response = await request('/broker/binance', { method: 'DELETE', headers: auth() });
  expect(response.status).toBe(200); expect(accounts.has('binance')).toBe(false);
  expect(db.deactivateBrokerAccount).toHaveBeenCalledWith(userId, 'binance');
  expect(requests.filter(item => item.path === '/revoke').map(item => item.body.token_type_hint).sort()).toEqual(['access_token', 'refresh_token']);
  bind().encryptedCredentials = 'corrupted';
  response = await request('/broker/binance', { method: 'DELETE', headers: auth() });
  expect(response.status).toBe(200); expect(accounts.size).toBe(0);
});
it('preserves an existing binding if token exchange fails', async () => {
  const account = bind(), previous = account.encryptedCredentials;
  const flow = await start();
  const response = await request('/broker/binance/oauth/callback?' + new URLSearchParams({ state: flow.url.searchParams.get('state')!, code: 'bad-code' }), { headers: { Cookie: flow.cookie } });
  expect(response.headers.get('location')).toContain('binance_oauth=error');
  expect(accounts.get('binance')!.encryptedCredentials).toBe(previous); expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
});
it('supports configured client IDs, client metadata documents and a default public client without registration', async () => {
  // Expire discovery cache so the fixture can advertise different capabilities.
  registration = false;
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600001);
  try {
    let flow = await startBinanceOAuth(userId, 'browser');
    expect(new URL(flow.authorizeUrl).searchParams.get('client_id')).toBe('marketplayer');
    config.BINANCE_MCP_CLIENT_ID = 'configured-client';
    flow = await startBinanceOAuth(userId, 'browser');
    expect(new URL(flow.authorizeUrl).searchParams.get('client_id')).toBe('configured-client');
    delete config.BINANCE_MCP_CLIENT_ID;
    metadataDocument = true;
    now.mockReturnValue(Date.now() + 3600001);
    flow = await startBinanceOAuth(userId, 'browser');
    const metadataUrl = origin + '/api/account/broker/binance/oauth/client-metadata';
    expect(new URL(flow.authorizeUrl).searchParams.get('client_id')).toBe(metadataUrl);
    const metadata = await fetch(metadataUrl);
    expect(await metadata.json()).toMatchObject({ client_id: metadataUrl, redirect_uris: [origin + '/api/account/broker/binance/oauth/callback'], token_endpoint_auth_method: 'none' });
    expect(requests.filter(item => item.path === '/register')).toHaveLength(0);
  } finally { now.mockRestore(); }
});
it('rejects discovery without PKCE S256', async () => {
  challenge = 'plain';
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 3600000);
  try { await expect(discoverBinanceOAuth(origin + '/mcp/agentic')).rejects.toThrow('PKCE S256'); }
  finally { now.mockRestore(); }
});
it('adds a separate Binance section and JS connect/disconnect/callback handling while retaining Longbridge elements', () => {
  const html = readFileSync(path.join(__dirname, '../public/trade.html'), 'utf8');
  const js = readFileSync(path.join(__dirname, '../public/js/trade-app.js'), 'utf8');
  const modal = html.slice(html.indexOf('<dialog id="broker-modal"'), html.indexOf('<dialog id="risk-modal"'));
  for (const id of ['broker-binance-oauth-start', 'broker-binance-disconnect', 'broker-binance-status', 'broker-oauth-start', 'broker-oauth-region', 'broker-form', 'broker-appKey', 'broker-appSecret', 'broker-accessToken']) expect(modal).toContain('id="' + id + '"');
  expect(modal).toContain('币安 (Binance MCP)'); expect(modal).toContain('一键币安 OAuth 授权登录');
  expect(js).toContain("api('/api/account/broker/binance/oauth/start', {})");
  expect(js).toContain("api('/api/account/broker/binance', undefined, sessionAbort.signal, 'DELETE')");
  expect(js).toContain("query.get('binance_oauth') === 'success'"); expect(js).toContain("query.get('binance_oauth') === 'error'");
  expect(js).toContain("searchParams.delete('binance_oauth')");
});
it('keeps spot-only Binance accounts working when futures tools fail with permission errors', async () => {
  bind();
  const originalCallTool = BinanceMcpClient.prototype.callTool;
  const spy = jest.spyOn(BinanceMcpClient.prototype, 'callTool').mockImplementation(async function (this: BinanceMcpClient, name: string, args?: Record<string, unknown>) {
    if (name === 'get_futures_account') throw new Error('Futures permission denied');
    return originalCallTool.call(this, name, args);
  });
  try {
    const snapshot = await fetchLiveBinanceSnapshot(userId);
    expect(snapshot).toMatchObject({
      broker: 'binance', currency: 'USDT', totalAssets: 1000, availableCash: 750,
      positions: [{ symbol: 'BTCUSDT', quantity: 0.01, currentPrice: 20000, marketValue: 200 }],
    });
  } finally {
    spy.mockRestore();
  }
});

it('allows spot trade scopes while strictly blocking withdraw, transfer, margin, and futures scopes', () => {
  expect(filterBinanceOAuthScopes([
    'read:account', 'read:market', 'trade', 'spot:trade', 'trade:spot',
    'withdraw', 'wallet:withdraw', 'transfer', 'internal_transfer',
    'margin', 'margin:trade', 'futures', 'futures:trade',
  ])).toEqual(['read:account', 'read:market', 'trade', 'spot:trade', 'trade:spot']);
});

it('routes Binance cancelOrder and getOrderDetail through Binance MCP when symbol is provided and validates missing symbol', async () => {
  bind();
  const adapter = new BinanceAdapter();
  const missingSymbol = await adapter.cancelOrder({ id: userId } as User, 'bn-order-99');
  expect(missingSymbol).toMatchObject({ success: false, failureMessage: expect.stringContaining('symbol') });
  await expect(adapter.getOrderDetail(userId, 'bn-order-99')).rejects.toThrow('symbol');

  const cancelled = await adapter.cancelOrder({ id: userId } as User, 'bn-order-99', { symbol: 'BTC-USD', market: 'btc' });
  expect(cancelled).toMatchObject({ success: true, mode: 'A', brokerOrderId: 'bn-order-99', orderStatus: 'cancelled' });
  const cancelCall = requests.find(item => item.body.method === 'tools/call' && item.body.params?.name === 'spot_cancel_order');
  expect(cancelCall?.body.params?.arguments).toEqual({ symbol: 'BTCUSDT', orderId: 'bn-order-99' });

  const detail = await adapter.getOrderDetail(userId, 'bn-order-99', { symbol: 'BTC-USD', market: 'btc' });
  expect(detail).toEqual({ orderId: 'bn-order-99', status: 'partial_filled', executedPrice: 60000, filledQuantity: 0.005 });
  const detailCall = requests.find(item => item.body.method === 'tools/call' && item.body.params?.name === 'spot_get_order');
  expect(detailCall?.body.params?.arguments).toEqual({ symbol: 'BTCUSDT', orderId: 'bn-order-99' });

  expect(await adapter.orderDetail('bn-order-99', userId, { symbol: 'BTCUSDT' })).toEqual(detail);
});
