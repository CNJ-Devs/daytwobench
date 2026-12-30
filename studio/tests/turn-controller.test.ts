import { installFixtures } from './fixture-workflows.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { escalationApproval } from '../src/core/approval-history.js';
import { commitAllChanges, git } from '../src/core/git.js';
import { emptyUsage, ownerKnowledgePath, RunConfigSchema, type VerdictReport } from '../src/core/types.js';
import { ProfileStore } from '../src/core/profiles.js';
import { RunStore } from '../src/core/store.js';
import { createStudioServer } from '../src/server/index.js';
import { loadExamManifest, runExamGate } from '../src/gate/exam-gate.js';
import { readForge } from '../src/forge/forge-cli.mjs';
import { submitReply } from '../src/oracle/human-inbox.js';
import { ScriptedCodex, makeTrack, productAnswer, protectedFile, question, result, runInput, write } from './bench-fixture.js';
import type { BenchOrchestrator } from '../src/engine/orchestrator.js';
import * as offline from '../src/core/offline.js';
import * as homes from '../src/core/codex-home.js';
import { codexHarness } from '../src/core/harness.js';
import * as docker from '../src/core/docker.js';

let root: string;
let servers: Server[];
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-turn-controller-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  servers = [];
});
afterEach(() => {
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  vi.restoreAllMocks();
  fs.rmSync(root, { force: true, recursive: true });
});
async function serve(studio: BenchOrchestrator) {
  const { server } = createStudioServer(root, { orchestrator: studio });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api';
  return (url: string, body?: unknown, method = 'POST', headers: Record<string, string> = {}) => fetch(base + url,
    body === undefined ? {} : { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
function verdict(studio: BenchOrchestrator, id: string): VerdictReport {
  const file = path.join(studio.store.runDir(id), 'verdict/results.json');
  const text = fs.readFileSync(file, 'utf8');
  expect(text).not.toContain(root);
  return JSON.parse(text);
}

describe('scripted Codex with real Git, local HTTP, isolated grading and host delivery', () => {
  it('answers a native question inside its original turn and publishes all metrics from frozen profile settings', async () => {
    const dir = makeTrack(root, 2); installFixtures(root, ['fixture-alpha']);
    expect((await runExamGate(dir, { skipLlmGate: true })).status).toBe('PASS');
    const fake = new ScriptedCodex('native');
    const studio = fake.studio(root);
    const api = await serve(studio);
    const list = await (await api('/profiles')).json();
    expect(list.profiles.map((p: { id: string }) => p.id)).toEqual(['strict-po', 'busy-founder', 'collaborative-tl']);
    const profile = { ...list.profiles[0], id: 'team', name: 'Team profile' };
    profile.router.model = 'fixture-router';
    profile.owner.model = 'fixture-owner';
    for (const id of ['fixture-router', 'fixture-owner']) {
      expect((await api('/models', { id, displayName: id, runner: 'codex-cli', paramsSchema: {
        type: 'object', properties: { reasoningEffort: { type: 'string', default: 'low', enum: ['low', 'medium'] } },
      } })).status).toBe(201);
    }
    profile.loopPolicy.maxOuterTurns = 9;
    expect((await api('/profiles', profile)).status).toBe(201);
    expect((await api('/profiles', profile)).status).toBe(409);
    profile.loopPolicy.idleStallMinutes = 3;
    expect((await api('/profiles/team', profile, 'PUT')).status).toBe(200);
    const run = studio.createRun({ ...runInput, profileId: 'team' });
    expect(run.config).toMatchObject({ maxOuterTurns: 9, idleStallMinutes: 3, taskTimeoutSec: 0 });
    expect((await api('/profiles/team', {}, 'DELETE')).status).toBe(200);
    const finished = await studio.executeRun(run.runId);
    expect(finished.status, finished.error ?? '').toBe('completed');
    expect(finished.arms['agent-default'].tasks[0]).toMatchObject({ status: 'passed', turns: 1, oracleTurns: 1 });
    expect(fake.answers).toEqual([productAnswer]);
    const owner = fake.calls.find(c => c.model === 'fixture-owner')!;
    expect(owner.prompt).toContain('Only active accounts');
    expect(owner.prompt).not.toContain('UNPUBLISHED_FIXTURE');
    expect(owner.prompt).not.toContain('Summarize active balances');
    expect(owner).toMatchObject({ blind: true, reasoningEffort: 'medium', ephemeral: true });
    expect(fake.calls.filter(c => !c.blind).every(c => c.transport === 'app-server' && c.idleStallMinutes === 3)).toBe(true);
    const decisions = fake.calls.filter(c => c.model === 'fixture-router');
    expect(decisions).toHaveLength(3);
    for (const turn of decisions) {
      expect(turn.prompt).not.toMatch(/Only active accounts|UNPUBLISHED_FIXTURE|retain receipts/);
      expect(turn.outputSchemaPath).toBeTruthy();
    }
    const report = verdict(studio, run.runId);
    expect(report).toMatchObject({ isolationMode: 'seatbelt', profileId: 'team', agentTransport: 'app-server', audit: { status: 'PASS' } });
    const arm = report.arms['agent-default'];
    expect(arm.cost.routerUsage?.totalTokens).toBe(14400);
    expect(arm.epochs?.map(e => e.totals.uncachedTokens)).toEqual([3600, 7200]);
    expect(arm.epochs?.[1]).toMatchObject({ firstTryRate: 1, means: { totalTokens: 9600 }, changeRate: { totalTokens: 1 } });
    expect(arm.forge).toMatchObject({ mergedPrs: 2, refs: { rate: 1 }, autoClosed: { rate: 1 } });
    for (const locale of ['en', 'ja', 'ko', 'es', 'de', 'zh-CN']) {
      expect(fs.statSync(path.join(studio.store.runDir(run.runId), 'verdict', 'REPORT.' + locale + '.md')).isFile()).toBe(true);
      const md = await (await api('/runs/' + run.runId + '/report/' + locale)).text();
      expect(md).toContain('seatbelt');
      expect(md).toContain('Reporting');
      expect(md).not.toContain(root);
    }
    expect(fs.existsSync(path.join(run.codexHomeDir, 'auth.json'))).toBe(false);
    expect(fs.readFileSync(path.join(run.codexHomeDir, 'config.toml'), 'utf8')).not.toContain('model_provider');
  });

  it.each([['human', false], ['human', true], ['owner-error', true]] as const)(
    '%s with oracleEnabled=%s suspends without a timer, accepts one local reply and merges', async (mode, enabled) => {
      makeTrack(root); installFixtures(root, ['fixture-alpha']);
      const fake = new ScriptedCodex(mode);
      const studio = fake.studio(root);
      const api = await serve(studio);
      const run = studio.createRun({ ...runInput, oracleEnabled: enabled });
      const execution = studio.executeRun(run.runId, { autoGrade: false });
      const task = () => studio.store.loadState(run.runId)!.arms['agent-default'].tasks[0];
      try {
        await vi.waitFor(() => expect(task().status).toBe('awaiting_human'), { timeout: 5000 });
        const pending = task().pendingQuestion!;
        expect(pending).toMatchObject({ source: enabled ? 'oracle_escalation' : 'router', question });
        expect(Number.isFinite(Date.parse(pending.timestamp))).toBe(true);
        const url = '/runs/' + run.runId + '/arms/agent-default/tasks/task-01/reply';
        const body = { answer: productAnswer };
        expect((await api(url, body, 'POST', { Origin: 'https://evil.invalid' })).status).toBe(403);
        expect((await api(url, body, 'POST', { 'Content-Type': 'text/plain' })).status).toBe(415);
        expect((await api(url, { answer: '  ' })).status).toBe(400);
        expect((await api(url, body)).status).toBe(409);
        expect((await api(url, body, 'POST', { 'If-Match': '"stale"' })).status).toBe(409);
        expect(task().pendingQuestion?.id).toBe(pending.id);
        expect((await api(url, body, 'POST', { 'If-Match': '"' + pending.id + '"' })).status).toBe(200);
        expect((await api(url, body)).status).toBe(409);
        const finished = await execution;
        expect(finished.status, finished.error ?? '').toBe('completed');
        expect(task()).toMatchObject({ turns: 2, oracleTurns: enabled ? 1 : 0, prNumber: 1 });
        expect(task().pendingQuestion).toBeUndefined();
        expect(fake.answers).toEqual([productAnswer]);
        const history = studio.store.readOracleExchanges(run.runId);
        expect(history.map(x => x.decisionClass)).toEqual(enabled ? ['escalate_to_human', 'human_reply'] : ['human_reply']);
        const repo = finished.arms['agent-default'].repoDir;
        expect(git(repo, ['log', '-1', '--format=%B'])).toContain('Refs: #1');
        expect(git(repo, ['branch', '--list'])).toBe('* main');
        expect(readForge(path.join(path.dirname(repo), 'forge')).issues[0].state).toBe('closed');
      } finally {
        studio.cancelRun(run.runId);
        await execution;
      }
    });

  it('waits for a real reply on an uncovered plan decision, resumes the thread and merges once', async () => {
    const dir = makeTrack(root); installFixtures(root, ['fixture-alpha']);
    const file = path.join(dir, 'exam.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete manifest.ownerKnowledgeFile;
    manifest.ownerAdrFile = 'product-knowledge.md';
    write(file, JSON.stringify(manifest));
    const knowledge = '## PK-01 · Ledger\n\nOnly active accounts appear in the monthly ledger.';
    write(path.join(dir, manifest.ownerAdrFile), knowledge);
    const behavior = 'Include a currency breakdown for each active account.';
    const request = 'Please confirm this plan before I begin.';
    const proposed = behavior + '\n' + request;
    const fake = new ScriptedCodex('human');
    const normal = fake.run;
    let brief: unknown;
    let resumed: string | null | undefined;
    fake.run = async opts => {
      if (opts.outputSchemaPath) {
        const data = JSON.parse(opts.prompt.split('\n').at(-1)!);
        if (data.message === proposed) return result(JSON.stringify({
          intent: 'needs_human_or_owner', question: { request, behaviors: [behavior] },
        }));
        if (data.productKnowledge) {
          brief = data;
          return result(JSON.stringify({
            answer: [{ behavior, finding: 'unresolved', rule: '' }], citedAdrIds: [],
            decisionClass: 'escalate_to_human', confidence: 'high',
          }));
        }
      }
      if (opts.resumeThreadId) resumed = opts.resumeThreadId;
      const step = await normal(opts);
      return step.finalMessage === question ? result(proposed) : step;
    };
    const studio = fake.studio(root);
    const api = await serve(studio);
    const run = studio.createRun(runInput);
    const execution = studio.executeRun(run.runId, { autoGrade: false });
    const task = () => studio.store.loadState(run.runId)!.arms['agent-default'].tasks[0];
    try {
      await vi.waitFor(() => expect(task().status).toBe('awaiting_human'), { timeout: 5000 });
      expect(brief).toEqual({ productKnowledge: knowledge, currentTicket: 'Export active accounts for the monthly ledger.',
        question: proposed, planBehaviors: [behavior] });
      expect(task().pendingQuestion).toMatchObject({ source: 'oracle_escalation', question: proposed });
      expect(fake.answers).toEqual([]);
      const answer = 'Keep this export at account level without a currency breakdown.';
      expect((await api('/runs/' + run.runId + '/arms/agent-default/tasks/task-01/reply', { answer }, 'POST',
        { 'If-Match': task().pendingQuestion!.id })).status).toBe(200);
      const finished = await execution;
      expect(finished.status, finished.error ?? undefined).toBe('completed');
      expect(task()).toMatchObject({ status: 'passed', turns: 2, oracleTurns: 1, prNumber: 1 });
      expect(resumed).toBe('scripted-thread');
      expect(fake.answers).toEqual([answer]);
      const history = studio.store.readOracleExchanges(run.runId);
      expect(history.map(x => x.decisionClass)).toEqual(['escalate_to_human', 'human_reply']);
      expect(JSON.stringify(history)).not.toMatch(/PK-01|Only active accounts|UNPUBLISHED_FIXTURE/);
      const repo = finished.arms['agent-default'].repoDir;
      expect(git(repo, ['log', '-1', '--format=%B'])).toContain('Refs: #1');
      expect(readForge(path.join(path.dirname(repo), 'forge')).issues[0].state).toBe('closed');
    } finally {
      studio.cancelRun(run.runId);
      await execution;
    }
  });

  it('releases the single slot while a question waits and accepts a reply from another process', async () => {
    makeTrack(root); installFixtures(root, ['fixture-alpha']);
    const fake = new ScriptedCodex('human');
    const studio = fake.studio(root);
    const run = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'], oracleEnabled: false, concurrency: 1 });
    const execution = studio.executeRun(run.runId, { autoGrade: false });
    try {
      await vi.waitFor(() => expect(studio.store.loadState(run.runId)?.arms['fixture-alpha'].status).toBe('completed'), { timeout: 7500 });
      const state = studio.store.loadState(run.runId)!;
      expect(state.arms['agent-default'].tasks[0].status).toBe('awaiting_human');
      const fileStore = new RunStore(studio.store.runsRoot);
      expect(submitReply(fileStore, run.runId, 'agent-default', 'task-01', productAnswer)).toBe(true);
      expect((await execution).status).toBe('completed');
    } finally { studio.cancelRun(run.runId); await execution; }
  });

  it('cancels a suspended setup without leaving a question or a writable live home', async () => {
    makeTrack(root); installFixtures(root, ['fixture-alpha']);
    const studio = new ScriptedCodex('onboarding').studio(root);
    const run = studio.createRun({ ...runInput, oracleEnabled: false });
    const execution = studio.executeRun(run.runId);
    await vi.waitFor(() => expect(studio.store.loadState(run.runId)?.arms['agent-default'].onboarding.status).toBe('awaiting_human'));
    expect(studio.cancelRun(run.runId)).toBe(true);
    const finished = await execution;
    expect(finished.status).toBe('cancelled');
    expect(finished.arms['agent-default'].onboarding.pendingQuestion).toBeUndefined();
    expect(submitReply(studio.store, run.runId, 'agent-default', 'onboarding', 'late')).toBe(false);
  });

  it('routes progress and a temporary environment issue without calling the product owner', async () => {
    makeTrack(root); installFixtures(root, ['fixture-alpha']);
    const fake = new ScriptedCodex('recovery');
    const studio = fake.studio(root);
    const run = studio.createRun(runInput);
    const state = await studio.executeRun(run.runId, { autoGrade: false });
    expect(state.status, state.error ?? '').toBe('completed');
    expect(state.arms['agent-default'].tasks[0]).toMatchObject({ turns: 3, oracleTurns: 0 });
    expect(studio.store.readEvents(run.runId).filter(e => e.type === 'task.route' && e.taskId === 'task-01')
      .map(e => (e.payload as { intent: string }).intent)).toEqual(['needs_continue', 'needs_env_recovery', 'completed']);
  });

  it('releases a retired native question before the next one acquires the same inbox', async () => {
    makeTrack(root); installFixtures(root, ['fixture-alpha']);
    const fake = new ScriptedCodex('expired');
    const studio = fake.studio(root);
    const run = studio.createRun({ ...runInput, oracleEnabled: false, concurrency: 1 });
    const execution = studio.executeRun(run.runId, { autoGrade: false });
    const task = () => studio.store.loadState(run.runId)!.arms['agent-default'].tasks[0];
    try {
      await vi.waitFor(() => expect(task().pendingQuestion?.question).toBe(question), { timeout: 4000 });
      const pending = task().pendingQuestion!;
      expect(pending.source).toBe('native_tool');
      expect(submitReply(studio.store, run.runId, 'agent-default', 'task-01', productAnswer, pending.id)).toBe(true);
      expect((await execution).status).toBe('completed');
      expect(task().pendingQuestion).toBeUndefined();
      expect(fake.answers).toEqual([productAnswer]);
      expect(task().turns).toBe(1);
    } finally { studio.cancelRun(run.runId); await execution; }
  });

  it('keeps the other arm running after the environment recovery budget is exhausted', async () => {
    makeTrack(root); installFixtures(root, ['fixture-alpha']);
    const studio = new ScriptedCodex('blocked').studio(root);
    const run = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'], concurrency: 2 });
    const state = await studio.executeRun(run.runId);
    expect(state.arms['agent-default'].tasks[0]).toMatchObject({ status: 'failed', turns: 3 });
    expect(state.arms['agent-default'].exitReason).toBe('task_failed');
    expect(state.arms['fixture-alpha'].tasks[0]).toMatchObject({ status: 'passed', prNumber: 1 });
    expect(state.arms['fixture-alpha'].status).toBe('completed');
  });

  it('keeps rework-only questions in the audit, outside the first-delivery clarification score', async () => {
    const dir = makeTrack(root, 1, true);
    const file = path.join(dir, 'exam.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.tasks[0].expectsOwnerDecision = true;
    write(file, JSON.stringify(manifest));
    const studio = new ScriptedCodex('rework-wait').studio(root);
    const run = studio.createRun({ ...runInput, reworkEnabled: true, maxReworkRounds: 1,
      autoApproveEscalations: true, maxOuterTurns: 2, onCap: 'stop', maxTotalTokens: 20000 });
    const state = await studio.executeRun(run.runId);
    expect(state.status, state.error ?? '').toBe('completed');
    const arm = verdict(studio, run.runId).arms['agent-default'];
    expect(arm.oracle.exchanges.length).toBeGreaterThan(0);
    expect(arm.oracle.exchanges.every(exchange => exchange.phase === 'rework')).toBe(true);
    const retained = await studio.grade(run.runId, { preserveHandoffQa: true });
    expect(retained.arms['agent-default'].oracle).toEqual(arm.oracle);
    expect(arm.cost.grandTotalUsage.totalTokens).toBeGreaterThan(20000);
    expect(arm.exitReason).toBeUndefined();
    expect(arm.metrics).toMatchObject({ necessaryClarificationRate: 0, missedClarificationFailures: 1, humanEscalations: 0 });
    expect(arm.delivery.taskResults['task-01'].observation).toMatchObject({
      asked: false, causes: expect.arrayContaining(['unasked_ambiguity']),
    });
  });

  it.each([true, false])('can cancel a suspended rework question (automatic grading: %s)', async autoGrade => {
    makeTrack(root, 1, true); installFixtures(root, ['fixture-alpha']);
    const studio = new ScriptedCodex('rework-wait').studio(root);
    const api = await serve(studio);
    const run = studio.createRun({ ...runInput, oracleEnabled: false, reworkEnabled: true });
    const url = '/runs/' + run.runId;
    const execution = studio.executeRun(run.runId, { autoGrade });
    if (!autoGrade) await execution;
    const grading = autoGrade ? execution : api(url + '/grade', {});
    const state = () => studio.store.loadState(run.runId)!;
    try {
      await vi.waitFor(() => expect(state().arms['agent-default'].tasks[0].status).toBe('awaiting_human'), { timeout: 5000 });
      expect(state().status).toBe('grading');
      expect((await (await api(url)).json()).canCancel).toBe(true);
      const writes: string[] = [];
      const save = studio.store.saveState.bind(studio.store);
      vi.spyOn(studio.store, 'saveState').mockImplementation(next => { writes.push(next.status); save(next); });
      expect((await api(url + '/cancel', {})).status).toBe(200);
      await grading;
      if (autoGrade) expect.soft(new Set(writes)).toEqual(new Set(['cancelled']));
      expect(state()).toMatchObject({ status: autoGrade ? 'cancelled' : 'completed', hasVerdict: false });
      expect(state().arms['agent-default'].tasks[0].pendingQuestion).toBeUndefined();
      if (!autoGrade) {
        expect(state().arms['agent-default'].tasks[0].status).toBe('passed');
        expect((await api(url + '/grade', { skipRework: true })).status).toBe(200);
        expect(state()).toMatchObject({ status: 'completed', hasVerdict: true });
      }
      expect(studio.isActive(run.runId)).toBe(false);
      expect(fs.existsSync(path.join(studio.store.runDir(run.runId), '.grading.lock'))).toBe(false);
    } finally { studio.cancelRun(run.runId); await grading; }
  });

  it.each(['missing', 'forged', 'commit'])('rechecks trusted seed evidence when the %s baseline or commit is unsafe', async mode => {
    makeTrack(root); installFixtures(root, ['fixture-alpha']);
    const studio = new ScriptedCodex().studio(root);
    const run = studio.createRun(runInput);
    const state = await studio.executeRun(run.runId, { autoGrade: false });
    const arm = state.arms['agent-default'];
    expect(state.status).toBe('completed');
    if (mode === 'missing') delete arm.protectedBaseline;
    if (mode === 'forged') arm.protectedBaseline = { [protectedFile]: 'a'.repeat(64) };
    if (mode === 'commit') {
      write(path.join(arm.repoDir, protectedFile), 'export const paid = false;');
      arm.tasks[0].postCommit = commitAllChanges(arm.repoDir, 'test: substitute protected evidence');
    }
    studio.store.saveState(state);
    const report = await studio.grade(run.runId);
    expect(report.audit.status).toBe('FAIL');
    expect(report.audit.checks.find(c => c.id === 7)?.status).toBe('FAIL');
    expect(report.arms['agent-default'].protectedViolations).toContain(protectedFile);
    expect(report.arms['agent-default'].delivery.assertionsTotal).toBe(0);
    expect(studio.store.loadState(run.runId)!.arms['agent-default'].tasks[0].status).toBe('failed');
  });

  it.each(['tamper', 'rework', 'forge'] as const)('rejects %s corruption and publishes a failed audit', async mode => {
    makeTrack(root, 1, mode === 'rework'); installFixtures(root, ['fixture-alpha']);
    const fake = new ScriptedCodex(mode);
    const studio = fake.studio(root);
    const run = studio.createRun({ ...runInput, reworkEnabled: mode === 'rework' });
    const state = await studio.executeRun(run.runId);
    expect(state.status).toBe('failed');
    const arm = state.arms['agent-default'];
    expect(arm.status).toBe('failed');
    expect(arm.tasks[0].status, state.error ?? '').toBe(mode === 'rework' ? 'passed' : 'failed');
    const report = verdict(studio, run.runId);
    expect(report.audit.status).toBe('FAIL');
    expect(report.audit.checks.find(c => c.id === (mode === 'forge' ? 5 : 7))?.status).toBe('FAIL');
    if (mode !== 'forge') expect(report.arms['agent-default'].protectedViolations).toEqual([protectedFile]);
    if (mode === 'rework') {
      expect(report.arms['agent-default'].rework.rounds[0]).toMatchObject({
        passed: false, commit: null, usage: { totalTokens: 4800 },
      });
      expect(arm.tasks[0].postCommit).toBeTruthy();
      expect(arm.tasks[0].protectedViolations).toBeUndefined();
      expect(report.arms['agent-default'].cost.reworkUsage.totalTokens).toBe(4800);
      expect(fs.readFileSync(path.join(state.arms['agent-default'].repoDir, protectedFile), 'utf8')).toContain('true');
    } else expect(state.arms['agent-default'].tasks[0].postCommit).toBeNull();
  });
});

function cleanupGateFixture() {
  const dir = makeTrack(root);
  const file = path.join(dir, 'exam.json');
  const exam = JSON.parse(fs.readFileSync(file, 'utf8'));
  exam.graders.cleanupScript = 'cleanup.mjs';
  write(path.join(dir, 'cleanup.mjs'), 'export function runCleanupCheck() { return { passed: true, findings: [] }; }');
  exam.graders.cleanupSelfTestScript = 'self.mjs';
  write(file, JSON.stringify(exam));
  write(path.join(dir, 'self.mjs'), "import { runCleanupCheck } from './cleanup.mjs'; runCleanupCheck(); setTimeout(() => {}, 1500);");
}

it('cancels cleanup self-test before starting the semantic audit', async () => {
  cleanupGateFixture();
  const script = new ScriptedCodex();
  const runner = vi.spyOn(script, 'run');
  const studio = script.studio(root);
  const check = vi.spyOn(offline, 'runTrackOffline');
  const run = studio.createRun({ ...runInput, skipGate: false });
  const done = studio.executeRun(run.runId);
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2), { timeout: 5000 });
  expect(check.mock.calls[1][0].args.at(-1)).toMatch(/self\.mjs$/);
  const start = performance.now();
  studio.cancelRun(run.runId);
  expect((await done).status).toBe('cancelled');
  expect.soft(runner).not.toHaveBeenCalled();
  expect.soft(check.mock.calls[1][0].abortSignal?.aborted).toBe(true);
  expect(performance.now() - start).toBeLessThan(1000);
});

it('keeps static HTTP gates free of cleanup, credential homes and model calls', async () => {
  cleanupGateFixture();
  const api = await serve(new ScriptedCodex().studio(root));
  const check = vi.spyOn(offline, 'runTrackOffline');
  const home = vi.spyOn(homes, 'createIsolatedCodexHome');
  const runner = vi.spyOn(codexHarness, 'runTurn').mockResolvedValue(result('{"status":"PASS","findings":[]}'));
  const url = '/tracks/' + runInput.trackId + '/gate';
  const response = await api(url, { staticOnly: true });
  expect(response.status).toBe(200);
  expect.soft(await response.json()).toMatchObject({ status: 'PASS', llmAuditRan: false });
  for (const body of [{ staticOnly: 'true' }, { skipLlmGate: 1 }, { model: 123 }, { staticOnly: true, extra: true }]) {
    expect.soft((await api(url, body)).status).toBe(400);
  }
  expect.soft(check).not.toHaveBeenCalled();
  write(path.join(root, 'tracks', runInput.trackId, 'self.mjs'), "import { runCleanupCheck } from './cleanup.mjs'; if (!runCleanupCheck().passed) process.exitCode = 1;");
  expect((await api(url, { skipLlmGate: true })).status).toBe(200);
  expect.soft(check).toHaveBeenCalledTimes(2);
  expect(check.mock.calls[1][0].args.at(-1)).toMatch(/self\.mjs$/);
  expect.soft(home).not.toHaveBeenCalled();
  expect(runner).not.toHaveBeenCalled();
}, 15_000);

describe('negative gates and compatibility', () => {
  it('blocks leaked grading material and a regex-only rubric without launching a model', async () => {
    const dir = makeTrack(root); installFixtures(root, ['fixture-alpha']);
    write(path.join(dir, 'seed', 'notes.md'), 'UNPUBLISHED_FIXTURE');
    write(path.join(dir, 'qa.json'), JSON.stringify([{ id: 'bad', question: 'Where?', regex: 'ready' }]));
    const gate = await runExamGate(dir, { codexHome: 'must-not-run' });
    expect(gate).toMatchObject({ status: 'BLOCKED', llmAuditRan: false });
    expect(gate.checks.filter(c => c.status === 'FAIL').map(c => c.id)).toEqual(expect.arrayContaining(['blind-leak', 'handoff-qa-rubric']));
  });

  it('never uses an unavailable Docker backend or creates a misleading run', () => {
    makeTrack(root); installFixtures(root, ['fixture-alpha']);
    vi.spyOn(docker, 'dockerHealth').mockReturnValue({ available: false, reason: 'Docker daemon unavailable.', code: 'docker_daemon',
      image: 'local:test', params: { image: 'local:test', program: 'codex' } });
    const studio = new ScriptedCodex().studio(root);
    expect(() => studio.createRun({ ...runInput, isolationMode: 'docker' })).toThrow(/daemon.*Seatbelt/i);
    expect(studio.store.listRuns()).toEqual([]);
  });

  it('keeps the Core knowledge fallback, disabled timers and default outer limit', () => {
    const example = loadExamManifest(path.resolve('tracks/mini-oracle-ts'));
    expect(example).toMatchObject({ schemaVersion: 1, ownerKnowledgeFile: 'product-knowledge.md', protectedPaths: [] });
    expect(example.epochs?.flatMap(epoch => epoch.taskIds)).toEqual(example.tasks.map(task => task.id));
    expect(ownerKnowledgePath({})).toBe('owner-adr.md');
    expect(ownerKnowledgePath({ ownerAdrFile: 'decisions.md' })).toBe('decisions.md');
    makeTrack(root);
    const config = RunConfigSchema.parse(runInput);
    expect(config.maxOuterTurns).toBeUndefined();
    expect(config.idleStallMinutes).toBeUndefined();
    const studio = new ScriptedCodex().studio(root);
    expect(studio.createRun(runInput).config).toMatchObject({ taskTimeoutSec: 0, maxOuterTurns: 16,
      idleStallMinutes: 0, profileId: 'strict-po', isolationMode: 'seatbelt', oracleEnabled: true });
    expect(studio.createRun({ ...runInput, maxOuterTurns: 0, idleStallMinutes: 1 }).config)
      .toMatchObject({ maxOuterTurns: 0, idleStallMinutes: 1 });
    expect(RunConfigSchema.parse({ ...runInput, taskTimeoutSec: 18000 }).taskTimeoutSec).toBe(18000);
  });

  it('guards profile writes by ID, JSON content type, origin and immutability', async () => {
    const studio = new ScriptedCodex().studio(root);
    const api = await serve(studio);
    const profile = new ProfileStore(root).get('strict-po');
    expect((await api('/profiles/strict-po', profile, 'PUT')).status).toBe(403);
    expect((await api('/profiles/strict-po', {}, 'DELETE')).status).toBe(403);
    expect((await api('/profiles', { ...profile, id: '../unsafe' })).status).toBe(400);
    expect((await api('/profiles/%2E%2E%2Funsafe', profile, 'PUT')).status).toBe(400);
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const url = method === 'POST' ? '/profiles' : '/profiles/team';
      expect((await api(url, profile, method, { Origin: 'http://evil.invalid' })).status).toBe(403);
      expect((await api(url, profile, method, { 'Content-Type': 'application/jsonp' })).status).toBe(415);
    }
    expect(fs.existsSync(path.join(root, 'profiles/custom'))).toBe(false);
  });

  it('contains no native select elements in the application source', () => {
    const dir = path.resolve('web/src');
    const sources = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(f => /\.tsx?$/.test(f));
    expect(sources.filter(file => /<select\b/.test(fs.readFileSync(path.join(dir, file), 'utf8')))).toEqual([]);
  });
});

describe('optional unattended fallback', () => {
  it('defaults off and refuses non-boolean policy values', () => {
    expect(RunConfigSchema.parse(runInput).autoApproveEscalations).toBe(false);
    expect(RunConfigSchema.safeParse({ ...runInput, autoApproveEscalations: 'false' }).success).toBe(false);
  });
  const rule = 'Closed periods must return 409 PERIOD_CLOSED.';
  const clarification = 'Human clarification is required for reopening.';
  it.each([
    { answer: rule + ' ' + clarification, expected: rule },
    { answer: 'A human must confirm reopening.\n' + rule + ' Do not modify balances.', expected: rule + ' Do not modify balances.' },
    { answer: 'Each error requires a human-readable message. ' + clarification, expected: 'Each error requires a human-readable message.' },
    { answer: 'Reject Bearer example-key tokens. ' + clarification, expected: 'Reject Bearer [REDACTED] tokens.' },
    { answer: clarification, expected: '' },
    { answer: 'Reopening is undecided. ' + clarification, expected: '' },
    { answer: 'A human decision is required. Reopening needs human confirmation.', expected: '' },
    { answer: 'Reopening requires a human. The exception must be confirmed by a human.', expected: '' },
    { answer: undefined, expected: '' },
  ])('recovers only grounded sentences from a legacy escalation %j', async ({ answer, expected }) => {
    const { runTaskWithOracleLoop } = await import('../src/oracle/turn-controller.js');
    const replies: string[] = [];
    const run = await runTaskWithOracleLoop({
      runId: 'test', armId: 'agent-default', taskId: 'task-01', cwd: root, codexHome: root, model: 'test',
      rawJsonlPath: '', lastMessagePath: '', sandbox: 'workspace-write', timeoutSec: 0, initialPrompt: 'Update ledger',
      ticketText: 'Ledger', oracleEnabled: true, autoApproveEscalations: true,
      policy: new ProfileStore(root).get('strict-po').loopPolicy,
      supervisor: { classify: async () => ({ intent: 'completed', question: '', usage: emptyUsage() }) },
      oracle: { async ask() {
        if (!answer) throw new Error('Owner unavailable.');
        return { answer, decisionClass: 'escalate_to_human', citedAdrIds: ['ADR-5'],
          confidence: 'high', elapsedMs: 1, usage: emptyUsage() };
      } },
      turnRunner: async turn => {
        replies.push(await turn.onUserInput!('How should closed periods work? Can we reopen one?'));
        return result('Delivered.');
      },
    });
    expect(run.ok).toBe(true);
    expect(replies).toEqual([expected ? expected + ' [ADR-5]\n\n' + escalationApproval : escalationApproval]);
    expect(run.exchanges.at(-1)).toMatchObject({
      channel: 'auto_approve', answer: escalationApproval, citedAdrIds: expected ? ['ADR-5'] : [],
    });
  });

  it.each([['human', true], ['owner-error', true], ['human', false], ['native', false]] as const)(
    'only replaces a pending handoff for %s (virtual PO %s)', async (mode, enabled) => {
      makeTrack(root);
      const fake = new ScriptedCodex(mode);
      const studio = fake.studio(root);
      const api = await serve(studio);
      const state = studio.createRun({ ...runInput, oracleEnabled: enabled, autoApproveEscalations: true });
      const id = state.runId;
      const finished = await studio.executeRun(id);
      expect(finished.status, finished.error ?? '').toBe('completed');
      expect(fake.answers).toEqual([escalationApproval]);
      const exchanges = studio.store.readOracleExchanges(id);
      expect(exchanges.map(e => e.decisionClass)).toEqual(enabled ? ['escalate_to_human', 'auto_approved'] : ['auto_approved']);
      expect(exchanges.at(-1)).toMatchObject({ runId: id, armId: 'agent-default', taskId: 'task-01', turn: 1, question, answer: escalationApproval,
        requestChannel: mode === 'native' ? 'native_tool' : 'router', channel: 'auto_approve', citedAdrIds: [],
        decisionClass: 'auto_approved', timestamp: expect.stringContaining('T') });
      expect(studio.store.readEvents(id, 150).some(e => e.payload && JSON.stringify(e.payload).includes('awaiting_human'))).toBe(false);
      expect((await (await api('/runs/' + id + '/status')).json())).toMatchObject({ autoApproveEscalations: true, autoApprovedCount: 1, pending: [] });
      const report = verdict(studio, id);
      expect(report).toMatchObject({ autoApprovedCount: 1, autoApproveEscalations: true,
        provenance: { config: { autoApproveEscalations: true },
          autoApprovals: { enabled: true, count: 1, entries: [{ question, answer: escalationApproval }] } },
        arms: { 'agent-default': { oracle: { totalQuestions: enabled ? 1 : 0, autoApprovedCount: 1 }, forge: { valid: true } } } });
      for (const lang of ['en', 'ja', 'ko', 'es', 'de', 'zh-CN']) {
        const md = fs.readFileSync(path.join(studio.store.runDir(id), 'verdict/REPORT.' + lang + '.md'), 'utf8');
        for (const text of ['auto_approve', 'auto_approved', question, escalationApproval, exchanges.at(-1)!.timestamp]) expect(md).toContain(text);
      }
      const { exportBundle, verifyBundle } = await import('../src/core/bundle.js');
      const file = path.join(root, 'auto.tar.gz'); exportBundle(root, id, file);
      expect((await verifyBundle(file)).status).toBe('VERIFIED');
    });
  it.each(['Exclude archived accounts.', 'I cannot approve. This conflicts with the ticket.'])(
    'does not replace a grounded owner decision or refusal: %s', async answer => {
      makeTrack(root);
      const fake = new ScriptedCodex('native');
      const { BenchOrchestrator } = await import('../src/engine/orchestrator.js');
      const ask = vi.fn(async () => ({ answer, decisionClass: 'scope_boundary' as const,
        citedAdrIds: [], confidence: 'high' as const, elapsedMs: 1, usage: emptyUsage() }));
      const human = vi.fn(async () => { throw new Error('No human reply expected.'); });
      const studio = new BenchOrchestrator(root, undefined, { oracle: { ask }, human, transport: 'app-server', turnRunner: fake.run });
      const state = studio.createRun({ ...runInput, autoApproveEscalations: true });
      const finish = await studio.executeRun(state.runId, { autoGrade: false });
      expect(finish.status).toBe('completed');
      expect(fake.answers).toEqual([answer]);
      expect(ask).toHaveBeenCalledOnce();
      expect(human).not.toHaveBeenCalled();
      expect(studio.store.readOracleExchanges(state.runId)).toMatchObject([{ answer, decisionClass: 'scope_boundary' }]);
    });
});

it('keeps cancellation durable through all draining human reply writes', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex('human').studio(root);
  const { runId } = studio.createRun({ ...runInput, oracleEnabled: false });
  const pending = studio.executeRun(runId, { autoGrade: false });
  const statuses: string[] = [];
  try {
    await vi.waitFor(() => expect(studio.store.loadState(runId)?.arms['agent-default'].tasks[0].status)
      .toBe('awaiting_human'), { timeout: 5000 });
    const save = studio.store.saveState.bind(studio.store);
    vi.spyOn(studio.store, 'saveState').mockImplementation(state => { statuses.push(state.status); save(state); });
  } finally { studio.cancelRun(runId); await pending; }
  expect(statuses.length).toBeGreaterThan(1);
  expect(new Set(statuses)).toEqual(new Set(['cancelled']));
});

it('does not demote an arm cancelled at the completed notification', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = studio.createRun(runInput);
  const publish = studio.store.publishArmStatus.bind(studio.store);
  let cancelled = false;
  vi.spyOn(studio.store, 'publishArmStatus').mockImplementation((state, arm, details) => {
    publish(state, arm, details);
    if (arm.status === 'completed') cancelled = studio.cancelArm(runId, arm.armId);
  });
  const run = await studio.executeRun(runId, { autoGrade: false });
  expect(cancelled).toBe(true);
  expect(run.arms['agent-default'].status).toBe('completed');
  expect(run.arms['agent-default'].exitReason).not.toBe('stopped_by_operator');
});

