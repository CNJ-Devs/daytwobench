import { afterEach, describe, expect, it, vi } from 'vitest';
import { externalHarness, type TurnOptions } from '../src/core/harness.js';
import { retryTurn, withBackoffPolicy } from '../src/core/backoff.js';
import { ModelSchema, type HarnessModel } from '../src/core/models.js';
import { checkHarness } from '../src/core/harness-registry.js';
import * as docker from '../src/core/docker.js';
import { modelRecord, manifest } from './harness-fixtures.js';

const spec = checkHarness(manifest);
const model = ModelSchema.parse(modelRecord('test', 'openai-responses', 'https://mock.invalid')) as HarnessModel;
const options: TurnOptions = { sandbox: 'workspace-write', prompt: 'Ticket', timeoutSec: 60, cwd: '/repo',
  model: model.id, codexHome: '/home', reasoningEffort: 'medium'};
const run = externalHarness(spec, model, { dir: '/run', armId: 'fixture', docker: true }).runTurn;
const result = { stdout: '', stderr: '', exitCode: 0, elapsedMs: 20, cancelled: false, timedOut: false, signal: null };
const start = { type: 'thread.started', thread_id: 'session1' };
const end = { type: 'turn.completed', usage: { input_tokens: 32, output_tokens: 8 } };
const answer = { type: 'item.completed', item: { type: 'agent_message', text: 'Done' } };
const terminal = [start, answer, end];
const emit = (send: (s: string) => void, events: unknown[]) => events.forEach(e => send(JSON.stringify(e)));
afterEach(() => vi.restoreAllMocks());

describe('external agent transport', () => {
  it('keeps retry accounting separate for empty and truncated streams and resumes an existing session', async () => {
    const invoke = vi.spyOn(docker, 'runDockerTurn')
      .mockResolvedValueOnce(result)
      .mockImplementationOnce(async (_opts, _ctx, send) => { emit(send, [start, answer]); return result; })
      .mockImplementationOnce(async (_opts, _ctx, send) => { emit(send, [start]); return result; })
      .mockImplementationOnce(async (opts, _ctx, send) => {
        expect(opts.resumeThreadId).toBe('session1');
        emit(send, terminal); return result;
      });
    const delays: number[] = [];
    const value = await withBackoffPolicy({ random: () => 0.5, wait: async time => { delays.push(time); } }, () => retryTurn(run, options));
    expect(delays).toEqual([5000, 15000, 45000]);
    expect(value).toMatchObject({ ok: true, finalMessage: 'Done', threadId: 'session1', transportInterrupted: false });
    expect(invoke).toHaveBeenCalledTimes(4);
  });
  it.each(['request timed out', 'Native API state operation timed out'])('backs off after %s', async message => {
    const invoke = vi.spyOn(docker, 'runDockerTurn')
      .mockRejectedValueOnce(new Error(message))
      .mockImplementationOnce(async (_opts, _ctx, send) => { emit(send, terminal); return result; });
    const wait = vi.fn(async () => {});
    const turn = await withBackoffPolicy({ wait, random: () => 0.5 }, () => retryTurn(run, options));
    expect(turn.ok).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(wait.mock.calls).toEqual([[5000, undefined]]);
  });
  it.each([401, 403, 404])('never retries a provider rejection (%i)', async status => {
    const invoke = vi.spyOn(docker, 'runDockerTurn').mockResolvedValue({ ...result, status, exitCode: 1 });
    await expect(retryTurn(run, options)).rejects.toThrow('HTTP ' + status);
    expect(invoke).toHaveBeenCalledOnce();
  });
  it.each([{ cancelled: true }, { timedOut: true }, { timedOut: true, idleStalled: true }])('keeps the interruption cause without retrying %#', async cause => {
    const invoke = vi.spyOn(docker, 'runDockerTurn').mockResolvedValue({ ...result, ...cause, exitCode: null });
    expect(await retryTurn(run, options)).toMatchObject({ ...cause, ok: false, transportInterrupted: false });
    expect(invoke).toHaveBeenCalledOnce();
  });
  it.each(['missing', 'mismatch', 'malformed'])('fails closed on a %s session without recovery prompts or diagnostic dumps', async mode => {
    const invoke = vi.spyOn(docker, 'runDockerTurn').mockImplementation(async (_opts, _ctx, send, diagnostic) => {
      if (mode === 'malformed') send('private-invalid-json');
      else emit(send, mode === 'missing' ? [answer, end] : terminal);
      diagnostic('private debug output');
      return result;
    });
    const partial = vi.fn();
    await expect(retryTurn(run, { ...options, resumeThreadId: mode === 'missing' ? null : 'older' }, partial))
      .rejects.toThrow(/invalid events/);
    expect(invoke).toHaveBeenCalledOnce();
    expect(partial).toHaveBeenCalledWith(expect.objectContaining({ ok: false, protocolError: true, finalMessage: '' }));
    expect(JSON.stringify(partial.mock.calls)).not.toContain('private');
  });
});

