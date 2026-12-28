import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readVerdict } from '../src/core/bundle.js';
import { git } from '../src/core/git.js';
import { hashBuffer } from '../src/core/hash.js';
import * as offline from '../src/core/offline.js';
import { emptyProcess } from '../src/core/process.js';
import { ProfileStore } from '../src/core/profiles.js';
import { emptyUsage, parseTurnUsage, type StudioEvent } from '../src/core/types.js';
import { branchTargets, createBranch } from '../src/engine/branch.js';
import { correctionForTask } from '../src/engine/branch-decision.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { parseDelivery, parseLinks } from '../src/forge/forge-cli.mjs';
import { canEvaluate } from '../src/grader/horizon.js';
import * as worker from '../src/grader/worker.js';
import { CodexOwnerOracle } from '../src/oracle/owner-oracle.js';
import { containsClause, nativeBehaviors, TurnSupervisor } from '../src/oracle/turn-supervisor.js';
import { makeTrack, result, runInput, ScriptedCodex } from './bench-fixture.js';
import { installFixtures } from './fixture-workflows.js';

const armId = 'agent-default', taskId = 'task-01';
const request = 'Please approve this plan.';
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-engine-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

// Keep Git, Forge, grading and publication real. Script the isolated fixture checks.
function offlineChecks() {
  vi.spyOn(offline, 'runTrackOffline').mockResolvedValue({ ...emptyProcess, exitCode: 0 });
  const create = worker.graderWorker;
  vi.spyOn(worker, 'graderWorker').mockImplementation((...args) => ({
    ...create(...args),
    runTaskAssertions: async ({ taskId }) => [{ taskId, id: 'ledger', passed: true, message: 'Ready.' }],
    runFaultInjection: async () => [],
  }));
}

describe('retry publication', () => {
  it('keeps both failed arms and their readable verdict when the last migration receipt cannot be saved', async () => {
    makeTrack(root);
    installFixtures(root, ['fixture-alpha']);
    offlineChecks();
    const fake = new ScriptedCodex();
    const studio = new BenchOrchestrator(root, undefined, { turnRunner: async turn => {
      if (turn.rawJsonlPath?.endsWith('/task-01.jsonl')) throw new Error('Delivery failed.');
      return fake.run(turn);
    } });
    const { runId } = studio.createRun({ ...runInput, arms: [armId, 'fixture-alpha'], autoGrade: false });
    const run = await studio.executeRun(runId);
    for (const { onboarding } of Object.values(run.arms)) {
      for (const receipt of [...onboarding.binIntegrityBefore, ...onboarding.binIntegrityAfter]) {
        if (receipt.target.endsWith('/forge-cli.mjs')) receipt.expectedSha256 = receipt.actualSha256 = hashBuffer('old CLI');
      }
    }
    studio.store.saveState(run);
    const verdict = await studio.grade(runId);
    const before = readVerdict(root, runId).state;
    const migration = path.join(path.dirname(run.arms['fixture-alpha'].repoDir), 'forge/cli-migration.json');
    const rename = fs.renameSync;
    const write = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === migration) throw Object.assign(new Error('EACCES writing migration'), { code: 'EACCES' });
      rename(from, to);
    });
    const retried = await studio.retryRun(runId, { fromCheckpoint: true });
    expect(retried.error).toContain('EACCES');
    expect.soft(retried.resumedFrom).toEqual(before.resumedFrom);
    expect.soft(retried.arms).toEqual(before.arms);
    expect(readVerdict(root, runId).report.verdictSha256).toBe(verdict.verdictSha256);
    write.mockRestore();
    const recovered = await fake.studio(root).retryRun(runId, { fromCheckpoint: true, autoGrade: false });
    expect(recovered).toMatchObject({ status: 'completed', hasVerdict: false });
    expect(recovered.resumedFrom?.map(point => point.armId)).toEqual([armId, 'fixture-alpha']);
  });

  it('keeps a whole-run cancellation ungradeable when the pinned executable changed', async () => {
    makeTrack(root);
    const studio = new BenchOrchestrator(root);
    const state = studio.createRun({ ...runInput, skipGate: false });
    state.gateStatus = 'PASS';
    state.harnessRuntimeDigest = hashBuffer('previous executable');
    state.status = 'cancelled';
    studio.settleCancelledArms(state);
    studio.store.saveState(state);
    expect(canEvaluate(state)).toBe(false);
    const retried = await studio.retryRun(state.runId);
    expect(retried.error).toMatch(/pinned agent executable changed/i);
    expect.soft(retried.status).toBe('cancelled');
    expect(canEvaluate(studio.store.loadState(state.runId)!)).toBe(false);
  });
});

