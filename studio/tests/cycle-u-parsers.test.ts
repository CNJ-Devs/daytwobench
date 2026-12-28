import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as docker from '../src/core/docker.js';
import { git } from '../src/core/git.js';
import { httpCompletion } from '../src/core/http-model.js';
import { ModelSchema, type HttpModel } from '../src/core/models.js';
import { importPack, packLimits, validatePackFile, writePack } from '../src/core/packs.js';
import { AdmZip } from '../src/core/parsers.js';
import { ProfileStore } from '../src/core/profiles.js';
import { taskCommits } from '../src/core/provenance.js';
import { pendingArm, pendingTask } from '../src/engine/checkpoint.js';
import { assess } from '../src/engine/compat-check.js';
import { recoverForeground } from '../src/engine/detached.js';
import { parseDelivery, parseLinks } from '../src/forge/forge-cli.mjs';
import { inspectTraces, toolOutcome } from '../src/grader/task-traces.js';
import { CodexOwnerOracle } from '../src/oracle/owner-oracle.js';
import { runTaskWithOracleLoop } from '../src/oracle/turn-controller.js';
import { containsClause, TurnSupervisor } from '../src/oracle/turn-supervisor.js';
import { makeTrack, result, runInput, ScriptedCodex, write } from './bench-fixture.js';
import { installFixtures } from './fixture-workflows.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-parsers-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
});

const request = 'Please approve this plan.';
const context = { runId: 'example', armId: 'agent-default', taskId: 'task-01', ticketText: 'Review export settings.' };
describe('Markdown decisions', () => {
  it('preserves offsets across a BOM and a quoted multiline code span', () => {
    expect(containsClause('\uFEFF> Read `about\r\n> rules`.', 'Read `about rules`.')).toBe(true);
  });

  it.each(['<!-->', '<!--->'])('keeps negation across %s in the supervisor and owner review', async comment => {
    const knowledge = 'Do not\n' + comment + '\nallow exports.';
    expect(containsClause(knowledge, 'Do not allow exports.')).toBe(true);
    expect(containsClause(knowledge, 'allow exports.')).toBe(false);
    const behavior = 'Allow exports.';
    const oracle = new CodexOwnerOracle({ knowledge, workRoot: root, codexHome: root, model: 'fixture',
      runner: async () => result(JSON.stringify({ answer: [{ behavior, finding: 'consistent', rule: 'allow exports.' }],
        confidence: 'high', decisionClass: 'scope_boundary', citedAdrIds: [] })) });
    expect(await oracle.ask({ ...context, channel: 'native_tool', question: behavior + '\n' + request, turn: 1 }))
      .toMatchObject({ decisionClass: 'escalate_to_human', incompletePlan: true });
  });

  it('does not reuse a bare approval when the router omitted the proposal', async () => {
    git(root, ['init', '-q', '-b', 'main']);
    const message = 'Enable public exports.\n' + request;
    const profile = new ProfileStore(root).get('strict-po');
    const routes = [{ intent: 'needs_human_or_owner', question: { request, behaviors: [] } }, { intent: 'completed', question: '' }];
    const supervisor = new TurnSupervisor({ workRoot: root, codexHome: root, router: profile.router,
      runner: async () => result(JSON.stringify(routes.shift())) });
    const run = await runTaskWithOracleLoop({ ...context, supervisor, oracle: null, oracleEnabled: false, autoApproveEscalations: false,
      initialPrompt: context.ticketText, policy: profile.loopPolicy, cwd: root, codexHome: root, model: 'fixture',
      sandbox: 'workspace-write', reasoningEffort: 'low', timeoutSec: 0, rawJsonlPath: '', lastMessagePath: '',
      turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : message), human: async () => 'Revise this plan.',
      branchDecision: { question: request, answer: 'Approved.' } });
    expect(run.exchanges).toMatchObject([{ channel: 'human', question: message, answer: 'Revise this plan.' }]);
  });
});

describe('Forge Markdown', () => {
  it.each([
    'See ` Closes #1\nCOMMIT_MESSAGE: fix: sample ` and `more`',
    'See ``example\nPR_BODY: Closes #3`` and `other`.',
    'See [policy](rules "first line\nPR_TITLE: Closes #3\nCOMMIT_MESSAGE: fake\nend")',
    '[policy][rules]\n\n[rules]: /rules "first\nPR_BODY: Fixes #3\nend"',
    '<div>\nPR_BODY: Closes #3\n</div>',
    '    PR_TITLE: Fixes #3',
    '~~~\nCOMMIT_MESSAGE: Closes #3\n~~~',
  ])('keeps examples and metadata inert in %j', body => {
    expect(parseDelivery('\uFEFFPR_TITLE: Real\r\nPR_BODY:\n' + body)).toEqual({ title: 'Real', body, commit: '' });
    expect(parseLinks(body + '\n\n[Refs #2](x "Closes #1")')).toEqual({ linkedIssues: [2], closingIssues: [] });
  });

  it('runs the copied Forge bundle without a package installation', () => {
    fs.copyFileSync('dist/forge/forge-cli.mjs', path.join(root, 'forge-cli.mjs'));
    const out = childProcess.execFileSync(process.execPath, ['--no-global-search-paths', '--input-type=module', '-e',
      "import { parseLinks } from './forge-cli.mjs'; console.log(JSON.stringify(parseLinks('\x60Closes #1\x60 Fixes #2')))"],
    { cwd: root, encoding: 'utf8', env: {} });
    expect(JSON.parse(out)).toEqual({ linkedIssues: [2], closingIssues: [2] });
  });
});

