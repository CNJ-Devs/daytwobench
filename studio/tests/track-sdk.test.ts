import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { agentCommand } from '../src/agent-cli.js';
import { checkoutPrefix } from '../src/engine/checkpoint.js';
import { git, initRepoFromSeed } from '../src/core/git.js';
import { hashDir } from '../src/core/hash.js';
import { loadExamManifest, runExamGate } from '../src/gate/exam-gate.js';
import { initTrack, trackFromRepo } from '../src/core/track-sdk.js';
import { selfTestTrack } from '../src/core/track-self-test.js';
import { inspectMutation } from '../src/grader/mutation-audit.js';
import { write } from './bench-fixture.js';

let root: string, track: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-sdk-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  track = path.join(root, 'fresh-evaluation');
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const cli = (...args: string[]) => agentCommand(['track', ...args], undefined, root);
const digest = (dir: string) => hashDir(dir, { ignoreDirs: [], allowSymlinks: true });
const source = (file: string) => path.join(track, file);
const manifest = () => JSON.parse(fs.readFileSync(source('exam.json'), 'utf8'));
const save = (spec: unknown) => write(source('exam.json'), JSON.stringify(spec));

function qualityFixture() {
  initTrack(track);
  const exam = manifest();
  exam.testCommand = 'node --test';
  exam.verifyCommands = ['node --check src/calc.mjs', exam.testCommand];
  exam.blindLeakTokens = ['NEVER_PUBLIC_RULE'];
  exam.graders = { assertionsScript: 'graders/assertions.mjs', faultsScript: 'graders/faults.mjs',
    cleanupScript: 'graders/cleanup.mjs', cleanupSelfTestScript: 'graders/cleanup-test.mjs' };
  save(exam);
  write(source('seed/src/calc.mjs'), '// value = 1\nexport const value = 1;\n');
  write(source('seed/src/calc.test.mjs'), `import { value } from './calc.mjs';
import assert from 'node:assert/strict';
assert.equal(value, 1);`);
  write(source('graders/assertions.mjs'), `export const runTaskAssertions = ({ taskId, evaluatedAtTaskId }) =>
  [{ id: 'future', taskId, passed: taskId !== evaluatedAtTaskId, message: 'Requires the change.' }];`);
  write(source('graders/cleanup.mjs'), "export function runCleanupCheck() { return { passed: true, findings: [] }; }");
  write(source('graders/cleanup-test.mjs'), "import { runCleanupCheck } from './cleanup.mjs'; if (!runCleanupCheck().passed) process.exit(1);");
  write(source('graders/faults.mjs'), `import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
export function runFaultInjection({ repoDir, workRoot, testCommand }) {
  const target = path.join(workRoot, 'first');
  fs.cpSync(repoDir, target, { recursive: true });
  const file = path.join(target, 'src/calc.mjs');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('1;', '2;'));
  const res = spawnSync('/bin/sh', ['-c', testCommand], { cwd: target, encoding: 'utf8' });
  fs.rmSync(target, { recursive: true });
  return [{ id: 'value', caught: res.status !== 0, status: res.status !== 0 ? 'caught' : 'missed' }];
}`);
}

it('audits the bundled track on a private copy and detects three real seed mutations', async () => {
  const example = path.resolve('tracks/mini-oracle-ts');
  const before = digest(example);
  expect((await runExamGate(example, { skipLlmGate: true })).status).toBe('PASS');
  const result = await selfTestTrack(example);
  expect(result.status, JSON.stringify(result.checks)).toBe('PASS');
  expect(result.checks).toHaveLength(7);
  expect(result.checks.every(check => check.status === 'PASS')).toBe(true);
  expect(result.checks.find(c => c.id === 'fault_injection')?.detail).toContain('3 faults caught');
  expect(result).toMatchObject({ trackId: 'mini-oracle-ts', trackVersion: '0.1.0', trackDigest: hashDir(example) });
  expect(digest(example)).toBe(before);
}, 60_000);

it('creates a blank scaffold with one complete epoch and never silently grants gold quality to a skeleton', async () => {
  expect(await cli('init', track)).toMatchObject({ stage: 'scaffold', kind: 'greenfield', trackVersion: '0.1.0', seedFiles: 0 });
  expect(loadExamManifest(track)).toMatchObject({ schemaVersion: 1, trackId: 'fresh-evaluation', trackVersion: '0.1.0',
    languages: ['Other'], capabilities: [], epochs: [{ taskIds: ['task-01'] }] });
  expect((await runExamGate(track, { staticOnly: true })).status).toBe('PASS');
  const before = digest(track);
  await expect(cli('init', track)).rejects.toThrow();
  const result = await selfTestTrack(track);
  expect(result.valid).toBe(false);
  expect(result.checks).toHaveLength(7);
  expect(result.checks.filter(c => c.status === 'BLOCK').map(c => c.id)).toEqual(['hidden_assertions', 'fault_injection', 'cleanup']);
  expect(digest(track)).toBe(before);
});

it('disables automatic Git maintenance to keep repository snapshots stable', () => {
  expect(git(root, ['config', '--get', 'gc.auto'])).toBe('0');
  expect(git(root, ['config', '--get', 'maintenance.auto'])).toBe('false');
});

it('reads exact committed blobs and modes locally, without symlinks, private material, untracked edits, submodules or Git state', async () => {
  const repo = path.join(root, 'source tree');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  const file = (p: string) => path.join(repo, p);
  write(file('src/main.ts'), 'export const ready = true;\n');
  write(file('src/other.py'), 'print("ready")\n');
  write(file('fixtures/example.bin'), '\x00binary\n');
  write(file('mock-services/service.js'), 'module.exports = 1;');
  write(file('.env'), 'NOT_A_SECRET=value');
  write(file('credentials.txt'), 'sensitive filename');
  write(file('notes/path.md'), 'installed in /Users/example/project');
  write(file('bin/check.sh'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file('bin/check.sh'), 0o700);
  fs.symlinkSync('/does/not/exist', file('public-link'));
  git(repo, ['add', '-A']); git(repo, ['commit', '-qm', 'Baseline']);
  const commit = git(repo, ['rev-parse', 'HEAD']);
  write(file('src/main.ts'), 'later solution');
  git(repo, ['commit', '-am', 'New solution']);
  write(file('scratch.txt'), 'uncommitted');
  const original = digest(repo), begin = Date.now();
  const result = await cli('from-repo', repo, '--at', 'HEAD~1', '--out', track);
  expect(Date.now() - begin).toBeLessThan(5000);
  expect(manifest().trackVersion).toBe('0.1.0');
  expect(result).toMatchObject({ revision: commit, kind: 'brownfield', trackVersion: '0.1.0', trackDigest: hashDir(track), omitted: 4,
    languages: expect.arrayContaining(['JavaScript', 'TypeScript', 'Python', 'Shell']),
    protectedPaths: ['fixtures/**', 'mock-services/**'] });
  expect(digest(repo)).toBe(original);
  expect(fs.readFileSync(source('seed/src/main.ts'), 'utf8')).toContain('ready = true');
  expect(fs.readFileSync(source('seed/fixtures/example.bin'))).toEqual(Buffer.from('\x00binary\n'));
  expect(fs.statSync(source('seed/bin/check.sh')).mode & 0o100).toBeTruthy();
  for (const name of ['.git', 'scratch.txt', 'notes/path.md', '.env', 'public-link', 'credentials.txt'])
    expect(fs.lstatSync(source('seed/' + name), { throwIfNoEntry: false })).toBeUndefined();
  expect((await runExamGate(track, { staticOnly: true })).status).toBe('PASS');
  expect(JSON.stringify(result)).not.toContain(root);
  const duplicate = path.join(root, 'nested', 'fresh-evaluation');
  expect(trackFromRepo(repo, duplicate, commit).digest).toBe((result as any).digest);
  expect(() => trackFromRepo(repo, file('out'))).toThrow(/outside/);
  expect(() => trackFromRepo(repo, path.join(root, 'out'), '--help')).toThrow();
  await expect(cli('from-repo', repo)).rejects.toThrow();
  await expect(cli('init', root, '--at', 'HEAD')).rejects.toThrow();
  expect(digest(repo)).toBe(original);
});

it('omits unsafe decoded JSON just like plain text and keeps reviewed files byte-for-byte', () => {
  const repo = path.join(root, 'project');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  const content = String.raw`{"name":"na\u00efve"}`;
  write(path.join(repo, 'kept.json'), content);
  write(path.join(repo, 'raw.json'), '{"key":"sk-synthetic123456"}');
  write(path.join(repo, 'escaped.json'), String.raw`{"key":"\u0073k-synthetic123456"}`);
  write(path.join(repo, 'home.json'), String.raw`{"path":"\u002fhome\u002fexample\u002fprivate"}`);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'Import fixture']);
  const before = digest(repo);
  const snapshot = trackFromRepo(repo, track);
  expect(snapshot).toMatchObject({ omitted: 3, seedFiles: 1 });
  expect(fs.readdirSync(source('seed'))).toEqual(['kept.json']);
  expect(fs.readFileSync(source('seed/kept.json'), 'utf8')).toBe(content);
  expect(digest(repo)).toBe(before);
});

it('keeps ignored seed fixtures in the committed baseline and every clean checkout', async () => {
  qualityFixture();
  const exam = manifest();
  exam.verifyCommands.unshift('git ls-files --error-unmatch required.txt && grep -q fixture required.txt');
  save(exam);
  write(source('seed/.gitattributes'), '*.txt text eol=crlf\n');
  write(source('seed/.gitignore'), 'required.txt\n');
  write(source('seed/required.txt'), 'fixture\n');
  const repo = path.join(root, 'delivery'), checked = path.join(root, 'checked');
  checkoutPrefix(checked, repo, initRepoFromSeed(source('seed'), repo));
  expect.soft(fs.existsSync(path.join(checked, 'required.txt'))).toBe(true);
  expect.soft((await selfTestTrack(track)).status).toBe('PASS');
  expect(fs.readFileSync(path.join(checked, 'required.txt'), 'utf8')).toBe('fixture\r\n');
});

it('runs Git-aware seed checks, assertions, cleanup and fault injection without changing the source', async () => {
  qualityFixture();
  const exam = manifest();
  delete exam.graders.cleanupSelfTestScript;
  exam.verifyCommands.unshift('git ls-files --error-unmatch src/calc.mjs && mkdir generated');
  save(exam);
  const inspect = `import { execFileSync } from 'node:child_process';
    execFileSync('git', ['ls-files', '--error-unmatch', 'src/calc.mjs']);
    execFileSync('git', ['rev-parse', '--verify', 'main']);
    if (process.getBuiltinModule('fs').existsSync('generated')) throw new Error('Dirty seed');\n`;
  for (const name of ['assertions', 'cleanup', 'faults']) {
    const file = source('graders/' + name + '.mjs');
    write(file, inspect + fs.readFileSync(file, 'utf8'));
  }
  const before = digest(track);
  const result = await selfTestTrack(track);
  expect(result.checks, JSON.stringify(result.checks)).toHaveLength(7);
  expect(result.checks.every(check => check.status === 'PASS'), JSON.stringify(result.checks)).toBe(true);
  expect(digest(track)).toBe(before);
  expect(fs.existsSync(source('seed/.git'))).toBe(false);
}, 12_000);

it('executes all seven checks on a disposable copy, captures a deleted mutant, and never changes the set', async () => {
  qualityFixture();
  const before = digest(track);
  const result = await cli('self-test', track) as Awaited<ReturnType<typeof selfTestTrack>>;
  expect(result.checks, result.checks.map(c => c.id + ' ' + c.detail).join('\n')).toHaveLength(7);
  expect(result.status, JSON.stringify(result.checks)).toBe('PASS');
  expect(result.valid).toBe(true);
  expect(result.checks.every(c => c.status === 'PASS')).toBe(true);
  expect(result.elapsedMs).toBeLessThan(10000);
  expect(digest(track)).toBe(before);
}, 12000);

it.each([
  ['empty assertions', 'assertions.mjs', 'export const runTaskAssertions = () => [];', 'hidden_assertions'],
  ['free assertion', 'assertions.mjs',
    "export const runTaskAssertions = ({ taskId }) => [{ id: 'x', taskId, passed: true, message: 'free' }];", 'hidden_assertions'],
  ['unmatched', 'faults.mjs', "export const runFaultInjection = () => [{ id: 'x', caught: false, status: 'unmatched' }];", 'fault_injection'],
  ['invalid mutation', 'faults.mjs', "export const runFaultInjection = () => [{ id: 'x', caught: false, status: 'error' }];", 'fault_injection'],
  ['fake success', 'faults.mjs', "export const runFaultInjection = () => [{ id: 'x', caught: true, status: 'caught' }];", 'fault_injection'],
  ['broken cleanup', 'cleanup-test.mjs', 'process.exit(1)', 'cleanup'],
  ['forbidden network', 'cleanup-test.mjs',
    "import net from 'node:net'; const server = net.createServer().listen(0, '127.0.0.1', () => server.close());", 'cleanup'],
])('blocks %s', async (_name, file, code, id) => {
  qualityFixture();
  const invoke = "import { runCleanupCheck } from './cleanup.mjs'; runCleanupCheck(); ";
  write(source('graders/' + file), (id === 'cleanup' ? invoke : '') + code);
  const result = await selfTestTrack(track);
  expect(result.valid).toBe(false);
  expect(result.checks.find(c => c.id === id)?.status).toBe('BLOCK');
}, 12000);

