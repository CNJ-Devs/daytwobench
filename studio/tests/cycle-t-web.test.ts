import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { ModelStore } from '../src/core/models.js';
import { verdictDigest } from '../src/core/provenance.js';
import { draftJson, SetEditor } from '../src/core/set-editor.js';
import { emptyUsage, LaunchRequestSchema, type VerdictReport } from '../src/core/types.js';
import { publicationFiles } from '../src/grader/publication.js';
import { publicationDigests, renderMarkdownReport, reportCatalog, reportDigest, reportLocales } from '../src/grader/report.js';
import { exportFromReports, exportView, reportView } from '../src/grader/view-output.js';
import { makeTrack, reportIdentity, runInput, ScriptedCodex, trackId } from './bench-fixture.js';

function workspace() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-web-')));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

it.each(['  Ledger  ', ' LedgerPulse Mini '])('preserves minified manifest bytes on an unchanged save of "%s"', async title => {
  const root = workspace();
  const source = makeTrack(root);
  const tracks = path.dirname(source);
  const dir = path.join(tracks, 'custom', trackId);
  fs.mkdirSync(path.dirname(dir));
  fs.renameSync(source, dir);
  const file = path.join(dir, 'exam.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.title = title;
  if (title.includes('Mini')) {
    raw.description = 'x'.repeat(4097);
    raw.tasks[0].title = '  Export Bearer sample  ';
  }
  const bytes = JSON.stringify(raw);
  fs.writeFileSync(file, bytes);
  const editor = new SetEditor(root, tracks);
  const draft = editor.read(trackId);
  const preview = JSON.parse(draftJson(draft));
  await editor.write(preview, trackId);
  expect(editor.read(trackId).digest).toBe(draft.digest);
  expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  await editor.write({ ...preview, title: 'Revised' }, trackId);
  expect(editor.read(trackId)).toMatchObject({ title: 'Revised', tasks: draft.tasks, description: draft.description });
});

function scored(run: number, values: Record<string, [number, number]>) {
  const set = 'set-' + run;
  return {
    ...reportIdentity(set), runId: 'run-' + run, trackId: set, trackTitle: set, model: 'fixture',
    audit: { status: 'PASS', checks: [] },
    metricsCatalog: Object.keys(values).map(id => ({
      id, labelKey: id, format: 'integer', tier: 'primary', direction: 'higher_better', unit: 'count',
    })),
    arms: Object.fromEntries(['a', 'b'].map((armId, i) => [armId, {
      armId, displayName: armId, oracle: { exchanges: [] },
      metrics: Object.fromEntries(Object.entries(values).map(([id, pair]) => [id, pair[i]])),
      delivery: { totalTasks: 1, firstTryPassed: 1, taskResults: { 'task-01': { passed: true, assertions: [] } } },
      cost: { benchmarkUsage: emptyUsage(), wallClockMs: 1 },
    }])),
  } as unknown as VerdictReport;
}

const large = 7_000_000_000_000_002;
it('keeps adjacent integer means, deltas and the published winner exact over three runs', () => {
  const runs = [1, 2, 3].map(i => scored(i, { score: [large, large + 1] }));
  const { board, data } = reportView(runs, { metrics: ['score'] });
  expect.soft(data.arms.map(a => a.metrics.score)).toEqual([large, large + 1]);
  expect.soft(data.arms[1].deltas.score).toBe(1);
  expect.soft(board.standings.map(a => a.armId)).toEqual(['b', 'a']);
  const tex = publicationFiles(runs, 'assets', board, data).get('leaderboard.tex')!.toString();
  expect(tex).toContain('\\textbf{7,000,000,000,000,003');
});

it('compares fractional integer means before rounding their display values', () => {
  const runs = [0, 0, 1].map((step, i) => scored(i, { score: [large, large + step] }));
  const { board, data } = reportView(runs, { metrics: ['score'] });
  expect.soft(data.arms[1].deltas.score).toBe(1 / 3);
  expect.soft(board.standings[0].armId).toBe('b');
  expect.soft(() => JSON.stringify(data)).not.toThrow();
  const reversed = reportView(runs.toReversed(), { metrics: ['score'], baseline: 'b' });
  expect(reversed.data.arms[1].deltas.score).toBe(-1 / 3);
});

it('rounds ordinary fractional means and deltas only once', () => {
  const runs = [1, 2, 2].map((value, i) => scored(i, { score: [0, value] }));
  const { data } = reportView(runs, { metrics: ['score'] });
  expect(data.arms[1].metrics.score).toBe(5 / 3);
  expect(data.arms[1].deltas.score).toBe(5 / 3);
});

it('keeps a signed delta precise across the full range of safe observations', () => {
  const runs = [2, 2, 3].map((value, i) => scored(i, { score: [Number.MIN_SAFE_INTEGER, value] }));
  // The exact difference is 9007199254740993 + 1/3, just above a rounding midpoint.
  for (const baseline of ['a', 'b']) {
    const { data } = reportView(runs, { metrics: ['score'], baseline });
    expect(data.arms[1].deltas.score).toBe(baseline === 'a' ? 9_007_199_254_740_994 : -9_007_199_254_740_994);
  }
});

it.each([1, 2])('compares %i observation(s) against three without inventing a delta', count => {
  const runs = [0, 0, 1].map((step, i) => scored(i, { score: [-7e15, -7e15 - step] }));
  for (const r of runs.slice(count)) delete r.arms.a.metrics!.score;
  for (const r of runs) r.metricsCatalog[0].direction = 'lower_better';
  const { board, data } = reportView(runs, { metrics: 'score' });
  expect(data.arms[1].deltas).not.toHaveProperty('score');
  expect(board.standings[0].armId).toBe('b');
});

it('omits unobserved JSONL keys while preserving zeroes and the full CSV header', () => {
  const runs = [scored(1, { left: [0, 1] }), scored(2, { right: [2, 3] })];
  const spec = { metrics: ['left', 'right'] };
  const { data } = reportView(runs, spec);
  const text = exportView(data, 'jsonl', 'en');
  expect(text).toBe(exportFromReports(runs, spec, 'jsonl', 'en', false));
  const lines = text.trim().split('\n').map(row => JSON.parse(row));
  expect(lines[0]['metric.left']).toBe(0);
  expect(lines[0]).not.toHaveProperty(['metric.right']);
  expect(lines[3]).not.toHaveProperty(['metric.left']);
  expect(lines[3]['metric.right']).toBe(3);
  const csv = exportView(data, 'csv', 'en').trim().split('\r\n');
  expect(csv[0]).toMatch(/,metric\.left,metric\.right$/);
  expect(csv[1]).toMatch(/,"0",""$/);
  expect(csv[4]).toMatch(/,"","3"$/);
});

it('exports all 256 two-workflow sets with 64 distinct full-length probes each as sparse JSONL', () => {
  function exportSets(count: number) {
    const reports = Array.from({ length: count }, (_, run) => scored(run,
      Object.fromEntries(Array.from({ length: 64 }, (_, i) => [('probe-' + run + '-' + i).padEnd(80, 'x'), [i, i + 1]]))));
    const metrics = reports.flatMap(r => r.metricsCatalog.map(d => d.id));
    return exportFromReports(reports, { metrics }, 'jsonl', 'en', false);
  }
  // Stop a dense implementation before it tries to allocate a string larger than Node permits.
  expect(exportSets(8).length).toBeLessThan(150_000);
  const text = exportSets(256);
  expect(text.length).toBeLessThan(5_000_000);
  const lines = text.trim().split('\n');
  expect(lines).toHaveLength(512);
  for (const line of lines) {
    const row = JSON.parse(line);
    expect(row.selectedMetrics).toBe(16_384);
    expect(Object.keys(row).filter(key => key.startsWith('metric.'))).toHaveLength(64);
  }
});

it('relaunches the Seatbelt model without reasoning levels from all six reports, preserving the verdict', () => {
  const root = workspace();
  makeTrack(root);
  new ModelStore(root).create({ id: 'basic-cli', runner: 'codex-cli', displayName: 'Basic',
    paramsSchema: { type: 'object', properties: {} } });
  const studio = new ScriptedCodex().studio(root);
  const { config } = studio.createRun({ ...runInput, model: 'basic-cli', judgeModel: 'gpt-6.3-astra' });
  expect(config).toMatchObject({ modelParams: {}, reasoningEffort: 'persistent', isolationMode: 'seatbelt' });
  const report = scored(1, { score: [1, 2] });
  report.model = config.model;
  report.provenance.config = { ...config };
  report.provenance.reportDigests = publicationDigests(report);
  report.verdictSha256 = verdictDigest(report);
  const { reasoningEffort, ...expected } = config;
  for (const locale of reportLocales) {
    const markdown = renderMarkdownReport(report, locale);
    expect(reportDigest(markdown, report.verdictSha256)).toBe(report.provenance.reportDigests[locale]);
    const block = markdown.split('**' + reportCatalog[locale][0].proofConfig + '**')[1].split('```')[1];
    const launch = LaunchRequestSchema.parse(JSON.parse(block));
    expect.soft(launch, locale).toEqual(expected);
    expect(studio.createRun(launch).config).toEqual(config);
  }
  expect(report.provenance.config.reasoningEffort).toBe(reasoningEffort);
  expect(verdictDigest(report)).toBe(report.verdictSha256);
});

it('keeps explicitly applied and legacy configured effort in reproduction JSON', () => {
  const report = scored(1, { score: [1, 2] });
  for (const modelParams of [undefined, { reasoningEffort: 'high' }]) {
    report.provenance.config = { ...runInput, reasoningEffort: 'high', modelParams };
    expect(renderMarkdownReport(report, 'en')).toContain(JSON.stringify(report.provenance.config, null, 2));
  }
});
