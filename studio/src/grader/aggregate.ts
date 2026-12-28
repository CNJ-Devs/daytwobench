import { defaultHarness } from '../core/harness-contract.js';
import { CatalogError } from '../core/packs.js';
import { trialCounts } from '../core/launch-contract.js';
import { reportSource, trackLabel } from '../core/track-identity.js';
import { uncachedTokens } from '../core/run-cost.js';
import { runIdPattern } from '../core/patterns.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { RunStore } from '../core/store.js';
import { OperatorNotes } from '../core/operator-notes.js';
import { readVerdict } from '../core/bundle.js';
import { canonical, matchesReportTrack } from '../core/provenance.js';
import { hashBuffer } from '../core/hash.js';
import type { VerdictReport } from '../core/types.js';
import { columnLabels, pairLabel } from './metric-model.js';
import { comparisonBoard, viewIndex, type ResolvedView, type ViewIndex } from './view-model.js';
import { buildPivots, observedPass, observedTotal, pooled, trackColumnLabels } from '../core/pivot.js';
import { lowestTrust, reportTrust } from '../core/provenance-model.js';
import { groupBy, pairedStats, reverseStats, summarize, type Pair } from '../core/statistics.js';
import type { Aggregate, ResultRow, Standing } from '../core/aggregate-model.js';
import { reportCatalog, type ReportLocale } from './report.js';
import type { PortableData } from './portable-html.js';

