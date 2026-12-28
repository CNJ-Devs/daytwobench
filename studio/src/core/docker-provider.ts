import { parseToml } from './parsers.js';
import { isRecord, optionalJson } from './input.js';
import { modelEndpoint } from './model-contract.js';
import { retryAfterSeconds } from './backoff.js';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import path from 'node:path';
import { validModelCredential, ModelSchema, parameterValues, type HarnessModel, type ModelParameters } from './models.js';
import { protocolRoutes, type HarnessProtocol } from './harness-contract.js';
import {
  credentialAt, credentialHeader, isTable, populatedHeader, providerVariable, rememberSecret, rememberUrlForms,
  selectProvider, turnCounters,
} from './codex-home.js';
import { readLocalFile } from './safe-files.js';

interface Provider {
  base_url?: string;
  experimental_bearer_token?: string;
  http_headers?: Record<string, string>;
  env_http_headers?: Record<string, string>;
  query_params?: Record<string, string>;
}

function activeProvider(home: string, until = Infinity): Provider {
  let input: string | undefined;
  try {
    input = readLocalFile(path.join(home, 'config.toml'), 1024 * 1024);
  } catch {
    throw new Error('Cannot safely read the isolated provider configuration.');
  }
  if (!input) return {};
  try {
    const { provider } = selectProvider(parseToml(input, { integersAsBigInt: true }));
    if (!provider) return {};
    if (performance.now() >= until) throw new Error();
    return provider;
  } catch {
    throw new Error('Cannot parse the isolated provider. Check its TOML.');
  }
}

function apiBase(raw: string) {
  if (typeof raw !== 'string' || raw !== raw.trim() || !modelEndpoint(raw)) throw new Error();
  const url = new URL(raw);
  if (url.protocol === 'http:' && url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url.href.replace(/\/+$/, '');
}

function credentialFilter(...values: (string | undefined)[]) {
  const secrets = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    for (const literal of [value, value.replace(/^(Bearer|Basic)\s+/i, '')]) {
      if (!literal) continue;
      secrets.add(literal);
      secrets.add(JSON.stringify(literal).slice(1, -1));
      rememberUrlForms(secrets, literal);
    }
  }
  const patterns = [...secrets].sort((a, b) => b.length - a.length);
  return { patterns, clean: (text: string, wire?: WireState) => filterChunk(text, patterns, true, wire).data };
}

// A loopback runner may see its own route, never the upstream credential.
export function bridgeFilter(route: string, credential?: string) {
  const { patterns, clean } = credentialFilter(route, credential);
  return { patterns: [route], clean, filter: (text: string, done: boolean, wire: WireState) => filterChunk(text, patterns, done, wire) };
}

type WireState = { depth: number; quoted: boolean };
const usageFields = new Set([
  'usage', ...Object.keys(turnCounters),
  'cache_read_input_tokens', 'cache_creation_input_tokens', 'prompt_tokens', 'completion_tokens', 'total_tokens',
  'input_tokens_details', 'output_tokens_details', 'prompt_tokens_details', 'completion_tokens_details',
  'cached_tokens', 'reasoning_tokens', 'tokens', 'input', 'output', 'reasoning', 'cache', 'read', 'write',
]);

