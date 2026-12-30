import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createIssue, emptyForge, mergePR, parseLinks, publishPR, readForge, receiptFor, updateForge, validateForge,
  type Check, type ForgeStore,
} from '../src/forge/forge-cli.mjs';

const source = new URL('../dist/forge/forge-cli.mjs', import.meta.url);
const issue = { title: 'Fix layout', body: 'Details', labels: ['type:bug', 'status:ready'] };
const check: Check = { command: 'pnpm test', passed: true, exitCode: 0, elapsedMs: 42, output: '8 tests passed' };
const publication = {
  taskId: 'task-1', title: 'Improve layout', body: 'Closes #1. Refs #2.',
  headBranch: 'fix/layout', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), checks: [check],
};
const mergeSha = 'c'.repeat(40);
const receiptFixture = emptyForge();
seed(receiptFixture);
const receipt = receiptFor(publishPR(receiptFixture, publication), mergeSha);
const create = ['create', '--title', issue.title, '--labels', issue.labels.join(','), '--body', issue.body];
const draft = ['pr', 'create', '--head', publication.headBranch, '--base', 'main', '--title', 'Draft'];
let dir: string;
let script: string;
let state: string;
let storeFile: string;
let pin: string;
let receipts: string;
let receiptFile: string;

function write(file: string, data: unknown) {
  fs.writeFileSync(file, JSON.stringify(data));
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync('/tmp/d2b-local-forge-'));
  script = path.join(dir, 'forge-cli.mjs');
  state = path.join(dir, 'state');
  storeFile = path.join(state, 'issues.json');
  pin = path.join(dir, 'rework-pin.json');
  receipts = path.join(dir, 'receipts');
  receiptFile = path.join(receipts, '1.json');
  fs.copyFileSync(source, script);
  fs.mkdirSync(state);
  fs.mkdirSync(receipts);
  write(storeFile, emptyForge());
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function command(args: string[], env: Record<string, string> = {}, fails = false) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: dir, env, encoding: 'utf8' });
  expect(result.status, result.stderr || result.stdout).toBe(fails ? 1 : 0);
  expect(fails ? result.stdout : result.stderr).toBe('');
  const output = JSON.parse(fails ? result.stderr : result.stdout);
  if (fails) expect(output).toEqual({ error: expect.any(String) });
  return output;
}

it.each(['Authorization: Bearer sample', 'X-Example-Token: opaque', 'api_key=sample', 'sk-fixture',
  'Cookie: session=example', 'X-Example-Session: example', 'X-Example-Signature: example',
  'ghp_sample', 'github_pat_sample', 'xoxb-sample', '-----BEGIN RSA PRIVATE KEY-----'])(
  'rejects credential form %# before writing a Forge record', value => {
    expect(reject(['issue', 'create', '--title', 'Example', '--body', value])).toMatch(/credentials/i);
    expect(readForge(dir)).toEqual(emptyForge());
  });

function reject(args: string[], env: Record<string, string> = {}) {
  return command(args, env, true).error;
}

function seed(store: ForgeStore) {
  createIssue(store, issue);
  createIssue(store, { ...issue, title: 'Related' });
}

