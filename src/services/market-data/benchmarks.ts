import { BenchmarkGroup, ChartMarket } from '../../types/market';
import { BenchmarkDisplay } from './types';

export const MARKET_LABELS: Record<BenchmarkGroup, string> = {
  us: '美股', hk: '港股', a: 'A股', jp: '日股', eu: '欧洲股市', kr: '韩国股市',
  crypto: '虚拟货币', commodity: '大宗商品', macro: '宏观/汇率',
};

interface BenchmarkDefinition {
  id: string;
  name: string;
  symbol: string;
  market: ChartMarket;
  group: BenchmarkGroup;
  display?: BenchmarkDisplay;
}

/** Preserve index and BTC API identities while exposing their display markets. */
export const BENCHMARKS: readonly BenchmarkDefinition[] = [
  { id: 'SPX', name: 'S&P 500', symbol: '^GSPC', market: 'index', group: 'us' },
  { id: 'IXIC', name: 'NASDAQ', symbol: '^IXIC', market: 'index', group: 'us' },
  { id: 'DJI', name: 'Dow Jones', symbol: '^DJI', market: 'index', group: 'us' },
  { id: 'HSI', name: 'Hang Seng', symbol: '^HSI', market: 'index', group: 'hk' },
  { id: 'HSTECH', name: 'Hang Seng TECH', symbol: '^HSTECH', market: 'index', group: 'hk' },
  { id: 'SSE', name: 'SSE Composite', symbol: '000001.SS', market: 'index', group: 'a' },
  { id: 'SZSE', name: 'SZSE Component', symbol: '399001.SZ', market: 'index', group: 'a' },
  { id: 'N225', name: 'Nikkei 225', symbol: '^N225', market: 'index', group: 'jp' },
  { id: 'STOXX50E', name: 'EURO STOXX 50', symbol: '^STOXX50E', market: 'index', group: 'eu' },
  { id: 'GDAXI', name: 'DAX', symbol: '^GDAXI', market: 'index', group: 'eu' },
  { id: 'FTSE', name: 'FTSE 100', symbol: '^FTSE', market: 'index', group: 'eu' },
  { id: 'KS11', name: 'KOSPI', symbol: '^KS11', market: 'index', group: 'kr' },
  { id: 'KQ11', name: 'KOSDAQ', symbol: '^KQ11', market: 'index', group: 'kr' },
  { id: 'BTC', name: 'Bitcoin', symbol: 'BTC-USD', market: 'btc', group: 'crypto' },
  { id: 'ETH', name: 'Ethereum', symbol: 'ETH-USD', market: 'crypto', group: 'crypto' },
  { id: 'SOL', name: 'Solana', symbol: 'SOL-USD', market: 'crypto', group: 'crypto' },
  { id: 'GOLD', name: 'Gold', symbol: 'GC=F', market: 'commodity', group: 'commodity' },
  { id: 'WTI', name: 'WTI Oil', symbol: 'CL=F', market: 'commodity', group: 'commodity' },
  { id: 'SILVER', name: 'Silver', symbol: 'SI=F', market: 'commodity', group: 'commodity' },
  { id: 'TNX', name: '10Y美债', symbol: '^TNX', market: 'macro', group: 'macro',
    display: { unit: 'percent', precision: 3, description: '10年期美债收益率（%）' } },
  { id: 'IRX', name: '13周美债', symbol: '^IRX', market: 'macro', group: 'macro',
    display: { unit: 'percent', precision: 3, description: '13周美债收益率（3M，%）' } },
  { id: 'DXY', name: '美元指数', symbol: 'DX-Y.NYB', market: 'macro', group: 'macro',
    display: { unit: 'points', precision: 3, description: '美元指数 DXY' } },
  { id: 'USDJPY', name: '美元/日元', symbol: 'JPY=X', market: 'fx', group: 'macro',
    display: { unit: 'rate', precision: 4, baseCurrency: 'USD', quoteCurrency: 'JPY', description: 'USD/JPY 美元日元：1美元兑换的日元' } },
  { id: 'USDEUR', name: '美元/欧元', symbol: 'EUR=X', market: 'fx', group: 'macro',
    display: { unit: 'rate', precision: 4, baseCurrency: 'USD', quoteCurrency: 'EUR', description: 'USD/EUR 美元欧元：1美元兑换的欧元' } },
  { id: 'EURUSD', name: '欧元/美元', symbol: 'EURUSD=X', market: 'fx', group: 'macro',
    display: { unit: 'rate', precision: 4, baseCurrency: 'EUR', quoteCurrency: 'USD', description: 'EUR/USD 欧元美元：1欧元兑换的美元' } },
  { id: 'USDCNY', name: '中美汇率(USD/CNY)', symbol: 'CNY=X', market: 'fx', group: 'macro',
    display: { unit: 'rate', precision: 4, baseCurrency: 'USD', quoteCurrency: 'CNY', description: 'USD/CNY 美元人民币：1美元兑换的人民币' } },
];

export function getBenchmarkDisplay(symbol: string, market: ChartMarket): BenchmarkDisplay | undefined {
  return BENCHMARKS.find(item => item.symbol === symbol && item.market === market)?.display;
}

export function getMarketClassification(symbol: string, market: ChartMarket) {
  const group = market === 'index'
    ? BENCHMARKS.find(item => item.market === 'index' && item.symbol === symbol.trim().toUpperCase())?.group
    : market === 'btc' ? 'crypto' : market === 'fx' ? 'macro' : market;
  return group ? { group, marketLabel: MARKET_LABELS[group] } : { group: null, marketLabel: '大盘指数' };
}
