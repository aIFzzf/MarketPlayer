import { z } from 'zod';
import { getSecurityInfo } from '../market-data';
import { normalizeSymbol } from '../market-data/symbol';
import { getBrokerAccount } from '../../db/queries';
import { decrypt } from '../../utils/encryption';
import { BinanceMcpClient } from '../binance/mcp-client';
import { ensureBinanceOAuth, oauthCredentialsSchema } from '../binance/oauth';
import { findOrderTool, orderPayload } from '../broker/mcp-order';
import { TradeError } from './errors';
import type { Broker } from '../broker';
import type { TradingMarket } from '../../types/market';

export interface QuantityRule { step: number; minimum?: number; maximum?: number; note: string }

const HK_FALLBACK_LOT_SIZES: Record<string, number> = {
  '3968.HK': 500, '700.HK': 100, '9988.HK': 100, '3690.HK': 100, '1810.HK': 200,
  '9618.HK': 50, '9888.HK': 50, '1211.HK': 500, '941.HK': 500, '2318.HK': 500,
  '5.HK': 400, '3033.HK': 200, '7226.HK': 100, '2800.HK': 500,
};

function getHkFallbackLotSize(symbol: string): number | undefined {
  let key: string;
  try { key = normalizeSymbol(symbol, 'hk'); }
  catch { key = symbol.trim().toUpperCase(); }
  return Object.hasOwn(HK_FALLBACK_LOT_SIZES, key) ? HK_FALLBACK_LOT_SIZES[key] : undefined;
}

export async function getQuantityRule(userId: string, broker: Broker, symbol: string, market: TradingMarket): Promise<QuantityRule> {
  if (market === 'btc') {
    if (broker !== 'binance') throw new TradeError(400, 'Crypto orders require Binance');
    const account = await getBrokerAccount(userId, broker);
    if (!account?.isActive) throw new TradeError(409, 'Binance is not connected');
    try {
      const credentials = await ensureBinanceOAuth(userId, oauthCredentialsSchema.parse(JSON.parse(decrypt(account.encryptedCredentials))));
      const client = new BinanceMcpClient(credentials.mcpUrl, credentials.accessToken);
      const tool = findOrderTool(await client.listTools(), ['exchange_info', 'spot_exchange_info', 'get_exchange_info']);
      if (!tool) throw new Error('Exchange rules unavailable');
      const pair = symbol.toUpperCase().replace(/[-/]USD(T)?$/, 'USDT').replace(/^BTC$/, 'BTCUSDT');
      const payload = orderPayload(await client.callTool(tool.name, { symbol: pair }));
      const rows = z.array(z.object({ symbol: z.string(), status: z.string(), filters: z.array(z.record(z.unknown())) })).parse(payload.symbols);
      const row = rows.find(item => item.symbol === pair && item.status === 'TRADING');
      const lot = row?.filters.find(filter => filter.filterType === 'LOT_SIZE');
      if (!lot) throw new Error('LOT_SIZE unavailable');
      const positive = z.coerce.number().finite().positive();
      const step = positive.parse(lot.stepSize);
      return { step, minimum: positive.parse(lot.minQty), maximum: positive.parse(lot.maxQty), note: `Binance LOT_SIZE step ${step}` };
    } catch { throw new TradeError(409, 'Binance lot rules unavailable; reconnect before trading'); }
  }
  if (broker === 'binance') throw new TradeError(400, 'Binance orders require the btc market');
  if (market === 'a') return { step: 100, note: 'A-share quantities use 100-share lots' };
  if (market === 'us') return { step: 1, note: 'US equities require whole shares; fractional trading is not enabled' };
  const info = await getSecurityInfo(symbol, market).catch(() => null);
  const lotSize = info && Number.isSafeInteger(info.lotSize) && info.lotSize > 0
    ? info.lotSize
    : getHkFallbackLotSize(symbol);
  if (!lotSize) {
    throw new TradeError(409, 'HK board lot unavailable; cannot safely normalize quantity');
  }
  return { step: lotSize, note: `HK board lot: ${lotSize} shares` };
}

// Convert decimal/scientific notation to an exact ratio, avoiding floating-point
// division that can round 0.3 / 0.1 down to two steps or increase an order.
function ratio(value: number): [bigint, bigint] {
  const [mantissa, exponent = '0'] = String(value).toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const scale = fraction.length - Number(exponent);
  const digits = BigInt(whole + fraction);
  return scale >= 0 ? [digits, 10n ** BigInt(scale)] : [digits * 10n ** BigInt(-scale), 1n];
}

export function normalizeQuantity(requestedQuantity: number, rule: QuantityRule) {
  if (!Number.isFinite(requestedQuantity) || requestedQuantity <= 0 || requestedQuantity > Number.MAX_SAFE_INTEGER ||
      !Number.isFinite(rule.step) || rule.step <= 0) throw new TradeError(400, 'Invalid quantity or lot step');
  const [q, qScale] = ratio(requestedQuantity);
  const [s, sScale] = ratio(rule.step);
  const units = q * sScale / (qScale * s);
  const normalizedQuantity = Number(units * s) / Number(sScale);
  if (!Number.isFinite(normalizedQuantity) || normalizedQuantity < (rule.minimum ?? rule.step) ||
      (rule.maximum != null && normalizedQuantity > rule.maximum)) {
    throw new TradeError(400, 'Quantity is outside market lot limits');
  }
  return { normalizedQuantity, lotRuleNote: rule.note,
    adjustmentWarnings: normalizedQuantity === requestedQuantity ? [] : [`Quantity adjusted down from ${requestedQuantity} to ${normalizedQuantity}. ${rule.note}`] };
}
