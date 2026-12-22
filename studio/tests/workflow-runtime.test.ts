import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentCommand } from '../src/agent-cli.js';
import { loadWorkflow, pinWorkflow, prepareWorkflowDraft, workflowDigest, WorkflowSchema } from '../src/adapters/declarative.js';
import { checkAdapterReadiness, getAdapterReadiness } from '../src/adapters/registry.js';
import { agentProcessEnv, providerSettings } from '../src/core/codex-runner.js';
import type { TurnOptions } from '../src/core/harness.js';
import { publicJson } from '../src/core/public-output.js';
import { ToolStore } from '../src/core/tools.js';
import { workflowExample } from '../src/core/workflow-example.js';
import { WorkflowRuntimeSchema, readiness, workflowEnvironment } from '../src/core/workflow-runtime.js';
import { createStudioServer } from '../src/server/index.js';
import { makeTrack, runInput, ScriptedCodex, write } from './bench-fixture.js';

let root: string;
let server: Server | undefined;
const here = (...parts: string[]) => path.join(root, ...parts);
const compiler = { id: 'fixture-bin', kind: 'bin-dir', prependPath: true, envVar: 'FIXTURE_BIN',
  description: 'Install the offline checker.', requiredFiles: ['verify-local'] };
const data = { id: 'fixture-data', kind: 'data-dir', envVar: 'FIXTURE_DATA', requiredPaths: ['schemas'], requiredFiles: ['schemas/version'] };
const probe = { id: 'version', tool: compiler.id, command: 'verify-local', args: ['--offline', 'a b', '$(exit 7);*'], timeoutMs: 1500 };
const runtime = { env: { ATOMIC_OFFLINE: '1' }, tools: [compiler, data], readinessChecks: [probe] };
const base = { ...workflowExample, id: 'offline-checker', displayName: 'Offline checker', assets: [] };
const pinned = (value: unknown = runtime) => {
  const fields = { ...base, runtime: value };
  return { ...fields, pin: workflowDigest(new Map(), fields) };
};
function install(value: unknown = runtime) {
  const file = here('workflows', 'custom', base.id, 'workflow.json');
  write(file, JSON.stringify(pinned(value)));
  return loadWorkflow(path.dirname(file), 'custom');
}
const context = () => ({ studioRoot: root, runDir: here('runs', 'test'),
  armDir: here('runs', 'test', 'arm'), repoDir: here('runs', 'test', 'arm', 'repo') });
const validProbe = [
  '#!/bin/sh', 'set -eu', 'test "$ATOMIC_OFFLINE" = 1', 'test "$#" = 3', 'test "$1" = --offline',
  'test "$2" = "a b"', "test \"$3\" = '$(exit 7);*'", 'test "$(command -v verify-local)" = "$FIXTURE_BIN/verify-local"',
  'test "$(cat "$FIXTURE_DATA/schemas/version")" = 4', 'test "$HOME" = "$PWD"',
  'test -z "$(ls -A "$HOME")"', 'test -z "${SHOULD_NOT_INHERIT-}"',
  'if touch "$FIXTURE_BIN/bad" 2>/dev/null; then exit 21; fi',
  'if touch "$FIXTURE_DATA/bad" 2>/dev/null; then exit 22; fi',
  'printf "%s\\n" "$FIXTURE_BIN" "$FIXTURE_DATA"', 'echo DO_NOT_RELAY >&2', '',
].join('\n');
function executable(script = validProbe) {
  const file = here('my bin', probe.command);
  write(file, script);
  fs.chmodSync(file, 0o700);
  return file;
}
function files() {
  executable();
  write(here('my data', 'schemas', 'version'), '4');
}
function bind() {
  const store = new ToolStore(root);
  store.set(compiler.id, here('my bin'));
  store.set(data.id, here('my data'));
  return store;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-tool-test-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  vi.stubEnv('SHOULD_NOT_INHERIT', 'sentinel');
});
afterEach(() => {
  server?.closeAllConnections(); server?.close(); server = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { force: true, recursive: true });
});

