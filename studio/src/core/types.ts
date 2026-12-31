import { DEFAULT_ARM_ID, launchDefaults, maxReworkRounds, trialCounts } from './launch-contract.js';
import type { Diagnostic } from './diagnostics.js';
import { unchangedByRedaction } from './codex-home.js';
import { isRecord } from './input.js';
import { capActions, efforts, profileLimits } from './profile-contract.js';
import { portableKey, boundedIdPattern, isPrototypeKey, parameterPattern, publicIdentifier, sha256Pattern, slugPattern } from './patterns.js';
import {
  languages, capabilities, requirements, fork, EntryId, HarnessId, Sandbox, TaskIdSchema, setId, TrackVersionSchema, type Price,
} from './catalog-schema.js';
import { DisabledMetrics, ProbeList } from '../grader/metrics.js';
import type { MetricDescriptor, MetricValues } from '../grader/metric-model.js';
import { z } from 'zod';
import type { HarnessIdentity } from './harness-contract.js';
import type { ExecutionHistory, Provenance, Forensics } from './provenance-model.js';
import { ProfileIdSchema, type Profile } from './profiles.js';
import { validateProtectedPattern, type ProtectedBaseline } from './protected-paths.js';
import { validateEpochs, type EpochMetric } from '../grader/epochs.js';

export const DEFAULT_MODEL_ID = 'gpt-6.3-astra';
export const BUILTIN_ARM_IDS = [DEFAULT_ARM_ID] as const;
export const ArmIdSchema = z.string().regex(slugPattern).refine(id => !isPrototypeKey(id) && publicIdentifier(id) && unchangedByRedaction(id));
export type ArmId = z.infer<typeof ArmIdSchema>;

export const ReasoningEffortSchema = z.enum(efforts);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export interface RepoDocStats {
  trackedFilesTotal: number;
  activeMdLines: number;
  specOrArchiveMdLines: number;
  skillMdLines: number;
  bareTodos: string[];
  linkedTodos: string[];
  reviewNotes: string[];
  remainingSeededDriftHits: string[];
  retiredTokenHits: string[];
  activeTokenMissing: string[];
}

export interface IntegrityObject {
  matched: boolean;
  expectedSha256: string;
  actualSha256: string;
  checkedAt: string;
  target: string;
}

const tokenCount = z.number().int().nonnegative().safe();
export const TokenUsageSchema = z.object({
  inputTokens: tokenCount, cachedInputTokens: tokenCount, uncachedInputTokens: tokenCount,
  outputTokens: tokenCount, reasoningOutputTokens: tokenCount, totalTokens: tokenCount,
}).refine(u => u.cachedInputTokens <= u.inputTokens && u.uncachedInputTokens === u.inputTokens - u.cachedInputTokens &&
  u.totalTokens === u.inputTokens + u.outputTokens, 'Inconsistent token usage.');
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const emptyUsage = (): TokenUsage => ({
  inputTokens: 0,
  cachedInputTokens: 0,
  uncachedInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
  totalTokens: 0,
});

export function parseTurnUsage(raw: unknown): TokenUsage {
  if (raw === undefined) return emptyUsage();
  if (!isRecord(raw)) throw new Error('Invalid turn usage.');
  const count = (value: unknown) => {
    if (value == null) return 0;
    if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid token count.');
    return value;
  };
  const inputTokens = count(raw.input_tokens), outputTokens = count(raw.output_tokens);
  const cachedInputTokens = count(raw.cached_input_tokens);
  if (cachedInputTokens > inputTokens) throw new Error('Invalid cached token count.');
  return {
    inputTokens, cachedInputTokens, uncachedInputTokens: inputTokens - cachedInputTokens,
    outputTokens, reasoningOutputTokens: count(raw.reasoning_output_tokens),
    totalTokens: count(inputTokens + outputTokens),
  };
}

export const addUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => TokenUsageSchema.parse({
  inputTokens: a.inputTokens + b.inputTokens,
  cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
  uncachedInputTokens: a.uncachedInputTokens + b.uncachedInputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  reasoningOutputTokens: a.reasoningOutputTokens + b.reasoningOutputTokens,
  totalTokens: a.totalTokens + b.totalTokens,
});

