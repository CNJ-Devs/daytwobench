import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { agentCommand } from '../src/agent-cli.js';
import { publicationFiles, fileSummary } from '../src/grader/publication.js';
import { graphSeries } from '../src/grader/publication-figures.js';
import { aggregate } from '../src/grader/aggregate.js';
import { encodeArchive, encodeFigures, readArchive } from '../src/core/evidence-archive.js';
import { hashBuffer, hashDir } from '../src/core/hash.js';
import { OperatorNotes } from '../src/core/operator-notes.js';
import type { VerdictReport } from '../src/core/types.js';
import { reportIdentity, ScriptedCodex, makeTrack, runInput } from './bench-fixture.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-figures-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const out = (f: string) => path.join(root, f);

function sample(runId: string, trackId: string, model: string, profileId: string) {
  const identity = reportIdentity(trackId, '4'.repeat(64));
  const usage = { inputTokens: 920, cachedInputTokens: 480, uncachedInputTokens: 440,
    outputTokens: 80, reasoningOutputTokens: 0, totalTokens: 1000 };
  return { ...identity, schemaVersion: 1, metricsCatalog: [], runId, trackId, trackTitle: 'Example ' + trackId, model, profileId,
    audit: { status: 'PASS' },
    arms: Object.fromEntries(['first', 'second'].map((id, i) => {
      const passed = i ? 0 : 4;
      return [id, { armId: id, displayName: i ? 'B%_ & </script><script>never()</script>' : 'A',
        oracle: { exchanges: [{ question: 'PRIVATE TEXT', answer: 'PRIVATE RESPONSE' }] },
        cost: { benchmarkUsage: usage, grandTotalUsage: usage, wallClockMs: 100 }, horizonSurvived: i ? 2 : 4,
        evolution: { marginalMaintenanceTax: { tokenMultiplier: 1 + i, timeMultiplier: 1.25 + i, blastRadius: 2.5 },
          selfReworkChurn: { ratio: .3 }, regressionCausality: [] },
        delivery: { firstTryPassed: passed, totalTasks: 4, taskResults: Object.fromEntries([1, 2, 3, 4].map(n =>
          ['task-0' + n, { status: n > 2 && i ? 'not_reached' : 'passed', passed: !i, assertions: [] }])) } }];
    })) } as unknown as VerdictReport;
}
const series = () => [sample('one', 'set-a', 'model-a', 'p1'), sample('two', 'set-b', 'model-b', 'p2')];

