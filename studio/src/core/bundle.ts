import { isDeepStrictEqual } from 'node:util';
import { validForgeRatios } from '../forge/audit.js';
import { compromisedArm } from '../grader/horizon.js';
import { metricsMatch } from '../grader/metrics.js';
import { defaultHarness } from './harness-contract.js';
import { SafeIdSchema, TrackVersionSchema } from './catalog-schema.js';
import { reportSource } from './track-identity.js';
import { sandboxModes, type SandboxMode } from './tool-contract.js';
import { isTerminalRun } from './run-progress.js';
import { safeIdPattern, sha256Pattern, taskIdPattern } from './patterns.js';
import path from 'node:path';
import { z } from 'zod';
import { RunStore } from './store.js';
import { addUsage, ArmIdSchema, FaultResultsSchema, HandoffResultSchema, OracleExchangeSchema, TokenUsageSchema, type VerdictReport } from './types.js';
import { readLocalFile, checkedDirectory } from './safe-files.js';
import { publicOutput } from './public-output.js';
import { approvalLog, escalationApproval, summarizeOracle } from './approval-history.js';
import { canonical, classify, loadRegistry, markdownLimit, matchesTrack, matchesHarness, matchesSetup, readSavedVerdict, verdictDigest } from './provenance.js';
import { builtInDefinition, checkHarness, harnessDigest, portableHarness, runHarness } from './harness-registry.js';
import { hashBuffer } from './hash.js';
import { reportDigest, reportLocales } from '../grader/report.js';
import { archiveLimit, verified, encoded, checksums, encodeArchive, readArchive, writeNew } from './evidence-archive.js';
import { inspectGitHistory, packGitHistory, proofTip } from './git-evidence.js';
import { lowestTrust, reportTrust, tiers } from './provenance-model.js';
import { reverify, verifyArmMeasurements, verifyAudit, type History } from '../grader/reverify.js';

export function readVerdict(root: string, runId: string) {
  verified(checkedDirectory(path.join(root, 'runs')), 'No runs found.');
  const store = new RunStore(path.join(root, 'runs'));
  const dir = store.runDir(runId);
  const state = store.loadState(runId);
  verified(state?.hasVerdict && isTerminalRun(state), 'Choose a terminal run with a saved verdict.');
  const report = publicOutput(readSavedVerdict(dir, state), root);
  verified(verdictDigest(report) === report.verdictSha256, 'Published verdict no longer matches its digest.');
  return { state, dir, report };
}

