import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initRepoFromSeed } from '../src/core/git.js';
import { canonical, provenance } from '../src/core/provenance.js';
import { isGitOid } from '../src/core/patterns.js';
import { hashBuffer } from '../src/core/hash.js';
import { RunStore } from '../src/core/store.js';
import { emptyUsage, HandoffQaItemSchema, type RunState, type StudioEvent } from '../src/core/types.js';
import { submitReply } from '../src/oracle/human-inbox.js';
import { checkoutPrefix } from '../src/engine/checkpoint.js';
import { loadExamManifest } from '../src/gate/exam-gate.js';
import { matchesHandoff, runBlindHandoffQa } from '../src/grader/handoff-qa.js';
import { makeTrack, productAnswer, result, runInput, ScriptedCodex, write } from './bench-fixture.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-recovery-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('durable JSONL boundaries', () => {
  it.each(['', '\n', '\r\n'])('resumes from the last valid event across two restarts (suffix %#)', suffix => {
    const store = new RunStore(root);
    const first = store.emitEvent('one', 'log', { value: 1 });
    const second = store.emitEvent('one', 'log', { value: 2 });
    const invalid = ['null', 'false', '{}', JSON.stringify({ ...second, seq: -1 }),
      JSON.stringify({ ...second, seq: 7, runId: 'other' }), '{"seq":3'].join('\n');
    const log = store.eventsPath('one');
    fs.appendFileSync(log, invalid + suffix);
    const before = fs.readFileSync(log, 'utf8');
    const restarted = new RunStore(root);
    expect(restarted.readEvents('one', 1)).toEqual([second]);
    expect(restarted.readEvents('one', 0)).toEqual([first, second]);
    expect(restarted.emitEvent('one', 'log', {}).seq).toBe(3);
    expect(fs.readFileSync(log, 'utf8').startsWith(before)).toBe(true);
    const again = new RunStore(root);
    expect(again.emitEvent('one', 'log', {}).seq).toBe(4);
    expect(again.readEvents('one', 4).map(e => e.seq)).toEqual([1, 2, 3, 4]);
    expect(again.emitEvent('two', 'log', {}).seq).toBe(1);
  });

  it('continues the durable sequence when ownership returns to a previous writer', () => {
    const controller = new RunStore(root);
    const worker = new RunStore(root);
    expect(controller.emitEvent('one', 'log', {}).seq).toBe(1);
    const large = '前後'.repeat(48 * 1024);
    expect(worker.emitEvent('one', 'log', large).seq).toBe(2);
    const log = worker.eventsPath('one');
    fs.appendFileSync(log, '\n' + 'x'.repeat(96 * 1024) + '\n{"seq":');
    expect(controller.readEvents('one', 1)).toMatchObject([{ seq: 2, payload: large }]);
    expect(controller.emitEvent('one', 'log', {}).seq).toBe(3);
    expect(worker.emitEvent('one', 'log', {}).seq).toBe(4);
    expect(controller.readEvents('one', 0).map(row => row.seq)).toEqual([1, 2, 3, 4]);
    expect(worker.readEvents('one', 3).map(row => row.seq)).toEqual([2, 3, 4]);
  });

  it('reads complete UTF-8 rows in order across block boundaries without scanning the whole log for a tail', () => {
    const store = new RunStore(root);
    const event = store.emitEvent('one', 'log', {});
    const rows = Array.from({ length: 143 }, (_, i) => ({
      ...event, seq: i + 1, payload: '测🙂'.repeat((i * 1051) % 4096),
    }));
    const contents = rows.map((row, i) => JSON.stringify(row) + (i % 5 ? '\n' : '\r\nnull\n')).join('');
    fs.writeFileSync(store.eventsPath('one'), contents.trimEnd());
    const reads = vi.spyOn(fs, 'readSync');
    const last = store.readEvents('one', 2);
    const bytes = reads.mock.results.reduce((total, read) => total + Number(read.value), 0);
    reads.mockRestore();
    expect(last).toEqual(rows.slice(-2));
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(Buffer.byteLength(contents) / 10);
    for (const tail of [0, 1, 11, 97, rows.length, rows.length + 2]) {
      expect(store.readEvents('one', tail)).toEqual(rows.slice(-tail));
    }
  });

  it('does not advance the event sequence when a write is refused', () => {
    const store = new RunStore(root);
    store.emitEvent('one', 'log', {});
    const link = path.join(root, 'link');
    fs.linkSync(store.eventsPath('one'), link);
    expect(() => store.emitEvent('one', 'log', {})).toThrow();
    fs.unlinkSync(link);
    expect(store.emitEvent('one', 'log', {}).seq).toBe(2);
  });

  it('isolates malformed oracle rows without accepting misfiled or concatenated decisions', () => {
    const store = new RunStore(root);
    const exchange = {
      runId: 'one', armId: 'agent-default', taskId: 'task-01', turn: 1, channel: 'human' as const,
      decisionClass: 'human_reply' as const, confidence: 'high' as const, question: 'Which?', answer: 'A',
      citedAdrIds: [], usage: emptyUsage(), elapsedMs: 2, timestamp: new Date().toISOString(),
    };
    store.recordOracleExchange(exchange);
    fs.appendFileSync(store.oracleLogPath('one', 'agent-default', 'task-01'),
      ['null', '{}', JSON.stringify({ ...exchange, armId: 'other' }),
        JSON.stringify({ ...exchange, channel: 'auto_approve' }),
        JSON.stringify({ ...exchange, decisionClass: 'auto_approved' }), '{"question":'].join('\n'));
    const next = new RunStore(root);
    next.recordOracleExchange({ ...exchange, turn: 2 });
    expect(next.readOracleExchanges('one')).toEqual([exchange, { ...exchange, turn: 2 }]);
  });
});

