import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { EquityArchive, ticker } from './equities';
import { ResearchWarehouse, validDay } from './warehouse';

export const labParams = z.object({
  market: z.enum(['us', 'hk', 'a']), symbol: z.string().trim().min(1).max(24),
  strategy: z.enum(['trend', 'momentum']).default('trend'),
  fast: z.number().int().min(2).max(120).default(20),
  slow: z.number().int().min(3).max(250).default(60),
  feeBps: z.number().min(0).max(100).default(3),
  slipBps: z.number().min(0).max(100).default(5),
  from: z.string().refine(validDay).optional(), to: z.string().refine(validDay).optional(),
  gate: z.boolean().default(false), refresh: z.boolean().default(false),
  version: z.string().regex(/^\d{13}-[a-f0-9]{64}$/).optional(),
  asOf: z.number().int().min(0).max(9999999999999).optional(),
}).strict().refine(p => {
  try { ticker(p.symbol, p.market); } catch { return false; }
  return p.fast < p.slow && !(p.from && p.to && p.from > p.to) && !(p.version && p.refresh);
});
type Params = z.infer<typeof labParams>;
type Job = { params: Params; bars: Awaited<ReturnType<EquityArchive['load']>>['bars']; spread: Record<string, number> };

export async function simulate(job: Job) {
  const script = await readFile(path.join(__dirname, 'lab.py'), 'utf8');
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = execFile(process.env.RESEARCH_PYTHON || 'python3', ['-I', '-c', script], {
      env: { PATH: process.env.PATH }, timeout: 10000, maxBuffer: 4000000, encoding: 'utf8',
    }, (error, stdout) => {
      if (error) { reject(error); return; }
      try {
        const result = JSON.parse(stdout);
        if (result.error) reject(new RangeError(result.error));
        else resolve({ ...result, engine: createHash('sha256').update(script).digest('hex') });
      } catch (err) { reject(err); }
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify(job));
  });
}

export async function runLab(p: Params, store: ResearchWarehouse, stocks: EquityArchive) {
  const { code, bars, version, versions } = await stocks.load(p.symbol, p.market, p.version, p.refresh);
  const archive = await store.read(p.asOf);
  const asOf = archive.snapshots.find(at => at <= (p.asOf ?? Infinity)) ?? 0;
  const { US10Y, US2Y } = archive.data;
  const two = new Map(US2Y?.rows.map(r => [r.day, r.value]));
  const spread: Record<string, number> = {};
  for (const row of US10Y?.rows ?? []) {
    const short = two.get(row.day);
    if (short !== undefined) spread[row.day] = Math.round(row.value * 100) - Math.round(short * 100);
  }
  const params = { ...p, refresh: false, version, asOf };
  const result = await simulate({ params, bars, spread });
  const runId = createHash('sha256').update(JSON.stringify([params, result.engine, spread])).digest('hex');
  return { code, params, versions, snapshots: archive.snapshots, runId, ...result };
}
