import { once } from 'events';
import { readFileSync } from 'fs';
import { createServer } from 'http';
import { AddressInfo } from 'net';
import path from 'path';
import express from 'express';
import dotenv from 'dotenv';

const workerMocks: Array<{ name: string; processor: (job: any) => Promise<void>; opts: Record<string, unknown> }> = [];

jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({ add: jest.fn(), addBulk: jest.fn(), close: jest.fn() })),
  Worker: jest.fn().mockImplementation((name: string, processor: (job: any) => Promise<void>, opts: Record<string, unknown>) => {
    workerMocks.push({ name, processor, opts });
    return { on: jest.fn(), run: jest.fn().mockResolvedValue(undefined), isRunning: jest.fn(() => false), close: jest.fn() };
  }),
}));

jest.mock('../src/db/postgres', () => ({ query: jest.fn(), queryOne: jest.fn() }));
jest.mock('../src/db/redis', () => ({ redisClient: { get: jest.fn(), set: jest.fn() } }));
jest.mock('../src/services/notification/pusher', () => ({
  pushSignalToUser: jest.fn(),
  pushNewsOnlyToUser: jest.fn(),
  pushNotification: jest.fn(),
}));
jest.mock('../src/services/risk/engine', () => ({ checkRisk: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getAccountSnapshot: jest.fn() }));
jest.mock('../src/services/market-data/macro-timeline', () => ({
  getForwardMacroTimeline: jest.fn().mockResolvedValue([
    { date: '2026-12-20', daysUntil: 3, category: 'macro_data', importance: 'high', title: 'US CPI', detail: 'YoY', symbols: ['SPY.US'] },
  ]),
}));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { query, queryOne } from '../src/db/postgres';
import * as queries from '../src/db/queries';
import { pushSignalToUser, pushNotification } from '../src/services/notification/pusher';
import { checkRisk } from '../src/services/risk/engine';
import { getAccountSnapshot } from '../src/services/broker';
import { runWeeklyEventsPush } from '../src/services/scheduler/weekly-events';
import macroRouter from '../src/api/routes/macro';
import apiRouter, { resetAuthRateLimiter } from '../src/api/routes/index';
import { deliveryQueue } from '../src/queues/delivery-queue';
import { processDelivery, processNewsOnly } from '../src/queues/news-queue';

const root = path.join(__dirname, '..');

