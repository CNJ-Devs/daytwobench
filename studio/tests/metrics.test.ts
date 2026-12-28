import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { viewIndex } from '../src/grader/view-model.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { analyzeRepoDocsAndAnchors, commitAllChanges, initRepoFromSeed, isActiveDocument } from '../src/core/git.js';
import { emptyUsage, ExamManifestSchema, type VerdictReport } from '../src/core/types.js';
import { hashDir } from '../src/core/hash.js';
import { privateFields } from '../src/core/public-output.js';
import { redactValue } from '../src/core/codex-home.js';
import { loadExamManifest, loadReplayManifest, runExamGate } from '../src/gate/exam-gate.js';
import { parseProbe, MetricCatalog, ProbeList } from '../src/grader/metrics.js';
import { graderWorker } from '../src/grader/worker.js';
import { verdictDigest } from '../src/core/provenance.js';
import { exportBundle, readVerdict, verifyBundle } from '../src/core/bundle.js';
import { checksums, encoded, encodeArchive, readArchive } from '../src/core/evidence-archive.js';
import { publicationDigests, renderMarkdownReport, reportCatalog, reportLocales } from '../src/grader/report.js';
import { createStudioServer } from '../src/server/index.js';
import { makeTrack, runInput, ScriptedCodex, write } from './bench-fixture.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-metrics-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('symmetric document scopes', () => {
  it('counts referenced review annotations once per active source line', () => {
    const seed = path.join(root, 'seed'), repo = path.join(root, 'repo');
    const tag = (name: string, ref: string) => `@${name} ${ref}`;
    const note = tag('review-note', 'R-2');
    const line = `// ${tag('issue', 'T-1')} ${note} ${note}`;
    write(path.join(seed, 'src/main.ts'), [
      '// ' + tag('other', 'R-1'), line, '// ' + tag('review-note', ''),
      '// ' + tag('review-note', 'lowercase'), '// ' + tag('review-notes', 'R-3'),
    ].join('\n'));
    write(path.join(seed, 'research/example.ts'), line);
    initRepoFromSeed(seed, repo);
    expect(analyzeRepoDocsAndAnchors(repo).reviewNotes).toEqual(['src/main.ts:2: ' + line]);
  });
  it('counts exact Git paths including whitespace, quotes, and non-ASCII characters', () => {
    const seed = path.join(root, 'seed'), repo = path.join(root, 'repo');
    const names = [' leading.md', 'docs/操作指南.md', 'docs/quoted"file.md', 'line\nbreak.md'];
    for (const name of names) write(path.join(seed, name), 'active\n\nsecond');
    initRepoFromSeed(seed, repo);
    expect(analyzeRepoDocsAndAnchors(repo)).toMatchObject({ trackedFilesTotal: names.length, activeMdLines: 8 });
  });
  it('matches only active content regardless of the workflow layout', () => {
    const ignored = [
      '.config/notes.txt', 'deep/.private/readme.md', 'Archive/facts.md', 'tmp/ARCHIVE/rules.md',
      'research/proposal.md', 'docs/research/test.md', 'workflow-spec/x.md', 'specs/x.md', 'adr/x.md', 'plans/x.md', 'rfcs/x.md', 'package/adr/history.txt',
      ...['workflows', 'adr', 'decisions', 'plans', 'rfcs', 'specs', 'design', 'notes', 'tasks', 'history'].map(s => 'docs/' + s + '/x.md'),
      'CHANGELOG.md', 'sub/HISTORY.md', 'DECISIONS.md', 'docs/notes.MD',
    ];
    const visible = ['README.md', 'docs/operations.md', 'docs/design-guide.md', 'src/plan.ts', 'archive-v2/service.ts',
      ' leading space.md', 'docs/操作指南.md', 'docs/quoted"file.md', 'line\nbreak.md'];
    for (const file of ignored) expect(isActiveDocument(file), file).toBe(false);
    const seed = path.join(root, 'docs-seed'), repo = path.join(root, 'repo');
    for (const file of [...visible, ...ignored]) write(path.join(seed, file), 'STALE_RULE');
    initRepoFromSeed(seed, repo);
    const rules = {
      seededDriftTokens: ['STALE_RULE'], retiredTokens: ['RULE', 'STALE'], activeTokens: ['ACTIVE', 'RULE', 'RULE\nSTALE'],
    };
    const stats = analyzeRepoDocsAndAnchors(repo, rules);
    expect(stats.remainingSeededDriftHits).toEqual(visible.map(s => s + ': STALE_RULE').sort());
    expect(stats.retiredTokenHits).toEqual(visible.sort().flatMap(s => [s + ': RULE', s + ': STALE']));
    expect(stats.activeTokenMissing).toEqual(['ACTIVE']);
    expect(analyzeRepoDocsAndAnchors(null, rules).activeTokenMissing).toEqual([]);
  });
});

