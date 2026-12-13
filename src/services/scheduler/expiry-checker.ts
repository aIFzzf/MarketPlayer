import cron from 'node-cron';
import { query } from '../../db/postgres';
import { redisClient } from '../../db/redis';
import { editMessage } from '../discord/bot';
import { updateMessage } from '../feishu/bot';
import { SignalDelivery } from '../../models/signal';
import { publishTradingEvent } from '../notification/events';
import { logger } from '../../utils/logger';

// 构建失效消息
function buildExpiredMessage() {
  return {
    content: '⏱️ 本参考已失效',
    embeds: [{
      color: 0x888888,
      title: '⏱️ 参考已失效',
      description: '本参考已超过15分钟未确认，市场行情可能已发生变化，请重新评估。',
    }],
    components: [],
  };
}

// Claim only pending rows. PostgreSQL rechecks this predicate if confirmation
// wins the row lock first, so expiry cannot overwrite a confirmed delivery.
export async function checkExpiredDeliveries(): Promise<void> {
  const expiredDeliveries = await query<SignalDelivery>(`
    UPDATE signal_deliveries d SET status = 'expired', expired_at = NOW()
    FROM signals s
    WHERE d.signal_id = s.id AND d.status = 'pending'
      AND (s.expires_at <= NOW() OR d.sent_at < NOW() - INTERVAL '15 minutes')
    RETURNING d.*
  `);
  for (const delivery of expiredDeliveries) {
    publishTradingEvent('delivery', delivery, delivery.userId);
    // A failed message edit must not suppress other expiry events or token cleanup.
    if (delivery.discordMessageId && delivery.discordChannelId) {
      try {
        await editMessage(delivery.discordChannelId, delivery.discordMessageId, buildExpiredMessage());
      } catch (error) { logger.warn(`Failed to edit expired delivery ${delivery.id}`, error); }
    }
    if (delivery.orderToken) {
      try { await redisClient.del(`order:token:${delivery.orderToken}`); }
      catch (error) { logger.warn(`Failed to clean expired token for ${delivery.id}`, error); }
    }
    if (delivery.feishuMessageId) {
      try {
        await updateMessage(delivery.feishuMessageId, { elements: [
          { tag: 'div', text: { tag: 'plain_text', content: '⏱️ 本参考已失效，市场行情可能已发生变化，请重新评估。' } },
        ] });
      } catch (error) { logger.warn(`Failed to edit expired Feishu delivery ${delivery.id}`, error); }
    }
    logger.info(`Delivery ${delivery.id} expired`);
  }
}

export function startExpiryChecker() {
  const task = cron.schedule('* * * * *', async () => {
    try { await checkExpiredDeliveries(); }
    catch (error) { logger.error('Error in expiry checker:', error); }
  });
  logger.info('Expiry checker started');
  return task;
}
