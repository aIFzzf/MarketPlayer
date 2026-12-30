import { createHash } from 'crypto';
import type { NewsItem } from '../../models/signal';
import { redisClient } from '../../db/redis';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const LEADING_DECORATION_RE = /^(?:(?:🔴|⚡|🚨|🔥|📢)\s*)+/u;
const VIP_PREFIX_RE = /^\[VIP[·•・][^\]]{1,24}\]\s*/iu;
const BREAKING_PREFIX_RE = /^(?:breaking(?:\s+news)?|exclusive|alert|update\s*\d*|flash|快讯|突发|打破|独家|更新)\s*[:：\-—–|｜]\s*/iu;
const BRACKET_TAG_RE = /^(?:【(?:快讯|突发|独家|重磅|财联社|华尔街见闻|金十)】\s*)+/u;
const BRACKETED_LEAD_RE = /^【([^】]{6,140})】/u;
const BOILERPLATE_BRACKET_TAGS = new Set([
  '快讯', '突发', '独家', '重磅', '财联社', '华尔街见闻', '金十',
  '提醒', '预告', '公告', '视频', '直播', '图解', '早报', '晚报', '午评', '收评',
]);

/** Extract the clean headline from Chinese wire flashes formatted as `【Headline】Body`. */
export function extractBracketedLeadHeadline(rawText: string): string | null {
  const stripped = (rawText || '').trim().replace(BRACKET_TAG_RE, '').trim();
  const match = stripped.match(BRACKETED_LEAD_RE);
  if (!match) return null;
  const lead = match[1].trim();
  const normalizedTag = lead.normalize('NFKC');
  if (lead.length < 6 || BOILERPLATE_BRACKET_TAGS.has(normalizedTag)) return null;
  return lead;
}

