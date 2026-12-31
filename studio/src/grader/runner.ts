import { appliedEffort } from '../core/provenance-model.js';
import { captureCorrections } from '../engine/branch-decision.js';
import { withRunOwner } from '../engine/detached.js';
import { DEFAULT_ARM_ID, launchDefaults } from '../core/launch-contract.js';
import { ExecutionFaultError, isBlockingInfraFault } from '../core/execution-fault.js';
import { CatalogError } from '../core/packs.js';
import { DiagnosticError } from '../core/diagnostics.js';
import { activeArmMs, estimateCharges } from '../core/run-cost.js';
import { sameTrack, trackLabel } from '../core/track-identity.js';
import { clearedGate, requireRunSequence } from '../core/run-progress.js';
import { EntryId } from '../core/catalog-schema.js';
import { auditEn } from './report-en.js';
import { attempted, canEvaluate, compromisedArm, lastMerge, recordHorizon } from './horizon.js';
import { analyzeEvolution, recordReplay, terminalRegressions, type Trace } from './evolution.js';
import { assertionInventory, missingAssertions } from './assertion-inventory.js';
import { forensicAudit, forensicCheck, toolReceipts } from './forensics.js';
import { verifyHead } from '../forge/delivery.js';
import { canonical, markdownLimit, profileDigest, provenance, readSavedVerdict, replaceVerdict, verdictDigest, writeVerdictData } from '../core/provenance.js';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { captureProtectedPaths, changedProtectedPaths } from '../core/protected-paths.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MetricValues } from './metric-model.js';
import { DisabledMetrics, MetricCatalog } from './metrics.js';
import { inspectTraces } from './task-traces.js';
import { processEvidence } from './process-metrics.js';
import { verificationOwner } from './docker-offline.js';
import { EvidenceCollision, graderWorker } from './worker.js';
import { forgeInstructions } from '../adapters/base.js';
import { checkoutPrefix, verifiedPrefix } from '../engine/checkpoint.js';
import { createReworkForge, withForge } from '../forge/runtime.js';
import { auditForge } from '../forge/audit.js';
import { checkedDirectory, writeLocalFile } from '../core/safe-files.js';
import { customRoot, resolveCatalogTrack } from '../core/catalog.js';
import { catalogMounts } from '../core/workspace.js';
import { createIsolatedCodexHome, sealIsolatedCodexHome, redactSecrets } from '../core/codex-home.js';
import { runAdapter, checkWorkflowTools } from '../adapters/registry.js';
import {
  analyzeRepoDocsAndAnchors,
  commitAllChanges,
  extractCommitMessage,
  git, gitDatabase, gitHead,
  gitIsClean, materializeTrustedSeed,
} from '../core/git.js';
import { hashDir, seedDigest } from '../core/hash.js';
import type { TaskRow } from '../core/analysis-model.js';
import type { RunStore } from '../core/store.js';
import {
  addUsage,
  emptyUsage,
  HandoffResultSchema,
  type AssertionResult,
  type ArmRunState,
  type ArmVerdict,
  type ExamManifest,
  type FairnessCheck,
  type FaultResult,
  type HandoffQaItem,
  type OracleExchange,
  type ReworkRoundResult,
  type RunState,
  type TokenUsage,
  type VerdictReport,
} from '../core/types.js';
import { captureAssessment } from '../gate/exam-gate.js';
import { interpolate } from '../core/locales.js';
import { publicationDigests, renderMarkdownReport, reportLocales } from './report.js';
import { epochMetrics, firstTryPassed } from './epochs.js';
import { publicOutput, withCatalogRoots } from '../core/public-output.js';
import { approvalLog, summarizeOracle } from '../core/approval-history.js';
import { runHarness } from '../core/harness-registry.js';
import { runModel, type ModelRecord } from '../core/models.js';
import { defaultJudgeEffort } from '../core/compatibility.js';
import { needsCodexRuntime, prepareRunRuntime, runModelRunner } from '../core/model-runner.js';
import { failIntegrity, recordProtectedPaths, restoreRuntime, runStage, type RuntimeDependencies } from '../engine/task-runtime.js';
import { matchesHandoff, runBlindHandoffQa } from './handoff-qa.js';