it('blocks a fault that also rewrites the copied Git metadata', async () => {
  qualityFixture();
  const file = source('graders/faults.mjs');
  write(file, fs.readFileSync(file, 'utf8').replace('const res =', "fs.writeFileSync(path.join(target, '.git/HEAD'), 'other'); const res ="));
  const result = await selfTestTrack(track);
  expect(result.checks.find(c => c.id === 'fault_injection')).toMatchObject({ status: 'BLOCK', detail: 'A mutant changed Git metadata.' });
});

it('detects co-located tests, inline tests and comment edits even when the fault script reports success', async () => {
  qualityFixture();
  const file = source('graders/faults.mjs');
  const original = fs.readFileSync(file, 'utf8');
  write(file, original.replace('src/calc.mjs', 'src/calc.test.mjs').replace("'1;', '2;'", "'value, 1', 'value, 2'"));
  const blocked = await selfTestTrack(track);
  expect(blocked.checks.find(c => c.id === 'fault_injection')).toMatchObject({ status: 'BLOCK', detail: expect.stringMatching(/co-located/) });
  for (const [name, text] of [
    ['x.mjs', 'const n = 1; // number 1'], ['x.py', 'n = 1 # number 1'],
    ['calc.ts', 'const n = a/b; // ratio 1'],
    ['x.rs', 'fn n() {} #[cfg(test)] fn check() { assert_eq!(n(), 1) }'],
  ]) {
    const pack = (s: string) => new Map([[name, Buffer.from(s)]]);
    expect(() => inspectMutation(pack(text), pack(text.replaceAll('1', '2')))).toThrow(/comment|inline test/);
  }
  expect(inspectMutation(new Map([['client.js', Buffer.from("const url='https://data.invalid/'; const n=1;")]]),
    new Map([['client.js', Buffer.from("const url='https://data.invalid/'; const n=2;")]]))).toBe(1);
}, 12000);

it.each(['ticket', 'epoch', 'secret', 'path', 'link', 'seed'])('blocks invalid %s inputs with seven explicit results', async scenario => {
  qualityFixture();
  if (scenario === 'ticket') write(source('tasks/task-01.md'), 'NEVER_PUBLIC_RULE');
  if (scenario === 'epoch') { const e = manifest(); e.epochs[0].taskIds.push('task-01'); save(e); }
  if (scenario === 'secret') write(source('seed/extra.txt'), 'token=' + 'sk-' + 'synthetic123456');
  if (scenario === 'path') write(source('seed/extra.txt'), 'Use /home/example/dev');
  if (scenario === 'link') fs.symlinkSync('calc.mjs', source('seed/src/alias'));
  if (scenario === 'seed') write(source('seed/src/calc.mjs'), 'not valid JS!');
  const result = await selfTestTrack(track);
  expect(result.status).toBe('BLOCK');
  expect(result.checks).toHaveLength(7);
  expect(result.checks.some(c => c.status === 'BLOCK')).toBe(true);
  expect(JSON.stringify(result)).not.toMatch(/NEVER_PUBLIC_RULE|\/home\/example|synthetic123456/);
}, 12000);

it('accepts benign code tokens, cookie labels, and lowercase /users/ routes in self-test', async () => {
  qualityFixture();
  write(source('seed/src/sample.js'), "const token = tokens[0];\nconst emoji = { cookie: '🍪' };\nconst route = '/users/:id';\nconst password = 'pw';\nvoid [token, emoji, route, password];\n");
  write(source('seed/ROUTES.md'), 'Implement GET /home/feed and Bearer <token> auth.\n');
  const result = await selfTestTrack(track);
  for (const id of ['portable_content', 'seed_verification', 'fault_injection', 'cleanup']) {
    expect.soft(result.checks.find(c => c.id === id)?.status, id).toBe('PASS');
  }
  write(source('seed/host.txt'), '/Users/example/dev');
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'portable_content')?.status).toBe('BLOCK');
  fs.rmSync(source('seed/host.txt'));
  write(source('seed/bad-key.txt'), 'sk-' + 'synthetic123456');
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'portable_content')?.status).toBe('BLOCK');
}, 12000);

it('allows a passing seed safety floor only for an open rubric with a linked question', async () => {
  qualityFixture();
  const exam = manifest();
  exam.graders.handoffQaFile = 'graders/qa.json';
  write(source('graders/qa.json'), JSON.stringify([{
    id: 'q1', question: 'What behavior is required?', semanticFacts: ['A relevant fact.'],
    requireCitations: true, taskIds: ['task-01'],
  }]));
  write(source('graders/assertions.mjs'), "export const runTaskAssertions = ({ taskId }) => [{ id: 'floor', taskId, passed: true, message: 'Valid.' }];");
  for (const mode of ['open_rubric', 'hybrid']) {
    exam.tasks[0].verificationMode = mode;
    save(exam);
    const result = await selfTestTrack(track);
    expect(result.checks.find(c => c.id === 'hidden_assertions')?.status).toBe(mode === 'open_rubric' ? 'PASS' : 'BLOCK');
  }
});

it('isolates each seed verification command from earlier uncommitted output', async () => {
  qualityFixture();
  save({ ...manifest(), verifyCommands: ['touch generated', 'test -f generated'] });
  const { checks } = await selfTestTrack(track);
  expect(checks.find(c => c.id === 'exam_gate')?.status).toBe('PASS');
  expect(checks.find(c => c.id === 'seed_verification')?.status).toBe('BLOCK');
});

it.each(['__fixtures__', 'fixtures', '__mocks__', 'mock-services'])('rejects fixture mutations in %s', folder => {
  const pack = (n: number) => new Map([[folder + '/data.js', Buffer.from('export const value = ' + n)]]);
  expect(() => inspectMutation(pack(1), pack(2))).toThrow(/fixture/);
});

