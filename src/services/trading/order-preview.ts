import { createHash, randomBytes } from 'crypto';
import * as db from '../../db/queries';
import { queryOne } from '../../db/postgres';
import { config } from '../../config';
import { getBrokerAdapter } from '../broker';
import { checkRisk } from '../risk/engine';
import { getRiskLimits, User } from '../../models/user';
import { AccountSnapshot } from '../../models/position';
import { RiskCheckResult } from '../../models/signal';
import { getLongbridgeCredentials } from '../longbridge/connection';
import { ensureLongbridgeOAuth } from '../longbridge/oauth';
import { LongbridgeMcpClient } from '../longbridge/mcp-client';
import { orderPayload } from '../broker/mcp-order';
import { authorizeMcpOrderPreview } from '../broker/order-confirmation';
import { normalizeSymbol } from '../market-data/symbol';
import { directOrderSchema, DirectOrderInput, sizeOrder, TradeError, validateActiveUser, resolveProtection } from './validation';
export { normalizeQuantity } from './quantity';

export const PREVIEW_TTL_MS = 5 * 60_000;
export const ORDER_DEBOUNCE_MS = 10_000;
export interface RiskGate { passed: boolean; reason?: string }
export interface PreviewRiskCheck extends RiskCheckResult {
  gates: Record<'singlePosition' | 'totalPosition' | 'dailyLoss' | 'duplicateOrder' | 'brokerConnection', RiskGate>;
}
export interface OrderPreview {
  previewToken: string; broker: 'longbridge' | 'futu' | 'binance'; symbol: string;
  market: DirectOrderInput['market']; direction: DirectOrderInput['direction']; orderType: 'LO';
  requestedQuantity: number; normalizedQuantity: number; price: number; estimatedNotional: number;
  lotRuleNote: string; adjustmentWarnings: string[]; riskCheck: PreviewRiskCheck;
  confirmationCode?: string; expiresAt: string;
}
interface StoredPreview { userId: string; fingerprint: string; preview: OrderPreview; expiresAt: number }
// Opaque 256-bit capabilities are ephemeral, process-local and single-use. A restart
// or a request routed to another worker fails closed and requires a fresh preview.
const previews = new Map<string, StoredPreview>();
const bindings = new WeakMap<OrderPreview, string>();
async function bindingDigest(userId: string, broker: OrderPreview['broker']) {
  const account = await db.getBrokerAccount(userId, broker);
  return createHash('sha256').update(JSON.stringify([account?.id, account?.encryptedCredentials])).digest('hex');
}
export async function verifyPreviewBinding(userId: string, preview: OrderPreview) {
  if (bindings.get(preview) !== await bindingDigest(userId, preview.broker)) {
    throw new TradeError(409, 'Broker binding changed; request a fresh preview');
  }
}
const submissions = new Map<string, number>();
function prune(): void {
  for (const [key, item] of previews) if (item.expiresAt <= Date.now()) previews.delete(key);
  for (const [key, until] of submissions) if (until <= Date.now()) submissions.delete(key);
}
function fingerprint(input: DirectOrderInput): string {
  const { previewToken: _token, confirmed: _confirmed, ...terms } = input;
  const canonical = { ...terms, broker: input.broker ?? 'longbridge', orderType: input.orderType ?? 'LO' };
  return createHash('sha256').update(JSON.stringify(Object.entries(canonical).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)))).digest('hex');
}
function duplicateKey(userId: string, input: Pick<OrderPreview, 'broker' | 'market' | 'symbol' | 'direction'>): string {
  return JSON.stringify([userId, input.broker, input.market, normalizeSymbol(input.symbol, input.market), input.direction]);
}

export async function runPreTradeRisk(user: User, input: Pick<OrderPreview, 'broker' | 'market' | 'symbol' | 'direction' | 'normalizedQuantity' | 'price'>,
  snapshot: AccountSnapshot, positionPct: number): Promise<PreviewRiskCheck> {
  prune();
  const risk = await checkRisk({ user, symbol: input.symbol, market: input.market, direction: input.direction,
    suggestedPositionPct: positionPct, accountSnapshot: snapshot, manualPositions: await db.getManualPositions(user.id) });
  const account = await db.getBrokerAccount(user.id, input.broker);
  const recent = await queryOne<{ id: string }>(`SELECT id FROM orders WHERE user_id = $1 AND broker = $2
    AND symbol = $3 AND market = $4 AND direction = $5 AND created_at > $6
    ORDER BY created_at DESC LIMIT 1`, [user.id, input.broker, input.symbol, input.market, input.direction, new Date(Date.now() - ORDER_DEBOUNCE_MS)]);
  const limits = getRiskLimits(user);
  const single = risk.projectedSinglePositionPct <= limits.singlePositionLimit;
  const total = risk.projectedTotalPositionPct <= limits.totalPositionLimit;
  const loss = user.maxDailyLossPct == null || (Number.isFinite(snapshot.dailyLossPct) && snapshot.dailyLossPct! < Number(user.maxDailyLossPct));
  const duplicate = !recent && !submissions.has(duplicateKey(user.id, input));
  const connected = !!account?.isActive && !config.COLD_START_MODE && snapshot.source === 'live' && snapshot.broker === input.broker
    && Number.isFinite(snapshot.totalAssets) && snapshot.totalAssets > 0 && Number.isFinite(snapshot.availableCash);
  const gate = (passed: boolean, reason: string): RiskGate => passed ? { passed } : { passed, reason };
  const gates = {
    singlePosition: gate(single, 'Single position limit exceeded'),
    totalPosition: gate(total, 'Total position limit exceeded'),
    dailyLoss: gate(loss, 'Daily loss limit reached or daily loss data unavailable'),
    duplicateOrder: gate(duplicate, 'Duplicate order debounce is active'),
    brokerConnection: gate(connected, 'Active live broker connection required'),
  };
  const reasons = Object.values(gates).flatMap(item => item.reason ? [item.reason] : []);
  return { ...risk, gates, status: reasons.length ? 'blocked' : risk.status,
    blockReasons: [...risk.blockReasons, ...reasons] };
}

