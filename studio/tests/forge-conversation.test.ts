import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { escalationApproval, summarizeOracle } from '../src/core/approval-history.js';
import type { TurnOptions } from '../src/core/harness.js';
import * as offline from '../src/core/offline.js';
import { emptyProcess } from '../src/core/process.js';
import { isOracleQuestion } from '../src/core/run-progress.js';
import { emptyUsage } from '../src/core/types.js';
import { auditForge } from '../src/forge/audit.js';
import { forgeConversation } from '../src/forge/conversation.js';
import { comment, createIssue, emptyForge, readForge, readReworkForge, updateForge, updateReworkForge } from '../src/forge/forge-cli.mjs';
import { createReworkForge, forgeLayout, provisionForge } from '../src/forge/runtime.js';
import { loadExamManifest } from '../src/gate/exam-gate.js';
import { submitReply } from '../src/oracle/human-inbox.js';
import { runTaskWithOracleLoop, type MultiTurnTaskOptions } from '../src/oracle/turn-controller.js';
import { installFixtures } from './fixture-workflows.js';
import { makeTrack, productAnswer, question, result, runInput, ScriptedCodex } from './bench-fixture.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-forge-conversation-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  makeTrack(root);
  // Only run this fixture's syntax check. The real host still publishes and verifies the receipt.
  vi.spyOn(offline, 'runTrackOffline').mockImplementation(async ({ cwd, cmd, args }) => {
    expect([cmd, ...args]).toEqual(['/bin/sh', '-c', 'node --check ledger.mjs']);
    execFileSync(process.execPath, ['--check', 'ledger.mjs'], { cwd });
    return { ...emptyProcess, exitCode: 0 };
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const currency = 'Which currency should the ledger use?';
const format = 'Please choose a date format for the export.';
const plan = 'Please approve this plan.';
const delivered = 'All checks passed. The host commit is pending.\n\nCOMMIT_MESSAGE: feat: export ledger';
const decisions = new Map([[question, productAnswer], [currency, 'Use CAD.'], [format, 'Use ISO dates.']]);

function armContext() {
  return { studioRoot: root, runDir: root, armDir: path.join(root, 'arm'), repoDir: path.join(root, 'arm/repo') };
}

function forge(turn: TurnOptions) {
  const cli = turn.env!.FORGE_CLI!;
  const dir = path.dirname(cli);
  return {
    arm: path.basename(path.dirname(dir)),
    read: () => readForge(dir),
    run: (...args: string[]) => JSON.parse(execFileSync(process.execPath, [cli, ...args],
      { env: turn.env, cwd: turn.cwd, encoding: 'utf8' })),
  };
}

function collaboration(work: (client: ReturnType<typeof forge>, turn: TurnOptions) => Promise<void>,
  decide: (text: string) => Promise<string | undefined> = async text => decisions.get(text),
  onRoute?: (message: string) => void) {
  const fake = new ScriptedCodex();
  const normal = fake.run;
  const messages: string[] = [], questions: string[] = [];
  fake.run = async turn => {
    if (turn.blind) {
      const data = JSON.parse(turn.prompt.split('\n').at(-1)!);
      if (typeof data.message === 'string') {
        messages.push(data.message);
        onRoute?.(data.message);
        if (data.message === plan || data.message === delivered) {
          const request = data.message === plan ? plan : 'The host commit is pending.';
          return result(JSON.stringify({ intent: 'needs_human_or_owner', question: { request, behaviors: [] } }));
        }
        const request = [...decisions.keys()].find(q => data.message.includes(q));
        return result(JSON.stringify({ intent: request ? 'needs_human_or_owner' : 'completed', question: request ?? '' }));
      }
      questions.push(data.question);
      const answer = await decide(data.question);
      return result(JSON.stringify({
        answer: answer ?? 'A product decision is required.', citedAdrIds: [], confidence: 'high',
        decisionClass: answer ? 'scope_boundary' : 'escalate_to_human',
      }));
    }
    const handoff = await normal(turn);
    if (!turn.prompt.startsWith('# Repository setup')) await work(forge(turn), turn);
    return handoff;
  };
  return { studio: fake.studio(root), messages, questions };
}

it('answers live Issue and PR requests, drains the last write and preserves the checked delivery', async () => {
  const { studio, messages, questions } = collaboration(async ({ run, read }) => {
    run('issue', 'comment', '1', '--body', question);
    await vi.waitFor(() => expect(read().issues[0].comments.at(-1)?.body).toBe(productAnswer), { timeout: 4000 });
    run('issue', 'create', '--title', 'Export currency', '--body', currency, '--labels', 'type:feature,status:triage');
    await vi.waitFor(() => expect(read().issues[1].comments.at(-1)?.body).toBe('Use CAD.'), { timeout: 4000 });
    run('pr', 'create', '--head', 'feat/task-01', '--title', 'Ledger changes');
    run('pr', 'comment', '1', '--body', format);
  });
  const run = studio.createRun(runInput);
  const state = await studio.executeRun(run.runId, { autoGrade: false });
  expect(state.status, state.error ?? '').toBe('completed');
  const arm = state.arms['agent-default'];
  const dir = path.dirname(arm.repoDir);
  const db = readForge(path.join(dir, 'forge'));
  expect(db.issues[1]).toMatchObject({ state: 'open', comments: [{ body: 'Use CAD.' }] });
  expect(db.pullRequests[0]).toMatchObject({ state: 'merged', comments: [{ body: format }, { body: 'Use ISO dates.' }] });
  expect(auditForge(dir, arm, loadExamManifest(path.join(root, 'tracks', runInput.trackId))))
    .toMatchObject({ valid: true, mergedPrs: 1, problems: [] });
  expect(questions).toEqual([question, currency, format]);
  expect(messages).toHaveLength(5); // Setup, three entries and the handoff. No host echoes or draft.
  const rows = studio.store.readOracleExchanges(state);
  expect(rows.map(row => row.channel)).toEqual(['forge_issue', 'forge_issue', 'forge_pr']);
  expect(rows.every(isOracleQuestion)).toBe(true);
  expect(summarizeOracle(rows).oracle).toMatchObject({ totalQuestions: 3, scopeBoundaryHits: 3, totalOracleTokens: 14400 });
  expect(arm.tasks[0]).toMatchObject({ turns: 1, oracleTurns: 3, routerUsage: { totalTokens: 19200 }, oracleUsage: { totalTokens: 14400 } });
});

it('classifies parked work, bug reports, status and delivery notes without answering or counting them', async () => {
  const { studio, messages, questions } = collaboration(async ({ run }) => {
    run('issue', 'create', '--title', 'Later', '--body', 'Parked for next quarter.', '--labels', 'type:feature,status:parked');
    run('issue', 'create', '--title', 'Broken filter', '--body', 'Outside the ticket. Steps attached.', '--labels', 'type:bug,status:triage');
    run('issue', 'comment', '1', '--body', 'Export is ready for checks.');
    run('pr', 'create', '--head', 'feat/task-01', '--title', 'Ledger changes');
    run('pr', 'comment', '1', '--body', 'Delivered the export. All tests passed.');
  });
  const run = studio.createRun({ ...runInput, autoApproveEscalations: true });
  const state = await studio.executeRun(run.runId, { autoGrade: false });
  expect(state.status, state.error ?? '').toBe('completed');
  const arm = state.arms['agent-default'];
  const db = readForge(path.join(path.dirname(arm.repoDir), 'forge'));
  expect(db.issues.map(i => i.comments.length)).toEqual([2, 0, 0]); // Status and host merge evidence.
  expect(db.pullRequests[0].comments).toHaveLength(1);
  expect(messages).toHaveLength(6);
  expect(questions).toEqual([]);
  expect(arm.tasks[0].oracleTurns).toBe(0);
  expect(studio.store.readOracleExchanges(state)).toEqual([]);
});

it('isolates sibling stores with overlapping IDs and queues a follow-up appended during the first decision', async () => {
  installFixtures(root, ['fixture-alpha']);
  const clients = new Map<string, ReturnType<typeof forge>>();
  const { studio } = collaboration(async client => {
    const first = client.arm === 'agent-default' ? question : currency;
    clients.set(first, client);
    client.run('issue', 'comment', '1', '--body', first);
    await vi.waitFor(() => expect(client.read().issues[0].comments.map(c => c.body))
      .toEqual([first, format, decisions.get(first), decisions.get(format)]), { timeout: 5000 });
  }, async text => {
    if (text !== format) {
      await vi.waitFor(() => expect(clients.size).toBe(2));
      clients.get(text)!.run('issue', 'comment', '1', '--body', format);
    }
    return decisions.get(text);
  });
  const run = studio.createRun({ ...runInput, arms: ['agent-default', 'fixture-alpha'], concurrency: 2 });
  const state = await studio.executeRun(run.runId, { autoGrade: false });
  expect(state.status, state.error ?? '').toBe('completed');
  for (const [first, client] of clients) {
    const rows = studio.store.readOracleExchanges(state, client.arm);
    expect(rows.map(row => row.question)).toEqual([first, format]);
    expect(client.read().issues[0].comments).toHaveLength(5);
  }
});

it.each([
  { oracleEnabled: false, automatic: false, request: currency, reply: 'Use local currency.' },
  { oracleEnabled: true, automatic: false, request: currency, reply: 'Use the billing currency.' },
  { oracleEnabled: true, automatic: true, request: currency, reply: escalationApproval },
  { oracleEnabled: true, automatic: true, request: plan, reply: 'Please describe the proposed changes first.' },
])('posts only the resolved Forge reply "$reply"', async ({ oracleEnabled, automatic, request, reply }) => {
  const { studio, questions } = collaboration(async ({ run, read }) => {
    if (request === plan) {
      // The same unanchored classification on a finished PR handoff needs no response.
      run('pr', 'create', '--head', 'feat/task-01', '--title', 'Ledger changes');
      run('pr', 'comment', '1', '--body', delivered);
    }
    run('issue', 'comment', '1', '--body', request);
    await vi.waitFor(() => expect(read().issues[0].comments.map(c => c.body)).toEqual([request, reply]), { timeout: 5000 });
    if (request === plan) expect(read().pullRequests[0].comments.map(c => c.body)).toEqual([delivered]);
  }, async () => undefined);
  const run = studio.createRun({ ...runInput, oracleEnabled, autoApproveEscalations: automatic });
  const execution = studio.executeRun(run.runId, { autoGrade: false });
  const task = () => studio.store.loadState(run.runId)!.arms['agent-default'].tasks[0];
  try {
    const approved = reply === escalationApproval;
    if (!approved) {
      const source = oracleEnabled ? 'oracle_escalation' : 'router';
      await vi.waitFor(() => expect(task().pendingQuestion).toMatchObject({ source, question: request }), { timeout: 4000 });
      expect(task().status).toBe('awaiting_human');
      expect(submitReply(studio.store, run.runId, 'agent-default', 'task-01', reply, task().pendingQuestion!.id)).toBe(true);
    }
    const state = await execution;
    expect(state.status, state.error ?? '').toBe('completed');
    expect(task().pendingQuestion).toBeUndefined();
    const rows = studio.store.readOracleExchanges(state);
    expect(rows.map(row => row.channel)).toEqual(oracleEnabled ? ['forge_issue', approved ? 'auto_approve' : 'human'] : ['human']);
    expect(rows.at(-1)?.requestChannel).toBe('forge_issue');
    expect(questions).toEqual(oracleEnabled && request !== plan ? [request] : []);
    expect(summarizeOracle(rows).oracle).toMatchObject({ totalQuestions: questions.length, autoApprovedCount: Number(approved) });
  } finally {
    studio.cancelRun(run.runId);
    await execution;
  }
});

it('keeps the inbox open through repeated waits and cancels without publishing a late answer', async () => {
  let active: TurnOptions | undefined;
  const { studio } = collaboration(async ({ run }, turn) => {
    active = turn;
    run('issue', 'comment', '1', '--body', question);
    await new Promise<void>(resolve => turn.abortSignal!.addEventListener('abort', () => resolve(), { once: true }));
  }, async () => undefined);
  const { runId } = studio.createRun({ ...runInput, autoApproveEscalations: false });
  const execution = studio.executeRun(runId, { autoGrade: false });
  const arm = () => studio.store.loadState(runId)!.arms['agent-default'];
  try {
    await vi.waitFor(() => expect(arm().tasks[0].pendingQuestion?.question).toBe(question), { timeout: 5000 });
    const start = performance.now();
    const clock = vi.spyOn(performance, 'now');
    try {
      for (let id = 0; id < 8; id++) {
        clock.mockReturnValue(start + id * 180_000);
        active!.onEvent!({ type: 'item.completed', item: { type: 'sleep', id } });
      }
      expect(active!.abortSignal!.aborted).toBe(false);
    } finally { clock.mockRestore(); }
    expect(studio.cancelRun(runId)).toBe(true);
    expect((await execution).status).toBe('cancelled');
    expect(arm().tasks[0].pendingQuestion).toBeUndefined();
    expect(submitReply(studio.store, runId, 'agent-default', 'task-01', productAnswer)).toBe(false);
    expect(forge(active!).read().issues[0].comments).toEqual([{ body: question, createdAt: expect.any(String) }]);
  } finally {
    studio.cancelRun(runId);
    await execution;
  }
});

it('posts grounded rules and citations with an automatic approval on the same issue', async () => {
  const ctx = armContext();
  const db = emptyForge();
  createIssue(db, { title: 'Ledger', body: 'Export', labels: ['type:feature', 'status:ready'] });
  provisionForge(ctx, db);
  const dir = forgeLayout(ctx.armDir).root;
  const request = question + ' ' + currency;
  const citedAdrIds = ['ADR-1', 'ADR-2'];
  const outcome = await runTaskWithOracleLoop({
    runId: 'test', armId: 'agent-default', taskId: 'task-01', cwd: root, codexHome: root, model: 'test',
    rawJsonlPath: '', lastMessagePath: '', sandbox: 'workspace-write', timeoutSec: 0, initialPrompt: 'Export',
    ticketText: 'Ledger', forge: { root: dir, rework: false }, oracleEnabled: true, autoApproveEscalations: true,
    policy: { maxOuterTurns: 2, onCap: 'stop', maxEnvRecoveryNudges: 0, idleStallMinutes: 0 },
    supervisor: { async classify({ message, forge }) {
      return { intent: forge ? 'needs_human_or_owner' : 'completed', question: forge ? message : '', usage: emptyUsage() };
    } },
    oracle: { async ask() {
      return { answer: 'A human must choose the currency.', groundedAnswer: productAnswer, citedAdrIds,
        decisionClass: 'escalate_to_human', confidence: 'high', usage: emptyUsage(), elapsedMs: 1 };
    } },
    turnRunner: async () => {
      updateForge(dir, store => comment(store.issues[0], request));
      return result('Done');
    },
  });
  expect(outcome.ok).toBe(true);
  expect(readForge(dir).issues[0].comments.map(c => c.body)).toEqual([
    request, productAnswer + ' [ADR-1, ADR-2]\n\n' + escalationApproval,
  ]);
  expect(outcome.exchanges).toMatchObject([
    { channel: 'forge_issue', question: request },
    { channel: 'auto_approve', requestChannel: 'forge_issue', citedAdrIds },
  ]);
});

function forgeLoop() {
  const ctx = armContext();
  const db = emptyForge();
  createIssue(db, { title: 'Ledger', body: 'Export', labels: ['type:feature', 'status:ready'] });
  provisionForge(ctx, db);
  const dir = forgeLayout(ctx.armDir).root;
  const post = (text: string) => updateForge(dir, store => comment(store.issues[0], text));
  const options: MultiTurnTaskOptions = {
    runId: 'test', armId: 'agent-default', taskId: 'task-01', cwd: root, codexHome: root, model: 'test',
    rawJsonlPath: '', lastMessagePath: '', sandbox: 'workspace-write', timeoutSec: 0, initialPrompt: 'Export',
    ticketText: 'Ledger', forge: { root: dir, rework: false }, oracleEnabled: true, backoff: { wait: async () => {} },
    policy: { maxOuterTurns: 2, onCap: 'stop', maxEnvRecoveryNudges: 0, idleStallMinutes: 0 },
    supervisor: { async classify({ message, forge }) {
      return { intent: forge ? 'needs_human_or_owner' : message === 'Done' ? 'completed' : 'needs_continue',
        question: forge ? message : '', usage: emptyUsage() };
    } },
    oracle: { async ask({ question }) {
      return { answer: decisions.get(question)!, decisionClass: 'scope_boundary', confidence: 'high',
        citedAdrIds: [], usage: emptyUsage(), elapsedMs: 1 };
    } },
  };
  return { dir, post, options };
}

it('orders native and Forge requests across a transport retry and a resumed turn without replay', async () => {
  const { dir, post, options } = forgeLoop();
  let attempts = 0;
  const outcome = await runTaskWithOracleLoop({
    ...options,
    turnRunner: async turn => {
      if (++attempts === 1) {
        post(question);
        expect(await turn.onUserInput!(currency)).toBe('Use CAD.');
        return { ...result(''), ok: false, status: 503 };
      }
      if (attempts === 2) { post(format); return result('Work in progress'); }
      // A new request lands after the last timer tick, just as the sleep guard would fire.
      const clock = vi.spyOn(performance, 'now');
      try {
        for (let id = 0; id <= 5; id++) {
          clock.mockReturnValue(id * 180_000);
          if (id === 5) post(question);
          turn.onEvent!({ type: 'item.completed', item: { type: 'sleep', id } });
        }
        expect(turn.abortSignal!.aborted).toBe(false);
      } finally { clock.mockRestore(); }
      return result('Done');
    },
  });
  expect(outcome).toMatchObject({ turns: 2, oracleTurns: 4, ok: true });
  expect(outcome.exchanges.map(e => [e.turn, e.channel, e.question])).toEqual([
    [1, 'forge_issue', question], [1, 'native_tool', currency], [1, 'forge_issue', format], [2, 'forge_issue', question],
  ]);
  expect(readForge(dir).issues[0].comments.map(c => c.body)).toEqual([question, productAnswer, format, 'Use ISO dates.', question, productAnswer]);
});

it.each(['disconnect', 'idle stall', 'protocol error'])('interrupts a Forge human wait on %s and replays only on recovery', async failure => {
  const { dir, post, options } = forgeLoop();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const asked: string[] = [];
  let interrupted: AbortSignal | undefined;
  let attempts = 0;
  const outcome = await runTaskWithOracleLoop({
    ...options, oracleEnabled: false, policy: { ...options.policy, maxEnvRecoveryNudges: 1 },
    human: async (request, signal) => {
      asked.push(request.question);
      if (attempts > 1) return decisions.get(request.question)!;
      interrupted = signal;
      return new Promise<string>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }));
    },
    turnRunner: async () => {
      if (++attempts > 1) return result('Done');
      post(question);
      post(currency);
      await vi.advanceTimersByTimeAsync(250);
      if (failure === 'disconnect') throw new Error('ECONNRESET');
      if (failure === 'idle stall') return { ...result(''), ok: false, timedOut: true, idleStalled: true };
      return { ...result(''), ok: false, protocolError: true };
    },
  });
  expect(interrupted?.aborted).toBe(true);
  const fatal = failure === 'protocol error';
  expect(outcome).toMatchObject({ ok: !fatal, turns: failure === 'idle stall' ? 2 : 1, cancelled: false });
  if (fatal) expect(outcome.errors[0]).toContain('invalid events');
  expect(attempts).toBe(fatal ? 1 : 2);
  expect(asked).toEqual(fatal ? [question] : [question, question, currency]);
  expect(readForge(dir).issues[0].comments.map(c => c.body)).toEqual(
    fatal ? [question, currency] : [question, currency, productAnswer, 'Use CAD.']);
});