it('produces deterministic vector figures, booktabs with paired statistics, pivot slices and verifiable input receipts', () => {
  const reports = series(), board = aggregate(reports), files = publicationFiles(reports, 'assets');
  const graph = graphSeries(reports, board);
  expect(graph[1].survival.map(p => p.rate)).toEqual([1, 1, 1, 0, 0]);
  expect(graph[1]).toMatchObject({ token: 2, time: 2.25, churn: .3, radius: 2.5 });
  expect(graph[0].points[0]).toMatchObject({ x: 130, y: 1 });
  expect(fileSummary(files)).toEqual(fileSummary(publicationFiles(reports, 'assets')));
  for (const name of ['horizon-survival', 'maintenance-tax', 'pareto']) {
    const bytes = files.get(name + '.svg')!;
    expect(bytes.toString()).toMatch(/^<svg .*viewBox=/);
    expect(bytes.toString()).not.toMatch(/\b(?:NaN|Infinity)\b|<image|<script|<foreignObject|javascript:|PRIVATE TEXT/i);
    execFileSync('python3', ['-B', '-c', 'import sys,xml.etree.ElementTree as xml;xml.fromstring(sys.stdin.buffer.read())'], { input: bytes });
  }
  const table = files.get('leaderboard.tex')!.toString();
  expect(table).toContain('\\toprule');
  expect(table).toContain('\\textbf{100.0\\%}');
  expect(table).toContain('B\\%\\_ \\&');
  const pairs = files.get('paired-tests.tex')!.toString();
  expect(pairs).toContain('0.0078$^{**}$');
  expect(pairs).toContain('95\\% CI');
  expect(pairs).toContain('[-100.0\\%, -100.0\\%]');
  for (const axis of ['track', 'model', 'profile', 'harness']) expect(files.get('workflow-by-' + axis + '.tex')!.toString()).toContain('\\bottomrule');
  const manifest = JSON.parse(files.get('repro-manifest.json')!.toString());
  expect(manifest.sources).toHaveLength(2);
  expect(manifest.sources[0]).toMatchObject({ trackId: 'set-a', trackVersion: '0.1.0', trackDigest: '4'.repeat(64) });
  expect(files.get('workflow-by-track.tex')!.toString()).toContain('set-a@0.1.0');
  expect(manifest.pivots.model.columns).toEqual(['model-a', 'model-b']);
  expect(manifest.pivots.harness.columns).toEqual(['codex-cli']);
  expect(manifest.files.length).toBe(files.size - 1);
  for (const info of manifest.files) expect(hashBuffer(files.get(info.file)!)).toBe(info.sha256);
  expect(JSON.stringify(manifest)).not.toContain('PRIVATE');
  const packed = encodeFigures(files);
  expect(encodeFigures(files).equals(packed)).toBe(true);
  expect(gunzipSync(packed).toString()).toContain('repro-manifest.json');
  fs.writeFileSync(out('assets.tar.gz'), packed);
  expect(() => readArchive(out('assets.tar.gz'))).toThrow();
  expect(() => encodeArchive(files)).toThrow();
  expect(() => encodeFigures(new Map([['../escape.svg', Buffer.from('')]]))).toThrow();
});

