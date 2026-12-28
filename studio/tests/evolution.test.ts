import { inspectGitHistory, packGitHistory } from '../src/core/git-evidence.js';
import { reverify } from '../src/grader/reverify.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import * as checkpoint from '../src/engine/checkpoint.js';
import { lastBreak, trackLines } from '../src/grader/evolution.js';
import { exportBundle, readVerdict, verifyBundle } from '../src/core/bundle.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { makeTrack, runInput, ScriptedCodex, write } from './bench-fixture.js';

it('locates the final break even after repairs, within a logarithmic replay budget', async () => {
  for (let n = 2; n <= 10; n++) for (let flags = 0; flags < 2 ** (n - 2); flags++) {
    const values = [true, ...Array.from({ length: n - 2 }, (_, i) => !!(flags & (1 << i))), false];
    const probe = vi.fn(async (i: number) => values[i]);
    const located = await lastBreak(values, probe);
    expect(located?.index).toBe(values.lastIndexOf(true) + 1);
    expect(probe.mock.calls.length).toBeLessThanOrEqual(Math.ceil(Math.log2(n)));
  }
  await expect(lastBreak([true, false, false], async () => true)).rejects.toThrow(/deterministic/);
  expect(await lastBreak([false, true, false], async () => true)).toBeUndefined();
});
it('counts only lines created in earlier tasks across inserts, seed deletions and edits', () => {
  const first = trackLines([], [{ start: 1, old: 0, added: 2 }, { start: 10, old: 1, added: 1 }]);
  expect(first.ranges).toEqual([[1, 3], [12, 13]]);
  const second = trackLines(first.ranges, [{ start: 0, old: 2, added: 0 }, { start: 10, old: 0, added: 1 }, { start: 12, old: 1, added: 2 }]);
  expect(second).toEqual({ ranges: [[0, 1], [8, 9], [11, 13]], rewritten: 2, additions: 3 });
  const middle = trackLines([[0, 6]], [{ start: 3, old: 0, added: 2 }]);
  expect(middle.ranges).toEqual([[0, 3], [3, 5], [5, 8]]);
});

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-evolution-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

it('ties a real regression to its merge, honors evaluation context, preserves task diagnostics and measures churn', async () => {
  const dir = makeTrack(root, 3);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'exam.json'), 'utf8'));
  manifest.tasks[1].tags = ['search'];
  manifest.tasks[1].expectsOwnerDecision = true;
  write(path.join(dir, 'exam.json'), JSON.stringify(manifest));
  write(path.join(dir, 'grading.mjs'), `import fs from 'node:fs';
export function runTaskAssertions({ taskId, repoDir, evaluatedAtTaskId }) {
  const code = fs.readFileSync(repoDir + '/ledger.mjs', 'utf8');
  const at = 'task-0' + (code.match(/export const task/g) || []).length;
  if (at !== evaluatedAtTaskId) throw new Error('Wrong evaluation context');
  const passed = taskId !== 'task-02' && (taskId !== 'task-01' || !code.includes('task1 = false'));
  return [{ taskId, id: 'visibility', passed, message: 'Visible' }];
}
export function runFaultInjection() { return []; }`);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async options => {
    const answer = await fake.run(options);
    if (!options.outputSchemaPath && options.rawJsonlPath?.endsWith('task-02.jsonl')) {
      const filename = path.join(options.cwd, 'ledger.mjs');
      write(filename, fs.readFileSync(filename, 'utf8').replace('task1 = true', 'task1 = false'));
      const item = { type: 'command_execution', command: 'cat ledger.mjs', exit_code: 0 };
      write(options.rawJsonlPath, (JSON.stringify({ type: 'item.completed', item }) + '\n').repeat(3));
    }
    return answer;
  } });
  const state = await studio.executeRun(studio.createRun(runInput).runId);
  expect(state.hasVerdict, state.error ?? '').toBe(true);
  const { report } = readVerdict(root, state.runId);
  const a = report.arms['agent-default'];
  expect(a.delivery).toMatchObject({ regressionFailures: 1, regressionTotal: 1 });
  expect(a.metrics?.regressionFailures).toBe(1);
  const archive = path.join(root, 'terminal.tar.gz');
  exportBundle(root, state.runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 3, replays: 3 });
  const proof = report.provenance.taskCommits[a.armId];
  const bytes = packGitHistory(state.arms[a.armId].repoDir, proof.lastMergedCommit!);
  const history = new Map([[a.armId, inspectGitHistory(bytes, proof)]]);
  const replay = structuredClone(report);
  const recorded = replay.arms[a.armId];
  // Three failed replay observations represent only one regression at the final merge.
  Object.assign(recorded.delivery, { regressionTotal: 3, regressionFailures: 3 });
  await expect(reverify(replay, history, path.join(root, 'tracks'), 'seatbelt')).rejects.toThrow(/Delivery totals/);
  expect(a.evolution).toMatchObject({
    marginalMaintenanceTax: { tokenMultiplier: 3, blastRadius: 1 },
    selfReworkChurn: { earlierAdditions: 3, rewritten: 1, ratio: 1 / 3 },
    regressionCausality: [{ taskId: 'task-01', assertionId: 'visibility', culpritTaskId: 'task-02',
      crossingEpochs: true, files: ['ledger.mjs'], commit: state.arms['agent-default'].tasks[1].postCommit, probes: 1 }],
  });
  expect(a.delivery.taskResults['task-02'].observation).toMatchObject({ tags: ['search'], causes: ['unasked_ambiguity',
    'assertion_failed', 'regression_introduced'], patterns: ['command_loop', 'unverified_finish'] });
  expect(a.delivery.taskResults['task-03'].observation?.regressions).toEqual([{ taskId: 'task-01', assertionId: 'visibility' }]);
}, 20_000);