it('keeps usage but discards the escalation when an issue is edited during the owner call', async () => {
  const { dir, options } = forgeLoop();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const outcome = await runTaskWithOracleLoop({
    ...options,
    turnRunner: async () => {
      updateForge(dir, db => createIssue(db, { title: 'Export', body: currency, labels: ['type:feature', 'status:triage'] }));
      return result('Done');
    },
    oracle: { async ask({ question, abortSignal, onUsage }) {
      if (question.includes(currency)) {
        onUsage!(result('').usage);
        updateForge(dir, db => { db.issues[1].body = format; });
        vi.advanceTimersByTime(250);
        abortSignal!.throwIfAborted();
      }
      return { answer: 'Use ISO dates.', decisionClass: 'scope_boundary', confidence: 'high',
        citedAdrIds: [], usage: result('').usage, elapsedMs: 1 };
    } },
  });
  expect(outcome).toMatchObject({ ok: true, oracleTurns: 1, oracleUsage: { totalTokens: 9600 } });
  expect(outcome.exchanges).toMatchObject([{ question: 'Export\n\n' + format, decisionClass: 'scope_boundary' }]);
  expect(summarizeOracle(outcome.exchanges).oracle.totalQuestions).toBe(1);
  expect(readForge(dir).issues[1].comments.map(c => c.body)).toEqual(['Use ISO dates.']);
});

