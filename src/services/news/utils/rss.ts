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

const ENTITY_SUFFIX_RE =
  /\b(?:ltd\.?|limited|inc\.?|corp\.?|corporation|holdings?|group|plc|lp|llc|llp|nv|sa|se|ag|gmbh|etf|etn|reit|fund|trust)\s*$/i;
const TITLE_CASE_ENTITY_RE =
  /^[A-Z][A-Za-z0-9.'&-]{0,24}(?:\s+[A-Z0-9][A-Za-z0-9.'&-]{0,24}){0,3}$/;
const HEADLINE_ACTION_VERB_RE =
  /\b(?:cuts?|hikes?|raises?|lowers?|rises?|falls?|drops?|surges?|plunges?|jumps?|tumbles?|soars?|slumps?|slides?|beats?|misses?|warns?|files?|halts?|approves?|rejects?|signs?|buys?|sells?|wins?|loses?|opens?|closes?|rebounds?|rallies?|holds?|keeps?|pauses?|bans?|blocks?|sues?|probes?|sets?|plans?|seeks?|backs?|faces?|calls?|says?|reports?|announces?|launches?|unveils?|expects?|delays?|trims?|boosts?|taps?|names?|picks?|joins?|exits?|weighs?|mulls?|considers?|eyes?|targets?|posts?|swings?|gains?|slips?|edges?|ticks?|climbs?|sinks?|dives?|reaches?|hits?|tops?|breaks?|extends?|widens?|narrows?|deepens?|sparks?|triggers?|prompts?|drives?|fuels?|lifts?)\b/i;

/** Detect bare company/ETF profile stubs returned by Google News site-search feeds without an event headline. */
export function isGoogleNewsEntityStub(
  title: string,
  content: string | undefined,
  stripPublisherSuffix?: RegExp,
): boolean {
  const trimmedTitle = title.trim();
  if (!trimmedTitle) return true;
  if (/[:：—–%$¥€£]/.test(trimmedTitle) || HEADLINE_ACTION_VERB_RE.test(trimmedTitle)) return false;

  const isBareCorpOrFund = ENTITY_SUFFIX_RE.test(trimmedTitle) && trimmedTitle.split(/\s+/).length <= 8;
  const isBareTitleCaseLabel = TITLE_CASE_ENTITY_RE.test(trimmedTitle);
  if (!isBareCorpOrFund && !isBareTitleCaseLabel) return false;

  if (!content) return true;
  const stripped = stripPublisherSuffix
    ? content.replace(stripPublisherSuffix, '').trim()
    : content.trim();
  const withoutPublisher = stripped
    .replace(/\s+(?:CNBC|Reuters|Bloomberg(?:\.com)?)\s*$/i, '')
    .trim();
  return !withoutPublisher || withoutPublisher.toLowerCase() === trimmedTitle.toLowerCase();
}

const SHORT_TOPIC_ACTION_RE =
  /\b(?:cuts?|hikes?|raises?|lowers?|rises?|falls?|drops?|surges?|plunges?|jumps?|tumbles?|soars?|slumps?|slides?|beats?|misses?|warns?|files?|halts?|approves?|rejects?|signs?|buys?|sells?|wins?|loses?|opens?|closes?|rebounds?|rallies?|holds?|keeps?|pauses?|bans?|blocks?|sues?|probes?|sets?|plans?|seeks?|backs?|faces?|calls?|says?|reports?|announces?|launches?|unveils?|expects?|delays?|trims?|boosts?|taps?|names?|picks?|joins?|exits?|weighs?|mulls?|considers?|eyes?|targets?|posts?|swings?|gains?|slips?|edges?|ticks?|climbs?|sinks?|dives?|reaches?|hits?|tops?|breaks?|extends?|widens?|narrows?|deepens?|sparks?|triggers?|prompts?|drives?|fuels?|lifts?)\b/i;

const SHORT_TOPIC_CATALYST_RE =
  /\b(?:ipo|cpi|ppi|gdp|fomc|fed|ecb|boj|pboc|earnings|guidance|bankruptcy|merger|acquisition|tariff|sanctions?|dividend|buyback)\b|[0-9%$¥€£]/i;

const TRAILING_RSS_PUBLISHER_RE =
  /\s*(?:[-–—]\s*)?(?:CNBC|Reuters|Bloomberg(?:\.com)?|WSJ|Financial\s+Times|Nikkei\s+Asia|SCMP|MarketWatch)\s*$/i;

/** Detect bare ticker/quote-page stubs and single-word Google News topic stubs lacking prose. */
export function isRssTickerOrTopicStub(
  title: string,
  content: string | undefined,
  stripPublisherSuffix?: RegExp,
  isGoogleNewsFeed = false,
): boolean {
  const rawTitle = title.trim();
  if (!rawTitle) return true;
  if (!content || !isGoogleNewsFeed) return false;

  const trimmedTitle = (stripPublisherSuffix ? rawTitle.replace(stripPublisherSuffix, '') : rawTitle)
    .replace(TRAILING_RSS_PUBLISHER_RE, '')
    .trim();
  if (!trimmedTitle) return true;

  const stripped = stripPublisherSuffix
    ? content.replace(stripPublisherSuffix, '').trim()
    : content.trim();
  const withoutPublisher = stripped.replace(TRAILING_RSS_PUBLISHER_RE, '').trim();
  if (!withoutPublisher) return true;

  // Catch single-word non-catalyst topic stubs (e.g. "Medicaid   CNBC") whose description adds no prose.
  const words = trimmedTitle.split(/\s+/);
  if (
    words.length === 1
    && !/[\p{Script=Han}]/u.test(trimmedTitle)
    && !SHORT_TOPIC_ACTION_RE.test(trimmedTitle)
    && !SHORT_TOPIC_CATALYST_RE.test(trimmedTitle)
    && withoutPublisher.toLowerCase() === trimmedTitle.toLowerCase()
  ) {
    return true;
  }

  return false;
}
