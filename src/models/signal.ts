import { TradingMarket, Market } from '../types/market';

export interface SignalResearch {
  model: string;
  promptHash: string;
  source?: string;
  referencePrice?: number;
  quoteAt?: number;
  suggestedPrice?: number;
}

export interface Signal {
  research?: SignalResearch;
  id: string;
  newsItemId?: string;
  symbol: string;
  market: TradingMarket;
  direction: 'long' | 'short';
  confidence: number;           // 0-100
  suggestedPositionPct: number;
  stopLossPct?: number | null;
  takeProfitPct?: number | null;
  trailingStopPct?: number | null;
  reasoning: string;
  status: 'generated' | 'sent' | 'expired' | 'cancelled';
  createdAt: Date;
  expiresAt: Date;
}

export interface SignalDelivery {
  queuedIntent?: import('../services/trading/queued-intent').QueuedIntent | null;
  id: string;
  signalId: string;
  userId: string;
  discordMessageId?: string;
  discordChannelId?: string;
  feishuMessageId?: string;
  orderToken: string;
  riskCheckResult: RiskCheckResult;
  status: DeliveryStatus;
  confirmedAt?: Date;
  ignoredAt?: Date;
  expiredAt?: Date;
  overrideRiskWarning: boolean;
  overrideRiskWarningAt?: Date;
  adjustedPositionPct?: number;
  sentAt: Date;
}

export type DeliveryStatus =
  | 'handoff'
  | 'notify_only'
  | 'pending'
  | 'reconciliation'
  | 'sent'
  | 'confirmed'
  | 'ignored'
  | 'expired'
  | 'order_placed'
  | 'order_failed'
  | 'completed';

export interface RiskCheckResult {
  dailyLossPassed?: boolean;
  dailyLossPct?: number;
  status: 'pass' | 'warning' | 'blocked';
  currentSinglePositionPct: number;
  projectedSinglePositionPct: number;
  currentTotalPositionPct: number;
  projectedTotalPositionPct: number;
  availableCash: number;
  singlePositionLimit: number;
  totalPositionLimit: number;
  warningMessages: string[];
  blockReasons: string[];
  dataSource: 'live' | 'cache';
  checkedAt: Date;
  coverageNote: string;
}

export interface NewsItem {
  eventKey?: string | null;
  firstRevision?: boolean;
  id: string;
  source: string;
  externalId?: string;
  title: string;
  content?: string;
  url?: string;
  market: Market;
  symbols?: string[];
  triggerType?: string;
  aiSummary?: string;
  aiImpactAnalysis?: string;
  aiProcessed: boolean;
  aiProcessedAt?: Date;
  publishedAt: Date;
  createdAt: Date;
}

