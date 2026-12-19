import { createHash } from 'crypto';
import { proxyAwareFetch } from '../../../utils/http';
import { canonicalizeNewsUrl } from '../utils/rss';
import { logger } from '../../../utils/logger';
import { NewsItem } from '../../../models/signal';

interface EastMoneyNewsItem {
  InfoCode?: string;
  id?: string;
  Title?: string;
  Content?: string;
  Brief?: string;
  ShowTime?: string;
  CreateTime?: string;
  Url?: string;
  StockCodes?: string[];
}

interface EastMoneyResponse {
  success?: boolean;
  message?: string;
  code?: string | number;
  rc?: number;
  result?: { data?: Array<Record<string, unknown>> } | null;
  data?: {
    list?: EastMoneyNewsItem[];
    fastNewsList?: Array<Record<string, unknown>>;
  } | null;
  re?: EastMoneyNewsItem[];
  LivesList?: Array<Record<string, unknown>>;
}

// 东方财富 7x24 A股/股市快讯 API（无需登录，主接口为 np-listapi，降级为 newsapi kuaixun）
const PRIMARY_URL =
  'https://np-listapi.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_news_col&fastColumn=104&sortEnd=&pageSize=30';
const FALLBACK_URL =
  'https://newsapi.eastmoney.com/kuaixun/v1/getlist_104_ajaxResult_30_1_.html';

export function buildEastMoneyExternalId(
  securityCode: string | undefined,
  activeTime: string | undefined,
  title: string | undefined,
): string {
  const payload = [
    (securityCode ?? '').trim(),
    (activeTime ?? '').trim(),
    (title ?? '').trim(),
  ].join('|');
  return createHash('sha256').update(payload).digest('hex');
}

function extractAStockCodes(text: string, stockList?: unknown): string[] {
  const codes = new Set<string>();
  if (Array.isArray(stockList)) {
    for (const entry of stockList) {
      const match = String(entry ?? '').trim().match(/^(?:0|1)\.([036]\d{5})$/);
      if (match) codes.add(match[1]);
    }
  }
  const matches = text.match(/\b[036]\d{5}\b/g);
  if (matches) {
    for (const code of matches) codes.add(code);
  }
  return [...codes];
}

function parseEastMoneyPublishedAt(raw: string | undefined): Date {
  const trimmed = raw?.trim();
  if (!trimmed) return new Date();
  const isoCandidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}+08:00`
    : trimmed;
  const parsed = new Date(isoCandidate);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function parseEastMoneyPayload(rawText: string): EastMoneyResponse {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('<')) {
    throw new Error('Unexpected HTML response');
  }
  const jsonText = trimmed
    .replace(/^var\s+ajaxResult\s*=\s*/i, '')
    .replace(/;\s*$/, '');
  return JSON.parse(jsonText) as EastMoneyResponse;
}

function str(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function buildArticleUrl(code: string | undefined): string | undefined {
  return code && /^\d+$/.test(code) ? `https://finance.eastmoney.com/a/${code}.html` : undefined;
}

export function normalizeEastMoneyResponse(data: EastMoneyResponse): EastMoneyNewsItem[] {
  if (data?.success === false) {
    throw new Error(`Eastmoney API error: ${data.message ?? data.code ?? 'success=false'}`);
  }
  if (data?.code !== undefined && String(data.code) !== '1') {
    throw new Error(`Eastmoney API error code=${String(data.code)}`);
  }
  if (data?.rc !== undefined && Number(data.rc) !== 1) {
    throw new Error(`Eastmoney kuaixun error rc=${String(data.rc)}`);
  }

  const fastList = data?.data?.fastNewsList;
  if (Array.isArray(fastList)) {
    return fastList.map((item): EastMoneyNewsItem => {
      const code = str(item.code);
      const title = str(item.title) ?? '';
      const summary = str(item.summary);
      const showTime = str(item.showTime);
      const stockCodes = extractAStockCodes(`${title} ${summary ?? ''}`, item.stockList);
      return {
        InfoCode: buildEastMoneyExternalId(stockCodes[0] ?? code, showTime, title),
        Title: title,
        Content: summary,
        ShowTime: showTime,
        Url: buildArticleUrl(code),
        StockCodes: stockCodes,
      };
    });
  }

  const livesList = data?.LivesList;
  if (Array.isArray(livesList)) {
    return livesList.map((item): EastMoneyNewsItem => {
      const newsId = str(item.newsid) ?? str(item.id);
      const title = str(item.title) ?? str(item.simtitle) ?? '';
      const digest = str(item.digest) ?? str(item.simdigest);
      const showTime = str(item.showtime) ?? str(item.ordertime);
      const stockCodes = extractAStockCodes(`${title} ${digest ?? ''}`);
      return {
        InfoCode: buildEastMoneyExternalId(stockCodes[0] ?? newsId, showTime, title),
        Title: title,
        Content: digest,
        ShowTime: showTime,
        Url: str(item.url_unique) ?? str(item.url_w) ?? str(item.url_m) ?? buildArticleUrl(newsId),
        StockCodes: stockCodes,
      };
    });
  }

  const dcData = data?.result?.data;
  if (Array.isArray(dcData)) {
    return dcData.map((item): EastMoneyNewsItem => {
      const securityCode = str(item.SECURITY_CODE) ?? str(item.CODE);
      const title = str(item.TITLE) ?? str(item.NOTICE_TITLE) ?? '';
      const showTime = str(item.ACTIVE_TIME) ?? str(item.UPDATE_DATE);
      return {
        InfoCode: buildEastMoneyExternalId(securityCode, showTime, title),
        Title: title,
        Content: str(item.CONTENT) ?? str(item.MEDIA_NAME),
        ShowTime: showTime,
      };
    });
  }

  if (Array.isArray(data?.data?.list)) return data.data.list;
  if (Array.isArray(data?.re)) return data.re;

  throw new Error('Unexpected Eastmoney response structure');
}

