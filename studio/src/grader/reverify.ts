import { DEFAULT_ARM_ID, maxReworkRounds } from '../core/launch-contract.js';
import { isGitOid, protectedDigest, taskIdPattern } from '../core/patterns.js';
import { addUsage, emptyUsage, TokenUsageSchema, AssertionResultsSchema, CleanupResultSchema } from '../core/types.js';
import { randomUUID } from 'node:crypto';
import { cleanupRunContainers } from '../core/docker.js';
import { uncachedTokens } from '../core/run-cost.js';
import { firstTryPassed, summarizeEpochs } from './epochs.js';
import { forensicCheck, testHistory, toolReceipts } from './forensics.js';
import { compromisedArm } from './horizon.js';
import { evolutionSummary, historyEffects, recordReplay, regressionOrder, repairOutcomes, taskCauses, terminalRegressions, type Trace } from './evolution.js';
import type { SandboxMode } from '../core/tool-contract.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonical, matchesReworkBudget } from '../core/provenance.js';
import { verified } from '../core/evidence-archive.js';
import { type inspectGitHistory, validTaskStatus } from '../core/git-evidence.js';
import type { VerdictReport, AssertionResult, ExamManifest, ArmVerdict } from '../core/types.js';
import { hashDir, seedDigest } from '../core/hash.js';
import { analyzeRepoDocsAndAnchors, materializeTrustedSeed } from '../core/git.js';
import { publicOutput } from '../core/public-output.js';
import { captureProtectedPaths, changedProtectedPaths } from '../core/protected-paths.js';
import { checkedDirectory } from '../core/safe-files.js';
import { resolveTrackDir } from '../core/tracks.js';
import { matchesHandoff } from './handoff-qa.js';
import { validForgeRatios } from '../forge/audit.js';
import { loadReplayManifest, readRubric } from '../gate/exam-gate.js';
import { assertionInventory, missingAssertions } from './assertion-inventory.js';
import { clarificationMetrics, treeMetrics } from './process-metrics.js';
import { EvidenceCollision, graderWorker } from './worker.js';
import { sameMetric } from './metric-model.js';
import { availableMetrics, builtInIds, DisabledMetrics, gitMetricIds, MetricCatalog, MetricNames, traceMetricIds } from './metrics.js';

export type History = ReturnType<typeof inspectGitHistory>;
const signature = (rows: AssertionResult[]) => rows.map(r => [r.taskId, r.id, r.passed]).sort();

function unstarted(arm: ArmVerdict, proof: VerdictReport['provenance']['taskCommits'][string]) {
  return (arm.unstarted === true || arm.exitReason === 'stopped_by_operator') && !proof.seedCommit && !proof.onboardingCommit &&
    !proof.lastMergedCommit && !arm.forge.mergedPrs && !arm.forge.prCount && !arm.forge.issueCount &&
    Object.entries(proof.tasks).every(([id, task]) => {
      const row = arm.delivery.taskResults[id];
      return (task.status === 'pending' || task.status === 'not_reached' || (arm.unstarted && task.status === 'cancelled')) && !task.preCommit && !task.postCommit &&
        task.prNumber === undefined && task.headSha === undefined && !Object.hasOwn(task, 'attempt') &&
        row?.status === 'not_reached' && row.observation?.attempted === false;
    });
}