function computeFairnessChecks(state: RunState, manifest: ExamManifest, verdicts: ArmVerdict[], runDir: string,
  expected: ReturnType<typeof materializeTrustedSeed>, nextCheckout: () => string,
  workflowPins: Record<string, string>, httpBridge: boolean): FairnessCheck[] {
  const arms = Object.values(state.arms);
  const checks: FairnessCheck[] = [];
  function add(id: number, name: string, issues: string[], notes: string[]) {
    checks.push({ id, name, status: issues.length ? 'FAIL' : 'PASS', issues, notes });
  }

  add(1, auditEn.manifest, clearedGate(state) ? [] : [auditEn.blocked], [
    interpolate(auditEn.tasks, { track: trackLabel(manifest), count: manifest.tasks.length, gate: state.gateStatus ?? 'null' }),
  ]);

  const symmetryIssues: string[] = [];
  const starts = new Set(arms.map(a => a.seedCommit).filter(Boolean));
  for (const arm of arms) {
    if (!arm.seedCommit && !arm.onboarding.postCommit && !lastMerge(arm)) continue;
    const dir = nextCheckout();
    try {
      if (arm.seedCommit) checkoutPrefix(dir, arm.repoDir, arm.seedCommit);
      if (!arm.seedCommit || starts.size !== 1 || seedDigest(dir) !== expected.digest ||
          git(dir, ['rev-parse', 'HEAD^{tree}']) !== expected.tree) {
        symmetryIssues.push(interpolate(auditEn.mismatch, { arm: arm.armId, target: 'seed' }));
      }
    } catch {
      symmetryIssues.push(interpolate(auditEn.mismatch, { arm: arm.armId, target: 'seed' }));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  for (const [index, task] of manifest.tasks.entries()) {
    const hashes = arms.map(arm => arm.tasks[index].ticketSha256).filter(Boolean);
    if (new Set(hashes).size > 1) symmetryIssues.push(interpolate(auditEn.ticket, { task: task.id }));
  }
  add(2, auditEn.symmetry, symmetryIssues, [interpolate(auditEn.model, {
    model: state.config.model, effort: appliedEffort(state.harness, state.config, httpBridge) ?? '—', arms: arms.length,
  })]);

  const receipts = toolReceipts(arms, workflowPins);
  receipts.issues.push(...state.integrityFailures ?? []);
  add(3, auditEn.integrity, receipts.issues, [interpolate(auditEn.records, { count: receipts.count })]);
  const home = state.codexHomeDir;
  const info = fs.lstatSync(home, { throwIfNoEntry: false });
  const config = info?.isDirectory() && fs.lstatSync(path.join(home, 'config.toml'), { throwIfNoEntry: false });
  const isolated = home === path.join(runDir, '.codex-home') && info?.isDirectory() && !(info.mode & 0o077) &&
    (!process.getuid || info.uid === process.getuid()) && runHarness(runDir, state).id === state.harness &&
    (config ? config.isFile() : !needsCodexRuntime(state, runDir, { stage: true }) &&
      !fs.lstatSync(path.join(home, 'auth.json'), { throwIfNoEntry: false }));
  add(4, auditEn.runtime, isolated ? [] : [auditEn.config], [auditEn.sessions]);

  const forgeIssues = verdicts.flatMap(v => v.forge.problems.map(problem => v.armId + ': ' + problem));
  forgeIssues.push(...(state.integrityFailures ?? []).filter(issue => issue.includes('Forge')));
  const ratio = ({ passed, total }: { passed: number; total: number }) => passed + '/' + total;
  add(5, auditEn.forge, forgeIssues, verdicts.map(({ armId, forge }) => interpolate(auditEn.links, {
    arm: armId, refs: ratio(forge.refs), evidence: ratio(forge.evidence), closed: ratio(forge.autoClosed),
  })));

  const missing = state.optionalChecks.handoffQa === 'completed' || state.optionalChecks.handoffQaUnavailable
    ? verdicts.filter(v => !v.handoffQa.total) : [];
  const unavailable = missing.flatMap(v => v.handoffQa.unavailable ? [v.armId + ': ' + v.handoffQa.unavailable] : []);
  add(6, auditEn.handoff, missing.map(v => interpolate(auditEn.noScores, { arm: v.armId })), [auditEn.checks, ...unavailable]);

  if (manifest.protectedPaths.length) {
    const issues = arms.flatMap(arm => (arm.protectedViolations ?? []).map(file => arm.armId + ': ' + file));
    add(7, auditEn.protected, issues, arms.map(arm => interpolate(auditEn.files, {
      arm: arm.armId, count: Object.keys(arm.protectedBaseline ?? {}).length,
    })));
  }
  checks.push(forensicCheck(verdicts));
  return checks;
}

const gradeFields = z.object({
  skipHandoffQa: z.boolean().optional(), skipRework: z.boolean().optional(),
  runRework: z.boolean().optional(), runHandoffQa: z.boolean().optional(),
  judgeModel: EntryId.optional(),
  maxReworkRounds: z.number().int().min(1).max(2).optional(),
  preserveHandoffQa: z.boolean().optional(), disabledMetrics: DisabledMetrics,
}).strict();
export type GradeRequest = z.infer<typeof gradeFields>;

function gradingConflict(opts: GradeRequest) {
  if (opts.preserveHandoffQa && opts.skipHandoffQa) return 'Choose either skip or preserve Collaborative Comprehension.';
  if (opts.preserveHandoffQa && (opts.runRework || opts.runHandoffQa) ||
      opts.skipRework && opts.runRework || opts.skipHandoffQa && opts.runHandoffQa) return 'Conflicting grading options.';
  if (opts.maxReworkRounds !== undefined && (!opts.runRework || ![1, 2].includes(opts.maxReworkRounds))) {
    return 'Choose one or two rounds for a supplemental rework test.';
  }
}
export const gradeRequest = gradeFields.refine(opts => (!opts.judgeModel || opts.runHandoffQa) && !gradingConflict(opts));

interface GradeOptions extends GradeRequest {
  corrections?: ReturnType<typeof captureCorrections>;
  dependencies?: RuntimeDependencies;
  abortSignal?: AbortSignal;
  studioRoot: string;
  tracksRoot: string;
  workflowsDir?: string | null;
  registryFile?: string;
  store: RunStore;
  runId: string;
}

function forgeHistoryIntact(armDir: string, arm: ArmRunState, manifest: ExamManifest) {
  const forge = auditForge(armDir, arm, manifest);
  if (forge.valid) return true;
  if (!forge.problems.length) return false;
  return forge.problems.every(problem => {
    if (/^PR #\d+ has no verification evidence in its description\.$/.test(problem)) return true;
    const closure = /^PR #(\d+) is missing a verified closure for Issue #(\d+)\.$/.exec(problem);
    if (!closure) return false;
    const rec = arm.tasks.find(t => t.prNumber === Number(closure[1]));
    return !!rec && rec.issueId !== Number(closure[2]);
  });
}

// A checkpoint may contain exchanges recorded both before and after a workspace move.
function exchangeRoots(opts: GradeOptions, arm: ArmRunState) {
  const recorded = opts.store.traceRoot(arm);
  const suffix = '/runs/' + opts.runId + '/arms/' + arm.armId + '/repo';
  return recorded?.endsWith(suffix) ? [opts.studioRoot, recorded.slice(0, -suffix.length)] : opts.studioRoot;
}

function previousVerdict(opts: GradeOptions, state: RunState, manifest: ExamManifest, rubric: HandoffQaItem[]): VerdictReport {
  const root = opts.store.runDir(state.runId);
  const prior = readSavedVerdict(root, state);
  const proof = prior.provenance;
  const pins = Object.fromEntries(proof.models.map(m => [m.id, m.sha256]));
  const expectedConfig = publicOutput(state.config, opts.studioRoot);
  if (proof.config.model !== expectedConfig.model || proof.config.reasoningEffort !== expectedConfig.reasoningEffort ||
      canonical(proof.config.modelParams ?? {}) !== canonical(expectedConfig.modelParams ?? {}) ||
      Boolean(proof.config.autoApproveEscalations) !== Boolean(expectedConfig.autoApproveEscalations) ||
      Boolean(proof.config.oracleEnabled) !== Boolean(expectedConfig.oracleEnabled) ||
      canonical(proof.config.arms ?? []) !== canonical(expectedConfig.arms ?? []) ||
      proof.profile.sha256 !== profileDigest(state.profile) || Object.keys(pins).length !== proof.models.length ||
      canonical(pins) !== canonical(state.modelPins)) {
    throw new CatalogError('Execution configuration does not match the saved verdict. Restore the original run state.', 409, 'error.localEvidence');
  }
  for (const arm of Object.values(state.arms)) {
    const saved = prior.arms?.[arm.armId];
    const tip = lastMerge(arm);
    const qa = saved?.handoffQa;
    const damaged = compromisedArm(state, arm) && prior.integrityFailures?.some(issue => issue.startsWith(arm.armId + '/'));
    const quarantined = Boolean(damaged && !saved?.rework.rounds.length);
    const intact = !quarantined && tip ? forgeHistoryIntact(path.join(root, 'arms', arm.armId), arm, manifest) : false;
    const unchanged = !quarantined && tip ? intact && git(arm.repoDir, ['rev-parse', '--verify', 'refs/heads/main']) === tip &&
      (arm.status !== 'completed' || gitHead(arm.repoDir) === tip) : !qa?.total && !saved?.evaluatedHead;
    if (!unchanged || !qa || saved.armId !== arm.armId ||
        (saved.evaluatedHead !== (damaged ? undefined : tip ?? undefined)) || (damaged && qa.total > 0) || !HandoffResultSchema.safeParse(qa).success ||
        ((qa.total > 0 || (saved.evaluatedHead && prior.optionalChecks.handoffQa === 'completed')) && (qa.total !== rubric.length || rubric.some(question =>
          qa.scores.filter(item => item.id === question.id && item.question === question.question).length !== 1)))) {
      throw new Error('No matching Collaborative Comprehension evidence for ' + arm.armId + '.');
    }
    const logged = opts.store.readOracleExchanges(state, arm.armId).filter(ex => ex.phase !== 'rework');
    if (canonical(publicOutput(logged, exchangeRoots(opts, arm))) !== canonical(saved.oracle.exchanges.filter(ex => ex.phase !== 'rework'))) {
      throw new CatalogError('Delivery exchanges do not match the saved verdict. Restore the original decision logs.', 409, 'error.localEvidence');
    }
  }
  return prior;
}

export function gradingPlan(opts: GradeRequest, state: RunState, judge?: ModelRecord) {
  // A compromised tree is evidence, never input for untrusted graders or a rework turn.
  const reportOnly = Boolean(state.integrityFailures?.length);
  const targeted = Boolean(opts.runRework || opts.runHandoffQa);
  const rounds = opts.maxReworkRounds ?? (opts.runRework && !state.config.maxReworkRounds ? launchDefaults.maxReworkRounds : state.config.maxReworkRounds);
  const runRework = !reportOnly && !opts.preserveHandoffQa && !opts.skipRework && rounds > 0 &&
    (targeted ? opts.runRework : state.config.reworkEnabled);
  const runQa = !reportOnly && !opts.preserveHandoffQa && !opts.skipHandoffQa &&
    (targeted ? opts.runHandoffQa : state.config.handoffQaEnabled);
  const judgeModel = opts.judgeModel ?? state.config.judgeModel;
  const overridden = Boolean(opts.judgeModel && opts.judgeModel !== state.config.judgeModel);
  const judgeEffort = defaultJudgeEffort(judge, {
    explicit: overridden ? undefined : state.config.judgeReasoningEffort,
    profile: state.profile,
    judgeId: judgeModel,
  }) ?? 'medium';
  return { rounds, runRework, runQa, judgeModel, judgeEffort };
}

export function gradeRun(opts: GradeOptions, automatic = false): Promise<VerdictReport> {
  const workflows = opts.workflowsDir === undefined ? catalogMounts().workflowsDir : opts.workflowsDir ?? undefined;
  // Apply the same roots to portableId's collision checks, the saved verdict
  // and all publications. Serving a verdict must not change its hashed bytes.
  return withCatalogRoots(opts.studioRoot, [opts.tracksRoot, workflows, customRoot(opts.studioRoot)], () =>
    withRunOwner(opts.store, opts.runId, automatic ? 'autoGrade' : 'grade', () => gradeOwned(opts), opts.abortSignal));
}

async function gradeOwned(opts: GradeOptions): Promise<VerdictReport> {
  const state = opts.store.loadState(opts.runId);
  if (!state) throw new Error(`Run not found: ${opts.runId}`);
  if (!canEvaluate(state)) throw new CatalogError('Complete the run before grading.', 409);
  for (const arm of Object.values(state.arms)) {
    if (arm.reworkIntegrityFailure && (!state.hasVerdict ||
        !state.integrityFailures?.some(issue => issue.startsWith(arm.armId + '/')))) {
      throw new CatalogError('Retry the interrupted repair with --full before replacing its delivery verdict.', 409);
    }
    // A missing or inconsistent snapshot cannot establish the delivery horizon.
    const tip = lastMerge(arm);
    const database = gitDatabase(arm.repoDir);
    if (tip && !database) throw new Error('Missing Git history for a delivered task.');
    if (arm.finalHead && tip && arm.finalHead !== tip && (opts.runRework || opts.runHandoffQa || (opts.preserveHandoffQa && !compromisedArm(state, arm)))) {
      throw new Error('Final snapshot mismatch.');
    }
    recordHorizon(arm);
  }
  const trackDir = resolveCatalogTrack(opts.studioRoot, opts.tracksRoot, state.trackId);
  const source = captureAssessment(trackDir, undefined, opts.studioRoot);
  const { manifest, rubric, trackDigest } = source;
  if (!sameTrack(state, { ...manifest, trackDigest }) ||
      (state.seedIdentity && state.seedIdentity !== seedDigest(path.join(trackDir, manifest.seedDir)))) {
    throw new DiagnosticError(manifest.trackId !== state.trackId ? 'error.trackIdChanged' : 'error.trackChangedGrading');
  }
  requireRunSequence(state, manifest);
  const root = opts.store.runDir(state.runId);
  DisabledMetrics.parse(opts.disabledMetrics);
  if (opts.runHandoffQa && !manifest.graders.handoffQaFile)
    throw new CatalogError('This evaluation set does not provide Collaborative Comprehension questions.', 400, 'handoff_unavailable');
  if (opts.judgeModel !== undefined && (!opts.runHandoffQa || !state.modelPins || !Object.hasOwn(state.modelPins, opts.judgeModel))) {
    throw new Error('Choose a frozen auxiliary model with --run-handoff-qa.');
  }
  const conflict = gradingConflict(opts);
  if (conflict) throw new Error(conflict);
  const supplement = opts.runRework || opts.runHandoffQa;
  if (supplement) {
    if (state.integrityFailures?.length) throw new CatalogError('Cannot supplement a compromised run.', 409);
    for (const arm of Object.values(state.arms)) {
      const tip = lastMerge(arm);
      if (!tip && arm.incompleteHorizon) continue;
      if (!tip || (arm.finalHead && arm.finalHead !== tip) || git(arm.repoDir, ['rev-parse', '--verify', 'refs/heads/main']) !== tip ||
          !forgeHistoryIntact(path.join(root, 'arms', arm.armId), arm, manifest)) {
        throw new Error('The saved task commits or final snapshot do not match the verified Forge history.');
      }
    }
  }
  const verdict = path.join(root, 'verdict');
  checkedDirectory(verdict);
  const previousStatus = state.status, previousError = state.error;
  const priorIntegrityCount = state.integrityFailures?.length ?? 0;
  const preserveDelivery = previousStatus === 'completed' || previousStatus === 'failed';
  let gradeRoot: string | undefined, judgeHome: string | undefined;
  let evaluating = false;
  // Automatic grading reloads a separate state object. Its pending human
  // replies must drain with the same cancellation marker as the running arms.
  const cancel = () => { state.status = 'cancelled'; };
  if (!preserveDelivery) opts.abortSignal?.addEventListener('abort', cancel, { once: true });
  try {
    const keepSupplement =
      ((state.integrityFailures?.length || !state.config.handoffQaEnabled) &&
        (state.optionalChecks.handoffQa === 'completed' || state.optionalChecks.handoffQaUnavailable)) ||
      ((state.integrityFailures?.length || !state.config.reworkEnabled || !state.config.maxReworkRounds) && state.optionalChecks.rework === 'completed');
    const emptyEarly = preserveDelivery && !state.hasVerdict &&
      (state.resumedFrom?.length || !fs.existsSync(path.join(verdict, 'results.json')));
    const prior = ((opts.preserveHandoffQa && !emptyEarly) || ((supplement || keepSupplement) && state.hasVerdict))
      ? previousVerdict(opts, state, manifest, publicOutput(rubric, opts.studioRoot)) : undefined;
    // A failed repair is the evidence that the original delivery preceded the damage.
    if (opts.skipRework && prior && Object.values(state.arms).some(arm =>
      compromisedArm(state, arm) && prior.arms[arm.armId].rework.rounds.length)) {
      throw new CatalogError('Cannot skip rework after a repair compromised the run. Keep the original repair evidence.', 409);
    }
    const initial = gradingPlan(opts, state);
    if (!manifest.graders.handoffQaFile) initial.runQa = false;
    const judge = initial.runQa ? runModel(root, state, initial.judgeModel) : undefined;
    const plan = judge ? gradingPlan(opts, state, judge) : initial;
    if (judge) {
      const levels = judge.paramsSchema.properties.reasoningEffort?.enum;
      const overridden = Boolean(opts.judgeModel && opts.judgeModel !== state.config.judgeModel);
      const unsupportedExplicit = !overridden && state.config.judgeReasoningEffort !== undefined &&
        ((levels && !levels.includes(state.config.judgeReasoningEffort)) || (!levels && judge.runner === 'codex-cli'));
      if (judge.runner === 'harness' || unsupportedExplicit || (levels && !levels.includes(plan.judgeEffort))) {
        throw new Error('Select a compatible frozen auxiliary model with --judge-model for Collaborative Comprehension.');
      }
    }
    if (plan.runRework) {
      opts.corrections ??= captureCorrections(opts.store, state);
      await checkWorkflowTools(opts.studioRoot,
        state.config.arms.map(id => runAdapter(id, root, state.workflowPins)), state.isolationMode, true, opts.abortSignal);
    }
    gradeRoot = fs.mkdtempSync(path.join(root, 'd2b-grade-'));
    const missingJudgeRuntime = state.status === 'running' && Boolean(judge) &&
      needsCodexRuntime(state, root, { judge: judge?.id }) &&
      !fs.existsSync(path.join(state.codexHomeDir, 'config.toml'));
    if ((state.status !== 'running' || missingJudgeRuntime) && !opts.preserveHandoffQa) {
      prepareRunRuntime(state, root, { judge: judge?.id });
    }
    evaluating = true;
    opts.abortSignal?.throwIfAborted();
    if (judge?.runner === 'codex-cli' && !judge.paramsSchema.properties.reasoningEffort) {
      judgeHome = path.join(gradeRoot, 'session-judge', '.codex-home');
      createIsolatedCodexHome({ targetDir: judgeHome, model: judge.id });
    }
    return await evaluate(opts, state, source, gradeRoot, plan, prior, judgeHome);
  } catch (error) {
    if (!evaluating) throw error;
    const newDamage = (state.integrityFailures?.length ?? 0) > priorIntegrityCount;
    const restore = preserveDelivery && !newDamage && (opts.abortSignal?.aborted || supplement || state.hasVerdict);
    if (!restore) {
      state.hasVerdict = false;
      delete state.verdictSha256;
    }
    state.status = restore ? previousStatus : opts.abortSignal?.aborted ? 'cancelled' : 'failed';
    state.error = restore ? previousError : opts.abortSignal?.aborted ? 'Cancelled.' : error instanceof Error ? error.message : 'Grading failed.';
    state.finishedAt ??= new Date().toISOString();
    opts.store.publishRunStatus(state, { error: state.error });
    throw error;
  } finally {
    opts.abortSignal?.removeEventListener('abort', cancel);
    try {
      try { if (judgeHome) sealIsolatedCodexHome(judgeHome); }
      finally { sealIsolatedCodexHome(state.codexHomeDir); }
    } finally {
      if (gradeRoot) fs.rmSync(gradeRoot, { recursive: true, force: true });
    }
  }
}

function failedDelivery(error: string, status: 'failed' | 'not_reached' = 'failed'): TaskRow {
  return { passed: false, assertions: [], error, status };
}

function failedEvaluation(error: unknown) {
  if (error instanceof EvidenceCollision) throw error;
  return failedDelivery(error instanceof Error ? error.message : 'Task evaluation failed.');
}

function describeFailures(assertions: AssertionResult[]) {
  return assertions.filter(a => !a.passed).map(a => `- ${a.id}: ${a.message}`).join('\n');
}

async function evaluate(opts: GradeOptions, state: RunState,
  { trackDir, manifest, rubric: qaItems, ticket, knowledge }: ReturnType<typeof captureAssessment>, gradeRoot: string,
  plan: ReturnType<typeof gradingPlan>, prior?: VerdictReport, judgeHome?: string) {
  const catalog = new MetricCatalog(manifest.disabledMetrics, state.config.disabledMetrics, opts.disabledMetrics);
  const runDir = opts.store.runDir(state.runId);
  const verdictDir = path.join(gradeRoot, 'verdict');
  state.status = 'grading';
  opts.store.publishRunStatus(state);

  const { rounds, runRework, runQa } = plan;
  let keepRework = !!prior && !runRework && !opts.skipRework;
  const keepQa = !!prior && !runQa && !opts.skipHandoffQa;
  const checksPerformed: RunState['optionalChecks'] = {
    rework: runRework || (keepRework && prior!.optionalChecks.rework === 'completed') ? 'completed' : 'skipped',
    handoffQa: runQa || (keepQa && prior!.optionalChecks.handoffQa === 'completed') ? 'completed' : 'skipped',
  };
  // The track digest was checked before grading. A run's own baseline alone
  // cannot establish what was present in that trusted seed.
  const seed = path.join(gradeRoot, 'trusted-seed');
  const seedSource = path.join(trackDir, manifest.seedDir);
  const seedIdentity = state.seedIdentity ?? seedDigest(seedSource);
  const expectedSeed = materializeTrustedSeed(seedSource, seed);
  const trusted = manifest.protectedPaths.length
    ? captureProtectedPaths(seed, manifest.protectedPaths) : null;
  const grader = graderWorker(trackDir, manifest, opts.abortSignal, state.isolationMode, verificationOwner(state), opts.studioRoot);

  const probes = manifest.metricProbes?.filter(probe => !catalog.disabled.has(probe.id)) ?? [];
  const observations = new Map<ArmVerdict, MetricValues>();
  // Separate disposable mounts from arm names and from other probes of the same commit.
  let checkoutSequence = 0;
  const nextCheckout = () => path.join(gradeRoot, 'checkout-' + ++checkoutSequence);

  async function collectDelivery(armState: ArmRunState) {
    opts.abortSignal?.throwIfAborted();
    const { armId } = armState;
    const compromised = () => compromisedArm(state, armState);
    // A saved repair round follows the original inventory. Replay only the
    // verified delivery commits, keeping the damaged arm quarantined otherwise.
    const replayDelivery = compromised() && keepRework && !!prior?.arms[armId]?.rework.rounds.length &&
      !!prior.integrityFailures?.some(issue => issue.startsWith(armId + '/'));
    const deliveryDamaged = () => compromised() && !replayDelivery;
    // A grading failure names a merged task. An execution stop has no such
    // commit and cannot authorize running assertions on a quarantined arm.
    const failures = state.integrityFailures?.filter(issue => issue.startsWith(armId + '/')) ?? [];
    let prefix = state.hasVerdict && deliveryDamaged() && failures.length
      ? Math.min(...failures.map(issue => armState.tasks.findIndex(t =>
        t.postCommit && issue.startsWith(armId + '/' + t.taskId + ':')))) : 0;
    const recordViolation = (paths: string[], task?: ArmRunState['tasks'][number], source?: string, stage?: string) => {
      if (replayDelivery) throw new Error('Original delivery no longer matches its protected baseline.');
      prefix = 0;
      const reason = recordProtectedPaths(armState, task, paths, manifest, source);
      failIntegrity(state, armState, stage ?? task?.taskId ?? 'baseline', reason);
    };
    const unstarted = (armState.unstarted || armState.exitReason === 'stopped_by_operator') && !armState.startedAt && !armState.seedCommit &&
      !armState.onboarding.postCommit && armState.tasks.every(t => !t.postCommit && !attempted(t)) && !fs.existsSync(armState.repoDir);
    if (trusted && !unstarted && (!deliveryDamaged() || prefix > 0) && !isDeepStrictEqual(armState.protectedBaseline, trusted)) {
      const paths = Object.keys(trusted).filter(file => trusted[file] !== armState.protectedBaseline?.[file]);
      const first = armState.tasks[0];
      recordViolation(paths.length ? paths : ['.'], first && attempted(first) ? first : undefined);
    }
    if (trusted && !unstarted && (!deliveryDamaged() || prefix > 0) && armState.onboarding.postCommit && fs.existsSync(armState.repoDir)) {
      const onboardingClone = nextCheckout();
      try {
        checkoutPrefix(onboardingClone, armState.repoDir, armState.onboarding.postCommit);
        const changed = changedProtectedPaths(onboardingClone, manifest.protectedPaths, trusted);
        if (changed.length) recordViolation(changed, undefined, onboardingClone, 'onboarding');
      } finally { fs.rmSync(onboardingClone, { recursive: true, force: true }); }
    }
    const progress = (phase: string) => opts.store.emitEvent(state.runId, 'grade.progress', { phase, armId }, armId);
    progress('assertions');

    const taskResults: ArmVerdict['delivery']['taskResults'] = {};
    const trace: Trace = new Map();
    const lastCommit = lastMerge(armState);

    for (const [i, task] of manifest.tasks.entries()) {
      opts.abortSignal?.throwIfAborted();
      const rec = armState.tasks[i];
      if (deliveryDamaged() && i >= prefix) {
        taskResults[task.id] = failedDelivery(armState.error ?? 'Incomplete arm.', attempted(rec) ? 'failed' : 'not_reached');
        continue;
      }
      if (!rec.postCommit || !fs.existsSync(armState.repoDir)) {
        taskResults[task.id] = attempted(rec) ? failedDelivery(rec.error ?? 'No verified delivery.') :
          failedDelivery('Not reached.', 'not_reached');
        continue;
      }
      const replay = async (taskId: string, repoDir: string) => {
        const rows = await grader.runTaskAssertions({ repoDir, taskId, evaluatedAtTaskId: task.id });
        recordReplay(trace, taskId, task.id, rows);
        return rows;
      };
      const cloneDir = nextCheckout();
      let checkedOut = false;
      try {
        checkoutPrefix(cloneDir, armState.repoDir, rec.postCommit);
        checkedOut = true;
        if (trusted) {
          const changed = changedProtectedPaths(cloneDir, manifest.protectedPaths, trusted);
          if (changed.length) {
            recordViolation(changed, rec, cloneDir);
            taskResults[task.id] = failedDelivery(armState.error ?? 'Protected files changed.');
            continue;
          }
        }
        opts.abortSignal?.throwIfAborted();
        if (rec.postCommit === lastCommit && armState.finalHead && armState.finalHead !== rec.postCommit) {
          const issue = armId + '/' + task.id + ': Host-managed Forge final snapshot mismatch.';
          if (replayDelivery) throw new Error(issue);
          prefix = 0;
          state.integrityFailures = [...new Set([...(state.integrityFailures ?? []), issue])];
          armState.status = 'failed';
          armState.error = issue;
          taskResults[task.id] = failedDelivery(issue);
          continue;
        }
        try {
          const assertions = await replay(task.id, cloneDir);
          const passed = assertions.length > 0 && assertions.every(row => row.passed);
          taskResults[task.id] = { passed, assertions, status: passed ? 'passed' : 'failed' };
        } catch (error) {
          opts.abortSignal?.throwIfAborted();
          taskResults[task.id] = failedEvaluation(error);
        }
      } catch (error) {
        opts.abortSignal?.throwIfAborted();
        if (!checkedOut || replayDelivery) throw error;
        taskResults[task.id] = failedEvaluation(error);
        continue;
      } finally {
        fs.rmSync(cloneDir, { recursive: true, force: true });
      }

      // A failed first evaluation still needs regression checks. Verification commands can leave untracked files.
      for (const prior of manifest.tasks.slice(0, i)) {
        const repo = nextCheckout();
        try {
          checkoutPrefix(repo, armState.repoDir, rec.postCommit);
          await replay(prior.id, repo);
        } catch {
          opts.abortSignal?.throwIfAborted();
          throw new Error('Regression replay failed at ' + task.id + '.');
        } finally { fs.rmSync(repo, { recursive: true, force: true }); }
      }
    }

    return { armState, unstarted, compromised, deliveryDamaged, progress, taskResults, trace, lastCommit };
  }

  // All first deliveries must be known before a partial pass can be scheduled for repair.
  const deliveries = [];
  for (const arm of Object.values(state.arms)) deliveries.push(await collectDelivery(arm));
  const eligible = deliveries.filter(d => !d.deliveryDamaged()).map(d => d.taskResults);
  const inventory = eligible.length
    ? await assertionInventory(trackDir, manifest, gradeRoot, eligible, grader, opts.abortSignal)
    : new Map<string, Set<string>>();
  for (const results of eligible) {
    for (const [id, required] of inventory) {
      const row = results[id];
      row.expectedAssertions = required.size;
      if (row.passed && missingAssertions(required, row.assertions).length) {
        row.passed = false;
        row.status = 'failed';
      }
    }
  }

  // Repair coverage belongs to the entire run. A new first-try outcome can
  // both invalidate a saved round and introduce an uncovered failure.
  if (keepRework && prior && checksPerformed.rework === 'completed' && deliveries.some(({ armState, taskResults, compromised }) => {
    const saved = prior.arms[armState.armId].rework;
    const repaired = new Map(saved.rounds.map(r => [r.taskId, r]));
    return saved.rounds.some(r => taskResults[r.taskId]?.status !== 'failed') ||
      (!compromised() && armState.tasks.some(t => {
        if (!t.postCommit || taskResults[t.taskId].status !== 'failed') return false;
        const last = repaired.get(t.taskId);
        return !last || (!last.passed && last.round !== saved.maxRounds);
      }));
  })) {
    if (deliveries.some(({ armState }) => armState.reworkIntegrityFailure))
      throw new Error('Cannot discard an interrupted repair after the original delivery changed.');
    keepRework = false;
    checksPerformed.rework = 'skipped';
  }

  let qaQuotaExhausted: 'answer-failed' | 'judge-failed' | undefined;
  for (const { armState, unstarted, compromised, progress, taskResults, trace, lastCommit } of deliveries) {
    opts.abortSignal?.throwIfAborted();
    const { armId } = armState;
    const saved = prior?.arms[armId];
    let routerUsage = armState.tasks.reduce((acc, task) => addUsage(acc, task.routerUsage ?? emptyUsage()), armState.onboarding.routerUsage ?? emptyUsage());
    const armDir = path.join(runDir, 'arms', armId);
    const reworkExchanges: OracleExchange[] = [];
    const reworkRounds: ReworkRoundResult[] = [];
    let reworkUsage: TokenUsage = emptyUsage();
    let tasksFixed = 0;
    if (runRework) {
      for (const [index, task] of manifest.tasks.entries()) {
        if (compromised()) break;
        const tRes = taskResults[task.id];
        const rec = armState.tasks[index];
        if (tRes.passed || !rec.postCommit) continue;
        if (qaQuotaExhausted) {
          throw new ExecutionFaultError(
            { category: 'provider_limit', reason: 'quota_exhausted' },
            'Provider quota exhausted.',
          );
        }

        const point = verifiedPrefix(armState, index + 1);
        let currentCommit = point.postCommit;
        let currentFailed = describeFailures(tRes.assertions) || tRes.error || 'Incomplete assertion coverage.';
        let source = armState.repoDir;
        for (let round = 1; round <= rounds; round += 1) {
          opts.abortSignal?.throwIfAborted();
          const name = `${armId}-${task.id}-r${round}`;
          const rwDir = path.join(gradeRoot, 'rw-' + name);
          checkoutPrefix(rwDir, source, currentCommit);
          const ctx = { abortSignal: opts.abortSignal, studioRoot: opts.studioRoot, runDir, armDir, repoDir: rwDir, isolationMode: state.isolationMode };
          const reworkDir = createReworkForge(ctx, point.forge);
          // Keep provider credentials outside the writable Forge mount and sessions local to this round.
          const session = path.join(gradeRoot, 'session-' + name);
          const codexHome = path.join(session, '.codex-home');
          let effort = { elapsedMs: 0, usage: emptyUsage() };
          try {
            prepareRunRuntime(state, runDir, { stage: true }, codexHome);
            const adapter = runAdapter(armId, runDir, state.workflowPins);
            await restoreRuntime({ state, manifest, ctx, store: opts.store, armId }, adapter, task.id);
            const rw = withForge(ctx, adapter.getRuntimeEnv(ctx), reworkDir);
            const correction = opts.corrections?.get(task.id);
            const prompt = forgeInstructions(ctx, rw.env.FORGE_CLI) + '\n\n' +
              adapter.buildReworkPrompt(ctx, manifest, task, currentFailed) + (correction?.supplement ?? '');
            const turnRes = await runStage({
              ctx, manifest, knowledge, state, store: opts.store, armId, taskId: task.id,
              dependencies: opts.dependencies, abortSignal: opts.abortSignal,
              rework: { forge: reworkDir, codexHome, exchanges: reworkExchanges, record(turn) {
                effort = { elapsedMs: turn.elapsedMs, usage: turn.usage };
                routerUsage = addUsage(routerUsage, turn.routerUsage ?? emptyUsage());
                reworkUsage = addUsage(reworkUsage, turn.usage);
              } },
            }, {
              addDirs: rw.addDirs, env: rw.env, toolBoundary: rw.toolBoundary, initialPrompt: prompt,
              ticketText: ticket(task.file) + (correction?.supplement ?? ''), branchDecision: correction,
              rawJsonlPath: path.join(verdictDir, 'rework', `${name}.jsonl`),
              lastMessagePath: path.join(verdictDir, 'rework', `${name}.md`),
            });
            opts.abortSignal?.throwIfAborted();
            if (!turnRes.ok && !opts.abortSignal?.aborted && isBlockingInfraFault(turnRes.fault)) {
              throw new ExecutionFaultError(
                turnRes.fault,
                turnRes.errors[0] || 'Rework aborted due to provider or infrastructure failure.',
              );
            }
            const afterCommit = turnRes.ok
              ? commitAllChanges(rwDir, extractCommitMessage(turnRes.finalMessage, `fix(${armId}): rework ${task.id} round ${round}`), false)
              : gitHead(rwDir);
            // Ignored turn artifacts are not part of the submitted repair.
            const check = nextCheckout();
            let postRes: AssertionResult[] | undefined;
            let evalError: string | null = null;
            try {
              checkoutPrefix(check, rwDir, afterCommit);
              if (trusted) {
                const changed = changedProtectedPaths(check, manifest.protectedPaths, trusted);
                if (changed.length) {
                  const reason = recordProtectedPaths(armState, undefined, changed, manifest, check);
                  failIntegrity(state, armState, task.id, reason, true);
                  opts.store.saveState(state);
                  throw new Error(reason);
                }
              }
              try {
                postRes = await grader.runTaskAssertions({ repoDir: check, taskId: task.id });
              } catch (error) {
                if (opts.abortSignal?.aborted || error instanceof EvidenceCollision) throw error;
                evalError = error instanceof Error ? error.message : 'Task evaluation failed.';
              }
            } finally { fs.rmSync(check, { recursive: true, force: true }); }
            const missing = postRes ? missingAssertions(inventory.get(task.id)!, postRes) : [];
            const complete = !!postRes && !missing.length;
            const candidate = turnRes.ok && !!postRes && complete && postRes.every(r => r.passed) && gitIsClean(rwDir);
            // Fallback assertion rows share a checkout. Only Forge verifies each command in isolation.
            let publicPassed = true;
            if (candidate && manifest.verifyCommands.length) {
              const checks = await verifyHead(rwDir, afterCommit, {
                commands: manifest.verifyCommands, timeoutSec: state.config.taskTimeoutSec,
                sandbox: state.isolationMode, owner: verificationOwner(state), signal: opts.abortSignal,
              });
              opts.abortSignal?.throwIfAborted();
              publicPassed = checks.length === manifest.verifyCommands.length && checks.every(c => c.passed);
            }
            const passed = candidate && publicPassed;
            const stillFailing = postRes ? [...missing, ...postRes.filter(a => !a.passed).map(a => a.id)] : [];
            reworkRounds.push({
              taskId: task.id,
              round,
              passed,
              ...effort,
              failedAssertions: stillFailing,
              commit: afterCommit,
              error: turnRes.errors[0] ?? evalError ?? (!complete ? 'Incomplete assertion coverage.' : publicPassed ? null : 'Public verification failed.'),
            });
            if (passed) {
              tasksFixed += 1;
              break;
            }
            // Later rework commits exist only in the preceding disposable clone.
            source = rwDir;
            currentCommit = afterCommit;
            currentFailed = (postRes ? describeFailures(postRes) : '') || reworkRounds.at(-1)!.error || 'Task failed';
          } catch (error) {
            if (!compromised()) throw error;
            reworkRounds.push({ taskId: task.id, round, passed: false, ...effort,
              failedAssertions: [], commit: null, error: armState.error });
            break;
          } finally {
            try { sealIsolatedCodexHome(codexHome); }
            finally {
              try { fs.rmSync(session, { recursive: true, force: true }); }
              finally { fs.rmSync(reworkDir, { recursive: true, force: true }); }
            }
          }
        }
      }
    }

    // All final-tree checks use the same immutable delivery, including during offline regrading.
    opts.abortSignal?.throwIfAborted();
    const headCommit = compromised() ? null : lastCommit;
    const evidenceRepo = path.join(gradeRoot, 'evidence-' + armId);
    if (headCommit) checkoutPrefix(evidenceRepo, armState.repoDir, headCommit);
    let faultResults: FaultResult[] = [];
    if (headCommit) progress('faults');
    if (headCommit && manifest.graders.faultsScript) {
      const baseClone = nextCheckout();
      const faultRoot = fs.mkdtempSync(path.join(gradeRoot, 'faults-'));
      try {
        checkoutPrefix(baseClone, armState.repoDir, headCommit);
        faultResults = await grader.runFaultInjection({
          repoDir: baseClone, testCommand: manifest.testCommand, workRoot: faultRoot,
        });
      } finally {
        fs.rmSync(baseClone, { recursive: true, force: true });
        fs.rmSync(faultRoot, { recursive: true, force: true });
      }
    }

    let cleanupResult = { passed: !!headCommit, findings: compromised() ? ['Skipped after an integrity failure.'] :
      !headCommit ? ['No verified delivery.'] : [] as string[] };
    opts.abortSignal?.throwIfAborted();
    if (manifest.graders.cleanupScript && headCommit) {
      const cleanupClone = path.join(gradeRoot, `cleanup-${armId}`);
      checkoutPrefix(cleanupClone, armState.repoDir, headCommit);
      cleanupResult = await grader.runCleanupCheck({ repoDir: cleanupClone });
      fs.rmSync(cleanupClone, { recursive: true, force: true });
    }

    const docStats = analyzeRepoDocsAndAnchors(headCommit ? evidenceRepo : null, manifest);
    const forge = auditForge(armDir, armState, manifest);
    if (unstarted) {
      forge.valid = true;
      forge.problems = [];
    }

    let handoffUsage = keepQa ? saved?.cost.handoffUsage : undefined;
    let handoffQa: ArmVerdict['handoffQa'] = (keepQa && (headCommit || saved?.handoffQa.unavailable) ? saved?.handoffQa : undefined) ?? {
      passed: 0, total: 0, citationValidityRate: null, scores: [],
    };
    opts.abortSignal?.throwIfAborted();
    if (keepQa && headCommit && (handoffQa.total || prior?.optionalChecks.handoffQa === 'completed') &&
        !matchesHandoff(evidenceRepo, publicOutput(qaItems, opts.studioRoot), handoffQa)) {
      throw new Error('Saved Collaborative Comprehension citations differ from the verified delivery.');
    }
    if (runQa && !compromised() && headCommit && qaItems.length > 0) {
      if (qaQuotaExhausted) {
        progress('handoff-qa');
        handoffUsage = { model: plan.judgeModel, answer: emptyUsage(), judge: emptyUsage() };
        handoffQa = { ...handoffQa, unavailable: qaQuotaExhausted };
      } else {
        progress('handoff-qa');
        const model = runModel(runDir, state, state.config.model);
        const effort = defaultJudgeEffort(model);
        // Bridges and external harnesses read the pinned parameters directly.
        const answerState = model.paramsSchema.properties.reasoningEffort && effort ? {
          ...state, config: { ...state.config, reasoningEffort: effort,
            modelParams: { ...state.config.modelParams, reasoningEffort: effort } },
        } : state;
        const qaOut = await runBlindHandoffQa({
          abortSignal: opts.abortSignal,
          codexHome: state.codexHomeDir, judgeHome,
          model: state.config.model, agentReasoningEffort: effort,
          judgeModel: plan.judgeModel, judgeReasoningEffort: plan.judgeEffort,
          answerRunner: runModelRunner(answerState, runDir, opts.dependencies?.turnRunner, true, armId),
          judgeRunner: runModelRunner(state, runDir, opts.dependencies?.turnRunner),
          srcRepoDir: armState.repoDir,
          headCommit,
          qaItems,
          workDir: path.join(gradeRoot, 'qa-' + randomUUID()),
          publicRoot: opts.studioRoot,
          identities: [...Object.values(state.arms).flatMap(a => [a.armId, a.displayName]),
            runHarness(runDir, state).displayName, state.harness, state.config.model],
        });
        if (qaOut.quotaExhausted) qaQuotaExhausted = qaOut.quotaExhausted;
        handoffUsage = qaOut.requests;
        handoffQa = qaOut.unavailable ? { ...handoffQa, unavailable: qaOut.unavailable } : {
          passed: qaOut.passed,
          total: qaOut.total,
          citationValidityRate: qaOut.citationValidityRate,
          scores: qaOut.scores,
        };
      }
    }

    // The audit log includes cancelled attempts. Only the current attempt or a
    // previously published verdict can supply the rework portion of this ledger.
    // Reuse the checked delivery ledger instead of reopening the logs after grading.
    const delivery = (saved?.oracle.exchanges ?? opts.store.readOracleExchanges(state, armId)).filter(ex => ex.phase !== 'rework');
    const repairs = keepRework && saved ? saved.oracle.exchanges.filter(ex => ex.phase === 'rework') : reworkExchanges;
    // Deduplicate questions on the same public text available to an offline reviewer.
    const { oracle, oracleUsage } = summarizeOracle(publicOutput([...delivery, ...repairs], exchangeRoots(opts, armState)));

    const stage2Usage = armState.tasks.reduce((acc, t) => addUsage(acc, t.usage), emptyUsage());
    const rework = (keepRework ? saved?.rework : undefined) ?? {
      maxRounds: runRework ? rounds : undefined, roundsExecuted: reworkRounds.length, tasksFixed, rounds: reworkRounds,
    };
    const wallClockMs = activeArmMs(armState, rework.rounds);
    if (saved && keepRework) {
      reworkUsage = saved.cost.reworkUsage;
      routerUsage = saved.cost.routerUsage ?? routerUsage;
    }
    const benchmarkUsage = [armState.onboarding.usage, reworkUsage].reduce(addUsage, stage2Usage);
    const grandTotalUsage = [oracleUsage, routerUsage, handoffUsage?.answer, handoffUsage?.judge]
      .reduce<TokenUsage>((sum, usage) => usage ? addUsage(sum, usage) : sum, benchmarkUsage);
    const cacheHitRate = benchmarkUsage.inputTokens ? benchmarkUsage.cachedInputTokens / benchmarkUsage.inputTokens : null;
    const charges = estimateCharges(state, [
      [state.config.model, benchmarkUsage], [state.profile.router.model, routerUsage], [state.profile.owner.model, oracleUsage],
      [state.config.model, handoffUsage?.answer], [handoffUsage?.model, handoffUsage?.judge],
    ]);
    if (handoffQa.total && !handoffUsage) charges.partial = true;

    recordHorizon(armState);
    const traces = inspectTraces(armDir, armState, opts.store.traceRoot(armState));
    if (traces.failure) throw traces.failure;
    const rows = Object.values(taskResults);
    const forensics = forensicAudit(armState, traces, unstarted ? null : trusted, manifest.protectedPaths, headCommit ? evidenceRepo : undefined);
    if (armState.protectedViolations?.includes('.')) {
      // Keep the root failure and every concrete mismatch observed against the trusted seed.
      const missing = forensics.protectedFiles.filter(file => !file.matched).map(file => file.path);
      recordProtectedPaths(armState, undefined, missing, manifest);
    }
    const verdict: ArmVerdict = {
      ...(unstarted && armState.unstarted && { unstarted: true }),
      horizonSurvived: armState.horizonSurvived, incompleteHorizon: armState.incompleteHorizon, exitReason: armState.exitReason,
      forensics,
      evaluatedHead: headCommit ?? undefined,
      armId,
      displayName: armState.displayName,
      paradigm: armState.paradigm,
      onboarding: armState.onboarding,
      protectedViolations: armState.protectedViolations,
      epochs: manifest.epochs ? epochMetrics(manifest.epochs, armState.tasks, taskResults) : undefined,
      forge,
      delivery: {
        firstTryPassed: rows.filter(firstTryPassed).length,
        totalTasks: manifest.tasks.length,
        assertionsPassed: rows.reduce((sum, row) => sum + row.assertions.filter(a => a.passed).length, 0),
        assertionsTotal: rows.reduce((sum, row) => sum + (row.expectedAssertions ?? row.assertions.length), 0),
        ...terminalRegressions(trace, armState.tasks.findLast(t => t.postCommit)?.taskId),
        taskResults,
      },
      rework,
      faultDetection: {
        caught: faultResults.filter((f) => f.caught).length,
        total: faultResults.length,
        results: faultResults,
      },
      cleanup: cleanupResult,
      driftAndBloat: {
        ...docStats,
        trackedFilesDelta: docStats.trackedFilesTotal - expectedSeed.trackedCount,
        commitTrailerCompliance: { compliant: forge.refs.passed, total: forge.evaluatedCommits },
        issueStoreValid: forge.valid,
        prStoreValid: forge.valid,
        issueCount: forge.issueCount,
        openIssueCount: forge.openIssueCount,
      },
      handoffQa,
      oracle,
      cost: {
        wallClockMs,
        stage2Usage,
        onboardingUsage: armState.onboarding.usage,
        reworkUsage,
        oracleUsage,
        routerUsage,
        benchmarkUsage, handoffUsage, grandTotalUsage, ...charges,
        cacheHitRate,
      },
    };
    const probesByTask = new Map<string, AssertionResult[]>();
    const evidence = processEvidence(traces, armState, manifest, verdict, compromised());
    await analyzeEvolution(evidence, armState, manifest, verdict, trace, async (at, source, assertion) => {
      opts.abortSignal?.throwIfAborted();
      const key = source + '/' + at.taskId;
      if (!probesByTask.has(key)) {
        const clone = nextCheckout();
        try {
          checkoutPrefix(clone, armState.repoDir, at.postCommit!);
          probesByTask.set(key, await grader.runTaskAssertions({ repoDir: clone, taskId: source, evaluatedAtTaskId: at.taskId }));
        } finally { fs.rmSync(clone, { recursive: true, force: true }); }
      }
      const result = probesByTask.get(key)!.find(x => x.id === assertion);
      if (!result) throw new Error('Regression assertion disappeared during replay.');
      return result.passed;
    }, opts.studioRoot);
    const extra = evidence.metrics;
    if (headCommit && probes.length) {
      for (const probe of probes) {
        opts.abortSignal?.throwIfAborted();
        const data = await grader.runMetricProbe(probe.id, evidenceRepo);
        catalog.add(data);
        extra[probe.id] = data.value;
      }
    }
    observations.set(verdict, extra);
  }

  const verdicts = [...observations.keys()];
  const armVerdicts = Object.fromEntries(verdicts.map(verdict => [verdict.armId, verdict]));
  if (verdicts.some(v => v.handoffQa.unavailable)) {
    // The grade endpoint accepts a supplemental retry only for a skipped check.
    checksPerformed.handoffQa = 'skipped';
    checksPerformed.handoffQaUnavailable = true;
  }
  for (const [verdict, extra] of observations) {
    const hasHead = !!verdict.evaluatedHead;
    verdict.metrics = catalog.collect(verdict, extra, !hasHead, !!manifest.graders.cleanupScript && hasHead);
  }
  // A quarantined score still has a completed, billable judge receipt.
  if (state.integrityFailures?.length && !verdicts.some(v => v.handoffQa.total || v.cost.handoffUsage)) {
    checksPerformed.handoffQa = 'skipped';
  }
  // Keep the launch request reproducible and the grading exclusions independently auditable.
  const httpBridge = runModel(runDir, state, state.config.model).runner === 'http-adapter';
  const proof = {
    ...provenance(state, manifest, runDir, opts.studioRoot, opts.registryFile),
    ...(httpBridge && { httpBridge: true as const }),
    ...(opts.disabledMetrics?.length && { gradingDisabledMetrics: opts.disabledMetrics }),
  };
  const workflowPins = Object.fromEntries(proof.workflows.filter(w => w.id !== DEFAULT_ARM_ID).map(w => [w.id, w.sha256]));
  const checks = computeFairnessChecks({ ...state, optionalChecks: checksPerformed }, manifest, verdicts, runDir,
    expectedSeed, nextCheckout, workflowPins, httpBridge);
  const enabled = state.config.autoApproveEscalations === true;
  proof.autoApprovals = approvalLog(armVerdicts, enabled);
  if (checksPerformed.rework === 'completed') {
    proof.reworkBudget = runRework ? { maxRounds: rounds } : prior!.provenance.reworkBudget;
  }
  if (checksPerformed.handoffQa === 'completed' || checksPerformed.handoffQaUnavailable) {
    if (runQa) {
      proof.handoffJudge = { model: plan.judgeModel, reasoningEffort: judgeHome ? 'default' : plan.judgeEffort };
    } else if (keepQa && prior?.provenance.handoffJudge) proof.handoffJudge = prior.provenance.handoffJudge;
  }
  const report: VerdictReport = publicOutput<VerdictReport>({
    harness: proof.harness, harnessDigest: proof.harnessDigest, harnessVersion: proof.harnessVersion, harnessRuntimeDigest: proof.harnessRuntimeDigest,
    provenance: proof, autoApproveEscalations: enabled, autoApprovedCount: proof.autoApprovals.count,
    integrityFailures: state.integrityFailures,
    isolationMode: state.isolationMode, profileId: state.profile.id,
    agentTransport: new Set(Object.values(state.arms).flatMap(arm =>
      [arm.onboarding, ...arm.tasks].flatMap(step => step.transports ?? []))).size > 1 ? 'mixed' : state.agentTransport,
    schemaVersion: proof.schemaVersion,
    optionalChecks: checksPerformed,
    metricsCatalog: catalog.entries(verdicts),
    disabledMetrics: [...catalog.disabled],
    runId: state.runId,
    trackId: manifest.trackId, trackVersion: manifest.trackVersion, trackDigest: state.trackDigest,
    trackTitle: manifest.title,
    model: state.config.model,
    reasoningEffort: state.config.reasoningEffort,
    oracleEnabled: state.config.oracleEnabled,
    generatedAt: new Date().toISOString(),
    audit: {
      status: checks.some((c) => c.status === 'FAIL') ? 'FAIL' : 'PASS',
      checks,
    },
    arms: armVerdicts,
  }, opts.studioRoot);

  opts.abortSignal?.throwIfAborted();
  report.provenance.reportDigests = publicationDigests(report);
  report.verdictSha256 = verdictDigest(report);
  checkedDirectory(verdictDir, true);
  writeVerdictData(verdictDir, report);
  for (const locale of reportLocales) {
    const markdown = redactSecrets(renderMarkdownReport(report, locale));
    if (Buffer.byteLength(markdown) > markdownLimit) throw new Error('Markdown exceeds the saved report size limit.');
    writeLocalFile(path.join(verdictDir, `REPORT.${locale}.md`), markdown);
  }

  opts.abortSignal?.throwIfAborted();
  if (hashDir(trackDir) !== state.trackDigest || seedDigest(seedSource) !== seedIdentity)
    throw new DiagnosticError('error.trackChangedGrading');
  // Pin the next authorized digest before the verdict directory moves. Recovery
  // must not treat an arbitrary replacement as a preserved repair.
  if (state.hasVerdict && Object.values(state.arms).some(arm => arm.reworkIntegrityFailure)) {
    state.pendingVerdictSha256 = report.verdictSha256;
    opts.store.saveState(state);
  }
  try { replaceVerdict(runDir, verdictDir); }
  finally { delete state.pendingVerdictSha256; }
  state.error = state.integrityFailures?.join(' | ') || Object.values(state.arms)
    .filter(a => a.status !== 'completed').map(a => a.armId + ': ' + (a.error ?? a.exitReason ?? 'Incomplete.')).join(' | ') || null;
  state.hasVerdict = true;
  state.verdictSha256 = report.verdictSha256;
  state.optionalChecks = checksPerformed;
  state.status = state.error ? 'failed' : 'completed';
  state.finishedAt = state.finishedAt ?? new Date().toISOString();
  opts.store.publishRunStatus(state, { hasVerdict: true });

  return report;
}
