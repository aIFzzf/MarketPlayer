import { config } from '../../../config';
import { isEmailConfigured, sendEmail } from '../../email/mailer';
import { escapeHtml } from '../formatting';
import { NotificationChannel } from '../types';

export const discordChannel: NotificationChannel = {
  name: 'discord', isConfigured: user => Boolean(user.discordUserId),
  send: async (user, payload) => user.discordUserId
    ? (await import('../../discord/bot')).sendSignalToUser(user.discordUserId, payload.body) : null,
};
export const feishuChannel: NotificationChannel = {
  name: 'feishu', isConfigured: user => Boolean(user.feishuOpenId && config.FEISHU_APP_ID),
  send: async (user, payload) => (await import('../../feishu/bot')).sendMessageToUser(user.feishuOpenId!, { text: payload.body }),
};
export const emailChannel: NotificationChannel = {
  name: 'email', isConfigured: user => Boolean(user.email && isEmailConfigured()),
  send: (user, payload) => sendEmail({ to: user.email!, subject: payload.title,
    html: `${escapeHtml(payload.body).replaceAll('\n', '<br>')}<p><a href="${escapeHtml(payload.workbenchUrl)}">Open Workbench</a></p>` }),
};
