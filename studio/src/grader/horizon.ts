import { clearedGate } from '../core/run-progress.js';
import type { ArmRunState, RunState, TaskRunRecord } from '../core/types.js';

export type ExitReason = 'task_failed' | 'cap_reached' | 'budget_exceeded' | 'stopped_by_operator';
export const lastMerge = (arm: ArmRunState) => arm.tasks.findLast(t => t.postCommit)?.postCommit ?? null;
export function attempted(task: Pick<TaskRunRecord, 'status' | 'startedAt' | 'preCommit' | 'postCommit' | 'turns'>) {
  // The attempt number survives retries. Only the current delivery counts.
  return !!(task.startedAt || task.turns || task.preCommit || task.postCommit || ['passed', 'failed'].includes(task.status));
}

// Prefer recorded limits. Only unclassified tool and transport failures need text matching.
export function failureCause(reason: ExitReason | undefined, detail: string) {
  if (reason === 'cap_reached' || reason === 'budget_exceeded') return 'cap_or_timeout';
  if (reason === 'stopped_by_operator') return;
  if (!reason && /timeout|timed out|time budget|turn limit|final handoff|budget|idle stall/i.test(detail)) return 'cap_or_timeout';
  if (/sandbox|denied|permission|disk|daemon|environment|network|infrastructure|transport|ECONN|ENOENT|EPIPE|HTTP (429|5\d\d)/i.test(detail)) {
    return 'env_or_infra';
  }
}

function exitReason(arm: ArmRunState): ExitReason | undefined {
  if (arm.exitReason) return arm.exitReason;
  if (arm.status !== 'failed') return;
  return failureCause(undefined, arm.error ?? '') === 'cap_or_timeout' ? 'cap_reached' : 'task_failed';
}

export function recordHorizon(arm: ArmRunState) {
  const merged = arm.tasks.filter(t => !!t.postCommit).length;
  arm.horizonSurvived = merged;
  arm.incompleteHorizon = merged < arm.tasks.length;
  arm.exitReason = exitReason(arm);
  const tip = lastMerge(arm);
  if (tip) arm.finalHead ??= tip;
}

export function canEvaluate(state: RunState) {
  const arms = Object.values(state.arms);
  return state.status !== 'cancelled' && clearedGate(state) && arms.length > 0 &&
    arms.every(a => a.status === 'completed' || a.status === 'failed' || (a.status === 'cancelled' && a.exitReason === 'stopped_by_operator'));
}

export function compromisedArm(state: Pick<RunState, 'integrityFailures'>, arm: Pick<ArmRunState, 'armId' | 'protectedViolations'>) {
  return !!arm.protectedViolations?.length || !!state.integrityFailures?.some(issue => issue.startsWith(arm.armId + '/'));
}
