import { Job } from 'bullmq';
import { ButtonStyle } from 'discord.js';
import { buildNormalSignalMessage, buildWarningSignalMessage } from '../src/services/discord/formatter';
import { buildNormalSignalCard, buildWarningSignalCard } from '../src/services/feishu/formatter';
import { buildSignalEmailHtml, buildWarningSignalEmailHtml } from '../src/services/email/formatter';
import { notifyOrderSucceeded, notifyOrderFailed, notifyProtectionUpdate, pushOrderNotification, pushSignalToUser } from '../src/services/notification/pusher';
import { processReminder, RemindJobData, remindQueue, remindWorker } from '../src/queues/remind-queue';
import { checkExpiredDeliveries } from '../src/services/scheduler/expiry-checker';
import { handleFeishuEvent } from '../src/services/feishu/handler';
import * as db from '../src/db/queries';
import { query } from '../src/db/postgres';
import { redisClient } from '../src/db/redis';
import { editMessage, sendSignalToUser } from '../src/services/discord/bot';
import { updateMessage, sendMessageToUser } from '../src/services/feishu/bot';
import { sendEmail, isEmailConfigured } from '../src/services/email/mailer';
import { getLatestPrice } from '../src/services/market-data';
import { publishTradingEvent } from '../src/services/notification/events';
import { stepAdjustAndConfirm } from '../src/queues/steps/order-interact';
import { Signal, SignalDelivery, RiskCheckResult } from '../src/models/signal';
import { Order, PositionProtection } from '../src/models/order';
import { User } from '../src/models/user';
import { AccountSnapshot } from '../src/models/position';
import { FeishuEvent } from '../src/services/feishu/types';

jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({ add: jest.fn(), getJob: jest.fn() })),
  Worker: jest.fn().mockImplementation((_queue, processor) => ({ on: jest.fn(), processor })),
}));
jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../src/config', () => ({ config: { REDIS_URL: 'redis://localhost:6379', FEISHU_APP_ID: 'app', PORT: 3000 } }));
jest.mock('../src/db/queries', () => ({ getUserById: jest.fn(), getOrder: jest.fn(), getSignal: jest.fn(), getDelivery: jest.fn() }));
jest.mock('../src/db/postgres', () => ({ query: jest.fn() }));
jest.mock('../src/db/redis', () => ({ redisClient: { del: jest.fn() } }));
jest.mock('../src/services/discord/bot', () => ({ editMessage: jest.fn(), sendSignalToUser: jest.fn() }));
jest.mock('../src/services/feishu/bot', () => ({ updateMessage: jest.fn(), sendMessageToUser: jest.fn() }));
jest.mock('../src/services/email/mailer', () => ({ sendEmail: jest.fn(), isEmailConfigured: jest.fn() }));
jest.mock('../src/services/market-data', () => ({ getLatestPrice: jest.fn() }));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
jest.mock('../src/queues/steps/order-interact', () => ({ stepAdjustAndConfirm: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const signal: Signal = { id: 'signal', symbol: 'AAPL', market: 'us', direction: 'long', confidence: 85,
  suggestedPositionPct: 12, stopLossPct: 5, takeProfitPct: 15, trailingStopPct: 3,
  reasoning: 'Earnings growth', status: 'sent', createdAt: new Date(), expiresAt: new Date(Date.now() + 900_000) };
const risk = { status: 'warning', warningMessages: ['Concentration risk', 'Volatile market'] } as RiskCheckResult;
const delivery = { id: 'delivery', signalId: signal.id, userId: 'user', orderToken: 'token', status: 'pending',
  sentAt: new Date(), riskCheckResult: risk, discordChannelId: 'channel', discordMessageId: 'discord-message',
  feishuMessageId: 'feishu-message' } as SignalDelivery;
const user = { id: 'user', discordUserId: 'discord-user', feishuOpenId: 'open-user', email: 'test@example.com',
  notificationChannels: ['discord', 'feishu', 'email'] } as User;
const order = { id: 'order', userId: user.id, symbol: signal.symbol, direction: 'buy', quantity: 20 } as Order;
const protection = { id: 'protection', userId: user.id, entryOrderId: order.id, symbol: signal.symbol, direction: 'long',
  quantity: 20, stopLossPrice: 95, takeProfitPrice: 115, trailingStopPct: 3, status: 'active' } as PositionProtection;
const account = {} as AccountSnapshot;

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(db.getUserById).mockResolvedValue(user);
  jest.mocked(db.getOrder).mockResolvedValue(order);
  jest.mocked(db.getSignal).mockResolvedValue(signal);
  jest.mocked(db.getDelivery).mockResolvedValue(delivery);
  jest.mocked(getLatestPrice).mockResolvedValue(101.25);
  jest.mocked(sendSignalToUser).mockResolvedValue({ messageId: 'new-discord', channelId: 'channel' });
  jest.mocked(sendMessageToUser).mockResolvedValue({ messageId: 'new-feishu' });
  jest.mocked(isEmailConfigured).mockReturnValue(true);
  jest.mocked(sendEmail).mockResolvedValue({ messageId: 'email' });
  jest.mocked(query).mockResolvedValue([]);
  jest.mocked(stepAdjustAndConfirm).mockResolvedValue({ kind: 'queued', orderToken: 'token' });
});

const templates = [
  ['Discord normal', (s: Signal, price?: number | null) => JSON.stringify(buildNormalSignalMessage(s, delivery, risk, account, price))],
  ['Discord warning', (s: Signal, price?: number | null) => JSON.stringify(buildWarningSignalMessage(s, delivery, risk, price))],
  ['Feishu normal', (s: Signal, price?: number | null) => JSON.stringify(buildNormalSignalCard(s, delivery, risk, account, price))],
  ['Feishu warning', (s: Signal, price?: number | null) => JSON.stringify(buildWarningSignalCard(s, delivery, risk, price))],
  ['Email normal', (s: Signal, price?: number | null) => buildSignalEmailHtml(s, delivery, risk, account, price).html],
  ['Email warning', (s: Signal, price?: number | null) => buildWarningSignalEmailHtml(s, delivery, risk, price).html],
] as const;

it.each(templates)('%s includes all SL/TP percentages and an optional live reference', (_name, render) => {
  const text = render(signal, 101.25);
  for (const expected of ['止损: 5%', '止盈: 15%', '移动止损: 3%', '参考价格: 101.25']) expect(text).toContain(expected);
  expect(render(signal)).not.toContain('参考价格:');
  expect(render(signal, NaN)).not.toContain('参考价格:');
  expect(render({ ...signal, stopLossPct: null, takeProfitPct: undefined, trailingStopPct: null })).toContain('止损: 未设置');
});

it.each([templates[1], templates[3]])('%s includes position, reasoning, and every risk warning', (_name, render) => {
  const text = render(signal);
  for (const expected of ['12%', signal.reasoning, ...risk.warningMessages]) expect(text).toContain(expected);
});

it('fetches one optional quote and shares it across all signal channels', async () => {
  await pushSignalToUser(user, signal, delivery, risk, account);
  expect(getLatestPrice).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(jest.mocked(sendSignalToUser).mock.calls)).toContain('参考价格: 101.25');
  expect(JSON.stringify(jest.mocked(sendMessageToUser).mock.calls)).toContain('参考价格: 101.25');
  expect(jest.mocked(sendEmail).mock.calls[0][0].html).toContain('参考价格: 101.25');
});

it('delivers signals even when the optional quote is unavailable', async () => {
  jest.mocked(getLatestPrice).mockRejectedValue(new Error('quote unavailable'));
  const result = await pushSignalToUser(user, signal, delivery, risk, account);
  expect(result).toHaveProperty('discord.messageId');
  expect(result).toHaveProperty('feishu.messageId');
  expect(result).toHaveProperty('email.messageId');
  expect(JSON.stringify(jest.mocked(sendMessageToUser).mock.calls)).not.toContain('参考价格:');
});

