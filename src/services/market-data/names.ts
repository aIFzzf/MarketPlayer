import axios from 'axios';
import { redisClient } from '../../db/redis';
import { ChartMarket } from '../../types/market';
import { BENCHMARKS } from './benchmarks';
import { normalizeSymbol } from './symbol';

const TENCENT_QUOTE_URL = 'https://qt.gtimg.cn/q=';
const NAME_TTL_SECONDS = 86400;
const MEMORY_CACHE_MAX = 2000;

/** Curated Chinese names for benchmarks, crypto, and major US/HK/A/JP/KR tickers. */
export const KNOWN_ZH_NAMES: Readonly<Record<string, string>> = {
  // Benchmarks & Indices
  '^GSPC': '标普500指数',
  '^IXIC': '纳斯达克综合指数',
  '^DJI': '道琼斯工业指数',
  '^HSI': '恒生指数',
  '^HSTECH': '恒生科技指数',
  '000001.SS': '上证综指',
  '399001.SZ': '深证成指',
  '^N225': '日经225指数',
  '^STOXX50E': '欧洲斯托克50',
  '^GDAXI': '德国DAX指数',
  '^FTSE': '英国富时100',
  '^KS11': '韩国综合指数',
  '^KQ11': '韩国科斯达克',
  // Crypto & Commodities
  'BTC-USD': '比特币',
  'ETH-USD': '以太坊',
  'SOL-USD': '索拉纳',
  'GC=F': '黄金期货',
  'CL=F': 'WTI原油',
  'SI=F': '白银期货',
  // Major US Stocks & ETFs
  'AAPL.US': '苹果',
  'MSFT.US': '微软',
  'NVDA.US': '英伟达',
  'TSLA.US': '特斯拉',
  'AMZN.US': '亚马逊',
  'GOOGL.US': '谷歌',
  'GOOG.US': '谷歌',
  'META.US': 'Meta',
  'BABA.US': '阿里巴巴',
  'BRK.B.US': '伯克希尔·哈撒韦B',
  'BRK.A.US': '伯克希尔·哈撒韦A',
  'AMD.US': '超威半导体',
  'INTC.US': '英特尔',
  'NFLX.US': '奈飞',
  'AVGO.US': '博通',
  'TSM.US': '台积电',
  'ORCL.US': '甲骨文',
  'CRM.US': '赛富时',
  'QCOM.US': '高通',
  'ADBE.US': '奥多比',
  'COST.US': '开市客',
  'WMT.US': '沃尔玛',
  'JPM.US': '摩根大通',
  'BAC.US': '美国银行',
  'GS.US': '高盛',
  'V.US': '维萨',
  'MA.US': '万事达',
  'UNH.US': '联合健康',
  'JNJ.US': '强生',
  'LLY.US': '礼来',
  'NVO.US': '诺和诺德',
  'PG.US': '宝洁',
  'KO.US': '可口可乐',
  'PEP.US': '百事可乐',
  'DIS.US': '迪士尼',
  'NKE.US': '耐克',
  'MCD.US': '麦当劳',
  'SBUX.US': '星巴克',
  'BA.US': '波音',
  'ASML.US': '阿斯麦',
  'ARM.US': '安谋',
  'SMCI.US': '超微电脑',
  'UBER.US': '优步',
  'COIN.US': 'Coinbase',
  'PLTR.US': 'Palantir',
  'MSTR.US': '微策略 (Strategy)',
  'PDD.US': '拼多多',
  'JD.US': '京东',
  'BIDU.US': '百度',
  'NIO.US': '蔚来',
  'XPEV.US': '小鹏汽车',
  'LI.US': '理想汽车',
  'BILI.US': '哔哩哔哩',
  'FUTU.US': '富途控股',
  'SPCX.US': 'SpaceX',
  'SPY.US': '标普500指数ETF',
  'QQQ.US': '纳指100ETF',
  'IWM.US': '罗素2000ETF',
  'DIA.US': '道指ETF',
  'TLT.US': '20+年期美债ETF',
  'GLD.US': '黄金ETF',
  // Major HK / A / JP / KR Stocks
  '700.HK': '腾讯控股',
  '9988.HK': '阿里巴巴-W',
  '1810.HK': '小米集团-W',
  '3690.HK': '美团-W',
  '9618.HK': '京东集团-SW',
  '9999.HK': '网易-S',
  '1211.HK': '比亚迪股份',
  '600519.SH': '贵州茅台',
  '000001.SZ': '平安银行',
  '002594.SZ': '比亚迪',
  '300750.SZ': '宁德时代',
  '7203.T': '丰田汽车',
  '005930.KS': '三星电子',
};

const memoryCache = new Map<string, string>();
const gbkDecoder = new TextDecoder('gbk');

export function clearNameCacheForTests(): void {
  memoryCache.clear();
}

function cacheKey(symbol: string, market: ChartMarket): string {
  return `${market}:${symbol}`;
}

