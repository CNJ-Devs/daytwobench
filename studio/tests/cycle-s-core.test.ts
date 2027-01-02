import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createIsolatedCodexHome, extractActiveProviderBlock, providerEnvironment, redactSecrets, redactValue,
  registerProviderSecrets, rememberSecret,
} from '../src/core/codex-home.js';
import { runCodexTurn } from '../src/core/codex-runner.js';
import * as docker from '../src/core/docker.js';
import { dockerAccess, dockerProvider, ModelBridge } from '../src/core/docker-provider.js';
import { externalHarness, type TurnOptions } from '../src/core/harness.js';
import { HarnessEvents } from '../src/core/harness-events.js';
import { builtInDefinition, checkHarness, harnessDigest, HarnessSchema, isExternalHarness, runHarness, saveHarness } from '../src/core/harness-registry.js';
import { ModelSchema, type HarnessModel } from '../src/core/models.js';
import * as offline from '../src/core/offline.js';
import { parsePort } from '../src/core/port.js';
import * as managed from '../src/core/process.js';
import { readSavedVerdict, taskCommits, verdictDigest, writeVerdictData } from '../src/core/provenance.js';
import { publicOutput } from '../src/core/public-output.js';
import { promote, releasePath } from '../src/core/releases.js';
import { ensureStudio } from '../src/core/studio-service.js';
import type { VerdictReport } from '../src/core/types.js';
import { inspectRuntime, runtimeReadiness, WorkflowRuntimeSchema } from '../src/core/workflow-runtime.js';
import { makeTrack, reportIdentity, runInput, ScriptedCodex, trackId, write } from './bench-fixture.js';
import { manifest, modelRecord } from './harness-fixtures.js';

