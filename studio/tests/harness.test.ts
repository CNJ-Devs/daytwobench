import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HarnessSchema, HarnessStore, checkHarness, isExternalHarness, runHarness, saveHarness, detectHarness } from '../src/core/harness-registry.js';
import { runOfflineAgent } from '../src/core/harness-seatbelt.js';
import { createReworkForge, withForge } from '../src/forge/runtime.js';
import { emptyForge } from '../src/forge/forge-cli.mjs';
import { HarnessEvents } from '../src/core/harness-events.js';
import { LaunchRequestSchema, RunConfigSchema } from '../src/core/types.js';
import { accessFindings } from '../src/engine/preflight.js';
import { ProfileStore } from '../src/core/profiles.js';
import { checksums, encoded, encodeArchive, readArchive } from '../src/core/evidence-archive.js';
import { harnessTemplate } from '../src/core/harness-contract.js';
import { ModelSchema, ModelStore } from '../src/core/models.js';
import { CompatibilityError } from '../src/core/compatibility.js';
import { assess } from '../src/engine/compat-check.js';
import { planSuite } from '../src/engine/suite.js';
import { makeTrack, result, runInput, ScriptedCodex } from './bench-fixture.js';
import { exerciseHarnesses, installHarnessBinaries, manifest, modelRecord } from './harness-fixtures.js';
import { exportBundle, verifyBundle } from '../src/core/bundle.js';

