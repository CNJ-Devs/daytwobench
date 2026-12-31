import { restorePoint, verifiedPrefix } from '../src/engine/checkpoint.js';
import { validForgeRatios } from '../src/forge/audit.js';
import { canRetryRun } from '../src/core/run-progress.js';
import { installFixtures } from './fixture-workflows.js';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { parseTurnUsage } from '../src/core/types.js';
import { makeTrack, result, runInput, ScriptedCodex, write } from './bench-fixture.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { readVerdict } from '../src/core/bundle.js';
import { createStudioServer } from '../src/server/index.js';
import { estimateRun } from '../src/core/run-cost.js';
import { git } from '../src/core/git.js';
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-resilience-')); vi.spyOn(os, 'homedir').mockReturnValue(root); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

it('stops a single workflow over HTTP, grades its sibling, then resumes from its last receipt', async () => {
  makeTrack(root, 3); installFixtures(root, ['fixture-alpha']);
  let onceOnly = true;
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async options => {
    if (onceOnly && options.rawJsonlPath?.endsWith('agent-default/raw/task-02.jsonl')) {
      onceOnly = false;
      fs.writeFileSync(path.join(options.cwd, 'dirty.txt'), 'unmerged');
      await options.onUserInput!('Which format should we deliver?');
    }
    return fake.run(options);
  } });
  const state = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'], oracleEnabled: false, concurrency: 1 });
  const execution = studio.executeRun(state.runId);
  const load = () => studio.store.loadState(state.runId)!;
  const { server } = createStudioServer(root, { orchestrator: studio });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    await vi.waitFor(() => expect(load().arms['agent-default'].tasks[1].status).toBe('awaiting_human'), { timeout: 8000 });
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/runs/' + state.runId + '/arms/agent-default/cancel';
    const post = (origin?: string) => fetch(endpoint, { method: 'POST',
      headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: '{}' });
    expect((await post('https://example.invalid')).status).toBe(403);
    expect((await post()).status).toBe(200);
    const failed = await execution;
    expect(failed.hasVerdict, failed.error ?? '').toBe(true);
    const { report } = readVerdict(root, state.runId);
    expect(report.arms['agent-default']).toMatchObject({ exitReason: 'stopped_by_operator', horizonSurvived: 1 });
    expect(report.arms['fixture-alpha'].delivery.firstTryPassed).toBe(3);
    const first = failed.arms['agent-default'].tasks[0];
    const sibling = failed.arms['fixture-alpha'].finalHead;
    expect((await post()).status).toBe(409);
    const recovered = await studio.retryRun(state.runId, { armId: 'agent-default' });
    expect(recovered.status, recovered.error ?? '').toBe('completed');
    expect(recovered.resumedFrom?.at(-1)).toMatchObject({ taskId: first.taskId, postCommit: first.postCommit, full: false });
    expect(recovered.arms['agent-default'].tasks[0].postCommit).toBe(first.postCommit);
    expect(recovered.arms['fixture-alpha'].finalHead).toBe(sibling);
    expect(git(firstRepo(), ['branch', '--list'])).toBe('* main');
    expect(fs.existsSync(path.join(firstRepo(), 'dirty.txt'))).toBe(false);
    function firstRepo() { return load().arms['agent-default'].repoDir; }
  } finally { server.closeAllConnections(); server.close(); if (studio.isActive(state.runId)) studio.cancelRun(state.runId); await execution; }
}, 90_000);

it('counts per-workflow delivery budgets including routing and defers scoring until continuation', async () => {
  makeTrack(root, 3); installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun({ ...runInput, maxTotalTokens: 20000 });
  const end = await studio.executeRun(run.runId);
  expect(end).toMatchObject({ status: 'paused', hasVerdict: false });
  expect(end.arms['agent-default']).toMatchObject({ status: 'paused', pauseReason: 'budget_exceeded', horizonSurvived: 1 });
  const continued = await studio.resumeRun(run.runId, { maxTotalTokens: 100000 });
  expect(continued.status, continued.error ?? '').toBe('completed');
  expect(readVerdict(root, run.runId).report.arms['agent-default'].delivery).toMatchObject({ firstTryPassed: 3, totalTasks: 3 });
  const usd = estimateRun(end);
  expect(usd.estimatedUsd).toBeNull();
  end.pricing = { [end.config.model]: { inputPer1M: 10, cachedInputPer1M: 1, outputPer1M: 30 } };
  expect(estimateRun(end).estimatedUsd).toBeGreaterThan(0);
  expect(estimateRun(end).partial).toBe(true);
});

