import type { NewsItem } from '../src/models/signal';
import { isHighSignalNews, isQuoteOrSectionStub, isTickerOrQuoteStub, filterHighSignalNews, priorityNews, scoreNewsImportance, workbenchNews } from '../src/services/news/quality-filter';
import { config } from '../src/config';
import { createNewsItem } from '../src/db/queries';
import { enqueueNewsItem } from '../src/queues/news-queue';
import { newsService } from '../src/services/news/adapters/service';
import { translateNewsItemsToChinese } from '../src/services/news/translator';
import { runUSStockFetch, runHKStockFetch, runAStockFetch, runBTCFetch, runMacroFetch } from '../src/services/scheduler/news-fetcher';

jest.mock('../src/config', () => ({ config: { NEWS_MAX_AGE_HOURS: 48, NEWS_FILTER_COMMENTARY: true, ENABLE_AI_SIGNAL: false } }));
jest.mock('../src/db/queries', () => ({ createNewsItem: jest.fn() }));
jest.mock('../src/queues/news-queue', () => ({ enqueueNewsItem: jest.fn() }));
jest.mock('../src/services/news/adapters/service', () => ({ newsService: { fetchNews: jest.fn() } }));
jest.mock('../src/services/news/translator', () => ({ translateNewsItemsToChinese: jest.fn() }));
jest.mock('../src/services/news/filter', () => ({ preFilter: jest.fn(), markAsProcessed: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), debug: jest.fn(), error: jest.fn() } }));

