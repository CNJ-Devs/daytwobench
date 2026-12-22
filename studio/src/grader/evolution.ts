import { deliveryCost } from './epochs.js';
import { publicOutput } from '../core/public-output.js';
import { alternatives, gitDiffPattern, isGitOid } from '../core/patterns.js';
import type { ProcessEvidence } from './process-metrics.js';
import { historyReader, historyPatch } from '../core/git.js';
import type { ArmRunState, ArmVerdict, ExamManifest, TaskRunRecord } from '../core/types.js';
import type { Causality, Evolution, Observation, Regression, TaskRow } from '../core/analysis-model.js';
import { failureCause, lastMerge } from './horizon.js';

type Span = [number, number];
type Hunk = { start: number; old: number; added: number };

// Half-open, zero-based intervals in the previous tree. Move intervals around
// insertions and deletions without allocating one object per line of a large seed.
export function trackLines(previous: Span[], hunks: Hunk[]) {
  let offset = 0, rewritten = 0, additions = 0;
  const output: Span[] = [];
  let next = 0;
  for (const h of hunks) {
    const end = h.start + h.old;
    while (next < previous.length && previous[next][0] < end) {
      const [a, b] = previous[next];
      if (a < h.start) output.push([a + offset, Math.min(h.start, b) + offset]);
      rewritten += Math.max(0, Math.min(end, b) - Math.max(a, h.start));
      if (b > end) { previous[next] = [end, b]; break; }
      next++;
    }
    if (h.added) output.push([h.start + offset, h.start + offset + h.added]);
    additions += h.added;
    offset += h.added - h.old;
  }
  for (; next < previous.length; next++) output.push([previous[next][0] + offset, previous[next][1] + offset]);
  return { ranges: output, rewritten, additions };
}

const source = new RegExp('\\.(?:' + alternatives(
  /[cm]?[tj]sx?|pyi?|go|rs|java|kt|swift|rb|lua|lean|sol|[ch](?:pp|xx)?|cs|php|scala|exs?|hs/,
  /sh|bash|zsh|html?|css|scss|vue|svelte|sql|dart|zig|r|clj|v|tla|ml|fs|jl|pl|m/,
) + ')$', 'i');
type DeliveryCommit = Pick<TaskRunRecord, 'taskId' | 'preCommit' | 'postCommit'>;
function changes(repo: string, tasks: DeliveryCommit[]) {
  const read = historyReader(repo);
  const lineage = new Map<string, Span[]>();
  const files = new Map<string, string[]>();
  let earlierAdditions = 0, rewritten = 0;
  for (const [index, t] of tasks.entries()) {
    if (!t.postCommit || !t.preCommit) continue;
    if (![t.postCommit, t.preCommit].every(isGitOid)) throw new Error('Invalid task commit.');
    const entries = read(['log', '-1', '--first-parent', '--diff-merges=first-parent', '--format=', '--numstat', '-z',
      '--no-renames', '--no-textconv', '--no-ext-diff', t.postCommit, '--']).split('\0').filter(Boolean);
    const changed = entries.map(entry => entry.replace(/^(?:\d+|-)\t(?:\d+|-)\t/, ''));
    files.set(t.taskId, changed);
    const patch = read(['diff', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
      '--raw', '-z', '--patch', '-U0', t.preCommit, t.postCommit, '--']);
    if (!patch) {
      if (changed.length) throw new Error('Task diff differs from the first-parent history.');
      continue;
    }
    const boundary = patch.indexOf('\0\0');
    if (boundary < 0) throw new Error('Task diff differs from the first-parent history.');
    const rawEntries = patch.slice(0, boundary).split('\0');
    const diffs = patch.slice(boundary + 2).split(gitDiffPattern).slice(1);
    let next = 0, idx = 0;
    for (let i = 0; i < rawEntries.length;) {
      const meta = rawEntries[i++].split(' ');
      const file = rawEntries[i++];
      const status = meta.at(-1)!;
      if (file !== changed[idx++]) throw new Error('Task diff differs from the first-parent history.');
      const oldMode = meta[0]?.slice(1);
      const newMode = meta[1];
      // A file type change emits a deletion and an addition for one raw entry.
      const parts: [string | undefined, string | undefined][] = status === 'T'
        ? [[oldMode, diffs[next++]], [newMode, diffs[next++]]]
        : [[status === 'D' ? oldMode : newMode, diffs[next++]]];
      if (!source.test(file)) continue;
      for (const [mode, raw] of parts) {
        if (raw === undefined) throw new Error('Task diff differs from the first-parent history.');
        if (mode === '120000') continue;
        const section = historyPatch(read, t.preCommit, t.postCommit, raw, file);
        const hunks = [...section.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/gm)].map(m => ({
          start: Number(m[1]) - (m[2] === '0' ? 0 : 1), old: Number(m[2] ?? 1), added: Number(m[3] ?? 1),
        }));
        const result = trackLines(lineage.get(file) ?? [], hunks);
        lineage.set(file, result.ranges);
        if (index < tasks.length - 1) earlierAdditions += result.additions;
        rewritten += result.rewritten;
      }
    }
    if (idx !== changed.length || next !== diffs.length) throw new Error('Task diff differs from the first-parent history.');
  }
  return { files, selfReworkChurn: { earlierAdditions, rewritten, ratio: earlierAdditions ? rewritten / earlierAdditions : null } };
}

