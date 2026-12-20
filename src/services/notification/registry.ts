import { NotificationChannelName, NotificationUrgency, preMarketNotificationsEnabled, User } from '../../models/user';
import { logger } from '../../utils/logger';
import { ChannelOverrides, DeliveryResult, DeliveryResults, NotificationChannel, NotificationPayload } from './types';
import { barkChannel } from './channels/bark';
import { ntfyChannel } from './channels/ntfy';
import { telegramChannel } from './channels/telegram';
import { webhookChannel } from './channels/webhook';
import { discordChannel, emailChannel, feishuChannel } from './channels/legacy';

const urgencyRank: Record<NotificationUrgency, number> = { low: 0, normal: 1, high: 2, critical: 3 };
export class NotificationRegistry {
  private readonly channels = new Map<NotificationChannelName, NotificationChannel>();
  register(channel: NotificationChannel): this { this.channels.set(channel.name, channel); return this; }
  async dispatch(user: User, payload: NotificationPayload, options: {
    channels?: NotificationChannelName[]; overrides?: ChannelOverrides; test?: boolean;
  } = {}): Promise<DeliveryResults> {
    const results: DeliveryResults = {};
    const failure: DeliveryResult = { status: 'failed', error: 'Delivery failed' };
    if (payload.eventType === 'pre_market') failure.outcomeUnknown = true;
    const enabled = user.notificationChannels ?? ['discord'];
    const preferences = user.notificationPreferences;
    await Promise.all([...new Set(options.channels ?? enabled)].map(async name => {
      try {
        const channel = this.channels.get(name);
        if (!enabled.includes(name) || !channel?.isConfigured(user)) {
          results[name] = { status: 'skipped', error: 'Channel is disabled or not configured' }; return;
        }
        if (!options.test && ((payload.eventType === 'pre_market' && !preMarketNotificationsEnabled(user)) ||
          preferences?.events?.[payload.eventType] === false ||
          (preferences?.minUrgency && urgencyRank[payload.urgency] < urgencyRank[preferences.minUrgency]))) {
          results[name] = { status: 'skipped', error: 'Filtered by notification preferences' }; return;
        }
        const receipt = await (options.overrides?.[name]?.() ?? channel.send(user, payload));
        results[name] = receipt === null ? { ...failure } : { ...receipt, status: 'sent' };
      } catch {
        // Transport errors can contain URLs, bot tokens and recipient credentials.
        logger.warn(`Notification delivery failed: channel=${name} user=${user.id}`);
        results[name] = { ...failure };
      }
    }));
    return results;
  }
}
export const notificationRegistry = new NotificationRegistry();
for (const channel of [discordChannel, feishuChannel, emailChannel, telegramChannel, barkChannel, ntfyChannel, webhookChannel]) {
  notificationRegistry.register(channel);
}
