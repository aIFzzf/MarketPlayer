import { getBenchmarks } from './index';
import { BenchmarkSnapshot, Quote } from './types';
import { getRecentNews } from '../../db/queries';
import { User } from '../../models/user';
import { priorityNews } from '../news/quality-filter';
import { createNotificationPayload } from '../notification/payload';
import { publishTradingEvent } from '../notification/events';
import { DeliveryResults } from '../notification/types';
import { logger } from '../../utils/logger';

export interface DailyReviewSection {
  id: 'indices' | 'commodities' | 'treasuries' | 'fx' | 'news';
  title: string;
  items: string[];
}
export interface DailyMarketReview {
  generatedAt: string;
  title: string;
  summaryText: string;
  sections: DailyReviewSection[];
  /** Number of usable benchmark quotes, excluding unavailable members. */
  benchmarksCount: number;
}

export function dailyReviewDate(date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const signed = (value: number, digits = 2): string => `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`;

/** Quotes are the latest available per market, including the last close on holidays. */
export async function buildDailyMarketReview(): Promise<DailyMarketReview> {
  const [benchmarkResult, newsResult] = await Promise.allSettled([getBenchmarks(), getRecentNews(100)]);
  const now = new Date();
  if (benchmarkResult.status === 'rejected') logger.warn('Daily review benchmark data unavailable', benchmarkResult.reason);
  if (newsResult.status === 'rejected') logger.warn('Daily review news unavailable', newsResult.reason);
  const benchmarks = benchmarkResult.status === 'fulfilled' ? benchmarkResult.value : [];
  const bySymbol = new Map(benchmarks.map(item => [item.symbol, item]));
  const usable = (item?: BenchmarkSnapshot): item is BenchmarkSnapshot & { quote: Quote } => {
    if (!item?.quote || !finite(item.quote.price)) return false;
    return ['^TNX', '^IRX'].includes(item.symbol) || item.quote.price > 0;
  };
  const quoteLine = (symbol: string, label: string, digits = 2, unit = ''): string => {
    const item = bySymbol.get(symbol);
    const prefix = `${label} (${symbol})`;
    if (!usable(item)) return `${prefix}：暂无行情`;
    const change = finite(item.changePct) ? `${signed(item.changePct)}%` : '涨跌幅暂无';
    const source = item.quote.sourceSymbol;
    return `${prefix}：${item.quote.price.toFixed(digits)}${unit} · ${change}${source ? `（代理报价 ${source}）` : ''}`;
  };
  const section = (id: DailyReviewSection['id'], title: string, members: [string, string][], digits = 2): DailyReviewSection =>
    ({ id, title, items: members.map(([symbol, label]) => quoteLine(symbol, label, digits)) });
  const sections: DailyReviewSection[] = [
    section('indices', '全球大盘', [
      ['^GSPC', '美股·标普500'], ['^IXIC', '美股·纳斯达克'],
      ['^HSI', '港股·恒生指数'], ['^HSTECH', '港股·恒生科技'], ['000001.SS', 'A股·上证指数'],
      ['^N225', '日股·日经225'], ['^STOXX50E', '欧洲·欧元区斯托克50'], ['^KS11', '韩国·KOSPI'],
      ['BTC-USD', '比特币'], ['ETH-USD', '以太坊'],
    ]),
    section('commodities', '大宗商品', [['GC=F', '黄金'], ['CL=F', 'WTI原油'], ['SI=F', '白银']]),
    { id: 'treasuries', title: '美元与美债', items: [
      quoteLine('DX-Y.NYB', '美元指数', 3), quoteLine('^TNX', '10年期美债收益率', 3, '%'),
      quoteLine('^IRX', '13周期美债收益率（3M）', 3, '%'),
    ] },
    section('fx', '主要汇率', [
      ['JPY=X', 'USD/JPY 美元/日元'], ['EUR=X', 'USD/EUR 美元/欧元'],
      ['EURUSD=X', 'EUR/USD 欧元/美元'], ['CNY=X', 'USD/CNY 美元/人民币'],
    ], 4),
  ];
  const long = bySymbol.get('^TNX'), short = bySymbol.get('^IRX');
  sections[2].items.push(usable(long) && usable(short)
    ? `10Y-3M 美债利差：${signed((long.quote.price - short.quote.price) * 100, 1)} bps（13周为3M代理）`
    : '10Y-3M 美债利差：暂无数据');

  const news = newsResult.status === 'fulfilled' ? newsResult.value : [];
  const published = (item: typeof news[number]): number => new Date(item.publishedAt ?? item.createdAt).getTime();
  const seen = new Set<string>();
  const headlines = news.filter(item => priorityNews(item).pass)
    .filter(item => published(item) >= now.getTime() - 24 * 3600_000 && published(item) <= now.getTime())
    .sort((a, b) => published(b) - published(a))
    .filter(item => {
      const key = item.title.trim().replace(/\s+/g, ' ');
      if (seen.has(key)) return false;
      seen.add(key); return true;
    }).slice(0, 3).map(item => `${item.title.trim().replace(/\s+/g, ' ')}${item.source ? `（${item.source}）` : ''}`);
  sections.push({ id: 'news', title: '重点快讯摘要', items: headlines.length ? headlines
    : [newsResult.status === 'rejected' ? '快讯暂不可用' : '近24小时暂无高信号快讯'] });
  const title = `每日市场复盘 · ${dailyReviewDate(now)}`;
  const summaryText = [title, '行情为各市场最近可用报价，涨跌幅相对前收盘；汇率为1单位基础货币的兑换值。',
    ...sections.map(item => `【${item.title}】\n${item.items.join('\n')}`)].join('\n\n');
  return { generatedAt: now.toISOString(), title, summaryText, sections,
    benchmarksCount: benchmarks.filter(usable).length };
}

export async function pushDailyMarketReview(user: User, review?: DailyMarketReview): Promise<DeliveryResults> {
  const recap = review ?? await buildDailyMarketReview();
  const payload = createNotificationPayload('daily_review', recap.title, recap.summaryText, {
    generatedAt: recap.generatedAt, benchmarksCount: recap.benchmarksCount,
  });
  // The legacy pusher imports bot workers; read-only review requests must not start them.
  const { pushNotification } = await import('../notification/pusher');
  const results = await pushNotification(user, payload);
  if (user.notificationPreferences?.events?.daily_review !== false) {
    publishTradingEvent('daily_review', { review: recap, results }, user.id);
  }
  return results;
}