export type Trace = Map<string, Map<string, boolean>>;
export function regressionOrder(a: Regression, b: Regression) {
  if (a.taskId !== b.taskId) return a.taskId < b.taskId ? -1 : 1;
  return a.assertionId === b.assertionId ? 0 : a.assertionId < b.assertionId ? -1 : 1;
}

export function recordReplay(trace: Trace, sourceId: string, at: string, rows: { id: string; passed: boolean }[]) {
  for (const row of rows) {
    const key = JSON.stringify([sourceId, row.id]);
    const points = trace.get(key) ?? new Map<string, boolean>();
    points.set(at, row.passed);
    trace.set(key, points);
  }
}

// Only compare a source assertion with its last eligible delivery. Intermediate breaks stay in the trace.
export function terminalRegressions(trace: Trace, finalTask?: string) {
  let regressionFailures = 0, regressionTotal = 0;
  if (finalTask) for (const [key, points] of trace) {
    const [source] = JSON.parse(key) as [string, string];
    if (source === finalTask || !points.get(source) || !points.has(finalTask)) continue;
    regressionTotal++;
    if (!points.get(finalTask)) regressionFailures++;
  }
  return { regressionFailures, regressionTotal };
}

// Binary search the monotonic predicate "there is a pass in this suffix".
// The dense, existing replay history handles repairs followed by a second break.
// Re-run only the midpoint probes, using the evaluation context of each merge.
export async function lastBreak(values: boolean[], probe: (index: number) => Promise<boolean>) {
  if (!values[0] || values.at(-1) !== false) return;
  const suffix = [...values];
  for (let i = suffix.length - 2; i >= 0; i--) suffix[i] ||= suffix[i + 1];
  let lo = 0, hi = values.length - 1, probes = 0;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const observed = await probe(mid);
    probes++;
    if (observed !== values[mid]) throw new Error('Regression replay was not deterministic.');
    if (observed || suffix[mid + 1]) lo = mid;
    else hi = mid;
  }
  return { index: hi, probes };
}

// Both grading and replay derive these observations from the same verified
// commit sequence and assertion trace. Delivery timings and tool logs are separate.
export async function historyEffects<T extends DeliveryCommit>(repo: string, records: T[], manifest: ExamManifest,
  trace: Trace, probe: (at: T, sourceId: string, assertion: string) => Promise<boolean>, compromised = false) {
  const tasks = records.filter(t => t.postCommit);
  const positions = new Map(tasks.map((t, i) => [t.taskId, i]));
  const history = compromised
    ? { files: new Map<string, string[]>(), selfReworkChurn: { earlierAdditions: 0, rewritten: 0, ratio: null } }
    : changes(repo, tasks);
  const epochs = new Map(manifest.epochs?.flatMap(e => e.taskIds.map(id => [id, e.id] as const)));
  const regressions = new Map<string, Regression[]>();
  const causality: Causality[] = [];
  if (!compromised) for (const [key, points] of trace) {
    const [taskId, assertionId] = JSON.parse(key) as [string, string];
    const start = positions.get(taskId);
    if (start === undefined || !points.get(taskId)) continue;
    const commits = tasks.slice(start);
    for (const t of commits.slice(1)) {
      if (points.get(t.taskId) !== false) continue;
      const failures = regressions.get(t.taskId) ?? [];
      failures.push({ taskId, assertionId });
      regressions.set(t.taskId, failures);
    }
    if (points.get(commits.at(-1)!.taskId) !== false || commits.some(t => !points.has(t.taskId))) continue;
    const broken = await lastBreak(commits.map(t => points.get(t.taskId)!), i => probe(commits[i], taskId, assertionId));
    if (!broken) continue;
    const culprit = commits[broken.index];
    causality.push({ taskId, assertionId, culpritTaskId: culprit.taskId, commit: culprit.postCommit!,
      files: history.files.get(culprit.taskId) ?? [], crossingEpochs: epochs.get(taskId) !== epochs.get(culprit.taskId), probes: broken.probes });
  }
  // Graders may return the same assertions in a different order on replay.
  for (const failures of regressions.values()) failures.sort(regressionOrder);
  causality.sort(regressionOrder);
  const mean = (ids: string[]) => {
    const values = ids.map(id => history.files.get(id)?.length).filter((n): n is number => n != null);
    return values.length ? values.reduce((sum, n) => sum + n, 0) / values.length : null;
  };
  return { history, epochs, regressions, causality, blastRadius: mean(records.map(t => t.taskId)),
    byEpoch: (manifest.epochs ?? []).map(e => ({ epoch: e.id, blastRadius: mean(e.taskIds) })) };
}