// A failed audit is valid evidence. Its status must agree with the saved receipts.
export function verifyAudit(report: VerdictReport, hasProtectedPaths?: boolean) {
  const arms = Object.values(report.arms);
  const { checks, status } = report.audit;
  const rows = new Map(checks.map(c => [c.id, c.status]));
  const issues: string[] = [];
  for (const arm of arms) {
    const { forge, driftAndBloat, armId } = arm;
    const proof = report.provenance.taskCommits[armId];
    verified(forge.valid === !forge.problems.length && driftAndBloat.issueStoreValid === forge.valid &&
      driftAndBloat.prStoreValid === forge.valid && (!forge.valid || proof.seedCommit || unstarted(arm, proof)),
      'Inconsistent Forge audit.');
    const files = arm.forensics?.protectedFiles;
    const paths = arm.protectedViolations ?? [];
    verified(files && new Set(files.map(f => f.path)).size === files.length &&
      files.every(f => typeof f.matched === 'boolean' && (f.expected === null || protectedDigest.test(f.expected)) &&
        (f.actual === null || protectedDigest.test(f.actual)) && (!f.matched || f.expected && f.expected === f.actual)) &&
      canonical(files.filter(f => !f.matched).map(f => f.path).sort()) === canonical([...paths].sort()),
      'Protected file forensic audit mismatch.');
    for (const file of paths) issues.push(armId + ': ' + file);
  }
  verified(canonical(issues.sort()) === canonical([...(checks.find(c => c.id === 7)?.issues ?? [])].sort()),
    'Protected file audit mismatch.');
  const violations = issues.length > 0;
  const protectedFiles = violations || arms.some(a => a.forensics?.protectedFiles.length);
  const required = [1, 2, 3, 4, 5, 6, 8];
  // A static bundle does not include the manifest. A glob may have matched no files.
  if (protectedFiles || (hasProtectedPaths ?? rows.has(7))) required.push(7);
  verified(rows.size === checks.length && rows.size === required.length && required.every(id => rows.has(id)) &&
    checks.every(c => Array.isArray(c.issues) && Array.isArray(c.notes) &&
      (c.issues.length ? c.status === 'FAIL' || c.id === 8 && c.status === 'WARN' : c.status === 'PASS')) &&
    status === (checks.some(c => c.status === 'FAIL') ? 'FAIL' : 'PASS'), 'Incomplete or inconsistent audit checks.');

  const failures = report.integrityFailures ?? [];
  const pins = Object.fromEntries(report.provenance.workflows.filter(w => w.id !== DEFAULT_ARM_ID).map(w => [w.id, w.sha256]));
  // Only onboarding receipts survive in the report. Task receipts may have caused additional failures.
  const receipts = toolReceipts(arms.map(({ armId, onboarding }) => ({ armId, onboarding })), pins);
  if (failures.length || receipts.issues.length) verified(rows.get(3) === 'FAIL', 'Integrity audit mismatch.');
  const forge = arms.some(a => !a.forge.valid || a.forge.problems.length) || failures.some(s => s.includes('Forge'));
  const unavailable = arms.some(a => a.handoffQa.unavailable);
  verified(report.optionalChecks.handoffQaUnavailable === (unavailable ? true : undefined) &&
    (!unavailable || report.optionalChecks.handoffQa === 'skipped'), 'Handoff availability mismatch.');
  const missing = unavailable || report.optionalChecks.handoffQa === 'completed' && arms.some(a => !a.handoffQa.total);
  verified(rows.get(5) === (forge ? 'FAIL' : 'PASS') && rows.get(6) === (missing ? 'FAIL' : 'PASS') &&
    (!rows.has(7) || rows.get(7) === (violations ? 'FAIL' : 'PASS')), 'Fairness audit mismatch.');
  const audit = forensicCheck(arms);
  const saved = checks.find(c => c.id === 8)!;
  verified(arms.every(a => a.forensics) && saved.status === audit.status &&
    canonical([...saved.issues].sort()) === canonical(audit.issues.sort()) &&
    canonical([...saved.notes].sort()) === canonical(audit.notes.sort()), 'Forensic audit mismatch.');
}

