import axios from 'axios';

/** Bounded requests, no redirects (a notification endpoint must not redirect credentials). */
export async function postNotification(url: string, body: unknown, headers?: Record<string, string>): Promise<Record<string, unknown>> {
  const response = await axios.post(url, body, { timeout: 10_000, maxRedirects: 0, headers });
  return response.data ?? {};
}
