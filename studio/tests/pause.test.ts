import fs from 'node:fs';
import http from 'node:http';
import { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { agentCommand } from '../src/agent-cli.js';
import { main } from '../src/cli.js';
import * as backoff from '../src/core/backoff.js';
import { readVerdict } from '../src/core/bundle.js';
import { git } from '../src/core/git.js';
import type { TurnOptions } from '../src/core/harness.js';
import * as offline from '../src/core/offline.js';
import * as processes from '../src/core/process.js';
import { armTokens, estimateRun } from '../src/core/run-cost.js';
import { isLiveRun, isTerminalRun, runProgress } from '../src/core/run-progress.js';
import * as service from '../src/core/studio-service.js';
import type { StudioEvent } from '../src/core/types.js';
import * as channel from '../src/core/worker-channel.js';
import { verifiedPrefix } from '../src/engine/checkpoint.js';
import { dispatch, recoverWorkspace } from '../src/engine/detached.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import * as runtime from '../src/engine/task-runtime.js';
import { readForge } from '../src/forge/forge-cli.mjs';
import * as grading from '../src/grader/runner.js';
import * as workers from '../src/grader/worker.js';
import { createStudioServer } from '../src/server/index.js';
import { makeTrack, result, runInput, ScriptedCodex, write } from './bench-fixture.js';
import { installFixtures } from './fixture-workflows.js';

const armId = 'agent-default', sibling = 'fixture-alpha';
const paidChecks = { ...runInput, handoffQaEnabled: true, reworkEnabled: true, maxReworkRounds: 1 };
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-pause-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  // Script the isolated check process only. Delivery still verifies the checkout, merges and writes host receipts.
  vi.spyOn(offline, 'runTrackOffline').mockResolvedValue({ ...processes.emptyProcess, exitCode: 0 });
  vi.spyOn(grading, 'gradeRun').mockRejectedValue(new Error('Unexpected automatic grading.'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}
function stage(turn: TurnOptions, id: string, task: string) {
  return turn.rawJsonlPath?.endsWith('/' + id + '/raw/' + task + '.jsonl');
}

it('finishes a requested task, releases its slot and resumes it under the live owner while a sibling works', async () => {
  makeTrack(root, 2);
  installFixtures(root, [sibling]);
  const fake = new ScriptedCodex(), hold = gate();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (stage(turn, armId, 'task-01')) {
      expect(studio.pauseArm(runId, armId)).toBe(true);
      expect(turn.abortSignal?.aborted).toBe(false);
    }
    if (stage(turn, sibling, 'task-01')) await hold.wait;
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...runInput, arms: [armId, sibling], concurrency: 2, autoGrade: false });
  const load = () => studio.store.loadState(runId)!;
  const work = studio.executeRun(runId);
  try {
    await vi.waitFor(() => expect(load().arms[armId].status).toBe('paused'), { timeout: 15000 });
    const paused = load(), arm = paused.arms[armId];
    expect(paused.status).toBe('running');
    expect(arm).toMatchObject({ pauseReason: 'operator', finishedAt: null });
    expect(arm.tasks.map(t => t.status)).toEqual(['passed', 'pending']);
    expect(paused.arms[sibling].tasks[0].status).toBe('running');
    const first = verifiedPrefix(arm, 1);
    const dir = path.dirname(arm.repoDir);
    const files = ['forge/receipts/1.json', 'checkpoints/forge-after-task-01.json', 'prompts/task-01.txt'];
    const before = files.map(file => fs.readFileSync(path.join(dir, file)));
    const commit = git(arm.repoDir, ['cat-file', 'commit', first.postCommit]);
    expect(fake.calls.some(t => stage(t, armId, 'task-02'))).toBe(false);
    await studio.resumeRun(runId, { armId });
    await expect(studio.resumeRun(runId, { armId })).rejects.toThrow(/paused/i);
    await vi.waitFor(() => expect(load().arms[armId].status).toBe('completed'), { timeout: 15000 });
    expect(load().arms[sibling].status).toBe('running');
    const next = fake.calls.filter(t => stage(t, armId, 'task-02'));
    expect(next).toHaveLength(1);
    expect(next[0].resumeThreadId).toBeNull();
    expect(next[0].prompt).not.toMatch(/paused|resumed|interruption|benchmark|real environment/i);
    const after = load().arms[armId];
    expect(after.tasks[0]).toEqual(arm.tasks[0]);
    expect(after.tasks[1].preCommit).toBe(first.postCommit);
    expect(files.map(file => fs.readFileSync(path.join(dir, file)))).toEqual(before);
    expect(git(arm.repoDir, ['cat-file', 'commit', first.postCommit])).toBe(commit);
    const board = readForge(path.join(dir, 'forge'));
    expect(board.pullRequests[0]).toEqual(first.forge.pullRequests[0]);
    expect(board.issues[0]).toEqual(first.forge.issues[0]);
    expect(verifiedPrefix(after, 2).postCommit).toBe(after.finalHead);
  } finally { hold.release(); await work; }
  expect(load().status).toBe('completed');
  expect(studio.isActive(runId)).toBe(false);
  expect(grading.gradeRun).not.toHaveBeenCalled();
});

