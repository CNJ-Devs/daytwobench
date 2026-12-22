import { describe, expect, it, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { ModelBridge, harnessProvider } from '../src/core/docker-provider.js';
import { ModelSchema, type HarnessModel } from '../src/core/models.js';
import { protocolRoutes } from '../src/core/harness-contract.js';
import { HarnessStore } from '../src/core/harness-registry.js';
import { externalCommand, listener, relayTurn } from '../docker/bridge.mjs';
import { modelRecord } from './harness-fixtures.js';

const origin = 'https://example.invalid';
type Protocol = keyof typeof protocolRoutes;
const messages = [{ role: 'user', content: 'What changed?' }];
const body = (protocol: Protocol) => ({ model: 'mock-1', ...(protocol === 'openai-responses' ? { input: 'test' } : { messages }) });
function setup(protocol: Protocol) {
  const key = 'synthetic-' + randomUUID();
  vi.stubEnv('D2B_FIXTURE_API_KEY', key);
  const record = ModelSchema.parse({ ...modelRecord('mock-1', protocol, origin),
    paramsSchema: { type: 'object', properties: { temperature: { type: 'number', default: 0.1, minimum: 0, maximum: 1 } } } }) as HarnessModel;
  const provider = harnessProvider(record, { temperature: 0.35 });
  const request = { id: 7, type: 'request', method: 'POST', path: protocolRoutes[protocol], body: JSON.stringify(body(protocol)) };
  const frames: any[] = [];
  const bridge = new ModelBridge(provider, async f => { frames.push(f); });
  const api = vi.fn();
  vi.stubGlobal('fetch', api);
  return { api, provider, request, frames, bridge, key };
}
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('rejects a truncated prompt even when the agent exits successfully', async () => {
  const prompt = 'q'.repeat(4 * 1024 * 1024);
  const agent = (script: string) => spawn(process.execPath, ['-e', script], { env: {} });
  const reader = agent(`process.exit(require('node:fs').readFileSync(0).length === ${prompt.length} ? 0 : 1)`);
  await expect(relayTurn(reader, prompt)).resolves.toBe(0);
  const early = agent('process.exit(0)');
  const exit = once(early, 'close');
  await expect(relayTurn(early, prompt)).rejects.toThrow();
  expect(await exit).toEqual([0, null]);
});

describe.each(Object.keys(protocolRoutes) as Protocol[])('isolated %s transport', protocol => {
  it('sets host-only headers, pins model parameters and redacts a credential split over multiple stream chunks', async () => {
    const { api, request, frames, bridge, key } = setup(protocol);
    const stream = new ReadableStream({ start(c) {
      for (const part of ['data: alpha\n', 'data: ' + key.slice(0, 2), key.slice(2, 13), key.slice(13) + '\n\n'])
        c.enqueue(new TextEncoder().encode(part));
      c.close();
    } });
    api.mockResolvedValue(new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-secret': key } }));
    await bridge.handle(request);
    const [url, options] = api.mock.calls[0];
    expect(url).toBe(origin + protocolRoutes[protocol]);
    expect(options.redirect).toBe('error');
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual({ ...body(protocol), temperature: 0.35 });
    expect(options.headers.get('authorization')).toBe(protocol === 'anthropic-messages' ? null : 'Bearer ' + key);
    expect(options.headers.get('x-api-key')).toBe(protocol === 'anthropic-messages' ? key : null);
    expect(frames[0]).toEqual({ type: 'start', id: 7, stream: true });
    expect(frames.at(-1)).toEqual({ type: 'end', id: 7 });
    expect(frames.map(f => f.data).join('')).toBe('data: alpha\ndata: [REDACTED]\n\n');
    expect(JSON.stringify(frames)).not.toContain(key);
  });
  it('rejects cross-protocol requests, client headers, arbitrary targets, remote tools and malformed frames before fetch', async () => {
    const { api, request, bridge, frames } = setup(protocol);
    const denied = [
      { method: 'GET' }, { method: 'post' }, { headers: { authorization: 'override' } }, { path: request.path + '?redirect=1' },
      { path: request.path + '/' }, { path: '/responses' }, { path: 'https://example.invalid/v1/messages' }, { path: '/v1/../v1/messages' },
      ...Object.values(protocolRoutes).filter(url => url !== request.path).map(path => ({ path })),
      { type: 'proxy' }, { body: '[]' }, { body: '{' }, { body: 'null' }, { body: '{}' }, { body: JSON.stringify({ model: 'mock-1' }) },
      ...[{ model: 'other' }, { headers: { host: 'elsewhere' } }, { stream: 'true' }, { store: true }, { url: 'https://elsewhere.invalid' },
        { tools: [{ type: 'web_search' }] }, { tools: [{ type: 'mcp', server_url: 'https://example.invalid' }] },
        { tools: [{ type: 'server_tool_use' }] }, { tools: [{ type: 'web_search_20250305', name: 'web_search' }] },
        protocol === 'openai-responses' ? { input: [{ type: 'input_image', image_url: 'http://127.0.0.1:7777/x' }] } :
          { messages: [{ role: 'user', content: [{ source: { type: 'url', url: 'https://example.invalid/x' } }] }] }]
        .map(patch => ({ body: JSON.stringify({ ...body(protocol), ...patch }) })),
    ];
    for (const patch of denied) await bridge.handle({ ...request, ...patch });
    expect(frames.length).toBe(denied.length);
    expect(frames.every(row => row.status === 403)).toBe(true);
    expect(api).not.toHaveBeenCalled();
    await expect(bridge.handle({ ...request, id: -4 })).rejects.toThrow();
  });
  it('preserves only a numeric status and bounded Retry-After, never upstream headers or body', async () => {
    const { key, api, request, frames, bridge } = setup(protocol);
    for (const status of [401, 403, 404, 429, 503]) {
      api.mockResolvedValueOnce(new Response(key + ' private provider failure', { status, headers: { 'retry-after': '90', 'x-secret': key } }));
      await bridge.handle(request);
      expect(frames.at(-1)).toEqual({ id: 7, type: 'error', status });
      expect(bridge.failure).toEqual({ status, retryAfterSec: 90 });
    }
    api.mockRejectedValueOnce(new Error('unexpected redirect ' + key));
    await bridge.handle(request);
    expect(frames.at(-1)).toEqual({ id: 7, type: 'error', status: 502 });
    expect(JSON.stringify(frames)).not.toMatch(/synthetic|private|redirect/);
  });
});

it('denies all provider access for offline plugins and cannot acquire a missing credential', async () => {
  const record = ModelSchema.parse(modelRecord('mock-1', 'offline', '')) as HarnessModel;
  const api = vi.fn(); vi.stubGlobal('fetch', api);
  const send = vi.fn(async () => { });
  const bridge = new ModelBridge(harnessProvider(record), send);
  for (const route of ['/responses', ...Object.values(protocolRoutes)]) {
    await bridge.handle({ type: 'request', method: 'POST', body: '{}', path: route, id: 1 });
    expect(send).toHaveBeenLastCalledWith({ type: 'error', id: 1, status: 403 });
  }
  expect(api).not.toHaveBeenCalled();
  vi.stubEnv('D2B_FIXTURE_API_KEY', undefined);
  const model = ModelSchema.parse(modelRecord('mock-2', 'openai-chat', origin)) as HarnessModel;
  expect(() => harnessProvider(model)).toThrow(/credential/);
});

it('accepts the exact Messages beta route on the container side and forwards no caller headers', async () => {
  const send = vi.fn();
  const bridge = listener(send, 'anthropic-messages');
  const reply = Object.assign(new EventEmitter(), { writeHead: vi.fn(), write: vi.fn(), end: vi.fn() });
  const request = (url: string) => Object.assign(Readable.from([Buffer.from('{}')]), { url, method: 'POST', headers: { 'x-api-key': 'untrusted' } });
  await bridge.request(request('/v1/messages?beta=true&x=1'), reply);
  expect(send).not.toHaveBeenCalled();
  await bridge.request(request('/v1/messages?beta=true'), reply);
  expect(send).toHaveBeenCalledWith({ id: 1, type: 'request', method: 'POST', path: '/v1/messages', body: '{}' });
});
it('binds model and session arguments separately and supplies only an inert in-container placeholder', () => {
  const store = new HarnessStore('.');
  const input = { model: 'test', resume: 'sess_1' };
  const env = { HOME: '/tmp/d2b-agent', DAYTWOBENCH_AGENT_HOME: '/data/isolated' };
  const claude = externalCommand({ ...input, harness: store.get('claude-code') }, 1234, env);
  expect(claude.command).toBe('/usr/local/bin/claude');
  expect(claude.args).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--verbose', '--resume', 'sess_1',
    '--permission-mode', 'bypassPermissions', '--disallowedTools', 'WebFetch,WebSearch']));
  expect(claude.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:1234');
  expect(claude.env.CLAUDE_CONFIG_DIR).toBe('/data/isolated/claude');
  const open = externalCommand({ ...input, harness: store.get('opencode') }, 1234, env);
  expect(open.args).toEqual(['run', '--format', 'json', '--model', 'studio/test', '--session', 'sess_1']);
  expect(open.env.OPENCODE_CONFIG_CONTENT).toBeDefined();
  const config = JSON.parse(open.env.OPENCODE_CONFIG_CONTENT ?? '');
  expect(config.provider.studio.options.baseURL).toBe('http://127.0.0.1:1234/v1');
  expect(() => externalCommand({ ...input, resume: '--config', harness: store.get('claude-code') }, 1234, env)).toThrow();
});

