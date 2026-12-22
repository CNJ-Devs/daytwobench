import { uncachedTokens } from '../core/run-cost.js';
import { attempted } from './horizon.js';
import type { ArmVerdict, TaskRunRecord } from '../core/types.js';

export interface EpochDefinition {
  id: string;
  title: string;
  taskIds: string[];
}

type Costs<T> = { uncachedTokens: T; totalTokens: T; elapsedMs: T };

export interface EpochMetric extends EpochDefinition {
  firstTryPassed: number;
  firstTryRate: number;
  totals: Costs<number>;
  means: Costs<number | null>;
  /** Current per-task mean minus the preceding epoch's per-task mean. */
  delta: Costs<number | null>;
  /** Signed fraction of the preceding mean, or null without a positive base. */
  changeRate: Costs<number | null>;
}

function nonblank(value: string): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The ordered groups must cover every task exactly once, without gaps. */
export function validateEpochs(epochs: EpochDefinition[], taskIds: string[]): boolean {
  if (!Array.isArray(epochs) || !epochs.length || !Array.isArray(taskIds) ||
      new Set(taskIds).size !== taskIds.length) return false;
  const ids = new Set<string>();
  let position = 0;
  for (const epoch of epochs) {
    if (!epoch || !nonblank(epoch.id) || ids.has(epoch.id) || !nonblank(epoch.title) ||
        !Array.isArray(epoch.taskIds) || !epoch.taskIds.length) return false;
    ids.add(epoch.id);
    for (const id of epoch.taskIds) {
      if (!nonblank(id) || id !== taskIds[position++]) return false;
    }
  }
  return position === taskIds.length;
}

function costs<T>(get: (key: keyof Costs<number>) => T): Costs<T> {
  return { uncachedTokens: get('uncachedTokens'), totalTokens: get('totalTokens'), elapsedMs: get('elapsedMs') };
}

export function deliveryCost(task: TaskRunRecord) {
  return { attempted: attempted(task), elapsedMs: task.elapsedMs,
    uncachedTokens: uncachedTokens(task.usage), totalTokens: task.usage.totalTokens };
}

// The delivery verdict includes assertion coverage. A later checkpoint failure
// changes execution status but cannot undo a verified merge.
export function firstTryPassed(row: { passed: boolean } | undefined) {
  return row?.passed === true;
}

export function epochMetrics(
  epochs: EpochDefinition[],
  tasks: TaskRunRecord[],
  taskResults: ArmVerdict['delivery']['taskResults'],
): EpochMetric[] {
  return summarizeEpochs(epochs, tasks.map(task => ({
    taskId: task.taskId, passed: firstTryPassed(taskResults[task.taskId]), ...deliveryCost(task),
  })));
}

export function summarizeEpochs(epochs: EpochDefinition[],
  tasks: (ReturnType<typeof deliveryCost> & { taskId: string; passed: boolean })[]): EpochMetric[] {
  if (!validateEpochs(epochs, tasks.map(task => task.taskId))) {
    throw new Error('Epochs must partition the tasks in order.');
  }
  let position = 0;
  let previous: Costs<number | null> | undefined;
  return epochs.map(({ id, title, taskIds }) => {
    const totals = costs(() => 0);
    let firstTryPassed = 0, attempts = 0;
    for (let i = 0; i < taskIds.length; i++) {
      const task = tasks[position++];
      if (!task.attempted) continue;
      attempts++;
      // Only delivery usage belongs to the task. Output tokens are never cached.
      totals.uncachedTokens += task.uncachedTokens;
      totals.totalTokens += task.totalTokens;
      totals.elapsedMs += task.elapsedMs;
      if (task.passed) firstTryPassed++;
    }
    if (!Object.values(totals).every(value => Number.isFinite(value) && value >= 0)) {
      throw new Error('Epoch costs must be finite and nonnegative.');
    }
    const count = taskIds.length;
    const means = costs(key => attempts ? totals[key] / attempts : null);
    const delta = costs(key => {
      const value = means[key], base = previous?.[key];
      return value == null || base == null ? null : value - base;
    });
    const changeRate = costs(key => {
      const base = previous?.[key], change = delta[key];
      if (base == null || base <= 0 || change == null) return null;
      const rate = change / base;
      return Number.isFinite(rate) ? rate : null;
    });
    previous = means;
    return {
      id, title, taskIds: [...taskIds], firstTryPassed, firstTryRate: firstTryPassed / count,
      totals, means, delta, changeRate,
    };
  });
}
