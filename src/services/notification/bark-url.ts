/** Bark sample paths override JSON content; retain only the device key. */
export function normalizeBarkUrl(target: string): string {
  target = target.trim();
  if (!/^https?:\/\//i.test(target)) return target;
  const url = new URL(target);
  const sample = url.pathname.match(/^\/([^/]+)\/.+/);
  if (!sample || /\/push\/?$/.test(url.pathname)) return target;
  url.pathname = `/${sample[1]}`;
  return url.toString();
}
