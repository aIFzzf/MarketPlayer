import { mkdtemp, rm } from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  clearQuantBarsCache,
  clearQuantBarsMemoryCache,
  fetchHistoricalBarsWithFallback,
  toStooqSymbol,
  toYahooSymbol,
} from '../src/services/quant/history-provider';
import { runQuantAutoRegression, syntheticCandlesticks } from '../src/services/quant/regression';
import { logger } from '../src/utils/logger';

jest.mock('../src/config', () => ({
  config: { JWT_SECRET: 'history-provider-test-secret-32-chars' },
}));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

function yahooChartResponse(bars: ReturnType<typeof syntheticCandlesticks>): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      chart: {
        result: [{
          timestamp: bars.map(bar => bar.timestamp),
          indicators: {
            quote: [{
              open: bars.map(bar => bar.open),
              high: bars.map(bar => bar.high),
              low: bars.map(bar => bar.low),
              close: bars.map(bar => bar.close),
              volume: bars.map(bar => bar.volume),
            }],
          },
        }],
      },
    }),
  } as Response;
}

function stooqCsvResponse(bars: ReturnType<typeof syntheticCandlesticks>): Response {
  const header = 'Date,Open,High,Low,Close,Volume';
  const rows = bars.map(bar => {
    const date = new Date(bar.timestamp * 1000).toISOString().slice(0, 10);
    return `${date},${bar.open},${bar.high},${bar.low},${bar.close},${bar.volume}`;
  });
  return {
    ok: true,
    status: 200,
    text: async () => [header, ...rows].join('\n'),
  } as Response;
}

