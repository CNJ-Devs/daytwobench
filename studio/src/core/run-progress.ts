import { armTokens, estimateRun, isReworkBorrowedStep, tokenLimit } from './run-cost.js';
export { isReworkBorrowedStep } from './run-cost.js';
import type { ArmRunState, ExamManifest, OptionalChecks, OracleExchange, RunConfig, RunState, TaskRunRecord } from './types.js';

export function isDeliveredPassed(run: RunState, arm: ArmRunState, step: TaskRunRecord): boolean {
  return step.status === 'passed' || isReworkBorrowedStep(run, arm, step);
}

// Unknown states must not grant permission to prune evidence or collect its release.
export const isTerminalRun = (run: RunState) => ['completed', 'failed', 'cancelled'].includes(run.status);
export const isLiveRun = (run?: RunState) => !!run && ['created', 'gating', 'running', 'grading'].includes(run.status);
export const isActiveStep = (step: Pick<TaskRunRecord, 'status'>) =>
  ['running', 'waiting_oracle', 'awaiting_human'].includes(step.status);

export type RunStep = ArmRunState['onboarding'] | TaskRunRecord;
export const stepId = (step: RunStep) => 'taskId' in step ? step.taskId : 'onboarding';
export function findStep(arm: ArmRunState | undefined, id: string): RunStep | undefined {
  return id === 'onboarding' ? arm?.onboarding : arm?.tasks.find(step => step.taskId === id);
}

// Even an early exit retains the complete sequence, including untouched pending tasks.
// Validate the saved positions before attributing any work or replacing a checkout.
export function matchesTaskSequence(arm: ArmRunState, manifest: ExamManifest) {
  return Array.isArray(arm.tasks) && arm.tasks.length === manifest.tasks.length &&
    manifest.tasks.every(({ id, order }, i) => arm.tasks[i]?.taskId === id && arm.tasks[i].order === order);
}

export function requireRunSequence(state: RunState, manifest: ExamManifest) {
  if (!Object.values(state.arms).every(arm => matchesTaskSequence(arm, manifest))) {
    throw new Error('The saved task sequence differs from the evaluation set.');
  }
}

export function initialChecks(config: RunConfig): OptionalChecks {
  return {
    rework: config.reworkEnabled && config.maxReworkRounds > 0 ? 'pending' : 'skipped',
    handoffQa: config.handoffQaEnabled ? 'pending' : 'skipped',
  };
}

export function clearedGate(run: RunState) {
  return run.gateStatus === 'PASS' || (run.gateStatus === 'SKIPPED' && run.config.skipGate);
}

export function canPauseArm(run: RunState, arm: ArmRunState) {
  return run.status === 'running' && ['pending', 'onboarding', 'running'].includes(arm.status);
}

export function runPauseReason(arms: ArmRunState[]): RunState['pauseReason'] {
  const reasons = new Set(arms.filter(arm => arm.status === 'paused').map(arm => arm.pauseReason));
  return reasons.size > 1 ? 'mixed' : reasons.values().next().value;
}

export function canResumeArm(run: RunState, armId: string) {
  return (run.status === 'running' || run.status === 'paused') && clearedGate(run) && !run.hasVerdict &&
    Object.hasOwn(run.arms, armId) && run.arms[armId].status === 'paused' && !requiresFullRetry(run, armId);
}

export function requiresFullRetry(run: RunState, armId?: string) {
  if (run.integrityFailures?.some(reason => !armId || reason.startsWith(armId + '/'))) return true;
  const targets = armId ? [run.arms[armId]] : Object.values(run.arms);
  return targets.some(arm => arm.reworkIntegrityFailure || arm.protectedViolations?.length ||
    arm.tasks.some(task => task.protectedViolations?.length));
}

export type RunAction = { runId: string; armId?: string; full?: boolean; action: 'cancel' | 'retry' };
export function sameAction(opened: RunAction, current?: RunAction) {
  return current?.runId === opened.runId && current.armId === opened.armId && current.action === opened.action && current.full === opened.full;
}

export function canRetryRun(run: RunState) {
  return ['failed', 'cancelled'].includes(run.status) && clearedGate(run);
}