describe('portable runtime declaration', () => {
  it('rejects workflow IDs that cannot survive redaction or safe object storage', async () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    for (const id of ['token', 'secret', 'constructor', 'prototype', '__proto__']) {
      expect.soft(WorkflowSchema.safeParse({ ...pinned(), id }).success, id).toBe(false);
      await expect.soft(studio.workflows.createDraft({ ...workflowExample, id }), id).rejects.toThrow();
    }
    await studio.workflows.createDraft({ ...workflowExample, id: 'workflow-2' });
    const run = studio.createRun({ ...runInput, arms: ['workflow-2'] });
    expect(studio.store.loadState(run.runId)?.arms['workflow-2'].armId).toBe('workflow-2');
  });

  it('preserves the package and file-free draft digests when runtime options are omitted', () => {
    expect(pinWorkflow('workflows/example')).toBe('ab043e793b67ddd67b55b480cb500052ed7b09c431f917286382d98e92123955');
    // Changing the example ID intentionally changes the content, never the algorithm.
    const draft = prepareWorkflowDraft(workflowExample);
    expect(draft).not.toHaveProperty('runtime');
    expect(draft.pin).toBe('845ffe7324c502a96b328335d69413003e13935f6e07d0efb86c1b04d8f021a2');
    expect(() => prepareWorkflowDraft({ ...workflowExample, runtime })).toThrow();
    expect(pinned().pin).not.toBe(pinned({ ...runtime, env: { ATOMIC_OFFLINE: '0' } }).pin);
    expect(pinned().pin).not.toBe(workflowDigest(new Map(), base));
  });

  it('prints a portable, pinnable package example without touching the local registry', async () => {
    const example = await agentCommand(['workflow-template', '--runtime']) as typeof base;
    const packageDir = here(example.id);
    write(path.join(packageDir, 'workflow.json'), JSON.stringify(example));
    const pin = pinWorkflow(packageDir);
    expect(WorkflowSchema.parse({ ...example, pin }).runtime?.tools?.[0].kind).toBe('bin-dir');
    expect(fs.existsSync(here('.local'))).toBe(false);
    expect(() => prepareWorkflowDraft(example)).toThrow();
    await expect(agentCommand(['tools', 'list', '--runtime'])).rejects.toThrow(/workflow-template/);
  });

  it('rejects reserved keys in both static switches and exported directory names', () => {
    for (const key of ['PATH', 'home', 'CODEX_HOME', 'CODEX_API', 'NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES',
      'LD_PRELOAD', 'GIT_SSH_COMMAND', 'BASH_ENV', 'ENV', 'ZDOTDIR', 'SHELL', 'DAYTWOBENCH_TOOL_BAD',
      'FORGE_CLI', 'ISSUE_STORE_PATH', 'OPENAI_API_KEY', 'TMPDIR', 'HTTP_PROXY', 'node_path',
      'MY_PASSWORD', 'AWS_SECRET_ACCESS_KEY', '__proto__', 'constructor', 'not-valid', '8BAD', 'A\nB']) {
      expect(WorkflowRuntimeSchema.safeParse({ env: { [key]: 'x' } }).success, key).toBe(false);
      expect(WorkflowRuntimeSchema.safeParse({ tools: [{ ...compiler, envVar: key }] }).success, key).toBe(false);
    }
  });

  it('rejects credentials, absolute host paths, shell switches and filesystem traversal', () => {
    for (const value of ['/Users/person/sdk', '/tmp/private', '/opt/compiler', 'C:\\bin', '~/bin', '$HOME/bin', 'file:///srv/tools',
      '/', '//server/folder', '\\/opt\\/local', '`/opt/compiler`', 'abc\u0085xyz',
      '--executable=/usr/bin/id', 'Bearer dummycredential', 'sk-123456789123456789', 'x\ny']) {
      expect(WorkflowRuntimeSchema.safeParse({ env: { MODE: value } }).success, value).toBe(false);
      expect(WorkflowRuntimeSchema.safeParse({ ...runtime, readinessChecks: [{ ...probe, args: [value] }] }).success, value).toBe(false);
    }
    for (const command of ['../x', 'bin/tool', 'cmd\\tool', '/bin/sh', './x', '..', '.', 'x;y', 'a b', 'x\0', '-x', '$(id)']) {
      expect(WorkflowRuntimeSchema.safeParse({ ...runtime, readinessChecks: [{ ...probe, command }] }).success, command).toBe(false);
    }
    for (const value of ['../a', 'a/../b', 'a//b', 'C:\\bin', '/var/data', 'a/.git/secret', 'a/.codex/auth.json']) {
      expect(WorkflowRuntimeSchema.safeParse({ tools: [{ ...compiler, requiredFiles: [value] }] }).success, value).toBe(false);
      expect(WorkflowRuntimeSchema.safeParse({ tools: [{ ...data, requiredPaths: [value] }] }).success, value).toBe(false);
    }
    for (const value of ['Read /etc/config', 'Set a path at /usr/lib', 'Read C:\\host\\dir', 'Export --sdk=/srv/sdk']) {
      expect(WorkflowSchema.safeParse({ ...pinned(), description: value }).success, value).toBe(false);
    }
  });

  it('validates limits, references, uniqueness, platform declarations and exact fields', () => {
    for (const entry of [{ hooks: [] }, { install: 'curl' }, { tools: [{ ...data, prependPath: false }] },
      { tools: [{ ...compiler, description: 'x'.repeat(513) }] }, { tools: [{ ...compiler, id: '../bad' }] },
      { tools: [{ ...compiler, path: '/usr/bin' }] }, { tools: [compiler, compiler] },
      { tools: [compiler], env: { FIXTURE_BIN: 'ignored' } }, { sandboxes: [] }, { sandboxes: ['other'] },
      { sandboxes: ['docker', 'docker'] }, { readinessChecks: [probe] },
      { ...runtime, readinessChecks: [{ ...probe, tool: data.id }] }, { ...runtime, readinessChecks: [probe, probe] },
      { ...runtime, readinessChecks: [{ ...probe, timeoutMs: 10001 }] }, { ...runtime, readinessChecks: [{ ...probe, timeoutMs: 0 }] },
      { ...runtime, readinessChecks: [{ ...probe, shell: true }] }, { ...runtime, readinessChecks: [{ ...probe, args: ['../outside'] }] },
      { tools: Array.from({ length: 17 }, (_, i) => ({ id: 't' + i, kind: 'bin-dir' })) },
      { ...runtime, readinessChecks: Array.from({ length: 9 }, (_, i) => ({ ...probe, id: 'c' + i })) }]) {
      expect(WorkflowRuntimeSchema.safeParse(entry).success, JSON.stringify(entry)).toBe(false);
    }
  });
});

