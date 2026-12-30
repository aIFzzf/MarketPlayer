import type { NewsItem } from '../../models/signal';
import { stripHeadlineDecorations } from './event';

export interface NewsQualityResult {
  pass: boolean;
  reason?: string;
  category?: 'vip' | 'catalyst' | 'macro' | 'earnings' | 'market' | 'commentary' | 'pr';
}

export type ImportanceTier = 'critical' | 'high' | 'medium' | 'low';
export type SourceAuthorityTier = 'tier1' | 'tier2' | 'unverified';
export type CoreEventCategory =
  | 'central_bank'
  | 'macro_data'
  | 'geopolitics_trade'
  | 'corporate_catalyst'
  | 'crypto_shock';

export interface NewsImportanceScore {
  score: number;
  tier: ImportanceTier;
  pushEligible: boolean;
  coreEventCategory?: CoreEventCategory;
  rejectReason?: string;
  sourceTier: SourceAuthorityTier;
  authorityBonus: number;
}

// Use the browser-safe implementation for baseline rules, then enforce strict institutional push gates.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const qualityFilter = require('../../../public/js/news-quality-filter.js') as {
  headlineKey(item: Partial<NewsItem>): string;
  isDemoNews(item: Partial<NewsItem>): boolean;
  priorityNews(item: Partial<NewsItem>): NewsQualityResult;
  isHighSignalNews(item: Partial<NewsItem>): NewsQualityResult;
  isRoutineDividendNotice(headlines: string[]): boolean;
  isQuoteOrSectionStub(item: Partial<NewsItem>, headlinesOverride?: string[]): boolean;
  isBareStatFragment(text: string): boolean;
  matchNoiseStubReason(headlines: string[]): string | null;
  isNonFinancialNoise(item: Partial<NewsItem>, headlinesOverride?: string[]): boolean;
  classifyIncidentOrEntertainmentNoise(item: Partial<NewsItem>, headlinesOverride?: string[]): string | null;
  classifyNonFinancialNoise(item: Partial<NewsItem>, headlinesOverride?: string[]): string | null;
  classifySectionOrFootageNoise(item: Partial<NewsItem>, headlinesOverride?: string[]): string | null;
  isCryptoNonPriceMetricClause(clause: string): boolean;
  isBareTickerToken(text: string): boolean;
  isTickerOrQuoteStub(item: Partial<NewsItem>): boolean;
  isNonFinancialSports(item: Partial<NewsItem>, headlinesOverride?: string[]): boolean;
  isOpinionOrFeatureUrl(url?: string): boolean;
};

export const { isDemoNews, isQuoteOrSectionStub, isBareStatFragment, isBareTickerToken, isTickerOrQuoteStub } = qualityFilter;