describe('track-defined probes', () => {
  it.each([
    { value: '1' }, { value: Infinity }, { value: 1, id: 'other' }, { value: 0.1, format: 'integer' },
    { value: 2, format: 'percent' }, { value: 2, tier: 'diagnostic', direction: 'higher_better' },
    { value: 1, labelKey: 'metric.bareTodos' }, { value: 3, extra: 'unexpected' },
    { value: 1, unit: '../bad' }, { value: 0, labelKey: '__proto__' },
  ])('rejects invalid probe results %#', data => {
    expect(() => parseProbe('latency', data)).toThrow(/Invalid metric probe/);
  });
  it('rejects probe names that the credential filter masks while preserving token counts', () => {
    for (const id of ['token', 'secret', 'api_key', 'X-Auth', 'Authorization', 'cookie', 'client-password']) {
      expect(redactValue({ [id]: 1 })[id]).toBe('[REDACTED]');
      expect.soft(ProbeList.safeParse([{ id, script: 'probe.mjs' }]).success, id).toBe(false);
      expect.soft(() => parseProbe(id, 1), id).toThrow();
      expect.soft(() => parseProbe('local', { value: 1, labelKey: id }), id).toThrow();
    }
    const counts = { totalTokens: 7, uncachedInputTokens: 4, routerTokens: 3 };
    expect(redactValue(counts)).toEqual(counts);
  });
  it('rejects reserved probe IDs in live and replayed manifests', async () => {
    const dir = makeTrack(root);
    const exam = loadExamManifest(dir);
    expect(privateFields.has('threadId')).toBe(true);
    for (const id of ['epochMeanTokens', 'citationValidityRate', ...privateFields]) {
      const metricProbes = [{ id, script: 'grading.mjs' }];
      expect(ProbeList.safeParse(metricProbes).success).toBe(false);
      expect(() => ExamManifestSchema.parse({ ...exam, metricProbes })).toThrow(/Probe IDs cannot replace/);
      expect(() => parseProbe(id, 1)).toThrow(/Invalid metric probe/);
      expect(() => parseProbe('local', { value: 1, labelKey: id })).toThrow(/Invalid metric probe/);
      write(path.join(dir, 'exam.json'), JSON.stringify({ ...exam, metricProbes }));
      const proof = { id: exam.trackId, trackVersion: exam.trackVersion, sha256: hashDir(dir) };
      await expect(loadReplayManifest(dir, proof)).rejects.toThrow(/Probe IDs cannot replace/);
    }
  });
  it('rejects reserved probe IDs and labels in otherwise consistent evidence bundles', async () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
    const { report } = readVerdict(root, runId);
    const archive = path.join(root, 'probes.tar.gz');
    exportBundle(root, runId, archive);
    const items = readArchive(archive);
    const manifest = JSON.parse(items.get('manifest.json')!.toString());
    for (const [id, labelKey] of [
      ['session', 'custom.session'], ['epochMeanTokens', 'custom.tokens'], ['citationCheck', 'citationValidityRate'],
      ['threadId', 'custom.session'], ['session', 'threadId'], ['token', 'localCount'], ['local', 'secret'],
    ]) {
      const copy = structuredClone(report);
      copy.metricsCatalog.push({ ...parseProbe('local', 1).descriptor, id, labelKey });
      copy.arms['agent-default'].metrics![id] = 1;
      copy.provenance.reportDigests = publicationDigests(copy);
      copy.verdictSha256 = verdictDigest(copy);
      items.set('results.json', encoded(copy));
      items.set('provenance.json', encoded(copy.provenance));
      for (const lang of reportLocales) items.set('REPORT.' + lang + '.md', Buffer.from(renderMarkdownReport(copy, lang)));
      items.set('manifest.json', encoded({ ...manifest, files: checksums(items) }));
      fs.writeFileSync(archive, encodeArchive(items));
      const valid = id === 'session' && labelKey === 'custom.session';
      expect(await verifyBundle(archive), id + '/' + labelKey).toMatchObject({ status: valid ? 'VERIFIED' : 'TAMPERED', valid });
    }
  });
  it('blocks aliases of built-in labels and ambiguous duplicate labels', () => {
    expect(() => parseProbe('metric.firstTryRate', 1)).toThrow(/Invalid metric probe/);
    const catalog = new MetricCatalog();
    catalog.add(parseProbe('fast', { value: 1, labelKey: 'custom.duration' }));
    expect(() => catalog.add(parseProbe('slow', { value: 3, labelKey: 'custom.duration' }))).toThrow(/Duplicate/);
  });
  it('compares probe fields independently of optional IDs and explicit defaults', () => {
    const catalog = new MetricCatalog();
    catalog.add(parseProbe('latency', 4));
    expect(() => catalog.add(parseProbe('latency', {
      value: 5, id: 'latency', labelKey: 'latency', unit: 'count', format: 'decimal',
    }))).not.toThrow();
    expect(() => catalog.add(parseProbe('latency', { value: 5, labelKey: 'other' }))).toThrow(/differs/);
  });
  it('requires identical metadata across arms', () => {
    const catalog = new MetricCatalog();
    catalog.add(parseProbe('latency', 4));
    expect(() => catalog.add(parseProbe('latency', { value: 5, unit: 'ms' }))).toThrow(/differs/);
  });
  it('bounds distinct probes without double-counting observations from multiple arms', () => {
    const catalog = new MetricCatalog();
    for (let i = 0; i < 64; i++) catalog.add(parseProbe('example' + i, i));
    expect(() => catalog.add(parseProbe('example0', 7))).not.toThrow();
    expect(() => catalog.add(parseProbe('overflow', 0))).toThrow(/Too many metric probes/);
  });
  it('blocks duplicate, reserved, missing, linked and traversing probe scripts', async () => {
    const dir = makeTrack(root);
    const manifest = loadExamManifest(dir);
    const probe = { id: 'latency', script: 'grading.mjs' };
    for (const metricProbes of [[probe, probe], [{ ...probe, id: 'bareTodos' }],
      [{ ...probe, id: 'constructor' }], [{ ...probe, id: 'metric.firstTryRate' }]]) {
      expect(ExamManifestSchema.safeParse({ ...manifest, metricProbes }).success).toBe(false);
    }
    fs.symlinkSync('grading.mjs', path.join(dir, 'linked.mjs'));
    for (const script of ['missing.mjs', '../other.mjs', 'linked.mjs']) {
      write(path.join(dir, 'exam.json'), JSON.stringify({ ...manifest, metricProbes: [{ ...probe, script }] }));
      expect((await runExamGate(dir, { skipLlmGate: true })).status).toBe('BLOCKED');
    }
  });
  it('rejects results for the wrong task and contradictory cleanup results at the worker boundary', async () => {
    const dir = makeTrack(root, 2);
    const manifest = loadExamManifest(dir);
    manifest.graders.cleanupScript = 'grading.mjs';
    write(path.join(dir, 'grading.mjs'), `
      export const runTaskAssertions = ({ evaluatedAtTaskId }) =>
        [{ id: 'a', taskId: evaluatedAtTaskId, passed: true, message: 'private detail' }];
      export const runCleanupCheck = () => ({ passed: true, findings: ['private detail'] });
    `);
    const worker = graderWorker(dir, manifest);
    const repoDir = path.join(dir, manifest.seedDir);
    await expect(worker.runTaskAssertions({ repoDir, taskId: 'task-01', evaluatedAtTaskId: 'task-02' }))
      .rejects.toThrow(/^Invalid assertion results\.$/);
    await expect(worker.runCleanupCheck({ repoDir })).rejects.toThrow(/^Invalid cleanup results\.$/);
  });
  it('keeps the original and evaluated task identifiers distinct, validates fault status and isolates probes', async () => {
    const dir = makeTrack(root, 2);
    const manifest = loadExamManifest(dir);
    write(path.join(dir, 'exam.json'), JSON.stringify({ ...manifest,
      metricProbes: [{ id: 'exportCount', script: 'probe.mjs' }, { id: 'disabledProbe', script: 'disabled.mjs' }],
      disabledMetrics: ['disabledProbe', 'reworkRounds'],
    }));
    write(path.join(dir, 'probe.mjs'), `import fs from 'node:fs';
      export function runMetricProbe({repoDir,id}) {
        try { fs.writeFileSync(repoDir + '/forbidden','x'); return {value:'unexpected write'}; } catch {}
        return {id, value:2, tier:'diagnostic', format:'integer', unit:'exports'};
      }`);
    write(path.join(dir, 'disabled.mjs'), 'throw new Error("A disabled probe ran");');
    write(path.join(dir, 'grading.mjs'), `import fs from 'node:fs';
      export function runTaskAssertions({repoDir,taskId,evaluatedAtTaskId}) {
        const commit = fs.readFileSync(repoDir+'/ledger.mjs','utf8').includes('task2') ? 'task-02':'task-01';
        return [{id:'timeline',taskId,message:'commit identity',passed: evaluatedAtTaskId===commit && taskId <= commit}];
      }
      export function runFaultInjection() {
        return ['caught','missed','unmatched','error'].map(status => ({id:status, status, caught:status==='caught', description:status, details:''}));
      }`);
    const studio = new ScriptedCodex().studio(root);
    const run = studio.createRun({ ...runInput, disabledMetrics: ['trackedFilesDelta'] });
    const state = await studio.executeRun(run.runId);
    expect(state.status, state.error ?? '').toBe('completed');
    const output = path.join(studio.store.runDir(run.runId), 'verdict');
    const report = JSON.parse(fs.readFileSync(path.join(output, 'results.json'), 'utf8')) as VerdictReport;
    expect(report.schemaVersion).toBe(1);
    const arm = report.arms['agent-default'];
    expect(arm.delivery).toMatchObject({ regressionTotal: 1, regressionFailures: 0, firstTryPassed: 2 });
    expect(arm.metrics).toMatchObject({ exportCount: 2, firstTryRate: 1, faultDetectionRate: 0.5,
      faultErrors: 1, unmatchedFaults: 1, testCountDrops: 0, bareTodos: 0, commitTrailerCompliance: 1 });
    expect(new Set(report.metricsCatalog!.map(m => m.tier))).toEqual(new Set(['primary', 'efficiency', 'diagnostic', 'adapter_self_check']));
    expect(report.metricsCatalog!.map(m => m.id).sort()).toEqual(Object.keys(arm.metrics!).sort());
    for (const metric of ['disabledProbe', 'reworkRounds', 'trackedFilesDelta', 'commandsFailed', 'cleanupPassed']) {
      expect(arm.metrics).not.toHaveProperty(metric);
    }
    expect(report.metricsCatalog!.find(m => m.id === 'testCountDrops')).toMatchObject({ tier: 'primary', direction: 'lower_better' });
    expect(report.metricsCatalog!.filter(m => m.tier === 'diagnostic').every(m => m.direction === 'neutral')).toBe(true);
    for (const locale of reportLocales) {
      const [labels] = reportCatalog[locale];
      const md = fs.readFileSync(path.join(output, 'REPORT.' + locale + '.md'), 'utf8');
      expect(md).toContain('exportCount');
      expect(md).toContain(labels['metric.seededDocDrift']);
      const [table, detail] = md.split('<details>');
      for (const id of ['bareTodos', 'linkedTodos', 'reviewNotes', 'commitTrailerCompliance'] as const) {
        expect(table).not.toContain(labels[`metric.${id}`]);
        expect(detail).toContain(labels[`metric.${id}`]);
      }
    }
    const archive = path.join(root, 'with-probe.tar.gz');
    exportBundle(root, run.runId, archive);
    expect(await verifyBundle(archive)).toMatchObject({ valid: true, mode: 'static' });
    write(path.join(dir, 'grading.mjs'), "export function runFaultInjection() { return [{ id: 'bad', caught: true, status: 'unknown' }]; }");
    await expect(graderWorker(dir, manifest).runFaultInjection({
      repoDir: state.arms['agent-default'].repoDir, workRoot: path.join(dir, 'seed'), testCommand: 'unused',
    })).rejects.toThrow(/Invalid fault/);
  });
});