describe('machine-local tool bindings and offline execution', () => {
  it('stores private bindings with explicit precedence, fallback, read protection and no paths in public output', () => {
    files();
    const store = new ToolStore(root, { DAYTWOBENCH_TOOL_FIXTURE_BIN: here('my data') });
    expect(store.resolve(compiler.id)).toMatchObject({ source: 'environment', valid: true, directory: here('my data') });
    expect(store.set(compiler.id, here('my bin'))).toEqual({ id: compiler.id, source: 'binding', bound: true, valid: true });
    const config = here('.local/tools/bindings.json');
    expect(fs.statSync(config).mode & 0o777).toBe(0o600);
    expect(store.resolve(compiler.id).directory).toBe(here('my bin'));
    expect(JSON.stringify(store.list())).not.toContain(root);
    expect(publicJson({ text: here('my bin', 'cli'), [here('my data')]: 'x' }, root)).not.toMatch(/my bin|my data/);
    expect(store.unset(compiler.id)).toMatchObject({ source: 'environment', valid: true });
    expect(() => store.unset(compiler.id)).toThrow();
    fs.unlinkSync(config);
    fs.symlinkSync(here('my data/schemas/version'), config);
    expect(() => store.list()).toThrow(/registry/);
    expect(() => store.set(compiler.id, here('my bin'))).toThrow(/registry/);
    expect(fs.readFileSync(here('my data/schemas/version'), 'utf8')).toBe('4');
  });

  it('rechecks tool files when an external hard link leaves the directory untouched', () => {
    files();
    write(here('my bin/helper'), 'helper data');
    const store = bind();
    expect(store.resolve(compiler.id).valid).toBe(true);
    const directory = here('my bin');
    const before = fs.statSync(directory);
    const outside = here('external-alias');
    fs.linkSync(here('my bin/helper'), outside);
    expect(fs.statSync(directory).mtimeMs).toBe(before.mtimeMs);
    expect(store.resolve(compiler.id)).toMatchObject({ bound: true, valid: false });
    expect(getAdapterReadiness(root, install()).missingTools)
      .toEqual([expect.objectContaining({ id: compiler.id, reason: 'unsafe_directory' })]);
    fs.unlinkSync(outside);
    expect(store.resolve(compiler.id).valid).toBe(true);
  });

  it.each(['.claude', '.OpenCode'])('keeps %s out of local and environment tool bindings', name => {
    const folder = here(name, 'bin');
    fs.mkdirSync(folder, { recursive: true });
    const store = new ToolStore(root, { DAYTWOBENCH_TOOL_LOCAL: folder });
    expect(() => store.set('local', folder)).toThrow(/dedicated/);
    expect(store.resolve('local')).toMatchObject({ source: 'environment', bound: true, valid: false });
    expect(fs.readdirSync(folder)).toEqual([]);
  });

  it('rejects forbidden directories, links, traversal and a symlink inserted after a good check', async () => {
    files();
    const store = bind();
    fs.symlinkSync(here('my bin'), here('linked'));
    fs.mkdirSync(here('hardlink'));
    fs.linkSync(here('my bin/verify-local'), here('hardlink/shared'));
    expect(() => store.set('shared', here('hardlink'))).toThrow(/dedicated/);
    fs.unlinkSync(here('hardlink/shared'));
    for (const dir of [root, '/', 'relative', here('my bin') + '/../my bin', here('linked'), here('my bin/verify-local'),
      here('my\nbin'), here('.codex'), here('runs/sdk'), here('.local/tools'), here('.ssh'), here('keys')]) {
      if (['.codex', 'runs/sdk', '.ssh'].some(s => dir.endsWith(s))) fs.mkdirSync(dir, { recursive: true });
      if (dir.endsWith('/keys')) write(path.join(dir, 'auth.json'), '{}');
      expect(() => store.set('my-tool', dir), dir).toThrow(/dedicated/);
    }
    expect(() => store.set('../bad', here('my bin'))).toThrow();
    const a = install();
    expect(getAdapterReadiness(root, a).reasonCode).toBe('unchecked');
    fs.symlinkSync(here('my bin/verify-local'), here('my data/schemas/linked'));
    const bad = await checkAdapterReadiness(root, a);
    expect(bad.missingTools).toMatchObject([{ id: data.id, reason: 'unsafe_directory' }]);
    expect(() => a.getRuntimeEnv(context())).toThrow();
    expect(JSON.stringify(bad)).not.toContain(root);
  });

  it('denies outbound loopback and reads outside the declared roots even for a verified executable', async () => {
    let reached = false;
    server = createServer((_request, res) => { reached = true; res.end(); });
    server.on('connection', () => { reached = true; });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const outside = here('not-declared.txt');
    write(outside, 'fixture');
    files();
    bind();
    executable([
      '#!/usr/bin/env node',
      'const fs = require("node:fs"), net = require("node:net");',
      'try { fs.readFileSync(' + JSON.stringify(outside) + '); process.exit(2); } catch {}',
      'const socket = net.connect(' + port + ', "127.0.0.1", () => process.exit(3));',
      'socket.once("error", () => process.exit(0));',
    ].join('\n'));
    const status = await checkAdapterReadiness(root, install());
    expect(status.failedChecks).toEqual([]);
    expect(status.ready).toBe(true);
    expect(reached).toBe(false);
  });

  it('does not execute a probe for an unverified manifest or an unsupported isolation mode', async () => {
    files();
    bind();
    const a = install();
    const probeModule = await import('../src/core/offline.js');
    const spy = vi.spyOn(probeModule, 'runOfflineProbe');
    expect((await checkAdapterReadiness(root, a, 'docker', true)).reasonCode).toBe('docker_tools');
    write(path.join(a.source, 'workflow.json'), JSON.stringify({ ...a.workflow, displayName: 'Unverified changes' }));
    expect((await checkAdapterReadiness(root, a, 'seatbelt', true)).reasonCode).toBe('integrity');
    expect(spy).not.toHaveBeenCalled();
  });

  it('does not trust or leak stale, deleted or linked environment bindings', async () => {
    files();
    vi.stubEnv('DAYTWOBENCH_TOOL_FIXTURE_BIN', here('my bin'));
    vi.stubEnv('DAYTWOBENCH_TOOL_FIXTURE_DATA', here('my data'));
    const a = install();
    expect((await checkAdapterReadiness(root, a)).ready).toBe(true);
    const store = new ToolStore(root);
    const local = here('override');
    fs.mkdirSync(local);
    store.set(compiler.id, local);
    fs.rmdirSync(local);
    expect(store.resolve(compiler.id)).toEqual({ id: compiler.id, source: 'binding', valid: false, bound: true });
    expect(getAdapterReadiness(root, a).missingTools[0].reason).toBe('unsafe_directory');
    expect(store.unset(compiler.id).source).toBe('environment');
    expect((await checkAdapterReadiness(root, a)).ready).toBe(true);
    const output = publicJson({ report: 'found: ' + here('my bin/verify-local'), toolBoundary: { staticEnv: { x: 'not-for-output' } } }, root);
    expect(output).not.toMatch(/my bin|not-for-output|toolBoundary/);
  });

  it('runs literal checks in an empty offline home and injects tool directories without granting writes', async () => {
    const a = install();
    expect(getAdapterReadiness(root, a)).toMatchObject({ ready: false, digestMatched: true,
      reasonCode: 'missing_tools', missingTools: [{ id: compiler.id, reason: 'unbound', description: compiler.description }, { id: data.id }] });
    files();
    bind();
    expect(() => a.getRuntimeEnv(context())).toThrow(/offline/);
    const statuses = await Promise.all([checkAdapterReadiness(root, a), checkAdapterReadiness(root, a)]);
    expect(statuses[0]).toMatchObject({ ready: true, digestMatched: true, failedChecks: [], missingTools: [], supportedSandboxes: ['seatbelt'] });
    expect(statuses[0]).toEqual(statuses[1]);
    expect(JSON.stringify(statuses)).not.toMatch(/DO_NOT_RELAY|my bin|my data/);
    expect(fs.existsSync(here('my bin/bad')) || fs.existsSync(here('my data/bad'))).toBe(false);
    const result = a.getRuntimeEnv(context());
    expect(result.addDirs).toEqual([]);
    expect(result.env).toMatchObject({ FIXTURE_BIN: here('my bin'), FIXTURE_DATA: here('my data'), ATOMIC_OFFLINE: '1' });
    expect(result.env.PATH?.split(path.delimiter)[0]).toBe(here('my bin'));
    const { repoDir } = context();
    const home = here('home');
    fs.mkdirSync(home);
    fs.mkdirSync(repoDir, { recursive: true });
    const opts = { ...result, codexHome: home, cwd: repoDir, sandbox: 'workspace-write' } as TurnOptions;
    expect(agentProcessEnv(opts).PATH).toBe(process.env.PATH);
    expect(providerSettings(opts)).toContain('sandbox_workspace_write.exclude_slash_tmp=true');
    expect(providerSettings(opts)).toContain('shell_environment_policy.set.PATH=' + JSON.stringify(result.env.PATH));
    expect(() => providerSettings({ ...opts, addDirs: [here('my bin')] })).toThrow(/writable/);
    expect(() => workflowEnvironment(root, a.workflow.runtime, 'seatbelt', here('my data'), '')).toThrow(/overlaps/);
    expect(await checkAdapterReadiness(root, a, 'docker')).toMatchObject({ ready: false, reasonCode: 'docker_tools' });
    expect(() => a.getRuntimeEnv({ ...context(), isolationMode: 'docker' })).toThrow(/Docker/);
    expect(getAdapterReadiness(root, install({ sandboxes: ['seatbelt'] }), 'docker').reasonCode).toBe('sandbox_unsupported');
    const switches = install({ env: runtime.env });
    expect(getAdapterReadiness(root, switches, 'docker').supportedSandboxes).toEqual(['seatbelt', 'docker']);
    expect(switches.getRuntimeEnv({ ...context(), isolationMode: 'docker' }).env).toEqual(runtime.env);
  });

  it('keeps default sandbox choices independent of returned status arrays', () => {
    const { supportedSandboxes } = readiness();
    try {
      supportedSandboxes.pop();
      expect(readiness().supportedSandboxes).toEqual(['seatbelt', 'docker']);
    } finally { supportedSandboxes.push('docker'); }
  });

  it('cannot turn a cached probe failure into a pass by editing a previous receipt', async () => {
    files();
    bind();
    const adapter = install();
    executable('#!/bin/sh\nexit 4\n');
    const receipt = await checkAdapterReadiness(root, adapter);
    expect(receipt.failedChecks).toEqual([{ id: probe.id, reason: 'failed' }]);
    receipt.failedChecks[0].id = 'different';
    expect(getAdapterReadiness(root, adapter).failedChecks[0].id).toBe(probe.id);
    receipt.failedChecks.pop();
    expect(getAdapterReadiness(root, adapter)).toMatchObject({ ready: false, reasonCode: 'failed_checks' });
    expect(() => adapter.getRuntimeEnv(context())).toThrow(/offline/);
  });

  it('never authorizes execution when a caller clears the returned failures', async () => {
    files();
    bind();
    const adapter = install();
    executable('#!/bin/sh\nexit 4\n');
    const receipt = await checkAdapterReadiness(root, adapter);
    expect(receipt.failedChecks.pop()).toEqual({ id: probe.id, reason: 'failed' });
    expect(() => adapter.getRuntimeEnv(context())).toThrow(/offline/);
  });

  it('rejects missing content and executables, invalidates stale probe evidence and bounds failed probes', async () => {
    files();
    bind();
    const a = install();
    const check = async () => checkAdapterReadiness(root, a);
    const file = here('my bin/verify-local');
    fs.chmodSync(file, 0o600);
    expect((await check()).failedChecks).toEqual([{ id: probe.id, reason: 'not_executable' }]);
    fs.unlinkSync(file);
    expect((await check()).missingTools[0].reason).toBe('required_file');
    executable('#!/bin/sh\necho DO_NOT_RELAY >&2\nexit 4\n');
    expect((await check()).failedChecks).toEqual([{ id: probe.id, reason: 'failed' }]);
    executable();
    expect((await check()).ready).toBe(true);
    write(here('my data/schemas/version'), '5');
    expect((await check()).ready).toBe(false);
    executable('#!/bin/sh\nexec /bin/sleep 5\n');
    const slow = install({ ...runtime, readinessChecks: [{ ...probe, timeoutMs: 80 }] });
    const start = Date.now();
    expect((await checkAdapterReadiness(root, slow)).failedChecks).toEqual([{ id: probe.id, reason: 'timed_out' }]);
    expect(Date.now() - start).toBeLessThan(2000);
    expect((await check()).reasonCode).toBe('integrity');
  });
});

