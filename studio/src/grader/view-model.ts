import { DEFAULT_ARM_ID } from '../core/launch-contract.js';
import { uncachedTokens } from '../core/run-cost.js';
import { metricIdPattern, runIdPattern, slugPattern } from '../core/patterns.js';
import type { Locale } from '../core/locales.js';
import { columnLabels, disabledMeasurements, formatMetric, metricNumbers, sameMetric, standardMetrics, supplementalMetrics, type MetricDescriptor, type MetricValues } from './metric-model.js';
import type { Aggregate, Pairing } from '../core/aggregate-model.js';
import { groupBy, mean, meanGroups, reverseStats } from '../core/statistics.js';
import { buildPivots } from '../core/pivot.js';
import type { ArmVerdict, VerdictReport } from '../core/types.js';

// Shared by browsers and the host. A view selects observations, never changes a verdict.
export interface ViewSpec { arms?: string[]; metrics?: string[]; baseline?: string }
export interface ViewCatalog {
  arms: { id: string; displayName: string }[];
  metrics: MetricDescriptor[];
}
export interface ResolvedView extends Required<ViewSpec> {
  totalArms: number;
  totalMetrics: number;
}
interface ViewRow {
  runId: string;
  armId: string;
  displayName: string;
  metrics: MetricValues;
  passed: number;
  scheduled: number;
}
export interface ViewIndex extends ViewCatalog { rows: ViewRow[] }
export interface ViewSummary {
  armId: string;
  displayName: string;
  metrics: MetricValues;
  observations: Record<string, number>;
  deltas: MetricValues;
}
export class ViewError extends Error {
  constructor(readonly code: 'arms' | 'metrics' | 'baseline' | 'view' | 'runs' | 'incompatible_metric', readonly id?: string) {
    super({
      arms: 'Choose at least one available arm. Use each arm ID once.',
      metrics: 'Choose at least one available metric. Use each metric ID once.',
      baseline: 'Choose a baseline from the selected arms.',
      view: 'Invalid report view. Use arms, metrics and baseline.',
      runs: 'Select available scored runs in the order to compare.',
      incompatible_metric: 'The selected runs disagree on a metric definition.',
    }[code] + (id ? ' (' + id + ')' : ''));
  }
}