it('requires a fresh message and completion for every normalized turn', async () => {
  for (const tail of [[], [answer], [end]]) {
    vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
      emit(send, [...terminal, { type: 'turn.started' }, ...tail]);
      return result;
    });
    expect.soft(await run(options)).toMatchObject({ ok: false, finalMessage: '', transportInterrupted: tail[0] !== end });
  }
});

it('records declined normalized commands and edits as failed operations', async () => {
  vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
    const declined = (item: object) => ({ type: 'item.completed', item: { ...item, status: 'declined' } });
    emit(send, [start, declined({ type: 'command_execution', command: 'test' }),
      declined({ type: 'file_change', changes: [{ path: 'src/file' }] }), answer, end]);
    return result;
  });
  const events: unknown[] = [];
  const out = await run({ ...options, onEvent: event => events.push(event) });
  expect(out).toMatchObject({ commands: [{ status: 'failed' }], fileChanges: [] });
  expect(events).toContainEqual(expect.objectContaining({ item: expect.objectContaining({ type: 'file_change', status: 'failed' }) }));
});

it('requires the provider endpoint on the initial online harness invocation', () => {
  const noEnv = { ...manifest, providerEnv: undefined };
  expect(() => checkHarness({ ...noEnv, resumeArgs: [...manifest.resumeArgs, '{{baseUrl}}'] })).toThrow();
  expect(checkHarness({ ...noEnv, args: [...manifest.args, '{{baseUrl}}'] }).id).toBe(manifest.id);
});

it.each(['turn.failed', 'turn.cancelled'])('keeps a normalized terminal receipt exactly once on %s', async type => {
  vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
    emit(send, [start, answer, { ...end, type }]);
    return result;
  });
  const events: Record<string, unknown>[] = [];
  const out = await run({ ...options, controllerTurn: 1, onEvent: event => events.push(event) });
  expect.soft(out).toMatchObject({ ok: false, usage: { totalTokens: 40 } });
  expect(events.filter(e => e.usage)).toMatchObject([{ type, controllerTurn: 1, usage: end.usage }]);
});

it('P1 review propagates normalized cancellation even after a clean exit', async () => {
  const invoke = vi.spyOn(docker, 'runDockerTurn').mockImplementation(async (_, _ctx, send) => {
    emit(send, [start, { ...end, type: 'turn.cancelled' }]);
    return result;
  });
  expect(await retryTurn(run, options)).toMatchObject({ ok: false, cancelled: true, usage: { totalTokens: 40 } });
  expect(invoke).toHaveBeenCalledOnce();
  invoke.mockImplementationOnce(async (_, _ctx, send) => {
    emit(send, [{ ...end, type: 'turn.cancelled' }]);
    return result;
  });
  expect(await retryTurn(run, options)).toMatchObject({ cancelled: true, usage: { totalTokens: 40 } });
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('P2 review rejects non-object JSONL records inside an otherwise valid stream', async () => {
  for (const value of [null, [], 0, 'value', true]) {
    vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
      emit(send, [start, value, answer, end]);
      return result;
    });
    await expect.soft(retryTurn(run, options)).rejects.toThrow(/invalid events/);
  }
});

it('retains only matching receipts after a malformed event without accepting further output', async () => {
  for (const foreign of [false, true]) {
    vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
      emit(send, [start]);
      send('{bad');
      if (foreign) emit(send, [{ ...start, thread_id: 'other' }]);
      emit(send, [answer, end]);
      return result;
    });
    const events: unknown[] = [];
    const turn = await run({ ...options, onEvent: e => events.push(e) });
    expect.soft(turn).toMatchObject({ ok: false, protocolError: true, transportInterrupted: false,
      threadId: 'session1', finalMessage: '', usage: { totalTokens: foreign ? 0 : 40 } });
    expect(JSON.stringify(events)).not.toContain('Done');
  }
  vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
    send('{bad');
    emit(send, [start, { ...end, thread_id: 'other' }]);
    return result;
  });
  expect(await run(options)).toMatchObject({ protocolError: true, threadId: null, usage: { totalTokens: 0 } });
});

it('rejects output after a terminal receipt and never charges a duplicate', async () => {
  for (const tail of [[answer], [end], [{ ...end, type: 'turn.cancelled' }]]) {
    vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
      emit(send, [...terminal, ...tail]);
      return result;
    });
    expect.soft(await run(options)).toMatchObject({ ok: false, protocolError: true, finalMessage: '', usage: { totalTokens: 40 } });
  }
});

