import axios from 'axios';
import { ChartMarket } from '../../types/market';
import { logger } from '../../utils/logger';
import { resolveChineseNames } from './names';
import { normalizeSymbol } from './symbol';

export interface StockSearchResult {
  symbol: string;
  name: string;
  nameCn?: string;
  market: ChartMarket;
  exchange: string;
  type: string;
}

const SEARCH_URL = 'https://query1.finance.yahoo.com/v1/finance/search';
const US_EXCHANGES = new Set(['NMS', 'NGM', 'NCM', 'NYQ', 'ASE', 'PCX', 'BTS', 'BATS', 'PNK', 'OBB', 'OEM', 'OQX', 'OQB']);
// A small, explicit catalog keeps common searches useful offline without inventing listings.
const CATALOG: (StockSearchResult & { aliases: string })[] = [
  { symbol: 'AAPL.US', name: 'Apple Inc.', market: 'us', exchange: 'NASDAQ', type: 'EQUITY', aliases: '苹果' },
  { symbol: 'MSFT.US', name: 'Microsoft Corporation', market: 'us', exchange: 'NASDAQ', type: 'EQUITY', aliases: '微软' },
  { symbol: 'NVDA.US', name: 'NVIDIA Corporation', market: 'us', exchange: 'NASDAQ', type: 'EQUITY', aliases: '英伟达' },
  { symbol: 'TSLA.US', name: 'Tesla, Inc.', market: 'us', exchange: 'NASDAQ', type: 'EQUITY', aliases: '特斯拉' },
  { symbol: 'AMZN.US', name: 'Amazon.com, Inc.', market: 'us', exchange: 'NASDAQ', type: 'EQUITY', aliases: '亚马逊' },
  { symbol: 'GOOGL.US', name: 'Alphabet Inc.', market: 'us', exchange: 'NASDAQ', type: 'EQUITY', aliases: '谷歌 Google' },
  { symbol: 'BABA.US', name: 'Alibaba Group Holding Limited', market: 'us', exchange: 'NYSE', type: 'EQUITY', aliases: '阿里巴巴 阿里' },
  { symbol: 'META.US', name: 'Meta Platforms, Inc.', market: 'us', exchange: 'NASDAQ', type: 'EQUITY', aliases: 'Facebook' },
  { symbol: 'BRK.B.US', name: 'Berkshire Hathaway Inc.', market: 'us', exchange: 'NYSE', type: 'EQUITY', aliases: 'BRK-B 伯克希尔' },
  { symbol: 'SPY.US', name: 'SPDR S&P 500 ETF Trust', market: 'us', exchange: 'NYSE Arca', type: 'ETF', aliases: '标普' },
  { symbol: 'QQQ.US', name: 'Invesco QQQ Trust', market: 'us', exchange: 'NASDAQ', type: 'ETF', aliases: '纳斯达克' },
  { symbol: '700.HK', name: 'Tencent Holdings Limited', market: 'hk', exchange: 'HKEX', type: 'EQUITY', aliases: '腾讯 0700 00700' },
  { symbol: '9988.HK', name: 'Alibaba Group Holding Limited', market: 'hk', exchange: 'HKEX', type: 'EQUITY', aliases: '阿里巴巴 阿里' },
  { symbol: '1810.HK', name: 'Xiaomi Corporation', market: 'hk', exchange: 'HKEX', type: 'EQUITY', aliases: '小米' },
  { symbol: '3690.HK', name: 'Meituan', market: 'hk', exchange: 'HKEX', type: 'EQUITY', aliases: '美团' },
  { symbol: '600519.SH', name: 'Kweichow Moutai Co., Ltd.', market: 'a', exchange: 'SSE', type: 'EQUITY', aliases: '贵州茅台' },
  { symbol: '000001.SZ', name: 'Ping An Bank Co., Ltd.', market: 'a', exchange: 'SZSE', type: 'EQUITY', aliases: '平安银行' },
  { symbol: '002594.SZ', name: 'BYD Company Limited', market: 'a', exchange: 'SZSE', type: 'EQUITY', aliases: '比亚迪' },
  { symbol: '300750.SZ', name: 'Contemporary Amperex Technology Co., Limited', market: 'a', exchange: 'SZSE', type: 'EQUITY', aliases: '宁德时代 CATL' },
  { symbol: 'BTC-USD', name: 'Bitcoin USD', market: 'btc', exchange: 'CCC', type: 'CRYPTOCURRENCY', aliases: '比特币 BTC' },
  { symbol: 'ETH-USD', name: 'Ethereum USD', market: 'crypto', exchange: 'CCC', type: 'CRYPTOCURRENCY', aliases: '以太坊 ETH' },
  { symbol: '7203.T', name: 'Toyota Motor Corporation', market: 'jp', exchange: 'Tokyo', type: 'EQUITY', aliases: '丰田' },
  { symbol: '005930.KS', name: 'Samsung Electronics Co., Ltd.', market: 'kr', exchange: 'KOSPI', type: 'EQUITY', aliases: '三星' },
];