// Up to 64 distinct probes per run, plus the shared built-in catalog.
const selectionLimits = { runs: 256, arms: 256 * 512, metrics: 256 * 64 + 512 };
const idPatterns = { arms: slugPattern, metrics: metricIdPattern, runs: runIdPattern };
export function idList(key: 'arms' | 'metrics' | 'runs', value: unknown) {
  const ids = typeof value === 'string' ? value.split(',') : value;
  const pattern = idPatterns[key];
  if (!Array.isArray(ids) || !ids.length || ids.length > selectionLimits[key] ||
      ids.some(id => typeof id !== 'string' || !pattern.test(id)) || new Set(ids).size !== ids.length) throw new ViewError(key);
  return ids as string[];
}
export function parseView(input: unknown): ViewSpec {
  if (input === undefined) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(key => !['arms', 'metrics', 'baseline'].includes(key))) throw new ViewError('view');
  const { arms, metrics, baseline } = input as Record<string, unknown>;
  if (baseline !== undefined && (typeof baseline !== 'string' || !slugPattern.test(baseline))) throw new ViewError('baseline');
  return { ...(arms !== undefined && { arms: idList('arms', arms) }), ...(metrics !== undefined && { metrics: idList('metrics', metrics) }),
    ...(typeof baseline === 'string' && { baseline }) };
}
export function queryView(params: URLSearchParams): ViewSpec {
  const fields: Record<string, string> = {};
  for (const key of ['arms', 'metrics', 'baseline']) {
    const values = params.getAll(key);
    if (values.length > 1 && key === 'baseline') throw new ViewError('baseline');
    if (values.length) fields[key] = values.join(',');
  }
  return parseView(fields);
}
export function viewParams(spec: ViewSpec) {
  const params = new URLSearchParams();
  if (spec.arms) params.set('arms', spec.arms.join(','));
  if (spec.metrics) params.set('metrics', spec.metrics.join(','));
  if (spec.baseline) params.set('baseline', spec.baseline);
  return params;
}
export const isFiltered = (spec: ViewSpec) => !!(spec.arms || spec.metrics || spec.baseline);
export function resolveView(catalog: ViewCatalog, input: unknown = {}): ResolvedView {
  const spec = parseView(input);
  function choose(key: 'arms' | 'metrics') {
    const all = catalog[key].map(item => item.id);
    const requested = spec[key];
    if (!requested) return all;
    const available = new Set(all), selected = new Set(requested);
    const unknown = requested.find(id => !available.has(id));
    if (unknown) throw new ViewError(key, unknown);
    return all.filter(id => selected.has(id));
  }
  const arms = choose('arms'), metrics = choose('metrics');
  if (!arms.length) throw new ViewError('arms');
  const baseline = spec.baseline ?? (arms.includes(DEFAULT_ARM_ID) ? DEFAULT_ARM_ID : arms[0]);
  if (!arms.includes(baseline)) throw new ViewError('baseline', baseline);
  return { arms: [baseline, ...arms.filter(s => s !== baseline)], metrics, baseline, totalArms: catalog.arms.length, totalMetrics: catalog.metrics.length };
}
export function explicitView(view: ResolvedView): ViewSpec {
  return { arms: view.arms, ...(view.metrics.length && { metrics: view.metrics }), baseline: view.baseline };
}
export type EvidenceMode = 'singleRun' | 'compareRuns' | 'boardTitle';
export function evidenceQuery(runs: string[], spec: ViewSpec, mode: EvidenceMode = 'singleRun', lang?: string, open = false) {
  const ids = idList('runs', runs);
  if (mode === 'singleRun' && ids.length !== 1 || mode === 'compareRuns' && ids.length < 2) throw new ViewError('runs');
  const query = new URLSearchParams({ tab: 'evidence' });
  if (mode === 'singleRun') query.set('run', ids[0]);
  else { query.set('evidence', mode); query.set('runs', ids.join(',')); }
  for (const [key, value] of viewParams(spec)) query.set(key, value);
  if (lang) query.set('lang', lang);
  if (open && mode === 'singleRun') query.set('report', '1');
  return pageQuery(query);
}

// Browsers keep fragments local. Long selections must not enter the HTTP request line.
const queryBudget = 8192;
export function viewRequest(spec: ViewSpec) {
  const query = viewParams(spec).toString();
  return query.length > queryBudget ? { suffix: '', post: spec } : { suffix: query ? '?' + query : '' };
}
export function pageQuery(params: URLSearchParams) {
  const query = params.toString().replaceAll('%2C', ',');
  if (params.get('tab') === 'evidence' && query.length > queryBudget) return '?tab=evidence#view=' + query;
  return query ? '?' + query : '/';
}

type ViewSource = Pick<VerdictReport, 'runId' | 'metricsCatalog' | 'arms' | 'disabledMetrics'>;

const observed = (values: Record<string, number | undefined | null>): MetricValues =>
  Object.fromEntries(Object.entries(values).filter((v): v is [string, number] => Number.isFinite(v[1])));
