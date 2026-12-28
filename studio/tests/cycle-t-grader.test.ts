import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commitAllChanges, initRepoFromSeed } from '../src/core/git.js';
import { inspectGitHistory, packGitHistory } from '../src/core/git-evidence.js';
import * as offline from '../src/core/offline.js';
import { emptyProcess } from '../src/core/process.js';
import { emptyUsage, LaunchRequestSchema, type OracleExchange } from '../src/core/types.js';
import { pendingArm, pendingTask } from '../src/engine/checkpoint.js';
import { forensicCheck, testHistory } from '../src/grader/forensics.js';
import { inspectMutation, mutationAudit } from '../src/grader/mutation-audit.js';
import { treeMetrics } from '../src/grader/process-metrics.js';
import { reverify } from '../src/grader/reverify.js';
import { inspectTraces } from '../src/grader/task-traces.js';
import * as worker from '../src/grader/worker.js';
import { runCleanupCheck } from '../tracks/mini-oracle-ts/graders/cleanup.mjs';
import { makeTrack, runInput, ScriptedCodex, write } from './bench-fixture.js';

let root: string;
const file = (...parts: string[]) => path.join(root, ...parts);
const armId = 'agent-default';
const taskId = 'task-01';
const completed = (item: object) => ({ type: 'item.completed', item });
const command = (command: string) => completed({ type: 'command_execution', command, exit_code: 0 });
function log(target: string, ...events: object[]) {
  write(target, [...events, { type: 'turn.completed' }].map(event => JSON.stringify(event)).join('\n') + '\n');
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-grading-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('stored grading evidence', () => {
  // Script the fixture commands and assertions, keeping real checkpoints, Git history and verdicts.
  beforeEach(() => {
    vi.spyOn(offline, 'runTrackOffline').mockImplementation(async ({ args }) => {
      expect(args).toEqual(['-c', 'node --check ledger.mjs']);
      return { ...emptyProcess, exitCode: 0 };
    });
    const create = worker.graderWorker;
    vi.spyOn(worker, 'graderWorker').mockImplementation((...args) => ({
      ...create(...args),
      runTaskAssertions: async ({ taskId }) => [{ id: 'ledger', taskId, message: 'Ready', passed: true }],
      runFaultInjection: async () => [],
    }));
  });

  it('compares original and current workspace paths consistently without hiding changed answers', async () => {
    makeTrack(file('original'));
    const studio = new ScriptedCodex().studio(file('original'));
    const { runId, arms } = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
    const exchange: OracleExchange = {
      runId, armId, taskId, turn: 1, channel: 'router', decisionClass: 'scope_boundary', confidence: 'high',
      question: 'Use ' + path.join(arms[armId].repoDir, 'docs/operations.md') + '?', answer: 'Yes.',
      timestamp: new Date().toISOString(), usage: emptyUsage(), elapsedMs: 1, citedAdrIds: [],
    };
    studio.store.recordOracleExchange(exchange);
    const original = (await studio.grade(runId)).arms[armId].oracle.exchanges;
    expect(original[0].question).toContain('./runs/');
    fs.renameSync(file('original'), file('moved'));
    const moved = new ScriptedCodex().studio(file('moved'));
    const replay = () => moved.grade(runId, { preserveHandoffQa: true });
    expect((await replay()).arms[armId].oracle.exchanges).toEqual(original);
    moved.store.recordOracleExchange({ ...exchange, turn: 2, question: 'Read ' + file('moved', 'guide.md') });
    const updated = (await moved.grade(runId)).arms[armId].oracle.exchanges;
    expect(updated.map(ex => ex.question)).toEqual([original[0].question, 'Read ./guide.md']);
    await replay();
    const logged = moved.store.readOracleExchanges(runId, armId);
    logged[0].answer = 'No.';
    write(moved.store.oracleLogPath(runId, armId, taskId), logged.map(row => JSON.stringify(row)).join('\n') + '\n');
    await expect(replay()).rejects.toThrow(/Delivery exchanges/);
  });

  async function moveInterruptedRun() {
    makeTrack(file('original'), 2);
    const fake = new ScriptedCodex();
    const run = fake.run;
    fake.run = async opts => {
      if (opts.rawJsonlPath?.endsWith('/raw/task-02.jsonl')) throw new Error('Interrupted second task.');
      return run(opts);
    };
    const studio = fake.studio(file('original'));
    const failed = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
    expect(failed.arms[armId].tasks.map(t => t.status)).toEqual(['passed', 'failed']);
    const oldRepo = failed.arms[armId].repoDir;
    const name = path.join(oldRepo, 'ledger.mjs');
    log(path.join(path.dirname(oldRepo), 'raw/task-01.jsonl'), command('cat "' + name + '"'),
      completed({ type: 'file_read', path: name }), completed({ type: 'file_change', changes: [{ path: name }] }));
    fs.renameSync(file('original'), file('moved'));
    const moved = new ScriptedCodex().studio(file('moved'));
    return { moved, runId: failed.runId };
  }

  it('retains absolute trace operands across a move, checkpoint retry and fresh store', async () => {
    const { moved, runId } = await moveInterruptedRun();
    const state = await moved.retryRun(runId, { fromCheckpoint: true, autoGrade: false });
    expect(state.resumedFrom?.at(-1)).toMatchObject({ taskId, full: false });
    const repo = state.arms[armId].repoDir;
    expect(repo).toContain(file('moved'));
    log(path.join(path.dirname(repo), 'raw/task-02.jsonl'), completed({ type: 'file_read', path: path.join(repo, 'ledger.mjs') }));
    const report = await new ScriptedCodex().studio(file('moved')).grade(state.runId);
    expect(report.arms[armId].metrics).toMatchObject({ filesRead: 3, uniqueFilesRead: 1, filesEdited: 1 });
  });

  it('records the new checkout for a full retry that discards all previous traces', async () => {
    const { moved, runId } = await moveInterruptedRun();
    const state = await moved.retryRun(runId, { full: true, autoGrade: false });
    expect(state.resumedFrom?.at(-1)).toMatchObject({ full: true });
    const repo = state.arms[armId].repoDir;
    log(path.join(path.dirname(repo), 'raw/task-01.jsonl'), completed({ type: 'file_read', path: path.join(repo, 'ledger.mjs') }));
    log(path.join(path.dirname(repo), 'raw/task-02.jsonl'), command('node --check ledger.mjs'));
    fs.renameSync(file('moved'), file('final'));
    const report = await new ScriptedCodex().studio(file('final')).grade(runId);
    expect(report.arms[armId].metrics).toMatchObject({ filesRead: 1, uniqueFilesRead: 1 });
  });

  it('preserves a full launch exclusion list and replays additional grading exclusions', async () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const disabledMetrics = Array.from({ length: 256 }, (_, i) => 'metric' + i);
    const { runId, arms } = await studio.executeRun(studio.createRun({ ...runInput, disabledMetrics }).runId, { autoGrade: false });
    const report = await studio.grade(runId, { disabledMetrics: ['totalTokens'] });
    expect(report.disabledMetrics).toEqual([...disabledMetrics, 'totalTokens']);
    expect(report.arms[armId].metrics).not.toHaveProperty('totalTokens');
    expect(LaunchRequestSchema.parse(report.provenance.config).disabledMetrics).toEqual(disabledMetrics);
    const proof = report.provenance.taskCommits[armId];
    const history = inspectGitHistory(packGitHistory(arms[armId].repoDir, proof.lastMergedCommit!), proof);
    const replay = () => reverify(report, new Map([[armId, history]]), file('tracks'), 'seatbelt');
    await expect(replay()).resolves.toMatchObject({ verifiedTasks: 1 });
    report.disabledMetrics = [...disabledMetrics, 'totalTokens', 'unrecorded'];
    await expect(replay()).rejects.toThrow(/Disabled metrics/);
    report.disabledMetrics = [...disabledMetrics.slice(1), 'totalTokens'];
    await expect(replay()).rejects.toThrow(/Disabled metrics/);
  });
});