it('never advertises a status when its snapshot cannot be saved', () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const state = studio.createRun(runInput);
  const { store } = studio;
  const arm = state.arms['agent-default'];
  const original = store.statePath(state.runId);
  const other = path.join(root, 'second-link');
  const before = fs.readFileSync(original);
  fs.linkSync(original, other);
  const listener = vi.fn();
  store.on('event', listener);
  state.status = 'running';
  arm.status = 'running';
  arm.tasks[0].status = 'running';
  for (const publish of [
    () => store.publishRunStatus(state),
    () => store.publishArmStatus(state, arm),
    () => store.publishStepStatus(state, arm.armId, arm.tasks[0]),
  ]) expect(publish).toThrow(/regular evidence file/);
  expect(listener).not.toHaveBeenCalled();
  expect(store.readEvents(state.runId)).toEqual([]);
  expect(fs.readFileSync(other)).toEqual(before);
});

it.each([['onboarding', 'onboarding'], ['human', 'task-01']] as const)(
  'persists each status before notifying readers during %s decisions', async (scenario, stepId) => {
    makeTrack(root);
    const studio = new ScriptedCodex(scenario).studio(root);
    const { store } = studio;
    const observer = new RunStore(store.runsRoot);
    const { runId } = studio.createRun(runInput);
    const armId = 'agent-default';
    const observed: { event: StudioEvent; state: RunState | null }[] = [];
    store.on('event', (event: StudioEvent) => {
      if (event.type.endsWith('.status')) observed.push({ event, state: observer.loadState(runId) });
    });
    const execution = studio.executeRun(runId);
    try {
      const waiting = () => observed.find(({ event }) => event.taskId === stepId &&
        (event.payload as { status: string }).status === 'awaiting_human');
      await vi.waitFor(() => expect(waiting()).toBeDefined(), { timeout: 8000 });
      const arm = waiting()!.state!.arms[armId];
      const pending = (stepId === 'onboarding' ? arm.onboarding : arm.tasks[0]).pendingQuestion;
      expect(pending?.id).toBeTruthy();
      expect(waiting()!.event.payload).toEqual({ status: 'awaiting_human', pendingQuestion: pending });
      expect(submitReply(observer, runId, armId, stepId, productAnswer, pending!.id)).toBe(true);
      expect((await execution).status).toBe('completed');
    } finally {
      if (studio.isActive(runId)) studio.cancelRun(runId);
      await execution;
    }
    const events = observer.readEvents(runId, 0).filter(e => e.type.endsWith('.status'));
    expect(events).toEqual(observed.map(row => row.event));
    for (const { event, state } of observed) {
      expect(event.runId).toBe(runId);
      const arm = state!.arms[armId];
      const step = event.taskId === 'onboarding' ? arm.onboarding : arm.tasks[0];
      const record = event.type === 'run.status' ? state! : event.type === 'arm.status' ? arm : step;
      expect(event.armId).toBe(event.type === 'run.status' ? undefined : armId);
      expect(event.payload).toMatchObject({ status: record.status });
      if (event.type === 'task.status') expect(['onboarding', 'task-01']).toContain(event.taskId);
      else expect(event.taskId).toBeUndefined();
    }
    const payloads = (type: StudioEvent['type']) => events.filter(event => event.type === type).map(e => e.payload);
    expect(payloads('run.status')).toEqual([{ status: 'running' }, { status: 'grading' },
      { status: 'completed', hasVerdict: true }]);
    expect(payloads('arm.status')).toEqual([{ status: 'onboarding' }, { status: 'running' }, { status: 'completed' }]);
    const task = observer.loadState(runId)!.arms[armId].tasks[0];
    expect(payloads('task.status')).toContainEqual({ status: 'running', attempt: 1 });
    expect(payloads('task.status').at(-1)).toEqual({ status: 'passed', elapsedMs: task.elapsedMs,
      usage: task.usage, oracleTurns: task.oracleTurns, error: null });
  });

