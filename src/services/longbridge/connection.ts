import type { TradeContext, OrderDetail, PushOrderChanged, SubmitOrderOptions } from 'longport';
import { BrokerOrderUpdate } from '../broker/types';
import { logger } from '../../utils/logger';
import { z } from 'zod';
import { createHash } from 'crypto';
import { config } from '../../config';
import { getBrokerAccount } from '../../db/queries';
import { BrokerAccount } from '../../models/user';
import { decrypt } from '../../utils/encryption';
import { oauthCredentialsSchema, LongbridgeOAuthCredentials, ensureLongbridgeOAuth } from './oauth';
import { LongbridgeMcpContext } from './mcp-client';
import type { McpExecutionConfirmation } from '../broker/order-confirmation';

// ─── 公共接口（对标 futu/connection.ts 的 FutuTradeConnection）────────────────

export interface LongbridgePositionItem {
  symbol: string;
  quantity: number;
  costPrice?: number;
  currentPrice?: number;
  marketValue?: number;
  unrealizedPnl?: number;
  currency?: string;
}

export interface LongbridgeFundsInfo {
  totalCash?: number;
  netAssets?: number;
  maxFinanceAmount?: number;
  currency?: string;
  cashInfos?: { currency: string; availableCash: number; totalCash?: number }[];
}

export interface LongbridgePlaceOrderRequest {
  symbol: string;        // e.g. "700.HK", "AAPL.US"
  side: 'Buy' | 'Sell';
  orderType: 'LO' | 'ELO' | 'MO' | 'AO' | 'ALO' | 'MIT' | 'LIT' | 'TSLPAMT' | 'TSLPPCT'; // LO=限价, MO=市价
  quantity: number;
  price?: number;        // 限价单必填
  timeInForce?: 'Day' | 'GTC' | 'GTD';
  triggerPrice?: number;
  outsideRth?: 'RTHOnly' | 'AnyTime' | 'Overnight';
  trailingAmount?: number;
  trailingPercent?: number;
  limitOffset?: number;
  remark?: string;
}

export interface LongbridgeOrderResult {
  orderId: string;
}

export interface LongbridgeTradeContext {
  accountBalance(currency?: string): Promise<LongbridgeFundsInfo[]>;
  stockPositions(symbols?: string[]): Promise<LongbridgePositionItem[]>;
  submitOrder(req: LongbridgePlaceOrderRequest, confirmation?: McpExecutionConfirmation): Promise<LongbridgeOrderResult>;
  cancelOrder(orderId: string): Promise<void>;
  todayOrders(opts?: { symbol?: string }): Promise<unknown[]>;
  orderDetail(orderId: string): Promise<BrokerOrderUpdate>;
  subscribeOrderUpdates(callback: (update: BrokerOrderUpdate) => void): Promise<() => Promise<void>>;
  close(): void;
}

// ─── SDK 适配层 ───────────────────────────────────────────────────────────────

export class LongbridgeSdkContext implements LongbridgeTradeContext {
  private listeners = new Set<(update: BrokerOrderUpdate) => void>();
  private subscriptionQueue: Promise<unknown> = Promise.resolve();
  constructor(private readonly ctx: TradeContext) {}

  async accountBalance(currency?: string): Promise<LongbridgeFundsInfo[]> {
    const raw = await this.ctx.accountBalance(currency);
    const list = Array.isArray(raw) ? raw : [raw];
    return list.map(b => ({
      totalCash: toNum(b.totalCash),
      netAssets: toNum(b.netAssets),
      maxFinanceAmount: toNum(b.maxFinanceAmount),
      currency: b.currency,
      cashInfos: (b.cashInfos ?? []).map((cash: { currency: string; availableCash: unknown; totalCash?: unknown }) => ({
        currency: cash.currency,
        availableCash: toNum(cash.availableCash) ?? 0,
        totalCash: toNum(cash.totalCash),
      })),
    }));
  }

