export interface RSSItem {
  title: string;
  link: string;
  description: string;
  publishedAt: Date;
}

const TRACKING_QUERY_PARAMS = new Set([
  'mod',
  'oc',
  'srnd',
  'sref',
  'cmpid',
  'taid',
  'leadsource',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'feed_item_type',
]);

/** Strip feed-routing and analytics query parameters while preserving article identity params. */
export function canonicalizeNewsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (lower.startsWith('utm_') || lower.startsWith('syn-') || TRACKING_QUERY_PARAMS.has(lower)) {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

/** Canonicalizes HTTP(S) URLs while leaving non-URL identifiers (e.g. `wscn:123`) untouched. */
export function canonicalizeOptionalNewsUrl(rawValue?: string | null): string | undefined {
  if (typeof rawValue !== 'string') return undefined;
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  return canonicalizeNewsUrl(trimmed) || trimmed;
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, code: string) => {
    if (!code.startsWith('#')) return named[code.toLowerCase()] ?? entity;
    const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
      ? String.fromCodePoint(point) : entity;
  });
}

function extractText(xml: string, tag: string): string {
  const match = xml.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}\\s*>`, 'i'));
  if (!match) return '';
  return decodeEntities(match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim());
}

// Shared RSS 2.0 item parsing. No external entities or network resources are resolved.
export function parseRSSItems(
  xml: string,
  limit = Infinity,
  requireLink = true,
): RSSItem[] {
  const results: RSSItem[] = [];
  const itemPattern = /<item\b[^>]*>([\s\S]*?)<\/item\s*>/gi;
  for (const match of xml.matchAll(itemPattern)) {
    if (results.length >= limit) break;
    const block = match[1];
    const title = extractText(block, 'title');
    const link = extractText(block, 'link') || extractText(block, 'guid');
    if (!title || (requireLink && !link)) continue;
    const date = new Date(extractText(block, 'pubDate'));
    results.push({
      title,
      link,
      description: extractText(block, 'description'),
      publishedAt: Number.isNaN(date.getTime()) ? new Date() : date,
    });
  }
  return results;
}