function additional(arm: ArmVerdict) {
  const use = arm.cost.benchmarkUsage, tax = arm.evolution?.marginalMaintenanceTax;
  return observed({
    uncachedTokens: uncachedTokens(use),
    regressionBisectCulprits: arm.evolution && new Set(arm.evolution.regressionCausality.map(c => c.commit)).size,
    horizonSurvived: arm.horizonSurvived, tokenMultiplier: tax?.tokenMultiplier, timeMultiplier: tax?.timeMultiplier,
    blastRadius: tax?.blastRadius, selfReworkChurn: arm.evolution?.selfReworkChurn.ratio,
  });
}
const priority = new Map([...standardMetrics, ...supplementalMetrics].map((m, i) => [m.id, i]));
const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
export function viewIndex(reports: ViewSource[]): ViewIndex {
  const names = new Map<string, string>(), descriptors = new Map<string, MetricDescriptor>();
  const rows: ViewRow[] = [];
  for (const r of reports) {
    const disabled = disabledMeasurements(r.disabledMetrics);
    const entries = r.metricsCatalog.filter(d => !disabled.has(d.id));
    const supplement = supplementalMetrics.filter(d => !disabled.has(d.id) && !entries.some(x => x.id === d.id));
    const armRows = Object.values(r.arms).map(a => {
      const name = names.get(a.armId);
      if (name === undefined || a.displayName < name) names.set(a.armId, a.displayName);
      const extra = additional(a);
      const metrics = observed(Object.fromEntries(entries.map(d => [d.id, a.metrics?.[d.id]])));
      for (const d of supplement) if (Object.hasOwn(extra, d.id)) metrics[d.id] = extra[d.id];
      return { runId: r.runId, armId: a.armId, displayName: a.displayName, metrics, passed: a.delivery.firstTryPassed, scheduled: a.delivery.totalTasks };
    });
    rows.push(...armRows);
    for (const d of [...entries, ...supplement]) {
      if (!armRows.some(row => Object.hasOwn(row.metrics, d.id))) continue;
      const prev = descriptors.get(d.id);
      if (prev && !sameMetric(prev, d)) throw new ViewError('incompatible_metric', d.id);
      descriptors.set(d.id, d);
    }
  }
  const arms = Array.from(names, ([id, displayName]) => ({ id, displayName }));
  if (reports.length > 1) arms.sort(byId);
  const metrics = [...descriptors.values()].sort((a, b) =>
    (priority.get(a.id) ?? Infinity) - (priority.get(b.id) ?? Infinity) || byId(a, b));
  return { arms, metrics, rows };
}

export function viewLabels(index: ViewCatalog, view?: ResolvedView) {
  return columnLabels(index.arms.filter(a => !view || view.arms.includes(a.id)).map(a => ({ armId: a.id, displayName: a.displayName })));
}

export function selectedRows(index: ViewIndex, view: ResolvedView) {
  const labels = viewLabels(index, view);
  return index.rows.filter(row => labels.has(row.armId)).map(({ runId, armId, metrics }) => ({
    runId, armId, displayName: labels.get(armId)!, metrics: observed(Object.fromEntries(view.metrics.map(id => [id, metrics[id]]))),
  }));
}
export function displayEntries(index: ViewCatalog, view: ResolvedView) {
  const selected = new Set(view.metrics);
  return index.metrics.filter(m => selected.has(m.id));
}

export function comparisonValues(arms: ViewSummary[], id: string) {
  const pooled = (arm: ViewSummary) => id !== 'firstTryRate' && arm.observations[id] > 1;
  const groups = meanGroups(arms.filter(pooled).map(a => a.metrics[id]));
  return arms.map(a => pooled(a) ? groups.get(a.metrics[id])! : a.metrics[id]);
}

// First-pass rates have a known task denominator. Other observations use the
// arithmetic mean over reporting runs. Never turn a missing observation into 0.
export function summarizeView(index: ViewIndex, view: ResolvedView): ViewSummary[] {
  const entries = displayEntries(index, view);
  const groups = groupBy(index.rows, row => row.armId);
  const labels = viewLabels(index, view);
  const reference = new Map<string, { runs: string; value: number }>();
  const summaries = view.arms.map(armId => {
    const rows = groups.get(armId) ?? [];
    const metrics: MetricValues = {}, observations: MetricValues = {}, deltas: MetricValues = {};
    for (const { id, tier, direction, format } of entries) {
      const known = rows.filter(r => Number.isFinite(r.metrics[id]));
      if (!known.length) continue;
      const sum = (fn: (r: ViewRow) => number) => known.reduce((s, r) => s + fn(r), 0);
      const tasks = id === 'firstTryRate' ? sum(r => r.scheduled) : 0;
      metrics[id] = tasks > 0 ? sum(r => r.passed) / tasks : mean(known.map(r => r.metrics[id]));
      observations[id] = known.length;
      if (tier === 'adapter_self_check' || tier === 'diagnostic' || direction === 'neutral' || format === 'boolean') continue;
      // resolveView puts the baseline first. Deltas require identical observation coverage.
      const runs = known.map(r => r.runId).join(',');
      const base = reference.get(id);
      if (armId === view.baseline) reference.set(id, { runs, value: metrics[id] });
      else if (base?.runs === runs && Number.isFinite(metrics[id] - base.value)) deltas[id] = metrics[id] - base.value || 0;
    }
    return { armId, displayName: labels.get(armId)!, metrics, observations, deltas };
  });
  for (const { id } of entries) {
    if ((summaries[0]?.observations[id] ?? 0) <= 1) continue;
    const comparable = summaries.filter((a, i) => !i || Object.hasOwn(a.deltas, id));
    const values = comparisonValues(comparable, id);
    comparable.forEach((a, i) => { if (i && values[i] === values[0]) a.deltas[id] = 0; });
  }
  return summaries;
}

