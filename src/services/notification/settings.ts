import { z } from 'zod';
import { config } from '../../config';
import { NOTIFICATION_CHANNELS, User } from '../../models/user';
import { isEmailConfigured } from '../email/mailer';
import { normalizeBarkEndpoint } from './channels/bark';

function isPrivateOrReservedIpv4(a: number, b: number): boolean {
  return (
    a === 0 ||                          // 0.0.0.0/8
    a === 10 ||                         // 10.0.0.0/8
    a === 127 ||                        // 127.0.0.0/8 (loopback)
    (a === 169 && b === 254) ||         // 169.254.0.0/16 (link-local / cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 168) ||         // 192.168.0.0/16
    (a === 100 && b >= 64 && b <= 127)  // 100.64.0.0/10 (CGNAT / metadata)
  );
}

export function isBlockedSsrfHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  const bare = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
  if (!bare) return true;

  if (
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare.endsWith('.local') ||
    bare.endsWith('.internal')
  ) {
    return true;
  }

  const ipv4Match = bare.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map(Number);
    if (octets.some(o => o < 0 || o > 255)) return true;
    return isPrivateOrReservedIpv4(octets[0], octets[1]);
  }

  if (bare.includes(':')) {
    if (
      bare === '::1' ||
      bare === '::' ||
      bare === '0:0:0:0:0:0:0:1' ||
      bare === '0:0:0:0:0:0:0:0' ||
      /^fe[89ab][0-9a-f]:/i.test(bare) ||
      /^f[cd][0-9a-f]{2}:/i.test(bare)
    ) {
      return true;
    }
    const mappedHex = bare.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      return isPrivateOrReservedIpv4((hi >> 8) & 0xff, hi & 0xff);
    }
    const mappedDotted = bare.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i);
    if (mappedDotted) {
      return isPrivateOrReservedIpv4(Number(mappedDotted[1]), Number(mappedDotted[2]));
    }
  }

  return false;
}

const httpUrl = z.string().trim().max(2048).url().refine(value => {
  try {
    const url = new URL(value);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !isBlockedSsrfHost(url.hostname)
    );
  } catch { return false; }
}, 'Expected a public HTTP(S) URL without credentials, fragments, or private/loopback hosts');
export const notificationChannelsSchema = z.array(z.enum(NOTIFICATION_CHANNELS)).max(7)
  .refine(channels => new Set(channels).size === channels.length, 'Duplicate channels');
export const notificationPreferencesSchema = z.object({
  events: z.object({
    news: z.boolean().optional(),
    signal: z.boolean().optional(),
    order: z.boolean().optional(),
    protection: z.boolean().optional(),
    daily_review: z.boolean().optional(),
    dailyReview: z.boolean().optional(),
    pre_market: z.boolean().optional(),
    preMarket: z.boolean().optional(),
  }).strict().transform(events => {
    const { dailyReview, preMarket, ...rest } = events;
    const normalized = { ...rest };
    if (dailyReview !== undefined && normalized.daily_review === undefined) {
      normalized.daily_review = dailyReview;
    }
    if (preMarket !== undefined && normalized.pre_market === undefined) {
      normalized.pre_market = preMarket;
    }
    return normalized;
  }).optional(),
  minUrgency: z.enum(['low', 'normal', 'high', 'critical']).optional(),
  bark: z.object({ group: z.string().trim().min(1).max(100).optional(),
    sound: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional() }).strict().optional(),
  ntfy: z.object({ tags: z.array(z.string().regex(/^[a-zA-Z0-9_+-]{1,64}$/)).max(10).optional() }).strict().optional(),
  webhook: z.object({ format: z.enum(['json', 'wecom', 'dingtalk', 'slack']).optional() }).strict().optional(),
}).strict();
export const notificationSettingsSchema = z.object({
  notificationChannels: notificationChannelsSchema.optional(),
  email: z.string().trim().email().max(254).nullable().optional(),
  feishuOpenId: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,64}$/).nullable().optional(),
  telegramChatId: z.string().trim().regex(/^(?:-?\d{1,32}|@[a-zA-Z0-9_]{5,32})$/).nullable().optional(),
  // Accept endpoints and app sample URLs, or a key resolved against BARK_SERVER_URL.
  barkUrl: z.union([httpUrl, z.string().trim().regex(/^[a-zA-Z0-9_-]{1,256}$/)])
    .transform(normalizeBarkEndpoint).nullable().optional(),
  ntfyTopic: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).nullable().optional(),
  webhookUrl: httpUrl.nullable().optional(),
  notificationPreferences: notificationPreferencesSchema.optional(),
}).strict().refine(data => Object.keys(data).length > 0, 'At least one setting is required');

/** Masked values are display-only; PUT sends only fields the user actually changes. */
export function safeNotificationSettings(user: User) {
  const mask = (value: unknown) => value ? '********' : null;
  return {
    notificationChannels: user.notificationChannels ?? ['discord'],
    email: mask(user.email), feishuOpenId: mask(user.feishuOpenId), telegramChatId: mask(user.telegramChatId),
    barkUrl: mask(user.barkUrl), ntfyTopic: mask(user.ntfyTopic), webhookUrl: mask(user.webhookUrl),
    notificationPreferences: notificationPreferencesSchema.parse(user.notificationPreferences ?? {}),
    configured: {
      discord: Boolean(user.discordUserId), feishu: Boolean(user.feishuOpenId && config.FEISHU_APP_ID),
      email: Boolean(user.email && isEmailConfigured()), telegram: Boolean(user.telegramChatId && config.TELEGRAM_BOT_TOKEN),
      bark: Boolean(user.barkUrl), ntfy: Boolean(user.ntfyTopic), webhook: Boolean(user.webhookUrl),
    },
  };
}