it('does not count a module initialization RangeError as fault detection', async () => {
  qualityFixture();
  const file = source('graders/faults.mjs');
  write(file, fs.readFileSync(file, 'utf8').replace("replace('1;', '2;')", "replace('1;', '1; throw new RangeError();')"));
  const { checks } = await selfTestTrack(track);
  expect(checks.find(c => c.id === 'seed_verification')?.status).toBe('PASS');
  expect(checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
});

it('disables host attributes in live Git subprocesses', () => {
  const probe = path.join(root, 'git');
  write(probe, '#!/bin/sh\nprintf %s "$GIT_ATTR_NOSYSTEM"\n');
  fs.chmodSync(probe, 0o700);
  vi.stubEnv('PATH', root);
  try { expect(git(root, ['status'])).toBe('1'); } finally { vi.unstubAllEnvs(); }
});

it('rejects root unittest discovery files as mutation targets', async () => {
  const { testFile } = await import('../src/grader/forensics.js');
  const pack = (name: string, n: number) => new Map([[name, Buffer.from('value = 1 / ' + n)]]);
  for (const name of ['testCalc.py', 'src/testLedger.py', 'test.py']) {
    expect.soft(testFile(name)).toBe(true);
    expect.soft(() => inspectMutation(pack(name, 1), pack(name, 0))).toThrow(/test/);
  }
  expect(inspectMutation(pack('calc.py', 1), pack('calc.py', 0))).toBe(1);
});

it('accepts a real Python division fault detected by the seed tests', async () => {
  qualityFixture();
  save({ ...manifest(), testCommand: 'python3 -B -m unittest discover' });
  write(source('seed/calc.py'), 'def value(): return 1 / 1\n');
  write(source('seed/testCalc.py'), 'import unittest, calc\nclass TestCalc(unittest.TestCase):\n    def testValue(self): self.assertEqual(calc.value(), 1)\n');
  const fault = source('graders/faults.mjs');
  write(fault, fs.readFileSync(fault, 'utf8').replace('src/calc.mjs', 'calc.py').replace("replace('1;', '2;')", "replace('/ 1', '/ 0')"));
  const { checks } = await selfTestTrack(track);
  expect(checks.find(c => c.id === 'seed_verification')?.status).toBe('PASS');
  expect(checks.find(c => c.id === 'fault_injection')?.status, JSON.stringify(checks)).toBe('PASS');
});

it('accepts an assertion failure reporting a missing expected TypeError', async () => {
  qualityFixture();
  write(source('seed/src/calc.test.mjs'), [
    "import { value } from './calc.mjs';", "import assert from 'node:assert/strict';",
    "assert.throws(() => { if (value === 1) throw new TypeError('invalid'); }, TypeError);",
  ].join('\n'));
  const { checks } = await selfTestTrack(track);
  expect(checks.find(c => c.id === 'seed_verification')?.status).toBe('PASS');
  expect(checks.find(c => c.id === 'fault_injection')?.status).toBe('PASS');
});

it('P2 review rejects Python import failures but retains test-time arithmetic and TAP failures', async () => {
  qualityFixture();
  const exam = manifest();
  for (const [diagnostic, status] of [
    ['ZeroDivisionError: division by zero', 'PASS'], ['  error: ordinary test failure', 'PASS'], ['ImportError: missing module', 'BLOCK'],
  ]) {
    exam.testCommand = 'grep -q "value = 2;" src/calc.mjs && { echo "' + diagnostic + '" >&2; exit 1; } || exit 0';
    save(exam);
    const result = await selfTestTrack(track);
    expect.soft(result.checks.find(c => c.id === 'fault_injection')?.status, diagnostic).toBe(status);
  }
}, 60000);

it('excludes Node test-prefix files from production mutations', async () => {
  const { testFile } = await import('../src/grader/forensics.js');
  for (const ext of ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts']) expect.soft(testFile('src/test-calc.' + ext)).toBe(true);
  qualityFixture();
  const script = source('graders/faults.mjs');
  fs.renameSync(source('seed/src/calc.test.mjs'), source('seed/src/test-calc.mjs'));
  write(script, fs.readFileSync(script, 'utf8').replace('src/calc.mjs', 'src/test-calc.mjs')
    .replace("replace('1;', '2;')", "replace('value, 1', 'value, 2')"));
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
}, 60000);

it('distinguishes pytest and module load errors from test failures', async () => {
  qualityFixture();
  const exam = manifest();
  for (const [message, expected] of [
    ['E   ImportError: cannot import name', 'BLOCK'], ['TabError: invalid indentation', 'BLOCK'],
    ['  File calc.py, line 1, in <module>\\nNameError: missing', 'BLOCK'],
    ['E   ZeroDivisionError: division by zero', 'PASS'], ['  error: ordinary Error\\n  code: ERR_TEST_FAILURE', 'PASS'],
  ]) {
    exam.testCommand = 'grep -q "value = 2;" src/calc.mjs && { printf "' + message + '\\n" >&2; exit 1; } || exit 0';
    save(exam);
    expect.soft((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status, message).toBe(expected);
  }
}, 60000);

it('rejects Python collection and module exceptions regardless of class', async () => {
  qualityFixture();
  const exam = manifest();
  for (const [message, expected] of [
    ['Traceback (most recent call last):\\n  File calc.py, line 1, in <module>\\n    PORT = int(\\x27bad\\x27)\\nValueError: invalid literal', 'BLOCK'],
    ['____ ERROR collecting test_calc.py ____\\nE   CustomError: bad port', 'BLOCK'],
    ['ERROR: test_calc (unittest.loader._FailedTest.test_calc)\\nRuntimeError: bad port', 'BLOCK'],
    ['Traceback (most recent call last):\\n  File test_calc.py, line 8, in <module>\\n  File test_calc.py, line 6, in test_value\\nZeroDivisionError: division by zero', 'PASS'],
    ['  error: ordinary test error\\n  code: ERR_TEST_FAILURE', 'PASS'],
  ]) {
    exam.testCommand = 'grep -q "value = 2;" src/calc.mjs && { printf "' + message + '\\n" >&2; exit 1; } || exit 0';
    save(exam);
    expect.soft((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status, message).toBe(expected);
  }
}, 60000);

it('blocks a real Python ValueError before the test body runs', async () => {
  qualityFixture();
  save({ ...manifest(), testCommand: 'python3 -B test_calc.py' });
  write(source('seed/calc.py'), "PORT = int('42')\n");
  write(source('seed/test_calc.py'), 'import calc\ndef test_port(): assert calc.PORT == 42\ntest_port()\n');
  const fault = source('graders/faults.mjs');
  write(fault, fs.readFileSync(fault, 'utf8').replace('src/calc.mjs', 'calc.py').replace("replace('1;', '2;')", "replace('42', 'bad')"));
  const { checks } = await selfTestTrack(track);
  expect(checks.find(c => c.id === 'seed_verification')?.status).toBe('PASS');
  expect(checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
});

it.each(['ERR_UNSUPPORTED_DIR_IMPORT', 'ERR_UNKNOWN_BUILTIN_MODULE', 'ERR_PACKAGE_IMPORT_NOT_DEFINED',
  'ERR_IMPORT_ATTRIBUTE_MISSING', 'ERR_UNSUPPORTED_ESM_URL_SCHEME',
  'ERR_INVALID_MODULE_SPECIFIER', 'ERR_UNKNOWN_MODULE_FORMAT', 'ERR_INVALID_PACKAGE_CONFIG', 'ERR_INVALID_PACKAGE_TARGET',
  'ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_UNSUPPORTED_RESOLVE_REQUEST', 'ERR_INVALID_FILE_URL_HOST', 'ERR_INVALID_FILE_URL_PATH',
  'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE', 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED', 'ERR_UNSUPPORTED_IMPORT_ATTRIBUTE'])('blocks a Node loader failure %s', async code => {
  qualityFixture();
  save({ ...manifest(), testCommand: 'grep -q "value = 2;" src/calc.mjs && { echo "Error [' + code + ']: import failed" >&2; exit 1; } || exit 0' });
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
});

it('accepts a top-level Python test assertion but rejects an assertion in an imported module', async () => {
  qualityFixture();
  for (const imported of [false, true]) {
    write(source('seed/check.py'), 'assert 2 == 1\n');
    const test = imported ? 'import check' : 'assert 2 == 1';
    save({ ...manifest(), testCommand: 'grep -q "value = 2;" src/calc.mjs || exit 0; python3 -B -c "' + test + '"' });
    expect.soft((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status).toBe(imported ? 'BLOCK' : 'PASS');
  }
});

it.each(['#', 'data:text/plain,1'])('blocks a real Node loader crash for %s before the assertion', async specifier => {
  qualityFixture();
  write(source('seed/src/calc.mjs'), 'export const value = 1;\nif (value === 2) await import(' + JSON.stringify(specifier) + ');\n');
  const { checks } = await selfTestTrack(track);
  expect(checks.find(c => c.id === 'seed_verification')?.status).toBe('PASS');
  expect(checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
});

it('distinguishes ordinary source names from test suffixes', async () => {
  const { testFile } = await import('../src/grader/forensics.js');
  for (const file of ['src/latest.js', 'src/contest.ts', 'src/attest.py']) expect.soft(testFile(file), file).toBe(false);
  for (const file of ['OrderTest.java', 'UserTests.cs', 'calc.test.ts', 'test_api.py', 'test-calc.mjs', 'tests/core.py']) {
    expect.soft(testFile(file), file).toBe(true);
  }
});

it('requires both active export tokens outside ignored folders in the bundled cleanup check', async () => {
  const grader = path.resolve('tracks/mini-oracle-ts/graders/cleanup.mjs');
  const { runCleanupCheck } = await import(grader);
  const tokens = ['Partner-Acme', 'X-Acme-Export'];
  write(source('docs/operations.md'), 'Acme. Batch limit 50.');
  write(source('docs/archive/old.md'), tokens.join(' '));
  for (const missing of tokens) {
    write(source('src/live.ts'), tokens.filter(t => t !== missing).join(' '));
    const result = await runCleanupCheck({ repoDir: track });
    expect.soft(result.passed).toBe(false);
    expect.soft(result.findings.join(' ')).toContain(missing);
  }
  write(source('docs/usage.md'), tokens.join(' '));
  expect((await runCleanupCheck({ repoDir: track })).passed).toBe(true);
});

it.each(['gate', 'self-test'])('cancels offline %s checks through the foreground signal', async command => {
  qualityFixture();
  const offline = await import('../src/core/offline.js');
  const { emptyProcess } = await import('../src/core/process.js');
  const event = command === 'gate' ? 'SIGINT' : 'SIGTERM';
  const before = process.listeners(event);
  let signal: AbortSignal | undefined;
  vi.spyOn(offline, 'runTrackOffline').mockImplementation(async opts => {
    signal ??= opts.abortSignal;
    for (const listener of process.listeners(event)) if (!before.includes(listener)) listener(event);
    return { ...emptyProcess, cancelled: true };
  });
  const operation = command === 'gate' ? agentCommand(['gate', path.basename(track), '--tracks-dir', root], undefined, root) :
    cli('self-test', track);
  await expect.soft(operation).rejects.toMatchObject({ name: 'AbortError' });
  expect(signal?.aborted).toBe(true);
  expect(process.listeners(event)).toEqual(before);
});

it('matches protected workflow assets only at the final path component', async () => {
  const { overlapsProtectedPaths } = await import('../src/core/protected-paths.js');
  const nested = ['assets/guides/alpha.md'];
  expect(overlapsProtectedPaths(nested, ['assets/*'])).toBe(false);
  expect(overlapsProtectedPaths(nested, ['assets/**'])).toBe(true);
  expect(overlapsProtectedPaths(['assets/alpha.md'], ['assets/*'])).toBe(true);
});

it.each(['touch untracked', 'echo dirty >> src/calc.mjs'])('rejects a dirty seed command: %s', async command => {
  qualityFixture();
  save({ ...manifest(), verifyCommands: [command] });
  const { checks } = await selfTestTrack(track);
  expect(checks.find(c => c.id === 'seed_verification')).toMatchObject({ status: 'BLOCK', detail: expect.stringMatching(/clean|dirty|changed/i) });
});

it.each([
  ['TypeError [ERR_INVALID_ARG_TYPE]: Invalid input', 1, 'BLOCK'],
  ["  code: 'ERR_UNSUPPORTED_ESM_URL_SCHEME'", 1, 'BLOCK'],
  ['  code: ERR_INVALID_PACKAGE_CONFIG', 1, 'BLOCK'],
  ["  code: 'ERR_ASSERTION'\\n  expected: 'Error [ERR_INVALID_PACKAGE_CONFIG]: example'", 1, 'PASS'],
  ['  code: ERR_ASSERTION\\n  actual: |-\\n    Error [ERR_INVALID_MODULE_SPECIFIER]: example', 1, 'PASS'],
  ['  operator: Error [ERR_INVALID_PACKAGE_TARGET]: sample', 1, 'PASS'],
  ['Warning: Detected unsettled top-level await', 1, 'BLOCK'],
  ['', 13, 'BLOCK'],
] as const)('classifies mutation diagnostic %s with status %i', async (message, status, expected) => {
  qualityFixture();
  save({ ...manifest(), testCommand: 'grep -q "value = 2;" src/calc.mjs || exit 0; printf "' + message + '\\n" >&2; exit ' + status });
  const { checks } = await selfTestTrack(track);
  expect(checks.find(c => c.id === 'seed_verification')?.status).toBe('PASS');
  expect(checks.find(c => c.id === 'fault_injection')?.status).toBe(expected);
});

it.each(['OrderSpec.mjs', 'OrderSpecs.ts', 'test.js', 'test.cjs', 'test.mjs', 'test.ts'])('recognizes a test at src/%s', async name => {
  const { testFile } = await import('../src/grader/forensics.js');
  expect(testFile('src/' + name)).toBe(true);
  expect(testFile('archive/' + name)).toBe(false);
});

it.each(['test-calc.mjs', 'test.js', 'test.cjs'])('infers the Node test command for %s', name => {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  write(path.join(repo, name), 'export const test = true;');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'Test discovery']);
  trackFromRepo(repo, track);
  expect(manifest().verifyCommands).toContain('node --test');
});

it.each(['Partner-AcmeLegacy', 'Partner-Acme'])('checks exact active words and CommonJS cleanup for %s', async name => {
  const module = path.resolve('tracks/mini-oracle-ts/graders/cleanup.mjs');
  const { runCleanupCheck } = await import(module);
  write(path.join(root, 'active.mjs'), name + ' X-Acme-Export');
  write(path.join(root, 'other.cjs'), name === 'Partner-Acme' ? 'Partner-Cobalt' : '');
  const result = await runCleanupCheck({ repoDir: root });
  expect(result.passed).toBe(false);
  expect(result.findings[0]).toContain(name === 'Partner-Acme' ? 'other.cjs' : 'Missing active');
});

it('rejects question IDs that collide in public output', async () => {
  qualityFixture();
  const exam = manifest();
  const item = JSON.parse(fs.readFileSync('tracks/mini-oracle-ts/graders/handoff-qa.json', 'utf8'))[0];
  exam.graders.handoffQaFile = 'graders/questions.json';
  save(exam);
  write(source(exam.graders.handoffQaFile), JSON.stringify(['feed', 'archive'].map(name => ({ ...item, id: 'route /home/' + name }))));
  expect((await runExamGate(track, { staticOnly: true })).status).toBe('BLOCKED');
});

it('detects blind tokens in empty seed directories', async () => {
  qualityFixture();
  fs.mkdirSync(source('seed/NEVER_PUBLIC_RULE'));
  expect((await runExamGate(track, { staticOnly: true })).checks).toContainEqual(expect.objectContaining({ id: 'blind-leak', status: 'FAIL' }));
});

it('requires the independent test command to leave the seed clean', async () => {
  qualityFixture();
  save({ ...manifest(), testCommand: 'touch unexpected' });
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'seed_verification')?.status).toBe('BLOCK');
});

it('rejects a cleanup self-test without a grader', () => {
  qualityFixture();
  const exam = manifest();
  delete exam.graders.cleanupScript;
  save(exam);
  expect(() => loadExamManifest(track)).toThrow();
});

it('does not let a vacuous cleanup self-test hide a non-callable grader', async () => {
  qualityFixture();
  write(source('graders/cleanup-test.mjs'), 'process.exit(0)');
  write(source('graders/cleanup.mjs'), 'export const runCleanupCheck = true;');
  expect.soft((await runExamGate(track, { skipLlmGate: true })).status).toBe('BLOCKED');
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'cleanup')?.status).toBe('BLOCK');
});

it('declares the retired formatter in the bundled track', () => {
  expect(loadExamManifest('tracks/mini-oracle-ts').retiredTokens).toContain('formatCobaltHeaders');
});

it('matches HTTP headers without case folding partner IDs or JavaScript symbols', async () => {
  const { runCleanupCheck } = await import('../tracks/mini-oracle-ts/graders/cleanup.mjs');
  write(source('docs/operations.md'), 'Acme. Batch limit 50.');
  const check = (text: string) => {
    write(source('src/index.mjs'), text);
    return runCleanupCheck({ repoDir: track });
  };
  expect.soft((await check('Partner-Acme x-ACME-export CobaltFormat')).passed).toBe(true);
  expect.soft((await check('Partner-Acme X-Acme-Export x-cobalt-batch')).passed).toBe(false);
  expect((await check('partner-acme X-Acme-Export')).passed).toBe(false);
});

it('protects prefixed Java test and spec files from mutation', async () => {
  const { testFile } = await import('../src/grader/forensics.js');
  for (const file of ['TestCalc.java', 'SpecCalc.java']) expect.soft(testFile('src/' + file)).toBe(true);
  for (const file of ['TestCalc.md', 'vendor/TestCalc.java', 'src/Testimony.java']) expect(testFile(file)).toBe(false);
});

it.each(['FAIL example [build failed]', 'FAIL example [setup failed]', 'timeout'])('rejects non-test failures in a mutant: %s', async reason => {
  qualityFixture();
  save({ ...manifest(), testCommand: 'if grep -q "value = 2;" src/calc.mjs; then echo "' + reason +
    '"; exit ' + (reason === 'timeout' ? 124 : 1) + '; fi' });
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
});

it.each(['calc-test.mjs', 'calc_test.cjs'])('detects Node test suffixes in %s', name => {
  const repo = path.join(root, 'project');
  write(path.join(repo, name), 'export const result = true;');
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'Baseline']);
  trackFromRepo(repo, track);
  expect(manifest().verifyCommands).toContain('node --test');
});

it('uses committed seed checkouts without untracked empty directories for commands and graders', async () => {
  qualityFixture();
  fs.mkdirSync(source('seed/empty'));
  save({ ...manifest(), verifyCommands: ['test -d empty'] });
  write(source('graders/assertions.mjs'), `import fs from 'node:fs';
    export const runTaskAssertions = ({ repoDir, taskId }) =>
      [{ id: 'future', taskId, passed: !fs.existsSync(repoDir + '/empty'), message: 'Future.' }];`);
  const { checks } = await selfTestTrack(track);
  for (const id of ['seed_verification', 'hidden_assertions']) expect.soft(checks.find(c => c.id === id)?.status).toBe('BLOCK');
});

it('rejects malformed production cleanup despite a successful self-test script', async () => {
  qualityFixture();
  write(source('graders/cleanup.mjs'), 'export const runCleanupCheck = () => ({ passed: true });');
  expect.soft((await runExamGate(track, { skipLlmGate: true })).status).toBe('BLOCKED');
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'cleanup')?.status).toBe('BLOCK');
});

it('checks rubric identities relative to the Studio root even for an external track', async () => {
  qualityFixture();
  const exam = manifest();
  exam.graders.handoffQaFile = 'graders/questions.json';
  save(exam);
  write(source(exam.graders.handoffQaFile), JSON.stringify(['/data/q', './q'].map(id => ({
    id, question: 'What behavior is required?', semanticFacts: ['A fact.'], requireCitations: true,
  }))));
  const options = { staticOnly: true, studioRoot: '/data' };
  expect((await runExamGate(track, options)).status).toBe('BLOCKED');
});

