import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireTradingAuth, AuthPayload } from '../auth';
import * as db from '../../db/queries';
import { config } from '../../config';
import { getRiskLimits, User } from '../../models/user';
import { decrypt, encrypt } from '../../utils/encryption';
import { logger } from '../../utils/logger';
import { decryptLongbridgeCredentials, longbridgeCredentialsSchema, resetLongbridgeContext,
  testLongbridgeCredentials } from '../../services/longbridge/connection';
import { buildLongbridgeSnapshot, getLongbridgeSnapshot, invalidateLongbridgeCache } from '../../services/longbridge/position';
import { hasLongbridgeCredentials, quoteWithLongbridgeCredentials, resetLongbridgeQuoteContext } from '../../services/longbridge/quote';
import { normalizeSymbol } from '../../services/market-data/symbol';
import { startLongbridgeOAuth, completeLongbridgeOAuth, ensureLongbridgeOAuth, revokeLongbridgeOAuth, randomOAuthValue, longbridgeCallbackUrl } from '../../services/longbridge/oauth';
import { slTpEngine } from '../../services/sl-tp/engine';
import { startFutuOAuth, completeFutuOAuth, ensureFutuOAuth, revokeFutuOAuth,
  futuCallbackUrl, decryptFutuOAuthCredentials } from '../../services/futu/oauth';
import { invalidatePositionCache as invalidateFutuCache } from '../../services/futu/position';
import { closeFutuConnection } from '../../services/futu/connection';

import { startBinanceOAuth, completeBinanceOAuth, ensureBinanceOAuth, revokeBinanceOAuth,
  binanceCallbackUrl, binanceClientMetadataUrl, oauthCredentialsSchema as binanceCredentialsSchema } from '../../services/binance/oauth';
import { getAggregatedAccount } from '../../services/broker/aggregate';

const router = Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const userId = (res: Response): string => (res.locals.auth as AuthPayload).userId;
const endpoint = (handler: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction): void => { void handler(req, res).catch(next); };
const mask = (key: string): string => key.length > 4 ? `****${key.slice(-4)}` : '****';

const oauthCookie = 'mp_longbridge_oauth';
const oauthCookiePath = '/api/account/broker/longbridge/oauth';
const browserNonce = (req: Request) => req.headers.cookie?.split(';').map(value => value.trim())
  .find(value => value.startsWith(oauthCookie + '='))?.slice(oauthCookie.length + 1) ?? '';
// The browser callback cannot carry the application's Bearer token. State identifies
// the initiating user; an HttpOnly cookie binds it to the initiating browser.
router.get('/broker/longbridge/oauth/callback', endpoint(async (req, res) => {
  res.set('Referrer-Policy', 'no-referrer');
  let location = '/dashboard/trade.html?longbridge_oauth=error&reason=authorization_failed';
  try {
    const { state, code, error } = z.object({ state: z.string().max(128), code: z.string().max(8192).optional(), error: z.string().optional() }).parse(req.query);
    const id = await completeLongbridgeOAuth(state, code, browserNonce(req), Boolean(error));
    await clearAccountCaches(id);
    location = '/dashboard/trade.html?longbridge_oauth=success';
  } catch { logger.warn('Longbridge OAuth callback failed'); }
  res.clearCookie(oauthCookie, { path: oauthCookiePath });
  res.redirect(302, location);
}));
const futuOAuthCookie = 'mp_futu_oauth';
const futuOAuthCookiePath = '/api/account/broker/futu/oauth';
const futuBrowserNonce = (req: Request) => req.headers.cookie?.split(';').map(value => value.trim())
  .find(value => value.startsWith(futuOAuthCookie + '='))?.slice(futuOAuthCookie.length + 1) ?? '';