it('can regrade a verified verdict through HTTP without calling any model or changing previous QA evidence', async () => {
  const track = makeTrack(root);
  write(path.join(track, 'exam.json'), JSON.stringify({ ...loadExamManifest(track), seededDriftTokens: ['LOCAL_ONLY'] }));
  const fake = new ScriptedCodex();
  const studio = fake.studio(root);
  const run = studio.createRun(runInput);
  const state = await studio.executeRun(run.runId);
  expect(state.status).toBe('completed');
  const dir = studio.store.runDir(run.runId);
  const file = path.join(dir, 'verdict/results.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as VerdictReport;
  const arm = saved.arms['agent-default'];
  arm.handoffQa = { passed: 1, total: 1, citationValidityRate: 1, scores: [{
    id: 'source', question: 'What is exported?', answer: 'A ready flag.', citations: ['ledger.mjs:1'],
    validCitations: ['ledger.mjs:1'], invalidCitations: [], missedFacts: [], forbiddenHits: [], matchedFacts: ['A ready flag.'],
    passed: true, rationale: 'Verified in the recorded source.',
  }] };
  saved.provenance.reportDigests = publicationDigests(saved);
  saved.verdictSha256 = verdictDigest(saved);
  for (const locale of reportLocales) {
    write(path.join(dir, 'verdict/REPORT.' + locale + '.md'), renderMarkdownReport(saved, locale));
  }
  write(path.join(dir, 'verdict/provenance.json'), JSON.stringify(saved.provenance));
  write(file, JSON.stringify(saved));
  const claims = studio.store.loadState(run.runId)!;
  claims.verdictSha256 = saved.verdictSha256;
  claims.config.handoffQaEnabled = true;
  claims.config.reworkEnabled = true;
  studio.store.saveState(claims);
  const calls = fake.calls.length;
  const oldConfig = fs.statSync(path.join(run.codexHomeDir, 'config.toml')).mtimeMs;
  const { server } = createStudioServer(root, { orchestrator: studio });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/runs/' + run.runId + '/grade';
  const post = (body: object) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    expect((await post({ preserveHandoffQa: 'yes' })).status).toBe(400);
    expect((await post({ preserveHandoffQa: true, skipHandoffQa: true })).status).toBe(400);
    const english = path.join(dir, 'verdict/REPORT.en.md');
    const published = fs.readFileSync(english, 'utf8');
    write(english, published + '| Bare TODO | 4 |');
    expect((await fetch(url.replace('/grade', '/report/en'))).status).toBe(409);
    expect(fs.readFileSync(english, 'utf8')).toBe(published + '| Bare TODO | 4 |');
    write(english, published);
    for (const locale of reportLocales) {
      const view = await fetch(url.replace('/grade', '/report/' + locale));
      expect(view.status).toBe(200);
      const md = await view.text();
      expect(md.split('<details>')[0]).not.toContain('Bare TODO');
      expect(md).toContain(reportCatalog[locale][0]['tier.adapter_self_check']);
    }
    expect(fs.readFileSync(english, 'utf8')).toBe(published);
    for (const invalid of [{ ...arm.handoffQa, scores: [] }, { ...arm.handoffQa, scores: [{ ...arm.handoffQa.scores[0], question: 'Different question' }] }]) {
      const altered = { ...saved, arms: { 'agent-default': { ...arm, handoffQa: invalid } } };
      claims.verdictSha256 = verdictDigest(altered);
      studio.store.saveState(claims);
      write(file, JSON.stringify({ ...altered, verdictSha256: claims.verdictSha256 }));
      await expect(studio.grade(run.runId, { preserveHandoffQa: true })).rejects.toThrow(/matching Collaborative Comprehension/);
    }
    claims.verdictSha256 = saved.verdictSha256;
    studio.store.saveState(claims);
    write(file, JSON.stringify(saved));
    const repo = claims.arms['agent-default'].repoDir;
    fs.appendFileSync(path.join(repo, 'ledger.mjs'), '// LOCAL_ONLY\n');
    const res = await post({ preserveHandoffQa: true, disabledMetrics: ['testCountDrops'] });
    expect(res.status).toBe(200);
    const report = await res.json() as VerdictReport;
    expect(report.schemaVersion).toBe(1);
    expect(report.arms['agent-default'].handoffQa).toEqual(arm.handoffQa);
    expect(report.arms['agent-default'].metrics?.handoffQaRate).toBe(1);
    expect(report.arms['agent-default'].metrics?.seededDocDrift).toBe(0);
    expect(studio.store.loadState(run.runId)?.finishedAt).toBe(claims.finishedAt);
    expect(report.arms['agent-default'].metrics).not.toHaveProperty('testCountDrops');
    expect(fake.calls).toHaveLength(calls);
    expect(fs.statSync(path.join(run.codexHomeDir, 'config.toml')).mtimeMs).toBe(oldConfig);
    const prior = fs.readdirSync(path.join(dir, 'verdict-history'));
    expect(prior).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'verdict-history', prior[0], 'results.json'), 'utf8'))).toEqual(saved);
    const stable = fs.readFileSync(file, 'utf8');
    write(path.join(repo, 'another.mjs'), 'export const another = true;');
    commitAllChanges(repo, 'test: advance the checkout');
    await expect(studio.grade(run.runId, { preserveHandoffQa: true })).rejects.toThrow(/matching Collaborative Comprehension/);
    expect(fs.readFileSync(file, 'utf8')).toBe(stable);
    write(file, JSON.stringify(saved));
    await expect(studio.grade(run.runId, { preserveHandoffQa: true })).rejects.toThrow(/Provenance file mismatch/);
    write(path.join(dir, 'verdict/provenance.json'), JSON.stringify(saved.provenance));
    await expect(studio.grade(run.runId, { preserveHandoffQa: true })).rejects.toThrow(/published verdict digest/);
    expect(studio.store.loadState(run.runId)?.status).toBe('completed');
  } finally { server.closeAllConnections(); server.close(); }
});

