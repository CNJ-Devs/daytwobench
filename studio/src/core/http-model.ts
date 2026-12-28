import { addUsage, emptyUsage, parseTurnUsage, ReasoningEffortSchema } from './types.js';
import { isRecord, readUtf8 } from './input.js';
import { readField, tokenCount } from './model-contract.js';
import { ModelRequestError, retryAfterSeconds, transportCode } from './backoff.js';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { rememberSecret } from './codex-home.js';
import { bridgeFilter } from './docker-provider.js';
import { mappedChoice, containsCredential, modelCredential, validModelCredential, parameterValues,
  type HttpModel, type ModelParameters } from './models.js';
import { requireValid } from './packs.js';

type Dict = Record<string, unknown>;
function set(dest: Dict, field: string, value: unknown) {
  const parts = field.split('.');
  const end = parts.pop()!;
  let current = dest;
  for (const key of parts) {
    if (!Object.hasOwn(current, key)) current[key] = Object.create(null);
    requireValid(isRecord(current[key]));
    current = current[key];
  }
  current[end] = value;
}
const toolCall = z.object({
  type: z.literal('function'), id: z.string().regex(/^[\w.-]{1,128}$/),
  function: z.object({ name: z.string().regex(/^[\w.-]{1,128}$/), arguments: z.string().max(1024 * 1024) }),
});
const limit = 16 * 1024 * 1024;
const readBody = (stream: AsyncIterable<Uint8Array>) =>
  readUtf8(stream, limit, () => new Error('Model payload too large.'));

interface ChatInput {
  messages: Dict[];
  tools?: Dict[];
  schema?: unknown;
  params?: ModelParameters;
  effort?: string;
  signal?: AbortSignal;
  onUsage?: (receipt: { input_tokens: number; output_tokens: number; cached_input_tokens: number }) => void;
}

