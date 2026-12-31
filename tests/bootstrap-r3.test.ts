jest.mock('../src/services/scheduler/signal-tracking', () => ({ startSignalTracking: jest.fn(), drainSignalTracking: jest.fn() }));
jest.mock('../src/services/scheduler/order-recovery', () => ({ startOrderRecovery: jest.fn(), drainOrderRecovery: jest.fn() }));
jest.mock('../src/services/scheduler/daily-equity', () => ({ startDailyEquityScheduler: jest.fn(), drainDailyEquity: jest.fn() }));
import type { Server } from 'http';

jest.mock('../src/config', () => ({ config: { NODE_ENV: 'test', PREFERRED_BROKER: 'longbridge', COLD_START_MODE: false } }));
jest.mock('../src/db/postgres', () => ({ initPostgres: jest.fn(), closePostgres: jest.fn() }));
jest.mock('../src/db/redis', () => ({ initRedis: jest.fn(), closeRedis: jest.fn() }));
jest.mock('../src/db/migrations/runner', () => ({ runMigrations: jest.fn() }));
jest.mock('../src/services/discord/bot', () => ({ startDiscordBot: jest.fn(), discordClient: { destroy: jest.fn() } }));
jest.mock('../src/queues/news-queue', () => ({ newsWorker: { run: jest.fn().mockResolvedValue(undefined), isRunning: jest.fn(() => false), close: jest.fn() }, newsQueue: { close: jest.fn() } }));
jest.mock('../src/queues/order-queue', () => ({ orderWorker: { run: jest.fn().mockResolvedValue(undefined), isRunning: jest.fn(() => false), close: jest.fn() }, orderQueue: { close: jest.fn() } }));
jest.mock('../src/queues/remind-queue', () => ({ remindWorker: { run: jest.fn().mockResolvedValue(undefined), isRunning: jest.fn(() => false), close: jest.fn() }, remindQueue: { close: jest.fn() } }));
jest.mock('../src/queues/delivery-queue', () => ({ deliveryWorker: { run: jest.fn().mockResolvedValue(undefined), isRunning: jest.fn(() => false), close: jest.fn() }, deliveryQueue: { close: jest.fn() } }));
jest.mock('../src/services/futu/connection', () => ({ initAllFutuConnections: jest.fn() }));
jest.mock('../src/services/scheduler/news-fetcher', () => ({ startAllFetchers: jest.fn() }));
jest.mock('../src/services/scheduler/expiry-checker', () => ({ startExpiryChecker: jest.fn() }));
jest.mock('../src/services/scheduler/daily-review-scheduler', () => ({ startDailyReviewScheduler: jest.fn(), drainDailyReviewScheduler: jest.fn() }));
jest.mock('../src/services/scheduler/pre-market-scheduler', () => ({ startPreMarketSchedulers: jest.fn(() => []), drainPreMarketSchedulers: jest.fn() }));
jest.mock('../src/services/scheduler/weekly-events', () => ({ startWeeklyEventsScheduler: jest.fn(() => ({ stop: jest.fn() })), drainWeeklyEventsScheduler: jest.fn() }));
jest.mock('../src/services/scheduler/quant-trainer-scheduler', () => ({ startQuantTrainerScheduler: jest.fn(), drainQuantTrainerScheduler: jest.fn() }));
jest.mock('../src/services/scheduler/governance-scheduler', () => ({
  startGovernanceControlPlane: jest.fn().mockResolvedValue(undefined),
  stopGovernanceControlPlane: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/quant/loop-job-manager', () => ({ drainLoopJobs: jest.fn() }));
jest.mock('../src/services/quant/dual-sleeve-paper', () => ({
  restoreDualSleeveAutoPaper: jest.fn().mockResolvedValue([]),
  stopAllDualSleeveAutoPaper: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/services/sl-tp/engine', () => ({ slTpEngine: { start: jest.fn(), stop: jest.fn() } }));
jest.mock('../src/services/notification/events', () => ({ closeTradingEventBus: jest.fn() }));
jest.mock('../src/api/server', () => {
  const httpServer = { listening: true, close: jest.fn(), closeIdleConnections: jest.fn() };
  const webSocketHub = { shutdown: jest.fn() };
  return { httpServer, webSocketHub, startAPIServer: jest.fn() };
});
jest.mock('../src/mcp/server', () => ({ startMCPServer: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

let runtime: typeof import('../src/index');
let api: typeof import('../src/api/server');
let postgres: typeof import('../src/db/postgres');
let redis: typeof import('../src/db/redis');
let engine: typeof import('../src/services/sl-tp/engine');
let dualSleeve: typeof import('../src/services/quant/dual-sleeve-paper');
let events: typeof import('../src/services/notification/events');
let discord: typeof import('../src/services/discord/bot');
let futu: typeof import('../src/services/futu/connection');
let cfg: typeof import('../src/config');
let mcp: typeof import('../src/mcp/server');
let workers: { run: jest.Mock; isRunning: jest.Mock; close: jest.Mock }[];
let queues: { close: jest.Mock }[];
let tasks: { stop: jest.Mock }[];
let mcpHandle: Server;
const originalMcpPort = process.env.MCP_SERVER_PORT;
const originalExitCode = process.exitCode;

beforeEach(async () => {
  jest.resetModules();
  jest.clearAllMocks();
  jest.spyOn(process, 'on').mockImplementation(() => process);
  process.env.MCP_SERVER_PORT = '3001';
  process.exitCode = originalExitCode;
  api = await import('../src/api/server');
  postgres = await import('../src/db/postgres');
  redis = await import('../src/db/redis');
  engine = await import('../src/services/sl-tp/engine');
  dualSleeve = await import('../src/services/quant/dual-sleeve-paper');
  events = await import('../src/services/notification/events');
  discord = await import('../src/services/discord/bot');
  futu = await import('../src/services/futu/connection');
  cfg = await import('../src/config');
  mcp = await import('../src/mcp/server');
  const { newsWorker, newsQueue } = await import('../src/queues/news-queue');
  const { orderWorker, orderQueue } = await import('../src/queues/order-queue');
  const { remindWorker, remindQueue } = await import('../src/queues/remind-queue');
  const { deliveryWorker, deliveryQueue } = await import('../src/queues/delivery-queue');
  workers = [newsWorker, orderWorker, remindWorker, deliveryWorker] as unknown as typeof workers;
  queues = [newsQueue, orderQueue, remindQueue, deliveryQueue] as unknown as typeof queues;
  tasks = [
    { stop: jest.fn() },
    { stop: jest.fn() },
    { stop: jest.fn() },
    { stop: jest.fn() },
    { stop: jest.fn() },
    { stop: jest.fn() },
  ];
  const { startAllFetchers } = await import('../src/services/scheduler/news-fetcher');
  const { startExpiryChecker } = await import('../src/services/scheduler/expiry-checker');
  const { startDailyReviewScheduler } = await import('../src/services/scheduler/daily-review-scheduler');
  const { startPreMarketSchedulers } = await import('../src/services/scheduler/pre-market-scheduler');
  const { startWeeklyEventsScheduler } = await import('../src/services/scheduler/weekly-events');
  const { startQuantTrainerScheduler } = await import('../src/services/scheduler/quant-trainer-scheduler');
  jest.mocked(startAllFetchers).mockReturnValue([tasks[0]] as unknown as ReturnType<typeof startAllFetchers>);
  jest.mocked(startExpiryChecker).mockReturnValue(tasks[1] as unknown as ReturnType<typeof startExpiryChecker>);
  jest.mocked(startDailyReviewScheduler).mockReturnValue(tasks[2] as unknown as ReturnType<typeof startDailyReviewScheduler>);
  jest.mocked(startPreMarketSchedulers).mockReturnValue([tasks[3], tasks[4]] as unknown as ReturnType<typeof startPreMarketSchedulers>);
  jest.mocked(startWeeklyEventsScheduler).mockReturnValue(tasks[5] as unknown as ReturnType<typeof startWeeklyEventsScheduler>);
  jest.mocked(startQuantTrainerScheduler).mockReturnValue(null);
  jest.mocked(api.startAPIServer).mockResolvedValue({ httpServer: api.httpServer, webSocketHub: api.webSocketHub });
  jest.mocked(api.httpServer.close).mockImplementation((cb?: (error?: Error) => void) => { cb?.(); return api.httpServer; });
  mcpHandle = { listening: true, close: jest.fn((cb: () => void) => cb()), closeIdleConnections: jest.fn() } as unknown as Server;
  jest.mocked(mcp.startMCPServer).mockResolvedValue(mcpHandle);
  runtime = await import('../src/index');
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalMcpPort === undefined) delete process.env.MCP_SERVER_PORT;
  else process.env.MCP_SERVER_PORT = originalMcpPort;
  process.exitCode = originalExitCode;
});

it.each([
  ['futu', false, true], ['futu', true, false], ['longbridge', false, false], ['longbridge', true, false],
] as const)('initializes Futu only for broker=%s cold=%s', async (broker, cold, expected) => {
  cfg.config.PREFERRED_BROKER = broker;
  cfg.config.COLD_START_MODE = cold;
  await runtime.bootstrap();
  expect(futu.initAllFutuConnections).toHaveBeenCalledTimes(expected ? 1 : 0);
  for (const worker of workers) expect(worker.run).toHaveBeenCalledTimes(1);
  expect(api.startAPIServer).toHaveBeenCalledTimes(1);
  expect(mcp.startMCPServer).toHaveBeenCalledWith(3001);
  expect(dualSleeve.restoreDualSleeveAutoPaper).toHaveBeenCalledTimes(1);
  await runtime.shutdown();
});

it('closes every tracked resource, drains workers before dependencies and is idempotent', async () => {
  await runtime.bootstrap();
  let releaseWorker!: () => void;
  workers[0].close.mockReturnValue(new Promise<void>(resolve => { releaseWorker = resolve; }));
  const closing = runtime.shutdown();
  expect(runtime.shutdown()).toBe(closing);
  // Let the listener shutdown callbacks and worker draining begin.
  await new Promise(resolve => setImmediate(resolve));
  expect(workers[0].close).toHaveBeenCalled();
  expect(postgres.closePostgres).not.toHaveBeenCalled();
  expect(redis.closeRedis).not.toHaveBeenCalled();
  releaseWorker();
  await closing;
  for (const task of tasks) expect(task.stop).toHaveBeenCalledTimes(1);
  const { drainPreMarketSchedulers } = await import('../src/services/scheduler/pre-market-scheduler');
  const { drainWeeklyEventsScheduler } = await import('../src/services/scheduler/weekly-events');
  const { drainQuantTrainerScheduler } = await import('../src/services/scheduler/quant-trainer-scheduler');
  const { drainLoopJobs } = await import('../src/services/quant/loop-job-manager');
  expect(drainPreMarketSchedulers).toHaveBeenCalledTimes(1);
  expect(drainWeeklyEventsScheduler).toHaveBeenCalledTimes(1);
  expect(drainQuantTrainerScheduler).toHaveBeenCalledTimes(1);
  expect(drainLoopJobs).toHaveBeenCalledTimes(1);
  expect(api.httpServer.close).toHaveBeenCalledTimes(1);
  expect(api.webSocketHub.shutdown).toHaveBeenCalledTimes(1);
  expect(mcpHandle.close).toHaveBeenCalledTimes(1);
  for (const resource of [...workers, ...queues]) expect(resource.close).toHaveBeenCalledTimes(1);
  expect(engine.slTpEngine.stop).toHaveBeenCalledTimes(1);
  expect(dualSleeve.stopAllDualSleeveAutoPaper).toHaveBeenCalledTimes(1);
  expect(jest.mocked(dualSleeve.stopAllDualSleeveAutoPaper).mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(postgres.closePostgres).mock.invocationCallOrder[0]);
  expect(discord.discordClient.destroy).toHaveBeenCalledTimes(1);
  expect(events.closeTradingEventBus).toHaveBeenCalledTimes(1);
  expect(postgres.closePostgres).toHaveBeenCalledTimes(1);
  expect(redis.closeRedis).toHaveBeenCalledTimes(1);
  expect(jest.mocked(events.closeTradingEventBus).mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(redis.closeRedis).mock.invocationCallOrder[0]);
});

it('still closes remaining resources when one close fails', async () => {
  await runtime.bootstrap();
  workers[0].close.mockRejectedValue(new Error('worker failed'));
  await expect(runtime.shutdown()).rejects.toThrow('Shutdown completed with errors');
  expect(engine.slTpEngine.stop).toHaveBeenCalled();
  expect(events.closeTradingEventBus).toHaveBeenCalled();
  expect(postgres.closePostgres).toHaveBeenCalled();
  expect(redis.closeRedis).toHaveBeenCalled();
});

it('cleans up resources if API startup fails and skips an unconfigured MCP server', async () => {
  delete process.env.MCP_SERVER_PORT;
  jest.mocked(api.startAPIServer).mockRejectedValue(new Error('port in use'));
  await runtime.bootstrap();
  expect(process.exitCode).toBe(1);
  expect(mcp.startMCPServer).not.toHaveBeenCalled();
  expect(dualSleeve.restoreDualSleeveAutoPaper).not.toHaveBeenCalled();
  expect(dualSleeve.stopAllDualSleeveAutoPaper).toHaveBeenCalled();
  expect(engine.slTpEngine.stop).toHaveBeenCalled();
  expect(postgres.closePostgres).toHaveBeenCalled();
  expect(redis.closeRedis).toHaveBeenCalled();
});