const require = createRequire(import.meta.url);
const read = (file: string) => fs.readFileSync(file, 'utf8');
let root: string;
const local = (...parts: string[]) => path.join(root, ...parts);
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-core-'));
  vi.stubEnv('HOME', local('personal'));
  vi.stubEnv('DAYTWOBENCH_DOCKER_API_BASE', undefined);
  vi.stubEnv('DAYTWOBENCH_DOCKER_API_KEY', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function foreground(command: string, tracks: string) {
  return JSON.parse(execFileSync(process.execPath, ['--import', require.resolve('tsx'), path.resolve('src/cli.ts'),
    command, '--data-dir', local('data'), '--tracks-dir', tracks], { cwd: root, encoding: 'utf8' }));
}

it('masks credentials and personal, workspace and catalog paths in foreground track listings', () => {
  const file = path.join(makeTrack(root), 'exam.json');
  const personal = ['', 'Users', 'example', 'notes.txt'].join('/');
  const description = ['Developer notes', personal, local('data/log'), local('tracks/guide'), 'Bearer SAMPLE_ONLY'].join(' ');
  write(file, JSON.stringify({ ...JSON.parse(read(file)), description }));
  expect(foreground('tracks', './tracks')).toMatchObject([{
    trackId, description: 'Developer notes ~/notes.txt ./log ./guide Bearer [REDACTED]',
  }]);
});

it.each(['id', 'agent-default'])('keeps workflow JSON stable for a relative catalog named %s', name => {
  fs.mkdirSync(local(name));
  const absolute = foreground('workflows', local(name));
  expect(absolute[0].id).toBe('agent-default');
  expect(foreground('workflows', name)).toEqual(absolute);
});

const provider = (settings: string) => [
  'model_provider = "local"', '[model_providers.local]', 'base_url = "http://localhost:8179/v1"', settings,
].join('\n');

describe('isolated provider configuration', () => {
  it.each(['http_headers', 'env_http_headers'])('recognizes a populated subscription key in %s on both transports', field => {
    vi.stubEnv('TEST_SUBSCRIPTION_KEY', 'fixture-value');
    const value = field === 'http_headers' ? 'fixture-value' : 'TEST_SUBSCRIPTION_KEY';
    const config = provider(field + ' = { "Ocp-Apim-Subscription-Key" = "' + value + '" }');
    write(local('config.toml'), config);
    expect(dockerAccess(root)).toBe(true);
    expect(providerEnvironment(extractActiveProviderBlock(config).providerBlock))
      .toMatchObject({ missing: false, authenticated: true });
  });

  it.each(['max_tokens', 'max_output_tokens', 'max_input_tokens', 'max_completion_tokens'])(
    'does not use the %s query parameter for authentication or masking', key => {
      const config = provider('query_params.' + key + ' = "256"');
      write(local('config.toml'), config);
      expect.soft(providerEnvironment(config).authenticated).toBe(false);
      expect.soft(dockerAccess(root)).toBe(false);
      expect(dockerProvider(root).clean('256')).toBe('256');
    });

  it('round trips a verdict with a provider token limit and a separate credential', () => {
    makeTrack(root);
    const state = new ScriptedCodex().studio(root).createRun(runInput);
    registerProviderSecrets(provider('query_params.max_tokens = "256"\nexperimental_bearer_token = "synthetic-example"'));
    expect.soft(redactSecrets('256 synthetic-example')).toBe('256 [REDACTED]');
    const identity = reportIdentity(trackId, state.trackDigest);
    const { runId, trackTitle, harnessDigest, config } = state;
    const report: VerdictReport = publicOutput<VerdictReport>({
      ...identity, trackId, runId, trackTitle, harnessDigest, schemaVersion: 1, metricsCatalog: [], arms: {},
      model: config.model, reasoningEffort: config.reasoningEffort, oracleEnabled: config.oracleEnabled,
      generatedAt: '2026-01-01T00:00:00Z', audit: { status: 'PASS', checks: [] },
      provenance: { ...identity.provenance, harnessDigest, config, taskCommits: taskCommits(state) },
    });
    report.verdictSha256 = verdictDigest(report);
    writeVerdictData(local('verdict'), report);
    expect(readSavedVerdict(root, state)).toEqual(report);
  });

  it('preserves fixed digest keys while masking a matching credential in values and arbitrary keys', () => {
    rememberSecret('ha256');
    const sha256 = 'e'.repeat(64);
    expect(publicOutput({ provenance: { track: { sha256 } }, verdictSha256: sha256, 'private-ha256': 'value ha256' }))
      .toEqual({ provenance: { track: { sha256 } }, verdictSha256: sha256, 'private-[REDACTED]': 'value [REDACTED]' });
  });

  it('preserves integral floats and exact integers in extracted and isolated TOML', () => {
    const raw = provider('weights = [1, 1.0, 1e3, 1.5, 9223372036854775807]');
    write(local('source/config.toml'), raw);
    createIsolatedCodexHome({ sourceCodexHome: local('source'), targetDir: local('isolated'), model: 'demo' });
    const providers = (text: string) => parse(text, { integersAsBigInt: true }).model_providers;
    expect.soft(providers(extractActiveProviderBlock(raw).providerBlock)).toEqual(providers(raw));
    expect(providers(read(local('isolated/config.toml')))).toEqual(providers(raw));
  });

  it.each(['query_params', 'http_headers', 'env_http_headers'])('requires a TOML table for %s even with valid auth', field => {
    write(local('config.toml'), provider('experimental_bearer_token = "fixture-value"\n' + field + ' = 2025-10-01'));
    expect(dockerAccess(root)).toBe(false);
  });
});

it.each(['protectedBaseline', 'protectedObserved'])('allows private field names only for file digests in %s', name => {
  const hashes = { threadId: 'a'.repeat(64), repoDir: '100755:' + 'b'.repeat(64), socketPath: 'c'.repeat(64),
    'threadId.txt': 'd'.repeat(64) };
  expect(publicOutput({ threadId: 'private', repoDir: 'private', nested: { socketPath: 'private' },
    [name]: { ...hashes, codexHomeDir: 'private', rawJsonlPath: { threadId: hashes.threadId } } }))
    .toEqual({ nested: {}, [name]: hashes });
});

it('splits native codex-cli schema from external harnesses with args and resumeArgs', () => {
  const native = builtInDefinition('codex-cli');
  expect('args' in native).toBe(false);
  expect('resumeArgs' in native).toBe(false);
  expect('fields' in native).toBe(false);
  expect(isExternalHarness(native)).toBe(false);
  expect(HarnessSchema.safeParse({ ...native, id: 'fixture', executable: 'fixture' }).success).toBe(false);
  for (const id of ['claude-code', 'opencode'] as const) {
    const ext = builtInDefinition(id);
    expect(isExternalHarness(ext)).toBe(true);
    expect(ext.args.length).toBeGreaterThan(0);
    expect(ext.resumeArgs.length).toBeGreaterThan(0);
  }
  const dir = local('legacy-native');
  const saved = saveHarness(dir, native);
  const config = {} as Parameters<typeof runHarness>[1]['config'];
  expect(runHarness(dir, { config, ...saved })).toEqual(native);
  fs.writeFileSync(path.join(dir, 'harness.json'), JSON.stringify({ ...native, args: ['exec'], resumeArgs: ['resume', '{{sessionId}}'] }));
  expect(() => runHarness(dir, { config, ...saved })).toThrow();
});

it.each(['openai', 'codex', '--model'])('loads and fingerprints built-ins independently of provider value %s', placeholder => {
  const native = builtInDefinition('codex-cli');
  write(local('personal/.codex/config.toml'), provider('experimental_bearer_token = "' + placeholder + '"'));
  const check = `
    await import('./src/agent-cli.ts');
    const { builtInDefinition, HarnessSchema, portableHarness, runHarness, saveHarness } = await import('./src/core/harness-registry.ts');
    const record = builtInDefinition('codex-cli');
    const external = builtInDefinition('claude-code');
    const saved = saveHarness(process.env.HOME, record);
    const loaded = runHarness(process.env.HOME, { config: {}, ...saved });
    const nativeCustom = { ...record, id: 'fixture', executable: 'fixture', displayName: 'Fixture' };
    const custom = { ...external, id: 'fixture', executable: 'fixture', displayName: 'Fixture ' + process.argv[1] };
    const portable = portableHarness(loaded, process.env.HOME);
    const edited = portableHarness({ ...loaded, displayName: custom.displayName }, process.env.HOME);
    console.log(JSON.stringify({ loaded, portable, edited: edited.displayName,
      digest: saved.harnessDigest,
      nativeAccepted: HarnessSchema.safeParse(nativeCustom).success,
      accepted: HarnessSchema.safeParse(custom).success }));
  `;
  const result = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', check, '--', placeholder],
    { encoding: 'utf8' });
  expect(JSON.parse(result)).toEqual({ loaded: native, portable: native, edited: 'Fixture [REDACTED]',
    digest: harnessDigest(native), nativeAccepted: false, accepted: false });
});

