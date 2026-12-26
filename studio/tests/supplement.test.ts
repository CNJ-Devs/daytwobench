import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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

async function damagedRepair(siblingFails: boolean) {
  const { installFixtures } = await import('./fixture-workflows.js');
  installFixtures(root, ['fixture-alpha']);
  makeTrack(root, 1, true);
  const ordinary = new ScriptedCodex(), repair = new ScriptedCodex('rework');
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (siblingFails && opts.cwd.includes('/fixture-alpha/') && !opts.outputSchemaPath) throw new Error('Sibling stopped.');
    return (opts.cwd.includes('rw-agent-default-') ? repair : ordinary).run(opts);
  } });
  const { runId } = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'] });
  await studio.executeRun(runId);
  return { studio, runId };
}

it('invalidates the published verdict when a supplement fails after new repair damage', async () => {
  const { studio, runId } = await damagedRepair(false);
  const { readSavedVerdict } = await import('../src/core/provenance.js');
  const { exportBundle } = await import('../src/core/bundle.js');
  const dir = studio.store.runDir(runId);
  const before = studio.store.loadState(runId)!;
  expect(readSavedVerdict(dir, before).integrityFailures ?? []).toEqual([]);
  const emit = studio.store.emitEvent.bind(studio.store);
  vi.spyOn(studio.store, 'emitEvent').mockImplementation((...args) => {
    if (args[1] === 'grade.progress' && args[3] === 'fixture-alpha' && (args[2] as { phase: string }).phase === 'faults') {
      throw new Error('Sibling grader stopped.');
    }
    return emit(...args);
  });
  await expect(studio.grade(runId, { runRework: true, maxReworkRounds: 1 })).rejects.toThrow('Sibling grader stopped');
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
