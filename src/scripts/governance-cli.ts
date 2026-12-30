import 'dotenv/config';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { buildDailyDigest, sendDailyDigestToFeishu, writeDailyDigest } from '../services/governance/digest';
import {
  buildCleanupPlan,
  collectGitChurn7d,
  collectRepoHealth,
  countFileLines,
  saveChangeCard,
  updateCardDecision,
} from '../services/governance/ledger';
import {
  evaluateChangeGate,
  loadAutomationRegistry,
  normalizeRepoPath,
  parseDocumentIds,
  validateChangeCard,
} from '../services/governance/policy';
import type { ChangeCard, ChangeTier, IterationFocus } from '../services/governance/types';

function getFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

function getMultiFlagValues(argv: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && i + 1 < argv.length) {
      values.push(argv[i + 1]);
      i++;
    }
  }
  return values;
}

function hasFlag(argv: string[], flag: string): boolean {
  return argv.includes(flag);
}

function parseCsvList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

function collectDiffStats(
  cwd: string,
  refRange?: string,
  explicitFiles?: string[],
): { files: string[]; linesAdded: number; linesDeleted: number } {
  const pathSpec = explicitFiles && explicitFiles.length > 0
    ? ['--', ...explicitFiles.map(normalizeRepoPath)]
    : [];
  const args = refRange
    ? ['diff', '--numstat', refRange, ...pathSpec]
    : ['diff', '--numstat', '--cached', ...pathSpec];
  let output = '';
  try {
    output = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    output = '';
  }
  if (!output && !refRange) {
    try {
      output = execFileSync('git', ['diff', '--numstat', ...pathSpec], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      output = '';
    }
  }

  const files: string[] = [];
  let linesAdded = 0;
  let linesDeleted = 0;
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [addRaw, delRaw, ...fileParts] = line.split('\t');
    const file = normalizeRepoPath(fileParts.join('\t').trim());
    if (!file) continue;
    files.push(file);
    const added = Number.parseInt(addRaw, 10);
    const deleted = Number.parseInt(delRaw, 10);
    if (Number.isFinite(added)) linesAdded += added;
    if (Number.isFinite(deleted)) linesDeleted += deleted;
  }
  if (explicitFiles && explicitFiles.length > 0) {
    return { files: explicitFiles.map(normalizeRepoPath), linesAdded, linesDeleted };
  }
  return { files, linesAdded, linesDeleted };
}

function slugify(input: string): string {
  const ascii = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return ascii || 'change';
}

function printUsage(): void {
  console.log(`MarketPlayer Governance CLI

Usage:
  npm run gov:health [-- --ref <git-ref> --no-external --json]
  npm run gov:check  [-- --automation <id> --card <path> --ref <base..head> --files a,b --json]
  npm run gov:card   -- --automation <id> --subsystem <name> --tier <0-3> --summary <text> --motivation <text>
                        [--principles P1,P5 --goals G1 --metric "..." --verify "..." --files a,b --rollback "git revert <sha>"]
  npm run gov:digest [-- --date YYYY-MM-DD --ref <git-ref> --since-ref <base> --write --send-feishu --json]
  npm run gov:cleanup-plan [-- --base main --no-external --json]
  npx ts-node src/scripts/governance-cli.ts decide --date YYYY-MM-DD --id <card-id> --status <approved|rejected|reverted> [--note "..."]
`);
}

