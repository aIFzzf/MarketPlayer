import { NewsAdapterFactory } from '../src/services/news/adapters/base';
import { NewsService } from '../src/services/news/adapters/service';
import { callMCP, MCPClient } from '../src/services/news/adapters/mcp';
import { SidecarCircuitBreaker, SidecarUnavailableError } from '../src/services/news/adapters/sidecar';
import { logger } from '../src/utils/logger';

jest.mock('../src/utils/logger', () => ({ logger: {
  info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn(),
} }));

const refused = () => new TypeError('fetch failed', { cause: new AggregateError([
  Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }),
]) });
let fetchMock: jest.SpiedFunction<typeof fetch>;

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-09T00:00:00Z') });
  jest.clearAllMocks();
  fetchMock = jest.spyOn(globalThis, 'fetch');
});
afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

it.each(['api', 'skill', 'mcp'])('cools down the %s sidecar and keeps aggregating healthy sources quietly', async type => {
  const endpoint = `http://localhost:${type === 'mcp' ? 3101 : 3102}/${type}`;
  const service = new NewsService({ adapters: [
    { name: 'sidecar', type: type as 'api' | 'skill' | 'mcp', enabled: true, priority: 1, markets: ['us', 'hk'],
      config: { endpoint, server: endpoint, skillName: 'local-news' } },
    { name: 'healthy', type: 'custom', enabled: true, priority: 100, markets: ['us', 'hk'], config: {
      fetchFunction: async () => ({ items: [{ title: 'Markets advance', url: 'https://example.com/news' }],
        source: 'healthy', fetchedAt: new Date() }),
    } },
  ] });
  fetchMock.mockRejectedValue(refused());
  expect((await service.fetchNews({ market: 'us' })).items).toHaveLength(1);
  await service.fetchNews({ market: 'hk' });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 4; i++) {
    jest.advanceTimersByTime(60000);
    expect((await service.fetchNews({ market: 'us' })).source).toBe('healthy');
  }
  // Health probes must not bypass an open circuit either.
  if (type === 'api') expect((await service.healthCheck()).get('sidecar')).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(logger.warn).toHaveBeenCalledTimes(2);
  expect(logger.error).not.toHaveBeenCalled();
  jest.advanceTimersByTime(60000);
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ items: [{ title: 'Recovered', url: 'https://example.com/recovered' }] })));
  expect((await service.fetchNews({ market: 'us' })).items).toHaveLength(2);
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it('retains MCP cooldown across short-lived clients and skips health probes', async () => {
  const server = 'http://127.0.0.1:3101/persistent';
  const params = { server, tool: 'fetch_news', arguments: {} };
  fetchMock.mockRejectedValue(refused());
  await expect(callMCP(params)).rejects.toBeInstanceOf(SidecarUnavailableError);
  await expect(callMCP(params)).rejects.toBeInstanceOf(SidecarUnavailableError);
  await expect(callMCP(params)).rejects.toBeInstanceOf(SidecarUnavailableError);
  expect(await new MCPClient({ server }).ping()).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  // A separately configured sidecar remains available for requests.
  fetchMock.mockResolvedValue(new Response('{"items":[]}'));
  await expect(callMCP({ ...params, server: 'http://127.0.0.1:3102/independent' })).resolves.toEqual({ items: [] });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(logger.error).not.toHaveBeenCalled();
});

it('resets consecutive refusals after a successful connection or another kind of failure', async () => {
  const circuit = new SidecarCircuitBreaker('http://[::1]:3101');
  const request = jest.fn().mockRejectedValue(refused());
  await expect(circuit.run(request)).rejects.toBeInstanceOf(SidecarUnavailableError);
  request.mockResolvedValueOnce('healthy');
  await expect(circuit.run(request)).resolves.toBe('healthy');
  await expect(circuit.run(request)).rejects.toBeInstanceOf(SidecarUnavailableError);
  request.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
  await expect(circuit.run(request)).rejects.toThrow('timeout');
  await expect(circuit.run(request)).rejects.toBeInstanceOf(SidecarUnavailableError);
  await expect(circuit.run(request)).rejects.toBeInstanceOf(SidecarUnavailableError);
  await expect(circuit.run(request)).rejects.toThrow('cooling down');
  expect(request).toHaveBeenCalledTimes(6);
});

it('does not apply the local-sidecar cooldown or quiet logging to remote failures', async () => {
  const adapter = NewsAdapterFactory.create('api', { endpoint: 'https://example.com/news' });
  fetchMock.mockRejectedValue(refused());
  for (let i = 0; i < 3; i++) await expect(adapter.fetchNews({ market: 'us' })).rejects.toThrow('HTTP request failed');
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(logger.warn).not.toHaveBeenCalled();
});

it('opens a 5-minute cooldown after consecutive local MCP sidecar timeouts and recovers after cooldown', async () => {
  const server = 'http://127.0.0.1:3109/timeout';
  const params = { server, tool: 'fetch_news', arguments: { market: 'a' } };
  const timeoutErr = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  fetchMock.mockRejectedValue(timeoutErr());

  // First timeout surfaces once; second consecutive timeout opens the cooldown circuit cleanly.
  await expect(callMCP(params)).rejects.toThrow('The operation was aborted due to timeout');
  await expect(callMCP(params)).rejects.toBeInstanceOf(SidecarUnavailableError);
  await expect(callMCP(params)).rejects.toThrow('cooling down');
  expect(await new MCPClient({ server }).ping()).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(logger.error).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('timed out'));

  // After 5 minutes, the circuit probes again and resets on recovery.
  jest.advanceTimersByTime(5 * 60 * 1000);
  fetchMock.mockResolvedValueOnce(new Response('{"items":[]}'));
  await expect(callMCP(params)).resolves.toEqual({ items: [] });
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it('resets consecutive timeouts after a healthy call or non-timeout failure', async () => {
  const circuit = new SidecarCircuitBreaker('http://localhost:3110');
  const timeoutErr = () => new TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } });
  const request = jest.fn()
    .mockRejectedValueOnce(timeoutErr())
    .mockResolvedValueOnce('ok')
    .mockRejectedValueOnce(timeoutErr())
    .mockRejectedValueOnce(new Error('HTTP 500'))
    .mockRejectedValueOnce(timeoutErr())
    .mockRejectedValueOnce(timeoutErr());

  await expect(circuit.run(request)).rejects.toThrow('fetch failed');
  await expect(circuit.run(request)).resolves.toBe('ok');
  await expect(circuit.run(request)).rejects.toThrow('fetch failed');
  await expect(circuit.run(request)).rejects.toThrow('HTTP 500');
  await expect(circuit.run(request)).rejects.toThrow('fetch failed');
  await expect(circuit.run(request)).rejects.toBeInstanceOf(SidecarUnavailableError);
  await expect(circuit.run(request)).rejects.toThrow('cooling down');
  expect(request).toHaveBeenCalledTimes(6);
});