it('accepts only complete canonical Git object IDs', () => {
  for (const width of [40, 64]) expect(isGitOid('a'.repeat(width))).toBe(true);
  for (const value of [null, 42, ['a'.repeat(40)], 'g'.repeat(40), '0'.repeat(39), 'a'.repeat(65)]) {
    expect(isGitOid(value)).toBe(false);
  }
});

it('rejects every intermediate object ID width before touching the checkout', () => {
  const target = path.join(root, 'target');
  const source = path.join(root, 'source');
  fs.mkdirSync(target);
  fs.mkdirSync(path.join(source, '.git'), { recursive: true });
  for (let width = 41; width < 64; width++) {
    expect(() => checkoutPrefix(target, source, 'b'.repeat(width))).toThrow('Checkpoint verification failed');
    expect(fs.readdirSync(target)).toEqual([]);
  }
});

it('keeps the environment fingerprint reproducible when Git version discovery is unavailable', () => {
  const track = loadExamManifest(makeTrack(root));
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun(runInput);
  vi.stubEnv('PATH', path.join(root, 'empty'));
  const { fingerprint, ...facts } = provenance(run, track, studio.store.runDir(run.runId), root).environment;
  expect(facts.git).toBe('unknown');
  expect(fingerprint).toBe(hashBuffer(canonical(facts)));
});