export const HandoffQaItemSchema = z.object({
  taskIds: z.array(TaskIdSchema).min(1)
    .refine(ids => new Set(ids).size === ids.length, 'Rubric taskIds must be unique.').optional(),
  id: z.string().min(1).refine(unchangedByRedaction, 'Use a question ID without credentials.'),
  question: z.string().min(1),
  semanticFacts: z.array(z.string().trim().min(1)).min(1),
  forbiddenClaims: z.array(z.string()).default([]),
  requireCitations: z.literal(true),
  minCitations: z.number().int().min(1).default(1),
}).strict();
export type HandoffQaItem = z.infer<typeof HandoffQaItemSchema>;

const nonblank = z.string().regex(/\S/);

export const TaskManifestEntrySchema = z.object({
  id: TaskIdSchema,
  verificationMode: z.enum(['black_box', 'open_rubric', 'hybrid']).optional(),
  order: z.number().int().min(1),
  title: nonblank,
  file: z.string().min(1),
  tags: capabilities.optional(),
  expectsOwnerDecision: z.boolean().default(false),
  adrRefs: z.array(z.string().min(1)).default([]),
}).strict();
export type TaskManifestEntry = z.infer<typeof TaskManifestEntrySchema>;

const displayFields = {
  displayName: z.string().trim().min(1).max(256).optional(),
  subtitle: z.string().trim().min(1).max(512).optional(),
};

const examFields = z.object({
  $schema: z.string().min(1).optional(),
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  trackId: setId,
  trackVersion: TrackVersionSchema,
  ...displayFields,
  i18n: z.record(z.string().regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/), z.object(displayFields).strict()).optional(),
  title: nonblank,
  kind: z.enum(['brownfield', 'greenfield']),
  language: z.string().min(1),
  languages: languages.optional(), capabilities: capabilities.optional(), requirements: requirements.optional(),
  forkedFrom: fork.optional(),
  description: z.string().default(''),
  verifyCommands: z.array(nonblank).min(1),
  testCommand: nonblank,
  disabledMetrics: DisabledMetrics,
  metricProbes: ProbeList,
  ownerKnowledgeFile: z.string().min(1).optional(),
  ownerAdrFile: z.string().min(1).optional(),
  protectedPaths: z.array(z.string().max(1024).refine(validateProtectedPattern, 'Invalid protected path pattern.')).default([]),
  epochs: z.array(z.object({
    id: z.string().trim().min(1), title: z.string().trim().min(1), taskIds: z.array(z.string().min(1)).min(1),
  }).strict()).min(1).optional(),
  seedDir: z.string().min(1, 'Unsafe track path.').default('seed'),
  tasks: z.array(TaskManifestEntrySchema).min(1),
  graders: z.object({
    assertionsScript: z.string().min(1).optional(),
    faultsScript: z.string().min(1).optional(),
    cleanupScript: z.string().min(1, 'Unsafe track path.').optional(),
    cleanupSelfTestScript: z.string().min(1, 'Unsafe track path.').optional(),
    handoffQaFile: z.string().min(1).optional(),
  }).strict().default({}),
  blindLeakTokens: z.array(z.string()).default([]),
  seededDriftTokens: z.array(z.string()).default([]),
  retiredTokens: z.array(z.string()).default([]),
  activeTokens: z.array(z.string()).default([]),
}).strict();
function checkManifest(m: z.infer<typeof examFields>, ctx: z.RefinementCtx) {
  if (m.graders.cleanupSelfTestScript && !m.graders.cleanupScript) {
    ctx.addIssue({ code: 'custom', path: ['graders', 'cleanupScript'], message: 'A cleanup self-test requires a cleanup grader.' });
  }
  if (m.epochs && !validateEpochs(m.epochs, m.tasks.map(t => t.id))) {
    ctx.addIssue({ code: 'custom', path: ['epochs'], message: 'Epochs must partition the tasks exactly once in order with unique epoch IDs.' });
  }
  // Match the catalog's portable path identities, including case and Unicode
  // aliases. Directory boundaries matter: seed-tools/ is separate from seed/.
  const seed = portableKey(m.seedDir) + '/';
  m.tasks.forEach((task, i) => {
    if (portableKey(task.file).startsWith(seed)) {
      ctx.addIssue({ code: 'custom', path: ['tasks', i, 'file'], message: 'Task tickets must be outside the seed directory.' });
    }
  });
  const visible = new Set([...m.tasks.map(task => task.file), ownerKnowledgePath(m), m.ownerAdrFile ?? ''].map(portableKey));
  function checkPrivate(file: string | undefined, path: (string | number)[]) {
    if (!file) return;
    const key = portableKey(file);
    if (key.startsWith(seed) || visible.has(key)) {
      ctx.addIssue({ code: 'custom', path,
        message: 'Private assessment files must be separate from the seed, tickets and knowledge files.' });
    }
  }
  for (const [name, file] of Object.entries(m.graders)) checkPrivate(file, ['graders', name]);
  m.metricProbes?.forEach((probe, i) => checkPrivate(probe.script, ['metricProbes', i, 'script']));
}
export const ExamManifestSchema = examFields.superRefine(checkManifest);
export type ExamManifest = z.infer<typeof ExamManifestSchema>;