function setMemoryCache(key: string, name: string): void {
  if (memoryCache.size >= MEMORY_CACHE_MAX) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  memoryCache.set(key, name);
}

/** Map a normalized symbol to Tencent Finance's query code (e.g. AAPL.US -> usAAPL). */
export function toTencentCode(symbol: string, market: ChartMarket): string | null {
  if (market === 'us') {
    const ticker = symbol.replace(/\.US$/i, '');
    return /^[A-Z0-9.-]+$/i.test(ticker) ? `us${ticker}` : null;
  }
  if (market === 'hk') {
    const code = symbol.replace(/\.HK$/i, '');
    return /^\d{1,5}$/.test(code) ? `hk${code.padStart(5, '0')}` : null;
  }
  if (market === 'a') {
    const match = symbol.match(/^(\d{6})\.(SH|SZ)$/i);
    if (!match) return null;
    return `${match[2].toLowerCase()}${match[1]}`;
  }
  return null;
}

/** Parse Tencent qt.gtimg.cn GBK response body into code -> Chinese name map. */
export function parseTencentNames(body: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const line of body.split(';')) {
    const match = line.match(/v_([A-Za-z0-9._-]+)="([^"]*)"/);
    if (!match) continue;
    const [, code, payload] = match;
    const fields = payload.split('~');
    const rawName = fields[1]?.trim();
    if (rawName && rawName !== '--') {
      result.set(code, rawName);
    }
  }
  return result;
}

function decodeTencentBody(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return gbkDecoder.decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return gbkDecoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return '';
}

async function fetchTencentNames(codes: string[]): Promise<Map<string, string>> {
  if (!codes.length) return new Map();
  try {
    const { data } = await axios.get<ArrayBuffer>(`${TENCENT_QUOTE_URL}${codes.join(',')}`, {
      responseType: 'arraybuffer',
      timeout: 2500,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MarketPlayer/1.0)' },
    });
    const decoded = decodeTencentBody(data);
    return decoded ? parseTencentNames(decoded) : new Map();
  } catch {
    return new Map();
  }
}

export function getKnownChineseName(symbol: string, market: ChartMarket): string | null {
  if (Object.hasOwn(KNOWN_ZH_NAMES, symbol)) return KNOWN_ZH_NAMES[symbol];
  const benchmark = BENCHMARKS.find(item => item.symbol === symbol && item.market === market);
  if (benchmark?.name) return benchmark.name;
  return null;
}

/**
 * Resolve Chinese display names for a batch of symbols.
 * Uses curated dictionary -> memory cache -> Redis cache -> Tencent Finance live lookup.
 */
export async function resolveChineseNames(
  items: readonly { symbol: string; market: ChartMarket; preferredName?: string | null }[],
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  const pending: { key: string; symbol: string; market: ChartMarket; tencentCode: string }[] = [];

  for (const item of items) {
    let normalized: string;
    try { normalized = normalizeSymbol(item.symbol, item.market); } catch { continue; }
    const key = cacheKey(normalized, item.market);
    if (resolved.has(key)) continue;

    const preferred = item.preferredName?.trim();
    if (preferred) {
      resolved.set(key, preferred);
      setMemoryCache(key, preferred);
      continue;
    }

    const known = getKnownChineseName(normalized, item.market);
    if (known) {
      resolved.set(key, known);
      continue;
    }

    const cachedMem = memoryCache.get(key);
    if (cachedMem) {
      resolved.set(key, cachedMem);
      continue;
    }

    let cachedRedis: string | null = null;
    try {
      cachedRedis = await redisClient.get(`market-data:name-zh:${key}`);
    } catch { /* Redis is optional. */ }
    if (cachedRedis) {
      resolved.set(key, cachedRedis);
      setMemoryCache(key, cachedRedis);
      continue;
    }

    const tencentCode = toTencentCode(normalized, item.market);
    if (tencentCode) {
      pending.push({ key, symbol: normalized, market: item.market, tencentCode });
    }
  }

  if (pending.length) {
    const fetched = await fetchTencentNames(pending.map(item => item.tencentCode));
    for (const item of pending) {
      const name = fetched.get(item.tencentCode);
      if (!name) continue;
      resolved.set(item.key, name);
      setMemoryCache(item.key, name);
      try {
        await redisClient.setEx(`market-data:name-zh:${item.key}`, NAME_TTL_SECONDS, name);
      } catch { /* Redis is optional. */ }
    }
  }

  return resolved;
}

export async function resolveChineseName(
  symbol: string,
  market: ChartMarket,
  preferredName?: string | null,
): Promise<string | null> {
  let normalized: string;
  try { normalized = normalizeSymbol(symbol, market); } catch { return null; }
  const map = await resolveChineseNames([{ symbol: normalized, market, preferredName }]);
  return map.get(cacheKey(normalized, market)) ?? null;
}
