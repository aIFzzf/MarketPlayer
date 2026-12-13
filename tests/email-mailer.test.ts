import type { Config } from '../src/config';
import type { EmailPayload } from '../src/services/email/mailer';

jest.mock('axios');
jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
jest.mock('../src/config', () => ({ config: { EMAIL_SMTP_PORT: 465, EMAIL_SMTP_SECURE: true } }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), error: jest.fn() } }));

let mailer: typeof import('../src/services/email/mailer');
let config: Config;
let post: jest.Mock;
let createTransport: jest.Mock;
let sendMail: jest.Mock;
let logError: jest.Mock;
const payload: EmailPayload = { to: 'reader@example.com', subject: '市场资讯', html: '<p>新闻</p>' };

beforeEach(() => {
  jest.resetModules();
  config = require('../src/config').config;
  post = require('axios').default.post;
  createTransport = require('nodemailer').createTransport;
  logError = require('../src/utils/logger').logger.error;
  sendMail = jest.fn().mockResolvedValue({ messageId: 'smtp-id' });
  createTransport.mockReturnValue({ sendMail });
  post.mockResolvedValue({ data: { id: 'resend-id' } });
  mailer = require('../src/services/email/mailer');
});

function configureSmtp(): void {
  Object.assign(config, { EMAIL_SMTP_HOST: 'smtp.example.com', EMAIL_SMTP_USER: 'sender@example.com', EMAIL_SMTP_PASS: 'smtp-secret' });
}

it.each([
  [{}, false],
  [{ RESEND_API_KEY: 're_test' }, true],
  [{ RESEND_API_KEY: '' }, false],
  [{ EMAIL_SMTP_HOST: 'smtp.example.com' }, false],
  [{ EMAIL_SMTP_USER: 'sender@example.com' }, false],
  [{ EMAIL_SMTP_HOST: 'smtp.example.com', EMAIL_SMTP_USER: 'sender@example.com' }, true],
] as const)('detects email configuration %j', (settings, expected) => {
  Object.assign(config, settings);
  expect(mailer.isEmailConfigured()).toBe(expected);
});

it('sends Resend JSON with authentication and bounded, proxy-compatible HTTP options', async () => {
  config.RESEND_API_KEY = 're_test';
  config.EMAIL_FROM = 'MarketPlayer <news@example.com>';
  await expect(mailer.sendEmail(payload)).resolves.toEqual({ messageId: 'resend-id' });
  expect(post).toHaveBeenCalledWith('https://api.resend.com/emails', {
    ...payload, from: config.EMAIL_FROM, to: [payload.to],
  }, { timeout: 10000, maxRedirects: 0, headers: {
    Authorization: 'Bearer re_test', 'Content-Type': 'application/json',
  } });
  // No proxy:false override: Axios retains support for environment proxy settings.
  expect(post.mock.calls[0][2]).not.toHaveProperty('proxy');
  expect(createTransport).not.toHaveBeenCalled();
});

it('uses the Resend test sender by default and prefers Resend when SMTP is also configured', async () => {
  configureSmtp();
  config.RESEND_API_KEY = 're_test';
  await mailer.sendEmail(payload);
  expect(post.mock.calls[0][1].from).toBe('MarketPlayer <onboarding@resend.dev>');
  expect(createTransport).not.toHaveBeenCalled();
});

it.each([{}, { id: '' }, { id: '  ' }, { id: 42 }, null, { message: 'rejected' }])(
  'returns null for a malformed Resend receipt %j', async data => {
    config.RESEND_API_KEY = 're_test';
    post.mockResolvedValue({ data });
    await expect(mailer.sendEmail(payload)).resolves.toBeNull();
    expect(logError).toHaveBeenCalled();
  });

it('returns null on Resend errors without retrying SMTP or logging credentials', async () => {
  configureSmtp();
  config.RESEND_API_KEY = 're_private';
  const error = Object.assign(new Error('Request failed with status code 401'), {
    config: { headers: { Authorization: 'Bearer re_private' } },
  });
  post.mockRejectedValue(error);
  await expect(mailer.sendEmail(payload)).resolves.toBeNull();
  expect(sendMail).not.toHaveBeenCalled();
  expect(JSON.stringify(logError.mock.calls)).not.toContain('re_private');
});

it('preserves SMTP options, sender override, receipt and transporter reuse', async () => {
  configureSmtp();
  config.EMAIL_FROM = 'MarketPlayer <custom@example.com>';
  config.EMAIL_SMTP_PORT = 587;
  config.EMAIL_SMTP_SECURE = false;
  await expect(mailer.sendEmail(payload)).resolves.toEqual({ messageId: 'smtp-id' });
  await mailer.sendEmail(payload);
  expect(createTransport).toHaveBeenCalledTimes(1);
  expect(createTransport).toHaveBeenCalledWith({ host: config.EMAIL_SMTP_HOST, port: 587, secure: false,
    auth: { user: config.EMAIL_SMTP_USER, pass: config.EMAIL_SMTP_PASS } });
  expect(sendMail).toHaveBeenCalledWith({ from: config.EMAIL_FROM, ...payload });
  expect(post).not.toHaveBeenCalled();
});

it('falls back to the SMTP username as sender when Resend is unset or empty', async () => {
  configureSmtp();
  config.RESEND_API_KEY = '';
  await mailer.sendEmail(payload);
  expect(sendMail).toHaveBeenCalledWith({ from: config.EMAIL_SMTP_USER, ...payload });
});

it('returns null on SMTP failures', async () => {
  configureSmtp();
  sendMail.mockRejectedValue(new Error('SMTP unavailable'));
  await expect(mailer.sendEmail(payload)).resolves.toBeNull();
  expect(logError).toHaveBeenCalled();
});

it('returns null without attempting a transport when email is unconfigured', async () => {
  await expect(mailer.sendEmail(payload)).resolves.toBeNull();
  expect(createTransport).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});