it('removes a partial assertion checkout immediately when fetching its prefix fails', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const remove = vi.spyOn(fs, 'rmSync');
  const fetch = vi.spyOn(checkpoint, 'checkoutPrefix').mockImplementationOnce(dir => {
    fs.mkdirSync(dir);
    throw new Error('Interrupted checkout');
  });
  await expect(studio.grade(run.runId)).rejects.toThrow('Interrupted checkout');
  expect(remove).toHaveBeenCalledWith(fetch.mock.calls[0][0], { recursive: true, force: true });
});

it('never reuses a checkout for different regression sources at the same midpoint', async () => {
  const dir = makeTrack(root, 3);
  const exam = path.join(dir, 'exam.json');
  const manifest = JSON.parse(fs.readFileSync(exam, 'utf8'));
  manifest.tasks.push({ id: 'task-04', order: 4, title: 'Revise exports', file: 'tickets/4.md' });
  manifest.epochs[2].taskIds.push('task-04');
  write(exam, JSON.stringify(manifest));
  write(path.join(dir, 'tickets/4.md'), 'Revise the monthly export.');
  write(path.join(dir, 'grading.mjs'), `
    export function runTaskAssertions({ taskId, evaluatedAtTaskId }) {
      const passed = evaluatedAtTaskId !== 'task-04' || taskId > 'task-02';
      return ['visibility', 'balance'].map(id => ({ id, taskId, passed, message: id }));
    }
    export function runFaultInjection() { return []; }
  `);
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  expect(state.status, state.error ?? '').toBe('completed');
  const clones = vi.spyOn(checkpoint, 'checkoutPrefix');
  const arm = (await studio.grade(state.runId)).arms['agent-default'];
  const causes = arm.evolution!.regressionCausality;
  expect(causes.map(c => c.taskId).sort()).toEqual(['task-01', 'task-01', 'task-02', 'task-02']);
  expect(causes.every(c => c.culpritTaskId === 'task-04')).toBe(true);
  // One delivery, two historical replays and two cached source probes at task 3.
  const midpoint = state.arms['agent-default'].tasks[2].postCommit;
  const targets = clones.mock.calls.filter(([, , commit]) => commit === midpoint).map(([target]) => target);
  expect(targets).toHaveLength(5);
  expect(new Set(targets).size).toBe(targets.length);
  expect(targets.some(target => fs.existsSync(target))).toBe(false);
});

