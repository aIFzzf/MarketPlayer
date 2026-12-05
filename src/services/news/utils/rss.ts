export interface RSSItem {
  title: string;
  link: string;
  description: string;
  publishedAt: Date;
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
