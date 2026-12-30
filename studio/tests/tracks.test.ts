import { emptyUsage } from '../src/core/types.js';
import { hashDir } from '../src/core/hash.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { resolveTrackDir, resolveTracksRoot } from '../src/core/tracks.js';
import { loadExamManifest, runExamGate } from '../src/gate/exam-gate.js';

// Exercise CLI routing without creating run storage, invoking Codex or binding a socket.
const mocks = vi.hoisted(() => ({
  catalog: vi.fn(),
  home: vi.fn(),
  turn: vi.fn(),
  listen: vi.fn(),
  once: vi.fn(),
  grade: vi.fn(),
  createRun: vi.fn(),
  executeRun: vi.fn(),
}));
vi.mock('../src/engine/orchestrator.js', () => ({
  BenchOrchestrator: class {
    tracksRoot: string;
    workflows = { external: undefined as string | undefined };
    constructor(studioRoot: string, dir?: string) {
      this.tracksRoot = resolveTracksRoot(studioRoot, dir);
      mocks.catalog(this.tracksRoot);
    }
    listTracks = () => [];
    store = {
      loadState: (runId: string) => ({ runId, ...identity }),
      runDir: (runId: string) => path.join(tmp, 'runs', runId),
    };
    checkLaunchTools = async () => { };
    createRun = mocks.createRun;
    executeRun = mocks.executeRun;
  },
}));
vi.mock('../src/core/codex-home.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/codex-home.js')>(),
  createIsolatedCodexHome: mocks.home,
}));
vi.mock('../src/core/codex-runner.js', () => ({ runCodexTurn: mocks.turn }));
vi.mock('../src/server/index.js', () => ({
  createStudioServer: () => ({ server: { listen: mocks.listen, once: mocks.once } }),
}));
vi.mock('../src/grader/runner.js', () => ({ gradeRun: mocks.grade }));
vi.mock('../src/core/ownership-lock.js', () => ({ locked: (_lock: string, fn: () => unknown) => fn() }));
vi.mock('../src/engine/detached.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/engine/detached.js')>(),
  openRunChannel: async () => async () => { },
}));

let tmp: string;
let root: string;
let dir: string;
const manifest = {
  schemaVersion: 1, trackId: 'sample', trackVersion: '0.1.0', title: 'Sample', kind: 'greenfield', language: 'js',
  verifyCommands: ['echo ok'], testCommand: 'echo ok',
  tasks: [{ id: 'task-01', order: 1, title: 'First', file: 'tasks/one.md' }],
  graders: { assertionsScript: 'check.mjs', faultsScript: 'faults.mjs', handoffQaFile: 'qa.json' },
};

const identity = { trackId: manifest.trackId, trackVersion: manifest.trackVersion, trackDigest: 'f'.repeat(64) };