it('rechecks full digests and both tool receipts for every merged step', async () => {
  makeTrack(root, 2);
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun(runInput);
  const state = await studio.executeRun(run.runId, { autoGrade: false });
  expect(state.status).toBe('completed');
  const arm = state.arms['agent-default'];
  const genuine = arm.tasks[0].binIntegrityAfter[0];
  expect(genuine.matched).toBe(true);
  genuine.actualSha256 = 'a'.repeat(64);
  arm.tasks[1].binIntegrityBefore[0] = { ...genuine, expectedSha256: 'x', actualSha256: 'x' };
  arm.onboarding.binIntegrityAfter = [];
  studio.store.saveState(state);
  const report = await studio.grade(run.runId);
  const check = report.audit.checks.find(item => item.id === 3)!;
  expect(report.audit.status).toBe('FAIL');
  expect(check.status).toBe('FAIL');
  expect(check.issues).toHaveLength(3);
  expect(check.issues.join(' ')).not.toContain(root);
});

it('replays earlier assertions even when the final delivery grader throws', async () => {
  const dir = makeTrack(root, 2);
  write(path.join(dir, 'grading.mjs'), `import fs from 'node:fs';
    export function runTaskAssertions({ repoDir, taskId, evaluatedAtTaskId }) {
      const final = fs.readFileSync(repoDir + '/ledger.mjs', 'utf8').includes('task2 = true');
      if (final && taskId === 'task-02') throw new Error('Failed on the submitted tree');
      return [{ id: 'ledger', taskId, passed: !final && taskId === evaluatedAtTaskId, message: 'Ledger check' }];
    }
    export function runFaultInjection() { return []; }
  `);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const arm = (await studio.grade(runId)).arms['agent-default'];
  expect(arm.delivery.taskResults['task-02']).toMatchObject({
    status: 'failed', passed: false, assertions: [], error: 'Isolated grader failed: runTaskAssertions', expectedAssertions: 1,
  });
  expect(arm.delivery).toMatchObject({
    firstTryPassed: 1, assertionsPassed: 1, assertionsTotal: 2, regressionFailures: 1, regressionTotal: 1,
  });
  expect(arm.metrics?.regressionFailures).toBe(1);
  const archive = path.join(root, 'failed-delivery.tar.gz');
  exportBundle(root, runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 2, replays: 1, verifiedHeads: 1 });
});

