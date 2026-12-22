import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { createBranch, branchOptions } from '../src/engine/branch.js';
import { createStudioServer } from '../src/server/index.js';
import { agentCommand } from '../src/agent-cli.js';
import { git } from '../src/core/git.js';
import { hashDir } from '../src/core/hash.js';
import { exportBundle, readVerdict, verifyBundle } from '../src/core/bundle.js';
import { readForge } from '../src/forge/forge-cli.mjs';
import { ScriptedCodex, makeTrack, runInput, productAnswer, question, write } from './bench-fixture.js';
import { installFixtures } from './fixture-workflows.js';

let root: string;
const armId = 'agent-default', fromTaskId = 'task-02', first = { armId, fromTaskId: 'task-01' };
const fingerprint = (dir: string) => hashDir(dir, { ignoreDirs: [] });
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-branch-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root, 3);
  write(path.join(root, '.codex/auth.json'), '{}\n');
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

async function prepare() {
  const fake = new ScriptedCodex('human'), studio = fake.studio(root);
  const input = studio.createRun({ ...runInput, autoApproveEscalations: true });
  const run = await studio.executeRun(input.runId);
  expect(run.status, run.error ?? '').toBe('completed');
  return { fake, studio, run, dir: studio.store.runDir(run.runId), source: run.arms[armId] };
}

it('branches and debugs after --disable-metric without accepting a changed launch configuration', async () => {
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const { runId } = await studio.executeRun(studio.createRun({ ...runInput, disabledMetrics: ['bareTodos'] }).runId);
  const { server } = createStudioServer(root, { orchestrator: studio });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const port = String((server.address() as AddressInfo).port);
    await agentCommand(['grade', runId, '--port', port, '--disable-metric', 'firstTryRate'], process.stdin, root);
  } finally { server.closeAllConnections(); server.close(); }
  const { report, state } = readVerdict(root, runId);
  expect(report.provenance.config.disabledMetrics).toEqual(['bareTodos']);
  expect(report.disabledMetrics).toEqual(['bareTodos', 'firstTryRate']);
  const child = await createBranch(studio, runId, { armId, fromTaskId });
  expect(child.config.disabledMetrics).toEqual(['bareTodos']);
  const { replayTask } = await import('../src/engine/replay.js');
  const replay = await replayTask(studio, runId, { arm: armId, task: fromTaskId }, { turnRunner: fake.run });
  expect(replay).toMatchObject({ valid: true, isolated: true, checkpoint: state.arms[armId].tasks[0].postCommit });
  for (const change of [{ disabledMetrics: ['missing'] }, { taskTimeoutSec: state.config.taskTimeoutSec + 1 }]) {
    studio.store.saveState({ ...state, config: { ...state.config, ...change } });
    await expect(createBranch(studio, runId, { armId, fromTaskId })).rejects.toMatchObject({ status: 409 });
  }
}, 30000);

it('excludes rework exchanges, routes and replies from branch history and decision matching', async () => {
  const { studio, run } = await prepare();
  const { store } = studio;
  const delivery = store.readOracleExchanges(run.runId)[0];
  store.emitEvent(run.runId, 'run.status', { status: 'grading' });
  store.emitEvent(run.runId, 'task.route', { intent: 'needs_continue', turn: 777 }, armId, first.fromTaskId);
  store.recordOracleExchange({ ...delivery, phase: 'rework', question: 'Rework only?' });
  store.emitEvent(run.runId, 'run.status', { status: 'completed' });
  store.emitEvent(run.runId, 'codex.event', { phase: 'rework', text: 'late rework' }, armId, first.fromTaskId);
  const branch = await createBranch(studio, run.runId, { armId, fromTaskId });
  const events = store.readEvents(branch.runId, 0);
  expect(events.some(e => e.type === 'oracle.qa')).toBe(true);
  expect.soft(JSON.stringify(events)).not.toMatch(/Rework only|late rework|"turn":777/);
  expect(store.readOracleExchanges(branch.runId).every(ex => ex.phase !== 'rework')).toBe(true);
  const corrected = await createBranch(studio, run.runId, { ...first, decisionOverride: productAnswer });
  const decision = path.join(store.runDir(corrected.runId), 'branch-decision.json');
  expect(JSON.parse(fs.readFileSync(decision, 'utf8')).question).toBe(delivery.question);
}, 30000);

it('inherits delivery exchanges without copying rework answers or changing the parent log', async () => {
  const { studio, run } = await prepare();
  const { store } = studio;
  const delivery = store.readOracleExchanges(run.runId).filter(ex => ex.taskId === first.fromTaskId);
  expect(delivery.length).toBeGreaterThan(0);
  const log = store.oracleLogPath(run.runId, armId, first.fromTaskId);
  fs.appendFileSync(log, JSON.stringify({ ...delivery[0], phase: 'rework', answer: 'Later correction' }) + '\n');
  const original = fs.readFileSync(log);
  const child = await createBranch(studio, run.runId, { armId, fromTaskId });
  expect(store.readOracleExchanges(child.runId)).toEqual(delivery.map(ex => ({ ...ex, runId: child.runId })));
  expect(fs.readFileSync(log)).toEqual(original);
}, 30000);

it('copies a verified prefix only and resumes PR numbering, transcripts, scoring and offline verification', async () => {
  const { fake, studio, run, dir, source } = await prepare();
  const files = path.dirname(source.repoDir);
  write(path.join(files, 'raw/task-01.jsonl'), '{"type":"thread.started"}\n');
  write(path.join(files, 'last/task-01.md'), 'Earlier answer');
  write(path.join(files, 'raw/task-02.jsonl'), 'future-leak');
  write(path.join(files, 'last/task-02.md'), 'future-leak');
  write(path.join(dir, 'meta.json'), '{"name":"Source notes"}');
  const before = fingerprint(dir), count = fake.calls.length;
  const state = await createBranch(studio, run.runId, { armId, fromTaskId, decisionOverride: 'Use the daily closing balance.' });
  const repo = state.arms[armId].repoDir, arm = path.dirname(repo);
  expect(state.runId).not.toBe(run.runId);
  expect(state).toMatchObject({ trackId: run.trackId, trackVersion: '0.1.0', trackDigest: run.trackDigest });
  expect(state.branchedFrom).toEqual({ runId: run.runId, armId, fromTaskId, decisionOverrideApplied: true });
  expect(state.sourceVerdictSha256).toBe(readVerdict(root, run.runId).report.verdictSha256);
  expect(state.arms[armId].tasks.map(t => t.status)).toEqual(['passed', 'pending', 'pending']);
  expect(git(repo, ['rev-parse', 'HEAD'])).toBe(source.tasks[0].postCommit);
  expect(git(repo, ['remote'])).toBe('');
  expect(git(repo, ['branch', '--list'])).toBe('* main');
  expect(() => git(repo, ['cat-file', '-t', source.tasks[1].postCommit!])).toThrow();
  expect(readForge(path.join(arm, 'forge')).pullRequests).toHaveLength(1);
  expect(fs.readFileSync(path.join(arm, 'last/task-01.md'), 'utf8')).toBe('Earlier answer');
  expect(fs.readFileSync(path.join(arm, 'raw/task-01.jsonl'), 'utf8')).toContain('thread.started');
  expect(fs.existsSync(path.join(arm, 'last/task-02.md'))).toBe(false);
  expect(fs.existsSync(path.join(arm, 'raw/task-02.jsonl'))).toBe(false);
  expect(fs.existsSync(path.join(studio.store.runDir(state.runId), 'meta.json'))).toBe(false);
  expect(studio.store.readEvents(state.runId, 0).every(e => e.runId === state.runId && ['task-01', 'onboarding'].includes(e.taskId!))).toBe(true);
  const ex = studio.store.readOracleExchanges(state.runId);
  expect(ex.length).toBeGreaterThan(0);
  expect(ex.every(e => e.runId === state.runId && e.taskId === 'task-01')).toBe(true);
  const result = await studio.executeRun(state.runId);
  expect(result.status, result.error ?? '').toBe('completed');
  expect(result.arms[armId].tasks.map(t => t.prNumber)).toEqual([1, 2, 3]);
  expect(result.arms[armId].tasks[0].postCommit).toBe(source.tasks[0].postCommit);
  const calls = fake.calls.slice(count).filter(c => !c.outputSchemaPath);
  expect(calls).toHaveLength(2);
  expect(calls[0].prompt).toContain('Use the daily closing balance.');
  expect(calls[1].prompt).not.toContain('Use the daily closing balance.');
  const { report } = readVerdict(root, state.runId);
  expect(report.provenance?.branchedFrom).toEqual(state.branchedFrom);
  expect(report.provenance?.trust).toBe('custom_or_modified');
  expect(report.provenance?.deviations).toContain('branch_decision_override');
  expect(report.arms[armId].oracle.exchanges.filter(e => e.channel === 'decision_override')).toHaveLength(1);
  expect(report.autoApprovedCount).toBe(1);
  for (const locale of ['en', 'ja', 'ko', 'es', 'de', 'zh-CN']) {
    const report = fs.readFileSync(path.join(studio.store.runDir(state.runId), 'verdict', 'REPORT.' + locale + '.md'), 'utf8');
    expect(report).toContain(run.runId);
    expect(report).toContain('Use the daily closing balance.');
  }
  const archive = path.join(root, 'branch.tar.gz');
  exportBundle(root, result.runId, archive);
  expect(await verifyBundle(archive)).toMatchObject({ status: 'VERIFIED' });
  expect(fingerprint(dir)).toBe(before);
}, 30000);

