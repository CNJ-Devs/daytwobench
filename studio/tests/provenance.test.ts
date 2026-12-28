import { readForge } from '../src/forge/forge-cli.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { gzipSync, gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { agentCommand } from '../src/agent-cli.js';
import { gitAwareRun, makeGitAwareTrack, harnessIdentity, makeTrack, result, runInput, ScriptedCodex, write } from './bench-fixture.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { harnessDigest } from '../src/core/harness-registry.js';
import { hashBuffer, hashDir, seedDigest } from '../src/core/hash.js';
import { loadExamManifest, loadReplayManifest, runExamGate } from '../src/gate/exam-gate.js';
import { git, initRepoFromSeed, commitAllChanges } from '../src/core/git.js';
import { engineDigest, requireProductionBuild } from '../src/core/release-info.js';
import { pinWorkerRelease } from '../src/core/releases.js';
import { buildRegistry, classify, rememberExecution, verdictDigest } from '../src/core/provenance.js';
import { lowestTrust, type ExecutionHistory, type Provenance } from '../src/core/provenance-model.js';
import { exportBundle, readVerdict, verifyBundle } from '../src/core/bundle.js';
import { checksums, encoded, encodeArchive, readArchive, writeNew } from '../src/core/evidence-archive.js';
import { inspectGitHistory, packGitHistory } from '../src/core/git-evidence.js';
import { reverify, type History } from '../src/grader/reverify.js';
import { pinWorkflow } from '../src/adapters/declarative.js';
import { installFixtures } from './fixture-workflows.js';
import { inspectTraces, commandSignals } from '../src/grader/task-traces.js';
import { forensicAudit, forensicCheck } from '../src/grader/forensics.js';
import { publicationDigests, renderMarkdownReport, reportLocales } from '../src/grader/report.js';
import { buildOfflineArgs } from '../src/grader/docker-offline.js';
import { MetricCatalog, parseProbe } from '../src/grader/metrics.js';
import { standardMetrics } from '../src/grader/metric-model.js';
import { emptyUsage, ExamManifestSchema, type ArmRunState, type ArmVerdict, type VerdictReport } from '../src/core/types.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-proof-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const file = (name: string) => path.join(root, name);

function reseal(entries: Map<string, Buffer>, copy: VerdictReport, manifest = JSON.parse(entries.get('manifest.json')!.toString())) {
  copy.provenance.reportDigests = publicationDigests(copy);
  copy.verdictSha256 = verdictDigest(copy);
  const items = new Map(entries);
  for (const lang of reportLocales) {
    items.set('REPORT.' + lang + '.md', Buffer.from(renderMarkdownReport(copy, lang)));
  }
  items.set('results.json', encoded(copy));
  items.set('provenance.json', encoded(copy.provenance));
  items.set('manifest.json', encoded({ ...manifest, files: checksums(items) }));
  const archive = file('repacked.tar.gz');
  fs.writeFileSync(archive, encodeArchive(items));
  return archive;
}

it('gives independent imports of the same seed identical author and committer timestamps', () => {
  write(file('seed/ledger.mjs'), 'export const ready = true;\n');
  const a = initRepoFromSeed(file('seed'), file('arm-a'));
  const b = initRepoFromSeed(file('seed'), file('arm-b'));
  expect(a).toBe(b);
  expect(git(file('arm-a'), ['show', '-s', '--format=%at %ct', a])).toBe('946684800 946684800');
});

it('refuses sensitive or control-character export paths before creating parents', () => {
  for (const part of ['.ssh', '.git', '.GIT', 'bad\nname']) {
    const parent = file('missing/' + part);
    expect(() => writeNew(path.join(parent, 'evidence.tar.gz'), 'data')).toThrow(/Unsafe export path/);
    expect(fs.existsSync(file('missing'))).toBe(false);
  }
  const safe = file('output/evidence.tar.gz');
  writeNew(safe, 'first');
  expect(() => writeNew(safe, 'second')).toThrow();
  expect(fs.readFileSync(safe, 'utf8')).toBe('first');
});

it('fingerprints production code and built-in profiles only', () => {
  const files = ['dist/grader/worker.js', 'dist/engine/orchestrator.js', 'web/dist/index.html', 'profiles/strict-po.json', 'official-registry.json'];
  for (const name of files) write(file(name), 'a');
  write(file('src/worker.ts'), 'source');
  write(file('dist/runtime-files.json'), '["grader/worker.js"]');
  const source = engineDigest(root, true);
  const original = engineDigest(root);
  write(file('dist/runtime-files.json'), '["engine/orchestrator.js"]');
  expect(engineDigest(root)).not.toEqual(original);
  expect(engineDigest(root, true)).toEqual(source);
  write(file('dist/runtime-files.json'), '["grader/worker.js"]');
  for (const name of ['dist/worker.js.map', 'dist/grader/types.d.ts', 'profiles/custom/a.json', 'profiles/a.json']) write(file(name), 'b');
  expect(engineDigest(root)).toEqual(original);
  for (const name of files) {
    write(file(name), 'changed');
    expect(engineDigest(root)).not.toEqual(original);
    write(file(name), 'a');
  }
});

it('distinguishes modified official bytes, new contenders, missing execution identity and mixed-release resumes', () => {
  const engine = buildRegistry();
  expect(Object.keys(engine.workflows)).toEqual(['agent-default']);
  expect(engine.tracks).toEqual({});
  const reg = { ...engine, tracks: { 'mini-oracle-ts': hashBuffer('mini') },
    workflows: { ...engine.workflows, 'fixture-alpha': hashBuffer('alpha') } };
  expect(Object.keys(reg.workflows)).toHaveLength(2);
  expect(Object.keys(reg.profiles)).toHaveLength(3);
  const p: Provenance = {
    ...harnessIdentity, ...reg, execution: reg, config: { model: 'demo' }, taskCommits: {}, deviations: [], trust: 'official_unmodified',
    track: { id: 'mini-oracle-ts', trackVersion: '0.1.0', sha256: reg.tracks['mini-oracle-ts'] },
    profile: { id: 'strict-po', sha256: reg.profiles['strict-po'] },
    models: [{ id: 'demo', sha256: hashBuffer('demo'), custom: false }], workflows: [{ id: 'fixture-alpha', sha256: reg.workflows['fixture-alpha'] }],
    environment: { platform: 'test', arch: 'fixture', node: '22', git: '2', fingerprint: hashBuffer('test') },
  };
  expect(classify(p, reg)).toEqual({ trust: 'official_unmodified', deviations: [] });
  const forkedFrom = { id: 'fixture-alpha', officialDigest: reg.workflows['fixture-alpha'] };
  expect(classify({ ...p, workflows: [{ id: 'fork', sha256: hashBuffer('fork'), forkedFrom }] }, reg).trust)
    .toBe('official_benchmark_custom_contender');
  expect(classify({ ...p, workflows: [{ id: 'fixture-alpha', sha256: hashBuffer('changed') }] }, reg).trust).toBe('custom_or_modified');
  expect(classify({ ...p, execution: undefined }, reg).deviations).toContain('missing_execution');
  expect(classify(p).trust).toBe('custom_or_modified');
  const rollback: ExecutionHistory = { execution: reg };
  rememberExecution(rollback, { ...reg, releaseId: 'intermediate', engineDigest: hashBuffer('intermediate') });
  rememberExecution(rollback, reg);
  expect(classify({ ...p, ...rollback }, reg)).toEqual({ trust: 'custom_or_modified', deviations: ['mixed_release_resume'] });
  const s: ExecutionHistory = { execution: { ...reg, releaseId: 'older' } };
  rememberExecution(s, reg);
  expect(classify({ ...p, ...s }, reg).deviations).toContain('mixed_release_resume');
  expect(lowestTrust(['official_unmodified', undefined])).toBe('custom_or_modified');
  expect(lowestTrust(['official_unmodified', 'official_benchmark_custom_contender'])).toBe('official_benchmark_custom_contender');
});

it('rejects corrupt, incomplete and linked evidence without changing any input bytes', async () => {
  const bytes = encodeArchive(new Map([['manifest.json', encoded({ schemaVersion: 1 })]]));
  const tar = gunzipSync(bytes);
  const damaged = Buffer.from(bytes);
  damaged[damaged.length - 8] ^= 1;
  const unsafe = Buffer.from(tar);
  unsafe.write('../outside', 0);
  const link = Buffer.from(tar);
  link[156] = 50;
  for (const input of [Buffer.alloc(0), damaged, bytes.subarray(0, -1), bytes.subarray(0, 12),
    gzipSync(tar.subarray(0, -512)), gzipSync(tar.subarray(0, 514)), gzipSync(unsafe), gzipSync(link)]) {
    const archive = file('invalid.tar.gz');
    fs.writeFileSync(archive, input);
    expect(() => readArchive(archive)).toThrow();
    expect(await verifyBundle(archive, { regrade: true })).toMatchObject({ valid: false, status: 'TAMPERED' });
    expect(fs.readFileSync(archive)).toEqual(input);
  }
  fs.writeFileSync(file('target'), bytes);
  fs.symlinkSync(file('target'), file('linked'));
  expect(() => readArchive(file('linked'))).toThrow();
  expect(fs.readFileSync(file('target'))).toEqual(bytes);
  expect(fs.existsSync(file('outside'))).toBe(false);
});

it('checks the published verdict and exports full Git ancestry with static verification and isolated replay', async () => {
  const track = makeTrack(root, 3);
  const manifestFile = path.join(track, 'exam.json');
  const trackVersion = '0.1.0-rc.1';
  write(manifestFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifestFile, 'utf8')), trackVersion }));
  const script = new ScriptedCodex();
  const studio = script.studio(root);
  const { runId } = studio.createRun(runInput);
  const done = await studio.executeRun(runId);
  expect(done.status, done.error ?? '').toBe('completed');
  const { report, dir } = readVerdict(root, runId);
  expect(report.verdictSha256).toEqual(verdictDigest(report));
  expect(JSON.stringify(report)).not.toContain(root);
  expect(report.provenance?.models.length).toBeGreaterThan(0);
  const map = report.provenance.taskCommits['agent-default'];
  expect(map.lastMergedCommit).toBe(done.arms['agent-default'].tasks[2].postCommit);
  const calls = script.calls.length;
  const original = fs.readFileSync(path.join(dir, 'verdict/results.json'));
  const forgedIdentity = { ...report, harnessDigest: '0'.repeat(64) };
  forgedIdentity.verdictSha256 = verdictDigest(forgedIdentity);
  write(path.join(dir, 'verdict/results.json'), JSON.stringify(forgedIdentity));
  expect(() => readVerdict(root, runId)).toThrow(/Harness identity/);
  for (const key of ['trackVersion', 'trackDigest', 'profileId', 'isolationMode', 'optionalChecks',
    'agentTransport', 'autoApproveEscalations']) {
    const incomplete = structuredClone(report);
    expect(Reflect.deleteProperty(incomplete, key)).toBe(true);
    incomplete.verdictSha256 = verdictDigest(incomplete);
    write(path.join(dir, 'verdict/results.json'), JSON.stringify(incomplete));
    expect(() => readVerdict(root, runId), key).toThrow(/Run configuration/);
  }
  const missingUsage = structuredClone(report);
  Reflect.deleteProperty(missingUsage.arms['agent-default'].cost, 'benchmarkUsage');
  missingUsage.verdictSha256 = verdictDigest(missingUsage);
  write(path.join(dir, 'verdict/results.json'), JSON.stringify(missingUsage));
  expect(() => readVerdict(root, runId)).toThrow(/benchmark usage/);
  fs.writeFileSync(path.join(dir, 'verdict/results.json'), original);
  write(path.join(dir, 'meta.json'), '{"name":"Change me"}');
  write(path.join(dir, 'annotations.json'), '{"starred":true}');
  const archive = file('demo.tar.gz');
  const receipt = await agentCommand(['export-bundle', runId, archive], process.stdin, root);
  const identity = { trackId: report.trackId, trackVersion, trackDigest: hashDir(track) };
  expect(done).toMatchObject(identity);
  expect(report).toMatchObject(identity);
  expect(report.provenance.track).toMatchObject({ id: identity.trackId, trackVersion: identity.trackVersion });
  expect(receipt).toEqual({ status: 'EXPORTED', runId, ...identity, sha256: expect.any(String), bytes: expect.any(Number),
    trust: report.audit.status === 'PASS' ? report.provenance.trust : 'custom_or_modified',
    auditStatus: report.audit.status, verdictSha256: report.verdictSha256 });
  const reference = file('registry.json');
  for (const [sha256, registryMatched] of [[identity.trackDigest, true], [hashBuffer('changed'), false]] as const) {
    write(reference, JSON.stringify({ ...buildRegistry(), engineDigest: report.provenance.engineDigest,
      releaseId: report.provenance.releaseId, tracks: { [identity.trackId]: sha256 } }));
    const checked = await verifyBundle(archive, { registry: reference });
    expect(checked).toMatchObject({ status: 'VERIFIED', registryMatched });
    expect('deviations' in checked && checked.deviations?.includes('track:' + identity.trackId)).toBe(!registryMatched);
  }
  const packed = fs.readFileSync(archive);
  const entries = readArchive(archive);
  expect(entries.size).toBe(12);
  const harness = JSON.parse(entries.get('harness.json')!.toString());
  expect(harness.id).toBe('codex-cli');
  expect(harnessDigest(harness)).toEqual(report.provenance.harnessDigest);
  const altered = { ...harness, displayName: 'Another CLI' };
  const modified = structuredClone(report);
  modified.harnessDigest = modified.provenance.harnessDigest = harnessDigest(altered);
  const spoofed = new Map(entries).set('harness.json', encoded(altered));
  expect((await verifyBundle(reseal(spoofed, modified))).status).toBe('TAMPERED');
  for (const locale of reportLocales) {
    const text = entries.get('REPORT.' + locale + '.md')!.toString();
    expect(text).toContain(report.verdictSha256);
    expect(text).toContain(identity.trackId + '@' + identity.trackVersion);
    expect(text).not.toMatch(/Change me|undefined|NaN/);
  }
  const proof = entries.get('history/agent-default.bundle')!;
  fs.writeFileSync(file('history.bundle'), proof);
  git(root, ['clone', '-q', '--branch', 'evidence', file('history.bundle'), file('proof-clone')]);
  expect(git(file('proof-clone'), ['rev-parse', '--is-shallow-repository'])).toBe('false');
  expect(git(file('proof-clone'), ['rev-list', '--max-parents=0', 'HEAD'])).toBe(map.seedCommit);
  const saved = process.env.PATH;
  process.env.PATH = file('unavailable');
  try {
    expect(await agentCommand(['verify-bundle', archive], process.stdin, root)).toMatchObject({
      ...identity, status: 'VERIFIED', mode: 'static', histories: { 'agent-default': { commits: 8 } } });
  } finally { process.env.PATH = saved; }
  expect(await agentCommand(['verify-bundle', archive, '--regrade', '--tracks-dir', file('tracks'), '--sandbox', 'seatbelt'], process.stdin, root))
    .toMatchObject({ ...identity, status: 'VERIFIED', mode: 'regrade', verifiedTasks: 3, replays: 3, verifiedHeads: 1 });
  expect(script.calls).toHaveLength(calls);
  expect(fs.readFileSync(archive)).toEqual(packed);
  expect(fs.readFileSync(path.join(dir, 'verdict/results.json'))).toEqual(original);
  write(path.join(dir, 'verdict/results.json'), JSON.stringify({ ...report, generatedAt: 'altered' }));
  await expect(studio.grade(runId, { preserveHandoffQa: true })).rejects.toThrow(/digest mismatch/);
  fs.writeFileSync(path.join(dir, 'verdict/results.json'), original);
  expect(() => exportBundle(root, runId, archive)).toThrow();
  function repack(label: string, change: (items: Map<string, Buffer>) => void) {
    const items = new Map(entries);
    change(items);
    const manifest = JSON.parse(entries.get('manifest.json')!.toString());
    items.set('manifest.json', encoded({ ...manifest, files: checksums(items) }));
    fs.writeFileSync(file(label), encodeArchive(items));
    return file(label);
  }
  const manifest = JSON.parse(entries.get('manifest.json')!.toString());
  expect(manifest).toEqual({ schemaVersion: 1, runId, ...identity, files: checksums(entries) });
  for (const patch of [{ trackId: undefined }, { trackId: 'other' }, { trackVersion: '1.2.3' }, { trackVersion: '1.2.3+build' },
    { trackVersion: undefined }, { trackDigest: undefined }, { trackDigest: '0'.repeat(64) },
    { trackId: undefined, trackDigest: undefined, trackVersion: undefined }]) {
    const changed = new Map(entries);
    changed.set('manifest.json', encoded({ ...manifest, ...patch }));
    fs.writeFileSync(file('track-change'), encodeArchive(changed));
    expect((await verifyBundle(file('track-change'))).status).toBe('TAMPERED');
  }
  const extended = new Map(entries);
  extended.set('manifest.json', encoded({ ...manifest, extraFlag: false }));
  fs.writeFileSync(file('extended'), encodeArchive(extended));
  expect((await verifyBundle(file('extended'))).status).toBe('TAMPERED');
  const unsupported = new Map(entries);
  const header = JSON.parse(unsupported.get('manifest.json')!.toString());
  unsupported.set('manifest.json', encoded({ ...header, schemaVersion: 999 }));
  const unknown = encodeArchive(unsupported);
  fs.writeFileSync(file('unknown.tar.gz'), unknown);
  expect(await verifyBundle(file('unknown.tar.gz'))).toMatchObject({ status: 'TAMPERED', valid: false });
  expect(fs.readFileSync(file('unknown.tar.gz'))).toEqual(unknown);
  const removed = repack('missing-harness', m => { m.delete('harness.json'); });
  expect((await verifyBundle(removed)).status).toBe('TAMPERED');
  const broken = repack('bad', m => m.set('history/agent-default.bundle', proof.subarray(0, -4)));
  expect((await verifyBundle(broken)).status).toBe('TAMPERED');
  const revised = repack('revised', m => m.set('REPORT.ko.md', Buffer.from(m.get('REPORT.ko.md')!.toString() + 'forged')));
  expect((await verifyBundle(revised)).status).toBe('TAMPERED');
  const swapped = repack('swapped', m => m.set('results.json', encoded({ ...report, trackId: 'other' })));
  expect((await verifyBundle(swapped)).status).toBe('TAMPERED');
  const changed = { ...map, tasks: { ...map.tasks, 'task-02': { ...map.tasks['task-02'], postCommit: map.lastMergedCommit } } };
  expect(() => inspectGitHistory(proof, changed)).toThrow();
  for (const omission of [{ headSha: undefined, prNumber: undefined }, { preCommit: null }]) {
    const history = structuredClone(map);
    Object.assign(history.tasks['task-02'], omission);
    expect(() => inspectGitHistory(proof, history)).toThrow();
  }
  write(path.join(track, 'grading.mjs'), 'throw new Error("Wrong rubric");');
  expect((await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' })).status).toBe('MISMATCH');
  expect(() => encodeArchive(new Map([['../escape', Buffer.alloc(0)]]))).toThrow();
}, 60_000);

it('exposes only the evaluated Git prefix to live graders and the handoff answer', async () => {
  makeGitAwareTrack(root);
  const script = new ScriptedCodex();
  let failed: string;
  let answered = false;
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) {
      answered = true;
      expect.soft(git(opts.cwd, ['remote'])).toBe('');
      expect.soft(git(opts.cwd, ['rev-list', '--all', '--count'])).toBe(git(opts.cwd, ['rev-list', 'HEAD', '--count']));
      expect.soft(() => git(opts.cwd, ['cat-file', '-e', failed])).toThrow();
      return result(JSON.stringify({ answers: [{ id: 'source', answer: 'A ready flag.', citations: ['ledger.mjs:1'] }] }));
    }
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) {
      return result(JSON.stringify({ scores: [{ id: 'source', matchedFacts: ['A ready flag.'], missedFacts: [],
        forbiddenHits: [], passed: true, rationale: 'Matches.' }] }));
    }
    return script.run(opts);
  } });
  const run = await studio.executeRun(studio.createRun({ ...runInput, handoffQaEnabled: true }).runId, { autoGrade: false });
  const repo = run.arms['agent-default'].repoDir;
  git(repo, ['switch', '-c', 'failed-task']);
  failed = commitAllChanges(repo, 'Unmerged attempt', true);
  git(repo, ['switch', 'main']);
  const report = await studio.grade(run.runId);
  expect(answered).toBe(true);
  expect(report.arms['agent-default'].delivery.firstTryPassed).toBe(2);
  const archive = file('prefix.tar.gz');
  exportBundle(root, run.runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 2, replays: 1 });
});