// Only a selected adapter may access its declared environment variable. Neither
// headers, provider errors nor the original response are returned to a caller.
export async function httpCompletion(model: HttpModel, input: ChatInput) {
  const key = validModelCredential(model.apiKeyEnv, 'http-adapter');
  requireValid(!model.apiKeyEnv || key, 'Set the API key environment variable for this model.');
  if (key) rememberSecret(key);
  const headers = new Headers({ 'content-type': 'application/json', accept: 'application/json' });
  try {
    if (key) {
      const entry = Object.entries(model.preProcess.headers)[0] ?? ['Authorization', 'bearer'];
      headers.set(entry[0], entry[1] === 'apiKey' ? key : 'Bearer ' + key);
    }
    const params = parameterValues(model, input.params);
    const { reasoningEffort, ...other } = params;
    const canonical: Dict = { model: model.id, messages: input.messages, stream: false, ...other };
    if (input.effort || reasoningEffort) canonical.reasoning_effort = input.effort ?? reasoningEffort;
    if (input.tools?.length) canonical.tools = input.tools;
    if (input.schema) canonical.response_format = { type: 'json_schema', json_schema: {
      name: 'studio_response', schema: input.schema, strict: true,
    } };
    const mappings = Object.entries(model.preProcess.body);
    const body: Dict = Object.create(null);
    if (!mappings.length) Object.assign(body, canonical);
    else {
      const source: Dict = { ...canonical, prompt: input.messages.map(message => message.content).join('\n'),
        reasoningEffort: canonical.reasoning_effort };
      for (const [field, target] of mappings) {
        if (Object.hasOwn(source, field) && source[field] !== undefined) set(body, target, source[field]);
      }
    }
    const data = JSON.stringify(body);
    requireValid(Buffer.byteLength(data) <= limit && (!key || !containsCredential(data, key)));
    const response = await fetch(model.endpoint, {
      method: 'POST', headers, body: data, signal: input.signal, redirect: 'error', credentials: 'omit',
    });
    if (!response.ok || !response.body) {
      const seconds = retryAfterSeconds(response.headers.get('retry-after'));
      try { await response.body?.cancel(); }
      catch { /* A closed stream must not obscure the provider status or retry delay. */ }
      throw new ModelRequestError(response.ok ? undefined : response.status, seconds, response.ok);
    }
    const raw = await readBody(response.body);
    if (!raw.trim()) throw new ModelRequestError(undefined, undefined, true);
    const source = JSON.parse(raw);
    // A billed response can be empty, truncated or invalid. Preserve only its
    // numeric receipt before checking whether the content may be used.
    const post = model.postProcess;
    const prompt = tokenCount(readField(source, post.inputTokens));
    const completion = tokenCount(readField(source, post.outputTokens));
    const cached = Math.min(prompt, tokenCount(readField(source, post.cachedTokens)));
    input.onUsage?.({ input_tokens: prompt, output_tokens: completion, cached_input_tokens: cached });
    const choice = mappedChoice(post.content) ?? mappedChoice(post.toolCalls) ?? '0';
    const reason = readField(source, 'choices.' + choice + '.finish_reason');
    if (reason === 'length' || reason === 'content_filter') throw new ModelRequestError(undefined, undefined, false, reason);
    const content = readField(source, post.content);
    const calls = z.array(toolCall).max(64).parse(readField(source, post.toolCalls) ?? []);
    if (new Set(calls.map(call => call.id)).size !== calls.length) throw new Error('Duplicate tool call ID.');
    for (const call of calls) JSON.parse(call.function.arguments);
    if (!calls.length && (reason === 'tool_calls' || typeof content !== 'string')) throw new Error();
    if (typeof content === 'string' && !content.trim() && !calls.length) throw new ModelRequestError(undefined, undefined, true);
    const message = { role: 'assistant' as const, content: typeof content === 'string' ? content : '', tool_calls: calls };
    // A provider may echo secrets as a string, a tool argument or an escaped JSON value.
    if (key && (raw.includes(key) || containsCredential(JSON.stringify(message), key))) throw new Error();
    return { id: 'chatcmpl-' + randomUUID(), object: 'chat.completion', model: model.id,
      choices: [{ index: 0, message, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
        prompt_tokens_details: { cached_tokens: cached } } };
  } catch (error) {
    if (input.signal?.aborted) throw new Error('Model request cancelled.');
    if (error instanceof ModelRequestError) throw error;
    const code = (error as { cause?: NodeJS.ErrnoException })?.cause?.code;
    throw new ModelRequestError(undefined, undefined, !!code && transportCode.test(code));
  }
}

function messagesFor(request: Dict) {
  const messages: Dict[] = [];
  if (typeof request.instructions === 'string') messages.push({ role: 'system', content: request.instructions });
  if (typeof request.input === 'string') return [...messages, { role: 'user', content: request.input }];
  requireValid(Array.isArray(request.input));
  for (const item of request.input) {
    requireValid(isRecord(item));
    if (item.type === 'reasoning') continue;
    const last = messages.at(-1);
    if (item.type === 'function_call') {
      const turn = last?.role === 'assistant' ? last : { role: 'assistant', content: null };
      if (turn !== last) messages.push(turn);
      const calls = Array.isArray(turn.tool_calls) ? turn.tool_calls : [];
      calls.push({ type: 'function', id: item.call_id, function: { name: item.name, arguments: item.arguments } });
      turn.tool_calls = calls;
    } else if (item.type === 'function_call_output') {
      messages.push({ role: 'tool', tool_call_id: item.call_id,
        content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output) });
    } else {
      requireValid(['user', 'system', 'developer', 'assistant'].includes(String(item.role)));
      const content = Array.isArray(item.content) ? item.content.map(part => {
        requireValid(isRecord(part) && typeof part.text === 'string');
        return part.text;
      }).join('\n') : item.content;
      requireValid(typeof content === 'string');
      if (item.role === 'assistant' && last?.role === 'assistant' && last.tool_calls) {
        last.content = last.content ? last.content + '\n' + content : content;
      } else messages.push({ role: item.role === 'developer' ? 'system' : item.role, content });
    }
  }
  return messages;
}

