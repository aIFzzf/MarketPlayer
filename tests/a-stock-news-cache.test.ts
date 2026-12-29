import {
  fetchAStockNews,
  resetAStockNewsStateForTests,
} from '../src/services/news/sources/a-stock';
import { proxyAwareFetch } from '../src/utils/http';
import { logger } from '../src/utils/logger';

jest.mock('../src/utils/http', () => ({ proxyAwareFetch: jest.fn() }));
jest.mock('../src/utils/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

function makeFastNewsPayload(title: string, code: string) {
  return JSON.stringify({
    code: '1',
    message: 'success',
    data: {
      fastNewsList: [
        {
          code,
          title,
          summary: `${title} 摘要`,
          showTime: '2026-12-26 10:00:00',
          stockList: ['1.600519'],
        },
      ],
    },
  });
}

function makeKuaixunPayload(title: string, id: string) {
  return `var ajaxResult=${JSON.stringify({
    rc: 1,
    me: '',
    LivesList: [
      {
        id,
        newsid: id,
        url_unique: `https://finance.eastmoney.com/a/${id}.html`,
        title,
        digest: `${title} 快讯`,
        showtime: '2026-12-26 10:05:00',
      },
    ],
  })};`;
}

describe('Eastmoney A-stock news cache and cooldown resilience', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-26T15:00:00.000Z'));
    jest.clearAllMocks();
    resetAStockNewsStateForTests();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('deduplicates concurrent fetchAStockNews calls and serves TTL cache within 2 minutes', async () => {
    jest.mocked(proxyAwareFetch).mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => makeFastNewsPayload('贵州茅台发布年度经营数据', '20261226001'),
    } as unknown as Response);

    const [first, second] = await Promise.all([fetchAStockNews(), fetchAStockNews()]);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);

    jest.advanceTimersByTime(60 * 1000);
    const cached = await fetchAStockNews();
    expect(cached).toHaveLength(1);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(61 * 1000);
    await fetchAStockNews();
    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
  });

  it('cools down primary endpoint on HTTP 502 while serving fallback and recovers after cooldown', async () => {
    let primaryHealthy = false;

    jest.mocked(proxyAwareFetch).mockImplementation(async (url: string) => {
      if (url.includes('np-listapi.eastmoney.com')) {
        if (!primaryHealthy) {
          return { ok: false, status: 502 } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          text: async () => makeFastNewsPayload('主接口恢复快讯', '20261226002'),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        text: async () => makeKuaixunPayload('降级接口快讯', '20261226003'),
      } as unknown as Response;
    });

    // First poll: primary fails (502 -> 2m cooldown), fallback succeeds
    const first = await fetchAStockNews();
    expect(first.map(i => i.title)).toEqual(['降级接口快讯']);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // After 2m TTL expires (2m01s > 2m primary cooldown), wait: advance 90s first (within 2m TTL -> cached)
    jest.advanceTimersByTime(90 * 1000);
    await fetchAStockNews();
    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);

    // If primary is still within a 429 Retry-After cooldown (e.g. 5m), after TTL it skips primary and hits fallback directly
    resetAStockNewsStateForTests();
    jest.mocked(proxyAwareFetch).mockImplementation(async (url: string) => {
      if (url.includes('np-listapi.eastmoney.com')) {
        if (!primaryHealthy) {
          return {
            ok: false,
            status: 429,
            headers: new Headers({ 'retry-after': '300' }),
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          text: async () => makeFastNewsPayload('主接口429后恢复', '20261226004'),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        text: async () => makeKuaixunPayload('降级接口接管', '20261226005'),
      } as unknown as Response;
    });

    const initial429 = await fetchAStockNews();
    expect(initial429.map(i => i.title)).toEqual(['降级接口接管']);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(4);

    // Advance 2m01s: TTL expired, primary still in 5m Retry-After cooldown -> only fallback called (1 call)
    jest.advanceTimersByTime(2 * 60 * 1000 + 1000);
    const duringPrimaryCooldown = await fetchAStockNews();
    expect(duringPrimaryCooldown.map(i => i.title)).toEqual(['降级接口接管']);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(5);
    expect(String(jest.mocked(proxyAwareFetch).mock.calls[4][0])).toContain('newsapi.eastmoney.com');

    // Advance 3m01s (total > 5m): primary cooldown expired and recovers
    primaryHealthy = true;
    jest.advanceTimersByTime(3 * 60 * 1000 + 1000);
    const recovered = await fetchAStockNews();
    expect(recovered.map(i => i.title)).toEqual(['主接口429后恢复']);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(6);
    expect(String(jest.mocked(proxyAwareFetch).mock.calls[5][0])).toContain('np-listapi.eastmoney.com');
  });

  it('cools down both endpoints on HTTP 502 without error-log spam and recovers after backoff', async () => {
    let healthy = false;

    jest.mocked(proxyAwareFetch).mockImplementation(async (url: string) => {
      if (!healthy) {
        return { ok: false, status: 502 } as unknown as Response;
      }
      if (url.includes('np-listapi.eastmoney.com')) {
        return {
          ok: true,
          status: 200,
          text: async () => makeFastNewsPayload('全链路恢复快讯', '20261226006'),
        } as unknown as Response;
      }
      return { ok: false, status: 502 } as unknown as Response;
    });

    // First poll: both primary (2m cooldown) and fallback (3m cooldown) fail with HTTP 502
    const first = await fetchAStockNews();
    expect(first).toEqual([]);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.error).not.toHaveBeenCalled();

    // Polls at +1m and +1m50s: both endpoints still cooling down -> zero HTTP calls, zero extra warnings
    jest.advanceTimersByTime(60 * 1000);
    expect(await fetchAStockNews()).toEqual([]);
    jest.advanceTimersByTime(50 * 1000);
    expect(await fetchAStockNews()).toEqual([]);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.error).not.toHaveBeenCalled();

    // At +2m01s: primary's 2m cooldown expired -> retries primary and recovers
    healthy = true;
    jest.advanceTimersByTime(11 * 1000);
    const recovered = await fetchAStockNews();
    expect(recovered.map(i => i.title)).toEqual(['全链路恢复快讯']);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(3);
  });
});
