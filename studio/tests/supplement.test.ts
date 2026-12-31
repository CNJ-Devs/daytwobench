import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as backoff from '../src/core/backoff.js';
import { git, gitHead } from '../src/core/git.js';
import type { TurnOptions } from '../src/core/harness.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { ProfileStore } from '../src/core/profiles.js';
import { createStudioServer } from '../src/server/index.js';
import { aggregate, selectReports } from '../src/grader/aggregate.js';
import { reportLocales } from '../src/grader/report.js';
import { makeTrack, result, runInput, ScriptedCodex, write } from './bench-fixture.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-supplement-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('grades rework from the commit without ignored files left in the turn workspace', async () => {
  const track = makeTrack(root);
  write(path.join(track, 'seed/.gitignore'), 'repair.txt\n');
  write(path.join(track, 'grading.mjs'), `import fs from 'node:fs';
    export function runTaskAssertions({ repoDir, taskId }) {
      return [{ id: 'repair', taskId, passed: fs.existsSync(repoDir + '/repair.txt'), message: 'Missing repair' }];
    }
    export function runFaultInjection() { return []; }`);
  const script = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.prompt.includes('# Rework Task')) write(path.join(opts.cwd, 'repair.txt'), 'ignored');
    return script.run(opts);
  } });
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const report = await studio.grade(run.runId, { runRework: true, maxReworkRounds: 1 });
  expect(report.arms['agent-default'].rework).toMatchObject({
    roundsExecuted: 1, tasksFixed: 0, rounds: [{ passed: false, failedAssertions: ['repair'], commit: run.arms['agent-default'].tasks[0].postCommit }],
  });
});

it('restores a completed verdict when the operator cancels supplemental rework', async () => {
  makeTrack(root, 1, true);
  const script = new ScriptedCodex('rework-wait');
  const studio = script.studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, oracleEnabled: false }).runId);
  const id = run.runId;
  const verdict = path.join(studio.store.runDir(id), 'verdict/results.json');
  const previous = fs.readFileSync(verdict);
  const state = () => studio.store.loadState(id)!;
  const setup = studio.grade(id, { runRework: true, maxReworkRounds: 1 });
  expect(studio.cancelRun(id)).toBe(true);
  await expect(setup).rejects.toThrow();
  expect(state()).toMatchObject({ status: 'completed', error: run.error, hasVerdict: true });
  const pending = studio.grade(id, { runRework: true, maxReworkRounds: 1 });
  try {
    await vi.waitFor(() => expect(state().arms['agent-default'].tasks[0].status).toBe('awaiting_human'), { timeout: 6000 });
  } finally {
    studio.cancelRun(id);
    await expect(pending).rejects.toThrow();
  }
  expect.soft(state()).toMatchObject({ status: 'completed', error: run.error, hasVerdict: true });
  expect(state().arms['agent-default'].tasks[0]).toMatchObject({ status: 'passed' });
  expect(state().arms['agent-default'].tasks[0].pendingQuestion).toBeUndefined();
  expect(fs.readFileSync(verdict)).toEqual(previous);
  expect(aggregate(selectReports(root, { runs: [id] })).runIds).toEqual([id]);
  script.scenario = 'complete';
  await studio.grade(id, { runRework: true, maxReworkRounds: 1 });
  expect(state().status).toBe('completed');
});

it('keeps Codex sessions within one rework round and removes them before the next round', async () => {
  const track = makeTrack(root, 2);
  const grader = path.join(track, 'grading.mjs');
  write(grader, fs.readFileSync(grader, 'utf8').replace('passed: true', "passed: taskId !== 'task-01'"));
  const script = new ScriptedCodex();
  const homes: string[] = [];
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.rawJsonlPath?.endsWith('/raw/task-02.jsonl')) write(path.join(opts.codexHome, 'sessions/task-02'), 'future');
    if (opts.outputSchemaPath || !path.basename(opts.cwd).startsWith('rw-')) return script.run(opts);
    const home = opts.codexHome;
    const marker = path.join(home, 'sessions/round');
    expect.soft(fs.existsSync(path.join(home, 'sessions/task-02'))).toBe(false);
    expect.soft(fs.existsSync(marker)).toBe(!!opts.resumeThreadId);
    if (!opts.resumeThreadId && homes.length) expect.soft(fs.existsSync(homes.at(-1)!)).toBe(false);
    homes.push(home);
    write(marker, 'current');
    return result(opts.resumeThreadId ? 'COMMIT_MESSAGE: fix: retry delivery' : 'Reviewing the diff.');
  } });
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const future = path.join(run.codexHomeDir, 'sessions/task-02');
  expect(fs.existsSync(future)).toBe(true);
  await studio.grade(run.runId, { runRework: true, maxReworkRounds: 2 });
  expect(homes).toHaveLength(4);
  expect(homes).toEqual([homes[0], homes[0], homes[2], homes[2]]);
  expect(new Set(homes).size).toBe(2);
  expect(homes.some(home => fs.existsSync(home))).toBe(false);
  expect(fs.readFileSync(future, 'utf8')).toBe('future');
}, 30_000);

it('limits every rework round to the delivered Git and Forge prefix', async () => {
  const track = makeTrack(root, 2);
  const grader = path.join(track, 'grading.mjs');
  write(grader, fs.readFileSync(grader, 'utf8').replace('passed: true', "passed: taskId !== 'task-01'"));
  const script = new ScriptedCodex();
  const rounds: { remotes: string; future: boolean; issues: number[]; prs: string[]; prior: boolean }[] = [];
  let futureCommit: string;
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (!opts.prompt.includes('# Rework Task')) return script.run(opts);
    const board = JSON.parse(fs.readFileSync(opts.env!.FORGE_STORE_PATH!, 'utf8'));
    let future = true;
    try { git(opts.cwd, ['cat-file', '-e', futureCommit]); } catch { future = false; }
    const mark = path.join(opts.cwd, 'repair.txt');
    rounds.push({ remotes: git(opts.cwd, ['remote']), future, issues: board.issues.map((i: { id: number }) => i.id),
      prs: board.pullRequests.map((pr: { taskId: string }) => pr.taskId), prior: fs.existsSync(mark) });
    fs.appendFileSync(mark, 'repair\n');
    return result('COMMIT_MESSAGE: fix: revise the first delivery');
  } });
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const arm = run.arms['agent-default'];
  futureCommit = arm.tasks[1].postCommit!;
  expect(futureCommit).toBeTruthy();
  const grade = () => studio.grade(run.runId, { runRework: true, maxReworkRounds: 2 });
  await grade();
  const visible = { remotes: '', future: false, issues: [1], prs: ['task-01'] };
  expect.soft(rounds).toEqual([{ ...visible, prior: false }, { ...visible, prior: true }]);
  const checkpoint = path.join(path.dirname(arm.repoDir), 'checkpoints/forge-after-task-01.json');
  fs.appendFileSync(checkpoint, ' ');
  await expect(grade()).rejects.toThrow(/checkpoint/i);
  expect(rounds).toHaveLength(2);
}, 30000);