// Trailing outlet/publisher suffixes common in Google News, Yahoo, and syndicated RSS feeds.
const KNOWN_PUBLISHER_TAIL_RE = /\s+(?:[-–—|｜])\s+(?:reuters|bloomberg(?:\.com)?|cnbc|wsj|wall\s+street\s+journal|financial\s+times|ft|marketwatch|nikkei|scmp|ap|associated\s+press|barron'?s|yahoo!?\s+finance(?:\s+(?:canada|uk|u\.?k\.?|australia|singapore|india|hk|hong\s+kong))?|seeking\s+alpha|motley\s+fool|tradingview|facebook|wetm|whdh|news4jax|boston\s+herald|press\s+democrat|the\s+herald\s+journal|scranton\s+times[- ]tribune|miami\s+herald|wral|pbs(?:\s+news(?:\s*hour)?)?|us\s*news(?:\s*(?:&|and)\s*world\s*report)?|fxstreet|fx\s*news\s*group|路透社?|路透中文网|彭博社?|华尔街日报|金融时报|市场观察|财联社|华尔街见闻|迈阿密先驱报|密苏里州|《?南华早报》?|《?联合早报》?|《?日经亚洲》?|美国新闻与世界报道|雅虎财经|《?巴伦周刊》?)\s*$/iu;
const PIPE_COMMENT_TAIL_RE = /\s*[|｜]\s*(?:通过\s+ANC\s*24\/7.*|links?\s+to\s+full\s+story.*|[^|｜]{2,60})$/iu;
const GENERIC_PUBLISHER_DASH_RE = /\s+[-–—]\s+(《?[A-Za-z0-9\u4e00-\u9fff.'&!/ ]{2,42}》?)$/u;
const BY_AUTHOR_TAIL_RE = /\s+by\s+[A-Za-z0-9_.-]{2,32}\s*$/i;

export function stripHeadlineDecorations(rawTitle: string): string {
  let text = (rawTitle || '').normalize('NFKC').trim();
  if (!text) return '';

  // Strip leading tags/emojis/prefixes iteratively (e.g. "🔴 [VIP·特朗普] BREAKING: ...")
  for (let i = 0; i < 4; i++) {
    const next = text
      .replace(LEADING_DECORATION_RE, '')
      .replace(VIP_PREFIX_RE, '')
      .replace(BRACKET_TAG_RE, '')
      .replace(BREAKING_PREFIX_RE, '')
      .trim();
    if (next === text) break;
    text = next;
  }

  // Strip trailing publisher/source suffixes
  for (let i = 0; i < 3; i++) {
    let next = text.replace(KNOWN_PUBLISHER_TAIL_RE, '').trim();
    if (next === text && PIPE_COMMENT_TAIL_RE.test(next)) {
      const candidate = next.replace(PIPE_COMMENT_TAIL_RE, '').trim();
      if (candidate.length >= 8) next = candidate;
    }
    if (next === text) {
      const m = next.match(GENERIC_PUBLISHER_DASH_RE);
      if (m) {
        const tail = m[1].trim();
        const prefix = next.slice(0, m.index).trim();
        // Only strip trailing " - Outlet" when prefix is a full headline and tail doesn't look like financial data or a cited bill/report
        const tailLooksLikeData = /[%％$€£¥]|billion|million|trillion|bps|基点|亿|万|\d+\.\d+/i.test(tail);
        const hasBalancedGuillemets = (!tail.includes('《') && !tail.includes('》')) || /^《[^《》]+》$/u.test(tail);
        const looksLikeDocumentTitle = /^《.*(?:法案|报告|白皮书|条约|协议|条例|指南|纲要|20\d{2}).*》$/u.test(tail);
        if (prefix.length >= 10 && !tailLooksLikeData && hasBalancedGuillemets && !looksLikeDocumentTitle && tail.split(/\s+/).length <= 5) {
          next = prefix;
        }
      }
    }
    next = next.replace(BY_AUTHOR_TAIL_RE, '').trim();
    if (next === text) break;
    text = next;
  }

  return text
    .replace(/\s+/gu, ' ')
    .replace(/[。.!！]+$/u, '')
    .trim();
}

const MARKET_PREFIXES = [
  { market: 'a', prefix: 'A股' },
  { market: 'hk', prefix: '港股' },
  { market: 'us', prefix: '美股' },
];

function splitMarketPrefix(rawTitle: string) {
  const title = rawTitle.trim();
  const match = MARKET_PREFIXES.find(({ prefix }) => title.startsWith(prefix));
  const remainder = match ? title.slice(match.prefix.length).trimStart() : title;
  return { title, remainder, prefixMarket: match?.market };
}

export function buildMarketPrefixTitleVariants(rawTitle: string): string[] {
  const { title, remainder, prefixMarket } = splitMarketPrefix(rawTitle);
  if (stripHeadlineDecorations(remainder).length < 8) return [title];
  // Compare against stored titles verbatim. Never expand one explicit board into another.
  if (prefixMarket) return [title, remainder];
  return [title, ...MARKET_PREFIXES.map(({ prefix }) => prefix + title)];
}

export function stripLeadingMarketPrefix(rawTitle: string, market?: string): string {
  const { title, remainder, prefixMarket } = splitMarketPrefix(rawTitle);
  if (!prefixMarket || (market !== undefined && market !== prefixMarket)) return title;
  return stripHeadlineDecorations(remainder).length >= 8 ? remainder : title;
}

const BILINGUAL_CONCEPT_RULES: Array<[string, RegExp]> = [
  // Leaders / Officials
  ['trump', /\b(?:donald\s+)?trump\b|特朗普|川普|特习/i],
  ['xi', /\bxi(?:\s+jinping)?\b|习近平|特习/i],
  ['powell', /\b(?:jerome\s+)?powell\b|鲍威尔/i],
  ['warsh', /\b(?:kevin\s+)?warsh\b|沃什/i],
  ['musk', /\b(?:elon\s+)?musk\b|马斯克/i],
  ['bessent', /\b(?:scott\s+)?bessent\b|贝森特/i],
  ['lagarde', /\blagarde\b|拉加德/i],
  ['ueda', /\bueda\b|植田(?:和男)?|(?:日本央行|日央行|央行行长|行长)(?:的)?上田|上田(?:行长|表示|称|指出|认为|警告|强调|将)/i],
  ['stournaras', /\bstournaras\b|斯托纳拉斯/i],

  // Countries / Regions
  ['china', /\b(?:china|chinese|beijing|prc|sino)\b|中国|中國|北京(?!时间|時間)|中方|中概|中美(?!洲|元)|美中(?!不足)/i],
  ['us', /\b(?:united\s+states|u\.s\.a?\.?|us\b|america(?:n)?|washington|white\s+house|pentagon|u\.?s\.?\s+(?:military|forces))\b|美国|美國|美方|美军|美防长|五角大楼|华盛顿|華盛頓|白宫|白宮|中美(?!洲|元)|美中(?!不足)/i],
  ['eu', /\b(?:european\s+union|eurozone|eu\b)\b|欧盟|欧元区/i],
  ['netherlands', /\b(?:netherlands|dutch|amsterdam)\b|荷兰/i],
  ['japan', /\b(?:japan|japanese|tokyo)\b|日本|东京/i],
  ['iran', /\biran(?:ian)?\b|伊朗/i],
  ['israel', /\bisrael(?:i)?\b|以色列/i],
  ['russia', /\brussia(?:n)?\b|俄罗斯|俄方/i],
  ['ukraine', /\bukrain(?:e|ian)\b|\bkyiv\b|\bkiev\b|乌克兰|基辅/i],
  ['taiwan', /\btaiwan(?:ese)?\b|台湾/i],
  ['cuba', /\b(?:cuba(?:n)?|havana)\b|古巴|哈瓦那/i],
  ['singapore', /\bsingapore(?:an)?\b|新加坡/i],

  // Central banks / Institutions
  ['fed', /\b(?:federal\s+reserve|fomc|fed)\b|美联储|联储|议息/i],
  ['ecb', /\b(?:ecb|european\s+central\s+bank)\b|欧洲央行|欧央行/i],
  ['boj', /\b(?:boj|bank\s+of\s+japan)\b|日本央行|日央行/i],
  ['pboc', /\b(?:pboc|people'?s\s+bank\s+of\s+china)\b|中国央行|人民银行/i],
  ['boe', /\b(?:boe|bank\s+of\s+england)\b|英国央行/i],
  ['opec', /\bopec\+?\b|欧佩克/i],
  ['sec', /\bsec\b|美国证监会|证监会/i],
  ['fda', /\bfda\b/i],
  ['congress', /\b(?:senate|house(?:\s+of\s+representatives)?|congress(?:ional)?|lawmakers?|parliament)\b|参议院|众议院|国会|议员|议会/i],
  ['legislation', /\b(?:bills?|legislations?|lawmakers?)\b|法案|立法|一揽子计划/i],
  ['approve', /\b(?:approv(?:e[sd]?|ing)|enact(?:ed|s|ing)?)\b|(?:参议院|众议院|国会|议会|监管|sec|fda).{0,20}(?:批准|通过)|(?:批准|通过).{0,12}(?:法案|立法|议案|协议|交易|计划)|\b(?:senate|house|congress|parliament|lawmakers?)\b.{0,30}\bpass(?:ed|es|ing)?\b|\bpass(?:ed|es|ing)?\b.{0,20}\b(?:bill|legislation|act|package)\b|获批/i],

  // Mega-cap / Key Assets
  ['nvda', /\b(?:nvidia|nvda)\b|英伟达|辉达/i],
  ['aapl', /\b(?:apple|aapl)\b|苹果/i],
  ['tsla', /\b(?:tesla|tsla|robotaxi)\b|特斯拉/i],
  ['msft', /\b(?:microsoft|msft)\b|微软/i],
  ['googl', /\b(?:google|alphabet|googl)\b|谷歌/i],
  ['meta', /\b(?:meta\s+platforms|meta)\b/i],
  ['amzn', /\b(?:amazon|amzn|aws)\b|亚马逊/i],
  ['tsmc', /\b(?:tsmc|tsm)\b|台积电|台積電/i],
  ['amd', /\bamd\b/i],
  ['intel', /\b(?:intel|intc)\b|英特尔|英特爾/i],
  ['asml', /\basml\b|阿斯麦/i],
  ['tencent', /\btencent\b|腾讯|騰訊/i],
  ['baba', /\b(?:alibaba|baba)\b|阿里巴巴|阿里(?!山)/i],
  ['bytedance', /\bbytedance\b|字节跳动|字節跳動/i],
  ['samsung', /\bsamsung\b|三星/i],
  ['sk_hynix', /\bsk\s*hynix\b|sk海力士|海力士/i],
  ['catl', /\bcatl\b|宁德时代/i],
  ['btc', /\b(?:bitcoin|btc)\b|比特币/i],
  ['eth', /\b(?:ethereum|eth)\b|以太坊/i],
  ['gold', /\b(?:gold|bullion|xau(?:usd)?)\b|黄金|金价/i],
  ['oil', /\b(?:crude|oil|brent|wti)\b|原油|石油/i],
  ['sp500', /\b(?:s&p\s*500|sp500|spy)\b|标普\s*500|标准普尔\s*500/i],
  ['hk_stocks', /\b(?:hong\s+kong\s+(?:stocks?|shares?|equities|market)|hang\s+seng|\bhsi\b)\b|香港股市|港股|恒生指数|恒指/i],

  // Core Catalysts / Actions
  ['ai', /\b(?:artificial\s+intelligence|ai)\b|人工智能/i],
  ['chip', /\b(?:computing\s+chips?|ai\s+chips?|semiconductors?|chips?|gpus?|memory\s+chips?)\b|计算芯片|芯片|半导体|半導體|算力|晶片|記憶體|内存/i],
  ['invest', /\binvest(?:s|ed|ing|ment)?\b|投资/i],
  ['fund', /\bfunds?\b|基金/i],
  ['jawboning', /\b(?:truth\s*social|ridiculous|absurd|biggest\s+problem|slams?|blasts?)\b|发帖|荒谬|最大的问题|抨击|炮轰/i],
  ['export', /\bexport(?:s|ed|ing)?\b|出口/i],
  ['tariff', /\btariffs?\b|\bduties\b|关税/i],
  ['sanction', /\bsanctions?\b|制裁/i],
  ['restriction', /\b(?:bans?|banned|restrict(?:s|ed|ions?)?|controls?|curb(?:s|ed|ing)?|limit(?:s|ed|ing)?)\b|禁令|管制|限制|遏制|叫停|勒令停止|停止.{0,8}销售/i],
  ['legislation', /\b(?:bills?|legislations?|statutes?)\b|法案|立法/i],
  ['wont_sign', /\b(?:won['’]?t|will\s+not|refuses?\s+to|declines?\s+to)\s+sign\b|\bwithout\s+(?:his|her|the\s+president['’]?s)?\s*signature\b|不会签署|不签署|拒绝签署|无需(?:他|总统)?签署|没有(?:他)?签字|不签字/i],
  ['become_law', /\bbecome\s+law\b|\blet\s+(?:it|.{0,30}\bbill)\s+(?:become\s+law|advance)\b|(?:即可|让它|将)?成为法律|允许.{0,16}立法继续推进/i],
  ['court', /\b(?:court|judge|ruling|ordered)\b|(?<!获)法院(?!裁定(?:批准|受理))|(?<!法院)裁定(?!批准|受理)|勒令/i],
  ['order_cut', /\b(?:cut(?:s|ting)?|slash(?:es|ing)?|reduc(?:e[sd]?|ing)|cancel(?:s|led|ing)?)\s+(?:[\w-]+\s+){0,3}orders?\b|(?:砍|削减|削減|缩减|縮減|取消).{0,16}(?:订单|訂單|长单|長單)/i],
  ['trading_halt', /\b(?:trading\s+halt(?:ed)?|halt(?:s|ed)?\s+trading|suspend(?:s|ed|ing)?\s+trading)\b|停牌|复牌|復牌/i],
  ['major_matter', /\bmajor\s+(?:matter|restructuring|transaction)\b|重大事项|重大事項|重大资产重组|筹划/i],
  ['control_change', /\bchange\s+(?:of|in)\s+control\b|控制权变更|控制權變更|实际控制人|实控人/i],
  ['equity_move', /\b(?:stocks?|shares?|equities)\s+(?:fall|drop|sink|slide|tumble|rally|surge|jump|rise)\b|(?:股票|股价|股價|板块|板塊).{0,8}(?:下跌|下挫|走低|暴跌|大跌|上涨|上漲|大涨|大漲|飙升|飆升)/i],
  ['rate_cut', /\b(?:rate\s+cuts?|cuts?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?|slashes?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?|lowers?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?)\b|降息|下调(?:[\u4e00-\u9fff]{0,4})?利率|将利率下调/i],
  ['rate_hike', /\b(?:(?<!pause\s)(?<!pauses\s)(?<!pausing\s)rate\s+hikes?|hikes?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?|raises?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?|increases?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?)\b|(?<!暂停)(?<!停止)加息|上调(?:[\u4e00-\u9fff]{0,4})?利率|将利率上调/i],
  ['rate_hold', /\b(?:holds?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?|keeps?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?\s+(?:steady|unchanged|on\s+hold)|leaves?\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?\s+unchanged|paus(?:e|es|ing)\s+(?:(?:interest\s+)?rate\s+)?hikes?)\b|(?:暂停|停止)(?:加息|降息|利率)|维持(?:[\u4e00-\u9fff]{0,4})?利率(?:不变)?|按兵不动/i],
  ['rate', /\b(?:interest\s+rates?|rates?)\b|利率/i],
  ['cpi', /\bcpi\b|消费者物价/i],
  ['inflation', /\binflation(?:ary)?\b|通胀/i],
  ['pce', /\bpce\b|(?:favored|preferred|favorite)\s+inflation\s+(?:measure|gauge)|(?:青睐|首选|偏爱)的?通胀指标/i],
  ['cb_target', /\b(?:central\s+bank(?:'s)?|fed(?:'s)?|inflation)\s+target\b|(?:央行|美联储|通胀)目标/i],
  ['nfp', /\b(?:nonfarm\s+payrolls?|non-farm\s+payrolls?|payrolls?|nfp|jobs\s+report)\b|非农/i],
  ['gdp', /\bgdp\b|国内生产总值/i],
  ['pmi', /\bpmi\b|采购经理/i],
  ['unemployment', /\b(?:unemployment|jobless\s+claims|initial\s+claims)\b|失业率|初请失业金|首次申请失业救济|申请失业救济/i],
  ['treasury', /\b(?:treasur(?:y|ies)|bond\s+yields?|yields?|auction)\b|美债|国债|收益率/i],
  ['earnings', /\b(?:earnings|revenues?|eps|profits?|quarterly\s+results?|sales)\b|财报|营收|利润|净利|业绩|销售额|盈利/i],
  ['guidance', /\b(?:guidance|outlook)\b|指引/i],
  ['beat', /\b(?:beats?|tops?|surpasses?|exceeds?)\b|超预期|超出预期/i],
  ['miss', /\b(?:miss(?:es)?|falls?\s+short)\b|不及预期|低于预期/i],
  ['merger', /\b(?:acquir(?:e[sd]?|ing)|acquisitions?|mergers?|buyouts?|tender\s+offers?)\b|(?:merger|acquisition|buyout)\s+deal\b|收购|并购|合并|(?:发行股份|支付现金)?购买.{0,24}股权|(?:发出|收到)?(?:部分)?要约(?!.*承诺)|\d+(?:\.\d+)?\s*(?:亿|万亿|billion|million)[^，。,.]{0,24}交易/i],
  ['buyback', /\b(?:buybacks?|share\s+repurchases?)\b|回购/i],
  ['dividend', /\bdividends?\b|分红|派息/i],
  ['antitrust', /\b(?:antitrust|doj|ftc)\b|反垄断|立案调查|(?:被|遭)(?:中国)?证监会立案|(?:中国)?证监会决定对.{0,24}立案|收到(?:中国)?证监会.{0,16}《?立案告知书》?/i],
  ['penalty', /\b(?:administrative\s+penalt(?:y|ies)|market\s+ban)\b|行政处罚(?:事先)?告知书|行政处罚决定书|(?:证券)?市场禁入决定书/i],
  ['restructuring', /\b(?:restructuring\s+plan|bankruptcy\s+reorganization|chapter\s+11)\b|重整计划|破产重整|裁定受理.{0,12}重整/i],
  ['court_approval', /\bcourt\s+approv(?:es?|ed|al)\b|法院裁定(?:批准|受理)|获法院裁定批准/i],
  ['criminal_charges', /\b(?:criminal\s+charges?|charg(?:e[sd]?|ing)|indict(?:s|ed|ing|ment)?|prosecut(?:e[sd]?|ing|ors?))\b|刑事指控|指控|起诉/i],
  ['financial_crime', /\b(?:financial\s+crimes?|criminal\s+proceeds?|money\s+laundering|illicit\s+proceeds?)\b|金融犯罪|犯罪所得|洗钱/i],
  ['delisting', /\bdelist(?:ed|ing)?\b|退市|终止上市(?!辅导)/i],
  ['control_change', /控制权变更|实际控制人(?:发生|拟)?变更|\bchange\s+of\s+control\b/i],
  ['trading_halt', /停牌(?!提示)|暂停交易|\btrading\s+halt(?:ed)?\b|\bhalted\s+trading\b/i],
  ['trading_resume', /复牌|\bresumes?\s+trading\b/i],
  ['detention', /留置|监视居住|\bdetained\b/i],
  ['major_shareholder', /第一大股东|控股股东|实控人|实际控制人|\bcontrolling\s+shareholder\b/i],
  ['capital_conversion', /转增股本/i],
  ['contract_win', /\b(?:wins?\s+(?:a\s+)?(?:bid|contract|tender)|awarded\s+(?:a\s+)?contract|supply\s+agreement|procurement\s+agreement|framework\s+agreement)\b|中标|采购(?:合作)?协议|战略合作协议|框架(?:性)?协议|签署.{0,12}(?:协议|合同|备忘录)/i],
  ['capex_invest', /\b(?:expansion\s+project|to\s+build)\b|投建|投资建设|扩建项目|采选.{0,6}工程|施工总承包/i],
  ['price_hike', /\b(?:price\s+(?:hikes?|increases?|raises?)|raises?\s+prices?|hiking\s+prices?)\b|涨价|提价|上调报价/i],
  ['pharma_approval', /\b(?:clinical\s+trial|drug\s+registration)\b|药品注册证书|临床试验|获批注册/i],
  ['etf', /\b(?:spot\s+)?etf\b|现货\s*etf/i],
  ['outflow', /\boutflows?\b|净流出|流出/i],
  ['inflow', /\binflows?\b|净流入|流入/i],
  ['hack', /\b(?:hack(?:ed|s)?|exploit(?:ed)?|stolen|breach)\b|黑客|被盗/i],
  ['output_cut', /\b(?:supply\s+cuts?|output\s+cuts?|production\s+cuts?)\b|减产/i],
  ['trade_truce', /\btrade\s+(?:truce|d[eé]tente|pause)\b|贸易休战|关税休战/i],
  ['extend', /\bextend(?:s|ed|ing|sion)?\b|延长|延期|展期/i],
  ['ceasefire', /\b(?:ceasefire|(?<!trade\s+)truce)\b|停火|(?<!贸易|关税)休战/i],
  ['war', /\b(?:air\s*strikes?|missile\s+(?:strikes?|attacks?)|precision\s+strikes?|military\s+(?:strikes?|attacks?|actions?|operations?)|strikes?\s+(?:on|against)|destroy(?:s|ed)?\s+(?:military|naval|missile|weapon)|ballistic\s+missiles?|hit\s+by\s+missiles?|invasion|war\s+escalat(?:ion|(?<!trade\s+)es?)|conflict\s+escalat(?:ion|es?)|(?<!航)空袭|导弹袭击|入侵|停火|战争升级)\b|(?<!航)空袭|精确打击|军事打击|军事行动|军事攻击|弹道导弹|导弹(?:袭击|打击)|武装冲突|遭(?:到|受|美军|美国|以军|俄军)?(?:[\u4e00-\u9fff]{0,6})?(?:导弹|(?<!航)空袭|袭击|打击)|(?:美军|美国|以军|以色列|俄军|俄罗斯|乌克兰).{0,10}(?:发动|下令|实施|对.{1,10}(?:发动|实施)?)?(?:打击|袭击|攻击)|(?:下令|指挥|发动|实施)(?:对.{1,10})?(?:军事)?(?:打击|袭击|攻击)|摧毁.{0,14}(?:军事设施|武器|导弹|基地|造船厂)|入侵|战争升级|冲突升级/i],
];

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'from', 'with', 'by', 'as',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'says', 'said', 'say', 'told', 'tell', 'could',
  'more', 'will', 'would', 'may', 'might', 'that', 'this', 'its', 'his', 'her', 'their', 'after',
  'over', 'into', 'about', 'amid', 'new', 'report', 'reports', 'news', 'update',
]);

const PREVIEW_OR_REMINDER_RE =
  /^(?:提醒|预告)\s*[:：]|\b(?:preview|outlook|ahead\s+of|reminder|likely\s+to\s+(?:pause|hold|keep|cut|lower|raise|hike))\b|展望\s*\d{4}|前瞻|将于.{0,20}(?:公布|发布)|可能在.{0,16}(?:下次会议|下月|本月|今年|明年|近期|未来|进一步)?(?:暂停|停止|维持|降息|加息|降准|按兵不动)/i;
const SIGNED_LAW_RE =
  /\b(?:signs?|signed|signing)\b.{0,40}\b(?:bills?|legislations?|acts?|into\s+law)\b|签署.{0,20}(?:法案|立法|成为法律)/i;

const CORPORATE_ENTITY_TOKENS = new Set([
  'nvda', 'aapl', 'tsla', 'msft', 'googl', 'meta', 'amzn', 'tsmc', 'amd',
  'intel', 'asml', 'tencent', 'baba', 'bytedance', 'samsung', 'sk_hynix', 'catl',
]);

const NON_ISSUER_PREFIX_RE = /^(?:提醒|预告|快讯|突发|独家|更新|整点回顾|点评|分析|观点|解读|观察|报道|市场|今天|今日|最新|重磅|消息|通知|研究显示|数据|机构|媒体|外媒|专家|业内|分析师|商务部|证监会|央行|美联储|欧洲央行|日本央行|中国央行|英国央行|国务院|发改委|财政部|工信部|两部门|美国参议院|参议院|众议院)$/;

/**
 * Extracts a normalized Chinese/A-share issuer prefix (e.g. `大连友谊`, `st龙元`, `*st英飞`)
 * while stripping optional limit-up streak prefixes like `3天2板` / `4连板`.
 */
function extractCorporateIssuerPrefix(cleaned: string): string | null {
  const withoutStreak = cleaned.replace(/^(?:\d+天\d+板|\d+连板)\s*/u, '');
  const m = withoutStreak.match(/^([*＊]?(?:ST)?[\u4e00-\u9fff]{2,8})\s*[:：]/u);
  if (!m) return null;
  const candidate = m[1].trim();
  if (NON_ISSUER_PREFIX_RE.test(candidate)) return null;
  if (/(?:社|报|台|网|局|委|部|院|所|厅|署|会|行)$/.test(candidate)) return null;
  return candidate.toLowerCase();
}

export interface MacroReleaseSignature {
  /** Economy + optional sub-scope + indicator family (e.g. "japan:tokyo|cpi", "uk|gdp") */
  releaseKey: string;
  /** Reference month/quarter when present (e.g. "m12", "q3"), or null when omitted in prose follow-ups */
  period: string | null;
  /** Sub-series qualifier combining scope and frequency (e.g. "supercore:yoy", "core:yoy", "headline:qoq") */
  subseries: string;
}

function extractAlphanumericCodes(text: string): string[] {
  const matches = text.toLowerCase().match(/\b[a-z]{1,6}[-_]?\d{2,6}\b/g) || [];
  const codes = new Set<string>();
  for (const m of matches) {
    if (/^(?:20\d{2}|q[1-4])$/i.test(m)) continue;
    codes.add(m);
  }
  return [...codes].sort();
}

export interface SemanticFingerprint {
  normalizedTitle: string;
  leadSubject?: string | null;
  bracketedLeadTitle?: string | null;
  canonicalTokens: string[];
  lexicalTokens: string[];
  unmappedLatinTokens?: string[];
  numericSignatures: string[];
  macroRelease?: MacroReleaseSignature | null;
  alphanumericCodes?: string[];
  isPreview?: boolean;
  fingerprintKey: string | null;
}

const WORD_DURATION_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5,
  六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11, 十二: 12,
};

function parseDurationNumber(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return n > 0 ? n : null;
  }
  return WORD_DURATION_NUMBERS[trimmed] ?? null;
}

const LEAD_SUBJECT_RE = /^(?:\d+天\d+板\s*)?(\*?ST[\u4e00-\u9fffA-Za-z0-9]{1,10}|[\u4e00-\u9fffA-Za-z0-9·•]{2,14})\s*[：:]/u;

function extractLeadSubject(cleanedTitle: string): string | null {
  const match = cleanedTitle.match(LEAD_SUBJECT_RE);
  if (!match) return null;
  const subject = match[1].trim().toLowerCase();
  return subject.length >= 2 ? subject : null;
}
const MACRO_ECONOMY_RULES: Array<[string, RegExp]> = [
  ['us', /\b(?:united\s+states|america(?:n)?|us)\b|\bu\.s\.a?(?=\s|$|[,.;:!?'"’”)])|美国/i],
  ['china', /\b(?:china|chinese|prc)\b|中国/i],
  ['japan', /\b(?:japan|japanese|tokyo)\b|日本|东京/i],
  ['uk', /\b(?:united\s+kingdom|britain|british|uk)\b|\bu\.k\.(?=\s|$|[,.;:!?'"’”)])|英国/i],
  ['eu', /\b(?:eurozone|euro\s+area|eu|european\s+union)\b|欧元区|欧盟/i],
  ['germany', /\b(?:germany|german)\b|德国/i],
  ['france', /\b(?:france|french)\b|法国/i],
  ['canada', /\b(?:canada|canadian)\b|加拿大/i],
  ['australia', /\b(?:australia|australian)\b|澳大利亚|澳洲/i],
  ['south_korea', /\b(?:south\s+korea|korean?)\b|韩国/i],
  ['india', /\b(?:india|indian)\b|印度/i],
];

const TOKYO_SCOPE_RE = /\btokyo\b|东京|日本首都|japan'?s\s+capital/i;

const MACRO_INDICATOR_RULES: Array<[string, RegExp]> = [
  ['pce', /\bpce\b|(?:favored|preferred|favorite)\s+inflation\s+(?:measure|gauge)|(?:青睐|首选|偏爱)的?通胀指标/i],
  ['ppi', /\bppi\b|生产者物价|工业品出厂价格/i],
  ['cpi', /\bcpi\b|消费者物价/i],
  ['gdp', /\bgdp\b|国内生产总值/i],
  ['nfp', /\b(?:nonfarm\s+payrolls?|non-farm\s+payrolls?|payrolls?|\bnfp\b)\b|非农/i],
  ['unemployment', /\b(?:unemployment\s+rate?|jobless\s+claims|initial\s+claims)\b|失业率|初请失业金|首次申请失业救济/i],
  ['pmi', /\bpmi\b|采购经理/i],
  ['retail_sales', /\bretail\s+sales\b|零售销售|社会消费品零售/i],
];

const GENERIC_INFLATION_RE = /\binflation\b|(?:核心)?通胀(?!预期)/i;
const MACRO_CB_DECISION_GUARD_RE =
  /(?:\bbps\b|basis\s+points?|个?基点|\brate\s+decision\b|利率决议|按兵不动|维持(?:[\u4e00-\u9fff]{0,4})?利率(?:不变)?|宣布(?:加息|降息|降准)|(?:cuts?|raises?|hikes?|lowers?|slashes?|holds?|keeps?|leaves?)\s+(?:[\w-]+\s+){0,2}(?:interest\s+)?rates?|将利率(?:上调|下调)|(?:上调|下调)(?:[\u4e00-\u9fff]{0,4})?利率|(?:美联储|欧洲央行|欧央行|日本央行|日央行|英国央行|英央行|中国央行|央行)\s*(?:第[一二三四五六七八九十\d]+次)?(?:加息|降息|降准))/i;
const MACRO_MARKET_WRAP_GUARD_RE =
  /现货黄金|现货白银|美元指数|美债收益率|国债收益率|\b(?:treasury\s+yields?|bond\s+yields?|spot\s+gold|dollar\s+index)\b/i;
const MACRO_FORECAST_GUARD_RE =
  /(?:预计|预测|展望|基准情形).{0,20}(?:明年|今年|20\d{2}\s*年)|\b(?:forecast|projects?|outlook)\b.{0,20}\b20\d{2}\b/i;
const MACRO_RELEASE_EVIDENCE_RE =
  /\d+(?:\.\d+)?\s*(?:%|％|bps|万)|同比|环比|季环比|初值|终值|修正值|预期|前值|加速|放缓|走弱|下滑|增长|上升|下降|下调|上调|反弹|回落|创.{0,6}新[高低]|\b(?:yoy|mom|qoq|beats?|misses?|accelerates?|cools?|slows?|rises?|rose|falls?|fell|drops?|dropped|revised|grew|contracts?|unchanged|climbed|jumps?|surges?|exceeds?|above|below)\b/i;

const EN_MONTH_MAP: Record<string, string> = {
  jan: 'm01', january: 'm01',
  feb: 'm02', february: 'm02',
  mar: 'm03', march: 'm03',
  apr: 'm04', april: 'm04',
  may: 'm05',
  jun: 'm06', june: 'm06',
  jul: 'm07', july: 'm07',
  aug: 'm08', august: 'm08',
  sep: 'm09', sept: 'm09', september: 'm09',
  oct: 'm10', october: 'm10',
  nov: 'm11', november: 'm11',
  dec: 'm12', december: 'm12',
};

const ZH_QUARTER_MAP: Record<string, string> = {
  '1': 'q1', '一': 'q1',
  '2': 'q2', '二': 'q2',
  '3': 'q3', '三': 'q3',
  '4': 'q4', '四': 'q4',
};

const EN_ORDINAL_QUARTER_MAP: Record<string, string> = {
  first: 'q1', second: 'q2', third: 'q3', fourth: 'q4',
};

function extractMacroPeriod(cleaned: string): string | null {
  // Strip trailing "since <month>" comparisons so they don't shadow the release's reference month.
  const withoutSince = cleaned.replace(/(?:创\s*)?(?:\d{1,2}\s*月(?:份)?|[A-Za-z]+)\s*(?:以来|since)\b/gi, ' ');
  const zhQuarter = withoutSince.match(/(?:第\s*)?([1-4一二三四])\s*季度/u);
  if (zhQuarter) return ZH_QUARTER_MAP[zhQuarter[1]] ?? null;
  const enQuarter = withoutSince.match(/\b(?:q([1-4])|(first|second|third|fourth)[-\s]+quarter)\b/i);
  if (enQuarter) {
    if (enQuarter[1]) return `q${enQuarter[1]}`;
    if (enQuarter[2]) return EN_ORDINAL_QUARTER_MAP[enQuarter[2].toLowerCase()] ?? null;
  }
  const zhMonth = withoutSince.match(/(?<!\d)(1[0-2]|[1-9])\s*月(?:份)?/u);
  if (zhMonth) return `m${zhMonth[1].padStart(2, '0')}`;
  const enMonth = withoutSince.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i);
  if (enMonth) return EN_MONTH_MAP[enMonth[1].toLowerCase()] ?? null;
  return null;
}

export function extractMacroReleaseSignature(cleaned: string): MacroReleaseSignature | null {
  if (!cleaned) return null;
  if (MACRO_CB_DECISION_GUARD_RE.test(cleaned) || MACRO_MARKET_WRAP_GUARD_RE.test(cleaned) || MACRO_FORECAST_GUARD_RE.test(cleaned)) {
    return null;
  }
  if (!MACRO_RELEASE_EVIDENCE_RE.test(cleaned)) {
    return null;
  }

  const economies = MACRO_ECONOMY_RULES
    .filter(([, pattern]) => pattern.test(cleaned))
    .map(([economy]) => economy);
  if (economies.length !== 1) return null;
  let economy = economies[0];
  if (economy === 'japan' && TOKYO_SCOPE_RE.test(cleaned)) {
    economy = 'japan:tokyo';
  }

  const indicators = MACRO_INDICATOR_RULES
    .filter(([, pattern]) => pattern.test(cleaned))
    .map(([indicator]) => indicator);
  if (indicators.length === 0 && GENERIC_INFLATION_RE.test(cleaned)) {
    indicators.push('cpi');
  }
  if (indicators.length !== 1) return null;
  let indicator = indicators[0];
  if (indicator === 'pmi') {
    if (/制造业|\bmanufacturing\b/i.test(cleaned)) indicator = 'pmi:mfg';
    else if (/服务业|\bservices?\b/i.test(cleaned)) indicator = 'pmi:svc';
    else if (/综合|\bcomposite\b/i.test(cleaned)) indicator = 'pmi:comp';
  } else if (indicator === 'ppi' && /服务业|\bservices?\b/i.test(cleaned)) {
    indicator = 'ppi:svc';
  }

  const period = extractMacroPeriod(cleaned);
  const scope = /除生鲜食品及能源|除食品及能源|除食品和能源|\bex(?:cluding)?[-\s]+food[-\s]+and[-\s]+energy\b|\bsupercore\b/i.test(cleaned)
    ? 'supercore'
    : /除生鲜食品|除能源|除食品|\bcore\b|\bex(?:cluding)?[-\s]+(?:fresh[-\s]+)?food\b|\bex(?:cluding)?[-\s]+energy\b|核心/i.test(cleaned)
      ? 'core'
      : 'headline';
  const freq = /季环比|\bqoq\b|\bquarter-over-quarter\b|\bquarter-on-quarter\b|\bquarterly\b/i.test(cleaned)
    ? 'qoq'
    : /环比|\bmom\b|\bmonth-over-month\b|\bmonth-on-month\b|\bmonthly\b/i.test(cleaned)
      ? 'mom'
      : /同比|\byoy\b|\byear-over-year\b|\byear-on-year\b|\bannual\b/i.test(cleaned)
        ? 'yoy'
        : 'base';

  return {
    releaseKey: `${economy}|${indicator}`,
    period,
    subseries: `${scope}:${freq}`,
  };
}

const MAPPED_SUBJECT_TOKENS = new Set([
  'trump', 'xi', 'powell', 'warsh', 'musk', 'bessent', 'lagarde', 'ueda',
  'fed', 'ecb', 'boj', 'pboc', 'boe', 'opec', 'sec', 'fda',
  'nvda', 'aapl', 'tsla', 'msft', 'googl', 'meta', 'amzn', 'tsmc', 'amd', 'asml', 'tencent', 'baba',
  'btc', 'eth', 'gold', 'oil', 'sp500', 'hk_stocks',
]);

function isEnforcementOnlyFingerprint(canonicalTokens: readonly string[]): boolean {
  return canonicalTokens.includes('criminal_charges') || canonicalTokens.includes('financial_crime');
}

function hasSharedMappedSubject(tokensA: readonly string[], tokensB: readonly string[]): boolean {
  const setB = new Set(tokensB);
  return tokensA.some(token => MAPPED_SUBJECT_TOKENS.has(token) && setB.has(token));
}

function hasUnmappedEntityConflict(entitiesA: readonly string[], entitiesB: readonly string[]): boolean {
  if (!entitiesA.length || !entitiesB.length) return false;
  const setB = new Set(entitiesB);
  return !entitiesA.some(entity => setB.has(entity));
}

function hasEnforcementEntityConflict(a: SemanticFingerprint, b: SemanticFingerprint): boolean {
  if (!isEnforcementOnlyFingerprint(a.canonicalTokens) || !isEnforcementOnlyFingerprint(b.canonicalTokens)) {
    return false;
  }
  if (hasSharedMappedSubject(a.canonicalTokens, b.canonicalTokens)) return false;
  return hasUnmappedEntityConflict(a.unmappedLatinTokens ?? [], b.unmappedLatinTokens ?? []);
}

export function extractNumericSignatures(text: string): string[] {
  const normalized = (text || '').normalize('NFKC').toLowerCase();
  const sigs = new Set<string>();

  for (const m of normalized.matchAll(/(\d+(?:\.\d+)?)\s*(%|％)/g)) {
    sigs.add(`${Number(m[1])}%`);
  }
  for (const m of normalized.matchAll(/(\d+(?:\.\d+)?)\s*(?:bps|basis\s+points?|个?基点)/g)) {
    sigs.add(`${Number(m[1])}bps`);
  }
  if (/(?:\bquarter[- ]?(?:percentage[- ]?)?point\b|四分之一个百分点)/i.test(normalized)) {
    sigs.add('25bps');
  }
  if (/(?:\bhalf[- ]?(?:a\s+)?(?:percentage[- ]?)?point\b|半个百分点)/i.test(normalized)) {
    sigs.add('50bps');
  }
  for (const m of normalized.matchAll(/(?:\$|usd\s*)(\d+(?:,\d{3})*(?:\.\d+)?)\s*(billion|bn|b|million|mn|m|trillion|tn|t)\b/g)) {
    const unit = m[2].startsWith('t') ? 't' : m[2].startsWith('b') ? 'b' : 'm';
    sigs.add(`$${Number(m[1].replace(/,/g, ''))}${unit}`);
  }
  for (const m of normalized.matchAll(/(\d+(?:,\d{3})*(?:\.\d+)?)\s*亿美元/g)) {
    const num = Number(m[1].replace(/,/g, ''));
    if (num >= 10) sigs.add(`$${Number((num / 10).toFixed(2))}b`);
    else sigs.add(`$${Math.round(num * 100)}m`);
  }
  for (const m of normalized.matchAll(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d+)\s*[- ]?months?\b/g)) {
    const n = parseDurationNumber(m[1]);
    if (n !== null) sigs.add(`${n}mo`);
  }
  for (const m of normalized.matchAll(/(十一|十二|一|二|两|三|四|五|六|七|八|九|十|\d+)\s*个月/g)) {
    const n = parseDurationNumber(m[1]);
    if (n !== null) sigs.add(`${n}mo`);
  }
  if (/(?<![上下])半年|\bhalf[- ]a[- ]year\b/.test(normalized)) {
    sigs.add('6mo');
  }
  for (const m of normalized.matchAll(/(\d+)\s*天|\b(\d+)\s*[- ]?days?\b/g)) {
    const n = Number(m[1] || m[2]);
    if (n > 0) sigs.add(`${n}d`);
  }
  for (const m of normalized.matchAll(/(\d+(?:\.\d+)?)\s*亿元/g)) {
    const millions = Number(m[1]) * 100;
    sigs.add(`¥${Number(millions.toFixed(4))}m`);
  }
  for (const m of normalized.matchAll(/(\d+(?:\.\d+)?)\s*万元/g)) {
    const millions = Number(m[1]) / 100;
    sigs.add(`¥${Number(millions.toFixed(4))}m`);
  }
  for (const m of normalized.matchAll(/(\d+(?:\.\d+)?)\s*亿元/g)) {
    sigs.add(`¥${Math.round(Number(m[1]) * 10000)}w`);
  }
  for (const m of normalized.matchAll(/(\d+(?:\.\d+)?)\s*万元/g)) {
    sigs.add(`¥${Math.round(Number(m[1]))}w`);
  }
  for (const m of normalized.matchAll(/(\d+(?:\.\d+)?)\s*万吨/g)) {
    sigs.add(`${Number(m[1])}wt`);
  }
  for (const m of normalized.matchAll(/(\d+(?:,\d{3})*(?:\.\d+)?)\s*万美元/g)) {
    const num = Number(m[1].replace(/,/g, ''));
    if (num >= 10000) sigs.add(`$${Number((num / 10000).toFixed(2))}b`);
    else sigs.add(`$${Number((num / 100).toFixed(2))}m`);
  }
  return [...sigs].sort();
}

export function buildSemanticFingerprint(item: Partial<NewsItem>): SemanticFingerprint {
  const cleaned = stripHeadlineDecorations(item.title || '');
  const normalizedTitle = cleaned.toLowerCase();
  const leadSubject = extractLeadSubject(cleaned);
  const rawBracketLead = extractBracketedLeadHeadline(cleaned);
  const normalizedBracketLead = rawBracketLead ? stripHeadlineDecorations(rawBracketLead).toLowerCase() : '';
  const bracketedLeadTitle = normalizedBracketLead && normalizedBracketLead !== normalizedTitle
    ? normalizedBracketLead
    : null;
  const canonicalSet = new Set<string>();
  const isPreview = PREVIEW_OR_REMINDER_RE.test(cleaned);

  for (const [token, pattern] of BILINGUAL_CONCEPT_RULES) {
    if (pattern.test(cleaned)) {
      canonicalSet.add(token);
      if (token === 'rate_cut' || token === 'rate_hike' || token === 'rate_hold') {
        canonicalSet.add('rate');
      }
    }
  }
  const issuerPrefix = extractCorporateIssuerPrefix(cleaned);
  if (issuerPrefix) {
    canonicalSet.add(`issuer:${issuerPrefix}`);
  }
  if (!canonicalSet.has('wont_sign') && SIGNED_LAW_RE.test(cleaned)) {
    canonicalSet.add('signed_law');
  }

  // Extract lexical tokens (English words >= 3 chars + CJK 2-grams) for fallback similarity
  const lexicalSet = new Set<string>();
  const unmappedLatinSet = new Set<string>();
  const enWords = normalizedTitle.match(/[a-z][a-z0-9]{2,}/g) || [];
  for (const w of enWords) {
    if (!STOP_WORDS.has(w)) {
      lexicalSet.add(w);
      if (!BILINGUAL_CONCEPT_RULES.some(([, pattern]) => pattern.test(w))) {
        unmappedLatinSet.add(w);
      }
    }
  }
  const cjkChunks = cleaned.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const chunk of cjkChunks) {
    for (let i = 0; i < chunk.length - 1; i++) {
      lexicalSet.add(chunk.slice(i, i + 2));
    }
  }

  const canonicalTokens = [...canonicalSet].sort();
  const lexicalTokens = [...lexicalSet].sort();
  const unmappedLatinTokens = [...unmappedLatinSet].sort();
  const numericSignatures = extractNumericSignatures(cleaned);
  const macroRelease = extractMacroReleaseSignature(cleaned);
  const alphanumericCodes = extractAlphanumericCodes(cleaned);
  const nonEntityNonRegionCanonical = canonicalTokens.filter(
    t => !t.startsWith('issuer:') && !CORPORATE_ENTITY_TOKENS.has(t) && t !== 'china' && t !== 'us',
  );
  const hasCorpEntity = canonicalTokens.some(
    t => t.startsWith('issuer:') || CORPORATE_ENTITY_TOKENS.has(t),
  );

  let fingerprintKey: string | null = null;
  if (canonicalTokens.length >= 3 && (!hasCorpEntity || nonEntityNonRegionCanonical.length >= 2)) {
    fingerprintKey = isPreview
      ? digest(['sem:v1', canonicalTokens, numericSignatures, 'preview'])
      : digest(['sem:v1', canonicalTokens, numericSignatures]);
  } else if (cleaned.length >= 8) {
    fingerprintKey = isPreview
      ? digest(['lex:v1', normalizedTitle, numericSignatures, 'preview'])
      : digest(['lex:v1', normalizedTitle, numericSignatures]);
  }

  return {
    normalizedTitle,
    leadSubject,
    bracketedLeadTitle,
    canonicalTokens,
    lexicalTokens,
    unmappedLatinTokens,
    numericSignatures,
    macroRelease,
    alphanumericCodes,
    isPreview,
    fingerprintKey,
  };
}

export function semanticEventKey(item: Partial<NewsItem>): string | null {
  return buildSemanticFingerprint(item).fingerprintKey;
}

function jaccardSimilarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const v of setA) {
    if (setB.has(v)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function overlapCoefficient(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const v of setA) {
    if (setB.has(v)) intersection++;
  }
  return intersection / Math.min(setA.size, setB.size);
}

function countSharedTokens(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const setB = new Set(b);
  let shared = 0;
  for (const v of new Set(a)) {
    if (setB.has(v)) shared++;
  }
  return shared;
}

type FigureUnitFamily = '%' | 'bps' | '$' | '¥' | 'mo' | 'd' | 'wt';

function figureUnitFamily(sig: string): FigureUnitFamily {
  if (sig.endsWith('%')) return '%';
  if (sig.endsWith('bps')) return 'bps';
  if (sig.startsWith('¥')) return '¥';
  if (sig.endsWith('mo')) return 'mo';
  if (sig.endsWith('d')) return 'd';
  if (sig.endsWith('wt')) return 'wt';
  if (sig.startsWith('¥')) return '¥';
  return '$';
}

function isSubset(smaller: Set<string>, larger: Set<string>): boolean {
  for (const value of smaller) {
    if (!larger.has(value)) return false;
  }
  return true;
}

/**
 * Checks whether two figure sets genuinely conflict within a shared unit family.
 * Subset/superset figures (e.g. `['25bps']` vs `['2.75%', '25bps']`) and disjoint
 * unit families (rate-step `bps` vs rate-level `%`) are treated as compatible.
 */
export function areFigureSetsConflicting(sigsA: readonly string[], sigsB: readonly string[]): boolean {
  if (!sigsA.length || !sigsB.length) return false;
  const families: FigureUnitFamily[] = ['%', 'bps', '$', '¥', 'mo', 'd', 'wt'];
  for (const family of families) {
    const setA = new Set(sigsA.filter(sig => figureUnitFamily(sig) === family));
    const setB = new Set(sigsB.filter(sig => figureUnitFamily(sig) === family));
    if (!setA.size || !setB.size) continue;
    if (!isSubset(setA, setB) && !isSubset(setB, setA)) {
      return true;
    }
  }
  return false;
}

function hasConflictingFigures(a: SemanticFingerprint, b: SemanticFingerprint): boolean {
  return areFigureSetsConflicting(a.numericSignatures, b.numericSignatures);
}

function areMacroPeriodsCompatible(aPeriod: string | null, bPeriod: string | null): boolean {
  return !aPeriod || !bPeriod || aPeriod === bPeriod;
}

function areMacroReleasesDuplicate(a: SemanticFingerprint, b: SemanticFingerprint): boolean {
  const ma = a.macroRelease;
  const mb = b.macroRelease;
  if (!ma || !mb) return false;
  if (ma.releaseKey !== mb.releaseKey) return false;
  if (!areMacroPeriodsCompatible(ma.period, mb.period)) return false;
  if (ma.subseries !== mb.subseries) return true;
  return !hasConflictingFigures(a, b);
}

const POLICY_ONLY_TOKENS = new Set(['restriction', 'export', 'tariff', 'sanction']);

/** Prevents corporate M&A deal headlines with policy background from colliding with pure policy flashes. */
function hasConflictingEventFraming(a: SemanticFingerprint, b: SemanticFingerprint): boolean {
  const aSet = new Set(a.canonicalTokens);
  const bSet = new Set(b.canonicalTokens);
  const aHasMerger = aSet.has('merger');
  const bHasMerger = bSet.has('merger');
  if (aHasMerger === bHasMerger) return false;
  const nonMergerSet = aHasMerger ? bSet : aSet;
  return [...POLICY_ONLY_TOKENS].some(token => nonMergerSet.has(token));
}

function hasConflictingLegislativeOutcome(a: SemanticFingerprint, b: SemanticFingerprint): boolean {
  const aWontSign = a.canonicalTokens.includes('wont_sign');
  const bWontSign = b.canonicalTokens.includes('wont_sign');
  const aSigned = a.canonicalTokens.includes('signed_law');
  const bSigned = b.canonicalTokens.includes('signed_law');
  return (aWontSign && bSigned) || (bWontSign && aSigned);
}

function extractCorporateEntities(fp: SemanticFingerprint): Set<string> {
  const entities = new Set<string>();
  for (const token of fp.canonicalTokens) {
    if (CORPORATE_ENTITY_TOKENS.has(token) || token.startsWith('issuer:')) {
      entities.add(token);
    }
  }
  return entities;
}

function hasSharedCorporateEntity(a: SemanticFingerprint, b: SemanticFingerprint): boolean {
  const entitiesA = extractCorporateEntities(a);
  const entitiesB = extractCorporateEntities(b);
  for (const entity of entitiesA) {
    if (entitiesB.has(entity)) return true;
  }
  return false;
}

function hasDisjointCorporateEntities(a: SemanticFingerprint, b: SemanticFingerprint): boolean {
  const entitiesA = extractCorporateEntities(a);
  const entitiesB = extractCorporateEntities(b);
  if (!entitiesA.size || !entitiesB.size) return false;
  return !hasSharedCorporateEntity(a, b);
}

function hasDisjointAlphanumericCodes(a: SemanticFingerprint, b: SemanticFingerprint): boolean {
  const codesA = a.alphanumericCodes ?? [];
  const codesB = b.alphanumericCodes ?? [];
  if (!codesA.length || !codesB.length) return false;
  const setB = new Set(codesB);
  return !codesA.some(code => setB.has(code));
}

function hasCjkText(fp: SemanticFingerprint): boolean {
  return /[\u4e00-\u9fff]/u.test(fp.normalizedTitle);
}

function isSameScriptCorporatePair(a: SemanticFingerprint, b: SemanticFingerprint): boolean {
  return hasSharedCorporateEntity(a, b) && hasCjkText(a) === hasCjkText(b);
}

export function computeSemanticSimilarity(a: SemanticFingerprint, b: SemanticFingerprint): number {
  if (Boolean(a.isPreview) !== Boolean(b.isPreview)) return 0;
  if (areMacroReleasesDuplicate(a, b)) return 1;
  if (hasConflictingFigures(a, b) || hasConflictingLegislativeOutcome(a, b)) return 0;
  if (hasDisjointCorporateEntities(a, b)) return 0;
  if (hasDisjointAlphanumericCodes(a, b)) return 0;
  if (hasConflictingEventFraming(a, b)) return 0;
  if (hasEnforcementEntityConflict(a, b)) return 0;
  if (a.fingerprintKey && b.fingerprintKey && a.fingerprintKey === b.fingerprintKey) return 1;
  const canonicalJaccard = jaccardSimilarity(a.canonicalTokens, b.canonicalTokens);
  const lexicalJaccard = jaccardSimilarity(a.lexicalTokens, b.lexicalTokens);
  return Math.max(canonicalJaccard, lexicalJaccard);
}

export function areSemanticallyDuplicate(
  aInput: Partial<NewsItem> | SemanticFingerprint,
  bInput: Partial<NewsItem> | SemanticFingerprint,
): boolean {
  const a = 'canonicalTokens' in aInput ? aInput : buildSemanticFingerprint(aInput);
  const b = 'canonicalTokens' in bInput ? bInput : buildSemanticFingerprint(bInput);

  if (Boolean(a.isPreview) !== Boolean(b.isPreview)) return false;
  if (areMacroReleasesDuplicate(a, b)) return true;
  if (hasConflictingFigures(a, b) || hasConflictingLegislativeOutcome(a, b)) return false;
  const rateActions = ['rate_hike', 'rate_cut', 'rate_hold'] as const;
  const aRateActions = rateActions.filter(t => a.canonicalTokens.includes(t));
  const bRateActions = rateActions.filter(t => b.canonicalTokens.includes(t));
  if (aRateActions.length > 0 && bRateActions.length > 0 && !aRateActions.some(t => bRateActions.includes(t))) {
    return false;
  }
  if (hasDisjointCorporateEntities(a, b)) return false;
  if (hasDisjointAlphanumericCodes(a, b)) return false;
  if (hasConflictingEventFraming(a, b)) return false;
  if (hasEnforcementEntityConflict(a, b)) return false;
  if (a.fingerprintKey && b.fingerprintKey && a.fingerprintKey === b.fingerprintKey) return true;

  const leadA = a.bracketedLeadTitle ?? (a.normalizedTitle.length >= 6 ? a.normalizedTitle : null);
  const leadB = b.bracketedLeadTitle ?? (b.normalizedTitle.length >= 6 ? b.normalizedTitle : null);
  if (leadA && leadB && leadA === leadB && (a.bracketedLeadTitle || b.bracketedLeadTitle)) {
    return true;
  }

  // For same-script corporate flashes (e.g., two distinct A-share project wins by the same issuer),
  // require lexical overlap rather than collapsing solely on [issuer, region, action].
  if (isSameScriptCorporatePair(a, b)) {
    if (a.lexicalTokens.length >= 4 && b.lexicalTokens.length >= 4) {
      const setB = new Set(b.lexicalTokens);
      const sharedLexicalCount = a.lexicalTokens.filter(t => setB.has(t)).length;
      const lexicalOverlap = overlapCoefficient(a.lexicalTokens, b.lexicalTokens);
      const sharedCanonical = a.canonicalTokens.filter(t => b.canonicalTokens.includes(t));
      const sharedCanonicalCount = sharedCanonical.length;
      const sharedNonEntityCanonicalCount = sharedCanonical.filter(
        t => !t.startsWith('issuer:') && !CORPORATE_ENTITY_TOKENS.has(t) && t !== 'china' && t !== 'us',
      ).length;
      const canonicalOverlap = overlapCoefficient(a.canonicalTokens, b.canonicalTokens);
      if (sharedLexicalCount >= 4 && (
        lexicalOverlap >= 0.65
        || (sharedCanonicalCount >= 2 && lexicalOverlap >= 0.55)
        || (sharedNonEntityCanonicalCount >= 2 && canonicalOverlap >= 0.75)
      )) {
        return true;
      }
      if (jaccardSimilarity(a.lexicalTokens, b.lexicalTokens) >= 0.72) return true;
      if (a.leadSubject && b.leadSubject && a.leadSubject === b.leadSubject) {
        const sharesSpecificFigure = a.numericSignatures.some(sig => b.numericSignatures.includes(sig));
        if (sharesSpecificFigure && sharedLexicalCount >= 5 && lexicalOverlap >= 0.3) return true;
      }
    }
    return false;
  }

  if (a.canonicalTokens.length >= 3 && b.canonicalTokens.length >= 3) {
    const jaccard = jaccardSimilarity(a.canonicalTokens, b.canonicalTokens);
    if (jaccard >= 0.65) return true;
    const overlap = overlapCoefficient(a.canonicalTokens, b.canonicalTokens);
    const shared = a.canonicalTokens.filter(t => b.canonicalTokens.includes(t));
    // 'rate' is automatically implied by rate_hike/rate_cut/rate_hold; do not double-count it.
    const hasSpecificRateAction = shared.some(t => t === 'rate_hike' || t === 'rate_cut' || t === 'rate_hold');
    const effectiveSharedCount = hasSpecificRateAction && shared.includes('rate')
      ? shared.length - 1
      : shared.length;
    if (effectiveSharedCount >= 3 && overlap >= 0.75) return true;
    if (overlap === 1 && shared.length >= 3 && jaccard >= 0.5) return true;
    if (shared.length >= 5 && overlap >= 0.7) return true;
    if (
      shared.length >= 4
      && shared.includes('legislation')
      && shared.includes('wont_sign')
      && (shared.includes('become_law') || shared.includes('export') || shared.includes('chip'))
    ) {
      return true;
    }
  }

  if (a.lexicalTokens.length >= 4 && b.lexicalTokens.length >= 4) {
    if (jaccardSimilarity(a.lexicalTokens, b.lexicalTokens) >= 0.72) return true;
    if (Math.min(a.lexicalTokens.length, b.lexicalTokens.length) >= 6) {
      const lexShared = a.lexicalTokens.filter(t => b.lexicalTokens.includes(t)).length;
      if (lexShared >= 6 && overlapCoefficient(a.lexicalTokens, b.lexicalTokens) >= 0.78) {
        return true;
      }
    }

    const minLexLen = Math.min(a.lexicalTokens.length, b.lexicalTokens.length);
    const lexOverlap = overlapCoefficient(a.lexicalTokens, b.lexicalTokens);
    const sharedLexCount = countSharedTokens(a.lexicalTokens, b.lexicalTokens);

    // Concise wire headline vs verbose multi-clause flash (e.g. Eastmoney vs Wallstreetcn)
    if (minLexLen >= 10 && sharedLexCount >= 8 && lexOverlap >= 0.8) {
      return true;
    }

    // Same corporate announcement subject backed by strong lexical or shared-figure overlap
    if (a.leadSubject && b.leadSubject && a.leadSubject === b.leadSubject) {
      if (sharedLexCount >= 6 && lexOverlap >= 0.55) return true;
      const sharesSpecificFigure = a.numericSignatures.some(sig => b.numericSignatures.includes(sig));
      if (sharesSpecificFigure && sharedLexCount >= 5 && lexOverlap >= 0.3) return true;
    }
  }

  return false;
}

export const SEMANTIC_DEDUP_WINDOW_SECONDS = 12 * 3600; // 12 hours

interface SemanticRecord {
  fingerprint: SemanticFingerprint;
  eventKey?: string | null;
  expiresAt: number;
}

const semanticWindowByScope = new Map<string, SemanticRecord[]>();
const scopeLocks = new Map<string, Promise<void>>();
const MAX_RECORDS_PER_SCOPE = 500;
const MAX_REDIS_RECENT_RECORDS = 150;

function pruneScope(scope: string, now: number): SemanticRecord[] {
  const existing = semanticWindowByScope.get(scope);
  if (!existing) return [];
  const active = existing.filter(r => r.expiresAt > now);
  if (active.length === 0) semanticWindowByScope.delete(scope);
  else semanticWindowByScope.set(scope, active);
  return active;
}

export function resetSemanticDedupCacheForTests(): void {
  semanticWindowByScope.clear();
  scopeLocks.clear();
}

async function withScopeLock<T>(scope: string, work: () => Promise<T>): Promise<T> {
  const prev = scopeLocks.get(scope) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  scopeLocks.set(scope, current);
  await prev.catch(() => {});
  try {
    return await work();
  } finally {
    release();
    if (scopeLocks.get(scope) === current) {
      scopeLocks.delete(scope);
    }
  }
}

function toCompactFingerprint(fp: SemanticFingerprint): SemanticFingerprint {
  return {
    normalizedTitle: fp.normalizedTitle,
    leadSubject: fp.leadSubject ?? null,
    bracketedLeadTitle: fp.bracketedLeadTitle ?? null,
    canonicalTokens: fp.canonicalTokens,
    lexicalTokens: fp.lexicalTokens,
    unmappedLatinTokens: fp.unmappedLatinTokens,
    numericSignatures: fp.numericSignatures,
    macroRelease: fp.macroRelease ?? null,
    alphanumericCodes: fp.alphanumericCodes,
    isPreview: fp.isPreview,
    fingerprintKey: fp.fingerprintKey,
  };
}

function parseRecentRedisRecords(raw: string | null, now: number): SemanticRecord[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const active: SemanticRecord[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const candidate = entry as Partial<SemanticRecord>;
      const fp = candidate.fingerprint;
      if (
        typeof candidate.expiresAt !== 'number'
        || candidate.expiresAt <= now
        || !fp
        || !Array.isArray(fp.canonicalTokens)
        || !Array.isArray(fp.lexicalTokens)
        || !Array.isArray(fp.numericSignatures)
      ) {
        continue;
      }
      active.push({
        fingerprint: {
          normalizedTitle: typeof fp.normalizedTitle === 'string' ? fp.normalizedTitle : '',
          leadSubject: typeof fp.leadSubject === 'string' ? fp.leadSubject : null,
          bracketedLeadTitle: typeof fp.bracketedLeadTitle === 'string' ? fp.bracketedLeadTitle : null,
          canonicalTokens: fp.canonicalTokens.filter((t): t is string => typeof t === 'string'),
          lexicalTokens: fp.lexicalTokens.filter((t): t is string => typeof t === 'string'),
          unmappedLatinTokens: Array.isArray(fp.unmappedLatinTokens)
            ? fp.unmappedLatinTokens.filter((t): t is string => typeof t === 'string')
            : undefined,
          numericSignatures: fp.numericSignatures.filter((t): t is string => typeof t === 'string'),
          macroRelease: fp.macroRelease && typeof fp.macroRelease === 'object' ? fp.macroRelease : null,
          alphanumericCodes: Array.isArray(fp.alphanumericCodes)
            ? fp.alphanumericCodes.filter((t): t is string => typeof t === 'string')
            : undefined,
          isPreview: Boolean(fp.isPreview),
          fingerprintKey: typeof fp.fingerprintKey === 'string' ? fp.fingerprintKey : null,
        },
        eventKey: typeof candidate.eventKey === 'string' ? candidate.eventKey : null,
        expiresAt: candidate.expiresAt,
      });
    }
    return active;
  } catch {
    return [];
  }
}

function matchesSemanticRecord(
  fp: SemanticFingerprint,
  eventKey: string | null,
  records: readonly SemanticRecord[],
): boolean {
  for (const record of records) {
    if (eventKey && record.eventKey && record.eventKey === eventKey) {
      return true;
    }
    if (areSemanticallyDuplicate(fp, record.fingerprint)) {
      return true;
    }
  }
  return false;
}

function hasRedisSemanticClient(): boolean {
  try {
    return typeof redisClient?.get === 'function' && typeof redisClient?.setEx === 'function';
  } catch {
    return false;
  }
}

async function checkFigureBucket(
  redisKey: string,
  numericSignatures: string[],
): Promise<{ duplicate: boolean; nextPayload: string }> {
  let seenFigures: string[][] = [];
  const raw = await redisClient.get(redisKey);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        seenFigures = parsed.filter((entry): entry is string[] =>
          Array.isArray(entry) && entry.every(value => typeof value === 'string'));
        if (seenFigures.some(prevSigs => !areFigureSetsConflicting(numericSignatures, prevSigs))) {
          return { duplicate: true, nextPayload: '' };
        }
      }
    } catch {
      // Ignore malformed Redis entry and overwrite cleanly below.
    }
  }
  return {
    duplicate: false,
    nextPayload: JSON.stringify([...seenFigures, numericSignatures].slice(-10)),
  };
}