describe('delivery markers inside Markdown', () => {
  it.each([
    'See `sample\nPR_BODY: Closes #1` and `other`.',
    'See ``sample\nPR_BODY: Closes #1`` and ``other``.',
    'See ` sample\nPR_BODY: Closes #1 ` and `other`.',
    'See `Closes #1\nCOMMIT_MESSAGE: hidden` and `other`.',
    'See ` Closes #1\nCOMMIT_MESSAGE: hidden ` and `other`.',
    'See `sample\nPR_TITLE: hidden` and `other`.',
    'See [example](rules "first line\nPR_BODY: Closes #1\nend title")',
    "See ![example](rules 'first line\nPR_BODY: Closes #1\nend title')",
    'See [example][rules].\n\n[rules]: /rules "first line\nPR_BODY: Closes #1\nend title"',
  ])('keeps %j inside the original body without inventing a closing link', sample => {
    const body = sample + '\n\nTests passed.';
    const parsed = parseDelivery('PR_TITLE: Fix\nPR_BODY:\n' + body + '\nCOMMIT_MESSAGE: fix: real\nTASK_COMPLETE');
    expect.soft(parsed).toEqual({ title: 'Fix', body, commit: 'fix: real' });
    expect(parseLinks(parsed.body)).toEqual({ linkedIssues: [], closingIssues: [] });
  });

  it.each(['', '\nTASK_COMPLETE'])('does not infer a missing commit by pairing independent code spans before %j', end => {
    for (const suffix of ['', '.']) {
      const body = 'See ` Closes #1\nCOMMIT_MESSAGE: hidden ` and `other`' + suffix;
      const parsed = parseDelivery('PR_BODY: ' + body + end);
      expect.soft(parsed).toMatchObject({ body, commit: '' });
      expect.soft(parseLinks(parsed.body).closingIssues).toEqual([]);
    }
  });

  it('follows pure CommonMark AST boundaries when an unmatched backtick spans into another line', () => {
    const body = 'Handle a stray ` character. Closes #1';
    const commit = 'Handle `input` safely.';
    expect(parseDelivery('PR_BODY: ' + body + '\nCOMMIT_MESSAGE: ' + commit + '\nTASK_COMPLETE'))
      .toMatchObject({ body: body + '\nCOMMIT_MESSAGE: ' + commit, commit: '' });
  });

  it('keeps an earlier commit when the body ends with a sample commit subject', () => {
    const body = 'See ` Closes #1\nCOMMIT_MESSAGE: fix: example ` and `other`';
    expect(parseDelivery('COMMIT_MESSAGE: real\nPR_BODY: ' + body)).toMatchObject({ body, commit: 'real' });
    expect(parseDelivery('PR_BODY: ' + body + '\n\nTests passed.\nTASK_COMPLETE'))
      .toMatchObject({ body: body + '\n\nTests passed.', commit: '' });
  });
});