function fixture() {
  const track = makeTrack(root);
  write(path.join(track, 'grading.mjs'), `
    import fs from 'node:fs';
    import path from 'node:path';
    export async function runTaskAssertions({ taskId, repoDir, evaluatedAtTaskId }) {
      return [{ taskId, id: 'repair', message: 'Provide the review flag.',
        passed: taskId === evaluatedAtTaskId && fs.existsSync(path.join(repoDir, 'repair.mjs')) }];
    }
    export async function runFaultInjection() { return []; }
  `);
  const script = new ScriptedCodex();
  const calls: string[] = [];
  async function turnRunner(opts: TurnOptions) {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) {
      calls.push('handoff');
      expect(fs.existsSync(path.join(opts.cwd, 'repair.mjs'))).toBe(false);
      return result(JSON.stringify({ answers: [{ id: 'source', answer: 'A ready flag.', citations: ['ledger.mjs:1'] }] }));
    }
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) {
      calls.push('judge:' + opts.model);
      return result(JSON.stringify({ scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
        missedFacts: [], forbiddenHits: [], rationale: 'Matches the checked source.' }] }));
    }
    if (opts.prompt.includes('# Rework Task')) {
      calls.push('rework');
      write(path.join(opts.cwd, 'repair.mjs'), 'export const reviewed = true;\n');
      return result('COMMIT_MESSAGE: fix: include review flag');
    }
    calls.push(opts.blind ? 'route' : 'original');
    return script.run(opts);
  }
  const studio = new BenchOrchestrator(root, undefined, { turnRunner, transport: 'exec' });
  const profiles = new ProfileStore(root);
  const profile = profiles.get('strict-po');
  profiles.create({ ...profile, id: 'patient', loopPolicy: { ...profile.loopPolicy, taskTimeoutSec: 7200, onCap: 'stop' } });
  const state = studio.createRun({ ...runInput, profileId: 'patient', judgeModel: 'gpt-6-luna', maxReworkRounds: 1 });
  profiles.delete('patient');
  return { studio, state, calls };
}

it('supplements both skipped tests from verified commits, preserves the other score, and never repeats a delivery turn', async () => {
  const { studio, state, calls } = fixture();
  const id = state.runId;
  const run = studio.store.runDir(id);
  const initial = await studio.executeRun(id);
  expect(initial.status, initial.error ?? '').toEqual('completed');
  const arm = initial.arms['agent-default'];
  const original = gitHead(arm.repoDir);
  expect(arm.finalHead).toBe(original);
  expect(arm.tasks[0].postCommit).toBe(original);
  expect(initial.config).toMatchObject({ reworkEnabled: false, maxReworkRounds: 1, handoffQaEnabled: false,
    judgeModel: 'gpt-6-luna', taskTimeoutSec: 7200 });
  const current = () => studio.store.loadState(id)!;
  expect(current().optionalChecks).toEqual({ rework: 'skipped', handoffQa: 'skipped' });
  const readReport = () => JSON.parse(fs.readFileSync(path.join(run, 'verdict/results.json'), 'utf8'));
  expect(readReport().optionalChecks).toEqual(current().optionalChecks);
  calls.length = 0;
  const { server } = createStudioServer(root, { orchestrator: studio });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/runs/' + id + '/grade';
  const grade = (options: object) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(options) });
  try {
    expect((await grade({ preserveHandoffQa: true, runRework: true })).status).toBe(400);
    expect((await grade({ runHandoffQa: true })).status).toBe(200);
    expect(calls).toEqual(['handoff', 'judge:gpt-6-luna']);
    const handoff = readReport().arms['agent-default'].handoffQa;
    expect(handoff).toMatchObject({ total: 1, passed: 1, citationValidityRate: 1 });
    expect(current().optionalChecks).toEqual({ rework: 'skipped', handoffQa: 'completed' });
    calls.length = 0;
    const second = await studio.grade(id, { runRework: true });
    expect(calls).toEqual(['rework', 'route']);
    const v = second.arms['agent-default'];
    expect(v.handoffQa).toEqual(handoff);
    expect(v.rework).toMatchObject({ roundsExecuted: 1, tasksFixed: 1 });
    expect(v.delivery.firstTryPassed).toBe(0);
    expect(v.cost.benchmarkUsage.totalTokens).toBe(3 * 4800);
    expect(v.metrics?.totalTokens).toBe(3 * 4800);
    expect(v.cost.routerUsage?.totalTokens).toBe(3 * 4800);
    expect(v.cost.handoffUsage?.answer.totalTokens).toBe(4800);
    expect(v.cost.handoffUsage?.judge.totalTokens).toBe(4800);
    expect(v.cost.grandTotalUsage.totalTokens).toBe(8 * 4800);
    expect(v.cost.wallClockMs).toBe(arm.onboarding.elapsedMs + arm.tasks[0].elapsedMs + v.rework.rounds[0].elapsedMs);
    expect(v.metrics?.wallClockMs).toBe(v.cost.wallClockMs);
    expect(v.forge?.valid).toBe(true);
    expect(v.evaluatedHead).toBe(original);
    expect(gitHead(arm.repoDir)).toBe(original);
    expect(git(arm.repoDir, ['status', '--porcelain'])).toBe('');
    expect(fs.existsSync(path.join(arm.repoDir, 'repair.mjs'))).toBe(false);
    expect(current().config).toEqual(initial.config);
    expect(current().optionalChecks).toEqual({ rework: 'completed', handoffQa: 'completed' });
    calls.length = 0;
    const offline = await studio.grade(id, { preserveHandoffQa: true });
    expect(offline.arms['agent-default'].handoffQa).toEqual(handoff);
    expect(offline.arms['agent-default'].rework).toEqual(v.rework);
    expect(offline.arms['agent-default'].cost.grandTotalUsage).toEqual(v.cost.grandTotalUsage);
    expect(offline.arms['agent-default'].cost).toEqual(v.cost);
    expect(calls).toEqual([]);
    for (const locale of reportLocales) {
      const report = fs.readFileSync(path.join(run, 'verdict/REPORT.' + locale + '.md'), 'utf8');
      expect(report).toContain('DayTwoBench');
      expect(report).not.toContain(root);
    }
    const ordinary = await studio.grade(id);
    expect(ordinary.arms['agent-default'].handoffQa).toEqual(handoff);
    expect(ordinary.arms['agent-default'].rework).toEqual(v.rework);
    expect(calls).toEqual([]);
    expect(fs.readdirSync(path.join(run, 'verdict-history'))).toHaveLength(4);
    expect(fs.existsSync(path.join(run, '.codex-home/auth.json'))).toBe(false);
  } finally { server.closeAllConnections(); server.close(); }
});