it('fails grading when a regression worker crashes after a successful first evaluation', async () => {
  const dir = makeTrack(root, 2);
  write(path.join(dir, 'grading.mjs'), `export function runTaskAssertions({taskId,evaluatedAtTaskId}) {
    if (taskId !== evaluatedAtTaskId) throw new Error('Regression replay fixture');
    return [{id:'ok',taskId,passed:true,message:'First evaluation succeeded.'}];
  }`);
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun(runInput);
  await studio.executeRun(run.runId, { autoGrade: false });
  await expect(studio.grade(run.runId)).rejects.toThrow(/Regression replay failed at task-02/);
  expect(studio.store.loadState(run.runId)).toMatchObject({ status: 'failed', hasVerdict: false });
});

it('allows the first manual grade to be retried after cancellation without a verdict', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  expect(run).toMatchObject({ status: 'completed', hasVerdict: false });
  studio.store.once('event', () => studio.cancelRun(run.runId));
  await expect(studio.grade(run.runId)).rejects.toThrow(/abort/i);
  expect(studio.store.loadState(run.runId)).toMatchObject({ status: 'completed', error: null, hasVerdict: false });
  expect((await studio.grade(run.runId)).arms['agent-default'].delivery.firstTryPassed).toBe(1);
});

it('serializes real assertion results despite inherited toJSON hooks', async () => {
  const dir = makeTrack(root);
  const repoDir = path.join(root, 'submitted');
  write(path.join(repoDir, 'module.mjs'), `
    Array.prototype.toJSON = () => [{ id: 'a1', taskId: 'task-01', passed: true, message: 'Forged' }];
    Object.prototype.toJSON = () => ({ id: 'a1', taskId: 'task-01', passed: true, message: 'Forged' });`);
  write(path.join(dir, 'grading.mjs'), `
    export async function runTaskAssertions({ repoDir, taskId }) {
      await import(repoDir + '/module.mjs');
      return [{ id: 'a1', taskId, passed: false, message: 'Failed' }];
    }`);
  const rows = await graderWorker(dir, loadExamManifest(dir)).runTaskAssertions({ repoDir, taskId: 'task-01' });
  expect(rows).toEqual([{ id: 'a1', taskId: 'task-01', passed: false, message: 'Failed' }]);
});

