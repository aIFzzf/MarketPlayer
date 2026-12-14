import express from 'express';
import { createServer } from 'http';
import { once } from 'events';
import { AddressInfo } from 'net';
import { createHash } from 'crypto';
import jwt from 'jsonwebtoken';
import accountRoutes from '../src/api/routes/account';
import { config } from '../src/config';
import * as db from '../src/db/queries';
import { redisClient } from '../src/db/redis';
import { decrypt, encrypt } from '../src/utils/encryption';
import { BrokerAccount } from '../src/models/user';
import { FutuOAuthCredentials, ensureFutuOAuth, startFutuOAuth, completeFutuOAuth } from '../src/services/futu/oauth';
import { getFutuConnection } from '../src/services/futu/connection';
import { readFileSync } from 'fs';
import path from 'path';
import { fetchLiveFutuSnapshot } from '../src/services/futu/position';
import { FutuMcpClient } from '../src/services/futu/mcp-client';
import { FutuAdapter } from '../src/services/futu/adapter';
import { User } from '../src/models/user';

jest.mock('../src/config', () => ({ config: { PUBLIC_BASE_URL: 'http://localhost', JWT_SECRET: 'test-secret', COLD_START_MODE: false,
  ENCRYPTION_KEY: '11'.repeat(32), ENCRYPTION_IV: '22'.repeat(16), FUTU_ORDER_MODE: 'B' } }));
jest.mock('../src/db/queries', () => ({ getUserById: jest.fn(), getBrokerAccount: jest.fn(), upsertBrokerAccount: jest.fn(),
  replaceBrokerCredentials: jest.fn(), deactivateBrokerAccount: jest.fn(), getManualPositions: jest.fn() }));
