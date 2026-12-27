// Shared by ingestion and the browser so historical news follows the same rules.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NewsQualityFilter = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  const explainer = /^(why|how|what|see\s+how|watch\s+how|here['’]?s\s+(?:why|what|how)|look\s+at\s+how|opinion|commentary|analysis|editorial|podcast|video|watch|column|transcript|q&a)\b/i;
  const chineseExplainer = /^(为什么|为何|如何|深度|评论|观点|专栏|解读|科普|盘点|视频|直播)[:：]?/;
  const opinion = /\b(analysts? say|could be good news|might be good|should you buy|stocks? to watch|best stocks|top \d+ stocks|is it time to buy)\b|分析师表示|可能是好事|值得买吗|怎么看|这几只股票|十大|大盘点|年终盘点|年度盘点|最牛股|牛股榜|翻倍行情|翻倍股/i;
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

  const nonFinancialEcology = /(?:海洋垃圾|海滩垃圾|海漂垃圾|海底垃圾|生态文明论坛|湿地保护|生物多样性|野生动物保护|植树造林|森林覆盖率)|\b(?:marine\s+(?:litter|debris|trash)|beach\s+cleanup|wildlife\s+conservation|ecological\s+civilization)\b/i;
  const ecologyMarketContext = /(?:上市公司|股份|集团|罚款|处罚|停产|限产|碳排放|碳交易|碳配额|排污权|环保税|新能源|光伏|风电|锂电|矿山|炼厂|\b(?:inc\.?|corp\.?|ltd\.?|plc|carbon\s+(?:market|credit|tax)|fine[sd]?|penalt(?:y|ies)|shutdown|output\s+cut)\b)/i;
  const opinionUrl = /\/(?:comment|opinion|editorial|viewpoints?)\//i;
  const opinionDebate = /(?:\bmust\s+have\s+(?:an?\s+)?[\w\s-]{1,30}\bdebate\b|必须进行.{1,20}辩论)/i;
  const policyCatalystGuard = /(?:央行|美联储|关税|制裁|利率|财报|营收|利润|并购|收购|\b(?:fed|ecb|boj|pboc|tariff|sanction|rate\s+(?:cut|hike)|earnings|revenue|merger|acquir))/i;
  const lifestyleFeature = /(?:豪华综合体|豪宅).{0,30}(?:历史|遗产|生活方式|建筑)|\bluxury\s+(?:complex(?:es)?|homes?|residences?|condos?)\b.{0,50}\b(?:history|heritage|lifestyle)\b/i;
  const investigativeCrimeFeature = /(?:一系列灾难与破坏活动|联系起来的线索)|\bthe\s+clue\s+linking\b.{0,50}\bsabotage\b/i;
  const featureMarketGuard = /(?:管道|油气|原油|天然气|航运|港口|电网|停产|违约|央行|制裁|关税|\b(?:pipeline|crude|oil|lng|shipping|port|grid|outage|default|sanction|tariff|earnings|revenue)\b)/i;
  function classifyNonFinancialNoise(item) {
    const text = [item && item.title, item && item.content].filter(Boolean).join('\n');
    const url = (item && item.url) || '';
    if (nonFinancialEcology.test(text) && !ecologyMarketContext.test(text)) {
      return 'non_financial_ecology';
    }
    if ((opinionUrl.test(url) || opinionDebate.test(text)) && !policyCatalystGuard.test(text)) {
      return 'commentary_or_explainer';
    }
    if ((lifestyleFeature.test(text) || investigativeCrimeFeature.test(text)) && !featureMarketGuard.test(text)) {
      return 'lifestyle_or_feature';
    }
    return null;
  }

  // The bundled MCP demo cycles through fixed example.com/news/<number> records.
  const isDemoNews = item => /^https?:\/\/example\.com\/news\/\d+\/?(?:[?#]|$)/i.test((item.url || '').trim());
  const isVipNews = item => Boolean(item && (item.source === 'vip_social' || /^\[VIP[·•]/.test((item.title || '').trim())));
  const directory = /\bprofile and biography\b|简介和传记|个人简历|^Bloomberg (?:Talks|TV|Radio|Podcasts?)\b/i;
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
    ['market', /(?:股价|股票|美股|港股|A股(?:大盘|指数|市场)|中概股|大盘|指数|股指|shares?|stocks?|equities|bitcoin|比特币)/i,
      /(?:下跌|上涨|大涨|大跌|暴涨|暴跌|涨幅|跌幅|plunges?|surges?|jumps?|tumbles?|drops?)\s*(?:逾|超|近|超过|over )?(?:[5-9]|[1-9]\d+)(?:\.\d+)?[%％]/i],
    ['catalyst', /(?:纳入|进入|剔除|调出).{0,10}(?:标普500|纳斯达克\s*100|恒生指数)|获批|立案调查|申请破产|暂停交易|停牌|复牌|禁令生效|违约|退市|(?:首席执行官|董事长|CEO).{0,15}(?:辞职|离职|卸任)|\b(?:acquires?|to acquire|files for bankruptcy|trading halt(?:ed)?|delisted|(?:ceo|cfo) (?:resigns?|steps down)|(?:sec|fda|doj) (?:approves?|rejects?|sues?|charges?|opens? investigation)|phase (?:iii|3) .{0,60}(?:data|results))\b/i],
  ];

  function headlineKey(item) {
    return (item.title || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function priorityNews(item) {
    if (isDemoNews(item)) return { pass: false, reason: 'demo' };
    const nonFinancialReason = classifyNonFinancialNoise(item);
    if (nonFinancialReason) return { pass: false, reason: nonFinancialReason, category: 'commentary' };
    const combinedHeadlines = getHeadlines(item).join('\n');
    if (socialFluff.test(combinedHeadlines + '\n' + (item.url || ''))) {
      return { pass: false, reason: 'social_fluff', category: 'commentary' };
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
    const nonFinancialReason = classifyNonFinancialNoise(item);
    if (nonFinancialReason) return { pass: false, reason: nonFinancialReason, category: 'commentary' };
    const headlines = getHeadlines(item);
    const content = item.content || '';
    if (socialFluff.test(headlines.join('\n') + '\n' + (item.url || ''))) {
      return { pass: false, reason: 'social_fluff', category: 'commentary' };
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
    if (explainer.test(headline) || headlines.some(text => explainer.test(text) || chineseExplainer.test(text)) || opinion.test(headline)) {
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
  return { isHighSignalNews, filterHighSignalNews, isDemoNews, isVipNews, priorityNews, headlineKey, isRoutineDividendNotice, classifyNonFinancialNoise };
});
