import { isLiveRun } from '../../../src/core/run-progress';
import { trackLabel } from '../../../src/core/track-identity';
import type { RunState } from '../types';

export const matchesRun = (run: RunState, q: string) => [run.runId, trackLabel(run), run.trackTitle, run.meta?.name, run.config.cohortId,
  ...(run.meta?.tags ?? []), run.meta?.notes].some(v => v?.toLocaleLowerCase().includes(q.trim().toLocaleLowerCase()));

export const runStatuses = ['created', 'gating', 'running', 'paused', 'grading', 'completed', 'failed', 'cancelled'] as const satisfies readonly RunState['status'][];

export function filterRuns(runs: RunState[], status: string, search: string, current?: RunState) {
  const visible: RunState[] = [];
  for (const item of runs) {
    const run = current?.runId === item.runId ? current : item;
    const matches = status === 'all' || (status === 'active' ? isLiveRun(run) :
      status === 'blocked' ? run.gateStatus === 'BLOCKED' : run.status === status);
    if (matches && (!search || matchesRun(run, search))) visible.push(run);
  }
  // Preserve catalog order within each group, even when several runs share a timestamp.
  visible.sort((a, b) => Number(isLiveRun(b)) - Number(isLiveRun(a)));
  if (current && !visible.some(run => run.runId === current.runId)) visible.unshift(current);
  return visible;
}
