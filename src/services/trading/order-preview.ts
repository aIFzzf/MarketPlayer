import { savePreview, takePreview, isReserved, reserve } from './preview-store';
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
  market: DirectOrderInput['market']; direction: DirectOrderInput['direction']; orderType: 'LO' | 'MO';
  requestedQuantity: number; normalizedQuantity: number; price: number; estimatedNotional: number;
  lotRuleNote: string; adjustmentWarnings: string[]; riskCheck: PreviewRiskCheck;
  confirmationCode?: string; expiresAt: string;
}
function identity(userId: string, token: string, input: DirectOrderInput) {
  return JSON.stringify([userId, token, fingerprint(input)]);
}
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
  const risk = await checkRisk({ user, symbol: input.symbol, market: input.market, direction: input.direction,
    suggestedPositionPct: positionPct, accountSnapshot: snapshot, manualPositions: await db.getManualPositions(user.id) });
  const account = await db.getBrokerAccount(user.id, input.broker);
  const recent = await queryOne<{ id: string }>(`SELECT id FROM orders WHERE user_id = $1 AND broker = $2
    AND symbol = $3 AND market = $4 AND direction = $5 AND (created_at > $6 OR status IN ('pending', 'reconciliation'))
    ORDER BY created_at DESC LIMIT 1`, [user.id, input.broker, input.symbol, input.market, input.direction, new Date(Date.now() - ORDER_DEBOUNCE_MS)]);
  const limits = getRiskLimits(user);
  const reducing = risk.isReducingExposure ?? (
    risk.projectedSinglePositionPct < risk.currentSinglePositionPct &&
    positionPct <= risk.currentSinglePositionPct
  );
  const single = reducing || risk.projectedSinglePositionPct <= limits.singlePositionLimit;
  const total = reducing || risk.projectedTotalPositionPct <= limits.totalPositionLimit;
  const loss = user.maxDailyLossPct == null || risk.dailyLossPassed === true;
  const duplicate = !recent && !await isReserved(duplicateKey(user.id, input));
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
  const singleHardBlocked = !single && risk.currentSinglePositionPct >= limits.singlePositionLimit;
  const totalHardBlocked = !total && risk.currentTotalPositionPct >= limits.totalPositionLimit;
  const hardGateReasons = [
    ...(singleHardBlocked && gates.singlePosition.reason ? [gates.singlePosition.reason] : []),
    ...(totalHardBlocked && gates.totalPosition.reason ? [gates.totalPosition.reason] : []),
    ...(gates.dailyLoss.reason ? [gates.dailyLoss.reason] : []),
    ...(gates.duplicateOrder.reason ? [gates.duplicateOrder.reason] : []),
    ...(gates.brokerConnection.reason ? [gates.brokerConnection.reason] : []),
  ];
  const status: PreviewRiskCheck['status'] =
    risk.status === 'blocked' || hardGateReasons.length > 0
      ? 'blocked'
      : risk.status === 'warning' || !single || !total
        ? 'warning'
        : 'pass';
  return {
    ...risk,
    gates,
    status,
    blockReasons: [...risk.blockReasons, ...hardGateReasons],
  };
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
  const orderType = input.orderType ?? 'LO';
  const sized = await sizeOrder(symbol, input.market, snapshot, { ...input, broker, orderType }, userId);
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
        const mcpArgs: Record<string, unknown> = {
          symbol, side: input.direction === 'buy' ? 'Buy' : 'Sell', order_type: orderType,
          submitted_quantity: String(sized.quantity), time_in_force: 'Day',
        };
        if (orderType === 'LO') mcpArgs.submitted_price = String(sized.referencePrice);
        const result = orderPayload(await client.callTool('submit_order', mcpArgs));
        const code = result.confirmation_code ?? result.confirmationCode;
        if (typeof code !== 'string' || !code.trim()) throw new Error('Missing confirmation code');
        confirmationCode = code;
      } catch { throw new TradeError(502, 'Longbridge official order preview unavailable'); }
    }
  }
  const expiresAt = Date.now() + PREVIEW_TTL_MS;
  const adjustmentWarnings = [
    ...sized.adjustmentWarnings,
    ...(orderType === 'MO' ? ['市价单将按市场最优价成交，实际成交价可能存在滑点'] : []),
  ];
  const preview: OrderPreview = { ...terms, previewToken: randomBytes(32).toString('base64url'), orderType,
    requestedQuantity: sized.requestedQuantity, estimatedNotional: sized.quantity * sized.referencePrice,
    lotRuleNote: sized.lotRuleNote, adjustmentWarnings, riskCheck,
    ...(confirmationCode ? { confirmationCode } : {}), expiresAt: new Date(expiresAt).toISOString() };
  await savePreview(identity(userId, preview.previewToken, input), JSON.stringify({ binding, preview }), PREVIEW_TTL_MS);
  return preview;
}

/** Call inside the user trading lock, before any order persistence or broker execution. */
export async function consumeOrderPreview(userId: string, input: DirectOrderInput): Promise<OrderPreview> {
  if (input.confirmed !== true) throw new TradeError(409, 'Explicit user confirmation is required');
  const raw = input.previewToken && await takePreview(identity(userId, input.previewToken, input));
  const item: { preview: OrderPreview; binding: string } | null = raw ? JSON.parse(raw) : null;
  if (!item || item.preview.previewToken !== input.previewToken || !(Date.parse(item.preview.expiresAt) > Date.now())) {
    throw new TradeError(409, 'Order preview is missing, expired, already used, or does not match this user and order');
  }
  if (item.preview.riskCheck.status === 'blocked') throw new TradeError(409, 'Preview risk check blocked this order', item.preview.riskCheck);
  bindings.set(item.preview, item.binding);
  authorizeMcpOrderPreview(userId, item.preview);
  return item.preview;
}

export async function reserveOrderSubmission(userId: string, preview: OrderPreview): Promise<void> {
  if (new Date(preview.expiresAt).getTime() <= Date.now()) throw new TradeError(409, 'Order preview expired; request a fresh preview');
  const key = duplicateKey(userId, preview);
  if (!await reserve(key, ORDER_DEBOUNCE_MS)) throw new TradeError(409, 'Duplicate order debounce is active');
}
