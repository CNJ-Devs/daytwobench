import { DiagnosticError } from '../core/diagnostics.js';
import { defaultHarness } from '../core/harness-contract.js';
import { resumeRequest, resumeTargets, retryAutoGrade, retryTargets, withRunOwner, type ResumeOptions, type RetryOptions } from './detached.js';
import { canPauseArm, initialChecks, isActiveStep, requireRunSequence, runPauseReason } from '../core/run-progress.js';
import { displayPath } from '../core/public-output.js';
import { foregroundOwner } from '../core/ownership-lock.js';
import { hasWorker } from '../core/worker-channel.js';
import { engineIdentity } from '../core/release-info.js';
import { archiveVerdict, loadDataRegistry, rememberExecution } from '../core/provenance.js';
import { armTokens, tokenLimit } from '../core/run-cost.js';
import { runModel } from '../core/models.js';
import { assertSet, catalogPins, checkPinned, checkReviewedCatalog, checkRevisions, hasKnowledge, reviewCatalog, reviewedRevisions, reviewedTrackDigest } from './compat-check.js';
import { captureCorrections, recordCorrection } from './branch-decision.js';
import { checkpointCli } from '../forge/runtime.js';
import { checkpoint, commitResume, interruptedUsage, pausedPoint, pendingArm, pendingRun, pendingTask, restorePoint, resumePoint, type ResumePoint } from './checkpoint.js';
import { CompatibilityError, poWarnings } from '../core/compatibility.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { setImmediate as yieldToControls } from 'node:timers/promises';
import { canEvaluate, recordHorizon } from '../grader/horizon.js';
import path from 'node:path';
import { WorkflowStore, snapshotWorkflow, isWorkflowAdapter } from '../adapters/declarative.js';
import { catalogTracks, resolveCatalogTrack, withSetWrite } from '../core/catalog.js';
import { ADAPTER_LIST, checkWorkflowTools, getAdapter, requireReadyAdapters, runAdapter } from '../adapters/registry.js';
import { prepareRunRuntime, resolveModels, runModelRunner } from '../core/model-runner.js';
import { ProfileStore } from '../core/profiles.js';
import { assertHarness, binaryHash, identifyRuntime, registeredHarness } from '../core/harness-runtime.js';
import { saveHarness } from '../core/harness-registry.js';
import { agentTransport, ensureAgentTransport } from '../core/transport.js';
import { ToolStore } from '../core/tools.js';
import { captureProtectedPaths } from '../core/protected-paths.js';
import { CatalogError, requireValid, type Pack } from '../core/packs.js';
import { sealIsolatedCodexHome, unchangedByRedaction } from '../core/codex-home.js';
import { analyzeRepoDocsAndAnchors, commitAllChanges, extractCommitMessage, gitHead, gitRaw, initRepoFromSeed } from '../core/git.js';
import { hashBuffer, seedDigest } from '../core/hash.js';
import { requireSameTrack, sameTrack } from '../core/track-identity.js';
import { catalogMounts } from '../core/workspace.js';
import { customRoot } from '../core/catalog.js';
import { resolveTracksRoot } from '../core/tracks.js';
import { forgeIntegrity, provisionForge, withForge } from '../forge/runtime.js';
import { verificationOwner } from '../grader/docker-offline.js';
import { deliverTask, startTask } from '../forge/delivery.js';
import { checkedDirectory } from '../core/safe-files.js';
import { RunStore } from '../core/store.js';
import { ExecutionOptionsSchema, RunConfigSchema, type ArmId, type ArmRunState, type ExecutionOptions,
  type PauseReason, type RunInput, type RunState } from '../core/types.js';
import { captureAssessment, loadExamManifest, runExamGate } from '../gate/exam-gate.js';
import { gradeRun, gradingPlan, type GradeRequest } from '../grader/runner.js';
import { checkProtectedFiles, effectivePolicy, failIntegrity, restoreRuntime, runStage, withArmSlots, type RuntimeDependencies, type Suspend } from './task-runtime.js';

function captureRunInputs(dir: string, studioRoot: string) {
  const seed: Pack = new Map();
  return { ...captureAssessment(dir, seed, studioRoot), seed };
}

// Use the same eligibility for tool preflight and automatic grading. A stopped
// delivery may only produce local scores for a completed sibling.
function automaticGrading(state: RunState, { skipHandoffQa, skipRework }: ExecutionOptions) {
  const arms = Object.values(state.arms);
  if (arms.some(arm => arm.status === 'paused')) return;
  const plan = gradingPlan({ skipHandoffQa, skipRework }, state);
  const stopped = arms.some(arm => arm.exitReason === 'stopped_by_operator' || arm.pauseRequested);
  if (stopped && (plan.runQa || plan.runRework || !arms.some(arm => arm.status === 'completed'))) return;
  return plan;
}

interface RunSource extends ReturnType<typeof captureRunInputs> {
  corrections?: ReturnType<typeof captureCorrections>;
  state: RunState;
}
interface RetryPlan extends RunSource {
  resume?: ResumeOptions;
  required: ArmId[];
  autoGrade: boolean;
  runQa: boolean;
  targetArms: ArmId[];
  points: Map<ArmId, ResumePoint | null>;
}

export class BenchOrchestrator {
  public readonly studioRoot: string;
  public readonly workflows: WorkflowStore;
  public readonly tracksRoot: string;
  public readonly store: RunStore;
  private deliveries = new Map<string, {
    controllers: Map<ArmId, AbortController>;
    resume: (options: ResumeOptions) => RunState;
  }>();
  private abortControllers = new Map<string, { controller: AbortController; state?: RunState }>();

  public readonly registryFile?: string;

  // Undefined inherits workspace defaults. Null is an explicitly resolved empty mount.
  constructor(studioRoot: string, tracksDir?: string | null, private readonly dependencies: RuntimeDependencies = {},
    workflowsDir?: string | null, store?: RunStore, registryFile: string | null | undefined = catalogMounts().registryFile) {
    this.registryFile = registryFile ?? undefined;
    if (registryFile) loadDataRegistry(registryFile);
    this.studioRoot = studioRoot;
    new ToolStore(studioRoot).registerPrivatePaths();
    this.workflows = new WorkflowStore(studioRoot, workflowsDir);
    this.tracksRoot = resolveTracksRoot(studioRoot, tracksDir);
    this.store = store ?? new RunStore(path.join(studioRoot, 'runs'));
  }

  public listTracks() { return catalogTracks(this.studioRoot, this.tracksRoot); }
  public trackDir(id: string) { return resolveCatalogTrack(this.studioRoot, this.tracksRoot, id); }
  public adapters() { return [...ADAPTER_LIST, ...this.workflows.list()]; }
  private armAdapter(state: RunState, id: ArmId) { return runAdapter(id, this.store.runDir(state.runId), state.workflowPins); }

