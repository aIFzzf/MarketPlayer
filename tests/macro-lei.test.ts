import { once } from 'events';
import { existsSync, readFileSync } from 'fs';
import { AddressInfo } from 'net';
import path from 'path';
import express from 'express';
import macroRouter from '../src/api/routes/macro';
import {
  clearMacroLeiCache,
  computeMonthlyDiff,
  computeMonthlyPctChange,
  computeRateSpreadSeries,
  getMacroLeiOverview,
  parseFredCsv,
} from '../src/services/market-data/macro-lei';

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

  it('falls back gracefully when offline and caches overview for 1 hour', async () => {
    const fetchMock = jest.fn().mockRejectedValue(new Error('network offline'));
    global.fetch = fetchMock as unknown as typeof fetch;

    const first = await getMacroLeiOverview();
    expect(first.source).toBe('fallback');
    expect(first.liveCount).toBe(0);
    expect(first.indicators).toHaveLength(11);
    expect(new Set(first.indicators.map(i => i.cat))).toEqual(
      new Set(['labor', 'consumption', 'investment', 'market']),
    );
    expect(first.dotPlot.latest.years).toEqual(['2026', '2027', '2028', '长期']);
    expect(first.spreadSeries['3y'].length).toBeGreaterThan(0);
    expect(first.regimeSummary.score).toBeGreaterThanOrEqual(0);
    expect(first.regimeSummary.score).toBeLessThanOrEqual(100);

    const callsAfterFirst = fetchMock.mock.calls.length;
    expect(callsAfterFirst).toBe(12);

    // Cached call should not re-fetch
    const second = await getMacroLeiOverview();
    expect(second).toBe(first);
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);

    // Force refresh re-fetches
    await getMacroLeiOverview(true);
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst * 2);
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
    expect(overview.liveCount).toBe(5);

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
      // Only intercept external FRED requests; allow localhost requests to pass through
      global.fetch = jest.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('https://fred.stlouisfed.org')) {
          return fetchMock(input, init);
        }
        return originalFetch(input, init);
      }) as unknown as typeof fetch;

      const leiRes = await originalFetch(`http://127.0.0.1:${port}/api/market/macro/lei`);
      expect(leiRes.status).toBe(200);
      const leiBody = (await leiRes.json()) as { indicators: unknown[]; dotPlot: unknown; regimeSummary: unknown };
      expect(leiBody.indicators).toHaveLength(11);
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
  });
});
