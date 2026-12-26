import { locales } from '../src/core/locales.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentCommand, runAgentCli } from '../src/agent-cli.js';
import { HarnessStore } from '../src/core/harness-registry.js';
import { LaunchRequestSchema } from '../src/core/types.js';
import { prepareWorkflowDraft, pinWorkflow } from '../src/adapters/declarative.js';
import { workflowExample } from '../src/core/workflow-example.js';
import { createStudioServer } from '../src/server/index.js';
import { makeTrack, productAnswer, question, runInput, ScriptedCodex, trackId, write } from './bench-fixture.js';

let root: string;
let server: Server | undefined;
const json = (value: unknown) => Readable.from([JSON.stringify(value)]);
const offline = (cmd: string, value: unknown) => agentCommand([cmd, '-'], json(value));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-agent-cli-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => {
  server?.closeAllConnections(); server?.close(); server = undefined;
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

async function serve(scenario: 'human' | 'complete' = 'complete', managed = false) {
  const track = makeTrack(root);
  const scripted = new ScriptedCodex(scenario);
  const studio = scripted.studio(root);
  server = createStudioServer(root, { orchestrator: studio, managed }).server;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = String((server.address() as AddressInfo).port);
  const call = (args: string[], input?: unknown) => agentCommand([...args, '--port', port],
    typeof input === 'string' ? Readable.from([input]) : json(input ?? {}), root) as Promise<any>;
  const send = (name: string, value: unknown) => call([name, '-'], value);
  return { call, send, port, track, scripted, studio };
}

it('checks gate field types offline and validates model names before a semantic check', async () => {
  const { port, scripted } = await serve();
  const gate = (skipLlmGate: boolean, model: unknown) => fetch('http://127.0.0.1:' + port + '/api/tracks/' + trackId + '/gate', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ staticOnly: skipLlmGate, skipLlmGate, model }),
  });
  expect((await gate(true, 42)).status).toBe(400);
  const offline = await gate(true, '-unused');
  expect(offline.status).toBe(200);
  expect(await offline.json()).toMatchObject({ status: 'PASS', llmAuditRan: false });
  const invalid = await gate(false, '-invalid');
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ error: 'Invalid Codex model or effort', code: 'error.invalidModel' });
  expect(scripted.calls).toEqual([]);
});

