import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commentLines, sourceLiterals, sourceParts } from '../src/core/code-lexer.js';
import { analyzeRepoDocsAndAnchors, commitAllChanges, initRepoFromSeed } from '../src/core/git.js';
import { inspectGitHistory, packGitHistory } from '../src/core/git-evidence.js';
import * as offline from '../src/core/offline.js';
import { CatalogError } from '../src/core/packs.js';
import { emptyProcess } from '../src/core/process.js';
import { emptyUsage, type VerdictReport } from '../src/core/types.js';
import { pendingArm, pendingTask } from '../src/engine/checkpoint.js';
import { forensicCheck, testHistory } from '../src/grader/forensics.js';
import { verifyCitationExists } from '../src/grader/handoff-qa.js';
import { inspectMutation } from '../src/grader/mutation-audit.js';
import { treeMetrics } from '../src/grader/process-metrics.js';
import { reverify } from '../src/grader/reverify.js';
import { inspectTraces } from '../src/grader/task-traces.js';
import * as worker from '../src/grader/worker.js';
import { runCleanupCheck } from '../tracks/mini-oracle-ts/graders/cleanup.mjs';
import { makeTrack, runInput, ScriptedCodex, write } from './bench-fixture.js';

let root: string;
const armId = 'agent-default';
const file = (...parts: string[]) => path.join(root, ...parts);
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-grader-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const command = (command: string) => ({ type: 'command_execution', command, exit_code: 0 });
function log(dir: string, items: object[]) {
  const lines = items.map(item => JSON.stringify({ type: 'item.completed', item }));
  write(path.join(dir, 'raw/task-01.jsonl'), [...lines, '{"type":"turn.completed"}', ''].join('\n'));
}

// Keep the merge history, storage, grading and replay real. Script the
// fixture's command outcome and rubric so the replay can change assertion order.
async function delivery(count = 1, ids = ['ledger']) {
  makeTrack(root, count);
  vi.spyOn(offline, 'runTrackOffline').mockImplementation(async ({ args }) => {
    expect(args).toEqual(['-c', 'node --check ledger.mjs']);
    return { ...emptyProcess, exitCode: 0 };
  });
  const create = worker.graderWorker;
  vi.spyOn(worker, 'graderWorker').mockImplementation((...args) => ({
    ...create(...args),
    runTaskAssertions: async ({ taskId, evaluatedAtTaskId }) => ids.map(id => ({
      id, taskId, message: id, passed: taskId === evaluatedAtTaskId,
    })),
    runFaultInjection: async () => [],
  }));
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const arm = state.arms[armId];
  expect(arm.status, arm.error ?? state.error ?? '').toBe('completed');
  const replay = (report: VerdictReport) => {
    const proof = report.provenance.taskCommits[armId];
    const history = inspectGitHistory(packGitHistory(arm.repoDir, proof.lastMergedCommit!), proof);
    return reverify(report, new Map([[armId, history]]), file('tracks'), 'seatbelt');
  };
  return { studio, state, arm, replay };
}