let root: string, bin: string, home: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-harness-'));
  home = path.join(root, 'personal');
  for (const name of ['.codex', '.claude', '.opencode']) {
    fs.mkdirSync(path.join(home, name, 'sessions'), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.join(home, name, 'sessions'), 0o500);
    fs.writeFileSync(path.join(home, name, 'identity'), 'private test identity');
  }
  vi.stubEnv('HOME', home);
  vi.stubEnv('DAYTWOBENCH_DOCKER_IMAGE', undefined);
  vi.stubEnv('DOCKER_HOST', undefined);
  vi.stubEnv('PRIVATE_OPERATOR_MARKER', 'must not enter the agent');
  bin = path.join(root, 'executables');
  installHarnessBinaries(bin);
  vi.stubEnv('PATH', bin + path.delimiter + process.env.PATH);
});
afterEach(() => {
  vi.unstubAllEnvs();
  try {
    for (const name of ['.codex', '.claude', '.opencode']) {
      expect(fs.readdirSync(path.join(home, name)).sort()).toEqual(['identity', 'sessions']);
      expect(fs.readFileSync(path.join(home, name, 'identity'), 'utf8')).toBe('private test identity');
      expect(fs.readdirSync(path.join(home, name, 'sessions'))).toEqual([]);
    }
  } finally {
    for (const name of ['.codex', '.claude', '.opencode']) fs.chmodSync(path.join(home, name, 'sessions'), 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('pluggable agent execution', () => {
  it('runs three real fake CLIs through PO decisions, resume, Forge, blind handoff, grading and portable evidence', async () => {
    const { reports, leaderboard, calls } = await exerciseHarnesses(root);
    expect(calls).toHaveLength(12);
    expect(new Set(calls)).toEqual(new Set(['/v1/messages', '/v1/chat/completions', '/v1/responses']));
    expect(leaderboard.pivots?.harness.columns).toEqual(['claude-code', 'fixture-agent', 'opencode']);
    expect(leaderboard.standings[0]).toMatchObject({ runs: 3, passed: 3, total: 3 });
    for (const report of reports) {
      const out = path.join(root, report.runId + '.tar.gz');
      exportBundle(root, report.runId, out);
      expect((await verifyBundle(out)).valid).toBe(true);
      const archive = readArchive(out);
      const identity = JSON.parse(archive.get('harness.json')!.toString());
      expect(identity.id).toBe(report.harness);
      archive.set('harness.json', encoded({ ...identity, displayName: 'Different CLI' }));
      const index = JSON.parse(archive.get('manifest.json')!.toString());
      archive.set('manifest.json', encoded({ ...index, files: checksums(archive) }));
      const modified = out + '.changed';
      fs.writeFileSync(modified, encodeArchive(archive));
      expect((await verifyBundle(modified)).status).toBe('TAMPERED');
    }
  }, 60000);
  it.runIf(process.platform === 'darwin')('keeps offline harness sessions in the disposable rework directory', async () => {
    const runDir = path.join(root, 'run');
    const armDir = path.join(runDir, 'arms/control');
    const repoDir = path.join(runDir, 'd2b-grade-123/rw-control-task-01-r1');
    const ctx = { studioRoot: root, runDir, armDir, repoDir };
    const delivery = path.join(armDir, '.harness-home');
    fs.mkdirSync(delivery, { recursive: true });
    fs.writeFileSync(path.join(delivery, 'task-02'), 'future');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(bin, 'fixture-agent'), `#!/usr/bin/env node
      const fs = require('node:fs'), home = process.env.HOME;
      if (fs.readFileSync(0).length !== 5 * 256 * 1024) process.exit(2);
      console.log(JSON.stringify([home, fs.existsSync(home + '/task-02'), fs.existsSync(home + '/round')]));
      fs.writeFileSync(home + '/round', 'current');`);
    const spec = checkHarness({ ...manifest, protocol: 'offline', providerEnv: undefined, args: ['--offline', '--model', '{{model}}'] });
    const forge = createReworkForge(ctx, emptyForge());
    try {
      const lines: unknown[] = [];
      for (const resumeThreadId of [null, 'current']) {
        const turn = await runOfflineAgent(spec, {
          ...withForge(ctx, { env: {}, addDirs: [] }, forge), cwd: repoDir, sandbox: 'workspace-write',
          codexHome: home, model: 'offline', prompt: 'Check'.repeat(256 * 1024), timeoutSec: 5, reasoningEffort: 'medium', resumeThreadId,
        }, armDir, line => lines.push(JSON.parse(line)), vi.fn());
        expect(turn.exitCode).toBe(0);
      }
      const session = path.join(forge, '.harness-home');
      expect(lines).toEqual([[session, false, false], [session, false, true]]);
      expect(fs.readdirSync(delivery)).toEqual(['task-02']);
    } finally { fs.rmSync(forge, { recursive: true, force: true }); }
  });

  it('enforces the offline seatbelt or rejects unsupported hosts without a fallback', async () => {
    if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
      const { reports, calls } = await exerciseHarnesses(root, true);
      expect(reports[0]).toMatchObject({ harness: 'offline-agent', isolationMode: 'seatbelt' });
      expect(calls).toHaveLength(0);
    } else {
      makeTrack(root);
      new HarnessStore(root).register({ ...manifest, protocol: 'offline', providerEnv: undefined });
      expect(() => new ScriptedCodex().studio(root).createRun({ ...runInput, harness: manifest.id })).toThrow(/Docker/);
    }
  });
});

describe('declarative harness contract', () => {
  it('applies the same ID boundaries to definitions, model bindings, requests and resolved runs', () => {
    const model = modelRecord('agent', 'openai-responses', 'https://example.invalid');
    const valid = ['agent-1', 'a'.repeat(64)];
    for (const id of [...valid, 'a'.repeat(65), 'constructor', 'custom', 'prototype', 'Agent', '', 'a/b']) {
      const accepted = valid.includes(id);
      expect(HarnessSchema.safeParse({ ...manifest, id }).success).toBe(accepted);
      expect(ModelSchema.safeParse({ ...model, harnesses: [id] }).success).toBe(accepted);
      expect(LaunchRequestSchema.safeParse({ ...runInput, harness: id }).success).toBe(accepted);
      expect(RunConfigSchema.safeParse({ ...runInput, harness: id }).success).toBe(accepted);
    }
  });
  it.each([
    { id: '../outside' }, { id: 'codex-cli' }, { id: 'constructor' }, { executable: '/usr/bin/tool' },
    { executable: 'Claude' }, { executable: '../shell' }, { executable: 'sh' }, { executable: 'env' }, { executable: 'opencode' },
    { protocol: 'unknown' }, { env: { PATH: '/tmp' } }, { args: ['--api-key', 'plain', '{{model}}'] },
    { args: ['--model', '{{model}}', '--root=/Users/guest/project'] },
    { args: ['--model', '{{model}}', '--flag=$(echo no)'] }, { args: ['--model', '{{unsupported}}'] },
    { resumeArgs: ['--resume', '../a'] }, { args: ['--model', '{{model}}', '{{sessionId}}'] },
    { providerEnv: { baseUrl: 'NODE_OPTIONS' } }, { providerEnv: { baseUrl: 'HTTPS_PROXY' } },
    { providerEnv: { baseUrl: 'CLIENT_BASE_URL', apiKey: 'plain-text' } },
    { protocol: 'offline' }, { events: 'mapped-jsonl' }, { events: 'mapped-jsonl', fields: { text: 'x', sessionId: 'constructor.name' } },
  ])('refuses an unsafe or ambiguous manifest %#', change => {
    expect(() => checkHarness({ ...manifest, ...change })).toThrow();
  });

  it('retries an isolated version probe after a temporary directory failure', async () => {
    const record = checkHarness(manifest);
    const probe = vi.spyOn(fs, 'mkdtempSync').mockImplementationOnce(() => { throw new Error('private path'); });
    try {
      const first = detectHarness(record);
      expect(detectHarness(record)).toBe(first);
      await expect(first).resolves.toBeUndefined();
      expect(probe).toHaveBeenCalledTimes(1);
    } finally { probe.mockRestore(); }
    await expect(detectHarness(record)).resolves.toBe('7.1.2');
  });

  it('detects a CLI in an isolated home, snapshots a canonical descriptor and rejects drift and linked definitions', async () => {
    const dir = path.join(root, 'run');
    const store = new HarnessStore(root);
    const record = store.register(manifest);
    expect(await detectHarness(record)).toBe('7.1.2');
    const pin = saveHarness(dir, record);
    const config = { ...runInput, harness: record.id } as any;
    expect(() => store.register(record)).toThrow(/already/);
    expect(() => store.delete('opencode')).toThrow();
    store.delete(record.id);
    expect(runHarness(dir, { ...pin, config })).toEqual(record);
    const defaults = { ...config, harness: undefined };
    const unpinned = { ...pin, config: defaults };
    for (const field of ['harness', 'harnessDigest']) expect(Reflect.deleteProperty(unpinned, field)).toBe(true);
    expect(() => runHarness(dir, unpinned)).toThrow(/changed/);
    const control = path.join(root, 'control');
    const frozen = saveHarness(control, store.get('codex-cli'));
    expect(runHarness(control, { ...frozen, config: defaults }).id).toBe('codex-cli');
    const snapshot = path.join(dir, 'harness.json');
    fs.writeFileSync(snapshot, JSON.stringify({ ...record, displayName: 'Different' }));
    expect(() => runHarness(dir, { ...pin, config })).toThrow(/changed/);
    fs.symlinkSync(snapshot, path.join(root, 'harnesses/custom', record.id + '.json'));
    expect(() => store.get(record.id)).toThrow();
    expect(store.list().map(h => h.id)).toEqual(['codex-cli', 'claude-code', 'opencode']);
  });
  it('validates known roles, protocol locks, sandbox support and a separate judge across plan and suite', async () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const models = new ModelStore(root);
    const model = models.create({ ...modelRecord('messages', 'anthropic-messages', 'https://api.example.invalid'), harnesses: ['claude-code'] });
    const input = { ...runInput, harness: 'claude-code', model: model.id };
    expect(() => studio.createRun(input)).toThrow(CompatibilityError);
    expect((await assess(studio, input)).findings).toContainEqual(expect.objectContaining({ code: 'harness_sandbox' }));
    const docker = { ...input, isolationMode: 'docker' as const };
    expect((await assess(studio, docker)).ready).toBe(true);
    expect((await studio.planRun(docker)).ready).toBe(true);
    expect((await assess(studio, { ...docker, harness: 'bad' })).findings).toContainEqual({ code: 'harness_missing', detail: 'bad' });
    for (const harness of ['opencode', 'codex-cli']) {
      const invalid = { ...docker, harness };
      expect((await assess(studio, invalid)).findings).toContainEqual(expect.objectContaining({ code: 'harness_model' }));
    }
    const judge = await assess(studio, { ...docker, handoffQaEnabled: true });
    expect(judge.findings).toContainEqual({ code: 'agent_only', detail: model.id, role: 'judge' });
    expect((await assess(studio, { ...docker, handoffQaEnabled: true, judgeModel: 'gpt-6-luna' })).ready).toBe(true);
    const { trackId, ...cell } = docker;
    const matrix = await planSuite(studio, { ...cell, trackIds: [trackId], modelIds: [model.id, 'gpt-6-luna'], dryRun: true });
    expect(matrix.matrix.map(c => c.ready)).toEqual([true, false]);
    expect(studio.store.listRuns()).toEqual([]);
  });
  it('never mistakes an unsafe endpoint or parameter for a model setting', () => {
    const good = modelRecord('model', 'anthropic-messages', 'https://example.invalid');
    expect(ModelSchema.safeParse(good).success).toBe(true);
    for (const port of [2, 4189, 65535]) {
      const endpoint = 'http://127.0.0.1:' + port + '/v1/messages';
      expect(ModelSchema.safeParse({ ...good, endpoint }).success).toBe(true);
    }
    for (const endpoint of ['http://example.invalid/v1/messages', 'https://a:b@example.invalid/v1/messages',
      'http://127.0.0.1:0/v1/messages', 'https://example.invalid/v1/responses', 'https://example.invalid/v1/messages?beta=true',
      'https://example.invalid/../v1/messages', 'https://example.invalid/%2e%2e/v1/messages']) {
      expect(ModelSchema.safeParse({ ...good, endpoint }).success).toBe(false);
    }
    expect(ModelSchema.safeParse({ ...good, apiKey: 'a value' }).success).toBe(false);
    const accepts = (properties: object) => ModelSchema.safeParse({ ...good, paramsSchema: { type: 'object', properties } }).success;
    expect(accepts({ target: { type: 'string', default: 'override' } })).toBe(false);
    expect(accepts({ temperature: { type: 'number', minimum: 0, maximum: 1, default: 0.2 } })).toBe(true);
    expect(ModelSchema.safeParse({ ...good, protocol: 'offline' }).success).toBe(false);
  });
});

describe('normalization', () => {
  async function scan(rows: unknown[]) {
    const { inspectTraces } = await import('../src/grader/task-traces.js');
    fs.mkdirSync(path.join(root, 'raw'), { recursive: true });
    fs.writeFileSync(path.join(root, 'raw/task-01.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    return inspectTraces(root, { tasks: [{ taskId: 'task-01', status: 'failed' }] } as Parameters<typeof inspectTraces>[1]);
  }
  it('rescans a reused normalized command ID in a new turn', async () => {
    const rows = ['pwd', 'curl https://example.invalid'].flatMap(command => {
      const turn = feed(manifest);
      turn.line({ type: 'turn.started' });
      turn.line({ type: 'item.completed', item: { type: 'command_execution', command, id: 'item_0', exit_code: 0 } });
      turn.line({ type: 'turn.completed' });
      turn.stream.finish(true);
      return turn.rows;
    });
    expect((await scan(rows)).audit.networkAttempts).toBe(1);
    expect(rows.filter(e => e.type === 'turn.started')).toHaveLength(2);
  });
  it.each(['claude-code', 'opencode'])('audits interrupted and paired Bash calls from %s', async id => {
    const spec = new HarnessStore(root).get(id);
    const input = { command: 'curl https://example.invalid', privateOutput: 'discard' };
    const open = id === 'claude-code'
      ? { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c', name: 'Bash', input }] } }
      : { type: 'tool_use', part: { callID: 'c', tool: 'bash', state: { status: 'running', input } } };
    const closed = id === 'claude-code'
      ? { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c' }] } }
      : { type: 'tool_use', part: { callID: 'c', tool: 'bash', state: { status: 'completed', input } } };
    for (const complete of [false, true]) {
      const { line, rows, stream } = feed(spec);
      line(open);
      if (complete) line(closed);
      stream.finish(false);
      const trace = await scan(rows);
      expect(trace.audit.networkAttempts).toBe(1);
      expect(JSON.stringify(rows)).not.toContain('discard');
      if (complete) {
        expect(trace.metrics.commandsFailed).toBe(0);
        expect((await scan([...rows, ...rows])).audit.networkAttempts).toBe(2);
      } else expect(trace.metrics).toEqual({});
    }
  });
  it('limits multibyte harness lines by encoded size', () => {
    const { line } = feed(manifest);
    expect(() => line({ type: 'debug', data: '文'.repeat(2800000) })).toThrow(/too large/);
  });
  it('requires an observed session when resuming a mapped harness', () => {
    const spec = { ...harnessTemplate, events: 'mapped-jsonl', fields: { sessionId: 'session', text: 'answer' } };
    for (const confirmed of [true, false]) {
      const { line, stream } = feed(spec, 'old-session');
      if (confirmed) line({ session: 'old-session' });
      line({ answer: 'Finished' });
      stream.finish(true);
      expect(!!stream.errors.length).toBe(!confirmed);
    }
  });

  const feed = (spec: unknown, resume?: string) => {
    const rows: any[] = [];
    const stream = new HarnessEvents(HarnessSchema.parse(spec), resume, v => rows.push(v), '/repo');
    return { stream, rows, line: (value: unknown) => stream.line(JSON.stringify(value)) };
  };
  it('preserves a cancelled command start without private tool output', async () => {
    const { line, rows, stream } = feed(manifest);
    const command = 'curl https://example.invalid';
    line({ type: 'item.started', item: { type: 'command_execution', id: 'a', command, output: 'discard' } });
    line({ type: 'turn.cancelled' });
    stream.finish(false);
    const { inspectTraces } = await import('../src/grader/task-traces.js');
    fs.mkdirSync(path.join(root, 'raw'), { recursive: true });
    fs.writeFileSync(path.join(root, 'raw/task-01.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    const trace = inspectTraces(root, { tasks: [{ taskId: 'task-01', status: 'cancelled', turns: 1 }] } as Parameters<typeof inspectTraces>[1]);
    expect(trace.audit.networkAttempts).toBe(1);
    expect(trace.metrics).toEqual({});
    expect(JSON.stringify(rows)).not.toContain('discard');
    const complete = feed(manifest);
    const item = { type: 'command_execution', id: 'b', command };
    complete.line({ type: 'item.started', item });
    complete.line({ type: 'item.completed', item: { ...item, exit_code: 0 } });
    fs.writeFileSync(path.join(root, 'raw/task-01.jsonl'), complete.rows.map(row => JSON.stringify(row)).join('\n'));
    const paired = inspectTraces(root, { tasks: [{ taskId: 'task-01' }] } as Parameters<typeof inspectTraces>[1]);
    expect(paired.audit.networkAttempts).toBe(1);
    expect(paired.metrics.commandsFailed).toBe(0);
  });
  it('invalidates an OpenCode answer on a whitespace-only next step', () => {
    const { stream, line } = feed(new HarnessStore(root).get('opencode'));
    for (const text of ['Earlier', '  ']) {
      line({ type: 'text', part: { text } });
      line({ type: 'step_finish', part: { reason: 'stop' } });
    }
    stream.finish(true);
    expect(stream.finalMessage).toBe('');
    expect(stream.errors.length).toBeGreaterThan(0);
  });
  it.each(['Bash', 'Shell', 'Terminal'])('retains a commandless %s failure', name => {
    const { line, stream, rows } = feed(manifest);
    line({ type: 'item.completed', item: { type: 'tool_call', name, input: {}, exit_code: 5 } });
    expect(stream.commands).toMatchObject([{ exitCode: 5, status: 'failed' }]);
    expect(rows.at(-1).item).toMatchObject({ exit_code: 5, status: 'failed' });
  });
  it.each(['Read', 'Write', 'Edit'])('marks a nonzero %s exit as failed', name => {
    const { line, stream, rows } = feed(manifest);
    line({ type: 'item.completed', item: { type: 'tool_call', name, input: { path: 'a', exitCode: 1 } } });
    expect(rows.at(-1).item.status).toBe('failed');
    expect(stream.fileChanges).toEqual([]);
  });
  it.each([null, '  '])('keeps mapped delivery across empty action placeholders %j', placeholder => {
    const { stream, line } = feed({ ...harnessTemplate, events: 'mapped-jsonl',
      fields: { sessionId: 'session', text: 'text', command: 'cmd', fileRead: 'read', fileEdited: 'write', inputTokens: 'cost' } });
    line({ text: 'Done' });
    line({ cmd: placeholder, read: placeholder, write: placeholder, cost: 7 });
    line({ text: placeholder, cost: 0 });
    stream.finish(true);
    expect(stream.finalMessage).toBe('Done');
    expect(stream.commands).toEqual([]);
    expect(stream.fileChanges).toEqual([]);
    expect(stream.usage.totalTokens).toBe(7);
  });
  it.each(['cache_read_input_tokens', 'cache_creation_input_tokens'])('preserves observed Claude usage with missing %s', field => {
    for (const tail of [{}, { [field]: 1 }]) {
      const { stream, line } = feed(new HarnessStore(root).get('claude-code'));
      line({ type: 'assistant', message: { id: 'a', usage: { input_tokens: 10, output_tokens: 10, [field]: 1000 } } });
      line({ type: 'result', result: 'Done', usage: { input_tokens: 10, output_tokens: 10, ...tail } });
      expect.soft(stream.usage.totalTokens).toBe(1020);
    }
  });
  it.each(['failed', 'declined'])('rejects a normalized reply marked %s', status => {
    const { stream, line, rows } = feed(manifest);
    line({ type: 'item.completed', item: { type: 'agent_message', status, text: 'Rejected' } });
    line({ type: 'turn.completed' });
    stream.finish(true);
    expect(stream.finalMessage).toBe('');
    expect(rows.at(-1).type).toBe('turn.failed');
  });
  it.each([{ cmd: 'pwd' }, { read: 'a' }, { write: 'b' }, { text: '  ' }])('retires mapped progress after event %#', event => {
    const { stream, line, rows } = feed({ ...harnessTemplate, events: 'mapped-jsonl',
      fields: { sessionId: 'session', text: 'text', command: 'cmd', fileRead: 'read', fileEdited: 'write' } });
    line({ text: 'Starting' });
    line(event);
    stream.finish(true);
    expect(rows.at(-1).type).toBe('turn.failed');
    expect(stream.finalMessage).toBe('');
  });
  it.each(['tool-calls', 'tool-use'])('discards OpenCode progress after %s without another start', reason => {
    const { stream, line } = feed(new HarnessStore(root).get('opencode'));
    line({ type: 'text', part: { text: 'Progress' } });
    line({ type: 'step_finish', part: { reason } });
    line({ type: 'step_finish', part: { reason: 'stop' } });
    expect(stream.interrupted).toBe(true);
    expect(stream.finalMessage).toBe('');
  });
  it.each(['cache_read_input_tokens', 'cache_creation_input_tokens'])('retains provisional costs for invalid %s', field => {
    for (const bad of [-1, 1.5, null]) {
      const { stream, line } = feed(new HarnessStore(root).get('claude-code'));
      line({ type: 'assistant', message: { id: 'a', usage: { input_tokens: 90, output_tokens: 10 }, content: [] } });
      line({ type: 'result', result: 'Done', usage: { input_tokens: 1, output_tokens: 2, [field]: bad } });
      expect.soft(stream.usage.totalTokens).toBe(100);
    }
  });
  it.each(['token', 'cookie'])('counts mapped usage before masking the %s payload', key => {
    const { line, stream, rows } = feed({ ...harnessTemplate, events: 'mapped-jsonl',
      fields: { text: 'text', sessionId: 'session', inputTokens: 'usage.' + key,
        cachedTokens: 'usage.secret', outputTokens: 'usage.password' } });
    line({ text: 'token = hidden', usage: { [key]: 7000, secret: 300, password: 50 } });
    line({ usage: { [key]: '999', secret: 1.5, password: -1 } });
    stream.finish(true);
    expect(JSON.stringify(rows)).not.toContain('hidden');
    expect(stream.usage).toMatchObject({ inputTokens: 7000, cachedInputTokens: 300, outputTokens: 50, totalTokens: 7050 });
  });
  it.each([true, 'private failure'])('retains mapped failures before parent redaction: %s', failed => {
    const { stream, line, rows } = feed({ ...harnessTemplate, events: 'mapped-jsonl',
      fields: { text: 'message', sessionId: 'thread', error: 'token.failed', command: 'cmd', exitCode: 'auth.code' } });
    line({ message: 'Finished', token: { failed }, auth: { code: 17, value: 'secret value' }, cmd: 'check' });
    stream.finish(true);
    expect.soft(rows.at(-1).type).toBe('turn.failed');
    expect.soft(stream.commands[0]).toMatchObject({ exitCode: 17, status: 'failed' });
    expect(JSON.stringify(rows)).not.toMatch(/private failure|secret value/);
  });

  it('preserves unknown exit status for mapped and normalized commands', () => {
    const mapped = feed({ ...harnessTemplate, events: 'mapped-jsonl', fields: { text: 'text', command: 'cmd', sessionId: 'session' } });
    mapped.line({ cmd: 'pwd' });
    const normalized = feed(manifest);
    for (const details of [{}, { status: 'completed' }, { exit_code: 0 }, { exit_code: 1 }]) {
      normalized.line({ type: 'item.completed', item: { type: 'command_execution', command: 'pwd', ...details } });
    }
    expect.soft(mapped.stream.commands[0].status).toBe('unknown');
    expect(normalized.stream.commands.map(x => x.status)).toEqual(['unknown', 'completed', 'completed', 'failed']);
  });
  it('redacts OpenCode suffixes after assembly on completion and interruption', async () => {
    const { rememberSecret } = await import('../src/core/codex-home.js');
    const prefix = 'sk-0123456789abcdefgh';
    rememberSecret(prefix + 'PrivateTail');
    for (const done of [true, false]) {
      const { line, stream, rows } = feed(new HarnessStore(root).get('opencode'));
      for (const text of [prefix, 'PrivateTail']) line({ type: 'text', part: { text } });
      if (done) line({ type: 'step_finish', part: { reason: 'stop' } });
      stream.finish(done);
      expect.soft(JSON.stringify(rows)).not.toContain('PrivateTail');
      expect.soft(stream.finalMessage).toBe(done ? '[REDACTED]' : '');
    }
  });
  it('rejects conflicting nested OpenCode session identities', () => {
    const { line } = feed(new HarnessStore(root).get('opencode'));
    expect(() => line({ type: 'text', sessionID: 'a', part: { sessionID: 'b', text: 'unrelated' } })).toThrow(/session/i);
  });
  it('rejects truncated or filtered OpenCode steps and retains the reason', () => {
    for (const reason of ['content-filter', 'length']) {
      const { line, stream } = feed(new HarnessStore(root).get('opencode'));
      line({ type: 'text', part: { text: 'Partial reply' } });
      line({ type: 'step_finish', part: { reason } });
      stream.finish(true);
      expect.soft(stream.errors.join(' ')).toContain(reason);
      expect.soft(stream.finalMessage).toBe('');
    }
  });
  it('P1 review charges interrupted Claude messages once and prefers the final aggregate', () => {
    const receipt = (id: string, input: number, output: number) =>
      ({ type: 'assistant', message: { id, usage: { input_tokens: input, output_tokens: output }, content: [] } });
    const { line, stream } = feed(new HarnessStore(root).get('claude-code'));
    line(receipt('first', 1000, 30));
    line(receipt('first', 1000, 80));
    line(receipt('first', 1000, 80));
    line(receipt('second', 400, 20));
    stream.finish(false);
    const retry = feed(new HarnessStore(root).get('claude-code'));
    retry.line(receipt('third', 20, 10));
    retry.line({ type: 'result', result: 'Done', usage: { input_tokens: 24, output_tokens: 10 } });
    retry.stream.finish(true);
    expect(retry.stream.usage.totalTokens).toBe(34);
    expect(stream.usage.totalTokens + retry.stream.usage.totalTokens).toBe(1534);
  });
  it('freezes the Claude terminal answer and usage before late messages', () => {
    const { line, stream } = feed(new HarnessStore(root).get('claude-code'));
    line({ type: 'result', result: 'Final', usage: { input_tokens: 50, output_tokens: 4 } });
    line({ type: 'assistant', message: { id: 'late', usage: { input_tokens: 100, output_tokens: 5 },
      content: [{ type: 'text', text: 'Late' }] } });
    stream.finish(true);
    expect(stream).toMatchObject({ finalMessage: 'Final', usage: { totalTokens: 54 } });
  });
  it('retains Claude message usage on a zero terminal aggregate', () => {
    const { line, stream } = feed(new HarnessStore(root).get('claude-code'));
    line({ type: 'assistant', message: { id: 'first', usage: { input_tokens: 25, output_tokens: 2 }, content: [] } });
    line({ type: 'result', result: 'Done', usage: { input_tokens: 0, output_tokens: 0 } });
    stream.finish(true);
    expect(stream.usage.totalTokens).toBe(27);
  });
  it('does not promote Claude progress when the terminal result is empty', () => {
    const { line, stream } = feed(new HarnessStore(root).get('claude-code'));
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'I will check it.' }] } });
    line({ type: 'result', subtype: 'success', result: '  ' });
    stream.finish(true);
    expect(stream.finalMessage).toBe('');
    expect(stream.errors).toHaveLength(1);
  });
  it('maps nested fields, retains usage and never writes arbitrary tool or credential fields', () => {
    const { stream, line, rows } = feed({ ...harnessTemplate, events: 'mapped-jsonl',
      fields: { sessionId: 'context.id', text: 'reply.text', inputTokens: 'spent.input', cachedTokens: 'spent.cached',
        outputTokens: 'spent.output', command: 'tool.command', exitCode: 'tool.status', fileRead: 'tool.file', fileEdited: 'change.path' } });
    line({ context: { id: 'abc.1' }, tool: { command: 'node --test', status: 1, file: '/repo/readme' }, change: { path: 'src/x.ts' } });
    line({ reply: { text: 'Done' }, spent: { input: 40, cached: 5, output: 3 }, api_key: 'never print this', raw: 'private material' });
    stream.finish(true);
    expect(stream.threadId).toBe('abc.1');
    expect(stream.finalMessage).toBe('Done');
    expect(stream.usage).toMatchObject({ uncachedInputTokens: 35, totalTokens: 43 });
    expect(stream.commands[0]).toMatchObject({ exitCode: 1, status: 'failed' });
    expect(stream.fileChanges[0].path).toBe('src/x.ts');
    expect(rows.map(e => e.item?.type).filter(Boolean)).toEqual(['command_execution', 'file_read', 'file_change', 'agent_message']);
    expect(JSON.stringify(rows)).not.toMatch(/private material|never print this/);
    expect(() => line({ context: { id: 'abc.2' } })).toThrow(/session/);
  });
  it.each([8, 88])('never shrinks %i observed tokens, pairs failed tools, and requires a terminal result', input => {
    const spec = new HarnessStore(root).get('claude-code');
    const { line, stream, rows } = feed(spec, 'same');
    line({ type: 'assistant', session_id: 'same', message: { content: [{ type: 'tool_use', name: 'Bash', id: 'b', input: { command: 'false' } }],
      usage: { input_tokens: input } } });
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', is_error: true, content: 'do not return' }] } });
    line({ type: 'result', subtype: 'success', result: 'Finished',
      usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 1 } });
    stream.finish(true);
    expect(stream.usage).toMatchObject(input === 88
      ? { inputTokens: 88, cachedInputTokens: 0, uncachedInputTokens: 88, totalTokens: 88 }
      : { inputTokens: 7, cachedInputTokens: 4, uncachedInputTokens: 3, totalTokens: 10 });
    expect(stream.commands[0].status).toBe('failed');
    expect(JSON.stringify(rows)).not.toContain('do not return');
    const incomplete = feed(spec);
    incomplete.line({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
    incomplete.stream.finish(true);
    expect(incomplete.stream.errors).toHaveLength(1);
    expect(incomplete.stream.finalMessage).toBe('');
    expect(() => feed(spec, '--bad-flag')).toThrow();
    expect(() => line({ type: 'system', session_id: 'different' })).toThrow();
    expect(() => stream.line('not JSON')).toThrow();
  });
  it('redacts credentials split across OpenCode text fragments', async () => {
    const { rememberSecret } = await import('../src/core/codex-home.js');
    const secret = 'syntheticJoinedCredential';
    rememberSecret(secret);
    const { line, stream, rows } = feed(new HarnessStore(root).get('opencode'));
    for (const text of ['Done: syntheticJoined', 'Credential']) line({ type: 'text', part: { text } });
    line({ type: 'step_finish', sessionID: 'ses_1', part: { reason: 'stop' } });
    stream.finish(true);
    expect.soft(stream.finalMessage).toBe('Done: [REDACTED]');
    expect(JSON.stringify(rows)).not.toContain(secret);
    const truncated = feed(new HarnessStore(root).get('opencode'));
    for (const text of ['syntheticJoined', 'Credential']) truncated.line({ type: 'text', part: { text } });
    truncated.stream.finish(false);
    expect(JSON.stringify(truncated.rows)).not.toContain(secret);
  });
  it('sums OpenCode steps once and preserves final text without tool results', () => {
    const { line, stream } = feed(new HarnessStore(root).get('opencode'));
    const step = (id: string) => ({ type: 'step_finish', sessionID: 'ses_123',
      part: { id, tokens: { input: 8, output: 5, reasoning: 1, cache: { read: 2, write: 1 } } } });
    line({ type: 'text', part: { text: 'Checking' } });
    line(step('first')); line(step('first')); line({ type: 'step_start' });
    line({ type: 'text', part: { text: 'All ' } }); line({ type: 'text', part: { text: 'done.' } });
    line(step('last')); stream.finish(true);
    expect(stream.usage).toMatchObject({ totalTokens: 34, cachedInputTokens: 4, reasoningOutputTokens: 2 });
    expect(stream.finalMessage).toBe('All done.');
  });
});

it('requires only active runtime credentials when the agent and all active auxiliary roles run without Codex', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const models = new ModelStore(root);
  const parent = studio.createRun(runInput);
  const agent = models.create(modelRecord('local', 'offline', ''));
  const aux = models.create({ id: 'structured', runner: 'http-adapter', displayName: 'Structured',
    endpoint: 'https://provider.invalid/v1/chat/completions', paramsSchema: { type: 'object', properties: {} } });
  const profiles = new ProfileStore(root);
  const builtin = profiles.get('strict-po');
  const profile = profiles.create({ ...builtin, id: 'http-only', router: { ...builtin.router, model: aux.id }, owner: { ...builtin.owner, model: aux.id } });
  const config = { ...runInput, harness: 'offline-agent', model: agent.id, profileId: profile.id, judgeModel: 'gpt-6-luna' };
  vi.stubEnv('PATH', '/usr/bin:/bin');
  expect(accessFindings(studio, config)).toEqual([]);
  const codex = models.create({ id: 'other-cli', runner: 'codex-cli', displayName: 'Separate',
    paramsSchema: { type: 'object', properties: { reasoningEffort: { type: 'string', enum: ['medium'], default: 'medium' } } } });
  const delivery = { ...config, judgeModel: codex.id, handoffQaEnabled: true, autoGrade: false };
  expect.soft(accessFindings(studio, delivery)).toEqual([]);
  const { saveModels } = await import('../src/core/models.js');
  const pins = saveModels(studio.store.runDir(parent.runId), [agent, aux, codex]);
  expect.soft(accessFindings(studio, { ...config, handoffQaEnabled: true, judgeModel: codex.id },
    { ...parent, profile, modelPins: pins, autoGrade: false })).toEqual([]);
  const original = process.execPath;
  try {
    process.execPath = path.join(root, 'node');
    expect(accessFindings(studio, { ...config, judgeModel: codex.id, handoffQaEnabled: true })).toEqual(expect.arrayContaining([
      { code: 'host_tool', detail: 'codex' }, { code: 'credentials_missing', detail: 'Codex' },
    ]));
    const primary = { ...config, harness: 'codex-cli', model: aux.id };
    expect(accessFindings(studio, primary)).toEqual([{ code: 'host_tool', detail: 'codex' }]);
    fs.writeFileSync(path.join(root, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    expect(accessFindings(studio, primary)).toEqual([]);
  } finally { process.execPath = original; }
});

it('keeps the published declaration, event map, example model and normalized JSONL executable as written', () => {
  const docs = fs.readFileSync('harnesses/README.md', 'utf8');
  const examples = [...docs.matchAll(/\x60{3}json\n([\s\S]+?)\n\x60{3}/g)].map(m => JSON.parse(m[1]));
  expect(checkHarness(examples[0])).toEqual(harnessTemplate);
  expect(checkHarness({ ...examples[0], ...examples[1] }).events).toBe('mapped-jsonl');
  const stream = new HarnessEvents(checkHarness(examples[0]), null, () => { }, '/repo');
  for (const line of docs.match(/\x60{3}jsonl\n([\s\S]+?)\n\x60{3}/)![1].split('\n')) stream.line(line);
  stream.finish(true);
  expect(stream.threadId).toBe('example-1');
  expect(stream.finalMessage).toBe('The check passed.');
  expect(stream.usage.uncachedInputTokens).toBe(90);
  const model = fs.readFileSync('models/README.md', 'utf8').split('### External agent model')[1].match(/\x60{3}json\n([\s\S]+?)\n\x60{3}/)![1];
  expect(ModelSchema.parse(JSON.parse(model))).toMatchObject({ runner: 'harness', protocol: 'anthropic-messages' });
});

it('discards a version printed by a terminated probe without caching it', async () => {
  const spec = checkHarness(manifest), offline = await import('../src/core/offline.js');
  const probe = vi.spyOn(offline, 'runOffline').mockResolvedValueOnce({
    exitCode: null, signal: 'SIGTERM', stdout: '1.2.3', stderr: '', timedOut: false, cancelled: false, elapsedMs: 2,
  });
  try {
    expect.soft(await detectHarness(spec)).toBeUndefined();
    expect(await detectHarness(spec)).toBe('7.1.2');
  } finally { probe.mockRestore(); }
});

describe('launch consistency', () => {
  it.each([' fixture-value', 'fixture-value ', 'fixture value'])('rejects whitespace consistently for %j', async value => {
    const { harnessProvider } = await import('../src/core/docker-provider.js');
    const studio = new ScriptedCodex().studio(root);
    const agent = new ModelStore(root).create(modelRecord('remote', 'openai-responses', 'https://fixture.invalid'));
    if (agent.runner !== 'harness') throw Error();
    vi.stubEnv('D2B_FIXTURE_API_KEY', value);
    expect(() => harnessProvider(agent)).toThrow();
    expect(accessFindings(studio, { ...runInput, model: agent.id, harness: manifest.id }))
      .toContainEqual({ code: 'credentials_missing', detail: agent.id });
  });

  it('accounts for a Docker receipt once even if container cleanup rejects', async () => {
    const { externalHarness } = await import('../src/core/harness.js');
    const agent = ModelSchema.parse(modelRecord('remote', 'openai-responses', 'https://fixture.invalid'));
    if (agent.runner !== 'harness') throw Error();
    const harness = externalHarness(HarnessSchema.parse(manifest), agent, { dir: root, armId: 'one', docker: true });
    const charge = vi.fn();
    const run = vi.spyOn(await import('../src/core/docker.js'), 'runDockerTurn').mockImplementation(async (_opts, _ctx, line) => {
      line(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 40, output_tokens: 2 } }));
      throw Error('cleanup failed');
    });
    try {
      await expect(harness.runTurn({ codexHome: home, cwd: root, prompt: 'fixture', model: agent.id, timeoutSec: 2,
        sandbox: 'read-only', reasoningEffort: 'low', onInterruptedUsage: charge })).rejects.toThrow('cleanup failed');
      expect(charge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ totalTokens: 42 }));
    } finally { run.mockRestore(); }
  });

  it.each(['displayName', 'args', 'resumeArgs'])('rejects private material in %s', field => {
    for (const value of ['{{model}}' + root + '/private', 'sk-' + 'abc123'.repeat(5)]) {
      const candidate = field === 'displayName' ? value.replace('{{model}}', 'Label{') : [...manifest[field as 'args' | 'resumeArgs'], value];
      expect.soft(HarnessSchema.safeParse({ ...manifest, [field]: candidate }).success).toBe(false);
    }
    expect(HarnessSchema.parse(manifest).providerEnv?.apiKey).toBe('OPENAI_API_KEY');
  });
});