it('uses one snapshot per task for patterns, command counts and forensic evidence on every grade', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = studio.createRun(runInput);
  const state = await studio.executeRun(runId, { autoGrade: false });
  expect(state.status).toBe('completed');
  const file = path.join(studio.store.runDir(runId), 'arms/agent-default/raw/task-01.jsonl');
  const command = (id: string, command: string) => JSON.stringify({
    type: 'item.completed', item: { type: 'command_execution', command, id, exit_code: 0 },
  });
  const activity = [1, 2, 3].map(n => command(String(n), 'cat ledger.mjs'));
  activity.push(command('4', 'curl https://fixture.invalid'));
  for (let i = 0; i < state.arms['agent-default'].tasks[0].turns; i++) activity.push('{"type":"turn.completed"}');
  write(file, activity.join('\n') + '\n');
  const opened = vi.spyOn(fs, 'openSync');
  const reads = () => opened.mock.calls.filter(([name]) => name === file).length;
  const first = (await studio.grade(runId)).arms['agent-default'];
  expect(first.forensics).toMatchObject({ networkAttempts: 1, traceCoverage: { found: 1, invalid: 0 } });
  expect(first.delivery.taskResults['task-01'].observation?.patterns).toEqual(['command_loop', 'unverified_finish']);
  expect(first.metrics).toMatchObject({ filesRead: 3, uniqueFilesRead: 1, commandsFailed: 0 });
  expect(reads()).toBe(1);

  // A later grade must observe a changed file. Never extrapolate from the valid prefix.
  fs.appendFileSync(file, '{"type":');
  const second = (await studio.grade(runId)).arms['agent-default'];
  expect(second.forensics).toMatchObject({ networkAttempts: 1, traceCoverage: { found: 0, invalid: 1 } });
  expect(second.delivery.taskResults['task-01'].observation?.patterns).toEqual([]);
  expect(second.metrics).not.toHaveProperty('filesRead');
  expect(second.metrics).not.toHaveProperty('commandsFailed');
  expect(reads()).toBe(2);
  write(file, [
    command('before', 'curl https://fixture.invalid'),
    JSON.stringify({ type: { toString: null } }),
    JSON.stringify({ type: 'event_msg', payload: { type: { toString: null } } }),
    command('after', 'cat ledger.mjs'),
  ].join('\n'));
  const third = (await studio.grade(runId)).arms['agent-default'];
  expect(third.forensics?.networkAttempts).toBe(1);
  expect(third.metrics).not.toHaveProperty('filesRead');
  expect(third.metrics).not.toHaveProperty('commandsFailed');
}, 20_000);

it('handles Git file-type changes (status T) without crashing analyzeEvolution', async () => {
  const { historyEffects } = await import('../src/grader/evolution.js');
  const { git, initRepoFromSeed } = await import('../src/core/git.js');
  const { loadExamManifest } = await import('../src/gate/exam-gate.js');
  const manifest = loadExamManifest(makeTrack(root, 1));
  const seed = path.join(root, 'type-seed');
  const repoDir = path.join(root, 'type-repo');
  write(path.join(seed, 'a.ts'), 'export const a = 1;\n');
  write(path.join(seed, 'target.ts'), 'export const t = 1;\n');
  const c0 = initRepoFromSeed(seed, repoDir);
  fs.unlinkSync(path.join(repoDir, 'a.ts'));
  fs.symlinkSync('target.ts', path.join(repoDir, 'a.ts'));
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-qm', 'replace file with symlink']);
  const c1 = git(repoDir, ['rev-parse', 'HEAD']);
  const effects = await historyEffects(repoDir, [{ taskId: 'task-01', preCommit: c0, postCommit: c1 }], manifest, new Map(), async () => false);
  expect(effects.history.files.get('task-01')).toEqual(['a.ts']);
});

it('computes task diagnosis on redacted row.error so studioRoot keywords do not diverge during reverify', async () => {
  const { analyzeEvolution, taskCauses } = await import('../src/grader/evolution.js');
  const { publicOutput } = await import('../src/core/public-output.js');
  const { loadExamManifest } = await import('../src/gate/exam-gate.js');
  const sandboxRoot = path.join(root, 'sandbox-evals', 'studio');
  fs.mkdirSync(sandboxRoot, { recursive: true });
  const manifest = loadExamManifest(makeTrack(sandboxRoot, 1));
  const errorText = 'Failed reading ' + sandboxRoot + '/missing.txt';
  const arm = {
    armId: 'agent-default', repoDir: path.join(sandboxRoot, 'repo'),
    tasks: [{ taskId: 'task-01', status: 'failed', preCommit: null, postCommit: null, startedAt: '2026-01-01T00:00:00Z',
      turns: 1, elapsedMs: 10, usage: { inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      error: errorText }],
  } as unknown as import('../src/core/types.js').ArmRunState;
  const verdict = {
    delivery: { taskResults: { 'task-01': { passed: false, status: 'failed', assertions: [], error: errorText } } },
    rework: { rounds: [] }, cleanup: { passed: false, findings: ['No verified delivery.'] },
  } as unknown as import('../src/core/types.js').ArmVerdict;
  const evidence = { asked: new Set<string>(), patterns: new Map(), metrics: {}, compromised: false };
  await analyzeEvolution(evidence, arm, manifest, verdict, new Map(), async () => false, sandboxRoot);
  const redactedRow = publicOutput(verdict.delivery.taskResults['task-01'], sandboxRoot);
  const expected = taskCauses(redactedRow, redactedRow.observation!, undefined, false, false, false);
  expect(verdict.delivery.taskResults['task-01'].observation!.causes).toEqual(expected);
});
