import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';
import axios from 'axios';
import { redisClient } from '../src/db/redis';
import { queryOne } from '../src/db/postgres';
import { getUserByEmail, upsertUserByEmail } from '../src/db/queries';
import { isChineseText, translateToChinese, translateNewsItemsToChinese } from '../src/services/news/translator';
import { runUSStockFetch } from '../src/services/scheduler/news-fetcher';
import { newsService } from '../src/services/news/adapters/service';
import { enqueueNewsItem } from '../src/queues/news-queue';

jest.mock('axios');
jest.mock('../src/db/redis', () => ({ redisClient: { get: jest.fn(), set: jest.fn() } }));
jest.mock('../src/db/postgres', () => ({ queryOne: jest.fn() }));
jest.mock('../src/config', () => ({ config: { NEWS_MAX_AGE_HOURS: 48, NEWS_SYMBOLS_US: ['AAPL'], ENABLE_AI_SIGNAL: false } }));
jest.mock('../src/services/news/adapters/service', () => ({ newsService: { fetchNews: jest.fn() } }));
jest.mock('../src/services/news/filter', () => ({ preFilter: jest.fn(), markAsProcessed: jest.fn() }));
jest.mock('../src/queues/news-queue', () => ({ enqueueNewsItem: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), debug: jest.fn(), error: jest.fn() } }));

const cache = new Map<string, string>();
beforeEach(() => {
  jest.resetAllMocks();
  cache.clear();
  jest.mocked(redisClient.get).mockImplementation(async (...args: unknown[]) => cache.get(String(args[0])) ?? null);
  jest.mocked(redisClient.set).mockImplementation(async (...args: unknown[]) => {
    cache.set(String(args[0]), String(args[1]));
    return 'OK';
  });
  jest.mocked(axios.get).mockResolvedValue({ data: [[['苹果股价', 'Apple shares'], ['上涨', 'rise']]] });
});

it.each(['', '  \n', '中国股市上涨', '中abc', '中abcd', `中文新闻 ${'long English title '.repeat(10)}`, '𠀀abc'])(
  'leaves blank or sufficiently Chinese text unchanged: %s', async text => {
    expect(await translateToChinese(text)).toBe(text);
    expect(axios.get).not.toHaveBeenCalled();
    expect(redisClient.get).not.toHaveBeenCalled();
  });

it('leaves blank, sufficiently Chinese text, or bare ticker symbols unchanged without calling Google Translate: %s', async () => {
  for (const ticker of ['BKBG.D', 'JPMm.BA', 'SKCSy.F', 'AAPL.US', '0700.HK', 'BTC-USD', '^GSPC']) {
    expect(await translateToChinese(ticker)).toBe(ticker);
  }
  expect(axios.get).not.toHaveBeenCalled();
  expect(redisClient.get).not.toHaveBeenCalled();
});

it('uses the exact 20 percent/four Han character thresholds', () => {
  expect(isChineseText('中abcd')).toBe(true);
  expect(isChineseText('中abcde')).toBe(false);
  expect(isChineseText('中文新' + 'a'.repeat(20))).toBe(false);
  expect(isChineseText('中文新闻' + 'a'.repeat(100))).toBe(true);
});

it('joins translation segments and caches by SHA256 for seven days', async () => {
  const text = 'Apple shares rise & profit?';
  const key = `news:zh:${createHash('sha256').update(text).digest('hex')}`;
  expect(await translateToChinese(text)).toBe('苹果股价上涨');
  expect(axios.get).toHaveBeenCalledWith('https://translate.googleapis.com/translate_a/single', {
    params: { client: 'gtx', sl: 'auto', tl: 'zh-CN', dt: 't', q: text }, timeout: 3000,
  });
  expect(redisClient.set).toHaveBeenCalledWith(key, '苹果股价上涨', { EX: 604800 });
  expect(await translateToChinese(text)).toBe('苹果股价上涨');
  expect(axios.get).toHaveBeenCalledTimes(1);
});

it('coalesces concurrent identical requests', async () => {
  expect(await Promise.all(Array.from({ length: 12 }, () => translateToChinese('Same title'))))
    .toEqual(Array(12).fill('苹果股价上涨'));
  expect(axios.get).toHaveBeenCalledTimes(1);
});

it('limits concurrent HTTP calls globally across batches and individual requests', async () => {
  let active = 0, peak = 0;
  jest.mocked(axios.get).mockImplementation(async (_url, options) => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    const q = (options?.params as { q?: string } | undefined)?.q ?? '';
    return { data: [[[`译文 ${q}`]]] };
  });
  const items = Array.from({ length: 15 }, (_, i) => ({ title: `Headline ${i}`, id: i }));
  const [first, second] = await Promise.all([
    translateNewsItemsToChinese(items), translateNewsItemsToChinese(items.map(item => ({ ...item, title: item.title + 'b' }))),
    ...Array.from({ length: 8 }, (_, i) => translateToChinese(`Other ${i}`)),
  ]);
  expect(peak).toBe(4);
  expect(first.map(item => item.title)).toEqual(items.map(item => `译文 ${item.title}`));
  expect(second.map(item => item.id)).toEqual(items.map(item => item.id));
});

