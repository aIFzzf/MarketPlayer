import { SignalDelivery } from '../../models/signal';
import {
  getDelivery,
  getSignal,
} from '../../db/queries';
import { logger } from '../../utils/logger';
import { confirmDeliveryOrder, ignoreDelivery, abandonDelivery, TradeError } from '../../services/trading/orders';

// ==================== Result Types ====================

export type ConfirmOrderResult =
  | { kind: 'queued';       orderToken: string }
  | { kind: 'not_found' }
  | { kind: 'wrong_status'; currentStatus: string }
  | { kind: 'token_mismatch' };

export type IgnoreDeliveryResult =
  | { kind: 'ok' }
  | { kind: 'not_found' };

export type AbandonDeliveryResult =
  | { kind: 'ok' }
  | { kind: 'not_found' };

export type AdjustAndConfirmResult =
  | { kind: 'queued';           orderToken: string }
  | { kind: 'validation_error'; message: string }
  | { kind: 'not_found' }
  | { kind: 'wrong_status';     currentStatus: string }
  | { kind: 'token_mismatch' };

export interface CopyTradePayload {
  symbol: string;
  market: string;
  direction: string;
  suggestedPositionPct: number;
  reasoning: string;
}

export type CopyTradeResult =
  | { kind: 'ok';    payload: CopyTradePayload }
  | { kind: 'not_found' };

// ==================== Step Functions ====================

/**
 * Confirms a delivery and enqueues a place-order job.
 *
 * Maps directly to the business logic that was previously inside
 * `confirmOrder()` in `bot.ts`, stripped of all Discord interaction calls.
 */
export async function stepConfirmOrder(
  deliveryId: string,
  inputOrderToken: string,
  overrideWarning: boolean,
): Promise<ConfirmOrderResult> {
  try {
    const delivery: SignalDelivery | null = await getDelivery(deliveryId);
    if (!delivery) {
      return { kind: 'not_found' };
    }

    const { orderQueue } = await import('../../queues/order-queue');
    const claimed = await confirmDeliveryOrder(delivery.userId, deliveryId, { overrideWarning }, {
      orderToken: inputOrderToken,
      enqueue: async current => {
        await orderQueue.add('place-order', { deliveryId, orderToken: current.orderToken }, { jobId: current.orderToken });
      },
    });
    const orderToken = claimed.orderToken;

    return { kind: 'queued', orderToken };
  } catch (error: unknown) {
    if (error instanceof TradeError) {
      if (error.status === 404) return { kind: 'not_found' };
      if (error.message === 'Order token mismatch') return { kind: 'token_mismatch' };
      return { kind: 'wrong_status', currentStatus: error.message };
    }
    logger.error(`stepConfirmOrder failed for deliveryId=${deliveryId}:`, error);
    throw error;
  }
}

/**
 * Marks a delivery as ignored (user chose not to act on the signal).
 */
export async function stepIgnoreDelivery(
  deliveryId: string,
): Promise<IgnoreDeliveryResult> {
  try {
    const delivery: SignalDelivery | null = await getDelivery(deliveryId);
    if (!delivery) {
      return { kind: 'not_found' };
    }

    await ignoreDelivery(delivery.userId, deliveryId);
    return { kind: 'ok' };
  } catch (error: unknown) {
    logger.error(`stepIgnoreDelivery failed for deliveryId=${deliveryId}:`, error);
    throw error;
  }
}

/**
 * Marks a delivery as abandoned (user explicitly gave up on the trade after
 * a warning).  Semantically distinct from ignore; both write 'ignored' status
 * for now but the separation keeps callers decoupled from DB representation.
 */
export async function stepAbandonDelivery(
  deliveryId: string,
): Promise<AbandonDeliveryResult> {
  try {
    const delivery: SignalDelivery | null = await getDelivery(deliveryId);
    if (!delivery) {
      return { kind: 'not_found' };
    }

    await abandonDelivery(delivery.userId, deliveryId);
    return { kind: 'ok' };
  } catch (error: unknown) {
    logger.error(`stepAbandonDelivery failed for deliveryId=${deliveryId}:`, error);
    throw error;
  }
}

/**
 * Validates and applies a position-pct override, then confirms the order.
 *
 * The `positionPctInput` is typed as `unknown` because it may arrive from
 * a Modal text field (string) or an API body (number); this function
 * normalises both.
 */
export async function stepAdjustAndConfirm(
  deliveryId: string,
  orderToken: string,
  positionPctInput: unknown,
): Promise<AdjustAndConfirmResult> {
  const positionPct = typeof positionPctInput === 'string' || typeof positionPctInput === 'number'
    ? Number(positionPctInput) : NaN;

  if (!Number.isFinite(positionPct) || positionPct <= 0 || positionPct > 100) {
    return { kind: 'validation_error', message: '请输入大于 0 且不超过 100 的数字' };
  }

  try {
    const delivery: SignalDelivery | null = await getDelivery(deliveryId);
    if (!delivery) {
      return { kind: 'not_found' };
    }

    const { orderQueue } = await import('../../queues/order-queue');
    const claimed = await confirmDeliveryOrder(delivery.userId, deliveryId, { positionPct }, {
      orderToken,
      enqueue: async current => {
        await orderQueue.add('place-order', { deliveryId, orderToken: current.orderToken }, { jobId: current.orderToken });
      },
    });
    return { kind: 'queued', orderToken: claimed.orderToken };
  } catch (error: unknown) {
    if (error instanceof TradeError) {
      if (error.status === 404) return { kind: 'not_found' };
      if (error.message === 'Order token mismatch') return { kind: 'token_mismatch' };
      if (error.status === 400) return { kind: 'validation_error', message: error.message };
      return { kind: 'wrong_status', currentStatus: error.message };
    }
    logger.error(`stepAdjustAndConfirm failed for deliveryId=${deliveryId}:`, error);
    throw error;
  }
}

/**
 * Retrieves the copy-trade payload for a delivery so the caller can format
 * and present it without needing to know about the DB schema.
 */
export async function stepGetCopyTradeInfo(
  deliveryId: string,
): Promise<CopyTradeResult> {
  try {
    const delivery: SignalDelivery | null = await getDelivery(deliveryId);
    if (!delivery) {
      return { kind: 'not_found' };
    }

    const signal = await getSignal(delivery.signalId);
    if (!signal) {
      return { kind: 'not_found' };
    }

    return {
      kind: 'ok',
      payload: {
        symbol: signal.symbol,
        market: signal.market,
        direction: signal.direction,
        suggestedPositionPct: signal.suggestedPositionPct,
        reasoning: signal.reasoning,
      },
    };
  } catch (error: unknown) {
    logger.error(`stepGetCopyTradeInfo failed for deliveryId=${deliveryId}:`, error);
    throw error;
  }
}
