import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { expect, it, vi, beforeEach, afterEach } from 'vitest';
import { workflowExample } from '../src/core/workflow-example.js';
import { makeTrack, runInput, ScriptedCodex, write } from './bench-fixture.js';
import { engineDigest } from '../src/core/release-info.js';
import { hashDir, hashFile } from '../src/core/hash.js';
import { RunStore } from '../src/core/store.js';
import { hasWorker, contactWorker, workerRecord, socketPath, openChannel } from '../src/core/worker-channel.js';
import { controlInstallation, listReleases, promote, releasePath, rollback, collectReleases } from '../src/core/releases.js';
import { diskCheck, preflightRun } from '../src/engine/preflight.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { workspace } from '../src/core/workspace.js';
import { verifiedPrefix } from '../src/engine/checkpoint.js';
import { gradeRun } from '../src/grader/runner.js';
import { dispatch, recoverWorker, recoverWorkspace } from '../src/engine/detached.js';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-detach-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
async function portNumber() {
  const netServer = net.createServer();
  netServer.listen(0, '127.0.0.1'); await once(netServer, 'listening');
  const { port } = netServer.address() as net.AddressInfo;
  await new Promise<void>(r => netServer.close(() => r()));
  return String(port);
}

it('performs bounded local checks without polling a provider or returning private paths', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  expect(diskCheck(root, 1000).warning).toBe('disk_low');
  expect(diskCheck(root, 5e9).warning).toBeNull();
  const result = await preflightRun(studio, runInput);
  expect(result.elapsedMs).toBeLessThan(1000);
  expect(result.findings).toContainEqual({ code: 'credentials_missing', detail: 'Codex' });
  expect(JSON.stringify(result)).not.toContain(root);
  write(path.join(root, '.codex/config.toml'), 'model_provider = "fixture"\n[model_providers.fixture]\nexperimental_bearer_token = "synthetic-value"\n');
  expect((await preflightRun(studio, runInput)).ready).toBe(true);
  expect((await preflightRun(studio, { ...runInput, arms: ['not-real'] })).ready).toBe(false);
  expect((await preflightRun(studio, runInput, true, -1)).findings[0])
    .toEqual({ code: 'preflight_timeout', detail: '-1 ms' });
  for (const name of ['.codex', '.CoDeX', '.CLAUDE', '.OpenCode', '.codex-home', '.GNUPG', 'credentials.json', '.Git', '.Aws', '.Ssh']) {
    expect(() => workspace(root, path.join(root, name, 'workspace'))).toThrow('non-personal');
  }
});

it.each([-60_000, 60_000])('keeps preflight within its own budget when the clock shifts by %i ms', async shift => {
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const adapters = studio.adapters();
  vi.useFakeTimers();
  try {
    vi.spyOn(studio, 'adapters').mockImplementation(() => {
      vi.advanceTimersByTime(73);
      vi.setSystemTime(Date.now() + shift);
      return adapters;
    });
    const result = await preflightRun(studio, runInput, false);
    // Both the initial catalog and its post-probe revision check count against this budget.
    expect(studio.adapters).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ ready: true, findings: [], elapsedMs: 146 });
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('authenticates short private sockets, rejects forgeries, and recovers only a confirmed dead worker', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const r = studio.createRun(runInput);
  const { runId: id } = r, { store } = studio;
  const receive = vi.fn(() => true);
  const close = await openChannel(store, id, r.releaseId!, receive);
  const m = workerRecord(store, id)!;
  try {
    expect(m.socketPath).toEqual(socketPath(root, id));
    expect(m.socketPath).toMatch(/^\/tmp\/d2b-[a-f0-9]{8}\/[a-f0-9]{16}\.sock$/);
    expect(Buffer.byteLength(m.socketPath)).toBeLessThan(80);
    expect(fs.statSync(path.dirname(m.socketPath)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(m.socketPath).mode & 0o777).toBe(0o600);
    const sock = net.createConnection(m.socketPath);
    sock.setEncoding('utf8');
    sock.write(JSON.stringify({ op: 'cancel', token: 'a'.repeat(64) }) + '\n');
    expect((await once(sock, 'data'))[0]).toBe('no\n');
    expect(receive).not.toHaveBeenCalled();
    expect(await contactWorker(store, id, 'cancel_arm', 'agent-default')).toBe(true);
    expect(receive).toHaveBeenCalledWith('cancel_arm', 'agent-default');
    expect(await contactWorker(store, id, 'pause')).toBe(true);
    expect(await contactWorker(store, id, 'pause_arm', 'agent-default')).toBe(true);
    expect(receive).toHaveBeenCalledWith('pause_arm', 'agent-default');
    expect(await contactWorker(store, id, 'resume', undefined, 90000)).toBe(true);
    expect(receive).toHaveBeenCalledWith('resume', undefined, 90000);
    expect(await contactWorker(store, id, 'resume_arm', 'agent-default', 120000)).toBe(true);
    expect(receive).toHaveBeenCalledWith('resume_arm', 'agent-default', 120000);
    receive.mockClear();
    expect(await contactWorker(store, id, 'pause_arm')).toBe(false);
    expect(await contactWorker(store, id, 'pause', undefined, 10)).toBe(false);
    expect(await contactWorker(store, id, 'resume', 'agent-default')).toBe(false);
    expect(await contactWorker(store, id, 'resume_arm', 'agent-default', 0)).toBe(false);
    expect(receive).not.toHaveBeenCalled();
    expect(await recoverWorker(studio, id)).toBe(true);
  } finally { await close(); }
  expect(await contactWorker(store, id)).toBe(false);
  write(path.join(store.runDir(id), 'worker.json'), JSON.stringify({ ...m, pid: 2147483646 }));
  write(path.join(r.codexHomeDir, 'config.toml'), 'model_provider = "transient"\n');
  expect(await recoverWorker(studio, id)).toBe(false);
  expect(store.loadState(id)?.status).toBe('failed');
  expect(fs.readFileSync(path.join(r.codexHomeDir, 'config.toml'), 'utf8')).not.toContain('transient');
  expect(workerRecord(store, id)).toBeUndefined();
});

async function abandonedWorker(studio: BenchOrchestrator, id: string) {
  const { store } = studio;
  const close = await openChannel(store, id, store.loadState(id)!.releaseId!, () => true);
  const worker = workerRecord(store, id);
  await close();
  write(path.join(store.runDir(id), 'worker.json'), JSON.stringify({ ...worker, pid: 2147483646 }));
}

it('drains a cancelled run after the worker dies before clearing its question', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun(runInput);
  run.status = 'cancelled';
  run.gateStatus = 'SKIPPED';
  const arm = run.arms['agent-default'];
  arm.status = 'running';
  arm.tasks[0].status = 'awaiting_human';
  arm.tasks[0].pendingQuestion = { id: crypto.randomUUID(), question: 'How?', source: 'router', timestamp: new Date().toISOString() };
  studio.store.saveState(run);
  await abandonedWorker(studio, run.runId);
  await recoverWorkspace(studio);
  const saved = studio.store.loadState(run.runId)!;
  expect(saved.status).toBe('cancelled');
  expect(saved.arms['agent-default']).toMatchObject({ status: 'cancelled', tasks: [{ status: 'cancelled' }] });
  expect(saved.arms['agent-default'].tasks[0].pendingQuestion).toBeUndefined();
  expect((await studio.retryRun(run.runId)).status).toBe('completed');
});

it.each([true, false])('reconciles a published grade before status publication (previous verdict: %s)', async hasVerdict => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const dir = studio.store.runDir(run.runId);
  const report = JSON.parse(fs.readFileSync(path.join(dir, 'verdict/results.json'), 'utf8'));
  run.status = 'grading';
  run.optionalChecks = { rework: 'pending', handoffQa: 'pending' };
  run.hasVerdict = hasVerdict;
  run.verdictSha256 = hasVerdict ? '0'.repeat(64) : undefined;
  studio.store.saveState(run);
  write(path.join(dir, '.grading.lock'), '2147483646');
  await recoverWorkspace(studio);
  expect(studio.store.loadState(run.runId)).toMatchObject({
    status: 'completed', hasVerdict: true, verdictSha256: report.verdictSha256, optionalChecks: report.optionalChecks,
  });
});

it('publishes reset state before removing a full retry checkout', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  expect(run.hasVerdict).toBe(true);
  const arm = run.arms['agent-default'];
  arm.status = run.status = 'failed';
  studio.store.saveState(run);
  const remove = fs.rmSync;
  let snapshot: ReturnType<RunStore['loadState']> = null;
  vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    remove(file, options);
    if (file === path.dirname(arm.repoDir)) {
      snapshot = studio.store.loadState(run.runId);
      throw new Error('Interrupted after removal');
    }
  });
  await studio.retryRun(run.runId, { full: true });
  expect(snapshot).toMatchObject({ status: 'running', hasVerdict: false, arms: { 'agent-default': { status: 'pending' } } });
  if (!snapshot) throw new Error('Missing reset snapshot.');
  // Resume from the exact crash window, before execute() could handle the exception.
  studio.store.saveState(snapshot);
  write(path.join(studio.store.runDir(run.runId), '.run.lock'), '2147483646');
  await recoverWorkspace(studio);
  expect(studio.store.loadState(run.runId)).toMatchObject({ status: 'failed', hasVerdict: false });
});