router.get('/broker/futu/oauth/callback', endpoint(async (req, res) => {
  res.set('Referrer-Policy', 'no-referrer');
  let location = '/dashboard/trade.html?futu_oauth=error&reason=authorization_failed';
  try {
    const { state, code, error } = z.object({ state: z.string().max(128), code: z.string().max(8192).optional(), error: z.string().optional() }).parse(req.query);
    const id = await completeFutuOAuth(state, code, futuBrowserNonce(req), Boolean(error));
    await clearFutuCaches(id);
    location = '/dashboard/trade.html?futu_oauth=success';
  } catch { logger.warn('Futu OAuth callback failed'); }
  res.clearCookie(futuOAuthCookie, { path: futuOAuthCookiePath });
  res.redirect(302, location);
}));
const binanceCookie = 'mp_binance_oauth';
const binanceCookiePath = '/api/account/broker/binance/oauth';
const binanceBrowserNonce = (req: Request) => req.headers.cookie?.split(';').map(value => value.trim())
  .find(value => value.startsWith(binanceCookie + '='))?.slice(binanceCookie.length + 1) ?? '';
router.get('/broker/binance/oauth/client-metadata', endpoint(async (_req, res) => {
  res.json({ client_id: binanceClientMetadataUrl(), client_name: 'MarketPlayer', redirect_uris: [binanceCallbackUrl()],
    token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
}));
router.get('/broker/binance/oauth/callback', endpoint(async (req, res) => {
  res.set('Referrer-Policy', 'no-referrer');
  let location = '/dashboard/trade.html?binance_oauth=error';
  try {
    const { state, code, error } = z.object({ state: z.string().max(128), code: z.string().max(8192).optional(), error: z.string().optional() }).parse(req.query);
    await completeBinanceOAuth(state, code, binanceBrowserNonce(req), Boolean(error));
    location = '/dashboard/trade.html?binance_oauth=success';
  } catch { logger.warn('Binance OAuth callback failed'); }
  res.clearCookie(binanceCookie, { path: binanceCookiePath });
  res.redirect(302, location);
}));
router.use(requireTradingAuth);
router.post('/broker/futu/oauth/start', endpoint(async (req, res) => {
  const { orderMode } = z.object({ orderMode: z.enum(['A', 'B', 'C']).default('B') }).strict().parse(req.body ?? {});
  const existing = futuBrowserNonce(req);
  const nonce = /^[\w-]{43}$/.test(existing) ? existing : randomOAuthValue();
  const result = await startFutuOAuth(userId(res), nonce, orderMode);
  res.cookie(futuOAuthCookie, nonce, { httpOnly: true, sameSite: 'lax', secure: new URL(futuCallbackUrl()).protocol === 'https:',
    path: futuOAuthCookiePath, maxAge: 600000 });
  res.json(result);
}));
router.post('/broker/longbridge/oauth/start', endpoint(async (req, res) => {
  const { region, orderMode } = z.object({ region: z.enum(['global', 'cn']).default('global'),
    orderMode: z.enum(['A', 'B', 'C']).default('B') }).strict().parse(req.body ?? {});
  const existing = browserNonce(req);
  const nonce = /^[\w-]{43}$/.test(existing) ? existing : randomOAuthValue();
  const result = await startLongbridgeOAuth(userId(res), region, nonce, orderMode);
  res.cookie(oauthCookie, nonce, { httpOnly: true, sameSite: 'lax', secure: new URL(longbridgeCallbackUrl()).protocol === 'https:',
    path: oauthCookiePath, maxAge: 600000 });
  res.json(result);
}));

router.post('/broker/binance/oauth/start', endpoint(async (req, res) => {
  z.object({}).strict().parse(req.body ?? {});
  const existing = binanceBrowserNonce(req);
  const nonce = /^[\w-]{43}$/.test(existing) ? existing : randomOAuthValue();
  const result = await startBinanceOAuth(userId(res), nonce);
  res.cookie(binanceCookie, nonce, { httpOnly: true, sameSite: 'lax', secure: new URL(binanceCallbackUrl()).protocol === 'https:',
    path: binanceCookiePath, maxAge: 600000 });
  res.json(result);
}));
export async function getBinanceBrokerStatus(id: string) {
  const account = await db.getBrokerAccount(id, 'binance');
  let oauthNeedsReauth = false;
  if (account) {
    try { await ensureBinanceOAuth(id, binanceCredentialsSchema.parse(JSON.parse(decrypt(account.encryptedCredentials)))); }
    catch { oauthNeedsReauth = true; }
  }
  return { broker: 'binance', connected: Boolean(account) && !oauthNeedsReauth, oauthNeedsReauth,
    source: account ? 'user' : 'none', authType: account ? 'oauth_mcp' : null, lastConnectedAt: account?.lastConnectedAt ?? null };
}
router.get('/broker/binance', endpoint(async (_req, res) => {
  res.json(await getBinanceBrokerStatus(userId(res)));
}));
router.delete('/broker/binance', endpoint(async (_req, res) => {
  const id = userId(res), account = await db.getBrokerAccount(id, 'binance');
  let credentials;
  try { credentials = account ? binanceCredentialsSchema.parse(JSON.parse(decrypt(account.encryptedCredentials))) : null; }
  catch { logger.warn('Binance binding could not be decoded for revocation'); }
  await db.deactivateBrokerAccount(id, 'binance');
  if (credentials) await revokeBinanceOAuth(credentials);
  res.json({ binanceStatus: await getBinanceBrokerStatus(id) });
}));

const riskSettingsSchema = z.object({
  riskPreference: z.enum(['conservative', 'balanced', 'aggressive']).optional(),
  customSinglePositionLimit: z.number().finite().min(0).max(100).nullable().optional(),
  customTotalPositionLimit: z.number().finite().min(0).max(100).nullable().optional(),
  customSingleOrderLimit: z.number().finite().min(0).max(100).nullable().optional(),
  dailySignalLimit: z.number().int().min(0).max(10000).optional(),
  maxDailyLossPct: z.number().finite().positive().max(100).nullable().optional(),
  defaultStopLossPct: z.number().finite().positive().lt(100).nullable().optional(),
  defaultTakeProfitPct: z.number().finite().positive().lt(100).nullable().optional(),
  maxOpenPositions: z.number().int().min(1).max(10000).nullable().optional(),
}).strict().refine(data => Object.keys(data).length > 0, 'At least one risk setting is required');

function riskSettings(user: User) {
  return {
    riskPreference: user.riskPreference,
    customSinglePositionLimit: user.customSinglePositionLimit == null ? null : Number(user.customSinglePositionLimit),
    customTotalPositionLimit: user.customTotalPositionLimit == null ? null : Number(user.customTotalPositionLimit),
    customSingleOrderLimit: user.customSingleOrderLimit == null ? null : Number(user.customSingleOrderLimit),
    dailySignalLimit: user.dailySignalLimit,
    maxDailyLossPct: user.maxDailyLossPct == null ? null : Number(user.maxDailyLossPct),
    defaultStopLossPct: user.defaultStopLossPct == null ? null : Number(user.defaultStopLossPct),
    defaultTakeProfitPct: user.defaultTakeProfitPct == null ? null : Number(user.defaultTakeProfitPct),
    maxOpenPositions: user.maxOpenPositions ?? null,
    riskLimits: Object.fromEntries(Object.entries(getRiskLimits(user)).map(([key, value]) => [key, Number(value)])),
  };
}
router.get('/risk', endpoint(async (_req, res) => {
  const user = await db.getUserById(userId(res));
  if (!user) { res.status(404).json({ error: 'User not found' }); return; }
  res.json(riskSettings(user));
}));
router.put('/risk', endpoint(async (req, res) => {
  const user = await db.updateRiskSettings(userId(res), riskSettingsSchema.parse(req.body));
  if (!user) { res.status(404).json({ error: 'User not found' }); return; }
  res.json(riskSettings(user));
}));

export async function getLongbridgeBrokerStatus(id: string) {
  const account = await db.getBrokerAccount(id, 'longbridge');
  const credentials = account ? decryptLongbridgeCredentials(account) : null;
  let oauthNeedsReauth = false;
  if (credentials && 'authType' in credentials) {
    try { await ensureLongbridgeOAuth(id, credentials); } catch { oauthNeedsReauth = true; }
  }
  const source = credentials ? 'user' : hasLongbridgeCredentials() ? 'env' : 'none';
  return {
    connected: source !== 'none' && !oauthNeedsReauth, source,
    ...(credentials && 'authType' in credentials ? { authType: credentials.authType, region: credentials.region, oauthNeedsReauth } : {}),
    maskedAppKey: credentials ? ('authType' in credentials ? null : mask(credentials.appKey)) : source === 'env' ? mask(config.LONGPORT_APP_KEY!) : null,
    orderMode: config.COLD_START_MODE ? 'B' : credentials?.orderMode ?? config.LONGBRIDGE_ORDER_MODE,
    lastConnectedAt: account?.lastConnectedAt ?? null,
  };
}

async function clearAccountCaches(id: string): Promise<void> {
  await slTpEngine.disconnectUserOrderUpdates(id).catch(() => logger.warn('Longbridge subscription cleanup deferred'));
  resetLongbridgeContext(id);
  await Promise.all([invalidateLongbridgeCache(id), resetLongbridgeQuoteContext(true)]);
}

export async function getFutuBrokerStatus(id: string) {
  const account = await db.getBrokerAccount(id, 'futu');
  let credentials: ReturnType<typeof decryptFutuOAuthCredentials> = null;
  let oauthNeedsReauth = false;
  try {
    credentials = account ? decryptFutuOAuthCredentials(account.encryptedCredentials) : null;
    if (credentials) await ensureFutuOAuth(id, credentials);
  } catch { oauthNeedsReauth = true; }
  return {
    connected: Boolean(account) && !oauthNeedsReauth,
    source: account ? 'user' : 'none',
    authType: credentials?.authType ?? null, oauthNeedsReauth,
    orderMode: config.COLD_START_MODE ? 'B' : credentials?.orderMode ?? config.FUTU_ORDER_MODE,
    lastConnectedAt: account?.lastConnectedAt ?? null,
  };
}
async function clearFutuCaches(id: string): Promise<void> {
  await closeFutuConnection(id).catch(() => logger.warn('Futu connection cleanup deferred'));
  await invalidateFutuCache(id, 'futu');
}
router.get('/broker/futu', endpoint(async (_req, res) => {
  res.json(await getFutuBrokerStatus(userId(res)));
}));
router.delete('/broker/futu', endpoint(async (_req, res) => {
  const id = userId(res), account = await db.getBrokerAccount(id, 'futu');
  let credentials: ReturnType<typeof decryptFutuOAuthCredentials> = null;
  try { credentials = account ? decryptFutuOAuthCredentials(account.encryptedCredentials) : null; }
  catch { logger.warn('Futu binding could not be decoded for revocation'); }
  await db.deactivateBrokerAccount(id, 'futu');
  if (credentials) await revokeFutuOAuth(credentials);
  await clearFutuCaches(id);
  res.json({ futuStatus: await getFutuBrokerStatus(id) });
}));

router.get(['/broker', '/broker/longbridge'], endpoint(async (_req, res) => {
  res.json(await getLongbridgeBrokerStatus(userId(res)));
}));
router.post('/broker/longbridge', endpoint(async (req, res) => {
  const credentials = longbridgeCredentialsSchema.parse(req.body);
  // Both trade probes and valuation complete before replacing an existing binding.
  const probe = await testLongbridgeCredentials(credentials).catch(() => null);
  if (!probe) { res.status(502).json({ error: 'Longbridge credential verification failed' }); return; }
  let accountSnapshot;
  try {
    accountSnapshot = await buildLongbridgeSnapshot(probe.context, probe.balances, probe.positions,
      symbols => quoteWithLongbridgeCredentials(credentials, symbols));
  } catch {
    res.status(502).json({ error: 'Longbridge account snapshot unavailable' });
    return;
  } finally { probe.context.close(); }
  const id = userId(res);
  await db.upsertBrokerAccount(id, 'longbridge', encrypt(JSON.stringify(credentials)));
  await clearAccountCaches(id);
  res.json({ brokerStatus: await getLongbridgeBrokerStatus(id), accountSnapshot });
}));
router.delete('/broker/longbridge', endpoint(async (_req, res) => {
  const id = userId(res);
  const account = await db.getBrokerAccount(id, 'longbridge');
  let credentials: ReturnType<typeof decryptLongbridgeCredentials> | null = null;
  try { credentials = account ? decryptLongbridgeCredentials(account) : null; }
  catch { logger.warn('Longbridge binding could not be decoded for revocation'); }
  await db.deactivateBrokerAccount(id, 'longbridge');
  if (credentials && 'authType' in credentials) await revokeLongbridgeOAuth(credentials);
  await clearAccountCaches(id);
  res.json({ brokerStatus: await getLongbridgeBrokerStatus(id) });
}));
router.get('/summary', endpoint(async (req, res) => {
  const id = userId(res);
  const baseCurrency = z.enum(['USD', 'CNY', 'HKD']).default('USD').parse(req.query.baseCurrency);
  const [aggregatedAccount, manualPositions, brokerStatus, user, futuStatus, binanceStatus] = await Promise.all([
    getAggregatedAccount(id, baseCurrency), db.getManualPositions(id),
    getLongbridgeBrokerStatus(id).catch(() => ({ connected: false, source: 'none', maskedAppKey: null,
      orderMode: 'B', lastConnectedAt: null })), db.getUserById(id),
    getFutuBrokerStatus(id).catch(() => ({ connected: false, source: 'none', authType: null, oauthNeedsReauth: true,
      orderMode: 'B', lastConnectedAt: null })),
    getBinanceBrokerStatus(id).catch(() => ({ broker: 'binance', connected: false, oauthNeedsReauth: false })),
  ]);
  if (!user) { res.status(404).json({ error: 'User not found' }); return; }
  const accountSnapshot = aggregatedAccount.accounts.longbridge ?? { broker: 'longbridge', totalAssets: 0,
    availableCash: 0, cashByCurrency: [], positions: [], totalPositionPct: 0, fetchedAt: new Date(), source: 'live' };
  const binanceSnapshot = aggregatedAccount.accounts.binance;
  res.json({ accountSnapshot, manualPositions, brokerStatus, futuStatus, binanceStatus, binanceSnapshot,
    riskLimits: getRiskLimits(user), aggregatedAccount });
}));

const manualPositionSchema = z.object({
  symbol: z.string().trim().min(1).max(20), market: z.enum(['us', 'hk', 'a', 'btc']),
  quantity: z.number().finite().positive().max(999999999999),
  avgCost: z.number().finite().nonnegative().max(999999999999).optional(),
}).strict().transform((value, ctx) => {
  try {
    const symbol = normalizeSymbol(value.symbol, value.market);
    if (symbol.length > 20) throw new Error('Symbol too long');
    return { ...value, symbol };
  } catch {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['symbol'], message: 'Invalid symbol for market' });
    return z.NEVER;
  }
});
router.post('/manual-positions', endpoint(async (req, res) => {
  const position = manualPositionSchema.parse(req.body);
  res.status(201).json(await db.upsertManualPosition(userId(res), position));
}));
router.delete('/manual-positions/:id', endpoint(async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  if (!await db.deleteManualPosition(userId(res), id)) {
    res.status(404).json({ error: 'Manual position not found' }); return;
  }
  res.status(204).end();
}));
router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  // Do not echo SDK, database, encryption or submitted credential details.
  if (error instanceof z.ZodError) { res.status(400).json({ error: 'Invalid account request' }); return; }
  logger.error('Account management request failed');
  res.status(500).json({ error: 'Account management unavailable' });
});
export default router;
