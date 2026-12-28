import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { mcnemar, pairedStats, summarize } from '../src/core/statistics.js';
import { reportLocales } from '../src/grader/report.js';
import { exportReport } from '../src/grader/view-output.js';
import { aggregate, boardData, exportTable } from '../src/grader/aggregate.js';
import { agentCommand } from '../src/agent-cli.js';
import { taskEvidence } from '../src/server/task-evidence.js';
import { OperatorNotes } from '../src/core/operator-notes.js';
import { readVerdict } from '../src/core/bundle.js';
import type { VerdictReport } from '../src/core/types.js';
import { reportIdentity, makeTrack, runInput, ScriptedCodex, write } from './bench-fixture.js';

function report(id: string, track: string, matrix: Record<string, string>, trial = 1): VerdictReport {
  const identity = reportIdentity(track);
  const usage = { inputTokens: 90, cachedInputTokens: 30, uncachedInputTokens: 60,
    outputTokens: 30, reasoningOutputTokens: 0, totalTokens: 120 };
  return { ...identity, runId: id, trackId: track, model: 'alpha', audit: { status: 'PASS' }, provenance: {
    ...identity.provenance, config: { trial, trials: 3, cohortId: 'same' } },
    arms: Object.fromEntries(Object.entries(matrix).map(([armId, sequence]) => [armId, { armId, displayName: armId,
      cost: { wallClockMs: 1000, benchmarkUsage: usage, grandTotalUsage: usage },
      delivery: { firstTryPassed: sequence.split('1').length - 1, totalTasks: sequence.length,
        taskResults: Object.fromEntries([...sequence].map((v, i) => ['task-0' + (i + 1), { passed: v === '1' }])) } }])) } as unknown as VerdictReport;
}
it('labels aggregate HTML with benchmark arm tokens and excludes auxiliary requests', () => {
  const current = report('current', 'ledger', { a: '1', b: '0' });
  const cost = current.arms.a.cost;
  cost.benchmarkUsage = { ...cost.benchmarkUsage, inputTokens: 60, cachedInputTokens: 0, totalTokens: 90 };
  const board = aggregate([current]);
  const labels = {
    en: 'Benchmark arm tokens', ja: '実験群のトークン数', ko: '실험군 토큰 수',
    es: 'Tokens del grupo evaluado', de: 'Token der Versuchsgruppe', 'zh-CN': '参赛臂令牌数',
  };
  for (const lang of reportLocales) {
    const html = exportReport(board, undefined, 'html', lang);
    expect(html).toContain(JSON.stringify({ label: labels[lang], cells: [90, 120] }));
  }
});

it('uses the exact two-sided binomial tail and reproducible paired bootstrap with ties', () => {
  expect(mcnemar(0, 0)).toBe(1);
  expect(mcnemar(6, 0)).toBeCloseTo(0.03125, 12);
  expect(mcnemar(1, 9)).toBeCloseTo(22 / 1024, 12);
  expect(mcnemar(3000, 3000)).toBe(1);
  expect(mcnemar(3001, 2999)).toBeCloseTo(.989700, 4);
  expect(pairedStats([])).toBeNull();
  expect(pairedStats([[true, true], [false, false]])).toMatchObject({ p: 1, ci: [0, 0], significant: false });
  expect(pairedStats([[true, false], [false, true], [false, false]])).toEqual(pairedStats([[false, false], [false, true], [true, false]]));
  expect(summarize([1, 2, 3])).toEqual({ mean: 2, sd: 1 });
});
it('pairs only shared run tasks, pools tracks, lowers trust, and flags mixed configurations', () => {
  const a = report('r1', 'set1', { a: '111', b: '000' }), b = report('r2', 'set2', { a: '111', b: '000' }), c = report('r3', 'set3', { a: '0' });
  expect(Reflect.deleteProperty(c, 'provenance')).toBe(true);
  expect(c).not.toHaveProperty('provenance');
  expect(() => aggregate([a, b, c])).toThrow(/requires provenance/);
  c.provenance = reportIdentity('set3').provenance;
  c.audit.status = 'FAIL';
  c.model = 'beta';
  c.provenance.config.model = c.model;
  const result = aggregate([a, b, c]);
  expect(result.trust).toBe('custom_or_modified');
  expect(result.matched).toBe(false);
  expect(result.pairs).toEqual([expect.objectContaining({
    left: 'a', right: 'b', stats: expect.objectContaining({ n: 6, regressed: 6, ci: [-1, -1], significant: true }),
  })]);
  expect(result.standings[0].total).toBe(7);
  expect(result.differences).toEqual([]);
  expect(aggregate([a, b]).matched).toBe(true);
  expect(() => aggregate([a, a])).toThrow();
  c.arms.a.displayName = '=HYPERLINK("danger")';
  expect(exportTable(aggregate([c]), 'csv')).toContain("'=HYPERLINK");
});
it('separates track revisions in pivots, pairings and complete trial groups', () => {
  const a = report('a', 'ledger', { x: '1' }), b = report('b', 'ledger', { x: '0' }, 2);
  b.trackVersion = b.provenance.track.trackVersion = '0.1.0-rc.1';
  b.trackDigest = b.provenance.track.sha256 = 'e'.repeat(64);
  const board = aggregate([a, b]);
  expect(board).toMatchObject({ matched: false, differences: [] });
  expect(board.pivots!.trackId.columns).toEqual(['ledger@0.1.0', 'ledger@0.1.0-rc.1']);
  expect(board.pivots!.trackId.rows[0].cells.map(c => c?.passed)).toEqual([1, 0]);
  expect(aggregate([a, b, report('c', 'ledger', { x: '1' }, 3)]).standings[0].repeatability).toHaveLength(1);
  for (const key of ['trackVersion', 'trackDigest']) {
    const incomplete = structuredClone(a);
    Reflect.deleteProperty(incomplete, key);
    expect(() => aggregate([incomplete, b]), key).toThrow(/track identity/i);
  }
});

