import { DEFAULT_ARM_ID, maxReworkRounds } from './launch-contract.js';
import { lastMerge } from '../grader/horizon.js';
import { isPrototypeKey, boundedIdPattern, sha256Pattern } from './patterns.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import { sandboxModes } from './tool-contract.js';
import { HarnessId, SafeIdSchema, TrackVersionSchema } from './catalog-schema.js';
import { sameTrack } from './track-identity.js';
import { defaultHarness } from './harness-contract.js';
import { builtIn, runHarness } from './harness-registry.js';
import { hashBuffer, hashDir } from './hash.js';
import { checkedDirectory, readLocalFile, readLocalJson, writeLocalFile } from './safe-files.js';
import { canonical, isRecord } from './input.js';
import { engineIdentity, installation, version } from './release-info.js';
import { ADAPTER_LIST, runAdapter } from '../adapters/registry.js';
import { isWorkflowAdapter, loadWorkflow } from '../adapters/declarative.js';
import { workflowFingerprint } from '../adapters/materialize.js';
import { BUILTIN_PROFILE_IDS, ProfileSchema, ProfileStore } from './profiles.js';
import { loadExamManifest } from '../gate/exam-gate.js';
import { ReasoningEffortSchema, TokenUsageSchema, type RunState, type ExamManifest, type VerdictReport } from './types.js';
import type { OfficialRegistry, Fingerprint, Provenance, CommitMap, Trust, Engine, ExecutionHistory } from './provenance-model.js';

export { canonical };
export function verdictDigest(verdict: VerdictReport) {
  const { verdictSha256, ...body } = verdict;
  return hashBuffer(canonical(body));
}
export function matchesReportTrack(report: VerdictReport) {
  const { track } = report.provenance;
  return SafeIdSchema.safeParse(report.trackId).success && TrackVersionSchema.safeParse(report.trackVersion).success &&
    sha.safeParse(report.trackDigest).success &&
    sameTrack(report, { trackId: track.id, trackVersion: track.trackVersion, trackDigest: track.sha256 });
}
const reworkBudget = z.object({ maxRounds: z.number().int().min(1).max(maxReworkRounds) }).strict();

export function matchesReworkBudget(report: VerdictReport) {
  const budget = report.provenance.reworkBudget;
  const enabled = report.optionalChecks?.rework === 'completed';
  if (enabled ? !reworkBudget.safeParse(budget).success : budget !== undefined) return false;
  return Object.values(report.arms).every(({ rework }) =>
    rework?.maxRounds === budget?.maxRounds && Array.isArray(rework?.rounds) &&
    rework.rounds.every(row => budget && Number.isInteger(row.round) && row.round > 0 && row.round <= budget.maxRounds));
}

export function matchesSetup(report: VerdictReport) {
  const { config, profile } = report.provenance;
  const { isolationMode, profileId, optionalChecks } = report;
  return sandboxModes.includes(isolationMode) && isolationMode === config.isolationMode &&
    !!profileId && profileId === profile.id && profileId === config.profileId &&
    matchesReportTrack(report) && report.trackId === config.trackId && report.model === config.model &&
    typeof report.oracleEnabled === 'boolean' && report.oracleEnabled === config.oracleEnabled &&
    ReasoningEffortSchema.safeParse(report.reasoningEffort).success && report.reasoningEffort === config.reasoningEffort &&
    typeof report.autoApproveEscalations === 'boolean' && report.autoApproveEscalations === config.autoApproveEscalations &&
    ['exec', 'app-server', 'mixed'].includes(report.agentTransport) && matchesReworkBudget(report) &&
    [optionalChecks?.handoffQa, optionalChecks?.rework].every(check => check === 'completed' || check === 'skipped');
}
export function matchesHarness(report: VerdictReport) {
  const p = report.provenance;
  return p.harness === (p.config.harness ?? defaultHarness) && (builtIn(p.harness) || HarnessId.safeParse(p.harness).success) &&
    p.harness === report.harness && p.harnessVersion === report.harnessVersion &&
    (p.harnessVersion === undefined || typeof p.harnessVersion === 'string' && /^[a-zA-Z0-9.-]{1,80}$/.test(p.harnessVersion)) &&
    p.harnessDigest === report.harnessDigest && sha.safeParse(p.harnessDigest).success &&
    p.harnessRuntimeDigest === report.harnessRuntimeDigest &&
    (p.harnessRuntimeDigest === undefined || sha.safeParse(p.harnessRuntimeDigest).success);
}

export function archiveVerdict(runDir: string) {
  const destination = path.join(runDir, 'verdict');
  const previous = checkedDirectory(destination)
    ? path.join(checkedDirectory(path.join(runDir, 'verdict-history'), true)!, randomUUID()) : null;
  if (previous) fs.renameSync(destination, previous);
  return previous;
}