describe('agent token receipts', () => {
  it.each([[1000, 600, 300], [100, 34, 34], [900, 600, 300]])(
    'charges cumulative progress once at a cap of %i for receipts of %i and %i', async (cap, first, second) => {
      makeTrack(root);
      offlineChecks();
      const fake = new ScriptedCodex();
      const stopped: boolean[] = [];
      const studio = new BenchOrchestrator(root, undefined, {
        supervisor: { classify: async () => ({ intent: 'completed', question: '', usage: emptyUsage() }) },
        turnRunner: async turn => {
          const reply = await fake.run(turn);
          let total = 0;
          if (turn.rawJsonlPath?.endsWith('/task-01.jsonl')) {
            for (const tokens of [first, second]) {
              turn.onEvent!({ type: 'turn.started' });
              turn.onUsageProgress!(total += tokens);
              stopped.push(turn.abortSignal!.aborted);
              turn.onEvent!({ type: 'turn.completed', usage: { input_tokens: tokens } });
            }
          }
          return { ...reply, usage: parseTurnUsage({ input_tokens: total }) };
        },
      });
      const { runId } = studio.createRun({ ...runInput, maxTotalTokens: cap, autoGrade: false });
      const arm = (await studio.executeRun(runId)).arms[armId];
      const exhausted = first + second >= cap;
      expect.soft(stopped).toEqual([false, exhausted]);
      expect.soft(arm.exitReason).toBe(exhausted ? 'budget_exceeded' : undefined);
      expect(arm.tasks[0].usage.totalTokens).toBe(first + second);
    });

  it('starts a new cumulative counter after an agent receipt and keeps the prior charge', async () => {
    makeTrack(root);
    const stopped: boolean[] = [];
    const studio = new BenchOrchestrator(root, undefined, {
      supervisor: { classify: async () => ({ intent: 'needs_continue', question: '', usage: emptyUsage() }) },
      turnRunner: async turn => {
        const usage = { input_tokens: turn.controllerTurn === 1 ? 600 : 400 };
        turn.onUsageProgress!(usage.input_tokens);
        stopped.push(turn.abortSignal!.aborted);
        turn.onEvent!({ type: 'turn.completed', usage });
        return { ...result('Reviewing.'), usage: parseTurnUsage(usage) };
      },
    });
    const { runId } = studio.createRun({ ...runInput, autoGrade: false, maxTotalTokens: 1000 });
    const arm = (await studio.executeRun(runId)).arms[armId];
    expect(stopped).toEqual([false, true]);
    expect(arm).toMatchObject({ exitReason: 'budget_exceeded', onboarding: { usage: { totalTokens: 1000 } } });
  });

  it('keeps completed receipts when a native owner answer trips the budget mid-attempt', async () => {
    makeTrack(root);
    const studio = new BenchOrchestrator(root, undefined, {
      transport: 'app-server',
      oracle: { ask: async () => ({ answer: 'Yes.', decisionClass: 'scope_boundary', confidence: 'high',
        usage: parseTurnUsage({ input_tokens: 600 }), elapsedMs: 1, citedAdrIds: [] }) },
      turnRunner: async turn => {
        turn.onUsageProgress!(300);
        turn.onEvent!({ type: 'turn.completed', usage: { input_tokens: 300 } });
        turn.onUsageProgress!(400);
        await turn.onUserInput!('Show totals?');
        throw new Error('The stage should have stopped during the owner call.');
      },
    });
    const { runId } = studio.createRun({ ...runInput, maxTotalTokens: 1000, autoGrade: false });
    const arm = (await studio.executeRun(runId)).arms[armId];
    expect(arm).toMatchObject({ exitReason: 'budget_exceeded', onboarding: {
      usage: { totalTokens: 300 }, oracleUsage: { totalTokens: 600 },
    } });
  });
});

async function cancelQuestion(question: string) {
  makeTrack(root);
  const fake = new ScriptedCodex();
  const studio = new BenchOrchestrator(root, undefined, { transport: 'app-server', turnRunner: async turn => {
    if (turn.rawJsonlPath?.endsWith('/task-01.jsonl')) await turn.onUserInput!(question);
    return fake.run(turn);
  } });
  const { runId } = studio.createRun({ ...runInput, oracleEnabled: false, autoGrade: false });
  let visible: string | undefined;
  studio.store.on('event', (event: StudioEvent) => {
    if (event.type !== 'task.status') return;
    const pending = studio.store.loadState(runId)!.arms[armId].tasks[0].pendingQuestion;
    if (pending) {
      visible = pending.question;
      studio.cancelRun(runId);
    }
  });
  const state = await studio.executeRun(runId);
  expect(state.status).toBe('cancelled');
  expect(branchTargets(studio, state)[0].unanswered).toBe(true);
  return { studio, state, visible };
}

