import type { NewsItem } from '../../models/signal';

export interface NewsQualityResult {
  pass: boolean;
  reason?: string;
  category?: 'vip' | 'catalyst' | 'macro' | 'earnings' | 'market' | 'commentary' | 'pr';
}

// Use the browser-safe implementation on both sides, including in packaged builds.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const qualityFilter = require('../../../public/js/news-quality-filter.js') as {
  headlineKey(item: Partial<NewsItem>): string;
  isDemoNews(item: Partial<NewsItem>): boolean;
  priorityNews(item: Partial<NewsItem>): NewsQualityResult;
  isHighSignalNews(item: Partial<NewsItem>): NewsQualityResult;
};

export function isHighSignalNews(item: Partial<NewsItem>): NewsQualityResult {
  return qualityFilter.isHighSignalNews(item);
}

export function filterHighSignalNews<T extends Partial<NewsItem>>(items: T[]): T[] {
  return items.filter(item => isHighSignalNews(item).pass);
}

export const { isDemoNews, priorityNews, headlineKey } = qualityFilter;

// Keep the latest reports plus a few material events when the wire is noisy.
export function workbenchNews(items: NewsItem[]): NewsItem[] {
  const available = items.filter(item => !isDemoNews(item));
  const featured = new Set(available.filter(item => priorityNews(item).pass).slice(0, 10));
  const ordinary = available.filter(item => !featured.has(item)).slice(0, 30 - featured.size);
  const selected = new Set([...featured, ...ordinary]);
  return available.filter(item => selected.has(item));
}
