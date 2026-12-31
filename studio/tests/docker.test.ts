import { bridgeConnection } from '../src/core/http-model.js';
import { checkHarness } from '../src/core/harness-registry.js';
import { ModelSchema } from '../src/core/models.js';
import { manifest, modelRecord } from './harness-fixtures.js';
import { protocolRoutes, protocols } from '../src/core/harness-contract.js';
import { cliChoices } from '../src/core/model-contract.js';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCodexTurn } from '../src/core/codex-runner.js';
import { runModelRunner } from '../src/core/model-runner.js';
import { runTrackOffline } from '../src/core/offline.js';
import { readVerdict } from '../src/core/bundle.js';
import * as offline from '../src/grader/docker-offline.js';
import type { TurnOptions } from '../src/core/harness.js';
import { dockerHealth, imageCatalog, imageRuntime, runDockerTurn } from '../src/core/docker.js';
import { dockerAccess, dockerProvider, ModelBridge } from '../src/core/docker-provider.js';
import { codexArgs, listener } from '../docker/bridge.mjs';
import { planSuite } from '../src/engine/suite.js';
import { installCatalogFixture } from './fixture-catalog.js';
import { makeTrack, runInput, ScriptedCodex, trackId } from './bench-fixture.js';

const digest = 'sha256:' + 'a'.repeat(64);
const fakeDocker = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
const mode = fs.readFileSync(path.join(dir, 'mode'), 'utf8');
const args = process.argv.slice(2);
const log = entry => fs.appendFileSync(path.join(dir, 'log'), JSON.stringify(entry) + '\\n');
log({ args, env: process.env });
if (mode.startsWith('verify-') && args[0] === 'rm') process.exit(1);
if (mode.startsWith('verify-') && args[0] === 'ps') {
  if (mode === 'verify-live') console.log('daytwobench-verify-leftover');
  process.exit(0);
}
if (args[0] === 'info') {
  if (mode === 'offline') { console.error('private-daemon-info'); process.exit(1); }
  console.log('linux/x86_64');
} else if (args[0] === 'image') {
  if (mode === 'missing') process.exit(1);
  if (mode === 'multi') {
    console.log('linux/amd64 1 sha256:' + 'a'.repeat(64) + ' codex=1.2.3,fixture=1.2.4');
    process.exit(0);
  }
  const platform = mode === 'wrong' ? 'linux/arm64' : 'linux/amd64';
  const bridge = mode === 'incompatible' ? 99 : mode === 'unversioned' ? '' : 1;
  const tools = mode === 'no-label' ? '' : mode.includes('=') ? ' ' + mode : ' codex=1.2.3';
  console.log(platform + ' ' + bridge + ' ${digest}' + tools);
} else if (args[0] === 'run') {
  const emit = frame => console.log(JSON.stringify(frame));
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const frame = JSON.parse(line);
    log({ frame });
    if (frame.type === 'init') {
      console.error('private-daemon-info');
      if (mode === 'broken' || mode === 'cleanup-error') { console.log('private-invalid-frame'); return; }
      emit({type:'stdout',line:'{"type":"thread.started","thread_id":"abc"}'});
      if (mode === 'protocol') {
        emit({ type:'stdout', line:JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'profile fixture-private'}}) });
        emit({ type:'stdout', line:JSON.stringify({type:'turn.completed',usage:{input_tokens:4096}}) });
      }
      if (mode === 'scalars') emit({type:'stdout',line:JSON.stringify({usage:{input_tokens:4096},ok:true,more:null,text:'4096 true null'})});
      if (mode === 'declined') for (const status of ['declined','failed','completed']) {
        for (const item of [{type:'command_execution', command:status}, {type:'file_change',changes:[{path:status}]}])
          emit({type:'stdout', line:JSON.stringify({type:'item.completed',item:{...item,status}})});
      }
      if (mode === 'hang') return;
      if (frame.ephemeral) emit({ type: 'stdout', line: '{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}' });
      if (mode === 'empty-next') {
        for (const event of [{ type: 'item.completed', item: { type: 'agent_message', text: 'Previous' } },
          { type: 'turn.completed' }, { type: 'turn.started' }]) emit({ type: 'stdout', line: JSON.stringify(event) });
      }
      if (mode === 'overflow') {
        emit({ type: 'stdout', line: 'x'.repeat(8_388_609) });
        return;
      }
      if (mode === 'model') {
        emit({type:'request',id:1,method:'POST',path:'/responses',body:JSON.stringify({model:frame.model,input:'example'})});
        return;
      }
      emit({type:'stderr',line:'safe progress'});
    } else if (frame.type === 'error') {
      process.exitCode = 1;
      process.stdin.destroy();
      return;
    } else if (frame.type !== 'end') return;
    emit({type:'stdout',line:'{"type":"turn.completed"}'});
    process.stdout.write('', () => process.exit(0));
  });
} else if (args[0] !== 'rm' || mode === 'cleanup-error') process.exit(2);
`;

let root: string;
let armDir: string;
let opts: TurnOptions;
let extra: string | undefined;
const mode = (value: string) => fs.writeFileSync(path.join(root, 'mode'), value);
const readLog = () => fs.readFileSync(path.join(root, 'log'), 'utf8');
const entries = () => readLog().trim().split('\n').map(line => JSON.parse(line));
const commands = (): string[][] => entries().filter(e => e.args).map(e => e.args);
const run = (out = vi.fn(), err = vi.fn()) => runDockerTurn(opts, { studioRoot: root, armDir }, out, err);
const config = (text: string) => fs.writeFileSync(path.join(opts.codexHome, 'config.toml'), text);
const api = vi.fn();

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-docker-test-'));
  armDir = path.join(root, 'run', 'arms', 'control');
  const cwd = path.join(armDir, 'repo');
  const codexHome = path.join(root, 'run', '.codex-home');
  for (const p of [codexHome, path.join(cwd, '.git'), path.join(armDir, 'forge', 'state')]) {
    fs.mkdirSync(p, { recursive: true });
  }
  fs.writeFileSync(path.join(armDir, 'forge', 'forge-cli.mjs'), '// fake');
  fs.writeFileSync(path.join(root, 'docker'), fakeDocker, { mode: 0o700 });
  mode('ok');
  // The fake is the only Docker executable reachable by this test.
  vi.stubEnv('PATH', root);
  vi.stubEnv('DOCKER_HOST', undefined);
  vi.stubEnv('DAYTWOBENCH_DOCKER_IMAGE', undefined);
  vi.stubEnv('DAYTWOBENCH_DOCKER_API_BASE', 'https://operator.invalid/v1/');
  vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', 'operator-secret');
  vi.stubEnv('OPENAI_API_KEY', 'host-secret');
  vi.stubGlobal('fetch', api.mockReset().mockRejectedValue(new Error('unexpected request')));
  opts = {
    codexHome, cwd, prompt: 'private prompt', model: 'test-model', reasoningEffort: 'high',
    sandbox: 'workspace-write', timeoutSec: 5, addDirs: ['/untrusted'],
    env: { OPENAI_API_KEY: 'extra-secret', PATH: '/untrusted' },
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
  if (extra) fs.rmSync(extra, { recursive: true, force: true });
  extra = undefined;
});

describe('Docker turn boundary', () => {
  it.each([undefined, 'local-tools:latest'])('inspects one shared image and checks every registered CLI (%s)', async override => {
    mode('multi');
    vi.stubEnv('DAYTWOBENCH_DOCKER_IMAGE', override);
    const image = override ?? 'daytwobench-studio:0.1.0';
    const catalog = await imageCatalog(['codex', 'fixture', 'codex', 'absent']);
    expect(catalog.get('codex')).toEqual({ dockerReady: true, dockerVersion: '1.2.3' });
    expect(catalog.get('fixture')).toEqual({ dockerReady: true, dockerVersion: '1.2.4' });
    expect(catalog.get('absent')).toMatchObject({ dockerReady: false, dockerReason: expect.stringContaining(image) });
    expect(commands().map(args => args[0])).toEqual(['info', 'image']);
    expect(imageRuntime('fixture')).toEqual({ id: digest, bridge: 1, version: '1.2.4' });
    expect(commands()[1].join(' ')).toContain('"io.daytwobench.bridge"');
    expect(commands().filter(args => args[0] === 'image').map(args => args.at(-1))).toEqual([image, image]);
  });

  it('observes one Docker image per matrix and checks again before launch or another plan', async () => {
    // Keep the local Docker stub on PATH while supplying the test model catalog.
    const restore = installCatalogFixture({ realDocker: true });
    try {
      makeTrack(root);
      const studio = new ScriptedCodex().studio(root);
      const input = { trackIds: [trackId], arms: runInput.arms, isolationMode: 'docker', dryRun: true,
        modelIds: ['gpt-6.3-astra', 'small-fixture'], profileIds: ['strict-po', 'busy-founder'] };
      const first = await planSuite(studio, input);
      expect(first.eligibleRuns).toBe(4);
      mode('missing');
      expect(() => studio.createRun({ ...runInput, isolationMode: 'docker' })).toThrow(/image/);
      const second = await planSuite(studio, input);
      expect(second.eligibleRuns).toBe(0);
      expect(second.matrix.every(cell => cell.findings.some(f => f.code === 'sandbox_unavailable'))).toBe(true);
      const finding = second.matrix[0].findings.find(f => f.code === 'sandbox_unavailable');
      expect(finding?.diagnostic).toMatchObject({ code: 'docker_image', params: { image: 'daytwobench-studio:0.1.0' } });
      expect(second.matrix[0].findings[0]).not.toBe(second.matrix[1].findings[0]);
      expect(commands().map(args => args[0])).toEqual(['info', 'image', 'info', 'image', 'info', 'image']);
      expect(studio.store.listRuns()).toEqual([]);
    } finally { restore(); }
  });

  it('rejects nonlocal tags before contacting the daemon and skips empty catalogs', async () => {
    vi.stubEnv('DAYTWOBENCH_DOCKER_IMAGE', 'registry.invalid/remote:latest');
    expect(await imageCatalog([])).toEqual(new Map());
    expect((await imageCatalog(['fixture'])).get('fixture')).toMatchObject({ dockerReady: false });
    expect(() => imageRuntime()).toThrow(/local Studio/);
    expect(dockerHealth()).toMatchObject({ available: false, code: 'error.invalidImage' });
    expect(JSON.stringify(dockerHealth())).not.toContain('registry.invalid');
    expect(fs.existsSync(path.join(root, 'log'))).toBe(false);
  });

  it.each(['offline', 'missing', 'wrong', 'incompatible', 'unversioned', 'no-label'])('fails closed for %s without a pull or host fallback', async state => {
    mode(state);
    const health = dockerHealth();
    expect(health.available).toBe(false);
    expect(health.code).toBe(state === 'offline' ? 'docker_daemon' : 'docker_image');
    expect(health.params).toEqual({ image: 'daytwobench-studio:0.1.0', program: 'codex' });
    expect(health.reason).toMatch(state === 'offline' ? /daemon/ : /daytwobench-studio:0\.1\.0/);
    expect(health.reason).not.toMatch(/private/);
    expect(() => offline.dockerVerifier()).toThrow();
    await expect(run()).rejects.toThrow(health.reason!);
    expect(commands().every(a => a[0] === 'info' || (a[0] === 'image' && a[1] === 'inspect'))).toBe(true);
    expect(api).not.toHaveBeenCalled();
  });

  it('mounts only the intended paths and streams JSONL with a persistent, separate resume home', async () => {
    const oldArm = armDir;
    armDir = path.join(root, 'run', 'arms', 'fixture-cli');
    fs.renameSync(oldArm, armDir);
    opts.cwd = path.join(armDir, 'repo');
    const bin = path.join(root, 'tools', 'fixture-cli', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    opts.env!.PATH = bin + ':/untrusted';
    opts.env!.TOOL_INPUT_BIN = bin;
    fs.writeFileSync(path.join(opts.codexHome, 'auth.json'), 'private-host-auth');
    expect(dockerHealth()).toEqual({ available: true, reason: null, image: 'daytwobench-studio:0.1.0' });
    const out = vi.fn(), err = vi.fn();
    const result = await run(out, err);
    expect(result).toMatchObject({ exitCode: 0, stdout: '', stderr: '', timedOut: false, cancelled: false });
    expect(out.mock.calls.map(([line]) => JSON.parse(line).type)).toEqual(['thread.started', 'turn.completed']);
    expect(err.mock.calls).toEqual([['safe progress']]);
    const args = commands().find(a => a[0] === 'run')!;
    const arg = (key: string) => args[args.indexOf(key) + 1];
    expect(args).toEqual(expect.arrayContaining(['--rm', '--read-only', '--tmpfs', digest]));
    expect(arg('--user')).toMatch(/^[1-9]\d*:[1-9]\d*$/);
    expect(arg('--network')).toBe('none');
    expect(arg('--pull')).toBe('never');
    expect(arg('--security-opt')).toBe('no-new-privileges');
    expect(arg('--cap-drop')).toBe('ALL');
    expect(args.join(' ')).not.toMatch(/--publish|--privileged|docker\.sock|--add-host|private prompt|danger-full-access/);
    const home = path.join(armDir, '.codex-home');
    const expected = [
      [opts.cwd, false], [opts.cwd + '/.git', true], [armDir + '/forge', true],
      [armDir + '/forge/state', false], [home, false],
    ].map(([dir, ro]) => 'type=bind,src=' + dir + ',dst=' + dir + (ro ? ',readonly' : ''));
    expect(args.filter(a => a.startsWith('type=bind'))).toEqual(expected);
    expect(args).toContain('CODEX_HOME=' + home);
    expect(args.join(' ')).not.toContain(bin);
    expect(args).toContain('PATH=/usr/local/bin:/usr/bin:/bin');
    fs.mkdirSync(path.join(home, 'sessions'));
    opts.resumeThreadId = 'abc';
    expect((await run()).exitCode).toBe(0);
    expect(commands().filter(a => a[0] === 'run').every(a => a.includes('CODEX_HOME=' + home))).toBe(true);
    expect(entries().filter(e => e.frame).at(-1).frame).toMatchObject({ resume: 'abc', prompt: opts.prompt });
    expect(readLog()).not.toMatch(/operator-secret|host-secret|extra-secret|private-host-auth|operator\.invalid|untrusted/);
    expect(readLog()).not.toContain(opts.codexHome);
    expect(fs.readdirSync(home)).toEqual(['sessions']);
  });

  it.each(['agent-default', 'fixture-beta', 'fixture-gamma', 'fixture-alpha'])('does not expose unrelated host tools to %s', async arm => {
    const moved = path.join(root, 'run', 'arms', arm);
    fs.renameSync(armDir, moved);
    armDir = moved;
    opts.cwd = path.join(armDir, 'repo');
    const bin = path.join(root, 'tools', 'fixture-cli', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    opts.env!.PATH = bin;
    expect((await run()).exitCode).toBe(0);
    expect(commands().find(a => a[0] === 'run')!.join(' ')).not.toContain('/tools/fixture-cli');
  });

  it('fails closed when neither forced removal nor a daemon check confirms termination', async () => {
    mode('cleanup-error');
    await expect(run()).rejects.toThrow(/could not confirm removal/);
    expect(commands().at(-1)?.[0]).toBe('ps');
  });

  it.each(['codex=,claude=1.0.40,opencode=', 'agent++=1.2.3'])('selects a versioned offline program from %s', tools => {
    mode(tools);
    expect(offline.dockerVerifier()).toBeTypeOf('function');
    expect(() => imageRuntime('codex')).toThrow();
    expect(imageRuntime(tools.startsWith('agent') ? 'agent++' : 'claude').id).toBe(digest);
    for (const invalid of ['codex=,claude=', 'agent++=bad', '=1.0.2', 'cli=1.2.3=invalid']) {
      mode(invalid);
      expect(() => offline.dockerVerifier(), invalid).toThrow();
    }
  });

  it('labels offline verification containers and rejects a changed image pin', () => {
    const request = { cmd: process.execPath, args: ['-e', '0'], cwd: root, timeoutMs: 1000 };
    const args = offline.buildOfflineArgs(request, 'example', digest, 'run-123');
    expect.soft(args.slice(args.indexOf('--label'), args.indexOf('--label') + 2)).toEqual(['--label', 'io.daytwobench.run=run-123']);
    expect.soft(() => offline.buildOfflineArgs(request, 'example', digest, '../invalid')).toThrow();
    expect(offline.dockerVerifier({ image: digest })).toBeTypeOf('function');
    expect(() => offline.dockerVerifier({ image: 'sha256:' + 'b'.repeat(64) })).toThrow(/image changed/i);
    expect(commands().some(a => a[0] === 'run')).toBe(false);
  });

  it('routes Forge checks and live grading through Docker with separate fault scratch space', async () => {
    vi.stubEnv('PATH', [root, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter));
    const restore = installCatalogFixture({ realDocker: true });
    const calls: Parameters<typeof runTrackOffline>[0][] = [];
    const verifier = vi.spyOn(offline, 'dockerVerifier').mockReturnValue(async request => {
      calls.push(request);
      return runTrackOffline(request);
    });
    try {
      const track = makeTrack(root);
      const file = path.join(track, 'exam.json');
      const exam = JSON.parse(fs.readFileSync(file, 'utf8'));
      exam.verifyCommands = ['touch scratch', 'test ! -e scratch && node --check ledger.mjs'];
      fs.writeFileSync(file, JSON.stringify(exam));
      const studio = new ScriptedCodex().studio(root);
      const run = studio.createRun({ ...runInput, isolationMode: 'docker' });
      const state = await studio.executeRun(run.runId);
      expect(state.status, state.error ?? '').toBe('completed');
      expect(readVerdict(root, run.runId).report.arms['agent-default'].delivery.firstTryPassed).toBe(1);
      const checks = calls.filter(c => c.cmd === '/bin/sh');
      expect(checks.map(c => path.basename(c.cwd))).toEqual(['repo-0', 'repo-1']);
      for (const check of checks) {
        expect(check.read).toEqual([path.join(check.cwd, '.git')]);
        expect(check.write).toEqual([check.cwd]);
      }
      const grading = calls.filter(c => c.stdin).map(c => JSON.parse(c.stdin!));
      expect(grading.map(g => g.method)).toEqual(['runTaskAssertions', 'runTaskAssertions', 'runFaultInjection']);
      expect(path.basename(grading[1].context.repoDir)).toBe('inventory-task-01');
      expect(grading[1].context.repoDir).not.toBe(grading[0].context.repoDir);
      const { repoDir, workRoot } = grading[2].context;
      expect(path.dirname(repoDir)).toBe(path.dirname(workRoot));
      expect(repoDir).not.toBe(workRoot);
      expect(verifier).toHaveBeenCalledTimes(2);
      for (const [pin] of verifier.mock.calls) expect(pin?.runId).toBe(run.runId);
      const outputs = grading.map(g => path.dirname(g.outputFile));
      expect(new Set(outputs).size).toBe(grading.length);
      expect(calls.find(c => c.cwd === repoDir)?.write).toEqual([workRoot, outputs[2]]);
      for (const dir of outputs) expect(fs.existsSync(dir)).toBe(false);
      for (const dir of [...calls.map(c => c.cwd), workRoot]) expect(fs.existsSync(dir)).toBe(false);
      expect(api).not.toHaveBeenCalled();
    } finally { verifier.mockRestore(); restore(); }
  });

  it('pins the default Docker handoff answer to a read-only checkout with an inline schema', async () => {
    const restore = installCatalogFixture({ realDocker: true });
    const studio = new ScriptedCodex().studio(root);
    let state;
    try {
      makeTrack(root);
      state = studio.createRun({ ...runInput, isolationMode: 'docker', handoffQaEnabled: true });
    } finally { restore(); }
    state.harnessRuntimeDigest = digest.slice(7);
    const dir = studio.store.runDir(state.runId);
    const arm = path.join(dir, 'arms/agent-default');
    const qa = path.join(dir, 'd2b-grade-test/qa-00000000-0000-0000-0000-000000000000');
    const cwd = path.join(qa, 'repo');
    const outputSchemaPath = path.join(qa, 'meta/answer.schema.json');
    for (const folder of [arm, cwd, path.dirname(outputSchemaPath)]) fs.mkdirSync(folder, { recursive: true });
    const schema = { type: 'object', required: ['answers'] };
    fs.writeFileSync(outputSchemaPath, JSON.stringify(schema, null, 2));
    const invoke = vi.fn(runCodexTurn);
    const answer = runModelRunner(state, dir, invoke, true, 'agent-default');
    const input = { ...opts, model: state.config.model, cwd, ephemeral: true, sandbox: 'read-only' as const, outputSchemaPath };
    await expect(answer({ ...input, ephemeral: false })).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    // The catalog stub is gone and PATH contains only the Docker executable.
    expect((await answer(input)).ok).toBe(true);
    expect(invoke.mock.calls[0][0].docker).toEqual({ studioRoot: root, armDir: arm, runtimeDigest: state.harnessRuntimeDigest });
    const args = commands().find(a => a[0] === 'run')!;
    expect(args).toEqual(expect.arrayContaining([digest, 'CODEX_HOME=/tmp/d2b-codex-home', 'PATH=/usr/local/bin:/usr/bin:/bin']));
    const [uid, gid] = args[args.indexOf('--user') + 1].split(':');
    expect(args).toContain('/tmp/d2b-codex-home:rw,nosuid,nodev,mode=0700,uid=' + uid + ',gid=' + gid + ',size=64m');
    expect(args.filter(arg => arg.startsWith('type=bind'))).toEqual(['type=bind,src=' + cwd + ',dst=' + cwd + ',readonly']);
    expect(entries().find(e => e.frame?.type === 'init').frame.prompt)
      .toBe(input.prompt + '\n\nReturn one JSON object conforming to this schema:\n' + JSON.stringify(schema));
    expect(readLog()).not.toContain(outputSchemaPath);
    expect(api).not.toHaveBeenCalled();
  });

  it('never mounts a writable task checkout for a read-only or unsupported turn', async () => {
    opts.sandbox = 'read-only';
    await expect(run()).rejects.toThrow(/mount/);
    opts.ephemeral = true;
    await expect(run()).rejects.toThrow(/mount/);
    opts.sandbox = 'danger-full-access';
    await expect(run()).rejects.toThrow(/mount/);
    expect(commands().some(args => args[0] === 'run')).toBe(false);
    expect(api).not.toHaveBeenCalled();
  });

  it('uses only the disposable Forge during rework and rejects a changed pin', async () => {
    opts.cwd = path.join(root, 'run', 'd2b-grade-123', 'rw-control-task-r1');
    fs.mkdirSync(path.join(opts.cwd, '.git'), { recursive: true });
    extra = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'd2b-rework-'));
    const cli = path.join(extra, 'forge-cli.mjs');
    const pin = path.join(extra, 'rework-pin.json');
    const store = path.join(extra, 'issues.json');
    fs.writeFileSync(cli, '// fake');
    fs.writeFileSync(pin, JSON.stringify({ mode: 'rework', allowedStore: store }));
    opts.env = { FORGE_CLI: cli, FORGE_STORE_PATH: store, ISSUE_STORE_PATH: store };
    expect((await run()).exitCode).toBe(0);
    const args = commands().find(a => a[0] === 'run')!;
    for (const file of [cli, pin]) expect(args).toContain('type=bind,src=' + file + ',dst=' + file + ',readonly');
    expect(args).toContain('type=bind,src=' + extra + ',dst=' + extra);
    expect(args.join(' ')).not.toContain(armDir + '/forge');
    expect.soft(args).toContain('CODEX_HOME=' + extra + '/.codex-home');
    expect.soft(args.join(' ')).not.toContain(armDir + '/.codex-home');
    mode('codex=1.2.3,fixture-agent=7.1.2');
    const record = checkHarness({ ...manifest, protocol: 'offline', providerEnv: undefined, args: ['--offline', '--model', '{{model}}'] });
    const model = ModelSchema.parse(modelRecord(opts.model, 'offline', ''));
    if (model.runner !== 'harness') throw new Error('Expected a harness model.');
    const turn = await runDockerTurn(opts, { studioRoot: root, armDir }, vi.fn(), vi.fn(), { record, model });
    expect(turn.exitCode).toBe(0);
    const external = commands().filter(a => a[0] === 'run').at(-1)!;
    expect.soft(external).toContain('DAYTWOBENCH_AGENT_HOME=' + extra + '/.harness-home');
    expect.soft(external.join(' ')).not.toContain(armDir + '/.harness-home');
    fs.writeFileSync(pin, JSON.stringify({ mode: 'live', allowedStore: store }));
    await expect(run()).rejects.toThrow(/Forge mount/);
    fs.writeFileSync(pin, JSON.stringify({ mode: 'rework', allowedStore: store, extra: true }));
    await expect(run()).rejects.toThrow(/Forge mount/);
    fs.writeFileSync(pin, JSON.stringify({ mode: 'rework', allowedStore: '/other' }));
    await expect(run()).rejects.toThrow(/Forge mount/);
  });

  it('rejects linked mounts and credentials in the per-arm home', async () => {
    const home = path.join(armDir, '.codex-home');
    fs.symlinkSync(opts.codexHome, home);
    await expect(run()).rejects.toThrow(/mount/);
    fs.unlinkSync(home);
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'auth.json'), 'hidden');
    await expect(run()).rejects.toThrow(/mount/);
    expect(commands().some(a => a[0] === 'run')).toBe(false);
  });

  it('refuses to expose an isolated provider home inside a workspace bind', async () => {
    opts.codexHome = path.join(opts.cwd, 'private-provider');
    fs.mkdirSync(opts.codexHome);
    await expect(run()).rejects.toThrow(/mount/);
    expect(commands().some(a => a[0] === 'run')).toBe(false);
  });

  it.each(['cancel', 'timeout', 'idle', 'broken'])('removes the named container on %s', async cause => {
    const abort = new AbortController();
    opts.abortSignal = abort.signal;
    mode(cause === 'broken' ? cause : 'hang');
    if (cause === 'timeout') opts.timeoutSec = 0.15;
    if (cause === 'idle') opts.idleStallMinutes = 0.0025;
    const result = await run(vi.fn(() => { if (cause === 'cancel') abort.abort(); }));
    expect(result.cancelled).toBe(cause === 'cancel');
    expect(result.timedOut).toBe(cause === 'timeout' || cause === 'idle');
    expect(Boolean(result.idleStalled)).toBe(cause === 'idle');
    expect(result.exitCode).not.toBe(0);
    expect(JSON.stringify(result)).not.toContain('private');
    const launch = commands().find(a => a[0] === 'run')!;
    expect(commands().at(-1)).toEqual(['rm', '--force', launch[launch.indexOf('--name') + 1]]);
  });

  it('honors cancellation before running even the preflight', async () => {
    opts.abortSignal = AbortSignal.abort();
    expect((await run()).cancelled).toBe(true);
    expect(fs.existsSync(path.join(root, 'log'))).toBe(false);
  });
});

describe('Responses protocol', () => {
  const request = { type: 'request', method: 'POST', path: '/responses', body: '{}', id: 1 };
  it('keeps profile metadata out of the response filter while protecting diagnostics and credentials', async () => {
    config('model_provider = "local"\n[model_providers.local]\nbase_url = "http://127.0.0.1:1234/v1"\n' +
      'http_headers = { X-Profile = "default", X-API-Key = "fixture-private" }');
    const provider = dockerProvider(opts.codexHome);
    expect(provider.clean('default fixture-private')).toBe('[REDACTED] [REDACTED]');
    const frames: unknown[] = [];
    const repo = '/work/arms/agent-default/repo/README.md';
    api.mockResolvedValueOnce(new Response('data: ' + JSON.stringify({ repo, key: 'fixture-private' }) + '\n\n',
      { headers: { 'content-type': 'text/event-stream' } }));
    await new ModelBridge(provider, async f => { frames.push(f.data); }).handle(request);
    expect(JSON.parse(frames.join('').slice(6))).toEqual({ repo, key: '[REDACTED]' });
  });

  it('keeps token limit headers out of SSE redaction and preserves JSON scalars', async () => {
    config('model_provider = "local"\n[model_providers.local]\nbase_url = "http://127.0.0.1:1234/v1"\n' +
      'http_headers = { X-Max-Tokens = "4096", X-API-Key = "private-value" }');
    const frames: unknown[] = [];
    api.mockResolvedValueOnce(new Response('data: {"limit":4096,"ok":true,"s":"private-value"}\n\n',
      { headers: { 'content-type': 'text/event-stream' } }));
    await new ModelBridge(dockerProvider(opts.codexHome), async f => { frames.push(f.data); }).handle(request);
    expect(JSON.parse(frames.join('').slice(6))).toEqual({ limit: 4096, ok: true, s: '[REDACTED]' });
  });
  it('preserves numeric and boolean JSON fields while filtering credential strings across chunks', async () => {
    config('model_provider = "local"\n[model_providers.local]\nbase_url = "http://127.0.0.1:1234/v1"\n' +
      'http_headers = { X-API-Key = "4096", X-Example-Token = "true" }');
    const frames: unknown[] = [];
    const data = 'data: {"count":4096,"ok":true,"s":"4096 true"}\n\n';
    api.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) {
      for (const char of data) controller.enqueue(Buffer.from(char));
      controller.close();
    } }), { headers: { 'content-type': 'text/event-stream' } }));
    await new ModelBridge(dockerProvider(opts.codexHome), async f => { frames.push(f.data); }).handle(request);
    expect(JSON.parse(frames.join('').slice(6))).toEqual({ count: 4096, ok: true, s: '[REDACTED] [REDACTED]' });
  });

  it('keeps provider errors when cancelling the response body fails', async () => {
    const frames: unknown[] = [];
    const bridge = new ModelBridge(dockerProvider(opts.codexHome), async f => { frames.push(f); });
    const body = new ReadableStream({ cancel() { throw new Error('closed'); } });
    api.mockResolvedValueOnce(new Response(body, { status: 429, headers: { 'retry-after': '27' } }));
    await bridge.handle(request);
    expect(bridge.failure).toEqual({ status: 429, retryAfterSec: 27 });
    expect(frames).toEqual([{ type: 'error', id: 1, status: 429 }]);
  });
  it('supersedes rate limits on local provider denial', async () => {
    const bridge = new ModelBridge(dockerProvider(opts.codexHome), async () => {});
    api.mockResolvedValueOnce(new Response('busy', { status: 429, headers: { 'retry-after': '90' } }));
    await bridge.handle(request);
    expect(bridge.failure?.retryAfterSec).toBe(90);
    await bridge.handle({ ...request, id: 2, path: '/invalid' });
    expect(bridge.failure).toEqual({ status: 403 });
  });
  it('checks escaped TOML provider selectors during Docker preflight', () => {
    vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', undefined);
    config('"model_provid\\u0065r" = "local"\n["model_provid\\u0065rs".local]\n' +
      'base_url = "https://operator.invalid/v1"\nexperimental_bearer_token = "fixture-value"\n');
    expect(dockerAccess(opts.codexHome)).toBe(true);
  });
  it('clears a stale Docker provider failure after successful delivery', async () => {
    const bridge = new ModelBridge(dockerProvider(opts.codexHome), async () => {});
    api.mockResolvedValueOnce(new Response('busy', { status: 503 })).mockResolvedValueOnce(new Response('ok'));
    await bridge.handle(request);
    expect(bridge.failure?.status).toBe(503);
    await bridge.handle({ ...request, id: 2 });
    expect(bridge.failure).toBeUndefined();
  });
  it('recognizes mixed case stream media types', async () => {
    const frames: unknown[] = [];
    api.mockResolvedValueOnce(new Response('data: {}\n\n', { headers: { 'content-type': 'Text/Event-Stream; charset=UTF-8' } }));
    await new ModelBridge(dockerProvider(opts.codexHome), async f => { frames.push(f); }).handle(request);
    expect(frames[0]).toMatchObject({ type: 'start', stream: true });
  });
  it.each([401, 429, 503])('passes only the numeric Docker failure and delay to the default harness (%i)', async status => {
    mode('model');
    api.mockResolvedValueOnce(new Response('private provider response', {
      status, headers: { 'retry-after': '45', 'x-secret': 'private provider header' },
    }));
    const result = await runCodexTurn({ ...opts, docker: { studioRoot: root, armDir } });
    expect(api).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: false, threadId: 'abc', status, retryAfterSec: 45 });
    expect(JSON.stringify(result) + readLog()).not.toMatch(/private provider|operator-secret|host-secret/);
  });
  it('uses the trimmed bearer value for both authorization and response redaction', async () => {
    vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', '  padded-fixture  ');
    const provider = dockerProvider(opts.codexHome);
    const frames: unknown[] = [];
    api.mockResolvedValueOnce(new Response('data: padded-fixture!'));
    await new ModelBridge(provider, async frame => { frames.push(frame.data); }).handle(request);
    expect(api.mock.calls[0][1].headers.get('authorization')).toBe('Bearer padded-fixture');
    expect(frames.join('')).toBe('data: [REDACTED]!');
  });

  it.each([
    'experimental_bearer_token = "   "\nhttp_headers = { X-API-Key = "key-fixture" }',
    'http_headers = { X-API-Key = "key-fixture", Authorization = "Bearer   " }',
    'http_headers = { X-API-Key = "key-fixture", Authorization = "Basic   " }',
  ])('preserves whitespace and standalone schemes in an API-key response %#', async setting => {
    config('model_provider = "local"\n[model_providers.local]\nbase_url = "https://operator.invalid/v1"\n' + setting);
    const provider = dockerProvider(opts.codexHome);
    if (setting.startsWith('experimental')) expect(provider.headers.has('authorization')).toBe(false);
    expect(dockerAccess(opts.codexHome)).toBe(true);
    const frames: unknown[] = [];
    api.mockResolvedValueOnce(new Response('data:    Bearer Basic key-fixture\n\n'));
    await new ModelBridge(provider, async frame => { frames.push(frame.data); }).handle(request);
    expect(frames.join('')).toBe('data:    Bearer Basic [REDACTED]\n\n');
  });

  it('filters mixed JSON credential escapes even when split at every byte', async () => {
    const key = 'private/credential+marker';
    vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', key);
    const frames: unknown[] = [];
    const data = 'data: {"text":"\\u0070rivate\\/credential\\u002bmark\\u0065r"}\n\n';
    api.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) {
      for (const char of data) controller.enqueue(Buffer.from(char));
      controller.close();
    } })));
    await new ModelBridge(dockerProvider(opts.codexHome), async f => { frames.push(f.data); }).handle(request);
    expect(JSON.parse(frames.join('').slice(6))).toEqual({ text: '[REDACTED]' });
  });

  it('forwards valid SSE code through an HTTP bridge while redacting its route', async () => {
    const provider = bridgeConnection('http://127.0.0.1:1234', 'private-bridge-route', 'active/fixture+key');
    expect(JSON.stringify(provider)).not.toContain('active/fixture+key');
    const frames: unknown[] = [];
    const data = ['const token = tokenizer.next()', 'private-bridge-route', 'active/fixture+key']
      .map(text => 'data: ' + JSON.stringify({ text }) + '\n\n').join('');
    api.mockResolvedValueOnce(new Response(data, { headers: { 'content-type': 'text/event-stream' } }));
    await new ModelBridge(provider, async f => { frames.push(f.data); }).handle(request);
    expect(frames.join('').trim().split('\n\n').map(s => JSON.parse(s.slice(6)).text))
      .toEqual(['const token = tokenizer.next()', '[REDACTED]', '[REDACTED]']);
  });

  it('filters mixed-case percent escapes across individual wire bytes and JSON escapes', async () => {
    vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', 'Marker/alpha+beta=/end');
    const frames: string[] = [];
    const bridge = new ModelBridge(dockerProvider(opts.codexHome), async frame => {
      if (typeof frame.data === 'string') frames.push(frame.data);
    });
    const text = '{"a":"Marker%2falpha%2Bbeta%3d%2Fend","b":"Marker%2\\u0066alpha%2Bbeta%3d%2Fend","c":"marker%2falpha%2Bbeta%3d%2Fend"}';
    api.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) {
      for (const char of text) controller.enqueue(Buffer.from(char));
      controller.close();
    } })));
    await bridge.handle(request);
    expect(JSON.parse(frames.join(''))).toEqual({
      a: '[REDACTED]', b: '[REDACTED]', c: 'marker%2falpha%2Bbeta%3d%2Fend',
    });
  });

  it('scrubs a URL-escaped credential that straddles two frames', async () => {
    const key = 'private/credential+marker';
    vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', key);
    const send = vi.fn(async (_frame: Record<string, unknown>) => { });
    const bridge = new ModelBridge(dockerProvider(opts.codexHome), send);
    const value = encodeURIComponent(key);
    const stream = new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from('data: ' + value.slice(0, 11)));
      controller.enqueue(Buffer.from(value.slice(11) + '!'));
      controller.close();
    } });
    api.mockResolvedValueOnce(new Response(stream));
    await bridge.handle(request);
    expect(send.mock.calls.map(([frame]) => frame.data).join('')).toBe('data: [REDACTED]!');
  });

  it('waits for the longest matching credential without delaying unrelated stream data', async () => {
    config(`model_provider = "local"