describe('agent CLI and prompt-only workflows', () => {
  it('prints a reusable template and validates its pin without Studio, a model or writes', async () => {
    const example = await agentCommand(['workflow-template']);
    expect(example).toEqual(workflowExample);
    expect(await offline('workflow-check', example)).toMatchObject({ valid: true, registered: false, pin: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const file = path.join(root, 'draft.json');
    write(file, JSON.stringify(example));
    expect(await agentCommand(['workflow-check', file])).toEqual(await offline('workflow-check', example));
    fs.symlinkSync(file, file + '.link');
    await expect(agentCommand(['workflow-check', file + '.link'])).rejects.toThrow(/regular input/);
    expect(fs.readdirSync(root)).toEqual(['draft.json', 'draft.json.link']);
  });

  it('keeps the process output machine-readable and suppresses invalid input and paths', () => {
    const run = (args: string[], input = '') => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'agent', ...args], {
      env: { HOME: root, PATH: process.env.PATH, TMPDIR: root }, encoding: 'utf8', input, timeout: 7000,
    });
    const help = run(['--help']);
    expect(help.status).toBe(0);
    const { commands, fields } = JSON.parse(help.stdout);
    expect(commands).toHaveProperty('plan <config>');
    expect(commands['report <runId> [locale]']).toContain(locales.join(', '));
    for (const command of ['export-site', 'export-assets']) {
      expect(commands[command]).toContain('--cohort-id');
      const missing = run([command]);
      expect(missing.status).toBe(1);
      expect(JSON.parse(missing.stderr).message).toContain('--cohort-id');
    }
    expect(fields.required).toEqual(['trackId', 'arms', 'model']);
    expect([...fields.required, ...fields.optional].sort()).toEqual(Object.keys(LaunchRequestSchema.shape).sort());
    const harness = run(['harness-template']);
    expect(JSON.parse(harness.stdout).providerEnv.apiKey).toBe('OPENAI_API_KEY');
    expect(JSON.parse(run(['harness-check', '-'], harness.stdout).stdout)).toMatchObject({ valid: true });
    const template = run(['model-template']);
    expect(template.status).toBe(0);
    const validated = run(['model-check', '-'], template.stdout);
    expect(validated.status).toBe(0);
    expect(JSON.parse(validated.stdout)).toEqual({ valid: true, registered: false, id: JSON.parse(template.stdout).id });
    write(path.join(root, 'keep'), 'occupied');
    for (const [args, error] of [
      [['--data-dir', root, 'set-check', '-'], 'invalid_track'],
      [['track', 'init', root], 'invalid_track'],
      [['workflow-check', '-'], 'invalid_workflow'],
    ] as const) {
      const rejected = run([...args], '{}');
      expect(rejected.status).toBe(1);
      expect(rejected.stdout).toBe('');
      expect(JSON.parse(rejected.stderr)).toMatchObject({ error });
      expect(rejected.stderr).not.toContain(root);
    }
    const bad = run(['workflow-check', '-'], '{"private":"unprinted-test-value",');
    expect(bad.status).toBe(1);
    expect(bad.stdout).toBe('');
    expect(JSON.parse(bad.stderr)).toMatchObject({ error: 'invalid_json' });
    expect(bad.stderr).not.toContain('unprinted-test-value');
    expect(bad.stderr).not.toContain(root);
  });

  it.each([
    { id: '../plan-first' }, { id: 'agent-default' }, { pin: 'a'.repeat(64) }, { assets: [{ source: 'x', mount: '.git' }] },
    { prompts: { ...workflowExample.prompts, task: 'Bearer fake-workflow-value' } },
    { prompts: { ...workflowExample.prompts, task: '   ' } }, { run: 'install' },
  ])('rejects unsafe or incomplete draft %#', patch => {
    expect(() => prepareWorkflowDraft({ ...workflowExample, ...patch })).toThrow(/workflow|package/i);
  });

  it('fails before connecting on invalid ports, flags, IDs, sizes or unrecognized launch fields', async () => {
    const spy = vi.spyOn(global, 'fetch');
    for (const argv of [['catalog', '--port', '65536'], ['catalog', '--port', '1.5'], ['catalog', '--port', '0'],
      ['runs', '--port=-1'], ['start', '-', '--dry-run'],
      ['status', '../private'], ['catalog', '--port', '4179', '--port', '4180'], ['cancel', 'x', 'y'], ['workflow-template', '--remote']]) {
      await expect(agentCommand(argv, json({}))).rejects.toThrow();
    }
    await expect(offline('start', { ...runInput, model: 'gpt-6-luna', orcale: true })).rejects.toThrow(/unknown/);
    await expect(offline('plan', runInput)).rejects.toThrow(/model ID/);
    await expect(offline('workflow-check', 'x'.repeat(1024 * 1024))).rejects.toThrow(/MiB/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('uses the live catalog and enforces the same draft API boundary and integrity checks as the form', async () => {
    const { send, call, port, studio } = await serve();
    for (const endpoint of ['workflows', 'runs/plan']) {
      const url = 'http://127.0.0.1:' + port + '/api/' + endpoint;
      const headers = { Origin: 'https://bad.invalid', 'Content-Type': 'application/json' };
      expect((await fetch(url, { method: 'POST', headers, body: '{}' })).status).toBe(403);
      expect((await fetch(url, { method: 'POST', body: '{}' })).status).toBe(415);
    }
    const checked = prepareWorkflowDraft(workflowExample);
    const saved = await send('workflow-create', workflowExample);
    expect(saved).toEqual({ registered: true, id: 'plan-first', pin: checked.pin });
    expect(pinWorkflow(path.join(root, 'workflows/custom/plan-first'))).toBe(checked.pin);
    await expect(send('workflow-create', workflowExample)).rejects.toThrow(/already/);
    expect(studio.workflows.list()[0].workflow).toEqual(checked);
    const file = path.resolve('workflows/example');
    expect(await call(['workflow-import', file])).toMatchObject({ registered: true, id: 'example' });
    const catalog = await call(['catalog']);
    expect(catalog.tracks).toEqual([expect.objectContaining({ trackId, trackVersion: '0.1.0', tasks: 1 })]);
    expect(catalog.workflows).toContainEqual(expect.objectContaining({ id: 'plan-first', ready: true }));
    expect(catalog.models[0].paramsSchema.properties.reasoningEffort.enum).toContain('persistent');
    expect(JSON.stringify(catalog)).not.toContain('UNPUBLISHED_FIXTURE');
    expect(JSON.stringify(catalog)).not.toContain(root);
  });

  it('resolves the real model and profile defaults and statically blocks invalid sets without creating a run', async () => {
    const { send, call, track, scripted, studio } = await serve();
    const config = { ...runInput, skipGate: false, model: 'gpt-6-luna', profileId: 'short-po' };
    const profile = JSON.parse(fs.readFileSync('profiles/strict-po.json', 'utf8'));
    profile.id = config.profileId;
    profile.loopPolicy.maxOuterTurns = 5;
    profile.loopPolicy.taskTimeoutSec = 300;
    expect(await send('profile-create', profile)).toMatchObject({ id: 'short-po' });
    expect(await send('model-register', { id: 'extra-local', displayName: 'Local CLI', runner: 'codex-cli',
      paramsSchema: { type: 'object', properties: {} } })).toMatchObject({ id: 'extra-local' });
    expect((await call(['catalog'])).models.map((m: any) => m.id)).toContain('extra-local');
    const plan = await send('plan', config);
    expect(plan).toMatchObject({ trackId, trackVersion: '0.1.0', trackDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      ready: true, started: false, taskCount: 1, gate: { status: 'PASS', staticOnly: true },
      config: { taskTimeoutSec: 300, maxOuterTurns: 5, model: 'gpt-6-luna', reasoningEffort: 'low', judgeModel: 'gpt-6-luna' } });
    await expect(send('plan', { ...config, modelParams: { reasoningEffort: 'persistent' } })).rejects.toThrow(/parameter/);
    await expect(send('plan', { ...config, arms: ['not-registered'] })).rejects.toThrow(/unavailable/);
    write(path.join(track, 'tickets/1.md'), 'UNPUBLISHED_FIXTURE');
    const blocked = await send('plan', config);
    expect(blocked).toMatchObject({ ready: false, started: false, gate: { status: 'BLOCKED' } });
    expect(JSON.stringify(blocked)).not.toContain('UNPUBLISHED_FIXTURE');
    expect(studio.store.listRuns()).toEqual([]);
    expect(scripted.calls).toEqual([]);
  });

  it('keeps blocked receipts on stdout and malformed commands on stderr across a process boundary', () => {
    const run = (args: string[], input = '') => spawnSync(process.execPath,
      ['--import', 'tsx', 'src/cli.ts', 'agent', ...args, '--data-dir', root], {
        input, encoding: 'utf8', env: { HOME: root, TMPDIR: root, PATH: process.env.PATH }, timeout: 12000,
      });
    const track = makeTrack(root);
    write(path.join(track, 'tickets/1.md'), 'UNPUBLISHED_FIXTURE');
    const archive = path.join(root, 'truncated.tar.gz');
    write(archive, 'sensitive-test-payload');
    for (const [args, receipt] of [
      [['set-check', track], { ready: false, status: 'BLOCKED' }],
      [['gate', trackId, '--tracks-dir', path.dirname(track)], { ready: false, status: 'BLOCKED', llmAuditRan: false }],
      [['verify-bundle', archive], { valid: false, status: 'TAMPERED' }],
    ] as const) {
      const result = run([...args]);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toMatchObject(receipt);
      expect(result.stdout).not.toContain(root);
      expect(result.stdout).not.toMatch(/UNPUBLISHED_FIXTURE|sensitive-test-payload/);
    }
    const file = path.join(track, 'exam.json');
    const exam = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete exam.trackVersion;
    write(file, JSON.stringify(exam));
    const missing = run(['set-check', track]);
    expect(missing.status).toBe(1);
    expect(JSON.parse(missing.stdout)).toMatchObject({
      ready: false, status: 'BLOCKED', checks: [{ id: 'schema', status: 'FAIL', details: expect.stringContaining('trackVersion') }],
    });
    expect(JSON.parse(missing.stdout)).not.toHaveProperty('trackDigest');
    for (const args of [
      ['report', 'run', 'en', '--locale', 'ja'],
      ['gate', trackId, '--model', 'unexpected'],
      ['view', 'run', '--metrics', 'totalTokens', '--metrics', 'totalTokens'],
      ['start', '-', '--request-id', 'bad-id'],
    ]) {
      const result = run(args, '{"private":"sensitive-test-payload"}');
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(JSON.parse(result.stderr)).toMatchObject({ error: expect.stringMatching(/^invalid_/) });
      expect(result.stderr).not.toContain(root);
      expect(result.stderr).not.toContain('sensitive-test-payload');
    }
    expect(fs.existsSync(path.join(root, 'runs'))).toBe(false);
  });

  it('counts UTF-8 bytes across chunks and keeps the exact stdin limit inclusive', async () => {
    const draft = JSON.stringify({ ...workflowExample, displayName: '測試' });
    const padded = Buffer.from(draft + ' '.repeat(1024 * 1024 - Buffer.byteLength(draft)));
    const split = padded.indexOf('測') + 1;
    const check = (...extra: Buffer[]) => agentCommand(['workflow-check', '-'],
      Readable.from([padded.subarray(0, split), padded.subarray(split), ...extra]), root);
    await expect(check()).resolves.toEqual(await offline('workflow-check', JSON.parse(draft)));
    await expect(check(Buffer.from(' '))).rejects.toMatchObject({ code: 'invalid_input' });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('freezes stdin bytes even when a reader reuses its buffer for the next chunk', async () => {
    const expected = await offline('workflow-check', workflowExample);
    async function* chunks() {
      const buffer = Buffer.alloc(32);
      const input = Buffer.from(JSON.stringify(workflowExample));
      for (let start = 0; start < input.length; start += buffer.length) {
        const count = input.copy(buffer, 0, start, start + buffer.length);
        yield buffer.subarray(0, count);
      }
    }
    await expect(agentCommand(['workflow-check', '-'], chunks(), root)).resolves.toEqual(expected);
  });

  it('rejects scoped flags on unrelated commands without applying a catalog change', async () => {
    const { call, scripted } = await serve();
    const list = await call(['catalog']);
    for (const flag of [
      '--max-rework-rounds=2', '--skip-handoff-qa', '--model=unused', '--from-task=task-01',
      '--keep-previous=2', '--skip-llm-gate', '--regrade', '--from-checkpoint', '--skip-incompatible-arms',
    ]) {
      await expect(call(['catalog', 'hide', 'workflow', 'agent-default', flag])).rejects.toMatchObject({
        code: 'invalid_input', message: 'Use the appropriate command for these options.',
      });
    }
    expect((await call(['catalog'])).workflows).toEqual(list.workflows);
    expect(scripted.calls).toEqual([]);
  });

  it('forwards the reviewed track digest on CLI start and rejects drift', async () => {
    const { call, studio } = await serve();
    const input = { ...runInput, model: 'gpt-6.3-astra' };
    await expect(call(['start', '-'], { ...input, expectedTrackDigest: 'broken' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(call(['start', '-'], { ...input, expectedTrackDigest: 'a'.repeat(64) })).rejects.toMatchObject({ code: 'http_409' });
    expect(studio.store.listRuns()).toEqual([]);
  });

  it('accepts exactly one competing reply and replays a completed launch receipt after controller restart', async () => {
    const { send, call, studio, scripted } = await serve('human');
    const config = { ...runInput, oracleEnabled: false, model: 'gpt-6.3-astra' };
    const { requestId } = await send('plan', config);
    const args = ['start', '-', '--request-id', requestId];
    const { runId } = await call(args, config);
    const waiting = await call(['watch', runId, '--timeout', '12']);
    expect(waiting.pending).toHaveLength(1);
    const { armId, taskId, id } = waiting.pending[0];
    const answers = ['Exclude archived accounts.', 'Include every archived account.'];
    const attempts = await Promise.allSettled(answers.map(answer =>
      call(['reply', runId, armId, taskId, id, '-'], answer)));
    const winner = attempts.findIndex(reply => reply.status === 'fulfilled');
    expect(winner).toBeGreaterThanOrEqual(0);
    expect(attempts[winner]).toMatchObject({ value: { ok: true } });
    expect(attempts[1 - winner]).toMatchObject({ status: 'rejected', reason: { code: 'http_409' } });
    await vi.waitFor(() => expect(studio.isActive(runId)).toBe(false), { timeout: 16000 });
    expect(scripted.answers).toHaveLength(1);
    expect(scripted.answers[0]).toContain(answers[winner]);
    expect(scripted.answers[0]).not.toContain(answers[1 - winner]);
    const events = studio.store.readEvents(runId, 0).filter(e => e.type === 'human.reply');
    expect(events).toMatchObject([{ armId, taskId, payload: { questionId: id } }]);
    const before = await call(['verdict', runId]);
    expect(before.audit.status).toBe('PASS');
    await new Promise<void>(resolve => server!.close(() => resolve()));
    const restarted = await serve('complete');
    expect(await restarted.call(args, config)).toMatchObject({ runId, hasVerdict: true });
    await expect(restarted.call(args, { ...config, autoGrade: false })).rejects.toMatchObject({ code: 'http_409' });
    expect(restarted.scripted.calls).toHaveLength(0);
    expect(restarted.studio.store.listRuns().map(run => run.runId)).toEqual([runId]);
    expect(await restarted.call(['verdict', runId])).toEqual(before);
  });

  it('drives a server run, reads a pending question, rejects a stale answer and merges both real PRs', async () => {
    const { send, call, scripted, studio } = await serve('human');
    await send('workflow-create', workflowExample);
    const config = { ...runInput, arms: ['agent-default', 'plan-first'], model: 'gpt-6.3-astra', concurrency: 2, oracleEnabled: false,
      modelParams: { reasoningEffort: 'high', serviceTier: 'fast' } };
    const { requestId } = await send('plan', config);
    expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
    const launch = (data: unknown) => call(['start', '-', '--request-id', requestId], data);
    const [started, repeated] = await Promise.all([launch(config), launch(config)]);
    expect(started.runId).toBe(repeated.runId);
    const identity = { trackId, trackVersion: '0.1.0', trackDigest: expect.stringMatching(/^[a-f0-9]{64}$/) };
    expect(started).toMatchObject(identity);
    expect(repeated).toMatchObject(identity);
    expect(studio.store.listRuns()).toHaveLength(1);
    await expect(launch({ ...config, concurrency: 1 })).rejects.toThrow(/another configuration/);
    expect(started.url).toBe(started.links.live);
    expect(started.live).toContain('/?tab=live&run=' + started.runId);
    const status = () => call(['status', started.runId]);
    await vi.waitFor(async () => expect((await status()).pending).toHaveLength(1), { timeout: 12000 });
    const atQuestion = await call(['watch', started.runId, '--timeout', '8']);
    expect(atQuestion).toMatchObject({ ...identity, schemaVersion: 1, terminal: false, ownedHere: true,
      progress: { total: 2 }, links: started.links });
    const pending = atQuestion.pending[0];
    expect(atQuestion.url).toBe(pending.url);
    expect(pending.url).toBe(started.live + '&arm=agent-default&task=task-01');
    expect(pending).toMatchObject({ question, armId: 'agent-default', taskId: 'task-01' });
    const activity = async () => (await fetch(new URL('/api/activity', started.live))).json();
    expect(await activity()).toEqual({ active: 1, pending: [
      { runId: started.runId, armId: 'agent-default', taskId: 'task-01', id: pending.id },
    ] });
    const answer = (id: string) => call(['reply', started.runId, pending.armId, pending.taskId, id, '-'], productAnswer);
    await expect(answer('11111111-3333-4444-8555-000000000000')).rejects.toThrow(/no longer/);
    expect(await answer(pending.id)).toEqual({ ok: true });
    await vi.waitFor(() => expect(studio.isActive(started.runId)).toBe(false), { timeout: 16000 });
    const done = await call(['watch', started.runId]);
    expect(await activity()).toEqual({ active: 0, pending: [] });
    expect(done).toMatchObject({ status: 'completed', terminal: true, url: started.links.evidence,
      progress: { passed: 2, total: 2, finished: 2, failed: 0 }, pending: [] });
    expect((await launch(config)).runId).toBe(started.runId);
    const details = await call(['details', started.runId]);
    expect(details.state).not.toHaveProperty('launchReceipt');
    expect(details.state.config.model).toBe(config.model);
    expect(await call(['events', started.runId])).toEqual(details.recentEvents);
    expect(await call(['forge', started.runId, 'plan-first'])).toMatchObject({ pullRequests: [{ number: 1, state: 'merged' }] });
    expect((await call(['diff', started.runId, 'plan-first', '1'])).diff).toContain('diff --git');
    expect((await call(['report', started.runId, 'en'])).markdown).toContain('DayTwoBench');
    expect(scripted.answers[0]).toContain(productAnswer);
    expect(scripted.calls.some(c => c.prompt.includes('plans/task-01.md'))).toBe(true);
    const verdict = await call(['verdict', started.runId]);
    for (const id of config.arms) expect(verdict.arms[id].forge).toMatchObject({ valid: true, mergedPrs: 1 });
    expect((await call(['runs']))[0].runId).toBe(started.runId);
    expect(studio.store.loadState(started.runId)?.config.modelParams).toMatchObject(config.modelParams);
    expect(JSON.stringify(await status())).not.toContain(root);
    const before = scripted.calls.length;
    const recalculated = await call(['grade-offline', started.runId]);
    expect(recalculated.schemaVersion).toBe(1);
    expect(scripted.calls).toHaveLength(before);
  });

  it('cancels only the requested active run and refuses a second cancellation', async () => {
    const { call, send, studio } = await serve('human', true);
    const { runId } = await send('start', { ...runInput, oracleEnabled: false, model: 'gpt-6.3-astra' });
    await vi.waitFor(async () => expect((await call(['status', runId])).pending).toHaveLength(1), { timeout: 12000 });
    await expect(call(['down'])).rejects.toThrow(/busy/);
    expect(fs.readdirSync(path.join(root, '.local')).filter(x => x.startsWith('stop-'))).toEqual([]);
    expect(await call(['cancel', runId])).toEqual({ ok: true });
    await vi.waitFor(() => expect(studio.isActive(runId)).toBe(false), { timeout: 5000 });
    await expect(call(['cancel', runId])).rejects.toThrow(/cannot be cancelled/);
    expect((await call(['status', runId])).status).toBe('cancelled');
    expect(await call(['down'])).toEqual({ stopped: true });
    expect(server?.listening).toBe(false);
  });

  it('discovers public catalog metadata without exposing hidden material or provider endpoints', async () => {
    const { call } = await serve();
    const set = await call(['inspect', 'set', trackId]);
    expect(set).toMatchObject({ trackId, trackVersion: '0.1.0' });
    expect(set.tasks).toEqual([{ id: 'task-01', order: 1, title: 'Export active accounts' }]);
    expect(JSON.stringify(set)).not.toMatch(/UNPUBLISHED|expectsOwnerDecision|grading\.mjs|owner-brief/);
    expect((await call(['inspect', 'model', 'gpt-6-luna'])).paramsSchema.properties.reasoningEffort.default).toBe('low');
    expect(await call(['inspect', 'workflow', 'agent-default'])).toMatchObject({ vendor: { ready: true } });
    expect((await call(['inspect', 'profile', 'strict-po'])).owner.noSpoilerRule).toBeTruthy();
    expect((await call(['workflow-pin', 'workflows/example'])).pin).toBe(pinWorkflow('workflows/example'));
    await expect(call(['inspect', 'model', 'unavailable'])).rejects.toThrow(/matching/);
  });

  it('streams only changed snapshots and returns on timeout without disturbing the run', async () => {
    const { studio, port } = await serve();
    const run = studio.createRun({ ...runInput, model: 'gpt-6.3-astra' });
    const emit = vi.fn();
    await agentCommand(['watch', run.runId, '--timeout', '1', '--port', port], json({}), root, emit);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toMatchObject({ terminal: false, status: 'created', ownedHere: false });
    expect(studio.store.loadState(run.runId)?.status).toBe('created');
    expect(JSON.stringify(emit.mock.calls)).not.toMatch(/recentEvents|threadId|oracleExchanges|codexHomeDir|providerBlock|lastMessage/);
  });

  it('refuses foreign working directories, conflicting catalogs and foreground shutdown', async () => {
    const { call, port } = await serve();
    expect(await call(['up', '--tracks-dir', path.join(root, 'tracks')])).toEqual({
      url: 'http://127.0.0.1:' + port + '/', managed: false, started: false, reused: true, version: JSON.parse(fs.readFileSync('package.json', 'utf8')).version,
    });
    await expect(call(['catalog', '--tracks-dir', root])).rejects.toThrow(/different catalog/);
    await expect(call(['catalog', '--workflows-dir', root])).rejects.toThrow(/different catalog/);
    await expect(call(['down'])).rejects.toThrow(/foreground/);
    await expect(agentCommand(['up', '--port', port], json({}), path.join(root, 'tracks'))).rejects.toThrow(/workspace/);
    expect(server?.listening).toBe(true);
  });

  it('requires a local one-use proof, same origin and correct instance before accepting a stop', async () => {
    const { call, port } = await serve('complete', true);
    const origin = 'http://127.0.0.1:' + port;
    const url = origin + '/api/studio/stop';
    const headers = { Origin: origin, 'Content-Type': 'application/json' };
    const body = JSON.stringify({ proof: '11111111-3333-4444-8555-000000000000' });
    const post = (fields: Record<string, string>) => fetch(url, { method: 'POST', body, headers: fields });
    expect((await post({})).status).toBe(415);
    expect((await post({ ...headers, Origin: 'https://other.invalid' })).status).toBe(403);
    expect((await post({ ...headers, 'X-DayTwoBench-Instance': 'wrong' })).status).toBe(409);
    expect((await post(headers)).status).toBe(403);
    expect(server?.listening).toBe(true);
    expect(await call(['down'])).toEqual({ stopped: true });
    expect(server?.listening).toBe(false);
    expect(fs.readdirSync(path.join(root, '.local'))).toEqual([]);
  });

  it('never posts benchmark data or follows redirects on an unrelated loopback port', async () => {
    const requests: string[] = [];
    server = createServer((req, res) => {
      requests.push(req.method + ' ' + req.url);
      res.writeHead(301, { Location: '/wrong' }); res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = String((server.address() as AddressInfo).port);
    await expect(agentCommand(['start', '-', '--port', port], json({ ...runInput, model: 'gpt-6-luna' }), root)).rejects.toThrow(/health/);
    expect(requests).toEqual(['GET /api/health']);
    expect(server.listening).toBe(true);
  });

  it('validates the local bootstrap before loading any dependencies or running the installer', () => {
    const entry = path.join(root, 'daytwobench');
    fs.copyFileSync('daytwobench', entry);
    write(path.join(root, 'package.json'), '{"type":"module"}');
    const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], {
      env: { HOME: root, PATH: root }, cwd: path.dirname(root), encoding: 'utf8',
    });
    const first = run('doctor');
    expect(JSON.parse(first.stdout)).toMatchObject({ ready: false, pnpm: false, codex: false, built: false });
    expect(JSON.parse(run('setup').stderr).error).toBe('pnpm_missing');
    expect(JSON.parse(run('start', '-').stderr).error).toBe('setup_required');
    write(path.join(root, 'pnpm'), '#!/bin/sh\nprintf "%s\\n" "$*" >> steps\necho sensitive-fixture >&2\nexit 1\n');
    fs.chmodSync(path.join(root, 'pnpm'), 0o700);
    const failure = run('setup', '--offline');
    expect(failure.status).toBe(1);
    expect(JSON.parse(failure.stderr).error).toBe('dependencies_failed');
    expect(failure.stderr).not.toContain('sensitive-fixture');
    expect(fs.readFileSync(path.join(root, 'steps'), 'utf8')).toBe('install --frozen-lockfile --offline\n');
    expect(first.stdout + failure.stderr).not.toContain(root);
  });
});

describe('four-layer agent operations', () => {
  it('rejects unknown routes and cross-site writes on catalog routes', async () => {
    const { port } = await serve();
    const origin = 'http://127.0.0.1:' + port;
    expect((await fetch(origin + '/api/unknown')).status).toBe(404);
    for (const route of ['catalog/clone', 'catalog/hide', 'catalog/restore', 'compat-check', 'suites', 'tracks']) {
      const result = await fetch(origin + '/api/' + route, {
        method: 'POST', headers: { Origin: 'https://elsewhere.invalid', 'Content-Type': 'application/json' }, body: '{}',
      });
      expect(result.status).toBe(403);
    }
  });
  it('supports a script-free set through the CLI plus read-only clones and an editable knowledge file', async () => {
    const { call, send, track } = await serve();
    const template = await call(['set-template']);
    expect(template.trackVersion).toBe('0.1.0');
    const draft = { ...template, tasks: [{ id: 'task-01', title: 'Count days', ticket: 'Return a day count for an inclusive date range.' }] };
    expect(await send('set-check', draft)).toMatchObject({ ready: true, registered: false, trackVersion: '0.1.0' });
    expect(await call(['set-check', track])).toMatchObject({ ready: true });
    expect(await send('set-create', draft)).toMatchObject({ id: draft.trackId, trackVersion: '0.1.0' });
    const created = await call(['set-draft', draft.trackId]);
    const dir = path.join(root, 'tracks/custom', draft.trackId);
    await call(['set-update', draft.trackId, '-'], { ...created, trackVersion: '0.1.0-rc.1', knowledge: 'Count both endpoints.' });
    const manifest = () => JSON.parse(fs.readFileSync(path.join(dir, 'exam.json'), 'utf8'));
    expect(manifest().schemaVersion).toBe(1);
    expect(manifest().trackVersion).toBe('0.1.0-rc.1');
    expect(manifest().ownerKnowledgeFile).toBe('product-knowledge.md');
    expect(fs.readFileSync(path.join(dir, 'product-knowledge.md'), 'utf8')).toBe('Count both endpoints.');
    const updated = await call(['set-draft', draft.trackId]);
    await call(['set-update', draft.trackId, '-'], { ...updated, knowledge: '' });
    expect(manifest()).not.toHaveProperty('ownerKnowledgeFile');
    expect(manifest().trackVersion).toBe('0.1.0-rc.1');
    expect(fs.existsSync(path.join(dir, 'product-knowledge.md'))).toBe(false);
    const id = 'tracked-copy';
    expect((await call(['set-clone', trackId, id])).track.forkedFrom.id).toBe(trackId);
    const copy = await call(['set-draft', id]);
    expect(copy.knowledge).toContain('Only active accounts');
    const copyManifest = path.join(root, 'tracks/custom', id, 'exam.json');
    const beforeEdit = JSON.parse(fs.readFileSync(copyManifest, 'utf8'));
    expect(copy.graders).toBeUndefined();
    await call(['set-update', id, '-'], { ...copy, knowledge: 'All posted entries are final.' });
    expect((await call(['set-draft', id])).knowledge).toBe('All posted entries are final.');
    const afterEdit = JSON.parse(fs.readFileSync(copyManifest, 'utf8'));
    expect(beforeEdit.schemaVersion).toBe(2);
    expect(afterEdit.schemaVersion).toBe(beforeEdit.schemaVersion);
    expect(afterEdit.ownerKnowledgeFile).toBe(beforeEdit.ownerKnowledgeFile);
    expect(afterEdit.ownerAdrFile).toBe(beforeEdit.ownerAdrFile);
    await expect(call(['set-delete', trackId])).rejects.toThrow(/read-only/);
    await call(['set-delete', id]);
    await call(['set-delete', draft.trackId]);
  });
  it('exercises model and profile editing and enforces role restrictions on every launch path', async () => {
    const { call, send, studio } = await serve();
    const profile = await call(['profile-template']);
    expect(await send('profile-check', profile)).toMatchObject({ valid: true });
    await send('profile-create', profile);
    await call(['profile-update', profile.id, '-'], { ...profile, name: 'Edited' });
    expect((await call(['inspect', 'profile', profile.id])).name).toBe('Edited');
    expect((await call(['profile-clone', 'strict-po', 'copy'])).profile.forkedFrom.id).toBe('strict-po');
    const model = await call(['model-template']);
    expect(await send('model-check', model)).toMatchObject({ valid: true });
    await send('model-register', model);
    const pricing = { inputPer1M: 1, cachedInputPer1M: 0, outputPer1M: 4 };
    await call(['model-update', model.id, '-'], { ...model, pricing });
    const entry = await call(['inspect', 'model', model.id]);
    expect(entry.roles).toEqual(['auxiliary']);
    expect(entry.pricing).toEqual(pricing);
    expect(entry.endpoint).toBeUndefined();
    const config = { ...runInput, model: model.id };
    expect((await send('compat-check', config)).findings).toContainEqual({ code: 'auxiliary_only', role: 'agent', detail: model.id });
    for (const command of ['plan', 'start']) await expect(send(command, config)).rejects.toMatchObject({ findings: [{ code: 'auxiliary_only' }] });
    const suite = await call(['suite', '-', '--dry-run'], { arms: config.arms, model: model.id, trackIds: [trackId] });
    expect(suite).toMatchObject({ ready: false, started: false, matrix: [{ findings: [{ code: 'auxiliary_only' }] }] });
    expect(studio.store.listRuns()).toHaveLength(0);
    for (const name of [profile.id, 'copy']) await call(['profile-delete', name]);
    await call(['model-delete', model.id]);
  });
  it('hides and restores originals, materializes a contender and records skipped suite cells', async () => {
    const { call, studio } = await serve();
    const id = 'baseline-copy';
    const { workflow } = await call(['workflow-clone', 'agent-default', id]);
    const { displayName, paradigm, description, color, prompts } = workflow;
    await call(['workflow-update', id, '-'], { displayName, paradigm, description, color, prompts, compatibility: { languages: ['python'] } });
    const plan = await call(['suite', '-', '--dry-run', '--skip-incompatible-arms'], {
      trackIds: [trackId], arms: ['agent-default', id], model: 'gpt-6-luna',
    });
    expect(plan).toMatchObject({ ready: true, matrix: [{ skipped: [{ armId: id, findings: [{ code: 'language' }] }] }] });
    await call(['workflow-delete', id]);
    for (const [kind, key] of [['workflow', 'agent-default'], ['profile', 'strict-po'], ['model', 'gpt-6-luna'], ['set', trackId]]) {
      await call(['catalog', 'hide', kind, key]);
      expect((await call(['catalog', 'hidden']))[kind]).toContain(key);
      await expect(call(['inspect', kind, key])).rejects.toThrow();
      await call(['catalog', 'restore', kind, key]);
      expect(await call(['inspect', kind, key])).toBeTruthy();
    }
    expect(await call(['catalog', 'restore'])).toEqual({});
    expect(studio.store.listRuns()).toHaveLength(0);
  });
  it('edits run metadata and keeps grade flags mutually exclusive', async () => {
    const { call, studio } = await serve();
    const run = studio.createRun(runInput);
    expect(await call(['run-meta', run.runId, '-'], { tags: ['draft'], notes: 'Inspect the first task.' })).toMatchObject({ tags: ['draft'] });
    expect((await call(['run-meta', run.runId])).notes).toContain('first task');
    await expect(call(['retry', run.runId, '--full', '--from-checkpoint'])).rejects.toThrow();
    await expect(call(['grade', run.runId, '--max-rework-rounds', '3'])).rejects.toThrow();
    await expect(call(['run-meta', run.runId, '-'], { tags: ['/Users/fixture/private'] })).rejects.toThrow();
  });
});

it('enables the audited escalation policy explicitly through plan and start', async () => {
  const { call } = await serve('human');
  const cfg = { ...runInput, model: 'gpt-6.3-astra' };
  expect((await call(['plan', '-'], cfg)).config.autoApproveEscalations).toBe(false);
  const plan = await call(['plan', '-', '--auto-approve-escalations'], cfg);
  expect(plan.config.autoApproveEscalations).toBe(true);
  const run = await call(['start', '-', '--auto-approve-escalations', '--request-id', plan.requestId], cfg);
  expect(run.autoApproveEscalations).toBe(true);
  const status = await call(['watch', run.runId, '--timeout', '15']);
  expect(status).toMatchObject({ autoApprovedCount: 1, status: 'completed', pending: [] });
  expect((await call(['details', run.runId])).oracleExchanges.at(-1)).toMatchObject({ channel: 'auto_approve' });
  await expect(call(['runs', '--auto-approve-escalations'])).rejects.toThrow();
});

describe('agent harness control plane', () => {
  it('measures HTTP limits in bytes and never registers a partial or oversized definition', async () => {
    const { port, call } = await serve();
    const origin = 'http://127.0.0.1:' + port;
    const template = await call(['harness-template']);
    const json = JSON.stringify({ ...template, displayName: '本地助手' });
    const exact = Buffer.from(json + ' '.repeat(64 * 1024 - Buffer.byteLength(json)));
    const submit = (body: Buffer<ArrayBuffer>) => fetch(origin + '/api/harnesses', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body,
    });
    const oversized = await submit(Buffer.concat([exact, Buffer.from(' ')]));
    expect(oversized.status).toBe(400);
    expect(await oversized.json()).toEqual({ error: 'Body too large', code: 'error.body' });
    const incomplete = await submit(exact.subarray(0, exact.indexOf('本') + 1));
    expect(incomplete.status).toBe(400);
    expect(await incomplete.json()).toEqual({ error: 'Invalid JSON.', code: 'error.badJson' });
    await expect(call(['inspect', 'harness', template.id])).rejects.toMatchObject({ code: 'not_found' });
    const saved = await submit(exact);
    expect(saved.status).toBe(201);
    expect(await saved.json()).toMatchObject({ harness: { id: template.id, displayName: '本地助手' } });
  });

  it('checks offline, rejects unsafe inputs and sends no provider or filesystem information to discovery', async () => {
    const template = await agentCommand(['harness-template']) as any;
    const checked = await offline('harness-check', template) as any;
    expect(checked).toMatchObject({ valid: true, registered: false, id: template.id, digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(fs.readdirSync(root)).toEqual([]);
    for (const patch of [{ executable: '../client' }, { id: '../other' }, { args: ['--auth', 'private-value'] }, { token: 'private-value' }]) {
      await expect(offline('harness-check', { ...template, ...patch })).rejects.toMatchObject({ code: 'invalid_harness' });
    }
    const { call, send, port, studio } = await serve();
    const origin = 'http://127.0.0.1:' + port;
    for (const [method, url] of [['POST', '/api/harnesses'], ['DELETE', '/api/harnesses/' + template.id]]) {
      for (const [source, mime, status] of [['https://elsewhere.invalid', 'application/json', 403], [origin, 'text/plain', 415]] as const) {
        const response = await fetch(origin + url, { method, headers: { Origin: source, 'Content-Type': mime }, body: JSON.stringify(template) });
        expect(response.status).toBe(status);
      }
    }
    const emptyWrite = await fetch(origin + '/api/harnesses/' + template.id, { method: 'DELETE', headers: { 'Content-Length': '0' } });
    expect(emptyWrite.status).toBe(415);
    expect(await send('harness-register', template)).toEqual({ registered: true, id: template.id, pin: checked.digest });
    expect(new HarnessStore(root).get(template.id).providerEnv?.apiKey).toBe('OPENAI_API_KEY');
    await expect(send('harness-register', template)).rejects.toThrow(/already exists/);
    const list = await call(['harnesses']);
    expect(list.map((h: any) => h.id)).toEqual(['codex-cli', 'claude-code', 'opencode', template.id]);
    expect(list.find((h: any) => h.id === template.id)).toMatchObject({ origin: 'custom', protocol: 'openai-chat', dockerReady: false });
    expect((await call(['catalog'])).harnesses).toEqual(list);
    expect(await call(['inspect', 'harness', template.id])).toEqual(list.at(-1));
    expect(JSON.stringify(list)).not.toMatch(/OPENAI_API_KEY|private-value|providerEnv|resumeArgs/);
    expect(JSON.stringify(list)).not.toContain(root);
    const input = { ...runInput, model: 'gpt-6-luna' };
    const findings = (await call(['compat-check', '-', '--harness', template.id], input)).findings;
    expect(findings.map((f: any) => f.code)).toEqual(expect.arrayContaining(['harness_sandbox', 'harness_model']));
    await expect(call(['plan', '-', '--harness', template.id], input)).rejects.toMatchObject({
      findings: expect.arrayContaining([expect.objectContaining({ code: 'harness_sandbox' })]),
    });
    expect((await call(['plan', '-', '--harness', 'codex-cli'], input)).ready).toBe(true);
    await expect(call(['harness-delete', 'codex-cli'])).rejects.toThrow(/custom/);
    await expect(call(['harness-delete', '../unsafe'])).rejects.toThrow();
    expect(await call(['harness-delete', template.id])).toEqual({ ok: true });
    await expect(call(['inspect', 'harness', template.id])).rejects.toThrow(/No matching/);
    expect(studio.store.listRuns()).toEqual([]);
  });
});

it('requires transitive server modules before doctor reports a built release ready', () => {
  for (const name of ['daytwobench', 'package.json', 'dist', 'web/dist']) {
    fs.cpSync(name, path.join(root, name), { recursive: true });
  }
  write(path.join(root, 'release.json'), '{}');
  write(path.join(root, 'node_modules/zod/package.json'), '{}');
  const doctor = () => {
    const result = spawnSync(process.execPath, ['daytwobench', 'doctor'], {
      cwd: root, env: { HOME: root, PATH: root }, encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout);
  };
  expect(doctor()).toMatchObject({ built: true, ready: true });
  fs.unlinkSync(path.join(root, 'dist/core/input-limits.js'));
  expect(doctor()).toMatchObject({ dependencies: true, built: false, ready: false });
});

it('detects missing runtime entry points and web chunks before importing the CLI', () => {
  for (const name of ['daytwobench', 'package.json']) fs.copyFileSync(name, path.join(root, name));
  const { studioRuntimeFiles } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const probe = () => {
    const result = spawnSync(process.execPath, ['daytwobench', 'doctor'], {
      cwd: root, env: { HOME: root, PATH: root }, encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout).built;
  };
  for (const name of studioRuntimeFiles) write(path.join(root, name), 'fixture');
  const modules = studioRuntimeFiles.filter((name: string) => name.endsWith('.js') && name.startsWith('dist/'));
  write(path.join(root, 'dist/runtime-files.json'), JSON.stringify(modules.map((name: string) => name.slice(5))));
  const manifest = path.join(root, 'web/dist/.vite/manifest.json');
  const page = path.join(root, 'web/dist/index.html');
  const entry = { file: 'assets/app.js', css: ['assets/styles.css'], dynamicImports: ['lazy'] };
  write(manifest, JSON.stringify({ 'index.html': entry, lazy: { file: 'assets/report.js' } }));
  for (const asset of ['app.js', 'styles.css', 'report.js']) write(path.join(root, 'web/dist/assets', asset), 'asset');
  expect(probe()).toBe(false);
  write(page, '<script type="module" src="/assets/app.js"></script>');
  expect(probe()).toBe(true);
  for (const name of ['dist/server/index.js', 'dist/engine/orchestrator.js', 'dist/grader/worker.js',
    'dist/run-worker.js', 'dist/cli.js', 'dist/agent-cli.js', 'dist/grader/site-client.mjs',
    'dist/forge/forge-cli.mjs', 'web/dist/appearance.js', 'web/dist/assets/report.js', 'web/dist/assets/styles.css']) {
    const file = path.join(root, name);
    fs.unlinkSync(file);
    expect(probe(), name).toBe(false);
    write(file, 'fixture');
  }
  write(manifest, JSON.stringify({ 'index.html': entry }));
  expect(probe()).toBe(false);
  write(manifest, '{');
  expect(probe()).toBe(false);
});

it('forwards Docker sandbox selection to track discovery and returns its findings', async () => {
  const { call } = await serve();
  const seen: string[] = [];
  server!.on('request', req => seen.push(req.url!));
  const catalog = await call(['catalog', '--sandbox', 'docker']);
  expect(seen).toContain('/api/tracks?sandbox=docker');
  expect(catalog.tracks[0]).toMatchObject({ sandbox: 'docker', hostIssues: [] });
});

it.each(['aggregate', 'export'])('returns a client error for empty or oversized %s selections', async route => {
  const { port } = await serve();
  for (const selection of [{ tag: 'nonexistent' }, { runs: Array.from({ length: 257 }, (_, i) => 'run-' + i) }]) {
    const response = await fetch('http://127.0.0.1:' + port + '/api/' + route, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...selection, format: 'csv' }) });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'invalid_selection' });
  }
});

it('replays continuous SSE sequences beyond one polling batch', async () => {
  const { studio, port } = await serve();
  const { runId } = studio.createRun(runInput);
  const { RunStore } = await import('../src/core/store.js');
  const writer = new RunStore(studio.store.runsRoot);
  const append = () => {
    let last = 0;
    for (let n = 0; n < 310; n++) last = writer.emitEvent(runId, 'log', { n }).seq;
    return last;
  };
  const first = append();
  const stream = await fetch('http://127.0.0.1:' + port + '/api/runs/' + runId + '/events',
    { headers: { 'Last-Event-ID': '1' }, signal: AbortSignal.timeout(10000) });
  const reader = stream.body!.getReader(), decode = new TextDecoder();
  let text = '';
  try {
    for (const last of [first, append()]) {
      while (!text.includes('id: ' + last + '\n')) text += decode.decode((await reader.read()).value, { stream: true });
      expect([...text.matchAll(/^id: (\d+)$/gm)].map(m => Number(m[1])).filter(n => n <= last))
        .toEqual(Array.from({ length: last - 1 }, (_, i) => i + 2));
    }
  } finally { await reader.cancel(); }
});

it('keeps argv order across repeated run groups, inline options and duplicates', async () => {
  const aggregate = await import('../src/grader/aggregate.js');
  const select = vi.spyOn(aggregate, 'selectReports').mockImplementation(() => { throw new Error('Selection captured'); });
  await expect(agentCommand(['view', '--runs', 'A', 'B', '--runs=C', 'D', 'B', '--compare'], undefined, root))
    .rejects.toThrow('Selection captured');
  expect(select.mock.calls[0][1]).toMatchObject({ runs: ['A', 'B', 'C', 'D'] });
});

it('exits successfully after removing a local tool binding even though it is now unbound', async () => {
  const { port, call } = await serve();
  write(path.join(root, '.local/tools/bindings.json'), JSON.stringify({ compiler: path.join(root, 'absent') }));
  const { runAgentCli } = await import('../src/agent-cli.js');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const previous = process.exitCode;
  try {
    process.exitCode = 0;
    await runAgentCli(['tools', 'unset', 'compiler', '--port', port], root);
    expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({ id: 'compiler', bound: false });
    expect(process.exitCode).toBe(0);
    expect(await call(['tools', 'list'])).toEqual([]);
  } finally { process.exitCode = previous; }
});

it('preserves the requested isolation mode in catalog examples', async () => {
  const { call } = await serve();
  for (const sandbox of ['docker', 'seatbelt']) {
    const catalog = await call(['catalog', '--sandbox', sandbox]);
    expect.soft(catalog.exampleConfig).toMatchObject({ isolationMode: sandbox });
  }
});

it('validates cancellation payloads before touching the run or arm', async () => {
  const { studio, port } = await serve();
  const run = studio.createRun(runInput);
  const runCancel = vi.spyOn(studio, 'cancelRun').mockReturnValue(true);
  const armCancel = vi.spyOn(studio, 'cancelArm').mockReturnValue(true);
  for (const suffix of ['/cancel', '/arms/agent-default/cancel']) {
    const post = (body: string) => fetch('http://127.0.0.1:' + port + '/api/runs/' + run.runId + suffix,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    for (const body of ['{', '{"force":true}', ' '.repeat(2 * 1024 * 1024 + 1)]) {
      expect.soft([400, 413]).toContain((await post(body)).status);
    }
    const cancel = suffix === '/cancel' ? runCancel : armCancel;
    expect.soft(cancel).not.toHaveBeenCalled();
    for (const body of ['', '{}']) expect((await post(body)).status).toBe(200);
    expect.soft(cancel).toHaveBeenCalledTimes(2);
  }
});

it('treats blank or nondecimal SSE cursors as tail subscriptions but accepts zero', async () => {
  const { studio, port } = await serve();
  const { runId } = studio.createRun(runInput);
  let last = 0;
  for (let n = 0; n < 130; n++) last = studio.store.emitEvent(runId, 'log', { n }).seq;
  for (const cursor of ['', '   ', '1e1', '0x1', '+2', '0']) {
    const response = await fetch('http://127.0.0.1:' + port + '/api/runs/' + runId + '/events',
      { headers: { 'Last-Event-ID': cursor }, signal: AbortSignal.timeout(3000) });
    const reader = response.body!.getReader();
    try {
      const data = new TextDecoder().decode((await reader.read()).value);
      expect.soft(data.split('\n')[0]).toBe('id: ' + (cursor === '0' ? 1 : last - 99));
    } finally { await reader.cancel(); }
  }
});

it('distinguishes missing and unranked runs from broken evidence on both selection routes', async () => {
  const { studio, port } = await serve();
  const run = studio.createRun(runInput);
  for (const route of ['aggregate', 'export']) {
    const choose = (id: string) => fetch('http://127.0.0.1:' + port + '/api/' + route, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runs: [id], format: 'csv' }) });
    expect.soft((await choose('absent')).status).toBe(404);
    for (const status of ['completed', 'cancelled', 'grading'] as const) {
      run.status = status;
      run.hasVerdict = status !== 'completed';
      studio.store.saveState(run);
      expect.soft([400, 409]).toContain((await choose(run.runId)).status);
    }
    run.status = 'completed';
    studio.store.saveState(run);
    expect((await choose(run.runId)).status).toBe(500);
  }
});

it('returns a conflict instead of exposing an in-progress replacement verdict', async () => {
  const { studio, port } = await serve();
  const run = studio.createRun(runInput);
  run.hasVerdict = true;
  run.status = 'grading';
  studio.store.saveState(run);
  const verdict = await fetch('http://127.0.0.1:' + port + '/api/runs/' + run.runId + '/verdict');
  expect(verdict.status).toBe(409);
});

it('only shows delivery routes belonging to the latest task attempt', async () => {
  const { studio } = await serve();
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const { taskEvidence } = await import('../src/server/task-evidence.js');
  const arm = 'agent-default', task = 'task-01';
  const emit = (type: 'task.status' | 'task.route', payload: object) =>
    studio.store.emitEvent(runId, type, payload, arm, task);
  emit('task.route', { intent: 'retired', turn: 1 });
  emit('task.status', { status: 'running', attempt: 1 });
  emit('task.route', { intent: 'current', turn: 1 });
  emit('task.status', { status: 'waiting_oracle' });
  emit('task.status', { status: 'running' });
  emit('task.route', { intent: 'decision', turn: 2, phase: 'delivery' });
  emit('task.status', { status: 'passed' });
  emit('task.route', { intent: 'repair', turn: 1, phase: 'rework' });
  emit('task.route', { intent: 'legacy-repair', turn: 1 });
  const result = taskEvidence(root, studio.store, runId, arm, task, 'turns');
  if (!('entries' in result)) throw new Error('Expected a timeline.');
  expect(result.entries.filter(e => e.type === 'route').map(e => e.text)).toEqual(['current', 'decision']);
});

it('replays one suite receipt across concurrent requests and restart', async () => {
  const { port, studio } = await serve();
  const key = crypto.randomUUID();
  const { trackId, ...rest } = runInput;
  const body = { ...rest, trackIds: [trackId], model: 'gpt-6.3-astra', autoGrade: false };
  const send = (target: string, fields = {}, token: string = key) => fetch('http://127.0.0.1:' + target + '/api/suites', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': token },
    body: JSON.stringify({ ...body, ...fields }),
  });
  expect.soft((await send(port, { dryRun: true }, 'bad')).status).toBe(400);
  expect(await (await send(port, { dryRun: true })).json()).toMatchObject({ started: false });
  const [a, b] = await Promise.all([send(port), send(port)].map(async r => (await r).json()));
  expect(a).toMatchObject({ started: true, runIds: [expect.any(String)] });
  await vi.waitFor(() => expect(studio.store.listRuns().every(run => run.status === 'completed')).toBe(true), { timeout: 16000 });
  expect(b).toEqual(a);
  await new Promise<void>(resolve => server!.close(() => resolve()));
  const restarted = await serve();
  expect(await (await send(restarted.port)).json()).toEqual(a);
  expect((await send(restarted.port, { trials: 3 })).status).toBe(409);
  expect(restarted.studio.store.listRuns().map(r => r.runId)).toEqual(a.runIds);
  expect(restarted.scripted.calls).toHaveLength(0);
});

it('P2 D7 retains selection errors in the CLI JSON response', async () => {
  const { studio } = await serve();
  const { runId } = studio.createRun(runInput);
  const previous = process.exitCode;
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const [args, code] of [
      [['view', 'missing'], 'run_missing'], [['view', runId], 'run_not_rankable'],
      [['aggregate', '--tag', 'missing'], 'invalid_selection'],
    ] as const) {
      await runAgentCli([...args], root);
      expect.soft(JSON.parse(error.mock.calls.at(-1)![0]).error).toBe(code);
    }
  } finally { process.exitCode = previous; }
});

async function timeline(events: object[]) {
  const { studio } = await serve();
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const { taskEvidence } = await import('../src/server/task-evidence.js');
  write(path.join(studio.store.runDir(runId), 'arms/agent-default/raw/task-01.jsonl'),
    events.map(event => JSON.stringify(event)).join('\n'));
  const result = taskEvidence(root, studio.store, runId, 'agent-default', 'task-01', 'turns');
  if (!('entries' in result)) throw new Error('Expected a timeline.');
  return result.entries;
}
const completedItem = (item: object) => ({ type: 'item.completed', item });

it('P2 E11 keeps terminal boundaries when an external harness omits turn starts', async () => {
  const message = (text: string) => completedItem({ type: 'agent_message', text });
  const entries = await timeline([
    { type: 'thread.started' }, message('one'), { type: 'turn.completed' },
    { type: 'thread.started' }, message('two'), { type: 'turn.failed', message: 'timeout' },
    { type: 'turn.started' }, message('three'), { type: 'turn.completed' },
  ]);
  expect(entries.filter(e => e.type === 'agent' || e.type === 'failure').map(e => [e.text, e.turn]))
    .toEqual([['one', 1], ['two', 2], ['timeout', 2], ['three', 3]]);
});

it('P2 E12 reports failed, declined and unknown tool outcomes independently of exit code', async () => {
  const command = (status: string, exit_code: number | null) =>
    completedItem({ type: 'command_execution', command: 'node test', status, exit_code });
  const file = (status: string) => completedItem({ type: 'file_change', changes: [{ path: 'ledger.mjs' }], status });
  const entries = await timeline([command('completed', null), command('failed', 0), command('unknown', null),
    file('declined'), file('unknown'), file('completed')]);
  expect(entries.filter(e => e.type === 'command' || e.type === 'file').map(e => e.passed))
    .toEqual([true, false, undefined, false, undefined, true]);
});

it('P2 E14 rejects both task evidence routes while a verdict is being replaced', async () => {
  const { studio, port } = await serve();
  const state = studio.createRun(runInput);
  state.status = 'grading';
  state.hasVerdict = true;
  studio.store.saveState(state);
  for (const kind of ['turns', 'diff']) {
    const res = await fetch('http://127.0.0.1:' + port + '/api/runs/' + state.runId + '/evidence/agent-default/task-01/' + kind);
    expect.soft(res.status).toBe(409);
    expect.soft(await res.json()).toMatchObject({ code: 'error.finishFirst' });
  }
});

it('P2 E15 distinguishes an absent QA rubric from an optional skipped check', async () => {
  const { studio, port, track } = await serve();
  const file = path.join(track, 'exam.json');
  const exam = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete exam.graders.handoffQaFile;
  write(file, JSON.stringify(exam));
  const state = await studio.executeRun(studio.createRun(runInput).runId);
  expect(state.hasVerdict).toBe(true);
  const url = 'http://127.0.0.1:' + port + '/api/runs/' + state.runId;
  const res = await fetch(url + '/grade', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runHandoffQa: true }) });
  expect.soft(res.status).toBe(400);
  expect.soft(await res.json()).toMatchObject({ code: 'handoff_unavailable' });
  expect(await (await fetch(url)).json()).toMatchObject({ supportsHandoffQa: false });
});