it('resets consecutive failures on success and across onboarding and task boundaries', async () => {
  makeTrack(root, 2); installFixtures(root, ['fixture-alpha']);
  const fake = new ScriptedCodex();
  let stop = false;
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async o => {
    const sequence: Record<string, number[]> = {
      'onboarding.jsonl': [1], 'task-01.jsonl': [1, 0, 1], 'task-02.jsonl': stop ? [1, 1] : [1],
    };
    const exits = sequence[path.basename(o.rawJsonlPath ?? '')] ?? [];
    for (const exit of exits) o.onEvent?.({ type: 'item.completed', item: { type: 'command_execution', exit_code: exit } });
    return fake.run(o);
  } });
  const run = () => studio.executeRun(studio.createRun({ ...runInput, maxConsecutiveFailures: 2 }).runId);
  expect((await run()).status).toBe('completed');
  stop = true;
  const end = await run();
  expect(end.arms['agent-default'].error).toMatch(/consecutive command/);
  expect(end.arms['agent-default'].tasks.map(t => t.status)).toEqual(['passed', 'failed']);
  expect(end.status).toBe('failed');
}, 15_000);

it('replays exactly one task from a verified Forge and Git checkpoint without exposing later answers', async () => {
  makeTrack(root, 3); installFixtures(root, ['fixture-alpha']);
  const fake = new ScriptedCodex();
  const studio = fake.studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId);
  const original = readVerdict(root, state.runId).report.verdictSha256;
  const { replayTask } = await import('../src/engine/replay.js');
  write(path.join(root, '.codex/auth.json'), '{}\n');
  const tasks = state.arms['agent-default'].tasks;
  let visited = false;
  const result = await replayTask(studio, state.runId, { arm: 'agent-default', task: 'task-02', model: 'gpt-6-luna', profile: 'busy-founder' }, {
    turnRunner: async o => {
      if (!o.blind) {
        visited = true;
        expect(fs.readFileSync(path.join(o.codexHome, '../.run.lock'), 'utf8')).toBe(String(process.pid));
        expect(git(o.cwd, ['rev-parse', 'HEAD'])).toBe(tasks[0].postCommit);
        expect(() => git(o.cwd, ['cat-file', '-e', tasks[2].postCommit!])).toThrow();
        expect(o.model).toBe('gpt-6-luna');
      }
      return fake.run(o);
    }
  });
  expect(visited).toBe(true);
  expect(fs.existsSync(path.join(root, result.output, '.run.lock'))).toBe(false);
  expect(result, result.error ?? '').toMatchObject({ valid: true, checkpoint: tasks[0].postCommit, prNumber: 2, isolated: true });
  const first = await replayTask(studio, state.runId, { arm: 'agent-default', task: 'task-01', workflow: 'fixture-alpha' }, { turnRunner: fake.run });
  expect(first, first.error ?? '').toMatchObject({ valid: true, armId: 'fixture-alpha',
    checkpoint: state.arms['agent-default'].onboarding.postCommit, prNumber: 1 });
  expect(studio.store.listRuns().map(r => r.runId)).toEqual([state.runId]);
  expect(readVerdict(root, state.runId).report.verdictSha256).toBe(original);
  expect(fs.readdirSync(path.join(root, 'debug-replays'))).toHaveLength(2);
  // Never synthesize an empty first-task board from an incomplete snapshot.
  const saved = structuredClone(state);
  delete saved.arms['agent-default'].onboarding.checkpointSha256;
  studio.store.saveState(saved);
  const count = fake.calls.length;
  try {
    await expect(replayTask(studio, state.runId, { arm: 'agent-default', task: 'task-01' }, {
      turnRunner: fake.run,
    })).rejects.toThrow(/checkpoint/i);
    expect(fake.calls).toHaveLength(count);
    expect(fs.readdirSync(path.join(root, 'debug-replays'))).toHaveLength(2);
  } finally { studio.store.saveState(state); }
  const file = path.join(path.dirname(state.arms['agent-default'].repoDir), 'checkpoints/forge-after-task-01.json');
  fs.writeFileSync(file, '{}');
  await expect(replayTask(studio, state.runId, { arm: 'agent-default', task: 'task-02' }, { turnRunner: fake.run })).rejects.toThrow(/checkpoint/i);
});