describe('Forge issue commands', () => {
  it('rejects incomplete stores and keeps independent counters and ordered comments', () => {
    write(storeFile, { nextId: 1, issues: [] });
    expect(() => readForge(dir)).toThrow();
    expect(() => updateForge(dir, seed)).toThrow();
    reject(['validate']);
    expect(JSON.parse(fs.readFileSync(storeFile, 'utf8'))).toEqual({ nextId: 1, issues: [] });
    write(storeFile, emptyForge());
    expect(command(['validate'])).toEqual({ ok: true, count: 0, nextId: 1 });
    expect(command(create)).toMatchObject({ ...issue, id: 1, state: 'open', closeReason: null });
    expect(command(['issue', 'update', '--id', '1', '--labels', 'status:triage,type:feature',
      '--comment', 'first', '--title', 'Updated']).labels).toEqual(['type:feature', 'status:triage']);
    command(['comment', '1', '--body', 'second']);
    expect(command(['issue', 'close', '1', '--reason', 'not_planned', '--comment', 'third']))
      .toMatchObject({ state: 'closed', closeReason: 'not_planned' });
    reject(['close', '1']);
    expect(command(['list', '--state', 'open'])).toEqual({ issues: [] });
    const reopened = command(['reopen', '1', '--comment', 'fourth']);
    expect(reopened).toMatchObject({ state: 'open', closeReason: null, title: 'Updated' });
    expect(reopened.comments.map((c: { body: string }) => c.body)).toEqual(['first', 'second', 'third', 'fourth']);
    expect(command(['issue', 'view', '1'])).toEqual(reopened);
    expect(readForge(dir)).toEqual({ ...emptyForge(), nextId: 2, issues: [reopened] });
  });

  it('rejects invalid mutations without saving', () => {
    command(create);
    const before = fs.readFileSync(storeFile);
    reject(['issue', 'update', '1', '--labels', 'type:bug,type:feature']);
    reject(['update', '1', '--body', ' ']);
    reject(['close', '1', '--reason', 'other']);
    reject(['reopen', '1']);
    reject(['comment', '1', '--body', '']);
    reject(['issue', 'view', '2']);
    expect(fs.readFileSync(storeFile)).toEqual(before);
  });

  it('checks calendar dates, offsets, comment bounds and issue schema', () => {
    const store = emptyForge();
    const entry = createIssue(store, issue);
    entry.createdAt = '2024-02-29T11:00:00+01:00';
    entry.updatedAt = '2024-02-29T12:00:00Z';
    entry.comments = [{ body: 'a', createdAt: '2024-02-29T11:30:00Z' }, { body: 'b', createdAt: entry.updatedAt }];
    expect(validateForge(store)).toBe(store);
    for (const time of ['2023-02-29T12:00:00Z', '2024-02-29T11:29:00Z', '2024-02-29T12:00:00.001Z',
      '2024-02-29T11:00:00+24:00']) {
      entry.comments[1]!.createdAt = time;
      expect(() => validateForge(store)).toThrow();
    }
    entry.comments = [];
    entry.createdAt = '2024-02-30T12:00:00Z';
    expect(() => validateForge(store)).toThrow();
    entry.createdAt = entry.updatedAt;
    entry.closeReason = 'completed';
    expect(() => validateForge(store)).toThrow();
    expect(() => validateForge({ nextId: 1, issues: [] })).toThrow();
    write(storeFile, { nextId: 1, issues: [], nextPrNumber: 1 });
    reject(['validate']);
  });
});