// Static verification and replay must derive the same repair counts without
// running the agent again. Repair commits live in disposable worktrees.
export function verifyArmMeasurements(report: VerdictReport, arm: ArmVerdict) {
  const compromised = compromisedArm(report, arm);
  const proof = report.provenance.taskCommits[arm.armId];
  const { tasks, onboardingCommit } = proof;
  const order = Object.keys(tasks);
  const origin = report.provenance.branchedFrom;
  const target = origin && origin.armId === arm.armId ? order.indexOf(origin.fromTaskId) : -1;
  for (const reply of arm.oracle.exchanges) {
    if (reply.phase === 'rework') {
      verified(report.optionalChecks.rework === 'completed' && arm.rework.rounds.some(r => r.taskId === reply.taskId),
        'Repair question without a matching repair round.');
    }
    if (reply.taskId !== 'onboarding') {
      const result = arm.delivery.taskResults[reply.taskId];
      verified(Object.hasOwn(tasks, reply.taskId) && result?.observation?.attempted && result.status !== 'not_reached',
        'Question on an unreached task.');
    }
    if (reply.channel !== 'decision_override' && reply.channel !== 'branch_reply') continue;
    const position = order.indexOf(reply.taskId);
    verified(position >= 0 && target >= 0 && (position < target || position === target && origin?.decisionOverrideApplied),
      'Unexpected branch correction.');
    if (reply.channel !== 'branch_reply') continue;
    verified(arm.oracle.exchanges.some(c => c.channel === 'decision_override' && c.taskId === reply.taskId &&
      c.questionSha256 === reply.questionSha256 && c.question.trim() === reply.question.trim() && c.answer === reply.answer),
    'Missing branch decision for a repeated question.');
  }
  const queued = unstarted(arm, proof);
  verified(availableMetrics(arm, compromised, queued), 'Unavailable metric.');
  const { rounds, tasksFixed, roundsExecuted } = arm.rework;
  if (report.optionalChecks.handoffQaUnavailable) {
    // A failed turn on one arm must not erase a sibling's verified scores.
    if (arm.handoffQa.unavailable) {
      verified((arm.evaluatedHead || compromised) && arm.cost.handoffUsage && !arm.handoffQa.total, 'Invalid unavailable handoff.');
    } else if (arm.evaluatedHead) {
      verified(arm.handoffQa.total && arm.cost.handoffUsage, 'Missing sibling handoff.');
    }
  } else if (report.optionalChecks.handoffQa === 'skipped') {
    const qa = arm.handoffQa;
    verified(qa.passed === 0 && qa.total === 0 && !qa.scores.length && qa.citationValidityRate === null,
      'Skipped handoff cannot contain scores.');
  }
  const mode = report.optionalChecks.rework;
  verified(Array.isArray(rounds) && rounds.length === roundsExecuted &&
    (mode === 'completed' || (mode === 'skipped' && !rounds.length)), 'Invalid rework status or count.');
  const { taskResults, totalTasks } = arm.delivery;
  verified(Object.keys(tasks).length === totalTasks && Object.keys(taskResults).length === totalTasks);
  const decisions = order.map(id => ({ id, expectsOwnerDecision: taskResults[id].observation!.expectsOwnerDecision }));
  const { asked, metrics } = clarificationMetrics({ tasks: decisions }, arm);
  if (Object.hasOwn(arm.metrics ?? {}, 'necessaryClarificationRate')) {
    verified(arm.metrics!.necessaryClarificationRate === metrics.necessaryClarificationRate, 'Invalid clarification rate.');
  }
  let passes = 0, assertions = 0, successes = 0;
  let previous = onboardingCommit ?? proof.seedCommit;
  let started = Number(!!onboardingCommit || ['running', 'failed', 'passed'].includes(arm.onboarding.status));
  for (const [id, task] of Object.entries(tasks)) {
    verified(taskIdPattern.test(id) && Object.hasOwn(taskResults, id));
    const { passed, status, error, assertions: rows, expectedAssertions: expected = rows.length } = taskResults[id];
    verified(Array.isArray(rows) && (!rows.length || AssertionResultsSchema.safeParse(rows).success) &&
      rows.every(r => r.taskId === id) && Number.isSafeInteger(expected) && expected >= rows.length);
    const observation = taskResults[id].observation;
    verified(observation && validTaskStatus(task, previous, observation.attempted) && observation.asked === asked.has(id),
      'Inconsistent task or question evidence.');
    if (observation.attempted) started++;
    const hits = rows.filter(r => r.passed).length;
    if (task.postCommit) {
      previous = task.postCommit;
      verified(passed === (error === undefined && hits > 0 && hits === expected) &&
        status === (passed ? 'passed' : 'failed'), 'Delivery verdict differs from its assertions.');
    } else {
      verified(passed === false && !rows.length && (status === 'failed' || status === 'not_reached'),
        'Invalid status for a task without a merge.');
    }
    passes += Number(firstTryPassed(taskResults[id]));
    assertions += expected;
    successes += hits;
  }
  const coverage = arm.forensics?.traceCoverage;
  verified(coverage && [coverage.attempted, coverage.found, coverage.invalid].every(n => Number.isSafeInteger(n) && n >= 0) &&
    coverage.found <= coverage.attempted && coverage.attempted >= started && coverage.attempted <= totalTasks + 1,
    'Trace coverage does not account for the delivery attempts.');
  if (queued || (coverage.attempted === 0 && started === 0)) {
    verified(!Object.keys(arm.metrics ?? {}).some(id => traceMetricIds.includes(id)),
      'Unexpected trace metric on an unstarted arm.');
  }
  verified(passes === arm.delivery.firstTryPassed && assertions === arm.delivery.assertionsTotal &&
    successes === arm.delivery.assertionsPassed, 'Delivery totals differ from their assertions.');
  if (arm.unstarted || (arm.exitReason === 'stopped_by_operator' && !proof.seedCommit && !onboardingCommit)) {
    verified(unstarted(arm, proof), 'Unexpected activity on a queued arm.');
  }
  verified(CleanupResultSchema.safeParse(arm.cleanup).success, 'Invalid cleanup result.');
  if (!arm.evaluatedHead) {
    const reason = compromised ? 'Skipped after an integrity failure.' : 'No verified delivery.';
    verified(!arm.cleanup.passed && arm.cleanup.findings.length === 1 && arm.cleanup.findings[0] === reason,
      'Invalid cleanup fallback.');
  }
  verified((onboardingCommit === null || isGitOid(onboardingCommit)) &&
    arm.onboarding.postCommit === onboardingCommit, 'Onboarding commit mismatch.');
  const usage = arm.cost.handoffUsage;
  verified(usage === undefined || (usage.model && usage.model === report.provenance.handoffJudge?.model), 'Handoff judge mismatch.');
  let index = -1, fixed = 0;
  for (const [i, row] of rounds.entries()) {
    const position = order.indexOf(row.taskId);
    const previous = rounds[i - 1];
    const delivery = arm.delivery.taskResults[row.taskId];
    verified(position >= 0 && position >= index && tasks[row.taskId].postCommit &&
      delivery?.status === 'failed' && !delivery.passed &&
      (position === index ? !previous.passed && row.round === previous.round + 1 : row.round === 1) &&
      row.round <= maxReworkRounds, 'Invalid rework task or round sequence.');
    verified(typeof row.passed === 'boolean' && Array.isArray(row.failedAssertions) &&
      row.failedAssertions.every(id => typeof id === 'string') && (!row.passed || !row.failedAssertions.length) &&
      (isGitOid(row.commit) || (compromised && !row.passed && row.commit === null && i === rounds.length - 1)) &&
      Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0 && TokenUsageSchema.safeParse(row.usage).success,
      'Invalid rework result.');
    index = position;
    if (row.passed) fixed++;
  }
  verified(tasksFixed === fixed, 'Invalid rework fix count.');
  const last = rounds.at(-1);
  if (compromised && last) {
    verified(!last.passed && last.commit === null && !last.failedAssertions.length &&
      typeof last.error === 'string' && last.error.trim().length > 0 &&
      report.integrityFailures?.includes(arm.armId + '/' + last.taskId + ': ' + last.error),
      'Invalid interrupted rework result.');
  }
  const budget = report.provenance.reworkBudget;
  if ((!compromised || last) && mode === 'completed' && budget) {
    const latest = new Map(rounds.map(r => [r.taskId, r]));
    for (const id of order) {
      if (compromised && id === last?.taskId) break;
      const delivery = arm.delivery.taskResults[id];
      if (!tasks[id].postCommit || delivery.status !== 'failed' || delivery.passed) continue;
      const final = latest.get(id);
      verified(final && (final.passed || final.round === budget.maxRounds), 'Incomplete rework coverage or budget.');
    }
  }
  const { onboardingUsage, reworkUsage, stage2Usage, wallClockMs } = arm.cost;
  verified(canonical(arm.onboarding.usage) === canonical(onboardingUsage) &&
    Number.isFinite(arm.onboarding.elapsedMs) && arm.onboarding.elapsedMs >= 0, 'Invalid onboarding cost.');
  verified(canonical(rounds.reduce((sum, r) => addUsage(sum, r.usage), emptyUsage())) === canonical(reworkUsage),
    'Invalid rework usage.');
  let total = 0, uncached = 0, elapsed = arm.onboarding.elapsedMs;
  for (const id of order) {
    const row = arm.delivery.taskResults[id], o = row.observation;
    verified(o && typeof o.attempted === 'boolean' && o.attempted === (row.status !== 'not_reached') &&
      (!(tasks[id].preCommit || tasks[id].postCommit) || o.attempted) &&
      Number.isSafeInteger(o.uncachedTokens) && o.uncachedTokens >= 0 &&
      Number.isSafeInteger(o.totalTokens) && o.totalTokens >= o.uncachedTokens &&
      Number.isFinite(o.elapsedMs) && o.elapsedMs >= 0 && (o.attempted || !o.totalTokens && !o.elapsedMs),
      'Invalid delivery observation.');
    total += o.totalTokens;
    uncached += o.uncachedTokens;
    elapsed += o.elapsedMs;
  }
  verified(total === stage2Usage.totalTokens && uncached === uncachedTokens(stage2Usage) &&
    rounds.reduce((ms, r) => ms + r.elapsedMs, elapsed) === wallClockMs, 'Delivery costs differ from the arm ledger.');
  for (const [key, count] of Object.entries({ reworkFixes: fixed, reworkRounds: rounds.length })) {
    verified(report.disabledMetrics?.includes(key) ? !Object.hasOwn(arm.metrics ?? {}, key) : arm.metrics?.[key] === count,
      'Invalid rework metric: ' + key);
  }
}

