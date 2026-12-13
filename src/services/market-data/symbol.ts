import { ChartMarket, TradingMarket } from '../../types/market';
import { BENCHMARKS } from './benchmarks';

const EUROPE_EXCHANGES = 'L|DE|PA|AS|MI|MC|SW|BR|LS|HE|ST|CO|OL|VI|IR';

/** Infer markets for broker positions; analysis-only symbols require an explicit ChartMarket. */
export function marketFromSymbol(symbol: string): TradingMarket {
  if (/^BTC(-USD)?$/i.test(symbol)) return 'btc';
  if (/^(HK\.)|\.HK$/i.test(symbol)) return 'hk';
  if (/^(SH\.|SZ\.)|\.(SH|SS|SZ)$/i.test(symbol)) return 'a';
  return 'us';
}

/** Accept bare symbols, Futu prefixes and Longbridge suffixes; use one cache identity. */
export function normalizeSymbol(symbol: string, market: ChartMarket): string {
  let input = symbol.trim().toUpperCase();
  if (market === 'macro' || market === 'fx') {
    const aliases: Record<string, string> = market === 'macro'
      ? { TNX: '^TNX', IRX: '^IRX', DXY: 'DX-Y.NYB' }
      : { USDJPY: 'JPY=X', 'USD/JPY': 'JPY=X', USDEUR: 'EUR=X', 'USD/EUR': 'EUR=X',
        EURUSD: 'EURUSD=X', 'EUR/USD': 'EURUSD=X', USDCNY: 'CNY=X', 'USD/CNY': 'CNY=X' };
    input = Object.hasOwn(aliases, input) ? aliases[input] : input;
    if (!BENCHMARKS.some(item => item.market === market && item.symbol === input)) throw new Error(`Invalid ${market} symbol: ${symbol}`);
    return input;
  }
  if (market === 'btc') {
    if (!/^BTC(-USD)?$/.test(input)) throw new Error(`Invalid BTC symbol: ${symbol}`);
    return 'BTC-USD';
  }
  if (market === 'crypto') {
    if (!/^[A-Z][A-Z0-9]{1,14}(-USD)?$/.test(input)) throw new Error(`Invalid crypto symbol: ${symbol}`);
    return input.endsWith('-USD') ? input : `${input}-USD`;
  }
  if (market === 'index') {
    const index = BENCHMARKS.find(item => item.market === 'index' &&
      (item.symbol === input || item.id === input || item.symbol === '^' + input));
    if (!index) throw new Error(`Invalid index symbol: ${symbol}`);
    return index.symbol;
  }
  if (market === 'commodity') {
    if (!/^[A-Z]{1,5}=F$/.test(input)) throw new Error(`Invalid commodity symbol: ${symbol}`);
    return input;
  }
  if (['jp', 'eu', 'kr'].includes(market)) {
    if (BENCHMARKS.some(item => item.symbol === input && item.group === market)) return input;
    if (market === 'jp') {
      if (/^[0-9][0-9A-Z]{3}$/.test(input)) input += '.T';
      if (/^[0-9][0-9A-Z]{3}\.T$/.test(input)) return input;
    }
    if (market === 'kr') {
      // Bare Korean codes default to KOSPI; KOSDAQ requires an explicit .KQ suffix.
      if (/^\d{6}$/.test(input)) input += '.KS';
      if (/^\d{6}\.(KS|KQ)$/.test(input)) return input;
    }
    // Europe needs an exchange suffix to avoid ambiguous bare tickers.
    if (market === 'eu' && new RegExp(`^[A-Z0-9][A-Z0-9-]*\\.(${EUROPE_EXCHANGES})$`).test(input)) return input;
    throw new Error(`Invalid ${market} symbol: ${symbol}`);
  }
  if (!['us', 'hk', 'a'].includes(market)) throw new Error(`Unsupported market: ${market}`);
  if (market === 'a') input = input.replace(/\.SS$/, '.SH');
  const prefix = input.match(/^(US|HK|SH|SZ)\.(.+)$/);
  const suffix = input.match(/^(.+)\.(US|HK|SH|SZ)$/);
  const exchange = prefix?.[1] ?? suffix?.[2];
  let code = prefix?.[2] ?? suffix?.[1] ?? input;
  const expected = market === 'us' ? ['US'] : market === 'hk' ? ['HK'] : ['SH', 'SZ'];
  if (exchange && !expected.includes(exchange)) throw new Error(`Symbol ${symbol} does not belong to ${market}`);
  if (market === 'us') {
    if (new RegExp(`\\.(T|KS|KQ|${EUROPE_EXCHANGES})$`).test(code)) throw new Error(`Symbol ${symbol} does not belong to us`);
    if (!/^[A-Z][A-Z0-9.-]*$/.test(code)) throw new Error(`Invalid US symbol: ${symbol}`);
    return `${code}.US`;
  }
  if (!/^\d+$/.test(code)) throw new Error(`Invalid stock symbol: ${symbol}`);
  if (market === 'hk') {
    code = code.replace(/^0+(?=\d)/, '');
    return `${code}.HK`;
  }
  if (!/^\d{6}$/.test(code)) throw new Error(`Invalid A-share symbol: ${symbol}`);
  return `${code}.${exchange ?? (code.startsWith('6') ? 'SH' : 'SZ')}`;
}
