import { queryOne, transaction, withSessionLock } from '../../src/db/postgres';
import { createOrder, getOrder } from '../../src/db/queries';
import type { Order } from '../../src/models/order';

// Route/domain tests stub the persistence boundary. Constraints, transaction
// rollback and races are exercised against PostgreSQL in the *-db suites.
export function mockOrderStorage(clientQuery = jest.fn()) {
  jest.mocked(withSessionLock).mockImplementation(async (_key, run) => run());
  const fallback = jest.mocked(queryOne).getMockImplementation();
  const client = { query: clientQuery };
  clientQuery.mockImplementation(async (sql: string) => ({
    rowCount: 1,
    rows: sql.includes('SUM(reserved_cash)') ? [{ cash: '0', units: '0', mismatch: false }] : [],
  }));
  jest.mocked(transaction).mockImplementation(async op => op(client as never));
  jest.mocked(queryOne).mockImplementation(async (sql, params = [], connection) => {
    if (sql.includes('clock_timestamp() AS started_at')) return { startedAt: new Date() };
    if (sql.includes("UPDATE orders SET send_state='sending'") || sql.includes('filled_quantity=GREATEST')) {
      const prior: Order = await jest.mocked(createOrder).mock.results.at(-1)?.value ?? await getOrder(params[0]);
      if (sql.includes("send_state='sending'")) {
        return { ...prior, sendState: 'sending', version: 1, status: 'pending' };
      }
      return { ...prior, status: params[2], version: params[1] + 1, filledQuantity: params[3],
        executedPrice: params[4], brokerOrderId: params[5] ?? prior.brokerOrderId,
        executionMode: params[6] ?? prior.executionMode, deepLink: params[7], localReference: params[8],
        failureType: params[9], failureMessage: params[10], sendState: params[11], notificationState: params[12] };
    }
    if (sql.includes('UPDATE signal_deliveries SET status=$2')) {
      return { id: params[0], status: params[1], userId: params[2] };
    }
    return fallback ? fallback(sql, params, connection) : null;
  });
  return client;
}

export function orderWrites() {
  return jest.mocked(queryOne).mock.calls.filter(([sql]) => sql.includes('filled_quantity=GREATEST'))
    .map(([, p]) => ({ id: p![0], version: p![1], status: p![2], filledQuantity: p![3], brokerOrderId: p![5],
      mode: p![6], deepLink: p![7], failureMessage: p![10], sendState: p![11] }));
}

export function expectDeliveryWrite(id: string, status: string) {
  expect(queryOne).toHaveBeenCalledWith(expect.stringContaining('UPDATE signal_deliveries SET status=$2'),
    [id, status, expect.any(String)], expect.objectContaining({ query: expect.any(Function) }));
}
