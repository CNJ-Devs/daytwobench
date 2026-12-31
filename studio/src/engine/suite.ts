import { maxSuiteAxis, maxSuiteRuns } from '../core/launch-contract.js';
import { z } from 'zod';
import { fillSuite, interruptRun } from './detached.js';
import { requirePreflight } from './preflight.js';
import { randomUUID } from 'node:crypto';
import { LaunchRequestSchema, RunConfigSchema, type GateReport } from '../core/types.js';
import type { BenchOrchestrator } from './orchestrator.js';
import { assess, catalogPins, reviewCatalog } from './compat-check.js';
import { loadExamManifest, runExamGate } from '../gate/exam-gate.js';
import { DiagnosticError } from '../core/diagnostics.js';
import { canonical } from '../core/provenance.js';
import path from 'node:path';
import { hashBuffer, hashDir, seedDigest } from '../core/hash.js';
import { sha256Pattern } from '../core/patterns.js';
import { CatalogError } from '../core/packs.js';
import { locked } from '../core/ownership-lock.js';
import { readLocalJson } from '../core/safe-files.js';
import { requireSameTrack } from '../core/track-identity.js';
import { suiteReceiptLimit, writeJsonAtomic } from '../core/store.js';

// Preserve scalar launch defaults. Axis arrays only expand an explicit suite.
const axis = <T extends z.ZodType<string>>(id: T) => z.array(id).min(1).max(maxSuiteAxis)
  .refine(values => new Set(values).size === values.length, 'Duplicate dimension member.');
const launch = RunConfigSchema.innerType().shape;
const SuiteSchema = LaunchRequestSchema.omit({ trackId: true, trial: true, expectedTrackDigest: true, expectedRevisions: true }).extend({
  trackIds: axis(LaunchRequestSchema.shape.trackId),
  modelIds: axis(launch.model.removeDefault()).optional(),
  profileIds: axis(launch.profileId.removeDefault()).optional(),
  skipIncompatibleArms: z.boolean().optional(), dryRun: z.boolean().optional(),
  expectedPlanDigest: z.string().regex(sha256Pattern).optional(),
}).strict().refine(s => s.trackIds.length * (s.modelIds?.length ?? 1) * (s.profileIds?.length ?? 1) * (s.trials ?? 1) <= maxSuiteRuns,
  `Use at most ${maxSuiteRuns} independent runs per suite, including trials.`);

const digest = (value: unknown) => hashBuffer(canonical(value));

function changedPlan(): never {
  throw new CatalogError('The launch plan changed. Preview the suite again.', 409, 'preflightTrackChanged');
}

export async function planSuite(studio: BenchOrchestrator, input: unknown) {
  const { trackIds, modelIds, profileIds, skipIncompatibleArms, dryRun, expectedPlanDigest, trials = 1, cohortId, ...base } = SuiteSchema.parse(input);
  const defaults = RunConfigSchema.parse({ ...base, trackId: trackIds[0] });
  const models = modelIds ?? [defaults.model], profiles = profileIds ?? [defaults.profileId];
  const catalog = reviewCatalog(studio);
  const matrix = [];
  for (const trackId of trackIds) {
    // The static exam gate depends only on the evaluation set. Each cell
    // independently checks the chosen provider, PO policy, sandbox and arms.
    let gate: GateReport | undefined, trackDigest: string | undefined, seedIdentity: string | undefined;
    for (const model of models) for (const profileId of profiles) {
      const keepAgent = !modelIds || base.model === model;
      const config = { ...base, trackId, model, profileId,
        reasoningEffort: keepAgent ? base.reasoningEffort : undefined,
        modelParams: keepAgent ? base.modelParams : undefined,
        judgeReasoningEffort: base.judgeModel || keepAgent ? base.judgeReasoningEffort : undefined };
      const review = await assess(studio, config, skipIncompatibleArms, catalog);
      if (review.ready && !gate) gate = await runExamGate(studio.trackDir(trackId), {
        studioRoot: studio.studioRoot, expectedTrackId: trackId, staticOnly: true, skipLlmGate: true
      });
      const excluded = !!skipIncompatibleArms && !review.arms.length && review.skipped.length > 0 && review.findings.every(f => !!f.armId);
      const status = review.ready && gate ? gate.status : null;
      if (status === 'PASS' && review.trackVersion !== gate?.trackVersion) throw new DiagnosticError('preflightTrackChanged');
      // Excluded sets can become eligible between preview and launch.
      if (review.trackVersion) trackDigest ??= gate?.trackDigest ?? hashDir(studio.trackDir(trackId));
      if (gate?.trackDigest && gate.trackDigest !== trackDigest) changedPlan();
      if (status === 'PASS' && !seedIdentity) {
        const dir = studio.trackDir(trackId);
        seedIdentity = seedDigest(path.join(dir, loadExamManifest(dir).seedDir));
      }
      const revision = digest({ ...catalogPins(catalog, RunConfigSchema.parse(config), review.arms), seedIdentity });
      matrix.push({ ...review, model, profileId, excluded, ready: status === 'PASS',
        gate: status, trackDigest, revision, config: { ...config, arms: review.arms } });
    }
  }
  const count = matrix.filter(row => row.ready).length * trials;
  const planDigest = digest({ trials, cohortId, skipIncompatibleArms: !!skipIncompatibleArms, eligibleRuns: count,
    workflows: catalogPins(catalog, defaults).workflowPins,
    matrix: matrix.map(({ config, trackVersion, trackDigest, revision, ready, excluded, gate }) =>
      ({ config, trackVersion, trackDigest, revision, ready, excluded, gate })) });
  if (expectedPlanDigest && expectedPlanDigest !== planDigest) changedPlan();
  return { matrix, planDigest, trials, cohortId, dimensions: { trackIds, modelIds: models, profileIds: profiles },
    requestedRuns: matrix.length * trials, eligibleRuns: count, ready: count > 0 && matrix.every(row => row.ready || row.excluded),
    started: false as const, dryRun: !!dryRun, skipIncompatibleArms: !!skipIncompatibleArms };
}

