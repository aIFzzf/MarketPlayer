import express from 'express';
import { readFileSync } from 'fs';
import { Server } from 'http';
import jwt from 'jsonwebtoken';
import { AddressInfo } from 'net';
import path from 'path';

jest.mock('../src/db/postgres', () => ({
  getPool: jest.fn(() => {
    throw new Error('PostgreSQL pool not initialized');
  }),
}));
jest.mock('../src/db/queries', () => ({
  getUserById: jest.fn(async (id: string) => ({ id, isActive: true })),
}));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { config } from '../src/config';
import quantRoutes from '../src/api/routes/quant';
import {
  clearMacroLeiCache,
  getMacroLeiOverview,
  type MacroLeiOverview,
} from '../src/services/market-data/macro-lei';
import {
  classifyMacroRegime,
  getMacroQuantAdvice,
  MACRO_ADVISOR_DISCLAIMER,
  runMacroGuidedBacktest,
} from '../src/services/quant/macro-advisor';

const rootDir = path.join(__dirname, '..');

async function createBaselineOverview(): Promise<MacroLeiOverview> {
  const originalFetch = global.fetch;
  global.fetch = jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch;
  try {
    clearMacroLeiCache();
    return await getMacroLeiOverview(true);
  } finally {
    global.fetch = originalFetch;
  }
}

function cloneOverview(
  base: MacroLeiOverview,
  overrides: {
    score?: number;
    rateSpread?: number;
    ismNewOrders?: number;
    creditIndex?: number;
    creditStatus?: 'pos' | 'warn' | 'neg';
    joblessClaims?: number;
    nfp?: number;
    weeklyHours?: number;
    buildingPermits?: number;
    currentFedFunds?: number;
    dotMedians?: number[];
  },
): MacroLeiOverview {
  const copy: MacroLeiOverview = JSON.parse(JSON.stringify(base));
  if (overrides.score !== undefined) {
    copy.regimeSummary.score = overrides.score;
  }
  if (overrides.currentFedFunds !== undefined) {
    copy.dotPlot.currentFedFunds = overrides.currentFedFunds;
    copy.regimeSummary.latestFedFunds = overrides.currentFedFunds;
  }
  if (overrides.dotMedians !== undefined) {
    copy.dotPlot.latest.medians = [...overrides.dotMedians];
    copy.regimeSummary.dot2027Median = overrides.dotMedians[1] ?? copy.regimeSummary.dot2027Median;
  }
  const updateInd = (
    id: string,
    val: number | undefined,
    status?: 'pos' | 'warn' | 'neg',
  ) => {
    if (val === undefined && status === undefined) return;
    const ind = copy.indicators.find(item => item.id === id);
    if (!ind) return;
    if (val !== undefined) ind.numericValue = val;
    if (status !== undefined) ind.status = status;
  };
  updateInd('rate_spread', overrides.rateSpread);
  if (overrides.rateSpread !== undefined) {
    copy.regimeSummary.latestSpreadBp = Math.round(overrides.rateSpread * 100);
  }
  updateInd('ism_new_orders', overrides.ismNewOrders);
  updateInd('credit_index', overrides.creditIndex, overrides.creditStatus);
  updateInd('jobless_claims', overrides.joblessClaims);
  updateInd('nfp', overrides.nfp);
  updateInd('weekly_hours', overrides.weeklyHours);
  updateInd('building_permits', overrides.buildingPermits);
  return copy;
}

