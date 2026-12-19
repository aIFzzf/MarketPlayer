import { config } from '../../../config';
import { NotificationChannel } from '../types';
import { postNotification } from './http';

const BARK_SAMPLE_SUFFIX_RE = /\/(?:(?:title\/(?:subtitle\/)?body)|(?:这里改成你自己的推送内容|推送内容|标题\/内容))\/?$/i;

/**
 * Normalize Bark endpoint URLs:
 * - On official api.day.app (no custom base path), strip sample paths after /<deviceKey>.
 * - On self-hosted servers, preserve custom base paths (e.g. /bark/<key>) and only strip known sample suffixes.
 */
export function normalizeBarkEndpoint(target: string): string {
  target = target.trim();
  if (!/^https?:\/\//i.test(target)) return target;
  const url = new URL(target);
  if (/\/push\/?$/.test(url.pathname)) return target;

  if (url.hostname.toLowerCase() === 'api.day.app') {
    const match = url.pathname.match(/^\/([^/]+)\/.+/);
    if (!match) return target;
    url.pathname = `/${match[1]}`;
    return url.toString();
  }

  let decodedPath = url.pathname;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch { /* keep raw pathname */ }

  if (BARK_SAMPLE_SUFFIX_RE.test(decodedPath)) {
    const stripped = decodedPath.replace(BARK_SAMPLE_SUFFIX_RE, '');
    if (stripped && stripped !== '/') {
      url.pathname = stripped;
      return url.toString();
    }
  }

  return target;
}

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
    const target = normalizeBarkEndpoint(user.barkUrl!);
    const url = /^https?:\/\//i.test(target) ? target
      : `${(config.BARK_SERVER_URL ?? 'https://api.day.app').replace(/\/$/, '')}/${encodeURIComponent(target)}`;
    const data = await postNotification(url, {
      title: payload.title, body: payload.body, url: clickUrl(payload.workbenchUrl, payload.metadata?.url),
      group: user.notificationPreferences?.bark?.group ?? `MarketPlayer ${payload.eventType === 'daily_review' ? '每日复盘' : payload.eventType === 'pre_market' ? '盘前分析' : payload.eventType}`,
      sound: user.notificationPreferences?.bark?.sound ?? 'default',
      level: ['high', 'critical'].includes(payload.urgency) ? 'timeSensitive' : 'active',
    });
    if (data.code !== undefined && data.code !== 200) throw new Error('Bark rejected notification');
    return {};
  },
};
