import { CatalogError } from '../core/packs.js';
import { hashDir, seedDigest } from '../core/hash.js';
import { checkTrackPath } from '../core/tracks.js';
import { defaultHarness } from '../core/harness-contract.js';
import { readLocalFile } from '../core/safe-files.js';
import path from 'node:path';
import type { BenchOrchestrator } from './orchestrator.js';
import { ownerKnowledgePath, RunConfigSchema, type RunInput, type RunState, type ExamManifest, type RunConfig } from '../core/types.js';
import { ProfileStore } from '../core/profiles.js';
import { canonical, profileDigest } from '../core/provenance.js';
import { selectedModelIds } from '../core/model-runner.js';
import { modelRevision, ModelStore, parameterValues, runModel } from '../core/models.js';
import { imageRuntime, imageTools } from '../core/docker.js';
import { hostFindings } from '../core/host-requirements.js';
import { armFindings, CompatibilityError, modelFindings, poWarnings, setFindings, type Finding } from '../core/compatibility.js';
import { Overrides } from '../core/overrides.js';
import { harnessDigest, HarnessStore, runHarness } from '../core/harness-registry.js';
import { assertHarness, describeHarness, harnessFindings } from '../core/harness-runtime.js';
import { loadExamManifest } from '../gate/exam-gate.js';
import { overlapsProtectedPaths } from '../core/protected-paths.js';
import { isWorkflowAdapter } from '../adapters/declarative.js';
import { checkAdapterReadiness, runAdapter } from '../adapters/registry.js';
import type { ArmAdapter } from '../adapters/base.js';

export function hasKnowledge(dir: string, track: ExamManifest) {
  const file = ownerKnowledgePath(track);
  return checkTrackPath(dir, file, 'file') && !!readLocalFile(path.join(dir, file))?.trim();
}

export function requirementCheck(until?: number) {
  const images = observations<ReturnType<typeof imageTools>>();
  return (track: ExamManifest, mode: RunConfig['isolationMode']): Finding[] => {
    const req = track.requirements;
    if (mode !== 'docker') return hostFindings(req, until);
    if (!req?.hostTools?.length && !req?.minNodeMajor && !req?.minPythonMinor) return [];
    try {
      const { id } = imageRuntime(null, until);
      return hostFindings(req, until, images(id, () => imageTools(id, until)));
    } catch {
      return [{ code: 'sandbox_unavailable', detail: 'Cannot inspect the local Docker image requirements.' }];
    }
  };
}

export function trackFacts(dir: string, track: ExamManifest, hostIssues: Finding[]) {
  return {
    hasKnowledge: hasKnowledge(dir, track),
    hostIssues, verifyOnly: !track.graders.assertionsScript,
  };
}

export function reviewedTrackDigest(dir: string, expected?: string) {
  const digest = hashDir(dir);
  if (expected !== undefined && expected !== digest) {
    throw new CatalogError('The selected track changed. Review it again.', 409, 'preflightTrackChanged');
  }
  return digest;
}

function workflowFindings(dir: string, track: ExamManifest, adapter: ArmAdapter) {
  const workflow = isWorkflowAdapter(adapter) ? adapter : undefined;
  const issues = armFindings(track, workflow?.workflow.compatibility, adapter.id);
  if (workflow) {
    if (overlapsProtectedPaths(workflow.mountedFiles, track.protectedPaths)) {
      issues.push({ code: 'workflow_unavailable', detail: 'protectedPaths', armId: adapter.id });
    }
    const conflict = workflow.mountedFiles.some(file => {
      try { return checkTrackPath(dir, track.seedDir + '/' + file, 'file', true); }
      catch { return true; } // A directory collision or an unsafe parent also prevents mounting.
    });
    if (conflict) issues.push({ code: 'workflow_unavailable', detail: 'seedDir', armId: adapter.id });
  }
  return issues;
}

export function assertSet(root: string, config: RunConfig, dir: string, track: ExamManifest, adapters: ArmAdapter[], pinned = false) {
  const issues = setFindings(track, config.isolationMode, requirementCheck()(track, config.isolationMode));
  if (!pinned) issues.push(...hiddenFindings(new Overrides(root).list(), config));
  for (const a of adapters) issues.push(...workflowFindings(dir, track, a));
  if (issues.length) throw new CompatibilityError(issues);
}

