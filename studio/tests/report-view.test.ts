import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { studioIdentity } from '../src/core/studio-service.js';
import { gunzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { createStudioServer } from '../src/server/index.js';
import { agentCommand } from '../src/agent-cli.js';
import { readVerdict } from '../src/core/bundle.js';
import { hashDir } from '../src/core/hash.js';
import { encodeFigures } from '../src/core/evidence-archive.js';
import type { VerdictReport } from '../src/core/types.js';
import { standardMetrics, type MetricDescriptor } from '../src/grader/metric-model.js';
import { aggregate, exportTable } from '../src/grader/aggregate.js';
import { comparisonBoard, evidenceQuery, explicitView, queryView, resolveView, viewIndex, viewParams, ViewError } from '../src/grader/view-model.js';
import { viewMarkdown, reportView, viewData, exportView } from '../src/grader/view-output.js';
import { reportCatalog, reportLocales } from '../src/grader/report.js';
import { publicationFiles, fileSummary } from '../src/grader/publication.js';
import { reportIdentity, makeTrack, runInput, ScriptedCodex } from './bench-fixture.js';
import { installFixtures } from './fixture-workflows.js';

const custom: MetricDescriptor = { id: 'example.v1', tier: 'diagnostic', direction: 'neutral', unit: 'calls', format: 'integer', labelKey: 'example.reads' };
const ids = ['firstTryRate', 'totalTokens', 'filesRead', 'bareTodos', 'assertionPassRate', 'cleanupPassed'];
function sample(runId = 'source', results: Record<string, string> = { 'agent-default': '1001', 'alpha': '1111', 'hidden-arm': '0010' }) {
  const identity = reportIdentity('ledger');
  return {
    ...identity, schemaVersion: 1, runId, trackId: 'ledger', trackTitle: 'Ledger', verdictSha256: 'a'.repeat(64), model: 'fixture', profileId: 'review',
    provenance: { ...identity.provenance, workflows: Object.keys(results).map(id => ({ id, sha256: 'c'.repeat(64) })) },
    audit: { status: 'PASS' }, metricsCatalog: [...standardMetrics.filter(d => ids.includes(d.id)), custom],
    arms: Object.fromEntries(Object.entries(results).map(([id, steps], i) => {
      const passed = [...steps].filter(x => x === '1').length, total = steps.length;
      const usage = { inputTokens: 750 + i * 275, cachedInputTokens: 250 + i * 275, uncachedInputTokens: 500,
        outputTokens: 250, reasoningOutputTokens: 0, totalTokens: 1000 + i * 275 };
      return [id, { armId: id, displayName: id === 'agent-default' ? 'Agent Default' : id === 'hidden-arm' ? 'Undisclosed Group' : 'Alpha',
        metrics: { firstTryRate: passed / total, totalTokens: 1000 + i * 275, filesRead: i, assertionPassRate: .375,
          bareTodos: 2 + i, cleanupPassed: 1, ...(i === 0 ? {} : { 'example.v1': i - 1 }) },
        delivery: { totalTasks: total, firstTryPassed: passed, assertionsPassed: 3, assertionsTotal: 8, regressionTotal: 0,
          taskResults: Object.fromEntries([...steps].map((v, j) => ['t' + j, { passed: v === '1', status: v === '1' ? 'passed' : 'not_reached' }])) },
        cost: { benchmarkUsage: usage, grandTotalUsage: usage, wallClockMs: 500 },
        faultDetection: { caught: 0, total: 0 }, oracle: { totalQuestions: 0, exchanges: [{ question: 'private-question' }] },
        handoffQa: { passed: 0, total: 0 }, rework: { roundsExecuted: 0, tasksFixed: 0 }, cleanup: { passed: true },
        driftAndBloat: { bareTodos: ['x'] }, horizonSurvived: passed, forensics: { networkAttempts: 87 } }];
    })),
  } as unknown as VerdictReport;
}

function publishedObservations(reports: VerdictReport[]) {
  const { data, board } = reportView(reports, { metrics: 'firstTryRate,uncachedTokens,horizonSurvived' });
  const site = publicationFiles(reports, 'site', board, data).get('index.html')!.toString();
  return { data, board, payload: JSON.parse(site.match(/id="observations">([^\n]*)<\/script>/)![1]) };
}

it('excludes disabled runs from pooled, paired and published measurements', () => {
  const a = sample('one', { 'agent-default': '1', alpha: '0' });
  const b = sample('two', { 'agent-default': '0', alpha: '1' });
  b.disabledMetrics = ['firstTryRate', 'uncachedTokens', 'horizonSurvived'];
  const { data, board, payload } = publishedObservations([a, b]);
  expect(data.arms[0].metrics.firstTryRate).toBe(1);
  expect.soft(data.firstPass!.find(r => r.armId === 'agent-default')).toMatchObject({ passed: 1, total: 1, rate: 1 });
  expect.soft(board.pivots!.trackId.rows.find(r => r.armId === 'agent-default')!.cells[0])
    .toMatchObject({ runs: 1, passed: 1, total: 1, rate: 1, uncachedTokens: 750 });
  expect.soft(data.pairs![0].stats).toMatchObject({ n: 1, regressed: 1 });
  expect.soft(board.differences).toEqual([]);
  const series = payload.groups[0].series.find((s: { armId: string }) => s.armId === 'agent-default');
  expect.soft(series.points).toEqual([{ id: 'one', x: 750, y: 1 }]);
  expect.soft(series.survival[1].rate).toBe(1);
  expect.soft(payload.runs[1].tasks).toEqual([]);
  expect.soft(payload.runs[1].arms[0].passed).toBeUndefined();
  expect(payload.runs[1].arms[0].tokens).toBeUndefined();
});

it('keeps independently enabled cost observations when an arm has no first-pass samples', () => {
  const a = sample('one', { 'agent-default': '1' });
  const b = sample('two', { alpha: '0' });
  b.disabledMetrics = ['firstTryRate', 'totalTokens', 'wallClockMs'];
  const { data, board, payload } = publishedObservations([a, b]);
  expect(data.firstPass!.map(s => s.armId)).toEqual(['agent-default']);
  expect(board.standings.find(s => s.armId === 'alpha')).toMatchObject({
    rate: null, mean: null, sd: null, tokens: null, wallClockMs: null, uncachedTokens: 750, repeatability: [],
  });
  expect(board.pivots!.trackId.rows.find(s => s.armId === 'alpha')!.cells).toEqual([null]);
  expect(payload.runs[1].arms[0].tokens).toBe(750);
  expect(payload.groups[0].series[1].points).toEqual([]);
  expect(JSON.parse(exportTable(board, 'jsonl').trim().split('\n')[1])).toMatchObject({
    firstTryRate: null, tokens: null, uncachedTokens: 750, wallClockMs: null,
  });
  expect(publicationFiles([a, b], 'assets').get('leaderboard.tex')!.toString()).not.toMatch(/NaN|Infinity|0\/0/);
});

it('separates published sets with the same version and colliding short digests', () => {
  const a = sample('one', { 'agent-default': '1' }), b = sample('two', { 'agent-default': '0' });
  b.trackDigest = b.provenance.track.sha256 = 'b'.repeat(8) + 'c'.repeat(56);
  const { board, payload } = publishedObservations([a, b]);
  expect(board.pivots!.trackId.columns).toEqual(['ledger@0.1.0 · bbbbbbbbb', 'ledger@0.1.0 · bbbbbbbbc']);
  expect(board.pivots!.trackId.rows[0].cells.map(cell => cell?.rate)).toEqual([1, 0]);
  expect.soft(new Set(payload.sets).size).toBe(2);
  expect.soft(new Set(payload.runs.map((r: { trackLabel: string }) => r.trackLabel)).size).toBe(2);
  expect(payload.groups.slice(1).map((g: { standings: { rate: number }[] }) => g.standings[0].rate).sort()).toEqual([0, 1]);
  expect(publishedObservations([a]).payload.runs[0].trackLabel).toBe('ledger@0.1.0');
});

it('selects the natural control only when it ran and preserves distinct historical arm identities', () => {
  const report = sample('source', { alpha: '11', 'external-arm': '10', 'agent-default': '01' });
  const catalog = viewIndex([report]);
  expect(resolveView(catalog).baseline).toBe('agent-default');
  expect(resolveView(catalog, { arms: 'external-arm,alpha' }).baseline).toBe('alpha');
  expect(resolveView(catalog, { baseline: 'external-arm' }).arms).toEqual(['external-arm', 'alpha', 'agent-default']);
  const external = sample('custom', { 'external-arm': '1000' });
  external.provenance.trust = 'custom_or_modified';
  const arm = external.arms['external-arm'];
  arm.displayName = 'External control';
  arm.metrics!.bareTodos = 1;
  const data = reportView([external], { metrics: 'firstTryRate,totalTokens,bareTodos' }).data;
  expect(data.view.arms).toEqual(['external-arm']);
  expect(data.arms[0].metrics).toEqual({ firstTryRate: .25, totalTokens: 1000, bareTodos: 1 });
  expect(data.sources[0].sourceVerdictSha256).toBe('a'.repeat(64));
  expect(data.sources[0]).toMatchObject({ trackId: 'ledger', trackVersion: '0.1.0', trackDigest: 'b'.repeat(64) });
  expect(viewMarkdown(data, 'en')).toContain('ledger@0.1.0');
  expect(exportView(data, 'html', 'en')).toContain('ledger@0.1.0');
  expect(exportView(data, 'csv', 'en')).toContain('trackId,trackVersion,trackDigest');
  expect(JSON.parse(exportView(data, 'jsonl', 'en').split('\n')[0])).toMatchObject({ trackVersion: '0.1.0' });
  expect(data.trust).toBe('custom_or_modified');
  expect(viewMarkdown(data, 'en')).not.toContain('Agent Default');
});

it('supports repeatable keys and compact permalinks without bringing other navigation state along', () => {
  const catalog = viewIndex([sample()]);
  const spec = queryView(new URLSearchParams('arms=alpha&arms=agent-default&metrics=firstTryRate,totalTokens&baseline=alpha&arm=another'));
  expect(queryView(viewParams(spec))).toEqual(spec);
  const view = resolveView(catalog, spec);
  expect(view).toMatchObject({ arms: ['alpha', 'agent-default'], totalArms: 3, baseline: 'alpha' });
  expect(resolveView(catalog, explicitView(view))).toEqual(view);
  const single = evidenceQuery(['source'], spec, 'singleRun', 'zh-CN', true);
  expect(single).toBe('?tab=evidence&run=source&arms=alpha,agent-default&metrics=firstTryRate,totalTokens&baseline=alpha&lang=zh-CN&report=1');
  expect(evidenceQuery(['second', 'first'], spec, 'compareRuns')).toContain('evidence=compareRuns&runs=second,first');
  expect(evidenceQuery(['second'], {}, 'boardTitle')).toContain('evidence=boardTitle&runs=second');
  expect(() => evidenceQuery(['a'], {}, 'compareRuns')).toThrow(ViewError);
  expect(() => evidenceQuery(['a', 'b'], {})).toThrow(ViewError);
  expect(() => evidenceQuery(['a', 'a'], {}, 'compareRuns')).toThrow(ViewError);
  expect(() => queryView(new URLSearchParams('baseline=alpha&baseline=alpha'))).toThrow(ViewError);
});
it.each([
  { arms: [] }, { metrics: '' }, { arms: 'alpha,alpha' }, { metrics: 'totalTokens,' }, { arms: 'unknown' },
  { metrics: 'notAvailable' }, { arms: 'alpha', baseline: 'agent-default' }, { baseline: '../alpha' },
  { metrics: ['firstTryRate', 'firstTryRate'] }, { metrics: ['constructor'] }, { arms: ['/tmp/bad'] },
  { metrics: { any: true } }, { changed: true }, { arms: new Array(513).fill('alpha') },
])('rejects invalid input without exposing a misleading unfiltered view %#', spec => {
  expect(() => resolveView(viewIndex([sample()]), spec)).toThrow(ViewError);
});

it('preserves zero, unknown and unattempted observations, and reverses the paired estimate and interval with the baseline', () => {
  const source = sample();
  const original = JSON.stringify(source);
  const selected = { arms: ['alpha', 'agent-default'], metrics: ['firstTryRate', 'totalTokens', 'filesRead', 'bareTodos', 'example.v1'] };
  const { data, board } = reportView([source], selected);
  expect(data.arms[0].metrics).toEqual({ firstTryRate: .5, totalTokens: 1000, filesRead: 0, bareTodos: 2 });
  expect(data.arms[1].metrics['example.v1']).toBe(0);
  expect(data.arms[1].deltas).toEqual({ firstTryRate: .5, totalTokens: 275 });
  expect(data.pairs).toEqual([expect.objectContaining({ left: 'agent-default', right: 'alpha',
    stats: expect.objectContaining({ n: 4, improved: 2, regressed: 0, delta: .5 }) })]);
  expect(board.pivots!.trackId.rows.map(r => r.armId)).not.toContain('hidden-arm');
  const reversed = reportView([source], { ...selected, baseline: 'alpha' }).data;
  expect(reversed.pairs![0].stats).toMatchObject({ n: 4, regressed: 2, improved: 0, delta: -.5,
    ci: [-data.pairs![0].stats.ci[1] || 0, -data.pairs![0].stats.ci[0] || 0] });
  expect(reversed.arms[1].deltas).toEqual({ firstTryRate: -.5, totalTokens: -275 });
  expect(JSON.stringify(source)).toBe(original);
});

it('keeps the weakest audit and setup from an entirely hidden run and never compares unmatched coverage', () => {
  const first = sample(), second = sample('two', { 'agent-default': '1' }), third = sample('three', { 'hidden-arm': '100' });
  third.trackId = third.provenance.track.id = 'other';
  third.audit.status = 'FAIL'; third.model = 'other-model';
  const reports = [first, second, third];
  const { data, board } = reportView(reports, { arms: 'agent-default,alpha', metrics: 'firstTryRate,totalTokens' });
  expect(data).toMatchObject({ trust: 'custom_or_modified', matched: false, runIds: ['source', 'two', 'three'] });
  expect(data.sources[2]).toMatchObject({ totalArms: 1, selectedArms: 0, audit: 'FAIL' });
  expect(data.arms[0].metrics.firstTryRate).toBe(3 / 5);
  expect(data.arms[1].deltas).toEqual({});
  expect(data.pairs![0].stats.n).toBe(4);
  for (const format of ['site', 'assets'] as const) {
    const bytes = [...publicationFiles(reports, format, board, data).values()].join('');
    expect(bytes).not.toMatch(/hidden-arm|Undisclosed Group|private-question/);
    expect(bytes).toContain('custom_or_modified');
  }
});

it('keeps the same paired rows, intervals and pivots in the browser and selective exports', () => {
  const reports = [sample(), sample('second', { alpha: '110', extra: '000', 'agent-default': '101' })];
  const full = aggregate(reports);
  const index = viewIndex(reports);
  for (const arms of [undefined, 'agent-default,alpha', 'alpha,extra', 'alpha']) {
    for (const metrics of ['firstTryRate', 'uncachedTokens']) {
      const spec = { arms, metrics, baseline: 'alpha' };
      const shown = comparisonBoard(full, resolveView(index, spec), index);
      expect(reportView(reports, spec).board).toStrictEqual(shown);
    }
  }
});

it('uses one CSV row per arm and protects formula prefixes without changing JSONL labels', () => {
  const source = sample('source', { alpha: '01' });
  const name = '\r\t+"cost"\nnext';
  source.arms.alpha.displayName = name;
  const full = aggregate([source]);
  const { data } = reportView([source], { metrics: 'firstTryRate' });
  for (const csv of [exportTable(full, 'csv'), exportView(data, 'csv', 'en')]) {
    const lines = csv.trimEnd().split(/\r\n|\n|\r/);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"\' \t+""cost"" next"');
  }
  for (const json of [exportTable(full, 'jsonl'), exportView(data, 'jsonl', 'en')]) {
    expect(JSON.parse(json).displayName).toBe(name);
  }
});

it('rejects inconsistent descriptors and does not turn diagnostic or self-check outcomes into differences', () => {
  const left = sample(), right = sample('right');
  right.metricsCatalog = right.metricsCatalog!.map(d => d.id === custom.id ? { ...d, unit: 'hours' } : d);
  expect(() => viewIndex([left, right])).toThrow(/disagree/);
  const { data } = reportView([left], { metrics: 'filesRead,bareTodos' });
  for (const arm of data.arms) expect(arm.deltas).toEqual({});
  expect(data.pairs).toBeUndefined();
  const tables = viewData(data, 'en').tables;
  expect(tables.filter(t => t.independent)).toHaveLength(3);
  expect(tables.filter(t => !t.independent).map(t => t.rows.map(r => r.label))).toEqual([['File reads']]);
  expect(tables.filter(t => t.independent).every(t => t.identified && t.columns.length === 1)).toBe(true);
});

it.each(reportLocales)('renders only the selected rows and columns in %s, with isolated self-check disclosures', lang => {
  const source = sample();
  const data = reportView([source], { arms: 'agent-default,alpha', metrics: 'firstTryRate,bareTodos' }).data;
  const t = reportCatalog[lang][0];
  const markdown = viewMarkdown(data, lang);
  expect(markdown).toContain(t['metric.firstTryRate']);
  expect(markdown).not.toContain(t['metric.totalTokens']);
  expect(markdown.split('<details>')).toHaveLength(3);
  expect(markdown.split('<details>')[0]).not.toContain(t['metric.bareTodos']);
  expect(markdown).toContain('Agent Default');
  expect(markdown).toContain(t.viewFootnote);
  for (const format of ['json', 'md', 'csv', 'jsonl', 'html'] as const) {
    const output = exportView(data, format, lang);
    expect(output).not.toMatch(/hidden-arm|Undisclosed Group|private-question|totalTokens|assertionPassRate/);
    expect(output).toContain(source.verdictSha256!);
  }
});

it('never smuggles hidden values through publication data, and keeps the figure pack distinct from evidence', () => {
  const a = sample(), reports = [a];
  const { data, board } = reportView(reports, { arms: 'alpha', metrics: 'totalTokens,example.v1' });
  const assets = publicationFiles(reports, 'assets', board, data);
  expect([...assets.keys()].sort()).toEqual(['leaderboard.tex', 'metric-example.v1.svg', 'metric-totalTokens.svg', 'repro-manifest.json']);
  expect(fileSummary(assets)).toEqual(fileSummary(publicationFiles(reports, 'assets', board, data)));
  const archive = gunzipSync(encodeFigures(assets)).toString();
  expect(archive).not.toMatch(/firstTryRate|assertionPassRate|Agent Default|hidden-arm|NaN|Infinity|private-question/);
  expect(() => encodeFigures(new Map([['metric-../../escape.svg', Buffer.from('')]]))).toThrow();
  const site = publicationFiles(reports, 'site', board, data).get('index.html')!.toString();
  const payload = JSON.parse(site.match(/id="observations">([^\n]*)<\/script>/)![1]);
  expect(payload.runs[0].arms[0].passed).toBeUndefined();
  expect(payload.runs[0].arms[0].tasks).toEqual([]);
  expect(payload.groups[0].pivots).toBeUndefined();
  expect(payload.groups[0].pairs).toEqual([]);
  expect(payload.measurements[payload.groups[0].measurements]).toMatchObject([
    { armId: 'alpha', metrics: { totalTokens: 1275 } },
  ]);
  expect(payload.selection.metrics).toEqual(['totalTokens', 'example.v1']);
  expect(Object.keys(payload.catalog.groups[0].entries[0].label)).toEqual(reportLocales);
  expect(site).not.toMatch(/Agent Default|hidden-arm|Undisclosed Group|<template id="plot-/);
});

it('keeps explicit units and missing observations in filtered figures, without ranking diagnostics or unequal cohorts', () => {
  const reports = [sample()];
  const { data, board } = reportView(reports, { arms: 'agent-default,alpha', metrics: 'firstTryRate,totalTokens,example.v1,filesRead' });
  const files = publicationFiles(reports, 'assets', board, data);
  const tex = files.get('leaderboard.tex')!.toString();
  expect(tex.match(/\\textbf\{/g)).toHaveLength(2);
  expect(tex).toContain('\\textbf{1,000}');
  expect(tex).toContain('\\textbf{100\\%');
  expect(tex).toContain('example.reads (calls) & — & 0');
  expect(tex).toContain('File reads & 0 & 1');
  const svg = files.get('metric-example.v1.svg')!.toString();
  expect(svg).toContain('example.reads (calls)');
  expect(svg).toContain('>—</text>');
  expect(svg).not.toMatch(/NaN|Infinity/);
  const uneven = [...reports, sample('another', { 'alpha': '01' })];
  const limited = reportView(uneven, { arms: 'agent-default,alpha', metrics: 'firstTryRate,totalTokens' });
  expect(publicationFiles(uneven, 'assets', limited.board, limited.data).get('leaderboard.tex')!.toString()).not.toContain('\\textbf');
  expect(viewMarkdown(reportView(reports, { baseline: 'alpha' }).data, 'en')).not.toContain(reportCatalog.en[0].viewFootnote);
});

it('refuses a filtered report on a server that could silently ignore its selections', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-unfiltered-server-'));
  const requests: string[] = [];
  const identity = { ...studioIdentity(root, root), ok: true, version: '0.0.1', reportViews: undefined };
  const server = createServer((req, res) => {
    requests.push(req.url!);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(identity));
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = String((server.address() as AddressInfo).port);
    await expect(agentCommand(['report', 'run-a', '--metrics', 'totalTokens', '--port', port], undefined, root))
      .rejects.toMatchObject({ code: 'unsupported_report_view' });
    expect(requests).toEqual(['/api/health']);
  } finally {
    server.closeAllConnections(); server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('escapes user-controlled labels in HTML, Markdown, SVG, LaTeX and CSV', () => {
  const report = sample();
  report.arms.alpha.displayName = '=SUM(0)|</script><script>private()</script> & #_$';
  const { data, board } = reportView([report], { arms: 'alpha', metrics: 'totalTokens' });
  expect(exportView(data, 'csv', 'en')).toContain("\"'=SUM(0)");
  expect(exportView(data, 'md', 'en')).toContain('\\|\\<');
  const html = exportView(data, 'html', 'en');
  expect(html).not.toContain('</script><script>');
  const client = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  expect(html).toContain("script-src 'sha256-" + createHash('sha256').update(client).digest('base64') + "'");
  expect(html).not.toContain("script-src 'unsafe-inline'");
  const files = publicationFiles([report], 'assets', board, data);
  expect(files.get('metric-totalTokens.svg')!.toString()).not.toContain('<script>');
  expect(files.get('leaderboard.tex')!.toString()).toContain('\\& \\#\\_\\$');
});

it('uses the same saved scope in the CLI, local API, direct links and all exports without writing to either run', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-filtered-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  installFixtures(root, ['fixture-alpha']);
  const scripted = new ScriptedCodex();
  const studio = scripted.studio(root);
  const { server } = createStudioServer(root, { orchestrator: studio });
  try {
    const runs: string[] = [];
    for (let i = 0; i < 2; i++) {
      const run = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'] });
      expect((await studio.executeRun(run.runId)).hasVerdict).toBe(true);
      runs.push(run.runId);
    }
    const [first, second] = runs;
    const before = hashDir(path.join(root, 'runs')), calls = scripted.calls.length;
    const original = readVerdict(root, first).report;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = String((server.address() as AddressInfo).port);
    const base = 'http://127.0.0.1:' + port;
    const cli = (...args: string[]) => agentCommand([...args, '--port', port], undefined, root) as Promise<any>;
    const endpoint = base + '/api/runs/' + first;
    const keys = ['--arms', 'fixture-alpha', '--metrics', 'firstTryRate', '--metrics', 'totalTokens', '--baseline', 'fixture-alpha'];
    const list = await cli('view', first, '--list');
    const sources = runs.map(runId => ({
      runId, trackId: original.trackId, trackVersion: '0.1.0', trackDigest: original.provenance.track.sha256,
    }));
    expect(list.sources).toEqual([sources[0]]);
    expect(list.arms.map((a: any) => a.id)).toEqual(['agent-default', 'fixture-alpha']);
    expect(list.metrics.some((d: any) => d.id === 'firstTryRate')).toBe(true);
    expect(list.serverChecked).toBe(false);
    expect(list.baseline).toBe('agent-default');
    expect(list.links.viewCatalog).toBe(endpoint + '/view?catalog=1');
    expect(list.rows).toBeUndefined();
    await expect(cli('view', first, '--list', '--metrics', 'not-in-catalog')).rejects.toThrow();
    const catalog = await (await fetch(endpoint + '/view?catalog=1')).json();
    expect(catalog).toEqual({ ...sources[0], arms: list.arms, metrics: list.metrics });
    const receipt = await cli('view', first, ...keys, '--serve');
    expect(receipt).toMatchObject({ kind: 'report-view', serverChecked: true, view: { arms: ['fixture-alpha'],
      baseline: 'fixture-alpha', metrics: ['firstTryRate', 'totalTokens'], totalArms: 2 } });
    const query = new URL(receipt.url).searchParams;
    expect(query.get('run')).toBe(first);
    expect(query.get('metrics')).toBe('firstTryRate,totalTokens');
    expect(receipt.links.report).toContain('report=1');
    const q = viewParams(queryView(query)).toString();
    expect(receipt.links.data).toBe(endpoint + '/view?' + q);
    const response = await (await fetch(receipt.links.data)).json();
    expect(response.rows).toEqual(receipt.rows);
    expect(response.sources[0].sourceVerdictSha256).toBe(original.verdictSha256);
    expect(response.arms).toEqual(receipt.arms);
    expect(JSON.stringify(response)).not.toMatch(/agent-default|Agent Default/);
    for (const lang of reportLocales) {
      const localized = await cli('report', first, lang, ...keys);
      expect(localized.markdown).toBe(await (await fetch(endpoint + '/report/' + lang + '?' + q)).text());
      expect(localized.url).toContain('lang=' + lang + '&report=1');
      expect(localized.markdown).toContain(reportCatalog[lang][0]['metric.totalTokens']);
      expect(localized.markdown).not.toContain('Agent Default');
    }
    expect.soft((await cli('view', first, '--runs', second, '--compare')).runIds).toEqual([first, second]);
    expect((await cli('view', '--runs', first, second, '--runs', first, second)).runIds).toEqual([first, second]);
    const multi = await cli('view', '--compare', '--runs', second, first, ...keys);
    expect(multi.url).toContain('evidence=compareRuns&runs=' + second + ',' + first);
    expect(multi.runIds).toEqual([second, first]);
    const aggregate = await cli('aggregate', '--runs', second, first, ...keys);
    expect(aggregate.rows).toEqual(multi.rows);
    const post = (name: string, body: object) => fetch(base + '/api/' + name, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });
    const view = queryView(query);
    expect(await (await post('runs/' + first + '/view', view)).json()).toEqual(response);
    expect(await (await post('runs/' + first + '/report/en', view)).text())
      .toBe(await (await fetch(endpoint + '/report/en?' + q)).text());
    expect((await post('runs/' + first + '/view', { arms: [] })).status).toBe(400);
    const projection = await (await post('aggregate', { runs: [second, first], view })).json();
    expect(projection.arms).toEqual(multi.arms);
    for (const format of ['html', 'csv', 'jsonl', 'json', 'md', 'site', 'assets']) {
      const response = await post('export', { runs, view, format });
      expect(response.status).toBe(200);
      const bytes = Buffer.from(await response.arrayBuffer());
      const publicText = (format === 'assets' ? gunzipSync(bytes) : bytes).toString();
      expect(publicText).not.toMatch(/agent-default|Agent Default|private-question/);
      expect(publicText).toContain('Fixture Alpha');
      const out = path.join(root, 'out-' + format);
      if (format === 'site' || format === 'assets') {
        const written = await cli('export-' + format, '--runs', ...runs, ...keys, '--out', out);
        expect(written.sources).toEqual(sources);
        expect(written.links.evidence).toContain('metrics=firstTryRate,totalTokens');
        if (format === 'site') expect(fs.readFileSync(path.join(out, 'index.html')).equals(bytes)).toBe(true);
        else expect(fs.readdirSync(out)).toContain('metric-totalTokens.svg');
      } else if (format !== 'md' && format !== 'json') {
        const command = format === 'html' ? ['export-html'] : ['export-table', '--format', format];
        const written = await cli(...command, '--runs', ...runs, ...keys, '--out', out);
        expect(written.sources).toEqual(sources);
        expect(fs.readFileSync(out).equals(bytes)).toBe(true);
      }
    }
    for (const param of ['arms=', 'metrics=unknown', 'baseline=unknown', 'metrics=filesRead&metrics=filesRead']) {
      const invalid = await fetch(endpoint + '/view?' + param);
      expect(invalid.status).toBe(400);
      expect((await invalid.json() as any).code).toMatch(/^invalid_view_/);
    }
    expect((await post('export', { runs, format: 'html', view: { arms: [] } })).status).toBe(400);
    await expect(cli('view', first, '--arms', 'unknown')).rejects.toThrow();
    await expect(cli('view', first, '--compare')).rejects.toThrow();
    await expect(cli('view', first, '--baseline', 'agent-default', '--baseline', 'fixture-alpha')).rejects.toThrow();
    await expect(cli('export-bundle', first, path.join(root, 'filtered.tar.gz'), ...keys)).rejects.toThrow();
    expect(fs.existsSync(path.join(root, 'filtered.tar.gz'))).toBe(false);
    expect(hashDir(path.join(root, 'runs'))).toBe(before);
    expect(scripted.calls).toHaveLength(calls);
  } finally {
    server.closeAllConnections(); server.close();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 40_000);

it('requires equal coverage before bolding a boolean winner', () => {
  const a = sample('a', { 'agent-default': '1', alpha: '1' }), b = sample('b', { alpha: '1' });
  a.arms.alpha.metrics!.cleanupPassed = b.arms.alpha.metrics!.cleanupPassed = 0;
  a.arms.alpha.cleanup.passed = b.arms.alpha.cleanup.passed = false;
  const table = (reports: VerdictReport[]) => {
    const { board, data } = reportView(reports, { metrics: 'cleanupPassed' });
    return publicationFiles(reports, 'assets', board, data).get('leaderboard.tex')!.toString();
  };
  expect(table([a])).toContain('\\textbf');
  expect(table([a, b])).not.toContain('\\textbf');
});

it('keys selected LaTeX winners by metric identity when two probes share a label', () => {
  const r = sample('one', { 'agent-default': '1', alpha: '0' });
  r.metricsCatalog.push({ ...custom, id: 'quality.a', tier: 'primary', direction: 'higher_better', labelKey: 'quality' },
    { ...custom, id: 'quality.b', labelKey: 'quality' });
  for (const [i, arm] of Object.values(r.arms).entries()) Object.assign(arm.metrics!, { 'quality.a': i + 2, 'quality.b': 7 + i });
  const { board, data } = reportView([r], { metrics: ['quality.a', 'quality.b'] });
  const lines = publicationFiles([r], 'assets', board, data).get('leaderboard.tex')!.toString().split('\n').filter(l => l.startsWith('quality'));
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain('\\textbf');
  expect(lines[1]).not.toContain('\\textbf');
});

it('records the selected paired method, resampling count and seed with its table', () => {
  const r = sample();
  const { board, data } = reportView([r], { metrics: ['firstTryRate'] });
  const files = publicationFiles([r], 'assets', board, data);
  expect(files.has('paired-tests.tex')).toBe(true);
  expect(JSON.parse(files.get('repro-manifest.json')!.toString()).methods).toMatchObject({
    paired: expect.stringContaining('McNemar'), bootstrap: { draws: 4096, seed: '7153c2af' },
  });
});

function publishedRun() {
  const report = sample('source', { alpha: '1' });
  report.arms.alpha.evolution = {
    marginalMaintenanceTax: { tokenMultiplier: 87.25, timeMultiplier: 94.75, blastRadius: 2, byEpoch: [] },
    selfReworkChurn: { earlierAdditions: 10, rewritten: 7, ratio: .7 },
    regressionCausality: [{ taskId: 't0', assertionId: 'a', culpritTaskId: 't1', commit: 'c'.repeat(40),
      files: ['changed.ts'], crossingEpochs: true, probes: 1 }],
  };
  return report;
}
function fullSite(report: VerdictReport) {
  const site = publicationFiles([report], 'site').get('index.html')!.toString();
  return JSON.parse(site.match(/id="observations">([^\n]*)<\/script>/)![1]);
}
const manifestOf = (files: Map<string, Buffer>) => JSON.parse(files.get('repro-manifest.json')!.toString());

it('P2 D1 excludes disabled inflation aliases from every unfiltered figure', () => {
  const report = publishedRun();
  report.disabledMetrics = ['marginalTokenInflation', 'marginalDurationInflation'];
  const files = publicationFiles([report], 'assets');
  for (const series of [manifestOf(files).series, fullSite(report).groups[0].series])
    expect.soft(series[0]).toMatchObject({ token: null, time: null, radius: 2 });
  expect(files.get('maintenance-tax.svg')!.toString()).not.toMatch(/87\.25|94\.75/);
});

it('P2 D2 keeps the same paired bootstrap interval after a single-arm ranking reversal', () => {
  const paired = sample('pair', { alpha: '0001000', beta: '1110000' });
  const solo = sample('solo', { alpha: '1111111' });
  const stats = (reports: VerdictReport[]) => reportView(reports, { baseline: 'alpha' }).data.pairs![0].stats;
  expect(aggregate([paired, solo]).standings[0].armId).toBe('alpha');
  expect(stats([paired, solo])).toEqual(stats([paired]));
});

it('P2 D3 preserves suite and trial grouping in projection and reproduction sources', () => {
  const reports = [1, 2, 3].map(trial => {
    const r = sample('run-' + trial, { alpha: '1' });
    Object.assign(r.provenance.config, { trial, trials: 3, cohortId: 'cohort' });
    return { ...r, suiteId: 'suite-one' };
  });
  const { data, board } = reportView(reports);
  expect(board.standings[0].repeatability).toContainEqual({ k: 3, passed: 1, total: 1, rate: 1 });
  for (const sources of [data.sources, manifestOf(publicationFiles(reports, 'assets', board, data)).sources])
    for (const [i, source] of sources.entries())
      expect.soft(source).toMatchObject({ suiteId: 'suite-one', trial: i + 1, trials: 3, cohortId: 'cohort' });
});

it('P2 D4 distinguishes each original execution pin in a resumed setup', () => {
  const a = sample('first'), b = sample('second');
  expect(aggregate([a, b]).matched).toBe(true);
  for (const key of ['originalReleaseId', 'originalEngineDigest'] as const) {
    b.provenance[key] = 'b'.repeat(64);
    expect.soft(aggregate([a, b]).matched).toBe(false);
    delete b.provenance[key];
  }
});

it('P2 D5 controls regression attribution independently of failure counts', () => {
  const report = publishedRun();
  report.disabledMetrics = ['regressionBisectCulprits'];
  expect.soft(fullSite(report).runs[0].arms[0].regressions).toBeUndefined();
  report.disabledMetrics = ['regressionFailures'];
  expect(fullSite(report).runs[0].arms[0].regressions).toEqual([['t0', 't1']]);
  const { board, data } = reportView([report], { metrics: ['regressionBisectCulprits'] });
  expect(data.arms[0].metrics.regressionBisectCulprits).toBe(1);
  const html = publicationFiles([report], 'site', board, data).get('index.html')!.toString();
  expect(JSON.parse(html.match(/id="observations">([^\n]*)<\/script>/)![1]).runs[0].arms[0].regressions).toEqual([['t0', 't1']]);
});

it('P2 D8 maps case-distinct metric IDs to stable portable filenames', () => {
  const report = sample('source', { alpha: '1' });
  for (const id of ['quality', 'Quality']) {
    report.metricsCatalog.push({ ...custom, id });
    report.arms.alpha.metrics![id] = 4;
  }
  const { board, data } = reportView([report], { metrics: ['quality', 'Quality'] });
  const build = () => publicationFiles([report], 'assets', board, data);
  const files = build(), names = [...files.keys()].filter(x => x.endsWith('.svg'));
  expect(new Set(names.map(x => x.toLowerCase())).size).toBe(2);
  const mapped = manifestOf(files).metricFiles;
  expect([mapped.quality, mapped.Quality].sort()).toEqual(names.sort());
  expect(manifestOf(build()).metricFiles).toEqual(mapped);
  expect(() => encodeFigures(files)).not.toThrow();
});

it('P2 D9 accepts one deselection from a union of more than 512 metrics', () => {
  const reports = Array.from({ length: 9 }, (_, i) => {
    const r = sample('source-' + i, { alpha: '1' });
    r.metricsCatalog = Array.from({ length: 64 }, (_, j) => ({ ...custom, id: 'probe' + i + '.' + j }));
    for (const m of r.metricsCatalog) r.arms.alpha.metrics![m.id] = 1;
    return r;
  });
  const catalog = viewIndex(reports), metrics = catalog.metrics.slice(1).map(m => m.id);
  expect(metrics.length).toBeGreaterThan(512);
  expect(resolveView(catalog, { metrics }).metrics).toEqual(metrics);
});

it('keeps a large Evidence selection below the HTTP request line limit', async () => {
  const metrics = Array.from({ length: 575 }, (_, i) => 'coverage.' + 'a'.repeat(35) + i);
  const url = evidenceQuery(['sample'], { metrics }, 'singleRun', 'en', true);
  const server = createServer((_, response) => response.end('OK'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/' + url);
    expect(response.status).toBe(200);
  } finally { server.closeAllConnections(); server.close(); }
});

it('accepts a 513 arm subset and rejects duplicate or malformed large selections', () => {
  const ids = Array.from({ length: 514 }, (_, i) => 'arm-' + i);
  const catalog = { arms: ids.map(id => ({ id, displayName: id })), metrics: [custom] };
  const arms = ids.slice(1);
  expect(resolveView(catalog, { arms }).arms).toEqual(arms);
  expect(resolveView(catalog, { arms: ids }).arms).toEqual(ids);
  for (const extra of [arms[0], 'not valid']) expect(() => resolveView(catalog, { arms: [...arms, extra] })).toThrow(ViewError);
});

it('omits excluded branch arm identities from selective asset manifests', () => {
  const report = sample();
  const origin = { runId: 'parent', fromTaskId: 'task-01', decisionOverrideApplied: true };
  report.provenance.branchedFrom = { ...origin, armId: 'hidden-arm' };
  for (const id of ['alpha', 'hidden-arm']) {
    const { board, data } = reportView([report], { arms: [id], metrics: ['firstTryRate'] });
    const manifest = manifestOf(publicationFiles([report], 'assets', board, data));
    expect(manifest.sources[0].branchedFrom).toEqual(id === 'alpha' ? origin : report.provenance.branchedFrom);
  }
});

it('P2 review removes site rework outcomes when fixes are disabled', () => {
  const report = sample('case', { alpha: '1' });
  Object.assign(report.arms.alpha.delivery.taskResults.t0, { observation: { rework: 'fixed' } });
  const task = () => {
    const html = publicationFiles([report], 'site').get('index.html')!.toString();
    const payload = JSON.parse(html.match(/id="observations">([^\n]*)<\/script>/)![1]);
    return payload.runs[0].arms[0].tasks[0];
  };
  expect(task().rework).toBe('fixed');
  report.disabledMetrics = ['reworkFixes'];
  expect(task()).not.toHaveProperty('rework');
});

it.each(['bareTodos', 'totalTokens'])('shows a localized empty selection for an unobserved %s', metric => {
  const a = sample('left', { alpha: '1' }), b = sample('right', { beta: '0' });
  a.disabledMetrics = [metric];
  const { data, board } = reportView([a, b], { arms: 'alpha', metrics: metric });
  expect(viewData(data, 'en').tables).toHaveLength(0);
  expect.soft(publicationFiles([a, b], 'assets', board, data).get('leaderboard.tex')!.toString())
    .toContain(reportCatalog.en[0].viewEmpty);
  for (const locale of reportLocales) expect.soft(exportView(data, 'html', locale)).toContain(reportCatalog[locale][0].viewEmpty);
});

it('keeps zeros positive when reversing a tied paired comparison', async () => {
  const { reverseStats } = await import('../src/core/statistics.js');
  expect(reverseStats({ n: 1, improved: 0, regressed: 0, delta: 0, ci: [0, 0], p: 1, significant: false }))
    .toMatchObject({ delta: 0, ci: [0, 0] });
});

it('marks a decision override branch as a mixed comparison without hiding its observations', () => {
  const a = sample('first'), b = sample('second');
  b.provenance.branchedFrom = { runId: 'first', armId: 'alpha', fromTaskId: 'task-01', decisionOverrideApplied: true };
  const { board, data } = reportView([a, b], { arms: ['alpha'], metrics: ['firstTryRate'] });
  expect(data.arms[0].observations.firstTryRate).toBe(2);
  expect(board.matched).toBe(false);
});

it('keeps extreme finite measurements and their chart coordinates finite', () => {
  const reports = [sample('first'), sample('second')];
  for (const r of reports) {
    r.arms.alpha.metrics![custom.id] = 1e308;
    r.arms['hidden-arm'].metrics![custom.id] = -1e308;
  }
  const { board, data } = reportView(reports, { arms: ['alpha', 'hidden-arm'], metrics: [custom.id] });
  expect.soft(data.arms.map(a => a.metrics[custom.id])).toEqual([1e308, -1e308]);
  const svg = publicationFiles(reports, 'assets', board, data).get('metric-example.v1.svg')!.toString();
  expect.soft(svg).not.toMatch(/NaN|Infinity/);
  expect(svg.match(/height="19"/g)).toHaveLength(2);
});

it('separates sibling branch answers while ignoring child identities and timestamps', () => {
  function branch(id: string, answer: string) {
    const report = sample(id);
    report.provenance.branchedFrom = { runId: 'parent', armId: 'alpha', fromTaskId: 'task-01', decisionOverrideApplied: true };
    Object.assign(report.arms.alpha.oracle.exchanges[0], { channel: 'decision_override', decisionClass: 'corrected_decision',
      runId: id, armId: 'alpha', taskId: 'task-01', question: 'Export archived accounts?', answer, timestamp: id });
    return report;
  }
  const original = branch('first', 'Exclude');
  const matched = (answer: string) => reportView([original, branch('second', answer)],
    { arms: ['alpha'], metrics: ['firstTryRate'] }).board.matched;
  expect(matched('Exclude')).toBe(true);
  expect(matched('Include')).toBe(false);
});

it('compares disabled metrics as sets while preserving genuine differences', () => {
  const a = sample('first'), b = sample('second');
  const matched = () => reportView([a, b], { arms: ['alpha'], metrics: ['firstTryRate'] }).board.matched;
  b.provenance.config.disabledMetrics = [];
  expect.soft(matched()).toBe(true);
  a.provenance.config.disabledMetrics = ['bareTodos', 'linkedTodos'];
  b.provenance.config.disabledMetrics = ['linkedTodos', 'bareTodos', 'bareTodos'];
  expect.soft(matched()).toBe(true);
  b.provenance.config.disabledMetrics = ['linkedTodos'];
  expect(matched()).toBe(false);
});

it.each([true, false])('compares inherited branch commits with recorded preCommit = %s', recorded => {
  function branch(id: string, sha: string) {
    const report = sample(id);
    report.provenance.branchedFrom = { runId: 'parent', armId: 'alpha', fromTaskId: 'task-02', decisionOverrideApplied: false };
    report.provenance.taskCommits = { alpha: {
      seedCommit: null, onboardingCommit: null, lastMergedCommit: sha, tasks: {
        'task-01': { preCommit: null, postCommit: sha, status: 'passed' },
        'task-02': { preCommit: recorded ? sha : null, postCommit: null, status: 'failed' },
      },
    } };
    return report;
  }
  const first = branch('one', 'a'.repeat(40));
  const matched = (sha: string) => reportView([first, branch('two', sha)],
    { arms: ['alpha'], metrics: ['firstTryRate'] }).board.matched;
  expect(matched('a'.repeat(40))).toBe(true);
  expect(matched('b'.repeat(40))).toBe(false);
});

it('averages selected measurements independently of input order without negative zero', () => {
  const reports = [1e16, -1e16, 1].map((n, i) => {
    const report = sample('sample-' + i);
    report.arms.alpha.metrics![custom.id] = n;
    report.arms['hidden-arm'].metrics![custom.id] = i ? 0 : -Number.MIN_VALUE;
    return report;
  });
  const means = (input: VerdictReport[]) => reportView(input, { arms: ['alpha', 'hidden-arm'], metrics: [custom.id] })
    .data.arms.map(arm => arm.metrics[custom.id]);
  expect.soft(means(reports)).toEqual([1 / 3, 0]);
  expect(means(reports.slice().reverse())).toEqual(means(reports));
});

it('disambiguates visible duplicate names in tables and self-checks', () => {
  const r = sample();
  r.arms['hidden-arm'].displayName = 'Alpha';
  const { tables } = viewData(reportView([r], { metrics: 'filesRead,bareTodos' }).data, 'en');
  const labels = ['Agent Default', 'Alpha (alpha)', 'Alpha (hidden-arm)'];
  expect.soft(tables[0].columns).toEqual(labels);
  expect(tables.filter(t => t.independent).map(t => t.heading.split(' · ').at(-1))).toEqual(labels);
  const single = reportView([r], { arms: ['alpha'], metrics: 'filesRead' });
  expect(viewData(single.data, 'en').tables[0].columns).toEqual(['Alpha']);
});

it.each(['higher_better', 'lower_better'] as const)('orders standings only by selected primary evidence: %s', direction => {
  const r = sample();
  r.metricsCatalog = r.metricsCatalog.map(d => d.id === custom.id ? { ...d, direction, tier: 'primary' } : d);
  r.arms['agent-default'].metrics![custom.id] = 1;
  r.arms.alpha.metrics![custom.id] = 1;
  r.arms['hidden-arm'].metrics![custom.id] = 3;
  const ids = reportView([r], { metrics: [custom.id] }).board.standings.map(s => s.armId);
  expect(ids).toEqual(direction === 'higher_better' ? ['hidden-arm', 'agent-default', 'alpha'] : ['agent-default', 'alpha', 'hidden-arm']);
  expect(reportView([r]).board.standings[0].armId).toBe('alpha');
});

it('exports a selective site when a track lacks a visible comparison arm', () => {
  const a = sample('one', { a: '1', b: '0' }), b = sample('two', { a: '1' });
  b.trackId = b.provenance.track.id = 'other';
  const { data, board } = reportView([a, b], { metrics: 'horizonSurvived' });
  const html = publicationFiles([a, b], 'site', board, data).get('index.html')!.toString();
  const payload = JSON.parse(html.match(/id="observations">([^\n]*)<\/script>/)![1]);
  expect(payload.groups).toHaveLength(3);
  const other = payload.groups.find((g: { id: string }) => g.id?.startsWith('other'));
  expect(payload.selection.arms).toEqual(['a', 'b']);
  expect(payload.measurements[other.measurements]).toEqual([{ armId: 'a', metrics: { horizonSurvived: 1 }, deltas: {} }]);
});

it.each([['task-02', 'task-01', 'task-03'], ['task-03', 'task-02', 'task-01']])(
  'uses the executed branch prefix ending at %s then %s before %s regardless of JSON order', (first, second, target) => {
    const branch = (id: string, sha: string, reverse = false) => {
      const report = sample(id);
      report.provenance.branchedFrom = { runId: 'parent', armId: 'alpha', fromTaskId: target, decisionOverrideApplied: false };
      const before = 'a'.repeat(40);
      const tasks = {
        [first]: { preCommit: null, postCommit: before, status: 'passed' },
        [second]: { preCommit: before, postCommit: sha, status: 'passed' },
        [target]: { preCommit: null, postCommit: null, status: 'failed' },
      };
      report.provenance.taskCommits = { alpha: { seedCommit: null, onboardingCommit: null, lastMergedCommit: sha,
        tasks: reverse ? Object.fromEntries(Object.entries(tasks).reverse()) : tasks } };
      return report;
    };
    const original = branch('one', 'b'.repeat(40));
    const matched = (sha: string) => reportView([original, branch('two', sha.repeat(40), true)],
      { arms: ['alpha'], metrics: ['firstTryRate'] }).board.matched;
    expect.soft(matched('b')).toBe(true);
    expect(matched('c')).toBe(false);
  });

it('preserves small contributions in both statistics and selected means', async () => {
  const { summarize } = await import('../src/core/statistics.js');
  const values = [1e16, 1, 1];
  const reports = values.map((n, i) => {
    const r = sample('run' + i);
    r.arms.alpha.metrics![custom.id] = n;
    return r;
  });
  const expected = (1e16 + 2) / 3;
  expect.soft(summarize(values).mean).toBe(expected);
  expect.soft(summarize([1e16, 1, -1e16]).mean).toBe(1 / 3);
  expect.soft(summarize(values)).toEqual(summarize([...values].reverse()));
  expect(reportView(reports, { arms: 'alpha', metrics: custom.id }).data.arms[0].metrics[custom.id]).toBe(expected);
});

it('keeps mathematical ties neutral across rankings, deltas and LaTeX', () => {
  const reports = [.1, .2, .3].map((n, i) => {
    const r = sample('tie-' + i, { a: '1', b: '1' });
    r.metricsCatalog = [{ ...custom, tier: 'primary', direction: 'higher_better', format: 'percent' }];
    r.arms.a.metrics![custom.id] = n;
    r.arms.b.metrics![custom.id] = .2;
    return r;
  });
  const { data, board } = reportView(reports, { metrics: custom.id });
  expect.soft(data.arms[1].deltas[custom.id]).toBe(0);
  expect.soft(board.standings.map(s => s.armId)).toEqual(['a', 'b']);
  expect.soft(viewData(data, 'en').tables[0].rows[0].cells[1]).not.toContain('+0');
  expect(publicationFiles(reports, 'assets', board, data).get('leaderboard.tex')!.toString()).not.toContain('\\textbf{20');
});

it('disambiguates secondary arm collisions consistently across visible exports', async () => {
  const { singleData } = await import('../src/grader/portable-html.js');
  const { boardData } = await import('../src/grader/aggregate.js');
  const r = sample('one', { a: '1', b: '1', c: '1' });
  r.arms.c.displayName = 'Alpha (a)';
  const { data, board } = reportView([r], { metrics: 'firstTryRate,filesRead' });
  const names = viewData(data, 'en').tables[0].columns;
  expect.soft(new Set(names).size).toBe(3);
  expect.soft(singleData(r, 'en').tables[0].columns).toEqual(names);
  expect.soft(boardData(board, 'en').tables[0].columns).toEqual(names);
  expect(publishedObservations([r]).payload.groups[0].series.map((s: { displayName: string }) => s.displayName)).toEqual(names);
});

it('distinguishes identically labeled probes from separate tracks', () => {
  const reports = ['fast', 'slow'].map(id => {
    const r = sample(id, { a: '1' });
    r.trackId = r.provenance.track.id = id;
    r.metricsCatalog = [{ ...custom, id, unit: 'count', labelKey: 'Latency' }];
    r.arms.a.metrics![id] = 2;
    return r;
  });
  const { data } = reportView(reports, { metrics: 'fast,slow' });
  expect(viewData(data, 'en').tables[0].rows.map(r => r.label)).toEqual(['Latency (fast)', 'Latency (slow)']);
});

it('orders default controls independently of input permutations and nonlexical epoch keys', () => {
  const a = sample('a', { z: '01', b: '11' }), b = sample('b', { b: '11', z: '01' });
  for (const [i, r] of [a, b].entries()) {
    r.provenance.branchedFrom = { runId: 'parent', armId: 'b', fromTaskId: 'task-01', decisionOverrideApplied: false };
    const hash = 'c'.repeat(40);
    const tasks = {
      'task-01': { preCommit: i ? hash : null, postCommit: null, status: 'failed' },
      'task-02': { preCommit: null, postCommit: hash, status: 'passed' },
    };
    r.provenance.taskCommits = { b: { seedCommit: null, onboardingCommit: null,
      lastMergedCommit: null, tasks: i ? Object.fromEntries(Object.entries(tasks).reverse()) : tasks } };
    r.arms.b.epochs = [{ taskIds: ['task-02'] }, { taskIds: ['task-01'] }] as typeof r.arms.b.epochs;
  }
  expect(viewIndex([a]).arms.map(x => x.id)).toEqual(['z', 'b']);
  for (const reports of [[a, b], [b, a]]) {
    const { board, data } = reportView(reports, { metrics: 'firstTryRate' });
    expect.soft(board.matched).toBe(true);
    expect.soft(data.view.baseline).toBe('b');
    expect.soft(board.pairs[0].stats.delta).toBe(-.5);
    expect.soft(board.runIds).toEqual(reports.map(r => r.runId));
  }
});

it('orders primary metrics by definition across heterogeneous observations', () => {
  const a = sample('a', { a: '0', b: '1' }), b = sample('b', { b: '1', a: '0' });
  for (const [r, id] of [[a, 'z'], [b, 'a']] as const) {
    r.metricsCatalog = [{ ...custom, id, tier: 'primary', direction: 'higher_better' }];
    r.arms.a.metrics![id] = id === 'z' ? 2 : 1;
    r.arms.b.metrics![id] = id === 'z' ? 1 : 2;
  }
  b.metricsCatalog.push(standardMetrics.find(m => m.id === 'assertionPassRate')!);
  for (const reports of [[a, b], [b, a]]) {
    const { data, board } = reportView(reports, { metrics: 'a,z' });
    expect.soft(data.metricsCatalog.map(m => m.id)).toEqual(['a', 'z']);
    expect.soft(board.standings[0].armId).toBe('b');
    expect.soft(viewIndex(reports).metrics.at(-1)!.id).toBe('z');
  }
});

it.each([1, 2])('keeps integer observations exact across %i samples', count => {
  const reports = Array.from({ length: count }, (_, i) => {
    const r = sample('r' + i, { a: '1', b: '1' });
    r.metricsCatalog = [{ ...custom, tier: 'primary', direction: 'higher_better' }];
    r.arms.a.metrics![custom.id] = 2e15;
    r.arms.b.metrics![custom.id] = 2e15 + 1;
    return r;
  });
  const { data, board } = reportView(reports, { metrics: custom.id });
  expect.soft(data.arms[1].deltas[custom.id]).toBe(1);
  expect.soft(board.standings[0].armId).toBe('b');
  expect(publicationFiles(reports, 'assets', board, data).get('leaderboard.tex')!.toString()).toContain('\\textbf{2');
});

it('groups rounded means transitively without rounding individual observations', () => {
  const reports = ['one', 'two'].map(id => {
    const r = sample(id, { a: '1', b: '1', c: '1' });
    r.metricsCatalog = [{ ...custom, tier: 'primary', direction: 'higher_better', format: 'percent' }];
    for (const [i, arm] of Object.values(r.arms).entries()) arm.metrics![custom.id] = .5 + i * Number.EPSILON * 3;
    return r;
  });
  const { data, board } = reportView(reports, { metrics: custom.id });
  expect.soft(data.arms[2].deltas[custom.id]).toBe(0);
  expect.soft(board.standings.map(x => x.armId)).toEqual(['a', 'b', 'c']);
  expect.soft(publicationFiles(reports, 'assets', board, data).get('leaderboard.tex')!.toString()).not.toContain('\\textbf{50');
  expect(reportView([reports[0]], { metrics: custom.id }).board.standings[0].armId).toBe('c');
});

it('shares global labels with every unfiltered track tab', () => {
  const a = sample('one', { a: '1', b: '0' }), b = sample('two', { c: '1' });
  b.trackId = b.provenance.track.id = 'other';
  b.arms.c.displayName = 'Alpha (a)';
  const site = publicationFiles([a, b], 'site').get('index.html')!.toString();
  const { groups } = JSON.parse(site.match(/id="observations">([^\n]*)<\/script>/)![1]);
  const names = new Map(groups[0].series.map((s: { armId: string; displayName: string }) => [s.armId, s.displayName]));
  expect(names.get('a')).toBe('Alpha (a) (a)');
  for (const group of groups.slice(1)) for (const s of group.series) expect(s.displayName).toBe(names.get(s.armId));
});

it('resolves localized probe collisions after selecting German labels', () => {
  const r = sample('one', { a: '1' });
  const ms = standardMetrics.find(m => m.id === 'wallClockMs')!;
  r.metricsCatalog = [ms, { ...ms, id: 'timer', labelKey: 'Aufgabendauer' }];
  r.arms.a.metrics = { wallClockMs: 500, timer: 700 };
  const { data } = reportView([r], { metrics: 'wallClockMs,timer' });
  expect(viewData(data, 'de').tables[0].rows.map(row => row.label)).toEqual(['Aufgabendauer (wallClockMs)', 'Aufgabendauer (timer)']);
});

it('keeps distinct integer observations exact even with an intermediate fractional mean', () => {
  const reports = ['one', 'two'].map(id => {
    const r = sample(id, { a: '1', b: '1', c: '1' });
    r.metricsCatalog = [{ ...custom, tier: 'primary', direction: 'higher_better' }];
    r.arms.a.metrics![custom.id] = 2e15;
    r.arms.b.metrics![custom.id] = 2e15 + 1;
    r.arms.c.metrics![custom.id] = 2e15 + Number(id === 'two');
    return r;
  });
  const { data, board } = reportView(reports, { metrics: custom.id });
  expect(data.arms[1].deltas[custom.id]).toBe(1);
  expect(board.standings[0].armId).toBe('b');
});

it('uses distinct standing labels in publication task and regression rows', () => {
  const r = sample('one', { alpha: '10', beta: '01' });
  r.arms.alpha.displayName = r.arms.beta.displayName = 'Twin';
  const { board, payload } = publishedObservations([r]);
  const labels = new Map(board.standings.map(s => [s.armId, s.displayName]));
  expect(new Set(labels.values()).size).toBe(2);
  for (const a of payload.runs[0].arms) expect(a.name).toBe(labels.get(a.id));
});

it('counts resource observations in LaTeX when first pass is disabled', () => {
  const run = sample('one', { 'agent-default': '1' });
  run.disabledMetrics = ['firstTryRate'];
  const table = publicationFiles([run], 'assets').get('leaderboard.tex')!.toString();
  expect(table).toMatch(/Agent Default\s*&\s*1\s*&\s*---/);
});

it('uses the displayed workflow direction across all paired tables', async () => {
  const run = sample('one', { 'agent-default': '1', alpha: '0' });
  run.arms.alpha.displayName = 'agent-default';
  run.arms['agent-default'].displayName = 'alpha';
  const { data, board, payload } = publishedObservations([run]);
  const { boardData } = await import('../src/grader/aggregate.js');
  const label = 'alpha → agent-default';
  for (const tables of [viewData(data, 'en').tables, boardData(board, 'en').tables]) {
    expect.soft(tables.flatMap(t => t.rows.map(r => r.label))).toContain(label);
  }
  expect.soft(viewMarkdown(data, 'en')).toContain(label);
  expect.soft(payload.groups[0].pairs[0].label).toBe(label);
  const files = publicationFiles([run], 'assets', board, data);
  expect(files.get('paired-tests.tex')!.toString()).toContain('alpha $\\to$ agent-default');
});

it('disambiguates folded whitespace before reserving workflow suffixes', async () => {
  const { columnLabels } = await import('../src/grader/metric-model.js');
  const labels = columnLabels([{ armId: 'a', displayName: 'Team A' }, { armId: 'b', displayName: ' Team  A ' },
    { armId: 'c', displayName: 'Team A (a)' }]);
  expect([...labels.values()]).toEqual(['Team A (a) (a)', 'Team A (b)', 'Team A (a)']);
});

it('keeps selected run names and SVG legends aligned with visible columns', () => {
  const run = sample('one', { 'agent-default': '1', alpha: '0' });
  run.arms.alpha.displayName = 'Team  A';
  run.arms['agent-default'].displayName = 'Team A';
  const { board, data, payload } = publishedObservations([run]);
  const svg = publicationFiles([run], 'assets', board, data).get('horizon-survival.svg')!.toString();
  for (const id of ['alpha', 'agent-default']) {
    const name = 'Team A (' + id + ')';
    expect.soft(payload.runs[0].arms.find((a: { id: string }) => a.id === id).name).toBe(name);
    expect.soft(data.rows.find(row => row.armId === id)?.displayName).toBe(name);
    expect.soft(svg).toContain(name);
  }
});

it('removes unselected fork parents from the public reproduction manifest', () => {
  const report = sample('one', { public: '1', private: '0' });
  const forkedFrom = { id: 'private', officialDigest: 'd'.repeat(64) };
  report.provenance.workflows[0].forkedFrom = forkedFrom;
  const { board, data } = reportView([report], { arms: 'public', metrics: 'firstTryRate' });
  const pins = manifestOf(publicationFiles([report], 'assets', board, data)).sources[0].workflowPins;
  expect(pins).toEqual([{ id: 'public', sha256: 'c'.repeat(64) }]);
  expect(manifestOf(publicationFiles([report], 'assets')).sources[0].workflowPins[0].forkedFrom).toEqual(forkedFrom);
});

it('preserves distinct ordered pairs containing arrow characters', () => {
  const r = sample('pairs', { a: '1', b: '1', c: '1', d: '1' });
  Object.values(r.arms).forEach((arm, i) => { arm.displayName = ['Alpha → Beta', 'Gamma', 'Alpha', 'Beta → Gamma'][i]; });
  const pairs = fullSite(r).groups[0].pairs;
  expect(pairs).toHaveLength(6);
  expect(new Set(pairs.map((p: { label: string }) => p.label)).size).toBe(6);
});

it('stores only observed pair cells in both portable reports', async () => {
  const { boardData } = await import('../src/grader/aggregate.js');
  const runs = Array.from({ length: 8 }, (_, i) => sample('run-' + i,
    Object.fromEntries(Array.from({ length: 6 }, (_, j) => ['arm-' + i + '-' + j, '01']))));
  const { board, data } = reportView(runs, { metrics: 'firstTryRate' });
  const full = aggregate(runs);
  for (const [report, count] of [[boardData(full, 'en'), 120], [viewData(data, 'en'), board.pairs.length]] as const) {
    const rows = report.tables.find(t => t.heading === reportCatalog.en[0].pairedTests)!.rows;
    expect(rows).toHaveLength(count);
    expect(rows.reduce((n, r) => n + r.cells.length, 0)).toBe(count);
    expect(rows.every(r => r.cells.some(c => String(c).includes('95% CI')))).toBe(true);
  }
});

it('keeps distinct large fractional means in rank and comparison deltas', () => {
  const reports = ['one', 'two'].map(id => {
    const r = sample(id, { a: '1', b: '1' });
    r.metricsCatalog = [{ ...custom, tier: 'primary', direction: 'higher_better' }];
    r.arms.a.metrics![custom.id] = 2 ** 50;
    r.arms.b.metrics![custom.id] = 2 ** 50 + .5;
    return r;
  });
  const { data, board } = reportView(reports, { metrics: custom.id, baseline: 'a' });
  expect.soft(data.arms.find(a => a.armId === 'b')!.deltas[custom.id]).toBe(.5);
  expect(board.standings[0].armId).toBe('b');
});

it('keeps extreme metric labels compact in the SVG margin', () => {
  const r = sample('one');
  r.arms.alpha.metrics![custom.id] = 1e308;
  const { board, data } = reportView([r], { arms: ['alpha'], metrics: [custom.id] });
  const svg = publicationFiles([r], 'assets', board, data).get('metric-example.v1.svg')!.toString();
  const label = svg.match(/text-anchor="end">([^<]+)/)![1];
  expect(label.length).toBeLessThan(16);
  expect(label).toMatch(/308/);
});

it('formats selfReworkChurn as a percentage in unfiltered singleData HTML exports', async () => {
  const { singleData } = await import('../src/grader/portable-html.js');
  const data = singleData(publishedRun(), 'en');
  const analysis = data.tables.find(t => t.rows.some(r => r.metricId === 'selfReworkChurn'))!;
  const row = analysis.rows.find(r => r.metricId === 'selfReworkChurn')!;
  expect(row.cells).toEqual(['70%']);
});

it('avoids Markdown backslash escapes inside raw HTML summary tags in viewMarkdown', () => {
  const r = sample('md-summary', { plan_v2: '1' });
  r.arms.plan_v2.displayName = 'plan_v2 & <check>';
  r.metricsCatalog = [
    { id: 'bareTodos', tier: 'adapter_self_check', direction: 'neutral', labelKey: 'metric.bareTodos', unit: 'count', format: 'integer' },
  ];
  r.arms.plan_v2.metrics = { bareTodos: 2 };
  const { data } = reportView([r], { arms: ['plan_v2'], metrics: ['bareTodos'] });
  const md = exportView(data, 'md', 'en');
  expect(md).toContain('<summary>Workflow self-checks · plan_v2 &amp; &lt;check&gt;</summary>');
});

it('shows the empty-state notice in portable HTML blind review when only self-check tables are selected', () => {
  const r = sample('blind-empty', { plan_v2: '1' });
  r.metricsCatalog = [
    { id: 'bareTodos', tier: 'adapter_self_check', direction: 'neutral', labelKey: 'metric.bareTodos', unit: 'count', format: 'integer' },
  ];
  r.arms.plan_v2.metrics = { bareTodos: 2 };
  const { data } = reportView([r], { arms: ['plan_v2'], metrics: ['bareTodos'] });
  const html = exportView(data, 'html', 'en');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  type FakeNode = { tag: string; text: string; className: string; style: Record<string, string>; attrs: Record<string, string>;
    children: FakeNode[]; onclick?: () => void; append: (...items: FakeNode[]) => void; replaceChildren: () => void;
    setAttribute: (k: string, v: string) => void; classList: { toggle: (c: string) => void };
    set textContent(v: string); get textContent(): string };
  const make = (tag: string): FakeNode => {
    const node: FakeNode = {
      tag, text: '', className: '', style: {}, attrs: {}, children: [],
      append(...items) { this.children.push(...items); },
      replaceChildren() { this.children = []; },
      setAttribute(k, v) { this.attrs[k] = v; },
      classList: { toggle() {} },
      set textContent(v: string) { this.text = String(v); },
      get textContent() { return this.text; },
    };
    return node;
  };
  const main = make('main'), blind = make('button'), theme = make('button'), rootEl = make('html');
  const doc = {
    documentElement: rootEl,
    createElement: (tag: string) => make(tag),
    querySelector: (sel: string) => sel === '#blind' ? blind : sel === '#theme' ? theme : sel === 'main' ? main : null,
  };
  new Function('document', script)(doc);
  expect(main.children.some(c => c.tag === 'section')).toBe(true);
  blind.onclick!();
  expect(main.children.some(c => c.tag === 'section')).toBe(false);
  expect(main.children.some(c => c.tag === 'p' && c.text.length > 0)).toBe(true);
});

it('omits empty all-dash comparison grids when selected arms only observe self-check metrics', () => {
  const r1 = sample('only-self-check', { alpha: '1' });
  r1.metricsCatalog = [
    { id: 'bareTodos', tier: 'adapter_self_check', direction: 'neutral', labelKey: 'metric.bareTodos', unit: 'count', format: 'integer' },
  ];
  r1.arms.alpha.metrics = { bareTodos: 2 };
  const r2 = sample('other-probe', { beta: '1' });
  r2.metricsCatalog = [
    { id: 'customProbe', tier: 'diagnostic', direction: 'neutral', labelKey: 'Custom Probe', unit: 'count', format: 'integer' },
  ];
  r2.arms.beta.metrics = { customProbe: 5 };
  const { data } = reportView([r1, r2], { arms: ['alpha'], metrics: ['customProbe', 'bareTodos'] });
  const tables = viewData(data, 'en').tables;
  expect(tables.every(t => t.independent)).toBe(true);
  expect(tables).toHaveLength(1);
});
