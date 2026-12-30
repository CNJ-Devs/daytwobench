import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { agentCommand } from '../src/agent-cli.js';
import { exportBundle, readVerdict, verifyBundle } from '../src/core/bundle.js';
import type { TurnOptions } from '../src/core/harness.js';
import * as offline from '../src/core/offline.js';
import { emptyProcess } from '../src/core/process.js';
import * as service from '../src/core/studio-service.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { gradeRequest } from '../src/grader/runner.js';
import * as worker from '../src/grader/worker.js';
import { makeTrack, result, runInput, ScriptedCodex, write } from './bench-fixture.js';
import { installFixtures } from './fixture-workflows.js';

let root: string;
const ids = Array.from({ length: 11 }, (_, i) => 'q' + i);
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-handoff-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  write(path.join(makeTrack(root), 'qa.json'), JSON.stringify(ids.map(id => ({
    id, question: 'What is exported by ledger.mjs?', semanticFacts: ['A ready flag.'], requireCitations: true,
  }))));
  vi.spyOn(offline, 'runTrackOffline').mockResolvedValue({ ...emptyProcess, exitCode: 0 });
  const create = worker.graderWorker;
  vi.spyOn(worker, 'graderWorker').mockImplementation((...args) => ({
    ...create(...args),
    runTaskAssertions: async ({ taskId }) => [{ taskId, id: 'ledger', passed: true, message: 'Ready.' }],
    runFaultInjection: async () => [],
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

async function delivery(withSibling = false) {
  const script = new ScriptedCodex();
  const calls: TurnOptions[] = [];
  const scenario = { failure: '', correct: true };
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    const stage = opts.outputSchemaPath?.endsWith('answer.schema.json') ? 'answer' :
      opts.outputSchemaPath?.endsWith('score.schema.json') ? 'judge' : undefined;
    if (!stage) return script.run(opts);
    calls.push(opts);
    if (scenario.failure.startsWith(stage)) {
      const timedOut = scenario.failure.endsWith('timeout');
      scenario.failure = '';
      return { ...result('private response'), ok: false, timedOut, errors: ['private diagnostic'] };
    }
    if (stage === 'answer') return result(JSON.stringify({ answers: ids.map(id => ({
      id, answer: scenario.correct ? 'A ready flag.' : 'An account.', citations: ['ledger.mjs:1'],
    })) }));
    return result(JSON.stringify({ scores: ids.map(id => ({
      id, passed: scenario.correct, matchedFacts: scenario.correct ? ['A ready flag.'] : [],
      missedFacts: scenario.correct ? [] : ['A ready flag.'], forbiddenHits: [], rationale: 'Checked.',
    })) }));
  } });
  if (withSibling) installFixtures(root, ['fixture-alpha']);
  const { runId } = studio.createRun({ ...runInput, reasoningEffort: 'persistent',
    arms: withSibling ? ['agent-default', 'fixture-alpha'] : runInput.arms });
  const run = await studio.executeRun(runId, { autoGrade: false });
  expect(run.status, run.error ?? '').toBe('completed');
  return { studio, runId, calls, scenario, script };
}

it('budgets repository inspection separately and records a genuine zero for wrong answers', async () => {
  const { studio, runId, calls, scenario } = await delivery();
  scenario.correct = false;
  const report = await studio.grade(runId, { runHandoffQa: true });
  expect(report.reasoningEffort).toBe('persistent');
  expect(calls[0].reasoningEffort).toBe('medium');
  expect(calls[0].timeoutSec).toBeGreaterThan(300);
  expect(calls[1].timeoutSec).toBe(180);
  expect(report.optionalChecks).toEqual({ rework: 'skipped', handoffQa: 'completed' });
  expect(report.arms['agent-default'].handoffQa).toMatchObject({ passed: 0, total: 11 });
  expect(report.arms['agent-default'].metrics?.handoffQaRate).toBe(0);
  expect(report.audit.status).toBe('PASS');
});

it.each(['answer-timeout', 'judge-timeout', 'answer-failed', 'judge-failed'])(
  'records %s as unavailable and allows a targeted retry on the same delivery', async failure => {
    const { studio, runId, calls, scenario, script } = await delivery();
    scenario.failure = failure;
    const originalCalls = script.calls.length;
    await studio.grade(runId, { runHandoffQa: true });
    const { report, state } = readVerdict(root, runId);
    const arm = report.arms['agent-default'];
    expect(calls).toHaveLength(failure.startsWith('answer') ? 1 : 2);
    expect(arm.handoffQa).toEqual({ unavailable: failure, passed: 0, total: 0, scores: [], citationValidityRate: null });
    expect(arm.metrics).not.toHaveProperty('handoffQaRate');
    expect(arm.cost.handoffUsage?.answer.totalTokens).toBe(4800);
    expect(arm.cost.handoffUsage?.judge.totalTokens).toBe(calls.length === 2 ? 4800 : 0);
    expect(JSON.stringify(report)).not.toMatch(/private response|private diagnostic/);
    expect(report.audit.status).toBe('FAIL');
    expect(report.audit.checks.find(c => c.id === 6)).toMatchObject({
      status: 'FAIL', notes: expect.arrayContaining(['agent-default: ' + failure]),
    });
    expect(report.optionalChecks).toMatchObject({ handoffQa: 'skipped', handoffQaUnavailable: true });
    expect(state.optionalChecks).toEqual(report.optionalChecks);
    if (failure === 'answer-timeout') {
      const archive = path.join(root, 'unavailable.tar.gz');
      exportBundle(root, runId, archive);
      expect((await verifyBundle(archive, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'seatbelt' })).status).toBe('VERIFIED');
      const preserved = await studio.grade(runId, { preserveHandoffQa: true });
      expect(preserved.optionalChecks).toEqual(report.optionalChecks);
      expect(preserved.audit.status).toBe('FAIL');
      expect(calls).toHaveLength(1);
    }
    const origin = 'http://127.0.0.1';
    vi.spyOn(service, 'ensureStudio').mockResolvedValue({
      origin, started: false, identity: service.studioIdentity(root, path.join(root, 'tracks')),
    });
    const request = vi.spyOn(service, 'longRequest').mockImplementation(async (_, init) =>
      Response.json(await studio.grade(runId, gradeRequest.parse(JSON.parse(init.body!)), init.signal)));
    await agentCommand(['grade', runId, '--run-handoff-qa'], undefined, root);
    expect(request).toHaveBeenCalledWith(origin + '/api/runs/' + runId + '/grade',
      expect.objectContaining({ body: JSON.stringify({ runHandoffQa: true }) }), 0);
    const retry = readVerdict(root, runId).report;
    expect(retry.arms['agent-default'].evaluatedHead).toBe(arm.evaluatedHead);
    expect(retry.arms['agent-default'].handoffQa).toMatchObject({ passed: 11, total: 11 });
    expect(retry.optionalChecks).toEqual({ handoffQa: 'completed', rework: 'skipped' });
    expect(retry.audit.status).toBe('PASS');
    expect(script.calls).toHaveLength(originalCalls);
  });

it('keeps a sibling score verifiable when only one answer times out', async () => {
  const { studio, runId, scenario } = await delivery(true);
  scenario.failure = 'answer-timeout';
  const report = await studio.grade(runId, { runHandoffQa: true });
  expect(report.optionalChecks.handoffQaUnavailable).toBe(true);
  expect(Object.values(report.arms).map(a => a.handoffQa.total).sort()).toEqual([0, 11]);
  const archive = path.join(root, 'mixed.tar.gz');
  exportBundle(root, runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', auditStatus: 'FAIL' });
}, 60_000);