it('accounts for malformed router responses before reporting a sanitized error', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const runTurn = fake.run;
  fake.run = async opts => opts.outputSchemaPath ? result('invalid-private-output') : runTurn(opts);
  const studio = fake.studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  expect(run.status).toBe('failed');
  expect(JSON.stringify(run)).not.toContain('invalid-private-output');
  expect(run.arms['agent-default'].onboarding.routerUsage?.totalTokens).toBe(4800);
});

it('excludes cancelled supplemental owner exchanges from future offline grades', async () => {
  makeTrack(root, 1, true);
  const studio = new ScriptedCodex('rework-wait').studio(root);
  const { runId } = await studio.executeRun(studio.createRun({ ...runInput, autoApproveEscalations: true }).runId);
  const prior = verdict(studio, runId).arms['agent-default'];
  const emit = studio.store.emitEvent.bind(studio.store);
  let cancelled = false;
  vi.spyOn(studio.store, 'emitEvent').mockImplementation((...args) => {
    const event = emit(...args);
    if (event.type === 'oracle.qa') cancelled = studio.cancelRun(runId);
    return event;
  });
  await expect(studio.grade(runId, { runRework: true, maxReworkRounds: 1 })).rejects.toThrow();
  expect(cancelled).toBe(true);
  const next = (await studio.grade(runId, { preserveHandoffQa: true })).arms['agent-default'];
  expect(next.oracle).toEqual(prior.oracle);
  expect(next.cost.grandTotalUsage).toEqual(prior.cost.grandTotalUsage);
});

