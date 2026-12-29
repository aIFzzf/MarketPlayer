import { ChartMarket, TradingMarket } from '../types/market';

export const NOTIFICATION_CHANNELS = ['discord', 'feishu', 'email', 'telegram', 'bark', 'ntfy', 'webhook'] as const;
export type NotificationChannelName = typeof NOTIFICATION_CHANNELS[number];
export type NotificationEventType = 'news' | 'signal' | 'order' | 'protection' | 'daily_review' | 'pre_market';
export type NotificationUrgency = 'low' | 'normal' | 'high' | 'critical';

const SYNTHETIC_DISCORD_ID_RE = /^(?:paper-bt-|paper-backtest-|test_user_)/i;

/** Returns true for synthetic backtest or smoke-test user rows that must never receive notifications. */
export function isSyntheticUser(user: Pick<User, 'discordUserId'> | null | undefined): boolean {
  const discordId = typeof user?.discordUserId === 'string' ? user.discordUserId.trim() : '';
  return discordId.length > 0 && SYNTHETIC_DISCORD_ID_RE.test(discordId);
}

/** Filters active, non-synthetic subscribers with an enabled delivery channel and event opt-in. */
export function selectBroadcastSubscribers(
  users: readonly User[],
  eventType: NotificationEventType,
  options: { requireExplicitChannels?: boolean } = {},
): User[] {
  const requireExplicit = options.requireExplicitChannels ?? true;
  return users.filter(user => {
    if (!user.isActive || isSyntheticUser(user)) return false;
    const channels = requireExplicit ? user.notificationChannels : (user.notificationChannels ?? ['discord']);
    if (!Array.isArray(channels) || channels.length === 0) return false;
    return user.notificationPreferences?.events?.[eventType] !== false;
  });
}
export interface NotificationPreferences {
  events?: Partial<Record<NotificationEventType, boolean>>;
  minUrgency?: NotificationUrgency;
  bark?: { group?: string; sound?: string };
  ntfy?: { tags?: string[] };
  webhook?: { format?: 'json' | 'wecom' | 'dingtalk' | 'slack' };
}

type StoredEvents = NonNullable<NotificationPreferences['events']> & { preMarket?: boolean; dailyReview?: boolean };

/** Both spellings occur in stored preferences. An explicit opt-out always wins. */
export function normalizeNotificationEvents(events: StoredEvents): NonNullable<NotificationPreferences['events']> {
  if (!events || typeof events !== 'object' || Array.isArray(events)) return { pre_market: false };
  const { dailyReview, preMarket, ...canonical } = events;
  if (dailyReview !== undefined && canonical.daily_review === undefined) canonical.daily_review = dailyReview;
  if (preMarket !== undefined || canonical.pre_market !== undefined) {
    canonical.pre_market = (preMarket === undefined || preMarket === true) &&
      (canonical.pre_market === undefined || canonical.pre_market === true);
  }
  return canonical;
}

export function preMarketNotificationsEnabled(user: User): boolean {
  const events = user.notificationPreferences?.events;
  return events === undefined || normalizeNotificationEvents(events).pre_market !== false;
}
export type NotificationSettings = Pick<User, 'notificationChannels' | 'email' | 'feishuOpenId' |
  'telegramChatId' | 'barkUrl' | 'ntfyTopic' | 'webhookUrl' | 'notificationPreferences'>;
export interface User {
  id: string;
  discordUserId?: string | null;
  discordUsername?: string | null;
  feishuOpenId?: string | null;
  feishuUserId?: string;
  feishuUsername?: string;
  email?: string | null;
  telegramChatId?: string | null;
  barkUrl?: string | null;
  ntfyTopic?: string | null;
  webhookUrl?: string | null;
  notificationPreferences?: NotificationPreferences;
  notificationChannels: NotificationChannelName[];
  riskPreference: 'conservative' | 'balanced' | 'aggressive';
  customSinglePositionLimit?: number | null;
  customTotalPositionLimit?: number | null;
  customSingleOrderLimit?: number | null;
  maxDailyLossPct?: number | null;
  defaultStopLossPct?: number | null;
  defaultTakeProfitPct?: number | null;
  maxOpenPositions?: number | null;
  dailySignalLimit: number;
  riskAgreementSigned: boolean;
  riskAgreementSignedAt?: Date;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type RiskSettings = Pick<User, 'riskPreference' | 'customSinglePositionLimit' | 'customTotalPositionLimit' |
  'customSingleOrderLimit' | 'dailySignalLimit' | 'maxDailyLossPct' | 'defaultStopLossPct' |
  'defaultTakeProfitPct' | 'maxOpenPositions'>;

export interface RiskLimits {
  singlePositionLimit: number;  // 单标的上限 %
  totalPositionLimit: number;   // 总仓位上限 %
  singleOrderLimit: number;     // 单次下单上限 %
}

export const RISK_LIMITS_BY_PREFERENCE: Record<string, RiskLimits> = {
  conservative: { singlePositionLimit: 10, totalPositionLimit: 60, singleOrderLimit: 5 },
  balanced:     { singlePositionLimit: 20, totalPositionLimit: 80, singleOrderLimit: 10 },
  aggressive:   { singlePositionLimit: 30, totalPositionLimit: 95, singleOrderLimit: 20 },
};

export function getRiskLimits(user: User): RiskLimits {
  const defaults = RISK_LIMITS_BY_PREFERENCE[user.riskPreference];
  return {
    singlePositionLimit: user.customSinglePositionLimit ?? defaults.singlePositionLimit,
    totalPositionLimit: user.customTotalPositionLimit ?? defaults.totalPositionLimit,
    singleOrderLimit: user.customSingleOrderLimit ?? defaults.singleOrderLimit,
  };
}

export interface BrokerAccount {
  bindingId?: string;
  id: string;
  userId: string;
  broker: 'futu' | 'longbridge' | 'a_stock' | 'binance';
  encryptedCredentials: string;
  isActive: boolean;
  lastConnectedAt?: Date;
  createdAt: Date;
}

export interface ManualPosition {
  id: string;
  userId: string;
  symbol: string;
  market: TradingMarket;
  quantity: number;
  avgCost?: number;
  updatedAt: Date;
}

export interface WatchlistItem {
  id: string;
  userId: string;
  symbol: string;
  market: ChartMarket;
  alias: string | null;
  createdAt: Date;
}

export interface TradingRule {
  id: string;
  userId: string;
  name: string;
  symbol: string;
  market: TradingMarket;
  conditionType: string;
  conditionParams: Record<string, unknown>;
  actionType: string;
  direction: 'buy' | 'sell';
  positionPct: number;
  stopLossPct: number | null;
  takeProfitPct: number | null;
  trailingStopPct: number | null;
  dryRun: boolean;
  enabled: boolean;
  lastTriggeredAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

