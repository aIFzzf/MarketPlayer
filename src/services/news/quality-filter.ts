import type { NewsItem } from '../../models/signal';

export interface NewsQualityResult {
  pass: boolean;
  reason?: string;
  category?: 'catalyst' | 'macro' | 'earnings' | 'market' | 'commentary' | 'pr';
}

// Use the browser-safe implementation on both sides, including in packaged builds.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const qualityFilter = require('../../../public/js/news-quality-filter.js') as {
  isHighSignalNews(item: Partial<NewsItem>): NewsQualityResult;
};

export function isHighSignalNews(item: Partial<NewsItem>): NewsQualityResult {
  return qualityFilter.isHighSignalNews(item);
}

export function filterHighSignalNews<T extends Partial<NewsItem>>(items: T[]): T[] {
  return items.filter(item => isHighSignalNews(item).pass);
}