it('delivers signals to email-only users without attempting Discord', async () => {
  const result = await pushSignalToUser({ ...user, discordUserId: null, discordUsername: null,
    feishuOpenId: null, notificationChannels: ['email'] }, signal, delivery, risk, account);
  expect(result).toHaveProperty('email.messageId');
  expect(sendSignalToUser).not.toHaveBeenCalled();
  expect(sendMessageToUser).not.toHaveBeenCalled();
});

it.each(['https://broker.example/order?symbol=AAPL&qty=20', 'longbridge://trade/order?symbol=AAPL&qty=20', 'futunn://trade/order?code=AAPL'])('renders a clickable order CTA for %s on every channel', async deepLink => {
  await notifyOrderSucceeded(delivery, 'order', 'submitted', undefined, deepLink);
  const message = jest.mocked(editMessage).mock.calls[0][2];
  const button = message.components[0].toJSON().components[0];
  expect(button.style).toBe(ButtonStyle.Link);
  if (deepLink.startsWith('https:')) expect(button.url).toBe(deepLink);
  else {
    const launch = new URL(button.url);
    expect(launch.pathname).toBe('/api/broker-link');
    expect(launch.searchParams.get('url')).toBe(deepLink);
  }
  for (const value of ['AAPL', '买入', '数量: 20', '止损: 5%', '止盈: 15%']) expect(message.content).toContain(value);
  const card = jest.mocked(updateMessage).mock.calls[0][1];
  expect(card.elements[1].actions[0]).toMatchObject({ tag: 'button', url: deepLink });
  expect(jest.mocked(sendEmail).mock.calls[0][0].html).toContain(`href="${deepLink.replaceAll('&', '&amp;')}"`);
  expect(sendMessageToUser).not.toHaveBeenCalled();
});

it('uses the persisted deepLink and preserves executed price without a link', async () => {
  jest.mocked(db.getOrder).mockResolvedValueOnce({ ...order, deepLink: 'https://broker.example/order' });
  await notifyOrderSucceeded(delivery, 'order', 'submitted');
  expect(jest.mocked(editMessage).mock.calls[0][2].components).toHaveLength(1);
  await notifyOrderSucceeded(delivery, 'order', 'filled', 102);
  expect(jest.mocked(editMessage).mock.calls[1][2]).toMatchObject({ content: expect.stringContaining('成交均价: 102'), components: [] });
});

it('updates the original Feishu card and retains order recovery actions', async () => {
  await notifyOrderFailed(delivery, 'order', 'insufficient_funds', '余额不足');
  const [id, card] = jest.mocked(updateMessage).mock.calls[0];
  expect(id).toBe(delivery.feishuMessageId);
  expect(card.elements[1].actions).toEqual(expect.arrayContaining([
    expect.objectContaining({ value: { action: 'adjust', deliveryId: delivery.id, orderToken: delivery.orderToken } }),
  ]));
});

it('sends a new Feishu card when no previous message exists', async () => {
  await pushOrderNotification({ ...delivery, feishuMessageId: undefined }, 'submitted');
  expect(updateMessage).not.toHaveBeenCalled();
  expect(sendMessageToUser).toHaveBeenCalledWith(user.feishuOpenId, { card: expect.any(Object) });
});

it('isolates order channel failures and honors channel preferences', async () => {
  jest.mocked(editMessage).mockRejectedValue(new Error('Discord down'));
  await pushOrderNotification(delivery, 'submitted');
  expect(updateMessage).toHaveBeenCalled();
  expect(sendEmail).toHaveBeenCalled();
  jest.clearAllMocks();
  jest.mocked(db.getUserById).mockResolvedValue({ ...user, notificationChannels: ['email'] });
  await pushOrderNotification(delivery, 'submitted');
  expect(editMessage).not.toHaveBeenCalled();
  expect(updateMessage).not.toHaveBeenCalled();
  expect(sendEmail).toHaveBeenCalledTimes(1);
});