async function fetchEastMoneyNews(url: string): Promise<EastMoneyNewsItem[]> {
  const res = await proxyAwareFetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Referer': 'https://www.eastmoney.com/',
      'Origin': 'https://www.eastmoney.com',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const data = parseEastMoneyPayload(text);
  return normalizeEastMoneyResponse(data);
}

export async function fetchAStockNews(): Promise<Partial<NewsItem>[]> {
  logger.info('Fetching A-stock news via Eastmoney...');

  let items: EastMoneyNewsItem[] = [];
  const primaryUrl = `${PRIMARY_URL}&req_trace=${Date.now()}`;
  try {
    items = await fetchEastMoneyNews(primaryUrl);
    if (items.length === 0) {
      throw new Error('Eastmoney primary API returned 0 items');
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.warn(`Eastmoney primary API failed: ${msg}, trying fallback`);
    try {
      items = await fetchEastMoneyNews(FALLBACK_URL);
    } catch (fallbackError: unknown) {
      const fbMsg = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      logger.error(`Eastmoney fallback also failed: ${fbMsg}`);
      return [];
    }
  }

  const results: Partial<NewsItem>[] = items
    .filter(item => Boolean(item.Title?.trim()))
    .map((item): Partial<NewsItem> => {
      const title = item.Title!.trim();
      const content = item.Content ?? item.Brief ?? undefined;
      const publishedRaw = item.ShowTime ?? item.CreateTime;
      const canonicalUrl = item.Url ? (canonicalizeNewsUrl(item.Url) || item.Url) : undefined;
      const externalId = item.InfoCode ?? item.id ?? buildEastMoneyExternalId(canonicalUrl ?? '', publishedRaw, title);
      const symbols = item.StockCodes?.length
        ? item.StockCodes
        : extractAStockCodes(`${title} ${content ?? ''}`);

      return {
        source: 'eastmoney',
        externalId,
        title,
        content,
        url: canonicalUrl,
        market: 'a',
        symbols: symbols.length > 0 ? symbols : undefined,
        triggerType: 'news',
        aiProcessed: false,
        publishedAt: parseEastMoneyPublishedAt(publishedRaw),
      };
    });

  logger.info(`Fetched ${results.length} A-stock news items`);
  return results;
}

export async function getAStockPrice(symbol: string): Promise<number | null> {
  // secid prefix: 1 for SH (600/601/603/605/688), 0 for SZ (000/001/002/003/300)
  const code = symbol.replace(/^(SH|SZ)\./i, '');
  const prefix = /^[16]/.test(code) ? '1' : '0';
  const secid = `${prefix}.${code}`;
  const url = `https://push2.eastmoney.com/api/qt/stock/get?secid=${secid}&fields=f43`;

  try {
    const res = await proxyAwareFetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.eastmoney.com' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json() as { data?: { f43?: number } };
    const raw = data?.data?.f43;
    if (raw == null || raw <= 0) return null;

    // Eastmoney returns price * 100 (in fen)
    const price = raw / 100;
    return isFinite(price) && price > 0 ? price : null;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error(`getAStockPrice(${symbol}) failed: ${msg}`);
    return null;
  }
}
