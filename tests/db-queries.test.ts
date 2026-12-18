import { query, queryOne } from '../src/db/postgres';
import {
  createOrder, createSignal, updateOrder, updateOrderStatus, updateSignal, getActiveSignalForSymbol,
  createPositionProtection, getPositionProtection, getPositionProtectionByEntryOrder,
  getPositionProtections, updatePositionProtection, deletePositionProtection, createNewsItem,
} from '../src/db/queries';

jest.mock('../src/db/postgres', () => ({ query: jest.fn(), queryOne: jest.fn() }));

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(queryOne).mockResolvedValue({ id: 'created-id' });
});

describe('M1 persistence', () => {
  it('keeps legacy order creation defaults and persists explicit protection metadata', async () => {
    await createOrder({ symbol: 'AAPL', quantity: 10 });
    expect(jest.mocked(queryOne).mock.calls[0][1]?.slice(9)).toEqual([
      'entry', undefined, undefined, 'MO', 'Day', undefined, undefined, 0, undefined,
    ]);
    await createOrder({
      orderRole: 'stop_loss', parentOrderId: 'parent', ocoGroupId: 'oco',
      orderType: 'MIT', timeInForce: 'GTC', triggerPrice: 90, limitPrice: 89,
      filledQuantity: 2, deepLink: 'https://broker.example/order',
    });
    expect(jest.mocked(queryOne).mock.calls[1][1]?.slice(9)).toEqual([
      'stop_loss', 'parent', 'oco', 'MIT', 'GTC', 90, 89, 2, 'https://broker.example/order',
    ]);
  });

  it('persists signal percentages and permits clearing them without writing undefined fields', async () => {
    await createSignal({ stopLossPct: 5, takeProfitPct: 10, trailingStopPct: 2 });
    expect(jest.mocked(queryOne).mock.calls[0][1]?.slice(8)).toEqual([5, 10, 2, null]);
    await updateSignal('signal', { stopLossPct: null, takeProfitPct: undefined, trailingStopPct: 0 });
    expect(query).toHaveBeenCalledWith(
      'UPDATE signals SET stop_loss_pct = $1, trailing_stop_pct = $2 WHERE id = $3',
      [null, 0, 'signal'],
    );
  });

  it('updates new order fields via both update helpers, preserving zero and null', async () => {
    await updateOrderStatus('order', 'partial_filled', { filledQuantity: 0, triggerPrice: null });
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('trigger_price = $2, filled_quantity = $3'),
      ['partial_filled', null, 0, 'order'],
    );
    await updateOrder('order', { deepLink: null });
    expect(query).toHaveBeenLastCalledWith(
      'UPDATE orders SET deep_link = $1, updated_at = NOW() WHERE id = $2', [null, 'order'],
    );
    jest.mocked(query).mockClear();
    await updateOrder('order', {});
    expect(query).not.toHaveBeenCalled();
  });

  it('creates pending protections and exposes reads by ID, entry order and user/status', async () => {
    await createPositionProtection({
      userId: 'user', entryOrderId: 'entry', symbol: 'AAPL', market: 'us', direction: 'long', quantity: 10,
    });
    expect(jest.mocked(queryOne).mock.calls[0][1]?.at(-1)).toBe('pending_entry');
    expect(jest.mocked(queryOne).mock.calls[0][0]).toContain('COALESCE($14::uuid, gen_random_uuid())');
    await getPositionProtection('protection');
    expect(queryOne).toHaveBeenLastCalledWith('SELECT * FROM position_protections WHERE id = $1', ['protection']);
    await getPositionProtectionByEntryOrder('entry');
    expect(queryOne).toHaveBeenLastCalledWith('SELECT * FROM position_protections WHERE entry_order_id = $1', ['entry']);
    await getPositionProtections('user', 'active');
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('AND status = $2'), ['user', 'active']);
    await getPositionProtections('user');
    expect(jest.mocked(query).mock.calls.at(-1)?.[1]).toEqual(['user']);
  });

  it('updates protection state and clears linked orders without changing immutable ownership', async () => {
    await updatePositionProtection('protection', { status: 'completed', stopLossOrderId: null, userId: 'ignored' });
    expect(query).toHaveBeenLastCalledWith(
      'UPDATE position_protections SET stop_loss_order_id = $1, status = $2, updated_at = NOW() WHERE id = $3',
      [null, 'completed', 'protection'],
    );
    await deletePositionProtection('protection');
    expect(query).toHaveBeenLastCalledWith('DELETE FROM position_protections WHERE id = $1', ['protection']);
  });
});


it('deduplicates only active and unexpired signals', async () => {
  await getActiveSignalForSymbol('AAPL', 'us');
  expect(queryOne).toHaveBeenCalledWith(expect.stringMatching(/expires_at > NOW\(\)[\s\S]*status IN \('generated', 'sent'\)/), ['AAPL', 'us']);
});

it('guards createNewsItem against same-source duplicate event revisions while keeping cross-source timelines', async () => {
  const publishedAt = new Date('2026-12-17T12:00:00Z');
  await createNewsItem({
    source: 'wsj',
    externalId: 'https://www.wsj.com/articles/example?mod=rss_markets_main',
    title: 'Apple earnings rise 10%',
    url: 'https://www.wsj.com/articles/example?utm_source=rss&mod=rss_markets_main',
    market: 'us',
    symbols: ['AAPL'],
    triggerType: 'news',
    publishedAt,
  });

  const [sql, params] = jest.mocked(queryOne).mock.calls[0];
  expect(sql).toContain('existing.source = $1::varchar');
  expect(sql).toContain('existing.url = $5::text');
  expect(sql).toContain("existing.created_at >= NOW() - INTERVAL '24 hours'");
  expect(sql).toContain('existing.event_key = $10::text');
  expect(sql).toContain('existing.title = $3::text');
  expect(sql).toContain('r.revision = $11::text');
  expect(sql).toContain('ON CONFLICT (source, external_id) DO NOTHING');
  expect(params?.[0]).toBe('wsj');
  expect(params?.[1]).toBe('https://www.wsj.com/articles/example');
  expect(params?.[4]).toBe('https://www.wsj.com/articles/example');
  expect(params?.[9]).toMatch(/^[a-f0-9]{64}$/);
  expect(params?.[10]).toMatch(/^[a-f0-9]{64}$/);
});

it('preserves non-URL externalId such as wscn:<id> while canonicalizing URL field in createNewsItem', async () => {
  const publishedAt = new Date('2026-12-18T13:00:32Z');
  await createNewsItem({
    source: 'wallstreetcn',
    externalId: 'wscn:3217665',
    title: '夜盘期货开盘，聚丙烯、聚乙烯跌近2%',
    url: 'https://wallstreetcn.com/livenews/3217665?utm_source=app',
    market: 'macro',
    symbols: [],
    triggerType: 'news',
    publishedAt,
  });

  const [sql, params] = jest.mocked(queryOne).mock.calls[0];
  expect(sql).toContain('existing.title = $3::text');
  expect(params?.[1]).toBe('wscn:3217665');
  expect(params?.[4]).toBe('https://wallstreetcn.com/livenews/3217665');
});
