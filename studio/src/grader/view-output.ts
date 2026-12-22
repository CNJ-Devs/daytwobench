import { trackLabel } from '../core/track-identity.js';
import type { VerdictReport } from '../core/types.js';
import type { Aggregate } from '../core/aggregate-model.js';
import { aggregate, aggregateRows, boardData, encodeRows, exportTable, trialSource } from './aggregate.js';
import { displayDelta, displayEntries, resolveView, selectedRows, summarizeView, summaryDescriptor, viewIndex,
  type ResolvedView, type ViewIndex } from './view-model.js';
import { columnLabels, pairLabel, comparisonGroups, formatMetric, metricNames, metricNumbers, selfChecks, type MetricDescriptor } from './metric-model.js';
import { reportCatalog, type ReportLocale } from './report.js';
import { portableHtml, singleData, type PortableData, type PortableTable } from './portable-html.js';
import { redactSecrets } from '../core/codex-home.js';

type ReportSource = VerdictReport & { suiteId?: string };

function viewSources(reports: ReportSource[], view: ResolvedView) {
  const ids = new Set(view.arms);
  return reports.map(r => ({
    ...trialSource(r), model: r.model, harness: r.harness, profileId: r.profileId,
    releaseId: r.provenance.releaseId, sourceVerdictSha256: r.verdictSha256 ?? null,
    audit: r.audit.status, autoApproveEscalations: r.autoApproveEscalations, autoApprovedCount: r.autoApprovedCount,
    selectedArms: Object.keys(r.arms).filter(id => ids.has(id)).length, totalArms: Object.keys(r.arms).length,
  }));
}

// A projection has a distinct wire type. A source digest always refers to the
// complete saved verdict and is never assigned to the projection itself.
export function reportView(reports: ReportSource[], spec: unknown = {}) {
  const index = viewIndex(reports);
  const view = resolveView(index, spec);
  const board = aggregate(reports, view, index);
  const projected = projectView(index, view);
  const sources = viewSources(reports, view);
  const first = view.metrics.includes('firstTryRate');
  const data = {
    kind: 'report-view' as const, schemaVersion: 1 as const, runIds: board.runIds, view,
    title: reports.length === 1 ? reports[0].trackTitle : undefined, matched: board.matched, trust: board.trust, sources,
    ...projected,
    rows: selectedRows(index, view),
    ...(first && { pairs: board.pairs, differences: board.differences,
      firstPass: board.standings.filter(s => s.rate !== null).map(({ armId, passed, total, rate, mean, sd, repeatability }) => ({ armId, passed, total, rate, mean, sd, repeatability })) }),
  };
  return { data, board };
}
export type ViewOutput = ReturnType<typeof reportView>['data'];

export function projectView(index: ViewIndex, view: ResolvedView) {
  return { metricsCatalog: displayEntries(index, view), arms: summarizeView(index, view) };
}
export function viewData(data: ViewOutput, locale: ReportLocale): PortableData {
  const t = reportCatalog[locale][0];
  const { view, arms, metricsCatalog: metrics } = data;
  const name = metricNames(metrics, t);
  const one = data.sources.length === 1;
  const labels = columnLabels(arms);
  const columns = arms.map(a => labels.get(a.armId)!);
  const baseline = columns[0];
  const value = (m: MetricDescriptor, arm: ViewOutput['arms'][number]) =>
    formatMetric(summaryDescriptor(m, !one), arm.metrics[m.id], locale, t.PASS, t.FAIL);
  function metricRow(m: MetricDescriptor) {
    const blindCells = arms.map(arm => value(m, arm));
    const cells = arms.map((arm, i) => {
      const delta = arm.deltas[m.id];
      const label = delta && displayDelta(summaryDescriptor(m, !one), delta, locale, t.viewPoints);
      return label ? blindCells[i] + ' (' + label + ')' : blindCells[i];
    });
    return { metricId: m.id, label: name(m), cells, blindCells };
  }
  const tables: PortableTable[] = [];
  // Keep missing cells in mixed comparisons, but do not render an entirely empty grid.
  const groups = comparisonGroups(metrics);
  for (const { tier, entries } of groups) {
    if (!entries.some(m => arms.some(a => Number.isFinite(a.metrics[m.id])))) continue;
    tables.push({ heading: t[`tier.${tier}`], columns, rows: entries.map(metricRow) });
  }
  for (const [i, arm] of arms.entries()) {
    const items = selfChecks(metrics, arm.metrics);
    if (items.length) tables.push({
      identified: true, independent: true, heading: t['tier.adapter_self_check'] + ' · ' + columns[i],
      columns: [columns[i]], rows: items.map(m => ({ label: name(m), cells: [value(m, arm)] })),
    });
  }
  if (data.pairs?.length) tables.push({ identified: true, paired: true, heading: t.pairedTests, columns: [t.pairedTests],
    rows: data.pairs.map(({ left, right, stats: s }) => ({ label: pairLabel(labels.get(left)!, labels.get(right)!), cells: [
      'n=' + s.n + ' · Δ ' + displayDelta({ format: 'percent' }, s.delta, locale, t.viewPoints) +
      ' · p=' + s.p.toPrecision(3) + (s.significant ? '' : ' n.s.') + ' · 95% CI [' +
      s.ci.map(metricNumbers(locale).interval).join(', ') + ']'] })) });
  const detail = [t.viewArms + ' ' + view.arms.length + '/' + view.totalArms, t.viewMetrics + ' ' + view.metrics.length + '/' + view.totalMetrics,
    t.viewBaseline + ' · ' + baseline, arms.length > 1 ? t.viewDelta + ' (Δ)' : undefined, !one ? t.viewMethod : undefined,
    (view.arms.length < view.totalArms || view.metrics.length < view.totalMetrics) ? t.viewFootnote : undefined,
    ...data.sources.map(s => [s.runId, trackLabel(s), s.trackDigest, s.model, s.profileId, s.harness, s.releaseId,
      t.fairness + ' ' + t[s.audit], t.escalationSwitch + ' ' + (s.autoApproveEscalations ? t.autoOn : t.autoOff),
      t.autoCount + ' ' + s.autoApprovedCount, s.sourceVerdictSha256 && t.viewSource + ' ' + s.sourceVerdictSha256]
      .filter(Boolean).join(' · '))].filter(Boolean);
  return { title: data.title ?? t.boardTitle, detail: detail.join(' · '),
    trust: t[data.trust] + (one ? '' : ' · ' + t[data.matched ? 'matchedSetup' : 'mixedSetup']), tables };
}