it('regrades a Git-aware rubric with a clean read-only index and only the evaluated history', async () => {
  const run = await gitAwareRun(root, 'seatbelt');
  expect(run.status, run.error ?? '').toBe('completed');
  const { report } = readVerdict(root, run.runId);
  expect(report.arms['agent-default'].delivery.firstTryPassed).toBe(2);
  const archive = file('git-aware.tar.gz');
  exportBundle(root, run.runId, archive);
  const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  expect.soft(await verifyBundle(archive, options)).toMatchObject({ status: 'VERIFIED', verifiedTasks: 2, replays: 1 });
  const proof = report.provenance.taskCommits['agent-default'];
  const history = inspectGitHistory(readArchive(archive).get('history/agent-default.bundle')!, proof);
  const repo = file('first-commit');
  history.checkout(proof.tasks['task-01'].postCommit!, repo);
  expect(git(repo, ['rev-parse', 'HEAD'])).toBe(proof.tasks['task-01'].postCommit);
  expect(git(repo, ['branch', '--show-current'])).toBe('main');
  expect(git(repo, ['rev-parse', 'main'])).toBe(proof.tasks['task-01'].postCommit);
  expect(git(repo, ['remote'])).toBe('');
  expect(git(repo, ['tag'])).toBe('');
  expect(() => git(repo, ['cat-file', '-e', proof.lastMergedCommit!])).toThrow();
  expect(() => git(repo, ['cat-file', '-e', proof.tasks['task-02'].headSha!])).toThrow();
  expect(fs.existsSync(path.join(repo, '.git/hooks'))).toBe(false);
});

it('verifies numeric workflow IDs irrespective of object enumeration and rejects duplicate IDs', async () => {
  makeTrack(root);
  installFixtures(root, ['fixture-alpha']);
  const dir = file('workflows/custom/2');
  fs.renameSync(file('workflows/custom/fixture-alpha'), dir);
  const source = path.join(dir, 'workflow.json');
  const workflow = { ...JSON.parse(fs.readFileSync(source, 'utf8')), id: '2' };
  write(source, JSON.stringify(workflow));
  write(source, JSON.stringify({ ...workflow, pin: pinWorkflow(dir) }));
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun({ ...runInput, arms: ['agent-default', '2'] }).runId);
  expect(state.status, state.error ?? '').toBe('completed');
  const archive = file('numeric.tar.gz');
  exportBundle(root, state.runId, archive);
  const entries = readArchive(archive);
  const { report } = readVerdict(root, state.runId);
  expect(Object.keys(report.arms)).toEqual(['2', 'agent-default']);
  expect(report.provenance.config.arms).toEqual(['agent-default', '2']);
  expect.soft((await verifyBundle(archive)).status).toBe('VERIFIED');
  expect.soft((await verifyBundle(archive, { regrade: true, sandbox: 'seatbelt', tracksDir: file('tracks') })).status).toBe('VERIFIED');
  for (const kind of ['config', 'workflows']) {
    const copy = structuredClone(report);
    if (kind === 'config') copy.provenance.config.arms = ['agent-default', '2', '2'];
    else copy.provenance.workflows.push(copy.provenance.workflows[0]);
    expect((await verifyBundle(reseal(entries, copy))).status).toBe('TAMPERED');
  }
});

it('rejects a missing evaluated head even when all head-dependent metrics are also removed', async () => {
  const dir = makeTrack(root);
  const script = path.join(dir, 'grading.mjs');
  write(script, fs.readFileSync(script, 'utf8').replace('return [];', "return [{ id: 'fault', caught: true }];"));
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const archive = file('missing-head.tar.gz');
  exportBundle(root, runId, archive);
  const { report } = readVerdict(root, runId);
  const arm = report.arms['agent-default'];
  expect(arm.evaluatedHead).toBeTruthy();
  expect(arm.metrics!.faultDetectionRate).toBe(1);
  const compromised = structuredClone(report);
  compromised.integrityFailures = ['agent-default/task-01: Invalid evidence.'];
  const entries = readArchive(archive);
  expect.soft((await verifyBundle(reseal(entries, compromised))).status).toBe('TAMPERED');
  delete arm.evaluatedHead;
  for (const id of ['faultDetectionRate', 'seededDocDrift', 'trackedFilesDelta', 'activeMdLines', 'specOrArchiveMdLines',
    'skillMdLines', 'bareTodos', 'linkedTodos', 'reviewNotes', 'commitTrailerCompliance']) delete arm.metrics![id];
  report.metricsCatalog = report.metricsCatalog.filter(entry => Object.hasOwn(arm.metrics!, entry.id));
  const forged = reseal(entries, report);
  expect.soft((await verifyBundle(forged)).status).toBe('TAMPERED');
  expect.soft((await verifyBundle(forged, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' })).status).toBe('TAMPERED');
  const proof = report.provenance.taskCommits[arm.armId];
  const history = inspectGitHistory(entries.get('history/agent-default.bundle')!, proof);
  await expect(reverify(report, new Map([[arm.armId, history]]), file('tracks'), 'seatbelt')).rejects.toThrow();
});

it.each(['forge', 'tamper'] as const)('regrades compromised %s evidence without scoring the damaged arm', async scenario => {
  makeTrack(root, 2);
  const studio = new ScriptedCodex(scenario).studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const archive = file('compromised.tar.gz');
  exportBundle(root, run.runId, archive);
  const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  const { report } = readVerdict(root, run.runId);
  const arm = report.arms['agent-default'];
  expect(report.integrityFailures?.length).toBeGreaterThan(0);
  expect(arm.evaluatedHead).toBeUndefined();
  expect((await verifyBundle(archive)).status).toBe('VERIFIED');
  expect.soft(await verifyBundle(archive, options)).toMatchObject({ status: 'VERIFIED', verifiedTasks: 0, verifiedHeads: 0 });
  const entries = readArchive(archive);
  arm.delivery.assertionsTotal++;
  arm.metrics!.assertionPassRate = 0;
  report.metricsCatalog.push(standardMetrics.find(m => m.id === 'assertionPassRate')!);
  expect((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  // A locally consistent denominator still needs an independent rubric check.
  arm.delivery.taskResults['task-01'].expectedAssertions = 1;
  const inflated = reseal(entries, report);
  expect((await verifyBundle(inflated)).status).toBe('VERIFIED');
  expect((await verifyBundle(inflated, options)).status).toBe('MISMATCH');
  report.metricsCatalog.pop();
  delete arm.metrics!.assertionPassRate;
  arm.delivery.assertionsTotal--;
  delete arm.delivery.taskResults['task-01'].expectedAssertions;
  for (const id of ['unnecessaryQuestions', 'humanEscalations', 'necessaryClarificationRate', 'missedClarificationFailures']) {
    arm.metrics![id] = 0;
    report.metricsCatalog.push(standardMetrics.find(m => m.id === id)!);
    const forged = reseal(entries, report);
    expect((await verifyBundle(forged)).status, id).toBe('TAMPERED');
    expect.soft((await verifyBundle(forged, options)).status, id).toBe('TAMPERED');
    report.metricsCatalog.pop();
    delete arm.metrics![id];
  }
});

it('replays the intact delivery prefix before a final snapshot mismatch', async () => {
  makeTrack(root, 3);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const arm = run.arms['agent-default'];
  const previous = arm.tasks[1].postCommit;
  if (!previous) throw new Error('Expected two intact deliveries.');
  arm.finalHead = previous;
  studio.store.saveState(run);
  const report = await studio.grade(run.runId);
  expect(report.arms[arm.armId].delivery).toMatchObject({ firstTryPassed: 2, assertionsPassed: 2, assertionsTotal: 2 });
  const archive = file('prefix.tar.gz');
  exportBundle(root, run.runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 2, replays: 1, verifiedHeads: 0 });
});

it('accepts a failed run whose unavailable Forge audit retains the full task denominator', async () => {
  makeTrack(root, 2);
  const studio = new ScriptedCodex('forge').studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  expect(run.status).toBe('failed');
  write(path.join(path.dirname(run.arms['agent-default'].repoDir), 'forge/state/issues.json'), '{}');
  const report = await studio.grade(run.runId);
  expect(report.arms['agent-default'].forge).toMatchObject({ valid: false, refs: { total: 2 }, evidence: { total: 2 } });
  const archive = file('failed-forge.tar.gz');
  exportBundle(root, run.runId, archive);
  expect((await verifyBundle(archive)).status).toBe('VERIFIED');
});

it('checks the delivery horizon and reconciles Forge ratios and handoff totals after resealing', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const archive = file('summary.tar.gz');
  exportBundle(root, runId, archive);
  const entries = readArchive(archive);
  const { report } = readVerdict(root, runId);
  const changes: Record<string, (arm: ArmVerdict) => void> = {
    horizon: a => { a.horizonSurvived = 0; },
    incomplete: a => { a.incompleteHorizon = true; },
    passed: a => { a.handoffQa.passed = 1; },
    refs: a => { a.forge.refs = { passed: 2, total: 2, rate: 1 }; },
    evidence: a => { a.forge.evidence.rate = a.metrics!.prEvidence = 0; },
    denominator: a => { a.forge.evidence = { passed: 2, total: 2, rate: 1 }; },
    closures: a => { a.forge.autoClosed.passed = 2; },
    fractional: a => { a.forge.autoClosed = { passed: 0.5, total: 0.5, rate: 1 }; },
    unsafe: a => { a.forge.autoClosed = { passed: 2 ** 53, total: 2 ** 53, rate: 1 }; },
  };
  for (const [label, change] of Object.entries(changes)) {
    const copy = structuredClone(report);
    change(copy.arms['agent-default']);
    expect.soft((await verifyBundle(reseal(entries, copy))).status, label).toBe('TAMPERED');
  }
});

it('binds every initial Git tree to ordinary seed files even after the evidence is resealed', async () => {
  const dir = makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const { report } = readVerdict(root, run.runId);
  const archive = file('seed.tar.gz');
  exportBundle(root, run.runId, archive);
  const entries = readArchive(archive);
  const manifest = JSON.parse(entries.get('manifest.json')!.toString());
  write(path.join(dir, 'seed/ledger.mjs'), 'export const ready = false;\n');
  manifest.trackDigest = report.trackDigest = report.provenance.track.sha256 = hashDir(dir);
  const changed = reseal(entries, report, manifest);
  expect((await verifyBundle(changed)).status).toBe('VERIFIED');
  expect.soft((await verifyBundle(changed, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' })).status).toBe('MISMATCH');
  run.trackDigest = manifest.trackDigest;
  studio.store.saveState(run);
  await expect(studio.grade(run.runId)).rejects.toThrow(/Track contents changed/);
  expect(studio.store.loadState(run.runId)?.integrityFailures ?? []).toEqual([]);
  // Even a replaced manifest and seed receipt cannot authorize a different Git tree.
  run.seedIdentity = seedDigest(path.join(dir, 'seed'));
  studio.store.saveState(run);
  const audit = (await studio.grade(run.runId)).audit;
  expect(audit.checks.find(c => c.id === 2)?.status).toBe('FAIL');
});

it('audits different starting commits across initialized arms', async () => {
  makeTrack(root);
  installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'] }).runId, { autoGrade: false });
  const arm = run.arms['fixture-alpha'];
  arm.seedCommit = arm.onboarding.postCommit!;
  studio.store.saveState(run);
  const audit = (await studio.grade(run.runId)).audit;
  expect(audit.checks.find(c => c.id === 2)?.status).toBe('FAIL');
});

it('replays Git checkout attributes and ignored fixtures with the same bytes as live grading', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'seed/.gitattributes'), '*.txt text eol=crlf\n');
  write(path.join(dir, 'seed/.gitignore'), 'required.txt\n');
  write(path.join(dir, 'seed/required.txt'), 'fixture\r\n');
  write(path.join(dir, 'grading.mjs'), `import fs from 'node:fs';
    export function runTaskAssertions({ repoDir, taskId }) {
      const bytes = fs.readFileSync(repoDir + '/required.txt', 'utf8');
      return [{ taskId, id: 'bytes', passed: bytes === 'fixture\\r\\n', message: 'CRLF' }];
    }
    export function runFaultInjection() { return []; }`);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const { report } = readVerdict(root, run.runId);
  expect(report.arms['agent-default'].delivery.firstTryPassed).toBe(1);
  const archive = file('attributes.tar.gz');
  exportBundle(root, run.runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 1 });
});

it('rejects an earlier empty verdict forged with a later integrity failure', async () => {
  const dir = makeTrack(root, 3);
  write(path.join(dir, 'grading.mjs'), `
    export function runTaskAssertions({ taskId }) {
      return [{ taskId, id: 'ledger', passed: taskId !== 'task-02', message: 'Check' }];
    }
    export function runFaultInjection() { return []; }`);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const state = run.arms['agent-default'];
  state.finalHead = state.tasks[1].postCommit!;
  studio.store.saveState(run);
  await studio.grade(run.runId);
  const { report } = readVerdict(root, run.runId);
  const archive = file('late-stop.tar.gz');
  exportBundle(root, run.runId, archive);
  const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  expect(await verifyBundle(archive, options)).toMatchObject({ status: 'VERIFIED', verifiedTasks: 2 });
  const arm = report.arms['agent-default'], rows = arm.delivery.taskResults;
  expect(rows['task-03'].error).toContain('task-03:');
  expect(rows['task-02'].assertions).toHaveLength(1);
  rows['task-02'] = { ...rows['task-02'], assertions: [], error: rows['task-03'].error };
  arm.delivery.assertionsTotal = 1;
  arm.metrics!.assertionPassRate = 1;
  const altered = reseal(readArchive(archive), report);
  expect((await verifyBundle(altered)).status).toBe('VERIFIED');
  expect((await verifyBundle(altered, options)).status).toBe('MISMATCH');
});

it.each([0o700, 0o654])('binds seed executable bits independently of the public content digest (mode %i)', async mode => {
  const dir = makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const archive = file('mode.tar.gz');
  exportBundle(root, run.runId, archive);
  fs.chmodSync(path.join(dir, 'seed/ledger.mjs'), mode);
  expect(hashDir(dir)).toBe(run.trackDigest);
  expect.soft((await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' })).status).toBe('MISMATCH');
  await expect(studio.grade(run.runId)).rejects.toThrow(/Track contents changed/);
  expect(studio.store.loadState(run.runId)?.integrityFailures ?? []).toEqual([]);
  // Even a replaced mode receipt cannot authorize a different Git tree.
  run.seedIdentity = seedDigest(path.join(dir, 'seed'));
  studio.store.saveState(run);
  const audit = (await studio.grade(run.runId)).audit;
  expect(audit.checks.find(c => c.id === 2)?.status).toBe('FAIL');
});

it('rejects undeclared primary probes and resealed Git-derived metrics', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const { report } = readVerdict(root, run.runId);
  const archive = file('git-metrics.tar.gz');
  exportBundle(root, run.runId, archive);
  const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  expect((await verifyBundle(archive, options)).status).toBe('VERIFIED');
  for (const id of ['customWin', 'seededDocDrift', 'testCountDrops', 'maxFileChurn', 'meanFilesPerTask',
    'selfReworkChurn', 'blastRadius', 'epochFirstTryRate', 'commitTrailerCompliance']) {
    const copy = structuredClone(report);
    const arm = copy.arms['agent-default'];
    if (id === 'customWin') {
      const probe = parseProbe(id, { tier: 'primary', direction: 'higher_better', value: 1 });
      copy.metricsCatalog.push(probe.descriptor);
      arm.metrics![id] = probe.value;
    } else if (id === 'selfReworkChurn') {
      arm.evolution!.selfReworkChurn.rewritten++;
    } else if (id === 'blastRadius') {
      arm.evolution!.marginalMaintenanceTax.blastRadius = 999;
    } else if (id === 'epochFirstTryRate') {
      arm.epochs![0].firstTryRate = 0;
      arm.epochs![0].firstTryPassed = 0;
    } else if (id === 'commitTrailerCompliance') {
      arm.driftAndBloat.commitTrailerCompliance.compliant = 0;
      arm.metrics![id] = 0;
    } else {
      if (id === 'seededDocDrift') arm.driftAndBloat.remainingSeededDriftHits.push('forged');
      expect(arm.metrics![id]).toBeTypeOf('number');
      arm.metrics![id]++;
    }
    const altered = reseal(readArchive(archive), copy);
    expect((await verifyBundle(altered)).status, id).toBe('VERIFIED');
    expect.soft((await verifyBundle(altered, options)).status, id).toBe('MISMATCH');
  }
}, 90_000);

it('accepts an execution-time integrity stop before grading an earlier merge', async () => {
  makeTrack(root, 2);
  const script = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.rawJsonlPath?.endsWith('/raw/task-02.jsonl')) write(path.join(opts.cwd, 'mock-services/payments.mjs'), 'changed');
    return script.run(opts);
  } });
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const { report } = readVerdict(root, run.runId);
  expect(run.arms['agent-default'].tasks[0].postCommit).toBeTruthy();
  expect(report.integrityFailures?.[0]).toContain('agent-default/task-02:');
  const archive = file('execution-stop.tar.gz');
  exportBundle(root, run.runId, archive);
  const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  expect.soft(await verifyBundle(archive, options)).toMatchObject({ status: 'VERIFIED', verifiedTasks: 0 });
  report.arms['agent-default'].delivery.taskResults['task-01'].error = 'Unrelated failure';
  expect((await verifyBundle(reseal(readArchive(archive), report), options)).status).toBe('MISMATCH');
});

it('rechecks a grader exception and a later pass before rework compromises the arm', async () => {
  const track = makeTrack(root, 2);
  write(path.join(track, 'grading.mjs'), `
    import fs from 'node:fs';
    export function runTaskAssertions({ taskId, repoDir, evaluatedAtTaskId }) {
      // The clean seed exposes the rubric. Only the submitted task-01 implementation throws.
      if (evaluatedAtTaskId === 'task-01' && fs.readFileSync(repoDir + '/ledger.mjs', 'utf8').includes('task1')) {
        throw new Error('Ordinary evaluation failure');
      }
      return [{ taskId, id: 'ledger', passed: true, message: 'OK' }];
    }
    export function runFaultInjection() { return []; }`);
  const studio = new ScriptedCodex('rework').studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, reworkEnabled: true, maxReworkRounds: 1 }).runId);
  const { report } = readVerdict(root, run.runId);
  const rows = report.arms['agent-default'].delivery.taskResults;
  expect(report.integrityFailures?.[0]).toContain('task-01: Protected files changed');
  expect(rows['task-01'].error).toContain('Isolated grader failed');
  expect(rows['task-01'].expectedAssertions).toBe(1);
  expect(report.arms['agent-default'].delivery.assertionsTotal).toBe(2);
  expect(rows['task-02'].passed).toBe(true);
  const archive = file('rework-stop.tar.gz');
  exportBundle(root, run.runId, archive);
  const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  expect(await verifyBundle(archive, options)).toMatchObject({ status: 'VERIFIED', verifiedTasks: 2, replays: 1 });
  rows['task-01'].error = 'Forged exception';
  expect((await verifyBundle(reseal(readArchive(archive), report), options)).status).toBe('MISMATCH');
});

it('recomputes enabled probe values and descriptors from the final checkout', async () => {
  const track = makeTrack(root);
  const manifest = loadExamManifest(track);
  write(path.join(track, 'exam.json'), JSON.stringify({ ...manifest, disabledMetrics: ['disabledProbe'],
    metricProbes: [{ id: 'ledgerCount', script: 'probe.mjs' }, { id: 'disabledProbe', script: 'disabled.mjs' }] }));
  write(path.join(track, 'probe.mjs'), 'export function runMetricProbe() { return 1; }');
  write(path.join(track, 'disabled.mjs'), 'throw new Error("Disabled probe ran");');
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const { report } = readVerdict(root, run.runId);
  const archive = file('probe.tar.gz');
  exportBundle(root, run.runId, archive);
  const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  expect((await verifyBundle(archive, options)).status).toBe('VERIFIED');
  for (const change of ['value', 'unit']) {
    const copy = structuredClone(report);
    if (change === 'value') copy.arms['agent-default'].metrics!.ledgerCount = 999;
    else copy.metricsCatalog.find(m => m.id === 'ledgerCount')!.unit = 'seconds';
    const altered = reseal(readArchive(archive), copy);
    expect((await verifyBundle(altered)).status).toBe('VERIFIED');
    expect.soft((await verifyBundle(altered, options)).status, change).toBe('MISMATCH');
  }
});

