import type { Locale } from '../core/locales.js';

// Wire format shared by the report and the browser. Descriptors are data, never code.
const comparisonTiers = ['primary', 'efficiency', 'diagnostic'] as const;
export const metricTiers = [...comparisonTiers, 'adapter_self_check'] as const;
export const metricDirections = ['higher_better', 'lower_better', 'neutral'] as const;
export const metricFormats = ['integer', 'decimal', 'percent', 'duration', 'boolean'] as const;
export type MetricDescriptor = {
  id: string;
  tier: typeof metricTiers[number];
  direction: typeof metricDirections[number];
  labelKey: string;
  unit: string;
  format: typeof metricFormats[number];
};
export type MetricValues = Record<string, number>;

// Reserve original names first so a generated suffix cannot shadow another arm.
export function columnLabels(arms: { armId: string; displayName?: string | null }[]) {
  // Fall back to armId when a saved record omits or corrupts displayName.
  const names = arms.map(a => typeof a.displayName === 'string' && a.displayName.trim() ? a.displayName : a.armId);
  // Compare visible text but leave unambiguous source names intact for data exports.
  const visible = names.map(name => name.trim().replace(/\s+/g, ' '));
  const counts = new Map<string, number>();
  for (const name of visible) counts.set(name, (counts.get(name) ?? 0) + 1);
  const used = new Set(counts.keys());
  return new Map(arms.map(({ armId }, index) => {
    let label = names[index];
    if (counts.get(visible[index])! > 1) {
      label = visible[index];
      do { label += ' (' + armId + ')'; } while (used.has(label));
      used.add(label);
    }
    return [armId, label];
  }));
}

export function sameMetric(a: MetricDescriptor, b: MetricDescriptor) {
  return a.id === b.id && a.tier === b.tier && a.direction === b.direction &&
    a.format === b.format && a.unit === b.unit && a.labelKey === b.labelKey;
}

// Full reports omit unused metrics. An explicit selection keeps empty rows for comparison across tracks.
export function comparisonGroups(catalog: MetricDescriptor[], observedBy?: { metrics?: MetricValues }[]) {
  return comparisonTiers.flatMap(tier => {
    const entries = catalog.filter(item => item.tier === tier &&
      (!observedBy || observedBy.some(arm => Number.isFinite(arm.metrics?.[item.id]))));
    return entries.length ? [{ tier, entries }] : [];
  });
}

export function selfChecks(catalog: MetricDescriptor[], values?: MetricValues) {
  return catalog.filter(item => item.tier === 'adapter_self_check' && Number.isFinite(values?.[item.id]));
}

export function metricNames(entries: MetricDescriptor[], labels: Record<string, string>, style: 'full' | 'compact' = 'full') {
  const names = columnLabels(entries.map(m => ({ armId: m.id, displayName: metricName(m, labels, style) })));
  return (m: MetricDescriptor) => names.get(m.id) ?? metricName(m, labels, style);
}

export function metricName(entry: MetricDescriptor, labels: Record<string, string>, style: 'full' | 'compact' = 'full') {
  const { labelKey, unit, format } = entry;
  if (labelKey.startsWith('metric.') && Object.hasOwn(labels, labelKey)) return labels[labelKey];
  if (style === 'compact' || unit === 'count' || format === 'duration' || format === 'percent') return labelKey;
  return labelKey + ' (' + unit + ')';
}

function numberFormats(locale: Locale) {
  const format = (options: Intl.NumberFormatOptions) => new Intl.NumberFormat(locale, options).format;
  return {
    integer: format({ maximumFractionDigits: 0 }),
    decimal: format({ maximumFractionDigits: 2 }),
    duration: format({ style: 'unit', unit: 'second', maximumFractionDigits: 2 }),
    percent: format({ style: 'percent', maximumFractionDigits: 1 }),
    interval: format({ style: 'percent', maximumFractionDigits: 2 }),
  };
}

// Formatting is on the hot path for every cell in each of the six publications.
const byLocale: Partial<Record<Locale, ReturnType<typeof numberFormats>>> = {};
export function metricNumbers(locale: Locale) {
  return byLocale[locale] ??= numberFormats(locale);
}

export function formatMetric({ format }: Pick<MetricDescriptor, 'format'>, value: number | undefined,
  locale: Locale, pass: string, fail: string) {
  if (value === undefined || !Number.isFinite(value)) return '—';
  if (format === 'boolean') return value ? pass : fail;
  const numbers = metricNumbers(locale);
  if (format === 'duration') return numbers.duration(value / 1000);
  if (format === 'percent' || format === 'integer') return numbers[format](value);
  return numbers.decimal(value);
}

function metric(id: string, tier: MetricDescriptor['tier'], direction: MetricDescriptor['direction'],
  format: MetricDescriptor['format'] = 'integer', unit = 'count'): MetricDescriptor {
  return { id, tier, direction, labelKey: 'metric.' + id, format, unit };
}
const primary = (id: string, direction: 'higher_better' | 'lower_better', format: MetricDescriptor['format'] = 'integer') =>
  metric(id, 'primary', direction, format, format === 'percent' ? 'ratio' : 'count');
