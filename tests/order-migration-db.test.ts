import { randomUUID } from 'crypto';
import { query, queryOne, transaction } from '../src/db/postgres';
import { validateOrderSafetySchema } from '../src/db/migrations/validate-order-safety';
import { applyOrderMigration, describeOrderDb, orderMigrations } from './helpers/order-test-db';

jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

describeOrderDb('O15 legacy order migration', () => {
  it('retains every row and original reference and is stable on a second backfill', async () => {
    const owner = randomUUID();
    await query('INSERT INTO users(id,discord_user_id,discord_username) VALUES($1,$2,$3)',
      [owner,owner.slice(0,30),'legacy-test']);
    async function seed(broker: string, ref: string | null, link: string | null, role = 'entry',
      status = 'submitted', prior?: string) {
      let delivery = prior;
      if (!delivery) {
        const signal = await queryOne(`INSERT INTO signals(symbol,market,direction,confidence,reasoning,expires_at)
          VALUES('AAPL.US','us','long',80,'legacy',NOW()+INTERVAL '1 hour') RETURNING id`);
        delivery = (await queryOne(`INSERT INTO signal_deliveries(user_id,signal_id,risk_check_result,status)
          VALUES($1,$2,'{}','order_placed') RETURNING id`, [owner,signal.id])).id;
      }
      return queryOne(`INSERT INTO orders(delivery_id,user_id,broker,symbol,market,direction,quantity,status,
        broker_order_id,order_role,deep_link) VALUES($1,$2,$3,'AAPL.US','us','buy',1,$4,$5,$6,$7) RETURNING *`,
      [delivery,owner,broker,status,ref,role,link]);
    }
    const locals = [
      await seed('longbridge','LB-DEEPLINK-123','longbridge://trade/order?symbol=AAPL'),
      await seed('longbridge','LB-MANUAL-124',null),
      await seed('futu','DEEPLINK-125','futunn://trade/order?code=AAPL'),
      await seed('futu','MANUAL-126',null),
    ];
    const real = await seed('longbridge','7854123',null);
    const interrupted = await seed('longbridge',null,null,'entry','pending');
    const duplicated = await seed('longbridge','old1',null);
    const disputed = [
      duplicated, await seed('longbridge','old2',null,'entry','submitted',duplicated.deliveryId),
      await seed('longbridge','orphan',null,'exit'), await seed('futu','LB-MANUAL-545',null),
      await seed('longbridge',' LB-DEEPLINK-10 ',null), await seed('longbridge','missing-link','futunn://invalid'),
      await seed('legacy','unknown',null), await seed('futu',null,null),
    ];
    const before = await query('SELECT id FROM orders ORDER BY id');
    await applyOrderMigration('025_order_safety');
    await transaction(validateOrderSafetySchema);
    const get = (id: string) => queryOne('SELECT * FROM orders WHERE id=$1', [id]);
    const snapshot = async () => Promise.all([
      query('SELECT *,xmin::text AS change_id FROM orders ORDER BY id'),
      query('SELECT *,xmin::text AS change_id FROM signal_deliveries ORDER BY id'),
      query('SELECT *,xmin::text AS change_id FROM order_review_issues ORDER BY order_id, reason'),
    ]);
    const first = await snapshot();
    expect(await query('SELECT id FROM orders ORDER BY id')).toEqual(before);
    for (const old of locals) {
      const handoff = !!old.deepLink;
      expect(await get(old.id)).toMatchObject({ status: handoff ? 'handoff' : 'notify_only',
        notificationState: handoff ? null : 'unknown', localReference: old.brokerOrderId, brokerOrderId: null,
        executionMode: handoff ? 'B' : 'C', sendState: 'settled' });
      expect(await queryOne('SELECT status FROM signal_deliveries WHERE id=$1',[old.deliveryId]))
        .toEqual({ status: handoff ? 'handoff' : 'notify_only' });
    }
    expect(await get(real.id)).toMatchObject({ status: 'submitted', executionMode: 'A', brokerOrderId: '7854123' });
    expect(await get(interrupted.id)).toMatchObject({ status: 'reconciliation', sendState: 'unknown' });
    for (const old of disputed) {
      expect(await get(old.id)).toMatchObject({ status: 'reconciliation', reviewRequired: true, sendState: 'unknown' });
      expect(await queryOne('SELECT previous_reference FROM order_review_issues WHERE order_id=$1',[old.id]))
        .toEqual({ previousReference: old.brokerOrderId });
    }
    await applyOrderMigration('025_order_safety');
    expect(await snapshot()).toEqual(first);
    await expect(transaction(async client => {
      await client.query('DROP INDEX orders_single_entry');
      await client.query('CREATE INDEX orders_single_entry ON orders(delivery_id)');
      await validateOrderSafetySchema(client);
    })).rejects.toThrow('orders_single_entry');
    await transaction(validateOrderSafetySchema);
  });
}, orderMigrations.slice(0,-1));
