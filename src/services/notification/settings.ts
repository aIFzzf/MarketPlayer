import { z } from 'zod';
import { config } from '../../config';
import { NOTIFICATION_CHANNELS, User } from '../../models/user';
import { isEmailConfigured } from '../email/mailer';
import { normalizeBarkUrl } from './bark-url';

const httpUrl = z.string().trim().max(2048).url().refine(value => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
  } catch { return false; }
}, 'Expected an HTTP(S) URL without credentials or fragments');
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
  }).strict().transform(events => {
    const { dailyReview, ...rest } = events;
    if (dailyReview !== undefined && rest.daily_review === undefined) {
      return { ...rest, daily_review: dailyReview };
    }
    return rest;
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
    .transform(normalizeBarkUrl).nullable().optional(),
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
