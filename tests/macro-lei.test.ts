import { once } from 'events';
import { existsSync, readFileSync } from 'fs';
import { AddressInfo } from 'net';
import path from 'path';
import express from 'express';
import macroRouter from '../src/api/routes/macro';
import {
  clearMacroLeiCache,
  computeCrossBorderSpreadSeries,
  computeMonthlyDiff,
  computeMonthlyPctChange,
  computeRateSpreadSeries,
  EASTMONEY_CN10Y_URL,
  EASTMONEY_ISM_PMI_URL,
  getMacroLeiOverview,
  HKMA_AGGREGATE_BALANCE_URL,
  MACRO_LEI_CATEGORIES,
  parseBlsSeries,
  parseChicagoFedNfciCsv,
  parseEastmoneyCn10yYield,
  parseEastmoneyIsmPmi,
  parseEastmoneyUsMacro,
  parseEcb10yCsv,
  parseFredCsv,
  parseHkmaAggregateBalance,
  parseJapanMof10yCsv,
} from '../src/services/market-data/macro-lei';
import { buildMacroQuantAdvice } from '../src/services/quant/macro-advisor';

const root = path.join(__dirname, '..');

describe('Macro LEI service & route', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    clearMacroLeiCache();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('parses FRED CSV, ignores missing/invalid rows, and validates headers', () => {
    const csv = [
      'observation_date,AWHMAN',
      '2026-01-01,40.5',
      '2026-02-01,.',
      '2026-02-30,40.2',
      'bad-date,40.1',
      '2026-03-01,40.3',
    ].join('\n');

    expect(parseFredCsv(csv, 'AWHMAN')).toEqual([
      { day: '2026-01-01', value: 40.5 },
      { day: '2026-03-01', value: 40.3 },
    ]);

    expect(() => parseFredCsv('observation_date,WRONG\n2026-01-01,1', 'AWHMAN')).toThrow('Unexpected FRED CSV header');
    expect(() => parseFredCsv('', 'AWHMAN')).toThrow('Empty FRED CSV');
  });

  it('computes monthly diff (NFP) and monthly pct change (orders)', () => {
    const pts = [
      { day: '2026-01-01', value: 158000 },
      { day: '2026-02-01', value: 158185 },
      { day: '2026-03-01', value: 158350 },
    ];
    expect(computeMonthlyDiff(pts)).toEqual([
      { day: '2026-02-01', value: 185 },
      { day: '2026-03-01', value: 165 },
    ]);

    const orders = [
      { day: '2026-01-01', value: 100 },
      { day: '2026-02-01', value: 102.5 },
      { day: '2026-03-01', value: 100.45 },
    ];
    expect(computeMonthlyPctChange(orders)).toEqual([
      { day: '2026-02-01', value: 2.5 },
      { day: '2026-03-01', value: -2 },
    ]);
  });

  it('computes 10Y - FedFunds spread series across 1y, 3y, and 5y ranges', () => {
    const dgs10 = [];
    const fedFunds = [];
    for (let i = 0; i < 36; i++) {
      const year = 2024 + Math.floor(i / 12);
      const month = String((i % 12) + 1).padStart(2, '0');
      const day = `${year}-${month}-15`;
      const ffDay = `${year}-${month}-01`;
      dgs10.push({ day, value: Number((4.0 + i * 0.02).toFixed(2)) });
      fedFunds.push({ day: ffDay, value: Number((5.25 - i * 0.05).toFixed(2)) });
    }

    const { monthly, spreadSeries } = computeRateSpreadSeries(dgs10, fedFunds);
    expect(monthly).toHaveLength(36);
    expect(monthly[0]).toMatchObject({ t10: 4.0, ff: 5.25, spread: -1.25 });
    expect(monthly[35]).toMatchObject({ t10: 4.7, ff: 3.5, spread: 1.2 });
    expect(spreadSeries['1y']).toHaveLength(12);
    expect(spreadSeries['3y'].length).toBeGreaterThanOrEqual(4);
    expect(spreadSeries['5y'].length).toBeGreaterThanOrEqual(2);
    expect(spreadSeries['1y'][11].spread).toBe(1.2);
  });

  it('falls back gracefully when offline without caching fallback overview, and caches non-fallback responses', async () => {
    const fetchMock = jest.fn().mockRejectedValue(new Error('network offline'));
    global.fetch = fetchMock as unknown as typeof fetch;

    const first = await getMacroLeiOverview();
    expect(first.source).toBe('fallback');
    expect(first.liveCount).toBe(0);
    expect(first.indicators).toHaveLength(16);
    expect(new Set(first.indicators.map(i => i.cat))).toEqual(
      new Set(['labor', 'consumption', 'investment', 'market', 'global_liquidity']),
    );
    expect(
      first.indicators.filter(i => i.cat === 'global_liquidity').map(i => i.id),
    ).toEqual(['us_jp_spread', 'usd_jpy_fx', 'us_eu_spread', 'us_cn_spread', 'hk_aggregate_balance']);
    expect(MACRO_LEI_CATEGORIES.map(c => c.id)).toContain('global_liquidity');
    expect(first.dotPlot.latest.years).toEqual(['2026', '2027', '2028', '长期']);
    expect(first.spreadSeries['3y'].length).toBeGreaterThan(0);
    expect(first.regimeSummary.score).toBeGreaterThanOrEqual(0);
    expect(first.regimeSummary.score).toBeLessThanOrEqual(100);

    const callsAfterFirst = fetchMock.mock.calls.length;
    expect(callsAfterFirst).toBe(18);

    // Fallback overview must NOT be cached so transient network outages recover on the next request
    const second = await getMacroLeiOverview();
    expect(second.source).toBe('fallback');
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst * 2);

    // Once at least one live series succeeds (source !== 'fallback'), overview IS cached
    const partialFetch = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('id=AWHMAN')) {
        return { ok: true, text: async () => 'observation_date,AWHMAN\n2026-02-01,40.4\n2026-03-01,40.6' } as Response;
      }
      return { ok: false, status: 503, text: async () => '' } as Response;
    });
    global.fetch = partialFetch as unknown as typeof fetch;

    const liveFirst = await getMacroLeiOverview();
    expect(liveFirst.source).toBe('partial');
    const callsAfterLive = partialFetch.mock.calls.length;

    const liveCached = await getMacroLeiOverview();
    expect(liveCached).toBe(liveFirst);
    expect(partialFetch.mock.calls.length).toBe(callsAfterLive);

    // Force refresh bypasses cache
    await getMacroLeiOverview(true);
    expect(partialFetch.mock.calls.length).toBe(callsAfterLive * 2);
  });

  it('samples SP500 sparkline over recent ~12 monthly endpoints instead of 10-year stride', async () => {
    // Generate ~10 years of daily trading observations (~2520 business days)
    const lines = ['observation_date,SP500'];
    const start = new Date('2016-01-04T00:00:00Z');
    let value = 2000;
    for (let i = 0; i < 2520; i++) {
      const d = new Date(start.getTime() + i * 86400 * 1000 * 1.45);
      const day = d.toISOString().slice(0, 10);
      value = Number((value + 2).toFixed(2));
      lines.push(`${day},${value}`);
    }
    const sp500Csv = lines.join('\n');

    global.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('id=SP500')) {
        return { ok: true, text: async () => sp500Csv } as Response;
      }
      return { ok: false, status: 503, text: async () => '' } as Response;
    }) as unknown as typeof fetch;

    const overview = await getMacroLeiOverview(true);
    const sp = overview.indicators.find(i => i.id === 'stock_index')!;
    expect(sp.source).toBe('FRED');
    expect(sp.series).toHaveLength(12);
    expect(sp.dates).toHaveLength(12);

    // Latest and prev should be ~1 month apart (not ~10 months stale)
    const latestMs = Date.parse(sp.dates[sp.dates.length - 1]);
    const prevMs = Date.parse(sp.dates[sp.dates.length - 2]);
    const gapDays = (latestMs - prevMs) / (86400 * 1000);
    expect(gapDays).toBeGreaterThan(0);
    expect(gapDays).toBeLessThanOrEqual(45);
  });

  it('integrates live FRED responses for NFP, claims, and 10Y-FedFunds spread', async () => {
    const csvBySeries: Record<string, string> = {
      PAYEMS: 'observation_date,PAYEMS\n2026-01-01,158000\n2026-02-01,158100\n2026-03-01,158320',
      UNRATE: 'observation_date,UNRATE\n2026-02-01,4.0\n2026-03-01,3.9',
      ICSA: 'observation_date,ICSA\n2026-02-22,225000\n2026-03-01,210000',
      DGS10: [
        'observation_date,DGS10',
        '2025-12-15,4.10',
        '2026-01-15,4.20',
        '2026-02-15,4.35',
        '2026-03-15,4.50',
      ].join('\n'),
      FEDFUNDS: [
        'observation_date,FEDFUNDS',
        '2025-12-01,4.50',
        '2026-01-01,4.25',
        '2026-02-01,4.00',
        '2026-03-01,3.75',
      ].join('\n'),
    };

    global.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const id = new URL(url).searchParams.get('id') || '';
      if (csvBySeries[id]) {
        return { ok: true, text: async () => csvBySeries[id] } as Response;
      }
      return { ok: false, status: 503, text: async () => '' } as Response;
    }) as unknown as typeof fetch;

    const overview = await getMacroLeiOverview(true);
    expect(overview.source).toBe('partial');
    expect(overview.liveCount).toBe(3);

    const nfp = overview.indicators.find(i => i.id === 'nfp')!;
    expect(nfp.source).toBe('FRED');
    expect(nfp.value).toBe('+220K');
    expect(overview.regimeSummary.latestUnrate).toBe('3.9%');

    const claims = overview.indicators.find(i => i.id === 'jobless_claims')!;
    expect(claims.source).toBe('FRED');
    expect(claims.value).toBe('21.0 万');

    const spread = overview.indicators.find(i => i.id === 'rate_spread')!;
    expect(spread.source).toBe('FRED');
    expect(spread.value).toBe('+0.75%');
    expect(overview.regimeSummary.latestSpreadBp).toBe(75);
    expect(overview.dotPlot.currentFedFunds).toBe(3.75);
  });

  it('matches GET /macro/lei before /macro/:id on macroRouter', async () => {
    const fetchMock = jest.fn().mockRejectedValue(new Error('offline'));
    const app = express();
    app.use('/api/market', macroRouter);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;

    try {
      // Only intercept external FRED/HKMA requests; allow localhost requests to pass through
      global.fetch = jest.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('https://fred.stlouisfed.org') || url.startsWith('https://api.hkma.gov.hk')) {
          return fetchMock(input, init);
        }
        return originalFetch(input, init);
      }) as unknown as typeof fetch;

      const leiRes = await originalFetch(`http://127.0.0.1:${port}/api/market/macro/lei`);
      expect(leiRes.status).toBe(200);
      const leiBody = (await leiRes.json()) as { indicators: unknown[]; dotPlot: unknown; regimeSummary: unknown };
      expect(leiBody.indicators).toHaveLength(16);
      expect(leiBody.dotPlot).toBeDefined();
      expect(leiBody.regimeSummary).toBeDefined();

      // Unknown indicator still hits /macro/:id -> 400
      const unknownRes = await originalFetch(`http://127.0.0.1:${port}/api/market/macro/not-a-real-series`);
      expect(unknownRes.status).toBe(400);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('integrates unified topbar nav & LEI script into macro.html and removes preview file', () => {
    expect(existsSync(path.join(root, 'public/macro-lei-preview.html'))).toBe(false);
    const html = readFileSync(path.join(root, 'public/macro.html'), 'utf8');
    expect(html).toContain('<header class="topbar">');
    expect(html).toContain('<nav class="top-nav" aria-label="主导航">');
    expect(html).toContain('href="/dashboard/trade.html">交易工作台</a>');
    expect(html).toContain('class="active" href="/dashboard/macro.html" aria-current="page">🌍 宏观看板</a>');
    expect(html).toContain('href="/dashboard/insights.html">📈 投资复盘</a>');
    expect(html).toContain('href="/dashboard/dashboard.html">🖥️ 后台监控</a>');
    expect(html).toContain('href="#monitor"');
    expect(html).toContain('href="#treasury"');
    expect(html).toContain('href="#lei"');
    expect(html).toContain('src="/js/macro-lei.js"');

    const leiJs = readFileSync(path.join(root, 'public/js/macro-lei.js'), 'utf8');
    expect(leiJs).toContain('global_liquidity');
    expect(leiJs).toContain('跨境利差与港股流动性');
  });

  it('parses HKMA Aggregate Balance JSON, converts HK$ million to 亿港元, and sorts chronologically', () => {
    const payload = {
      header: { success: true },
      result: {
        datasize: 4,
        records: [
          { end_of_date: '2026-03-03', closing_aggregate_balance: 45000 },
          { end_of_date: '2026-03-01', closing_aggregate_balance: '44680' },
          { end_of_date: '2026-03-02', closing_aggregate_balance: 44825 },
          { end_of_date: 'bad-date', closing_aggregate_balance: 50000 },
          { end_of_date: '2026-03-04', closing_aggregate_balance: null },
        ],
      },
    };

    expect(parseHkmaAggregateBalance(payload)).toEqual([
      { day: '2026-03-01', value: 446.8 },
      { day: '2026-03-02', value: 448.25 },
      { day: '2026-03-03', value: 450.0 },
    ]);
    expect(parseHkmaAggregateBalance(null)).toEqual([]);
    expect(parseHkmaAggregateBalance({ result: { records: 'invalid' } })).toEqual([]);
  });

  it('computes US-JP, US-EU, US-CN 10Y spreads and integrates live HKMA Aggregate Balance', async () => {
    const spreadPts = computeCrossBorderSpreadSeries(
      [
        { day: '2026-01-15', value: 4.2 },
        { day: '2026-02-15', value: 4.35 },
        { day: '2026-03-15', value: 4.5 },
      ],
      [
        { day: '2026-01-01', value: 1.2 },
        { day: '2026-02-01', value: 1.35 },
        { day: '2026-03-01', value: 1.5 },
      ],
    );
    expect(spreadPts).toEqual([
      { day: '2026-01-15', us10y: 4.2, foreign10y: 1.2, spread: 3.0 },
      { day: '2026-02-15', us10y: 4.35, foreign10y: 1.35, spread: 3.0 },
      { day: '2026-03-15', us10y: 4.5, foreign10y: 1.5, spread: 3.0 },
    ]);

    const csvBySeries: Record<string, string> = {
      DGS10: [
        'observation_date,DGS10',
        '2026-02-15,4.30',
        '2026-03-15,4.45',
      ].join('\n'),
      IRLTLT01JPM156N: [
        'observation_date,IRLTLT01JPM156N',
        '2026-02-01,1.30',
        '2026-03-01,1.65',
      ].join('\n'),
      IRLTLT01EZM156N: [
        'observation_date,IRLTLT01EZM156N',
        '2026-02-01,2.50',
        '2026-03-01,2.60',
      ].join('\n'),
    };

    const hkmaPayload = {
      result: {
        records: [
          { end_of_date: '2026-03-15', closing_balance: 85200 },
          { end_of_date: '2026-03-14', closing_balance: 81000 },
        ],
      },
    };

    const eastmoneyCnPayload = {
      result: {
        data: [
          { SOLAR_DATE: '2026-03-15 00:00:00', EMM00166466: 1.75, EMG00001310: 4.45 },
          { SOLAR_DATE: '2026-02-15 00:00:00', EMM00166466: 1.80, EMG00001310: 4.30 },
        ],
      },
    };

    const eastmoneyIsmPayload = {
      result: {
        data: [
          { REPORT_DATE: '2026-03-01 00:00:00', VALUE: 55.4 },
          { REPORT_DATE: '2026-02-01 00:00:00', VALUE: 54.8 },
        ],
      },
    };

    expect(parseEastmoneyCn10yYield(eastmoneyCnPayload).cn10y).toHaveLength(2);
    expect(parseEastmoneyIsmPmi(eastmoneyIsmPayload)).toHaveLength(2);

    global.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === HKMA_AGGREGATE_BALANCE_URL) {
        return { ok: true, json: async () => hkmaPayload } as Response;
      }
      if (url === EASTMONEY_CN10Y_URL) {
        return { ok: true, json: async () => eastmoneyCnPayload } as Response;
      }
      if (url === EASTMONEY_ISM_PMI_URL) {
        return { ok: true, json: async () => eastmoneyIsmPayload } as Response;
      }
      const id = new URL(url).searchParams.get('id') || '';
      if (csvBySeries[id]) {
        return { ok: true, text: async () => csvBySeries[id] } as Response;
      }
      return { ok: false, status: 503, text: async () => '' } as Response;
    }) as unknown as typeof fetch;

    const overview = await getMacroLeiOverview(true);
    expect(overview.source).toBe('partial');
    expect(overview.liveCount).toBe(5);

    const usJp = overview.indicators.find(i => i.id === 'us_jp_spread')!;
    expect(usJp.cat).toBe('global_liquidity');
    expect(usJp.source).toBe('FRED');
    expect(usJp.value).toBe('+2.80%');
    expect(usJp.url).toBe('https://tradingeconomics.com/japan/government-bond-yield');

    const usEu = overview.indicators.find(i => i.id === 'us_eu_spread')!;
    expect(usEu.cat).toBe('global_liquidity');
    expect(usEu.source).toBe('FRED');
    expect(usEu.value).toBe('+1.85%');
    expect(usEu.url).toBe('https://tradingeconomics.com/euro-area/government-bond-yield');

    const usCn = overview.indicators.find(i => i.id === 'us_cn_spread')!;
    expect(usCn.cat).toBe('global_liquidity');
    expect(usCn.source).toBe('Eastmoney');
    expect(usCn.value).toBe('+2.70%');
    expect(usCn.status).toBe('neg');
    expect(usCn.url).toBe('https://tradingeconomics.com/china/government-bond-yield');

    const ism = overview.indicators.find(i => i.id === 'ism_new_orders')!;
    expect(ism.source).toBe('Eastmoney');
    expect(ism.value).toBe('55.4');

    const hkBal = overview.indicators.find(i => i.id === 'hk_aggregate_balance')!;
    expect(hkBal.cat).toBe('global_liquidity');
    expect(hkBal.source).toBe('HKMA');
    expect(hkBal.value).toBe('852.0 亿港元');
    expect(hkBal.prev).toBe('前值 810.0 亿港元');
    expect(hkBal.status).toBe('pos');
    expect(hkBal.url).toBe(
      'https://www.hkma.gov.hk/eng/data-publications-and-research/data-and-statistics/daily-monetary-statistics/',
    );
  });

  it('reflects us_cn_spread and hk_aggregate_balance in HK quant advice rationale and drivers', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch;
    const overview = await getMacroLeiOverview(true);

    const tightAdvice = buildMacroQuantAdvice(overview);
    const hkTight = tightAdvice.marketAdvice.find(m => m.market === 'hk')!;
    expect(hkTight.rationale).toContain('香港银行总结余');
    expect(hkTight.rationale).toContain('448.2 亿港元');
    expect(hkTight.rationale).toContain('<500亿港元');
    expect(hkTight.rationale).toContain('中美 10Y 利差');
    expect(tightAdvice.drivers.some(d => d.includes('香港银行总结余'))).toBe(true);
    expect(tightAdvice.drivers.some(d => d.includes('中美 10Y 利差'))).toBe(true);

    // Simulate ample HKMA liquidity & narrowed US-CN spread
    const ampleOverview = JSON.parse(JSON.stringify(overview)) as typeof overview;
    const hkInd = ampleOverview.indicators.find(i => i.id === 'hk_aggregate_balance')!;
    hkInd.numericValue = 920.0;
    hkInd.value = '920.0 亿港元';
    const cnInd = ampleOverview.indicators.find(i => i.id === 'us_cn_spread')!;
    cnInd.numericValue = 1.6;
    cnInd.value = '+1.60%';
    cnInd.badge = '利差收窄';

    const ampleAdvice = buildMacroQuantAdvice(ampleOverview);
    const hkAmple = ampleAdvice.marketAdvice.find(m => m.market === 'hk')!;
    expect(hkAmple.rationale).toContain('920.0 亿港元');
    expect(hkAmple.rationale).toContain('流动性充裕');
    expect(hkAmple.rationale).toContain('+1.60%');
    expect(hkAmple.rationale).toContain('利差收窄');
  });

  it('prevents false expansion regime when only Eastmoney+HKMA succeed (FRED down) and uses short 30s cache', async () => {
    const hkmaPayload = {
      result: {
        records: [
          { end_of_date: '2026-03-15', closing_balance: 54110 },
          { end_of_date: '2026-03-14', closing_balance: 54000 },
        ],
      },
    };
    const eastmoneyCnPayload = {
      result: {
        data: [
          { SOLAR_DATE: '2026-03-15 00:00:00', EMM00166466: 1.75, EMG00001310: 5.16 },
          { SOLAR_DATE: '2026-02-15 00:00:00', EMM00166466: 1.80, EMG00001310: 4.90 },
        ],
      },
    };
    const eastmoneyIsmPayload = {
      result: {
        data: [
          { REPORT_DATE: '2026-03-01 00:00:00', VALUE: 55.4 },
          { REPORT_DATE: '2026-02-01 00:00:00', VALUE: 54.8 },
        ],
      },
    };

    global.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === HKMA_AGGREGATE_BALANCE_URL) return { ok: true, json: async () => hkmaPayload } as Response;
      if (url === EASTMONEY_CN10Y_URL) return { ok: true, json: async () => eastmoneyCnPayload } as Response;
      if (url === EASTMONEY_ISM_PMI_URL) return { ok: true, json: async () => eastmoneyIsmPayload } as Response;
      return { ok: false, status: 503, text: async () => '' } as Response;
    }) as unknown as typeof fetch;

    const overview = await getMacroLeiOverview(true);
    expect(overview.liveCount).toBe(3);
    expect(overview.source).toBe('partial');
    expect(overview.degraded).toBe(true);
    expect(overview.cacheTtlSeconds).toBe(30);
    expect(overview.regimeSummary.status).not.toBe('pos');
    expect(overview.regimeSummary.label).toBe('数据缺失 · 降级观察');
    expect(overview.regimeSummary.score).toBeLessThan(65);
  });

  it('reuses last-good FRED snapshot on transient FRED outage instead of falling back to baseline', async () => {
    const csvBySeries: Record<string, string> = {
      PAYEMS: 'observation_date,PAYEMS\n2026-01-01,158000\n2026-02-01,158050\n2026-03-01,158090',
      UNRATE: 'observation_date,UNRATE\n2026-02-01,4.4\n2026-03-01,4.6',
      ICSA: 'observation_date,ICSA\n2026-02-22,285000\n2026-03-01,295000',
    };

    global.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const id = new URL(url).searchParams.get('id') || '';
      if (csvBySeries[id]) {
        return { ok: true, text: async () => csvBySeries[id] } as Response;
      }
      return { ok: false, status: 503, text: async () => '' } as Response;
    }) as unknown as typeof fetch;

    const first = await getMacroLeiOverview(true);
    expect(first.indicators.find(i => i.id === 'nfp')!.value).toBe('+40K');
    expect(first.indicators.find(i => i.id === 'jobless_claims')!.value).toBe('29.5 万');
    expect(first.staleCount).toBe(0);

    // Simulate total FRED outage on subsequent refresh
    global.fetch = jest.fn().mockRejectedValue(new Error('network timeout')) as unknown as typeof fetch;
    const second = await getMacroLeiOverview(true);
    expect(second.indicators.find(i => i.id === 'nfp')!.value).toBe('+40K');
    expect(second.indicators.find(i => i.id === 'jobless_claims')!.value).toBe('29.5 万');
    expect(second.staleCount).toBeGreaterThanOrEqual(3);
  });

  it('parses authoritative fallback sources (Eastmoney US macro, BLS, Chicago Fed NFCI, Japan MOF, ECB)', () => {
    const emBundle = parseEastmoneyUsMacro({
      result: {
        data: [
          { INDICATOR_ID: 'EMG00152118', REPORT_DATE: '2026-11-01 00:00:00', VALUE: -6 },
          { INDICATOR_ID: 'EMG00152118', REPORT_DATE: '2026-10-01 00:00:00', VALUE: 144 },
          { INDICATOR_ID: 'EMG00001039', REPORT_DATE: '2026-11-01 00:00:00', VALUE: 4.0 },
          { INDICATOR_ID: 'EMG00002846', REPORT_DATE: '2026-12-01 00:00:00', VALUE: 55.7 },
          { INDICATOR_ID: 'EMG00342254', REPORT_DATE: '2026-10-01 00:00:00', VALUE: 0.2 },
          { INDICATOR_ID: 'EMG00003224', REPORT_DATE: '2026-11-01 00:00:00', VALUE: 1191 },
          { INDICATOR_ID: 'EMG00342250', REPORT_DATE: '2026-12-01 00:00:00', VALUE: 4.25 },
          { INDICATOR_ID: 'EMG00358536', REPORT_DATE: '2026-12-01 00:00:00', VALUE: 4.0 },
        ],
      },
    });
    expect(emBundle.nfpDiff).toEqual([
      { day: '2026-10-01', value: 144 },
      { day: '2026-11-01', value: -6 },
    ]);
    expect(emBundle.fedFunds).toEqual([{ day: '2026-12-01', value: 4.125 }]);
    expect(emBundle.housingStarts).toEqual([{ day: '2026-11-01', value: 1191 }]);

    expect(
      parseBlsSeries({
        Results: {
          series: [
            {
              data: [
                { year: '2026', period: 'M11', value: '41.9' },
                { year: '2026', period: 'M10', value: '41.8' },
              ],
            },
          ],
        },
      }),
    ).toEqual([
      { day: '2026-10-01', value: 41.8 },
      { day: '2026-11-01', value: 41.9 },
    ]);

    expect(
      parseChicagoFedNfciCsv('Friday_of_Week,NFCI,ANFCI\n04/17/2026,-0.498,-0.472\n04/24/2026,-0.518,-0.49'),
    ).toEqual([
      { day: '2026-04-17', value: -0.498 },
      { day: '2026-04-24', value: -0.518 },
    ]);

    expect(
      parseJapanMof10yCsv('Interest Rate\nDate,1Y,2Y,3Y,4Y,5Y,6Y,7Y,8Y,9Y,10Y\n2026/12/1,1.6,1.8,1.9,2.0,2.1,2.2,2.3,2.4,2.5,2.724'),
    ).toEqual([{ day: '2026-12-01', value: 2.724 }]);

    expect(
      parseEcb10yCsv('KEY,TIME_PERIOD,OBS_VALUE\nYC.SR_10Y,2026-12-15,3.1588\nYC.SR_10Y,2026-12-16,3.1524'),
    ).toEqual([
      { day: '2026-12-15', value: 3.1588 },
      { day: '2026-12-16', value: 3.1524 },
    ]);
  });
});