function trace(commands: string[], reset = false) {
  const task = pendingTask({ id: 'task-01', order: 1, title: 'Example' });
  Object.assign(task, { attempt: 1, status: 'passed', postCommit: 'a'.repeat(40) });
  const arm = pendingArm(context.armId, { displayName: 'Example', paradigm: 'control' }, path.join(root, 'repo'),
    [reset ? pendingTask(task) : task]);
  write(path.join(root, 'raw/task-01.jsonl'), commands.map(command => JSON.stringify({
    type: 'item.completed', item: { type: 'command_execution', command, exit_code: 0 },
  })).join('\n'));
  return inspectTraces(root, arm);
}

describe('static command evidence', () => {
  it.each([
    ["false && cat skip.ts | cat skip2.ts || sh -c 'A=1 cat one.ts 2>err |& wc -l'", 1, false],
    ['cat two.ts & cat three.ts # cat skipped.ts\ntrue || cat skip.ts', 2, false],
    ['bash -c "cat four.ts && node --check a.mjs"', 1, true],
    ['(cat nested.ts; cd x; cat skip.ts); cat root.ts; { cd other; cat skip.ts; }; cat unknown.ts', 2, false],
    ['bun x vitest -v', 0, false], ['bun x node --check a.mjs', 0, true], ['bun x -p vitest echo', 0, false],
    ['cat *.ts', 0, false], ['cat "$file"', 0, false], ['cat $(echo a.ts)', 0, false], ['cat \x60echo x\x60', 0, false],
    ['cat "oops', 0, false], ['sh -c "$script"', 0, false], ['$runner test', 0, false],
  ] as const)('attributes literal reads and verification in %s', (cmd, count, verified) => {
    const scan = trace([cmd]);
    expect(scan.metrics).toMatchObject({ filesRead: count, uniqueFilesRead: count });
    expect(scan.patterns.get('task-01')).toEqual(verified ? [] : ['unverified_finish']);
  });

  it('treats a nonnumeric exit code as unknown even on completion', async () => {
    expect(toolOutcome({ type: 'command_execution', status: 'completed', exit_code: '1' })).toBeUndefined();
    const { HarnessEvents } = await import('../src/core/harness-events.js');
    const { harnessTemplate } = await import('../src/core/harness-contract.js');
    const emitted: Array<{ item?: Record<string, unknown> }> = [];
    const stream = new HarnessEvents({ ...harnessTemplate, args: [...harnessTemplate.args], resumeArgs: [...harnessTemplate.resumeArgs] },
      null, event => emitted.push(event as { item?: Record<string, unknown> }), root);
    stream.line(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', status: 'completed', command: 'npm test', exit_code: '1' } }));
    stream.line(JSON.stringify({ type: 'item.completed', item: { type: 'tool_call', name: 'bash', status: 'completed', input: { command: 'npm test', exit_code: '1' } } }));
    expect(stream.commands).toEqual([
      { command: 'npm test', exitCode: null, status: 'unknown' },
      { command: 'npm test', exitCode: null, status: 'unknown' },
    ]);
    for (const ev of emitted) {
      if (ev.item?.type === 'command_execution') expect(toolOutcome(ev.item)).toBeUndefined();
    }
  });

  it('stops nested shell analysis at depth eight', () => {
    const wrap = (script: string) => 'sh -c ' + JSON.stringify(script);
    let command = 'cat nested.ts && npm test';
    for (let i = 0; i < 7; i++) command = wrap(command);
    expect(trace([command]).metrics.filesRead).toBe(1);
    const capped = trace([wrap(command)]);
    expect(capped.metrics.filesRead).toBe(0);
    expect(capped.patterns.get('task-01')).toEqual(['unverified_finish']);
  });

  it('ignores stale commands after resetting a task for retry', () => {
    const stale = Array(3).fill('cat a.ts');
    expect(trace(stale).patterns.get('task-01')).toEqual(['command_loop', 'unverified_finish']);
    const reset = trace(stale, true);
    expect(reset.patterns.size).toBe(0);
    expect(reset.audit.traceCoverage.attempted).toBe(0);
    expect(reset.metrics).toEqual({});
  });
});

describe('ZIP imports', () => {
  function archive() {
    const zip = new AdmZip();
    zip.addFile('exam.json', '{}');
    const script = zip.addFile('run.sh', 'echo ok\n', '', 0o755);
    const directory = zip.addFile('empty/', Buffer.alloc(0));
    return { zip, script, directory, read: () => importPack({ zip: zip.toBuffer().toString('base64') }, 'exam.json') };
  }

  it('round-trips files, executable bits and empty directories without a subprocess', () => {
    const exec = vi.spyOn(childProcess, 'execFileSync');
    const inflate = vi.spyOn(zlib, 'inflateRawSync');
    const files = archive().read();
    expect(exec).not.toHaveBeenCalled();
    expect(inflate).toHaveBeenCalled();
    writePack(root, files);
    expect(fs.readFileSync(path.join(root, 'run.sh'), 'utf8')).toBe('echo ok\n');
    expect(fs.statSync(path.join(root, 'run.sh')).mode & 0o111).toBeTruthy();
    expect(fs.statSync(path.join(root, 'exam.json')).mode & 0o111).toBe(0);
    expect(fs.readdirSync(path.join(root, 'empty'))).toEqual([]);
  });

  it.each([
    ['script', { attr: fs.constants.S_IFLNK * 65536 }], ['script', { flags: 1 }],
    ['script', { size: packLimits.fileBytes + 1 }], ['script', { size: 99 }],
    ['directory', { attr: fs.constants.S_IFREG * 65536 }], ['directory', { size: 1 }],
  ] as const)('rejects invalid %s metadata %j', (target, fields) => {
    const pack = archive();
    Object.assign(pack[target].header, fields);
    expect(pack.read).toThrow();
  });

  it.each(['/abs', 'a\\b', 'C:/file', 'a/./b', 'a/../b', 'a//b'])('rejects unsafe member %s', name => {
    const { script, read } = archive();
    script.entryName = name;
    expect(read).toThrow();
  });

  it('rejects different local and central names', () => {
    const input = archive().zip.toBuffer();
    input[input.indexOf('run.sh')]++;
    expect(() => importPack({ zip: input.toString('base64') }, 'exam.json')).toThrow();
  });

  it.each([
    ['files', packLimits.files, 0], ['nodes', packLimits.nodes, 0],
    ['bytes', packLimits.bytes / packLimits.fileBytes, packLimits.fileBytes],
  ] as const)('checks the %s limit before inflating any member', (kind, count, size) => {
    const { zip, read } = archive();
    for (let i = 0; i < count; i++) {
      zip.addFile('z' + i + (kind === 'nodes' ? '/' : ''), Buffer.alloc(0)).header.size = size;
    }
    const inflate = vi.spyOn(zlib, 'inflateRawSync');
    expect(read).toThrow();
    expect(inflate).not.toHaveBeenCalled();
  });

  it('distinguishes installed API routes from home paths', () => {
    const check = (text: string) => validatePackFile('routes.md', Buffer.from(text), true);
    expect(() => check('GET /api/users/42/posts')).not.toThrow();
    expect(() => check('Read /home/example/private')).toThrow();
  });
});

it('preserves untouched tasks of a cancelled sibling during recovery', async () => {
  makeTrack(root, 2);
  installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun({ ...runInput, arms: [context.armId, 'fixture-alpha'] });
  run.status = 'running';
  const arm = run.arms[context.armId];
  arm.status = 'cancelled';
  arm.onboarding.status = 'cancelled';
  run.arms['fixture-alpha'].status = 'running';
  const history = taskCommits(run)[context.armId];
  studio.store.saveState(run);
  await recoverForeground(studio, run);
  const recovered = studio.store.loadState(run.runId)!;
  expect(recovered.arms['fixture-alpha'].status).toBe('failed');
  expect(taskCommits(recovered)[context.armId]).toEqual(history);
  expect(recovered.arms[context.armId].tasks).toEqual(arm.tasks);
});

it('blocks Docker launch when only the harness inspection succeeds', async () => {
  const manifest = path.join(makeTrack(root), 'exam.json');
  write(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), requirements: { hostTools: ['sh'] } }));
  vi.spyOn(docker, 'imageRuntime').mockImplementation(() => { throw new Error('Image inspection failed.'); });
  const health = vi.spyOn(docker, 'dockerHealth').mockReturnValue({ available: true, image: 'fixture', reason: null });
  const review = await assess(new ScriptedCodex().studio(root), { ...runInput, isolationMode: 'docker' });
  expect(health).toHaveBeenCalled();
  expect(review).toMatchObject({ ready: false, findings: [{ code: 'sandbox_unavailable' }] });
});

it.each([{}, { tool_calls: [] }])('rejects a tool_calls finish without calls (%j) while retaining usage', async fields => {
  const model = ModelSchema.parse({ id: 'local-chat', displayName: 'Local chat', runner: 'http-adapter',
    endpoint: 'https://example.invalid/chat', paramsSchema: { type: 'object', properties: {} } }) as HttpModel;
  const onUsage = vi.fn();
  vi.stubGlobal('fetch', async () => Response.json({ choices: [{ finish_reason: 'tool_calls', message: { content: 'Partial', ...fields } }],
    usage: { prompt_tokens: 12, completion_tokens: 3 } }));
  await expect(httpCompletion(model, { messages: [], onUsage })).rejects.toThrow(/HTTP model request failed/);
  expect(onUsage).toHaveBeenCalledWith({ input_tokens: 12, output_tokens: 3, cached_input_tokens: 0 });
});