it('fails closed when the final snapshot is inconsistent, before any model call or verdict replacement', async () => {
  const { studio, state, calls } = fixture();
  const finished = await studio.executeRun(state.runId);
  const file = path.join(studio.store.runDir(state.runId), 'verdict/results.json');
  const bytes = fs.readFileSync(file);
  finished.arms['agent-default'].finalHead = 'a'.repeat(40);
  studio.store.saveState(finished);
  calls.length = 0;
  await expect(studio.grade(state.runId, { runRework: true })).rejects.toThrow(/snapshot/);
  expect(calls).toEqual([]);
  expect(fs.readFileSync(file)).toEqual(bytes);
});

it('requires full assertion coverage before crediting a rework fix', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'grading.mjs'), `import fs from 'node:fs';
    export function runTaskAssertions({ repoDir, taskId }) {
      const ok = { id: 'ok', taskId, passed: true, message: 'OK' };
      return fs.existsSync(repoDir + '/repair') ? [ok] : [ok, { ...ok, id: 'missing', passed: false }];
    }
    export function runFaultInjection() { return []; }`);
  const script = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.prompt.includes('# Rework Task')) write(path.join(opts.cwd, 'repair'), 'done');
    return script.run(opts);
  } });
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const { arms } = await studio.grade(run.runId, { runRework: true, maxReworkRounds: 1 });
  expect(arms['agent-default'].delivery.assertionsTotal).toBe(2);
  expect(arms['agent-default'].rework).toMatchObject({ tasksFixed: 0, rounds: [{ passed: false }] });
});

it('preserves completed handoff coverage and the missing score audit for an early stop', async () => {
  const { installFixtures } = await import('./fixture-workflows.js');
  installFixtures(root, ['fixture-alpha']);
  makeTrack(root);
  const script = new ScriptedCodex('blocked');
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) {
      return result(JSON.stringify({ answers: [{ id: 'source', answer: 'Ready.', citations: ['ledger.mjs:1'] }] }));
    }
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) {
      return result(JSON.stringify({ scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
        missedFacts: [], forbiddenHits: [], rationale: 'Checked.' }] }));
    }
    return script.run(opts);
  } });
  const { runId } = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'] });
  await studio.executeRun(runId, { autoGrade: false });
  const before = await studio.grade(runId, { runHandoffQa: true });
  expect(before.arms['agent-default'].handoffQa.total).toBe(0);
  expect(before.arms['fixture-alpha'].handoffQa.total).toBe(1);
  expect(before.provenance.handoffJudge).toBeDefined();
  expect(before.audit.status).toBe('FAIL');
  const after = await studio.grade(runId, { preserveHandoffQa: true });
  expect.soft(after.optionalChecks.handoffQa).toBe('completed');
  expect.soft(after.audit.checks).toEqual(before.audit.checks);
  expect(after.provenance.handoffJudge).toEqual(before.provenance.handoffJudge);
}, 20000);

it('refuses to publish over the previous verdict after mid-grade track drift', async () => {
  const track = makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const file = path.join(studio.store.runDir(runId), 'verdict/results.json');
  const before = fs.readFileSync(file);
  const emit = studio.store.emitEvent.bind(studio.store);
  vi.spyOn(studio.store, 'emitEvent').mockImplementation((...args) => {
    if (args[1] === 'grade.progress') write(path.join(track, 'owner-brief.md'), 'Changed during grading');
    return emit(...args);
  });
  await expect(studio.grade(runId)).rejects.toThrow(/track|changed/i);
  expect(fs.readFileSync(file)).toEqual(before);
});

it('preserves sibling QA when rework invalidates an arm with a merge tip', async () => {
  const { installFixtures } = await import('./fixture-workflows.js');
  installFixtures(root, ['fixture-alpha']);
  makeTrack(root, 1, true);
  const script = new ScriptedCodex();
  const damaged = new ScriptedCodex('rework');
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) {
      return result(JSON.stringify({ answers: [{ id: 'source', answer: 'Ready.', citations: ['ledger.mjs:1'] }] }));
    }
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) {
      return result(JSON.stringify({ scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
        missedFacts: [], forbiddenHits: [], rationale: 'Checked.' }] }));
    }
    return (opts.cwd.includes('rw-agent-default-') ? damaged : script).run(opts);
  } });
  const { runId } = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'], autoGrade: false });
  await studio.executeRun(runId);
  const before = await studio.grade(runId, { runRework: true, runHandoffQa: true, maxReworkRounds: 1 });
  expect(before.integrityFailures?.[0]).toMatch(/agent-default.*Protected/);
  expect(before.arms['agent-default'].evaluatedHead).toBeUndefined();
  expect(before.arms['fixture-alpha'].handoffQa.total).toBe(1);
  const after = await studio.grade(runId, { preserveHandoffQa: true });
  expect(after.arms['agent-default'].handoffQa.total).toBe(0);
  expect(after.arms['fixture-alpha'].handoffQa).toEqual(before.arms['fixture-alpha'].handoffQa);
  expect(after.audit.status).toBe('FAIL');
}, 20000);

it('quarantines failed supplemental rework without rewriting the delivery or retaining its QA score', async () => {
  makeTrack(root, 1, true);
  const script = new ScriptedCodex('rework');
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) {
      return result(JSON.stringify({ answers: [{ id: 'source', answer: 'Ready.', citations: ['ledger.mjs:1'] }] }));
    }
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) {
      return result(JSON.stringify({ scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
        missedFacts: [], forbiddenHits: [], rationale: 'Checked.' }] }));
    }
    return script.run(opts);
  } });
  const { runId } = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const delivery = () => studio.store.loadState(runId)!.arms['agent-default'].tasks[0];
  const first = delivery();
  const before = await studio.grade(runId, { runHandoffQa: true });
  expect(before.arms['agent-default'].handoffQa.passed).toBe(1);
  const report = await studio.grade(runId, { runRework: true, maxReworkRounds: 1 });
  const arm = report.arms['agent-default'];
  expect(delivery()).toEqual(first);
  expect(report.audit.status).toBe('FAIL');
  expect(arm.handoffQa.total).toBe(0);
  expect(arm.cost.handoffUsage).toEqual(before.arms['agent-default'].cost.handoffUsage);
  expect(report.provenance.handoffJudge).toEqual(before.provenance.handoffJudge);
  expect(report.optionalChecks.handoffQa).toBe('completed');
  expect(arm.rework.rounds[0]).toMatchObject({ passed: false, commit: null, error: expect.stringMatching(/Protected/) });
  const { exportBundle, verifyBundle } = await import('../src/core/bundle.js');
  const file = path.join(root, 'repair.tar.gz');
  exportBundle(root, runId, file);
  expect(await verifyBundle(file, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 1 });
}, 60000);