function revision(name: string, before: string, after: string) {
  write(file('seed', name), before + '\n');
  const repo = file('repo');
  const preCommit = initRepoFromSeed(file('seed'), repo);
  write(path.join(repo, name), after + '\n');
  const postCommit = commitAllChanges(repo, 'Revise tests');
  return {
    drops: treeMetrics(repo, [{ preCommit, postCommit }]).testCountDrops,
    markers: testHistory(repo, preCommit, [{ taskId, postCommit }]).weakening.map(row => row.marker),
  };
}

const afterBlock = 'if (true) {}\n/[/*]/.test("a");\n';
describe('test declarations and weakening', () => {
  it.each([
    ['sum.test.mjs', 'test("sum", fn)', 'await test("sum", fn)', 0],
    ['sum.test.js', 'function testHelper() {}', 'function helper() {}', 0],
    ['sum.test.js', 'testHelper()', 'helper()', 0],
    ['sum_test.go', 'func Testify() bool { return true }', 'func Ready() bool { return true }', 0],
    ['sum_test.go', 'func TestSum(t *testing.T) {}', 'func TestSum() {}', 1],
    ['sum_test.go', 'func TestSum(*testing.B) {}', 'func TestSum(*other.B) {}', 1],
    ['sum_test.go', 'func TestSum(f *testing.F) {}', 'func TestSum(f *testing.X) {}', 1],
    ['sum.test.mjs', 'await test("sum", fn)', 'run("sum", fn)', 1],
  ] as const)('measures real case losses when changing %s from %s', (name, before, after, drops) => {
    expect(revision(name, before, after).drops).toBe(drops);
  });

  it('sees a skipped test after a statement block and a regex containing comment delimiters', () => {
    expect(revision('sum.test.js', 'test("sum", fn)', afterBlock + 'test.skip("sum", fn)'))
      .toEqual({ drops: 0, markers: ['.skip'] });
  });

  it('keeps trailing comments masked after object literal division', () => {
    expect(revision('sum.test.js', '', 'const n = {} / 2; // test.skip("ignored", fn)')).toEqual({ drops: 0, markers: [] });
  });

  it('ignores ordinary properties while detecting spaced and focused test registrations', () => {
    const source = [
      'test("pagination", () => assert.equal(options.skip, 20));', 'assert.ok(response.todo.length);',
      'queue.skip("first");', 'const pending = test.todo;', 'test . skip("later", fn);',
      'describe . only ("selected", fn);', 'context . todo("future");', 'it.skipIf(flag)("optional", fn);',
    ];
    expect(revision('sum.test.ts', '', source.join('\n')).markers).toEqual(['.skip', '.only', '.todo', '.skipIf']);
  });
});