async function verifyHistoryMetrics(repoDir: string, root: string, seedCount: number, exam: ExamManifest,
  arm: ArmVerdict, proof: VerdictReport['provenance']['taskCommits'][string], trace: Trace, catalog: MetricCatalog) {
  const original = arm.delivery;
  const stats = analyzeRepoDocsAndAnchors(repoDir, exam);
  const docs = publicOutput({ ...stats, trackedFilesDelta: stats.trackedFilesTotal - seedCount }, root);
  for (const id of Object.keys(docs) as (keyof typeof docs)[]) {
    verified(canonical(docs[id]) === canonical(arm.driftAndBloat[id]), 'Repository documentation mismatch: ' + id);
  }
  const tasks = exam.tasks.map(({ id }) => ({ ...proof.tasks[id], taskId: id }));
  const attempts = tasks.filter(t => t.preCommit || t.postCommit || original.taskResults[t.taskId].status !== 'not_reached');
  const merged = tasks.filter(t => t.postCommit).length;
  const trailers = arm.driftAndBloat.commitTrailerCompliance;
  verified(trailers.total === merged && trailers.compliant === arm.forge.refs.passed &&
    (!arm.forge.valid || trailers.compliant === merged && arm.forge.mergedPrs === merged), 'Commit references differ.');
  // Tool command counts, duration and usage cannot be reconstructed from the Git bundle.
  const gitMetrics = treeMetrics(repoDir, attempts);
  for (const [id, value] of Object.entries(catalog.collect(arm, gitMetrics, false, false))) {
    verified(arm.metrics?.[id] === value, 'Derived metric mismatch: ' + id);
  }
  for (const id of gitMetricIds) {
    if (gitMetrics[id] === undefined) verified(!Object.hasOwn(arm.metrics ?? {}, id), 'Unexpected Git metric: ' + id);
  }
  await verifyEvolution(repoDir, root, exam, arm, proof, trace, false);
}

