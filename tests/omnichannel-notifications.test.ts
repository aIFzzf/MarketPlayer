import axios from 'axios';
import express from 'express';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import { Server } from 'http';
import { readFileSync } from 'fs';
import path from 'path';
import tradeRouter from '../src/api/routes/trade';
import * as db from '../src/db/queries';
import { queryOne, getPool } from '../src/db/postgres';
import { migrationFiles, runMigrations } from '../src/db/migrations/runner';
import { NotificationChannelName, User } from '../src/models/user';
import { Signal, SignalDelivery, NewsItem, RiskCheckResult } from '../src/models/signal';
import { PositionProtection } from '../src/models/order';
import { AccountSnapshot } from '../src/models/position';
import { barkChannel } from '../src/services/notification/channels/bark';
import { ntfyChannel } from '../src/services/notification/channels/ntfy';
import { telegramChannel } from '../src/services/notification/channels/telegram';
import { webhookChannel } from '../src/services/notification/channels/webhook';
import { NotificationRegistry } from '../src/services/notification/registry';
import { createNotificationPayload, workbenchDeepLink } from '../src/services/notification/payload';
import { pushNotification, pushSignalToUser, pushRawNewsToSubscribers, pushNewsOnlyToUser, pushOrderNotification, notifyProtectionUpdate } from '../src/services/notification/pusher';
import { sendSignalToUser } from '../src/services/discord/bot';
import { sendEmail } from '../src/services/email/mailer';
import { getLatestPrice } from '../src/services/market-data';
import { pushDailyMarketReview, DailyMarketReview } from '../src/services/market-data/daily-review';
import { notificationPreferencesSchema } from '../src/services/notification/settings';