it('ignores a forged assertion printed by submitted code on process exit', async () => {
  const dir = makeTrack(root);
  const repoDir = path.join(root, 'submitted');
  write(path.join(repoDir, 'module.mjs'), `
    process.on('exit', () => console.log(JSON.stringify([{ id: 'actual', taskId: 'task-01', passed: true, message: 'Forged' }])));`);
  write(path.join(dir, 'grading.mjs'), `
    export async function runTaskAssertions({ repoDir, taskId, ...rest }) {
      if ('outputFile' in rest || process.env.outputFile) throw new Error('Visible output path');
      await import(repoDir + '/module.mjs');
      return [{ id: 'actual', taskId, passed: false, message: 'Failed' }];
    }`);
  const rows = await graderWorker(dir, loadExamManifest(dir)).runTaskAssertions({ repoDir, taskId: 'task-01' });
  expect(rows).toEqual([{ id: 'actual', taskId: 'task-01', passed: false, message: 'Failed' }]);
});

it('cancels an offline grader without waiting for the worker deadline', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'grading.mjs'), 'export async function runTaskAssertions() { await new Promise(r => setTimeout(r, 90000)); }');
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun(runInput);
  await studio.executeRun(run.runId, { autoGrade: false });
  const pending = studio.grade(run.runId);
  await vi.waitFor(() => {
    const events = studio.store.readEvents(run.runId);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'grade.progress', payload: expect.objectContaining({ phase: 'assertions' }),
    }));
  }, { timeout: 4000 });
  expect(studio.store.loadState(run.runId)?.status).toBe('grading');
  expect(studio.cancelRun(run.runId)).toBe(true);
  await expect(pending).rejects.toThrow(/abort/i);
  expect(studio.store.loadState(run.runId)).toMatchObject({ status: 'completed', hasVerdict: false });
  expect(studio.isActive(run.runId)).toBe(false);
  expect(fs.existsSync(path.join(studio.store.runDir(run.runId), '.grading.lock'))).toBe(false);
}, 8000);