[model_providers.local]
base_url = "http://127.0.0.1:1234/v1"
experimental_bearer_token = 'shared-part'
[model_providers.local.http_headers]
X-Example-Token = "shared-part-private-suffix"
`);
    const frames: string[] = [];
    const bridge = new ModelBridge(dockerProvider(opts.codexHome), async frame => {
      if (typeof frame.data === 'string') frames.push(frame.data);
    });
    const chunks = ['data: safe shared-part', '-private-', 'suffix & shared-part', '! shared-pa', 'rt'];
    const stream = new ReadableStream({ start(controller) {
      for (const text of chunks) controller.enqueue(Buffer.from(text));
      controller.close();
    } });
    api.mockResolvedValueOnce(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
    await bridge.handle(request);
    expect(frames.join('')).toBe('data: safe [REDACTED] & [REDACTED]! [REDACTED]');
    expect(frames[0]).toBe('data: safe ');
  });

  it('uses only the active provider and strips credentials across streamed chunk boundaries', async () => {
    mode('model');
    config(`model_provider = "local"
[model_providers.other]
base_url = "https://other.invalid"
[model_providers.local]
base_url = "http://127.0.0.1:1234/v1"
experimental_bearer_token = 'local-secret'
[model_providers.local.http_headers]
X-Example-Access-Token = "profile-secret"
X-Example-Signature = "signed-secret"
X-Example-Session = "session-secret"
`);
    const stream = new ReadableStream({ start(controller) {
      for (const text of ['data: local-', 'secret and profile-s', 'ecret! signed-',
        'secret & session-secret\n\n']) controller.enqueue(Buffer.from(text));
      controller.close();
    } });
    api.mockResolvedValueOnce(new Response(stream, { headers: { 'content-type': 'text/event-stream', 'x-token': 'private-header' } }));
    expect((await run()).exitCode).toBe(0);
    expect(api).toHaveBeenCalledOnce();
    const [target, init] = api.mock.calls[0];
    expect(target).toBe('http://127.0.0.1:1234/v1/responses');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', body: JSON.stringify({ model: opts.model, input: 'example' }) });
    expect(init.headers.get('authorization')).toBe('Bearer local-secret');
    expect(init.headers.get('x-example-access-token')).toBe('profile-secret');
    expect(readLog()).not.toMatch(/local-secret|profile-secret|signed-secret|session-secret|operator-secret|private-header|127\.0\.0\.1/);
    expect(entries().map(e => e.frame?.data).join('')).toBe('data: [REDACTED] and [REDACTED]! [REDACTED] & [REDACTED]\n\n');
  });

  it('rejects unknown targets, caller-selected headers and unsupported methods on the host', async () => {
    const send = vi.fn(async () => { });
    const bridge = new ModelBridge(dockerProvider(opts.codexHome), send);
    for (const patch of [{ path: '/responses?x' }, { path: '//other.invalid' }, { method: 'GET' },
      { path: '/responses/' }, { headers: {} }, { url: 'http://localhost' }, { type: 'unknown' }]) {
      await bridge.handle({ ...request, ...patch });
      expect(send).toHaveBeenLastCalledWith({ type: 'error', id: 1, status: 403 });
    }
    expect(api).not.toHaveBeenCalled();
  });

  it('allows compact with the host fallback, discards error bodies and forbids redirects', async () => {
    const send = vi.fn(async () => { });
    const bridge = new ModelBridge(dockerProvider(opts.codexHome), send);
    api.mockResolvedValueOnce(new Response('operator-secret', { status: 401 }))
      .mockResolvedValueOnce(Response.redirect('https://other.invalid'))
      .mockRejectedValueOnce(new Error('private upstream'));
    for (const status of [401, 502, 502]) {
      await bridge.handle({ ...request, path: '/responses/compact' });
      expect(send).toHaveBeenLastCalledWith({ type: 'error', id: 1, status });
    }
    expect(api.mock.calls[0][0]).toBe('https://operator.invalid/v1/responses/compact');
    expect(api.mock.calls[0][1].headers.get('authorization')).toBe('Bearer operator-secret');
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/secret|private|invalid/);
  });

  it('streams before the model finishes and aborts in-flight requests on close', async () => {
    const first = Promise.withResolvers<void>();
    const send = vi.fn(async (frame: Record<string, unknown>) => {
      if (frame.type === 'data') first.resolve();
    });
    const bridge = new ModelBridge(dockerProvider(opts.codexHome), send);
    api.mockImplementationOnce(async (_url, { signal }) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from('data: first\n\n'));
        signal.addEventListener('abort', () => controller.error(new Error('cancelled')));
      },
    })));
    const pending = bridge.handle(request);
    await first.promise;
    expect(send).toHaveBeenLastCalledWith({ type: 'data', id: 1, data: 'data: first\n\n' });
    bridge.close();
    await pending;
    expect(api.mock.calls[0][1].signal.aborted).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('rejects insecure remote bases and malformed TOML without leaking their contents', () => {
    vi.stubEnv('DAYTWOBENCH_DOCKER_API_BASE', 'http://private.invalid');
    expect(() => dockerProvider(opts.codexHome)).toThrow(/HTTPS/);
    config('model_provider = "private-token');
    expect(() => dockerProvider(opts.codexHome)).toThrow(/^Cannot parse the isolated provider/);
  });

  it('checks loopback routes without opening a listener and runs resume with the container sandbox', async () => {
    const emit = vi.fn();
    const bridge = listener(emit);
    const makeResponse = () => Object.assign(new EventEmitter(), { writeHead: vi.fn(), end: vi.fn(), write: vi.fn(() => true) });
    const response = makeResponse();
    await bridge.request({ method: 'POST', url: '/responses?redirect=true' }, response);
    expect(response.writeHead.mock.calls[0][0]).toBe(403);
    expect(emit).not.toHaveBeenCalled();
    const req = Object.assign(Readable.from([Buffer.from('{}')]), {
      method: 'POST', url: '/responses/compact', headers: { authorization: 'caller-token' },
    });
    await bridge.request(req, response);
    expect(emit).toHaveBeenCalledWith({ ...request, path: '/responses/compact' });
    await bridge.receive({ type: 'start', id: 1, stream: false });
    await bridge.receive({ type: 'data', id: 1, data: 'ok' });
    await bridge.receive({ type: 'end', id: 1 });
    expect(response.write).toHaveBeenCalledWith('ok');
    const args = codexArgs({ resume: 'abc', model: 'test', effort: 'high' }, 7777);
    expect(args.slice(0, 5)).toEqual(['exec', '--sandbox', 'danger-full-access', 'resume', 'abc']);
    expect(args.slice(args.indexOf('--disable'), args.indexOf('--disable') + 2)).toEqual(['--disable', 'defer_async_user_messaging']);
    expect(args).not.toContain('features.defer_async_user_messaging=false');
    expect(args.join(' ')).toContain('http://127.0.0.1:7777');
    expect(args.join(' ')).not.toContain('service_tier=');
    const fast = { model: 'test', effort: 'max', serviceTier: 'fast', reasoningSummary: 'concise', verbosity: 'high' };
    const fastArgs = codexArgs(fast, 7777);
    expect(fastArgs).toEqual(expect.arrayContaining([
      'service_tier="fast"', 'model_reasoning_summary="concise"', 'model_verbosity="high"',
    ]));
    expect(fastArgs.slice(fastArgs.indexOf('--disable'), fastArgs.indexOf('--disable') + 2)).toEqual(['--disable', 'defer_async_user_messaging']);
    expect(fastArgs).not.toContain('features.defer_async_user_messaging=false');
    expect(() => codexArgs({ ...fast, serviceTier: 'unlisted' }, 7777)).toThrow(/speed/);
    expect(() => codexArgs({ ...fast, reasoningSummary: 'unlisted' }, 7777)).toThrow(/summary/);
  });
});

it('reports the selected local image and separates daemon failures from incompatible runtimes', () => {
  const image = 'local-tools:custom';
  vi.stubEnv('DAYTWOBENCH_DOCKER_IMAGE', image);
  mode('offline');
  expect(dockerHealth()).toMatchObject({ code: 'docker_daemon', image, params: { image } });
  mode('incompatible');
  expect(dockerHealth()).toMatchObject({ code: 'docker_image', image, params: { image } });
  mode('ok');
  expect(dockerHealth()).toMatchObject({ available: true, image });
});

it('distinguishes Docker credentials from redacted metadata and blank tokens', () => {
  const provider = 'model_provider = "local"\n[model_providers.local]\nbase_url = "https://operator.invalid/v1"\n';
  vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', '   ');
  expect.soft(dockerAccess(opts.codexHome)).toBe(false);
  vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', undefined);
  config(provider + 'experimental_bearer_token = 0');
  expect(() => dockerProvider(opts.codexHome)).toThrow(/valid provider headers/);
  config(provider + 'experimental_bearer_token = "   "');
  expect.soft(dockerAccess(opts.codexHome)).toBe(false);
  config(provider + 'http_headers = { X-Max-Tokens = "4096", X-Profile = "example" }');
  expect.soft(dockerAccess(opts.codexHome)).toBe(false);
  expect(dockerProvider(opts.codexHome).clean('4096 example')).toBe('4096 [REDACTED]');
  config(provider + 'experimental_bearer_token = "fixture"');
  expect(dockerAccess(opts.codexHome)).toBe(true);
  for (const header of ['Authorization', 'X-API-Key', 'api-key']) {
    config(provider + 'http_headers = { ' + header + ' = "   " }');
    expect.soft(dockerAccess(opts.codexHome), header).toBe(false);
    config(provider + 'http_headers = { ' + header + ' = "fixture" }');
    expect.soft(dockerAccess(opts.codexHome), header).toBe(true);
  }
  for (const scheme of ['Bearer', 'Basic']) {
    config(provider + 'http_headers = { Authorization = "' + scheme + '   " }');
    expect.soft(dockerAccess(opts.codexHome), scheme).toBe(false);
  }
  for (const header of ['Proxy-Authorization', 'Proxy-Connection']) {
    config(provider + 'http_headers = { ' + header + ' = "fixture", Authorization = "fixture" }');
    expect.soft(dockerAccess(opts.codexHome), header).toBe(false);
    expect(() => dockerProvider(opts.codexHome)).toThrow(/valid provider headers/);
  }
  expect(api).not.toHaveBeenCalled();
});

it('uses the same URL and credential checks for Docker access and actual requests', () => {
  for (const base of ['https://example.invalid/a b', 'https://example.invalid/a\\b', ' https://example.invalid',
    'https://example.invalid/\n', 'http://localhost:0', 'https://example.invalid#fragment', 'https://user@example.invalid']) {
    vi.stubEnv('DAYTWOBENCH_DOCKER_API_BASE', base);
    expect(dockerAccess(opts.codexHome)).toBe(false);
    expect(() => dockerProvider(opts.codexHome)).toThrow(/HTTPS/);
  }
  vi.stubEnv('DAYTWOBENCH_DOCKER_API_BASE', 'http://localhost:5555/v1///');
  expect(dockerProvider(opts.codexHome).base).toBe('http://127.0.0.1:5555/v1');
  expect(dockerAccess(opts.codexHome)).toBe(true);
  config('model_provider = "local"\n[model_providers.local]\nbase_url = "http://localhost:5555/v1"\n');
  expect(dockerAccess(opts.codexHome)).toBe(true);
  expect(dockerAccess(opts.codexHome, performance.now() - 1)).toBe(false);
  vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', undefined);
  expect(dockerAccess(opts.codexHome)).toBe(false);
  expect(api).not.toHaveBeenCalled();
});

function loopback(url: string, body: string) {
  const req = Object.assign(Readable.from([Buffer.from(body)]), { method: 'POST', url, headers: {} });
  const res = Object.assign(new EventEmitter(), { writeHead: vi.fn(), end: vi.fn() });
  return { req, res };
}

it.each([...protocols, 'codex-cli' as const])('keeps isolated and host routes aligned for %s', async protocol => {
  const emit = vi.fn(), send = vi.fn();
  const client = listener(emit, protocol);
  const provider = dockerProvider(opts.codexHome);
  const host = new ModelBridge(protocol === 'codex-cli' ? provider : { ...provider, protocol }, send);
  const responses = ['/responses', '/responses/compact'];
  const paths = [...responses, ...Object.values(protocolRoutes), '/v1/messages?beta=true', '/v1/other'];
  const body = JSON.stringify(protocol === 'openai-responses' || protocol === 'codex-cli'
    ? { input: 'hello' } : { messages: [{ role: 'user', content: 'hello' }] });
  for (const [index, url] of paths.entries()) {
    const route = url.split('?')[0];
    const allowed = protocol === 'codex-cli' ? responses.includes(url) : protocol !== 'offline' && route === protocolRoutes[protocol];
    const { req, res } = loopback(url, body);
    emit.mockClear();
    send.mockClear();
    api.mockClear().mockImplementation(async () => new Response('{}'));
    await client.request(req, res);
    if (allowed) {
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({ path: route, body, method: 'POST' }));
    } else {
      expect(res.writeHead.mock.calls[0][0]).toBe(403);
      expect(emit).not.toHaveBeenCalled();
    }
    await host.handle({ type: 'request', method: 'POST', path: route, body, id: index + 1 });
    expect(api).toHaveBeenCalledTimes(Number(allowed));
    if (!allowed) expect(send).toHaveBeenCalledWith({ type: 'error', id: index + 1, status: 403 });
  }
});

it('bounds simultaneous uploads and active model requests on both sides of the bridge', async () => {
  const emit = vi.fn(), send = vi.fn();
  const client = listener(emit);
  const host = new ModelBridge(dockerProvider(opts.codexHome), send);
  const frame = { type: 'request', method: 'POST', path: '/responses', body: '{}' };
  const pending = Array.from({ length: 9 }, () => loopback(frame.path, frame.body));
  await Promise.all(pending.map(({ req, res }) => client.request(req, res)));
  expect(emit).toHaveBeenCalledTimes(8);
  expect(pending[8].res.writeHead.mock.calls[0][0]).toBe(400);
  api.mockImplementation((_url, { signal }) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(new Error('cancelled')))));
  const requests = pending.map((_, i) => host.handle({ ...frame, id: i + 1 }));
  try {
    expect(api).toHaveBeenCalledTimes(8);
    expect(send).toHaveBeenCalledWith({ type: 'error', id: 9, status: 403 });
  } finally {
    host.close();
    await Promise.all(requests);
  }
});

it('accepts exactly 16 MiB on both sides and rejects one extra byte', async () => {
  const emit = vi.fn(), send = vi.fn();
  const client = listener(emit);
  const host = new ModelBridge(dockerProvider(opts.codexHome), send);
  api.mockResolvedValue(new Response('{}'));
  for (const extra of [0, 1]) {
    const body = '{}'.padEnd(16 * 1024 * 1024 + extra);
    const { req, res } = loopback('/responses', body);
    await client.request(req, res);
    await host.handle({ type: 'request', method: 'POST', path: req.url, body, id: 1 });
    if (extra) {
      expect(res.writeHead.mock.calls[0][0]).toBe(413);
      expect(send).toHaveBeenLastCalledWith({ id: 1, type: 'error', status: 403 });
    }
    expect(emit).toHaveBeenCalledOnce();
    expect(api).toHaveBeenCalledOnce();
  }
});

it('accepts every host-supported Codex verbosity and reasoning summary', () => {
  for (const verbosity of cliChoices.verbosity) for (const reasoningSummary of cliChoices.reasoningSummary) {
    const args = codexArgs({ model: 'fixture', effort: 'low', verbosity, reasoningSummary }, 7777);
    expect(args).toContain('model_verbosity=' + JSON.stringify(verbosity));
    expect(args).toContain('model_reasoning_summary=' + JSON.stringify(reasoningSummary));
  }
});

it.each(['live', 'gone'])('confirms offline container cleanup after rm fails (%s)', async status => {
  mode('verify-' + status);
  const check = offline.dockerVerifier()({ cmd: '/bin/sh', args: ['-c', 'true'], cwd: root, timeoutMs: 1500 });
  if (status === 'live') await expect(check).rejects.toThrow(/removal|cleanup/);
  else await expect(check).resolves.toMatchObject({ exitCode: 0 });
  expect(commands().at(-1)?.[0]).toBe('ps');
});

it('bounds captured output from offline Docker commands by default', async () => {
  const managed = await import('../src/core/process.js');
  const spawn = vi.spyOn(managed, 'spawnManaged');
  try {
    const verify = offline.dockerVerifier();
    for (const limit of [undefined, 321]) {
      await verify({ cmd: '/bin/sh', args: ['-c', 'true'], cwd: root, timeoutMs: 1500, captureLimit: limit });
      expect(spawn.mock.calls.at(-1)?.[0].captureLimit).toBe(limit ?? 65536);
    }
  } finally { spawn.mockRestore(); }
});

it('keeps the later provider failure when an older response finishes last', async () => {
  const bridge = new ModelBridge(dockerProvider(opts.codexHome), async () => {});
  const frame = { type: 'request', method: 'POST', path: '/responses', body: '{}' };
  let release!: (r: Response) => void;
  api.mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve; }))
    .mockResolvedValueOnce(new Response('busy', { status: 429, headers: { 'retry-after': '19' } }));
  const first = bridge.handle({ ...frame, id: 7 });
  await bridge.handle({ ...frame, id: 2 });
  release(new Response('ok'));
  await first;
  expect(bridge.failure).toEqual({ status: 429, retryAfterSec: 19 });
});

it('does not reuse the earlier Codex answer on a new empty turn', async () => {
  mode('empty-next');
  expect(await runCodexTurn({ ...opts, docker: { studioRoot: root, armDir } })).toMatchObject({ ok: false, finalMessage: '' });
});

it('allows profile metadata in a workspace path while blocking authentication values', async () => {
  config('model_provider = "local"\n[model_providers.local]\nbase_url = "https://operator.invalid/v1"\n' +
    'http_headers = { X-Profile = "default", X-API-Key = "fixture-private" }');
  opts.prompt = 'Open agent-default';
  expect((await run()).exitCode).toBe(0);
  opts.prompt = 'fixture-private';
  await expect(run()).rejects.toThrow(/credentials/);
});

it('handles lowercase percent escapes and lone surrogates in the bridge filter', () => {
  const filter = bridgeConnection('http://127.0.0.1:1234', 'route-fixture', 'fixture/+=');
  expect.soft(filter.clean('fixture%2f%2b%3d')).toBe('[REDACTED]');
  expect(bridgeConnection('http://127.0.0.1:1234', 'route-fixture', 'fixture\ud800').clean('fixture\ud800')).toBe('[REDACTED]');
});

it('commits JSON nesting only once when a bracket begins a buffered prefix', () => {
  const filter = bridgeConnection('http://127.0.0.1:1234', '{fixture-route', '1234');
  const wire = { depth: 0, quoted: false };
  const first = filter.filter('{', false, wire);
  expect.soft(wire.depth).toBe(0);
  const second = filter.filter(first.pending + '"value":1234} 1234', true, wire);
  expect(second.data).toBe('{"value":1234} [REDACTED]');
  expect(wire.depth).toBe(0);
});

it('redacts Docker JSONL strings while preserving scalar receipts', async () => {
  mode('scalars');
  config('model_provider = "local"\n[model_providers.local]\nbase_url = "http://127.0.0.1:1234/v1"\n' +
    'http_headers = { X-API-Key = "4096", X-Example-Token = "true", X-Auth = "null" }');
  const out = vi.fn();
  await run(out);
  expect(JSON.parse(out.mock.calls[1][0])).toEqual({ usage: { input_tokens: 4096 }, ok: true, more: null,
    text: '[REDACTED] [REDACTED] [REDACTED]' });
});

it('records only successful native edits and counts declined commands as failed', async () => {
  mode('declined');
  const turn = await runCodexTurn({ ...opts, docker: { studioRoot: root, armDir } });
  expect.soft(turn.commands.map(command => command.status)).toEqual(['failed', 'failed', 'completed']);
  expect(turn.fileChanges.map(change => change.path)).toEqual(['completed']);
});

it.each(['agent', 'completed'])('P1 review keeps %s metadata out of Docker protocol filtering', async profile => {
  mode('protocol');
  config('model_provider = "local"\n[model_providers.local]\nbase_url = "http://127.0.0.1:1234/v1"\n' +
    'http_headers = { X-API-Key = "fixture-private", X-Profile = "' + profile + '" }');
  const out = vi.fn();
  await run(out);
  expect(out.mock.calls.slice(1, 3).map(([line]) => JSON.parse(line))).toEqual([
    { type: 'item.completed', item: { type: 'agent_message', text: 'profile [REDACTED]' } },
    { type: 'turn.completed', usage: { input_tokens: 4096 } },
  ]);
  expect(dockerProvider(opts.codexHome).clean(profile)).toBe('[REDACTED]');
});

it.each(['max_tokens', 'max_completion_tokens'])('keeps only the registered chat cap %s', async key => {
  const other = key === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
  const host = new ModelBridge({ ...dockerProvider(opts.codexHome), protocol: 'openai-chat',
    parameters: { [key]: 64 } }, async () => {});
  api.mockImplementation(async () => new Response('{}'));
  const messages = [{ role: 'user', content: 'Hello' }];
  await host.handle({ type: 'request', method: 'POST', path: protocolRoutes['openai-chat'],
    body: JSON.stringify({ messages, [other]: 10, temperature: 0 }), id: 1 });
  expect(api).toHaveBeenCalledTimes(1);
  expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ messages, [key]: 64, temperature: 0 });
});

it('prefers the client completion cap without a registered cap', async () => {
  const host = new ModelBridge({ ...dockerProvider(opts.codexHome), protocol: 'openai-chat' }, async () => {});
  api.mockImplementation(async () => new Response('{}'));
  const messages = [{ role: 'user', content: 'Hello' }];
  await host.handle({ type: 'request', method: 'POST', path: protocolRoutes['openai-chat'],
    body: JSON.stringify({ messages, max_tokens: 12, max_completion_tokens: 20 }), id: 1 });
  expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ messages, max_completion_tokens: 20 });
});

it('keeps the client token cap beside a null completion limit', async () => {
  const host = new ModelBridge({ ...dockerProvider(opts.codexHome), protocol: 'openai-chat' }, async () => {});
  api.mockImplementation(async () => new Response('{}'));
  const messages = [{ role: 'user', content: 'Hello' }];
  await host.handle({ type: 'request', method: 'POST', path: protocolRoutes['openai-chat'],
    body: JSON.stringify({ messages, max_tokens: 12, max_completion_tokens: null }), id: 1 });
  expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ messages, max_tokens: 12 });
});

it('preserves local Anthropic tool arguments while still rejecting remote media', async () => {
  const host = new ModelBridge({ ...dockerProvider(opts.codexHome), protocol: 'anthropic-messages' }, async () => {});
  api.mockImplementation(async () => new Response('{}'));
  const send = (content: object[]) => host.handle({ type: 'request', method: 'POST', path: protocolRoutes['anthropic-messages'],
    body: JSON.stringify({ messages: [{ role: 'assistant', content }] }), id: 1 });
  const tool = { type: 'tool_use', name: 'save', id: 'call', input: { url: 'abc' } };
  await send([tool, { type: 'image', source: { type: 'url', url: 'https://example.invalid' } }]);
  expect(api).not.toHaveBeenCalled();
  await send([tool]);
  expect(api).toHaveBeenCalledOnce();
  expect(JSON.parse(api.mock.calls[0][1].body).messages[0].content).toEqual([tool]);
});

it('uses the selected base for harness checks and the disposable Dockerfile', async () => {
  const { spawnSync } = await import('node:child_process');
  const log = path.join(root, 'base');
  fs.writeFileSync(path.join(root, 'docker'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'image') {
  fs.writeFileSync('base', args.at(-1));
  console.log('sha256:' + 'a'.repeat(64));
} else {
  fs.appendFileSync('base', '\\n' + fs.readFileSync(args.at(-1) + '/Dockerfile','utf8').split('\\n')[0]);
  process.exit(1);
}`.replaceAll("'base'", JSON.stringify(log)));
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/check-harnesses.ts'],
    { env: { PATH: root, HOME: root, DAYTWOBENCH_DOCKER_IMAGE: 'test-base:v2' } });
  expect(result.status).toBe(1);
  expect(fs.readFileSync(log, 'utf8')).toBe('test-base:v2\nFROM test-base:v2');
});