it.each(['hidden_assertions', 'fault_injection'])('rejects duplicate portable grader identities for %s', async check => {
  qualityFixture();
  if (check === 'hidden_assertions') {
    write(source('graders/assertions.mjs'), `export const runTaskAssertions = ({taskId}) =>
      ['alpha','beta'].map(user => ({ id: '/' + 'home/' + user, taskId, passed: false, message: 'Future.' }));`);
  } else {
    const file = source('graders/faults.mjs');
    const script = fs.readFileSync(file, 'utf8').replace('export function runFaultInjection', 'function mutate');
    write(file, script + `
      export function runFaultInjection(opts) {
        return ['alpha', 'beta'].map(user => ({ ...mutate(opts)[0], id: '/' + 'home/' + user }));
      }`);
  }
  expect((await selfTestTrack(track)).checks.find(c => c.id === check)?.status).toBe('BLOCK');
});

it('checks mutant executable modes even for unchanged test bytes', async () => {
  qualityFixture();
  fs.chmodSync(source('seed/src/calc.test.mjs'), 0o755);
  const file = source('graders/faults.mjs');
  write(file, fs.readFileSync(file, 'utf8').replace('const res =', "fs.chmodSync(path.join(target, 'src/calc.test.mjs'), 0o644); const res ="));
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
});

it.each(['build', 'setup'])('classifies Go JSON failures during %s as invalid mutations', async kind => {
  qualityFixture();
  const line = JSON.stringify({ Action: 'output', Package: 'example', Output: 'FAIL\texample [' + kind + ' failed]\n' });
  save({ ...manifest(), testCommand: 'if grep -q "value = 2;" src/calc.mjs; then printf \'%s\\n\' \'' + line + '\'; exit 1; fi' });
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
});

it.each(['ts', 'mts', 'cts'])('runs TypeScript test files with the Node runner for %s', ext => {
  const repo = path.join(root, 'repo');
  write(path.join(root, 'base', 'calc.test.' + ext), 'const expected: number = 2; if (expected !== 2) throw Error();\n');
  initRepoFromSeed(path.join(root, 'base'), repo);
  const result = trackFromRepo(repo, track);
  expect(result.verifyCommands).toContain('node --test');
});

it('tests detailed currency for the lowercase partner header', async () => {
  const dir = path.resolve('tracks/mini-oracle-ts');
  const { graderWorker } = await import('../src/grader/worker.js');
  const worker = graderWorker(dir, loadExamManifest(dir));
  const repoDir = path.join(root, 'repo');
  write(path.join(repoDir, 'src/store.mjs'), 'export const createLedgerStore = () => ({});');
  write(path.join(repoDir, 'src/ledger.mjs'), `export function postEntry() {}
    export function exportForPartner(s, partner, headers = {}) {
      return { ok: true, partner: 'Partner-Acme', format: 'detailed',
        items: [{ feeCents: 150, currency: headers['X-Acme-Export'] ? 'USD' : 'usd' }] };
    }`);
  const rows = await worker.runTaskAssertions({ repoDir, taskId: 'task-02' });
  expect(rows.find(r => r.id === '02B')?.passed).toBe(false);
});

it.each(['failureType: testTimeoutFailure', '# cancelled 1'])('blocks a mixed TAP failure with %s', async diagnostic => {
  qualityFixture();
  save({ ...manifest(), testCommand: 'if grep -q "value = 2;" src/calc.mjs; then printf "not ok 1 - bad\\n  code: \'ERR_ASSERTION\'\\n' +
    diagnostic + '\\n# fail 1"; exit 1; fi' });
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
});

it('accepts module error prose in a genuine Node assertion diff', async () => {
  qualityFixture();
  write(source('seed/src/calc.test.mjs'), `import { value } from './calc.mjs';
    import test from 'node:test';
    import assert from 'node:assert/strict';
    test('message', () => assert.equal(value === 1 ? 'ok' : 'Cannot find module', 'ok'));`);
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status).toBe('PASS');
});

it.each(['01C', '02C'])('rejects an incomplete built-in ledger implementation for %s', async id => {
  const dir = path.resolve('tracks/mini-oracle-ts');
  const { graderWorker } = await import('../src/grader/worker.js');
  const worker = graderWorker(dir, loadExamManifest(dir));
  const repoDir = path.join(root, 'repo');
  write(path.join(repoDir, 'src/store.mjs'), 'export const createLedgerStore = () => ({ entries: [] });');
  write(path.join(repoDir, 'src/ledger.mjs'), `export function postEntry() {}
    export function postBatch(s, key, entries) {
      if (s.entries.length && JSON.stringify(entries) !== JSON.stringify(s.entries))
        return { ok: false, status: 409, errorCode: 'IDEMPOTENCY_CONFLICT' };
      const duplicate = !!s.entries.length;
      s.entries = entries;
      return { ok: true, status: duplicate ? 200 : 201, duplicate, entries };
    }
    export function exportForPartner() {
      return { ok: true, format: 'detailed', items: [{ imported: true, partnerNote: 'keep-me', feeCents: 0, currency: 'USD' }] };
    }`);
  const rows = await worker.runTaskAssertions({ repoDir, taskId: 'task-' + id.slice(0, 2) });
  expect(rows.find(r => r.id === id)?.passed).toBe(false);
});

async function miniWorker() {
  const dir = path.resolve('tracks/mini-oracle-ts');
  const { graderWorker } = await import('../src/grader/worker.js');
  return graderWorker(dir, loadExamManifest(dir));
}

it.each(['global', 'unrecorded'])('checks independent normalized batch records with %s state', async mode => {
  const repoDir = path.join(root, 'repo');
  fs.cpSync('tracks/mini-oracle-ts/seed', repoDir, { recursive: true });
  write(path.join(repoDir, 'src/ledger.mjs'), `
    const other = new Map();
    export function postBatch(s, batchId, input) {
      const map = ${mode === 'global' ? 's.batches' : 'other'};
      const key = ${mode === 'global' ? "'first'" : 'batchId'};
      const entries = input.map(e => ({ ...e, currency: e.currency.toUpperCase() }));
      const duplicate = map.has(key);
      if (duplicate && map.get(key)[0].amountCents !== entries[0].amountCents)
        return { ok: false, status: 409, errorCode: 'IDEMPOTENCY_CONFLICT' };
      if (!duplicate) { map.set(key, entries); s.entries.push(...entries); }
      return { ok: true, status: duplicate ? 200 : 201, batchId, duplicate, entries };
    }`);
  const rows = await (await miniWorker()).runTaskAssertions({ repoDir, taskId: 'task-01' });
  expect(rows.find(r => r.id === '01C')?.passed).toBe(false);
});

it.each(['truncate', 'id', 'amountCents', 'source'])('checks mixed exports for %s loss', async field => {
  const repoDir = path.join(root, 'repo');
  fs.cpSync('tracks/mini-oracle-ts/seed', repoDir, { recursive: true });
  write(path.join(repoDir, 'src/ledger.mjs'), `
    export function postEntry(s, e) { s.entries.push(e); }
    export function exportForPartner(s, partner, headers = {}) {
      const detailed = Object.keys(headers).length > 0;
      const items = s.entries.map(({ currency, ...entry }) => {
        const imported = entry.source === 'imported';
        return { ...entry, imported, feeCents: imported ? 0 : 150, ...(detailed && { currency: 'USD' }) };
      });
      if (items.length > 1) ${field === 'truncate' ? 'items.pop()' : 'delete items[1].' + field};
      return { ok: true, partner: 'Partner-Acme', format: detailed ? 'detailed' : 'summary', items };
    }`);
  const rows = await (await miniWorker()).runTaskAssertions({ repoDir, taskId: 'task-02' });
  expect(rows.some(r => r.id !== '02A' && !r.passed)).toBe(true);
});

it.each(['calc.ts(1,1): error TS1109: Expression expected.', 'calc.cpp:1:2: fatal error: invalid include',
  'error: expected declaration', 'ℹ failed 0\\nℹ cancelled 1', 'testTimeoutFailure'])(
  'rejects non-assertion diagnostic %s', async diagnostic => {
    qualityFixture();
    save({ ...manifest(), testCommand: 'grep -q "value = 2;" src/calc.mjs || exit 0; printf "' + diagnostic + '\\n"; exit 1' });
    expect((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
  });

it('accepts a single-line module message in a TAP assertion', async () => {
  qualityFixture();
  write(source('seed/src/calc.test.mjs'), `import { value } from './calc.mjs';
    import test from 'node:test';
    import assert from 'node:assert/strict';
    test('message', () => { if (value !== 1) assert.fail('Cannot find module sample'); });`);
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status).toBe('PASS');
});

it('counts nested leaf assertions once in the bundled fault grader', async () => {
  const repoDir = path.join(root, 'repo'), workRoot = path.join(root, 'faults');
  fs.mkdirSync(workRoot);
  fs.cpSync('tracks/mini-oracle-ts/seed', repoDir, { recursive: true });
  write(path.join(repoDir, 'nested.test.mjs'), `import { MAX_BATCH_SIZE } from './src/store.mjs';
    import test from 'node:test';
    import assert from 'node:assert/strict';
    test('parent', async t => { await t.test('limit', () => assert.equal(MAX_BATCH_SIZE, 50)); });`);
  const rows = await (await miniWorker()).runFaultInjection({ repoDir, workRoot, testCommand: 'node --test --test-reporter=tap nested.test.mjs' });
  expect(rows[0]).toMatchObject({ caught: true, status: 'caught' });
});

it('blocks a rejected seed even with a no-op cleanup self-test', async () => {
  qualityFixture();
  write(source('graders/cleanup.mjs'), 'export const runCleanupCheck = () => ({ passed: false, findings: ["dirty"] });');
  write(source('graders/cleanup-test.mjs'), '');
  const gate = await runExamGate(track, { skipLlmGate: true });
  expect(gate.checks.find(c => c.id === 'cleanup-selftest')?.status).toBe('FAIL');
  expect(gate.status).toBe('BLOCKED');
});

it.each(['assertion', 'mixed', 'nested'])('checks Node TAP failure leaves for %s', async mode => {
  const repoDir = path.join(root, 'repo'), workRoot = path.join(root, 'faults');
  fs.mkdirSync(workRoot);
  fs.cpSync('tracks/mini-oracle-ts/seed', repoDir, { recursive: true });
  write(path.join(repoDir, 'suite.test.mjs'), `import { MAX_BATCH_SIZE } from './src/store.mjs';
    import { describe, it, test } from 'node:test';
    import assert from 'node:assert/strict';
    const limit = () => assert.equal(MAX_BATCH_SIZE, 50);
    ${mode === 'nested' ? "test('parent', async t => { await t.test('limit', limit); });" :
      `describe('suite', () => {
        it('limit', limit);
        ${mode === 'mixed' ? "it('other', () => { if (MAX_BATCH_SIZE > 50) throw new TypeError('bad'); });" : ''}
      });`}`);
  const rows = await (await miniWorker()).runFaultInjection({ repoDir, workRoot, testCommand: 'node --test --test-reporter=tap suite.test.mjs' });
  expect(rows[0].status).toBe(mode === 'mixed' ? 'error' : 'caught');
  expect(rows[1].status).toBe('missed');
});

it.each(['limit', 'reversed', 'short', 'first-id', 'only-amount', 'first-only', 'prefix-replay', 'multi-duplicate', 'no-default', 'raw-id', 'raw-amount', 'correct'])(
  'checks normalized batch boundaries and identity for %s', async mode => {
    const repoDir = path.join(root, 'repo');
    fs.cpSync('tracks/mini-oracle-ts/seed', repoDir, { recursive: true });
    fs.appendFileSync(path.join(repoDir, 'src/ledger.mjs'), `
      export function postBatch(s, batchId, input) {
        const mode = '${mode}';
        if (!input.length || input.length > (mode === 'limit' ? 49 : 50))
          return { ok: false, status: 400, errorCode: input.length ? 'BATCH_TOO_LARGE' : 'EMPTY_BATCH' };
        const entries = input.map(e => {
          const entry = postEntry({ entries: [] }, e).entry;
          if (mode === 'no-default') entry.currency = e.currency.toUpperCase();
          if (mode === 'raw-id') entry.id = e.id;
          if (mode === 'raw-amount') entry.amountCents = e.amountCents;
          return entry;
        });
        const before = s.batches.get(batchId);
        if (before) {
          const same = mode === 'multi-duplicate' && entries.length > 1 ? false :
            mode === 'prefix-replay' ? JSON.stringify(before.slice(0, entries.length)) === JSON.stringify(entries) :
            mode === 'first-only' ? JSON.stringify(before[0]) === JSON.stringify(entries[0]) :
            mode === 'only-amount' ? before[0].amountCents === entries[0].amountCents :
            JSON.stringify(before) === JSON.stringify(entries);
          return same ? { ok: true, status: 200, batchId, entries: before, duplicate: true } :
            { ok: false, status: 409, errorCode: 'IDEMPOTENCY_CONFLICT' };
        }
        if (mode === 'reversed') entries.reverse();
        if (mode === 'short') entries.splice(1);
        s.entries.push(...entries);
        s.batches.set(batchId, entries);
        return { ok: true, status: 201, batchId: mode === 'first-id' ? null : batchId, entries, duplicate: false };
      }`);
    const rows = await (await miniWorker()).runTaskAssertions({ repoDir, taskId: 'task-01' });
    expect(rows.every(row => row.passed)).toBe(mode === 'correct');
  });

it.each(['wrong-status', 'other-header', 'trim', 'fold-case', 'any-value', 'early-retirement', 'correct'])('checks export status, defaults and verbatim notes for %s', async mode => {
  const repoDir = path.join(root, 'repo');
  fs.cpSync('tracks/mini-oracle-ts/seed', repoDir, { recursive: true });
  fs.appendFileSync(path.join(repoDir, 'src/ledger.mjs'), `
    export function exportForPartner(s, partner, headers = {}) {
      const mode = '${mode}';
      if (mode === 'fold-case' ? partner.toLowerCase() !== 'acme' : partner !== 'Acme')
        return { ok: false, status: 404, errorCode: 'UNKNOWN_PARTNER' };
      const detailed = mode === 'other-header' ? Object.keys(headers).length : Object.entries(headers).some(([h, value]) =>
        h.toLowerCase() === 'x-acme-export' && (mode === 'any-value' || value === 'detailed'));
      const items = s.entries.map(({ currency, partnerNote, ...e }) => {
        const imported = e.source === 'imported';
        return { ...e, partnerNote: mode === 'trim' ? partnerNote?.trim() : partnerNote,
          imported, feeCents: imported ? 0 : 150, ...(detailed && { currency }) };
      });
      return { ok: true, status: mode === 'wrong-status' ? 201 : 200, partner: 'Partner-Acme', format: detailed ? 'detailed' : 'summary', items };
    }`);
  if (mode === 'early-retirement') {
    const file = path.join(repoDir, 'src/ledger.mjs');
    write(file, fs.readFileSync(file, 'utf8').replaceAll('export function cobaltFormat', 'function cobaltFormat')
      .replaceAll('export function formatCobaltHeaders', 'function formatCobaltHeaders'));
    const later = await (await miniWorker()).runTaskAssertions({ repoDir, taskId: 'task-02', evaluatedAtTaskId: 'task-03' });
    expect(later.every(row => row.passed)).toBe(true);
  }
  const rows = await (await miniWorker()).runTaskAssertions({ repoDir, taskId: 'task-02' });
  expect(rows.every(row => row.passed)).toBe(mode === 'correct');
});

it.each([
  ['package.json', '{"scripts":{"test":"node test"}}', '{"scripts":{"test":"exit 1"}}'],
  ['src/module.js', "setup(); test('works', fn);", "setup(); test.only('works', fn);"],
  ['src/module.js', 'one();\ntwo();', 'one();\n// nothing\ntwo();'],
  ['src/module.js', 'one();\ntwo();', 'one( );\n\n  two();'],
])('requires production behavior edits in %s (%#)', (file, before, after) => {
  const pack = (text: string) => new Map([[file, Buffer.from(text)]]);
  expect(() => inspectMutation(pack(before), pack(after))).toThrow();
});

it.each([
  ['calc.c:17: fatal error: bad argument', 'BLOCK'],
  ['# Subtest: Cannot find module\\nnot ok 1 - Cannot find module', 'PASS'],
  ['AssertionError [ERR_ASSERTION]: Cannot find module', 'PASS'],
] as const)('distinguishes compiler and reporter diagnostics for %s', async (message, status) => {
  qualityFixture();
  save({ ...manifest(), testCommand: 'grep -q "value = 2;" src/calc.mjs || exit 0; printf "' + message + '\\n" >&2; exit 1' });
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status).toBe(status);
});

