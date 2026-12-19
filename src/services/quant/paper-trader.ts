import { z } from 'zod';
import { CHART_MARKETS, ChartMarket } from '../../types/market';
import { normalizeSymbol } from '../market-data/symbol';
import type { Candlestick } from '../market-data/types';

const positive = z.number().finite().positive().max(1e12);
const bps = z.number().finite().min(0).lt(10000).default(5);
const timestamp = z.number().finite().nonnegative();
export const paperResetSchema = z.object({
  initialCapital: positive.default(100000), commissionBps: bps, slippageBps: bps,
}).strict();
const instrumentSchema = z.object({ symbol: z.string().trim().min(1).max(32), market: z.enum(CHART_MARKETS) });
function normalize<T extends { symbol: string; market: ChartMarket }>(input: T): T {
  try { return { ...input, symbol: normalizeSymbol(input.symbol, input.market) }; }
  catch { throw new RangeError('Invalid paper symbol for market'); }
}
export const paperOrderSchema = instrumentSchema.extend({
  side: z.enum(['buy', 'sell']), quantity: positive, price: positive,
  orderType: z.enum(['LO', 'MO']).optional(),
  stopLossPct: z.number().finite().positive().lt(100).optional(),
  takeProfitPct: z.number().finite().positive().max(10000).optional(),
  timestamp: timestamp.optional(),
}).strict().refine(order => order.side === 'buy' || (order.stopLossPct === undefined && order.takeProfitPct === undefined),
  'SL/TP can only be set on a buy');
export type PaperOrder = z.input<typeof paperOrderSchema>;
export interface PaperPosition {
  symbol: string; market: ChartMarket; quantity: number;
  /** Average fill price excluding fees; costBasis includes entry commission. */
  averageCost: number; costBasis: number; markPrice: number; unrealizedPnl: number;
  stopLossPct?: number; takeProfitPct?: number;
}
export interface PaperTrade {
  id: number; symbol: string; market: ChartMarket; side: 'buy' | 'sell';
  quantity: number; referencePrice: number; fillPrice: number; commission: number;
  realizedPnl: number; realizedPnlPct?: number; timestamp: number; reason: 'manual' | 'signal' | 'stop_loss' | 'take_profit' | 'end_of_data';
}
export interface PaperAccount {
  userId: string; initialCapital: number; commissionBps: number; slippageBps: number;
  cash: number; equity: number; realizedPnl: number; unrealizedPnl: number;
  peakEquity: number; maxDrawdownPct: number; positions: PaperPosition[]; ledger: PaperTrade[];
}
interface PaperAccountRecord extends PaperAccount {
  dualSleeve?: unknown;
}
function sanitizeAccount(record: PaperAccountRecord): PaperAccount {
  const clone = structuredClone(record);
  delete clone.dualSleeve;
  return clone;
}
function createAccount(userId: string, input: z.input<typeof paperResetSchema> = {}): PaperAccount {
  const config = paperResetSchema.parse(input);
  return { userId, ...config, cash: config.initialCapital, equity: config.initialCapital,
    realizedPnl: 0, unrealizedPnl: 0, peakEquity: config.initialCapital, maxDrawdownPct: 0, positions: [], ledger: [] };
}
function revalue(account: PaperAccount): void {
  account.unrealizedPnl = 0;
  let marketValue = 0;
  for (const position of account.positions) {
    position.unrealizedPnl = position.quantity * position.markPrice - position.costBasis;
    account.unrealizedPnl += position.unrealizedPnl;
    marketValue += position.quantity * position.markPrice;
  }
  account.equity = account.cash + marketValue;
  account.peakEquity = Math.max(account.peakEquity, account.equity);
  account.maxDrawdownPct = Math.max(account.maxDrawdownPct, (account.peakEquity - account.equity) / account.peakEquity * 100);
  if (![account.cash, account.equity, account.realizedPnl, account.unrealizedPnl].every(Number.isFinite)) {
    throw new RangeError('Paper accounting overflow');
  }
}