it('replays one branch launch across concurrent requests and restart', async () => {
  const { port, studio } = await serve();
  const parent = await studio.executeRun(studio.createRun(runInput).runId);
  const id = parent.runId, key = crypto.randomUUID();
  const dispatch = vi.spyOn(studio, 'executeRun').mockResolvedValue(parent);
  const send = (target: string, fields = {}, token: string = key) =>
    fetch('http://127.0.0.1:' + target + '/api/runs/' + id + '/branch-resume', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': token },
      body: JSON.stringify({ armId: 'agent-default', fromTaskId: 'task-01', ...fields }),
    });
  const responses = await Promise.all([send(port), send(port)]);
  const [a, b] = await Promise.all(responses.map(r => r.json()));
  expect.soft(responses.map(r => r.status).sort()).toEqual([200, 201]);
  expect(a.runId).toBeTruthy();
  expect.soft(a.runId).toBe(b.runId);
  expect.soft(dispatch).toHaveBeenCalledTimes(1);
  expect.soft((await send(port, {}, 'bad')).status).toBe(400);
  await new Promise<void>(resolve => server!.close(() => resolve()));
  const restarted = await serve();
  const relaunch = vi.spyOn(restarted.studio, 'executeRun').mockResolvedValue(parent);
  expect.soft((await (await send(restarted.port)).json()).runId).toBe(a.runId);
  expect.soft((await send(restarted.port, { decisionOverride: productAnswer })).status).toBe(409);
  expect.soft(relaunch).not.toHaveBeenCalled();
  expect(restarted.studio.store.listRuns()).toHaveLength(2);
}, 30000);

