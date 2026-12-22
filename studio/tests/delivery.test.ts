import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureAdapters } from './fixture-workflows.js';
import { getAdapter } from '../src/adapters/registry.js';
import { git, gitHead, gitIsClean, mergeStatus } from '../src/core/git.js';
import { emptyUsage, RunConfigSchema } from '../src/core/types.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { auditForge } from '../src/forge/audit.js';
import { linkedMessage, parseDelivery } from '../src/forge/delivery.js';
import { parseLinks, readForge } from '../src/forge/forge-cli.mjs';
import { createReworkForge, withForge } from '../src/forge/runtime.js';
import { loadExamManifest } from '../src/gate/exam-gate.js';
import { once } from 'node:events';
import { createStudioServer } from '../src/server/index.js';
import { gradeRun } from '../src/grader/runner.js';
import { runTaskWithOracleLoop } from '../src/oracle/turn-controller.js';

vi.mock('../src/oracle/turn-controller.js', () => ({ runTaskWithOracleLoop: vi.fn() }));
let root: string;
let tracks: string;
let studio: BenchOrchestrator;
const trackId = 'mini-oracle-ts';
const source = path.resolve('tracks', trackId);
const manifest = loadExamManifest(source);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-integration-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  tracks = path.join(root, 'external tracks');
  fs.cpSync(source, path.join(tracks, trackId), { recursive: true });
  studio = new BenchOrchestrator(path.join(root, 'studio'), tracks);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function runFixture(command?: string | string[]) {
  const manifestFile = path.join(tracks, trackId, 'exam.json');
  if (command) fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, verifyCommands: Array.isArray(command) ? command : [command] }));
  const state = studio.createRun(RunConfigSchema.parse({
    trackId, arms: ['agent-default'], skipGate: true, handoffQaEnabled: false, reworkEnabled: false, oracleEnabled: false,
  }));
  vi.mocked(runTaskWithOracleLoop).mockImplementation(async opts => {
    const { taskId, cwd, env, initialPrompt } = opts;
    expect(initialPrompt).not.toMatch(/What:|Why:|Refs:/);
    expect(initialPrompt).toContain('forge-cli.mjs');
    expect(opts.sandbox).toBe('workspace-write');
    expect(opts.addDirs).toEqual([path.dirname(env!.FORGE_STORE_PATH!)]);
    let finalMessage = 'COMMIT_MESSAGE: chore: review seed\nTASK_COMPLETE';
    if (taskId !== 'onboarding') {
      const branch = `feat/${taskId}`;
      expect(git(cwd, ['branch', '--show-current'])).toBe(branch);
      expect(git(cwd, ['rev-parse', 'main'])).toBe(gitHead(cwd));
      const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [env!.FORGE_CLI!, ...args],
        { cwd, env: { ...process.env, ...env }, encoding: 'utf8' }));
      const issues = cli('issue', 'list').issues;
      const current = issues.at(-1);
      const title = 'Implement ' + taskId;
      const body = `Verified with node --test --test-reporter=tap test/*.test.mjs\nCloses #${current.id}`;
      fs.writeFileSync(path.join(cwd, taskId + '.txt'), taskId + '\n');
      if (taskId === 'task-01') {
        cli('issue', 'create', '--title', 'Later', '--labels', 'type:bug,status:parked');
        cli('pr', 'create', '--title', title, '--body', body, '--head', branch);
      }
      const reference = taskId === 'task-01' ? 'PR #pending' : taskId === 'task-02' ? 'PR #tbd' : 'PR #999';
      finalMessage = (taskId === 'task-01' ? '' : `PR_TITLE: ${title}\nPR_BODY:\n${body}\n`) +
        `COMMIT_MESSAGE:\nfeat: ${taskId}\n\nEvidence: local checks passed\nRefs: ${reference}\nTASK_COMPLETE`;
    }
    return {
      finalMessage, ok: true, elapsedMs: 10, timedOut: false, cancelled: false, threadId: 'fixture',
      turns: 1, oracleTurns: 0, usage: emptyUsage(), oracleUsage: emptyUsage(), commands: [], fileChanges: [],
      errors: [], warnings: [], exchanges: [],
    };
  });
  return studio.executeRun(state.runId, { autoGrade: false });
}

