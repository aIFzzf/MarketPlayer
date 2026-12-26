import { createHash } from 'crypto';
import axios from 'axios';
import { redisClient } from '../../db/redis';
import { isBareTickerToken } from './quality-filter';

const CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
const CONCURRENCY = 4;
const inFlight = new Map<string, Promise<string>>();
let active = 0;
const waiting: Array<() => void> = [];

export function isChineseText(text: string): boolean {
  const characters = Array.from(text);
  const cjk = characters.filter(character => /\p{Script=Han}/u.test(character)).length;
  return cjk >= 4 || (characters.length > 0 && cjk / characters.length >= 0.2);
}

async function translate(text: string, key: string): Promise<string> {
  try {
    const cached = await redisClient.get(key);
    if (cached) return cached;
  } catch { /* Translation remains available without Redis. */ }

  // Share the HTTP limit across ingestion and concurrent API requests.
  if (active >= CONCURRENCY) await new Promise<void>(resolve => waiting.push(resolve));
  else active++;
  let translated: string;
  try {
    const { data } = await axios.get<unknown>('https://translate.googleapis.com/translate_a/single', {
      params: { client: 'gtx', sl: 'auto', tl: 'zh-CN', dt: 't', q: text },
      timeout: 3000,
    });
    const segments: unknown = Array.isArray(data) ? data[0] : null;
    if (!Array.isArray(segments) || !segments.length || segments.some(segment =>
      !Array.isArray(segment) || typeof segment[0] !== 'string')) return text;
    translated = segments.map(segment => segment[0] as string).join('');
    if (!translated.trim()) return text;
  } catch {
    return text;
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
  try { await redisClient.set(key, translated, { EX: CACHE_TTL_SECONDS }); }
  catch { /* A cache failure must not discard a successful translation. */ }
  return translated;
}

export async function translateToChinese(text: string): Promise<string> {
  if (!text.trim() || isChineseText(text) || isBareTickerToken(text)) return text;
  const key = `news:zh:${createHash('sha256').update(text).digest('hex')}`;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const request = translate(text, key);
  inFlight.set(key, request);
  try { return await request; }
  finally { inFlight.delete(key); }
}

const VIP_PREFIX_PATTERN = /^(\[VIP[·•][^\]]+\]\s*)(.+)$/s;

export async function translateNewsItem<T extends { title?: string; content?: string | null }>(item: T): Promise<T> {
  const original = item.title;
  if (!original) return item;
  const vipMatch = original.match(VIP_PREFIX_PATTERN);
  const title = vipMatch
    ? `${vipMatch[1]}${await translateToChinese(vipMatch[2])}`
    : await translateToChinese(original);
  if (title === original) return item;
  const content = !item.content?.trim() ? original : item.content.includes(original)
    ? item.content : `${item.content}\n\n原始标题: ${original}`;
  return { ...item, title, content };
}

/** Preserve order, metadata and original titles without mutating database results. */
export async function translateNewsItemsToChinese<T extends { title?: string; content?: string | null }>(items: T[]): Promise<T[]> {
  const results: T[] = new Array(items.length);
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      results[current] = await translateNewsItem(items[current]);
    }
  }));
  return results;
}
