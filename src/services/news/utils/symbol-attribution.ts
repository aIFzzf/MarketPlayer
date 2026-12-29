const HTML_TAG_RE = /<[^>]+>/g;
const WHITESPACE_RE = /\s+/g;

interface SymbolAliasRule {
  patterns: RegExp[];
  exclude?: RegExp;
}

const US_SYMBOL_ALIASES: Record<string, SymbolAliasRule> = {
  AAPL: {
    patterns: [/\b(?:Apple|AAPL)\b/i],
    exclude: /\bapple\s+(?:pie|cider|tree|watch\s+band)\b/,
  },
  GOOGL: {
    patterns: [/\b(?:Google|Alphabet|GOOGL|GOOG)\b|谷歌/i],
  },
  GOOG: {
    patterns: [/\b(?:Google|Alphabet|GOOGL|GOOG)\b|谷歌/i],
  },
  MSFT: {
    patterns: [/\b(?:Microsoft|MSFT)\b|微软/i],
  },
  TSLA: {
    patterns: [/\b(?:Tesla|TSLA)\b|特斯拉/i],
  },
  NVDA: {
    patterns: [/\b(?:Nvidia|NVDA)\b|英伟达|辉达/i],
  },
  AMZN: {
    patterns: [/\b(?:Amazon|AMZN)\b|亚马逊/i],
  },
  META: {
    // Case-sensitive for "Meta"/"META" so lowercase "meta" (metadata/metaverse) does not match.
    patterns: [/\b(?:Meta|META)\b/, /\b(?:Meta\s+Platforms|Facebook)\b/i],
  },
  NFLX: {
    patterns: [/\b(?:Netflix|NFLX)\b|奈飞/i],
  },
  SPY: {
    patterns: [/\b(?:SPY|S&P\s*500)\b|标普\s*500|标普/i],
  },
  QQQ: {
    patterns: [/\b(?:QQQ|Nasdaq(?:-?100)?)\b|纳斯达克|纳指/i],
  },
  AMD: {
    patterns: [/\bAMD\b|超微半导体/i],
  },
  INTC: {
    patterns: [/\b(?:Intel|INTC)\b|英特尔/i],
  },
  AVGO: {
    patterns: [/\b(?:Broadcom|AVGO)\b|博通/i],
  },
  COIN: {
    patterns: [/\b(?:Coinbase|COIN)\b/i],
  },
  PLTR: {
    patterns: [/\b(?:Palantir|PLTR)\b/i],
  },
  BABA: {
    patterns: [/\b(?:Alibaba|BABA)\b|阿里巴巴/i],
  },
};

const HK_SYMBOL_ALIASES: Record<string, SymbolAliasRule> = {
  '0700': {
    patterns: [/\b0?700\.HK\b|[（(]0?700(?:\.HK)?[)）]|\bTencent\b|腾讯|騰訊/i],
  },
  '9988': {
    patterns: [/\b0?9988\.HK\b|[（(]0?9988(?:\.HK)?[)）]|\bAlibaba\b|阿里巴巴|阿里(?![健康影])/i],
  },
  '3690': {
    patterns: [/\b0?3690\.HK\b|[（(]0?3690(?:\.HK)?[)）]|\bMeituan\b|美团|美團/i],
  },
  '1299': {
    patterns: [/\b0?1299\.HK\b|[（(]0?1299(?:\.HK)?[)）]|\bAIA\b|友邦/i],
  },
  '2318': {
    patterns: [/\b0?2318\.HK\b|[（(]0?2318(?:\.HK)?[)）]|\bPing\s*An\b|中国平安|中國平安|平安保险/i],
  },
  '0941': {
    patterns: [/\b0?941\.HK\b|[（(]0?941(?:\.HK)?[)）]|\bChina\s+Mobile\b|中国移动|中國移動/i],
  },
  '0388': {
    patterns: [/\b0?388\.HK\b|[（(]0?388(?:\.HK)?[)）]|\bHKEX\b|港交所|香港交易所/i],
  },
  '1810': {
    patterns: [/\b0?1810\.HK\b|[（(]0?1810(?:\.HK)?[)）]|\bXiaomi\b|小米/i],
  },
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripHtml(text: string): string {
  return text.replace(HTML_TAG_RE, ' ').replace(WHITESPACE_RE, ' ').trim();
}

function matchesUsSymbol(text: string, rawSymbol: string): boolean {
  const ticker = rawSymbol.trim().toUpperCase().replace(/\.US$/, '');
  if (!ticker) return false;

  const alias = US_SYMBOL_ALIASES[ticker];
  if (alias) {
    if (alias.exclude && alias.exclude.test(text) && !new RegExp(`\\b${escapeRegExp(ticker)}\\b`).test(text)) {
      return false;
    }
    return alias.patterns.some(pattern => pattern.test(text));
  }

  const escaped = escapeRegExp(ticker);
  if (ticker.length <= 2) {
    // Short 1-2 char tickers (e.g., C, F, T, V) require explicit ticker decoration to avoid English word collisions.
    return new RegExp(`(?:\\$|\\b(?:NYSE|NASDAQ|AMEX)\\s*:\\s*|[（(])${escaped}(?:[)）]|\\b)`).test(text);
  }
  return new RegExp(`(?:^|[^A-Z0-9.])${escaped}(?=$|[^A-Z0-9.])`).test(text);
}

function normalizeHkCode(rawSymbol: string): string {
  return rawSymbol.trim().toUpperCase().replace(/\.HK$/, '');
}

function matchesHkSymbol(text: string, normalizedCode: string): boolean {
  if (!normalizedCode) return false;

  const padded = /^\d+$/.test(normalizedCode) ? normalizedCode.padStart(4, '0') : normalizedCode;
  const alias = HK_SYMBOL_ALIASES[padded] ?? HK_SYMBOL_ALIASES[normalizedCode];
  if (alias) {
    return alias.patterns.some(pattern => pattern.test(text));
  }

  const unpadded = normalizedCode.replace(/^0+/, '') || normalizedCode;
  const escaped = escapeRegExp(unpadded);
  return new RegExp(`\\b0*${escaped}\\.HK\\b|[（(]0*${escaped}(?:\\.HK)?[)）]`, 'i').test(text);
}

/**
 * Attribute monitored symbols ONLY when the article headline or summary actually
 * mentions the ticker or company, preventing unrelated Yahoo RSS feed items from
 * polluting symbol-scoped news feeds and catalyst scanners.
 */
export function extractMentionedMonitoredSymbols(
  title: string,
  description: string | undefined,
  monitoredSymbols: readonly string[],
  market: 'us' | 'hk',
): string[] {
  const combined = `${stripHtml(title || '')} ${stripHtml(description || '')}`.trim();
  if (!combined) return [];

  const matched: string[] = [];
  const seen = new Set<string>();

  for (const rawSymbol of monitoredSymbols) {
    const trimmed = rawSymbol.trim();
    if (!trimmed) continue;

    if (market === 'hk') {
      const normalized = normalizeHkCode(trimmed);
      if (!normalized || seen.has(normalized)) continue;
      if (matchesHkSymbol(combined, normalized)) {
        seen.add(normalized);
        matched.push(normalized);
      }
      continue;
    }

    const normalized = trimmed.toUpperCase().replace(/\.US$/, '');
    if (!normalized || seen.has(normalized)) continue;
    if (matchesUsSymbol(combined, normalized)) {
      seen.add(normalized);
      matched.push(normalized);
    }
  }

  return matched;
}