export async function previewOrder(userId: string, orderInput: DirectOrderInput): Promise<OrderPreview> {
  const input = directOrderSchema.parse(orderInput);
  const user = await db.getUserById(userId);
  validateActiveUser(user);
  const broker = input.broker ?? 'longbridge';
  let symbol: string;
  try { symbol = normalizeSymbol(input.symbol, input.market); }
  catch { throw new TradeError(400, 'Invalid symbol for market'); }
  const binding = await bindingDigest(userId, broker);
  const adapter = getBrokerAdapter(broker);
  const snapshot = await adapter.getAccountSnapshotForOrder(userId).catch(() => {
    throw new TradeError(409, `${broker} account unavailable; reconnect the broker before trading`);
  });
  const sized = await sizeOrder(symbol, input.market, snapshot, { ...input, broker }, userId);
  resolveProtection({ direction: input.direction === 'buy' ? 'long' : 'short' }, input, sized.referencePrice);
  const terms = { broker, symbol, market: input.market, direction: input.direction,
    normalizedQuantity: sized.quantity, price: sized.referencePrice };
  const riskCheck = await runPreTradeRisk(user, terms, snapshot, sized.positionPct);
  let confirmationCode: string | undefined;
  if (broker === 'longbridge' && riskCheck.gates.brokerConnection.passed) {
    const credentials = await getLongbridgeCredentials(userId);
    if (credentials && 'authType' in credentials && credentials.authType === 'oauth_mcp') {
      try {
        const ready = await ensureLongbridgeOAuth(userId, credentials);
        const client = new LongbridgeMcpClient(ready.mcpUrl, ready.accessToken);
        // Deliberately omit execute: this call may ONLY request the official preview.
        const result = orderPayload(await client.callTool('submit_order', {
          symbol, side: input.direction === 'buy' ? 'Buy' : 'Sell', order_type: 'LO',
          submitted_quantity: String(sized.quantity), submitted_price: String(sized.referencePrice), time_in_force: 'Day',
        }));
        const code = result.confirmation_code ?? result.confirmationCode;
        if (typeof code !== 'string' || !code.trim()) throw new Error('Missing confirmation code');
        confirmationCode = code;
      } catch { throw new TradeError(502, 'Longbridge official order preview unavailable'); }
    }
  }
  prune();
  if (previews.size >= 10_000) throw new TradeError(503, 'Preview capacity reached; retry shortly');
  const expiresAt = Date.now() + PREVIEW_TTL_MS;
  const preview: OrderPreview = { ...terms, previewToken: randomBytes(32).toString('base64url'), orderType: 'LO',
    requestedQuantity: sized.requestedQuantity, estimatedNotional: sized.quantity * sized.referencePrice,
    lotRuleNote: sized.lotRuleNote, adjustmentWarnings: sized.adjustmentWarnings, riskCheck,
    ...(confirmationCode ? { confirmationCode } : {}), expiresAt: new Date(expiresAt).toISOString() };
  const copy = structuredClone(preview);
  bindings.set(copy, binding);
  previews.set(preview.previewToken, { userId, fingerprint: fingerprint(input), preview: copy, expiresAt });
  return preview;
}

/** Call inside the user trading lock, before any order persistence or broker execution. */
export function consumeOrderPreview(userId: string, input: DirectOrderInput): OrderPreview {
  prune();
  if (input.confirmed !== true) throw new TradeError(409, 'Explicit user confirmation is required');
  const item = input.previewToken ? previews.get(input.previewToken) : undefined;
  if (!item || item.userId !== userId || item.expiresAt <= Date.now() || item.fingerprint !== fingerprint(input)) {
    throw new TradeError(409, 'Order preview is missing, expired, already used, or does not match this user and order');
  }
  if (item.preview.riskCheck.status === 'blocked') throw new TradeError(409, 'Preview risk check blocked this order', item.preview.riskCheck);
  previews.delete(input.previewToken!);
  authorizeMcpOrderPreview(userId, item.preview);
  return item.preview;
}

export function reserveOrderSubmission(userId: string, preview: OrderPreview): void {
  if (new Date(preview.expiresAt).getTime() <= Date.now()) throw new TradeError(409, 'Order preview expired; request a fresh preview');
  const key = duplicateKey(userId, preview);
  if (submissions.has(key) && submissions.get(key)! > Date.now()) throw new TradeError(409, 'Duplicate order debounce is active');
  submissions.set(key, Date.now() + ORDER_DEBOUNCE_MS);
}
