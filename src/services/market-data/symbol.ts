import { ChartMarket, TradingMarket } from '../../types/market';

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
  if (market === 'btc') {
    if (!/^BTC(-USD)?$/.test(input)) throw new Error(`Invalid BTC symbol: ${symbol}`);
    return 'BTC-USD';
  }
  if (market === 'index') {
    if (!['^GSPC', '^IXIC', '^DJI', '^HSI', '000001.SS'].includes(input)) throw new Error(`Invalid index symbol: ${symbol}`);
    return input;
  }
  if (market === 'commodity') {
    if (!/^[A-Z]{1,5}=F$/.test(input)) throw new Error(`Invalid commodity symbol: ${symbol}`);
    return input;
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