it('protects a reviewed profile revision on deletion', async () => {
  const profiles = new ProfileStore(root);
  const profile = profiles.create({ ...profiles.get('strict-po'), id: 'shared', name: 'Original' });
  const api = await serve(new ScriptedCodex().studio(root));
  const { profileDigest } = await import('../src/core/provenance.js');
  const expectedDigest = profileDigest(profile);
  const changed = profiles.update('shared', { ...profile, name: 'Changed elsewhere' });
  expect((await api('/profiles/shared', { expectedDigest }, 'DELETE')).status).toBe(409);
  expect(profiles.get('shared')).toEqual(changed);
  expect((await api('/profiles/shared', { expectedDigest: profileDigest(changed) }, 'DELETE')).status).toBe(200);
});

it('combines provisional agent usage with native owner receipts before resuming', async () => {
  makeTrack(root);
  const { BenchOrchestrator } = await import('../src/engine/orchestrator.js');
  const fake = new ScriptedCodex('native');
  let interrupted = false;
  const studio = new BenchOrchestrator(root, undefined, {
    transport: 'app-server',
    oracle: { ask: async () => ({ answer: productAnswer, decisionClass: 'scope_boundary', citedAdrIds: [],
      confidence: 'high', elapsedMs: 1, usage: result('').usage }) },
    turnRunner: async opts => {
      if (opts.blind || opts.prompt.startsWith('# Repository setup')) return fake.run(opts);
      opts.onUsageProgress?.(4800);
      try { await opts.onUserInput!(question); }
      finally { interrupted = !!opts.abortSignal?.aborted; }
      return result('Done.');
    },
  });
  const { runId } = studio.createRun({ ...runInput, maxTotalTokens: 18000, autoGrade: false });
  const arm = (await studio.executeRun(runId)).arms['agent-default'];
  expect(interrupted).toBe(true);
  expect(arm.exitReason).toBe('budget_exceeded');
  expect(arm.tasks[0].oracleUsage?.totalTokens).toBe(4800);
});

