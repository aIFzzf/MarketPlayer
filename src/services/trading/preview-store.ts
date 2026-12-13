import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { redisClient } from '../../db/redis';
import { config } from '../../config';
import { TradeError } from './errors';

// Keep both the bearer token and broker confirmation code out of Redis plaintext.
// All keys share a cluster hash slot so the capacity limit is global.
const prefix = 'mp:{order-previews}:';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const capacity = prefix + 'expiry';
const unavailable = () => new TradeError(503, 'Order preview store unavailable; request a new preview');

async function shared<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch { throw unavailable(); }
}

export async function savePreview(identity: string, value: string, ttl: number) {
  const key = prefix + digest(identity);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(config.ENCRYPTION_KEY, 'hex'), iv);
  cipher.setAAD(Buffer.from(key));
  const encrypted = Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  const saved = await shared(() => redisClient.eval(`
    local clock = redis.call('TIME')
    local now = clock[1]*1000 + math.floor(clock[2]/1000)
    redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
    if redis.call('ZCARD', KEYS[2]) >= 10000 then return 0 end
    if not redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2], 'NX') then return 0 end
    redis.call('ZADD', KEYS[2], now + tonumber(ARGV[2]), KEYS[1])
    redis.call('PEXPIRE', KEYS[2], ARGV[2])
    return 1`, { keys: [key, capacity], arguments: [encrypted.toString('base64'), String(ttl)] }));
  if (saved !== 1) throw new TradeError(503, 'Preview capacity reached; retry shortly');
}

export async function takePreview(identity: string): Promise<string | null> {
  const key = prefix + digest(identity);
  const result = await shared(() => redisClient.eval(`
    local value = redis.call('GET', KEYS[1])
    if value then
      redis.call('DEL', KEYS[1])
      redis.call('ZREM', KEYS[2], KEYS[1])
    end
    return value`, { keys: [key, capacity], arguments: [] }));
  if (typeof result !== 'string') return null;
  try {
    const bytes = Buffer.from(result, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', Buffer.from(config.ENCRYPTION_KEY, 'hex'), bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(key));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString('utf8');
  } catch { throw unavailable(); }
}

export const isReserved = (key: string) => shared(async () => !!await redisClient.exists('mp:submission:' + digest(key)));
export const reserve = (key: string, ttl: number) => shared(async () =>
  await redisClient.set('mp:submission:' + digest(key), '1', { NX: true, PX: ttl }) === 'OK');