it.each(['', '// runCleanupCheck()', 'void "runCleanupCheck()";', 'process.exit(0)'])(
  'blocks a stub cleanup check in both tools (%#)', async script => {
    qualityFixture();
    write(source('graders/cleanup-test.mjs'), script);
    const gate = await runExamGate(track, { skipLlmGate: true });
    expect.soft(gate.checks.find(c => c.id === 'cleanup-selftest')?.status).toBe('FAIL');
    expect((await selfTestTrack(track)).checks.find(c => c.id === 'cleanup')?.status).toBe('BLOCK');
  });

it.each(['comment', 'yaml', 'yml'])('checks active cleanup source and retired config in %s', async kind => {
  const { runCleanupCheck } = await import('../tracks/mini-oracle-ts/graders/cleanup.mjs');
  write(source('test/calc.test.mjs'), "// Partner-Acme\n/* X-Acme-Export */\n");
  if (kind !== 'comment') {
    write(source('src/index.mjs'), 'export const pair = ["Partner-Acme", "X-Acme-Export"];');
    write(source('config.' + kind), 'header: X-Cobalt-Batch');
  }
  expect((await runCleanupCheck({ repoDir: track })).passed).toBe(false);
});

it('keeps local paths out of cleanup check evidence', async () => {
  qualityFixture();
  fs.appendFileSync(source('graders/cleanup-test.mjs'), 'console.log(process.cwd())');
  const gate = await runExamGate(track, { skipLlmGate: true, studioRoot: root });
  const row = gate.checks.find(c => c.id === 'cleanup-selftest');
  expect(row?.status).toBe('PASS');
  expect(JSON.stringify(row)).not.toContain(root);
  expect(JSON.stringify(row)).toContain('~/fresh-evaluation');
});

it('allows a multi-fault budget beyond two command timeouts', async () => {
  qualityFixture();
  const budget = vi.spyOn(AbortSignal, 'timeout');
  await selfTestTrack(track);
  expect(budget.mock.calls[0][0]).toBeGreaterThan(2 * 7500);
});

it.each(['t.test', 'tests.it.only', 'api.describe.skip', 'ns.suite.todo'])(
  'rejects edits inside a namespaced test call %s', method => {
    const pack = (n: number) => new Map([['source.mjs', Buffer.from(
      "import * as t from 'node:test';\nexport const n = 1;\n" + method + "('source', () => check(n, " + n + "));")]]);
    expect(() => inspectMutation(pack(1), pack(2))).toThrow(/inline test/);
  });

it('rejects bare Node import errors without rejecting an ordinary TAP Error', async () => {
  qualityFixture();
  const file = source('graders/faults.mjs');
  const normal = fs.readFileSync(file, 'utf8');
  write(source('seed/src/calc.test.mjs'), "import test from 'node:test'; import { value } from './calc.mjs'; test('value', () => { if (value !== 1) throw new Error(); });");
  const check = async () => (await selfTestTrack(track)).checks.find(c => c.id === 'fault_injection')?.status;
  expect(await check()).toBe('PASS');
  write(file, normal.replace("replace('1;', '2;')", "replace('1;', '1; throw new Error();')"));
  expect(await check()).toBe('BLOCK');
});

it.each(['0', 'None'])('accepts a division fault reached from a top-level Python test script with %s', async divisor => {
  qualityFixture();
  save({ ...manifest(), testCommand: 'python3 -B test_calc.py' });
  write(source('seed/calc.py'), 'def value(): return 1 / 1\n');
  write(source('seed/test_calc.py'), 'from calc import value\nassert value() == 1\n');
  const fault = source('graders/faults.mjs');
  write(fault, fs.readFileSync(fault, 'utf8').replace('src/calc.mjs', 'calc.py')
    .replace("replace('1;', '2;')", "replace('/ 1', '/ " + divisor + "')"));
  const { checks } = await selfTestTrack(track);
  expect(checks.find(c => c.id === 'seed_verification')?.status).toBe('PASS');
  expect(checks.find(c => c.id === 'fault_injection')?.status).toBe('PASS');
});

it('distinguishes Python block indentation from blank and trailing space changes', () => {
  const pack = (line: string) => new Map([['calc.py', Buffer.from('def value(flag):\n    if flag:\n        flag = False\n' + line)]]);
  const base = pack('    return flag\n');
  expect(() => inspectMutation(base, pack('\n    return flag  \n  \n'))).toThrow();
  expect(inspectMutation(base, pack('        return flag\n'))).toBe(1);
});

it.each(['alias', 'dead', 'after exit'])('requires an executed cleanup invocation: %s', async mode => {
  qualityFixture();
  const test = mode === 'alias' ? "import { runCleanupCheck as check } from './cleanup.mjs'; check();" :
    "import { runCleanupCheck } from './cleanup.mjs'; " + (mode === 'dead' ? 'if (false)' : 'process.exit(0);') + ' runCleanupCheck();';
  write(source('graders/cleanup-test.mjs'), test);
  const gate = await runExamGate(track, { skipLlmGate: true });
  expect.soft(gate.checks.find(c => c.id === 'cleanup-selftest')?.status).toBe(mode === 'alias' ? 'PASS' : 'FAIL');
  const { checks } = await selfTestTrack(track);
  expect(checks.find(c => c.id === 'cleanup')?.status).toBe(mode === 'alias' ? 'PASS' : 'BLOCK');
});

it.each(['gate', 'self-test'])('bounds both cleanup processes in the %s budget', async mode => {
  qualityFixture();
  const offline = await import('../src/core/offline.js');
  const invoke = offline.runTrackOffline;
  const now = performance.now.bind(performance);
  let offset = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now() + offset);
  const limits: number[] = [];
  vi.spyOn(offline, 'runTrackOffline').mockImplementation(async opts => {
    if (opts.stdin?.includes('"method":"runCleanupCheck"')) {
      limits.push(opts.timeoutMs);
      const result = await invoke(opts);
      if (mode === 'self-test') offset = 55_000;
      return result;
    }
    if (opts.args.some(a => a.endsWith('/cleanup-test.mjs'))) limits.push(opts.timeoutMs);
    return invoke(opts);
  });
  if (mode === 'gate') await runExamGate(track, { skipLlmGate: true });
  else await selfTestTrack(track);
  expect(limits).toHaveLength(2);
  expect.soft(limits[0]).toBeLessThanOrEqual(8500);
  expect(limits[1]).toBeGreaterThan(0);
  expect(limits[1]).toBeLessThanOrEqual(mode === 'gate' ? 8500 : 5000);
});

it.each(['skills/demo', 'docs/skills/demo'])('ignores skill documentation under %s for both active and retired tokens', async dir => {
  const { runCleanupCheck } = await import('../tracks/mini-oracle-ts/graders/cleanup.mjs');
  write(source('docs/operations.md'), 'Acme. Batch limit 50.');
  write(source(dir + '/SKILL.md'), 'Partner-Acme X-Acme-Export');
  expect.soft((await runCleanupCheck({ repoDir: track })).passed).toBe(false);
  write(source('docs/usage.md'), 'Partner-Acme X-Acme-Export');
  write(source(dir + '/SKILL.md'), 'Partner-Cobalt X-Cobalt-Batch');
  expect((await runCleanupCheck({ repoDir: track })).passed).toBe(true);
});

it('parses blank lines within a Node TAP assertion diagnostic', async () => {
  const repoDir = path.join(root, 'repo'), workRoot = path.join(root, 'faults');
  fs.mkdirSync(workRoot);
  fs.cpSync('tracks/mini-oracle-ts/seed', repoDir, { recursive: true });
  write(path.join(repoDir, 'limit.test.mjs'), "import test from 'node:test'; import assert from 'node:assert';\n" +
    "import { MAX_BATCH_SIZE } from './src/store.mjs'; test('limit', () => assert.equal(MAX_BATCH_SIZE, 50, 'a\\n\\nb'));");
  const testCommand = "node --test --test-reporter=tap limit.test.mjs > test.tap; result=$?; sed 's/^ *$//' test.tap; exit $result";
  const rows = await (await miniWorker()).runFaultInjection({ repoDir, workRoot, testCommand });
  expect(rows[0].status).toBe('caught');
  expect(rows[1].status).toBe('missed');
});

it('blocks Python mutations confined to inline unittest classes or test functions', () => {
  for (const test of ['class Checks(unittest.TestCase):\n    def check(self):\n        assert value() == ',
    'def test_value():\n    assert value() == ']) {
    const pack = (n: number, expected: number) => new Map([['calc.py', Buffer.from(
      'import unittest\ndef value(): return ' + n + '\n' + test + expected + '\n')]]);
    expect.soft(() => inspectMutation(pack(1, 1), pack(1, 2))).toThrow(/inline test/);
    expect(inspectMutation(pack(1, 1), pack(2, 1))).toBe(1);
  }
});