it('requires seed assertion IDs even after a repair replaces the missing check', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'grading.mjs'), `import fs from 'node:fs';
    export function runTaskAssertions({ repoDir, taskId }) {
      const delivered = fs.readFileSync(repoDir + '/ledger.mjs', 'utf8').includes('task1');
      const repaired = fs.existsSync(repoDir + '/repair');
      return ['base', ...(!delivered ? ['refund'] : repaired ? ['receipt'] : [])]
        .map(id => ({ taskId, id, passed: true, message: 'OK' }));
    }
    export function runFaultInjection() { return []; }`);
  const script = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.prompt.includes('# Rework Task')) write(path.join(opts.cwd, 'repair'), 'done');
    return script.run(opts);
  } });
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const { arms } = await studio.grade(run.runId, { runRework: true, maxReworkRounds: 1 });
  expect(arms['agent-default'].rework).toMatchObject({ tasksFixed: 0, rounds: [{ passed: false }] });
});

async function damagedRepair(siblingFails: boolean, twoTasks = false) {
  const { installFixtures } = await import('./fixture-workflows.js');
  installFixtures(root, ['fixture-alpha']);
  const dir = makeTrack(root, twoTasks ? 2 : 1, true);
  if (twoTasks) {
    const file = path.join(dir, 'grading.mjs');
    write(file, fs.readFileSync(file, 'utf8').replace('passed: false', "passed: taskId === 'task-01'"));
  }
  const ordinary = new ScriptedCodex(), repair = new ScriptedCodex('rework');
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (siblingFails && opts.cwd.includes('/fixture-alpha/') && !opts.outputSchemaPath) throw new Error('Sibling stopped.');
    return (opts.cwd.includes('rw-agent-default-') ? repair : ordinary).run(opts);
  } });
  const { runId } = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'] });
  await studio.executeRun(runId);
  return { studio, runId };
}

async function interruptRepair(studio: BenchOrchestrator, runId: string) {
  const emit = studio.store.emitEvent.bind(studio.store);
  const spy = vi.spyOn(studio.store, 'emitEvent').mockImplementation((...args) => {
    if (args[1] === 'grade.progress' && args[3] === 'fixture-alpha' && (args[2] as { phase: string }).phase === 'faults') {
      throw new Error('Sibling grader stopped.');
    }
    return emit(...args);
  });
  await expect(studio.grade(runId, { runRework: true, maxReworkRounds: 1 })).rejects.toThrow('Sibling grader stopped');
  spy.mockRestore();
}

it('invalidates the published verdict when a supplement fails after new repair damage', async () => {
  const { studio, runId } = await damagedRepair(false);
  const { readSavedVerdict } = await import('../src/core/provenance.js');
  const { exportBundle } = await import('../src/core/bundle.js');
  const dir = studio.store.runDir(runId);
  const before = studio.store.loadState(runId)!;
  expect(readSavedVerdict(dir, before).integrityFailures ?? []).toEqual([]);
  await interruptRepair(studio, runId);
  const state = studio.store.loadState(runId)!;
  expect(state.integrityFailures?.[0]).toMatch(/agent-default.*Protected/);
  expect.soft(state.hasVerdict).toBe(false);
  expect.soft(state.verdictSha256).toBeUndefined();
  expect.soft(() => readSavedVerdict(dir, { ...before, integrityFailures: state.integrityFailures })).toThrow(/integrity/i);
  expect(() => exportBundle(root, runId, path.join(root, 'stale.tar.gz'))).toThrow();
}, 60000);

it('rejects sibling-only retry when it would discard the retained repair evidence', async () => {
  const { studio, runId } = await damagedRepair(true);
  const { exportBundle, verifyBundle, readVerdict } = await import('../src/core/bundle.js');
  const before = await studio.grade(runId, { runRework: true, maxReworkRounds: 1 });
  expect(before.arms['agent-default'].rework.rounds[0].error).toMatch(/Protected/);
  const opts = { armId: 'fixture-alpha', full: true };
  expect(studio.store.loadState(runId)!.arms[opts.armId].status).toBe('failed');
  await expect(studio.preflightRetry(runId, opts)).rejects.toThrow(/rework.*agent-default/i);
  await expect(studio.retryRun(runId, opts)).rejects.toThrow(/rework.*agent-default/i);
  expect(readVerdict(root, runId).report).toEqual(before);
  const archive = path.join(root, 'kept.tar.gz');
  exportBundle(root, runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 1 });
  await expect(studio.preflightRetry(runId, { full: true })).resolves.toBeDefined();
}, 60000);

it('blocks ordinary grading after sibling interruption leaves damaged rework unpublished', async () => {
  const { studio, runId } = await damagedRepair(false, true);
  const { readVerdict } = await import('../src/core/bundle.js');
  expect(readVerdict(root, runId).report.arms['agent-default'].delivery.firstTryPassed).toBe(1);
  await interruptRepair(studio, runId);
  const state = studio.store.loadState(runId)!;
  expect(state.hasVerdict).toBe(false);
  expect(state.arms['agent-default'].reworkIntegrityFailure).toBe(true);
  await expect(studio.grade(runId, {})).rejects.toMatchObject({ status: 409, message: expect.stringContaining('--full') });
  expect(studio.store.loadState(runId)!.arms).toEqual(state.arms);
}, 60000);

it('requires a full retry for selected damaged arms even with a complete delivery prefix', async () => {
  const { studio, runId } = await damagedRepair(true);
  await studio.grade(runId, { runRework: true, maxReworkRounds: 1 });
  const state = studio.store.loadState(runId)!;
  const armId = 'agent-default';
  expect(state.arms[armId].tasks[0].status).toBe('passed');
  const { retryTargets } = await import('../src/engine/detached.js');
  const conflict = expect.objectContaining({ status: 409, message: expect.stringContaining('--full') });
  for (const opts of [{}, { armId }, { armId, fromCheckpoint: true }, { armId, full: true }]) {
    expect.soft(() => retryTargets(studio.store, state, opts)).toThrow(conflict);
  }
  expect(retryTargets(studio.store, state, { full: true })).toContain(armId);
  const saved = structuredClone(state.arms);
  delete state.arms[armId].reworkIntegrityFailure;
  expect.soft(() => retryTargets(studio.store, state, {})).toThrow(conflict);
  state.integrityFailures = [];
  state.arms[armId].protectedViolations = ['ledger.mjs'];
  expect.soft(() => retryTargets(studio.store, state, { armId })).toThrow(conflict);
  await expect(studio.retryRun(runId, {})).rejects.toMatchObject({ status: 409 });
  expect(studio.store.loadState(runId)!.arms).toEqual(saved);
}, 60000);

