import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeUnavailableError, runAppServerTurn } from '../src/core/app-server.js';
import { managedRun, groupRecord } from '../src/core/managed-groups.js';
import { runCodexTurn } from '../src/core/codex-runner.js';
import type { TurnOptions } from '../src/core/harness.js';

// The executable only speaks JSON over pipes. Record client frames so a
// synthetic completion cannot hide a second turn or an incorrect answer ID.
const fixture = String.raw`
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const mode = process.env.SCENARIO;
const trace = msg => fs.appendFileSync('trace', JSON.stringify(msg) + '\n');
const send = msg => console.log(JSON.stringify(msg));
const scope = { threadId: 'thread-a', turnId: 'turn-a' };
const notify = (method, params) => send({ method, params: { ...scope, ...params } });
const item = value => notify('item/completed', { item: value });
const stats = n => ({ inputTokens: n, cachedInputTokens: 2, outputTokens: 8, reasoningOutputTokens: 3 });
const complete = (status, items = []) => notify('turn/completed', {
  turn: { id: scope.turnId, status, items, error: status === 'failed' ? { message: 'private-provider' } : null }
});
const done = () => {
  const message = { type: 'agentMessage', id: 'final', phase: 'final_answer', text: 'Done ✓' };
  item(message);
  complete('completed', [message]);
};
trace({ argv: process.argv.slice(2), home: process.env.CODEX_HOME, pid: process.pid });
console.error('private-provider');
if (mode === 'unsupported') process.exit(2);
const lines = createInterface({ input: process.stdin });
lines.on('line', line => {
  const msg = JSON.parse(line);
  trace(msg);
  const { id, method } = msg;
  const reply = result => send({ id, result });
  const error = code => send({ id, error: { code, message: 'private-provider' } });
  if (method === 'initialize') {
    if (mode === 'missing-init') return error(-32601);
    return reply({ userAgent: 'fake' });
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    if (mode === 'missing-thread') return error(-32601);
    if (mode === 'access-error') return error(-32000);
    return reply({
      thread: { id: mode === 'wrong-thread' ? 'thread-b' : scope.threadId, turns: [{ text: 'private-provider' }] }, modelProvider: 'private-provider',
      approvalPolicy: 'never', sandbox: { type: mode === 'unsafe' ? 'dangerFullAccess' : 'workspaceWrite', networkAccess: false }
    });
  }
  if (method === 'turn/start') {
    if (mode === 'missing-turn') return error(-32601);
    if (mode === 'refuse-start') return error(-32602);
    if (mode === 'late-refusal') {
      notify('turn/started', { turn: { id: scope.turnId, status: 'inProgress' } });
      return error(-32602);
    }
    if (mode === 'early-cost') {
      notify('thread/tokenUsage/updated', { tokenUsage: { total: stats(30) } });
      notify('thread/tokenUsage/updated', { tokenUsage: { total: stats(40) } });
      notify('thread/tokenUsage/updated', { threadId: 'other', tokenUsage: { total: stats(99) } });
      return process.exit(2);
    }
    if (mode === 'early-exit') return process.exit(2);
    if (mode === 'early-flood') {
      for (let i = 0; i < 1500; i++) notify('item/note', { index: i });
      return;
    }
    const turn = { id: scope.turnId, status: 'inProgress', items: [] };
    notify('turn/started', { turn });
    reply({ turn });
    if (mode === 'compact') {
      const compact = { type: 'contextCompaction', id: 'c1' };
      item(compact);
      return complete('completed', [compact, { ...compact, id: 'c2' }]);
    }
    if (mode === 'waits') {
      item({ type: 'subAgentActivity', id: 'worker', agentThreadId: 'child', agentPath: 'private-provider', kind: 'started' });
      item({ type: 'collabAgentToolCall', id: 'team', tool: 'wait', prompt: 'private-provider',
        receiverThreadIds: ['child'], agentsStates: { child: { status: 'running', message: 'private-provider' } } });
      item({ type: 'collabAgentToolCall', id: 'pending', receiverThreadIds: ['child'], agentsStates: null });
      item({ type: 'collabAgentToolCall', id: 'finished', receiverThreadIds: null, agentsStates: { child: { status: 'completed' } } });
      item({ type: 'collabAgentToolCall', id: 'empty' });
      notify('item/started', { item: { type: 'sleep', id: 'nap', durationMs: 5000 } });
      return done();
    }
    if (mode === 'mcp') {
      item({ type: 'agentMessage', id: 'msg', text: 'Working' });
      notify('item/started', { item: { type: 'mcpToolCall', id: 'tool', arguments: 'private-provider' } });
      return complete('completed');
    }
    if (mode === 'exit') return process.exit(0);
    if (mode === 'closed-pipe') return process.stdout.end();
    if (mode === 'bad-exit') { process.exitCode = 7; return done(); }
    if (mode.startsWith('charged-')) {
      for (const n of [900, 6392, 6392]) notify('thread/tokenUsage/updated', { tokenUsage: { total: stats(n) } });
      if (mode === 'charged-cancel') return send({ id: 7, method: 'item/tool/requestUserInput',
        params: { ...scope, itemId: 'ask', isBlocking: true, questions: [{ id: 'q', question: 'Ready?', isSecret: false }] } });
      return complete(mode === 'charged-interrupted' ? 'interrupted' : 'failed');
    }
    if (mode.startsWith('http-')) {
      const status = Number(mode.slice(5));
      const error = { message: 'private-provider', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: status } }, retryAfterSec: 12 };
      return status === 429 ? notify('turn/completed', { turn: { ...turn, status: 'failed', error } })
        : notify('error', { willRetry: false, error });
    }
    if (mode === 'failure') return complete('failed');
    if (mode === 'error') return notify('error', { willRetry: false, error: { message: 'private-provider' } });
    if (mode === 'garbage') return console.log('private-provider');
    if (mode === 'hang') return;
    if (mode === 'heartbeat') {
      let n = 0;
      const timer = setInterval(() => {
        // Each stream is the only source of activity for longer than the
        // idle limit. Ignoring either stream must make this test fail.
        if (n++ === 20) { clearInterval(timer); return done(); }
        if (n <= 10) process.stderr.write('active');
        else process.stdout.write(' ');
      }, 110);
      return;
    }
    if (mode.startsWith('counter-')) {
      const samples = JSON.parse(process.env.SAMPLES);
      for (const [n, last] of samples) notify('thread/tokenUsage/updated',
        { tokenUsage: { total: stats(n), last: last == null ? undefined : stats(last) } });
      return done();
    }
    if (mode === 'resume') {
      for (const n of [95, 105, 105]) notify('thread/tokenUsage/updated', { tokenUsage: { total: stats(n), last: stats(15) } });
      return done();
    }
    if (mode === 'stubborn') {
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
    }
    if (mode === 'partial-overflow') {
      process.stdout.write('{' + 'a'.repeat(8_388_609));
      return;
    }
    notify('turn/completed', { turn: { ...turn, id: 'previous', status: 'completed' } });
    notify('item/completed', { threadId: 'other', item: { type: 'agentMessage', id: 'other', text: 'private-provider' } });
    send({ id: 0, method: 'item/commandExecution/requestApproval', params: scope });
    if (mode === 'expired') {
      send({ id: 'owner-7', method: 'item/tool/requestUserInput', params: { ...scope, itemId: 'expired',
        isBlocking: false, questions: [{ id: 'old', question: 'Old question?', isSecret: false }] } });
      setTimeout(() => {
        notify('serverRequest/resolved', { requestId: 'owner-7' });
        send({ id: 'owner-7', method: 'item/tool/requestUserInput', params: { ...scope, itemId: 'new',
          isBlocking: true, questions: [{ id: 'new', question: 'New question?', isSecret: false }] } });
      }, 50);
      return;
    }
    const questions = [
      { id: 'color', question: 'Which color?', header: 'Color', isSecret: false, isOther: false,
        options: [{ label: 'Green', description: 'Keep the current color' }] },
      { id: '__proto__', question: 'Which size?', header: 'Size', isSecret: mode === 'secret', isOther: true, options: null }
    ];
    send({ id: 'owner-7', method: 'item/tool/requestUserInput',
      params: { ...scope, questions, itemId: 'ask', isBlocking: mode !== 'nonblocking', autoResolutionMs: null } });
  }
  if (id === 'owner-7' && msg.result) {
    send({ id: 3, method: 'item/tool/requestUserInput', params: { ...scope, itemId: 'ask2', isBlocking: true,
      questions: [{ id: 'date', question: 'When?', isSecret: false, options: null }] } });
  }
  if (id === 3 && msg.result) {
    notify('error', { willRetry: true, error: { message: 'private-provider' } });
    item({ type: 'agentMessage', id: 'progress', phase: 'commentary', text: 'Working' });
    item({ type: 'commandExecution', id: 'cmd', command: 'pwd', status: 'completed', exitCode: 0, aggregatedOutput: 'private-provider' });
    item({ type: 'fileChange', id: 'edit', status: 'completed', changes: [
      { path: 'README.md', kind: { type: 'update', move_path: null }, diff: 'private-provider' }] });
    notify('thread/tokenUsage/updated', { tokenUsage: { total: stats(35), last: stats(15) } });
    done();
  }
});
`;