it('seals abandoned debug replay credentials while respecting live replay owners', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun(runInput);
  const replays = new RunStore(path.join(root, 'debug-replays'));
  const auth = path.join(root, '.codex/auth.json');
  write(auth, '{}');
  for (const pid of [process.pid, 2147483646]) {
    const runId = 'debug-' + crypto.randomUUID();
    const dir = replays.runDir(runId);
    const home = path.join(dir, '.codex-home');
    write(path.join(dir, '.run.lock'), String(pid));
    write(path.join(home, 'config.toml'), 'model_provider = "transient"');
    fs.symlinkSync(auth, path.join(home, 'auth.json'));
    replays.saveState({ ...run, runId, status: 'running', codexHomeDir: home });
    await recoverWorkspace(studio);
    const active = pid === process.pid;
    expect(fs.existsSync(path.join(dir, '.run.lock'))).toBe(active);
    expect(fs.existsSync(path.join(home, 'auth.json'))).toBe(active);
    expect(fs.readFileSync(path.join(home, 'config.toml'), 'utf8').includes('transient')).toBe(active);
    expect(fs.readFileSync(auth, 'utf8')).toBe('{}');
  }
});

it('publishes a foreground owner during delivery and removes it on completion', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const script = new ScriptedCodex();
  const owners: string[] = [];
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (!opts.outputSchemaPath) owners.push(fs.existsSync(lock) ? fs.readFileSync(lock, 'utf8') : '');
    return script.run(opts);
  } });
  const state = studio.createRun(runInput);
  const lock = path.join(studio.store.runDir(state.runId), '.run.lock');
  expect((await studio.executeRun(state.runId)).status).toBe('completed');
  expect(owners).toEqual([String(process.pid), String(process.pid)]);
  expect(fs.existsSync(lock)).toBe(false);
});

it.each(['running', 'gating'] as const)('recovers a dead foreground owner in %s without stealing a live one', async status => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun(runInput);
  run.status = status;
  run.gateStatus = 'SKIPPED';
  studio.store.saveState(run);
  const lock = path.join(studio.store.runDir(run.runId), '.run.lock');
  const config = path.join(run.codexHomeDir, 'config.toml');
  write(config, 'model_provider = "transient"');
  write(lock, String(process.pid));
  await recoverWorkspace(studio);
  expect(studio.store.loadState(run.runId)?.status).toBe(status);
  expect(fs.readFileSync(config, 'utf8')).toContain('transient');
  write(lock, '2147483646');
  await recoverWorkspace(studio);
  expect(studio.store.loadState(run.runId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/interrupt/i) });
  expect(fs.readFileSync(config, 'utf8')).not.toContain('transient');
  expect(fs.existsSync(lock)).toBe(false);
  expect((await studio.retryRun(run.runId, { full: true })).status).toBe('completed');
});

it('excludes a concurrent retry and a second grader while a manual grade owns the run', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  state.status = 'grading';
  studio.store.saveState(state);
  const lock = path.join(studio.store.runDir(state.runId), '.grading.lock');
  write(lock, String(process.pid));
  await expect.soft(dispatch(studio, state.runId, 'retry')).rejects.toThrow('The run is already active.');
  await expect.soft(studio.grade(state.runId)).rejects.toThrow('Grading is already active.');
  expect(fs.readFileSync(lock, 'utf8')).toBe(String(process.pid));
});

it('cleans a stale grading lock and seals abandoned sessions before a standalone grade', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const { store, tracksRoot } = studio;
  const dir = store.runDir(state.runId);
  const lock = path.join(dir, '.grading.lock');
  const grade = path.join(dir, 'd2b-grade-stale');
  const config = path.join(grade, 'session-1/.codex-home/config.toml');
  write(lock, '2147483646');
  write(config, 'model_provider = "transient"');
  const fd = fs.openSync(config, 'r');
  try {
    const report = await gradeRun({ studioRoot: root, tracksRoot, store, runId: state.runId });
    expect(report.arms['agent-default'].delivery.firstTryPassed).toBe(1);
    expect(fs.readFileSync(fd, 'utf8')).not.toContain('transient');
  } finally { fs.closeSync(fd); }
  expect([lock, grade].filter(f => fs.existsSync(f))).toEqual([]);
});

it('restores the latest valid verdict after an interrupted replacement and clears a missing verdict flag', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const dir = studio.store.runDir(run.runId);
  const history = path.join(dir, 'verdict-history');
  const verdict = path.join(dir, 'verdict');
  const current = path.join(verdict, 'results.json');
  const bytes = fs.readFileSync(current);
  fs.mkdirSync(history);
  fs.renameSync(verdict, path.join(history, crypto.randomUUID()));
  write(path.join(history, crypto.randomUUID(), 'results.json'), '{}');
  run.status = 'grading';
  studio.store.saveState(run);
  write(path.join(dir, '.grading.lock'), '2147483646');
  await recoverWorkspace(studio);
  expect(studio.store.loadState(run.runId)).toMatchObject({ status: 'completed', hasVerdict: true });
  expect(fs.readFileSync(current)).toEqual(bytes);
  fs.renameSync(verdict, path.join(history, crypto.randomUUID()));
  write(path.join(verdict, 'partial'), 'incomplete');
  await recoverWorkspace(studio);
  expect(fs.readFileSync(current)).toEqual(bytes);
  fs.rmSync(verdict, { recursive: true });
  await recoverWorkspace(studio);
  expect(studio.store.loadState(run.runId)?.hasVerdict).toBe(false);
});

it('recovers interrupted in-process grading without discarding a published verdict', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const dir = studio.store.runDir(run.runId);
  const verdict = path.join(dir, 'verdict/results.json');
  const bytes = fs.readFileSync(verdict);
  const grade = path.join(dir, 'd2b-grade-fixture');
  const lock = path.join(dir, '.grading.lock');
  const config = path.join(grade, 'session-a/.codex-home/config.toml');
  run.status = 'grading';
  studio.store.saveState(run);
  write(lock, '');
  write(config, 'model_provider = "transient"');
  write(path.join(run.codexHomeDir, 'config.toml'), 'model_provider = "transient"');
  const fd = fs.openSync(config, 'r');
  try {
    await recoverWorkspace(studio);
    expect.soft(fs.readFileSync(fd, 'utf8')).not.toContain('transient');
  } finally { fs.closeSync(fd); }
  expect.soft(fs.readFileSync(path.join(run.codexHomeDir, 'config.toml'), 'utf8')).not.toContain('transient');
  expect.soft(studio.store.loadState(run.runId)).toMatchObject({ status: 'completed', hasVerdict: true });
  expect.soft([lock, grade].filter(f => fs.existsSync(f))).toEqual([]);
  expect(fs.readFileSync(verdict)).toEqual(bytes);
  expect((await studio.grade(run.runId)).arms['agent-default'].delivery.firstTryPassed).toBe(1);
  write(lock, '');
  await recoverWorkspace(studio, false);
  expect(fs.existsSync(lock)).toBe(false);
});

it('fails an unfinished in-process grade and leaves live grading alone', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const state = studio.createRun(runInput);
  state.status = 'grading';
  studio.store.saveState(state);
  const active = vi.spyOn(studio, 'isActive').mockReturnValue(true);
  await recoverWorkspace(studio, false);
  expect(studio.store.loadState(state.runId)?.status).toBe('grading');
  active.mockRestore();
  const lock = path.join(studio.store.runDir(state.runId), '.grading.lock');
  write(lock, String(process.pid));
  await recoverWorkspace(studio, false);
  expect(fs.readFileSync(lock, 'utf8')).toBe(String(process.pid));
  expect(studio.store.loadState(state.runId)?.status).toBe('grading');
  write(lock, '2147483646');
  await recoverWorkspace(studio, false);
  expect(fs.existsSync(lock)).toBe(false);
  expect(studio.store.loadState(state.runId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/grad/i) });
});

it.each([true, false])('clears a dead rework question and restores only a verified checkpoint (valid: %s)', async valid => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root, 1, true);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const task = run.arms['agent-default'].tasks[0];
  run.status = 'grading';
  task.status = 'awaiting_human';
  task.pendingQuestion = { id: crypto.randomUUID(), question: 'How?', source: 'router', timestamp: new Date().toISOString() };
  if (!valid) task.checkpointSha256 = '0'.repeat(64);
  studio.store.saveState(run);
  await abandonedWorker(studio, run.runId);
  expect(await recoverWorker(studio, run.runId)).toBe(false);
  const arm = studio.store.loadState(run.runId)!.arms['agent-default'];
  expect.soft(arm.tasks[0].pendingQuestion).toBeUndefined();
  expect.soft(arm.tasks[0].status).toBe('passed');
  if (!valid) {
    expect(arm).toMatchObject({ status: 'failed', reworkIntegrityFailure: true });
    expect(() => verifiedPrefix(arm, 1)).toThrow(/checkpoint/i);
    await expect(studio.grade(run.runId, { runRework: true, maxReworkRounds: 1 })).rejects.toMatchObject({ status: 409 });
    return;
  }
  expect(verifiedPrefix(arm, 1).postCommit).toBe(task.postCommit);
  const report = await studio.grade(run.runId, { runRework: true, maxReworkRounds: 1 });
  expect(report.arms['agent-default'].rework.roundsExecuted).toBe(1);
});

