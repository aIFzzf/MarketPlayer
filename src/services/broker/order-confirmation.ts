import type { OrderPreview } from '../trading/order-preview';

export interface McpExecutionConfirmation {
  confirmed: true;
  preview: OrderPreview;
}

// Only previews consumed by the trading service acquire execution authority.
// Copies, client-supplied codes and caller-created objects have no authority.
const verified = new WeakMap<OrderPreview, { userId: string; terms: OrderPreview }>();

export function authorizeMcpOrderPreview(userId: string, preview: OrderPreview): void {
  verified.set(preview, { userId, terms: structuredClone(preview) });
}

export function consumeMcpOrderConfirmation(userId: string | undefined,
  terms: Pick<OrderPreview, 'broker' | 'symbol' | 'direction' | 'normalizedQuantity' | 'price'>,
  confirmation?: McpExecutionConfirmation): OrderPreview {
  const preview = confirmation?.preview;
  const authority = preview && verified.get(preview);
  if (confirmation?.confirmed !== true || !preview || !authority || authority.userId !== userId
    || Date.parse(authority.terms.expiresAt) <= Date.now()
    || JSON.stringify(preview) !== JSON.stringify(authority.terms)
    || (Object.keys(terms) as (keyof typeof terms)[]).some(key => terms[key] !== authority.terms[key])) {
    throw new Error('Explicit confirmation and a valid single-use order preview are required');
  }
  // Consume before network I/O, including ambiguous failures. Never retry execution.
  verified.delete(preview);
  return authority.terms;
}
