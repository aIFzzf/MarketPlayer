import { newsIdentity } from '../src/services/news/event';

const item = { market: 'us' as const, symbols: ['AAPL'], title: 'Apple earnings rise 10%',
  publishedAt: new Date('2026-12-12T01:00:00Z') };
it('groups equivalent headlines and distinguishes revised figures', () => {
  const initial = newsIdentity(item)!;
  expect(newsIdentity({ ...item, title: 'BREAKING: Apple earnings  rise 10% - Reuters', source: 'wire' })).toEqual(initial);
  const update = newsIdentity({ ...item, title: 'Apple earnings rise 12%' })!;
  expect(update.key).toBe(initial.key);
  expect(update.revision).not.toBe(initial.revision);
});
it.each([{ market: 'hk' as const }, { symbols: ['MSFT'] }, { title: 'Apple earnings fall 10%' },
  { publishedAt: new Date('2026-12-13T01:00:00Z') }])('separates different events %j', patch => {
  expect(newsIdentity({ ...item, ...patch })?.key).not.toEqual(newsIdentity(item)?.key);
});
it('leaves ambiguous short titles ungrouped', () => {
  expect(newsIdentity({ ...item, title: '快讯' })).toBeNull();
});
it('collapses CJK punctuation/spacing variants and distinguishes revised RMB amounts', () => {
  const base = { market: 'a' as const, symbols: [], publishedAt: new Date('2026-12-17T10:05:00Z') };
  const first = newsIdentity({ ...base, title: '涉“幽灵外卖”，快手平台被罚没4.17亿元' })!;
  const variant = newsIdentity({ ...base, title: '涉“幽灵外卖” 快手平台被罚没4.17亿元' })!;
  const revised = newsIdentity({ ...base, title: '涉“幽灵外卖”，快手平台被罚没5.20亿元' })!;
  expect(variant).toEqual(first);
  expect(revised.key).toBe(first.key);
  expect(revised.revision).not.toBe(first.revision);
});