it('retires the dead owner even when an abandoned session cannot be sealed', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const state = studio.createRun(runInput);
  const dir = studio.store.runDir(state.runId);
  state.status = 'grading';
  studio.store.saveState(state);
  await abandonedWorker(studio, state.runId);
  const home = path.join(dir, 'd2b-grade-stale/session-a/.codex-home');
  const outside = path.join(root, 'outside');
  write(outside, 'unchanged');
  fs.mkdirSync(home, { recursive: true });
  fs.symlinkSync(outside, path.join(home, 'config.toml'));
  write(path.join(dir, '.grading.lock'), '');
  await expect(recoverWorker(studio, state.runId)).rejects.toThrow();
  expect(fs.readFileSync(outside, 'utf8')).toBe('unchanged');
  expect(fs.existsSync(home)).toBe(false);
  expect(fs.existsSync(path.join(dir, '.grading.lock'))).toBe(false);
  expect.soft(studio.store.loadState(state.runId)?.status).toBe('failed');
  expect(workerRecord(studio.store, state.runId)).toBeUndefined();
});

it('seals abandoned rework sessions and removes the dead grading lock before grading again', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const dir = studio.store.runDir(run.runId);
  const lock = path.join(dir, '.grading.lock');
  const grade = path.join(dir, 'd2b-grade-fixture');
  const config = path.join(grade, 'session-a/.codex-home/config.toml');
  const outside = path.join(root, 'unrelated');
  write(lock, '');
  write(config, 'model_provider = "transient"\n');
  write(path.join(outside, '.codex-home/config.toml'), 'untouched');
  fs.symlinkSync(outside, path.join(grade, 'session-link'));
  const close = await openChannel(studio.store, run.runId, run.releaseId!, () => true);
  const worker = workerRecord(studio.store, run.runId);
  try {
    expect(await recoverWorker(studio, run.runId)).toBe(true);
    expect(fs.existsSync(lock) && fs.existsSync(config)).toBe(true);
  } finally { await close(); }
  write(path.join(dir, 'worker.json'), JSON.stringify({ ...worker, pid: 2147483646 }));
  const fd = fs.openSync(config, 'r');
  try {
    expect(await recoverWorker(studio, run.runId)).toBe(false);
    expect.soft(fs.readFileSync(fd, 'utf8')).not.toContain('transient');
  } finally { fs.closeSync(fd); }
  expect.soft(fs.existsSync(lock)).toBe(false);
  expect.soft(fs.existsSync(grade)).toBe(false);
  expect(fs.readFileSync(path.join(outside, '.codex-home/config.toml'), 'utf8')).toBe('untouched');
  expect((await studio.grade(run.runId)).arms['agent-default'].delivery.firstTryPassed).toBe(1);
});

