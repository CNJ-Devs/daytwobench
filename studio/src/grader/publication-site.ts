import { comparisonGroups, metricNames, pairLabel, type MetricDescriptor } from './metric-model.js';
import { reportTrack, trackLabel } from '../core/track-identity.js';
import { trackColumnLabels } from '../core/pivot.js';
import { groupBy } from '../core/statistics.js';
import { sandboxModes } from '../core/tool-contract.js';
import { runIdPattern } from '../core/patterns.js';
import fs from 'node:fs';
import { type Aggregate } from '../core/aggregate-model.js';
import { tiers } from '../core/provenance-model.js';
import type { VerdictReport } from '../core/types.js';
import { requireValid } from '../core/packs.js';
import { aggregate, resultRows } from './aggregate.js';
import type { ViewOutput } from './view-output.js';
import { figureIds, showPlot, summarizeView, summaryDescriptor, viewIndex } from './view-model.js';
import { selectedSeries } from './view-figures.js';
import { figure, graphSeries } from './publication-figures.js';
import { reportCatalog, reportLocales } from './report.js';
import { inertJson, offlinePolicy } from './portable-html.js';
import { siteStyle } from './publication-style.js';

// Use the same immutable marks as the app. A published site must work as a
// single local file, including when served from a nested project path.
function brandMark(theme: 'light' | 'dark') {
  const assets = import.meta.url.endsWith('.ts') ? 'public' : 'dist';
  const file = new URL('../../web/' + assets + '/daytwobench-mark-' + theme + '.svg', import.meta.url);
  return 'data:image/svg+xml;base64,' + fs.readFileSync(file).toString('base64');
}

export function verificationCommand(report: VerdictReport) {
  requireValid(runIdPattern.test(report.runId), 'Invalid run ID.');
  requireValid(sandboxModes.includes(report.isolationMode), 'Invalid isolation mode.');
  return './daytwobench verify-bundle ./' + report.runId + '.tar.gz --regrade --tracks-dir ./tracks --sandbox ' +
    report.isolationMode;
}

function subsetIndex(reports: VerdictReport[], selection: ViewOutput) {
  const index = viewIndex(reports);
  // Keep the selected columns stable when one track lacks an arm or measurement.
  index.arms = selection.arms.map(a => ({ id: a.armId, displayName: a.displayName }));
  index.metrics = selection.metricsCatalog;
  return index;
}

// Keep the same columns across every set. Only the active table needs to
// expand the missing cells, and a one-run set can reuse that run's values.
function siteMeasurements(selection: ViewOutput) {
  const { arms, view, metricsCatalog } = selection;
  const keys = new Map<string, number>();
  const values: Pick<typeof arms[number], 'armId' | 'metrics' | 'deltas'>[][] = [];
  function collect(reports: VerdictReport[]) {
    const key = reports.map(r => r.runId).join(',');
    const existing = keys.get(key);
    if (existing !== undefined) return existing;
    let summaries = arms;
    if (reports.length !== selection.sources.length) {
      const index = viewIndex(reports);
      const present = new Set(index.arms.map(a => a.id));
      summaries = summarizeView(index, { ...view, arms: view.arms.filter(id => present.has(id)) });
    }
    const id = values.length;
    keys.set(key, id);
    values.push(summaries.filter(a => Object.keys(a.metrics).length)
      .map(({ armId, metrics, deltas }) => ({ armId, metrics, deltas })));
    return id;
  }
  const names = reportLocales.map(locale => [locale, metricNames(metricsCatalog, reportCatalog[locale][0])] as const);
  function descriptor(metric: MetricDescriptor) {
    const labels = names.map(([locale, name]) => [locale, name(metric)]);
    const label = labels.every(([, value]) => value === labels[0][1]) ? labels[0][1] : Object.fromEntries(labels);
    return { id: metric.id, label, format: metric.format, pooled: summaryDescriptor(metric, true).format };
  }
  const catalog = {
    columns: arms.map(a => a.displayName),
    groups: comparisonGroups(metricsCatalog).map(({ tier, entries }) => ({ tier, entries: entries.map(descriptor) })),
    checks: metricsCatalog.filter(m => m.tier === 'adapter_self_check').map(descriptor),
  };
  return { catalog, collect, values };
}

