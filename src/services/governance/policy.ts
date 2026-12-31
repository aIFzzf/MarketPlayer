import { existsSync, readFileSync } from 'fs';
import path from 'path';
import type {
  AutomationEntry,
  AutomationRegistry,
  ChangeCard,
  ChangeGateInput,
  ChangeGateResult,
  ChangeTier,
  FileTierAssessment,
  GovernanceDefaults,
  HotspotAlert,
} from './types';

export const DEFAULT_GOVERNANCE_CONFIG: GovernanceDefaults = {
  dailyBatchBranchPattern: 'auto/daily-YYYY-MM-DD',
  branchMaxAgeHours: 48,
  consecutiveFailureLimit: 3,
  hotspot7dCommitThreshold: 5,
  fileLineWarnThreshold: 800,
  fileLineBlockThreshold: 1200,
  tier1MaxFiles: 12,
  tier1MaxNetLines: 400,
  maxLocalBranches: 15,
  maxWorktrees: 5,
};

const TIER3_PATTERNS: Array<{ pattern: string; reason: string }> = [
  { pattern: 'PRINCIPLES.md', reason: 'Project constitution requires human sign-off (P6)' },
  { pattern: 'GOALS.md', reason: 'Project goals require human sign-off (P6)' },
  { pattern: 'AGENTS.md', reason: 'Agent authority boundaries require human sign-off (P6)' },
  { pattern: 'AUTOMATION_REGISTRY.json', reason: 'Automation registry changes require human sign-off (P6)' },
  { pattern: 'agents/harness/permissions.json', reason: 'Agent permission matrix is a Tier 3 boundary (P6)' },
  { pattern: 'src/db/migrations/**', reason: 'Database schema migrations are irreversible Tier 3 changes (P6)' },
  { pattern: 'src/services/risk/**', reason: 'Risk engine is a blocking-gate Tier 3 boundary (P6)' },
  { pattern: 'src/services/broker/**', reason: 'Broker integration affects live order execution (P6)' },
  { pattern: 'src/services/futu/**', reason: 'Futu broker adapter affects live order execution (P6)' },
  { pattern: 'src/services/longbridge/**', reason: 'Longbridge broker adapter affects live order execution (P6)' },
  { pattern: 'src/services/binance/**', reason: 'Binance broker adapter affects live order execution (P6)' },
  { pattern: 'src/services/trading/**', reason: 'Trading execution layer is a Tier 3 boundary (P6)' },
  { pattern: 'src/services/sl-tp/**', reason: 'Stop-loss / take-profit execution is a Tier 3 boundary (P6)' },
  { pattern: 'src/queues/steps/order-interact.ts', reason: 'Live order confirmation step is a Tier 3 boundary (P6)' },
  { pattern: 'brokers/**', reason: 'Broker adapter affects live order execution (P6)' },
  { pattern: 'src/auth/**', reason: 'Authentication & authorization are Tier 3 security boundaries (P6)' },
  { pattern: 'src/api/auth.ts', reason: 'JWT authentication middleware is a Tier 3 security boundary (P6)' },
  { pattern: 'src/api/server.ts', reason: 'HTTP server binding & CORS policy is a Tier 3 security boundary (P6)' },
  { pattern: 'src/api/routes/index.ts', reason: 'Core auth & webhook ingress routes are Tier 3 security boundaries (P6)' },
  { pattern: 'src/api/routes/account.ts', reason: 'Account & broker credential routes are Tier 3 security boundaries (P6)' },
  { pattern: 'src/api/routes/trade.ts', reason: 'Live trading order route is a Tier 3 boundary (P6)' },
  { pattern: 'src/api/routes/governance.ts', reason: 'Control plane API routes are Tier 3 security boundaries (P6)' },
  { pattern: 'src/api/routes/dual-loop.ts', reason: 'Dual-loop audit API route is a Tier 3 security boundary (P6)' },
  { pattern: 'src/api/ws.ts', reason: 'WebSocket auth & real-time push gateway is a Tier 3 security boundary (P6)' },
  { pattern: 'src/config/index.ts', reason: 'Core runtime configuration & security defaults are a Tier 3 boundary (P6)' },
  { pattern: 'src/utils/encryption.ts', reason: 'Credential encryption module is a Tier 3 security boundary (P6)' },
  { pattern: 'src/mcp/**', reason: 'MCP execution server exposes broker actions and is a Tier 3 boundary (P6)' },
  { pattern: 'src/services/feishu/**', reason: 'Feishu control plane ingress & auth is a Tier 3 security boundary (P6)' },
  { pattern: 'src/services/governance/**', reason: 'Governance control plane & gate policy cannot be self-modified by automation (P6)' },
  { pattern: 'scripts/dual-loop/**', reason: 'Dual-loop verification & commit gate cannot be self-modified by automation (P6)' },
  { pattern: '.githooks/**', reason: 'Git pre-push safety hooks cannot be weakened by automation (P6)' },
  { pattern: 'agents/harness/gates/**', reason: 'Execution gate policies are Tier 3 security boundaries (P6)' },
  { pattern: '.env*', reason: 'Environment/secret configuration is a Tier 3 boundary (P6)' },
];