it('recovers an authorized replacement after a damaged repair without trusting other reports', async () => {
  const { recoverWorkspace } = await import('../src/engine/detached.js');
  const { readSavedVerdict } = await import('../src/core/provenance.js');
  const { studio, runId } = await damagedRepair(true);
  const prior = await studio.grade(runId, { runRework: true, maxReworkRounds: 1 });
  const { store } = studio;
  const old = store.loadState(runId)!;
  expect(old.arms['agent-default'].reworkIntegrityFailure).toBe(true);
  const publish = store.publishRunStatus.bind(store);
  const pause = vi.spyOn(store, 'publishRunStatus').mockImplementation((state, extra) => {
    if (state.status === 'grading') return publish(state, extra);
  });
  const next = await studio.grade(runId, { disabledMetrics: ['bareTodos'] });
  pause.mockRestore();
  expect(next.verdictSha256).not.toBe(prior.verdictSha256);
  expect(store.loadState(runId)).toMatchObject({ status: 'grading', verdictSha256: prior.verdictSha256 });
  await recoverWorkspace(studio);
  const restored = store.loadState(runId)!;
  expect.soft(restored).toMatchObject({ hasVerdict: true, verdictSha256: next.verdictSha256 });
  expect(readSavedVerdict(store.runDir(runId), restored).arms['agent-default'].rework).toEqual(prior.arms['agent-default'].rework);
  store.saveState({ ...old, status: 'grading' });
  await recoverWorkspace(studio);
  expect(store.loadState(runId)!.hasVerdict).toBe(false);
}, 60000);

it('requires public checks even when a repair satisfies every hidden assertion', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'grading.mjs'), `import fs from 'node:fs';
    export function runTaskAssertions({ repoDir, taskId }) {
      return [{ id: 'fixed', taskId, passed: fs.existsSync(repoDir + '/repaired'), message: 'Pending' }];
    }
    export function runFaultInjection() { return []; }`);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.prompt.includes('# Rework Task')) {
      write(path.join(opts.cwd, 'repaired'), 'yes');
      write(path.join(opts.cwd, 'ledger.mjs'), 'const =');
    }
    return fake.run(opts);
  } });
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const report = await studio.grade(state.runId, { runRework: true, maxReworkRounds: 1 });
  expect(report.arms['agent-default'].rework).toMatchObject({ tasksFixed: 0, rounds: [{ passed: false }] });
});

it('refuses oversized serialized verdicts before replacing readable evidence', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId);
  const { readSavedVerdict } = await import('../src/core/provenance.js');
  const stringify = JSON.stringify;
  // Expand just the final pretty-printed report, leaving canonical digest inputs small.
  const large = vi.spyOn(JSON, 'stringify').mockImplementation((value, replacer, space) => {
    const data = stringify(value, replacer as never, space);
    if (space === 2 && value?.verdictSha256 && value?.delivery === undefined && value?.metricsCatalog)
      return data.replace('"trackTitle": "', '"trackTitle": "' + '界'.repeat(23 * 1024 * 1024));
    return data;
  });
  try { await expect(studio.grade(state.runId)).rejects.toThrow(/limit|large|size/i); }
  finally { large.mockRestore(); }
  const saved = readSavedVerdict(studio.store.runDir(state.runId), studio.store.loadState(state.runId)!);
  expect(saved.verdictSha256).toBe(state.verdictSha256);
});

it('rejects a repair relying on side effects between public checks without a hidden grader', async () => {
  const dir = makeTrack(root);
  const file = path.join(dir, 'exam.json');
  const exam = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete exam.graders.assertionsScript;
  exam.verifyCommands = ['touch marker', 'sh check.sh'];
  write(file, JSON.stringify(exam));
  write(path.join(dir, 'seed/check.sh'), 'test ! -e marker\n');
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.prompt.includes('# Rework Task')) write(path.join(opts.cwd, 'check.sh'), 'test -e marker\n');
    return fake.run(opts);
  } });
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  expect(state.arms['agent-default'].tasks[0].postCommit).toBeTruthy();
  const report = await studio.grade(state.runId, { runRework: true, maxReworkRounds: 1 });
  expect(report.arms['agent-default'].rework).toMatchObject({ tasksFixed: 0, rounds: [{ passed: false }] });
});

it('provisions ignored runtime files in the isolated repair checkout', async () => {
  const dir = makeTrack(root, 1, true);
  const { installFixtures } = await import('./fixture-workflows.js');
  installFixtures(root, ['fixture-cli']);
  write(path.join(dir, 'seed/.gitignore'), 'setup-result.txt\n');
  const fake = new ScriptedCodex();
  const observed: string[] = [];
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.prompt.includes('# Rework task-01')) {
      const file = path.join(opts.cwd, 'setup-result.txt');
      observed.push(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'absent');
      return result('COMMIT_MESSAGE: fix: test repair');
    }
    return fake.run(opts);
  } });
  const input = { ...runInput, arms: ['fixture-cli'] };
  await studio.checkLaunchTools(input);
  const state = await studio.executeRun(studio.createRun(input).runId, { autoGrade: false });
  expect(state.status, state.error ?? '').toBe('completed');
  await studio.grade(state.runId, { runRework: true, maxReworkRounds: 1 });
  expect(observed).toEqual(['project name']);
}, 30000);

it('distinguishes mixed agent transports after a native fallback', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  let native = false;
  const studio = new BenchOrchestrator(root, undefined, { transport: 'app-server', turnRunner: async opts => {
    if (!opts.outputSchemaPath) {
      if (native) opts.onEvent?.({ type: 'transport.fallback', transport: 'exec' });
      opts.onEvent?.({ type: 'turn.completed' });
      native = true;
    }
    return fake.run(opts);
  } });
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  expect(state.status, state.error ?? '').toBe('completed');
  const report = await studio.grade(state.runId);
  expect(report.agentTransport).toBe('mixed');
}, 30000);

it('records a failed rework round instead of crashing gradeRun when runTaskAssertions throws during rework', async () => {
  const dir = makeTrack(root, 1, true);
  write(path.join(dir, 'grading.mjs'), `import fs from 'node:fs';
    export function runTaskAssertions({ repoDir, taskId }) {
      if (fs.existsSync(repoDir + '/broken.flag')) throw new Error('syntax boom');
      return [{ taskId, id: 'delivery', passed: false, message: 'Not fixed yet.' }];
    }
    export function runFaultInjection() { return []; }`);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.prompt.includes('# Rework Task')) {
      write(path.join(opts.cwd, 'broken.flag'), '1');
      return result('COMMIT_MESSAGE: fix: broken repair');
    }
    return fake.run(opts);
  } });
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const report = await studio.grade(state.runId, { runRework: true, maxReworkRounds: 1 });
  expect(report.arms['agent-default'].rework.rounds).toHaveLength(1);
  expect(report.arms['agent-default'].rework.rounds[0]).toMatchObject({
    taskId: 'task-01', round: 1, passed: false, error: expect.stringContaining('Isolated grader failed'),
  });
}, 30000);

