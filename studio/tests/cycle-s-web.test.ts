import fs from 'node:fs';
import http from 'node:http';
import { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { agentCommand } from '../src/agent-cli.js';
import { CatalogError } from '../src/core/packs.js';
import * as pivot from '../src/core/pivot.js';
import { SetEditor } from '../src/core/set-editor.js';
import * as statistics from '../src/core/statistics.js';
import { LaunchRequestSchema, type VerdictReport } from '../src/core/types.js';
import * as workers from '../src/core/worker-channel.js';
import * as detached from '../src/engine/detached.js';
import * as gate from '../src/gate/exam-gate.js';
import * as results from '../src/grader/aggregate.js';
import { standardMetrics } from '../src/grader/metric-model.js';
import { portableHtml, singleData } from '../src/grader/portable-html.js';
import { staticSite } from '../src/grader/publication-site.js';
import { renderMarkdownReport, reportCatalog, reportLocales } from '../src/grader/report.js';
import { parseView } from '../src/grader/view-model.js';
import { exportView, reportView } from '../src/grader/view-output.js';
import { createStudioServer } from '../src/server/index.js';
import { makeTrack, reportIdentity, runInput, ScriptedCodex, trackId } from './bench-fixture.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function workspace() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-web-')));
  roots.push(root);
  return root;
}
function serve(recover = false) {
  const root = workspace();
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { server } = createStudioServer(root, { orchestrator: studio, detached: recover });
  // Dispatch real HTTP streams in process so each upload and disconnect is deterministic.
  const request = (route: string, method = 'POST') => {
    const req = new http.IncomingMessage(new Socket());
    req.url = '/api/' + route;
    req.method = method;
    req.headers = { host: 'localhost', 'content-type': 'application/json' };
    const res = new http.ServerResponse(req);
    const end = vi.spyOn(res, 'end');
    const pending = Promise.resolve().then(() => server.listeners('request')[0].call(server, req, res));
    const finish = async (body?: string) => {
      if (body) req.push(Buffer.from(body));
      req.push(null);
      await pending;
      return new Response(end.mock.calls[0]?.[0] as string, { status: res.statusCode });
    };
    return { req, res, finish, disconnect() { res.destroy(); res.emit('close'); } };
  };
  const post = (route: string, body: unknown) => request(route).finish(JSON.stringify(body));
  return { studio, root, request, post };
}

function sample(i: number, arms = ['arm-' + i]) {
  const trackId = 'set-' + i, probe = 'probe-' + i;
  return {
    ...reportIdentity(trackId), runId: 'run-' + i, trackId, trackTitle: trackId, model: 'fixture',
    audit: { status: 'PASS', checks: [] },
    metricsCatalog: [standardMetrics[0], { id: probe, labelKey: 'Probe ' + i, format: 'integer',
      tier: 'diagnostic', direction: 'neutral', unit: 'count' }],
    arms: Object.fromEntries(arms.map((armId, j) => [armId, {
      armId, displayName: 'Arm ' + armId, oracle: { exchanges: [] }, metrics: { [probe]: i, firstTryRate: j % 2 },
      delivery: { totalTasks: 1, firstTryPassed: j % 2,
        taskResults: { 'task-01': { passed: !!(j % 2), assertions: [] } } },
      cost: { benchmarkUsage: { uncachedInputTokens: 100, outputTokens: 20, totalTokens: 120 }, wallClockMs: 12 },
    }])),
  } as unknown as VerdictReport;
}

it('keeps sparse sites small at 64 and 256 distinct sets, workflows and probes', () => {
  const size = (n: number) => {
    const reports = Array.from({ length: n }, (_, i) => sample(i));
    const { data, board } = reportView(reports, { metrics: reports.map((_, i) => 'probe-' + i) });
    const html = staticSite(reports, board, data);
    expect(html).toContain('Probe ' + (n - 1));
    return Buffer.byteLength(html);
  };
  // Fail before allocating the full grid if the small case is already dense.
  const small = size(64);
  expect(small).toBeLessThan(1_000_000);
  const large = size(256);
  expect(large).toBeLessThan(5 * small);
  expect(large).toBeLessThan(4_000_000);
});