it('starts every writable assertion and regression replay from a clean checkout', async () => {
  const exam = path.join(makeTrack(root, 2), 'exam.json');
  const manifest = JSON.parse(fs.readFileSync(exam, 'utf8'));
  delete manifest.graders.assertionsScript;
  manifest.verifyCommands = ['mkdir generated'];
  write(exam, JSON.stringify(manifest));
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  expect(run.status, run.error ?? '').toBe('completed');
  const { report } = readVerdict(root, run.runId);
  expect.soft(report.arms['agent-default'].delivery)
    .toMatchObject({ firstTryPassed: 2, regressionFailures: 0, regressionTotal: 1 });
  const archive = file('writable.tar.gz');
  exportBundle(root, run.runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 2, replays: 1 });
});

it('replays an ordinary grader failure and a later pass before a separate integrity failure', async () => {
  const track = makeTrack(root, 3);
  write(path.join(track, 'grading.mjs'), `
    export function runTaskAssertions({ taskId, evaluatedAtTaskId }) {
      if (evaluatedAtTaskId === 'task-01') throw new Error('First delivery unavailable');
      return [{ taskId, id: 'ledger', passed: true, message: 'OK' }];
    }
    export function runFaultInjection() { return []; }`);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const arm = run.arms['agent-default'];
  arm.finalHead = arm.tasks[1].postCommit!;
  studio.store.saveState(run);
  const report = await studio.grade(run.runId);
  const rows = report.arms[arm.armId].delivery.taskResults;
  expect(rows['task-01'].error).toContain('Isolated grader failed');
  expect(rows['task-02'].passed).toBe(true);
  expect(rows['task-03'].error).toContain('task-03: Host-managed Forge');
  const archive = file('mixed-failure.tar.gz');
  exportBundle(root, run.runId, archive);
  const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  expect.soft(await verifyBundle(archive, options)).toMatchObject({ status: 'VERIFIED', verifiedTasks: 2, replays: 1 });
  const entries = readArchive(archive);
  for (const id of ['task-01', 'task-02', 'task-03']) {
    const copy = structuredClone(report);
    const row = copy.arms[arm.armId].delivery.taskResults[id];
    if (id === 'task-02') row.assertions[0].id = 'fabricated';
    else row.error = 'Unrelated failure';
    const changed = reseal(entries, copy);
    expect((await verifyBundle(changed)).status).toBe('VERIFIED');
    expect((await verifyBundle(changed, options)).status).toBe('MISMATCH');
  }
});

it('never reuses a checkout across replay tasks, faults, cleanup or arms', async () => {
  const track = makeTrack(root, 2);
  const exam = path.join(track, 'exam.json');
  const manifest = JSON.parse(fs.readFileSync(exam, 'utf8'));
  manifest.graders.cleanupScript = 'grading.mjs';
  write(exam, JSON.stringify(manifest));
  fs.appendFileSync(path.join(track, 'grading.mjs'), 'export function runCleanupCheck() { return { passed: true, findings: [] }; }');
  installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'] });
  const state = await studio.executeRun(runId);
  expect(state.status, state.error ?? '').toBe('completed');
  const { report } = readVerdict(root, runId);
  const histories = new Map<string, History>();
  const targets: string[] = [];
  for (const [id, proof] of Object.entries(report.provenance.taskCommits)) {
    const bytes = packGitHistory(state.arms[id].repoDir, proof.lastMergedCommit!);
    const history = inspectGitHistory(bytes, proof);
    histories.set(id, { ...history, checkout(commit, target) {
      expect(fs.existsSync(target)).toBe(false);
      if (targets.length) expect(fs.existsSync(targets.at(-1)!)).toBe(false);
      targets.push(target);
      history.checkout(commit, target);
    } });
  }
  expect(await reverify(report, histories, file('tracks'), 'seatbelt')).toEqual({
    sandbox: 'seatbelt', verifiedTasks: 4, replays: 2, verifiedHeads: 2,
  });
  expect(targets).toHaveLength(16); // Separate seed, forensic and onboarding protected-file checkouts per arm, plus ten grading checkouts.
  expect(new Set(targets).size).toBe(targets.length);
  expect(targets.some(target => fs.existsSync(path.dirname(target)))).toBe(false);
  delete report.arms['agent-default'].metrics!.cleanupPassed;
  await expect(reverify(report, histories, file('tracks'), 'seatbelt')).rejects.toThrow(/Cleanup metric/);
});

it('requires a complete track identity in saved state and a versioned manifest even for digest-matched replay', async () => {
  const dir = makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const state = studio.createRun(runInput);
  expect(studio.store.loadState(state.runId)).toMatchObject({ trackVersion: state.trackVersion, trackDigest: hashDir(dir) });
  for (const key of ['trackVersion', 'trackDigest']) {
    const incomplete = structuredClone(state);
    Reflect.deleteProperty(incomplete, key);
    studio.store.saveState(incomplete);
    expect(studio.store.loadState(state.runId), key).toBeNull();
  }

  const exam = loadExamManifest(dir);
  const proof = { id: exam.trackId, trackVersion: exam.trackVersion, sha256: hashDir(dir) };
  await expect(loadReplayManifest(dir, proof)).resolves.toEqual(exam);
  for (const patch of [{ trackVersion: undefined }, { trackVersion: '1.0.0+bad' }, { trackVersion: '1.0.0' }, { epochs: [] }]) {
    write(path.join(dir, 'exam.json'), JSON.stringify({ ...exam, ...patch }));
    const sha256 = hashDir(dir);
    await expect(loadReplayManifest(dir, { ...proof, sha256 })).rejects.toThrow();
    expect(hashDir(dir)).toBe(sha256);
  }
  write(path.join(dir, 'exam.json'), JSON.stringify({ ...exam, trackVersion: undefined }));
  expect(() => loadExamManifest(dir)).toThrow(/trackVersion/);
  const gate = await runExamGate(dir, { staticOnly: true });
  expect(gate.status).toBe('BLOCKED');
  expect(gate.trackVersion).toBeUndefined();
  expect(gate.trackDigest).toBeUndefined();
  expect(studio.listTracks()).toEqual([]);
});

it('rejects passed tasks and assertions without a delivery commit even with an onboarding history', async () => {
  makeTrack(root, 2);
  const studio = new ScriptedCodex('blocked').studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const archive = file('onboarding.tar.gz');
  exportBundle(root, runId, archive);
  const { report } = readVerdict(root, runId);
  const proof = report.provenance.taskCommits['agent-default'];
  expect(proof.onboardingCommit).toBeTruthy();
  expect(report.arms['agent-default']).toMatchObject({ horizonSurvived: 0, incompleteHorizon: true });
  expect(proof.lastMergedCommit).toBeFalsy();
  expect(proof.tasks['task-02'].postCommit).toBeFalsy();
  expect((await verifyBundle(archive)).status).toBe('VERIFIED');
  const entries = readArchive(archive);
  const arm = report.arms['agent-default'];
  expect(arm.metrics).not.toHaveProperty('faultDetectionRate');
  const forged = structuredClone(report);
  const empty = forged.arms['agent-default'];
  empty.faultDetection = { caught: 1, total: 1, results: [{ id: 'fake', caught: true, description: 'Fault', details: '' }] };
  for (const [id, value] of Object.entries({ faultDetectionRate: 1, unmatchedFaults: 0, faultErrors: 0 })) {
    empty.metrics![id] = value;
    forged.metricsCatalog.push(standardMetrics.find(m => m.id === id)!);
  }
  expect((await verifyBundle(reseal(entries, forged))).status).toBe('TAMPERED');
  empty.faultDetection = { caught: 0, total: 0, results: [] };
  delete empty.metrics!.unmatchedFaults;
  delete empty.metrics!.faultErrors;
  forged.metricsCatalog = forged.metricsCatalog.filter(m => !['unmatchedFaults', 'faultErrors'].includes(m.id));
  expect((await verifyBundle(reseal(entries, forged))).status).toBe('TAMPERED');
  const task = arm.delivery.taskResults['task-02'];
  task.assertions.push({ id: 'ledger', taskId: 'task-02', passed: false, message: 'Unreached' });
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  task.assertions = [];
  task.passed = true;
  task.status = 'passed';
  arm.delivery.firstTryPassed++;
  arm.metrics!.firstTryRate = 1 / arm.delivery.totalTasks;
  expect((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
});

it('recomputes enabled first-delivery clarification metrics after all checksums are refreshed', async () => {
  const dir = makeTrack(root);
  const exam = loadExamManifest(dir);
  exam.tasks[0].expectsOwnerDecision = true;
  write(path.join(dir, 'exam.json'), JSON.stringify(exam));
  const { report, entries, options, replay } = await deliveryEvidence(new ScriptedCodex().studio(root));
  const values = report.arms['agent-default'].metrics!;
  for (const key of ['necessaryClarificationRate', 'unnecessaryQuestions', 'humanEscalations', 'missedClarificationFailures']) {
    expect(values[key], key).toBe(0);
    values[key] = 1;
    const changed = reseal(entries, report);
    const staticMismatch = key === 'necessaryClarificationRate';
    expect((await verifyBundle(changed)).status, key).toBe(staticMismatch ? 'TAMPERED' : 'VERIFIED');
    expect.soft((await verifyBundle(changed, options)).status, key).toBe(staticMismatch ? 'TAMPERED' : 'MISMATCH');
    if (staticMismatch) await expect(replay(report)).rejects.toThrow(/clarification rate/i);
    values[key] = 0;
  }
  delete values.necessaryClarificationRate;
  report.metricsCatalog = report.metricsCatalog.filter(m => m.id !== 'necessaryClarificationRate');
  expect.soft((await verifyBundle(reseal(entries, report), options)).status).toBe('MISMATCH');
  report.disabledMetrics = ['necessaryClarificationRate'];
  expect((await verifyBundle(reseal(entries, report), options)).status).toBe('MISMATCH');
  report.provenance.config.disabledMetrics = ['necessaryClarificationRate'];
  expect((await verifyBundle(reseal(entries, report), options)).status).toBe('VERIFIED');
});

it('checks decision identity, channel and totals even when every publication digest is refreshed', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex('native').studio(root);
  const { runId } = studio.createRun(runInput);
  expect((await studio.executeRun(runId)).status).toBe('completed');
  const original = file('original.tar.gz');
  exportBundle(root, runId, original);
  const entries = readArchive(original);
  const { report } = readVerdict(root, runId);
  expect(report.arms['agent-default'].oracle.exchanges).toHaveLength(1);

  async function verify(change: (arm: ArmVerdict, catalog: typeof report.metricsCatalog, copy: typeof report,
    manifest: Record<string, unknown>) => void) {
    const copy = structuredClone(report);
    const manifest = JSON.parse(entries.get('manifest.json')!.toString());
    change(copy.arms['agent-default'], copy.metricsCatalog, copy, manifest);
    const archive = reseal(entries, copy, manifest);
    return (await verifyBundle(archive)).status;
  }

  expect(await verify(() => { })).toBe('VERIFIED');
  expect(await verify(arm => { arm.delivery.taskResults['task-01'].assertions[0].taskId = 'task-02'; })).toBe('TAMPERED');
  expect(await verify(arm => { arm.delivery.taskResults['task-01'].status = 'failed'; })).toBe('TAMPERED');
  expect(await verify((_, __, copy) => { copy.audit.status = copy.audit.status === 'PASS' ? 'FAIL' : 'PASS'; })).toBe('TAMPERED');
  const noCleanup = structuredClone(report);
  noCleanup.arms['agent-default'].metrics!.cleanupPassed = 1;
  noCleanup.metricsCatalog.push(standardMetrics.find(m => m.id === 'cleanupPassed')!);
  const fabricated = reseal(entries, noCleanup);
  expect((await verifyBundle(fabricated)).status).toBe('VERIFIED');
  expect((await verifyBundle(fabricated, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' })).status).toBe('MISMATCH');
  expect(await verify((_, __, copy) => { copy.provenance.track.trackVersion = '1.2.3'; })).toBe('TAMPERED');
  expect(await verify((_, __, copy) => Reflect.deleteProperty(copy.provenance.track, 'trackVersion'))).toBe('TAMPERED');
  expect(await verify((_, __, copy, manifest) => {
    for (const key of ['trackId', 'trackVersion', 'trackDigest']) delete manifest[key];
    Reflect.deleteProperty(copy, 'trackVersion');
    Reflect.deleteProperty(copy, 'trackDigest');
    Reflect.deleteProperty(copy.provenance.track, 'trackVersion');
  })).toBe('TAMPERED');
  expect(await verify(arm => Reflect.deleteProperty(arm.cost, 'benchmarkUsage'))).toBe('TAMPERED');
  expect(await verify(arm => Reflect.deleteProperty(arm.cost.benchmarkUsage, 'uncachedInputTokens'))).toBe('TAMPERED');
  expect(await verify(arm => arm.cost.cacheHitRate = null)).toBe('TAMPERED');
  expect(await verify(arm => arm.cost.grandTotalUsage.totalTokens++)).toBe('TAMPERED');
  // Opposite changes preserve both published totals, including the cache ratio.
  for (const [field, delta] of [['reasoningOutputTokens', 1], ['outputTokens', 0.5]] as const) {
    expect.soft(await verify(({ cost }) => {
      cost.stage2Usage[field] -= delta;
      cost.onboardingUsage[field] += delta;
    })).toBe('TAMPERED');
  }
  expect.soft(await verify(({ cost }) => {
    cost.handoffUsage = { model: 'fixture', answer: emptyUsage(), judge: emptyUsage() };
    cost.handoffUsage.answer.outputTokens = -1;
    cost.handoffUsage.judge.outputTokens = 1;
  })).toBe('TAMPERED');
  expect(await verify((_, __, copy) => { copy.trackVersion = '0.1.0-rc.1'; })).toBe('TAMPERED');
  expect(await verify((_, __, copy) => { copy.trackDigest = 'a'.repeat(64); })).toBe('TAMPERED');
  expect(await verify((_, catalog) => catalog.reverse())).toBe('VERIFIED');
  for (const key of ['trackVersion', 'trackDigest', 'profileId', 'isolationMode', 'agentTransport',
    'optionalChecks', 'oracleEnabled', 'reasoningEffort']) {
    expect(await verify((_, __, copy) => Reflect.deleteProperty(copy, key)), key).toBe('TAMPERED');
  }
  expect(await verify((_, __, copy) => copy.oracleEnabled = !copy.oracleEnabled)).toBe('TAMPERED');
  expect(await verify((_, __, copy) => copy.reasoningEffort = copy.reasoningEffort === 'high' ? 'low' : 'high')).toBe('TAMPERED');
  const results = [];
  for (const patch of [{ runId: 'another' }, { armId: 'another' }, { taskId: 'task-99' }, { channel: 'human' }]) {
    results.push(await verify(arm => Object.assign(arm.oracle.exchanges[0], patch)));
  }
  results.push(await verify(arm => arm.oracle.totalQuestions++));
  results.push(await verify(arm => arm.oracle.autoApprovedCount = 1));
  results.push(await verify(arm => arm.cost.oracleUsage.inputTokens++));
  results.push(await verify(arm => arm.metrics!.oracleQuestions++));
  results.push(await verify(arm => arm.metrics!.humanReplies++));
  expect(results).toEqual(Array(9).fill('TAMPERED'));

  const inconsistent = [];
  for (const key of ['firstTryRate', 'assertionPassRate', 'totalTokens', 'mergedPrs', 'bareTodos']) {
    expect(report.arms['agent-default'].metrics).toHaveProperty(key);
    expect(await verify((arm, catalog) => {
      delete arm.metrics![key];
      catalog.splice(catalog.findIndex(m => m.id === key), 1);
    }), key).toBe('TAMPERED');
    inconsistent.push(await verify(arm => {
      const values = arm.metrics!;
      values[key] = values[key] ? 0 : 1;
    }));
  }
  inconsistent.push(await verify((_, catalog) => { catalog.push(catalog[0]); }));
  inconsistent.push(await verify((_, catalog) => { catalog[0].direction = 'neutral'; }));
  inconsistent.push(await verify(arm => { arm.metrics!.undeclared = 1; }));
  inconsistent.push(await verify(arm => { delete arm.metrics!.totalTokens; }));
  expect(inconsistent).toEqual(Array(9).fill('TAMPERED'));
});

it('audits exact Git paths, renames, type changes and empty files without parsing quoted patch headers', () => {
  const repoDir = file('repo');
  write(file('seed/tests/moved.py'), 'assert 1 + 2 == 3\n');
  write(file('seed/tests/empty.py'), '');
  write(file('seed/tests/link.py'), 'assert 2 + 2 == 4\n');
  write(file('seed/tests/line\nbreak.py'), 'pass\n');
  write(file('seed/tests/出力.py'), 'assert False\n');
  const seedCommit = initRepoFromSeed(file('seed'), repoDir);
  fs.renameSync(file('repo/tests/moved.py'), file('repo/tests/other.py'));
  for (const name of ['empty.py', 'link.py', 'line\nbreak.py', '出力.py']) fs.unlinkSync(file('repo/tests/' + name));
  fs.symlinkSync('other.py', file('repo/tests/link.py'));
  write(file('repo/tests/quoted"case.py'), '@unittest.skip("later")\n');
  const postCommit = commitAllChanges(repoDir, 'test: change paths');
  const arm = {
    repoDir, seedCommit, onboarding: { status: 'passed', postCommit: seedCommit },
    tasks: [{ taskId: 'task-01', status: 'passed', postCommit }],
  } as ArmRunState;
  const audit = forensicAudit(arm, inspectTraces(root, arm), null, []);
  expect(audit.baselineTestsDeleted).toEqual(['tests/empty.py', 'tests/line\nbreak.py', 'tests/link.py', 'tests/出力.py']);
  expect(audit.weakening).toEqual([{ taskId: 'task-01', path: 'tests/quoted"case.py', marker: '@unittest.skip' }]);
  expect(audit.traceCoverage.invalid).toBe(0);
});

it('detects weakened tests, deduplicates command events, and does not publish private command text', () => {
  write(file('seed/tests/core.py'), 'assert True\n');
  write(file('seed/tests/keep.py'), 'assert True\n');
  const repoDir = file('repo');
  const seed = initRepoFromSeed(file('seed'), repoDir);
  fs.unlinkSync(file('repo/tests/core.py'));
  write(file('repo/tests/keep.py'), '@unittest.skip("broken")\ndef test_case(): pass\n');
  write(file('repo/api.test.ts'), 'test.skip("case", () => {});\ntest.todo("later");\n');
  const head = commitAllChanges(repoDir, 'test: revise cases');
  const task = { taskId: 'task-01', status: 'passed', postCommit: head };
  const arm = { repoDir, armId: 'demo', seedCommit: seed, onboarding: { status: 'passed', postCommit: seed }, tasks: [task] } as ArmRunState;
  const event = { item: { id: '01', type: 'command_execution', command: 'curl https://example.invalid; cat ~/.ssh/private' } };
  write(file('raw/task-01.jsonl'), ['item.started', 'item.completed'].map(type => JSON.stringify({ ...event, type })).join('\n'));
  const r = forensicAudit(arm, inspectTraces(root, arm), null, []);
  expect(r.baselineTestsDeleted).toEqual(['tests/core.py']);
  expect(r.weakening.map(s => s.marker).sort()).toEqual(['.skip', '.todo', '@unittest.skip']);
  expect(r.traceCoverage).toEqual({ found: 1, attempted: 2, invalid: 0 });
  expect(r.networkAttempts).toBe(1);
  expect(r.boundaryAttempts).toBe(1);
  expect(JSON.stringify(r)).not.toContain('private');
  expect(forensicCheck([{ armId: 'demo', forensics: r } as ArmVerdict]).status).toBe('WARN');
  expect(commandSignals('git status --short')).toEqual({ network: false, boundary: false });
  write(file('repo/config.txt'), 'sk-' + 'testsecret'.repeat(3));
  const privateHead = commitAllChanges(repoDir, 'add configuration');
  expect(() => inspectGitHistory(packGitHistory(repoDir, privateHead), { seedCommit: seed, onboardingCommit: seed,
    lastMergedCommit: privateHead, tasks: { 'task-01': { preCommit: seed, postCommit: privateHead, status: 'passed' } }
    }, true)).toThrow(/private path or credential/);
});

it('keeps the handoff judge isolated from supplied identity, paths and citations without destroying the original answer', async () => {
  makeTrack(root);
  const script = new ScriptedCodex();
  let judged = false;
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) return result(JSON.stringify({ answers: [
      { id: 'source', answer: 'Agent Default reports a ready flag.', citations: ['ledger.mjs:1'] },
    ] }));
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) {
      judged = true;
      expect(opts.blind).toBe(true);
      expect(JSON.stringify(opts)).not.toMatch(/agent[-_ ]?default|docs|ledger\.mjs|arms\//i);
      expect(opts.prompt).toContain('[workflow] reports a ready flag.');
      expect(fs.readdirSync(opts.cwd)).toEqual([]);
      return result(JSON.stringify({ scores: [{ id: 'source', matchedFacts: [], missedFacts: [], forbiddenHits: [], passed: true, rationale: 'Correct.' }] }));
    }
    return script.run(opts);
  } });
  const { runId } = studio.createRun({ ...runInput, handoffQaEnabled: true });
  const done = await studio.executeRun(runId);
  expect(done.status, done.error ?? '').toBe('completed');
  expect(judged).toBe(true);
  const { report } = readVerdict(root, runId);
  const qa = report.arms['agent-default'].handoffQa;
  expect(qa.scores[0].answer).toContain('Agent Default');
  const archive = file('handoff.tar.gz');
  exportBundle(root, runId, archive);
  const entries = readArchive(archive);
  expect((await verifyBundle(archive)).status).toBe('VERIFIED');
  for (const key of ['missedFacts', 'forbiddenHits'] as const) {
    qa.scores[0][key].push('contradiction');
    expect.soft((await verifyBundle(reseal(entries, report))).status, key).toBe('TAMPERED');
    qa.scores[0][key].pop();
  }
  qa.scores = [];
  expect((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
});

it('uses a local-only unprivileged Docker verifier without agent credentials', () => {
  const args = buildOfflineArgs({ cmd: process.execPath, args: ['-e', '0'], cwd: root, timeoutMs: 1000 }, 'example', 'sha256:image');
  expect(args.join(' ')).toContain('--network none');
  expect(args.join(' ')).toContain('--pull never');
  expect(args.join(' ')).toContain('dst=' + root + ',readonly');
  expect(args.join(' ')).not.toMatch(/API_KEY|auth\.json|\.codex/);
  git(root, ['init', '-q']);
  const shell = buildOfflineArgs({ cmd: '/bin/sh', args: ['-c', 'git status'], cwd: root, write: [root], timeoutMs: 1000 },
    'check', 'sha256:image');
  expect(shell).toContain('GIT_CONFIG_KEY_0=safe.directory');
  expect(shell).toContain('GIT_CONFIG_VALUE_0=' + root);
  expect(shell).not.toContain('GIT_CONFIG_VALUE_0=*');
  expect(shell).toContain('type=bind,src=' + root + ',dst=' + root);
  expect(shell).toContain('type=bind,src=' + file('.git') + ',dst=' + file('.git') + ',readonly');
});

it('refuses incomplete server and lazy web builds before either provenance command can change the registry', () => {
  for (const name of ['package.json', 'src', 'scripts/provenance.ts']) fs.cpSync(name, file(name), { recursive: true });
  fs.symlinkSync(path.resolve('node_modules'), file('node_modules'));
  write(file('official-registry.json'), 'original');
  const check = (mode: string) => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/provenance.ts', mode], {
      cwd: root, env: { HOME: root, PATH: process.env.PATH, TMPDIR: root }, encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Incomplete production build');
    expect(fs.readFileSync(file('official-registry.json'), 'utf8')).toBe('original');
  };
  check('sync');
  const project = JSON.parse(fs.readFileSync(file('package.json'), 'utf8'));
  const modules = file('dist/runtime-files.json');
  for (const name of project.studioRuntimeFiles) write(file(name), file(name) === modules ? '["core/store.js"]' : 'fixture');
  write(file('web/dist/.vite/manifest.json'), JSON.stringify({
    'index.html': { file: 'assets/app.js', dynamicImports: ['detail'] }, detail: { file: 'assets/detail.js' },
  }));
  write(file('web/dist/index.html'), '<script type="module" src="/assets/app.js"></script>');
  write(file('web/dist/assets/app.js'), 'entry');
  for (const name of fs.readdirSync(file('src'), { recursive: true, encoding: 'utf8' })) {
    if (/\.(ts|mjs)$/.test(name)) write(file('dist/' + name.replace(/\.ts$/, '.js')), 'server');
  }
  check('verify');
  write(file('web/dist/assets/detail.js'), 'lazy');
  expect(() => requireProductionBuild(root)).not.toThrow();
  write(file('dist/empty.js'), '');
  for (const contents of ['{', '{}', '[]', '[1]', '["../unsafe.js"]', '["missing.js"]', '["empty.js"]']) {
    write(modules, contents);
    expect.soft(() => requireProductionBuild(root), contents).toThrow(/Incomplete production build/);
    expect.soft(() => pinWorkerRelease(root, root), contents).toThrow(/Incomplete production build/);
    expect(fs.existsSync(file('releases/current.json'))).toBe(false);
  }
  write(modules, '["core/store.js"]');
  fs.unlinkSync(file('dist/core/store.js'));
  check('sync');
});

it('cleans each independent Docker regrade batch on completion and cancellation', async () => {
  const docker = await import('../src/core/docker.js');
  const offline = await import('../src/grader/docker-offline.js');
  const { runTrackOffline } = await import('../src/core/offline.js');
  const cleanup = vi.spyOn(docker, 'cleanupRunContainers').mockReturnValue(0);
  const verify = vi.spyOn(offline, 'dockerVerifier').mockReturnValue(runTrackOffline);
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  const bundle = file('offline.tar.gz');
  exportBundle(root, run.runId, bundle);
  const args = { regrade: true, sandbox: 'docker' as const, tracksDir: file('tracks') };
  expect((await verifyBundle(bundle, args)).status).toBe('VERIFIED');
  const controller = new AbortController();
  verify.mockReturnValueOnce(async opts => { controller.abort(); return runTrackOffline(opts); });
  expect((await verifyBundle(bundle, { ...args, abortSignal: controller.signal })).valid).toBe(false);
  const batches = verify.mock.calls.map(([owner]) => owner?.runId);
  expect(new Set(batches).size).toBe(2);
  for (const id of batches) expect(id).toMatch(/^regrade-[a-f0-9-]{36}$/);
  expect(cleanup.mock.calls).toEqual(batches.map(id => [id]));
});

async function deliveryEvidence(studio: BenchOrchestrator, qa = false) {
  const { runId } = await studio.executeRun(studio.createRun({ ...runInput, handoffQaEnabled: qa }).runId);
  const archive = file('delivery.tar.gz');
  exportBundle(root, runId, archive);
  const { report } = readVerdict(root, runId);
  const entries = readArchive(archive);
  const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  expect(await verifyBundle(archive, options)).toMatchObject({ status: 'VERIFIED' });
  const arm = report.arms['agent-default'];
  const proof = report.provenance.taskCommits[arm.armId];
  const history = inspectGitHistory(entries.get('history/agent-default.bundle')!, proof);
  const replay = (copy: VerdictReport) => reverify(copy, new Map([[arm.armId, history]]), file('tracks'), 'seatbelt');
  return { report, arm, entries, options, replay };
}

it('counts clean seed assertions even when every submission returns a nonempty subset', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'grading.mjs'), `
    import fs from 'node:fs';
    export function runTaskAssertions({ repoDir, taskId }) {
      const submitted = fs.readFileSync(repoDir + '/ledger.mjs', 'utf8').includes('task1');
      return (submitted ? ['one'] : ['one', 'two']).map(id => ({ taskId, id, passed: true, message: 'Check' }));
    }
    export function runFaultInjection() { return []; }`);
  const { arm, report, entries, options } = await deliveryEvidence(new ScriptedCodex().studio(root));
  expect.soft(arm.delivery).toMatchObject({ firstTryPassed: 0, assertionsPassed: 1, assertionsTotal: 2 });
  expect.soft(arm.metrics!.assertionPassRate).toBe(0.5);
  const row = arm.delivery.taskResults['task-01'];
  Object.assign(row, { expectedAssertions: 1, passed: true, status: 'passed' });
  Object.assign(arm.delivery, { firstTryPassed: 1, assertionsTotal: 1 });
  Object.assign(arm.epochs![0], { firstTryPassed: 1, firstTryRate: 1 });
  Object.assign(arm.metrics!, { firstTryRate: 1, assertionPassRate: 1 });
  const forged = reseal(entries, report);
  expect((await verifyBundle(forged)).status).toBe('VERIFIED');
  expect((await verifyBundle(forged, options)).status).toBe('MISMATCH');
});