it('falls back on timeouts and retries instead of caching failures', async () => {
  jest.mocked(axios.get).mockRejectedValueOnce(new Error('timeout'));
  expect(await translateToChinese('Original')).toBe('Original');
  expect(redisClient.set).not.toHaveBeenCalled();
  expect(await translateToChinese('Original')).toBe('苹果股价上涨');
  expect(axios.get).toHaveBeenCalledTimes(2);
});

it.each([null, {}, [], [[]], [[null]], [[['']]], [[[42]]], [[['部分'], [null]]]].map(data => [data]))(
  'falls back on malformed/empty translation data %j', async data => {
    jest.mocked(axios.get).mockResolvedValue({ data });
    expect(await translateToChinese('Original')).toBe('Original');
    expect(redisClient.set).not.toHaveBeenCalled();
  });

it('keeps successful translations when cache reads/writes fail', async () => {
  jest.mocked(redisClient.get).mockRejectedValue(new Error('Redis offline'));
  jest.mocked(redisClient.set).mockRejectedValue(new Error('Redis offline'));
  expect(await translateToChinese('Original')).toBe('苹果股价上涨');
});

it('preserves original English titles, existing content and metadata without mutation', async () => {
  const items = [
    { title: 'Apple shares rise', content: '', id: 1 },
    { title: 'Apple shares rise', content: 'Detailed earnings report', id: 2 },
    { title: 'Apple shares rise', content: 'Apple shares rise', id: 3 },
    { title: 'Apple shares rise', content: '   ', id: 4 },
    { title: '中国股市上涨', content: '原文', id: 5 }, { id: 6 },
  ];
  const before = structuredClone(items);
  const result = await translateNewsItemsToChinese(items);
  expect(result.map(item => item.content)).toEqual([
    'Apple shares rise', 'Detailed earnings report\n\n原始标题: Apple shares rise', 'Apple shares rise', 'Apple shares rise', '原文', undefined,
  ]);
  expect(items).toEqual(before);
  expect(await translateNewsItemsToChinese(result)).toEqual(result);
  expect(await translateNewsItemsToChinese([])).toEqual([]);
});

it('translates fresh news before persistence and keeps queueing the stored item', async () => {
  jest.mocked(newsService.fetchNews).mockResolvedValue({ source: 'wire', fetchedAt: new Date(), items: [
    { title: 'Apple shares rise', source: 'wire', market: 'us', publishedAt: new Date() },
    { title: 'Expired headline', source: 'wire', market: 'us', publishedAt: new Date(Date.now() - 72 * 3600_000) },
  ] });
  jest.mocked(queryOne).mockResolvedValue({ id: 'stored' });
  expect(await runUSStockFetch()).toBe(1);
  expect(queryOne).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO news_items'), expect.arrayContaining(['苹果股价上涨', 'Apple shares rise']));
  expect(enqueueNewsItem).toHaveBeenCalledWith('stored');
  expect(axios.get).toHaveBeenCalledTimes(1);
});

it('normalizes email lookups and uses the partial unique index for atomic activation', async () => {
  jest.mocked(queryOne).mockResolvedValue({ id: 'email-user', email: 'neozheng2336@gmail.com', isActive: true });
  await getUserByEmail('  NEOZHENG2336@GMAIL.COM  ');
  expect(queryOne).toHaveBeenLastCalledWith('SELECT * FROM users WHERE LOWER(email) = $1', ['neozheng2336@gmail.com']);
  await upsertUserByEmail('  NEOZHENG2336@GMAIL.COM  ');
  expect(queryOne).toHaveBeenLastCalledWith(expect.stringContaining('ON CONFLICT (LOWER(email)) WHERE email IS NOT NULL'), ['neozheng2336@gmail.com']);
  expect(jest.mocked(queryOne).mock.calls.at(-1)![0]).toContain('is_active = true');
  expect(jest.mocked(queryOne).mock.calls.at(-1)![0]).toContain("'[\"email\"]'::jsonb");
  jest.mocked(queryOne).mockResolvedValue(null);
  await expect(upsertUserByEmail('admin@example.com')).rejects.toThrow('Unable to provision');
});

it('makes Discord identities nullable and defines a case-insensitive unique email index', () => {
  const sql = readFileSync(path.join(__dirname, '../src/db/migrations/010_email_login.sql'), 'utf8');
  expect(sql).toContain('ALTER COLUMN discord_user_id DROP NOT NULL');
  expect(sql).toContain('ALTER COLUMN discord_username DROP NOT NULL');
  expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS');
  expect(sql).toContain('ON users (LOWER(email)) WHERE email IS NOT NULL');
});
