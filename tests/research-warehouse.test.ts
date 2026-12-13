import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ResearchWarehouse } from '../src/services/research/warehouse';
import { macroIds } from '../src/services/market-data/macro';

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), "research-'")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it('archives real Parquet, coalesces refreshes and reproduces revisions after reopening', async () => {
  let at = 1790000000000, value = 4;
  const fetcher = jest.fn(async (id: string) => ({
    fetchedAt: at - 10, stale: false,
    rows: [{ day: '2026-01-01', value: 2 }, { day: '2026-01-02', value: id === 'US10Y' ? value : 1 }],
  }));
  const w = new ResearchWarehouse(root, fetcher, () => at);
  expect((await w.read()).snapshots).toEqual([]);
  const [first, concurrent] = await Promise.all([w.sync(), w.sync()]);
  expect(first).toEqual(concurrent);
  expect(fetcher).toHaveBeenCalledTimes(macroIds.length);
  expect(first.added).toEqual(macroIds);
  at += 100;
  expect((await w.sync()).unchanged).toEqual(macroIds);
  value = 5;
  at += 100;
  expect((await w.sync()).added).toEqual(['US10Y']);
  const files = await readdir(root);
  expect(files).toHaveLength(macroIds.length + 1);
  expect((await readFile(path.join(root, files[0]))).subarray(0, 4).toString()).toBe('PAR1');
  const reopened = new ResearchWarehouse(root);
  expect((await reopened.read(first.at - 1)).data).toEqual({});
  const old = await reopened.read(first.at, '2026-01-02', '2026-01-02');
  expect(old.data.US10Y.rows).toEqual([{ day: '2026-01-02', value: 4 }]);
  expect(old.data.US10Y.fetchedAt).toBe(first.at - 10);
  const current = await reopened.read();
  expect(current.snapshots).toEqual([at, first.at]);
  expect(current.data.US10Y.rows[1].value).toBe(5);
  expect(current.data.US2Y.at).toBe(first.at);
  await expect(reopened.read(at, '2026-02-30')).rejects.toThrow();
}, 20000);

it('isolates stale, failed and malformed feeds and keeps the last good version', async () => {
  let stale = false;
  const w = new ResearchWarehouse(root, async id => {
    if (id === 'US2Y') throw new Error('offline');
    return { stale, fetchedAt: 100, rows: [{ day: '2026-01-02', value: id === 'WALCL' ? NaN : 0 }] };
  });
  expect((await w.sync()).failed.sort()).toEqual(['US2Y', 'WALCL']);
  stale = true;
  expect((await w.sync()).failed).toEqual(macroIds);
  expect((await w.read()).data.US10Y.rows[0].value).toBe(0);
}, 20000);