  async stockPositions(symbols?: string[]): Promise<LongbridgePositionItem[]> {
    const raw = await this.ctx.stockPositions(symbols);
    const channels = raw?.channels ?? [];
    const items: LongbridgePositionItem[] = [];
    for (const ch of channels) {
      for (const p of (ch.positions ?? [])) {
        const valued = p as typeof p & Partial<Pick<LongbridgePositionItem, 'currentPrice' | 'marketValue' | 'unrealizedPnl'>>;
        items.push({
          symbol: String(p.symbol ?? ''),
          quantity: toNum(p.quantity) ?? 0,
          costPrice: toNum(p.costPrice),
          currentPrice: toNum(valued.currentPrice),
          marketValue: toNum(valued.marketValue),
          unrealizedPnl: toNum(valued.unrealizedPnl),
          currency: p.currency,
        });
      }
    }
    return items;
  }

  async submitOrder(req: LongbridgePlaceOrderRequest): Promise<LongbridgeOrderResult> {
    const sdk = await import('longport');
    const { OrderSide, OrderType, TimeInForceType, Decimal, OutsideRTH } = sdk;
    const tifMap = { Day: TimeInForceType.Day, GTC: TimeInForceType.GoodTilCanceled, GTD: TimeInForceType.GoodTilDate };
    const opts: SubmitOrderOptions = {
      symbol: req.symbol, orderType: { LO: OrderType.LO, ELO: OrderType.ELO, MO: OrderType.MO, AO: OrderType.AO,
        ALO: OrderType.ALO, MIT: OrderType.MIT, LIT: OrderType.LIT,
        TSLPAMT: OrderType.TSLPAMT, TSLPPCT: OrderType.TSLPPCT }[req.orderType],
      side: req.side === 'Buy' ? OrderSide.Buy : OrderSide.Sell,
      timeInForce: tifMap[req.timeInForce ?? 'Day'],
      submittedQuantity: new Decimal(String(req.quantity)),
    };
    if (req.price != null) opts.submittedPrice = new Decimal(String(req.price));
    if (req.triggerPrice != null) opts.triggerPrice = new Decimal(String(req.triggerPrice));
    if (req.trailingAmount != null) opts.trailingAmount = new Decimal(String(req.trailingAmount));
    if (req.trailingPercent != null) opts.trailingPercent = new Decimal(String(req.trailingPercent));
    if (req.limitOffset != null) opts.limitOffset = new Decimal(String(req.limitOffset));
    if (req.outsideRth) opts.outsideRth = { RTHOnly: OutsideRTH.RTHOnly, AnyTime: OutsideRTH.AnyTime, Overnight: OutsideRTH.Overnight }[req.outsideRth];
    if (req.remark) opts.remark = req.remark;
    const res = await this.ctx.submitOrder(opts);
    return { orderId: res.orderId };
  }

  async orderDetail(orderId: string): Promise<BrokerOrderUpdate> {
    return normalizeOrderUpdate(await this.ctx.orderDetail(orderId));
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.subscriptionQueue.then(operation);
    this.subscriptionQueue = result.catch(() => undefined);
    return result;
  }

  async subscribeOrderUpdates(callback: (update: BrokerOrderUpdate) => void): Promise<() => Promise<void>> {
    const sdk = await import('longport');
    await this.serialize(async () => {
      if (this.listeners.size === 0) {
        this.ctx.setOnOrderChanged((error, event) => {
          if (error) { logger.warn('Longbridge order push failed', error); return; }
          const update = normalizeOrderUpdate(event);
          for (const listener of this.listeners) {
            try { listener(update); } catch (err) { logger.error('Longbridge order listener failed', err); }
          }
        });
        await this.ctx.subscribe([sdk.TopicType.Private]);
      }
      this.listeners.add(callback);
    });
    return () => this.serialize(async () => {
      if (!this.listeners.delete(callback)) return;
      if (this.listeners.size === 0) await this.ctx.unsubscribe([sdk.TopicType.Private]);
    });
  }

  async cancelOrder(orderId: string): Promise<void> {
    await this.ctx.cancelOrder(orderId);
  }

  async todayOrders(opts?: { symbol?: string }): Promise<unknown[]> {
    const raw = await this.ctx.todayOrders(opts ?? {});
    return Array.isArray(raw) ? raw : [];
  }

  close(): void {
    // The SDK has no explicit close; stop dispatching events to retired consumers.
    this.listeners.clear();
  }
}

