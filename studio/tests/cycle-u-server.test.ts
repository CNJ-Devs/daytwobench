import fs from 'node:fs';
import http from 'node:http';
import { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { ModelStore } from '../src/core/models.js';
import { locked } from '../src/core/ownership-lock.js';
import { DEFAULT_PROFILE_ID, ProfileStore } from '../src/core/profiles.js';
import { provenance, verdictDigest, writeVerdictData } from '../src/core/provenance.js';
import type { VerdictReport } from '../src/core/types.js';
import { withRunOwner } from '../src/engine/detached.js';
import { loadExamManifest } from '../src/gate/exam-gate.js';
import { publicationDigests, renderMarkdownReport, reportDigest, reportLocales } from '../src/grader/report.js';
import { createStudioServer } from '../src/server/index.js';
import type { CatalogResponses } from '../src/server/responses.js';
import { makeTrack, runInput, ScriptedCodex, write } from './bench-fixture.js';

// These HTTP fixtures operate on saved publications only. Fail on any live Forge operation.
vi.mock('../src/forge/forge-cli.mjs', () => ({}));
vi.mock('../src/forge/runtime.js', () => ({}));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function fixture() {
  const workspace = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-http-'));
  onTestFinished(() => fs.rmSync(workspace, { recursive: true, force: true }));
  vi.stubEnv('HOME', path.join(workspace, 'personal'));
  const root = path.join(workspace, 'studio');
  const track = makeTrack(workspace);
  const mounted = path.join(track, 'tickets', '1.md');
  const studio = new ScriptedCodex().studio(root, path.dirname(track));
  const { server } = createStudioServer(root, { orchestrator: studio });
  // Drive the Node HTTP handler directly so an owner can hold the lock across a request.
  async function request(route: string, method = 'GET', body?: unknown) {
    const req = new http.IncomingMessage(new Socket());
    req.method = method;
    req.url = '/api/' + route;
    req.headers = { host: 'localhost', 'content-type': 'application/json' };
    if (body) req.push(Buffer.from(JSON.stringify(body)));
    req.push(null);
    const res = new http.ServerResponse(req);
    const end = vi.spyOn(res, 'end');
    await server.listeners('request')[0].call(server, req, res);
    return new Response(end.mock.calls[0][0] as string, { status: res.statusCode,
      headers: { 'content-type': String(res.getHeader('content-type')) } });
  }
  return { studio, root, track, mounted, request };
}

function publishedRun() {
  const api = fixture();
  const { studio, root, track, mounted } = api;
  const manifest = loadExamManifest(track);
  const state = studio.createRun(runInput);
  const { runId, trackId, trackVersion, trackDigest, harness, harnessDigest, config } = state;
  const dir = studio.store.runDir(runId);
  const folder = path.join(dir, 'verdict');
  const arm = state.arms['agent-default'], task = arm.tasks[0];
  state.status = arm.status = task.status = 'failed';
  state.hasVerdict = true;
  state.trackTitle = 'Review ' + mounted;
  task.lastMessage = 'First attempt';
  function publish() {
    const report: VerdictReport = {
      runId, trackId, trackVersion, trackDigest, trackTitle: state.trackTitle, harness, harnessDigest,
      schemaVersion: 1, metricsCatalog: [], arms: {}, profileId: config.profileId, isolationMode: state.isolationMode,
      model: config.model, reasoningEffort: config.reasoningEffort, oracleEnabled: config.oracleEnabled,
      agentTransport: state.agentTransport, optionalChecks: { ...state.optionalChecks },
      autoApproveEscalations: false, autoApprovedCount: 0, generatedAt: state.createdAt, audit: { status: 'PASS', checks: [] },
      provenance: provenance(state, manifest, dir, root),
    };
    report.provenance.reportDigests = publicationDigests(report);
    state.verdictSha256 = report.verdictSha256 = verdictDigest(report);
    writeVerdictData(folder, report);
    for (const locale of reportLocales) write(path.join(folder, 'REPORT.' + locale + '.md'), renderMarkdownReport(report, locale));
    studio.store.saveState(state);
    return report;
  }
  return { ...api, state, task, dir, folder, publish, run: 'runs/' + runId };
}

it('serves the verified JSON and every stored Markdown publication byte for byte', async () => {
  const { request, run, folder, mounted, publish } = publishedRun();
  const report = publish();
  const response = await request(run + '/verdict');
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('application/json');
  const json = await response.text();
  expect(json).toBe(fs.readFileSync(path.join(folder, 'results.json'), 'utf8'));
  expect(json).toContain(mounted);
  expect(verdictDigest(JSON.parse(json))).toBe(report.verdictSha256);
  for (const locale of reportLocales) {
    const markdown = await request(run + '/report/' + locale);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get('content-type')).toContain('text/markdown');
    const text = await markdown.text();
    expect(text).toBe(fs.readFileSync(path.join(folder, 'REPORT.' + locale + '.md'), 'utf8'));
    expect(reportDigest(text, report.verdictSha256!)).toBe(report.provenance.reportDigests![locale]);
  }
  expect(await (await request(run)).text()).not.toContain(mounted);
  fs.appendFileSync(path.join(folder, 'REPORT.en.md'), 'changed');
  expect((await request(run + '/report/en')).status).toBe(409);
  write(path.join(folder, 'results.json'), JSON.stringify({ ...report, trackTitle: 'Changed' }));
  const corrupted = await request(run + '/verdict');
  expect(corrupted.ok).toBe(false);
  expect(await corrupted.text()).not.toContain(mounted);
});