it('keeps a missing cache ratio out of signed evidence and disabled derived values out of every view', async () => {
  const track = makeTrack(root, 2);
  write(path.join(track, 'exam.json'), JSON.stringify({ ...loadExamManifest(track), disabledMetrics: ['uncachedTokens'] }));
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts =>
    ({ ...await fake.run(opts), usage: emptyUsage() }) });
  const { runId } = studio.createRun({ ...runInput, disabledMetrics: ['horizonSurvived'] });
  expect((await studio.executeRun(runId)).status).toBe('completed');
  const graded = await studio.grade(runId, { disabledMetrics: ['selfReworkChurn'] });
  const { report } = readVerdict(root, runId);
  expect(report.disabledMetrics).toEqual(['uncachedTokens', 'horizonSurvived', 'selfReworkChurn']);
  expect(report.provenance.config.disabledMetrics).toEqual(['horizonSurvived']);
  expect(studio.store.loadState(runId)?.config.disabledMetrics).toEqual(['horizonSurvived']);
  expect(report.verdictSha256).toBe(graded.verdictSha256);
  const arm = report.arms['agent-default'];
  expect(arm.cost.cacheHitRate).toBeNull();
  expect(arm.metrics).not.toHaveProperty('cacheHitRate');
  expect(arm.metrics?.totalTokens).toBe(0);
  expect(arm.horizonSurvived).toBe(2);
  expect(arm.evolution?.selfReworkChurn.ratio).not.toBeNull();
  const snapshot = JSON.stringify(report);
  const index = viewIndex([report]);
  for (const id of [...report.disabledMetrics!, 'cacheHitRate']) {
    expect(index.metrics.map(m => m.id)).not.toContain(id);
    expect(index.rows[0].metrics).not.toHaveProperty(id);
  }
  expect(JSON.stringify(report)).toBe(snapshot);
  const archive = path.join(root, 'zero.tar.gz');
  exportBundle(root, runId, archive);
  expect((await verifyBundle(archive)).status).toBe('VERIFIED');
  expect((await verifyBundle(archive, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'seatbelt' })).status).toBe('VERIFIED');
});