describe('Pull requests', () => {
  it('extracts explicit links only and ignores fenced and inline examples', () => {
    const body = [
      'ReFs #2; FIXES #1, closes #1. #3 forecloses #4, Fix #5',
      '`Closes #6` and ``example `Fixes #7` here``', '```ts', 'Closes #8', '```',
      '~~~~', 'Refs #9', '~~~~', 'Closes #10. Refs #1',
    ].join('\n');
    expect(parseLinks(body)).toEqual({ linkedIssues: [2, 1, 10], closingIssues: [1, 10] });
    expect(parseLinks('```Fixes #2``` Refs #3\n> ```\n> Closes #4\n> ```\nFixes #5'))
      .toEqual({ linkedIssues: [3, 5], closingIssues: [5] });
    expect(() => parseLinks('Refs #0')).toThrow();
  });

  it('supports draft commands, validates references, and rejects illegal transitions', () => {
    command(create);
    reject([...draft, '--body', 'Refs #2']);
    reject(['pr', 'create', '--head', 'x', '--base', 'other', '--title', 'Wrong']);
    reject([...draft, '--checks', '[]']);
    expect(command(draft)).toMatchObject({ number: 1, taskId: null, state: 'open', checks: [], headSha: null });
    reject(draft);
    reject(['pr', 'edit', '1', '--body', 'Fixes #2']);
    expect(command(['pr', 'edit', '1', '--title', 'New', '--body', 'Refs #1']))
      .toMatchObject({ title: 'New', linkedIssues: [1], closingIssues: [] });
    write(receiptFile, receipt);
    reject(['pr', 'merge', '1']);
    const closed = command(['pr', 'close', '1', '--comment', 'Superseded']);
    expect(closed.state).toBe('closed');
    expect(command(['pr', 'list', '--state', 'closed'])).toEqual({ pullRequests: [closed] });
    expect(command(['pr', 'view', '1'])).toEqual(closed);
    expect(command(['pr', 'validate'])).toEqual({ ok: true, count: 1, nextPrNumber: 2 });
    reject(['pr', 'close', '1']);
    reject(['pr', 'merge', '1']);
    reject(['pr', 'edit', '1', '--title', 'No']);
    expect(readForge(dir).issues[0]!.state).toBe('open');
  });

  it('adopts a draft in place, requires a matching fixed receipt, and closes only closing issues', () => {
    updateForge(dir, seed);
    const initial = command([...draft, '--body', publication.body]);
    command(['pr', 'comment', '1', '--body', 'Please review']);
    const published = updateForge(dir, store => publishPR(store, publication));
    expect(published).toMatchObject({ ...publication, number: 1, createdAt: initial.createdAt,
      comments: [{ body: 'Please review' }], linkedIssues: [1, 2], closingIssues: [1] });
    expect(command(['pr', 'checks', '1'])).toEqual({ number: 1, checks: [check] });
    reject(['pr', 'edit', '1', '--body', 'Closes #2']);
    const merge = ['pr', 'merge', '1'];
    const fake = path.join(state, 'fake.json');
    write(fake, receipt);
    reject(merge, { FORGE_RECEIPT_PATH: fake, FORGE_HOST: 'true' });
    for (const change of [{ number: 2 }, { headSha: mergeSha }, { baseSha: mergeSha },
      { checks: [{ ...check, output: 'forged' }] }, { publicationSha256: '0'.repeat(64) }, { mergeCommitSha: 'bad' }]) {
      write(receiptFile, { ...receipt, ...change });
      reject(merge);
    }
    write(receiptFile, receipt);
    for (const flag of ['--checks', '--passed', '--merge-commit-sha', '--receipt']) {
      reject([...merge, flag, 'true']);
    }
    expect(readForge(dir).pullRequests).toEqual([published]);
    const merged = command(merge);
    expect(merged).toMatchObject({ number: 1, state: 'merged', mergeCommitSha: mergeSha, mergedAt: expect.any(String) });
    reject(merge);
    reject(['pr', 'close', '1']);
    const saved = readForge(dir);
    expect(saved).toMatchObject({ nextId: 3, nextPrNumber: 2, pullRequests: [merged] });
    expect(saved.issues[0]).toMatchObject({ state: 'closed', closeReason: 'completed' });
    expect(saved.issues[0]!.comments).toHaveLength(1);
    const evidence = saved.issues[0]!.comments[0]!.body;
    for (const part of ['PR #1', mergeSha, check.command, check.output]) expect(evidence).toContain(part);
    expect(saved.issues[1]).toMatchObject({ state: 'open', comments: [] });
  });

  it('checks host mutations, failed and missing checks, and tampered PR data', () => {
    const store = emptyForge();
    seed(store);
    expect(() => publishPR(store, { ...publication, body: 'Closes #3' })).toThrow();
    expect(store.nextPrNumber).toBe(1);
    for (const checks of [[], [{ ...check, passed: false, exitCode: null }], [{ ...check, passed: false, exitCode: 1 }]]) {
      const failed = structuredClone(store);
      publishPR(failed, { ...publication, checks });
      expect(() => mergePR(failed, 1, mergeSha)).toThrow();
      write(storeFile, failed);
      write(receiptFile, { ...receipt, checks });
      reject(['pr', 'merge', '1']);
    }
    const pr = publishPR(store, publication);
    for (const patch of [{ closingIssues: [2] }, { linkedIssues: [1] }, { state: 'merged' }, { number: 2 },
      { checks: [{ ...check, exitCode: 1 }] }, { checks: [{ ...check, elapsedMs: -1 }] }, { baseSha: null }]) {
      expect(() => validateForge({ ...store, pullRequests: [{ ...pr, ...patch }] })).toThrow();
    }
    expect(() => mergePR(store, 1, 'bad')).toThrow();
    expect(mergePR(store, 1, mergeSha)).toBe(pr);
    expect(() => mergePR(store, 1, mergeSha)).toThrow();
    expect(validateForge(store).issues[0]!.state).toBe('closed');
  });

  it('keeps earlier check evidence when publishing a new head without a draft', () => {
    const store = emptyForge();
    seed(store);
    const first = publishPR(store, { ...publication, checks: [{ ...check, exitCode: 1, passed: false }] });
    const second = publishPR(store, { ...publication, headSha: 'd'.repeat(40) });
    expect(first.checks[0]!.passed).toBe(false);
    expect(second.number).toBe(2);
    expect(validateForge(store).pullRequests).toEqual([first, second]);
    expect(() => validateForge({ ...store, pullRequests: [first, first] })).toThrow('Invalid or duplicate PR number');
    expect(() => validateForge({ ...store, pullRequests: [second, first] })).toThrow('Non-contiguous PR numbers');
  });
});

