import { NotificationChannel, NotificationPayload } from '../types';
import { postNotification } from './http';

export function webhookBody(payload: NotificationPayload, format = 'json'): unknown {
  const text = `${payload.title}\n${payload.body}\n${payload.workbenchUrl}`;
  switch (format) {
    case 'wecom': return { msgtype: 'text', text: { content: text } };
    case 'dingtalk': return { msgtype: 'text', text: { content: text } };
    case 'slack': return { text };
    default: return payload;
  }
}
export const webhookChannel: NotificationChannel = {
  name: 'webhook',
  isConfigured: user => Boolean(user.webhookUrl),
  async send(user, payload) {
    const data = await postNotification(user.webhookUrl!, webhookBody(payload, user.notificationPreferences?.webhook?.format));
    if ((data.errcode !== undefined && data.errcode !== 0) || data.ok === false) throw new Error('Webhook rejected notification');
    return {};
  },
};
