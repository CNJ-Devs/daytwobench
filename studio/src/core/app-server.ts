import { isRecord } from './input.js';
import { gitDirectoryPattern } from './patterns.js';
import { version as studioVersion } from './release-info.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { agentProcessEnv, providerSettings } from './codex-runner.js';
import type { TurnOptions } from './harness.js';
import { registerGroup } from './managed-groups.js';
import { deadlines, emptyProcess, type ManagedRunResult } from './process.js';

/** Only unsupported transports that have never received turn/start may be retried. */
export class NativeUnavailableError extends Error {
  constructor() {
    super('Codex app-server stdio is unavailable.');
    this.name = 'NativeUnavailableError';
  }
}

// The subset of the app-server v2 protocol used here. Never pass a whole server
// envelope to the exec event stream. It can include configuration and history.
type RequestId = number | string;
type Workspace = {
  cwd: string;
  runtimeWorkspaceRoots: string[];
  model: string;
  approvalPolicy: 'never';
};
type ThreadParams = Workspace & { sandbox: 'workspace-write' };
type ClientMessage =
  | { id: number; method: 'initialize'; params: {
    clientInfo: { name: string; title: null; version: string };
    capabilities: { experimentalApi: true; requestAttestation: false };
  } }
  | { method: 'initialized' }
  | { id: number; method: 'thread/start'; params: ThreadParams & { ephemeral?: boolean } }
  | { id: number; method: 'thread/resume'; params: ThreadParams & { threadId: string; excludeTurns: true } }
  | { id: number; method: 'turn/start'; params: Workspace & {
    threadId: string; effort?: string; outputSchema?: unknown;
    input: { type: 'text'; text: string; text_elements: [] }[];
    sandboxPolicy: {
      type: 'workspaceWrite'; writableRoots: string[]; networkAccess: false;
      excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean;
    };
  } }
  | { id: number; method: 'turn/interrupt'; params: { threadId: string; turnId: string } }
  | { id: number; method: 'thread/unsubscribe'; params: { threadId: string } }
  | { id: RequestId; result: { answers: Record<string, { answers: string[] }> } }
  | { id: RequestId; error: { code: number; message: string } };

const id = z.string().min(1);
const requestId = z.union([z.number().int().safe(), z.string()]);
const envelope = z.object({
  method: id.optional(), id: requestId.optional(), params: z.record(z.unknown()).optional(),
  result: z.unknown(), error: z.object({ code: z.number() }).optional(),
});
const threadResponse = z.object({
  thread: z.object({ id }), approvalPolicy: z.literal('never').optional(),
  sandbox: z.object({ type: z.literal('workspaceWrite'), networkAccess: z.literal(false).optional() }).optional(),
});
const turn = z.object({ id, status: z.enum(['inProgress', 'failed', 'interrupted', 'completed']), error: z.unknown(),
  items: z.array(z.unknown()).optional() });
const userInput = z.object({
  threadId: id, turnId: id, isBlocking: z.boolean().default(true),
  questions: z.array(z.object({
    id, question: z.string().trim().min(1), isSecret: z.literal(false),
    options: z.array(z.object({ label: id, description: z.string() })).nullish(),
  })).nonempty().refine(qs => new Set(qs.map(q => q.id)).size === qs.length),
});
const count = z.number().int().nonnegative().safe();
const counts = z.object({
  inputTokens: count, cachedInputTokens: count, outputTokens: count, reasoningOutputTokens: count,
}).refine(value => value.cachedInputTokens <= value.inputTokens);
const httpStatus = z.number().int().min(400).max(599);
const retryDelay = z.number().int().min(0).max(86_400);
type NativeResult = ManagedRunResult & { status?: number; retryAfterSec?: number };
// Preserve structured transport metadata only. Providers can include private text in errors.
function failureMetadata(error: unknown) {
  if (!isRecord(error)) return {};
  const causes = isRecord(error.codexErrorInfo) ? Object.values(error.codexErrorInfo).filter(isRecord) : [];
  for (const record of [error, ...causes]) {
    const status = httpStatus.safeParse(record.httpStatusCode ?? record.status);
    if (!status.success) continue;
    const delay = retryDelay.safeParse(error.retryAfterSec ?? record.retryAfterSec);
    return { status: status.data, ...(delay.success && { retryAfterSec: delay.data }) };
  }
  return {};
}
const usageUpdate = z.object({ total: counts, last: counts.optional() });
export type NativeUsage = { previous?: { threadId: string; total: z.infer<typeof counts> } };
const actionStatus = z.enum(['inProgress', 'completed', 'failed', 'declined']);
const tracedItem = z.discriminatedUnion('type', [
  z.object({ type: z.literal('contextCompaction'), id }),
  z.object({ type: z.literal('agentMessage'), id, text: z.string(),
    phase: z.enum(['commentary', 'partial_answer', 'final_answer']).nullish() }),
  z.object({ type: z.literal('commandExecution'), id, command: z.string(), status: actionStatus, exitCode: z.number().nullable() }),
  z.object({ type: z.literal('fileChange'), id, status: actionStatus, changes: z.array(z.object({
    path: id, kind: z.object({ type: z.enum(['add', 'delete', 'update']) }),
  })) }),
]);

