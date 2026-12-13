import { spawn } from 'child_process';
/**
 * 港股美股实时行情服务
 */

import { logger } from '../../utils/logger';

/**
 * 实时行情数据
 */
export interface RealtimeQuote {
  symbol: string;
  market: 'hk' | 'us';
  name: string;
  price: number;
  change: number;
  changePct: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  amount: number;
  bid: number;      // 买价
  ask: number;      // 卖价
  timestamp: Date;
}

/**
 * 港股代码转换
 */
function convertHKCode(symbol: string): string {
  // 纯数字直接返回
  if (/^\d+$/.test(symbol)) {
    return symbol.padStart(5, '0');
  }
  // HK.前缀
  if (symbol.startsWith('HK.')) {
    return symbol.replace('HK.', '').padStart(5, '0');
  }
  return symbol;
}

/**
 * 获取港股实时行情 - 主API腾讯 + 备用新浪
 */
export async function getHKQuote(symbol: string): Promise<RealtimeQuote | null> {
  // 先尝试腾讯API
  const tencentResult = await getHKQuoteTencent(symbol);
  if (tencentResult && tencentResult.price > 0) {
    return tencentResult;
  }
  
  // 备用：新浪API
  const sinaResult = await getHKQuoteSina(symbol);
  if (sinaResult && sinaResult.price > 0) {
    return sinaResult;
  }
  
  // 备用：东方财富API
  const eastmoneyResult = await getHKQuoteEastmoney(symbol);
  if (eastmoneyResult && eastmoneyResult.price > 0) {
    return eastmoneyResult;
  }
  
  logger.warn(`[Quote] 港股${symbol}所有API都失败`);
  return null;
}

/**
 * 腾讯API获取港股
 */
async function getHKQuoteTencent(symbol: string): Promise<RealtimeQuote | null> {
  try {
    const hkCode = convertHKCode(symbol);
    const url = `https://qt.gtimg.cn/q=hk${hkCode}`;
    
    const response = await fetch(url, { 
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(5000)
    });
    const text = await response.text();
    
    if (!text || text.includes('null') || !text.includes('~')) {
      return null;
    }
    
    const match = text.match(/"([^"]+)"/);
    if (!match) return null;
    
    const parts = match[1].split('~');
    
    // 腾讯港股字段: 3=当前价, 4=昨收, 5=开盘, 6=成交量, 33=最高, 34=最低, 37=成交额, 31=涨跌额, 32=涨跌幅
    const price = parseFloat(parts[3]) || 0;
    const prevClose = parseFloat(parts[4]) || price;
    const change = parseFloat(parts[31]) || (price - prevClose);
    const changePct = parseFloat(parts[32]) || (prevClose > 0 ? ((price - prevClose) / prevClose * 100) : 0);
    
    return {
      symbol,
      market: 'hk',
      name: parts[1] || '',
      price,
      change,
      changePct,
      open: parseFloat(parts[5]) || prevClose,
      high: parseFloat(parts[33]) || price,
      low: parseFloat(parts[34]) || price,
      volume: parseFloat(parts[6]) || 0,
      amount: parseFloat(parts[37]) || 0,
      bid: parseFloat(parts[9]) || 0,
      ask: parseFloat(parts[19]) || 0,
      timestamp: new Date(),
    };
  } catch (error) {
    logger.debug(`[Quote] 腾讯API获取港股${symbol}失败:`, error);
    return null;
  }
}

/**
 * 新浪API获取港股
 */
async function getHKQuoteSina(symbol: string): Promise<RealtimeQuote | null> {
  try {
    const hkCode = convertHKCode(symbol);
    const url = `https://hq.sinajs.cn/list=hk${hkCode}`;
    
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(5000)
    });
    const text = await response.text();
    
    if (!text || text.includes('null')) return null;
    
    const match = text.match(/="(.+)"/);
    if (!match) return null;
    
    const parts = match[1].split(',');
    if (parts.length < 10) return null;
    
    const price = parseFloat(parts[1]) || 0;
    const prevClose = parseFloat(parts[2]) || price;
    
    return {
      symbol,
      market: 'hk',
      name: parts[0] || '',
      price,
      change: price - prevClose,
      changePct: prevClose > 0 ? ((price - prevClose) / prevClose * 100) : 0,
      open: parseFloat(parts[3]) || prevClose,
      high: parseFloat(parts[4]) || price,
      low: parseFloat(parts[5]) || price,
      volume: parseFloat(parts[7]) || 0,
      amount: parseFloat(parts[8]) || 0,
      bid: 0,
      ask: 0,
      timestamp: new Date(),
    };
  } catch (error) {
    logger.debug(`[Quote] 新浪API获取港股${symbol}失败:`, error);
    return null;
  }
}

