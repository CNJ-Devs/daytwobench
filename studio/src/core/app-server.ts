import { isRecord } from './input.js';
import { gitDirectoryPattern } from './patterns.js';
import { version as studioVersion } from './release-info.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { codexProcessEnv, createIsolatedCodexHome, sealIsolatedCodexHome } from './codex-home.js';
import { agentProcessEnv, providerSettings } from './codex-runner.js';
import { isEventItem, itemResetsReply } from './harness-events.js';
import type { TurnOptions, TurnResult } from './harness.js';
import { registerGroup } from './managed-groups.js';
import { deadlines, emptyProcess, maxLineBytes, type ManagedRunResult } from './process.js';
import { DEFAULT_MODEL_ID } from './types.js';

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
    id, header: z.string().nullish(), question: z.string().refine(text => text.trim().length > 0),
    isSecret: z.literal(false).nullish().transform(v => v ?? false),
    options: z.array(z.object({ label: id, description: z.string() })).nullish(),
  })).nonempty().refine(qs => new Set(qs.map(q => q.id)).size === qs.length),
});

function formatUserInputQuestion(question: string, header?: string | null, options?: { label: string; description: string }[] | null) {
  const trimmedQuestion = question.trim();
  const trimmedHeader = header?.trim();
  const lowerQuestion = trimmedQuestion.toLowerCase();
  const lowerHeader = trimmedHeader?.toLowerCase();
  const hasPrefix = (prefix: string) =>
    lowerQuestion.startsWith(prefix) && (lowerQuestion.length === prefix.length || !/[a-z0-9]/i.test(lowerQuestion[prefix.length]));
  const redundant = !lowerHeader || hasPrefix(lowerHeader) || hasPrefix(`[${lowerHeader}]`);
  const body = redundant ? question.trimEnd() : `[${trimmedHeader}]\n${trimmedQuestion}`;
  const choices = options?.map(o => `- ${o.label} (${o.description})`) ?? [];
  return [body, ...choices].join('\n');
}
const count = z.number().int().nonnegative().safe();
const counts = z.object({
  inputTokens: count, cachedInputTokens: count, outputTokens: count, reasoningOutputTokens: count,
}).refine(value => value.cachedInputTokens <= value.inputTokens);
const httpStatus = z.number().int().min(400).max(599);
const retryDelay = z.number().int().min(0).max(86_400);
type NativeResult = ManagedRunResult & Pick<TurnResult, 'status' | 'retryAfterSec' | 'resumeFailed' | 'startFailure'>;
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
  // Only activity is needed here. Worker prompts, messages and paths are private.
  z.object({ type: z.literal('sleep'), id }),
  z.object({ type: z.literal('subAgentActivity'), id, agentThreadId: id,
    kind: z.enum(['started', 'interacted', 'interrupted', 'completed']).catch('interacted') }),
  z.object({ type: z.literal('collabAgentToolCall'), id,
    receiverThreadIds: z.array(id).nullish().transform(v => v ?? []),
    agentsStates: z.record(z.object({
      status: z.enum(['running', 'pendingInit', 'completed', 'errored', 'interrupted', 'shutdown', 'notFound']).catch('running'),
    })).nullish().transform(v => v ?? {}),
  }),
  z.object({ type: z.literal('agentMessage'), id, text: z.string(),
    phase: z.enum(['commentary', 'partial_answer', 'final_answer']).nullish() }),
  z.object({ type: z.literal('commandExecution'), id, command: z.string(), status: actionStatus, exitCode: z.number().nullable() }),
  z.object({ type: z.literal('fileChange'), id, status: actionStatus, changes: z.array(z.object({
    path: id, kind: z.object({ type: z.enum(['add', 'delete', 'update']) }),
  })) }),
]);

