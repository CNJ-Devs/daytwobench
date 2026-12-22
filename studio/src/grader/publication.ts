import { BOOTSTRAP_DRAWS, BOOTSTRAP_SEED, groupBy } from '../core/statistics.js';
import { reportSource } from '../core/track-identity.js';
import { createDirectoryOutput } from '../core/directory-output.js';
import { hashBuffer } from '../core/hash.js';
import { encoded } from '../core/evidence-archive.js';
import { writePack } from '../core/packs.js';
import { version } from '../core/release-info.js';
import { pivotAxes, pivotLabel, observedPass, type PivotAxis } from '../core/pivot.js';
import type { Aggregate } from '../core/aggregate-model.js';
import type { VerdictReport } from '../core/types.js';
import { aggregate, trialSource } from './aggregate.js';
import { figure, graphSeries } from './publication-figures.js';
import { staticSite, verificationCommand } from './publication-site.js';
import { comparisonValues, figureIds, showPlot } from './view-model.js';
import { metricNames } from './metric-model.js';
import { metricFigure, selectedSeries } from './view-figures.js';
import { viewData, type ViewOutput } from './view-output.js';
import { en } from './report-en.js';

function tex(raw: string) {
  const special: Record<string, string> = {
    '\\': '\\textbackslash{}', '{': '\\{', '}': '\\}', '$': '\\$', '&': '\\&', '#': '\\#', '%': '\\%', '_': '\\_',
    '^': '\\textasciicircum{}', '~': '\\textasciitilde{}',
  };
  return raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/[\\{}$&#%_^~]/g, c => special[c]);
}
const percent = (rate: number) => (100 * rate).toFixed(1) + '\\%';
const best = (value: string, won: boolean) => won ? '\\textbf{' + value + '}' : value;
const line = (cells: (string | number)[]) => cells.join(' & ') + ' \\\\';
const table = (description: string, header: string[], rows: (string | number)[][]) => [
  '% ' + description + ' | Requires booktabs', '\\begin{tabular}{@{}l' + 'r'.repeat(header.length - 1) + '@{}}', '\\toprule',
  line(header), '\\midrule', ...rows.map(line), '\\bottomrule', '\\end{tabular}', '',
].join('\n');

type Observation = { armId: string; runId: string };
function winner(arms: { armId: string }[], values: (number | null | undefined)[], rows: Observation[], lower = false) {
  let count = 0, min = Infinity, max = -Infinity;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      count++;
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  if (count < 2 || max === min) return;
  const runs = groupBy(rows, r => r.armId);
  const coverage = arms.flatMap(({ armId }, i) => {
    if (values[i] == null) return [];
    return [(runs.get(armId) ?? []).map(r => r.runId).sort().join(',')];
  });
  if (!coverage[0] || new Set(coverage).size !== 1) return;
  return lower ? min : max;
}

function latex(board: Aggregate) {
  const result: Record<string, string> = {};
  const observed = board.rows.filter(observedPass);
  const most = winner(board.standings, board.standings.map(s => s.rate), observed);
  const labels = new Map(board.standings.map(s => [s.armId, s.displayName]));
  const observations = groupBy(board.rows, r => r.armId);
  const standings = board.standings.map(s => {
    const rows = observations.get(s.armId) ?? [];
    const tasks = rows.filter(r => r.uncachedTokens !== null).reduce((n, r) => n + r.total, 0);
    const runs = rows.filter(r => r.passed !== null || r.uncachedTokens !== null || r.tokens !== null || r.wallClockMs !== null).length;
    return { ...s, runs, perTask: s.uncachedTokens === null || !tasks ? null : s.uncachedTokens / tasks };
  });
  const least = winner(standings, standings.map(s => s.perTask), board.rows.filter(r => r.uncachedTokens !== null), true);
  result['leaderboard.tex'] = table('Runs with first-pass or resource observations. First attempts over scheduled tasks. Lowest common trust: ' + board.trust,
    ['Workflow', 'Runs', 'Passed', 'First pass', 'Uncached tokens/task', 'Mean $\\pm$ SD'],
    standings.map(s => [tex(s.displayName), s.runs, s.total ? s.passed + '/' + s.total : '---',
      s.rate === null ? '---' : best(percent(s.rate), most !== undefined && s.rate === most),
      s.perTask === null ? '---' : best(s.perTask.toFixed(1), least !== undefined && s.perTask === least),
      s.mean === null ? '---' : percent(s.mean) + (s.sd === null ? '' : ' $\\pm$ ' + percent(s.sd))]));
  const pairs = board.pairs.map(({ left, right, stats: s }) => {
    const stars = s.p < .001 ? '***' : s.p < .01 ? '**' : s.p < .05 ? '*' : '';
    const p = s.p < .0001 ? '$<0.0001$' : s.p.toFixed(4);
    return [tex(labels.get(left)!) + ' $\\to$ ' + tex(labels.get(right)!), s.n, percent(s.delta), p + (stars ? '$^{' + stars + '}$' : ' (n.s.)'),
      '[' + s.ci.map(percent).join(', ') + ']'];
  });
  result['paired-tests.tex'] = table('Right minus left. Exact two-sided McNemar test. * p<.05, ** p<.01, *** p<.001.',
    ['Pair', 'Paired tasks', '$\\Delta$', 'McNemar $p$', 'Paired bootstrap 95\\% CI'],
    pairs.length ? pairs : [['\\multicolumn{5}{l}{No paired observations}']]);
  const axes: Record<PivotAxis, string> = { trackId: 'track', model: 'model', profile: 'profile', harness: 'harness' };
  for (const axis of pivotAxes) {
    const pivot = board.pivots![axis];
    const columns = groupBy(observed, pivotLabel(board.rows, axis));
    const chunks: string[] = [];
    for (let start = 0; start < pivot.columns.length; start += 4) {
      const labels = pivot.columns.slice(start, start + 4);
      const maxima = labels.map((label, i) => winner(pivot.rows,
        pivot.rows.map(r => r.cells[i + start]?.rate), columns.get(label) ?? []));
      chunks.push(table('Workflow by ' + axes[axis] + ' | First pass', ['Workflow', ...labels.map(tex)],
        pivot.rows.map(r => [tex(r.displayName), ...r.cells.slice(start, start + 4).map((cell, i) =>
          !cell ? '---' : best(percent(cell.rate), maxima[i] !== undefined && cell.rate === maxima[i]))])));
    }
    result['workflow-by-' + axes[axis] + '.tex'] = chunks.join('\n');
  }
  return result;
}

export function fileSummary(files: Map<string, Buffer>) {
  return [...files.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([file, data]) => ({ file, bytes: data.length, sha256: hashBuffer(data) }));
}

function selectedLatex(board: Aggregate, data: ViewOutput) {
  const tables = viewData(data, 'en').tables;
  const files: Record<string, string> = data.view.metrics.includes('firstTryRate') ? latex(board) : {};
  const caption = 'Selected arms ' + data.view.arms.length + '/' + data.view.totalArms + ' | Selected metrics ' +
    data.view.metrics.length + '/' + data.view.totalMetrics + ' | Baseline ' + tex(data.arms[0].displayName) + ' | Trust ' + data.trust;
  const entries = tables.filter(t => !t.identified || t.independent);
  const winners = new Map<string, boolean[]>();
  for (const d of data.metricsCatalog) {
    if (d.direction === 'neutral' || d.tier === 'diagnostic' || d.tier === 'adapter_self_check') continue;
    const observed = comparisonValues(data.arms, d.id);
    if (observed.length < 2 || !observed.every(Number.isFinite)) continue;
    const bestValue = winner(data.arms, observed, data.rows.filter(r => Object.hasOwn(r.metrics, d.id)),
      d.direction === 'lower_better');
    if (bestValue !== undefined) winners.set(d.id, observed.map(n => n === bestValue));
  }
  files['leaderboard.tex'] = entries.map(t => table(caption + ' | ' + tex(t.heading),
    [tex(t.heading), ...t.columns.map(tex)], t.rows.map(r => [tex(r.label), ...r.cells.map((v, i) =>
      best(tex(String(v)), !t.independent && !!r.metricId && !!winners.get(r.metricId)?.[i]))]))).join('\n') || tex(en.viewEmpty) + '\n';
  return files;
}

export function publicationFiles(reports: VerdictReport[], format: 'site' | 'assets', board = aggregate(reports), selection?: ViewOutput) {
  const files = new Map<string, Buffer>();
  if (format === 'site') {
    files.set('index.html', Buffer.from(staticSite(reports, board, selection)));
  } else {
    const series = selectedSeries(graphSeries(reports, board), selection?.view);
    for (const id of figureIds) if (showPlot(id, selection?.view)) files.set(id + '.svg', Buffer.from(figure(id, series)));
    const metricFiles = new Map<string, string>();
    if (selection) {
      const metrics = selection.metricsCatalog.filter(d => d.tier !== 'adapter_self_check');
      const titleFor = metricNames(selection.metricsCatalog, en);
      const groups = groupBy(metrics, d => d.id.toLowerCase());
      const used = new Set(groups.keys());
      for (const descriptor of metrics) {
        const { id } = descriptor;
        let stem = id;
        if (groups.get(id.toLowerCase())!.length > 1) {
          // Reserve unmodified names first. A legitimate probe may itself end in a hash.
          let attempt = 0;
          do { stem = id.slice(0, 67) + '-' + hashBuffer(id + ':' + attempt++).slice(0, 12); }
          while (used.has(stem.toLowerCase()));
          used.add(stem.toLowerCase());
        }
        const name = 'metric-' + stem + '.svg';
        metricFiles.set(id, name);
        files.set(name, Buffer.from(metricFigure(selection, descriptor, titleFor)));
      }
    }
    for (const [key, text] of Object.entries(selection ? selectedLatex(board, selection) : latex(board))) files.set(key, Buffer.from(text));
    const selectedArms = selection && new Set(selection.view.arms);
    const sources = reports.map(r => ({
      ...trialSource(r), verdictSha256: r.verdictSha256 ?? null,
      releaseId: r.provenance.releaseId, engineDigest: r.provenance.engineDigest,
      trackSha256: r.provenance.track.sha256, workflowPins: r.provenance.workflows
        .filter(w => !selectedArms || selectedArms.has(w.id))
        .map(({ forkedFrom, ...pin }) => forkedFrom && (!selectedArms || selectedArms.has(forkedFrom.id))
          ? { ...pin, forkedFrom } : pin),
      harness: r.harness, harnessVersion: r.harnessVersion ?? null,
      harnessDigest: r.harnessDigest, harnessRuntimeDigest: r.harnessRuntimeDigest ?? null,
      model: r.model, profileId: r.profileId, isolationMode: r.isolationMode,
      autoApproveEscalations: r.autoApproveEscalations, autoApprovedCount: r.autoApprovedCount,
      branchedFrom: r.provenance.branchedFrom && selectedArms && !selectedArms.has(r.provenance.branchedFrom.armId)
        ? { ...r.provenance.branchedFrom, armId: undefined } : r.provenance.branchedFrom, verify: verificationCommand(r),
    }));
    const paired = files.has('paired-tests.tex') ? { paired: en.pubTestNote,
      bootstrap: { draws: BOOTSTRAP_DRAWS, seed: BOOTSTRAP_SEED.toString(16) } } : {};
    files.set('repro-manifest.json', encoded({
      schemaVersion: 1, studioVersion: version, trust: board.trust, matched: board.matched, sources,
      ...(selection ? { selection, metricFiles: Object.fromEntries(metricFiles), methods: { summary: en.viewMethod, ...paired } } : {
        methods: { firstPass: en.pubMethod, ...paired, cost: en.pubTokenPerTask,
          maintenance: en.pubMedianNote, survival: en.pubSurviveHelp },
        standings: board.standings, pivots: board.pivots, pairs: board.pairs }),
      series, files: fileSummary(files),
    }));
  }
  return files;
}

export function publish(reports: VerdictReport[], format: 'site' | 'assets', out: string, board = aggregate(reports), selection?: ViewOutput) {
  const files = publicationFiles(reports, format, board, selection);
  return createDirectoryOutput(out, stage => {
    writePack(stage, files);
    return { status: 'EXPORTED' as const, format, runIds: board.runIds,
      sources: reports.map(reportSource), files: fileSummary(files) };
  });
}
