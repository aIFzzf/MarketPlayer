#!/usr/bin/env node
import { regressionMarkdown, runQuantAutoRegression } from '../services/quant/regression';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--live')) throw new Error('Usage: quant-regression [--live]');
  const report = await runQuantAutoRegression({ rounds: 10, fetchMarketData: args.includes('--live') });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n\n${regressionMarkdown(report)}\n`);
}
if (require.main === module) {
  void main().catch(error => { process.stderr.write(`Quant regression failed: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