// The suite receipt is also the durable acceptance record. Its atomic publication
// must precede dispatch so a lost HTTP response can never create a second queue.
export async function launchSuite(studio: BenchOrchestrator, input: unknown, detached: boolean, key?: string) {
  if (!key) return submitSuite(studio, input, detached);
  const body = SuiteSchema.parse(input);
  if (body.dryRun) return planSuite(studio, body);
  const hash = hashBuffer('suite/' + key.toLowerCase());
  const suiteId = [hash.slice(0, 8), hash.slice(8, 12), '4' + hash.slice(13, 16),
    '8' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
  const file = studio.store.suitePath(suiteId);
  const inputHash = hashBuffer(canonical(body));
  return locked(file + '.launch.lock', async () => {
    const saved = readLocalJson(file, suiteReceiptLimit);
    if (saved === undefined) return submitSuite(studio, body, detached, { suiteId, inputHash });
    const result = z.object({
      suiteId: z.literal(suiteId), started: z.literal(true), launchHash: z.string(),
      runIds: z.array(z.string()).min(1),
    }).passthrough().safeParse(saved);
    if (!result.success) throw new Error('Invalid local suite receipt.');
    const { launchHash, ...receipt } = result.data;
    if (launchHash !== inputHash) throw new DiagnosticError('error.requestConflict');
    return receipt;
  }, 120000);
}

export async function submitSuite(studio: BenchOrchestrator, input: unknown, detached = false,
  reservation?: { suiteId: string; inputHash: string }) {
  const plan = await planSuite(studio, input);
  if (!plan.ready || plan.dryRun) return plan;
  const runnable = plan.matrix.filter(row => row.ready);
  if (detached) for (const row of runnable) await requirePreflight(studio, row.config);
  else for (const row of runnable) await studio.negotiateTransport(row.config);
  const suiteId = reservation?.suiteId ?? randomUUID();
  const cohortId = plan.cohortId ?? suiteId;
  const requested = launch.concurrency.parse(runnable[0].config.concurrency);
  const parallel = Math.min(plan.eligibleRuns, requested);
  const slots = Math.max(1, Math.floor(requested / parallel));
  const autoGrade = runnable[0].config.autoGrade !== false;
  const inputs = runnable.flatMap(({ config }) => Array.from({ length: plan.trials }, (_, index) => ({
    ...config, cohortId, trial: index + 1, trials: plan.trials, concurrency: Math.min(config.arms.length, slots),
  })));
  const receipt = studio.createRuns(inputs, { suiteId }, runs => {
    // A catalog can change while the matrix is being checked. Publish only the reviewed bytes.
    for (const [index, run] of runs.entries()) {
      const row = runnable[Math.floor(index / plan.trials)];
      requireSameTrack(run, row);
      const { profile, seedIdentity, modelPins, workflowPins, harnessDigest } = run;
      if (digest({ profile, seedIdentity, modelPins, workflowPins, harnessDigest }) !== row.revision) changedPlan();
    }
    const entries = runs.map(({ runId, trackId, trackVersion, trackDigest, config }) =>
      ({ runId, trackId, trackVersion, trackDigest, model: config.model, profileId: config.profileId, trial: config.trial }));
    const result = { ...plan, started: true as const, suiteId, cohortId, parallel, autoGrade,
      runIds: runs.map(r => r.runId), entries };
    writeJsonAtomic(studio.store.suitePath(suiteId), { ...result, launchHash: reservation?.inputHash }, suiteReceiptLimit);
    return result;
  });
  if (detached) await fillSuite(studio, suiteId);
  else {
    const queue = [...receipt.runIds];
    const work = async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        if (studio.store.loadState(id)?.status !== 'created') continue;
        try { await studio.executeRun(id, { autoGrade }); }
        catch { interruptRun(studio, id, 'The suite worker could not start this run.'); }
      }
    };
    void Promise.allSettled(Array.from({ length: parallel }, work));
  }
  return receipt;
}