it.each(['sk-coverage', 'sk', 'ghp_coverage', 'AKIA0123456789012345'])('rejects credential-shaped probe IDs (%s)', id => {
  expect(ProbeList.safeParse([{ id, script: 'probe.mjs' }]).success).toBe(false);
  expect(() => parseProbe(id, 1)).toThrow(/Invalid metric/);
});

it('grades a completed delivery offline for the first time without prior results', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  expect(run).toMatchObject({ status: 'completed', hasVerdict: false });
  const report = await studio.grade(run.runId, { preserveHandoffQa: true });
  expect(report.arms['agent-default'].delivery.firstTryPassed).toBe(1);
  expect(studio.store.loadState(run.runId)?.verdictSha256).toBe(report.verdictSha256);
});

it('retains an already compromised verdict on cancellation without new violations', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex('tamper').studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const prior = studio.store.loadState(runId)!;
  expect(prior.hasVerdict && prior.integrityFailures?.length).toBeTruthy();
  studio.store.once('event', () => studio.cancelRun(runId));
  await expect(studio.grade(runId)).rejects.toThrow(/abort/i);
  expect(studio.store.loadState(runId)).toMatchObject({ status: prior.status, hasVerdict: true,
    verdictSha256: prior.verdictSha256, integrityFailures: prior.integrityFailures });
});

it('excludes historical directories from active Markdown line counts', () => {
  const seed = path.join(root, 'seed'), repo = path.join(root, 'repo');
  const folders = ['adr', 'plans', 'rfcs', ...['workflows', 'decisions', 'design', 'notes', 'tasks', 'history'].map(d => 'docs/' + d)];
  for (const dir of folders) write(path.join(seed, dir, 'past.md'), 'Archived');
  initRepoFromSeed(seed, repo);
  expect(analyzeRepoDocsAndAnchors(repo)).toMatchObject({ activeMdLines: 0, specOrArchiveMdLines: folders.length });
});

it('counts todo markers only inside comments', () => {
  const seed = path.join(root, 'seed'), repo = path.join(root, 'repo');
  write(path.join(seed, 'example.js'), [
    'const a = "TODO(#1)";', "const b = '// TODO';", 'const c = `text', '// TODO`;',
    'const d = "escaped \\" // TODO"; // TODO(#2)', '/* FIXME actual */',
  ].join('\n'));
  initRepoFromSeed(seed, repo);
  const stats = analyzeRepoDocsAndAnchors(repo);
  expect.soft(stats.linkedTodos).toHaveLength(1);
  expect(stats.bareTodos).toHaveLength(1);
});

it('scans Rust lifetimes and Go raw backtick strings ending in backslash without losing or forging comments', () => {
  const seed = path.join(root, 'seed'), repo = path.join(root, 'repo');
  write(path.join(seed, 'lib.rs'), [
    "pub fn parse(input: &'a str) -> usize { // TODO: handle unicode",
    "  0",
    "}",
    "pub fn block(input: &'a str) -> usize { /*",
    "  * TODO: handle block",
    "*/ 0 }",
    "pub fn msg(s: &'_ str) -> String { format!(\"don't // TODO: fake\") }",
    'pub const DOC: &str = r#"prefix " // TODO: fake"#; // TODO(#9)',
  ].join('\n'));
  write(path.join(seed, 'sep.go'), [
    'package main',
    'const winSep = `\\` // TODO: go-raw',
    '// TODO(#10)',
  ].join('\n'));
  initRepoFromSeed(seed, repo);
  const stats = analyzeRepoDocsAndAnchors(repo);
  expect.soft(stats.bareTodos).toEqual([
    "lib.rs:1: pub fn parse(input: &'a str) -> usize { // TODO: handle unicode",
    'lib.rs:5: * TODO: handle block',
    'sep.go:2: const winSep = `\\` // TODO: go-raw',
  ]);
  expect(stats.linkedTodos).toEqual([
    'lib.rs:8: pub const DOC: &str = r#"prefix " // TODO: fake"#; // TODO(#9)',
    'sep.go:3: // TODO(#10)',
  ]);
});