function publicationData(reports: VerdictReport[], board: Aggregate, selection?: ViewOutput) {
  const measurements = selection && siteMeasurements(selection);
  const selectedMetrics = selection && new Set(selection.view.metrics);
  const selected = (id: string) => !selectedMetrics || selectedMetrics.has(id);
  const labelsFor = trackColumnLabels(reports);
  const armLabels = new Map(board.standings.map(s => [s.armId, s.displayName]));
  const setKey = (r: VerdictReport) => trackLabel(r) + '#' + r.trackDigest;
  const byRun = groupBy(board.rows, row => row.runId);
  const runs = reports.map(report => {
    const disabled = new Set(report.disabledMetrics);
    const show = (id: string) => selected(id) && !disabled.has(id);
    const first = show('firstTryRate');
    const showTokens = show('uncachedTokens');
    const showAssertions = show('assertionPassRate');
    const showRegressions = show('regressionFailures');
    const showRework = show('reworkFixes') && show('reworkRounds');
    const showChurn = show('selfReworkChurn');
    const showCulprits = show('regressionBisectCulprits');
    const rows = byRun.get(report.runId) ?? [];
    const tasks = first ? Array.from(new Set(rows.flatMap(r => Object.keys(r.tasks)))) : [];
    const arms = rows.map(row => {
      const a = report.arms[row.armId];
      return { name: armLabels.get(row.armId) ?? row.displayName, id: row.armId, trust: row.trust,
        ...(first && { passed: row.passed, total: row.total, rate: row.passed! / row.total }),
        ...(showTokens && { tokens: row.uncachedTokens }),
        tasks: tasks.map(t => {
          const item = a.delivery.taskResults?.[t];
          if (!item) return null;
          return { state: item.status === 'not_reached' ? 'notReachedLabel' : item.passed ? 'pubPassed' : 'pubFailed',
            ...(showAssertions && {
              assertions: item.assertions?.filter(x => x.passed).length, expected: item.expectedAssertions ?? item.assertions?.length,
            }),
            ...(showRegressions && { regressions: item.observation?.regressions?.length ?? 0 }),
            ...(showRework && { rework: item.observation?.rework }) };
        }),
        ...(showChurn && { churn: a.evolution?.selfReworkChurn.ratio }),
        ...(showCulprits && { regressions: a.evolution?.regressionCausality.map(c => [c.taskId, c.culpritTaskId]) }) };
    });
    // Export only public measurements and identifiers. Never embed raw verdicts,
    // questions, model responses, task traces, local paths, or private notes.
    return { id: report.runId, title: report.trackTitle, ...reportTrack(report), track: report.trackId, trackLabel: labelsFor(report), setKey: setKey(report),
      model: report.model, profile: report.profileId,
      harness: report.harness, harnessVersion: report.harnessVersion,
      release: report.provenance.releaseId, sha: report.verdictSha256,
      trust: rows[0]?.trust ?? resultRows(report)[0]?.trust ?? board.trust, verify: verificationCommand(report),
      audit: report.audit.status,
      measurements: !first || reports.length > 1 ? measurements?.collect([report]) : undefined,
      corrections: report.provenance.branchedFrom?.decisionOverrideApplied,
      auto: report.autoApproveEscalations, approvals: report.autoApprovedCount, tasks, arms };
  });
  const tracks = groupBy(reports, setKey);
  const sets = [...tracks.keys()].sort();
  const groups = [null, ...sets].map(key => {
    const subset = key ? tracks.get(key)! : reports;
    const first = selected('firstTryRate') && subset.some(r => !r.disabledMetrics?.includes('firstTryRate'));
    const result = subset.length === reports.length ? board : aggregate(subset, selection?.view, selection && subsetIndex(subset, selection), armLabels);
    const series = selectedSeries(graphSeries(subset, result), selection?.view);
    const pivots = first && selection ? Object.fromEntries(Object.entries(result.pivots!).map(([axis, pivot]) => [axis, {
      ...pivot, rows: pivot.rows.map(r => ({ ...r, cells: r.cells.map(c => c && { rate: c.rate, passed: c.passed, total: c.total }) })),
    }])) : first ? result.pivots : undefined;
    return {
      stats: { key, id: key && labelsFor(subset[0]), trust: result.trust, matched: result.matched, runs: result.runIds.length,
        pairs: result.pairs.map(p => ({ ...p, label: pairLabel(armLabels.get(p.left)!, armLabels.get(p.right)!) })),
        standings: result.standings.map(s => ({ armId: s.armId, ...(first && s.rate !== null && { rate: s.rate }) })), pivots, series,
        measurements: measurements?.collect(subset) },
      charts: figureIds.map(key => showPlot(key, selection?.view) && series.length ? figure(key, series, true) : undefined),
    };
  });
  const visibleLabels = new Set([
    'viewArms', 'viewMetrics', 'viewSummary', 'viewMethod', 'viewFootnote', 'viewBaseline', 'viewDelta', 'viewEmpty',
    'viewPerRun', 'viewPoints', 'fairness', 'WARN', 'metric', ...tiers, 'matchedSetup', 'mixedSetup', 'proofTrust', 'proofSet',
    'analysisTitle', 'horizonSurvival', 'maintenanceTax', 'paretoTitle', 'blastRadius', 'selfChurn', 'regCauses',
    'pairedTests', 'analysisSample', 'matrixTitle', 'notReachedLabel', 'proofDigest', 'proofRelease', 'model',
    'profile', 'autoOn', 'autoOff', 'branchApplied', 'regression', 'missing', 'PASS', 'FAIL',
  ]);
  const labels = Object.fromEntries(reportLocales.map(locale => {
    const terms = Object.entries(reportCatalog[locale][0]).filter(([key]) => /^(?:pub|pivot|tier\.)/.test(key) || visibleLabels.has(key));
    return [locale, Object.fromEntries(terms)];
  }));
  return {
    payload: { runs, sets, groups: groups.map(g => g.stats), labels,
      catalog: measurements?.catalog, measurements: measurements?.values,
      selection: selection && { ...selection.view, baselineName: selection.arms[0].displayName } },
    templates: groups.map((g, i) => g.charts.map((svg, j) => svg ? '<template id="plot-' + i + '-' + j + '">' + svg + '</template>' : '').join('')).join(''),
  };
}

export function staticSite(reports: VerdictReport[], board = aggregate(reports), selection?: ViewOutput) {
  const { payload, templates } = publicationData(reports, board, selection);
  const client = fs.readFileSync(new URL('./site-client.mjs', import.meta.url), 'utf8');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${offlinePolicy(client, true)}">
<meta name="description" content="Evaluating AI Coding Workflows Beyond Day One">
<title>DayTwoBench · Benchmark results</title>
<style>${siteStyle}</style>
</head>
<body>
<a id="skip" href="#results">Skip to results</a>
<header><div class="wrap top">
<div class="brand">
<img class="mark-light" alt="" width="34" height="34" src="${brandMark('light')}">
<img class="mark-dark" alt="" width="34" height="34" src="${brandMark('dark')}">DayTwoBench</div>
<div class="utils"><div id="languages" role="group"></div>
<button id="theme" type="button"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
<path d="M20.9 13.1A9 9 0 0 1 10.9 3.1 9 9 0 1 0 20.9 13.1Z"/></svg></button></div>
</div></header>
<main id="results" class="wrap" tabindex="-1"></main>
${templates}
<script type="application/json" id="observations">${inertJson(payload)}</script>
<script>${client}</script>
</body></html>
`;
}