/**
 * Claims a cross-source, cross-language semantic event within a 12-hour window.
 * Returns `true` if this is the first time the underlying event is seen in `scope`,
 * or `false` if a semantically equivalent event (or same DB eventKey) was already seen.
 */
export async function claimSemanticEvent(
  scope: string,
  item: Partial<NewsItem>,
  ttlSeconds = SEMANTIC_DEDUP_WINDOW_SECONDS,
): Promise<boolean> {
  return withScopeLock(scope, async () => {
    const now = Date.now();
    const fp = buildSemanticFingerprint(item);
    const eventKey = item.eventKey?.trim() || null;

    // 1. Check in-memory 12h window (supports fuzzy Jaccard/entity-overlap matching across languages)
    const recent = pruneScope(scope, now);
    if (matchesSemanticRecord(fp, eventKey, recent)) {
      return false;
    }

    // 2. Check Redis exact keys + persisted fuzzy semantic window (survives restarts and multi-worker deployments)
    if (hasRedisSemanticClient()) {
      try {
        const skipExactFpInRedis =
          fp.canonicalTokens.length >= 3
          && isEnforcementOnlyFingerprint(fp.canonicalTokens)
          && !fp.canonicalTokens.some(token => MAPPED_SUBJECT_TOKENS.has(token));

        const redisKeys: string[] = [];
        if (fp.fingerprintKey && !skipExactFpInRedis) redisKeys.push(`news:sem:${scope}:${fp.fingerprintKey}`);
        if (eventKey) redisKeys.push(`news:evkey:${scope}:${eventKey}`);

        for (const key of redisKeys) {
          if (await redisClient.get(key)) {
            return false;
          }
        }

        const recentRedisKey = `news:sem:${scope}:recent`;
        const redisRecent = parseRecentRedisRecords(await redisClient.get(recentRedisKey), now);
        if (matchesSemanticRecord(fp, eventKey, redisRecent)) {
          return false;
        }

        let canonRedisKey: string | null = null;
        let seenCanonEntries: Array<{ sigs: string[]; entities: string[] }> = [];
        const corporateEntities = [...extractCorporateEntities(fp)];
        const nonEntityNonRegionCanonical = fp.canonicalTokens.filter(
          t => !t.startsWith('issuer:') && !CORPORATE_ENTITY_TOKENS.has(t) && t !== 'china' && t !== 'us',
        );
        const canUseRedisCanonBucket = fp.canonicalTokens.length >= 3
          && (corporateEntities.length === 0 || nonEntityNonRegionCanonical.length >= 2);
        if (canUseRedisCanonBucket) {
          const canonHash = digest(['sem-canon:v1', fp.canonicalTokens, Boolean(fp.isPreview)]);
          canonRedisKey = `news:sem:${scope}:c:${canonHash}`;
          const rawCanon = await redisClient.get(canonRedisKey);
          if (rawCanon) {
            try {
              const parsed = JSON.parse(rawCanon) as unknown;
              if (Array.isArray(parsed)) {
                seenCanonEntries = parsed.flatMap(entry => {
                  if (Array.isArray(entry) && entry.every(item => typeof item === 'string')) {
                    return [{ sigs: entry, entities: [] }];
                  }
                  if (
                    entry
                    && typeof entry === 'object'
                    && Array.isArray((entry as { sigs?: unknown }).sigs)
                    && (entry as { sigs: unknown[] }).sigs.every(item => typeof item === 'string')
                  ) {
                    const entities = Array.isArray((entry as { entities?: unknown }).entities)
                      ? (entry as { entities: unknown[] }).entities.filter((item): item is string => typeof item === 'string')
                      : [];
                    return [{ sigs: (entry as { sigs: string[] }).sigs, entities }];
                  }
                  return [];
                });
                const entities = fp.unmappedLatinTokens ?? [];
                const enforceEntityMatch = isEnforcementOnlyFingerprint(fp.canonicalTokens)
                  && !fp.canonicalTokens.some(token => MAPPED_SUBJECT_TOKENS.has(token));
                if (seenCanonEntries.some(prev =>
                  !areFigureSetsConflicting(fp.numericSignatures, prev.sigs)
                  && (!enforceEntityMatch || !hasUnmappedEntityConflict(entities, prev.entities)))) {
                  return false;
                }
              }
            } catch {
              // Ignore malformed Redis entry and overwrite cleanly below.
            }
          }
        }

        const bucketWrites: Array<[string, string]> = [];
        const leadKey = fp.bracketedLeadTitle ?? (fp.normalizedTitle.length >= 6 ? fp.normalizedTitle : null);
        if (leadKey) {
          const leadHash = digest(['sem-lead:v1', leadKey, Boolean(fp.isPreview)]);
          const leadRedisKey = `news:sem:${scope}:l:${leadHash}`;
          const leadCheck = await checkFigureBucket(leadRedisKey, fp.numericSignatures);
          if (leadCheck.duplicate) return false;
          bucketWrites.push([leadRedisKey, leadCheck.nextPayload]);
        }

        let macroRedisKey: string | null = null;
        let seenMacroEntries: Array<{ period: string | null; subseries: string; figures: string[] }> = [];
        if (fp.macroRelease) {
          const macroHash = digest(['sem-macro:v1', fp.macroRelease.releaseKey, Boolean(fp.isPreview)]);
          macroRedisKey = `news:sem:${scope}:m:${macroHash}`;
          const rawMacro = await redisClient.get(macroRedisKey);
          if (rawMacro) {
            try {
              const parsed = JSON.parse(rawMacro) as unknown;
              if (Array.isArray(parsed)) {
                seenMacroEntries = parsed.filter((entry): entry is { period: string | null; subseries: string; figures: string[] } =>
                  !!entry
                  && typeof entry === 'object'
                  && (typeof (entry as { period?: unknown }).period === 'string' || (entry as { period?: unknown }).period === null)
                  && typeof (entry as { subseries?: unknown }).subseries === 'string'
                  && Array.isArray((entry as { figures?: unknown }).figures)
                  && (entry as { figures: unknown[] }).figures.every(f => typeof f === 'string'));
                if (seenMacroEntries.some(entry =>
                  areMacroPeriodsCompatible(fp.macroRelease!.period, entry.period)
                  && (entry.subseries !== fp.macroRelease!.subseries
                    || !areFigureSetsConflicting(fp.numericSignatures, entry.figures)))) {
                  return false;
                }
              }
            } catch {
              // Ignore malformed Redis entry and overwrite cleanly below.
            }
          }
        }

        const entityBucketUpdates: Array<{ key: string; nextRecords: SemanticFingerprint[] }> = [];
        for (const entity of corporateEntities) {
          const entKey = `news:sem:${scope}:ent:${digest([entity, Boolean(fp.isPreview)])}`;
          let prevRecords: SemanticFingerprint[] = [];
          const rawEnt = await redisClient.get(entKey);
          if (rawEnt) {
            try {
              const parsed = JSON.parse(rawEnt) as unknown;
              if (Array.isArray(parsed)) {
                prevRecords = parsed.filter((entry): entry is SemanticFingerprint =>
                  Boolean(entry) && typeof entry === 'object'
                  && Array.isArray((entry as SemanticFingerprint).canonicalTokens)
                  && Array.isArray((entry as SemanticFingerprint).lexicalTokens)
                  && Array.isArray((entry as SemanticFingerprint).numericSignatures));
                if (prevRecords.some(prev => areSemanticallyDuplicate(fp, prev))) {
                  return false;
                }
              }
            } catch {
              // Ignore malformed Redis entry and overwrite cleanly below.
            }
          }
          entityBucketUpdates.push({ key: entKey, nextRecords: [...prevRecords, fp].slice(-10) });
        }

        for (const key of redisKeys) {
          await redisClient.setEx(key, ttlSeconds, '1');
        }
        if (canonRedisKey) {
          const nextCanonEntries = [
            ...seenCanonEntries,
            { sigs: fp.numericSignatures, entities: fp.unmappedLatinTokens ?? [] },
          ].slice(-10);
          await redisClient.setEx(canonRedisKey, ttlSeconds, JSON.stringify(nextCanonEntries));
        }
        for (const [bucketKey, payload] of bucketWrites) {
          await redisClient.setEx(bucketKey, ttlSeconds, payload);
        }
        if (macroRedisKey && fp.macroRelease) {
          const nextMacroEntries = [
            ...seenMacroEntries,
            {
              period: fp.macroRelease.period,
              subseries: fp.macroRelease.subseries,
              figures: fp.numericSignatures,
            },
          ].slice(-10);
          await redisClient.setEx(macroRedisKey, ttlSeconds, JSON.stringify(nextMacroEntries));
        }
        for (const { key, nextRecords } of entityBucketUpdates) {
          await redisClient.setEx(key, ttlSeconds, JSON.stringify(nextRecords));
        }
        const nextRedisRecent = [
          ...redisRecent,
          { fingerprint: toCompactFingerprint(fp), eventKey, expiresAt: now + ttlSeconds * 1000 },
        ].slice(-MAX_REDIS_RECENT_RECORDS);
        await redisClient.setEx(recentRedisKey, ttlSeconds, JSON.stringify(nextRedisRecent));
      } catch {
        // Fall back to in-memory window when Redis is unavailable
      }
    }

    // 3. Record in in-memory 12h window
    const updated = [...recent, { fingerprint: fp, eventKey, expiresAt: now + ttlSeconds * 1000 }];
    if (updated.length > MAX_RECORDS_PER_SCOPE) {
      updated.splice(0, updated.length - MAX_RECORDS_PER_SCOPE);
    }
    semanticWindowByScope.set(scope, updated);
    return true;
  });
}

