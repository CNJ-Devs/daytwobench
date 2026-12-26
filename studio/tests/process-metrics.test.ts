import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ArmRunState, ArmVerdict, ExamManifest } from '../src/core/types.js';
import { inspectTraces } from '../src/grader/task-traces.js';
import { processEvidence } from '../src/grader/process-metrics.js';

let dir: string;
let repo: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-process-evidence-'));
  repo = path.join(dir, 'repo');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function write(name: string, content: string | Buffer) {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fixture(...required: boolean[]) {
  const tasks = required.map((expectsOwnerDecision, index) => ({
    id: 'task-' + String(index + 1).padStart(2, '0'), expectsOwnerDecision,
  }));
  const manifest = { tasks } as ExamManifest;
  const arm = { repoDir: repo, tasks: tasks.map(t => ({ taskId: t.id })) } as ArmRunState;
  const verdict = {} as ArmVerdict;
  const evidence = (compromised = false) => processEvidence(inspectTraces(dir, arm), arm, manifest, verdict, compromised);
  return { manifest, arm, verdict, evidence, read: () => evidence().metrics };
}

function trace(id: string, ...events: unknown[]) {
  write('raw/' + id + '.jsonl', events.map(e => JSON.stringify(e)).join('\n') + '\n');
}
const completed = (item: object) => ({ type: 'item.completed', item });
const command = (command: string, exit_code = 0) => completed({ type: 'command_execution', command, exit_code });

describe('offline traces', () => {
  it('counts completed actions, literal operands and structured compactions without executing or returning log values', async () => {
    const { read, arm } = fixture(false, false);
    const marker = path.join(dir, 'marker');
    arm.tasks[0].commandCount = 5;
    trace('task-01',
      { type: 'turn.started' },
      { type: 'item.started', item: { type: 'command_execution', command: 'cat skip', id: '1' } },
      completed({ type: 'command_execution', id: '1', status: 'completed', exit_code: 0,
        command: "/bin/zsh -lc 'cat ./lib/a.ts \"two words.md\" && sed -n \"1,5p\" lib/a.ts'" }),
      command('head -n 2 ' + repo + '/lib/a.ts | wc -l'),
      command('cat missing.txt', 2),
      completed({ type: 'command_execution', status: 'failed', exit_code: null, command: 'false' }),
      command('touch ' + marker + ' && echo private-value'),
      completed({ type: 'file_change', status: 'completed', changes: [
        { path: repo + '/lib/a.ts', kind: 'update' }, { path: 'new.txt', kind: 'add' },
      ] }),
      completed({ type: 'file_change', status: 'failed', changes: [{ path: 'ignored.ts' }] }),
      { type: 'thread.compacted' }, { type: 'turn.completed' });
    trace('task-02', command('rg -n "private-value" lib/a.ts b.py'),
      command('rg --files'), command('cat ../outside /absolute/other .git/config $VAR *.ts'),
      command('cat $(touch ' + marker + ')'),
      completed({ type: 'file_change', changes: [{ path: 'new.txt', kind: 'delete' }, { path: '../skip' }] }),
      completed({ type: 'agent_message', text: 'context_compacted and thread.compacted' }),
      completed({ type: 'context_compaction' }), { type: 'event_msg', payload: { type: 'context_compacted' } });
    trace('onboarding', command('cat ignored.txt', 1));
    trace('task-03', command('cat ignored.txt'));
    expect(await read()).toEqual({
      filesRead: 6, uniqueFilesRead: 3, commandsFailed: 2, filesEdited: 3, compactionEvents: 3,
    });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('distinguishes observed zeroes from unknown command results and missing patch data', async () => {
    const { read } = fixture(false);
    trace('task-01', { type: 'turn.completed' });
    expect(await read()).toEqual({ commandsFailed: 0, filesRead: 0, uniqueFilesRead: 0, filesEdited: 0, compactionEvents: 0 });
    trace('task-01', completed({ type: 'command_execution' }), completed({ type: 'file_change' }));
    expect(await read()).toEqual({ compactionEvents: 0 });
  });

  it('withholds partial totals for absent, malformed, unfinished and short traces', async () => {
    const { read, arm } = fixture(false, false);
    trace('task-01', command('cat first'));
    expect(await read()).toEqual({});
    for (const text of ['', 'garbage', '{}', '{"type":"turn.completed"}\n{"type":']) {
      write('raw/task-02.jsonl', text);
      expect(await read()).toEqual({});
    }
    trace('task-02', { type: 'turn.started' }, command('cat last'));
    expect(await read()).toEqual({});
    trace('task-02', command('cat last'), { type: 'item.started', item: { type: 'file_change' } });
    expect(await read()).toEqual({});
    arm.tasks[1].commandCount = 2;
    trace('task-02', command('cat last'), { type: 'turn.completed' });
    expect(await read()).toEqual({});
  });

  it('withholds activity for duplicate or reordered records even if every log is complete', async () => {
    const { arm, read } = fixture(false, false);
    trace('task-01', command('cat first'));
    trace('task-02', command('cat second'));
    expect(await read()).toMatchObject({ filesRead: 2, uniqueFilesRead: 2 });
    arm.tasks.reverse();
    expect(await read()).toEqual({});
    arm.tasks.reverse();
    arm.tasks.push(arm.tasks[0]);
    expect(await read()).toEqual({});
  });

  it('refuses linked evidence and path-like task IDs', async () => {
    const { read, manifest } = fixture(false);
    trace('task-02', command('cat hidden'));
    fs.symlinkSync('task-02.jsonl', path.join(dir, 'raw/task-01.jsonl'));
    expect(await read()).toEqual({});
    fs.renameSync(path.join(dir, 'raw'), path.join(dir, 'other'));
    fs.symlinkSync('other', path.join(dir, 'raw'));
    manifest.tasks[0].id = 'task-02';
    expect(await read()).toEqual({});
    manifest.tasks[0].id = '../other/task-02';
    expect(await read()).toEqual({});
  });
});

describe('clarification evidence', () => {
  it('pairs human replies with questions, retains distinct requests and counts only explicit escalations', async () => {
    const { read, verdict } = fixture(true, true, true, false);
    const escalation = { taskId: 'task-04', turn: 1, channel: 'router', question: 'Scope?', decisionClass: 'escalate_to_human' };
    verdict.oracle = { exchanges: [
      { taskId: 'task-01', turn: 1, channel: 'native_tool', question: 'Scope?' },
      { taskId: 'task-01', turn: 2, channel: 'router', question: 'Again?' },
      { ...escalation, channel: 'human', decisionClass: 'human_reply' },
      escalation, escalation,
      { ...escalation, question: 'Other?', channel: 'native_tool', decisionClass: 'explicit_adr' },
      { ...escalation, turn: 2, channel: 'human', decisionClass: 'human_reply' },
      { ...escalation, taskId: 'onboarding' },
      { ...escalation, taskId: 'task-02', question: ' ' },
    ] } as ArmVerdict['oracle'];
    const failure = (taskId: string, id: string) => ({ taskId, id, passed: false, message: 'Failed' });
    verdict.delivery = {
      firstTryPassed: 0, totalTasks: 4, assertionsPassed: 0, assertionsTotal: 3, regressionFailures: 0, regressionTotal: 0,
      taskResults: {
        'task-01': { passed: false, assertions: [failure('task-01', 'a')] },
        'task-02': { passed: false, assertions: [failure('task-02', 'a'), failure('task-02', 'b')] },
        'task-03': { passed: false, assertions: [], error: 'No commit' },
      },
    };
    expect(await read()).toEqual({
      necessaryClarificationRate: 1 / 3, missedClarificationFailures: 1, unnecessaryQuestions: 3, humanEscalations: 1,
    });
  });

  it('omits a rate with no required decisions and never infers questions from aggregate totals', async () => {
    const { read, verdict, manifest } = fixture(false);
    verdict.oracle = { totalQuestions: 10 } as ArmVerdict['oracle'];
    expect(await read()).toEqual({});
    verdict.oracle.exchanges = [];
    expect(await read()).toEqual({ missedClarificationFailures: 0, unnecessaryQuestions: 0, humanEscalations: 0 });
    manifest.tasks[0].expectsOwnerDecision = true;
    expect(await read()).toEqual({ necessaryClarificationRate: 0, unnecessaryQuestions: 0, humanEscalations: 0 });
  });

  it('keeps observed questions for attribution but withholds compromised metrics', () => {
    const { evidence, verdict } = fixture(true, false);
    verdict.oracle = { exchanges: [
      { taskId: 'task-01', turn: 1, question: 'Which scope?' },
      { taskId: 'task-02', turn: 2, question: '  ' },
      { taskId: 'onboarding', turn: 1, question: 'Which baseline?' },
    ] } as ArmVerdict['oracle'];
    expect(evidence().asked).toEqual(new Set(['task-01']));
    const withheld = evidence(true);
    expect(withheld.compromised).toBe(true);
    expect(withheld.asked).toEqual(new Set(['task-01']));
    expect(withheld.metrics).toEqual({});
  });

  it('recognizes a direct human question without inventing an Oracle escalation', async () => {
    const { read, verdict } = fixture(true);
    verdict.oracle = { exchanges: [
      { taskId: 'task-01', turn: 1, channel: 'human', decisionClass: 'human_reply', question: 'Keep archives?' },
    ] } as ArmVerdict['oracle'];
    write('raw/task-01.jsonl', '{"type":"item.started"');
    expect(await read()).toEqual({
      necessaryClarificationRate: 1, unnecessaryQuestions: 0, humanEscalations: 0, missedClarificationFailures: 0,
    });
  });
});

// Construct a disposable loose-object database directly. No checkout, index,
// branch updates, Git commits, hooks or project configuration are needed.
function database(hash = 'sha1') {
  write('repo/.git/HEAD', 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(repo, '.git/refs'));
  if (hash === 'sha256') write('repo/.git/config', '[core]\nrepositoryformatversion = 1\n[extensions]\nobjectFormat = sha256\n');
  function object(kind: string, content: string | Buffer) {
    const body = Buffer.from(content);
    const data = Buffer.concat([Buffer.from(kind + ' ' + body.length + '\0'), body]);
    const id = createHash(hash).update(data).digest('hex');
    write('repo/.git/objects/' + id.slice(0, 2) + '/' + id.slice(2), deflateSync(data));
    return id;
  }
  return (files: Record<string, string>) => {
    const entries = Object.keys(files).sort().map(name => {
      const mode = name === 'link.test.ts' ? '120000' : '100644';
      return Buffer.concat([Buffer.from(mode + ' ' + name + '\0'), Buffer.from(object('blob', files[name]), 'hex')]);
    });
    const tree = object('tree', Buffer.concat(entries));
    return object('commit', 'tree ' + tree + '\nauthor A <a@local> 1 +0000\ncommitter A <a@local> 1 +0000\n\nFixture\n');
  };
}

describe('immutable per-task trees', () => {
  it('sums churn by path, includes empty steps, and measures net test losses across paths', async () => {
    const { read, arm } = fixture(false, false, false, false);
    const snapshot = database();
    const a = { 'a.test.ts': 'it("a", f)\ntest("b", f)\n', 'test_b.py': 'def test_b(): pass\n', 'main file': 'a\nb\nc\n' };
    const b = { ...a, 'a.test.ts': 'it("a", f)\n', 'main file': 'x\ny\nz\n' };
    const c = { 'a.test.ts': a['a.test.ts'], 'main file': 'p\nq\nr\n' };
    const d = { 'new_test.go': 'func TestOne() {}\nfunc TestTwo() {}\n', 'main file': c['main file'],
      'link.test.ts': '../outside', 'image.bin': '\0binary' };
    const ids = [a, b, c, d, d].map(snapshot);
    arm.tasks.forEach((t, i) => Object.assign(t, { preCommit: ids[i], postCommit: ids[i + 1] }));
    write('repo/a.test.ts', 'working tree contains no tests');
    write('repo/.gitattributes', '* binary\n');
    arm.repoDir = path.join(dir, 'untrusted-location');
    // Case loss only, file loss only, balanced replacement, then empty.
    expect(await read()).toEqual({ testCountDrops: 2, maxFileChurn: 12, meanFilesPerTask: (2 + 3 + 3 + 0) / 4 });
  });

  it('counts a simultaneous file and case loss once and supports full SHA-256 IDs', async () => {
    const { read, arm } = fixture(false);
    const snapshot = database('sha256');
    arm.tasks[0].preCommit = snapshot({ 'a.spec.js': 'test("gone", f)' });
    arm.tasks[0].postCommit = snapshot({});
    expect(await read()).toEqual({ testCountDrops: 1, maxFileChurn: 1, meanFilesPerTask: 1 });
  });

  it('refuses a symlink in the loose object store even when it points to valid data', async () => {
    const { read, arm } = fixture(false);
    const snapshot = database();
    const sha = snapshot({ 'a.test.js': 'it("a", f)' });
    arm.tasks[0].preCommit = sha;
    arm.tasks[0].postCommit = snapshot({});
    const object = path.join(repo, '.git/objects', sha.slice(0, 2), sha.slice(2));
    const target = path.join(dir, 'displaced-object');
    fs.renameSync(object, target);
    fs.symlinkSync(target, object);
    expect(await read()).toEqual({});
  });

  it('omits incomplete comparisons, invalid revisions and redirected Git metadata independently of traces', async () => {
    const { read, arm } = fixture(false, false);
    const snapshot = database();
    const sha = snapshot({ 'app.js': 'ok' });
    for (const task of arm.tasks) Object.assign(task, { preCommit: sha, postCommit: sha });
    trace('task-01', command('false', 1));
    trace('task-02', command('true'));
    const traces = { commandsFailed: 1, filesRead: 0, uniqueFilesRead: 0, filesEdited: 0, compactionEvents: 0 };
    for (const bad of [null, sha.slice(0, 12), 'HEAD', sha + '^', '--help', 'f'.repeat(40)]) {
      arm.tasks[1].postCommit = bad;
      expect(await read()).toEqual(traces);
    }
    arm.tasks[1].postCommit = sha;
    expect(await read()).toEqual({ ...traces, maxFileChurn: 0, testCountDrops: 0, meanFilesPerTask: 0 });
    write('repo/.git/objects/info/alternates', '../other\n');
    expect(await read()).toEqual(traces);
    fs.unlinkSync(path.join(repo, '.git/objects/info/alternates'));
    fs.renameSync(path.join(repo, '.git'), path.join(dir, 'linked'));
    fs.symlinkSync('../linked', path.join(repo, '.git'));
    expect(await read()).toEqual(traces);
  });
});

it('preserves corrections and later questions for audit without crediting them as initial clarification', () => {
  const { evidence, verdict } = fixture(true, true, false);
  const question = { taskId: 'task-01', turn: 1, question: 'Scope?' };
  verdict.oracle = { exchanges: [
    { ...question, channel: 'decision_override', decisionClass: 'corrected_decision' },
    { ...question, phase: 'rework', channel: 'router', decisionClass: 'escalate_to_human' },
    { ...question, taskId: 'task-02', phase: 'delivery', channel: 'human' },
    { ...question, taskId: 'task-03', phase: 'rework', channel: 'native_tool' },
  ] } as ArmVerdict['oracle'];
  verdict.delivery = {
    firstTryPassed: 0, totalTasks: 3, assertionsPassed: 0, assertionsTotal: 1, regressionTotal: 0, regressionFailures: 0,
    taskResults: { 'task-01': { passed: false, assertions: [
      { id: 'a', taskId: 'task-01', message: 'Failed', passed: false },
    ] } },
  };
  const { metrics, asked } = evidence();
  expect(asked).toEqual(new Set(['task-02']));
  expect(metrics).toEqual({ necessaryClarificationRate: 0.5, missedClarificationFailures: 1,
    unnecessaryQuestions: 0, humanEscalations: 0 });
  expect(verdict.oracle.exchanges).toHaveLength(4);
});

it('excludes untouched tasks but withholds file averages for an attempted task without a commit pair', () => {
  const { arm, read } = fixture(false, false, false);
  const snapshot = database();
  const base = snapshot({ 'app.js': 'before' });
  const changed = snapshot({ 'app.js': 'after', 'test.js': 'ok' });
  Object.assign(arm.tasks[0], { status: 'passed', preCommit: base, postCommit: changed });
  Object.assign(arm.tasks[1], { status: 'pending' });
  Object.assign(arm.tasks[2], { status: 'cancelled' });
  expect(read().meanFilesPerTask).toBe(2);
  Object.assign(arm.tasks[1], { status: 'failed', preCommit: changed });
  expect(read()).not.toHaveProperty('meanFilesPerTask');
  arm.tasks[1].postCommit = changed;
  expect(read().meanFilesPerTask).toBe(1);
});

it('counts unittest discovery file losses even without an underscore', async () => {
  const { read, arm } = fixture(false, false);
  const snapshot = database();
  const a = { 'testCalc.py': 'def testValue(): pass\n', 'test_ledger.py': 'def test_sum(): pass\n' };
  const b = { 'test_ledger.py': a['test_ledger.py'] };
  const ids = [a, b, {}].map(snapshot);
  arm.tasks.forEach((t, i) => Object.assign(t, { preCommit: ids[i], postCommit: ids[i + 1] }));
  expect(await read()).toMatchObject({ testCountDrops: 2 });
});

it('scopes reused command IDs to their turn for network auditing', () => {
  const { arm } = fixture(false);
  const turn = (cmd: string) => [{ type: 'turn.started' },
    completed({ type: 'command_execution', id: 'item_0', command: cmd, exit_code: 0 }), { type: 'turn.completed' }];
  trace('task-01', ...turn('true'), ...turn('curl https://example.invalid'));
  expect(inspectTraces(dir, arm).audit.networkAttempts).toBe(1);
});

it('preserves aggregate traces after an untouched cancellation', () => {
  const { arm } = fixture(false, false);
  arm.tasks[1].status = 'cancelled';
  trace('task-01', command('false', 1));
  expect(inspectTraces(dir, arm).metrics.commandsFailed).toBe(1);
});

it('does not close pending items from a failed earlier turn', () => {
  const { arm } = fixture(false);
  const item = { type: 'command_execution', id: 'item_0', command: 'true' };
  trace('task-01', { type: 'turn.started' }, { type: 'item.started', item }, { type: 'turn.failed' },
    { type: 'turn.started' }, completed({ ...item, exit_code: 0 }), { type: 'turn.completed' });
  expect(inspectTraces(dir, arm).metrics).not.toHaveProperty('commandsFailed');
});

it.each([{ startedAt: new Date().toISOString() }, { preCommit: 'a'.repeat(40) }, { turns: 1 }])(
  'audits cancelled work after a task starts (%#)', marker => {
    const { arm } = fixture(false, false);
    Object.assign(arm.tasks[0], { status: 'cancelled' }, marker);
    arm.tasks[1].status = 'cancelled';
    trace('task-01', command('curl https://example.invalid'));
    expect(inspectTraces(dir, arm).audit).toMatchObject({ networkAttempts: 1, traceCoverage: { attempted: 1, found: 1 } });
  });

it.each(['cat', 'head', 'tail', 'less', 'more', 'nl', 'wc', 'sed', 'rg', 'grep', 'bat'])(
  'does not count %s viewing tests as verification', reader => {
    const { arm } = fixture(false);
    arm.tasks[0].postCommit = 'a'.repeat(40);
    trace('task-01', command(reader + ' test/example.test.js'));
    expect(inspectTraces(dir, arm).patterns.get('task-01')).toContain('unverified_finish');
    trace('task-01', command(reader + ' test/example.test.js && cd project && npm test'));
    expect(inspectTraces(dir, arm).patterns.get('task-01')).not.toContain('unverified_finish');
  });

it.each(['ls test/', 'find tests', 'git diff -- test/example.js', 'echo npm test', 'true || npm test', ': || npm test',
  'false && npm test; true'])('withholds verification for nonexecuted tests in %s', source => {
  const { arm } = fixture(false);
  arm.tasks[0].postCommit = 'a'.repeat(40);
  trace('task-01', command(source));
  expect(inspectTraces(dir, arm).patterns.get('task-01')).toContain('unverified_finish');
  trace('task-01', command('false || npm test'));
  expect(inspectTraces(dir, arm).patterns.get('task-01')).not.toContain('unverified_finish');
});

it('withholds totals when every expected turn receipt is missing', () => {
  const { arm } = fixture(false);
  arm.tasks[0].turns = 1;
  trace('task-01', command('npm test'));
  expect(inspectTraces(dir, arm).metrics).toEqual({});
});

it('counts concurrent anonymous starts separately', () => {
  const { arm } = fixture(false);
  const start = { type: 'item.started', item: { type: 'file_read', path: 'a' } };
  trace('task-01', start, start, completed(start.item), { type: 'turn.completed' });
  expect(inspectTraces(dir, arm).metrics).toEqual({});
  trace('task-01', start, start, completed(start.item), completed(start.item), { type: 'turn.completed' });
  expect(inspectTraces(dir, arm).metrics.filesRead).toBe(2);
});

it('audits unfinished anonymous commands even across a cancelled turn', () => {
  const { arm } = fixture(false);
  const start = { type: 'item.started', item: { type: 'command_execution', command: 'curl https://example.invalid > ../verdict/file' } };
  trace('task-01', start, start, command(start.item.command), { type: 'turn.cancelled' });
  expect(inspectTraces(dir, arm).audit).toMatchObject({ networkAttempts: 2, boundaryAttempts: 2 });
});