function auditLog(report: VerdictReport) {
  const rows = [...report.audit.checks.map(check => ({ type: 'fairness', check })),
    ...Object.values(report.arms).map(arm => ({ type: 'forensics', armId: arm.armId, findings: arm.forensics ?? null }))];
  return Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

export function exportBundle(root: string, runId: string, out: string) {
  const { report, state, dir } = readVerdict(root, runId);
  verifyAudit(report);
  const p = report.provenance;
  const files = new Map<string, Buffer>([['results.json', encoded(report)], ['provenance.json', encoded(p)], ['audit.jsonl', auditLog(report)]]);
  const spec = runHarness(dir, state);
  verified(harnessDigest(spec) === p.harnessDigest && spec.id === p.harness, 'Harness snapshot mismatch.');
  const portable = portableHarness(spec, root);
  verified(harnessDigest(portable) === p.harnessDigest, 'Harness definition is not portable.');
  files.set('harness.json', encoded(portable));
  for (const locale of reportLocales) {
    const name = 'REPORT.' + locale + '.md';
    const content = readLocalFile(path.join(dir, 'verdict', name), markdownLimit);
    verified(content && p.reportDigests?.[locale] === reportDigest(content, report.verdictSha256!), 'Report checksum mismatch.');
    files.set(name, Buffer.from(content));
  }
  const budget = { bytes: archiveLimit * 2 };
  for (const [armId, map] of Object.entries(p.taskCommits)) {
    ArmIdSchema.parse(armId);
    const tip = proofTip(map);
    if (!tip) continue;
    const bytes = packGitHistory(state.arms[armId].repoDir, tip);
    inspectGitHistory(bytes, map, true, budget);
    files.set('history/' + armId + '.bundle', bytes);
  }
  const source = reportSource(report);
  files.set('manifest.json', encoded({ schemaVersion: 1, ...source, files: checksums(files) }));
  const archive = encodeArchive(files);
  writeNew(out, archive);
  return { status: 'EXPORTED', ...source, sha256: hashBuffer(archive), bytes: archive.length,
    trust: reportTrust(report), auditStatus: report.audit.status, verdictSha256: report.verdictSha256 };
}

const sha = z.string().regex(sha256Pattern);
const manifestSchema = z.object({
  schemaVersion: z.literal(1), runId: SafeIdSchema, files: z.record(sha),
  trackId: SafeIdSchema, trackVersion: TrackVersionSchema, trackDigest: sha,
}).strict();
function verifyStatic(file: string, registryFile?: string) {
  const entries = readArchive(file);
  const get = (name: string) => {
    const data = entries.get(name);
    verified(data, 'Required evidence missing.');
    return data;
  };
  const manifest = manifestSchema.parse(JSON.parse(get('manifest.json').toString()));
  verified(canonical(checksums(entries)) === canonical(manifest.files), 'File checksum mismatch.');
  const report = JSON.parse(get('results.json').toString()) as VerdictReport;
  verified(manifest.runId === report.runId && report.schemaVersion === manifest.schemaVersion && Array.isArray(report.metricsCatalog) &&
    report.verdictSha256 === verdictDigest(report), 'Verdict checksum mismatch.');
  const p = report.provenance;
  verified(p?.schemaVersion === report.schemaVersion && tiers.includes(p.trust) && get('provenance.json').equals(encoded(p)) &&
    get('audit.jsonl').equals(auditLog(report)) && get('results.json').equals(encoded(report)));
  verified(manifest.trackId === report.trackId && manifest.trackVersion === report.trackVersion &&
    manifest.trackDigest === p.track.sha256, 'Track identity mismatch.');
  verified(matchesHarness(report), 'Harness identity does not match the verdict.');
  verifyAudit(report);
  const enabled = p.config.autoApproveEscalations === true;
  const log = approvalLog(report.arms, enabled);
  verified(report.autoApproveEscalations === enabled && report.autoApprovedCount === log.count &&
    canonical(log) === canonical(p.autoApprovals) && (!log.count || enabled) &&
    log.entries.every(e => e.answer === escalationApproval && e.turn > 0 && Object.hasOwn(report.arms, e.armId)),
    'Automatic approval history does not match the run.');
  if (p.branchedFrom) {
    const origin = p.branchedFrom;
    const corrections = report.arms[origin.armId]?.oracle.exchanges.filter(e => e.taskId === origin.fromTaskId &&
      e.channel === 'decision_override' && e.decisionClass === 'corrected_decision') ?? [];
    const node = p.taskCommits[origin.armId]?.tasks[origin.fromTaskId];
    verified(node && report.runId !== origin.runId && safeIdPattern.test(origin.runId) &&
      taskIdPattern.test(origin.fromTaskId) && Object.keys(report.arms).length === 1 &&
      (!p.sourceVerdictSha256 || sha.safeParse(p.sourceVerdictSha256).success) &&
      (origin.decisionOverrideApplied ? corrections.length === 1 || !node.preCommit : !corrections.length) &&
      corrections.every(c => c.runId === report.runId && c.armId === origin.armId && !!c.answer.trim()),
      'Invalid branch origin or decision audit.');
  }
  if (p.handoffJudge) {
    verified((report.optionalChecks.handoffQa === 'completed' || report.optionalChecks.handoffQaUnavailable) &&
      p.models.some(m => m.id === p.handoffJudge!.model) &&
      typeof p.handoffJudge.reasoningEffort === 'string' && (p.harness === defaultHarness || p.handoffJudge.model !== report.model),
      'Unknown or incompatible Collaborative Comprehension judge.');
  }
  const ids = Object.keys(report.arms);
  // Object enumeration moves integer keys ahead of the configured workflow order.
  const sameArms = (list: unknown) => Array.isArray(list) && list.length === ids.length &&
    new Set(list).size === ids.length && list.every(id => typeof id === 'string' && Object.hasOwn(report.arms, id));
  verified(ids.length && matchesSetup(report) && sameArms(Object.keys(p.taskCommits)) &&
    sameArms(p.config.arms) && sameArms(p.workflows.map(w => w.id)));
  const { fingerprint, ...environment } = p.environment;
  verified(fingerprint === hashBuffer(canonical(environment)) && [p.track, p.profile, ...p.workflows, ...p.models].every(x => sha.safeParse(x.sha256).success));
  const histories = new Map<string, History>();
  const budget = { bytes: archiveLimit * 2 };
  const expected = new Set(['results.json', 'audit.jsonl', 'manifest.json', 'provenance.json', 'harness.json']);
  const bytes = get('harness.json');
  verified(bytes.length <= 64 * 1024);
  const spec = builtInDefinition(p.harness) ?? checkHarness(JSON.parse(bytes.toString()));
  verified(bytes.equals(encoded(spec)) && spec.id === p.harness && harnessDigest(spec) === p.harnessDigest,
    'Harness snapshot mismatch.');
  for (const locale of reportLocales) {
    const name = 'REPORT.' + locale + '.md';
    expected.add(name);
    verified(p.reportDigests?.[locale] === reportDigest(get(name).toString(), report.verdictSha256!), 'Report checksum mismatch.');
  }
  for (const id of ids) {
    ArmIdSchema.parse(id);
    const arm = report.arms[id];
    const proof = p.taskCommits[id];
    const faults = arm.faultDetection;
    verified(arm.evaluatedHead === (compromisedArm(report, arm) ? undefined : proof.lastMergedCommit ?? undefined),
      'Evaluated head mismatch.');
    verified(FaultResultsSchema.safeParse(faults.results).success && faults.total === faults.results.length &&
      faults.caught === faults.results.filter(row => row.caught).length && (arm.evaluatedHead || !faults.total),
      'Fault totals differ from the recorded results.');
    const merged = Object.values(proof.tasks).filter(task => task.postCommit).length;
    verified(arm.horizonSurvived === merged && arm.incompleteHorizon === (merged < arm.delivery.totalTasks));
    verified(HandoffResultSchema.safeParse(arm.handoffQa).success && (arm.evaluatedHead || !arm.handoffQa.total));
    verified(validForgeRatios(arm.forge, arm.delivery.totalTasks, merged), 'Forge counts differ from the merge history.');
    verified(id === arm.armId);
    verifyArmMeasurements(report, arm);
    const { exchanges } = arm.oracle;
    verified(Array.isArray(exchanges) && exchanges.every(e => OracleExchangeSchema.safeParse(e).success &&
      e.runId === report.runId && e.armId === id && (e.taskId === 'onboarding' || Object.hasOwn(proof.tasks, e.taskId))));
    const { oracle, oracleUsage } = summarizeOracle(exchanges);
    verified(isDeepStrictEqual(arm.oracle, oracle) && isDeepStrictEqual(arm.cost.oracleUsage, oracleUsage));
    const cost = arm.cost;
    const usages = [cost.onboardingUsage, cost.stage2Usage, cost.reworkUsage, cost.oracleUsage, cost.benchmarkUsage, cost.grandTotalUsage];
    if (cost.routerUsage !== undefined) usages.push(cost.routerUsage);
    if (cost.handoffUsage !== undefined) usages.push(cost.handoffUsage.answer, cost.handoffUsage.judge);
    verified(usages.every(usage => TokenUsageSchema.safeParse(usage).success), 'Invalid token usage.');
    const benchmark = addUsage(addUsage(cost.onboardingUsage, cost.stage2Usage), cost.reworkUsage);
    verified(isDeepStrictEqual(benchmark, cost.benchmarkUsage));
    verified(cost.cacheHitRate === (benchmark.inputTokens ? benchmark.cachedInputTokens / benchmark.inputTokens : null));
    const total = [cost.routerUsage, cost.oracleUsage, cost.handoffUsage?.answer, cost.handoffUsage?.judge]
      .reduce<typeof benchmark>((sum, usage) => usage ? addUsage(sum, usage) : sum, benchmark);
    verified(isDeepStrictEqual(total, cost.grandTotalUsage));
    if (!proofTip(proof)) {
      verified(!arm.evaluatedHead && !arm.delivery.firstTryPassed && Object.values(proof.tasks).every(t => !t.postCommit));
      continue;
    }
    const name = 'history/' + id + '.bundle';
    expected.add(name);
    const history = inspectGitHistory(get(name), proof, false, budget);
    histories.set(id, history);
  }
  verified(metricsMatch(Object.values(report.arms), report.metricsCatalog, report.disabledMetrics), 'Metric evidence mismatch.');
  verified(entries.size === expected.size && [...entries.keys()].every(k => expected.has(k)));
  const registry = loadRegistry(registryFile);
  if (registryFile) verified(registry, 'Registry missing.');
  const computed = classify(p, registry);
  // An explicit reference registry must substantiate the claimed trust level.
  const knownData = !!registry && Object.hasOwn(registry.tracks, p.track.id);
  // Without the external data registry there is no evidence *against* an
  // external baseline. Lower the effective tier but reserve rejection for an
  // explicit reference or an actual contradiction in an installed baseline.
  if (registry && (registryFile || registry.releaseId === p.releaseId && knownData)) {
    verified(tiers.indexOf(p.trust) >= tiers.indexOf(computed.trust), 'The registry contradicts the claimed trust tier.');
  }
  return { report, histories, trust: lowestTrust([reportTrust(report), computed.trust]), deviations: computed.deviations,
    registryMatched: matchesTrack(p.track, registry) && !computed.deviations.includes('engine_mismatch') };
}

export async function verifyBundle(file: string, opts: { registry?: string; regrade?: boolean; tracksDir?: string; sandbox?: SandboxMode; abortSignal?: AbortSignal } = {}) {
  let checked: ReturnType<typeof verifyStatic>;
  try { checked = verifyStatic(file, opts.registry); }
  catch { return { status: 'TAMPERED' as const, valid: false, reason: 'Invalid archive, provenance, reference registry, checksum or Git history.' }; }
  const { report, histories, trust, deviations, registryMatched } = checked;
  const receipt = { ...reportSource(report), auditStatus: report.audit.status, verdictSha256: report.verdictSha256, trust, deviations, registryMatched,
    histories: Object.fromEntries([...histories].map(([id, h]) => [id, { commits: h.commits, tip: h.tip }])) };
  if (!opts.regrade) return { ...receipt, status: 'VERIFIED' as const, valid: true, mode: 'static' };
  try {
    verified(opts.tracksDir && opts.sandbox && sandboxModes.includes(opts.sandbox));
    const replay = await reverify(report, histories, opts.tracksDir, opts.sandbox, opts.abortSignal);
    return { ...receipt, status: 'VERIFIED' as const, valid: true, mode: 'regrade', ...replay };
  } catch {
    return { ...receipt, status: 'MISMATCH' as const, valid: false, reason: 'Local rubric, sandbox or replay did not confirm the recorded verdict.' };
  }
}