export function replaceVerdict(runDir: string, verdictDir: string) {
  const destination = path.join(runDir, 'verdict');
  const previous = archiveVerdict(runDir);
  try {
    fs.renameSync(verdictDir, destination);
  } catch (error) {
    if (previous) fs.renameSync(previous, destination);
    throw error;
  }
}

const verdictLimit = 64 * 1024 * 1024;
const proofLimit = 16 * 1024 * 1024;
export const markdownLimit = 16 * 1024 * 1024;

export function writeVerdictData(folder: string, report: VerdictReport) {
  const results = JSON.stringify(report, null, 2) + '\n';
  const proof = JSON.stringify(report.provenance, null, 2) + '\n';
  if (Buffer.byteLength(results) > verdictLimit || Buffer.byteLength(proof) > proofLimit)
    throw new Error('Verdict or provenance exceeds the saved report size limit.');
  writeLocalFile(path.join(folder, 'provenance.json'), proof);
  writeLocalFile(path.join(folder, 'results.json'), results);
}

// Publication, regrading and snapshot recovery must agree on which bytes are evidence.
export function readSavedVerdict(dir: string, state: RunState, folder = path.join(dir, 'verdict')): VerdictReport {
  const bytes = readLocalFile(path.join(folder, 'results.json'), verdictLimit);
  if (!bytes) throw new Error('No verdict file.');
  const report: VerdictReport = JSON.parse(bytes);
  if (report.schemaVersion !== 1 || report.runId !== state.runId || report.trackId !== state.trackId ||
      !Array.isArray(report.metricsCatalog) || report.provenance?.schemaVersion !== report.schemaVersion) {
    throw new Error('The saved verdict does not match the run or its schema.');
  }
  if (verdictDigest(report) !== report.verdictSha256) throw new Error('Previous verdict digest mismatch.');
  if (!matchesHarness(report) || report.harness !== state.harness || report.harnessDigest !== state.harnessDigest)
    throw new Error('Harness identity does not match the verdict.');
  if (!matchesSetup(report) || !sameTrack(state, report) ||
      report.isolationMode !== state.isolationMode || report.profileId !== state.profile.id)
    throw new Error('Run configuration does not match the verdict.');
  if (!Object.values(report.arms).every(arm => TokenUsageSchema.safeParse(arm.cost?.benchmarkUsage).success))
    throw new Error('Invalid benchmark usage in the verdict.');
  const proof = readLocalFile(path.join(folder, 'provenance.json'), proofLimit);
  if (!proof || canonical(JSON.parse(proof)) !== canonical(report.provenance)) throw new Error('Provenance file mismatch.');
  if (canonical(report.integrityFailures ?? []) !== canonical(state.integrityFailures ?? [])) {
    throw new Error('Run integrity failures no longer match the verdict.');
  }
  if (canonical(report.provenance.taskCommits) !== canonical(taskCommits(state))) {
    throw new Error('Task history no longer matches the verdict.');
  }
  if (state.verdictSha256 && report.verdictSha256 !== state.verdictSha256) {
    throw new Error('The published verdict digest has changed.');
  }
  return report;
}

const sha = z.string().regex(sha256Pattern);
const identifiers = z.string().regex(boundedIdPattern).refine(s => !isPrototypeKey(s));
const digests = z.record(identifiers, sha);
const registry = z.object({ schemaVersion: z.literal(1), version: z.string().min(1), releaseId: z.string().min(1),
  engineDigest: sha, workflows: digests, profiles: digests, tracks: digests.default({}) }).strict();
const dataRegistry = z.object({ schemaVersion: z.literal(1), kind: z.literal('benchmark-data'),
  tracks: digests, workflows: digests }).strict().refine(value => !Object.hasOwn(value.workflows, DEFAULT_ARM_ID),
    'A benchmark data registry cannot replace the engine control.');
type BenchmarkDataRegistry = z.infer<typeof dataRegistry>;

