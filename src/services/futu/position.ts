import { redisClient } from '../../db/redis';
import { AccountSnapshot } from '../../models/position';
import { logger } from '../../utils/logger';
import { config } from '../../config';
import { getBrokerAccount } from '../../db/queries';
import { decryptFutuOAuthCredentials, ensureFutuOAuth } from './oauth';
import { FutuMcpContext, FutuUnauthorizedError } from './mcp-client';

const POSITION_CACHE_TTL = 60; // 60秒

// 获取持仓（优先缓存，缓存失效则实时拉取）
export async function getAccountSnapshot(
  userId: string,
  broker: string,
  forceRefresh = false
): Promise<AccountSnapshot> {
  const cacheKey = `position:cache:${userId}:${broker}`;
  // Removed or expired OAuth bindings must not serve a previous live cache.
  const account = broker === 'futu' ? await getBrokerAccount(userId, 'futu') : null;
  const credentials = account ? decryptFutuOAuthCredentials(account.encryptedCredentials) : null;
  if (config.COLD_START_MODE || !credentials) return emptySnapshot(broker);
  const current = await ensureFutuOAuth(userId, credentials);
  
  if (!forceRefresh) {
    try {
      const cached = await redisClient.get(cacheKey);
      if (cached) {
        const snapshot = JSON.parse(cached) as AccountSnapshot;
        snapshot.fetchedAt = new Date(snapshot.fetchedAt);
        if (!Number.isFinite(snapshot.fetchedAt.getTime())) throw new Error('Invalid snapshot timestamp');
        snapshot.source = 'cache';
        logger.info(`Using cached position for user ${userId}`);
        return snapshot;
      }
    } catch { /* Live reads continue when Redis is unavailable. */ }
  }
  
  // 实时拉取（若遇到 401 则强制刷新一次 OAuth Token，刷新失败则标记需要重新授权）
  let snapshot: AccountSnapshot;
  try {
    snapshot = await new FutuMcpContext(current.mcpUrl, current.accessToken).snapshot();
  } catch (error) {
    if (!(error instanceof FutuUnauthorizedError)) throw error;
    const refreshed = await ensureFutuOAuth(userId, current, true);
    snapshot = await new FutuMcpContext(refreshed.mcpUrl, refreshed.accessToken).snapshot();
  }
  snapshot.source = 'live';
  
  // 写入缓存
  try { await redisClient.setEx(cacheKey, POSITION_CACHE_TTL, JSON.stringify(snapshot)); } catch { /* Best effort. */ }
  
  logger.info(`Fetched live position for user ${userId}`);
  return snapshot;
}

// 下单前强制实时拉取（二次验证，不用缓存）
export async function getAccountSnapshotForOrder(
  userId: string,
  broker: string
): Promise<AccountSnapshot> {
  return getAccountSnapshot(userId, broker, true);
}

// 下单成功后立即更新缓存
export async function invalidatePositionCache(userId: string, broker: string): Promise<void> {
  const cacheKey = `position:cache:${userId}:${broker}`;
  try { await redisClient.del(cacheKey); } catch { /* Best effort. */ }
  logger.info(`Invalidated position cache for user ${userId}`);
}

function emptySnapshot(broker = 'futu'): AccountSnapshot {
  return { broker, totalAssets: 0, availableCash: 0, cashByCurrency: [], positions: [], totalPositionPct: 0, fetchedAt: new Date(), source: 'live' };
}

export async function fetchLiveFutuSnapshot(userId: string): Promise<AccountSnapshot> {
  return getAccountSnapshot(userId, 'futu', true);
}

