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
  'guccounter',
  'guce_referrer',
  'guce_referrer_sig',
  '.tsrc',
  'tsrc',
  'ncid',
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

function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    rsquo: '’',
    lsquo: '‘',
    rdquo: '”',
    ldquo: '“',
    mdash: '—',
    ndash: '–',
    hellip: '…',
  };
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|rsquo|lsquo|rdquo|ldquo|mdash|ndash|hellip);/gi, (entity, code: string) => {
    if (!code.startsWith('#')) return named[code.toLowerCase()] ?? entity;
    const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
      ? String.fromCodePoint(point) : entity;
  });
}

export function normalizeRssComparableText(text: string): string {
  return text
    .toLowerCase()
    .replace(/['"`“”‘’]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

/** Strip HTML/XML markup and decode single- or double-encoded HTML entities into plain text. */
export function stripHtmlToText(rawText: string | undefined | null): string {
  if (!rawText) return '';
  const decoded = decodeEntities(rawText);
  const withoutTags = decoded
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
  return decodeEntities(withoutTags)
    .replace(/[\s\u00a0]+/g, ' ')
    .trim();
}

/** Sanitize an RSS description into clean plain text and drop redundant Google News headline stubs. */
export function sanitizeRssContent(
  rawDescription: string | undefined | null,
  headline?: string,
): string | undefined {
  if (!rawDescription?.trim()) return undefined;
  const plain = stripHtmlToText(rawDescription);
  if (!plain) return undefined;

  const isGoogleStub = /https?:\/\/news\.google\.com\//i.test(rawDescription);
  const linkCount = (rawDescription.match(/<a\b/gi) || []).length;
  if (isGoogleStub && linkCount <= 1 && headline?.trim()) {
    const cleanHeadline = stripHtmlToText(headline);
    const normPlain = normalizeRssComparableText(plain);
    const normHeadline = normalizeRssComparableText(cleanHeadline);
    if (!normHeadline) return plain;
    if (normPlain === normHeadline) return undefined;
    if (normPlain.startsWith(normHeadline)) {
      const trailing = normPlain.slice(normHeadline.length).trim();
      const plainTail = plain.slice(cleanHeadline.length).trim();
      const trailingWords = trailing ? trailing.split(/\s+/).length : 0;
      if (trailing.length <= 32 && trailingWords <= 5 && !/[.!?](?:\s|$)|[。！？]/.test(plainTail)) {
        return undefined;
      }
    }
  }

  return plain;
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
