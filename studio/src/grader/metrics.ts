import { metricIdPattern, sensitiveName, serviceToken, embeddedCredential, awsAccessKey } from '../core/patterns.js';
import { z } from 'zod';
import type { ArmVerdict } from '../core/types.js';
import {
  coreMetricIds, standardMetrics as builtIns, supplementalMetrics, metricDirections, metricFormats, metricTiers,
  sameMetric, type MetricDescriptor, type MetricValues,
} from './metric-model.js';

const MetricId = z.string().regex(metricIdPattern).refine(
  key => !Object.hasOwn(Object.prototype, key), 'Reserved metric name.');
export const MetricNames = z.array(MetricId);
export const DisabledMetrics = MetricNames.max(256).optional();

// Importing the serializer here would load the manifest schema during its own initialization.
export const privateFields: ReadonlySet<string> = new Set([
  'codexHomeDir', 'repoDir', 'rawJsonlPath', 'providerBlock', 'threadId',
  'launchReceipt', 'toolBoundary', 'cancelToken', 'socketPath',
]);

const reserved = new Set([...builtIns, ...supplementalMetrics].flatMap(item => [item.id, item.labelKey]));
const reservedLabel = (key: string) =>
  coreMetricIds.has(key) || reserved.has(key) || privateFields.has(key) || sensitiveName.test(key) ||
  serviceToken.test(key + '-0000000000000000') || embeddedCredential.test(key) || awsAccessKey.test(key) || /^(?:metric|direction|tier)\./.test(key);
const maxProbes = 64;
export const ProbeList = z.array(z.object({
  id: MetricId.refine(id => !reservedLabel(id), 'Probe IDs cannot replace built-in metrics.'),
  script: z.string().min(1).max(512),
}).strict()).max(maxProbes)
  .refine(rows => new Set(rows.map(row => row.id)).size === rows.length, 'Duplicate metric probe IDs.').optional();

const probeResult = z.object({
  id: MetricId.optional(),
  tier: z.enum(metricTiers).default('diagnostic'),
  direction: z.enum(metricDirections).default('neutral'),
  labelKey: z.string().regex(/^[A-Za-z][\w.-]{0,95}$/).optional(),
  unit: z.string().regex(/^[A-Za-z][\w/-]{0,31}$/).default('count'),
  format: z.enum(metricFormats).default('decimal'),
  value: z.number().finite(),
}).strict();

export function parseProbe(id: string, data: unknown) {
  const raw = probeResult.safeParse(typeof data === 'number' ? { value: data } : data);
  if (!raw.success || !MetricId.safeParse(id).success || reservedLabel(id)) throw new Error('Invalid metric probe result.');
  const { value, ...meta } = raw.data;
  const neutral = meta.tier === 'diagnostic' || meta.tier === 'adapter_self_check';
  if ((meta.id && meta.id !== id) || (neutral && meta.direction !== 'neutral') ||
      (meta.format === 'boolean' && value !== 0 && value !== 1) ||
      (meta.format === 'integer' && !Number.isSafeInteger(value)) ||
      (meta.format === 'percent' && (value < 0 || value > 1)) ||
      (meta.format === 'duration' && (value < 0 || meta.unit !== 'ms')) ||
      (meta.labelKey && (Object.hasOwn(Object.prototype, meta.labelKey) || reservedLabel(meta.labelKey)))) {
    throw new Error('Invalid metric probe result.');
  }
  const descriptor: MetricDescriptor = { ...meta, id, labelKey: meta.labelKey ?? id };
  return { descriptor, value };
}

function derivedMetrics(arm: ArmVerdict, compromised: boolean, cleanupRecorded: boolean) {
  const { delivery: d, handoffQa: qa, faultDetection: faults, cost, forge } = arm;
  const usage = cost.benchmarkUsage;
  const docs = compromised ? undefined : arm.driftAndBloat;
  const share = (n: number, total: number) => total > 0 ? n / total : undefined;
  const unmatched = faults.results.filter(f => f.status === 'unmatched').length;
  const errors = faults.results.filter(f => f.status === 'error').length;
  return {
    firstTryRate: share(d.firstTryPassed, d.totalTasks),
    assertionPassRate: share(d.assertionsPassed, d.assertionsTotal),
    regressionFailures: d.regressionTotal ? d.regressionFailures : undefined,
    faultDetectionRate: arm.evaluatedHead && !compromised ? share(faults.caught, faults.total - unmatched - errors) : undefined,
    handoffQaRate: share(qa.passed, qa.total),
    cleanupPassed: cleanupRecorded && !compromised ? Number(arm.cleanup.passed) : undefined,
    seededDocDrift: docs?.remainingSeededDriftHits.length,
    prEvidence: forge.evidence.rate, verifiedClosures: forge.autoClosed.rate,
    totalTokens: usage.totalTokens, uncachedInputTokens: usage.uncachedInputTokens,
    routerTokens: cost.routerUsage?.totalTokens, wallClockMs: cost.wallClockMs, cacheHitRate: cost.cacheHitRate,
    mergedPrs: forge.mergedPrs, reworkFixes: arm.rework.tasksFixed, reworkRounds: arm.rework.roundsExecuted,
    oracleQuestions: arm.oracle.totalQuestions,
    humanReplies: arm.oracle.exchanges.filter(e => e.channel === 'human').length,
    unmatchedFaults: faults.total ? unmatched : undefined, faultErrors: faults.total ? errors : undefined,
    trackedFilesDelta: docs?.trackedFilesDelta, activeMdLines: docs?.activeMdLines,
    specOrArchiveMdLines: docs?.specOrArchiveMdLines, skillMdLines: docs?.skillMdLines,
    bareTodos: docs?.bareTodos.length, linkedTodos: docs?.linkedTodos.length, reviewNotes: docs?.reviewNotes.length,
    commitTrailerCompliance: docs && share(docs.commitTrailerCompliance.compliant, docs.commitTrailerCompliance.total),
  };
}

