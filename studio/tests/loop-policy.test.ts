import { describe, expect, it, vi } from 'vitest';
import { deadlines, probeTimeout, spawnManaged } from '../src/core/process.js';
import { emptyUsage } from '../src/core/types.js';
import { sleepGuard } from '../src/oracle/sleep-guard.js';
import { runTaskWithOracleLoop, type MultiTurnTaskOptions } from '../src/oracle/turn-controller.js';
import type { TurnIntent } from '../src/oracle/turn-supervisor.js';
import { productAnswer, question, result } from './bench-fixture.js';

const policy = { maxOuterTurns: 16, onCap: 'graceful_wrapup' as const, maxEnvRecoveryNudges: 2, idleStallMinutes: 0 };

function scripted(intents: TurnIntent[], options: Partial<MultiTurnTaskOptions> = {}) {
  const prompts: string[] = [];
  const base: MultiTurnTaskOptions = {
    runId: 'fixture', armId: 'agent-default', taskId: 'task-01', cwd: '.', codexHome: '.',
    rawJsonlPath: '', lastMessagePath: '', model: 'test', reasoningEffort: 'persistent', sandbox: 'workspace-write',
    initialPrompt: 'Update the ledger.', ticketText: 'Monthly ledger', oracleEnabled: false, oracle: null, policy, timeoutSec: 0,
    turnRunner: async turn => { prompts.push(turn.prompt); return result('Handing off.'); },
    supervisor: { async classify() {
      const intent = intents.shift();
      if (!intent) throw new Error('Unexpected extra turn.');
      return { intent, question: intent === 'needs_human_or_owner' ? question : '', usage: emptyUsage() };
    } },
  };
  return { prompts, run: () => runTaskWithOracleLoop({ ...base, ...options }) };
}