it('rejects malformed usage on every normalized terminal', async () => {
  for (const type of ['turn.completed', 'turn.failed', 'turn.cancelled']) {
    for (const bad of ['bad', -1, 2 ** 53]) {
      vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
        emit(send, [start, answer, { type, usage: { input_tokens: bad } }]);
        return result;
      });
      expect.soft(await run(options)).toMatchObject({ ok: false, protocolError: true, transportInterrupted: false });
    }
  }
});

it('stops an unresumable harness after a nonzero exit with recorded work', async () => {
  const invoke = vi.spyOn(docker, 'runDockerTurn').mockImplementation(async (_, _ctx, send) => {
    emit(send, [{ type: 'item.completed', item: { type: 'command_execution', command: 'pwd', exit_code: 0 } }]);
    return { ...result, exitCode: 1 };
  });
  const interrupted = vi.fn();
  await expect(retryTurn(run, options, interrupted)).rejects.toThrow(/without a resumable session/);
  expect(interrupted).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledOnce();
});

it('blocks ticket replay after an idle stall with work but no resumable session', async () => {
  const invoke = vi.spyOn(docker, 'runDockerTurn').mockImplementation(async (_, _ctx, send) => {
    emit(send, [{ type: 'item.completed', item: { type: 'command_execution', command: 'pwd', exit_code: 0 } }]);
    return { ...result, exitCode: null, timedOut: true, idleStalled: true };
  });
  const charge = vi.fn();
  await expect(retryTurn(run, options, charge)).rejects.toThrow(/without a resumable session/);
  expect(charge).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledOnce();
});

it.each(['Codex stdio disconnected.', 'Codex exited before turn completion.'])('backs off after native transport error %s', async message => {
  const wait = vi.fn(async () => {});
  vi.spyOn(docker, 'runDockerTurn').mockImplementation(async (_opts, _ctx, send) => { emit(send, terminal); return result; });
  const invoke = vi.fn(run).mockRejectedValueOnce(new Error(message));
  const value = await withBackoffPolicy({ wait }, () => retryTurn(invoke, options));
  expect(value.ok).toBe(true);
  expect(wait).toHaveBeenCalledOnce();
});

it.each(['Write', 'Edit', 'other'])('blocks unresumable pathless %s replay', async name => {
  const invoke = vi.spyOn(docker, 'runDockerTurn').mockImplementation(async (_, _ctx, send) => {
    emit(send, [{ type: 'item.completed', item: { type: 'tool_call', name, input: {} } }]);
    return result;
  });
  await expect(withBackoffPolicy({ wait: async () => {} }, () => retryTurn(run, options)))
    .rejects.toThrow(/without a resumable session/);
  expect(invoke).toHaveBeenCalledOnce();
  invoke.mockImplementationOnce(async (_, _ctx, send) => {
    emit(send, [{ type: 'item.completed', item: { type: 'tool_call', name: 'Read' } }]);
    return result;
  }).mockImplementationOnce(async (_, _ctx, send) => { emit(send, [answer, end]); return result; });
  const read = { ...options, ephemeral: true, sandbox: 'read-only' as const };
  expect((await withBackoffPolicy({ wait: async () => {} }, () => retryTurn(run, read))).ok).toBe(true);
});

it.each(['command_execution', 'file_change', 'file_read', 'tool_call', 'mcp_tool_call', 'completed MCP'])(
  'retires normalized progress on action boundary %s', async type => {
    vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
      const action = type === 'completed MCP' ? { type: 'item.completed', item: { type: 'mcp_tool_call' } }
        : { type: 'item.started', item: { type } };
      emit(send, [start, answer, action, end]);
      return result;
    });
    expect(await run(options)).toMatchObject({ ok: false, finalMessage: '', transportInterrupted: false });
  });

it.each([
  { type: 'sleep' },
  { type: 'tool_call', name: 'sleep' },
  { type: 'tool_call', name: 'Sleep_Tool' },
  { type: 'tool_call', name: '', tool: 'clock.sleep' },
  { type: 'tool_call', name: 'request_user_input' },
  { type: 'tool_call', tool: 'request_user_input_async' },
])('preserves finalMessage without workspace work for wait/input item %j', async item => {
  vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
    emit(send, [start, answer, { type: 'item.started', item }, { type: 'item.completed', item }, end]);
    return result;
  });
  const out = await run(options);
  expect(out).toMatchObject({ ok: true, finalMessage: 'Done', performedWork: false });
  expect(out.awaitingUserInput).toBeUndefined();
});