it.each([
  ['activated', '保护已激活'], ['stop_loss', '止损已触发'], ['take_profit', '止盈已触发'], ['trailing_stop', '移动止损已触发'],
] as const)('notifies all configured channels when protection is %s', async (event, label) => {
  await notifyProtectionUpdate(protection, event, 110);
  const text = jest.mocked(sendSignalToUser).mock.calls[0][1] as string;
  for (const value of [label, 'AAPL', '95', '115', '3%', '110', '数量: 20']) expect(text).toContain(value);
  expect(sendMessageToUser).toHaveBeenCalledWith(user.feishuOpenId, { text });
  expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: user.email, html: expect.stringContaining(label) }));
});

it('protection notification failures never escape into the trading engine', async () => {
  jest.mocked(db.getUserById).mockRejectedValue(new Error('DB unavailable'));
  await expect(notifyProtectionUpdate(protection, 'activated')).resolves.toBeUndefined();
});

const reminder = (data: RemindJobData) => processReminder({ data } as Job<RemindJobData>);
it.each([
  [{ deliveryId: delivery.id, discordUserId: user.discordUserId }, true, false],
  [{ deliveryId: delivery.id, feishuOpenId: user.feishuOpenId }, false, true],
  [{ deliveryId: delivery.id, discordUserId: user.discordUserId, feishuOpenId: user.feishuOpenId }, true, true],
] as const)('dispatches reminder recipients %j', async (data, discord, feishu) => {
  await reminder(data);
  expect(sendSignalToUser).toHaveBeenCalledTimes(discord ? 1 : 0);
  expect(sendMessageToUser).toHaveBeenCalledTimes(feishu ? 1 : 0);
  if (discord) expect(sendSignalToUser).toHaveBeenCalledWith(user.discordUserId, expect.stringContaining('30分钟提醒'));
  if (feishu) expect(sendMessageToUser).toHaveBeenCalledWith(user.feishuOpenId, { text: expect.stringContaining('30分钟提醒') });
});

it.each(['expired', 'confirmed', 'ignored'] as const)('skips reminders for %s deliveries', async status => {
  jest.mocked(db.getDelivery).mockResolvedValue({ ...delivery, status });
  await reminder({ deliveryId: delivery.id, discordUserId: user.discordUserId, feishuOpenId: user.feishuOpenId });
  expect(sendSignalToUser).not.toHaveBeenCalled();
  expect(sendMessageToUser).not.toHaveBeenCalled();
});

it('skips a missing delivery and wires the worker to the shared dispatcher', async () => {
  jest.mocked(db.getDelivery).mockResolvedValue(null);
  await reminder({ deliveryId: delivery.id, feishuOpenId: user.feishuOpenId });
  expect(sendMessageToUser).not.toHaveBeenCalled();
  expect((remindWorker as unknown as { processor: unknown }).processor).toBe(processReminder);
});

it('attempts Feishu despite Discord failure and reports null sends for queue retry', async () => {
  jest.mocked(sendSignalToUser).mockResolvedValue(null);
  await expect(reminder({ deliveryId: delivery.id, discordUserId: user.discordUserId, feishuOpenId: user.feishuOpenId })).rejects.toThrow('Discord reminder failed');
  expect(sendMessageToUser).toHaveBeenCalled();
  jest.mocked(sendMessageToUser).mockResolvedValue(null);
  await expect(reminder({ deliveryId: delivery.id, feishuOpenId: user.feishuOpenId })).rejects.toThrow('Feishu reminder failed');
});

