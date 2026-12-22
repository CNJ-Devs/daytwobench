import { alternatives } from './patterns.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import type { TurnOptions, TurnResult, TurnRunner } from './harness.js';

const maxRetrySeconds = 86_400;
export function retryAfterSeconds(value?: string | null) {
  if (!value) return;
  value = value.trim();
  if (/^\d+$/.test(value)) {
    const stripped = value.replace(/^0+/, '') || '0';
    return stripped.length > 8 ? maxRetrySeconds : Math.min(maxRetrySeconds, Number(stripped));
  }
  // Restrict Date.parse to HTTP dates, including the two obsolete wire formats.
  const imf = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d\d [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT$/;
  const rfc850 = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d\d-[A-Z][a-z]{2}-\d\d \d\d:\d\d:\d\d GMT$/;
  const asctime = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4}$/;
  const legacy = asctime.test(value);
  if (!legacy && !imf.test(value) && !rfc850.test(value)) return;
  const time = Date.parse(legacy ? value + ' GMT' : value);
  if (!Number.isFinite(time)) return;
  // Date.parse rolls impossible dates into the next month.
  const date = new Date(time);
  if (date.getUTCDate() !== Number(value.match(/\d+/)?.[0])) return;
  if (imf.test(value) && date.toUTCString() !== value) return;
  return Math.min(maxRetrySeconds, Math.max(0, Math.ceil((time - Date.now()) / 1000)));
}