it.each(['onboarding', 'task-01', 'task-02'])('drains a run at %s, including queued arms, without grading or duplicating work', async task => {
  makeTrack(root, 2);
  installFixtures(root, [sibling]);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (stage(turn, armId, task)) expect(studio.pauseRun(runId)).toBe(true);
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...paidChecks, arms: [armId, sibling], concurrency: 1 });
  const paused = await studio.executeRun(runId);
  expect(paused).toMatchObject({ status: 'paused', finishedAt: null, hasVerdict: false });
  expect(isTerminalRun(paused)).toBe(false);
  expect(isLiveRun(paused)).toBe(false);
  expect(studio.isActive(runId)).toBe(false);
  expect(fs.existsSync(path.join(studio.store.runDir(runId), '.run.lock'))).toBe(false);
  const count = ['onboarding', 'task-01', 'task-02'].indexOf(task);
  expect(verifiedPrefix(paused.arms[armId], count).taskId).toBe(task);
  expect(paused.arms[sibling]).toMatchObject({ status: 'paused', onboarding: { status: 'pending' } });
  expect(fs.existsSync(paused.arms[sibling].repoDir)).toBe(false);
  expect(grading.gradeRun).not.toHaveBeenCalled();
  expect(runProgress(paused, 'http://localhost', false).arms[0]).toMatchObject({ pauseReason: 'operator', passed: count });
  // A new owner must need no in-memory session to restore a saved run.
  const owner = fake.studio(root);
  const resumed = await owner.resumeRun(runId, { armId });
  expect(resumed.status).toBe('paused');
  expect(resumed.arms[armId].status).toBe('completed');
  expect(resumed.arms[sibling].status).toBe('paused');
  for (const step of ['onboarding', 'task-01', 'task-02']) {
    expect(fake.calls.filter(t => stage(t, armId, step))).toHaveLength(1);
  }
  expect(grading.gradeRun).not.toHaveBeenCalled();
});

it('honors a pause from the published task boundary and refuses a damaged prefix before touching the checkout', async () => {
  makeTrack(root, 2);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const { runId } = studio.createRun(paidChecks);
  studio.store.on('event', (e: StudioEvent) => {
    if (e.type === 'task.status' && e.taskId === 'task-01' && (e.payload as { status: string }).status === 'passed')
      studio.pauseArm(runId, armId);
  });
  const paused = await studio.executeRun(runId);
  expect(paused.status).toBe('paused');
  const arm = paused.arms[armId];
  const dir = path.dirname(arm.repoDir);
  const receipt = path.join(dir, 'forge/receipts/1.json');
  fs.chmodSync(receipt, 0o600);
  fs.writeFileSync(receipt, '{}');
  const before = fs.readFileSync(studio.store.statePath(runId));
  await expect(studio.resumeRun(runId)).rejects.toThrow(/checkpoint/i);
  expect(fs.readFileSync(studio.store.statePath(runId))).toEqual(before);
  expect(git(arm.repoDir, ['rev-parse', 'HEAD'])).toBe(arm.tasks[0].postCommit);
  expect(fake.calls.some(t => stage(t, armId, 'task-02'))).toBe(false);
  expect(grading.gradeRun).not.toHaveBeenCalled();
});

it('accepts a run pause at the first running notification before dispatching any work', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const { runId } = studio.createRun({ ...runInput, autoGrade: false });
  let accepted: boolean | undefined;
  studio.store.on('event', (e: StudioEvent) => {
    if (e.type === 'run.status' && (e.payload as { status: string }).status === 'running')
      accepted ??= studio.pauseRun(runId);
  });
  const paused = await studio.executeRun(runId);
  expect(accepted).toBe(true);
  expect(paused.status).toBe('paused');
  expect(fake.calls).toHaveLength(0);
  expect(fs.existsSync(paused.arms[armId].repoDir)).toBe(false);
  expect((await studio.resumeRun(runId)).status).toBe('completed');
});

it.each(['second move', 'state write'])('rolls back all interrupted setups after a failed %s and allows another resume', async failure => {
  makeTrack(root);
  installFixtures(root, [sibling]);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const { runId } = studio.createRun({ ...runInput, arms: [armId, sibling], maxTotalTokens: 1000, autoGrade: false });
  const paused = await studio.executeRun(runId);
  expect(Object.values(paused.arms).map(a => a.status)).toEqual(['paused', 'paused']);
  const dirs = [armId, sibling].map(id => path.dirname(paused.arms[id].repoDir));
  const original = dirs.map(dir => fs.statSync(dir).ino);
  const runDir = studio.store.runDir(runId);
  const before = fs.readdirSync(runDir).sort();
  const rename = fs.renameSync;
  const save = studio.store.saveState.bind(studio.store);
  const move = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (failure === 'second move' && from === dirs[1]) throw new Error('Simulated second move failure.');
    rename(from, to);
  });
  const persist = vi.spyOn(studio.store, 'saveState').mockImplementation(state => {
    if (failure === 'state write' && state.status === 'running') throw new Error('Simulated state write failure.');
    save(state);
  });
  const options = { maxTotalTokens: 50000 };
  try {
    const failed = await studio.resumeRun(runId, options);
    expect(failed).toMatchObject({ status: 'paused', error: expect.stringContaining('Simulated ' + failure) });
    expect(studio.store.loadState(runId)).toMatchObject({ arms: paused.arms, config: paused.config });
    expect(move.mock.calls.some(([from]) => from === dirs[0])).toBe(true);
    expect(dirs.map(dir => fs.statSync(dir).ino)).toEqual(original);
    expect(fs.readdirSync(runDir).sort()).toEqual(before);
    expect(fake.calls).toHaveLength(2);
  } finally { move.mockRestore(); persist.mockRestore(); }
  const done = await studio.resumeRun(runId, options);
  expect(done.status, done.error ?? '').toBe('completed');
  expect(done.resumedFrom).toHaveLength(2);
});