it.each(['executable', 'mapping'])('rejects nonportable harness fields in %s', field => {
  const spec = { ...harnessTemplate, events: 'mapped-jsonl',
    executable: field === 'executable' ? 'sk-agent' : harnessTemplate.executable,
    fields: { sessionId: 'session', text: field === 'mapping' ? 'item.sk-content' : 'message' } };
  expect(HarnessSchema.safeParse(spec).success).toBe(false);
});

it.each([null, 42, false, '  '])('does not promote empty mapped text to a delivery after masking %j', value => {
  const spec = HarnessSchema.parse({ ...harnessTemplate, events: 'mapped-jsonl', fields: { sessionId: 'session', text: 'token' } });
  const stream = new HarnessEvents(spec, undefined, () => {}, '/repo');
  stream.line(JSON.stringify({ session: 's', token: value }));
  expect(stream.interrupted).toBe(true);
  stream.finish(true);
  expect(stream.finalMessage).toBe('');
});

it.each(['inline', 'table', 'dotted'])('keeps provider variable names usable during harness bootstrap (%s)', async style => {
  vi.resetModules();
  const { registerProviderSecrets, redactSecrets, codexProcessEnv } = await import('../src/core/codex-home.js');
  const key = 'ANTHROPIC_API_KEY', bearer = 'OPENAI_API_KEY';
  const pair = '"x-api-key" = "' + key + '"';
  const config = ['model_provider = "local"', '[model_providers.local]', 'env_key = "' + bearer + '"',
    'http_headers = { "x-api-key" = "literal-header-fixture" }', 'experimental_bearer_token = "literal-bearer-fixture"',
    style === 'inline' ? 'env_http_headers = { ' + pair + ' }' : style === 'table'
      ? '[model_providers.local.env_http_headers]\n' + pair : 'env_http_headers.' + pair].join('\n');
  vi.stubEnv(key, 'fixture-from-header');
  vi.stubEnv(bearer, 'fixture-from-env-key');
  fs.writeFileSync(path.join(root, 'config.toml'), config);
  registerProviderSecrets(config);
  const env = codexProcessEnv(root);
  expect(env).toMatchObject({ [key]: 'fixture-from-header', [bearer]: 'fixture-from-env-key' });
  for (const literal of [env[key]!, env[bearer]!, 'literal-header-fixture', 'literal-bearer-fixture']) {
    expect(redactSecrets(literal)).toBe('[REDACTED]');
  }
  expect.soft(redactSecrets(key + ' ' + bearer)).toBe(key + ' ' + bearer);
  const { builtInDefinition } = await import('../src/core/harness-registry.js');
  for (const id of ['claude-code', 'codex-cli', 'opencode']) expect(builtInDefinition(id)?.id).toBe(id);
});