function options(): TurnOptions {
  return { cwd: root, codexHome: local('isolated'), prompt: 'Work', model: 'demo', timeoutSec: 5, sandbox: 'workspace-write' };
}

const answer = { id: 'a', type: 'agentMessage', phase: 'final_answer', text: 'Done' };
const command = { id: 'c', type: 'commandExecution', command: 'pwd', status: 'completed', exitCode: 0 };
function appServer(items: object[], question?: string) {
  const program = `#!${process.execPath}
    const send = value => console.log(JSON.stringify(value));
    const scope = { threadId: 'thread', turnId: 'turn' };
    const question = ${JSON.stringify(question)};
    const complete = () => {
      send({ method: 'item/completed', params: { ...scope, item: ${JSON.stringify(answer)} } });
      send({ method: 'turn/completed', params: { ...scope, turn: {
        id: 'turn', status: 'completed', items: ${JSON.stringify(items)}
      } } });
    };
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { method, id, result } = JSON.parse(line);
      if (method === 'initialize') send({ id, result: {} });
      if (method === 'thread/start') send({ id, result: { thread: { id: 'thread' } } });
      if (method === 'turn/start') {
        send({ id, result: { turn: { id: 'turn', status: 'inProgress' } } });
        if (!question) complete();
        else send({ id: 'q', method: 'item/tool/requestUserInput', params: {
          ...scope, questions: [{ id: 'q1', question, isSecret: false }]
        } });
      }
      if (id === 'q' && result) complete();
    });
  `;
  fs.writeFileSync(local('codex'), program, { mode: 0o700 });
  vi.stubEnv('PATH', root);
  const ask = vi.fn(async (_question: string) => 'OK');
  const events: Record<string, unknown>[] = [];
  const run = runCodexTurn({ ...options(), transport: 'app-server', onUserInput: ask, onEvent: e => events.push(e) });
  return { run, ask, events };
}