it('allows supplemental and preserved grading on untampered runs with incomplete PR evidence or extra unclosed citations', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) {
      return result(JSON.stringify({ answers: [{ id: 'source', answer: 'Ready.', citations: ['ledger.mjs:1'] }] }));
    }
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) {
      return result(JSON.stringify({ scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
        missedFacts: [], forbiddenHits: [], rationale: 'Checked.' }] }));
    }
    const res = await fake.run(opts);
    if (res.finalMessage.includes('PR_BODY:')) {
      return { ...res, finalMessage: 'PR_TITLE: Ship task\nPR_BODY: Implemented change. Closes #1\nCOMMIT_MESSAGE: feat: ship task' };
    }
    return res;
  } });
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const initial = await studio.grade(state.runId, { runHandoffQa: true });
  expect(initial.arms['agent-default'].forge.valid).toBe(false);
  expect(initial.arms['agent-default'].handoffQa.passed).toBe(1);
  const preserved = await studio.grade(state.runId, { preserveHandoffQa: true });
  expect(preserved.arms['agent-default'].handoffQa.passed).toBe(1);
}, 60000);

it('allows preserved grading when a quarantined damaged arm merged an earlier task', async () => {
  makeTrack(root, 2);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.rawJsonlPath?.endsWith('agent-default/raw/task-02.jsonl')) {
      const issues = path.join(path.dirname(path.dirname(opts.rawJsonlPath)), 'forge/state/issues.json');
      write(issues, '[]');
    }
    return fake.run(opts);
  } });
  const state = await studio.executeRun(studio.createRun(runInput).runId);
  expect(state.hasVerdict).toBe(true);
  expect(state.integrityFailures?.length).toBeGreaterThan(0);
  const preserved = await studio.grade(state.runId, { preserveHandoffQa: true, disabledMetrics: ['bareTodos'] });
  expect(preserved.arms['agent-default'].evaluatedHead).toBeUndefined();
  expect(preserved.disabledMetrics).toContain('bareTodos');
}, 60000);

it('runs supplemental handoff QA using the model default effort when medium is not supported', async () => {
  const { ModelStore } = await import('../src/core/models.js');
  makeTrack(root);
  new ModelStore(root).create({
    id: 'high-only-judge', displayName: 'High Only Judge', runner: 'codex-cli',
    paramsSchema: {
      type: 'object', additionalProperties: false,
      properties: { reasoningEffort: { type: 'string', enum: ['high', 'xhigh'], default: 'high' } },
    },
  });
  const seen: unknown[] = [];
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) {
      return result(JSON.stringify({ answers: [{ id: 'source', answer: 'Ready.', citations: ['ledger.mjs:1'] }] }));
    }
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) {
      seen.push([opts.model, opts.reasoningEffort]);
      return result(JSON.stringify({ scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
        missedFacts: [], forbiddenHits: [], rationale: 'Checked.' }] }));
    }
    return fake.run(opts);
  } });
  const state = await studio.executeRun(studio.createRun({
    ...runInput, handoffQaEnabled: false, judgeModel: 'high-only-judge',
  }).runId, { autoGrade: false });
  const graded = await studio.grade(state.runId, { runHandoffQa: true });
  expect(graded.arms['agent-default'].handoffQa.passed).toBe(1);
  expect(seen).toEqual([['high-only-judge', 'high']]);
  expect(graded.provenance.handoffJudge).toEqual({ model: 'high-only-judge', reasoningEffort: 'high' });
}, 60000);

it('does not leak stale judgeReasoningEffort when overriding --judge-model on supplemental handoff QA', async () => {
  const { ModelStore } = await import('../src/core/models.js');
  makeTrack(root);
  const models = new ModelStore(root);
  models.create({
    id: 'high-only-judge', displayName: 'High Only Judge', runner: 'codex-cli',
    paramsSchema: {
      type: 'object', additionalProperties: false,
      properties: { reasoningEffort: { type: 'string', enum: ['high', 'xhigh'], default: 'high' } },
    },
  });
  models.create({
    id: 'small-agent', displayName: 'Small Agent', runner: 'codex-cli',
    paramsSchema: {
      type: 'object', additionalProperties: false,
      properties: { reasoningEffort: { type: 'string', enum: ['medium', 'low'], default: 'medium' } },
    },
  });
  const seen: unknown[] = [];
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) {
      return result(JSON.stringify({ answers: [{ id: 'source', answer: 'Ready.', citations: ['ledger.mjs:1'] }] }));
    }
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) {
      seen.push([opts.model, opts.reasoningEffort]);
      return result(JSON.stringify({ scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
        missedFacts: [], forbiddenHits: [], rationale: 'Checked.' }] }));
    }
    return fake.run(opts);
  } });
  const state = await studio.executeRun(studio.createRun({
    ...runInput, model: 'small-agent', reasoningEffort: 'medium',
    handoffQaEnabled: false, judgeModel: 'high-only-judge', judgeReasoningEffort: 'high',
  }).runId, { autoGrade: false });
  const graded = await studio.grade(state.runId, { runHandoffQa: true, judgeModel: 'small-agent' });
  expect(graded.arms['agent-default'].handoffQa.passed).toBe(1);
  expect(seen).toEqual([['small-agent', 'medium']]);
  expect(graded.provenance.handoffJudge).toEqual({ model: 'small-agent', reasoningEffort: 'medium' });
}, 60000);

it('preserves explicit judgeReasoningEffort in gradingPlan when --judge-model matches state.config.judgeModel', async () => {
  const { gradingPlan } = await import('../src/grader/runner.js');
  const { ModelStore } = await import('../src/core/models.js');
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const state = studio.createRun({ ...runInput, handoffQaEnabled: false, judgeModel: 'gpt-6.3-astra', judgeReasoningEffort: 'xhigh' });
  state.profile.owner = { ...state.profile.owner, model: 'gpt-6.3-astra', reasoningEffort: 'low' };
  const judge = new ModelStore(root).resolve('gpt-6.3-astra');
  const same = gradingPlan({ runHandoffQa: true, judgeModel: 'gpt-6.3-astra' }, state, judge);
  expect(same.judgeEffort).toBe('xhigh');
  const omitted = gradingPlan({ runHandoffQa: true }, state, judge);
  expect(omitted.judgeEffort).toBe('xhigh');
});

it('keeps supplemental --judge-model default effort consistent with launch-time judgeModel instead of downgrading to router effort', async () => {
  const { gradingPlan } = await import('../src/grader/runner.js');
  const { ModelStore } = await import('../src/core/models.js');
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const state = studio.createRun({ ...runInput, handoffQaEnabled: false, model: 'gpt-6.3-astra', judgeModel: 'gpt-6.3-astra' });
  const luna = new ModelStore(root).resolve('gpt-6-luna');
  expect(state.profile.router).toMatchObject({ model: 'gpt-6-luna', reasoningEffort: 'low' });
  const overridden = gradingPlan({ runHandoffQa: true, judgeModel: 'gpt-6-luna' }, state, luna);
  expect(overridden.judgeEffort).toBe('medium');
});