it('does not recommend hidden defaults in catalog examples', async () => {
  const { call } = await serve();
  for (const [kind, id] of [['profile', 'strict-po'], ['workflow', 'agent-default']]) {
    await call(['catalog', 'hide', kind, id]);
    expect.soft((await call(['catalog'])).exampleConfig).toBeNull();
    await call(['catalog', 'restore', kind, id]);
    expect((await call(['catalog'])).exampleConfig).toMatchObject({ arms: ['agent-default'] });
  }
});

it('keeps transport retries inside the controller turn before its route', async () => {
  const message = (text: string) => completedItem({ type: 'agent_message', text });
  const entries = await timeline([
    { type: 'turn.failed', message: 'transport', controllerTurn: 1 },
    { ...message('retried'), controllerTurn: 1 }, { type: 'turn.completed', controllerTurn: 1 },
    { ...message('next'), controllerTurn: 2 },
  ]);
  expect(entries.filter(e => e.type === 'agent').map(e => [e.text, e.turn])).toEqual([['retried', 1], ['next', 2]]);
  expect(entries.findIndex(e => e.text === 'retried')).toBeLessThan(entries.findIndex(e => e.type === 'route'));
});

it('P2 review rejects an empty release retention option before collection', async () => {
  const releases = await import('../src/core/releases.js');
  const collect = vi.spyOn(releases, 'collectReleases');
  await expect.soft(agentCommand(['release', 'gc', '--keep-previous='], undefined, root)).rejects.toThrow();
  expect(collect).not.toHaveBeenCalled();
});