describe('Macro-Driven Quant Advisor', () => {
  const originalFetch = global.fetch;
  let baselineOverview: MacroLeiOverview;

  beforeAll(async () => {
    baselineOverview = await createBaselineOverview();
  });

  beforeEach(() => {
    clearMacroLeiCache();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  describe('classifyMacroRegime', () => {
    it('classifies expansion regime when score >= 65, spread > -0.25, and credit is not stressed', () => {
      const overview = cloneOverview(baselineOverview, {
        score: 77,
        rateSpread: 0.62,
        creditIndex: -0.38,
        creditStatus: 'pos',
        joblessClaims: 21.8,
        nfp: 185,
      });

      const res = classifyMacroRegime(overview);
      expect(res.regime).toBe('expansion');
      expect(res.label).toBe('扩张 · 风险偏好');
      expect(res.tone).toBe('pos');
      expect(res.riskOverlay).toEqual({
        positionScale: 1.0,
        maxTotalPositionPct: 80,
        stopLossPct: 6,
        takeProfitPct: 16,
        cooldownBars: 3,
        disableMeanReversion: false,
      });
      expect(res.drivers.length).toBeGreaterThanOrEqual(4);
    });

    it('classifies recovery regime when score is 50-64 with positive ISM, spread, or dot-plot cuts', () => {
      const overview = cloneOverview(baselineOverview, {
        score: 56,
        rateSpread: 0.15,
        ismNewOrders: 51.2,
        creditIndex: -0.1,
        creditStatus: 'warn',
        joblessClaims: 23.0,
        nfp: 130,
      });

      const res = classifyMacroRegime(overview);
      expect(res.regime).toBe('recovery');
      expect(res.label).toBe('筑底复苏 · 左侧布局');
      expect(res.tone).toBe('pos');
      expect(res.riskOverlay).toEqual({
        positionScale: 0.85,
        maxTotalPositionPct: 70,
        stopLossPct: 5.5,
        takeProfitPct: 14,
        cooldownBars: 4,
        disableMeanReversion: false,
      });
    });

    it('classifies slowdown regime when score is 35-49 (or >=50 without recovery catalysts)', () => {
      const overview = cloneOverview(baselineOverview, {
        score: 42,
        rateSpread: -0.35,
        ismNewOrders: 47.5,
        creditIndex: 0.05,
        creditStatus: 'warn',
        joblessClaims: 25.0,
        nfp: 105,
        currentFedFunds: 4.5,
        dotMedians: [4.5, 4.5, 4.25, 3.0],
      });

      const res = classifyMacroRegime(overview);
      expect(res.regime).toBe('slowdown');
      expect(res.label).toBe('温和放缓 · 防御平衡');
      expect(res.tone).toBe('warn');
      expect(res.riskOverlay).toEqual({
        positionScale: 0.65,
        maxTotalPositionPct: 55,
        stopLossPct: 4.5,
        takeProfitPct: 11,
        cooldownBars: 5,
        disableMeanReversion: true,
      });
    });

    it('classifies contraction regime when score < 35 or under severe credit/labor stress', () => {
      const lowScore = cloneOverview(baselineOverview, {
        score: 28,
        rateSpread: -0.8,
        ismNewOrders: 44.0,
        creditIndex: 0.15,
        creditStatus: 'neg',
      });
      const resLow = classifyMacroRegime(lowScore);
      expect(resLow.regime).toBe('contraction');
      expect(resLow.label).toBe('收缩 · 避险防御');
      expect(resLow.tone).toBe('neg');
      expect(resLow.riskOverlay).toEqual({
        positionScale: 0.4,
        maxTotalPositionPct: 35,
        stopLossPct: 3.5,
        takeProfitPct: 9,
        cooldownBars: 7,
        disableMeanReversion: true,
      });

      // Severe credit stress overrides even an elevated LEI score
      const creditStress = cloneOverview(baselineOverview, {
        score: 70,
        creditIndex: 0.45,
        creditStatus: 'neg',
      });
      expect(classifyMacroRegime(creditStress).regime).toBe('contraction');

      // Severe labor stress overrides even an elevated LEI score
      const laborStress = cloneOverview(baselineOverview, {
        score: 68,
        joblessClaims: 31.2,
      });
      expect(classifyMacroRegime(laborStress).regime).toBe('contraction');
    });
  });

  describe('getMacroQuantAdvice', () => {
    it('returns full 4-market advice structure, valid risk overlay bounds, and disclaimer', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch;

      const advice = await getMacroQuantAdvice({ forceRefresh: true });
      expect(advice.regime).toBe('expansion');
      expect(advice.disclaimer).toBe(MACRO_ADVISOR_DISCLAIMER);
      expect(advice.riskOverlay.positionScale).toBeGreaterThan(0);
      expect(advice.riskOverlay.positionScale).toBeLessThanOrEqual(1);
      expect(advice.riskOverlay.maxTotalPositionPct).toBeGreaterThanOrEqual(35);
      expect(advice.riskOverlay.maxTotalPositionPct).toBeLessThanOrEqual(80);
      expect(advice.riskOverlay.stopLossPct).toBeGreaterThan(0);
      expect(advice.riskOverlay.takeProfitPct).toBeGreaterThan(advice.riskOverlay.stopLossPct);

      expect(advice.marketAdvice.map(m => m.market)).toEqual([
        'us',
        'hk',
        'commodity',
        'defensive',
      ]);
      const totalAlloc = advice.marketAdvice.reduce(
        (sum, item) => sum + item.suggestedAllocationPct,
        0,
      );
      expect(totalAlloc).toBe(100);

      const byMarket = Object.fromEntries(advice.marketAdvice.map(m => [m.market, m]));
      expect(byMarket.us.symbols).toEqual(['SPY.US', 'AAPL.US', 'NVDA.US']);
      expect(byMarket.hk.symbols).toEqual(['700.HK', '3968.HK', '3033.HK']);
      expect(byMarket.commodity.symbols).toEqual(['GC=F']);
      expect(byMarket.defensive.symbols).toEqual(['SGOV.US', 'TLT.US']);

      for (const item of advice.marketAdvice) {
        expect(item.marketLabel.length).toBeGreaterThan(0);
        expect(item.stanceLabel.length).toBeGreaterThan(0);
        expect(item.recommendedStrategy.length).toBeGreaterThan(0);
        expect(Array.isArray(item.avoidStrategies)).toBe(true);
        expect(item.rationale.length).toBeGreaterThan(0);
        expect(item.riskControls.stopLossPct).toBe(advice.riskOverlay.stopLossPct);
      }
    });
  });

  describe('runMacroGuidedBacktest', () => {
    it('runs isolated baseline vs macro-guided paper backtest comparison', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch;

      const result = await runMacroGuidedBacktest({ rounds: 2, forceRefresh: true });
      expect(result.advice.regime).toBe('expansion');
      expect(result.baselineSummary.rounds).toBe(2);
      expect(result.macroGuidedSummary.rounds).toBe(2);
      expect(result.baselineSummary.sampleCount).toBeGreaterThan(0);
      expect(result.macroGuidedSummary.sampleCount).toBeGreaterThan(0);
      expect(result.macroGuidedSummary.stopLossPct).toBe(result.advice.riskOverlay.stopLossPct);
      expect(result.macroGuidedSummary.takeProfitPct).toBe(result.advice.riskOverlay.takeProfitPct);
      expect(result.macroGuidedSummary.cooldownBars).toBe(result.advice.riskOverlay.cooldownBars);
      expect(result.macroGuidedSummary.positionScale).toBe(result.advice.riskOverlay.positionScale);
      expect(result.warnings.some(w => w.includes('synthetic'))).toBe(true);
      expect(Number.isFinite(result.comparison.returnDeltaPct)).toBe(true);
      expect(Number.isFinite(result.comparison.drawdownDeltaPct)).toBe(true);
      expect(Number.isFinite(result.comparison.sharpeDelta)).toBe(true);
    });

    it('shares cached market bars across baseline and guided runs and uses real market data when available', async () => {
      global.fetch = jest.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch;
      const { syntheticCandlesticks } = await import('../src/services/quant/regression');
      const fetchBars = jest.fn(async (symbol: string) => syntheticCandlesticks(symbol, 220));

      const result = await runMacroGuidedBacktest({
        rounds: 2,
        forceRefresh: true,
        fetchMarketData: true,
        fetchCandlesticks: fetchBars,
      });

      expect(result.baselineSummary.dataMode).toBe('market');
      expect(result.macroGuidedSummary.dataMode).toBe('market');
      // 5 default symbols fetched once each (shared between baseline and guided)
      expect(fetchBars).toHaveBeenCalledTimes(5);
      expect(result.warnings.some(w => w.includes('macro-guided backtest fell back to synthetic bars'))).toBe(false);
    });
  });

  describe('Quant API routes (/macro-advice & /macro-backtest)', () => {
    let server: Server;
    let baseUrl: string;

    beforeAll(async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/trade/quant', quantRoutes);
      server = await new Promise<Server>(resolve => {
        const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
      });
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/trade/quant`;
    });

    afterAll(async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    function authHeader(userId = 'user-macro-1'): Record<string, string> {
      return {
        Authorization: `Bearer ${jwt.sign({ userId }, config.JWT_SECRET)}`,
        'Content-Type': 'application/json',
      };
    }

    it('requires authentication and serves GET /macro-advice and POST /macro-backtest', async () => {
      // Intercept only external FRED calls; allow localhost requests through
      global.fetch = jest.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('https://fred.stlouisfed.org')) {
          return Promise.reject(new Error('offline'));
        }
        return originalFetch(input, init);
      }) as unknown as typeof fetch;

      // Unauthenticated request rejected
      const unauth = await originalFetch(`${baseUrl}/macro-advice`);
      expect(unauth.status).toBe(401);

      // Authenticated GET /macro-advice?refresh=1
      const adviceRes = await originalFetch(`${baseUrl}/macro-advice?refresh=1`, {
        headers: authHeader(),
      });
      expect(adviceRes.status).toBe(200);
      expect(adviceRes.headers.get('cache-control')).toBe('no-store');
      const adviceBody = (await adviceRes.json()) as {
        regime: string;
        marketAdvice: Array<{ market: string }>;
        disclaimer: string;
      };
      expect(adviceBody.regime).toBe('expansion');
      expect(adviceBody.marketAdvice).toHaveLength(4);
      expect(adviceBody.disclaimer).toBe(MACRO_ADVISOR_DISCLAIMER);

      // Authenticated POST /macro-backtest with valid rounds
      const btRes = await originalFetch(`${baseUrl}/macro-backtest`, {
        method: 'POST',
        headers: authHeader(),
        body: JSON.stringify({ rounds: 2 }),
      });
      expect(btRes.status).toBe(200);
      const btBody = (await btRes.json()) as {
        baselineSummary: { rounds: number };
        macroGuidedSummary: { rounds: number };
        comparison: { returnDeltaPct: number; drawdownDeltaPct: number; sharpeDelta: number };
      };
      expect(btBody.baselineSummary.rounds).toBe(2);
      expect(btBody.macroGuidedSummary.rounds).toBe(2);
      expect(Number.isFinite(btBody.comparison.sharpeDelta)).toBe(true);

      // Invalid rounds rejected by Zod with 400
      const badRes = await originalFetch(`${baseUrl}/macro-backtest`, {
        method: 'POST',
        headers: authHeader(),
        body: JSON.stringify({ rounds: 99 }),
      });
      expect(badRes.status).toBe(400);
    });
  });

  describe('Macro LEI UI integration', () => {
    it('wires macro-advice & macro-backtest endpoints and workbench links into public/js/macro-lei.js', () => {
      const script = readFileSync(path.join(rootDir, 'public/js/macro-lei.js'), 'utf8');
      expect(script).toContain('/api/trade/quant/macro-advice');
      expect(script).toContain('/api/trade/quant/macro-backtest');
      expect(script).toContain('宏观联动量化策略与资产配置建议');
      expect(script).toContain('运行宏观联动回测对比');
      expect(script).toContain('/dashboard/trade.html?symbol=');
      expect(script).not.toContain('/api/trade/order');
    });
  });
});