describe('high-signal news quality', () => {
  it.each([
    '为什么美联储历来独立于白宫 - WRAL',
    'Oracle stock... Analysts say... MarketWatch',
    'Allspring, Bessemer Trust commit to AI',
  ])('rejects the reported low-value headline: %s', title => {
    expect(isHighSignalNews({ title }).pass).toBe(false);
  });

  it('keeps the concrete G-7 minerals deal and its dollar value', () => {
    expect(isHighSignalNews({ title: 'Canada Claims $11 Billion Value in G-7-Backed Critical Minerals Deal' }))
      .toEqual({ pass: true, category: 'catalyst' });
  });

  const whitelist = {
    earnings: ['earnings', 'revenue', 'EPS', 'guidance', '财报', '营收', '利润', '业绩'],
    catalyst: ['acquire', 'acquires', 'acquired', 'acquisition', 'merger', 'buyout', 'deal', 'stake', '交易', '收购', '并购',
      'SEC', 'FDA', 'DOJ', 'antitrust', 'approval', 'ban', '监管', '获批'],
    macro: ['FOMC', 'Fed', 'ECB', 'BOJ', 'PBOC', 'CPI', 'PPI', 'GDP', 'payroll', 'rate cut', 'rate hike',
      'treasury', 'yield', 'tariff', 'sanction', '美联储', '央行', '降息', '加息', '通胀', '关税', '国债'],
    market: ['IPO', 'buyback', 'dividend', 'bankruptcy', '亿美元', '亿元', 'halted', 'surges', 'plunges'],
  };
  it.each(Object.entries(whitelist).flatMap(([category, terms]) => terms.map(term => [category, term])))(
    'recognizes %s catalyst %s', (category, term) => {
      expect(isHighSignalNews({ title: `Company reports ${term} update`, source: 'Reuters' })).toEqual({ pass: true, category });
    });

  it.each(['Why', 'How', 'What', "Here's why", "Here's what", 'Here’s why', 'Opinion', 'Commentary',
    'Analysis', 'Editorial', 'Podcast', 'Video', 'Watch', 'Column', 'Transcript', 'Q&A',
    '为什么', '为何', '如何', '深度', '评论', '观点', '专栏', '解读', '科普', '盘点', '视频', '直播'])(
    'rejects %s prefixes despite macro and earnings keywords', prefix => {
      expect(isHighSignalNews({ title: `  ${prefix}: Fed earnings and revenue outlook`, source: 'WRAL' }))
        .toEqual({ pass: false, reason: 'commentary_or_explainer', category: 'commentary' });
    });

  it.each(['Analysts say', 'Analyst say', 'could be good news', 'might be good', 'should you buy',
    'stock to watch', 'stocks to watch', 'best stocks', 'top 10 stocks', 'is it time to buy',
    '分析师表示', '可能是好事', '值得买吗', '怎么看', '这几只股票', '十大'])(
    'rejects opinion phrase %s even alongside a catalyst', phrase => {
      expect(isHighSignalNews({ title: `Oracle stock: ${phrase} after earnings` }).category).toBe('commentary');
      expect(isHighSignalNews({ title: `Oracle stock: ${phrase} after earnings` }).pass).toBe(false);
    });

  it.each(['Motley Fool', 'Seeking Alpha', 'InvestorPlace', 'TipRanks', 'Zacks', '24/7 Wall St'])(
    'rejects stock-picker reporting from %s while preserving factual catalysts', source => {
      expect(isHighSignalNews({ title: 'A compelling investment for patient investors', source }))
        .toMatchObject({ pass: false, category: 'commentary' });
      expect(isHighSignalNews({ title: 'Company raises revenue guidance', source })).toMatchObject({ pass: true, category: 'earnings' });
      expect(isHighSignalNews({ title: 'Why company revenue could rise', source }).pass).toBe(false);
    });

  it.each(['fool.com', 'seekingalpha.com', 'investorplace.com', 'tipranks.com', 'zacks.com', '247wallst.com', 'tikr.com'])(
    'recognizes retail opinion URL %s', domain => {
      expect(isHighSignalNews({ title: 'A compelling long-term investment', url: `https://${domain}/article` }).pass).toBe(false);
    });

  it.each([
    {
      title: '如果我 50 多岁，这 3 个股息之王将成为我投资组合的核心',
      content: 'If I Were in My 50s, These 3 Dividend Kings Would Be the Core of My Portfolio',
      url: 'https://www.fool.com/investing/2026/12/26/if-i-were-in-my-50s-these-3-dividend-kings-would-be-the-core-of-my-portfolio/',
    },
    {
      title: '迈克尔·伯里 (Michael Burry) 在一周内出售了他的 Nvidia 股份，转而在这支 AI 芯片股票中建立新的头寸',
      content: "Michael Burry Sold His Nvidia Stake Within a Week, and He's Building a New Position in This AI Chip Stock Instead",
      url: 'https://www.fool.com/investing/2026/12/26/michael-burry-sold-his-nvidia-stake-within-a-week/',
    },
    {
      title: '博通的股息持续增长。它是最好的人工智能收益股吗？',
      content: "Broadcom's Dividend Keeps Growing. Is It the Best AI Income Stock?",
      url: 'https://www.fool.com/investing/2026/12/26/broadcoms-dividend-keeps-growing-is-it-the-best-ai-income-stock/',
    },
    {
      title: '你应该像沃伦·巴菲特那样出售苹果股票吗？',
      content: 'Should You Sell Apple Stock Like Warren Buffett Did?',
      url: 'https://www.fool.com/investing/2026/12/26/should-you-sell-apple-stock-like-warren-buffett-did/',
    },
    {
      title: '预测：这将是 2027 年表现最好的“七雄”股票（提示：不是 Nvidia）',
      content: 'Prediction: This Will Be the Best-Performing "Magnificent Seven" Stock in 2027',
      url: 'https://www.fool.com/investing/2026/12/25/prediction-this-will-be-the-best-performing-stock/',
    },
    {
      title: 'UPS 支付 54 亿美元股息并刚刚订购 20 架波音 777。它的现金可以同时满足两者吗？',
      content: 'UPS Pays $5.4 Billion in Dividends and Just Ordered 20 Boeing 777s. Can Its Cash Cover Both?',
      url: 'https://www.tikr.com/blog/ups-pays-5-4-billion-in-dividends-and-just-ordered-20-boeing-777s',
    },
    {
      title: 'Big Tech’s Buybacks Have Collapsed This Year. That Cash Is “Flowing Into the Microns,” per Josh Brown',
      url: 'https://www.tikr.com/blog/big-techs-buybacks-have-collapsed',
    },
    {
      title: 'Meta 的 Muse 网络正在 AI 代理上“运行其 FB 护城河剧本”。这对 Meta 的广告业务来说是个好消息',
      url: 'https://www.tikr.com/blog/metas-muse-network-is-running-its-fb-moat-playbook',
    },
    {
      title: '随着人工智能推动数据存储需求，希捷可能面临重大机遇',
      content: 'Seagate Could Be Sitting on a Major Opportunity as AI Drives Demand for Data Storage',
      url: 'https://247wallst.com/investing/2026/12/26/seagate-could-be-sitting-on-a-major-opportunity/',
    },
  ])('blocks retail blog clickbait and stock-picker commentary even when catalyst keywords appear: %j', item => {
    expect(isHighSignalNews({ source: 'yahoo_finance_us', ...item }).pass).toBe(false);
  });

  it.each(['MarketWatch', '市场观察'])(
    'rejects analyst sentiment from %s without blocking straight reporting', source => {
      expect(isHighSignalNews({ title: 'Oracle earnings leave analysts bullish', source })).toMatchObject({ pass: false, category: 'commentary' });
      expect(isHighSignalNews({ title: 'Oracle raises revenue guidance', source }).pass).toBe(true);
      expect(isHighSignalNews({ title: `Oracle股票：分析师表示看好业绩 - ${source}` }).pass).toBe(false);
    });

  it('allows straight WRAL reporting and ordinary reporting without whitelist words', () => {
    expect(isHighSignalNews({ title: 'Fed announces rate cut', source: 'WRAL' }).pass).toBe(true);
    expect(isHighSignalNews({ title: 'Company appoints new chief executive', source: 'Reuters' })).toEqual({ pass: true });
    expect(isHighSignalNews({ title: 'Howard provides feedback on security standards' })).toEqual({ pass: true });
  });

  it.each(['commits to', 'committed to', 'commit to', '致力于', 'partners with', 'wins award', 'named to', 'honored', '荣膺', '荣获'])(
    'rejects soft PR %s despite a macro mention', phrase => {
      expect(isHighSignalNews({ title: `Company ${phrase} Fed innovation initiative` }))
        .toEqual({ pass: false, reason: 'soft_pr', category: 'pr' });
    });

  it.each(['$11 billion', '$250,000', '€12 million', '20亿美元', '15亿元', 'USD 500000'])(
    'keeps a partnership with a concrete financial size %s', amount => {
      expect(isHighSignalNews({ title: `Company partners with supplier in ${amount} contract` }).pass).toBe(true);
      expect(isHighSignalNews({ title: 'Company partners with supplier', content: `The contract is worth ${amount}.` }).pass).toBe(true);
    });

  it('keeps financial data found in content without letting it rescue commentary or PR', () => {
    expect(isHighSignalNews({ title: 'Company announces results', content: 'Revenue grew 12%.' })).toEqual({ pass: true, category: 'earnings' });
    expect(isHighSignalNews({ title: 'Why this matters', content: 'Fed rate cut and $11 billion deal' }).pass).toBe(false);
    expect(isHighSignalNews({ title: 'Company wins award', content: 'Revenue grew 12%.' }).pass).toBe(false);
    expect(isHighSignalNews({ title: 'Company raises revenue guidance', content: 'Analysts say this could be good news.' }).pass).toBe(true);
  });

  it.each([
    { title: '美联储的独立性', content: 'Why the Fed is independent - WRAL' },
    { title: '甲骨文股价上涨', content: 'Article body\n\n原始标题: Oracle stock... Analysts say... MarketWatch' },
    { title: '企业增加人工智能投入', content: 'Allspring, Bessemer Trust commit to AI' },
    { title: '外汇、债券未来一周：大量利率决策、关键数据成为焦点 - 华尔街日报', source: 'google_news_macro' },
    { title: 'TradingView 推出港交所期权 - FX News Group', source: 'google_news' },
    { title: 'Week Ahead: Central Banks and CPI Data in Focus', source: 'WSJ' },
  ])('classifies translated historical headlines and low-signal roundups/PR: %j', item => {
    expect(isHighSignalNews(item).pass).toBe(false);
  });

  it('handles missing fields and filters without mutating or reordering items', () => {
    for (const item of [{}, { title: '' }, { title: ' \n ' }]) expect(isHighSignalNews(item)).toEqual({ pass: false, reason: 'missing_title' });
    const items = [
      { title: 'Company reports earnings', id: 'one', content: 'Revenue grew.' },
      { title: 'Why the Fed matters', id: 'two' },
      { title: 'Company IPO announced', id: 'three' },
    ];
    const before = structuredClone(items);
    const result = filterHighSignalNews(items);
    expect(result).toEqual([items[0], items[2]]);
    expect(result[0]).toBe(items[0]);
    expect(items).toEqual(before);
    expect(filterHighSignalNews([])).toEqual([]);
    expect(filterHighSignalNews([{}, { title: 'Opinion: Fed' }])).toEqual([]);
  });
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const browserFilter = require('../public/js/news-quality-filter.js') as {
  classifyIncidentOrEntertainmentNoise(item: Partial<NewsItem>): string | null;
  classifyNonFinancialNoise(item: Partial<NewsItem>): string | null;
  classifySectionOrFootageNoise(item: Partial<NewsItem>): string | null;
  isHighSignalNews: typeof isHighSignalNews;
  priorityNews: typeof priorityNews;
};

describe('Chinese airstrikes in the browser quality filter', () => {
  it('does not prioritize the FlyDubai attack as a macro event', () => {
    const item = { source: 'wsj', title: '阿联酋迪拜航空袭击事件副驾驶称制作视频赞扬基地组织' };
    expect(browserFilter.priorityNews(item)).toEqual({ pass: false, reason: 'no_material_event' });
  });

  it('still requires evidence of an actual strike', () => {
    expect(browserFilter.priorityNews({ title: '中东空袭风险降低' })).toEqual({ pass: false, reason: 'no_material_event' });
  });

  it.each([
    ['警方调查迪拜航空袭击事件与大规模枪击案的关联', 'non_financial_incident'],
    ['欧安组织讨论迪拜航空袭击事件', 'non_financial_diplomacy'],
  ])('does not use 航空袭击 as market context: %s', (title, reason) => {
    expect(browserFilter.isHighSignalNews({ title })).toMatchObject({ pass: false, reason });
  });

  it.each([
    '以色列对黎巴嫩发动空袭',
    '美军空袭伊朗军事设施',
    '空袭击中目标',
    '欧安组织证实空袭击中目标',
    '大规模枪击案后，空袭击中武装组织据点',
  ])('prioritizes a genuine airstrike as macro: %s', title => {
    expect(browserFilter.priorityNews({ title })).toEqual({ pass: true, category: 'macro' });
  });
});

describe('IMF research archives and announcements', () => {
  it.each([
    '人工智能在挪威的传播：从采用到生产力提高；基金组织精选问题文件第 202/113 号； 2026 年 10 月 22 日 - 国际货币基金组织图书馆',
    '挪威生产率研究 - 国际货币基金组织图书馆',
    '基金组织精选问题文件第 202/113 号',
    '国际货币基金组织精选问题文件：挪威的生产率增长',
    '基金组织工作论文：通胀与利率',
    '国际货币基金组织工作论文：全球资本流动',
    '基金组织工作人员讨论说明：财政政策与增长',
    '国际货币基金组织工作人员讨论说明：主权债务重组',
    '基金组织技术援助报告：税收管理',
    '国际货币基金组织技术援助报告：国债市场发展',
    'Norway: IMF Selected Issues Paper No. 2026/113',
    'Selected Issues Paper: Productivity in Norway',
    'GDP Growth and Inflation - IMF Working Paper No. 26/113',
    'Fiscal Policy and Growth - imf  working paper',
    'Public Debt Management - IMF eLibrary',
    'IMF Technical Assistance Report: Tax Administration',
    'IMF Staff Discussion Note: Sovereign Debt Restructuring',
  ])('rejects archived IMF publications: %s', title => {
    const item = { source: 'imf', title };
    const rejection = { pass: false, reason: 'academic_or_working_paper', category: 'commentary' };
    expect(browserFilter.isHighSignalNews(item)).toEqual(rejection);
    expect(isHighSignalNews(item)).toEqual(rejection);
  });

  it('recognizes an IMF paper label preserved only in the original headline', () => {
    expect(isHighSignalNews({
      source: 'imf',
      title: '挪威的生产率增长',
      content: '原始标题: Productivity Growth in Norway - IMF Working Paper',
    })).toEqual({ pass: false, reason: 'academic_or_working_paper', category: 'commentary' });
  });

  it.each([
    'IMF approves $3 billion loan program for Argentina',
    'IMF cuts 2027 global GDP growth forecast to 2.8% in World Economic Outlook',
    '国际货币基金组织在《世界经济展望》中下调2027年全球经济增长预期至2.8%',
    '国际货币基金组织批准向埃及提供30亿美元紧急救助贷款',
  ])('keeps IMF forecast revisions and loan approvals: %s', title => {
    const item = { source: 'imf', title };
    expect(browserFilter.isHighSignalNews(item).pass).toBe(true);
    expect(isHighSignalNews(item).pass).toBe(true);
  });

  it('keeps an IMF announcement that cites a working paper in the body', () => {
    expect(isHighSignalNews({
      source: 'imf',
      title: 'IMF approves $3 billion loan program for Argentina',
      content: 'An earlier IMF Working Paper examined Argentina’s debt sustainability.',
    }).pass).toBe(true);
  });
});

describe('personal finance and family advice columns', () => {
  const reason = 'personal_finance_advice';
  const marketWatchColumns = [
    {
      original: 'Should I start tax-loss harvesting and sell my mutual funds by Dec. 31? My financial adviser says yes.',
      translated: '我是否应该在 12 月 31 日之前开始收取税收损失并出售我的共同基金？我的财务顾问说是的。',
    },
    {
      original: '‘I found him researching a trip to Japan’: My husband, 62, wants to retire. Is it selfish to ask him to wait?',
      translated: '“我发现他正在研究去日本旅行”：我 62 岁的丈夫想要退休。让他等是自私吗？',
    },
    {
      original: 'My brother took in our father — now he’s evicting my sisters from our family home. What can I do?',
      translated: '我哥哥收留了我们的父亲——现在他要把我的姐妹们赶出我们家。我能做些什么？',
    },
  ];

  it.each([
    ...marketWatchColumns.flatMap(({ original, translated }) => [
      { title: original },
      { title: translated },
      { title: translated, source: 'marketwatch', content: `读者来信\n\n原始标题: ${original}` },
    ]),
    { title: '年末税务规划', content: `原始标题: ${marketWatchColumns[0].original}` },
    { title: 'My wife and I have .5 million saved for retirement — should we pay off our mortgage?' },
    { title: '我和妻子为退休存了150万美元。我们应该还清房贷吗？' },
    { title: 'I’m 59 with $850,000 in my 401(k). Can I afford to retire next year? - MarketWatch' },
    { title: '我今年58岁，有200万元存款。我能提前退休吗？' },
    { title: 'Should we pay off our mortgage? The Fed just cut rates.' },
    { title: '“I’m scared”: Can we afford to retire at 55?' },
    { title: 'I inherited $300,000. Should I pay off my student loans?' },
    { title: '我欠了10万元信用卡债务。我应该先还钱还是买房？' },
    { title: 'My sister wants the house our parents left us. Is that fair?' },
    { title: '我姐姐想独占父母留下的房子。这样公平吗？' },
  ])('rejects reader questions at ingestion and both push gates: %j', item => {
    const rejection = { pass: false, reason };
    expect(browserFilter.classifyNonFinancialNoise(item)).toBe(reason);
    expect(browserFilter.isHighSignalNews(item)).toEqual({ ...rejection, category: 'commentary' });
    expect(browserFilter.priorityNews(item)).toMatchObject(rejection);
    expect(isHighSignalNews(item)).toEqual({ ...rejection, category: 'commentary' });
    expect(priorityNews(item)).toMatchObject(rejection);
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, tier: 'low', rejectReason: reason });
  });

  it.each([
    { title: 'Fed Chair Powell says "I do not expect a rate cut before summer" after inflation beats estimates' },
    { title: '"I will step down as CEO," Intel chief tells investors as quarterly revenue misses' },
    { title: 'US Treasury updates 401(k) retirement tax rules as Congress passes spending bill' },
    { title: 'SK Hynix to buy about  billion of equipment from ASML' },
    { title: 'SK Hynix to buy about $8 billion of equipment from ASML' },
    { title: '“I will retire in June,” Intel CEO tells investors after reporting earnings' },
    { title: '英特尔首席执行官宣布：“我将在明年退休”，公司同时上调营收指引' },
    { title: '美国财政部更新退休账户税收规定，国会通过支出法案' },
    { title: 'Fed official asks “Should we cut rates?” as mortgage rates rise' },
    { title: 'Bank CEO: We expect mortgage rates to fall. By how much?' },
    { title: '美联储官员：我们为什么要降息？房贷利率继续回落' },
    { title: 'Congress passes pension bill', content: 'A worker asked, “Should I move my retirement savings?”' },
  ])('preserves reporting even from the same publisher: $title', article => {
    const item = { source: 'marketwatch', ...article };
    expect(browserFilter.classifyNonFinancialNoise(item)).toBeNull();
    expect(browserFilter.isHighSignalNews(item).pass).toBe(true);
    expect(isHighSignalNews(item).pass).toBe(true);
    expect(scoreNewsImportance(item).rejectReason).not.toBe(reason);
  });
});

