import { toolOutcome } from '../grader/task-traces.js';
import { findStep } from '../core/run-progress.js';
import { armTokens, tokenLimit } from '../core/run-cost.js';
import { providerLimitReason } from '../core/backoff.js';
import { ExecutionFaultError, isExecutionFaultError, type ExecutionFault } from '../core/execution-fault.js';
import type { TurnRunner } from '../core/harness.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { addUsage, parseTurnUsage } from '../core/types.js';
import path from 'node:path';
import { runModelRunner } from '../core/model-runner.js';
import { ProfileSchema } from '../core/profiles.js';
import { observeProtectedPaths, changedProtectedPaths } from '../core/protected-paths.js';
import type { RunStore } from '../core/store.js';
import type { ArmId, ArmRunState, ExamManifest, OracleExchange, RunState, TaskRunRecord } from '../core/types.js';
import type { ArmAdapter, ArmContext } from '../adapters/base.js';
import { isWorkflowAdapter } from '../adapters/declarative.js';
import { gitHead, gitIsClean } from '../core/git.js';
import { provisionRuntime } from '../core/workflow-runtime.js';
import { guardForge } from '../forge/boundary.js';
import { checkpointCli, forgeDir, forgeIntegrity } from '../forge/runtime.js';
import { awaitHumanReply } from '../oracle/human-inbox.js';
import { CodexOwnerOracle, type OracleBackend } from '../oracle/owner-oracle.js';
import { TurnSupervisor, type SupervisorBackend } from '../oracle/turn-supervisor.js';
import { runTaskWithOracleLoop, type MultiTurnTaskOptions } from '../oracle/turn-controller.js';

export interface RuntimeDependencies {
  human?: import('../oracle/human-inbox.js').HumanHandler;
  turnRunner?: MultiTurnTaskOptions['turnRunner'];
  supervisor?: SupervisorBackend;
  oracle?: OracleBackend;
  transport?: MultiTurnTaskOptions['transport'];
}

export type Suspend = <T>(wait: () => Promise<T>, signal?: AbortSignal) => Promise<T>;

// Waiting on a person releases a slot even when concurrency is one. Reacquire
// it in FIFO order before resuming the thread or responding to native input.
export async function withArmSlots(ids: ArmId[], limit: number, signal: AbortSignal,
  work: (armId: ArmId, suspend: Suspend) => Promise<void>, register?: (submit: (id: ArmId) => void) => void) {
  let available = limit;
  const queue = new Set<() => void>();
  function acquire(stop: AbortSignal) {
    stop.throwIfAborted();
    if (available) { available--; return Promise.resolve(); }
    return new Promise<void>((resolve, reject) => {
      const cancel = () => { queue.delete(grant); reject(stop.reason); };
      const grant = () => {
        queue.delete(grant);
        stop.removeEventListener('abort', cancel);
        resolve();
      };
      queue.add(grant);
      stop.addEventListener('abort', cancel, { once: true });
    });
  }
  function release() {
    const next = queue.values().next().value;
    if (next) next();
    else available++;
  }
  async function run(id: ArmId) {
    let owned = false;
    const suspend: Suspend = async (wait, local) => {
      if (!owned) throw new Error('This arm has already released its slot.');
      owned = false;
      release();
      try { return await wait(); }
      finally {
        await acquire(local ? AbortSignal.any([signal, local]) : signal);
        owned = true;
      }
    };
    try {
      await acquire(signal);
      owned = true;
      if (!signal.aborted) await work(id, suspend);
    } catch (error) {
      if (!signal.aborted || error !== signal.reason) throw error;
    } finally { if (owned) release(); }
  }
  // A live continuation joins the same FIFO and inherits the owner's managed
  // process scope, even when the request arrives on another socket.
  const jobs: Promise<void>[] = [], errors: unknown[] = [];
  const submit = (id: ArmId) => { jobs.push(run(id).catch(error => { errors.push(error); })); };
  register?.(AsyncLocalStorage.bind(submit));
  ids.forEach(submit);
  while (jobs.length) await Promise.all(jobs.splice(0));
  if (errors.length) throw errors[0];
}

interface TaskRuntime {
  state: RunState;
  store: RunStore;
  ctx: ArmContext;
  armId: ArmId;
  taskId: string;
  manifest: ExamManifest;
  knowledge: string;
  suspend?: Suspend;
  dependencies?: RuntimeDependencies;
  rework?: { forge: string; codexHome: string; exchanges: OracleExchange[]; record: (turn: Awaited<ReturnType<typeof runTaskWithOracleLoop>>) => void };
  abortSignal?: AbortSignal;
}