function events(chat: Awaited<ReturnType<typeof httpCompletion>>) {
  const { message } = chat.choices[0];
  const output: Dict[] = message.tool_calls.map(call => ({
    id: 'fc_' + randomUUID(), type: 'function_call', status: 'completed',
    name: call.function.name, arguments: call.function.arguments, call_id: call.id,
  }));
  if (message.content || !output.length) output.push({
    type: 'message', role: 'assistant', id: 'msg_' + randomUUID(), status: 'completed',
    phase: 'final_answer', content: [{ type: 'output_text', text: message.content, annotations: [] }],
  });
  const id = 'resp_' + randomUUID();
  let seq = 0;
  const emit = (type: string, payload: Dict) =>
    'event: ' + type + '\ndata: ' + JSON.stringify({ type, sequence_number: ++seq, ...payload }) + '\n\n';
  return emit('response.created', { response: { id, status: 'in_progress' } }) +
    output.map((item, output_index) => emit('response.output_item.added', { output_index,
      item: { ...item, status: 'in_progress', ...(item.type === 'message' ? { content: [] } : { arguments: '' }) } }) +
      emit('response.output_item.done', { output_index, item })).join('') +
    emit('response.completed', { response: { id, status: 'completed', output, usage: {
      input_tokens: chat.usage.prompt_tokens, output_tokens: chat.usage.completion_tokens, total_tokens: chat.usage.total_tokens,
      input_tokens_details: chat.usage.prompt_tokens_details, output_tokens_details: { reasoning_tokens: 0 },
    } } });
}

// The runner needs the connection and redaction rules. Only the bridge owner manages its lifetime.
export function bridgeConnection(origin: string, token: string, credential?: string) {
  rememberSecret(token);
  return { base: origin + '/' + token, ...bridgeFilter(token, credential),
    headers: new Headers({ 'content-type': 'application/json' }) };
}

// Each turn gets a private, unguessable loopback route. No provider headers
// from Codex, the browser, or an attached container are ever forwarded.
export async function startModelBridge(model: HttpModel, params: ModelParameters = {}, signal?: AbortSignal,
  onUsageProgress?: (tokens: number) => void) {
  requireValid(model.bridge, 'This auxiliary model has no Codex bridge.');
  const route = randomUUID();
  const lifetime = new AbortController();
  let failure: ModelRequestError | undefined;
  let generation = 0;
  let billedUsage = emptyUsage(), rejectedUsage = emptyUsage();
  const server = http.createServer(async (req, res) => {
    const token = new AbortController();
    let requestId: number | undefined;
    let receipt: ReturnType<typeof parseTurnUsage> | undefined;
    res.on('close', () => token.abort());
    try {
      if (req.method !== 'POST' || req.url !== '/' + route + '/responses' || req.headers.origin ||
          req.headers.host !== '127.0.0.1:' + (server.address() as AddressInfo).port ||
          !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
        res.writeHead(403).end(); return;
      }
      requestId = ++generation;
      const request = JSON.parse(await readBody(req));
      requireValid(isRecord(request) && request.model === model.id);
      const tools = Array.isArray(request.tools) ? request.tools.filter(t => t.type === 'function').map(
        t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) : [];
      const result = await httpCompletion(model, {
        messages: messagesFor(request), schema: readField(request, 'text.format.schema'), tools, params,
        effort: params.reasoningEffort === undefined
          ? ReasoningEffortSchema.safeParse(readField(request, 'reasoning.effort')).data : undefined,
        onUsage: raw => {
          receipt = parseTurnUsage(raw);
          billedUsage = addUsage(billedUsage, receipt);
          onUsageProgress?.(billedUsage.totalTokens);
        },
        signal: AbortSignal.any([token.signal, lifetime.signal, ...signal ? [signal] : []]),
      });
      const stream = events(result);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.end(stream);
      if (requestId === generation) failure = undefined;
    } catch (error) {
      // Rejections never reach the harness as successful SSE events.
      if (receipt) rejectedUsage = addUsage(rejectedUsage, receipt);
      const current = error instanceof ModelRequestError ? error : undefined;
      if (requestId === generation) failure = current;
      if (!res.destroyed) {
        if (current?.finishReason) {
          res.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: current.finishReason } }));
        } else res.writeHead(current?.status ?? 502).end();
      }
    }
  });
  server.maxConnections = 8;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return { ...bridgeConnection('http://127.0.0.1:' + port, route, modelCredential(model.apiKeyEnv)), get failure() { return failure; },
    get billedUsage() { return billedUsage; },
    get rejectedUsage() { return rejectedUsage; },
    close() { lifetime.abort(); server.close(); server.closeAllConnections(); } };
}