it('restores the dirty checkout, open ticket and logs if checkpoint resume cannot publish state', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  let fail = true;
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (fail && stage(turn, armId, 'task-01')) {
      write(path.join(turn.cwd, 'unfinished.txt'), 'draft');
      write(turn.rawJsonlPath!, 'partial transcript');
      fail = false;
      return { ...result(''), ok: false, errors: ['insufficient_quota'] };
    }
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...runInput, autoGrade: false });
  const paused = await studio.executeRun(runId);
  const repo = paused.arms[armId].repoDir;
  const files = ['repo/unfinished.txt', 'raw/task-01.jsonl', 'prompts/task-01.txt', 'forge/state/issues.json'];
  const snapshot = () => files.map(file => fs.readFileSync(path.join(path.dirname(repo), file), 'utf8'));
  const before = snapshot();
  const save = vi.spyOn(studio.store, 'saveState').mockImplementationOnce(() => { throw new Error('Could not save.'); });
  try {
    expect(await studio.resumeRun(runId)).toMatchObject({ status: 'paused', error: 'Could not save.' });
    expect(git(repo, ['branch', '--show-current'])).toBe('feat/task-01');
    expect(snapshot()).toEqual(before);
    expect(studio.store.loadState(runId)!.arms).toEqual(paused.arms);
  } finally { save.mockRestore(); }
  const done = await studio.resumeRun(runId);
  expect(done.status, done.error ?? '').toBe('completed');
  expect(fs.existsSync(path.join(repo, 'unfinished.txt'))).toBe(false);
  expect(verifiedPrefix(done.arms[armId], 1).postCommit).toBe(done.arms[armId].finalHead);
});

it('yields to a queued stop between tasks before opening the next issue', async () => {
  makeTrack(root, 2);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const { runId } = studio.createRun({ ...runInput, autoGrade: false });
  studio.store.on('event', (e: StudioEvent) => {
    if (e.type === 'task.status' && e.taskId === 'task-01' && (e.payload as { status: string }).status === 'passed')
      setImmediate(() => studio.pauseRun(runId));
  });
  const paused = await studio.executeRun(runId);
  expect(paused.status).toBe('paused');
  expect(paused.arms[armId].tasks[1]).toMatchObject({ status: 'pending', attempt: 0 });
  expect(readForge(path.join(path.dirname(paused.arms[armId].repoDir), 'forge')).issues).toHaveLength(1);
  expect(fake.calls.some(t => stage(t, armId, 'task-02'))).toBe(false);
});

it('queues a live continuation behind the occupied slot and waits for it before releasing ownership', async () => {
  makeTrack(root, 2);
  installFixtures(root, [sibling]);
  const fake = new ScriptedCodex(), other = gate(), last = gate();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (stage(turn, armId, 'task-01')) studio.pauseArm(runId, armId);
    if (stage(turn, sibling, 'onboarding')) await other.wait;
    if (stage(turn, armId, 'task-02')) await last.wait;
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...runInput, arms: [armId, sibling], concurrency: 1, autoGrade: false });
  const load = () => studio.store.loadState(runId)!;
  const work = studio.executeRun(runId);
  try {
    await vi.waitFor(() => expect(load().arms[sibling].status).toBe('onboarding'), { timeout: 10000 });
    await studio.resumeRun(runId, { armId });
    expect(load().arms[armId].status).toBe('pending');
    other.release();
    await vi.waitFor(() => expect(load().arms[armId].tasks[1].status).toBe('running'), { timeout: 15000 });
    expect(load().arms[sibling].status).toBe('completed');
    expect(studio.isActive(runId)).toBe(true);
  } finally { other.release(); last.release(); await work; }
  expect(load().status).toBe('completed');
  expect(studio.isActive(runId)).toBe(false);
  expect(fake.calls.filter(t => stage(t, armId, 'task-02'))).toHaveLength(1);
});

it.each(['cancel', 'cancel-arm', 'partial'])('keeps %s immediate even after a soft stop and never starts paid checks', async command => {
  makeTrack(root, 2);
  installFixtures(root, [sibling]);
  const fake = new ScriptedCodex();
  const aborted: boolean[] = [];
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (stage(turn, armId, 'task-01')) {
      studio.pauseArm(runId, armId);
      if (command === 'cancel') studio.cancelRun(runId);
      else {
        if (command === 'cancel-arm') studio.cancelArm(runId, sibling);
        studio.cancelArm(runId, armId);
      }
      aborted.push(turn.abortSignal!.aborted);
      throw turn.abortSignal!.reason;
    }
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...paidChecks, arms: [armId, sibling], concurrency: 1 });
  const end = await studio.executeRun(runId);
  expect(aborted).toEqual([true]);
  expect(end.status).toBe(command === 'cancel' ? 'cancelled' : 'failed');
  expect(end.arms[armId].exitReason).toBe('stopped_by_operator');
  expect(end.arms[sibling].status).toBe(command === 'partial' ? 'completed' : command === 'cancel' ? 'cancelled' : 'failed');
  expect(end.hasVerdict).toBe(false);
  expect(grading.gradeRun).not.toHaveBeenCalled();
});

it.each([true, false])('waits for an in-flight verification and only retains a passing checkpoint (passed=%s)', async passed => {
  makeTrack(root, 2);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const { runId } = studio.createRun(paidChecks);
  const accepted: boolean[] = [];
  vi.mocked(offline.runTrackOffline).mockImplementationOnce(async options => {
    accepted.push(studio.pauseRun(runId));
    expect(options.abortSignal?.aborted).toBe(false);
    return { ...processes.emptyProcess, exitCode: passed ? 0 : 1 };
  });
  const end = await studio.executeRun(runId);
  expect(accepted).toEqual([true]);
  expect(end.status).toBe(passed ? 'paused' : 'failed');
  const arm = end.arms[armId];
  expect(arm.pauseRequested).toBeUndefined();
  expect(arm.tasks[0].status).toBe(passed ? 'passed' : 'failed');
  expect(arm.tasks[1].attempt).toBe(0);
  if (passed) expect(verifiedPrefix(arm, 1).postCommit).toBe(arm.tasks[0].postCommit);
  else expect(arm.tasks[0].checkpointSha256).toBeUndefined();
  expect(grading.gradeRun).not.toHaveBeenCalled();
});

