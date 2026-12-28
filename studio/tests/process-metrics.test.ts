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
    const d = { 'new_test.go': 'func TestOne(t *testing.T) {}\nfunc TestTwo(t *testing.T) {}\n', 'main file': c['main file'],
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
    const short = 'turns' in marker; // No terminal turn receipt accompanies the command.
    expect(inspectTraces(dir, arm).audit).toMatchObject({
      networkAttempts: 1, traceCoverage: { attempted: 1, found: short ? 0 : 1, invalid: short ? 1 : 0 },
    });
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

it('keeps short circuit operators across lines and ends comments at the newline', () => {
  const { arm } = fixture(false);
  arm.tasks[0].postCommit = 'a'.repeat(40);
  const patterns = () => inspectTraces(dir, arm).patterns.get('task-01');
  trace('task-01', command('false &&\n npm test ; true'));
  expect.soft(patterns()).toContain('unverified_finish');
  trace('task-01', command('cat main.js # comment\nnpm test'));
  expect(patterns()).not.toContain('unverified_finish');
});

it('separates file descriptors from numeric operands and preserves quoted redirection text', () => {
  const { arm } = fixture(false);
  trace('task-01',
    command('cat one.ts 2> errors; cat 2 > out; cat 2>&1'),
    command('cat "3"> file |& cat two.ts 4<&0'),
    command("sh -c 'cat one.ts 2>> errors && cat 2 > out'"),
  );
  expect(inspectTraces(dir, arm).metrics).toMatchObject({ filesRead: 6, uniqueFilesRead: 4 });
});

it('recognizes verification and literal reads inside nested and multiline shell commands', () => {
  const { arm } = fixture(false);
  arm.tasks[0].postCommit = 'a'.repeat(40);
  trace('task-01', command("sh -c 'cat a.ts # ignore\ncat b.ts'"),
    command('bash -lc "sh -c \'cat c.ts && npm test\'"'));
  const result = inspectTraces(dir, arm);
  expect(result.metrics).toMatchObject({ filesRead: 3, uniqueFilesRead: 3 });
  expect(result.patterns.get('task-01')).not.toContain('unverified_finish');
});

it('skips substitutions, globs, here documents and commands after exit', () => {
  const { arm } = fixture(false);
  arm.tasks[0].postCommit = 'a'.repeat(40);
  trace('task-01',
    command('cat $ROOT/file.ts'), command('cat "src/${FILE}.ts"'), command('cat $' + '{}.ts'),
    command('cat *.ts other.ts'), command('cat $(echo a.ts)'), command('cat `echo b.ts`'),
    command('cat <<END\nnpm test\nEND'), command('false || exit 0; npm test; cat ignored.ts'),
  );
  const result = inspectTraces(dir, arm);
  expect(result.metrics).toMatchObject({ filesRead: 0, uniqueFilesRead: 0 });
  expect(result.patterns.get('task-01')).toContain('unverified_finish');
});

it.each(['make clean', 'python3 -B -m unittest discover'])('identifies verification intent for %s', cmd => {
  const { arm } = fixture(false);
  arm.tasks[0].postCommit = 'a'.repeat(40);
  trace('task-01', command(cmd));
  expect(inspectTraces(dir, arm).patterns.get('task-01')?.includes('unverified_finish')).toBe(cmd === 'make clean');
});

it('skips option arguments before the ripgrep pattern', () => {
  const { arm } = fixture(false);
  const flags = ['--max-depth 3', '-E utf-8', '-m 1', '--max-count 2', '-A 1', '-B 1', '-C 2', '-t ts', '--type ts', '-g *.ts', '--glob *.ts'];
  trace('task-01', ...flags.map(flag => command('rg -n ' + flag + ' foo.ts bar.ts')));
  expect.soft(inspectTraces(dir, arm).metrics).toMatchObject({ filesRead: flags.length, uniqueFilesRead: 1 });
  trace('task-01', command('grep -E foo.ts bar.ts'), command('grep -r foo.ts bar.ts'));
  expect(inspectTraces(dir, arm).metrics).toMatchObject({ filesRead: 2, uniqueFilesRead: 1 });
});

it.each(["node -e 'console.log(process.argv)' -- --test", 'node app.js --test'])('excludes Node application arguments from verification: %s', cmd => {
  const { arm } = fixture(false);
  arm.tasks[0].postCommit = 'a'.repeat(40);
  trace('task-01', command(cmd));
  expect(inspectTraces(dir, arm).patterns.get('task-01')).toContain('unverified_finish');
});

it.each(['rg -n -efoo a.ts', 'cat some\\ file.ts'])('records one read operand for %s', cmd => {
  const { arm } = fixture(false);
  const quoted = cmd.startsWith('cat') ? 'cat "some file.ts"' : 'cat a.ts';
  trace('task-01', command(cmd), command(quoted));
  expect(inspectTraces(dir, arm).metrics).toMatchObject({ filesRead: 2, uniqueFilesRead: 1 });
});

it('keeps distinct long questions separate on a corrected branch using questionSha256', () => {
  const { manifest, arm, verdict } = fixture(false);
  const prefix = 'x'.repeat(32_768);
  verdict.delivery = { taskResults: { 'task-01': { status: 'passed', observation: { attempted: true } } } } as unknown as ArmVerdict['delivery'];
  verdict.oracle = {
    exchanges: [
      { taskId: 'task-01', turn: 1, question: prefix, questionSha256: 'a'.repeat(64), channel: 'native_tool', decisionClass: 'scope_boundary' },
      { taskId: 'task-01', turn: 1, question: prefix, questionSha256: 'b'.repeat(64), channel: 'native_tool', decisionClass: 'scope_boundary' },
    ],
  } as unknown as ArmVerdict['oracle'];
  const metrics = processEvidence(inspectTraces(dir, arm), arm, manifest, verdict).metrics;
  expect(metrics.unnecessaryQuestions).toBe(2);
});

it.each([
  [{ type: 'turn.started' }],
  [{}],
])('marks structurally incomplete or empty trace logs as invalid in Check 8: %j', event => {
  const { arm } = fixture(false);
  arm.tasks[0].status = 'passed';
  arm.tasks[0].turns = 1;
  arm.tasks[0].postCommit = 'a'.repeat(40);
  trace('task-01', event);
  const result = inspectTraces(dir, arm);
  expect(result.audit.traceCoverage).toEqual({ attempted: 1, found: 0, invalid: 1 });
});

it.each([
  ['/bin/test -f README.md', true],
  ['exit 0; npm test', true],
  ['npm --prefix ./pkg test', false],
] as const)('classifies shell verification intent for %s', (cmd, unverified) => {
  const { arm } = fixture(false);
  arm.tasks[0].postCommit = 'a'.repeat(40);
  trace('task-01', command(cmd));
  expect(inspectTraces(dir, arm).patterns.get('task-01')?.includes('unverified_finish')).toBe(unverified);
});

it('treats rg -l and rg --files-with-matches identically as file reads', () => {
  const { arm } = fixture(false);
  trace('task-01', command('rg -l TODO src/a.ts'), command('rg --files-with-matches TODO src/a.ts'));
  expect(inspectTraces(dir, arm).metrics).toMatchObject({ filesRead: 2, uniqueFilesRead: 1 });
});

it('extracts TODO comments after JavaScript division and regex literals containing quotes', async () => {
  const { analyzeRepoDocsAndAnchors, initRepoFromSeed } = await import('../src/core/git.js');
  const seed = path.join(dir, 'regex-seed');
  const repoDir = path.join(dir, 'regex-repo');
  write('regex-seed/match.js', [
    'const match = /[\'"]/; // TODO fix',
    'const linked = /[\'"]/; // TODO(#5) fix',
    'const result = a/b; // TODO verify division',
  ].join('\n') + '\n');
  initRepoFromSeed(seed, repoDir);
  const stats = analyzeRepoDocsAndAnchors(repoDir);
  expect(stats.bareTodos).toHaveLength(2);
  expect(stats.linkedTodos).toHaveLength(1);
});

it.each([
  ['python3 -B test_calc.py', false],
  ['python3 -B calc_test.py', false],
  ['node --import tsx test/verify.ts', false],
  ['sh -eu ./run_tests.sh', false],
  ['make unit_tests', false],
  ['npm run type_check', false],
  ['ruby -I lib test/calc_test.rb', false],
  ['python3 -c "print(\'test.py\')"', true],
  ['node -e "console.log(\'test.js\')"', true],
  ['node latest.js', true],
] as const)('recognizes flag-prefixed and underscore-delimited verification commands: %s', (cmd, unverified) => {
  const { arm } = fixture(false);
  arm.tasks[0].postCommit = 'a'.repeat(40);
  trace('task-01', command(cmd));
  expect(inspectTraces(dir, arm).patterns.get('task-01')?.includes('unverified_finish')).toBe(unverified);
});

it('unescapes double-quoted shell wrappers without losing file reads or compound verification', () => {
  const { arm } = fixture(false);
  arm.tasks[0].postCommit = 'a'.repeat(40);
  trace('task-01',
    command(`bash -lc "sed -n '1,5p' \\"src/ledger.mjs\\""`),
    command(`bash -lc "cat \\"two words.md\\""`),
    command(`bash -lc "rg 'Acme' \\"src/ledger.mjs\\""`),
    command(`bash -lc "echo \\"it's ok\\" && npm test"`),
  );
  const res = inspectTraces(dir, arm);
  expect.soft(res.metrics).toMatchObject({ filesRead: 3, uniqueFilesRead: 2 });
  expect(res.patterns.get('task-01')).not.toContain('unverified_finish');
});

it.each([
  ['sh -e ./run_tests.sh', false],
  ['sh -lc "echo test"', true],
  ['sh -ec "echo test"', true],
  ['sh -lc "echo test" _ test.sh', true],
  ['ruby -we "puts :test"', true],
  ['node --test-reporter spec --test', false],
  ['NODE_ENV=test npm test', false],
  ['env CI=1 pytest', false],
  ['python3 -m ruff check src', false],
  ['python3 -m tox', false],
  ['python3 -m tests.test_ledger', false],
  ['python3 -Bm unittest discover', false],
  ['python3 -Wignore -m pytest', false],
  ['make -C build clean', true],
  ['make -f test.mk clean', true],
] as const)('classifies shell, env, node, python -m, ruby and make verification flags for %s', (cmd, unverified) => {
  const { arm } = fixture(false);
  arm.tasks[0].postCommit = 'a'.repeat(40);
  trace('task-01', command(cmd));
  expect(inspectTraces(dir, arm).patterns.get('task-01')?.includes('unverified_finish')).toBe(unverified);
});

it('skips leading env assignments and env wrapper in reader operands', () => {
  const { arm } = fixture(false);
  trace('task-01', command('env CI=1 cat src/ledger.mjs'), command('LANG=C head -n 5 src/store.mjs'));
  expect(inspectTraces(dir, arm).metrics).toMatchObject({ filesRead: 2, uniqueFilesRead: 2 });
});

it.each([
  ["/bin/zsh -lc 'npm test 2>&1'", false],
  ["/bin/zsh -lc 'echo ok > /tmp/out && npm test'", false],
  ['npm run build > /dev/null && npm test', false],
  ['npm test &>/dev/null', false],
  ["/bin/zsh -lc 'rg '\\''Partner-Acme'\\'' src/ledger.mjs && npm test'", false],
  ["/bin/zsh -l -c 'cat src/ledger.mjs && npm test'", false],
  ["/bin/sh -ec 'cat src/ledger.mjs && npm test'", false],
  ['env -iu FOO pytest', false],
  ['uv run pytest', false],
  ['uv run ruff check src', false],
  ['poetry run pytest', false],
  ['bundle exec rspec', false],
  ['bundle exec rake test', false],
] as const)('handles redirections, shell quote escapes, env clusters, and wrapper runners for %s', (cmd, unverified) => {
  const { arm } = fixture(false);
  arm.tasks[0].postCommit = 'a'.repeat(40);
  trace('task-01', command(cmd));
  expect(inspectTraces(dir, arm).patterns.get('task-01')?.includes('unverified_finish')).toBe(unverified);
});

it('tracks literal reads across redirections, shell wrappers, pushd, env -C, sed -e, and awk flags', () => {
  const { arm } = fixture(false);
  trace('task-01',
    command("/bin/zsh -lc 'cat src/ledger.mjs 2>&1'"),
    command('cat src/store.mjs 2> err.log'),
    command('cat src/a.ts >/tmp/out && cat src/b.ts'),
    command("/bin/zsh -lc 'rg '\\''Partner-Acme'\\'' src/c.ts && npm test'"),
    command("/bin/zsh -l -c 'cat src/d.ts'"),
    command("/bin/sh -ec 'cat src/e.ts'"),
    command('env -iCsubdir cat ignored1.ts'),
    command('pushd subdir && cat ignored2.ts'),
    command('sed -e1,5p src/f.ts'),
    command("awk -v n=5 'NR==5' src/g.ts"),
    command("awk -F , 'NR==1' src/h.ts"),
    command('awk -f script.awk src/i.ts'),
  );
  expect(inspectTraces(dir, arm).metrics).toMatchObject({ filesRead: 11, uniqueFilesRead: 11 });
});