it.each(['opencode', 'claude-code'])('trips the provisional token limit during the first %s step', async id => {
  makeTrack(root);
  const steps: number[] = [];
  const agent = new ScriptedCodex();
  agent.run = async opts => {
    const spec = new HarnessStore(root).get(id);
    if (!isExternalHarness(spec)) throw Error();
    const stream = new HarnessEvents(spec, null, ev => opts.onEvent?.(ev), opts.cwd, opts.onUsageProgress);
    for (let i = 0; i < 3 && !opts.abortSignal?.aborted; i++) {
      steps.push(i);
      stream.line(JSON.stringify(id === 'opencode'
        ? { type: 'step_finish', sessionID: 'ses_123', part: { id: 's' + i, reason: 'tool-calls', tokens: { input: 1200, output: 20 } } }
        : { type: 'assistant', session_id: 'ses_123', message: { id: 'm' + i, usage: { input_tokens: 1200, output_tokens: 20 }, content: [] } }));
    }
    stream.finish(false);
    return { ...result(''), usage: stream.usage, cancelled: true, ok: false, errors: ['stopped'] };
  };
  const studio = agent.studio(root);
  const state = studio.createRun({ ...runInput, maxTotalTokens: 1000, autoGrade: false });
  const arm = (await studio.executeRun(state.runId)).arms['agent-default'];
  expect(steps).toEqual([0]);
  expect(arm.exitReason).toBe('budget_exceeded');
  expect(arm.onboarding.usage.totalTokens).toBe(1220);
});