const html = (value: unknown) => String(value).replace(/[&<>\r\n]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch] ?? ' '));
const md = (value: unknown) => String(value).replace(/[\r\n]+/g, ' ').replace(/&/g, '&amp;')
  .replace(/[\\|\x60*_\[\]<>~#]/g, '\\$&');
export function viewMarkdown(data: ViewOutput, locale: ReportLocale) {
  const t = reportCatalog[locale][0], display = viewData(data, locale);
  const row = (values: unknown[]) => '| ' + values.map(md).join(' | ') + ' |';
  const parts = ['# DayTwoBench · ' + md(display.title) + ' — ' + t.viewTitle, '', md(display.trust), '', md(display.detail), ''];
  if (!display.tables.length) parts.push(t.viewEmpty, '');
  for (const table of display.tables) {
    if (table.independent) parts.push('<details>', '<summary>' + html(table.heading) + '</summary>', '');
    else parts.push('## ' + md(table.heading), '');
    parts.push(row([t.metric, ...table.columns]), row(['---', ...table.columns.map(() => '---')]));
    for (const r of table.rows) parts.push(row([r.label, ...r.cells]));
    if (table.independent) parts.push('', '</details>');
    parts.push('');
  }
  return redactSecrets(parts.join('\n'));
}

export function exportReport(board: Aggregate, selection: ViewOutput | undefined,
  format: 'html' | 'csv' | 'jsonl', locale: ReportLocale, single?: VerdictReport) {
  if (selection) return exportView(selection, format, locale);
  if (format !== 'html') return exportTable(board, format);
  return portableHtml(single ? singleData(single, locale) : boardData(board, locale), locale);
}

export function exportView(data: ViewOutput, format: 'json' | 'html' | 'md' | 'csv' | 'jsonl', locale: ReportLocale) {
  if (format === 'md') return viewMarkdown(data, locale);
  if (format === 'html') return portableHtml(viewData(data, locale), locale);
  if (format === 'json') return JSON.stringify(data, null, 2) + '\n';
  return exportViewTable(data, format);
}

function exportViewTable(data: Pick<ViewOutput, 'sources' | 'rows' | 'view' | 'trust' | 'matched'>, format: 'csv' | 'jsonl') {
  const sources = new Map(data.sources.map(s => [s.runId, s]));
  const order = new Map(data.view.metrics.map((id, i) => [id, i]));
  const rows = data.rows.map(r => {
    const source = sources.get(r.runId)!;
    // JSONL rows can carry just their observations. CSV needs the same columns in every row.
    const metrics = format === 'csv' ? data.view.metrics : Object.keys(r.metrics)
      .filter(id => order.has(id)).sort((a, b) => order.get(a)! - order.get(b)!);
    return { runId: r.runId, trackId: source.trackId, trackVersion: source.trackVersion, trackDigest: source.trackDigest,
      model: source.model, profile: source.profileId, harness: source.harness,
      armId: r.armId, displayName: r.sourceDisplayName ?? r.displayName, baseline: data.view.baseline, selectedArms: data.view.arms.length,
      totalArms: data.view.totalArms, selectedMetrics: data.view.metrics.length, totalMetrics: data.view.totalMetrics,
      trust: data.trust, audit: source.audit ?? null, matchedSetup: data.matched, sourceVerdictSha256: source.sourceVerdictSha256,
      ...Object.fromEntries(metrics.map(id => ['metric.' + id, r.metrics[id] ?? null])) };
  });
  return encodeRows(rows, format);
}

// Both entry points choose the work required by the requested format before
// calculating standings, pivots or paired statistics.
export function exportFromReports(reports: ReportSource[], spec: unknown,
  format: 'csv' | 'jsonl' | 'html' | 'json' | 'md', locale: ReportLocale, single: boolean) {
  if (format === 'csv' || format === 'jsonl') {
    const cohort = aggregateRows(reports);
    if (spec === undefined) return exportTable(cohort, format);
    const index = viewIndex(reports);
    const view = resolveView(index, spec);
    return exportViewTable({ ...cohort, view, rows: selectedRows(index, view), sources: viewSources(reports, view) }, format);
  }
  if (spec !== undefined || format !== 'html') return exportView(reportView(reports, spec).data, format, locale);
  if (single && reports.length === 1) return portableHtml(singleData(reports[0], locale), locale);
  return exportReport(aggregate(reports), undefined, format, locale);
}
