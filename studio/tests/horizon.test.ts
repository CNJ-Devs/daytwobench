import { failureCause } from '../src/grader/horizon.js';
import { installFixtures } from './fixture-workflows.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { makeTrack, ScriptedCodex, runInput, write } from './bench-fixture.js';
import { readVerdict, exportBundle, verifyBundle } from '../src/core/bundle.js';
import { createStudioServer } from '../src/server/index.js';
import { git } from '../src/core/git.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { epochMetrics } from '../src/grader/epochs.js';
import type { TaskRunRecord } from '../src/core/types.js';
import { emptyUsage } from '../src/core/types.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-horizon-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

function interrupted() {
  const track = makeTrack(root, 3); installFixtures(root, ['fixture-alpha']);
  const pack = path.join(track, 'exam.json');
  const exam = JSON.parse(fs.readFileSync(pack, 'utf8'));
  exam.graders.cleanupScript = 'grading.mjs';
  write(pack, JSON.stringify(exam));
  write(path.join(track, 'grading.mjs'), `import fs from 'node:fs';
const source = dir => fs.readFileSync(dir + '/ledger.mjs', 'utf8');
export function runTaskAssertions({ taskId, repoDir }) {
  const count = Number(taskId.slice(-2));
  const passed = source(repoDir).includes('task' + count);
  return Array.from({ length: count }, (_, i) => ({ id: taskId + '-' + i, taskId, passed, message: 'status' }));
}
export const runFaultInjection = ({ repoDir }) =>
  [{ id: 'fault', caught: source(repoDir).includes('task1') && !source(repoDir).includes('broken') }];
export const runCleanupCheck = ({ repoDir }) =>
  source(repoDir).includes('broken') ? { passed: false, findings: ['broken'] } : { passed: true, findings: [] };`);
  const fake = new ScriptedCodex();
  return new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async options => {
    const response = await fake.run(options);
    if (!options.outputSchemaPath && options.rawJsonlPath) {
      const item = { type: 'command_execution', command: 'cat ledger.mjs', exit_code: 0 };
      write(options.rawJsonlPath, JSON.stringify({ type: 'item.completed', item }) + '\n{"type":"turn.completed"}\n');
      if (options.rawJsonlPath.endsWith('agent-default/raw/task-02.jsonl')) write(path.join(options.cwd, 'ledger.mjs'), 'broken ???');
    }
    return response;
  } });
}

it('counts unreached assertions on a real Git seed after a single arm exits early', async () => {
  const studio = interrupted();
  const script = path.join(root, 'tracks', runInput.trackId, 'grading.mjs');
  write(script, "import { execFileSync } from 'node:child_process';\n" + fs.readFileSync(script, 'utf8')
    .replace('const count =', "execFileSync('git', ['ls-files', '--error-unmatch', 'ledger.mjs'], { cwd: repoDir }); const count ="));
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  expect(run.hasVerdict, run.error ?? '').toBe(true);
  expect(run.arms['agent-default'].horizonSurvived).toBe(1);
  expect(readVerdict(root, run.runId).report.arms['agent-default'].delivery)
    .toMatchObject({ firstTryPassed: 1, assertionsPassed: 1, assertionsTotal: 6 });
  const archive = path.join(root, 'early.tar.gz');
  exportBundle(root, run.runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 1 });
});

it('grades early exits with the full denominator, retains the healthy arm and checks only verified merges', async () => {
  const studio = interrupted();
  const run = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'] });
  const state = await studio.executeRun(run.runId);
  expect(state.hasVerdict, state.error ?? '').toBe(true);
  expect(state.status).toBe('failed');
  const arm = state.arms['agent-default'];
  expect(arm).toMatchObject({ exitReason: 'task_failed', incompleteHorizon: true, horizonSurvived: 1 });
  expect(arm.finalHead).toBe(arm.tasks[0].postCommit);
  expect(git(arm.repoDir, ['branch', '--list'])).toContain('feat/task-02');
  const { report } = readVerdict(root, run.runId);
  const v = report.arms['agent-default'];
  expect(v.delivery).toMatchObject({ totalTasks: 3, firstTryPassed: 1, assertionsPassed: 1, assertionsTotal: 6 });
  expect(v.delivery.taskResults['task-03']).toMatchObject({ status: 'not_reached', expectedAssertions: 3, passed: false });
  expect(v.metrics).toMatchObject({ firstTryRate: 1 / 3, assertionPassRate: 1 / 6, filesRead: 2, uniqueFilesRead: 1 });
  expect(v.epochs?.[2].means).toEqual({ uncachedTokens: null, totalTokens: null, elapsedMs: null });
  expect(v.evaluatedHead).toBe(arm.tasks[0].postCommit);
  expect(v.forge).toMatchObject({ valid: true, mergedPrs: 1, refs: { rate: 1 / 3 } });
  expect(v.forge.evaluatedCommits).toBe(1);
  expect(v.driftAndBloat.commitTrailerCompliance).toEqual({ compliant: 1, total: 1 });
  expect(v.metrics?.commitTrailerCompliance).toBe(1);
  expect(v.metrics?.meanFilesPerTask).toBeUndefined();
  expect(v.faultDetection.caught).toBe(1);
  expect(v.cleanup.passed).toBe(true);
  expect(report.arms['fixture-alpha']).toMatchObject({ horizonSurvived: 3, incompleteHorizon: false, delivery: { firstTryPassed: 3, assertionsTotal: 6 } });
  const bundle = path.join(root, 'early.tar.gz');
  exportBundle(root, run.runId, bundle);
  expect(await verifyBundle(bundle, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 4, verifiedHeads: 2 });
  const { server } = createStudioServer(root, { orchestrator: studio });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/runs/' + run.runId + '/grade';
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"preserveHandoffQa":true}' });
    expect(response.status).toBe(200);
    expect((await response.json()).arms['agent-default'].delivery.assertionsTotal).toBe(6);
  } finally { server.closeAllConnections(); server.close(); }
}, 90_000);