const runId = z.string().regex(runIdPattern);
const Selection = z.object({
  runs: z.array(runId).min(1).max(256).refine(ids => new Set(ids).size === ids.length).optional(),
  tag: z.string().trim().min(1).max(64).optional(),
  cohortId: runId.optional(),
}).strict().refine(x => [x.runs, x.tag, x.cohortId].filter(Boolean).length === 1, 'Choose runs, a tag or a cohort.');
export function selectReports(root: string, selection: unknown) {
  const parsed = Selection.safeParse(selection);
  if (!parsed.success) throw new CatalogError('Choose 1–256 distinct scored runs, a tag or a cohort.', 400, 'invalid_selection');
  const { runs, tag, cohortId } = parsed.data;
  const store = new RunStore(path.join(root, 'runs'));
  const ids = runs ?? store.listRuns().filter(s => s.hasVerdict && ['completed', 'failed'].includes(s.status)
    && (tag ? new OperatorNotes(store.runDir(s.runId)).meta().tags.includes(tag) : s.config.cohortId === cohortId)).map(s => s.runId);
  if (!ids.length || ids.length > 256) throw new CatalogError('Choose between 1 and 256 scored runs.', 400, 'invalid_selection');
  return ids.map(id => {
    const saved = store.loadState(id);
    if (!saved) {
      if (fs.existsSync(store.statePath(id))) throw new Error('Invalid local run state.');
      throw new CatalogError('Run not found.', 404, 'run_missing');
    }
    if (!saved.hasVerdict || !['completed', 'failed'].includes(saved.status)) {
      throw new CatalogError('Choose a completed or failed run with a saved verdict.', 409, 'run_not_rankable');
    }
    try {
      const { report, state } = readVerdict(root, id);
      return { ...report, suiteId: state.suiteId };
    } catch (cause) {
      throw new Error('Saved evidence could not be verified.', { cause });
    }
  });
}
export function trialSource(report: VerdictReport & { suiteId?: string }) {
  const { trial, trials, cohortId } = report.provenance.config;
  return { ...reportSource(report), suiteId: report.suiteId, cohortId: typeof cohortId === 'string' ? cohortId : undefined,
    trial: typeof trial === 'number' ? trial : undefined, trials: typeof trials === 'number' ? trials : undefined };
}
export function resultRows(report: VerdictReport & { suiteId?: string }): ResultRow[] {
  const { provenance: p, harness, harnessVersion, harnessDigest, harnessRuntimeDigest } = report;
  if (!p) throw new Error('A report requires provenance before it can be ranked.');
  if (!matchesReportTrack(report)) throw new Error('Track identity mismatch.');
  const { trackId, arms, trial, trials, cohortId, disabledMetrics, ...config } = p.config;
  const external = harness && harness !== defaultHarness;
  if (external) delete config.reasoningEffort;
  const excluded = [...new Set([disabledMetrics, p.gradingDisabledMetrics]
    .flatMap(list => Array.isArray(list) ? list : []))].sort();
  // Ignore track identity, trial ordinal and arm order, but compare pin and policy differences.
  const sorted = (items: { id: string; sha256: string }[]) => items.map(x => x.id + ':' + x.sha256).sort();
  const origin = p.branchedFrom;
  const history = origin && p.taskCommits[origin.armId];
  // Epochs preserve execution order even when JSON keys are reordered. A branch
  // stopped before its target has only the inherited merges in its verified tip.
  const order = origin && report.arms[origin.armId]?.epochs?.flatMap(epoch => epoch.taskIds);
  const position = origin && order?.indexOf(origin.fromTaskId);
  const previous = position && position > 0 ? order?.[position - 1] : undefined;
  const checkpoint = origin && history && (history.tasks[origin.fromTaskId]?.preCommit ??
    (previous && history.tasks[previous]?.postCommit) ?? (position === 0 ? null : history.lastMergedCommit) ??
    history.onboardingCommit ?? history.seedCommit);
  const correction = origin?.decisionOverrideApplied && report.arms[origin.armId]?.oracle.exchanges.find(e =>
    e.taskId === origin.fromTaskId && e.channel === 'decision_override' && e.decisionClass === 'corrected_decision');
  const decision = correction ? hashBuffer(canonical([correction.question, correction.answer]
    .map(text => text.trim().replace(/\r\n?/g, '\n')))) : undefined;
  const setup = hashBuffer(canonical({
    config: { ...config, harness, disabledMetrics: excluded }, harnessVersion, harnessDigest,
    runtime: harnessRuntimeDigest, branchedFrom: origin, checkpoint, decision, reworkBudget: p.reworkBudget,
    workflows: sorted(p.workflows), models: sorted(p.models), profile: p.profile.sha256,
    transport: report.agentTransport, environment: p.environment.fingerprint,
    execution: [p.execution?.releaseId ?? p.releaseId, p.execution?.engineDigest ?? p.engineDigest],
    grading: [p.releaseId, p.engineDigest], originalReleaseId: p.originalReleaseId, originalEngineDigest: p.originalEngineDigest,
    model: report.model, effort: external ? undefined : report.reasoningEffort, oracle: report.oracleEnabled,
    mode: report.isolationMode, checks: report.optionalChecks, judge: p.handoffJudge,
  }));
  const trust = reportTrust(report);
  const disabled = new Set(report.disabledMetrics);
  const first = !disabled.has('firstTryRate');
  const source = trialSource(report);
  return Object.values(report.arms).map(a => {
    const d = a.delivery, u = a.cost.benchmarkUsage;
    if (!d.totalTasks || d.firstTryPassed < 0 || d.firstTryPassed > d.totalTasks) {
      throw new Error('Choose distinct reports with comparable task counts.');
    }
    return { ...source, armId: a.armId, displayName: a.displayName,
      harness, model: report.model, profile: report.profileId, setup, trust, passPowerK: !disabled.has('passPowerK'),
      passed: first ? d.firstTryPassed : null, total: d.totalTasks,
      tokens: disabled.has('totalTokens') ? null : u.totalTokens,
      uncachedTokens: disabled.has('uncachedTokens') ? null : uncachedTokens(u),
      wallClockMs: disabled.has('wallClockMs') ? null : a.cost.wallClockMs,
      tasks: first ? Object.fromEntries(Object.entries(d.taskResults ?? {}).map(([id, t]) => [id, !!t.passed])) : {},
      reached: disabled.has('horizonSurvived') ? undefined : a.horizonSurvived };
  });
}
const shared = (a: ResultRow, b: ResultRow) => Object.keys(a.tasks).filter(id => Object.hasOwn(b.tasks, id));
type Seed = (row: ResultRow) => string | null;
function repeatability(observed: ResultRow[], seed: Seed, isUnstarted: (row: ResultRow) => boolean): Standing['repeatability'] {
  const rows = observed.filter(row => row.passPowerK);
  const first = pooled(rows);
  if (!first) return [];
  const { passed, total, rate } = first;
  const summary = [{ k: 1, passed, total, rate }];
  for (const k of [3, 5]) {
    let passed = 0, total = 0;
    const trials = rows.filter(row => (row.suiteId || row.cohortId) && row.trials === k && row.trial);
    // Older evidence only records a cohort. Never pool it with an identified suite.
    const baseGroups = groupBy(trials, row => canonical([row.trackId, row.trackVersion, row.trackDigest,
      row.suiteId ? ['suite', row.suiteId] : ['cohort', row.cohortId], row.setup]));
    for (const baseGroup of baseGroups.values()) {
      // A queued arm stopped before repo initialization shares the pinned seed of its
      // started siblings when all started siblings agree on one seed commit.
      const knownSeeds = new Set(baseGroup.map(seed).filter((s): s is string => s !== null));
      const sharedSeed = knownSeeds.size === 1 ? [...knownSeeds][0] : null;
      const groups = groupBy(baseGroup, row => seed(row) ?? (isUnstarted(row) ? sharedSeed : null) ?? 'null');
      for (const group of groups.values()) {
        if (group.length !== k || !Array.from({ length: k }, (_, i) => i + 1).every(n => group.some(r => r.trial === n))) continue;
        for (const id of Object.keys(group[0].tasks)) {
          if (!group.every(r => Object.hasOwn(r.tasks, id))) continue;
          total++;
          if (group.every(r => r.tasks[id])) passed++;
        }
      }
    }
    if (total) summary.push({ k, passed, total, rate: passed / total });
  }
  return summary;
}