it('preserves autonomous harness cancellation instead of checking a missing final head', async () => {
  makeTrack(root);
  const agent = new ScriptedCodex(), original = agent.run;
  agent.run = async opts => opts.outputSchemaPath || opts.prompt.startsWith('# Repository setup') ? original(opts) :
    { ...result(''), cancelled: true, ok: false, errors: ['Harness cancelled this turn.'] };
  const studio = agent.studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const arm = run.arms['agent-default'];
  expect(arm.tasks[0].status).toBe('cancelled');
  expect(arm.error).toBe('Harness cancelled this turn.');
  expect(arm.status).not.toBe('completed');
  expect(run.status).toBe('failed');
});

function offlineRuntime() {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const catalog = new HarnessStore(root);
  catalog.register({ ...manifest, id: 'offline-agent', executable: 'offline-agent', protocol: 'offline',
    providerEnv: undefined, args: ['--offline', '--model', '{{model}}'] });
  const models = new ModelStore(root);
  const agent = models.create(modelRecord('local', 'offline', ''));
  const aux = models.create({ id: 'structured', runner: 'http-adapter', displayName: 'Structured',
    endpoint: 'https://provider.invalid/v1/chat/completions', paramsSchema: { type: 'object', properties: {} } });
  const profiles = new ProfileStore(root), builtin = profiles.get('strict-po');
  const profile = profiles.create({ ...builtin, id: 'http-only', router: { ...builtin.router, model: aux.id }, owner: { ...builtin.owner, model: aux.id } });
  const state = studio.createRun({ ...runInput, model: agent.id, harness: 'offline-agent', profileId: profile.id, autoGrade: false });
  return { studio, state };
}