it('does not launch a grader when every arm stops after a partial delivery', async () => {
  makeTrack(root, 2);
  installFixtures(root, [sibling]);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    for (const id of [armId, sibling]) {
      if (stage(turn, id, 'task-02')) {
        studio.cancelArm(runId, id);
        turn.abortSignal!.throwIfAborted();
      }
    }
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...runInput, arms: [armId, sibling], concurrency: 2 });
  const end = await studio.executeRun(runId);
  expect(end).toMatchObject({ status: 'failed', hasVerdict: false });
  for (const arm of Object.values(end.arms)) {
    expect(arm).toMatchObject({ exitReason: 'stopped_by_operator', horizonSurvived: 1 });
    expect(verifiedPrefix(arm, 1).postCommit).toBe(arm.tasks[0].postCommit);
  }
  expect(grading.gradeRun).not.toHaveBeenCalled();
});

it('skips paid checks in both preflight and execution after a sibling stops', async () => {
  makeTrack(root, 2);
  installFixtures(root, [sibling]);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (stage(turn, armId, 'task-01')) {
      studio.cancelArm(runId, sibling);
      studio.pauseArm(runId, armId);
    }
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...paidChecks, arms: [armId, sibling], concurrency: 1 });
  const paused = await studio.executeRun(runId);
  expect(paused.status).toBe('paused');
  expect(paused.arms[sibling].exitReason).toBe('stopped_by_operator');
  expect(await studio.preflightResume(runId)).toEqual({ runQa: false });
  const end = await studio.resumeRun(runId);
  expect(end.arms[armId].status).toBe('completed');
  expect(end.arms[sibling]).toEqual(paused.arms[sibling]);
  expect(end.status).toBe('failed');
  expect(grading.gradeRun).not.toHaveBeenCalled();
});

it('lets hard cancellation interrupt a draining human wait and withdraws the question', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async turn => {
    if (stage(turn, armId, 'task-01')) await turn.onUserInput!('Which format should we deliver?');
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...paidChecks, oracleEnabled: false });
  const load = () => studio.store.loadState(runId)!;
  const work = studio.executeRun(runId);
  try {
    await vi.waitFor(() => expect(load().arms[armId].tasks[0].status).toBe('awaiting_human'), { timeout: 10000 });
    expect(studio.pauseRun(runId)).toBe(true);
    expect(load().arms[armId].tasks[0].pendingQuestion).toBeDefined();
    expect(studio.cancelArm(runId, armId)).toBe(true);
    const end = await work;
    expect(end.status).toBe('failed');
    expect(end.arms[armId]).toMatchObject({ status: 'failed', exitReason: 'stopped_by_operator' });
    expect(runProgress(end, 'http://localhost', false).pending).toEqual([]);
    expect(studio.isActive(runId)).toBe(false);
    expect(grading.gradeRun).not.toHaveBeenCalled();
  } finally { if (studio.isActive(runId)) studio.cancelRun(runId); await work; }
});

it.each([['insufficient_quota', 'quota_exhausted'], ['Rate limit exceeded', 'rate_limited']])(
  'restores the preceding merge and a clean session after %s', async (detail, reason) => {
    makeTrack(root, 2);
    const fake = new ScriptedCodex();
    let interruptedPrompt: string | undefined;
    const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
      if (stage(turn, armId, 'task-02') && !interruptedPrompt) {
        interruptedPrompt = turn.prompt;
        write(path.join(turn.cwd, 'scratch.txt'), 'unfinished');
        return { ...result('', 'expired-thread'), ok: false, errors: [detail] };
      }
      return fake.run(turn);
    } });
    const { runId } = studio.createRun({ ...runInput, autoGrade: false });
    const paused = await studio.executeRun(runId);
    expect(paused.status).toBe('paused');
    expect(paused.arms[armId]).toMatchObject({ status: 'paused', pauseReason: reason, horizonSurvived: 1 });
    const done = await studio.resumeRun(runId);
    expect(done.status, done.error ?? '').toBe('completed');
    const arm = done.arms[armId];
    expect(arm.tasks[0]).toEqual(paused.arms[armId].tasks[0]);
    expect(arm.tasks[1].attempt).toBe(2);
    expect(fs.existsSync(path.join(arm.repoDir, 'scratch.txt'))).toBe(false);
    const next = fake.calls.filter(t => stage(t, armId, 'task-02'));
    expect(next).toHaveLength(1);
    expect(next[0].resumeThreadId).toBeNull();
    expect(next[0].prompt).toBe(interruptedPrompt);
    expect(next[0].prompt).not.toMatch(/paused|resumed|interruption|benchmark|real environment|expired-thread/i);
    expect(readForge(path.join(path.dirname(arm.repoDir), 'forge')).issues).toHaveLength(2);
    expect(armTokens(arm)).toBe(38400);
  });

it.each([1000, 20000])('requires a higher cap after %i tokens and keeps interrupted usage in the continued budget', async cap => {
  makeTrack(root, 2);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const { runId } = studio.createRun({ ...runInput, maxTotalTokens: cap, autoGrade: false });
  const paused = await studio.executeRun(runId);
  expect(paused).toMatchObject({ status: 'paused', hasVerdict: false });
  const arm = paused.arms[armId];
  expect(arm).toMatchObject({ status: 'paused', exitReason: 'budget_exceeded', pauseReason: 'budget_exceeded' });
  const used = armTokens(arm);
  expect(used).toBeGreaterThanOrEqual(cap);
  for (const maxTotalTokens of [undefined, 0, cap, used]) {
    await expect(studio.resumeRun(runId, { maxTotalTokens })).rejects.toThrow();
  }
  expect(studio.store.loadState(runId)).toEqual(paused);
  const done = await studio.resumeRun(runId, { maxTotalTokens: 100000 });
  expect(done.status, done.error ?? '').toBe('completed');
  expect(done.config.maxTotalTokens).toBe(100000);
  expect(done.arms[armId].pauseReason).toBeUndefined();
  expect(estimateRun(done).totalTokens).toBe(33600 + (cap === 1000 ? 4800 : 9600));
  expect(grading.gradeRun).not.toHaveBeenCalled();
});

