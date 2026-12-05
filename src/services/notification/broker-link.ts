import { config } from '../../config';

export function isBrokerDeepLink(value: string): boolean {
  try { return ['longbridge:', 'futunn:'].includes(new URL(value).protocol); }
  catch { return false; }
}

/** Discord only accepts HTTP(S) link buttons; native broker URLs need a launch page. */
export function discordBrokerLink(value: string): string {
  if (!isBrokerDeepLink(value)) return value;
  const url = new URL('/api/broker-link', config.PUBLIC_BASE_URL ?? `http://localhost:${config.PORT}`);
  url.searchParams.set('url', value);
  return url.toString();
}