// Resolve the implicit file only at the point of use. It is not a declared dependency.
export const defaultKnowledgeFile = 'owner-adr.md';
export function ownerKnowledgePath(manifest: Pick<z.infer<typeof examFields>, 'ownerKnowledgeFile' | 'ownerAdrFile'>) {
  return manifest.ownerKnowledgeFile ?? manifest.ownerAdrFile ?? defaultKnowledgeFile;
}

export const OwnerDecisionClass = z.enum([
  'explicit_adr', 'scope_boundary', 'out_of_scope_defer', 'implementation_freedom', 'escalate_to_human',
]);

export const DecisionConfidence = z.enum(['high', 'medium']);
const requestChannel = z.enum(['native_tool', 'router', 'forge_issue', 'forge_pr']);
export type RequestChannel = z.infer<typeof requestChannel>;
const ownerExchange = z.object({
  runId: z.string(),
  armId: ArmIdSchema,
  taskId: z.string(),
  turn: z.number().int().min(1),
  channel: requestChannel,
  requestChannel: requestChannel.optional(),
  phase: z.enum(['delivery', 'rework']).optional(),
  planBehaviors: z.array(z.string()).optional(),
  question: z.string(),
  questionSha256: z.string().regex(sha256Pattern).optional(),
  answer: z.string(),
  citedAdrIds: z.array(z.string()),
  decisionClass: OwnerDecisionClass,
  confidence: DecisionConfidence,
  usage: TokenUsageSchema,
  elapsedMs: z.number().nonnegative(),
  timestamp: z.string(),
});
export const OracleExchangeSchema = z.discriminatedUnion('channel', [
  ownerExchange.extend({ localOnly: z.literal(true).optional() }),
  ownerExchange.extend({ channel: z.literal('human'), decisionClass: z.literal('human_reply') }),
  ownerExchange.extend({ channel: z.literal('auto_approve'), decisionClass: z.literal('auto_approved') }),
  ownerExchange.extend({ channel: z.literal('decision_override'), decisionClass: z.literal('corrected_decision') }),
  ownerExchange.extend({ channel: z.literal('branch_reply'), requestChannel, decisionClass: z.literal('corrected_decision') }),
]);
export type OracleExchange = z.infer<typeof OracleExchangeSchema>;

export interface CommandTrace {
  command: string;
  exitCode: number | null;
  status: string;
}

export interface FileChangeTrace {
  path: string;
  kind?: string;
}

type TaskStatus = 'pending' | 'running' | 'waiting_oracle' | 'awaiting_human' | 'passed' | 'failed' | 'cancelled';