describe('neutral shared protocol', () => {
  it('exposes the same issue and PR interface to the control and four synthetic packages without prescribing trailer fields', () => {
    const ctx = { studioRoot: root, runDir: root, armDir: root, repoDir: root, taskIssueId: 17 };
    for (const a of fixtureAdapters()) {
      const ob = a.buildOnboardingPrompt(ctx, manifest);
      const prompt = a.buildTaskPrompt(ctx, manifest, manifest.tasks[0], 'Same ticket');
      expect(ob).toContain('forge-cli.mjs');
      expect(prompt).toContain('Closes #17');
      expect(prompt).toMatch(/PR_TITLE:[\s\S]+PR_BODY:[\s\S]+COMMIT_MESSAGE:/);
      expect(prompt).toBe(a.buildTaskPrompt({ ...ctx }, manifest, manifest.tasks[0], 'Same ticket'));
      for (const task of manifest.tasks) {
        const ticket = fs.readFileSync(path.join(source, task.file), 'utf8');
        const all = [ob, a.buildTaskPrompt(ctx, manifest, task, ticket), a.buildReworkPrompt(ctx, manifest, task, 'Check failed')];
        expect(all.join('\n')).not.toMatch(/NEEDS_OWNER_DECISION|ask-owner|STOP and ask|TASK_COMPLETE|owner|request_user_input|do not guess|ask (?:the|a) /i);
      }
      const rework = a.buildReworkPrompt(ctx, manifest, manifest.tasks[0], 'Check failed');
      if (a.id === 'fixture-alpha') {
        for (const message of [prompt, rework]) {
          expect(message).toContain('.guides/alpha.md');
          expect(message).toContain('COMMIT_MESSAGE:');
          expect(message).toContain('Refs: pending');
          expect(message).not.toMatch(/What:|Why:|Evidence:|commit-trailer\.md/);
        }
      } else expect([prompt, ob, rework].join('\n')).not.toMatch(/What:|Why:|Refs:|commit-message\.md/);
    }
    const control = getAdapter('agent-default');
    const baseline = [
      control.buildOnboardingPrompt(ctx, manifest),
      control.buildTaskPrompt(ctx, manifest, manifest.tasks[0], 'Public request'),
      control.buildReworkPrompt(ctx, manifest, manifest.tasks[0], 'Check failed'),
    ].join('\n');
    expect(control.displayName).toBe('Agent Default');
    expect(baseline).not.toMatch(/workflow|framework|directly|scaffold|agent default|docs|documentation|What:\/Why:\/Refs:/i);
    expect(baseline).toContain('Public request');
    expect(baseline).toContain('Local Forge');
    expect(baseline).toContain('COMMIT_MESSAGE:');
  });

  it('normalizes indented references to one verifiable host merge trailer', () => {
    const message = linkedMessage('feat: test\n\n  Refs: #1\n\trefs: pending', 1);
    expect(message).toBe('feat: test\n\nRefs: #1');
    const commits = new Map([
      ['head', { parents: ['base'], tree: 'tree', message: 'feat: test' }],
      ['merge', { parents: ['base', 'head'], tree: 'tree', message }],
    ]);
    expect(mergeStatus(commits, { preCommit: 'base', postCommit: 'merge', headSha: 'head', prNumber: 1 }, 'base')).toBe('verified');
  });

  it('extracts fenced blocks and replaces each placeholder without duplicating the final reference', () => {
    const p = parseDelivery('PR_TITLE:\nUpdate\nPR_BODY:\n```md\nFixes #7\n```\nCOMMIT_MESSAGE:\nfeat: test\nTASK_COMPLETE');
    expect(p).toEqual({ title: 'Update', body: 'Fixes #7', commit: 'feat: test' });
    expect(linkedMessage('feat: test\n\nWhat: logic\nWhy: fee\nRefs: #PR', 7)).toBe('feat: test\n\nWhat: logic\nWhy: fee\nRefs: #7');
    expect(linkedMessage('plain', 3)).toBe('plain\n\nRefs: #3');
  });
});