it.each([true, false])('verifies archived release bytes without modifying their catalog or the installed engine (legacy: %s)', async legacy => {
  const current = await promote(root);
  const original = releasePath(root, current.releaseId);
  const stage = path.join(root, 'old');
  fs.cpSync(original, stage, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  const put = (name: string, text: string) => {
    const file = path.join(stage, name);
    if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
    write(file, text);
  };
  put('package.json', JSON.stringify({ version: '0.0.1', type: 'module' }));
  put('dist/fixture.js', 'export const enabled = true;');
  put('data/old/guide.txt', 'Archived package');
  // Older builds stored the registry in the snapshot but excluded it from the engine digest.
  const registry = path.join(stage, 'official-registry.json');
  const registrySha256 = legacy ? undefined : hashFile(registry);
  if (legacy) fs.renameSync(registry, registry + '.saved');
  const digest = engineDigest(stage);
  if (legacy) fs.renameSync(registry + '.saved', registry);
  expect(digest).not.toBe(engineDigest(original));
  const id = 'v0.0.1-' + digest.slice(0, 16);
  put('release.json', JSON.stringify({ releaseId: id, version: '0.0.1', engineDigest: digest, registrySha256, createdAt: new Date().toISOString() }));
  put('.fingerprint', hashDir(stage, { ignoreDirs: ['.fingerprint'] }));
  const target = releasePath(root, id);
  fs.renameSync(stage, target);
  const archivedBytes = hashDir(target, { ignoreDirs: [] });
  expect((await rollback(root, id, 1)).current).toBe(id);
  const code = await controlInstallation(root, root);
  expect(fs.readFileSync(path.join(code, 'data/old/guide.txt'), 'utf8')).toBe('Archived package');
  expect((await rollback(root, current.releaseId, 1)).current).toBe(current.releaseId);
  expect(fs.existsSync(path.join(original, 'data/old/guide.txt'))).toBe(false);
  expect(hashDir(target, { ignoreDirs: [] })).toBe(archivedBytes);
  const entry = path.join(target, 'dist/fixture.js');
  fs.writeFileSync(entry, 'export const enabled = false;');
  await expect(collectReleases(root)).rejects.toThrow(/engine changed/);
  expect(fs.existsSync(target)).toBe(true);
  fs.writeFileSync(entry, 'export const enabled = true;');
  expect((await collectReleases(root)).removed).toEqual([id]);
  expect(fs.readFileSync(path.join(code, 'data/old/guide.txt'), 'utf8')).toBe('Archived package');
});

it('retains pre-notice-digest snapshots while still rejecting notice or engine edits', async () => {
  const current = await promote(root);
  const original = releasePath(root, current.releaseId);
  const stage = path.join(root, 'pre-notices');
  fs.cpSync(original, stage, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  const registry = path.join(stage, 'official-registry.json');
  const registrySha256 = hashFile(registry);
  const digest = engineDigest(stage, false, undefined, false);
  expect(digest).not.toBe(engineDigest(original));
  const id = 'v0.1.0-' + digest.slice(0, 16);
  const rel = path.join(stage, 'release.json');
  fs.chmodSync(rel, 0o600);
  write(rel, JSON.stringify({ releaseId: id, version: '0.1.0', engineDigest: digest, registrySha256, createdAt: new Date().toISOString() }));
  const fp = path.join(stage, '.fingerprint');
  fs.chmodSync(fp, 0o600);
  write(fp, hashDir(stage, { ignoreDirs: ['.fingerprint'] }));
  const target = releasePath(root, id);
  fs.renameSync(stage, target);
  expect((await rollback(root, id, 1)).current).toBe(id);
  await controlInstallation(root, root);
  expect((await rollback(root, current.releaseId, 1)).current).toBe(current.releaseId);
  const notices = path.join(target, 'THIRD_PARTY_NOTICES.md');
  fs.chmodSync(notices, 0o600);
  const saved = fs.readFileSync(notices, 'utf8');
  write(notices, saved + '\n');
  await expect(collectReleases(root)).rejects.toThrow(/contents changed/);
  write(notices, saved);
  const entry = path.join(target, 'dist/cli.js');
  fs.chmodSync(entry, 0o600);
  const savedEntry = fs.readFileSync(entry);
  fs.writeFileSync(entry, Buffer.concat([savedEntry, Buffer.from('\n')]));
  await expect(collectReleases(root)).rejects.toThrow(/engine changed/);
  fs.writeFileSync(entry, savedEntry);
  expect((await collectReleases(root)).removed).toEqual([id]);
});

it('promotes verified regular files, pins open runs, rolls back atomically and collects only unused versions', async () => {
  const a = await promote(root);
  const dir = releasePath(root, a.releaseId);
  expect(workspace(dir)).toBe(root);
  expect(fs.existsSync(path.join(dir, 'node_modules/typescript'))).toBe(false);
  expect(fs.existsSync(path.join(dir, 'workflows/custom/fixture-alpha'))).toBe(false);
  expect(fs.lstatSync(path.join(root, 'releases/current.json')).isFile()).toBe(true);
  expect(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).some(e => e.isSymbolicLink())).toBe(false);
  const serving = await controlInstallation(root, root);
  const servedIndex = fs.readFileSync(path.join(serving, 'web/dist/index.html'));
  expect(path.relative(root, serving)).toMatch(/^\.local\/controllers\//);
  const fork = path.join(root, 'fork-build');
  fs.cpSync(dir, fork, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
  const entry = path.join(fork, 'dist/cli.js');
  fs.chmodSync(entry, 0o600);
  fs.appendFileSync(entry, '\n// Structural test fixture.\n');
  const tracks = path.join(root, 'input');
  makeTrack(tracks);
  const studio = new BenchOrchestrator(workspace(root, root), path.join(tracks, 'tracks'));
  const state = studio.createRun(runInput);
  state.releaseId = a.releaseId;
  studio.store.saveState(state);
  const privateEntries = ['.claude/settings.json', '.gnupg/private', 'credentials.local'];
  for (const name of privateEntries) write(path.join(fork, 'node_modules/zod', name), 'private');
  const b = await promote(root, 0, fork);
  expect(b.releaseId).not.toBe(a.releaseId);
  for (const name of privateEntries) {
    expect(fs.existsSync(path.join(releasePath(root, b.releaseId), 'node_modules/zod', name))).toBe(false);
  }
  expect(listReleases(root).releases.find(r => r.releaseId === a.releaseId)?.refCount).toBe(1);
  expect((await rollback(root, a.releaseId, 1)).current).toBe(a.releaseId);
  expect((await rollback(root, b.releaseId)).removed).toEqual([]);
  state.status = 'failed'; studio.store.saveState(state);
  expect((await collectReleases(root)).removed).toEqual([a.releaseId]);
  expect(fs.existsSync(dir)).toBe(false);
  expect(fs.readFileSync(path.join(serving, 'web/dist/index.html'))).toEqual(servedIndex);
  await expect(rollback(root, '../fake')).rejects.toThrow();
  expect(listReleases(root).current).toBe(b.releaseId);
  const modified = path.join(releasePath(root, b.releaseId), 'web/dist/index.html');
  fs.chmodSync(modified, 0o600); fs.appendFileSync(modified, 'changed');
  await expect(rollback(root, b.releaseId)).rejects.toThrow(/changed/);
}, 45000);

function workerCli(port: string, data: string, option: 'flag' | 'env') {
  const flags = ['--port', port, '--tracks-dir', path.join(root, 'tracks')];
  const env: NodeJS.ProcessEnv = { HOME: root, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH, TMPDIR: root };
  if (option === 'flag') flags.push('--data-dir', data);
  else env.DAYTWOBENCH_DATA_DIR = data;
  return (args: string[], input?: unknown) => JSON.parse(execFileSync(process.execPath, ['./daytwobench', ...args, ...flags], {
    env, encoding: 'utf8', timeout: 25000, input: input === undefined ? '' : JSON.stringify(input),
  }));
}

function executable(root: string) {
  const command = path.join(root, 'bin/codex');
  const model = (slug: string) => ({ slug, display_name: slug, visibility: 'list', supported_reasoning_levels:
    ['low', 'medium', 'persistent'].map(effort => ({ effort })) });
  const models = ['gpt-6-luna', 'gpt-6.3-astra'].map(model);
  write(command, String.raw`#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const emit = event => console.log(JSON.stringify(event));
if (args.join(' ') === 'debug models --bundled') {
  emit(${JSON.stringify({ models })});
  process.exit(0);
}
if (args[0] !== 'exec' || !process.env.CODEX_HOME.endsWith('/.codex-home')) process.exit(3);
const prompt = fs.readFileSync(0, 'utf8');
let text = 'Setup complete.';
if (args.includes('--output-schema')) {
  const { message } = JSON.parse(prompt.split('\n').at(-1));
  text = JSON.stringify(message === 'Confirm scope?'
    ? { intent: 'needs_human_or_owner', question: message }
    : { intent: 'completed', question: '' });
} else if (!prompt.startsWith('# Repository setup')) {
  const issue = JSON.parse(fs.readFileSync(process.env.FORGE_STORE_PATH, 'utf8')).issues.at(-1);
  if (issue.id === 2 && !args.includes('resume') && process.cwd().includes('agent-default')) text = 'Confirm scope?';
  else {
    fs.appendFileSync('ledger.mjs', 'export const item' + issue.id + '=1;\n');
    text = 'PR_TITLE: Deliver ' + issue.title + '\nPR_BODY:\nVerified with node --check ledger.mjs\nCloses #' +
      issue.id + '\nCOMMIT_MESSAGE:\nfeat: deliver ' + issue.id + '\nRefs: pending';
  }
}
emit({ type: 'thread.started', thread_id: 'test-thread' });
emit({ type: 'item.completed', item: { type: 'agent_message', text } });
emit({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 12 } });`);
  fs.chmodSync(command, 0o700);
  write(path.join(root, '.codex/config.toml'), 'model_provider = "fixture"\n[model_providers.fixture]\nexperimental_bearer_token = "only-a-fixture"\n');
}

it('keeps actual per-run workers across control-plane restarts, resumes one workflow and serves private replies', async () => {
  const port = await portNumber();
  executable(root);
  makeTrack(root, 2);
  const data = path.join(root, 'storage');
  const store = new RunStore(path.join(data, 'runs'));
  const cli = workerCli(port, data, 'flag');
  const body = { ...runInput, model: 'gpt-6.3-astra', arms: ['agent-default', 'sibling'], concurrency: 2, oracleEnabled: false };
  try {
    expect(cli(['workflow-create', '-'], { ...workflowExample, id: 'sibling', displayName: 'Sibling' }).registered).toBe(true);
    expect(cli(['preflight', '-'], body).ready).toBe(true);
    const id = cli(['start', '-'], body).runId;
    const load = () => store.loadState(id)!;
    const waiting = () => expect(load().arms['agent-default'].tasks[1].status, JSON.stringify([load().status, load().error])).toBe('awaiting_human');
    await vi.waitFor(waiting, { timeout: 12000 });
    const record = workerRecord(store, id)!;
    expect(hasWorker(store, id)).toBe(true);
    expect(cli(['down']).stopped).toBe(true);
    expect(await contactWorker(store, id)).toBe(true);
    expect(cli(['up']).started).toBe(true);
    const detail = cli(['details', id]);
    expect(detail.canCancel).toBe(true);
    expect(detail.state.releaseId).toBe(record.releaseId);
    expect(JSON.stringify(detail)).not.toMatch(/cancelToken|socketPath|only-a-fixture/);
    expect(cli(['cancel-arm', id, 'agent-default']).ok).toBe(true);
    await vi.waitFor(() => expect(hasWorker(store, id)).toBe(false), { timeout: 15000 });
    expect(load().status, load().error ?? '').toBe('failed');
    expect(load().hasVerdict).toBe(true);
    expect(load().arms.sibling.status).toBe('completed');
    const first = load().arms['agent-default'].tasks[0].postCommit;
    expect(cli(['retry', id, '--arm', 'agent-default']).ok).toBe(true);
    await vi.waitFor(waiting, { timeout: 12000 });
    const q = cli(['status', id]).pending[0];
    const file = path.join(root, 'answer.txt');
    write(file, 'Proceed as proposed.');
    expect(cli(['reply', id, q.armId, q.taskId, q.id, file]).ok).toBe(true);
    await vi.waitFor(() => expect(hasWorker(store, id)).toBe(false), { timeout: 15000 });
    expect(load().status, load().error ?? '').toBe('completed');
    expect(load().arms['agent-default'].tasks[0].postCommit).toBe(first);
    expect(load().resumedFrom?.at(-1)?.taskId).toBe('task-01');
    expect(cli(['runs', 'prune', id, '--dry-run']).dryRun).toBe(true);
    expect(cli(['debug-task', id, '--arm', 'agent-default', '--task', 'task-01']).valid).toBe(true);
    expect(store.listRuns().map(r => r.runId)).toEqual([id]);
    expect(fs.existsSync(path.join(root, '.codex/sessions'))).toBe(false);
    expect(fs.readFileSync(path.join(load().codexHomeDir, 'config.toml'), 'utf8')).not.toContain('only-a-fixture');
  } finally {
    for (const r of store.listRuns()) if (hasWorker(store, r.runId)) await contactWorker(store, r.runId, 'cancel');
    await vi.waitFor(() => expect(store.listRuns().some(r => hasWorker(store, r.runId))).toBe(false), { timeout: 5000 });
    try { cli(['down']); } catch { /* Stopped control plane. */ }
  }
}, 60000);

it('drains a shared one-slot queue while the serving process is stopped, without resubmitting finished rows', async () => {
  const port = await portNumber();
  executable(root);
  const dir = makeTrack(root, 1);
  const other = path.join(root, 'tracks', 'second-ledger');
  fs.cpSync(dir, other, { recursive: true });
  write(path.join(other, 'exam.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dir, 'exam.json'), 'utf8')), trackId: 'second-ledger' }));
  const data = path.join(root, 'storage');
  const store = new RunStore(path.join(data, 'runs'));
  const cli = workerCli(port, data, 'env');
  const { trackId, ...shared } = runInput;
  const body = { ...shared, model: 'gpt-6.3-astra', trackIds: [trackId, 'second-ledger'], concurrency: 1 };
  try {
    const plan = cli(['suite', '-', '--dry-run'], body);
    expect(plan.matrix).toHaveLength(2);
    expect(store.listRuns()).toHaveLength(0);
    const receipt = cli(['suite', '-'], body);
    expect(receipt).toMatchObject({ started: true, parallel: 1 });
    expect(receipt.entries).toHaveLength(2);
    expect(cli(['down']).stopped).toBe(true);
    await vi.waitFor(() => {
      const states = store.listRuns();
      expect(states.map(s => [s.status, s.error])).toEqual([['completed', null], ['completed', null]]);
      expect(states.some(s => hasWorker(store, s.runId))).toBe(false);
    }, { timeout: 20000 });
    const [first, second] = receipt.runIds.map((id: string) => store.loadState(id)!);
    expect(Date.parse(second.startedAt)).toBeGreaterThanOrEqual(Date.parse(first.finishedAt));
    expect(cli(['up']).started).toBe(true);
    expect(cli(['runs'])).toHaveLength(2);
    expect(JSON.parse(fs.readFileSync(path.join(data, 'suites', receipt.suiteId + '.json'), 'utf8')).runIds).toEqual(receipt.runIds);
  } finally {
    for (const r of store.listRuns()) if (hasWorker(store, r.runId)) await contactWorker(store, r.runId, 'cancel');
    try { cli(['down']); } catch { /* Stopped control plane. */ }
  }
}, 60000);

it('leaves an empty ownership directory intact when no owner can be proved dead', async () => {
  const { locked } = await import('../src/core/ownership-lock.js');
  const file = path.join(root, '.owner.lock');
  fs.mkdirSync(file);
  const before = fs.lstatSync(file);
  const work = vi.fn();
  await expect(locked(file, work, 20)).rejects.toThrow();
  expect(work).not.toHaveBeenCalled();
  expect(fs.lstatSync(file).ino).toBe(before.ino);
  expect(fs.readdirSync(root)).toEqual(['.owner.lock']);
});

it('leaves unrecognized lock records in place and cleans up a failed acquisition', async () => {
  const { locked } = await import('../src/core/ownership-lock.js');
  const file = path.join(root, '.owner.lock');
  const work = vi.fn();
  const failed = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw new Error('disk full'); });
  await expect(locked(file, work)).rejects.toThrow('disk full');
  failed.mockRestore();
  expect(fs.readdirSync(root)).toEqual([]);
  const dead = { pid: 2147483647, token: '77777777-7777-4777-8777-777777777777' };
  for (const record of [null, { ...dead, token: 'invalid' }, { ...dead, other: true }, { ...dead, pid: 0 }]) {
    const owner = path.join(file, 'owner');
    write(owner, JSON.stringify(record));
    await expect(locked(file, work, 10)).rejects.toThrow();
    expect(fs.readFileSync(owner, 'utf8')).toBe(JSON.stringify(record));
  }
  expect(work).not.toHaveBeenCalled();
  expect(fs.readdirSync(root)).toEqual(['.owner.lock']);
});

it('reports recovery failures after visiting independent queues and preserves unreadable records', async () => {
  const studio = new BenchOrchestrator(root);
  const ids = ['77777777-7777-4777-8777-777777777777', '88888888-8888-4888-8888-888888888888'];
  const entries = ids.map((suiteId, i) => ({ runId: 'run-' + i, suiteId, status: 'created' }));
  vi.spyOn(studio.store, 'listRuns').mockReturnValue(entries as ReturnType<RunStore['listRuns']>);
  const files = ids.map(id => studio.store.suitePath(id));
  write(files[0], '{private');
  const visited = vi.spyOn(studio.store, 'suitePath');
  await expect(recoverWorkspace(studio, false))
    .rejects.toThrow(/^Some workers or suite queues could not be reconciled\.$/);
  expect(visited.mock.calls).toEqual(ids.map(id => [id]));
  expect(fs.readFileSync(files[0], 'utf8')).toBe('{private');
  expect(fs.existsSync(files[1])).toBe(false);
});

it('keeps corrupt queue and catalog data distinct from absent records', async () => {
  const { fillSuite } = await import('../src/engine/detached.js');
  const { Overrides } = await import('../src/core/overrides.js');
  const id = '77777777-7777-4777-8777-777777777777';
  const catalog = new Overrides(root);
  const studio = new BenchOrchestrator(root);
  await expect(fillSuite(studio, id)).resolves.toBeUndefined();
  expect(catalog.list()).toEqual({});
  const queue = path.join(root, 'suites', id + '.json');
  const overrides = path.join(root, 'overrides/hidden.json');
  for (const data of ['', 'null', '{']) {
    write(queue, data);
    write(overrides, data);
    await expect(fillSuite(studio, id)).rejects.toThrow();
    expect(() => catalog.set('workflow', 'agent-default', true)).toThrow();
    expect(fs.readFileSync(overrides, 'utf8')).toBe(data);
    expect(fs.readFileSync(queue, 'utf8')).toBe(data);
  }
});

it('does not collect a production build when the current pointer is empty', async () => {
  const selected = await promote(root);
  const file = path.join(root, 'releases/current.json');
  fs.truncateSync(file);
  await expect(collectReleases(root)).rejects.toThrow();
  expect(fs.existsSync(releasePath(root, selected.releaseId))).toBe(true);
  expect(fs.readFileSync(file, 'utf8')).toBe('');
});

it('refuses to overwrite an empty worker record or prune its run', async () => {
  const { pruneRun } = await import('../src/engine/prune.js');
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const state = studio.createRun(runInput);
  state.status = 'failed';
  studio.store.saveState(state);
  const { store } = studio;
  const file = path.join(store.runDir(state.runId), 'worker.json');
  write(file, '');
  expect(() => workerRecord(store, state.runId)).toThrow();
  await expect(pruneRun(studio, state.runId, true)).rejects.toThrow();
  await expect(openChannel(store, state.runId, state.releaseId!, () => true)).rejects.toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('');
});

it('keeps a live worker release pinned when its state is temporarily unreadable', async () => {
  const selected = await promote(root);
  makeTrack(root);
  const { store } = new BenchOrchestrator(root);
  const id = 'fixture-worker';
  write(store.statePath(id), '{"runId":');
  const close = await openChannel(store, id, selected.releaseId, () => true);
  try {
    expect(store.listRuns()).toEqual([]);
    expect(listReleases(root).releases[0].refCount).toBe(2);
  } finally { await close(); }
  expect(listReleases(root).releases[0].refCount).toBe(1);
});

it('serializes competing recovery attempts for an abandoned owner', async () => {
  const { locked } = await import('../src/core/ownership-lock.js');
  const file = path.join(root, '.gc.lock');
  fs.mkdirSync(file);
  write(path.join(file, 'owner'), JSON.stringify({ pid: 2147483647, token: '77777777-7777-4777-8777-777777777777' }));
  let active = 0, peak = 0;
  await Promise.all(Array.from({ length: 5 }, () => locked(file, async () => {
    peak = Math.max(peak, ++active);
    await new Promise(r => setTimeout(r, 5));
    active--;
  })));
  expect(peak).toBe(1);
  expect(fs.readdirSync(root)).toEqual([]);
});

it.each(['.run.lock', '.grading.lock'])('blocks branching and pruning while a live owner holds %s', async file => {
  const { createBranch } = await import('../src/engine/branch.js');
  const { pruneRun } = await import('../src/engine/prune.js');
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  write(path.join(studio.store.runDir(runId), file), String(process.pid));
  await expect.soft(createBranch(studio, runId, { armId: 'agent-default', fromTaskId: 'task-01' })).rejects.toThrow(/stop/);
  await expect(pruneRun(studio, runId)).rejects.toMatchObject({ status: 409 });
});

it('recovers a dead lock reaper without discarding the next owner', async () => {
  const { locked } = await import('../src/core/ownership-lock.js');
  const file = path.join(root, '.gc.lock'), token = crypto.randomUUID();
  const reaper = path.join(root, '.reap-' + token);
  for (const dir of [file, reaper]) write(path.join(dir, 'owner'), JSON.stringify({ pid: 2147483647, token }));
  await locked(file, () => expect(fs.existsSync(reaper)).toBe(false), 500);
  expect(fs.readdirSync(root)).toEqual([]);
});

it('reclaims a refused private socket without a worker record', async () => {
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const state = studio.createRun(runInput), id = state.runId;
  const file = socketPath(root, id);
  fs.mkdirSync(path.dirname(file), { mode: 0o700, recursive: true });
  const leaveSocket = () => execFileSync(process.execPath, ['-e',
    "require('net').createServer().listen(process.argv[1], () => process.exit(0))", file]);
  try {
    leaveSocket();
    await recoverWorkspace(studio);
    expect.soft(fs.existsSync(file)).toBe(false);
    if (!fs.existsSync(file)) leaveSocket();
    fs.chmodSync(file, 0o600);
    const close = await openChannel(studio.store, id, state.releaseId!, () => true);
    try { expect(await contactWorker(studio.store, id)).toBe(true); } finally { await close(); }
  } finally { fs.rmSync(file, { force: true }); }
});

it('reclaims only stale independent creations at cold startup', async () => {
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const old = studio.createRun(runInput), fresh = studio.createRun(runInput);
  old.createdAt = new Date(Date.now() - 600000).toISOString();
  studio.store.saveState(old);
  await recoverWorkspace(studio, true);
  expect(studio.store.loadState(fresh.runId)?.status).toBe('created');
  expect(studio.store.loadState(old.runId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/dispatch|start/i) });
});

it('rejects suite retries when the last slot is occupied', async () => {
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const prior = studio.createRun(runInput), active = studio.createRun(runInput);
  const suiteId = crypto.randomUUID();
  prior.suiteId = active.suiteId = suiteId;
  prior.status = 'failed';
  active.status = 'running';
  for (const state of [prior, active]) studio.store.saveState(state);
  write(studio.store.suitePath(suiteId), JSON.stringify({ suiteId, parallel: 1, autoGrade: false, runIds: [prior.runId, active.runId] }));
  const transport = await import('../src/core/process.js');
  const launch = vi.spyOn(transport, 'launchDetached').mockImplementation(() => { throw new Error('Unexpected launch'); });
  await expect(dispatch(studio, prior.runId, 'retry')).rejects.toThrow(/concurrency|slot/);
  expect(launch).not.toHaveBeenCalled();
});

it('keeps a listening socket without a published record and reaps only expired empty reapers', async () => {
  const { locked } = await import('../src/core/ownership-lock.js');
  const token = crypto.randomUUID(), lock = path.join(root, '.owner.lock');
  const reaper = path.join(root, '.reap-' + token);
  write(path.join(lock, 'owner'), JSON.stringify({ pid: 2147483647, token }));
  fs.mkdirSync(reaper);
  fs.utimesSync(reaper, 1, 1);
  await locked(lock, () => expect(fs.existsSync(reaper)).toBe(false));
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const { runId, releaseId } = studio.createRun(runInput);
  const file = socketPath(root, runId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const listener = net.createServer(socket => socket.end());
  listener.listen(file);
  await once(listener, 'listening');
  try {
    fs.chmodSync(file, 0o600);
    await expect(openChannel(studio.store, runId, releaseId!, () => true)).rejects.toThrow(/already owns/);
    expect(fs.lstatSync(file).isSocket()).toBe(true);
  } finally { listener.close(); }
});

it('honors a worker cancellation while retry waits for run ownership', async () => {
  const { locked } = await import('../src/core/ownership-lock.js');
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const script = new ScriptedCodex('blocked');
  const studio = script.studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId);
  expect(state.status).toBe('failed');
  const dir = studio.store.runDir(state.runId);
  const marker = path.join(dir, 'arms/agent-default/original');
  write(marker, 'first attempt');
  const before = fs.readFileSync(path.join(dir, 'state.json'));
  const calls = script.calls.length;
  const stop = new AbortController();
  let pending!: Promise<typeof state>;
  await locked(path.join(dir, '.owner.lock'), () => {
    pending = studio.retryRun(state.runId, { full: true }, stop.signal);
    stop.abort();
  });
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(script.calls).toHaveLength(calls);
  expect(fs.readFileSync(marker, 'utf8')).toBe('first attempt');
  expect(fs.readFileSync(path.join(dir, 'state.json'))).toEqual(before);
});

it('rechecks unowned creations after the startup grace period', async () => {
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const run = studio.createRun(runInput);
  await recoverWorkspace(studio, true);
  expect(studio.store.loadState(run.runId)?.status).toBe('created');
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
  await recoverWorkspace(studio, false);
  expect(studio.store.loadState(run.runId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/dispatch|start/i) });
});

it('inherits the suite grading choice on retry unless explicitly overridden', async () => {
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const run = studio.createRun(runInput);
  const suiteId = run.suiteId = crypto.randomUUID();
  run.status = 'failed';
  studio.store.saveState(run);
  write(studio.store.suitePath(suiteId), JSON.stringify({ suiteId, parallel: 1, autoGrade: false, runIds: [run.runId] }));
  const transport = await import('../src/core/process.js');
  const launch = vi.spyOn(transport, 'launchDetached').mockImplementation(() => { throw new Error('Captured worker'); });
  for (const options of [{}, { autoGrade: true }]) {
    await expect(dispatch(studio, run.runId, 'retry', options)).rejects.toThrow('Captured worker');
    const args = launch.mock.calls.at(-1)![1];
    expect.soft(JSON.parse(args[args.indexOf('--options') + 1]).autoGrade).toBe('autoGrade' in options);
  }
});

it.each(['create', 'execute'])('retains a standalone no-grade policy from %s across retries', async source => {
  makeTrack(root);
  const script = new ScriptedCodex('blocked');
  const studio = script.studio(root);
  const { runId } = studio.createRun({ ...runInput, ...(source === 'create' && { autoGrade: false }) });
  const failed = await studio.executeRun(runId, source === 'execute' ? { autoGrade: false } : {});
  expect.soft(failed).toMatchObject({ status: 'failed', hasVerdict: false });
  expect.soft(studio.store.loadState(runId)).toMatchObject({ autoGrade: false });
  if (source === 'execute') {
    expect(await studio.retryRun(runId, { full: true, autoGrade: true })).toMatchObject({ hasVerdict: true, autoGrade: false });
  }
  script.scenario = 'complete';
  expect(await studio.retryRun(runId)).toMatchObject({ status: 'completed', hasVerdict: false });
});

it.each(['SIGINT', 'SIGKILL'] as const)('seals foreground run credentials and stops its own managed child on %s', async signal => {
  executable(root);
  makeTrack(root);
  const program = path.join(root, 'bin/codex'), ready = path.join(root, 'ready');
  write(program, fs.readFileSync(program, 'utf8').replace("const prompt = fs.readFileSync(0, 'utf8');",
    `fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setTimeout(() => {}, 15000); return;`));
  const data = path.join(root, 'storage');
  const studio = new BenchOrchestrator(data, path.join(root, 'tracks'));
  const cli = spawn(process.execPath, ['dist/cli.js', 'run', runInput.trackId, '--arms', 'agent-default',
    '--no-grade', '--skip-gate', '--model', 'gpt-6.3-astra', '--data-dir', data, '--tracks-dir', path.join(root, 'tracks')],
  { env: { HOME: root, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH, TMPDIR: root } });
  let stderr = '';
  cli.stderr.on('data', chunk => { stderr += chunk; });
  const exited = once(cli, 'close');
  let pid: number | undefined;
  try {
    await vi.waitFor(() => expect(fs.existsSync(ready), stderr).toBe(true), { timeout: 8000 });
    pid = Number(fs.readFileSync(ready, 'utf8'));
    const [state] = studio.store.listRuns();
    cli.kill(signal);
    const [code, received] = await exited;
    if (signal === 'SIGKILL') await recoverWorkspace(studio, true);
    else { expect.soft(received).toBeNull(); expect.soft(code).toBeGreaterThan(0); }
    expect.soft(studio.store.loadState(state.runId)?.status).toBe(signal === 'SIGKILL' ? 'failed' : 'cancelled');
    expect.soft(fs.existsSync(path.join(studio.store.runDir(state.runId), '.run.lock'))).toBe(false);
    expect.soft(fs.readFileSync(path.join(state.codexHomeDir, 'config.toml'), 'utf8')).not.toContain('only-a-fixture');
    await vi.waitFor(() => expect(() => process.kill(pid!, 0)).toThrow(), { timeout: 1500 });
    pid = undefined;
    expect(fs.readdirSync(studio.store.runDir(state.runId)).filter(f => f.startsWith('.managed-'))).toEqual([]);
  } finally {
    if (cli.exitCode === null && !cli.signalCode) cli.kill('SIGKILL');
    if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* Already reaped. */ }
  }
});