it('separates conflicting track digests in pivot columns and HTML details only when necessary', () => {
  const a = report('a', 'ledger', { x: '1' }), b = report('b', 'ledger', { x: '0' }, 2);
  expect(aggregate([a, b]).pivots!.trackId.columns).toEqual(['ledger@0.1.0']);
  b.trackDigest = b.provenance.track.sha256 = 'e'.repeat(64);
  const board = aggregate([a, b, report('c', 'orders', { x: '1' })]);
  const labels = ['ledger@0.1.0 · bbbbbbbb', 'ledger@0.1.0 · eeeeeeee', 'orders@0.1.0'];
  expect(board.pivots!.trackId.columns).toEqual(labels);
  expect(board.pivots!.trackId.rows[0].cells.map(cell => cell?.passed)).toEqual([1, 0, 1]);
  const detail = boardData(board, 'en').detail;
  for (const label of labels) expect(detail).toContain(label);
  expect(detail).not.toContain('orders@0.1.0 · bbbbbbbb');
  expect(exportReport(board, undefined, 'html', 'en')).toContain(detail);
});

it('requires complete trial groups, distinguishes repairs from regressions and omits unrelated revisions', () => {
  const r = [report('r1', 'x', { a: '110' }, 1), report('r2', 'x', { a: '101' }, 2), report('r3', 'x', { a: '111' }, 3)];
  expect(aggregate(r).standings[0].repeatability).toMatchObject([{ k: 1, passed: 7, total: 9 }, { k: 3, passed: 1, total: 3 }]);
  const partial = aggregate(r.slice(0, 2));
  expect(partial.standings[0].repeatability).toHaveLength(1);
  expect(partial.differences[0]).toMatchObject({ improvements: ['task-03'], regressions: ['task-02'] });
  expect(boardData(partial, 'zh-CN').trust).toContain('配置一致');
  r[1].provenance.track.sha256 = 'f'.repeat(64);
  expect(() => aggregate(r.slice(0, 2))).toThrow(/track identity/i);
  r[1].trackDigest = r[1].provenance.track.sha256;
  expect(aggregate(r.slice(0, 2))).toMatchObject({ matched: false, differences: [] });
});
it('loads only public turn events and attested Git ranges, and exports offline from selected or tagged immutable runs', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-export-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  try {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
    const { dir, report, state } = readVerdict(root, runId);
    const notes = new OperatorNotes(dir);
    notes.meta({ tags: ['candidate'] });
    notes.cells(state, { armId: 'agent-default', taskId: 'task-01', starred: true, note: 'Follow up' });
    const cli = (args: string[]) => agentCommand(args, undefined, root);
    expect(await cli(['aggregate', '--tag', 'candidate'])).toMatchObject({ runIds: [runId] });
    for (const format of ['csv', 'jsonl', 'html']) {
      const out = path.join(root, 'result.' + format);
      await cli(format === 'html' ? ['export-html', '--runs', runId, '--out', out] : ['export-table', runId, out, '--format', format]);
      const content = fs.readFileSync(out, 'utf8');
      expect(content).toContain(runId);
      expect(content).not.toContain(root);
      expect(content).not.toContain('Follow up');
    }
    const raw = path.join(dir, 'arms/agent-default/raw/task-01.jsonl');
    write(raw, [{ type: 'turn.started' }, { type: 'item.completed', item: { type: 'agent_message', text: 'Checking.' } },
      { type: 'item.completed', item: { type: 'reasoning', text: 'INTERNAL_TEXT' } },
      { type: 'item.completed',
        item: { type: 'command_execution', command: 'cat ' + root + '/ledger.mjs', exit_code: 0, aggregated_output: 'PRIVATE_OUTPUT' } },
      { type: 'turn.started' }, { type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } }].map(e => JSON.stringify(e)).join('\n'));
    const view = (kind: string) => taskEvidence(root, studio.store, runId, 'agent-default', 'task-01', kind);
    const turns = JSON.stringify(view('turns'));
    expect(turns).toContain('Checking.');
    expect(turns).toContain('"turn":2');
    expect(turns).not.toMatch(/INTERNAL_TEXT|PRIVATE_OUTPUT/);
    expect(turns).not.toContain(root);
    expect(view('diff')).toMatchObject({ diff: expect.stringContaining('+export const task1') });
    expect(readVerdict(root, runId).report.verdictSha256).toBe(report.verdictSha256);
    const task = state.arms['agent-default'].tasks[0];
    const head = task.headSha;
    task.headSha = 'b'.repeat(40);
    studio.store.saveState(state);
    expect(() => readVerdict(root, runId)).toThrow(/no longer matches/);
    expect(() => view('turns')).toThrow(/no longer matches/);
    await expect(cli(['aggregate', '--tag', 'candidate'])).rejects.toThrow();
    task.headSha = head;
    const tasks = state.arms['agent-default'].tasks;
    tasks.unshift({ ...task, preCommit: null });
    studio.store.saveState(state);
    expect(() => view('diff')).toThrow(/Duplicate task/);
    tasks.shift();
    task.preCommit = null;
    studio.store.saveState(state);
    expect(() => view('diff')).toThrow(/no longer matches/);
  } finally { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); }
}, 15000);