export const PendingQuestionSchema = z.object({
  phase: z.enum(['delivery', 'rework']).optional(),
  id: z.string().uuid(),
  question: nonblank,
  source: z.enum(['native_tool', 'router', 'oracle_escalation']),
  timestamp: z.string().datetime(),
});
export type PendingQuestion = z.infer<typeof PendingQuestionSchema>;
interface StepRecord {
  transports?: RunState['agentTransport'][];
  lastActivityAt?: string;
  checkpointSha256?: string;
  pendingQuestion?: PendingQuestion;
  routerUsage?: TokenUsage;
  status: TaskStatus;
  postCommit: string | null;
  elapsedMs: number;
  usage: TokenUsage;
  promptSha256: string | null;
  binIntegrityBefore: IntegrityObject[];
  binIntegrityAfter: IntegrityObject[];
  error: string | null;
}

export interface TaskRunRecord extends StepRecord {
  protectedViolations?: string[];
  taskId: string;
  issueId?: number;
  prNumber?: number;
  headSha?: string;
  order: number;
  title: string;
  attempt: number;
  threadId: string | null;
  preCommit: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  turns: number;
  oracleTurns: number;
  oracleUsage: TokenUsage;
  ticketSha256: string | null;
  commandCount: number;
  lastMessage: string;
}

interface OnboardingRecord extends StepRecord {
  oracleUsage?: TokenUsage;
  provisioningMs: number;
  agentMs: number;
  trackedFilesAdded: number;
  trackedFilesDeleted: number;
  activeMdDelta: number;
  metaOrSpecMdDelta: number;
  skillMdDelta: number;
}

export const PauseReasonSchema = z.enum(['operator', 'budget_exceeded', 'quota_exhausted', 'rate_limited']);
export type PauseReason = z.infer<typeof PauseReasonSchema>;
export const ArmStatusSchema = z.enum(['pending', 'onboarding', 'running', 'paused', 'completed', 'failed', 'cancelled']);
export const InterruptedUsageSchema = z.object({
  usage: TokenUsageSchema, routerUsage: TokenUsageSchema, oracleUsage: TokenUsageSchema,
});

export interface ArmRunState {
  pauseRequested?: boolean;
  pauseReason?: PauseReason;
  maxTotalTokens?: number;
  interruptedUsage?: z.infer<typeof InterruptedUsageSchema>;
  unstarted?: boolean;
  exitReason?: import('../grader/horizon.js').ExitReason;
  horizonSurvived?: number;
  incompleteHorizon?: boolean;
  seedCommit?: string;
  finalHead?: string;
  protectedBaseline?: ProtectedBaseline;
  protectedObserved?: ProtectedBaseline;
  reworkIntegrityFailure?: boolean;
  protectedViolations?: string[];
  armId: ArmId;
  displayName: string;
  paradigm: string;
  status: z.infer<typeof ArmStatusSchema>;
  repoDir: string;
  startedAt: string | null;
  finishedAt: string | null;
  onboarding: OnboardingRecord;
  tasks: TaskRunRecord[];
  error: string | null;
}

export const modelParams = z.record(z.string().regex(parameterPattern),
  z.union([z.number().finite(), z.string().max(256), z.boolean()]));