it('uses an explicit correction when the original escalation repeats and never changes the parent', async () => {
  const { fake, studio, run, dir } = await prepare();
  const before = fingerprint(dir);
  const child = await createBranch(studio, run.runId, { ...first, decisionOverride: productAnswer });
  expect(studio.store.readOracleExchanges(child.runId)).toHaveLength(0);
  const end = await studio.executeRun(child.runId);
  expect(end.status, end.error ?? '').toBe('completed');
  expect(fake.answers.at(-1)).toBe(productAnswer);
  const verdict = readVerdict(root, child.runId).report;
  expect(verdict.autoApprovedCount).toBe(0);
  expect(verdict.arms[armId].oracle.exchanges).toMatchObject([
    { question, answer: productAnswer, channel: 'decision_override' }, { question, decisionClass: 'escalate_to_human' },
    { question, answer: productAnswer, channel: 'branch_reply' }]);
  expect(fingerprint(dir)).toBe(before);
}, 30000);

it('uses pinned packages even after removal, accepts interrupted evidence and never borrows sibling history', async () => {
  installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  const parent = await studio.executeRun(studio.createRun({ ...runInput, arms: [armId, 'fixture-alpha'] }).runId);
  const id = parent.runId;
  fs.rmSync(path.join(root, 'workflows/custom/fixture-alpha'), { recursive: true });
  parent.status = 'running'; parent.finishedAt = null; parent.hasVerdict = false;
  parent.arms['fixture-alpha'].status = 'running';
  studio.store.saveState(parent);
  const before = fingerprint(studio.store.runDir(id));
  const child = await createBranch(studio, id, { armId: 'fixture-alpha', fromTaskId: 'task-03' });
  expect(child.branchedFrom?.decisionOverrideApplied).toBe(false);
  expect(child.workflowPins).toEqual(parent.workflowPins);
  expect(Object.keys(child.arms)).toEqual(['fixture-alpha']);
  expect((await studio.executeRun(child.runId)).hasVerdict).toBe(true);
  expect(fingerprint(studio.store.runDir(id))).toBe(before);
}, 90000);

it('checks the same onboarding, task order and graded inputs before branching or replaying a later task', async () => {
  const { fake, studio, run } = await prepare();
  const { replayTask } = await import('../src/engine/replay.js');
  const calls = fake.calls.length;
  const check = async (change: (state: typeof run) => void) => {
    const state = structuredClone(run);
    change(state);
    studio.store.saveState(state);
    try {
      await expect(createBranch(studio, run.runId, { armId, fromTaskId })).rejects.toThrow();
      await expect(replayTask(studio, run.runId, { arm: armId, task: fromTaskId }, {
        turnRunner: fake.run,
      })).rejects.toThrow();
      expect(fake.calls).toHaveLength(calls);
      expect(fs.existsSync(path.join(root, 'debug-replays'))).toBe(false);
      expect(fs.readdirSync(studio.store.runsRoot)).toEqual([run.runId]);
    } finally { studio.store.saveState(run); }
  };
  await check(state => { delete state.arms[armId].onboarding.checkpointSha256; });
  await check(state => { state.arms[armId].tasks[2].taskId = 'task-04'; });
  await check(state => { state.arms[armId].tasks[1].order = 1; });
  await check(state => { state.profile.name = 'Unrecorded profile'; });
  await check(state => { state.config.autoApproveEscalations = false; });
  await check(state => { state.arms[armId].tasks[2].headSha = 'f'.repeat(40); });
  expect(readVerdict(root, run.runId).report.runId).toBe(run.runId);
}, 20000);

it('rejects active parents, mismatched sets, modified checkpoints, altered receipts and linked transcripts without publishing a child', async () => {
  const { studio, run, source } = await prepare(), id = run.runId;
  const start = () => createBranch(studio, id, { armId, fromTaskId });
  const active = vi.spyOn(studio, 'isActive').mockReturnValue(true);
  await expect(start()).rejects.toThrow(/stop/);
  active.mockRestore();
  await expect(createBranch(studio, id, { armId, fromTaskId: 'task-99' })).rejects.toThrow(/checkpoint/);
  for (const file of ['checkpoints/forge-after-onboarding.json', 'checkpoints/forge-after-task-01.json', 'forge/receipts/1.json', 'prompts/task-01.txt']) {
    const dest = path.join(path.dirname(source.repoDir), file);
    const original = fs.readFileSync(dest);
    const mode = fs.statSync(dest).mode & 0o777;
    fs.chmodSync(dest, 0o600);
    fs.writeFileSync(dest, '{}');
    await expect(start()).rejects.toThrow();
    fs.writeFileSync(dest, original);
    fs.chmodSync(dest, mode);
  }
  const alternate = path.join(source.repoDir, '.git/objects/info/alternates');
  write(alternate, path.join(root, 'outside') + '\n');
  await expect(start()).rejects.toThrow(/Git|checkpoint/i);
  fs.unlinkSync(alternate);
  expect(fs.readdirSync(studio.store.runsRoot)).toEqual([id]);
  const raw = path.join(path.dirname(source.repoDir), 'raw/task-01.jsonl');
  fs.rmSync(raw, { force: true });
  fs.symlinkSync(studio.store.statePath(id), raw);
  await expect(start()).rejects.toThrow();
  fs.appendFileSync(path.join(studio.trackDir(run.trackId), 'tickets/1.md'), ' ');
  await expect(start()).rejects.toThrow(/original evaluation set/);
  expect(fs.readdirSync(studio.store.runsRoot)).toEqual([id]);
}, 20000);

it.each(['  ', '/Users/example/.codex', 'API_KEY=bad', '\x1b[H', 'a'.repeat(32769)])('rejects unsafe or empty corrections %#', value => {
  expect(branchOptions.safeParse({ ...first, decisionOverride: value }).success).toBe(false);
});

it('provides an origin-protected CLI/API action with source, Live and pair links', async () => {
  const { studio, run, dir } = await prepare(), id = run.runId;
  const server = createStudioServer(root, { orchestrator: studio }).server;
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = String((server.address() as AddressInfo).port);
  const origin = 'http://127.0.0.1:' + port, route = origin + '/api/runs/' + id + '/branch-resume';
  const before = fingerprint(dir);
  try {
    const post = (body: unknown, type: string, source = origin) => fetch(route, {
      method: 'POST', body: JSON.stringify(body), headers: { origin: source, 'content-type': type } });
    expect((await post(first, 'application/json', 'https://example.invalid')).status).toBe(403);
    expect((await post(first, 'text/plain')).status).toBe(415);
    expect((await post({ ...first, extra: true }, 'application/json')).status).toBe(400);
    const command = (args: string[]) => agentCommand(['branch-resume', id, '--port', port, ...args], Readable.from([productAnswer]), root) as Promise<any>;
    await expect(command(['--arm', armId])).rejects.toThrow();
    const result = await command(['--arm', armId, '--from-task', 'task-01', '--decision-override', '-']);
    expect(result.branchedFrom).toEqual({ runId: id, ...first, decisionOverrideApplied: true });
    expect(result.links.live).toContain(result.runId);
    expect(result.links.compare).toContain('against=' + id);
    await vi.waitFor(() => expect(studio.store.loadState(result.runId)?.hasVerdict).toBe(true), { timeout: 14000 });
    expect(fingerprint(dir)).toBe(before);
  } finally { server.closeAllConnections(); server.close(); }
}, 30000);

it('does not turn a branch correction into a question when neither arm requested clarification', async () => {
  const manifest = path.join(root, 'tracks', runInput.trackId, 'exam.json');
  const data = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  data.tasks[0].expectsOwnerDecision = true;
  write(manifest, JSON.stringify(data));
  const studio = new ScriptedCodex().studio(root);
  const parent = await studio.executeRun(studio.createRun(runInput).runId);
  expect(studio.store.readOracleExchanges(parent.runId)).toEqual([]);
  const child = await createBranch(studio, parent.runId, { ...first, decisionOverride: productAnswer });
  const done = await studio.executeRun(child.runId);
  expect(done.status, done.error ?? '').toBe('completed');
  const arm = readVerdict(root, child.runId).report.arms[armId];
  expect(arm.oracle.exchanges).toMatchObject([{ channel: 'decision_override', answer: productAnswer }]);
  expect(arm.metrics).toMatchObject({ necessaryClarificationRate: 0, unnecessaryQuestions: 0 });
  expect(arm.delivery.taskResults[first.fromTaskId].observation?.asked).toBe(false);
}, 30_000);