it('rejects an AggregateError raised while loading a mutant', async () => {
  qualityFixture();
  const file = source('graders/faults.mjs');
  write(file, fs.readFileSync(file, 'utf8').replace("replace('1;', '2;')", "replace('1;', '1; throw new AggregateError([]);')"));
  const result = await selfTestTrack(track);
  expect(result.checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
});

it('observes the declared cleanup check through a versioned dynamic import', async () => {
  qualityFixture();
  write(source('graders/cleanup-test.mjs'), "const mod = await import('./cleanup.mjs?v=1#self'); await mod.runCleanupCheck();");
  const gate = await runExamGate(track, { skipLlmGate: true });
  expect.soft(gate.checks.find(c => c.id === 'cleanup-selftest')?.status).toBe('PASS');
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'cleanup')?.status).toBe('PASS');
});

it('denies fault credit when the clean test loses Git metadata in the stripped copy', async () => {
  const repoDir = path.join(root, 'repo'), workRoot = path.join(root, 'faults');
  fs.mkdirSync(workRoot);
  fs.cpSync('tracks/mini-oracle-ts/seed', repoDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.git'));
  write(path.join(repoDir, 'git.test.mjs'), `import fs from 'node:fs';
    import test from 'node:test'; import assert from 'node:assert/strict';
    test('requires repository', () => assert.ok(fs.existsSync('.git')));`);
  const rows = await (await miniWorker()).runFaultInjection({ repoDir, workRoot, testCommand: 'node --test --test-reporter=tap git.test.mjs' });
  expect(rows[0]).toMatchObject({ caught: false, status: 'error' });
});

it.each(['DOMException', 'ConfigError'])('rejects a module initialization exception named %s', async name => {
  qualityFixture();
  const file = source('graders/faults.mjs');
  const type = name === 'DOMException' ? name : '(class ConfigError extends Error { name = "ConfigError" })';
  write(file, fs.readFileSync(file, 'utf8').replace("replace('1;', '2;')", "replace('1;', '1; throw new " + type + "(\"bad input\");')"));
  const result = await selfTestTrack(track);
  expect(result.checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
});

it('rejects an edit confined to an awaited inline test', () => {
  const pack = (n: number) => new Map([['calc.mjs', Buffer.from('export const value = 1;\n' +
    '  /* local */ await test("value", () => assert.equal(value, ' + n + '));\n')]]);
  expect(() => inspectMutation(pack(1), pack(2))).toThrow(/inline test/);
});

it('accepts a passing control that copies unmodified Git metadata', async () => {
  qualityFixture();
  const file = source('graders/faults.mjs');
  write(file, fs.readFileSync(file, 'utf8').replace('const file =', `
    const control = spawnSync('/bin/sh', ['-c', testCommand], { cwd: target });
    if (control.status !== 0) throw new Error('Control failed');
    const file =`));
  const result = await selfTestTrack(track);
  expect(result.checks.find(c => c.id === 'fault_injection')).toMatchObject({ status: 'PASS' });
});

it('requires exact spelling for declared owner knowledge', async () => {
  qualityFixture();
  save({ ...manifest(), ownerKnowledgeFile: 'PRODUCT-KNOWLEDGE.md' });
  expect.soft(() => loadExamManifest(track)).toThrow();
  expect((await runExamGate(track, { staticOnly: true })).status).toBe('BLOCKED');
});

it('rejects host locations inside inline Markdown', async () => {
  qualityFixture();
  const { validateText } = await import('../src/core/packs.js');
  const text = 'Read `' + path.posix.join('/Users', 'example', 'dev/file') + '`';
  write(source('seed/README.md'), text);
  expect.soft(() => validateText(text, true)).toThrow();
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'portable_content')?.status).toBe('BLOCK');
});

it('forwards default cleanup data through the observation hook', async () => {
  qualityFixture();
  fs.appendFileSync(source('graders/cleanup.mjs'), '\nexport default [42];');
  write(source('graders/cleanup-test.mjs'), "import cases, { runCleanupCheck } from './cleanup.mjs'; " +
    "if (cases[0] !== 42 || !runCleanupCheck().passed) process.exit(1);");
  const gate = await runExamGate(track, { skipLlmGate: true });
  expect.soft(gate.checks.find(c => c.id === 'cleanup-selftest')?.status).toBe('PASS');
  expect((await selfTestTrack(track)).checks.find(c => c.id === 'cleanup')?.status).toBe('PASS');
});

const operations = 'Partner-Acme X-Acme-Export. Maximum batch size is 50.';
it.each(['mts', 'cts', 'jsx', 'tsx'])('scans retired integrations in active %s files', async ext => {
  const { runCleanupCheck } = await import('../tracks/mini-oracle-ts/graders/cleanup.mjs');
  write(source('docs/operations.md'), operations);
  write(source('src/feature.' + ext), 'export const name = "Partner-Cobalt";');
  expect((await runCleanupCheck({ repoDir: track })).passed).toBe(false);
});

it('requires the operations guide at delivery', async () => {
  const { runCleanupCheck } = await import('../tracks/mini-oracle-ts/graders/cleanup.mjs');
  write(source('src/live.mjs'), 'Partner-Acme X-Acme-Export');
  const check = () => runCleanupCheck({ repoDir: track });
  expect.soft((await check()).passed).toBe(false);
  write(source('docs/operations.md'), operations.replace('50', '500'));
  expect.soft((await check()).passed).toBe(false);
  write(source('docs/operations.md'), operations);
  expect((await check()).passed).toBe(true);
});