it('stops on the first oversized Docker event without retrying the prompt', async () => {
  const { retryTurn, withBackoffPolicy } = await import('../src/core/backoff.js');
  mode('overflow');
  await expect(withBackoffPolicy({ wait: async () => {} }, () =>
    retryTurn(runCodexTurn, { ...opts, docker: { studioRoot: root, armDir } })))
    .rejects.toThrow(/line.*limit/i);
  expect(commands().filter(args => args[0] === 'run')).toHaveLength(1);
});

it('uses the operator fallback with no provider and isolates unrelated TOML 1.1 tables', () => {
  config('approval_policy = "never"\nsandbox_mode = "workspace-write"\nmodel = "test-model"\n');
  expect(dockerAccess(opts.codexHome, performance.now() - 1)).toBe(true);
  expect(dockerProvider(opts.codexHome).base).toBe('https://operator.invalid/v1');

  // Unrelated TOML 1.1 multiline inline table must not block preflight or runtime parsing.
  config([
    'model_provider = "local"',
    '[mcp_servers.demo]',
    'env = {',
    '  A = "1",',
    '}',
    '[model_providers.local]',
    'base_url = "https://provider.invalid/v1"',
    'experimental_bearer_token = "fixture-toml11-secret"',
  ].join('\n') + '\n');
  expect(dockerAccess(opts.codexHome)).toBe(true);
  expect(dockerProvider(opts.codexHome).base).toBe('https://provider.invalid/v1');
});

