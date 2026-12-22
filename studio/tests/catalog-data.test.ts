import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { pruneRun } from '../src/engine/prune.js';
import { WorkflowRuntimeSchema } from '../src/core/workflow-runtime.js';
import { loadWorkflow, workflowDigest } from '../src/adapters/declarative.js';
import { checkAdapterReadiness, getAdapterReadiness } from '../src/adapters/registry.js';
import { buildDataRegistry, buildRegistry, loadDataRegistry, loadRegistry } from '../src/core/provenance.js';
import { catalogMounts } from '../src/core/workspace.js';
import { hashDir } from '../src/core/hash.js';
import { exportBundle, verifyBundle } from '../src/core/bundle.js';
import { aggregate, selectReports } from '../src/grader/aggregate.js';
import { git, initRepoFromSeed } from '../src/core/git.js';
import { makeTrack, runInput, ScriptedCodex, trackId, write } from './bench-fixture.js';
import { fixtures, bindFixture, fixtureIds, installFixtures } from './fixture-workflows.js';
let root: string;
const at = (...names: string[]) => path.join(root, ...names);
const cli = () => loadWorkflow(path.join(fixtures, 'fixture-cli'), 'external');
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-data-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { force: true, recursive: true });
});

it('has an empty first launch, mounts defaults without installing them, and keeps control and data fingerprints independent', () => {
  const local = at('workspace');
  fs.mkdirSync(local);
  const empty = new BenchOrchestrator(local);
  expect(empty.adapters().map(a => a.id)).toEqual(['agent-default']);
  expect(empty.listTracks()).toEqual([]);
  const base = at('catalog');
  makeTrack(base);
  fs.cpSync(fixtures, at('catalog/workflows'), { recursive: true });
  const registry = buildDataRegistry(at('catalog/tracks'), at('catalog/workflows'));
  const file = at('catalog/registry.json');
  write(file, JSON.stringify(registry));
  const before = hashDir(base);
  vi.stubEnv('DAYTWOBENCH_CATALOG_DIR', base);
  const mounted = new BenchOrchestrator(local);
  expect(mounted.registryFile).toBe(file);
  expect(mounted.adapters().map(a => a.id)).toEqual(['agent-default', ...fixtureIds]);
  expect(mounted.listTracks().map(a => a.trackId)).toEqual([trackId]);
  expect(fs.existsSync(at('workspace/workflows'))).toBe(false);
  expect(hashDir(base)).toBe(before);
  const engine = buildRegistry();
  expect(Object.keys(engine.workflows)).toEqual(['agent-default']);
  expect(engine.tracks).toEqual({});
  expect(loadRegistry(file)).toMatchObject({ tracks: registry.tracks, workflows: registry.workflows });
  expect(catalogMounts({ workflowsDir: fixtures })).toMatchObject({ workflowsDir: fixtures, tracksDir: at('catalog/tracks') });
  for (const patch of [{ engineDigest: '0'.repeat(64) }, { profiles: {} }, { workflows: { 'agent-default': '0'.repeat(64) } }]) {
    write(file, JSON.stringify({ ...registry, ...patch }));
    expect(() => loadDataRegistry(file)).toThrow();
    expect(() => new BenchOrchestrator(local)).toThrow();
  }
  write(file, JSON.stringify(engine));
  expect(loadRegistry(file)).toEqual(engine);
  expect(() => loadDataRegistry(file)).toThrow();
  write(file, '');
  expect(() => loadRegistry(file)).toThrow();
  write(at('catalog/workflows/fixture-alpha/guide.md'), 'changed');
  expect(() => buildDataRegistry(undefined, at('catalog/workflows'))).toThrow(/verified/);
});
it('does not follow a catalog directory link or trust a data package as the engine control', () => {
  fs.symlinkSync(fixtures, at('workflows'));
  expect(() => catalogMounts({ base: root })).toThrow(/Unsafe/);
  expect(() => catalogMounts({ base: at('missing') })).toThrow(/missing/);
  expect(() => workflowDigest(new Map(), { ...cli().workflow, id: 'agent-default' })).toThrow();
});