it('queues three independent trials, persists their shared cohort, and rejects unsupported repetition counts', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-trials-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  try {
    makeTrack(root);
    const { submitSuite } = await import('../src/engine/suite.js');
    const studio = new ScriptedCodex().studio(root);
    const { trackId, ...base } = runInput;
    const input = { ...base, trackIds: [trackId], concurrency: 1, cohortId: 'test-trials' };
    await expect(submitSuite(studio, { ...input, trials: 2 })).rejects.toThrow();
    const receipt = await submitSuite(studio, { ...input, trials: 3 });
    if (!('runIds' in receipt)) throw new Error('Not ready: ' + JSON.stringify(receipt));
    expect(receipt.cohortId).toBe('test-trials');
    expect(receipt.matrix[0]).toMatchObject({ trackId, trackVersion: '0.1.0', trackDigest: receipt.entries[0].trackDigest });
    expect(receipt.entries.map(e => e.trial)).toEqual([1, 2, 3]);
    for (const entry of receipt.entries) expect(entry).toMatchObject({
      trackId, trackVersion: '0.1.0', trackDigest: studio.store.loadState(entry.runId)!.trackDigest,
    });
    await vi.waitFor(() => expect(studio.store.listRuns().filter(r => r.hasVerdict)).toHaveLength(3), { timeout: 45000, interval: 100 });
    const board = await agentCommand(['aggregate', '--cohort-id', 'test-trials'], undefined, root);
    expect(board).toMatchObject({ rows: receipt.runIds.map(() => ({ suiteId: receipt.suiteId })) });
    expect(board).toMatchObject({ matched: true, standings: [{ runs: 3, repeatability: [{ k: 1, total: 3 }, { k: 3, total: 1, passed: 1 }] }] });
  } finally { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); }
}, 60000);

it.each(['snapshot', 'second member', 'receipt', 'track replacement'])('does not retain a partial launch on failure during %s', async point => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-publish-'));
  try {
    makeTrack(root);
    const { submitSuite } = await import('../src/engine/suite.js');
    const studio = new ScriptedCodex().studio(root);
    const { store } = studio;
    const existing = studio.createRun(runInput);
    const prior = fs.readFileSync(store.statePath(existing.runId));
    const rename = fs.renameSync;
    let members = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((before, after) => {
      const file = String(after);
      if (point === 'snapshot' && file.includes('/models/')) throw new Error('snapshot write failed');
      if (point === 'second member' && file.endsWith('/state.json') && ++members === 2) throw new Error('member write failed');
      if (point === 'receipt' && file.includes('/suites/')) throw new Error('receipt write failed');
      return rename(before, after);
    });
    const execute = vi.spyOn(studio, 'executeRun');
    if (point === 'track replacement') {
      // Replace the input between the matrix gate and the first snapshot without bumping its version.
      const create = studio.createRuns.bind(studio);
      vi.spyOn(studio, 'createRuns').mockImplementation((inputs, metadata, commit) => {
        fs.appendFileSync(path.join(studio.trackDir(runInput.trackId), 'exam.json'), '\n');
        return create(inputs, metadata, commit);
      });
    }
    if (point === 'snapshot') expect(() => studio.createRun(runInput)).toThrow('snapshot write failed');
    else {
      const { trackId, ...config } = runInput;
      const error = point === 'track replacement' ? 'changed during preflight' : 'write failed';
      await expect(submitSuite(studio, { ...config, trackIds: [trackId], trials: 3 })).rejects.toThrow(error);
    }
    expect(execute).not.toHaveBeenCalled();
    expect(fs.readFileSync(store.statePath(existing.runId))).toEqual(prior);
    expect(store.listRuns().map(r => r.runId)).toEqual([existing.runId]);
    expect(fs.readdirSync(store.runsRoot)).toEqual([existing.runId]);
  } finally { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); }
});

