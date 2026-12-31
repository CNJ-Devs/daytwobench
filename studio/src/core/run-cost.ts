import type { ArmRunState, RunState, TaskRunRecord, TokenUsage } from './types.js';

export function isReworkBorrowedStep(run: RunState, arm: ArmRunState, step: ArmRunState['onboarding'] | TaskRunRecord): boolean {
  if (run.status !== 'grading' || !('taskId' in step)) return false;
  const delivered = arm.status === 'completed' || arm.status === 'failed';
  if (step.status === 'awaiting_human') {
    return step.pendingQuestion?.phase === 'rework' ||
      (delivered && !!(step.postCommit || step.checkpointSha256 || arm.status === 'completed'));
  }
  if (step.status === 'waiting_oracle') {
    return delivered && !!(step.postCommit || step.checkpointSha256 || arm.status === 'completed');
  }
  return false;
}

export function uncachedTokens(usage: TokenUsage) {
  return usage.uncachedInputTokens + usage.outputTokens;
}

export function activeArmMs(arm: ArmRunState, rounds: { elapsedMs: number }[]) {
  // Stage clocks already subtract human waits and transport backoff. The independent examiner is outside the arm.
  return [...arm.tasks, ...rounds].reduce((sum, step) => sum + step.elapsedMs, arm.onboarding.elapsedMs);
}

type Charge = [string | undefined, TokenUsage | undefined];
export function estimateCharges(run: RunState, charges: Charge[]) {
  let known = false, partial = false, usd = 0;
  for (const [model, usage] of charges) {
    if (!usage) continue;
    const price = model && run.pricing && Object.hasOwn(run.pricing, model) && run.pricing[model];
    if (!price) {
      if (usage.totalTokens > 0) partial = true;
      continue;
    }
    known = true;
    usd += (usage.uncachedInputTokens * price.inputPer1M + usage.cachedInputTokens * price.cachedInputPer1M +
      usage.outputTokens * price.outputPer1M) / 1e6;
  }
  return { estimatedUsd: known ? usd : null, partial };
}

export function armTokens(arm: ArmRunState) {
  const steps = [arm.onboarding, ...arm.tasks, arm.interruptedUsage];
  return steps.reduce((s, t) => s + (t?.usage.totalTokens ?? 0) + (t?.routerUsage?.totalTokens ?? 0) +
    (t?.oracleUsage?.totalTokens ?? 0), 0);
}

export function tokenLimit(run: RunState, arm: ArmRunState) {
  return arm.maxTotalTokens ?? run.config.maxTotalTokens;
}

export function estimateRun(run: RunState, now = Date.now()) {
  const arms = Object.values(run.arms), complete = arms.flatMap(a => a.tasks.filter(t => t.status === 'passed'));
  const unfinished = arms.filter(a => ['running', 'onboarding', 'pending'].includes(a.status));
  const counts = unfinished.map(a => a.tasks.filter(t => !['passed', 'failed', 'cancelled'].includes(t.status)).length);
  const slots = Math.max(1, Math.min(unfinished.length, run.config.concurrency));
  const remaining = Math.max(0, ...counts, counts.reduce((a, b) => a + b, 0) / slots);
  const estimate = complete.length ? Math.round(remaining * complete.reduce((s, t) => s + t.elapsedMs, 0) / complete.length) : null;
  const charges: Charge[] = [];
  const activity: { armId: string; taskId: string; silentMs: number; warning: boolean }[] = [];
  for (const arm of arms) {
    const prior = arm.interruptedUsage;
    if (prior) charges.push([run.config.model, prior.usage], [run.profile.router.model, prior.routerUsage],
      [run.profile.owner.model, prior.oracleUsage]);
    for (const task of [arm.onboarding, ...arm.tasks]) {
      charges.push([run.config.model, task.usage], [run.profile?.router.model, task.routerUsage]);
      if ('oracleUsage' in task) charges.push([run.profile?.owner.model, task.oracleUsage]);
      if (!['running', 'waiting_oracle'].includes(task.status) || isReworkBorrowedStep(run, arm, task)) continue;
      const since = task.lastActivityAt ?? ('startedAt' in task ? task.startedAt : arm.startedAt);
      if (!since) continue;
      const silentMs = Math.max(0, now - Date.parse(since));
      activity.push({ armId: arm.armId, taskId: 'taskId' in task ? task.taskId : 'onboarding', silentMs,
        warning: silentMs >= Math.max(1, Math.min(5, run.config.idleStallMinutes || 5)) * 60_000 });
    }
  }
  return { totalTokens: arms.reduce((s, a) => s + armTokens(a), 0), ...estimateCharges(run, charges), etaMs: estimate, activity };
}