it('rejects an unsupported explicit judgeReasoningEffort on an unlevelled codex-cli judge during grading', async () => {
  const { ModelStore } = await import('../src/core/models.js');
  makeTrack(root);
  const models = new ModelStore(root);
  models.create({
    id: 'unlevelled-judge', displayName: 'Unlevelled Judge', runner: 'codex-cli',
    paramsSchema: { type: 'object', properties: {} },
  });
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun({
    ...runInput, model: 'unlevelled-judge', handoffQaEnabled: false,
  }).runId, { autoGrade: false });
  // Simulate legacy persisted state with an incompatible explicit judgeReasoningEffort.
  state.config.judgeReasoningEffort = 'high';
  studio.store.saveState(state);
  await expect(studio.grade(state.runId, { runHandoffQa: true }))
    .rejects.toThrow(/compatible frozen auxiliary model/);
});

it('provisions missing .codex-home config during auto-grading while run status is still running', async () => {
  const { gradeRun } = await import('../src/grader/runner.js');
  makeTrack(root);
  const seen: boolean[] = [];
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) {
      return result(JSON.stringify({ answers: [{ id: 'source', answer: 'Ready.', citations: ['ledger.mjs:1'] }] }));
    }
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) {
      seen.push(fs.existsSync(path.join(opts.codexHome, 'config.toml')));
      return result(JSON.stringify({ scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
        missedFacts: [], forbiddenHits: [], rationale: 'Checked.' }] }));
    }
    return fake.run(opts);
  } });
  const state = await studio.executeRun(studio.createRun({
    ...runInput, handoffQaEnabled: true, judgeModel: 'gpt-6.3-astra', autoGrade: false,
  }).runId, { autoGrade: false });
  // Simulate autoGrade entry while status is still running and judge runtime was not provisioned.
  const runDir = studio.store.runDir(state.runId);
  const runLock = path.join(runDir, '.run.lock');
  state.status = 'running';
  studio.store.saveState(state);
  fs.rmSync(path.join(state.codexHomeDir, 'config.toml'), { force: true });
  fs.writeFileSync(runLock, String(process.pid), { mode: 0o600 });
  try {
    const graded = await gradeRun({
      studioRoot: root, tracksRoot: path.join(root, 'tracks'), store: studio.store, runId: state.runId,
      dependencies: (studio as unknown as { dependencies: unknown }).dependencies as never,
    }, true);
    expect(graded.arms['agent-default'].handoffQa.passed).toBe(1);
    expect(seen).toEqual([true]);
  } finally {
    fs.rmSync(runLock, { force: true });
  }
}, 60000);

it.each(['modelParams', 'autoApproveEscalations', 'oracleEnabled', 'arms'] as const)(
  'rejects preserveHandoffQa after execution config drift in %s',
  async field => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    let arms = ['agent-default'];
    if (field === 'arms') {
      const { workflowExample } = await import('../src/core/workflow-example.js');
      const custom = await studio.workflows.createDraft({ ...workflowExample, compatibility: { languages: ['js'] } });
      arms = ['agent-default', custom.id];
    }
    const state = await studio.executeRun(studio.createRun({
      ...runInput, arms, modelParams: { reasoningEffort: 'high' },
    }).runId);
    const loaded = studio.store.loadState(state.runId)!;
    switch (field) {
      case 'modelParams': loaded.config.modelParams = { reasoningEffort: 'low' }; break;
      case 'autoApproveEscalations': loaded.config.autoApproveEscalations = !loaded.config.autoApproveEscalations; break;
      case 'oracleEnabled': loaded.config.oracleEnabled = !loaded.config.oracleEnabled; break;
      case 'arms': loaded.config.arms = [...loaded.config.arms].reverse(); break;
    }
    studio.store.saveState(loaded);
    await expect(studio.grade(state.runId, { preserveHandoffQa: true })).rejects.toThrow(/configuration/i);
  },
);

it('records Fairness Check #2 failure instead of crashing when an unmerged arm seed checkout fails', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const state = studio.store.loadState(runId)!;
  const sibling = structuredClone(state.arms['agent-default']);
  sibling.armId = 'broken-arm';
  sibling.displayName = 'Broken';
  sibling.repoDir = path.join(root, 'missing-repo-dir');
  sibling.seedCommit = 'b'.repeat(40);
  sibling.finalHead = undefined;
  sibling.onboarding.postCommit = null;
  sibling.tasks = sibling.tasks.map(t => ({ ...t, preCommit: null, postCommit: null, status: 'pending' }));
  state.arms['broken-arm'] = sibling;
  state.config.arms = ['agent-default', 'broken-arm'];
  studio.store.saveState(state);
  const report = await studio.grade(runId, { skipHandoffQa: true, skipRework: true });
  const check2 = report.audit.checks.find(c => c.id === 2);
  expect(check2?.status).toBe('FAIL');
  expect(check2?.issues.join(' ')).toContain('broken-arm');
});

it('preserves /tmp references during offline reverify without fabricating path.dirname(tracksRoot) as studioRoot', async () => {
  const { exportBundle, verifyBundle } = await import('../src/core/bundle.js');
  const dir = makeTrack(root);
  const tmpPath = path.join(fs.realpathSync(os.tmpdir()), 'reference-note.txt');
  fs.writeFileSync(path.join(dir, 'seed/ledger.mjs'), `export const ready = true; // TODO check ${tmpPath}\n`);
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun({ ...runInput, handoffQaEnabled: false }).runId);
  const archive = path.join(root, 'bundle.tar.gz');
  exportBundle(root, state.runId, archive);
  const isolatedTracks = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-reverify-tracks-'));
  try {
    fs.cpSync(dir, path.join(isolatedTracks, runInput.trackId), { recursive: true });
    const res = await verifyBundle(archive, { regrade: true, tracksDir: isolatedTracks, sandbox: 'seatbelt' });
    expect(res.status, 'reason' in res ? res.reason : '').toBe('VERIFIED');
  } finally {
    fs.rmSync(isolatedTracks, { recursive: true, force: true });
  }
}, 60000);