class UnavailableLongbridgeContext implements LongbridgeTradeContext {
  constructor(private readonly reason: string) {}
  async accountBalance(): Promise<LongbridgeFundsInfo[]> { throw new Error(this.reason); }
  async stockPositions(): Promise<LongbridgePositionItem[]> { throw new Error(this.reason); }
  async submitOrder(): Promise<LongbridgeOrderResult> { throw new Error(this.reason); }
  async cancelOrder(): Promise<void> { throw new Error(this.reason); }
  async todayOrders(): Promise<unknown[]> { throw new Error(this.reason); }
  async orderDetail(): Promise<BrokerOrderUpdate> { throw new Error(this.reason); }
  async subscribeOrderUpdates(): Promise<() => Promise<void>> { throw new Error(this.reason); }
  close(): void {}
}

export const longbridgeCredentialsSchema = z.object({
  appKey: z.string().trim().min(1).max(1024),
  appSecret: z.string().trim().min(1).max(4096),
  accessToken: z.string().trim().min(1).max(8192),
  orderMode: z.enum(['A', 'B', 'C']).default('B'),
  apiMode: z.enum(['global', 'cn', 'paper', 'live', 'standard']).default('global').optional(),
  httpUrl: z.string().url().optional(),
  quoteWsUrl: z.string().url().optional(),
  tradeWsUrl: z.string().url().optional(),
  enableOvernight: z.boolean().optional(),
}).strict();
export type LongbridgeCredentials = z.infer<typeof longbridgeCredentialsSchema>;
export type LongbridgeOrderMode = LongbridgeCredentials['orderMode'];

export class LongbridgePaperModeError extends Error {
  constructor() {
    super('Longbridge SDK paper mode is not supported; use built-in PaperTrader or LONGBRIDGE_ORDER_MODE=B/C');
    this.name = 'LongbridgePaperModeError';
  }
}

export function buildLongbridgeSdkConfigParams(
  credentials: Pick<LongbridgeCredentials, 'appKey' | 'appSecret' | 'accessToken'>
    & Partial<Pick<LongbridgeCredentials, 'apiMode' | 'httpUrl' | 'quoteWsUrl' | 'tradeWsUrl' | 'enableOvernight'>>,
) {
  if (credentials.apiMode === 'paper') {
    throw new LongbridgePaperModeError();
  }
  const isCn = credentials.apiMode === 'cn';
  return {
    appKey: credentials.appKey,
    appSecret: credentials.appSecret,
    accessToken: credentials.accessToken,
    enablePrintQuotePackages: false,
    ...(credentials.httpUrl || isCn ? { httpUrl: credentials.httpUrl ?? 'https://openapi.longbridge.cn' } : {}),
    ...(credentials.quoteWsUrl || isCn ? { quoteWsUrl: credentials.quoteWsUrl ?? 'wss://openapi-quote.longbridge.cn' } : {}),
    ...(credentials.tradeWsUrl || isCn ? { tradeWsUrl: credentials.tradeWsUrl ?? 'wss://openapi-trade.longbridge.cn' } : {}),
    ...(credentials.enableOvernight !== undefined ? { enableOvernight: credentials.enableOvernight } : {}),
  };
}

export function decryptLongbridgeCredentials(account: BrokerAccount): LongbridgeCredentials | LongbridgeOAuthCredentials {
  // Invalid stored bindings fail closed rather than trading through the env account.
  try { return z.union([oauthCredentialsSchema, longbridgeCredentialsSchema]).parse(JSON.parse(decrypt(account.encryptedCredentials))); }
  catch { throw new Error('Invalid stored Longbridge credentials'); }
}

export async function getLongbridgeCredentials(userId?: string): Promise<LongbridgeCredentials | LongbridgeOAuthCredentials | null> {
  const account = userId ? await getBrokerAccount(userId, 'longbridge') : null;
  return account ? decryptLongbridgeCredentials(account) : null;
}

export async function getLongbridgeOrderMode(userId: string): Promise<LongbridgeOrderMode> {
  if (config.COLD_START_MODE) return 'B';
  return (await getLongbridgeCredentials(userId))?.orderMode ?? config.LONGBRIDGE_ORDER_MODE;
}

// Cache in-flight initialization as well as ready contexts, independently for each user.
const contexts = new Map<string, { fingerprint: string; promise: Promise<LongbridgeTradeContext> }>();

