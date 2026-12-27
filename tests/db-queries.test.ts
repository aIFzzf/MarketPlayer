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
    externalId: 'https://www.wsj.com/articles/example',
    title: 'Apple earnings rise 10%',
    url: 'https://www.wsj.com/articles/example',
    market: 'us',
    symbols: ['AAPL'],
    triggerType: 'news',
    publishedAt,
  });

  const [sql, params] = jest.mocked(queryOne).mock.calls[0];
  expect(sql).toContain('WITH dedup_lock AS MATERIALIZED');
  expect(sql).toContain('pg_advisory_xact_lock(hashtext($12::text))');
  expect(sql).toContain('dedup_lock.token = 1');
  expect(sql).toContain('existing.source = $1::varchar');
  expect(sql).toContain('existing.url = $5::text');
  expect(sql).toContain('existing.event_key = $10::text');
  expect(sql).toContain('existing.title = $3::text');
  expect(sql).toContain('r.revision = $11::text');
  expect(sql).toContain('existing.url = $5::text');
  expect(sql).toContain("INTERVAL '24 hours'");
  expect(sql).toContain('ON CONFLICT (source, external_id) DO NOTHING');
  expect(params?.[0]).toBe('wsj');
  expect(params?.[9]).toMatch(/^[a-f0-9]{64}$/);
  expect(params?.[10]).toMatch(/^[a-f0-9]{64}$/);
  expect(params?.[11]).toBe('wsj|apple earnings rise 10%');
});

it('canonicalizes news URLs and shares the same advisory lock key across symbol-enriched duplicates', async () => {
  const publishedAt = new Date('2026-12-18T07:52:50Z');
  await createNewsItem({
    source: 'eastmoney',
    externalId: '4e119aa222fc38be164bef3f30aa8751121b668ac3ef21c24708a69e910d0870',
    title: '12月18日涨停复盘：57只股涨停 国光电器9天5板',
    url: 'https://finance.eastmoney.com/a/202612183959010779.html?utm_source=feed',
    market: 'a',
    symbols: undefined,
    triggerType: 'news',
    publishedAt,
  });
  await createNewsItem({
    source: 'eastmoney',
    externalId: '4c56e5fd595c4e2abecb63822573ab76185e12d7701918c467568d79c88f54ad',
    title: '12月18日涨停复盘：57只股涨停 国光电器9天5板',
    url: 'https://finance.eastmoney.com/a/202612183959010779.html',
    market: 'a',
    symbols: ['002045'],
    triggerType: 'news',
    publishedAt,
  });

  const firstParams = jest.mocked(queryOne).mock.calls[0][1];
  const secondParams = jest.mocked(queryOne).mock.calls[1][1];
  expect(firstParams?.[4]).toBe('https://finance.eastmoney.com/a/202612183959010779.html');
  expect(secondParams?.[4]).toBe('https://finance.eastmoney.com/a/202612183959010779.html');
  expect(firstParams?.[9]).not.toBe(secondParams?.[9]);
  expect(firstParams?.[11]).toBe(secondParams?.[11]);
});

it('canonicalizes tracking params and still guards same-source URL/title duplicates when event_key is null', async () => {
  await createNewsItem({
    source: 'eastmoney',
    externalId: 'https://finance.eastmoney.com/a/202612173958254765.html?utm_source=rss&oc=5',
    title: '东方财富财经早餐',
    url: 'https://finance.eastmoney.com/a/202612173958254765.html?utm_source=rss&oc=5',
    market: 'a',
    triggerType: 'news',
  });

  const [sql, params] = jest.mocked(queryOne).mock.calls[0];
  expect(params?.[1]).toBe('https://finance.eastmoney.com/a/202612173958254765.html');
  expect(params?.[4]).toBe('https://finance.eastmoney.com/a/202612173958254765.html');
  expect(params?.[9]).toBeNull();
  expect(sql).toContain('WHERE NOT EXISTS');
  expect(sql).toContain('existing.url = $5::text');
  expect(sql).toContain("existing.created_at >= NOW() - INTERVAL '24 hours'");
});

it('deduplicates identical canonical URLs across distinct sources while preserving cross-source distinct-URL timelines', async () => {
  await createNewsItem({
    source: 'yahoo_finance_btc',
    externalId: 'https://finance.yahoo.com/markets/article/example-1.html?guccounter=1',
    title: 'Example cross-feed story',
    url: 'https://finance.yahoo.com/markets/article/example-1.html?guccounter=1',
    market: 'btc',
    symbols: ['BTC'],
    triggerType: 'news',
    publishedAt: new Date('2026-12-27T14:03:00Z'),
  });
  await createNewsItem({
    source: 'yahoo_finance_us',
    externalId: 'https://finance.yahoo.com/markets/article/example-1.html',
    title: 'Example cross-feed story',
    url: 'https://finance.yahoo.com/markets/article/example-1.html',
    market: 'us',
    symbols: ['AAPL'],
    triggerType: 'news',
    publishedAt: new Date('2026-12-27T14:04:00Z'),
  });

  const [sql, firstParams] = jest.mocked(queryOne).mock.calls[0];
  const secondParams = jest.mocked(queryOne).mock.calls[1][1];
  expect(firstParams?.[4]).toBe('https://finance.yahoo.com/markets/article/example-1.html');
  expect(secondParams?.[4]).toBe('https://finance.yahoo.com/markets/article/example-1.html');
  expect(sql).toContain('pg_advisory_xact_lock(1, hashtext($5::text))');
  expect(sql).toMatch(
    /\(\s*\(\$5::text IS NOT NULL AND existing\.url = \$5::text\)\s*OR\s*\(\s*existing\.source = \$1::varchar/,
  );
});

it('normalizes whitespace-only url and externalId to undefined so blank values never cross-deduplicate', async () => {
  await createNewsItem({
    source: 'eastmoney',
    externalId: '   ',
    title: 'Empty URL item',
    url: '   ',
    market: 'a',
    triggerType: 'news',
  });

  const params = jest.mocked(queryOne).mock.calls[0][1];
  expect(params?.[1]).toBeUndefined();
  expect(params?.[4]).toBeUndefined();
});