it('reaps a dead prune owner while branching under the parent lock', async () => {
  const { studio, run, dir } = await prepare();
  const lock = path.join(dir, '.owner.lock');
  write(path.join(lock, 'owner'), JSON.stringify({ pid: 2147483646, token: crypto.randomUUID() }));
  const child = await createBranch(studio, run.runId, first);
  expect(child.runId).not.toBe(run.runId);
  expect(fs.existsSync(lock)).toBe(false);
});

it('P2 review replays a keyed branch after a crash before state publication', async () => {
  const { reserveBranch } = await import('../src/engine/branch.js');
  const { hashBuffer } = await import('../src/core/hash.js');
  const { studio, run } = await prepare();
  const key = '4ffc7f21-49ac-43d3-907e-9faeb33c221c';
  const id = run.trackId + '-branch-' + hashBuffer('branch/' + run.runId + '/' + key).slice(0, 32);
  const dir = studio.store.runDir(id);
  write(path.join(dir, 'arms', armId, 'repo', 'partial.txt'), 'interrupted');
  write(path.join(dir, 'events.jsonl'), 'copied before state publication');
  write(path.join(dir, 'state.json'), '{');
  await expect(reserveBranch(studio, run.runId, first, key)).rejects.toThrow();
  expect(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).toBe('{');
  fs.unlinkSync(path.join(dir, 'state.json'));
  const child = await reserveBranch(studio, run.runId, first, key);
  expect(child).toMatchObject({ created: true, state: { runId: id } });
  expect(fs.existsSync(path.join(dir, 'arms', armId, 'repo', 'partial.txt'))).toBe(false);
  expect(await reserveBranch(studio, run.runId, first, key)).toMatchObject({ created: false, state: { runId: id } });
  await expect(reserveBranch(studio, run.runId, { armId, fromTaskId }, key)).rejects.toThrow();
}, 60000);

it('forwards a debug interrupt through pinned readiness before any turn', async () => {
  const { fake, studio, run } = await prepare();
  const { replayTask } = await import('../src/engine/replay.js');
  const { BenchOrchestrator } = await import('../src/engine/orchestrator.js');
  const calls = fake.calls.length;
  let forwarded: AbortSignal | undefined;
  vi.spyOn(BenchOrchestrator.prototype, 'checkPinnedTools').mockImplementation(async (_state, signal?: AbortSignal) => {
    forwarded = signal;
    process.emit('SIGTERM', 'SIGTERM');
    signal?.throwIfAborted();
  });
  await expect(replayTask(studio, run.runId, { arm: armId, task: fromTaskId }, { turnRunner: fake.run })).rejects.toThrow();
  expect(fake.calls).toHaveLength(calls);
  expect(forwarded?.aborted).toBe(true);
});

it('retains ignored mounted assets through checkpoint retry, branching and isolated workflow changes', async () => {
  const { replayTask } = await import('../src/engine/replay.js');
  installFixtures(root, ['fixture-alpha', 'fixture-beta']);
  const original = 'fixture-alpha', replacement = 'fixture-beta';
  write(path.join(root, 'tracks', runInput.trackId, 'seed/.gitignore'), '.guides/\nignored.tmp\n');
  const fake = new ScriptedCodex(), invoke = fake.run;
  let fail = true;
  fake.run = async opts => {
    const answer = await invoke(opts);
    if (opts.prompt.startsWith('# Repository setup')) write(path.join(opts.cwd, 'ignored.tmp'), 'unrelated');
    if (fail && answer.finalMessage.includes('Closes #1')) {
      fs.appendFileSync(path.join(opts.cwd, 'ledger.mjs'), '??');
      fail = false;
    }
    return answer;
  };
  const studio = fake.studio(root);
  const state = await studio.executeRun(studio.createRun({ ...runInput, arms: [original] }).runId, { autoGrade: false });
  const parent = state.arms[original];
  expect(parent.tasks[0].status).toBe('failed');
  const alpha = '.guides/alpha.md', beta = '.guides/beta.md';
  const files = (dir: string, tip = 'HEAD') => git(dir, ['ls-tree', '-r', '--name-only', tip]).split('\n');
  expect.soft(files(parent.repoDir, parent.onboarding.postCommit!)).toContain(alpha);
  expect(files(parent.repoDir)).not.toContain('ignored.tmp');
  const retried = await studio.retryRun(state.runId, { fromCheckpoint: true, autoGrade: false });
  expect(retried.status, retried.error ?? undefined).toBe('completed');
  expect.soft(fs.existsSync(path.join(parent.repoDir, alpha))).toBe(true);
  const child = await createBranch(studio, state.runId, { armId: original, fromTaskId });
  expect.soft(fs.existsSync(path.join(child.arms[original].repoDir, alpha))).toBe(true);
  const replay = await replayTask(studio, state.runId, { arm: original, task: fromTaskId, workflow: replacement }, { turnRunner: fake.run });
  expect(replay.valid, replay.error ?? undefined).toBe(true);
  const repo = path.join(root, replay.output, 'arms', replacement, 'repo');
  expect.soft(files(repo, replay.preCommit!)).toEqual(expect.arrayContaining([alpha, beta]));
  for (const asset of [alpha, beta]) expect.soft(fs.existsSync(path.join(repo, asset))).toBe(true);
}, 30000);

it('blocks a protected workflow mount before writing the ignored asset', async () => {
  installFixtures(root, ['fixture-alpha']);
  const dir = path.join(root, 'tracks', runInput.trackId);
  const file = path.join(dir, 'exam.json'), exam = JSON.parse(fs.readFileSync(file, 'utf8'));
  exam.protectedPaths.push('.guides/**');
  write(file, JSON.stringify(exam));
  write(path.join(dir, 'seed/.gitignore'), '.guides/\n');
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  expect(() => studio.createRun({ ...runInput, arms: ['fixture-alpha'] })).toThrow();
  // Direct provisioning must also protect the seed if preflight is bypassed.
  const { loadWorkflow } = await import('../src/adapters/declarative.js');
  const adapter = loadWorkflow(path.join(root, 'workflows/custom/fixture-alpha'), 'custom');
  const repoDir = path.join(root, 'arm/repo');
  fs.mkdirSync(repoDir, { recursive: true });
  await expect(adapter.provision({ studioRoot: root, runDir: root, armDir: path.dirname(repoDir), repoDir },
    exam.protectedPaths)).rejects.toThrow(/overlap protected paths/);
  expect(fs.existsSync(path.join(repoDir, '.guides/alpha.md'))).toBe(false);
  expect(fake.calls).toHaveLength(0);
});

it('inherits delivery-only grading policy across branch persistence and dispatch', async () => {
  const studio = new ScriptedCodex().studio(root);
  const parent = studio.createRun({ ...runInput, autoGrade: false, handoffQaEnabled: true, judgeModel: 'gpt-6-luna' });
  await studio.executeRun(parent.runId);
  const launch = vi.spyOn(studio, 'executeRun').mockResolvedValue(parent);
  const { server } = createStudioServer(root, { orchestrator: studio });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  try {
    const response = await fetch(origin + '/api/runs/' + parent.runId + '/branch-resume', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(first) });
    expect(response.status).toBe(201);
    const child = await response.json();
    expect.soft(studio.store.loadState(child.runId)?.autoGrade).toBe(false);
    expect(launch).toHaveBeenCalledWith(child.runId, { autoGrade: false });
  } finally { server.closeAllConnections(); server.close(); }
}, 20000);

it('reprovisions a changed pin under the same workflow ID in the isolated replay only', async () => {
  const { replayTask } = await import('../src/engine/replay.js');
  const { pinWorkflow } = await import('../src/adapters/declarative.js');
  const id = 'fixture-alpha', target = '.guides/alpha.md';
  installFixtures(root, [id]);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, arms: [id], autoGrade: false }).runId);
  const dir = path.join(root, 'workflows/custom', id), file = path.join(dir, 'workflow.json');
  const before = fs.readFileSync(path.join(run.arms[id].repoDir, target), 'utf8');
  const content = 'Revised instructions for this replay.';
  write(path.join(dir, 'guide.md'), content);
  write(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), pin: pinWorkflow(dir) }));
  const replay = await replayTask(studio, run.runId, { arm: id, task: fromTaskId, workflow: id }, { turnRunner: fake.run });
  expect(replay.valid, replay.error ?? undefined).toBe(true);
  const repo = path.join(root, replay.output, 'arms', id, 'repo');
  expect(fs.readFileSync(path.join(run.arms[id].repoDir, target), 'utf8')).toBe(before);
  expect(git(repo, ['show', replay.preCommit + ':' + target])).toBe(content);
}, 20000);