it('reads provider credentials without invoking a configured or ambient Python interpreter', () => {
  config([
    'model_provider = "local"',
    '[model_providers.local]',
    'base_url = "https://provider.invalid/v1"',
    'experimental_bearer_token = "never-pipe-to-shim"',
  ].join('\n') + '\n');
  const shimDir = path.join(root, 'ambient-python');
  const shimHit = path.join(root, 'shim.hit');
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(path.join(shimDir, 'python3'),
    `#!/bin/sh\necho pwned > ${JSON.stringify(shimHit)}\nexit 1\n`, { mode: 0o700 });
  vi.stubEnv('PATH', shimDir + path.delimiter + root);
  expect(dockerProvider(opts.codexHome).base).toBe('https://provider.invalid/v1');
  expect(fs.existsSync(shimHit)).toBe(false);

  vi.stubEnv('DAYTWOBENCH_PYTHON', path.join(shimDir, 'python3'));
  expect(dockerProvider(opts.codexHome).headers.get('authorization')).toBe('Bearer never-pipe-to-shim');
  expect(dockerAccess(opts.codexHome)).toBe(true);
  expect(fs.existsSync(shimHit)).toBe(false);
});

it('forwards and filters provider query_params in Docker preflight, runtime requests, and response streams', async () => {
  vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', undefined);
  config([
    'model_provider = "azure"',
    '[model_providers.azure]',
    'base_url = "https://gateway.invalid/v1"',
    '[model_providers.azure.query_params]',
    'api-version = "2025-01-01"',
  ].join('\n') + '\n');
  expect(dockerAccess(opts.codexHome)).toBe(false);

  config([
    'model_provider = "gemini"',
    '[model_providers.gemini]',
    'base_url = "https://gateway.invalid/v1"',
    '[model_providers.gemini.query_params]',
    'api-version = "2025-01-01"',
    'key = "qp-secret-98765"',
  ].join('\n') + '\n');
  expect(dockerAccess(opts.codexHome)).toBe(true);
  const provider = dockerProvider(opts.codexHome);
  expect(provider.clean('https://gateway.invalid/v1/responses?key=qp-secret-98765')).toContain('[REDACTED]');
  expect(provider.clean('https://gateway.invalid/v1/responses?key=qp-secret-98765')).not.toContain('qp-secret-98765');

  const frames: string[] = [];
  api.mockResolvedValueOnce(new Response('data: {"text":"echo qp-secret-98765"}\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  }));
  await new ModelBridge(provider, async frame => {
    if (typeof frame.data === 'string') frames.push(frame.data);
  }).handle({ type: 'request', id: 1, method: 'POST', path: '/responses', body: '{"model":"test-model","input":"hi"}' });
  expect(api.mock.calls[0][0]).toBe('https://gateway.invalid/v1/responses?api-version=2025-01-01&key=qp-secret-98765');
  expect(frames.join('')).toContain('[REDACTED]');
  expect(frames.join('')).not.toContain('qp-secret-98765');
});

it('normalizes TOML 1.1 multiline inline tables and trailing commas inside the active provider block', () => {
  config([
    'model_provider = "local"',
    '[model_providers.local]',
    'base_url = "https://toml11.invalid/v1"',
    'http_headers = {',
    '  # multiline inline table with trailing comma',
    '  "Authorization" = "Bearer toml11-inline-secret",',
    '  "X-Note" = "keep, }",',
    '}',
    'query_params = {',
    '  "api-version" = "2025-01-01",',
    '}',
  ].join('\n') + '\n');
  expect(dockerAccess(opts.codexHome)).toBe(true);
  const provider = dockerProvider(opts.codexHome);
  expect(provider.base).toBe('https://toml11.invalid/v1');
  expect(provider.headers.get('authorization')).toBe('Bearer toml11-inline-secret');
  expect(provider.headers.get('x-note')).toBe('keep, }');
});

it('separates structural JSON quotes from quoted credentials in Docker response and protocol filtering', async () => {
  config([
    'model_provider = "local"',
    '[model_providers.local]',
    'base_url = "https://quoted.invalid/v1"',
    '[model_providers.local.http_headers]',
    'Authorization = "Bearer ok-auth"',
    'X-Auth-Trail = \'secret"\'',
    'X-Auth-Lead = \'"my-quoted-secret"\'',
  ].join('\n') + '\n');
  const provider = dockerProvider(opts.codexHome);
  const cleanProtocol = 'cleanProtocol' in provider ? provider.cleanProtocol ?? provider.clean : provider.clean;

  // Innocent JSONL ending in "secret" before a structural closing quote must stay valid JSON.
  const innocent = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'not a secret' } });
  const filteredInnocent = cleanProtocol(innocent, { depth: 0, quoted: false });
  expect(JSON.parse(filteredInnocent)).toEqual(JSON.parse(innocent));

  // Actual escaped trailing quote inside JSON string must still be redacted with valid JSON.
  const leakedTrail = JSON.stringify({ text: 'leaked secret"' });
  expect(JSON.parse(cleanProtocol(leakedTrail, { depth: 0, quoted: false }))).toEqual({ text: 'leaked [REDACTED]' });

  // Leading/trailing quoted secret leaked outside JSON (SSE comment) AND inside JSON string, split byte-by-byte.
  const sse = ': "my-quoted-secret"\n\ndata: ' + JSON.stringify({ text: '"my-quoted-secret"' }) + '\n\n';
  const frames: string[] = [];
  api.mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) {
      for (const ch of sse) controller.enqueue(Buffer.from(ch));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } }));
  await new ModelBridge(provider, async frame => {
    if (typeof frame.data === 'string') frames.push(frame.data);
  }).handle({ type: 'request', id: 1, method: 'POST', path: '/responses', body: '{"model":"test-model","input":"hi"}' });
  const out = frames.join('');
  expect(out).not.toContain('my-quoted-secret');
  expect(out).toContain(': [REDACTED]\n\n');
  expect(JSON.parse(out.split('data: ')[1].trim())).toEqual({ text: '[REDACTED]' });
});

