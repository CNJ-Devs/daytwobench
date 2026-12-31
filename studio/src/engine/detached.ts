import { randomUUID } from 'node:crypto';
import { CatalogError } from '../core/packs.js';
import { RunStore, suiteReceiptLimit } from '../core/store.js';
import { canonical, readSavedVerdict, replaceVerdict } from '../core/provenance.js';
import { failIntegrity } from './task-runtime.js';
import { recordHorizon } from '../grader/horizon.js';
import { verifiedPrefix } from './checkpoint.js';
import { gradeDirectoryPattern } from '../core/patterns.js';
import { SafeIdSchema } from '../core/catalog-schema.js';
import fs from 'node:fs';
import path from 'node:path';
import { managedRun, groupRecord, stopAbandonedGroups } from '../core/managed-groups.js';
import { launchDetached } from '../core/process.js';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { autoCollect, pinWorkerRelease, releasePath, underReleaseLock } from '../core/releases.js';
import { installation } from '../core/release-info.js';
import { clearOrphanSocket, orphanSocketExists, contactWorker, workerRecord, clearDeadWorker, hasWorker, openChannel } from '../core/worker-channel.js';
import { sealAbandonedHome } from '../core/codex-home.js';
import { foregroundOwner, ownerPid, livePid, locked } from '../core/ownership-lock.js';
import { checkedDirectory, readLocalJson, writeLocalFile } from '../core/safe-files.js';
import { ArmIdSchema, ExecutionOptionsSchema, type ArmId, type RunState } from '../core/types.js';
import { canResumeArm, canRetryRun, isTerminalRun, isActiveStep, requiresFullRetry, runPauseReason } from '../core/run-progress.js';
import { armTokens, tokenLimit } from '../core/run-cost.js';
import { cleanupRunContainers } from '../core/docker.js';
import type { BenchOrchestrator } from './orchestrator.js';

export const launchOptions = ExecutionOptionsSchema.extend({
  armId: ArmIdSchema.optional(), fromCheckpoint: z.boolean().optional(), full: z.boolean().optional(),
}).strict();
export type RetryOptions = z.infer<typeof launchOptions>;
export const retryRequest = launchOptions.omit({ skipHandoffQa: true, skipRework: true })
  .refine(options => !(options.full && options.fromCheckpoint));

export const resumeRequest = z.object({
  armId: ArmIdSchema.optional(), maxTotalTokens: z.number().int().positive().safe().optional(),
}).strict();
export type ResumeOptions = z.infer<typeof resumeRequest>;
type WorkerAction = 'start' | 'retry' | 'resume';

// Foreground and detached owners accept the same authenticated controls.
export function openRunChannel(studio: BenchOrchestrator, id: string, release: string, cancel = () => studio.cancelRun(id)) {
  return openChannel(studio.store, id, release, (op, armId, maxTotalTokens) => {
    switch (op) {
      case 'ping': return true;
      case 'cancel': return cancel();
      case 'cancel_arm': return studio.cancelArm(id, armId!);
      case 'pause': return studio.pauseRun(id);
      case 'pause_arm': return studio.pauseArm(id, armId!);
      case 'resume':
      case 'resume_arm': return studio.resumeActive(id, { armId, maxTotalTokens });
    }
  });
}

export function resumeTargets(state: RunState, opts: ResumeOptions) {
  const targets = opts.armId ? [opts.armId] : state.config.arms.filter(id => state.arms[id].status === 'paused');
  if (!targets.length || targets.some(id => !canResumeArm(state, id))) {
    throw new CatalogError('Resume requires a paused workflow with a cleared gate and intact evidence.', 409);
  }
  for (const id of targets) {
    const arm = state.arms[id];
    const current = tokenLimit(state, arm), used = armTokens(arm);
    const exhausted = arm.pauseReason === 'budget_exceeded' || !!current && used >= current;
    const cap = opts.maxTotalTokens;
    if (cap === undefined ? exhausted : !current || cap <= Math.max(current, used)) {
      throw new CatalogError('Raise maxTotalTokens above the current limit and recorded usage before resuming.', 409);
    }
  }
  return targets;
}