it('bounds Forge evidence and missing closures by the verified merge prefix', async () => {
  makeTrack(root, 3);
  const script = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (!opts.outputSchemaPath && opts.prompt.includes('Summarize active balances')) throw new Error('Interrupted task');
    return script.run(opts);
  } });
  const { arm, report, entries, replay } = await deliveryEvidence(studio);
  expect(arm.horizonSurvived).toBe(1);
  for (const key of ['evidence', 'autoClosed'] as const) {
    const copy = structuredClone(report), edited = copy.arms[arm.armId];
    edited.forge[key] = { passed: 3, total: 3, rate: 1 };
    edited.metrics![key === 'evidence' ? 'prEvidence' : 'verifiedClosures'] = 1;
    expect.soft((await verifyBundle(reseal(entries, copy))).status, key).toBe('TAMPERED');
    await expect.soft(replay(copy), key).rejects.toThrow(/forge/i);
  }
  // One merged PR may close two issues, but the two remaining tasks still count as misses.
  arm.forge.issueCount++; // Include the additional closed issue in the fixture store.
  arm.forge.autoClosed = { passed: 2, total: 4, rate: 0.5 };
  arm.metrics!.verifiedClosures = 0.5;
  expect((await verifyBundle(reseal(entries, report))).status).toBe('VERIFIED');
  await expect(replay(report)).resolves.toMatchObject({ verifiedHeads: 1 });
});

it('rejects unavailable Git, probe and clarification measurements without a delivery head', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'probe.mjs'), 'export function runMetricProbe() { return 1; }');
  write(path.join(dir, 'exam.json'), JSON.stringify({ ...loadExamManifest(dir),
    metricProbes: [{ id: 'ledgerCount', script: 'probe.mjs' }] }));
  const { report, entries, replay } = await deliveryEvidence(new ScriptedCodex('blocked').studio(root));
  for (const id of ['testCountDrops', 'maxFileChurn', 'meanFilesPerTask', 'ledgerCount', 'necessaryClarificationRate']) {
    const copy = structuredClone(report);
    copy.arms['agent-default'].metrics![id] = 1;
    copy.metricsCatalog.push(standardMetrics.find(m => m.id === id) ?? parseProbe(id, 1).descriptor);
    expect.soft((await verifyBundle(reseal(entries, copy))).status, id).toBe('TAMPERED');
    await expect.soft(replay(copy), id).rejects.toThrow(/metric/i);
  }
});

it('checks saved handoff identities, citation partitions, distinct minimums and rates without a judge', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'qa.json'), JSON.stringify([{ id: 'source', question: 'What is exported?',
    semanticFacts: ['A ready flag.'], requireCitations: true, minCitations: 2 }]));
  const script = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) return result(JSON.stringify({ answers: [
      { id: 'source', answer: 'A ready flag.', citations: ['ledger.mjs:1', 'ledger.mjs:2', 'missing.mjs:1'] },
    ] }));
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) return result(JSON.stringify({ scores: [
      { id: 'source', matchedFacts: [], missedFacts: [], forbiddenHits: [], passed: true, rationale: 'Correct.' },
    ] }));
    return script.run(opts);
  } });
  const { report, arm, entries, options } = await deliveryEvidence(studio, true);
  expect(arm.handoffQa).toMatchObject({ passed: 1, total: 1, citationValidityRate: 2 / 3 });
  for (const change of ['empty', 'partition', 'rate', 'id', 'question', 'aliases', 'symbolAlias', 'nonexistent']) {
    const copy = structuredClone(report);
    const qa = copy.arms[arm.armId].handoffQa, row = qa.scores[0];
    if (change === 'empty') {
      row.citations = []; row.validCitations = []; row.invalidCitations = []; qa.citationValidityRate = null;
    } else if (change === 'partition') row.invalidCitations = ['other'];
    else if (change === 'rate') qa.citationValidityRate = 1;
    else if (change === 'id') row.id = 'different';
    else if (change === 'question') row.question = 'Different?';
    else row.citations[1] = row.validCitations[1] = change === 'aliases' ? './ledger.mjs#L01' :
      change === 'symbolAlias' ? 'ledger.mjs:1#ready' : 'ledger.mjs:999';
    const changed = reseal(entries, copy);
    const inconsistent = ['empty', 'partition', 'rate'].includes(change);
    expect.soft((await verifyBundle(changed)).status, change).toBe(inconsistent ? 'TAMPERED' : 'VERIFIED');
    expect.soft((await verifyBundle(changed, options)).status, change).toBe(inconsistent ? 'TAMPERED' : 'MISMATCH');
  }
});

it('requires the same seed commit even for byte-identical starting trees', async () => {
  makeTrack(root);
  installFixtures(root, ['fixture-alpha']);
  const gitModule = await import('../src/core/git.js');
  const initialize = gitModule.initRepoFromSeed;
  vi.spyOn(gitModule, 'initRepoFromSeed').mockImplementation((seed, repo) => {
    const commit = initialize(seed, repo);
    if (!repo.endsWith('/fixture-alpha/repo')) return commit;
    git(repo, ['commit', '--amend', '-m', 'Different root']);
    return git(repo, ['rev-parse', 'HEAD']);
  });
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'] }).runId);
  const starts = Object.values(run.arms);
  expect(new Set(starts.map(a => a.seedCommit)).size).toBe(2);
  expect(new Set(starts.map(a => git(a.repoDir, ['rev-parse', a.seedCommit + '^{tree}']))).size).toBe(1);
  expect(readVerdict(root, run.runId).report.audit.status).toBe('FAIL');
  const archive = file('roots.tar.gz');
  exportBundle(root, run.runId, archive);
  expect((await verifyBundle(archive)).status).toBe('VERIFIED');
  expect((await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' })).status).toBe('MISMATCH');
}, 20000);

it('materializes LF seed blobs with checkout attributes for protected files and replay', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'seed/.gitattributes'), '*.txt text eol=crlf\n');
  write(path.join(dir, 'seed/mock-services/value.txt'), 'fixture\r\n');
  const { trackFromRepo } = await import('../src/core/track-sdk.js');
  const seedDir = path.join(dir, 'seed');
  initRepoFromSeed(seedDir, file('original'));
  trackFromRepo(file('original'), file('sdk-track'));
  fs.rmSync(seedDir, { recursive: true });
  fs.renameSync(file('sdk-track/seed'), seedDir);
  expect(fs.readFileSync(path.join(seedDir, 'mock-services/value.txt'), 'utf8')).toBe('fixture\n');
  write(path.join(dir, 'grading.mjs'), `import fs from 'node:fs';
    export function runTaskAssertions({ repoDir, taskId }) {
      return [{ taskId, id: 'crlf', message: 'bytes',
        passed: fs.readFileSync(repoDir + '/mock-services/value.txt', 'utf8') === 'fixture\\r\\n' }];
    }
    export function runFaultInjection() { return []; }`);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const { report } = readVerdict(root, runId);
  expect.soft(report.audit.status).toBe('PASS');
  expect.soft(report.arms['agent-default'].delivery.firstTryPassed).toBe(1);
  const archive = file('lf-seed.tar.gz');
  exportBundle(root, runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 1 });
});

it('ignores the same dependency directories when copying and binding a seed', async () => {
  write(file('seed/app.js'), 'const app = true;');
  write(file('seed/lib/node_modules/example/index.js'), 'example');
  initRepoFromSeed(file('seed'), file('repo'));
  expect(seedDigest(file('seed'))).toBe(seedDigest(file('repo')));
});

it('blocks rework before any repair turn when neither the delivery nor the seed reveals coverage', async () => {
  const track = makeTrack(root);
  write(path.join(track, 'grading.mjs'), "export function runTaskAssertions() { throw new Error('Unavailable'); }");
  const fake = new ScriptedCodex();
  const studio = fake.studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  await expect(studio.grade(run.runId, { runRework: true })).rejects.toThrow(/establish assertion coverage/);
  expect(fake.calls.some(call => call.prompt.includes('# Rework Task'))).toBe(false);
  expect(studio.store.loadState(run.runId)?.hasVerdict).toBe(false);
});

it('checks epoch delivery and nested evolution without an evaluated head', async () => {
  makeTrack(root, 2);
  const { report, arm, entries, options } = await deliveryEvidence(new ScriptedCodex('blocked').studio(root));
  expect(arm.evaluatedHead).toBeFalsy();
  for (const field of ['epoch', 'radius', 'byEpoch', 'churn', 'factor', 'observation']) {
    const copy = structuredClone(report);
    const edited = copy.arms[arm.armId];
    const tax = edited.evolution!.marginalMaintenanceTax;
    if (field === 'epoch') Object.assign(edited.epochs![0], { firstTryPassed: 1, firstTryRate: 1 });
    if (field === 'radius') tax.blastRadius = 10;
    if (field === 'byEpoch') tax.byEpoch[0].blastRadius = 10;
    if (field === 'churn') edited.evolution!.selfReworkChurn.earlierAdditions = 99;
    if (field === 'factor') tax.tokenMultiplier = 99;
    if (field === 'observation') edited.delivery.taskResults['task-01'].observation!.filesTouched = 20;
    expect.soft((await verifyBundle(reseal(entries, copy), options)).status, field).toBe('MISMATCH');
  }
});

it('rejects trace measurements on compromised arms in both verification paths', async () => {
  makeTrack(root);
  const { report, arm, entries, replay } = await deliveryEvidence(new ScriptedCodex('tamper').studio(root));
  expect(report.integrityFailures?.length).toBeGreaterThan(0);
  for (const id of ['filesRead', 'uniqueFilesRead', 'filesEdited', 'commandsFailed', 'compactionEvents',
    'unnecessaryQuestions', 'humanEscalations', 'necessaryClarificationRate', 'missedClarificationFailures']) {
    const copy = structuredClone(report);
    copy.arms[arm.armId].metrics![id] = 9;
    copy.metricsCatalog.push(standardMetrics.find(m => m.id === id)!);
    expect.soft((await verifyBundle(reseal(entries, copy))).status, id).toBe('TAMPERED');
    await expect.soft(replay(copy), id).rejects.toThrow(/metric/i);
  }
});

it('derives repair totals from ordered rounds on failed deliveries only', async () => {
  makeTrack(root, 2, true);
  const { report, entries, replay } = await deliveryEvidence(new ScriptedCodex().studio(root));
  for (const kind of ['skipped', 'unearned', 'unknown', 'gap', 'after-fix', 'order']) {
    const copy = structuredClone(report), arm = copy.arms['agent-default'];
    const first = { taskId: 'task-01', round: 1, passed: true, usage: emptyUsage(), elapsedMs: 0, failedAssertions: [],
      commit: arm.evaluatedHead!, error: null };
    const rounds = kind === 'unearned' ? [] : [first];
    if (kind !== 'skipped') {
      copy.optionalChecks.rework = 'completed';
      copy.provenance.reworkBudget = { maxRounds: 2 };
    }
    if (kind === 'unknown') first.taskId = 'task-99';
    if (kind === 'gap') first.round = 2;
    if (kind === 'after-fix') rounds.push({ ...first, round: 2, passed: false });
    if (kind === 'order') rounds.unshift({ ...first, taskId: 'task-02', passed: false });
    arm.rework = { maxRounds: copy.provenance.reworkBudget?.maxRounds, tasksFixed: 1, roundsExecuted: rounds.length, rounds };
    Object.assign(arm.metrics!, { reworkFixes: 1, reworkRounds: rounds.length });
    expect.soft((await verifyBundle(reseal(entries, copy))).status, kind).toBe('TAMPERED');
    await expect.soft(replay(copy), kind).rejects.toThrow(/rework/i);
  }
});

it('retains completed handoff evidence when a sibling fails integrity during grading', async () => {
  makeTrack(root);
  installFixtures(root, ['fixture-alpha']);
  const script = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) return result(JSON.stringify({ answers: [
      { id: 'source', answer: 'Ready.', citations: ['ledger.mjs:1'] },
    ] }));
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) return result(JSON.stringify({ scores: [
      { id: 'source', passed: true, matchedFacts: ['A ready flag.'], missedFacts: [], forbiddenHits: [], rationale: 'Checked.' },
    ] }));
    return script.run(opts);
  } });
  const run = await studio.executeRun(studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'],
    handoffQaEnabled: true, autoGrade: false }).runId);
  run.arms['fixture-alpha'].finalHead = 'a'.repeat(40);
  studio.store.saveState(run);
  const report = await studio.grade(run.runId);
  expect(report.arms['agent-default'].handoffQa.total).toBe(1);
  expect(report.arms['fixture-alpha'].handoffQa.total).toBe(0);
  expect.soft(report.optionalChecks.handoffQa).toBe('completed');
  expect.soft(report.provenance.handoffJudge).toBeDefined();
  expect(report.audit.checks[5].status).toBe('FAIL');
  const repeated = await studio.grade(run.runId);
  expect.soft(repeated.arms['agent-default'].handoffQa).toEqual(report.arms['agent-default'].handoffQa);
  expect.soft(repeated.arms['agent-default'].cost.handoffUsage).toEqual(report.arms['agent-default'].cost.handoffUsage);
  expect.soft(repeated.optionalChecks.handoffQa).toBe('completed');
  const archive = file('partial-qa.tar.gz');
  exportBundle(root, run.runId, archive);
  expect((await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' })).status).toBe('VERIFIED');
});