describe('quant historical bar provider', () => {
  let cacheDir: string;
  let fetchMock: jest.SpyInstance;

  beforeEach(async () => {
    jest.clearAllMocks();
    cacheDir = await mkdtemp(path.join(os.tmpdir(), 'quant-bars-cache-'));
    await clearQuantBarsCache(cacheDir);
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(async () => {
    fetchMock.mockRestore();
    await clearQuantBarsCache(cacheDir);
    await rm(cacheDir, { recursive: true, force: true });
  });

  it('maps default regression symbols for Yahoo and Stooq', () => {
    expect(toYahooSymbol('AAPL.US', 'us')).toBe('AAPL');
    expect(toYahooSymbol('SPY.US', 'us')).toBe('SPY');
    expect(toYahooSymbol('700.HK', 'hk')).toBe('0700.HK');
    expect(toYahooSymbol('3033.HK', 'hk')).toBe('3033.HK');
    expect(toYahooSymbol('GC=F', 'commodity')).toBe('GC=F');

    expect(toStooqSymbol('AAPL.US', 'us')).toBe('aapl.us');
    expect(toStooqSymbol('SPY.US', 'us')).toBe('spy.us');
    expect(toStooqSymbol('700.HK', 'hk')).toBe('700.hk');
    expect(toStooqSymbol('3033.HK', 'hk')).toBe('3033.hk');
    expect(toStooqSymbol('GC=F', 'commodity')).toBe('gc.f');
  });

  it('retries transient errors with backoff before succeeding on Yahoo', async () => {
    const bars = syntheticCandlesticks('AAPL.US', 140);
    fetchMock
      .mockRejectedValueOnce(new Error('ETIMEDOUT'))
      .mockResolvedValueOnce({ ok: false, status: 503 } as Response)
      .mockResolvedValueOnce(yahooChartResponse(bars));

    const result = await fetchHistoricalBarsWithFallback('AAPL.US', 'us', {
      minBars: 140,
      cacheDir,
      maxRetries: 2,
      retryDelayMs: 1,
    });

    expect(result.provider).toBe('yahoo');
    expect(result.bars).toHaveLength(140);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(logger.info).toHaveBeenCalledWith(
      'Quant historical bars resolved',
      expect.objectContaining({
        provider: 'yahoo',
        symbol: 'AAPL.US',
        barsCount: 140,
        fallbackReason: undefined,
      }),
    );
  });

  it('falls back to Stooq CSV when Yahoo fails for US, HK, and Gold symbols', async () => {
    const goldBars = syntheticCandlesticks('GC=F', 140);
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 404 } as Response) // Yahoo 404 fails fast (non-retryable)
      .mockResolvedValueOnce(stooqCsvResponse(goldBars));

    const result = await fetchHistoricalBarsWithFallback('GC=F', 'commodity', {
      minBars: 140,
      cacheDir,
      maxRetries: 2,
      retryDelayMs: 1,
    });

    expect(result.provider).toBe('stooq');
    expect(result.bars).toHaveLength(140);
    expect(result.fallbackReason).toContain('yahoo: Yahoo HTTP 404');
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('stooq.com/q/d/l/?s=gc.f&i=d'),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(logger.info).toHaveBeenCalledWith(
      'Quant historical bars resolved',
      expect.objectContaining({
        provider: 'stooq',
        symbol: 'GC=F',
        barsCount: 140,
        fallbackReason: expect.stringContaining('Yahoo HTTP 404'),
      }),
    );
  });

  it('falls back to Longbridge when configured and public providers fail', async () => {
    const hkBars = syntheticCandlesticks('3033.HK', 140);
    fetchMock.mockResolvedValue({ ok: false, status: 404 } as Response);
    const fetchLongbridge = jest.fn().mockResolvedValue(hkBars);

    const result = await fetchHistoricalBarsWithFallback('3033.HK', 'hk', {
      minBars: 140,
      cacheDir,
      maxRetries: 0,
      retryDelayMs: 1,
      fetchLongbridge,
    });

    expect(result.provider).toBe('longbridge');
    expect(result.bars).toHaveLength(140);
    expect(fetchLongbridge).toHaveBeenCalledWith('3033.HK', 'hk');
    expect(result.fallbackReason).toContain('yahoo:');
    expect(result.fallbackReason).toContain('stooq:');
  });

  it('serves from in-memory and disk JSON cache within TTL and refreshes after expiry', async () => {
    const bars = syntheticCandlesticks('SPY.US', 140);
    fetchMock.mockResolvedValueOnce(yahooChartResponse(bars));

    const first = await fetchHistoricalBarsWithFallback('SPY.US', 'us', {
      minBars: 140,
      cacheDir,
      cacheTtlMs: 60_000,
      maxRetries: 0,
    });
    expect(first.provider).toBe('yahoo');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 1. In-memory cache hit
    const memHit = await fetchHistoricalBarsWithFallback('SPY.US', 'us', {
      minBars: 140,
      cacheDir,
      cacheTtlMs: 60_000,
      maxRetries: 0,
    });
    expect(memHit.provider).toBe('cache');
    expect(memHit.cachedProvider).toBe('yahoo');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2. Disk JSON cache hit after clearing in-memory cache
    clearQuantBarsMemoryCache();
    const diskHit = await fetchHistoricalBarsWithFallback('SPY.US', 'us', {
      minBars: 140,
      cacheDir,
      cacheTtlMs: 60_000,
      maxRetries: 0,
    });
    expect(diskHit.provider).toBe('cache');
    expect(diskHit.cachedProvider).toBe('yahoo');
    expect(diskHit.bars).toHaveLength(140);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. Expired TTL triggers live fetch again
    const refreshedBars = syntheticCandlesticks('SPY.US', 150);
    fetchMock.mockResolvedValueOnce(yahooChartResponse(refreshedBars));
    const refreshed = await fetchHistoricalBarsWithFallback('SPY.US', 'us', {
      minBars: 140,
      cacheDir,
      cacheTtlMs: -1,
      maxRetries: 0,
    });
    expect(refreshed.provider).toBe('yahoo');
    expect(refreshed.bars).toHaveLength(150);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('emits structured telemetry and falls back to synthetic when all providers fail', async () => {
    await clearQuantBarsCache();
    fetchMock.mockResolvedValue({ ok: false, status: 404 } as Response);

    const report = await runQuantAutoRegression({
      rounds: 2,
      strategies: ['ema_cross'],
      symbols: [{ symbol: 'AAPL.US', market: 'us' }],
      fetchMarketData: true,
    });

    expect(report.results.every(row => row.dataSource === 'synthetic')).toBe(true);
    expect(report.warnings).toEqual([
      expect.stringContaining('historical data unavailable'),
      expect.stringContaining('No eligible research samples'),
    ]);
    expect(report.summary.sampleCount).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      'Quant historical bars fallback to synthetic',
      expect.objectContaining({
        provider: 'synthetic',
        symbol: 'AAPL.US',
        barsCount: 200,
        fallbackReason: expect.stringContaining('yahoo:'),
      }),
    );
  });
});