export function retryTargets(store: RunStore, state: RunState, opts: RetryOptions) {
  if (!canRetryRun(state)) {
    throw new Error('Retry requires a failed or cancelled run that passed its gate or explicitly skipped it.');
  }
  if (opts.armId && !state.config.arms.includes(opts.armId)) throw new Error('Unknown run arm.');
  if (opts.armId && state.arms[opts.armId]?.status === 'completed') throw new Error('Completed arms cannot be retried.');
  const targetArms: ArmId[] = opts.armId
    ? [opts.armId]
    : Object.values(state.arms)
        .filter(a => ['failed', 'cancelled', 'pending'].includes(a.status))
        .map(a => a.armId);
  // Resetting any arm invalidates the shared verdict. A damaged repair still needs its original delivery.
  const retained = Object.values(state.arms).filter(arm => !targetArms.includes(arm.armId) &&
    (arm.reworkIntegrityFailure || state.integrityFailures?.some(issue => issue.startsWith(arm.armId + '/'))));
  const prior = retained.length && state.hasVerdict ? readSavedVerdict(store.runDir(state.runId), state) : undefined;
  for (const arm of retained) {
    if (arm.reworkIntegrityFailure || prior?.arms[arm.armId]?.rework.rounds.length) {
      throw new CatalogError('Cannot discard rework evidence for ' + arm.armId + '. Retry all failed arms with --full and no --arm.', 409);
    }
  }
  if (requiresFullRetry(state, opts.armId) && (!opts.full || opts.armId)) {
    throw new CatalogError('Integrity checks failed. Retry all failed arms with --full and no --arm.', 409);
  }
  return targetArms;
}

export function interruptRun(studio: Pick<BenchOrchestrator, 'store'>, runId: string, reason: string) {
  const state = studio.store.loadState(runId);
  if (!state) return;
  settleInterrupted(state, reason, state.status === 'grading' ? studio.store.runDir(runId) : undefined);
  studio.store.publishRunStatus(state, { error: state.error });
}

function settleInterrupted(state: RunState, reason: string, dir?: string) {
  // A worker may have published its final pause before removing its socket and lock.
  if (state.status === 'paused') return;
  const terminal = isTerminalRun(state);
  const stopped = state.status === 'cancelled' ? 'cancelled' : 'failed';
  state.finishedAt ??= new Date().toISOString();
  const arms = Object.values(state.arms);
  for (const arm of arms) {
    if (arm.status === 'paused' && stopped !== 'cancelled') continue;
    delete arm.pauseRequested;
    delete arm.pauseReason;
    if (arm.status === 'pending' && !arm.startedAt && !arm.seedCommit && !arm.onboarding.postCommit &&
        !fs.existsSync(arm.repoDir)) arm.unstarted = true;
    const delivered = arm.status === 'completed' || arm.status === 'failed';
    const interrupted = !delivered && arm.status !== 'cancelled';
    if (interrupted) {
      arm.status = stopped;
      arm.error = reason;
      arm.finishedAt = state.finishedAt;
    }
    if (stopped === 'cancelled' && arm.status === 'cancelled') arm.exitReason ??= 'stopped_by_operator';
    for (const [index, rec] of [arm.onboarding, ...arm.tasks].entries()) {
      delete rec.pendingQuestion;
      if (!isActiveStep(rec) && !(rec.status === 'pending' && interrupted)) continue;
      // Rework temporarily borrows the delivery step to show a pending question.
      if (delivered && 'taskId' in rec && (rec.postCommit || rec.checkpointSha256 || arm.status === 'completed')) {
        rec.status = 'passed';
        try { verifiedPrefix(arm, index); }
        catch {
          const error = 'Invalid delivery checkpoint after interrupted rework. Retry with --full.';
          // Quarantine the repair on the arm. A published verdict still describes the original delivery.
          const deliveryFailures = state.integrityFailures;
          failIntegrity(state, arm, rec.taskId, error, true);
          if (state.hasVerdict) state.integrityFailures = deliveryFailures;
          if (state.status === 'completed') {
            state.status = 'failed';
            state.error = error;
          }
        }
        continue;
      }
      // Untouched tasks must not count as attempted deliveries.
      rec.status = rec.status === 'pending' ? 'cancelled' : stopped;
      rec.error = reason;
    }
  }
  // Reconcile the published verdict only after restoring checkpoints borrowed by rework.
  if (dir) restoreVerdict(dir, state);
  const grading = state.status === 'grading';
  const complete = grading && state.hasVerdict && !state.integrityFailures?.length &&
    arms.every(arm => arm.status === 'completed' && arm.tasks.every(t => t.status === 'passed' && t.postCommit));
  if (!terminal) {
    const pause = runPauseReason(arms);
    state.status = complete ? 'completed' : pause ? 'paused' : 'failed';
    if (pause) {
      state.pauseReason = pause;
      state.finishedAt = null;
      // A lost owner cannot authorize automatic checks on a partial delivery.
      state.continuation = { autoGrade: false };
      for (const arm of arms) if (arm.status === 'failed') recordHorizon(arm);
    }
    state.error = complete ? null : grading && !state.hasVerdict
      ? 'Grading was interrupted before a verdict was published. Run grading again.' : reason;
  }
}