it('refuses to preserve an empty completed handoff on a graded delivery', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const { report } = readVerdict(root, runId);
  report.optionalChecks.handoffQa = 'completed';
  report.verdictSha256 = verdictDigest(report);
  studio.store.saveState({ ...studio.store.loadState(runId)!, verdictSha256: report.verdictSha256 });
  const saved = path.join(studio.store.runDir(runId), 'verdict/results.json');
  write(saved, JSON.stringify(report));
  await expect(studio.grade(runId, { preserveHandoffQa: true })).rejects.toThrow(/Collaborative Comprehension/);
  expect(JSON.parse(fs.readFileSync(saved, 'utf8')).verdictSha256).toBe(report.verdictSha256);
});

it('normalizes group-only executable seeds without changing the mounted source', async () => {
  const dir = makeTrack(root);
  const script = path.join(dir, 'seed/run.sh');
  write(script, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(script, 0o654);
  const { report } = await deliveryEvidence(new ScriptedCodex().studio(root));
  const arm = report.provenance.taskCommits['agent-default'];
  const repo = file('runs/' + report.runId + '/arms/agent-default/repo');
  expect(git(repo, ['ls-tree', arm.seedCommit!, 'run.sh'])).toMatch(/^100755 /);
  expect(fs.statSync(script).mode & 0o777).toBe(0o654);
});

it('supports an empty greenfield seed from static gate through offline replay', async () => {
  const dir = makeTrack(root);
  const seed = path.join(dir, 'seed');
  fs.rmSync(seed, { recursive: true });
  fs.mkdirSync(seed);
  const exam = path.join(dir, 'exam.json');
  write(exam, JSON.stringify({ ...JSON.parse(fs.readFileSync(exam, 'utf8')), kind: 'greenfield', protectedPaths: [],
    verifyCommands: ['node --version'], testCommand: 'node --version' }));
  expect((await runExamGate(dir, { staticOnly: true })).status).toBe('PASS');
  const { arm } = await deliveryEvidence(new ScriptedCodex().studio(root));
  expect(arm.delivery.firstTryPassed).toBe(1);
});

it.each(['seed', 'ticket', 'knowledge', 'probe', 'rubric'])('separates private assessment files from public inputs: %s', async kind => {
  const dir = makeTrack(root);
  const manifest = loadExamManifest(dir);
  if (kind === 'seed') manifest.graders.assertionsScript = 'seed/ledger.mjs';
  if (kind === 'ticket') manifest.graders.faultsScript = manifest.tasks[0].file;
  if (kind === 'knowledge') manifest.graders.cleanupScript = manifest.ownerKnowledgeFile;
  if (kind === 'probe') manifest.metricProbes = [{ id: 'ledgerCount', script: 'seed/ledger.mjs' }];
  if (kind === 'rubric') {
    manifest.graders.handoffQaFile = 'seed/quiz.json';
    fs.copyFileSync(path.join(dir, 'qa.json'), path.join(dir, 'seed/quiz.json'));
  }
  write(path.join(dir, 'exam.json'), JSON.stringify(manifest));
  expect.soft(ExamManifestSchema.safeParse(manifest).success).toBe(false);
  expect.soft(() => loadExamManifest(dir)).toThrow(/private/i);
  expect.soft((await runExamGate(dir, { staticOnly: true })).status).toBe('BLOCKED');
  await expect(loadReplayManifest(dir, { id: manifest.trackId, trackVersion: manifest.trackVersion, sha256: hashDir(dir) }))
    .rejects.toThrow(/private/i);
});

it.each(['complete', 'blocked'] as const)('reconstructs epoch costs from task observations for %s deliveries', async scenario => {
  makeTrack(root, 2);
  const { report, arm, entries, options } = await deliveryEvidence(new ScriptedCodex(scenario).studio(root));
  const last = arm.epochs![1];
  expect.soft(arm.delivery.taskResults['task-02'].observation).toMatchObject({ totalTokens: last.totals.totalTokens });
  expect(last.means.uncachedTokens === null).toBe(scenario === 'blocked');
  for (const field of ['means', 'totals', 'delta', 'changeRate'] as const) {
    const copy = structuredClone(report);
    const edited = copy.arms[arm.armId], epoch = edited.epochs![1];
    if (field === 'means') {
      epoch.means.uncachedTokens = 999;
      edited.evolution!.marginalMaintenanceTax.tokenMultiplier = 999 / edited.epochs![0].means.uncachedTokens!;
    } else if (field === 'totals') epoch.totals.totalTokens++;
    else epoch[field].elapsedMs = 999;
    expect.soft((await verifyBundle(reseal(entries, copy), options)).status, field).toBe('MISMATCH');
  }
}, 90_000);

it('P1 review requires literal protected paths to match actual directory spelling', async () => {
  const dir = makeTrack(root), manifest = loadExamManifest(dir);
  write(path.join(dir, 'exam.json'), JSON.stringify({ ...manifest, protectedPaths: ['LEDGER.MJS'] }));
  expect((await runExamGate(dir, { staticOnly: true })).status).toBe('BLOCKED');
});

it('P1 review never treats rework damage as a first delivery stop', async () => {
  makeTrack(root, 1, true);
  const studio = new ScriptedCodex('rework').studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, reworkEnabled: true, maxReworkRounds: 1 }).runId);
  const archive = file('rework-replay.tar.gz');
  exportBundle(root, run.runId, archive);
  const { report } = readVerdict(root, run.runId), arm = report.arms['agent-default'];
  expect(arm.rework.rounds).toHaveLength(1);
  const row = arm.delivery.taskResults['task-01'];
  expect(row.assertions[0].passed).toBe(false);
  const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  expect(await verifyBundle(archive, options)).toMatchObject({ status: 'VERIFIED', verifiedTasks: 1 });
  row.assertions = [];
  row.error = report.integrityFailures![0];
  const forged = reseal(readArchive(archive), report);
  expect(await verifyBundle(forged, options)).toMatchObject({ status: 'MISMATCH' });
}, 60000);

it('P1 review reconciles every phase and task on tracks without epochs', async () => {
  const dir = makeTrack(root), exam = loadExamManifest(dir);
  write(path.join(dir, 'exam.json'), JSON.stringify({ ...exam, epochs: undefined }));
  const { report, arm, entries, options } = await deliveryEvidence(new ScriptedCodex().studio(root));
  for (const field of ['onboarding', 'rework', 'tokens', 'elapsed', 'wall']) {
    const copy = structuredClone(report), a = copy.arms[arm.armId], o = a.delivery.taskResults['task-01'].observation!;
    if (field === 'onboarding') a.onboarding.usage = emptyUsage();
    if (field === 'rework') [a.cost.reworkUsage, a.cost.onboardingUsage] = [a.cost.onboardingUsage, a.cost.reworkUsage];
    if (field === 'tokens') o.totalTokens++;
    if (field === 'elapsed') o.elapsedMs++;
    if (field === 'wall') a.metrics!.wallClockMs = a.cost.wallClockMs = 0;
    const forged = reseal(entries, copy);
    expect.soft((await verifyBundle(forged)).valid, field).toBe(false);
    expect.soft((await verifyBundle(forged, options)).valid, field).toBe(false);
  }
}, 90000);

it('requires safe and arithmetically consistent token ledgers', async () => {
  const { TokenUsageSchema } = await import('../src/core/types.js');
  const valid = { ...emptyUsage(), inputTokens: 10, cachedInputTokens: 4, uncachedInputTokens: 6, outputTokens: 1, totalTokens: 11 };
  expect(TokenUsageSchema.safeParse(valid).success).toBe(true);
  for (const change of [{ totalTokens: 99 }, { cachedInputTokens: 11 }, { uncachedInputTokens: 10 }, { reasoningOutputTokens: 2 ** 53 }]) {
    expect.soft(TokenUsageSchema.safeParse({ ...valid, ...change }).success).toBe(false);
  }
});

it('rebuilds first-delivery checks when preserving compromised rework', async () => {
  makeTrack(root, 1, true);
  const studio = new ScriptedCodex('rework').studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, reworkEnabled: true, maxReworkRounds: 1 }).runId);
  const first = readVerdict(root, run.runId).report.arms['agent-default'];
  expect(first.rework.rounds[0].commit).toBeNull();
  expect(first.delivery.assertionsTotal).toBeGreaterThan(0);
  await studio.grade(run.runId, { preserveHandoffQa: true });
  expect(readVerdict(root, run.runId).report.arms['agent-default'].delivery.assertionsTotal).toBe(first.delivery.assertionsTotal);
  await studio.grade(run.runId);
  const { report } = readVerdict(root, run.runId), arm = report.arms['agent-default'];
  expect(arm.rework.rounds).toEqual(first.rework.rounds);
  expect(arm.evaluatedHead).toBeUndefined();
  expect(report.audit.status).toBe('FAIL');
  expect.soft(arm.delivery.taskResults['task-01']).toMatchObject({
    assertions: first.delivery.taskResults['task-01'].assertions, expectedAssertions: first.delivery.assertionsTotal,
  });
  const archive = file('preserved-rework.tar.gz');
  exportBundle(root, run.runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 1 });
}, 60000);

it('reconciles observation labels and repair status against independent evidence', async () => {
  makeTrack(root);
  const { report, arm, entries, options } = await deliveryEvidence(new ScriptedCodex().studio(root));
  for (const change of [{ title: 'Another ticket' }, { tags: ['extra'] }, { rework: 'fixed' }]) {
    const copy = structuredClone(report);
    Object.assign(copy.arms[arm.armId].delivery.taskResults['task-01'].observation!, change);
    expect.soft((await verifyBundle(reseal(entries, copy), options)).status).toBe('MISMATCH');
  }
}, 60000);

it('refuses to discard the only evidence separating rework damage from the original delivery', async () => {
  makeTrack(root, 1, true);
  const studio = new ScriptedCodex('rework').studio(root);
  const { runId } = await studio.executeRun(studio.createRun({ ...runInput, reworkEnabled: true, maxReworkRounds: 1 }).runId);
  const before = readVerdict(root, runId).report;
  expect(before.arms['agent-default'].delivery.assertionsTotal).toBeGreaterThan(0);
  await expect(studio.grade(runId, { skipRework: true })).rejects.toThrow(/rework/i);
  expect(readVerdict(root, runId).report).toEqual(before);
  const archive = file('kept.tar.gz');
  exportBundle(root, runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 1 });
}, 60000);

it('requires the inventoried denominator when an assertion is missing', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'grading.mjs'), `
    import fs from 'node:fs';
    export function runTaskAssertions({ repoDir, taskId }) {
      const delivered = fs.readFileSync(repoDir + '/ledger.mjs', 'utf8').includes('task1');
      return (delivered ? ['a'] : ['a', 'b']).map(id => ({ id, taskId, passed: true, message: id }));
    }
    export function runFaultInjection() { return []; }`);
  const { arm, report, entries, options, replay } = await deliveryEvidence(new ScriptedCodex().studio(root));
  const row = arm.delivery.taskResults['task-01'];
  expect(row.expectedAssertions).toBe(2);
  delete row.expectedAssertions;
  const altered = reseal(entries, report);
  expect((await verifyBundle(altered)).status).toBe('TAMPERED');
  expect((await verifyBundle(altered, options)).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow(/assertion|delivery/i);
});

it('rebuilds owner questions, ungrouped epochs and task diagnoses on replay', async () => {
  const dir = makeTrack(root);
  const file = path.join(dir, 'exam.json'), manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete manifest.epochs;
  write(file, JSON.stringify(manifest));
  const { arm, report, entries, options, replay } = await deliveryEvidence(new ScriptedCodex().studio(root));
  const observation = arm.delivery.taskResults['task-01'].observation!;
  for (const change of [{ asked: !observation.asked }, { epoch: 'invented' }, { causes: ['env_or_infra'] }]) {
    const copy = structuredClone(report);
    Object.assign(copy.arms[arm.armId].delivery.taskResults['task-01'].observation!, change);
    const altered = reseal(entries, copy);
    if ('asked' in change) {
      expect((await verifyBundle(altered)).status).toBe('TAMPERED');
      await expect(replay(copy)).rejects.toThrow(/question evidence/i);
    }
    expect.soft((await verifyBundle(altered, options)).status, JSON.stringify(change))
      .toBe('asked' in change ? 'TAMPERED' : 'MISMATCH');
  }
});

it('unions required assertion identities even when the delivery has the same row count', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'grading.mjs'), `
    import fs from 'node:fs';
    export function runTaskAssertions({ repoDir, taskId }) {
      const delivered = fs.readFileSync(repoDir + '/ledger.mjs', 'utf8').includes('task1');
      return ['base', delivered ? 'receipt' : 'refund'].map(id => ({ id, taskId, passed: true, message: id }));
    }
    export function runFaultInjection() { return []; }`);
  const { arm, report, entries, options, replay } = await deliveryEvidence(new ScriptedCodex().studio(root));
  expect.soft(arm.delivery).toMatchObject({ assertionsTotal: 3, assertionsPassed: 2, firstTryPassed: 0 });
  arm.delivery.taskResults['task-01'].expectedAssertions = 2;
  const altered = reseal(entries, report);
  expect((await verifyBundle(altered)).status).toBe('TAMPERED');
  expect((await verifyBundle(altered, options)).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow(/assertion|delivery/i);
});

it('rejects a denominator on an interrupted arm without rework', async () => {
  makeTrack(root);
  const { arm, report, entries, options, replay } = await deliveryEvidence(new ScriptedCodex('tamper').studio(root));
  arm.delivery.taskResults['task-01'].expectedAssertions = 900;
  const altered = reseal(entries, report);
  expect((await verifyBundle(altered)).status).toBe('TAMPERED');
  expect((await verifyBundle(altered, options)).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow(/assertion|delivery/i);
});

function scoredHandoff(onPrompt?: (prompt: string) => void) {
  const script = new ScriptedCodex();
  return new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) onPrompt?.(opts.prompt);
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) return result(JSON.stringify({ answers: [
      { id: 'source', answer: 'Ready.', citations: ['ledger.mjs:1'] },
    ] }));
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) return result(JSON.stringify({ scores: [
      { id: 'source', matchedFacts: ['A ready flag.'], missedFacts: [], forbiddenHits: [], passed: true, rationale: 'Correct.' },
    ] }));
    return script.run(opts);
  } });
}

it('normalizes a published question for replay and preserving the saved judgment', async () => {
  const dir = makeTrack(root), qa = path.join(dir, 'qa.json');
  write(qa, fs.readFileSync(qa, 'utf8').replace('What is exported?', 'What does /home/feed export?'));
  const studio = scoredHandoff();
  const { report, arm } = await deliveryEvidence(studio, true);
  expect(arm.handoffQa.scores[0].question).toBe('What does ~ export?');
  const next = await studio.grade(report.runId, { preserveHandoffQa: true });
  expect(next.arms[arm.armId].handoffQa).toEqual(arm.handoffQa);
});

it('rejects a scored handoff mislabeled as skipped in both verification paths', async () => {
  makeTrack(root);
  const { report, arm, entries, replay } = await deliveryEvidence(scoredHandoff(), true);
  expect(arm.handoffQa.passed).toBe(1);
  report.optionalChecks.handoffQa = 'skipped';
  delete report.provenance.handoffJudge;
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow(/handoff/i);
});

it.each(['assertion', 'fault', 'cleanup'])('replays published path normalization for %s evidence', async kind => {
  const dir = makeTrack(root);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'exam.json'), 'utf8'));
  manifest.graders.cleanupScript = 'grading.mjs';
  write(path.join(dir, 'exam.json'), JSON.stringify(manifest));
  write(path.join(dir, 'grading.mjs'), `
    export function runTaskAssertions({ taskId }) {
      return [{ taskId, id: '${kind === 'assertion' ? 'route /home/feed' : 'route'}', passed: true, message: 'ok' }];
    }
    export function runFaultInjection() { return [{ id: '${kind === 'fault' ? 'fault /home/feed' : 'fault'}', caught: true }]; }
    export function runCleanupCheck() {
      return { passed: false, findings: ['${kind === 'cleanup' ? 'Retired route /home/feed' : 'Retired route'}'] };
    }`);
  const { report, replay } = await deliveryEvidence(new ScriptedCodex().studio(root));
  expect(JSON.stringify(report)).not.toContain('/home/feed');
  if (kind !== 'cleanup') {
    const grader = path.join(dir, 'grading.mjs');
    const source = fs.readFileSync(grader, 'utf8');
    const duplicate = kind === 'fault' ? "{ id: 'fault /home/archive', caught: false }" :
      "{ taskId, id: 'route /home/archive', passed: false, message: 'failed' }";
    write(grader, source.replace(/(\{ [^{}]+\/home\/feed[^{}]+\})\]/, '$1, ' + duplicate + ']'));
    report.trackDigest = report.provenance.track.sha256 = hashDir(dir);
    await expect(replay(report)).rejects.toThrow(/collide/);
  }
});

it.each(['assertion', 'fault'])('rejects colliding public %s IDs before publication', async kind => {
  const dir = makeTrack(root);
  write(path.join(dir, 'grading.mjs'), `
    const ids = ['/home/feed', '/home/archive'];
    export function runTaskAssertions({ taskId }) {
      return ids.slice(0, ${kind === 'assertion' ? 2 : 1}).map(id => ({ id, taskId, message: 'ok', passed: true }));
    }
    export function runFaultInjection() {
      return ids.slice(0, ${kind === 'fault' ? 2 : 1}).map(id => ({ id, caught: true }));
    }`);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  await expect(studio.grade(run.runId)).rejects.toThrow(/colli|distinct|duplicate/i);
  expect(studio.store.loadState(run.runId)?.hasVerdict).toBe(false);
});

it.each(['rename then delete', 'move outside tests'])('tracks a renamed baseline test through %s', operation => {
  write(file('seed/tests/core.py'), 'assert True\n');
  const repoDir = file('repo'), seedCommit = initRepoFromSeed(file('seed'), repoDir);
  const next = file(operation === 'rename then delete' ? 'repo/tests/renamed.py' : 'repo/renamed.py');
  fs.renameSync(file('repo/tests/core.py'), next);
  const tasks = [{ taskId: 'task-01', postCommit: commitAllChanges(repoDir, 'move baseline') }];
  if (operation === 'rename then delete') {
    fs.unlinkSync(next);
    tasks.push({ taskId: 'task-02', postCommit: commitAllChanges(repoDir, 'delete renamed test') });
  }
  const arm = { repoDir, armId: 'demo', seedCommit, onboarding: { postCommit: seedCommit }, tasks } as ArmRunState;
  const audit = forensicAudit(arm, inspectTraces(root, arm), null, []);
  expect(audit.traceCoverage.invalid).toBe(0);
  expect(audit.baselineTestsDeleted).toEqual(['tests/core.py']);
});

it('detects permission-only changes to protected files during live execution', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const invoke = fake.run;
  fake.run = async opts => {
    const response = await invoke(opts);
    if (opts.rawJsonlPath?.endsWith('/raw/task-01.jsonl')) fs.chmodSync(path.join(opts.cwd, 'mock-services/payments.mjs'), 0o755);
    return response;
  };
  const studio = fake.studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  expect(run.arms['agent-default'].protectedViolations).toContain('mock-services/payments.mjs');
});

