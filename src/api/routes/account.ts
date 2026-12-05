import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireTradingAuth, AuthPayload } from '../auth';
import * as db from '../../db/queries';
import { config } from '../../config';
import { getRiskLimits, User } from '../../models/user';
import { encrypt } from '../../utils/encryption';
import { logger } from '../../utils/logger';
import { decryptLongbridgeCredentials, longbridgeCredentialsSchema, resetLongbridgeContext,
  testLongbridgeCredentials } from '../../services/longbridge/connection';
import { buildLongbridgeSnapshot, getLongbridgeSnapshot, invalidateLongbridgeCache } from '../../services/longbridge/position';
import { hasLongbridgeCredentials, quoteWithLongbridgeCredentials, resetLongbridgeQuoteContext } from '../../services/longbridge/quote';
import { normalizeSymbol } from '../../services/market-data/symbol';
import { slTpEngine } from '../../services/sl-tp/engine';

const router = Router();
router.use(requireTradingAuth, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const userId = (res: Response): string => (res.locals.auth as AuthPayload).userId;
const endpoint = (handler: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction): void => { void handler(req, res).catch(next); };
const mask = (key: string): string => key.length > 4 ? `****${key.slice(-4)}` : '****';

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
  const source = credentials ? 'user' : hasLongbridgeCredentials() ? 'env' : 'none';
  return {
    connected: source !== 'none', source,
    maskedAppKey: credentials ? mask(credentials.appKey) : source === 'env' ? mask(config.LONGPORT_APP_KEY!) : null,
    orderMode: config.COLD_START_MODE ? 'B' : credentials?.orderMode ?? config.LONGBRIDGE_ORDER_MODE,
    lastConnectedAt: account?.lastConnectedAt ?? null,
  };
}

async function clearAccountCaches(id: string): Promise<void> {
  await slTpEngine.disconnectUserOrderUpdates(id).catch(() => logger.warn('Longbridge subscription cleanup deferred'));
  resetLongbridgeContext(id);
  await Promise.all([invalidateLongbridgeCache(id), resetLongbridgeQuoteContext(true)]);
}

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
  await db.deactivateBrokerAccount(id, 'longbridge');
  await clearAccountCaches(id);
  res.json({ brokerStatus: await getLongbridgeBrokerStatus(id) });
}));
router.get('/summary', endpoint(async (_req, res) => {
  const id = userId(res);
  const [accountSnapshot, manualPositions, brokerStatus, user] = await Promise.all([
    getLongbridgeSnapshot(id, true), db.getManualPositions(id), getLongbridgeBrokerStatus(id), db.getUserById(id),
  ]);
  if (!user) { res.status(404).json({ error: 'User not found' }); return; }
  res.json({ accountSnapshot, manualPositions, brokerStatus, riskLimits: getRiskLimits(user) });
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