function clearAbandonedGrading(runDir: string) {
  let sealError: unknown;
  // Ownership covers only this run. Never discover rework directories by scanning shared temp space.
  for (const entry of fs.readdirSync(runDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !gradeDirectoryPattern.test(entry.name)) continue;
    const grade = path.join(runDir, entry.name);
    try {
      for (const session of fs.readdirSync(grade, { withFileTypes: true })) {
        if (!session.isDirectory() || !session.name.startsWith('session-')) continue;
        const home = path.join(grade, session.name, '.codex-home');
        if (!fs.lstatSync(home, { throwIfNoEntry: false })?.isDirectory()) continue;
        try { sealAbandonedHome(home); }
        catch (error) { sealError ??= error; }
      }
    } finally { fs.rmSync(grade, { recursive: true, force: true }); }
  }
  fs.rmSync(path.join(runDir, '.grading.lock'), { force: true });
  return sealError;
}

function missingVerdict(dir: string, state: RunState) {
  return state.hasVerdict && !(checkedDirectory(path.join(dir, 'verdict')) &&
    fs.lstatSync(path.join(dir, 'verdict/results.json'), { throwIfNoEntry: false }));
}

function restoreVerdict(dir: string, state: RunState) {
  // Renaming the report and publishing state.json are separate atomic writes.
  const pending = state.pendingVerdictSha256;
  delete state.pendingVerdictSha256;
  const interruptedRepair = Object.values(state.arms).some(arm => arm.reworkIntegrityFailure);
  function read(folder?: string, digest = state.verdictSha256) {
    const verdictSha256 = folder || interruptedRepair ? digest : undefined;
    const report = readSavedVerdict(dir, { ...state, verdictSha256 }, folder);
    if (canonical(report.provenance.resumedFrom) !== canonical(state.resumedFrom)) throw new Error('Different delivery attempt.');
    return report;
  }
  function publish(report: ReturnType<typeof read>) {
    state.hasVerdict = true;
    state.verdictSha256 = report.verdictSha256;
    state.optionalChecks = report.optionalChecks;
  }
  function priorVerdict() {
    const history = checkedDirectory(path.join(dir, 'verdict-history'));
    if (!history) return;
    const backups = fs.readdirSync(history, { withFileTypes: true }).filter(e => e.isDirectory())
      .map(e => path.join(history, e.name))
      .map(folder => ({ folder, time: fs.lstatSync(path.join(folder, 'results.json'), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
      .sort((a, b) => b.time - a.time);
    for (const { folder } of backups) {
      try { return { folder, report: read(folder) }; }
      catch { /* Keep looking for the last published digest. */ }
    }
  }
  if (missingVerdict(dir, state)) {
    const prior = priorVerdict();
    if (!prior) return clear();
    replaceVerdict(dir, prior.folder);
    return publish(prior.report);
  }
  if (!checkedDirectory(path.join(dir, 'verdict'))) return;
  try { return publish(read()); }
  catch {
    // A damaged repair cannot fall back to an unpinned digest. Require both
    // the archived publication and the intent saved before the directory swap.
    if (interruptedRepair && pending && state.hasVerdict && state.verdictSha256) {
      const prior = priorVerdict();
      if (prior) {
        try {
          const next = read(undefined, pending);
          if (Object.keys(state.arms).every(id => canonical(prior.report.arms[id].rework) === canonical(next.arms[id].rework)))
            return publish(next);
        } catch { /* Incomplete or unrelated replacement. */ }
      }
    }
    if (state.hasVerdict) clear();
  }
  function clear() {
    state.hasVerdict = false;
    delete state.verdictSha256;
  }
}

function needsRecovery(dir: string, state: RunState) {
  return ['gating', 'running', 'grading'].includes(state.status) || missingVerdict(dir, state) ||
    (isTerminalRun(state) && Object.values(state.arms).some(arm =>
      (state.status === 'cancelled' && arm.status === 'pending') || ['onboarding', 'running'].includes(arm.status) ||
      [arm.onboarding, ...arm.tasks].some(step => step.pendingQuestion || isActiveStep(step)))) ||
    fs.readdirSync(dir).some(name => name === '.run.lock' || name === '.grading.lock' ||
      groupRecord.test(name) || gradeDirectoryPattern.test(name));
}

function staleCreation(state: RunState) {
  return !state.suiteId && state.status === 'created' && Date.now() - Date.parse(state.createdAt) > 60_000;
}

// Called only under .owner.lock. A live owner always takes precedence over stale state.
function reconcile(store: RunStore, id: string, startingWorker = false, checkCreated = false) {
  const dir = store.runDir(id);
  const foreground = foregroundOwner(dir);
  if (foreground) return foreground;
  const worker = workerRecord(store, id);
  if (worker && livePid(worker.pid)) {
    if (startingWorker && worker.pid === process.pid) return;
    return 'running';
  }
  const state = store.loadState(id);
  if (!state) throw new Error(`Run not found: ${id}`);
  const abandoned = checkCreated && staleCreation(state);
  if (!worker && !abandoned && !needsRecovery(dir, state)) return;
  return recoverAbandoned(store, state, !!worker, abandoned);
}

async function recoverAbandoned(store: RunStore, state: RunState, worker: boolean, abandoned: boolean) {
  const id = state.runId, dir = store.runDir(id);
  try { await stopAbandonedGroups(dir); }
  finally {
    sealAbandonedHome(state.codexHomeDir);
    if (state.isolationMode === 'docker') cleanupRunContainers(id);
  }
  const reason = worker ? 'The worker stopped unexpectedly.' :
    abandoned ? 'Run was interrupted before dispatch.' : state.status === 'grading' ? 'Grading was interrupted.' : 'Run was interrupted.';
  settleInterrupted(state, reason + ' Retry from the last verified checkpoint.', dir);
  store.publishRunStatus(state, { error: state.error });
  const sealError = clearAbandonedGrading(dir);
  fs.rmSync(path.join(dir, '.run.lock'), { force: true });
  if (worker) clearDeadWorker(store, id);
  if (sealError) throw sealError;
}

export async function recoverForeground(studio: BenchOrchestrator, run: RunState) {
  const id = run.runId;
  const dir = studio.store.runDir(id);
  if (studio.isActive(id)) return true;
  if (!checkedDirectory(dir) || !needsRecovery(dir, run)) return false;
  return locked(path.join(dir, '.owner.lock'), async () => studio.isActive(id) || !!await reconcile(studio.store, id));
}

export async function withRunOwner<T>(store: RunStore, id: string, kind: 'run' | 'grade' | 'autoGrade', work: () => Promise<T>, signal?: AbortSignal) {
  const dir = store.runDir(id);
  if (!checkedDirectory(dir)) throw new Error(`Run not found: ${id}`);
  const { done } = await locked(path.join(dir, '.owner.lock'), async () => {
    signal?.throwIfAborted();
    if (kind === 'autoGrade') {
      if (ownerPid(dir, '.run.lock') !== process.pid) throw new Error('Run ownership changed.');
    } else {
      // On the uncontended path install the run's cancellation handler before
      // yielding to the caller. Only an abandoned owner needs asynchronous cleanup.
      const busy = reconcile(store, id, kind === 'run');
      if (busy instanceof Promise) {
        await busy;
        signal?.throwIfAborted();
      } else if (busy) {
        throw new Error(kind === 'grade' && busy === 'grading' ? 'Grading is already active.' : 'The run is already active.');
      }
    }
    const file = path.join(dir, kind === 'run' ? '.run.lock' : '.grading.lock');
    fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
    // Publish ownership before starting, but release .owner.lock before waiting for delivery or grading.
    return { done: managedRun.run(dir, work).finally(() => fs.unlinkSync(file)) };
  }, undefined, signal);
  return done;
}

export async function recoverWorker(studio: BenchOrchestrator, id: string) {
  const { store } = studio;
  const existing = workerRecord(store, id);
  if (!existing) {
    if (!orphanSocketExists(store, id)) return false;
    return locked(path.join(store.runDir(id), '.owner.lock'), async () => {
      if (workerRecord(store, id)) return true;
      await clearOrphanSocket(store, id);
      return false;
    });
  }
  if (await contactWorker(store, id)) return true;
  if (livePid(existing.pid)) throw new Error('Cannot establish exclusive ownership of this run.');
  return locked(path.join(store.runDir(id), '.owner.lock'), async () => {
    const m = workerRecord(store, id);
    if (!m) return false;
    if (m.cancelToken !== existing.cancelToken || livePid(m.pid) || studio.isActive(id)) return true;
    return !!await reconcile(store, id);
  });
}

// Wait for authenticated socket readiness, never for completion of the exam.
// The release lock protects both snapshot publication and the ownership handoff.
export async function dispatch(studio: BenchOrchestrator, id: string, action: WorkerAction, options: RetryOptions & ResumeOptions = {}) {
  const suiteId = action !== 'start' && studio.store.loadState(id)?.suiteId;
  if (!suiteId) return startWorker(studio, id, action, options);
  const file = studio.store.suitePath(suiteId);
  return locked(path.join(path.dirname(file), suiteId + '.lock'), async () => {
    const plan = suiteSlots(studio, suiteId, file);
    if (!plan?.entries.some(r => r?.runId === id)) throw new CatalogError('Missing suite membership.', 409);
    if (plan.free <= 0) throw new CatalogError('No free concurrency slot in this suite.', 409, 'suite_busy');
    await startWorker(studio, id, action, action === 'resume' ? options :
      { ...options, autoGrade: options.autoGrade ?? plan.receipt.autoGrade });
  }, 120000);
}

const reservation = z.object({ token: z.string().uuid(), owner: z.number().int().positive() }).strict();

export function matchesLaunch(dir: string, token: string, owner: number) {
  const launch = reservation.optional().parse(readLocalJson(path.join(dir, '.launch.json'), 256));
  return launch?.token === token && launch.owner === owner;
}

// Only the dispatcher can transfer a reservation to a worker, after ping.
// No probes or run mutations may start before the worker claims it.
export function claimLaunch(dir: string, token: string) {
  return locked(path.join(dir, '.owner.lock'), () => {
    if (!matchesLaunch(dir, token, process.pid)) return false;
    fs.unlinkSync(path.join(dir, '.launch.json'));
    return true;
  });
}

async function startWorker(studio: BenchOrchestrator, id: string, action: WorkerAction, options: RetryOptions & ResumeOptions) {
  const { store, studioRoot: root } = studio;
  if (await recoverWorker(studio, id)) throw new Error('The run is already active.');
  return underReleaseLock(root, () => locked(path.join(store.runDir(id), '.owner.lock'), async () => {
    if (studio.isActive(id) || await reconcile(store, id)) throw new Error('The run is already active.');
    const state = store.loadState(id);
    if (!state ||
      (action === 'start' ? state.status !== 'created' : action === 'resume' ? state.status !== 'paused' :
        !['failed', 'cancelled'].includes(state.status))) throw new Error('The run cannot be started.');
    if (action === 'retry') retryTargets(store, state, options);
    if (action === 'resume') resumeTargets(state, options);
    const pinned = action === 'start' && state.releaseId && checkedDirectory(releasePath(root, state.releaseId));
    const source = pinned || installation;
    const release = pinWorkerRelease(root, source);
    const code = releasePath(root, release.releaseId);
    if (action === 'start' && state.execution?.releaseId !== release.releaseId) throw new Error('The prepared engine is no longer available.');
    const args = [path.join(code, 'dist/run-worker.js'), '--run-id', id, '--data-dir', root, '--release-id', release.releaseId,
      '--action', action, '--options', JSON.stringify((action === 'resume' ? resumeRequest : launchOptions).parse(options))];
    if (fs.existsSync(studio.tracksRoot)) args.push('--tracks-dir', studio.tracksRoot);
    if (studio.registryFile) args.push('--registry', studio.registryFile);
    const dir = store.runDir(id), file = path.join(dir, '.launch.json'), token = randomUUID();
    writeLocalFile(file, JSON.stringify({ token, owner: process.pid }), false);
    let child: ReturnType<typeof launchDetached> | undefined;
    let confirmed = false;
    try {
      child = launchDetached(code, args, token, { workflowsDir: studio.workflows.external });
      while (performance.now() < child.deadline) {
        await wait(35);
        const receipt = workerRecord(store, id);
        if (receipt && receipt.pid === child.pid && receipt.releaseId === release.releaseId && await contactWorker(store, id)) {
          writeLocalFile(file, JSON.stringify({ token, owner: receipt.pid }), false);
          confirmed = true;
          return;
        }
        if (!child.alive()) break;
      }
    } finally {
      if (!confirmed) {
        try { fs.rmSync(file, { force: true }); }
        finally {
          if (child) {
            await child.terminate();
            if (workerRecord(store, id)?.pid === child.pid) clearDeadWorker(store, id);
            await clearOrphanSocket(store, id);
          }
        }
      }
    }
    if (!hasWorker(store, id)) interruptRun(studio, id, 'The run worker could not start.');
    throw new Error('The run worker did not confirm startup. Check its status.');
  }));
}

const queue = z.object({ suiteId: z.string().uuid(), runIds: z.array(SafeIdSchema).min(1),
  parallel: z.number().int().min(1).max(12), autoGrade: z.boolean() });
export function suiteReceipt(studio: BenchOrchestrator, id: string, file = studio.store.suitePath(id)) {
  const receipt = queue.optional().parse(readLocalJson(file, suiteReceiptLimit));
  if (!receipt) return;
  if (receipt.suiteId !== id) throw new Error('Suite identity changed.');
  return receipt;
}
export function retryAutoGrade(studio: BenchOrchestrator, state: RunState, override?: boolean) {
  if (override !== undefined) return override;
  if (!state.suiteId) return state.autoGrade ?? true;
  const receipt = suiteReceipt(studio, state.suiteId);
  if (!receipt?.runIds.includes(state.runId)) throw new Error('Missing suite membership.');
  return receipt.autoGrade;
}

function suiteSlots(studio: BenchOrchestrator, id: string, file: string) {
  const receipt = suiteReceipt(studio, id, file);
  if (!receipt) return;
  const entries = receipt.runIds.map(r => studio.store.loadState(r));
  if (entries.some(r => !r || r.suiteId !== id)) throw new Error('Unexpected run in suite.');
  const owned = entries.filter(r => r && ((!isTerminalRun(r) && r.status !== 'created' && r.status !== 'paused') ||
    studio.isActive(r.runId) || hasWorker(studio.store, r.runId) || foregroundOwner(studio.store.runDir(r.runId))));
  return { receipt, entries, free: receipt.parallel - owned.length };
}

export function queuedMember(studio: BenchOrchestrator, state: RunState) {
  const { runId, suiteId } = state;
  // loadState verifies published suite membership. A worker can still be starting its socket.
  return state.status === 'created' && !!suiteId && !studio.isActive(runId) && !workerRecord(studio.store, runId) &&
    !foregroundOwner(studio.store.runDir(runId));
}

export async function cancelQueued(studio: BenchOrchestrator, candidate: RunState) {
  const { runId, suiteId } = candidate;
  if (!suiteId || candidate.status !== 'created') return false;
  const { store } = studio;
  const file = store.suitePath(suiteId);
  return locked(path.join(path.dirname(file), suiteId + '.lock'), () =>
    locked(path.join(store.runDir(runId), '.owner.lock'), () => {
      const state = store.loadState(runId);
      if (!state || state.suiteId !== suiteId || !queuedMember(studio, state)) return false;
      state.status = 'cancelled';
      state.finishedAt = new Date().toISOString();
      for (const arm of Object.values(state.arms)) {
        arm.exitReason = 'stopped_by_operator';
        arm.unstarted = true;
        arm.status = 'cancelled';
        arm.finishedAt = state.finishedAt;
        for (const step of [arm.onboarding, ...arm.tasks]) step.status = 'cancelled';
      }
      store.publishRunStatus(state);
      return true;
    }), 120000);
}

export async function fillSuite(studio: BenchOrchestrator, id: string) {
  z.string().uuid().parse(id);
  const file = studio.store.suitePath(id);
  await locked(path.join(path.dirname(file), id + '.lock'), async () => {
    const plan = suiteSlots(studio, id, file);
    if (!plan) return;
    const { receipt, entries } = plan;
    let { free } = plan;
    for (const state of entries) {
      if (free <= 0) break;
      if (state?.status !== 'created') continue;
      const current = studio.store.loadState(state.runId);
      if (!current || current.suiteId !== id || !queuedMember(studio, current)) continue;
      try {
        await dispatch(studio, state.runId, 'start', { autoGrade: receipt.autoGrade });
      } catch {
        // A worker can own its slot before its startup acknowledgement arrives.
        if (!hasWorker(studio.store, state.runId)) {
          interruptRun(studio, state.runId, 'The suite worker could not start this run.');
          continue;
        }
      }
      free--;
    }
  }, 120000);
}
export async function recoverWorkspace(studio: BenchOrchestrator, initial = true) {
  const queues = new Set<string>();
  let incomplete = false;
  for (const run of studio.store.listRuns()) {
    try {
      const record = workerRecord(studio.store, run.runId);
      if (!record || initial || !livePid(record.pid)) {
        if (await recoverWorker(studio, run.runId)) continue;
      }
      if (!record && staleCreation(run) && !studio.isActive(run.runId)) {
        await locked(path.join(studio.store.runDir(run.runId), '.owner.lock'), async () => {
          if (!studio.isActive(run.runId)) await reconcile(studio.store, run.runId, false, true);
        });
      } else if (!record) await recoverForeground(studio, run);
      if (run.suiteId && run.status === 'created' && !record) queues.add(run.suiteId);
    } catch { incomplete = true; } // An unresponsive worker retains ownership.
  }
  const root = checkedDirectory(path.join(studio.studioRoot, 'debug-replays'));
  if (root) {
    const store = new RunStore(root);
    for (const id of store.runIds()) {
      if (!/^debug-[a-f0-9-]{36}$/.test(id)) continue;
      try {
        const dir = store.runDir(id);
        if (!fs.existsSync(path.join(dir, '.run.lock'))) continue;
        await locked(path.join(dir, '.owner.lock'), async () => { await reconcile(store, id); });
      } catch { incomplete = true; }
    }
  }
  for (const id of queues) {
    try { await fillSuite(studio, id); }
    catch { incomplete = true; } // Continue with independent queues before reporting failure.
  }
  if (initial) await autoCollect(studio.studioRoot);
  if (incomplete) throw new Error('Some workers or suite queues could not be reconciled.');
}