describe('blind grading response boundaries', () => {
  const answer = { id: 'q', answer: 'Here.', citations: ['entry.txt:1'] };
  const score = { id: 'q', matchedFacts: ['Here'], missedFacts: [], forbiddenHits: [], passed: true, rationale: 'OK' };
  const goodAnswer = JSON.stringify({ answers: [answer] });
  const goodScore = JSON.stringify({ scores: [score] });
  async function grade(answers: string, scores: string, unavailable?: 'Answer' | 'Judge', minCitations = 1) {
    const srcRepoDir = path.join(root, 'source');
    const seed = path.join(root, 'seed');
    write(path.join(seed, 'entry.txt'), 'Here.\nThere.\n');
    const headCommit = initRepoFromSeed(seed, srcRepoDir);
    answers = answers.replaceAll('<short>', headCommit.slice(0, 9)).replaceAll('<full>', headCommit);
    const judgeRunner = vi.fn(async () => ({ ...result(scores), ok: unavailable !== 'Judge' }));
    const output = await runBlindHandoffQa({
      codexHome: root, model: 'agent', judgeModel: 'judge', workDir: path.join(root, 'work'), headCommit, srcRepoDir,
      qaItems: [HandoffQaItemSchema.parse({ id: 'q', question: 'Where?', semanticFacts: ['Here'], requireCitations: true, minCitations })],
      answerRunner: async () => ({ ...result(answers), ok: unavailable !== 'Answer' }), judgeRunner,
    });
    return { output, judgeRunner };
  }

  it.each(['429', 'empty'])('retries a transient handoff answer on %s and charges both attempts', async mode => {
    const { withBackoffPolicy } = await import('../src/core/backoff.js');
    const seed = path.join(root, 'seed'), srcRepoDir = path.join(root, 'source');
    write(path.join(seed, 'entry.txt'), 'Here.\n');
    const headCommit = initRepoFromSeed(seed, srcRepoDir);
    const wait = vi.fn(async () => {});
    let calls = 0;
    const output = await withBackoffPolicy({ wait }, () => runBlindHandoffQa({
      codexHome: root, model: 'agent', judgeModel: 'judge', workDir: path.join(root, 'work'), headCommit, srcRepoDir,
      qaItems: [HandoffQaItemSchema.parse({ id: 'q', question: 'Where?', semanticFacts: ['Here'], requireCitations: true, minCitations: 1 })],
      answerRunner: async () => ++calls === 1 ? { ...result(''), ok: false, status: mode === '429' ? 429 : undefined }
        : result(goodAnswer), judgeRunner: async () => result(goodScore),
    }));
    expect(output.passed).toBe(1);
    expect(wait).toHaveBeenCalledOnce();
    expect(output.requests.answer).toEqual(result('', 'thread', 2).usage);
    expect(output.usage).toEqual(result('', 'thread', 3).usage);
  });

  it('records an exhausted empty answer stream as unavailable without calling the judge', async () => {
    const { withBackoffPolicy } = await import('../src/core/backoff.js');
    const wait = vi.fn(async () => {});
    const { output, judgeRunner } = await withBackoffPolicy({ wait }, () => grade('', goodScore));
    expect(output).toMatchObject({ unavailable: 'answer-failed', usage: result('', 'thread', 4).usage });
    expect(judgeRunner).not.toHaveBeenCalled();
    expect(wait).toHaveBeenCalledTimes(3);
  });

  it.each(['{"private-message":', 'null', '{"answers":{}}', goodAnswer.replace('["entry.txt:1"]', '[null]'),
    JSON.stringify({ answers: [answer, answer] }), JSON.stringify({ answers: [{ ...answer, id: 'another' }] })])(
    'rejects malformed or ambiguous answers before asking a judge (%#)', async malformed => {
      const { output, judgeRunner } = await grade(malformed, goodScore);
      expect(judgeRunner).not.toHaveBeenCalled();
      expect(output).toMatchObject({ passed: 0, total: 1, usage: result('').usage });
      expect(output.scores[0].rationale).toMatch(/answer.*parse error/i);
      expect(JSON.stringify(output)).not.toContain('private-message');
    });

  it.each(['{"private-message":', '', '{"scores":42}', goodScore.replace('true', '"false"'),
    JSON.stringify({ scores: [score, score] }), JSON.stringify({ scores: [] })])(
    'preserves citations and usage while failing invalid judgments closed (%#)', async malformed => {
      const { output } = await grade(goodAnswer, malformed);
      expect(output).toMatchObject({ passed: 0, total: 1, citationValidityRate: 1, usage: result('', 'thread', 2).usage });
      expect(output.scores[0].rationale).toMatch(/judge.*parse error/i);
      expect(output.scores[0].missedFacts).toEqual(['Here']);
      expect(JSON.stringify(output)).not.toContain('private-message');
    });

  it.each(['Answer', 'Judge'] as const)('does not trust a valid body after a failed %s turn', async stage => {
    const { output, judgeRunner } = await grade(goodAnswer, goodScore, stage);
    expect(judgeRunner).toHaveBeenCalledTimes(stage === 'Answer' ? 0 : 1);
    expect(output.passed).toBe(0);
    expect(output.scores[0].rationale).toBe(stage + ' unavailable.');
  });

  it.each(['missedFacts', 'forbiddenHits'])('rejects an affirmative judgment that also reports %s', async key => {
    const contradiction = JSON.stringify({ scores: [{ ...score, [key]: ['Unmet condition'] }] });
    const { output } = await grade(goodAnswer, contradiction);
    expect(output.passed).toBe(0);
    expect(output.scores[0].rationale).toMatch(/judge.*parse error/i);
    expect(output.scores[0].validCitations).toEqual(answer.citations);
    expect(output.usage).toEqual(result('', 'thread', 2).usage);
  });

  it.each([
    ['entry.txt:1', './entry.txt:01', 'entry.txt#L1', './/entry.txt#L01-L1'],
    ['<short>:entry.txt:1', '<full>:entry.txt#L1', 'HEAD:entry.txt#L01'],
    ['<full>', '<short>'],
  ])('counts equivalent line and commit spellings once in the citation rationale (%s)', async (...citations) => {
    const { output } = await grade(JSON.stringify({ answers: [{ ...answer, citations }] }), goodScore, undefined, 2);
    expect(output.scores[0].validCitations).toHaveLength(citations.length);
    expect(output.scores[0]).toMatchObject({ passed: false, rationale: expect.stringContaining('(1/2)') });
  });

  it.each([['entry.txt:1', 0], ['  `entry.txt:1`  ', 0], ['entry.txt:2', 1]] as const)(
    'counts distinct normalized citations toward the minimum with %s', async (second, passed) => {
      const citations = ['entry.txt:1', second];
      const { output } = await grade(JSON.stringify({ answers: [{ ...answer, citations }] }), goodScore, undefined, 2);
      expect(output).toMatchObject({ passed, citationValidityRate: 1, scores: [{ citations, validCitations: citations }] });
    });

  it('counts an unqualified citation and its HEAD and OID aliases only once', async () => {
    const citations = ['entry.txt:1', 'HEAD:entry.txt:1', '<short>:entry.txt#L1'];
    const { output } = await grade(JSON.stringify({ answers: [{ ...answer, citations }] }), goodScore, undefined, 2);
    expect(output.scores[0].validCitations).toHaveLength(3);
    expect(output.scores[0]).toMatchObject({ passed: false, rationale: expect.stringContaining('(1/2)') });
  });

  it('does not count case aliases as independent file citations in live or saved answers', async () => {
    const citations = ['entry.txt:1', 'ENTRY.TXT#L1'];
    const { output } = await grade(JSON.stringify({ answers: [{ ...answer, citations }] }), goodScore, undefined, 2);
    const rubric = [HandoffQaItemSchema.parse({ id: 'q', question: 'Where?', semanticFacts: ['Here'],
      requireCitations: true, minCitations: 2 })];
    const source = path.join(root, 'source');
    expect.soft(output.scores[0]).toMatchObject({ passed: false, rationale: expect.stringContaining('(1/2)') });
    expect(matchesHandoff(source, rubric, output)).toBe(true);
    output.passed = 1;
    output.scores[0].passed = true;
    expect(matchesHandoff(source, rubric, output)).toBe(false);
  });

  it('still scores valid structured answers and retains their original citations', async () => {
    const { output } = await grade(goodAnswer, goodScore);
    expect(output).toMatchObject({ passed: 1, total: 1, scores: [{ ...answer, ...score, validCitations: answer.citations }] });
  });
});

