jest.mock('../src/services/trading/preview-store', () => jest.requireActual('./fixtures/preview-store'));
jest.mock('../src/services/broker/fx', () => ({ getUsdExchangeRates: jest.fn() }));
jest.mock('../src/db/queries', () => ({
  getUserById: jest.fn(),
  getManualPositions: jest.fn(),
  getBrokerAccount: jest.fn(),
}));
jest.mock('../src/db/postgres', () => ({ queryOne: jest.fn() }));
jest.mock('../src/services/broker', () => ({ getBrokerAdapter: jest.fn() }));
jest.mock('../src/services/market-data', () => ({ getLatestPrice: jest.fn(), getSecurityInfo: jest.fn() }));
jest.mock('../src/services/trading/quantity', () => ({
  ...jest.requireActual('../src/services/trading/quantity'),
  getQuantityRule: jest.fn(),
}));
jest.mock('../src/config', () => ({ config: { COLD_START_MODE: false } }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import { getUsdExchangeRates } from '../src/services/broker/fx';
import { accountCurrency, convertCurrency, isSameCurrency, marketCurrency } from '../src/services/broker/currency';
import { checkRisk } from '../src/services/risk/engine';
import { sizeOrder } from '../src/services/trading/validation';
import { previewOrder } from '../src/services/trading/order-preview';
import { getQuantityRule } from '../src/services/trading/quantity';
import { getBrokerAdapter } from '../src/services/broker';
import * as db from '../src/db/queries';
import { queryOne } from '../src/db/postgres';
import { AccountSnapshot } from '../src/models/position';
import { BrokerAccount, ManualPosition, User } from '../src/models/user';

const FX_RATES = { USD: 1, USDT: 1, USDC: 1, HKD: 7.8, CNY: 7.2 };

const baseUser: User = {
  id: '00000000-0000-4000-8000-000000000001',
  discordUserId: 'discord-1',
  discordUsername: 'trader',
  notificationChannels: [],
  riskPreference: 'aggressive',
  customSinglePositionLimit: 40,
  customTotalPositionLimit: 90,
  dailySignalLimit: 20,
  riskAgreementSigned: true,
  isActive: true,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const futuUsdSnapshot: AccountSnapshot = {
  broker: 'futu',
  currency: 'USD',
  totalAssets: 31887,
  availableCash: 17727,
  positions: [
    {
      symbol: '3968.HK',
      market: 'hk',
      currency: 'HKD',
      quantity: 1000,
      marketValue: 51750,
      positionPct: 20.8,
      currentPrice: 51.75,
    },
  ],
  totalPositionPct: 20.8,
  fetchedAt: new Date(),
  source: 'live',
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getUsdExchangeRates).mockResolvedValue(FX_RATES);
  jest.mocked(getQuantityRule).mockImplementation(async (_userId, _broker, symbol, market) => {
    if (market === 'hk') return { step: symbol === '3968.HK' ? 500 : 100, note: 'HK board lot' };
    if (market === 'a') return { step: 100, note: 'A-share lot' };
    return { step: 1, note: 'US whole shares' };
  });
  jest.mocked(db.getUserById).mockResolvedValue(baseUser);
  jest.mocked(db.getManualPositions).mockResolvedValue([]);
  jest.mocked(db.getBrokerAccount).mockResolvedValue({
    id: 'acc-1',
    userId: baseUser.id,
    broker: 'futu',
    encryptedCredentials: 'enc',
    isActive: true,
    createdAt: new Date(),
  } as BrokerAccount);
  jest.mocked(queryOne).mockResolvedValue(null);
  jest.mocked(getBrokerAdapter).mockReturnValue({
    broker: 'futu',
    getAccountSnapshotForOrder: jest.fn(async () => futuUsdSnapshot),
  } as never);
});

describe('currency helpers', () => {
  it('maps markets and accounts to expected currencies', () => {
    expect(marketCurrency('hk')).toBe('HKD');
    expect(marketCurrency('a')).toBe('CNY');
    expect(marketCurrency('us')).toBe('USD');
    expect(marketCurrency('btc')).toBe('USDT');
    expect(marketCurrency('unknown')).toBe('USD');

    expect(accountCurrency({ broker: 'futu', currency: 'USD' })).toBe('USD');
    expect(accountCurrency({ broker: 'futu' })).toBe('USD');
    expect(accountCurrency({ broker: 'binance' })).toBe('USDT');
    expect(accountCurrency({ broker: 'longbridge', currency: 'hkd' })).toBe('HKD');
  });

  it('skips FX lookups for identical currencies and USD/USDT/USDC pegs', async () => {
    expect(isSameCurrency('USD', 'USD')).toBe(true);
    expect(isSameCurrency('USD', 'USDT')).toBe(true);
    expect(isSameCurrency('USDT', 'USDC')).toBe(true);
    expect(isSameCurrency('USD', 'HKD')).toBe(false);

    expect(await convertCurrency(1234.5, 'USD', 'USD')).toBe(1234.5);
    expect(await convertCurrency(1234.5, 'USD', 'USDT')).toBe(1234.5);
    expect(await convertCurrency(1234.5, 'USDT', 'USD')).toBe(1234.5);
    expect(getUsdExchangeRates).not.toHaveBeenCalled();

    expect(await convertCurrency(780, 'HKD', 'USD')).toBeCloseTo(100, 6);
    expect(getUsdExchangeRates).toHaveBeenCalledTimes(1);
  });
});

describe('cross-currency FX conversion in risk engine and order sizing/preview', () => {
  it('converts HKD position (51,750 HKD) in a USD account (31,887 USD) to ~20.8% instead of 162.4%', async () => {
    const result = await checkRisk({
      user: baseUser,
      symbol: '3968.HK',
      market: 'hk',
      direction: 'buy',
      suggestedPositionPct: 10,
      accountSnapshot: futuUsdSnapshot,
      manualPositions: [],
    });

    // 51,750 HKD / 7.8 = 6,634.615 USD; 6,634.615 / 31,887 * 100 = 20.8066%
    expect(result.currentSinglePositionPct).toBeCloseTo(20.81, 1);
    expect(result.currentTotalPositionPct).toBeCloseTo(20.81, 1);
    expect(result.projectedSinglePositionPct).toBeCloseTo(30.81, 1);
    expect(result.projectedTotalPositionPct).toBeCloseTo(30.81, 1);
    expect(result.status).toBe('pass');
    expect(result.blockReasons).toEqual([]);
    expect(getUsdExchangeRates).toHaveBeenCalledWith(['USD', 'HKD']);
  });

  it('converts manual HKD positions when merging into a USD account', async () => {
    const manualPositions: ManualPosition[] = [
      {
        id: 'm-1',
        userId: baseUser.id,
        symbol: '3968.HK',
        market: 'hk',
        quantity: 500,
        avgCost: 52, // 26,000 HKD = 3,333.33 USD -> +10.45%
        updatedAt: new Date(),
      },
    ];

    const result = await checkRisk({
      user: baseUser,
      symbol: '3968.HK',
      market: 'hk',
      direction: 'buy',
      suggestedPositionPct: 5,
      accountSnapshot: futuUsdSnapshot,
      manualPositions,
    });

    // (51,750 + 26,000) HKD / 7.8 = 9,967.95 USD; 9,967.95 / 31,887 * 100 = 31.26%
    expect(result.currentSinglePositionPct).toBeCloseTo(31.26, 1);
    expect(result.currentTotalPositionPct).toBeCloseTo(31.26, 1);
    expect(result.status).toBe('pass');
  });

  it('buying 500 shares of 3968.HK @ 51 HKD in a USD account with 17,727 USD cash converts required cash to ~$3,269 USD and does not falsely fail 可用资金不足', async () => {
    const sized = await sizeOrder('3968.HK', 'hk', futuUsdSnapshot, {
      broker: 'futu',
      quantity: 500,
      price: 51,
    }, baseUser.id);

    // 500 * 51 = 25,500 HKD -> 25,500 / 7.8 = 3,269.23 USD -> 10.2526% of 31,887 USD
    expect(sized.quantity).toBe(500);
    expect(sized.positionPct).toBeCloseTo(10.25, 2);

    const preview = await previewOrder(baseUser.id, {
      broker: 'futu',
      symbol: '3968.HK',
      market: 'hk',
      direction: 'buy',
      quantity: 500,
      price: 51,
    });

    expect(preview.estimatedNotional).toBe(25500);
    expect(preview.riskCheck.status).toBe('pass');
    expect(preview.riskCheck.currentSinglePositionPct).toBeCloseTo(20.81, 1);
    expect(preview.riskCheck.projectedSinglePositionPct).toBeCloseTo(31.06, 1);
    expect(preview.riskCheck.blockReasons).toEqual([]);
    expect(preview.riskCheck.blockReasons.some(reason => reason.includes('可用资金不足'))).toBe(false);

    // Verify cash check still blocks when availableCash is genuinely below ~$3,269 USD
    const lowCashSnapshot: AccountSnapshot = { ...futuUsdSnapshot, availableCash: 2000 };
    const lowCashRisk = await checkRisk({
      user: baseUser,
      symbol: '3968.HK',
      market: 'hk',
      direction: 'buy',
      suggestedPositionPct: sized.positionPct,
      accountSnapshot: lowCashSnapshot,
      manualPositions: [],
    });
    expect(lowCashRisk.status).toBe('blocked');
    expect(lowCashRisk.blockReasons).toContainEqual(expect.stringContaining('可用资金不足，需要约$3269，当前可用$2000'));
  });

  it('sizing by positionPct (10% of 31,887 USD) for an HK stock converts 3,188.7 USD -> ~24,872 HKD before dividing by HKD price', async () => {
    const sized = await sizeOrder('0700.HK', 'hk', futuUsdSnapshot, {
      broker: 'futu',
      positionPct: 10,
      price: 50,
    }, baseUser.id);

    // 10% of 31,887 USD = 3,188.7 USD -> * 7.8 = 24,871.86 HKD -> / 50 HKD = 497.4372 shares -> lot 100 -> 400 shares
    expect(sized.requestedQuantity).toBeCloseTo(24871.86 / 50, 2);
    expect(sized.quantity).toBe(400);
    // 400 * 50 = 20,000 HKD -> / 7.8 = 2,564.10 USD -> / 31,887 * 100 = 8.041%
    expect(sized.positionPct).toBeCloseTo(8.04, 2);
  });

  it('keeps same-currency USD/US orders unchanged and makes no unnecessary FX calls', async () => {
    const usdSnapshot: AccountSnapshot = {
      broker: 'futu',
      currency: 'USD',
      totalAssets: 50000,
      availableCash: 25000,
      positions: [
        {
          symbol: 'AAPL.US',
          market: 'us',
          currency: 'USD',
          quantity: 50,
          marketValue: 10000,
          positionPct: 20,
        },
      ],
      totalPositionPct: 20,
      fetchedAt: new Date(),
      source: 'live',
    };

    const sized = await sizeOrder('AAPL', 'us', usdSnapshot, {
      broker: 'futu',
      positionPct: 10,
      price: 200,
    }, baseUser.id);

    expect(sized.quantity).toBe(25);
    expect(sized.positionPct).toBeCloseTo(10, 6);

    const risk = await checkRisk({
      user: baseUser,
      symbol: 'AAPL.US',
      market: 'us',
      direction: 'buy',
      suggestedPositionPct: sized.positionPct,
      accountSnapshot: usdSnapshot,
      manualPositions: [],
    });

    expect(risk.currentSinglePositionPct).toBeCloseTo(20, 6);
    expect(risk.projectedSinglePositionPct).toBeCloseTo(30, 6);
    expect(risk.status).toBe('pass');
    expect(getUsdExchangeRates).not.toHaveBeenCalled();
  });
});