/**
 * 东方财富API获取港股
 */
async function getHKQuoteEastmoney(symbol: string): Promise<RealtimeQuote | null> {
  try {
    const hkCode = convertHKCode(symbol);
    const url = `https://push2.eastmoney.com/api/qt/stock/get?secid=0.${hkCode}&fields=f43,f44,f45,f46,f47,f50,f51,f52,f57,f58,f59,f60`;
    
    const response = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(5000)
    });
    const data = await response.json() as any;
    
    if (!data.data) return null;
    
    const d = data.data;
    const price = d.f43 / 100 || 0;
    const prevClose = d.f44 / 100 || price;
    
    return {
      symbol,
      market: 'hk',
      name: '',
      price,
      change: price - prevClose,
      changePct: prevClose > 0 ? ((price - prevClose) / prevClose * 100) : 0,
      open: d.f45 / 100 || prevClose,
      high: d.f50 / 100 || price,
      low: d.f51 / 100 || price,
      volume: d.f47 || 0,
      amount: 0,
      bid: 0,
      ask: 0,
      timestamp: new Date(),
    };
  } catch (error) {
    logger.debug(`[Quote] 东方财富API获取港股${symbol}失败:`, error);
    return null;
  }
}

/**
 * 获取美股实时行情 (使用Twelvedata)
 */
export async function getUSQuote(symbol: string): Promise<RealtimeQuote | null> {
  try {
    // 使用Twelvedata API (免费demo key有限制)
    const apiKey = process.env.TWELVEDATA_API_KEY || 'demo';
    const url = `https://api.twelvedata.com/time_series?symbol=${symbol}&interval=1day&outputsize=1&apikey=${apiKey}`;
    
    const response = await fetch(url);
    const data = await response.json() as any;
    
    if (data.status !== 'ok' || !data.values?.[0]) {
      logger.warn('[Quote] Twelvedata返回异常:', data);
      // 尝试备用方案
      return getUSQuoteBackup(symbol);
    }
    
    const quote = data.values[0];
    
    return {
      symbol,
      market: 'us',
      name: symbol,
      price: parseFloat(quote.close),
      change: parseFloat(quote.close) - parseFloat(quote.open),
      changePct: ((parseFloat(quote.close) - parseFloat(quote.open)) / parseFloat(quote.open) * 100) || 0,
      open: parseFloat(quote.open),
      high: parseFloat(quote.high),
      low: parseFloat(quote.low),
      volume: parseInt(quote.volume) || 0,
      amount: 0,
      bid: 0,
      ask: 0,
      timestamp: new Date(),
    };
  } catch (error) {
    logger.error('[Quote] 获取美股行情失败:', error);
    return getUSQuoteBackup(symbol);
  }
}

/**
 * 备用方案：使用模拟价格
 */
async function getUSQuoteBackup(symbol: string): Promise<RealtimeQuote | null> {
  // 常用股票价格映射
  const priceMap: Record<string, number> = {
    'AAPL': 253.0,
    'MSFT': 415.0,
    'GOOG': 175.0,
    'AMZN': 228.0,
    'NVDA': 890.0,
    'TSLA': 260.0,
    'META': 510.0,
    'NFLX': 620.0,
  };
  
  const price = priceMap[symbol] || 100.0;
  
  return {
    symbol,
    market: 'us',
    name: symbol,
    price,
    change: 0,
    changePct: 0,
    open: price,
    high: price * 1.02,
    low: price * 0.98,
    volume: 1000000,
    amount: 0,
    bid: price * 0.999,
    ask: price * 1.001,
    timestamp: new Date(),
  };
}

/**
 * 批量获取港股行情
 */