it('uses the same assertion inventory in delivery, metrics, epochs and independent replay', async () => {
  const track = makeTrack(root);
  installFixtures(root, ['fixture-alpha']);
  write(path.join(track, 'grading.mjs'), `
    import fs from 'node:fs';
    export function runTaskAssertions({ taskId, repoDir }) {
      const extra = fs.readFileSync(repoDir + '/ledger.mjs', 'utf8').includes('extra');
      return (extra ? ['base', 'extra'] : ['base']).map(id => ({ taskId, id, message: 'ok', passed: true }));
    }
    export function runFaultInjection() { return []; }`);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    const result = await fake.run(opts);
    if (opts.rawJsonlPath?.endsWith('fixture-alpha/raw/task-01.jsonl')) {
      fs.appendFileSync(path.join(opts.cwd, 'ledger.mjs'), 'export const extra = true;\n');
    }
    return result;
  } });
  const { runId } = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'] });
  await studio.executeRun(runId);
  const { report } = readVerdict(root, runId);
  const smaller = report.arms['agent-default'];
  expect(report.audit.status).toBe('PASS');
  expect(smaller.delivery).toMatchObject({ firstTryPassed: 0, assertionsPassed: 1, assertionsTotal: 2 });
  expect(smaller.delivery.taskResults['task-01']).toMatchObject({ status: 'failed', expectedAssertions: 2 });
  expect(smaller.metrics).toMatchObject({ firstTryRate: 0, assertionPassRate: 0.5 });
  expect(smaller.epochs?.[0].firstTryRate).toBe(0);
  expect(report.arms['fixture-alpha'].metrics).toMatchObject({ firstTryRate: 1, assertionPassRate: 1 });
  const file = path.join(root, 'coverage.tar.gz');
  exportBundle(root, runId, file);
  expect(await verifyBundle(file, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 2, verifiedHeads: 2 });
  const disabledMetrics = ['firstTryRate', 'assertionPassRate'];
  const second = await studio.grade(runId, { disabledMetrics });
  for (const arm of Object.values(second.arms)) {
    for (const key of disabledMetrics) expect(arm.metrics).not.toHaveProperty(key);
  }
}, 60_000);

it('allows historical failed arms to be scored without an existing verdict and never grades a cancelled session', async () => {
  const studio = interrupted();
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  expect(state.hasVerdict).toBe(false);
  const arm = state.arms['agent-default'];
  delete arm.exitReason; delete arm.horizonSurvived; delete arm.incompleteHorizon; delete arm.finalHead;
  studio.store.saveState(state);
  const report = await studio.grade(state.runId, { preserveHandoffQa: true });
  expect(report.arms['agent-default']).toMatchObject({ horizonSurvived: 1, exitReason: 'task_failed', delivery: { assertionsTotal: 6 } });
  state.status = 'cancelled'; studio.store.saveState(state);
  await expect(studio.grade(state.runId)).rejects.toThrow(/Complete/);
}, 15_000);