it('aborts initial auto-grading rework on status-less usage limit without mutating delivery state and succeeds on clean re-grade', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'grading.mjs'), `import fs from 'node:fs';
    export function runTaskAssertions({ repoDir, taskId }) {
      return [{ id: 'repair', taskId, passed: fs.existsSync(repoDir + '/repair.mjs'), message: 'Missing repair.' }];
    }
    export function runFaultInjection() { return []; }`);
  const fake = new ScriptedCodex();
  let online = false;
  let reworkAttempts = 0;
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (!opts.outputSchemaPath && opts.prompt.includes('# Rework Task')) {
      reworkAttempts++;
      if (!online) {
        return { ...result(''), ok: false, exitCode: 1,
          errors: ['You’ve hit your usage limit. Try again at Jan 6th, 2027 9:39 AM.'] };
      }
      write(path.join(opts.cwd, 'repair.mjs'), 'export const fixed = true;\n');
      return result('COMMIT_MESSAGE: fix: apply repair');
    }
    return fake.run(opts);
  } });
  const { runId } = studio.createRun({ ...runInput, reworkEnabled: true, maxReworkRounds: 2 });
  const failed = await studio.executeRun(runId);
  expect(reworkAttempts).toBe(1);
  expect(failed.status).toBe('failed');
  expect(failed.hasVerdict).toBe(false);
  expect(failed.optionalChecks.rework).toBe('pending');
  expect(failed.error).toMatch(/quota/i);
  expect(failed.arms['agent-default'].status).toBe('completed');
  expect(failed.arms['agent-default'].pauseReason).toBeUndefined();
  expect(failed.arms['agent-default'].exitReason).toBeUndefined();
  expect(fs.existsSync(path.join(studio.store.runDir(runId), 'verdict/results.json'))).toBe(false);

  online = true;
  const report = await studio.grade(runId);
  expect(report.arms['agent-default'].rework).toMatchObject({
    roundsExecuted: 1, tasksFixed: 1, rounds: [{ taskId: 'task-01', round: 1, passed: true }],
  });
  expect(studio.store.loadState(runId)).toMatchObject({
    status: 'completed', hasVerdict: true, optionalChecks: { rework: 'completed', handoffQa: 'skipped' },
  });
}, 60000);

it('aborts rework on exhausted HTTP 503 during auto-grading and preserves prior verdict on supplemental --run-rework', async () => {
  const wrap = backoff.withBackoffPolicy;
  vi.spyOn(backoff, 'withBackoffPolicy').mockImplementation((policy, work) => wrap({ ...policy, wait: async () => {} }, work));
  makeTrack(root, 1, true);
  const fake = new ScriptedCodex();
  let reworkAttempts = 0;
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (!opts.outputSchemaPath && opts.prompt.includes('# Rework Task')) {
      reworkAttempts++;
      return { ...result(''), ok: false, status: 503, errors: ['HTTP 503'] };
    }
    return fake.run(opts);
  } });

  const autoRun = await studio.executeRun(studio.createRun({ ...runInput, reworkEnabled: true, maxReworkRounds: 2 }).runId);
  expect(reworkAttempts).toBe(4);
  expect(autoRun.status).toBe('failed');
  expect(autoRun.hasVerdict).toBe(false);
  expect(autoRun.optionalChecks.rework).toBe('pending');
  expect(autoRun.error).toContain('HTTP 503. Model transport retries exhausted.');

  reworkAttempts = 0;
  const suppRun = await studio.executeRun(studio.createRun({ ...runInput, reworkEnabled: false }).runId);
  expect(suppRun.status).toBe('completed');
  expect(suppRun.hasVerdict).toBe(true);
  const verdictPath = path.join(studio.store.runDir(suppRun.runId), 'verdict/results.json');
  const beforeBytes = fs.readFileSync(verdictPath);
  await expect(studio.grade(suppRun.runId, { runRework: true, maxReworkRounds: 1 })).rejects.toMatchObject({
    name: 'ExecutionFaultError',
    fault: { category: 'infrastructure', reason: 'transport', status: 503 },
    message: 'HTTP 503. Model transport retries exhausted.',
  });
  expect(reworkAttempts).toBe(4);
  expect(fs.readFileSync(verdictPath)).toEqual(beforeBytes);
  expect(studio.store.loadState(suppRun.runId)).toMatchObject({
    status: 'completed', hasVerdict: true, optionalChecks: { rework: 'skipped', handoffQa: 'skipped' },
  });
}, 60000);

it.each(['503', 'quota_exhausted'] as const)(
  'aborts rework when product owner hits %s under autoApproveEscalations instead of auto-approving',
  async mode => {
    const wrap = backoff.withBackoffPolicy;
    vi.spyOn(backoff, 'withBackoffPolicy').mockImplementation((policy, work) => wrap({ ...policy, wait: async () => {} }, work));
    makeTrack(root, 1, true);
    const fake = new ScriptedCodex('rework-wait');
    const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
      if (opts.blind && opts.prompt.startsWith('You are the product owner')) {
        return mode === '503'
          ? { ...result(''), ok: false, status: 503, errors: ['HTTP 503'] }
          : { ...result(''), ok: false, exitCode: 1, errors: ['You’ve hit your usage limit. Try again at Jan 6th, 2027 9:39 AM.'] };
      }
      return fake.run(opts);
    } });
    const state = await studio.executeRun(studio.createRun({
      ...runInput, reworkEnabled: true, maxReworkRounds: 1, oracleEnabled: true, autoApproveEscalations: true,
    }).runId);
    expect(state.status).toBe('failed');
    expect(state.hasVerdict).toBe(false);
    expect(state.optionalChecks.rework).toBe('pending');
    expect(state.arms['agent-default'].pauseReason).toBeUndefined();
    expect(fs.existsSync(path.join(studio.store.runDir(state.runId), 'verdict/results.json'))).toBe(false);
    const exchanges = studio.store.readOracleExchanges(state, 'agent-default');
    expect(exchanges.filter(e => e.decisionClass === 'auto_approved')).toEqual([]);
  },
  60000,
);

it('records genuine agent rework failures (failing assertions and outer turn cap) and publishes verdict cleanly', async () => {
  makeTrack(root, 1, true);
  const fake = new ScriptedCodex();
  let capMode = false;
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (!opts.outputSchemaPath && opts.prompt.includes('# Rework Task') && capMode) {
      return result('Reviewing the diff.');
    }
    return fake.run(opts);
  } });

  const assertionRun = await studio.executeRun(studio.createRun({
    ...runInput, reworkEnabled: true, maxReworkRounds: 1,
  }).runId);
  expect(assertionRun.status).toBe('completed');
  expect(assertionRun.hasVerdict).toBe(true);
  expect(assertionRun.optionalChecks.rework).toBe('completed');
  const assertionReport = JSON.parse(fs.readFileSync(path.join(studio.store.runDir(assertionRun.runId), 'verdict/results.json'), 'utf8'));
  expect(assertionReport.arms['agent-default'].rework).toMatchObject({
    roundsExecuted: 1, tasksFixed: 0, rounds: [{ taskId: 'task-01', round: 1, passed: false, failedAssertions: ['ledger'] }],
  });

  capMode = true;
  const capRun = await studio.executeRun(studio.createRun({
    ...runInput, reworkEnabled: true, maxReworkRounds: 1, maxOuterTurns: 1, onCap: 'stop',
  }).runId);
  expect(capRun.status).toBe('completed');
  expect(capRun.hasVerdict).toBe(true);
  expect(capRun.optionalChecks.rework).toBe('completed');
  const capReport = JSON.parse(fs.readFileSync(path.join(studio.store.runDir(capRun.runId), 'verdict/results.json'), 'utf8'));
  expect(capReport.arms['agent-default'].rework).toMatchObject({
    roundsExecuted: 1, tasksFixed: 0,
    rounds: [{ taskId: 'task-01', round: 1, passed: false, error: 'The outer turn limit was reached.' }],
  });
}, 60000);
