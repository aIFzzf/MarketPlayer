import { createHash, randomBytes } from 'crypto';
import { z } from 'zod';
import { proxyAwareFetch, safeOAuthUrl } from '../longbridge/oauth';
export { proxyAwareFetch, safeOAuthUrl, randomOAuthValue } from '../longbridge/oauth';
import { config } from '../../config';
import * as db from '../../db/queries';
import { redisClient } from '../../db/redis';
import { decrypt, encrypt } from '../../utils/encryption';

export const oauthCredentialsSchema = z.object({
  authType: z.literal('oauth_mcp'), mcpUrl: z.string().url(),
  clientId: z.string().min(1), accessToken: z.string().min(1), refreshToken: z.string().optional(),
  expiresAt: z.number().finite(),
  oauthNeedsReauth: z.boolean().optional(),
}).strict();
export type BinanceOAuthCredentials = z.infer<typeof oauthCredentialsSchema>;
const metadataSchema = z.object({
  authorization_endpoint: z.string().url(), token_endpoint: z.string().url(),
  registration_endpoint: z.string().url().optional(),
  client_id_metadata_document_supported: z.boolean().optional(), revocation_endpoint: z.string().url().optional(),
  scopes_supported: z.array(z.string()).optional(), code_challenge_methods_supported: z.array(z.string()).optional(),
});
const tokenSchema = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1).optional(),
  token_type: z.string().refine(value => value.toLowerCase() === 'bearer'),
  expires_in: z.coerce.number().finite().positive(),
});
const FLOW_TTL = 600;
interface PendingFlow {
  userId: string; mcpUrl: string; clientId: string;
  callbackUrl: string; verifier: string; browserHash: string; expiresAt: number;
}
const pending = new Map<string, PendingFlow>();
const discovery = new Map<string, { until: number; promise: Promise<z.infer<typeof metadataSchema>> }>();
const registrations = new Map<string, Promise<string>>();
const renewals = new Map<string, Promise<BinanceOAuthCredentials>>();
const randomOAuthValue = () => randomBytes(32).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('base64url');

// Endpoints come only from operator configuration or validated OAuth discovery.
export function binanceMcpUrl(): string {
  return safeOAuthUrl(config.BINANCE_MCP_URL ?? 'https://agent.binance.com/mcp/agentic').replace(/\/$/, '');
}
export function binanceCallbackUrl(): string {
  return safeOAuthUrl(config.BINANCE_OAUTH_CALLBACK_URL ??
    new URL('/api/account/broker/binance/oauth/callback', config.PUBLIC_BASE_URL).toString());
}
export function binanceClientMetadataUrl(): string {
  return safeOAuthUrl(new URL('/api/account/broker/binance/oauth/client-metadata', config.PUBLIC_BASE_URL).toString());
}

export async function discoverBinanceOAuth(mcpUrl: string) {
  const url = new URL('/.well-known/oauth-authorization-server', safeOAuthUrl(mcpUrl)).toString();
  let entry = discovery.get(url);
  if (!entry || entry.until <= Date.now()) {
    const promise = (async () => {
      const response = await proxyAwareFetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
      if (!response.ok) throw new Error('Binance OAuth discovery failed');
      const metadata = metadataSchema.parse(await response.json());
      for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.registration_endpoint, metadata.revocation_endpoint]) {
        if (endpoint) safeOAuthUrl(endpoint);
      }
      if (metadata.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes('S256')) {
        throw new Error('Binance requires PKCE S256');
      }
      return metadata;
    })();
    entry = { until: Date.now() + 3600000, promise };
    discovery.set(url, entry);
    void promise.catch(() => { if (discovery.get(url)?.promise === promise) discovery.delete(url); });
  }
  return entry.promise;
}
async function registerClient(mcpUrl: string, callbackUrl: string): Promise<string> {
  if (config.BINANCE_MCP_CLIENT_ID) return config.BINANCE_MCP_CLIENT_ID;
  const metadata = await discoverBinanceOAuth(mcpUrl);
  // Binance advertises client metadata documents instead of dynamic registration.
  if (!metadata.registration_endpoint) return metadata.client_id_metadata_document_supported
    ? binanceClientMetadataUrl() : 'marketplayer';
  const registrationEndpoint = metadata.registration_endpoint;
  const key = `binance:oauth:client:${hash(JSON.stringify([mcpUrl, callbackUrl]))}`;
  let promise = registrations.get(key);
  if (!promise) {
    promise = (async () => {
      try { const cached = await redisClient.get(key); if (cached) return z.string().min(1).parse(JSON.parse(cached)); } catch { /* Local cache works without Redis. */ }
      const response = await proxyAwareFetch(registrationEndpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ client_name: 'MarketPlayer', redirect_uris: [callbackUrl],
          token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
      });
      if (!response.ok) throw new Error('Binance client registration failed');
      const { client_id } = z.object({ client_id: z.string().min(1) }).parse(await response.json());
      try { await redisClient.setEx(key, 30 * 86400, JSON.stringify(client_id)); } catch { /* Local fallback. */ }
      return client_id;
    })();
    registrations.set(key, promise);
    void promise.catch(() => { registrations.delete(key); });
  }
  return promise;
}
const BLOCKED_BINANCE_SCOPE_RE = /withdraw|transfer|margin|futures/i;

export function filterBinanceOAuthScopes(scopes: string[]): string[] {
  return scopes.filter(scope => !BLOCKED_BINANCE_SCOPE_RE.test(scope));
}

