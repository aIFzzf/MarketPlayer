import { createClient } from 'redis';
import { randomUUID } from 'crypto';
import { savePreview, takePreview, reserve, isReserved } from '../src/services/trading/preview-store';

jest.mock('../src/config', () => ({ config: { ENCRYPTION_KEY: 'ab'.repeat(32) } }));
jest.mock('../src/db/redis', () => ({ get redisClient() { return mockClient; } }));
let mockClient: ReturnType<typeof createClient>;

it('fails closed without a shared store', async () => {
  await expect(takePreview('missing')).rejects.toMatchObject({ status: 503 });
  await expect(reserve('missing', 1000)).rejects.toMatchObject({ status: 503 });
});

const integration = process.env.MP_TEST_REDIS_SOCKET ? it : it.skip;
integration('allows one consumer and one reservation across two Redis connections', async () => {
  const clients = [0, 1].map(() => createClient({ socket: { path: process.env.MP_TEST_REDIS_SOCKET!, reconnectStrategy: false } }));
  const key = randomUUID();
  try {
    await Promise.all(clients.map(client => client.connect()));
    mockClient = clients[0];
    await savePreview(key, 'private confirmation', 5000);
    const reads = await Promise.all(clients.map(client => { mockClient = client; return takePreview(key); }));
    expect(reads.sort()).toEqual([null, 'private confirmation'].sort());
    const writes = await Promise.all(clients.map(client => { mockClient = client; return reserve(key, 500); }));
    expect(writes.sort()).toEqual([false, true]);
    expect(await isReserved(key)).toBe(true);
    await savePreview(key, 'expiring', 20);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(await takePreview(key)).toBeNull();
  } finally { await Promise.all(clients.filter(client => client.isOpen).map(client => client.quit())); }
});