describe('Phase 1 Security & Core Infrastructure P0 fixes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetAuthRateLimiter();
  });

  describe('PII cleanup', () => {
    it('removes hardcoded personal email from trade.html, quant.html, and config defaults', () => {
      for (const rel of ['public/trade.html', 'public/quant.html', 'src/config/index.ts']) {
        const content = readFileSync(path.join(root, rel), 'utf8');
        expect(content).not.toContain('neozheng2336@gmail.com');
      }

      const originalAdminEmail = process.env.ADMIN_EMAIL;
      const loadEnv = jest.spyOn(dotenv, 'config').mockReturnValue({ parsed: {} });
      try {
        delete process.env.ADMIN_EMAIL;
        jest.isolateModules(() => {
          expect(require('../src/config').config.ADMIN_EMAIL).toBeUndefined();
        });
      } finally {
        loadEnv.mockRestore();
        if (originalAdminEmail === undefined) delete process.env.ADMIN_EMAIL;
        else process.env.ADMIN_EMAIL = originalAdminEmail;
      }
    });
  });

  describe('Auth endpoint hardening & IP rate limiting', () => {
    const app = express();
    app.use(express.json());
    app.use('/api', apiRouter);
    const server = createServer(app);
    let base: string;

    beforeAll(async () => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    it('enforces AUTH_PASSCODE on /api/auth/token and ADMIN_TOKEN_SECRET on /api/admin/token', async () => {
      const origPasscode = process.env.AUTH_PASSCODE;
      const origAdminSecret = process.env.ADMIN_TOKEN_SECRET;
      process.env.AUTH_PASSCODE = 'user-passcode-123';
      process.env.ADMIN_TOKEN_SECRET = 'admin-secret-456';
      jest.mocked(queryOne).mockResolvedValue({
        id: '00000000-0000-4000-8000-000000000001',
        email: 'trader@example.com',
        isActive: true,
      });

      try {
        const missingPasscode = await fetch(`${base}/api/auth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'trader@example.com' }),
        });
        expect(missingPasscode.status).toBe(401);

        const wrongPasscode = await fetch(`${base}/api/auth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'trader@example.com', passcode: 'wrong' }),
        });
        expect(wrongPasscode.status).toBe(401);

        const validPasscode = await fetch(`${base}/api/auth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'trader@example.com', passcode: 'user-passcode-123' }),
        });
        expect(validPasscode.status).toBe(200);

        const missingAdminSecret = await fetch(`${base}/api/admin/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'trader@example.com' }),
        });
        expect(missingAdminSecret.status).toBe(401);
      } finally {
        if (origPasscode === undefined) delete process.env.AUTH_PASSCODE;
        else process.env.AUTH_PASSCODE = origPasscode;
        if (origAdminSecret === undefined) delete process.env.ADMIN_TOKEN_SECRET;
        else process.env.ADMIN_TOKEN_SECRET = origAdminSecret;
      }
    });

    it('rate-limits excessive requests to /api/auth/token with HTTP 429', async () => {
      const origMax = process.env.AUTH_RATE_LIMIT_MAX;
      process.env.AUTH_RATE_LIMIT_MAX = '2';
      try {
        const r1 = await fetch(`${base}/api/auth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        const r2 = await fetch(`${base}/api/auth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        const r3 = await fetch(`${base}/api/auth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        expect(r1.status).toBe(400);
        expect(r2.status).toBe(400);
        expect(r3.status).toBe(429);
        expect(r3.headers.get('retry-after')).toBeTruthy();
      } finally {
        if (origMax === undefined) delete process.env.AUTH_RATE_LIMIT_MAX;
        else process.env.AUTH_RATE_LIMIT_MAX = origMax;
      }
    });
  });

  describe('Signal delivery retry upsert, Feishu message ID, and multi-channel success', () => {
    it('upserts signal_deliveries on (signal_id, user_id) conflict and persists feishu_message_id', async () => {
      jest.mocked(queryOne).mockResolvedValue({ id: 'dlv-1', signalId: 'sig-1', userId: 'usr-1', orderToken: 'tok-1', status: 'pending' });
      await queries.createSignalDelivery({
        signalId: 'sig-1',
        userId: 'usr-1',
        orderToken: 'tok-1',
        riskCheckResult: { status: 'pass' } as any,
        sentAt: new Date(),
      });
      const insertSql = jest.mocked(queryOne).mock.calls[0][0];
      expect(insertSql).toContain('ON CONFLICT (signal_id, user_id) DO UPDATE');

      jest.mocked(query).mockResolvedValue([]);
      await queries.updateSignalDelivery('dlv-1', { feishuMessageId: 'om_feishu_123', status: 'pending' });
      const [updateSql, updateParams] = jest.mocked(query).mock.calls[0];
      expect(updateSql).toContain('feishu_message_id = $1');
      expect(updateParams).toEqual(['om_feishu_123', 'pending', 'dlv-1']);
    });

    it('configures deliveryWorker with autorun: false and accepts Telegram/Bark/Email-only deliveries', async () => {
      const deliveryWorkerDef = workerMocks.find(w => w.name === 'signal-delivery');
      expect(deliveryWorkerDef).toBeDefined();
      expect(deliveryWorkerDef!.opts.autorun).toBe(false);

      const user = { id: 'usr-tg', isActive: true, notificationChannels: ['telegram'] };
      const signal = { id: 'sig-tg', symbol: 'AAPL', market: 'us', direction: 'long', suggestedPositionPct: 5 };
      const delivery = { id: 'dlv-tg', signalId: 'sig-tg', userId: 'usr-tg', orderToken: 'tok-tg', status: 'pending' };

      jest.mocked(queryOne)
        .mockResolvedValueOnce(user)
        .mockResolvedValueOnce(signal)
        .mockResolvedValueOnce(delivery);
      jest.mocked(query).mockResolvedValue([]);
      jest.mocked(getAccountSnapshot).mockResolvedValue({ totalAssets: 10000, availableCash: 5000, positions: [] } as any);
      jest.mocked(checkRisk).mockResolvedValue({ status: 'pass', warningMessages: [], blockReasons: [] } as any);
      jest.mocked(pushSignalToUser).mockResolvedValue({ telegram: { messageId: 'tg-99' } } as any);

      await expect(
        deliveryWorkerDef!.processor({ data: { type: 'signal', signalId: 'sig-tg', userId: 'usr-tg' } }),
      ).resolves.toBeUndefined();

      // When all channels fail, it still throws for BullMQ retry
      jest.mocked(queryOne)
        .mockResolvedValueOnce(user)
        .mockResolvedValueOnce(signal)
        .mockResolvedValueOnce(delivery);
      jest.mocked(pushSignalToUser).mockResolvedValue({ telegram: null, bark: null } as any);

      await expect(
        deliveryWorkerDef!.processor({ data: { type: 'signal', signalId: 'sig-tg', userId: 'usr-tg' } }),
      ).rejects.toThrow('Push failed for signal sig-tg user usr-tg on all channels');

      jest.clearAllMocks();
      jest.mocked(queryOne).mockResolvedValueOnce({
        id: 'usr-bt',
        discordUserId: 'paper-bt-weekly-momentum',
        isActive: true,
        notificationChannels: ['discord'],
      });
      await expect(
        deliveryWorkerDef!.processor({ data: { type: 'signal', signalId: 'sig-tg', userId: 'usr-bt' } }),
      ).resolves.toBeUndefined();
      expect(getAccountSnapshot).not.toHaveBeenCalled();
      expect(pushSignalToUser).not.toHaveBeenCalled();
    });

    it('excludes synthetic users when enqueueing signal and news-only deliveries', async () => {
      jest.mocked(queryOne).mockResolvedValueOnce({ id: 'sig-1', symbol: 'AAPL', market: 'us', direction: 'long' });
      jest.mocked(query).mockResolvedValueOnce([
        { id: 'real-1', discordUserId: '1028509142110978089', isActive: true },
        { id: 'bt-1', discordUserId: 'paper-bt-weekly-momentum', isActive: true },
        { id: 'bt-2', discordUserId: 'paper-backtest-fib-pullback', isActive: true },
        { id: 'tst-1', discordUserId: 'test_user_123', isActive: true },
      ]);
      const addBulkSpy = jest.mocked(deliveryQueue.addBulk);
      addBulkSpy.mockClear();

      await processDelivery('sig-1');
      expect(addBulkSpy).toHaveBeenCalledTimes(1);
      expect(addBulkSpy).toHaveBeenCalledWith([
        { name: 'push', data: { type: 'signal', signalId: 'sig-1', userId: 'real-1' } },
      ]);

      addBulkSpy.mockClear();
      jest.mocked(query).mockResolvedValueOnce([
        { id: 'real-1', discordUserId: '1028509142110978089', isActive: true },
        { id: 'bt-1', discordUserId: 'paper-bt-weekly-momentum', isActive: true },
      ]);
      await processNewsOnly('news-1', { shouldSignal: false, summary: 'summary', impact: 'neutral' } as any);
      expect(addBulkSpy).toHaveBeenCalledTimes(1);
      expect(addBulkSpy).toHaveBeenCalledWith([
        { name: 'push', data: { type: 'news-only', newsItemId: 'news-1', userId: 'real-1', analysis: expect.any(Object) } },
      ]);
    });
  });

  describe('Macro timeline push user isolation', () => {
    it('returns 401 when res.locals.auth?.userId is missing and only pushes to authenticated user', async () => {
      const app = express();
      app.use(express.json());
      app.use((req, res, next) => {
        const testUid = req.header('x-test-auth-user');
        if (testUid) res.locals.auth = { userId: testUid, role: 'user' };
        next();
      });
      app.use('/api/market', macroRouter);

      const server = createServer(app);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

      try {
        const unauth = await fetch(`${base}/api/market/macro/timeline/push`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lookaheadDays: 7 }),
        });
        expect(unauth.status).toBe(401);
        expect(pushNotification).not.toHaveBeenCalled();

        jest.mocked(queryOne).mockResolvedValue({
          id: 'user-only-1',
          isActive: true,
          notificationChannels: ['email'],
        });
        jest.mocked(pushNotification).mockResolvedValue({ email: { status: 'sent' } } as any);

        const authed = await fetch(`${base}/api/market/macro/timeline/push`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-test-auth-user': 'user-only-1' },
          body: JSON.stringify({ lookaheadDays: 7 }),
        });
        expect(authed.status).toBe(200);
        const body = await authed.json() as { ok: boolean; sentUsers: number };
        expect(body.ok).toBe(true);
        expect(body.sentUsers).toBe(1);
        expect(pushNotification).toHaveBeenCalledTimes(1);
        // Never calls getAllUsers (query('SELECT * FROM users...'))
        expect(query).not.toHaveBeenCalled();
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('never broadcasts when runWeeklyEventsPush is called with { userId: undefined }', async () => {
      const res = await runWeeklyEventsPush({ userId: undefined, lookaheadDays: 7 });
      expect(res.sentUsers).toBe(0);
      expect(query).not.toHaveBeenCalled();
      expect(pushNotification).not.toHaveBeenCalled();
    });

    it('excludes synthetic backtest and test users when runWeeklyEventsPush broadcasts', async () => {
      jest.mocked(query).mockResolvedValueOnce([
        {
          id: 'real-user-1',
          discordUserId: '1028509142110978089',
          isActive: true,
          notificationChannels: ['discord'],
        },
        {
          id: 'bt-user-1',
          discordUserId: 'paper-bt-weekly-momentum',
          isActive: true,
          notificationChannels: ['discord'],
        },
        {
          id: 'bt-user-2',
          discordUserId: 'paper-backtest-fib-pullback',
          isActive: true,
          notificationChannels: ['discord'],
        },
        {
          id: 'test-user-1',
          discordUserId: 'test_user_123',
          isActive: true,
          notificationChannels: ['discord'],
        },
      ]);
      jest.mocked(pushNotification).mockResolvedValue({ discord: { status: 'sent' } } as any);

      const res = await runWeeklyEventsPush({ lookaheadDays: 7 });
      expect(res.sentUsers).toBe(1);
      expect(pushNotification).toHaveBeenCalledTimes(1);
      expect(pushNotification).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'real-user-1' }),
        expect.any(Object),
      );
    });
  });
});
