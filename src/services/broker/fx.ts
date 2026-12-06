import axios from 'axios';

// Units of currency per USD. Stablecoins use their USD peg for summary reporting.
const FALLBACK_RATES: Record<string, number> = { USD: 1, USDT: 1, USDC: 1, CNY: 7.2, CNH: 7.2, HKD: 7.8 };
const cache = new Map<string, { rate: number; expiresAt: number }>();
const pending = new Map<string, Promise<number | undefined>>();

async function usdRate(currency: string): Promise<number | undefined> {
  if (['USD', 'USDT', 'USDC'].includes(currency)) return 1;
  const cached = cache.get(currency);
  if (cached && cached.expiresAt > Date.now()) return cached.rate;
  const existing = pending.get(currency);
  if (existing) return existing;
  const request = (async () => {
    let rate: number | undefined;
    try {
      // Same Yahoo chart source as market-data/public-fallback; XXX=X quotes USD/XXX.
      if (!/^[A-Z]{3}$/.test(currency)) throw new Error('Unsupported account currency');
      const { data } = await axios.get(`https://query1.finance.yahoo.com/v8/finance/chart/${currency}=X`, {
        params: { interval: '1d', range: '1d' }, timeout: 3000,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MarketPlayer/1.0)', Accept: 'application/json' },
      });
      const price: unknown = data?.chart?.error ? undefined : data?.chart?.result?.[0]?.meta?.regularMarketPrice;
      if (typeof price === 'number' && Number.isFinite(price) && price > 0) rate = price;
    } catch { /* An FX outage must not hide a portfolio. */ }
    const live = rate != null;
    rate ??= cached?.rate ?? FALLBACK_RATES[currency];
    if (rate != null) cache.set(currency, { rate, expiresAt: Date.now() + (live ? 300000 : 60000) });
    return rate;
  })();
  pending.set(currency, request);
  try { return await request; } finally { pending.delete(currency); }
}

/** Fetch once per currency, retaining the last usable quote during provider outages. */
export async function getUsdExchangeRates(currencies: string[]): Promise<Record<string, number>> {
  const rates: Record<string, number> = { USD: 1, USDT: 1, USDC: 1 };
  await Promise.all([...new Set(currencies.map(currency => currency.toUpperCase()))].map(async currency => {
    const rate = await usdRate(currency);
    if (rate != null) rates[currency] = rate;
  }));
  return rates;
}