async function runCli(): Promise<void> {
  const argv = process.argv.slice(2);
  const subcommand = argv[0];
  const cwd = path.resolve(getFlagValue(argv, '--cwd') ?? process.cwd());
  const jsonOutput = hasFlag(argv, '--json');

  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    printUsage();
    return;
  }

  if (subcommand === 'health') {
    const ref = getFlagValue(argv, '--ref') ?? 'HEAD';
    const snapshot = collectRepoHealth(cwd, {
      ref,
      includeExternalProbe: !hasFlag(argv, '--no-external'),
    });
    if (jsonOutput) {
      console.log(JSON.stringify(snapshot, null, 2));
      return;
    }
    console.log(`# MarketPlayer Maintainability Health (${snapshot.branch})`);
    console.log(`- Branches: local=${snapshot.localBranches} (${snapshot.guardrails.localBranchesOk ? 'OK' : 'OVER LIMIT'}), remote=${snapshot.remoteBranches}`);
    console.log(`- Worktrees: ${snapshot.worktrees} (${snapshot.guardrails.worktreesOk ? 'OK' : 'OVER LIMIT'})`);
    console.log(`- Working tree: modified=${snapshot.dirtyFiles}, untracked=${snapshot.untrackedFiles}`);
    console.log(`- Oversized prod files: ${snapshot.oversizedFiles.length} (hard block >1200: ${snapshot.oversizedFiles.filter(f => f.level === 'block').length})`);
    for (const f of snapshot.oversizedFiles.slice(0, 10)) {
      console.log(`  * [${f.level.toUpperCase()}] ${f.file}: ${f.lineCount} lines`);
    }
    console.log(`- 7d Hotspots (>=5 commits): ${snapshot.hotspots7d.length}`);
    for (const h of snapshot.hotspots7d.slice(0, 10)) {
      console.log(`  * ${h.file}: ${h.commits7d} commits/7d (${h.lineCount} lines)`);
    }
    console.log(`- Automations: total=${snapshot.automations.total}, active=${snapshot.automations.active}, paused=${snapshot.automations.paused}, broken=${snapshot.automations.broken}, needs_retire=${snapshot.automations.needsRetire}`);
    if (snapshot.externalAudit) {
      console.log(
        `- External Probe: legacyLaunchAgents=${snapshot.externalAudit.legacyLaunchAgents.length}, ` +
        `failingOpenClawJobs=${snapshot.externalAudit.failingOpenClawJobs.length}, ` +
        `unregisteredSidecars=${snapshot.externalAudit.unregisteredSidecars?.length ?? 0}, ` +
        `missingEntryPoints=${snapshot.externalAudit.missingEntryPoints?.length ?? 0}`,
      );
    }
    return;
  }

  if (subcommand === 'check') {
    const registry = loadAutomationRegistry(cwd);
    const { principleIds, goalIds } = parseDocumentIds(cwd);
    const automationId = getFlagValue(argv, '--automation');
    const cardPathArg = getFlagValue(argv, '--card');
    const refRange = getFlagValue(argv, '--ref');
    const explicitFiles = parseCsvList(getFlagValue(argv, '--files'));

    const diff = collectDiffStats(cwd, refRange, explicitFiles.length > 0 ? explicitFiles : undefined);
    let card: ChangeCard | null = null;
    if (cardPathArg) {
      const resolvedCard = path.resolve(cwd, cardPathArg);
      if (!existsSync(resolvedCard)) {
        console.error(`Change Card not found: ${resolvedCard}`);
        process.exitCode = 3;
        return;
      }
      card = JSON.parse(readFileSync(resolvedCard, 'utf8')) as ChangeCard;
    }

    const files = diff.files.length > 0 ? diff.files : (card?.files ?? []);
    const churn7d = collectGitChurn7d(cwd);
    const lineCountsByFile: Record<string, number> = {};
    for (const file of files) {
      lineCountsByFile[file] = countFileLines(cwd, file);
    }

    // Load optional runtime focus snapshot (exported by FocusService from PG)
    let focus: IterationFocus | null = null;
    const focusSnap = path.join(cwd, 'reports', 'control-plane', 'current-focus.json');
    if (existsSync(focusSnap)) {
      try {
        focus = JSON.parse(readFileSync(focusSnap, 'utf8')) as IterationFocus;
      } catch {
        focus = null;
      }
    }

    const result = evaluateChangeGate({
      files,
      linesAdded: diff.linesAdded || card?.linesAdded || 0,
      linesDeleted: diff.linesDeleted || card?.linesDeleted || 0,
      automationId: automationId ?? card?.automationId,
      card,
      requireCard: !hasFlag(argv, '--allow-no-card'),
      commits7dByFile: churn7d,
      lineCountsByFile,
      registry,
      knownPrincipleIds: principleIds,
      knownGoalIds: goalIds,
      focus,
    });

    if (jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Governance Gate Verdict: ${result.verdict.toUpperCase()} (Required Tier ${result.requiredTier})`);
      if (result.reasons.length > 0) {
        console.log('Reasons:');
        for (const reason of result.reasons) console.log(`  - ${reason}`);
      }
      if (result.warnings.length > 0) {
        console.log('Warnings:');
        for (const warning of result.warnings) console.log(`  - ${warning}`);
      }
    }

    if (result.verdict === 'escalate_tier2') process.exitCode = 2;
    else if (result.verdict === 'block_tier3' || result.verdict === 'reject_invalid' || result.verdict === 'reject_drift') process.exitCode = 3;
    return;
  }

  if (subcommand === 'card') {
    const registry = loadAutomationRegistry(cwd);
    const { principleIds, goalIds } = parseDocumentIds(cwd);
    const date = getFlagValue(argv, '--date') ?? new Date().toISOString().slice(0, 10);
    const automationId = getFlagValue(argv, '--automation') ?? 'human-manual';
    const subsystem = getFlagValue(argv, '--subsystem') ?? 'core';
    const tierRaw = Number.parseInt(getFlagValue(argv, '--tier') ?? '1', 10);
    const tier = ([0, 1, 2, 3].includes(tierRaw) ? tierRaw : 1) as ChangeTier;
    const summary = getFlagValue(argv, '--summary') ?? '';
    const motivation = getFlagValue(argv, '--motivation') ?? '';
    const refRange = getFlagValue(argv, '--ref');
    const explicitFiles = parseCsvList(getFlagValue(argv, '--files'));
    const diff = collectDiffStats(cwd, refRange, explicitFiles.length > 0 ? explicitFiles : undefined);

    let headSha = '';
    try {
      headSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
    } catch {
      headSha = '';
    }

    const id = getFlagValue(argv, '--id') ?? `${slugify(subsystem)}-${slugify(summary)}-${Date.now().toString(36).slice(-4)}`;
    const card: ChangeCard = {
      schemaVersion: 1,
      id,
      date,
      createdAt: new Date().toISOString(),
      automationId,
      subsystem,
      tier,
      summary,
      motivation,
      files: diff.files,
      linesAdded: diff.linesAdded,
      linesDeleted: diff.linesDeleted,
      principleIds: parseCsvList(getFlagValue(argv, '--principles')),
      goalIds: parseCsvList(getFlagValue(argv, '--goals')),
      beforeAfterMetrics: getMultiFlagValues(argv, '--metric'),
      verification: getMultiFlagValues(argv, '--verify'),
      rollbackCmd: getFlagValue(argv, '--rollback') ?? (headSha ? `git revert ${headSha}` : 'git revert <commit-sha>'),
      commitSha: getFlagValue(argv, '--commit') ?? (headSha || undefined),
      batchBranch: getFlagValue(argv, '--batch-branch') ?? `auto/daily-${date}`,
      status: 'pending_review',
    };

    const errors = validateChangeCard(card, principleIds, goalIds, registry);
    if (errors.length > 0) {
      console.error('Change Card validation failed:');
      for (const err of errors) console.error(`  - ${err}`);
      process.exitCode = 1;
      return;
    }

    const saved = saveChangeCard(cwd, card);
    if (jsonOutput) {
      console.log(JSON.stringify({ card, ...saved }, null, 2));
    } else {
      console.log(`Saved Change Card: ${saved.cardPath}`);
      console.log(`Updated Changelog: ${saved.changelogPath}`);
    }
    return;
  }

  if (subcommand === 'decide') {
    const date = getFlagValue(argv, '--date') ?? new Date().toISOString().slice(0, 10);
    const id = getFlagValue(argv, '--id') ?? '';
    const status = getFlagValue(argv, '--status');
    const note = getFlagValue(argv, '--note');
    if (!id || (status !== 'approved' && status !== 'rejected' && status !== 'reverted')) {
      console.error('Usage: decide --date YYYY-MM-DD --id <card-id> --status <approved|rejected|reverted> [--note "..."]');
      process.exitCode = 1;
      return;
    }
    const updated = updateCardDecision(cwd, date, id, status, note);
    if (!updated) {
      console.error(`Change Card not found: ${date}/${id}`);
      process.exitCode = 1;
      return;
    }
    console.log(jsonOutput ? JSON.stringify(updated, null, 2) : `Updated ${date}/${id} -> ${updated.status}`);
    return;
  }

  if (subcommand === 'digest') {
    const report = buildDailyDigest(cwd, {
      date: getFlagValue(argv, '--date'),
      ref: getFlagValue(argv, '--ref'),
      sinceRef: getFlagValue(argv, '--since-ref'),
      includeExternalProbe: !hasFlag(argv, '--no-external'),
    });
    let writtenPath: string | null = null;
    if (hasFlag(argv, '--write')) {
      writtenPath = writeDailyDigest(cwd, report);
    }
    let feishuSent: boolean | null = null;
    if (hasFlag(argv, '--send-feishu')) {
      feishuSent = await sendDailyDigestToFeishu(report);
    }
    if (jsonOutput) {
      console.log(JSON.stringify({ ...report, writtenPath, feishuSent }, null, 2));
    } else {
      console.log(report.markdown);
      if (writtenPath) console.log(`\nWritten digest to: ${writtenPath}`);
      if (feishuSent !== null) console.log(`Feishu delivery: ${feishuSent ? 'sent' : 'skipped/failed'}`);
    }
    return;
  }

  if (subcommand === 'cleanup-plan') {
    const plan = buildCleanupPlan(cwd, {
      baseBranch: getFlagValue(argv, '--base') ?? 'main',
      includeExternalProbe: !hasFlag(argv, '--no-external'),
    });
    console.log(jsonOutput ? JSON.stringify(plan, null, 2) : plan.markdown);
    return;
  }

  console.error(`Unknown subcommand: ${subcommand}`);
  printUsage();
  process.exitCode = 1;
}

if (require.main === module) {
  void runCli().catch(error => {
    console.error('Governance CLI failed:', error);
    process.exitCode = 1;
  });
}
