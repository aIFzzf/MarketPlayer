// Isolated store for unit tests with a mocked wall clock.
const previews = new Map<string, string>();
const reservations = new Map<string, number>();
export async function savePreview(key: string, value: string) { previews.set(key, value); }
export async function takePreview(key: string) {
  const value = previews.get(key);
  previews.delete(key);
  return value;
}
export async function isReserved(key: string) { return (reservations.get(key) ?? 0) > Date.now(); }
export async function reserve(key: string, ttl: number) {
  if ((reservations.get(key) ?? 0) > Date.now()) return false;
  reservations.set(key, Date.now() + ttl);
  return true;
}