it('keeps exported data inert, contains no external requests or personal annotations and handles unavailable observations', () => {
  const reports = series(), partial = reports[1];
  partial.provenance.trust = 'custom_or_modified';
  for (const a of Object.values(partial.arms)) {
    delete a.evolution;
    delete a.horizonSurvived;
  }
  const files = publicationFiles(reports, 'site'), html = files.get('index.html')!.toString();
  expect(files.size).toBe(1);
  expect(html).not.toMatch(/<script>never|PRIVATE|<select|<script src|<link |<iframe|fetch\(|XMLHttpRequest/i);
  expect(html).toContain("connect-src 'none'");
  const client = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  expect(html).toContain("script-src 'sha256-" + createHash('sha256').update(client).digest('base64') + "'");
  expect(html).not.toContain("script-src 'unsafe-inline'");
  expect(html).toContain('img-src data:');
  for (const mode of ['light', 'dark']) {
    const mark = fs.readFileSync('web/public/daytwobench-mark-' + mode + '.svg');
    expect(html).toContain('data:image/svg+xml;base64,' + mark.toString('base64'));
  }
  expect(html).toContain("./daytwobench verify-bundle ./one.tar.gz --regrade --tracks-dir ./tracks --sandbox seatbelt");
  expect(html).toContain('custom_or_modified');
  const json = JSON.parse(html.match(/id="observations">([^\n]*)<\/script>/)![1]);
  expect(Object.keys(json.labels)).toEqual(['en', 'ja', 'ko', 'es', 'de', 'zh-CN']);
  expect(json.groups.map((g: any) => g.id)).toEqual([null, 'set-a@0.1.0', 'set-b@0.1.0']);
  expect(json.runs[0]).toMatchObject({ trackId: 'set-a', trackVersion: '0.1.0', trackDigest: '4'.repeat(64) });
  expect(json.runs[1].arms[1].tasks.at(-1).state).toBe('notReachedLabel');
  expect(json.groups[2].series[0].token).toBeNull();
  expect(json.groups[2].series[0].survival).toEqual([]);
  expect(fileSummary(files)).toEqual(fileSummary(publicationFiles(reports, 'site')));
  expect(() => publicationFiles([{ ...partial, runId: 'evil;echo bad' }], 'site')).toThrow();
  const unsafe = { ...partial, isolationMode: 'seatbelt; echo bad' } as unknown as VerdictReport;
  expect(() => publicationFiles([unsafe], 'site')).toThrow(/isolation mode/);
});

it('selects by IDs and private tags via CLI, exports the same bytes twice, and rejects nonempty or linked destinations', async () => {
  makeTrack(root, 2);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  new OperatorNotes(studio.store.runDir(run.runId)).meta({ name: 'Local title', tags: ['pool'], notes: 'PRIVATE TEXT' });
  const before = hashDir(studio.store.runDir(run.runId));
  const call = (...args: string[]) => agentCommand(args, process.stdin, root);
  for (const format of ['site', 'assets']) {
    const cmd = 'export-' + format, dir = out(format);
    const a = await call(cmd, '--runs', run.runId, '--out', dir);
    const b = await call(cmd, '--tag', 'pool', '--out', dir + '-tag');
    expect(a).toEqual(b);
    expect(a).toMatchObject({ status: 'EXPORTED', runIds: [run.runId] });
    expect(hashDir(dir)).toBe(hashDir(dir + '-tag'));
    for (const name of fs.readdirSync(dir)) expect(fs.readFileSync(path.join(dir, name), 'utf8')).not.toMatch(/PRIVATE TEXT|Local title/);
    await expect(call(cmd, '--runs', run.runId, '--out', dir)).rejects.toThrow(/empty/);
    fs.symlinkSync(dir, dir + '-link');
    await expect(call(cmd, '--runs', run.runId, '--out', dir + '-link')).rejects.toThrow();
    await expect(call(cmd, '--runs', run.runId)).rejects.toThrow();
    await expect(call(cmd, '--tag', 'pool', '--out', out('.codex/bad'))).rejects.toThrow(/dedicated/);
  }
  expect(hashDir(studio.store.runDir(run.runId))).toBe(before);
}, 20000);

it('requires matching observed runs and distinct values in every default LaTeX column', () => {
  const a = sample('one', 'ledger', 'm', 'p'), b = sample('two', 'ledger', 'm', 'p');
  delete b.arms.second;
  const tables = ['leaderboard', ...['track', 'model', 'profile', 'harness'].map(k => 'workflow-by-' + k)];
  const unequal = publicationFiles([a, b], 'assets');
  for (const name of tables) expect.soft(unequal.get(name + '.tex')!.toString()).not.toContain('\\textbf');
  const equal = publicationFiles([a], 'assets');
  for (const name of tables) expect(equal.get(name + '.tex')!.toString().match(/\\textbf/g)).toHaveLength(1);
  b.disabledMetrics = ['firstTryRate'];
  expect(publicationFiles([a, b], 'assets').get('leaderboard.tex')!.toString().match(/\\textbf/g)).toHaveLength(1);
  delete a.arms.first;
  b.disabledMetrics = [];
  for (const name of tables) expect(publicationFiles([a, b], 'assets').get(name + '.tex')!.toString()).not.toContain('\\textbf');
});

it('distinguishes the ninth workflow marker and line on repeated colors', async () => {
  const { figure } = await import('../src/grader/publication-figures.js');
  const current = sample('one', 'ledger', 'agent', 'profile');
  const series = graphSeries([current], aggregate([current]));
  const svg = figure('horizon-survival', Array.from({ length: 9 }, (_, i) =>
    ({ ...series[0], armId: 'id' + i, displayName: 'Group ' + i })));
  const markers = Array.from(svg.matchAll(/<title>id\d<\/title>(.*?)<\/g>/g), m => m[1]);
  const lines = Array.from(svg.matchAll(/stroke-dasharray="([^"]+)"/g), m => m[1]).slice(-9);
  expect(markers).toHaveLength(9);
  expect.soft(markers[8]).not.toBe(markers[0]);
  expect(lines[8]).not.toBe(lines[0]);
});

it('distinguishes the forty-first series in lines and markers', async () => {
  const { figure } = await import('../src/grader/publication-figures.js');
  const reports = series(), item = graphSeries(reports, aggregate(reports))[0];
  const svg = figure('horizon-survival', Array.from({ length: 41 }, (_, i) => ({ ...item, armId: 'id' + i })));
  const markers = Array.from(svg.matchAll(/<title>id\d+<\/title>(.*?)<\/g>/g), m => m[1]);
  const lines = Array.from(svg.matchAll(/stroke-dasharray="([^"]+)"/g), m => m[1]).slice(-41);
  expect(markers).toHaveLength(41);
  expect.soft(markers[40]).not.toBe(markers[0]);
  expect(lines[40]).not.toBe(lines[0]);
});

it('keeps adjacent tax bars separated beyond seventy-four workflows', async () => {
  const { figure } = await import('../src/grader/publication-figures.js');
  const reports = series(), item = graphSeries(reports, aggregate(reports))[0];
  const svg = figure('maintenance-tax', Array.from({ length: 100 }, () => item));
  const bars = Array.from(svg.matchAll(/<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)" height="[\d.]+" rx=/g),
    m => ({ x: Number(m[1]), width: Number(m[2]) }));
  expect(bars).toHaveLength(200);
  expect(bars.every((b, i) => b.width > 0 && (!i || bars[i - 1].x + bars[i - 1].width < b.x))).toBe(true);
});

it('assembles a site table with 159600 rows without a variadic DOM call', () => {
  const source = fs.readFileSync('src/grader/site-client.mjs', 'utf8');
  let count = 0;
  const dom = { createElement: (tag: string) => ({
    setAttribute() {}, append(...items: unknown[]) { if (tag === 'tbody') count += items.length; },
  }) };
  const table = new Function('document', source.slice(source.indexOf('function el('), source.indexOf('function trust(')) +
    'return table;')(dom);
  table('pairs', ['id'], Array.from({ length: 159600 }, (_, i) => [String(i)]));
  expect(count).toBe(159600);
});

it('plots the full Pareto observation budget without spreading arguments', async () => {
  const { figure } = await import('../src/grader/publication-figures.js');
  const series = Array.from({ length: 512 }, (_, i) => ({
    armId: 'a' + i, displayName: 'Name ' + i, survival: [], token: null, time: null, churn: null, radius: null,
    points: Array.from({ length: 256 }, (_, j) => ({ id: 'sample-' + j, x: i + j + 1, y: 0.5 })),
  }));
  expect(figure('pareto', series)).toContain('sample-255');
});

it('assigns distinct point and legend markers across 121 and 512 Pareto series', async () => {
  const { figure } = await import('../src/grader/publication-figures.js');
  const series = Array.from({ length: 512 }, (_, i) => ({
    armId: 'a' + i, displayName: 'Arm ' + i, survival: [], token: null, time: null, churn: null, radius: null,
    points: [{ id: 'p' + i, x: i + 1, y: 0.5 }],
  }));
  const svg = figure('pareto', series);
  const markers = Array.from(svg.matchAll(/<g transform="translate\([^)]+\)" ([^>]+)><title>([^<]+)<\/title>([\s\S]*?)<\/g>/g),
    m => ({ attrs: m[1], title: m[2], body: m[3] }));
  const legend = markers.filter(m => /^a\d+$/.test(m.title));
  expect(legend).toHaveLength(512);
  expect(new Set(legend.map(m => m.attrs + '|' + m.body)).size).toBe(512);
});

it('handles the full 131072 observation/arm budget without variadic Math.max/min stack overflow', async () => {
  const { lowestTrust } = await import('../src/core/provenance-model.js');
  const { metricFigure } = await import('../src/grader/view-figures.js');
  const n = 256 * 512;
  const trusts = Array.from({ length: n }, () => 'official_unmodified' as const);
  expect(lowestTrust(trusts)).toBe('official_unmodified');

  const arms = Array.from({ length: n }, (_, i) => ({
    armId: 'a' + i, displayName: 'Arm ' + i, metrics: { firstTryRate: i / n }, deltas: {},
  }));
  const viewOutput = {
    schemaVersion: 1, title: 'Scale', matched: true, trust: 'official_unmodified',
    view: { baseline: 'a0', arms: arms.map(a => a.armId), metrics: ['firstTryRate'], totalArms: n, totalMetrics: 1 },
    metricsCatalog: [{ id: 'firstTryRate', tier: 'primary', direction: 'higher_better', labelKey: 'metric.firstTryRate', unit: 'ratio', format: 'percent' }],
    arms, sources: [{ runId: 'r1' }], pairs: [],
  } as unknown as Parameters<typeof metricFigure>[0];
  expect(metricFigure(viewOutput, viewOutput.metricsCatalog[0])).toContain('<svg');

  const source = fs.readFileSync('src/grader/site-client.mjs', 'utf8');
  expect(source).not.toMatch(/Math\.(?:max|min)\s*\(\s*\.\.\./);
  const pubSource = fs.readFileSync('src/grader/publication.ts', 'utf8');
  expect(pubSource).not.toMatch(/Math\.(?:max|min)\s*\(\s*\.\.\./);
});

it('avoids quadratic includes scans and variadic push overflows across 131072 arms in viewIndex, viewLabels and selectedSeries', async () => {
  const { viewIndex, viewLabels } = await import('../src/grader/view-model.js');
  const { selectedSeries } = await import('../src/grader/view-figures.js');
  const n = 256 * 512;
  const sampleArm = {
    armId: 'a0', displayName: 'Arm 0', paradigm: 'direct',
    onboarding: { status: 'passed', usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }, elapsedMs: 0, turns: 0, oracleTurns: 0, oracleUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }, binIntegrityBefore: [], binIntegrityAfter: [], trackedFilesAdded: 0, trackedFilesDeleted: 0, activeMdDelta: 0, metaOrSpecMdDelta: 0, skillMdDelta: 0 },
    forge: { valid: true, issueCount: 0, openIssueCount: 0, prCount: 0, mergedPrs: 0, evaluatedCommits: 0, refs: { passed: 0, total: 0, rate: 1 }, evidence: { passed: 0, total: 0, rate: 1 }, autoClosed: { passed: 0, total: 0, rate: 1 }, problems: [] },
    delivery: { firstTryPassed: 1, totalTasks: 1, assertionsPassed: 1, assertionsTotal: 1, regressionFailures: 0, regressionTotal: 0, taskResults: {} },
    rework: { roundsExecuted: 0, tasksFixed: 0, rounds: [] },
    faultDetection: { caught: 0, total: 0, results: [] },
    cleanup: { passed: true, findings: [] },
    driftAndBloat: { trackedFilesTotal: 0, trackedFilesDelta: 0, activeMdLines: 0, specOrArchiveMdLines: 0, skillMdLines: 0, bareTodos: [], linkedTodos: [], reviewNotes: [], remainingSeededDriftHits: [], retiredTokenHits: [], activeTokenMissing: [], commitTrailerCompliance: { compliant: 0, total: 0 }, issueStoreValid: true, prStoreValid: true, issueCount: 0, openIssueCount: 0 },
    handoffQa: { passed: 0, total: 0, citationValidityRate: null, scores: [] },
    oracle: { totalQuestions: 0, uniqueQuestions: 0, escalations: 0, exchanges: [] },
    cost: { wallClockMs: 1, stage2Usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }, onboardingUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }, reworkUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }, oracleUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }, routerUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }, benchmarkUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }, grandTotalUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 }, cacheHitRate: null },
    metrics: { firstTryRate: 1 },
  };
  const armsMap: Record<string, typeof sampleArm> = {};
  const armIds: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = 'a' + i;
    armIds.push(id);
    armsMap[id] = { ...sampleArm, armId: id, displayName: 'Arm ' + i };
  }
  const idx = viewIndex([{
    runId: 'big-run', disabledMetrics: [], arms: armsMap,
    metricsCatalog: [{ id: 'firstTryRate', tier: 'primary', direction: 'higher_better', labelKey: 'metric.firstTryRate', unit: 'ratio', format: 'percent' }],
  } as unknown as Parameters<typeof viewIndex>[0][number]]);
  expect(idx.rows).toHaveLength(n);

  const view = { arms: armIds, metrics: ['firstTryRate'], baseline: 'a0', totalArms: n, totalMetrics: 1 };
  const armIncludes = vi.spyOn(view.arms, 'includes');
  const labels = viewLabels(idx, view);
  expect(labels.size).toBe(n);
  expect(armIncludes).not.toHaveBeenCalled();

  const smallView = { arms: armIds.slice(0, 50), metrics: ['firstTryRate', 'tokenMultiplier'], baseline: 'a0', totalArms: 50, totalMetrics: 2 };
  const metricIncludes = vi.spyOn(smallView.metrics, 'includes');
  const plotSeries = armIds.slice(0, 50).map(id => ({ armId: id, displayName: id, survival: [], token: 1, time: 1, radius: 1, churn: 0.1, points: [] }));
  selectedSeries(plotSeries, smallView);
  expect(metricIncludes.mock.calls.length).toBeLessThanOrEqual(4);

  // aggregate() and publicationFiles() must use Set for view.arms
  // and compute metricNames() once outside the per-metric figure loop.
  const reports = series();
  const aggView = { arms: ['first', 'second'], metrics: ['firstTryRate'], baseline: 'first', totalArms: 2, totalMetrics: 1 };
  const aggArmIncludes = vi.spyOn(aggView.arms, 'includes');
  const aggMetricIncludes = vi.spyOn(aggView.metrics, 'includes');
  const board = aggregate(reports, aggView);
  expect(aggArmIncludes).not.toHaveBeenCalled();
  expect(aggMetricIncludes.mock.calls.length).toBeLessThanOrEqual(2);

  const catalog = Array.from({ length: 25 }, (_, i) => ({
    id: 'm' + i, tier: 'diagnostic' as const, direction: 'neutral' as const,
    labelKey: 'Metric ' + i, unit: 'count', format: 'integer' as const,
  }));
  const selView = { arms: ['first', 'second'], metrics: catalog.map(m => m.id), baseline: 'first', totalArms: 2, totalMetrics: 25 };
  const selection = {
    schemaVersion: 1, title: 'View', matched: true, trust: 'official_unmodified',
    view: selView, metricsCatalog: catalog,
    arms: [
      { armId: 'first', displayName: 'A', metrics: Object.fromEntries(catalog.map(m => [m.id, 1])), deltas: {} },
      { armId: 'second', displayName: 'B', metrics: Object.fromEntries(catalog.map(m => [m.id, 2])), deltas: {} },
    ],
    sources: reports.map(r => ({ runId: r.runId, trackId: r.trackId, trackTitle: r.trackTitle, trackVersion: r.trackVersion, model: r.model, profileId: r.profileId, trust: 'official_unmodified' })),
    pairs: [],
  } as unknown as Parameters<typeof publicationFiles>[3];
  const pubArmIncludes = vi.spyOn(selection!.view.arms, 'includes');
  const catalogMap = vi.spyOn(selection!.metricsCatalog, 'map');
  const pubFiles = publicationFiles(reports, 'assets', board, selection);
  expect(pubFiles.has('metric-m24.svg')).toBe(true);
  expect(pubArmIncludes).not.toHaveBeenCalled();
  expect(catalogMap.mock.calls.length).toBeLessThan(10);
});