describe('conversation budget', () => {
  it.each([
    ['node "$FORGE_CLI" issue view 1', true],
    ['node $FORGE_CLI pr list --state open', true],
    ['node "/work tree/forge/forge-cli.mjs" issue list', true],
    ["node '/work/forge/forge-cli.mjs' pr view --number 2", true],
    ['node /work/forge/forge-cli.mjs pr checks 2', true],
    [`/bin/sh -lc 'node "/work/forge/forge-cli.mjs" issue view 1'`, true],
    ['node ./forge-cli.mjs pr list', true],
    ['node /work/forge/forge-cli.mjs issue checks 1', false],
    ['node /work/forge/not-forge-cli.mjs issue view 1', false],
    ['node /work/forge/forge-cli.mjs pr comment 2 --body done', false],
    ['node /work/forge/forge-cli.mjs issue list && node --test', false],
  ])('detects only sustained read-only Forge polls for %s', (command, expected) => {
    vi.useFakeTimers();
    try {
      const guard = sleepGuard();
      const poll = (id: number) => guard.stalled({ type: 'item.completed', item: { type: 'command_execution', command, id } });
      for (let id = 0; id < 7; id++) expect(poll(id)).toBe(false);
      vi.advanceTimersByTime(15 * 60_000 - 1);
      expect(poll(7)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(poll(8)).toBe(expected);
    } finally { vi.useRealTimers(); }
  });

  it('starts a fresh wait window after the last worker finishes and counts each sleep tool call once', () => {
    vi.useFakeTimers();
    try {
      const guard = sleepGuard();
      const activity = (agent_thread_id: string, kind: string) => guard.stalled({ type: 'item.completed',
        item: { type: 'subagent_activity', agent_thread_id, kind } });
      const wait = (id: number) => {
        const item = { type: 'tool_call', name: 'sleep_tool', id };
        const stalled = guard.stalled({ type: 'item.started', item });
        vi.advanceTimersByTime(8 * 60_000);
        expect(guard.stalled({ type: 'item.completed', item })).toBe(false);
        return stalled;
      };
      activity('one', 'started');
      activity('two', 'started');
      activity('one', 'completed');
      for (let id = 0; id < 5; id++) expect(wait(id)).toBe(false);
      activity('two', 'completed');
      for (let id = 5; id < 8; id++) expect(wait(id)).toBe(false);
      expect(wait(8)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('retires tracked subagents on anonymous completion and interruption events', () => {
    vi.useFakeTimers();
    try {
      const guard = sleepGuard();
      const wait = (id: number) => {
        const stalled = guard.stalled({ type: 'item.completed', item: { type: 'sleep', id } });
        vi.advanceTimersByTime(6 * 60_000);
        return stalled;
      };
      guard.stalled({ type: 'item.completed', item: { type: 'collab_tool_call', receiver_thread_ids: ['w1', 'w2'] } });
      // A started+completed pair with the same id removes only one tracked worker.
      guard.stalled({ type: 'item.started', item: { type: 'sub_agent_activity', kind: 'completed', id: 'done-1' } });
      guard.stalled({ type: 'item.completed', item: { type: 'sub_agent_activity', kind: 'completed', id: 'done-1' } });
      for (let id = 0; id < 5; id++) expect(wait(id)).toBe(false);
      // Anonymous interruption clears the last worker; an extra completion is a safe no-op.
      guard.stalled({ type: 'item.completed', item: { type: 'sub_agent_activity', kind: 'interrupted' } });
      guard.stalled({ type: 'item.completed', item: { type: 'sub_agent_activity', kind: 'completed' } });
      for (let id = 5; id < 8; id++) expect(wait(id)).toBe(false);
      expect(wait(8)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('retires unknown before named workers on anonymous subagent completion', () => {
    vi.useFakeTimers();
    try {
      const guard = sleepGuard();
      const wait = (id: number) => {
        const stalled = guard.stalled({ type: 'item.completed', item: { type: 'tool_call', name: '', tool: 'sleep', id } });
        vi.advanceTimersByTime(6 * 60_000);
        return stalled;
      };
      guard.stalled({ type: 'item.completed', item: { type: 'sub_agent_activity', agent_thread_id: 'w1', kind: 'started' } });
      guard.stalled({ type: 'item.completed', item: { type: 'tool_call', name: 'Task' } });
      // Anonymous completion removes 'unknown' first, keeping 'w1' active.
      guard.stalled({ type: 'item.completed', item: { type: 'sub_agent_activity', kind: 'completed' } });
      for (let id = 0; id < 5; id++) expect(wait(id)).toBe(false);
      // Named completion then retires 'w1', allowing waits to stall.
      guard.stalled({ type: 'item.completed', item: { type: 'sub_agent_activity', agent_thread_id: 'w1', kind: 'completed' } });
      for (let id = 5; id < 8; id++) expect(wait(id)).toBe(false);
      expect(wait(8)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('fast-stalls one-way request_user_input waits while leaving app-server turns unaffected', () => {
    const oneWay = sleepGuard({ allowAsyncUserInput: false });
    expect(oneWay.stalled({ type: 'item.completed', item: { type: 'tool_call', name: 'request_user_input_async' } })).toBe(false);
    expect(oneWay.stalled({ type: 'item.started', item: { type: 'sleep' } })).toBe(true);

    // Subsequent workspace progress or reset clears the pending user-input state.
    const progressed = sleepGuard({ allowAsyncUserInput: false });
    progressed.stalled({ type: 'item.completed', item: { type: 'tool_call', tool: 'request_user_input' } });
    progressed.stalled({ type: 'item.completed', item: { type: 'command_execution', command: 'node --test' } });
    expect(progressed.stalled({ type: 'item.started', item: { type: 'tool_call', name: 'clock.sleep' } })).toBe(false);
    progressed.stalled({ type: 'item.completed', item: { type: 'tool_call', name: 'request_user_input_async' } });
    progressed.reset();
    expect(progressed.stalled({ type: 'item.completed', item: { type: 'tool_call', name: 'sleep_tool' } })).toBe(false);

    // Active subagents still suppress fast-stall until cleared.
    const withWorker = sleepGuard({ allowAsyncUserInput: false });
    withWorker.stalled({ type: 'item.completed', item: { type: 'subagent_activity', agent_thread_id: 'w1', kind: 'started' } });
    withWorker.stalled({ type: 'item.completed', item: { type: 'tool_call', name: 'request_user_input_async' } });
    expect(withWorker.stalled({ type: 'item.started', item: { type: 'sleep' } })).toBe(false);

    // Default / app-server mode does not fast-stall on a single wait, unless transport falls back to exec.
    for (const guard of [sleepGuard(), sleepGuard({ allowAsyncUserInput: true })]) {
      guard.stalled({ type: 'item.completed', item: { type: 'tool_call', name: 'request_user_input_async' } });
      expect(guard.stalled({ type: 'item.started', item: { type: 'sleep' } })).toBe(false);
    }
    const fallback = sleepGuard({ allowAsyncUserInput: true });
    fallback.stalled({ type: 'transport.fallback', transport: 'exec' });
    fallback.stalled({ type: 'item.completed', item: { type: 'tool_call', name: 'request_user_input_async' } });
    fallback.stalled({ type: 'item.completed', item: { type: 'agent_message', text: 'Waiting on your answer.' } });
    expect(fallback.stalled({ type: 'item.started', item: { type: 'tool_call', name: 'sleep' } })).toBe(true);
  });

  it.each([
    { type: 'subagent_activity', agent_thread_id: 'child', kind: 'started' },
    { type: 'tool_call', name: 'Task' },
  ])('forgets an unfinished $type after a disconnect and detects mixed-case sleeps on retry', async worker => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const { run } = scripted(['completed'], {
        backoff: { wait: async () => {} },
        turnRunner: async turn => {
          if (++attempts === 1) {
            turn.onEvent!({ type: 'item.completed', item: worker });
            throw new Error('ECONNRESET');
          }
          if (attempts === 2) {
            for (let id = 0; id < 4; id++) {
              turn.onEvent!({ type: 'item.completed', item: { type: 'tool_call', name: 'Sleep_Tool', id } });
              vi.advanceTimersByTime(5 * 60_000);
            }
            expect(turn.abortSignal!.aborted).toBe(true);
            return { ...result(''), ok: false, cancelled: true };
          }
          return result('Done');
        },
      });
      expect(await run()).toMatchObject({ ok: true, turns: 2, cancelled: false });
      expect(attempts).toBe(3);
    } finally { vi.useRealTimers(); }
  });

  it.each(['sleep', 'shell', 'polling', 'short wait', 'active subagent', 'working', 'single wait'] as const)(
    'checks for a sustained polling loop during %s activity', async mode => {
      vi.useFakeTimers();
      try {
        let interrupted = false;
        const { run } = scripted(['completed'], { turnRunner: async turn => {
          if (turn.resumeThreadId) {
            expect(turn.prompt).toContain('retry');
            return result('Done');
          }
          const emit = (item: object) => turn.onEvent!({ type: 'item.completed', item });
          if (mode === 'active subagent') emit({ type: 'collab_tool_call', tool: 'spawn_agent',
            agents_states: { worker: { status: 'running' } } });
          for (let id = 0; id < 8; id++) {
            if (mode === 'working') emit({ type: 'command_execution', command: 'node --test' });
            if (mode !== 'polling' && (mode !== 'single wait' || id === 0)) {
              emit(mode === 'shell' ? { type: 'command_execution', command: "/bin/sh -lc 'sleep 180'" } : { type: 'sleep', id });
            }
            if (turn.abortSignal?.aborted) { interrupted = true; break; }
            vi.advanceTimersByTime(mode === 'short wait' ? 5_000 : 180_000);
            if (mode !== 'single wait') emit({ type: 'command_execution', command: 'node "$FORGE_CLI" issue view 1' });
            if (turn.abortSignal?.aborted) { interrupted = true; break; }
          }
          return { ...result('Working'), ok: !interrupted, cancelled: interrupted };
        } });
        const deadlock = mode === 'sleep' || mode === 'shell' || mode === 'polling';
        expect(await run()).toMatchObject({ ok: true, cancelled: false, turns: deadlock ? 2 : 1, oracleTurns: 0 });
        expect(interrupted).toBe(deadlock);
        expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); }
    });

  it('sends exactly one handoff turn at the cap and accepts a verified finish', async () => {
    const { prompts, run } = scripted(['needs_continue', 'completed'], { policy: { ...policy, maxOuterTurns: 1 } });
    expect(await run()).toMatchObject({ ok: true, turns: 2, timedOut: false });
    expect(prompts[1]).toMatch(/wrap up/i);
  });
  it('does not renew the handoff budget indefinitely', async () => {
    const { prompts, run } = scripted(['needs_continue', 'needs_continue'], { policy: { ...policy, maxOuterTurns: 1 } });
    expect(await run()).toMatchObject({ ok: false, turns: 2, timedOut: false });
    expect(prompts.filter(p => p.includes('wrap up'))).toHaveLength(1);
  });
  it('respects an explicit stop policy', async () => {
    const { run } = scripted(['needs_continue'], { policy: { ...policy, maxOuterTurns: 1, onCap: 'stop' } });
    expect(await run()).toMatchObject({ ok: false, turns: 1, timedOut: false });
  });
  it('keeps the human answer when the final turn must also wrap up', async () => {
    const { prompts, run } = scripted(['needs_human_or_owner', 'completed'], {
      policy: { ...policy, maxOuterTurns: 1 }, human: async () => productAnswer,
    });
    expect(await run()).toMatchObject({ ok: true, turns: 2 });
    expect(prompts[1]).toContain(productAnswer);
    expect(prompts[1]).toContain('wrap up');
  });
  it('supports unlimited conversations beyond the default sixteen turns', async () => {
    const { run } = scripted([...Array(23).fill('needs_continue'), 'completed'], { policy: { ...policy, maxOuterTurns: 0 } });
    expect(await run()).toMatchObject({ ok: true, turns: 24 });
  });
  it('counts one native turn with hundreds of tool calls and a direct human answer', async () => {
    const human = vi.fn(async () => productAnswer);
    const { run } = scripted(['completed'], {
      human, transport: 'app-server', policy: { ...policy, maxOuterTurns: 1 },
      turnRunner: async turn => {
        for (let i = 0; i < 200; i++) turn.onEvent?.({ type: 'item.completed', id: i });
        expect(await turn.onUserInput!(question)).toBe(productAnswer);
        return result('Done');
      },
    });
    expect(await run()).toMatchObject({ ok: true, turns: 1, oracleTurns: 0 });
    expect(human).toHaveBeenCalledWith({ question, source: 'native_tool' }, expect.any(AbortSignal));
  });
  it.each([0, 1, 2])('bounds recovery to %i nudges without consulting a person', async maxEnvRecoveryNudges => {
    const human = vi.fn(async () => productAnswer);
    const { run, prompts } = scripted(Array(3).fill('needs_env_recovery'), { human, policy: { ...policy, maxEnvRecoveryNudges } });
    expect(await run()).toMatchObject({ ok: false, turns: 1 + maxEnvRecoveryNudges });
    expect(prompts.slice(1).every(p => p.includes('retry'))).toBe(true);
    expect(human).not.toHaveBeenCalled();
  });
  it('includes a delayed supervisor decision in a positive task deadline', async () => {
    const { run } = scripted([], { timeoutSec: 0.03, supervisor: { async classify() {
      await new Promise(resolve => setTimeout(resolve, 80));
      return { intent: 'completed', question: '', usage: emptyUsage() };
    } } });
    expect(await run()).toMatchObject({ ok: false, timedOut: true, cancelled: false });
  });
  it('pauses a positive task deadline while a person is deciding', async () => {
    const { run } = scripted(['needs_human_or_owner', 'completed'], {
      timeoutSec: 0.1, human: async () => { await new Promise(resolve => setTimeout(resolve, 160)); return productAnswer; },
    });
    expect(await run()).toMatchObject({ ok: true, timedOut: false });
  });
  it('keeps the active deadline running during nonblocking native questions', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    try {
      const { run } = scripted(['completed'], {
        timeoutSec: 1, transport: 'app-server',
        human: async () => { vi.advanceTimersByTime(1100); return productAnswer; },
        turnRunner: async turn => {
          await turn.onUserInput!(question, undefined, false);
          return result('Done');
        },
      });
      expect(await run()).toMatchObject({ ok: false, timedOut: true, cancelled: false });
    } finally { vi.useRealTimers(); }
  });
  it('does not accept completed text from a failed process', async () => {
    const { run } = scripted(['completed'], {
      policy: { ...policy, maxEnvRecoveryNudges: 0 },
      turnRunner: async () => ({ ...result('Done'), ok: false, exitCode: 1 }),
    });
    expect(await run()).toMatchObject({ ok: false, turns: 1 });
  });
});

describe('managed process deadlines', () => {
  const launch = (text: string, timeoutMs?: number, idleStallMinutes?: number) =>
    spawnManaged({ cmd: process.execPath, args: ['-e', text], cwd: '.', timeoutMs, idleStallMinutes });
  it.each([undefined, 0, -1])('creates no kill timer when timeout is %s', async timeout => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    try {
      const execution = launch('setTimeout(() => process.stdout.write("done"), 50)', timeout);
      expect(timers).not.toHaveBeenCalled();
      expect(await execution).toMatchObject({ timedOut: false, stdout: 'done', exitCode: 0 });
    } finally { timers.mockRestore(); }
  });
  it('bounds pipe drainage after a timeout even with detached descendants', async () => {
    const run = await launch(`require('node:child_process').spawn('/bin/sleep', ['2'], {
      detached: true, stdio: ['ignore', 'inherit', 'inherit']
    }).unref(); setTimeout(() => {}, 5000);`, 150);
    expect(run.timedOut).toBe(true);
    expect(run.elapsedMs).toBeLessThan(500);
  });
  it('does not attempt a spawn or return a diagnostic for work cancelled in the queue', async () => {
    const run = await spawnManaged({ cmd: './no-such-agent', args: [], cwd: '.', abortSignal: AbortSignal.abort() });
    expect(run).toMatchObject({ cancelled: true, timedOut: false, exitCode: null, stderr: '', stdout: '' });
  });
  it('keeps line events intact across chunks, CRLF and final fragments even with a short capture limit', async () => {
    const out: string[] = [], err: string[] = [];
    const run = await spawnManaged({
      cmd: process.execPath, cwd: '.', captureLimit: 3, stdin: 'go',
      args: ['-e', String.raw`process.stdin.resume().once('end', () => {
        process.stdout.write('ready\r');
        process.stderr.write('starting\nend');
        setImmediate(() => process.stdout.write('\n\nfinal'));
      })`],
      onStdoutLine: line => out.push(line), onStderrLine: line => err.push(line),
    });
    expect(run).toMatchObject({ exitCode: 0, stdout: 'nal', stderr: 'end' });
    expect(out).toEqual(['ready', '', 'final']);
    expect(err).toEqual(['starting', 'end']);
  });
  it('caps child probes and never rounds a short or expired budget down to unlimited', () => {
    vi.spyOn(performance, 'now').mockReturnValue(102.25);
    try {
      expect(probeTimeout(3000)).toBe(3000);
      expect(probeTimeout(3000, 10_000)).toBe(3000);
      expect(probeTimeout(3000, 107.5)).toBe(6);
      expect(probeTimeout(3000, 102.25)).toBe(1);
      expect(probeTimeout(3000, 0)).toBe(1);
    } finally { vi.restoreAllMocks(); }
  });

  it('does not extend the wall limit on activity or restart a stopped clock', () => {
    vi.useFakeTimers();
    try {
      const expired = vi.fn();
      const timer = deadlines(1_000, .01, expired);
      vi.advanceTimersByTime(500);
      timer.progress();
      timer.pause();
      timer.pause();
      vi.advanceTimersByTime(10_000);
      timer.resume();
      vi.advanceTimersByTime(499);
      timer.progress();
      expect(expired).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(expired).toHaveBeenCalledWith(false);
      timer.stop();
      timer.progress();
      timer.pause();
      timer.resume();
      expect(expired).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('chains a positive budget larger than the maximum native timer', async () => {
    expect(await launch('setTimeout(() => {}, 30)', 2 ** 32)).toMatchObject({ timedOut: false, exitCode: 0 });
  });
  it('refreshes the idle deadline for partial output on either stream', async () => {
    const run = await launch(`let i = 0;
    const ticker = setInterval(() => {
      (i++ % 2 ? process.stdout : process.stderr).write("x");
      if (i === 8) clearInterval(ticker);
    }, 110)`, 0, 0.008);
    expect(run).toMatchObject({ timedOut: false, exitCode: 0, stdout: 'xxxx', stderr: 'xxxx' });
  });
  it('terminates an idle process independently of the disabled wall budget', async () => {
    expect(await launch('setInterval(() => {}, 5000)', 0, 0.005)).toMatchObject({ timedOut: true, idleStalled: true });
  });
});

describe('independent transport budget', () => {
  it('counts a cancelled attempt once, including work already reported by the harness', async () => {
    const stop = new AbortController();
    const partial = { ...result(''), ok: false, cancelled: true };
    const runner = vi.fn(async () => { stop.abort(); return partial; });
    const { run } = scripted([], { abortSignal: stop.signal, turnRunner: runner });
    expect(await run()).toMatchObject({ cancelled: true, turns: 1, usage: partial.usage, threadId: partial.threadId });
    expect(runner).toHaveBeenCalledOnce();
  });

  it('uses active time across a clock adjustment, human reply and transport retry', async () => {
    vi.useFakeTimers();
    try {
      const remaining: number[] = [];
      const { run } = scripted(['needs_human_or_owner', 'completed'], {
        timeoutSec: 1, human: async () => {
          await vi.advanceTimersByTimeAsync(30_000);
          return productAnswer;
        },
        backoff: { wait: async ms => { await vi.advanceTimersByTimeAsync(ms); }, random: () => 0.5 },
        turnRunner: async options => {
          remaining.push(options.timeoutSec);
          await vi.advanceTimersByTimeAsync(200);
          if (remaining.length === 1) vi.setSystemTime(Date.now() + 60_000);
          return remaining.length === 2 ? { ...result(''), ok: false, status: 503 } : result('Done');
        },
      });
      const outcome = await run();
      expect(outcome).toMatchObject({ ok: true, timedOut: false, turns: 2, elapsedMs: 600 });
      expect(outcome.exchanges[0].elapsedMs).toBe(30_000);
      expect(remaining).toEqual([1, .8, .6]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('backs off 5, 15 and 45 seconds without spending turns, task time, or recovery nudges', async () => {
    vi.useFakeTimers();
    try {
      const waits: number[] = [], threads: (string | null | undefined)[] = [];
      const { run } = scripted(['completed'], { timeoutSec: 1, policy: { ...policy, maxEnvRecoveryNudges: 0, maxOuterTurns: 1 },
        backoff: { random: () => .5, wait: async ms => { waits.push(ms); await vi.advanceTimersByTimeAsync(ms); } },
        turnRunner: async o => {
          threads.push(o.resumeThreadId);
          if (threads.length === 1) return { ...result(''), ok: false, status: 429 };
          if (threads.length === 2) throw new Error('HTTP 503');
          if (threads.length === 3) return result('');
          return result('Done');
        } });
      const answer = await run();
      expect(waits).toEqual([5000, 15000, 45000]);
      expect(threads).toEqual([null, 'scripted-thread', 'scripted-thread', 'scripted-thread']);
      expect(answer).toMatchObject({ ok: true, turns: 1, elapsedMs: 0, usage: { totalTokens: 14400 } });
    } finally { vi.useRealTimers(); }
  });
  it.each([401, 403, 404])('fails immediately on a non-retryable HTTP %s', async status => {
    const attempts = vi.fn(async () => ({ ...result(''), ok: false, status }));
    const { run } = scripted([], { turnRunner: attempts });
    expect((await run()).errors[0]).toContain(String(status));
    expect(attempts).toHaveBeenCalledTimes(1);
  });
  it('can cancel an exponential delay and caps retries independently of environment recovery', async () => {
    const ac = new AbortController();
    const retry = vi.fn(async () => ({ ...result(''), ok: false, status: 503, retryAfterSec: 10 }));
    const run = scripted([], { turnRunner: retry, backoff: { wait: async () => { } } }).run;
    expect(await run()).toMatchObject({ ok: false, turns: 1 });
    expect(retry).toHaveBeenCalledTimes(4);
    const pending = scripted([], { turnRunner: retry, abortSignal: ac.signal, onEvent: e => {
      if (e.type === 'transport.backoff') { expect(e.waitMs).toBeGreaterThanOrEqual(10000); ac.abort(); }
    } }).run();
    expect(await pending).toMatchObject({ cancelled: true, turns: 1 });
  });
});

it('fails a managed command when a successful child drops its input', async () => {
  const stdin = 'a'.repeat(4 * 1024 * 1024);
  const invoke = (code: string) => spawnManaged({ cmd: process.execPath, args: ['-e', code], stdin, cwd: '.' });
  expect((await invoke('process.exit(0)')).exitCode).not.toBe(0);
  expect((await invoke("require('node:fs').readFileSync(0)")).exitCode).toBe(0);
});

it('includes the initial ticket when wrapping up recovery without a session', async () => {
  const sent: string[] = [];
  const { run } = scripted(['needs_env_recovery', 'completed'], {
    policy: { ...policy, maxOuterTurns: 1 },
    turnRunner: async turn => {
      sent.push(turn.prompt);
      return { ...result('Ready.'), threadId: null };
    },
  });
  expect(await run()).toMatchObject({ ok: true, turns: 2 });
  expect(sent[1]).toMatch(/^Update the ledger\.\n\n[\s\S]*wrap up/i);
});

it('bounds unterminated process lines independently of capture size', async () => {
  const lines: string[] = [];
  const res = await spawnManaged({ cmd: process.execPath, args: ['-e', "process.stdout.write('界'.repeat(3000000))"],
    cwd: '.', captureLimit: 512, onStdoutLine: line => lines.push(line) });
  expect(res.exitCode).not.toBe(0);
  expect(res.stderr).toMatch(/line.*limit/i);
  expect(lines.length).toBe(0);
});