function ranking(rows: ResultRow[], seed: Seed, isUnstarted: (row: ResultRow) => boolean): Standing[] {
  return Array.from(groupBy(rows, r => r.armId), ([armId, runs]) => {
    const observed = runs.filter(observedPass);
    const { mean, sd } = summarize(observed.map(r => r.passed / r.total));
    const counts = pooled(runs);
    const passed = counts?.passed ?? 0, total = counts?.total ?? 0, rate = counts?.rate ?? null;
    return { armId, displayName: runs.map(r => r.displayName).sort()[0], trust: lowestTrust(runs.map(r => r.trust)),
      runs: observed.length, passed, total, rate, mean, sd, tokens: observedTotal(runs, 'tokens'),
      uncachedTokens: observedTotal(runs, 'uncachedTokens'), wallClockMs: observedTotal(runs, 'wallClockMs'),
      repeatability: repeatability(observed, seed, isUnstarted) };
  }).sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || (a.armId < b.armId ? -1 : a.armId > b.armId ? 1 : 0));
}

// Trust and setup comparability cover the entire cohort, even for a filtered export.
function collectRows(reports: VerdictReport[]) {
  const runIds = reports.map(r => r.runId);
  const runs = reports.map(resultRows);
  const byReport = new Map(reports.map(r => [r.runId, r]));
  const seeds = new Map(reports.map(r => [r.runId, r.provenance.taskCommits]));
  const seed = (row: ResultRow) => seeds.get(row.runId)?.[row.armId]?.seedCommit ?? null;
  const isUnstarted = (row: ResultRow) => {
    const arm = byReport.get(row.runId)?.arms[row.armId];
    const proof = seeds.get(row.runId)?.[row.armId];
    return !proof?.seedCommit && !proof?.onboardingCommit && !proof?.lastMergedCommit &&
      (arm?.unstarted === true || arm?.exitReason === 'stopped_by_operator');
  };
  const rows = runs.flat();
  if (!rows.length || new Set(runIds).size !== reports.length) throw new Error('Choose distinct reports with comparable task counts.');
  const tracks = groupBy(rows, row => row.trackId);
  const sharedSeeds = new Map([...tracks].map(([trackId, group]) => {
    const known = new Set(group.map(seed).filter((s): s is string => s !== null));
    return [trackId, known.size === 1 ? [...known][0] : null] as const;
  }));
  const effectiveSeed = (row: ResultRow) => seed(row) ?? (isUnstarted(row) ? sharedSeeds.get(row.trackId) ?? null : null);
  const matched = rows.every(row => row.setup === rows[0].setup) &&
    [...tracks.values()].every(group => {
      const anchor = effectiveSeed(group[0]);
      return group.every(row =>
        row.trackVersion === group[0].trackVersion && row.trackDigest === group[0].trackDigest && effectiveSeed(row) === anchor);
    });
  return { runIds, runs, rows, matched, trust: lowestTrust(rows.map(r => r.trust)), seed, isUnstarted, effectiveSeed };
}