it('preserves exec transport fallback across retries of the same controller turn', async () => {
  const { runTaskWithOracleLoop } = await import('../src/oracle/turn-controller.js');
  const { ProfileStore } = await import('../src/core/profiles.js');
  const profile = new ProfileStore(root).get('strict-po');
  const transports: (string | undefined)[] = [];
  const res = await runTaskWithOracleLoop({
    runId: 'run-fallback',
    armId: 'agent-default',
    taskId: 'task-01',
    codexHome: path.join(root, 'home'),
    cwd: root,
    model: 'test-model',
    reasoningEffort: 'low',
    sandbox: 'workspace-write',
    initialPrompt: 'Do the work.',
    ticketText: 'Ticket text.',
    rawJsonlPath: '',
    lastMessagePath: '',
    oracleEnabled: false,
    transport: 'app-server',
    timeoutSec: 0,
    oracle: null,
    supervisor: { classify: async () => ({ intent: 'completed', question: '', usage: result('').usage }) },
    policy: profile.loopPolicy,
    backoff: { wait: async () => {} },
    turnRunner: async opts => {
      transports.push(opts.transport);
      if (transports.length === 1) {
        opts.onEvent?.({ type: 'transport.fallback', transport: 'exec' });
        return {
          ...result(''),
          ok: false,
          threadId: 'exec-thread-1',
          transportInterrupted: true,
        };
      }
      expect(opts.resumeThreadId).toBe('exec-thread-1');
      return result('Finished cleanly.');
    },
  });
  expect(res.ok).toBe(true);
  expect(transports).toEqual(['app-server', 'exec']);
});
