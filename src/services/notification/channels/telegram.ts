import { config } from '../../../config';
import { escapeHtml } from '../formatting';
import { NotificationChannel } from '../types';
import { postNotification } from './http';

export const telegramChannel: NotificationChannel = {
  name: 'telegram',
  isConfigured: user => Boolean(config.TELEGRAM_BOT_TOKEN && user.telegramChatId),
  async send(user, payload) {
    const data = await postNotification(`https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      chat_id: user.telegramChatId, parse_mode: 'HTML',
      text: `<b>${escapeHtml(payload.title.slice(0, 200))}</b>\n${escapeHtml(payload.body.slice(0, 3800))}`,
      disable_notification: payload.urgency === 'low',
      reply_markup: { inline_keyboard: [[{ text: 'Open Workbench', url: payload.workbenchUrl }]] },
    });
    if (data.ok !== true) throw new Error('Telegram rejected notification');
    const result = data.result as { message_id?: number } | undefined;
    return result?.message_id == null ? {} : { messageId: String(result.message_id) };
  },
};
