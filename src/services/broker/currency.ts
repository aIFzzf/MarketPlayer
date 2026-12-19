import { AccountSnapshot } from '../../models/position';
import { getUsdExchangeRates } from './fx';

const USD_PEGS = new Set(['USD', 'USDT', 'USDC']);

export function marketCurrency(market: string): string {
  switch (market.trim().toLowerCase()) {
    case 'hk': return 'HKD';
    case 'a': return 'CNY';
    case 'us': return 'USD';
    case 'btc': return 'USDT';
    default: return 'USD';
  }
}

export function accountCurrency(snapshot: Pick<AccountSnapshot, 'broker' | 'currency'>): string {
  const explicit = snapshot.currency?.trim();
  if (explicit) return explicit.toUpperCase();
  return snapshot.broker === 'binance' ? 'USDT' : 'USD';
}

export function isSameCurrency(fromCurrency: string, toCurrency: string): boolean {
  const from = fromCurrency.trim().toUpperCase();
  const to = toCurrency.trim().toUpperCase();
  return from === to || (USD_PEGS.has(from) && USD_PEGS.has(to));
}

export function convertWithRates(
  value: number,
  fromCurrency: string,
  toCurrency: string,
  rates: Record<string, number>,
): number {
  if (!Number.isFinite(value) || value === 0 || isSameCurrency(fromCurrency, toCurrency)) {
    return value;
  }
  const from = fromCurrency.trim().toUpperCase();
  const to = toCurrency.trim().toUpperCase();
  const fromRate = USD_PEGS.has(from) ? 1 : rates[from];
  const toRate = USD_PEGS.has(to) ? 1 : rates[to];
  if (!fromRate || !toRate || !Number.isFinite(fromRate) || !Number.isFinite(toRate) || fromRate <= 0 || toRate <= 0) {
    throw new Error(`Missing FX rate for currency conversion ${from} -> ${to}`);
  }
  return (value / fromRate) * toRate;
}

export async function convertCurrency(
  value: number,
  fromCurrency: string,
  toCurrency: string,
): Promise<number> {
  if (!Number.isFinite(value) || value === 0 || isSameCurrency(fromCurrency, toCurrency)) {
    return value;
  }
  const from = fromCurrency.trim().toUpperCase();
  const to = toCurrency.trim().toUpperCase();
  const rates = await getUsdExchangeRates([from, to]);
  return convertWithRates(value, from, to, rates);
}