function writeManifest(overrides: Record<string, unknown> = {}) {
  fs.writeFileSync(path.join(dir, 'exam.json'), JSON.stringify({ ...manifest, ...overrides }));
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-tracks-'));
  root = path.join(tmp, 'external tracks');
  dir = path.join(root, 'sample');
  fs.mkdirSync(path.join(dir, 'seed'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tasks'));
  for (const file of ['tasks/one.md', 'owner-adr.md', 'check.mjs', 'faults.mjs']) {
    fs.writeFileSync(path.join(dir, file), file === 'tasks/one.md' ? 'Complete the task.' : '');
  }
  fs.writeFileSync(path.join(dir, 'qa.json'), JSON.stringify([
    { id: 'Q1', question: 'What?', semanticFacts: ['fact'], requireCitations: true },
  ]));
  writeManifest();
  vi.stubEnv('DAYTWOBENCH_TRACKS_DIR', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('track catalog', () => {
  it('reports versioned task counts, missing assets, duplicate IDs and leak counts without parsing English', async () => {
    const gate = () => runExamGate(dir, { staticOnly: true, skipLlmGate: true });
    const first = await gate();
    expect(first.checks).toContainEqual(expect.objectContaining({
      id: 'schema', nameCode: 'api.schema', code: 'gateTasks', params: { trackLabel: 'sample@0.1.0', count: 1 },
    }));
    writeManifest({ tasks: [...manifest.tasks, { ...manifest.tasks[0], order: 2 }] });
    expect((await gate()).checks[0]).toMatchObject({ code: 'duplicateTask', params: { id: 'task-01' } });
    writeManifest({ blindLeakTokens: ['hidden-answer'] });
    fs.writeFileSync(path.join(dir, 'tasks/one.md'), 'hidden-answer');
    fs.unlinkSync(path.join(dir, 'check.mjs'));
    const report = await gate();
    expect(report.checks).toContainEqual(expect.objectContaining({ code: 'missingFiles', params: { files: 'check.mjs' } }));
    expect(report.checks).toContainEqual(expect.objectContaining({ code: 'leakHits', params: { count: 1 } }));
    expect(report.findings).toContainEqual(expect.objectContaining({
      code: 'requiredFile', fixCode: 'createFile', params: { file: 'check.mjs' },
    }));
    expect(JSON.stringify(report)).not.toContain('hidden-answer');
  });

  it.each([undefined, null, 1, '', 'v1.2.3', '1.2', '1.2.3.4', ' 1.2.3', '1.2.3\n', '1.2.3+build',
    '0.1.0-rc.1+build.5', '01.2.3', '1.02.3', '1.2.03', '1.2.3-01', '1.2.3-rc.01', '1.2.3-',
    '1.2.3-rc..1', '1.2.3-alpha_', '1.2.3-测试'])('blocks a missing or invalid track version %j', async trackVersion => {
    writeManifest({ trackVersion });
    expect(() => loadExamManifest(dir)).toThrow(/trackVersion/);
    const gate = await runExamGate(dir, { staticOnly: true });
    expect(gate).toMatchObject({ status: 'BLOCKED', manifestSha256: 'INVALID', checks: [{ id: 'schema', status: 'FAIL' }] });
    expect(gate.trackDigest).toBeUndefined();
    expect(gate.findings[0].message).toContain('trackVersion');
  });

  it.each(['0.0.0', '0.1.0-rc.1', '12.34.56-alpha.beta.0', '1.0.0-01a.0-A', '1.2.3--', '12345678901234567890.4.5'])(
    'preserves the exact SemVer %s and binds it to the canonical package bytes', async trackVersion => {
      const before = hashDir(dir);
      writeManifest({ trackVersion });
      const digest = hashDir(dir);
      expect(digest).not.toBe(before);
      expect(loadExamManifest(dir).trackVersion).toBe(trackVersion);
      expect(await runExamGate(dir, { staticOnly: true })).toMatchObject({
        status: 'PASS', trackId: 'sample', trackVersion, trackDigest: digest, manifestSha256: digest,
      });
      writeManifest();
      expect(hashDir(dir)).toBe(before);
    },
  );

  it('prefers flag and environment mounts, then sibling tracks, then the standalone catalog', () => {
    const studio = path.join(tmp, 'studio');
    expect(resolveTracksRoot(studio)).toBe(path.join(studio, 'tracks'));
    fs.mkdirSync(path.join(studio, 'tracks'), { recursive: true });
    expect(resolveTracksRoot(studio)).toBe(path.join(studio, 'tracks'));
    fs.mkdirSync(path.join(tmp, 'tracks'));
    expect(resolveTracksRoot(studio)).toBe(path.join(tmp, 'tracks'));
    vi.stubEnv('DAYTWOBENCH_TRACKS_DIR', tmp);
    expect(resolveTracksRoot(studio)).toBe(tmp);
    expect(resolveTracksRoot(studio, path.relative(process.cwd(), root))).toBe(root);
    expect(resolveTrackDir(root, 'sample')).toBe(dir);
  });

  it('refuses a linked sibling catalog instead of following it or falling back', () => {
    fs.symlinkSync(root, path.join(tmp, 'tracks'));
    expect(() => resolveTracksRoot(path.join(tmp, 'studio'))).toThrow(/Unsafe tracks directory.*DAYTWOBENCH_TRACKS_DIR/);
  });

  it('does not follow a linked standalone fallback catalog', () => {
    const standalone = path.join(tmp, 'standalone');
    fs.mkdirSync(standalone);
    fs.symlinkSync(root, path.join(standalone, 'tracks'));
    expect(() => resolveTracksRoot(standalone)).toThrow(/Unsafe tracks directory.*DAYTWOBENCH_TRACKS_DIR/);
  });

  it('rechecks the mount after discovery before reading or gating a track', async () => {
    const location = resolveTracksRoot(tmp, root);
    const chosen = resolveTrackDir(location, 'sample');
    const moved = path.join(tmp, 'other-catalog');
    fs.renameSync(root, moved);
    fs.symlinkSync(moved, root);
    expect(() => resolveTrackDir(location, 'sample')).toThrow(/symlink/i);
    expect(() => loadExamManifest(chosen)).toThrow(/symlink/i);
    expect((await runExamGate(chosen, { skipLlmGate: true })).status).toBe('BLOCKED');
    expect(mocks.turn).not.toHaveBeenCalled();
  });

  it('fails closed for missing roots and non-directories', () => {
    vi.stubEnv('DAYTWOBENCH_TRACKS_DIR', path.join(tmp, 'absent'));
    expect(() => resolveTracksRoot(tmp)).toThrow(/tracks directory/i);
    expect(() => resolveTracksRoot(tmp, path.join(dir, 'exam.json'))).toThrow(/tracks directory/i);
    expect(() => resolveTracksRoot(tmp, '')).toThrow(/tracks directory/i);
    expect(() => resolveTrackDir(root, 'absent')).toThrow(/not found/i);
  });

  it('rejects a linked mount and identifies the catalog option without exposing the path', () => {
    const linked = path.join(tmp, 'link');
    fs.symlinkSync(root, linked);
    expect(() => resolveTracksRoot(tmp, linked)).toThrow(/^Unsafe tracks directory\..*--tracks-dir/);
    expect(() => resolveTracksRoot(tmp, path.join(linked, 'sample'))).toThrow(/^Unsafe tracks directory\./);
  });

  it.each(['', '.', '..', '../sample', 'a/b', 'a\\b', '/sample', 'a b', '-bad', 'a%2fb', 'a\n'])(
    'rejects invalid directory and manifest IDs %j', (trackId) => {
      expect(() => resolveTrackDir(root, trackId)).toThrow(/invalid track/i);
      writeManifest({ trackId });
      expect(() => loadExamManifest(dir)).toThrow();
    },
  );

  it('allows independent fixture names but checks the catalog ID before gating', async () => {
    writeManifest({ trackId: 'Fixture_2' });
    expect(loadExamManifest(dir).trackId).toBe('Fixture_2');
    expect((await runExamGate(dir, { skipLlmGate: true })).status).toBe('PASS');
    const report = await runExamGate(dir, { skipLlmGate: true, expectedTrackId: 'sample' });
    expect(report.status).toBe('BLOCKED');
    expect(report.findings[0].message).toMatch(/does not match/);
  });

  it('rejects duplicate task IDs even with distinct order values', () => {
    writeManifest({ tasks: [...manifest.tasks, { ...manifest.tasks[0], order: 2 }] });
    expect(() => loadExamManifest(dir)).toThrow(/duplicate task/i);
  });

  it('checks ignored directory entries themselves before excluding their contents', async () => {
    const ignored = path.join(dir, 'node_modules');
    fs.mkdirSync(ignored);
    const before = await runExamGate(dir, { staticOnly: true });
    expect(before.status).toBe('PASS');
    fs.writeFileSync(path.join(ignored, 'untracked'), 'local build');
    expect((await runExamGate(dir, { staticOnly: true })).manifestSha256).toBe(before.manifestSha256);
    fs.renameSync(ignored, path.join(tmp, 'redirected'));
    fs.symlinkSync(path.join(tmp, 'redirected'), ignored);
    const result = await runExamGate(dir, { staticOnly: true });
    expect(result.status).toBe('BLOCKED');
    expect(result.findings.some(f => f.category === 'integrity' && /symlink/i.test(f.message))).toBe(true);
  });

  it('refuses non-UTF-8 directory entries instead of hashing a different file with a replacement character', async () => {
    // Some file systems reject malformed byte sequences at creation time.
    // Emulate the directory listing at the OS boundary without depending on that behavior.
    fs.writeFileSync(path.join(dir, '\ufffd'), 'other bytes');
    const list = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation(new Proxy(list, {
      apply(target, receiver, args) {
        const entries = Reflect.apply(target, receiver, args);
        if (args[0] === dir) {
          if (args[1]?.encoding === 'buffer') entries.push(Buffer.from([0xff]));
          else if (args[1]?.withFileTypes) entries.push(entries.find((entry: fs.Dirent) => entry.name === '\ufffd'));
          else entries.push('\ufffd');
        }
        return entries;
      },
    }));
    const result = await runExamGate(dir, { staticOnly: true });
    expect(result.status).toBe('BLOCKED');
    expect(result.findings.some(f => f.category === 'integrity')).toBe(true);
  });

  it('requires a directory for the seed and regular files for scripts', () => {
    writeManifest({ seedDir: 'check.mjs' });
    expect(() => loadExamManifest(dir)).toThrow(/expected a directory/i);
    writeManifest({ graders: { ...manifest.graders, cleanupScript: 'tasks' } });
    expect(() => loadExamManifest(dir)).toThrow(/regular file/i);
  });

  it.skipIf(path.sep !== '/')('rejects filenames that could become traversal paths during hashing', async () => {
    fs.writeFileSync(path.join(dir, '..\\outside'), '');
    const report = await runExamGate(dir, { skipLlmGate: true });
    expect(report.status).toBe('BLOCKED');
    expect(report.findings[0].message).toMatch(/backslash/i);
  });

  it.each(['title', 'task-01.title', 'verifyCommands', 'testCommand'])('blocks manifest leaks in %s', async field => {
    const token = 'HIDDEN_SOLUTION';
    const update = field === 'task-01.title' ? { tasks: [{ ...manifest.tasks[0], title: token }] } :
      { [field]: field === 'verifyCommands' ? ['echo ok # ' + token] : token };
    writeManifest({ ...update, blindLeakTokens: [token] });
    const gate = await runExamGate(dir, { staticOnly: true });
    expect(gate.status).toBe('BLOCKED');
    expect(gate.findings).toContainEqual(expect.objectContaining({ category: 'blind-leak', location: 'exam.json#' + field }));
    expect(JSON.stringify(gate)).not.toContain(token);
  });

  it('requires literal protected files in the seed but permits unmatched wildcards', async () => {
    fs.writeFileSync(path.join(dir, 'seed/paid.js'), 'ok');
    writeManifest({ protectedPaths: ['paid.js', 'fixtures/**', 'optional?.js'] });
    expect((await runExamGate(dir, { staticOnly: true })).status).toBe('PASS');
    writeManifest({ protectedPaths: ['paud.js'] });
    const gate = await runExamGate(dir, { staticOnly: true });
    expect(gate.status).toBe('BLOCKED');
    expect(gate.findings).toContainEqual(expect.objectContaining({ category: 'missing-file', location: 'seed/paud.js' }));
    expect(() => loadExamManifest(dir)).toThrow(/paud.js/);
  });

  it('checks both declared knowledge paths and scans the active brief without revealing the token', async () => {
    const ownerKnowledgeFile = 'brief.md';
    const token = 'UNPUBLISHED_CHECK';
    fs.writeFileSync(path.join(dir, ownerKnowledgeFile), token);
    writeManifest({ ownerKnowledgeFile, blindLeakTokens: [token] });
    expect(loadExamManifest(dir)).not.toHaveProperty('ownerAdrFile');
    const gate = await runExamGate(dir, { staticOnly: true });
    expect(gate.status).toBe('BLOCKED');
    expect(gate.findings).toContainEqual(expect.objectContaining({ category: 'blind-leak', location: ownerKnowledgeFile }));
    expect(JSON.stringify(gate)).not.toContain(token);
    writeManifest({ ownerKnowledgeFile, ownerAdrFile: 'missing.md' });
    expect(() => loadExamManifest(dir)).toThrow(/missing.md/);
    writeManifest({ ownerKnowledgeFile, ownerAdrFile: '../other.md' });
    expect(() => loadExamManifest(dir)).toThrow(/Unsafe track path/);
    fs.unlinkSync(path.join(dir, 'owner-adr.md'));
    writeManifest({ graders: {} });
    expect((await runExamGate(dir, { staticOnly: true })).status).toBe('PASS');
  });

  it('rejects unsupported manifest fields and preserves an editor schema URL', () => {
    writeManifest({ $schema: 'exam.schema.json' });
    expect(loadExamManifest(dir).$schema).toBe('exam.schema.json');
    for (const patch of [{ $schema: '' }, { extra: true }, { graders: { ...manifest.graders, extra: true } },
      { tasks: [{ ...manifest.tasks[0], adrRefs: [''] }] }, { displayName: 'x'.repeat(257) }]) {
      writeManifest(patch);
      expect(() => loadExamManifest(dir)).toThrow();
    }
  });

  it('preserves missing-file and task-order findings for ordinary malformed packs', async () => {
    writeManifest({ tasks: [{ ...manifest.tasks[0], order: 3 }], ownerAdrFile: 'missing.md' });
    const report = await runExamGate(dir, { skipLlmGate: true });
    expect(report.findings.map((f) => f.category)).toEqual(expect.arrayContaining(['missing-file', 'task-order']));
  });

  it.each([
    { ownerAdrFile: '../outside' },
    { seedDir: '/absolute' },
    { seedDir: '.' },
    { tasks: [{ ...manifest.tasks[0], file: 'tasks/../owner-adr.md' }] },
    { graders: { ...manifest.graders, assertionsScript: 'C:/outside' } },
    { graders: { ...manifest.graders, faultsScript: '..\\outside' } },
    { graders: { ...manifest.graders, handoffQaFile: 'missing/../../outside' } },
    { graders: { ...manifest.graders, cleanupScript: '' } },
    { graders: { ...manifest.graders, cleanupScript: 'check.mjs', cleanupSelfTestScript: '../outside' } },
  ])('rejects unsafe references with and without the gate %j', async (overrides) => {
    writeManifest(overrides);
    expect(() => loadExamManifest(dir)).toThrow(/unsafe track path/i);
    expect((await runExamGate(dir, { skipLlmGate: true })).status).toBe('BLOCKED');
  });

  it.each(['.', 'exam.json', 'tasks', 'tasks/one.md', 'seed', 'seed/link', 'qa.json'])(
    'rejects symlinks at %s before reading or running the pack', async (file) => {
      const link = path.join(dir, file);
      const target = path.join(tmp, 'outside');
      if (fs.existsSync(link)) fs.renameSync(link, target);
      fs.symlinkSync(target, link);
      if (file === '.') expect(() => resolveTrackDir(root, 'sample')).toThrow(/symlink/i);
      expect(() => loadExamManifest(dir)).toThrow(/symlink/i);
      expect((await runExamGate(dir, { skipLlmGate: true })).status).toBe('BLOCKED');
    },
  );
});

describe('DayTwoBench Studio CLI', () => {
  beforeEach(() => {
    const run = { runId: 'sample-run', ...identity };
    mocks.createRun.mockReturnValue(run);
    mocks.executeRun.mockResolvedValue({ ...run, status: 'completed' });
    mocks.grade.mockResolvedValue({ ...run, audit: { status: 'PASS' }, arms: {},
      provenance: { track: { id: run.trackId, trackVersion: run.trackVersion, sha256: run.trackDigest } } });
    vi.spyOn(console, 'log').mockImplementation(() => { });
    vi.stubEnv('DAYTWOBENCH_TRACKS_DIR', path.join(tmp, 'absent'));
  });

  it('forwards the selected root for all commands and defaults to loopback on 4179', async () => {
    for (const args of [['tracks'], ['gate', 'sample', '--skip-llm-gate'], ['run', 'sample', '--skip-gate'], ['grade', 'sample-run'], ['ui']]) {
      await main([...args, '--tracks-dir', root]);
    }
    expect(mocks.catalog.mock.calls).toEqual(Array(5).fill([root]));
    expect(console.log).toHaveBeenCalledWith(JSON.stringify({ runId: 'sample-run', ...identity, audit: 'PASS', arms: [] }, null, 2));
    expect(mocks.home).not.toHaveBeenCalled();
    expect(mocks.createRun).toHaveBeenCalledWith(expect.objectContaining({ trackId: 'sample', skipGate: true }));
    expect(mocks.grade).toHaveBeenCalledWith(expect.objectContaining({ tracksRoot: root }));
    expect(mocks.listen).toHaveBeenCalledWith(4179, '127.0.0.1', expect.any(Function));
  });

  it('passes preservation, optional metrics and independent loop controls to the grade and run commands', async () => {
    await main(['grade', 'sample-run', '--tracks-dir', root, '--preserve-handoff-qa', '--disable-metrics', 'filesRead,linkedTodos']);
    expect(mocks.grade).toHaveBeenCalledWith(expect.objectContaining({
      preserveHandoffQa: true, disabledMetrics: ['filesRead', 'linkedTodos'],
    }));
    await main(['run', 'sample', '--tracks-dir', root, '--profile', 'busy-founder', '--oracle', 'off', '--sandbox', 'docker',
      '--timeout', '0', '--max-outer-turns', '0', '--idle-stall-minutes', '8']);
    expect(mocks.createRun).toHaveBeenCalledWith(expect.objectContaining({
      profileId: 'busy-founder', oracleEnabled: false, isolationMode: 'docker',
      taskTimeoutSec: 0, maxOuterTurns: 0, idleStallMinutes: 8,
    }));
    await expect(main(['run', 'sample', '--oracle='])).rejects.toThrow(/--oracle/);
    await expect(main(['grade', 'sample-run', '--preserve-handoff-qa=oops'])).rejects.toThrow(/without a value/);
  });

  it('passes typed agent parameters and supplemental test switches without echoing malformed input', async () => {
    await main(['run', 'sample', '--tracks-dir', root, '--arms', 'review_log', '--model', 'my-model',
      '--model-params', '{"temperature":0.25,"cache":true}', '--judge-model', 'judge', '--rework', 'off', '--max-rework-rounds', '1']);
    expect(mocks.createRun).toHaveBeenCalledWith(expect.objectContaining({ arms: ['review_log'],
      model: 'my-model', judgeModel: 'judge', modelParams: { temperature: 0.25, cache: true },
      reworkEnabled: false, maxReworkRounds: 1 }));
    for (const value of ['{"secret":"do-not-echo"', '[]', '{"data":{"nested":true}}', '{"key":1e1000}']) {
      await expect(main(['run', 'sample', '--tracks-dir', root, '--model-params', value]))
        .rejects.toThrow(/^Use a JSON object of scalar values for --model-params\.$/);
    }
    await main(['grade', 'sample-run', '--tracks-dir', root, '--run-rework', '--max-rework-rounds', '1', '--run-handoff-qa']);
    expect(mocks.grade).toHaveBeenCalledWith(expect.objectContaining({ runRework: true, runHandoffQa: true, maxReworkRounds: 1 }));
  });

  it('accepts the switches and values advertised by each foreground command', async () => {
    await main(['--help']);
    const help = String(vi.mocked(console.log).mock.calls.at(-1)?.[0]);
    for (const command of ['gate', 'run', 'grade']) {
      const usage = help.split('\n  ' + command + ' ')[1].split(/\n  \S/)[0];
      const flags = usage.match(/--[a-z-]+/g) ?? [];
      expect(flags.length).toBeGreaterThan(1);
      for (const flag of flags) {
        await expect(main([command, flag + '=true']), command + ' ' + flag).rejects.toThrow('Usage: pnpm bench ' + command);
      }
    }
    expect(mocks.createRun).not.toHaveBeenCalled();
    expect(mocks.grade).not.toHaveBeenCalled();
  });

  it('treats help anywhere as read-only even after a valid run or gate ID', async () => {
    for (const cmd of ['run', 'gate', 'grade', 'ui']) await main([cmd, 'sample', '--help']);
    await expect(main(['run', 'sample', '--dry-run'])).rejects.toThrow(/preflight/);
    await expect(main(['gate', 'sample', '--skip-llm-gtae'])).rejects.toThrow(/Unknown/);
    await expect(main(['run', 'sample', '--oracle', 'off', '--oracle', 'on'])).rejects.toThrow(/once/);
    await expect(main(['run', 'sample', '--rework', 'of'])).rejects.toThrow(/rework/);
    expect(mocks.catalog).not.toHaveBeenCalled();
    expect(mocks.home).not.toHaveBeenCalled();
    expect(mocks.createRun).not.toHaveBeenCalled();
    expect(mocks.listen).not.toHaveBeenCalled();
  });

  it('rejects missing values, invalid IDs and invalid ports before listening', async () => {
    await expect(main(['tracks', '--tracks-dir'])).rejects.toThrow(/missing value/i);
    await expect(main(['grade', '../sample'])).rejects.toThrow(/invalid run/i);
    await expect(main(['run', '../sample', '--skip-gate'])).rejects.toThrow(/invalid track/i);
    for (const port of ['0', '-1', '1', '1.5', '6000', '65536', '4e3', 'abc', '0x10']) {
      await expect(main(['ui', '--port', port])).rejects.toThrow(/port/i);
    }
    expect(mocks.listen).not.toHaveBeenCalled();
  });

  it.each([2, 4180, 65535])('uses the environment and accepts UI port %i', async port => {
    vi.stubEnv('DAYTWOBENCH_TRACKS_DIR', root);
    await main(['ui', '--port', String(port)]);
    expect(mocks.catalog).toHaveBeenCalledWith(root);
    expect(mocks.listen).toHaveBeenCalledWith(port, '127.0.0.1', expect.any(Function));
  });

  it.each([
    '{}',
    '{"status":"PASS"}',
    '{"status":"UNKNOWN","findings":[]}',
    '{"status":"PASS","findings":[],"private-note":"untrusted-detail"}',
    '{"status":"PASS","findings":[{"severity":"block"}]}',
    '{"status":"PASS","findings":[{"severity":"ignore","message":"untrusted-detail"}]}',
    '{"status":"PASS","findings":"untrusted-detail"}',
    '{"private-note":"untrusted-detail"',
    '   ',
  ])('blocks malformed semantic audit output without publishing it (%#)', async finalMessage => {
    mocks.turn.mockResolvedValue({ ok: true, finalMessage });
    const report = await runExamGate(dir, { codexHome: tmp, runner: mocks.turn });
    expect(report).toMatchObject({ llmAuditRan: false, status: 'BLOCKED' });
    expect(report.checks.at(-1)).toMatchObject({ id: 'semantic-ambiguity', status: 'FAIL' });
    expect(report.findings).toEqual([expect.objectContaining({ severity: 'block', category: 'semantic-ambiguity' })]);
    expect(JSON.stringify(report)).not.toContain('untrusted-detail');
    expect(fs.existsSync(mocks.turn.mock.calls[0][0].cwd)).toBe(false);
  });

  it.each([
    ['PASS', 'warn', 'PASS'], ['PASS', 'block', 'BLOCKED'], ['BLOCKED', 'warn', 'BLOCKED'],
  ])('honors both the audit status %s and finding severity %s', async (status, severity, outcome) => {
    const finding = { severity, category: 'clarity', location: 'task-01', message: 'Check terms', suggestedFix: 'Clarify' };
    mocks.turn.mockImplementation(async ({ outputSchemaPath }) => {
      const schema = JSON.parse(fs.readFileSync(outputSchemaPath, 'utf8'));
      expect(schema.required).toEqual(['status', 'findings']);
      expect(schema.properties.findings.items).toMatchObject({
        additionalProperties: false, required: Object.keys(finding), properties: { severity: { enum: ['block', 'warn'] } },
      });
      return { ok: true, finalMessage: JSON.stringify({ status, findings: [finding] }) };
    });
    const report = await runExamGate(dir, { codexHome: tmp, runner: mocks.turn });
    expect(report).toMatchObject({ llmAuditRan: true, status: outcome, findings: [finding] });
  });

  it('passes the selected audit model to the isolated runner and never calls it for an offline gate', async () => {
    const args = ['gate', 'sample', '--tracks-dir', root, '--model', 'small-fixture'];
    await main([...args, '--skip-llm-gate']);
    expect(mocks.turn).not.toHaveBeenCalled();
    mocks.turn.mockResolvedValue({ ok: true, usage: emptyUsage(), finalMessage: JSON.stringify({ status: 'PASS', findings: [] }) });
    await main(args);
    expect(mocks.home).toHaveBeenCalledWith(expect.objectContaining({ model: 'small-fixture' }));
    expect(mocks.turn).toHaveBeenCalledWith(expect.objectContaining({ model: 'small-fixture' }));
  });

  it('normalizes grading switches consistently and rejects ignored options before execution', async () => {
    await main(['run', 'sample', '--tracks-dir', root, '--rework=false', '--handoff-qa=false']);
    expect(mocks.createRun).toHaveBeenCalledWith(expect.objectContaining({ reworkEnabled: false, handoffQaEnabled: false, concurrency: 1 }));
    expect(mocks.executeRun).toHaveBeenCalledWith('sample-run',
      expect.objectContaining({ skipRework: true, skipHandoffQa: true }), expect.any(AbortSignal));
    await main(['grade', 'sample-run', '--tracks-dir', root, '--rework=false', '--handoff-qa=true']);
    expect(mocks.grade).toHaveBeenCalledWith(expect.objectContaining({ skipRework: true, runHandoffQa: true, abortSignal: expect.any(AbortSignal) }));
    for (const argv of [['models', 'extra'], ['tracks', '--bogus'], ['workflow-pin', 'dir', '--bogus', 'value'],
      ['run', 'sample', '--rework'], ['run', 'sample', '--arms='], ['grade', 'sample-run', '--handoff-qa']]) {
      await expect(main(argv)).rejects.toThrow(/Unknown|Missing/);
    }
  });

  it('uses distinct temporary gate homes and removes both home and audit directories on failure', async () => {
    mocks.turn.mockRejectedValue(new Error('audit failed'));
    const args = ['gate', 'sample', '--tracks-dir', root];
    await expect(main(args)).rejects.toThrow('audit failed');
    mocks.home.mockImplementationOnce(() => { throw new Error('setup failed'); });
    await expect(main(args)).rejects.toThrow('setup failed');
    const homes = mocks.home.mock.calls.map(([opts]) => opts.targetDir);
    expect(new Set(homes).size).toBe(2);
    for (const folder of [...homes, mocks.turn.mock.calls[0][0].cwd]) {
      expect(fs.existsSync(folder)).toBe(false);
    }
  });

  it('keeps an unavailable semantic audit retryable and blocked', async () => {
    mocks.turn.mockResolvedValue({ ok: false, errors: ['offline'] });
    const gate = await runExamGate(dir, { codexHome: tmp, runner: mocks.turn });
    expect(gate).toMatchObject({ llmAuditRan: false, status: 'BLOCKED' });
    expect(gate.checks.at(-1)).toMatchObject({ status: 'FAIL' });
  });

  it('sanitizes errors in CLI reports', async () => {
    mocks.turn.mockResolvedValue({ ok: false, usage: emptyUsage(), errors: ['Bearer fake_token\nsecond line api_key=private_value'] });
    await main(['gate', 'sample', '--tracks-dir', root]);
    const output = vi.mocked(console.log).mock.calls[0][0];
    expect(output).toContain('Bearer [REDACTED] second line');
    expect(output).not.toContain('fake_token');
    expect(output).not.toContain('private_value');
    expect(fs.existsSync(mocks.home.mock.calls[0][0].targetDir)).toBe(false);
    expect(fs.existsSync(mocks.turn.mock.calls[0][0].cwd)).toBe(false);
  });
});

it('rejects declared assets in directories omitted from the track digest', async () => {
  for (const folder of ['nested/node_modules', '.git']) {
    const script = folder + '/check.mjs';
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
    writeManifest({ graders: { ...manifest.graders, assertionsScript: script } });
    const before = hashDir(dir);
    fs.writeFileSync(path.join(dir, script), 'export const changed = true');
    expect(hashDir(dir)).toBe(before);
    expect(() => loadExamManifest(dir)).toThrow(/unsafe track path/i);
    expect((await runExamGate(dir, { staticOnly: true })).status).toBe('BLOCKED');
    writeManifest({ tasks: [{ ...manifest.tasks[0], file: script }] });
    expect(() => loadExamManifest(dir)).toThrow(/unsafe track path/i);
    writeManifest({ seedDir: folder });
    expect(() => loadExamManifest(dir)).toThrow(/unsafe track path/i);
  }
});

it('rejects unknown foreground commands while retaining help', async () => {
  const help = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    for (const args of [[], ['-h'], ['--help']]) await main(args);
    expect(help).toHaveBeenCalledTimes(3);
    await expect(main(['gaet'])).rejects.toThrow(/unknown command/i);
  } finally { help.mockRestore(); }
});

it('keeps tickets outside the seed directory at manifest and gate boundaries', async () => {
  fs.mkdirSync(path.join(dir, 'seed-tools'));
  for (const folder of ['seed-tools', 'seed']) {
    const file = folder + '/future.md';
    fs.writeFileSync(path.join(dir, file), 'A future task.');
    writeManifest({ tasks: [{ ...manifest.tasks[0], file }] });
    const gate = await runExamGate(dir, { staticOnly: true });
    expect.soft(gate.status).toBe(folder === 'seed' ? 'BLOCKED' : 'PASS');
    if (folder === 'seed') expect(() => loadExamManifest(dir)).toThrow();
  }
});

it.each(['title', 'ticket', 'verify', 'test'])('rejects blank task inputs and commands at preflight: %s', async field => {
  const blank = ' \t\n';
  fs.writeFileSync(path.join(dir, 'tasks/one.md'), field === 'ticket' ? blank : 'Do the task.');
  writeManifest({
    tasks: [{ ...manifest.tasks[0], title: field === 'title' ? blank : 'First' }],
    verifyCommands: [field === 'verify' ? blank : '  echo ok\n'],
    testCommand: field === 'test' ? blank : 'echo ok',
  });
  expect.soft(() => loadExamManifest(dir)).toThrow();
  expect((await runExamGate(dir, { staticOnly: true })).status).toBe('BLOCKED');
});

it('detects a blind seed filename once even if its contents also leak', async () => {
  const marker = 'assertImportedFeeExcluded';
  writeManifest({ blindLeakTokens: [marker] });
  const name = 'seed/' + marker + '.mjs';
  for (const body of ['', marker]) {
    fs.writeFileSync(path.join(dir, name), body);
    const report = await runExamGate(dir, { staticOnly: true });
    expect.soft(report.status).toBe('BLOCKED');
    expect.soft(report.findings.filter(f => f.category === 'blind-leak').map(f => f.location)).toEqual([name]);
  }
});

it.each(['ticket', 'mode'])('rejects a concurrent %s change during an interactive gate', async kind => {
  const seed = path.join(dir, 'seed/run.sh');
  fs.writeFileSync(seed, 'echo seed');
  mocks.turn.mockImplementationOnce(async () => {
    if (kind === 'mode') fs.chmodSync(seed, 0o755);
    else fs.appendFileSync(path.join(dir, 'tasks/one.md'), ' Changed.');
    return { ok: true, finalMessage: '{"status":"PASS","findings":[]}' };
  });
  await expect(runExamGate(dir, { codexHome: tmp, runner: mocks.turn })).rejects.toMatchObject({ code: 'preflightTrackChanged' });
});

it('distinguishes an attempted semantic audit from an offline review', async () => {
  mocks.turn.mockResolvedValue({ ok: true, finalMessage: '{}' });
  expect(await runExamGate(dir, { codexHome: tmp, runner: mocks.turn }))
    .toMatchObject({ status: 'BLOCKED', llmAuditRan: false, llmAuditAttempted: true });
});

it('uses medium effort for the standalone catalog gate even when the model defaults to persistent', async () => {
  const { checkCatalogTrack } = await import('../src/gate/exam-gate.js');
  const { ModelStore } = await import('../src/core/models.js');
  const models = new ModelStore(tmp);
  const model = 'gpt-6.3-astra';
  expect(models.resolve(model).paramsSchema.properties.reasoningEffort.default).toBe('persistent');
  mocks.turn.mockResolvedValue({ ok: true, usage: emptyUsage(), finalMessage: JSON.stringify({ status: 'PASS', findings: [] }) });
  expect((await checkCatalogTrack(models, dir, 'sample', { model })).status).toBe('PASS');
  expect(mocks.home).toHaveBeenCalledWith(expect.objectContaining({ model, reasoningEffort: 'medium' }));
  expect(mocks.turn).toHaveBeenCalledWith(expect.objectContaining({ model, reasoningEffort: 'medium', timeoutSec: 240 }));
});

it('rejects harness models upfront and avoids Codex home setup for http-adapter models in checkCatalogTrack', async () => {
  const { checkCatalogTrack } = await import('../src/gate/exam-gate.js');
  const { ModelStore } = await import('../src/core/models.js');
  const studioRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-gate-models-'));
  try {
    fs.cpSync(dir, path.join(studioRoot, 'tracks/sample'), { recursive: true });
    const models = new ModelStore(studioRoot);
    models.create({
      id: 'harness-only', displayName: 'Harness Only', runner: 'harness', protocol: 'offline',
      paramsSchema: { type: 'object', properties: {}, additionalProperties: false },
    });
    models.create({
      id: 'http-audit', displayName: 'HTTP Audit', runner: 'http-adapter',
      endpoint: 'http://127.0.0.1:4313/chat', apiKeyEnv: 'D2B_FIXTURE_API_KEY',
      paramsSchema: { type: 'object', properties: {}, additionalProperties: false },
    });
    const trackDir = path.join(studioRoot, 'tracks/sample');
    mocks.home.mockClear();
    await expect(checkCatalogTrack(models, trackDir, 'sample', { model: 'harness-only' }, undefined, studioRoot))
      .rejects.toThrow(/Harness models cannot be used/i);
    expect(mocks.home).not.toHaveBeenCalled();

    mocks.home.mockImplementationOnce(() => { throw new Error('Unsafe Codex isolation or output path'); });
    const runSpy = vi.spyOn(await import('../src/core/model-runner.js'), 'modelRunner')
      .mockReturnValue(async () => ({ ok: true, exitCode: 0, cancelled: false, timedOut: false, threadId: null,
        usage: emptyUsage(), finalMessage: JSON.stringify({ status: 'PASS', findings: [] }), elapsedMs: 1,
        warnings: [], errors: [], commands: [], fileChanges: [], rawJsonlPath: null }));
    try {
      const report = await checkCatalogTrack(models, trackDir, 'sample', { model: 'http-audit' }, undefined, studioRoot);
      expect(report.status).toBe('PASS');
      expect(mocks.home).not.toHaveBeenCalled();
    } finally { runSpy.mockRestore(); }
  } finally { fs.rmSync(studioRoot, { recursive: true, force: true }); }
});
