import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { getUserByDiscordId, getUserById } from '../db/queries';
import { queryOne } from '../db/postgres';
import { User } from '../models/user';

export interface AuthPayload { userId: string; role?: string; exp?: number }

/** Only the configured admin may be provisioned/reactivated by token issuance. */
export async function resolveTokenUser(discordUserId: string, discordUsername?: string): Promise<User | null> {
  if (discordUserId !== config.ADMIN_DISCORD_USER_ID) {
    const user = await getUserByDiscordId(discordUserId);
    return user?.isActive ? user : null;
  }
  // A single upsert handles first login, inactive admins, and concurrent token requests.
  const user = await queryOne<User>(`INSERT INTO users (discord_user_id, discord_username)
    VALUES ($1, $2) ON CONFLICT (discord_user_id)
    DO UPDATE SET is_active = true, updated_at = NOW() RETURNING *`,
  [discordUserId, discordUsername ?? 'Admin']);
  if (!user?.isActive) throw new Error('Unable to provision active admin');
  return user;
}

export function issueTradingToken(user: User, role: 'admin' | 'user' =
  user.discordUserId && user.discordUserId === config.ADMIN_DISCORD_USER_ID ? 'admin' : 'user') {
  const token = jwt.sign({ userId: user.id, role }, config.JWT_SECRET,
    { expiresIn: config.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] });
  return { token, expiresIn: config.JWT_EXPIRES_IN, userId: user.id, role };
}
export function verifyToken(token: string): AuthPayload {
  const payload = jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] });
  if (typeof payload === 'string' || typeof payload.userId !== 'string' || !payload.userId.trim()) {
    throw new Error('Token must contain a userId');
  }
  return payload as AuthPayload;
}
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw new Error('Missing token');
    res.locals.auth = verifyToken(header.slice(7));
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

class AuthStorageError extends Error {}

// Older admin tokens use a Discord snowflake; trade resources use the database UUID.
export async function resolveTradingAuth(auth: AuthPayload): Promise<AuthPayload> {
  let user: User | null;
  try {
    user = /^\d+$/.test(auth.userId)
      ? await getUserByDiscordId(auth.userId) : await getUserById(auth.userId);
  } catch (error) {
    if ((error as { code?: string })?.code === '22P02') throw new Error('Trading user unavailable');
    throw new AuthStorageError('用户信息暂不可用，请稍后重试');
  }
  if (!user?.isActive) throw new Error('Trading user unavailable');
  return { ...auth, userId: user.id };
}
export function requireAdmin(_req: Request, res: Response, next: NextFunction): void {
  const auth = res.locals.auth as AuthPayload | undefined;
  if (!auth || auth.role !== 'admin') {
    res.status(403).json({ error: 'Admin access required' });
    return;
  }
  next();
}

export function requireTradingAuth(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, () => {
    void resolveTradingAuth(res.locals.auth as AuthPayload).then(auth => {
      res.locals.auth = auth;
      next();
    }).catch(error => {
      // A failed lookup must not invalidate the browser session and erase drafts.
      if (error instanceof AuthStorageError) res.status(503).json({ error: error.message });
      else res.status(401).json({ error: 'Trading user unavailable' });
    });
  });
}