  public async checkPinnedTools(state: RunState, signal?: AbortSignal) {
    signal?.throwIfAborted();
    await checkWorkflowTools(this.studioRoot, state.config.arms.map(id => this.armAdapter(state, id)), state.isolationMode, true, signal);
  }

  public async negotiateTransport(input: RunInput, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const config = RunConfigSchema.parse(input);
    if (config.isolationMode !== 'docker' && (config.harness ?? defaultHarness) === defaultHarness &&
        !this.dependencies.turnRunner && !this.dependencies.transport) {
      await ensureAgentTransport(this.studioRoot, { signal });
    }
  }

  public async checkLaunchTools(input: RunInput, signal?: AbortSignal, negotiate = true) {
    signal?.throwIfAborted();
    const config = RunConfigSchema.parse(input);
    if (input.expectedRevisions) checkReviewedCatalog(this, input, reviewCatalog(this));
    const extensions = this.workflows.list();
    await checkWorkflowTools(this.studioRoot, config.arms.map(id => getAdapter(id, extensions)), config.isolationMode, true, signal);
    if (negotiate) await this.negotiateTransport(config, signal);
  }

  private prepareRun(input: RunInput) {
    const config = RunConfigSchema.parse(input);
    const profile = new ProfileStore(this.studioRoot).get(config.profileId);
    if (input.taskTimeoutSec === undefined) config.taskTimeoutSec = profile.loopPolicy.taskTimeoutSec ?? 0;
    const { maxOuterTurns, idleStallMinutes } = effectivePolicy(config, profile);
    Object.assign(config, { maxOuterTurns, idleStallMinutes });
    const extensions = this.workflows.list();
    const adapters = requireReadyAdapters(this.studioRoot, config.arms,
      id => getAdapter(id, extensions), config.isolationMode);
    const harness = registeredHarness(this.studioRoot, config.harness);
    assertHarness(harness, config.isolationMode);
    const trackDir = this.trackDir(config.trackId);
    const trackDigest = reviewedTrackDigest(trackDir, input.expectedTrackDigest);
    const manifest = loadExamManifest(trackDir, config.trackId);
    assertSet(this.studioRoot, config, trackDir, manifest, adapters);
    const models = resolveModels(this.studioRoot, profile, config, harness, input.reasoningEffort);
    const seedIdentity = seedDigest(path.join(trackDir, manifest.seedDir));
    return { config, profile, adapters, trackDir, manifest, models, trackDigest, seedIdentity, harness };
  }

  public async planRun(input: RunInput) {
    await this.checkLaunchTools(input, undefined, false);
    const { config, profile, trackDir, manifest, trackDigest, seedIdentity } = this.prepareRun(input);
    const pins = { ...catalogPins(reviewCatalog(this), config), profile, seedIdentity };
    checkRevisions(input, pins);
    const gate = await runExamGate(trackDir, {
      studioRoot: this.studioRoot, expectedTrackId: config.trackId, skipLlmGate: true, staticOnly: true,
    });
    const identity = { trackId: manifest.trackId, trackVersion: manifest.trackVersion, trackDigest };
    if (gate.status === 'PASS') requireSameTrack(identity, gate);
    return {
      ...identity, seedIdentity, expectedRevisions: reviewedRevisions(pins), ready: gate.status === 'PASS', started: false,
      config: { ...config, autoGrade: input.autoGrade !== false, ...effectivePolicy(config, profile) },
      warnings: poWarnings({ ...manifest, hasKnowledge: hasKnowledge(trackDir, manifest) }, config.oracleEnabled, config.autoApproveEscalations),
      tasksPerArm: manifest.tasks.length, taskCount: config.arms.length * manifest.tasks.length,
      gate: { status: gate.status, staticOnly: true, checks: gate.checks.map(({ id, status }) => ({ id, status })) },
    };
  }

  public createRun(input: RunInput, launchReceipt?: RunState['launchReceipt']) {
    return this.createRuns([input], { launchReceipt }, ([state]) => state);
  }

  // Prepare all snapshots before publishing any state. The synchronous commit
  // writes the suite receipt last. Never withdraw a published or replaced directory.
  public createRuns<T>(inputs: RunInput[], metadata: Pick<RunState, 'launchReceipt' | 'suiteId'>,
    commit: (states: RunState[]) => T): T {
    return withSetWrite(this.studioRoot, () => this.publishRuns(inputs, metadata, commit));
  }