describe('publisher-only RSS headlines', () => {
  const publisher = '报'.repeat(40);

  it.each([
    {
      title: '新浪网· - 新浪网',
      content: '<a href="https://news.google.com/rss/articles/CBMiY0" target="_blank">新浪网·</a>&nbsp;&nbsp;<font color="#6f6f6f">新浪网</font>',
    },
    { title: '腾讯网 - 腾讯网' },
    { title: 'Reuters - Reuters' },
    { title: 'Bloomberg | Bloomberg' },
    { title: 'Yahoo Finance — Yahoo Finance' },
    { title: '• ＹＡＨＯＯ   finance… ｜ Yahoo Finance；' },
    { title: `・${publisher}： – ${publisher}` },
  ])('rejects repeated publisher names at both gates: $title', article => {
    const item = { source: 'google_news', ...article };
    const rejection = { pass: false, reason: 'section_or_topic_stub' };
    expect(browserFilter.isHighSignalNews(item)).toMatchObject(rejection);
    expect(browserFilter.priorityNews(item)).toMatchObject(rejection);
    expect(isHighSignalNews(item)).toMatchObject(rejection);
    expect(priorityNews(item)).toMatchObject(rejection);
  });

  it.each([
    '新浪科技：腾讯发布2026年财报营收增长15% - 新浪网',
    'Reuters: Fed holds rates steady at 4.25%-4.50% - Reuters',
    'Fed holds rates - Fed holds rates',
  ])('preserves event headlines at both gates: %s', title => {
    const item = { source: 'google_news', title };
    expect(isHighSignalNews(item).pass).toBe(true);
    expect(priorityNews(item).pass).toBe(true);
  });

  it.each([
    '港股开盘|恒生指数低开0.31%；公用事业指数领涨；比亚迪(01211)涨2.15% - Moomoo',
    'Reuters - Bloomberg',
    'Reuters-Reuters',
    '·· - …',
    `${publisher}社 - ${publisher}社`,
  ])('keeps non-stubs out of the publisher rule: %s', title => {
    const item = { source: 'google_news', title };
    expect(browserFilter.classifySectionOrFootageNoise(item)).toBeNull();
    expect(browserFilter.isHighSignalNews(item).pass).toBe(true);
    expect(isHighSignalNews(item).reason).not.toBe('section_or_topic_stub');
    expect(priorityNews(item).reason).not.toBe('section_or_topic_stub');
  });
});