it('publishes one reply into an abandoned empty inbox claim', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root), state = studio.createRun(runInput);
  const task = state.arms['agent-default'].tasks[0], id = crypto.randomUUID();
  state.status = 'running';
  task.status = 'awaiting_human';
  task.pendingQuestion = { id, question: 'Which?', source: 'router', timestamp: new Date().toISOString() };
  studio.store.saveState(state);
  const dir = path.join(studio.store.runDir(state.runId), 'human-inbox', id);
  fs.mkdirSync(dir, { recursive: true });
  const answer = (value: string) => submitReply(studio.store, state.runId, 'agent-default', task.taskId, value, id);
  expect(answer('First')).toBe(true);
  expect(answer('Second')).toBe(false);
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'answer.json'), 'utf8'))).toEqual({ answer: 'First' });
});

it('restores a verified checkpoint after the previous Forge database was moved', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex('blocked').studio(root);
  const run = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const arm = run.arms['agent-default'];
  const { verifiedPrefix, restorePoint } = await import('../src/engine/checkpoint.js');
  const dir = path.join(path.dirname(arm.repoDir), 'forge/state');
  const point = verifiedPrefix(arm, 0);
  fs.renameSync(dir, dir + '.archived');
  restorePoint(arm, point);
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'issues.json'), 'utf8'))).toEqual(point.forge);
  restorePoint(arm, verifiedPrefix(arm, 0));
});