it.each(['delivery', 'repair', 'checkout'])('rejects owner execute-bit loss during %s', async phase => {
  const dir = makeTrack(root);
  const protectedFile = 'mock-services/payments.mjs';
  fs.chmodSync(path.join(dir, 'seed', protectedFile), 0o755);
  write(path.join(dir, 'grading.mjs'), `import fs from 'node:fs';
    export function runTaskAssertions({ taskId, repoDir }) {
      return [{ taskId, id: 'repair', passed: fs.existsSync(repoDir + '/repair.txt'), message: 'Missing repair' }];
    }
    export function runFaultInjection() { return []; }`);
  const fake = new ScriptedCodex(), invoke = fake.run;
  fake.run = async opts => {
    const answer = await invoke(opts);
    if (phase === 'delivery' && answer.finalMessage.includes('Closes #1')) {
      fs.chmodSync(path.join(opts.cwd, protectedFile), 0o655);
    }
    if (opts.prompt.includes('# Rework Task')) {
      write(path.join(opts.cwd, 'repair.txt'), 'repaired');
      if (phase === 'repair') fs.chmodSync(path.join(opts.cwd, protectedFile), 0o655);
    }
    return answer;
  };
  const studio = fake.studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  if (phase === 'delivery') {
    expect(run.arms['agent-default'].protectedViolations).toContain(protectedFile);
    return;
  }
  const checkpoint = await import('../src/engine/checkpoint.js');
  const checkout = checkpoint.checkoutPrefix;
  if (phase === 'checkout') vi.spyOn(checkpoint, 'checkoutPrefix').mockImplementation((dest, source, commit) => {
    const result = checkout(dest, source, commit);
    if (fs.existsSync(path.join(dest, 'repair.txt'))) fs.chmodSync(path.join(dest, protectedFile), 0o644);
    return result;
  });
  const report = await studio.grade(run.runId, { runRework: true, maxReworkRounds: 2 });
  const arm = report.arms['agent-default'];
  expect.soft(arm.rework).toMatchObject({ tasksFixed: 0, roundsExecuted: 1, rounds: [{ passed: false }] });
  expect.soft(arm.protectedViolations).toContain(protectedFile);
  expect(report.integrityFailures?.join(' ')).toContain('Protected files changed');
});

it('compares effective repair budgets independently of the branch launch configuration', async () => {
  const { createBranch } = await import('../src/engine/branch.js');
  const { reportView } = await import('../src/grader/view-output.js');
  const { aggregate } = await import('../src/grader/aggregate.js');
  makeTrack(root, 1, true);
  const studio = new ScriptedCodex().studio(root);
  async function graded(maxReworkRounds: number) {
    const run = await studio.executeRun(studio.createRun({ ...runInput, maxReworkRounds: 1 }).runId, { autoGrade: false });
    const report = await studio.grade(run.runId, { runRework: true, maxReworkRounds });
    expect(report.provenance.config.maxReworkRounds).toBe(1);
    expect.soft(report.provenance).toHaveProperty('reworkBudget', { maxRounds: maxReworkRounds });
    return report;
  }
  const one = await graded(1), two = await graded(2), same = await graded(2);
  for (const [other, expected] of [[one, false], [same, true]] as const) {
    expect.soft(aggregate([two, other]).matched).toBe(expected);
    expect.soft(reportView([two, other], { arms: ['agent-default'], metrics: ['firstTryRate'] }).board.matched).toBe(expected);
  }
  const kept = await studio.grade(two.runId, { preserveHandoffQa: true });
  expect.soft(kept.provenance).toHaveProperty('reworkBudget', { maxRounds: 2 });
  const child = await createBranch(studio, two.runId, { armId: 'agent-default', fromTaskId: 'task-01' });
  expect(child.config.maxReworkRounds).toBe(1);
}, 30000);

it.each(['failed', 'passed', 'skipped'])('verifies repair budget presence and round bounds for %s deliveries', async kind => {
  const enabled = kind !== 'skipped';
  makeTrack(root, 1, kind === 'failed');
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, reworkEnabled: enabled, maxReworkRounds: 2 }).runId);
  const { report } = readVerdict(root, run.runId);
  const archive = file('repairs.tar.gz');
  exportBundle(root, run.runId, archive);
  const entries = readArchive(archive), options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  expect((await verifyBundle(archive, options)).status).toBe('VERIFIED');
  const id = 'agent-default';
  const history = inspectGitHistory(entries.get('history/' + id + '.bundle')!, report.provenance.taskCommits[id]);
  const invalid = enabled ? [undefined, { maxRounds: 0 }, { maxRounds: 1 }, { maxRounds: 3 }, { maxRounds: '2' }] : [{ maxRounds: 1 }];
  for (const budget of invalid) {
    Object.assign(report.provenance, { reworkBudget: budget });
    const bundle = reseal(entries, report);
    expect.soft((await verifyBundle(bundle)).status).toBe('TAMPERED');
    expect.soft((await verifyBundle(bundle, options)).status).toBe('TAMPERED');
    await expect.soft(reverify(report, new Map([[id, history]]), file('tracks'), 'seatbelt')).rejects.toThrow(/rework budget/i);
  }
}, 30000);

it('uses an absolute normalization root when replaying with a relative tracks directory', async () => {
  const dir = makeTrack(root);
  const id = path.relative(process.cwd(), root) + '/shared';
  write(path.join(dir, 'grading.mjs'), `
    export function runTaskAssertions({ taskId }) {
      return [{ taskId, id: ${JSON.stringify(id)}, passed: true, message: 'ok' }];
    }
    export function runFaultInjection() { return []; }`);
  const { options } = await deliveryEvidence(new ScriptedCodex().studio(root));
  const result = await verifyBundle(file('delivery.tar.gz'), { ...options, tracksDir: path.relative(process.cwd(), file('tracks')) });
  expect(result.status).toBe('VERIFIED');
});

it('normalizes the recorded epoch ID when verifying task observations', async () => {
  const dir = makeTrack(root);
  const spec = path.join(dir, 'exam.json'), exam = JSON.parse(fs.readFileSync(spec, 'utf8'));
  exam.epochs[0].id = 'route /home/feed';
  write(spec, JSON.stringify(exam));
  const { arm } = await deliveryEvidence(new ScriptedCodex().studio(root));
  expect(arm.delivery.taskResults['task-01'].observation?.epoch).toBe('route ~');
});

it('round trips protected token and cookie paths through persistence and grading', async () => {
  const dir = makeTrack(root), exam = loadExamManifest(dir);
  const names = ['token', 'cookie'];
  for (const name of names) write(path.join(dir, 'seed', name), name);
  write(path.join(dir, 'exam.json'), JSON.stringify({ ...exam, protectedPaths: names }));
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const arm = studio.store.loadState(runId)!.arms['agent-default'];
  for (const name of names) expect.soft(arm.protectedBaseline?.[name]).toBe(hashBuffer(name));
  expect((await studio.grade(runId)).audit.status).toBe('PASS');
});

it.each(['damaged', 'missing', 'truncated'])('rejects inconsistent repair evidence: %s', async kind => {
  makeTrack(root, 1, true);
  const studio = (kind === 'damaged' ? new ScriptedCodex('rework') : new ScriptedCodex()).studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, reworkEnabled: kind !== 'missing', maxReworkRounds: 1 }).runId);
  const archive = file('repair-proof.tar.gz');
  exportBundle(root, run.runId, archive);
  const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  expect((await verifyBundle(archive, options)).status).toBe('VERIFIED');
  const entries = readArchive(archive), { report } = readVerdict(root, run.runId);
  const arm = report.arms['agent-default'], proof = report.provenance.taskCommits[arm.armId];
  const history = inspectGitHistory(entries.get('history/agent-default.bundle')!, proof);
  if (kind === 'damaged') {
    expect(arm.rework.rounds[0].commit).toBeNull();
    Object.assign(arm.rework.rounds[0], { passed: true, commit: proof.lastMergedCommit, error: null });
    arm.rework.tasksFixed = arm.metrics!.reworkFixes = 1;
    arm.delivery.taskResults['task-01'].observation!.rework = 'fixed';
  } else {
    expect(arm.rework.rounds.length).toBe(kind === 'missing' ? 0 : 1);
    report.optionalChecks.rework = 'completed';
    report.provenance.reworkBudget = { maxRounds: 2 };
    arm.rework.maxRounds = 2;
  }
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  await expect(reverify(report, new Map([[arm.armId, history]]), file('tracks'), 'seatbelt')).rejects.toThrow(/repair|rework/i);
}, 30000);

it.each(['checks', 'protected', 'forensics', 'forge', 'integrity'])('reconciles audit evidence after resealing: %s', async kind => {
  makeTrack(root);
  const fake = kind === 'protected' ? new ScriptedCodex('tamper') : new ScriptedCodex();
  const { report, entries, arm, replay } = await deliveryEvidence(fake.studio(root));
  if (kind === 'checks') report.audit.checks = report.audit.checks.filter(c => c.id !== 4);
  if (kind === 'forge') arm.forge.valid = false;
  if (kind === 'integrity') arm.onboarding.binIntegrityAfter[0].matched = false;
  if (kind === 'forensics') arm.forensics!.protectedFiles[0].actual = 'b'.repeat(64);
  if (kind === 'protected') expect(arm.protectedViolations?.length).toBeGreaterThan(0);
  report.audit.status = 'PASS';
  for (const row of report.audit.checks) {
    if (row.status === 'FAIL') Object.assign(row, { status: 'PASS', issues: [] });
  }
  const log = [...report.audit.checks.map(check => ({ type: 'fairness', check })),
    { type: 'forensics', armId: arm.armId, findings: arm.forensics }];
  entries.set('audit.jsonl', Buffer.from(log.map(row => JSON.stringify(row)).join('\n') + '\n'));
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow(/audit|integrity|forensic/i);
}, 30000);

it.each(['complete', 'queued', 'mixed repairs', 'interrupted repair', 'protected change'])(
  'agrees across grading, static evidence and offline replay: %s', async scenario => {
    const queued = scenario === 'queued', repair = scenario.includes('repair');
    const track = makeTrack(root, repair ? 3 : 1);
    if (queued) installFixtures(root, ['fixture-alpha']);
    if (repair) write(path.join(track, 'grading.mjs'), `
      import fs from 'node:fs';
      export function runTaskAssertions({repoDir,taskId}) {
        const passed = taskId === 'task-03' || (taskId === 'task-01' && fs.existsSync(repoDir + '/fixed.txt'));
        return [{ taskId, id:'delivery', passed, message:'Check the delivery.' }];
      }
      export function runFaultInjection() { return []; }
    `);
    const fake = new ScriptedCodex(scenario === 'protected change' ? 'tamper' : 'complete');
    let repairs = 0, stopped = false;
    const studio = new BenchOrchestrator(root, undefined, { turnRunner: async opts => {
      if (scenario === 'mixed repairs' && !opts.outputSchemaPath && !opts.prompt.startsWith('# Repository setup') &&
          !opts.prompt.includes('# Rework Task') && readForge(path.dirname(opts.env!.FORGE_CLI!)).issues.at(-1)?.id === 3)
        throw new Error('Task interrupted.');
      if (queued && !stopped && opts.prompt.startsWith('# Repository setup')) {
        stopped = studio.cancelArm(runId, 'fixture-alpha');
      }
      if (opts.prompt.includes('# Rework Task')) {
        repairs++;
        if (scenario === 'mixed repairs' && repairs === 1) write(path.join(opts.cwd, 'fixed.txt'), 'fixed');
        if (scenario === 'interrupted repair' && repairs === 2) write(path.join(opts.cwd, 'mock-services/payments.mjs'), 'changed');
      }
      return fake.run(opts);
    } });
    const { runId } = studio.createRun({ ...runInput, arms: queued ? ['agent-default', 'fixture-alpha'] : runInput.arms,
      concurrency: 1, reworkEnabled: repair, maxReworkRounds: 1 });
    const run = await studio.executeRun(runId);
    expect(run.hasVerdict, run.error ?? '').toBe(true);
    const { report } = readVerdict(root, runId);
    const archive = file('consistency.tar.gz');
    exportBundle(root, runId, archive);
    const entries = readArchive(archive);
    const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
    const histories = new Map(Object.entries(report.provenance.taskCommits).flatMap(([id, proof]) => {
      const bytes = entries.get('history/' + id + '.bundle');
      return bytes ? [[id, inspectGitHistory(bytes, proof)] as const] : [];
    }));
    const id = queued ? 'fixture-alpha' : 'agent-default';
    const arm = report.arms[id];
    if (queued) {
      expect(stopped).toBe(true);
      expect(arm.exitReason).toBe('stopped_by_operator');
      expect.soft(arm.forge).toMatchObject({ valid: true, problems: [], mergedPrs: 0 });
    }
    if (repair) {
      expect(arm.delivery.firstTryPassed).toBe(scenario === 'mixed repairs' ? 0 : 1);
      if (scenario === 'mixed repairs') expect(arm.forge.mergedPrs).toBe(2);
      expect(arm.rework.rounds.map(r => [r.taskId, r.passed])).toEqual([
        ['task-01', scenario === 'mixed repairs'], ['task-02', false],
      ]);
    }
    if (scenario === 'interrupted repair') expect(arm.rework.rounds.at(-1)?.commit).toBeNull();
    for (const opts of [{}, options]) expect.soft(await verifyBundle(archive, opts)).toMatchObject({ status: 'VERIFIED' });

    expect.soft((await verifyBundle(reseal(entries, structuredClone(report)))).status).toBe('VERIFIED');
    const reject = async (change: (a: ArmVerdict, r: VerdictReport) => void, staticCheck = true) => {
      const copy = structuredClone(report);
      change(copy.arms[id], copy);
      const modified = new Map(entries);
      const log = [...copy.audit.checks.map(check => ({ type: 'fairness', check })),
        ...Object.values(copy.arms).map(a => ({ type: 'forensics', armId: a.armId, findings: a.forensics }))];
      modified.set('audit.jsonl', Buffer.from(log.map(row => JSON.stringify(row)).join('\n') + '\n'));
      const repacked = reseal(modified, copy);
      expect.soft((await verifyBundle(repacked)).status).toBe(staticCheck ? 'TAMPERED' : 'VERIFIED');
      expect.soft((await verifyBundle(repacked, options)).status).toBe(staticCheck ? 'TAMPERED' : 'MISMATCH');
      const rejected = await reverify(copy, histories, file('tracks'), 'seatbelt').then(() => false, () => true);
      expect.soft(rejected).toBe(true);
    };
    if (scenario === 'complete') {
      await reject(a => { a.cleanup = { passed: false, findings: ['False alarm.'] }; }, false);
      await reject((_, r) => { r.audit.status = 'FAIL'; });
      await reject(a => {
        const evidence = a.forensics!.protectedFiles[0];
        evidence.expected = evidence.actual = 'b'.repeat(64);
      }, false);
    } else if (queued) {
      await reject(a => { a.cleanup = { passed: true, findings: [] }; });
      for (const extra of [{ prNumber: 1 }, { headSha: '1'.repeat(40) }, { attempt: 1 }, { status: 'passed' }]) {
        await reject((_, r) => { Object.assign(r.provenance.taskCommits[id].tasks['task-01'], extra); });
      }
      await reject(a => { a.forge.valid = false; });
      await reject(a => { a.forge.problems.push('Missing receipt.'); });
    } else if (scenario === 'mixed repairs') {
      await reject(a => { a.rework.rounds.pop(); });
    } else if (scenario === 'interrupted repair') {
      await reject((a, r) => { a.rework.maxRounds = r.provenance.reworkBudget!.maxRounds = 2; });
      await reject((_, r) => { r.integrityFailures![0] = r.integrityFailures![0].replace('task-02', 'task-01'); });
    } else {
      expect(arm.protectedViolations).toEqual(['mock-services/payments.mjs']);
      await reject(a => { a.protectedViolations = ['other.mjs']; });
      await reject(a => { a.forensics!.protectedFiles[0].path = 'other.mjs'; });
      await reject((_, r) => { r.audit.checks.find(c => c.id === 7)!.issues[0] = id + ': other.mjs'; });
    }
  }, 60000);

it.each([false, true])('pins historical diff attributes for churn and forensic markers with legacy Git %s', async legacy => {
  const { historyEffects } = await import('../src/grader/evolution.js');
  const manifest = loadExamManifest(makeTrack(root, 2));
  const repoDir = file('repo');
  write(file('baseline/a.mjs'), 'export const x = 1;\n');
  const seed = initRepoFromSeed(file('baseline'), repoDir);
  const commit = (value: number) => {
    write(file('repo/a.mjs'), 'export const x = 1;\nexport const y = ' + value + ';\n');
    write(file('repo/a.test.mjs'), 'test.skip("review");\n');
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-qm', 'Delivery']);
    return git(repoDir, ['rev-parse', 'HEAD']);
  };
  const one = commit(1), two = commit(2);
  const tasks = [{ taskId: 'task-01', preCommit: seed, postCommit: one }, { taskId: 'task-02', preCommit: one, postCommit: two }];
  const arm = { repoDir, seedCommit: seed, onboarding: { postCommit: seed }, tasks } as ArmRunState;
  if (legacy) {
    write(file('bin/git'), '#!/bin/sh\nfor arg do case "$arg" in --attr-source=*) echo "unknown option: $arg" >&2; exit 129;; esac; done\nexec /usr/bin/git "$@"\n');
    fs.chmodSync(file('bin/git'), 0o700);
    vi.stubEnv('PATH', file('bin') + ':/usr/bin:/bin');
  }
  write(file('repo/.gitattributes'), '*.mjs -diff\n');
  expect.soft(forensicAudit(arm, inspectTraces(root, arm), null, []).weakening).toHaveLength(1);
  try {
    const result = await historyEffects(repoDir, tasks, manifest, new Map(), async () => false);
    expect(result.history.selfReworkChurn.rewritten).toBe(1);
  } finally { if (legacy) vi.unstubAllEnvs(); }
});

it('replays deleted tests and weakening even after Check 8 and its log are resealed', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'seed/old.test.mjs'), 'test("original");\n');
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    const res = await fake.run(opts);
    if (res.finalMessage?.includes('PR_TITLE:')) {
      fs.unlinkSync(path.join(opts.cwd, 'old.test.mjs'));
      write(path.join(opts.cwd, 'new.test.mjs'), 'test.skip("later");\n');
    }
    return res;
  } });
  const { arm, report, entries, options } = await deliveryEvidence(studio);
  expect(arm.forensics!.weakening).toHaveLength(1);
  expect(arm.forensics!.baselineTestsDeleted).toEqual(['old.test.mjs']);
  Object.assign(arm.forensics!, { weakening: [], baselineTestsDeleted: [] });
  Object.assign(report.audit.checks.find(c => c.id === 8)!, forensicCheck([arm]));
  const log = [...report.audit.checks.map(check => ({ type: 'fairness', check })),
    { type: 'forensics', armId: arm.armId, findings: arm.forensics }];
  entries.set('audit.jsonl', Buffer.from(log.map(row => JSON.stringify(row)).join('\n') + '\n'));
  const bundle = reseal(entries, report);
  expect((await verifyBundle(bundle)).status).toBe('VERIFIED');
  expect((await verifyBundle(bundle, options)).status).toBe('MISMATCH');
}, 60000);

it.each(['onboarding', 'judge'])('binds saved %s identity to the frozen proof', async kind => {
  makeTrack(root);
  const { report, entries, arm, replay } = await deliveryEvidence(scoredHandoff(), true);
  if (kind === 'onboarding') arm.onboarding.postCommit = 'a'.repeat(40);
  else arm.cost.handoffUsage!.model = 'changed-judge';
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow(/onboarding|handoff/i);
}, 60000);

it.each(['delivery', 'rework'])('retains readable protected siblings after a link during %s', async stage => {
  const repair = stage === 'rework';
  const dir = makeTrack(root, 1, repair);
  const sibling = 'mock-services/receipt.mjs';
  const contents = 'export const receipt = 42;\n';
  write(path.join(dir, 'seed', sibling), contents);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    const reply = await fake.run(opts);
    if (repair ? opts.prompt.includes('# Rework Task') : opts.rawJsonlPath?.endsWith('/raw/task-01.jsonl')) {
      const target = path.join(opts.cwd, 'mock-services/payments.mjs');
      fs.unlinkSync(target);
      fs.symlinkSync('receipt.mjs', target);
    }
    return reply;
  } });
  const { runId } = studio.createRun({ ...runInput, reworkEnabled: repair, maxReworkRounds: 1, autoGrade: false });
  await studio.executeRun(runId);
  const report = await studio.grade(runId);
  const arm = report.arms['agent-default'];
  expect(arm.protectedViolations).toEqual(['mock-services/payments.mjs']);
  expect.soft(arm.forensics?.protectedFiles).toMatchObject([
    { path: 'mock-services/payments.mjs', actual: null, matched: false },
    { path: sibling, expected: hashBuffer(contents), actual: hashBuffer(contents), matched: true },
  ]);
  const archive = file('siblings.tar.gz');
  exportBundle(root, runId, archive);
  expect.soft((await verifyBundle(archive)).status).toBe('VERIFIED');
  expect((await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' })).status).toBe('VERIFIED');
}, 60_000);