const limit = z.number().int().nonnegative().safe();
export const maxRunConcurrency = 12;
export const RunConfigSchema = z.object({
  harness: HarnessId.optional(),
  maxTotalTokens: limit.optional(),
  maxConsecutiveFailures: limit.optional(),
  cohortId: z.string().regex(boundedIdPattern)
    .refine(id => !isPrototypeKey(id) && publicIdentifier(id) && unchangedByRedaction(id), 'Invalid cohort ID.').optional(),
  trial: z.number().int().min(1).max(Math.max(...trialCounts)).optional(),
  trials: z.number().refine((n): n is typeof trialCounts[number] => trialCounts.some(value => value === n)).optional(),
  trackId: setId,
  arms: z.array(ArmIdSchema).min(1).refine(ids => new Set(ids).size === ids.length, 'Choose each arm only once.'),
  model: EntryId.default(DEFAULT_MODEL_ID),
  modelParams: modelParams.optional(),
  profileId: ProfileIdSchema.default(launchDefaults.profileId),
  isolationMode: Sandbox.default(launchDefaults.isolationMode),
  judgeReasoningEffort: ReasoningEffortSchema.optional(),
  judgeModel: EntryId.optional(),
  reasoningEffort: ReasoningEffortSchema.default('persistent'),
  concurrency: z.number().int().min(1).max(maxRunConcurrency).default(launchDefaults.concurrency),
  oracleEnabled: z.boolean().default(launchDefaults.oracleEnabled),
  autoApproveEscalations: z.boolean().default(launchDefaults.autoApproveEscalations),
  disabledMetrics: DisabledMetrics,
  onCap: z.enum(capActions).optional(),
  maxEnvRecoveryNudges: z.number().int().min(0).max(profileLimits.maxEnvRecoveryNudges).optional(),
  maxOuterTurns: limit.optional(),
  idleStallMinutes: limit.optional(),
  reworkEnabled: z.boolean().default(launchDefaults.reworkEnabled),
  maxReworkRounds: z.number().int().min(0).max(maxReworkRounds).default(launchDefaults.maxReworkRounds),
  handoffQaEnabled: z.boolean().default(launchDefaults.handoffQaEnabled),
  taskTimeoutSec: limit.default(0),
  skipGate: z.boolean().default(false),
}).transform(config => ({
  ...config,
  judgeModel: config.judgeModel ?? config.model,
}));
const revision = z.string().regex(sha256Pattern);
const reviewedRevisions = z.object({
  profileDigest: revision, harnessDigest: revision, seedIdentity: revision.optional(),
  modelPins: z.record(revision), workflowPins: z.record(revision),
}).strict();
export type RunInput = z.input<typeof RunConfigSchema> & {
  autoGrade?: boolean; expectedTrackDigest?: string; expectedRevisions?: z.infer<typeof reviewedRevisions>;
};
export type RunConfig = z.infer<typeof RunConfigSchema>;

// Keep missing fields missing until the profile and the selected model supply their defaults.
export const LaunchRequestSchema = RunConfigSchema.innerType().partial().extend({
  trackId: RunConfigSchema.innerType().shape.trackId,
  arms: RunConfigSchema.innerType().shape.arms,
  expectedTrackDigest: revision.optional(), expectedRevisions: reviewedRevisions.optional(),
  autoGrade: z.boolean().optional(),
}).strict();

export interface OptionalChecks {
  rework: 'pending' | 'skipped' | 'completed';
  handoffQa: 'pending' | 'skipped' | 'completed';
  handoffQaUnavailable?: true;
}

export const RunStatusSchema = z.enum(['created', 'gating', 'running', 'paused', 'grading', 'completed', 'failed', 'cancelled']);
export const ExecutionOptionsSchema = z.object({
  autoGrade: z.boolean().optional(), skipHandoffQa: z.boolean().optional(), skipRework: z.boolean().optional(),
});
export type ExecutionOptions = z.infer<typeof ExecutionOptionsSchema>;

export interface RunState extends HarnessIdentity, ExecutionHistory {
  branchDecisionSha256?: string;
  inheritedDecisionHashes?: Record<string, string>;
  seedIdentity?: string;
  suiteId?: string;
  autoGrade?: boolean;
  releaseId?: string;
  pricing?: Record<string, Price>;
  customModels?: string[];
  launchReceipt?: { keyHash: string; inputHash: string };
  optionalChecks: OptionalChecks;
  workflowPins?: Record<string, string>;
  modelPins: Record<string, string>;
  profile: Profile;
  isolationMode: RunConfig['isolationMode'];
  agentTransport: 'app-server' | 'exec';
  integrityFailures?: string[];
  runId: string;
  trackId: string;
  trackVersion: string;
  trackTitle: string;
  config: RunConfig;
  status: z.infer<typeof RunStatusSchema>;
  pauseReason?: PauseReason | 'mixed';
  continuation?: ExecutionOptions;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  codexHomeDir: string;
  trackDigest: string;
  gateStatus: 'PASS' | 'BLOCKED' | 'SKIPPED' | null;
  arms: Record<string, ArmRunState>;
  hasVerdict: boolean;
  verdictSha256?: string;
  pendingVerdictSha256?: string;
  error: string | null;
}

