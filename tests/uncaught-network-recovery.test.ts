jest.mock('../src/config', () => ({ config: { NODE_ENV: 'test', PREFERRED_BROKER: 'longbridge', COLD_START_MODE: false } }));
jest.mock('../src/db/postgres', () => ({ initPostgres: jest.fn(), closePostgres: jest.fn() }));
jest.mock('../src/db/redis', () => ({ initRedis: jest.fn(), closeRedis: jest.fn() }));
jest.mock('../src/db/migrations/runner', () => ({ runMigrations: jest.fn() }));
jest.mock('../src/services/discord/bot', () => ({ startDiscordBot: jest.fn(), discordClient: { destroy: jest.fn() } }));
jest.mock('../src/queues/news-queue', () => ({ newsWorker: { run: jest.fn(), isRunning: jest.fn(() => false), close: jest.fn() }, newsQueue: { close: jest.fn() } }));
jest.mock('../src/queues/order-queue', () => ({ orderWorker: { run: jest.fn(), isRunning: jest.fn(() => false), close: jest.fn() }, orderQueue: { close: jest.fn() } }));
jest.mock('../src/queues/remind-queue', () => ({ remindWorker: { run: jest.fn(), isRunning: jest.fn(() => false), close: jest.fn() }, remindQueue: { close: jest.fn() } }));
jest.mock('../src/queues/delivery-queue', () => ({ deliveryWorker: { run: jest.fn(), isRunning: jest.fn(() => false), close: jest.fn() }, deliveryQueue: { close: jest.fn() } }));
jest.mock('../src/services/futu/connection', () => ({ initAllFutuConnections: jest.fn() }));
jest.mock('../src/services/scheduler/news-fetcher', () => ({ startAllFetchers: jest.fn(() => []) }));
jest.mock('../src/services/scheduler/expiry-checker', () => ({ startExpiryChecker: jest.fn() }));
jest.mock('../src/services/scheduler/daily-review-scheduler', () => ({ startDailyReviewScheduler: jest.fn(), drainDailyReviewScheduler: jest.fn() }));
jest.mock('../src/services/scheduler/pre-market-scheduler', () => ({ startPreMarketSchedulers: jest.fn(() => []), drainPreMarketSchedulers: jest.fn() }));
jest.mock('../src/services/scheduler/weekly-events', () => ({ startWeeklyEventsScheduler: jest.fn(), drainWeeklyEventsScheduler: jest.fn() }));
jest.mock('../src/services/scheduler/quant-trainer-scheduler', () => ({ startQuantTrainerScheduler: jest.fn(), drainQuantTrainerScheduler: jest.fn() }));
jest.mock('../src/services/scheduler/signal-tracking', () => ({ startSignalTracking: jest.fn(), drainSignalTracking: jest.fn() }));
jest.mock('../src/services/scheduler/order-recovery', () => ({ startOrderRecovery: jest.fn(), drainOrderRecovery: jest.fn() }));
jest.mock('../src/services/scheduler/daily-equity', () => ({ startDailyEquityScheduler: jest.fn(), drainDailyEquity: jest.fn() }));
jest.mock('../src/services/quant/loop-job-manager', () => ({ drainLoopJobs: jest.fn() }));
jest.mock('../src/services/sl-tp/engine', () => ({ slTpEngine: { start: jest.fn(), stop: jest.fn() } }));
jest.mock('../src/services/notification/events', () => ({ closeTradingEventBus: jest.fn() }));
jest.mock('../src/api/server', () => ({
  httpServer: { listening: false, close: jest.fn(), closeIdleConnections: jest.fn() },
  webSocketHub: { shutdown: jest.fn() },
  startAPIServer: jest.fn(),
}));
jest.mock('../src/mcp/server', () => ({ startMCPServer: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { handleUncaughtException, isTransientNetworkError } from '../src/index';
import { logger } from '../src/utils/logger';

describe('uncaught transient network & WebSocket recovery', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('recovers from ws Opening handshake has timed out and related transient WebSocket errors', () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    const wsTimeout = new Error('Opening handshake has timed out');
    const wsClosed = new Error('WebSocket was closed before the connection was established');
    const ws502 = new Error('Unexpected server response: 502');
    const tlsDrop = new Error('Client network socket disconnected before secure TLS connection was established');

    for (const err of [wsTimeout, wsClosed, ws502, tlsDrop]) {
      expect(isTransientNetworkError(err)).toBe(true);
      expect(handleUncaughtException(err)).toBe(true);
    }

    expect(exitSpy).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(4);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('recovers from transient socket codes, nested cause chains, and pure transient AggregateErrors', () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    const undiciTimeout = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
    const wrappedCause = new Error('Gateway connect failed', {
      cause: new Error('Opening handshake has timed out'),
    });
    const aggSocket = new AggregateError([
      Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    ], 'All connection attempts failed');

    for (const err of [undiciTimeout, wrappedCause, aggSocket]) {
      expect(isTransientNetworkError(err)).toBe(true);
      expect(handleUncaughtException(err)).toBe(true);
    }

    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('handles cyclic error causes safely without infinite recursion', () => {
    const cyclic: Error & { cause?: unknown } = new Error('Non-transient wrapper');
    cyclic.cause = cyclic;
    expect(isTransientNetworkError(cyclic)).toBe(false);
  });

  it('exits on fatal non-network errors and mixed AggregateErrors', () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    const typeErr = new TypeError('Cannot read properties of undefined');
    const addrInUse = Object.assign(new Error('listen EADDRINUSE: address already in use :::3000'), { code: 'EADDRINUSE' });
    const ws401 = new Error('Unexpected server response: 401');
    const mixedAgg = new AggregateError([
      Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      new TypeError('Unexpected invariant violation'),
    ], 'Mixed failure');

    for (const err of [typeErr, addrInUse, ws401, mixedAgg]) {
      expect(isTransientNetworkError(err)).toBe(false);
      expect(handleUncaughtException(err)).toBe(false);
    }

    expect(exitSpy).toHaveBeenCalledTimes(4);
    expect(exitSpy).toHaveBeenNthCalledWith(1, 1);
    expect(exitSpy).toHaveBeenNthCalledWith(2, 1);
    expect(exitSpy).toHaveBeenNthCalledWith(3, 1);
    expect(exitSpy).toHaveBeenNthCalledWith(4, 1);
    expect(logger.error).toHaveBeenCalledTimes(4);
  });
});