  private publishRuns<T>(inputs: RunInput[], metadata: Pick<RunState, 'launchReceipt' | 'suiteId'>,
    commit: (states: RunState[]) => T): T {
    const drafts = new Map<string, fs.Stats>();
    try {
      const states = inputs.map(input => {
        const prepared = this.prepareRun(input);
        const created = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const runId = `${prepared.config.trackId}-${created}-${crypto.randomBytes(3).toString('hex')}`;
        const { config, manifest, harness, profile } = prepared;
        const ids = [runId, config.trackId, manifest.trackVersion, ...config.arms, harness.id, config.profileId,
          config.model, config.judgeModel, profile.owner.model, profile.router.model, config.cohortId];
        requireValid(ids.every(id => id === undefined || unchangedByRedaction(id)),
          'A run identifier conflicts with a local credential. Choose another identifier.');
        const dir = this.store.runDir(runId);
        fs.mkdirSync(dir, { mode: 0o700 });
        drafts.set(runId, fs.lstatSync(dir));
        const state = this.initialState(runId, dir, prepared);
        checkRevisions(input, state);
        return { ...state, autoGrade: input.autoGrade ?? true, ...metadata };
      });
      for (const state of states) this.store.saveState(state);
      return commit(states);
    } catch (error) {
      for (const [id, original] of drafts) {
        const dir = this.store.runDir(id);
        const current = fs.lstatSync(dir, { throwIfNoEntry: false });
        const marker = metadata.suiteId ? this.store.suitePath(metadata.suiteId) : this.store.statePath(id);
        if (!current || current.ino !== original.ino || current.dev !== original.dev ||
            fs.lstatSync(marker, { throwIfNoEntry: false })) continue;
        if (fs.readdirSync(dir).every(file => ['models', 'workflows', 'harness.json', 'state.json'].includes(file))) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
      throw error;
    }
  }

  private initialState(runId: string, runDir: string, prepared: ReturnType<BenchOrchestrator['prepareRun']>): RunState {
    const { config, profile, adapters, manifest, models, trackDigest, harness } = prepared;
    const workflowPins: Record<string, string> = {};
    const arms: Record<string, ArmRunState> = {};
    for (const adapter of adapters) {
      const armId = adapter.id;
      if (isWorkflowAdapter(adapter)) workflowPins[armId] = snapshotWorkflow(adapter, runDir);
      const repoDir = path.join(runDir, 'arms', armId, 'repo');
      arms[armId] = pendingArm(armId, adapter, repoDir, manifest.tasks.map(pendingTask));
    }

    const state: RunState = {
      runId, ...pendingRun(runDir, manifest), execution: engineIdentity(),
      customModels: models.customModels,
      trackDigest, seedIdentity: prepared.seedIdentity, workflowPins, modelPins: models.save(runDir), ...saveHarness(runDir, harness),
      optionalChecks: initialChecks(config),
      config,
      profile,
      isolationMode: config.isolationMode,
      agentTransport: config.isolationMode === 'docker' || harness.id !== defaultHarness
        ? 'exec' : this.dependencies.transport ?? agentTransport(this.studioRoot),
      gateStatus: config.skipGate ? 'SKIPPED' : null,
      arms,
    };

    if (state.agentTransport === 'app-server' && !this.dependencies.turnRunner) {
      // Recheck approval after hashing so the queued worker must use the approved binary.
      const digest = binaryHash(harness);
      if (!digest || agentTransport(this.studioRoot) !== 'app-server')
        throw new CompatibilityError([{ code: 'harness_unavailable', detail: 'Native runtime changed during launch.' }]);
      state.harnessRuntimeDigest = digest;
    }
    state.releaseId = state.execution!.releaseId;
    const costs = Object.entries(state.modelPins).flatMap(([id]) => {
      const price = runModel(runDir, state, id).pricing;
      return price ? [[id, price] as const] : [];
    });
    if (costs.length) state.pricing = Object.fromEntries(costs);
    return state;
  }

  private evaluate(runId: string, abortSignal: AbortSignal, options: GradeRequest, automatic = false,
    corrections?: RunSource['corrections']) {
    return gradeRun({
      ...options, runId, abortSignal, corrections, store: this.store, dependencies: this.dependencies,
      studioRoot: this.studioRoot, tracksRoot: this.tracksRoot, registryFile: this.registryFile,
      workflowsDir: this.workflows.external ?? null,
    }, automatic);
  }

  public async grade(runId: string, options: GradeRequest = {}, client?: AbortSignal) {
    client?.throwIfAborted();
    if (this.isActive(runId)) throw new Error('This run is already active.');
    const controller = new AbortController();
    this.abortControllers.set(runId, { controller });
    const signal = client ? AbortSignal.any([client, controller.signal]) : controller.signal;
    try {
      return await this.evaluate(runId, signal, options);
    } catch (error) {
      if (signal.aborted) {
        if ((error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException)) &&
            error.name === 'AbortError') throw error;
        throw new DOMException('This operation was aborted', 'AbortError');
      }
      throw error;
    } finally { this.abortControllers.delete(runId); }
  }

  // Detached workers outlive the control plane, but still protect their tracks.
  public hasLocalRuns() { return this.abortControllers.size > 0; }

  public hasActiveRuns(trackId?: string) {
    return (!trackId && this.hasLocalRuns()) || this.store.runUsage(trackId, id => this.isActive(id)).active;
  }

  public isToolInUse(toolId: string) {
    const inUse = (store: RunStore) => store.runIds().some(runId => {
      const dir = store.runDir(runId);
      if (!foregroundOwner(dir) && !(store === this.store && (this.isActive(runId) || hasWorker(store, runId)))) return false;
      const state = store.loadState(runId);
      return !!state && Object.keys(state.workflowPins ?? {}).some(id => {
        const adapter = runAdapter(id, dir, state.workflowPins);
        return isWorkflowAdapter(adapter) && adapter.workflow.runtime?.tools?.some(t => t.id === toolId);
      });
    });
    const replays = checkedDirectory(path.join(this.studioRoot, 'debug-replays'));
    return inUse(this.store) || !!replays && inUse(new RunStore(replays));
  }

  public isActive(runId: string) {
    return this.abortControllers.has(runId);
  }

  public cancelArm(runId: string, armId: string) {
    const controller = this.deliveries.get(runId)?.controllers.get(armId);
    const arm = this.abortControllers.get(runId)?.state?.arms[armId];
    if (!arm || !controller || controller.signal.aborted || arm.status === 'paused') return false;
    delete arm.pauseRequested;
    controller.abort(new Error('Stopped by operator.'));
    return true;
  }

  public pauseArm(runId: string, armId: ArmId) {
    const state = this.abortControllers.get(runId)?.state;
    const controller = this.deliveries.get(runId)?.controllers.get(armId);
    if (!state || !controller || controller.signal.aborted) return false;
    const arm = state.arms[armId];
    if (!canPauseArm(state, arm)) return false;
    if (arm.status === 'pending') this.parkArm(state, arm, 'operator');
    else if (!arm.pauseRequested) {
      arm.pauseRequested = true;
      this.store.publishArmStatus(state, arm, { pauseRequested: true });
    }
    return true;
  }

  public pauseRun(runId: string) {
    const ids = this.deliveries.get(runId)?.controllers.keys();
    if (!ids) return false;
    let accepted = false;
    for (const id of ids) if (this.pauseArm(runId, id)) accepted = true;
    return accepted;
  }

  private parkArm(state: RunState, arm: ArmRunState, reason: PauseReason) {
    delete arm.pauseRequested;
    arm.pauseReason = reason;
    arm.status = 'paused';
    arm.finishedAt = null;
    arm.error = null;
    recordHorizon(arm);
    this.store.publishArmStatus(state, arm, { pauseReason: reason, exitReason: arm.exitReason });
  }

  public cancelRun(runId: string): boolean {
    const active = this.abortControllers.get(runId);
    if (!active) return false;
    active.controller.abort();
    // A manual grade restores the previous verdict or publishes cancellation after its turn drains.
    if (!active.state) return true;
    const st = this.store.loadState(runId);
    if (st) {
      active.state.status = st.status = 'cancelled';
      active.state.finishedAt = st.finishedAt = new Date().toISOString();
      this.store.publishRunStatus(st);
    }
    return true;
  }

  private loadRunSource(runId: string): RunSource {
    const state = this.store.loadState(runId);
    if (!state) throw new Error(`Run not found: ${runId}`);
    const trackDir = this.trackDir(state.trackId);
    const source = captureRunInputs(trackDir, this.studioRoot);
    if (!sameTrack(state, { ...source.manifest, trackDigest: source.trackDigest }) ||
        state.seedIdentity && state.seedIdentity !== seedDigest(source.seed)) {
      throw new DiagnosticError('error.changedTrack');
    }
    requireRunSequence(state, source.manifest);
    return { state, ...source };
  }

