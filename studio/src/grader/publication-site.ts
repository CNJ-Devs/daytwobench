import { pairLabel } from './metric-model.js';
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
import { projectView, viewData, type ViewOutput } from './view-output.js';
import { figureIds, showPlot, viewIndex } from './view-model.js';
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

function localizedTables(reports: VerdictReport[], selection: ViewOutput) {
  const subset = new Set(reports.map(r => r.runId));
  const data = { ...selection, ...projectView(subsetIndex(reports, selection), selection.view), pairs: undefined,
    sources: selection.sources.filter(s => subset.has(s.runId)) };
  return Object.fromEntries(reportLocales.map(locale => {
    const tables = viewData(data, locale).tables.map(t => ({ ...t, rows: t.rows.map(({ label, cells }) => ({ label, cells })) }));
    return [locale, tables];
  }));
}

function publicationData(reports: VerdictReport[], board: Aggregate, selection?: ViewOutput) {
  const selected = (id: string) => !selection || selection.view.metrics.includes(id);
  const labelsFor = trackColumnLabels(reports);
  const armLabels = new Map(board.standings.map(s => [s.armId, s.displayName]));
  const setKey = (r: VerdictReport) => trackLabel(r) + '#' + r.trackDigest;
  const byRun = groupBy(board.rows, row => row.runId);
  const runs = reports.map(report => {
    const show = (id: string) => selected(id) && !report.disabledMetrics?.includes(id);
    const first = show('firstTryRate');
    const rows = byRun.get(report.runId) ?? [];
    const tasks = first ? Array.from(new Set(rows.flatMap(r => Object.keys(r.tasks)))) : [];
    const arms = rows.map(row => {
      const a = report.arms[row.armId];
      return { name: armLabels.get(row.armId) ?? row.displayName, id: row.armId, trust: row.trust,
        ...(first && { passed: row.passed, total: row.total, rate: row.passed! / row.total }),
        ...(show('uncachedTokens') && { tokens: row.uncachedTokens }),
        tasks: tasks.map(t => {
          const item = a.delivery.taskResults?.[t];
          if (!item) return null;
          return { state: item.status === 'not_reached' ? 'notReachedLabel' : item.passed ? 'pubPassed' : 'pubFailed',
            ...(show('assertionPassRate') && {
              assertions: item.assertions?.filter(x => x.passed).length, expected: item.expectedAssertions ?? item.assertions?.length,
            }),
            ...(show('regressionFailures') && { regressions: item.observation?.regressions?.length ?? 0 }),
            ...(show('reworkFixes') && show('reworkRounds') && { rework: item.observation?.rework }) };
        }),
        ...(show('selfReworkChurn') && { churn: a.evolution?.selfReworkChurn.ratio }),
        ...(show('regressionBisectCulprits') && { regressions: a.evolution?.regressionCausality.map(c => [c.taskId, c.culpritTaskId]) }) };
    });
    // Export only public measurements and identifiers. Never embed raw verdicts,
    // questions, model responses, task traces, local paths, or private notes.
    return { id: report.runId, title: report.trackTitle, ...reportTrack(report), track: report.trackId, trackLabel: labelsFor(report), setKey: setKey(report),
      model: report.model, profile: report.profileId,
      harness: report.harness, harnessVersion: report.harnessVersion,
      release: report.provenance.releaseId, sha: report.verdictSha256,
      trust: rows[0]?.trust ?? resultRows(report)[0]?.trust ?? board.trust, verify: verificationCommand(report),
      audit: report.audit.status,
      tables: selection && (!first || reports.length > 1) ? localizedTables([report], selection) : undefined,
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
    const tables = selection ? localizedTables(subset, selection) : undefined;
    const pivots = first && selection ? Object.fromEntries(Object.entries(result.pivots!).map(([axis, pivot]) => [axis, {
      ...pivot, rows: pivot.rows.map(r => ({ ...r, cells: r.cells.map(c => c && { rate: c.rate, passed: c.passed, total: c.total }) })),
    }])) : first ? result.pivots : undefined;
    return {
      stats: { key, id: key && labelsFor(subset[0]), trust: result.trust, matched: result.matched, runs: result.runIds.length,
        pairs: result.pairs.map(p => ({ ...p, label: pairLabel(armLabels.get(p.left)!, armLabels.get(p.right)!) })),
        standings: result.standings.map(s => ({ armId: s.armId, ...(first && s.rate !== null && { rate: s.rate }) })), pivots, series, tables },
      charts: figureIds.map(key => showPlot(key, selection?.view) && series.length ? figure(key, series, true) : undefined),
    };
  });
  const visibleLabels = new Set([
    'viewArms', 'viewMetrics', 'viewSummary', 'viewMethod', 'viewFootnote', 'viewBaseline', 'viewDelta', 'viewEmpty',
    'viewPerRun', 'fairness', 'WARN', 'metric', ...tiers, 'matchedSetup', 'mixedSetup', 'proofTrust', 'proofSet',
    'analysisTitle', 'horizonSurvival', 'maintenanceTax', 'paretoTitle', 'blastRadius', 'selfChurn', 'regCauses',
    'pairedTests', 'analysisSample', 'matrixTitle', 'notReachedLabel', 'proofDigest', 'proofRelease', 'model',
    'profile', 'autoOn', 'autoOff', 'branchApplied', 'regression', 'missing', 'PASS', 'FAIL',
  ]);
  const labels = Object.fromEntries(reportLocales.map(locale => {
    const terms = Object.entries(reportCatalog[locale][0]).filter(([key]) => /^(?:pub|pivot)/.test(key) || visibleLabels.has(key));
    return [locale, Object.fromEntries(terms)];
  }));
  return {
    payload: { runs, sets, groups: groups.map(g => g.stats), labels,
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
