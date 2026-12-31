export type ChangeTier = 0 | 1 | 2 | 3;

export type AutomationStatus = 'active' | 'paused' | 'needs_retire' | 'broken';

export type ChangeCardStatus = 'pending_review' | 'approved' | 'rejected' | 'reverted' | 'auto_merged';

export type GateVerdict = 'pass' | 'escalate_tier2' | 'block_tier3' | 'reject_invalid' | 'reject_drift';

export type LifecycleStage = 'proposed' | 'pilot' | 'active' | 'review' | 'paused' | 'retired';

export type ControlMode = 'native' | 'gate' | 'passive' | 'retired';

export type MisfirePolicy = 'skip' | 'coalesce';

export type FocusMode = 'build' | 'stabilize' | 'freeze';

export type RequirementSource = 'feishu' | 'web' | 'github_issue' | 'cli';

export type RequirementStatus =
  | 'queued'
  | 'preflight_blocked'
  | 'running'
  | 'verifying'
  | 'awaiting_approval'
  | 'approved'
  | 'merging'
  | 'merged'
  | 'rejected'
  | 'failed'
  | 'rolled_back';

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
  critical?: boolean;
  controlMode?: ControlMode;
  goalIds?: string[];
  expectedMaxIntervalMin?: number;
  misfirePolicy?: MisfirePolicy;
  idleDaysToDegrade?: number;
  lifecycleStage?: LifecycleStage;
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
  decidedBy?: string;
  decisionId?: string;
  decisionNote?: string;
  requirementId?: string;
  githubPrUrl?: string;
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
  focus?: IterationFocus | null;
  requireVerifiedDecision?: boolean;
}

export interface FocusItem {
  id: string;
  title: string;
  weight: number;
  subsystems: string[];
  goalIds: string[];
}

export interface NonGoalRule {
  pattern?: string;
  description: string;
}

export interface IterationFocus {
  id?: number;
  weekOf: string;
  mode: FocusMode;
  focuses: FocusItem[];
  nonGoals: NonGoalRule[];
  weeklyBudgetUsd: number;
  dailyBatchLimit: number;
  notes?: string;
  updatedBy: string;
  sourceChannel: string;
  createdAt: string;
}

export interface AutomationTaskState {
  taskId: string;
  desiredState: 'active' | 'paused' | 'retired';
  lifecycleStage: LifecycleStage;
  critical: boolean;
  pausedReason?: string | null;
  pausedBy?: string | null;
  pausedAt?: string | null;
  consecutiveFailures: number;
  circuitOpen: boolean;
  circuitOpenedAt?: string | null;
  lastRunId?: string | null;
  lastRunAt?: string | null;
  lastStatus?: string | null;
  lastError?: string | null;
  lastSummary?: string | null;
  zeroOutputStreak: number;
  pilotStartedAt?: string | null;
  updatedAt: string;
}

export interface AutomationRunRecord {
  runId: string;
  taskId: string;
  schedulerType: 'in-app-cron' | 'dual-loop' | 'cli' | 'github-sync' | 'manual';
  triggerSource: 'schedule' | 'manual' | 'feishu' | 'web' | 'github_issue' | 'requirement';
  status: 'running' | 'success' | 'skipped' | 'failed' | 'timeout' | 'blocked';
  startedAt: string;
  finishedAt?: string | null;
  durationMs?: number | null;
  tokenInput?: number;
  tokenCachedInput?: number;
  tokenOutput?: number;
  tokenCostUsd?: number;
  filesChanged?: number;
  outputCount?: number;
  isZeroOutput?: boolean;
  changeCardId?: string | null;
  focusId?: string | null;
  requirementId?: string | null;
  summary?: string | null;
  errorClass?: string | null;
  errorMessage?: string | null;
  artifactUri?: string | null;
  metrics?: Record<string, unknown>;
}

export interface RequirementJob {
  id: string;
  title: string;
  description: string;
  source: RequirementSource;
  requester: string;
  feishuChatId?: string | null;
  feishuMessageId?: string | null;
  githubIssueNumber?: number | null;
  githubIssueUrl?: string | null;
  githubPrNumber?: number | null;
  githubPrUrl?: string | null;
  focusId?: string | null;
  subsystem: string;
  estimatedTier: ChangeTier;
  status: RequirementStatus;
  branchName?: string | null;
  dualLoopRunId?: string | null;
  changeCardRef?: string | null;
  commitSha?: string | null;
  rollbackSha?: string | null;
  allowedPaths: string[];
  acceptanceCriteria: string[];
  resultSummary?: string | null;
  errorMessage?: string | null;
  verification?: Record<string, unknown>;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  updatedAt: string;
}

export interface RemoteCommandRecord {
  idempotencyKey: string;
  actionId: string;
  actionType: string;
  actor: string;
  channel: string;
  targetId?: string | null;
  targetHash?: string | null;
  expiresAt: string;
  status: 'processing' | 'succeeded' | 'failed' | 'expired_while_offline' | 'rejected';
  result?: Record<string, unknown> | null;
  errorMessage?: string | null;
  createdAt: string;
  finishedAt?: string | null;
}

export interface AuditDecisionRecord {
  decisionId: string;
  eventType: string;
  actor: string;
  channel: string;
  targetType: string;
  targetId: string;
  decision: string;
  note?: string | null;
  payload?: Record<string, unknown>;
  createdAt: string;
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
  unregisteredSidecars?: string[];
  missingEntryPoints?: Array<{ id: string; entryPoint: string }>;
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