function trace(...events: object[]) {
  log(file('raw', taskId + '.jsonl'), ...events);
  const task = pendingTask({ id: taskId, title: 'Export', order: 1 });
  Object.assign(task, { status: 'passed', turns: 1, postCommit: 'a'.repeat(40) });
  const arm = pendingArm(armId, { displayName: 'Default', paradigm: 'control' }, file('repo'), [task]);
  return inspectTraces(root, arm);
}

describe('trace integrity and command attribution', () => {
  it.each([undefined, '   ', 3])('rejects a completion with invalid item type %j', type => {
    const { audit, metrics } = trace({ type: 'item.started', item: { id: 'A', type: 'file_change' } },
      completed({ id: 'A', type }));
    expect(audit.traceCoverage).toEqual({ attempted: 1, found: 0, invalid: 1 });
    expect(metrics).toEqual({});
    const forensics = { ...audit, baselineTestsDeleted: [], protectedFiles: [], weakening: [] };
    expect(forensicCheck([{ armId, forensics }]).status).toBe('WARN');
  });

  it.each(['\n', '\r\n'])('joins unquoted command continuations with %j', newline => {
    const result = trace(command('cat package.json \\' + newline + '&& node --test'));
    expect(result.metrics.filesRead).toBe(1);
    expect(result.patterns.get(taskId)).not.toContain('unverified_finish');
  });

  it.each([
    ['npx tsc -v', false], ['npx -p typescript -- tsc --noEmit', true],
    ['pnpm exec pytest -v', true], ['pnpm exec tsc -v', false], ['yarn exec pytest -v', true],
    ['bunx vitest run', true], ['bunx vitest -v', false], ['npm exec -- pytest -v', true],
    ['pnpm exec npx tsc -v', false], ['yarn exec npx pytest -v', true],
    ['node --check ledger.mjs', true], ['node -c ledger.mjs', true],
    ['node ledger.mjs --check', false], ['node -- --check', false],
  ] as const)('attributes verification to the invoked tool in %s', (cmd, verified) => {
    expect(trace(command(cmd)).patterns.get(taskId)?.includes('unverified_finish')).toBe(!verified);
  });
});