it.each(reportLocales)('keeps the %s reproduction JSON launchable and shows the effective budget separately', locale => {
  const report = sample(1);
  report.provenance.config = { ...runInput, reworkEnabled: true, maxReworkRounds: 1 };
  report.provenance.reworkBudget = { maxRounds: 2 };
  const text = renderMarkdownReport(report, locale);
  const block = text.split('**' + reportCatalog[locale][0].proofConfig + '**')[1].split('```');
  expect(LaunchRequestSchema.parse(JSON.parse(block[1]))).toEqual(report.provenance.config);
  expect(block[2].split('## 2.')[0]).toContain('2');
});

it.each(['csv', 'jsonl', 'html'] as const)('skips comparison work for CLI and HTTP %s exports', async format => {
  const { root, post } = serve();
  const report = sample(1, ['a', 'b', 'c']);
  // The second run has no selected arms but still affects setup and trust.
  const other = sample(2);
  other.model = 'different';
  other.audit.status = 'FAIL';
  const single = format === 'html';
  const reports = (single ? [report] : [report, other]).map(r => ({ ...r, suiteId: undefined }));
  const runs = reports.map(r => r.runId);
  vi.spyOn(results, 'selectReports').mockReturnValue(reports);
  const full = single ? portableHtml(singleData(report, 'en'), 'en') :
    results.exportTable(results.aggregate(reports), format);
  const view = { arms: ['a', 'b'], metrics: ['firstTryRate'] };
  const projection = reportView(reports, view).data;
  if (!single) expect(projection).toMatchObject({ matched: false, trust: 'custom_or_modified' });
  const filtered = exportView(projection, format, 'en');
  const pairs = vi.spyOn(statistics, 'pairedStats');
  const pivots = vi.spyOn(pivot, 'buildPivots');
  for (const focused of [false, true]) {
    if (focused && single) continue; // Selected HTML includes paired tests.
    const expected = focused ? filtered : full;
    const response = await post('export', { runs, format, single, view: focused ? view : undefined });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(expected);
    const out = path.join(root, String(focused) + '.' + format);
    await agentCommand([...single ? ['export-html'] : ['export-table', '--runs'], ...runs, '--out', out,
      ...focused ? ['--arms', 'a,b', '--metrics', 'firstTryRate'] : []], undefined, root);
    expect(fs.readFileSync(out, 'utf8')).toBe(expected);
  }
  expect(pairs).not.toHaveBeenCalled();
  expect(pivots).not.toHaveBeenCalled();
});

it('accepts the largest explicit view through the export body reader while keeping an upper bound', async () => {
  const { post } = serve();
  const ids = (n: number, length: number) => Array.from({ length: n }, (_, i) => ('x' + i).padEnd(length, 'x'));
  const view = parseView({ arms: ids(256 * 512, 64), metrics: ids(256 * 64 + 512, 80) });
  const payload = { runs: ids(256, 255), format: 'csv', view };
  expect(JSON.stringify(payload).length).toBeGreaterThan(2 * 1024 ** 2);
  // Missing evidence should be reported after parsing the entire valid selection.
  const response = await post('export', payload);
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ code: 'run_missing' });
  const oversized = await post('export', { ...payload, extra: 'x'.repeat(12 * 1024 ** 2) });
  expect(oversized.status).toBe(413);
  expect((await oversized.json()).code).toBe('error.body');
});

it('preserves only unchanged oversized fields from the verified imported set revision', async () => {
  const { root, request } = serve();
  const source = path.join(root, 'tracks', trackId);
  const dir = path.join(root, 'tracks', 'custom', trackId);
  fs.mkdirSync(path.dirname(dir));
  fs.renameSync(source, dir);
  const manifest = path.join(dir, 'exam.json');
  const raw = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  raw.description = 'x'.repeat(4097);
  raw.tasks[0].title = 'T'.repeat(513) + ' Bearer sample';
  fs.writeFileSync(manifest, JSON.stringify(raw));
  const editor = new SetEditor(root, path.join(root, 'tracks'));
  const draft = editor.read(trackId);
  await editor.write(draft, trackId);
  expect(editor.read(trackId).digest).toBe(draft.digest);
  const route = 'tracks/' + trackId;
  const preview = await (await request(route + '/draft', 'GET').finish()).json();
  expect(preview.tasks[0].title).toContain('[REDACTED]');
  const update = await request(route, 'PUT').finish(JSON.stringify({ ...preview, title: 'Updated' }));
  expect(update.status).toBe(200);
  const saved = editor.read(trackId);
  expect(saved).toMatchObject({ title: 'Updated', description: raw.description, tasks: [draft.tasks[0]] });
  await expect(editor.write(draft, trackId)).rejects.toMatchObject({ status: 409 });
  await expect(editor.write({ ...saved, description: raw.description + 'x' }, trackId)).rejects.toThrow();
  await expect(editor.write({ ...saved, tasks: [{ ...saved.tasks[0], title: 'Y'.repeat(513) }] }, trackId)).rejects.toThrow();
  await expect(editor.write({ ...saved, digest: undefined }, trackId)).rejects.toThrow();
  await expect(editor.write({ ...saved, seedIdentity: 'b'.repeat(64) }, trackId)).rejects.toMatchObject({ status: 409 });
  await expect(editor.write({ ...saved, trackId: 'new-set' })).rejects.toThrow();
});