it('unwinds a foreground grade on SIGTERM without losing the delivery', async () => {
  executable(root);
  const dir = makeTrack(root);
  write(path.join(dir, 'grading.mjs'), 'export async function runTaskAssertions() { await new Promise(r => setTimeout(r, 5000)); return []; }');
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const run = studio.store.runDir(state.runId);
  const cli = spawn(process.execPath, ['dist/cli.js', 'grade', state.runId, '--data-dir', root, '--tracks-dir', path.join(root, 'tracks')],
    { env: { HOME: root, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH, TMPDIR: root } });
  const exited = once(cli, 'close');
  try {
    await vi.waitFor(() => expect(studio.store.loadState(state.runId)?.status).toBe('grading'), { timeout: 8000 });
    cli.kill('SIGTERM');
    const [code, received] = await exited;
    expect.soft(received).toBeNull();
    expect.soft(code).toBeGreaterThan(0);
    expect.soft(studio.store.loadState(state.runId)).toMatchObject({ status: 'completed', hasVerdict: false });
    expect.soft(fs.readdirSync(run).filter(f => f.startsWith('d2b-grade-') || f === '.grading.lock')).toEqual([]);
    expect(fs.readFileSync(path.join(state.codexHomeDir, 'config.toml'), 'utf8')).not.toContain('only-a-fixture');
  } finally { if (cli.exitCode === null && !cli.signalCode) cli.kill('SIGKILL'); }
});