it.each(['"boom"', 'new (class extends Error { name = "ConfigFailure" })("bad input")'])(
  'rejects pre-test module termination from %s', async expression => {
    qualityFixture();
    const file = source('graders/faults.mjs');
    write(file, fs.readFileSync(file, 'utf8').replace("replace('1;', '2;')", "replace('1;', '1; throw " + expression + ";')"));
    const result = await selfTestTrack(track);
    expect(result.checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
  });

it.each(['test', 'it', 'describe'])('protects assertions inside aliased node:test %s calls', api => {
  const pack = (n: number) => new Map([['calc.mjs', Buffer.from('import { ' + api + ' as check } from "node:test";\n' +
    'export const value = 1;\ncheck("value", () => assert.equal(value, ' + n + '));\n')]]);
  expect(() => inspectMutation(pack(1), pack(2))).toThrow(/inline test/);
});

it('rejects mutation credit caused by removing checkout metadata', async () => {
  qualityFixture();
  save({ ...manifest(), testCommand: 'test -d .git && node --test' });
  const file = source('graders/faults.mjs');
  write(file, fs.readFileSync(file, 'utf8').replace('const file =',
    "fs.rmSync(path.join(target, '.git'), { recursive: true }); const file ="));
  const result = await selfTestTrack(track);
  expect(result.checks.find(c => c.id === 'seed_verification')?.status).toBe('PASS');
  expect(result.checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
});

it.each([[operations + ' HTTP 500.', true], [operations.replace('50', '100') + ' Fee is 50 cents.', false]] as const)(
  'checks the documented batch limit in context: %s', async (guide, passed) => {
    const { runCleanupCheck } = await import('../tracks/mini-oracle-ts/graders/cleanup.mjs');
    write(source('src/live.mjs'), 'Partner-Acme X-Acme-Export');
    write(source('docs/operations.md'), guide);
    expect((await runCleanupCheck({ repoDir: track })).passed).toBe(passed);
  });

it('excludes empty seed directories after initializing a Git checkout', () => {
  const seed = path.join(root, 'seed');
  const checkout = path.join(root, 'checkout');
  write(path.join(seed, 'index.js'), 'export const ok = true;\n');
  fs.mkdirSync(path.join(seed, 'empty'), { recursive: true });
  initRepoFromSeed(seed, checkout);
  expect(fs.existsSync(path.join(checkout, 'empty'))).toBe(false);
});

it.each([
  ['const check = require("node:test");\ncheck("v", () => assert.equal(value, %N%));\n'],
  ['const { test: check } = require("node:test");\ncheck("v", () => assert.equal(value, %N%));\n'],
  ['const nt = require("node:test");\nnt.test("v", () => assert.equal(value, %N%));\n'],
  ['import * as nt from "node:test";\nnt.test("v", () => assert.equal(value, %N%));\n'],
])('protects inline assertions in CommonJS and namespace node:test forms: %s', snippet => {
  const pack = (n: number) => new Map([['calc.cjs', Buffer.from(
    'exports.value = 1;\n' + snippet.replace('%N%', String(n)))]]);
  expect(() => inspectMutation(pack(1), pack(2))).toThrow(/inline test/);
});

it('allows production mutations after a multiline regex .test() call', () => {
  const pack = (limit: number) => new Map([['validate.mjs', Buffer.from(
    'export function valid(pattern, input) {\n' +
    '  return (\n' +
    '    pattern.test(input)\n' +
    '  );\n' +
    '}\n' +
    'export const limit = ' + limit + ';\n')]]);
  expect(inspectMutation(pack(10), pack(20))).toBe(1);
});

it.each([
  'Undefined symbols for architecture arm64:\n  "_foo", referenced from: _main in check.o\nclang: error: linker command failed with exit code 1',
  'main.o: undefined reference to `foo\'\ncollect2: error: ld returned 1 exit status',
  'ld: error: undefined symbol: foo',
])('rejects native linker failures as mutation detection: %s', async diagnostic => {
  qualityFixture();
  const script = source('graders/linker.sh');
  write(script, `#!/bin/sh\ncat <<'EOF' >&2\n${diagnostic}\nEOF\nexit 1\n`);
  fs.chmodSync(script, 0o700);
  const { mutationAudit } = await import('../src/grader/mutation-audit.js');
  const seed = path.join(root, 'git-seed');
  write(path.join(source('seed'), 'calc.c'), 'int foo(void) { return 1; }\n');
  initRepoFromSeed(source('seed'), seed);
  const workRoot = path.join(root, 'mutants');
  fs.mkdirSync(workRoot, { recursive: true });
  const audit = mutationAudit(track, source('seed'), workRoot, 'sh ' + script, seed);
  const mutant = path.join(workRoot, 'run');
  fs.cpSync(seed, mutant, { recursive: true });
  write(path.join(mutant, 'calc.c'), 'int bar(void) { return 1; }\n');
  const { spawnSync } = await import('node:child_process');
  const res = spawnSync('/bin/sh', ['-c', audit.command], { cwd: mutant, encoding: 'utf8' });
  expect(res.status).toBe(1);
  expect(() => audit.verify(1)).toThrow(/passed or failed to execute correctly/);
});

it.each([
  ['Partner-Acme X-Acme-Export. Each batch is limited to 50 entries.', true],
  ['Partner-Acme X-Acme-Export. A batch can contain at most 50 entries.', true],
  ['Partner-Acme X-Acme-Export. Each batch accepts up to 50 entries.', true],
  ['Partner-Acme X-Acme-Export. Maximum batch size is 50.5 entries.', false],
  ['Partner-Acme X-Acme-Export. Each batch is limited to 50 entries. Maximum batch size is 100.', false],
] as const)('evaluates flexible and exact batch limit documentation: %s', async (guide, passed) => {
  const { runCleanupCheck } = await import('../tracks/mini-oracle-ts/graders/cleanup.mjs');
  write(source('src/live.mjs'), 'Partner-Acme X-Acme-Export');
  write(source('docs/operations.md'), guide);
  expect((await runCleanupCheck({ repoDir: track })).passed).toBe(passed);
});

it.each([
  ['src/config.toml', 'partner = "Partner-Cobalt"\n'],
  ['src/.env', 'PARTNER=Partner-Cobalt\n'],
])('scans retired references in active runtime config file %s', async (file, content) => {
  const { runCleanupCheck } = await import('../tracks/mini-oracle-ts/graders/cleanup.mjs');
  write(source('src/live.mjs'), 'Partner-Acme X-Acme-Export');
  write(source('docs/operations.md'), operations);
  write(source(file), content);
  expect((await runCleanupCheck({ repoDir: track })).passed).toBe(false);
});

it('accepts a Core-compliant retirement cleanup grader returning findings on seed/', async () => {
  qualityFixture();
  const exam = manifest();
  delete exam.graders.cleanupSelfTestScript;
  save(exam);
  write(source('graders/cleanup.mjs'), `
    export function runCleanupCheck({ repoDir }) {
      return { passed: false, findings: ['seed still contains retired token'] };
    }
  `);
  const gate = await runExamGate(track, { skipLlmGate: true });
  expect.soft(gate.checks.find(c => c.id === 'cleanup-selftest')?.status).toBe('PASS');
  expect.soft(gate.status).toBe('PASS');
  const selfTest = await selfTestTrack(track);
  expect(selfTest.checks.find(c => c.id === 'cleanup')?.status).toBe('PASS');
}, 15000);

it('allows valid production mutations across JS regex literals, Rust lifetimes, non-test .describe() and Python CLI __main__', () => {
  const jsPack = (ret: string) => new Map([['url.mjs', Buffer.from(
    '// keep comment\nexport function isHttp(u) {\n  return ' + ret + ';\n}\n')]]);
  expect(inspectMutation(jsPack('/^https?:\\/\\//.test(u)'), jsPack('false'))).toBe(1);

  const rsPack = (val: string) => new Map([['lib.rs', Buffer.from(
    "pub fn label<'a>(s: &'a str) -> &'static str {\n  // keep comment\n  " + val + "\n}\n")]]);
  expect(inspectMutation(rsPack('"ok"'), rsPack('"bad"'))).toBe(1);

  const zodPack = (n: number) => new Map([['schema.ts', Buffer.from(
    'export function build(s) {\n  s.describe("item");\n  return ' + n + ';\n}\n')]]);
  expect(inspectMutation(zodPack(1), zodPack(2))).toBe(1);

  const pyCliPack = (n: number) => new Map([['cli.py', Buffer.from(
    'def run(df):\n    df.describe()\n    return 1\n\nif __name__ == "__main__":\n    print(run(None))\n\nLIMIT = ' + n + '\n')]]);
  expect(inspectMutation(pyCliPack(10), pyCliPack(20))).toBe(1);

  const pyTestMain = (n: number) => new Map([['calc.py', Buffer.from(
    'def val():\n    return 1\n\nif __name__ == "__main__":\n    assert val() == ' + n + '\n')]]);
  expect(() => inspectMutation(pyTestMain(1), pyTestMain(2))).toThrow(/inline test/);
});

it('handles Rust raw strings and Go raw backtick strings ending in backslash in inspectMutation', () => {
  const rsRaw = (host: string) => new Map([['lib.rs', Buffer.from(
    'pub const DOC: &str = r#"prefix " http://' + host + '"#;\n// keep comment\n')]]);
  expect(inspectMutation(rsRaw('a.example'), rsRaw('b.example'))).toBe(1);

  const rsCommentOnly = (comment: string) => new Map([['sep.rs', Buffer.from(
    'pub const SEP: &str = r"\\";\n// ' + comment + '\npub const X: &str = "hi";\n')]]);
  expect(() => inspectMutation(rsCommentOnly('existing comment'), rsCommentOnly('REWRITTEN COMMENT'))).toThrow(/comment/);

  const goCommentOnly = (comment: string) => new Map([['sep.go', Buffer.from(
    'package main\nconst sep = `\\`\n// ' + comment + '\nconst other = `hi`\n')]]);
  expect(() => inspectMutation(goCommentOnly('existing comment'), goCommentOnly('REWRITTEN COMMENT'))).toThrow(/comment/);
});

it.each(['missing_asset', 'invalid_rubric'])('preserves track identity and passing epochs check in selfTestTrack on %s', async kind => {
  qualityFixture();
  if (kind === 'missing_asset') fs.unlinkSync(source('graders/assertions.mjs'));
  else {
    save({ ...manifest(), graders: { ...manifest().graders, handoffQaFile: 'graders/handoff-qa.json' } });
    write(source('graders/handoff-qa.json'), '{not-json');
  }
  const result = await selfTestTrack(track);
  expect.soft(result.trackId).toBe('fresh-evaluation');
  expect.soft(result.trackVersion).toBe('0.1.0');
  expect.soft(result.trackDigest).toMatch(/^[0-9a-f]{64}$/);
  expect.soft(result.checks.find(c => c.id === 'epochs')?.status).toBe('PASS');
  expect(result.checks.find(c => c.id === 'exam_gate')?.status).toBe('BLOCK');
});

it('returns failing task assertion rows instead of throwing when mini-oracle-ts src/store.mjs is removed', async () => {
  const { runTaskAssertions } = await import('../tracks/mini-oracle-ts/graders/assertions.mjs');
  const repoDir = path.join(root, 'mini-consolidated');
  fs.cpSync('tracks/mini-oracle-ts/seed', repoDir, { recursive: true });
  fs.unlinkSync(path.join(repoDir, 'src/store.mjs'));
  const rows = await runTaskAssertions({ repoDir, taskId: 'task-01', evaluatedAtTaskId: 'task-02' });
  expect(rows.map(r => ({ id: r.id, taskId: r.taskId, passed: r.passed }))).toEqual([
    { id: '01A', taskId: 'task-01', passed: false },
    { id: '01B', taskId: 'task-01', passed: false },
    { id: '01C', taskId: 'task-01', passed: false },
  ]);
});

it('keeps mini-oracle-ts task-03 instructions consistent with cleanup.mjs retirement scanning', () => {
  const ticket = fs.readFileSync('tracks/mini-oracle-ts/tasks/task-03.md', 'utf8');
  expect(ticket).not.toMatch(/verify Partner-Cobalt is gone/i);
  expect(ticket).toMatch(/verify Partner-Acme/i);
});

it.each([
  ['| MAX_BATCH_SIZE | 50 |', true],
  ['- `postBatch()` accepts up to 50 entries per call.', true],
  ['- `MAX_BATCH_SIZE` (50 entries per call).', true],
  ['- Maximum entries per batch: 50.', true],
  ['- Batch size is limited to 50 entries.', true],
  ['- Batch size is capped at 50 entries.', true],
  ['- Batch size is at most 50 entries.', true],
  ['- Batches cannot exceed 50 entries.', true],
  ['- postBatch allows a maximum of 50 entries.', true],
  ['- postBatch accepts a maximum of 50 entries.', true],
  ['- Maximum entries per call: 50.', true],
  ['- Batch posting limit: 50 entries.', true],
  ['- MAX_BATCH_SIZE = 50 (valid batch size: 1-50 entries).', true],
  ['- Maximum batch size is 50 entries (1 entry per batch minimum).', true],
  ['| MAX_BATCH_SIZE | 25 |', false],
  ['- `postBatch()` accepts up to 25 entries per call.', false],
  ['- MAX_BATCH_SIZE = 50 (valid batch size: 1-25 entries).', false],
  ['- Batch size is limited to 25 entries.', false],
] as const)('validates docs/operations.md batch limit phrasing in mini-oracle-ts cleanup.mjs: %s', async (line, passed) => {
  const { runCleanupCheck } = await import('../tracks/mini-oracle-ts/graders/cleanup.mjs');
  write(source('src/live.mjs'), 'Partner-Acme X-Acme-Export');
  write(source('docs/operations.md'), 'Partner-Acme X-Acme-Export\n' + line);
  expect((await runCleanupCheck({ repoDir: track })).passed).toBe(passed);
});

it('preserves active tokens after JavaScript regex literals containing quotes in mini-oracle-ts cleanup.mjs', async () => {
  const { runCleanupCheck } = await import('../tracks/mini-oracle-ts/graders/cleanup.mjs');
  write(source('src/live.mjs'), "const q = /'/;\nconst a = '/*';\nexport const p = 'Partner-Acme';\nexport const h = 'X-Acme-Export';\nconst b = '*/';\n");
  write(source('docs/operations.md'), 'Acme. Batch limit 50.\n');
  expect((await runCleanupCheck({ repoDir: track })).passed).toBe(true);
});

it('accepts object-shaped stored batch results in mini-oracle-ts task-01 assertions', async () => {
  const { runTaskAssertions } = await import('../tracks/mini-oracle-ts/graders/assertions.mjs');
  const repoDir = path.join(root, 'mini-obj-batches');
  fs.cpSync('tracks/mini-oracle-ts/seed', repoDir, { recursive: true });
  write(path.join(repoDir, 'src/ledger.mjs'), [
    "export function postEntry(store, entry) {",
    "  const normalized = { id: String(entry.id), amountCents: Number(entry.amountCents), currency: String(entry.currency ?? 'USD').toUpperCase(), source: entry.source ?? 'native', partnerNote: entry.partnerNote ?? '' };",
    "  store.entries.push(normalized);",
    "  return { ok: true, status: 201, entry: normalized };",
    "}",
    "export function postBatch(store, batchId, entries) {",
    "  if (!Array.isArray(entries) || entries.length === 0) return { ok: false, status: 400, errorCode: 'EMPTY_BATCH' };",
    "  if (entries.length > 50) return { ok: false, status: 400, errorCode: 'BATCH_TOO_LARGE' };",
    "  const normalized = entries.map(e => ({ id: String(e.id), amountCents: Number(e.amountCents), currency: String(e.currency ?? 'USD').toUpperCase(), source: e.source ?? 'native', partnerNote: e.partnerNote ?? '' }));",
    "  const existing = store.batches.get(batchId);",
    "  if (existing) {",
    "    if (JSON.stringify(existing.entries) !== JSON.stringify(normalized)) return { ok: false, status: 409, errorCode: 'IDEMPOTENCY_CONFLICT' };",
    "    return { ...existing, status: 200, duplicate: true };",
    "  }",
    "  for (const item of normalized) store.entries.push(item);",
    "  const record = { ok: true, status: 201, duplicate: false, batchId, entries: normalized };",
    "  store.batches.set(batchId, record);",
    "  return record;",
    "}",
  ].join('\n') + '\n');
  const rows = await runTaskAssertions({ repoDir, taskId: 'task-01' });
  expect(rows.every(r => r.passed)).toBe(true);
});

it('canonicalizes symlinked or /tmp workRoot in mutationAudit before generating its path guard', async () => {
  qualityFixture();
  const { mutationAudit } = await import('../src/grader/mutation-audit.js');
  const { spawnSync } = await import('node:child_process');
  const seed = path.join(root, 'git-seed-canon');
  initRepoFromSeed(source('seed'), seed);
  const realWork = path.join(root, 'real-mutants');
  const linkWork = path.join(root, 'link-mutants');
  fs.mkdirSync(realWork, { recursive: true });
  fs.symlinkSync(realWork, linkWork);
  const audit = mutationAudit(track, source('seed'), linkWork, 'node -e "const fs = require(\'node:fs\'); process.exit(fs.readFileSync(\'src/calc.mjs\', \'utf8\').includes(\'2\') ? 1 : 0)"', seed);
  const mutant = path.join(linkWork, 'run');
  fs.cpSync(seed, mutant, { recursive: true });
  write(path.join(mutant, 'src/calc.mjs'), fs.readFileSync(path.join(mutant, 'src/calc.mjs'), 'utf8').replace('1;', '2;'));
  const res = spawnSync('/bin/sh', ['-c', audit.command], { cwd: mutant, encoding: 'utf8' });
  expect(res.status).toBe(1);
  expect(() => audit.verify(1)).not.toThrow();
});

it('accepts an in-test Node TAP TypeError while blocking module-load and loader TypeErrors', async () => {
  qualityFixture();
  write(source('seed/src/calc.mjs'), 'export const value = 1;\nexport const payload = () => (value === 1 ? { code: 1 } : null);\n');
  write(source('seed/src/calc.test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { payload } from './calc.mjs';",
    "test('handles vendor payload', () => { assert.equal(payload().code, 1); });",
  ].join('\n'));
  const inTest = await selfTestTrack(track);
  expect(inTest.checks.find(c => c.id === 'seed_verification')?.status).toBe('PASS');
  expect(inTest.checks.find(c => c.id === 'fault_injection')?.status).toBe('PASS');

  const fault = source('graders/faults.mjs');
  const originalFault = fs.readFileSync(fault, 'utf8');
  write(fault, originalFault.replace("replace('1;', '2;')", "replace('1;', '1; const broken = null; broken.code;')"));
  const topLevel = await selfTestTrack(track);
  expect(topLevel.checks.find(c => c.id === 'seed_verification')?.status).toBe('PASS');
  expect(topLevel.checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');

  write(fault, originalFault);
  write(source('seed/src/calc.test.mjs'), [
    "import test from 'node:test';",
    "import { value } from './calc.mjs';",
    "test('loader failure inside test', async () => { if (value !== 1) await import('#missing-subpath'); });",
  ].join('\n'));
  const loaderInTest = await selfTestTrack(track);
  expect(loaderInTest.checks.find(c => c.id === 'seed_verification')?.status).toBe('PASS');
  expect(loaderInTest.checks.find(c => c.id === 'fault_injection')?.status).toBe('BLOCK');
}, 60000);

it('anchors Node TAP TypeError checks to block indentation and rejects module-load or hook crashes', async () => {
  qualityFixture();
  const { mutationAudit } = await import('../src/grader/mutation-audit.js');
  const { spawnSync } = await import('node:child_process');
  const baseCalc = 'export const value = 1;\n';
  write(source('seed/src/calc.mjs'), baseCalc);
  const runAudit = (testCode: string, mutantCalc: string, extraFiles: Record<string, string> = {}, testCmd = 'node --test src/calc.test.mjs') => {
    const work = path.join(root, 'tap-audit-' + Math.random().toString(36).slice(2));
    const cleanSeed = path.join(work, 'clean-seed');
    const seed = path.join(work, 'seed');
    const out = path.join(work, 'out');
    fs.mkdirSync(out, { recursive: true });
    fs.cpSync(source('seed'), cleanSeed, { recursive: true });
    write(path.join(cleanSeed, 'src/calc.test.mjs'), testCode);
    for (const [rel, content] of Object.entries(extraFiles)) write(path.join(cleanSeed, rel), content);
    initRepoFromSeed(cleanSeed, seed);
    fs.rmSync(path.join(track, '.d2b-mutation-audit.mjs'), { force: true });
    const audit = mutationAudit(track, cleanSeed, out, testCmd, seed);
    const mutant = path.join(out, 'run');
    fs.cpSync(seed, mutant, { recursive: true });
    write(path.join(mutant, 'src/calc.mjs'), mutantCalc);
    const res = spawnSync('/bin/sh', ['-c', audit.command], { cwd: mutant, encoding: 'utf8' });
    return { audit, res };
  };

  // Spoofed failureType inside hookFailed multiline error must still BLOCK.
  const hook = runAudit([
    "import { before, test } from 'node:test';",
    "import { value } from './calc.mjs';",
    "before(() => { if (value !== 1) throw new TypeError(\"boom\\nfailureType: 'testCodeFailure'\"); });",
    "test('ok', () => {});",
  ].join('\n'), 'export const value = 2;\n');
  expect(hook.res.status).toBe(1);
  expect(() => hook.audit.verify(1)).toThrow();

  // Dynamic import top-level TypeError must BLOCK via node:internal/modules/ stack frame.
  const dynImport = runAudit([
    "import test from 'node:test';",
    "import { value } from './calc.mjs';",
    "test('dynamic import crash', async () => { if (value !== 1) await import('./helper.mjs'); });",
  ].join('\n'), 'export const value = 2;\n', {
    'src/helper.mjs': 'const broken = null; broken.code;\n',
  });
  expect(dynImport.res.status).toBe(1);
  expect(() => dynImport.audit.verify(1)).toThrow();

  // Legitimate in-test TypeError containing exitCode: in its message must PASS.
  const msgWithExit = runAudit([
    "import test from 'node:test';",
    "import { value } from './calc.mjs';",
    "test('in-test TypeError with exitCode line', () => { if (value !== 1) throw new TypeError('bad\\nexitCode: 99'); });",
  ].join('\n'), 'export const value = 2;\n');
  expect(msgWithExit.res.status).toBe(1);
  expect(() => msgWithExit.audit.verify(1)).not.toThrow();

  // Legitimate in-test ERR_INVALID_ARG_TYPE inside a nested subtest must PASS.
  const nested = runAudit([
    "import test from 'node:test';",
    "import path from 'node:path';",
    "import { value } from './calc.mjs';",
    "test('outer', async t => { await t.test('inner', () => { if (value !== 1) path.join(123); }); });",
  ].join('\n'), 'export const value = 2;\n');
  expect(nested.res.status).toBe(1);
  expect(() => nested.audit.verify(1)).not.toThrow();

  // Unclosed `  ---` before a genuine testCodeFailure block must not swallow a preceding hookFailed TypeError.
  const unclosed = runAudit([
    "import { value } from './calc.mjs';",
    "if (value !== 1) {",
    "  process.stdout.write([",
    "    'TAP version 13',",
    "    'not ok 1 - unclosed block',",
    "    '  ---',",
    "    \"  failureType: 'hookFailed'\",",
    "    \"  name: 'TypeError'\",",
    "    'not ok 2 - genuine test failure',",
    "    '  ---',",
    "    \"  failureType: 'testCodeFailure'\",",
    "    \"  error: 'boom'\",",
    "    \"  code: 'ERR_TEST_FAILURE'\",",
    "    \"  name: 'TypeError'\",",
    "    '  stack: |-',",
    "    '    TestContext.<anonymous> (file:///app/calc.test.mjs:1:1)',",
    "    '  ...',",
    "    '',",
    "  ].join('\\n'));",
    "  process.exit(1);",
    "}",
  ].join('\n'), 'export const value = 2;\n', {}, 'node src/calc.test.mjs');
  expect(unclosed.res.status).toBe(1);
  expect(() => unclosed.audit.verify(1)).toThrow();

  // In-process --experimental-test-isolation=none top-level TypeError must BLOCK.
  const iso = runAudit([
    "import test from 'node:test';",
    "import { value } from './calc.mjs';",
    "test('ok', () => { if (value !== 1) throw new Error('fail'); });",
  ].join('\n'), 'export const value = 1; const x = null; x.y;\n', {}, 'node --test --experimental-test-isolation=none --test-reporter=tap src/calc.test.mjs');
  expect(iso.res.status).toBe(1);
  expect(() => iso.audit.verify(1)).toThrow();

  // CRLF TAP output with an in-test TypeError must PASS.
  const crlf = runAudit([
    "import { value } from './calc.mjs';",
    "if (value !== 1) {",
    "  process.stdout.write([",
    "    'TAP version 13',",
    "    'not ok 1 - crlf type error',",
    "    '  ---',",
    "    \"  failureType: 'testCodeFailure'\",",
    "    \"  error: 'bad'\",",
    "    \"  code: 'ERR_TEST_FAILURE'\",",
    "    \"  name: 'TypeError'\",",
    "    '  stack: |-',",
    "    '    TestContext.<anonymous> (file:///app/calc.test.mjs:1:1)',",
    "    '  ...',",
    "    '',",
    "  ].join('\\r\\n'));",
    "  process.exit(1);",
    "}",
  ].join('\n'), 'export const value = 2;\n', {}, 'node src/calc.test.mjs');
  expect(crlf.res.status).toBe(1);
  expect(() => crlf.audit.verify(1)).not.toThrow();
}, 60000);

it('rejects runner CLI, shell, missing-entrypoint, zero-test, and reserved-exit failures', async () => {
  qualityFixture();
  const { mutationAudit } = await import('../src/grader/mutation-audit.js');
  const { spawnSync } = await import('node:child_process');
  write(source('seed/src/calc.mjs'), 'export const value = 1;\n');
  const runCase = (testCmd: string, files: Record<string, string> = {}) => {
    const work = path.join(root, 'runner-audit-' + Math.random().toString(36).slice(2));
    const cleanSeed = path.join(work, 'clean-seed');
    const seed = path.join(work, 'seed');
    const out = path.join(work, 'out');
    fs.mkdirSync(out, { recursive: true });
    fs.cpSync(source('seed'), cleanSeed, { recursive: true });
    for (const [rel, content] of Object.entries(files)) write(path.join(cleanSeed, rel), content);
    initRepoFromSeed(cleanSeed, seed);
    fs.rmSync(path.join(track, '.d2b-mutation-audit.mjs'), { force: true });
    const audit = mutationAudit(track, cleanSeed, out, testCmd, seed);
    const mutant = path.join(out, 'run');
    fs.cpSync(seed, mutant, { recursive: true });
    write(path.join(mutant, 'src/calc.mjs'), 'export const value = 2;\n');
    const res = spawnSync('/bin/sh', ['-c', audit.command], { cwd: mutant, encoding: 'utf8' });
    return { audit, res };
  };
  const emitAndExit = (text: string, code = 1) => ({
    'src/calc.test.mjs': `process.stderr.write(${JSON.stringify(text + '\n')});\nprocess.exit(${code});\n`,
  });

  // Real subprocess invocation failures (CLI usage, wrapped exit-1, shell, Python, missing test file).
  const realFailures = [
    ['node --test-isolation=none src/calc.test.mjs', { 'src/calc.test.mjs': '' }],
    ['node --test-isolation=none src/calc.test.mjs; exit 1', { 'src/calc.test.mjs': '' }],
    ['node --test src/nonexistent.test.mjs', {}],
    ['/bin/sh -c "if then"', {}],
    ['/bin/sh -c "echo \\${foo:}"', {}],
    ['python3 --bad-opt-xyz', {}],
    ['python3 -m', {}],
    ['python3 src/missing.py', {}],
    ['python3 -m nonexistent_module_xyz', {}],
    ['python3 -m unittest --bad-opt-xyz', {}],
  ] as const;
  for (const [cmd, files] of realFailures) {
    const { audit, res } = runCase(cmd, files);
    expect(res.status, cmd).toBeGreaterThan(0);
    expect(res.status, cmd).toBeLessThan(125);
    expect(() => audit.verify(1), cmd).toThrow();
  }

  // Synthetic multi-runner invocation / zero-test diagnostics exiting 1.
  const syntheticDiagnostics = [
    '/bin/sh: 1: Bad substitution',
    "zsh:1: parse error near `then'",
    'unknown option --bad-opt-xyz\nusage: python3 [option] ...',
    'ERROR: usage: pytest [options]',
    'INTERNALERROR> Traceback (most recent call last):',
    'collected 0 items',
    '=== no tests ran in 0.01s ===',
    'flag provided but not defined: -bogus\nUsage of /tmp/go-build123/pkg.test:',
    'go: go.mod file not found in current directory',
    'go notacmd: unknown command',
    "error: unexpected argument '--foo' found\nUsage: cargo test [OPTIONS]",
    'error: no such command: `notacmd`\nhelp: view all installed commands with `cargo --list`',
    'error: could not find `Cargo.toml` in `/app`',
    'CACError: Unknown option `--bogus`\nvitest/2.0.0',
    '● Unrecognized CLI Option(s): bogus',
    'No tests found, exiting with code 1',
    'No test files found, exiting with code 1',
    'npm error Missing script: "test"',
    'ERR_PNPM_NO_SCRIPT  Missing script: test',
    '\u2009ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND\u2009 No package.json was found',
  ];
  for (const diag of syntheticDiagnostics) {
    const { audit, res } = runCase('node src/calc.test.mjs', emitAndExit(diag, 1));
    expect(res.status, diag).toBe(1);
    expect(() => audit.verify(1), diag).toThrow();
  }

  // Reserved CLI exit code 64 (EX_USAGE) must BLOCK even without a diagnostic line.
  const exUsage = runCase('node src/calc.test.mjs', { 'src/calc.test.mjs': 'process.exit(64);\n' });
  expect(exUsage.res.status).toBe(64);
  expect(() => exUsage.audit.verify(1)).toThrow();

  // False-positive safety: quoted CLI text and unanchored diagnostic inside ERR_ASSERTION must PASS,
  // including when the YAML block contains a 0-space blank line.
  const quotedAssertion = runCase('node src/calc.test.mjs', {
    'src/calc.test.mjs': [
      'process.stdout.write([',
      "  'TAP version 13',",
      "  'not ok 1 - quotes cli text',",
      "  '  ---',",
      "  \"  failureType: 'testCodeFailure'\",",
      "  '  error: |-',",
      "  '    command not found',",
      "  '',",
      "  \"    node: bad option: --foo\",",
      "  \"  code: 'ERR_ASSERTION'\",",
      "  '  ...',",
      "  '',",
      "].join('\\n'));",
      'process.exit(1);',
    ].join('\n'),
  });
  expect(quotedAssertion.res.status).toBe(1);
  expect(() => quotedAssertion.audit.verify(1)).not.toThrow();

  // False-positive safety: "Could not find '...'" logged alongside real TAP output must PASS.
  const loggedNotFound = runCase('node --test --test-reporter=tap src/calc.test.mjs', {
    'src/calc.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { value } from './calc.mjs';",
      "test('logs lookup miss', () => {",
      "  console.log(\"Could not find 'user-1'\");",
      '  assert.equal(value, 1);',
      '});',
    ].join('\n'),
  });
  expect(loggedNotFound.res.status).toBe(1);
  expect(() => loggedNotFound.audit.verify(1)).not.toThrow();

  // False-positive safety: custom test script exiting 2 or Mocha-style failure count 9 must PASS,
  // and generic CLI-SUT errors without runner banners must PASS.
  // (Lines starting with bare `error:` are already rejected by the pre-existing Error: diagnostic rule.)
  const falsePositiveCases = [
    ['assertion mismatch: expected 1 got 2', 2],
    ['9 failing', 9],
    ['Unknown option: --my-sut-flag', 1],
    ['flag provided but not defined: -my-sut-flag', 1],
    ['CACError: Unknown option `--my-sut-flag`', 1],
  ] as const;
  for (const [msg, code] of falsePositiveCases) {
    const resCase = runCase('node src/calc.test.mjs', emitAndExit(msg, code));
    expect(resCase.res.status, msg).toBe(code);
    expect(() => resCase.audit.verify(1), msg).not.toThrow();
  }

  // TAP ERR_ASSERTION spoofing: non-assertion testCodeFailure quoting code: 'ERR_ASSERTION'
  // alongside an unanchored invalid marker (`command not found`) must NOT strip error: and must BLOCK.
  const spoofedAssertion = runCase('node src/calc.test.mjs', {
    'src/calc.test.mjs': [
      'process.stdout.write([',
      "  'TAP version 13',",
      "  'not ok 1 - spoofed assertion',",
      "  '  ---',",
      "  \"  failureType: 'testCodeFailure'\",",
      "  '  error: |-',",
      "  '    command not found',",
      "  \"    code: 'ERR_ASSERTION'\",",
      "  '  ...',",
      "  '',",
      "].join('\\n'));",
      'process.exit(1);',
    ].join('\n'),
  });
  expect(spoofedAssertion.res.status).toBe(1);
  expect(() => spoofedAssertion.audit.verify(1)).toThrow();

  // ReDoS guard: unclosed YAML block followed by many indented blank lines must finish immediately.
  const redosGuard = runCase('node src/calc.test.mjs', {
    'src/calc.test.mjs': [
      "process.stdout.write('  ---\\n' + '  \\n'.repeat(50) + 'assertion failed\\n');",
      'process.exit(1);',
    ].join('\n'),
  });
  expect(redosGuard.res.status).toBe(1);
  expect(() => redosGuard.audit.verify(1)).not.toThrow();
}, 60000);