it.each([
  { tool: 'unknown', args: [] }, { tool: 'setup-demo', command: '../../bin', args: [] },
  { tool: 'setup-demo', command: 'x/y', args: [] }, { tool: 'setup-demo', args: ['--dir=/var/data'] },
  { tool: 'setup-demo', args: ['../x'] }, { tool: 'setup-demo', args: ['a\nb'] },
  { tool: 'setup-demo', args: [], shell: true }, { tool: 'setup-demo', args: [], timeoutMs: 60001 },
])('rejects unportable or unbound setup command %#', command => {
  const value = cli().workflow.runtime!;
  expect(WorkflowRuntimeSchema.safeParse({ ...value, provisionCommands: [command] }).success).toBe(false);
  expect(WorkflowRuntimeSchema.safeParse({ ...value, tools: [{ id: 'setup-demo', kind: 'data-dir' }], readinessChecks: [] }).success).toBe(false);
  expect(WorkflowRuntimeSchema.safeParse({ ...value, provisionCommands: Array(9).fill({ tool: 'setup-demo', args: [] }) }).success).toBe(false);
});

it('probes without provisioning, then runs ordered literal argv with isolated per-arm state', async () => {
  bindFixture(root);
  const a = cli();
  const repoDir = at('arm/repo'), armDir = at('arm');
  fs.mkdirSync(repoDir, { recursive: true });
  const ctx = { studioRoot: root, repoDir, armDir, runDir: root };
  expect((await checkAdapterReadiness(root, a)).ready).toBe(true);
  expect(fs.readdirSync(repoDir)).toEqual([]);
  expect(getAdapterReadiness(root, a, 'docker').reasonCode).toBe('docker_tools');
  const prov = await a.provision(ctx);
  expect(prov.addDirs).toEqual([]);
  expect(fs.readFileSync(at('arm/repo/setup-result.txt'), 'utf8')).toBe('project name');
  expect(fs.readdirSync(armDir)).toEqual(['repo']);
  expect(JSON.stringify(prov.notes)).not.toContain(root);
});