it('expires both original cards, removes Feishu actions and cleans the token', async () => {
  jest.mocked(query).mockResolvedValue([{ ...delivery, status: 'expired' }]);
  await checkExpiredDeliveries();
  expect(editMessage).toHaveBeenCalledWith('channel', 'discord-message', expect.objectContaining({ components: [] }));
  expect(updateMessage).toHaveBeenCalledWith('feishu-message', { elements: [expect.objectContaining({ text: expect.objectContaining({ content: expect.stringContaining('已失效') }) })] });
  expect(redisClient.del).toHaveBeenCalledWith('order:token:token');
  expect(publishTradingEvent).toHaveBeenCalledWith('delivery', expect.objectContaining({ status: 'expired' }), user.id);
});

it('continues Feishu expiry sync after another channel fails and continues across Feishu failures', async () => {
  jest.mocked(query).mockResolvedValue([delivery, { ...delivery, id: 'second', feishuMessageId: 'second-card' }]);
  jest.mocked(editMessage).mockRejectedValue(new Error('Discord down'));
  jest.mocked(updateMessage).mockRejectedValueOnce(new Error('Feishu down'));
  await checkExpiredDeliveries();
  expect(updateMessage).toHaveBeenCalledTimes(2);
  expect(redisClient.del).toHaveBeenCalledTimes(2);
  expect(publishTradingEvent).toHaveBeenCalledTimes(2);
});

function actionEvent(action: string, extra: Record<string, unknown> = {}, option?: string): FeishuEvent {
  return { schema: '2.0', header: { event_type: 'card.action.trigger', event_id: 'event', create_time: '0', token: 'verification', app_id: 'app' },
    event: { open_id: user.feishuOpenId!, user_id: 'feishu-user', open_message_id: 'feishu-message',
    action: { tag: option === undefined ? 'button' : 'select_static', option,
      value: { action, deliveryId: delivery.id, orderToken: delivery.orderToken, ...extra } } } };
}

it('offers Feishu position adjustment, previews the choice and confirms only on an explicit click', async () => {
  await handleFeishuEvent(actionEvent('adjust'));
  const selector = jest.mocked(updateMessage).mock.calls[1][1];
  expect(selector.elements[1].actions[0]).toMatchObject({ tag: 'select_static', options: expect.any(Array) });
  expect(stepAdjustAndConfirm).not.toHaveBeenCalled();
  await handleFeishuEvent(actionEvent('adjust', {}, '7'));
  const preview = jest.mocked(updateMessage).mock.calls[3][1];
  expect(preview.elements[1].actions[0].value).toMatchObject({ action: 'adjust_confirm', positionPct: 7 });
  expect(stepAdjustAndConfirm).not.toHaveBeenCalled();
  await handleFeishuEvent(actionEvent('adjust_confirm', { positionPct: 7 }));
  expect(stepAdjustAndConfirm).toHaveBeenCalledWith(delivery.id, delivery.orderToken, 7);
  expect(JSON.stringify(jest.mocked(updateMessage).mock.calls.at(-1))).toContain('正在执行下单');
});

it('rejects expired Feishu adjustment tokens and preserves a retry after validation errors', async () => {
  await handleFeishuEvent(actionEvent('adjust', { orderToken: 'stale' }));
  expect(JSON.stringify(jest.mocked(updateMessage).mock.calls.at(-1))).toContain('已失效');
  expect(stepAdjustAndConfirm).not.toHaveBeenCalled();
  jest.mocked(stepAdjustAndConfirm).mockResolvedValue({ kind: 'validation_error', message: 'invalid position' });
  await handleFeishuEvent(actionEvent('adjust_confirm', { positionPct: 0 }));
  expect(JSON.stringify(jest.mocked(updateMessage).mock.calls.at(-1))).toContain('invalid position');
  expect(JSON.stringify(jest.mocked(updateMessage).mock.calls.at(-1))).toContain('select_static');
});

it('queues Feishu reminders with their own recipient and channel-specific job ID', async () => {
  await handleFeishuEvent(actionEvent('remind'));
  expect(remindQueue.add).toHaveBeenCalledWith('send-remind', { deliveryId: delivery.id, feishuOpenId: user.feishuOpenId },
    { delay: 30 * 60_000, jobId: `remind-feishu-${delivery.id}` });
});
