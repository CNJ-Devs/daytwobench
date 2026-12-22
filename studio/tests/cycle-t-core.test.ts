import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCodexTurn } from '../src/core/codex-runner.js';
import type { TurnOptions } from '../src/core/harness.js';
import { hashBuffer } from '../src/core/hash.js';
import { ModelStore } from '../src/core/models.js';
import { provenance, readSavedVerdict, verdictDigest, writeVerdictData } from '../src/core/provenance.js';
import { appliedEffort } from '../src/core/provenance-model.js';
import { promote, releasePath } from '../src/core/releases.js';
import { LaunchRequestSchema, PendingQuestionSchema, type RunInput, type VerdictReport } from '../src/core/types.js';
import { branchTargets } from '../src/engine/branch.js';
import { loadExamManifest } from '../src/gate/exam-gate.js';
import { toolOutcome } from '../src/grader/task-traces.js';
import { awaitHumanReply } from '../src/oracle/human-inbox.js';
import { makeTrack, runInput, ScriptedCodex, trackId } from './bench-fixture.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-core-'));
  vi.stubEnv('HOME', path.join(root, 'personal'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function fixture(input: RunInput = runInput) {
  const manifest = loadExamManifest(makeTrack(root));
  const studio = new ScriptedCodex().studio(root);
  const state = studio.createRun(input);
  const dir = studio.store.runDir(state.runId);
  return { studio, state, dir, proof: provenance(state, manifest, dir, root) };
}

// Provider values are process-local. Keep each synthetic collision out of other tests.
async function provider(value: string) {
  vi.resetModules();
  const home = await import('../src/core/codex-home.js');
  home.registerProviderSecrets(`model_provider = "test"
[model_providers.test]
experimental_bearer_token = "${value}"`);
  return home;
}

describe('saved evidence', () => {
  it.each(['input', 'ha256'])('reloads usage and checkpoint fields with a provider value of %s', async value => {
    const { state } = fixture();
    const task = state.arms['agent-default'].tasks[0];
    task.checkpointSha256 = hashBuffer('checkpoint');
    task.usage = { ...task.usage, inputTokens: 7, uncachedInputTokens: 7, totalTokens: 7 };
    task.lastMessage = 'value ' + value;
    await provider(value);
    const { RunStore } = await import('../src/core/store.js');
    const store = new RunStore(path.join(root, 'runs'));
    store.saveState(state);
    const saved = store.loadState(state.runId);
    expect(saved?.arms['agent-default'].tasks[0]).toMatchObject({
      checkpointSha256: task.checkpointSha256, usage: task.usage, lastMessage: 'value [REDACTED]',
    });
  });

  it('still redacts dictionary keys, file paths and values that resemble fixed fields', async () => {
    const { redactValue } = await provider('input');
    const { publicOutput } = await import('../src/core/public-output.js');
    const digest = hashBuffer('file');
    const body = {
      usage: { inputTokens: 4 }, 'private-input': 'input', modelParams: { inputTokens: 'input' },
      modelPins: { inputTokens: digest }, protectedBaseline: { inputTokens: digest },
      paramsSchema: { properties: { inputTokens: { title: 'input' } } },
    };
    const expected = {
      usage: { inputTokens: 4 }, 'private-[REDACTED]': '[REDACTED]', modelParams: { '[REDACTED]Tokens': '[REDACTED]' },
      modelPins: { '[REDACTED]Tokens': digest }, protectedBaseline: { '[REDACTED]Tokens': digest },
      paramsSchema: { properties: { '[REDACTED]Tokens': { title: '[REDACTED]' } } },
    };
    expect(publicOutput(body, undefined, true)).toEqual(expected);
    expect(redactValue(body)).toEqual(expected);
  });

  it.each(['    ', '\t'])('retains native question indentation in a cancelled decision digest %#', async indent => {
    const { studio, state } = fixture();
    const question = indent + 'console.log("example")\n\nPlease approve this plan.  ';
    const controller = new AbortController();
    const reply = awaitHumanReply(studio.store, state, 'agent-default', 'task-01', { source: 'native_tool', question }, controller.signal);
    const pending = state.arms['agent-default'].tasks[0].pendingQuestion!;
    controller.abort();
    await expect(reply).rejects.toThrow('Human reply cancelled.');
    expect(PendingQuestionSchema.safeParse({ ...pending, question: ' \n\t' }).success).toBe(false);
    expect(branchTargets(studio, state)[0]).toMatchObject({ unanswered: true, questionSha256: hashBuffer(question.trimEnd()) });
    expect(PendingQuestionSchema.parse({ ...pending, question }).question).toBe(question);
  });

  it('verifies a saved built-in verdict after the local provider changes', async () => {
    const { studio, state, dir, proof } = fixture({ ...runInput, harness: 'codex-cli' });
    const { runId, trackVersion, trackDigest, trackTitle, harness, harnessDigest, config } = state;
    const report: VerdictReport = {
      runId, trackId, trackVersion, trackDigest, trackTitle, harness, harnessDigest, provenance: proof,
      schemaVersion: 1, metricsCatalog: [], arms: {}, profileId: config.profileId, isolationMode: state.isolationMode,
      model: config.model, reasoningEffort: config.reasoningEffort, oracleEnabled: config.oracleEnabled,
      agentTransport: state.agentTransport, optionalChecks: { handoffQa: 'skipped', rework: 'skipped' },
      autoApproveEscalations: false, autoApprovedCount: 0, generatedAt: state.createdAt, audit: { status: 'PASS', checks: [] },
    };
    report.verdictSha256 = verdictDigest(report);
    writeVerdictData(path.join(dir, 'verdict'), report);
    studio.store.saveState({ ...state, status: 'completed', hasVerdict: true, verdictSha256: report.verdictSha256 });
    const before = readSavedVerdict(dir, state);
    const { redactValue } = await provider('codex');
    const verification = await import('../src/core/provenance.js');
    expect(verification.readSavedVerdict(dir, state)).toEqual(before);
    expect(verification.matchesHarness({ ...report, harnessDigest: hashBuffer('different') })).toBe(false);
    const custom = 'custom-codex';
    expect(verification.matchesHarness({ ...report, harness: custom,
      provenance: { ...proof, harness: custom, config: { ...config, harness: custom } } })).toBe(false);
    expect(redactValue({ harness, modelParams: { harness } })).toEqual({
      harness: '[REDACTED]-cli', modelParams: { harness: '[REDACTED]-cli' },
    });
    const { readVerdict } = await import('../src/core/bundle.js');
    expect(readVerdict(root, runId).report).toEqual(before);
  });
});

const scope = { threadId: 'thread', turnId: 'turn' };
const answer = { type: 'agentMessage', id: 'final', text: 'Done' };
const completed = (item: object) => ({ method: 'item/completed', params: { ...scope, item } });
const command = (exitCode: number, index: number) => ({
  id: String(index), type: 'commandExecution', command: 'cmd-' + index, exitCode, status: exitCode ? 'failed' : 'completed',
});
const usage = (total: number, ids = scope) => ({
  method: 'thread/tokenUsage/updated', params: { ...ids, tokenUsage: { total: {
    inputTokens: total - 10, cachedInputTokens: 20, outputTokens: 10, reasoningOutputTokens: 5,
  } } },
});

function native(live: object[], items: object[], opts: Partial<TurnOptions> = {}, early: object[] = []) {
  const frames = [
    ...early, { id: 3, result: { turn: { id: scope.turnId, status: 'inProgress' } } }, ...live,
    { method: 'turn/completed', params: { ...scope, turn: { id: scope.turnId, status: 'completed', items } } },
  ];
  fs.writeFileSync(path.join(root, 'codex'), `#!${process.execPath}
    const send = frame => console.log(JSON.stringify(frame));
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { method, id } = JSON.parse(line);
      if (method === 'initialize') send({ id, result: {} });
      if (method === 'thread/start' || method === 'thread/resume') send({ id, result: { thread: { id: 'thread' } } });
      if (method === 'turn/start') ${JSON.stringify(frames)}.forEach(send);
    });
  `, { mode: 0o700 });
  vi.stubEnv('PATH', root);
  return runCodexTurn({ cwd: root, codexHome: path.join(root, 'isolated'), model: 'demo', prompt: 'Work',
    sandbox: 'workspace-write', timeoutSec: 5, transport: 'app-server', onUserInput: async () => 'OK', ...opts });
}

describe('native turn reconciliation', () => {
  it.each([
    { exits: [0, 1, 1], live: 1, cancelled: true },
    { exits: [1, 0, 1], live: 2, cancelled: false },
  ])('applies the same two-failure limit for partial and full delivery of $exits', async ({ exits, live, cancelled }) => {
    const commands = exits.map(command);
    const items = [...commands, answer];
    for (const delivered of [items, [commands[live]], [commands[2], commands[0], commands[2]]]) {
      const controller = new AbortController();
      let failures = 0;
      const turn = await native(delivered.map(completed), items, {
        abortSignal: controller.signal, onEvent(event) {
          const item = event.item as Record<string, unknown> | undefined;
          if (event.type !== 'item.completed' || item?.type !== 'command_execution') return;
          failures = toolOutcome(item) ? 0 : failures + 1;
          if (failures === 2) controller.abort();
        },
      });
      expect.soft(turn).toMatchObject({ cancelled, ok: !cancelled });
      expect(turn.commands.map(c => c.command)).toEqual(commands.map(c => c.command));
    }
  });

  it('keeps live-only commands between shared items of a partial snapshot', async () => {
    const items = [...[0, 0, 1].map(command), answer];
    const turn = await native(items.map(completed), [items[0], items[2], answer]);
    expect(turn).toMatchObject({ ok: true, finalMessage: answer.text });
    expect(turn.commands.map(c => c.command)).toEqual(['cmd-0', 'cmd-1', 'cmd-2']);
  });

  it('leaves a live reply retired by a later tool start when the snapshot is empty', async () => {
    const start = { method: 'item/started', params: { ...scope, item: { type: 'mcpToolCall', id: 'later' } } };
    const turn = await native([completed(command(0, 0)), completed(answer), start], []);
    expect(turn).toMatchObject({ ok: false, finalMessage: '', performedWork: true });
    expect(turn.commands).toHaveLength(1);
  });

  it.each(['tokens', 'command'])('settles already buffered usage once when the %s limit cancels replay', async limit => {
    const controller = new AbortController();
    const events: Record<string, unknown>[] = [];
    const failed = command(1, 0);
    const early = [
      ...(limit === 'command' ? [completed(failed)] : []),
      usage(100), usage(900, { ...scope, turnId: 'other' }), usage(180), usage(990, { ...scope, threadId: 'other' }),
    ];
    const turn = await native([{ method: 'thread/closed', params: scope }], [], {
      abortSignal: controller.signal,
      onUsageProgress(tokens) { if (limit === 'tokens' && tokens >= 100) controller.abort(); },
      onEvent(event) {
        events.push(event);
        if (limit === 'command' && event.type === 'item.completed') controller.abort();
      },
    }, early);
    expect(turn).toMatchObject({ ok: false, cancelled: true, usage: {
      inputTokens: 170, cachedInputTokens: 20, outputTokens: 10, reasoningOutputTokens: 5, totalTokens: 180,
    } });
    expect(events.filter(event => event.usage)).toMatchObject([{ type: 'turn.cancelled', usage: { input_tokens: 170 } }]);
  });

  it('charges only the new tokens on a resumed cancellation and remembers the final counter', async () => {
    const controller = new AbortController();
    const nativeUsage = { previous: { threadId: scope.threadId, total: usage(40).params.tokenUsage.total } };
    const progress = vi.fn(() => controller.abort());
    const turn = await native([], [], { resumeThreadId: scope.threadId, nativeUsage,
      abortSignal: controller.signal, onUsageProgress: progress }, [usage(140), usage(220)]);
    expect(progress).toHaveBeenCalledExactlyOnceWith(100);
    expect(turn).toMatchObject({ cancelled: true, usage: { totalTokens: 180 } });
    expect(nativeUsage.previous.total).toEqual(usage(220).params.tokenUsage.total);
  });

  it.each(['started', 'completed', 'snapshot'])('rejects a blank %s item type after an answer', async source => {
    const bad = { id: 'bad', type: '   ' };
    const live = [usage(100), completed(answer)];
    if (source !== 'snapshot') live.push({ ...completed(bad), method: 'item/' + source });
    expect(await native(live, source === 'snapshot' ? [answer, bad] : [answer])).toMatchObject({
      ok: false, protocolError: true, finalMessage: '', usage: { totalTokens: 100 },
    });
  });
});

it('reports an incomplete transitive Zod import before loading the CLI', async () => {
  const cwd = releasePath(root, (await promote(root)).releaseId);
  const run = (command: string) => JSON.parse(execFileSync(process.execPath, ['daytwobench', command], { cwd, encoding: 'utf8' }));
  expect(run('doctor')).toMatchObject({ built: true, dependencies: true, ready: true });
  fs.unlinkSync(path.join(cwd, 'node_modules/zod/v3/external.js'));
  expect(run('doctor')).toMatchObject({ built: true, dependencies: false, ready: false });
  expect(run('help')).toMatchObject({ next: './daytwobench setup' });
});

describe('reproduction JSON', () => {
  const request = (config: object) => LaunchRequestSchema.parse(JSON.parse(JSON.stringify(config)));

  it('keeps automatic grading off with default QA and rework settings', () => {
    const studio = new ScriptedCodex().studio(root, path.resolve('tracks'));
    const state = studio.createRun({ trackId: 'mini-oracle-ts', arms: runInput.arms, autoGrade: false });
    const proof = provenance(state, loadExamManifest(studio.trackDir(state.trackId)), studio.store.runDir(state.runId), root);
    expect(state.config).not.toHaveProperty('autoGrade');
    const replay = studio.createRun(request(proof.config));
    expect(replay).toMatchObject({ autoGrade: false, config: { handoffQaEnabled: true, reworkEnabled: true } });
  });

  it('relaunches a Seatbelt model without effort levels and retains the verified configuration', () => {
    const model = new ModelStore(root).create({ id: 'basic-cli', runner: 'codex-cli', displayName: 'Basic',
      paramsSchema: { type: 'object', properties: {} } });
    const input = { ...runInput, model: model.id, judgeModel: 'gpt-6.3-astra' };
    const { studio, state, proof } = fixture(input);
    expect(proof.config).toEqual(state.config);
    expect(appliedEffort(state.harness, proof.config)).toBeUndefined();
    expect(() => studio.createRun({ ...input, reasoningEffort: 'persistent' })).toThrow(/Invalid model parameter/);
    expect(() => studio.createRun({ ...input, modelParams: { reasoningEffort: 'persistent' } })).toThrow(/Invalid model parameter/);
    expect(() => studio.createRun({ ...request(proof.config), reasoningEffort: 'low' })).toThrow(/Invalid model parameter/);
    const replay = studio.createRun(request(proof.config));
    expect(replay.config).toEqual(state.config);
    expect(replay.autoGrade).toBe(true);
  });
});