it('refuses a stale group identity without signalling a reused PID or leaving credentials live', async () => {
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const run = studio.createRun(runInput);
  const dir = studio.store.runDir(run.runId);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true, stdio: 'ignore' });
  const closed = once(child, 'close');
  try {
    const owner = 2147483646;
    run.status = 'running';
    studio.store.saveState(run);
    write(path.join(dir, '.run.lock'), String(owner));
    write(path.join(run.codexHomeDir, 'config.toml'), 'model_provider = "transient"\n');
    const record = path.join(dir, '.managed-' + child.pid + '.json');
    write(record, JSON.stringify({ owner, pgid: child.pid, started: 'expired', run: run.runId }));
    await expect(recoverWorkspace(studio)).rejects.toThrow(/reconciled/);
    expect(fs.existsSync(record)).toBe(true);
    expect(fs.readFileSync(path.join(run.codexHomeDir, 'config.toml'), 'utf8')).not.toContain('transient');
    expect(process.kill(child.pid!, 0)).toBe(true);
    child.kill('SIGKILL');
    await closed;
    await recoverWorkspace(studio);
    expect(fs.existsSync(record)).toBe(false);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await closed;
  }
});

it('retries when an owner releases the lock between inspection and open', async () => {
  const { locked } = await import('../src/core/ownership-lock.js');
  const file = path.join(root, '.owner.lock'), owner = path.join(file, 'owner');
  write(owner, JSON.stringify({ pid: process.pid, token: crypto.randomUUID() }));
  const open = fs.openSync;
  let moved = false;
  const spy = vi.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
    if (name === owner && !moved) {
      moved = true;
      fs.renameSync(file, file + '.released');
    }
    return open(name, flags, mode);
  });
  try {
    expect(await locked(file, () => 'acquired', 500)).toBe('acquired');
    expect(moved).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  } finally { spy.mockRestore(); }
});

