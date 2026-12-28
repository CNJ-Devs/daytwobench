import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  captureProtectedPaths, changedProtectedPaths, validateProtectedPattern,
} from '../src/core/protected-paths.js';
import type { ArmVerdict, TaskRunRecord } from '../src/core/types.js';
import { epochMetrics, validateEpochs, type EpochDefinition } from '../src/grader/epochs.js';

describe('protected seed files', () => {
  let temp: string;
  let root: string;
  const patterns = ['.gitignore', 'mock-services/**', 'config/*/case-?.json'];
  const file = (relative: string) => path.join(root, relative);
  function write(relative: string, contents: string | Buffer = 'seed') {
    fs.mkdirSync(path.dirname(file(relative)), { recursive: true });
    fs.writeFileSync(file(relative), contents);
  }

  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-track-proof-'));
    root = path.join(temp, 'repo');
    fs.mkdirSync(root);
  });

  afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));

  it('binds the executable bit in a serialized protected snapshot in both directions', () => {
    const name = 'mock-services/launch.sh';
    write(name);
    for (const mode of [0o644, 0o755]) {
      fs.chmodSync(file(name), mode);
      const baseline = JSON.parse(JSON.stringify(captureProtectedPaths(root, patterns)));
      fs.chmodSync(file(name), mode === 0o644 ? 0o755 : 0o644);
      expect.soft(changedProtectedPaths(root, patterns, baseline)).toEqual([name]);
    }
  });

  it('captures raw bytes, dotfiles and ignored files without writing state to the tree', () => {
    const bytes = Buffer.alloc(100_000, 0xfe);
    write('.gitignore', 'mock-services/\n');
    write('mock-services/.hidden/nested.bin', bytes);
    write('mock-services/.env');
    write('config/.private/case-a.json');
    write('config/sub/case-aa.json');
    write('config/sub/deeper/case-b.json');
    write('other.txt');
    const baseline = captureProtectedPaths(root, patterns);
    expect(Object.keys(baseline).sort()).toEqual([
      '.gitignore', 'config/.private/case-a.json', 'mock-services/.env', 'mock-services/.hidden/nested.bin',
    ]);
    expect(baseline['mock-services/.hidden/nested.bin']).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(fs.readdirSync(root).sort()).toEqual(['.gitignore', 'config', 'mock-services', 'other.txt']);
    write('other.txt', 'unprotected');
    write('config/sub/case-aa.json', 'unprotected');
    fs.symlinkSync('missing', file('unrelated'));
    expect(changedProtectedPaths(root, patterns, JSON.parse(JSON.stringify(baseline)))).toEqual([]);
  });

  it('reports additions, removals, edits and both sides of renames in sorted order', () => {
    write('.gitignore', '*.json\n');
    write('mock-services/remove');
    write('mock-services/old');
    write('config/v1/case-1.json');
    const baseline = captureProtectedPaths(root, patterns);
    fs.unlinkSync(file('mock-services/remove'));
    fs.renameSync(file('mock-services/old'), file('mock-services/new'));
    write('mock-services/new-dir/.added');
    write('config/v1/case-1.json', 'edit');
    write('config/v2/case-2.json');
    expect(changedProtectedPaths(root, patterns, baseline)).toEqual([
      'config/v1/case-1.json', 'config/v2/case-2.json', 'mock-services/new',
      'mock-services/new-dir/.added', 'mock-services/old', 'mock-services/remove',
    ]);
  });

  it('matches zero or more directories, overlapping globs and literal punctuation, excluding Git metadata', () => {
    write('a+b.js');
    write('aab.js');
    write('.hidden/a+b.js');
    write('deep/node_modules/pkg/a+b.js');
    write('.git/a+b.js');
    write('deep/.GIT/a+b.js');
    write('__proto__');
    const globs = ['**/a+b.js', '**/**/a+b.js', '__proto__'];
    const baseline = captureProtectedPaths(root, globs);
    expect(Object.keys(baseline).sort()).toEqual([
      '.hidden/a+b.js', '__proto__', 'a+b.js', 'deep/node_modules/pkg/a+b.js',
    ]);
    expect(changedProtectedPaths(root, globs, baseline)).toEqual([]);
    expect(Object.keys(captureProtectedPaths(root, ['**']))).toHaveLength(5);
  });

  it('rejects unsafe and unsupported patterns at both entry points', () => {
    for (const pattern of [
      '', ' ', '.', '..', './file', 'a/../b', 'a/./b', 'a//b', 'dir/', '/abs', 'C:/abs', 'C:rel',
      'a\\b', 'a\0b', 'a\nb', '.git', '.git/**', 'x/.GiT/config', '**/.git./*', 'a**b', '***',
      '[ab]', '{a,b}', '!exclude', '@(x)',
    ]) {
      expect(validateProtectedPattern(pattern), pattern).toBe(false);
      expect(() => captureProtectedPaths(root, [pattern])).toThrow(/pattern/i);
      expect(() => changedProtectedPaths(root, [pattern], {})).toThrow(/pattern/i);
    }
    for (const pattern of [...patterns, '**', '**/*.ts', '.github/workflows/*.yml', 'dir/file name']) {
      expect(validateProtectedPattern(pattern), pattern).toBe(true);
    }
  });

  it('rejects unsafe baseline paths, out-of-scope entries and malformed digests', () => {
    const hash = 'a'.repeat(64);
    for (const name of ['../outside', '/root', 'C:/x', 'a\\b', '.git/config', 'dir/./x', 'dir//x', 'a\0b']) {
      expect(() => changedProtectedPaths(root, ['**'], { [name]: hash })).toThrow(/baseline/i);
    }
    expect(() => changedProtectedPaths(root, patterns, { 'other.txt': hash })).toThrow(/baseline/i);
    expect(() => changedProtectedPaths(root, patterns, { '.gitignore': 'invalid' })).toThrow(/baseline/i);
  });

  it('rejects linked seed files and detects identical-content links and dangling links', () => {
    write('mock-services/leaf');
    const baseline = captureProtectedPaths(root, patterns);
    const outside = path.join(temp, 'outside');
    fs.writeFileSync(outside, 'seed');
    fs.unlinkSync(file('mock-services/leaf'));
    fs.symlinkSync(outside, file('mock-services/leaf'));
    fs.symlinkSync('missing', file('mock-services/dangling'));
    fs.linkSync(outside, file('mock-services/hardlink'));
    expect(() => captureProtectedPaths(root, patterns)).toThrow(/unsafe/i);
    expect(changedProtectedPaths(root, patterns, baseline)).toEqual([
      'mock-services/dangling', 'mock-services/hardlink', 'mock-services/leaf',
    ]);
  });

  it('reports a substituted glob parent without enumerating its target, even with no seed matches', () => {
    write('mock-services/seed');
    const baseline = captureProtectedPaths(root, patterns);
    const outside = path.join(temp, 'outside');
    fs.renameSync(file('mock-services'), outside);
    fs.writeFileSync(path.join(outside, 'outside-only'), 'private');
    fs.symlinkSync(outside, file('mock-services'));
    expect(() => captureProtectedPaths(root, patterns)).toThrow(/mock-services/);
    expect(changedProtectedPaths(root, patterns, baseline)).toEqual(['mock-services', 'mock-services/seed']);
    expect(changedProtectedPaths(root, ['mock-*/**/*.json'], {})).toEqual(['mock-services']);
    expect(changedProtectedPaths(root, ['mock-services/seed'], { 'mock-services/seed': baseline['mock-services/seed'] }))
      .toEqual(['mock-services', 'mock-services/seed']);
  });

  it('fails closed when the root itself becomes a link', () => {
    write('.gitignore');
    const baseline = captureProtectedPaths(root, patterns);
    const moved = path.join(temp, 'moved');
    fs.renameSync(root, moved);
    fs.symlinkSync(moved, root);
    expect(() => captureProtectedPaths(root, patterns)).toThrow(/unsafe/i);
    expect(changedProtectedPaths(root, patterns, baseline)).toEqual(['.', '.gitignore']);
  });
});