it('prunes only untracked build caches after dry-run, preserving all Git objects, receipts and verdicts', async () => {
  makeTrack(root); installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  const s = studio.createRun(runInput);
  const { pruneRun } = await import('../src/engine/prune.js');
  await expect(pruneRun(studio, s.runId, false)).rejects.toThrow(/terminal/);
  const end = await studio.executeRun(s.runId);
  const arm = end.arms['agent-default'], repo = arm.repoDir;
  const { hashFile } = await import('../src/core/hash.js');
  const files = [studio.store.statePath(s.runId), path.join(path.dirname(repo), 'forge/receipts/1.json'),
    path.join(studio.store.runDir(s.runId), 'verdict/results.json'), studio.store.eventsPath(s.runId)];
  const before = files.map(hashFile);
  const commits = git(repo, ['rev-list', '--all']);
  const { write } = await import('./bench-fixture.js');
  write(path.join(repo, '.git/info/exclude'), 'dist/\n');
  write(path.join(repo, ' dist/receipt.js'), 'not a build directory');
  write(path.join(repo, 'dist/receipt.js'), 'tracked');
  git(repo, ['add', '-f', 'dist/receipt.js']);
  write(path.join(repo, 'dist/index.js'), 'cache-data');
  write(path.join(repo, '.cache/bundle.tmp'), 'other-data');
  write(path.join(repo, 'unsaved.txt'), 'keep');
  fs.symlinkSync(path.join(repo, 'ledger.mjs'), path.join(repo, 'dist/linked'));
  const test = await pruneRun(studio, s.runId, true);
  expect(test).toMatchObject({ removableBytes: 20, files: 2, dryRun: true, reclaimedBytes: 0 });
  expect(fs.existsSync(path.join(repo, 'dist/index.js'))).toBe(true);
  expect((await pruneRun(studio, s.runId, false)).files).toBe(2);
  expect(fs.existsSync(path.join(repo, 'dist/index.js'))).toBe(false);
  expect(fs.readFileSync(path.join(repo, 'dist/receipt.js'), 'utf8')).toBe('tracked');
  expect(fs.existsSync(path.join(repo, ' dist/receipt.js'))).toBe(true);
  expect(fs.existsSync(path.join(repo, 'unsaved.txt'))).toBe(true);
  expect(fs.lstatSync(path.join(repo, 'dist/linked')).isSymbolicLink()).toBe(true);
  expect(files.map(hashFile)).toEqual(before);
  expect(git(repo, ['rev-list', '--all'])).toBe(commits);
  expect(readVerdict(root, s.runId).report.verdictSha256).toBeTruthy();
  const { openChannel } = await import('../src/core/worker-channel.js');
  const close = await openChannel(studio.store, s.runId, end.releaseId!, () => true);
  try { await expect(pruneRun(studio, s.runId, false)).rejects.toThrow(/live worker/); }
  finally { await close(); }
});

