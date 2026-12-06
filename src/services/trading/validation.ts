import { z } from 'zod';
import { User } from '../../models/user';
import { Signal } from '../../models/signal';
import { AccountSnapshot } from '../../models/position';
import * as marketData from '../market-data';

const positive = z.number().finite().positive();
const pct = positive.lt(100);
export const orderOptionsSchema = z.object({
  broker: z.enum(['longbridge', 'futu', 'binance']).optional(),
  entryPrice: positive.optional(),
  stopLossPrice: positive.optional(), takeProfitPrice: positive.optional(),
  stopLossPct: pct.optional(), takeProfitPct: pct.optional(), trailingStopPct: pct.optional(),
  positionPct: positive.max(100).optional(), quantity: positive.int().optional(),
  overrideWarning: z.boolean().optional(),
}).strict();
export const directOrderSchema = orderOptionsSchema.extend({
  symbol: z.string().trim().min(1).max(32),
  market: z.enum(['us', 'hk', 'a', 'btc']), direction: z.enum(['buy', 'sell']),
}).refine(value => value.quantity !== undefined || value.positionPct !== undefined, {
  message: 'quantity or positionPct is required',
});
export type OrderOptions = z.infer<typeof orderOptionsSchema>;
export type DirectOrderInput = z.infer<typeof directOrderSchema>;

export class TradeError extends Error {
  constructor(public status: number, message: string, public details?: unknown) { super(message); }
}

export function validateActiveUser(user: User | null): asserts user is User {
  if (!user?.isActive) throw new TradeError(403, 'Active trading user required');
}

export function validateSignal(signal: Signal | null): asserts signal is Signal {
  if (!signal || !['generated', 'sent'].includes(signal.status) ||
      !Number.isFinite(new Date(signal.expiresAt).getTime()) || new Date(signal.expiresAt).getTime() <= Date.now()) {
    throw new TradeError(409, 'Signal expired or unavailable');
  }
}

export function validateAccount(snapshot: AccountSnapshot): void {
  if (!Number.isFinite(snapshot.totalAssets) || snapshot.totalAssets <= 0) {
    throw new TradeError(409, 'Live account assets unavailable');
  }
}

export function validatePositionPct(value: number): void {
  if (!Number.isFinite(value) || value <= 0 || value > 100) {
    throw new TradeError(400, 'Position percentage must be between 0 (exclusive) and 100');
  }
}

export function resolveProtection(signal: Partial<Signal>, input: OrderOptions, referencePrice?: number): Pick<Signal, 'stopLossPct' | 'takeProfitPct' | 'trailingStopPct'> {
  const sign = signal.direction === 'short' ? -1 : 1;
  const stopLossPct = input.stopLossPrice !== undefined && referencePrice !== undefined
    ? (1 - input.stopLossPrice / referencePrice) * sign * 100 : input.stopLossPct ?? signal.stopLossPct;
  const takeProfitPct = input.takeProfitPrice !== undefined && referencePrice !== undefined
    ? (input.takeProfitPrice / referencePrice - 1) * sign * 100 : input.takeProfitPct ?? signal.takeProfitPct;
  const trailingStopPct = input.trailingStopPct ?? signal.trailingStopPct;
  if ([stopLossPct, takeProfitPct, trailingStopPct].some(value => value != null &&
      (!Number.isFinite(Number(value)) || Number(value) <= 0 || Number(value) >= 100))) {
    throw new TradeError(400, 'Protection prices must be on the correct side of entry; percentages must be between 0 and 100');
  }
  return { stopLossPct, takeProfitPct, trailingStopPct };
}

export function validateTradingContext(user: User, signal: Signal, positionPct: number, snapshot?: AccountSnapshot): void {
  validateActiveUser(user);
  validateSignal(signal);
  validatePositionPct(positionPct);
  resolveProtection(signal, {});
  if (snapshot) validateAccount(snapshot);
}

export async function sizeOrder(symbol: string, market: Signal['market'], snapshot: AccountSnapshot, input: OrderOptions) {
  validateAccount(snapshot);
  if (input.positionPct !== undefined) validatePositionPct(input.positionPct);
  const referencePrice = input.entryPrice ?? await marketData.getLatestPrice(symbol, market);
  if (referencePrice == null || !Number.isFinite(referencePrice) || referencePrice <= 0) {
    throw new TradeError(503, 'Reference price must be positive; quote unavailable');
  }
  const info = await marketData.getSecurityInfo(symbol, market).catch(() => null);
  const lotSize = info && Number.isInteger(info.lotSize) && info.lotSize > 0 ? info.lotSize : market === 'hk' || market === 'a' ? 100 : 1;
  const quantity = input.quantity ?? Math.floor(snapshot.totalAssets * Number(input.positionPct) / 100 / referencePrice / lotSize) * lotSize;
  if (!Number.isSafeInteger(quantity) || quantity < lotSize || quantity % lotSize !== 0) {
    throw new TradeError(400, 'Quantity must be a positive multiple of the market lot size');
  }
  const positionPct = quantity * referencePrice / snapshot.totalAssets * 100;
  validatePositionPct(positionPct);
  return { referencePrice, quantity, positionPct };
}