it('rejects empty debug overrides before looking up a run', async () => {
  for (const key of ['model', 'workflow', 'profile']) {
    await expect.soft(agentCommand(['debug-task', 'missing', '--arm', 'agent-default', '--task', 'task-01', '--' + key + '='],
      undefined, root)).rejects.toMatchObject({ code: 'invalid_input' });
  }
});

it('maps invalid release, locale and format arguments to invalid_input', async () => {
  const { studio } = await serve();
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const previous = process.exitCode;
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const args of [['release', 'gc', '--keep-previous='], ['view', runId, '--locale=invalid'],
      ['export-table', runId, '--format=invalid', '--out', path.join(root, 'not-created')]]) {
      await runAgentCli(args, root);
      expect.soft(JSON.parse(error.mock.calls.at(-1)![0]).error, args[0]).toBe('invalid_input');
    }
  } finally { process.exitCode = previous; error.mockRestore(); }
});

it('budgets slow launch probes and reuses the supplied launch identity', async () => {
  const { call } = await serve();
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const seen: [string, number, string | null][] = [];
  vi.spyOn(await import('../src/core/studio-service.js'), 'longRequest').mockImplementation(async (url, init) => {
    const route = new URL(url).pathname;
    seen.push([route, timeout.mock.calls.at(-1)![0], new Headers(init?.headers).get('Idempotency-Key')]);
    throw new Error('lost acknowledgement');
  });
  const key = crypto.randomUUID();
  for (const args of [['suite', '-'], ['branch-resume', 'source', '--arm', 'agent-default', '--from-task', 'task-01'],
    ['retry', 'source'], ['compat-check', '-']]) {
    const launch = ['suite', 'branch-resume'].includes(args[0]);
    for (let i = 0; i < (launch ? 2 : 1); i++) {
      await expect.soft(call(launch ? [...args, '--request-id', key] : args, runInput)).rejects.toMatchObject({ code: 'unavailable' });
    }
  }
  expect(seen).toEqual(['suites', 'suites', 'runs/source/branch-resume', 'runs/source/branch-resume', 'runs/source/retry', 'compat-check']
    .map((route, i) => ['/api/' + route, 600_000, i < 4 ? key : null]));
});

it('caps each watch poll and stops at the deadline with its last snapshot', async () => {
  const { call } = await serve();
  const fetchReal = globalThis.fetch;
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const times: number[] = [];
  const snapshot = { terminal: false, pending: [] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!String(url).endsWith('/status')) return fetchReal(url, init);
    times.push(timeout.mock.calls.at(-1)![0]);
    if (times.length > 1) throw new Error('late poll');
    return Response.json(snapshot);
  });
  await expect.soft(call(['watch', 'source', '--timeout', '1'])).resolves.toEqual(snapshot);
  expect(times).toHaveLength(1);
  expect(times[0]).toBeLessThanOrEqual(1000);
});

it('validates a debug profile before looking up the saved run', async () => {
  await expect(agentCommand(['debug-task', 'missing', '--arm', 'agent-default', '--task', 'task-01', '--profile=a.b'],
    undefined, root)).rejects.toMatchObject({ code: 'invalid_input' });
});

it('lets an operator cancel a queued suite member before dispatch', async () => {
  const { studio, call, scripted } = await serve();
  const run = studio.createRun(runInput), suiteId = run.suiteId = crypto.randomUUID();
  studio.store.saveState(run);
  write(studio.store.suitePath(suiteId), JSON.stringify({ suiteId, runIds: [run.runId], parallel: 1, autoGrade: false }));
  const lock = path.join(studio.store.runDir(run.runId), '.run.lock');
  write(lock, String(process.pid));
  expect((await call(['details', run.runId])).canCancel).toBe(false);
  await expect(call(['cancel', run.runId])).rejects.toMatchObject({ code: 'http_409' });
  fs.unlinkSync(lock);
  expect.soft((await call(['details', run.runId])).canCancel).toBe(true);
  await expect(call(['cancel', run.runId])).resolves.toEqual({ ok: true });
  const { fillSuite } = await import('../src/engine/detached.js');
  await fillSuite(studio, suiteId);
  const state = studio.store.loadState(run.runId)!;
  expect(state.status).toBe('cancelled');
  expect(Object.values(state.arms)).toEqual([expect.objectContaining({ status: 'cancelled', exitReason: 'stopped_by_operator' })]);
  expect(scripted.calls).toHaveLength(0);
  expect((await call(['details', run.runId])).canCancel).toBe(false);
});