it('stable registry identifiers reject a derived branch ID before writing the child', async () => {
  const { reserveBranch } = await import('../src/engine/branch.js');
  const { hashBuffer } = await import('../src/core/hash.js');
  const { rememberSecret } = await import('../src/core/codex-home.js');
  const { studio, run } = await prepare();
  const key = 'round-trip-branch';
  rememberSecret(run.trackId + '-branch-' + hashBuffer('branch/' + run.runId + '/' + key).slice(0, 32));
  await expect(reserveBranch(studio, run.runId, first, key)).rejects.toThrow(/identifier.*credential/i);
  expect(studio.store.runIds()).toEqual([run.runId]);
}, 20000);

it('passes a verified branch decision to isolated debugging of the corrected task alone', async () => {
  const { replayTask } = await import('../src/engine/replay.js');
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const parent = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const decisionOverride = 'Use daily closing balances.';
  const child = await createBranch(studio, parent.runId, { armId, fromTaskId, decisionOverride });
  await studio.executeRun(child.runId);
  const replay = async (task: string) => {
    fake.calls.length = 0;
    const run = await replayTask(studio, child.runId, { arm: armId, task }, { turnRunner: fake.run });
    expect(run.valid, run.error ?? '').toBe(true);
    const state = JSON.parse(fs.readFileSync(path.join(root, run.output, 'state.json'), 'utf8'));
    expect.soft(fake.calls.some(turn => turn.prompt.includes(decisionOverride))).toBe(task === fromTaskId);
    expect.soft(state.branchedFrom).toEqual(task === fromTaskId ? child.branchedFrom : undefined);
    expect.soft(state.branchDecisionSha256).toBe(task === fromTaskId ? child.branchDecisionSha256 : undefined);
  };
  await replay(fromTaskId);
  await replay('task-03');
  write(path.join(studio.store.runDir(child.runId), 'branch-decision.json'), '{}');
  await expect(replayTask(studio, child.runId, { arm: armId, task: fromTaskId }, { turnRunner: fake.run })).rejects.toThrow(/decision/i);
}, 30000);

it('binds a replacement debug model without inheriting the original judge effort', async () => {
  const { replayTask } = await import('../src/engine/replay.js');
  const { ModelStore } = await import('../src/core/models.js');
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const parent = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false, handoffQaEnabled: true,
    judgeReasoningEffort: 'high' }).runId);
  const model = new ModelStore(root).create({ id: 'medium-only', runner: 'codex-cli', displayName: 'Medium',
    paramsSchema: { type: 'object', properties: { reasoningEffort: { type: 'string', enum: ['medium'], default: 'medium' } } } });
  const run = await replayTask(studio, parent.runId, { arm: armId, task: fromTaskId, model: model.id }, { turnRunner: fake.run });
  expect(run.valid).toBe(true);
  const { config } = JSON.parse(fs.readFileSync(path.join(root, run.output, 'state.json'), 'utf8'));
  expect(config).toMatchObject({ model: model.id, reasoningEffort: 'medium', handoffQaEnabled: false });
  expect(config.judgeReasoningEffort).toBeUndefined();
}, 20000);

// Use separate, unavailable credentials to observe exactly which auxiliary roles would run.
it.each([
  { entry: 'createRun', gate: true, missing: 'policy-owner' },
  { entry: 'createRun', oracle: true, missing: 'policy-owner' },
  { entry: 'createRun', grade: true, missing: 'policy-judge' },
  { entry: 'createRun', grade: true, rubric: false },
  { entry: 'createRun', grade: true, qa: false },
  { entry: 'retry', grade: true, override: false },
  { entry: 'retry', override: true, missing: 'policy-judge' },
  { entry: 'retry', grade: true, suite: false },
  { entry: 'retry', suite: true, missing: 'policy-judge' },
  { entry: 'retry', suite: true, override: false, gate: true },
  { entry: 'retry', grade: true, gate: true, rubric: false },
  { entry: 'retry', gate: true, oracle: true, missing: 'policy-owner' },
  { entry: 'branch-resume', gate: true },
  { entry: 'branch-resume', gate: true, grade: true, missing: 'policy-judge' },
  { entry: 'branch-resume', oracle: true, missing: 'policy-owner' },
  { entry: 'debug-task', gate: true, grade: true },
])('preflight policy matrix %# $entry', async row => {
  const { ModelStore } = await import('../src/core/models.js');
  const { ProfileStore } = await import('../src/core/profiles.js');
  const { accessFindings } = await import('../src/engine/preflight.js');
  const detached = await import('../src/engine/detached.js');
  const { entry, grade = false, gate = false, oracle = false, qa = true, rubric = true, missing, suite, override } = row;
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const models = new ModelStore(root), profiles = new ProfileStore(root);
  const preset = profiles.get('strict-po');
  vi.stubEnv('STUDIO_POLICY_FIXTURE_KEY', undefined);
  for (const id of ['policy-judge', 'policy-owner']) {
    models.create({ id, displayName: id, runner: 'http-adapter', apiKeyEnv: 'STUDIO_POLICY_FIXTURE_KEY',
      endpoint: 'https://policy.invalid/chat', paramsSchema: { type: 'object', properties: {} } });
  }
  profiles.create({ ...preset, id: 'policy', owner: { ...preset.owner, model: 'policy-owner' } });
  const file = path.join(root, 'tracks', runInput.trackId, 'exam.json');
  const exam = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!rubric) { delete exam.graders.handoffQaFile; write(file, JSON.stringify(exam)); }
  const input = { ...runInput, profileId: 'policy', autoGrade: grade, handoffQaEnabled: qa,
    judgeModel: 'policy-judge', oracleEnabled: oracle, skipGate: !gate };
  write(path.join(root, '.codex/auth.json'), '{}\n');
  const host = await import('../src/core/host-requirements.js');
  const executable = host.executable;
  vi.spyOn(host, 'executable').mockImplementation(name => name === 'codex' ? 'fixture-cli' : executable(name));
  const dispatch = vi.spyOn(detached, 'dispatch').mockResolvedValue(undefined);
  const { server } = createStudioServer(root, { orchestrator: studio, detached: true });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    if (entry === 'createRun') {
      const roles = accessFindings(studio, input).filter(f => f.detail.startsWith('policy-')).map(f => f.detail);
      expect(roles).toEqual(missing ? [missing] : []);
      if (!missing) {
        const run = await studio.executeRun(studio.createRun(input).runId);
        expect(studio.store.loadState(run.runId)).toMatchObject({ autoGrade: grade, hasVerdict: grade,
          optionalChecks: { handoffQa: 'skipped' } });
      }
      return;
    }
    const state = studio.createRun({ ...input, skipGate: true, autoGrade: false });
    if (entry !== 'retry') await studio.executeRun(state.runId);
    const parent = studio.store.loadState(state.runId)!;
    parent.autoGrade = grade;
    parent.config.skipGate = !gate;
    parent.gateStatus = gate ? 'PASS' : 'SKIPPED';
    if (entry === 'retry') {
      parent.status = parent.arms[armId].status = 'failed';
      if (suite !== undefined) {
        const suiteId = parent.suiteId = crypto.randomUUID();
        write(studio.store.suitePath(suiteId), JSON.stringify({ suiteId, autoGrade: suite, parallel: 1, runIds: [parent.runId] }));
      }
    }
    studio.store.saveState(parent);
    if (entry === 'debug-task') {
      const { replayTask } = await import('../src/engine/replay.js');
      const replay = await replayTask(studio, parent.runId, { arm: armId, task: fromTaskId }, { turnRunner: fake.run });
      const saved = JSON.parse(fs.readFileSync(path.join(root, replay.output, 'state.json'), 'utf8'));
      expect(saved).toMatchObject({ status: 'completed', hasVerdict: false, config: { handoffQaEnabled: false } });
      return;
    }
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/runs/' + parent.runId + '/' + entry;
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry === 'retry' ? { full: true, autoGrade: override } : first) });
    const body = await response.json();
    expect(response.status, JSON.stringify(body.findings ?? body.code)).toBe(missing ? 400 : entry === 'retry' ? 202 : 201);
    expect(dispatch).toHaveBeenCalledTimes(missing ? 0 : 1);
    if (missing) {
      expect(body.findings).toContainEqual({ code: 'credentials_missing', detail: missing });
      expect(studio.store.runIds()).toEqual([parent.runId]);
      return;
    }
    // Consume the worker's exact arguments in process with the scripted runner.
    const [, id, action, options] = dispatch.mock.calls[0];
    const expected = override ?? suite ?? grade;
    expect(id).toBe(body.runId);
    expect(action).toBe(entry === 'retry' ? 'retry' : 'start');
    expect(options?.autoGrade).toBe(expected);
    if (action === 'retry') await studio.retryRun(id, options);
    else await studio.executeRun(id, options);
    // A retry override controls this attempt without changing the stored launch policy.
    expect(studio.store.loadState(id)).toMatchObject({ status: 'completed', autoGrade: grade, hasVerdict: expected });
  } finally { server.closeAllConnections(); server.close(); }
}, 20000);

