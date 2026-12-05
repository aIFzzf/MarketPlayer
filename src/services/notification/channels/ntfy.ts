import { config } from '../../../config';
import { NotificationUrgency } from '../../../models/user';
import { NotificationChannel } from '../types';
import { postNotification } from './http';

export const NTFY_PRIORITY: Record<NotificationUrgency, number> = { low: 1, normal: 3, high: 4, critical: 5 };
export const ntfyChannel: NotificationChannel = {
  name: 'ntfy',
  isConfigured: user => Boolean(user.ntfyTopic),
  async send(user, payload) {
    const url = `${(config.NTFY_SERVER_URL ?? 'https://ntfy.sh').replace(/\/$/, '')}/${encodeURIComponent(user.ntfyTopic!)}`;
    const tags = user.notificationPreferences?.ntfy?.tags ?? [payload.eventType === 'protection' ? 'rotating_light' : 'chart_with_upwards_trend'];
    const data = await postNotification(url, `${payload.title}\n\n${payload.body}`, {
      'Content-Type': 'text/plain; charset=utf-8', 'X-Priority': String(NTFY_PRIORITY[payload.urgency]),
      'X-Tags': tags.join(','), 'X-Click': payload.workbenchUrl,
      'X-Actions': JSON.stringify([{ action: 'view', label: 'Workbench', url: payload.workbenchUrl }]),
    });
    if (data.error) throw new Error('ntfy rejected notification');
    return typeof data.id === 'string' ? { messageId: data.id } : {};
  },
};