describe('delivery and stored evidence', () => {
  it('counts a verified delivery consistently after a later checkpoint failure', async () => {
    const { studio, state, arm, replay } = await delivery();
    state.status = arm.status = arm.tasks[0].status = 'failed';
    arm.error = arm.tasks[0].error = 'Checkpoint failed.';
    studio.store.saveState(state);
    const report = await studio.grade(state.runId);
    const verdict = report.arms[armId];
    expect(verdict.metrics).toMatchObject({ firstTryRate: 1, assertionPassRate: 1 });
    expect(verdict.epochs?.[0]).toMatchObject({ firstTryRate: 1, firstTryPassed: 1 });
    await expect(replay(report)).resolves.toMatchObject({ verifiedTasks: 1 });
  });

  it('keeps absolute trace labels after moving and republishing a run', async () => {
    const { studio, state, arm } = await delivery();
    const name = path.join(arm.repoDir, 'ledger.mjs');
    const dir = path.dirname(arm.repoDir);
    log(dir, [
      { type: 'file_read', path: name }, command('cat "' + name + '"'),
      { type: 'file_change', changes: [{ path: name }, { path: name + '/../escape' }] },
      { type: 'file_read', path: arm.repoDir + '-sibling/file' },
    ]);
    const expected = { filesRead: 2, uniqueFilesRead: 1, filesEdited: 1 };
    expect((await studio.grade(state.runId)).arms[armId].metrics).toMatchObject(expected);
    const destination = file('moved');
    fs.mkdirSync(destination);
    for (const child of ['runs', 'tracks']) fs.renameSync(file(child), path.join(destination, child));
    const moved = new ScriptedCodex().studio(destination);
    for (let i = 0; i < 2; i++) {
      const report = await moved.grade(state.runId, { preserveHandoffQa: true });
      expect(report.arms[armId].metrics).toMatchObject(expected);
      expect(JSON.stringify(report)).not.toContain(dir);
      expect(moved.store.loadState(state.runId)?.arms[armId].repoDir).toBe(
        path.join(moved.store.runDir(state.runId), 'arms', armId, 'repo'));
    }
  });

  it('discards mismatched checkout labels when republishing state', () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const { store } = studio;
    const state = studio.createRun(runInput);
    const arm = state.arms[armId];
    const current = arm.repoDir;
    for (const other of [file('unrelated'), current.replace(armId, 'sibling'), current.replace(state.runId, 'other'),
      current.replace('/arms/', '/./arms/'), current.slice(1)]) {
      arm.repoDir = other;
      store.saveState(state);
      const loaded = store.loadState(state.runId)!;
      expect(loaded.arms[armId].repoDir).toBe(current);
      store.saveState(loaded);
      const saved = JSON.parse(fs.readFileSync(store.statePath(state.runId), 'utf8'));
      expect(saved.arms[armId].repoDir).toBe(current);
    }
  });

  it('compares causality and regression identities independent of current and saved order', async () => {
    const ids = ['a', 'b'];
    const { studio, state, replay } = await delivery(2, ids);
    const report = await studio.grade(state.runId);
    const arm = report.arms[armId];
    expect(arm.delivery).toMatchObject({ regressionFailures: 2, regressionTotal: 2, assertionsPassed: 4 });
    const causes = arm.evolution!.regressionCausality;
    const rows = arm.delivery.taskResults['task-02'].observation!.regressions;
    expect(causes.map(c => c.assertionId)).toEqual(ids);
    ids.reverse();
    await expect(replay(report)).resolves.toMatchObject({ verifiedTasks: 2, replays: 1 });
    ids.reverse();
    causes.reverse();
    rows.reverse();
    await expect(replay(report)).resolves.toMatchObject({ verifiedTasks: 2 });
    expect(rows.map(r => r.assertionId)).toEqual(['b', 'a']);
    rows[0].assertionId = 'other';
    await expect(replay(report)).rejects.toThrow(/Task history mismatch/);
  }, 90_000);

  it('reuses validated state on both oracle log paths and ignores an unreached retry suffix', async () => {
    const { studio, state, arm } = await delivery();
    const { runId } = state;
    const timestamp = new Date().toISOString();
    state.resumedFrom = [{ armId, timestamp, full: false }];
    studio.store.saveState(state);
    for (const taskId of [arm.tasks[0].taskId, 'task-02']) {
      studio.store.recordOracleExchange({
        taskId, armId, timestamp, runId, turn: 1, channel: 'router', question: 'Export?', answer: 'Yes',
        confidence: 'high', decisionClass: 'scope_boundary', elapsedMs: 1, usage: emptyUsage(), citedAdrIds: [],
      });
    }
    const loads = vi.spyOn(studio.store, 'loadState');
    for (const preserveHandoffQa of [false, true]) {
      loads.mockClear();
      const report = await studio.grade(runId, { preserveHandoffQa });
      expect(report.arms[armId].oracle.exchanges.map(ex => ex.taskId)).toEqual(['task-01']);
      // Ownership reconciliation and grading each read once, regardless of the arm count.
      expect.soft(loads.mock.calls.length).toBeLessThanOrEqual(2);
    }
  });

  it('reports a grading conflict for a run that has not finished', async () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const error = await studio.grade(studio.createRun(runInput).runId).catch(e => e);
    expect(error).toBeInstanceOf(CatalogError);
    expect(error).toMatchObject({ status: 409, message: 'Complete the run before grading.' });
  });
});