export function headlineKey(item: Partial<NewsItem>): string {
  const cleaned = stripHeadlineDecorations(item.title || '');
  return (cleaned || item.title || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

// ─── Hard Noise & Low-Value Rejection Patterns (applies to ALL sources incl. VIP) ───

const HARD_NOISE_PATTERNS: Array<[string, RegExp]> = [
  // "Opinion poll" precedes generic "Opinion". Avoid matching 居民调查 or a bare poll of economists.
  [
    'markets_pulse_or_poll',
    /\bmarkets?\s+pulse\b|市场脉搏|问卷调查|民意调查|民调(?![查整])|\b(?:opinion|cnn|gallup|ipsos|public)\s+polls?\b|^polls?\s*[:：]|[:：]\s*polls?$|\bpolls?\s+(?:shows?|finds?|suggests?)\b/i,
  ],
  [
    'commentary_or_explainer',
    /^(?:\[VIP[·•・][^\]]+\]\s*)?(?:editorial|opinion|column|commentary|analysis|podcast|watch|video|transcript|q&a|why|how|what|see\s+how|watch\s+how|look\s+at\s+how|here['’]?s\s+(?:why|how|what)|(?:take\s+)?a\s+look\s+at)\b/iu,
  ],
  [
    'commentary_or_explainer',
    /^(?:\[VIP[·•・][^\]]+\]\s*)?(?:社论|评论|观点|专栏|解读|科普|盘点|深度|视频|直播|为什么|为何|如何|查看|一览|一图看懂|图解|年份简述)[:：\s]?|^(?:year\s+in\s+a\s+word)\s*[:：]|[（(]\s*(?:podcast|播客)\s*[)）]|(?:(?:外交部|商务部|国防部|国台办)?发言人.{0,24}答记者问|例行记者会.*答记者问)(?!\s*[:：].{0,48}(?:加征|征收|实施|取消|暂停|关税|制裁|出口管制|\d+%))/iu,
  ],
  // Require a column separator or a numbered installment, leaving phrases like "FX daily trading volume" intact.
  [
    'commentary_or_explainer',
    /^(?:fx|macro|rates|markets|bond|crypto)\s+daily\s*(?:[:：|｜–—]|-\s)|^(?:charting\s+[^:\n]{1,40}|绘制[^：:\n]{1,24}图)\s*[:：]/iu,
  ],
  [
    'commentary_or_explainer',
    /(?:\bpart\s+\d+|第\s*\d+\s*部分)\s*[:：)）]/iu,
  ],
  [
    'commentary_or_explainer',
    /(?:^|[.!?:;,。？！：；][”"'’）)]?\s*(?:(?:but|and|yet)\s+)?)(?:here['’]?s\s+(?:why|how|what(?:\s+to\s+expect)?)|what\s+history\s+says|why\s+wall\s+street\s+isn['’]?t|what\s+to\s+expect\b|what\s+(?:it|this)\s+(?:actually\s+)?means\s+for\b.{0,40}\b(?:stock|shares?|investors?)\b|what\s+should\s+investors\s+do(?:\?|\b))|[.?!]\s+why\s+[a-z0-9]|,\s*(?:but|and)\s+here['’]?s\s+(?:why|how|what(?:\s+to\s+expect)?)\b|\bcould\s+happen\s+in\s+20\d{2}\b|[:：]\s*[“"'](?:why|how|what)\b|[:：]\s*(?:why|how)\s+(?:the\s+|to\s+|[a-z]+\s+(?:changed|moved|became|works?|happened|did|can|could|will|is|are|was|were))\b|(?:[。？！：；，,][”"'’）)]?\s*(?:但|不过|然而|而)?|[，,]\s*(?:但|不过|然而|而)?|^)(?:这就是.{0,24}(?:原因|理由|为什么)|这是值得期待的|以下是.{0,28}(?:原因|理由|方法|方式)|(?:历史|数据|经验)告诉我们.{0,24}(?:会发生什么|意味着什么|将如何|可能))|(?:[。？！]\s*)(?:为什么|为何)[^。？！]{2,}|(?:这|此举|降级|升级)?.{0,12}对.{1,24}(?:股票|股价|投资者)(?:实际上|究竟|到底)?意味着什么|投资者(?:应该|该)(?:怎么做|如何应对|买吗|卖吗)[？?]?|20\d{2}\s*年?(?:可能|将)?会发生什么|[:：]\s*(?:[“"'](?:如何|为什么|为何)|[^。！？\n]{0,24}(?:如何在\s*20\d{2}\s*年|是如何|为什么会|(?:如何|为何|为什么)(?:在\s*\d{4}\s*年|改变路线|改变策略|改变方向|应对|重塑|布局)))|(?:背后的\s*\d+\s*个?(?:原因|理由)|(?:原因|理由|方法)如下)|\b\d+\s+reasons?\s+why\b|\bin\s+charts\s*:|^[^\n:：]{1,40}图表\s*[:：]|(?:[|｜—–-]\s*|【|\[)(?:(?:人民|新华|央视|环球|光明|澎湃|中新|经济日报|证券时报|中国基金报|每日经济新闻|第一财经)(?:锐评|时评|热评|社论|评论|快评|专评)|人民日报(?:评论|钟声)|新华社评论|环球时报社评|光明日报评论|界面评论|求是网评|玉渊谭天|仲音|钧声|望海楼|钟声|意见|锐评|时评|热评|快评|专评|社评|社论|网评|评论|观点|专栏|观察家)(?:\s*[】\]]|\s*$)|(?:[|｜]\s*(?:opinion|editorial|commentary|op-ed|column|analysis)\s*$)|(?:[—–-]\s*(?:opinion|editorial|commentary|op-ed|column)\s*$)|(?:(?:^|\s)[[(](?:opinion|editorial|commentary|op-ed|column)[\])]\s*$)/iu,
  ],
  [
    'retail_pundit_clickbait',
    /\b(?:jim\s+cramer|one\s+(?:type\s+of\s+|chip\s+|tech\s+|ai\s+)?stock\b|retirees\s+love|won['’]?t\s+recommend|is\s+(?:the|this|[a-z0-9'.&-]+(?:'s)?)\s+stock\s+(?:a\s+)?buy|worth\s+buying|(?:select|top)\s+wall\s+street\s+analysts?|hottest\s+(?:ai|tech|chip|stock\s+market|[a-z]+\s+){0,3}stocks?|\d+-word\s+(?:jab|attack|warning|message|rebuke|remark|response)|wall\s+street\s+would\s+be\s+wise\s+to)\b|\b\d+\s+(?:[a-z]+\s+){0,3}(?:stocks?|etfs?|picks?|companies)\s+(?:to\s+(?:buy|own|hold|avoid|watch)|you\s+should)\b|^(?:watch\s+out|look\s+out(?:\s+below)?)\s*[:：]|^(?:请注意以下内容|小心|警惕)\s*[:：]|吉姆[·•・]?克莱默|不会推荐|一种股票|一只.{0,6}股|退休人员喜爱|值得(?:买入|购买|买)吗|该买(?:入)?吗|适合(?:买入|购买)吗|(?:值得|适合)(?:买入|购买|关注|持有)的\s*\d+\s*只|据精选华尔街分析师称|最热门的.{0,6}只.{0,12}股票|(?:\d+|七|几)个字的(?:猛烈)?(?:抨击|回击|警告|回应)|华尔街应该明智地关注/iu,
  ],
  [
    'retail_stock_listicle',
    /(?:概念股|潜力股|龙头股|受益股|核心标的)\s*(?:出炉|一览|梳理|汇总|名单|来了|曝光)|业绩(?:高增长|暴增|预增).{0,6}(?:概念股|名单|股出炉)|(?:大盘点|最牛股|牛股榜|翻倍行情|翻倍股)|(?:散户(?:投资者)?|投资者|华尔街|交易员|市场)(?:正|正在)?(?:关注|看好|买入|抢购|紧盯|瞄准|盯上)(?:这|的)?\s*\d+\s*[只支个].{0,12}(?:股票|股|概念股|标的|ETF)|\d+\s*[只支个](?:值得(?:关注|买|买入|持有)的|最值得|国防|军工|芯片|AI|人工智能|科技|医药|能源|高息|红利)(?:股票|股|标的)|(?:值得关注|重点关注)的\s*\d+\s*只.{0,12}(?:股票|股|标的)|\b(?:retail\s+)?investors?\s+(?:are\s+)?(?:eyeing|watching|buying|loading\s+up\s+on)\s+\d+\s+(?:[a-z0-9-]+\s+){0,3}(?:stocks?|shares?|etfs?|names?|picks?)\b|\b\d+\s+(?:defense|ai|chip|tech|dividend|growth|value|penny|hot|cheap)\s+stocks?\s+(?:to\s+(?:buy|watch|own|hold)|investors?\s+are)\b|\b\d+\s+(?:[a-z-]+\s+){0,3}(?:stocks?|shares|etfs?|picks?|names?)\s+(?:(?:retail\s+)?investors?|traders?|wall\s+street|analysts?|you)\s+(?:are|is|should\s+be)\s+(?:watching|buying|selling|eyeing|loading\s+up\s+on|following)\b|\b(?:stocks?|shares|etfs?)\s+(?:retail\s+)?investors?\s+are\s+(?:watching|buying|eyeing)\b/iu,
  ],
  [
    'retail_tutorial_or_idea',
    /\bhow\s+i\s+trade\b|\btrading\s+idea\b|\btradingview\b|\boanda:\w+\b|\bby\s+[a-z0-9_.-]+\s*-\s*tradingview\b|我如何围绕|真实例子|实盘教学|交易教程|手把手教你/i,
  ],
  [
    'social_spam_link',
    /\bfacebook\b|\blinks?\s+to\s+full\s+story\b|\blink\s+in\s+comments?\b|\banc\s*24\/7\b|链接到评论部分|评论部分的完整故事|点击链接查看完整/i,
  ],
  [
    'routine_market_wrap',
    /\b(?:morning\s+brief|market\s+wrap|daily\s+brief|closing\s+bell|week\s+ahead|what\s+to\s+watch|things\s+to\s+know|weekly\s+roundup|in\s+focus|stock\s+market\s+today|what['’]?s\s+moving\s+markets|hodler['’]?s\s+digest|weekly\s+digest|daily\s+digest|tokenization[- ]briefing|mag\s*7\s+voices|voices\s+this\s+week|charting\s+the\s+global\s+economy|world\s+economy\s+latest)\b|\bkept\s+(?:[a-z]+\s+){0,3}investors?\s+(?:glued|hooked|busy|guessing|watching|on\s+edge)\b|\bin\s+(?:christmas|thanksgiving|holiday)\s+week\b|\(\s*live\s+coverage\s*\)|(?:本周|这周|过去一周)[，,：:\s]*(?:美股|A股|港股|欧股|标普|道指|纳指|恒指|沪指|三大指数).{0,24}(?:累涨|累跌|累计|涨|跌)|\b(?:stocks?|indexes?|indices|s&p\s*500|nasdaq|dow)\b.{0,24}\b(?:for\s+the\s+week|on\s+the\s+week|weekly\s+(?:gain|loss|advance|decline))\b|(?:今年|20\d{2}\s*年)是.{0,24}(?:最糟糕|最好|表现最佳|表现最差)的一年|\b(?:worst|best)\s+year\s+since\b|[《【[]?(?:全日|半日|午市|早市|收市|收盤|收盘|開市|开市)速[报報][》】\]]?|整[点點]回[顾顧]|午评|早评|收评|(?:整点|半点)回顾[:：\s]?|盘前必读|盘前概要|早报|晚报|今日股市[:：\s]?|绘制全球经济图[:：\s]?|世界经济最新动态[:：\s]?|[（(]现场报道[）)]|未来一周[:：]?|本周前瞻|下周前瞻|一周前瞻|[-—–]+\s*(?:是?什么在推动市场(?:发展)?|市场的动向)\s*$|推动市场走势的因素\s*$|让.{0,12}投资者(?:在.{0,16}期间)?保持关注|(?:圣诞节|感恩节|假期)(?:期间|这一周).{0,12}(?:保持关注|热点盘点|一周回顾)/i,
  ],
  [
    'routine_market_wrap',
    /(?:\bas\s+it\s+happened\b|正如所发生的那样)\s*(?:$|[)）|｜–—-])|滚动直播|现场直播/iu,
  ],
  // A label may follow the topic directly before a separator ("指数实时更新：").
  // Require a leading delimiter for trailing tags so product features remain eligible.
  [
    'routine_market_wrap',
    /(?:\blive\s+(?:updates|blog)\b|实时更新)\s*(?:[:：|｜–—]|-\s)|(?:^|[:：(（|｜–—-])\s*(?:live\s+(?:updates|blog)|实时更新)\s*(?:$|[)）])/iu,
  ],
  [
    'syndicated_retail_blog',
    /(?:^|[\s/])(?:www\.)?(?:tikr\.com\/blog\b|trefis\.com\/|barchart\.com\/story\/|stocktwits\.com\/news-articles\/)/i,
  ],
  [
    'market_review_or_look_ahead',
    /\b20\d{2}\s+(?:market|stock|macro|crypto|economic|equity|equities|bond|year(?:[- ]end)?)\s+(?:review|recap|roundup|wrap(?:-up)?|outlook)\b|\b(?:market|stock|macro|year(?:[- ]end)?)\s+(?:review|recap|roundup|wrap)\s+(?:for\s+|of\s+)?20\d{2}\b|^(?:the\s+)?look\s+ahead\s*:\s*(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b|\d{4}\b)|(?:20\d{2}\s*年|(?:A股|港股|美股)\s*20\d{2}\s*年)\s*(?:市场|股市|美股|港股|A股|宏观|加密|财经|年度)?\s*(?:大)?(?:回顾|盘点|总结|复盘)|^展望未来\s*[:：]\s*(?:20\d{2}\s*年|\d{1,2}\s*月)/iu,
  ],
  [
    'newsletter_or_digest',
    /\/(?:newsletters?|magazine)\/|\/earnings\/takeaways\/|\b\d+\s+key\s+takeaways\b|-key-takeaways-for-/i,
  ],
  [
    'editorial_bluster',
    /\bcredit\s+.{1,40}\s+for\s+defying\b|\binterest[- ]rate\s+bluster\b|\bscranton\s+times[- ]tribune\b/i,
  ],
  [
    'personal_finance_advice',
    /(?:我的(?:妻子|丈夫|老公|老婆|父母|孩子)|我(?:哥哥|姐姐|弟弟|妹妹|父亲|母亲|爸爸|妈妈)|我压力很大|谁是对的|该怎么办[？?]?$|(?:我|我们)?(?:该|能)做些?什么[？?]?$|改变你的(?:支付|赚钱|理财|借贷|存款|房贷)方式|影响你的(?:钱包|存款|房贷|信用卡))|\b(?:my\s+(?:wife|husband|partner|fianc[eé]e?|kids)\s+wants?\s+to\s+buy|who['’]?s\s+right\??|dear\s+(?:penny|moneyist)|the\s+moneyist|changes?\s+what\s+you\s+pay\s+and\s+earn(?:\s+on\s+money)?|what\s+(?:it|the\s+(?:fed|rate\s+hike|rate\s+cut))\s+means?\s+for\s+your\s+(?:wallet|savings|mortgage|money))\b/iu,
  ],
  [
    'valuation_pundit_commentary',
    /\b(?:still\s+)?looks?\s+(?:expensive|cheap|overvalued|undervalued|pricey|attractively\s+valued|(?:above|below)\s+fair\s+value)\b|\bnot\s+even\s+the\s+(?:worst|best)\b.{0,30}\bstocks?\b|(?:看起来|看上去|显得)(?:仍然|依然|还是|很|太)?(?:昂贵|便宜|高估|低估|偏贵|偏高|偏低|(?:高于|低于)公允价值)|(?:甚至)?不是最(?:糟糕|差|好)的.{0,12}股/i,
  ],
  [
    'unnamed_listicle_clickbait',
    /\b\d+\s+(?:[a-z]+\s+){0,3}(?:stocks?|giants?|companies|etfs?|picks?|names?|losers?|winners?)\b.{0,50}\b(?:1|one)\s+(?:of\s+them\s+)?(?:just\s+)?(?:jumped|surged|soared|plunged|dropped|fell|rose)\b|\d+\s*个[^，。]{1,20}(?:巨头|股票|公司|标的).{0,24}(?:其中\s*1\s*个|有\s*1\s*只)/i,
  ],
  [
    'year_in_review_roundup',
    /\b(?:(?:top|biggest|largest|best|worst|most[- ]read)\s+\d+\s+|\d+\s+(?:biggest|top|largest|best|worst|major|key|notable|most[- ]read)\s+|(?:biggest|top|most[- ]read)\s+)(?:[a-z0-9-]+\s+){0,2}(?:stories|moments|headlines|themes|trends|lessons|takeaways|surprises|events|developments)\s+(?:of|from|in)\s+20\d{2}\b|\b(?:20\d{2}\s+)?year[- ]in[- ]review\b|\b20\d{2}\s+in\s+review\b|\byear[- ]end\s+(?:review|roundup|recap)\b|20\d{2}\s*年.{0,24}(?:(?:\d+|十)\s*(?:个|大|条|件)\s*(?:最大|最重要|最热门|最受关注|最值得关注|最佳|最差)?\s*(?:财经|金融|科技|加密|市场)?\s*(?:故事|新闻|看点|时刻)|(?:最大|最重要|最热门|最受关注|最值得关注|最佳|最差).{0,12}(?:\d+|十)\s*(?:个|大|条|件).{0,10}(?:故事|新闻|事件|时刻|看点)|十大.{0,10}(?:故事|新闻|事件|时刻|看点))|(?:年终|年度)\s*(?:盘点|回顾|总结|精选|十大)/i,
  ],
  [
    'market_research_pr',
    /\b(?:global\s+market\s+report|global\s+strategic\s+business\s+report|market\s+research\s+report|industry\s+report)\b.{0,80}\b(?:20\d{2}(?:\s*[-–]\s*20\d{2})?|\bcagr\b|revenue)|\bcapitalize\s+on\b.{0,40}\bcagr\b|\bcagr\b.{0,40}\brevenue\s+by\s+20\d{2}\b|\bshare\s+in\s+(?:a|an)\s+.{0,30}\brevenue\s+surge\s+by\s+20\d{2}\b|全球战略业务报告|全球市场报告|市场研究报告|行业研究报告|到\s*20\d{2}\s*年.{0,40}分享.{0,24}(?:收入|营收|市场)|\b(?:research\s*and\s*markets|markets\s*and\s*markets|mordor\s+intelligence|grand\s+view\s+research|fortune\s+business\s+insights|technavio|precedence\s+research)\b/i,
  ],
  [
    'pundit_commentary',
    /(?:著名卖空者|知名空头|市场评论员).{0,12}(?:表示|称|警告|认为)|\b(?:famous|noted|prominent)\s+short[- ]seller\b|“先行指标中的先行指标”|\bleading\s+indicator\s+of\s+leading\s+indicators\b|(?:迈克·桑托利|Mike\s+Santoli|史蒂夫·里斯曼|Steve\s+Liesman|Jim\s+Cramer|吉姆·克拉默|Paul\s+Meeks|保罗·米克斯|Ed\s+Yardeni|Yardeni|Liz\s+Ann\s+Sonders)\s*(?:[（(][^）)]*[）)]\s*)?(?:[:：]|表示|说|称|认为|警告|\bsays\b)|\bSonders\s+Says\b|(?:利兹[·•・]?安[·•・]?)?桑德斯(?:表示|称|说).{0,50}(?:盈利增长|标准普尔|标普|指数基金|两只股票)|[:：]\s*[“"']?(?:太便宜了[，,]?\s*不容忽视|too\s+cheap\s+to\s+(?:ignore|pass\s+up))[”"']?\s*$|[:：]\s*[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2}\s*(?:表示|认为|称|说道)[，,].{0,80}(?:比\s*(?:20\d{2}\s*年|今年|去年)初|估值|投资者为每美元)|在谈到.{0,30}时(?:说道|表示)|\bon\s+(?:the\s+)?market\s+reaction\s+to\b|谈(?:市场对|美股对|华尔街对|股市对).{1,40}(?:的反应|表现|走势)|\bon\s+.{1,60}\s+and\s+what['’]?s\s+next\b|谈.{1,40}(?:以及下一步行动|及下一步)/iu,
  ],
  [
    'spokesperson_qa',
    /^(?:\[VIP[·•・][^\]]+\]\s*)?(?:商务部|外交部|国台办|发改委|国防部|证监会|央行)?(?:新闻)?发言人就[^\n:：]{1,120}答记者问\s*$/u,
  ],
  [
    'market_pundit_warning',
    /\b(?:flashing\s+warning\s+signs?|leading\s+indicator\s+of\s+leading\s+indicators)\b|先行指标中的先行指标|发出警告信号/i,
  ],
  [
    'speech_outlook_wrap',
    /\b(?:policy\s+outlook|discusses?\s+(?:policy\s+)?outlook)\b|(?:讨论|探讨|评估).{0,20}(?:政策前景|前景)/i,
  ],
  [
    'class_action_promo',
    /\bclaim\s+your\s+share\s+of\b|\blaw\s+firm\b.{0,64}\b(?:reminds?|deadline|invites?)\b.{0,80}\b(?:claims?|settlement|class[- ]action)\b|索取.{0,16}(?:的)?(?:份额|赔偿金|和解款)|(?:提醒投资者|律所|律师事务所).{0,24}(?:领取|申领|申请).{0,24}和解[金款]/i,
  ],
  [
    'sports_match_wrap',
    /(?:梅开二度|帽子戏法|绝杀|点球大战).{0,20}(?:击败|战胜|逼平)|(?:击败|战胜)(?:皇马|巴萨|皇家社会|曼联|曼城|阿森纳|利物浦|拜仁|国米|尤文).{0,16}(?:领先|晋级|夺冠)|\b(?:brace|hat[- ]trick)\s+(?:helps?|sinks?|leads?)\b/i,
  ],
  [
    'clickbait_commentary',
    /\b(?:is\s+(?:even\s+)?more\s+interesting|here['’]?s\s+what['’]?s\s+even\s+more\s+interesting)\b|的赌注(?:更|更加)?有趣|(?:更|更加)有趣[。.]?$/iu,
  ],
  [
    'historical_anecdote_or_column',
    /\b(?:warren\s+buffett|charlie\s+munger|benjamin\s+graham|peter\s+lynch|ray\s+dalio)\b.{0,48}\b(?:compared\s+.{1,40}\s+to|likened\s+.{1,40}\s+to|once\s+said|famously\s+said|investment\s+(?:lesson|wisdom|philosophy))\b|(?:(?:沃伦[·•・]?)?巴菲特|(?:查理[·•・]?)?芒格|彼得[·•・]?林奇|本杰明[·•・]?格雷厄姆|瑞[·•・]?达利欧).{0,32}(?:将.{1,20}(?:比作|与.{1,20}进行比较)|曾说|名言|投资智慧|投资启示)|\b(?:still\s+(?:rose|gained|climbed|rallied|outperformed|beat)|rose|gained|fell|dropped|surged|outperformed)\s+in\s+20(?:1\d|2[0-4])\b|\b20(?:1\d|2[0-4])\s*年(?:仍|依然|依旧|全年)?(?:上涨|大涨|下跌|大跌|走高|走低|跑赢)/iu,
  ],
  [
    'valuation_comparison_commentary',
    /\b(?:is\s+now\s+)?worth\s+(?:more|less)\s+than\b.{0,80}\b(?:with|at|on|despite)\s+(?:just\s+|only\s+)?\d+(?:\.\d+)?%\s+of\s+(?:its\s+|their\s+)?(?:revenues?|sales|earnings|profits?|market\s+cap)\b|\b(?:off\s+(?:its\s+)?high|from\s+a\s+record)\b.{0,30}\bat\s+\d+(?:\.\d+)?\s*(?:x|times)\s+(?:forward\s+|trailing\s+)?(?:\d{4}\s+)?(?:earnings|revenues?|sales|ebitda)\b|(?:市值|估值)(?:已|如今)?(?:超过|超越|高于|贵于).{0,30}(?:但|却|而)?(?:营收|收入|利润|净利润)(?:仅|只有|不足|占|仅为后者的).{0,16}\d+(?:\.\d+)?[%％]|(?:较历史新[高低]|较高位|逢低买入).{0,40}(?:市盈率|市销率)\s*\d+(?:\.\d+)?\s*倍/iu,
  ],
  [
    'judicial_guiding_cases',
    /(?:最高法|最高人民法院|最高检|最高人民检察院|司法部).{0,24}(?:发布|公布|印发).{0,16}(?:指导性案例|典型案例)/u,
  ],
  [
    'routine_delisting_risk_warning',
    /^(?!.*(?:终止上市|决定.{0,8}退市|强制退市(?:决定|生效)|进入退市整理期|将被摘牌|正式摘牌|已退市)).*(?:拉响.{0,12}退市.{0,6}[“"']?警报[”"']?|踏入.{0,8}退市风险预警|退市风险(?:提示|警示|预警)|提示退市风险)/u,
  ],
  [
    'macro_column_or_reaction_digest',
    /^(?:investors?|markets?|traders?)\s+react(?:s|ed)?\s+to\b|^(?:投资者|市场|交易员)对.{1,40}的反应\b/i,
  ],
  [
    'commodity_futures_wrap',
    /(?:国内)?商品期货(?:早盘|午盘|收盘|夜盘)|主力合约(?:涨|跌)(?:超|逾)/,
  ],
  [
    'unnamed_stock_clickbait',
    /\b(?:a|an|this)\s+(?:crypto|ai|tech|chip|quantum|ev|biotech|penny|meme)\s+stock\b|^(?:[^,，]{0,40}(?:after|following)\s+)?crypto\s+stock\s+(?:surges?|soars?|jumps?|plunges?|crashes?|rallies?)\b|(?:^|[，,])\s*加密货币股价(?:飙升|暴涨|大涨|暴跌|大跌)/i,
  ],
  [
    'scheduled_data_reminder',
    /^(?:\[VIP[·•・][^\]]+\]\s*)?(?:提醒|预告|日程提醒|数据预告|经济日历)\s*[:：]|^(?:\[VIP[·•・][^\]]+\]\s*)?(?:reminder|schedule|economic\s+calendar)\s*[:：]|(?:北京时间|美东时间|今晚|今夜|明日|明天|本周|下周|\d{1,2}[:：]\d{2})[^，。]{0,16}将(?:于[^，。]{0,12})?(?:公布|发布|出炉)|\b(?:due\s+(?:out\s+)?at\s+\d|scheduled\s+(?:for\s+release|to\s+be\s+released)\b)/iu,
  ],
  [
    'stock_comparison_editorial',
    /\b[A-Za-z0-9.&'-]{2,24}\s+vs\.?\s+[A-Za-z0-9.&'-]{2,24}\b.{0,80}\b(?:leads?\s+in\s+(?:valuation|growth|margins?)|has\s+the\s+edge|better\s+(?:buy|stock|pick|value)|most\s+upside|which\s+(?:[\w-]+\s+){0,3}stock)\b|(?:在估值和?.{0,20}方面领先|哪只.{0,12}股票?更具优势|谁更具(?:投资)?优势|更值得买入)/iu,
  ],
  [
    'editorial_product_impression',
    /\b(?:models?|features?|tools?|products?|updates?)\s+impress(?:es|ed)?\s+wall\s+street\b|(?:模型|产品|功能).{0,16}给华尔街留下(?:了)?深刻(?:的)?印象/i,
  ],
  [
    'holiday_human_interest',
    /(?:仍|依然|继续)?庆祝(?:圣诞节?|感恩节|复活节)|(?:圣诞节?|感恩节|复活节)由工匠|由工匠.{0,12}塑造|\bcelebrat(?:e[sd]?|ing)\s+(?:the\s+)?(?:christmas|thanksgiving|easter|hanukkah)\b|\b(?:christmas|thanksgiving|easter)\s+(?:celebrations?|traditions?|movies?|shopping|meals?|hours)\b|\bshaped\s+by\s+artisans\b|\bopen\s+on\s+(?:christmas|thanksgiving)\b/iu,
  ],
  [
    'retrospective_market_tally',
    /(?:^|[，,；;。！!\s])(?:年内|今年以来|全年)\s*(?:已有|累计|共)?\s*\d+\s*(?:股|家|只)(?:公司)?\s*(?:退市|摘牌|\bipo\b|上市)/iu,
  ],
];

// Syndicated retail stock-picker story URLs (e.g., Barchart commentary republished via Yahoo Finance RSS)
const SYNDICATED_RETAIL_STORY_URL_RE = /\bbarchart\.com\/story\/news\b/i;

// Syndicated PR-wire datelines and paid market-research SEO report promos (even when republished by Yahoo Finance)
const MARKET_RESEARCH_PR_RE = /\b(?:global\s+(?:market|strategic\s+business|industry)\s+report(?:\s+\d{4}(?:[-–]\d{4})?)?|market\s+(?:size|forecast|share)\s+report)\b|全球(?:战略业务|市场|行业)报告|\b(?:researchandmarkets(?:\.com)?|marketsandmarkets|grandviewresearch|mordorintelligence|technavio|reportlinker)\b|\(\s*(?:globe\s*newswire|pr\s*newswire|prnewswire|business\s*wire|accesswire|ein\s*presswire)\s*\)\s*(?:--|—|–)/i;

// Routine daily price recaps, session wraps, and pre/post-data wraps without concrete major catalyst (>=5% move, earnings, rate decision, etc.)
const ROUTINE_RECAP_RE = /(?:^|\n)(?:snapshot\b|快照[\s:：])|\b(?:leads?\s+wall\s+street\s+higher|leads?\s+stocks?\s+(?:higher|lower)|slips?\s+on\s+data|edges?\s+(?:up|down|higher|lower)|ticks?\s+(?:up|down|higher|lower)|drifts?\s+(?:up|down|higher|lower)|nudges?\s+(?:up|down)|closes?\s+(?:slightly\s+)?(?:higher|lower|mixed)|ends?\s+(?:slightly\s+)?(?:higher|lower|mixed)|opens?\s+(?:subdued|muted|flat|steady|mixed|slightly\s+(?:higher|lower))|stocks?\s+mixed|(?:asia|asian|europe|european|u\.?s\.?|global)\s+markets?\s+(?:diverge|mixed)|(?:exchange[- ]traded\s+funds?|etfs?)\s*,\s*(?:equity|stock)\s+futures\s+(?:higher|lower|up|down|rise|fall|mixed)|(?:shares?|stocks?|equit(?:y|ies)|markets?|futures?)\s+(?:may|might|set\s+to|poised\s+to|likely\s+to|expected\s+to)\s+open\s+(?:lower|higher|flat|mixed))\b|\bahead\s+of\s+(?:key\s+)?(?:u\.?s\.?\s+|us\s+)?(?:inflation|cpi|pce|ppi|jobs|payrolls?|nfp|gdp|pmi|fed|fomc|ecb|boj|boe|rate\s+decision|data|report)\b|\b(?:largely\s+steady|steady|flat|little\s+changed|hold\s+steady)\b.{0,30}\b(?:ahead\s+of|as\s+(?:traders|investors)\s+await)\b|\b(?:(?:traders?|investors?|markets?)\s+)?(?:look(?:ing)?\s+ahead\s+to|await(?:s|ing)?)\s+(?:the\s+)?(?:release\s+of\s+)?(?:key\s+)?(?:u\.?s\.?\s+|us\s+)?(?:inflation|cpi|pce|ppi|jobs|payrolls?|nfp|gdp|pmi|fed|fomc|ecb|boj|boe|rate\s+decision|data|gauge|report)\b|引领华尔街走高|美国股市大部分下跌|小幅收涨|小幅收跌|震荡收涨|震荡收跌|微涨|微跌|初步收涨|初步收跌|提前收盘|开盘(?:低迷|平淡|持平|涨跌互现|小幅走[高低])|(?:股市|股指|指数|股票|期指|期货)\s*(?:可能|料将?|有望|势将?|预计)?\s*(?:低开|高开|平开)|(?:本周|上周|本月)[，,]?\s*(?:标普|道指|纳指|纳斯达克|美股|三大股指|欧股|港股|恒指|沪指|A股).{0,40}(?:累涨|累跌|累计(?:上涨|下跌|涨|跌))|(?:港股|A股|沪深|美股|欧股|亚太股市|日股|韩股)(?:今日|全天|早盘|午盘)?(?:收盘|收评|午评|早盘|盘前)[：:，,]\s*(?:三大指数|恒生(?:科技)?指数|上证指数|深证成指|创业板指|科创50|沪指|深成指|道指|标普|纳指|欧股|日经|多数|集体|涨跌|高开|低开|微涨|微跌|收涨|收跌)|三大指数(?:集体)?(?:收涨|收跌|高开|低开|平开|涨跌互现)|(?:恒生(?:科技)?指数|上证指数|深证成指|创业板指|科创50|沪指|深成指)(?:全天|半日|早盘|午盘|收盘)?(?:收涨|收跌|收报|高开|低开)\s*\d|(?:亚洲|亚太|欧洲|欧美|全球)市场(?:出现)?(?:分化|分歧)|^(?:亚洲|亚太|欧洲|欧美|美股|港股|A股)市场(?:出现分歧|涨跌互现|涨跌不一)[:：]?|(?:交易员|投资者?|市场|华尔街)(?:等待|期待|静待|观望).{0,20}(?:通胀|数据|指标|CPI|PCE|PPI|非农|GDP|PMI|议息|利率决议)|(?:数据|通胀|CPI|PCE|PPI|非农|GDP|PMI|议息|利率决议)(?:数据)?(?:即将)?(?:公布|发布|出炉|揭晓)(?:之)?前|盘前交易基金和(?:股票|股指)期货(?:走高|走低|上涨|下跌|持平|涨跌互现)|(?:纽约|伦敦|欧市|亚太)尾盘[^。]{0,40}(?:现货黄金|现货白银|美元指数|彭博美元指数|离岸人民币|国债收益率|实际收益率|美债收益率)/i;

// Retrospective "Shares Rose Even As Profit Fell" commentary without concrete quarterly release or >=5% move
const RETROSPECTIVE_SHARE_MOVE_RE = /(?:尽管|虽然).{0,24}(?:利润|净利|营收|收入|盈利)(?:下降|下滑|下跌|减少|增长|上升).{0,24}(?:股价|股票)(?:仍|依然|还是)?(?:上涨|下跌|走高|走低|收涨|收跌)|\b(?:shares?|stocks?)\s+(?:rose|fell|climbed|dropped|slipped|gained|slid|rallied|sank)\s+(?:even\s+as|despite|while)\s+(?:profits?|earnings|revenues?|sales|net\s+income|margins?)\s+(?:fell|dropped|slipped|declined|rose|grew|shrank)\b/iu;
const CONCRETE_EARNINGS_PERIOD_RE = /\b(?:q[1-4]|fy\s*\d{2,4}|first[- ]quarter|second[- ]quarter|third[- ]quarter|fourth[- ]quarter)\b|[一二三四]季度|Q[1-4]|财报|同比/i;

// Routine 1-day operational equity-record-date / capital-reserve share conversion halts without material catalysts
const CONVERSION_OR_RECORD_DATE_CONTEXT_RE = /资本公积(?:金)?转增股本|权益分派|分红派息|股权登记日/i;
const MATERIAL_HALT_REASON_RE = /控制权|实控人|重组|并购|收购|退市|立案|调查|核查|异常波动|股价异动|要约/i;
const ROUTINE_ONE_DAY_OPERATIONAL_HALT_RE = /停牌\s*(?:一|1)\s*个?交易日/gi;

// Routine end-of-day / weekly index & constituent market-close wraps (not single-stock catalyst alerts)
const MULTI_TICKER_CLOSE_WRAP_RE = /成分股.{1,24}(?:收涨|收跌|涨|跌)|热门中概股里.{1,24}(?:初步)?(?:收涨|收跌)|本周[，,].{0,40}累[涨跌]|(?:指数|ETF).{0,24}(?:初步)?(?:收涨|收跌|涨|跌)\s*[0-4](?:\.\d+)?[%％].{0,40}本周(?:累计)?(?:上涨|下跌|累涨|累跌)/i;

// Minor regional central bank / non-market-moving personnel news
const MINOR_REGIONAL_PERSONNEL_RE = /\b(?:ukraine|argentina|nigeria|egypt|kenya|peru|chile|colombia|romania|hungary|poland|czech|iceland|pakistan|sri\s+lanka|zambia|ghana)\b.{0,80}\b(?:central\s+bank\s+(?:chief|governor|head|official)|acting\s+central\s+bank|replace\s+(?:likely\s+next\s+)?acting)\b/i;

// Routine individual-bank supervision/enforcement notices (Fed/OCC/FDIC) without systemic entity or >=$1B penalty
const ROUTINE_BANK_SUPERVISION_RE = /\b(?:enforcement\s+actions?|cease\s+and\s+desist|consent\s+orders?|written\s+agreements?|prohibition\s+orders?|removal\s+and\s+prohibition|civil\s+money\s+penalt(?:y|ies))\b|执法行动|书面协议|禁止令/i;

// Minor regional / small-economy central bank prefixes that must not match generic "央行" as a G5 central bank
const MINOR_REGIONAL_CB_RE = /(?:台湾|新西兰|澳大利亚|澳洲|加拿大|瑞士|瑞典|挪威|丹麦|冰岛|波兰|捷克|匈牙利|罗马尼亚|乌克兰|俄罗斯|土耳其|以色列|南非|尼日利亚|肯尼亚|埃及|巴西|墨西哥|智利|阿根廷|哥伦比亚|秘鲁|乌拉圭|韩国|新加坡|印度|印尼|印度尼西亚|泰国|菲律宾|马来西亚|越南|巴基斯坦|斯里兰卡)(?:联邦|储备|国家)?央行|\b(?:rbnz|rba|riksbank|norges\s+bank|danmarks\s+nationalbank|czech\s+national\s+bank|bank\s+of\s+(?:korea|canada|mexico|israel|thailand|poland|russia|taiwan|uruguay)|central\s+bank\s+of\s+(?:the\s+republic\s+of\s+)?china\s*\(taiwan\)|bangko\s+sentral)\b/gi;

// Regional economies / non-G5 central banks whose generic "央行/central bank" rate moves must not masquerade as G5 policy
const MINOR_REGION_CB_CONTEXT_RE = /(?:台湾|聚焦台湾|新西兰|澳大利亚|澳洲|加拿大|瑞士|瑞典|挪威|丹麦|冰岛|波兰|捷克|匈牙利|罗马尼亚|乌克兰|俄罗斯|土耳其|以色列|南非|尼日利亚|肯尼亚|埃及|巴西|墨西哥|智利|阿根廷|哥伦比亚|秘鲁|乌拉圭|韩国|新加坡|印度|印尼|印度尼西亚|泰国|菲律宾|马来西亚|越南|巴基斯坦|斯里兰卡)|\b(?:taiwan|focus\s+taiwan|philippines?|bangko\s+sentral|thailand|indonesia|malaysia|vietnam|south\s+korea|singapore|mas|new\s+zealand|australia|canada|switzerland|sweden|norway|denmark|iceland|poland|czech|hungary|romania|ukraine|russia|turkey|israel|south\s+africa|nigeria|kenya|egypt|brazil|mexico|chile|argentina|colombia|peru|uruguay|pakistan|sri\s+lanka|rbnz|rba|riksbank|norges\s+bank|banxico|bok|boc|bsp|cbc)\b/i;

const EXPLICIT_G5_CB_RE = /\b(?:fed|fomc|federal\s+reserve|ecb|european\s+central\s+bank|boj|bank\s+of\s+japan|pboc|boe|bank\s+of\s+england|powell|lagarde|ueda)\b|美联储|议息|点阵图|欧洲央行|欧央行|日本央行|日央行|中国央行|人民银行|英国央行|英央行|鲍威尔|拉加德|植田和男/i;
// Bare 金管局 can also mean Singapore's MAS, so only explicit HKMA names override regional context.
const EXPLICIT_HKMA_RE = /\b(?:hkma|hong\s+kong\s+monetary\s+authority)\b|香港(?:金管局|金融管理局)/i;
const CB_LIQUIDITY_FACILITY_RE = /\b(?:overnight\s+(?:liquidity\s+facilit(?:y|ies)|(?:lending|loans?)\s+to\s+banks?)|discount[-\s]window)\b|贴现窗|隔夜(?:贷款|向银行放贷|流动性(?:工具|便利))/i;
const CB_LIQUIDITY_STRESS_RE = /\b(?:record|emergency|outages?|(?:bank(?:ing)?|funding|liquidity)\s+stress|liquidity\s+(?:crisis|crunch|squeeze))\b|创(?:下)?(?:历史)?(?:新高|纪录)|紧急|中断|流动性(?:危机|紧张|压力)/i;

// Political jawboning / criticism / firing wishes directed at central bank officials over interest rates
const POLITICAL_CB_JAWBONING_RE = /(?:抨击|批评|炮轰|指责|施压|怒批).{0,24}(?:美联储|央行|鲍威尔|沃什).{0,24}(?:降息|加息|利率)|(?:称|抨击|炮轰).{0,16}(?:美联储|央行|鲍威尔|沃什).{0,24}(?:最大|最危险).{0,12}敌人|对(?:美联储|鲍威尔|沃什).{0,20}(?:感到)?失望|称降息(?:可能|或)?有助于|(?:在社交平台|Truth\s*Social|X上|推特上)[^。\n]{0,30}发帖(?:称)?[:：]?[^。\n]{0,40}(?:美联储|央行|鲍威尔|沃什)|(?:美联储|央行|鲍威尔|沃什)(?:才)?(?:是|就是)(?:我们|美国)?\s*[“"']?最大的(?:问题|障碍|麻烦)|(?:美联储|央行)(?:的)?(?:加息|降息|利率政策)很?[“"']?(?:荒谬|愚蠢|可笑|错误)|(?:特朗普|拜登|白宫|总统).{0,20}(?:美联储|央行|鲍威尔|沃什).{0,16}(?:加息|降息|利率).{0,20}(?:是.{0,16}(?:问题|错误|灾难|麻烦)|拖累|伤害)|(?:表示|称)(?:他|她)?.{0,6}[“"']?想[”"']?\s*(?:解雇|撤换|罢免).{0,24}(?:美联储|央行|鲍威尔|库克|理事|行长|主席)|\b(?:slams?|attacks?|criticizes?|blasts?|pressures?|disappointed\s+(?:with|in|by))\b.{0,40}\b(?:fed|federal\s+reserve|powell|warsh|central\s+bank)\b.{0,40}\b(?:rates?|cuts?|hikes?)\b|\b(?:says?|calls?)\s+(?:the\s+)?(?:fed|federal\s+reserve|powell|warsh|central\s+bank)\s+(?:is\s+)?(?:our\s+country['’]?s\s+|the\s+|america['’]?s\s+)?(?:biggest|most\s+dangerous|worst)(?:\s+and\s+most\s+dangerous)?\s+enemy\b|\b(?:truth\s*social|social\s+media|posts?\s+on\s+(?:truth\s*social|x|twitter))\b.{0,80}\b(?:fed|federal\s+reserve|powell|warsh|central\s+bank)\b.{0,60}\b(?:problem|ridiculous|absurd|foolish|wrong|mistake|rates?|hikes?|cuts?)\b|\b(?:fed|federal\s+reserve|powell|warsh|central\s+bank)\s+is\s+(?:our|america['’]?s|the\s+country['’]?s|the)\s+[‘'“"]?biggest\s+problem\b|\b(?:fed|federal\s+reserve)\s+rate\s+(?:hikes?|cuts?)\s+(?:are|is)\s+(?:ridiculous|absurd|foolish|a\s+mistake)\b|\b(?:trump|biden|white\s+house)\b.{0,30}\b(?:fed(?:'s|s)?|federal\s+reserve|powell|warsh)\b.{0,25}\b(?:rate\s+hikes?|rate\s+cuts?|rates?)\b.{0,25}\b(?:(?:is|are)\s+(?:a\s+)?(?:bigger\s+|huge\s+|major\s+)?problem|mistake|wrong|hurting)\b|\b(?:says?|said)\s+(?:he|she)['’]?d\s+[“"']?like[”"']?\s+to\s+(?:fire|oust|replace)\b.{0,40}\b(?:fed|federal\s+reserve|powell|cook|governor|chair)\b|\bwants?\s+to\s+fire\b.{0,40}\b(?:fed|powell|cook|governor|chair)\b/iu;

// Former central bank official commentary/predictions (not active policy decisions or current chair remarks)
const FORMER_CB_OFFICIAL_COMMENTARY_RE = /(?:前|卸任|退任)(?:美联储|联邦储备|欧洲央行|欧央行|日本央行|日央行|英国央行|英央行|中国央行|人民银行|央行)(?:官员|委员|理事|行长|副行长|主席|副主席)|\b(?:former|ex[- ]?)\s*(?:fed(?:eral\s+reserve)?|fomc|ecb|boj|bank\s+of\s+japan|pboc|boe|bank\s+of\s+england|central\s+bank)\s+(?:official|governor|chair(?:man)?|vice\s+chair|board\s+member|policymaker)\b/i;

// Implied-path macro commentary or pundit-attributed columns that are not concrete policy actions
const MACRO_COMMENTARY_SPECULATION_RE = /意味着.{0,24}(?:将|会)(?:逐步|继续|开始|放缓|暂停)?(?:加息|降息)|\bmeans\s+.{0,40}\bwill\s+(?:gradually\s+|continue\s+to\s+)?(?:hike|cut|raise|lower)\b|——\s*[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\s*$/u;

// Central-bank rate-move previews, conditional "may hike/cut" speculation, and editorial scenario forecasts
const CB_FORECAST_SPECULATION_RE = /\bmay\s+(?:hike|cut|raise|lower|hold\s+steady|keep\s+rates?|pause)\b|\b(?:is\s+)?poised\s+(?:for|to)\s+(?:its\s+|a\s+|an\s+)?(?:first|next|another|\d+|rate|hike|cut|raise|lower)\b|\bin\s+(?:a\s+)?(?:central|base|upside|downside)\s+scenario\b|\bto\s+(?:raise|cut|hike|lower)\s+rates?\s+in\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)\b|\bto\s+stick\s+with\s+quarterly\s+rate\s+(?:rises?|hikes?|cuts?)\s+for\s+now\b|(?:美联储|欧洲央行|欧央行|日本央行|日央行|英国央行|英央行|英格兰银行|中国央行|人民银行|央行).{0,24}(?:准备|酝酿|可能(?:在|于)[^，。]{0,20}|将在[一二三四五六七八九十\d]+月份?|将于[一二三四五六七八九十\d]+月份?).{0,20}(?:加息|降息|降准|保持稳定|按兵不动|暂停)|(?:在)?(?:中央|基准|乐观|悲观)情景下|暂时维持季度(?:加息|降息)/iu;

// Require a forward-looking cue on the meeting itself. Released minutes can discuss possible rate moves.
const CB_MEETING_PREVIEW_RE = /(?:会议(?:纪要|摘要)?|议息纪要)\s*(?:将|料将|预计|可能|或)[^。；]{0,24}(?:加息|降息|升息)[^。；]{0,12}(?:线索|暗示|信号)|\b(?:minutes|meeting)\s+(?:will|may|(?:is\s+|are\s+)?set\s+to|to)\b[^.;]{0,32}\b(?:clues?|hints?|signals?)\b[^.;]{0,48}\brate[- ](?:hikes?|cuts?)\b/iu;

// A record of members' support in published minutes would otherwise trigger the 支持…加息 advocacy rule.
const CB_MINUTES_SUPPORT_RE = /(?<=(?:会议纪要|会议摘要|议息纪要)(?:显示|表明|披露)[^。；;]{0,8}(?:委员|官员)们?)支持(?=(?:进一步|继续|再次)?(?:加息|降息))/gu;

const EDITORIAL_FORECAST_CONTENT_RE = /\b(?:monetary\s+policy\s+radar|read\s+the\s+[^.\n]{0,40}\bforecast\s+from)\b/i;

// Generic long-horizon macro opinion / sector commentary without concrete data release or policy action
const GENERIC_MACRO_OPINION_RE = /将持续到(?:总统选举|明年|年底|\d{4})|将无法在\s*\d{4}\s*年重回|或将持续至|但\s*\d{4}\s*年看起来(?:有所不同|不同)|押注出现了偏差|(?:中长期|长期|投资|产业|行业|板块)逻辑(?:进一步)?(?:强化|增强|凸显|重构|确立)|\b(?:slump|slowdown|weakness)\s+(?:to|will)\s+(?:persist|last|continue)\s+(?:until|through)\b|\bwill\s+fail\s+to\s+reclaim\b|\b\d{4}\s+looks\s+(?:very\s+)?different\b|\bbets?\s+go\s+awry\b/i;

// Syndicated quarterly fund investor-letter recaps (e.g. SGA / Insider Monkey on Yahoo Finance)
const INVESTOR_LETTER_RE = /\b(?:released|issued|published)\s+its\s+(?:first|second|third|fourth|q[1-4]|[1-4](?:st|nd|rd|th))[-\s]quarter\s+(?:20\d{2}\s+)?investor\s+letter\b|\bq[1-4]\s+20\d{2}\s+investor\s+letter\b|(?:发布|公布)了?.{0,16}(?:20\d{2}\s*年)?第?[一二三四1-4]季度致投资者信/i;

// Minor private / speculative corporate bond or asset-backed debt deals without mega-cap or >=$1B size
const MINOR_PRIVATE_DEAL_RE = /(?:考虑出售|拟出售|筹划出售|mulls?\s+selling|considers?\s+selling|weighs?\s+sale\s+of).{0,50}(?:资产支持债券|asset[- ]backed\s+(?:bonds?|securities|debt)|\babs\b|私募债|债券)/i;

// Sell-side bank strategists / pundits offering rate or macro commentary (not central-bank officials)
const SELL_SIDE_BANK_PUNDIT_RE = /(?:(?:摩根大通|高盛|花旗|美银|美国银行|摩根士丹利|大摩|小摩|巴克莱|瑞银|德意志银行|德银|汇丰|野村|富国银行|三菱日联)(?:\s*\([^)]*\))?\s*的\s*[^\s，。,:：]{1,32}(?:\s*\([^)]*\))?\s*(?:表示|称|说|认为|预计|预测|指出)|\b(?:says|per|according\s+to)\s+(?:j\.?p\.?\s*morgan|jpmorgan|goldman(?:\s+sachs)?|morgan\s+stanley|bank\s+of\s+america|bofa|citigroup|citi|barclays|ubs|deutsche\s+bank|hsbc|nomura|wells\s+fargo|mufg)(?:['’]s)?\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\b)/iu;

const SELL_SIDE_BANK_RE = /\b(?:mufg|mitsubishi\s+ufj|goldman(?:\s+sachs)?|j\.?p\.?\s*morgan|morgan\s+stanley|bank\s+of\s+america|bofa|citigroup|citi|barclays|ubs|deutsche\s+bank|hsbc|nomura|wells\s+fargo|rbc|td\s+securities|bnp\s+paribas|socgen|societe\s+generale|ing|jefferies|evercore|piper\s+sandler|macquarie|standard\s+chartered|credit\s+agricole|scotiabank|rabobank|commerzbank)\b|三菱日联(?:金融集团)?|高盛|摩根大通|摩根士丹利|大摩|小摩|美银|美国银行|花旗|巴克莱|瑞银|德意志银行|德银|汇丰|野村|富国银行|法国巴黎银行|法巴|法国兴业银行|法兴/i;

// Require a bank, research role and attribution in one clause. Allow periods
// in desk abbreviations (U.S.) and name initials without crossing sentences.
const BANK_RESEARCH_ROLE_RE = /策略师|分析师|经济学家|研究员|研究主管|宏观主管|\b(?:strategist|analyst|economist|researcher)\b/iu;
const BANK_QUOTE_CUE_RE = /[:：]|表示|称|说|认为|指出|警告|预计|预测|\b(?:says|said|sees|views|warns|expects)\b/iu;
const SELL_SIDE_BANK_WIRE_QUOTE_RE = new RegExp(
  String.raw`(?:${SELL_SIDE_BANK_RE.source})(?:[\p{L}\d\s&'’-]|\b[a-z]\.){0,40}?(?:${BANK_RESEARCH_ROLE_RE.source})`
  + String.raw`(?:[\p{L}\p{M}\s·'’-]|\b[a-z]\.){0,40}?(?:${BANK_QUOTE_CUE_RE.source})`,
  'iu',
);

// Sell-side banks / brokerages issuing multi-year yield, rate-path, or index forecasts (not central-bank officials)
const BANK_MACRO_TARGET_RE = /\b(?:yields?|rates?|treasur(?:y|ies)|s&p|nasdaq|dow|inflation|gdp|cpi|pce|gold|oil|rate\s+cuts?|rate\s+hikes?)\b|收益率|利率|降息|加息|通胀|美债|国债|股指|标普|纳指|黄金|原油/i;
const BANK_MACRO_FORECAST_RE = new RegExp(
  `(?:${SELL_SIDE_BANK_RE.source}).{0,40}(?:\\b(?:sees?|predicts?|projects?|expects?|forecasts?)\\b|预计|预测|展望|预期).{0,60}(?:${BANK_MACRO_TARGET_RE.source})`,
  'iu',
);

// Rate-bet / rate-odds / rate-expectation speculation phrases that must not masquerade as central bank actions
const RATE_SPECULATION_PHRASE_RE = /(?:进一步)?(?:加息|降息|降准|升息)(?:预期|押注|前景|担忧|忧虑|概率|几率|可能性)|押注(?:美联储|央行|欧央行|日央行|英国央行)?(?:进一步)?(?:加息|降息|降准|按兵不动)|停止加息|\b(?:expected\s+(?:interest\s+)?rate\s+(?:hike|cut)|(?:interest\s+)?rate[- ]?(?:hike|cut|hold|pause)\s+(?:odds|bets?|wagers?|expectations?|speculation|fears?|worries?|concerns?)|fed\s+(?:rate[- ]?(?:hike|cut|hold|pause)\s+)?(?:odds|bets?|wagers?)|(?:bets?|betting|wagers?|wagering|odds)\s+(?:on|of|for)\s+(?:a\s+|further\s+|more\s+)?(?:(?:fed|fomc|ecb|boj|pboc|boe)\s+)?(?:interest\s+)?rate\s+(?:hikes?|cuts?|holds?|pauses?))\b/i;

// Pre-report/pre-earnings pundit expectations & multi-year analyst projections that must not trigger push alerts.
const PRE_REPORT_PREVIEW_RE = /\b(?:must|needs?\s+to|has\s+to)\s+(?:show|prove|demonstrate|convince|deliver)\b|(?:报告|财报|业绩)\s*(?:必须|需要|亟需)\s*(?:显示|证明|交出|体现)|\b(?:sees?|expects?|projects?|forecasts?)\b.{0,50}\bby\s+20(?:2[89]|3\d|4\d)\b|到\s*20(?:2[89]|3\d|4\d)\s*年[^\n。；;]{0,28}(?:将达到|有望达到|预计|将达|收入|营收)|(?:明年|next\s+year).{0,20}(?:再?涨|涨价|降价|rises?|falls?|jumps?|drops?)\s*\d+(?:\.\d+)?[%％]/iu;

// Speculation, analyst target revisions, previews, jawboning, and trader positioning that must not trigger push alerts
const PUSH_SPECULATION_RE = /\b(?:might|maybe|may\s+(?:soon|not|be|open|close|hike|cut|raise|lower|pause|hold|keep|need|have\s+to|seize)|may\s+not\s+be|likely\s+to\s+(?:pause|hold|keep|cut|lower|raise|hike|skip|delay|resume|extend|end|slow)|rumou?rs?|reportedly|said\s+to|in\s+talks|predictions?|forecasts?\s+for|preview|expected\s+to|expected\s+(?:interest\s+)?rate\s+(?:hike|cut)|expects?\s+(?:revenue|earnings|sales|margin|profit|growth|margins?)(?:\s+(?:growth|margins?))?\s+to\s+(?:remain|stay|continue|be)|policy\s+outlook|business\s+inflation\s+expectations|price\s+target|worried|urges?|calls\s+for|threatens?\s+to|argues?|support\s+for\s+(?:rate\s+(?:cuts?|hikes?)|(?:a\s+)?(?:cut|hike|easing|tightening))\b|what's\s+next|investors?\s+should|looks?\s+to\s+replace|hopes?\s+(?:to|for)|seeks?\s+to|wants?\s+to|aims?\s+to|proposes?|eyes\s+(?:\$?\d|an?\s+|up\s+to\b)|should\s+(?:cut|lower|raise|hike)\s+(?:interest\s+)?rates?|if\s+(?:the\s+)?fed|now\s+.{1,40}\bare\s+planning|flashing\s+(?:a\s+|an\s+)?(?:rare|bullish|bearish|historic|classic|golden|death)?\s*(?:warning|signal|pattern|indicator)|flashes?\s+(?:a\s+)?(?:rare|bullish|bearish)\s+signal|ahead\s+of\s+(?:a\s+)?\d+(?:\.\d+)?%\s+(?:[a-z]+\s+){0,2}(?:rally|surge|jump|gain|drop|fall|crash)|if\s+there['’]?s\s+a\s+decline|is\s+set\s+to\s+report\s+earnings|ahead\s+of\s+earnings|deal\s+speculation|(?:in|under)\s+(?:a|the)\s+(?:central|base|baseline|upside|downside)\s+scenario|(?:baseline|base|bull|bear)\s+scenario|would\s+have\s+(?:missed|beaten|fallen|risen|dropped|exceeded)|will\s+ultimately\s+exceed|(?:shares?|stocks?|equit(?:y|ies)|markets?|futures?)\s+(?:may|set\s+to|poised\s+to|likely\s+to)\s+open\s+(?:lower|higher|flat|mixed)|(?:rate\s+)?(?:hike|cut)\s+(?:odds|chances?|probability|probabilities)|(?:odds|chances?|probability)\s+(?:of|for)\s+(?:a\s+)?(?:fed|ecb|boj|boe)?\s*(?:rate\s+)?(?:hike|cut))\b|\b(?:markets?|investors?|analysts?|economists?|wall\s+street)\s+(?:expect(?:s|ing)?|forecast(?:s|ing)?|predict(?:s|ing)?|see(?:s|ing)?|anticipate(?:s|ing)?)\s+(?:the\s+)?(?:fed|fomc|federal\s+reserve|ecb|boj|boe|pboc|central\s+bank)\s+(?:to\s+)?(?:hike|raise|cut|lower|hold|keep|pause)\b|\bcan\s+(?:plunge|crash|drop|fall|tumble|sink|surge|soar|jump|rally|skyrocket|double|triple)\b|\b(?:fed|fomc|ecb|boj|pboc|boe|bank\s+of\s+england)\s+to\s+(?:raise|hike|cut)\s+rates?\s+in\s+(?:january|february|march|april|may|june|july|august|september|october|november|december|q[1-4]|20\d\d)\b|\b(?:hike|cut)\s+(?:rates?\s+)?(?:by\s+)?\d+\s*(?:bps|basis\s+points?)\s+or\s+hold\s+steady\b|\b(?:sees?|expects?|forecasts?)\s+\d+\s+more\s+(?:rate\s+)?(?:hikes?|cuts?)\s+coming\b|\b(?:expects?|projects?|forecasts?|sees?)\s+(?:\$?\d+(?:\.\d+)?\s*(?:trillion|tn|t|billion|bn|b|million|mn|m)\s+(?:in\s+)?20\d{2}\s+(?:revenues?|sales|profit|earnings)|20\d{2}\s+(?:revenues?|sales|profit|earnings)\s+of\s+\$?\d+(?:\.\d+)?\s*(?:trillion|tn|t|billion|bn|b|million|mn|m))\b(?![^\n]*(?:\braises?\b|\bcuts?\b|\blowers?\b|\bbeats?\b|\bmiss(?:es)?\b|\bguidance\b|\boutlook\b|上调|下调|超预期|低于预期|不及预期))|\b(?:thinks?|believes?|argues?)\s+.{0,40}\b(?:stock|shares?)\s+(?:will|could|can)\s+(?:rise|jump|surge|rally|gain|climb|drop|fall)\s+\d+(?:\.\d+)?%|\b(?:goldman\s+sachs|morgan\s+stanley|jpmorgan|citigroup|bofa|ubs|barclays|nomura)\s+(?:sees?|expects?|predicts?|projects?|forecasts?)\b.{0,45}\b20(?:2[7-9]|3\d|4\d)\b|\b(?:raises?|boosts?|increases?|cuts?|lowers?|trims?|slashes?|prices?\s+in)\s+(?:the\s+)?(?:odds|chances?|probability|likelihood)\s+(?:of|for)\s+(?:another\s+)?(?:[a-z]+\s+){0,3}(?:interest\s+)?rate\s+(?:hike|cut|hold|pause)\b|\b(?:rate[- ]?(?:hike|cut)|fed)\s+(?:odds|chances?|probabilities?)\b|\b(?:fed|fomc|ecb|boj|boe|pboc)\s+likely\s+(?:hikes?|cuts?|raises?|lowers?|pauses?|holds?|holds?\s+all\s+(?:the\s+)?cards)\b|\bwould\s+(?:lose|win|spark|trigger|set\s+off|hurt|harm|cost|backfire)\b|\bper\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b|\b(?:famed|famous|noted|veteran|prominent)\s+(?:short[- ]seller|strategist|commentator|pundit|economist|investor)\b|\beconomist\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\s+(?:says?|said|warns?|warned)\b|\bformer\s+(?:cea|nec|fed|federal\s+reserve|treasury|white\s+house|ecb|boj|boe|pboc|imf)\s+(?:chair(?:man|woman)?|chief|head|president|governor|secretary|director|official|economist)\b|\b(?:short[- ]seller|strategist|commentator|pundit)\s+(?:says|warns)\b|\b(?:strategists?|economists?|analysts?)\s+(?:recommend|advise|urge|suggest|bet|wager|predict|forecast|project|see|expect|warn|say)s?\b|\b(?:recommend|advise|urge)s?\s+(?:investors?|clients?|traders?)\s+to\s+(?:bet|buy|sell|position|fade|hedge|wager)\b|\bgoing\s+to\s+be\s+(?:bad|good)\s+news\s+if\b|\b(?:sees?|predicts?|projects?|expects?|forecasts?)\s+(?:an?\s+)?\d+(?:\.\d+)?%\s+(?:upside|downside|gain|drop|fall|decline|rally|jump|surge|pullback|correction)\b|\b(?:hours|days)\s+before\s+earnings\b|\breports?\s+earnings\s+(?:today|tonight|after\s+the\s+bell|before\s+the\s+bell|after\s+hours)\b|\btraders?\s+(?:brace|prepare|bet(?:ting)?|pric(?:e|ing)\s+in|wager(?:ing)?)\s+(?:for|on)\b|\b(?:sees?|expects?|projects?|forecasts?)\b.{0,50}\bby\s+20(?:2[89]|3\d|4\d)\b|(?:cuts?|lowers?|raises?|hikes?|trims?|boosts?|maintains?|reiterates?)\s+(?:[a-z0-9'.&-]+\s+){0,4}(?:price\s+)?targets?\b|options?\s+(?:pricing|imply|implied)\s+(?:a\s+)?\d+(?:\.\d+)?%\s+move|\b(?:next\s+year['’]?s?|20(?:2[7-9]|3\d))\s+(?:gdp|cpi|ppi|pce|inflation)\s+(?:growth\s+)?(?:around|about|roughly|near|seen\s+at|projected\s+at)\b|\bpreceded\s+(?:a\s+|an\s+)?(?:\d+(?:\.\d+)?%\s+)?(?:[a-z]+\s+){0,2}(?:rally|surge|jump|drop|crash|selloff|rout|gain|decline)\b|(?:大型?银行|主要银行|华尔街大行|big\s+banks?|major\s+banks?|wall\s+street\s+banks?).{0,32}(?:相差|分歧|观点不一|\bbps\s+apart\b|\bdiffer\b|\bdivided\b).{0,24}(?:\d+\s*(?:个?基点|bps)|利率|rate)|(?:美联储|欧洲央行|欧央行|日本央行|日央行|英国央行|英央行)\s*(?:预计|料将|预期)(?:将|会|于)?\s*(?:[一二三四五六七八九十\d]+月(?:份)?|明年|今年|本季度|下季度)?\s*(?:加息|降息|降准|升息|按兵不动|维持利率)|(?:市场|投资者|分析师|经济学家|华尔街|机构|普遍|多数)\s*(?:预计|预期|料|认为).{0,24}(?:美联储|欧洲央行|欧央行|日本央行|日央行|英国央行|英央行|央行).{0,24}(?:加息|降息|降准|升息|按兵不动|维持利率)|或将|据传|据称|传闻|有望|预测|料将|可能还不够|可能不会|可能在.{0,16}(?:下次会议|下月|本月|今年|明年|近期|未来|进一步)?(?:暂停|停止|维持|降息|加息|降准|按兵不动)|(?:美联储|欧洲央行|欧央行|日本央行|日央行|英国央行|英央行|中国央行|人民银行|央行)可能会.{0,24}(?:加息|降息|降准|暂停|按兵不动|推迟|重启)|可能会(?:错过|低于|高于|不及|发生什么)|可能会?(?:上涨|下跌|大涨|大跌|暴涨|暴跌|飙升|飙涨|重挫|跳水|腰斩|回调|翻倍)|可能会|可能(?:就是|是|需要|低开|高开)|(?:股市|股指|指数|股票|期指|期货)\s*(?:可能|料将?|有望|势将?|预计)?\s*(?:低开|高开|平开)|最终将超过|预计还会有.{0,10}(?:加息|降息)|预计\s*20\d{2}\s*年(?:度)?(?:收入|营收|销售额?|净利润?|利润)为?\s*\d+(?:\.\d+)?\s*(?:万?亿|百万|千万)?\s*(?:美元|港元|港币|元|欧元|英镑)?(?![^\n]*(?:上调|下调|超预期|低于预期|不及预期|指引|展望|\braises?\b|\bcuts?\b|\blowers?\b|\bbeats?\b|\bmiss(?:es)?\b|\bguidance\b|\boutlook\b))|(?:高盛|摩根士丹利|大摩|摩根大通|小摩|花旗|美银|瑞银|巴克莱|野村|汇丰|德银)(?:预计|预测|预期).{0,32}20(?:2[7-9]|3\d|4\d)\s*年|正计划|正在计划|发出(?:警告|罕见|看涨|看跌|历史性)信号|(?:发出|释放)(?:罕见|看涨|看跌|反转)?信号|在.{0,12}(?:上涨|下跌|涨幅|跌幅)\s*\d+(?:\.\d+)?[%％]\s*之前|政策前景|(?:中央|基准|核心|乐观|悲观|中性)情[形景]下?|将于.{0,8}(?:月(?:份)?|季度)(?:加息|降息)|(?:加息|降息)\s*\d+\s*个?基点或保持稳定|(?:明年|明后年|下年|20(?:2[7-9]|3\d)年?)\s*(?:我国|中国|美国|全球|欧元区|日本)?\s*(?:GDP|CPI|PPI|PCE|通胀|经济)?(?:增速|增长|涨幅)?(?:约为|约|料|预计|有望|将达|在)|商业通胀预期|掌握(?:着)?(?:所有|全部)牌|会在.{0,24}(?:输掉|引发|触发|导致|失去)|(?:加息|降息|升息)预期|(?:加息|降息|紧缩|宽松)周期(?:接近尾声|见顶|结束)|(?:加大|提高|增加|提升|推升|下调|降低|削减).{0,24}(?:加息|降息|降准|升息).{0,12}(?:可能性|概率|几率|预期)|(?:加息|降息|降准|升息)(?:的)?(?:可能性|概率|几率)(?:小幅|略微|大幅|明显|再次)?(?:上升|升高|升温|提高|加大|增加|下降|降温|减弱|走高|走低|回落)|(?:预计|料将|预计将|预计于).{0,16}(?:停止|暂停)(?:加息|降息|降准|升息)|预计.{0,24}(?:收入|营收|盈利|利润|增长)(?:增长)?(?:将|会)?(?:保持|维持|继续)|如果.{0,24}(?:下降|上升|放缓|恶化)|(?:著名|知名|资深)(?:卖空者|空头|策略师|经济学家|评论员)(?:表示|称|警告)|(?:策略师|分析师|经济学家|基金经理|投行(?:人士|策略师|分析师)?)\s*(?:建议|呼吁|敦促|押注|预期|预计|预测|料将?|认为|称)|建议(?:投资者|客户|市场)(?:押注|买入|卖出|做多|做空|配置|减持|增持|获利了结|布局|逢低|避险)|(?:(?:前|原)(?:CEA|白宫经济顾问委员会|美联储|央行|财政部|财长)|(?:CEA|美联储|央行)前(?:主席|行长|副主席|理事|官员|经济学家))|(?:如果.{0,24}那?将(?:是|成为)(?:坏消息|好消息|利空|利好))|(?:预计|认为|相信|看好).{0,36}(?:将|会)?(?:令|使|推动|带动|助力)?.{0,24}(?:股价|股票|标普|纳指|指数)?(?:将|会)?(?:上涨|下跌|涨幅|跌幅|飙升|暴跌|走高|走低|回调)\s*\d+(?:\.\d+)?[%％]|前瞻|目标价|值得关注|敦促|要求(?:降息|加息)|的理由|(?:加息|降息|宽松|紧缩).{0,8}的支持|担心|希望|呼吁|寻求|提议|在财报(?:发布|公布)前|(?:将于|定于|拟于).{0,12}(?:盘后|盘前|今日|今晚|明晨|明日|本周).{0,10}(?:公布|发布)(?:财报|业绩)|(?:应|应该|应当)(?:下调|降低|上调|提高)(?:基准)?利率|应(?:降息|加息)|如果(?:美联储|央行|欧央行|日央行)|交易员(?:准备|押注|预期|加大押注)[^\n，。]{0,16}(?:加息|降息|升息|降准)|(?:预计|预测|展望|预期).{0,10}到?\s*20(?:2[89]|3\d|4\d)\s*年|将.{1,20}(?:目标价?|评级)(?:下调|上调|削减|调降|调升)|(?:下调|上调|削减|调降|调升|维持|重申).{0,16}(?:目标价?|评级)|(?:期权价格|隐含波动).{0,16}(?:波动|幅度)|(?:暗示|支持|呼吁).{0,16}(?:加息|降息)|(?:加息|降息)将对|考虑出售|交易猜测|并购猜测|基准情形下.{0,24}约为|明年.{0,12}(?:GDP|经济)增速约为|\bbaseline\s+scenario\b.{0,40}\bgdp\s+growth\b|[?？]/iu;

// Retail stock-picker and crypto chart-pundit domains that must never trigger high-signal push alerts
const RETAIL_PUNDIT_PUSH_BLOCK_RE = /\b(?:motley[\s.-]*fool|fool\.com|247wallst\.com|24\s*\/\s*7\s*wall\s*st|investorplace\.com|tipranks\.com|zacks\.com|beincrypto\.com)\b/i;

// A fiscal forecast can span several years and clauses. Match the projected balance or debt
// without requiring the final target year to appear immediately after the forecast verb.
const FISCAL_PROJECTION_RE = /(?:财政部|政府|预算办公室|预算局)\s*(?:预计|预估|预测)[^。！？]{0,60}(?:赤字|盈余|债务)|\b(?:finance\s+ministry|ministry\s+of\s+finance|treasury|government|cbo|budget\s+(?:office|agency))\s+(?:projects?|forecasts?|expects?|sees?)\b.{0,80}\b(?:deficits?|surplus(?:es)?|debt)\b/i;

// Third-party broker/analyst revenue & valuation projections and retail blog cheerleading commentary
const ANALYST_SALES_PROJECTION_RE = /\bthat['’]?s\s+(?:great|good|bad|terrible|big|huge)\s+news\s+for\b|这对.{1,30}来说是(?:个)?(?:好消息|坏消息|重大利好|重大利空)|\b(?:sees?|projects?|estimates?|forecasts?|predicts?)\s+[A-Z][a-zA-Z0-9'.&-]+(?:['’]s)?\s+.{0,48}\b(?:sales|revenues?|profits?|earnings|shipments|deliveries|market\s+cap|valuation)\s+(?:going\s+to|reaching|hitting|climbing\s+to|growing\s+to|surpassing|topping)\b|\b(?:truist|goldman(?:\s+sachs)?|morgan\s+stanley|jpmorgan|jp\s+morgan|bank\s+of\s+america|bofa|citigroup|citi|barclays|ubs|deutsche\s+bank|jefferies|wedbush|bernstein|piper\s+sandler|evercore|needham|oppenheimer|stifel|mizuho|keybanc|td\s+cowen|wolfe|baird|raymond\s+james|loop\s+capital|rosenblatt|cantor|hsbc|nomura|macquarie|wells\s+fargo|rbc|analysts?|brokers?|research\s+firms?)\b.{0,24}\b(?:sees?|projects?|estimates?|forecasts?|expects?|predicts?|models?)\b.{0,48}\b(?:sales|revenues?|profits?|earnings|deliveries|shipments|market\s+cap|valuation|going\s+to|reaching|hitting)\b|(?:truist|高盛|摩根士丹利|大摩|小摩|摩根大通|美银|花旗|巴克莱|瑞银|德银|杰富瑞|韦德布什|投行|券商|分析师).{0,16}(?:预计|预期|预测|估计|看好|测算).{0,48}(?:销售额|营收|收入|销量|出货量|利润|净利|市值|估值|将达到|有望达到|增至)/iu;

// Direct leader/official trade/export-policy quote exemption for "could" (e.g., Xi says Trump told him US could export more chips, or concrete dated/% tariff threat)
const DIRECT_LEADER_COULD_POLICY_RE = /(?:says\s+.{0,40}\s+told\s+him.{0,40}\bcould\s+(?:export|lift|cut|impose)|told\s+.{0,30}\bcould\s+export|\b(?:trump|biden|white\s+house|treasury|ustr|commerce\s+department|president)\s+could\s+(?:hike|raise|impose|slap|cut|lift|ban|restrict)\s+(?:[\w-]+\s+){0,6}(?:tariffs?|duties|sanctions?|export\s+controls?)\b.{0,60}(?:\d+(?:\.\d+)?%|jan\.?|feb\.?|mar\.?|apr\.?|may|jun\.?|jul\.?|aug\.?|sep\.?|oct\.?|nov\.?|dec\.?|\b20\d{2}\b))/i;

// An unqualified blacklist can be a routine consumer or industry notice.
function mentionsOfficialList(text: string): boolean {
  return /实体清单|(?:涉军企业|中国军事企业|制裁|1260H)\s*["'”’」』]?\s*(?:黑?名单|清单)/i.test(text)
    || /\b(?:entity\s+list|unreliable\s+entities\s+list|military\s+compan(?:y|ies)["'”’]?\s+list|section\s+1260h|1260h\s+list|sanctions?\s+(?:blacklist|list)|(?:military|trade|export)\s+blacklist)\b/i.test(text)
    || (/\bblacklist\b|黑名单/i.test(text)
      && /\b(?:pentagon|(?:defense|commerce|treasury)\s+department|ofac)\b|五角大楼|国防部|商务部|财政部/i.test(text));
}

// "Adds to pressure" has no object being listed. Passive "added to" is a valid change.
const LIST_CHANGE_RE = /移出|移除|列入|纳入|剔除|加入|增列|\b(?:remov(?:e[sd]?|ing)|add(?:s|ing)?(?!\s+to\b)|added|plac(?:e[sd]?|ing)|delist(?:s|ed|ing)?|designat(?:e[sd]?|ing))\b/i;
const UNCONFIRMED_LIST_RE = /^传(?:美|中|欧|英|日|俄|:)|考虑|拟将|拟把|计划将|可能|否认|尚未|并未|未将|未被|不会|\b(?:(?:weigh|consider|mull)(?:s|ing)?|may\s+(?:be|add|remove|place|delist|designate)|plans?\s+to|denies|not)\b/i;

// Syndicated retail stock-picker / op-ed blogs that must never trigger push alerts
const SYNDICATED_RETAIL_BLOG_PUSH_RE =
  /\b(?:motley\s+fool|24\/?7\s*wall\s*st\.?|fool\.com|247wallst\.com|stocktwits(?:\.com)?)\b|(?:https?:\/\/)?(?:www\.)?(?:fool\.com|247wallst\.com|stocktwits\.com)\//i;

// Routine stock-move wraps pairing share movement with a qualitative profit/revenue aside (no concrete figures or >=5% move)
const ROUTINE_EARNINGS_MOVE_WRAP_RE =
  /\bshares?\s+(?:rose|rise|fell|fall|gained|gain|slipped|slip|jumped|jump|dropped|drop|climbed|climb|edged)\b.{0,40}\b(?:even\s+as|despite|amid|while|as)\b.{0,30}\b(?:profits?|earnings|revenues?|sales)\b|(?:尽管|虽然).{0,20}(?:利润|净利|营收|业绩|盈利)(?:下降|下滑|承压|增长|上涨).{0,30}(?:股价|股票)(?:仍)?(?:上涨|下跌|走高|走低|收涨|收跌)/i;
const CONCRETE_EARNINGS_MARKER_RE =
  /\b(?:reports?|reported|beats?|miss(?:es)?|guidance|outlook|q[1-4]|fy\d{2,4}|\beps\b|y\/y|yoy|q\/q)\b|财报|业绩预告|业绩快报|指引|同比|环比|超预期|超出预期|不及预期|低于预期|\d+(?:\.\d+)?\s*(?:%|％|亿|million|billion|bn|mn)|\$\d/i;

// Non-financial local administrative enforcement (e.g. postal/sanitation bureaus against unnamed entities)
const FINANCIAL_OR_MARKET_REGULATOR_RE =
  /\b(?:sec|fda|doj|ftc|cftc|finra)\b|证监会|证监局|上交所|深交所|北交所|港交所|交易所|金融监管|银保监|央行|人民银行|市场监管总局|反垄断|药监局|国家发改委|商务部|财政部|工信部|网信办/i;
const NON_MARKET_ENFORCEMENT_AGENCY_RE =
  /(?:邮政|文旅|卫健|城管|交警|消防|环保|水务|住建|教育|农业|林业|气象|地震|民政|体育|广电|新闻出版|版权|海事|边检)(?:管理(?:局|部门)|局|委|厅|部门)/;
const UNNAMED_LOCAL_ENFORCEMENT_TARGET_RE =
  /涉事.{0,8}(?:企业|公司|机构|人员|商家|网点|门店|快递|平台)/;
const LISTED_INVESTIGATION_SUBJECT_RE =
  /(?:\*?ST[^\s，。：:]{1,8}|上市公司|\b\d{6}\b|\d{4,5}\.HK|[A-Z]{2,5}\.(?:US|SH|SZ|HK))/;

// Undecided / non-committal policy or bill-signing headlines (no concrete action taken yet)
const UNDECIDED_POLICY_RE = /\b(?:leaves?\s+open\s+whether|we['’]?ll\s+see|unclear\s+whether|undecided\s+(?:on\s+)?whether)\b|是否(?:会)?(?:签署|批准|实施|出台|通过|加征).{0,24}(?:尚未确定|尚未决定|仍未确定|未定|悬而未决)|(?:表示|称)[“"']?(?:我们)?拭目以待[”"']?/iu;

// Sell-side brokerage / equity analyst upside and forward-growth commentary (not realized corporate earnings or deals)
const SELL_SIDE_BROKER_NAME_RE = /\b(?:wedbush|truist|tigress(?:\s+financial)?|rosenblatt|needham|piper\s+sandler|evercore|bernstein|stifel|oppenheimer|keybanc|mizuho|jefferies|wolfe|baird|raymond\s+james|loop\s+capital|cantor|goldman(?:\s+sachs)?|morgan\s+stanley|jpmorgan|jp\s*morgan|bank\s+of\s+america|bofa|citigroup|citi|barclays|ubs|deutsche\s+bank|hsbc|nomura|macquarie|wells\s+fargo|rbc)\b|韦德布什|高盛|摩根士丹利|大摩|小摩|摩根大通|美银|美国银行|花旗|巴克莱|瑞银|德银|德意志银行|汇丰|野村|富国银行|杰富瑞|伯恩斯坦|瑞穗|投行|券商|分析师/i;
const SELL_SIDE_ANALYST_UPSIDE_RE = new RegExp(
  `(?:${SELL_SIDE_BROKER_NAME_RE.source})\\s*(?:[:：]|称|表示|认为|预计|预期|预测|指出|看好).{0,48}(?:将(?:推动|提振|拉动|带动|助力|促进)|有望(?:推动|提振|带动|助力)).{0,48}(?:业绩|营收|收入|盈利|利润|股价|估值|增长|上涨|上行)`
  + `|\\b(?:to\\s+(?:drive|boost|lift|fuel)|drives?|boosts?|lifts?|fuels?)\\b.{0,48}\\b(?:20\\d{2}\\s+)?upside\\b.{0,48},\\s*(?:${SELL_SIDE_BROKER_NAME_RE.source}|analysts?)\\s+says?\\b`
  + `|\\b(?:${SELL_SIDE_BROKER_NAME_RE.source})\\b.{0,24}\\b(?:says?|sees?|projects?|expects?|forecasts?|believes?)\\b.{0,60}\\b(?:to\\s+(?:drive|boost|lift|fuel)\\b.{0,32}\\b(?:upside|growth|earnings|revenues?)|20\\d{2}\\s+upside|growth\\s+potential)\\b`,
  'iu',
);

// ─── Source Authority Tiers ─────────────────────────────────────────────────────

const TIER1_SOURCES_RE = /\b(?:reuters|bloomberg|wsj|wall\s+street\s+journal|ft|financial\s+times|cnbc|marketwatch|nikkei|fed_official|ecb_official|boj_official|pboc_official|wallstreetcn|cls|scmp|sec_edgar|dow_jones|barrons|jin10|caixin|yicai|ap_news)\b|路透|彭博|华尔街日报|金融时报|华尔街见闻|财联社|日经|南华早报|金十|财新|第一财经/i;
const TIER2_SOURCES_RE = /\b(?:vip_social|coindesk|cointelegraph|theblock|yahoo_finance|eastmoney|futu|investing|benzinga|sina|stcn)\b|东方财富|富途|新浪财经|证券时报/i;

export function classifySourceAuthority(item: Partial<NewsItem>): {
  sourceTier: SourceAuthorityTier;
  authorityBonus: number;
} {
  const sourceText = `${item.source || ''} ${item.url || ''}`;
  if (TIER1_SOURCES_RE.test(sourceText)) {
    return { sourceTier: 'tier1', authorityBonus: 12 };
  }
  if (TIER2_SOURCES_RE.test(sourceText)) {
    return { sourceTier: 'tier2', authorityBonus: 4 };
  }
  return { sourceTier: 'unverified', authorityBonus: 0 };
}

// ─── Helpers ────────────────────────────────────────────────────────────────────

function extractRssOriginalHeadlineFallback(title: string, content: string): string {
  if (!content.trim() || !/\p{Script=Han}/u.test(title) || /\p{Script=Han}/u.test(content)) {
    return '';
  }
  // Ignore HTML-rich article bodies (e.g., Cointelegraph <img>/<p> summaries) so prose isn't treated as a headline.
  if (/<(?:p|div|img|br|ul|ol|li|blockquote|table)\b/i.test(content)) {
    return '';
  }
  const nonEmptyLines = content.split('\n').map(l => l.trim()).filter(Boolean);
  if (nonEmptyLines.length > 2) return '';
  const cleaned = nonEmptyLines[0]
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&apos;|&#39;/gi, '\'')
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 && cleaned.length <= 220 ? cleaned : '';
}

function extractExplicitOriginalHeadline(content: string): string {
  return content.match(/(?:^|\n)原始标题:\s*([^\n]+)/)?.[1]?.trim() || '';
}

function extractHeadlines(item: Partial<NewsItem>): string[] {
  const title = (item.title || '').trim();
  const content = item.content || '';
  const original = extractExplicitOriginalHeadline(content)
    || extractRssOriginalHeadlineFallback(title, content);
  return [title, original].filter(Boolean);
}

function extractPriorityHeadlines(item: Partial<NewsItem>): string[] {
  const title = (item.title || '').trim();
  const original = extractExplicitOriginalHeadline(item.content || '');
  return [title, original].filter(Boolean);
}

function checkBaselineQuality(item: Partial<NewsItem>): NewsQualityResult {
  const result = qualityFilter.isHighSignalNews(item);
  if (result.reason !== 'soft_pr') return result;

  // The browser filter treats "launches" as product PR. Omit only the airstrike verb
  // from its probe so other PR checks still apply and scoring sees the original action.
  const airstrikeVerb = /\blaunches\s+(?=air\s*strikes?\b)/gi;
  const title = item.title?.replace(airstrikeVerb, '');
  const content = item.content?.replace(airstrikeVerb, '');
  if (title === item.title && content === item.content) return result;
  return qualityFilter.isHighSignalNews({ ...item, title, content });
}

const RMB_PER_USD = 7.2; // Fixed estimate for the push gate: 72亿元 = $1B.

const CJK_CURRENCY_USD_RATES: Array<[RegExp, number]> = [
  [/^(?:美元|usd)$/i, 1.0],
  [/^(?:欧元|eur)$/i, 1.05],
  [/^(?:英镑|gbp)$/i, 1.25],
  [/^(?:港元|港币|hkd)$/i, 0.128],
  [/^(?:日元|jpy)$/i, 0.0065],
  [/^(?:韩元|krw)$/i, 0.0007],
  [/^(?:人民币元?|元)$/i, 1 / RMB_PER_USD],
];

const EN_CURRENCY_USD_RATES: Array<[RegExp, number]> = [
  [/^(?:\$|usd|dollars?)$/i, 1.0],
  [/^(?:€|eur|euros?)$/i, 1.05],
  [/^(?:£|gbp|pounds?)$/i, 1.25],
  [/^(?:hk\$|hkd)$/i, 0.128],
  [/^(?:¥|jpy|yen)$/i, 0.0065],
  [/^(?:krw|won)$/i, 0.0007],
  [/^(?:cny|rmb|yuan)$/i, 1 / RMB_PER_USD],
];

function parseDollarSizeMillions(text: string): number {
  let maxMillions = 0;
  const normalized = (text || '').normalize('NFKC');
  const scaleEnMillions = (val: number, unit: string): number => {
    const lower = unit.toLowerCase();
    return lower.startsWith('t') ? val * 1_000_000 : lower.startsWith('b') ? val * 1_000 : val;
  };
  const scaleCjkMillions = (val: number, unit: string): number => {
    const compact = unit.replace(/\s+/g, '');
    return compact === '万亿' ? val * 1_000_000 : compact === '亿' ? val * 100 : val / 100;
  };
  const resolveRate = (currency: string | undefined, table: Array<[RegExp, number]>): number =>
    (currency ? table.find(([pattern]) => pattern.test(currency.trim()))?.[1] : undefined) ?? 1.0;

  for (const m of normalized.matchAll(/(?:(\$|€|£|hk\$|¥|\b(?:usd|eur|gbp|hkd|jpy|krw|cny|rmb))\s*)(\d+(?:,\d{3})*(?:\.\d+)?)\s*(trillion|tn|t|billion|bn|b|million|mn|m)\b(?:\s*(dollars?|euros?|pounds?|yen|won|yuan))?/gi)) {
    const currency = m[4] || m[1];
    const rate = resolveRate(currency, EN_CURRENCY_USD_RATES);
    const millions = scaleEnMillions(Number(m[2].replace(/,/g, '')), m[3]) * rate;
    if (millions > maxMillions) maxMillions = millions;
  }
  for (const m of normalized.matchAll(/(\d+(?:,\d{3})*(?:\.\d+)?)\s*(trillion|tn|t|billion|bn|b|million|mn|m)\s*(美元|欧元|英镑|日元|韩元|港元|港币|人民币元?|元|(?:dollars?|euros?|pounds?|yen|won|yuan)\b)/gi)) {
    const isCjk = /[\u4e00-\u9fff]/.test(m[3]);
    const rate = resolveRate(m[3], isCjk ? CJK_CURRENCY_USD_RATES : EN_CURRENCY_USD_RATES);
    const millions = scaleEnMillions(Number(m[1].replace(/,/g, '')), m[2]) * rate;
    if (millions > maxMillions) maxMillions = millions;
  }
  for (const m of normalized.matchAll(/(\d+(?:,\d{3})*(?:\.\d+)?)\s*(万\s*亿|亿|万)\s*(美元|欧元|英镑|港元|港币|日元|韩元|人民币元?|元(?![旦首年气老素宵/]))/g)) {
    const rate = resolveRate(m[3], CJK_CURRENCY_USD_RATES);
    const millions = scaleCjkMillions(Number(m[1].replace(/,/g, '')), m[2]) * rate;
    if (millions > maxMillions) maxMillions = millions;
  }
  return maxMillions;
}

// "invests in a $2B startup" and "投资20亿美元初创公司" describe the target.
// An intervening action such as 入股 or 建设 instead signals how the money will be spent.
const EN_TARGET_VALUATION_RE = /\b(?:in|into)\s+(?:(?:an?|the)\s+)?(?:us\$|\$|usd\s*)?\d+(?:\.\d+)?\s*(?:billion|bn|b)\b(?:\s+(?!(?:investment|in|into)\b)[a-z-]+){0,4}\s+(?:start[- ]?up|unicorn|company|firm)\b/gi;
const ZH_TARGET_VALUATION_RE = /投资\s*\d+(?:\.\d+)?\s*亿美元\s*(?:估值|(?!(?:在|向|用于|投向|入股|收购|建设|建厂|设立|成立|支持))[\p{Script=Han}a-z]{0,10}\s*(?:初创公司|初创企业|独角兽|公司|企业))/giu;

function hasOnlyTargetValuation(text: string): boolean {
  // Preserve a separate large commitment, e.g. "invests $1B in a $2B startup".
  const remaining = text.replace(EN_TARGET_VALUATION_RE, ' ').replace(ZH_TARGET_VALUATION_RE, ' ');
  return remaining !== text && parseDollarSizeMillions(remaining) < 1000;
}

// A-share abnormal trading-volatility / risk-clarification notices disclaiming material revenue or orders
const VOLATILITY_NOTICE_MARKER_RE = /(?:股票交易异常波动|连续\s*\d+\s*个交易日.{0,24}(?:累计涨幅|涨幅偏离值)|累计涨幅偏离值|日均换手率\s*\d+(?:\.\d+)?[%％]|股价(?:累计)?涨幅\s*\d+(?:\.\d+)?[%％].{0,40}换手率)/;
const NO_MATERIAL_REVENUE_DISCLAIMER_RE = /(?:不存在.{0,20}(?:在手订单|相关订单|相关业务)|未产生(?:营业)?收入|未对(?:公司)?利润形成贡献|尚未实现规模化收入|占(?:公司)?(?:营业)?收入比例(?:较低|较小|极低)|尚处于.{0,10}(?:小批量|试点)阶段)/;

// Editorial risk/analysis commentary framed around a past percentage move (not breaking price action)
const EDITORIAL_MOVE_COMMENTARY_RE = /(?:股价|股票|股指|指数)?(?:上涨|下跌|飙升|暴跌|反弹|大涨|大跌)\s*(?:逾|超|近)?\s*\d+(?:\.\d+)?[%％]\s*(?:暴露了?|凸显了?|揭示了?|反映出?|说明了?).{0,16}(?:风险|隐患|问题|隐忧|担忧|脆弱)|\b(?:stocks?|shares?)(?:'s|s')?\s+\d+(?:\.\d+)?%\s+(?:rally|surge|jump|drop|fall|slump|slide)\s+(?:exposes?|reveals?|highlights?|shows?|signals?|raises?\s+(?:questions?|concerns?))\b/i;

// Retrospective time-lagged follow-ups on historical hacks/thefts (not live breaking security shocks)
const STALE_RETROSPECTIVE_HACK_RE = /\b(?:(?:two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:weeks?|months?|years?)\s+(?:later|after|ago)|remains?\s+(?:untouched|unmoved|dormant))\b|(?:(?:\d+|两|三|四|五|六|七|八|九|十)\s*个?(?:周|月|年)(?:后|之后|前)|仍(?:完好无损|未移动|处于休眠))/i;

// Index-level aggregate earnings commentary from TV pundits or sell-side strategists
const INDEX_EARNINGS_PUNDIT_RE = /\b(?:s&p(?:\s+500)?|nasdaq|dow|index|market)\s+earnings\b|(?:标普|标准普尔)(?:\s*500)?(?:指数)?盈利|指数盈利|大盘盈利/i;

// Orderly non-mega-cap board-chair handover announcing an immediate successor in the same notice
const ORDERLY_CHAIR_SUCCESSION_RE = /(?:董事长|董事会主席)[^。；;\n]{0,20}(?:辞职|离职|卸任)[，,\s]*(?:选举|推选)?[^。；;\n]{0,20}(?:当选|接任|任)(?:新任)?(?:董事长|董事会主席)/g;

// Blank-check SPAC shells and non-mega-cap prior-session bounce/pullback recaps should not trigger price-move push alerts
const SPAC_SHELL_RE = /(?:\bAcquisition\s+Corp\.?(?:\s+(?:II|III|IV|V|VI|\d+))?(?![A-Za-z0-9_])|\bSPAC\b)/i;
const PRIOR_SESSION_REVERSAL_RE = /(?:在|继)\s*(?:周[一二三四五六日天]|上?周|昨日|前一日|此前).{0,8}(?:大幅|大)?(?:上涨|下跌|飙升|暴涨|暴跌|反弹)(?:之)?后|\bafter\s+(?:(?:monday|tuesday|wednesday|thursday|friday|yesterday)'s|a\s+sharp)\s+(?:rally|surge|jump|gain|drop|selloff|plunge)\b/i;

// Non-BTC/ETH altcoins whose >=5% swings must not masquerade as Bitcoin/mega-cap equity shocks
const MINOR_ALTCOIN_RE = /\b(?:zcash|zec|dogecoin|doge|shib|pepe|xrp|ripple|cardano|ada|solana|sol|litecoin|ltc|avax|avalanche|chainlink|link|polkadot|dot|monero|xmr|sui|aptos|ton|toncoin|bnb|memecoin)\b/i;

// Routine domestic NMPA chemical-API / generic-drug registration notices lacking innovative/overseas catalysts
const ROUTINE_NMPA_API_OR_GENERIC_RE = /(?:化学原料药上市申请批准通知书|原料药上市(?:申请)?批准|原料药获批(?:注册|上市)?|药品注册证书|药品补充申请批准通知书|仿制药|一致性评价)/;
const MATERIAL_DRUG_CATALYST_RE = /\b(?:fda|ema|pmda|mhra)\b|突破性疗法|优先审评|1类(?:创新)?药|创新药|临床试验|孤儿药/i;

const TRAILING_WINDOW_MOVE_RE = /自新年伊始以来|自年初以来|年初至今|今年(?:以来|迄今|仍|已)|年内迄今|年内(?:已|累计|共)?(?:上涨|下跌|大涨|大跌|涨|跌)|比\s*(?:20\d{2}\s*年|今年|去年)初|一周(?:内|以来)|单周|周内|这周内?|本周(?![一二三四五六日天])(?:内|以来|已|共|累|累计|[，,]|\s*(?:累计)?(?:上涨|下跌|大涨|大跌|涨|跌|累涨|累跌))|上周(?:已|共|累|累计)|本月(?:已|共|累|累计)|累涨|累跌|过去\s*[2-9]\s*(?:天|日|个交易日)|(?:过去|最近|近)(?:一|两|三|四|五|六|1|2|3|4|5|6|12)?个?(?:周|星期|礼拜|月|季度|年(?!期))内?|(?:在)?(?:一|两|三|四|五|六|1|2|3|4|5|6|12)个?(?:周|星期|礼拜|月|季度|年(?!期))(?:内|以来)|累计(?:上涨|下跌|大涨|大跌|涨幅|跌幅|涨|跌)|连续\s*\d+\s*个交易日.{0,16}累计(?:涨幅|跌幅)|股价累计(?:涨幅|跌幅)|累计涨幅偏离值|20\d{2}\s*年(?:股价)?(?:累计)?(?:上涨|下跌|大涨|大跌|飙升|暴涨|暴跌)|过去.{0,12}(?:跳跃|大涨|大跌)|(?:上涨|下跌|大涨|大跌|飙升|暴涨|暴跌).{0,16}之前|(?:大涨|大跌|暴涨|暴跌|下跌|上涨|飙升|重挫)\s*\d+(?:\.\d+)?[%％]\s*(?:之)?后|(?:市场|股市).{0,8}(?:暴跌|大跌|下跌)\s*\d+(?:\.\d+)?[%％]\s*后|(?:较|从|自|距)(?:历史|阶段)?(?:峰值|高点|最高点)|\b(?:since\s+(?:the\s+)?start\s+of\s+(?:the\s+)?(?:new\s+)?year|since\s+early\s+20\d{2}|compared\s+to\s+(?:the\s+start\s+of\s+)?20\d{2}|year[- ]to[- ]date|\bytd\b|so\s+far\s+this\s+year|(?:is|are|was|were)\s+(?:up|down)\s+\d+(?:\.\d+)?%\s+this\s+year|week[- ]to[- ]date|\bwtd\b|month[- ]to[- ]date|\bmtd\b|quarter[- ]to[- ]date|\bqtd\b|in\s+(?:a|one|the\s+past|the\s+last|two|three|four|six|\d+)\s+(?:weeks?|months?|quarters?|years?)|this\s+(?:week|month|quarter|year)|(?:for|on)\s+the\s+week|over\s+(?:the\s+(?:past|last)|that)\s+(?:week|month|quarter|year|stretch|\d+\s+(?:days?|sessions?|weeks?|months?))|within\s+a\s+month|(?:up|down|gains?|losses?|falls?|drops?|rises?|surges?|soars?|plunges?)\s+\d+(?:\.\d+)?%\s+in\s+20\d{2}|(?:worst|best)\s+year\s+since|since\s+(?:its\s+)?ipo|cumulative(?:ly)?\s+(?:up|down|gains?|losses?|rose|fell)\s+(?:for|this)\s+the\s+week|after\s+(?:(?:its|a|the)\s+)?\d+(?:\.\d+)?%\s+(?:market\s+)?(?:rout|selloff|drop|slump|crash|decline|fall|plunge|rally|surge|gain)|(?:preceded|before)\s+(?:a\s+|an\s+)?(?:\d+(?:\.\d+)?%\s+)?(?:[a-z]+\s+){0,2}(?:rally|surge|jump|drop|crash|selloff|rout|gain|decline)|(?:from|off|below)\s+(?:(?:its|all[- ]time|record|52[- ]week|the)\s+)?(?:peaks?|highs?))\b/i;

const FORWARD_MOVE_TARGET_RE = /(?:在.{0,12}(?:上涨|下跌|涨幅|跌幅)\s*\d+(?:\.\d+)?[%％]\s*之前|\bahead\s+of\s+(?:a\s+)?\d+(?:\.\d+)?%\s+(?:[a-z]+\s+){0,2}(?:rally|surge|jump|gain|drop|fall|crash)\b)/i;

// Strip trailing full-year/YTD move clauses before scanning for >=5% moves so secondary YTD context
// does not mask a genuine intraday catalyst (while pure YTD recaps are stripped to zero moves).
const TRAILING_MOVE_PHRASE_RE = /(?:今年(?:以来|内|已|累计)?|年初至今(?:已|累计)?)(?:上涨|下跌|大涨|大跌|暴涨|暴跌|飙升|飙涨|重挫|跳水|涨幅|跌幅|涨|跌)\s*(?:逾|超|近|超过)?\s*\d+(?:\.\d+)?[%％]|\b(?:is\s+|are\s+|has\s+)?(?:down|up|sinks?|plunged|surged|jumped|dropped|fell|rose|gained|lifted(?:\s+the\s+stock)?|slumped|tumbled|climbed|rallied)\s+(?:over\s+|more\s+than\s+|nearly\s+)?\d+(?:\.\d+)?%\s+(?:this\s+year|\bytd\b|year[- ]to[- ]date|so\s+far\s+this\s+year)\b|\bfollowing\s+(?:its|a)\s+\d+(?:\.\d+)?%\s+(?:run|rally|surge|slump|drop|gain)\b/gi;

const INTRADAY_MOVE_MARKER_RE = /\b(?:today|intraday|this\s+(?:morning|afternoon)|after[- ]hours|pre[- ]market)\b|今日|今天|当日|单日|盘中|盘前|盘后/i;
const CALENDAR_YEAR_MOVE_RE = /(?:在\s*)?20\d{2}\s*年(?!\s*\d{1,2}\s*月)[^\n。；;]{0,24}(?:股价|股票|以来|至今|全年)?[^\n。；;]{0,12}(?:已|累计|共)?(?:上涨|下跌|大涨|大跌|飙升|暴跌|涨幅|跌幅|累涨|累跌|涨|跌)\s*(?:逾|超|近|超过)?\s*\d+(?:\.\d+)?[%％]|\b(?:is|are|was|were|up|down|gained|lost|rose|fell|dropped|surged|plunged|rallied|slumped|climbed|slid)\b.{0,45}\b\d+(?:\.\d+)?%\s+(?:so\s+far\s+)?in\s+20\d{2}\b|\bin\s+20\d{2}\b.{0,45}\b(?:up|down|gained|lost|rose|fell|dropped|surged|plunged|rallied|slumped|climbed|slid)\s+(?:about\s+|nearly\s+|over\s+|more\s+than\s+)?\d+(?:\.\d+)?%/i;

function isTrailingWindowMove(text: string): boolean {
  if (TRAILING_WINDOW_MOVE_RE.test(text)) return true;
  return !INTRADAY_MOVE_MARKER_RE.test(text) && CALENDAR_YEAR_MOVE_RE.test(text);
}

const PRICE_MOVE_PREFIX_RE = /(?:下跌|上涨|大涨|大跌|暴涨|暴跌|飙升|飙涨|重挫|跳水|涨幅|跌幅|涨|跌|plunges?|surges?|jumps?|tumbles?|drops?|soars?|crashes?|slides?)\s*(?:扩大至|收窄至|达到|达|至|逾|超|近|超过|over\s+|more\s+than\s+)?/;
const MAJOR_PRICE_MOVE_RE = new RegExp(PRICE_MOVE_PREFIX_RE.source + /(?:[5-9]|[1-9]\d+)(?:\.\d+)?[%％]/.source, 'i');

// Bind each period to its own return. A separate move in the same clause can still clear 5%.
const ZH_RETURN_PERIOD_RE = /(?:全年|[上下]半年|半?年度|[本全]季|季度|[本全]月|月度)/;
const EN_RETURN_PERIOD_RE = /(?:the\s+(?:full[- ])?(?:year|quarter|month|(?:first|second)[- ]half)|20\d{2})\b(?!['’]s|-)/;
const EN_PERIOD_CLOSE_RE = new RegExp(
  /\b(?:close[sd]?|end(?:s|ed)?|finish(?:es|ed)?)\s+/.source + EN_RETURN_PERIOD_RE.source
  + /\s+(?:up|down)\s+(?:over\s+|nearly\s+|more\s+than\s+)?\d+(?:\.\d+)?%/.source,
  'gi',
);
const PRICE_RETURN = PRICE_MOVE_PREFIX_RE.source + /\d+(?:\.\d+)?[%％]/.source;
const COMPLETED_PERIOD_MOVE_RE = new RegExp([
  ZH_RETURN_PERIOD_RE.source + /\s*(?:收官|股价|指数|的)?\s*(?:均|双双|分别|累计|最终|共|录得)?(?:收盘|收)?\s*/.source + PRICE_RETURN,
  /\b(?:full[- ]year|half[- ]year|annual|quarterly|monthly)\s+(?:(?:shares?|stocks?|gains?|losses?|returns?)\s+){0,2}/.source + PRICE_RETURN,
  PRICE_RETURN + /\s+(?:for|over|on)\s+/.source + EN_RETURN_PERIOD_RE.source,
  PRICE_RETURN + /\s+in\s+the\s+(?:first|second)[- ]half\b/.source,
  EN_PERIOD_CLOSE_RE.source,
].join('|'), 'gi');
const PERIOD_RETURN_LEAD_RE = new RegExp([
  /^(?:20\d{2}\s*年)?/.source + ZH_RETURN_PERIOD_RE.source + /\s*(?:$|:|(?=[^:%]{1,12}指数))/.source,
  /[年月季]度?(?:收官|盘点)\s*(?:$|:)/.source,
  /^(?:for|over)\s+/.source + EN_RETURN_PERIOD_RE.source + /\s*(?:$|:)/.source,
].join('|'), 'i');

function hasMajorPriceMove5Pct(text: string): boolean {
  // Remove scoped returns before a marker like 累计 can disqualify the whole clause.
  const remaining = text.replace(COMPLETED_PERIOD_MOVE_RE, ' ');
  if (isTrailingWindowMove(remaining) || FORWARD_MOVE_TARGET_RE.test(remaining)) return false;
  return MAJOR_PRICE_MOVE_RE.test(remaining.replace(TRAILING_MOVE_PHRASE_RE, ' '));
}

const ACTUAL_DELISTING_DECISION_RE = /(?:决定(?:公司股票)?终止上市|收到.{0,16}终止上市(?:的)?决定|强制退市(?:决定|生效)|进入退市整理期|将被(?:强制)?(?:退市|终止上市|摘牌)|已(?:被)?(?:退市|终止上市)|正式摘牌|确定终止上市)/;
const ROUTINE_PENNY_DELISTING_RISK_RE = /(?:股票)?(?:收盘价|股价)(?:首次|再次)?低于\s*1\s*元|(?:可能)?(?:存在|存|触发)(?:被)?(?:终止上市|退市)(?:的)?风险(?:提示|警示|预警)?|退市风险(?:提示|警示|预警)|提示退市风险/gi;

const MEGA_CAP_RE = /\b(?:nvidia|nvda|apple(?!\s+(?:hospitality|reit|bank)\b)|aapl|microsoft|msft|tesla|tsla|google|alphabet|googl|amazon|amzn|meta|tsmc|tsm|amd|asml|broadcom|avgo|intel|intc|berkshire|jpmorgan|goldman|tencent|alibaba|baba|byd|meituan|xiaomi|huawei|gamestop|coinbase|microstrategy|mstr|openai|anthropic)\b|英伟达|辉达|微软|特斯拉|谷歌|亚马逊|台积电|博通|阿斯麦|腾讯|阿里巴巴|阿里|比亚迪|美团|小米|华为|茅台|宁德时代/i;

// Commodity wraps often name the market only once, before a list of price moves.
function hasAppleFuturesContext(text: string): boolean {
  if (!text.includes('苹果')) return false;
  return /郑商所|郑州商品交易所|(?:^|商品|国内)期货|主力合约|苹果\s*(?:期货|主力\s*(?:盘中|[上下大暴收领]?[涨跌])|(?:AP\s*)?\d{3,4}\s*合约)/i.test(text)
    || /(?:红枣|沪锡|多晶硅|集运欧线)(?:\s*[、，,]|.{0,4}[涨跌])/.test(text);
}

function hasMegaCap(text: string, appleFutures = hasAppleFuturesContext(text)): boolean {
  return MEGA_CAP_RE.test(text)
    || (appleFutures ? /苹果(?:公司|股价|股票|市值|财报|宣布|发布)/.test(text) : text.includes('苹果'));
}

const PIVOTAL_OR_NDA_PHARMA_RE = /III期|三期|关键(?:性)?临床|\bphase\s*(?:iii|3)\b|药品注册证书|上市许可|获批上市|获批注册/i;
const ROUTINE_NMPA_PHARMA_APPROVAL_RE = /(?:新适应症|补充申请|仿制药|一致性评价|化学原料药|临床试验(?:申请)?|药物临床试验)[^\n，。；]{0,16}获批(?:准)?|获批(?:开展|进行|启动)?[^\n，。；]{0,60}(?:临床(?:试验|研究)|补充申请|一致性评价)/gi;
const NON_BINDING_ORDER_DISCLAIMER_RE = /(?:具体(?:采购|供货|合作|执行)?(?:数量|金额|量)?|实际(?:采购|供货|交易)?(?:量|金额)?)\s*(?:将|均)?以(?:实际|后续|另行)?(?:签订的)?(?:正式)?(?:订单|合同|协议)为准/g;

const LEGISLATIVE_SUBPOENA_RE = /\b(?:senate|house|congress(?:ional)?)\b.{0,32}\bsubpoenas?\b|(?:参议院|众议院|国会|委员会).{0,24}传唤/i;
const CORP_SUBPOENA_CONTEXT_RE = new RegExp(
  `${MEGA_CAP_RE.source}|苹果|\\b(?:corp(?:oration)?|inc\\.?|llc|plc|ltd|company|companies|firms?|lenders?|brokers?|exchanges?|crypto|bitcoin|semiconductors?|chipmakers?|tech\\s+(?:firms?|giants?|companies)|executives?|ceo|cfo|board|general\\s+counsel|shareholders?|antitrust|banking\\s+committee|financial\\s+services|sec|fed|federal\\s+reserve)\\b|公司|企业|集团|商业银行|银行业|券商|基金|交易所|加密货币|半导体|芯片|科技巨头|高管|董事会|总法律顾问|董事长|首席执行官|反垄断|银行委员会|金融委员会|美联储`,
  'i',
);

const CRYPTO_SPOT_ASSET_RE = /\b(?:bitcoin|btc|ethereum|eth|crypto(?:\s+market)?)\b|比特币|以太坊|加密货币/i;
const CRYPTO_PROXY_EQUITY_RE = /\b(?:crypto(?:-|\s+)(?:stocks?|equities|miners?|shares)|(?:bitcoin|btc|eth)\s+(?:miners?|stocks?|shares)|the\s+stock|shares?|stocks?|strategy)\b|加密(?:货币)?(?:股票|概念股|矿企)|该策略|该股|股价|股票/i;

function hasCryptoSpotMajorMove5Pct(text: string): boolean {
  if (/\b(?:family'?s?\s+(?:massive\s+)?crypto\s+portfolio|crypto\s+portfolio|personal\s+fortune|net\s+worth)\b|(?:家族|个人).{0,12}(?:加密货币)?投资组合|个人净资产|身家/i.test(text)) {
    return false;
  }
  const sentences = text.split(/[。；;!\n|]|(?<=[^0-9])\.(?=\s|$)/);
  return sentences.some(sentence => {
    if (!CRYPTO_SPOT_ASSET_RE.test(sentence)) return false;
    const clauses = sentence.split(/(?<!\d),|,(?!\d{3}(?!\d))|，|——|--|\b(?:as|while|amid|after)\b|随着/i);
    return clauses.some(clause =>
      hasMajorPriceMove5Pct(clause)
      && !MINOR_ALTCOIN_RE.test(clause)
      && !qualityFilter.isCryptoNonPriceMetricClause(clause)
      && !CRYPTO_PROXY_EQUITY_RE.test(clause),
    );
  });
}

// Strip passive subscriber clauses (e.g., "茅台集团拟认购...") before checking whether a mega-cap is the primary subject.
const PASSIVE_SUBSCRIBER_CLAUSE_RE = /[，,；;]\s*[^，,；;]{0,24}(?:拟认购|参与认购|认购不超过)[^，,；;]*/gi;
const ROUTINE_PLACEMENT_APPROVAL_RE = /(?:定增|定向增发|非公开发行|配股)(?:方案|预案|申请|事项)?获批(?:准)?/gi;
const MATERIAL_HALT_CATALYST_RE = /控制权|实控人|重组|并购|收购|退市|立案|调查|核查|异常波动|股价异动|破产|重整|分拆|要约|回购|重大资产|\b(?:merger|acquisition|takeover|buyout|delist|investigation|restructuring|bankruptcy|control\s+change)\b/i;
const ROUTINE_SHORT_HALT_RE = /(?:继续停牌(?:\s*预计不超过\s*\d+\s*个交易日)?|(?:今日|明起|明日|自?\d{1,2}月\d{1,2}日(?:开市)?起)?停牌\s*(?:一|1|两|2|三|3)\s*个交易日)/gi;
const CRYPTO_PROXY_EQUITY_CLAUSE_RE = /\b(?:crypto(?:-|\s+)(?:stocks?|equities|miners?|shares)|(?:bitcoin|btc|eth)\s+(?:miners?|stocks?|shares))\b|加密(?:货币)?(?:股票|概念股|矿企)/i;

const PRICE_MOVE_SUBJECT_RE = /(?:股价|股票|三星电子|美股|港股|A股(?:大盘|指数|市场)|中概股|大盘|指数|股指|半导体指数|纳指|纳斯达克|标普|道指|恒指|恒生|沪指|沪深|深成指|创业板指|科创50|日经)|\b(?:shares?|stocks?|etfs?|equities|nasdaq|s&p(?:\s*500)?|dow(?:\s+jones)?)\b/i;
const INDEX_SUBJECT_RE = /(?:美股|港股|A股(?:大盘|指数|市场)|大盘|指数|股指|半导体指数|纳指|纳斯达克|标普|道指|恒指|恒生|沪指|沪深|深成指|创业板指|科创50|日经)|\b(?:nasdaq|s&p(?:\s*500)?|dow(?:\s+jones)?)\b/i;
const BARE_CONTINUATION_MOVE_RE = /^\s*(?:今日|今天|单日)?(?:盘[前后中]?|日内|一度|再度|随后|早盘|尾盘)?(?:涨幅|跌幅|涨|跌|上涨|下跌|大涨|大跌|暴涨|暴跌|飙升|飙涨|重挫|跳水|surging|jumping|plunging|dropping|falling|rising|soaring|tumbles?|jumps?|surges?|plunges?|drops?)/i;

function hasClauseMajorPriceMove(headlines: string[], appleFutures = false): boolean {
  for (const rawHeadline of headlines) {
    // Preserve Chinese commas as clause separators (not ASCII commas that could be thousands separators).
    const marked = rawHeadline.replace(/，/g, ' , ');
    const cleaned = stripHeadlineDecorations(marked);
    const sentences = cleaned.split(/[。；;!\n|]|(?<=[^0-9])\.(?=\s|$)|\b(?:as|while)\b|随着/i);
    for (const sentence of sentences) {
      const clauses = sentence.split(/(?<!\d),|,(?!\d{3}(?!\d))/);
      let hasPeriodLead = PERIOD_RETURN_LEAD_RE.test(clauses[0].trim());
      let continuesPeriodClose = false;
      for (let i = 0; i < clauses.length; i += 1) {
        const clause = clauses[i];
        // Lists can omit the period on later closes. A new session can reuse the preceding subject.
        const previousClause = i > 0 ? clauses[i - 1] : '';
        const prev = previousClause.replace(COMPLETED_PERIOD_MOVE_RE, ' ');
        const isSessionMove = INTRADAY_MOVE_MARKER_RE.test(clause);
        if (isSessionMove) hasPeriodLead = false;
        continuesPeriodClose = !isSessionMove && /收[涨跌]/.test(clause)
          && (continuesPeriodClose || prev !== previousClause);
        if (hasPeriodLead || continuesPeriodClose) continue;

        if (MINOR_ALTCOIN_RE.test(clause)) continue;
        if (!hasMajorPriceMove5Pct(clause)) continue;
        if (SPAC_SHELL_RE.test(clause)) continue;
        if (PRIOR_SESSION_REVERSAL_RE.test(clause) && !hasMegaCap(clause, appleFutures)) continue;

        const isConstituentClause = /成分股|constituents?/i.test(clause);
        const isCryptoProxyOnly = CRYPTO_PROXY_EQUITY_CLAUSE_RE.test(clause) && !hasMegaCap(clause, appleFutures);
        if (isCryptoProxyOnly) continue;
        const hasDirectSubject = hasMegaCap(clause, appleFutures)
          || (isConstituentClause ? INDEX_SUBJECT_RE.test(clause) : PRICE_MOVE_SUBJECT_RE.test(clause));
        if (hasDirectSubject) return true;

        if (
          prev
          && BARE_CONTINUATION_MOVE_RE.test(clause)
          && !MINOR_ALTCOIN_RE.test(prev)
          && !CRYPTO_PROXY_EQUITY_CLAUSE_RE.test(prev)
          && !/\d+(?:\.\d+)?\s*[%％]|\bat\s+\d|报\s*\d/i.test(prev)
          && !/成分股|constituents?/i.test(prev)
          && (PRICE_MOVE_SUBJECT_RE.test(prev) || hasMegaCap(prev, appleFutures))
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function parseRecallUnitCount(text: string): number {
  let maxUnits = 0;
  const normalized = (text || '').normalize('NFKC');
  for (const m of normalized.matchAll(/(\d+(?:\.\d+)?)\s*(?:余|多)?\s*万辆/g)) {
    const units = Number(m[1]) * 10_000;
    if (units > maxUnits) maxUnits = units;
  }
  for (const m of normalized.matchAll(/(\d{1,3}(?:,\d{3})+|\d{5,})\s*(?:辆|台|部|(?:vehicles?|cars?|evs?|autos?|units?)\b)/gi)) {
    const units = Number(m[1].replace(/,/g, ''));
    if (units > maxUnits) maxUnits = units;
  }
  return maxUnits;
}

function isMaterialRecall(text: string, appleFutures = false): boolean {
  if (!/\brecall(?:s|ed|ing)?\b|召回/i.test(text)) return false;
  if (/(?:不会|无需|未|免于)\s*召回|\bno\s+recall\b|\bnot\s+recalling\b/i.test(text)) return false;
  const hasActiveRecall = /\b(?:recalls?|recalling|begins?\s+recalling|announces?\s+(?:a\s+)?recall)\b|召回/i.test(text);
  if (!hasActiveRecall) return false;
  return parseRecallUnitCount(text) >= 10_000 || hasMegaCap(text, appleFutures);
}

function matchHardNoise(item: Partial<NewsItem>): string | null {
  const headlines = extractHeadlines(item);
  if (!headlines.length) return 'missing_title';

  const rawCombined = `${headlines.join('\n')}\n${item.source || ''}\n${item.url || ''}`;
  const cleanedHeadlines = headlines.map(stripHeadlineDecorations);
  const cleanedCombined = cleanedHeadlines.join('\n');

  if (SYNDICATED_RETAIL_STORY_URL_RE.test(item.url || '')) {
    return 'retail_opinion_source';
  }

  if (cleanedHeadlines.some(h => /^分析\s*:/.test(h) && mentionsOfficialList(h))) {
    return 'commentary_or_explainer';
  }

  if (MARKET_RESEARCH_PR_RE.test(`${cleanedCombined}\n${item.content || ''}\n${item.url || ''}`)) {
    return 'market_research_report';
  }

  if (INVESTOR_LETTER_RE.test(`${cleanedCombined}\n${item.content || ''}`)) {
    return 'investor_letter_recap';
  }

  const earlyStubReason = qualityFilter.matchNoiseStubReason(cleanedHeadlines);
  if (earlyStubReason) {
    return earlyStubReason;
  }

  for (const [reason, pattern] of HARD_NOISE_PATTERNS) {
    if (headlines.some(h => pattern.test(h)) || cleanedHeadlines.some(h => pattern.test(h))) {
      if (reason === 'syndicated_retail_blog' && ANALYST_SALES_PROJECTION_RE.test(cleanedCombined)) {
        return 'speculation';
      }
      return reason;
    }
    if ((reason === 'retail_tutorial_or_idea' || reason === 'social_spam_link' || reason === 'newsletter_or_digest' || reason === 'syndicated_retail_blog') && pattern.test(rawCombined)) {
      if (reason === 'syndicated_retail_blog' && ANALYST_SALES_PROJECTION_RE.test(cleanedCombined)) {
        return 'speculation';
      }
      return reason;
    }
  }

  if (MINOR_REGIONAL_PERSONNEL_RE.test(cleanedCombined)) {
    return 'minor_regional_news';
  }

  if (ROUTINE_BANK_SUPERVISION_RE.test(cleanedCombined) && !hasMegaCap(cleanedCombined) && parseDollarSizeMillions(cleanedCombined) < 1000) {
    return 'routine_bank_supervision';
  }

  if (GENERIC_MACRO_OPINION_RE.test(cleanedCombined)) {
    return 'generic_macro_opinion';
  }

  if (MINOR_PRIVATE_DEAL_RE.test(cleanedCombined) && !hasMegaCap(cleanedCombined) && parseDollarSizeMillions(cleanedCombined) < 1000) {
    return 'minor_private_deal';
  }

  if (qualityFilter.isQuoteOrSectionStub(item, cleanedHeadlines)) {
    return 'quote_or_section_stub';
  }

  if (qualityFilter.isTickerOrQuoteStub(item)) {
    return 'ticker_or_quote_stub';
  }

  if (qualityFilter.isRoutineDividendNotice(cleanedHeadlines)) {
    return 'routine_dividend_notice';
  }

  if (MULTI_TICKER_CLOSE_WRAP_RE.test(cleanedCombined)) {
    return 'routine_market_wrap';
  }

  if (qualityFilter.isNonFinancialNoise(item, cleanedHeadlines)) {
    return 'non_financial_noise';
  }

  const incidentOrEntertainmentReason = qualityFilter.classifyIncidentOrEntertainmentNoise(item, cleanedHeadlines);
  if (incidentOrEntertainmentReason) {
    return incidentOrEntertainmentReason;
  }

  const nonFinancialNoise = qualityFilter.classifyNonFinancialNoise(item, cleanedHeadlines);
  if (nonFinancialNoise) {
    return nonFinancialNoise;
  }

  const sectionOrFootageReason = qualityFilter.classifySectionOrFootageNoise(item, cleanedHeadlines);
  if (sectionOrFootageReason) {
    return sectionOrFootageReason;
  }

  if (qualityFilter.isNonFinancialSports(item, cleanedHeadlines)) {
    return 'non_financial_sports';
  }

  if (qualityFilter.isOpinionOrFeatureUrl(item.url)) {
    return 'commentary_or_explainer';
  }

  if (ROUTINE_RECAP_RE.test(cleanedCombined) && !hasClauseMajorPriceMove(cleanedHeadlines, hasAppleFuturesContext(cleanedCombined))) {
    return 'routine_market_wrap';
  }

  if (VOLATILITY_NOTICE_MARKER_RE.test(cleanedCombined)
    && NO_MATERIAL_REVENUE_DISCLAIMER_RE.test(cleanedCombined)
    && !hasMegaCap(cleanedCombined)) {
    return 'stock_volatility_clarification';
  }

  if (EDITORIAL_MOVE_COMMENTARY_RE.test(cleanedCombined)) {
    return 'editorial_move_commentary';
  }

  if (RETROSPECTIVE_SHARE_MOVE_RE.test(cleanedCombined)
    && !hasMajorPriceMove5Pct(cleanedCombined)
    && !CONCRETE_EARNINGS_PERIOD_RE.test(cleanedCombined)) {
    return 'routine_market_wrap';
  }

  return null;
}

const G4_YIELD_SUBJECT_RE = new RegExp([
  /(?:[美日德英]债|(?:美国|日本|德国|英国)\s*(?:基准)?(?:(?:\d+|[一二两三四五六七八九十]+)\s*年期\s*)?国债)\s*收益率/.source,
  /\b(?:u\.?s\.?\s+treasury|jgb|bund|gilt)\s+yields?\b/.source,
  // Only infer US from an unqualified benchmark tenor, not e.g. "Italian 10-year Treasury".
  /\b(?:(?:u\.?s\.?|the|benchmark|as|and)\s+|(?<![a-z]\s))(?:2|5|10|30)[- ]year\s+treasury\s+yields?\b/.source,
  /\bjapan(?:ese|['’]s)?(?:\s+\d+[- ]year)?\s+government\s+bond\s+yields?\b/.source,
  /\b(?:german|u\.?k\.?)(?:\s+\d+[- ]year)?\s+(?:government\s+)?bond\s+yields?\b/.source,
].join('|'), 'i');
const YIELD_FORECAST_RE = /(?:预计|预估|如果|假如|假设|若).{0,80}收益率|收益率\s*(?:将|或|可能)|\b(?:if|unless)\b|\b(?:expects?|forecasts?|predicts?|projects?)\b.{0,80}\byields?\b|\byields?\s+(?:would|will|might|may)\b/i;
const YIELD_RECAP_RE = new RegExp([
  /(?:本|上|全|这)(?:周(?![一二三四五六日天])|月|季度)|[周月年](?:初(?:以来|至今)|内(?!新[高低]))/.source,
  /(?:过去|近|连续)\s*(?:\d+|[一二两三四五六七八九十多]+)\s*个?(?:交易)?[天日周月年]/.source,
  /\b(?:(?:this|last|past|for the|on the|over a|in a)\s+(?:week|month|quarter|year)|(?:week|month|quarter)[- ]to[- ]date|[wmq]td|weekly|monthly|quarterly)\b/.source,
  /\b(?:\d+|two|three|four|five|six|seven|eight|nine|ten|several|few)\s+(?:trading\s+)?(?:days|sessions|weeks|months)\b/.source,
].join('|'), 'i');

// Bind the amount directly to the yield's own move, even when several bonds share a clause.
const G4_YIELD_MOVE_RE = new RegExp([
  '(?:' + G4_YIELD_SUBJECT_RE.source + ')',
  /(?:\s*(?:盘中|日内|今日|一度|普遍))?\s*/.source,
  /(?:上升|上行|上涨|飙升|大涨|跃升|攀升|下跌|下行|暴跌|大跌|重挫|跳水|跌|涨|jumps?|surges?|spikes?|rises?|climbs?|drops?|falls?|plunges?|slides?|tumbles?)/.source,
  /(?:\s*(?:超过|超|逾|约|by|over|more\s+than))?\s*(\d+(?:\.\d+)?)\s*(?:个?\s*基点|bps?\b|basis\s+points?\b)/.source,
].join(''), 'gi');

function isYieldRecap(text: string): boolean {
  return TRAILING_WINDOW_MOVE_RE.test(text) || YIELD_RECAP_RE.test(text);
}

function hasIntradayYieldShock(headline: string): boolean {
  // Split before headline cleanup collapses newlines. Preserve decimals and U.S./U.K.
  const text = headline.normalize('NFKC');
  if (!G4_YIELD_SUBJECT_RE.test(text)) return false;
  const clauses = text.split(/[,、。;!\r\n|]|(?<!\b[a-z])\.(?=\s|$)/i);
  // A standalone lead-in ("This week, ...") scopes the following figures.
  if (isYieldRecap(clauses[0]) && !G4_YIELD_SUBJECT_RE.test(clauses[0])) return false;
  return clauses.some(clause => {
    if (isYieldRecap(clause) || /利差|\bspreads?\b/i.test(clause)) return false;
    for (const move of clause.matchAll(G4_YIELD_MOVE_RE)) {
      if (Number(move[1]) >= 5) return true;
    }
    return false;
  });
}

// ─── Core Event Category Matching & Deterministic Scoring ───────────────────────

const NON_CORPORATE_ACQUIRE_RE = /\b(?:democrats?|republicans?|voters?|politicians?|consumers?|retirees?|students?|fans?)\s+(?:to\s+)?acquires?\b|\bacquir(?:e[sd]?|ing)\s+(?:a\s+|the\s+)?(?:['"‘“][^'"’”]+['"’”]|secret\s+sauce|taste\s+for|habit\b|skills?\b|reputation\b|knowledge\b|status\b|momentum\b|voters?\b|fans?\b|followers?\b)/i;
const CORPORATE_ACQUIRE_TARGET_RE = /\b(?:to\s+acquire|acquires?)\s+(?:(?:a|an)\s+)?(?:\d+(?:\.\d+)?%\s+)?(?:(?:majority|minority|controlling|full|remaining|ai|cloud|chip)\s+)*(?:stake|equity|shares?|business|unit|division|subsidiary|company|firm|startup|rival|competitor|maker|manufacturer|developer|operator|provider|platform|network|bank|insurer|broker|exchange|miner|refiner|assets?|operations?|portfolio|rights?|licen[cs]e|patents?|chipmaker)\b/i;
const PROPER_NOUN_ACQUIRE_TARGET_RE = /\b(?:to\s+acquire|acquires?)\s+[A-Z0-9][A-Za-z0-9.&'-]*(?:\s+[A-Z0-9][A-Za-z0-9.&'-]*){0,4}(?=\s+(?:for\s+\$|\bin\s+\$|\bat\s+\$|inc\.?|corp\.?|ltd\.?|llc|plc|group|holdings?|co\.?)\b|\s*[,;—–-]|$)/;

function hasCorporateAcquireCatalyst(text: string, dollarMillions: number): boolean {
  if (!/\b(?:to\s+acquire|acquires?)\b/i.test(text)) return false;
  if (NON_CORPORATE_ACQUIRE_RE.test(text)) return false;
  return MEGA_CAP_RE.test(text)
    || dollarMillions >= 100
    || CORPORATE_ACQUIRE_TARGET_RE.test(text)
    || PROPER_NOUN_ACQUIRE_TARGET_RE.test(text);
}

function isMegaCapCyberIncident(clause: string): boolean {
  if (!MEGA_CAP_RE.test(clause)) return false;

  const denial = /\b(?:no|not|never|denies|denied)\b|n['’]t\b|否认|没有|暂无|(?:未有|无)(?:证据|迹象)|未(?:发现|发生|出现|遭|被|确认|证实|窃取|盗取|能)/i;
  const unconfirmed = /\b(?:unconfirmed|possible|potential|suspected|alleged|may have|attempted|prevented|blocked|thwarted)\b|疑似|可能|或遭|试图|企图|阻止|拦截/i;
  if (denial.test(clause) || unconfirmed.test(clause)) return false;

  const incident = /\b(?:cyber[- ]?attack|ransomware (?:attack|incident)|(?:data|security) breach|data leak|hack)\b(?! (?:risk|prevention|protection))|(?:网络攻击|黑客(?:攻击|入侵)|勒索软件攻击|数据泄[露漏])(?!风险|防护|趋势)/i;
  const evidence = /\b(?:confirms?|confirmed|discloses?|disclosed|suffers?|suffered|hit by|disrupts?|disrupted|exposes?|exposed|compromised)\b|确认|证实|披露|遭|发生|中断|瘫痪/i;
  const sensitiveAsset = /\b(?:source code|AI models?|model (?:code|weights?))\b|源代码|源码|(?:AI|人工智能)\s*模型|模型(?:代码|权重)/i;
  const hasTheft = /\b(?:hackers? steals?|stole|stolen|exfiltrated|theft of)\b|窃取|盗取|被盗/i.test(clause);
  return (incident.test(clause) && (evidence.test(clause) || hasTheft))
    || (sensitiveAsset.test(clause) && hasTheft);
}

// Keep ASCII macro acronyms word-bounded so 美国CPI同比 matches but "dropping" does not match PPI.
const CONCRETE_MACRO_METRIC_RE = /\b(?:cpi|core\s+cpi|pce|core\s+pce|ppi|nonfarm\s+payrolls?|non-farm\s+payrolls?|payrolls?|\bnfp\b|gdp|pmi|unemployment\s+rate?|retail\s+sales|(?:pending|existing|new)\s+home\s+sales|home\s+sales|housing\s+starts|treasury\s+auction)\b|非农|失业率|零售销售|待售房屋销售|成屋签约销售|成屋销售|新屋销售|美债拍卖|国债拍卖/i;
const GENERIC_INFLATION_METRIC_RE = /\binflation\b|通胀/i;
const MACRO_METRIC_RE = new RegExp(CONCRETE_MACRO_METRIC_RE.source + '|' + GENERIC_INFLATION_METRIC_RE.source, 'i');

function isAnnualMacroProjection(sentence: string): boolean {
  if (!/明年|明后年|后年|来年|下年|今年|全年|\b(?:20\d{2}|(?:next|this)[- ](?:fiscal )?year|full[- ]year)\b/i.test(sentence)) return false;

  // A projection introduces the metric or immediately qualifies it. Comparisons such as
  // "GDP grew 2.8%, below forecasts" and "GDP增长4.8%,高于市场预期" follow the print.
  const [before, after] = sentence.split(MACRO_METRIC_RE, 2);
  if (after === undefined) return false;
  return /(?:(?:预计|预估|料将),?|\b(?:expects?|projects?|forecasts?|predicts?|sees?|targets?)\b)[^,]{0,80}$/i.test(before)
    || /^\s*(?:增长率?|增速|涨幅|率)?\s*(?:目标|预计|料将|将(?:增长|升至|降至|回落))/.test(after)
    || /^\s*(?:growth\s+)?(?:rate\s+)?(?:targets?|projection|will|(?:is\s+)?(?:forecast|projected|seen))\b/i.test(after);
}

// Match a change in the forecast itself ("expectations slide", "cuts GDP forecast"),
// leaving comparisons with a reported value ("above estimates", "预期2.5%") intact.
function isMacroForecastRevision(text: string): boolean {
  return /\bgdpnow\s+(?:now\s+)?(?:sees?|puts?|projects?|estimates?|forecasts?)\b/i.test(text)
    || /\b(?:forecasts?|expectations?|estimates?|projections?|nowcasts?|gdpnow)\s+(?:(?:is|are|was|were|has|have|been)\s+){0,2}(?:slides?|slid|falls?|fell|drops?|rises?|rose|climbs?|jumps?|cut|lowered|raised|trimmed|revised|lifted|boosted|slashed|up|down)\b/i.test(text)
    || /\b(?:cuts?|lower(?:s|ed)?|raise[sd]?|trim(?:s|med)?|revise[sd]?|lift(?:s|ed)?|boost(?:s|ed)?|slash(?:es|ed)?)\s+(?!than\b)[^,;|%]{0,60}\b(?:forecasts?|expectations?|estimates?|projections?|nowcasts?)\b/i.test(text)
    || /(?<!超|超出|高于|低于|不及|好于|符合)(?:预期|预估|预测|估计)(?:值)?\s*(?:[由从]\s*[+-]?\d+(?:\.\d+)?\s*%?\s*)?(?:下滑|下跌|下降|回落|上升|上涨|升至|降至|下调|上调|调降|调升|下修|上修)/.test(text)
    || /(?:下调|上调|调降|调升|下修|上修)[^,;|%]{0,24}(?:预期|预估|预测|估计)/.test(text);
}

interface CoreEventMatch {
  category: CoreEventCategory;
  baseScore: number;
  legacyCategory: NewsQualityResult['category'];
}

const INDUSTRIAL_SITE_RE = /工厂|厂区|产线|车间|仓库|炼油厂|晶圆厂|矿山|矿井|(?<!军事|空军|海军|训练|旅游|养老)基地|\b(?:factor(?:y|ies)|plants?|fabs?|refiner(?:y|ies)|production lines?|warehouses?|mines?|(?<!residential |living |care |medical |military )facilit(?:y|ies))\b/i;
const INDUSTRIAL_ACCIDENT_RE = /(?:(?<!森林|山林|草原)火灾|起火|失火|爆炸|燃爆|重大(?:安全|生产安全|安全生产)事故)(?!演练|隐患|风险)|\b(?:(?<!forest |wild )fire|explosion|blast|major (?:safety|industrial) accident)\b(?! (?:drill|risk|safety|prevention)\b)/gi;
const PRODUCTION_STOP_RE = /停产(?!风险|品|能|量|值)|暂停生产|关闭(?:部分)?(?:生产线|产线|工厂)|\b(?:(?:halt|suspend)(?:s|ed)? (?:production|operations)|shuts? down (?:[\w-]+ ){0,2}(?:plant|factory|production|operations)|(?:production|operations) (?:is |are |was |were )?(?:halted|suspended))\b/gi;

// Scope negation to the relevant claim. A large loss still qualifies even if production was not halted.
const UNCONFIRMED_RE = /(?:未|没有|无[须需]?|不(?:会|必|用|需|涉及)?|否认|避免|可能|或将?)(?:导致|造成|引发|发生|出现|需要|被迫|临时|全面|部分|任何|公司|工厂|生产线|产线){0,4}\s*$|\b(?:no|not|never|without|denies|avoids?|may|might|\w+n['’]t)(?:\s+(?!(?:but|and|as|after)\b)\w+){0,3}\s*$/i;

// Match the loss amount itself, not a separate insurance limit or investment in the same headline.
const INCIDENT_AMOUNT_RE = /(?:US\$|\$|\bUSD)\s*\d+(?:,\d{3})*(?:\.\d+)?\s*(?:million|mn|m|billion|bn|b)\b|(\d+(?:,\d{3})*(?:\.\d+)?)\s*(万|亿)\s*(美元|元|人民币)/gi;
const LOSS_BEFORE_AMOUNT_RE = /(?:直接)?(?:财产|经济)?损失\s*(?:(?:金额|初步|预计|估计|评估|约[为合]?|为|达到?|高达|不?超过?|逾|人民币)\s*){0,4}$|\b(?:loss(?:es)?|damages?)(?:\s+(?:of|at|estimated|totaling|up to|over|about|more than)){0,3}\s*$/i;
const LOSS_AFTER_AMOUNT_RE = /^\s*(?:的?(?:直接)?(?:财产|经济)?损失|(?:in )?(?:direct )?(?:property |economic |financial )?(?:loss(?:es)?|damages?)\b)/i;

function hasMaterialIncidentLoss(headline: string): boolean {
  for (const amount of headline.matchAll(INCIDENT_AMOUNT_RE)) {
    const [raw, value, unit, currency] = amount;
    const before = headline.slice(0, amount.index);
    const after = headline.slice(amount.index + raw.length);
    const loss = before.match(LOSS_BEFORE_AMOUNT_RE);
    if (!loss && !LOSS_AFTER_AMOUNT_RE.test(after)) continue;
    if (UNCONFIRMED_RE.test(loss ? before.slice(0, loss.index) : before)) continue;

    if (currency === '元' || currency === '人民币') {
      const yuan = Number(value.replace(/,/g, '')) * (unit === '亿' ? 100_000_000 : 10_000);
      if (yuan >= 50_000_000) return true;
    } else if (parseDollarSizeMillions(raw.replace(/[,\s]/g, '')) >= 10) {
      return true;
    }
  }
  return false;
}

function isMaterialIndustrialAccident(headline: string): boolean {
  if (!INDUSTRIAL_SITE_RE.test(headline)) return false;
  const confirmed = (pattern: RegExp) => Array.from(headline.matchAll(pattern))
    .some(match => !UNCONFIRMED_RE.test(headline.slice(0, match.index)));
  return confirmed(INDUSTRIAL_ACCIDENT_RE)
    && (confirmed(PRODUCTION_STOP_RE) || hasMaterialIncidentLoss(headline));
}

function stripRoutineShareActionHalts(clause: string): string {
  const shareAction = /资本公积金?转增股本|权益分派|除权除息|配股/;
  if (!shareAction.test(clause) || /控制权变更|重组|重大事项|核查|调查/.test(clause)) return clause;

  // Strip a scheduled halt/resumption pair or a one-day halt. Keep any intervening catalyst.
  return clause.replace(/(?:停牌|暂停交易)(?:(.{0,32}?)复牌|\s*[一1]\s*个?\s*(?:交易日|天|日))/g, ' $1 ');
}

// Historical multi-hike/cut cycle recaps ("Fed Hiked 7 Times", "美联储加息 7 次") are summaries, not single rate decisions
const HISTORICAL_CB_CYCLE_RE = /\b(?:fed|fomc|ecb|boj|pboc|boe|central\s+bank)\s+(?:has\s+)?(?:hiked|raised|cut|lowered)\s+(?:interest\s+)?(?:rates?\s+)?(?:\d+|two|three|four|five|six|seven|eight|nine|ten)\s+times\b|(?:美联储|欧洲央行|欧央行|日本央行|日央行|英国央行|英央行|中国央行|人民银行|央行)(?:已|累计|连续)?(?:加息|降息)\s*(?:\d+|[两二三四五六七八九十]+)\s*次/gi;

// Require a regulator and a filing action in the same clause, including local bureaus (e.g. 上海证监局).
const CSRC_REGULATOR = String.raw`(?:(?:中国)?证监会|(?:\p{Script=Han}{2,3})?证监局)`;
const CSRC_FILED_RE = new RegExp(`被${CSRC_REGULATOR}(?:正式)?立案`, 'u');
const CSRC_NOTICE_RE = new RegExp(`收到了?${CSRC_REGULATOR}(?:出具|下发|送达)?的?《?立案(?:调查)?(?:告知|通知)书》?`, 'u');
const CSRC_DECISION_RE = /(?<!美国|香港)证监[会局](?:已)?决定对[\p{Script=Han}a-zA-Z0-9*、·()]{1,32}立案/u;

const CSRC_FILING_EXCLUSIONS = [
  // Scope denials to the filing so “未在公司任职” and “不会影响经营” remain valid.
  /(?:未(?:曾|能)?|没有|不曾|不会|并非)(?:被|收到)[^,。;|]{0,20}立案|(?:不存在|否认|并无|尚无)[^,。;|]{0,32}立案/u,
  /(?:不予|不再|不)立案|(?:撤销|撤回|取消)[^,。;|]{0,24}立案|立案(?:调查)?(?:决定)?已?[被遭]?撤销|撤案/u,
  /网传|传言|猜测|疑似|未(?:经|获|得到)?(?:证实|核实)|不属实|消息不实|辟谣|(?:可能|或|将|拟|是否|若|一旦)会?(?:被|收到)|立案(?:调查)?的?(?:风险|可能性)/u,
  // Count companies involved in filings, excluding unrelated figures in another clause.
  /[\d一二三四五六七八九十百千两多几数余]家(?:A股)?(?:上市)?(?:公司|企业)[^,。;|]{0,32}立案/iu,
  /立案(?:调查)?的?(?:A股)?(?:上市)?(?:公司|企业)?(?:数量|名单|统计|盘点|汇总|一览|[^,。;|]{0,8}\d+家)/iu,
];

function corporateHardEvent(isMegaCap: boolean): CoreEventMatch {
  return {
    category: 'corporate_catalyst',
    baseScore: isMegaCap ? 84 : 78,
    legacyCategory: 'catalyst',
  };
}

// Keep amounts with their own events, preserving thousands separators and decimal points.
const CORPORATE_CLAUSE_BREAK_RE = /[。;!|]|(?<!\d),|,(?!\d{3}(?!\d))|(?<!\b[a-z])\.(?=\s|$)|\b(?:after|amid|while)\b/i;
const CONTRACTUAL_DAMAGES_RE = /违约(?:金|赔付|赔偿)|\b(?:liquidated|contractual)\s+damages\b/i;

function isMajorLegalOutcome(clause: string): boolean {
  if (CONTRACTUAL_DAMAGES_RE.test(clause)) return false;
  if (/尚未|未能|未达成|否认|寻求|等待|面临|\b(?:not(?!\s+liable)|denies|denied|awaits?|faces?|seeks?|seeking|pending|proposed)\b/i.test(clause)) return false;

  const legalCase = /专利案|诉讼|侵权|法院|法庭|仲裁|陪审团|\b(?:patent\s+(?:trial|case|dispute|ruling)|litigation|lawsuit|infringement|court|judge|jury)\b/i.test(clause);
  // Distinguish legal settlements from the settlement of financial trades.
  const financialSettlement = /\b(?:bond|securities|fx|trade|cash)\s+settlement\b|\bsettlement\s+(?:date|price|volume)\b/i.test(clause);
  const settlementAction = /达成|推进|批准|同意|签署|\b(?:reach(?:es|ed)?|advance[sd]?|approve[sd]?|agree[sd]?|finalize[sd]?|announce[sd]?)\b/i.test(clause);
  const settlement = /和解(?!决|释|读)|\bsettlement\b/i.test(clause) && (legalCase || (settlementAction && !financialSettlement));
  const judgment = /裁决|判决|判令|判赔|\b(?:verdict|judge?ment)\b/i.test(clause);
  const damages = /赔付|赔偿|\bdamages\b/i.test(clause)
    && (legalCase || /被判|被令|\b(?:ordered\s+to\s+pay|awards?|awarded|wins?|owes?)\b/i.test(clause));
  const caseResult = legalCase && /胜诉|败诉|获赔|免赔|免责|避免.{0,24}损失|\b(?:ruling|wins?|loses?|avoids?|avoided|not\s+liable|order(?:s|ed)?\b.{0,40}\bto\s+pay)\b/i.test(clause);
  return (settlement || judgment || damages || caseResult) && parseDollarSizeMillions(clause) >= 1000;
}

function hasMaritimeIncident(text: string): boolean {
  // A possible blockade or a denial of mine-laying is not a confirmed disruption.
  if (/分析[:：]|担忧|可能|传言|否认|并未|尚未|没有|不会|考虑|如果|一旦|或(?:将|会)?封锁|\b(?:may|would|if|possible|potential|fears?|risk\s+of|denies|denied|no|not)\b/i.test(text)) {
    return false;
  }
  const vessel = /油轮|油船|船舶|商船|货轮|货船|船只|\b(?:tankers?|ships?|vessels?|freighters?)\b/i;
  const seizure = /扣押|劫持|\b(?:seiz(?:e[sd]?|ing)|detain(?:s|ed|ing)?|hijack(?:s|ed|ing)?)\b/i;
  return (vessel.test(text) && seizure.test(text))
    || /封锁|封航|禁航|管制|关闭海峡|关闭霍尔木兹|袭击|打击|触雷|布雷|(?:撞上|布设|投放|发现|引爆).{0,6}水雷|水雷爆炸/u.test(text)
    || /\b(?:blockad(?:e[sd]?|ing)|attack(?:s|ed)?|(?:mines|mined|mining|closes?|blocks?)\s+(?:the\s+)?strait|restricts?\s+(?:shipping|passage|transit))\b/i.test(text)
    || /\b(?:hits?|strikes?|struck|lays?|laid|laying|deploys?|deployed|plants?|planted)\s+(?:by\s+)?(?:a\s+)?(?:(?:sea|naval)\s+)?mines?\b/i.test(text)
    || /\b(?:sea|naval)\s+mines?\s+(?:found|detected|laid|explode[sd]?)\b/i.test(text);
}

// Keep generic change verbs tied to tariffs within one clause, in either Chinese word order.
function isTariffChange(text: string): boolean {
  return /\b(?:cuts?|lower(?:s|ed)?|reduce[sd]?|ease[sd]?|adjust(?:s|ed)?)\s+(?:import\s+)?tariffs?\b/i.test(text)
    || /(?:降低|下调|调降|削减|减免|豁免|调整)[\p{Script=Han}\d\s]{0,20}关税/u.test(text)
    || /关税(?:税率|税目)?(?:[和及、]税目)?(?:将|被)?(?:[自从于][\d今明后年月日]{1,12}起?)?(?:进行|予以|作出|大幅)?(?:调整|下调|降低|调降|削减|减免|豁免)/u.test(text);
}

// Limit additional forecast cues to tariff policy. "May 1" can be an effective date.
const TARIFF_OUTLOOK_RE = /\b(?:may|should|would)\s+(?:cut|lower|reduce|ease|adjust)\b|(?:预计|预期|可能|或)[\p{Script=Han}\d\s]{0,24}关税/iu;

function isCorporateCriminalEvent(headline: string): boolean {
  const filing = /(?:公安|警方|被|遭|已|决定|正式|收到)[^,。;:]{0,20}(?:立案侦查|刑事立案)/.test(headline);
  if (!filing && !/合同诈骗|职务侵占|挪用资金/.test(headline)) return false;

  // A colon alone is not an issuer disclosure (e.g. 警方通报：...).
  const issuerNotice = /^[\p{Script=Han}A-Za-z0-9*]{1,16}(?:股份|集团|控股|科技|公司)\s*(?:公告|披露|:)/u.test(headline);
  if (!issuerNotice && !/公司|实控人|实际控制人|控股股东|高管|董监高|董事长|总经理|财务总监|董秘/.test(headline)) return false;

  // Check both paths together so a rejected filing cannot qualify via the alleged loss.
  const unconfirmed = /被指|或(?:涉|被|遭|因)|疑似|网传|传言|未经证实|否认|不实|不属实/.test(headline);
  const negatedOrPending = /(?:未|没有|不存在|不构成|不涉及|不予|撤销|终止|申请|拟|是否|可能)[^,。;:]{0,20}(?:立案|合同诈骗|职务侵占|挪用资金)/.test(headline)
    || /(?:立案侦查|刑事立案).{0,16}(?:撤销|撤案|终止|申请|(?:未|尚无|暂无).{0,8}(?:结论|结果))/.test(headline);
  if (unconfirmed || negatedOrPending) return false;

  if (filing) return true;

  // Without a filing, require a disclosed incident and evidence of its financial impact.
  const disclosed = issuerNotice || /公告|披露|确认|查实|(?:被|遭[受遇]?)合同诈骗/.test(headline);
  const materialLoss = /重大|巨额|数千万|上亿|数亿|\d[\d,.]*\s*(?:[百千]?万|亿)元/.test(headline);
  return disclosed && materialLoss;
}

function hasStockDelisting(text: string): boolean {
  if (!/退市|股票上市|摘牌/.test(text)) return false;
  if (/投资避雷针|\d+\s*(?:只)?股(?:票)?(?:已)?退市/.test(text)) return false;

  // Keep qualifiers local so a warning in another clause cannot mask a final decision.
  return text.split(/[|,，。;；!！]/).some(clause => {
    if (/事先告知|拟(?:决定|于|终止|退市)|(?:未|没有)收到|申请|可能|面临|风险|免于|不会/.test(clause)) return false;
    if (/退市/.test(clause)) return true;

    // IPO reviews and bond/fund removals can use similar termination language.
    if (/发行|筹划|审核|转债|债券|基金/.test(clause)) return false;
    return /(?:[上深北]交所|(?:上海|深圳|北京)证券交易所)(?:已)?决定终止公司(?:[AB]股)?股票上市/i.test(clause)
      || /关于终止.{1,32}股票上市(?:交易)?的决定/.test(clause)
      || /终止上市暨摘牌|(?:股票|[AB]股|[:：]|^)将于(?:\d{4}年)?\d{1,2}月\d{1,2}日(?:正式)?摘牌/i.test(clause);
  });
}

function hasChineseExecutiveDeparture(rawText: string): boolean {
  // Split before stripHeadlineDecorations collapses newlines. NFKC folds ， and ； to ASCII.
  return rawText.normalize('NFKC').split(/[,。;.!?\r\n|]/u).some(clause => {
    const match = clause.match(/(?<!副)(?:董事长|首席执行官|财务总监|首席财务官|\b(?:CEO|CFO)\b)(.{0,15}?)(?:辞职|离职|卸任|辞去|辞任)/iu);
    if (!match || /否认|辟谣|不实/.test(clause)) return false;

    // Only check negation before the verb so “辞任不会影响公司经营” still qualifies.
    return !/并未|尚未|暂未|没有|不会|无意|不打算|[未不]\s*$/.test(match[1]);
  });
}

function matchCoreEvent(headlines: string[], item?: Partial<NewsItem>): CoreEventMatch | null {
  const rawText = headlines.join(' | ');
  const cleanedHeadlines = headlines.map(stripHeadlineDecorations);
  const text = cleanedHeadlines.join(' | ');
  const dollarMillions = parseDollarSizeMillions(text);

  // 1. Central Bank Rate Decisions / QT-QE / Major Policy Shifts / Chair Remarks / Liquidity Stress
  const cbText = text
    // Yield moves don't supply the bps evidence for a central-bank decision.
    .replace(G4_YIELD_MOVE_RE, ' ')
    .replace(MINOR_REGIONAL_CB_RE, ' ')
    .replace(HISTORICAL_CB_CYCLE_RE, ' ')
    .replace(new RegExp(RATE_SPECULATION_PHRASE_RE.source, 'gi'), ' ')
    .replace(/(?:市场|投资者|分析师|经济学家|华尔街|机构|交易员|普遍|多数)\s*(?:预计|预期|料|认为).{0,24}(?:美联储|欧洲央行|欧央行|日本央行|日央行|英国央行|英央行|央行).{0,24}(?:加息|降息|降准|升息|按兵不动|维持利率)|(?:美联储|欧洲央行|欧央行|日本央行|日央行|英国央行|英央行)\s*(?:预计|料将|预期)(?:将|会|于)?\s*(?:[一二三四五六七八九十\d]+月(?:份)?|明年|今年|本季度|下季度)?\s*(?:加息|降息|降准|升息|按兵不动|维持利率)|押注.{0,10}(?:加息|降息|升息|降准)|(?:加息|降息|升息)(?:预期|鹰派|鸽派|信号|押注|前景|忧虑|担忧|顾虑|恐慌|阴影|的?(?:可能性|概率|几率))|(?:停止|暂停)(?:加息|升息)|\b(?:markets?|investors?|analysts?|economists?|wall\s+street)\s+(?:expect(?:s|ing)?|forecast(?:s|ing)?|predict(?:s|ing)?|see(?:s|ing)?|anticipate(?:s|ing)?)\s+(?:the\s+)?(?:fed|fomc|federal\s+reserve|ecb|boj|boe|pboc|central\s+bank)\s+(?:to\s+)?(?:hike|raise|cut|lower|hold|keep|pause)\b|\b(?:expected\s+(?:interest\s+)?rate\s+(?:hike|cut)|pause\s+rate\s+hikes?|rate[- ]hike\s+hawks?|rate[- ]cut\s+doves?|rate[- ](?:hike|cut)\s+(?:signals?|bets?|fears?|hopes?|odds?)|(?:interest\s+)?rate\s+(?:hike|cut)\s+(?:concerns?|worries|fears?|jitters)|(?:fed\s+|fomc\s+|ecb\s+|boj\s+|boe\s+|pboc\s+)?(?:interest\s+)?rate[- ]?(?:hike|cut)\s+bets?|(?:fed\s+)?(?:rate\s+)?(?:hike|cut)\s+(?:odds|probability|probabilities|chances?|bets?)|odds\s+(?:of|for)\s+(?:a\s+)?(?:fed\s+|ecb\s+|boj\s+|boe\s+)?(?:rate\s+)?(?:hike|cut)|bet(?:s|ting)?\s+on\s+(?:a\s+)?(?:[a-z]+\s+){0,2}(?:interest\s+)?rate[- ]?(?:hike|cut))\b/gi, ' ')
    .replace(/(?:美联储|欧央行|日央行|央行)(?:最)?(?:青睐|首选|偏爱|关注)的\s*(?:通胀|PCE|核心PCE|物价|指标)?|\b(?:the\s+)?(?:fed|ecb|boj|central\s+bank)(?:'s|’s|-)?\s+(?:preferred|favorite|favored)\s+(?:inflation|pce|price)?\s*(?:gauge|measure|metric|indicator)?\b/gi, ' ')
    .replace(/(?:[0-9一二两三五十年期/]+)?(?:国债|美债|德债|英债|日债|中债|债市|长债|短债)?收益率(?:利差|曲线|涨幅|跌幅)?[^，。；,.!?]*?\d+(?:\.\d+)?\s*(?:个?基点|bps)/gi, ' ')
    .replace(/\b(?:\d+[- ]year\s+)?(?:u\.?s\.?\s+)?(?:treasury|sovereign|government|bond|gilt|bund|jgb)\s+(?:\d+[- ]year\s+)?yields?\b[^,.;!?]*?\d+(?:\.\d+)?\s*(?:bps|basis\s+points?)\b/gi, ' ');
  const isMinorRegionalCbOnly = MINOR_REGION_CB_CONTEXT_RE.test(rawText)
    && !EXPLICIT_G5_CB_RE.test(rawText) && !EXPLICIT_HKMA_RE.test(rawText);
  const isCryptoPriceWrap = (/\b(?:bitcoin|btc|ethereum|eth|crypto)\b|比特币|以太坊/i.test(cbText))
    && /(?:维持在|守住|稳居|涨破|跌破|报于|\bholds?\s+(?:above|near|steady)\b|\btrades?\s+(?:above|near)\b)/i.test(cbText);
  const g5OrGenericCB = EXPLICIT_G5_CB_RE.test(cbText) || cbText.includes('央行');
  const majorCB = g5OrGenericCB || EXPLICIT_HKMA_RE.test(cbText) || cbText.includes('金管局');
  const cbAction = /\b(?:cuts?\s+(?:interest\s+)?rates?|raises?\s+(?:interest\s+)?rates?|hikes?\s+(?:interest\s+)?rates?|holds?\s+rates?|keeps?\s+rates?\s+(?:steady|unchanged)|leaves?\s+rates?\s+unchanged|rate\s+cut|rate\s+hike|rate\s+decision|quantitative\s+(?:tightening|easing)|qt|qe|signals?\s+(?:fed\s+)?rate|announces?\s+rate)\b|加息|降息|降准|(?:将)?利率(?:上调|下调)|(?:上调|下调)(?:基准)?利率|维持利率|按兵不动|利率决议|缩表|扩表|量化宽松|量化紧缩/i;
  const isMinorRegionalCbDecision = isMinorRegionalCbOnly
    && (cbAction.test(cbText) || /\b(?:key|policy|benchmark)\s+rate\b|关键利率|基准利率|政策利率/i.test(cbText));
  // Keep broad policy cues for existing central banks without promoting routine HKMA announcements.
  const cbMinutesSignal = /(?:会议摘要|会议纪要|议息纪要|(?:在|于)\s*\d+\s*月会议|\bmeeting\s+minutes\b|\bsummary\s+of\s+opinions\b|\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+(?:policy\s+)?meeting\b)/i.test(cbText)
    && /(?:通胀|日元疲软|汇率|货币政策|紧缩|宽松|加息|降息|\binflation\b|\bweak\s+yen\b|\byen\s+weakness\b|\bmonetary\s+policy\b|\brate\s+(?:hike|cut|path)\b)/i.test(cbText);
  const hasPolicyAction = cbAction.test(cbText)
    || cbMinutesSignal
    || (g5OrGenericCB && /\b(?:emergency|basis\s+points?|bps)\b|紧急|宣布|基点/i.test(cbText));
  const hasLiquidityStress = majorCB && cbText.split(/[|;。]/).some(clause =>
    CB_LIQUIDITY_FACILITY_RE.test(clause) && CB_LIQUIDITY_STRESS_RE.test(clause),
  );
  if (majorCB && !isMinorRegionalCbOnly && !isCryptoPriceWrap && !ROUTINE_BANK_SUPERVISION_RE.test(text)
    && (hasPolicyAction || hasLiquidityStress)) {
    const isDecision = /\b(?:cuts?|raises?|hikes?|holds?|keeps?|rate\s+decision|emergency|\d+\s*(?:bps|basis\s+points?))\b|宣布|降息|加息|降准|(?:将)?利率(?:上调|下调)|(?:上调|下调)(?:基准)?利率|维持利率|利率决议|基点/i.test(cbText);
    return {
      category: 'central_bank',
      baseScore: isDecision ? 86 : 78,
      legacyCategory: 'macro',
    };
  }

  // 2. Major Macro Data Releases / Surprises / Benchmark Yield Shocks
  const isYieldShock = headlines.some(hasIntradayYieldShock);

  // Remove denominator references, pre/post-release temporal wrappers, upcoming teasers, and single-builder sales locally.
  const macroText = text
    .replace(/占\s*(?:\p{Script=Han}{1,6}\s*)?(?:名义|实际)?(?:gdp\b|国内生产总值)\s*(?:增长\s*的?|的?\s*(?:约|近|超)?\s*\d+(?:\.\d+)?\s*%)?/giu, ' ')
    .replace(/(?:\bgdp\b|国内生产总值)\s*(?:之比|的?(?:占比|比重|比例|比率|份额))(?:\s*(?:为|达|升至|降至)?\s*\d+(?:\.\d+)?\s*%)?/gi, ' ')
    .replace(/\b(?:\d+(?:\.\d+)?\s*(?:%|percent)|share|percent(?:age)?|proportion)\s+of\s+(?:(?:u\.?s\.?|[a-z]+['’]s|nominal|real)\s+)?gdp\b/gi, ' ')
    .replace(/\b(?:worth|accounts?\s+for|contributes?\s+to|share\s+of)\b.{0,32}\bof\b.{0,20}\bgdp\s+growth\b/gi, ' ')
    .replace(/\b(?:debt|deficit|surplus)(?:[-\s]+to[-\s]+|\s*\/\s*)gdp\b(?:\s+ratio)?(?:\s+(?:(?:climbs?|rises?|falls?|drops?)\s+to|at|of|reaches?)\s+\d+(?:\.\d+)?\s*%)?/gi, ' ')
    .replace(/(?:-to-|\/\s*|\b(?:debt|deficit|surplus)\s+to\s+)gdp\b/gi, ' ')
    .replace(/(?:在|自)?(?:北京时间\s*\d{1,2}[:：]\d{2}\s*)?(?:公布|发布)(?:(?:美联储|欧央行|日央行|央行)(?:最)?(?:青睐|首选|偏爱|关注)的\s*)?(?:美国|中国|欧元区|欧洲|英国|日本)?(?:核心)?(?:\b(?:cpi|pce|ppi|gdp|pmi|nfp|nonfarm\s+payrolls?|payrolls?)\b|非农|失业率|零售销售|通胀)(?:(?:通胀|物价|消费支出)?(?:指数|数据|指标|报告))?(?:时|之?后|以后)/gi, ' ')
    .replace(/(?:在|自)?(?:(?:美联储|欧央行|日央行|央行)(?:最)?(?:青睐|首选|偏爱|关注)的\s*)?(?:美国|中国|欧元区|欧洲|英国|日本)?(?:核心)?(?:\b(?:cpi|pce|ppi|gdp|pmi|nfp|nonfarm\s+payrolls?|payrolls?)\b|非农|失业率|零售销售|通胀)(?:(?:通胀|物价|消费支出)?(?:指数|数据|指标|报告))?(?:即将)?(?:公布|发布|出炉|揭晓)(?:之?[前后]|时|之后|以后)/gi, ' ')
    .replace(/(?:在\s*)?[^\n，,。；;|]{0,28}(?:公布|发布|出炉|揭晓)(?:之)?前|即将(?:公布|发布|出炉|揭晓)|\b(?:data|cpi|pce|ppi|gdp|pmi|inflation)\s+(?:ahead|upcoming)\b/gi, ' ')
    .replace(/\b(?:ahead\s+of|before|prior\s+to|after|following|upon|since)\s+(?:the\s+)?(?:release\s+of\s+)?(?:(?:key\s+)?(?:u\.?s\.?\s+|us\s+)?|(?:(?:the\s+)?(?:fed|ecb|boj|central\s+bank)(?:'s|’s|-)?\s+(?:preferred|favorite|favored)\s+))?(?:core\s+)?(?:cpi|pce|ppi|gdp|pmi|nfp|nonfarm\s+payrolls?|payrolls?|inflation|jobs)\b(?:\s+(?:inflation\s+)?(?:data|report|gauge|measure|metric|release|print))*\b(?!\s+(?:beats?|misses?|rises?|rose|falls?|fell|jumps?|surges?|cools?|accelerates?|slows?|comes?\s+in|unexpectedly|surprises?|at\s+\d))/gi, ' ')
    .replace(/\b(?:kb\s+home|lennar|pulte(?:group)?|toll\s+brothers|d\.?r\.?\s*horton|nvr)\s+(?:home\s+)?sales\b|(?:kb|莱纳|普尔特|霍顿)\s*房屋销售/gi, ' ')
    // A projection can cover several figures, but a separate sentence may report actual data.
    .split(/[。;!|]|(?<!\b[a-z])\.(?=\s|$)/i)
    .filter(sentence => !isAnnualMacroProjection(sentence))
    .join(' | ');

  const multiYearExtreme = /\b(?:multi|\d+|two|three|four|five|six|seven|eight|nine|ten)[- ]year\s+(?:high|low)\b|(?:创|升至|跌至|达|触及)[一两二三四五六七八九十百千多\d]+个?(?:月|年)(?:来|的)?(?:最高|最低|新高|新低|高位|低位)/i;
  const macroEvidence = new RegExp(
    `\\b(?:rises?|rose|falls?|fell|drops?|beats?|misses?|jumps?|surges?|cools?|accelerates?|slows?|comes?\\s+in|higher\\s+than|lower\\s+than|above\\s+estimates?|below\\s+estimates?|unexpectedly|surprises?|record\\s+(?:low|high))\\b|同比|环比|高于预期|低于预期|超预期|不及预期|公布|发布|上升|下降|增长|回落|创历史新低|创历史新高|创下新低|创下新高|\\d+(?:\\.\\d+)?\\s*(?:%|％|万|bps)|${multiYearExtreme.source}`,
    'i',
  );
  const genericInflationPrint = new RegExp(
    `\\b(?:beats?|misses?|comes?\\s+in|higher\\s+than|lower\\s+than|above\\s+estimates?|below\\s+estimates?|unexpectedly|surprises?|record\\s+(?:low|high))\\b|同比|环比|高于预期|低于预期|超预期|不及预期|创历史新[高低]|创下新[高低]|\\d+(?:\\.\\d+)?\\s*(?:%|％|万|bps)|${multiYearExtreme.source}`,
    'i',
  );
  const hasMacroRelease = ((CONCRETE_MACRO_METRIC_RE.test(macroText) && macroEvidence.test(macroText))
    || (GENERIC_INFLATION_METRIC_RE.test(macroText) && genericInflationPrint.test(macroText)))
    && !isMacroForecastRevision(macroText);
  if (!isMinorRegionalCbDecision && (isYieldShock || hasMacroRelease)) {
    const isTopTierData = /\b(?:cpi|pce|nonfarm|payrolls?|nfp|gdp|treasury\s+auction)\b|非农|美债拍卖/i.test(macroText);
    const isMajorEconomy = /\b(?:u\.?s\.?|united\s+states|america|china|chinese|eurozone|euro\s*area|european\s+union|japan|japanese|u\.?k\.?|britain|british|germany|german)\b|美国|美债|中国|欧元区|欧盟|日本|英国|德国/i.test(text);
    const isMinorEconomy = /\b(?:canada|canadian|australia|australian|new\s+zealand|switzerland|swiss|sweden|swedish|norway|norwegian|brazil|mexico|india|turkey|poland|korea|south\s+korea|indonesia|thailand|uruguay)\b|加拿大|澳大利亚|澳洲|新西兰|瑞士|瑞典|挪威|巴西|墨西哥|印度|土耳其|波兰|韩国|印尼|泰国|乌拉圭/i.test(text);
    const baseScore = !isYieldShock && isMinorEconomy && !isMajorEconomy
      ? 58
      : isTopTierData ? 82 : 76;
    return {
      category: 'macro_data',
      baseScore,
      legacyCategory: 'macro',
    };
  }

  // 3. Major Geopolitics / Tariffs / Sanctions / Export Controls / War Escalation / OPEC+ Supply Cuts / Energy Chokepoints
  const geoText = text
    // Strip concessive background clauses ("尽管...", "Despite ...") and retrospective tariff-hit adaptation clauses.
    .replace(
      /(?:^|\|\s*)(?:尽管|虽然|纵然|哪怕)[^，,;；|]*(?:[，,;；]|(?=\|)|$)|\b(?:despite|in\s+spite\s+of)\s+[^,;|]*(?:,|;|\||$)/gi,
      ' ',
    )
    .replace(
      /(?:在|继|随着|受)?[^\s|｜，。；,:：]{0,20}(?:关税|制裁|出口管制|贸易战)(?:的)?(?:打击|冲击|重压|风暴)(?:[后下中]|(?=[，,]))/gi,
      ' ',
    )
    .replace(
      /\b(?:after|following|amid|from|with|despite)\s+(?:[a-z0-9%.'’-]+\s+){0,5}tariff\s+(?:hit|blow|shock|fallout|headwinds?|burden|squeeze)\b/gi,
      ' ',
    );
  // Prevent compound noun "出口管制" from self-matching bare "管制", and exclude pending/future/economic-impact "打击".
  const geoActionText = geoText
    .replace(/(?:尚|有)?待(?:签署|批准|生效)|等待(?:签署|批准)|仍需.{0,16}(?:批准|审批)|将签署(?!.{0,8}(?:出口管制|关税|制裁))|\b(?:pending\s+(?:signature|signing|approval)|still\s+needs?\b.{0,30}\bapproval|will\s+sign\s+(?:the\s+)?chips?\s+bill)\b|出口管制/gi, ' ')
    .replace(/(?:关税|制裁|贸易战|经济|市场|行业|企业|消费|利润|需求|盈利|业绩|收入)(?:的)?打击/g, ' ');
  // 航空 + 袭击 overlaps at 空袭. Check the preceding character so 空袭击中 still matches.
  // With a military facility as its target, 空袭 can itself be the action verb.
  const geoSubject = /\b(?:tariffs?|sanctions?|export\s+controls?|export(?:s|ing)?\s+(?:more\s+)?(?:computing\s+|ai\s+)?chips?|(?:restrict(?:s|ed|ing)?|ban(?:s|ned|ning)?|curb(?:s|ed|ing)?)\s+(?:[a-z'’]+\s+){0,4}(?:access\s+to\s+)?(?:(?:ai|computing|advanced|semiconductor)\s+)+chips?|(?:(?:ai|computing|advanced|semiconductor)\s+)?chips?\s+(?:export\s+)?(?:bill|ban)|opec\+?|air\s*strikes?|missile\s+strikes?|military\s+strikes?|precision\s+strikes?|retaliatory\s+strikes?|military\s+operations?|military\s+action|naval\s+blockade|invasion|ceasefire|truce|trade\s+war|pentagon|u\.?s\.?\s+military|defense\s+secretary|fighter\s+jets?|military\s+facilit(?:y|ies))\b|关税|制裁|出口管制|出口(?:更多)?(?:计算)?芯片|(?:限制|禁止|打击).{0,12}(?:获取)?(?:先进|高端|人工智能|AI|计算)?芯片|(?:人工智能|AI|计算|高端|先进)?芯片(?:出口)?(?:限制|管制)?法案|(?:人工智能|AI|计算|高端|先进)?芯片(?:出口)?禁令|欧佩克|(?<!航)空袭|导弹|精确打击|军事行动|军事设施|战机|美军|美国军方|美防长|五角大楼|停火|贸易休战|贸易战|战争升级|冲突升级/i;
  const geoAction = /\b(?:announces?|imposes?|lifts?|removes?|expands?|approves?|bans?|restricts?|restricting\b.{0,24}\baccess|cuts?\s+(?:oil|crude|output|supply)|slashes?|agrees?|reaches?|signs?|launches?|orders?|conducts?|destroys?|strikes?|bombs?|retaliates?|retaliation|escalates?|takes?\s+effect|collapses?|breaks?\s+down|passes?|passed|says\s+.{0,40}\s+told\s+him|told\s+.{0,30}\s+could\s+export|willing\s+to\s+export|could\s+(?:hike|raise|impose|slap)\s+(?:[\w-]+\s+){0,4}(?:tariffs?|duties|sanctions?))\b|\d+(?:\.\d+)?%|宣布|加征|实施|发动|下令|指挥|摧毁|轰炸|击中|回击|生效|取消|解除|同意|批准|推迟|暂停|禁令|管制|(?:限制|禁止|停止|暂停|恢复|放宽|扩大|允许|批准)出口|减产|发动空袭|(?<!航)空袭[\u4e00-\u9fff]{0,6}军事设施|(?:军事|(?<!航)空袭|导弹|武力|精准|跨境|报复性)?打击(?![后下])|袭击|达成|签署|报复|(?<!违)反制(?!裁)|破裂|(?:审议)?通过|称.{0,30}告诉|愿意向.{0,20}出口|可以向.{0,20}出口/i;
  const diplomaticReactionOnly = /(?:谴责|批评|指责|抗议|强烈不满|坚决反对|敦促.{0,20}(?:停止|停火|克制|结束|撤军)|呼吁.{0,20}(?:停止|制止|停火|克制)|应在联合国采取行动|发表声明.{0,12}(?:毫无道理|不可接受|侵略)|毫无道理|不可接受)|\b(?:condemns?|criticizes?|denounces?|slams?|blasts?|deplores?|unacceptable|urges?\s+.{0,30}\s+to\s+(?:halt|stop|end|cease|refrain)|calls?\s+(?:on|for)\s+.{0,30}\s+to\s+(?:halt|stop|end|cease))\b/iu;
  const concreteGeoEscalation = /(?:报复|反击|回击|击落|封锁|关闭领空|关闭海峡|切断|加征.{0,12}关税|实施.{0,12}制裁|审议通过|通过.{0,16}法案|股指期货|跳水|暴跌|暴涨|飙升)|\b(?:retaliates?|strikes?\s+back|shoots?\s+down|blockades?|closes?\s+(?:airspace|strait)|imposes?\s+(?:sanctions?|tariffs?)|passes?\b.{0,20}\bbill|futures?\s+(?:drop|fall|plunge|sink|jump|surge))\b|\d+(?:\.\d+)?\s*[%％]/i;
  const isSpeculativeKinetic = /\b(?:may|might|could|if|possible|potential|fears?|risk\s+of|denies|denied)\b|可能|或将|担忧|否认/i.test(geoText);
  const isAirspaceIntercept = !isSpeculativeKinetic
    && /\b(?:missiles?|drones?|fighter\s+jets?|aircraft|nato\s+airspace)\b|导弹|无人机|战机|领空/i.test(geoText)
    && /\b(?:shot\s+down|shoots?\s+down|intercept(?:s|ed|ing)?|violat(?:es?|ed|ing).{0,20}airspace)\b|击落|拦截|侵犯.{0,12}领空/i.test(geoText);
  const isMaritimeStrike = !isSpeculativeKinetic
    && /(?:油轮|商船|货轮|\boil\s+tanker\b|\btanker\b|\bcommercial\s+(?:vessel|ship)\b|\bmerchant\s+(?:vessel|ship)\b)/i.test(geoText)
    && /(?:击中|袭击|遇袭|被.{0,12}击中|遭.{0,12}袭击|爆炸|\bstruck\b|\bhit\s+by\b|\battacked\b|\bprojectile\b|\bmissile\b|\bdrone\b)/i.test(geoText);
  const geoBlacklist = /\b(?:u\.?s\.?\s+)?commerce(?:\s+department)?\s+blacklists?\b|\btrade\s+blacklist\b|商务部.{0,12}(?:黑名单|实体清单)/i;
  // Pair list verbs with an official list in the same clause, keeping initials like "U.S." intact.
  const hasListChange = text.split(/[。；;!\n|]|(?<!\b[A-Z])\.(?=\s|$)/).some(clause =>
    mentionsOfficialList(clause) && LIST_CHANGE_RE.test(clause),
  ) || geoBlacklist.test(text);
  // Hormuz alone is a location. Generic actions like "expand routes" also occur in routine shipping news.
  const isHormuz = /\bhormuz\b|霍尔木兹/i.test(text);
  const hormuzIncident = isHormuz && text.split(/[,，;；。|]/).some(hasMaritimeIncident);
  const tariffChange = isTariffChange(text);
  // "军事打击" contains the action word "打击" itself. Require a separate reference to an attack.
  const reportedMilitaryStrike = /军事打击/.test(geoText) && /袭击/.test(geoText);
  const isPureCorporateAccident = cleanedHeadlines.some(isMaterialIndustrialAccident)
    && !/\b(?:strait\s+of\s+hormuz|red\s+sea|bab\s+el[- ]mandeb|suez\s+canal|persian\s+gulf|houthis?|iran|israel|ukraine|russia|drone\s+strikes?|missile\s+strikes?|air\s*strikes?)\b|霍尔木兹|红海|曼德海峡|苏伊士|波斯湾|胡塞|伊朗|以色列|俄乌|无人机|导弹|(?<!航)空袭/i.test(text);
  const energyChokepointTarget = /\b(?:red\s+sea|bab\s+el[- ]mandeb|suez\s+canal|persian\s+gulf|houthis?|(?:oil|crude|lng)\s+tankers?|oil\s+(?:facilit(?:y|ies)|pipelines?|fields?|terminals?)|pumping\s+stations?|refiner(?:y|ies))\b|红海|曼德海峡|苏伊士运河|波斯湾|胡塞(?:武装)?|油轮|输油(?:管道|管线|泵站|设施)|炼油(?:厂|设施)|油田|气田|天然气(?:公司|设施|管道)/i;
  const kineticDisruptionAction = /\b(?:attack(?:s|ed)?|strikes?|struck|hits?|hit\s+by|explosions?|explodes?|blasts?|mined?|on\s+fire|ablaze|seized?|hijack(?:ed)?|blockad(?:e[sd]?|ing)|drone\s+strikes?|missile\s+strikes?|shell(?:ed|ing)|sabotag(?:e[sd]?|ing)|halted?|disrupt(?:s|ed|ing)?|shut(?:s|ting)?\s+down)\b|袭击|遇袭|打击|击中|炮击|爆炸|触雷|起火|燃烧|扣押|劫持|封锁|中断|停产|关闭/i;
  const isEnergyChokepointConflict = !isSpeculativeKinetic && !isPureCorporateAccident && energyChokepointTarget.test(geoText) && kineticDisruptionAction.test(geoText);
  const hasGeoCore = hasListChange || tariffChange || hormuzIncident || isAirspaceIntercept || isMaritimeStrike || reportedMilitaryStrike || isEnergyChokepointConflict
    || (geoSubject.test(geoText) && geoAction.test(geoActionText));
  if (hasGeoCore && (!diplomaticReactionOnly.test(text) || concreteGeoEscalation.test(text) || reportedMilitaryStrike)) {
    const isCriticalGeo = isHormuz || tariffChange || isAirspaceIntercept || isMaritimeStrike || isEnergyChokepointConflict
      || /\b(?:tariffs?|air\s*strikes?|missile\s+strikes?|military\s+strikes?|precision\s+strikes?|opec\+?)\b|加征.*关税|(?<!航)空袭|导弹|军事打击|精确打击|美防长.*打击|美军.*打击|战机.*打击|摧毁.*军事设施|欧佩克.*减产/i.test(geoText);
    return {
      category: 'geopolitics_trade',
      baseScore: isCriticalGeo ? 84 : 78,
      legacyCategory: 'macro',
    };
  }

  // 4. Major Crypto Structural Shocks (ETF >$300M flow or approval, hack >$20M, SEC ruling, >=5% BTC/ETH move)
  const cryptoSubject = /\b(?:bitcoin|btc|ethereum|eth|crypto|spot\s+(?:bitcoin|btc|eth)\s+etf|binance|coinbase)\b|比特币|以太坊|加密(?:货币|资产)|现货\s*ETF/i;
  if (cryptoSubject.test(text)) {
    const isEtfFlow = /\b(?:etf|spot\s+etf)\b|现货\s*ETF/i.test(text)
      && (/\b(?:approves?|approved|rejects?|rejected|outflows?|inflows?)\b|获批|批准|净流出|净流入|流出|流入/i.test(text))
      && (dollarMillions >= 300 || /\b(?:approves?|approved|rejects?|rejected)\b|获批|批准/i.test(text));
    const isMajorHack = /\b(?:hack(?:ed)?|exploit(?:ed)?|stolen|breach)\b|黑客|被盗|攻击/i.test(text)
      && dollarMillions >= 20
      && !STALE_RETROSPECTIVE_HACK_RE.test(text);
    const isSecCrypto = /\b(?:sec|cftc|doj)\b|监管|证监会/i.test(text) && /\b(?:approves?|rejects?|sues?|charges?|ruling|settlement|enforcement)\b|获批|起诉|裁决|和解|执法/i.test(text);
    const isBigMove = hasCryptoSpotMajorMove5Pct(text);
    if (isEtfFlow || isMajorHack || isSecCrypto || isBigMove) {
      return {
        category: 'crypto_shock',
        baseScore: isEtfFlow || isMajorHack ? 84 : 78,
        legacyCategory: 'market',
      };
    }
  }

  // 5. Mega-Cap / Major Corporate Catalysts (earnings, guidance, M&A, buyback, antitrust/SEC/FDA, bankruptcy, >=5% move)
  const appleFutures = hasAppleFuturesContext(text);
  const isMegaCap = hasMegaCap(text, appleFutures);
  // Resolve filings before incidental earnings figures and the generic “立案调查” fallback.
  if (text.includes('立案') && /证监[会局]/u.test(text)) {
    const filing = text.replace(/\s+/gu, '');
    if (CSRC_FILING_EXCLUSIONS.some(pattern => pattern.test(filing))) {
      return null;
    }
    if (CSRC_FILED_RE.test(filing) || CSRC_NOTICE_RE.test(filing) || CSRC_DECISION_RE.test(filing)) {
      return corporateHardEvent(isMegaCap);
    }
  }

  if (cleanedHeadlines.some(isMaterialIndustrialAccident)) {
    return { category: 'corporate_catalyst', baseScore: 78, legacyCategory: 'catalyst' };
  }

  // A quantified loss may also mention net profit. Keep the hard-event score in that case.
  const hasCorporateCriminalEvent = cleanedHeadlines.some(isCorporateCriminalEvent);

  // Exclude macro aggregate sales releases (home/retail/auto sales), aspirational revenue-target PR, routine contract-impact disclaimers, and third-party industry shipment trackers.
  const isIndustryResearchTracker = /^(?:omdia|idc|gartner|counterpoint|canalys|trendforce|cinno|sigmaintell|questmobile|sensor\s*tower|dell['’]?oro|rho\s*motion|sne\s*research|wood\s*mackenzie|statista|(?:研究|调研|咨询|分析|行业|市场(?:研究|调研)?|数据)?机构|research\s+firm|industry\s+tracker)\s*[:：]|^(?:据|根据)\s*(?:omdia|idc|gartner|counterpoint|canalys|trendforce|cinno|sigmaintell|questmobile|sensor\s*tower|(?:研究|调研|咨询|分析|行业|市场(?:研究|调研)?|数据)?机构)/iu.test(text);
  const isIndustryAggregateShipments = /(?:全球|中国|国内|欧洲|北美|亚太|全行业|行业)\s*(?:[a-z0-9\u4e00-\u9fff-]{1,20})?(?:出货量|销量|销售额|装机量)\s*(?:同比|环比|增长|下滑|下降)|(?:晶圆代工(?:\d+(?:\.\d+)?)?|半导体|芯片|存储|内存|面板|光伏|锂电|动力电池|行业|全行业)\s*(?:总)?(?:营收|收入|产值|销售额|市场规模)\s*(?:达|达到|突破|同比|环比|增长|下滑|下降|为)|\b(?:global|worldwide|industry|foundry)\s+(?:[a-z0-9.-]+\s+){0,4}(?:shipments?|deliveries|sales|revenues?|market\s+size)\b/iu.test(text);
  const corpEarningsText = text
    .replace(
      /(?:^|\|\s*|[，,;；]\s*)(?:尽管|虽然|纵然|哪怕)[^，,;；|]*(?:[，,;；]|(?=\|)|$)|\b(?:despite|in\s+spite\s+of)\s+[^,;|]*(?:,|;|\||$)/gi,
      ' ',
    )
    .replace(
      /\b(?:pending\s+home|existing\s+home|new\s+home|home|retail|auto|vehicle)\s+sales\b|\b(?:retail\s+)?(?:jgb|treasur(?:y|ies)|sovereign|government\s+bond)s?\s+sales\b|(?:待售房屋|成屋签约|成屋|新屋|房屋|零售|汽车)\s*销售|(?:jgb|国债|主权债|地方债)\s*零售额?|\brevenue\s+targets?\b|收入目标|(?:even\s+as|despite)\b[^.;|]*\brevenue\s+growth\s+slows?\b|\bslowing\s+revenue\s+growth\b|收入增长放缓/gi,
      ' ',
    )
    .replace(
      /\b(?:s&p(?:\s*500)?|nasdaq(?:\s*100)?|dow(?:\s+jones)?|russell\s*2000|index|market)(?:['’]s)?\s+(?:earnings|profits?)(?:\s+growth)?\b|(?:标普|标准普尔)(?:\s*500)?(?:指数)?(?:的)?(?:盈利|利润|业绩)(?:增长)?|(?:纳指|道指|大盘|指数)(?:的)?(?:盈利|利润)(?:增长)?/gi,
      ' ',
    )
    .replace(
      /(?:预计|预期|有望)(?:将)?对.{0,24}(?:公司)?(?:未来|后续|\d{4}年(?:度)?)?(?:经营)?业绩产生.{0,12}影响|(?:未产生|尚未实现规模化|未形成|不产生).{0,12}(?:营业)?收入|未对(?:公司)?利润形成贡献|占(?:公司)?(?:营业)?收入比例(?:较低|较小|极低)|\bexpected\s+to\s+(?:positively\s+)?impact\s+(?:future\s+)?(?:earnings|results|revenue)\b/gi,
      ' ',
    )
    .replace(
      /尽管.{0,24}(?:销售额|营收|收入)达.{0,24}[，,]|\bdespite\s+(?:\$?\d[\d,.]*\s*(?:trillion|tn|t|billion|bn|b|million|mn|m)?\s+(?:in\s+)?)?(?:[a-z]+\s+){0,2}(?:sales|revenues?)\b/gi,
      ' ',
    )
    .replace(
      /(?:尽管|虽然)[^，,。|]{0,40}(?:销售额|营收|收入)[^，,。|]{0,24}(?:达|高达|超过|为)[^，,。|]{0,24}(?:[，,]|$)|\b(?:despite|amid)\s+(?:[$€£¥]?\d[\d,.]*\s*(?:trillion|billion|million|tn|bn|m|b)?\s+(?:in\s+)?)?(?:[a-z]+\s+){0,3}(?:sales|revenue|revenues)\b/gi,
      ' ',
    )
    .replace(
      /\b(?:with|on)\s+(?:just\s+|only\s+)?\d+(?:\.\d+)?\s*%\s+of\s+(?:its\s+|their\s+)?(?:revenues?|sales|earnings|profits?)\b|\bat\s+\d+(?:\.\d+)?\s*(?:x|times)\s+(?:forward\s+|trailing\s+)?(?:\d{4}\s+)?(?:earnings|revenues?|sales|ebitda)\b|(?:营收|收入|利润|净利润)(?:仅|只有|不足|占|仅为后者的).{0,12}\d+(?:\.\d+)?\s*[%％]|(?:市盈率|市销率)\s*\d+(?:\.\d+)?\s*倍/gi,
      ' ',
    );
  const isRoutineTaxFiling = (/\bpays?\s+(?:[$€£¥]?\d[\d,.]*\s*(?:million|billion|mn|bn|m|b)?\s+)?(?:[a-z]+\s+){0,2}tax(?:es)?\b|缴纳[^，,。|]{0,24}税/i.test(corpEarningsText))
    && !/\b(?:earnings|guidance|\beps\b|beats?|miss(?:es)?|q[1-4])\b|财报|业绩|指引|每股收益|超预期|不及预期|同比|环比/i.test(corpEarningsText);
  const earningsSubject = /\b(?:earnings|revenues?|guidance|\beps\b|sales|deliveries|shipments|profit)\b|营收|净利|利润(?!率)|每股收益|业绩|财报|指引|销售额|交付量|出货量/i;
  const earningsEvidence = /\b(?:reports?|beats?|miss(?:es)?|raises?|cuts?|lowers?|grew|growth|rises?|falls?|drops?|warns?|tops?|topping|surpasses?|surpassing)\b|增长|下降|同比|环比|上调|下调|扭亏|亏损|超预期|超出预期|不及预期|突破|公布|发布|\d[\d,.]*\s*(?:%|％|亿|million|billion)/i;
  const concreteEarningsEvidence =
    /\b(?:beats?|miss(?:es)?|tops?|topping|surpasses?|surpassing|guidance|q[1-4]|fy\d{2,4}|quarterly|full[- ]year|y\/y|yoy|q\/q|qoq|profit\s+warning)\b|\b(?:raises?|cuts?|lowers?|warns?\s+on)\s+(?:[a-z0-9'.&-]+\s+){0,3}(?:guidance|outlook|earnings|revenue|profit|sales|eps|deliveries)\b|\d[\d,.]*\s*(?:%|％|bps|亿|万|million|billion|trillion|美元|港元|元|\bbn\b|\bmn\b)|[$€£¥]\s*\d/i.test(corpEarningsText)
    || /同比|环比|超预期|超出预期|不及预期|低于预期|上调(?:业绩|营收|盈利)?指引|下调(?:业绩|营收|盈利)?指引|财报|业绩预告|业绩快报|扭亏|首亏|预亏|预增|盈警|盈喜|第[一二三四]季度|一季报|中报|三季报|年报/i.test(corpEarningsText);
  const isRoutineEarningsMoveWrap = ROUTINE_EARNINGS_MOVE_WRAP_RE.test(text)
    && !CONCRETE_EARNINGS_MARKER_RE.test(text)
    && !hasMajorPriceMove5Pct(text);
  const isUnquantifiedStockMoveRecap = !concreteEarningsEvidence
    && /(?:股价|股票|\b(?:stock|shares?)\b).{0,24}(?:上涨|下跌|攀升|走高|走低|收涨|收跌|微涨|微跌|\b(?:climbs?|rises?|gains?|edges?|slips?|dips?|falls?|drops?|ticks?)\b)|(?:上涨|下跌|攀升|走高|走低|收涨|收跌|\b(?:climbs?|rises?|gains?|slips?|dips?|falls?|drops?)\b).{0,24}(?:股价|股票|\b(?:stock|shares?)\b)/i.test(corpEarningsText);
  if (!hasCorporateCriminalEvent
    && !isRoutineTaxFiling
    && !isRoutineEarningsMoveWrap
    && !isUnquantifiedStockMoveRecap
    && !INDEX_EARNINGS_PUNDIT_RE.test(text)
    && (isMegaCap || (!isIndustryResearchTracker && !isIndustryAggregateShipments))
    && earningsSubject.test(corpEarningsText)
    && earningsEvidence.test(corpEarningsText)) {
    const hasGuidanceOrBigMove = /\bguidance\b|指引/i.test(corpEarningsText) || hasMajorPriceMove5Pct(text);
    const baseScore = (isMegaCap && concreteEarningsEvidence)
      ? 82
      : ((hasGuidanceOrBigMove || dollarMillions >= 1000) && concreteEarningsEvidence)
        ? 76
        : 58;
    return {
      category: 'corporate_catalyst',
      baseScore,
      legacyCategory: 'earnings',
    };
  }

  const primaryIssuerText = text.replace(PASSIVE_SUBSCRIBER_CLAUSE_RE, '');
  const isPrimaryMegaCap = hasMegaCap(primaryIssuerText, appleFutures);

  // A franchisee's filing isn't the brand's bankruptcy. Keep other catalysts in either headline.
  const textWithoutFranchiseeFilings = text
    .replace(/\b(?:franchisees?|franchise\s+(?:operators?|owners?))\s+(?:(?:will|to|formally|officially)\s+)*files?\s+for\s+bankruptcy\b/gi, ' ')
    .replace(/(?:特许经营商|加盟商)\s*(?:(?:已|将|拟|宣布|正式|向法院|于|在|\d+\s*[年月日])\s*)*申请破产/g, ' ');
  // Strip only the disclaimer so a separate catalyst in the same headline can still qualify.
  const negatedControlChange = /(?:不涉及|不构成|(?:不会?|未|没有)(?:发生|导致|引起|造成)|不存在|没有|无)(?:上市公司|公司)?(?:控股股东[及和、])?(?:控制权|实际控制人|实控人)(?:发生)?变更|\b(?:no|without(?:\s+(?:a|any))?|not\s+(?:result\s+in|constitute)\s+a)\s+change\s+of\s+control\b/gi;
  // Strip negated regulatory/delisting/investigation clauses, routine antitrust merger clearances,
  // and judicial guiding-case roundups so non-adverse clearances or court bulletins never trigger false alerts.
  // Also strip non-financial local bureau investigations into unnamed entities (e.g. municipal postal probes).
  const hasListedInvestigationTarget = Boolean(item?.symbols?.length)
    || isMegaCap
    || LISTED_INVESTIGATION_SUBJECT_RE.test(text);
  const isNonMarketLocalInvestigation = !FINANCIAL_OR_MARKET_REGULATOR_RE.test(text)
    && !hasListedInvestigationTarget
    && (NON_MARKET_ENFORCEMENT_AGENCY_RE.test(text) || UNNAMED_LOCAL_ENFORCEMENT_TARGET_RE.test(text));
  let corpEventText = textWithoutFranchiseeFilings.replace(negatedControlChange, ' ').replace(
    /(?:未|尚未|暂未|未能|没有|不予|拒绝|驳回)\s*获批(?:准)?|获批\s*(?:出口|进口|采购)?\s*(?:武器装备|武器|军火|军售|军备|国防预算|财政预算|拨款|对外援助)|(?:\d{4}年|全年|年内)\s*获批\s*(?:出口|进口).{0,24}(?:总额|规模|金额)创(?:历史)?新高|(?:任职资格)?获批(?:担任|出任|任).{0,30}(?:总裁|副总裁|董事长|副董事长|行长|副行长|总经理|副总经理|董事|独立董事|监事|首席|助理|负责人|CEO|CFO|董秘|财务总监)|.{0,12}任职资格获批|(?:未|尚未|暂未|未能|没有)\s*(?:收到|取得|形成|出具|获得).{0,16}(?:立案告知书|立案调查|证监会立案|调查|核查|监管|行政处罚(?:事先)?告知书|行政处罚决定书|市场禁入决定书).{0,12}(?:最终)?(?:结论|结果|通知|决定)?|(?:未|尚未|没有)\s*受到.{0,8}行政处罚|(?:撤销|免予|不予).{0,8}行政处罚|(?:未获|不予|驳回|撤回).{0,16}(?:重整计划|重整申请)|(?:重整计划|重整申请).{0,12}(?:未获批准|被驳回|未获通过|被撤回)|(?:未|尚未|并未)\s*(?:展开|启动|发起)\s*调查|(?:不会|免于|避免|无需|不至于|暂不|拟不|撤回|取消).{0,16}(?:退市|终止上市|破产|停牌|违约(?!金)|展期失败|展期受阻)|(?:未被|未遭|尚未被|没有被|解除|免予).{0,10}(?:刑事拘留|刑拘|留置|监视居住|批捕|逮捕|采取强制措施|带走调查)|(?:年内|今年以来|全年|累计|共有?|已有?)\s*\d+\s*(?:家|只|股)(?:公司|股票)?(?:退市|被摘牌|摘牌|终止上市)|经营者集中反垄断审查不实施进一步审查(?:决定书)?|反垄断审查(?:不实施进一步审查|不予禁止|无条件批准|获通过)|(?:涉.{0,24})?(?:上市公司)?退市等.{0,12}(?:最高法|最高检|法院).{0,16}(?:发布|印发).{0,12}(?:指导性?案例|典型案例)|(?:最高法|最高检|法院).{0,16}(?:发布|印发).{0,12}(?:指导性?案例|典型案例).{0,24}(?:上市公司)?退市|\b(?:not\s+approved|not\s+(?:detained|arrested|indicted|charged)|approved\s+(?:to\s+serve\s+as|as)\s+(?:president|ceo|cfo|chair(?:man)?|director|general\s+manager)|will\s+not\s+be\s+delisted|withdraws?\s+delisting|avoids?\s+(?:delisting|bankruptcy|default)|not\s+under\s+investigation|has\s+not\s+(?:yet\s+)?received\s+(?:the\s+)?(?:final\s+)?(?:conclusion|outcome|result)\s+(?:of|from)\s+(?:the\s+)?investigation|(?:clears?|receives?\s+unconditional|granted)\s+antitrust\s+(?:review|clearance|approval))\b/gi,
    '',
  ).replace(
    /(?:获批|批准|同意|通过|正式)?\s*(?:正式)?(?:开展|进行|启动|进入)?\s*(?<![A-Za-z0-9IⅠ])(?:I{1,2}|[12]|一|二|Ⅰ|Ⅱ)(?![A-Za-z0-9IⅠ])\s*期(?:[\u4e00-\u9fff]{0,8})?临床(?:试验|研究)|临床试验(?:默示)?许可|\bphase\s+(?:i{1,2}|[12])\s+(?:clinical\s+)?(?:trials?|stud(?:y|ies))\b/gi,
    '',
  ).replace(/[^。；;|\n]+/g, stripRoutineShareActionHalts);
  // Routine single-session <1 RMB par-value delisting risk notices are not an actual exchange delisting decision.
  if (!ACTUAL_DELISTING_DECISION_RE.test(text)) {
    corpEventText = corpEventText.replace(ROUTINE_PENNY_DELISTING_RISK_RE, '');
  }
  // Routine non-mega-cap IND clinical trial initiations and supplementary/generic/API filings are not material catalysts
  // unless accompanied by a pivotal Phase III readout or innovative/overseas registration approval.
  if (dollarMillions < 1000 && !isPrimaryMegaCap && !PIVOTAL_OR_NDA_PHARMA_RE.test(text) && !MATERIAL_DRUG_CATALYST_RE.test(text.replace(/临床试验/g, ''))) {
    corpEventText = corpEventText.replace(ROUTINE_NMPA_PHARMA_APPROVAL_RE, '');
  }
  if (ROUTINE_NMPA_API_OR_GENERIC_RE.test(text)
    && !MATERIAL_DRUG_CATALYST_RE.test(text)
    && !isPrimaryMegaCap
    && dollarMillions < 1000) {
    corpEventText = corpEventText.replace(/获批(?:注册|上市|准)?/g, ' ');
  }
  if (dollarMillions < 1000 && !isPrimaryMegaCap) {
    corpEventText = corpEventText.replace(ROUTINE_PLACEMENT_APPROVAL_RE, '');
    if (!MATERIAL_HALT_CATALYST_RE.test(corpEventText)) {
      corpEventText = corpEventText.replace(ROUTINE_SHORT_HALT_RE, '');
    }
  }
  const isOrderlyChairSuccession = !isPrimaryMegaCap && !hasMajorPriceMove5Pct(text) && ORDERLY_CHAIR_SUCCESSION_RE.test(text);
  ORDERLY_CHAIR_SUCCESSION_RE.lastIndex = 0;
  if (isOrderlyChairSuccession) {
    corpEventText = corpEventText.replace(ORDERLY_CHAIR_SUCCESSION_RE, '');
  }
  if (
    dollarMillions < 1000
    && !isPrimaryMegaCap
    && CONVERSION_OR_RECORD_DATE_CONTEXT_RE.test(corpEventText)
    && !MATERIAL_HALT_REASON_RE.test(corpEventText)
  ) {
    corpEventText = corpEventText.replace(ROUTINE_ONE_DAY_OPERATIONAL_HALT_RE, '');
  }
  if (isNonMarketLocalInvestigation) {
    corpEventText = corpEventText.replace(/立案调查/g, '');
  }
  const dealShareCountText = text.replace(
    /总股本(?:减少|变更|增加|变动|由[^，。；\s]{1,12})?(?:至|为)\s*\d+(?:\.\d+)?\s*亿股/g,
    ' ',
  );
  const hasExplicitMonetarySize = dollarMillions > 0;
  const hasBigSize = dollarMillions >= 1000
    || (!hasExplicitMonetarySize && /\b\d+(?:\.\d+)?\s*(?:亿股|billion(?!\s*(?:shares?|yen|jpy|krw|won)\b))\b|\d+\s*亿股/i.test(dealShareCountText));
  const isMaterialDeal = hasBigSize || isPrimaryMegaCap;
  const materialAcquisition = isMaterialDeal && hasCorporateAcquireCatalyst(corpEventText, dollarMillions);
  // Guard "违约" with negative lookahead so contractual liquidated damages ("违约金"/"违约赔付") don't masquerade as debt default.
  const corpHardEvent = /\b(?:files?\s+for\s+bankruptcy|trading\s+halt(?:ed)?|delisted|(?:bond|debt)\s+default|missed\s+(?:bond\s+|interest\s+|debt\s+)?payment|grace\s+period|(?:ceo|cfo)\s+(?:resigns?|steps?\s+down)|(?:founder|chairman|ceo|cfo|controlling\s+shareholder)\b.{0,32}\b(?:detained|arrested|indicted)|(?:sec|fda|doj|ftc)\s+(?:approves?|rejects?|sues?|charges?|opens?\s+investigation|antitrust|subpoenas?)|(?:senate|house|congress(?:ional)?)\s+(?:approves?|rejects?|sues?|charges?|opens?\s+investigation|antitrust)|phase\s+(?:iii|3)\s+.{0,50}(?:data|results))\b|(?:纳入|进入|剔除|调出).{0,10}(?:标普500|纳斯达克\s*100|恒生指数)|获批|立案调查|行政处罚事先告知书|(?:证监会|证监局|监管局|金融监管).{0,16}行政处罚(?:决定书|告知书)|(?:证券)?市场禁入决定书|重整计划获(?:法院)?裁定批准|法院裁定批准.{0,16}重整计划|法院裁定受理.{0,16}重整(?:申请)?|反垄断|申请破产|暂停交易|停牌|复牌|禁令生效|违约(?!金|赔|赔偿|责任|条款)|展期(?:受阻|失败)|宽限期|未能(?:按期)?兑付|监管机构.{0,24}(?:传唤|立案调查)|(?:参议院|众议院|国会|委员会).{0,24}立案调查|(?:实际控制人|实控人|控股股东|董事长|副董事长|总经理|总裁|首席执行官|CEO|CFO|董秘).{0,32}(?:刑事拘留|刑拘|留置|监视居住|批捕|逮捕|采取强制措施|带走调查)/i;
  const corpProsecutorCharge = /(?:\b(?:prosecutors?|justice\s+department|attorney\s+general)\b.{0,24}\b(?:charges?|indicts?|sues?)\b|(?:检察官|检方|检察院|司法部).{0,24}(?:指控|起诉|提起公诉|提起诉讼)|向.{1,24}提起诉讼)/i;
  const corpChargeScope = /\b(?:fraud|accounting|insider\s+trading|antitrust|export|sanctions?|securities|chips?|semiconductor|ai\s+chips?|bribery)\b|芯片|内幕交易|财务造假|欺诈|反垄断|出口管制|制裁|挪用资金|职务侵占/i;
  const corpCyberAction = /\b(?:cyber[- ]?attack|ransomware|data\s+breach|hack(?:ed|ers?)?)\b|黑客入侵|遭黑客|网络攻击|遭攻击|被攻击|勒索软件|数据外泄|数据泄露/i;
  const corpCyberTarget = /\b(?:payment|payments?\s+giant|payment\s+accounts?|bank(?:ing)?(?:\s+(?:accounts?|systems?))?|card\s+details|transaction\s+data|trading\s+systems?|customer\s+data|clearinghouse|exchange|broker(?:age)?)\b|支付巨头|支付账户|银企直联|支付系统|交易系统|银行卡|交易数据|客户数据|金融机构|清算|交易所|券商/i;
  const corpCyberNonIncident = /\b(?:warns?\s+of|warning|risk|prevention|protection|denies|denied|no\s+evidence|unconfirmed|possible|attempted|blocked|prevented|thwarted)\b|否认|没有迹象|未发现|防范|防护|风险|冲击有多大|监管/i;
  const cyberClauses = text.split(/[。；;!\n|]|(?<=[^0-9])\.(?=\s|$)/);
  const hasTrackedEquityTarget = Boolean(item?.symbols?.length) || isPrimaryMegaCap;
  const trackedRegulatoryInvestigation = hasTrackedEquityTarget
    && !NON_MARKET_ENFORCEMENT_AGENCY_RE.test(text)
    && /(?:\b(?:new|opens?|launches?|initiates?|faces?)\s+(?:a\s+|an\s+|new\s+)?investigation\b|新调查|展开调查|启动调查|发起调查|遭到调查)/i.test(corpEventText);
  const controlChange = /(?:控制权|实际控制人|实控人)(?:拟|将|已)?(?:发生)?变更|\bchange\s+of\s+control\b/i;
  if (
    corpHardEvent.test(corpEventText)
    || (dollarMillions >= 1000 && corpEventText.split(CORPORATE_CLAUSE_BREAK_RE).some(isMajorLegalOutcome))
    || (corpProsecutorCharge.test(corpEventText) && (isPrimaryMegaCap || corpChargeScope.test(corpEventText)))
    || (corpCyberAction.test(text) && corpCyberTarget.test(text) && !corpCyberNonIncident.test(text))
    || cyberClauses.some(isMegaCapCyberIncident)
    || trackedRegulatoryInvestigation
    || isMaterialRecall(corpEventText, appleFutures)
    || materialAcquisition
    || hasCorporateCriminalEvent
    || hasStockDelisting(corpEventText)
    || controlChange.test(corpEventText)
    || (!isOrderlyChairSuccession && hasChineseExecutiveDeparture(rawText))
    || (LEGISLATIVE_SUBPOENA_RE.test(corpEventText) && CORP_SUBPOENA_CONTEXT_RE.test(corpEventText))
  ) {
    return corporateHardEvent(isPrimaryMegaCap);
  }

  const sovereignInvestmentPledge = /(?:部长|总理|总统|minister|goyal).{0,24}(?:表示|称|says)|(?:加拿大|印度|沙特|阿联酋|卡塔尔|韩国|日本|中国|美国|欧盟|英国).{0,12}(?:承诺|宣布).{0,16}投资|(?:加拿大|印度|沙特|阿联酋|卡塔尔|韩国|日本|中国|美国|欧盟|英国)(?:政府|当局|官方)?(?:已|正|将)?\s*(?:计划|拟|考虑|准备).{0,16}投资|\b(?:japan|china|u\.?s\.?|united\s+states|india|canada|saudi\s+arabia|uae|qatar|south\s+korea|uk|britain|eu|european\s+union)\s+(?:eyes|plans?\s+to\s+invest|pledges?\s+to\s+invest|commits?\s+to\s+invest)\b/i.test(text);
  const majorCapexInvestment = hasBigSize
    && !sovereignInvestmentPledge
    && (
      /投建|向.{0,24}投资|宣布.{0,12}投资|投资(?:\s*(?:约|不超过?|超过?|逾|近))?\s*\d/.test(text)
      || (/\binvest(?:s|ed|ing|ment)?\b|投资|建厂/i.test(text)
        && /\b(?:to\s+invest|invests?|announces?|commits?|plans?\s+to\s+build)\b/i.test(text))
    )
    && !hasOnlyTargetValuation(text);
  if (majorCapexInvestment) {
    return {
      category: 'corporate_catalyst',
      baseScore: 82,
      legacyCategory: 'catalyst',
    };
  }

  // City and outlet sign-ups alone are PR. Keep independent orders, contracts and capital events in the same headline.
  const networkExpansion = /开业|开店|门店|网点|服务站|服务网络|服务中心|体验店|直营店|加盟店|旗舰店|[充换]电站|[\d一二三四五六七八九十百千万两多]\s*(?:个\s*)?城|城市签约/;
  // Preserve billion-yuan signings without changing the general deal or capex scoring thresholds.
  const largeYuanAmount = /(?<![\d.])[1-9]\d+(?:\.\d+)?\s*亿(?:元|人民币)/;
  const corpDealText = (dollarMillions < 1000 && !isPrimaryMegaCap
    ? text.replace(ROUTINE_PLACEMENT_APPROVAL_RE, ' ')
    : text
  ).replace(NON_BINDING_ORDER_DISCLAIMER_RE, ' ');
  const dealEvidenceText = corpDealText
    // In "shares close the year up 20%", "close" refers to the market session.
    .replace(EN_PERIOD_CLOSE_RE, ' ')
    .replace(
      /(?:披露)?计划\s*(?:向[^，。]{1,30})?(?:下达|采购|订购|购买|签署)|\b(?:discloses?|announces?)\s+plans?\s+to\s+(?:place|order|buy|purchase|sign)\b/gi,
      ' ',
    )
    .replace(
      /(?:新闻|内容|版权|专利|IP|数据|品牌|商标)?授权(?:合同|协议|费|年费|许可)|(?:新闻|内容|版权|专利|IP|数据|品牌|商标)授权/gi,
      ' ',
    );
  const dealText = !hasBigSize && networkExpansion.test(corpDealText) && !largeYuanAmount.test(corpDealText)
    ? corpDealText.replace(/签约|加盟合同/g, ' ')
    : corpDealText;
  const structuralDealSubject = /\b(?:acquisition|merger|buyout|buyback|repurchase|dividend|offering|shares?|layoffs?|recall|\bipo\b)\b|收购|并购|合并|回购|分红|派息|增发|发行|新股|融资|上市|裁员|召回/i;
  const licensingDealSubject = /\b(?:licens(?:e[sd]?|ing)\s+(?:deal|agreement|contract|pact)|patent\s+(?:deal|agreement)|ip\s+(?:deal|agreement))\b|许可协议|授权协议|许可合同|授权合同/i;
  const commercialDealSubject = /\b(?:contract|order|deal)\b|中标|签约|订单|合同/i;
  const dealEvidence = /\b(?:announces?|approves?|authorizes?|agrees?|completes?|closes?|files?|declares?|launches?|wins?|signs?|cancels?)\b|宣布|完成|批准|授权|通过|签署|签订|获得|达成|启动|终止|取消|披露|申请/i;
  const isStructuralDeal = structuralDealSubject.test(dealText);
  const isLicensingOnly = !isStructuralDeal && licensingDealSubject.test(dealText);
  // A disclosed contract penalty alone is not a new commercial deal.
  const isCommercialDealOnly = !isStructuralDeal && !isLicensingOnly
    && dealText.split(CORPORATE_CLAUSE_BREAK_RE).some(clause =>
      commercialDealSubject.test(clause) && !CONTRACTUAL_DAMAGES_RE.test(clause),
    );
  const isSubBillionExplicit = dollarMillions > 0 && dollarMillions < 1000;
  const plannedBigMa = hasBigSize
    && !sovereignInvestmentPledge
    && /(?:收购|并购|合并|\b(?:acquisition|merger|buyout)\b)/i.test(dealText)
    && /(?:计划|拟|将)\s*(?:收购|并购|合并)|(?:拟|计划)\s*(?:投入|出资|斥资)/i.test(dealText);
  const isLeadCommercialMegaCap = isCommercialDealOnly
    && !isSubBillionExplicit
    && hasMegaCap(primaryIssuerText.replace(/\bwith\s+[^,.;|]+/gi, ' '), appleFutures);
  const qualifiesForDeal = hasBigSize
    || (isStructuralDeal && isPrimaryMegaCap)
    || isLeadCommercialMegaCap;
  if ((isStructuralDeal || isLicensingOnly || isCommercialDealOnly) && (dealEvidence.test(dealEvidenceText) || plannedBigMa) && qualifiesForDeal) {
    return {
      category: 'corporate_catalyst',
      baseScore: hasBigSize ? 82 : 77,
      legacyCategory: 'catalyst',
    };
  }

  if (hasClauseMajorPriceMove(headlines, appleFutures)) {
    return {
      category: 'corporate_catalyst',
      baseScore: isMegaCap ? 80 : 76,
      legacyCategory: 'market',
    };
  }

  return null;
}

// ─── Public API ─────────────────────────────────────────────────────────────────

export function scoreNewsImportance(item: Partial<NewsItem>): NewsImportanceScore {
  const { sourceTier, authorityBonus } = classifySourceAuthority(item);

  if (isDemoNews(item)) {
    return {
      score: 0,
      tier: 'low',
      pushEligible: false,
      rejectReason: 'demo',
      sourceTier,
      authorityBonus,
    };
  }

  const headlines = extractPriorityHeadlines(item);
  if (!headlines.length) {
    return {
      score: 0,
      tier: 'low',
      pushEligible: false,
      rejectReason: 'missing_title',
      sourceTier,
      authorityBonus,
    };
  }

  const noiseReason = matchHardNoise(item);
  if (noiseReason) {
    return {
      score: 10,
      tier: 'low',
      pushEligible: false,
      rejectReason: noiseReason,
      sourceTier,
      authorityBonus,
    };
  }

  const sourceAndUrl = `${item.source || ''} ${item.url || ''}`;
  if (RETAIL_PUNDIT_PUSH_BLOCK_RE.test(sourceAndUrl)) {
    return {
      score: 20,
      tier: 'low',
      pushEligible: false,
      rejectReason: 'retail_opinion_source',
      sourceTier,
      authorityBonus,
    };
  }

  const pushOriginText = `${item.source || ''}\n${item.url || ''}\n${headlines.join('\n')}`;
  if (SYNDICATED_RETAIL_BLOG_PUSH_RE.test(pushOriginText)) {
    return {
      score: 15,
      tier: 'low',
      pushEligible: false,
      rejectReason: 'syndicated_retail_blog',
      sourceTier,
      authorityBonus,
    };
  }

  // Run baseline browser filter (with VIP bypass stripped so VIP must also pass noise checks)
  const cleanedHeadlines = headlines.map(stripHeadlineDecorations);
  const speculationHeadlines = extractHeadlines(item).map(stripHeadlineDecorations);
  const isSpeculativeHeadline = (h: string): boolean =>
    PUSH_SPECULATION_RE.test(h.replace(CB_MINUTES_SUPPORT_RE, ' '))
    || PRE_REPORT_PREVIEW_RE.test(h)
    || (mentionsOfficialList(h) && UNCONFIRMED_LIST_RE.test(h))
    || (TARIFF_OUTLOOK_RE.test(h) && isTariffChange(h))
    // A yield forecast can cite a rate cut and otherwise pass as a central-bank decision.
    || (G4_YIELD_SUBJECT_RE.test(h) && YIELD_FORECAST_RE.test(h))
    || FISCAL_PROJECTION_RE.test(h)
    || SELL_SIDE_BANK_PUNDIT_RE.test(h)
    || SELL_SIDE_BANK_WIRE_QUOTE_RE.test(h)
    || ANALYST_SALES_PROJECTION_RE.test(h)
    || MACRO_COMMENTARY_SPECULATION_RE.test(h)
    || POLITICAL_CB_JAWBONING_RE.test(h)
    || FORMER_CB_OFFICIAL_COMMENTARY_RE.test(h)
    || BANK_MACRO_FORECAST_RE.test(h)
    || CB_FORECAST_SPECULATION_RE.test(h)
    || (CB_MEETING_PREVIEW_RE.test(h) && (EXPLICIT_G5_CB_RE.test(h) || /央行|\bcentral\s+bank\b/i.test(h)))
    || UNDECIDED_POLICY_RE.test(h)
    || SELL_SIDE_ANALYST_UPSIDE_RE.test(h)
    || (/\bcould\b/i.test(h) && !DIRECT_LEADER_COULD_POLICY_RE.test(h));
  const nonVipProbe: Partial<NewsItem> = {
    ...item,
    source: item.source === 'vip_social' ? 'wire' : item.source,
    title: stripHeadlineDecorations(item.title || ''),
  };
  const baseCheck = checkBaselineQuality(nonVipProbe);
  if (!baseCheck.pass) {
    // The baseline labels "Analysts say ..." as commentary even for explicit tariff forecasts.
    const tariffForecast = baseCheck.reason === 'commentary_or_explainer'
      && cleanedHeadlines.some(h => isTariffChange(h) && isSpeculativeHeadline(h));
    return {
      score: 15,
      tier: 'low',
      pushEligible: false,
      rejectReason: tariffForecast ? 'speculation' : baseCheck.reason || 'low_signal',
      sourceTier,
      authorityBonus,
    };
  }

  // Reject speculative headlines across both translated titles and RSS original headlines unless it's a direct leader/official export-policy quote using "could"
  const hasSpeculation = speculationHeadlines.some(isSpeculativeHeadline)
    || EDITORIAL_FORECAST_CONTENT_RE.test(item.content || '');
  if (hasSpeculation) {
    return {
      score: 30,
      tier: 'low',
      pushEligible: false,
      rejectReason: 'speculation',
      sourceTier,
      authorityBonus,
    };
  }

  const coreMatch = matchCoreEvent(headlines, item);
  if (!coreMatch) {
    const isRateSpeculation = cleanedHeadlines.some(h => RATE_SPECULATION_PHRASE_RE.test(h));
    const score = isRateSpeculation ? 30 : Math.min(60, 40 + authorityBonus);
    return {
      score,
      tier: score >= 45 ? 'medium' : 'low',
      pushEligible: false,
      rejectReason: isRateSpeculation ? 'speculation' : 'no_core_catalyst',
      sourceTier,
      authorityBonus,
    };
  }

  // Compute deterministic score (0..100)
  let score = coreMatch.baseScore + authorityBonus;
  // Extra clarity bonus for concrete numeric figures (%, bps, $B+)
  const combinedClean = cleanedHeadlines.join(' ');
  if (/\d+(?:,\d{3})*(?:\.\d+)?\s*(?:%|％|bps|basis\s+points?|个?基点|billion|亿美元|万?亿(?:日元|欧元|英镑|港元))|(?:[$€£])\d+(?:,\d{3})*(?:\.\d+)?\s*(?:b|bn|t|tn)\b/i.test(combinedClean)) {
    score += 4;
  }
  score = Math.max(0, Math.min(100, score));

  const tier: ImportanceTier =
    score >= 90 ? 'critical'
      : score >= 75 ? 'high'
        : score >= 45 ? 'medium'
          : 'low';

  return {
    score,
    tier,
    pushEligible: score >= 75,
    coreEventCategory: coreMatch.category,
    sourceTier,
    authorityBonus,
  };
}

export function isHighSignalNews(item: Partial<NewsItem>): NewsQualityResult {
  if (isDemoNews(item)) return { pass: false, reason: 'demo' };
  const headlines = extractHeadlines(item);
  if (!headlines.length) return { pass: false, reason: 'missing_title' };
  const noiseReason = matchHardNoise(item);
  if (noiseReason) {
    return { pass: false, reason: noiseReason, category: 'commentary' };
  }
  if (isTickerOrQuoteStub(item)) {
    return { pass: false, reason: 'ticker_or_quote_stub' };
  }
  // Never grant VIP a free pass over commentary/explainer/speculative noise
  const isVip = item.source === 'vip_social' || /^\[VIP[·•・]/.test((item.title || '').trim());
  const probe: Partial<NewsItem> = isVip
    ? { ...item, source: 'wire', title: stripHeadlineDecorations(item.title || '') }
    : item;
  const result = checkBaselineQuality(probe);
  if (!result.pass) return result;
  if (isVip) {
    const scored = scoreNewsImportance(item);
    if (!scored.pushEligible) {
      return { pass: false, reason: scored.rejectReason || 'vip_non_core', category: 'commentary' };
    }
    return { pass: true, category: 'vip' };
  }
  return result;
}

export function priorityNews(item: Partial<NewsItem>): NewsQualityResult {
  const scored = scoreNewsImportance(item);
  if (!scored.pushEligible) {
    return { pass: false, reason: scored.rejectReason || 'below_push_threshold' };
  }
  const isVip = item.source === 'vip_social' || /^\[VIP[·•・]/.test((item.title || '').trim());
  if (isVip) return { pass: true, category: 'vip' };
  const categoryMap: Record<CoreEventCategory, NewsQualityResult['category']> = {
    central_bank: 'macro',
    macro_data: 'macro',
    geopolitics_trade: 'macro',
    corporate_catalyst: 'catalyst',
    crypto_shock: 'market',
  };
  return {
    pass: true,
    category: scored.coreEventCategory ? categoryMap[scored.coreEventCategory] : 'catalyst',
  };
}

export function filterHighSignalNews<T extends Partial<NewsItem>>(items: T[]): T[] {
  return items.filter(item => isHighSignalNews(item).pass);
}

// Keep the latest reports plus a few material events when the wire is noisy.
export function workbenchNews(items: NewsItem[]): NewsItem[] {
  const available = items.filter(item => !isDemoNews(item));
  const featured = new Set(available.filter(item => priorityNews(item).pass).slice(0, 10));
  const ordinary = available.filter(item => !featured.has(item)).slice(0, 30 - featured.size);
  const selected = new Set([...featured, ...ordinary]);
  return available.filter(item => selected.has(item));
}