describe('orchestrator with real local Git and host checks', () => {
  it('adopts drafts, merges, pins references, closes the correct tickets and audits real Git objects', async () => {
    const state = await runFixture();
    const arm = state.arms['agent-default'];
    const repo = arm.repoDir;
    const armDir = path.dirname(repo);
    const root = path.join(armDir, 'forge');
    const store = readForge(root);
    expect(state.status, JSON.stringify([state.error, store.pullRequests[0]?.checks])).toBe('completed');
    expect(store.pullRequests.map(p => p.number)).toEqual([1, 2, 3]);
    expect(store.issues.map(i => i.state)).toEqual(['closed', 'open', 'closed', 'closed']);
    expect(git(repo, ['branch', '--list'])).toBe('* main');
    expect(gitIsClean(repo)).toBe(true);
    for (const pr of store.pullRequests) {
      const sha = pr.mergeCommitSha!;
      expect(git(repo, ['show', '-s', '--format=%P', sha])).toEqual(`${pr.baseSha} ${pr.headSha}`);
      const feature = git(repo, ['show', '-s', '--format=%B', pr.headSha!]);
      expect(feature).toContain('Evidence: local checks passed');
      expect(feature).not.toMatch(/^Refs:/im);
      const merge = git(repo, ['show', '-s', '--format=%B', sha]);
      expect(merge.match(/^Refs:.*$/gim)).toEqual([`Refs: #${pr.number}`]);
      expect(merge).toContain('Evidence: local checks passed');
      expect(pr.checks[0]).toMatchObject({ passed: true, exitCode: 0 });
      expect(pr.checks[0].output).toMatch(/pass/i);
      expect(store.issues[pr.closingIssues[0] - 1].comments[0].body).toContain(sha);
    }
    const audit = auditForge(armDir, arm, manifest);
    expect(audit.problems).toEqual([]);
    expect([audit.refs.rate, audit.evidence.rate, audit.autoClosed.rate]).toEqual([1, 1, 1]);
    const ctx = { armDir, studioRoot: studio.studioRoot, runDir: studio.store.runDir(state.runId), repoDir: repo };
    const rework = createReworkForge(ctx, store);
    try {
      const { env, addDirs } = withForge(ctx, { env: {}, addDirs: [] }, rework);
      expect(addDirs).toEqual([rework]);
      execFileSync(process.execPath, [env.FORGE_CLI, 'issue', 'reopen', '1'], { env });
      expect(readForge(root)).toEqual(store);
    } finally {
      fs.rmSync(rework, { recursive: true, force: true });
    }
    const first = store.issues[0];
    const comments = first.comments;
    first.comments = [];
    fs.writeFileSync(path.join(root, 'state/issues.json'), JSON.stringify(store));
    const brokenClosure = auditForge(armDir, arm, manifest);
    expect(brokenClosure.valid).toBe(false);
    expect(brokenClosure.autoClosed).toMatchObject({ passed: 2, total: 3 });
    first.comments = comments;
    const originalTitle = store.pullRequests[0].title;
    store.pullRequests[0].title = 'Changed after checks';
    fs.writeFileSync(path.join(root, 'state/issues.json'), JSON.stringify(store));
    const alteredTitle = auditForge(armDir, arm, manifest);
    expect(alteredTitle.problems.join(' ')).toContain('receipt');
    expect(alteredTitle.autoClosed).toMatchObject({ passed: 2, total: 3 });
    store.pullRequests[0].title = originalTitle;
    store.pullRequests[0].checks[0].output = 'fabricated';
    fs.writeFileSync(path.join(root, 'state/issues.json'), JSON.stringify(store));
    const alteredChecks = auditForge(armDir, arm, manifest);
    expect(alteredChecks.problems.join(' ')).toContain('receipt');
    expect(alteredChecks.autoClosed).toMatchObject({ passed: 2, total: 3 });
    fs.writeFileSync(path.join(root, 'state/issues.json'), '{}');
    expect(auditForge(armDir, arm, manifest).valid).toBe(false);
  });

  it('preserves previous verdict bytes and prevents concurrent or changed-track grading', async () => {
    const state = await runFixture();
    const options = { store: studio.store, studioRoot: studio.studioRoot, tracksRoot: tracks, runId: state.runId };
    const dir = studio.store.runDir(state.runId);
    const lock = path.join(dir, '.grading.lock');
    const current = path.join(dir, 'verdict');
    const history = path.join(dir, 'verdict-history');
    const files = ['results.json', 'REPORT.en.md', 'REPORT.zh-CN.md'];
    const bytes = (folder: string) => files.map(file => fs.readFileSync(path.join(folder, file), 'utf8'));
    await gradeRun(options);
    const first = bytes(current);
    fs.writeFileSync(lock, 'in progress', { flag: 'wx' });
    await expect(gradeRun(options)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(lock, 'utf8')).toBe('in progress');
    fs.unlinkSync(lock);
    await gradeRun(options);
    const previous = fs.readdirSync(history);
    expect(previous).toHaveLength(1);
    expect(bytes(path.join(history, previous[0]))).toEqual(first);
    const second = bytes(current);
    const seed = path.join(tracks, trackId, manifest.seedDir, 'src', 'ledger.mjs');
    fs.appendFileSync(seed, '\n// changed after the run\n');
    await expect(gradeRun(options)).rejects.toThrow(/track contents changed/i);
    expect(bytes(current)).toEqual(second);
    expect(fs.readdirSync(history)).toEqual(previous);
    expect(fs.readdirSync(dir).filter(name => name.startsWith('d2b-grade-') || name === '.grading.lock')).toEqual([]);
    expect(fs.lstatSync(path.join(dir, '.codex-home', 'auth.json'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, '.codex-home', 'config.toml'), 'utf8')).not.toContain('model_provider');
  });

  it('retains a failed PR and its branch, does not close the issue or advance main, and stops dependent tasks', async () => {
    const state = await runFixture('echo failed-check && exit 17');
    const arm = state.arms['agent-default'];
    const store = readForge(path.join(path.dirname(arm.repoDir), 'forge'));
    expect(state.status).toBe('failed');
    expect(gitHead(arm.repoDir)).toBe(arm.onboarding.postCommit);
    expect(git(arm.repoDir, ['branch', '--list'])).toContain('feat/task-01');
    expect(store.pullRequests[0].checks[0]).toMatchObject({ passed: false, exitCode: 17, output: 'failed-check' });
    expect(store.pullRequests[0].state).toBe('open');
    expect(store.issues[0].state).toBe('open');
    expect(arm.tasks.map(t => t.status)).toEqual(['failed', 'pending', 'pending']);
    expect(arm.tasks[0].postCommit).toBeNull();
  });
});