// Use the real HTTP handler and CLI discovery on a private in-memory connection.
function api(studio: BenchOrchestrator) {
  const { server } = createStudioServer(root, { orchestrator: studio });
  async function send(url: string, init: RequestInit = {}) {
    const req = new http.IncomingMessage(new Socket());
    const target = new URL(url, 'http://localhost');
    req.method = init.method ?? 'GET';
    req.url = target.pathname;
    req.headers = { host: target.host, ...Object.fromEntries(new Headers(init.headers)) };
    if (init.body) req.push(Buffer.from(String(init.body)));
    req.push(null);
    const res = new http.ServerResponse(req);
    const end = vi.spyOn(res, 'end');
    await server.listeners('request')[0].call(server, req, res);
    return new Response(end.mock.calls[0][0] as string, {
      status: res.statusCode, headers: { 'content-type': String(res.getHeader('content-type')) },
    });
  }
  vi.spyOn(global, 'fetch').mockImplementation((url, init) => send(String(url), init));
  vi.spyOn(service, 'longRequest').mockImplementation(send);
  return {
    cli: (...args: string[]) => agentCommand(args, process.stdin, root),
    post: (route: string, body: object = {}) => send('/api/runs/' + route,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  };
}

it('accepts a CLI arm pause and an HTTP resume on the original live owner only once', async () => {
  makeTrack(root, 2);
  installFixtures(root, [sibling]);
  const fake = new ScriptedCodex(), first = gate(), other = gate();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (stage(turn, armId, 'task-01')) await first.wait;
    if (stage(turn, sibling, 'task-01')) await other.wait;
    return fake.run(turn);
  } });
  const { cli, post } = api(studio);
  const { runId } = studio.createRun({ ...runInput, arms: [armId, sibling], concurrency: 2, autoGrade: false });
  const load = () => studio.store.loadState(runId)!;
  const work = studio.executeRun(runId);
  try {
    await vi.waitFor(() => expect(load().arms[armId].tasks[0].status).toBe('running'), { timeout: 10000 });
    expect((await post(runId + '/pause', { full: true })).status).toBe(400);
    expect(await cli('pause-arm', runId, armId)).toMatchObject({ ok: true, armId });
    expect(load().arms[armId].pauseRequested).toBe(true);
    first.release();
    await vi.waitFor(() => expect(load().arms[armId].status).toBe('paused'), { timeout: 10000 });
    expect((await post(runId + '/arms/' + armId + '/resume', { armId: sibling })).status).toBe(400);
    expect(await cli('resume-arm', runId, armId)).toMatchObject({ ok: true, armId });
    expect((await post(runId + '/resume', { armId })).status).toBe(409);
    await vi.waitFor(() => expect(load().arms[armId].status).toBe('completed'), { timeout: 10000 });
    expect(load().arms[sibling].status).toBe('running');
  } finally { first.release(); other.release(); await work; }
  expect(fake.calls.filter(t => stage(t, armId, 'task-02'))).toHaveLength(1);
});

it('reports a settled pause to watch and validates budget raises before dispatch', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const { cli, post } = api(studio);
  const { runId } = studio.createRun({ ...runInput, maxTotalTokens: 1000, autoGrade: false });
  await studio.executeRun(runId);
  const status = await cli('watch', runId, '--timeout', '5');
  expect(status).toMatchObject({ status: 'paused', pauseReason: 'budget_exceeded', terminal: false,
    arms: [{ pauseReason: 'budget_exceeded', usedTokens: 4800, maxTotalTokens: 1000 }] });
  expect((await post(runId + '/grade')).status).toBe(409);
  expect((await post(runId + '/resume', { maxTotalTokens: 1000 })).status).toBe(409);
  expect((await post(runId + '/resume', { maxTotalTokens: 5000, model: 'other' })).status).toBe(400);
  expect((await post(runId + '/resume', { maxTotalTokens: -1 })).status).toBe(400);
  expect(await cli('resume', runId, '--max-total-tokens', '50000')).toMatchObject({ ok: true, runId });
  await vi.waitFor(() => expect(studio.isActive(runId)).toBe(false), { timeout: 10000 });
  expect(studio.store.loadState(runId)).toMatchObject({ status: 'completed', config: { maxTotalTokens: 50000 } });
  expect((await post(runId + '/pause')).status).toBe(409);
  expect((await post(runId + '/resume')).status).toBe(409);
  expect(grading.gradeRun).not.toHaveBeenCalled();
});