function task(taskId: string, uncachedInputTokens: number, outputTokens: number, totalTokens: number,
  elapsedMs: number, status: TaskRunRecord['status'] = 'passed'): TaskRunRecord {
  const inputTokens = totalTokens - outputTokens;
  const usage = {
    inputTokens, cachedInputTokens: inputTokens - uncachedInputTokens, uncachedInputTokens,
    outputTokens, totalTokens, reasoningOutputTokens: 0,
  };
  return {
    taskId, title: taskId, status, order: Number(taskId.slice(-2)), attempt: 1, threadId: null,
    preCommit: null, postCommit: null, elapsedMs, startedAt: null, finishedAt: null, turns: 1,
    oracleTurns: 0, usage, oracleUsage: { ...usage }, promptSha256: null, ticketSha256: null,
    binIntegrityBefore: [], binIntegrityAfter: [], commandCount: 0, lastMessage: '', error: null,
  };
}

describe('epoch metrics', () => {
  const ids = ['task-01', 'task-02', 'task-03'];
  const first = { id: 'start', title: 'Start', taskIds: ids.slice(0, 2) };
  const second = { id: 'end', title: 'End', taskIds: ids.slice(2) };
  const epochs = [first, second];
  const unavailable = { uncachedTokens: null, totalTokens: null, elapsedMs: null };
  const results: ArmVerdict['delivery']['taskResults'] = Object.fromEntries(ids.map((taskId, index) => {
    const passed = index === 0;
    return [taskId, { passed, assertions: [{ id: 'secret', taskId, passed, message: '' }] }];
  }));

  it('requires nonempty unique epochs and an exact ordered partition of unique task IDs', () => {
    expect(validateEpochs(epochs, ids)).toBe(true);
    const invalid: EpochDefinition[][] = [
      [], [first], [second, first], [first, { ...second, id: first.id }], [{ ...first, id: ' ' }, second],
      [first, { ...second, title: '' }], [first, { ...second, taskIds: [] }, second],
      [{ ...first, taskIds: [ids[1], ids[0]] }, second], [first, { ...second, taskIds: [ids[1], ids[2]] }],
      [first, { ...second, taskIds: ['extra'] }],
    ];
    for (const groups of invalid) expect(validateEpochs(groups, ids)).toBe(false);
    expect(validateEpochs([{ ...first, taskIds: ['x', 'x'] }], ['x', 'x'])).toBe(false);
    expect(validateEpochs([], [])).toBe(false);
    expect(() => epochMetrics(epochs, [], {})).toThrow(/partition/);
  });

  it('compares per-task means across unequal groups and follows verified delivery outcomes', () => {
    const tasks = [
      task(ids[0], 6, 2, 12, 100), task(ids[1], 8, 4, 20, 300, 'failed'), task(ids[2], 4, 1, 24, 200),
    ];
    expect(epochMetrics(epochs, tasks, results)).toEqual([
      {
        ...first, firstTryPassed: 1, firstTryRate: 0.5,
        totals: { uncachedTokens: 20, totalTokens: 32, elapsedMs: 400 },
        means: { uncachedTokens: 10, totalTokens: 16, elapsedMs: 200 },
        delta: unavailable, changeRate: unavailable,
      },
      {
        ...second, firstTryPassed: 0, firstTryRate: 0,
        totals: { uncachedTokens: 5, totalTokens: 24, elapsedMs: 200 },
        means: { uncachedTokens: 5, totalTokens: 24, elapsedMs: 200 },
        delta: { uncachedTokens: -5, totalTokens: 8, elapsedMs: 0 },
        changeRate: { uncachedTokens: -0.5, totalTokens: 0.5, elapsedMs: 0 },
      },
    ]);
    const recovered = { ...results, [ids[1]]: { passed: true, assertions: [{ id: 'secret', taskId: ids[1], passed: true, message: '' }] } };
    expect(epochMetrics(epochs, tasks, recovered)[0]).toMatchObject({ firstTryPassed: 2, firstTryRate: 1 });
  });

  it('keeps absolute deltas from zero and omits only rates without a positive previous mean', () => {
    const groups = ids.map(id => ({ id, title: id, taskIds: [id] }));
    const tasks = [task(ids[0], 0, 0, 0, 0), task(ids[1], 0, 0, 8, 10), task(ids[2], 1, 1, 4, 0)];
    const metrics = epochMetrics(groups, tasks, {});
    expect(metrics.every(row => row.firstTryRate === 0)).toBe(true);
    expect(metrics[1].delta).toEqual({ uncachedTokens: 0, totalTokens: 8, elapsedMs: 10 });
    expect(metrics[1].changeRate).toEqual(unavailable);
    expect(metrics[2].delta).toEqual({ uncachedTokens: 2, totalTokens: -4, elapsedMs: -10 });
    expect(metrics[2].changeRate).toEqual({ uncachedTokens: null, totalTokens: -0.5, elapsedMs: -1 });
  });

  it('never publishes infinite rates or totals', () => {
    const groups = ids.slice(0, 2).map(id => ({ id, title: id, taskIds: [id] }));
    const tasks = [task(ids[0], 0, 0, 0, Number.MIN_VALUE), task(ids[1], 0, 0, 0, 1)];
    expect(epochMetrics(groups, tasks, {})[1].changeRate.elapsedMs).toBeNull();
    tasks[1].elapsedMs = Infinity;
    expect(() => epochMetrics(groups, tasks, {})).toThrow(/finite/);
  });
});