function normalizeResult(value: unknown): StockSearchResult | null {
  if (!value || typeof value !== 'object') return null;
  const quote = value as Record<string, unknown>;
  if (typeof quote.symbol !== 'string' || typeof quote.quoteType !== 'string' || typeof quote.exchange !== 'string') return null;
  let symbol = quote.symbol.trim().toUpperCase();
  const type = quote.quoteType.toUpperCase(), exchange = quote.exchange.toUpperCase();
  let market: ChartMarket;
  if (type === 'INDEX') market = 'index';
  else if (type === 'FUTURE') market = 'commodity';
  else if (type === 'CRYPTOCURRENCY') market = 'btc';
  else if (['EQUITY', 'ETF'].includes(type)) {
    if (/^\d{1,5}\.HK$/.test(symbol)) market = 'hk';
    else if (/^\d{6}\.(SS|SZ)$/.test(symbol)) market = 'a';
    else if (US_EXCHANGES.has(exchange) && /^[A-Z][A-Z0-9]*(?:[.-][A-Z0-9]+)?$/.test(symbol)) {
      market = 'us';
      // Yahoo uses a dash for share classes; brokers use a dot.
      symbol = symbol.replace('-', '.');
    } else return null;
  } else return null;
  try { symbol = normalizeSymbol(symbol, market); } catch { return null; }
  if (symbol.length > 32) return null;
  const name = [quote.longname, quote.shortname].find(value => typeof value === 'string' && value.trim());
  return { symbol, name: typeof name === 'string' ? name.trim() : symbol, market,
    exchange: typeof quote.exchDisp === 'string' && quote.exchDisp.trim() ? quote.exchDisp.trim() : exchange, type };
}

async function attachChineseNames(items: StockSearchResult[]): Promise<StockSearchResult[]> {
  if (!items.length) return items;
  const names = await resolveChineseNames(items).catch(() => new Map<string, string>());
  return items.map(item => {
    const nameCn = names.get(`${item.market}:${item.symbol}`);
    return nameCn ? { ...item, nameCn } : item;
  });
}

export async function searchStocks(query: string): Promise<{ results: StockSearchResult[]; fallback: boolean }> {
  try {
    const { data } = await axios.get(SEARCH_URL, {
      params: { q: query, quotesCount: 10, newsCount: 0 }, timeout: 5000,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MarketPlayer/1.0)', Accept: 'application/json' },
    });
    if (!Array.isArray(data?.quotes)) throw new Error('Invalid search response');
    const results = new Map<string, StockSearchResult>();
    for (const quote of data.quotes) {
      const result = normalizeResult(quote);
      if (result && !results.has(`${result.market}:${result.symbol}`)) results.set(`${result.market}:${result.symbol}`, result);
      if (results.size === 10) break;
    }
    return { results: await attachChineseNames([...results.values()]), fallback: false };
  } catch {
    logger.warn('Yahoo stock search unavailable; using local catalog');
    const term = query.trim().toLowerCase().replace(/^(us|hk|sh|sz)\.(.+)$/, '$2.$1').replace(/\.ss$/, '.sh');
    const results = CATALOG.filter(item => {
      if (`${item.symbol} ${item.name} ${item.aliases}`.toLowerCase().includes(term)) return true;
      try { return normalizeSymbol(query, item.market) === item.symbol; } catch { return false; }
    })
      .slice(0, 10).map(({ aliases: _aliases, ...item }) => item);
    return { results: await attachChineseNames(results), fallback: true };
  }
}