type TurnFiles = Pick<MultiTurnTaskOptions,
  'initialPrompt' | 'branchDecision' | 'catalogRoots' | 'ticketText' | 'rawJsonlPath' | 'lastMessagePath' | 'addDirs' | 'env' | 'toolBoundary'>;

export function checkProtectedFiles(state: RunState, manifest: ExamManifest, armId: ArmId, taskId: string | undefined, cwd: string) {
  if (!manifest.protectedPaths.length) return;
  const arm = state.arms[armId];
  let paths: string[];
  try {
    paths = arm.protectedBaseline ? changedProtectedPaths(cwd, manifest.protectedPaths, arm.protectedBaseline) : ['.'];
  } catch { paths = ['.']; } // An unreadable baseline fails the entire protected tree.
  if (!paths.length) return;
  const task = arm.tasks.find(t => t.taskId === taskId);
  throw new Error(recordProtectedPaths(arm, task, paths, manifest, cwd));
}

// Live checks and offline replay preserve the same evidence even if a path becomes unreadable.
export function recordProtectedPaths(arm: ArmRunState, task: TaskRunRecord | undefined, paths: string[],
  manifest: ExamManifest, source?: string) {
  if (source) arm.protectedObserved = observeProtectedPaths(source, manifest.protectedPaths);
  const merge = (prior: string[] = []) => [...new Set([...prior, ...paths])].sort();
  arm.protectedViolations = merge(arm.protectedViolations);
  if (task) task.protectedViolations = merge(task.protectedViolations);
  return 'Protected files changed: ' + paths.join(', ');
}

export function failIntegrity(state: RunState, arm: ArmRunState, taskId: string, reason: string, rework = false) {
  const issue = arm.armId + '/' + taskId + ': ' + reason;
  state.integrityFailures = [...new Set([...(state.integrityFailures ?? []), issue])];
  if (rework) arm.reworkIntegrityFailure = true;
  const task = rework ? undefined : findStep(arm, taskId);
  if (task) {
    task.error = reason;
    task.status = 'failed';
  }
  arm.status = 'failed';
  arm.error = reason;
}

// Planning and execution must agree on explicit zeroes as well as omitted overrides.
export function effectivePolicy(config: RunState['config'], { loopPolicy }: RunState['profile']) {
  return {
    onCap: config.onCap ?? loopPolicy.onCap,
    maxEnvRecoveryNudges: config.maxEnvRecoveryNudges ?? loopPolicy.maxEnvRecoveryNudges,
    maxOuterTurns: config.maxOuterTurns ?? loopPolicy.maxOuterTurns,
    idleStallMinutes: config.idleStallMinutes ?? loopPolicy.idleStallMinutes,
  };
}

// Recreate ignored inputs on each fresh checkout, without modifying the submitted history.
export async function restoreRuntime({ state, manifest, ctx, store, armId }: Pick<TaskRuntime,
  'state' | 'manifest' | 'ctx' | 'store' | 'armId'>, adapter: ArmAdapter, reworkTask?: string, provisioned = false) {
  if (!isWorkflowAdapter(adapter) || !adapter.workflow.runtime?.provisionCommands?.length) return;
  const head = gitHead(ctx.repoDir);
  const arm = state.arms[armId];
  const next = reworkTask ? undefined : arm.tasks.find(task => task.status !== 'passed')?.taskId;
  try {
    if (!provisioned) await provisionRuntime(ctx, adapter.workflow.runtime);
  } finally {
    // Even a failing command may already have modified protected inputs.
    try { checkProtectedFiles(state, manifest, armId, next, ctx.repoDir); }
    catch (error) {
      failIntegrity(state, arm, reworkTask ?? next ?? 'baseline', (error as Error).message, !!reworkTask);
      store.saveState(state);
      throw error;
    }
  }
  if (gitHead(ctx.repoDir) !== head || !gitIsClean(ctx.repoDir))
    throw new Error('Workflow setup changed the restored checkpoint.');
}