  private prepareRetry(runId: string, opts: RetryOptions, resume?: ResumeOptions, live?: RunSource): RetryPlan {
    if (!live && this.isActive(runId)) throw new Error(`Run ${runId} is still active; cancel it before retrying.`);
    const source = live ?? this.loadRunSource(runId);
    const { state, manifest } = source;
    if (resume && !live && state.status !== 'paused') throw new CatalogError('The run is not paused.', 409);
    const targetArms = resume ? resumeTargets(state, resume) : retryTargets(this.store, state, opts);
    const checks = resume && !live ? state.continuation ?? opts : opts;
    const autoGrade = retryAutoGrade(this, state, checks.autoGrade);
    // The reset removes integrity failures only for the arms being retried.
    const retained = state.integrityFailures?.filter(reason => !targetArms.some(id => reason.startsWith(id + '/')));
    const projected: RunState = { ...state, status: 'running', integrityFailures: retained, arms: { ...state.arms } };
    for (const id of targetArms) projected.arms[id] = {
      ...state.arms[id], status: 'completed', exitReason: undefined, pauseRequested: undefined,
    };
    const plan = autoGrade && canEvaluate(projected) ? automaticGrading(projected, checks) : undefined;
    const required = plan?.runRework && targetArms.length ? state.config.arms : targetArms;
    checkPinned(this, state, manifest, required);
    if (opts.fromCheckpoint && opts.full) throw new Error('Choose a checkpoint or full retry.');
    const points = new Map(targetArms.map(id => [id, resume ? pausedPoint(state.arms[id]) : resumePoint(state.arms[id], opts)]));
    const count = state.branchedFrom && points.get(state.branchedFrom.armId)?.count;
    const corrections = captureCorrections(this.store, state, plan?.runRework ? 0 : count);
    return { ...source, corrections, targetArms, points, required, autoGrade, runQa: !!plan?.runQa, resume };
  }

  public async checkRetryTools(runId: string, opts: RetryOptions = {}, signal?: AbortSignal) {
    await this.preflightRetry(runId, opts, signal);
  }

  public async preflightRetry(runId: string, opts: RetryOptions = {}, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const plan = this.prepareRetry(runId, opts);
    await this.verifyRetryTools(plan, signal);
    return { autoGrade: plan.autoGrade, runQa: plan.runQa };
  }

  private async verifyRetryTools({ state, required }: RetryPlan, signal?: AbortSignal) {
    await checkWorkflowTools(this.studioRoot, required.map(id => this.armAdapter(state, id)), state.isolationMode, true, signal);
    requireReadyAdapters(this.studioRoot, required, id => this.armAdapter(state, id), state.isolationMode);
  }

  public retryRun(runId: string, opts: RetryOptions = {}, signal?: AbortSignal): Promise<RunState> {
    return withRunOwner(this.store, runId, 'run', async () => {
      const retry = this.prepareRetry(runId, opts);
      if (!retry.targetArms.length) return retry.state;
      return this.execute(retry, { ...opts, autoGrade: retry.autoGrade }, signal);
    }, signal);
  }

  public async preflightResume(runId: string, opts: ResumeOptions = {}, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const plan = this.prepareRetry(runId, {}, resumeRequest.parse(opts));
    await this.verifyRetryTools(plan, signal);
    return { runQa: plan.runQa };
  }

  public resumeActive(runId: string, opts: ResumeOptions = {}) {
    const delivery = this.deliveries.get(runId);
    if (!delivery) return false;
    delivery.resume(resumeRequest.parse(opts));
    return true;
  }

  // The current owner accepts a live arm into its queue. A settled run needs
  // new exclusive ownership and a freshly prepared isolated runtime.
  public async resumeRun(runId: string, opts: ResumeOptions = {}, signal?: AbortSignal): Promise<RunState> {
    signal?.throwIfAborted();
    const request = resumeRequest.parse(opts);
    const delivery = this.deliveries.get(runId);
    if (delivery) return delivery.resume(request);
    return withRunOwner(this.store, runId, 'run', async () => {
      const plan = this.prepareRetry(runId, {}, request);
      return this.execute(plan, { ...plan.state.continuation, autoGrade: plan.autoGrade }, signal);
    }, signal);
  }

  public executeRun(runId: string, opts: ExecutionOptions = {}, signal?: AbortSignal): Promise<RunState> {
    return withRunOwner(this.store, runId, 'run', async () => {
      const source = this.loadRunSource(runId);
      const { state, manifest } = source;
      if (this.isActive(runId) || state.status !== 'created') throw new Error('Only a new run can be started.');
      checkPinned(this, state, manifest, state.config.arms);
      requireReadyAdapters(this.studioRoot, state.config.arms, id => this.armAdapter(state, id), state.isolationMode);
      const corrections = captureCorrections(this.store, state);
      if (opts.autoGrade !== undefined && opts.autoGrade !== state.autoGrade) {
        state.autoGrade = opts.autoGrade;
        this.store.saveState(state);
      }
      return this.execute({ ...source, corrections }, opts, signal);
    }, signal);
  }

  private async openRuntime(state: RunState, runDir: string, gate = false, judge?: string) {
    // Use a private home so personal hooks and sessions stay outside the run.
    await identifyRuntime(state, runDir, !!this.dependencies.turnRunner);
    prepareRunRuntime(state, runDir, { stage: true, gate, judge });
  }