it('restricts the native Responses client to local function namespaces, pinned model and supported fields', async () => {
  const api = vi.fn(async () => new Response('{}')); vi.stubGlobal('fetch', api);
  const send = vi.fn(async (_frame: Record<string, unknown>) => { });
  const bridge = new ModelBridge({ model: 'mock-1', base: origin, patterns: [], headers: new Headers(), clean: value => value }, send);
  const invoke = (value: object) => bridge.handle({ type: 'request', id: 9, method: 'POST', path: '/responses', body: JSON.stringify(value) });
  const request = { model: 'mock-1', store: false, client_metadata: {}, input: [{ type: 'additional_tools',
    tools: [{ type: 'namespace', name: 'local', tools: [{ type: 'function', name: 'exec' }] }] }] };
  await invoke(request);
  expect(api).toHaveBeenCalledOnce();
  for (const patch of [{ model: undefined }, { model: 'other' }, { input: undefined }, { authorization: 'override' }, { store: true },
      { input: [{ type: 'additional_tools', tools: [{ type: 'namespace', name: 'n', tools: [{ type: 'web_search' }] }] }] },
      { input: [{ type: 'input_image', image_url: 'https://example.invalid/request' }] },
      { tools: [{ type: 'mcp', server_url: 'https://example.invalid/request' }] }]) {
    await invoke({ ...request, ...patch });
    expect(send).toHaveBeenLastCalledWith({ type: 'error', status: 403, id: 9 });
  }
  expect(api).toHaveBeenCalledOnce();
});

it('finishes the relay when a descendant inherits both output pipes', async () => {
  const agent = spawn(process.execPath, ['-e', `
    require('node:fs').readFileSync(0);
    require('node:child_process').spawn('/bin/sleep', ['3'], { stdio: ['ignore', 1, 2] }).unref();
    process.stdout.write('final line without newline');
  `], { detached: true, env: {} });
  const start = performance.now();
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const terminate = vi.spyOn(process, 'kill');
  try {
    expect(await relayTurn(agent, 'complete')).toBe(0);
    expect(performance.now() - start).toBeLessThan(1200);
    expect(terminate).toHaveBeenCalledWith(-agent.pid!, 'SIGKILL');
    expect(output).toHaveBeenCalledWith(JSON.stringify({ type: 'stdout', line: 'final line without newline' }) + '\n');
  } finally { terminate.mockRestore(); output.mockRestore(); }
});
