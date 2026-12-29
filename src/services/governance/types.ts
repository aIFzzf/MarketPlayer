export type ChangeTier = 0 | 1 | 2 | 3;

export type AutomationStatus = 'active' | 'paused' | 'needs_retire' | 'broken';

export type ChangeCardStatus = 'pending_review' | 'approved' | 'rejected' | 'reverted' | 'auto_merged';

export type GateVerdict = 'pass' | 'escalate_tier2' | 'block_tier3' | 'reject_invalid';

export interface GovernanceDefaults {
  dailyBatchBranchPattern: string;
  branchMaxAgeHours: number;
  consecutiveFailureLimit: number;
  hotspot7dCommitThreshold: number;
  fileLineWarnThreshold: number;
  fileLineBlockThreshold: number;
  tier1MaxFiles: number;
  tier1MaxNetLines: number;
  maxLocalBranches: number;
  maxWorktrees: number;
}

export interface AutomationEntry {
  id: string;
  name: string;
  scheduler: 'in-app-cron' | 'codex-automation' | 'openclaw-cron' | 'launchd-legacy' | 'agent-loop' | 'governance-cli';
  schedule: string;
  subsystem: string;
  tierCap: ChangeTier;
  status: AutomationStatus;
  allowedPaths: string[];
  dailyChangeBudget: number;
  consecutiveFailureLimit: number;
  owner: string;
  entryPoint: string;
  auditNotes?: string;
}

export interface AutomationRegistry {
  schemaVersion: number;
  updatedAt: string;
  defaults: GovernanceDefaults;
  automations: AutomationEntry[];
}

export interface ChangeCard {
  schemaVersion: 1;
  id: string;
  date: string;
  createdAt: string;
  automationId: string;
  subsystem: string;
  tier: ChangeTier;
  summary: string;
  motivation: string;
  files: string[];
  linesAdded: number;
  linesDeleted: number;
  principleIds: string[];
  goalIds: string[];
  beforeAfterMetrics: string[];
  verification: string[];
  rollbackCmd: string;
  commitSha?: string;
  batchBranch?: string;
  status: ChangeCardStatus;
  decidedAt?: string;
  decisionNote?: string;
}

export interface HotspotAlert {
  file: string;
  commits7d: number;
  lineCount: number;
  level: 'warn' | 'block';
  reasons: string[];
}

export interface FileTierAssessment {
  file: string;
  baseTier: ChangeTier;
  reason: string;
  commits7d: number;
  lineCount: number;
  outsideAllowedPaths: boolean;
}

export interface ChangeGateInput {
  files: string[];
  linesAdded?: number;
  linesDeleted?: number;
  automationId?: string;
  card?: ChangeCard | null;
  requireCard?: boolean;
  commits7dByFile?: Record<string, number>;
  lineCountsByFile?: Record<string, number>;
  registry: AutomationRegistry;
  knownPrincipleIds: Set<string>;
  knownGoalIds: Set<string>;
}

export interface ChangeGateResult {
  verdict: GateVerdict;
  requiredTier: ChangeTier;
  automationId: string | null;
  automationTierCap: ChangeTier | null;
  reasons: string[];
  warnings: string[];
  hotspotAlerts: HotspotAlert[];
  fileBreakdown: FileTierAssessment[];
}

export interface OversizedFileEntry {
  file: string;
  lineCount: number;
  level: 'warn' | 'block';
}

export interface ChurnHotspotEntry {
  file: string;
  commits7d: number;
  lineCount: number;
}

export interface ExternalSchedulerAudit {
  legacyLaunchAgents: string[];
  failingOpenClawJobs: Array<{ name: string; consecutiveErrors: number; schedule?: string }>;
}

export interface RepoHealthSnapshot {
  collectedAt: string;
  branch: string;
  localBranches: number;
  remoteBranches: number;
  worktrees: number;
  dirtyFiles: number;
  untrackedFiles: number;
  oversizedFiles: OversizedFileEntry[];
  hotspots7d: ChurnHotspotEntry[];
  automations: {
    total: number;
    active: number;
    paused: number;
    broken: number;
    needsRetire: number;
    attentionItems: Array<{ id: string; name: string; status: AutomationStatus; auditNotes?: string }>;
  };
  guardrails: {
    localBranchesOk: boolean;
    worktreesOk: boolean;
    noHardOversizedFiles: boolean;
    noUnresolvedHotspots: boolean;
    automationsHealthy: boolean;
  };
  externalAudit?: ExternalSchedulerAudit;
}

export interface UncardedCommitSummary {
  sha: string;
  date: string;
  subject: string;
}

export interface SubsystemDigestGroup {
  subsystem: string;
  cards: ChangeCard[];
  totalAdded: number;
  totalDeleted: number;
}

export interface DailyDigestReport {
  date: string;
  generatedAt: string;
  needsDecision: Array<{
    kind: 'card' | 'hotspot' | 'automation';
    severity: 'red' | 'yellow';
    title: string;
    detail: string;
    actionHint: string;
    refId?: string;
  }>;
  subsystemGroups: SubsystemDigestGroup[];
  uncardedCommits: UncardedCommitSummary[];
  health: RepoHealthSnapshot;
  markdown: string;
  feishuTitle: string;
  feishuMarkdown: string;
}

export interface CleanupPlanReport {
  generatedAt: string;
  mergedLocalBranches: string[];
  staleWorktrees: Array<{ path: string; branch: string }>;
  legacyLaunchAgents: string[];
  failingOpenClawJobs: Array<{ name: string; consecutiveErrors: number }>;
  commands: string[];
  markdown: string;
}