it('locks down git, the network, sibling evidence and tool bytes during offline setup', async () => {
  const command = bindFixture(root);
  const repoDir = at('arm/repo');
  const seed = path.join(makeTrack(root), 'seed');
  const base = initRepoFromSeed(seed, repoDir);
  const ctx = { studioRoot: root, repoDir, armDir: at('arm'), runDir: root };
  const a = cli();
  fs.writeFileSync(command, [
    '#!/bin/sh', 'test "$1" = "--version" && exit 0', 'set -eu',
    'if touch .git/altered 2>/dev/null; then exit 2; fi',
    'if touch "$DEMO_BIN/altered" 2>/dev/null; then exit 3; fi',
    'if touch ../sibling 2>/dev/null; then exit 4; fi',
    `node -e 'const server = require("node:net").createServer();
server.on("error", error => process.exit(["EPERM", "EACCES"].includes(error.code) ? 0 : 7));
server.listen(0, "127.0.0.1", () => process.exit(9))'`,
    'echo OK > checked', '',
  ].join('\n'));
  expect((await checkAdapterReadiness(root, a)).ready).toBe(true);
  await a.provision(ctx);
  expect(fs.readFileSync(at('arm/repo/checked'), 'utf8').trim()).toBe('OK');
  expect(git(repoDir, ['rev-parse', 'HEAD'])).toBe(base);
  for (const name of ['arm/repo/.git/altered', 'tool-input/altered', 'arm/sibling']) expect(fs.existsSync(at(name))).toBe(false);
});
it('does not echo setup output or a host tool mapping on failure', async () => {
  const command = bindFixture(root);
  fs.writeFileSync(command, '#!/bin/sh\ntest "$1" = "--version" && exit 0\necho "$DEMO_BIN private diagnostic" >&2\nexit 7\n');
  const a = cli();
  expect((await checkAdapterReadiness(root, a)).ready).toBe(true);
  const ctx = { studioRoot: root, repoDir: at('arm/repo'), armDir: at('arm'), runDir: root };
  await expect(a.provision(ctx)).rejects.toThrow(/^Offline workflow setup provision-1 failed\.$/);
});
it('keeps verified evidence readable, regradable, rankable, prunable and exportable without an installed workflow or run copy', async () => {
  makeTrack(root, 2);
  installFixtures(root, ['fixture-alpha']);
  const fake = new ScriptedCodex();
  const studio = fake.studio(root);
  const id = studio.createRun({ ...runInput, arms: ['fixture-alpha', 'agent-default'] }).runId;
  const state = await studio.executeRun(id);
  expect(state.hasVerdict).toBe(true);
  const dir = studio.store.runDir(id);
  fs.rmSync(path.join(dir, 'workflows'), { recursive: true });
  studio.workflows.delete('fixture-alpha');
  delete state.workflowPins;
  studio.store.saveState(state);
  const calls = fake.calls.length;
  const selected = () => selectReports(root, { runs: [id] });
  const before = selected()[0];
  expect(aggregate(selected()).standings).toHaveLength(2);
  await pruneRun(studio, id, false);
  const file = at('evidence.tar.gz');
  exportBundle(root, id, file);
  expect((await verifyBundle(file)).valid).toBe(true);
  const report = await studio.grade(id, { preserveHandoffQa: true });
  expect(report.audit.status).toBe('PASS');
  expect(fake.calls).toHaveLength(calls);
  expect(report.arms['fixture-alpha'].delivery.firstTryPassed).toBe(2);
  expect(report.provenance.workflows.find(w => w.id === 'fixture-alpha')).toMatchObject({
    sha256: before.provenance.workflows.find(w => w.id === 'fixture-alpha')!.sha256, snapshotMissing: true,
  });
  expect(report.provenance.deviations).toContain('workflow_snapshot_missing:fixture-alpha');
  expect(report.provenance.trust).toBe('custom_or_modified');
  const updated = at('updated.tar.gz');
  exportBundle(root, id, updated);
  expect((await verifyBundle(updated)).valid).toBe(true);
  expect(report.arms['fixture-alpha'].handoffQa).toEqual(before.arms['fixture-alpha'].handoffQa);
  expect(aggregate(selected()).standings).toHaveLength(2);
  expect(() => studio.createRun({ ...runInput, arms: ['fixture-alpha'] })).toThrow(/missing workflow package/);
});

it('interrupts offline provisioning before the second command and removes its home', async () => {
  const file = bindFixture(root);
  fs.writeFileSync(file, '#!/bin/sh\ntest "$1" = --version && exit 0\nif [ "$1" = init ]; then touch started; sleep 2; touch late; else touch second; fi\n');
  const controller = new AbortController();
  const ctx = { studioRoot: root, repoDir: at('arm/repo'), armDir: at('arm'), runDir: root, abortSignal: controller.signal };
  fs.mkdirSync(ctx.repoDir, { recursive: true });
  const adapter = cli();
  expect((await checkAdapterReadiness(root, adapter)).ready).toBe(true);
  const pending = adapter.provision(ctx);
  await vi.waitFor(() => expect(fs.existsSync(at('arm/repo/started'))).toBe(true));
  controller.abort();
  await expect.soft(pending).rejects.toThrow();
  expect(fs.readdirSync(ctx.repoDir).sort()).toEqual(['.guides', 'started']);
  expect(fs.readdirSync(ctx.armDir)).toEqual(['repo']);
});

it('P2 review honors foreground tool use across run and grading owners', async () => {
  makeTrack(root);
  installFixtures(root, ['fixture-cli']);
  const studio = new ScriptedCodex().studio(root);
  await studio.checkLaunchTools({ ...runInput, arms: ['fixture-cli'] });
  const state = studio.createRun({ ...runInput, arms: ['fixture-cli'] });
  const observer = new BenchOrchestrator(root);
  for (const lock of ['.run.lock', '.grading.lock']) {
    const file = path.join(studio.store.runDir(state.runId), lock);
    write(file, String(process.pid));
    expect.soft(observer.isToolInUse('setup-demo'), lock).toBe(true);
    expect(observer.isToolInUse('other')).toBe(false);
    fs.unlinkSync(file);
  }
  expect(observer.isToolInUse('setup-demo')).toBe(false);
});