const registryLimit = 2 * 1024 * 1024;
const readRegistry = (file = path.join(installation, 'official-registry.json')) => readLocalJson(file, registryLimit);
export function serializeDataRegistry(data: BenchmarkDataRegistry) {
  const text = JSON.stringify(data, null, 2) + '\n';
  if (Buffer.byteLength(text) > registryLimit) throw new Error('Benchmark registry exceeds the size limit.');
  if (canonical(dataRegistry.parse(JSON.parse(text))) !== canonical(data)) throw new Error('Invalid benchmark registry.');
  return text;
}
export function loadDataRegistry(file: string) {
  return dataRegistry.parse(readRegistry(file));
}
function withData(data: BenchmarkDataRegistry): OfficialRegistry {
  const engine = registry.parse(readRegistry());
  return { ...engine, tracks: data.tracks, workflows: { ...engine.workflows, ...data.workflows } };
}
export function loadRegistry(file?: string): OfficialRegistry | undefined {
  const source = readRegistry(file);
  if (source === undefined) return;
  // Offline verification also accepts a complete reference registry supplied by the verifier.
  if (file && isRecord(source) && source.kind === 'benchmark-data') return withData(dataRegistry.parse(source));
  return registry.parse(source);
}
export const profileDigest = (value: unknown) => {
  const parsed = ProfileSchema.safeParse(value);
  return hashBuffer(parsed.success ? JSON.stringify(parsed.data) : canonical(value));
};
export function buildRegistry(): OfficialRegistry {
  const profiles = new ProfileStore(installation);
  const template = { schemaVersion: 1, version, releaseId: '', engineDigest: '',
    workflows: Object.fromEntries(ADAPTER_LIST.map(a => [a.id, workflowFingerprint(installation, a)])),
    profiles: Object.fromEntries(BUILTIN_PROFILE_IDS.map(id => [id, profileDigest(profiles.get(id))])) };
  return registry.parse({ ...template, ...engineIdentity(true, JSON.stringify(template, null, 2) + '\n') });
}

export function buildDataRegistry(tracksDir?: string, workflowsDir?: string): BenchmarkDataRegistry {
  const data: BenchmarkDataRegistry = { schemaVersion: 1, kind: 'benchmark-data', tracks: {}, workflows: {} };
  for (const [mount, kind] of [[tracksDir, 'tracks'], [workflowsDir, 'workflows']] as const) {
    if (!mount) continue;
    const root = checkedDirectory(mount);
    if (!root) throw new Error('Missing benchmark data directory.');
    for (const name of fs.readdirSync(root).sort()) {
      if (name === 'custom' || name.startsWith('.')) continue;
      const dir = path.join(root, name);
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink()) throw new Error('Linked catalog entries cannot be pinned.');
      if (!stat.isDirectory()) continue;
      if (!fs.existsSync(path.join(dir, kind === 'tracks' ? 'exam.json' : 'workflow.json'))) continue;
      identifiers.parse(name);
      if (kind === 'tracks') {
        const manifest = loadExamManifest(dir);
        if (manifest.trackId !== name || manifest.forkedFrom) throw new Error('Only original, consistently named sets may be pinned.');
        data.tracks[name] = hashDir(dir);
      } else {
        const adapter = loadWorkflow(dir, 'external');
        if (!adapter.getMetadata().ready || adapter.workflow.forkedFrom) throw new Error('Only original, verified workflows may be pinned.');
        data.workflows[name] = adapter.workflow.pin;
      }
    }
  }
  return dataRegistry.parse(data);
}

export function taskCommits(state: RunState): CommitMap {
  return Object.fromEntries(Object.values(state.arms).map(arm => {
    if (new Set(arm.tasks.map(t => t.taskId)).size !== arm.tasks.length) throw new Error('Duplicate task history.');
    const seedCommit = arm.seedCommit ?? null;
    const lastMergedCommit = lastMerge(arm);
    return [arm.armId, { seedCommit, onboardingCommit: arm.onboarding.postCommit, lastMergedCommit,
      tasks: Object.fromEntries(arm.tasks.map(t => [t.taskId, { preCommit: t.preCommit, postCommit: t.postCommit,
        headSha: t.headSha, prNumber: t.prNumber, status: t.status }])) }];
  }));
}

export function matchesTrack(track: Provenance['track'], official?: OfficialRegistry) {
  return !!official && !track.forkedFrom && Object.hasOwn(official.tracks, track.id) && track.sha256 === official.tracks[track.id];
}

export function classify(p: Omit<Provenance, 'trust' | 'deviations'>, official?: OfficialRegistry) {
  const deviations: string[] = [];
  if (!official) deviations.push('unregistered_release');
  if (p.branchedFrom) deviations.push(p.branchedFrom.decisionOverrideApplied ? 'branch_decision_override' : 'branched_run');
  if (!p.execution) deviations.push('missing_execution');
  if (p.engineDigest !== official?.engineDigest || p.releaseId !== official?.releaseId || p.version !== official?.version) deviations.push('engine_mismatch');
  // rememberExecution writes these fields only on a transition. A rollback cannot undo it.
  if (p.originalReleaseId || p.originalEngineDigest) deviations.push('mixed_release_resume');
  if (p.execution && (p.execution.engineDigest !== p.engineDigest || p.execution.releaseId !== p.releaseId)) deviations.push('execution_engine_mismatch');
  if (!matchesTrack(p.track, official)) deviations.push('track:' + p.track.id);
  if (p.profile.forkedFrom || p.profile.sha256 !== official?.profiles[p.profile.id]) deviations.push('profile:' + p.profile.id);
  if (p.config.skipGate === true) deviations.push('gate_skipped');
  if (!p.models.some(m => m.id === p.config.model)) deviations.push('missing_model_snapshot');
  let modified = deviations.length > 0;
  for (const w of p.workflows) {
    if (w.snapshotMissing) {
      deviations.push('workflow_snapshot_missing:' + w.id);
      modified = true;
    }
    if (w.forkedFrom || w.sha256 !== official?.workflows[w.id]) {
      if (official && Object.hasOwn(official.workflows, w.id)) modified = true;
      deviations.push('workflow:' + w.id);
    }
  }
  if (!builtIn(p.harness)) deviations.push('harness:' + p.harness);
  for (const m of p.models) if (m.custom) deviations.push('model:' + m.id);
  const trust: Trust = modified ? 'custom_or_modified' : deviations.length ? 'official_benchmark_custom_contender' : 'official_unmodified';
  return { trust, deviations };
}