async function verifyEvolution(repoDir: string, root: string, exam: ExamManifest, arm: ArmVerdict,
  proof: VerdictReport['provenance']['taskCommits'][string], trace: Trace, compromised: boolean, failures: string[] = []) {
  const original = arm.delivery;
  const tasks = exam.tasks.map(({ id }) => ({ ...proof.tasks[id], taskId: id }));
  const effects = await historyEffects(repoDir, tasks, exam, trace, async (at, source, assertion) =>
    trace.get(JSON.stringify([source, assertion]))!.get(at.taskId)!, compromised);
  // Rebuild from the individual observations already reconciled against the ledger.
  const epochs = exam.epochs && summarizeEpochs(exam.epochs, tasks.map(task => {
    const row = original.taskResults[task.taskId], o = row.observation;
    verified(o);
    return { ...o, taskId: task.taskId, passed: firstTryPassed(row) };
  }));
  verified(canonical(arm.epochs) === canonical(publicOutput(epochs, root)), 'Epoch measurements differ.');
  const expected = compromised ? undefined : publicOutput(evolutionSummary(epochs, effects), root);
  // Older bundles preserve the grader's iteration order. Compare copies so the
  // original evidence stays byte-for-byte intact.
  const recorded = arm.evolution && { ...arm.evolution,
    regressionCausality: arm.evolution.regressionCausality.toSorted(regressionOrder) };
  verified(canonical(recorded) === canonical(expected), 'Git evolution mismatch.');
  const culprits = new Set(effects.causality.map(c => c.culpritTaskId));
  for (const { id } of exam.tasks) {
    const row = original.taskResults[id], observation = row.observation;
    const commit = proof.tasks[id].postCommit;
    verified(observation && observation.epoch === publicOutput(effects.epochs.get(id), root), 'Invalid epoch observation.');
    // Rework touches a disposable checkout, never the original delivery task.
    const violation = !arm.rework.rounds.length && !!arm.protectedViolations?.length &&
      failures.some(issue => issue.startsWith(arm.armId + '/' + id + ': Protected files changed:'));
    const causes = taskCauses(row, observation, commit ? undefined : arm.exitReason, violation, culprits.has(id),
      !!commit && commit === proof.lastMergedCommit && !arm.cleanup.passed && !compromised);
    verified(canonical(observation.causes) === canonical(causes), 'Task diagnosis mismatch.');
    verified(observation && observation.filesTouched === (effects.history.files.get(id)?.length ?? null) &&
      canonical(observation.regressions.toSorted(regressionOrder)) === canonical(effects.regressions.get(id) ?? []), 'Task history mismatch.');
  }
}

