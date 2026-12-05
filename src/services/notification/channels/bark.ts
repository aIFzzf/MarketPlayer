import { config } from '../../../config';
import { NotificationChannel } from '../types';
import { postNotification } from './http';

export const barkChannel: NotificationChannel = {
  name: 'bark',
  isConfigured: user => Boolean(user.barkUrl),
  async send(user, payload) {
    const target = user.barkUrl!;
    const url = /^https?:\/\//i.test(target) ? target
      : `${(config.BARK_SERVER_URL ?? 'https://api.day.app').replace(/\/$/, '')}/${encodeURIComponent(target)}`;
    const data = await postNotification(url, {
      title: payload.title, body: payload.body, url: payload.workbenchUrl,
      group: user.notificationPreferences?.bark?.group ?? `MarketPlayer ${payload.eventType}`,
      sound: user.notificationPreferences?.bark?.sound ?? 'default',
      level: ['high', 'critical'].includes(payload.urgency) ? 'timeSensitive' : 'active',
    });
    if (data.code !== undefined && data.code !== 200) throw new Error('Bark rejected notification');
    return {};
  },
};