it('opens a private runtime without consulting personal Codex files for an offline agent', async () => {
  const { studio, state } = offlineRuntime();
  fs.symlinkSync('identity', path.join(home, '.codex/config.toml'));
  try {
    await studio['openRuntime'](state, studio.store.runDir(state.runId));
    expect(fs.readdirSync(state.codexHomeDir)).toEqual([]);
    const control = studio.createRun(runInput);
    await expect(studio['openRuntime'](control, studio.store.runDir(control.runId))).rejects.toThrow();
  } finally { fs.unlinkSync(path.join(home, '.codex/config.toml')); }
});

it.each(['manual', 'offline'])('audits an isolated external runtime during %s grading', async mode => {
  const { studio, state } = offlineRuntime();
  await studio['openRuntime'](state, studio.store.runDir(state.runId));
  state.status = 'failed';
  state.gateStatus = 'SKIPPED';
  Object.assign(state.arms['agent-default'], { status: 'failed', unstarted: true, incompleteHorizon: true });
  studio.store.saveState(state);
  fs.symlinkSync('identity', path.join(home, '.codex/config.toml'));
  try {
    const report = await studio.grade(state.runId, { preserveHandoffQa: mode === 'offline' });
    expect(report.audit.checks.find(check => check.id === 4)?.status).toBe('PASS');
    expect(fs.existsSync(path.join(state.codexHomeDir, 'config.toml'))).toBe(false);
  } finally { fs.unlinkSync(path.join(home, '.codex/config.toml')); }
});