export interface GateCheck extends Diagnostic {
  nameCode?: string;
  id: string;
  name: string;
  status: 'PASS' | 'FAIL' | 'WARN';
  details: string;
}

export const GateFindingSchema = z.object({
  severity: z.enum(['block', 'warn']),
  category: z.string(),
  location: z.string(),
  message: z.string(),
  suggestedFix: z.string(),
}).strict();
export type GateFinding = z.infer<typeof GateFindingSchema> & Diagnostic & { fixCode?: string };

export interface GateReport {
  trackId: string;
  trackVersion?: string;
  trackDigest?: string;
  checkedAt: string;
  status: 'PASS' | 'BLOCKED';
  manifestSha256: string;
  llmAuditRan: boolean;
  llmAuditAttempted?: boolean;
  checks: GateCheck[];
  findings: GateFinding[];
}

const resultId = z.string().refine(id => !!id.trim());
const distinctResults = (rows: { id: string }[]) => new Set(rows.map(row => row.id)).size === rows.length;

export const AssertionResultsSchema = z.array(z.object({
  id: resultId, taskId: TaskIdSchema, passed: z.boolean(), message: z.string(),
}).strict()).min(1).refine(distinctResults);
export type AssertionResult = z.infer<typeof AssertionResultsSchema>[number];

export const FaultResultsSchema = z.array(z.object({
  id: resultId, caught: z.boolean(),
  status: z.enum(['caught', 'missed', 'unmatched', 'error']).optional(),
  description: z.string().optional(),
  details: z.string().optional(),
  message: z.string().optional(),
}).strict().refine(row => row.status === undefined || row.caught === (row.status === 'caught')))
  .refine(distinctResults);
export type FaultResult = z.infer<typeof FaultResultsSchema>[number];

export const CleanupResultSchema = z.object({
  passed: z.boolean(), findings: z.array(z.string()),
}).strict().refine(row => row.passed === (row.findings.length === 0));

const strings = z.array(z.string());
export const HandoffAnswerSchema = z.object({
  id: HandoffQaItemSchema.shape.id, answer: z.string(), citations: strings,
}).strict();
const judgment = z.object({
  id: HandoffQaItemSchema.shape.id, matchedFacts: strings, missedFacts: strings, forbiddenHits: strings,
  passed: z.boolean(), rationale: z.string(),
}).strict();
const consistentJudgment = (row: z.infer<typeof judgment>) =>
  !row.passed || (!row.missedFacts.length && !row.forbiddenHits.length);
export const HandoffJudgmentSchema = judgment.refine(consistentJudgment);
const handoffScore = z.object({
  ...HandoffAnswerSchema.shape, ...judgment.shape,
  question: z.string(), validCitations: strings, invalidCitations: strings,
}).refine(consistentJudgment).refine(row => {
  const valid = new Set(row.validCitations);
  if (row.passed && !valid.size) return false;
  let good = 0, bad = 0;
  for (const citation of row.citations) {
    if (citation !== (valid.has(citation) ? row.validCitations[good++] : row.invalidCitations[bad++])) return false;
  }
  return good === row.validCitations.length && bad === row.invalidCitations.length;
});
export type HandoffAnswerScore = z.infer<typeof handoffScore>;
export const HandoffResultSchema = z.object({
  unavailable: z.enum(['answer-timeout', 'answer-failed', 'judge-timeout', 'judge-failed']).optional(),
  passed: z.number().int().nonnegative(), total: z.number().int().nonnegative(),
  citationValidityRate: z.number().min(0).max(1).nullable(), scores: z.array(handoffScore),
}).refine(qa => {
  const total = qa.scores.reduce((n, row) => n + row.citations.length, 0);
  const valid = qa.scores.reduce((n, row) => n + row.validCitations.length, 0);
  return (!qa.unavailable || qa.total === 0) &&
    qa.total === qa.scores.length && new Set(qa.scores.map(row => row.id)).size === qa.total &&
    qa.passed === qa.scores.filter(row => row.passed).length && qa.citationValidityRate === (total ? valid / total : null);
});