export function rememberExecution(state: ExecutionHistory, identity: Engine) {
  const initial = state.execution;
  if (!initial || initial.releaseId !== identity.releaseId || initial.engineDigest !== identity.engineDigest) {
    state.originalReleaseId ??= initial?.releaseId ?? 'unknown';
    state.originalEngineDigest ??= initial?.engineDigest ?? 'unknown';
  }
  state.execution = identity;
}
// A saved pin documents execution but never authorizes a replacement package.
function savedWorkflowPins(runDir: string, state: RunState): Fingerprint[] {
  try {
    const previous = readSavedVerdict(runDir, state);
    return z.array(z.object({ id: identifiers, sha256: sha,
      forkedFrom: z.object({ id: identifiers, officialDigest: sha }).optional() })).parse(previous.provenance.workflows);
  } catch { return []; } // A missing or invalid verdict supplies no trusted pins.
}

export function provenance(state: RunState, track: ExamManifest, runDir: string, root: string, registryFile?: string): Provenance {
  const engine = engineIdentity();
  const profile = state.profile;
  if (!profile) throw new Error('Missing profile snapshot.');
  let gitVersion = 'unknown';
  try {
    const version = execFileSync('git', ['--version'], {
      encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    gitVersion = version.match(/\d+\.\d+(?:\.\d+)?/)?.[0] ?? 'unknown';
  } catch { /* An unavailable version probe must not discard the verdict. */ }
  const facts = { platform: process.platform, arch: process.arch, node: process.versions.node, git: gitVersion };
  let savedPins: Fingerprint[] | undefined;
  const workflows = state.config.arms.map(id => {
    try {
      const adapter = runAdapter(id, runDir, state.workflowPins);
      if (isWorkflowAdapter(adapter)) return { id, sha256: adapter.workflow.pin, forkedFrom: adapter.workflow.forkedFrom };
      // Built-in prompts belong to the executing release, not the regrader.
      savedPins ??= savedWorkflowPins(runDir, state);
      return savedPins.find(w => w.id === id) ?? { id, sha256: workflowFingerprint(root, adapter) };
    } catch {
      // Keep the recorded identity for offline review and explicitly downgrade the missing snapshot.
      savedPins ??= savedWorkflowPins(runDir, state);
      const pin = sha.safeParse(state.workflowPins?.[id]);
      const prior = savedPins.find(w => w.id === id && (!pin.success || w.sha256 === pin.data));
      return { id, sha256: pin.success ? pin.data : prior?.sha256 ?? hashBuffer('missing:' + id),
        forkedFrom: prior?.forkedFrom, snapshotMissing: true as const };
    }
  });
  runHarness(runDir, state);
  const data = {
    harness: state.harness, harnessDigest: state.harnessDigest, harnessVersion: state.harnessVersion, harnessRuntimeDigest: state.harnessRuntimeDigest,
    schemaVersion: 1 as const, ...engine, execution: state.execution,
    config: { ...state.config, ...(state.autoGrade === false && { autoGrade: false }) },
    branchedFrom: state.branchedFrom, sourceVerdictSha256: state.sourceVerdictSha256,
    originalReleaseId: state.originalReleaseId, originalEngineDigest: state.originalEngineDigest, resumedFrom: state.resumedFrom,
    environment: { ...facts, fingerprint: hashBuffer(canonical(facts)) },
    track: { id: track.trackId, trackVersion: track.trackVersion, sha256: state.trackDigest, forkedFrom: track.forkedFrom },
    workflows, profile: { id: profile.id, sha256: profileDigest(profile), forkedFrom: profile.forkedFrom },
    models: Object.entries(state.modelPins).map(([id, sha256]) => ({ id, sha256, custom: state.customModels?.includes(id) ?? false })),
    taskCommits: taskCommits(state),
  };
  let official;
  try { official = registryFile ? withData(loadDataRegistry(registryFile)) : loadRegistry(); }
  catch { /* A damaged registry cannot attest to a run. */ }
  return { ...data, ...classify(data, official) };
}