export function aggregateRows(reports: VerdictReport[]) {
  const { runIds, rows, matched, trust } = collectRows(reports);
  return { runIds, rows, matched, trust };
}

export function aggregate(reports: VerdictReport[], view?: ResolvedView, index?: ViewIndex, globalLabels?: Map<string, string>): Aggregate {
  const { runIds, runs, rows, matched, trust, seed, isUnstarted, effectiveSeed } = collectRows(reports);
  const standings = ranking(rows, seed, isUnstarted);
  if (!view) {
    const labels = globalLabels ?? columnLabels(standings);
    for (const item of standings) item.displayName = labels.get(item.armId)!;
  }
  const pairs: Aggregate['pairs'] = [], differences: Aggregate['differences'] = [];
  const byRun = runs.map(run => new Map(run.filter(observedPass).map(row => [row.armId, row])));
  // Skip expensive resampling for pairs a projection cannot display. The
  // browser and exports still apply the same orientation and trust rules below.
  // Bootstrap draws must have the same orientation even when other runs change the ranking.
  const selectedArms = view && new Set(view.arms);
  const hasFirstTry = !view || view.metrics.includes('firstTryRate');
  const candidates = standings.filter(r => !selectedArms || (hasFirstTry && selectedArms.has(r.armId)))
    .sort((a, b) => a.armId < b.armId ? -1 : a.armId > b.armId ? 1 : 0);
  const eligible = new Set(candidates.map(c => c.armId));
  const coexisting = new Map<string, Map<string, Pair[]>>();
  const recordPair = (left: string, right: string, a: ResultRow, b: ResultRow) => {
    let peers = coexisting.get(left);
    if (!peers) coexisting.set(left, peers = new Map<string, Pair[]>());
    const values = peers.get(right) ?? [];
    for (const id of shared(a, b)) values.push([a.tasks[id], b.tasks[id]]);
    peers.set(right, values);
  };
  for (const run of byRun) {
    if (view) {
      if (!eligible.has(view.baseline)) continue;
      const base = run.get(view.baseline);
      if (!base) continue;
      for (const [otherId, other] of run) {
        if (otherId === view.baseline || !eligible.has(otherId)) continue;
        if (view.baseline < otherId) recordPair(view.baseline, otherId, base, other);
        else recordPair(otherId, view.baseline, other, base);
      }
      continue;
    }
    const ids = [...run.keys()].filter(id => eligible.has(id)).sort();
    for (let i = 0; i < ids.length; i++) {
      const left = ids[i], a = run.get(left)!;
      for (let j = i + 1; j < ids.length; j++) {
        const right = ids[j];
        recordPair(left, right, a, run.get(right)!);
      }
    }
  }
  for (const { armId: left } of candidates) {
    const peers = coexisting.get(left);
    for (const right of [...peers?.keys() ?? []].sort()) {
      const values = peers!.get(right)!;
      const stats = pairedStats(values);
      if (stats) pairs.push({ left, right, stats });
    }
    if (runIds.length === 2) {
      const a = byRun[0].get(left), b = byRun[1].get(left);
      if (!a || !b || trackLabel(a) !== trackLabel(b) || a.trackDigest !== b.trackDigest || effectiveSeed(a) !== effectiveSeed(b)) continue;
      const reverse = a.runId > b.runId;
      const [first, second] = reverse ? [b, a] : [a, b];
      const keys = shared(first, second);
      const sampled = pairedStats(keys.map(id => [first.tasks[id], second.tasks[id]]));
      const stats = reverse && sampled ? reverseStats(sampled) : sampled;
      if (stats) differences.push({ left: a.runId, right: b.runId, armId: left, stats,
        improvements: keys.filter(id => !a.tasks[id] && b.tasks[id]), regressions: keys.filter(id => a.tasks[id] && !b.tasks[id]) });
    }
  }
  const board: Aggregate = { schemaVersion: 1, runIds, rows, standings,
    pivots: view ? undefined : buildPivots(rows, standings), matched, trust, pairs, differences };
  return view ? comparisonBoard(board, view, index ?? viewIndex(reports)) : board;
}