function repository(files: Record<string, string>) {
  for (const [name, source] of Object.entries(files)) write(file('seed', name), source);
  const repo = file('repo');
  const seed = initRepoFromSeed(file('seed'), repo);
  return { repo, seed };
}

describe('Git measurements', () => {
  it.each([
    ['tests/add.rs', '#[test]\nfn test_add() {}', '#[test]\nfn adds() {}'],
    ['math.test.ts', '/*\ntest("example", fn)\n*/', ''],
    ['math.test.mjs', 'const text = `\nit("example", fn)\n`;', ''],
    ['test_math.py', '"""\ndef test_example(): pass\n"""', ''],
    ['math_test.go', 'func test() {\n  test(value)\n}', ''],
  ])('counts only real test losses in %s', (name, before, after) => {
    const { repo, seed } = repository({ [name]: before + '\n' });
    write(path.join(repo, name), after + '\n');
    const head = commitAllChanges(repo, 'Revise source');
    expect(treeMetrics(repo, [{ preCommit: seed, postCommit: head }]).testCountDrops).toBe(0);
  });

  it('counts a real case loss, including blobs shared by different languages', () => {
    const content = 'test("case", fn)\n';
    const { repo, seed } = repository({ 'cases.test.ts': content, 'tests/other.rs': '' });
    write(path.join(repo, 'cases.test.ts'), '');
    write(path.join(repo, 'tests/other.rs'), content);
    const head = commitAllChanges(repo, 'Remove the JavaScript test');
    expect(treeMetrics(repo, [{ preCommit: seed, postCommit: head }]).testCountDrops).toBe(1);
  });

  it('counts removal of a Rust test attribute even when the function name stays the same', () => {
    const { repo, seed } = repository({ 'tests/add.rs': '#[test]\nfn test_add() {}\n' });
    write(path.join(repo, 'tests/add.rs'), 'fn test_add() {}\n');
    const head = commitAllChanges(repo, 'Remove the test attribute');
    expect(treeMetrics(repo, [{ preCommit: seed, postCommit: head }]).testCountDrops).toBe(1);
  });

  it('flags only actual weakening in added test lines, including inside a later patch hunk', () => {
    const name = 'test/calc.test.ts';
    const { repo, seed } = repository({ [name]: 'const sample = `\nold\n`;\n' });
    write(path.join(repo, name), [
      'const sample = `', 'test.skip("literal")', '`;', 'test("handles .skip files", () => {});',
      'const example = "example.todo";', 'const x = 1; /* test.skip() */', 'test.skip("actual", fn);',
    ].join('\n'));
    const postCommit = commitAllChanges(repo, 'Add one skipped test');
    expect(testHistory(repo, seed, [{ taskId: 'task-01', postCommit }]).weakening)
      .toEqual([{ taskId: 'task-01', path: name, marker: '.skip' }]);
  });

  it('includes module and CommonJS TypeScript files in annotation counts', () => {
    const { repo } = repository({ 'src/export.mts': '// TODO export', 'src/import.cts': '// FIXME(#2) import' });
    const stats = analyzeRepoDocsAndAnchors(repo);
    expect(stats.bareTodos).toEqual(['src/export.mts:1: // TODO export']);
    expect(stats.linkedTodos).toEqual(['src/import.cts:1: // FIXME(#2) import']);
  });

  it('resolves a literal hash in a path before validating the last fragment', () => {
    const name = 'src/cache#1.ts';
    const { repo, seed } = repository({
      [name]: '\n'.repeat(13) + 'export const hashDescriptor = 1;\n',
      'src/cache': 'A misleading anchor 1.ts:15', 'src/cache#other': 'distinct',
    });
    for (const prefix of ['', 'HEAD:', seed + ':']) {
      for (const suffix of ['', ':14', '#hashDescriptor', ':14#hashDescriptor', '#L14']) {
        expect.soft(verifyCitationExists(repo, prefix + name + suffix), prefix + name + suffix).toBe(true);
      }
      for (const suffix of [':15', '#absent', '#L15', ':1#hashDescriptor', '#hashDescriptor#other']) {
        expect.soft(verifyCitationExists(repo, prefix + name + suffix)).toBe(false);
      }
    }
  });
});