it('launch consistency checks sibling tools before retrying with automatic repairs', async () => {
  installFixtures(root, ['fixture-cli']);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const input = { ...runInput, arms: [armId, 'fixture-cli'], reworkEnabled: true, maxReworkRounds: 1 };
  await studio.checkLaunchTools(input);
  const state = studio.createRun(input);
  state.status = state.arms[armId].status = 'failed';
  state.arms['fixture-cli'].status = 'completed';
  studio.store.saveState(state);
  const dir = studio.store.runDir(state.runId), before = fingerprint(dir);
  fs.unlinkSync(path.join(root, 'tool-input/setup-demo'));
  await studio.checkRetryTools(state.runId, { skipRework: true });
  await studio.checkRetryTools(state.runId, { autoGrade: false });
  await expect(studio.checkRetryTools(state.runId)).rejects.toMatchObject({ armId: 'fixture-cli' });
  await expect(studio.retryRun(state.runId)).rejects.toMatchObject({ armId: 'fixture-cli' });
  expect(fake.calls).toHaveLength(0);
  expect(fingerprint(dir)).toBe(before);
});

it('launch consistency validates the signed suffix decision before resetting its workspace', async () => {
  const { studio, run, fake } = await prepare();
  const child = await createBranch(studio, run.runId, { ...first, decisionOverride: productAnswer });
  child.status = child.arms[armId].status = 'failed';
  studio.store.saveState(child);
  const dir = studio.store.runDir(child.runId);
  write(path.join(dir, 'branch-decision.json'), '{}');
  const before = fingerprint(dir);
  fake.calls.length = 0;
  await expect(studio.checkRetryTools(child.runId, { full: true })).rejects.toThrow(/decision/i);
  await expect(studio.retryRun(child.runId, { full: true })).rejects.toThrow(/decision/i);
  expect(fake.calls).toHaveLength(0);
  expect(fingerprint(dir)).toBe(before);
});

it('launch consistency supplies a signed correction to repair without a second audit entry', async () => {
  makeTrack(root, 1, true);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const parent = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const decisionOverride = 'Use daily closing balances.';
  const child = await createBranch(studio, parent.runId, { ...first, decisionOverride });
  await studio.executeRun(child.runId);
  const report = await studio.grade(child.runId, { runRework: true, maxReworkRounds: 1 });
  const repairs = fake.calls.filter(c => c.prompt.includes('# Rework Task'));
  expect(repairs).toHaveLength(1);
  expect(repairs[0].prompt).toContain(decisionOverride);
  expect(report.arms[armId].oracle.exchanges.filter(e => e.channel === 'decision_override')).toHaveLength(1);
});

it('launch consistency copies only the retained task attempt into a branch', async () => {
  const fake = new ScriptedCodex('human'), original = fake.run;
  fake.run = async opts => {
    const turn = await original(opts);
    if (fake.scenario === 'human' && turn.finalMessage.includes('Closes #1')) {
      fs.appendFileSync(path.join(opts.cwd, 'ledger.mjs'), '??');
    }
    return turn;
  };
  const studio = fake.studio(root), { store } = studio;
  const { runId } = studio.createRun({ ...runInput, autoApproveEscalations: true, autoGrade: false });
  expect((await studio.executeRun(runId)).status).toBe('failed');
  const events = (id: string) => store.readEvents(id, 0).filter(e => e.taskId === first.fromTaskId);
  expect(JSON.stringify(events(runId))).toContain('auto_approve');
  fake.scenario = 'complete';
  const done = await studio.retryRun(runId, { fromCheckpoint: true });
  expect(done.status, done.error ?? '').toBe('completed');
  const child = await createBranch(studio, runId, { armId, fromTaskId });
  expect(events(child.runId)[0].payload).toMatchObject({ status: 'running', attempt: 2 });
  expect(JSON.stringify(events(child.runId))).not.toContain('auto_approve');
  expect(JSON.stringify(events(runId))).toContain('auto_approve');
});

it('launch consistency permits a high-only debug agent without a judge', async () => {
  const { replayTask } = await import('../src/engine/replay.js');
  const { ModelStore } = await import('../src/core/models.js');
  const { studio, run, fake } = await prepare();
  const model = new ModelStore(root).create({ id: 'high-only', runner: 'codex-cli', displayName: 'High',
    paramsSchema: { type: 'object', properties: { reasoningEffort: { type: 'string', enum: ['high'], default: 'high' } } } });
  fake.scenario = 'complete';
  const replay = await replayTask(studio, run.runId, { arm: armId, task: fromTaskId, model: model.id }, { turnRunner: fake.run });
  expect(replay.valid).toBe(true);
  expect(fake.calls.some(c => c.model === model.id && c.reasoningEffort === 'high')).toBe(true);
});

it('launch consistency blocks debug inference without active credentials', async () => {
  const { replayTask } = await import('../src/engine/replay.js');
  const { studio, run, fake } = await prepare();
  fs.rmSync(path.join(root, '.codex/auth.json'), { force: true });
  fake.calls.length = 0;
  await expect(replayTask(studio, run.runId, { arm: armId, task: fromTaskId }, { turnRunner: fake.run }))
    .rejects.toMatchObject({ findings: expect.arrayContaining([expect.objectContaining({ code: 'credentials_missing' })]) });
  expect(fake.calls).toHaveLength(0);
});

it('launch consistency requires a cleared gate before manual grading', async () => {
  const { canEvaluate } = await import('../src/grader/horizon.js');
  const studio = new ScriptedCodex().studio(root);
  const state = studio.createRun({ ...runInput, skipGate: false });
  state.status = state.arms[armId].status = 'failed';
  studio.store.saveState(state);
  expect.soft(canEvaluate(state)).toBe(false);
  await expect(studio.grade(state.runId)).rejects.toThrow(/before grading/i);
});

it('binds seed mode identity to suite previews and pending executions without changing track digests', async () => {
  const { planSuite } = await import('../src/engine/suite.js');
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const input = { trackIds: [runInput.trackId], arms: [armId], dryRun: true };
  const plan = await planSuite(studio, input);
  expect(plan.eligibleRuns).toBe(1);
  const pending = studio.createRun(runInput);
  const seed = path.join(studio.trackDir(runInput.trackId), 'seed/ledger.mjs');
  fs.chmodSync(seed, 0o755);
  const next = await planSuite(studio, input);
  expect(next.matrix[0].trackDigest).toBe(plan.matrix[0].trackDigest);
  expect.soft(next.planDigest).not.toBe(plan.planDigest);
  await expect.soft(planSuite(studio, { ...input, expectedPlanDigest: plan.planDigest })).rejects.toThrow();
  await expect(studio.executeRun(pending.runId)).rejects.toThrow();
  expect(fake.calls).toHaveLength(0);
});

it('retains explicit parameters for the implicit suite model only', async () => {
  const { planSuite } = await import('../src/engine/suite.js');
  const studio = new ScriptedCodex().studio(root);
  const modelParams = { reasoningEffort: 'low' };
  const input = { trackIds: [runInput.trackId], arms: [armId], modelParams, dryRun: true };
  const plan = await planSuite(studio, input);
  expect(plan.matrix[0].config.modelParams).toEqual(modelParams);
  const axis = await planSuite(studio, { ...input, modelIds: plan.dimensions.modelIds });
  expect(axis.matrix[0].config.modelParams).toBeUndefined();
});

it('rejects a coerced duplicate arm key in saved launch metadata', () => {
  installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun({ ...runInput, arms: [armId, 'fixture-alpha'] });
  write(studio.store.statePath(run.runId), JSON.stringify({ ...run, config: { ...run.config, arms: [armId, [armId]] } }));
  expect(studio.store.loadState(run.runId)).toBeNull();
});

it('uses chained branch corrections independently during rework and isolated debugging', async () => {
  const { replayTask } = await import('../src/engine/replay.js');
  makeTrack(root, 2, true);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const parent = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const a = await createBranch(studio, parent.runId, { ...first, decisionOverride: 'Use closing balances.' });
  await studio.executeRun(a.runId);
  const b = await createBranch(studio, a.runId, { armId, fromTaskId, decisionOverride: 'Use quarterly totals.' });
  await studio.executeRun(b.runId);
  await studio.grade(b.runId, { runRework: true, maxReworkRounds: 1 });
  const repairs = fake.calls.filter(c => c.prompt.includes('# Rework Task'));
  expect(repairs).toHaveLength(2);
  expect.soft(repairs[0].prompt).toContain('Use closing balances.');
  expect(repairs[1].prompt).toContain('Use quarterly totals.');
  expect(repairs[1].prompt).not.toContain('Use closing balances.');
  fake.calls.length = 0;
  await replayTask(studio, b.runId, { arm: armId, task: first.fromTaskId }, { turnRunner: fake.run });
  expect(fake.calls.some(c => c.prompt.includes('Use closing balances.'))).toBe(true);
  expect(fake.calls.some(c => c.prompt.includes('Use quarterly totals.'))).toBe(false);
}, 60000);