export async function reverify(report: VerdictReport, histories: Map<string, History>, tracks: string, mode: SandboxMode,
  signal?: AbortSignal) {
  const p = report.provenance;
  verified(matchesReworkBudget(report), 'Invalid rework budget or round count.');
  const tracksRoot = checkedDirectory(tracks)!;
  const dir = resolveTrackDir(tracksRoot, report.trackId);
  verified(hashDir(dir) === p.track.sha256, 'Evaluation set digest mismatch.');
  const exam = await loadReplayManifest(dir, p.track);
  const seedSource = path.join(dir, exam.seedDir);
  const seedIdentity = seedDigest(seedSource);
  verifyAudit(report, exam.protectedPaths.length > 0);
  const root = tracksRoot;
  const rubric = publicOutput(readRubric(dir, exam, root), root);
  // Older reports included grading exclusions in the launch list. In either
  // format the effective set must agree with every recorded source.
  const launch = MetricNames.optional().parse(p.config.disabledMetrics);
  const grading = 'gradingDisabledMetrics' in p ? DisabledMetrics.parse(p.gradingDisabledMetrics) : undefined;
  const expected = new MetricCatalog(exam.disabledMetrics, launch, grading).disabled;
  const catalog = new MetricCatalog(MetricNames.optional().parse(report.disabledMetrics));
  const { disabled } = catalog;
  verified(disabled.size === expected.size && [...expected].every(id => disabled.has(id)), 'Disabled metrics differ from the run.');
  const declaredProbes = new Set(exam.metricProbes?.map(probe => probe.id));
  const known = (id: string) => builtInIds.has(id) || declaredProbes.has(id);
  verified(report.metricsCatalog.every(d => known(d.id)) &&
    Object.values(report.arms).every(arm => Object.keys(arm.metrics ?? {}).every(known)), 'Undeclared metric probe.');
  signal?.throwIfAborted();
  const batch = mode === 'docker' ? 'regrade-' + randomUUID() : undefined;
  const grader = graderWorker(dir, exam, signal, mode, batch ? { runId: batch } : undefined, root);
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-regrade-'));
  // Docker Desktop can retain a stale bind mount when a deleted path is recreated.
  let checkoutSequence = 0;
  async function withCheckout<T>(history: History, commit: string, run: (repoDir: string) => Promise<T>) {
    signal?.throwIfAborted();
    const repoDir = path.join(temp, 'checkout-' + ++checkoutSequence);
    try {
      history.checkout(commit, repoDir);
      return await run(repoDir);
    } finally { fs.rmSync(repoDir, { recursive: true, force: true }); }
  }
  let verifiedTasks = 0;
  let replays = 0;
  let verifiedHeads = 0;
  try {
    const arms = Object.values(report.arms);
    const seedDir = path.join(temp, 'trusted-seed');
    const seed = materializeTrustedSeed(seedSource, seedDir);
    const protectedFiles = captureProtectedPaths(seedDir, exam.protectedPaths);
    let seedCommit: string | undefined;
    for (const arm of arms) {
      const { armId } = arm;
      const proof = p.taskCommits[armId];
      const files = arm.forensics!.protectedFiles;
      const baseline = Object.fromEntries(files.filter(f => f.expected !== null).map(f => [f.path, f.expected]));
      verified(unstarted(arm, proof) ? !files.length : canonical(baseline) === canonical(protectedFiles),
        'Protected baseline differs from the trusted seed.');
      const history = histories.get(armId);
      const commit = proof.seedCommit;
      const { baselineTestsDeleted, weakening } = arm.forensics!;
      if (!history && !commit) {
        verified(!baselineTestsDeleted.length && !weakening.length, 'Unexpected forensic history.');
        continue;
      }
      verified(history && commit, 'Missing seed history.');
      await withCheckout(history, history.tip, async repo => {
        const records = [{ taskId: 'onboarding', postCommit: proof.onboardingCommit },
          ...exam.tasks.map(({ id }) => ({ taskId: id, postCommit: proof.tasks[id].postCommit }))];
        const observed = testHistory(repo, commit, records);
        verified(canonical({ baselineTestsDeleted, weakening }) === canonical(publicOutput(observed, root)),
          'Forensic test history mismatch.');
      });
      seedCommit ??= commit;
      verified(commit === seedCommit && history.seedTree === seed.tree, 'Different seed commit or tree.');
      await withCheckout(history, commit, async repo => {
        verified(seedDigest(repo) === seed.digest, 'Seed contents differ from the evaluation set.');
      });
    }
    // Rework can compromise an arm after its first delivery was counted.
    // Older interrupted grades have only the rows actually observed before the stop.
    const eligible = arms.filter(arm => !compromisedArm(report, arm) || arm.rework.rounds.length > 0);
    const inventory = eligible.length ? await assertionInventory(dir, exam, temp, eligible.map(a => a.delivery.taskResults), grader, signal) : new Map<string, Set<string>>();
    for (const arm of arms) {
      const proof = p.taskCommits[arm.armId];
      const compromised = compromisedArm(report, arm);
      const counted = eligible.includes(arm);
      const reworkStarted = arm.rework.rounds.length > 0;
      const failures = report.integrityFailures?.filter(issue => issue.startsWith(arm.armId + '/'));
      verified(arm.evaluatedHead === (compromised ? undefined : proof.lastMergedCommit ?? undefined),
        'Evaluated head mismatch.');
      const history = histories.get(arm.armId);
      const original = arm.delivery;
      verified(original.totalTasks === exam.tasks.length && canonical(Object.keys(proof.tasks)) === canonical(exam.tasks.map(t => t.id)));
      const merged = Object.values(proof.tasks).filter(task => task.postCommit).length;
      verified(validForgeRatios(arm.forge, exam.tasks.length, merged), 'Forge counts differ from the merge history.');
      verifyArmMeasurements(report, arm);
      let passed = 0, assertionsPassed = 0, assertionsTotal = 0;
      const trace: Trace = new Map();
      let lastPostCommitTask: string | undefined;
      const stopped = (id: string, phase: 'execution' | 'current' | 'after') => {
        const row = original.taskResults[id];
        if (reworkStarted || row.passed || row.assertions.length ||
            row.status !== (row.observation?.attempted ? 'failed' : 'not_reached')) return false;
        return failures?.some(issue => {
          const colon = issue.indexOf(':');
          if (colon <= arm.armId.length + 1) return false;
          const stage = issue.slice(arm.armId.length + 1, colon);
          if (phase === 'current' && stage !== id) return false;
          // An execution stop has no merge at the failed stage. A grading
          // failure at a merged task cannot erase earlier delivery assertions.
          if (phase === 'execution') {
            const task = proof.tasks[stage];
            if (stage === 'baseline' || stage === 'onboarding') {
              if (merged) return false;
            } else if (task?.status !== 'failed' || task.postCommit) return false;
          }
          return row.error === issue || row.error === issue.slice(colon + 1).trimStart() || row.error === 'Incomplete arm.';
        });
      };
      let halted = !original.firstTryPassed && !original.assertionsTotal &&
        exam.tasks.every(task => stopped(task.id, 'execution'));
      if (!halted && proof.onboardingCommit && exam.protectedPaths.length) {
        verified(history);
        await withCheckout(history, proof.onboardingCommit, async work => {
          if (changedProtectedPaths(work, exam.protectedPaths, protectedFiles).length) {
            const allEmpty = exam.tasks.every(t => !original.taskResults[t.id].passed && !original.taskResults[t.id].assertions.length);
            verified(compromised && !reworkStarted && allEmpty, 'Protected fixture mismatch.');
            halted = true;
          }
        });
      }
      for (const [index, task] of exam.tasks.entries()) {
        const commit = proof.tasks[task.id].postCommit;
        const saved = original.taskResults[task.id];
        verified(saved);
        if (commit) lastPostCommitTask = task.id;
        const required = inventory.get(task.id);
        const count = required?.size;
        if (counted) {
          const completeLegacyRow = !reworkStarted && saved.expectedAssertions === undefined && saved.assertions.length === count;
          verified(count && (saved.expectedAssertions === count || completeLegacyRow), 'Assertion inventory mismatch.');
          assertionsTotal += count;
        } else verified(saved.expectedAssertions === undefined, 'Unexpected assertion inventory on an interrupted arm.');
        // The live grader preserves completed rows but never runs a rubric beyond an integrity failure.
        const empty = !saved.passed && !saved.assertions.length;
        if (stopped(task.id, 'current')) halted = true;
        if (halted) { verified(stopped(task.id, 'after'), 'Integrity stop mismatch.'); continue; }
        if (!commit) { verified(empty); continue; }
        verified(history);
        await withCheckout(history, commit, async work => {
          if (changedProtectedPaths(work, exam.protectedPaths, protectedFiles).length) {
            verified(compromised && !reworkStarted && empty, 'Protected fixture mismatch.');
            halted = true;
            return;
          }
          let rows: AssertionResult[] | undefined;
          try {
            rows = await grader.runTaskAssertions({ repoDir: work, taskId: task.id, evaluatedAtTaskId: task.id });
          } catch (error) {
            if (error instanceof EvidenceCollision) throw error;
            verified(!saved.passed && !saved.assertions.length && saved.status === 'failed' &&
              saved.error === publicOutput(error instanceof Error ? error.message : 'Task evaluation failed.', root), 'Task evaluation error mismatch.');
          }
          if (rows) {
            if (!counted) assertionsTotal += rows.length;
            const success = (counted ? !missingAssertions(required!, rows).length : rows.length > 0) && rows.every(r => r.passed);
            verified(saved.error === undefined && canonical(signature(rows)) === canonical(signature(saved.assertions)) &&
              success === saved.passed && saved.status === (success ? 'passed' : 'failed'), 'Task verdict mismatch.');
            recordReplay(trace, task.id, task.id, rows);
            passed += Number(firstTryPassed(saved));
            assertionsPassed += rows.filter(r => r.passed).length;
          }
          verifiedTasks++;
        });
        if (halted) continue;
        for (const earlier of exam.tasks.slice(0, index)) {
          const replay = await withCheckout(history, commit, repoDir =>
            grader.runTaskAssertions({ repoDir, taskId: earlier.id, evaluatedAtTaskId: task.id }));
          replays++;
          recordReplay(trace, earlier.id, task.id, replay);
        }
      }
      const { regressionFailures, regressionTotal } = terminalRegressions(trace, lastPostCommitTask);
      verified(passed === original.firstTryPassed && assertionsPassed === original.assertionsPassed &&
        assertionsTotal === original.assertionsTotal && regressionFailures === original.regressionFailures &&
        regressionTotal === original.regressionTotal, 'Delivery totals differ from the recorded verdict.');
      const { asked, metrics } = clarificationMetrics(exam, arm);
      const clarification: Record<string, number> = compromised ? {} : metrics;
      for (const key of ['unnecessaryQuestions', 'humanEscalations', 'necessaryClarificationRate', 'missedClarificationFailures']) {
        const expected = disabled.has(key) ? undefined : clarification[key];
        verified(expected === undefined ? !Object.hasOwn(arm.metrics ?? {}, key) : arm.metrics?.[key] === expected,
          'Clarification metric mismatch: ' + key);
      }
      const repairs = repairOutcomes(arm.rework.rounds);
      for (const task of exam.tasks) {
        const observed = original.taskResults[task.id].observation;
        verified(observed && observed.asked === asked.has(task.id) && observed.expectsOwnerDecision === task.expectsOwnerDecision &&
          observed.title === publicOutput(task.title, root) && canonical(observed.tags) === canonical(publicOutput(task.tags, root)) &&
          observed.rework === (repairs.get(task.id) ?? 'none'), 'Task observation mismatch.');
      }
      if (!exam.graders.cleanupScript || !arm.evaluatedHead) {
        verified(!Object.hasOwn(arm.metrics ?? {}, 'cleanupPassed'), 'Unexpected cleanup metric.');
        verified(arm.cleanup.passed === !!arm.evaluatedHead, 'Unexpected cleanup without a grader or delivery.');
      }
      if (!arm.evaluatedHead) {
        verified(compromised || !merged, 'Missing delivery head.');
        // No commits are read for an empty or compromised history.
        await verifyEvolution(seedDir, root, exam, arm, proof, trace, compromised, failures);
        verified(!arm.handoffQa.total, 'Handoff answers require an evaluated delivery.');
        continue;
      }
      verified(history);
      const faults = await withCheckout(history, arm.evaluatedHead, async repoDir => {
        if (arm.handoffQa.total || report.optionalChecks.handoffQa === 'completed') {
          verified(matchesHandoff(repoDir, rubric, arm.handoffQa), 'Handoff evidence differs from the rubric or delivery.');
        }
        await verifyHistoryMetrics(repoDir, root, seed.trackedCount, exam, arm, proof, trace, catalog);
        const workRoot = fs.mkdtempSync(path.join(temp, 'd2b-faults-'));
        try {
          return await grader.runFaultInjection({ repoDir, workRoot, testCommand: exam.testCommand });
        } finally { fs.rmSync(workRoot, { recursive: true, force: true }); }
      });
      const faultKeys = (items: typeof faults) => items.map(f => [f.id, f.caught, f.status ?? (f.caught ? 'caught' : 'missed')]).sort();
      verified(arm.faultDetection.total === faults.length && arm.faultDetection.caught === faults.filter(f => f.caught).length &&
        canonical(faultKeys(faults)) === canonical(faultKeys(arm.faultDetection.results)), 'Fault results differ.');
      if (exam.graders.cleanupScript) {
        const cleanup = await withCheckout(history, arm.evaluatedHead, repoDir => grader.runCleanupCheck({ repoDir }));
        verified(disabled.has('cleanupPassed') || arm.metrics?.cleanupPassed === Number(cleanup.passed), 'Cleanup metric mismatch.');
        verified(cleanup.passed === arm.cleanup.passed && canonical(publicOutput(cleanup.findings, root).sort()) === canonical([...arm.cleanup.findings].sort()),
          'Cleanup results differ.');
      }
      for (const probe of exam.metricProbes ?? []) {
        if (disabled.has(probe.id)) continue;
        const data = await withCheckout(history, arm.evaluatedHead, repo => grader.runMetricProbe(probe.id, repo));
        const descriptor = report.metricsCatalog.find(item => item.id === probe.id);
        verified(descriptor && sameMetric(descriptor, data.descriptor) && arm.metrics?.[probe.id] === data.value,
          'Metric probe mismatch: ' + probe.id);
      }
      verifiedHeads++;
    }
    signal?.throwIfAborted();
    verified(hashDir(dir) === p.track.sha256 && seedDigest(seedSource) === seedIdentity,
      'Evaluation set changed during verification.');
    return { sandbox: mode, verifiedTasks, replays, verifiedHeads };
  } finally {
    try { if (batch) cleanupRunContainers(batch); }
    finally { fs.rmSync(temp, { recursive: true, force: true }); }
  }
}
