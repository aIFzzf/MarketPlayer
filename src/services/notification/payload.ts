import { config } from '../../config';
import { NotificationEventType, NotificationUrgency } from '../../models/user';
import { NotificationPayload } from './types';

export function workbenchDeepLink(context: { market?: string; symbol?: string; signalId?: string } = {}): string {
  const url = new URL('/trade.html', config.PUBLIC_BASE_URL ?? `http://localhost:${config.PORT ?? 3000}`);
  for (const key of ['market', 'symbol', 'signalId'] as const) {
    if (context[key]) url.searchParams.set(key, context[key]);
  }
  return url.toString();
}
export function notificationUrgency(eventType: NotificationEventType, event?: string): NotificationUrgency {
  if (eventType === 'protection' && ['stop_loss', 'take_profit', 'trailing_stop'].includes(event ?? '')) return 'critical';
  return eventType === 'news' || eventType === 'daily_review' || eventType === 'pre_market' ? 'normal' : 'high';
}
export function createNotificationPayload(
  eventType: NotificationEventType, title: string, body: string,
  metadata: Record<string, unknown> = {},
): NotificationPayload {
  const context = Object.fromEntries(['market', 'symbol', 'signalId'].flatMap(key =>
    typeof metadata[key] === 'string' ? [[key, metadata[key]]] : []));
  const workbenchUrl = workbenchDeepLink(context);
  return { eventType, urgency: notificationUrgency(eventType, String(metadata.event ?? '')),
    title, body, deepLinkUrl: workbenchUrl, workbenchUrl, metadata };
}
