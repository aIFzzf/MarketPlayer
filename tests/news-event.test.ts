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
it('strips guillemet-wrapped Chinese publisher tails in newsIdentity', () => {
  const base = newsIdentity({
    market: 'hk',
    symbols: [],
    title: '美国对北京芯片的限制令香港股市下跌',
    publishedAt: new Date('2026-12-28T05:00:07Z'),
  });
  const withTail = newsIdentity({
    market: 'hk',
    symbols: [],
    title: '美国对北京芯片的限制令香港股市下跌 - 《南华早报》',
    publishedAt: new Date('2026-12-28T05:00:07Z'),
  });
  expect(base).not.toBeNull();
  expect(withTail).toEqual(base);
});