async function fixture() {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const studio = fake.studio(root);
  install();
  files();
  server = createStudioServer(root, { orchestrator: studio }).server;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = String((server.address() as AddressInfo).port);
  const origin = 'http://127.0.0.1:' + port;
  const call = (cmd: string[], input?: unknown) => agentCommand([...cmd, '--port', port],
    Readable.from([JSON.stringify(input ?? {})]), root) as Promise<any>;
  return { call, studio, fake, origin };
}

describe('local API, agent commands, execution and replay', () => {
  it('protects binding writes with origin, JSON, a strict body and a safe ID', async () => {
    const { call, origin } = await fixture();
    const url = origin + '/api/tools/' + compiler.id;
    const headers = { Origin: origin, 'Content-Type': 'application/json' };
    const body = JSON.stringify({ path: here('my bin') });
    for (const method of ['PUT', 'DELETE', 'POST']) {
      const route = method === 'POST' ? origin + '/api/tools/check' : url;
      expect((await fetch(route, { method, body, headers: { ...headers, Origin: 'https://example.invalid' } })).status).toBe(403);
      expect((await fetch(route, { method, body, headers: { Origin: origin } })).status).toBe(415);
      expect((await fetch(route, { method, body, headers: { 'Content-Type': 'application/json' } })).status).toBe(403);
    }
    const missing = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({ path: here('missing-folder') }) });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ code: 'tool_unsafe_directory' });
    expect((await fetch(url + '/bad', { method: 'PUT', headers, body })).status).toBe(400);
    expect((await fetch(url, { method: 'PUT', headers, body: '{"path":"relative","flag":true}' })).status).toBe(400);
    await expect(call(['tools', 'set', '../bad', here('my bin')])).rejects.toThrow(/valid tool/);
    await expect(call(['tools', 'check', 'no-such-workflow'])).rejects.toThrow(/not found/);
    await expect(call(['tools', 'set', compiler.id, here('my bin') + '/../my data'])).rejects.toThrow(/traversal/);
    await expect(call(['tools', 'list', '--sandbox', 'seatbelt'])).rejects.toThrow(/sandbox/);
    expect((await call(['tools', 'list'])).every((t: any) => !t.bound)).toBe(true);
  });

  it('keeps the initial catalog non-blocking and never treats a pending probe as a pass', async () => {
    const { origin, call } = await fixture();
    bind();
    const spy = vi.spyOn(await import('../src/core/offline.js'), 'runOfflineProbe');
    const cached = async () => (await (await fetch(origin + '/api/adapters')).json()).adapters;
    const rows = await cached();
    expect(rows.find((a: any) => a.id === 'agent-default').vendor.ready).toBe(true);
    expect(rows.find((a: any) => a.id === base.id).vendor).toMatchObject({
      ready: false, reasonCode: 'unchecked', failedChecks: [{ id: 'version', reason: 'not_checked' }],
    });
    expect(spy).not.toHaveBeenCalled();
    expect((await call(['workflows'])).find((a: any) => a.id === base.id).ready).toBe(true);
    expect((await cached()).find((a: any) => a.id === base.id).vendor.ready).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('locks in-use bindings, checks the snapshot before retry and keeps a blocked retry intact', async () => {
    const { origin, studio, fake, call } = await fixture();
    bind();
    fake.scenario = 'onboarding';
    const config = { ...runInput, arms: [base.id], model: 'gpt-6.3-astra', oracleEnabled: false };
    const { runId } = await call(['start', '-'], config);
    await vi.waitFor(async () => expect((await call(['status', runId])).pending).toHaveLength(1), { timeout: 12000 });
    await expect(call(['tools', 'unset', compiler.id])).rejects.toThrow(/in use/);
    await expect(call(['tools', 'set', data.id, here('my bin')])).rejects.toThrow(/in use/);
    expect(await call(['cancel', runId])).toEqual({ ok: true });
    await vi.waitFor(() => expect(studio.isActive(runId)).toBe(false), { timeout: 5000 });
    await call(['tools', 'unset', compiler.id]);
    const before = studio.store.loadState(runId);
    const retry = () => fetch(origin + '/api/runs/' + runId + '/retry', {
      method: 'POST', body: JSON.stringify({ armId: base.id, autoGrade: false }),
      headers: { Origin: origin, 'Content-Type': 'application/json' },
    });
    expect((await retry()).status).toBe(400);
    expect(studio.store.loadState(runId)).toEqual(before);
    expect(studio.isActive(runId)).toBe(false);
    fake.scenario = 'complete';
    await call(['tools', 'set', compiler.id, here('my bin')]);
    expect((await retry()).status).toBe(202);
    await vi.waitFor(() => expect(studio.isActive(runId)).toBe(false), { timeout: 12000 });
    expect((await call(['forge', runId, base.id])).pullRequests[0].state).toBe('merged');
  });

  it('checks launch boundaries, passes real runtime to the agent, and grades without an installed tool', async () => {
    const { call, studio, fake } = await fixture();
    const config = { ...runInput, model: 'gpt-6.3-astra', arms: [base.id] };
    const initial = (await call(['workflows'])).find((a: any) => a.id === base.id);
    expect(initial).toMatchObject({ ready: false, digestMatched: true, reasonCode: 'missing_tools' });
    await expect(call(['start', '-'], config)).rejects.toThrow(/Bind/);
    expect(await call(['tools', 'check'])).toMatchObject({ ready: false, workflows: [{ id: base.id }] });
    for (const [id, dir] of [[compiler.id, 'my bin'], [data.id, 'my data']]) {
      expect(await call(['tools', 'set', id, here(dir)])).toEqual({ id, source: 'binding', bound: true, valid: true });
    }
    expect(await call(['tools', 'check', base.id])).toMatchObject({ ready: true, workflows: [{ id: base.id }] });
    expect(await call(['tools', 'check', base.id, '--sandbox', 'docker'])).toMatchObject({
      ready: false, workflows: [{ reasonCode: 'docker_tools' }],
    });
    const inspected = await call(['inspect', 'workflow', base.id]);
    expect(inspected.readinessBySandbox.docker.ready).toBe(false);
    expect(inspected.vendor.ready).toBe(true);
    expect(JSON.stringify([inspected, await call(['tools', 'list']), await call(['catalog'])])).not.toMatch(/my bin|my data|DO_NOT_RELAY/);
    await expect(call(['start', '-'], { ...config, isolationMode: 'docker' })).rejects.toThrow(/Docker requires compatible/);
    expect(studio.store.listRuns()).toEqual([]);
    expect(await call(['plan', '-'], config)).toMatchObject({ ready: true, started: false });
    const { runId } = await call(['start', '-'], config);
    await vi.waitFor(() => expect(studio.isActive(runId)).toBe(false), { timeout: 15000 });
    expect((await call(['status', runId])).status).toBe('completed');
    const agent = fake.calls.filter(c => !c.blind);
    expect(agent).toHaveLength(2);
    for (const turn of agent) {
      expect(turn.env).toMatchObject({ ATOMIC_OFFLINE: '1', FIXTURE_BIN: here('my bin'), FIXTURE_DATA: here('my data') });
      expect(turn.addDirs).toEqual([expect.stringMatching(/forge\/state$/)]);
      expect(turn.toolBoundary?.readOnlyDirs).toEqual([here('my bin'), here('my data')]);
    }
    expect(fake.calls.filter(c => c.blind).every(c => !c.env?.FIXTURE_BIN)).toBe(true);
    expect((await call(['forge', runId, base.id])).pullRequests[0].state).toBe('merged');
    const run = studio.store.runDir(runId);
    for (const name of ['state.json', 'workflows/' + base.id + '/workflow.json', 'verdict/results.json', 'verdict/REPORT.en.md']) {
      expect(fs.readFileSync(path.join(run, name), 'utf8')).not.toMatch(/my bin|my data|DO_NOT_RELAY/);
    }
    expect(await call(['tools', 'unset', compiler.id])).toMatchObject({ bound: false });
    const before = fake.calls.length;
    await expect(studio.grade(runId, { runRework: true })).rejects.toThrow(/Bind/);
    expect(studio.store.loadState(runId)?.status).toBe('completed');
    expect((await call(['grade-offline', runId])).schemaVersion).toBe(1);
    expect(fake.calls).toHaveLength(before);
  });
});