export class ModelRequestError extends Error {
  constructor(readonly status?: number, readonly retryAfterSec?: number, readonly interrupted = false,
    readonly finishReason?: 'length' | 'content_filter') {
    super(finishReason ? 'Incomplete model response: ' + finishReason : 'HTTP model request failed. Check the endpoint and field mapping.');
  }
}
export interface BackoffPolicy {
  random?: () => number;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pause?: <T>(work: () => Promise<T>) => Promise<T>;
  notify?: (observation: { attempt: number; waitMs: number; status?: number }) => void;
}
const scope = new AsyncLocalStorage<BackoffPolicy>();
export function withBackoffPolicy<T>(policy: BackoffPolicy, work: () => Promise<T>) {
  return scope.run(policy, work);
}
const schedule = [5000, 15000, 45000];
const httpCode = /(?:HTTP(?:\/[\d.]+)?(?:\s+status(?: code)?)?|status(?: code)?|unexpected status|response code)[: =]+(4\d\d|5\d\d)\b/i;
export function responseStatus(reason: string) {
  const status = [...reason.matchAll(new RegExp(httpCode.source, 'gi'))].at(-1)?.[1] ?? reason.match(/^\s*([45]\d\d)\b/)?.[1];
  return status ? Number(status) : undefined;
}
const socketCodes = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EAI_AGAIN|UND_ERR_SOCKET/;
export const transportCode = new RegExp('^(?:' + socketCodes.source + '|UND_ERR_CONNECT_TIMEOUT)$');
const disconnected = new RegExp(alternatives(
  new RegExp('\\b(?:' + socketCodes.source + ')\\b'),
  /Codex (?:stdio disconnected|exited before turn completion|closed the thread unexpectedly)/,
  /connection (?:reset|closed)|socket hang up|stream (?:closed|disconnected)/,
  /empty (?:response|reply)|network (?:error|failure)|fetch failed|temporarily unavailable/,
), 'i');
const http = (status?: number) => status === 429 || !!status && status >= 500 && status < 600;
function problem(value: unknown, turn?: TurnResult) {
  if (turn && (turn.cancelled || turn.timedOut || turn.ok && turn.finalMessage?.trim())) return;
  const reason = turn?.errors?.join(' ') ?? (value instanceof Error ? value.message : '');
  const code = responseStatus(reason);
  const status = turn?.status ?? (value as ModelRequestError)?.status ?? (code || undefined);
  const retryAfterSec = turn?.retryAfterSec ?? (value as ModelRequestError)?.retryAfterSec;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600)
    return { status, retry: http(status), retryAfterSec };
  if (value instanceof ModelRequestError && !value.interrupted) return;
  if (turn && (turn.transportInterrupted ?? (!turn.finalMessage?.trim() && !reason.trim())) ||
    value instanceof ModelRequestError && value.interrupted || disconnected.test(reason) ||
    disconnected.test(String((value as NodeJS.ErrnoException)?.code ?? ''))) return { retry: true };
}
export async function retryTurn(runner: TurnRunner, opts: TurnOptions,
  onInterrupted?: (result: TurnResult) => void, remaining?: () => number): Promise<TurnResult> {
  const policy = scope.getStore() ?? {};
  let resume = opts.ephemeral ? undefined : opts.resumeThreadId;
  let transport = opts.transport;
  const onEvent: TurnOptions['onEvent'] = opts.onEvent || transport === 'app-server'
    ? event => {
      if (event.type === 'transport.fallback' && event.transport === 'exec') transport = 'exec';
      opts.onEvent?.(event);
    }
    : undefined;
  for (let attempt = 0; ; attempt++) {
    opts.abortSignal?.throwIfAborted();
    let turn: TurnResult | undefined, cause: unknown;
    try {
      turn = await runner({
        ...opts,
        ...(transport !== undefined && { transport }),
        ...(onEvent && { onEvent }),
        resumeThreadId: resume,
        timeoutSec: remaining?.() ?? opts.timeoutSec,
      });
    }
    catch (error) { cause = error; }
    // An abort can arrive with the final usage receipt. Charge it once, without a retry.
    if (turn && (opts.abortSignal?.aborted || turn.protocolError)) onInterrupted?.(turn);
    opts.abortSignal?.throwIfAborted();
    if (turn?.protocolError) {
      throw new Error(turn.lineOverflow ? 'Process line exceeded byte limit.' :
        'The agent returned invalid events or changed its session ID.');
    }
    // A missing acknowledgement can conceal executed work. Settle any early
    // usage and stop before transport backoff or an environment recovery turn.
    if (turn?.startFailure === 'unconfirmed' && !turn.cancelled && (!turn.timedOut || turn.idleStalled)) {
      onInterrupted?.(turn);
      throw new Error('Could not confirm whether the native turn started. Stopped to avoid replaying it.');
    }
    if (turn?.finishReason) {
      onInterrupted?.(turn);
      throw new ModelRequestError(turn.status, undefined, false, turn.finishReason);
    }
    const fault = problem(cause, turn);
    if (turn && !opts.ephemeral) resume = turn.threadId ?? resume;
    // A plain nonzero exit may otherwise reach the controller's recovery prompt,
    // which would issue a new ticket after the first process already changed files.
    const readOnly = opts.ephemeral && opts.sandbox === 'read-only';
    if (turn && !resume && ((!readOnly && (turn.commands?.length || turn.performedWork)) || turn.fileChanges?.length) &&
        (fault || !opts.ephemeral && !turn.cancelled && (turn.idleStalled || !turn.ok && !turn.timedOut))) {
      onInterrupted?.(turn);
      throw new Error('Transport interrupted after work began without a resumable session.');
    }
    if (!fault) {
      if (!turn) throw cause;
      return turn;
    }
    if (turn) onInterrupted?.(turn);
    if (!fault.retry || attempt >= schedule.length) {
      throw new Error((fault.status ? 'HTTP ' + fault.status + '. ' : '') + (fault.retry ? 'Model transport retries exhausted.' : 'Model request rejected.'));
    }
    const delay = Math.round(schedule[attempt] * (0.9 + 0.2 * (policy.random ?? Math.random)()));
    const lower = Number.isFinite(fault.retryAfterSec) ? Math.max(0, Math.min(maxRetrySeconds, fault.retryAfterSec!)) * 1000 : 0;
    const waitMs = Math.max(delay, lower);
    policy.notify?.({ attempt: attempt + 1, waitMs, status: fault.status });
    const sleep = () => policy.wait ? policy.wait(waitMs, opts.abortSignal) : wait(waitMs, undefined, { signal: opts.abortSignal });
    if (policy.pause) await policy.pause(sleep);
    else await sleep();
  }
}