// Interactive and published views use the same metric prerequisites.
const plotMetrics = {
  'horizon-survival': ['horizonSurvived'],
  'maintenance-tax': ['tokenMultiplier', 'timeMultiplier'],
  pareto: ['firstTryRate', 'uncachedTokens'],
};
export type Figure = keyof typeof plotMetrics;
export const figureIds = Object.keys(plotMetrics) as Figure[];
export function showPlot(id: Figure, view?: ResolvedView) {
  return !view || plotMetrics[id].every(metric => view.metrics.includes(metric));
}

export function summaryDescriptor(d: MetricDescriptor, multiple: boolean): MetricDescriptor {
  if (!multiple) return d;
  if (d.format === 'boolean') return { ...d, format: 'percent', unit: 'ratio' };
  if (d.format === 'integer') return { ...d, format: 'decimal' };
  return d;
}
export function displayDelta(d: Pick<MetricDescriptor, 'format'>, n: number | undefined, locale: Locale, points: string) {
  if (n === undefined || !Number.isFinite(n)) return '';
  const sign = n > 0 ? '+' : n < 0 ? '−' : '';
  const abs = Math.abs(n);
  return sign + (d.format === 'percent' ?
    metricNumbers(locale).decimal(100 * abs) + ' ' + points :
    formatMetric(d, abs, locale, '', ''));
}


// Limit the comparison set before rendering. Keep the original cohort-wide
// trust and setup checks even when an entire run has no visible arm.
export function comparisonBoard(board: Aggregate, view: ResolvedView, index: ViewIndex): Aggregate {
  const visible = viewLabels(index, view);
  const selected = <T extends { armId: string; displayName: string }>(items: T[]) =>
    items.filter(row => visible.has(row.armId)).map(row => ({ ...row, displayName: visible.get(row.armId)! }));
  const rows = selected(board.rows);
  const standings = selected(board.standings);
  const first = view.metrics.includes('firstTryRate');
  if (!first) {
    const primary = displayEntries(index, view).find(m => m.tier === 'primary' && m.direction !== 'neutral');
    const arms = primary ? summarizeView(index, view) : [];
    const ranks = primary ? comparisonValues(arms, primary.id) : [];
    const values = new Map(arms.map((a, i) => [a.armId, ranks[i]]));
    const sign = primary?.direction === 'lower_better' ? 1 : -1;
    standings.sort((a, b) => {
      const x = values.get(a.armId), y = values.get(b.armId);
      if (x === undefined || y === undefined) {
        if (x !== y) return x === undefined ? 1 : -1;
      } else if (x !== y) return sign * (x - y);
      return a.armId < b.armId ? -1 : a.armId > b.armId ? 1 : 0;
    });
  }
  const pairs: Pairing[] = [];
  if (first) for (const pair of board.pairs) {
    const { left, right, stats: s } = pair;
    if (!visible.has(left) || !visible.has(right)) continue;
    if (left === view.baseline) pairs.push(pair);
    else if (right === view.baseline) pairs.push({ left: right, right: left, stats: reverseStats(s) });
  }
  const pivots = first && board.pivots && rows.length === board.rows.length ? board.pivots : buildPivots(rows, standings);
  return { ...board, rows, standings, pairs, pivots,
    differences: first ? board.differences.filter(d => visible.has(d.armId)) : [] };
}