describe('documentary coverage', () => {
  const original = 'Documentaries in 2026: you can see everything and still learn nothing';

  it.each([
    {
      source: 'ft',
      title: '2026年的纪录片：你可以看到一切，但仍然一无所获',
      content: `原始标题: ${original}`,
      url: 'https://www.ft.com/content/cb8ee4e3-2adb-4422-a483-51e46065acb3',
    },
    { title: original },
    { title: 'New documentary explores art house cinema' },
    { title: '一部关于艺术电影的新纪录片' },
    { title: '镜头里的2026年', content: `原始标题: ${original}` },
  ])('rejects non-financial features at ingestion and both push gates: $title', item => {
    const reason = 'entertainment_feature';
    const rejection = { pass: false, reason };
    expect(browserFilter.classifyIncidentOrEntertainmentNoise(item)).toBe(reason);
    expect(browserFilter.isHighSignalNews(item)).toMatchObject(rejection);
    expect(browserFilter.priorityNews(item)).toMatchObject(rejection);
    expect(isHighSignalNews(item)).toMatchObject(rejection);
    expect(priorityNews(item)).toMatchObject(rejection);
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: reason });
  });

  it.each([
    'Netflix documentary slate lifts quarterly revenue and stock',
    '奈飞纪录片热播推动季度营收与股价上涨',
    'SEC investigates firm after fraud documentary',
    'Disney expands documentary production in Asia',
    '传媒集团宣布收购纪录片制作公司',
  ])('preserves financial and corporate news: %s', title => {
    const item = { title };
    expect(browserFilter.classifyIncidentOrEntertainmentNoise(item)).toBeNull();
    expect(browserFilter.isHighSignalNews(item).pass).toBe(true);
    expect(isHighSignalNews(item).pass).toBe(true);
  });
});

describe('media-entertainment section', () => {
  const section = 'https://asia.nikkei.com/business/media-entertainment/';

  it.each([
    {
      title: '从鸡蛋到卫生纸，日本夹娃娃机游乐场挖掘新需求',
      content: "From eggs to toilet paper, Japan's claw machine arcades tap new demand",
      url: section + 'from-eggs-to-toilet-paper-japan-s-claw-machine-arcades-tap-new-demand',
    },
    {
      title: '2026年AI短剧吸引中国关注，BTS卷土重来',
      content: "2026 saw short AI dramas capture China's attention, BTS make a comeback",
      url: section + '2026-saw-short-ai-dramas-capture-china-s-attention-bts-make-a-comeback',
    },
    {
      title: 'Microdramas draw a second wave of fans in Japan',
      url: section + 'microdramas-in-japan',
    },
    {
      title: 'Netflix brings classic anime to a new generation',
      url: 'https://example.org/Media-Entertainment/netflix-anime?ref=earnings',
    },
    { title: 'Disney star shares her memories of filming in Japan', url: section + 'filming-in-japan' },
    { title: 'BTS concert attracts 5 million viewers worldwide', url: section + 'bts-concert' },
    { title: 'Tokyo festival brings fine art to cinema audiences', url: section + 'film-festival' },
  ])('rejects features at ingestion and both push gates: $title', article => {
    const item = { source: 'nikkei', ...article };
    const reason = 'lifestyle_or_feature';
    expect(browserFilter.classifyNonFinancialNoise(item)).toBe(reason);
    expect(browserFilter.isHighSignalNews(item)).toEqual({ pass: false, reason, category: 'commentary' });
    expect(browserFilter.priorityNews(item)).toMatchObject({ pass: false, reason });
    expect(isHighSignalNews(item)).toEqual({ pass: false, reason, category: 'commentary' });
    expect(priorityNews(item)).toMatchObject({ pass: false, reason });
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: reason });
  });

  it.each([
    { title: '索尼发布季度财报，游戏业务营收同比增长12%' },
    { title: 'Netflix raises earnings guidance as streaming revenue grows' },
    { title: 'Disney acquires independent animation studio' },
    { title: '腾讯音乐宣布收购独立唱片公司' },
    { title: 'Tencent Music unit files for Hong Kong IPO' },
    { title: '腾讯音乐旗下流媒体平台申请在香港上市' },
    { title: 'Disney agrees to pay $500 million for a film library' },
    { title: '迪士尼股价盘中上涨8%' },
    { title: 'K-pop label shares jump 12% in Seoul' },
    { title: 'EU opens antitrust probe into Disney streaming practices' },
    { title: '腾讯音乐因独家授权协议遭监管部门罚款' },
    { title: 'Sony expands its short dramas unit', content: 'The division reported record profits last quarter.' },
    { title: 'Sony expands its documentary unit', content: 'The division reported record profits last quarter.' },
    { title: '索尼音乐公布新计划', content: '公司将调整业务布局。\n\n原始标题: Sony Music confirms spin-off of streaming unit' },
  ])('preserves financial catalysts in the headline, body or original title: $title', article => {
    const item = { source: 'nikkei', url: section + 'company-news', ...article };
    expect(browserFilter.classifyNonFinancialNoise(item)).toBeNull();
    expect(isHighSignalNews(item).pass).toBe(true);
  });

  it('leaves similar section names outside the rule', () => {
    const item = { title: 'Japan’s arcades attract new customers', url: 'https://example.org/media-entertainment-tech/arcades' };
    expect(browserFilter.classifyNonFinancialNoise(item)).toBeNull();
    expect(isHighSignalNews(item).pass).toBe(true);
  });
});

describe('quality filtering before translation, persistence and delivery queueing', () => {
  const catalyst = { title: 'Company raises earnings guidance', publishedAt: new Date(), source: 'wire' };
  const commentary = { title: 'Why Fed independence matters', publishedAt: new Date(), source: 'WRAL' };

  beforeEach(() => {
    jest.clearAllMocks();
    config.NEWS_FILTER_COMMENTARY = true;
    jest.mocked(newsService.fetchNews).mockResolvedValue({ items: [commentary, catalyst], source: 'wire', fetchedAt: new Date() });
    jest.mocked(translateNewsItemsToChinese).mockImplementation(async items => items);
    jest.mocked(createNewsItem).mockResolvedValue({ id: 'stored' } as NewsItem);
  });

  it.each([runUSStockFetch, runHKStockFetch, runAStockFetch, runBTCFetch, runMacroFetch])(
    'filters each market ingestion path: %p', async runFetch => {
      expect(await runFetch()).toBe(1);
      expect(translateNewsItemsToChinese).toHaveBeenCalledWith([catalyst]);
      expect(createNewsItem).toHaveBeenCalledTimes(1);
      expect(createNewsItem).toHaveBeenCalledWith(catalyst);
      expect(enqueueNewsItem).toHaveBeenCalledTimes(1);
      expect(enqueueNewsItem).toHaveBeenCalledWith('stored');
    });

  it('defaults to filtering when older config mocks omit the flag', async () => {
    delete (config as Partial<typeof config>).NEWS_FILTER_COMMENTARY;
    expect(await runUSStockFetch()).toBe(1);
    expect(translateNewsItemsToChinese).toHaveBeenCalledWith([catalyst]);
  });

  it('retains repeated sources without requeueing and accepts a later revision', async () => {
    jest.mocked(createNewsItem).mockResolvedValueOnce({ id: 'copy', firstRevision: false } as NewsItem);
    expect(await runUSStockFetch()).toBe(1);
    expect(enqueueNewsItem).not.toHaveBeenCalled();
    expect(await runUSStockFetch()).toBe(1);
    expect(enqueueNewsItem).toHaveBeenCalledTimes(1);
  });

  it('supports disabling ingestion filtering', async () => {
    config.NEWS_FILTER_COMMENTARY = false;
    expect(await runUSStockFetch()).toBe(2);
    expect(translateNewsItemsToChinese).toHaveBeenCalledWith([commentary, catalyst]);
    expect(createNewsItem).toHaveBeenCalledTimes(2);
    expect(enqueueNewsItem).toHaveBeenCalledTimes(2);
  });

  it('does not store or enqueue an entirely rejected batch', async () => {
    jest.mocked(newsService.fetchNews).mockResolvedValue({ items: [commentary], source: 'wire', fetchedAt: new Date() });
    expect(await runUSStockFetch()).toBe(0);
    expect(translateNewsItemsToChinese).toHaveBeenCalledWith([]);
    expect(createNewsItem).not.toHaveBeenCalled();
    expect(enqueueNewsItem).not.toHaveBeenCalled();
  });
});