export class MetricCatalog {
  readonly disabled: Set<string>;
  private probes = new Map<string, MetricDescriptor>();
  constructor(...excluded: (string[] | undefined)[]) {
    this.disabled = new Set(excluded.flatMap(list => list ?? []));
  }
  add(data: ReturnType<typeof parseProbe>) {
    const descriptor = data.descriptor;
    const previous = this.probes.get(descriptor.id);
    if (previous) {
      if (!sameMetric(previous, descriptor)) throw new Error('Metric probe metadata differs between arms: ' + descriptor.id);
      return;
    }
    if (this.probes.size >= maxProbes) throw new Error('Too many metric probes.');
    for (const prior of this.probes.values()) {
      if (descriptor.labelKey === prior.labelKey) throw new Error('Duplicate metric probe label.');
    }
    this.probes.set(descriptor.id, descriptor);
  }
  entries(arms: ArmVerdict[]) {
    return [...builtIns, ...this.probes.values()].filter(entry => !this.disabled.has(entry.id) &&
      arms.some(arm => arm.metrics && Object.hasOwn(arm.metrics, entry.id)));
  }

  collect(arm: ArmVerdict, extra: MetricValues, compromised = false, cleanupRecorded = true): MetricValues {
    const values = { ...extra, ...derivedMetrics(arm, compromised, cleanupRecorded) };
    return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, number] =>
      !this.disabled.has(entry[0]) && Number.isFinite(entry[1])));
  }
}

// Only a replay has the manifest needed to require cleanup. Trace-only measurements
// and custom probes cannot be recomputed from a static archive.
export const builtInIds: ReadonlySet<string> = new Set(builtIns.map(item => item.id));
export const gitMetricIds = ['maxFileChurn', 'meanFilesPerTask', 'testCountDrops'];
export const traceMetricIds = ['commandsFailed', 'filesRead', 'uniqueFilesRead', 'filesEdited', 'compactionEvents'];
function validCounts({ delivery, metrics = {}, forge }: ArmVerdict) {
  if (Object.hasOwn(metrics, 'mergedPrs') && metrics.mergedPrs !== forge.mergedPrs) return false;
  const { firstTryPassed, totalTasks, assertionsPassed, assertionsTotal, regressionFailures, regressionTotal } = delivery;
  for (const [hits, total] of [[firstTryPassed, totalTasks], [assertionsPassed, assertionsTotal], [regressionFailures, regressionTotal]]) {
    if (!Number.isSafeInteger(hits) || !Number.isSafeInteger(total) || hits < 0 || hits > total) return false;
  }
  for (const id of ['mergedPrs', 'commandsFailed', 'filesRead', 'uniqueFilesRead', 'filesEdited', 'compactionEvents',
    'unnecessaryQuestions', 'humanEscalations', 'missedClarificationFailures', 'testCountDrops', 'maxFileChurn']) {
    if (Object.hasOwn(metrics, id) && (!Number.isSafeInteger(metrics[id]) || metrics[id] < 0)) return false;
  }
  const { uniqueFilesRead: unique, filesRead: reads } = metrics;
  return unique === undefined || reads === undefined || (reads === 0 ? unique === 0 : unique > 0 && unique <= reads);
}

export function availableMetrics(arm: ArmVerdict, compromised: boolean, unstarted = false) {
  const metrics = arm.metrics ?? {};
  if (!validCounts(arm)) return false;
  if (compromised) {
    // processEvidence and probes contribute nothing after an integrity stop.
    const allowed: Record<string, number | null | undefined> = derivedMetrics(arm, true, false);
    return Object.keys(metrics).every(id => Object.hasOwn(allowed, id) && Number.isFinite(allowed[id]));
  }
  if (!arm.evaluatedHead && Object.keys(metrics).some(id => !builtInIds.has(id) || gitMetricIds.includes(id))) return false;
  if ((unstarted || arm.unstarted) && Object.keys(metrics).some(id => traceMetricIds.includes(id))) return false;
  return !Object.hasOwn(metrics, 'necessaryClarificationRate') ||
    Object.values(arm.delivery.taskResults).some(row => row.observation?.expectsOwnerDecision === true);
}

export function metricsMatch(arms: ArmVerdict[], declared: MetricDescriptor[], disabled?: string[]) {
  if (declared.length > builtIns.length + maxProbes) return false;
  const definitions = new Map(declared.map(item => [item.id, item]));
  if (definitions.size !== declared.length) return false;
  const catalog = new MetricCatalog(MetricNames.optional().parse(disabled));
  for (const arm of arms) {
    if (!validCounts(arm)) return false;
    const derived: Record<string, number | null | undefined> = derivedMetrics(arm, !arm.evaluatedHead, true);
    for (const [id, expected] of Object.entries(derived)) {
      if (id === 'cleanupPassed' || !Number.isFinite(expected) || catalog.disabled.has(id)) continue;
      if (arm.metrics?.[id] !== expected) return false;
    }
    for (const [id, value] of Object.entries(arm.metrics ?? {})) {
      const entry = definitions.get(id);
      if (!entry || catalog.disabled.has(id) || !Number.isFinite(value)) return false;
      if (Object.hasOwn(derived, id) && derived[id] !== value) return false;
      if (!builtInIds.has(id)) catalog.add(parseProbe(id, { ...entry, value }));
    }
  }
  const expected = catalog.entries(arms);
  return expected.length === declared.length && expected.every(item => sameMetric(item, definitions.get(item.id)!));
}