describe('native turn reconciliation', () => {
  it.each([command, { id: 'p', type: 'agentMessage', text: 'Starting.' }])(
    'keeps a live final answer when the terminal snapshot supplies an earlier $type', async earlier => {
      const { run, events } = appServer([earlier, answer]);
      const result = await run;
      expect(result).toMatchObject({ ok: true, finalMessage: 'Done', exitCode: 0 });
      expect(events.filter(e => e.type === 'item.completed')).toHaveLength(2);
      expect(result.commands).toHaveLength(earlier === command ? 1 : 0);
    });

  it('still retires a live reply when the snapshot ends in an action', async () => {
    expect(await appServer([answer, command]).run).toMatchObject({ ok: false, finalMessage: '' });
  });

  it.each(['    ', '\t'])('preserves indented Markdown in user input requests %#', async indent => {
    const text = indent + 'console.log("example")\n\nPlease approve this plan.';
    const { run, ask } = appServer([answer], text);
    expect((await run).ok).toBe(true);
    expect(ask.mock.calls[0][0]).toBe(text);
  });

  it('rejects a whitespace-only native question', async () => {
    const { run, ask } = appServer([answer], '  \t  ');
    expect((await run).ok).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });
});

const start = { type: 'thread.started', thread_id: 'session' };
const reply = (text: string) => ({ type: 'item.completed', item: { type: 'agent_message', text } });
const usage = { input_tokens: 2400, output_tokens: 20 };
const end = { type: 'turn.completed', usage };
const success = { ...managed.emptyProcess, exitCode: 0 };
const normalized = checkHarness(manifest);
function model(spec = normalized) {
  return ModelSchema.parse(modelRecord('demo', spec.protocol, 'https://fixture.invalid')) as HarnessModel;
}
it.each(['exec', 'normalized-jsonl'])('rejects malformed item envelopes and drains terminal usage on %s', async mode => {
  const run = mode === 'exec' ? runCodexTurn :
    externalHarness(normalized, model(), { dir: root, armId: 'fixture', docker: true }).runTurn;
  for (const type of ['item.started', 'item.completed']) {
    for (const item of [null, undefined, [], {}, { type: 1 }, { type: '   ' }]) {
      const send = (line: (value: string) => void) => {
        for (const event of [start, reply('Starting.'), { type, item }, end]) line(JSON.stringify(event));
      };
      vi.spyOn(managed, 'spawnManaged').mockImplementationOnce(async opts => { send(opts.onStdoutLine!); return success; });
      vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, line) => { send(line); return success; });
      expect(await run(options()), JSON.stringify({ type, item })).toMatchObject({
        ok: false, protocolError: true, finalMessage: '', usage: { totalTokens: 2420 },
      });
    }
  }
});

