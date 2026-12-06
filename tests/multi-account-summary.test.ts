import { AccountSnapshot } from '../src/models/position';
import { BrokerAccount } from '../src/models/user';
import { config } from '../src/config';
import { getBrokerAccount } from '../src/db/queries';
import { getAggregatedAccount } from '../src/services/broker/aggregate';
import { getUsdExchangeRates } from '../src/services/broker/fx';
import { buildLongbridgeSnapshot, getLongbridgeSnapshot } from '../src/services/longbridge/position';
import { LongbridgeTradeContext } from '../src/services/longbridge/connection';
import { hasLongbridgeCredentials } from '../src/services/longbridge/quote';
import { getAccountSnapshot as getFutuSnapshot } from '../src/services/futu/position';
import { FutuMcpClient, FutuMcpContext } from '../src/services/futu/mcp-client';
import { buildBinanceSnapshot, getBinanceSnapshot } from '../src/services/binance/position';

jest.mock('../src/config', () => ({ config: { COLD_START_MODE: false } }));
jest.mock('../src/db/queries', () => ({ getBrokerAccount: jest.fn() }));
jest.mock('../src/db/redis', () => ({ redisClient: { get: jest.fn(), setEx: jest.fn() } }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../src/services/broker/fx', () => ({ getUsdExchangeRates: jest.fn() }));
jest.mock('../src/services/longbridge/quote', () => ({ hasLongbridgeCredentials: jest.fn(), quote: jest.fn() }));
jest.mock('../src/services/longbridge/position', () => ({
  ...jest.requireActual('../src/services/longbridge/position'), getLongbridgeSnapshot: jest.fn(),
}));
jest.mock('../src/services/futu/position', () => ({ getAccountSnapshot: jest.fn() }));
jest.mock('../src/services/binance/position', () => ({
  ...jest.requireActual('../src/services/binance/position'), getBinanceSnapshot: jest.fn(),
}));

const userId = 'summary-owner';
function snapshot(broker: string, currency: string, totalAssets: number, availableCash: number,
  totalPositionPct: number, unrealizedPnl: number): AccountSnapshot {
  return { broker, currency, totalAssets, availableCash, totalPositionPct, unrealizedPnl,
    positions: [], cashByCurrency: [{ currency, availableCash }], fetchedAt: new Date(), source: 'live' };
}

beforeEach(() => {
  jest.resetAllMocks();
  config.COLD_START_MODE = false;
  jest.mocked(getBrokerAccount).mockImplementation(async (_id, broker) => ({ broker } as BrokerAccount));
  jest.mocked(getUsdExchangeRates).mockResolvedValue({ USD: 1, USDT: 1, USDC: 1, HKD: 7.8, CNY: 7.2 });
  jest.mocked(getLongbridgeSnapshot).mockResolvedValue(snapshot('longbridge', 'USD', 1000, 200, 80, 100));
  jest.mocked(getFutuSnapshot).mockResolvedValue(snapshot('futu', 'HKD', 7800, 3900, 50, -78));
  jest.mocked(getBinanceSnapshot).mockResolvedValue(snapshot('binance', 'USDT', 500, 100, 120, 20));
});
afterEach(() => { jest.restoreAllMocks(); });

it('aggregates all brokers, weights exposure by NAV, and preserves each native currency breakdown', async () => {
  const binance = await getBinanceSnapshot(userId);
  binance.cashByCurrency!.push({ currency: 'BTC', availableCash: 2, totalCash: 3 });
  jest.mocked(getBinanceSnapshot).mockClear();
  const result = await getAggregatedAccount(userId);
  expect(result).toMatchObject({ baseCurrency: 'USD', totalNetAssets: 2500, totalAvailableCash: 800,
    totalPositionPct: 76, totalUnrealizedPnl: 110, connectedCount: 3 });
  expect(result.accounts.binance?.cashByCurrency).toEqual(binance.cashByCurrency);
  expect(result.accounts.futu).toMatchObject({ currency: 'HKD', totalAssets: 7800,
    cashByCurrency: [{ currency: 'HKD', availableCash: 3900 }] });
  expect(getLongbridgeSnapshot).toHaveBeenCalledWith(userId, true);
  expect(getFutuSnapshot).toHaveBeenCalledWith(userId, 'futu', true);
  expect(getBinanceSnapshot).toHaveBeenCalledTimes(1);
});

it.each([['CNY', 7.2], ['HKD', 7.8]] as const)('converts totals to %s without converting native snapshots', async (base, rate) => {
  const result = await getAggregatedAccount(userId, base);
  expect(result.baseCurrency).toBe(base);
  expect(result.totalNetAssets).toBeCloseTo(2500 * rate);
  expect(result.totalAvailableCash).toBeCloseTo(800 * rate);
  expect(result.totalUnrealizedPnl).toBeCloseTo(110 * rate);
  expect(result.totalPositionPct).toBeCloseTo(76);
  expect(result.accounts.longbridge?.totalAssets).toBe(1000);
});

it.each(['longbridge', 'futu', 'binance'] as const)('isolates %s snapshot failures', async broker => {
  const loaders = { longbridge: getLongbridgeSnapshot, futu: getFutuSnapshot, binance: getBinanceSnapshot };
  jest.mocked(loaders[broker]).mockRejectedValue(new Error('private broker token'));
  const result = await getAggregatedAccount(userId);
  expect(result.connectedCount).toBe(2);
  expect(result.accounts[broker]).toBeNull();
  expect(Object.values(result.accounts).filter(Boolean)).toHaveLength(2);
  expect(result.totalNetAssets).toBeCloseTo(broker === 'binance' ? 2000 : 1500);
  expect(JSON.stringify(result)).not.toContain('private broker token');
});

it('starts every broker read before waiting for any snapshot to finish', async () => {
  let release!: (value: AccountSnapshot) => void;
  jest.mocked(getLongbridgeSnapshot).mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const result = getAggregatedAccount(userId);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(getFutuSnapshot).toHaveBeenCalled();
  expect(getBinanceSnapshot).toHaveBeenCalled();
  release(snapshot('longbridge', 'USD', 1000, 200, 80, 100));
  expect((await result).connectedCount).toBe(3);
});

it('excludes disconnected brokers, includes zero-balance connected accounts, and supports environment Longbridge credentials', async () => {
  jest.mocked(getBrokerAccount).mockResolvedValue(null);
  let result = await getAggregatedAccount(userId);
  expect(result).toMatchObject({ connectedCount: 0, totalNetAssets: 0, totalAvailableCash: 0, totalPositionPct: 0,
    totalUnrealizedPnl: 0, accounts: { longbridge: null, futu: null, binance: null } });
  expect(getLongbridgeSnapshot).not.toHaveBeenCalled();
  expect(getFutuSnapshot).not.toHaveBeenCalled();
  expect(getBinanceSnapshot).not.toHaveBeenCalled();
  jest.mocked(hasLongbridgeCredentials).mockReturnValue(true);
  jest.mocked(getLongbridgeSnapshot).mockResolvedValue(snapshot('longbridge', 'USD', 0, 0, 0, 0));
  result = await getAggregatedAccount(userId);
  expect(result).toMatchObject({ connectedCount: 1, totalNetAssets: 0, totalPositionPct: 0 });
});

it('does not read broker credentials or portfolios in cold start mode', async () => {
  config.COLD_START_MODE = true;
  expect((await getAggregatedAccount(userId)).connectedCount).toBe(0);
  expect(getBrokerAccount).not.toHaveBeenCalled();
  expect(getLongbridgeSnapshot).not.toHaveBeenCalled();
});

it('isolates credential lookup failures and invalid account valuations', async () => {
  jest.mocked(getBrokerAccount).mockImplementation(async (_id, broker) => {
    if (broker === 'futu') throw new Error('private database details');
    return { broker } as BrokerAccount;
  });
  jest.mocked(getBinanceSnapshot).mockResolvedValue(snapshot('binance', 'USDT', NaN, 100, 50, 20));
  expect(await getAggregatedAccount(userId)).toMatchObject({ connectedCount: 1, totalNetAssets: 1000,
    accounts: { futu: null, binance: null } });
});

it('converts position P&L in its own currency when the broker supplies no account P&L', async () => {
  const account = snapshot('longbridge', 'USD', 1000, 200, 80, 0);
  delete account.unrealizedPnl;
  account.positions = [{ symbol: '700.HK', market: 'hk', quantity: 1, marketValue: 780, positionPct: 10,
    currency: 'HKD', unrealizedPnl: 78 }];
  jest.mocked(getLongbridgeSnapshot).mockResolvedValue(account);
  expect((await getAggregatedAccount(userId)).totalUnrealizedPnl).toBeCloseTo(20);
});

it('preserves Longbridge cashInfos in native units alongside converted account cash', async () => {
  const context = { accountBalance: jest.fn(async () => [{ currency: 'HKD', netAssets: 7800 }]) };
  const account = await buildLongbridgeSnapshot(context as unknown as LongbridgeTradeContext,
    [{ currency: 'USD', netAssets: 1000, cashInfos: [
      { currency: 'USD', availableCash: 100, totalCash: 120 },
      { currency: 'HKD', availableCash: 780, totalCash: 900 },
    ] }], []);
  expect(account.availableCash).toBeCloseTo(200);
  expect(account.cashByCurrency).toEqual([
    { currency: 'USD', availableCash: 100, totalCash: 120 },
    { currency: 'HKD', availableCash: 780, totalCash: 900 },
  ]);
  expect(context.accountBalance).toHaveBeenCalledWith('HKD');
});

it.each(['cashInfos', 'cash_infos', 'balances'])('merges native Futu %s across authorized accounts without summing converted cash twice', async field => {
  jest.spyOn(FutuMcpClient.prototype, 'callTool').mockImplementation(async (name, args) => {
    if (name === 'account_authorized_trd_accs') return { accounts: [{ acc_id: '1' }, { acc_id: '2' }] };
    if (name === 'account_positions') return { positions: [] };
    return { currency: args!.currency, total_assets: '1000', cash: '500', available_funds: '400',
      [field]: args!.acc_id === '1' ? [
        { currency: 'USD', available_cash: '100', total_cash: '120' },
        { currency: 'HKD', availableCash: '780', totalCash: '900' },
      ] : [{ currency: 'USD', free: '50', balance: '60' }] };
  });
  const account = await new FutuMcpContext('https://example.com/mcp', 'token').snapshot();
  expect(account).toMatchObject({ totalAssets: 2000, availableCash: 800, cashByCurrency: [
    { currency: 'USD', availableCash: 150, totalCash: 180 },
    { currency: 'HKD', availableCash: 780, totalCash: 900 },
  ] });
});

it('reports USD cash from Futu MCP funds when native balances are unavailable', async () => {
  jest.spyOn(FutuMcpClient.prototype, 'callTool').mockImplementation(async name => {
    if (name === 'account_authorized_trd_accs') return { accounts: [{ acc_id: '1' }] };
    if (name === 'account_positions') return { positions: [] };
    return { total_assets: '1000', cash: '500', frozen_cash: '100' };
  });
  expect(await new FutuMcpContext('https://example.com/mcp', 'token').snapshot()).toMatchObject({
    availableCash: 400, cashByCurrency: [{ currency: 'USD', availableCash: 400, totalCash: 500 }],
  });
});

it('merges Binance spot and futures coins and ignores overlapping wallet overviews', async () => {
  const prices = jest.fn(async (symbol: string) => ({ BTCUSDT: 20000, ETHUSDT: 2000, USDCUSDT: 1 }[symbol]!));
  const account = await buildBinanceSnapshot({
    spot: { balances: [
      { asset: 'USDT', free: '100', locked: '20' }, { asset: 'USDC', free: '50', locked: '10' },
      { asset: 'BTC', free: '0.01', locked: '0.002' }, { asset: 'ETH', free: '0.1', locked: '0' },
    ] },
    futures: { totalMarginBalance: '500', availableBalance: '300', totalUnrealizedProfit: '25', assets: [
      { asset: 'USDT', walletBalance: '400', availableBalance: '200' },
      { asset: 'BTC', walletBalance: '0.005', availableBalance: '0.001' },
    ] },
    wallet: [{ asset: 'USDT', balance: '99999' }],
  }, prices);
  expect(account).toMatchObject({ currency: 'USDT', totalAssets: 1120, availableCash: 400, unrealizedPnl: 25,
    cashByCurrency: [
      { currency: 'USDT', availableCash: 300, totalCash: 520 },
      { currency: 'USDC', availableCash: 50, totalCash: 60 },
      { currency: 'BTC', availableCash: 0.011, totalCash: 0.017 },
      { currency: 'ETH', availableCash: 0.1, totalCash: 0.1 },
    ] });
  expect(prices).toHaveBeenCalledTimes(3);
});

it('preserves Binance wallet-only balances and coin-margined futures collateral in native units', async () => {
  const prices = async () => 20000;
  const wallet = await buildBinanceSnapshot({ wallet: [{ coin: 'BTC', balance: '0.01', available: '0.008' }] }, prices);
  expect(wallet.cashByCurrency).toEqual([{ currency: 'BTC', availableCash: 0.008, totalCash: 0.01 }]);
  const futures = await buildBinanceSnapshot({ futures: { assets: [
    { asset: 'BTC', walletBalance: '0.01', unrealizedProfit: '0.001', availableBalance: '0.005' },
  ] } }, prices);
  expect(futures.cashByCurrency).toEqual([{ currency: 'BTC', availableCash: 0.005, totalCash: 0.01 }]);
  expect(futures.totalAssets).toBeCloseTo(220);
  expect(futures.availableCash).toBe(100);
  expect(futures.unrealizedPnl).toBe(20);
});