it('omits the empty Show chart data details disclosure in site-client.mjs when no chart tables have rows', () => {
  const source = fs.readFileSync('src/grader/site-client.mjs', 'utf8');
  type Node = { tag: string; children: Node[]; textContent: string; childElementCount: number;
    setAttribute: () => void; append: (...items: Node[]) => void; querySelectorAll: () => Node[];
    cloneNode: () => Node; content?: { firstElementChild: Node } };
  const make = (tag: string): Node => {
    const node: Node = {
      tag, children: [], textContent: '',
      get childElementCount() { return this.children.length; },
      setAttribute() {},
      append(...items) { this.children.push(...items.filter(Boolean)); },
      querySelectorAll() { return []; },
      cloneNode() { return make('svg'); },
    };
    return node;
  };
  const plotTpl = make('template');
  plotTpl.content = { firstElementChild: make('svg') };
  const dom = {
    createElement: (tag: string) => make(tag),
    createDocumentFragment: () => make('fragment'),
    getElementById: (id: string) => id === 'plot-0-1' ? plotTpl : null,
  };
  const fn = new Function('document', 'byId', 'data', 'group', 'tr', 'fmt', 'pct', 'ratio',
    source.slice(source.indexOf('function el('), source.indexOf('function trust(')) + '\n' +
    source.slice(source.indexOf('function plots('), source.indexOf('function verification(')) +
    '\nreturn plots;');
  const plots = fn(dom, dom.getElementById, { selection: { metrics: ['firstTryRate', 'uncachedTokens'] } }, 0, (k: string) => k, String, String, String);
  const section = plots({ series: [{ displayName: 'Arm', survival: [], token: null, time: null, radius: null, churn: null, points: [] }] });
  expect(section.children.some((c: Node) => c.tag === 'details')).toBe(false);

  // Unfiltered export with all-null evolution observations must also omit the empty details disclosure.
  const unfilteredPlots = fn(dom, dom.getElementById, {}, 0, (k: string) => k, String, String, String);
  const emptyUnfiltered = unfilteredPlots({ series: [{ displayName: 'Arm', survival: [], token: null, time: null, radius: null, churn: null, points: [] }] });
  expect(emptyUnfiltered.children.some((c: Node) => c.tag === 'details')).toBe(false);

  // When plot-0-1 (maintenance-tax) is omitted, do not append a maintenance tax table even if blastRadius is non-null.
  const horizonOnlyDom = {
    ...dom,
    getElementById: (id: string) => id === 'plot-0-0' ? plotTpl : null,
  };
  const filteredMetrics = ['horizonSurvived', 'blastRadius'];
  const metricIncludes = vi.spyOn(filteredMetrics, 'includes');
  const horizonPlots = fn(horizonOnlyDom, horizonOnlyDom.getElementById,
    { selection: { metrics: filteredMetrics } }, 0, (k: string) => k, String, String, String);
  const horizonSection = horizonPlots({ series: [
    { displayName: 'A', survival: [{ rate: 1 }, { rate: 1 }], token: null, time: null, radius: 2.5, churn: null, points: [] },
    { displayName: 'B', survival: [{ rate: 1 }, { rate: 0.5 }], token: null, time: null, radius: 1.5, churn: null, points: [] },
  ] });
  const detailsNode = horizonSection.children.find((c: Node) => c.tag === 'details');
  expect(detailsNode).toBeDefined();
  expect(detailsNode!.children).toHaveLength(2); // summary + horizon table only
  expect(metricIncludes).not.toHaveBeenCalled();
});