export async function getLongbridgeContext(userId?: string): Promise<LongbridgeTradeContext> {
  let credentials = await getLongbridgeCredentials(userId);
  if (credentials && 'authType' in credentials) credentials = await ensureLongbridgeOAuth(userId!, credentials);
  if (credentials && !('authType' in credentials) && credentials.apiMode === 'paper') {
    throw new LongbridgePaperModeError();
  }
  if (!credentials && !(process.env.LONGPORT_APP_KEY && process.env.LONGPORT_APP_SECRET && process.env.LONGPORT_ACCESS_TOKEN)) {
    return new UnavailableLongbridgeContext('Longbridge API credentials not configured');
  }
  const key = userId ?? '__env__';
  const fingerprint = createHash('sha256').update(JSON.stringify(credentials ?? [
    process.env.LONGPORT_APP_KEY, process.env.LONGPORT_APP_SECRET, process.env.LONGPORT_ACCESS_TOKEN,
  ])).digest('hex');
  const cached = contexts.get(key);
  if (cached?.fingerprint === fingerprint) return cached.promise;
  if (cached) void cached.promise.then(ctx => ctx.close()).catch(() => undefined);
  const promise: Promise<LongbridgeTradeContext> = (async () => {
    if (credentials && 'authType' in credentials) {
      return new LongbridgeMcpContext(credentials.mcpUrl, credentials.accessToken, userId);
    }
    const { Config, TradeContext } = await import('longport');
    const cfg = credentials ? new Config(buildLongbridgeSdkConfigParams(credentials)) : Config.fromEnv();
    return new LongbridgeSdkContext(await TradeContext.new(cfg));
  })().catch((error) => {
    if (contexts.get(key)?.promise === promise) contexts.delete(key);
    if (error instanceof LongbridgePaperModeError) throw error;
    // Cache the sanitized promise so concurrent callers cannot receive raw SDK errors.
    throw new Error('Unable to connect to Longbridge');
  });
  const entry = { fingerprint, promise };
  contexts.set(key, entry);
  return promise;
}

export function resetLongbridgeContext(userId?: string): void {
  const entries = userId === undefined ? [...contexts.values()] : [contexts.get(userId)];
  if (userId === undefined) contexts.clear();
  else contexts.delete(userId);
  for (const entry of entries) void entry?.promise.then(ctx => ctx.close()).catch(() => undefined);
}

/** Probe both live trading endpoints before a caller persists any credentials. */
export async function testLongbridgeCredentials(
  credentials: Pick<LongbridgeCredentials, 'appKey' | 'appSecret' | 'accessToken'>
    & Partial<Pick<LongbridgeCredentials, 'apiMode' | 'httpUrl' | 'quoteWsUrl' | 'tradeWsUrl' | 'enableOvernight' | 'orderMode'>>,
) {
  let context: LongbridgeSdkContext | undefined;
  try {
    const parsed = longbridgeCredentialsSchema.parse(credentials);
    const { Config, TradeContext } = await import('longport');
    context = new LongbridgeSdkContext(await TradeContext.new(new Config(buildLongbridgeSdkConfigParams(parsed))));
    const [balances, positions] = await Promise.all([context.accountBalance(), context.stockPositions()]);
    if (!balances.length || balances[0].netAssets == null) throw new Error('Missing balance');
    return { context, balances, positions };
  } catch (error) {
    context?.close();
    if (error instanceof LongbridgePaperModeError) throw error;
    throw new Error('Longbridge credential verification failed');
  }
}

// ─── 工具函数 ─────────────────────────────────────────────────────────────────

function toNum(v: unknown): number | undefined {
  if (v == null) return undefined;
  if (typeof v === 'number') return v;
  if (typeof v === 'string') { const n = parseFloat(v); return isFinite(n) ? n : undefined; }
  const n = Number(String(v));
  return Number.isFinite(n) ? n : undefined;
}

function normalizeOrderUpdate(raw: OrderDetail | PushOrderChanged): BrokerOrderUpdate {
  // SDK statuses: Filled=5, PartialFilled=11, Rejected=14, Canceled=15,
  // Expired=16, PartialWithdrawal=17. PendingCancel remains submitted.
  const statuses: Record<number, BrokerOrderUpdate['status']> = {
    5: 'filled', 11: 'partial_filled', 14: 'failed', 15: 'cancelled', 16: 'cancelled', 17: 'cancelled',
  };
  return { orderId: raw.orderId, status: statuses[raw.status] ?? 'submitted',
    executedPrice: toNum(raw.executedPrice), filledQuantity: toNum(raw.executedQuantity) ?? 0 };
}
