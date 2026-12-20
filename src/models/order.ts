import { TradingMarket } from '../types/market';
export interface Order {
  id: string;
  deliveryId: string;
  userId: string;
  broker: 'futu' | 'longbridge' | 'binance';
  symbol: string;
  market: TradingMarket;
  direction: 'buy' | 'sell';
  quantity: number;
  intentId?: string;
  protectionId?: string | null;
  sendState?: 'prepared' | 'sending' | 'settled' | 'unknown';
  executionMode?: 'A' | 'B' | 'C' | null;
  localReference?: string | null;
  accountBinding?: string | null;
  version?: number;
  reviewRequired?: boolean;
  pollLeaseToken?: string | null;
  notificationChannels?: Record<string, 'sent' | 'failed' | 'skipped' | 'unknown'> | null;
  notificationState?: 'pending' | 'sent' | 'failed' | 'unknown' | null;
  orderRole?: OrderRole;
  parentOrderId?: string | null;
  ocoGroupId?: string | null;
  orderType?: string;
  timeInForce?: string;
  triggerPrice?: number | null;
  outsideRth?: 'RTHOnly' | 'AnyTime' | 'Overnight';
  trailingAmount?: number;
  trailingPercent?: number;
  limitOffset?: number;
  limitPrice?: number | null;
  filledQuantity?: number;
  deepLink?: string | null;
  referencePrice?: number;
  executedPrice?: number;
  status: OrderStatus;
  brokerOrderId?: string;
  failureType?: FailureType;
  failureMessage?: string;
  retryCount: number;
  preOrderRiskCheck?: any;
  createdAt: Date;
  updatedAt: Date;
}

// API and event consumers need the business version, not the worker lease or account fingerprint.
export function publicOrder(order: Order) {
  const view = { ...order };
  delete view.accountBinding;
  delete view.pollLeaseToken;
  delete view.intentId;
  return view;
}

export type OrderRole = 'entry' | 'stop_loss' | 'take_profit' | 'exit';

export type PositionProtectionStatus =
  | 'pending_entry'
  | 'active'
  | 'triggered'
  | 'cancelled'
  | 'completed';

export interface PositionProtection {
  id: string;
  userId: string;
  entryOrderId: string;
  symbol: string;
  market: TradingMarket;
  direction: 'long' | 'short';
  quantity: number;
  entryPrice?: number | null;
  stopLossPrice?: number | null;
  takeProfitPrice?: number | null;
  trailingStopPct?: number | null;
  highWaterMark?: number | null;
  // Local order IDs; broker IDs are stored on the corresponding orders.
  stopLossOrderId?: string | null;
  takeProfitOrderId?: string | null;
  ocoGroupId: string;
  status: PositionProtectionStatus;
  createdAt: Date;
  updatedAt: Date;
}

export type OrderStatus =
  | 'handoff'
  | 'notify_only'
  | 'pending'
  | 'reconciliation'
  | 'submitted'
  | 'filled'
  | 'partial_filled'
  | 'failed'
  | 'cancelled';

export type FailureType =
  | 'retryable'
  | 'price_deviation'
  | 'insufficient_funds'
  | 'system_error';

export interface AICostLog {
  id: string;
  callType: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  newsItemId?: string;
  userId?: string;
  createdAt: Date;
}