export function canRetryArm(run: RunState, armId: string, hasReworkRounds?: (armId: string) => boolean): boolean {
  if (!canRetryRun(run) || !Object.hasOwn(run.arms, armId) || run.arms[armId].status === 'completed') return false;
  if (requiresFullRetry(run, armId)) return false;
  // Mirror retryTargets(): an arm cannot be retried independently when a retained
  // damaged sibling has rework integrity damage or prior rework evidence.
  const retainedDamaged = Object.values(run.arms).filter(arm => arm.armId !== armId &&
    (arm.reworkIntegrityFailure || run.integrityFailures?.some(reason => reason.startsWith(arm.armId + '/'))));
  return !retainedDamaged.some(arm => arm.reworkIntegrityFailure ||
    (run.hasVerdict && (hasReworkRounds ? hasReworkRounds(arm.armId) : run.optionalChecks?.rework === 'completed')));
}

// Human replies and unattended decisions do not represent additional Oracle requests.
export const isOracleQuestion = (entry: OracleExchange) =>
  (entry.channel === 'router' || entry.channel === 'native_tool' ||
    entry.channel === 'forge_issue' || entry.channel === 'forge_pr') && !entry.localOnly;

export function pendingQuestions(run: RunState) {
  return Object.values(run.arms ?? {}).flatMap(arm => !arm?.onboarding || !Array.isArray(arm.tasks) ? [] :
    [arm.onboarding, ...arm.tasks].flatMap(step => {
      if (step?.status !== 'awaiting_human' || !step.pendingQuestion) return [];
      return [{ arm, taskId: stepId(step), pending: step.pendingQuestion }];
    }));
}

export function runSummary(run: RunState) {
  return {
    harness: run.harness, harnessVersion: run.harnessVersion, harnessDigest: run.harnessDigest,
    branchedFrom: run.branchedFrom, runId: run.runId, status: run.status, pauseReason: run.pauseReason,
    trackId: run.trackId, trackVersion: run.trackVersion, trackDigest: run.trackDigest,
    gateStatus: run.gateStatus, releaseId: run.releaseId, suiteId: run.suiteId,
    autoApproveEscalations: run.config.autoApproveEscalations === true, hasVerdict: run.hasVerdict, createdAt: run.createdAt, finishedAt: run.finishedAt,
  };
}

export function runLinks(origin: string, runId: string) {
  const page = (tab: string) => origin + '/?tab=' + tab + '&run=' + encodeURIComponent(runId);
  return { live: page('live'), forge: page('forge'), evidence: page('evidence'),
    report: page('evidence') + '&report=1', viewCatalog: origin + '/api/runs/' + encodeURIComponent(runId) + '/view?catalog=1' };
}

// The small status payload is suitable for a chat client. No raw events, agent
// messages, provider configuration, hidden materials or repository paths.
export function runProgress(run: RunState, origin: string, ownedHere: boolean) {
  const links = runLinks(origin, run.runId);
  const all = Object.values(run.arms);
  const pending = pendingQuestions(run).map(({ arm, taskId, pending: q }) => ({
    armId: arm.armId, taskId, id: q.id, phase: q.phase, question: q.question, source: q.source, timestamp: q.timestamp,
    url: links.live + '&arm=' + encodeURIComponent(arm.armId) + '&task=' + encodeURIComponent(taskId),
  }));
  const arms = all.map(arm => ({
    armId: arm.armId, status: arm.status, exitReason: arm.exitReason, horizonSurvived: arm.horizonSurvived, onboarding: arm.onboarding.status, error: arm.error,
    pauseRequested: arm.pauseRequested, pauseReason: arm.pauseReason,
    maxTotalTokens: tokenLimit(run, arm), usedTokens: armTokens(arm),
    passed: arm.tasks.filter(t => isDeliveredPassed(run, arm, t)).length,
    failed: arm.tasks.filter(t => t.status === 'failed').length,
    cancelled: arm.tasks.filter(t => t.status === 'cancelled').length,
    total: arm.tasks.length,
    active: arm.tasks.filter(isActiveStep)
      .map(t => ({ taskId: t.taskId, status: t.status })),
  }));
  const sum = (key: 'total' | 'passed' | 'failed' | 'cancelled') => arms.reduce((n, arm) => n + arm[key], 0);
  const total = sum('total'), passed = sum('passed'), failed = sum('failed'), cancelled = sum('cancelled');
  const terminal = !ownedHere && isTerminalRun(run);
  return {
    schemaVersion: 1, ...runSummary(run), ownedHere, terminal,
    releaseId: run.releaseId ?? run.execution?.releaseId, estimate: estimateRun(run),
    model: run.config.model, isolationMode: run.isolationMode, optionalChecks: run.optionalChecks,
    progress: { total, passed, failed, cancelled, finished: passed + failed + cancelled },
    pending, arms, error: run.error, links,
    url: pending[0]?.url ?? (run.hasVerdict && terminal ? links.evidence : links.live),
  };
}

export type RunProgress = ReturnType<typeof runProgress>;