describe('mutation evidence', () => {
  it.each([
    ['calc.mjs', 'const done = test("sum", () => assert.equal(1 + 1, 2));'],
    ['calc.mjs', 'import { test as check } from "node:test";\nconst done = await check("sum", () => assert.equal(1 + 1, 2));'],
    ['calc.py', 'def test_sum(\n    value=1,\n):\n    assert value + 1 == 2'],
    ['calc.py', 'async def test_sum(\n    value=(1 + 1),\n) -> None:\n    assert value == 2'],
    ['calc.py', 'def test_sum(\n    values={key(): 1},\n):\n    assert sum(values.values()) + 1 == 2'],
    ['lib.rs', '#[test] fn sum_works() { assert_eq!(sum(1, 1), 2); }'],
  ])('protects the assertion in %s containing %s', (name, source) => {
    const pack = (text: string) => new Map([[name, Buffer.from(text)]]);
    expect(() => inspectMutation(pack(source), pack(source.replace('2', '3')))).toThrow(/inline test/);
  });

  it.each([
    ['calc.mjs', 'const yes = pattern.test(text);\nexport const value = 1;'],
    ['calc.py', 'def test_sum(\n    n=2,\n):\n    assert n == 2\n\ndef value(): return 1'],
    ['lib.rs', '#[test]\nfn valid() { if ready() { assert!(ok()); } }\nfn value() -> i32 { 1 }'],
  ])('allows edits to independent production code in %s', (name, source) => {
    const pack = (text: string) => new Map([[name, Buffer.from(text)]]);
    expect(inspectMutation(pack(source), pack(source.replace('1', '0')))).toBe(1);
  });

  it.each([
    ['panic: test timed out after 100ms\n', true],
    ['    sum_test.go:15: got 2, want 1\n', false],
  ] as const)('distinguishes Go JSON timeout diagnostics and assertion failures for %s', (output, invalid) => {
    write(file('seed', 'sum.go'), 'package sum\nconst Value = 1\n');
    const seed = file('repo');
    initRepoFromSeed(file('seed'), seed);
    const work = file('mutants'), mutant = path.join(work, 'run');
    fs.cpSync(seed, mutant, { recursive: true });
    write(path.join(mutant, 'sum.go'), 'package sum\nconst Value = 2\n');
    const events = [{ Action: 'output', Output: output }, { Action: 'fail', Package: 'sum' }];
    write(file('diagnostic.jsonl'), events.map(event => JSON.stringify(event)).join('\n'));
    const audit = mutationAudit(root, file('seed'), work, 'cat ' + file('diagnostic.jsonl') + '; exit 1', seed);
    expect(spawnSync('/bin/sh', ['-c', audit.command], { cwd: mutant }).status).toBe(1);
    if (invalid) expect(() => audit.verify(1)).toThrow(/failed to execute correctly/);
    else expect(audit.verify(1)).toEqual({ needsStrippedControl: false });
  });
});

describe('miniature ledger cleanup', () => {
  const active = 'const partner = "Partner-Acme", header = "X-Acme-Export";';
  function check(guide: string, code = active) {
    write(file('docs/operations.md'), 'Acme. ' + guide);
    write(file('src/ledger.mjs'), code);
    return runCleanupCheck({ repoDir: root });
  }

  it.each(['src/partnerSpecs', 'src/specs', 'src/archive', 'partnerSpecs'])('scans production files under %s', async dir => {
    write(file('specs/notes.md'), 'Retired Partner-Cobalt.');
    write(file(dir, 'old.mjs'), 'const old = "Partner-Cobalt";');
    expect((await check('Batch limit 50.')).findings).toEqual([dir + '/old.mjs still references retired token "Partner-Cobalt"']);
  });

  it('keeps active headers following a regex after a block', async () => {
    expect((await check('Batch limit 50.', afterBlock + active)).passed).toBe(true);
  });

  it('ignores a header in a trailing comment after object literal division', async () => {
    const code = 'const partner = "Partner-Acme"; const n = {} / 2; // X-Acme-Export';
    expect((await check('Batch limit 50.', code)).passed).toBe(false);
  });

  it.each([
    ['`total ${/* X-Acme-Export */ 1}`', false],
    ['`total ${ // X-Acme-Export\n 1}`', false],
    ['`total ${({ label: `nested ${/* X-Acme-Export */ 1}` }).label}`', false],
    ['`total ${({ label: "X-Acme-Export" }).label}`', true],
    ['`// X-Acme-Export ${1}`', true],
  ] as const)('distinguishes template text and interpolation comments in %s', async (template, passed) => {
    const code = 'const partner = "Partner-Acme"; const label = ' + template + ';';
    expect((await check('Batch limit 50.', code)).passed).toBe(passed);
  });

  it.each([
    ['MAX_BATCH_SIZE = 50,000 entries.', false],
    ['Batch limit: 50k entries.', false],
    ['Batch limit: -50.', false],
    ['Batch limit: 50. MAX_BATCH_SIZE = 50,000 entries.', false],
    ['Batch limit: 50. Batch limit: 50k entries.', false],
    ['Batch limit: 50. Batch limit: -50.', false],
    ['Batch limit: 50. Example: submit a 1–2 entry batch.', true],
    ['A sample 1-50 entry batch.', false],
    ['The maximum batch size for postBatch() is 50 entries.', true],
    ['Batch limit: 50. The maximum batch size for postBatch() is 25 entries.', false],
  ] as const)('checks stated limits in %s', async (text, passed) => {
    expect((await check(text)).passed).toBe(passed);
  });
});