it('stops readiness probes on cancellation without caching a failure', async () => {
  files();
  bind();
  const adapter = install({ ...runtime, readinessChecks: [probe, { ...probe, id: 'second' }] });
  const controller = new AbortController();
  const child = await import('../src/core/process.js');
  const spawn = vi.spyOn(child, 'spawnManaged').mockImplementation(async () => {
    controller.abort();
    throw new Error('interrupted');
  });
  await expect.soft(checkAdapterReadiness(root, adapter, 'seatbelt', true, controller.signal)).rejects.toThrow();
  expect.soft(spawn).toHaveBeenCalledTimes(1);
  expect.soft(spawn.mock.calls[0][0].abortSignal).toBe(controller.signal);
  expect(getAdapterReadiness(root, adapter).reasonCode).toBe('unchecked');
});

it('forwards launch and retry cancellation to pinned tool probes', async () => {
  files();
  bind();
  install();
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const input = { ...runInput, arms: [base.id] };
  await studio.checkLaunchTools(input);
  const run = studio.createRun(input);
  run.status = 'failed';
  run.arms[base.id].status = 'failed';
  studio.store.saveState(run);
  const signal = AbortSignal.abort(new Error('cancelled probe'));
  const spawn = vi.spyOn(await import('../src/core/process.js'), 'spawnManaged');
  await expect.soft(studio.checkLaunchTools(input, signal)).rejects.toThrow('cancelled probe');
  await expect.soft(studio.checkPinnedTools(run, signal)).rejects.toThrow('cancelled probe');
  await expect.soft(studio.checkRetryTools(run.runId, { full: true }, signal)).rejects.toThrow('cancelled probe');
  expect(spawn).not.toHaveBeenCalled();
});

