import type { TradeContext, OrderDetail, PushOrderChanged, SubmitOrderOptions } from 'longport';
import { BrokerOrderUpdate } from '../broker/types';
import { logger } from '../../utils/logger';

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
  cashInfos?: { currency: string; availableCash: number }[];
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
  submitOrder(req: LongbridgePlaceOrderRequest): Promise<LongbridgeOrderResult>;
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
      cashInfos: (b.cashInfos ?? []).map((cash: { currency: string; availableCash: unknown }) => ({
        currency: cash.currency,
        availableCash: toNum(cash.availableCash) ?? 0,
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
    // longport SDK 无需显式关闭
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

// ─── 连接池（单例，按需懒创建）───────────────────────────────────────────────

let sharedContext: LongbridgeTradeContext | null = null;

export async function getLongbridgeContext(): Promise<LongbridgeTradeContext> {
  if (sharedContext) return sharedContext;

  const appKey     = process.env.LONGPORT_APP_KEY;
  const appSecret  = process.env.LONGPORT_APP_SECRET;
  const token      = process.env.LONGPORT_ACCESS_TOKEN;

  if (!appKey || !appSecret || !token) {
    const reason = 'LongBridge API credentials not configured (LONGPORT_APP_KEY / LONGPORT_APP_SECRET / LONGPORT_ACCESS_TOKEN)';
    logger.warn(reason);
    return new UnavailableLongbridgeContext(reason);
  }

  try {
    const sdk = await import('longport');
    const { Config, TradeContext } = sdk;
    const cfg = Config.fromEnv();
    const ctx = await TradeContext.new(cfg);
    sharedContext = new LongbridgeSdkContext(ctx);
    logger.info('LongBridge TradeContext created');
    return sharedContext;
  } catch (err: unknown) {
    const reason = `Failed to create LongBridge TradeContext: ${err instanceof Error ? err.message : String(err)}`;
    logger.error(reason);
    return new UnavailableLongbridgeContext(reason);
  }
}

export function resetLongbridgeContext(): void {
  sharedContext = null;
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