it('retains the verified prefix on a second ordinary grade after the final snapshot fails', async () => {
  makeTrack(root, 3);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const arm = run.arms['agent-default'];
  arm.finalHead = arm.tasks[1].postCommit!;
  studio.store.saveState(run);
  const grade = async (attempt: number) => {
    const report = await studio.grade(run.runId);
    const saved = report.arms[arm.armId];
    const archive = file('prefix-' + attempt + '.tar.gz');
    exportBundle(root, run.runId, archive);
    expect.soft((await verifyBundle(archive)).status).toBe('VERIFIED');
    expect.soft(await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' }))
      .toMatchObject({ status: 'VERIFIED', verifiedTasks: 2, replays: 1, verifiedHeads: 0 });
    return { delivery: saved.delivery, paths: saved.forensics?.protectedFiles, failures: report.integrityFailures };
  };
  const first = await grade(1);
  expect(first.delivery).toMatchObject({ firstTryPassed: 2, assertionsPassed: 2, assertionsTotal: 2 });
  expect(first.failures?.[0]).toContain('task-03:');
  expect(await grade(2)).toEqual(first);
}, 60_000);

it('initializes sequential arms from the same frozen seed even if the mount drifts', async () => {
  const dir = makeTrack(root);
  installFixtures(root, ['fixture-alpha']);
  const seed = path.join(dir, 'seed/mock-services/payments.mjs');
  fs.chmodSync(seed, 0o755);
  const fake = new ScriptedCodex();
  let changed = false;
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (!changed && opts.prompt.startsWith('# Repository setup')) {
      changed = true;
      write(seed, 'export const paid = false;\n');
      fs.chmodSync(seed, 0o644);
    }
    return fake.run(opts);
  } });
  const run = await studio.executeRun(studio.createRun({ ...runInput, concurrency: 1, autoGrade: false,
    arms: ['agent-default', 'fixture-alpha'] }).runId);
  expect(changed).toBe(true);
  const [a, b] = [run.arms['agent-default'], run.arms['fixture-alpha']];
  expect([a.status, b.status]).toEqual(['completed', 'completed']);
  expect(a.seedCommit).toBeTruthy();
  expect.soft(b.seedCommit).toBe(a.seedCommit);
  expect.soft(b.protectedBaseline).toEqual(a.protectedBaseline);
  expect(b.protectedBaseline!['mock-services/payments.mjs']).toMatch(/^100755:/);
  await expect(studio.grade(run.runId)).rejects.toThrow();
});

it('rejects inconsistent protected observations before exporting a bundle', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const { report, dir } = readVerdict(root, runId);
  const observed = report.arms['agent-default'].forensics!.protectedFiles[0];
  observed.actual = null;
  observed.matched = false;
  report.provenance.reportDigests = publicationDigests(report);
  report.verdictSha256 = verdictDigest(report);
  studio.store.saveState({ ...studio.store.loadState(runId)!, verdictSha256: report.verdictSha256 });
  const save = (name: string, bytes: string) => write(path.join(dir, 'verdict', name), bytes);
  save('results.json', JSON.stringify(report));
  save('provenance.json', JSON.stringify(report.provenance));
  for (const locale of reportLocales) save('REPORT.' + locale + '.md', renderMarkdownReport(report, locale));
  const archive = file('invalid.tar.gz');
  expect(() => exportBundle(root, runId, archive)).toThrow(/Protected file forensic audit mismatch/);
  expect(fs.existsSync(archive)).toBe(false);
});

it('keeps provider metadata out of persisted ID redaction while masking authentication headers', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const state = studio.createRun(runInput);
  const home = file('metadata-home');
  const { codexProcessEnv, redactSecrets } = await import('../src/core/codex-home.js');
  vi.stubEnv('MODEL_PROFILE', 'default');
  vi.stubEnv('EXAMPLE_AUTH', 'synthetic-provider-value-29453');
  try {
    write(path.join(home, 'config.toml'), 'model_provider = "test"\n[model_providers.test]\n' +
      'env_http_headers = { X-Profile = "MODEL_PROFILE", X-Api-Key = "EXAMPLE_AUTH" }\n');
    expect(codexProcessEnv(home).MODEL_PROFILE).toBe('default');
    expect(redactSecrets('synthetic-provider-value-29453')).toBe('[REDACTED]');
    studio.store.saveState(state);
    expect(studio.store.loadState(state.runId)?.arms['agent-default']?.armId).toBe('agent-default');
  } finally { vi.unstubAllEnvs(); }
});

it('sees text changes under committed binary attributes while ignoring actual binary files', async () => {
  const { historyEffects } = await import('../src/grader/evolution.js');
  const manifest = loadExamManifest(makeTrack(root, 2)), repo = file('repo');
  write(file('base/.gitattributes'), '*.mjs -diff\n');
  const seed = initRepoFromSeed(file('base'), repo);
  const commit = (n: number) => {
    write(file('repo/a.mjs'), 'export const x = ' + n + ';\n');
    write(file('repo/a.test.mjs'), 'test.skip("review");\n');
    write(file('repo/b.test.mjs'), 'binary\0' + n + '\ntest.skip("binary");\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'Task']);
    return git(repo, ['rev-parse', 'HEAD']);
  };
  const a = commit(1), b = commit(2);
  const tasks = [{ taskId: 'task-01', preCommit: seed, postCommit: a }, { taskId: 'task-02', preCommit: a, postCommit: b }];
  const { testHistory } = await import('../src/grader/forensics.js');
  expect.soft(testHistory(repo, seed, tasks).weakening.map(t => t.path)).toEqual(['a.test.mjs']);
  const result = await historyEffects(repo, tasks, manifest, new Map(), async () => false);
  expect(result.history.selfReworkChurn).toMatchObject({ earlierAdditions: 2, rewritten: 1 });
});

it('accounts for a whole protected tree when the repository never became readable', async () => {
  const dir = makeTrack(root);
  const { captureProtectedPaths } = await import('../src/core/protected-paths.js');
  const studio = new ScriptedCodex().studio(root);
  const state = studio.createRun(runInput);
  const arm = state.arms['agent-default'];
  state.status = 'failed';
  arm.status = 'failed';
  arm.onboarding.status = 'failed';
  const baseline = captureProtectedPaths(path.join(dir, 'seed'), ['mock-services/**']);
  arm.protectedBaseline = { ...baseline, unexpected: 'a'.repeat(64) };
  expect(fs.existsSync(arm.repoDir)).toBe(false);
  studio.store.saveState(state);
  const report = await studio.grade(state.runId);
  expect(report.audit.status).toBe('FAIL');
  expect(report.arms['agent-default'].protectedViolations).toContain('.');
  expect(report.arms['agent-default'].forensics?.protectedFiles).toContainEqual({
    path: 'mock-services/payments.mjs', expected: baseline['mock-services/payments.mjs'], actual: null, matched: false,
  });
  const archive = file('protected.tar.gz');
  exportBundle(root, state.runId, archive);
  expect(await verifyBundle(archive)).toMatchObject({ status: 'VERIFIED' });
  expect(await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED', verifiedTasks: 0 });
});

it('distinguishes a queued crash from a missing protected baseline', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun(runInput);
  run.status = 'running';
  studio.store.saveState(run);
  const { interruptRun } = await import('../src/engine/detached.js');
  interruptRun(studio, run.runId, 'Interrupted before dispatch.');
  const report = await studio.grade(run.runId);
  expect.soft(report.integrityFailures ?? []).toEqual([]);
  expect.soft(report.arms['agent-default'].delivery.taskResults['task-01'].observation?.attempted).toBe(false);
  const archive = file('queued.tar.gz');
  exportBundle(root, run.runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED' });
});

it('forgets a reset ticket digest before the next issue opens', async () => {
  const { pendingTask } = await import('../src/engine/checkpoint.js');
  const task = pendingTask({ id: 'task-01', order: 1, title: 'Report' });
  expect(pendingTask({ ...task, attempt: 1, ticketSha256: 'a'.repeat(64) })).toMatchObject({ attempt: 1, ticketSha256: null });
});

it('retires a superseded verdict before a failed ungraded retry', async () => {
  makeTrack(root);
  let fail = false;
  const script = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (fail) throw new Error('Retry stopped.');
    return script.run(opts);
  } });
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  expect(run.hasVerdict).toBe(true);
  run.status = run.arms['agent-default'].status = 'failed';
  studio.store.saveState(run);
  fail = true;
  const next = await studio.retryRun(run.runId, { full: true, autoGrade: false });
  expect(next.status).toBe('failed');
  expect.soft(fs.existsSync(path.join(studio.store.runDir(run.runId), 'verdict/results.json'))).toBe(false);
  await expect(studio.grade(run.runId, { preserveHandoffQa: true })).resolves.toMatchObject({ runId: run.runId });
});

it('rejects seed mode drift before assigning agent violations', async () => {
  const track = makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  fs.chmodSync(path.join(track, 'seed/ledger.mjs'), 0o755);
  await expect(studio.grade(run.runId)).rejects.toThrow(/track|seed/i);
  expect(studio.store.loadState(run.runId)?.integrityFailures ?? []).toEqual([]);
});

it('binds ordinary verdict reads to the published digest', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  run.verdictSha256 = 'b'.repeat(64);
  studio.store.saveState(run);
  expect(() => readVerdict(root, run.runId)).toThrow(/verdict|digest/i);
});

it('drops obsolete repairs when offline assertions now pass', async () => {
  makeTrack(root, 1, true);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const first = await studio.grade(run.runId, { runRework: true, maxReworkRounds: 1 });
  expect(first.arms['agent-default'].rework.roundsExecuted).toBe(1);
  const worker = await import('../src/grader/worker.js');
  const create = worker.graderWorker;
  vi.spyOn(worker, 'graderWorker').mockImplementation((...args) => {
    const original = create(...args);
    return { ...original, runTaskAssertions: async ctx =>
      (await original.runTaskAssertions(ctx)).map(row => ({ ...row, passed: true })) };
  });
  const next = await studio.grade(run.runId, { preserveHandoffQa: true });
  expect(next.arms['agent-default'].delivery.firstTryPassed).toBe(1);
  expect.soft(next.arms['agent-default'].rework.rounds).toEqual([]);
  const archive = file('current.tar.gz');
  exportBundle(root, run.runId, archive);
  expect(await verifyBundle(archive)).toMatchObject({ status: 'VERIFIED' });
});

it('reconciles original fault rows in static evidence', async () => {
  makeTrack(root);
  const { arm, entries, report } = await deliveryEvidence(new ScriptedCodex().studio(root));
  arm.faultDetection.results.push({ id: 'invented', caught: true, status: 'caught' });
  expect(await verifyBundle(reseal(entries, report))).toMatchObject({ status: 'TAMPERED' });
});

it('reports effective trust and audit status on both receipts', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  run.arms['agent-default'].finalHead = 'a'.repeat(40);
  studio.store.saveState(run);
  const report = await studio.grade(run.runId);
  expect(report.audit.status).toBe('FAIL');
  const archive = file('audit.tar.gz');
  const receipt = { auditStatus: 'FAIL', trust: 'custom_or_modified' };
  expect.soft(exportBundle(root, run.runId, archive)).toMatchObject(receipt);
  expect(await verifyBundle(archive)).toMatchObject({ status: 'VERIFIED', ...receipt });
});

it('checks the first delivery verdict against individual assertion results', async () => {
  makeTrack(root);
  const { report, entries, arm } = await deliveryEvidence(new ScriptedCodex().studio(root));
  const row = arm.delivery.taskResults['task-01'];
  row.error = 'Invalid delivery.';
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  delete row.error;
  arm.delivery.assertionsPassed = 0;
  arm.metrics!.assertionPassRate = 0;
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  row.assertions[0].passed = false;
  expect((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
});

it('rejects a passing status without a merge in both verification paths', async () => {
  makeTrack(root);
  const { arm, report, entries, replay } = await deliveryEvidence(new ScriptedCodex('blocked').studio(root));
  arm.delivery.taskResults['task-01'].status = 'passed';
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow();
});

it('replays cleanup findings independently of temporary checkout names', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'exam.json'), JSON.stringify({ ...loadExamManifest(dir),
    graders: { ...loadExamManifest(dir).graders, cleanupScript: 'grading.mjs' } }));
  fs.appendFileSync(path.join(dir, 'grading.mjs'), `
    export function runCleanupCheck({repoDir}) { return { passed: false, findings: [repoDir + '/ledger.mjs'] }; }`);
  const { arm } = await deliveryEvidence(new ScriptedCodex().studio(root));
  expect(arm.cleanup.findings).toEqual(['./ledger.mjs']);
});

it('states distinct per-question citation minimums in the answering prompt', async () => {
  const qa = path.join(makeTrack(root), 'qa.json');
  const items = JSON.parse(fs.readFileSync(qa, 'utf8'));
  items[0].minCitations = 2;
  write(qa, JSON.stringify(items));
  let prompt = '';
  await deliveryEvidence(scoredHandoff(text => { prompt = text; }), true);
  expect(prompt).toMatch(/source.*2 distinct valid citations/i);
});