describe('Pinned storage', () => {
  it('requires host data, validates before rename, and cleans up after callback errors', () => {
    fs.unlinkSync(storeFile);
    expect(() => readForge(dir)).toThrow();
    command(create);
    const saved = readForge(dir);
    expect(() => updateForge(dir, store => { store.nextId = 1; })).toThrow();
    expect(() => updateForge(dir, store => {
      createIssue(store, issue);
      throw new Error('stop');
    })).toThrow('stop');
    expect(readForge(dir)).toEqual(saved);
    expect(updateForge(dir, store => createIssue(store, issue).id)).toBe(2);
    expect(fs.readdirSync(state)).toEqual(['issues.json']);
  });

  it('allows matching aliases only, rejecting traversal, other parents, alternate names and overrides', () => {
    const alias = storeFile.replace(/^\/private\/tmp\//, '/tmp/');
    command(create, { ISSUE_STORE_PATH: alias, FORGE_STORE_PATH: storeFile });
    const other = path.join(dir, 'issues.json');
    for (const file of ['issues.json', other, state + '/../state/issues.json', state + '/other.json', '']) {
      reject(['validate'], { ISSUE_STORE_PATH: file, ISSUE_STORE_BASENAME: 'other.json' });
      reject(create, { FORGE_STORE_PATH: file });
    }
    reject(create, { FORGE_STORE_PATH: storeFile, ISSUE_STORE_PATH: other });
    expect(() => readForge(dir + '/state/..')).toThrow();
    expect(readForge(dir).issues).toHaveLength(1);
    expect(fs.existsSync(other)).toBe(false);
  });

  it('rejects symlinked parents, symlink and hardlink stores, and linked locks', () => {
    const original = path.join(dir, 'original');
    fs.renameSync(state, original);
    fs.symlinkSync(original, state);
    reject(['validate']);
    expect(() => readForge(dir)).toThrow();
    fs.unlinkSync(state);
    fs.mkdirSync(state);
    const target = path.join(original, 'issues.json');
    for (const link of [fs.symlinkSync, fs.linkSync]) {
      link(target, storeFile);
      reject(create);
      expect(() => updateForge(dir, seed)).toThrow();
      fs.unlinkSync(storeFile);
    }
    fs.symlinkSync(target, storeFile + '.lock');
    reject(create);
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual(emptyForge());
  });

  it('does not save or remove a different lock when the directory changes mid-update', () => {
    const moved = path.join(dir, 'moved');
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    const otherLock = path.join(other, 'issues.json.lock');
    fs.writeFileSync(otherLock, 'unrelated');
    expect(() => updateForge(dir, store => {
      seed(store);
      fs.renameSync(state, moved);
      fs.symlinkSync(other, state);
    })).toThrow();
    expect(fs.readFileSync(otherLock, 'utf8')).toBe('unrelated');
    expect(fs.readdirSync(other)).toEqual(['issues.json.lock']);
    expect(JSON.parse(fs.readFileSync(path.join(moved, 'issues.json'), 'utf8'))).toEqual(emptyForge());
  });

  it('confines a rework CLI to its own private directory while host operations stay live', () => {
    const pinned = path.join(dir, 'issues.json');
    const alias = pinned.replace(/^\/private\/tmp\//, '/tmp/');
    write(pin, { mode: 'rework', allowedStore: alias });
    command(create, { FORGE_STORE_PATH: pinned, ISSUE_STORE_PATH: alias });
    expect(command(['list']).issues).toHaveLength(1);
    reject(create, { ISSUE_STORE_PATH: storeFile });
    expect(readForge(dir)).toEqual(emptyForge());
    updateForge(dir, seed);
    expect(readForge(dir).issues).toHaveLength(2);
    expect(command(['validate']).count).toBe(1);
    for (const allowedStore of ['/tmp/issues.json', storeFile, dir + '/state/../issues.json', dir + '/edit.json']) {
      write(pin, { mode: 'rework', allowedStore });
      reject(create, { ISSUE_STORE_PATH: allowedStore });
      reject(create);
    }
    write(pin, { mode: 'edit', allowedStore: pinned });
    reject(create);
    fs.writeFileSync(pin, '{');
    reject(['validate']);
    expect(readForge(dir).issues).toHaveLength(2);
  });

  it('fails closed for linked pins, nonprivate directories, or linked receipts', () => {
    const copy = path.join(state, 'pin.json');
    write(copy, { mode: 'rework', allowedStore: path.join(dir, 'issues.json') });
    for (const link of [fs.symlinkSync, fs.linkSync]) {
      link(copy, pin);
      reject(create);
      fs.unlinkSync(pin);
    }
    const nested = path.join(dir, 'nonprivate');
    fs.mkdirSync(nested);
    fs.chmodSync(nested, 0o755);
    const original = script;
    script = path.join(nested, 'forge-cli.mjs');
    fs.copyFileSync(source, script);
    write(path.join(nested, 'rework-pin.json'), { mode: 'rework', allowedStore: path.join(nested, 'issues.json') });
    try {
      reject(create);
    } finally {
      script = original;
    }
    updateForge(dir, store => {
      seed(store);
      publishPR(store, publication);
    });
    const fake = path.join(state, '1.json');
    write(fake, receipt);
    for (const link of [fs.symlinkSync, fs.linkSync]) {
      link(fake, receiptFile);
      reject(['pr', 'merge', '1']);
      fs.unlinkSync(receiptFile);
    }
    fs.rmdirSync(receipts);
    fs.symlinkSync(state, receipts);
    reject(['pr', 'merge', '1']);
    expect(readForge(dir).pullRequests[0]!.state).toBe('open');
  });

  it('serializes concurrent CLI writers without lost ids or leftover files', async () => {
    await Promise.all(Array.from({ length: 10 }, () =>
      promisify(execFile)(process.execPath, [script, ...create], { cwd: dir, env: {} })));
    const saved = readForge(dir);
    expect(saved.nextId).toBe(11);
    expect(saved.issues.map(item => item.id)).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
    expect(fs.readdirSync(state)).toEqual(['issues.json']);
  });
});

it('recovers a killed Forge writer without losing the previous store', () => {
  const dead = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import { updateForge } from './forge-cli.mjs'; updateForge(process.cwd(), () => process.kill(process.pid, 'SIGKILL'));"],
  { cwd: dir, env: {} });
  expect(dead.signal).toBe('SIGKILL');
  command(create);
  expect(readForge(dir).issues.map(i => i.id)).toEqual([1]);
  expect(fs.readdirSync(state)).toEqual(['issues.json']);
});

it.each(['legacy', 'foreign'])('waits for a fresh %s lock even when its PID is invisible', origin => {
  const lock = storeFile + '.lock';
  const owner = '2147483646-' + crypto.randomUUID() + (origin === 'foreign' ? '-' + 'a'.repeat(64) : '');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, owner), '');
  const wait = vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
    // The other writer publishes and releases its claim while this writer waits.
    expect(fs.readdirSync(lock)).toEqual([owner]);
    const db = readForge(dir);
    createIssue(db, issue);
    write(storeFile, db);
    fs.unlinkSync(path.join(lock, owner));
    fs.rmdirSync(lock);
    return 'ok';
  });
  try {
    expect(updateForge(dir, db => createIssue(db, issue).id)).toBe(2);
    expect(wait).toHaveBeenCalledOnce();
    expect(fs.readdirSync(state)).toEqual(['issues.json']);
  } finally { wait.mockRestore(); }
});