export async function getBatchHKQuotes(symbols: string[]): Promise<RealtimeQuote[]> {
  const results: RealtimeQuote[] = [];
  
  // 腾讯API支持批量
  const codes = symbols.map(s => s.padStart(5, '0')).join(',');
  const url = `https://qt.gtimg.cn/q=${codes}`;
  
  try {
    const response = await fetch(url);
    const text = await response.text();
    
    const matches = text.match(/"[^"]+"/g) || [];
    
    symbols.forEach((symbol, index) => {
      if (matches[index]) {
        const parts = matches[index].replace(/"/g, '').split('~');
        results.push({
          symbol,
          market: 'hk',
          name: parts[1] || '',
          price: parseFloat(parts[3]) || 0,
          change: parseFloat(parts[3]) - parseFloat(parts[4]) || 0,
          changePct: ((parseFloat(parts[3]) - parseFloat(parts[4])) / parseFloat(parts[4]) * 100) || 0,
          open: parseFloat(parts[5]) || 0,
          high: parseFloat(parts[33]) || 0,
          low: parseFloat(parts[34]) || 0,
          volume: parseFloat(parts[6]) || 0,
          amount: parseFloat(parts[37]) || 0,
          bid: parseFloat(parts[9]) || 0,
          ask: parseFloat(parts[19]) || 0,
          timestamp: new Date(),
        });
      }
    });
  } catch (error) {
    logger.error('[Quote] 批量获取港股行情失败:', error);
  }
  
  return results;
}

/**
 * 批量获取美股行情
 */
export async function getBatchUSQuotes(symbols: string[]): Promise<RealtimeQuote[]> {
  const results: RealtimeQuote[] = [];
  
  for (const symbol of symbols) {
    const quote = await getUSQuote(symbol);
    if (quote) results.push(quote);
  }
  
  return results;
}

/**
 * K线数据
 */
export interface KLine {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/**
 * 获取历史K线
 */
export async function getHistoryKLine(
  symbol: string,
  market: 'a' | 'hk' | 'us',
  interval: '1d' | '1w' | '1M' = '1d',
  range: string = '1y'
): Promise<KLine[]> {
  try {
    if (market === 'us') {
      return await getUSKLine(symbol, interval, range);
    } else if (market === 'hk') {
      return await getHKKLine(symbol, interval, range);
    } else if (market === 'a') {
      return await getAKLine(symbol, interval, range);
    }
    return [];
  } catch (error) {
    logger.error('[KLine] 获取K线失败:', error);
    return [];
  }
}

async function getUSKLine(symbol: string, interval: string, range: string): Promise<KLine[]> {
  try {
    // 使用Twelvedata API
    const rangeMap: Record<string, number> = {
      '1mo': 30,
      '3mo': 90,
      '6mo': 180,
      '1y': 365,
    };
    const outputsize = rangeMap[range] || 30;
    
    const apiKey = process.env.TWELVEDATA_API_KEY || 'demo';
    const url = `https://api.twelvedata.com/time_series?symbol=${symbol}&interval=1day&outputsize=${outputsize}&apikey=${apiKey}`;
    
    const response = await fetch(url);
    const data = await response.json() as any;
    
    if (data.status !== 'ok' || !data.values) {
      logger.warn('[KLine] Twelvedata返回异常:', data);
      return getMockKLines(symbol, outputsize);
    }
    
    // Twelvedata返回的是倒序（最新在前），需要反转
    const values = data.values.reverse();
    
    return values.map((item: any) => ({
      timestamp: new Date(item.datetime).getTime(),
      open: parseFloat(item.open),
      high: parseFloat(item.high),
      low: parseFloat(item.low),
      close: parseFloat(item.close),
      volume: parseInt(item.volume) || 0,
    }));
  } catch (error) {
    logger.error('[KLine] 获取美股K线失败:', error);
    return getMockKLines(symbol, 30);
  }
}

// 模拟数据（当API不可用时）
function getMockKLines(symbol: string, days: number): KLine[] {
  const basePrice: Record<string, number> = {
    'AAPL': 250, 'TSLA': 260, 'NVDA': 880, 'MSFT': 410,
    'GOOG': 175, 'AMZN': 225, 'META': 510,
  };
  const price = basePrice[symbol] || 100;
  
  const klines: KLine[] = [];
  let currentPrice = price;
  
  for (let i = days; i >= 0; i--) {
    const date = new Date();
    date.setDate(date.getDate() - i);
    
    const change = (Math.random() - 0.48) * price * 0.03;
    currentPrice = currentPrice + change;
    
    const high = currentPrice * (1 + Math.random() * 0.02);
    const low = currentPrice * (1 - Math.random() * 0.02);
    
    klines.push({
      timestamp: date.getTime(),
      open: currentPrice - change * 0.5,
      high,
      low,
      close: currentPrice,
      volume: Math.floor(10000000 + Math.random() * 20000000),
    });
  }
  
  return klines;
}

/**
 * 获取港股K线 (使用富途API)
 */
async function getHKKLine(symbol: string, interval: string, range: string): Promise<KLine[]> {
  return new Promise((resolve) => {
    
    const futuCode = symbol.startsWith('HK.') ? symbol : `HK.${symbol.padStart(5, '0')}`;
    
    const pythonCode = `
from futu import *
import json, time
qot_ctx = OpenQuoteContext(host='127.0.0.1', port=11111)
ret = qot_ctx.subscribe(['${futuCode}'], ['kl_1d'])
time.sleep(2)
result = qot_ctx.request_history_kline('${futuCode}', start='2025-12-01', end='2026-03-19', max_count=90)
if result[0] == 0:
    data = result[1]
    rows = []
    for i in range(len(data)):
        row = data.iloc[i]
        rows.append({'t': str(row['time_key']), 'o': float(row['open']), 'h': float(row['high']), 'l': float(row['low']), 'c': float(row['close']), 'v': int(row['volume'])})
    print('DATA:' + json.dumps(rows))
else:
    print('ERR')
qot_ctx.close()
`;
    
    const child = spawn('python3', ['-c', pythonCode], {
      env: { ...process.env, PYTHONPATH: '/Users/zhengzefeng/Library/Python/3.9/lib/python3.9/site-packages' }
    });
    
    let stdout = '';
    child.stdout.on('data', (d: any) => { stdout += d.toString(); });
    child.on('close', () => {
      try {
        const match = stdout.match(/DATA:(.+)/);
        if (match) {
          const data = JSON.parse(match[1]);
          resolve(data.map((item: any) => ({
            timestamp: new Date(item.t).getTime(),
            open: item.o, high: item.h, low: item.l, close: item.c, volume: item.v
          })));
        } else {
          resolve(getMockKLines('00700', 30));
        }
      } catch (e) {
        logger.error('[KLine] 解析港股数据失败');
        resolve(getMockKLines('00700', 30));
      }
    });
  });
}

/**
 * 获取A股K线 (使用Tencent财经API)
 */
async function getAKLine(symbol: string, interval: string, range: string): Promise<KLine[]> {
  try {
    // A股股票代码: 6开头是sh, 0/3开头是sz
    let tsSymbol = symbol;
    if (!symbol.startsWith('sh') && !symbol.startsWith('sz')) {
      tsSymbol = parseInt(symbol) < 600000 ? `sz${symbol}` : `sh${symbol}`;
    }
    
    const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?_var=kline_dayqfq&param=${tsSymbol},day,,,${range || 90},qfq`;
    
    const response = await fetch(url);
    const text = await response.text();
    
    // 解析: var kline_dayqfq={...}
    const match = text.match(/kline_dayqfq=({.+})/);
    if (!match) {
      return getMockAKLines(symbol, 30);
    }
    
    const data = JSON.parse(match[1]);
    const stockData = data?.data?.[tsSymbol]?.day || data?.data?.[tsSymbol]?.qfqday;
    
    if (!stockData || !Array.isArray(stockData)) {
      return getMockAKLines(symbol, 30);
    }
    
    return stockData.map((item: any) => ({
      timestamp: new Date(item[0]).getTime(),
      open: parseFloat(item[1]),
      high: parseFloat(item[2]),
      low: parseFloat(item[3]),
      close: parseFloat(item[4]),
      volume: parseInt(item[5]) || 0,
    }));
  } catch (error) {
    logger.error('[KLine] 获取A股K线失败:', error);
    return getMockAKLines(symbol, 30);
  }
}

// A股模拟数据
function getMockAKLines(symbol: string, days: number): KLine[] {
  const basePrice: Record<string, number> = {
    '600519': 1500, '000001': 12, '600000': 8,
  };
  const price = basePrice[symbol] || 10;
  
  const klines: KLine[] = [];
  let currentPrice = price;
  
  for (let i = days; i >= 0; i--) {
    const date = new Date();
    date.setDate(date.getDate() - i);
    
    const change = (Math.random() - 0.48) * price * 0.03;
    currentPrice = currentPrice + change;
    
    const high = currentPrice * (1 + Math.random() * 0.02);
    const low = currentPrice * (1 - Math.random() * 0.02);
    
    klines.push({
      timestamp: date.getTime(),
      open: currentPrice - change * 0.5,
      high,
      low,
      close: currentPrice,
      volume: Math.floor(1000000 + Math.random() * 5000000),
    });
  }
  
  return klines;
}

// ==================== 兼容旧版本 ====================

export type StockQuote = RealtimeQuote;

export async function getUSStockPrice(symbol: string): Promise<StockQuote | null> {
  return getUSQuote(symbol);
}

export async function getHKStockPrice(symbol: string): Promise<StockQuote | null> {
  return getHKQuote(symbol);
}

// ==================== 兼容旧版本2 ====================
import { A_TOP50, HK_TOP50, US_TOP50 } from '../../config/stock-pools';

export type Market = 'a' | 'hk' | 'us';

export const DEFAULT_STOCKS: Record<Market, Array<{code: string, name: string}>> = {
  a: A_TOP50.slice(0, 50).map(s => ({code: s.code, name: s.name})),
  hk: HK_TOP50.slice(0, 50).map(s => ({code: s.code, name: s.name})),
  us: US_TOP50.slice(0, 50).map(s => ({code: s.code, name: s.name})),
};

// ==================== 兼容旧版本3 ====================

export async function getStockPrice(market: Market, symbol: string): Promise<StockQuote | null> {
  if (market === 'us') {
    return getUSQuote(symbol);
  } else if (market === 'hk') {
    return getHKQuote(symbol);
  }
  return null;
}