  private resetArms({ state: current, targetArms, points, resume }: RetryPlan, runDir: string) {
    // Keep the live owner's state untouched until the disk commit succeeds.
    // Running siblings retain their original arm and task references.
    const resumedFrom = [...current.resumedFrom ?? []];
    const state: RunState = { ...current, arms: { ...current.arms }, config: { ...current.config }, resumedFrom };
    // Every migration must be ready before replacing any of the shared verdict's inputs.
    const prepared = targetArms.map(armId => {
      const arm = state.arms[armId];
      const armDir = path.join(runDir, 'arms', armId);
      checkedDirectory(armDir);
      // Outside the live owner, tool probes and runtime setup can yield after preflight.
      const point = resume && state.status === 'paused' ? pausedPoint(arm) : points.get(armId) ?? null;
      if (!resume && point && !checkpointCli(arm, point.count, 'prepare')) throw new Error('Forge CLI checkpoint verification failed.');
      return { armId, arm, armDir, point };
    });
    const runLimit = resume?.maxTotalTokens !== undefined && !resume.armId && state.status === 'paused';
    if (runLimit) state.config.maxTotalTokens = resume.maxTotalTokens;
    rememberExecution(state, engineIdentity());
    state.releaseId = state.execution!.releaseId;
    for (const { armId, arm, point } of prepared) {
      resumedFrom.push({
        armId, taskId: point?.taskId, postCommit: point?.postCommit, timestamp: new Date().toISOString(), full: !point,
      });
      // Rebuild the suffix from its inputs. Never carry a previous attempt's result into a retry.
      const tasks = arm.tasks.map((task, index) => point && index < point.count ? task : pendingTask(task));
      const next = pendingArm(armId, arm, arm.repoDir, tasks, point ? arm : undefined);
      if (point) next.startedAt = arm.startedAt;
      if (resume) {
        const usage = interruptedUsage(arm, point);
        if (usage.usage.totalTokens || usage.routerUsage.totalTokens || usage.oracleUsage.totalTokens)
          next.interruptedUsage = usage;
        if (!runLimit) next.maxTotalTokens = resume.maxTotalTokens ?? arm.maxTotalTokens;
      }
      state.arms[armId] = next;
      state.integrityFailures = state.integrityFailures?.filter(reason => !reason.startsWith(armId + '/'));
    }
    state.finishedAt = null;
    state.pauseReason = undefined;
    state.continuation = undefined;
    state.hasVerdict = false;
    state.verdictSha256 = undefined;
    state.optionalChecks = initialChecks(state.config);
    state.status = 'running';
    state.error = null;
    const publish = () => {
      this.store.saveState(state);
      Object.assign(current, state);
    };
    if (resume) return commitResume(runDir, prepared, publish);
    // Invalidate the previous delivery before removing any history or receipts.
    publish();
    archiveVerdict(runDir);
    for (const { arm, armDir, point } of prepared) {
      if (point) restorePoint(arm, point);
      else fs.rmSync(armDir, { recursive: true, force: true });
    }
  }

  private async launchGate({ state, trackDir }: RunSource, runDir: string, abortSignal: AbortSignal) {
    if (state.config.skipGate) {
      state.gateStatus = 'SKIPPED';
      return;
    }
    // A branch has already cleared the full gate for this digest. Repeat only the static checks.
    const branch = state.branchedFrom && state.gateStatus === 'PASS';
    if (!branch) {
      state.status = 'gating';
      this.store.publishRunStatus(state);
    }
    const outputPath = path.join(runDir, 'gate-report.json');
    const gate = await runExamGate(trackDir, branch ? { studioRoot: this.studioRoot, outputPath, staticOnly: true, skipLlmGate: true, abortSignal } : {
      studioRoot: this.studioRoot,
      outputPath, abortSignal, codexHome: state.codexHomeDir, model: state.profile.owner.model,
      reasoningEffort: state.profile.owner.reasoningEffort, runner: runModelRunner(state, runDir, this.dependencies.turnRunner),
    });
    if (gate.status === 'PASS') requireSameTrack(state, gate);
    state.gateStatus = gate.status;
    this.store.emitEvent(state.runId, 'gate.done', gate);
    if (gate.status === 'BLOCKED') {
      if (branch) throw new Error('The current static gate rejected the branch.');
      const reasons = gate.findings.filter(f => f.severity === 'block').map(f => f.message);
      state.status = 'failed';
      state.error = displayPath('Pre-Launch Gate BLOCKED: ' + reasons.join('; '), [this.studioRoot, this.tracksRoot, trackDir]);
    }
  }

  private async execute(source: RunSource | RetryPlan, opts: ExecutionOptions, workerSignal?: AbortSignal): Promise<RunState> {
    const { state } = source;
    const { runId } = state;
    const runDir = this.store.runDir(runId);
    const retry = 'points' in source;
    let preparingRetry = retry;
    const controller = new AbortController();
    const signal = workerSignal ? AbortSignal.any([workerSignal, controller.signal]) : controller.signal;
    // A retry must be observable and cancellable even during the first asynchronous tool probe,
    // without overwriting the preserved terminal status before resetArms() commits.
    this.abortControllers.set(runId, retry ? { controller } : { controller, state });
    if (retry) {
      try {
        await this.verifyRetryTools(source, signal);
        signal.throwIfAborted();
      } catch (error) {
        this.abortControllers.delete(runId);
        if (signal.aborted) return this.store.loadState(runId) ?? state;
        throw error;
      }
    }
    try {
      const gate = !retry && !state.config.skipGate && !(state.branchedFrom && state.gateStatus === 'PASS');
      const qa = retry ? source.runQa : (opts.autoGrade ?? state.autoGrade ?? true) && !opts.skipHandoffQa && state.config.handoffQaEnabled;
      await this.openRuntime(state, runDir, gate, qa && source.manifest.graders.handoffQaFile ? state.config.judgeModel : undefined);
      // A cancellation during asynchronous setup must not erase the previous attempt.
      if (retry) {
        if (signal.aborted) return this.store.loadState(runId) ?? state;
        this.resetArms(source, runDir);
        preparingRetry = false;
        this.abortControllers.set(runId, { controller, state });
      } else {
        state.startedAt = new Date().toISOString();
        if (state.config.skipGate || !signal.aborted) await this.launchGate(source, runDir, signal);
        if (signal.aborted || state.gateStatus === 'BLOCKED') {
          state.finishedAt = new Date().toISOString();
          if (signal.aborted) {
            state.status = 'cancelled';
            this.settleCancelledArms(state);
            this.store.publishRunStatus(state);
          } else {
            this.store.publishRunStatus(state, { error: state.error });
          }
          return state;
        }
      }

      state.status = 'running';
      const ids = retry ? source.targetArms : state.config.arms;
      return await this.runArms(source, ids, signal, opts);
    } catch (error) {
      const latest = this.store.loadState(runId);
      if (preparingRetry && signal.aborted) return latest ?? state;
      const message = error instanceof Error ? error.message : retry ? 'Retry failed.' : String(error);
      if (latest && ['cancelled', 'failed', 'paused'].includes(latest.status) &&
          (preparingRetry || !retry || latest.finishedAt !== state.finishedAt)) {
        if (preparingRetry) {
          // Setup failed before the reset was published. Keep the original attempt,
          // including its cancellation status, runtime pins and verdict.
          latest.error = message;
          this.store.publishRunStatus(latest, { error: message });
        } else if (latest.status === 'cancelled' && (!retry || state.status === 'running') &&
            Object.values(latest.arms).some(a => a.status === 'pending' || (a.status === 'cancelled' && !a.exitReason))) {
          this.settleCancelledArms(latest);
          this.store.publishRunStatus(latest);
        }
        return latest;
      }
      // If saveState() committed the reset before throwing, record the failure on the published state
      // instead of overwriting it with the stale pre-reset snapshot.
      const target = preparingRetry && latest?.status === 'running' ? latest : state;
      target.status = signal.aborted ? 'cancelled' : 'failed';
      target.error = message;
      target.finishedAt = new Date().toISOString();
      if (signal.aborted) this.settleCancelledArms(target);
      this.store.publishRunStatus(target, { error: target.error });
      return target;
    } finally {
      this.abortControllers.delete(runId);
      sealIsolatedCodexHome(state.codexHomeDir);
    }
  }