it('avoids sparse metric scans in selectedRows/summarizeView, baseline pair explosion in aggregate, and inner includes scans in publication-site', async () => {
  const { selectedRows, summarizeView } = await import('../src/grader/view-model.js');
  const armCount = 400;
  const metricCount = 2000;
  const metricIds = Array.from({ length: metricCount }, (_, i) => 'm' + i);
  const catalog = metricIds.map(id => ({
    id, tier: 'diagnostic' as const, direction: 'neutral' as const,
    labelKey: id, unit: 'count', format: 'integer' as const,
  }));
  const arms = Array.from({ length: armCount }, (_, i) => ({ id: 'a' + i, displayName: 'Arm ' + i }));
  const rows = arms.map((a, i) => ({
    runId: 'r' + (i % 10), armId: a.id, displayName: a.displayName,
    metrics: { ['m' + (i % metricCount)]: i + 1 }, passed: 1, scheduled: 1,
  }));
  const index = { arms, metrics: catalog, rows };
  const view = { arms: arms.map(a => a.id), metrics: metricIds, baseline: 'a0', totalArms: armCount, totalMetrics: metricCount };
  const mapSpy = vi.spyOn(view.metrics, 'map');
  const projected = selectedRows(index, view);
  expect(projected).toHaveLength(armCount);
  expect(projected[5].metrics).toEqual({ m5: 6 });
  expect(mapSpy).not.toHaveBeenCalled();

  const filterSpy = vi.spyOn(Array.prototype, 'filter');
  const summaries = summarizeView(index, view);
  expect(summaries).toHaveLength(armCount);
  expect(summaries[5].metrics).toEqual({ m5: 6 });
  expect(filterSpy.mock.calls.length).toBeLessThan(armCount * 4);
  filterSpy.mockRestore();

  // aggregate(reports, view) should compare only against view.baseline without O(A^2) slice calls.
  const reports = series();
  const baseRun = reports[0];
  const baseArm = baseRun.arms.first;
  const manyArms: VerdictReport['arms'] = {};
  const manyIds: string[] = [];
  for (let i = 0; i < 600; i++) {
    const id = 'arm-' + String(i).padStart(4, '0');
    manyIds.push(id);
    manyArms[id] = { ...baseArm, armId: id, displayName: id };
  }
  const bigRun = { ...baseRun, runId: 'big-1', arms: manyArms } as VerdictReport;
  const aggView = { arms: manyIds, metrics: ['firstTryRate'], baseline: manyIds[0], totalArms: manyIds.length, totalMetrics: 1 };
  const sliceSpy = vi.spyOn(Array.prototype, 'slice');
  const bigBoard = aggregate([bigRun], aggView);
  expect(bigBoard.pairs).toHaveLength(manyIds.length - 1);
  expect(sliceSpy.mock.calls.length).toBeLessThan(100);
  sliceSpy.mockRestore();

  // publication-site.ts must not call selection.view.metrics.includes or disabledMetrics.includes inside row/task loops.
  const siteReports = series();
  const disabled = ['nonexistentMetric'];
  siteReports[0].disabledMetrics = disabled;
  const selMetrics = ['firstTryRate', 'uncachedTokens', 'assertionPassRate', 'regressionFailures', 'reworkFixes', 'reworkRounds', 'selfReworkChurn', 'regressionBisectCulprits'];
  const sel = {
    schemaVersion: 1, title: 'Site', matched: true, trust: 'official_unmodified',
    view: { arms: ['first', 'second'], metrics: selMetrics, baseline: 'first', totalArms: 2, totalMetrics: selMetrics.length },
    metricsCatalog: [],
    arms: [
      { armId: 'first', displayName: 'A', metrics: { firstTryRate: 1 }, deltas: {} },
      { armId: 'second', displayName: 'B', metrics: { firstTryRate: 0 }, deltas: {} },
    ],
    sources: siteReports.map(r => ({ runId: r.runId, trackId: r.trackId, trackTitle: r.trackTitle, trackVersion: r.trackVersion, model: r.model, profileId: r.profileId, trust: 'official_unmodified' })),
    pairs: [],
  } as unknown as Parameters<typeof publicationFiles>[3];
  const siteBoard = aggregate(siteReports, sel!.view);
  const selMetricIncludes = vi.spyOn(sel!.view.metrics, 'includes');
  const disabledIncludes = vi.spyOn(disabled, 'includes');
  const siteFiles = publicationFiles(siteReports, 'site', siteBoard, sel);
  expect(siteFiles.has('index.html')).toBe(true);
  // Allow only top-level O(groups) showPlot/comparisonBoard calls, never per-row/per-task scans.
  expect(disabledIncludes.mock.calls.length).toBeLessThanOrEqual(2);
  expect(selMetricIncludes.mock.calls.length).toBeLessThanOrEqual(30);
});