export async function runStage(runtime: TaskRuntime, files: TurnFiles): ReturnType<typeof runTaskWithOracleLoop> {
  const { state, ctx, store, armId, taskId, manifest, knowledge, abortSignal, dependencies: deps } = runtime;
  const arm = state.arms[armId];
  const task = findStep(arm, taskId);
  if (!task) throw new Error('Missing task record.');
  const profile = ProfileSchema.parse(state.profile);
  const codexHome = runtime.rework?.codexHome ?? state.codexHomeDir;
  const blind = { codexHome, workRoot: path.join(ctx.runDir, 'decisions'), runner: monitor(runModelRunner(state, ctx.runDir, deps?.turnRunner)) };
  const oracle = !state.config.oracleEnabled ? null : deps?.oracle ?? new CodexOwnerOracle({
    ...blind, owner: profile.owner, model: profile.owner.model,
    knowledge,
  });
  const supervisor = deps?.supervisor ?? new TurnSupervisor({
    ...blind, router: profile.router, armIds: [...state.config.arms, ...Object.values(state.arms).map(a => a.displayName)],
  });
  const visible = runtime.rework ? arm.tasks.slice(0, arm.tasks.findIndex(t => t.taskId === taskId) + 1) : arm.tasks;
  const forge = { root: runtime.rework?.forge ?? forgeDir(ctx), rework: !!runtime.rework };
  const guarded = guardForge(forge.root, visible.flatMap(t => t.issueId ? [t.issueId] : []), forge.rework);
  const verifyBoundary = () => {
    try {
      checkProtectedFiles(state, manifest, armId, runtime.rework ? undefined : taskId, ctx.repoDir);
      if (!forgeIntegrity(ctx, runtime.rework?.forge).matched || (runtime.rework && !checkpointCli(arm))) {
        throw new Error('The Forge CLI changed during execution.');
      }
      guarded();
    } catch (error) {
      const reason = arm.protectedViolations?.length && error instanceof Error ? error.message :
        'Host-managed Forge state changed or became invalid.';
      failIntegrity(state, arm, taskId, reason, !!runtime.rework);
      store.saveState(state);
      throw new Error(reason);
    }
  };
  const statusBefore = task.status;
  const circuit = new AbortController();
  const stageSignal = abortSignal ? AbortSignal.any([circuit.signal, abortSignal]) : circuit.signal;
  // Consecutive failures reset at each stage. The observed arm budget spans onboarding and first delivery.
  // Separate grading calls can still incur charges and must never change the delivery exit reason.
  let failures = 0;
  let lastActivitySave = -Infinity;
  const mainDelivery = !runtime.rework;
  const origin = mainDelivery ? undefined : { phase: 'rework' as const };
  const phase = origin?.phase ?? 'delivery';
  function trip(tokens: boolean) {
    if (circuit.signal.aborted || !mainDelivery) return;
    arm.exitReason = tokens ? 'budget_exceeded' : 'task_failed';
    circuit.abort(new Error(tokens ? 'The workflow token budget was reached.' : 'The consecutive command failure limit was reached.'));
  }
  let stageFault: ExecutionFault | undefined;
  // Observe provider failures before a blind decision can replace them with a
  // generic fallback. The transport retains its normal retries for HTTP 429.
  function providerLimit(detail: string, retrying = false, status?: number) {
    if (circuit.signal.aborted || abortSignal?.aborted) return;
    const reason = providerLimitReason(detail, retrying, status);
    if (!reason) return;
    if (mainDelivery) arm.pauseReason = reason;
    stageFault = { category: 'provider_limit', reason, ...(status !== undefined && { status }) };
    circuit.abort(new ExecutionFaultError(stageFault, reason === 'quota_exhausted' ? 'Provider quota exhausted.' : 'Provider rate limit reached.'));
  }
  function monitor(run: TurnRunner): TurnRunner {
    return async options => {
      try {
        const turn = await run(options);
        if (!turn.ok && !turn.cancelled && !turn.timedOut && !turn.protocolError) {
          const unsafeRetry = !turn.threadId && (turn.performedWork || turn.commands.length || turn.fileChanges.length);
          providerLimit(turn.errors.join(' '), !options.blind && !unsafeRetry, turn.status);
        }
        return turn;
      } catch (error) {
        if (error instanceof Error) {
          const { code, status } = error as Error & { code?: string; status?: number };
          const faultStatus = isExecutionFaultError(error) && error.fault.category === 'provider_limit' ? error.fault.status : undefined;
          providerLimit([error.message, code].join(' '), !options.blind, status ?? faultStatus);
        }
        throw error;
      }
    };
  }
  // Progress covers the whole runner attempt. Its completed turns are already
  // present in armTokens until the controller reconciles the final receipt.
  let progress = 0, recorded = 0;
  function checkTokens() {
    const cap = tokenLimit(state, arm);
    if (mainDelivery && cap && armTokens(arm) + Math.max(0, progress - recorded) >= cap) trip(true);
  }
  function update() {
    if (!mainDelivery) return;
    checkTokens();
    store.saveState(state);
  }
  verifyBoundary();
  let transport = state.agentTransport;
  try {
    const result = await runTaskWithOracleLoop({
      ...files,
      runId: state.runId, armId, taskId, cwd: ctx.repoDir, codexHome,
      model: state.config.model, reasoningEffort: state.config.reasoningEffort, sandbox: 'workspace-write',
      timeoutSec: state.config.taskTimeoutSec, oracleEnabled: state.config.oracleEnabled,
      autoApproveEscalations: state.config.autoApproveEscalations, oracle, supervisor, forge,
      turnRunner: monitor(runModelRunner(state, ctx.runDir, deps?.turnRunner, true, armId)), transport, verifyBoundary,
      abortSignal: stageSignal,
      studioRoot: ctx.studioRoot,
      catalogRoots: files.catalogRoots,
      docker: state.isolationMode === 'docker' ? { studioRoot: ctx.studioRoot, armDir: ctx.armDir } : undefined,
      policy: effectivePolicy(state.config, profile),
      human(request, requestSignal) {
        const signal = requestSignal ?? stageSignal;
        const wait = () => deps?.human ? deps.human(request, signal) : awaitHumanReply(store, state, armId, taskId, request, signal, origin);
        return runtime.suspend && request.isBlocking !== false ? runtime.suspend(wait, stageSignal) : wait();
      },
      onUsageProgress(tokens) {
        progress = tokens;
        checkTokens();
      },
      onUsage(result, agentReceipt) {
        if (!mainDelivery) return;
        if (agentReceipt) {
          progress = recorded = 0;
          task.usage = result.usage;
        }
        task.routerUsage = result.routerUsage;
        task.oracleUsage = result.oracleUsage;
        update();
      },
      onWaitingOracle(waiting) {
        if (mainDelivery) {
          task.status = waiting ? 'waiting_oracle' : statusBefore;
          store.publishStepStatus(state, armId, task, origin);
        } else {
          store.emitEvent(state.runId, 'task.status', { status: waiting ? 'waiting_oracle' : statusBefore, ...origin }, armId, taskId);
        }
      },
      onRoute: (intent, turn) => store.emitEvent(state.runId, 'task.route', {
        intent, turn, phase, attempt: 'attempt' in task ? task.attempt : undefined,
      }, armId, taskId),
      onOracleExchange(exchange) {
        const row: OracleExchange = { ...exchange, phase };
        runtime.rework?.exchanges.push(row);
        store.recordOracleExchange(row);
      },
      onEvent(event) {
        // Concurrent arms may still finish native turns after another arm falls back.
        if (event.type === 'transport.fallback') transport = 'exec';
        if (mainDelivery) {
          if (event.type === 'turn.started' || event.type === 'turn.completed' || event.type === 'transport.fallback') {
            const used = task.transports ??= [];
            if (!used.includes(transport)) used.push(transport);
          }
          const now = performance.now();
          task.lastActivityAt = new Date().toISOString();
          if (now - lastActivitySave >= 1000) { store.saveState(state); lastActivitySave = now; }
          const item = event.item as { type?: string; exit_code?: number; exitCode?: number; status?: string } | undefined;
          if (event.type === 'item.completed' && item?.type === 'command_execution') {
            const outcome = toolOutcome(item);
            if (outcome !== undefined) failures = outcome ? 0 : failures + 1;
            if (state.config.maxConsecutiveFailures && failures >= state.config.maxConsecutiveFailures) trip(false);
          }
          if (event.type === 'turn.completed' && event.usage !== undefined) {
            const usage = parseTurnUsage(event.usage);
            task.usage = addUsage(task.usage, usage);
            recorded += usage.totalTokens;
            update();
          }
          if (event.type === 'transport.fallback') {
            state.agentTransport = 'exec';
            store.saveState(state);
          }
        }
        store.emitEvent(state.runId, 'codex.event', { ...event, ...origin }, armId, taskId);
      },
    });
    // Account for completed requests even when the final integrity check rejects the work.
    if (runtime.rework) runtime.rework.record(result);
    else if ('provisioningMs' in task) {
      task.agentMs = result.elapsedMs;
      task.elapsedMs = task.provisioningMs + result.elapsedMs;
    } else task.elapsedMs = result.elapsedMs;
    if (!result.ok && !result.cancelled && !result.timedOut) {
      providerLimit(result.errors.join(' '), false, result.fault?.category === 'provider_limit' ? result.fault.status : undefined);
    }
    if (circuit.signal.aborted && !abortSignal?.aborted) {
      const fault = stageFault ?? (isExecutionFaultError(circuit.signal.reason)
        ? circuit.signal.reason.fault
        : result.fault?.category === 'cancelled' ? undefined : result.fault);
      return {
        ...result,
        ...(mainDelivery && { usage: task.usage, routerUsage: task.routerUsage, oracleUsage: task.oracleUsage ?? result.oracleUsage }),
        ...(fault && { fault }),
        ok: false, cancelled: false, errors: [circuit.signal.reason.message],
      };
    }
    if (mainDelivery && result.exitReason) arm.exitReason ??= result.exitReason;
    return result;
  } finally {
    // Recheck after the last event and on runner failures, before any host commit.
    verifyBoundary();
  }
}