const TIER0_PATTERNS: Array<{ pattern: string; reason: string }> = [
  { pattern: 'experiments/**', reason: 'Isolated Tier 0 research sandbox (P3)' },
  { pattern: 'reports/**', reason: 'Generated Tier 0 evidence report' },
  { pattern: 'docs/research/**', reason: 'Tier 0 empirical research note' },
  { pattern: 'docs/proposals/**', reason: 'Tier 0 change proposal' },
  { pattern: 'docs/changelog/**', reason: 'Tier 0 automated changelog ledger' },
];

const TIER2_STRUCTURAL_PATTERNS: Array<{ pattern: string; reason: string }> = [
  { pattern: 'package.json', reason: 'Dependency or script changes require Tier 2 review' },
  { pattern: 'package-lock.json', reason: 'Lockfile dependency changes require Tier 2 review' },
  { pattern: 'tsconfig.json', reason: 'Compiler configuration changes require Tier 2 review' },
  { pattern: 'Dockerfile', reason: 'Runtime container changes require Tier 2 review' },
  { pattern: 'docker-compose.yml', reason: 'Infrastructure topology changes require Tier 2 review' },
  { pattern: '.github/workflows/**', reason: 'CI pipeline changes require Tier 2 review' },
];

export function normalizeRepoPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

export function matchesGlob(filePath: string, pattern: string): boolean {
  const normalizedFile = normalizeRepoPath(filePath);
  const normalizedPattern = normalizeRepoPath(pattern);
  if (normalizedPattern === normalizedFile) return true;

  // Escape regex metacharacters except glob wildcards (* and ?), using sentinel tokens so ** is not rewritten by *.
  const escaped = normalizedPattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '__GLOBSTAR_SLASH__')
    .replace(/\*\*/g, '__GLOBSTAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/__GLOBSTAR_SLASH__/g, '(?:.*/)?')
    .replace(/__GLOBSTAR__/g, '.*');

  const regex = new RegExp(`^${escaped}$`);
  return regex.test(normalizedFile);
}

export function isProductionCodePath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  return (
    (normalized.startsWith('src/') && (normalized.endsWith('.ts') || normalized.endsWith('.js'))) ||
    (normalized.startsWith('public/js/') && normalized.endsWith('.js'))
  );
}

export function classifyPathTier(filePath: string): { tier: ChangeTier; reason: string } {
  const normalized = normalizeRepoPath(filePath);
  for (const rule of TIER3_PATTERNS) {
    if (matchesGlob(normalized, rule.pattern)) {
      return { tier: 3, reason: rule.reason };
    }
  }
  for (const rule of TIER0_PATTERNS) {
    if (matchesGlob(normalized, rule.pattern)) {
      return { tier: 0, reason: rule.reason };
    }
  }
  for (const rule of TIER2_STRUCTURAL_PATTERNS) {
    if (matchesGlob(normalized, rule.pattern)) {
      return { tier: 2, reason: rule.reason };
    }
  }
  return { tier: 1, reason: 'Standard code, test, or doc update eligible for Tier 1 daily batch' };
}