describe('material news alerts', () => {
  it.each(['Apple shares jump 4.9%', 'Bloomberg Talks: Mustafa Suleyman', 'Jane Doe: Profile and Biography', '某某公司：简介和传记',
    '美联储官员敦促加息', '美联储或将降息25个基点', 'Apple could raise guidance', 'Company news',
    '比特币忠实信徒正在失去他们的宗教信仰并套现', 'Why earnings beat expectations'])('keeps %s out of alerts', title => {
    expect(priorityNews({ title, content: 'Fed announces rate cut' }).pass).toBe(false);
  });
  it.each(['Apple shares jump 5%', '公司股价下跌14%', '美联储宣布降息25个基点', '苹果营收同比增长12%', '华为称Ascend出货量突破100万台，超出预期',
    'Company files for bankruptcy', 'FDA approves new treatment', 'Company announces $2 billion buyback',
    'Apple raises earnings guidance', 'GameStop 申请发行 6 亿股新股'])('alerts on %s', title => {
    expect(priorityNews({ title }).pass).toBe(true);
  });
  it('rejects demo items before translation even when commentary is allowed', async () => {
    const demo = { title: '腾讯营收同比增长15%', url: 'https://example.com/news/6' };
    jest.mocked(newsService.fetchNews).mockResolvedValue({ items: [demo], source: 'mcp', fetchedAt: new Date() });
    config.NEWS_FILTER_COMMENTARY = false;
    expect(await runHKStockFetch()).toBe(0);
    expect(priorityNews(demo).reason).toBe('demo');
  });
  it('keeps a noteworthy report behind a burst of ordinary reports without displaying demo data', () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ title: 'ordinary ' + i } as NewsItem));
    const news = workbenchNews([{ url: 'https://example.com/news/2' } as NewsItem, ...items, { title: 'Fed cuts rates' } as NewsItem]);
    expect(news).toHaveLength(30);
    expect(news[0]).toEqual(items[0]);
    expect(news.at(-1)?.title).toBe('Fed cuts rates');
  });

  it.each([
    { title: 'Cambria Fixed Income Trend ETF declares $0.2237 dividend', source: 'seekingalpha' },
    { title: 'Nuveen ESG Large Cap ETF declares $0.4034 dividend', source: 'seekingalpha' },
    { title: 'FlexShares Quality Dividend Defensive Index Fund declares quarterly distribution of $0.5025', source: 'seekingalpha' },
    { title: 'Apple Hospitality declares $0.08 dividend', source: 'seekingalpha' },
    { title: 'Apple Hospitality 宣布派息 0.08 美元', content: 'Apple Hospitality declares $0.08 dividend', source: 'seekingalpha' },
    { title: 'Cambria 外国股东收益 ETF 宣布股息 0.6032 美元', content: 'Cambria Foreign Shareholder Yield ETF declares $0.6032 dividend', source: 'seekingalpha' },
    { title: 'FlexShares 优质股息防御指数基金宣布季度分配为 0.5025 美元', source: 'seekingalpha' },
    { title: 'Corgi U.S. Equities 15% Structured Buffr ETF-May S declares $0.1661 dividend', source: 'seekingalpha' },
    { title: 'Corgi 美国股票 15% 结构性 Bffr ETF - July S 宣布股息 0.0711 美元', content: 'Corgi US Equities 15% Structured Bffr ETF - July S declares $0.0711 dividend', source: 'seekingalpha' },
    { title: 'Corgi 美国股票 10% Strctrd Bffr ETF - Aug S 宣布股息 0.0363 美元', content: 'Corgi US Equities 10% Strctrd Bffr ETF - Aug S declares $0.0363 dividend', source: 'seekingalpha' },
    { title: 'Cadiz Inc. 8.875% DEP PFD A 宣布股息 0.55 美元', content: 'Cadiz Inc. 8.875% DEP PFD A declares $0.55 dividend', source: 'seekingalpha' },
    { title: 'Cadiz Inc. 8.875% DEP PFD A 宣布 0.55 美元股息', source: 'seekingalpha' },
  ])('filters out routine per-share dividend/distribution boilerplate before persistence and push: %j', item => {
    expect(isHighSignalNews(item)).toMatchObject({ pass: false, reason: 'routine_dividend_notice' });
    expect(priorityNews(item).pass).toBe(false);
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: 'routine_dividend_notice' });
  });

  it.each([
    'Apple raises quarterly dividend by 10% to $0.28',
    'Costco declares $15 per share special dividend',
    'Walgreens cuts dividend by 48%',
    'Intel suspends dividend amid restructuring',
    'Meta initiates $0.50 quarterly dividend',
    'Apple declares $1.5 billion dividend payout',
    'XYZ declares $0.50 dividend (yield 8.5%)',
    '好市多宣布派发每股15美元特别股息',
    'Centerspace 宣布 0.004 美元特别股息',
  ])('preserves material dividend catalysts: %s', title => {
    expect(isHighSignalNews({ title, source: 'seekingalpha' }).pass).toBe(true);
  });

  it('does not misclassify Apple Hospitality REIT as mega-cap Apple Inc.', () => {
    const item = { title: 'Apple Hospitality reports revenue growth', source: 'seekingalpha' };
    const scored = scoreNewsImportance(item);
    expect(scored.score).toBe(58);
  });

  it.each([
    { title: "Check out On Holding AG's stock price (ONON) in real time", source: 'cnbc' },
    { title: "Check out SPGSCI NA CP TR's stock price (.SPGSHGTR) in real time", source: 'cnbc' },
    { title: '实时查看On Holding AG的股价（ONON）', content: "Check out On Holding AG's stock price (ONON) in real time", source: 'cnbc' },
    { title: '实时查看三菱UFJ金融集团公司的股价（8306.T-JP&--SOURCE=OTS）', source: 'cnbc' },
    { title: 'TSLA, AMZN, NVDA, GME, VLO, MSFT, TGT, MSFT, HD, BABA - Stock Price, Quote', source: 'cnbc' },
    { title: 'ESCV1、SPX、SPY、DIA、QQQ - 股票价格、报价', source: 'cnbc' },
    { title: 'Transportation News: Airlines, Autos, Roads and Rails', source: 'cnbc' },
    { title: '交通新闻：航空、汽车、公路和铁路', source: 'cnbc' },
    { title: 'Politics & Policy', source: 'cnbc' },
    { title: '政治与政策', source: 'cnbc' },
    { title: 'Latest News', source: 'cnbc' },
    { title: 'NVIDIA Corp.', url: 'https://www.cnbc.com/quotes/NVDA', source: 'cnbc' },
  ])('filters out quote pages and section index stubs before persistence and push: %j', item => {
    expect(isHighSignalNews(item)).toMatchObject({ pass: false, reason: 'quote_or_section_stub' });
    expect(priorityNews(item).pass).toBe(false);
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: 'quote_or_section_stub' });
  });

  it.each([
    '俄罗斯铝业联合公司（0486.HK）股票价格、新闻、报价和历史 - 雅虎财经',
    'United Company RUSAL (0486.HK) Stock Price, News, Quote & History - Yahoo Finance',
    'AAPL Stock Price, News, Quote and History',
    '腾讯控股（0700.HK）股价、新闻、报价与历史 - 雅虎财经',
  ])('rejects Yahoo Finance quote pages syndicated by Google News: %s', title => {
    const item = { title, source: 'google_news' };
    expect(isQuoteOrSectionStub(item)).toBe(true);
    expect(isTickerOrQuoteStub(item)).toBe(true);
    expect(isHighSignalNews(item)).toMatchObject({ pass: false, reason: 'quote_or_section_stub' });
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: 'quote_or_section_stub' });
  });

  it.each([
    '俄罗斯铝业联合公司股票价格因制裁传闻大跌8%',
    'Apple stock price surges 6% after quarterly earnings news beats estimates',
  ])('does not mistake market moves for quote pages: %s', title => {
    const item = { title, source: 'google_news' };
    expect(isQuoteOrSectionStub(item)).toBe(false);
    expect(isTickerOrQuoteStub(item)).toBe(false);
  });

  it('rejects bare section index stub "Analysis" across ingestion and push gates', () => {
    const item = { title: 'Analysis', source: 'cnbc' };
    expect(isHighSignalNews(item).pass).toBe(false);
    expect(priorityNews(item).pass).toBe(false);
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
  });

  it.each([
    'Apple stock price jumps 8% after beating quarterly earnings',
    'Nvidia shares rally as AI chip orders surge',
  ])('preserves genuine news titles containing price words: %s', title => {
    expect(isHighSignalNews({ title, source: 'cnbc' }).pass).toBe(true);
  });

  it.each([
    [{ title: '韩国 83.5%。', source: 'wallstreetcn' }, 'bare_stat_fragment'],
    [{ title: '华尔街见闻早餐 | 2026年12月21日', content: '美联储降息预期升温，国债收益率走低', source: 'wallstreetcn' }, 'roundup_or_preview'],
    [{ title: '东方财富财经早餐 12月21日周一', source: 'eastmoney' }, 'roundup_or_preview'],
    [{ title: '12月21日国内四大证券报纸、重要财经媒体头版头条内容精华摘要', source: 'eastmoney' }, 'roundup_or_preview'],
    [{ title: '提醒：日内请重点关注（以下均为北京时间）', source: 'wallstreetcn' }, 'roundup_or_preview'],
    [{ title: '经济日报金观平：防止资本异化为创新“堵门人”', source: 'wallstreetcn' }, 'commentary_or_explainer'],
    [{ title: '北京商报侃股：莫把机构调研当投资背书', source: 'eastmoney' }, 'commentary_or_explainer'],
    [{ title: '北京商报：募资长期“躺平”不可取', source: 'eastmoney' }, 'commentary_or_explainer'],
    [{ title: '大手笔分红 即将到账！', source: 'eastmoney' }, 'commentary_or_explainer'],
  ])('filters out bare fragments, Chinese morning digests, calendar stubs, and op-eds: %j', (item, expectedReason) => {
    expect(isHighSignalNews(item)).toMatchObject({ pass: false, reason: expectedReason });
    expect(priorityNews(item).pass).toBe(false);
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: expectedReason });
  });

  it.each([
    { title: '韩国12月进口20天同比 27.8%，前值 39.4%。', source: 'wallstreetcn' },
    { title: '石四药集团：阿奇霉素通过欧盟CEP认证。', source: 'wallstreetcn' },
    { title: '信达生物：拟15亿元现金全资收购浦合医药', source: 'eastmoney' },
    { title: '美国CPI 3.2%', source: 'reuters' },
  ])('preserves concrete data releases and company catalysts: %j', item => {
    expect(isHighSignalNews(item).pass).toBe(true);
  });

  it.each([
    {
      title: '湖人队的卢卡·东契奇（四人组）将缺席圣诞对阵 76 人队的比赛',
      content: "原始标题: Lakers' Luka Doncic (quad) to miss Christmas game vs. 76ers",
      source: 'reuters',
    },
    {
      title: '前中量级冠军村田亮太将领导日本传奇的帝拳拳击馆',
      content: "原始标题: Ex-middleweight champ Ryota Murata to lead Japan's storied Teiken boxing gym",
      url: 'https://asia.nikkei.com/spotlight/sports/ex-middleweight-champ-ryota-murata-to-lead-japan-s-storied-teiken-boxing-gym',
      source: 'nikkei',
    },
    {
      title: '超越阿育吠陀：在印度健康疗养胜地放慢脚步',
      content: '原始标题: Beyond Ayurveda: slowing down at an Indian wellness retreat',
      url: 'https://asia.nikkei.com/life-arts/life/beyond-ayurveda-slowing-down-at-an-indian-wellness-retreat',
      source: 'nikkei',
    },
    {
      title: '2027 年孟买电视租赁价目表：Rentomojo 的 32 英寸 LED 每月 458 卢比起，Smart LED 每月 685 卢比，Google TV 748 卢比，55 英寸三星超高清每月 2,939 卢比',
      content: '原始标题: Mumbai TV Rental Price List 2027: Rentomojo 32-inch LED Starts at Rs 458/Month, Smart LED at Rs 685, Google TV at Rs 748, and 55-inch Samsung Ultra HD at Rs 2,939',
      url: 'https://finance.yahoo.com/real-estate/articles/mumbai-tv-rental-price-list-224200226.html',
      source: 'yahoo_finance_us',
      symbols: ['GOOGL'],
    },
    {
      title: '南非短跑运动员 Munyai 去世，享年 28 岁',
      content: '原始标题: South African sprinter Munyai dies at 28',
      source: 'reuters',
    },
    {
      title: '德鲁·罗森豪斯：NFL 的赛程最艰苦，而且没有完全保障的合同',
      content: '原始标题: Drew Rosenhaus: NFL has toughest schedule without fully guaranteed contracts',
      source: 'cnbc',
    },
  ])('filters non-financial sports, lifestyle, and consumer rental price-list noise before persistence and push: %j', item => {
    expect(isHighSignalNews(item)).toMatchObject({ pass: false, reason: 'non_financial_noise' });
    expect(priorityNews(item)).toMatchObject({ pass: false, reason: 'non_financial_noise' });
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: 'non_financial_noise' });
  });

  it.each([
    {
      title: '特许通讯公司就电视转播权起诉洛杉矶湖人队',
      content: '原始标题: Charter Communications sues L.A. Lakers over TV rights',
      url: 'https://www.wsj.com/business/media/charter-communications-sues-l-a-lakers-over-tv-rights-6ac73f18',
      source: 'wsj',
    },
    {
      title: '香港机场贵宾室运营商关注的不仅仅是亚洲航班的需求',
      content: '原始标题: Hong Kong airport lounge operator eyes demand beyond just flights in Asia',
      url: 'https://asia.nikkei.com/business/travel-leisure/hong-kong-airport-lounge-operator-eyes-demand-beyond-just-flights-in-asia',
      source: 'nikkei',
    },
  ])('preserves legitimate business/corporate stories in sports media and travel sectors: %j', item => {
    expect(isHighSignalNews(item).pass).toBe(true);
  });

  it.each([
    {
      title: '印度克什米尔大雪过后发生雪崩、落石造成七人死亡',
      content: 'Avalanche, falling boulder kill seven in Indian Kashmir after heavy snowfall',
      source: 'reuters',
      expectedReason: 'non_financial_incident',
    },
    {
      title: 'Ecuador landslides triggered by heavy rains kill 17',
      source: 'cnbc',
      expectedReason: 'non_financial_incident',
    },
    {
      title: '秘鲁普诺大区发生泥石流灾害，已致23人死亡',
      source: 'wallstreetcn',
      expectedReason: 'non_financial_incident',
    },
    {
      title: '土耳其东部发生5.4级地震',
      source: 'wallstreetcn',
      expectedReason: 'non_financial_incident',
    },
    {
      title: 'AI能否颠覆真人秀？中国引领潮流，微剧吸引全球观众',
      content: 'Can AI topple live-action? China leads trend as microdramas captivate global audiences',
      source: 'scmp',
      expectedReason: 'entertainment_feature',
    },
  ])('filters non-financial disaster and entertainment features before persistence and push: $title', ({ expectedReason, ...item }) => {
    expect(isHighSignalNews(item)).toMatchObject({ pass: false, reason: expectedReason });
    expect(priorityNews(item).pass).toBe(false);
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: expectedReason });
  });

  it.each([
    {
      title: '厄瓜多尔国家石油公司在厄尔尼诺引发洪水后暂停主要炼油厂生产',
      content: 'Petroecuador Halts Output at Key Refinery After El Niño Floods',
      source: 'bloomberg',
    },
    {
      title: '施瓦布青睐比特币、以太坊而非 XRP Ledger、Avalanche 进入 2027 年',
      content: 'Schwab favors Bitcoin, Ethereum over XRP Ledger, Avalanche heading into 2027',
      source: 'yahoo_finance_btc',
    },
    {
      title: '星源卓镁：全资子公司星源奉化因火灾事故被罚款70万元',
      source: 'wallstreetcn',
    },
    {
      title: 'Netflix shares jump 8% after microdrama streaming revenue beats guidance',
      source: 'reuters',
    },
  ])('preserves disasters with supply/corporate impact and Avalanche crypto coverage: $title', item => {
    expect(isHighSignalNews(item).pass).toBe(true);
  });

  it.each([
    {
      item: {
        title: '热带气旋正在澳大利亚昆士兰州酝酿',
        content: "Tropical cyclone brewing off Australia's Queensland state   Reuters",
        source: 'reuters',
      },
      reason: 'non_financial_weather',
    },
    {
      item: {
        title: '瑞士表示，欧安组织同意未来主席的四年计划',
        content: 'Switzerland says OSCE agrees four-year plan for future chairs   Reuters',
        source: 'reuters',
      },
      reason: 'non_financial_diplomacy',
    },
    {
      item: {
        title: '美国在电动汽车技术方面落后了',
        content: 'America got left behind on EV tech',
        url: 'https://thehustle.videonest.co/videos/1786838/america-got-left-behind-on-ev-tech-EUo7UiIXHr',
        source: 'yahoo_finance_us',
      },
      reason: 'profile_or_show',
    },
    {
      item: {
        title: '最新消息',
        content: 'Latest News &nbsp;&nbsp; CNBC',
        source: 'cnbc',
      },
      reason: 'section_or_topic_stub',
    },
  ])('filters non-financial weather, routine diplomacy, video promos, and section stubs ($reason)', ({ item, reason }) => {
    expect(isHighSignalNews(item)).toMatchObject({ pass: false, reason });
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: reason });
  });

  it.each([
    '北京发布寒潮+大风双预警 最低气温降幅可达8℃至10℃',
    '中国气象局启动重大气象灾害（寒潮、大风）四级应急响应',
    '12月全国降水量为1961年以来历史同期最多 气温略偏低',
    '中央气象台发布大风蓝色预警，局地阵风可达9级',
    '暴雪、寒潮、大风三预警齐发',
    '中央气象台启动寒潮应急响应',
    '全国平均气温创历史同期新高',
    '全国降水量较常年同期偏多三成',
  ])('rejects Chinese weather bulletins at ingestion and scoring: %s', title => {
    const item = { title, source: 'wallstreetcn' };
    expect(isHighSignalNews(item)).toEqual({ pass: false, reason: 'non_financial_weather' });
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: 'non_financial_weather' });
  });

  it.each([
    { title: '受寒潮+大风双预警影响，华北多地电网负荷激增且部分港口暂停作业' },
    { title: '中国气象局启动寒潮应急响应，天然气价格及原油期货跳涨超5%' },
    { title: '12月全国降水量创历史同期新高，机构预计冬小麦及玉米产区收成承压' },
    { title: '全国平均气温创历史同期新高，用电量大幅上升' },
    { title: '中央气象台发布大风蓝色预警', content: '动力煤期货上涨3%。' },
  ])('preserves Chinese weather bulletins with market impact: $title', item => {
    expect(isHighSignalNews({ ...item, source: 'wallstreetcn' }).pass).toBe(true);
  });

  it.each([
    '气温回升带动春运客流创历史同期新高',
    '中国气象局启动网络安全应急响应',
  ])('keeps non-weather statistics and emergency responses: %s', title => {
    expect(isHighSignalNews({ title, source: 'wallstreetcn' }).pass).toBe(true);
  });

  it.each([
    {
      title: 'Tropical cyclone halts Queensland coal exports and shuts port',
      source: 'reuters',
    },
    {
      title: 'Hurricane shuts in 40% of Gulf of Mexico crude oil production',
      source: 'reuters',
    },
    {
      title: 'OSCE warns new sanctions and energy export curbs could hit regional trade',
      source: 'reuters',
    },
  ])('preserves weather and diplomatic headlines with concrete commodity or trade impact: %j', item => {
    expect(isHighSignalNews(item).pass).toBe(true);
  });

  it.each([
    { title: 'BKBG.D', content: 'BKBG.D &nbsp;&nbsp; Reuters', source: 'reuters' },
    { title: '学士', content: 'JPMm.BA &nbsp;&nbsp; Reuters', source: 'reuters' },
    { title: 'SKCSyF', content: 'SKCSy.F &nbsp;&nbsp; Reuters', source: 'reuters' },
    { title: 'AUBN.B', content: 'AUBN.B &nbsp;&nbsp; Reuters', source: 'reuters' },
    { title: '泛印尼银行 Tbk PT (PNBN.F) |股价及最新消息', content: 'Bank Pan Indonesia Tbk PT (PNBN.F) | Stock Price & Latest News   Reuters', source: 'reuters' },
    { title: 'CNBC 最新报道', content: 'Latest from CNBC   CNBC', source: 'cnbc' },
    { title: 'BTC-USD', source: 'yahoo_finance_btc' },
  ])('rejects bare ticker symbols and quote-page stubs in ingestion and push gates: %j', item => {
    expect(isHighSignalNews(item)).toMatchObject({ pass: false, reason: 'ticker_or_quote_stub' });
    expect(priorityNews(item).pass).toBe(false);
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: 'ticker_or_quote_stub' });
  });

  it.each([
    {
      title: '若奥·佩德罗三冠王，兰帕德遭遇切尔西重聚不愉快',
      content: 'João Pedro treble as Lampard suffers unhappy Chelsea reunion   Reuters',
      source: 'reuters',
    },
    {
      title: 'SK 海力士刚刚巩固了其在 AI 内存领域的领先地位。该股票值得买入吗？',
      content: 'SK Hynix Just Cemented Its AI Memory Lead. Is the Stock a Buy?',
      source: 'yahoo_finance_us',
      url: 'https://beincrypto.com/sk-hynix-stock-ai-memory-lead/',
    },
    {
      title: '科技股下跌时值得买入的 5 只最明智的消费类股票',
      content: '5 Smartest Consumer Stocks to Buy When Tech Drops',
      source: 'yahoo_finance_us',
      url: 'https://finance.yahoo.com/news/5-smartest-consumer-stocks-buy-191609991.html',
    },
    {
      title: '停战一年后，泰国集束炸弹仍然威胁柬埔寨',
      source: 'nikkei',
      url: 'https://asia.nikkei.com/opinion/a-year-since-truce-thai-cluster-bombs-still-threaten-cambodia',
    },
    {
      title: '2026 年 12 个定义市场的行业：伊朗战争赌注、人工智能财富、Polymarket 利润',
      content: '原始标题: 12 Defining Market Trades of 2026: Iran War Bets, AI Riches, Polymarket Profit',
      source: 'bloomberg',
      url: 'https://www.bloomberg.com/news/features/2026-12-27/12-defining-market-trades-of-2026-iran-war-bets-ai-riches-polymarket-profit',
    },
  ])('filters live sports match recaps, opinion/feature URLs, and stock-buy clickbait at ingestion: %j', item => {
    expect(isHighSignalNews(item).pass).toBe(false);
    expect(priorityNews(item).pass).toBe(false);
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
  });

  it.each([
    {
      title: 'Manchester United reports Q1 revenue growth of 12%',
      source: 'reuters',
    },
    {
      title: 'Premier League signs $6 billion TV broadcast rights deal',
      source: 'reuters',
    },
    {
      title: 'SK Hynix begins HBM4E mass production ahead of Samsung',
      source: 'reuters',
    },
  ])('preserves sports corporate business and straight tech reporting: %j', item => {
    expect(isHighSignalNews(item).pass).toBe(true);
  });

  it.each([
    [
      'stock_analysis_stub',
      { title: 'MTB_pl Stock Analysis: Prediction, Earnings, Dividend', source: 'reuters' },
    ],
    [
      'stock_analysis_stub',
      {
        title: '0RCU.L 股票分析：预测、收益、股息',
        content: '0RCU.L Stock Analysis: Prediction, Earnings, Dividend   Reuters',
        source: 'reuters',
      },
    ],
    [
      'non_financial_incident',
      {
        title: '三名儿童和一名成人在佛罗里达州大规模刺伤事件中丧生',
        content: 'Three children, one adult killed in Florida mass stabbing   Reuters',
        source: 'reuters',
      },
    ],
    [
      'non_financial_incident',
      {
        title: '据当地媒体报道，印度梅加拉亚邦煤矿爆炸造成至少五名工人死亡',
        content: "At least five workers killed in coal mine explosion in India's Meghalaya, local media reported   Reuters",
        source: 'reuters',
      },
    ],
    [
      'non_financial_incident',
      {
        title: '尼日利亚北部圣诞节人群拥挤造成至少20人死亡，州长称',
        content: 'At least 20 killed in Christmas crowd crush in northern Nigeria, governor says   Reuters',
        source: 'reuters',
      },
    ],
    [
      'non_financial_incident',
      {
        title: '刚果称埃博拉疫情死亡人数已超过 7,000 人',
        content: 'Congo says Ebola death toll passes 7,000   Reuters',
        source: 'reuters',
      },
    ],
    [
      'profile_or_show',
      {
        title: '求职面试电视节目：观看整集和最新剪辑',
        content: 'The Job Interview TV Show: Watch Full Episodes and Latest Clips   CNBC',
        source: 'cnbc',
      },
    ],
    [
      'profile_or_show',
      { title: "Vaporized: America's E-Cigarette Addiction", source: 'cnbc' },
    ],
    [
      'profile_or_show',
      {
        title: '独家：军情六处顶级女间谍的秘密生活',
        content: "Exclusive: The secret life of MI6's top female spy",
        source: 'ft',
      },
    ],
    [
      'profile_or_show',
      {
        title: '音乐大亨莱尔·科恩的演变',
        content: 'The evolution of music mogul Lyor Cohen',
        source: 'ft',
      },
    ],
    [
      'profile_or_show',
      {
        title: '杰夫·贝佐斯 (Jeff Bezos) 的亲生父亲在亚利桑那州经营一家小型自行车店，直到 2012 年才知道他的儿子创立了亚马逊',
        content: "原始标题: Jeff Bezos' Biological Father Ran a Small Bike Shop in Arizona and Didn't Know Until 2012 His Son Founded Amazon",
        source: 'yahoo_finance_us',
      },
    ],
    [
      'profile_or_show',
      {
        title: '关于 Nvidia 首席执行官黄仁勋你可能不知道的 5 件事',
        content: "原始标题: 5 Things You Didn't Know About Nvidia CEO Jensen Huang",
        source: 'yahoo_finance_us',
      },
    ],
  ])('filters %s non-financial stub/incident/show noise before persistence and push: %j', (expectedReason, item) => {
    expect(isHighSignalNews(item)).toMatchObject({ pass: false, reason: expectedReason });
    expect(priorityNews(item)).toMatchObject({ pass: false, reason: expectedReason });
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: expectedReason });
  });

  it('preserves supply-chain and commodity-impacting industrial incidents', () => {
    const item = {
      title: 'Coal mine explosion halts output, coal futures jump 6%',
      source: 'reuters',
    };
    expect(isHighSignalNews(item).pass).toBe(true);
  });

  it.each([
    {
      title: 'See How China’s Navy Is Advancing in the Pacific',
      content: 'An analysis of more than a decade of ship movements shows how Chinese ships are extending their reach.',
      source: 'wsj',
      expectedReason: 'commentary_or_explainer',
    },
    {
      title: '我国海洋垃圾污染态势得到有效遏制，重点海湾清洁程度稳中向好',
      content: '在生态文明论坛上，《中国海洋垃圾状况研究报告（2025）》对外发布。',
      source: 'wallstreetcn',
      expectedReason: 'non_financial_ecology',
    },
    {
      title: '日本必须进行移民辩论，而不是关门',
      content: 'Japan must have immigration debate, not close its doors',
      url: 'https://asia.nikkei.com/spotlight/comment/japan-must-have-immigration-debate-not-close-its-doors',
      source: 'nikkei',
      expectedReason: 'commentary_or_explainer',
    },
    {
      title: '随着富裕买家的涌入，豪华综合体充分利用了上海的历史和遗产',
      content: 'Luxury complexes leverage Shanghai’s history, heritage as affluent buyers flock',
      source: 'scmp',
      expectedReason: 'lifestyle_or_feature',
    },
    {
      title: '将欧洲一系列灾难与破坏活动联系起来的线索',
      content: '原始标题: The Clue Linking a Chain of European Disasters to Sabotage',
      source: 'wsj',
      expectedReason: 'lifestyle_or_feature',
    },
    {
      title: 'A股2026年大盘点：涨超900% “最牛股”是它！这些正走出新一轮翻倍行情！',
      source: 'eastmoney',
      expectedReason: 'retail_stock_listicle',
    },
  ])('filters non-financial explainers, ecology bulletins, opinion columns, and features: $title', ({ expectedReason, ...item }) => {
    expect(isHighSignalNews(item)).toMatchObject({ pass: false, reason: expectedReason });
    expect(priorityNews(item).pass).toBe(false);
    expect(scoreNewsImportance(item)).toMatchObject({ pushEligible: false, rejectReason: expectedReason });
  });

  it.each([
    {
      title: '某上市公司因海洋排污违法被生态环保部门罚款5000万元并停产整改',
      source: 'wallstreetcn',
    },
    {
      title: 'Nord Stream pipeline sabotage disrupts European natural gas supply, crude surges 6%',
      source: 'reuters',
    },
    {
      title: '美股三大指数暴跌5.5%，标普500触发熔断',
      source: 'wallstreetcn',
    },
  ])('preserves genuine market, corporate penalty, and energy-supply catalysts: $title', item => {
    expect(isHighSignalNews(item).pass).toBe(true);
  });

  it.each([
    {
      source: 'cnbc',
      title: 'Shopping',
      content: 'Shopify &nbsp;&nbsp; CNBC',
      url: 'https://news.google.com/rss/articles/cnbc-shopping',
    },
    {
      source: 'cnbc',
      title: '购物',
      content: 'Shopify &nbsp;&nbsp; CNBC',
      url: 'https://news.google.com/rss/articles/cnbc-shopping-zh',
    },
    {
      source: 'reuters',
      title: '蒙特利尔银行',
      content: 'BMO.GO &nbsp;&nbsp; Reuters',
      url: 'https://news.google.com/rss/articles/reuters-bmo-stub',
    },
    {
      source: 'reuters',
      title: '闭路电视录像显示印度尼西亚圣诞节发生山体滑坡',
      content: 'CCTV footage shows Christmas Day landslide in Indonesia &nbsp;&nbsp; Reuters',
      url: 'https://news.google.com/rss/articles/reuters-landslide-cctv',
    },
    {
      source: 'yahoo_finance_us',
      title: '标准普尔全球刚刚降低了英伟达的信用评级。这对 NVDA 股票实际上意味着什么',
      content: 'S&P Global’s downgrade of Nvidia to an AA- rating raises fresh questions about governance and regulatory risks. What should investors do?\n\n原始标题: S&P Global Just Lowered Nvidia\'s Credit Rating. What It Actually Means for NVDA Stock',
      url: 'https://finance.yahoo.com/news/sp-global-nvidia-means-nvda-stock.html',
      symbols: ['NVDA'],
    },
  ])('filters observed section stub, disaster CCTV, and clickbait explainer leaks at ingestion: %j', item => {
    expect(isHighSignalNews(item).pass).toBe(false);
    expect(priorityNews(item).pass).toBe(false);
    expect(scoreNewsImportance(item).pushEligible).toBe(false);
  });

  it('preserves concise real news and market-relevant footage reports', () => {
    expect(isHighSignalNews({
      source: 'wsj',
      title: 'Fed cuts rates by 25 bps',
      content: 'Federal Reserve &nbsp;&nbsp; WSJ',
    }).pass).toBe(true);
    expect(isHighSignalNews({
      source: 'reuters',
      title: 'CCTV footage shows explosion halting crude pipeline at export port',
      content: 'Crude oil exports suspended after port pipeline blast',
    }).pass).toBe(true);
    expect(isHighSignalNews({
      source: 'reuters',
      title: 'S&P Global lowers company credit rating to AA- amid debt surge',
      content: 'Rating agency cites rising leverage following acquisition.',
    }).pass).toBe(true);
  });

  it.each([
    { title: '年份简述：曼彻斯特主义', content: 'Year in a word: Manchesterism', source: 'ft' },
    { title: 'Can a bit more discipline liberate me in 2027?', source: 'ft' },
    { title: 'Can FIRE work in China? Why young investors are struggling to find financial freedom', source: 'scmp' },
    { title: 'NHS养老金能否成为其留住员工的秘密武器？', source: 'ft' },
    { title: '人工智能时代中国年轻人回归手写笔记本', source: 'nikkei' },
    { title: '土耳其的韩国流行音乐风格 Manifest 面临政府打压', source: 'nikkei' },
    { title: '美国的出口管制，中国的突破阶梯 | 人民锐评', source: 'eastmoney' },
    { title: '新的人工智能芯片出口管制后，散户投资者正在关注3只国防股', source: 'yahoo_finance_us' },
    { title: '本周，标普累涨1.7%，道指涨1.8%，纳斯达克100指数涨0.6%。美股费城半导体指数累跌4.3%', source: 'wallstreetcn' },
  ])('filters weekly wraps, op-ed tags, stock-picker listicles, and non-financial columns at ingestion: %j', item => {
    expect(isHighSignalNews(item).pass).toBe(false);
  });
});