it('does not fabricate a protected-file violation when an operator stops an arm before it receives a slot', async () => {
  makeTrack(root); installFixtures(root, ['fixture-alpha']);
  const fake = new ScriptedCodex();
  let hold!: () => void;
  const wait = new Promise<void>(r => hold = r);
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async o => {
    if (o.prompt.startsWith('# Repository setup')) await wait;
    return fake.run(o);
  } });
  const run = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'], concurrency: 1 });
  const done = studio.executeRun(run.runId);
  await vi.waitFor(() => expect(studio.store.loadState(run.runId)?.arms['agent-default'].status).toBe('onboarding'));
  expect(studio.cancelArm(run.runId, 'fixture-alpha')).toBe(true);
  hold();
  const after = await done;
  expect(after.hasVerdict, after.error ?? '').toBe(true);
  const { report } = readVerdict(root, run.runId);
  const stops = studio.store.readEvents(run.runId, 0).filter(event =>
    event.type === 'arm.status' && event.armId === 'fixture-alpha');
  expect(stops).toHaveLength(1);
  expect(stops[0].payload).toMatchObject({ status: 'failed', exitReason: 'stopped_by_operator' });
  expect(report.arms['fixture-alpha']).toMatchObject({ exitReason: 'stopped_by_operator', horizonSurvived: 0, incompleteHorizon: true });
  expect(report.arms['fixture-alpha'].protectedViolations).toBeUndefined();
  expect(report.arms['fixture-alpha'].delivery.taskResults['task-01'].status).toBe('not_reached');
  expect(report.arms['agent-default'].delivery.firstTryPassed).toBe(1);
});

it('cancels a retry during setup before it can clear the failed attempt or start new work', async () => {
  makeTrack(root, 2);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (turn.rawJsonlPath?.endsWith('/task-02.jsonl')) throw new Error('Delivery failed.');
    return fake.run(turn);
  } });
  const state = studio.createRun(runInput);
  const failed = await studio.executeRun(state.runId);
  const arm = failed.arms['agent-default'];
  expect(arm.exitReason).toBe('task_failed');
  const calls = fake.calls.length;
  const retry = studio.retryRun(state.runId, { full: true });
  expect(studio.cancelRun(state.runId)).toBe(true);
  const cancelled = await retry;
  expect(cancelled.status).toBe('failed');
  expect(cancelled.hasVerdict).toBe(true);
  expect(cancelled.arms).toEqual(failed.arms);
  expect(cancelled.resumedFrom).toBeUndefined();
  expect(git(arm.repoDir, ['rev-parse', 'HEAD'])).toBe(arm.tasks[0].postCommit);
  expect(fake.calls.length).toBe(calls);
  expect(studio.isActive(state.runId)).toBe(false);
  const { canEvaluate } = await import('../src/grader/horizon.js');
  const { selectReports } = await import('../src/grader/aggregate.js');
  expect(canEvaluate(cancelled)).toBe(true);
  expect(selectReports(root, { runs: [state.runId] })).toHaveLength(1);
});

it.each([false, true])('does not run a model on immediate cancellation with skipGate=%s', async skipGate => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const studio = fake.studio(root);
  const state = studio.createRun({ ...runInput, skipGate });
  const work = studio.executeRun(state.runId);
  expect(studio.cancelRun(state.runId)).toBe(true);
  const stopped = await work;
  expect(stopped.status).toBe('cancelled');
  expect(stopped.gateStatus).toBe(skipGate ? 'SKIPPED' : null);
  expect(fake.calls).toHaveLength(0);
  expect(studio.isActive(state.runId)).toBe(false);
  if (skipGate) await expect(studio.checkRetryTools(state.runId)).resolves.toBeUndefined();
  else await expect(studio.checkRetryTools(state.runId)).rejects.toThrow(/gate/);
});

it.each([true, undefined])('resumes task one from onboarding after failure (explicit %s)', async fromCheckpoint => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  let first = true;
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (first && opts.rawJsonlPath?.endsWith('/raw/task-01.jsonl')) {
      first = false;
      throw new Error('Interrupted first task.');
    }
    return fake.run(opts);
  } });
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  expect(state.arms['agent-default'].onboarding.checkpointSha256).toBeTruthy();
  expect(state.status).toBe('failed');
  const done = await studio.retryRun(state.runId, { fromCheckpoint, autoGrade: false });
  expect(done.status, done.error ?? '').toBe('completed');
  expect(done.resumedFrom?.at(-1)).toMatchObject({ taskId: 'onboarding', full: false });
  expect(fake.calls.filter(c => c.prompt.startsWith('# Repository setup'))).toHaveLength(1);
});