export async function startBinanceOAuth(userId: string, browserNonce: string) {
  const mcpUrl = binanceMcpUrl(), callbackUrl = binanceCallbackUrl();
  const [metadata, clientId] = await Promise.all([discoverBinanceOAuth(mcpUrl), registerClient(mcpUrl, callbackUrl)]);
  const state = randomOAuthValue(), verifier = randomOAuthValue();
  const flow: PendingFlow = { userId, mcpUrl, callbackUrl, clientId, verifier,
    browserHash: hash(browserNonce), expiresAt: Date.now() + FLOW_TTL * 1000 };
  for (const [key, value] of pending) if (value.expiresAt <= Date.now()) pending.delete(key);
  try { await redisClient.setEx(`binance:oauth:state:${state}`, FLOW_TTL, encrypt(JSON.stringify(flow))); }
  catch { pending.set(state, flow); }
  const authorize = new URL(metadata.authorization_endpoint);
  const allowedScopes = metadata.scopes_supported?.length ? filterBinanceOAuthScopes(metadata.scopes_supported) : [];
  authorize.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: callbackUrl,
    state, code_challenge: hash(verifier), code_challenge_method: 'S256', resource: mcpUrl,
    ...(allowedScopes.length ? { scope: allowedScopes.join(' ') } : {}) }).toString();
  return { authorizeUrl: authorize.toString() };
}
async function requestToken(mcpUrl: string, params: Record<string, string>) {
  const metadata = await discoverBinanceOAuth(mcpUrl);
  const response = await proxyAwareFetch(metadata.token_endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString() });
  if (!response.ok) throw new Error('Binance authorization requires login');
  return tokenSchema.parse(await response.json());
}
export async function completeBinanceOAuth(state: string, code: string | undefined, browserNonce: string, denied = false): Promise<string> {
  if (!/^[\w-]{43}$/.test(state)) throw new Error('Invalid OAuth state');
  let flow = pending.get(state);
  pending.delete(state);
  if (!flow) {
    try {
      const raw = await redisClient.getDel(`binance:oauth:state:${state}`);
      if (raw) flow = JSON.parse(decrypt(raw)) as PendingFlow;
    } catch { /* Missing or unavailable state must fail closed. */ }
  }
  if (!flow || flow.expiresAt <= Date.now() || !browserNonce || flow.browserHash !== hash(browserNonce)) throw new Error('Invalid OAuth state');
  if (denied || !code) throw new Error('OAuth authorization denied');
  if (!(await db.getUserById(flow.userId))?.isActive) throw new Error('Inactive OAuth user');
  const token = await requestToken(flow.mcpUrl, { grant_type: 'authorization_code', code, client_id: flow.clientId,
    redirect_uri: flow.callbackUrl, code_verifier: flow.verifier, resource: flow.mcpUrl });
  const credentials: BinanceOAuthCredentials = { authType: 'oauth_mcp', mcpUrl: flow.mcpUrl,
    clientId: flow.clientId, accessToken: token.access_token, refreshToken: token.refresh_token,
    expiresAt: Date.now() + token.expires_in * 1000 };
  await db.upsertBrokerAccount(flow.userId, 'binance', encrypt(JSON.stringify(credentials)));
  return flow.userId;
}

/** Deduplicate rotating refresh tokens; CAS persistence prevents a refresh from reviving a removed binding. */
export async function ensureBinanceOAuth(userId: string, credentials: BinanceOAuthCredentials): Promise<BinanceOAuthCredentials> {
  if (credentials.oauthNeedsReauth) throw new Error('Binance authorization requires login');
  if (credentials.expiresAt > Date.now() + 60000) return credentials;
  let promise = renewals.get(userId);
  if (!promise) {
    promise = (async () => {
      const account = await db.getBrokerAccount(userId, 'binance');
      if (!account) throw new Error('Binance binding removed');
      const current = oauthCredentialsSchema.parse(JSON.parse(decrypt(account.encryptedCredentials)));
      if (current.oauthNeedsReauth) throw new Error('Binance authorization requires login');
      if (current.expiresAt > Date.now() + 60000 && !current.oauthNeedsReauth) return current;
      let updated: BinanceOAuthCredentials;
      try {
        if (!current.refreshToken) throw new Error('Missing refresh token');
        const token = await requestToken(current.mcpUrl, { grant_type: 'refresh_token', refresh_token: current.refreshToken,
          client_id: current.clientId, resource: current.mcpUrl });
        updated = { ...current, accessToken: token.access_token, refreshToken: token.refresh_token ?? current.refreshToken,
          expiresAt: Date.now() + token.expires_in * 1000, oauthNeedsReauth: false };
      } catch {
        await db.replaceBrokerCredentials(userId, 'binance', account.encryptedCredentials,
          encrypt(JSON.stringify({ ...current, oauthNeedsReauth: true })));
        throw new Error('Binance authorization requires login');
      }
      if (!await db.replaceBrokerCredentials(userId, 'binance', account.encryptedCredentials, encrypt(JSON.stringify(updated)))) {
        throw new Error('Binance binding changed');
      }
      try { await redisClient.del(`position:cache:${userId}:binance`); } catch { /* Best effort. */ }
      return updated;
    })();
    renewals.set(userId, promise);
    void promise.finally(() => { if (renewals.get(userId) === promise) renewals.delete(userId); }).catch(() => undefined);
  }
  return promise;
}
export async function revokeBinanceOAuth(credentials: BinanceOAuthCredentials): Promise<void> {
  try {
    const { revocation_endpoint } = await discoverBinanceOAuth(credentials.mcpUrl);
    if (!revocation_endpoint) return;
    await Promise.allSettled([['refresh_token', credentials.refreshToken], ['access_token', credentials.accessToken]]
      .filter((entry): entry is [string, string] => Boolean(entry[1])).map(([hint, token]) => proxyAwareFetch(revocation_endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token, token_type_hint: hint, client_id: credentials.clientId }).toString(),
      })));
  } catch { /* Disconnect always proceeds, even when the provider is unavailable. */ }
}
