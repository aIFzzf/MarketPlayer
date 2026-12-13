const mockGet = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: (...args: unknown[]) => mockGet(...args) } }));

let getUsdExchangeRates: typeof import('../src/services/broker/fx').getUsdExchangeRates;
beforeEach(() => {
  mockGet.mockReset();
  jest.isolateModules(() => { ({ getUsdExchangeRates } = require('../src/services/broker/fx')); });
});
afterEach(() => { jest.restoreAllMocks(); });
const chart = (price: unknown) => ({ data: { chart: { result: [{ meta: { regularMarketPrice: price } }] } } });

it('uses live USD FX quotes, caches them, and deduplicates concurrent requests', async () => {
  mockGet.mockImplementation(async (url: string) => chart(url.includes('CNY') ? 7.1 : 7.75));
  const [rates, same] = await Promise.all([getUsdExchangeRates(['CNY', 'HKD']), getUsdExchangeRates(['CNY', 'HKD'])]);
  expect(rates).toEqual({ USD: 1, USDT: 1, USDC: 1, CNY: 7.1, HKD: 7.75 });
  expect(same).toEqual(rates);
  expect(mockGet).toHaveBeenCalledTimes(2);
  expect(mockGet).toHaveBeenCalledWith(expect.stringContaining('CNY=X'), expect.objectContaining({ timeout: 3000 }));
  await getUsdExchangeRates(['CNY', 'HKD']);
  expect(mockGet).toHaveBeenCalledTimes(2);
});

it.each([null, 0, -1, NaN, '7.1'])('uses sensible fallbacks for invalid FX quotes (%s)', async price => {
  mockGet.mockResolvedValue(chart(price));
  expect(await getUsdExchangeRates(['CNY', 'HKD'])).toEqual({ USD: 1, USDT: 1, USDC: 1, CNY: 7.2, HKD: 7.8 });
});

it('survives FX timeouts, skips network reads for USD pegs, and never invents a rate for unsupported currencies', async () => {
  mockGet.mockRejectedValue(new Error('timeout'));
  expect(await getUsdExchangeRates(['USD', 'USDT', 'USDC'])).toEqual({ USD: 1, USDT: 1, USDC: 1 });
  expect(mockGet).not.toHaveBeenCalled();
  expect(await getUsdExchangeRates(['CNY', 'HKD', 'XYZ'])).toEqual({ USD: 1, USDT: 1, USDC: 1, CNY: 7.2, HKD: 7.8 });
});

it('retains the last usable live quote when refresh fails after cache expiry', async () => {
  let now = Date.now();
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  mockGet.mockResolvedValueOnce(chart(7.1));
  expect((await getUsdExchangeRates(['CNY'])).CNY).toBe(7.1);
  now += 300001;
  mockGet.mockRejectedValueOnce(new Error('offline'));
  expect((await getUsdExchangeRates(['CNY'])).CNY).toBe(7.1);
  expect(mockGet).toHaveBeenCalledTimes(2);
});