describe('branch decision history', () => {
  it('preserves the Markdown indentation of a cancelled native question through a correction', async () => {
    const question = '    Show totals.\n\n' + request;
    const { studio, state, visible } = await cancelQuestion(question);
    const questionSha256 = hashBuffer(question);
    expect.soft(visible).toBe(question);
    expect.soft(branchTargets(studio, state)[0]).toMatchObject({ question, questionSha256 });
    const decisionOverride = 'Please clarify the proposed change.';
    const child = await createBranch(studio, state.runId, { armId, fromTaskId: taskId,
      expectedQuestionSha256: questionSha256, decisionOverride });
    expect(correctionForTask(studio.store, child, armId, taskId)).toMatchObject({ question, questionSha256 });
    offlineChecks();
    const fake = new ScriptedCodex();
    const answers: string[] = [];
    const replay = new BenchOrchestrator(root, undefined, { human: async () => 'New answer.', turnRunner: async turn => {
      if (!turn.blind) {
        answers.push(await turn.onUserInput!(question));
        answers.push(await turn.onUserInput!(question.trimStart()));
      }
      return fake.run(turn);
    } });
    expect((await replay.executeRun(child.runId)).status).toBe('completed');
    expect(answers).toEqual([decisionOverride, 'New answer.']);
  });

  it('retires a cancelled question at the saved checkpoint reset even before the retry event', async () => {
    const { studio, state } = await cancelQuestion('Show totals?');
    const { store } = studio;
    const save = store.saveState.bind(store);
    vi.spyOn(store, 'saveState').mockImplementation(run => {
      save(run);
      if (run.status === 'running' && run.resumedFrom?.length) throw new Error('Interrupted after reset.');
    });
    const retried = await studio.retryRun(state.runId, { fromCheckpoint: true });
    expect(retried.error).toBe('Interrupted after reset.');
    expect(branchTargets(studio, store.loadState(state.runId)!)[0]).toMatchObject({ unanswered: false, ticket: true });
  });

  it('inherits unchanged decisions after a workspace move and still rejects edited answers', async () => {
    const old = path.join(root, 'old'), moved = path.join(root, 'new');
    makeTrack(old, 2);
    offlineChecks();
    const fake = new ScriptedCodex(), studio = fake.studio(old);
    const state = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
    const { runId } = state;
    const question = 'Update ' + path.join(state.arms[armId].repoDir, 'ledger.mjs') + '?';
    studio.store.recordOracleExchange({
      runId, armId, taskId, turn: 1, channel: 'human', question, answer: 'Yes.', phase: 'delivery',
      decisionClass: 'human_reply', citedAdrIds: [], confidence: 'high', elapsedMs: 0, usage: emptyUsage(),
      timestamp: new Date().toISOString(),
    });
    const report = await studio.grade(runId);
    expect(report.arms[armId].oracle.exchanges[0].question).toBe(question.replace(old, '.'));
    fs.renameSync(old, moved);
    const next = fake.studio(moved);
    const options = { armId, fromTaskId: 'task-02' };
    const child = await createBranch(next, runId, options);
    expect(next.store.readOracleExchanges(child.runId)).toMatchObject([{ answer: 'Yes.' }]);
    const file = next.store.oracleLogPath(runId, armId, taskId);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Yes.', 'No.'));
    await expect(createBranch(next, runId, options)).rejects.toThrow(/delivery exchanges/i);
  });
});