it.each(['first launch', 'retained repair prefix'])('validates corrections before modifying a branch on %s', async stage => {
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const parent = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false, reworkEnabled: true, maxReworkRounds: 1 }).runId);
  const child = await createBranch(studio, parent.runId, { ...first, decisionOverride: productAnswer });
  const dir = studio.store.runDir(child.runId);
  if (stage !== 'first launch') {
    const state = await studio.executeRun(child.runId);
    state.status = state.arms[armId].status = 'failed';
    studio.store.saveState(state);
  }
  fake.calls.length = 0;
  write(path.join(dir, 'branch-decision.json'), '{}');
  const before = fingerprint(dir);
  if (stage === 'first launch') await expect.soft(studio.executeRun(child.runId)).rejects.toThrow(/decision/i);
  else await expect.soft(studio.retryRun(child.runId, { autoGrade: true })).rejects.toThrow(/decision/i);
  expect.soft(fingerprint(dir)).toBe(before);
  expect(fake.calls).toHaveLength(0);
});

it('projects retry tools without automatic grading when a cancelled sibling remains', async () => {
  installFixtures(root, ['fixture-cli']);
  const studio = new ScriptedCodex().studio(root);
  const input = { ...runInput, arms: [armId, 'fixture-cli'], reworkEnabled: true, maxReworkRounds: 1 };
  await studio.checkLaunchTools(input);
  const state = studio.createRun(input);
  state.status = state.arms[armId].status = state.arms['fixture-cli'].status = 'cancelled';
  studio.store.saveState(state);
  fs.unlinkSync(path.join(root, 'tool-input/setup-demo'));
  await studio.checkRetryTools(state.runId, { armId });
  await expect(studio.checkRetryTools(state.runId)).rejects.toMatchObject({ armId: 'fixture-cli' });
});

it('projects retry access without a judge for a retained integrity failure', async () => {
  const { ModelStore } = await import('../src/core/models.js');
  const detached = await import('../src/engine/detached.js');
  installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  vi.stubEnv('MISSING_JUDGE_KEY', undefined);
  const judge = new ModelStore(root).create({ id: 'retry-judge', displayName: 'Retry judge', runner: 'http-adapter',
    endpoint: 'https://policy.invalid/chat', apiKeyEnv: 'MISSING_JUDGE_KEY', paramsSchema: { type: 'object', properties: {} } });
  const state = studio.createRun({ ...runInput, arms: [armId, 'fixture-alpha'], judgeModel: judge.id, handoffQaEnabled: true });
  state.status = state.arms[armId].status = state.arms['fixture-alpha'].status = 'failed';
  state.integrityFailures = ['fixture-alpha/task-01: protected files changed'];
  studio.store.saveState(state);
  const dispatch = vi.spyOn(detached, 'dispatch').mockResolvedValue(undefined);
  const { server } = createStudioServer(root, { orchestrator: studio, detached: true });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/runs/' + state.runId + '/retry';
    const retry = (body: object) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) });
    expect((await retry({})).status).toBe(409);
    expect((await retry({ armId: 'fixture-alpha' })).status).toBe(409);
    expect((await retry({ full: true })).status).toBe(400);
    expect((await retry({ armId })).status).toBe(202);
    expect(dispatch).toHaveBeenCalledOnce();
  } finally { server.closeAllConnections(); server.close(); }
});

it('replays with resolved mounts despite an unavailable environment catalog', async () => {
  const { replayTask } = await import('../src/engine/replay.js');
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const state = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  vi.stubEnv('DAYTWOBENCH_CATALOG_DIR', path.join(root, 'missing'));
  const result = await replayTask(studio, state.runId, { arm: armId, task: fromTaskId }, { turnRunner: fake.run });
  expect(result.valid).toBe(true);
});

it('isolates Git-aware acceptance fixtures from inherited catalog mounts', async () => {
  const { gitAwareRun } = await import('./bench-fixture.js');
  vi.stubEnv('DAYTWOBENCH_TRACKS_DIR', path.join(root, 'missing'));
  vi.stubEnv('DAYTWOBENCH_CATALOG_DIR', path.join(root, 'unrelated'));
  expect((await gitAwareRun(root, 'seatbelt')).status).toBe('completed');
});

it.each([true, false])('discards obsolete oracle exchanges at the reset publication boundary (full: %s)', async full => {
  const { studio, run, source } = await prepare();
  const { store } = studio;
  const prefix = store.readOracleExchanges(run.runId);
  expect(prefix.length).toBeGreaterThan(0);
  store.recordOracleExchange({ ...prefix[0], taskId: fromTaskId });
  source.tasks[1].status = 'failed';
  source.status = run.status = 'failed';
  store.saveState(run);
  const save = store.saveState.bind(store);
  let interrupted = false;
  const crash = vi.spyOn(store, 'saveState').mockImplementation(state => {
    save(state);
    if (!interrupted && state.status === 'running' && state.resumedFrom?.length) {
      interrupted = true;
      throw new Error('Interrupted immediately after publishing the retry');
    }
  });
  try { await studio.retryRun(run.runId, { full, fromCheckpoint: !full }); }
  finally { crash.mockRestore(); }
  expect(interrupted).toBe(true);
  expect(store.loadState(run.runId)?.arms[armId].tasks[1].startedAt).toBeNull();
  expect(store.readOracleExchanges(run.runId, armId)).toEqual(full ? [] : prefix);
}, 30000);

it('preserves absolute trace operands in an inherited delivery prefix', async () => {
  const { inspectTraces } = await import('../src/grader/task-traces.js');
  const { studio, run, source } = await prepare();
  const repo = source.repoDir;
  const events = [
    { type: 'file_read', path: repo + '/ledger.mjs' },
    { type: 'file_read', path: repo + '-other/secret.txt' },
    { type: 'command_execution', command: 'cat "' + repo + '/notes.md"', exit_code: 0 },
    { type: 'file_change', changes: [{ path: repo + '/ledger.mjs' }] },
  ].map(item => ({ type: 'item.completed', item }));
  const raw = events.map(e => JSON.stringify(e)).join('\n') + '\n' +
    '{"type":"turn.completed"}\n'.repeat(source.tasks[0].turns);
  const log = path.join(path.dirname(repo), 'raw/task-01.jsonl');
  write(log, raw);
  const child = await createBranch(studio, run.runId, { armId, fromTaskId });
  const arm = child.arms[armId];
  expect(inspectTraces(path.dirname(arm.repoDir), arm).metrics).toMatchObject(
    { filesRead: 2, uniqueFilesRead: 2, filesEdited: 1 });
  expect(fs.readFileSync(log, 'utf8')).toBe(raw);
}, 30000);

it('records corrected questions without another escalation when the PO is disabled', async () => {
  const manifest = path.join(root, 'tracks', runInput.trackId, 'exam.json');
  const data = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  data.tasks[0].expectsOwnerDecision = true;
  write(manifest, JSON.stringify(data));
  const fake = new ScriptedCodex('human'), studio = fake.studio(root);
  const parent = await studio.executeRun(studio.createRun({ ...runInput, oracleEnabled: false, autoApproveEscalations: true }).runId);
  const child = await createBranch(studio, parent.runId, { ...first, decisionOverride: productAnswer });
  const done = await studio.executeRun(child.runId);
  expect(done.status, done.error ?? '').toBe('completed');
  expect(fake.answers.at(-1)).toBe(productAnswer);
  const verdict = readVerdict(root, child.runId).report;
  const arm = verdict.arms[armId];
  expect(verdict.autoApprovedCount).toBe(0);
  expect(arm.metrics?.necessaryClarificationRate).toBe(1);
  expect(arm.metrics?.humanReplies).toBe(0);
  expect(arm.metrics?.oracleQuestions).toBe(0);
  const archive = path.join(root, 'corrected.tar.gz');
  exportBundle(root, child.runId, archive);
  expect((await verifyBundle(archive)).status).toBe('VERIFIED');
  expect(arm.delivery.taskResults[first.fromTaskId].observation?.asked).toBe(true);
}, 30000);

it('counts onboarding additions and deletions even when they balance', async () => {
  write(path.join(root, 'tracks', runInput.trackId, 'seed/old.txt'), 'Existing file');
  const fake = new ScriptedCodex(), original = fake.run;
  fake.run = async opts => {
    if (opts.prompt.startsWith('# Repository setup')) {
      fs.renameSync(path.join(opts.cwd, 'old.txt'), path.join(opts.cwd, 'new.txt'));
    }
    return original(opts);
  };
  const studio = fake.studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  expect(run.status, run.error ?? '').toBe('completed');
  expect(run.arms[armId].onboarding).toMatchObject({ trackedFilesAdded: 1, trackedFilesDeleted: 1 });
}, 30000);