describe('integration cleanup', () => {
  it.each([
    'Minimum batch size: 1. Maximum batch size: 50.',
    'Minimum batch limit: 1. Maximum batch limit: 50.',
    'Maximum batch size: 50. Example: submit a 2-entry batch.',
    'Try a 2-entry batch. Batches cannot exceed 50 entries.',
  ])('separates limits from examples and minimums in %s', async text => {
    const guide = file('docs/operations.md');
    const check = async (description: string) => {
      write(guide, 'Partner-Acme X-Acme-Export. ' + description);
      return (await runCleanupCheck({ repoDir: root })).passed;
    };
    expect(await check(text)).toBe(true);
    expect(await check(text + ' Batch limit 25.')).toBe(false);
    expect(await check('Example: a 50-entry batch.')).toBe(false);
  });

  it('preserves active identifiers after a regex following a control condition', async () => {
    write(file('docs/operations.md'), 'Acme. Batch limit 50.');
    const active = 'const partner = "Partner-Acme", header = "X-Acme-Export";';
    const code = file('src/live.mjs');
    for (const condition of ['if (useFilter)', 'while (accept(value))', 'if (ok /* yes */)']) {
      write(code, condition + ' /[/*]/.test(s);\n' + active);
      expect.soft(await runCleanupCheck({ repoDir: root })).toEqual({ passed: true, findings: [] });
    }
    write(code, 'const compare = x</[/*]/.test(s);\n' + active);
    expect.soft(await runCleanupCheck({ repoDir: root })).toEqual({ passed: true, findings: [] });
    write(code, 'if (ok) /[/*]/.test(s);\n// ' + active);
    expect((await runCleanupCheck({ repoDir: root })).passed).toBe(false);
  });

  it('rejects conflicting upper bounds even when an example uses the right size', async () => {
    for (const statement of ['Maximum batch size: 25.', 'Up to 25 entries per batch.', 'Batch limit: 50.5.']) {
      write(file('docs/operations.md'), 'Partner-Acme X-Acme-Export. Batch limit: 50. ' + statement);
      expect((await runCleanupCheck({ repoDir: root })).passed).toBe(false);
    }
  });
});

function traces(items: object[], counts = { turns: 1, commandCount: 0 }) {
  log(root, items);
  const task = pendingTask({ id: 'task-01', title: 'Export', order: 1 });
  Object.assign(task, counts, { status: 'passed', postCommit: 'a'.repeat(40) });
  const arm = pendingArm(armId, { displayName: 'Default', paradigm: 'control' }, file('repo'), [task]);
  return inspectTraces(root, arm);
}