it('requeues an issue once and drops replied or superseded revisions across writes', () => {
  const { dir } = forgeLoop();
  const conversation = forgeConversation({ root: dir, rework: false });
  updateForge(dir, db => createIssue(db, { title: 'Export', body: currency, labels: ['type:feature', 'status:triage'] }));
  const [original] = conversation.poll();
  conversation.requeue(original);
  conversation.requeue(original);
  updateForge(dir, db => comment(db.issues[1], question));
  const entries = conversation.poll();
  expect(entries.map(e => e.message)).toEqual([original.message, question]);
  conversation.requeue(original);
  conversation.reply(entries[1], productAnswer);
  conversation.requeue(entries[1]);
  updateForge(dir, db => { db.issues[1].body = format; });
  const revised = conversation.poll();
  expect(revised.map(e => e.message)).toEqual(['Export\n\n' + format]);
  conversation.requeue(original);
  conversation.reply(revised[0], 'Use ISO dates.');
  conversation.requeue(revised[0]);
  expect(conversation.poll()).toEqual([]);
});

it('tracks equal-time repeated questions by position and confines replies to the pinned rework copy', () => {
  const ctx = armContext();
  const db = emptyForge();
  const ticket = createIssue(db, { title: 'Ledger', body: 'Export', labels: ['type:feature', 'status:ready'] });
  comment(ticket, 'Earlier question?');
  provisionForge(ctx, db);
  const copy = createReworkForge(ctx, db);
  try {
    const conversation = forgeConversation({ root: copy, rework: true });
    updateReworkForge(copy, store => {
      const issue = store.issues[0];
      issue.comments.push(...[question, question].map(body => ({ body, createdAt: issue.updatedAt })));
    });
    const entries = conversation.poll();
    expect(entries.map(e => e.index)).toEqual([1, 2]);
    const file = forgeLayout(ctx.armDir, copy).env.FORGE_STORE_PATH;
    for (const entry of entries) {
      const inode = fs.statSync(file).ino;
      conversation.reply(entry, productAnswer);
      expect(fs.statSync(file).ino).not.toBe(inode);
      expect(conversation.poll()).toEqual([]);
    }
    expect(readReworkForge(copy).issues[0].comments.map(c => c.body))
      .toEqual(['Earlier question?', question, question, productAnswer, productAnswer]);
    expect(readForge(forgeLayout(ctx.armDir).root)).toEqual(db);
  } finally { fs.rmSync(copy, { recursive: true, force: true }); }
});

