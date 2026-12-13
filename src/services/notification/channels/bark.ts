import { config } from '../../../config';
import { NotificationChannel } from '../types';
import { normalizeBarkUrl } from '../bark-url';
import { postNotification } from './http';

const isLoopback = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.replace(/\.$/, ''));
function clickUrl(workbenchUrl: string, article: unknown): string {
  try {
    const external = new URL(String(article));
    if (!['http:', 'https:'].includes(external.protocol) || isLoopback(external) || external.username || external.password) return workbenchUrl;
    if (!workbenchUrl?.trim() || isLoopback(new URL(workbenchUrl))) return String(article);
  } catch { /* Invalid article links never replace the workbench URL. */ }
  return workbenchUrl;
}

export const barkChannel: NotificationChannel = {
  name: 'bark',
  isConfigured: user => Boolean(user.barkUrl),
  async send(user, payload) {
    const target = normalizeBarkUrl(user.barkUrl!);
    const url = /^https?:\/\//i.test(target) ? target
      : `${(config.BARK_SERVER_URL ?? 'https://api.day.app').replace(/\/$/, '')}/${encodeURIComponent(target)}`;
    const data = await postNotification(url, {
      title: payload.title, body: payload.body, url: clickUrl(payload.workbenchUrl, payload.metadata?.url),
      group: user.notificationPreferences?.bark?.group ?? `MarketPlayer ${payload.eventType === 'daily_review' ? '每日复盘' : payload.eventType}`,
      sound: user.notificationPreferences?.bark?.sound ?? 'default',
      level: ['high', 'critical'].includes(payload.urgency) ? 'timeSensitive' : 'active',
    });
    if (data.code !== undefined && data.code !== 200) throw new Error('Bark rejected notification');
    return {};
  },
};