it('opens a replay runtime without resolving an inactive launch gate owner', async () => {
  const { studio, state } = offlineRuntime();
  state.config.skipGate = false;
  state.config.oracleEnabled = false;
  state.profile.owner.model = 'unpinned-owner';
  await studio['openRuntime'](state, studio.store.runDir(state.runId));
  expect(fs.readdirSync(state.codexHomeDir)).toEqual([]);
});

it.each(['turn.completed', 'turn.failed', 'turn.cancelled'])('reports normalized live usage for %s', type => {
  const progress: number[] = [];
  const events = new HarnessEvents(HarnessSchema.parse(manifest), null, () => {}, root, n => progress.push(n));
  for (const input_tokens of [12, 0, 8]) {
    events.line(JSON.stringify({ type: 'turn.started' }));
    events.line(JSON.stringify({ type, usage: { input_tokens, output_tokens: 0 } }));
  }
  expect(events.usage.totalTokens).toBe(20);
  expect(progress).toEqual([12, 20]);
});

it.each([{ type: 'agent_message', text: '  ' }, { type: 'agent_message', text: 42 },
  { type: 'command_execution', command: 'git status' }, { type: 'tool_call', name: 'read' },
  { type: 'file_read', path: 'a' }, { type: 'file_change', changes: [{ path: 'b' }] }])(
  'does not reuse normalized progress after $type', item => {
    const stream = new HarnessEvents(HarnessSchema.parse(manifest), null, () => {}, root);
    const send = (item: object) => stream.line(JSON.stringify({ type: 'item.completed', item }));
    send({ type: 'agent_message', text: 'Checking...' });
    send(item);
    stream.line(JSON.stringify({ type: 'turn.completed' }));
    expect(stream.interrupted).toBe(false);
    stream.finish(true);
    expect(stream.finalMessage).toBe('');
  });

it.each(['length', 'content-filter'])('returns a terminal OpenCode finish reason for %s', async reason => {
  const { externalHarness } = await import('../src/core/harness.js');
  const agent = ModelSchema.parse(modelRecord('remote', 'openai-chat', 'https://fixture.invalid'));
  if (agent.runner !== 'harness') throw Error();
  const spec = new HarnessStore(root).get('opencode');
  if (!isExternalHarness(spec)) throw Error();
  const harness = externalHarness(spec, agent, { dir: root, armId: 'one', docker: true });
  const run = vi.spyOn(await import('../src/core/docker.js'), 'runDockerTurn').mockImplementation(async (_opts, _ctx, line) => {
    line(JSON.stringify({ type: 'text', sessionID: 's', part: { text: 'Partial' } }));
    line(JSON.stringify({ type: 'step_finish', part: { reason, tokens: { input: 12 } } }));
    return { exitCode: 0, elapsedMs: 1, signal: null, stdout: '', stderr: '', cancelled: false, timedOut: false };
  });
  try {
    const turn = await harness.runTurn({ codexHome: home, cwd: root, prompt: 'fixture', model: agent.id,
      timeoutSec: 2, sandbox: 'read-only' });
    expect(turn).toMatchObject({ ok: false, usage: { totalTokens: 12 }, finishReason: reason.replace('-', '_') });
  } finally { run.mockRestore(); }
});