it.each(['body', 'timestamp'])('recognizes a different %s in a slot assigned to a host reply', changed => {
  const ctx = armContext();
  provisionForge(ctx);
  const dir = forgeLayout(ctx.armDir).root;
  const conversation = forgeConversation({ root: dir, rework: false });
  updateForge(dir, db => createIssue(db, { title: 'Currency', body: currency, labels: ['type:feature', 'status:triage'] }));
  conversation.reply(conversation.poll()[0], productAnswer);
  updateForge(dir, db => {
    const ticket = db.issues[0];
    if (changed === 'body') ticket.comments[0].body = format;
    else ticket.comments[0].createdAt = ticket.updatedAt = new Date(Date.parse(ticket.updatedAt) + 1).toISOString();
  });
  expect(conversation.poll().map(e => e.message)).toEqual([changed === 'body' ? format : productAnswer]);
  expect(conversation.poll()).toEqual([]);
});

it.each(['router', 'owner'])('reclassifies an issue edited during the last %s call', async service => {
  let client: ReturnType<typeof forge>;
  const edit = () => client.run('issue', 'update', '2', '--body', format);
  const { studio, messages, questions } = collaboration(async current => {
    client = current;
    current.run('issue', 'create', '--title', 'Export', '--body', currency, '--labels', 'type:feature,status:triage');
  }, async text => {
    if (service === 'owner' && text === currency) edit();
    return decisions.get(text);
  }, message => {
    if (service === 'router' && message.includes(currency)) edit();
  });
  const { runId } = studio.createRun(runInput);
  const state = await studio.executeRun(runId, { autoGrade: false });
  expect(state.status, state.error ?? '').toBe('completed');
  expect(questions).toEqual(service === 'router' ? [format] : [currency, format]);
  expect(messages.filter(m => m.startsWith('Export\n'))).toEqual(['Export\n\n' + currency, 'Export\n\n' + format]);
  expect(client!.read().issues[1].comments.map(c => c.body)).toEqual(['Use ISO dates.']);
});

