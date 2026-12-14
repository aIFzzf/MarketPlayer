import { config } from '../../../config';
import { escapeHtml } from '../formatting';
import { NotificationChannel } from '../types';
import { postNotification } from './http';

function isTelegramInlineUrlAllowed(raw?: string): boolean {
  if (!raw?.trim()) return false;
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    const host = url.hostname.toLowerCase().replace(/\.+$/, '');
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '127.0.0.1' ||
      host.startsWith('127.') ||
      host === '0.0.0.0' ||
      host === '[::1]' ||
      host === '::1'
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const telegramChannel: NotificationChannel = {
  name: 'telegram',
  isConfigured: user => Boolean(config.TELEGRAM_BOT_TOKEN && user.telegramChatId),
  async send(user, payload) {
    const body: Record<string, unknown> = {
      chat_id: user.telegramChatId,
      parse_mode: 'HTML',
      text: `<b>${escapeHtml(payload.title.slice(0, 200))}</b>\n${escapeHtml(payload.body.slice(0, 3800))}`,
      disable_notification: payload.urgency === 'low',
    };
    if (isTelegramInlineUrlAllowed(payload.workbenchUrl)) {
      body.reply_markup = { inline_keyboard: [[{ text: 'Open Workbench', url: payload.workbenchUrl }]] };
    }
    const data = await postNotification(`https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/sendMessage`, body);
    if (data.ok !== true) throw new Error('Telegram rejected notification');
    const result = data.result as { message_id?: number } | undefined;
    return result?.message_id == null ? {} : { messageId: String(result.message_id) };
  },
};
