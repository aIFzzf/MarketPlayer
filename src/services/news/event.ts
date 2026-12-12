import { createHash } from 'crypto';
import type { NewsItem } from '../../models/signal';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Only collapse high-confidence headline equivalents. Retain sign, percentage,
// period, ticker and direction. A changed amount belongs to a new revision.
export function newsIdentity(item: Partial<NewsItem>) {
  const time = item.publishedAt && new Date(item.publishedAt);
  if (!time || !Number.isFinite(time.getTime()) || !item.market || !item.title) return null;
  const symbols = [...new Set((item.symbols ?? []).map(s => s.trim().toUpperCase()).filter(Boolean))].sort();
  const title = item.title.normalize('NFKC').toLowerCase()
    .replace(/^(?:breaking|update\s*\d*|快讯|更新)\s*[:：-]\s*/u, '')
    .replace(/\s+[-|–—]\s+(?:reuters|bloomberg|cnbc|路透社|彭博社)$/u, '')
    .replace(/\s+/gu, ' ').replace(/[。.!！]+$/u, '').trim();
  if (title.length < 8) return null;
  const topic = title.replace(/\d+(?:\.\d+)?(?=\s*(?:%|亿元|亿美元|万美元|million\b|billion\b|bps\b))/gu, '#');
  const key = digest([item.market, symbols, time.toISOString().slice(0, 10), topic]);
  return { key, revision: digest([key, title]) };
}

// Fetch the earliest evidence even if it predates the current feed page.
export const recentEventsSql = `WITH recent AS (
  SELECT * FROM news_items ORDER BY published_at DESC NULLS LAST, created_at DESC LIMIT $1
), heads AS (
  SELECT DISTINCT ON (COALESCE(event_key, id::text)) * FROM recent
  ORDER BY COALESCE(event_key, id::text), published_at DESC, created_at DESC, id
)
SELECT h.*, (
  SELECT jsonb_agg(jsonb_build_object('id', n.id, 'source', n.source, 'title', n.title,
    'publishedAt', n.published_at, 'url', n.url) ORDER BY n.published_at, n.id)
  FROM news_items n WHERE n.event_key = h.event_key
) AS timeline
FROM heads h ORDER BY h.published_at DESC, h.created_at DESC`;
