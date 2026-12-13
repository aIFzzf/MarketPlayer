import { Readable } from 'stream';
import axios from 'axios';
import { proxyAwareFetch } from '../src/utils/http';

jest.mock('axios');
let fetchMock: jest.SpiedFunction<typeof fetch>;

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', { NODE_ENV: 'production', https_proxy: 'http://127.0.0.1:7890' });
  fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('native'));
});
afterEach(() => { jest.restoreAllMocks(); });

it.each(['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY'])(
  'uses axios for external HTTP when %s is configured and preserves request cancellation and response data', async key => {
    jest.replaceProperty(process, 'env', { NODE_ENV: 'production', [key]: 'http://127.0.0.1:7890' });
    jest.mocked(axios.request).mockResolvedValue({ data: Readable.from([Buffer.from('<rss>news</rss>')]),
      status: 200, statusText: 'OK', headers: { 'content-type': 'application/rss+xml' } });
    const signal = AbortSignal.timeout(10000);
    const response = await proxyAwareFetch('https://example.com/news', { method: 'POST',
      body: '{"market":"hk"}', headers: new Headers({ 'content-type': 'application/json' }), signal });
    expect(await response.text()).toBe('<rss>news</rss>');
    expect(response.headers.get('content-type')).toBe('application/rss+xml');
    expect(axios.request).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.com/news', method: 'POST',
      data: '{"market":"hk"}', headers: { 'content-type': 'application/json' }, signal, maxRedirects: 5 }));
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it.each(['localhost', '127.0.0.1', '[::1]'])('bypasses the proxy for %s sidecars', async host => {
  await expect((await proxyAwareFetch(`http://${host}:3101/tools/news`)).text()).resolves.toBe('native');
  expect(axios.request).not.toHaveBeenCalled();
});

it('uses native fetch without a proxy configuration', async () => {
  jest.replaceProperty(process, 'env', { NODE_ENV: 'production' });
  await proxyAwareFetch('https://example.com/news');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(axios.request).not.toHaveBeenCalled();
});

it('honors redirect rejection for OAuth callers sharing the helper', async () => {
  const body = Readable.from(['redirect']);
  jest.mocked(axios.request).mockResolvedValue({ data: body, status: 302, headers: { location: 'https://other.example' } });
  await expect(proxyAwareFetch('https://example.com/oauth', { redirect: 'error' })).rejects.toThrow('Unexpected redirect');
  expect(axios.request).toHaveBeenCalledWith(expect.objectContaining({ maxRedirects: 0 }));
  expect(body.destroyed).toBe(true);
});
