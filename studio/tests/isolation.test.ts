import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunStore, appendJsonl, writeJsonAtomic } from '../src/core/store.js';
import { runOffline, runTrackOffline } from '../src/core/offline.js';
import { configuredPython, executable, hostFindings } from '../src/core/host-requirements.js';
import { graderWorker } from '../src/grader/worker.js';
import { loadExamManifest, runExamGate } from '../src/gate/exam-gate.js';

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-private-')));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Core track interpreter selection', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('passes just the selected interpreter to track checks and leaves general offline tools isolated', async () => {
    const selected = executable('python3');
    expect(selected).toBeDefined();
    vi.stubEnv('DAYTWOBENCH_PYTHON', selected);
    vi.stubEnv('DAYTWOBENCH_PRIVATE', 'unrelated');
    const check = { cmd: process.execPath, args: ['-e',
      'console.log(JSON.stringify([process.env.DAYTWOBENCH_PYTHON,process.env.DAYTWOBENCH_PRIVATE]))'],
      cwd: root, timeoutMs: 4000 };
    expect(JSON.parse((await runTrackOffline(check)).stdout)).toEqual([selected, null]);
    expect(JSON.parse((await runOffline(check)).stdout)).toEqual([null, null]);
    vi.stubEnv('DAYTWOBENCH_PYTHON', 'python3');
    expect(path.isAbsolute(configuredPython()!)).toBe(true);
  });

  it.each(['', '/bin/sh', '../python3', 'python3 -c code', '/missing/sensitive/python3', '/bad\npath/python3'])(
    'rejects an invalid interpreter without echoing its path or arguments (%#)', value => {
      vi.stubEnv('DAYTWOBENCH_PYTHON', value);
      expect(configuredPython).toThrow(/^DAYTWOBENCH_PYTHON must name an executable Python interpreter without arguments\.$/);
      expect(hostFindings({ minPythonMinor: '3.9' })).toEqual([{ code: 'python_version', detail: '3.9' }]);
    });
});

describe('evidence confinement', () => {
  it('refuses linked roots, ancestors, state, event logs and oracle logs without modifying their targets', () => {
    const run = path.join(root, 'runs', 'one');
    const outside = path.join(root, 'external');
    fs.mkdirSync(outside);
    const file = path.join(outside, 'x.jsonl');
    fs.writeFileSync(file, '[]');
    const alias = path.join(root, 'alias');
    fs.symlinkSync(outside, alias);
    expect(() => new RunStore(path.join(alias, 'runs'))).toThrow();
    const store = new RunStore(path.dirname(run));
    fs.mkdirSync(run);
    fs.symlinkSync(file, store.eventsPath('one'));
    expect(() => store.readEvents('one')).toThrow();
    expect(() => appendJsonl(store.eventsPath('one'), {})).toThrow();
    fs.symlinkSync(outside, path.join(run, 'arms'));
    expect(() => store.readOracleExchanges('one')).toThrow();
    expect(() => writeJsonAtomic(path.join(run, 'arms', 'x.jsonl'), {})).toThrow();
    fs.linkSync(file, store.statePath('one'));
    expect(store.loadState('one')).toBeNull();
    expect(() => writeJsonAtomic(store.statePath('one'), {})).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('[]');
    expect(fs.readdirSync(outside)).toEqual(['x.jsonl']);
  });

  it('provides disposable offline checks with a protected Git directory and no access to sibling files or credentials', async () => {
    const work = path.join(root, 'work');
    fs.mkdirSync(path.join(work, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, 'outside'), 'forbidden');
    const check = await runOffline({
      cmd: process.execPath, args: ['-e', `
        const fs = require('node:fs');
        const assert = require('node:assert/strict');
        assert.throws(() => fs.readFileSync('../outside'));
        assert.throws(() => fs.writeFileSync('../outside', 'bad'));
        assert.throws(() => fs.writeFileSync('.git/config', 'bad'));
        assert.equal(process.env.SECRET_TEST_KEY, undefined);
        fs.writeFileSync('inside', 'ok');
        console.log('checked');
      `], cwd: work, write: [work], timeoutMs: 5000,
    });
    expect(check.exitCode, check.stderr).toBe(0);
    expect(check.stdout).toContain('checked');
    expect(fs.readFileSync(path.join(work, 'inside'), 'utf8')).toBe('ok');
    expect(fs.readFileSync(path.join(root, 'outside'), 'utf8')).toBe('forbidden');
  });

  it('runs gate self-tests offline without permission to edit the track or read neighboring data', async () => {
    const dir = path.join(root, 'course');
    fs.cpSync(path.resolve('tracks/mini-oracle-ts'), dir, { recursive: true });
    const script = path.join(dir, 'graders', 'cleanup.selftest.mjs');
    fs.writeFileSync(path.join(root, 'outside'), 'untouched');
    const check = `
      import { runCleanupCheck } from './cleanup.mjs';
      import assert from 'node:assert/strict';
      assert.equal((await runCleanupCheck({ repoDir: 'seed', phase: 'seed' })).passed, true);
    `;
    fs.writeFileSync(script, check + `
      import fs from 'node:fs';
      import os from 'node:os';
      assert.throws(() => fs.writeFileSync('exam.json', 'overwritten'));
      assert.throws(() => fs.readFileSync('../outside'));
      fs.writeFileSync(os.tmpdir() + '/ok', 'ok');
      console.log('self-test isolated');
    `);
    const report = await runExamGate(dir, { skipLlmGate: true });
    expect(report.checks.find(c => c.id === 'cleanup-selftest')).toMatchObject({ status: 'PASS', details: 'self-test isolated' });
    fs.writeFileSync(script, check + "import fs from 'node:fs'; fs.writeFileSync('../outside', 'corrupted');");
    const blocked = await runExamGate(dir, { skipLlmGate: true });
    expect(blocked.status).toBe('BLOCKED');
    expect(fs.readFileSync(path.join(root, 'outside'), 'utf8')).toBe('untouched');
  });

  it('executes hidden assertions, injected faults and cleanup in supervised offline processes', async () => {
    const track = path.resolve('tracks/mini-oracle-ts');
    const manifest = loadExamManifest(track);
    const grader = graderWorker(track, manifest);
    const workRoot = path.join(root, 'work');
    const repoDir = path.join(workRoot, 'repo');
    fs.cpSync(path.join(track, manifest.seedDir), repoDir, { recursive: true });
    const results = await grader.runTaskAssertions({ repoDir, taskId: 'task-01' });
    expect(results.length).toBeGreaterThan(0);
    const inject = (testCommand: string) => grader.runFaultInjection({ repoDir, workRoot, testCommand });
    const faults = await inject(manifest.testCommand);
    expect(faults).toHaveLength(3);
    for (const fault of faults) expect(fault).toMatchObject({ caught: true, status: 'caught' });
    const file = path.join(repoDir, 'src', 'store.mjs');
    fs.writeFileSync(file, '// export const MAX_BATCH_SIZE = 50;\n');
    expect((await inject('exit 0')).map(fault => fault.status)).toEqual(['unmatched', 'missed', 'missed']);
    for (const fault of await inject('node --eval "invalid syntax"')) {
      expect(fault.caught).toBe(false);
      expect(fault.status).toBe(fault.id === 'F1-batch-limit' ? 'unmatched' : 'error');
    }
    expect(fs.readdirSync(workRoot)).toEqual(['repo']);
    expect(await grader.runCleanupCheck({ repoDir })).toMatchObject({ passed: false, findings: expect.any(Array) });
  });
});