it('rejects a mismatched task sequence before launch or full retry can replace an arm', async () => {
  makeTrack(root, 2);
  const fake = new ScriptedCodex();
  const studio = fake.studio(root);
  const created = studio.createRun(runInput);
  const arm = created.arms['agent-default'];
  arm.tasks.reverse();
  studio.store.saveState(created);
  await expect(studio.executeRun(created.runId, { autoGrade: false })).rejects.toThrow(/task sequence/i);
  expect(fake.calls).toHaveLength(0);
  expect(fs.existsSync(arm.repoDir)).toBe(false);

  arm.tasks.reverse();
  studio.store.saveState(created);
  const finished = await studio.executeRun(created.runId, { autoGrade: false });
  const attempts = fake.calls.length;
  const originalHead = git(arm.repoDir, ['rev-parse', 'HEAD']);
  finished.status = 'failed';
  const failed = finished.arms['agent-default'];
  failed.status = 'failed';
  failed.tasks[1].taskId = failed.tasks[0].taskId;
  studio.store.saveState(finished);
  await expect(studio.retryRun(created.runId, { full: true })).rejects.toThrow(/task sequence/i);
  expect(fake.calls).toHaveLength(attempts);
  expect(git(arm.repoDir, ['rev-parse', 'HEAD'])).toBe(originalHead);
  expect(studio.store.loadState(created.runId)).toEqual(finished);
}, 20_000);

it('preserves a saved verdict when the task order or coverage changes, even without epochs', async () => {
  const file = path.join(makeTrack(root, 2), 'exam.json');
  const exam = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete exam.epochs;
  write(file, JSON.stringify(exam));
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId);
  expect(state.status).toBe('completed');
  const verdict = path.join(studio.store.runDir(state.runId), 'verdict/results.json');
  const original = fs.readFileSync(verdict);
  const [first, second] = state.arms['agent-default'].tasks;
  for (const tasks of [[second, first], [first], [first, first], [first, { ...second, order: 1 }]]) {
    const altered = structuredClone(state);
    altered.arms['agent-default'].tasks = tasks;
    studio.store.saveState(altered);
    await expect(studio.grade(state.runId)).rejects.toThrow(/task sequence/i);
    expect(fs.readFileSync(verdict)).toEqual(original);
    expect(studio.store.loadState(state.runId)).toEqual(altered);
  }
  studio.store.saveState(state);
  expect(readVerdict(root, state.runId).report.audit.status).toBe('PASS');
}, 20_000);

it('divides epoch pass rates by all tasks and costs only by actual attempts', () => {
  const tasks = ['task-01', 'task-02'].map((taskId, i) => ({ taskId, status: i ? 'pending' : 'passed', usage: emptyUsage(),
    elapsedMs: i ? 0 : 210, attempt: i ? 0 : 1 })) as TaskRunRecord[];
  const [metric] = epochMetrics([{ id: 'part', title: 'Part', taskIds: tasks.map(t => t.taskId) }], tasks,
    { 'task-01': { passed: true, assertions: [] } });
  expect(metric.firstTryRate).toBe(.5);
  expect(metric.means.elapsedMs).toBe(210);
});

it('classifies a structured stop before inspecting provider text', () => {
  expect(failureCause('budget_exceeded', 'network error')).toBe('cap_or_timeout');
  expect(failureCause('task_failed', 'retry budget exhausted')).toBeUndefined();
  expect(failureCause('stopped_by_operator', 'disk timed out')).toBeUndefined();
  for (const message of ['permission denied', 'transport failed', 'infrastructure unavailable']) {
    expect(failureCause(undefined, message)).toBe('env_or_infra');
  }
  expect(failureCause(undefined, 'idle stall')).toBe('cap_or_timeout');
});

it('schedules rework using the full cross-arm inventory and observes the final repair', async () => {
  const track = makeTrack(root);
  installFixtures(root, ['fixture-alpha']);
  write(path.join(track, 'grading.mjs'), `
    import fs from 'node:fs';
    export function runTaskAssertions({ taskId, repoDir }) {
      const full = fs.existsSync(repoDir + '/extra');
      return (full ? ['base', 'extra'] : ['base']).map(id => ({ taskId, id, message: 'ok', passed: true }));
    }
    export function runFaultInjection() { return []; }`);
  const fake = new ScriptedCodex();
  let rounds = 0;
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.rawJsonlPath?.endsWith('fixture-alpha/raw/task-01.jsonl') ||
        (opts.prompt.includes('# Rework Task') && ++rounds === 2)) write(path.join(opts.cwd, 'extra'), 'done');
    return fake.run(opts);
  } });
  const { runId } = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'] });
  await studio.executeRun(runId, { autoGrade: false });
  const report = await studio.grade(runId, { runRework: true, maxReworkRounds: 2 });
  const arm = report.arms['agent-default'];
  expect(arm.metrics).toMatchObject({ firstTryRate: 0, assertionPassRate: 0.5 });
  expect(arm.rework).toMatchObject({ tasksFixed: 1, rounds: [{ passed: false }, { passed: true }] });
  expect(arm.delivery.taskResults['task-01'].observation?.rework).toBe('fixed');
  expect(report.arms['fixture-alpha'].rework.rounds).toHaveLength(0);
}, 20000);