it('stops blind retries at the persisted arm budget before another attempt', async () => {
  makeTrack(root);
  let requests = 0;
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (!turn.blind) return result('Ready.', undefined, 0);
    requests++;
    const usage = parseTurnUsage({ input_tokens: requests === 1 ? 1500 : 100 });
    return { ...result(requests === 1 ? '' : '{"intent":"completed","question":""}'), usage };
  } });
  const { runId } = studio.createRun({ ...runInput, maxTotalTokens: 1000, autoGrade: false });
  await studio.executeRun(runId);
  const saved = studio.store.loadState(runId)!;
  expect(requests).toBe(1);
  expect(saved.arms['agent-default']).toMatchObject({ status: 'paused', exitReason: 'budget_exceeded', onboarding: {
    status: 'pending', routerUsage: { totalTokens: 1500 },
  } });
  expect(estimateRun(saved).totalTokens).toBe(1500);
});

it('archives orphan receipts for draft numbers while keeping the merged prefix', async () => {
  makeTrack(root, 2);
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const arm = state.arms['agent-default'];
  const point = verifiedPrefix(arm, 1);
  const second = verifiedPrefix(arm, 2).forge.pullRequests[1];
  point.forge.pullRequests.push({ ...second, state: 'open', taskId: null, checks: [], headSha: null, baseSha: null,
    mergeCommitSha: null, mergedAt: null, body: 'Draft', linkedIssues: [], closingIssues: [] });
  point.forge.nextPrNumber++;
  const dir = path.join(path.dirname(arm.repoDir), 'forge/receipts');
  expect(fs.readdirSync(dir).sort()).toEqual(['1.json', '2.json']);
  restorePoint(arm, point);
  expect(fs.readdirSync(dir)).toEqual(['1.json']);
});

it('keeps historical attempt numbers without marking an untouched retry suffix attempted', async () => {
  makeTrack(root, 2);
  const fake = new ScriptedCodex();
  let stop = 'task-02';
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: opts => {
    if (opts.rawJsonlPath?.endsWith('/raw/' + stop + '.jsonl')) throw new Error('Stop delivery.');
    return fake.run(opts);
  } });
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  expect(state.arms['agent-default'].tasks[1].attempt).toBe(1);
  stop = 'task-01';
  const next = await studio.retryRun(state.runId, { full: true, autoGrade: true });
  expect(next.arms['agent-default'].tasks[1].attempt).toBe(1);
  const arm = readVerdict(root, state.runId).report.arms['agent-default'];
  expect(arm.delivery.taskResults['task-02']).toMatchObject({ status: 'not_reached', observation: { attempted: false } });
});

it.each(['onboarding', 'task-02'])('does not publish a passed step before persisting checkpoint %s', async stage => {
  makeTrack(root, 2);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = studio.createRun({ ...runInput, autoGrade: false });
  const rename = fs.renameSync;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(to).endsWith('/checkpoints/forge-after-' + stage + '.json')) {
      throw Object.assign(new Error('Checkpoint disk full.'), { code: 'ENOSPC' });
    }
    rename(from, to);
  });
  const failed = await studio.executeRun(runId);
  spy.mockRestore();
  const arm = failed.arms['agent-default'];
  expect(arm.error).toMatch(/disk full/);
  expect.soft((stage === 'onboarding' ? arm.onboarding : arm.tasks[1]).status).toBe('failed');
  const next = await studio.retryRun(runId, { fromCheckpoint: stage !== 'onboarding' });
  expect(next.status).toBe('completed');
  expect(next.resumedFrom?.at(-1)?.taskId).toBe(stage === 'onboarding' ? undefined : 'task-01');
});