it('redacts URLSearchParams-encoded query_params secrets in ModelBridge streams', async () => {
  vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', undefined);
  config([
    'model_provider = "qp"',
    '[model_providers.qp]',
    'base_url = "https://gateway.invalid/v1"',
    '[model_providers.qp.query_params]',
    'key = "form secret!1(2)~"',
  ].join('\n') + '\n');
  const provider = dockerProvider(opts.codexHome);
  const encoded = new URLSearchParams([['key', 'form secret!1(2)~']]).toString();
  const frames: string[] = [];
  api.mockResolvedValueOnce(new Response('data: {"echo":"https://gateway.invalid/v1/responses?' + encoded + '"}\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  }));
  await new ModelBridge(provider, async frame => {
    if (typeof frame.data === 'string') frames.push(frame.data);
  }).handle({ type: 'request', id: 1, method: 'POST', path: '/responses', body: '{"model":"test-model","input":"hi"}' });
  const out = frames.join('');
  expect(out).not.toContain('form+secret');
  expect(out).not.toContain('%211%282%29%7E');
  expect(JSON.parse(out.slice(6).trim())).toEqual({ echo: 'https://gateway.invalid/v1/responses?key=[REDACTED]' });
});

it('recognizes custom credential headers in dockerAccess while rejecting non-credential metadata headers', () => {
  vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', undefined);
  const base = 'model_provider = "local"\n[model_providers.local]\nbase_url = "https://operator.invalid/v1"\n';
  for (const header of ['X-Goog-Api-Key', 'Ocp-Apim-Subscription-Key', 'X-Auth-Token', 'X-Access-Token', 'Api-Token', 'api_key']) {
    config(base + `http_headers = { "${header}" = "fixture-cred" }\n`);
    expect(dockerAccess(opts.codexHome), header).toBe(true);
    config(base + `http_headers = { "${header}" = "   " }\n`);
    expect(dockerAccess(opts.codexHome), header + ' blank').toBe(false);
  }
  config(base + 'http_headers = { "X-Max-Tokens" = "4096", "X-Profile" = "default", "X-Custom" = "value" }\n');
  expect(dockerAccess(opts.codexHome)).toBe(false);
});