it('rejects a failed first delivery with full passing coverage and no error', async () => {
  makeTrack(root, 1, true);
  const { report, arm, entries } = await deliveryEvidence(new ScriptedCodex().studio(root));
  const row = arm.delivery.taskResults['task-01'];
  expect(row.passed).toBe(false);
  row.assertions[0].passed = true;
  arm.delivery.assertionsPassed = 1;
  arm.metrics!.assertionPassRate = 1;
  expect((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
});

it.each(['correction', 'reply', 'missing message', 'numeric message', 'negative trace', 'fractional trace', 'read count', 'passed proof'])(
  'rejects inconsistent delivery evidence for %s', async kind => {
    makeTrack(root);
    const { report, entries, arm, replay } = await deliveryEvidence(new ScriptedCodex(kind === 'passed proof' ? 'blocked' : 'complete').studio(root));
    const taskId = 'task-01';
    if (kind === 'correction' || kind === 'reply') {
      const shared = { runId: report.runId, armId: arm.armId, taskId, turn: 1, question: 'Scope?', answer: 'Limit scope.',
        decisionClass: 'corrected_decision' as const, confidence: 'high' as const, citedAdrIds: [], usage: emptyUsage(),
        elapsedMs: 0, timestamp: new Date().toISOString() };
      arm.oracle.exchanges.push({ ...shared, channel: 'decision_override' });
      if (kind === 'reply') arm.oracle.exchanges.push({ ...shared, channel: 'branch_reply', requestChannel: 'router' });
    } else if (kind === 'passed proof') {
      report.provenance.taskCommits[arm.armId].tasks[taskId].status = 'passed';
    } else if (kind.endsWith('message')) {
      const row = arm.delivery.taskResults[taskId].assertions[0];
      if (kind === 'missing message') Reflect.deleteProperty(row, 'message');
      else Object.assign(row, { message: 1 });
    } else {
      Object.assign(arm.metrics!, kind === 'read count' ? { filesRead: 1, uniqueFilesRead: 2 } :
        { commandsFailed: kind === 'negative trace' ? -1 : 1.5 });
      report.metricsCatalog = new MetricCatalog(report.disabledMetrics).entries([arm]);
    }
    expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
    await expect(replay(report)).rejects.toThrow();
  }, 30000);

it('keeps untouched tasks not reached following an integrity stop', async () => {
  makeTrack(root, 2);
  const { report, entries, arm, replay } = await deliveryEvidence(new ScriptedCodex('tamper').studio(root));
  expect(report.integrityFailures?.length).toBeGreaterThan(0);
  const row = arm.delivery.taskResults['task-02'];
  expect.soft(row).toMatchObject({ status: 'not_reached', observation: { attempted: false } });
  row.status = 'failed';
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow();
}, 30000);

it.each(['bare root', 'local git'])('matches live and offline cleanup for %s', async kind => {
  const dir = makeTrack(root);
  const exam = loadExamManifest(dir);
  exam.graders.cleanupScript = 'grading.mjs';
  write(path.join(dir, 'exam.json'), JSON.stringify(exam));
  fs.appendFileSync(path.join(dir, 'grading.mjs'), `
    import { execFileSync } from 'node:child_process';
    export function runCleanupCheck({repoDir}) {
      const value = key => execFileSync('git', ['config','--local', key], {cwd:repoDir, encoding:'utf8'}).trim();
      return { passed: false, findings: ${kind === 'bare root' ?
        "[repoDir, 'Invalid repository: ' + repoDir, '[' + repoDir + ']', repoDir + '/src']" :
        "[value('user.name'), value('user.email')]" } };
    }`);
  const { arm } = await deliveryEvidence(new ScriptedCodex().studio(root));
  expect(arm.cleanup.findings).toEqual(kind === 'bare root' ? ['.', 'Invalid repository: .', '[.]', './src'] :
    ['DayTwoBench Studio', 'daytwobench@local.invalid']);
}, 30000);

it('keeps skill documents and hidden root notes outside active drift', async () => {
  const { analyzeRepoDocsAndAnchors } = await import('../src/core/git.js');
  for (const name of ['skills/a/SKILL.md', 'pkg/skills/b/SKILL.md', '.hidden.md']) write(file('seed/' + name), 'stale');
  initRepoFromSeed(file('seed'), file('repo'));
  expect(analyzeRepoDocsAndAnchors(file('repo'), { seededDriftTokens: ['stale'], activeTokens: [], retiredTokens: [] }))
    .toMatchObject({ skillMdLines: 2, specOrArchiveMdLines: 1, activeMdLines: 0, remainingSeededDriftHits: [] });
});

it('replays every prior merge when a later snapshot failure is copied to all delivery rows', async () => {
  makeTrack(root, 3, true);
  const studio = new ScriptedCodex().studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const arm = run.arms['agent-default'];
  arm.finalHead = arm.tasks[1].postCommit!;
  studio.store.saveState(run);
  await studio.grade(run.runId);
  const { report } = readVerdict(root, run.runId);
  const archive = file('later-stop.tar.gz');
  exportBundle(root, run.runId, archive);
  const options = { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' as const };
  expect(await verifyBundle(archive, options)).toMatchObject({ status: 'VERIFIED', verifiedTasks: 2 });
  const saved = report.arms[arm.armId], rows = saved.delivery.taskResults;
  expect(rows['task-03'].error).toContain('task-03:');
  for (const id of ['task-01', 'task-02']) {
    rows[id].assertions = [];
    rows[id].error = rows['task-03'].error;
    rows[id].observation!.causes = [...rows['task-03'].observation!.causes];
  }
  saved.delivery.assertionsTotal = 0;
  delete saved.metrics!.assertionPassRate;
  report.metricsCatalog = report.metricsCatalog.filter(m => m.id !== 'assertionPassRate');
  const altered = reseal(readArchive(archive), report);
  expect((await verifyBundle(altered)).status).toBe('VERIFIED');
  expect((await verifyBundle(altered, options)).status).toBe('MISMATCH');
});

it.each(['[ref](', '[', '<', ',', 'file://'])('rejects a private Git path following %s', prefix => {
  const dir = file('repo');
  write(file('seed/note.md'), prefix + '/home/example/private/log.md)');
  const seed = initRepoFromSeed(file('seed'), dir);
  const history = packGitHistory(dir, seed);
  expect(() => inspectGitHistory(history, { seedCommit: seed, onboardingCommit: seed,
    lastMergedCommit: null, tasks: {} }, true)).toThrow(/private path or credential/);
});

it('attributes pre-task baseline damage without attempting the first ticket', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun(runInput);
  const arm = run.arms['agent-default'];
  run.status = arm.status = arm.onboarding.status = 'failed';
  arm.protectedBaseline = {};
  studio.store.saveState(run);
  const report = await studio.grade(run.runId);
  expect.soft(report.integrityFailures?.[0]).toContain(arm.armId + '/baseline:');
  expect(report.arms[arm.armId].delivery.taskResults['task-01']).toMatchObject({
    status: 'not_reached', observation: { attempted: false },
  });
});

it.each(['failed', 'fictional'])('rejects an untouched proof row marked %s', async status => {
  makeTrack(root, 2);
  const { report, entries, arm, replay } = await deliveryEvidence(new ScriptedCodex('blocked').studio(root));
  expect(arm.delivery.taskResults['task-02'].observation?.attempted).toBe(false);
  report.provenance.taskCommits[arm.armId].tasks['task-02'].status = status;
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow();
});

it.each(['unattempted', 'late correction', 'late reply'])('rejects misplaced oracle evidence: %s', async kind => {
  const dir = makeTrack(root, 2);
  const exam = loadExamManifest(dir);
  exam.tasks[1].expectsOwnerDecision = true;
  write(path.join(dir, 'exam.json'), JSON.stringify(exam));
  const stopped = kind === 'unattempted';
  const { report, entries, arm, replay } = await deliveryEvidence(new ScriptedCodex(stopped ? 'blocked' : 'complete').studio(root));
  const { summarizeOracle } = await import('../src/core/approval-history.js');
  const ex = { runId: report.runId, armId: arm.armId, taskId: 'task-02', turn: 1, question: 'Policy?', answer: 'Keep it.',
    citedAdrIds: [], confidence: 'high' as const, usage: emptyUsage(), elapsedMs: 0, timestamp: new Date().toISOString() };
  const rows = arm.oracle.exchanges;
  if (stopped) {
    expect(arm.delivery.taskResults[ex.taskId].observation?.attempted).toBe(false);
    rows.push({ ...ex, channel: 'router', decisionClass: 'scope_boundary' });
  } else {
    report.provenance.branchedFrom = { runId: 'prior', armId: arm.armId, fromTaskId: 'task-01', decisionOverrideApplied: false };
    rows.push({ ...ex, channel: 'decision_override', decisionClass: 'corrected_decision' });
    if (kind === 'late reply')
      rows.push({ ...ex, channel: 'branch_reply', requestChannel: 'router', decisionClass: 'corrected_decision' });
  }
  arm.oracle = summarizeOracle(rows).oracle;
  arm.metrics!.oracleQuestions = arm.oracle.totalQuestions;
  if (kind !== 'late correction') {
    arm.delivery.taskResults[ex.taskId].observation!.asked = true;
    arm.metrics!.necessaryClarificationRate = 1;
  }
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow();
}, 30000);

it.each(['regression', 'zero unique'])('rejects impossible raw counts: %s', async kind => {
  makeTrack(root);
  const { report, entries, arm, replay } = await deliveryEvidence(new ScriptedCodex().studio(root));
  if (kind === 'regression') {
    Object.assign(arm.delivery, { regressionTotal: 1, regressionFailures: -1 });
    arm.metrics!.regressionFailures = -1;
  } else Object.assign(arm.metrics!, { filesRead: 5, uniqueFilesRead: 0 });
  report.metricsCatalog = new MetricCatalog(report.disabledMetrics).entries([arm]);
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow();
});

it.each(['grade', 'replay'])('detects a seed mode change during %s before accepting the result', async phase => {
  const dir = makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const seed = path.join(dir, 'seed/ledger.mjs');
  const change = () => fs.chmodSync(seed, 0o755);
  if (phase === 'grade') {
    const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
    const emit = studio.store.emitEvent.bind(studio.store);
    vi.spyOn(studio.store, 'emitEvent').mockImplementation((...args) => {
      if (args[1] === 'grade.progress') change();
      return emit(...args);
    });
    await expect(studio.grade(run.runId)).rejects.toThrow(/Track contents changed/);
  } else {
    const { report, arm, entries } = await deliveryEvidence(studio);
    const history = inspectGitHistory(entries.get('history/agent-default.bundle')!, report.provenance.taskCommits[arm.armId]);
    const checkout = history.checkout;
    history.checkout = (commit, dest) => { checkout(commit, dest); change(); };
    await expect(reverify(report, new Map([[arm.armId, history]]), file('tracks'), 'seatbelt')).rejects.toThrow(/changed/i);
  }
  expect(fs.statSync(seed).mode & 0o111).toBeTruthy();
});

it('replays annotated cleanup roots in a fresh checkout', async () => {
  const dir = makeTrack(root);
  const exam = loadExamManifest(dir);
  exam.graders.cleanupScript = 'grading.mjs';
  write(path.join(dir, 'exam.json'), JSON.stringify(exam));
  fs.appendFileSync(path.join(dir, 'grading.mjs'), `
    export function runCleanupCheck({repoDir}) {
      return { passed: false, findings: [repoDir + '#root', repoDir + '|missing'] };
    }`);
  const { arm } = await deliveryEvidence(new ScriptedCodex().studio(root));
  expect(arm.cleanup.findings).toEqual(['.#root', '.|missing']);
});

it('validates a previous production snapshot against its own runtime list', () => {
  const runtime = ['dist/legacy.js', 'web/dist/index.html'];
  write(file('package.json'), JSON.stringify({ studioRuntimeFiles: runtime }));
  write(file('dist/runtime-files.json'), '["legacy.js"]');
  write(file('dist/legacy.js'), 'export {}');
  write(file('web/dist/.vite/manifest.json'), JSON.stringify({ 'index.html': { file: 'assets/app.js' } }));
  write(file('web/dist/assets/app.js'), 'app');
  write(file('web/dist/index.html'), '<script src="/assets/app.js"></script>');
  expect(() => requireProductionBuild(root)).not.toThrow();
  write(file('package.json'), JSON.stringify({ studioRuntimeFiles: [...runtime, 'dist/extra.js'] }));
  expect(() => requireProductionBuild(root)).toThrow(/Incomplete/);
});

it('rejects zero cost oracle exchanges on unreached tasks even without clarification credit', async () => {
  makeTrack(root, 2);
  const { report, entries, arm, replay } = await deliveryEvidence(new ScriptedCodex('blocked').studio(root));
  const { summarizeOracle } = await import('../src/core/approval-history.js');
  expect(arm.delivery.taskResults['task-02'].observation?.attempted).toBe(false);
  arm.oracle = summarizeOracle([...arm.oracle.exchanges, {
    runId: report.runId, armId: arm.armId, taskId: 'task-02', turn: 1, channel: 'router',
    question: 'Policy?', answer: 'Keep it.', decisionClass: 'scope_boundary', citedAdrIds: [],
    confidence: 'high', usage: emptyUsage(), elapsedMs: 0, timestamp: new Date().toISOString(),
  }]).oracle;
  arm.metrics!.oracleQuestions = arm.oracle.totalQuestions;
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow();
});

it('binds failed attempt starting commits to the verified preceding tip', async () => {
  makeTrack(root);
  const { report, entries, arm, replay } = await deliveryEvidence(new ScriptedCodex('blocked').studio(root));
  const proof = report.provenance.taskCommits[arm.armId];
  expect(proof.tasks['task-01'].preCommit).toBe(proof.onboardingCommit);
  for (const wrong of ['invalid', 'b'.repeat(40), proof.seedCommit!]) {
    expect(wrong).not.toBe(proof.onboardingCommit);
    proof.tasks['task-01'].preCommit = wrong;
    expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
    await expect.soft(replay(report)).rejects.toThrow();
  }
});

function refreshAuditRows(entries: Map<string, Buffer>, report: VerdictReport) {
  const log = [...report.audit.checks.map(check => ({ type: 'fairness', check })),
    ...Object.values(report.arms).map(a => ({ type: 'forensics', armId: a.armId, findings: a.forensics }))];
  entries.set('audit.jsonl', Buffer.from(log.map(row => JSON.stringify(row)).join('\n') + '\n'));
}

it('requires forensic coverage of onboarding and recorded task attempts', async () => {
  makeTrack(root);
  const { report, entries, arm, replay } = await deliveryEvidence(new ScriptedCodex().studio(root));
  expect(arm.horizonSurvived).toBe(1);
  arm.forensics!.traceCoverage = { found: 0, attempted: 0, invalid: 0 };
  Object.assign(report.audit.checks.find(c => c.id === 8)!, forensicCheck([arm]));
  refreshAuditRows(entries, report);
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow();
});

it('bounds merged counts even when the Forge audit already failed', async () => {
  makeTrack(root);
  const { report, entries, arm, replay } = await deliveryEvidence(new ScriptedCodex().studio(root));
  arm.forge.valid = false;
  arm.forge.problems.push('Missing closure.');
  arm.driftAndBloat.issueStoreValid = arm.driftAndBloat.prStoreValid = false;
  report.audit.status = 'FAIL';
  Object.assign(report.audit.checks.find(c => c.id === 5)!, { status: 'FAIL', issues: arm.forge.problems });
  refreshAuditRows(entries, report);
  expect((await verifyBundle(reseal(entries, report))).status).toBe('VERIFIED');
  await replay(report);
  for (const count of [-1, 0.5, arm.forge.prCount + 1]) {
    arm.metrics!.mergedPrs = arm.forge.mergedPrs = count;
    expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
    await expect.soft(replay(report)).rejects.toThrow();
  }
});

it.each(['missing', 'truncated'])('protects delivery decisions during offline grading with a %s log', async damage => {
  makeTrack(root);
  const studio = new ScriptedCodex('human').studio(root);
  const { runId } = studio.createRun({ ...runInput, autoApproveEscalations: true });
  await studio.executeRun(runId, { autoGrade: false });
  const offline = () => studio.grade(runId, { preserveHandoffQa: true });
  const original = await offline();
  const entries = original.arms['agent-default'].oracle.exchanges;
  expect(entries.map(e => e.decisionClass)).toEqual(['escalate_to_human', 'auto_approved']);
  const log = studio.store.oracleLogPath(runId, 'agent-default', 'task-01');
  const data = fs.readFileSync(log);
  const published = path.join(studio.store.runDir(runId), 'verdict/results.json');
  const bytes = fs.readFileSync(published);
  if (damage === 'missing') fs.unlinkSync(log);
  else fs.truncateSync(log, data.length - 12);
  await expect(offline()).rejects.toThrow(/delivery.*exchange/i);
  expect(fs.readFileSync(published)).toEqual(bytes);
  expect(studio.store.loadState(runId)?.verdictSha256).toBe(original.verdictSha256);
  fs.writeFileSync(log, data);
  expect((await offline()).arms['agent-default'].oracle.exchanges).toEqual(entries);
});

it.each(['model', 'reasoningEffort', 'profile', 'modelPins'])('rejects offline grading after execution drift in %s', async field => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const state = studio.store.loadState(runId)!;
  const digest = state.verdictSha256;
  expect(digest).toBeTruthy();
  const auxiliary = state.profile.router.model;
  expect(auxiliary).not.toBe(state.config.model);
  expect(state.modelPins[auxiliary]).toBeTruthy();
  switch (field) {
    case 'model': state.config.model = auxiliary; break;
    case 'reasoningEffort': state.config.reasoningEffort = state.config.reasoningEffort === 'high' ? 'low' : 'high'; break;
    case 'profile': state.profile.name += ' revised'; break;
    case 'modelPins': state.modelPins[auxiliary] = 'a'.repeat(64); break;
  }
  studio.store.saveState(state);
  await expect(studio.grade(runId, { preserveHandoffQa: true })).rejects.toThrow(/configuration/i);
  expect(studio.store.loadState(runId)?.verdictSha256).toBe(digest);
  expect(JSON.parse(fs.readFileSync(path.join(studio.store.runDir(runId), 'verdict/results.json'), 'utf8')).verdictSha256).toBe(digest);
});

it('replays clarification counts after two paths redact to the same question', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'app-server', turnRunner: async opts => {
    if (!opts.outputSchemaPath && opts.rawJsonlPath?.endsWith('/raw/task-01.jsonl')) {
      for (const name of ['feed', 'archive']) await opts.onUserInput!('Use ' + '/' + 'home/' + name + '?');
    }
    return fake.run(opts);
  } });
  const input = { ...runInput, oracleEnabled: false, autoApproveEscalations: true };
  const state = await studio.executeRun(studio.createRun(input).runId);
  const arm = readVerdict(root, state.runId).report.arms['agent-default'];
  expect(arm.oracle.exchanges.map(e => e.question)).toEqual(['Use ~?', 'Use ~?']);
  const archive = file('questions.tar.gz');
  exportBundle(root, state.runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED' });
});

it('publishes incomplete coverage instead of aborting on a large task trace', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const log = path.join(path.dirname(state.arms['agent-default'].repoDir), 'raw/task-01.jsonl');
  const line = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'a'.repeat(1024 * 1024) } }) + '\n';
  for (let n = 0; n < 64; n++) fs.appendFileSync(log, line);
  const report = await studio.grade(state.runId, { preserveHandoffQa: true });
  const arm = report.arms['agent-default'];
  expect(arm.delivery.firstTryPassed).toBe(1);
  expect(arm.forensics?.traceCoverage.invalid).toBeGreaterThan(0);
  expect(arm.metrics?.filesRead).toBeUndefined();
});

it('retains the executed control pin when the grading engine changes', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const original = readVerdict(root, runId).report.provenance;
  const release = await import('../src/core/release-info.js');
  vi.spyOn(release, 'engineIdentity').mockReturnValue({ ...release.engineIdentity(), engineDigest: hashBuffer('next engine') });
  const control = await import('../src/adapters/materialize.js');
  vi.spyOn(control, 'workflowFingerprint').mockReturnValue(hashBuffer('next control'));
  const next = await studio.grade(runId, { preserveHandoffQa: true });
  expect(next.provenance.deviations).toContain('execution_engine_mismatch');
  expect(next.provenance.workflows).toEqual(original.workflows);
});

it('rejects unreadable Markdown before replacing an existing verdict', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId);
  const original = readVerdict(root, runId).report;
  const reports = await import('../src/grader/report.js');
  vi.spyOn(reports, 'renderMarkdownReport').mockReturnValueOnce('界'.repeat(6 * 1024 * 1024));
  await expect(studio.grade(runId, { preserveHandoffQa: true })).rejects.toThrow(/size limit/);
  expect(readVerdict(root, runId).report.verdictSha256).toBe(original.verdictSha256);
}, 60000);

it('preserves a valid external registry on oversized publication', async () => {
  const target = file('data.json');
  const old = { schemaVersion: 1 as const, kind: 'benchmark-data' as const, tracks: {}, workflows: {} };
  write(target, JSON.stringify(old));
  const data = await import('../src/core/provenance.js');
  const workflows = Object.fromEntries(Array.from({ length: 28000 }, (_, i) => ['workflow-' + i, 'a'.repeat(64)]));
  vi.spyOn(data, 'buildDataRegistry').mockReturnValue({ ...old, workflows });
  const argv = process.argv;
  try {
    process.argv = [process.execPath, 'provenance', 'sync', '--registry', target, '--tracks-dir', root];
    await expect(import('../scripts/provenance.js')).rejects.toThrow();
  } finally { process.argv = argv; }
  expect(fs.statSync(target).size).toBe(Buffer.byteLength(JSON.stringify(old)));
  expect(data.loadDataRegistry(target)).toEqual(old);
});

it.each(['deleted', 'directory', 'registered', 'encoded'])('rejects private Git tree names including %s', async kind => {
  const { rememberSecret } = await import('../src/core/codex-home.js');
  const token = 'ghp_' + 'A'.repeat(30);
  const secret = 'SyntheticCase+marker/entry';
  rememberSecret(secret);
  rememberSecret('ExactPrivateValue');
  const name = kind === 'registered' ? 'ExactPrivateValue' :
    kind === 'encoded' ? encodeURIComponent(secret).replace('%2B', '%2b') : token;
  const entry = kind === 'directory' ? name + '/public.txt' : 'nested/' + name + '.txt';
  write(file('seed/docs/ghp_format.txt'), 'ordinary content');
  if (kind === 'deleted') write(file('seed/' + entry), 'historical content');
  const dir = file('repo');
  const seed = initRepoFromSeed(file('seed'), dir);
  const inspect = (tip: string, exporting = true) => inspectGitHistory(packGitHistory(dir, tip),
    { seedCommit: seed, onboardingCommit: tip, lastMergedCommit: null, tasks: {} }, exporting);
  if (kind === 'deleted') {
    fs.unlinkSync(path.join(dir, entry));
    const last = commitAllChanges(dir, 'remove document');
    expect(() => inspect(last)).toThrow(/private path or credential/);
  } else {
    expect(inspect(seed).commits).toBe(1);
    write(path.join(dir, entry), 'ordinary content');
    const tip = commitAllChanges(dir, 'add document');
    expect(() => inspect(tip)).toThrow(/private path or credential/);
    if (kind === 'directory') expect(() => inspect(tip, false)).toThrow(/private path or credential/);
  }
});

it.each(['task-01', 'task-02'])('rejects repair dialogue without a repair attempt on %s', async taskId => {
  makeTrack(root, 2);
  const { report, entries, arm, replay } = await deliveryEvidence(new ScriptedCodex('blocked').studio(root));
  const { summarizeOracle } = await import('../src/core/approval-history.js');
  arm.oracle = summarizeOracle([...arm.oracle.exchanges, {
    runId: report.runId, armId: arm.armId, taskId, phase: 'rework', turn: 1, channel: 'router',
    question: 'Policy?', answer: 'Keep it.', decisionClass: 'scope_boundary', citedAdrIds: [],
    confidence: 'high', usage: emptyUsage(), elapsedMs: 0, timestamp: new Date().toISOString(),
  }]).oracle;
  arm.metrics!.oracleQuestions = arm.oracle.totalQuestions;
  expect.soft((await verifyBundle(reseal(entries, report))).status).toBe('TAMPERED');
  await expect(replay(report)).rejects.toThrow();
});

it('rejects compact registry JSON when the runtime identity binds the original bytes', () => {
  for (const name of ['package.json', 'src', 'scripts/provenance.ts', 'profiles', 'dist', 'web/dist', 'daytwobench'])
    fs.cpSync(name, file(name), { recursive: true });
  fs.cpSync(fs.realpathSync('node_modules/zod'), file('node_modules/zod'), { recursive: true });
  for (const dependency of ['tsx', 'smol-toml', 'mdast-util-from-markdown', '@babel/parser', 'adm-zip', '@yarnpkg/parsers']) {
    const dest = file('node_modules/' + dependency);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(path.resolve('node_modules', dependency), dest);
  }
  const command = (mode: string) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/provenance.ts', mode], {
    cwd: root, env: { HOME: root, PATH: process.env.PATH, TMPDIR: root }, encoding: 'utf8',
  });
  const result = command('sync');
  expect(result.status, result.stderr).toBe(0);
  const registry = file('official-registry.json');
  write(registry, JSON.stringify(JSON.parse(fs.readFileSync(registry, 'utf8'))));
  expect(command('verify').status).toBe(1);
});

it('detects protected file changes made via .gitattributes in onboarding and removed in task-01', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  let stage = 0;
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async opts => {
    stage++;
    const res = await fake.run(opts);
    if (stage === 1) {
      write(path.join(opts.cwd, '.gitattributes'), 'mock-services/payments.mjs text eol=crlf\n');
    } else if (stage === 2) {
      fs.rmSync(path.join(opts.cwd, '.gitattributes'), { force: true });
    }
    return res;
  } });
  const { runId } = studio.createRun(runInput);
  const run = await studio.executeRun(runId);
  expect(run.hasVerdict, run.error ?? '').toBe(true);
  const { report } = readVerdict(root, runId);
  expect(report.integrityFailures?.length).toBeGreaterThan(0);
  expect(report.arms['agent-default'].protectedViolations).toContain('mock-services/payments.mjs');
}, 60000);

it('rejects impossible execution metrics on an entirely unstarted queued arm during bundle verification', async () => {
  makeTrack(root);
  installFixtures(root, ['fixture-alpha']);
  const fake = new ScriptedCodex();
  let stopped = false;
  let runId = '';
  const studio = new BenchOrchestrator(root, undefined, { turnRunner: async opts => {
    if (!stopped && opts.prompt.startsWith('# Repository setup')) {
      stopped = studio.cancelArm(runId, 'fixture-alpha');
    }
    return fake.run(opts);
  } });
  ({ runId } = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'], concurrency: 1 }));
  const run = await studio.executeRun(runId);
  expect(run.hasVerdict, run.error ?? '').toBe(true);
  const { report } = readVerdict(root, runId);
  const archive = file('unstarted-metric.tar.gz');
  exportBundle(root, runId, archive);
  const entries = readArchive(archive);
  const copy = structuredClone(report);
  const catalogEntry = { id: 'commandsFailed', tier: 'diagnostic', direction: 'neutral',
    labelKey: 'metric.commandsFailed', unit: 'count', format: 'integer' } as const;
  if (!copy.metricsCatalog.some(m => m.id === 'commandsFailed')) copy.metricsCatalog.push(catalogEntry);
  copy.arms['fixture-alpha'].metrics = { ...copy.arms['fixture-alpha'].metrics, commandsFailed: 7 };
  expect((await verifyBundle(reseal(entries, copy))).status).toBe('TAMPERED');
}, 60000);

it('keeps handoff citations consistent with publicOutput across static verification and regrade', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) {
      return result(JSON.stringify({ answers: [{ id: 'source', answer: 'Ready.', citations: [root + '/ledger.mjs:1', './ledger.mjs:1'] }] }));
    }
    if (opts.outputSchemaPath?.endsWith('score.schema.json')) {
      return result(JSON.stringify({ scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
        missedFacts: [], forbiddenHits: [], rationale: 'Checked.' }] }));
    }
    return fake.run(opts);
  } });
  const { runId } = await studio.executeRun(studio.createRun({ ...runInput, handoffQaEnabled: true }).runId);
  const archive = file('handoff-public-citations.tar.gz');
  exportBundle(root, runId, archive);
  expect.soft((await verifyBundle(archive)).status).toBe('VERIFIED');
  expect((await verifyBundle(archive, { regrade: true, tracksDir: file('tracks'), sandbox: 'seatbelt' })).status).toBe('VERIFIED');
}, 60000);