it('preserves mounted paths when the only profile edit is a name change', async () => {
  const { request, root, mounted } = fixture();
  const profiles = new ProfileStore(root);
  const base = profiles.get(DEFAULT_PROFILE_ID);
  const original = profiles.create({ ...base, id: 'editable-profile',
    router: { ...base.router, systemPrompt: 'Read ' + mounted }, owner: { ...base.owner, personaPrompt: mounted } });
  const listing: CatalogResponses['profile'] = await (await request('profiles')).json();
  const edited = listing.profiles.find(p => p.id === original.id)!;
  const response = await request('profiles/' + original.id, 'PUT', {
    ...edited, name: 'Renamed', expectedDigest: listing.profileDigests[original.id],
  });
  expect(response.status).toBe(200);
  expect(profiles.get(original.id)).toEqual({ ...original, name: 'Renamed' });
});

it('round-trips model defaults and choices without exposing private connection settings', async () => {
  const { request, root, mounted } = fixture();
  const models = new ModelStore(root);
  const model = models.create({ id: 'local-chat', runner: 'http-adapter', displayName: 'Local chat',
    endpoint: 'https://example.invalid/chat', apiKeyEnv: 'FIXTURE_API_KEY',
    paramsSchema: { type: 'object', properties: { source: { type: 'string', default: mounted, enum: [mounted, 'other'] } } } });
  const listing: CatalogResponses['model'] = await (await request('models')).json();
  const visible = listing.models.find(m => m.id === model.id)!;
  expect(visible).not.toHaveProperty('endpoint');
  expect(visible).not.toHaveProperty('apiKeyEnv');
  const updated = await request('models/' + model.id, 'PUT', {
    ...model, displayName: 'Renamed', paramsSchema: visible.paramsSchema, expectedDigest: visible.revision,
  });
  expect(updated.status).toBe(200);
  expect(models.resolve(model.id)).toEqual({ ...model, displayName: 'Renamed' });
});

it('rechecks skipped QA after the run owner publishes another verdict', async () => {
  const { request, run, state, studio, dir, publish } = publishedRun();
  publish();
  const grade = vi.spyOn(studio, 'grade').mockRejectedValue(new Error('Unexpected second grade'));
  let pending: Promise<Response>;
  await locked(path.join(dir, '.owner.lock'), async () => {
    pending = request(run + '/grade', 'POST', { runHandoffQa: true });
    await nextTurn();
    expect(grade).not.toHaveBeenCalled();
    state.optionalChecks.handoffQa = 'completed';
    publish();
  });
  expect((await pending!).status).toBe(409);
  expect(grade).not.toHaveBeenCalled();
  expect(studio.store.loadState(state.runId)?.verdictSha256).toBe(state.verdictSha256);
});