it('preserves pending question text when a normalized turn is aborted after request_user_input_async and sleep', async () => {
  vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
    emit(send, [
      start,
      { type: 'item.completed', item: { type: 'agent_message', text: 'Should we ship to Canada only?' } },
      { type: 'item.completed', item: { type: 'tool_call', name: 'request_user_input_async' } },
      { type: 'item.started', item: { type: 'sleep' } },
    ]);
    return { ...result, exitCode: null, cancelled: true };
  });
  expect(await run(options)).toMatchObject({
    ok: false,
    cancelled: true,
    finalMessage: 'Should we ship to Canada only?',
    awaitingUserInput: true,
    performedWork: false,
  });
});

it('does not resurrect stale text when a fatal error precedes request_user_input_async on an aborted normalized turn', async () => {
  vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
    emit(send, [
      start,
      { type: 'item.completed', item: { type: 'agent_message', text: 'Stale draft question?' } },
      { type: 'item.completed', item: { type: 'error', message: 'fatal stream error' } },
      { type: 'item.completed', item: { type: 'tool_call', name: 'request_user_input_async' } },
      { type: 'item.started', item: { type: 'sleep' } },
    ]);
    return { ...result, exitCode: null, cancelled: true };
  });
  expect(await run(options)).toMatchObject({
    ok: false,
    cancelled: true,
    finalMessage: '',
    awaitingUserInput: true,
  });
});

it('retries interrupted bridge output even with a progress message', async () => {
  const invoke = vi.spyOn(docker, 'runDockerTurn').mockImplementation(async (_, _ctx, send) => { emit(send, terminal); return result; });
  const good = await run(options);
  const attempt = vi.fn(run).mockResolvedValueOnce({ ...good, ok: false, transportInterrupted: true, finalMessage: 'Working' });
  const reply = await withBackoffPolicy({ wait: async () => {} }, () => retryTurn(attempt, options));
  expect(reply.finalMessage).toBe('Done');
  expect(invoke.mock.calls[1][0].resumeThreadId).toBe('session1');
});

it('routes unexpected thread closure through backoff', async () => {
  const wait = vi.fn(async () => {});
  vi.spyOn(docker, 'runDockerTurn').mockImplementation(async (_, _ctx, send) => { emit(send, terminal); return result; });
  const invoke = vi.fn(run).mockRejectedValueOnce(new Error('Codex closed the thread unexpectedly.'));
  expect((await withBackoffPolicy({ wait }, () => retryTurn(invoke, options))).ok).toBe(true);
  expect(wait).toHaveBeenCalledOnce();
});

it('does not retry an acknowledged turn without a final answer', async () => {
  const attempt = vi.spyOn(docker, 'runDockerTurn').mockImplementation(async (_, _ctx, send) => {
    emit(send, [start, answer, { type: 'item.completed', item: { type: 'file_read', path: 'README.md' } }, end]);
    return result;
  });
  const reply = await withBackoffPolicy({ wait: async () => {} }, () => retryTurn(run, options));
  expect(reply).toMatchObject({ ok: false, finalMessage: '', transportInterrupted: false });
  expect(attempt).toHaveBeenCalledOnce();
});

it('honors HTTP dates for bounded retry delays', async () => {
  const { retryAfterSeconds } = await import('../src/core/backoff.js');
  vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2025, 0, 1) + 400);
  expect(retryAfterSeconds('Wed, 01 Jan 2025 00:00:02 GMT')).toBe(2);
  expect(retryAfterSeconds('Tue, 31 Dec 2024 23:59:59 GMT')).toBe(0);
  expect(retryAfterSeconds('Thu, 02 Jan 2025 12:00:00 GMT')).toBe(86400);
  expect(retryAfterSeconds('5')).toBe(5);
  expect(retryAfterSeconds('000000120')).toBe(120);
  expect(retryAfterSeconds('000000000000')).toBe(0);
  expect(retryAfterSeconds('999999999999')).toBe(86400);
  for (const bad of ['-1', '1.5', 'not a date', '2025-01-02', 'Sat, 31 Feb 2025 10:00:00 GMT']) expect(retryAfterSeconds(bad)).toBeUndefined();
});

it('charges already-observed usage when external harness terminal output fails', async () => {
  const onInterruptedUsage = vi.fn();
  vi.spyOn(docker, 'runDockerTurn').mockImplementationOnce(async (_, _ctx, send) => {
    emit(send, [start, answer, { type: 'turn.completed', usage: { input_tokens: 40, output_tokens: 2 } }]);
    return result;
  });
  await expect(run({
    ...options,
    onInterruptedUsage,
    onEvent: event => {
      if (event.type === 'turn.completed') throw new Error('terminal sink failed');
    },
  })).rejects.toThrow('terminal sink failed');
  expect(onInterruptedUsage).toHaveBeenCalledOnce();
  expect(onInterruptedUsage.mock.calls[0][0].totalTokens).toBe(42);
});