function execItem(raw: unknown) {
  const { type } = z.object({ type: id }).parse(raw);
  if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
    return { id: z.object({ id }).parse(raw).id, type: type === 'mcpToolCall' ? 'mcp_tool_call' : 'tool_call' };
  }
  if (!['agentMessage', 'commandExecution', 'fileChange', 'contextCompaction'].includes(type)) return;
  const item = tracedItem.parse(raw);
  switch (item.type) {
    case 'contextCompaction': return item;
    case 'agentMessage':
      if (!item.phase || item.phase === 'final_answer') return { id: item.id, type: 'agent_message', text: item.text };
      return;
    case 'commandExecution':
      return { id: item.id, type: 'command_execution', command: item.command, exit_code: item.exitCode, status: item.status };
    case 'fileChange':
      return { id: item.id, type: 'file_change', status: item.status,
        changes: item.changes.map(change => ({ path: change.path, kind: change.kind.type })) };
  }
}

function workspaceRoot(dir: string) {
  const root = fs.realpathSync(dir);
  if (root.split(path.sep).some(part => gitDirectoryPattern.test(part))) {
    throw new Error('Git metadata cannot be a writable root.');
  }
  return root;
}

export async function runAppServerTurn(
  opts: TurnOptions, executable: string, onLine: (line: string) => void, onErrorLine: (line: string) => void,
): Promise<NativeResult> {
  const started = performance.now();
  if (opts.abortSignal?.aborted) return { ...emptyProcess, cancelled: true };
  if (opts.docker || opts.sandbox !== 'workspace-write') throw new Error('Native turns require workspace-write under Seatbelt.');
  const cwd = workspaceRoot(opts.cwd);
  const roots = new Set((opts.addDirs ?? []).map(dir => workspaceRoot(path.resolve(cwd, dir))));
  roots.delete(cwd); // workspaceWrite already includes cwd and protects its Git metadata.
  const workspace: Workspace = { cwd, runtimeWorkspaceRoots: [cwd, ...roots], model: opts.model, approvalPolicy: 'never' };
  const outputSchema: unknown = opts.outputSchemaPath ? JSON.parse(fs.readFileSync(opts.outputSchemaPath, 'utf8')) : undefined;
  const child = spawn(executable, [
    'app-server', '--stdio', ...providerSettings(opts), '-c', 'features.hooks=false',
      '-c', 'approval_policy="never"', '-c', 'features.default_mode_request_user_input=true',
    ...(opts.reasoningEffort ? ['-c', `model_reasoning_effort=${opts.reasoningEffort}`] : []),
    '-c', 'features.skip_host_skill_discovery=true',
  ], { cwd, detached: true, stdio: 'pipe', env: agentProcessEnv(opts) });

  let unregister: ReturnType<typeof registerGroup>;
  return new Promise<NativeResult>((resolve, reject) => {
    let stage: 'initialize' | 'thread' | 'turn' | 'running' = 'initialize';
    let threadId: string | undefined;
    let turnId: string | undefined;
    let outcome: 'completed' | 'failed' | 'cancelled' | 'timeout' | 'idle' | 'unsupported' | undefined;
    let drain: NodeJS.Timeout | undefined;
    let terminate: NodeJS.Timeout | undefined;
    let kill: NodeJS.Timeout | undefined;
    let forced = false;
    let failure: ReturnType<typeof failureMetadata> = {};
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map<RequestId, { blocking: boolean; release: () => void }>();
    const waiting = () => [...pending.values()].some(input => input.blocking);
    let answers = Promise.resolve();
    const early: z.infer<typeof envelope>[] = [];
    const completed = new Set<string>();
    let usage: z.infer<typeof counts> | undefined;
    let baseline: z.infer<typeof counts> | undefined;
    const timers = deadlines(opts.timeoutSec * 1000, opts.idleStallMinutes,
      idle => stop(idle ? 'idle' : 'timeout', idle ? 'Codex stopped making progress.' : 'Codex turn timed out.'));
    const send = (message: ClientMessage) => child.stdin.write(JSON.stringify(message) + '\n');
    const emit = (event: object) => onLine(JSON.stringify(event));
    const abort = () => stop('cancelled');

    function signalGroup(signal: NodeJS.Signals) {
      if (!child.pid || child.pid <= 1) return;
      try { process.kill(-child.pid, signal); } catch { /* The detached group has already exited. */ }
    }

    function stop(reason: NonNullable<typeof outcome>, message = 'Codex app-server turn failed.') {
      if (outcome) return;
      outcome = reason;
      clearTimeout(drain);
      timers.stop();
      for (const input of pending.values()) input.release();
      pending.clear();
      opts.abortSignal?.removeEventListener('abort', abort);
      // A turn can start billing before its acknowledgement reaches the client.
      // Only settle notifications from this thread and a single provisional turn.
      let provisional: string | undefined;
      for (const msg of early) {
        const params = msg.params;
        if (msg.id !== undefined || msg.method !== 'thread/tokenUsage/updated' || !params || params.threadId !== threadId ||
            typeof params.turnId !== 'string' || !params.turnId) continue;
        provisional ??= params.turnId;
        const sample = usageUpdate.safeParse(params.tokenUsage);
        if (params.turnId === provisional && sample.success) recordUsage(sample.data);
      }
      // Publish the last cumulative delta once, even on an interrupted turn.
      const receipt = usage && {
        input_tokens: usage.inputTokens, cached_input_tokens: usage.cachedInputTokens,
        output_tokens: usage.outputTokens, reasoning_output_tokens: usage.reasoningOutputTokens,
      };
      try {
        if (reason === 'completed') emit({ type: 'turn.completed', usage: receipt });
        else if (reason === 'cancelled') emit({ type: 'turn.cancelled', usage: receipt });
        else if (reason !== 'unsupported') emit({ type: 'turn.failed', error: { message }, usage: receipt });
      } catch { /* A failed event sink must not prevent cleanup. */ }
      if (threadId && reason !== 'completed' && child.stdin.writable) {
        if (turnId) send({ id: 4, method: 'turn/interrupt', params: { threadId, turnId } });
        send({ id: 5, method: 'thread/unsubscribe', params: { threadId } });
      }
      child.stdin.end();
      terminate = setTimeout(() => { forced = true; signalGroup('SIGTERM'); }, 350);
      kill = setTimeout(() => {
        signalGroup('SIGKILL');
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }, 750);
    }

    function finishInput(key: RequestId) {
      const input = pending.get(key);
      if (!input) return;
      input.release();
      pending.delete(key);
      if (input.blocking && !waiting()) timers.resume();
    }

    function request(key: RequestId, method: string, params: Record<string, unknown>) {
      if (method !== 'item/tool/requestUserInput') {
        send({ id: key, error: { code: -32601, message: 'Unsupported server request.' } });
        return;
      }
      const parsed = userInput.safeParse(params);
      const ask = opts.onUserInput;
      if (!parsed.success || !ask || pending.has(key) || parsed.data.threadId !== threadId || parsed.data.turnId !== turnId) {
        send({ id: key, error: { code: -32602, message: 'User input request rejected.' } });
        stop('failed', 'Codex requested unavailable or invalid user input.');
        return;
      }
      const { questions, isBlocking } = parsed.data;
      // A nonblocking question can expire on the server. Release the queue
      // even if the caller's answer promise never settles or its ID is reused.
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      const controller = new AbortController();
      const input = { blocking: isBlocking, release: () => { controller.abort(); release(); } };
      pending.set(key, input);
      timers.progress();
      if (isBlocking) timers.pause();
      // Serialize questions without blocking stdout, cancellation or child exit.
      answers = answers.then(async () => {
        const result: Record<string, { answers: string[] }> = Object.create(null);
        for (const q of questions) {
          if (pending.get(key) !== input) return;
          const choices = q.options?.map(o => `- ${o.label} (${o.description})`) ?? [];
          const answer = await Promise.race([ask([q.question, ...choices].join('\n'), controller.signal, isBlocking), released]);
          if (pending.get(key) !== input) return;
          if (typeof answer !== 'string' || !answer.trim()) throw new Error();
          result[q.id] = { answers: [answer] };
        }
        send({ id: key, result: { answers: result } });
        finishInput(key);
        timers.progress();
      }).catch(() => {
        if (pending.get(key) === input) stop('failed', 'Could not obtain user input.');
      });
    }

    function item(raw: unknown, done: boolean) {
      const value = execItem(raw);
      if (!value || completed.has(value.id)) return;
      if (done) completed.add(value.id);
      if (value.type === 'contextCompaction') {
        if (done) emit({ type: 'context.compacted' });
        return;
      }
      if (done || value.type !== 'agent_message') emit({ type: done ? 'item.completed' : 'item.started', item: value });
    }

    function failTurn(error: unknown) {
      failure = failureMetadata(error);
      stop('failed');
    }

    function recordUsage({ total, last }: z.infer<typeof usageUpdate>) {
      // Use only a matching thread's prior counter when the first step
      // lacks a receipt. With neither, count growth from this sample on.
      const keys = Object.keys(total) as (keyof typeof total)[];
      if (opts.resumeThreadId && !baseline) {
        const prior = opts.nativeUsage?.previous;
        baseline = !last && prior?.threadId === opts.resumeThreadId ? prior.total : { ...total };
        if (last) for (const key of keys) baseline[key] = Math.max(0, total[key] - last[key]);
      }
      if (opts.nativeUsage && threadId) opts.nativeUsage.previous = { threadId, total };
      usage = { ...total };
      if (baseline) {
        for (const key of keys) usage[key] = Math.max(0, total[key] - baseline[key]);
        // A reset can roll input back farther than its cached subset.
        usage.cachedInputTokens = Math.min(usage.cachedInputTokens, usage.inputTokens);
      }
      return usage;
    }

    function notification(method: string, params: Record<string, unknown>) {
      if (params.threadId !== threadId || !turnId) return;
      if (method === 'serverRequest/resolved') return finishInput(requestId.parse(params.requestId));
      if (method === 'thread/closed') return stop('failed', 'Codex closed the thread unexpectedly.');
      if (method === 'turn/completed') {
        const final = turn.parse(params.turn);
        if (final.id !== turnId) return;
        for (const raw of final.items ?? []) item(raw, true);
        if (final.status === 'interrupted' && !final.error) return stop('cancelled');
        if (final.status !== 'completed' || final.error || waiting()) return failTurn(final.error);
        return stop('completed');
      }
      if (params.turnId !== turnId) return;
      if (method === 'error') {
        if (params.willRetry !== true) return failTurn(params.error);
        onErrorLine('Codex is retrying the turn.');
      } else if (method === 'item/started' || method === 'item/completed') {
        item(params.item, method === 'item/completed');
      } else if (method === 'thread/tokenUsage/updated') {
        const current = recordUsage(usageUpdate.parse(params.tokenUsage));
        opts.onUsageProgress?.(current.inputTokens + current.outputTokens);
      } else if (!method.startsWith('item/') && !method.startsWith('turn/')) return;
      timers.progress();
    }

    function receive(msg: z.infer<typeof envelope>) {
      if (outcome) return;
      if (msg.method) {
        if (stage === 'turn') { early.push(msg); return; }
        if (msg.id !== undefined) request(msg.id, msg.method, msg.params ?? {});
        else if (stage === 'running') notification(msg.method, msg.params ?? {});
        return;
      }
      const expected = { initialize: 1, thread: 2, turn: 3, running: null }[stage];
      if (msg.id !== expected) return stop('failed', 'Unexpected Codex response ID.');
      if (msg.error) {
        if (stage !== 'turn' && msg.error.code === -32601) return stop('unsupported');
        return stop('failed', 'Codex rejected an app-server request.');
      }
      timers.progress();
      if (stage === 'initialize') {
        z.object({}).parse(msg.result);
        stage = 'thread';
        send({ method: 'initialized' });
        const params: ThreadParams = { ...workspace, sandbox: 'workspace-write' };
        if (opts.resumeThreadId) {
          send({ id: 2, method: 'thread/resume', params: { ...params, threadId: opts.resumeThreadId, excludeTurns: true } });
        } else {
          send({ id: 2, method: 'thread/start', params: { ...params, ephemeral: opts.ephemeral } });
        }
      } else if (stage === 'thread') {
        threadId = threadResponse.parse(msg.result).thread.id;
        if (opts.resumeThreadId && threadId !== opts.resumeThreadId) return stop('failed', 'Codex resumed the wrong thread.');
        emit({ type: 'thread.started', thread_id: threadId });
        if (outcome) return;
        // The server can execute the prompt even if its acknowledgement never arrives.
        stage = 'turn';
        send({ id: 3, method: 'turn/start', params: {
          ...workspace, threadId, effort: opts.reasoningEffort, outputSchema,
          input: [{ type: 'text', text: opts.prompt, text_elements: [] }],
          sandboxPolicy: { type: 'workspaceWrite', writableRoots: [...roots], networkAccess: false,
            excludeTmpdirEnvVar: !!opts.toolBoundary?.readOnlyDirs.length, excludeSlashTmp: !!opts.toolBoundary?.readOnlyDirs.length },
        } });
      } else if (stage === 'turn') {
        const start = z.object({ turn }).parse(msg.result).turn;
        if (start.status !== 'inProgress' || start.error) return failTurn(start.error);
        turnId = start.id;
        stage = 'running';
        emit({ type: 'turn.started', turn_id: turnId });
        for (const message of early.splice(0)) receive(message);
      }
    }

    lines.on('line', line => {
      if (outcome || !line.trim()) return;
      try { receive(envelope.parse(JSON.parse(line))); }
      catch { stop('failed', 'Invalid Codex app-server output.'); }
    });
    // Let buffered frames and the exit status arrive, but never wait forever
    // for a broken transport, including during a blocking question.
    function disconnected() {
      if (!outcome && !drain) drain = setTimeout(() => stop('failed', 'Codex stdio disconnected.'), 1000);
    }
    // Raw stderr and RPC errors can contain provider configuration or auth details.
    child.stdout.on('data', timers.progress);
    child.stderr.on('data', timers.progress);
    child.on('error', (error: NodeJS.ErrnoException) =>
      stop(stage === 'initialize' && error.code === 'ENOENT' ? 'unsupported' : 'failed'));
    lines.on('error', () => stop('failed'));
    child.stderr.on('error', () => stop('failed'));
    child.stdin.on('error', disconnected);
    child.stdout.on('end', disconnected);
    child.on('exit', () => {
      // Descendants may still hold a pipe open after the server exits.
      signalGroup('SIGKILL');
      disconnected();
    });
    child.on('close', (code, signal) => {
      if (!outcome) stop(stage === 'initialize' && code === 2 ? 'unsupported' : 'failed', 'Codex exited before turn completion.');
      clearTimeout(terminate);
      clearTimeout(kill);
      lines.close();
      if (outcome === 'unsupported') return reject(new NativeUnavailableError());
      const clean = code === 0 || (forced && (signal === 'SIGTERM' || signal === 'SIGKILL'));
      resolve({ ...emptyProcess, ...failure, signal, elapsedMs: Math.round(performance.now() - started),
        exitCode: outcome === 'completed' && clean ? 0 : code || 1,
        timedOut: outcome === 'timeout' || outcome === 'idle', idleStalled: outcome === 'idle', cancelled: outcome === 'cancelled' });
    });
    // Install the exit handlers before registering, but send no RPC until
    // recovery can identify the group under the current run owner.
    try { if (child.pid) unregister = registerGroup(child.pid); }
    catch {
      stop('failed', 'Unable to register the managed app-server process group.');
      signalGroup('SIGKILL');
      return;
    }
    opts.abortSignal?.addEventListener('abort', abort, { once: true });
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'daytwobench_studio', title: null, version: studioVersion },
      capabilities: { experimentalApi: true, requestAttestation: false },
    } });
  }).finally(() => unregister?.());
}
