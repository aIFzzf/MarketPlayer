// Shared by ingestion and the browser so historical news follows the same rules.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NewsQualityFilter = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';

  const explainer = /^(why|how|what|here['’]?s (?:why|how|what)|opinion|commentary|analysis|editorial|podcast|video|watch|column|transcript|q&a)\b|(?:[|｜]\s*(?:opinion|editorial|commentary|op-ed|column|analysis)\s*$)|(?:[—–-]\s*(?:opinion|editorial|commentary|op-ed|column)\s*$)|[:：]\s*(?:why|how)\s+(?:the\s+(?:fed|ecb|boj|pboc|markets?|economy)\s+(?:changed|shifted|pivoted|evolved|works?)|to\s+(?:invest|trade|play|profit|prepare|protect|position))\b/i;
  const chineseExplainer = /^(为什么|为何|如何|深度|评论|观点|专栏|解读|科普|盘点|视频|直播)[:：]?|(?:[|｜—–-]\s*|【|\[)(?:人民锐评|新华时评|新华网评|央视[快热]评|人民日报(?:评论|钟声)|环球时报社评|经济日报评论|光明日报评论|澎湃社论|证券时报评论|求是网评|玉渊谭天|仲音|钧声|望海楼|钟声|锐评|时评|社评|社论|网评|评论|观点|专栏)(?:\s*[】\]]|\s*$)|[:：]\s*[^\n:：]{0,20}(?:如何|为何|为什么)(?:在\s*\d{4}\s*年|改变路线|改变策略|改变方向|应对|重塑|布局)|(?:新闻)?发言人就[^\n:：]{1,120}答记者问\s*$/;
  const opinion = /\b(analysts? say|could be good news|might be good|should you (?:buy|sell|hold|invest)|is\s+(?:the|this|[a-z0-9'.&-]+(?:'s)?)\s+stock\s+(?:a\s+)?buy|worth\s+buying|stocks? to watch|best stocks|top \d+ stocks|\d+\s+(?:[a-z]+\s+){0,3}(?:stocks?|etfs?|picks?|companies)\s+(?:to\s+(?:buy|own|hold|avoid|watch)|you\s+should)|is it time to buy|is it (?:the )?best\b.{0,24}\bstock|dividend kings?|core of my portfolio|if i were in my \d+s|in this .{0,24}\bstock instead|sonders\s+says|liz\s+ann\s+sonders)\b|^\s*prediction\s*:|\b\d+\s+(?:[a-z-]+\s+){0,3}(?:stocks?|shares|etfs?|picks?|names?)\s+(?:(?:retail\s+)?investors?|traders?|wall\s+street|analysts?|you)\s+(?:are|is|should\s+be)\s+(?:watching|buying|selling|eyeing|loading\s+up\s+on|following)\b|\b(?:stocks?|shares|etfs?)\s+(?:retail\s+)?investors?\s+are\s+(?:watching|buying|eyeing)\b|分析师表示|可能是好事|值得(?:买入|购买|买)吗|该买(?:入)?吗|该卖吗|应该(?:买入|卖出|出售)|适合(?:买入|购买)吗|(?:值得|适合)(?:买入|购买|关注|持有)的\s*\d+\s*只|怎么看|这几只股票|十大|是时候(?:买入|购买|卖出)了吗|最好的.{0,12}(?:股票|收益股)|股息之王|投资组合的核心|如果我\s*\d+\s*多岁|在这支.{0,16}股票中|^\s*预测\s*[:：]|(?:散户(?:投资者)?|投资者|华尔街|交易员|市场)(?:正|正在)?(?:关注|看好|买入|抢购|紧盯)(?:这|的)?\s*\d+\s*只.{0,12}(?:股票|股|概念股|标的|ETF)|(?:值得关注|重点关注)的\s*\d+\s*只.{0,12}(?:股票|股|标的)|(?:利兹[·•・]?安[·•・]?)?桑德斯(?:表示|称|说).{0,50}(?:盈利增长|标准普尔|标普|指数基金|两只股票)|(?:认为|相信|预计|看好).{0,36}(?:将|会)?(?:令|使|推动|带动|助力)?.{0,24}(?:股价|股票|标普|纳指|指数)(?:将|会)?(?:上涨|下跌|飙升|暴跌|走高|走低|涨幅|跌幅)\s*\d+(?:\.\d+)?[%％]|[:：]\s*[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2}\s*(?:表示|认为|称|说道)[，,].{0,80}(?:比\s*(?:20\d{2}\s*年|今年|去年)初|估值|投资者为每美元)|在谈到.{0,30}时(?:说道|表示)/i;
  const fluff = /\b(commits? to|committed to|wins? awards?|named to|honored)\b|致力于|荣膺|荣获/i;
  const socialFluff = /\b(teslarati|notateslaapp|tmz|page\s*six|dailymail|ladbible|unilad|boredpanda|buzzfeed|held\s+hostage\s+by\s+a|laugh(?:s|ing|ed)?|jok(?:e|es|ing)|hilarious|funny|viral|meme|memes|kitten|puppy|cat\b|cats\b|dog\b|dogs\b|pet\b|pets\b|caught\s+on\s+camera|video\s+shows|spotted\s+at|trolls?|roasts?|\d+-word\s+(?:jab|attack|warning|message|rebuke|remark|response)|wall\s+street\s+would\s+be\s+wise\s+to)\b|被一只猫|猫咪|宠物|在笑|大笑|调侃|段子|趣闻|搞笑|热搜|网友|吐槽|八卦|围观|花边|偶遇|扣为人质|(?:\d+|七|几)个字的(?:猛烈)?(?:抨击|回击|警告|回应)|华尔街应该明智地关注/i;
  const roundupPreview = /\b(week ahead|what to watch|things to know|market wrap|morning brief|daily brief|weekly roundup|in focus)\b|[《【\[]?(?:全日|半日|午市|早市|收市|開市|开市)速[报報][》】\]]?|整[点點]回[顾顧]|未来一周[:：]?|本周前瞻|下周前瞻|一周前瞻|成为焦点/i;
  const chineseDigestOrCalendar = /(?:^|[\s|｜])(?:华尔街见闻|财联社|东方财富|新浪|证券时报|每日|今日)?(?:财经)?早餐(?:\s*[|｜:：\d]|$)|(?:四大|三大)?证券报纸.{0,12}(?:头版头条|精华摘要)|头版头条内容精华摘要|^(?:提醒|预告)\s*[:：]\s*(?:日内|今日|本周|下周)?请重点关注/i;
  const chineseEditorialOrClickbait = /(?:经济日报金观平|人民日报钟声|新华社新华时评|北京商报侃股|证券时报评论)\s*[:：]|^(?:北京商报|经济日报|证券日报|中国证券报|上海证券报)\s*[:：]\s*[^0-9\n]{4,30}(?:不可取|莫把|值得深思|不容忽视|事关重大|莫让|警惕)|(?:^|[，,\s])(?:大手笔|巨额|高额)分红.{0,6}(?:即将|马上|快要)到账/i;
  const bareStatFragmentPattern = /^\s*[\u4e00-\u9fffA-Za-z·•_-]{1,8}\s+\d+(?:\.\d+)?\s*[%％][。.]?\s*$/;
  const statMetricHint = /\b(?:cpi|ppi|gdp|pmi|pce|apr|apy|roe)\b|同比|环比|通胀|利率|失业率|增速|增长|下降|涨|跌|收益率|份额/i;
  const isBareStatFragment = text => {
    const s = (text || '').trim();
    return Boolean(s) && bareStatFragmentPattern.test(s) && !statMetricHint.test(s);
  };
  const matchNoiseStubReason = headlines => {
    if (headlines.some(h => isBareStatFragment(h))) return 'bare_stat_fragment';
    if (headlines.some(h => chineseDigestOrCalendar.test(h))) return 'roundup_or_preview';
    if (headlines.some(h => chineseEditorialOrClickbait.test(h))) return 'commentary_or_explainer';
    return null;
  };
  const marketReviewRecap = /\b20\d{2}\s+(?:market|stock|macro|crypto|economic|equity|equities|bond|year(?:[- ]end)?)\s+(?:review|recap|roundup|wrap(?:-up)?|outlook)\b|\b(?:market|stock|macro|year(?:[- ]end)?)\s+(?:review|recap|roundup|wrap)\s+(?:for\s+|of\s+)?20\d{2}\b|^(?:the\s+)?look\s+ahead\s*:\s*(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b|\d{4}\b)|(?:20\d{2}\s*年|(?:A股|港股|美股)\s*20\d{2}\s*年)\s*(?:市场|股市|美股|港股|A股|宏观|加密|财经|年度)?\s*(?:大)?(?:回顾|盘点|总结|复盘)|^展望未来\s*[:：]\s*(?:20\d{2}\s*年|\d{1,2}\s*月)/iu;
  const productPr = /\b(launches?|unveils?|introduces?|rolls?\s+out|adds?\s+support\s+for|expands?\s+offering)\b|推出|上线|新增支持/i;
  const prWireSource = /fx\s*news\s*group|fxnewsgroup|finance\s*magnates|leaprate|pr\s*newswire|globenewswire|business\s*wire|accesswire|einpresswire/i;
  const prWireDateline = /\(\s*(?:globe\s*newswire|pr\s*newswire|prnewswire|business\s*wire|accesswire|ein\s*presswire)\s*\)\s*(?:--|—|–)/i;
  const marketResearchReport = /\b(?:global\s+(?:market|strategic\s+business|industry)\s+report(?:\s+\d{4}(?:[-–]\d{4})?)?|market\s+(?:size|forecast|share)\s+report)\b|全球(?:战略业务|市场|行业)报告|\b(?:researchandmarkets(?:\.com)?|marketsandmarkets|grandviewresearch|mordorintelligence|technavio|reportlinker)\b/i;
  const partnership = /\bpartners? with\b/i;
  const dealSize = /(?:[$€£¥]\s*\d[\d,.]*|\b\d[\d,.]*\s*(?:billion|million|trillion)\b|\d[\d,.]*\s*(?:亿|万)\s*(?:美元|元|港元)|\b(?:USD|EUR|GBP|CNY)\s*\d[\d,.]*)/i;
  const retailSource = /motley[\s.-]*fool|\bfool\.com\b|seeking[\s.-]*alpha|investor[\s.-]*place|tip[\s.-]*ranks|zacks|24\s*\/\s*7\s*wall\s*st|247wallst|\btikr\.com\b|tikr\s+blog/i;
  const retailClickbait = /\b(?:per\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+|great news for|lost a talking point)\b|是个好消息|失去了话题|熊市失去了|[?？]\s*$/;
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
  const isOpinionOrFeatureUrl = url => /\/(?:opinion|commentary|views|news\/features)\//i.test((url || '').trim());
  const sportsMatchRecap = /\b(?:premier\s+league|champions\s+league|europa\s+league|fa\s+cup|carabao\s+cup|la\s+liga|serie\s+a|bundesliga|ligue\s+1|world\s+cup|euro\s+20\d{2}|hat[- ]trick|goalkeeper|red\s+card|penalty\s+shootout|relegation\s+battle)\b|\b(?:treble|hat[- ]trick)\b.{0,50}\b(?:chelsea|arsenal|liverpool|manchester|lampard|premier\s+league|champions\s+league)\b|\b(?:chelsea|arsenal|liverpool|manchester\s+(?:united|city)|tottenham|real\s+madrid|barcelona|bayern\s+munich|juventus|inter\s+milan|ac\s+milan)\b.{0,50}\b(?:win|wins|won|loss|lose|loses|lost|draw|draws|drew|beat|beats|defeat(?:s|ed)?|treble|hat[- ]trick|reunion|boss|manager|coach|striker|fixture|derby|clash|match)\b|(?:英超|欧冠|西甲|意甲|德甲|法甲|足总杯|世界杯|中超|亚冠|帽子戏法|点球大战)|(?:切尔西|曼联|曼城|阿森纳|利物浦|热刺|皇马|巴萨|拜仁|尤文|国米|米兰).{0,24}(?:三冠王|帽子戏法|重聚|绝杀|平局|完胜|惨败|晋级|夺冠|主帅|教练|球员|进球|门将|前锋|中场)/iu;
  const sportsFinancialContext = /\b(?:stock|stocks|shares?|earnings|revenues?|guidance|ipo|merger|acquir(?:e[sd]?|ing)|acquisition|buyout|stake|valuation|market\s+cap|broadcast\s+rights?|tv\s+rights?|sponsorship|billion|million|sec|antitrust)\b|股价|股票|营收|财报|收购|并购|持股|估值|市值|转播权|赞助|亿美元|亿元/i;
  const isNonFinancialSports = (item, headlinesOverride) => {
    if (!item) return false;
    const url = (item.url || '').trim();
    const headlines = Array.isArray(headlinesOverride) ? headlinesOverride : getHeadlines(item);
    const contextText = headlines.join('\n') + '\n' + (item.content || '');
    if (sportsFinancialContext.test(contextText)) return false;
    if (/\/sports\//i.test(url)) return true;
    return headlines.some(h => sportsMatchRecap.test(h));
  };
  const bareTickerToken = /^(?=.*[A-Za-z])(?:\^[A-Za-z0-9]{1,8}|[A-Za-z0-9]{1,8}\.[A-Za-z]{1,4}|[A-Z0-9]{1,6}-[A-Z0-9]{1,4})$/;
  const quotePageStub = /\|\s*(?:stock\s+price\s*(?:&|and)\s*latest\s+news|股价及最新消息)\s*$|^check\s+out\s+.{1,120}?stock\s+price\b|\bstock\s+prices?,\s*quotes?\b|^(?:实时)?查看.{1,120}的?(?:股价|股票价格)(?:\s*[（(][^）)]{1,48}[）)])?\s*$|股票价格[、,，]\s*报价|^latest\s+from\s+(?:cnbc|reuters|bloomberg|wsj|ft|marketwatch)\s*$|^(?:cnbc|reuters|bloomberg)\s*最新报道\s*$/iu;
  const trailingStubPublisher = /\s+(?:reuters|cnbc|bloomberg(?:\.com)?|wsj|financial\s+times|nikkei\s+asia|scmp|marketwatch)\s*$/i;
  const isBareTickerToken = text => bareTickerToken.test((text || '').trim());
  const stripStubPublisher = text =>
    (text || '').replace(/&nbsp;/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().replace(trailingStubPublisher, '').trim();
  const isTickerOrQuoteStub = item => {
    if (!item) return false;
    if (/\/quotes?\//i.test(item.url || '')) return true;
    const headlines = getHeadlines(item);
    if (headlines.some(h => isBareTickerToken(h) || quotePageStub.test(h))) return true;
    const firstLine = (item.content || '').split('\n')[0];
    const cleanLead = stripStubPublisher(firstLine);
    return Boolean(cleanLead && (isBareTickerToken(cleanLead) || quotePageStub.test(cleanLead)));
  };
  const quotePage = /\|\s*(?:stock\s+price\s*(?:&|and)\s*latest\s+news|股价及最新消息)\s*$|^check\s+out\s+.{1,120}?stock\s+price\b|\bstock\s+prices?,\s*quotes?\b|^(?:实时)?查看.{1,120}的?(?:股价|股票价格)(?:\s*[（(][^）)]{1,48}[）)])?\s*$|股票价格[、,，]\s*报价/iu;
  const sectionIndexPage = /^(?:investing|economics|markets?|technology|tech|green|energy|politics|opinion|business|world|wealth|pursuits|hyperdrive|crypto|commodities|currencies|rates|fixed\s+income|bloomberg\s+professional\s+services|latest\s+news|politics\s*(?:&|and)\s*policy|analysis|markets?\s+news|business\s+news|world\s+news|tech\s+news)$|^[a-z]+\s+news\s*:\s*(?:[a-z]+\s*,\s*){2,}[a-z]+(?:\s*(?:&|and)\s*[a-z]+)?$|^(?:投资|经济学|绿色的|活力|彭博专业服务|最新消息|政治与政策|[\u4e00-\u9fff]{2,6}新闻\s*[:：]\s*[\u4e00-\u9fff]{2,8}(?:[、,，][\u4e00-\u9fff]{2,8}){2,})$|^all\s+[a-z0-9\s-]{1,48}\s+insights?$|^所有.{1,24}见解$|(?:[:：]\s*|\b)trending\s+news,\s*latest\s+updates,\s*analysis$|[:：]\s*趋势新闻[、,，]\s*最新动态[、,，]\s*分析$/iu;
  const isQuoteOrSectionStub = (item, headlinesOverride) => {
    if (!item) return false;
    if (/\/quotes?\//i.test(item.url || '')) return true;
    const headlines = Array.isArray(headlinesOverride) ? headlinesOverride : getHeadlines(item);
    return headlines.some(title => quotePage.test(title) || sectionIndexPage.test(title));
  };
  const videoPromoUrl = /(?:^https?:\/\/[^/]*videonest\.co\/|\/(?:news\/)?(?:videos?|podcasts?)\/)/i;
  const genericSectionStub = /^(?:latest\s+news|breaking\s+news|top\s+stories|world\s+news|business\s+news|markets?\s+news|latest\s+from\s+(?:cnbc|reuters|bloomberg|wsj|ft|marketwatch)|最新消息|突发新闻|头条新闻|财经要闻)$/iu;
  const trailingPublisherLead = /\s+(?:reuters|cnbc|bloomberg(?:\.com)?|wsj|wall\s+street\s+journal|financial\s+times|ft|marketwatch|nikkei(?:\s+asia)?|scmp)\s*$/i;
  const weatherAlert = /\b(?:tropical\s+cyclones?|cyclones?|typhoons?|hurricanes?|tropical\s+storms?|severe\s+storms?|blizzards?|heatwaves?|cold\s+snaps?|weather\s+(?:warning|advisory|alert|forecast))\b|(?:热带气旋|气旋|台风|飓风|热带风暴|强对流|暴雪|暴雨|寒潮|高温)(?:正在|酝酿|生成|逼近|登陆|预警|来袭|黄色|橙色|红色|蓝色)/iu;
  const weatherMarketContext = /\b(?:stocks?|shares?|listed|company|corp\.?|inc\.?|ltd\.?|plc|etf|oil|crude|brent|wti|gas|lng|refiner(?:y|ies)|pipeline|mine|mining|coal|iron\s+ore|copper|gold|lithium|semiconductor|fab|factory|plant|grains?|corn|wheat|soybeans?|coffee|cocoa|sugar|orange\s+juice|crops?|harvest|port|ports|shipping|freight|airline|airport|power\s+grid|outage|halted|suspended|shutdown|shut\s+in|evacuat(?:e[sd]?|ing)|supply|exports?|imports?|output|production|insur(?:ance|er)|reinsur(?:er|ance)|damage|billion|million|economic\s+loss|gdp)\b|股市|股价|公司|集团|上市|原油|石油|天然气|液化天然气|炼油厂|管道|矿山|煤矿|铁矿|铜矿|黄金|锂矿|芯片|晶圆厂|工厂|农产品|玉米|小麦|大豆|咖啡|可可|蔗糖|收成|港口|航运|货运|机场|航空|电网|停电|停产|停工|暂停|撤离|供应|出口|进口|产量|保险|再保险|损失|亿美元|亿元/i;
  const routineDiplomacy = /\b(?:osce|unesco|council\s+of\s+europe|inter-?parliamentary)\b|(?:欧安组织|联合国教科文组织|欧洲委员会|议会联盟)|(?:agrees?|adopts?|approves?|backs?)\s+(?:a\s+)?(?:four|five|multi)-?year\s+plan\s+for\s+(?:future\s+)?chairs?\b|同意.{0,12}未来主席的.{0,8}计划/iu;
  const diplomacyMarketContext = /\b(?:tariffs?|sanctions?|trade|export|import|oil|gas|energy|ceasefire|truce|missile|air\s*strike|invasion|troops|war|central\s+bank|inflation|gdp|budget|debt|stocks?|shares?|billion|million|company|corp\.?|inc\.?)\b|关税|制裁|贸易|出口|进口|石油|原油|天然气|能源|停火|导弹|空袭|入侵|战争|央行|通胀|债务|股市|股价|亿美元|亿元|公司/i;
  const cleanLeadLine = text =>
    (text || '').replace(/&nbsp;/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().replace(trailingPublisherLead, '').trim();
  const isSectionStub = (item, headlines) => {
    if (headlines.some(h => genericSectionStub.test(cleanLeadLine(h)))) return true;
    const firstLine = cleanLeadLine((item.content || '').split('\n')[0]);
    return Boolean(firstLine && genericSectionStub.test(firstLine));
  };
  const disasterWeatherCasualty = /\b(?:avalanches?|rockslides?|landslides?|mudslides?|falling\s+boulder|heavy\s+(?:snowfall|rains?)|floods?|wildfires?|bushfires?|earthquakes?|tremors?|bus\s+crash|train\s+derailment|boat\s+capsiz(?:e[sd]?|ing)|ferry\s+sinks?)\b.{0,80}\b(?:kill(?:s|ed)?|dead|deaths?|fatalities|injured|missing|buried|rescue|usgs|epicent(?:er|re)|depth)\b|\b(?:kill(?:s|ed)?|dead|death\s+toll)\b.{0,60}\b(?:avalanches?|rockslides?|landslides?|mudslides?|floods?|wildfires?|earthquakes?|heavy\s+(?:rains?|snowfall))\b|\b\d+(?:\.\d+)?[- ]magnitude\s+earthquake\b|(?:雪崩|落石|山体滑坡|泥石流|暴雨|大雪|洪水|山火|台风|飓风|地震|余震|溺水|翻船|沉船|车祸|客车坠毁|列车脱轨).{0,40}(?:造成|致|已致|至少|死亡|丧生|遇难|失踪|受伤|被埋|搜救|震级|震源|千米)|发生\s*\d+(?:\.\d+)?\s*级地震/iu;
  const incidentFinancialContext = /\b(?:stocks?|shares?|listed|company|corp\.?|inc\.?|ltd\.?|plc|etf|crypto(?:currency)?|blockchain|bitcoin|oil|crude|refiner(?:y|ies)|gas|lng|pipeline|mine|mining|copper|lithium|gold|coal|power\s+plant|grid|semiconductor|fab|factory|plant|port|shipping|vessel|tanker|airline|airport|supply|exports?|imports?|output|production|halted|suspended|shutdown|insur(?:ance|er)|reinsur(?:er|ance)|billion|million|economic\s+loss|gdp|tariff)\b|股市|股价|公司|集团|上市|加密|比特币|区块链|原油|石油|天然气|液化天然气|炼油厂|管道|矿山|煤矿|铜矿|锂矿|铁矿|黄金|电网|发电厂|芯片|晶圆厂|工厂|港口|航运|油轮|机场|航空|供应|出口|进口|产量|停产|停工|暂停.{0,6}生产|保险|再保险|亿美元|亿元|经济损失|罚款|索赔|诉讼/i;
  const entertainmentFeature = /\b(?:reality\s+tv|microdramas?|short\s+dramas?|soap\s+operas?|talent\s+shows?|variety\s+shows?)\b|真人秀|微短剧|微剧|短剧热潮|综艺节目|选秀节目/iu;
  const entertainmentFinancialContext = /\b(?:stock|stocks|shares?|earnings|revenues?|guidance|ipo|merger|acquir(?:e[sd]?|ing)|acquisition|buyout|valuation|market\s+cap|billion|million|sec|antitrust|netflix|disney|tencent|alibaba|kuaishou|bytedance)\b|股价|股票|营收|财报|收购|并购|市值|估值|上市|亿美元|亿元|监管/i;
  const classifyIncidentOrEntertainmentNoise = (item, headlinesOverride) => {
    if (!item) return null;
    const headlines = Array.isArray(headlinesOverride) ? headlinesOverride : getHeadlines(item);
    if (!headlines.length) return null;
    const combined = `${headlines.join('\n')}\n${item.content || ''}`;
    if (headlines.some(h => disasterWeatherCasualty.test(h)) && !incidentFinancialContext.test(combined)) {
      return 'non_financial_incident';
    }
    if (headlines.some(h => entertainmentFeature.test(h)) && !entertainmentFinancialContext.test(headlines.join('\n'))) {
      return 'entertainment_feature';
    }
    return null;
  };
  const nonFinancialLifestyleUrl = /(?:asia\.nikkei\.com\/(?:life-arts|spotlight\/sports)\/|\/(?:life-arts|lifestyle|wellness)\/|\/articles\/[^/]*rental-price-list)/i;
  const sportsSectionUrl = /\/sports\//i;
  const consumerPriceList = /\b(?:rental\s+price\s+list|price\s+list\s+20\d{2}|starts?\s+at\s+(?:rs\.?|₹)\s*\d+)\b|(?:租赁|租借|家电|手机|电视)?价目表|每月\s*\d+(?:\.\d+)?\s*(?:卢比|泰铢|比索|令吉|盾)起/iu;
  const sportsOrLifestyleNoise = /\b(?:to\s+miss\s+(?:christmas\s+|tonight'?s\s+|upcoming\s+)?game|injury\s+report|boxing\s+gym|middleweight\s+champ|sprinter\b.{0,30}\bdies|nfl\b.{0,30}\b(?:schedule|contracts?)|nba\b.{0,30}\b(?:game|injury|roster)|box\s+score|starting\s+lineup|wellness\s+retreat|slowing\s+down\s+at\b.{0,30}\bretreat)\b|(?:将)?缺席.{0,12}(?:对阵|比赛|赛季)|中量级冠军|拳击馆|短跑运动员.{0,16}(?:去世|逝世|离世)|赛程最艰苦|健康疗养胜地|放慢脚步/iu;
  const financialBusinessContext = /\b(?:stock|stocks|shares?|earnings|revenues?|guidance|ipo|merger|acquir(?:e[sd]?|ing)|acquisition|buyout|lawsuit|sues?|antitrust|broadcast\s+rights?|tv\s+rights?|valuation|market\s+cap|billion|million|sec|fda)\b|股价|股票|营收|财报|收购|并购|起诉|诉讼|转播权|市值|估值|亿美元|亿元/i;
  const isNonFinancialNoise = (item, headlinesOverride) => {
    if (!item) return false;
    const url = (item.url || '').trim();
    const headlines = Array.isArray(headlinesOverride) ? headlinesOverride : getHeadlines(item);
    if (nonFinancialLifestyleUrl.test(url)) return true;
    if (headlines.some(h => consumerPriceList.test(h))) return true;
    const hasFinContext = headlines.some(h => financialBusinessContext.test(h));
    if (hasFinContext) return false;
    if (sportsSectionUrl.test(url)) return true;
    return headlines.some(h => sportsOrLifestyleNoise.test(h));
  };
  const routineDividendMaterial = /\b(?:special|extraordinary|supplemental|raises?|raised|raising|boosts?|boosted|hikes?|hiked|increases?|increased|cuts?|cut|cutting|slashes?|slashed|reduces?|reduced|suspends?|suspended|omits?|omitted|eliminates?|eliminated|initiates?|initiated|resumes?|resumed|reinstates?|reinstated|billion|million)\b|(?:\b(?:by|up|down|rise|rose|risen|fall|fell|fallen|jump(?:ed|s)?|drop(?:ped|s)?|yield(?:ing)?|of)\s+\d+(?:\.\d+)?\s*%|\d+(?:\.\d+)?\s*%\s*(?:higher|lower|more|less|dividend|distribution|payout|yield|hike|cut|boost|increase|decrease|reduction)\b)|(?:(?:股息率|分红率|派息率|收益率|同比|环比|幅度|提高|上调|下调|增派|削减|上涨|下跌|增长|下降)\s*(?:为|至|达|了)?\s*\d+(?:\.\d+)?\s*[%％]|\d+(?:\.\d+)?\s*[%％]\s*(?:的)?(?:股息|派息|分红|股息率|涨幅|跌幅))|特别|额外|上调|提高|增派|增加|下调|削减|减少|暂停|中止|取消|首次|恢复|亿元|亿美元|万美元/i;
  const routineDividend = /\b(?:declares?|announces?)\s+(?:(?:a|an|its)\s+)?(?:(?:regular|quarterly|monthly|semi-annual|annual|interim|weekly|cash)\s+)*(?:(?:[$€£¥]|usd|cad|hkd|eur|gbp)\s*\d[\d,.]*(?:\s*(?:per\s+share|\/\s*share))?\s+(?:(?:regular|quarterly|monthly|semi-annual|annual|interim|weekly|cash)\s+)*(?:dividends?|distributions?)|(?:dividends?|distributions?)\s+(?:of\s+)?(?:[$€£¥]|usd|cad|hkd|eur|gbp)\s*\d[\d,.]*(?:\s*(?:per\s+share|\/\s*share))?)|宣布(?:派发|发放)?(?:季度|月度|年度|半年度|中期|常规|现金)?(?:股息|派息|分红|分配)(?:为)?\s*(?:每股|每份)?\s*\d+(?:\.\d+)?\s*(?:美元|港元|港币|元|欧元|英镑|加元)|宣布(?:派发|发放)?(?:每股|每份)?\s*\d+(?:\.\d+)?\s*(?:美元|港元|港币|元|欧元|英镑|加元)(?:的)?(?:季度|月度|年度|半年度|中期|常规|现金)?(?:股息|派息|分红|分配)/iu;
  const isRoutineDividendNotice = headlines =>
    headlines.some(h => routineDividend.test(h)) && !headlines.some(h => routineDividendMaterial.test(h));
  const speculation = /\b(?:could|might|may soon|likely to (?:pause|hold|keep|cut|lower|raise|hike|skip|delay|resume|extend|end|slow)|rumou?rs?|reportedly|in talks|predictions?|forecasts? for|preview|expected to|price target|worried|urges?|calls for|threatens? to|argues?|support for|what's next|investors? should|(?:fed|fomc|ecb|boj|boe|pboc)?\s*(?:interest\s+)?rate[- ]?(?:hike|cut)\s+bets?|(?:shares?|stocks?|equit(?:y|ies)|markets?|futures?)\s+(?:may|set\s+to|poised\s+to|likely\s+to)\s+open\s+(?:lower|higher|flat|mixed))\b|\b(?:markets?|investors?|analysts?|economists?|wall\s+street)\s+(?:expect(?:s|ing)?|forecast(?:s|ing)?|predict(?:s|ing)?|see(?:s|ing)?|anticipate(?:s|ing)?)\s+(?:the\s+)?(?:fed|fomc|federal\s+reserve|ecb|boj|boe|pboc|central\s+bank)\s+(?:to\s+)?(?:hike|raise|cut|lower|hold|keep|pause)\b|\btraders?\s+(?:brace|prepare|bet(?:ting)?|pric(?:e|ing)\s+in|wager(?:ing)?)\s+(?:for|on)\s+(?:a\s+)?(?:[a-z]+\s+){0,2}(?:interest\s+)?rate[- ]?(?:hike|cut)\b|\b(?:raises?|boosts?|increases?|cuts?|lowers?|trims?|slashes?|prices?\s+in)\s+(?:the\s+)?(?:odds|chances?|probability|likelihood|bets?)\s+(?:of|for)\s+(?:another\s+)?(?:[a-z]+\s+){0,3}(?:interest\s+)?rate\s+(?:hike|cut|hold|pause)\b|\b(?:rate[- ]?(?:hike|cut)|fed)\s+(?:odds|bets?|chances?|probabilities?)\b|\b(?:expects?|projects?|forecasts?|sees?)\s+(?:\$?\d+(?:\.\d+)?\s*(?:trillion|tn|t|billion|bn|b|million|mn|m)\s+(?:in\s+)?20\d{2}\s+(?:revenues?|sales|profit|earnings)|20\d{2}\s+(?:revenues?|sales|profit|earnings)\s+of\s+\$?\d+(?:\.\d+)?\s*(?:trillion|tn|t|billion|bn|b|million|mn|m))\b(?![^\n]*(?:\braises?\b|\bcuts?\b|\blowers?\b|\bbeats?\b|\bmiss(?:es)?\b|\bguidance\b|\boutlook\b|上调|下调|超预期|低于预期|不及预期))|\b(?:thinks?|believes?|argues?)\s+.{0,40}\b(?:stock|shares?)\s+(?:will|could|can)\s+(?:rise|jump|surge|rally|gain|climb|drop|fall)\s+\d+(?:\.\d+)?%|或将|据传|传闻|有望|预测|前瞻|目标价|值得关注|可能|敦促|要求(?:降息|加息)|的理由|的支持|担心|(?:加息|降息|升息)押注|(?:股市|股指|指数|股票|期指|期货)\s*(?:可能|料将?|有望|势将?|预计)?\s*(?:低开|高开|平开)|(?:市场|投资者|分析师|经济学家|华尔街|机构|普遍|多数)\s*(?:预计|预期|料|认为).{0,24}(?:美联储|欧洲央行|欧央行|日本央行|日央行|英国央行|英央行|央行).{0,24}(?:加息|降息|降准|升息|按兵不动|维持利率)|交易员(?:准备|押注|预期|加大押注).{0,12}(?:加息|降息|升息|降准)|预计\s*20\d{2}\s*年(?:度)?(?:收入|营收|销售额?|净利润?|利润)为?\s*\d+(?:\.\d+)?\s*(?:万?亿|百万|千万)?\s*(?:美元|港元|港币|元|欧元|英镑)?(?![^\n]*(?:上调|下调|超预期|低于预期|不及预期|指引|展望|\braises?\b|\bcuts?\b|\blowers?\b|\bbeats?\b|\bmiss(?:es)?\b|\bguidance\b|\boutlook\b))|(?:加大|提高|增加|提升|推升|下调|降低|削减).{0,24}(?:加息|降息|降准|升息).{0,12}(?:可能性|概率|几率|预期|押注)|(?:加息|降息|降准|升息)(?:的)?(?:可能性|概率|几率)(?:上升|提高|加大|增加|下降|减弱)|(?:暗示|支持|呼吁).{0,16}(?:加息|降息)|(?:加息|降息)将对|[?？]/i;
  const routinePharmaApproval = /(?:新适应症|补充申请|仿制药|一致性评价|临床试验(?:申请)?|药物临床试验|化学原料药)[^\n，。；]{0,12}获批(?:准)?/gi;
  const trailingWeeklyOrYtdMove = /自新年伊始以来|自年初以来|今年以来|年内迄今|比\s*(?:20\d{2}\s*年|今年|去年)初|(?:一周|本周(?![一二三四五六日天])|上周)(?:内|以来|累计?)?(?:上涨|下跌|大涨|大跌|暴涨|暴跌|飙升|涨幅|跌幅|涨|跌)|\b(?:in\s+a\s+(?:week|month)|this\s+week|year[- ]to[- ]date|\bytd\b)\b/i;
  const megaCap = /\b(?:nvidia|nvda|apple(?!\s+(?:hospitality|reit|bank)\b)|aapl|microsoft|msft|tesla|tsla|google|alphabet|googl|amazon|amzn|meta|tsmc|tsm|amd|asml|broadcom|avgo|intel|intc|berkshire|jpmorgan|goldman|tencent|alibaba|baba|byd|meituan|xiaomi|huawei|gamestop|coinbase|microstrategy|mstr|openai|anthropic)\b|英伟达|辉达|苹果|微软|特斯拉|谷歌|亚马逊|台积电|博通|阿斯麦|腾讯|阿里巴巴|阿里|比亚迪|美团|小米|华为|茅台|宁德时代/i;
  // Require an event in the headline. Body keywords, source prestige and AI
  // summaries alone never qualify a story for external delivery.
  const priorityRules = [
    ['earnings', /(?:营收|净利|利润|每股收益|业绩|财报|指引|销售额|交付量|出货量|收入目标|earnings|revenue|guidance|sales|\beps\b|deliveries)/i,
      /同比|环比|上调(?:业绩|营收|盈利)?指引|下调(?:业绩|营收|盈利)?指引|扭亏|亏损|超预期|超出预期|不及预期|低于预期|财报|业绩预告|业绩快报|\b(?:beats?|miss(?:es)?|tops?|surpasses?|guidance|q[1-4]|fy\d{2,4}|quarterly|y\/y|yoy)\b|\b(?:raises?|cuts?|lowers?|warns?\s+on)\s+(?:[a-z0-9'.&-]+\s+){0,3}(?:guidance|outlook|earnings|revenue|profit|sales|eps|deliveries)\b|\d[\d,.]*\s*(?:%|亿|万|million|billion|\bbn\b|\bmn\b)|[$€£¥]\s*\d/i],
    ['macro', /美联储|央行|非农|通胀|失业率|利率决议|关税|制裁|\b(?:fed|fomc|ecb|pboc|boj|payrolls?|inflation|unemployment|gdp|cpi|ppi|tariffs?|sanctions?)\b/i,
      /加息|降息|降准|维持|宣布|公布|上调|下调|加征|生效|实施|取消|同比|环比|\d[\d,.]*\s*(?:%|基点|万|bps|basis points)|\b(?:raises?|cuts?|hikes?|holds?|keeps?|announces?|imposes?|lifts?|rises?|falls?|beats?|misses?)\b/i],
    ['catalyst', /(?:收购|并购|合并|回购|分红|派息|增发|发行|融资|筹集|贷款(?!人)|中标|签约|订单|合同|上市|裁员|召回|acquisition|merger|buyout|buyback|dividend|contract|deal|layoffs?|recall|\bipo\b)/i,
      /宣布|完成|批准|通过|签署|获得|达成|启动|终止|取消|披露|申请|\d[\d,.]*\s*(?:亿|万|%|million|billion)|\b(?:signs?|wins?|announces?|approves?|agrees?|completes?|closes?|cancels?|files?|declares?|launches?)\b/i],
    ['market', /(?:股价|股票|指数|股指|shares?|stocks?|bitcoin|比特币)/i,
      /(?:下跌|上涨|大涨|大跌|暴涨|暴跌|涨幅|跌幅|plunges?|surges?|jumps?|tumbles?|drops?)\s*(?:逾|超|近|超过|over )?(?:[5-9]|[1-9]\d+)(?:\.\d+)?[%％]/i],
    ['catalyst', /(?:纳入|进入|剔除|调出).{0,10}(?:标普500|纳斯达克\s*100|恒生指数)|获批|立案调查|申请破产|暂停交易|停牌|复牌|禁令生效|违约(?!金|赔|赔偿|责任|条款)|退市|(?:首席执行官|董事长|CEO).{0,15}(?:辞职|离职|卸任)|\b(?:acquires?|to acquire|files for bankruptcy|trading halt(?:ed)?|delisted|(?:ceo|cfo) (?:resigns?|steps down)|(?:sec|fda|doj) (?:approves?|rejects?|sues?|charges?|opens? investigation)|phase (?:iii|3) .{0,60}(?:data|results))\b/i],
  ];

  function headlineKey(item) {
    return (item.title || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  const industryTrackerPrefix = /^(?:(?:omdia|idc|gartner|counterpoint|canalys|trendforce|cinno|sigmaintell|questmobile|sensor\s*tower|dell['’]?oro|rho\s*motion|sne\s*research|wood\s*mackenzie|statista|(?:研究|调研|咨询|分析|行业|市场(?:研究|调研)?|数据)?机构|research\s+firm|industry\s+tracker)\s*[:：]|(?:据|根据)\s*(?:omdia|idc|gartner|counterpoint|canalys|trendforce|cinno|sigmaintell|questmobile|sensor\s*tower|(?:研究|调研|咨询|分析|行业|市场(?:研究|调研)?|数据)?机构))/iu;
  const industryAggregateMetric = /(?:全球|中国|国内|欧洲|北美|亚太|全行业|行业)\s*(?:[a-z0-9\u4e00-\u9fff-]{1,20})?(?:出货量|销量|销售额|装机量)\s*(?:同比|环比|增长|下滑|下降)|(?:晶圆代工(?:\d+(?:\.\d+)?)?|半导体|芯片|存储|内存|面板|光伏|锂电|动力电池|行业|全行业)\s*(?:总)?(?:营收|收入|产值|销售额|市场规模)\s*(?:达|达到|突破|同比|环比|增长|下滑|下降|为)|\b(?:global|worldwide|industry|foundry)\s+(?:[a-z0-9.-]+\s+){0,4}(?:shipments?|deliveries|sales|revenues?|market\s+size)\b/iu;
  const judicialGuidingCases = /(?:最高法|最高人民法院|最高检|最高人民检察院|司法部).{0,24}(?:发布|公布|印发).{0,16}(?:指导性案例|典型案例)/u;
  const routineDelistingWarning = /^(?!.*(?:终止上市|决定.{0,8}退市|强制退市(?:决定|生效)|进入退市整理期|将被摘牌|正式摘牌|已退市)).*(?:拉响.{0,12}退市.{0,6}[“"']?警报[”"']?|踏入.{0,8}退市风险预警|退市风险(?:提示|警示|预警)|提示退市风险)/u;

  function priorityNews(item) {
    if (isDemoNews(item)) return { pass: false, reason: 'demo' };
    const combinedHeadlines = getHeadlines(item).join('\n');
    if (socialFluff.test(combinedHeadlines + '\n' + (item.url || ''))) {
      return { pass: false, reason: 'social_fluff', category: 'commentary' };
    }
    if (isNonFinancialNoise(item)) {
      return { pass: false, reason: 'non_financial_noise', category: 'commentary' };
    }
    const noiseReason = classifyIncidentOrEntertainmentNoise(item);
    if (noiseReason) {
      return { pass: false, reason: noiseReason, category: 'commentary' };
    }
    if (isNonFinancialSports(item)) {
      return { pass: false, reason: 'non_financial_sports', category: 'commentary' };
    }
    if (isOpinionOrFeatureUrl(item.url)) {
      return { pass: false, reason: 'commentary_or_explainer', category: 'commentary' };
    }
    if (isVipNews(item)) return { pass: true, category: 'vip' };
    const base = isHighSignalNews(item);
    if (!base.pass) return base;
    const original = item.content?.match(/(?:^|\n)原始标题:\s*([^\n]+)/)?.[1];
    const headlines = [item.title, original].filter(Boolean);
    if (headlines.some(title => speculation.test(title))) return { pass: false, reason: 'speculation' };
    if (headlines.some(title => judicialGuidingCases.test(title))) return { pass: false, reason: 'judicial_guiding_cases' };
    if (headlines.some(title => routineDelistingWarning.test(title))) return { pass: false, reason: 'routine_delisting_risk_warning' };
    for (const [category, subject, evidence] of priorityRules) {
      if (category === 'market' && headlines.some(title =>
        trailingWeeklyOrYtdMove.test(title)
        || /\b(?:crypto(?:-|\s+)(?:stocks?|equities|miners?|shares)|(?:bitcoin|btc|eth)\s+(?:miners?|stocks?|shares))\b|加密(?:货币)?(?:股票|概念股|矿企)|该策略(?:飙升|大涨|上涨)/i.test(title)
      )) {
        continue;
      }
      if (headlines.some(title => {
        const cleaned = (category === 'catalyst' && !megaCap.test(title) && !dealSize.test(title))
          ? title.replace(routinePharmaApproval, '')
          : title;
        if (!subject.test(cleaned) || (evidence && !evidence.test(cleaned))) return false;
        if (category === 'earnings' && (industryTrackerPrefix.test(cleaned) || industryAggregateMetric.test(cleaned))) return false;
        return true;
      })) return { pass: true, category };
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
    if (isNonFinancialNoise(item, headlines)) {
      return { pass: false, reason: 'non_financial_noise', category: 'commentary' };
    }
    const noiseReason = classifyIncidentOrEntertainmentNoise(item, headlines);
    if (noiseReason) {
      return { pass: false, reason: noiseReason, category: 'commentary' };
    }
    if (isNonFinancialSports(item, headlines)) {
      return { pass: false, reason: 'non_financial_sports', category: 'commentary' };
    }
    if (isOpinionOrFeatureUrl(item.url)) {
      return { pass: false, reason: 'commentary_or_explainer', category: 'commentary' };
    }
    if (isVipNews(item)) return { pass: true, category: 'vip' };
    if (headlines.some(title => directory.test(title)) || videoPromoUrl.test(item.url || '')) {
      return { pass: false, reason: 'profile_or_show' };
    }
    if (isQuoteOrSectionStub(item)) {
      return { pass: false, reason: 'quote_or_section_stub' };
    }
    if (isSectionStub(item, headlines)) {
      return { pass: false, reason: 'section_or_topic_stub' };
    }
    const combinedText = `${headlines.join('\n')}\n${content}`;
    if (headlines.some(h => weatherAlert.test(h)) && !weatherMarketContext.test(combinedText)) {
      return { pass: false, reason: 'non_financial_weather' };
    }
    if (headlines.some(h => routineDiplomacy.test(h)) && !diplomacyMarketContext.test(combinedText)) {
      return { pass: false, reason: 'non_financial_diplomacy' };
    }
    if (isQuoteOrSectionStub(item, headlines)) {
      return { pass: false, reason: 'quote_or_section_stub' };
    }
    if (isTickerOrQuoteStub(item)) {
      return { pass: false, reason: 'ticker_or_quote_stub' };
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
    if (roundupPreview.test(headline) || headlines.some(text => marketReviewRecap.test(text))) {
      return { pass: false, reason: 'roundup_or_preview', category: 'commentary' };
    }
    const stubReason = matchNoiseStubReason(headlines);
    if (stubReason) {
      return { pass: false, reason: stubReason, category: 'commentary' };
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

    if (retailSource.test(source) && headlines.some(text => speculation.test(text) || retailClickbait.test(text))) {
      return { pass: false, reason: 'retail_opinion_source', category: 'commentary' };
    }

    const text = headline + '\n' + content;
    // Retail stock-picker sources (247wallst, fool, zacks, etc.) must have a material catalyst in the headline itself,
    // never rescued by an incidental keyword (e.g. "merger" or "Fed") buried in article commentary.
    const catalystText = retailSource.test(source) ? headline : text;
    for (const [category, pattern] of catalysts) {
      if (pattern.test(catalystText)) return { pass: true, category };
    }
    if (partnership.test(headline) && dealSize.test(text)) return { pass: true, category: 'catalyst' };
    if (retailSource.test(source)) return { pass: false, reason: 'retail_opinion_source', category: 'commentary' };
    // Do not discard straight reporting merely because it lacks a known keyword.
    return { pass: true };
  }

  function filterHighSignalNews(items) {
    return items.filter(item => isHighSignalNews(item).pass);
  }
  return { isHighSignalNews, filterHighSignalNews, isDemoNews, isVipNews, priorityNews, headlineKey, isRoutineDividendNotice, isQuoteOrSectionStub, isBareStatFragment, matchNoiseStubReason, isNonFinancialNoise, classifyIncidentOrEntertainmentNoise, isBareTickerToken, isTickerOrQuoteStub, isNonFinancialSports, isOpinionOrFeatureUrl };
});