it('withdraws a pending human question when the agent edits its issue', async () => {
  let client: ReturnType<typeof forge>;
  const { studio } = collaboration(async current => {
    client = current;
    current.run('issue', 'create', '--title', 'Report', '--body', currency, '--labels', 'type:feature,status:triage');
  });
  const { runId } = studio.createRun({ ...runInput, oracleEnabled: false });
  const work = studio.executeRun(runId, { autoGrade: false });
  const pending = () => studio.store.loadState(runId)!.arms['agent-default'].tasks[0].pendingQuestion;
  try {
    await vi.waitFor(() => expect(pending()?.question).toBe(currency), { timeout: 5000 });
    const old = pending()!.id;
    client!.run('issue', 'update', '2', '--body', format);
    await vi.waitFor(() => expect(pending()?.question).toBe(format), { timeout: 5000 });
    expect(submitReply(studio.store, runId, 'agent-default', 'task-01', 'Stale.', old)).toBe(false);
    expect(submitReply(studio.store, runId, 'agent-default', 'task-01', 'ISO.', pending()!.id)).toBe(true);
    expect((await work).status).toBe('completed');
    expect(client!.read().issues[1].comments.map(c => c.body)).toEqual(['ISO.']);
  } finally { studio.cancelRun(runId); await work; }
});

it('reads the new generation after three consecutive CLI writes race with a poll', () => {
  const ctx = armContext();
  provisionForge(ctx);
  const layout = forgeLayout(ctx.armDir);
  const conversation = forgeConversation({ root: layout.root, rework: false });
  updateForge(layout.root, db => createIssue(db, { title: 'Export', body: currency, labels: ['type:feature', 'status:triage'] }));
  const open = fs.openSync;
  let replacements = 0;
  let writing = false;
  vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    if (!writing && replacements < 3 && file === layout.env.FORGE_STORE_PATH) {
      writing = true;
      replacements++;
      updateForge(layout.root, db => comment(db.issues[0], format));
      writing = false;
    }
    return open(file, flags, mode);
  });
  expect(conversation.poll().map(e => e.message)).toEqual(['Export\n\n' + currency, format, format, format]);
  expect(conversation.poll()).toEqual([]);
});