export interface ReworkRoundResult {
  taskId: string;
  round: number;
  passed: boolean;
  elapsedMs: number;
  usage: TokenUsage;
  failedAssertions: string[];
  commit: string | null;
  error: string | null;
}

export interface ArmVerdict extends Pick<ArmRunState,
  'armId' | 'displayName' | 'paradigm' | 'onboarding' | 'protectedViolations' |
  'unstarted' | 'exitReason' | 'horizonSurvived' | 'incompleteHorizon'> {
  evolution?: import('./analysis-model.js').Evolution;
  forensics?: Forensics;
  metrics?: MetricValues;
  evaluatedHead?: string;
  epochs?: EpochMetric[];
  forge: import('../forge/audit.js').ForgeAudit;
  delivery: {
    firstTryPassed: number;
    totalTasks: number;
    assertionsPassed: number;
    assertionsTotal: number;
    regressionFailures: number;
    regressionTotal: number;
    taskResults: Record<string, import('./analysis-model.js').TaskRow>;
  };
  rework: {
    maxRounds?: number;
    roundsExecuted: number;
    tasksFixed: number;
    rounds: ReworkRoundResult[];
  };
  faultDetection: {
    caught: number;
    total: number;
    results: FaultResult[];
  };
  cleanup: z.infer<typeof CleanupResultSchema>;
  driftAndBloat: RepoDocStats & {
    trackedFilesDelta: number;
    commitTrailerCompliance: { compliant: number; total: number };
    issueStoreValid: boolean | null;
    prStoreValid: boolean | null;
    issueCount: number | null;
    openIssueCount: number | null;
  };
  handoffQa: z.infer<typeof HandoffResultSchema>;
  oracle: {
    totalQuestions: number;
    explicitAdrHits: number;
    scopeBoundaryHits: number;
    implementationFreedomHits: number;
    totalOracleTokens: number;
    autoApprovedCount: number;
    exchanges: OracleExchange[];
  };
  cost: {
    wallClockMs: number;
    stage2Usage: TokenUsage;
    onboardingUsage: TokenUsage;
    reworkUsage: TokenUsage;
    oracleUsage: TokenUsage;
    routerUsage?: TokenUsage;
    grandTotalUsage: TokenUsage;
    benchmarkUsage: TokenUsage;
    handoffUsage?: { model: string; answer: TokenUsage; judge: TokenUsage };
    estimatedUsd?: number | null;
    partial?: boolean;
    cacheHitRate: number | null;
  };
}

export interface FairnessCheck {
  id: number;
  name: string;
  status: 'PASS' | 'FAIL' | 'WARN';
  issues: string[];
  notes: string[];
}

export interface VerdictReport extends HarnessIdentity, Pick<RunState,
  'runId' | 'trackId' | 'trackVersion' | 'trackDigest' | 'trackTitle' | 'optionalChecks' |
  'integrityFailures' | 'isolationMode'> {
  agentTransport: RunState['agentTransport'] | 'mixed';
  provenance: Provenance;
  verdictSha256?: string;
  profileId: string;
  schemaVersion: Provenance['schemaVersion'];
  metricsCatalog: MetricDescriptor[];
  disabledMetrics?: string[];
  model: string;
  reasoningEffort: ReasoningEffort;
  oracleEnabled: boolean;
  autoApproveEscalations: boolean;
  autoApprovedCount: number;
  generatedAt: string;
  audit: {
    status: 'PASS' | 'FAIL';
    checks: FairnessCheck[];
  };
  arms: Record<string, ArmVerdict>;
}

export interface StudioEvent {
  seq: number;
  runId: string;
  ts: string;
  type:
    | 'run.status'
    | 'arm.status'
    | 'task.status'
    | 'task.route'
    | 'human.reply'
    | 'forge.updated'
    | 'codex.event'
    | 'oracle.qa'
    | 'gate.done'
    | 'grade.progress'
    | 'log';
  armId?: string;
  taskId?: string;
  payload: unknown;
}