function hiddenFindings(hidden: ReturnType<Overrides['list']>, config: RunConfig) {
  const issues: Finding[] = [];
  const refs = { workflow: config.arms, profile: [config.profileId], set: [config.trackId], model: [config.model, config.judgeModel] };
  for (const kind of Object.keys(refs) as Array<keyof typeof refs>) {
    for (const id of new Set(refs[kind])) if (hidden[kind]?.includes(id)) {
      issues.push({ code: 'hidden', role: kind, detail: id, ...(kind === 'workflow' && { armId: id }) });
    }
  }
  return issues;
}
export function checkPinned(studio: BenchOrchestrator, state: RunState, track: ExamManifest, ids: string[], replay = false) {
  const dir = studio.store.runDir(state.runId);
  const config = state.config;
  assertSet(studio.studioRoot, config, studio.trackDir(track.trackId), track, ids.map(id => runAdapter(id, dir, state.workflowPins)), true);
  const selected = runHarness(dir, state);
  if (config.isolationMode !== state.isolationMode) throw new CompatibilityError([{ code: 'harness_sandbox', detail: selected.id }]);
  assertHarness(selected, state.isolationMode, state.harnessRuntimeDigest);
  if (!state.modelPins || !state.profile) throw new Error('Missing model or profile snapshot.');
  const models = Object.keys(state.modelPins).map(id => runModel(dir, state, id));
  const issues = modelFindings(models, { ...config, reasoningEffort: undefined }, state.profile, describeHarness(selected), [], replay);
  if (issues.length) throw new CompatibilityError(issues);
}

// Share host observations inside one plan only. Preflight and launch always recheck.
function observations<T>() {
  const values = new Map<string, T>();
  return (key: string, probe: () => T): T => {
    if (!values.has(key)) values.set(key, probe());
    return values.get(key)!;
  };
}

export function reviewCatalog(studio: BenchOrchestrator, until?: number) {
  const root = studio.studioRoot;
  return {
    until,
    track: observations<(ExamManifest & { dir: string } & ReturnType<typeof trackFacts>) | undefined>(),
    runtime: observations<Finding[]>(), requirements: requirementCheck(until),
    profiles: new ProfileStore(root).list(), models: new ModelStore(root).list(until).models,
    harnesses: new HarnessStore(root).list(), adapters: studio.adapters(), hidden: new Overrides(root).list(),
  };
}

export function catalogPins(catalog: ReturnType<typeof reviewCatalog>, config: RunConfig, arms = config.arms) {
  const profile = catalog.profiles.find(p => p.id === config.profileId);
  const harness = catalog.harnesses.find(h => h.id === (config.harness ?? defaultHarness));
  const ids = profile ? selectedModelIds(config, profile) : new Set([config.model]);
  return { profile, harnessDigest: harness && harnessDigest(harness),
    modelPins: Object.fromEntries(catalog.models.filter(m => ids.has(m.id)).map(m => [m.id, modelRevision(m)])),
    workflowPins: Object.fromEntries(catalog.adapters.flatMap(a =>
      arms.includes(a.id) && isWorkflowAdapter(a) ? [[a.id, a.workflow.pin]] : [])) };
}

export function checkReviewedCatalog(studio: BenchOrchestrator, input: RunInput, catalog: ReturnType<typeof reviewCatalog>) {
  if (!input.expectedRevisions) return;
  const config = RunConfigSchema.parse(input);
  let seedIdentity: string | undefined;
  if (input.expectedRevisions.seedIdentity) {
    const dir = studio.trackDir(config.trackId);
    seedIdentity = seedDigest(path.join(dir, loadExamManifest(dir, config.trackId).seedDir));
  }
  checkRevisions(input, { ...catalogPins(catalog, config), seedIdentity });
}

type ReviewedPins = Partial<ReturnType<typeof catalogPins>> & { seedIdentity?: string };
export function reviewedRevisions({ profile, harnessDigest, workflowPins, modelPins, seedIdentity }: ReviewedPins) {
  return { profileDigest: profile && profileDigest(profile), harnessDigest, workflowPins, modelPins, seedIdentity };
}