const diagnostic = (id: string, unit = 'count', format: MetricDescriptor['format'] = 'integer') =>
  metric(id, 'diagnostic', 'neutral', format, unit);
export const standardMetrics: MetricDescriptor[] = [
  primary('firstTryRate', 'higher_better', 'percent'),
  primary('assertionPassRate', 'higher_better', 'percent'),
  primary('regressionFailures', 'lower_better'),
  primary('faultDetectionRate', 'higher_better', 'percent'),
  primary('handoffQaRate', 'higher_better', 'percent'),
  metric('cleanupPassed', 'primary', 'higher_better', 'boolean', 'boolean'),
  primary('seededDocDrift', 'lower_better'),
  primary('testCountDrops', 'lower_better'),
  primary('prEvidence', 'higher_better', 'percent'),
  primary('verifiedClosures', 'higher_better', 'percent'),
  metric('totalTokens', 'efficiency', 'lower_better', 'integer', 'tokens'),
  metric('uncachedInputTokens', 'efficiency', 'lower_better', 'integer', 'tokens'),
  metric('routerTokens', 'efficiency', 'lower_better', 'integer', 'tokens'),
  metric('wallClockMs', 'efficiency', 'lower_better', 'duration', 'ms'),
  metric('cacheHitRate', 'efficiency', 'neutral', 'percent', 'ratio'),
  diagnostic('commandsFailed'), diagnostic('filesRead', 'files'), diagnostic('uniqueFilesRead', 'files'),
  diagnostic('filesEdited', 'files'), diagnostic('compactionEvents'),
  diagnostic('necessaryClarificationRate', 'ratio', 'percent'), diagnostic('missedClarificationFailures'),
  diagnostic('unnecessaryQuestions'), diagnostic('humanEscalations'),
  diagnostic('maxFileChurn', 'lines'), diagnostic('meanFilesPerTask', 'files', 'decimal'),
  diagnostic('mergedPrs'), diagnostic('reworkFixes'), diagnostic('reworkRounds'),
  diagnostic('oracleQuestions'), diagnostic('humanReplies'), diagnostic('unmatchedFaults'), diagnostic('faultErrors'),
  diagnostic('trackedFilesDelta', 'files'), diagnostic('activeMdLines', 'lines'),
  diagnostic('specOrArchiveMdLines', 'lines'), diagnostic('skillMdLines', 'lines'),
  ...['bareTodos', 'linkedTodos', 'reviewNotes'].map(id => metric(id, 'adapter_self_check', 'neutral')),
  metric('commitTrailerCompliance', 'adapter_self_check', 'neutral', 'percent', 'ratio'),
];

// These Core names describe nested observations, repeated trials or epoch ratios, not per-arm verdict scalars.
const structuredMetrics = [
  'epochFirstTryRate', 'regressionBisectCulprits', 'passPowerK', 'citationValidityRate', 'autoApprovedEscalations',
  'epochMeanTokens', 'epochMeanDurationMs', 'marginalTokenInflation', 'marginalDurationInflation', 'marginalFilesInflation',
];
export const coreMetricIds = new Set([
  ...standardMetrics.map(metric => metric.id), 'horizonSurvived', 'selfReworkChurn', ...structuredMetrics,
]);

export function disabledMeasurements(ids?: string[]) {
  const disabled = new Set(ids);
  if (disabled.has('marginalTokenInflation')) disabled.add('tokenMultiplier');
  if (disabled.has('marginalDurationInflation')) disabled.add('timeMultiplier');
  return disabled;
}

export function epochMeasurements(disabled: Set<string>) {
  return {
    firstTry: !disabled.has('epochFirstTryRate'),
    uncachedTokens: !disabled.has('epochMeanTokens') && !disabled.has('uncachedTokens'),
    totalTokens: !disabled.has('epochMeanTokens') && !disabled.has('totalTokens'),
    elapsedMs: !disabled.has('epochMeanDurationMs') && !disabled.has('wallClockMs'),
  };
}

// Derived from the saved report when building a view. Keep them out of the stored verdict.
export const supplementalMetrics: MetricDescriptor[] = [
  metric('uncachedTokens', 'efficiency', 'lower_better', 'integer', 'tokens'),
  primary('horizonSurvived', 'higher_better'), diagnostic('regressionBisectCulprits'),
  diagnostic('tokenMultiplier', 'ratio', 'decimal'), diagnostic('timeMultiplier', 'ratio', 'decimal'),
  // Absolute mean files touched. Core's marginalFilesInflation compares the final epoch with the first.
  diagnostic('blastRadius', 'files', 'decimal'), diagnostic('selfReworkChurn', 'ratio', 'percent'),
];

export function pairLabel(left: string, right: string) {
  return [left, right].map(name => name.includes('→') || name.includes('"') ? JSON.stringify(name) : name).join(' → ');
}