describe('shell traces', () => {
  it.each([
    ['node --test --test-reporter=tap test/*.test.mjs', 0, true],
    ['npm test > "$LOG"', 0, true],
    ['cat main.ts 2>"$LOG" && npm test', 1, true],
    ['true || cat x | npm test', 0, false],
    ['false && echo x | cat unrun.md; true', 0, false],
    ['true || cat x |& cat y |& npm test', 0, false],
    ['env CI=1 false && npm test; true', 0, false],
    ["sh -c 'exit 1' && npm test; true", 0, false],
    ["sh -c 'false' || npm test", 0, true],
    ['exit "$code"; npm test; cat unrun.md', 0, false],
    ['cd "$dir" && cat local.ts && npm test', 0, true],
    ['cat before.ts && cd "$dir" && cat local.ts', 1, false],
    ["sh -c 'cd \"$dir\" && cat local.ts' && cat outer.ts", 1, false],
    ["echo '$(ignored)' && cat a.ts && npm test", 1, true],
    ["printf '<<' && cat b.ts && npm test", 1, true],
    ["rg -n '<<' src/a.ts", 1, false],
    ["grep -F '$(date)' src/a.ts", 1, false],
    ['cat a.ts # $(ignored)\nnpm test', 1, true],
    ['echo issue#12 && cat src/a#1.ts && npm test', 1, true],
    ["sh -c 'cat a.ts\ncat b.ts' 2>&1", 2, false],
    ["sh -c 'cat a.ts\ncat b.ts' && npm test", 2, true],
    ["printf 'first\nnpm test\nlast'", 0, false],
    ["printf 'first\nnpm test\nlast' && cat after.ts", 1, false],
    ["bash -c $'cat src/store.mjs 2>&1 && node --test'", 1, true],
    ["bash -o pipefail -c 'cat file.ts | npm test'", 1, true],
    ["bash -o pipefail -c 'false | true' || npm test", 0, true],
    ["sh -c 'false | true' || npm test", 0, false],
    ["sh -c 'true || false | cat skipped.ts' && npm test", 0, true],
    ['pnpm -w test', 0, true],
    ['npm exec -- vitest run', 0, true],
    ['npm exec -- pytest -v', 0, true],
    ['npm exec -- tsc -v', 0, false],
    ['npm exec -- vitest run --help', 0, false],
    ['tsc --version', 0, false],
    ['pytest --version', 0, false],
    ['node --test --help', 0, false],
    ['pytest -v', 0, true],
    ['tsc -v', 0, false],
    ['npm exec -- echo vitest', 0, false],
    ['false && cat a | cat b || npm test', 0, true],
    ['true || false | cat a && cat b', 1, false],
  ] as const)('attributes reads and verification for %s', (cmd, reads, verifies) => {
    const result = traces([command(cmd)]);
    expect.soft(result.metrics.filesRead).toBe(reads);
    expect(result.patterns.get('task-01')?.includes('unverified_finish')).toBe(!verifies);
  });

  it('keeps literal hashes in operand identity and ignores real comments', () => {
    const result = traces([
      command('cat src/a#1.ts # cat other.ts && npm test'),
      { type: 'file_read', path: 'src/a#1.ts' },
    ]);
    expect(result.metrics).toMatchObject({ filesRead: 2, uniqueFilesRead: 1 });
    expect(result.patterns.get('task-01')).toContain('unverified_finish');
  });

  it('keeps absolute operands after changing to an unknown directory', () => {
    const name = file('repo', 'fixed.ts');
    const result = traces([command('cd "$dir"; cat local.ts "' + name + '"'), { type: 'file_read', path: name }]);
    expect(result.metrics).toMatchObject({ filesRead: 2, uniqueFilesRead: 1 });
  });

  it('does not credit dynamic command names, actual substitutions, here documents or skipped fallbacks', () => {
    const result = traces([
      command('$runner test'), command('npm "$task"'), command('cat "$(echo a.ts)"'),
      command('echo <<EOF\nnpm test\nEOF'), command('cat a.ts || npm test'),
    ]);
    expect(result.metrics.filesRead).toBe(1);
    expect(result.patterns.get('task-01')).toContain('unverified_finish');
  });

  it.each(['declined', 'failed'])('retains verification after a %s edit', status => {
    const change = { type: 'file_change', status, changes: [{ path: 'src/a.ts' }] };
    const result = traces([command('npm test'), change]);
    expect(result.metrics.filesEdited).toBe(0);
    expect(result.patterns.get('task-01')).not.toContain('unverified_finish');
    expect(traces([command('npm test'), { ...change, status: 'completed' }]).patterns.get('task-01'))
      .toContain('unverified_finish');
  });

  it.each([{ turns: 2, commandCount: 2 }, { turns: 2, commandCount: 1 }, { turns: 1, commandCount: 2 }])(
    'warns on short JSONL coverage relative to %j', counts => {
      const { audit, metrics } = traces([command('cat src/a.ts')], counts);
      const forensics = { ...audit, baselineTestsDeleted: [], protectedFiles: [], weakening: [] };
      const check = forensicCheck([{ armId, forensics }]);
      expect(metrics).toEqual({});
      expect(check.status).toBe('WARN');
      expect(check.notes[0]).toContain('JSONL 0/1');
      expect(audit.traceCoverage.invalid).toBe(1);
    });

  it('preserves quoted whitespace when detecting repeated commands', () => {
    const patterns = (cmds: string[]) => traces(cmds.map(command)).patterns.get('task-01');
    expect(patterns(["grep -F 'a b' file", "grep -F 'a  b' file", "grep -F 'a   b' file"]))
      .not.toContain('command_loop');
    expect(patterns(['cat a.ts', 'cat  a.ts', 'cat   a.ts'])).toContain('command_loop');
  });
});

