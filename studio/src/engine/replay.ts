import { withInterrupt } from '../core/process.js';
import { initialChecks } from '../core/run-progress.js';
import { EntryId, TaskIdSchema } from '../core/catalog-schema.js';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BenchOrchestrator } from './orchestrator.js';
import { accessFindings } from './preflight.js';
import { CompatibilityError } from '../core/compatibility.js';
import { checkPinned } from './compat-check.js';
import { pendingArm, pendingTask, restorePrefix } from './checkpoint.js';
import { hashBuffer } from '../core/hash.js';
import { readBranchDecision } from './branch-decision.js';
import { taskSource } from './branch.js';
import { ArmIdSchema, RunConfigSchema, type RunState } from '../core/types.js';
import { RunStore } from '../core/store.js';
import { writeLocalFile } from '../core/safe-files.js';
import { ProfileStore, ProfileSchema, ProfileIdSchema } from '../core/profiles.js';
import { bindAgentParameters } from '../core/model-runner.js';
import { ModelStore, runModel, saveModels, serializeModel, type ModelRecord } from '../core/models.js';
import { engineIdentity } from '../core/release-info.js';
import { commitAllChanges } from '../core/git.js';
import { isWorkflowAdapter, pinnedPackage } from '../adapters/declarative.js';
import { runAdapter, getAdapter, requireReadyAdapters } from '../adapters/registry.js';
import { CatalogError } from '../core/packs.js';
import type { RuntimeDependencies } from './task-runtime.js';

const options = z.object({ arm: ArmIdSchema, task: TaskIdSchema,
  workflow: ArmIdSchema.optional(), model: EntryId.optional(), profile: ProfileIdSchema.optional() }).strict();
type ReplayOptions = z.input<typeof options>;

function requireCheckpoint(condition: unknown): asserts condition {
  if (!condition) throw new CatalogError('A verified pre-task checkpoint and its original evaluation set are required.', 409);
}

export async function replayTask(studio: BenchOrchestrator, runId: string, input: ReplayOptions, deps: RuntimeDependencies = {}) {
  return withInterrupt(signal => replay(studio, runId, input, deps, signal));
}