jest.mock('../src/db/redis', () => ({ redisClient: { get: jest.fn(), getDel: jest.fn(), setEx: jest.fn(), del: jest.fn() } }));
jest.mock('../src/services/sl-tp/engine', () => ({ slTpEngine: { disconnectUserOrderUpdates: jest.fn(async () => {}) } }));
jest.mock('../src/services/longbridge/quote', () => ({ hasLongbridgeCredentials: () => false, resetLongbridgeQuoteContext: jest.fn(async () => {}), quote: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const userId = '00000000-0000-4000-8000-000000000001';
const accounts = new Map<string, BrokerAccount>();
const app = express();
app.use(express.json()); app.use(express.urlencoded({ extended: false }));
app.use('/api/account', accountRoutes);
const requests: { path: string; body: any; headers: any }[] = [];
let origin: string, refreshFails = false, sse = false, rpcError = false, toolsError = false;
let expireSessionOnce = false;
let holdings: any[];
const defaultHoldings = () => [{ code: 'US.AAPL', qty: '10', cost_price: '20', nominal_price: '25', market_val: '250', unrealized_pl: '50', currency: 'USD' }];
let verifier: string | undefined, balanceToken: string | undefined;
app.get('/.well-known/oauth-authorization-server', (req, res) => {
  requests.push({ path: req.path, body: {}, headers: req.headers });
  res.json({
  authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token', registration_endpoint: origin + '/register',
  revocation_endpoint: origin + '/revoke', scopes_supported: ['quote:read', 'trade:read', 'trade:write', 'accid:*'], code_challenge_methods_supported: ['S256'],
}); });
app.post('/register', (req, res) => { requests.push({ path: '/register', body: req.body, headers: req.headers }); res.status(201).json({ client_id: 'dynamic-public-client' }); });
app.post('/token', (req, res) => {
  requests.push({ path: '/token', body: req.body, headers: req.headers });
  if (req.body.code === 'bad-code' || (req.body.grant_type === 'refresh_token' && refreshFails)) { res.status(400).json({ error: 'invalid_grant', error_description: 'SECRET' }); return; }
  verifier = req.body.code_verifier;
  res.json({ access_token: req.body.grant_type === 'refresh_token' ? 'renewed-token' : 'access-secret',
    refresh_token: req.body.grant_type === 'refresh_token' ? 'rotated-refresh' : 'refresh-secret', token_type: 'Bearer', expires_in: 3600 });
});
app.post('/revoke', (req, res) => { requests.push({ path: '/revoke', body: req.body, headers: req.headers }); res.sendStatus(200); });
app.post('/mcp', (req, res) => {
  requests.push({ path: '/mcp', body: req.body, headers: req.headers });
  const { id, method, params } = req.body;
  if (method === 'tools/call' && expireSessionOnce) { expireSessionOnce = false; res.sendStatus(404); return; }
  let result: any;
  if (method === 'initialize') { res.set('Mcp-Session-Id', 'test-session'); result = { protocolVersion: '2025-03-26', capabilities: {} }; }
  else if (method === 'notifications/initialized') { res.sendStatus(202); return; }
  else if (method === 'tools/list') result = params.cursor
    ? { tools: [{ name: 'account_positions' }, { name: 'trading_order_cancel' }, { name: 'account_orders_detail' }] }
    : { tools: [{ name: 'account_authorized_trd_accs' }, { name: 'account_funds' }], nextCursor: 'page-2' };
  else if (method === 'tools/call') {
    let data: any;
    if (params.name === 'account_funds') {
      balanceToken = req.headers.authorization;
      data = { currency: params.arguments.currency, total_assets: params.arguments.currency === 'HKD' ? '7800' : '1000', cash: '800', available_funds: '750' };
    } else if (params.name === 'account_positions') data = { positions: holdings };
    else if (params.name === 'trading_order_cancel') data = { order_id: params.arguments.order_id, status: 'CANCELLED_ALL' };
    else if (params.name === 'account_orders_detail') data = { orders: [{ order_id: params.arguments.order_ids?.[0] ?? 'futu-1', status: 'FILLED_ALL', dealt_qty: '10', dealt_avg_price: '125.5' }] };
    else data = { accounts: [{ acc_id: '90071992547409931' }] };
    result = { ...(toolsError ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(data) }] };
  }
  const message = { jsonrpc: '2.0', id, ...(rpcError ? { error: { code: -32000, message: 'SECRET' } } : { result }) };
  if (sse) res.type('text/event-stream').send('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} }) + '\n\nevent: message\ndata: ' + JSON.stringify(message) + '\n\n');
  else res.json(message);
});
const server = createServer(app);
function oauth(overrides: Partial<FutuOAuthCredentials> = {}): FutuOAuthCredentials {
  return { authType: 'oauth_mcp', mcpUrl: origin + '/mcp', clientId: 'dynamic-public-client', accessToken: 'old-token',
    refreshToken: 'old-refresh', expiresAt: Date.now() + 3600000, orderMode: 'B', ...overrides };
}
function bind(credentials = oauth()) {
  const account = { id: userId, userId, broker: 'futu', isActive: true, encryptedCredentials: encrypt(JSON.stringify(credentials)) } as BrokerAccount;
  accounts.set(userId, account); return account;
}
async function request(path: string, options: RequestInit = {}) { return fetch(origin + '/api/account' + path, { redirect: 'manual', ...options }); }
async function start() {
  const response = await request('/broker/futu/oauth/start', { method: 'POST', headers: { Authorization: 'Bearer ' + jwt.sign({ userId }, config.JWT_SECRET), 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('set-cookie')).toMatch(/mp_futu_oauth=[\w-]{43};.*HttpOnly; SameSite=Lax/);
  return { url: new URL((await response.json() as any).authorizeUrl), cookie: response.headers.get('set-cookie')!.split(';')[0] };
}
beforeAll(async () => {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(config, { PUBLIC_BASE_URL: origin, FUTU_MCP_URL: origin + '/mcp' });
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
beforeEach(() => {
  jest.clearAllMocks(); requests.length = 0; accounts.clear(); holdings = defaultHoldings();
  refreshFails = sse = rpcError = toolsError = expireSessionOnce = false; verifier = balanceToken = undefined;
  jest.mocked(db.getUserById).mockResolvedValue({ id: userId, isActive: true, riskPreference: 'balanced' } as any);
  jest.mocked(db.getBrokerAccount).mockImplementation(async (id, broker) => broker === 'futu' ? accounts.get(id) ?? null : null);
  jest.mocked(db.upsertBrokerAccount).mockImplementation(async (id, _broker, encryptedCredentials) => {
    const account = { id, userId: id, broker: _broker, isActive: true, encryptedCredentials } as BrokerAccount; accounts.set(id, account); return account;
  });
  jest.mocked(db.replaceBrokerCredentials).mockImplementation(async (id, _broker, old, next) => {
    const account = accounts.get(id); if (!account || account.encryptedCredentials !== old) return false;
    account.encryptedCredentials = next; return true;
  });
  jest.mocked(db.deactivateBrokerAccount).mockImplementation(async id => { accounts.delete(id); });
  jest.mocked(redisClient.get).mockResolvedValue(null);
  jest.mocked(redisClient.getDel).mockResolvedValue(null);
  jest.mocked(redisClient.setEx).mockRejectedValue(new Error('offline'));
});

it('protects start and leaves the callback reachable without a Bearer token', async () => {
  expect((await request('/broker/futu/oauth/start', { method: 'POST' })).status).toBe(401);
  const callback = await request('/broker/futu/oauth/callback?state=bad&code=code');
  expect(callback.status).toBe(302); expect(callback.headers.get('location')).toContain('futu_oauth=error');
  expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
});
it('discovers metadata, registers a public client, validates PKCE S256 and encrypts a one-use callback binding', async () => {
  const { url, cookie } = await start();
  expect(url.origin + url.pathname).toBe(origin + '/authorize');
  expect(url.searchParams.get('response_type')).toBe('code');
  expect(url.searchParams.get('client_id')).toBe('dynamic-public-client');
  expect(url.searchParams.get('redirect_uri')).toBe(origin + '/api/account/broker/futu/oauth/callback');
  expect(url.searchParams.get('resource')).toBe(origin + '/mcp');
  const registration = requests.find(item => item.path === '/register')!;
  expect(requests.some(item => item.path === '/.well-known/oauth-authorization-server')).toBe(true);
  expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
  expect(registration.body).toMatchObject({ token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'], redirect_uris: [origin + '/api/account/broker/futu/oauth/callback'] });
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.searchParams.get('scope')).toBe('quote:read trade:read trade:write accid:*');
  const callbackPath = '/broker/futu/oauth/callback?' + new URLSearchParams({ state: url.searchParams.get('state')!, code: 'once-code' });
  const callback = await request(callbackPath, { headers: { Cookie: cookie } });
  expect(callback.headers.get('location')).toBe('/dashboard/trade.html?futu_oauth=success');
  expect(createHash('sha256').update(verifier!).digest('base64url')).toBe(url.searchParams.get('code_challenge'));
  expect(verifier).toMatch(/^[\w-]{43}$/);
  expect(requests.find(item => item.path === '/token')!.body).toMatchObject({ grant_type: 'authorization_code', client_id: 'dynamic-public-client', code: 'once-code' });
  const stored = accounts.get(userId)!.encryptedCredentials;
  expect(stored).not.toContain('access-secret');
  expect(db.upsertBrokerAccount).toHaveBeenCalledWith(userId, 'futu', stored);
  expect(JSON.parse(decrypt(stored))).toMatchObject({ authType: 'oauth_mcp', clientId: 'dynamic-public-client', accessToken: 'access-secret', refreshToken: 'refresh-secret', orderMode: 'B' });
  expect((await request(callbackPath, { headers: { Cookie: cookie } })).headers.get('location')).toContain('futu_oauth=error');
  await start(); expect(requests.filter(item => item.path === '/register')).toHaveLength(1);
});
it('fails closed on denied, mismatched-browser and expired state', async () => {
  const flowWithoutCookie = await start();
  const mismatch = await request('/broker/futu/oauth/callback?state=' + flowWithoutCookie.url.searchParams.get('state') + '&code=test');
  expect(mismatch.headers.get('location')).toContain('error');
  const denied = await start();
  expect((await request('/broker/futu/oauth/callback?state=' + denied.url.searchParams.get('state') + '&error=access_denied', { headers: { Cookie: denied.cookie } })).headers.get('location')).toContain('error');
  const flow = await startFutuOAuth(userId, 'browser');
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 601000);
  try { await expect(completeFutuOAuth(new URL(flow.authorizeUrl).searchParams.get('state')!, 'code', 'browser')).rejects.toThrow(); }
  finally { now.mockRestore(); }
  expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
});
it('stores pending flows in Redis with 10 minute TTL and consumes them atomically', async () => {
  const memory = new Map<string, string>();
  jest.mocked(redisClient.setEx).mockImplementation(async (...args: any[]) => { const [key, _ttl, value] = args; memory.set(key, value); return 'OK'; });
  jest.mocked(redisClient.getDel).mockImplementation(async (...args: any[]) => { const key = args[0]; const value = memory.get(key) ?? null; memory.delete(key); return value; });
  const flow = await startFutuOAuth(userId, 'browser');
  const state = new URL(flow.authorizeUrl).searchParams.get('state')!;
  expect(redisClient.setEx).toHaveBeenCalledWith('futu:oauth:state:' + state, 600, expect.any(String));
  await completeFutuOAuth(state, 'code', 'browser');
  await expect(completeFutuOAuth(state, 'code', 'browser')).rejects.toThrow();
});
it.each([61000, 0, -1000])('renews tokens near expiry (%d ms), rotates refresh tokens and deduplicates concurrent renewal', async remaining => {
  const credentials = oauth({ expiresAt: Date.now() + remaining }); bind(credentials);
  const results = await Promise.all([ensureFutuOAuth(userId, credentials), ensureFutuOAuth(userId, credentials)]);
  expect(requests.filter(item => item.path === '/token')).toHaveLength(remaining > 60000 ? 0 : 1);
  expect(results[0].accessToken).toBe(remaining > 60000 ? 'old-token' : 'renewed-token');
  if (remaining <= 60000) expect(JSON.parse(decrypt(accounts.get(userId)!.encryptedCredentials)).refreshToken).toBe('rotated-refresh');
});
it('reports reauthorization without exposing token errors and keeps failed OAuth accounts away from SDK/env credentials', async () => {
  bind(oauth({ expiresAt: 0 })); refreshFails = true;
  const response = await request('/broker/futu', { headers: { Authorization: 'Bearer ' + jwt.sign({ userId }, config.JWT_SECRET) } });
  const body: any = await response.json();
  expect(body).toMatchObject({ connected: false, authType: 'oauth_mcp', oauthNeedsReauth: true });
  expect(JSON.stringify(body)).not.toMatch(/SECRET|old-token|old-refresh/);
  await expect(getFutuConnection(userId)).rejects.toThrow('portfolio access');
});
it('cannot restore a removed binding during refresh', async () => {
  const credentials = oauth({ expiresAt: 0 }); bind(credentials);
  jest.mocked(db.replaceBrokerCredentials).mockImplementationOnce(async () => { accounts.clear(); return false; });
  await expect(ensureFutuOAuth(userId, credentials)).rejects.toThrow('binding changed');
  expect(accounts.size).toBe(0); expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
});
it.each([false, true])('maps official MCP portfolio tool responses into AccountSnapshot (SSE=%s)', async streaming => {
  sse = streaming; bind();
  const snapshot = await fetchLiveFutuSnapshot(userId);
  expect(snapshot).toMatchObject({ broker: 'futu', totalAssets: 1000, availableCash: 750, totalPositionPct: 25,
    positions: [{ symbol: 'AAPL.US', quantity: 10, costPrice: 20, currentPrice: 25, marketValue: 250, unrealizedPnl: 50, positionPct: 25 }] });
  expect(balanceToken).toBe('Bearer old-token');
  expect(requests.filter(item => item.path === '/mcp' && item.body.method === 'initialize')).toHaveLength(1);
  expect(requests.find(item => item.body.method === 'tools/call')!.headers).toMatchObject({ 'mcp-session-id': 'test-session', 'mcp-protocol-version': '2025-03-26' });
});
it('uses refreshed Bearer credentials when loading positions', async () => {
  bind(oauth({ expiresAt: 0 })); await fetchLiveFutuSnapshot(userId); expect(balanceToken).toBe('Bearer renewed-token');
});
it('rejects JSON-RPC and tool failures without leaking server details', async () => {
  rpcError = true;
  await expect(new FutuMcpClient(origin + '/mcp', 'token').callTool('account_funds')).rejects.toThrow('Unable to initialize');
  rpcError = false; toolsError = true;
  await expect(new FutuMcpClient(origin + '/mcp', 'token').callTool('account_funds')).rejects.toThrow('account tool failed');
});
it('revokes both OAuth tokens on disconnect and removes the binding', async () => {
  bind();
  const response = await request('/broker/futu', { method: 'DELETE', headers: { Authorization: 'Bearer ' + jwt.sign({ userId }, config.JWT_SECRET) } });
  expect(response.status).toBe(200); expect(accounts.has(userId)).toBe(false);
  expect(requests.filter(item => item.path === '/revoke').map(item => item.body.token_type_hint).sort()).toEqual(['access_token', 'refresh_token']);
});

it('reconnects automatically when the MCP server expires an idle session', async () => {
  const client = new FutuMcpClient(origin + '/mcp', 'token');
  await client.callTool('account_funds'); expireSessionOnce = true;
  expect(await client.callTool('account_positions')).toMatchObject({ positions: [{ code: 'US.AAPL' }] });
  expect(requests.filter(item => item.body.method === 'initialize')).toHaveLength(2);
});

it('keeps an existing binding when callback token exchange fails', async () => {
  const account = bind(), previous = account.encryptedCredentials;
  const flow = await start();
  const response = await request('/broker/futu/oauth/callback?' + new URLSearchParams({ state: flow.url.searchParams.get('state')!, code: 'bad-code' }), { headers: { Cookie: flow.cookie } });
  expect(response.headers.get('location')).toContain('futu_oauth=error');
  expect(accounts.get(userId)!.encryptedCredentials).toBe(previous); expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
});
it('disconnects even when encrypted credentials can no longer be decoded for revocation', async () => {
  bind().encryptedCredentials = 'corrupted';
  const response = await request('/broker/futu', { method: 'DELETE', headers: { Authorization: 'Bearer ' + jwt.sign({ userId }, config.JWT_SECRET) } });
  expect(response.status).toBe(200); expect(accounts.size).toBe(0);
});

it('registers a separate public client for a different callback URL', async () => {
  await startFutuOAuth(userId, 'browser');
  const before = requests.filter(item => item.path === '/register').length;
  Object.assign(config, { FUTU_OAUTH_CALLBACK_URL: origin + '/another/callback' });
  try {
    const flow = await startFutuOAuth(userId, 'browser');
    expect(new URL(flow.authorizeUrl).searchParams.get('redirect_uri')).toBe(origin + '/another/callback');
    expect(requests.filter(item => item.path === '/register')).toHaveLength(before + 1);
  } finally { delete (config as any).FUTU_OAUTH_CALLBACK_URL; }
});

it('adds Futu status to summary while preserving existing fields and isolating broker bindings', async () => {
  bind();
  jest.mocked(db.getManualPositions).mockResolvedValue([]);
  const response = await request('/summary', { headers: { Authorization: 'Bearer ' + jwt.sign({ userId }, config.JWT_SECRET) } });
  expect(response.status).toBe(200);
  const body: any = await response.json();
  expect(body).toMatchObject({ accountSnapshot: { broker: 'longbridge' }, manualPositions: [],
    brokerStatus: { connected: false }, futuStatus: { connected: true, authType: 'oauth_mcp', oauthNeedsReauth: false } });
  expect(body).toHaveProperty('riskLimits');
  expect(JSON.stringify(body)).not.toMatch(/old-token|old-refresh|dynamic-public-client/);
  await request('/broker/futu', { method: 'DELETE', headers: { Authorization: 'Bearer ' + jwt.sign({ userId }, config.JWT_SECRET) } });
  expect(db.deactivateBrokerAccount).toHaveBeenCalledWith(userId, 'futu');
});

it('maps mixed currency holdings using account NAV conversion and never uses buying power as cash', async () => {
  bind(); holdings = [{ code: 'HK.00700', qty: '10', cost_price: '78', nominal_price: '156', market_val: '1560', unrealized_pl: '780', currency: 'HKD' }];
  const snapshot = await fetchLiveFutuSnapshot(userId);
  expect(snapshot).toMatchObject({ totalAssets: 1000, availableCash: 750, totalPositionPct: 20 });
  expect(snapshot.unrealizedPnl).toBeCloseTo(100);
  expect(snapshot.positions[0]).toMatchObject({ symbol: '700.HK', market: 'hk', marketValue: 1560, positionPct: 20 });
  expect(requests.some(item => item.body.params?.arguments?.currency === 'HKD')).toBe(true);
});

it('routes the broker adapter through Futu OAuth and tolerates unavailable Redis', async () => {
  bind();
  const { getAccountSnapshot } = await import('../src/services/broker');
  expect(await getAccountSnapshot(userId, 'futu', true)).toMatchObject({ broker: 'futu', totalAssets: 1000 });
  expect(redisClient.setEx).toHaveBeenCalledWith('position:cache:' + userId + ':futu', 60, expect.any(String));
});

it('keeps Longbridge UI elements and wires Futu OAuth controls and callback feedback', () => {
  const html = readFileSync(path.join(__dirname, '../public/trade.html'), 'utf8');
  const js = readFileSync(path.join(__dirname, '../public/js/trade-app.js'), 'utf8');
  for (const id of ['broker-oauth-start', 'broker-oauth-region', 'broker-disconnect', 'broker-futu-oauth-start', 'broker-futu-disconnect', 'broker-futu-status']) {
    expect(html).toContain('id="' + id + '"'); expect(js).toContain("'" + id + "'");
  }
  expect(html).toContain('一键富途 OAuth 授权登录');
  expect(js).toContain('/api/account/broker/futu/oauth/start');
  expect(js).toContain("query.get('futu_oauth') === 'success'");
  expect(js).toContain("query.get('futu_oauth') === 'error'");
});

it('routes Futu OAuth MCP cancelOrder and getOrderDetail through Futu MCP instead of OpenD', async () => {
  bind();
  const adapter = new FutuAdapter();
  const cancelResult = await adapter.cancelOrder({ id: userId } as User, 'futu-order-42', { symbol: 'AAPL.US', market: 'us' });
  expect(cancelResult).toMatchObject({ success: true, mode: 'A', brokerOrderId: 'futu-order-42', orderStatus: 'cancelled' });
  const cancelCall = requests.find(item => item.body.method === 'tools/call' && item.body.params?.name === 'trading_order_cancel');
  expect(cancelCall?.body.params?.arguments).toEqual({ acc_id: '90071992547409931', order_id: 'futu-order-42', exchange: 'US' });
  expect(redisClient.del).toHaveBeenCalledWith('position:cache:' + userId + ':futu');

  const detail = await adapter.getOrderDetail(userId, 'futu-order-42', { symbol: 'AAPL.US', market: 'us' });
  expect(detail).toEqual({ orderId: 'futu-order-42', status: 'filled', executedPrice: 125.5, filledQuantity: 10 });
  const detailCall = requests.find(item => item.body.method === 'tools/call' && item.body.params?.name === 'account_orders_detail');
  expect(detailCall?.body.params?.arguments).toEqual({ acc_id: '90071992547409931', order_ids: ['futu-order-42'], exchange: 'US' });

  const detailViaAlias = await adapter.orderDetail('futu-order-42', userId, { symbol: 'AAPL.US' });
  expect(detailViaAlias).toEqual(detail);
});