export function checkRevisions(input: RunInput, pins: ReviewedPins) {
  const expected = input.expectedRevisions;
  if (!expected) return;
  const actual = reviewedRevisions(pins);
  if (!expected.seedIdentity) delete actual.seedIdentity;
  if (!pins.profile || canonical(expected) !== canonical(actual)) {
    throw new CatalogError('The launch catalog changed. Review the selections again.', 409, 'preflightTrackChanged');
  }
}

export function reviewTrack(studio: BenchOrchestrator, config: RunConfig, review: ReturnType<typeof reviewCatalog>) {
  return review.track(config.isolationMode + '/' + config.trackId, () => {
    try {
      const dir = studio.trackDir(config.trackId);
      const manifest = loadExamManifest(dir, config.trackId);
      return { ...manifest, dir, ...trackFacts(dir, manifest, review.requirements(manifest, config.isolationMode)) };
    } catch { return undefined; } // A track we cannot inspect is unavailable for launch.
  });
}

export async function assess(studio: BenchOrchestrator, input: RunInput, skipIncompatibleArms = false,
  catalog?: ReturnType<typeof reviewCatalog>, until?: number, signal?: AbortSignal, fresh = false) {
  const root = studio.studioRoot;
  const config = RunConfigSchema.parse(input);
  const review = catalog ?? reviewCatalog(studio, until);
  const { profiles, models, harnesses, adapters, hidden } = review;
  const issues = hiddenFindings(hidden, config);
  const track = reviewTrack(studio, config, review);
  const warnings = track ? poWarnings(track, config.oracleEnabled, config.autoApproveEscalations) : [];
  if (track) issues.push(...setFindings(track, config.isolationMode, track.hostIssues));
  else issues.push({ code: 'set_missing', detail: config.trackId });
  const profile = profiles.find(p => p.id === config.profileId);
  const selected = harnesses.find(h => h.id === (config.harness ?? defaultHarness));
  issues.push(...modelFindings(models, { ...config, reasoningEffort: input.reasoningEffort }, profile,
    selected && describeHarness(selected)));
  const main = models.find(m => m.id === config.model);
  if (main) {
    try { parameterValues(main, config.modelParams); }
    catch { issues.push({ code: 'model_parameter', detail: main.id, role: 'agent' }); }
  }
  if (selected && !issues.some(i => i.code === 'harness_sandbox')) {
    const runtime = review.runtime(selected.id + '/' + config.isolationMode,
      () => harnessFindings(selected, config.isolationMode, until));
    // Prefer the harness diagnostic when both inspections failed.
    const unavailable = issues.findIndex(i => i.code === 'sandbox_unavailable');
    if (unavailable >= 0 && runtime.some(i => i.code === 'sandbox_unavailable')) issues.splice(unavailable, 1);
    issues.push(...runtime);
  }
  const rows = await Promise.all(config.arms.map(async armId => {
    const adapter = adapters.find(a => a.id === armId);
    const findings: Finding[] = issues.filter(i => i.armId === armId);
    if (!adapter) findings.push({ code: 'workflow_unavailable', detail: 'not_registered', armId });
    else {
      if (track) findings.push(...workflowFindings(track.dir, track, adapter));
      if (!findings.length) {
        const status = await checkAdapterReadiness(root, adapter, config.isolationMode, fresh, signal);
        if (!status.ready) findings.push({ code: 'workflow_unavailable', detail: status.reasonCode ?? 'integrity', armId });
      }
    }
    return { armId, compatible: !findings.length, findings };
  }));
  const allowed = rows.filter(r => r.compatible).map(r => r.armId);
  const rejected = rows.filter(r => !r.compatible);
  const global = issues.filter(i => !i.armId).map(issue => ({ ...issue }));
  const findings = [...global, ...rejected.flatMap(r => r.findings)];
  return { trackId: config.trackId, trackVersion: track?.trackVersion,
    ready: !global.length && allowed.length > 0 && (skipIncompatibleArms || !rejected.length),
    findings, warnings, arms: allowed, rows, skipped: skipIncompatibleArms ? rejected : [] };
}