it('hides abandoned suite members after a prepublication crash and replay', () => {
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const suiteId = crypto.randomUUID();
  const create = () => studio.createRuns([runInput], { suiteId }, ([state]) => state.runId);
  const abandoned = create();
  expect(studio.store.loadState(abandoned)).toBeNull();
  const replacement = create();
  const publish = (id: string) => write(studio.store.suitePath(suiteId),
    JSON.stringify({ suiteId: id, runIds: [replacement], parallel: 1, started: true }));
  publish(crypto.randomUUID());
  expect.soft(studio.store.loadState(replacement)).toBeNull();
  publish(suiteId);
  expect(studio.store.listRuns().map(r => r.runId)).toEqual([replacement]);
});

it('drains the foreground gate and cleans its temporary home on SIGTERM', async () => {
  executable(root);
  makeTrack(root);
  const ready = path.join(root, 'ready'), program = path.join(root, 'bin/codex');
  write(program, fs.readFileSync(program, 'utf8').replace("!process.env.CODEX_HOME.endsWith('/.codex-home')", "!process.env.CODEX_HOME.includes('/d2b-gate-')").replace("const prompt = fs.readFileSync(0, 'utf8');",
    `fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setTimeout(() => {}, 10000); return;`));
  const cli = spawn(process.execPath, ['dist/cli.js', 'gate', runInput.trackId, '--model', 'gpt-6.3-astra', '--tracks-dir', path.join(root, 'tracks'),
    '--data-dir', path.join(root, 'storage')], { env: { HOME: root, TMPDIR: root, PATH: path.join(root, 'bin') + ':' + process.env.PATH } });
  const closed = once(cli, 'close');
  let err = '';
  cli.stderr.on('data', chunk => { err += chunk; });
  let pid: number | undefined;
  try {
    await vi.waitFor(() => expect(fs.existsSync(ready), err).toBe(true), { timeout: 6000 });
    pid = Number(fs.readFileSync(ready, 'utf8'));
    cli.kill('SIGTERM');
    const [code, signal] = await closed;
    expect.soft(signal).toBeNull();
    expect.soft(code).toBeGreaterThan(0);
    expect.soft(fs.readdirSync(root).filter(name => name.startsWith('d2b-gate-'))).toEqual([]);
    await vi.waitFor(() => expect(() => process.kill(pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' })),
      { timeout: 1500, interval: 25 });
    pid = undefined;
  } finally {
    if (!cli.signalCode && cli.exitCode === null) cli.kill('SIGKILL');
    if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* Already stopped. */ }
  }
}, 12000);

it('resolves detached catalog mounts against the controller before switching cwd', async () => {
  const { launchDetached } = await import('../src/core/process.js');
  const mounts = ['WORKFLOWS', 'TRACKS', 'DATA', 'CATALOG'].map(name => 'DAYTWOBENCH_' + name + '_DIR');
  const file = path.join(root, 'mounts.json');
  try {
    for (const name of mounts) vi.stubEnv(name, './fixture-' + name);
    launchDetached(root, ['-e', "require('node:fs').writeFileSync('mounts.json', JSON.stringify(" +
      JSON.stringify(mounts) + ".map(key => process.env[key])))"]);
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true));
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(mounts.map(name => path.resolve('fixture-' + name)));
  } finally { vi.unstubAllEnvs(); }
});

it('marks a damaged rework checkpoint as an integrity failure eligible for a full retry', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root, 1, true);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const task = run.arms['agent-default'].tasks[0];
  run.status = 'grading';
  task.status = 'awaiting_human';
  task.pendingQuestion = { id: crypto.randomUUID(), question: 'How?', source: 'router', timestamp: new Date().toISOString() };
  task.checkpointSha256 = '0'.repeat(64);
  studio.store.saveState(run);
  await abandonedWorker(studio, run.runId);
  await recoverWorker(studio, run.runId);
  const state = studio.store.loadState(run.runId)!;
  expect.soft(state.arms['agent-default'].status).toBe('failed');
  expect(state.integrityFailures).toContainEqual(expect.stringMatching(/agent-default\/task-01: .*checkpoint/i));
  expect((await studio.retryRun(run.runId, { full: true })).status).toBe('completed');
}, 60000);

it('waits for a cancelled foreground process group to disappear before resolving', async () => {
  const { spawnManaged } = await import('../src/core/process.js');
  const stop = new AbortController();
  const kill = process.kill.bind(process);
  let group = 0, probes = 0;
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    // Simulate the kernel retaining the last member briefly after close.
    if (group && pid === group && signal === 0 && ++probes <= 2) return true;
    return kill(pid, signal);
  });
  const result = await spawnManaged({ cmd: process.execPath, cwd: root, args: ['-e',
    'console.log(process.pid);setInterval(()=>{},1000)'], timeoutMs: 4000, abortSignal: stop.signal,
    onStdoutLine: line => { group = -Number(line); stop.abort(); } });
  expect(result.cancelled).toBe(true);
  expect(probes).toBeGreaterThan(2);
  expect(() => kill(group, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
});

it('invalidates and drains an unacknowledged retry before freeing the suite slot', async () => {
  makeTrack(root);
  const studio = new BenchOrchestrator(root);
  const state = studio.createRun(runInput);
  const suiteId = state.suiteId = crypto.randomUUID();
  state.status = 'failed';
  studio.store.saveState(state);
  const dir = studio.store.runDir(state.runId), file = studio.store.suitePath(suiteId);
  write(file, JSON.stringify({ suiteId, parallel: 1, autoGrade: false, runIds: [state.runId] }));
  const transport = await import('../src/core/process.js');
  const reservation = path.join(dir, '.launch.json');
  let token: string | undefined;
  const terminate = vi.fn(async () => {
    expect(fs.existsSync(path.join(dir, '.owner.lock'))).toBe(true);
    expect(fs.existsSync(file.replace(/\.json$/, '.lock'))).toBe(true);
    expect(fs.existsSync(reservation)).toBe(false);
  });
  vi.spyOn(transport, 'launchDetached').mockImplementation(() => {
    if (fs.existsSync(reservation)) token = JSON.parse(fs.readFileSync(reservation, 'utf8')).token;
    return { pid: undefined, alive: () => true, deadline: 0, terminate };
  });
  await expect(dispatch(studio, state.runId, 'retry')).rejects.toThrow(/confirm startup/);
  expect.soft(terminate).toHaveBeenCalledOnce();
  expect(token).toMatch(/^[a-f0-9-]{36}$/);
  expect(fs.existsSync(reservation)).toBe(false);
  const { claimLaunch } = await import('../src/engine/detached.js');
  const current = crypto.randomUUID();
  write(reservation, JSON.stringify({ token: current, owner: process.pid }));
  expect(await claimLaunch(dir, token!)).toBe(false);
  expect(fs.existsSync(reservation)).toBe(true);
  expect(await claimLaunch(dir, current)).toBe(true);
  expect(await claimLaunch(dir, current)).toBe(false);
});

it('clears stale verdict metadata after interrupted grading records new damage', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  expect(run.hasVerdict).toBe(true);
  run.status = 'grading';
  run.integrityFailures = ['agent-default/task-01: Protected path changed.'];
  studio.store.saveState(run);
  write(path.join(studio.store.runDir(run.runId), '.grading.lock'), '');
  await recoverWorkspace(studio);
  const restored = studio.store.loadState(run.runId)!;
  expect(restored.hasVerdict).toBe(false);
  expect(restored.verdictSha256).toBeUndefined();
});