it('requires complete coherent evidence and closure counts for a valid Forge audit', () => {
  const ratio = (passed: number, total = 2) => ({ passed, total, rate: passed / total });
  const valid = { valid: true, problems: [], issueCount: 2, openIssueCount: 1, prCount: 1, mergedPrs: 1,
    evaluatedCommits: 1, refs: ratio(1), evidence: ratio(1), autoClosed: ratio(1) };
  expect(validForgeRatios(valid, 2, 1)).toBe(true);
  expect(validForgeRatios({ ...valid, issueCount: 3, autoClosed: ratio(2, 3) }, 2, 1)).toBe(true);
  const two = { ...valid, openIssueCount: 0, prCount: 2, mergedPrs: 2, evaluatedCommits: 2, refs: ratio(2), evidence: ratio(2) };
  // Only an extra issue can be reopened and closed in both PRs.
  expect(validForgeRatios({ ...two, issueCount: 3, autoClosed: ratio(4, 4) }, 2, 2)).toBe(true);
  expect(validForgeRatios({ ...two, autoClosed: ratio(3, 3) }, 2, 2)).toBe(false);
  for (const change of [{ refs: ratio(0) }, { evidence: ratio(0) }, { autoClosed: ratio(0) },
    { autoClosed: ratio(99, 100) }, { prCount: 0 }, { openIssueCount: 2 }]) {
    expect.soft(validForgeRatios({ ...valid, ...change }, 2, 1)).toBe(false);
  }
});

it('labels rework transport and step events even when cancellation interrupts grading', async () => {
  makeTrack(root, 1, true);
  const fake = new ScriptedCodex('rework-wait');
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async opts => {
    if (opts.prompt.includes('# Rework Task')) opts.onEvent?.({ type: 'transport.backoff' });
    return fake.run(opts);
  } });
  const { runId } = await studio.executeRun(studio.createRun({ ...runInput, autoApproveEscalations: true }).runId);
  const emit = studio.store.emitEvent.bind(studio.store);
  const payloads: unknown[] = [];
  vi.spyOn(studio.store, 'emitEvent').mockImplementation((...args) => {
    const event = emit(...args);
    if (event.type === 'codex.event' || event.type === 'task.status') payloads.push(event.payload);
    if (event.type === 'oracle.qa') studio.cancelRun(runId);
    return event;
  });
  await expect(studio.grade(runId, { runRework: true, maxReworkRounds: 1 })).rejects.toThrow();
  expect(payloads.length).toBeGreaterThanOrEqual(3);
  for (const event of payloads) expect.soft(event).toMatchObject({ phase: 'rework' });
});

it('records an explicit gate skip before dispatch so early cancellation stays retryable', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  for (const skipGate of [false, true]) {
    const run = studio.createRun({ ...runInput, skipGate, autoGrade: false });
    run.status = 'cancelled';
    studio.store.saveState(run);
    expect(canRetryRun(studio.store.loadState(run.runId)!)).toBe(skipGate);
    if (skipGate) expect((await studio.retryRun(run.runId)).status).toBe('completed');
  }
});

it('does not reset consecutive command failures on a native decline', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async o => {
    if (o.rawJsonlPath?.endsWith('task-01.jsonl')) for (const status of ['failed', 'declined']) {
      o.onEvent?.({ type: 'item.completed', item: { type: 'command_execution', status } });
    }
    return fake.run(o);
  } });
  const end = await studio.executeRun(studio.createRun({ ...runInput, maxConsecutiveFailures: 2, autoGrade: false }).runId);
  expect(end.arms['agent-default'].error).toMatch(/consecutive command/);
});

it('cancels an isolated replay on SIGTERM and removes both foreground listeners', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const studio = fake.studio(root);
  const { runId } = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const { replayTask } = await import('../src/engine/replay.js');
  write(path.join(root, '.codex/auth.json'), '{}\n');
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const before = signals.map(signal => process.listeners(signal));
  const replay = await replayTask(studio, runId, { arm: 'agent-default', task: 'task-01' }, {
    turnRunner: async o => {
      for (const stop of process.listeners('SIGTERM')) if (!before[1].includes(stop)) stop('SIGTERM');
      return fake.run(o);
    },
  });
  expect(signals.map(signal => process.listeners(signal))).toEqual(before);
  expect(replay.status).toBe('cancelled');
});

