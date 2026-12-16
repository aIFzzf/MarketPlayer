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
import { LongbridgeOAuthCredentials, ensureLongbridgeOAuth, startLongbridgeOAuth, completeLongbridgeOAuth } from '../src/services/longbridge/oauth';
import { getLongbridgeContext, resetLongbridgeContext } from '../src/services/longbridge/connection';
import { fetchLiveLongbridgeSnapshot } from '../src/services/longbridge/position';
import { LongbridgeMcpClient, LongbridgeMcpContext } from '../src/services/longbridge/mcp-client';

jest.mock('../src/config', () => ({ config: { PUBLIC_BASE_URL: 'http://localhost', JWT_SECRET: 'test-secret', COLD_START_MODE: false,
  ENCRYPTION_KEY: '11'.repeat(32), ENCRYPTION_IV: '22'.repeat(16), LONGBRIDGE_ORDER_MODE: 'B' } }));
jest.mock('../src/db/queries', () => ({ getUserById: jest.fn(), getBrokerAccount: jest.fn(), upsertBrokerAccount: jest.fn(),
  replaceBrokerCredentials: jest.fn(), deactivateBrokerAccount: jest.fn() }));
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
let verifier: string | undefined, balanceToken: string | undefined;
app.get('/.well-known/oauth-authorization-server', (_req, res) => res.json({
  authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token', registration_endpoint: origin + '/register',
  revocation_endpoint: origin + '/revoke', scopes_supported: ['read:account', 'read:market'], code_challenge_methods_supported: ['S256'],
}));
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
  else if (method === 'tools/list') result = params.cursor ? { tools: ['quote', 'submit_order', 'cancel_order', 'today_orders', 'order_detail'].map(name => ({ name })) } : { tools: [{ name: 'account_balance' }, { name: 'stock_positions' }], nextCursor: 'page-2' };
  else if (method === 'tools/call') {
    let data: any;
    if (params.name === 'account_balance') {
      balanceToken = req.headers.authorization;
      data = [{ currency: 'USD', total_cash: '750', net_assets: '1000', cash_infos: [{ currency: 'USD', available_cash: '750' }] }];
    } else if (params.name === 'stock_positions') data = { list: [{ stock_info: [{ symbol: 'AAPL.US', quantity: '10', cost_price: '20', currency: 'USD' }] }] };
    else if (params.name === 'submit_order') data = params.arguments.execute ? { order_id: 'order-1' } : { confirmation_code: 'official-code' };
    else if (params.name === 'cancel_order') data = {};
    else if (params.name === 'today_orders') data = { orders: [{ order_id: 'order-1', symbol: 'AAPL.US', status: 'PartialFilled' }] };
    else if (params.name === 'order_detail') data = { order_id: params.arguments.order_id, status: 'PartialFilled', executed_quantity: '3', executed_price: '101.5' };
    else data = [{ symbol: 'AAPL.US', last_done: '25' }];
    result = { ...(toolsError ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(data) }] };
  }
  const message = { jsonrpc: '2.0', id, ...(rpcError ? { error: { code: -32000, message: 'SECRET' } } : { result }) };
  if (sse) res.type('text/event-stream').send('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} }) + '\n\nevent: message\ndata: ' + JSON.stringify(message) + '\n\n');
  else res.json(message);
});
const server = createServer(app);
function oauth(overrides: Partial<LongbridgeOAuthCredentials> = {}): LongbridgeOAuthCredentials {
  return { authType: 'oauth_mcp', region: 'global', mcpUrl: origin + '/mcp', clientId: 'dynamic-public-client', accessToken: 'old-token',
    refreshToken: 'old-refresh', expiresAt: Date.now() + 3600000, orderMode: 'B', ...overrides };
}
function bind(credentials = oauth()) {
  const account = { id: userId, userId, broker: 'longbridge', isActive: true, encryptedCredentials: encrypt(JSON.stringify(credentials)) } as BrokerAccount;
  accounts.set(userId, account); return account;
}
async function request(path: string, options: RequestInit = {}) { return fetch(origin + '/api/account' + path, { redirect: 'manual', ...options }); }
async function start(region = 'global') {
  const response = await request('/broker/longbridge/oauth/start', { method: 'POST', headers: { Authorization: 'Bearer ' + jwt.sign({ userId }, config.JWT_SECRET), 'Content-Type': 'application/json' }, body: JSON.stringify({ region }) });
  expect(response.status).toBe(200);
  return { url: new URL((await response.json() as any).authorizeUrl), cookie: response.headers.get('set-cookie')!.split(';')[0] };
}
beforeAll(async () => {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(config, { PUBLIC_BASE_URL: origin, LONGBRIDGE_MCP_GLOBAL_URL: origin + '/mcp', LONGBRIDGE_MCP_CN_URL: origin + '/mcp' });
});
afterAll(async () => { resetLongbridgeContext(); await new Promise<void>(resolve => server.close(() => resolve())); });
beforeEach(() => {
  jest.clearAllMocks(); resetLongbridgeContext(); requests.length = 0; accounts.clear();
  refreshFails = sse = rpcError = toolsError = expireSessionOnce = false; verifier = balanceToken = undefined;
  jest.mocked(db.getUserById).mockResolvedValue({ id: userId, isActive: true } as any);
  jest.mocked(db.getBrokerAccount).mockImplementation(async id => accounts.get(id) ?? null);
  jest.mocked(db.upsertBrokerAccount).mockImplementation(async (id, _broker, encryptedCredentials) => {
    const account = { id, userId: id, isActive: true, encryptedCredentials } as BrokerAccount; accounts.set(id, account); return account;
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
  expect((await request('/broker/longbridge/oauth/start', { method: 'POST' })).status).toBe(401);
  const callback = await request('/broker/longbridge/oauth/callback?state=bad&code=code');
  expect(callback.status).toBe(302); expect(callback.headers.get('location')).toContain('longbridge_oauth=error');
  expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
});
it('discovers metadata, registers a public client, validates PKCE S256 and encrypts a one-use callback binding', async () => {
  const { url, cookie } = await start();
  const registration = requests.find(item => item.path === '/register')!;
  expect(registration.body).toMatchObject({ token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'], redirect_uris: [origin + '/api/account/broker/longbridge/oauth/callback'] });
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.searchParams.get('scope')).toBe('read:account read:market');
  const callbackPath = '/broker/longbridge/oauth/callback?' + new URLSearchParams({ state: url.searchParams.get('state')!, code: 'once-code' });
  const callback = await request(callbackPath, { headers: { Cookie: cookie } });
  expect(callback.headers.get('location')).toBe('/dashboard/trade.html?longbridge_oauth=success');
  expect(createHash('sha256').update(verifier!).digest('base64url')).toBe(url.searchParams.get('code_challenge'));
  expect(verifier).toMatch(/^[\w-]{43}$/);
  expect(requests.find(item => item.path === '/token')!.body).toMatchObject({ grant_type: 'authorization_code', client_id: 'dynamic-public-client', code: 'once-code' });
  const stored = accounts.get(userId)!.encryptedCredentials;
  expect(stored).not.toContain('access-secret');
  expect(JSON.parse(decrypt(stored))).toMatchObject({ authType: 'oauth_mcp', region: 'global', clientId: 'dynamic-public-client', accessToken: 'access-secret', refreshToken: 'refresh-secret', orderMode: 'B' });
  expect((await request(callbackPath, { headers: { Cookie: cookie } })).headers.get('location')).toContain('longbridge_oauth=error');
  await start(); expect(requests.filter(item => item.path === '/register')).toHaveLength(1);
});
it('isolates region registration and fails closed on denied, mismatched-browser and expired state', async () => {
  const cn = await start('cn'); expect(cn.url.searchParams.get('client_id')).toBe('dynamic-public-client');
  expect(requests.filter(item => item.path === '/register')).toHaveLength(1);
  const mismatch = await request('/broker/longbridge/oauth/callback?state=' + cn.url.searchParams.get('state') + '&code=test');
  expect(mismatch.headers.get('location')).toContain('error');
  const denied = await start();
  expect((await request('/broker/longbridge/oauth/callback?state=' + denied.url.searchParams.get('state') + '&error=access_denied', { headers: { Cookie: denied.cookie } })).headers.get('location')).toContain('error');
  const flow = await startLongbridgeOAuth(userId, 'global', 'browser');
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 601000);
  try { await expect(completeLongbridgeOAuth(new URL(flow.authorizeUrl).searchParams.get('state')!, 'code', 'browser')).rejects.toThrow(); }
  finally { now.mockRestore(); }
  expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
});
it('stores pending flows in Redis with 10 minute TTL and consumes them atomically', async () => {
  const memory = new Map<string, string>();
  jest.mocked(redisClient.setEx).mockImplementation(async (...args: any[]) => { const [key, _ttl, value] = args; memory.set(key, value); return 'OK'; });
  jest.mocked(redisClient.getDel).mockImplementation(async (...args: any[]) => { const key = args[0]; const value = memory.get(key) ?? null; memory.delete(key); return value; });
  const flow = await startLongbridgeOAuth(userId, 'cn', 'browser');
  const state = new URL(flow.authorizeUrl).searchParams.get('state')!;
  expect(redisClient.setEx).toHaveBeenCalledWith('longbridge:oauth:state:' + state, 600, expect.any(String));
  await completeLongbridgeOAuth(state, 'code', 'browser');
  await expect(completeLongbridgeOAuth(state, 'code', 'browser')).rejects.toThrow();
});
it.each([61000, 0, -1000])('renews tokens near expiry (%d ms), rotates refresh tokens and deduplicates concurrent renewal', async remaining => {
  const credentials = oauth({ expiresAt: Date.now() + remaining }); bind(credentials);
  const results = await Promise.all([ensureLongbridgeOAuth(userId, credentials), ensureLongbridgeOAuth(userId, credentials)]);
  expect(requests.filter(item => item.path === '/token')).toHaveLength(remaining > 60000 ? 0 : 1);
  expect(results[0].accessToken).toBe(remaining > 60000 ? 'old-token' : 'renewed-token');
  if (remaining <= 60000) expect(JSON.parse(decrypt(accounts.get(userId)!.encryptedCredentials)).refreshToken).toBe('rotated-refresh');
});
it('reports reauthorization without exposing token errors and keeps failed OAuth accounts away from SDK/env credentials', async () => {
  bind(oauth({ expiresAt: 0 })); refreshFails = true;
  const response = await request('/broker/longbridge', { headers: { Authorization: 'Bearer ' + jwt.sign({ userId }, config.JWT_SECRET) } });
  const body: any = await response.json();
  expect(body).toMatchObject({ connected: false, authType: 'oauth_mcp', oauthNeedsReauth: true, maskedAppKey: null });
  expect(JSON.stringify(body)).not.toMatch(/SECRET|old-token|old-refresh/);
  await expect(getLongbridgeContext(userId)).rejects.toThrow('requires login');
});
it('cannot restore a removed binding during refresh', async () => {
  const credentials = oauth({ expiresAt: 0 }); bind(credentials);
  jest.mocked(db.replaceBrokerCredentials).mockImplementationOnce(async () => { accounts.clear(); return false; });
  await expect(ensureLongbridgeOAuth(userId, credentials)).rejects.toThrow('binding changed');
  expect(accounts.size).toBe(0); expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
});
it.each([false, true])('maps official MCP portfolio and quote tool responses into AccountSnapshot (SSE=%s)', async streaming => {
  sse = streaming; bind();
  const snapshot = await fetchLiveLongbridgeSnapshot(userId);
  expect(snapshot).toMatchObject({ broker: 'longbridge', totalAssets: 1000, availableCash: 750, totalPositionPct: 25,
    positions: [{ symbol: 'AAPL.US', quantity: 10, costPrice: 20, currentPrice: 25, marketValue: 250, unrealizedPnl: 50, positionPct: 25 }] });
  expect(balanceToken).toBe('Bearer old-token');
  expect(requests.filter(item => item.path === '/mcp' && item.body.method === 'initialize')).toHaveLength(1);
  expect(requests.find(item => item.body.method === 'tools/call')!.headers).toMatchObject({ 'mcp-session-id': 'test-session', 'mcp-protocol-version': '2025-03-26' });
});
it('uses refreshed Bearer credentials when loading positions', async () => {
  bind(oauth({ expiresAt: 0 })); await fetchLiveLongbridgeSnapshot(userId); expect(balanceToken).toBe('Bearer renewed-token');
});
it('rejects JSON-RPC and tool failures without leaking server details', async () => {
  rpcError = true;
  await expect(new LongbridgeMcpClient(origin + '/mcp', 'token').callTool('account_balance')).rejects.toThrow('Unable to initialize');
  rpcError = false; toolsError = true;
  await expect(new LongbridgeMcpClient(origin + '/mcp', 'token').callTool('account_balance')).rejects.toThrow('account tool failed');
});
it('revokes both OAuth tokens on disconnect and removes the binding', async () => {
  bind();
  const response = await request('/broker/longbridge', { method: 'DELETE', headers: { Authorization: 'Bearer ' + jwt.sign({ userId }, config.JWT_SECRET) } });
  expect(response.status).toBe(200); expect(accounts.has(userId)).toBe(false);
  expect(requests.filter(item => item.path === '/revoke').map(item => item.body.token_type_hint).sort()).toEqual(['access_token', 'refresh_token']);
});

it('reconnects automatically when the MCP server expires an idle session', async () => {
  const client = new LongbridgeMcpClient(origin + '/mcp', 'token');
  await client.callTool('account_balance'); expireSessionOnce = true;
  expect(await client.callTool('stock_positions')).toMatchObject({ list: [{ stock_info: [{ symbol: 'AAPL.US' }] }] });
  expect(requests.filter(item => item.body.method === 'initialize')).toHaveLength(2);
});

it('rejects unconfirmed OAuth submissions and caller-created confirmation codes before any network request', async () => {
  const context = new LongbridgeMcpContext(origin + '/mcp', 'token', userId);
  const terms = { symbol: 'AAPL.US', side: 'Buy' as const, orderType: 'LO' as const, quantity: 10, price: 100 };
  await expect(context.submitOrder(terms)).rejects.toThrow('confirmationCode');
  await expect(context.submitOrder(terms, { confirmed: true, preview: {
    confirmationCode: 'forged', broker: 'longbridge', symbol: 'AAPL.US', direction: 'buy',
    normalizedQuantity: 10, price: 100, expiresAt: new Date(Date.now() + 60000).toISOString(),
  } as never })).rejects.toThrow('single-use');
  expect(requests).toHaveLength(0);
});

it('cancels and queries OAuth orders through the official MCP tools', async () => {
  bind();
  const context = await getLongbridgeContext(userId);
  await context.cancelOrder('order-1');
  expect(await context.todayOrders({ symbol: 'AAPL.US' })).toEqual([{ order_id: 'order-1', symbol: 'AAPL.US', status: 'PartialFilled' }]);
  expect(await context.orderDetail('order-1')).toEqual({ orderId: 'order-1', status: 'partial_filled', filledQuantity: 3, executedPrice: 101.5 });
  expect(requests.filter(item => item.body.method === 'tools/call').map(item => item.body.params)).toEqual([
    { name: 'cancel_order', arguments: { order_id: 'order-1' } },
    { name: 'today_orders', arguments: { symbol: 'AAPL.US' } },
    { name: 'order_detail', arguments: { order_id: 'order-1' } },
  ]);
});

it.each([['Filled', 'filled'], ['5', 'filled'], ['PendingCancel', 'submitted'], ['PartialWithdrawal', 'cancelled'],
  ['Rejected', 'failed'], ['Expired', 'cancelled']])('normalizes OAuth order status %s', async (status, expected) => {
  jest.spyOn(LongbridgeMcpClient.prototype, 'callTool').mockResolvedValueOnce({ order_id: 'order-1', status, executed_quantity: '2' });
  try {
    expect(await new LongbridgeMcpContext(origin + '/mcp', 'token').orderDetail('order-1')).toMatchObject({ status: expected, filledQuantity: 2 });
  } finally { jest.restoreAllMocks(); }
});

it.each(['submit_order', 'cancel_order'])('never replays %s after an expired session', async name => {
  const client = new LongbridgeMcpClient(origin + '/mcp', 'token');
  await client.callTool('account_balance'); expireSessionOnce = true;
  await expect(client.callTool(name, { order_id: 'order-1', execute: 'official-code' })).rejects.toThrow();
  expect(requests.filter(item => item.body.params?.name === name)).toHaveLength(1);
});

it('keeps an existing binding when callback token exchange fails', async () => {
  const account = bind(), previous = account.encryptedCredentials;
  const flow = await start();
  const response = await request('/broker/longbridge/oauth/callback?' + new URLSearchParams({ state: flow.url.searchParams.get('state')!, code: 'bad-code' }), { headers: { Cookie: flow.cookie } });
  expect(response.headers.get('location')).toContain('longbridge_oauth=error');
  expect(accounts.get(userId)!.encryptedCredentials).toBe(previous); expect(db.upsertBrokerAccount).not.toHaveBeenCalled();
});
it('disconnects even when encrypted credentials can no longer be decoded for revocation', async () => {
  bind().encryptedCredentials = 'corrupted';
  const response = await request('/broker/longbridge', { method: 'DELETE', headers: { Authorization: 'Bearer ' + jwt.sign({ userId }, config.JWT_SECRET) } });
  expect(response.status).toBe(200); expect(accounts.size).toBe(0);
});

it('registers a separate public client for a different callback URL', async () => {
  await startLongbridgeOAuth(userId, 'global', 'browser');
  const before = requests.filter(item => item.path === '/register').length;
  Object.assign(config, { LONGBRIDGE_OAUTH_CALLBACK_URL: origin + '/another/callback' });
  try {
    const flow = await startLongbridgeOAuth(userId, 'global', 'browser');
    expect(new URL(flow.authorizeUrl).searchParams.get('redirect_uri')).toBe(origin + '/another/callback');
    expect(requests.filter(item => item.path === '/register')).toHaveLength(before + 1);
  } finally { delete (config as any).LONGBRIDGE_OAUTH_CALLBACK_URL; }
});

it.each([
  { label: 'single balance object', payload: { currency: 'HKD', total_cash: '500', net_assets: '1200', cash_infos: { currency: 'HKD', available_cash: '500' } }, expected: { currency: 'HKD', netAssets: 1200, cashInfos: [{ currency: 'HKD', availableCash: 500, totalCash: undefined }] } },
  { label: 'nested data.balances envelope', payload: { data: { balances: [{ currency: 'USD', total_cash: '750', net_assets: '1000', cash_infos: [{ currency: 'USD', available_cash: '750' }] }] } }, expected: { currency: 'USD', netAssets: 1000, cashInfos: [{ currency: 'USD', availableCash: 750, totalCash: undefined }] } },
  { label: 'single balance without cash_infos', payload: { currency: 'USD', total_cash: '400', net_assets: '1000' }, expected: { currency: 'USD', netAssets: 1000, totalCash: 400, cashInfos: [] } },
])('parses Longbridge MCP account_balance from $label', async ({ payload, expected }) => {
  const spy = jest.spyOn(LongbridgeMcpClient.prototype, 'callTool').mockResolvedValueOnce(payload);
  try {
    const [balance] = await new LongbridgeMcpContext(origin + '/mcp', 'token').accountBalance();
    expect(balance).toMatchObject(expected);
  } finally { spy.mockRestore(); }
});

it('parses Longbridge MCP quote responses wrapped in an object envelope or single record', async () => {
  const spy = jest.spyOn(LongbridgeMcpClient.prototype, 'callTool')
    .mockResolvedValueOnce({ quotes: [{ symbol: 'AAPL.US', last_done: '25.5' }] })
    .mockResolvedValueOnce({ symbol: 'TSLA.US', last_done: '310' });
  try {
    const context = new LongbridgeMcpContext(origin + '/mcp', 'token');
    expect(await context.quotes(['AAPL.US'])).toMatchObject([{ symbol: 'AAPL.US', price: 25.5 }]);
    expect(await context.quotes(['TSLA.US'])).toMatchObject([{ symbol: 'TSLA.US', price: 310 }]);
  } finally { spy.mockRestore(); }
});