it('routes CLI controls for a live worker to its existing owner and rejects malformed limits', async () => {
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const { cli, post } = api(studio);
  const state = studio.createRun({ ...runInput, maxTotalTokens: 5000 });
  state.status = 'running';
  studio.store.saveState(state);
  write(path.join(studio.store.runDir(state.runId), '.run.lock'), String(process.pid));
  const send = vi.spyOn(channel, 'contactWorker').mockResolvedValue(true);
  const launch = vi.spyOn(processes, 'launchDetached');
  const { runId } = state;
  for (const value of ['0', '10.5', '1e6', '9007199254740992']) {
    await expect(cli('resume', runId, '--max-total-tokens', value)).rejects.toThrow();
  }
  await expect(cli('pause', runId, '--max-total-tokens', '10000')).rejects.toThrow();
  expect((await post(runId + '/arms/unknown/pause')).status).toBe(404);
  expect(send).not.toHaveBeenCalled();
  expect(await cli('pause', runId)).toMatchObject({ ok: true, runId });
  expect(send).toHaveBeenCalledWith(studio.store, runId, 'pause');
  state.arms[armId].status = 'paused';
  state.arms[armId].pauseReason = 'operator';
  studio.store.saveState(state);
  expect(await cli('resume', runId, '--arm', armId, '--max-total-tokens', '10000')).toMatchObject({ ok: true, armId });
  expect(send).toHaveBeenCalledWith(studio.store, runId, 'resume_arm', armId, 10000);
  expect(await cli('resume', runId)).toMatchObject({ ok: true, runId });
  expect(send).toHaveBeenCalledWith(studio.store, runId, 'resume', undefined, undefined);
  send.mockResolvedValue(false);
  expect((await post(runId + '/resume')).status).toBe(409);
  expect(launch).not.toHaveBeenCalled();
});

it('reconciles an abandoned foreground run before choosing the HTTP resume path', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { post } = api(studio);
  const state = studio.createRun({ ...runInput, autoGrade: false });
  state.status = 'running';
  state.arms[armId].status = 'paused';
  state.arms[armId].pauseReason = 'operator';
  studio.store.saveState(state);
  const lock = path.join(studio.store.runDir(state.runId), '.run.lock');
  write(lock, '2147483646');
  const contact = vi.spyOn(channel, 'contactWorker');
  expect((await post(state.runId + '/resume')).status).toBe(202);
  expect(contact).not.toHaveBeenCalled();
  await vi.waitFor(() => {
    expect(studio.store.loadState(state.runId)?.status).toBe('completed');
    expect(fs.existsSync(lock)).toBe(false);
  }, { timeout: 10000 });
});

it('publishes foreground CLI controls under the owner lock and closes them on exit', async () => {
  makeTrack(root);
  const close = vi.fn(async () => {});
  const open = vi.spyOn(channel, 'openChannel').mockImplementation(async (store, id) => {
    expect(fs.existsSync(path.join(store.runDir(id), '.owner.lock'))).toBe(true);
    return close;
  });
  const prototype = BenchOrchestrator.prototype;
  const pause = vi.spyOn(prototype, 'pauseArm').mockReturnValue(true);
  const resume = vi.spyOn(prototype, 'resumeActive').mockReturnValue(true);
  const cancel = vi.spyOn(prototype, 'cancelRun').mockReturnValue(true);
  vi.spyOn(prototype, 'checkLaunchTools').mockResolvedValue(undefined);
  vi.spyOn(prototype, 'executeRun').mockImplementation(async runId => {
    const [store, id, , handle] = open.mock.calls[0];
    expect(runId).toBe(id);
    expect(handle('ping')).toBe(true);
    expect(handle('pause_arm', armId)).toBe(true);
    expect(pause).toHaveBeenCalledWith(id, armId);
    expect(handle('resume_arm', armId, 50000)).toBe(true);
    expect(resume).toHaveBeenCalledWith(id, { armId, maxTotalTokens: 50000 });
    expect(handle('cancel')).toBe(true);
    expect(cancel).toHaveBeenCalledWith(id);
    return store.loadState(id)!;
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await main(['run', runInput.trackId, '--data-dir', root, '--arms', armId, '--skip-gate', '--no-grade',
    '--handoff-qa', 'off', '--rework', 'off', '--sandbox', 'seatbelt']);
  expect(open).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it('preserves the pause and its reason when a sibling loses its worker', async () => {
  makeTrack(root);
  installFixtures(root, [sibling]);
  const studio = new ScriptedCodex().studio(root);
  const state = studio.createRun({ ...runInput, arms: [armId, sibling], autoGrade: false });
  state.status = 'running';
  state.arms[armId].status = 'paused';
  state.arms[armId].pauseReason = 'operator';
  studio.store.saveState(state);
  await recoverWorkspace(studio);
  const recovered = studio.store.loadState(state.runId)!;
  expect(recovered).toMatchObject({ status: 'paused', pauseReason: 'operator', finishedAt: null });
  expect(recovered.arms[armId]).toEqual(state.arms[armId]);
  expect(recovered.arms[sibling].status).toBe('failed');
  const done = await studio.resumeRun(state.runId);
  expect(done.arms[armId].status).toBe('completed');
  expect(done.arms[sibling]).toEqual(recovered.arms[sibling]);
});

it('retains explicit grading exclusions when a different owner continues a run', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const { runId } = studio.createRun({ ...paidChecks, maxTotalTokens: 1000 });
  const paused = await studio.executeRun(runId, { skipHandoffQa: true, skipRework: true });
  expect(paused.status).toBe('paused');
  expect(grading.gradeRun).not.toHaveBeenCalled();
  vi.mocked(grading.gradeRun).mockImplementationOnce(async opts => {
    const state = opts.store.loadState(runId)!;
    state.status = 'completed';
    opts.store.publishRunStatus(state);
    return {} as Awaited<ReturnType<typeof grading.gradeRun>>;
  });
  const done = await fake.studio(root).resumeRun(runId, { maxTotalTokens: 50000 });
  expect(done.status).toBe('completed');
  expect(grading.gradeRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    skipHandoffQa: true, skipRework: true,
  }), true);
});

it('refuses to discard an unexpected main commit when recovering from a provider error', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn =>
    stage(turn, armId, 'task-01') ? { ...result(''), ok: false, errors: ['Quota exhausted'] } : fake.run(turn) });
  const { runId } = studio.createRun({ ...runInput, autoGrade: false });
  const paused = await studio.executeRun(runId);
  expect(paused.status).toBe('paused');
  const repo = paused.arms[armId].repoDir;
  git(repo, ['switch', 'main']);
  git(repo, ['commit', '--allow-empty', '-m', 'Unexpected change']);
  const head = git(repo, ['rev-parse', 'main']);
  await expect(studio.resumeRun(runId)).rejects.toThrow(/checkpoint/i);
  expect(git(repo, ['rev-parse', 'main'])).toBe(head);
  expect(studio.store.loadState(runId)).toEqual(paused);
});

