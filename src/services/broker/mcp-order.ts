import { z } from 'zod';
import type { BrokerAdapter, BrokerOrderResult } from './types';
import { logger } from '../../utils/logger';

/** Reconciliation failures must never turn an accepted submission into a retry. */
export async function reconcileMcpOrder(adapter: Pick<BrokerAdapter, 'invalidatePositionCache' | 'getAccountSnapshot'>,
  userId: string, result: BrokerOrderResult, readOrder?: () => Promise<BrokerOrderResult>): Promise<BrokerOrderResult> {
  await Promise.resolve().then(() => adapter.invalidatePositionCache(userId))
    .catch(error => logger.warn('MCP order cache invalidation deferred', error));
  const [position, detail] = await Promise.allSettled([
    Promise.resolve().then(() => adapter.getAccountSnapshot(userId, true)),
    Promise.resolve().then(() => readOrder?.()),
  ]);
  if (position.status === 'rejected') logger.warn('MCP position reconciliation deferred', position.reason);
  if (detail.status === 'rejected') logger.warn('MCP order reconciliation deferred', detail.reason);
  if (detail.status === 'fulfilled' && detail.value?.brokerOrderId === result.brokerOrderId) {
    return { ...result, ...detail.value };
  }
  return result;
}

/** Unwrap the REST/SDK envelopes returned by broker MCP tools. */
export function orderPayload(value: unknown): Record<string, unknown> {
  for (let depth = 0; depth < 5; depth++) {
    if (Array.isArray(value) && value.length === 1) value = value[0];
    const item = z.record(z.unknown()).parse(value);
    const code = item.ret_code ?? item.code;
    if (code != null && ![0, '0', '000000', 200, '200'].includes(code as string | number)) {
      throw new Error('Broker rejected order');
    }
    const next = item.data ?? item.d ?? item.result;
    if (next == null) return item;
    value = next;
  }
  throw new Error('Invalid broker order response');
}

export function mcpOrderResult(value: unknown): BrokerOrderResult {
  const item = orderPayload(value);
  const brokerOrderId = z.union([z.string().min(1), z.number().int().safe().nonnegative()])
    .transform(String).parse(item.orderId ?? item.order_id);
  const status = String(item.status ?? item.order_status ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const orderStatus = ['FILLED', 'FILLEDALL', '11'].includes(status) ? 'filled'
    : ['PARTIALLYFILLED', 'FILLEDPART', 'CANCELLEDPART', '10', '12'].includes(status) ? 'partial_filled'
    : ['CANCELED', 'CANCELLED', 'CANCELLEDALL', 'EXPIRED', 'DELETED', '13', '23'].includes(status) ? 'cancelled'
    : ['REJECTED', 'FAILED', 'SUBMITFAILED', 'DISABLED', 'UNKNOWN', '0', '4', '21', '22'].includes(status) ? 'failed' : 'submitted';
  const numeric = z.coerce.number().finite().nonnegative();
  const qty = item.executedQty ?? item.dealt_qty;
  const executedQty = qty == null ? undefined : numeric.parse(qty);
  const price = item.avgPrice ?? item.dealt_avg_price;
  const quote = item.cummulativeQuoteQty;
  const executedPrice = price == null ? (quote != null && executedQty
    ? numeric.parse(quote) / executedQty : undefined) : numeric.parse(price);
  return { success: orderStatus !== 'failed', mode: 'A', brokerOrderId, orderStatus,
    executedQty, executedPrice: executedPrice || undefined,
    ...(orderStatus === 'failed' ? { failureType: 'system_error', failureMessage: 'Broker rejected order' } : {}) };
}

export function mcpOrderFailure(broker: string): BrokerOrderResult {
  return { success: false, mode: 'A', failureType: 'system_error',
    failureMessage: `${broker} order failed; reconcile broker order history before retrying` };
}

export const normalizedToolName = (name: string): string => name.replace(/([a-z])([A-Z])/g, '$1_$2')
  .toLowerCase().replace(/^(binance|futu)[_-]/, '').replace(/[^a-z0-9]/g, '');

export function findOrderTool<T extends { name: string }>(tools: T[], aliases: string[]): T | undefined {
  const names = aliases.map(normalizedToolName);
  return tools.find(tool => names.includes(normalizedToolName(tool.name)));
}