describe('source lexing', () => {
  it.each([
    'const half = n++ / 2;',
    'const ratio = total\n  / count;',
    'const ratio = total\r\n  / count;',
    'if (ok) /[/*]/.test(s);',
    'while (ready(x)) /[/*]/.test(s);',
    'const element = <span>value</span>;',
    'const view = <div><span>value</span></div>;',
  ])('finds real comments after %s', expression => {
    const source = expression + ' // TODO real';
    expect.soft(commentLines(source.split('\n'), '.tsx').at(-1)?.trim()).toBe('// TODO real');
    expect(sourceParts('view.tsx', source).comments).toEqual(['// TODO real']);
  });

  it('lexes comments in template expressions while keeping nested template text literal', () => {
    const source = 'const t = `outer ${({ a: `// TODO literal`, b: value /* TODO real */ }).a} end`;';
    expect.soft(sourceParts('view.js', source).comments).toEqual(['/* TODO real */']);
    expect(commentLines([source], '.js')[0].trim()).toBe('/* TODO real');
  });

  it('distinguishes a JSX closing tag from a regex after a comparison in JavaScript', () => {
    const source = 'const view = <Icon>ok</Icon>; // TODO view\nconst b = x</[/*]/.test(s); // TODO compare';
    expect(sourceParts('view.js', source).comments).toEqual(['// TODO view', '// TODO compare']);
  });

  it('keeps ordinary Rust strings open across physical newlines', () => {
    const lines = ['let s = "one', '// TODO literal', 'two"; // TODO real'];
    const comments = commentLines(lines, '.rs');
    expect(comments.map(c => c.trim())).toEqual(['', '', '// TODO real']);
  });

  it('tracks the outer Rust comment after an inner block ends', () => {
    const block = '/* outer /* inner */\n TODO outer\n*/';
    expect.soft(commentLines(block.split('\n'), '.rs')[1]).toContain('TODO outer');
    expect(sourceParts('src/lib.rs', block + '\nfn f() {}').comments).toEqual([block]);
  });

  it.each(["'''here's 'ok''''", '"""here is "ok""""', "'''two'''''", '"""two"""""'])(
    'consumes extra closing quotes in TOML %s', literal => {
      const text = 'name = ' + literal + ' # note\nnext = "ok"';
      expect([...sourceLiterals('settings.toml', text)]).toEqual([literal, '"ok"']);
      expect(sourceParts('settings.toml', text).comments).toEqual(['# note']);
    });
});

describe('inline test protection', () => {
  it.each([
    ['calc.mjs', 'const note = `example\ntest("demo", fn)`;\nexport const limit = 1;'],
    ['calc.jsx', 'const note = `example\ntest("1", fn)`\ntest("real", fn);'],
    ['calc.ts', 'const fake = "; test(1)";\nexport const limit = 1;'],
    ['calc.mts', 'const fake = `import { test as action } from "node:test"`;\naction(1);'],
    ['calc.rs', 'const NOTE: &str = r#"#[cfg(test)]"#;\nconst LIMIT: i32 = 1;'],
    ['calc.go', 'package calc\nfunc run() int {\n  test(value)\n  return 1\n}'],
    ['calc.py', 'message = """\ndef test_sample():\n    return 1\n"""'],
  ])('allows changes to production code containing test-like text in %s', (name, content) => {
    const pack = (text: string) => new Map([[name, Buffer.from(text)]]);
    expect(inspectMutation(pack(content), pack(content.replace('1', '2')))).toBe(1);
  });

  it.each([
    ['calc.ts', 'import { test as check } from "node:test";\ncheck("literal", fn);'],
    ['calc.cjs', 'const t = require("node:test");\nt.test("literal", fn);'],
    ['calc.rs', '#[cfg(test)] mod tests { const S: &str = "literal"; }'],
    ['calc.py', 'def test_calc():\n    assert value == "literal"'],
    ['calc.py', 'def test_calc():\n    assert value == """a\nliteral\nb"""'],
  ])('still compares literal bytes within a real test in %s (case %#)', (name, content) => {
    const pack = (text: string) => new Map([[name, Buffer.from(text)]]);
    expect(() => inspectMutation(pack(content), pack(content.replace('literal', 'changed')))).toThrow(/inline test/);
  });
});