const percent = (x: number) => (x * 100).toFixed(1) + '%';
export function boardData(board: Aggregate, lang: ReportLocale): PortableData {
  const t = reportCatalog[lang][0];
  const a = board.standings, labels = columnLabels(a), columns = [...labels.values()];
  const rows = [
    { label: t.firstTry, cells: a.map(r => r.rate === null ? '—' : r.passed + ' / ' + r.total + ' (' + percent(r.rate) + ')') },
    { label: t.meanSd, cells: a.map(r => r.mean === null ? '—' : percent(r.mean) + (r.sd === null ? '' : ' ± ' + percent(r.sd))) },
    { label: t.benchmarkUsage, cells: a.map(r => r.tokens ?? '—') },
    { label: t.proofTrust, cells: a.map(r => t[r.trust]) },
    ...trialCounts.filter(k => a.some(r => r.repeatability.some(s => s.k === k))).map(k => ({ label: 'pass^' + k,
      cells: a.map(r => {
        const sample = r.repeatability.find(s => s.k === k);
        return sample ? percent(sample.rate) : '—';
      }) })),
  ];
  const pairTable = board.pairs.map(({ left, right, stats }) => {
    const p = 'p=' + stats.p.toPrecision(3) + (stats.significant ? '' : ' n.s.');
    const detail = p + ' · 95% CI [' + stats.ci.map(percent).join(', ') + ']';
    return { label: pairLabel(labels.get(left)!, labels.get(right)!), cells: [detail] };
  });
  const label = trackColumnLabels(board.rows);
  const details = new Map(board.rows.map(row => [row.runId, label(row)]));
  const detail = board.runIds.map(id => [id, details.get(id)].filter(Boolean).join(' · ')).join(' · ');
  return { title: t.boardTitle, detail, trust: t[board.trust] + ' · ' + (board.matched ? t.matchedSetup : t.mixedSetup),
    tables: [{ heading: t.summary, columns, rows }, ...(pairTable.length ? [{ heading: t.pairedTests, paired: true, columns: [t.pairedTests], rows: pairTable, identified: true }] : [])] };
}
function csvCell(value: unknown) {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ');
  const formula = typeof value !== 'number' && /^[\t ]*[=+@-]/.test(text);
  return '"' + (formula ? "'" : '') + text.replaceAll('"', '""') + '"';
}

export function encodeRows(rows: Record<string, unknown>[], format: 'csv' | 'jsonl') {
  if (format === 'jsonl') return rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  const columns = Object.keys(rows[0]);
  const lines = rows.map(row => columns.map(key => csvCell(row[key])).join(','));
  return [columns.join(','), ...lines].join('\r\n') + '\r\n';
}

export function exportTable(board: Pick<Aggregate, 'rows' | 'matched' | 'trust'>, format: 'csv' | 'jsonl') {
  const rows = board.rows.map(({ tasks, setup, ...r }) => ({ ...r, matchedSetup: board.matched, lowestTrust: board.trust,
    taskCount: r.passed === null ? null : Object.keys(tasks).length, firstTryRate: r.passed === null ? null : r.passed / r.total, setup }));
  return encodeRows(rows, format);
}
