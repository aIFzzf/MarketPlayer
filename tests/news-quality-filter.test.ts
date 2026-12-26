import type { NewsItem } from '../src/models/signal';
import { isHighSignalNews, filterHighSignalNews, priorityNews, scoreNewsImportance, workbenchNews } from '../src/services/news/quality-filter';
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

  it.each(['fool.com', 'seekingalpha.com', 'investorplace.com', 'tipranks.com', 'zacks.com', '247wallst.com'])(
    'recognizes retail opinion URL %s', domain => {
      expect(isHighSignalNews({ title: 'A compelling long-term investment', url: `https://${domain}/article` }).pass).toBe(false);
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
    '好市多宣布派发每股15美元特别股息',
  ])('preserves material dividend catalysts: %s', title => {
    expect(isHighSignalNews({ title, source: 'seekingalpha' }).pass).toBe(true);
  });

  it('does not misclassify Apple Hospitality REIT as mega-cap Apple Inc.', () => {
    const item = { title: 'Apple Hospitality reports revenue growth', source: 'seekingalpha' };
    const scored = scoreNewsImportance(item);
    expect(scored.score).toBe(58);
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
});
