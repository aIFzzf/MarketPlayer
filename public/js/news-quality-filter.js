// Shared by ingestion and the browser so historical news follows the same rules.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NewsQualityFilter = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  const explainer = /^(why|how|what|here['’]?s why|here['’]?s what|opinion|commentary|analysis|editorial|podcast|video|watch|column|transcript|q&a)\b/i;
  const chineseExplainer = /^(为什么|为何|如何|深度|评论|观点|专栏|解读|科普|盘点|视频|直播)[:：]?/;
  const opinion = /\b(analysts? say|could be good news|might be good|should you buy|stocks? to watch|best stocks|top \d+ stocks|is it time to buy)\b|分析师表示|可能是好事|值得买吗|怎么看|这几只股票|十大/i;
  const fluff = /\b(commits? to|committed to|wins? awards?|named to|honored)\b|致力于|荣膺|荣获/i;
  const roundupPreview = /\b(week ahead|what to watch|things to know|market wrap|morning brief|daily brief|weekly roundup|in focus)\b|未来一周[:：]?|本周前瞻|下周前瞻|一周前瞻|成为焦点/i;
  const productPr = /\b(launches?|unveils?|introduces?|rolls?\s+out|adds?\s+support\s+for|expands?\s+offering)\b|推出|上线|新增支持/i;
  const prWireSource = /fx\s*news\s*group|fxnewsgroup|finance\s*magnates|leaprate|pr\s*newswire|globenewswire|business\s*wire|accesswire|einpresswire/i;
  const partnership = /\bpartners? with\b/i;
  const dealSize = /(?:[$€£¥]\s*\d[\d,.]*|\b\d[\d,.]*\s*(?:billion|million|trillion)\b|\d[\d,.]*\s*(?:亿|万)\s*(?:美元|元|港元)|\b(?:USD|EUR|GBP|CNY)\s*\d[\d,.]*)/i;
  const retailSource = /motley[\s.-]*fool|\bfool\.com\b|seeking[\s.-]*alpha|investor[\s.-]*place|tip[\s.-]*ranks|zacks|24\s*\/\s*7\s*wall\s*st|247wallst/i;
  const opinionSource = /market[\s.-]*watch|市场观察/i;
  const sentiment = /\b(analyst(?:s)?|bullish|bearish|optimis(?:m|tic)|pessimis(?:m|tic))\b|分析师|看好|看空|乐观|悲观/i;
  const catalysts = [
    ['earnings', /\b(earnings|revenues?|eps|guidance)\b|财报|营收|利润|业绩/i],
    ['catalyst', /\b(acquir(?:e[sd]?|ing)|acquisitions?|mergers?|buyouts?|deals?|stakes?)\b|交易|收购|并购/i],
    ['macro', /\b(fomc|fed|ecb|boj|pboc|cpi|ppi|gdp|payrolls?|rate cuts?|rate hikes?|treasur(?:y|ies)|yields?|tariffs?|sanctions?)\b|美联储|央行|降息|加息|通胀|关税|国债/i],
    ['catalyst', /\b(sec|fda|doj|antitrust|approvals?|bans?|banned)\b|监管|获批/i],
    ['market', /\b(ipo|buybacks?|dividends?|bankruptcy|halted|surges|plunges)\b|亿美元|亿元/i],
  ];

  function isHighSignalNews(item) {
    const title = (item.title || '').trim();
    const content = item.content || '';
    // Translation preserves the original title either alone or after this marker.
    const original = content.match(/(?:^|\n)原始标题:\s*([^\n]+)/)?.[1]
      || (/\p{Script=Han}/u.test(title) && !/\p{Script=Han}/u.test(content) ? content.split('\n')[0] : '');
    const headlines = [title, original.trim()].filter(Boolean);
    const headline = headlines.join('\n');
    const source = [item.source, item.url, headline].filter(Boolean).join(' ');
    if (!headlines.length) return { pass: false, reason: 'missing_title' };

    // Format and intent outrank incidental catalyst words in a commentary title.
    if (explainer.test(headline) || headlines.some(text => explainer.test(text) || chineseExplainer.test(text)) || opinion.test(headline)) {
      return { pass: false, reason: 'commentary_or_explainer', category: 'commentary' };
    }
    if (roundupPreview.test(headline)) {
      return { pass: false, reason: 'roundup_or_preview', category: 'commentary' };
    }
    if (opinionSource.test(source) && sentiment.test(headline)) {
      return { pass: false, reason: 'source_opinion', category: 'commentary' };
    }
    if (prWireSource.test(source) || fluff.test(headline)
      || (productPr.test(headline) && !dealSize.test(headline + '\n' + content))
      || (partnership.test(headline) && !dealSize.test(headline + '\n' + content))) {
      return { pass: false, reason: 'soft_pr', category: 'pr' };
    }

    const text = headline + '\n' + content;
    for (const [category, pattern] of catalysts) {
      if (pattern.test(text)) return { pass: true, category };
    }
    if (partnership.test(headline) && dealSize.test(text)) return { pass: true, category: 'catalyst' };
    if (retailSource.test(source)) return { pass: false, reason: 'retail_opinion_source', category: 'commentary' };
    // Do not discard straight reporting merely because it lacks a known keyword.
    return { pass: true };
  }

  function filterHighSignalNews(items) {
    return items.filter(item => isHighSignalNews(item).pass);
  }
  return { isHighSignalNews, filterHighSignalNews };
});