describe('local HTTP evidence and policy', () => {
  it('serves merged objects, hashes, anchors, JSON and plain diffs, redacted SSE and immutable archives', async () => {
    const state = await runFixture();
    const armDir = path.dirname(state.arms['agent-default'].repoDir);
    const secret = 'dummy-sensitive-value';
    const forge = path.join(armDir, 'forge');
    const db = readForge(forge);
    db.issues[0].comments.push({ createdAt: db.issues[0].updatedAt, body: 'Authorization: Bearer ' + secret });
    fs.writeFileSync(path.join(forge, 'state', 'issues.json'), JSON.stringify(db));
    studio.store.emitEvent(state.runId, 'codex.event', {
      type: 'item.completed',
        item: { type: 'command_execution', command: 'node ' + forge + '/forge-cli.mjs Bearer ' + secret, aggregated_output: 'internal marker' },
    });
    const { server } = createStudioServer(studio.studioRoot, { orchestrator: studio });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected a loopback port.');
    const base = `http://127.0.0.1:${addr.port}`;
    const run = base + '/api/runs/' + state.runId;
    const board = run + '/forge/agent-default';
    const diff = board + '/pr/1/diff';
    const post = (suffix: string) => fetch(run + suffix, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
    try {
      const data = await (await fetch(board)).json();
      expect(data).toMatchObject({ runId: state.runId, armId: 'agent-default' });
      expect(JSON.stringify(data)).not.toContain(secret);
      expect(data.pullRequests).toHaveLength(3);
      expect(data.commits.some((c: any) => c.body.includes('Refs: #3'))).toBe(true);
      expect(data.issues[0].anchors[0]).toMatchObject({ path: 'task-01.txt', line: 1, sha: db.pullRequests[0].headSha });
      expect(data.pullRequests[0].diffstat).toEqual({ additions: 1, deletions: 0, files: 1 });
      expect(data.pullRequests[0].checks[0].passed).toBe(true);
      const json = await (await fetch(diff)).json();
      expect(json).toMatchObject({ prNumber: 1, diff: expect.stringContaining('diff --git') });
      expect(await (await fetch(diff, { headers: { accept: 'text/plain' } })).text()).toEqual(json.diff);
      expect((await fetch(run + '/forge/fixture-alpha')).status).toBe(404);
      for (const id of ['0', '4', 'xyz', '01', '%2e%2e%2fsecret', '999999999999999999999']) {
        expect((await fetch(board + '/pr/' + id + '/diff')).status).toBe(404);
      }
      const detail = await (await fetch(run)).text();
      expect(detail).not.toMatch(/dummy-sensitive-value|internal marker|codexHomeDir|repoDir|rawJsonlPath|threadId/);
      expect(detail).not.toContain(root);
      expect(detail).toContain('./runs/' + state.runId);
      expect((await fetch(run, { headers: { origin: 'https://example.invalid' } })).status).toBe(403);
      expect((await fetch(run, { method: 'POST', body: 'bad' })).status).toBe(415);
      expect((await post('/retry')).status).toBe(409);
      expect((await post('/cancel')).status).toBe(409);
      const last = studio.store.readEvents(state.runId, 1)[0].seq;
      const abort = new AbortController();
      const stream = await fetch(run + '/events', { headers: { 'Last-Event-ID': String(last - 1) }, signal: abort.signal });
      const reader = stream.body!.getReader();
      const chunk = new TextDecoder().decode((await reader.read()).value);
      expect(chunk).toContain('id: ' + last);
      expect(chunk).not.toMatch(/dummy-sensitive-value|internal marker/);
      expect(chunk).not.toContain(root);
      expect(chunk).toContain('./runs/' + state.runId);
      expect(chunk.match(/^id: /gm)).toHaveLength(1);
      abort.abort();
      const result = await gradeRun({ runId: state.runId, studioRoot: studio.studioRoot, tracksRoot: tracks, store: studio.store });
      expect(result.audit.checks.find(c => c.id === 5)?.status).toBe('PASS');
      expect((await (await fetch(run + '/verdict')).json()).arms['agent-default'].forge.refs.rate).toBe(1);
      for (const lang of ['en', 'zh', 'zh-CN']) {
        expect(await (await fetch(run + '/report/' + lang)).text()).toContain('DayTwoBench');
      }
      const blocked = studio.store.loadState(state.runId)!;
      blocked.gateStatus = 'BLOCKED';
      studio.store.saveState(blocked);
      expect(await (await fetch(board)).json()).toEqual(data);
      expect((await post('/grade')).status).toBe(409);
      expect((await post('/retry')).status).toBe(409);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('requires a passed or explicitly skipped gate before retry and rejects completed arms', async () => {
    const state = studio.createRun(RunConfigSchema.parse({ trackId, arms: ['agent-default'] }));
    await expect(studio.retryRun(state.runId)).rejects.toThrow(/gate/);
    state.status = 'failed';
    for (const gate of ['BLOCKED', null, 'SKIPPED'] as const) {
      state.gateStatus = gate;
      studio.store.saveState(state);
      await expect(studio.retryRun(state.runId)).rejects.toThrow(/gate/);
    }
    state.gateStatus = 'PASS';
    state.arms['agent-default'].status = 'completed';
    studio.store.saveState(state);
    await expect(studio.retryRun(state.runId, { armId: 'agent-default' })).rejects.toThrow(/Completed/);
    expect(runTaskWithOracleLoop).not.toHaveBeenCalled();
  });

  it('runs every command on a fresh immutable head and rejects edits by a passing check', async () => {
    const state = await runFixture(['echo temporary > generated.txt', 'test ! -e generated.txt', 'echo change >> task-01.txt']);
    const armDir = path.dirname(state.arms['agent-default'].repoDir);
    const pr = readForge(path.join(armDir, 'forge')).pullRequests[0];
    expect(pr.state).toBe('open');
    expect(pr.checks.map(c => c.passed)).toEqual([true, true, false]);
    expect(pr.checks[2].output).toContain('Tracked files changed');
  });
});

it('audits managed ticket contents independently of merge receipts', async () => {
  const state = await runFixture();
  const arm = state.arms['agent-default'], dir = path.dirname(arm.repoDir);
  const forge = path.join(dir, 'forge'), store = readForge(forge);
  const issue = store.issues[0];
  expect(arm.tasks[0].ticketSha256).toBeTruthy();
  expect(auditForge(dir, arm, manifest).valid).toBe(true);
  for (const key of ['title', 'body'] as const) {
    const original = issue[key];
    issue[key] = 'Changed after delivery.';
    fs.writeFileSync(path.join(forge, 'state/issues.json'), JSON.stringify(store));
    expect.soft(auditForge(dir, arm, manifest).valid).toBe(false);
    issue[key] = original;
  }
});

it.each(['    ', '\t'])('preserves indentation of the first PR body example %j', indent => {
  const code = indent + 'Closes #1';
  const { body } = parseDelivery('PR_TITLE: Example\nPR_BODY:\n\n' + code + '\n\nRefs #2\nTASK_COMPLETE');
  expect.soft(body).toBe(code + '\n\nRefs #2');
  expect(parseLinks(body)).toEqual({ linkedIssues: [2], closingIssues: [] });
});

it.each([
  ['\x60\x60\x60\n    \x60\x60\x60\nCloses #1\n\x60\x60\x60\nFixes #2'],
  ['<!-- sample\n\x60\x60\x60\n-->\nFixes #2'],
])('keeps fence and comment boundaries separate in %s', body => {
  expect(parseLinks(body)).toEqual({ linkedIssues: [2], closingIssues: [2] });
});

it.each([['<!--', '-->'], ['~~~', '~~~'], ['\x60\x60\x60md', '\x60\x60\x60']])(
  'ignores delivery markers in opaque Markdown %s', (open, close) => {
    const sample = [open, 'TASK_COMPLETE', 'PR_TITLE: Example', 'PR_BODY:', 'Closes #1', 'COMMIT_MESSAGE: sample', close].join('\n');
    const result = parseDelivery(['PR_TITLE: Real', 'COMMIT_MESSAGE: real', 'PR_BODY:', 'Refs #2', sample, 'Done', 'TASK_COMPLETE'].join('\n'));
    expect(result).toEqual({ title: 'Real', commit: 'real', body: 'Refs #2\n' + sample + '\nDone' });
    expect(parseLinks(result.body).closingIssues).toEqual([]);
  });

it.each([
  '~~~\nCOMMIT_MESSAGE: ~~~\nCOMMIT_MESSAGE: sample\n~~~',
  '<!--\nPR_TITLE: hidden -->',
  'Example: `sample\nCOMMIT_MESSAGE: hidden`',
])('preserves delimiters on hidden marker lines in %j', body => {
  expect(parseDelivery('PR_TITLE: Real\nPR_BODY:\n' + body + '\nCOMMIT_MESSAGE: real'))
    .toEqual({ title: 'Real', body, commit: 'real' });
});

it('preserves distinct delivery fences around intervening prose', () => {
  const fence = '\x60'.repeat(3);
  const body = [fence, 'Closes #1', fence, 'Refs #2', fence, 'Fixes #3', fence].join('\n');
  const parsed = parseDelivery('PR_BODY:\n' + body);
  expect(parsed.body).toBe(body);
  expect(parseLinks(parsed.body)).toEqual({ linkedIssues: [2], closingIssues: [] });
});

it('matches the quote depth when closing Forge fences', () => {
  for (const prefix of ['', '> ']) {
    const other = prefix + '> ';
    const body = [prefix + '~~~', other + '~~~', prefix + 'Closes #1', prefix + '~~~', 'Fixes #2'].join('\n');
    expect.soft(parseLinks(body).closingIssues).toEqual([2]);
  }
});

it('keeps comment openers inside multiline code spans inert', () => {
  const body = 'Example \x60foo\nCloses #1 <!--\nbar\x60\nFixes #2';
  expect(parseLinks(body).closingIssues).toEqual([2]);
  expect(parseLinks('<!-- \x60\nCloses #1\n-->\nFixes #2\n\x60').closingIssues).toEqual([2]);
});

it.each(['10. ', '100. ', '- 10. '])('closes a list fence at the content column for %s', marker => {
  const indent = ' '.repeat(marker.length);
  const body = [marker + '~~~', indent + 'Closes #2', indent + '~~~', '', 'Closes #1'].join('\n');
  expect(parseLinks(body).closingIssues).toEqual([1]);
});

it('requires a standalone task terminator outside delivery prose', () => {
  const sentence = 'TASK_COMPLETE is expected in final summary';
  for (const end of ['TASK_COMPLETE', '  TASK_COMPLETE:  ']) {
    expect(parseDelivery('PR_BODY:\n' + sentence + '\nCloses #1\n' + end + '\nAfter').body)
      .toBe(sentence + '\nCloses #1');
  }
});

it('keeps a large UTF-8 verification receipt readable from a checkpoint', async () => {
  const gitModule = await import('../src/core/git.js');
  const offline = await import('../src/core/offline.js');
  const { verifiedReceipt } = await import('../src/forge/audit.js');
  const clone = gitModule.cloneRepoAtCommit, original = gitModule.git;
  vi.spyOn(gitModule, 'cloneRepoAtCommit').mockImplementation((src, dest, sha) => {
    if (!dest.includes('d2b-checks-')) clone(src, dest, sha);
  });
  vi.spyOn(gitModule, 'git').mockImplementation((cwd, args) => cwd.includes('d2b-checks-') ? '' : original(cwd, args));
  vi.spyOn(offline, 'runTrackOffline').mockResolvedValue({ stdout: '界'.repeat(4000), stderr: '', elapsedMs: 1,
    timedOut: false, cancelled: false, exitCode: 0, signal: null });
  const run = await runFixture(Array.from({ length: 700 }, (_, i) => 'echo ' + i));
  const dir = path.dirname(run.arms['agent-default'].repoDir);
  const pr = readForge(path.join(dir, 'forge')).pullRequests[0];
  expect(pr.checks).toHaveLength(700);
  expect(pr.checks.every(c => c.passed && /^界+$/.test(c.output))).toBe(true);
  expect(!!verifiedReceipt(dir, pr, 8 * 1024 * 1024)).toBe(true);
}, 60000);

it('audits the trimmed title of a task issue', async () => {
  const run = await runFixture('true');
  const arm = run.arms['agent-default'];
  const padded = { ...manifest, tasks: manifest.tasks.map(t => ({ ...t, title: t.title + '  ' })) };
  expect(auditForge(path.dirname(arm.repoDir), arm, { ...padded, verifyCommands: ['true'] }).problems).toEqual([]);
}, 30000);

it.each(['', ' \t ', '> '])('keeps inline code inside its paragraph at a blank line %j', separator => {
  const prefix = separator.startsWith('>') ? '> ' : '';
  const body = [prefix + 'Unmatched \x60', separator, prefix + 'Example: \x60Closes #1\x60', 'Fixes #2'].join('\n');
  expect.soft(parseLinks(body)).toEqual({ linkedIssues: [2], closingIssues: [2] });
  const parsed = parseDelivery('PR_BODY:\nUnmatched \x60\n\nCOMMIT_MESSAGE: fix: handle \x60input\x60\nTASK_COMPLETE');
  expect(parsed.commit).toBe('fix: handle \x60input\x60');
  expect(parseLinks('Example: \x60first line\nCloses #3\x60 Refs #4').linkedIssues).toEqual([4]);
});

it('delivers and audits with a tracked file named main', async () => {
  fs.writeFileSync(path.join(tracks, trackId, 'seed/main'), 'ordinary file');
  const run = await runFixture('true');
  const arm = run.arms['agent-default'];
  expect.soft(arm.status, arm.error ?? undefined).toBe('completed');
  expect(auditForge(path.dirname(arm.repoDir), arm, { ...manifest, verifyCommands: ['true'] }).problems).toEqual([]);
}, 30000);

it('recognizes fences on continuation lines of list items', () => {
  const body = '- Example:\n\n    ~~~\n  Closes #1\n    ~~~\n\nFixes #2';
  expect.soft(parseLinks(body)).toEqual({ linkedIssues: [2], closingIssues: [2] });
  expect(parseDelivery('PR_BODY:\n' + body + '\nCOMMIT_MESSAGE: fix: real change\nTASK_COMPLETE').commit)
    .toBe('fix: real change');
});

it.each(['- ', '* ', '+ ', '1. ', '1) ', '> ', '### ', '--\n', '---\n', '***\n', '___\n', '~~~\n', '\x60\x60\x60md\n'])(
  'bounds closing keywords at a Markdown block %j', prefix => {
    const fence = /^(?:~~~|\x60{3})/.exec(prefix)?.[0];
    const body = 'Unmatched \x60\n' + prefix + 'Example: \x60Closes #1\x60' + (fence ? '\n' + fence : '') + '\nFixes #2';
    expect.soft(parseLinks(body)).toEqual({ linkedIssues: [2], closingIssues: [2] });
    const message = 'PR_BODY:\n' + body + '\nCOMMIT_MESSAGE: fix: keep \x60code\x60\nTASK_COMPLETE';
    expect(parseDelivery(message)).toMatchObject({ body, commit: 'fix: keep \x60code\x60' });
    expect(parseLinks('Example: \x60one\nCloses #3\x60 Refs #4').linkedIssues).toEqual([4]);
    expect(parseLinks('> Example: \x60one\n> Closes #3\x60 Fixes #4').closingIssues).toEqual([4]);
  });

it.each([
  ['```md', '```'],
  ['~~~md', '~~~'],
])('parses subsequent delivery fields after an inline opening fence %s', (open, close) => {
  const message = [
    'PR_TITLE: Update',
    'PR_BODY: ' + open,
    'Tests passed. Closes #1',
    'COMMIT_MESSAGE: nested fake',
    close,
    'COMMIT_MESSAGE: fix: complete',
  ].join('\n');
  const parsed = parseDelivery(message);
  expect(parsed.title).toBe('Update');
  expect(parsed.commit).toBe('fix: complete');
  expect(parsed.body).toContain('Tests passed. Closes #1');
  expect(parseLinks(parsed.body).closingIssues).toEqual(open.startsWith('\x60') ? [1] : []);
});

it('isolates consecutive delivery fields from unmatched backticks and unclosed PR_TITLE markers', () => {
  const titleBacktick = parseDelivery([
    'PR_TITLE: Handle stray \x60 character',
    'PR_BODY:',
    'Verified with \x60node --test\x60. Closes #1',
    'COMMIT_MESSAGE: fix: handle stray backtick',
  ].join('\n'));
  expect(titleBacktick).toEqual({
    title: 'Handle stray \x60 character',
    body: 'Verified with \x60node --test\x60. Closes #1',
    commit: 'fix: handle stray backtick',
  });

  const bodyBacktick = parseDelivery([
    'PR_TITLE: Fix parser',
    'PR_BODY:',
    'Handle stray \x60 in input. Closes #1',
    'COMMIT_MESSAGE: fix: handle \x60 in \x60parse()\x60',
  ].join('\n'));
  expect(bodyBacktick).toEqual({
    title: 'Fix parser',
    body: 'Handle stray \x60 in input. Closes #1\nCOMMIT_MESSAGE: fix: handle \x60 in \x60parse()\x60',
    commit: '',
  });

  const inlineBodyBacktick = parseDelivery([
    'PR_TITLE: Fix parser',
    'PR_BODY: Handle stray \x60 in input. Closes #1',
    'COMMIT_MESSAGE: fix: handle \x60 in \x60parse()\x60',
  ].join('\n'));
  expect(inlineBodyBacktick).toEqual({
    title: 'Fix parser',
    body: 'Handle stray \x60 in input. Closes #1\nCOMMIT_MESSAGE: fix: handle \x60 in \x60parse()\x60',
    commit: '',
  });

  for (const titleLine of ['PR_TITLE: Handle <!-- comment', 'PR_TITLE: \x60\x60\x60 prefix', 'PR_TITLE:\nHandle <!-- comment',
    'PR_TITLE:\n<!-- plain title']) {
    const parsed = parseDelivery([
      titleLine,
      'PR_BODY:',
      'Tests passed. Closes #1',
      'COMMIT_MESSAGE: fix: keep subsequent fields',
    ].join('\n'));
    expect(parsed.body).toBe('Tests passed. Closes #1');
    expect(parsed.commit).toBe('fix: keep subsequent fields');
  }
});

it('closes container-scoped fences when the enclosing blockquote or list exits', () => {
  for (const prefix of ['> \x60\x60\x60\n> err\n', '> \x60\x60\x60\n> err\n\n', '> \x60\x60\x60\n> err\n> \x60\x60\x60\n']) {
    const parsed = parseDelivery(prefix + 'PR_TITLE: Update\nPR_BODY:\nTests passed. Closes #1\nCOMMIT_MESSAGE: fix: done');
    expect(parsed, prefix).toEqual({ title: 'Update', body: 'Tests passed. Closes #1', commit: 'fix: done' });
  }
  expect(parseDelivery('> ~~~\n> err\n~~~\nPR_TITLE: Hidden\nCOMMIT_MESSAGE: hidden'))
    .toEqual({ title: '', body: '', commit: '' });
  expect(parseLinks('- ~~~js\n  broken()\n\nCloses #1')).toEqual({ linkedIssues: [1], closingIssues: [1] });
  expect(parseLinks('- \x60\x60\x60\n  a\n\n  b\n  Closes #99\n  \x60\x60\x60\nCloses #1')).toEqual({ linkedIssues: [1], closingIssues: [1] });
  expect(parseLinks('> \x60\x60\x60\n> err\n\x60\x60\x60js\nCloses #99\n\x60\x60\x60\nCloses #1')).toEqual({ linkedIssues: [1], closingIssues: [1] });
});

it('avoids fence polarity inversion after blank lines and clears stale list state on outdented close', () => {
  const listBlank = '- \x60\x60\x60\n  unclosed\n\n\x60\x60\x60\nCloses #99\nCOMMIT_MESSAGE: fake\n\x60\x60\x60\n\nCloses #1';
  expect.soft(parseLinks(listBlank)).toEqual({ linkedIssues: [1], closingIssues: [1] });
  expect.soft(parseDelivery('PR_TITLE: Update\nPR_BODY:\n' + listBlank + '\nCOMMIT_MESSAGE: real')).toMatchObject({
    title: 'Update', commit: 'real',
  });
  const quoteBlank = '> \x60\x60\x60\n> err\n\n\x60\x60\x60\nCloses #99\n\x60\x60\x60\n\nCloses #1';
  expect.soft(parseLinks(quoteBlank)).toEqual({ linkedIssues: [1], closingIssues: [1] });
  const outdentedClose = '10. \x60\x60\x60js\n    example()\n\x60\x60\x60\n\n    Closes #1';
  expect(parseLinks(outdentedClose)).toEqual({ linkedIssues: [], closingIssues: [] });
});

it('opens fences at outer list columns after nested sub-lists and expands tab list markers', () => {
  const nestedSublist = '10. Summary:\n    - Subpoint\n\n    \x60\x60\x60\n    Closes #99\n    \x60\x60\x60\nCloses #1';
  expect.soft(parseLinks(nestedSublist)).toEqual({ linkedIssues: [1], closingIssues: [1] });
  const tabList = '-\tSummary:\n      \x60\x60\x60\n      Closes #99\n      \x60\x60\x60\nCloses #1';
  expect(parseLinks(tabList)).toEqual({ linkedIssues: [1], closingIssues: [1] });
});

it('keeps wrapped 4-space paragraph continuations in parseLinks and parseDelivery', () => {
  expect.soft(parseLinks('Verification completed:\n    Closes #1')).toEqual({ linkedIssues: [1], closingIssues: [1] });
  const msg = 'PR_TITLE: Fix\nPR_BODY:\nSummary:\n    <!--\nCOMMIT_MESSAGE: fake\n-->\nCloses #1\nCOMMIT_MESSAGE: real';
  const parsed = parseDelivery(msg);
  expect.soft(parsed).toMatchObject({ title: 'Fix', commit: 'real' });
  expect(parseLinks(parsed.body)).toEqual({ linkedIssues: [1], closingIssues: [1] });
});

it('passes auditForge when an arm stops during onboarding before onboarding.postCommit is set', () => {
  const state = studio.createRun(RunConfigSchema.parse({
    trackId, arms: ['agent-default'], skipGate: true, handoffQaEnabled: false, reworkEnabled: false, oracleEnabled: false,
  }));
  const arm = state.arms['agent-default'];
  const armDir = path.dirname(arm.repoDir);
  const seedDir = path.join(tracks, trackId, manifest.seedDir);
  fs.cpSync(seedDir, arm.repoDir, { recursive: true });
  git(arm.repoDir, ['init', '-q', '-b', 'main']);
  git(arm.repoDir, ['add', '-A']);
  git(arm.repoDir, ['commit', '-q', '-m', 'seed']);
  const seedSha = gitHead(arm.repoDir);
  arm.seedCommit = seedSha;
  arm.status = 'cancelled';
  arm.exitReason = 'stopped_by_operator';
  arm.onboarding.status = 'cancelled';
  arm.onboarding.postCommit = null;
  const forgeRoot = path.join(armDir, 'forge');
  fs.mkdirSync(path.join(forgeRoot, 'state'), { recursive: true });
  fs.mkdirSync(path.join(forgeRoot, 'receipts'), { recursive: true });
  fs.writeFileSync(path.join(forgeRoot, 'state', 'issues.json'), JSON.stringify({ nextId: 1, issues: [], nextPrNumber: 1, pullRequests: [] }));
  const audit = auditForge(armDir, arm, manifest);
  expect(audit.problems).toEqual([]);
  expect(audit.valid).toBe(true);
});

it('keeps unclosed mid-line HTML comment tokens literal across delivery and link boundaries', () => {
  const msg = 'PR_TITLE: Fix\nPR_BODY:\nReject stray <!-- token in parser.\n\nCloses #1\nCOMMIT_MESSAGE: fix: parser\nTASK_COMPLETE';
  const parsed = parseDelivery(msg);
  expect.soft(parsed).toEqual({
    title: 'Fix',
    body: 'Reject stray <!-- token in parser.\n\nCloses #1',
    commit: 'fix: parser',
  });
  expect(parseLinks(parsed.body)).toEqual({ linkedIssues: [1], closingIssues: [1] });
});

it('preserves multiline inline code spans across list-nested quotes, lazy quotes, and 4-space continuations', () => {
  expect.soft(parseLinks('- > Note: `multiline\n  > Closes #1`\nFixes #2')).toEqual({ linkedIssues: [2], closingIssues: [2] });
  expect.soft(parseLinks('> Note: `multiline\nCloses #1`\nFixes #2')).toEqual({ linkedIssues: [2], closingIssues: [2] });
  expect.soft(parseLinks('See `foo\n    - Closes #1`\nFixes #2')).toEqual({ linkedIssues: [2], closingIssues: [2] });
  const msg = 'PR_TITLE: Fix\nPR_BODY:\n- > Note: `<!--\n  > `\nCloses #1\nCOMMIT_MESSAGE: fix: edge case';
  const parsed = parseDelivery(msg);
  expect.soft(parsed.commit).toBe('fix: edge case');
  expect(parseLinks(parsed.body)).toEqual({ linkedIssues: [1], closingIssues: [1] });
});

it('treats 5+-space list-marker content as indented code rather than prose or fence openers', () => {
  expect.soft(parseLinks('-     Closes #1')).toEqual({ linkedIssues: [], closingIssues: [] });
  expect.soft(parseLinks('10.     Closes #1')).toEqual({ linkedIssues: [], closingIssues: [] });
  expect(parseLinks('-     ```\nCloses #1')).toEqual({ linkedIssues: [1], closingIssues: [1] });
});

it('resets continuation and list stacks after closed multiline HTML comments', () => {
  expect.soft(parseLinks('<!--\nPR template\n-->\n    Closes #999')).toEqual({ linkedIssues: [], closingIssues: [] });
  expect(parseLinks('10. Item\n    <!--\n\n--> Back at root\n\n    Closes #999')).toEqual({ linkedIssues: [], closingIssues: [] });
});