it('rejects pause during grading without interrupting or reentering the grader', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = studio.createRun(runInput);
  const { post } = api(studio);
  const hold = gate();
  vi.mocked(grading.gradeRun).mockImplementationOnce(async opts => {
    const state = studio.store.loadState(runId)!;
    state.status = 'grading';
    studio.store.publishRunStatus(state);
    await hold.wait;
    expect(opts.abortSignal?.aborted).toBe(false);
    state.status = 'completed';
    studio.store.publishRunStatus(state);
    return {} as Awaited<ReturnType<typeof grading.gradeRun>>;
  });
  const work = studio.executeRun(runId);
  try {
    await vi.waitFor(() => expect(studio.store.loadState(runId)?.status).toBe('grading'), { timeout: 10000 });
    for (const route of ['/pause', '/arms/' + armId + '/pause', '/resume']) {
      expect((await post(runId + route)).status).toBe(409);
    }
  } finally { hold.release(); await work; }
  expect(grading.gradeRun).toHaveBeenCalledTimes(1);
  expect(studio.isActive(runId)).toBe(false);
  expect(fs.existsSync(path.join(studio.store.runDir(runId), '.run.lock'))).toBe(false);
});

it.each(['agent', 'router', 'transient', 'quota'])('distinguishes HTTP throttling from terminal quota errors on the %s path', async mode => {
  makeTrack(root);
  const wrap = backoff.withBackoffPolicy;
  const waits: number[] = [];
  vi.spyOn(backoff, 'withBackoffPolicy').mockImplementation((policy, work) => wrap({
    ...policy, random: () => 0.5, wait: async ms => { waits.push(ms); },
  }, work));
  const fake = new ScriptedCodex();
  let attempts = 0, online = false;
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (!online && (mode === 'router' ? turn.blind : stage(turn, armId, 'onboarding'))) {
      attempts++;
      if (mode === 'transient') online = true;
      return { ...result(''), ok: false, status: 429, errors: mode === 'quota' ? ['insufficient_quota'] : [] };
    }
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...runInput, autoGrade: false });
  const state = await studio.executeRun(runId);
  if (mode === 'transient') {
    expect(waits).toEqual([5000]);
    expect(state.status).toBe('completed');
    return;
  }
  expect(state.status).toBe('paused');
  expect(state.arms[armId].pauseReason).toBe(mode === 'quota' ? 'quota_exhausted' : 'rate_limited');
  expect(attempts).toBe(mode === 'quota' ? 1 : 4);
  expect(waits).toEqual(mode === 'quota' ? [] : [5000, 15000, 45000]);
  online = true;
  const completed = await studio.resumeRun(runId);
  expect(completed.status).toBe('completed');
  expect(armTokens(completed.arms[armId])).toBe(19200 + (attempts + Number(mode === 'router')) * 4800);
});

it.each(['router', 'owner'])('preserves a blind %s quota signal through transport handling', async role => {
  makeTrack(root);
  const wrap = backoff.withBackoffPolicy;
  const wait = vi.fn(async () => {});
  vi.spyOn(backoff, 'withBackoffPolicy').mockImplementation((policy, work) => wrap({ ...policy, wait }, work));
  const fake = new ScriptedCodex('native');
  let attempts = 0;
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (turn.blind && turn.prompt.startsWith(role === 'router' ? 'You are a blind turn supervisor' : 'You are the product owner')) {
      attempts++;
      if (role === 'router') return { ...result(''), ok: false, status: 429, errors: ['insufficient_quota'] };
      turn.onInterruptedUsage?.(result('').usage);
      throw Object.assign(new Error('HTTP 429'), { code: 'insufficient_quota' });
    }
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...runInput, autoGrade: false });
  const state = await studio.executeRun(runId);
  expect(state).toMatchObject({ status: 'paused', pauseReason: 'quota_exhausted' });
  const arm = state.arms[armId];
  expect(arm.pauseReason).toBe('quota_exhausted');
  expect((role === 'router' ? arm.onboarding.routerUsage : arm.tasks[0].oracleUsage)?.totalTokens).toBe(4800);
  expect(attempts).toBe(1);
  expect(wait).not.toHaveBeenCalled();
});

it.each([
  ['rate_limit_error', 'rate_limited'],
  ['UsageLimitExceeded', 'quota_exhausted'],
  ['quota_exceeded', 'quota_exhausted'],
  ['Disk quota exceeded', undefined],
  ['Permission denied', undefined],
])('classifies provider errors without parking unrelated failures for %s', async (code, reason) => {
  makeTrack(root);
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async () => {
    throw Object.assign(new Error('Call failed.'), { code });
  } });
  const { runId } = studio.createRun({ ...runInput, autoGrade: false });
  const state = await studio.executeRun(runId);
  expect(state.status).toBe(reason ? 'paused' : 'failed');
  expect(state.pauseReason).toBe(reason);
  expect(state.arms[armId].pauseReason).toBe(reason);
});