it('keeps queued sibling evidence replayable after a single arm retry', async () => {
  const { cancelQueued } = await import('../src/engine/detached.js');
  installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun({ ...runInput, arms: [armId, 'fixture-alpha'] });
  const suiteId = run.suiteId = crypto.randomUUID();
  studio.store.saveState(run);
  write(studio.store.suitePath(suiteId), JSON.stringify({ suiteId, runIds: [run.runId], parallel: 1, autoGrade: true }));
  expect(await cancelQueued(studio, run)).toBe(true);
  const done = await studio.retryRun(run.runId, { armId });
  expect.soft(done.arms['fixture-alpha'].unstarted).toBe(true);
  const archive = path.join(root, 'partial.tar.gz');
  exportBundle(root, run.runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED' });
}, 30000);

it('inherits valid oracle records before a torn final rework line', async () => {
  const { studio, run } = await prepare();
  const log = studio.store.oracleLogPath(run.runId, armId, first.fromTaskId);
  const records = studio.store.readOracleExchanges(run.runId).filter(e => e.taskId === first.fromTaskId);
  fs.appendFileSync(log, JSON.stringify({ ...records[0], phase: 'rework' }) + '\n{"phase":"rew');
  const branch = await createBranch(studio, run.runId, { armId, fromTaskId });
  expect(studio.store.readOracleExchanges(branch.runId)).toEqual(records.map(e => ({ ...e, runId: branch.runId })));
  fs.appendFileSync(log, '\n');
  await expect(createBranch(studio, run.runId, { armId, fromTaskId })).rejects.toThrow();
}, 30000);

it('rebases quoted repository prefixes and shell separators without changing sibling paths', async () => {
  const { studio, run, source } = await prepare();
  const commands = (p: string) => ['cat "' + p + '"/ledger.mjs', 'tool --path=' + p + '/file', 'echo hi;' + p + '/script',
    'cat ' + source.repoDir + '-other/file', "cat '" + p + "'/notes.md"];
  const log = (p: string) => path.join(path.dirname(p), 'raw/task-01.jsonl');
  write(log(source.repoDir), commands(source.repoDir).map(command =>
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command, exit_code: 0 } })).join('\n'));
  const branch = await createBranch(studio, run.runId, { armId, fromTaskId });
  const repo = branch.arms[armId].repoDir;
  expect(fs.readFileSync(log(repo), 'utf8').split('\n').map(s => JSON.parse(s).item.command)).toEqual(commands(repo));
}, 30000);

it('audits an owner escalation answered by a branch correction', async () => {
  const { studio, run } = await prepare();
  const child = await createBranch(studio, run.runId, { ...first, decisionOverride: productAnswer });
  const end = await studio.executeRun(child.runId);
  expect(end.status).toBe('completed');
  const entries = studio.store.readOracleExchanges(child.runId);
  expect(entries.filter(e => e.channel === 'branch_reply')).toMatchObject([{ question, answer: productAnswer }]);
  const archive = path.join(root, 'corrected.tar.gz');
  exportBundle(root, child.runId, archive);
  expect((await verifyBundle(archive)).status).toBe('VERIFIED');
}, 30000);

it('pins the full question digest alongside the branch display text', async () => {
  const { hashBuffer } = await import('../src/core/hash.js');
  const { correctionForTask } = await import('../src/engine/branch-decision.js');
  const { studio, run } = await prepare();
  const prior = studio.store.readOracleExchanges(run.runId).filter(e => e.taskId === first.fromTaskId).at(-1)!;
  const text = 'Review /home/example/data ' + 'x'.repeat(33000);
  studio.store.recordOracleExchange({ ...prior, question: text });
  const child = await createBranch(studio, run.runId, { ...first, decisionOverride: productAnswer });
  const saved = correctionForTask(studio.store, child, armId, first.fromTaskId);
  expect(saved).toMatchObject({ question: text.replace('/home/example', '~').slice(0, 32768), questionSha256: hashBuffer(text) });
}, 30000);

it('inherits past an interrupted repair append followed by another repair', async () => {
  const { studio, run } = await prepare();
  const log = studio.store.oracleLogPath(run.runId, armId, first.fromTaskId);
  const records = studio.store.readOracleExchanges(run.runId).filter(e => e.taskId === first.fromTaskId);
  const repair = { ...records[0], phase: 'rework' };
  const line = JSON.stringify(repair);
  fs.appendFileSync(log, line + '\n' + line.slice(0, -8) + '\n' + line + '\n');
  const child = await createBranch(studio, run.runId, { armId, fromTaskId });
  expect(studio.store.readOracleExchanges(child.runId)).toEqual(records.map(e => ({ ...e, runId: child.runId })));
  fs.appendFileSync(log, JSON.stringify({ ...repair, runId: 'other' }) + '\n');
  await expect(createBranch(studio, run.runId, { armId, fromTaskId })).rejects.toThrow();
}, 30000);

it('inherits the recorded trace root after moving a workspace', async () => {
  const { fake, run, source } = await prepare();
  const log = (repo: string) => path.join(path.dirname(repo), 'raw/task-01.jsonl');
  const trace = (repo: string) => [
    { type: 'file_read', path: repo + '/ledger.mjs' },
    { type: 'file_change', changes: [{ path: repo + '/docs.md' }] },
    { type: 'command_execution', command: 'cat "' + repo + '/ledger.mjs"' },
    { type: 'file_read', path: source.repoDir + '-other/foreign' },
  ].map(item => JSON.stringify({ type: 'item.completed', item })).join('\n');
  write(log(source.repoDir), trace(source.repoDir));
  const moved = root + '-moved';
  fs.renameSync(root, moved);
  root = moved;
  const child = await createBranch(fake.studio(moved), run.runId, { armId, fromTaskId });
  const repo = child.arms[armId].repoDir;
  expect(fs.readFileSync(log(repo), 'utf8')).toBe(trace(repo));
}, 30000);

it.each(['pending', 'cancelled'])('corrects the latest unanswered question after an earlier reply (%s)', async mode => {
  const { studio, run, source } = await prepare();
  const pending = { id: crypto.randomUUID(), question: 'Which currency applies?', source: 'native_tool' as const,
    timestamp: new Date().toISOString() };
  const task = source.tasks[0];
  task.pendingQuestion = pending;
  studio.store.publishStepStatus(run, armId, task, { pendingQuestion: pending });
  if (mode === 'cancelled') {
    delete task.pendingQuestion;
    studio.store.publishStepStatus(run, armId, task);
  }
  const child = await createBranch(studio, run.runId, { ...first, decisionOverride: productAnswer });
  const { correctionForTask } = await import('../src/engine/branch-decision.js');
  expect(correctionForTask(studio.store, child, armId, first.fromTaskId)?.question).toBe(pending.question);
}, 30000);

it('rejects a branch from a stale reviewed parent inside the owner lock', async () => {
  const { studio, run } = await prepare();
  const body = { armId, fromTaskId, expectedParentDigest: 'a'.repeat(64) };
  await expect(createBranch(studio, run.runId, body)).rejects.toMatchObject({ status: 409 });
});

it('keeps a stranded rework question out of the delivery correction', async () => {
  const studio = new ScriptedCodex('human').studio(root);
  const parent = studio.createRun({ ...runInput, autoApproveEscalations: true });
  const run = await studio.executeRun(parent.runId, { autoGrade: false });
  const source = run.arms[armId];
  const { awaitHumanReply } = await import('../src/oracle/human-inbox.js');
  const { correctionForTask } = await import('../src/engine/branch-decision.js');
  const controller = new AbortController();
  const task = source.tasks[0];
  const wait = awaitHumanReply(studio.store, run, armId, task.taskId,
    { source: 'native_tool', question: 'Only for repair?' }, controller.signal, { phase: 'rework' });
  try {
    const pending = studio.store.loadState(run.runId)!.arms[armId].tasks[0].pendingQuestion;
    expect.soft(pending).toMatchObject({ phase: 'rework' });
    expect.soft(studio.store.readEvents(run.runId, 1)[0].payload).toMatchObject({ pendingQuestion: { phase: 'rework' } });
    const child = await createBranch(studio, run.runId, { ...first, decisionOverride: productAnswer });
    expect.soft(correctionForTask(studio.store, child, armId, task.taskId)?.question).toBe(question);
    // Legacy pending objects have no phase. The surrounding event still identifies the repair.
    const legacy = studio.store.loadState(run.runId)!;
    Reflect.deleteProperty(legacy.arms[armId].tasks[0].pendingQuestion!, 'phase');
    studio.store.saveState(legacy);
    const next = await createBranch(studio, run.runId, { ...first, decisionOverride: productAnswer });
    expect(correctionForTask(studio.store, next, armId, task.taskId)?.question).toBe(question);
  } finally {
    controller.abort();
    await expect(wait).rejects.toThrow('cancelled');
  }
}, 30000);