async function replay(studio: BenchOrchestrator, runId: string, input: ReplayOptions, deps: RuntimeDependencies, abortSignal: AbortSignal) {
  const { arm, task, workflow, model, profile } = options.parse(input);
  const original = studio.store.loadState(runId);
  requireCheckpoint(original && Object.hasOwn(original.arms, arm));
  const { source, index, manifest, point, snapshot } = taskSource(studio, original, arm, task);
  const before = point.postCommit;
  const root = studio.studioRoot;
  const id = workflow ?? arm;
  const adapter = workflow ? getAdapter(workflow, studio.workflows.list()) : runAdapter(arm, studio.store.runDir(runId), original.workflowPins);
  const cfg = RunConfigSchema.parse({ ...original.config, arms: [id], concurrency: 1, profileId: profile ?? original.config.profileId,
    ...(model ? { model, modelParams: undefined, reasoningEffort: undefined, judgeModel: model, judgeReasoningEffort: undefined } : {}),
    ...(profile ? { onCap: undefined, maxOuterTurns: undefined, idleStallMinutes: undefined, maxEnvRecoveryNudges: undefined, taskTimeoutSec: undefined } : {}),
    cohortId: undefined, trials: undefined, trial: undefined, reworkEnabled: false, handoffQaEnabled: false });
  const po = profile ? new ProfileStore(root).get(cfg.profileId) : ProfileSchema.parse(original.profile);
  if (profile) cfg.taskTimeoutSec = po.loopPolicy.taskTimeoutSec ?? 0;
  const to = new RunStore(path.join(root, 'debug-replays'));
  const child = new BenchOrchestrator(root, studio.tracksRoot, deps, studio.workflows.external ?? null, to, studio.registryFile ?? null);
  const replayId = 'debug-' + randomUUID();
  const dir = to.runDir(replayId);
  fs.mkdirSync(dir, { mode: 0o700 });
  let executing = false;
  try {
    const folder = path.join(dir, 'arms', id);
    const repoDir = path.join(folder, 'repo');
    const taskRecord = pendingTask(manifest.tasks[index]);
    const execution = engineIdentity();
    let overrides: RunState['modelPins'] | undefined;
    if (model || profile) {
      const from = studio.store.runDir(runId);
      const registry = new ModelStore(root);
      const { models } = registry.list();
      const records = new Map<string, ModelRecord>();
      // Resolve each role from its own source before deduplicating the snapshot by ID.
      const select = (id: string, live: boolean) => {
        const record = live ? registry.resolve(id, models) : runModel(from, original, id);
        const prior = records.get(id);
        if (prior && serializeModel(prior) !== serializeModel(record)) {
          throw new CatalogError('Replay roles have conflicting definitions for model ' + id + '.', 409);
        }
        records.set(id, record);
        return record;
      };
      const agent = select(cfg.model, !!model);
      if (model) bindAgentParameters(agent, cfg);
      select(po.router.model, !!profile);
      if (cfg.oracleEnabled) select(po.owner.model, !!profile);
      overrides = saveModels(dir, [...records.values()]);
    }
    const state: RunState = {
      runId: replayId, ...snapshot(dir, adapter, overrides), execution, releaseId: execution.releaseId,
      profile: po, config: cfg, isolationMode: cfg.isolationMode, gateStatus: null, optionalChecks: initialChecks(cfg),
      arms: { [id]: pendingArm(id, adapter, repoDir, [...source.tasks.slice(0, index), taskRecord], source) },
    };
    const decision = readBranchDecision(studio.store, original, arm, task)?.bytes;
    const origin = original.branchedFrom;
    if (origin?.armId === arm && origin.fromTaskId === task) state.branchedFrom = { ...origin, armId: id };
    if (decision) {
      state.branchedFrom ??= { runId, armId: id, fromTaskId: task, decisionOverrideApplied: true };
      state.branchDecisionSha256 = hashBuffer(decision);
      writeLocalFile(path.join(dir, 'branch-decision.json'), decision);
    }
    checkPinned(child, state, manifest, [id], true);
    const findings = accessFindings(child, cfg, state);
    if (findings.length) throw new CompatibilityError(findings);
    await child.checkPinnedTools(state, abortSignal);
    const pinned = runAdapter(id, dir, state.workflowPins);
    requireReadyAdapters(root, [id], () => pinned, cfg.isolationMode);
    abortSignal.throwIfAborted();
    const ctx = { abortSignal, studioRoot: root, repoDir, armDir: folder, runDir: dir, isolationMode: cfg.isolationMode };
    restorePrefix(ctx, source, point);
    writeLocalFile(path.join(dir, 'origin.json'), JSON.stringify({ runId, arm, task, before, workflow: id }) + '\n');
    executing = true;
    const result = await child.replayOne(state, task, abortSignal, async () => {
      if (!workflow || (workflow === arm && state.workflowPins?.[id] === original.workflowPins?.[arm])) return false;
      const previous = runAdapter(arm, studio.store.runDir(runId), original.workflowPins);
      const assets = isWorkflowAdapter(previous) ? new Set(pinnedPackage(previous).assets.keys()) : undefined;
      const { mountedFiles } = await pinned.provision(ctx, manifest.protectedPaths, assets);
      commitAllChanges(repoDir, 'chore: prepare isolated workflow replay', false, mountedFiles);
      return true;
    });
    const target = result.arms[id].tasks.at(-1)!;
    return { replayId, runId, armId: id, taskId: task, checkpoint: before, preCommit: target.preCommit, postCommit: target.postCommit,
      prNumber: target.prNumber, model: cfg.model, profileId: cfg.profileId, status: result.status, valid: result.status === 'completed',
      isolated: true, output: 'debug-replays/' + replayId, error: result.error };
  } catch (error) {
    if (!executing) fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