  private async runArms(source: RunSource, ids: ArmId[], signal: AbortSignal, opts: ExecutionOptions) {
    const { state } = source;
    const controllers = new Map(ids.map(id => [id, new AbortController()]));
    const stop = (id: string) => {
      const arm = state.arms[id];
      delete arm.pauseRequested;
      delete arm.pauseReason;
      arm.exitReason = 'stopped_by_operator';
      this.interruptArm(arm, 'failed', 'Stopped by operator.');
      recordHorizon(arm);
      this.store.publishArmStatus(state, arm, { exitReason: arm.exitReason });
    };
    const listen = (id: ArmId, controller: AbortController) => {
      controller.signal.addEventListener('abort', () => {
        if (state.arms[id].status === 'pending') stop(id);
      }, { once: true });
    };
    for (const [id, controller] of controllers) listen(id, controller);
    try {
      await withArmSlots(ids, state.config.concurrency, signal, async (id, suspend) => {
        const local = controllers.get(id)!.signal;
        const combined = AbortSignal.any([signal, local]);
        // A queued pause needs no provisioning. A synchronous listener can
        // also resume the arm as soon as its checkpoint is published.
        const pending = () => state.arms[id].status === 'pending';
        while (!combined.aborted && pending()) {
          await this.runSingleArm(source, id, suspend, combined);
          if (local.aborted && !signal.aborted && state.arms[id].status !== 'completed') stop(id);
        }
        controllers.delete(id);
      }, submit => {
        this.deliveries.set(state.runId, { controllers, resume: request => {
          signal.throwIfAborted();
          const plan = this.prepareRetry(state.runId, opts, request, source);
          requireReadyAdapters(this.studioRoot, plan.required, id => this.armAdapter(state, id), state.isolationMode);
          this.resetArms(plan, this.store.runDir(state.runId));
          for (const id of plan.targetArms) {
            if (controllers.has(id)) continue;
            const controller = new AbortController();
            controllers.set(id, controller);
            listen(id, controller);
            submit(id);
          }
          this.store.publishRunStatus(state, { retryingArms: plan.targetArms });
          return state;
        } });
        // Listeners must be able to stop even the first queued arm.
        this.store.publishRunStatus(state, 'points' in source ? { retryingArms: ids } : undefined);
      });
    } finally {
      this.deliveries.delete(state.runId);
    }
    const arms = Object.values(state.arms);
    if (!signal.aborted) {
      for (const arm of arms) recordHorizon(arm);
      const reason = runPauseReason(arms);
      if (reason) {
        state.status = 'paused';
        state.continuation = ExecutionOptionsSchema.parse(opts);
        state.pauseReason = reason;
        state.finishedAt = null;
        this.store.publishRunStatus(state);
        return state;
      }
      const grade = (state.integrityFailures?.length || (opts.autoGrade ?? state.autoGrade ?? true) && canEvaluate(state)) &&
        automaticGrading(state, opts);
      for (const arm of arms) delete arm.pauseRequested;
      this.store.saveState(state);
      if (grade) {
        const { skipHandoffQa, skipRework } = opts;
        await this.evaluate(state.runId, signal, { skipHandoffQa, skipRework }, true, source.corrections);
        return this.store.loadState(state.runId) ?? state;
      }
    }
    state.status = signal.aborted ? 'cancelled' : arms.every(a => a.status === 'completed') ? 'completed' : 'failed';
    state.error = arms.filter(a => a.status === 'failed').map(a => `${a.armId}: ${a.error}`).join(' | ') || null;
    state.finishedAt = new Date().toISOString();
    if (signal.aborted) this.settleCancelledArms(state);
    this.store.publishRunStatus(state);
    return state;
  }

  public async replayOne(state: RunState, taskId: string, signal: AbortSignal, prepare?: () => Promise<boolean | void>) {
    const dir = this.trackDir(state.trackId);
    const source = captureRunInputs(dir, this.studioRoot);
    const { manifest, trackDigest } = source;
    const task = manifest.tasks.find(t => t.id === taskId);
    if (!task || !state.runId || this.store.runsRoot !== path.join(this.studioRoot, 'debug-replays') ||
        state.config.arms.length !== 1 || !sameTrack(state, { ...manifest, trackDigest }) ||
        state.seedIdentity && state.seedIdentity !== seedDigest(source.seed)) throw new Error('Invalid isolated replay.');
    const corrections = captureCorrections(this.store, state);
    this.store.saveState(state);
    return withRunOwner(this.store, state.runId, 'run', async () => {
      const id = state.config.arms[0];
      try {
        signal.throwIfAborted();
        state.status = 'running';
        state.startedAt = new Date().toISOString();
        this.store.saveState(state);
        const provisioned = (await prepare?.()) === true;
        signal.throwIfAborted();
        await this.openRuntime(state, this.store.runDir(state.runId));
        await this.runSingleArm({ ...source, state, corrections, manifest: { ...manifest, tasks: [task] } }, id, async wait => wait(), signal, provisioned);
        const arm = state.arms[id];
        state.status = signal.aborted ? 'cancelled' : arm.status === 'completed' ? 'completed' : 'failed';
        state.finishedAt = new Date().toISOString();
        state.error = arm.error;
        this.store.saveState(state);
        return state;
      } catch (error) {
        state.status = signal.aborted ? 'cancelled' : 'failed';
        state.finishedAt = new Date().toISOString();
        state.error = signal.aborted ? 'Cancelled.' : 'Isolated replay failed.';
        this.store.saveState(state);
        throw error;
      } finally {
        sealIsolatedCodexHome(state.codexHomeDir);
      }
    }, signal);
  }

  // A worker cancelled during readiness can already have a verified branch prefix.
  public settleCancelledArms(state: RunState) {
    const finishedAt = state.finishedAt ?? new Date().toISOString();
    for (const arm of Object.values(state.arms)) {
      delete arm.pauseRequested;
      delete arm.pauseReason;
      if (arm.status === 'pending' || arm.status === 'paused') {
        if (!arm.startedAt && !arm.seedCommit && !arm.onboarding.postCommit && !fs.existsSync(arm.repoDir)) arm.unstarted = true;
        arm.status = 'cancelled';
        arm.exitReason ??= 'stopped_by_operator';
        arm.finishedAt ??= finishedAt;
        for (const step of [arm.onboarding, ...arm.tasks]) {
          delete step.pendingQuestion;
          if (step.status === 'pending' || isActiveStep(step)) step.status = 'cancelled';
        }
        recordHorizon(arm);
      } else if (arm.status === 'cancelled') {
        arm.exitReason ??= 'stopped_by_operator';
        arm.finishedAt ??= finishedAt;
        recordHorizon(arm);
      }
    }
  }