it('retains every checked signature across a full cache refresh and a 257-workflow launch', async () => {
  fs.mkdirSync(local('bin'));
  fs.writeFileSync(local('bin/check'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  vi.stubEnv('DAYTWOBENCH_TOOL_SAMPLE', local('bin'));
  const probe = vi.spyOn(offline, 'runOfflineProbe').mockResolvedValue(null);
  const batch = Array.from({ length: 257 }, (_, i) => WorkflowRuntimeSchema.parse({
    tools: [{ id: 'sample', kind: 'bin-dir' }],
    readinessChecks: [{ id: 'check', tool: 'sample', command: 'check', args: [i.toString(36)] }],
  }));
  const ready = (runtime: typeof batch[number]) => runtimeReadiness(root, structuredClone(runtime), 'seatbelt').ready;
  for (const runtime of batch.slice(0, 256)) await inspectRuntime(root, runtime, 'seatbelt');
  expect(ready(batch[0])).toBe(true);
  await inspectRuntime(root, batch[255], 'seatbelt', true);
  expect.soft(ready(batch[0])).toBe(true);
  await inspectRuntime(root, batch[256], 'seatbelt');
  expect(probe).toHaveBeenCalledTimes(258);
  expect.soft(batch.every(ready)).toBe(true);
  fs.appendFileSync(local('bin/check'), '\n');
  expect(ready(batch[256])).toBe(false);
});

it('keeps current readiness evidence when a probe for a replaced tool finishes late', async () => {
  fs.mkdirSync(local('bin'));
  fs.writeFileSync(local('bin/check'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  vi.stubEnv('DAYTWOBENCH_TOOL_SAMPLE', local('bin'));
  const runtime = WorkflowRuntimeSchema.parse({
    tools: [{ id: 'sample', kind: 'bin-dir' }],
    readinessChecks: [{ id: 'check', tool: 'sample', command: 'check' }],
  });
  const stale = Promise.withResolvers<null>();
  vi.spyOn(offline, 'runOfflineProbe').mockReturnValueOnce(stale.promise).mockResolvedValue(null);
  const first = inspectRuntime(root, runtime, 'seatbelt');
  fs.appendFileSync(local('bin/check'), '\n');
  await inspectRuntime(root, runtime, 'seatbelt');
  stale.resolve(null);
  await first;
  expect(runtimeReadiness(root, runtime, 'seatbelt').ready).toBe(true);
});

describe('production releases', () => {
  it.each(['parser', 'zod'])('detects a missing %s runtime entry before startup', async dependency => {
    const dir = releasePath(root, (await promote(root)).releaseId);
    const doctor = () => JSON.parse(execFileSync(process.execPath, ['daytwobench', 'doctor'], { cwd: dir, encoding: 'utf8' }));
    expect(doctor()).toMatchObject({ built: true, dependencies: true, ready: true });
    if (dependency === 'parser') {
      const manifest = path.join(dir, 'dist/runtime-files.json');
      fs.chmodSync(manifest, 0o600);
      write(manifest, JSON.stringify(JSON.parse(read(manifest)).filter((f: string) => f !== 'core/parsers.js')));
      fs.unlinkSync(path.join(dir, 'dist/core/parsers.js'));
    } else {
      const zod = path.join(dir, 'node_modules/zod');
      fs.unlinkSync(path.join(zod, JSON.parse(read(path.join(zod, 'package.json'))).exports['.'].import));
    }
    expect(doctor()).toMatchObject({ ready: false, built: dependency !== 'parser', dependencies: dependency !== 'zod' });
  });

  it('ships the original parser license texts with each promoted build', async () => {
    const dir = releasePath(root, (await promote(root)).releaseId);
    const notices = read('THIRD_PARTY_NOTICES.md');
    for (const dependency of ['smol-toml', 'mdast-util-from-markdown', '@babel/parser', 'adm-zip', 'exogent']) {
      const folder = fs.realpathSync(path.join(process.cwd(), 'node_modules', dependency));
      const licenseName = fs.readdirSync(folder).find(name => /^licen[sc]e$/i.test(name));
      expect(licenseName, dependency).toBeTruthy();
      expect.soft(notices.includes(read(path.join(folder, licenseName!)).trim()), dependency).toBe(true);
    }
    const micromarkEntry = fs.readdirSync(path.join(process.cwd(), 'node_modules/.pnpm')).find(name => name.startsWith('micromark@'))!;
    const micromarkDir = path.join(process.cwd(), 'node_modules/.pnpm', micromarkEntry, 'node_modules/micromark');
    const micromarkLic = fs.readdirSync(micromarkDir).find(name => /^licen[sc]e$/i.test(name))!;
    expect.soft(notices.includes(read(path.join(micromarkDir, micromarkLic)).trim()), 'micromark').toBe(true);
    expect.soft(notices).toContain('@yarnpkg/parsers 3.1.0 (BSD-2-Clause)');
    expect.soft(notices).toContain('Redistribution and use in source and binary forms');
    expect.soft(notices).toContain('THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS');
    expect(read(path.join(dir, 'THIRD_PARTY_NOTICES.md'))).toBe(notices);
  });
});

it('rejects browser-restricted ports before discovery and suggests a usable alternative', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const port of [1, 22, 53, 77, 389, 427, 4190, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]) {
    expect(parsePort(port), String(port)).toBeUndefined();
    expect(parsePort('00' + port)).toBeUndefined();
  }
  for (const port of [4179, 4180, 4189, 5999, 6001, 6664, 6670, 65535]) expect(parsePort(port)).toBe(port);
  await expect(ensureStudio({ root, port: 6000 }, true)).rejects.toMatchObject({
    code: 'invalid_input', message: expect.stringMatching(/browser|4179/i),
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([['--port', '6000'], ['--port=6667']])('explains a restricted port in the production CLI (%s)', (...args) => {
  const result = spawnSync(process.execPath, ['daytwobench', 'up', '--data-dir', root, ...args],
    { encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stderr)).toMatchObject({ error: 'invalid_input', message: expect.stringMatching(/browser|4179/i) });
});

const receipts = [
  { name: 'normalized', spec: normalized, lines: [start, reply('Done token'), end] },
  { name: 'Claude', spec: builtInDefinition('claude-code')!, lines: [
    { type: 'assistant', session_id: 'session', message: { id: 'm', usage: { input_tokens: 1200 } } },
    { type: 'result', session_id: 'session', result: 'Done token', usage },
  ] },
  { name: 'OpenCode', spec: builtInDefinition('opencode')!, lines: [
    { type: 'text', sessionID: 'session', part: { text: 'Done token' } },
    { type: 'step_finish', sessionID: 'session', part: { reason: 'stop', tokens: { input: 2400, output: 20 } } },
  ] },
];

const mapped = {
  name: 'mapped', spec: checkHarness({ ...manifest, events: 'mapped-jsonl',
    fields: { sessionId: 'session', text: 'text', inputTokens: 'bill.custom_tokens', outputTokens: 'bill.generated' } }),
  lines: [{ session: 'session', text: 'Done token', bill: { custom_tokens: 2400, generated: 20 } }],
};

describe('usage with a credential matching protocol keys', () => {
  it.each([...receipts, mapped])('accounts for $name receipts before filtering the message', ({ spec, lines }) => {
    registerProviderSecrets(provider('experimental_bearer_token = "token"'));
    const progress = vi.fn();
    const events: unknown[] = [];
    const stream = new HarnessEvents(spec, null, e => events.push(e), root, progress);
    for (const line of lines) stream.line(JSON.stringify(line));
    stream.finish(true);
    expect(stream.finalMessage).toBe('Done [REDACTED]');
    expect(stream.errors).toEqual([]);
    expect(stream.usage).toMatchObject({ inputTokens: 2400, outputTokens: 20, totalTokens: 2420 });
    expect(progress).toHaveBeenLastCalledWith(2420);
    expect(events.at(-1)).toMatchObject({ type: 'turn.completed', usage });
    expect(JSON.stringify(events)).not.toContain('Done token');
  });

  it('preserves numeric protocol fields when displaying a saved receipt', () => {
    rememberSecret('token');
    const event = { ...end, 'private-token': 42, text: 'input_tokens' };
    const expected = { ...end, 'private-[REDACTED]': '[REDACTED]', text: 'input_[REDACTED]s' };
    expect.soft(redactValue(event)).toEqual(expected);
    expect(publicOutput(event)).toEqual(expected);
  });

  function fakeDocker(executable: string, lines: object[]) {
    const armDir = local('run/arms/fixture');
    const cwd = path.join(armDir, 'repo');
    for (const dir of [options().codexHome, path.join(cwd, '.git'), path.join(armDir, 'forge/state')]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    write(path.join(armDir, 'forge/forge-cli.mjs'), '// fixture');
    fs.writeFileSync(local('docker'), `#!${process.execPath}
      const cmd = process.argv[2];
      if (cmd === 'info') console.log('linux/amd64');
      else if (cmd === 'image') console.log('linux/amd64 1 sha256:' + 'a'.repeat(64) + ' ${executable}=1.2.3');
      else if (cmd === 'run') process.stdin.once('data', () => {
        for (const event of ${JSON.stringify(lines)}) console.log(JSON.stringify({ type: 'stdout', line: JSON.stringify(event) }));
        process.stdin.destroy();
      });
    `, { mode: 0o700 });
    vi.stubEnv('PATH', root);
    vi.stubEnv('DOCKER_HOST', undefined);
    vi.stubEnv('DAYTWOBENCH_DOCKER_IMAGE', undefined);
    return { cwd, docker: { studioRoot: root, armDir } };
  }

  it.each(receipts)('preserves $name accounting through Docker stdout', async ({ spec, lines }) => {
    const { cwd } = fakeDocker(spec.executable, lines);
    vi.stubEnv('D2B_FIXTURE_API_KEY', 'token');
    const progress = vi.fn();
    const run = externalHarness(spec, model(spec), { dir: local('run'), armId: 'fixture', docker: true });
    const result = await run.runTurn({ ...options(), cwd, onUsageProgress: progress });
    expect(result).toMatchObject({ ok: true, finalMessage: 'Done [REDACTED]', usage: { totalTokens: 2420 } });
    expect(progress).toHaveBeenLastCalledWith(2420);
  });

  it('validates native Docker decimal counts before filtering matching text', async () => {
    const count = '000000002400';
    const terminal = { ...end, usage: { input_tokens: count, output_tokens: '20', note: count } };
    const context = fakeDocker('codex', [start, reply('Done ' + count), terminal]);
    write(local('isolated/config.toml'), provider('experimental_bearer_token = "' + count + '"'));
    const progress = vi.fn(), events: unknown[] = [];
    const result = await runCodexTurn({ ...options(), ...context, onUsageProgress: progress, onEvent: e => events.push(e) });
    expect(result).toMatchObject({ ok: true, finalMessage: 'Done [REDACTED]', usage: { totalTokens: 2420 } });
    expect(events.at(-1)).toEqual(end);
    expect(progress).toHaveBeenLastCalledWith(2420);
  });

  it('rejects an invalid normalized receipt even when the credential matches a counter name', async () => {
    const { cwd } = fakeDocker(normalized.executable, [start, reply('Done'), { ...end, usage: { input_tokens: -1 } }]);
    vi.stubEnv('D2B_FIXTURE_API_KEY', 'token');
    const run = externalHarness(normalized, model(), { dir: local('run'), armId: 'fixture', docker: true });
    expect(await run.runTurn({ ...options(), cwd })).toMatchObject({ ok: false, protocolError: true, finalMessage: '' });
  });

  it('keeps numeric usage keys across split response frames while masking arbitrary keys and text', async () => {
    write(local('config.toml'), provider('experimental_bearer_token = "token"'));
    const data = JSON.stringify({ usage, text: 'input_tokens', 'private-token': 42, metadata: { input_tokens: 'token' } })
      .replace('"input_tokens":2400', '"input_\\u0074okens" : 2400');
    const stream = new ReadableStream({ start(controller) {
      for (const char of data) controller.enqueue(Buffer.from(char));
      controller.close();
    } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream)));
    const frames: string[] = [];
    const bridge = new ModelBridge(dockerProvider(root), async frame => {
      if (typeof frame.data === 'string') frames.push(frame.data);
    });
    await bridge.handle({ id: 1, type: 'request', method: 'POST', body: '{}', path: '/responses' });
    expect(JSON.parse(frames.join(''))).toEqual({
      usage, text: 'input_[REDACTED]s', 'private-[REDACTED]': 42, metadata: { 'input_[REDACTED]s': '[REDACTED]' },
    });
  });
});