it('preserves the promoted rollback target during startup collection', async () => {
  const { autoCollect } = await import('../src/core/releases.js');
  const a = await promote(root);
  const fork = path.join(root, 'fork');
  fs.cpSync(releasePath(root, a.releaseId), fork, { recursive: true });
  const entry = path.join(fork, 'dist/cli.js');
  fs.chmodSync(entry, 0o600);
  fs.appendFileSync(entry, '\n// Another production build.\n');
  const b = await promote(root, 1, fork);
  await autoCollect(root);
  expect(fs.existsSync(releasePath(root, a.releaseId))).toBe(true);
  await rollback(root, a.releaseId, 1);
  await autoCollect(root);
  expect(fs.existsSync(releasePath(root, b.releaseId))).toBe(true);
});

it.each(['awaiting_human', 'running'] as const)('restores a published verdict after interrupted rework in %s', async status => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const file = path.join(studio.store.runDir(run.runId), 'verdict/results.json');
  const bytes = fs.readFileSync(file);
  expect(run.verdictSha256).toBeTruthy();
  const task = run.arms['agent-default'].tasks[0];
  run.status = 'grading';
  task.status = status;
  if (status === 'awaiting_human')
    task.pendingQuestion = { id: crypto.randomUUID(), question: 'How?', source: 'router', timestamp: new Date().toISOString() };
  studio.store.saveState(run);
  await recoverWorkspace(studio);
  const state = studio.store.loadState(run.runId)!;
  expect(state.arms['agent-default'].tasks[0].status).toBe('passed');
  expect(state.arms['agent-default'].tasks[0].pendingQuestion).toBeUndefined();
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(state).toMatchObject({ status: 'completed', hasVerdict: true, verdictSha256: run.verdictSha256 });
});

it.each(['daytwobench', 'package.json', 'node_modules/zod/package.json', 'node_modules/zod/index.js'])(
  'refreshes production snapshots when only %s changes', async file => {
    const a = await promote(root);
    const fork = path.join(root, 'next');
    fs.cpSync(releasePath(root, a.releaseId), fork, { recursive: true });
    const entry = path.join(fork, file);
    fs.chmodSync(entry, 0o700);
    fs.appendFileSync(entry, '\n');
    const b = await promote(root, 1, fork);
    expect(b.releaseId).not.toBe(a.releaseId);
    expect(fs.readFileSync(path.join(releasePath(root, b.releaseId), file))).toEqual(fs.readFileSync(entry));
  });

it('quarantines interrupted repair damage without losing the published delivery', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root, 1, true);
  const { installFixtures } = await import('./fixture-workflows.js');
  const { retryTargets } = await import('../src/engine/detached.js');
  const { readSavedVerdict } = await import('../src/core/provenance.js');
  installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'] }).runId);
  expect(run.hasVerdict).toBe(true);
  const dir = studio.store.runDir(run.runId);
  const original = readSavedVerdict(dir, run);
  run.status = 'grading';
  run.arms['fixture-alpha'].status = 'failed';
  const task = run.arms['agent-default'].tasks[0];
  task.status = 'awaiting_human';
  task.checkpointSha256 = '0'.repeat(64);
  studio.store.saveState(run);
  await recoverWorkspace(studio);
  const state = studio.store.loadState(run.runId)!;
  expect.soft(state.arms['agent-default']).toMatchObject({ status: 'failed', reworkIntegrityFailure: true });
  expect.soft(state.arms['agent-default'].tasks[0].status).toBe('passed');
  expect.soft(state).toMatchObject({ status: 'failed', hasVerdict: true, verdictSha256: original.verdictSha256 });
  expect.soft(() => retryTargets(studio.store, state, { armId: 'fixture-alpha' })).toThrow(expect.objectContaining({ status: 409 }));
  expect(readSavedVerdict(dir, state)).toEqual(original);
}, 60000);

function forkProduction(id: string, suffix: string, file = 'web/dist/index.html') {
  const fork = path.join(root, 'build-' + suffix);
  fs.cpSync(releasePath(root, id), fork, { recursive: true });
  const target = path.join(fork, file);
  fs.chmodSync(target, 0o600);
  fs.appendFileSync(target, '\n' + ' '.repeat(suffix.length));
  return fork;
}

it.each(['web/dist/.DS_Store', 'profiles/extra.json'])('excludes nonproduction entries from snapshot identity: %s', async file => {
  const a = await promote(root);
  const fork = forkProduction(a.releaseId, 'next');
  fs.writeFileSync(path.join(fork, file), '{}');
  const b = await promote(root, 1, fork);
  expect(fs.existsSync(path.join(releasePath(root, b.releaseId), file))).toBe(false);
});

it('refreshes a snapshot after a registry-only revision', async () => {
  const a = await promote(root);
  const name = 'official-registry.json';
  const fork = forkProduction(a.releaseId, 'next', name);
  const b = await promote(root, 1, fork);
  expect(fs.readFileSync(path.join(releasePath(root, b.releaseId), name))).toEqual(fs.readFileSync(path.join(fork, name)));
  expect(a.releaseId).not.toBe(b.releaseId);
});

it('keeps the current pointer unchanged when collection rejects a damaged snapshot', async () => {
  const a = await promote(root);
  const fork = forkProduction(a.releaseId, 'next');
  const file = path.join(releasePath(root, a.releaseId), 'web/dist/index.html');
  fs.chmodSync(file, 0o600);
  fs.appendFileSync(file, 'damage');
  await expect(promote(root, 0, fork)).rejects.toThrow(/changed/);
  expect(listReleases(root).current).toBe(a.releaseId);
});

it('retains the last activation across rollback and promotion', async () => {
  const a = await promote(root);
  const b = await promote(root, 1, forkProduction(a.releaseId, 'b'));
  await rollback(root, a.releaseId, 1);
  const c = await promote(root, 1, forkProduction(b.releaseId, 'cc'));
  expect(c.removed).toEqual([b.releaseId]);
  expect(listReleases(root).releases.map(m => m.releaseId)).toContain(a.releaseId);
});

it('defers release collection while a queued receipt is unreadable', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const a = await promote(root);
  const run = studio.createRun(runInput);
  run.releaseId = a.releaseId;
  run.suiteId = crypto.randomUUID();
  studio.store.saveState(run);
  write(studio.store.suitePath(run.suiteId), '{');
  const b = await promote(root, 0, forkProduction(a.releaseId, 'next'));
  expect(b.removed).toEqual([]);
  expect(fs.existsSync(releasePath(root, a.releaseId))).toBe(true);
});

it('pins native approval before queued runtime replacement', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const { cliFingerprint } = await import('../src/core/transport.js');
  const { identifyRuntime } = await import('../src/core/harness-runtime.js');
  executable(root);
  const binary = path.join(root, 'bin/codex');
  vi.stubEnv('PATH', path.dirname(binary) + path.delimiter + process.env.PATH);
  try {
    write(path.join(root, '.local/transport.json'), JSON.stringify({
      native: { status: 'passed' }, personalSessionsAdded: 0, fingerprint: cliFingerprint(),
    }));
    const studio = new BenchOrchestrator(root);
    const run = studio.createRun(runInput);
    expect(run.agentTransport).toBe('app-server');
    fs.appendFileSync(binary, '# changed\n');
    await expect(identifyRuntime(run, studio.store.runDir(run.runId))).rejects.toThrow(/changed/i);
  } finally { vi.unstubAllEnvs(); }
});

it.each(['recovery', 'worker'])('marks first automatic grading interrupted before publication via %s', async mode => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  expect(run.status).toBe('completed');
  run.status = 'grading';
  studio.store.saveState(run);
  if (mode === 'worker') {
    const { interruptRun } = await import('../src/engine/detached.js');
    interruptRun(studio, run.runId, 'Worker exited.');
  } else await recoverWorkspace(studio);
  const state = studio.store.loadState(run.runId)!;
  expect(state.status).toBe('failed');
  expect(state.error).toMatch(/grad|interrupt/i);
  expect(state.hasVerdict).toBeFalsy();
}, 30000);

it('settles queued arms on run-wide cancellation with stopped_by_operator so single-arm retry grades cleanly', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  const { installFixtures } = await import('./fixture-workflows.js');
  installFixtures(root, ['fixture-alpha']);
  const fake = new ScriptedCodex();
  let cancelled = false;
  let runId = '';
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (!cancelled && opts.prompt.startsWith('# Repository setup')) {
      cancelled = studio.cancelRun(runId);
    }
    return fake.run(opts);
  } });
  ({ runId } = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'], concurrency: 1 }));
  const stopped = await studio.executeRun(runId, { autoGrade: false });
  expect(stopped.status).toBe('cancelled');
  expect(stopped.arms['fixture-alpha']).toMatchObject({ status: 'cancelled', unstarted: true, exitReason: 'stopped_by_operator' });
  expect(stopped.arms['agent-default']).toMatchObject({ status: 'cancelled', exitReason: 'stopped_by_operator' });
  const retried = await studio.retryRun(runId, { armId: 'agent-default', autoGrade: true });
  expect(retried.arms['agent-default'].status).toBe('completed');
  expect(retried.hasVerdict, retried.error ?? '').toBe(true);
}, 60000);