// Only collapse high-confidence headline equivalents. Retain sign, percentage,
// period, ticker and direction. A changed amount belongs to a new revision.
export function newsIdentity(item: Partial<NewsItem>) {
  const time = item.publishedAt && new Date(item.publishedAt);
  if (!time || !Number.isFinite(time.getTime()) || !item.market || !item.title) return null;
  const symbols = [...new Set((item.symbols ?? []).map(s => s.trim().toUpperCase()).filter(Boolean))].sort();
  const title = stripHeadlineDecorations(stripLeadingMarketPrefix(item.title, item.market)).toLowerCase();
  if (title.length < 8) return null;
  const topic = title.replace(/\d+(?:,\d{3})*(?:\.\d+)?(?=\s*(?:%|亿元|亿美元|万美元|million\b|billion\b|bps\b))/gu, '#');
  const key = digest([item.market, symbols, time.toISOString().slice(0, 10), topic]);
  return { key, revision: digest([key, title]) };
}

// Fetch the earliest evidence even if it predates the current feed page.
export const recentEventsSql = `WITH recent AS (
  SELECT * FROM news_items ORDER BY published_at DESC NULLS LAST, created_at DESC LIMIT $1
), heads AS (
  SELECT DISTINCT ON (COALESCE(event_key, id::text)) * FROM recent
  ORDER BY COALESCE(event_key, id::text), published_at DESC, created_at DESC, id
)
SELECT h.*, (
  SELECT jsonb_agg(jsonb_build_object('id', n.id, 'source', n.source, 'title', n.title,
    'publishedAt', n.published_at, 'url', n.url) ORDER BY n.published_at, n.id)
  FROM news_items n WHERE n.event_key = h.event_key
) AS timeline
FROM heads h ORDER BY h.published_at DESC, h.created_at DESC`;