describe('policy evidence and plan review', () => {
  it.each(['&rsquo;', '&#39;', '&#x2019;'])('keeps a negation using %s across adjacent comments', entity => {
    const negative = 'Don' + entity + 't';
    const policy = negative + '\n<!-- first -->\n<!-- second -->\nallow exports.';
    expect.soft(containsClause(policy, 'allow exports.')).toBe(false);
    expect(containsClause(policy, negative + ' allow exports.')).toBe(true);
  });

  it('retains encoded letters in leading and trailing restrictions without changing verbatim excerpts', () => {
    for (const rule of ['N&#101;ver allow exports.', 'allow exports o&#110;ly for staff.']) {
      expect.soft(containsClause(rule, 'allow exports')).toBe(false);
      expect(containsClause(rule, rule)).toBe(true);
    }
  });

  it.each(['>For admins, ', '>>For admins, ', '> >Under review, '])('retains the scope in %j', prefix => {
    const rule = prefix + 'allow exports.';
    expect.soft(containsClause(rule, 'allow exports.')).toBe(false);
    expect(containsClause(rule, rule)).toBe(true);
  });

  it.each(['[Details](x "Never allow exports.")', '![Details](x "Never allow exports.")', '[Details](<allow exports.>)',
    '[Details](x "Never\nallow exports.")', '[Details][allow exports.]\n\n[allow exports.]: /info'])(
    'excludes metadata in %s from policy evidence', link => {
      const policy = 'Never allow exports. ' + link;
      expect.soft(containsClause(policy, 'allow exports.')).toBe(false);
      expect(containsClause(policy, 'Details')).toBe(true);
    });

  it('keeps entity-encoded labels and adjacent links individually citable', () => {
    const first = '[&#68;etails](x)', second = '[Rule&#115;](y "allow exports.")';
    const policy = first + second;
    for (const excerpt of [first, second, '&#68;etails', 'Rule&#115;']) {
      expect.soft(containsClause(policy, excerpt), excerpt).toBe(true);
    }
    expect(containsClause(policy, 'allow exports.')).toBe(false);
  });

  it('recognizes a request with an emphasized plan and keeps only the original proposal', () => {
    const ask = 'Please approve this __plan__.';
    expect.soft(nativeBehaviors(ask)).toEqual([]);
    expect(nativeBehaviors('- Show totals.\n\n' + ask)).toEqual(['- Show totals.']);
  });

  function route(message: string, behaviors: string[]) {
    git(root, ['init', '-q', '-b', 'main']);
    const supervisor = new TurnSupervisor({
      codexHome: root, workRoot: root, router: new ProfileStore(root).get('strict-po').router,
      runner: async () => result(JSON.stringify({ intent: 'needs_human_or_owner', question: { request, behaviors } })),
    });
    return supervisor.classify({ message, cwd: root });
  }

  it.each([request, '- > Plan', 'I will wait for approval.', '## Release steps'])('rejects %j as the only routed proposal', async behavior => {
    const message = behavior === request ? request : behavior + '\n\n' + request;
    expect(await route(message, [behavior])).toMatchObject({ question: message, planBehaviors: [] });
  });

  it('does not let the router turn a fragment of the approval request into a proposal', async () => {
    expect(await route(request, ['Please approve', 'this plan.'])).toMatchObject({ planBehaviors: [] });
  });

  it('keeps only distinct actions when a router copies a heading without its Markdown markers', async () => {
    const action = 'Show totals.';
    const message = '## Release steps\n\n' + action + '\n\n' + request;
    expect(await route(message, ['Release steps', action, request, action])).toMatchObject({
      question: message, directQuestion: action + '\n' + request, planBehaviors: [action],
    });
  });

  it('does not grant approval from words in a link title that contradict the visible policy', async () => {
    const behavior = 'Allow exports.';
    const oracle = new CodexOwnerOracle({
      codexHome: root, workRoot: root, knowledge: 'Never allow exports. [Details](x "Never allow exports.")', model: 'fixture',
      runner: async () => result(JSON.stringify({ answer: [{ behavior, finding: 'consistent', rule: 'allow exports.' }],
        citedAdrIds: [], confidence: 'high', decisionClass: 'scope_boundary' })),
    });
    expect(await oracle.ask({ runId: 'example', armId, taskId, turn: 1, channel: 'native_tool',
      ticketText: 'Review exports.', question: behavior + '\n' + request })).toMatchObject({
      decisionClass: 'escalate_to_human', incompletePlan: true,
    });
  });

  it.each([
    ['Use __ADR-03__.', ['ADR-03'], 'explicit_adr'],
    ['Use __ADR-99__.', [], 'escalate_to_human'],
  ] as const)('validates emphasized citations in %j against normalized headings', async (answer, citedAdrIds, expected) => {
    const oracle = new CodexOwnerOracle({
      codexHome: root, workRoot: root, knowledge: '## __ADR-03__\n\nDo not allow exports.', model: 'fixture',
      runner: async () => result(JSON.stringify({ answer, citedAdrIds, confidence: 'high',
        decisionClass: citedAdrIds.length ? 'explicit_adr' : 'scope_boundary' })),
    });
    const decision = await oracle.ask({ runId: 'example', armId, taskId, turn: 1, channel: 'native_tool',
      ticketText: 'Review exports.', question: 'Are exports permitted?' });
    expect(decision.decisionClass).toBe(expected);
  });
});
