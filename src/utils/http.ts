import { Readable } from 'stream';
import axios from 'axios';

export function isLoopbackUrl(value: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname);
  } catch { return false; }
}

/** Native fetch ignores proxy environment variables on supported Node versions. */
export async function proxyAwareFetch(url: string, init?: RequestInit): Promise<Response> {
  const hasProxy = Boolean(process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY);
  // Local sidecars must remain reachable even when NO_PROXY is not configured.
  if (process.env.NODE_ENV === 'test' || !hasProxy || isLoopbackUrl(url)) return fetch(url, init);
  const res = await axios.request<Readable>({
    url, method: init?.method ?? 'GET',
    headers: init?.headers ? Object.fromEntries(new Headers(init.headers).entries()) : undefined,
    data: init?.body, responseType: 'stream',
    maxRedirects: init?.redirect === 'error' || init?.redirect === 'manual' ? 0 : 5,
    signal: init?.signal ?? undefined,
    validateStatus: () => true, timeout: 20000,
  });
  if (init?.redirect === 'error' && [301, 302, 303, 307, 308].includes(res.status)) {
    res.data.destroy();
    throw new TypeError('Unexpected redirect');
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (typeof value === 'string') headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(', '));
  }
  const noBody = init?.method?.toUpperCase() === 'HEAD' || [204, 205, 304].includes(res.status);
  if (noBody) res.data.destroy();
  return new Response(noBody ? null : Readable.toWeb(res.data) as ReadableStream<Uint8Array>, {
    status: res.status, statusText: res.statusText, headers,
  });
}