export function loadAutomationRegistry(cwd: string): AutomationRegistry {
  const registryPath = path.join(cwd, 'AUTOMATION_REGISTRY.json');
  if (!existsSync(registryPath)) {
    return {
      schemaVersion: 1,
      updatedAt: '',
      defaults: { ...DEFAULT_GOVERNANCE_CONFIG },
      automations: [],
    };
  }
  const parsed = JSON.parse(readFileSync(registryPath, 'utf8')) as Partial<AutomationRegistry>;
  return {
    schemaVersion: parsed.schemaVersion ?? 1,
    updatedAt: parsed.updatedAt ?? '',
    defaults: { ...DEFAULT_GOVERNANCE_CONFIG, ...(parsed.defaults ?? {}) },
    automations: Array.isArray(parsed.automations) ? parsed.automations : [],
  };
}

export function parseDocumentIds(cwd: string): {
  principleIds: Set<string>;
  goalIds: Set<string>;
  hasPrinciplesFile: boolean;
  hasGoalsFile: boolean;
} {
  const principleIds = new Set<string>();
  const goalIds = new Set<string>();
  const principlesPath = path.join(cwd, 'PRINCIPLES.md');
  const goalsPath = path.join(cwd, 'GOALS.md');
  const hasPrinciplesFile = existsSync(principlesPath);
  const hasGoalsFile = existsSync(goalsPath);

  if (hasPrinciplesFile) {
    const content = readFileSync(principlesPath, 'utf8');
    for (const match of content.matchAll(/^##\s+(P\d+)\b/gm)) {
      principleIds.add(match[1]);
    }
  }
  if (hasGoalsFile) {
    const content = readFileSync(goalsPath, 'utf8');
    for (const match of content.matchAll(/^###\s+(G\d+)\b/gm)) {
      goalIds.add(match[1]);
    }
  }

  return { principleIds, goalIds, hasPrinciplesFile, hasGoalsFile };
}

export function validateChangeCard(
  card: ChangeCard,
  knownPrincipleIds: Set<string>,
  knownGoalIds: Set<string>,
  registry: AutomationRegistry,
): string[] {
  const errors: string[] = [];

  if (!card.id || !/^[a-z0-9][a-z0-9-]{2,79}$/.test(card.id)) {
    errors.push('Change Card `id` must match /^[a-z0-9][a-z0-9-]{2,79}$/.');
  }
  if (!card.date || !/^\d{4}-\d{2}-\d{2}$/.test(card.date)) {
    errors.push('Change Card `date` must use YYYY-MM-DD format.');
  }
  if (!card.summary || card.summary.trim().length < 8) {
    errors.push('Change Card `summary` must be a clear plain-language description (>= 8 chars).');
  }
  if (!card.motivation || card.motivation.trim().length < 8) {
    errors.push('Change Card `motivation` must state why this change was triggered (>= 8 chars).');
  }
  if (!card.subsystem || !card.subsystem.trim()) {
    errors.push('Change Card `subsystem` is required.');
  }
  if (!card.rollbackCmd || !card.rollbackCmd.trim()) {
    errors.push('Change Card `rollbackCmd` is required so humans can revert in one command.');
  }
  if (!Array.isArray(card.files) || card.files.length === 0) {
    errors.push('Change Card `files` must list at least one changed file.');
  }
  if (!Array.isArray(card.verification) || card.verification.length === 0) {
    errors.push('Change Card `verification` must record at least one verification check.');
  }
  if (card.tier >= 1 && (!Array.isArray(card.beforeAfterMetrics) || card.beforeAfterMetrics.length === 0)) {
    errors.push('Tier 1+ Change Card must include at least one `beforeAfterMetrics` entry (P5).');
  }

  const hasAutomation = registry.automations.some(a => a.id === card.automationId);
  if (!hasAutomation && card.automationId !== 'human-manual') {
    errors.push(`Automation "${card.automationId}" is not registered in AUTOMATION_REGISTRY.json (P4).`);
  }

  if (knownPrincipleIds.size > 0) {
    if (!Array.isArray(card.principleIds) || card.principleIds.length === 0) {
      errors.push('Change Card must cite at least one principle ID from PRINCIPLES.md.');
    } else {
      for (const pid of card.principleIds) {
        if (!knownPrincipleIds.has(pid)) {
          errors.push(`Unknown principle ID "${pid}" (not found in PRINCIPLES.md).`);
        }
      }
    }
  }

  if (knownGoalIds.size > 0) {
    if (!Array.isArray(card.goalIds) || card.goalIds.length === 0) {
      errors.push('Change Card must cite at least one goal ID from GOALS.md.');
    } else {
      for (const gid of card.goalIds) {
        if (!knownGoalIds.has(gid)) {
          errors.push(`Unknown goal ID "${gid}" (not found in GOALS.md).`);
        }
      }
    }
  }

  return errors;
}

export function evaluateChangeGate(input: ChangeGateInput): ChangeGateResult {
  const defaults = input.registry.defaults;
  const reasons: string[] = [];
  const warnings: string[] = [];
  const hotspotAlerts: HotspotAlert[] = [];
  const fileBreakdown: FileTierAssessment[] = [];

  const normalizedFiles = input.files.map(normalizeRepoPath).filter(Boolean);
  const commits7dByFile = input.commits7dByFile ?? {};
  const lineCountsByFile = input.lineCountsByFile ?? {};

  let automation: AutomationEntry | undefined;
  if (input.automationId && input.automationId !== 'human-manual') {
    automation = input.registry.automations.find(a => a.id === input.automationId);
    if (!automation) {
      reasons.push(`Unregistered automation "${input.automationId}": register in AUTOMATION_REGISTRY.json first (P4).`);
    } else if (automation.status !== 'active') {
      reasons.push(
        `Automation "${automation.id}" has status "${automation.status}" and is blocked from modifying code (P4).`,
      );
    }
  }

  let requiredTier: ChangeTier = 0;

  for (const file of normalizedFiles) {
    const classified = classifyPathTier(file);
    const commits7d = commits7dByFile[file] ?? 0;
    const lineCount = lineCountsByFile[file] ?? 0;
    const outsideAllowedPaths = Boolean(
      automation &&
        automation.allowedPaths.length > 0 &&
        !automation.allowedPaths.some(pattern => matchesGlob(file, pattern)),
    );

    if (classified.tier > requiredTier) {
      requiredTier = classified.tier;
    }

    if (classified.tier === 3) {
      reasons.push(`Tier 3 redline touched: ${file} (${classified.reason}).`);
    } else if (classified.tier === 2) {
      reasons.push(`Tier 2 structural file touched: ${file} (${classified.reason}).`);
    }

    if (automation && automation.allowedPaths.length === 0 && classified.tier >= 1) {
      reasons.push(`Automation "${automation.id}" is read-only (allowedPaths=[]) and cannot edit ${file}.`);
    } else if (outsideAllowedPaths) {
      if (requiredTier < 2) requiredTier = 2;
      reasons.push(`File ${file} is outside allowedPaths for automation "${automation!.id}".`);
    }

    if (isProductionCodePath(file)) {
      const hotspotReasons: string[] = [];
      let level: 'warn' | 'block' | null = null;

      if (commits7d >= defaults.hotspot7dCommitThreshold) {
        hotspotReasons.push(`modified ${commits7d} times in 7d (threshold: ${defaults.hotspot7dCommitThreshold})`);
        level = 'block';
      }
      if (lineCount > defaults.fileLineBlockThreshold) {
        hotspotReasons.push(`${lineCount} lines exceeds hard limit ${defaults.fileLineBlockThreshold}`);
        level = 'block';
      } else if (lineCount > defaults.fileLineWarnThreshold) {
        hotspotReasons.push(`${lineCount} lines exceeds warning threshold ${defaults.fileLineWarnThreshold}`);
        if (!level) level = 'warn';
      }

      if (level) {
        hotspotAlerts.push({ file, commits7d, lineCount, level, reasons: hotspotReasons });
        if (level === 'block') {
          if (requiredTier < 2) requiredTier = 2;
          reasons.push(`Hotspot circuit breaker triggered for ${file}: ${hotspotReasons.join('; ')} (P2).`);
        } else {
          warnings.push(`File size warning for ${file}: ${hotspotReasons.join('; ')}.`);
        }
      }
    }

    fileBreakdown.push({
      file,
      baseTier: classified.tier,
      reason: classified.reason,
      commits7d,
      lineCount,
      outsideAllowedPaths,
    });
  }

  const netLines = Math.abs((input.linesAdded ?? 0) + (input.linesDeleted ?? 0));
  if (requiredTier === 1) {
    if (normalizedFiles.length > defaults.tier1MaxFiles) {
      requiredTier = 2;
      reasons.push(
        `Diff touches ${normalizedFiles.length} files, exceeding Tier 1 budget (${defaults.tier1MaxFiles}) (P1).`,
      );
    }
    if (netLines > defaults.tier1MaxNetLines) {
      requiredTier = 2;
      reasons.push(
        `Diff changes ${netLines} lines, exceeding Tier 1 budget (${defaults.tier1MaxNetLines}) (P1).`,
      );
    }
  }

  if (automation && requiredTier > automation.tierCap) {
    reasons.push(
      `Required Tier ${requiredTier} exceeds tierCap (${automation.tierCap}) for automation "${automation.id}".`,
    );
  }

  const requireCard = input.requireCard ?? requiredTier >= 1;
  let cardErrors: string[] = [];
  if (input.card) {
    cardErrors = validateChangeCard(input.card, input.knownPrincipleIds, input.knownGoalIds, input.registry);
    reasons.push(...cardErrors);
  } else if (requireCard) {
    cardErrors.push('Missing Change Card: Tier 1+ changes require a validated Change Card (P1).');
    reasons.push(...cardErrors);
  }

  if (input.focus) {
    if (input.focus.mode === 'freeze' && requiredTier >= 1) {
      reasons.push(`Iteration focus is in "freeze" mode (${input.focus.weekOf}); automated code changes are blocked.`);
      return {
        verdict: 'reject_drift',
        requiredTier,
        automationId: input.automationId ?? null,
        automationTierCap: automation ? automation.tierCap : null,
        reasons,
        warnings,
        hotspotAlerts,
        fileBreakdown,
      };
    }
    for (const file of normalizedFiles) {
      for (const nonGoal of input.focus.nonGoals ?? []) {
        if (nonGoal.pattern && matchesGlob(file, nonGoal.pattern)) {
          reasons.push(`Direction drift blocked: ${file} violates active nonGoal (${nonGoal.description}).`);
          return {
            verdict: 'reject_drift',
            requiredTier,
            automationId: input.automationId ?? null,
            automationTierCap: automation ? automation.tierCap : null,
            reasons,
            warnings,
            hotspotAlerts,
            fileBreakdown,
          };
        }
      }
    }
  }

  const hasHumanApproval = Boolean(
    input.card &&
      input.card.status === 'approved' &&
      (!input.requireVerifiedDecision || Boolean(input.card.decidedBy && input.card.decisionId)),
  );
  const hasInvalidAutomationOrCard =
    cardErrors.length > 0 ||
    Boolean(input.automationId && input.automationId !== 'human-manual' && (!automation || automation.status !== 'active'));

  let verdict: ChangeGateResult['verdict'] = 'pass';
  if (requiredTier === 3) {
    verdict = hasHumanApproval && !hasInvalidAutomationOrCard ? 'pass' : 'block_tier3';
  } else if (hasInvalidAutomationOrCard) {
    verdict = 'reject_invalid';
  } else if (requiredTier === 2) {
    verdict = hasHumanApproval ? 'pass' : 'escalate_tier2';
  } else if (automation && requiredTier > automation.tierCap) {
    verdict = 'escalate_tier2';
  }

  return {
    verdict,
    requiredTier,
    automationId: input.automationId ?? null,
    automationTierCap: automation ? automation.tierCap : null,
    reasons,
    warnings,
    hotspotAlerts,
    fileBreakdown,
  };
}