it('returns the last watch snapshot if a later poll crosses the deadline', async () => {
  const { call } = await serve();
  const fetchReal = globalThis.fetch;
  let polls = 0;
  const snapshot = { terminal: false, pending: [] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!String(url).endsWith('/status')) return fetchReal(url, init);
    if (++polls === 1) return Response.json(snapshot);
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 1200);
      init?.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    throw new Error('poll timed out');
  });
  expect(await call(['watch', 'source', '--timeout', '2'])).toEqual(snapshot);
  expect(polls).toBe(2);
});

it('applies the serialized registration limit to offline model checks', async () => {
  const values = Array.from({ length: 64 }, (_, n) => 'a'.repeat(228) + n);
  const properties = Object.fromEntries(Array.from({ length: 18 }, (_, n) => ['choice' + n,
    { type: 'string', default: values[0], enum: values }]));
  const model = { ...await agentCommand(['model-template']) as object, paramsSchema: { type: 'object', properties } };
  expect(Buffer.byteLength(JSON.stringify(model, null, 2))).toBeGreaterThan(262144);
  await expect(offline('model-check', model)).rejects.toMatchObject({ code: 'invalid_input' });
});

it('sets a ten-minute header and abort budget on slow loopback requests', async () => {
  const { send } = await serve();
  const http = (await import('node:http')).default;
  const request = vi.spyOn(http, 'request');
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  await send('compat-check', runInput);
  const pair = request.mock.calls.find(([url]) => String(url).endsWith('/api/compat-check'));
  expect(pair).toBeDefined();
  const options = pair![1] as import('node:http').RequestOptions;
  expect(options.timeout).toBe(600_000);
  const call = timeout.mock.calls.findIndex(([ms]) => ms === 600_000);
  expect(call).toBeGreaterThanOrEqual(0);
  expect(options.signal).toBe(timeout.mock.results[call].value);
});

it('starts the watch deadline before health and shares it with status polls', async () => {
  const { call } = await serve();
  const timeouts = vi.spyOn(AbortSignal, 'timeout');
  const fetchReal = globalThis.fetch;
  const budgets: number[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    budgets.push(timeouts.mock.calls.at(-1)![0]);
    if (String(url).endsWith('/health')) {
      await new Promise(resolve => setTimeout(resolve, 150));
      return fetchReal(url, init);
    }
    return Response.json({ terminal: true, pending: [] });
  });
  await call(['watch', 'source', '--timeout', '1']);
  expect(budgets).toHaveLength(2);
  expect.soft(budgets[0]).toBeLessThanOrEqual(1000);
  expect(budgets[1]).toBeLessThan(900);
});

it('rejects ambiguous or empty launch targets before contacting Studio', async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected contact'));
  for (const args of [['retry', 'source', '--arm='], ['retry', 'source', '--arm', 'alpha', '--arm=beta'],
    ['branch-resume', 'source', '--arm', 'alpha', '--from-task=task-01', '--from-task=task-02']]) {
    await expect.soft(agentCommand([...args, '--port', '49432'], undefined, root)).rejects.toMatchObject({ code: 'invalid_input' });
  }
  expect(fetcher).not.toHaveBeenCalled();
});

const threadedModel = { id: 'named-parameter', displayName: 'Named parameter', runner: 'http-adapter', bridge: true,
  endpoint: 'http://127.0.0.1:4313/chat', paramsSchema: { type: 'object', properties: {
    threadId: { type: 'string', default: 'preferred' },
  } } };

it('keeps model parameter names in printed catalog and inspect responses', async () => {
  const { send, port } = await serve();
  await send('model-register', threadedModel);
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const args of [['catalog'], ['inspect', 'model', threadedModel.id]]) {
    await runAgentCli(['--port', port, ...args], root);
    const value = JSON.parse(output.mock.calls.at(-1)![0]);
    const model = value.models?.find((m: { id: string }) => m.id === threadedModel.id) ?? value;
    expect.soft(model.paramsSchema.properties.threadId).toEqual(threadedModel.paramsSchema.properties.threadId);
  }
});

it('keeps scalar model parameters in plans, run responses, verdicts and comparison settings', async () => {
  const { send, studio, port } = await serve();
  await send('model-register', threadedModel);
  const { readVerdict } = await import('../src/core/bundle.js');
  const { resultRows } = await import('../src/grader/aggregate.js');
  const setups = [];
  for (const threadId of ['east', 'west']) {
    const config = { ...runInput, model: threadedModel.id, modelParams: { threadId } };
    expect.soft((await send('plan', config)).config.modelParams).toEqual({ threadId });
    const state = await studio.executeRun(studio.createRun(config).runId);
    const res = await fetch('http://127.0.0.1:' + port + '/api/runs/' + state.runId);
    expect.soft((await res.json()).state.config.modelParams).toEqual({ threadId });
    const { report } = readVerdict(root, state.runId);
    const proof = JSON.parse(fs.readFileSync(path.join(studio.store.runDir(state.runId), 'verdict/provenance.json'), 'utf8'));
    expect.soft(proof.config.modelParams).toEqual({ threadId });
    expect.soft(report.provenance.config.modelParams).toEqual({ threadId });
    setups.push(resultRows(report)[0].setup);
  }
  expect(setups[0]).not.toBe(setups[1]);
});

it('limits the public parameter exception to direct scalar keys and still sanitizes their values', async () => {
  const { publicOutput } = await import('../src/core/public-output.js');
  expect(publicOutput({ threadId: 'private', modelParams: { threadId: '/home/feed', count: 2 },
    evidence: { threadId: 'hidden' } }, root)).toEqual({ modelParams: { threadId: '~', count: 2 }, evidence: {} });
  const nested = publicOutput({ modelParams: { threadId: { threadId: 'sensitive' }, other: { threadId: 'sensitive' } } }, root);
  expect(nested).toEqual({ modelParams: { other: {} } });
  expect(publicOutput({ modelParams: { child: [{ modelParams: { threadId: 'private' } }] } }, root))
    .toEqual({ modelParams: { child: [{ modelParams: {} }] } });
});

it('keeps watch active while a worker owns the previous retry terminal state', async () => {
  const { studio } = await serve();
  const state = studio.createRun(runInput);
  const { runProgress } = await import('../src/core/run-progress.js');
  for (const status of ['failed', 'cancelled'] as const) {
    state.status = status;
    expect.soft(runProgress(state, '', true).terminal).toBe(false);
    expect(runProgress(state, '', false).terminal).toBe(true);
  }
});

it('replays a run receipt across reordered nested model parameters', async () => {
  const { studio, port } = await serve();
  const key = crypto.randomUUID();
  vi.spyOn(studio, 'executeRun').mockImplementation(async id => studio.store.loadState(id)!);
  const post = (modelParams: object) => fetch('http://127.0.0.1:' + port + '/api/runs', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ ...runInput, model: 'gpt-6.3-astra', modelParams }),
  });
  const start = await post({ reasoningEffort: 'high', serviceTier: 'fast' });
  expect(start.status).toBe(201);
  const next = await post({ serviceTier: 'fast', reasoningEffort: 'high' });
  expect(next.status).toBe(200);
  expect((await next.json()).runId).toBe((await start.json()).runId);
  expect((await post({ serviceTier: 'fast', reasoningEffort: 'low' })).status).toBe(409);
  expect(studio.executeRun).toHaveBeenCalledOnce();
});

it('returns a missing route for an overlong run identifier', async () => {
  const { port } = await serve();
  const response = await fetch('http://127.0.0.1:' + port + '/api/runs/' + 'a'.repeat(256));
  expect(response.status).toBe(404);
});

it('distinguishes damaged local JSON from malformed incoming JSON', async () => {
  const { studio, port } = await serve();
  const state = studio.createRun(runInput);
  studio.store.saveState({ ...state, status: 'completed', hasVerdict: true });
  write(path.join(studio.store.runDir(state.runId), 'verdict/results.json'), '{');
  const base = 'http://127.0.0.1:' + port + '/api/runs';
  const malformed = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  expect([malformed.status, (await malformed.json()).code]).toEqual([400, 'error.badJson']);
  const stored = await fetch(base + '/' + state.runId + '/verdict');
  expect([stored.status, (await stored.json()).code]).toEqual([500, 'error.localEvidence']);
});

it('reports a conflict for supplemental checks after integrity loss', async () => {
  const { studio, port, scripted } = await serve();
  const state = studio.createRun(runInput);
  state.arms['agent-default'].status = 'failed';
  studio.store.saveState({ ...state, status: 'failed', integrityFailures: ['agent-default/task-01: Evidence changed.'] });
  for (const body of [{ runHandoffQa: true }, { runRework: true }]) {
    const res = await fetch('http://127.0.0.1:' + port + '/api/runs/' + state.runId + '/grade', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    expect.soft(res.status).toBe(409);
  }
  expect(scripted.calls).toHaveLength(0);
});

it.each(['aggregate', 'export'])('rejects oversized run IDs before opening files for %s', async route => {
  const { port } = await serve();
  const response = await fetch('http://127.0.0.1:' + port + '/api/' + route, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runs: ['a'.repeat(256)], format: 'csv' }) });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'invalid_selection' });
});

it.each(['whitespace', 'bytes'])('rejects invalid request data without changing local state: %s', async kind => {
  const { port, studio } = await serve();
  const { runId } = studio.createRun(runInput);
  const hidden = path.join(root, 'overrides/hidden.json');
  write(hidden, '{"model":["hidden"]}');
  const restore = kind === 'whitespace';
  const url = 'http://127.0.0.1:' + port + '/api/' + (restore ? 'catalog/restore' : 'runs/' + runId + '/meta');
  const response = await fetch(url, { method: restore ? 'POST' : 'PUT', headers: { 'Content-Type': 'application/json' },
    body: restore ? ' \n\t' : Buffer.concat([Buffer.from('{"name":"'), Buffer.from([255]), Buffer.from('"}')]) });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: 'error.badJson' });
  expect(fs.readFileSync(hidden, 'utf8')).toBe('{"model":["hidden"]}');
  expect(fs.existsSync(path.join(studio.store.runDir(runId), 'meta.json'))).toBe(false);
});

it.each(['annotations', 'meta', 'hidden'])('attributes corrupt stored %s records to local evidence', async kind => {
  const { port, studio } = await serve();
  const { runId } = studio.createRun(runInput);
  const overrides = kind === 'hidden';
  write(path.join(overrides ? path.join(root, 'overrides') : studio.store.runDir(runId), kind + '.json'), '[]');
  const response = await fetch('http://127.0.0.1:' + port + '/api/' + (overrides ? 'catalog/hidden' : 'runs/' + runId + '/' + kind));
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({ code: 'error.localEvidence' });
});

