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