  private interruptArm(arm: ArmRunState, status: 'failed' | 'cancelled', error: string) {
    delete arm.pauseReason;
    arm.status = status;
    arm.error = error;
    arm.finishedAt = new Date().toISOString();
    // A local stop drains as cancelled before it becomes an early exit. Keep unrelated task failures intact.
    const drained = arm.exitReason === 'stopped_by_operator' ? 'cancelled' : 'failed';
    for (const step of [arm.onboarding, ...arm.tasks]) {
      if (!isActiveStep(step) && step.status !== drained) continue;
      step.status = status;
      step.error = error;
      delete step.pendingQuestion;
      if ('finishedAt' in step) step.finishedAt = arm.finishedAt;
    }
  }

  private async runSingleArm(
    { state, manifest, seed, knowledge, ticket, corrections }: RunSource,
    armId: ArmId,
    suspend: Suspend,
    abortSignal: AbortSignal,
    provisioned = false,
  ) {
    const armState = state.arms[armId];
    const runDir = this.store.runDir(state.runId);
    const armDir = path.join(runDir, 'arms', armId);
    const promptsDir = path.join(armDir, 'prompts');
    const rawDir = path.join(armDir, 'raw');
    const lastDir = path.join(armDir, 'last');

    try {
      const adapter = this.armAdapter(state, armId);
      requireReadyAdapters(this.studioRoot, [armId], () => adapter, state.isolationMode);
      for (const dir of [promptsDir, rawDir, lastDir]) checkedDirectory(dir, true);
      const ctx = { abortSignal, studioRoot: this.studioRoot, runDir, armDir, repoDir: armState.repoDir, isolationMode: state.isolationMode };
      const runtime = { state, store: this.store, ctx, armId, manifest, knowledge, suspend, abortSignal, dependencies: this.dependencies };
      if (armState.onboarding.status !== 'passed') {
        armState.status = 'onboarding';
        armState.startedAt = new Date().toISOString();
        armState.onboarding.status = 'running';
        this.store.publishArmStatus(state, armState);

        const seedCommit = initRepoFromSeed(seed, armState.repoDir);
        armState.seedCommit = seedCommit;
        if (manifest.protectedPaths.length) armState.protectedBaseline = captureProtectedPaths(armState.repoDir, manifest.protectedPaths);
        const beforeDocs = analyzeRepoDocsAndAnchors(armState.repoDir);

        provisionForge(ctx);
        let prov;
        try {
          prov = withForge(ctx, await adapter.provision(ctx, manifest.protectedPaths));
        } finally {
          // Even a failing initial provisioning command may already have modified protected files.
          try { checkProtectedFiles(state, manifest, armId, undefined, armState.repoDir); }
          catch (error) {
            failIntegrity(state, armState, 'baseline', (error as Error).message);
            this.store.saveState(state);
            throw error;
          }
        }
        armState.onboarding.provisioningMs = prov.provisioningMs;
        armState.onboarding.binIntegrityBefore = [...prov.integrity, forgeIntegrity(ctx)];

        const onboardingPrompt = adapter.buildOnboardingPrompt(ctx, manifest);
        armState.onboarding.promptSha256 = hashBuffer(onboardingPrompt);
        fs.writeFileSync(path.join(promptsDir, 'onboarding.txt'), onboardingPrompt, 'utf8');

        const obRes = await runStage({ ...runtime, taskId: 'onboarding' }, {
          addDirs: prov.addDirs, env: prov.env, toolBoundary: prov.toolBoundary, initialPrompt: onboardingPrompt,
          ticketText: `Repository setup for ${manifest.title}`,
          rawJsonlPath: path.join(rawDir, 'onboarding.jsonl'),
          lastMessagePath: path.join(lastDir, 'onboarding.md'),
        });

        armState.onboarding.routerUsage = obRes.routerUsage;
        armState.onboarding.usage = obRes.usage;
        if (gitHead(armState.repoDir) !== seedCommit) throw new Error('Onboarding changed Git history.');
        if (obRes.ok) {
          const msg = extractCommitMessage(obRes.finalMessage, `chore(${armId}): stage1 onboarding`);
          armState.onboarding.postCommit = commitAllChanges(armState.repoDir, msg, true, prov.mountedFiles);
        } else {
          armState.onboarding.postCommit = gitHead(armState.repoDir);
        }
        armState.onboarding.binIntegrityAfter = [...adapter.verifyIntegrity(ctx), forgeIntegrity(ctx)];
        const afterDocs = analyzeRepoDocsAndAnchors(armState.repoDir);
        const changes = gitRaw(armState.repoDir, ['diff', '--no-renames', '--no-ext-diff', '--diff-filter=AD',
          '--name-status', '-z', seedCommit, armState.onboarding.postCommit, '--']).split('\0');
        for (let i = 0; i < changes.length; i += 2) {
          if (changes[i] === 'A') armState.onboarding.trackedFilesAdded++;
          if (changes[i] === 'D') armState.onboarding.trackedFilesDeleted++;
        }
        armState.onboarding.activeMdDelta = afterDocs.activeMdLines - beforeDocs.activeMdLines;
        armState.onboarding.metaOrSpecMdDelta = afterDocs.specOrArchiveMdLines - beforeDocs.specOrArchiveMdLines;
        armState.onboarding.skillMdDelta = afterDocs.skillMdLines - beforeDocs.skillMdLines;

        if (!obRes.ok && !abortSignal.aborted && (armState.pauseReason || armState.exitReason === 'budget_exceeded')) {
          armState.onboarding.postCommit = null;
          armState.onboarding.status = 'pending';
          return this.parkArm(state, armState, armState.pauseReason ?? 'budget_exceeded');
        }
        if (!obRes.ok) {
          armState.onboarding.status = abortSignal.aborted ? 'cancelled' : 'failed';
          armState.onboarding.error = obRes.errors[0] ?? `Onboarding exited with error (seed=${seedCommit.slice(0, 7)})`;
          armState.status = armState.onboarding.status;
          if (armState.status === 'cancelled') armState.exitReason ??= 'stopped_by_operator';
          armState.error = armState.onboarding.error;
          armState.finishedAt = new Date().toISOString();
          this.store.publishArmStatus(state, armState, { error: armState.error });
          return;
        }

        armState.onboarding.status = checkpoint(armDir, armState.onboarding);
      } else if (armState.tasks.some(task => task.status !== 'passed')) {
        // Setup already owns a slot. A pause must drain it before this arm
        // becomes eligible for another continuation.
        armState.status = 'running';
        await restoreRuntime(runtime, adapter, undefined, provisioned);
      }
      armState.startedAt ??= new Date().toISOString();
      armState.status = 'running';
      this.store.publishArmStatus(state, armState);
      await yieldToControls();

      // Each task opens a clean session on the preceding merge.
      for (const task of manifest.tasks) {
        if (abortSignal.aborted) break;
        const rec = armState.tasks.find((t) => t.taskId === task.id)!;
        if (rec.status === 'passed') continue;
        if (armState.pauseRequested) return this.parkArm(state, armState, 'operator');
        const cap = tokenLimit(state, armState);
        if (cap && armTokens(armState) >= cap) {
          armState.exitReason = 'budget_exceeded';
          return this.parkArm(state, armState, 'budget_exceeded');
        }
        const ticketText = ticket(task.file);
        const started = startTask(ctx, task, ticketText);
        rec.issueId = started.issueId;
        const rt = withForge(ctx, adapter.getRuntimeEnv(ctx));
        const correction = corrections?.get(task.id);
        const prompt = adapter.buildTaskPrompt({ ...ctx, taskIssueId: started.issueId }, manifest, task, ticketText) + (correction?.supplement ?? '');
        fs.writeFileSync(path.join(promptsDir, `${task.id}.txt`), prompt, 'utf8');

        rec.status = 'running';
        rec.attempt += 1;
        rec.startedAt = new Date().toISOString();
        rec.lastActivityAt = rec.startedAt;
        rec.preCommit = started.baseSha;
        rec.ticketSha256 = hashBuffer(ticketText);
        rec.promptSha256 = hashBuffer(prompt);
        rec.binIntegrityBefore = [...adapter.verifyIntegrity(ctx), forgeIntegrity(ctx)];
        this.store.publishStepStatus(state, armId, rec, { attempt: rec.attempt });
        if (correction) recordCorrection(this.store, state.runId, armId, task.id, correction);

        const taskRes = await runStage({ ...runtime, taskId: task.id }, {
          addDirs: rt.addDirs, env: rt.env, toolBoundary: rt.toolBoundary,
          initialPrompt: prompt, ticketText: ticketText + (correction?.supplement ?? ''), branchDecision: correction,
          catalogRoots: [this.studioRoot, this.tracksRoot, this.workflows.external ?? undefined, customRoot(this.studioRoot)],
          rawJsonlPath: path.join(rawDir, `${task.id}.jsonl`),
          lastMessagePath: path.join(lastDir, `${task.id}.md`),
        });

        rec.routerUsage = taskRes.routerUsage;
        rec.threadId = taskRes.threadId;
        let deliveryError: string | null = null;
        if (taskRes.ok && !abortSignal.aborted) {
          try {
            const pr = await deliverTask({
              ctx, task, started, message: taskRes.finalMessage, commands: manifest.verifyCommands,
              timeoutSec: state.config.taskTimeoutSec, sandbox: state.isolationMode, signal: abortSignal,
              owner: verificationOwner(state),
            });
            rec.prNumber = pr.number;
            rec.headSha = pr.headSha ?? undefined;
            rec.postCommit = pr.mergeCommitSha;
            if (pr.state !== 'merged') {
              deliveryError = pr.checks.some(c => !c.passed)
                ? `PR #${pr.number} has failing checks.`
                : `PR #${pr.number} cannot merge without a verified closing link for Issue #${started.issueId}.`;
            }
            this.store.emitEvent(state.runId, 'forge.updated', {
              number: pr.number, state: pr.state, issueId: started.issueId, mergeCommitSha: pr.mergeCommitSha,
            }, armId, task.id);
          } catch (error) {
            deliveryError = error instanceof Error ? error.message : 'Could not publish pull request.';
          }
        }
        rec.finishedAt = new Date().toISOString();
        rec.turns = taskRes.turns;
        rec.oracleTurns = taskRes.oracleTurns;
        rec.usage = taskRes.usage;
        rec.oracleUsage = taskRes.oracleUsage;
        rec.binIntegrityAfter = [...adapter.verifyIntegrity(ctx), forgeIntegrity(ctx)];
        rec.commandCount = taskRes.commands.length;
        rec.lastMessage = taskRes.finalMessage.slice(-1200);
        if (!abortSignal.aborted && !taskRes.ok && (armState.pauseReason || armState.exitReason === 'budget_exceeded')) {
          rec.status = 'pending';
          rec.threadId = null;
          this.store.publishStepStatus(state, armId, rec, { elapsedMs: rec.elapsedMs, usage: rec.usage });
          return this.parkArm(state, armState, armState.pauseReason ?? 'budget_exceeded');
        }
        if (taskRes.cancelled || abortSignal.aborted) rec.status = 'cancelled';
        else if (taskRes.ok && !deliveryError) rec.status = checkpoint(armDir, rec);
        else rec.status = 'failed';
        rec.error = deliveryError ?? (taskRes.ok ? null : taskRes.errors[0] ?? (taskRes.timedOut ? 'Timed out' : 'Task did not complete.'));
        this.store.publishStepStatus(state, armId, rec, {
          elapsedMs: rec.elapsedMs, usage: rec.usage, oracleTurns: rec.oracleTurns, error: rec.error,
        });
        if (rec.status !== 'passed') {
          armState.error = rec.error;
          break;
        }
        // Service control messages queued during synchronous Git and receipt writes.
        await yieldToControls();
      }

      if (armState.pauseRequested && !abortSignal.aborted && armState.tasks.every(t => t.status === 'passed'))
        return this.parkArm(state, armState, 'operator');
      const anyFailed = !!armState.exitReason || armState.tasks.some(t => t.status === 'failed' || t.status === 'cancelled');
      armState.status = abortSignal.aborted ? 'cancelled' : anyFailed ? 'failed' : 'completed';
      if (armState.status === 'cancelled') armState.exitReason ??= 'stopped_by_operator';
      if (armState.status === 'completed') {
        armState.finalHead = gitHead(armState.repoDir);
        if (armState.finalHead !== armState.tasks.at(-1)?.postCommit) throw new Error('Final snapshot mismatch.');
      }
      armState.finishedAt = new Date().toISOString();
      this.store.publishArmStatus(state, armState);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (abortSignal.aborted) {
        armState.exitReason ??= 'stopped_by_operator';
        this.interruptArm(armState, 'cancelled', 'Cancelled.');
      }
      else this.interruptArm(armState, 'failed', message);
      this.store.publishArmStatus(state, armState, { error: armState.error });
    }
  }
}