it('serves array commands and malformed items in details and SSE and task evidence', async () => {
  const { port, studio } = await serve();
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const url = 'http://127.0.0.1:' + port + '/api/runs/' + runId;
  const emit = (item: object) => studio.store.emitEvent(runId, 'codex.event', { type: 'item.completed', item }).seq;
  const first = emit({ type: 'command_execution', command: ['node', '--test'] });
  const last = emit({ type: 'agent_message', text: [123], command: ['ignored', 42] });
  const detail = await fetch(url);
  expect(detail.status).toBe(200);
  const items = (await detail.json()).recentEvents.slice(-2);
  expect(items[0].payload.item.command).toBe('node --test');
  expect(items[1].payload.item).toEqual({ type: 'agent_message' });
  const stream = await fetch(url + '/events', { headers: { 'Last-Event-ID': String(first - 1) }, signal: AbortSignal.timeout(5000) });
  const reader = stream.body!.getReader();
  let text = '';
  try {
    while (!text.includes('id: ' + last + '\n')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    expect(text).toContain('node --test');
    expect(text).toContain('id: ' + last + '\n');
    expect(text).not.toContain('ignored');
  } finally { await reader.cancel(); }
  const commands = [['node', '--test'], 'npm test', ['ignored', 42]];
  write(path.join(studio.store.runDir(runId), 'arms/agent-default/raw/task-01.jsonl'),
    commands.map(command => JSON.stringify(completedItem({ type: 'command_execution', command }))).join('\n'));
  const timeline = await (await fetch(url + '/evidence/agent-default/task-01/turns')).json();
  expect(timeline.entries.filter((e: { type: string }) => e.type === 'command').map((e: { text: string }) => e.text)).toEqual([items[0].payload.item.command, 'npm test']);
});

it('round-trips Bearer prose through printed set-draft and a title-only update', async () => {
  const { call, track, port } = await serve();
  const id = 'auth-guide';
  const ticket = 'Use Bearer authentication for requests.';
  write(path.join(track, 'tickets/1.md'), ticket);
  await call(['set-clone', trackId, id]);
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  await runAgentCli(['set-draft', id, '--port', port], root);
  const printed = JSON.parse(output.mock.calls.at(-1)![0]);
  expect.soft(printed.tasks[0].ticket).toBe(ticket);
  const update = path.join(root, 'update.json');
  write(update, JSON.stringify({ ...printed, title: 'Updated title' }));
  await runAgentCli(['set-update', id, update, '--port', port], root);
  const saved = await call(['set-draft', id]);
  expect(saved.title).toBe('Updated title');
  expect(saved.tasks[0].ticket).toBe(ticket);
});

function change(port: string, route: string, method: string, value: unknown, key?: string) {
  return fetch('http://127.0.0.1:' + port + '/api/' + route, { method, body: JSON.stringify(value),
    headers: { 'Content-Type': 'application/json', ...(key && { 'Idempotency-Key': key }) } });
}

it('checks reviewed profile revisions without changing legacy updates', async () => {
  const { port, call, send } = await serve();
  const profile = await call(['profile-template']);
  await send('profile-create', profile);
  const { profileDigest } = await import('../src/core/provenance.js');
  const expectedDigest = profileDigest(await call(['inspect', 'profile', profile.id]));
  const url = 'profiles/' + profile.id;
  expect.soft((await change(port, url, 'PUT', { ...profile, name: 'First', expectedDigest })).status).toBe(200);
  await call(['profile-update', profile.id, '-'], { ...profile, name: 'External' });
  expect.soft((await change(port, url, 'PUT', { ...profile, expectedDigest })).status).toBe(409);
  expect((await call(['inspect', 'profile', profile.id])).name).toBe('External');
});

it.each(['tracks', 'workflows'])('binds reviewed deletion to the original %s package', async kind => {
  const { port, call } = await serve();
  const id = 'reviewed-copy';
  const track = kind === 'tracks';
  const revision = async () => track ? { expectedDigest: (await call(['set-draft', id])).digest }
    : { expectedPin: (await call(['inspect', 'workflow', id])).workflow.pin };
  if (track) await call(['set-clone', trackId, id]);
  else await call(['workflow-clone', 'agent-default', id]);
  const original = await revision();
  if (track) await call(['set-update', id, '-'], { ...await call(['set-draft', id]), title: 'Changed' });
  else {
    const { paradigm, description, color, prompts } = (await call(['inspect', 'workflow', id])).workflow;
    await call(['workflow-update', id, '-'], { displayName: 'Changed', paradigm, description, color, prompts });
  }
  const current = await revision();
  expect(current).not.toEqual(original);
  const remove = async (body: object) => (await change(port, kind + '/' + id, 'DELETE', body)).status;
  expect.soft(await remove(original)).toBe(409);
  expect(await revision()).toEqual(current);
  expect(await remove(current)).toBe(200);
});

it.each(['', '/draft'])('preserves padded masked titles through a set edit at %s', async suffix => {
  const { port, call, track } = await serve();
  const file = path.join(track, 'exam.json'), manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const title = '  Bearer sample  ';
  manifest.tasks[0].title = title;
  write(file, JSON.stringify(manifest));
  const id = 'padded-copy';
  await call(['set-clone', trackId, id]);
  const route = 'tracks/' + id;
  const draft = await (await fetch('http://127.0.0.1:' + port + '/api/' + route + '/draft')).json();
  expect(draft.tasks[0].title).toContain('[REDACTED]');
  expect((await change(port, route + suffix, 'PUT', { ...draft, title: 'New name' })).status).toBe(200);
  expect(JSON.parse(fs.readFileSync(path.join(root, 'tracks/custom', id, 'exam.json'), 'utf8')).tasks[0].title).toBe(title);
});

it.each(['suite', 'worker'])('classifies malformed persisted %s receipts as local evidence', async kind => {
  const { studio, port } = await serve();
  let response: Response;
  if (kind === 'worker') {
    const { runId } = studio.createRun(runInput);
    write(path.join(studio.store.runDir(runId), 'worker.json'), '{}');
    response = await fetch('http://127.0.0.1:' + port + '/api/runs/' + runId);
  } else {
    const { hashBuffer } = await import('../src/core/hash.js');
    const key = crypto.randomUUID(), hash = hashBuffer('suite/' + key);
    const id = [hash.slice(0, 8), hash.slice(8, 12), '4' + hash.slice(13, 16),
      '8' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
    write(studio.store.suitePath(id), '{}');
    const { trackId, ...rest } = runInput;
    response = await change(port, 'suites', 'POST', { ...rest, trackIds: [trackId] }, key);
  }
  expect([response.status, (await response.json()).code]).toEqual([500, 'error.localEvidence']);
});

it.each(['meta', 'hidden'])('rejects malformed persisted UTF-8 in %s without rewriting the original', async kind => {
  const { studio, port } = await serve();
  const { runId } = studio.createRun(runInput);
  const meta = kind === 'meta';
  const file = path.join(meta ? studio.store.runDir(runId) : path.join(root, 'overrides'), kind + '.json');
  const damaged = Buffer.from(meta ? '{"name":"","tags":[],"notes":"!"}' : '{"model":["!"]}');
  damaged[damaged.indexOf(33)] = 255;
  write(file, '');
  fs.writeFileSync(file, damaged);
  const route = meta ? 'runs/' + runId + '/meta' : 'catalog/hidden';
  const read = await fetch('http://127.0.0.1:' + port + '/api/' + route);
  expect.soft([read.status, (await read.json()).code]).toEqual([500, 'error.localEvidence']);
  if (meta) expect.soft((await change(port, route, 'PUT', { tags: ['draft'] })).status).toBe(500);
  expect(fs.readFileSync(file)).toEqual(damaged);
});

it('binds both patch representations to the inspected commit pair', async () => {
  const { port, studio } = await serve();
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const url = 'http://127.0.0.1:' + port + '/api/runs/' + runId + '/forge/agent-default';
  const { number, baseSha, headSha } = (await (await fetch(url)).json()).pullRequests[0];
  const endpoint = url + '/pr/' + number + '/diff';
  for (const accept of ['application/json', 'text/plain']) {
    const reply = await fetch(endpoint, { headers: { accept } });
    expect.soft(reply.headers.get('x-base-sha')).toBe(baseSha);
    expect.soft(reply.headers.get('x-head-sha')).toBe(headSha);
    if (accept === 'application/json') expect.soft(await reply.json()).toMatchObject({ baseSha, headSha });
  }
});

it('compares the reviewed launch digest to the snapshot after asynchronous preflight', async () => {
  const { port, studio, track } = await serve();
  const { hashDir } = await import('../src/core/hash.js');
  const expectedTrackDigest = hashDir(track);
  vi.spyOn(studio, 'checkLaunchTools').mockImplementationOnce(async () => {
    fs.appendFileSync(path.join(track, 'exam.json'), '\n');
  });
  const response = await change(port, 'runs', 'POST', { ...runInput, expectedTrackDigest });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'preflightTrackChanged' });
  expect(studio.store.listRuns()).toHaveLength(0);
  const current = hashDir(track);
  expect(current).not.toEqual(expectedTrackDigest);
  const started = await change(port, 'runs', 'POST', { ...runInput, expectedTrackDigest: current });
  expect(started.status).toBe(201);
  const state = await started.json();
  expect(state.trackDigest).toBe(current);
  expect(state.config).not.toHaveProperty('expectedTrackDigest');
  await vi.waitFor(() => expect(studio.isActive(state.runId)).toBe(false), { timeout: 20000 });
});

it('rejects invalid UTF-8 bytes in CLI file input', async () => {
  const file = path.join(root, 'example.json');
  const data = Buffer.from(JSON.stringify(await agentCommand(['harness-template'])));
  data[data.indexOf(':') + 2] = 255;
  fs.writeFileSync(file, data);
  await expect(agentCommand(['harness-check', file])).rejects.toMatchObject({ code: 'invalid_input' });
});

it('refuses registry output inside a fingerprinted track', () => {
  const track = makeTrack(root);
  const file = path.join(track, 'registry.json');
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/provenance.ts', 'sync',
    '--tracks-dir', path.dirname(track), '--registry', file], { encoding: 'utf8' });
  expect.soft(result.status).not.toBe(0);
  expect.soft(result.stderr).toMatch(/registry.*outside/i);
  expect(fs.existsSync(file)).toBe(false);
});

it('excludes mixed-case package directories from registry output', () => {
  const original = makeTrack(root);
  const track = path.join(path.dirname(original), 'ShopAPI');
  fs.renameSync(original, track);
  const manifest = path.join(track, 'exam.json');
  write(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), trackId: 'ShopAPI' }));
  const file = path.join(track, 'registry.json');
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/provenance.ts', 'sync',
    '--tracks-dir', path.dirname(track), '--registry', file], { encoding: 'utf8' });
  expect(result.stderr).toMatch(/registry.*outside/i);
  expect(fs.existsSync(file)).toBe(false);
});

it.each(['grade', 'grade-offline'])('leaves %s free of fixed response deadlines', async command => {
  const { call } = await serve();
  const request = vi.spyOn((await import('node:http')).default, 'request');
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  await expect(call([command, 'missing'])).rejects.toThrow();
  const pair = request.mock.calls.find(([url]) => String(url).endsWith('/api/runs/missing/grade'));
  const options = pair![1] as import('node:http').RequestOptions;
  expect.soft(options.timeout ?? 0).toBe(0);
  expect(timeout.mock.results.some(r => r.value === options.signal)).toBe(false);
});

it('pins reviewed run revisions for all four catalogs without locking legacy callers', async () => {
  const { port, studio } = await serve();
  const { profileDigest } = await import('../src/core/provenance.js');
  const state = studio.createRun(runInput);
  const expectedRevisions = { profileDigest: profileDigest(state.profile), harnessDigest: state.harnessDigest,
    workflowPins: state.workflowPins, modelPins: state.modelPins };
  const stale = 'f'.repeat(64);
  for (const difference of [{ profileDigest: stale }, { harnessDigest: stale },
    { workflowPins: { other: stale } }, { modelPins: { ...state.modelPins, [state.config.model]: stale } }]) {
    const response = await change(port, 'runs', 'POST', { ...runInput, expectedRevisions: { ...expectedRevisions, ...difference } });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'preflightTrackChanged' });
    expect(studio.store.listRuns()).toHaveLength(1);
  }
  const started = await change(port, 'runs', 'POST', { ...runInput, expectedRevisions });
  expect(started.status).toBe(201);
  const run = await started.json();
  expect(run.config).not.toHaveProperty('expectedRevisions');
  await vi.waitFor(() => expect(studio.isActive(run.runId)).toBe(false), { timeout: 20000 });
});