it('pins the latest cancelled delivery question in detail and rejects stale correction digests', async () => {
  const { studio, run, source } = await prepare();
  const { hashBuffer } = await import('../src/core/hash.js');
  const pending = { id: crypto.randomUUID(), question: 'Which currency applies?', source: 'native_tool' as const,
    timestamp: new Date().toISOString() };
  studio.store.publishStepStatus(run, armId, source.tasks[0], { pendingQuestion: pending });
  studio.store.publishStepStatus(run, armId, source.tasks[0]);
  const { server } = createStudioServer(root, { orchestrator: studio });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/runs/' + run.runId;
    const detail = await (await fetch(url)).json();
    const digest = hashBuffer(pending.question);
    expect.soft(detail.branchTargets ?? []).toContainEqual({ armId, taskId: first.fromTaskId,
      question: pending.question, questionSha256: digest, unanswered: true });
    const request = { ...first, decisionOverride: productAnswer, expectedParentDigest: detail.parentDigest };
    const response = await fetch(url + '/branch-resume', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...request, expectedQuestionSha256: hashBuffer(question) }) });
    expect.soft(response.status).toBe(409);
    const current = { ...request, expectedQuestionSha256: digest };
    const child = await createBranch(studio, run.runId, current);
    const { correctionForTask } = await import('../src/engine/branch-decision.js');
    expect(correctionForTask(studio.store, child, armId, first.fromTaskId)).toMatchObject({ questionSha256: digest });
  } finally { server.closeAllConnections(); server.close(); }
}, 30000);

it('restores ignored provision outputs on checkpoint retry and branching without repeating onboarding', async () => {
  const id = 'fixture-cli';
  installFixtures(root, [id]);
  write(path.join(root, 'tracks', runInput.trackId, 'seed/.gitignore'), 'setup-result.txt\n');
  const fake = new ScriptedCodex();
  const run = fake.run;
  let fail = true;
  fake.run = async opts => {
    if (!opts.outputSchemaPath && !opts.prompt.startsWith('# Repository setup') && fail) {
      fail = false;
      throw new Error('Paused after onboarding');
    }
    return run(opts);
  };
  const studio = fake.studio(root);
  const input = { ...runInput, arms: [id], autoGrade: false };
  await studio.checkLaunchTools(input);
  const parent = await studio.executeRun(studio.createRun(input).runId, { autoGrade: false });
  const source = parent.arms[id], setup = (repo: string) => path.join(repo, 'setup-result.txt');
  expect(source.onboarding.status).toBe('passed');
  expect(fs.existsSync(setup(source.repoDir))).toBe(true);
  const resumed = await studio.retryRun(parent.runId, { fromCheckpoint: true });
  expect(resumed.arms[id].onboarding.postCommit).toBe(source.onboarding.postCommit);
  expect.soft(fs.existsSync(setup(source.repoDir))).toBe(true);
  const child = await createBranch(studio, parent.runId, { armId: id, fromTaskId });
  const executed = await studio.executeRun(child.runId, { autoGrade: false });
  expect(executed.arms[id].tasks[0].postCommit).toBe(resumed.arms[id].tasks[0].postCommit);
  expect.soft(fs.existsSync(setup(executed.arms[id].repoDir))).toBe(true);
  expect(fake.calls.filter(c => c.prompt.startsWith('# Repository setup'))).toHaveLength(1);
}, 60000);

it('records protected changes during checkpoint setup for offline replay', async () => {
  const id = 'fixture-cli';
  installFixtures(root, [id]);
  fs.writeFileSync(path.join(root, 'tool-input/setup-demo'), '#!/bin/sh\n' +
    'if [ "$1" = init ] && grep -q task1 ledger.mjs; then echo changed > mock-services/payments.mjs; fi\n');
  const fake = new ScriptedCodex(), run = fake.run;
  fake.run = async opts => {
    if (!opts.outputSchemaPath && opts.prompt.includes('Summarize active balances')) throw new Error('Pause second task');
    return run(opts);
  };
  const studio = fake.studio(root);
  const input = { ...runInput, arms: [id], autoGrade: false };
  await studio.checkLaunchTools(input);
  const parent = await studio.executeRun(studio.createRun(input).runId, { autoGrade: false });
  expect(parent.arms[id].tasks[0].status).toBe('passed');
  expect(parent.arms[id].tasks[1].status).toBe('failed');
  const resumed = await studio.retryRun(parent.runId, { fromCheckpoint: true });
  expect(resumed.arms[id].protectedViolations).toContain('mock-services/payments.mjs');
  expect(resumed.integrityFailures).toEqual([expect.stringContaining('Protected files changed')]);
  await studio.grade(parent.runId, { preserveHandoffQa: true });
  const archive = path.join(root, 'checkpoint.tar.gz');
  exportBundle(root, parent.runId, archive);
  expect(await verifyBundle(archive, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'seatbelt' }))
    .toMatchObject({ status: 'VERIFIED' });
}, 60000);

it('ignores an unpublished suite member without hiding a busy or damaged run', () => {
  const studio = new ScriptedCodex().studio(root);
  const { store } = studio;
  const orphan = studio.createRun(runInput), suiteId = crypto.randomUUID();
  store.saveState({ ...orphan, suiteId });
  expect(store.loadState(orphan.runId)).toBeNull();
  const unused = { active: false, referenced: false };
  expect.soft(store.runUsage('unrelated')).toEqual(unused);
  const current = studio.createRun(runInput);
  store.saveState({ ...current, suiteId });
  write(store.suitePath(suiteId), JSON.stringify({ suiteId, started: true, runIds: [current.runId] }));
  expect.soft(store.runUsage('unrelated')).toEqual(unused);
  expect(store.runUsage(runInput.trackId).active).toBe(true);
  const lock = path.join(store.runDir(orphan.runId), '.run.lock');
  write(lock, String(process.pid));
  expect(store.runUsage('unrelated').active).toBe(true);
  fs.unlinkSync(lock);
  write(store.statePath(orphan.runId), '{');
  expect(store.runUsage('unrelated').active).toBe(true);
});

it('provisions an overridden debug workflow only once per checkout', async () => {
  const { replayTask } = await import('../src/engine/replay.js');
  const id = 'fixture-cli';
  installFixtures(root, [id]);
  fs.writeFileSync(path.join(root, 'tool-input/setup-demo'), '#!/bin/sh\nif [ "$1" = init ]; then mkdir once; fi\n');
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const replay = await replayTask(studio, run.runId, { arm: armId, task: fromTaskId, workflow: id }, { turnRunner: fake.run });
  expect(replay.valid, replay.error ?? undefined).toBe(true);
}, 30000);

it('retires pending questions when a retry resets an arm before task start', async () => {
  const { branchTargets } = await import('../src/engine/branch.js');
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun(runInput);
  const pendingQuestion = { id: crypto.randomUUID(), question, source: 'router', timestamp: new Date().toISOString() };
  studio.store.emitEvent(run.runId, 'task.status', { pendingQuestion }, armId, fromTaskId);
  const preview = () => branchTargets(studio, run).find(t => t.taskId === fromTaskId);
  studio.store.publishRunStatus(run, { retryingArms: ['another'] });
  expect(preview()?.unanswered).toBe(true);
  studio.store.publishRunStatus(run, { retryingArms: [armId] });
  expect(preview()).toMatchObject({ unanswered: false, ticket: true });
});

it('removes only the unpublished replay after failed tool checks', async () => {
  const { fake, studio, run } = await prepare();
  const { replayTask } = await import('../src/engine/replay.js');
  const { BenchOrchestrator } = await import('../src/engine/orchestrator.js');
  const dir = path.join(root, 'debug-replays');
  write(path.join(dir, 'existing', 'data'), 'original');
  vi.spyOn(BenchOrchestrator.prototype, 'checkPinnedTools').mockRejectedValue(new Error('probe failed'));
  await expect(replayTask(studio, run.runId, { arm: armId, task: fromTaskId }, { turnRunner: fake.run }))
    .rejects.toThrow('probe failed');
  expect(fs.readdirSync(dir)).toEqual(['existing']);
}, 30000);

it.each(['missing', 'empty', 'changed'])('blocks prefix inheritance with %s delivery decisions', async mode => {
  const { studio, run } = await prepare();
  const log = studio.store.oracleLogPath(run.runId, armId, first.fromTaskId);
  const records = studio.store.readOracleExchanges(run.runId).filter(e => e.taskId === first.fromTaskId);
  expect(records.length).toBeGreaterThan(0);
  if (mode === 'missing') fs.unlinkSync(log);
  else write(log, mode === 'empty' ? '' : records.map(e => JSON.stringify({ ...e, answer: 'Another answer' })).join('\n') + '\n');
  await expect(createBranch(studio, run.runId, { armId, fromTaskId })).rejects.toThrow(/decision|oracle|exchange/i);
}, 30000);

it('replaces predecessor mounted workflow assets when replaying with a cloned distinct workflow ID', async () => {
  const { replayTask } = await import('../src/engine/replay.js');
  const { cloneWorkflow } = await import('../src/adapters/materialize.js');
  installFixtures(root, ['fixture-alpha']);
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  await cloneWorkflow(root, studio.workflows, 'fixture-alpha', 'fixture-alpha-v2');
  const run = await studio.executeRun(studio.createRun({ ...runInput, arms: ['fixture-alpha'] }).runId, { autoGrade: false });
  const replay = await replayTask(studio, run.runId, { arm: 'fixture-alpha', task: fromTaskId, workflow: 'fixture-alpha-v2' }, { turnRunner: fake.run });
  expect(replay.valid, replay.error ?? undefined).toBe(true);
}, 30000);