it('accepts a single bounded chat completion cap at registration', () => {
  const cap = { type: 'integer', minimum: 1, maximum: 1024, default: 128 };
  const accepts = (properties: object, protocol: 'openai-chat' | 'anthropic-messages' = 'openai-chat') =>
    ModelSchema.safeParse({ ...modelRecord('remote', protocol, 'https://fixture.invalid'),
      paramsSchema: { type: 'object', properties } }).success;
  expect(accepts({ max_tokens: cap, max_completion_tokens: cap })).toBe(false);
  expect(accepts({ max_completion_tokens: cap }, 'anthropic-messages')).toBe(false);
  expect(accepts({ max_completion_tokens: { ...cap, minimum: 0 } })).toBe(false);
  expect(accepts({ max_completion_tokens: cap })).toBe(true);
});

it('keeps normalized tool exit codes and pathless file evidence', () => {
  const events: unknown[] = [];
  const stream = new HarnessEvents(HarnessSchema.parse(manifest), null, event => events.push(event), root);
  const tool = (name: string, values: object) => stream.line(JSON.stringify({
    type: 'item.completed', item: { type: 'tool_call', name, status: 'completed', ...values },
  }));
  for (const key of ['exit_code', 'exitCode']) {
    tool('Bash', { [key]: 1, input: { command: 'false', exit_code: 0 } });
    tool('Bash', { input: { command: 'false', [key]: 1 } });
  }
  expect.soft(stream.commands).toEqual(Array(4).fill({ command: 'false', exitCode: 1, status: 'failed' }));
  for (const name of ['Read', 'Edit', 'Write']) {
    const status = name === 'Edit' ? 'failed' : 'completed';
    tool(name, { input: {}, status });
    expect.soft(events.at(-1)).toEqual({ type: 'item.completed', item: { type: 'tool_call', name: name.toLowerCase(), status } });
  }
  expect(stream.fileChanges).toEqual([]);
});

it('pins Codex beside the current node executable outside PATH', async () => {
  const { verifyBinary } = await import('../src/core/harness-runtime.js');
  const { hashFile } = await import('../src/core/hash.js');
  const record = new HarnessStore(root).get();
  const binary = path.join(root, 'codex');
  fs.writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const expected = hashFile(binary);
  const original = process.execPath;
  vi.stubEnv('PATH', path.join(root, 'empty'));
  try {
    process.execPath = path.join(root, 'node');
    expect(() => verifyBinary(record, expected)).not.toThrow();
    fs.appendFileSync(binary, '# changed');
    expect(() => verifyBinary(record, expected)).toThrow(/changed/);
  } finally { process.execPath = original; vi.unstubAllEnvs(); }
});

it.each(['', 'Finished'])('drops OpenCode text before a same-step tool, leaving %j', text => {
  const spec = new HarnessStore(root).get('opencode');
  if (!isExternalHarness(spec)) throw Error();
  const stream = new HarnessEvents(spec, null, () => {}, root);
  const send = (type: string, part: object) => stream.line(JSON.stringify({ type, part }));
  send('text', { text: 'Working' });
  send('tool_use', { tool: 'read', state: { status: 'completed', input: { path: 'file' } } });
  if (text) send('text', { text });
  send('step_finish', { reason: 'stop' });
  expect(stream.finalMessage).toBe(text);
  expect(stream.interrupted).toBe(!text);
});

it('discovers the sibling Codex for transport selection', async () => {
  const { installedCli } = await import('../src/core/transport.js');
  const old = process.execPath;
  vi.stubEnv('PATH', path.join(root, 'empty'));
  try {
    process.execPath = path.join(root, 'node');
    const file = path.join(root, 'codex');
    fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    expect(installedCli()?.file).toBe(file);
  } finally { process.execPath = old; vi.unstubAllEnvs(); }
});

it('blocks an unpinned default runtime from appearing at dispatch', async () => {
  const { identifyRuntime, verifyBinary } = await import('../src/core/harness-runtime.js');
  const dir = path.join(root, 'run'), record = new HarnessStore(root).get();
  const state = { ...saveHarness(dir, record), config: runInput } as unknown as import('../src/core/types.js').RunState;
  const old = process.execPath;
  vi.stubEnv('PATH', root);
  try {
    process.execPath = path.join(root, 'node');
    await expect.soft(identifyRuntime(state, dir)).rejects.toThrow();
    fs.writeFileSync(path.join(root, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    expect(() => verifyBinary(record, state.harnessRuntimeDigest)).toThrow();
  } finally { process.execPath = old; vi.unstubAllEnvs(); }
});

it('maps action scalars below a sensitive parent before masking evidence', () => {
  const spec = HarnessSchema.parse({ ...harnessTemplate, events: 'mapped-jsonl',
    fields: { sessionId: 'session', text: 'token.answer', fileEdited: 'token.path', command: 'token.cmd', fileRead: 'token.read' } });
  const rows: unknown[] = [];
  const stream = new HarnessEvents(spec, null, row => rows.push(row), '/repo');
  stream.line(JSON.stringify({ session: 's', token: { answer: 'Working' } }));
  expect.soft(stream.finalMessage).toBe('Working');
  stream.line(JSON.stringify({ token: { path: 'new.ts', read: 'old.ts', cmd: 'echo password=privateFixture' } }));
  expect.soft(stream.fileChanges[0]?.path).toBe('new.ts');
  expect.soft(stream.commands[0]?.command).toContain('[REDACTED]');
  expect(JSON.stringify(rows)).not.toContain('privateFixture');
  expect(JSON.stringify(rows)).toContain('old.ts');
  expect(stream.finalMessage).toBe('');
});

it('rejects resume when a harness reports a different version with unchanged entry bytes', async () => {
  const registry = await import('../src/core/harness-registry.js');
  const { identifyRuntime } = await import('../src/core/harness-runtime.js');
  const dir = path.join(root, 'run-version');
  const wrapper = path.join(bin, 'ver-cli');
  fs.writeFileSync(wrapper, '#!/bin/sh\necho 1.0.0\n', { mode: 0o700 });
  const record = HarnessSchema.parse({
    ...harnessTemplate, id: 'ver-cli', displayName: 'Ver CLI', executable: 'ver-cli',
    events: 'normalized-jsonl',
  });
  const state = {
    ...saveHarness(dir, record),
    isolationMode: 'seatbelt',
    config: { ...runInput, harness: record.id },
  } as unknown as import('../src/core/types.js').RunState;
  const detect = vi.spyOn(registry, 'detectHarness').mockResolvedValueOnce('1.0.0').mockResolvedValueOnce('2.0.0');
  try {
    await identifyRuntime(state, dir);
    expect(state.harnessVersion).toBe('1.0.0');
    await expect(identifyRuntime(state, dir)).rejects.toThrow(/changed/i);
    expect(state.harnessVersion).toBe('1.0.0');
  } finally { detect.mockRestore(); }
});