it('raises the selected arm budget twice without raising a running sibling’s cap or dropping charges', async () => {
  makeTrack(root);
  installFixtures(root, [sibling]);
  const fake = new ScriptedCodex(), hold = gate();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (stage(turn, sibling, 'onboarding')) await hold.wait;
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...runInput, arms: [armId, sibling], maxTotalTokens: 1000, concurrency: 2, autoGrade: false });
  const state = () => studio.store.loadState(runId)!;
  const work = studio.executeRun(runId);
  try {
    await vi.waitFor(() => expect(state().arms[armId].status).toBe('paused'), { timeout: 10000 });
    const paused = state();
    const save = vi.spyOn(studio.store, 'saveState').mockImplementationOnce(() => { throw new Error('Could not save.'); });
    try {
      await expect(studio.resumeRun(runId, { armId, maxTotalTokens: 9000 })).rejects.toThrow('Could not save.');
      expect(state()).toEqual(paused);
    } finally { save.mockRestore(); }
    await studio.resumeRun(runId, { armId, maxTotalTokens: 9000 });
    await vi.waitFor(() => expect(state().arms[armId].status).toBe('paused'), { timeout: 10000 });
    expect(armTokens(state().arms[armId])).toBe(9600);
    await expect(studio.resumeRun(runId, { armId, maxTotalTokens: 9500 })).rejects.toThrow(/usage/);
    await studio.resumeRun(runId, { armId, maxTotalTokens: 30000 });
    await vi.waitFor(() => expect(state().arms[armId].status).toBe('completed'), { timeout: 10000 });
    expect(armTokens(state().arms[armId])).toBe(28800);
    expect(state().config.maxTotalTokens).toBe(1000);
  } finally { hold.release(); await work; }
  expect(state().arms[sibling]).toMatchObject({ status: 'paused', pauseReason: 'budget_exceeded' });
  expect(state().arms[armId].maxTotalTokens).toBe(30000);
  expect(state().resumedFrom).toHaveLength(2);
});

it('parks a second pause during checkpoint setup before launching a new ticket', async () => {
  makeTrack(root, 2);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
    if (stage(turn, armId, 'task-01')) studio.pauseRun(runId);
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...runInput, autoGrade: false });
  const first = await studio.executeRun(runId);
  const restore = runtime.restoreRuntime;
  const accepted: boolean[] = [];
  vi.spyOn(runtime, 'restoreRuntime').mockImplementationOnce(async (...args) => {
    accepted.push(studio.pauseArm(runId, armId));
    await restore(...args);
  });
  const again = await studio.resumeRun(runId);
  expect(accepted).toEqual([true]);
  expect(again.status).toBe('paused');
  expect(again.arms[armId].tasks).toEqual(first.arms[armId].tasks);
  expect(fake.calls.filter(turn => stage(turn, armId, 'task-02'))).toHaveLength(0);
  expect((await studio.resumeRun(runId)).status).toBe('completed');
  expect(fake.calls.filter(turn => stage(turn, armId, 'task-02'))).toHaveLength(1);
});

it('protects a paused suite member during recovery and dispatches its own continuation without consuming two slots', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = studio.createRun({ ...runInput, autoGrade: false, maxTotalTokens: 1000 });
  const paused = await studio.executeRun(runId);
  const suiteId = paused.suiteId = crypto.randomUUID();
  studio.store.saveState(paused);
  write(studio.store.suitePath(suiteId), JSON.stringify({ suiteId, parallel: 1, autoGrade: false, runIds: [runId] }));
  const dir = studio.store.runDir(runId);
  write(path.join(dir, '.run.lock'), '2147483646');
  await recoverWorkspace(studio, false);
  expect(studio.store.loadState(runId)).toEqual(paused);
  expect(fs.existsSync(path.join(dir, '.run.lock'))).toBe(false);
  const launch = vi.spyOn(processes, 'launchDetached').mockImplementation(() => { throw new Error('Captured worker'); });
  await expect(dispatch(studio, runId, 'resume', { maxTotalTokens: 50000 })).rejects.toThrow('Captured worker');
  const args = launch.mock.calls[0][1];
  expect(args[args.indexOf('--action') + 1]).toBe('resume');
  expect(JSON.parse(args[args.indexOf('--options') + 1])).toEqual({ maxTotalTokens: 50000 });
  expect(fs.existsSync(path.join(dir, '.launch.json'))).toBe(false);
  expect(studio.store.loadState(runId)).toEqual(paused);
});

it.each([1000, 20000])('publishes one audited verdict after raising a cap of %i, with no duplicate delivery', async cap => {
  makeTrack(root, 2);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const { runId } = studio.createRun({ ...runInput, maxTotalTokens: cap });
  const paused = await studio.executeRun(runId);
  expect(paused.status).toBe('paused');
  expect(grading.gradeRun).not.toHaveBeenCalled();
  vi.mocked(grading.gradeRun).mockRestore();
  const worker = workers.graderWorker;
  vi.spyOn(workers, 'graderWorker').mockImplementation((...args) => ({
    ...worker(...args),
    runTaskAssertions: async ({ taskId }) => [{ taskId, id: 'ledger', passed: true, message: 'Ready.' }],
    runFaultInjection: async () => [],
  }));
  const done = await studio.resumeRun(runId, { maxTotalTokens: 100000 });
  expect(done.status, done.error ?? '').toBe('completed');
  const { report } = readVerdict(root, runId);
  expect(report.audit.status).toBe('PASS');
  expect(report.arms[armId].forge).toMatchObject({ valid: true, mergedPrs: 2 });
  expect(report.arms[armId].delivery).toMatchObject({ firstTryPassed: 2, totalTasks: 2 });
  expect(report.provenance.resumedFrom).toMatchObject([cap === 1000 ? { armId, full: true } :
    { armId, taskId: 'task-01', postCommit: paused.arms[armId].tasks[0].postCommit }]);
  expect(fake.calls.filter(turn => stage(turn, armId, 'task-01'))).toHaveLength(1);
});
