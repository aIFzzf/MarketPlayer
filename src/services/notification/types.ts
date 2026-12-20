import { NotificationChannelName, NotificationEventType, NotificationUrgency, User } from '../../models/user';
export type { NotificationEventType } from '../../models/user';

export interface NotificationPayload {
  eventType: NotificationEventType;
  urgency: NotificationUrgency;
  title: string;
  body: string;
  deepLinkUrl: string;
  workbenchUrl: string;
  metadata: Record<string, unknown>;
}
export interface NotificationReceipt { messageId?: string; channelId?: string }
export interface NotificationChannel {
  name: NotificationChannelName;
  isConfigured(user: User): boolean;
  send(user: User, payload: NotificationPayload): Promise<NotificationReceipt | null>;
}
export interface DeliveryResult extends NotificationReceipt {
  status: 'sent' | 'failed' | 'skipped';
  error?: string;
  outcomeUnknown?: boolean;
}
export type DeliveryResults = Partial<Record<NotificationChannelName, DeliveryResult>>;
export type ChannelOverrides = Partial<Record<NotificationChannelName, () => Promise<NotificationReceipt | null>>>;