it('publishes queue membership once and retains the whole suite after the receipt becomes visible', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-publish-'));
  try {
    makeTrack(root);
    const { submitSuite } = await import('../src/engine/suite.js');
    const studio = new ScriptedCodex().studio(root);
    const { trackId, ...config } = runInput;
    const visible: number[] = [];
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((before, after) => {
      rename(before, after);
      if (String(after).endsWith('/state.json')) visible.push(studio.store.listRuns().length);
      if (String(after).includes('/suites/')) throw new Error('interrupted after publication');
    });
    await expect(submitSuite(studio, { ...config, trackIds: [trackId], trials: 3, concurrency: 2 }))
      .rejects.toThrow('interrupted after publication');
    expect(visible).toEqual([0, 0, 0]);
    const runs = studio.store.listRuns();
    expect(runs).toHaveLength(3);
    const file = studio.store.suitePath(runs[0].suiteId!);
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(receipt.parallel).toBe(2);
    expect(runs.map(r => r.runId).sort()).toEqual(receipt.runIds.sort());
    for (const run of runs) expect(run).toMatchObject({
      suiteId: receipt.suiteId, status: 'created', config: { concurrency: 1 },
    });
  } finally { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); }
});

it('never removes another directory swapped into a failed run reservation', () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-reserve-'));
  try {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const other = path.join(root, 'other');
    const sentinel = 'retain this directory';
    write(path.join(other, 'harness.json'), sentinel);
    vi.spyOn(studio.store, 'saveState').mockImplementationOnce(state => {
      const dir = studio.store.runDir(state.runId);
      fs.renameSync(dir, path.join(root, 'original'));
      fs.renameSync(other, dir);
      throw new Error('directory changed');
    });
    expect(() => studio.createRun(runInput)).toThrow('directory changed');
    const [id] = studio.store.runIds();
    expect(fs.readFileSync(path.join(studio.store.runDir(id), 'harness.json'), 'utf8')).toBe(sentinel);
  } finally { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); }
});

it('pivots task-weighted rates and lowest trust across sets, models and PO profiles, keeping absent cells empty', () => {
  const a = report('a', 'earth', { one: '10', two: '11' }), b = report('b', 'venus', { one: '1111' }), c = report('c', 'earth', { one: '0' });
  b.model = 'bravo'; a.profileId = 'direct'; b.profileId = 'direct'; c.profileId = 'open';
  c.provenance.trust = 'custom_or_modified';
  const grid = aggregate([a, b, c]).pivots!;
  expect(grid.trackId.columns).toEqual(['earth@0.1.0', 'venus@0.1.0']);
  expect(grid.model.columns).toEqual(['alpha', 'bravo']);
  expect(grid.profile.columns).toEqual(['direct', 'open']);
  const first = grid.trackId.rows.find(r => r.armId === 'one')!;
  expect(first.cells[0]).toMatchObject({ rate: 1 / 3, total: 3, trust: 'custom_or_modified' });
  expect(first.cells[1]).toMatchObject({ rate: 1, passed: 4 });
  expect(grid.model.rows.find(r => r.armId === 'two')!.cells[1]).toBeNull();
  expect(grid.profile.rows.find(r => r.armId === 'one')!.cells[0]).toMatchObject({ passed: 5, total: 6 });
});

