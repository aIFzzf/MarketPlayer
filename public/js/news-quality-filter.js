// Shared by ingestion and the browser so historical news follows the same rules.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NewsQualityFilter = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  const explainer = /^(why|how|what|here['’]?s why|here['’]?s what|opinion|commentary|analysis|editorial|podcast|video|watch|column|transcript|q&a)\b/i;
  const chineseExplainer = /^(为什么|为何|如何|深度|评论|观点|专栏|解读|科普|盘点|视频|直播)[:：]?/;
  const midHeadlineExplainer = /(?:^|[.?!:;。？！：；]\s*)(?:what\s+(?:it|this)\s+(?:actually\s+)?means\s+for\b.{0,40}\b(?:stock|shares?|investors?)\b|what\s+should\s+investors\s+do\s*\??)|(?:这|此举|降级|升级)?.{0,12}对.{1,24}(?:股票|股价|投资者)(?:实际上|究竟|到底)?意味着什么|投资者(?:应该|该)(?:怎么做|如何应对|买吗|卖吗)[？?]?/iu;
  const opinion = /\b(analysts? say|could be good news|might be good|should you buy|stocks? to watch|best stocks|top \d+ stocks|is it time to buy)\b|分析师表示|可能是好事|值得买吗|怎么看|这几只股票|十大/i;
  const fluff = /\b(commits? to|committed to|wins? awards?|named to|honored)\b|致力于|荣膺|荣获/i;
  const socialFluff = /\b(teslarati|notateslaapp|tmz|page\s*six|dailymail|ladbible|unilad|boredpanda|buzzfeed|held\s+hostage\s+by\s+a|laugh(?:s|ing|ed)?|jok(?:e|es|ing)|hilarious|funny|viral|meme|memes|kitten|puppy|cat\b|cats\b|dog\b|dogs\b|pet\b|pets\b|caught\s+on\s+camera|video\s+shows|spotted\s+at|trolls?|roasts?)\b|被一只猫|猫咪|宠物|在笑|大笑|调侃|段子|趣闻|搞笑|热搜|网友|吐槽|八卦|围观|花边|偶遇|扣为人质/i;
  const roundupPreview = /\b(week ahead|what to watch|things to know|market wrap|morning brief|daily brief|weekly roundup|in focus)\b|未来一周[:：]?|本周前瞻|下周前瞻|一周前瞻|成为焦点/i;
  const productPr = /\b(launches?|unveils?|introduces?|rolls?\s+out|adds?\s+support\s+for|expands?\s+offering)\b|推出|上线|新增支持/i;
  const prWireSource = /fx\s*news\s*group|fxnewsgroup|finance\s*magnates|leaprate|pr\s*newswire|globenewswire|business\s*wire|accesswire|einpresswire/i;
  const prWireDateline = /\(\s*(?:globe\s*newswire|pr\s*newswire|prnewswire|business\s*wire|accesswire|ein\s*presswire)\s*\)\s*(?:--|—|–)/i;
  const marketResearchReport = /\b(?:global\s+(?:market|strategic\s+business|industry)\s+report(?:\s+\d{4}(?:[-–]\d{4})?)?|market\s+(?:size|forecast|share)\s+report)\b|全球(?:战略业务|市场|行业)报告|\b(?:researchandmarkets(?:\.com)?|marketsandmarkets|grandviewresearch|mordorintelligence|technavio|reportlinker)\b/i;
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
    ['market', /\b(ipo|buybacks?|dividends?|bankruptcy|halted|surges|plunges)\b|回购|特别股息|特别分红|股息|派息|分红|亿美元|亿元/i],
  ];

  // The bundled MCP demo cycles through fixed example.com/news/<number> records.
  const isDemoNews = item => /^https?:\/\/example\.com\/news\/\d+\/?(?:[?#]|$)/i.test((item.url || '').trim());
  const isVipNews = item => Boolean(item && (item.source === 'vip_social' || /^\[VIP[·•]/.test((item.title || '').trim())));
  const directory = /\bprofile and biography\b|简介和传记|个人简历|^Bloomberg (?:Talks|TV|Radio|Podcasts?)\b/i;
  const bareSectionStub = /^(?:shopping|retail|autos?|healthcare|real\s+estate|personal\s+finance|cnbc\s+select|select|markets?|investing|economy|politics|technology|tech|energy|media|wealth|travel|sports|lifestyle|opinion|video|podcasts?|newsletters?|latest\s+news|breaking\s+news|top\s+stories|world\s+news|business\s+news|markets?\s+news|latest\s+from\s+(?:cnbc|reuters|bloomberg|wsj|ft|marketwatch)|购物|零售|汽车|房产|房地产|个人理财|理财|科技|能源|政治|观点|视频|播客|最新消息|突发新闻|头条新闻|财经要闻)$/iu;
  const trailingStubPublisher = /\s+(?:reuters|cnbc|bloomberg(?:\.com)?|wsj|wall\s+street\s+journal|financial\s+times|ft|marketwatch|nikkei(?:\s+asia)?|scmp)\s*$/i;
  const googleNewsStubContent = /^[^<>\n]{1,64}(?:&nbsp;|\u00a0|\s){2,}(?:reuters|cnbc|bloomberg(?:\.com)?|wsj|wall\s+street\s+journal|financial\s+times|ft|marketwatch|nikkei(?:\s+asia)?|scmp)\s*$/i;
  const stubEventSignal = /\d|[%$€£¥]|\b(?:beats?|misses?|cuts?|raises?|hikes?|holds?|keeps?|falls?|rises?|surges?|plunges?|drops?|jumps?|halted|files?|wins?|signs?|buys?|sells?|acquires?|approves?|bans?|warns?|launches?|reports?|announces?|tumbles?|soars?)\b|降息|加息|上涨|下跌|大涨|大跌|暴涨|暴跌|收购|停牌|财报|营收|利润|批准|裁员|破产|违约/i;
  const cctvDisasterFootage = /\bcctv\s+footage\s+shows\b|闭路电视(?:录像|画面)显示/i;
  const footageMarketContext = /\b(?:stocks?|shares?|listed|company|corp\.?|inc\.?|ltd\.?|plc|etf|oil|crude|gas|lng|refiner(?:y|ies)|pipeline|mine|mining|copper|lithium|gold|coal|power\s+grid|semiconductor|fab|factory|plant|port|ports|shipping|freight|airline|airport|supply|exports?|imports?|output|production|halted|suspended|shutdown|insur(?:ance|er)|reinsur(?:er|ance)|billion|million|economic\s+loss|gdp)\b|股市|股价|公司|集团|上市|原油|石油|天然气|液化天然气|炼油厂|管道|矿山|煤矿|铁矿|铜矿|黄金|锂矿|电网|芯片|晶圆厂|工厂|港口|航运|货运|机场|航空|供应|出口|进口|产量|停产|停工|暂停|保险|再保险|亿美元|亿元|经济损失/i;
  const cleanLeadLine = text =>
    (text || '').replace(/&nbsp;/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().replace(trailingStubPublisher, '').trim();
  const isShortNonEventLabel = text => {
    const cleaned = cleanLeadLine(text);
    if (!cleaned || stubEventSignal.test(cleaned) || /[?!。？！]|\.\s/.test(cleaned)) return false;
    const words = cleaned.split(/\s+/).filter(Boolean);
    return words.length <= 3 && cleaned.length <= 32;
  };
  const classifySectionOrFootageNoise = (item, headlinesOverride) => {
    if (!item) return null;
    const headlines = Array.isArray(headlinesOverride) ? headlinesOverride : getHeadlines(item);
    if (!headlines.length) return null;
    const firstLine = (item.content || '').split('\n')[0] || '';
    const cleanedFirst = cleanLeadLine(firstLine);
    if (headlines.some(h => bareSectionStub.test(cleanLeadLine(h))) || (cleanedFirst && bareSectionStub.test(cleanedFirst))) {
      return 'section_or_topic_stub';
    }
    if (googleNewsStubContent.test(firstLine.replace(/<[^>]+>/g, ' ').trim())
      && isShortNonEventLabel(firstLine)
      && headlines.every(h => isShortNonEventLabel(h))) {
      return 'section_or_topic_stub';
    }
    const combined = `${headlines.join('\n')}\n${item.content || ''}`;
    if (headlines.some(h => cctvDisasterFootage.test(h)) && !footageMarketContext.test(combined)) {
      return 'non_financial_incident';
    }
    return null;
  };
  const routineDividendMaterial = /\b(?:special|extraordinary|supplemental|raises?|raised|raising|boosts?|boosted|hikes?|hiked|increases?|increased|cuts?|cut|cutting|slashes?|slashed|reduces?|reduced|suspends?|suspended|omits?|omitted|eliminates?|eliminated|initiates?|initiated|resumes?|resumed|reinstates?|reinstated|billion|million)\b|\d+(?:\.\d+)?\s*%|特别|额外|上调|提高|增派|增加|下调|削减|减少|暂停|中止|取消|首次|恢复|亿元|亿美元|万美元/i;
  const routineDividend = /\b(?:declares?|announces?)\s+(?:(?:a|an|its)\s+)?(?:(?:regular|quarterly|monthly|semi-annual|annual|interim|weekly|cash)\s+)*(?:(?:[$€£¥]|usd|cad|hkd|eur|gbp)\s*\d[\d,.]*(?:\s*(?:per\s+share|\/\s*share))?\s+(?:(?:regular|quarterly|monthly|semi-annual|annual|interim|weekly|cash)\s+)*(?:dividends?|distributions?)|(?:dividends?|distributions?)\s+(?:of\s+)?(?:[$€£¥]|usd|cad|hkd|eur|gbp)\s*\d[\d,.]*(?:\s*(?:per\s+share|\/\s*share))?)|宣布(?:派发|发放)?(?:季度|月度|年度|半年度|中期|常规|现金)?(?:股息|派息|分红|分配)(?:为)?\s*(?:每股)?\s*\d+(?:\.\d+)?\s*(?:美元|港元|港币|元|欧元|英镑|加元)/iu;
  const isRoutineDividendNotice = headlines =>
    headlines.some(h => routineDividend.test(h)) && !headlines.some(h => routineDividendMaterial.test(h));
  const speculation = /\b(?:could|might|may soon|rumou?rs?|reportedly|in talks|predictions?|forecasts? for|preview|expected to|price target|worried|urges?|calls for|threatens? to|argues?|support for|what's next|investors? should)\b|或将|据传|传闻|有望|预测|前瞻|目标价|值得关注|可能|敦促|要求(?:降息|加息)|的理由|的支持|担心|(?:暗示|支持|呼吁).{0,16}(?:加息|降息)|(?:加息|降息)将对|[?？]/i;
  // Require an event in the headline. Body keywords, source prestige and AI
  // summaries alone never qualify a story for external delivery.
  const priorityRules = [
    ['earnings', /(?:营收|净利|利润|每股收益|业绩|财报|指引|销售额|交付量|出货量|收入目标|earnings|revenue|guidance|sales|\beps\b|deliveries)/i,
      /增长|下降|同比|环比|上调|下调|扭亏|亏损|超预期|超出预期|不及预期|公布|发布|\b(?:reports?|beats?|miss(?:es)?|raises?|cuts?|lowers?|grew|rises?|falls?|drops?|warns?)\b|\d[\d,.]*\s*(?:%|亿|million|billion)/i],
    ['macro', /美联储|央行|非农|通胀|失业率|利率决议|关税|制裁|\b(?:fed|fomc|ecb|pboc|boj|payrolls?|inflation|unemployment|gdp|cpi|ppi|tariffs?|sanctions?)\b/i,
      /加息|降息|降准|维持|宣布|公布|上调|下调|加征|生效|实施|取消|同比|环比|\d[\d,.]*\s*(?:%|基点|万|bps|basis points)|\b(?:raises?|cuts?|hikes?|holds?|keeps?|announces?|imposes?|lifts?|rises?|falls?|beats?|misses?)\b/i],
    ['catalyst', /(?:收购|并购|合并|回购|分红|派息|增发|发行|融资|筹集|贷款(?!人)|中标|签约|订单|合同|上市|裁员|召回|acquisition|merger|buyout|buyback|dividend|contract|deal|layoffs?|recall|\bipo\b)/i,
      /宣布|完成|批准|通过|签署|获得|达成|启动|终止|取消|披露|申请|\d[\d,.]*\s*(?:亿|万|%|million|billion)|\b(?:signs?|wins?|announces?|approves?|agrees?|completes?|closes?|cancels?|files?|declares?|launches?)\b/i],
    ['market', /(?:股价|股票|指数|暴跌|暴涨|股指|shares?|stocks?|bitcoin|比特币)/i,
      /(?:下跌|上涨|大涨|大跌|暴涨|暴跌|涨幅|跌幅|plunges?|surges?|jumps?|tumbles?|drops?)\s*(?:逾|超|近|超过|over )?(?:[5-9]|[1-9]\d+)(?:\.\d+)?[%％]/i],
    ['catalyst', /(?:纳入|进入|剔除|调出).{0,10}(?:标普500|纳斯达克\s*100|恒生指数)|获批|立案调查|申请破产|暂停交易|停牌|复牌|禁令生效|违约|退市|(?:首席执行官|董事长|CEO).{0,15}(?:辞职|离职|卸任)|\b(?:acquires?|to acquire|files for bankruptcy|trading halt(?:ed)?|delisted|(?:ceo|cfo) (?:resigns?|steps down)|(?:sec|fda|doj) (?:approves?|rejects?|sues?|charges?|opens? investigation)|phase (?:iii|3) .{0,60}(?:data|results))\b/i],
  ];

  function headlineKey(item) {
    return (item.title || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function priorityNews(item) {
    if (isDemoNews(item)) return { pass: false, reason: 'demo' };
    const combinedHeadlines = getHeadlines(item).join('\n');
    if (socialFluff.test(combinedHeadlines + '\n' + (item.url || ''))) {
      return { pass: false, reason: 'social_fluff', category: 'commentary' };
    }
    const sectionOrFootageReason = classifySectionOrFootageNoise(item);
    if (sectionOrFootageReason) {
      return { pass: false, reason: sectionOrFootageReason, category: 'commentary' };
    }
    if (isVipNews(item)) return { pass: true, category: 'vip' };
    const base = isHighSignalNews(item);
    if (!base.pass) return base;
    const original = item.content?.match(/(?:^|\n)原始标题:\s*([^\n]+)/)?.[1];
    const headlines = [item.title, original].filter(Boolean);
    if (headlines.some(title => speculation.test(title))) return { pass: false, reason: 'speculation' };
    for (const [category, subject, evidence] of priorityRules) {
      if (headlines.some(title => subject.test(title) && (!evidence || evidence.test(title)))) return { pass: true, category };
    }
    return { pass: false, reason: 'no_material_event' };
  }

  function getHeadlines(item) {
    const title = (item.title || '').trim();
    const content = item.content || '';
    // Translation preserves the original title either alone or after this marker.
    const original = content.match(/(?:^|\n)原始标题:\s*([^\n]+)/)?.[1]
      || (/\p{Script=Han}/u.test(title) && !/\p{Script=Han}/u.test(content) ? content.split('\n')[0].replace(/<[^>]*>/g, ' ') : '');
    return [title, original.trim()].filter(Boolean);
  }

  function isHighSignalNews(item) {
    if (isDemoNews(item)) return { pass: false, reason: 'demo' };
    const headlines = getHeadlines(item);
    const content = item.content || '';
    if (socialFluff.test(headlines.join('\n') + '\n' + (item.url || ''))) {
      return { pass: false, reason: 'social_fluff', category: 'commentary' };
    }
    const sectionOrFootageReason = classifySectionOrFootageNoise(item, headlines);
    if (sectionOrFootageReason) {
      return { pass: false, reason: sectionOrFootageReason, category: 'commentary' };
    }
    if (isVipNews(item)) return { pass: true, category: 'vip' };
    if (headlines.some(title => directory.test(title)) || /\/news\/(?:videos|podcasts)\//i.test(item.url || '')) {
      return { pass: false, reason: 'profile_or_show' };
    }
    if (isRoutineDividendNotice(headlines)) {
      return { pass: false, reason: 'routine_dividend_notice', category: 'pr' };
    }
    const headline = headlines.join('\n');
    const source = [item.source, item.url, headline].filter(Boolean).join(' ');
    if (!headlines.length) return { pass: false, reason: 'missing_title' };

    // Format and intent outrank incidental catalyst words in a commentary title.
    if (explainer.test(headline)
      || headlines.some(text => explainer.test(text) || chineseExplainer.test(text) || midHeadlineExplainer.test(text))
      || midHeadlineExplainer.test(content)
      || opinion.test(headline)) {
      return { pass: false, reason: 'commentary_or_explainer', category: 'commentary' };
    }
    if (roundupPreview.test(headline)) {
      return { pass: false, reason: 'roundup_or_preview', category: 'commentary' };
    }
    if (opinionSource.test(source) && sentiment.test(headline)) {
      return { pass: false, reason: 'source_opinion', category: 'commentary' };
    }
    if (prWireSource.test(source) || prWireDateline.test(content)
      || marketResearchReport.test(headline + '\n' + content) || fluff.test(headline)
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
  return { isHighSignalNews, filterHighSignalNews, isDemoNews, isVipNews, priorityNews, headlineKey, isRoutineDividendNotice, classifySectionOrFootageNoise };
});