let root: string;
let program: string;
let events: Record<string, unknown>[];
let diagnostics: string[];
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-rpc-')));
  program = path.join(root, 'fake.cjs');
  for (const name of ['home', 'work', 'extra']) fs.mkdirSync(path.join(root, name));
  fs.writeFileSync(program, `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  events = [];
  diagnostics = [];
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function trace() {
  return fs.readFileSync(path.join(root, 'work', 'trace'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

function run(scenario: string, opts: Partial<TurnOptions> = {}, onEvent?: (event: Record<string, unknown>) => void) {
  return runAppServerTurn({
    codexHome: path.join(root, 'home'), cwd: path.join(root, 'work'), model: 'fake-model',
    reasoningEffort: 'high', sandbox: 'workspace-write', timeoutSec: 3, prompt: 'Please implement.',
    env: { SCENARIO: scenario, CODEX_HOME: 'wrong-home' }, addDirs: ['../extra'], ...opts,
  }, program, line => {
    const event = JSON.parse(line);
    events.push(event);
    onEvent?.(event);
  }, line => diagnostics.push(line));
}

describe('Codex app-server stdio', () => {
  it('answers each question in one turn and emits only the relevant exec events', async () => {
    const ask = vi.fn().mockResolvedValueOnce('Green').mockResolvedValueOnce('Small').mockResolvedValueOnce('Friday');
    const result = await run('normal', { onUserInput: ask, ephemeral: true });
    expect(result).toMatchObject({ exitCode: 0, cancelled: false, timedOut: false });
    const [launch, init, ready, thread, start, declined, reply, next, ...rest] = trace();
    expect(launch).toMatchObject({ home: path.join(root, 'home'), argv: [
      'app-server', '--stdio', '-c', 'features.hooks=false', '-c', 'approval_policy="never"', '-c', 'features.default_mode_request_user_input=true',
      '-c', 'model_reasoning_effort=high', '-c', 'features.skip_host_skill_discovery=true',
    ] });
    expect(launch.argv).not.toContain('defer_async_user_messaging');
    expect(init).toMatchObject({ method: 'initialize', params: { capabilities: { experimentalApi: true } } });
    expect(ready).toEqual({ method: 'initialized' });
    const cwd = path.join(root, 'work');
    const extra = path.join(root, 'extra');
    const common = { cwd, runtimeWorkspaceRoots: [cwd, extra], model: 'fake-model', approvalPolicy: 'never' };
    expect(thread).toMatchObject({ method: 'thread/start', params: { ...common, sandbox: 'workspace-write', ephemeral: true } });
    expect(start).toMatchObject({ method: 'turn/start', params: {
      ...common, threadId: 'thread-a', effort: 'high', input: [{ type: 'text', text: 'Please implement.', text_elements: [] }],
      sandboxPolicy: { type: 'workspaceWrite', networkAccess: false, writableRoots: [extra] },
    } });
    expect(declined).toMatchObject({ id: 0, error: { code: -32601 } });
    expect(declined.result).toBeUndefined();
    expect(ask.mock.calls.map(([text]) => [text])).toEqual([['Which color?\n- Green (Keep the current color)'], ['Which size?'], ['When?']]);
    expect(reply).toEqual({ id: 'owner-7', result: { answers: {
      color: { answers: ['Green'] }, ['__proto__']: { answers: ['Small'] },
    } } });
    expect(next).toEqual({ id: 3, result: { answers: { date: { answers: ['Friday'] } } } });
    expect(rest).toEqual([]);
    expect(events).toEqual([
      { type: 'thread.started', thread_id: 'thread-a' }, { type: 'turn.started', turn_id: 'turn-a' },
      { type: 'item.completed', item: { id: 'cmd', type: 'command_execution', command: 'pwd', exit_code: 0, status: 'completed' } },
      { type: 'item.completed', item: { id: 'edit', type: 'file_change', changes: [{ path: 'README.md', kind: 'update' }], status: 'completed' } },
      { type: 'item.completed', item: { id: 'final', type: 'agent_message', text: 'Done ✓' } },
      { type: 'turn.completed', usage: { input_tokens: 35, cached_input_tokens: 2, output_tokens: 8, reasoning_output_tokens: 3 } },
    ]);
    expect(diagnostics).toEqual(['Codex is retrying the turn.']);
    expect(JSON.stringify({ events, diagnostics, result })).not.toContain('private-provider');
  });

  it.each(['failure', 'cancel'])('charges cumulative app-server usage exactly once on %s', async mode => {
    fs.symlinkSync(program, path.join(root, 'codex'));
    vi.stubEnv('PATH', root);
    const controller = new AbortController();
    try {
      const turn = await runCodexTurn({
        codexHome: path.join(root, 'home'), cwd: path.join(root, 'work'), model: 'fake-model',
        reasoningEffort: 'high', sandbox: 'workspace-write', timeoutSec: 3, prompt: 'Implement.',
        env: { SCENARIO: 'charged-' + mode }, transport: 'app-server', abortSignal: controller.signal,
        onUserInput: async () => { controller.abort(); return 'late'; },
      });
      expect(turn).toMatchObject({ ok: false, cancelled: mode === 'cancel', usage: {
        inputTokens: 6392, cachedInputTokens: 2, outputTokens: 8, reasoningOutputTokens: 3, totalTokens: 6400,
      } });
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(['resume', 'failure'])('registers the native process group until shutdown on %s', async mode => {
    let record;
    const turn = await managedRun.run(root, () => run(mode, {}, event => {
      if (event.type !== 'turn.started') return;
      const file = path.join(root, '.managed-' + trace()[0].pid + '.json');
      if (fs.existsSync(file)) record = JSON.parse(fs.readFileSync(file, 'utf8'));
    }));
    expect(turn.exitCode).toBe(mode === 'resume' ? 0 : 1);
    expect(record).toMatchObject({ pgid: trace()[0].pid, owner: process.pid, started: expect.any(String), run: path.basename(root) });
    expect(fs.readdirSync(root).filter(name => groupRecord.test(name))).toEqual([]);
  });

  it.each([
    ['missing', [[100], [130, 5]], 30],
    ['missing-only', [[100]], 0],
    ['rollback', [[100, 20], [10, 3]], 0],
    ['oversized', [[10, 50]], 10],
  ] as const)('bounds resumed usage with counter-%s', async (mode, samples, expected) => {
    fs.symlinkSync(program, path.join(root, 'codex'));
    vi.stubEnv('PATH', root);
    try {
      const turn = await runCodexTurn({
        codexHome: path.join(root, 'home'), cwd: path.join(root, 'work'), model: 'fake-model',
        reasoningEffort: 'high', sandbox: 'workspace-write', timeoutSec: 3, prompt: 'Continue.',
        env: { SCENARIO: 'counter-' + mode, SAMPLES: JSON.stringify(samples) }, transport: 'app-server',
        resumeThreadId: 'thread-a', onUserInput: async () => 'OK',
      });
      expect(turn).toMatchObject({ ok: true, usage: { inputTokens: expected } });
      expect(turn.usage.cachedInputTokens).toBeLessThanOrEqual(expected);
    } finally { vi.unstubAllEnvs(); }
  });

  it('includes the first resumed step without last when this task observed the previous turn', async () => {
    const nativeUsage = {};
    await run('resume', { nativeUsage }); // Last cumulative input counter was 105.
    await run('counter-next', { nativeUsage, resumeThreadId: 'thread-a',
      env: { SCENARIO: 'counter-next', SAMPLES: JSON.stringify([[120], [130, 10]]) } });
    expect(events.at(-1)).toMatchObject({ type: 'turn.completed', usage: { input_tokens: 25 } });
  });

  it('resumes with the same restrictions and counts only new usage', async () => {
    const result = await run('resume', { resumeThreadId: 'thread-a', timeoutSec: 0 });
    expect(result.exitCode).toBe(0);
    expect(trace()[3]).toMatchObject({ method: 'thread/resume', params: {
      threadId: 'thread-a', approvalPolicy: 'never', sandbox: 'workspace-write', excludeTurns: true,
    } });
    expect(events.at(-1)).toMatchObject({ type: 'turn.completed', usage: { input_tokens: 25 } });
  });

  it.each(['unsupported', 'missing-init', 'missing-thread'])('allows fallback before execution for %s', async mode => {
    await expect(run(mode)).rejects.toBeInstanceOf(NativeUnavailableError);
    expect(trace().some(m => m.method === 'turn/start')).toBe(false);
    expect(events).toEqual([]);
  });

  it.each(['missing-turn', 'early-exit', 'exit', 'failure', 'error', 'garbage', 'unsafe', 'access-error'])(
    'fails closed without a retry for %s', async mode => {
      const result = await run(mode);
      expect(result.exitCode).not.toBe(0);
      expect(events.at(-1)?.type).toBe('turn.failed');
      expect(JSON.stringify({ result, events, diagnostics })).not.toContain('private-provider');
      expect(trace().filter(m => m.method === 'turn/start')).toHaveLength(['unsafe', 'access-error'].includes(mode) ? 0 : 1);
    },
  );

  it('rejects a secret anywhere in a batch before presenting any question', async () => {
    const ask = vi.fn();
    expect((await run('secret', { onUserInput: ask })).exitCode).not.toBe(0);
    expect(ask).not.toHaveBeenCalled();
    expect(trace()).toContainEqual(expect.objectContaining({ id: 'owner-7', error: expect.any(Object) }));
  });

  it('stops after stdout closes even if the server is still listening with no deadlines', async () => {
    const result = await run('closed-pipe', { timeoutSec: 0 });
    expect(result.exitCode).not.toBe(0);
    expect(result.timedOut).toBe(false);
    expect(events.at(-1)?.type).toBe('turn.failed');
  });

  it('preserves an abnormal server exit after the terminal event', async () => {
    expect((await run('bad-exit')).exitCode).toBe(7);
  });

  it('releases an expired request without answering it or blocking the next question', async () => {
    const ask = vi.fn().mockImplementationOnce(() => new Promise(() => { })).mockResolvedValue('yes');
    expect((await run('expired', { onUserInput: ask })).exitCode).toBe(0);
    expect(ask.mock.calls.map(([text]) => [text])).toEqual([['Old question?'], ['New question?'], ['When?']]);
    expect(ask.mock.calls[0][1].aborted).toBe(true);
    expect(trace().filter(m => m.id === 'owner-7')).toEqual([
      { id: 'owner-7', result: { answers: { new: { answers: ['yes'] } } } },
    ]);
  });

  it('fails without logging a rejected answer or submitting a partial result', async () => {
    const ask = vi.fn().mockResolvedValueOnce('Green').mockRejectedValueOnce(new Error('private-provider'));
    const result = await run('normal', { onUserInput: ask });
    expect(result.exitCode).not.toBe(0);
    expect(trace().some(m => m.result)).toBe(false);
    expect(JSON.stringify({ events, diagnostics, result })).not.toContain('private-provider');
  });

  it('cancels during a blocking answer, interrupts the turn and reaps a stubborn child', async () => {
    const controller = new AbortController();
    const result = await run('stubborn', { abortSignal: controller.signal, onUserInput: async () => {
      controller.abort();
      return 'late answer';
    } });
    expect(result).toMatchObject({ cancelled: true, timedOut: false });
    const frames = trace();
    expect(frames.slice(-2)).toEqual([
      { id: 4, method: 'turn/interrupt', params: { threadId: 'thread-a', turnId: 'turn-a' } },
      { id: 5, method: 'thread/unsubscribe', params: { threadId: 'thread-a' } },
    ]);
    expect(() => process.kill(frames[0].pid, 0)).toThrow();
    expect(JSON.stringify(frames)).not.toContain('late answer');
  });

  it('does not spawn when already cancelled or grant writes inside Git metadata', async () => {
    expect((await run('normal', { abortSignal: AbortSignal.abort() })).cancelled).toBe(true);
    fs.mkdirSync(path.join(root, 'work', '.git'));
    fs.symlinkSync('.git', path.join(root, 'work', 'alias'));
    await expect(run('normal', { addDirs: ['alias'] })).rejects.toThrow('Git metadata');
    expect(fs.existsSync(path.join(root, 'work', 'trace'))).toBe(false);
  });

  it('suspends both deadlines while a blocking question awaits a person', async () => {
    const result = await run('normal', { timeoutSec: 0.65, idleStallMinutes: 0.01,
      onUserInput: vi.fn().mockImplementationOnce(() => delay(720, 'green')).mockResolvedValue('yes') });
    expect(result).toMatchObject({ timedOut: false, exitCode: 0 });
  });

  it.each(['hang', 'nonblocking'])('times out on inactivity with no wall timer for %s', async mode => {
    // Child startup and pipe scheduling are real. Advance only the idle clock
    // after there is a turn to interrupt, including the nonblocking request.
    const ready = Promise.withResolvers<void>();
    const abortSignal = AbortSignal.timeout(5_000);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const result = run(mode, {
        timeoutSec: 0, idleStallMinutes: 0.008, abortSignal,
        onUserInput: () => { ready.resolve(); return new Promise(() => { }); },
      }, event => { if (mode === 'hang' && event.type === 'turn.started') ready.resolve(); });
      await Promise.race([ready.promise, result]);
      expect(events).toContainEqual({ type: 'turn.started', turn_id: 'turn-a' });
      vi.advanceTimersByTime(479);
      expect(events.some(event => event.type === 'turn.failed')).toBe(false);
      vi.advanceTimersByTime(1);
      expect(events.at(-1)?.type).toBe('turn.failed');
      expect(await result).toMatchObject({ timedOut: true, idleStalled: true, cancelled: false });
      expect(trace().slice(-2)).toEqual([
        { id: 4, method: 'turn/interrupt', params: { threadId: 'thread-a', turnId: 'turn-a' } },
        { id: 5, method: 'thread/unsubscribe', params: { threadId: 'thread-a' } },
      ]);
    } finally { vi.useRealTimers(); }
  });

  it('renews idle time on partial stdout and stderr chunks with no JSONL event', async () => {
    const result = await run('heartbeat', { timeoutSec: 6, idleStallMinutes: 0.015 });
    expect(result).toMatchObject({ timedOut: false, exitCode: 0 });
    expect(result.elapsedMs).toBeGreaterThan(2 * 900);
  });

  it('enforces a positive wall timer independently of idle detection', async () => {
    expect(await run('hang', { timeoutSec: 0.2 })).toMatchObject({ timedOut: true, idleStalled: false });
  });
});

it('P2 review forwards numeric native HTTP failures and delays without private text', async () => {
  fs.symlinkSync(program, path.join(root, 'codex'));
  vi.stubEnv('PATH', root);
  try {
    for (const status of [401, 429, 503]) {
      const turn = await runCodexTurn({ codexHome: path.join(root, 'home'), cwd: path.join(root, 'work'), model: 'fake-model',
        reasoningEffort: 'high', sandbox: 'workspace-write', timeoutSec: 3, prompt: 'Implement.',
        env: { SCENARIO: 'http-' + status }, transport: 'app-server', onUserInput: async () => 'unused' });
      expect.soft(turn).toMatchObject({ ok: false, status, retryAfterSec: 12 });
      expect(JSON.stringify(turn)).not.toContain('private-provider');
    }
    expect(await run('http-700')).not.toHaveProperty('status');
  } finally { vi.unstubAllEnvs(); }
});

it('normalizes an error-free app-server interruption as a charged cancellation', async () => {
  const result = await run('charged-interrupted');
  expect.soft(result.cancelled).toBe(true);
  expect(events.at(-1)).toMatchObject({ type: 'turn.cancelled', usage: { input_tokens: 6392, output_tokens: 8 } });
});

it('forwards the native blocking flag on every question', async () => {
  const ask = vi.fn().mockResolvedValue('OK');
  expect((await run('nonblocking', { onUserInput: ask })).exitCode).toBe(0);
  expect(ask.mock.calls.map(call => call[2])).toEqual([false, false, true]);
});

it('reports provisional token usage before app-server termination', async () => {
  const controller = new AbortController();
  const seen: number[] = [];
  const turn = await run('charged-failure', { abortSignal: controller.signal, onUsageProgress(tokens) {
    seen.push(tokens);
    if (tokens >= 1000) controller.abort();
  } });
  expect(seen).toEqual([908, 6400]);
  expect(turn.cancelled).toBe(true);
  expect(events.at(-1)).toMatchObject({ type: 'turn.cancelled', usage: { input_tokens: 6392, output_tokens: 8 } });
});

it('counts native context compaction items exactly once across final replay', async () => {
  await run('compact');
  expect(events.filter(event => event.type === 'context.compacted')).toHaveLength(2);
});

it.each(['stderr', 'terminal'])('rejects a final HTTP 401 without transport retries via %s', async mode => {
  const { retryTurn, withBackoffPolicy } = await import('../src/core/backoff.js');
  const script = path.join(root, 'codex');
  fs.writeFileSync(script, '#!/bin/sh\ncat >/dev/null\n' + (mode === 'stderr' ? 'echo "HTTP 401 private-provider" >&2'
    : 'echo \'{"type":"error","message":"HTTP 503"}\'\necho \'{"type":"turn.failed","error":{"message":"HTTP 401"}}\'') + '\nexit 1\n', { mode: 0o700 });
  vi.stubEnv('PATH', root + ':/usr/bin:/bin');
  const wait = vi.fn(async () => {});
  const emitted: unknown[] = [];
  try {
    await expect(withBackoffPolicy({ wait }, () => retryTurn(runCodexTurn, {
      codexHome: path.join(root, 'home'), cwd: path.join(root, 'work'), model: 'fake-model', sandbox: 'workspace-write',
      timeoutSec: 3, prompt: 'Implement.', onEvent: event => emitted.push(event),
    }))).rejects.toThrow(/HTTP 401/);
    expect(wait).not.toHaveBeenCalled();
    expect(JSON.stringify(emitted)).not.toContain('private-provider');
  } finally { vi.unstubAllEnvs(); }
});

it('forwards an app-server MCP boundary without private inputs', async () => {
  await run('mcp');
  expect(events).toContainEqual({ type: 'item.started', item: { type: 'mcp_tool_call', id: 'tool' } });
  expect(JSON.stringify(events)).not.toContain('private-provider');
});

it('forwards live sleep and worker activity without subagent messages, paths or prompts', async () => {
  await run('waits');
  expect(events).toContainEqual({ type: 'item.started', item: { type: 'sleep', id: 'nap' } });
  expect(events).toContainEqual({ type: 'item.completed', item: {
    type: 'subagent_activity', id: 'worker', agent_thread_id: 'child', kind: 'started',
  } });
  expect(events).toContainEqual({ type: 'item.completed', item: {
    type: 'collab_tool_call', id: 'team', agents_states: { child: { status: 'running' } },
  } });
  expect(events).toContainEqual({ type: 'item.completed', item: {
    type: 'collab_tool_call', id: 'pending', agents_states: { child: { status: 'running' } },
  } });
  expect(events).toContainEqual({ type: 'item.completed', item: {
    type: 'collab_tool_call', id: 'finished', agents_states: { child: { status: 'completed' } },
  } });
  expect(events).toContainEqual({ type: 'item.completed', item: {
    type: 'collab_tool_call', id: 'empty', agents_states: {},
  } });
  expect(JSON.stringify(events)).not.toContain('private-provider');
});

it('retains cumulative usage received before a missing turn acknowledgement', async () => {
  await run('early-cost');
  expect(events.filter(e => e.type === 'turn.failed')).toMatchObject([
    { usage: { input_tokens: 40, output_tokens: 8 } },
  ]);
});

it('uses a known thread counter even when the first resumed receipt repeats last', async () => {
  const nativeUsage = {};
  await run('resume', { nativeUsage });
  await run('counter-next', { nativeUsage, resumeThreadId: 'thread-a',
    env: { SCENARIO: 'counter-next', SAMPLES: JSON.stringify([[105, 15], [115, 10]]) } });
  expect(events.at(-1)).toMatchObject({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 0 } });
});

async function routeDecision(mode: string, source: 'ticket' | 'owner' | 'human' = 'human') {
  const { runTaskWithOracleLoop } = await import('../src/oracle/turn-controller.js');
  const { result } = await import('./bench-fixture.js');
  const { emptyUsage } = await import('../src/core/types.js');
  const answer = 'Keep the original account boundary.';
  const human = vi.fn(async () => answer);
  const ask = vi.fn(async () => ({ answer, citedAdrIds: [], decisionClass: 'scope_boundary' as const,
    confidence: 'high' as const, usage: emptyUsage(), elapsedMs: 0 }));
  fs.symlinkSync(program, path.join(root, 'codex'));
  vi.stubEnv('PATH', root);
  let resumes = 0;
  try {
    const task = await runTaskWithOracleLoop({
      runId: 'decision', armId: 'agent-default', taskId: 'task-01', model: 'fake-model',
      codexHome: path.join(root, 'home'), cwd: path.join(root, 'work'), sandbox: 'workspace-write',
      ticketText: 'Export receipts.', initialPrompt: 'Implement.', rawJsonlPath: '', lastMessagePath: '',
      timeoutSec: 10, transport: 'app-server', oracleEnabled: source === 'owner', oracle: { ask }, human,
      policy: { maxOuterTurns: 4, onCap: 'stop', maxEnvRecoveryNudges: 2, idleStallMinutes: 0 },
      backoff: { wait: async () => {} },
      supervisor: { classify: async ({ message }) => ({
        intent: message === 'Which accounts?' ? 'needs_human_or_owner' : 'completed', question: message, usage: emptyUsage(),
      }) },
      turnRunner: opts => opts.resumeThreadId || source === 'ticket'
        ? runCodexTurn({ ...opts, env: { SCENARIO: resumes++ ? 'resume' : mode } })
        : Promise.resolve(result('Which accounts?', 'thread-a', 0)),
    });
    expect(human).toHaveBeenCalledTimes(Number(source === 'human'));
    expect(ask).toHaveBeenCalledTimes(Number(source === 'owner'));
    const prompts = trace().filter(m => m.method === 'turn/start').map(m => m.params.input[0].text);
    return { task, prompts, answer };
  } finally { vi.unstubAllEnvs(); }
}

it.each(['wrong-thread', 'access-error'])('redelivers the routed decision after a native resume failure: %s', async mode => {
  const { task, prompts, answer } = await routeDecision(mode);
  expect(task.ok, task.errors.join(' ')).toBe(true);
  expect(trace().filter(m => m.method === 'thread/resume').map(m => m.params.threadId)).toEqual(['thread-a', 'thread-a']);
  expect(prompts).toEqual([answer]);
});

it.each(['ticket', 'owner', 'human'] as const)('retains the %s prompt after an explicit start rejection', async source => {
  const { task, prompts, answer } = await routeDecision('refuse-start', source);
  expect(task.ok, task.errors.join(' ')).toBe(true);
  const text = source === 'ticket' ? 'Implement.' : answer;
  expect(prompts).toEqual([text, text]);
});

it.each(['early-exit', 'early-cost', 'late-refusal'])('stops on an uncertain native start: %s', async mode => {
  const { task, prompts, answer } = await routeDecision(mode);
  expect.soft(prompts).toEqual([answer]);
  expect(task.ok).toBe(false);
  expect(task.errors.join(' ')).toMatch(/confirm|uncertain/i);
  if (mode === 'early-cost') expect(task.usage.totalTokens).toBe(10);
});

it('charges a terminal receipt after a trace sink error', async () => {
  fs.symlinkSync(program, path.join(root, 'codex'));
  vi.stubEnv('PATH', root);
  const charge = vi.fn();
  try {
    await expect(runCodexTurn({
      codexHome: path.join(root, 'home'), cwd: path.join(root, 'work'), model: 'fake-model',
      sandbox: 'workspace-write', timeoutSec: 5, prompt: 'Work.', transport: 'app-server',
      env: { SCENARIO: 'resume' }, onUserInput: async () => 'unused',
      onEvent: () => { throw new Error('sink unavailable'); }, onInterruptedUsage: charge,
    })).rejects.toThrow(/output/i);
    expect(charge).toHaveBeenCalledOnce();
    expect(charge.mock.calls[0][0].totalTokens).toBeGreaterThan(0);
  } finally { vi.unstubAllEnvs(); }
});

it('bounds partial app-server stdout frames without newline', async () => {
  const res = await runAppServerTurn({
    codexHome: path.join(root, 'home'), cwd: path.join(root, 'work'), model: 'fake-model',
    sandbox: 'workspace-write', timeoutSec: 5, prompt: 'Work.', transport: 'app-server',
    env: { SCENARIO: 'partial-overflow' }, onUserInput: async () => 'unused',
  }, program, line => events.push(JSON.parse(line)), line => diagnostics.push(line));
  expect(res.exitCode).not.toBe(0);
  expect(res.lineOverflow).toBe(true);
  expect(res.elapsedMs).toBeLessThan(2000);
});

it('bounds early app-server notifications queued before turn acknowledgement', async () => {
  const res = await runAppServerTurn({
    codexHome: path.join(root, 'home'), cwd: path.join(root, 'work'), model: 'fake-model',
    sandbox: 'workspace-write', timeoutSec: 5, prompt: 'Work.', transport: 'app-server',
    env: { SCENARIO: 'early-flood' }, onUserInput: async () => 'unused',
  }, program, line => events.push(JSON.parse(line)), line => diagnostics.push(line));
  expect(res.exitCode).not.toBe(0);
  expect(res.startFailure).toBe('unconfirmed');
  expect(res.elapsedMs).toBeLessThan(2000);
});