/** Store callbacks must be atomic and roll back on failure. No live execution dependencies. */
export interface PaperAccountStore {
  update<T>(userId: string, operation: (account: PaperAccount) => T): Promise<T>;
}
export class InMemoryPaperAccountStore implements PaperAccountStore {
  private readonly accounts = new Map<string, PaperAccount>();
  async update<T>(userId: string, operation: (account: PaperAccount) => T): Promise<T> {
    const account = structuredClone(this.accounts.get(userId) ?? createAccount(userId));
    const result = operation(account);
    this.accounts.set(userId, structuredClone(account));
    return structuredClone(result);
  }
}
export class PostgresPaperAccountStore implements PaperAccountStore {
  async update<T>(userId: string, operation: (account: PaperAccount) => T): Promise<T> {
    // Lazy load so offline engines need neither configuration nor a database connection.
    const { transaction } = await import('../../db/postgres');
    return transaction(async client => {
      await client.query(`INSERT INTO paper_accounts (user_id, state) VALUES ($1, $2::jsonb)
        ON CONFLICT (user_id) DO NOTHING`, [userId, JSON.stringify(createAccount(userId))]);
      const result = await client.query<{ state: PaperAccount }>(
        'SELECT state FROM paper_accounts WHERE user_id = $1 FOR UPDATE', [userId]);
      const account = result.rows[0].state;
      const output = operation(account);
      await client.query('UPDATE paper_accounts SET state = $2::jsonb, updated_at = NOW() WHERE user_id = $1',
        [userId, JSON.stringify(account)]);
      return output;
    });
  }
}

function fill(account: PaperAccount, order: z.output<typeof paperOrderSchema>, reason: PaperTrade['reason']): PaperTrade {
  const existing = account.positions.find(p => p.symbol === order.symbol && p.market === order.market);
  const fillPrice = order.price * (1 + (order.side === 'buy' ? 1 : -1) * account.slippageBps / 10000);
  const notional = order.quantity * fillPrice, commission = notional * account.commissionBps / 10000;
  let realizedPnl = 0;
  let realizedPnlPct: number | undefined;
  if (order.side === 'buy') {
    const cost = notional + commission;
    if (cost > account.cash + Math.max(1, account.cash) * 1e-12) throw new RangeError('Insufficient paper cash');
    account.cash = Math.max(0, account.cash - cost);
    const position = existing ?? { symbol: order.symbol, market: order.market, quantity: 0,
      averageCost: 0, costBasis: 0, markPrice: order.price, unrealizedPnl: 0 };
    position.averageCost = (position.averageCost * position.quantity + notional) / (position.quantity + order.quantity);
    position.quantity += order.quantity;
    position.costBasis += cost;
    if (order.stopLossPct !== undefined) position.stopLossPct = order.stopLossPct;
    if (order.takeProfitPct !== undefined) position.takeProfitPct = order.takeProfitPct;
    position.markPrice = order.price;
    if (!existing) account.positions.push(position);
  } else {
    if (!existing || order.quantity > existing.quantity) throw new RangeError('Insufficient paper position');
    const cost = existing.costBasis * (order.quantity / existing.quantity);
    realizedPnl = notional - commission - cost;
    realizedPnlPct = cost > 0 ? Math.round((realizedPnl / cost) * 10000) / 100 : 0;
    account.cash += notional - commission;
    account.realizedPnl += realizedPnl;
    existing.quantity -= order.quantity;
    existing.costBasis -= cost;
    existing.markPrice = order.price;
    if (existing.quantity === 0) account.positions = account.positions.filter(p => p !== existing);
  }
  const trade: PaperTrade = { id: account.ledger.length + 1, symbol: order.symbol, market: order.market,
    side: order.side, quantity: order.quantity, referencePrice: order.price, fillPrice, commission,
    realizedPnl, ...(realizedPnlPct !== undefined ? { realizedPnlPct } : {}), timestamp: order.timestamp ?? Date.now() / 1000, reason };
  account.ledger.push(trade);
  revalue(account);
  return trade;
}