it('records protected violations and exports a verdict when initial provisioning fails after mutating a protected file', async () => {
  makeTrack(root);
  const { BenchOrchestrator } = await import('../src/engine/orchestrator.js');
  const { exportBundle } = await import('../src/core/bundle.js');
  const { getAdapter } = await import('../src/adapters/registry.js');
  const adapter = getAdapter('agent-default');
  vi.spyOn(adapter, 'provision').mockImplementationOnce(async ctx => {
    fs.writeFileSync(path.join(ctx.repoDir, 'mock-services/payments.mjs'), 'tampered');
    throw new Error('provisioning failed');
  });
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => new ScriptedCodex().run(opts) });
  const run = await studio.executeRun(studio.createRun(runInput).runId);
  expect(run.hasVerdict).toBe(true);
  expect(run.arms['agent-default'].protectedViolations).toContain('mock-services/payments.mjs');
  expect(run.integrityFailures?.length).toBeGreaterThan(0);
  const archive = path.join(root, 'prov-fail.tar.gz');
  expect(() => exportBundle(root, run.runId, archive)).not.toThrow();
}, 60000);

it('keeps delivery transport and status/activity intact during rework fallback and oracle waits', async () => {
  const trackDir = makeTrack(root);
  const { runStage } = await import('../src/engine/task-runtime.js');
  const { createReworkForge } = await import('../src/forge/runtime.js');
  const { loadExamManifest } = await import('../src/gate/exam-gate.js');
  const { createIsolatedCodexHome } = await import('../src/core/codex-home.js');
  const { readForge } = await import('../src/forge/forge-cli.mjs');
  const manifest = loadExamManifest(trackDir);
  const studio = new ScriptedCodex('blocked').studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  state.agentTransport = 'app-server';
  const arm = state.arms['agent-default'];
  const task = arm.tasks[0];
  task.status = 'passed';
  task.transports = ['app-server'];
  const savedActivity = '2026-01-01T00:00:00.000Z';
  task.lastActivityAt = savedActivity;
  studio.store.saveState(state);
  const runDir = studio.store.runDir(state.runId);
  const armDir = path.join(runDir, 'arms/agent-default');
  const reworkDir = createReworkForge({ studioRoot: root, runDir, armDir, repoDir: arm.repoDir, isolationMode: 'seatbelt' }, readForge(path.join(armDir, 'forge')));
  const codexHome = path.join(root, 'rework-home');
  createIsolatedCodexHome({ targetDir: codexHome, model: state.config.model });
  let statusDuringOracle = '';
  let activityDuringOracle = '';
  await runStage({
    state, store: studio.store, armId: 'agent-default', taskId: task.taskId, manifest, knowledge: '',
    ctx: { studioRoot: root, runDir, armDir, repoDir: arm.repoDir, isolationMode: 'seatbelt' },
    rework: { forge: reworkDir, codexHome, exchanges: [], record() {} },
    dependencies: {
      transport: 'app-server',
      turnRunner: async opts => {
        opts.onEvent?.({ type: 'transport.fallback' });
        await opts.onUserInput?.('Need clarification?');
        return { threadId: null, turns: 1, commands: [], fileChanges: [], warnings: [], usage: {
          inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0,
        }, elapsedMs: 1, finalMessage: 'done', ok: true, timedOut: false, cancelled: false, errors: [],
        exitCode: 0, rawJsonlPath: opts.rawJsonlPath ?? null };
      },
      oracle: {
        ask: async () => {
          statusDuringOracle = task.status;
          activityDuringOracle = task.lastActivityAt ?? '';
          return { answer: 'Proceed.', decisionClass: 'scope_boundary', citedAdrIds: [], confidence: 'high', elapsedMs: 1,
            usage: { inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 } };
        },
      },
    },
  }, {
    initialPrompt: 'fix', ticketText: 'fix',
    rawJsonlPath: path.join(root, 'rw.jsonl'), lastMessagePath: path.join(root, 'rw.md'),
  });
  expect(statusDuringOracle).toBe('passed');
  expect(activityDuringOracle).toBe(savedActivity);
  expect(task.transports).toEqual(['app-server']);
  expect(state.agentTransport).toBe('app-server');
}, 60000);