it('plans every track × model × profile exactly once and keeps cell-specific defaults and exclusions', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-matrix-'));
  try {
    const dir = makeTrack(root);
    const second = path.join(root, 'tracks', 'other');
    fs.cpSync(dir, second, { recursive: true });
    const exam = JSON.parse(fs.readFileSync(path.join(dir, 'exam.json'), 'utf8'));
    write(path.join(second, 'exam.json'), JSON.stringify({ ...exam, trackId: 'other', languages: ['python'] }));
    const { planSuite, submitSuite } = await import('../src/engine/suite.js');
    const { workflowExample } = await import('../src/core/workflow-example.js');
    const studio = new ScriptedCodex().studio(root);
    const custom = await studio.workflows.createDraft({ ...workflowExample, compatibility: { languages: ['js'] } });
    const body = { arms: ['agent-default', custom.id], trackIds: ['ledger-fixture', 'other'], modelIds: ['gpt-6.3-astra', 'small-fixture'],
      profileIds: ['strict-po', 'busy-founder'], trials: 3, model: 'gpt-6.3-astra', modelParams: { reasoningEffort: 'persistent' } };
    const blocked = await submitSuite(studio, body);
    expect(blocked.started).toBe(false);
    expect(studio.store.listRuns()).toEqual([]);
    const plan = await planSuite(studio, { ...body, skipIncompatibleArms: true });
    expect(plan).toMatchObject({ ready: true, requestedRuns: 24, eligibleRuns: 24, started: false });
    expect(new Set(plan.matrix.map(r => [r.trackId, r.model, r.profileId].join('/'))).size).toBe(8);
    for (const row of plan.matrix) {
      expect(row.trackVersion).toBe('0.1.0');
      expect(row.skipped).toHaveLength(row.trackId === 'other' ? 1 : 0);
      expect(row.config.modelParams).toEqual(row.model === body.model ? body.modelParams : undefined);
    }
    const bad = await planSuite(studio, { ...body, modelIds: ['unknown'], skipIncompatibleArms: true });
    expect(bad.ready).toBe(false);
    expect(bad.matrix.every(r => r.findings.some(f => f.code === 'model_missing'))).toBe(true);
    await expect(planSuite(studio, { ...body, modelIds: ['same', 'same'] })).rejects.toThrow();
    await expect(planSuite(studio, { ...body, modelIds: [] })).rejects.toThrow();
    await expect(planSuite(studio, { ...body, profileIds: Array.from({ length: 30 }, (_, i) => 'p' + i) })).rejects.toThrow(/256/);
    expect((await planSuite(studio, { arms: ['agent-default'], trackIds: ['ledger-fixture'] })).requestedRuns).toBe(1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('runs an actual matrix queue and keeps a distinct run and PO snapshot for every combination', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-matrix-'));
  try {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const { submitSuite } = await import('../src/engine/suite.js');
    const { trackId, ...config } = runInput;
    const receipt = await submitSuite(studio, { ...config, trackIds: [trackId], modelIds: ['gpt-6.3-astra', 'gpt-6.2-sol'],
      profileIds: ['strict-po', 'collaborative-tl'], concurrency: 2 });
    if (!('runIds' in receipt)) throw new Error('Matrix did not start.');
    expect(receipt.entries).toHaveLength(4);
    await vi.waitFor(() => expect(studio.store.listRuns().filter(s => s.hasVerdict)).toHaveLength(4), { timeout: 20000 });
    for (const entry of receipt.entries) {
      const state = studio.store.loadState(entry.runId)!;
      expect(state.config.model).toBe(entry.model);
      expect(state.profile?.id).toBe(entry.profileId);
      expect(state.suiteId).toBe(receipt.suiteId);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('keeps independent suites separate even when the same cohort repeats', () => {
  const trials = (suiteId: string) => [1, 2, 3].map(n =>
    ({ ...report(suiteId + n, 'ledger', { a: '1' }, n), suiteId }));
  const a = trials('suite-a'), b = trials('suite-b');
  const all = aggregate([...a, ...b]);
  expect.soft(all.rows[0]).toMatchObject({ suiteId: 'suite-a' });
  expect.soft(all.standings[0].repeatability).toContainEqual({ k: 3, passed: 2, total: 2, rate: 1 });
  expect(aggregate([a[0], b[1], b[2]]).standings[0].repeatability).toHaveLength(1);
});

it('compares transport and the execution and grading engine identities independently', () => {
  const a = report('a', 'ledger', { a: '1' });
  a.provenance.execution = { releaseId: 'execution', engineDigest: '1'.repeat(64), version: '0.1.0' };
  const b = structuredClone(a);
  b.runId = 'b';
  expect(aggregate([a, b]).matched).toBe(true);
  b.agentTransport = 'app-server';
  expect.soft(aggregate([a, b]).matched).toBe(false);
  b.agentTransport = a.agentTransport;
  b.provenance.releaseId = 'other';
  expect.soft(aggregate([a, b]).matched).toBe(false);
  b.provenance.releaseId = a.provenance.releaseId;
  b.provenance.engineDigest = '2'.repeat(64);
  expect.soft(aggregate([a, b]).matched).toBe(false);
  b.provenance.engineDigest = a.provenance.engineDigest;
  b.provenance.execution!.releaseId = 'later';
  expect(aggregate([a, b]).matched).toBe(false);
});

it('excludes disabled passPowerK trials without changing independent first pass observations', () => {
  const trials = [1, 2, 3].map(n => report('r' + n, 'ledger', { a: n === 2 ? '0' : '1' }, n));
  trials[1].disabledMetrics = ['passPowerK'];
  expect(aggregate(trials).standings[0]).toMatchObject({ total: 3, passed: 2,
    repeatability: [{ k: 1, total: 2, passed: 2, rate: 1 }] });
  for (const r of trials) r.disabledMetrics = ['passPowerK'];
  expect(aggregate(trials).standings[0]).toMatchObject({ rate: 2 / 3, repeatability: [] });
});

it('keeps a singleton mean without inventing a sample deviation', async () => {
  const { publicationFiles } = await import('../src/grader/publication.js');
  const runs = [report('r1', 'ledger', { a: '10' })];
  expect.soft(summarize([.5])).toEqual({ mean: .5, sd: null });
  expect.soft(boardData(aggregate(runs), 'en').tables[0].rows[1].cells).toEqual(['50.0%']);
  expect(publicationFiles(runs, 'assets').get('leaderboard.tex')!.toString().split('\n').find(l => l.startsWith('a &')))
    .toContain(' & 50.0\\% \\\\');
});

it('mirrors the paired bootstrap interval when reversing the two runs', () => {
  const a = report('a', 'ledger', { alpha: '1000000' }), b = report('b', 'ledger', { alpha: '0111000' });
  const forward = aggregate([a, b]).differences[0], reverse = aggregate([b, a]).differences[0];
  expect(reverse.improvements).toEqual(forward.regressions);
  expect(reverse.stats).toMatchObject({ improved: 1, regressed: 3, p: forward.stats.p, delta: -forward.stats.delta,
    ci: [-forward.stats.ci[1], -forward.stats.ci[0]] });
});

it('mirrors the paired bootstrap interval when the arm order changes', () => {
  const pairs: [boolean, boolean][] = [[true, false], [false, true], [false, true], [false, true],
    [false, false], [false, false], [true, true]];
  const forward = pairedStats(pairs)!, reverse = pairedStats(pairs.map(([a, b]) => [b, a]))!;
  expect(reverse.ci).toEqual([-forward.ci[1], -forward.ci[0]]);
  expect(reverse.delta).toBe(-forward.delta);
  expect(reverse.p).toBe(forward.p);
});

it('keeps the smallest representable two-sided McNemar tail', () => {
  expect(mcnemar(1075, 0)).toBe(Number.MIN_VALUE);
});

it('launch consistency ignores ineffective external harness effort in setup identity', async () => {
  const { resultRows } = await import('../src/grader/aggregate.js');
  const setup = (reasoningEffort: 'low' | 'high') => {
    const row = report('r', 'set', { a: '1' });
    row.harness = 'opencode';
    row.reasoningEffort = reasoningEffort;
    Object.assign(row.provenance.config, { reasoningEffort });
    return resultRows(row)[0].setup;
  };
  expect(setup('low')).toBe(setup('high'));
});

it('separates runs with different recorded seed commits', () => {
  const first = report('one', 'ledger', { a: '1' }), second = report('two', 'ledger', { a: '0' });
  for (const [i, current] of [first, second].entries()) {
    current.provenance.taskCommits = { a: { seedCommit: String(i + 1).repeat(40), onboardingCommit: null, lastMergedCommit: null, tasks: {} } };
  }
  expect(aggregate([first, second])).toMatchObject({ matched: false, differences: [] });
});

it('orders tied arm IDs by code unit and keeps historical row names', async () => {
  const { viewIndex } = await import('../src/grader/view-model.js');
  const first = report('first', 'ledger', { a_b: '1', a0: '1' });
  const second = report('second', 'ledger', { a_b: '1', a0: '1' });
  first.metricsCatalog = second.metricsCatalog = [];
  first.arms.a_b.displayName = 'Zulu';
  second.arms.a_b.displayName = 'Alpha';
  for (const list of [[first, second], [second, first]]) {
    const board = aggregate(list);
    expect.soft(board.standings.map(a => a.armId)).toEqual(['a0', 'a_b']);
    expect.soft(board.standings.find(a => a.armId === 'a_b')?.displayName).toBe('Alpha');
    expect.soft(board.rows.filter(r => r.armId === 'a_b').map(r => r.displayName)).toEqual(list.map(r => r.arms.a_b.displayName));
    expect.soft(viewIndex(list).arms.find(a => a.id === 'a_b')?.displayName).toBe('Alpha');
  }
});

it('distinguishes truncated SVG legend labels', async () => {
  const { figure, graphSeries } = await import('../src/grader/publication-figures.js');
  const current = report('single', 'ledger', { 'review-fast': '1', 'review-strict': '0' });
  current.provenance.taskCommits = {};
  for (const arm of Object.values(current.arms)) arm.displayName = 'Standard agent review with ' + arm.armId;
  const svg = figure('pareto', graphSeries([current], aggregate([current])));
  const labels = Array.from(svg.matchAll(/<text x="716"[^>]*>([^<]+)</g), m => m[1]);
  expect(new Set(labels).size).toBe(2);
});

it('does not pool repeated trials across seed commits', () => {
  const reports = [1, 2, 3].map(n => {
    const row = report('r' + n, 'ledger', { a: '1' }, n);
    row.provenance.taskCommits = { a: { seedCommit: String(n).repeat(40), onboardingCommit: null, lastMergedCommit: null, tasks: {} } };
    return row;
  });
  expect(aggregate(reports).standings[0].repeatability.map(r => r.k)).toEqual([1]);
});

it('limits paired lookups to workflows coexisting within runs', () => {
  const runs = Array.from({ length: 36 }, (_, i) => report('r' + i, 'ledger', {
    ['solo-' + i + '-a']: '1', ['solo-' + i + '-b']: '0',
  }));
  const get = Map.prototype.get;
  let lookups = 0;
  const spy = vi.spyOn(Map.prototype, 'get').mockImplementation(function(this: Map<unknown, unknown>, key) {
    if (this.size === 2 && typeof key === 'string' && key.startsWith('solo-')) lookups++;
    return get.call(this, key);
  });
  let board;
  try { board = aggregate(runs); } finally { spy.mockRestore(); }
  expect(board.pairs).toHaveLength(runs.length);
  expect(lookups).toBeLessThan(100 * runs.length);
});

it('preserves shared pinned seed identity for a queued arm stopped before repo initialization in pass^k', () => {
  const sharedSeed = 'a'.repeat(40);
  const suiteReports = ['s1', 's2'].flatMap(suiteId => [1, 2, 3].map(trial => {
    const stopped = suiteId === 's2' && trial === 3;
    const row = report(`${suiteId}-t${trial}`, 'ledger', { a: stopped ? '0' : '1' }, trial) as VerdictReport & { suiteId?: string };
    row.suiteId = suiteId;
    if (stopped) {
      row.arms.a.unstarted = true;
      row.arms.a.exitReason = 'stopped_by_operator';
    }
    row.provenance.taskCommits = {
      a: { seedCommit: stopped ? null : sharedSeed, onboardingCommit: null, lastMergedCommit: null, tasks: {} },
    };
    return row;
  }));
  const board = aggregate(suiteReports);
  expect(board.standings[0].repeatability).toMatchObject([
    { k: 1, passed: 5, total: 6 },
    { k: 3, passed: 1, total: 2, rate: 0.5 },
  ]);
});

it('keeps board.matched true when a queued arm is stopped before repository initialization', () => {
  const sharedSeed = 'a'.repeat(40);
  const multi = report('r-multi', 'ledger', { a: '1', b: '0' }, 1);
  multi.arms.b.unstarted = true;
  multi.arms.b.exitReason = 'stopped_by_operator';
  multi.provenance.taskCommits = {
    a: { seedCommit: sharedSeed, onboardingCommit: null, lastMergedCommit: null, tasks: {} },
    b: { seedCommit: null, onboardingCommit: null, lastMergedCommit: null, tasks: {} },
  };
  expect(aggregate([multi]).matched).toBe(true);
});

it('guards columnLabels against missing or non-string displayName values', async () => {
  const { columnLabels } = await import('../src/grader/metric-model.js');
  const labels = columnLabels([
    { armId: 'arm-missing', displayName: undefined as unknown as string },
    { armId: 'arm-num', displayName: 42 as unknown as string },
    { armId: 'arm-ok', displayName: 'Healthy Arm' },
  ]);
  expect(labels.get('arm-missing')).toBe('arm-missing');
  expect(labels.get('arm-num')).toBe('arm-num');
  expect(labels.get('arm-ok')).toBe('Healthy Arm');
});

it('includes an operator-stopped unstarted arm in two-run differences when siblings share the seed commit', () => {
  const sharedSeed = 'a'.repeat(40);
  const r1 = report('r-1', 'ledger', { a: '1', b: '0' }, 1);
  r1.arms.b.unstarted = true;
  r1.arms.b.exitReason = 'stopped_by_operator';
  r1.provenance.taskCommits = {
    a: { seedCommit: sharedSeed, onboardingCommit: null, lastMergedCommit: null, tasks: {} },
    b: { seedCommit: null, onboardingCommit: null, lastMergedCommit: null, tasks: {} },
  };
  const r2 = report('r-2', 'ledger', { a: '1', b: '1' }, 2);
  r2.provenance.taskCommits = {
    a: { seedCommit: sharedSeed, onboardingCommit: null, lastMergedCommit: null, tasks: {} },
    b: { seedCommit: sharedSeed, onboardingCommit: null, lastMergedCommit: null, tasks: {} },
  };
  const board = aggregate([r1, r2]);
  expect(board.matched).toBe(true);
  expect(board.differences.find(d => d.armId === 'b')).toMatchObject({
    left: 'r-1', right: 'r-2', armId: 'b', improvements: ['task-01'], regressions: [],
  });
});

it('scopes judgeReasoningEffort per model cell in planSuite when judgeModel follows the agent model', async () => {
  const { BenchOrchestrator } = await import('../src/engine/orchestrator.js');
  const { ModelStore } = await import('../src/core/models.js');
  const { planSuite } = await import('../src/engine/suite.js');
  const { makeTrack } = await import('./bench-fixture.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-suite-judge-effort-'));
  try {
    makeTrack(root);
    const models = new ModelStore(root);
    models.create({
      id: 'high-only-agent', displayName: 'High Only Agent', runner: 'codex-cli',
      paramsSchema: {
        type: 'object', additionalProperties: false,
        properties: { reasoningEffort: { type: 'string', enum: ['high', 'xhigh'], default: 'high' } },
      },
    });
    models.create({
      id: 'small-only-agent', displayName: 'Small Only Agent', runner: 'codex-cli',
      paramsSchema: {
        type: 'object', additionalProperties: false,
        properties: { reasoningEffort: { type: 'string', enum: ['medium', 'low'], default: 'medium' } },
      },
    });
    const studio = new BenchOrchestrator(root);
    const plan = await planSuite(studio, {
      trackIds: ['ledger-fixture'],
      arms: ['agent-default'],
      model: 'high-only-agent',
      modelIds: ['high-only-agent', 'small-only-agent'],
      handoffQaEnabled: true,
      judgeReasoningEffort: 'high',
      dryRun: true,
    });
    expect(plan.ready).toBe(true);
    const small = plan.matrix.find(cell => cell.model === 'small-only-agent')!;
    expect(small.ready).toBe(true);
    expect(small.config.judgeReasoningEffort).toBeUndefined();
    const high = plan.matrix.find(cell => cell.model === 'high-only-agent')!;
    expect(high.config.judgeReasoningEffort).toBe('high');

    // Scalar reasoningEffort must not leak across modelIds, and omitting base.model
    // with modelIds clears agent-specific overrides unless judgeModel is pinned.
    const scalarPlan = await planSuite(studio, {
      trackIds: ['ledger-fixture'],
      arms: ['agent-default'],
      model: 'high-only-agent',
      reasoningEffort: 'high',
      modelIds: ['high-only-agent', 'small-only-agent'],
      handoffQaEnabled: true,
      judgeReasoningEffort: 'high',
      dryRun: true,
    });
    expect(scalarPlan.ready).toBe(true);
    expect(scalarPlan.matrix.find(cell => cell.model === 'small-only-agent')!.config.reasoningEffort).toBeUndefined();
    expect(scalarPlan.matrix.find(cell => cell.model === 'high-only-agent')!.config.reasoningEffort).toBe('high');

    const implicitModel = await planSuite(studio, {
      trackIds: ['ledger-fixture'],
      arms: ['agent-default'],
      model: 'high-only-agent',
      reasoningEffort: 'xhigh',
      handoffQaEnabled: true,
      dryRun: true,
    });
    expect(implicitModel.ready).toBe(true);
    expect(implicitModel.matrix[0].config.reasoningEffort).toBe('xhigh');

    const omittedBase = await planSuite(studio, {
      trackIds: ['ledger-fixture'],
      arms: ['agent-default'],
      modelIds: ['high-only-agent'],
      reasoningEffort: 'xhigh',
      modelParams: { reasoningEffort: 'xhigh' },
      judgeReasoningEffort: 'xhigh',
      handoffQaEnabled: true,
      dryRun: true,
    });
    expect(omittedBase.ready).toBe(true);
    expect(omittedBase.matrix[0].config.reasoningEffort).toBeUndefined();
    expect(omittedBase.matrix[0].config.modelParams).toBeUndefined();
    expect(omittedBase.matrix[0].config.judgeReasoningEffort).toBeUndefined();

    const pinnedJudge = await planSuite(studio, {
      trackIds: ['ledger-fixture'],
      arms: ['agent-default'],
      modelIds: ['small-only-agent'],
      reasoningEffort: 'xhigh',
      modelParams: { reasoningEffort: 'xhigh' },
      judgeModel: 'high-only-agent',
      judgeReasoningEffort: 'xhigh',
      handoffQaEnabled: true,
      dryRun: true,
    });
    expect(pinnedJudge.ready).toBe(true);
    expect(pinnedJudge.matrix[0].config.reasoningEffort).toBeUndefined();
    expect(pinnedJudge.matrix[0].config.modelParams).toBeUndefined();
    expect(pinnedJudge.matrix[0].config.judgeReasoningEffort).toBe('xhigh');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