it('does not retain an SSE subscription after a disconnect during worker recovery', async () => {
  const { studio, request } = serve(true);
  const { runId } = studio.createRun(runInput);
  const recovering = Promise.withResolvers<void>(), resume = Promise.withResolvers<boolean>();
  vi.spyOn(workers, 'workerRecord').mockReturnValue({ pid: 1, socketPath: '', startedAt: '', releaseId: '', cancelToken: '' });
  vi.spyOn(workers, 'hasWorker').mockReturnValue(false);
  vi.spyOn(detached, 'recoverWorker').mockImplementation(() => { recovering.resolve(); return resume.promise; });
  const stream = request('runs/' + runId + '/events', 'GET');
  await recovering.promise;
  stream.disconnect();
  resume.resolve(false);
  await stream.finish();
  try { expect(studio.store.listenerCount('run:' + runId)).toBe(0); }
  finally { stream.res.emit('close'); }
});

it('cleans up SSE timers even if the connection closes as the listener is installed', async () => {
  const { studio, request } = serve();
  const { runId } = studio.createRun(runInput);
  const channel = 'run:' + runId;
  const subscribe = studio.store.on.bind(studio.store);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const stream = request('runs/' + runId + '/events', 'GET');
    vi.spyOn(studio.store, 'on').mockImplementation((event, listener) => {
      const store = subscribe(event, listener);
      if (event === channel) stream.disconnect();
      return store;
    });
    await stream.finish();
    expect(studio.store.listenerCount(channel)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

function gradeServer() {
  const api = serve();
  const state = api.studio.createRun(runInput);
  state.status = 'failed';
  state.gateStatus = 'SKIPPED';
  state.arms['agent-default'].status = 'failed';
  api.studio.store.saveState(state);
  return { ...api, state, route: 'runs/' + state.runId + '/grade' };
}

it('rechecks run eligibility after a chunked grade upload', async () => {
  const { studio, state, route, request } = gradeServer();
  const grade = vi.spyOn(studio, 'grade').mockRejectedValue(new Error('Unexpected grade'));
  const upload = request(route);
  upload.req.push(Buffer.from('{'));
  await nextTurn();
  state.status = 'cancelled';
  studio.store.saveState(state);
  const response = await upload.finish('}');
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe('error.finishFirst');
  expect(grade).not.toHaveBeenCalled();
});

it('maps an owned grade eligibility conflict to the same finish-first response', async () => {
  const { studio, post, route } = gradeServer();
  vi.spyOn(studio, 'grade')
    .mockRejectedValueOnce(new CatalogError('Complete the run before grading.', 409))
    .mockRejectedValueOnce(new CatalogError('Evidence changed.', 409, 'error.localEvidence'));
  const response = await post(route, {});
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'error.finishFirst' });
  expect(await (await post(route, {})).json()).toMatchObject({ code: 'error.localEvidence' });
});

it('aborts full preflight before model work when its response closes', async () => {
  const { request } = serve();
  const checking = Promise.withResolvers<AbortSignal | undefined>(), resume = Promise.withResolvers<void>();
  let ranModel = false;
  vi.spyOn(gate, 'checkCatalogTrack').mockImplementation(async (_models, _dir, _id, _body, signal) => {
    checking.resolve(signal);
    await resume.promise;
    signal?.throwIfAborted();
    ranModel = true;
    throw new Error('Unexpected model work');
  });
  const check = request('tracks/' + trackId + '/gate');
  const pending = check.finish(JSON.stringify({ staticOnly: false }));
  const signal = await checking.promise;
  check.disconnect();
  resume.resolve();
  await pending;
  expect(ranModel).toBe(false);
  expect(signal?.aborted).toBe(true);
});