describe('web source controls', () => {
  it('uses the project-owned Select and never a native dropdown', () => {
    const root = path.resolve('web/src');
    const files = fs.readdirSync(root, { recursive: true, withFileTypes: true });
    const hits = files.filter(f => f.isFile() && /<select\b/.test(fs.readFileSync(path.join(f.parentPath, f.name), 'utf8')));
    expect(hits.map(f => f.name)).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'components/shared.tsx'), 'utf8')).toContain('@/components/ui/select');
  });
});

it('uses audited trust for both single-run badges without rewriting the input', async () => {
  for (const file of ['pages/Evidence', 'components/ProofPanel']) {
    const source = fs.readFileSync('web/src/' + file + '.tsx', 'utf8');
    expect(source).toContain('<TrustBadge level={reportTrust(report)}');
  }
  const { reportTrust } = await import('../src/core/provenance-model.js');
  const provenance = Object.freeze({ trust: 'official_unmodified' as const });
  expect(reportTrust({ provenance, audit: { status: 'FAIL' } })).toBe('custom_or_modified');
  expect(reportTrust({ provenance, audit: { status: 'PASS' } })).toBe(provenance.trust);
});

it('binds live confirmations to the original run, arm and operation', async () => {
  const live = fs.readFileSync('web/src/pages/Live.tsx', 'utf8');
  expect(live).not.toContain("act(data?.canCancel ? 'cancel' : 'retry')");
  expect(live).not.toContain("act(canRetry ? 'retry' : 'cancel'");
  const { sameAction } = await import('../src/core/run-progress.js');
  for (const armId of [undefined, 'agent-default']) {
    const opened = { runId: 'r1', armId, action: 'cancel' as const };
    expect(sameAction(opened, { ...opened })).toBe(true);
    expect(sameAction(opened, { ...opened, action: 'retry' })).toBe(false);
    expect(sameAction(opened, { ...opened, runId: 'r2' })).toBe(false);
    expect(sameAction(opened, { ...opened, armId: 'other' })).toBe(false);
    expect(sameAction(opened, undefined)).toBe(false);
  }
});

it('terminates a timed out offline probe together with its descendants', async () => {
  const { runOfflineProbe } = await import('../src/core/offline.js');
  const { livePid } = await import('../src/core/ownership-lock.js');
  let pid = 0;
  const remove = fs.rmSync;
  vi.spyOn(fs, 'rmSync').mockImplementation((dir, options) => {
    const record = path.join(String(dir), 'child.pid');
    if (fs.existsSync(record)) pid = Number(fs.readFileSync(record, 'utf8'));
    remove(dir, options);
  });
  const begin = performance.now();
  const failure = await runOfflineProbe({ file: '/bin/sh', args: ['-c', 'sleep 4 & echo $! > child.pid; wait'],
    timeoutMs: 180, env: {}, binDirs: [], read: [] });
  expect(failure).toBe('timed_out');
  expect(pid).toBeGreaterThan(1);
  await vi.waitFor(() => expect(livePid(pid)).toBe(false), { timeout: 700 });
  expect(performance.now() - begin).toBeLessThan(1500);
});