it('recovers an old foreign lock but cannot publish after losing its own claim', () => {
  const lock = storeFile + '.lock';
  const stale = path.join(lock, '2147483646-' + crypto.randomUUID() + '-' + 'a'.repeat(64));
  fs.mkdirSync(lock);
  fs.writeFileSync(stale, '');
  fs.utimesSync(stale, 0, 0);
  fs.utimesSync(lock, 0, 0);
  const successor = process.pid + '-' + crypto.randomUUID();
  expect(() => updateForge(dir, db => {
    createIssue(db, issue);
    fs.renameSync(lock, lock + '.retired');
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, successor), '');
  })).toThrow(/claim/);
  expect(fs.readdirSync(lock)).toEqual([successor]);
  expect(readForge(dir)).toEqual(emptyForge());
});

it.each(['- ', '1. '])('ignores a fenced list example after %s', marker => {
  expect(parseLinks(marker + '~~~js\n   Closes #1\n   ~~~\nCloses #2')).toEqual({ linkedIssues: [2], closingIssues: [2] });
});

it('counts closing links only outside indented code and HTML comments', () => {
  const body = ['    Closes #1', '\tFixes #2', '<!-- Closes #3 -->', 'Refs #4 <!--', 'Fixes #5', '--> Closes #6', 'Literal `<!--` then Fixes #7'].join('\n');
  expect(parseLinks(body)).toEqual({ linkedIssues: [4, 6, 7], closingIssues: [6, 7] });
});