/** Long-only, fractional simulated units in one account denomination. Never routes to a broker. */
export class PaperTrader {
  constructor(private readonly store: PaperAccountStore = new InMemoryPaperAccountStore()) {}
  async summary(userId: string): Promise<PaperAccount> {
    return this.store.update(userId, account => { revalue(account); return sanitizeAccount(account); });
  }
  async reset(userId: string, input: z.input<typeof paperResetSchema> = {}): Promise<PaperAccount> {
    const fresh = createAccount(userId, input);
    return this.store.update(userId, account => {
      delete (account as PaperAccountRecord).dualSleeve;
      Object.assign(account, fresh);
      return sanitizeAccount(account);
    });
  }
  async getDualSleeveState<T>(userId: string): Promise<{ account: PaperAccount; sleeveState: T | null }> {
    return this.store.update(userId, account => {
      revalue(account);
      const record = account as PaperAccountRecord;
      return {
        account: sanitizeAccount(record),
        sleeveState: record.dualSleeve !== undefined ? structuredClone(record.dualSleeve as T) : null,
      };
    });
  }
  async saveDualSleeveState<T>(userId: string, sleeveState: T): Promise<void> {
    await this.store.update(userId, account => {
      (account as PaperAccountRecord).dualSleeve = structuredClone(sleeveState);
    });
  }
  async placeOrder(userId: string, input: PaperOrder, reason: PaperTrade['reason'] = 'manual'): Promise<PaperTrade> {
    const order = normalize(paperOrderSchema.parse(input));
    return this.store.update(userId, account => fill(account, order, reason));
  }
  /** Explicit marks; summary uses the latest supplied mark and performs no provider I/O. */
  async markToMarket(userId: string, input: { symbol: string; market: ChartMarket; price: number }[]): Promise<PaperAccount> {
    const marks = input.map(item => normalize(instrumentSchema.extend({ price: positive }).strict().parse(item)));
    return this.store.update(userId, account => {
      for (const mark of marks) {
        const position = account.positions.find(p => p.symbol === mark.symbol && p.market === mark.market);
        if (position) position.markPrice = mark.price;
      }
      revalue(account);
      return sanitizeAccount(account);
    });
  }
  /** Gap-aware SL/TP. If both intrabar levels are touched, stop loss wins. */
  async processBar(userId: string, symbol: string, market: ChartMarket, input: Candlestick,
    exitAtOpen = false): Promise<PaperTrade[]> {
    const instrument = normalize(instrumentSchema.parse({ symbol, market }));
    const bar = z.object({ timestamp, open: positive, high: positive, low: positive, close: positive }).passthrough().parse(input);
    if (bar.low > Math.min(bar.open, bar.close) || bar.high < Math.max(bar.open, bar.close)) throw new RangeError('Invalid paper OHLC');
    return this.store.update(userId, account => {
      const position = account.positions.find(p => p.symbol === instrument.symbol && p.market === instrument.market);
      if (!position) return [];
      const stop = position.stopLossPct === undefined ? undefined : position.averageCost * (1 - position.stopLossPct / 100);
      const target = position.takeProfitPct === undefined ? undefined : position.averageCost * (1 + position.takeProfitPct / 100);
      let price: number | undefined, reason: PaperTrade['reason'] = 'signal';
      if (stop !== undefined && bar.open <= stop) { price = bar.open; reason = 'stop_loss'; }
      else if (target !== undefined && bar.open >= target) { price = bar.open; reason = 'take_profit'; }
      else if (exitAtOpen) price = bar.open;
      else if (stop !== undefined && bar.low <= stop) { price = stop; reason = 'stop_loss'; }
      else if (target !== undefined && bar.high >= target) { price = target; reason = 'take_profit'; }
      if (price !== undefined) return [fill(account, { ...instrument, side: 'sell', quantity: position.quantity,
        price, timestamp: bar.timestamp }, reason)];
      position.markPrice = bar.close;
      revalue(account);
      return [];
    });
  }
}
export const paperTrader = new PaperTrader(new PostgresPaperAccountStore());