// Live provider streams may split a key between chunks. Only protect exact
// accounting keys introducing a counter or container, with bounded lookahead.
// Complete Docker JSONL events are parsed separately in cleanStdout.
function receiptKeyEnd(text: string, at: number, done: boolean) {
  const lookahead = text.slice(at + 1, at + 129);
  const end = lookahead.indexOf('"');
  if (end < 0) {
    if (!done) for (const field of usageFields) if (field.startsWith(lookahead)) return -1;
    return 0;
  }
  if (!usageFields.has(lookahead.slice(0, end))) return 0;
  const rest = lookahead.slice(end + 1).trimStart();
  if (!done && lookahead.length < 128 && /^(?::\s*)?$/.test(rest)) return -1;
  return /^:\s*(?:[0-9]|\{|\[|null)/.test(rest) ? at + end + 1 : 0;
}

// Compare decoded characters but only replace complete spans of the original
// wire text. An escape, like a credential, can straddle any two reads.
function filterChunk(text: string, patterns: string[], done: boolean, wire?: WireState) {
  if (!patterns.length) return { data: text, pending: '' };
  const offsets = [0];
  const structuralQuote: boolean[] = [];
  let decoded = '';
  for (let i = 0; i < text.length;) {
    const pos = i;
    let char = text[i++];
    let escaped = false;
    if (char === '\\') {
      const tail = text.slice(i, i + 5);
      if (!done && (!tail || /^u[\da-f]{0,3}$/i.test(tail))) break;
      const escape = /^(?:["\\/bfnrt]|u[\da-fA-F]{4})/.exec(tail)?.[0];
      if (escape) {
        char = JSON.parse('"\\' + escape + '"');
        i += escape.length;
        escaped = true;
      }
    }
    decoded += char;
    structuralQuote.push(!escaped && text[pos] === '"');
    offsets.push(i);
  }
  let data = '', start = 0, i = 0;
  let stringEnd = -1, decodedView = decoded, rawView = text;
  for (; i < decoded.length; i++) {
    // Header values are strings. Preserve unquoted JSON scalars that happen
    // to match one, and never let string-interior matching consume structural wire quotes.
    const prevDepth = wire?.depth ?? 0;
    const prevQuoted = wire?.quoted ?? false;
    if (wire) {
      if (wire.quoted) {
        if (structuralQuote[i]) {
          wire.quoted = false;
          stringEnd = -1;
          decodedView = decoded;
          rawView = text;
          continue;
        }
        if (stringEnd < i) {
          let q = i;
          while (q < decoded.length && !structuralQuote[q]) q++;
          stringEnd = q;
          decodedView = q < decoded.length ? decoded.slice(0, q) : decoded;
          rawView = q < decoded.length ? text.slice(0, offsets[q]) : text;
        }
      } else {
        const char = text[offsets[i]];
        if (wire.depth > 0 && structuralQuote[i]) {
          const end = receiptKeyEnd(decoded, i, done);
          if (end < 0) return { data: data + text.slice(start, offsets[i]), pending: text.slice(offsets[i]) };
          if (end && structuralQuote[end]) { i = end; continue; }
          wire.quoted = true;
          continue;
        }
        if (char === '{' || char === '[') wire.depth++;
        else if (wire.depth && (char === '}' || char === ']')) wire.depth--;
      }
    }
    const closedString = Boolean(wire?.quoted && stringEnd < decoded.length);
    const partial = !done && !closedString;
    const decodedLimit = wire?.quoted ? stringEnd : decoded.length;
    for (const token of patterns) {
      if (token[0] !== decodedView[i] && token[0] !== rawView[offsets[i]]) continue;
      if (wire?.depth && !wire.quoted && (/^[0-9eE.+-]+$/.test(token) ||
          ['true', 'false', 'null'].some(word => word.includes(token)))) continue;
      const match = credentialAt(decodedView, i, token, partial);
      const raw = credentialAt(rawView, offsets[i], token, partial);
      if (!match && !raw) continue;
      if ((match && decodedView.length - i < token.length) || (raw && rawView.length - offsets[i] < token.length)) {
        // This position will be scanned again. Rewind structural state.
        if (wire) { wire.depth = prevDepth; wire.quoted = prevQuoted; }
        return { data: data + text.slice(start, offsets[i]), pending: text.slice(offsets[i]) };
      }
      let end = i + token.length;
      if (!match) {
        end = offsets.indexOf(offsets[i] + token.length, i + 1);
        if (end < 0 || end > decodedLimit) continue;
      }
      if (wire && !wire.quoted) wire.depth = prevDepth;
      data += text.slice(start, offsets[i]) + '[REDACTED]';
      start = offsets[end];
      i = end - 1;
      break;
    }
  }
  return { data: data + text.slice(start, offsets[i]), pending: text.slice(offsets[i]) };
}

export function dockerProvider(home: string, until?: number) {
  const provider = activeProvider(home, until);
  try {
    const fallback = process.env.DAYTWOBENCH_DOCKER_API_BASE;
    const base = apiBase(provider.base_url ?? fallback ?? '');
    // Never redirect credentials from one provider to an operator-supplied URL.
    const configured = provider.base_url ? provider : {};
    const headers = new Headers({ 'content-type': 'application/json', accept: 'text/event-stream, application/json' });
    const literals = configured.http_headers ?? {}, variables = configured.env_http_headers ?? {}, rawQuery = configured.query_params ?? {};
    if (!isTable(literals) || !isTable(variables) || !isTable(rawQuery)) throw new Error();
    const queryParams: [string, string][] = [];
    for (const [name, value] of Object.entries(rawQuery)) {
      if (!name || typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(name) || /[\x00-\x1f\x7f]/.test(value)) {
        throw new Error();
      }
      queryParams.push([name, value]);
    }
    const extras = { ...literals };
    for (const [name, variable] of Object.entries(variables)) {
      const value = providerVariable(variable);
      if (!value || name === '__proto__') throw new Error();
      extras[name] = value;
    }
    for (const [name, value] of Object.entries(extras)) {
      validateHeaderName(name);
      validateHeaderValue(name, value);
      if (typeof value !== 'string' || /^(host|connection|content-length|transfer-encoding|upgrade|expect|trailer|te)$/i.test(name) ||
          /^proxy-/i.test(name)) {
        throw new Error();
      }
      headers.set(name, value);
    }
    const key = configured.experimental_bearer_token ??
      (!headers.has('authorization') && (!fallback || base === apiBase(fallback)) ? process.env.DAYTWOBENCH_DOCKER_API_KEY : undefined);
    if (key !== undefined && typeof key !== 'string') throw new Error();
    const trimmedKey = key?.trim();
    if (trimmedKey) {
      validateHeaderValue('authorization', trimmedKey);
      headers.set('authorization', 'Bearer ' + trimmedKey);
    }

    // Metadata remains private in output. It is not authority to reject a
    // matching word in the workspace path or a model prompt.
    const headerSecrets = Object.entries(extras)
      .filter(([name]) => credentialHeader(name))
      .map(([, value]) => value.trim())
      .filter(value => value && !/^(?:Bearer|Basic)$/i.test(value));
    const querySecrets = queryParams
      .filter(([name]) => credentialHeader(name))
      .map(([, value]) => value.trim())
      .filter(value => value && !/^(?:Bearer|Basic)$/i.test(value));
    const auth = credentialFilter(trimmedKey, ...headerSecrets, ...querySecrets);
    const profiles = Object.entries(extras).filter(([name]) => /profile/i.test(name)).map(([, value]) => value.trim());
    const query = queryParams.length ? { queryParams } : {};
    if (!profiles.length) return { base, headers, ...query, ...auth };
    const diagnostics = credentialFilter(trimmedKey, ...headerSecrets, ...querySecrets, ...profiles);
    return { base, headers, ...query, patterns: auth.patterns, clean: diagnostics.clean, cleanProtocol: auth.clean };
  } catch {
    throw new Error('Configure a Docker Responses API base using HTTPS or loopback HTTP and valid provider headers.');
  }
}

// Share endpoint selection and header validation without exposing credentials to preflight callers.
export function dockerAccess(home: string, until?: number) {
  try {
    const { headers, queryParams } = dockerProvider(home, until);
    return [...headers.entries()].some(([name, value]) => credentialHeader(name) && populatedHeader(name, value)) ||
      (queryParams ?? []).some(([name, value]) => credentialHeader(name) && populatedHeader(name, value));
  } catch { return false; } // Missing, unreadable or invalid provider configuration cannot authorize a launch.
}

type Send = (frame: Record<string, unknown>) => Promise<void>;
type HostProvider = ReturnType<typeof dockerProvider> & {
  filter?: ReturnType<typeof bridgeFilter>['filter'];
  protocol?: HarnessProtocol;
  model?: string;
  parameters?: ModelParameters;
};
export function harnessProvider(raw: HarnessModel, params: ModelParameters = {}): HostProvider {
  const model = ModelSchema.parse(raw);
  if (model.runner !== 'harness') throw new Error('Invalid harness provider.');
  const parameters = parameterValues(model, params);
  const headers = new Headers({ 'content-type': 'application/json', accept: 'text/event-stream, application/json' });
  let key: string | undefined;
  const { protocol, endpoint, apiKeyEnv } = model;
  let base = '';
  if (protocol !== 'offline') {
    const route = protocolRoutes[protocol];
    if (!endpoint || !endpoint.endsWith(route)) throw new Error('Invalid model route.');
    base = apiBase(endpoint.slice(0, -route.length));
    key = validModelCredential(apiKeyEnv, model.runner);
    if (apiKeyEnv && !key) throw new Error('Missing or invalid host provider credential.');
    if (protocol === 'anthropic-messages') headers.set('anthropic-version', '2023-06-01');
    if (key) {
      rememberSecret(key);
      if (protocol === 'anthropic-messages') headers.set('x-api-key', key);
      else headers.set('authorization', 'Bearer ' + key);
    }
  }
  return { base, protocol, model: model.id, parameters, headers, ...credentialFilter(key) };
}

const fields = {
  'anthropic-messages': new Set(['model', 'messages', 'system', 'max_tokens', 'temperature', 'top_p', 'top_k', 'tools',
    'tool_choice', 'stream', 'stop_sequences', 'thinking', 'output_config', 'metadata', 'cache_control', 'context_management', 'service_tier']),
  'openai-chat': new Set(['model', 'messages', 'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'stop', 'tools',
    'tool_choice', 'parallel_tool_calls', 'stream', 'stream_options', 'response_format', 'seed', 'reasoning_effort', 'verbosity',
    'frequency_penalty', 'presence_penalty', 'logprobs', 'top_logprobs', 'prediction', 'service_tier', 'store', 'user', 'metadata']),
  'openai-responses': new Set(['model', 'input', 'instructions', 'temperature', 'top_p', 'max_output_tokens', 'tools', 'tool_choice',
    'parallel_tool_calls', 'stream', 'stream_options', 'text', 'reasoning', 'truncation', 'store', 'include', 'metadata', 'service_tier',
    'user', 'max_tool_calls', 'prompt_cache_key', 'prompt_cache_retention', 'context_management', 'safety_identifier']),
};

// Re-serialize only validated JSON. No URL, header, server-side connector or model
// switch can be supplied by a process inside the sandbox.
function routedBody(provider: HostProvider, route: unknown, input: string) {
  const { protocol, model, parameters } = provider;
  if (typeof route !== 'string' || protocol === 'offline') return;
  if (!protocol && route !== '/responses' && route !== '/responses/compact') return;
  if (protocol && route !== protocolRoutes[protocol]) return;
  const parsed = optionalJson(input);
  if (!isRecord(parsed)) return;
  const wire = protocol ?? 'openai-responses';
  // Keep the established Codex compact route. It has no authority to choose a
  // backend or a different model, and shares the Responses content checks.
  if (model && parsed.model !== model) return;
  if (Object.keys(parsed).some(k => !fields[wire].has(k) && !(protocol === undefined && k === 'client_metadata')) ||
      parsed.stream !== undefined && typeof parsed.stream !== 'boolean' ||
      parsed.store !== undefined && parsed.store !== false) return;
  if (wire === 'openai-responses') {
    if ((protocol || model || parsed.input !== undefined) && typeof parsed.input !== 'string' && !Array.isArray(parsed.input)) return;
  } else if (!Array.isArray(parsed.messages) || !parsed.messages.length ||
    !parsed.messages.every(m => isRecord(m) && typeof m.role === 'string' &&
      ['user', 'assistant', 'system', 'developer', 'tool'].includes(m.role))) return;
  const validTools = (tools: unknown, depth = 0): boolean => depth <= 2 && Array.isArray(tools) && tools.length <= 512 &&
    tools.every(t => isRecord(t) && (wire === 'anthropic-messages'
      ? (t.type === undefined || t.type === 'custom') && typeof t.name === 'string' && isRecord(t.input_schema)
      : t.type === 'function' ? (wire === 'openai-chat' ? isRecord(t.function) : typeof t.name === 'string')
        : protocol === undefined && typeof t.name === 'string' &&
          (t.type === 'custom' || t.type === 'namespace' && validTools(t.tools, depth + 1))));
  if (parsed.tools !== undefined && !validTools(parsed.tools)) return;
  // Providers may enable networked file/image fetches through nested content blocks.
  // Text, data URLs and local tool schemas have no such authority.
  // Only direct local tool calls in Anthropic assistant history carry opaque arguments.
  const localCalls = new Set<unknown>();
  if (wire === 'anthropic-messages' && Array.isArray(parsed.messages)) {
    for (const message of parsed.messages) {
      if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (isRecord(block) && block.type === 'tool_use' && typeof block.name === 'string' &&
            typeof block.id === 'string' && isRecord(block.input)) localCalls.add(block);
      }
    }
  }
  const stack: unknown[] = [parsed.input, parsed.messages, parsed.system, parsed.tool_choice];
  while (stack.length) {
    const value = stack.pop();
    if (Array.isArray(value)) { for (const v of value) stack.push(v); continue; }
    if (!isRecord(value)) continue;
    if (value.type === 'additional_tools') {
      if (protocol !== undefined || !validTools(value.tools)) return;
      continue;
    }
    if (['url', 'mcp_tool_use', 'server_tool_use', 'web_search_call', 'computer_call', 'file_search_call', 'mcp', 'web_search', 'web_search_preview',
      'input_file', 'file_search', 'image_generation', 'computer_use_preview'].includes(String(value.type)) ||
      ['url', 'image_url', 'file_url', 'server_url'].some(k =>
        typeof value[k] === 'string' && !/^data:(?:image|audio)\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i.test(value[k] as string))) return;
    for (const [key, child] of Object.entries(value)) {
      if (key !== 'input' || !localCalls.has(value)) stack.push(child);
    }
  }
  if (wire === 'openai-chat') {
    const cap = parsed.max_completion_tokens;
    if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0 || parameters && Object.hasOwn(parameters, 'max_tokens'))
      delete parsed.max_completion_tokens;
    if (parsed.max_completion_tokens !== undefined || parameters && Object.hasOwn(parameters, 'max_completion_tokens'))
      delete parsed.max_tokens;
  }
  try { return JSON.stringify({ ...parsed, ...parameters }); }
  catch { return; } // Reject excessive nesting that the serializer cannot represent.
}

// Docker stdout is untrusted. Recheck every request independently of the
// loopback listener and construct all routing and authentication on the host.
export class ModelBridge {
  failure?: { status: number; retryAfterSec?: number };
  private active = new Map<number, AbortController>();
  private generation = 0;

  constructor(private readonly provider: HostProvider, private readonly send: Send) { }

  close() {
    for (const controller of this.active.values()) controller.abort();
    this.active.clear();
  }

  async handle(frame: Record<string, unknown>) {
    const { id, method, path: route, body } = frame;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('Invalid bridge request.');
    if (frame.type === 'cancel') {
      this.active.get(id)?.abort();
      return;
    }
    const request = ++this.generation;
    if (frame.type !== 'request' || method !== 'POST' ||
        Object.keys(frame).length !== 5 || typeof body !== 'string' || Buffer.byteLength(body) > 16 * 1024 * 1024 ||
        this.active.size >= 8 || this.active.has(id)) {
      this.failure = { status: 403 };
      await this.send({ type: 'error', id, status: 403 });
      return;
    }

    const payload = routedBody(this.provider, route, body);
    if (!payload) {
      this.failure = { status: 403 };
      await this.send({ type: 'error', id, status: 403 });
      return;
    }
    const controller = new AbortController();
    this.active.set(id, controller);
    const record = (failure?: ModelBridge['failure']) => {
      if (request === this.generation) this.failure = failure;
    };
    const { base, headers, queryParams } = this.provider;
    let url = base + route;
    if (queryParams?.length) {
      const target = new URL(url);
      for (const [name, value] of queryParams) target.searchParams.append(name, value);
      url = target.href;
    }
    try {
      const response = await fetch(url, {
        method: 'POST', body: payload, headers, redirect: 'error', signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        const retryAfterSec = retryAfterSeconds(response.headers?.get('retry-after'));
        record({ status: response.status >= 400 ? response.status : 502,
          ...(retryAfterSec !== undefined && { retryAfterSec }) });
        try { await response.body?.cancel(); }
        catch { /* Keep the provider status and retry delay even if disposal fails. */ }
        await this.send({ type: 'error', id, status: response.status >= 400 ? response.status : 502 });
        return;
      }
      const stream = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream';
      await this.send({ type: 'start', id, stream });
      await this.forward(id, response.body);
      await this.send({ type: 'end', id });
      record();
    } catch {
      if (!controller.signal.aborted) {
        record({ status: 502 });
        await this.send({ type: 'error', id, status: 502 });
      }
    } finally {
      controller.abort();
      this.active.delete(id);
    }
  }

  private async forward(id: number, body: ReadableStream<Uint8Array>) {
    // Hold only possible prefixes of secrets between chunks. Waiting for a
    // complete response (or even a fixed number of bytes) stalls live SSE.
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const { filter, patterns } = this.provider;
    const wire = { depth: 0, quoted: false };
    let pending = '';
    for (;;) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const filtered = filter ? filter(pending, done, wire) : filterChunk(pending, patterns, done, wire);
      if (filtered.data) await this.send({ type: 'data', id, data: filtered.data });
      pending = filtered.pending;
      if (done) break;
    }
  }
}