it('dispatches concurrent skipped-QA requests once and leaves the completed result intact', async () => {
  const { request, run, state, studio, publish, dir } = publishedRun();
  publish();
  expect(state.optionalChecks.handoffQa).toBe('skipped');
  const grade = vi.spyOn(studio, 'grade').mockImplementation((id, options, signal) =>
    withRunOwner(studio.store, id, 'grade', async () => {
      expect(options).toEqual({ runHandoffQa: true });
      await nextTurn();
      state.optionalChecks.handoffQa = 'completed';
      return publish();
    }, signal));
  const start = () => request(run + '/grade', 'POST', { runHandoffQa: true });
  const responses = await Promise.all([start(), start()]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
  expect((await start()).status).toBe(409);
  expect(grade).toHaveBeenCalledOnce();
  expect(fs.readdirSync(dir).filter(name => name.endsWith('.lock'))).toEqual([]);
  const completed = await (await request(run + '/verdict')).json();
  expect(completed.optionalChecks.handoffQa).toBe('completed');
  grade.mockResolvedValueOnce(completed);
  expect((await request(run + '/grade', 'POST', { preserveHandoffQa: true })).status).toBe(200);
  expect(grade.mock.calls.at(-1)?.[1]).toEqual({ preserveHandoffQa: true });
});

it('binds turns and diffs to the displayed attempt, including failed tasks without a commit', async () => {
  const { request, run, state, task, publish, studio } = publishedRun();
  const original = publish().verdictSha256;
  const urls = ['turns', 'diff'].map(kind => run + '/evidence/agent-default/task-01/' + kind);
  for (const url of urls) expect((await request(url + '?verdictSha256=' + original)).status).toBe(200);
  state.hasVerdict = false;
  delete state.verdictSha256;
  studio.store.saveState(state);
  for (const url of urls) {
    expect((await request(url + '?verdictSha256=' + original)).status).toBe(409);
    expect((await request(url)).status).toBe(404);
  }
  state.hasVerdict = true;
  state.resumedFrom = [{ armId: 'agent-default', taskId: task.taskId, timestamp: state.createdAt, full: false }];
  task.lastMessage = 'Second failed attempt';
  const failedAgain = publish().verdictSha256;
  for (const url of urls) {
    expect((await request(url + '?verdictSha256=' + original)).status).toBe(409);
    expect((await request(url + '?verdictSha256=' + failedAgain)).status).toBe(200);
  }
  task.postCommit = 'a'.repeat(40);
  const previous = publish().verdictSha256;
  task.lastMessage = 'Retried delivery';
  task.postCommit = 'b'.repeat(40);
  // A stale link must also conflict during the switch between publications.
  state.verdictSha256 = 'f'.repeat(64);
  studio.store.saveState(state);
  for (const url of urls) {
    expect((await request(url + '?postCommit=' + 'a'.repeat(40))).status).toBe(409);
    expect((await request(url + '?verdictSha256=' + previous)).status).toBe(409);
  }
  const current = publish().verdictSha256;
  for (const url of urls) {
    for (const query of ['verdictSha256=' + original, 'verdictSha256=' + previous, 'postCommit=' + 'a'.repeat(40),
      'postCommit=' + task.postCommit + '&postCommit=' + 'a'.repeat(40), 'verdictSha256=',
      'postCommit=' + task.postCommit + '&verdictSha256=' + previous, 'postCommit=' + 'a'.repeat(40) + '&verdictSha256=' + current]) {
      expect((await request(url + '?' + query)).status).toBe(409);
    }
    const bound = await request(url + '?postCommit=' + task.postCommit + '&verdictSha256=' + current);
    expect(bound.status).toBe(200);
    expect((await request(url + '?postCommit=' + task.postCommit)).status).toBe(200);
    expect(await bound.json()).toEqual(await (await request(url)).json());
  }
});

it('discards a bound response if a retry starts while reading turn history', async () => {
  const { request, run, state, task, publish, studio } = publishedRun();
  task.startedAt = state.createdAt;
  const digest = publish().verdictSha256;
  vi.spyOn(studio.store, 'taskEvents').mockImplementationOnce(() => {
    state.status = 'running';
    state.hasVerdict = false;
    delete state.verdictSha256;
    studio.store.saveState(state);
    return [];
  });
  const response = await request(run + '/evidence/agent-default/task-01/turns?verdictSha256=' + digest);
  expect(response.status).toBe(409);
  expect(await response.text()).not.toContain(task.lastMessage);
});