it('requires an explicit full retry before discarding a prefix missing its digest', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex('blocked'), studio = fake.studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const arm = run.arms['agent-default'];
  expect(arm.onboarding.status).toBe('passed');
  delete arm.onboarding.checkpointSha256;
  studio.store.saveState(run);
  const marker = path.join(path.dirname(arm.repoDir), 'prior.txt');
  fs.writeFileSync(marker, 'retained');
  fake.scenario = 'complete';
  await expect(studio.retryRun(run.runId)).rejects.toThrow(/checkpoint/i);
  expect(fs.readFileSync(marker, 'utf8')).toBe('retained');
  expect((await studio.retryRun(run.runId, { full: true })).status).toBe('completed');
  expect(fs.existsSync(marker)).toBe(false);
}, 60000);

it('unloads a cancelled human wait without borrowing or releasing another arm slot', async () => {
  const { withArmSlots } = await import('../src/engine/task-runtime.js');
  const local = new AbortController(), released = Promise.withResolvers<void>(), busy = Promise.withResolvers<void>();
  let ended = false, third = false;
  const done = withArmSlots(['a', 'b', 'c'], 1, new AbortController().signal, async (id, suspend) => {
    if (id === 'a') {
      try { await suspend(() => busy.promise, local.signal); }
      catch (error) { expect(error).toBe(local.signal.reason); }
      finally { ended = true; }
    } else if (id === 'b') { busy.resolve(); await released.promise; }
    else third = true;
  });
  await busy.promise;
  await new Promise(resolve => setImmediate(resolve));
  local.abort();
  try {
    await vi.waitFor(() => expect(ended).toBe(true), { timeout: 500 });
    expect(third).toBe(false);
  } finally { released.resolve(); await done; }
  expect(third).toBe(true);
});

it('preserves the failure streak across an unknown command result', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async o => {
    if (o.rawJsonlPath?.endsWith('task-01.jsonl')) for (const status of ['failed', 'unknown', 'failed']) {
      o.onEvent?.({ type: 'item.completed', item: { type: 'command_execution', status } });
    }
    return fake.run(o);
  } });
  const end = await studio.executeRun(studio.createRun({ ...runInput, maxConsecutiveFailures: 2, autoGrade: false }).runId);
  expect(end.arms['agent-default'].error).toMatch(/consecutive command/);
});

it('verifies every retained checkpoint and requires full reset for incomplete passed onboarding', async () => {
  makeTrack(root, 3);
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const arm = state.arms['agent-default'];
  expect(verifiedPrefix(arm, 3).count).toBe(3);
  fs.appendFileSync(path.join(path.dirname(arm.repoDir), 'checkpoints/forge-after-task-01.json'), ' ');
  expect.soft(() => verifiedPrefix(arm, 3)).toThrow(/checkpoint/i);
  const { resumePoint } = await import('../src/engine/checkpoint.js');
  arm.tasks[0].status = 'failed';
  arm.onboarding.postCommit = null;
  delete arm.onboarding.checkpointSha256;
  expect(() => resumePoint(arm, {})).toThrow(/checkpoint/i);
  expect(resumePoint(arm, { full: true })).toBeNull();
}, 60000);

it('keeps a nonblocking native question inside the active arm slot', async () => {
  makeTrack(root);
  installFixtures(root, ['fixture-alpha']);
  const fake = new ScriptedCodex(), pending = Promise.withResolvers<void>(), release = Promise.withResolvers<string>();
  let sibling = false;
  const studio = new BenchOrchestrator(root, undefined, {
    human: async () => { pending.resolve(); return release.promise; },
    turnRunner: async o => {
      if (o.rawJsonlPath?.includes('/fixture-alpha/')) sibling = true;
      if (o.rawJsonlPath?.endsWith('agent-default/raw/task-01.jsonl'))
        await o.onUserInput!('Should I add a note?', undefined, false);
      return fake.run(o);
    },
  });
  const run = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'], oracleEnabled: false,
    autoGrade: false, concurrency: 1 });
  const execution = studio.executeRun(run.runId);
  try {
    await Promise.race([pending.promise, execution.then(() => { throw new Error('No question'); })]);
    await new Promise(resolve => setImmediate(resolve));
    expect(sibling).toBe(false);
  } finally { release.resolve('Yes'); await execution; }
  expect(sibling).toBe(true);
}, 60000);