it('honors escaped punctuation outside code spans and literal backslashes within them', async () => {
  const { parseDelivery } = await import('../src/forge/forge-cli.mjs');
  for (const n of [1, 3]) {
    const lead = 'Tests passed. Literal ' + '\\'.repeat(n);
    expect.soft(parseLinks(lead + '` and `Closes #1` Fixes #2').closingIssues).toEqual([2]);
    expect.soft(parseLinks(lead + '<!-- Closes #3').closingIssues).toEqual([3]);
    expect.soft(parseDelivery('PR_BODY: ' + lead + '<!--\nCOMMIT_MESSAGE: done').commit).toBe('done');
  }
  expect(parseLinks('Even \\\\`Closes #4` and `code\\` Fixes #5').closingIssues).toEqual([5]);
  expect(parseLinks('<!-- \\` --> `Fixes #6` Refs #7').linkedIssues).toEqual([]);
  expect(parseLinks('<!-- \\` --> `Fixes #6`\nRefs #7').linkedIssues).toEqual([7]);
});

it('hides list nested quote fences from issue links and owner evidence', async () => {
  const { paragraphs } = await import('../src/oracle/turn-supervisor.js');
  for (const block of ['- > ~~~\n  > Closes #1\n  > ~~~', '> - ~~~\n>   Closes #1\n>   ~~~']) {
    const body = block + '\nFixes #2';
    expect.soft(parseLinks(body).closingIssues).toEqual([2]);
    expect.soft(paragraphs(body)).toEqual(['Fixes #2']);
  }
});

it('keeps large verification outputs on the PR instead of duplicating them for every issue', () => {
  const store = emptyForge();
  seed(store);
  const output = '証'.repeat(4000);
  publishPR(store, { ...publication, body: 'Closes #1. Fixes #2.', checks: [{ ...check, output }] });
  mergePR(store, 1, mergeSha);
  expect(store.pullRequests[0].checks[0].output).toBe(output);
  for (const item of store.issues) {
    expect(item.comments[0].body).toContain('PR #1');
    expect(Buffer.byteLength(item.comments[0].body)).toBeLessThan(4096);
  }
});

it('commits a comment once despite a historical label in the issue body', () => {
  updateForge(dir, store => createIssue(store, { ...issue, body: 'Token: example' }));
  command(['issue', 'comment', '1', '--body', 'Ready']);
  expect(readForge(dir).issues[0].comments).toHaveLength(1);
  expect(reject(['issue', 'comment', '1', '--body', 'Token: example'])).toMatch(/credentials/i);
  expect(readForge(dir).issues[0].comments).toHaveLength(1);
});

it('preserves closing links in nested and multi-digit ordered list continuations while ignoring indented code', () => {
  expect(parseLinks('- Verification\n  - Tests passed\n    Closes #1')).toEqual({ linkedIssues: [1], closingIssues: [1] });
  expect(parseLinks('10. Verification\n    Closes #2')).toEqual({ linkedIssues: [2], closingIssues: [2] });
  expect(parseLinks('- Verification\n  - Tests passed\n\n        Closes #3')).toEqual({ linkedIssues: [], closingIssues: [] });
  expect(parseLinks('10. Verification\n\n        Closes #4')).toEqual({ linkedIssues: [], closingIssues: [] });
  const nested = '- Verification\n  - Tests passed\n    Closes #5\n';
  const rest = 'Back at root\n\n    Closes #6';
  expect(parseLinks(nested + '\n' + rest)).toEqual({ linkedIssues: [5], closingIssues: [5] });
  expect(parseLinks(nested + rest)).toEqual({ linkedIssues: [5, 6], closingIssues: [5, 6] });
});