function execItem(raw: { type: string }) {
  const { type } = raw;
  if (type === 'mcpToolCall') {
    return { id: z.object({ id }).parse(raw).id, type: 'mcp_tool_call' as const };
  }
  if (type === 'dynamicToolCall') {
    const parsed = z.object({ id, name: z.string().optional(), tool: z.string().optional() }).parse(raw);
    const name = (parsed.name?.trim() || parsed.tool?.trim() || '').slice(0, 100);
    return { id: parsed.id, type: 'tool_call' as const, ...(name && { name }) };
  }
  if (!tracedItem.optionsMap.has(type)) return;
  const item = tracedItem.parse(raw);
  switch (item.type) {
    case 'contextCompaction': case 'sleep': return item;
    case 'subAgentActivity':
      return { id: item.id, type: 'subagent_activity', agent_thread_id: item.agentThreadId, kind: item.kind };
    case 'collabAgentToolCall': {
      const pending = Object.fromEntries(item.receiverThreadIds.map(key => [key, { status: 'running' }]));
      return { id: item.id, type: 'collab_tool_call', agents_states: { ...pending, ...item.agentsStates } };
    }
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

type ExecItem = NonNullable<ReturnType<typeof execItem>>;

// A partial snapshot can omit live items. Keep them between their live neighbours,
// but always visit shared and snapshot-only items in the server's terminal order.
function reconcileItems(live: Map<string, ExecItem>, snapshot: ExecItem[]) {
  if (!live.size) return snapshot;
  if (!snapshot.length) return [...live.values()];
  const positions = new Map(snapshot.map((value, index) => [value.id, index]));
  const ordered: ExecItem[] = [];
  let cursor = 0;
  for (const value of live.values()) {
    const index = positions.get(value.id);
    if (index === undefined) ordered.push(value);
    else while (cursor <= index) ordered.push(snapshot[cursor++]);
  }
  return ordered.concat(snapshot.slice(cursor));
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
  onSnapshotReply?: (text: string) => void,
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
    let startRejected = false;
    let outcome: 'completed' | 'failed' | 'cancelled' | 'timeout' | 'idle' | 'unsupported' | undefined;
    let drain: NodeJS.Timeout | undefined;
    let terminate: NodeJS.Timeout | undefined;
    let kill: NodeJS.Timeout | undefined;
    let forced = false;
    let lineOverflow = false;
    let failure: ReturnType<typeof failureMetadata> = {};
    const pending = new Map<RequestId, { blocking: boolean; release: () => void }>();
    const waiting = () => [...pending.values()].some(input => input.blocking);
    let answers = Promise.resolve();
    const maxEarlyMessages = 1024;
    const maxEarlyBytes = 4 * 1024 * 1024;
    let earlyBytes = 0;
    const early: z.infer<typeof envelope>[] = [];
    let pendingLine = '';
    let pendingLineBytes = 0;
    const completed = new Set<string>();
    const deferred = new Map<string, ExecItem>();
    let deferredBytes = 0;
    let reply: string | undefined;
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
      // A disconnect can arrive without a snapshot. Let an earlier command
      // trip the failure limit before committing the transport outcome.
      if (deferred.size) {
        try { flushItems(); } catch { /* Still settle usage if the event sink failed. */ }
        if (outcome) return;
      }
      outcome = reason;
      clearTimeout(drain);
      timers.stop();
      for (const input of pending.values()) input.release();
      pending.clear();
      opts.abortSignal?.removeEventListener('abort', abort);
      // A turn can start billing before its acknowledgement reaches the client.
      // Only settle notifications from this thread and a single provisional turn.
      let provisional = turnId;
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
      pendingLine = '';
      pendingLineBytes = 0;
      early.length = 0;
      earlyBytes = 0;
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
          const prompt = formatUserInputQuestion(q.question, q.header, q.options);
          const answer = await Promise.race([ask(prompt, controller.signal, isBlocking), released]);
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

    function readItem(raw: unknown, done: boolean) {
      if (isEventItem(raw)) return execItem(raw);
      // Let the shared event validator flag a protocol error without copying the invalid payload.
      emit({ type: done ? 'item.completed' : 'item.started', item: null });
      throw new Error('Invalid Codex app-server item.');
    }

    function item(value: ExecItem, done: boolean) {
      if (completed.has(value.id)) return;
      if (done) completed.add(value.id);
      if (value.type === 'contextCompaction') {
        if (done) emit({ type: 'context.compacted' });
        return;
      }
      if (done || value.type !== 'agent_message') emit({ type: done ? 'item.completed' : 'item.started', item: value });
    }

    function flushItems(snapshot: ExecItem[] = []) {
      // Publishing a command can synchronously cancel the turn. Clear the
      // queue first so stop() cannot publish any of its items twice.
      const ordered = reconcileItems(deferred, snapshot);
      deferred.clear();
      deferredBytes = 0;
      for (const value of ordered) {
        item(value, true);
        if (outcome) return;
      }
    }

    function trackReply(value: ExecItem) {
      if (itemResetsReply(value)) reply = 'text' in value ? value.text : '';
    }

    function liveItem(raw: unknown, done: boolean) {
      const value = readItem(raw, done);
      if (!value || completed.has(value.id) || deferred.has(value.id)) return;
      // Starts report work immediately and can retire a queued answer.
      if (done || value.type !== 'agent_message') trackReply(value);
      if (!done || (!deferred.size && value.type !== 'command_execution') ||
          ['sleep', 'subagent_activity', 'collab_tool_call'].includes(value.type)) return item(value, done);
      // Keep completions behind the first command until its position is known.
      // A complete snapshot must fit in one frame. Fall back to live order
      // for a longer stream instead of retaining an unbounded queue.
      deferred.set(value.id, value);
      deferredBytes += Buffer.byteLength(JSON.stringify(value));
      if (deferredBytes > maxLineBytes) flushItems();
    }

    function failTurn(error: unknown) {
      failure = failureMetadata(error);
      stop('failed');
    }

    function recordUsage({ total, last }: z.infer<typeof usageUpdate>) {
      // A resumed server may resend the last step before any new work.
      const keys = Object.keys(total) as (keyof typeof total)[];
      if (opts.resumeThreadId && !baseline) {
        const prior = opts.nativeUsage?.previous;
        if (prior?.threadId === opts.resumeThreadId) baseline = prior.total;
        else {
          baseline = { ...total };
          if (last) for (const key of keys) baseline[key] = Math.max(0, total[key] - last[key]);
        }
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
        // A nonempty snapshot supersedes the live reply in terminal order.
        const snapshot: ExecItem[] = [];
        for (const raw of final.items ?? []) {
          const value = readItem(raw, true);
          if (!value) continue;
          snapshot.push(value);
          trackReply(value);
        }
        flushItems(snapshot);
        if (outcome) return;
        if (final.status === 'interrupted' && !final.error) return stop('cancelled');
        if (final.status !== 'completed' || final.error || waiting()) return failTurn(final.error);
        if (reply !== undefined) onSnapshotReply?.(reply);
        return stop('completed');
      }
      if (params.turnId !== turnId) return;
      if (method === 'error') {
        if (params.willRetry !== true) return failTurn(params.error);
        onErrorLine('Codex is retrying the turn.');
      } else if (method === 'item/started' || method === 'item/completed') {
        liveItem(params.item, method === 'item/completed');
      } else if (method === 'thread/tokenUsage/updated') {
        const current = recordUsage(usageUpdate.parse(params.tokenUsage));
        opts.onUsageProgress?.(current.inputTokens + current.outputTokens);
      } else if (!method.startsWith('item/') && !method.startsWith('turn/')) return;
      timers.progress();
    }

    function receive(msg: z.infer<typeof envelope>, bytes = 0) {
      if (outcome) return;
      if (msg.method) {
        if (stage === 'turn') {
          earlyBytes += bytes;
          if (early.length >= maxEarlyMessages || earlyBytes > maxEarlyBytes) {
            stop('failed', 'Codex app-server buffered too many notifications before turn acknowledgement.');
            return;
          }
          early.push(msg);
          return;
        }
        if (msg.id !== undefined) request(msg.id, msg.method, msg.params ?? {});
        else if (stage === 'running') notification(msg.method, msg.params ?? {});
        return;
      }
      const expected = { initialize: 1, thread: 2, turn: 3, running: null }[stage];
      if (msg.id !== expected) return stop('failed', 'Unexpected Codex response ID.');
      if (msg.error) {
        if (stage !== 'turn' && msg.error.code === -32601) return stop('unsupported');
        // Only an error for our start request, with no earlier activity, proves non-delivery.
        startRejected = stage === 'turn' && msg.result === undefined && early.length === 0;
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
        const id = threadResponse.parse(msg.result).thread.id;
        if (opts.resumeThreadId && id !== opts.resumeThreadId) return stop('failed', 'Codex resumed the wrong thread.');
        threadId = id;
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
        // Cancellation is synchronous. Keep unconsumed receipts visible to stop().
        while (early.length) receive(early.shift()!);
      }
    }

    function onStdoutLine(line: string) {
      if (outcome || !line.trim()) return;
      try { receive(envelope.parse(JSON.parse(line)), Buffer.byteLength(line)); }
      catch { stop('failed', 'Invalid Codex app-server output.'); }
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (outcome) return;
      timers.progress();
      const parts = chunk.split('\n');
      for (const [index, part] of parts.entries()) {
        pendingLineBytes += Buffer.byteLength(part);
        if (pendingLineBytes > maxLineBytes) {
          lineOverflow = true;
          stop('failed', 'Process line exceeded byte limit.');
          child.stdout.destroy();
          return;
        }
        pendingLine += part;
        if (index < parts.length - 1) {
          const line = pendingLine.replace(/\r$/, '');
          pendingLine = '';
          pendingLineBytes = 0;
          onStdoutLine(line);
          if (outcome) return;
        }
      }
    });
    // Let buffered frames and the exit status arrive, but never wait forever
    // for a broken transport, including during a blocking question.
    function disconnected() {
      if (!outcome && !drain) drain = setTimeout(() => stop('failed', 'Codex stdio disconnected.'), 1000);
    }
    // Raw stderr and RPC errors can contain provider configuration or auth details.
    child.stderr.on('data', timers.progress);
    child.on('error', (error: NodeJS.ErrnoException) =>
      stop(stage === 'initialize' && error.code === 'ENOENT' ? 'unsupported' : 'failed'));
    child.stdout.on('error', () => stop('failed'));
    child.stderr.on('error', () => stop('failed'));
    child.stdin.on('error', disconnected);
    child.stdout.on('end', () => {
      if (pendingLine) {
        const line = pendingLine.replace(/\r$/, '');
        pendingLine = '';
        pendingLineBytes = 0;
        onStdoutLine(line);
      }
      disconnected();
    });
    child.on('exit', () => {
      // Descendants may still hold a pipe open after the server exits.
      signalGroup('SIGKILL');
      disconnected();
    });
    child.on('close', (code, signal) => {
      if (!outcome) stop(stage === 'initialize' && code === 2 ? 'unsupported' : 'failed', 'Codex exited before turn completion.');
      clearTimeout(terminate);
      clearTimeout(kill);
      if (outcome === 'unsupported') return reject(new NativeUnavailableError());
      const clean = code === 0 || (forced && (signal === 'SIGTERM' || signal === 'SIGKILL'));
      resolve({ ...emptyProcess, ...failure, signal, elapsedMs: Math.round(performance.now() - started),
        ...(lineOverflow && { lineOverflow: true }),
        ...(stage === 'turn' && { startFailure: startRejected ? 'rejected' : 'unconfirmed' }),
        ...(opts.resumeThreadId && (stage === 'initialize' || stage === 'thread') && { resumeFailed: true }),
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

export interface AppServerProbeResult {
  status: 'passed' | 'unavailable';
  elapsedMs: number;
}

/** Deterministic, zero-token stdio handshake probe. Never starts a thread or turn. */
export async function probeAppServerHandshake(
  executable: string,
  opts: { timeoutMs?: number; abortSignal?: AbortSignal } = {},
): Promise<AppServerProbeResult> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const timeoutMs = Math.max(1, opts.timeoutMs ?? 5000);
  opts.abortSignal?.throwIfAborted();

  const tmpDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-app-server-probe-'));
  const codexHome = path.join(tmpDir, '.codex-home');
  const emptySource = path.join(tmpDir, '.empty-source');
  try {
    let env: NodeJS.ProcessEnv;
    try {
      fs.mkdirSync(emptySource, { mode: 0o700 });
      createIsolatedCodexHome({ targetDir: codexHome, sourceCodexHome: emptySource, model: DEFAULT_MODEL_ID, reasoningEffort: 'low' });
      env = codexProcessEnv(codexHome);
    } catch {
      return { status: 'unavailable', elapsedMs: elapsed() };
    }

    const child = spawn(executable, [
      'app-server', '--stdio',
      '-c', 'features.hooks=false',
      '-c', 'approval_policy="never"',
      '-c', 'features.skip_host_skill_discovery=true',
    ], { cwd: tmpDir, detached: true, stdio: 'pipe', env });

    let unregister: ReturnType<typeof registerGroup>;
    return await new Promise<AppServerProbeResult>((resolve, reject) => {
      let settled = false;
      let passed = false;
      let aborted = false;
      let pendingLine = '';
      let pendingLineBytes = 0;
      let terminateTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let stopping: 'none' | 'graceful' | 'forced' = 'none';

      function signalGroup(signal: NodeJS.Signals) {
        if (!child.pid || child.pid <= 1) return;
        try { process.kill(-child.pid, signal); }
        catch {
          try { child.kill(signal); } catch { /* The child has already exited. */ }
        }
      }

      function clearTimers() {
        clearTimeout(wallTimer);
        clearTimeout(terminateTimer);
        clearTimeout(killTimer);
      }

      function forceStop() {
        if (stopping === 'forced') return;
        stopping = 'forced';
        clearTimeout(terminateTimer);
        clearTimeout(killTimer);
        try { child.stdin.end(); } catch { /* Ignore closed pipe. */ }
        signalGroup('SIGTERM');
        killTimer = setTimeout(() => {
          signalGroup('SIGKILL');
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        }, 250);
      }

      function gracefulStop() {
        if (stopping !== 'none') return;
        stopping = 'graceful';
        try { child.stdin.end(); } catch { /* Ignore closed pipe. */ }
        terminateTimer = setTimeout(() => signalGroup('SIGTERM'), 350);
        killTimer = setTimeout(() => {
          signalGroup('SIGKILL');
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        }, 750);
      }

      function finish() {
        if (settled) return;
        settled = true;
        clearTimers();
        opts.abortSignal?.removeEventListener('abort', onAbort);
        if (aborted) {
          reject(opts.abortSignal?.reason ?? new DOMException('This operation was aborted', 'AbortError'));
          return;
        }
        resolve({ status: passed ? 'passed' : 'unavailable', elapsedMs: elapsed() });
      }

      const onAbort = () => {
        if (settled) return;
        aborted = true;
        passed = false;
        forceStop();
      };

      const wallTimer = setTimeout(() => {
        if (settled) return;
        if (!passed) {
          forceStop();
        } else {
          signalGroup('SIGKILL');
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        }
      }, timeoutMs);

      function handleLine(line: string) {
        if (settled || passed || aborted || stopping !== 'none' || !line.trim()) return;
        let raw: unknown;
        try { raw = JSON.parse(line); }
        catch { forceStop(); return; }
        const parsed = envelope.safeParse(raw);
        if (!parsed.success) { forceStop(); return; }
        const msg = parsed.data;
        if (msg.method) {
          if (msg.id !== undefined) forceStop();
          return;
        }
        if (msg.id !== 1 || msg.error || !isRecord(msg.result)) {
          forceStop();
          return;
        }
        passed = true;
        try {
          if (child.stdin.writable) child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
        } catch { /* Ignore closed pipe. */ }
        gracefulStop();
      }

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (settled || passed || aborted || stopping !== 'none') return;
        const parts = chunk.split('\n');
        for (const [index, part] of parts.entries()) {
          pendingLineBytes += Buffer.byteLength(part);
          if (pendingLineBytes > maxLineBytes) {
            forceStop();
            child.stdout.destroy();
            return;
          }
          pendingLine += part;
          if (index < parts.length - 1) {
            const line = pendingLine.replace(/\r$/, '');
            pendingLine = '';
            pendingLineBytes = 0;
            handleLine(line);
            if (passed || stopping !== 'none') return;
          }
        }
      });
      child.stdout.on('end', () => {
        if (pendingLine && stopping === 'none') {
          const line = pendingLine.replace(/\r$/, '');
          pendingLine = '';
          pendingLineBytes = 0;
          handleLine(line);
        }
        if (!passed && stopping === 'none') forceStop();
      });
      child.stderr.resume();
      child.on('error', finish);
      child.stdout.on('error', () => forceStop());
      child.stderr.on('error', () => forceStop());
      child.stdin.on('error', () => { if (!passed) forceStop(); });
      child.on('exit', () => {
        signalGroup('SIGKILL');
      });
      child.on('close', finish);

      try { if (child.pid) unregister = registerGroup(child.pid); }
      catch {
        forceStop();
        signalGroup('SIGKILL');
        return;
      }
      opts.abortSignal?.addEventListener('abort', onAbort, { once: true });
      if (opts.abortSignal?.aborted) {
        onAbort();
        return;
      }
      try {
        child.stdin.write(JSON.stringify({
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'daytwobench_studio', title: null, version: studioVersion },
            capabilities: { experimentalApi: true, requestAttestation: false },
          },
        }) + '\n');
      } catch {
        forceStop();
      }
    }).finally(() => unregister?.());
  } finally {
    try { sealIsolatedCodexHome(codexHome); } catch { /* Ignore cleanup failure if uninitialized. */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