it('withdraws a blocked slot request when the stage circuit trips', async () => {
  makeTrack(root);
  installFixtures(root, ['fixture-alpha']);
  const fake = new ScriptedCodex();
  const occupied = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let withdrew = false;
  const studio = new BenchOrchestrator(root, undefined, {
    human: async () => { await occupied.promise; return 'Yes'; },
    turnRunner: async o => {
      if (o.rawJsonlPath?.includes('/fixture-alpha/')) { occupied.resolve(); await release.promise; }
      if (o.rawJsonlPath?.endsWith('agent-default/raw/task-01.jsonl')) {
        const reply = o.onUserInput!('Wait here?', undefined, true);
        await occupied.promise;
        await new Promise(resolve => setImmediate(resolve));
        o.onEvent?.({ type: 'item.completed', item: { type: 'command_execution', status: 'failed' } });
        try { await reply; } catch { withdrew = true; }
        return result('Stopped.');
      }
      return fake.run(o);
    },
  });
  const run = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'], oracleEnabled: false,
    autoGrade: false, concurrency: 1, maxConsecutiveFailures: 1 });
  const execution = studio.executeRun(run.runId);
  try {
    await Promise.race([occupied.promise, execution.then(() => { throw new Error('No sibling'); })]);
    await vi.waitFor(() => expect(withdrew).toBe(true), { timeout: 1000 });
  } finally { release.resolve(); await execution; }
}, 60000);

it('preserves exec transport fallback across retries of the same turn', async () => {
  const { retryTurn, withBackoffPolicy } = await import('../src/core/backoff.js');
  const seen: (string | undefined)[] = [];
  const res = await withBackoffPolicy({ wait: async () => {} }, () => retryTurn(async opts => {
    seen.push(opts.transport);
    if (seen.length === 1) {
      opts.onEvent?.({ type: 'transport.fallback', transport: 'exec' });
      return { ...result('', 'thread-1'), ok: false, transportInterrupted: true };
    }
    return result('Done.', opts.resumeThreadId ?? 'thread-1');
  }, {
    codexHome: root, cwd: root, model: 'fake-model', sandbox: 'workspace-write',
    timeoutSec: 10, prompt: 'Work.', transport: 'app-server',
  }));
  expect(res.ok).toBe(true);
  expect(seen).toEqual(['app-server', 'exec']);
});

it('tolerates transient EPERM on exit group kill when group reaches ESRCH, but still cancels persistent EPERM', async () => {
  const { spawnManaged } = await import('../src/core/process.js');
  const realKill = process.kill.bind(process);
  const transient = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
    if (pid < 0 && signal === 'SIGKILL') throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    if (pid < 0 && signal === 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    return realKill(pid, signal as NodeJS.Signals);
  });
  try {
    const clean = await spawnManaged({ cmd: process.execPath, args: ['-e', 'process.exit(0)'], cwd: root });
    expect(clean.exitCode).toBe(0);
    expect(clean.cancelled).toBe(false);
    expect(clean.stderr).not.toContain('Unable to stop');
  } finally { transient.mockRestore(); }

  const stuck = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
    if (pid < 0 && (signal === 'SIGKILL' || signal === 0)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return realKill(pid, signal as NodeJS.Signals);
  });
  try {
    const failed = await spawnManaged({ cmd: process.execPath, args: ['-e', 'process.exit(0)'], cwd: root });
    expect(failed.cancelled).toBe(true);
    expect(failed.stderr).toContain('Unable to confirm managed process group cleanup.');
  } finally { stuck.mockRestore(); }
}, 15000);

it('does not falsely cancel clean commands with short-lived background descendants', async () => {
  const { spawnManaged } = await import('../src/core/process.js');
  for (let i = 0; i < 20; i++) {
    const res = await spawnManaged({ cmd: '/bin/sh', args: ['-c', '(true) & exit 0'], cwd: root });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.cancelled, res.stderr).toBe(false);
  }
}, 15000);