export function repairOutcomes(rounds: ArmVerdict['rework']['rounds']) {
  const repairs = new Map<string, Observation['rework']>();
  for (const { taskId, passed } of rounds) {
    if (repairs.get(taskId) !== 'fixed') repairs.set(taskId, passed ? 'fixed' : 'failed');
  }
  return repairs;
}

export function taskCauses(row: TaskRow, observation: Observation, reason: ArmVerdict['exitReason'],
  protectedViolation: boolean, culprit: boolean, residual: boolean, failure = row.error ?? '') {
  const causes: Observation['causes'] = [];
  if (protectedViolation) causes.push('protected_violation');
  if (!row.passed && observation.attempted) {
    if (row.assertions.some(a => !a.passed)) {
      if (observation.expectsOwnerDecision && !observation.asked) causes.push('unasked_ambiguity');
      causes.push('assertion_failed');
    } else {
      const cause = failureCause(reason, failure);
      if (cause) causes.push(cause);
    }
  }
  if (culprit) causes.push('regression_introduced');
  if (residual) causes.push('cleanup_residual');
  return causes;
}

export async function analyzeEvolution(evidence: ProcessEvidence, arm: ArmRunState, manifest: ExamManifest,
  verdict: ArmVerdict, trace: Trace, probe: (at: TaskRunRecord, sourceId: string, assertion: string) => Promise<boolean>,
  publicRoot?: string) {
  const { compromised, patterns } = evidence;
  const effects = await historyEffects(arm.repoDir, arm.tasks, manifest, trace, probe, compromised);
  const { history, epochs, regressions, causality } = effects;
  const results = verdict.delivery.taskResults;
  const last = lastMerge(arm);
  const culprits = new Set(causality.map(c => c.culpritTaskId));
  const repairs = repairOutcomes(verdict.rework.rounds);
  for (const [index, task] of manifest.tasks.entries()) {
    const rec = arm.tasks[index];
    const row = results[task.id], asked = evidence.asked.has(task.id);
    const o: Observation = {
      title: task.title, tags: task.tags, epoch: epochs.get(task.id), expectsOwnerDecision: task.expectsOwnerDecision,
      ...deliveryCost(rec), asked,
      filesTouched: history.files.get(task.id)?.length ?? null, patterns: patterns.get(task.id) ?? [], causes: [],
      regressions: regressions.get(task.id) ?? [], rework: repairs.get(task.id) ?? 'none',
    };
    const failure = publicOutput(row.error ?? '', publicRoot ?? '');
    o.causes = taskCauses(row, o, rec.postCommit ? undefined : arm.exitReason, !!rec.protectedViolations?.length,
      culprits.has(task.id), !!last && rec.postCommit === last && !verdict.cleanup.passed && !compromised, failure);
    row.observation = o;
  }
  if (!compromised) verdict.evolution = evolutionSummary(verdict.epochs, effects);
}

export function evolutionSummary(epochs: ArmVerdict['epochs'],
  { history, causality, blastRadius, byEpoch }: Awaited<ReturnType<typeof historyEffects>>): Evolution {
  const groups = epochs ?? [];
  const multiple = groups.length >= 2;
  const factor = (k: 'uncachedTokens' | 'elapsedMs') => {
    if (!multiple) return null;
    const base = groups[0].means[k], end = groups.at(-1)!.means[k];
    return base && end != null ? end / base : null;
  };
  return { marginalMaintenanceTax: { tokenMultiplier: factor('uncachedTokens'), timeMultiplier: factor('elapsedMs'),
    blastRadius, byEpoch },
    selfReworkChurn: history.selfReworkChurn, regressionCausality: causality };
}
