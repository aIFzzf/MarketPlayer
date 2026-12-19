#!/usr/bin/env ts-node
import 'dotenv/config';
import { closePostgres, initPostgres } from '../db/postgres';
import { runHourlyDiscovery } from '../services/ops/hourly-discovery';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const writeProposals = args.includes('--write-proposals');
  const createPr = args.includes('--create-pr');
  const runTraining = args.includes('--run-training');
  const baseIdx = args.indexOf('--base');
  const baseBranch = baseIdx !== -1 && args[baseIdx + 1] ? args[baseIdx + 1] : 'v2-refactor';

  let dbConnected = false;
  if (process.env.DATABASE_URL) {
    try {
      await initPostgres();
      dbConnected = true;
    } catch {
      // Fall back to in-memory store if PostgreSQL is unreachable.
    }
  }

  try {
    const result = await runHourlyDiscovery({
      writeProposals,
      createPr,
      runTraining,
      fetchMarketData: true,
      baseBranch,
    });

    console.log(JSON.stringify(result, null, 2));
  } finally {
    if (dbConnected) {
      await closePostgres().catch(() => {});
    }
  }
}

main().catch(error => {
  console.error('Hourly PR discovery failed:', error);
  process.exit(1);
});