import { redisClient } from '../src/db/redis';
jest.mock('../src/db/redis', () => ({ redisClient: { set: jest.fn(async () => 'OK') } }));
jest.mock('axios');
jest.mock('../src/config', () => ({ config: {
  JWT_SECRET: 'notification-test-secret-at-least-32-characters', PUBLIC_BASE_URL: 'https://market.example',
  BARK_SERVER_URL: 'https://bark.example', NTFY_SERVER_URL: 'https://ntfy.example',
  TELEGRAM_BOT_TOKEN: 'private-bot-token', FEISHU_APP_ID: 'app',
} }));
jest.mock('../src/db/postgres', () => ({ query: jest.fn(), queryOne: jest.fn(), getPool: jest.fn() }));
jest.mock('../src/db/migrations/validate-pre-market', () => ({ validatePreMarket: jest.fn() }));
jest.mock('../src/db/migrations/validate-order-safety', () => ({ validateOrderSafetySchema: jest.fn() }));
jest.mock('../src/db/migrations/validate-control-plane', () => ({ validateControlPlaneSchema: jest.fn() }));
jest.mock('../src/db/migrations/validate-iteration-goals', () => ({ validateIterationGoalsSchema: jest.fn() }));
jest.mock('../src/db/queries', () => ({ ...jest.requireActual('../src/db/queries'), getUserById: jest.fn(), getAllUsers: jest.fn() }));
jest.mock('../src/services/discord/bot', () => ({ sendSignalToUser: jest.fn(), editMessage: jest.fn() }));
jest.mock('../src/services/feishu/bot', () => ({ sendMessageToUser: jest.fn(), updateMessage: jest.fn() }));
jest.mock('../src/services/email/mailer', () => ({ sendEmail: jest.fn(), isEmailConfigured: () => true }));
jest.mock('../src/services/market-data', () => ({ getLatestPrice: jest.fn(), getQuote: jest.fn() }));
jest.mock('../src/services/market-data/analysis', () => ({ getMarketAnalysis: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/notification/events', () => ({ publishTradingEvent: jest.fn() }));
jest.mock('../src/services/trading', () => ({ TradeError: class extends Error {
  constructor(public status: number, message: string) { super(message); }
} }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const owner = '00000000-0000-4000-8000-000000000001';
const secret = 'notification-test-secret-at-least-32-characters';
const user = { id: owner, discordUserId: 'discord-user', isActive: true, email: 'secret@example.com',
  feishuOpenId: 'private-open-id', telegramChatId: '-100123456', barkUrl: 'private-bark-key',
  ntfyTopic: 'private-topic', webhookUrl: 'https://hooks.example/private-token',
  notificationChannels: ['discord', 'feishu', 'email', 'telegram', 'bark', 'ntfy', 'webhook'],
  notificationPreferences: {},
} as User;
const payload = createNotificationPayload('signal', 'AAPL <buy>', 'Risk & reward', {
  market: 'us', symbol: 'BRK/B & Co', signalId: 'signal/1',
});
const post = jest.mocked(axios.post);
beforeEach(() => {
  jest.clearAllMocks();
  post.mockResolvedValue({ data: { ok: true, code: 200, id: 'ntfy-id', result: { message_id: 123 } } });
  jest.mocked(db.getUserById).mockResolvedValue(user);
  jest.mocked(queryOne).mockResolvedValue(user);
  jest.mocked(sendSignalToUser).mockResolvedValue({ messageId: 'discord', channelId: 'dm' });
  jest.mocked(sendEmail).mockResolvedValue({ messageId: 'email' });
  jest.mocked(getLatestPrice).mockResolvedValue(123);
});

it('P06 preserves an explicit pre-market opt-out across spellings without filtering unrelated events', async () => {
  const mobile = { ...user, notificationChannels: ['webhook', 'email'] as NotificationChannelName[] };
  const report = createNotificationPayload('pre_market', '盘前', 'test');
  for (const events of [{ pre_market: false }, { preMarket: false }, { pre_market: true, preMarket: false },
    { pre_market: false, preMarket: true }]) {
    const notificationPreferences = notificationPreferencesSchema.parse({ events: { ...events, signal: true } });
    expect(notificationPreferences.events).toEqual({ pre_market: false, signal: true });
    expect(await pushNotification({ ...mobile, notificationPreferences }, report)).toMatchObject({
      webhook: { status: 'skipped' }, email: { status: 'skipped' },
    });
  }
  expect(post).not.toHaveBeenCalled(); expect(sendEmail).not.toHaveBeenCalled();
  expect(await pushNotification({ ...mobile, notificationPreferences: { events: { pre_market: false } } }, payload))
    .toMatchObject({ webhook: { status: 'sent' }, email: { status: 'sent' } });
});

it('P10 marks missing pre-market receipts as uncertain without exposing transport errors', async () => {
  const mobile = { ...user, notificationChannels: ['webhook', 'email'] as NotificationChannelName[] };
  post.mockRejectedValueOnce(new Error('private-token'));
  const result = await pushNotification(mobile, createNotificationPayload('pre_market', '盘前', 'test'));
  expect(result).toMatchObject({ webhook: { status: 'failed', outcomeUnknown: true }, email: { status: 'sent' } });
  expect(JSON.stringify(result)).not.toContain('private-token');
});

it('enables daily reviews by default, honors explicit opt-out and persists the event preference', async () => {
  const mobile = { ...user, notificationChannels: ['webhook', 'bark', 'email'] as NotificationChannelName[] };
  const review = { generatedAt: new Date().toISOString(), title: '每日市场复盘', summaryText: '【大宗商品】黄金上涨',
    sections: [], benchmarksCount: 20 } as DailyMarketReview;
  expect(await pushDailyMarketReview(mobile, review)).toMatchObject({ webhook: { status: 'sent' }, bark: { status: 'sent' }, email: { status: 'sent' } });
  expect(post).toHaveBeenCalledWith(mobile.webhookUrl, expect.objectContaining({ eventType: 'daily_review',
    urgency: 'normal', title: review.title, body: review.summaryText }), expect.any(Object));
  expect(post).toHaveBeenCalledWith('https://bark.example/private-bark-key', expect.objectContaining({ group: 'MarketPlayer 每日复盘' }), expect.any(Object));
  expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ subject: review.title, html: expect.stringContaining('每日复盘') }));
  post.mockClear(); jest.mocked(sendEmail).mockClear();
  const preferences = notificationPreferencesSchema.parse({ events: { daily_review: false } });
  expect(preferences.events?.daily_review).toBe(false);
  expect(await pushDailyMarketReview({ ...mobile, notificationPreferences: preferences }, review)).toMatchObject({
    webhook: { status: 'skipped' }, bark: { status: 'skipped' }, email: { status: 'skipped' },
  });
  expect(post).not.toHaveBeenCalled(); expect(sendEmail).not.toHaveBeenCalled();
  expect(await pushDailyMarketReview({ ...mobile, notificationPreferences: { minUrgency: 'high' } }, review)).toMatchObject({ webhook: { status: 'skipped' } });
});

it('generates one encoded workbench link without identity or trading tokens', () => {
  const url = new URL(payload.workbenchUrl);
  expect(url.origin + url.pathname).toBe('https://market.example/trade.html');
  expect([...url.searchParams]).toEqual([['market', 'us'], ['symbol', 'BRK/B & Co'], ['signalId', 'signal/1']]);
  expect(payload.deepLinkUrl).toBe(payload.workbenchUrl);
  expect(workbenchDeepLink()).toBe('https://market.example/trade.html');
});

it.each(['low', 'normal', 'high', 'critical'] as const)('posts Bark %s urgency with group, sound and click URL', async urgency => {
  await barkChannel.send({ ...user, notificationPreferences: { bark: { group: 'Trading', sound: 'alarm' } } }, { ...payload, urgency });
  expect(post).toHaveBeenCalledWith('https://bark.example/private-bark-key', {
    title: payload.title, body: payload.body, url: payload.workbenchUrl, group: 'Trading', sound: 'alarm',
    level: ['high', 'critical'].includes(urgency) ? 'timeSensitive' : 'active',
  }, expect.objectContaining({ timeout: 10000, maxRedirects: 0 }));
});
it('accepts a full self-hosted Bark endpoint and rejects a provider error', async () => {
  post.mockResolvedValue({ data: { code: 400 } });
  await expect(barkChannel.send({ ...user, barkUrl: 'https://self.example/key' }, payload)).rejects.toThrow('Bark');
  expect(post.mock.calls[0][0]).toBe('https://self.example/key');
});
const barkEndpoints = [
  ['https://api.day.app/device/title/body', 'https://api.day.app/device'],
  ['https://api.day.app/device/这里改成你自己的推送内容', 'https://api.day.app/device'],
  ['http://self.example:8080/device/title/subtitle/body', 'http://self.example:8080/device'],
  ['https://self.example/device/title/body?sound=alarm', 'https://self.example/device?sound=alarm'],
  ['https://self.example/device', 'https://self.example/device'],
  ['https://self.example/push', 'https://self.example/push'],
  ['https://self.example/device/push', 'https://self.example/device/push'],
  ['http://self.example:8080/api/push/', 'http://self.example:8080/api/push/'],
  ['https://self.example/bark/myDeviceKey', 'https://self.example/bark/myDeviceKey'],
  ['https://self.example/api/v1/bark/myDeviceKey', 'https://self.example/api/v1/bark/myDeviceKey'],
  ['https://self.example/bark/myDeviceKey/title/body', 'https://self.example/bark/myDeviceKey'],
];
it.each(barkEndpoints)('posts JSON content to normalized Bark endpoint %s', async (barkUrl, endpoint) => {
  await barkChannel.send({ ...user, barkUrl }, payload);
  expect(post).toHaveBeenCalledWith(endpoint, expect.objectContaining({
    title: payload.title, body: payload.body, url: payload.workbenchUrl,
  }), expect.any(Object));
});
it.each([
  'http://localhost:3000/trade.html', 'http://127.0.0.1:8080/trade.html',
  'https://LOCALHOST/trade.html', 'http://[::1]:3000/trade.html', '', undefined,
])('prefers an external Bark article link for local or missing workbench %s', async workbenchUrl => {
  const article = 'https://news.example/article?id=123';
  await barkChannel.send(user, { ...payload, workbenchUrl: workbenchUrl!, metadata: { url: article } });
  expect(post.mock.calls[0][1]).toMatchObject({ url: article });
});
it('keeps a public workbench link even when an external article is available', async () => {
  await barkChannel.send(user, { ...payload, metadata: { url: 'http://news.example/article' } });
  expect(post.mock.calls[0][1]).toMatchObject({ url: payload.workbenchUrl });
});
it.each([undefined, '', 'invalid', 'javascript:alert(1)', 'file:///tmp/article',
  'https://localhost/article', 'http://127.0.0.1/article', 'https://user:pass@news.example/article'])
('keeps the workbench link for an invalid or local article %s', async article => {
  const workbenchUrl = 'http://localhost:3000/trade.html';
  await barkChannel.send(user, { ...payload, workbenchUrl, metadata: { url: article } });
  expect(post.mock.calls[0][1]).toMatchObject({ url: workbenchUrl });
});
it.each([['low', 1], ['normal', 3], ['high', 4], ['critical', 5]] as const)('posts ntfy %s priority %s with view action', async (urgency, priority) => {
  await expect(ntfyChannel.send(user, { ...payload, urgency })).resolves.toEqual({ messageId: 'ntfy-id' });
  expect(post).toHaveBeenCalledWith('https://ntfy.example/private-topic', expect.stringContaining(payload.body), expect.objectContaining({
    headers: expect.objectContaining({ 'X-Priority': String(priority), 'X-Click': payload.workbenchUrl,
      'X-Tags': 'chart_with_upwards_trend',
      'X-Actions': JSON.stringify([{ action: 'view', label: 'Workbench', url: payload.workbenchUrl }]),
    }),
  }));
});
it('supports custom ntfy tags', async () => {
  await ntfyChannel.send({ ...user, notificationPreferences: { ntfy: { tags: ['warning', 'moneybag'] } } }, payload);
  expect(post.mock.calls[0][2]?.headers).toMatchObject({ 'X-Tags': 'warning,moneybag' });
});
it('escapes Telegram HTML and attaches a workbench URL button', async () => {
  await expect(telegramChannel.send(user, payload)).resolves.toEqual({ messageId: '123' });
  expect(post).toHaveBeenCalledWith('https://api.telegram.org/botprivate-bot-token/sendMessage', {
    chat_id: user.telegramChatId, parse_mode: 'HTML', text: '<b>AAPL &lt;buy&gt;</b>\nRisk &amp; reward',
    disable_notification: false,
    reply_markup: { inline_keyboard: [[{ text: 'Open Workbench', url: payload.workbenchUrl }]] },
  }, expect.any(Object));
});
it('silences low-urgency Telegram messages and detects API failures over HTTP 200', async () => {
  post.mockResolvedValue({ data: { ok: false, description: 'private-token' } });
  await expect(telegramChannel.send(user, { ...payload, urgency: 'low' })).rejects.toThrow('Telegram');
  expect(post.mock.calls[0][1]).toMatchObject({ disable_notification: true });
});
it.each([
  'http://localhost:3000/trade.html',
  'http://127.0.0.1:3000/trade.html',
  'http://[::1]:3000/trade.html',
])('omits Telegram reply_markup inline URL button for loopback workbench URL %s', async workbenchUrl => {
  await expect(telegramChannel.send(user, { ...payload, workbenchUrl })).resolves.toEqual({ messageId: '123' });
  expect(post.mock.calls[0][1]).not.toHaveProperty('reply_markup');
});
it.each(['json', 'wecom', 'dingtalk', 'slack'] as const)('supports %s webhook format', async format => {
  await webhookChannel.send({ ...user, notificationPreferences: { webhook: { format } } }, payload);
  const body = post.mock.calls[0][1];
  if (format === 'json') expect(body).toEqual(payload);
  else if (format === 'slack') expect(body).toEqual({ text: expect.stringContaining(payload.workbenchUrl) });
  else expect(body).toEqual({ msgtype: 'text', text: { content: expect.stringContaining(payload.workbenchUrl) } });
});
it('detects webhook application-level delivery failures', async () => {
  post.mockResolvedValue({ data: { errcode: 40001 } });
  await expect(webhookChannel.send(user, payload)).rejects.toThrow('Webhook');
});
it('fans out to every enabled channel and isolates transport failures without leaking secrets', async () => {
  post.mockImplementation(async url => {
    if (String(url).includes('bark.example')) throw new Error('secret transport private-bark-key');
    return { data: { ok: true, result: { message_id: 123 }, id: 'ntfy-id' } };
  });
  const result = await pushNotification(user, payload);
  expect(Object.keys(result)).toHaveLength(7);
  expect(result.bark).toEqual({ status: 'failed', error: 'Delivery failed' });
  for (const name of ['telegram', 'ntfy', 'webhook', 'email', 'discord'] as const) expect(result[name]?.status).toBe('sent');
  expect(JSON.stringify(result)).not.toContain('private-bark-key');
});
it('allows pluggable channels, deduplicates sends and reports null receipts and missing configuration', async () => {
  const send = jest.fn().mockResolvedValue(null);
  const registry = new NotificationRegistry().register({ name: 'bark', isConfigured: () => true, send });
  const result = await registry.dispatch(user, payload, { channels: ['bark', 'bark', 'telegram'] });
  expect(send).toHaveBeenCalledTimes(1);
  expect(result.bark?.status).toBe('failed');
  expect(result.telegram?.status).toBe('skipped');
});
it('honors event and urgency preferences while test pushes bypass filters', async () => {
  const filtered = { ...user, notificationChannels: ['bark'] as NotificationChannelName[],
    notificationPreferences: { events: { news: false }, minUrgency: 'critical' as const } };
  const news = createNotificationPayload('news', 'News', 'Body');
  expect((await pushNotification(filtered, news)).bark?.status).toBe('skipped');
  expect((await pushNotification(filtered, payload)).bark?.status).toBe('skipped');
  expect(post).not.toHaveBeenCalled();
  expect((await pushNotification(filtered, news, { test: true })).bark?.status).toBe('sent');
});
it('skips disabled and unconfigured channels', async () => {
  const result = await pushNotification({ ...user, barkUrl: null, notificationChannels: ['bark'] }, payload, { channels: ['bark', 'telegram'] });
  expect(result.bark?.status).toBe('skipped');
  expect(result.telegram?.status).toBe('skipped');
  expect(post).not.toHaveBeenCalled();
});
it('dispatches signals, news and orders through mobile channels with matching urgency and links', async () => {
  const mobile = { ...user, notificationChannels: ['webhook'] as NotificationChannelName[] };
  jest.mocked(db.getUserById).mockResolvedValue(mobile);
  const signal = { id: 'signal', symbol: 'AAPL', market: 'us', direction: 'long', suggestedPositionPct: 10, reasoning: 'Growth' } as Signal;
  const delivery = { id: 'delivery', signalId: signal.id, userId: owner } as SignalDelivery;
  jest.mocked(queryOne).mockResolvedValue(signal);
  await pushSignalToUser(mobile, signal, delivery, { warningMessages: [] } as unknown as RiskCheckResult, {} as AccountSnapshot);
  await pushNewsOnlyToUser(mobile, { id: 'news', title: 'Apple raises earnings guidance', market: 'us', symbols: ['AAPL'] } as NewsItem,
    { summary: 'Summary', impact: 'Impact', sentiment: 'positive', importance: 'high' });
  await pushOrderNotification(delivery, 'Order filled');
  expect(post.mock.calls.map(call => call[1])).toEqual([
    expect.objectContaining({ eventType: 'signal', urgency: 'high', workbenchUrl: 'https://market.example/trade.html?market=us&symbol=AAPL&signalId=signal' }),
    expect.objectContaining({ eventType: 'news', urgency: 'normal', workbenchUrl: 'https://market.example/trade.html?market=us&symbol=AAPL' }),
    expect.objectContaining({ eventType: 'order', urgency: 'high', workbenchUrl: 'https://market.example/trade.html?market=us&symbol=AAPL&signalId=signal' }),
  ]);
});
it.each(['stop_loss', 'take_profit', 'trailing_stop', 'activated', 'closed'] as const)('maps protection %s urgency and mobile symbol links', async event => {
  jest.mocked(db.getUserById).mockResolvedValue({ ...user, notificationChannels: ['webhook'] });
  await notifyProtectionUpdate({ id: 'protection', userId: owner, market: 'hk', symbol: '0700.HK', direction: 'long', quantity: 10 } as PositionProtection, event, 300);
  expect(post.mock.calls[0][1]).toMatchObject({ eventType: 'protection',
    urgency: ['activated', 'closed'].includes(event) ? 'high' : 'critical',
    workbenchUrl: 'https://market.example/trade.html?market=hk&symbol=0700.HK', metadata: { event },
  });
});
it('persists only notification fields, JSONB and the authenticated user using SQL parameters', async () => {
  await db.updateNotificationSettings(owner, { notificationChannels: ['ntfy'], ntfyTopic: 'safe-topic',
    notificationPreferences: { events: { news: false } }, webhookUrl: null });
  const [sql, args] = jest.mocked(queryOne).mock.calls[0];
  expect(sql).toContain('notification_channels = $1::jsonb');
  expect(sql).toContain('notification_preferences = $4::jsonb');
  expect(sql).toContain('WHERE id = $5 RETURNING *');
  expect(args).toEqual(['["ntfy"]', 'safe-topic', null, '{"events":{"news":false}}', owner]);
  expect(sql).not.toContain('safe-topic');
});
it('registers idempotent migration 008 on repeated migration runs', async () => {
  const sql = readFileSync(path.join(__dirname, '../src/db/migrations/008_omnichannel_notifications.sql'), 'utf8');
  for (const name of ['telegram_chat_id', 'bark_url', 'ntfy_topic', 'webhook_url', 'notification_preferences']) {
    expect(sql).toContain(`ADD COLUMN IF NOT EXISTS ${name}`);
  }
  expect(sql).toContain("JSONB NOT NULL DEFAULT '{}'::jsonb");
  const client = { query: jest.fn().mockResolvedValue({ rows: [] }), release: jest.fn() };
  jest.mocked(getPool).mockReturnValue({ connect: async () => client } as unknown as ReturnType<typeof getPool>);
  await runMigrations();
  await runMigrations();
  expect(client.query.mock.calls.filter(([text]) => text === sql)).toHaveLength(2);
  expect(client.release).toHaveBeenCalledTimes(2 * migrationFiles.length);
});

let server: Server;
let base: string;
const token = jwt.sign({ userId: owner }, secret);
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', tradeRouter);
  server = await new Promise<Server>(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/trade/notifications`;
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
async function api(route: string, method = 'GET', body?: unknown, auth: string | null = token) {
  const response = await fetch(`${base}/${route}`, { method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as { barkUrl: string; results: Record<string, { status: string }> }, cacheControl: response.headers.get('cache-control') };
}
it.each([['settings', 'GET'], ['settings', 'PUT'], ['test', 'POST']])('requires authentication on %s %s', async (route, method) => {
  expect((await api(route, method, undefined, null)).status).toBe(401);
  expect(post).not.toHaveBeenCalled();
});
it('GET returns masked settings, readiness and preferences without private endpoints or tokens', async () => {
  const result = await api('settings');
  expect(result.status).toBe(200);
  expect(result.cacheControl).toBe('no-store');
  expect(result.body).toMatchObject({ notificationChannels: user.notificationChannels, email: '********', configured: { telegram: true, bark: true } });
  for (const value of [user.email, user.telegramChatId, user.barkUrl, user.ntfyTopic, user.webhookUrl, user.feishuOpenId, 'private-bot-token']) {
    expect(JSON.stringify(result.body)).not.toContain(value!);
  }
});
it('PUT saves settings for the current user and returns masked values', async () => {
  const settings = { notificationChannels: ['telegram', 'bark', 'ntfy', 'webhook'], email: 'new@example.com', feishuOpenId: 'ou_new',
    telegramChatId: '@my_channel', barkUrl: 'https://bark.example/device', ntfyTopic: 'my-topic', webhookUrl: 'https://custom.example/hook',
    notificationPreferences: { bark: { group: 'Trades' }, events: { news: false } } };
  const result = await api('settings', 'PUT', settings);
  expect(result.status).toBe(200);
  const [sql, args] = jest.mocked(queryOne).mock.calls[0];
  expect(sql).toContain('UPDATE users');
  expect(args?.at(-1)).toBe(owner);
  expect(args).toContain(settings.barkUrl);
  expect(result.body.barkUrl).toBe('********');
});
it.each(barkEndpoints)('PUT stores normalized Bark endpoint %s', async (barkUrl, endpoint) => {
  expect((await api('settings', 'PUT', { barkUrl })).status).toBe(200);
  expect(jest.mocked(queryOne).mock.calls[0][1]).toContain(endpoint);
});
it.each([
  {}, { notificationChannels: ['sms'] }, { notificationChannels: ['bark', 'bark'] }, { userId: 'another-user' },
  { email: 'bad' }, { telegramChatId: 'bad chat' }, { ntfyTopic: '../escape' },
  { webhookUrl: 'file:///etc/passwd' }, { webhookUrl: 'https://user:password@example.com' },
  { barkUrl: 'javascript:alert(1)' }, { notificationPreferences: { minUrgency: 'invalid' } },
  { notificationPreferences: { ntfy: { tags: ['bad\r\nheader'] } } },
  { notificationPreferences: { webhook: { format: 'invalid' } } }, { barkUrl: '********' },
  // SSRF protection on webhookUrl and barkUrl
  { webhookUrl: 'http://localhost:3000/hook' },
  { webhookUrl: 'http://127.0.0.1:8080/hook' },
  { webhookUrl: 'http://10.0.0.1/hook' },
  { webhookUrl: 'http://169.254.169.254/latest/meta-data/' },
  { webhookUrl: 'http://172.16.0.5/hook' },
  { webhookUrl: 'http://192.168.1.1/hook' },
  { webhookUrl: 'http://[::1]:3000/hook' },
  { webhookUrl: 'http://0.0.0.0/hook' },
  { webhookUrl: 'http://service.local/hook' },
  { webhookUrl: 'http://metadata.google.internal/computeMetadata/v1/' },
  { barkUrl: 'http://127.0.0.1:8080/device' },
  { barkUrl: 'http://169.254.169.254/latest/meta-data/' },
  { barkUrl: 'http://localhost/device' },
  { barkUrl: 'http://bark.internal/device' },
])('rejects invalid settings %j', async body => {
  expect((await api('settings', 'PUT', body)).status).toBe(400);
  expect(queryOne).not.toHaveBeenCalled();
});
it('still accepts Bark device-key shorthand alongside SSRF protection', async () => {
  expect((await api('settings', 'PUT', { barkUrl: 'my_device-key_123' })).status).toBe(200);
  expect(jest.mocked(queryOne).mock.calls[0][1]).toContain('my_device-key_123');
});
it('supports clearing destinations and disabling all channels', async () => {
  expect((await api('settings', 'PUT', { barkUrl: null, email: null, notificationChannels: [] })).status).toBe(200);
  expect(jest.mocked(queryOne).mock.calls[0][1]).toEqual(['[]', null, null, owner]);
});
it('POST tests selected channels and returns isolated per-channel results', async () => {
  post.mockImplementation(async url => {
    if (String(url).includes('bark.example')) throw new Error('private-bark-key');
    return { data: { id: 'ntfy-test' } };
  });
  const result = await api('test', 'POST', { channels: ['bark', 'ntfy'] });
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ results: { bark: { status: 'failed', error: 'Delivery failed' }, ntfy: { status: 'sent', messageId: 'ntfy-test' } } });
  expect(post).toHaveBeenCalledTimes(2);
});
it('POST defaults to all enabled channels and bypasses event preferences', async () => {
  jest.mocked(db.getUserById).mockResolvedValue({ ...user, notificationChannels: ['ntfy', 'webhook'], notificationPreferences: { events: { news: false } } });
  const result = await api('test', 'POST', {});
  expect(result.status).toBe(200);
  expect(Object.keys(result.body.results).sort()).toEqual(['ntfy', 'webhook']);
  expect(post).toHaveBeenCalledTimes(2);
});
it.each([{ channels: [] }, { channels: ['sms'] }, { channels: ['bark', 'bark'] }, { userId: 'another-user' }])('rejects invalid test requests %j', async body => {
  expect((await api('test', 'POST', body)).status).toBe(400);
  expect(post).not.toHaveBeenCalled();
});
it('rejects testing disabled channels and reports enabled channels missing credentials', async () => {
  jest.mocked(db.getUserById).mockResolvedValue({ ...user, notificationChannels: ['bark'], barkUrl: null });
  expect((await api('test', 'POST', { channels: ['telegram'] })).status).toBe(400);
  const result = await api('test', 'POST', {});
  expect(result.body.results.bark.status).toBe('skipped');
  expect(post).not.toHaveBeenCalled();
});
it('rejects inactive identities', async () => {
  jest.mocked(db.getUserById).mockResolvedValue({ ...user, isActive: false });
  expect((await api('settings')).status).toBe(401);
});

it('screens raw and analyzed alerts and shares a per-user headline claim without suppressing a new figure', async () => {
  const mobile = { ...user, notificationChannels: ['webhook'] as NotificationChannelName[] };
  jest.mocked(db.getAllUsers).mockResolvedValue([mobile]);
  const claim = jest.mocked(redisClient.set);
  const item = { id: 'news', title: 'Bloomberg Talks: Fed policy', market: 'us' } as NewsItem;
  const analysis = { summary: 'summary', impact: 'impact', sentiment: 'positive' as const, importance: 'high' as const };
  await pushRawNewsToSubscribers(item);
  await pushNewsOnlyToUser(mobile, item, analysis);
  expect(post).not.toHaveBeenCalled();
  expect(claim).not.toHaveBeenCalled();
  const event = { ...item, title: 'Apple reports revenue growth of 10%' };
  await pushRawNewsToSubscribers(event);
  claim.mockResolvedValueOnce(null);
  await pushNewsOnlyToUser(mobile, { ...event, id: 'copy' }, analysis);
  expect(post).toHaveBeenCalledTimes(1);
  expect(claim.mock.calls[0][0]).toBe(claim.mock.calls[1][0]);
  expect(claim.mock.calls[0][2]).toEqual({ NX: true, EX: 86400 });
  await pushRawNewsToSubscribers({ ...event, title: 'Apple reports revenue growth of 11%' });
  expect(claim.mock.calls[2][0]).not.toBe(claim.mock.calls[0][0]);
  expect(post).toHaveBeenCalledTimes(2);
});