it('P2 review owns replay provisioning and registers its host process group', async () => {
  const { replayTask } = await import('../src/engine/replay.js');
  makeTrack(root);
  installFixtures(root, ['fixture-cli']);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const { runId } = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  fs.writeFileSync(at('tool-input/setup-demo'), '#!/bin/sh\ntest "$1" != init || { touch provisioning; sleep 1; }\n');
  write(path.join(root, '.codex/auth.json'), '{}\n');
  const replay = replayTask(studio, runId, { arm: 'agent-default', task: 'task-01', workflow: 'fixture-cli' }, { turnRunner: fake.run });
  const dir = at('debug-replays', fs.readdirSync(at('debug-replays'))[0]);
  await vi.waitFor(() => expect(fs.existsSync(path.join(dir, 'arms/fixture-cli/repo/provisioning'))).toBe(true), { timeout: 5000 });
  const files = fs.readdirSync(dir);
  const active = files.some(name => /^\.managed-\d+\.json$/.test(name));
  const result = await replay;
  expect(result.valid).toBe(true);
  expect.soft(files).toEqual(expect.arrayContaining(['state.json', '.run.lock']));
  expect(active).toBe(true);
  expect(fs.readdirSync(dir).some(name => /^\.managed-|^\.run\.lock$/.test(name))).toBe(false);
}, 60000);

it('ignores stale catalog defaults when CLI mounts are explicit', async () => {
  const { spawnSync } = await import('node:child_process');
  const base = at('fresh');
  makeTrack(base);
  vi.stubEnv('DAYTWOBENCH_CATALOG_DIR', at('missing'));
  for (const args of [['--default-catalog-dir', base], ['--tracks-dir', at('fresh', 'tracks')]]) {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'workflows', '--data-dir', root, ...args], { encoding: 'utf8' });
    expect.soft(result.status, result.stderr).toBe(0);
  }
  const { launchDetached } = await import('../src/core/process.js');
  for (const selected of [base, undefined]) {
    const file = selected ? 'selected.json' : 'standalone.json';
    const child = launchDetached(root, ['-e', "require('node:fs').writeFileSync(process.argv[1], " +
      "JSON.stringify({ base: process.env.DAYTWOBENCH_CATALOG_DIR }))", file], undefined, { base: selected });
    try {
      await vi.waitFor(() => expect(child.alive()).toBe(false), { timeout: 5000 });
      expect.soft(JSON.parse(fs.readFileSync(at(file), 'utf8')).base).toBe(selected);
    } finally { await child.terminate(); }
  }
});

it('validates workflow receipts against resolved provenance pins when state.workflowPins is omitted', async () => {
  makeTrack(root, 1);
  installFixtures(root, ['fixture-alpha']);
  const fake = new ScriptedCodex();
  const studio = fake.studio(root);
  const id = studio.createRun({ ...runInput, arms: ['fixture-alpha'] }).runId;
  const state = await studio.executeRun(id);
  expect(state.hasVerdict).toBe(true);
  delete state.workflowPins;
  for (const step of [state.arms['fixture-alpha'].onboarding, ...state.arms['fixture-alpha'].tasks]) {
    step.binIntegrityBefore = step.binIntegrityBefore.filter(r => r.target !== 'workflow/fixture-alpha');
    step.binIntegrityAfter = step.binIntegrityAfter.filter(r => r.target !== 'workflow/fixture-alpha');
  }
  studio.store.saveState(state);
  const report = await studio.grade(id, { preserveHandoffQa: true });
  expect(report.audit.checks.find(c => c.id === 3)?.status).toBe('FAIL');
  const file = at('missing-receipt.tar.gz');
  exportBundle(root, id, file);
  expect((await verifyBundle(file)).valid).toBe(true);
});