it.each(['directory', 'file', 'drift'])('guards registry writes against package identity changes: %s', mode => {
  const track = makeTrack(root);
  const parent = path.join(root, 'reports'), file = path.join(parent, 'registry.json');
  const original = '{"prior":true}';
  write(file, original);
  const preload = path.join(root, 'fixture.cjs');
  // Give the destination the same stat identity as a package entry without requiring a privileged mount.
  write(preload, `const fs = require('node:fs');
    const mode = '${mode}', track = ${JSON.stringify(track)}, target = ${JSON.stringify(file)};
    if (mode === 'drift') {
      const rename = fs.renameSync;
      fs.renameSync = (a, b) => {
        rename(a, b);
        if (b === target) fs.writeFileSync(track + '/changed.md', 'changed');
      };
    } else {
      const from = mode === 'file' ? target : ${JSON.stringify(parent)};
      const to = track + (mode === 'file' ? '/exam.json' : '/seed');
      const rename = fs.renameSync;
      let replaced = false;
      fs.renameSync = (a, b) => {
        rename(a, b);
        if (b === target) replaced = true;
      };
      for (const name of ['statSync', 'lstatSync']) {
        const stat = fs[name];
        fs[name] = (p, ...rest) => stat(!replaced && p === from ? to : p, ...rest);
      }
    }`);
  const result = spawnSync(process.execPath, ['--require', preload, '--import', 'tsx', 'scripts/provenance.ts', 'sync',
    '--tracks-dir', path.dirname(track), '--registry', file], { encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(mode === 'drift' ? /data.*(changed|differs)/i : /registry.*outside/i);
  if (mode !== 'drift') expect(fs.readFileSync(file, 'utf8')).toBe(original);
});

it('binds reviewed runs to the catalog seed executable bits', async () => {
  const { port, studio, track } = await serve();
  const { profileDigest } = await import('../src/core/provenance.js');
  const state = studio.createRun(runInput);
  const url = 'http://127.0.0.1:' + port + '/api/tracks';
  const list = await (await fetch(url)).json();
  expect.soft(list.tracks[0].seedIdentity).toBe(state.seedIdentity);
  const expectedRevisions = { profileDigest: profileDigest(state.profile), harnessDigest: state.harnessDigest,
    workflowPins: state.workflowPins!, modelPins: state.modelPins!, seedIdentity: state.seedIdentity };
  const file = path.join(track, 'seed/ledger.mjs');
  fs.chmodSync(file, 0o755);
  const request = { ...runInput, expectedTrackDigest: state.trackDigest, expectedRevisions };
  await expect(studio.planRun(request)).rejects.toMatchObject({ status: 409 });
  expect(() => studio.createRun(request)).toThrow(/changed/i);
  expect((await change(port, 'runs', 'POST', request)).status).toBe(409);
  expect(studio.store.listRuns()).toHaveLength(1);
});

it('rechecks the profile after asynchronous launch probes in a dry plan', async () => {
  const { studio } = await serve();
  const { ProfileStore } = await import('../src/core/profiles.js');
  const { profileDigest } = await import('../src/core/provenance.js');
  const state = studio.createRun(runInput);
  const expectedRevisions = { profileDigest: profileDigest(state.profile), harnessDigest: state.harnessDigest,
    workflowPins: state.workflowPins!, modelPins: state.modelPins! };
  const probe = studio.checkLaunchTools.bind(studio);
  vi.spyOn(studio, 'checkLaunchTools').mockImplementation(async input => {
    await probe(input);
    vi.spyOn(ProfileStore.prototype, 'get').mockReturnValue({ ...state.profile, name: 'Changed during probe' });
  });
  await expect(studio.planRun({ ...runInput, expectedRevisions })).rejects.toMatchObject({ status: 409 });
});

it('rejects oversized suite receipts before publishing any queue or runs', async () => {
  const { submitSuite } = await import('../src/engine/suite.js');
  const { studio } = await serve();
  const { trackId, ...base } = runInput;
  const suiteId = crypto.randomUUID();
  const size = Buffer.byteLength.bind(Buffer);
  vi.spyOn(Buffer, 'byteLength').mockImplementation((value, enc) =>
    typeof value === 'string' && value.includes('"runIds"') && value.includes(suiteId) ? 64 * 1024 * 1024 + 1 : size(value, enc));
  vi.spyOn(studio, 'executeRun').mockRejectedValue(new Error('Unexpected dispatch'));
  await expect(submitSuite(studio, { ...base, trackIds: [trackId], trials: 3 }, false, { suiteId, inputHash: 'a'.repeat(64) }))
    .rejects.toThrow(/receipt.*(limit|large)/i);
  expect(fs.existsSync(studio.store.suitePath(suiteId))).toBe(false);
  expect(studio.store.listRuns()).toEqual([]);
});

it.each(['grade', 'grade-offline'])('cancels the server judgement when interrupting %s', async command => {
  const { studio, call } = await serve();
  const state = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  let stopped = false;
  const grade = vi.spyOn(studio, 'grade').mockImplementation(async (_id, _opts, signal?: AbortSignal) => {
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 1800);
      signal?.addEventListener('abort', () => { stopped = true; clearTimeout(timer); resolve(); });
    });
    throw new Error('Cancelled');
  });
  const event = command === 'grade' ? 'SIGINT' : 'SIGTERM';
  const before = new Set(process.listeners(event));
  const result = call([command, state.runId]).then(() => true, () => false);
  await vi.waitFor(() => expect(grade).toHaveBeenCalledOnce());
  const interrupt = process.listeners(event).find(fn => !before.has(fn));
  expect(interrupt).toBeDefined();
  interrupt!(event);
  expect(await result).toBe(false);
  await vi.waitFor(() => expect(stopped).toBe(true));
});

it.each(['set-check', 'set-update'])('accepts a complete large draft in %s', async command => {
  const { call, send } = await serve();
  const input = { ...await call(['set-template']), tasks: [{ id: 'task-01', title: 'Count days', ticket: 'Count days.' }] };
  await send('set-create', input);
  const draft = await call(['set-draft', input.trackId]);
  const value = { ...draft, knowledge: 'A'.repeat(1024 * 1024) };
  const result = command === 'set-update' ? await call([command, input.trackId, '-'], value) : await send(command, value);
  if (command === 'set-update') expect((await call(['set-draft', input.trackId])).knowledge.length).toBe(value.knowledge.length);
  else expect(result.ready).toBe(true);
});

it.each(['brownfield', 'greenfield'])('validates an existing %s draft in the original package', async kind => {
  const { call, send, track } = await serve();
  const file = path.join(track, 'exam.json');
  write(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), kind }));
  const id = 'original-copy';
  await call(['set-clone', trackId, id]);
  const draft = await call(['set-draft', id]);
  expect((await send('set-check', draft)).ready).toBe(true);
  draft.tasks[0].id = 'task-02';
  await expect(send('set-check', draft)).rejects.toThrow(/original task IDs/);
  expect((await call(['set-draft', id])).tasks[0].id).toBe('task-01');
});

it('documents a locked suite submission after preview', () => {
  const guide = fs.readFileSync('docs/agent-cli.md', 'utf8');
  expect(guide).toMatch(/suite config\.json --dry-run[\s\S]{0,850}expectedPlanDigest[\s\S]{0,400}daytwobench suite/);
});

it('maps a changed track diagnostic to a conflict', async () => {
  const { studio, port } = await serve();
  const { DiagnosticError } = await import('../src/core/diagnostics.js');
  vi.spyOn(studio, 'planRun').mockRejectedValueOnce(new DiagnosticError('preflightTrackChanged'));
  const response = await change(port, 'runs/plan', 'POST', runInput);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'preflightTrackChanged' });
});

it('publishes revisions for profiles named like private fields', async () => {
  const { port, call, send } = await serve();
  const template = await call(['profile-template']);
  for (const id of ['repoDir', 'threadId']) await send('profile-create', { ...template, id });
  const { profileDigests } = await (await fetch('http://127.0.0.1:' + port + '/api/profiles')).json();
  for (const id of ['repoDir', 'threadId']) expect(profileDigests[id]).toMatch(/^[a-f0-9]{64}$/);
});

it('keeps runs visible beside states missing their creation time', async () => {
  const { studio, port } = await serve();
  const good = studio.createRun(runInput);
  for (const createdAt of [undefined, 42]) {
    const bad = studio.createRun(runInput);
    studio.store.saveState(Object.assign(bad, { createdAt }));
  }
  expect(studio.store.listRuns().map(r => r.runId)).toEqual([good.runId]);
  expect((await fetch('http://127.0.0.1:' + port + '/api/runs')).status).toBe(200);
});

it('rejects deletion of a replaced harness before allowing its current digest', async () => {
  const { port, send, call } = await serve();
  const { id, pin } = await send('harness-register', await call(['harness-template']));
  const remove = (expectedDigest: string) => change(port, 'harnesses/' + id, 'DELETE', { expectedDigest });
  expect((await remove('0'.repeat(64))).status).toBe(409);
  expect((await remove(pin)).status).toBe(200);
});

it('requires confirmation before deleting a referenced historical set', async () => {
  const { port, call, studio } = await serve();
  const id = 'retained-set';
  await call(['set-clone', trackId, id]);
  const run = studio.createRun({ ...runInput, trackId: id });
  run.status = 'failed';
  studio.store.saveState(run);
  const response = await change(port, 'tracks/' + id, 'DELETE', {});
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'set_referenced' });
  await expect(call(['set-delete', id])).rejects.toThrow();
  await call(['set-delete', id, '--allow-delete-referenced']);
  await expect(call(['set-draft', id])).rejects.toThrow();
});

it.each([false, true])('rechecks a concurrent launch receipt after preflight fails, conflict %s', async conflict => {
  const { studio, port } = await serve();
  const key = crypto.randomUUID();
  vi.spyOn(studio, 'executeRun').mockImplementation(async id => studio.store.loadState(id)!);
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const { CatalogError } = await import('../src/core/packs.js');
  const probe = vi.spyOn(studio, 'checkLaunchTools').mockImplementationOnce(async () => {
    await waiting;
    throw new CatalogError('Launch probe timed out.');
  });
  const post = (autoGrade: boolean) => fetch('http://127.0.0.1:' + port + '/api/runs', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ ...runInput, autoGrade }),
  });
  const delayed = post(conflict);
  await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
  const accepted = await post(false);
  release();
  expect(accepted.status).toBe(201);
  const response = await delayed;
  expect(response.status).toBe(conflict ? 409 : 200);
  expect(await response.json()).toMatchObject(conflict ? { code: 'error.requestConflict' } : { runId: (await accepted.json()).runId });
  expect(studio.executeRun).toHaveBeenCalledOnce();
});

it('protects the built-in profile directory from external registry writes', () => {
  const track = makeTrack(root);
  const file = path.resolve('profiles', path.basename(root) + '.json');
  expect(fs.existsSync(file)).toBe(false);
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/provenance.ts', 'sync',
      '--tracks-dir', path.dirname(track), '--registry', file], { encoding: 'utf8' });
    expect(result.stderr).toMatch(/registry.*outside/i);
    expect(result.status).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  } finally { fs.rmSync(file, { force: true }); }
});

it('cancels offline bundle replay on hangup and removes its listener', async () => {
  const bundle = await import('../src/core/bundle.js');
  const previous = process.listeners('SIGHUP');
  let aborted = false;
  vi.spyOn(bundle, 'verifyBundle').mockImplementationOnce(async (_, opts) => {
    for (const fn of process.listeners('SIGHUP')) if (!previous.includes(fn)) fn('SIGHUP');
    aborted = opts?.abortSignal?.aborted === true;
    throw new Error('Replay ended');
  });
  await expect(agentCommand(['verify-bundle', 'test.tar.gz', '--regrade', '--tracks-dir', root, '--sandbox', 'seatbelt']))
    .rejects.toThrow('Replay ended');
  expect(process.listeners('SIGHUP')).toEqual(previous);
  expect(aborted).toBe(true);
});

it('caps the default CLI launch width for thirteen arms without overriding explicit input', async () => {
  const { main } = await import('../src/cli.js');
  const { BenchOrchestrator } = await import('../src/engine/orchestrator.js');
  const probe = vi.spyOn(BenchOrchestrator.prototype, 'checkLaunchTools').mockRejectedValue(new Error('End dry probe'));
  const ids = Array.from({ length: 13 }, (_, i) => 'arm-' + i);
  for (const flags of [[], ['--concurrency', '13']]) {
    await expect(main(['run', trackId, '--data-dir', root, '--arms', ids.join(','), ...flags])).rejects.toThrow('End dry probe');
  }
  expect(probe.mock.calls.map(([input]) => input.concurrency)).toEqual([12, 13]);
});

it('rejects a stale reviewed gate snapshot before invoking a model', async () => {
  const { port, scripted } = await serve();
  const url = 'http://127.0.0.1:' + port + '/api/tracks/' + trackId + '/gate';
  const catalog = await (await fetch('http://127.0.0.1:' + port + '/api/models')).json();
  const model = catalog.models[0].id;
  for (const stale of [{ expectedTrackDigest: 'a'.repeat(64) }, { expectedRevisions: { seedIdentity: 'b'.repeat(64) } },
    { model, expectedRevisions: { modelPins: { [model]: 'c'.repeat(64) } } }]) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ staticOnly: true, ...stale }) });
    expect.soft(response.status).toBe(409);
  }
  expect(scripted.calls).toEqual([]);
});

it('never pairs stale catalog metadata with a new directory digest', async () => {
  const { studio, port, track } = await serve();
  const list = studio.listTracks.bind(studio);
  vi.spyOn(studio, 'listTracks').mockImplementationOnce(() => {
    const rows = list();
    const file = path.join(track, 'exam.json');
    write(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), title: 'New generation' }));
    return rows;
  });
  const response = await fetch('http://127.0.0.1:' + port + '/api/tracks');
  if (response.status === 409) return;
  expect(response.status).toBe(200);
  const { tracks } = await response.json();
  const row = tracks.find((t: { trackId: string }) => t.trackId === trackId);
  if (row) expect(row.title).toBe('New generation');
});

it('excludes invalid calendar dates from the workspace index', async () => {
  const { studio } = await serve();
  const run = studio.createRun(runInput);
  studio.store.saveState({ ...run, createdAt: 'invalid' });
  expect(studio.store.listRuns()).toEqual([]);
});

it('keeps healthy activity when siblings lack onboarding or a task array', async () => {
  const { studio, port } = await serve();
  for (const broken of [{ onboarding: undefined }, { tasks: {} }]) {
    const run = studio.createRun(runInput);
    Object.assign(run.arms['agent-default'], broken);
    studio.store.saveState(run);
  }
  const healthy = studio.createRun(runInput);
  Object.assign(healthy.arms['agent-default'].onboarding, { status: 'awaiting_human', pendingQuestion: { id: 'ask' } });
  studio.store.saveState(healthy);
  const response = await fetch('http://127.0.0.1:' + port + '/api/activity');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ active: 1, pending: [{ runId: healthy.runId, id: 'ask' }] });
});