it('isolates concurrent readiness callers when the first is cancelled', async () => {
  files();
  bind();
  const adapter = install();
  const stop = new AbortController();
  const first = checkAdapterReadiness(root, adapter, 'seatbelt', true, stop.signal);
  const second = checkAdapterReadiness(root, adapter, 'seatbelt', true);
  stop.abort();
  await expect(first).rejects.toThrow();
  await expect(second).resolves.toMatchObject({ ready: true });
});

it('cancels a rework readiness probe when grading is cancelled', async () => {
  files(); bind(); install(); makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const input = { ...runInput, arms: [base.id] };
  await studio.checkLaunchTools(input);
  const run = await studio.executeRun(studio.createRun(input).runId, { autoGrade: false });
  const offline = await import('../src/core/offline.js');
  const probe = vi.spyOn(offline, 'runOfflineProbe').mockImplementation(async () => {
    studio.cancelRun(run.runId);
    return null;
  });
  await expect(studio.grade(run.runId, { runRework: true })).rejects.toThrow();
  expect(probe).toHaveBeenCalledOnce();
  expect(probe.mock.calls[0][0].abortSignal?.aborted).toBe(true);
});

it('propagates foreground workflows interrupts into readiness and removes listeners', async () => {
  files(); bind(); install();
  const { main } = await import('../src/cli.js');
  const before = process.listeners('SIGINT'), exit = process.exitCode;
  const offline = await import('../src/core/offline.js');
  const probe = vi.spyOn(offline, 'runOfflineProbe').mockImplementation(async () => {
    for (const listener of process.listeners('SIGINT')) if (!before.includes(listener)) listener('SIGINT');
    return null;
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await expect.soft(main(['workflows', '--data-dir', root])).rejects.toThrow();
    expect(probe).toHaveBeenCalledOnce();
    expect(probe.mock.calls[0][0].abortSignal?.aborted).toBe(true);
    expect(process.listeners('SIGINT')).toEqual(before);
    expect(process.exitCode).toBe(1);
  } finally { process.exitCode = exit; }
});

it('cancels preflight probes at the deadline and leaves no readiness result', async () => {
  files(); bind(); makeTrack(root);
  const adapter = install({ ...runtime, readinessChecks: [probe, { ...probe, id: 'second' }] });
  const { preflightRun } = await import('../src/engine/preflight.js');
  const offline = await import('../src/core/offline.js');
  let finish!: () => void;
  const check = vi.spyOn(offline, 'runOfflineProbe').mockImplementationOnce(({ abortSignal }) => new Promise(resolve => {
    finish = () => resolve(null);
    abortSignal?.addEventListener('abort', finish, { once: true });
  })).mockResolvedValue(null);
  const review = await preflightRun(new ScriptedCodex().studio(root), { ...runInput, arms: [base.id] }, false, 400);
  expect(review.findings).toContainEqual(expect.objectContaining({ code: 'preflight_timeout' }));
  finish();
  await new Promise(resolve => setImmediate(resolve));
  expect.soft(check.mock.calls[0][0].abortSignal?.aborted).toBe(true);
  expect.soft(check).toHaveBeenCalledOnce();
  expect(getAdapterReadiness(root, adapter).reasonCode).toBe('unchecked');
});

it('rechecks nested runtime data on each preflight', async () => {
  files(); bind(); makeTrack(root);
  install({ ...runtime, tools: [compiler, { ...data, requiredFiles: [] }] });
  const { preflightRun } = await import('../src/engine/preflight.js');
  const studio = new ScriptedCodex().studio(root);
  const check = () => preflightRun(studio, { ...runInput, arms: [base.id] }, false, 4000);
  const before = await check();
  expect(before.ready, JSON.stringify(before.findings)).toBe(true);
  fs.writeFileSync(here('my data', 'schemas', 'version'), '5');
  expect((await check()).ready).toBe(false);
});

it('canonicalizes /tmp workspace paths for overlap checks and probe cache signatures on macOS (S5 P2-1)', async () => {
  const { inspectRuntime, runtimeReadiness, workflowEnvironment } = await import('../src/core/workflow-runtime.js');
  const uncanonRoot = fs.mkdtempSync(path.join('/tmp', 'd2b-rt-uncanon-'));
  const canonRoot = fs.realpathSync(uncanonRoot);
  const uncanonTool = fs.mkdtempSync(path.join('/tmp', 'd2b-rt-tool-'));
  const canonTool = fs.realpathSync(uncanonTool);
  try {
    fs.writeFileSync(path.join(canonTool, 'tool.sh'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
    new ToolStore(canonRoot).set('my-tool', canonTool);
    const rt = {
      tools: [{ id: 'my-tool', kind: 'bin-dir' as const }],
      sandboxes: ['seatbelt' as const],
      readinessChecks: [{ id: 'chk', tool: 'my-tool', command: 'tool.sh', args: [], timeoutMs: 3000 }],
    };
    // Inspect with canonical root, then check readiness with uncanonical /tmp root -> must hit the same cache entry!
    await inspectRuntime(canonRoot, rt, 'seatbelt', true);
    expect(runtimeReadiness(uncanonRoot, rt, 'seatbelt').ready).toBe(true);
    // Overlap check must detect uncanonical /tmp child path overlapping canonical /private/tmp tool dir!
    const overlappingRepo = path.join(uncanonTool, 'sub-repo');
    expect(() => workflowEnvironment(canonRoot, rt, 'seatbelt', overlappingRepo, path.join(canonRoot, 'arm')))
      .toThrow(/overlaps a writable workspace/i);
  } finally {
    fs.rmSync(canonRoot, { recursive: true, force: true });
    fs.rmSync(canonTool, { recursive: true, force: true });
  }
});
