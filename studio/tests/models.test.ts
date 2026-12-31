import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loopbackFixture, streamReply } from '../scripts/loopback-fixture.js';
import { createStudioServer } from '../src/server/index.js';
import { ModelSchema, ModelStore, detectedModel, discoverCliModels, parameterValues, runModel,
  type HttpModel, type ModelParameters } from '../src/core/models.js';
import { httpCompletion, startModelBridge } from '../src/core/http-model.js';
import { retryTurn, withBackoffPolicy } from '../src/core/backoff.js';
import { modelRunner } from '../src/core/model-runner.js';
import { providerSettings } from '../src/core/codex-runner.js';
import type { TurnOptions } from '../src/core/harness.js';
import { redactSecrets } from '../src/core/codex-home.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { ProfileSchema, ProfileStore } from '../src/core/profiles.js';
import { makeTrack, result, runInput, ScriptedCodex, write, question, productAnswer } from './bench-fixture.js';
import { randomUUID } from 'node:crypto';

let root: string;
let secret: string;
const servers: Server[] = [];
async function listen(server: Server) {
  servers.push(server);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}
async function mock(handler: (req: http.IncomingMessage, res: http.ServerResponse, data: any) => void) {
  return listen(http.createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    handler(req, res, JSON.parse(data));
  }));
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-model-registry-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  secret = randomUUID();
  vi.stubEnv('D2B_FIXTURE_API_KEY', secret);
});
afterEach(() => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); server.close(); }
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});
const schema = { type: 'object', additionalProperties: false, properties: {
  temperature: { type: 'number', minimum: 0, maximum: 2, default: 0.25 },
  samples: { type: 'integer', minimum: 1, maximum: 4, default: 2 },
  cache: { type: 'boolean', default: false },
  tone: { type: 'string', enum: ['short', 'full'], default: 'short' },
} };
function definition(endpoint = 'http://127.0.0.1:4313/chat') {
  return { id: 'local-chat', displayName: 'Local chat', runner: 'http-adapter',
    endpoint, apiKeyEnv: 'D2B_FIXTURE_API_KEY', paramsSchema: schema };
}
const model = (endpoint: string, extra: Record<string, unknown> = {}) =>
  ModelSchema.parse({ ...definition(endpoint), ...extra }) as HttpModel;
const messages = [{ role: 'user', content: 'Classify this response.' }];
const input = () => ({
  prompt: messages[0].content, cwd: root, codexHome: path.join(root, '.codex-home'), model: 'local-chat',
  reasoningEffort: 'low', sandbox: 'read-only', timeoutSec: 5,
} satisfies TurnOptions);

describe('model catalog and CLI selection', () => {
  it('discovers only available bundled models under a disposable home with no credentials or sessions', () => {
    vi.stubEnv('PATH', root);
    const original = process.execPath;
    try {
      process.execPath = path.join(root, 'node');
      expect(discoverCliModels()).toEqual({ available: false, records: [] });
      const empty = new ModelStore(root);
      expect(empty.list()).toEqual({ cliAvailable: false, models: [] });
      expect(() => empty.resolve('gpt-6.3-astra')).toThrow(/Register/);
    } finally { process.execPath = original; }
    const script = path.join(root, 'codex');
    write(script, `#!/bin/sh
[ "$*" = "debug models --bundled" ] || exit 1
[ "$CODEX_HOME" = "$HOME/.codex-home" ] && [ -z "$D2B_FIXTURE_API_KEY" ] || exit 2
[ ! -e "$CODEX_HOME/auth.json" ] || exit 3
echo "$CODEX_HOME" > '${root}/observed'
echo '{"models":[
  {"slug":"small","display_name":"Small","visibility":"list","supported_reasoning_levels":[{"effort":"low"}]},
  {"slug":"invisible","visibility":"hide"},{"slug":"../bad","visibility":"list"}
]}'
`);
    fs.chmodSync(script, 0o700);
    const catalog = new ModelStore(root).list();
    expect(catalog.cliAvailable).toBe(true);
    const discovered = catalog.models.filter(m => m.origin === 'cli');
    expect(catalog.models).toEqual(discovered);
    expect(discovered.map(m => m.id)).toEqual(['small']);
    expect(discovered[0].paramsSchema.properties.reasoningEffort.enum).toEqual(['low']);
    expect(fs.existsSync(fs.readFileSync(path.join(root, 'observed'), 'utf8').trim())).toBe(false);
    expect(fs.existsSync(path.join(root, '.codex'))).toBe(false);
  });
  it('uses only the capabilities advertised by each detected model', () => {
    const { models } = new ModelStore(root).list();
    expect(models.map(model => model.origin)).toEqual(['cli', 'cli', 'cli', 'cli']);
    expect(models.every(model => model.detected)).toBe(true);
    expect(models.map(model => model.paramsSchema.properties.reasoningEffort.enum?.length)).toEqual([7, 6, 5, 2]);
    const [astra, sol, luna, small] = models;
    expect(parameterValues(astra)).toEqual({ reasoningEffort: 'persistent', serviceTier: 'default', verbosity: 'low', reasoningSummary: 'none' });
    expect(parameterValues(sol).reasoningEffort).toBe('low');
    expect(parameterValues(luna, { reasoningEffort: 'max' }).reasoningEffort).toBe('max');
    expect(() => parameterValues(luna, { reasoningEffort: 'ultra' })).toThrow();
    expect(() => parameterValues(small, { serviceTier: 'fast' })).toThrow();
    expect(parameterValues(small)).toEqual({ reasoningEffort: 'low' });
    expect(detectedModel({ visibility: 'list', slug: 'basic' })?.paramsSchema.properties).toEqual({});
    const fast = detectedModel({ visibility: 'list', slug: 'listed', additional_speed_tiers: ['fast'] });
    expect(fast?.paramsSchema.properties.serviceTier.enum).toEqual(['default', 'fast']);
    expect(detectedModel({ visibility: 'hide', slug: 'private-model' })).toBeUndefined();
  });
  it('validates selected CLI options, sends them to turns and keeps fast mode opt-in', async () => {
    const model = new ModelStore(root).resolve('gpt-6.3-astra');
    const seen: string[][] = [];
    const turn = async (opts: TurnOptions) => { seen.push(providerSettings(opts)); return result('OK'); };
    const opts = { ...input(), model: model.id, reasoningEffort: 'ultra' as const };
    await modelRunner(() => model, turn)(opts);
    await modelRunner(() => model, turn, { serviceTier: 'fast', verbosity: 'high', reasoningSummary: 'detailed' })(opts);
    expect(seen[0].join(' ')).not.toContain('service_tier=');
    expect(seen[1]).toEqual(expect.arrayContaining(['service_tier="fast"', 'model_reasoning_summary="detailed"', 'model_verbosity="high"']));
    await expect(modelRunner(() => model, turn, { serviceTier: 'unlisted' })(opts)).rejects.toThrow();
    expect(seen).toHaveLength(2);
    expect(() => providerSettings({ ...opts, reasoningSummary: 'bad' })).toThrow();
    expect(() => providerSettings({ ...opts, serviceTier: 'bad' as 'fast' })).toThrow();
  });
  it('validates typed defaults, ranges, enums and strictly limits Codex configuration overrides', () => {
    const store = new ModelStore(root);
    const custom = store.create(definition());
    expect(parameterValues(custom)).toEqual({ temperature: 0.25, samples: 2, cache: false, tone: 'short' });
    const invalid: ModelParameters[] = [
      { samples: 1.2 }, { cache: 1 }, { temperature: 2.5 }, { tone: 'other' },
      { unexpected: 1 }, { tone: secret }, { samples: Number.NaN },
    ];
    for (const values of invalid) {
      expect(() => parameterValues(custom, values)).toThrow();
    }
    expect(() => store.create(definition())).toThrow(/already/);
    expect(() => store.delete('gpt-6.3-astra')).toThrow();
    expect(() => store.resolve('../model')).toThrow();
    expect(() => store.resolve('not-registered')).toThrow();
    expect(() => store.create({ ...definition(), runner: 'codex-cli', endpoint: undefined })).toThrow();
    const unsafe = { ...schema, properties: { model_provider: { type: 'string', default: 'test' } } };
    expect(ModelSchema.safeParse({ id: 'custom', displayName: 'Custom', runner: 'codex-cli', paramsSchema: unsafe }).success).toBe(false);
    const verbosity = { type: 'string', enum: ['low', 'high'], default: 'low' };
    const cli = store.create({ id: 'test-cli', displayName: 'Local', runner: 'codex-cli',
      paramsSchema: { type: 'object', properties: { verbosity } } });
    expect(parameterValues(cli, { verbosity: 'high' })).toEqual({ verbosity: 'high' });
    expect(() => parameterValues(cli, { verbosity: 'medium' })).toThrow();
  });
  it('reports an oversized model ID once in both the registry and role settings', () => {
    const id = 'a'.repeat(129);
    const profile = new ProfileStore(root).get('strict-po');
    for (const parsed of [
      ModelSchema.safeParse({ ...definition(), id }),
      ProfileSchema.safeParse({ ...profile, router: { ...profile.router, model: id } }),
    ]) {
      expect(parsed.error?.issues.map(issue => issue.code)).toEqual(['too_big']);
    }
  });
  it('retains the distinct length and character errors for empty model IDs', () => {
    const profile = new ProfileStore(root).get('strict-po');
    const model = ModelSchema.safeParse({ ...definition(), id: '' });
    const role = ProfileSchema.safeParse({ ...profile, owner: { ...profile.owner, model: '' } });
    expect(model.error?.issues.map(issue => issue.code)).toEqual(['too_small', 'custom']);
    expect(role.error?.issues.map(issue => issue.code)).toEqual(['too_small', 'custom', 'custom']);
  });
  it.each(['constructor', 'valueOf', 'toString', 'hasOwnProperty', '__proto__'])(
    'rejects an inherited credential reference as ordinary invalid input (%s)', async apiKeyEnv => {
      const http = { ...definition(), apiKeyEnv };
      const harness = { ...http, runner: 'harness', protocol: 'openai-chat',
        endpoint: 'https://example.invalid/v1/chat/completions', paramsSchema: { type: 'object', properties: {} } };
      for (const record of [http, harness]) {
        const parsed = ModelSchema.safeParse(record);
        expect(parsed.success).toBe(false);
        expect(parsed.error?.issues.map(issue => [issue.code, issue.path])).toEqual([
          ['invalid_string', ['apiKeyEnv']],
        ]);
      }
      const url = await listen(createStudioServer(root).server) + '/api/models';
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(http) });
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(secret);
      expect(fs.existsSync(path.join(root, 'models/custom', http.id + '.json'))).toBe(false);
    });
  it('never serializes authentication values, headers or a private endpoint into the browser catalog', async () => {
    const { server } = createStudioServer(root);
    const url = await listen(server) + '/api/models';
    const send = (record: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(record) });
    const entry = definition('https://example.invalid/company/private/chat');
    expect((await send({ ...entry, displayName: secret })).status).toBe(400);
    expect((await send({ ...entry, apiKey: secret })).status).toBe(400);
    expect((await send(entry)).status).toBe(201);
    const listing = await (await fetch(url)).text();
    expect(listing).toContain('Local chat');
    expect(JSON.parse(listing).models).toContainEqual(expect.objectContaining({
      id: 'local-chat', runner: 'http-adapter', roles: ['auxiliary'], bridge: false,
    }));
    for (const value of [secret, 'example.invalid', 'D2B_FIXTURE_API_KEY', 'preProcess', 'postProcess', root]) {
      expect(listing.includes(value)).toBe(false);
    }
    const saved = fs.readFileSync(path.join(root, 'models/custom/local-chat.json'), 'utf8');
    expect(saved.includes(secret)).toBe(false);
    expect(saved).toContain('D2B_FIXTURE_API_KEY');
    expect((await fetch(url + '/local-chat', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(200);
  });
  it.each([2, 4189, 65535])('accepts loopback HTTP on valid port %i', port => {
    const endpoint = 'http://127.0.0.1:' + port + '/api';
    expect(ModelSchema.safeParse({ ...definition(), endpoint }).success).toBe(true);
  });
  it('rejects traversal, unsafe endpoints, literal secrets and executable or unsafe mappings', () => {
    const record = definition();
    for (const patch of [{ id: '../escape' }, { id: 'invalid name' }, { apiKeyEnv: 'HOME' },
      { preProcess: { headers: { Authorization: 'Bearer literal' } } },
      { preProcess: { headers: { Cookie: 'apiKey' } } }, { preProcess: { body: { prompt: 'constructor.x' } } },
      { preProcess: { body: { prompt: 'a', messages: 'a.b' } } }, { postProcess: { content: '__proto__.x' } },
      { preProcess: { body: { model: 'engine' } } },
      { bridge: true, preProcess: { body: { prompt: 'prompt', tools: 'actions' } } },
      { bridge: true, preProcess: { body: { messages: 'chat' } } },
      { endpoint: 'https://example.invalid/' + secret.replaceAll('-', '%2D') },
      { preProcess: { script: 'run()' } }, { displayName: '/Users/example/secret' },
      ...['http://example.invalid', 'file:///tmp/test', 'http://127.0.0.1:0/',
        'http://127.0.0.1:65536/', 'http://127.0.0.1:3.5/', 'http://127.0.0.1:abc/', 'https://operator:secret@example.invalid',
        'https://example.invalid/?key=private', 'https://example.invalid/#token'].map(endpoint => ({ endpoint }))]) {
      expect(ModelSchema.safeParse({ ...record, ...patch }).success).toBe(false);
    }
  });
  it('keeps model definitions pinned after a registry deletion and detects edited snapshots', async () => {
    makeTrack(root);
    const store = new ModelStore(root);
    store.create(definition());
    const studio = new ScriptedCodex().studio(root);
    expect(() => studio.createRun({ ...runInput, model: 'local-chat' })).toThrow(/bridge/);
    const run = studio.createRun({ ...runInput, judgeModel: 'local-chat', modelParams: { reasoningEffort: 'high' } });
    const dir = studio.store.runDir(run.runId);
    expect(run.config.reasoningEffort).toBe('high');
    store.delete('local-chat');
    expect(runModel(dir, run, 'local-chat').runner).toBe('http-adapter');
    const snapshot = path.join(dir, 'models/local-chat.json');
    expect(fs.readFileSync(snapshot, 'utf8').includes(secret)).toBe(false);
    fs.appendFileSync(snapshot, ' ');
    expect(() => runModel(dir, run, 'local-chat')).toThrow(/snapshot/);
  });
});

describe('local HTTP adapter and private Responses bridge', () => {
  it('maps request fields, authorization and nested responses and normalizes token usage', async () => {
    let received, authorized = false;
    const endpoint = await mock((req, res, data) => {
      authorized = req.headers['x-test-key'] === secret && !req.headers.authorization;
      received = data;
      res.end(JSON.stringify({ result: [{ text: '{"ok":true}' }], count: { input: 30, output: 7, cache: 9 } }));
    });
    const entry = model(endpoint, {
      preProcess: { headers: { 'X-Test-Key': 'apiKey' }, body: {
        prompt: 'request.query', messages: 'request.turns', model: 'engine', response_format: 'format',
        reasoning_effort: 'effort', temperature: 'options.temp', cache: 'options.cache',
      } },
      postProcess: { content: 'result.0.text', inputTokens: 'count.input', outputTokens: 'count.output', cachedTokens: 'count.cache' },
    });
    const chat = await httpCompletion(entry, { messages, params: { cache: true }, effort: 'low', schema: { type: 'object' } });
    expect(authorized).toBe(true);
    expect(received).toMatchObject({ engine: 'local-chat', request: { turns: messages, query: messages[0].content },
      options: { temp: 0.25, cache: true }, effort: 'low', format: { type: 'json_schema', json_schema: { strict: true } } });
    expect(JSON.stringify(received).includes(secret)).toBe(false);
    expect(chat).toMatchObject({ object: 'chat.completion', choices: [{ message: { role: 'assistant', content: '{"ok":true}' } }],
      usage: { prompt_tokens: 30, completion_tokens: 7, total_tokens: 37, prompt_tokens_details: { cached_tokens: 9 } } });
    const stub = vi.fn(async () => result('Should not call Codex'));
    const runner = modelRunner(() => entry, stub);
    const file = path.join(root, 'schema.json');
    write(file, '{"type":"object"}');
    const answer = await runner({ ...input(), blind: true, outputSchemaPath: file });
    expect(stub).not.toHaveBeenCalled();
    expect(answer).toMatchObject({ ok: true, finalMessage: '{"ok":true}', usage: { inputTokens: 30, totalTokens: 37 } });
    expect(redactSecrets('echo ' + secret).includes(secret)).toBe(false);
  });
  it('charges a blind HTTP receipt even when empty text forces a retry', async () => {
    let n = 0;
    const entry = model(await mock((_req, res) => {
      n++;
      res.end(JSON.stringify({ choices: [{ message: { content: n === 1 ? '' : 'Done.' } }],
        usage: { prompt_tokens: n === 1 ? 1500 : 90, completion_tokens: n === 1 ? 0 : 10 } }));
    }));
    const partial = vi.fn();
    const answer = await withBackoffPolicy({ wait: async () => {} }, () =>
      modelRunner(() => entry)({ ...input(), blind: true, onInterruptedUsage: partial }));
    expect(n).toBe(2);
    expect(answer.usage.totalTokens).toBe(1600);
    expect(partial.mock.calls).toEqual([[expect.objectContaining({ totalTokens: 1500 })]]);
  });

  it('blocks a JSON-escaped credential in a prompt before sending a request', async () => {
    const key = 'fixture"with\\quotes';
    vi.stubEnv('D2B_FIXTURE_API_KEY', key);
    let received = 0;
    const entry = model(await mock((_req, res) => {
      received++;
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    }));
    const request = { messages: [{ role: 'user', content: 'Some text ' + key }] };
    await expect(httpCompletion(entry, request)).rejects.toThrow(/HTTP model request failed/);
    expect(received).toBe(0);
  });
  it('refuses redirects, provider error details, echoed credentials, malformed output and missing keys', async () => {
    let count = 0;
    const endpoint = await mock((_req, res) => {
      count++;
      if (count === 1) res.writeHead(307, { location: '/never-follow' }).end();
      else if (count === 2) res.writeHead(400).end(secret);
      else if (count === 3) res.end(JSON.stringify({ choices: [{ message: { content: secret } }] }));
      else res.end('malformed');
    });
    for (let index = 0; index < 4; index++) {
      await expect(httpCompletion(model(endpoint), { messages })).rejects.toThrow(/^HTTP model request failed\. Check the endpoint and field mapping\.$/);
    }
    vi.stubEnv('D2B_FIXTURE_API_KEY', undefined);
    await expect(httpCompletion(model(endpoint), { messages })).rejects.toThrow(/environment variable/);
    expect(count).toBe(4);
  });
  it('binds an unguessable turn-only route, round-trips tool calls and passes a scoped provider to the runner', async () => {
    const bodies: any[] = [];
    let authorization = false;
    const endpoint = await mock((req, res, data) => {
      authorization = req.headers.authorization === 'Bearer ' + secret;
      bodies.push(data);
      const message = bodies.length === 1 ? { content: null, tool_calls: [{
        id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"file":"demo"}' },
      }] } : { content: 'Done.' };
      res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 10, completion_tokens: 3 } }));
    });
    const entry = model(endpoint, { bridge: true });
    await expect(startModelBridge(model(endpoint))).rejects.toThrow(/no Codex bridge/);
    let origin = '';
    const runner = modelRunner(() => entry, async opts => {
      const settings = providerSettings(opts).join(' ');
      expect(settings).toContain('model_provider="daytwobench_local"');
      expect(settings.includes(secret)).toBe(false);
      expect(settings).not.toContain(endpoint);
      origin = opts.provider!.base;
      const token = new URL(origin).pathname.slice(1);
      expect(opts.provider!.patterns).toEqual([token]);
      expect(opts.provider!.clean(origin)).not.toContain(token);
      expect(opts.provider!.headers.get('content-type')).toBe('application/json');
      const send = (body: unknown, url = origin + '/responses', headers = {}) => fetch(url,
        { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      expect((await send({}, new URL(origin).origin + '/responses')).status).toBe(403);
      expect((await send({}, undefined, { origin: 'http://attacker.invalid' })).status).toBe(403);
      expect((await send({ model: 'wrong', input: 'x' })).status).toBe(502);
      const request = { model: entry.id, instructions: 'Test', input: messages, tools: [{ type: 'function', name: 'read', parameters: {} }] };
      const first = await send(request);
      expect(first.headers.get('content-type')).toMatch(/event-stream/);
      expect(await first.text()).toContain('"type":"function_call"');
      const second = await send({ ...request, input: [...messages,
        { type: 'function_call', name: 'read', call_id: 'call_1', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'fixture' }] });
      const stream = await second.text();
      expect(stream).toContain('response.completed');
      expect(stream).toContain('Done.');
      expect(stream.includes(secret)).toBe(false);
      return result('Done.');
    }, { temperature: 0.75 });
    expect((await runner(input())).finalMessage).toBe('Done.');
    expect(authorization).toBe(true);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ model: entry.id, temperature: 0.75, stream: false,
      tools: [{ type: 'function', function: { name: 'read' } }] });
    expect(bodies[1].messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'fixture' });
    await expect(fetch(origin + '/responses')).rejects.toThrow();
  });
});

it('routes decisions and handoff judging through a pinned HTTP model while the agent uses the CLI', async () => {
  makeTrack(root);
  const calls: string[] = [];
  const prompts: string[] = [];
  const authenticated: boolean[] = [];
  const endpoint = await mock((req, res, body) => {
    authenticated.push(req.headers.authorization === 'Bearer ' + secret);
    const prompt = body.messages[0].content;
    const fields = body.response_format.json_schema.schema.properties;
    const answer = (role: string, payload: object) => {
      calls.push(role); prompts.push(prompt);
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload) } }] }));
    };
    if (fields.intent) {
      const asking = JSON.parse(prompt.split('\n').at(-1)).message === question;
      return answer('router', { intent: asking ? 'needs_human_or_owner' : 'completed', question: asking ? question : '' });
    }
    if (fields.decisionClass) return answer('owner', {
      decisionClass: 'scope_boundary', answer: productAnswer, confidence: 'high', citedAdrIds: [],
    });
    if (fields.scores) return answer('judge', { scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
      missedFacts: [], forbiddenHits: [], rationale: 'Verified.' }] });
    res.writeHead(400).end();
  });
  const models = new ModelStore(root);
  const model = models.create(definition(endpoint)).id;
  const profiles = new ProfileStore(root);
  const base = profiles.get('strict-po');
  profiles.create({ ...base, id: 'http-team', router: { ...base.router, model }, owner: { ...base.owner, model } });
  const script = new ScriptedCodex('human');
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) return result(JSON.stringify({
      answers: [{ id: 'source', answer: 'A ready flag.', citations: ['ledger.mjs:1'] }],
    }));
    return script.run(opts);
  } });
  const run = studio.createRun({ ...runInput, oracleEnabled: true, profileId: 'http-team', judgeModel: model, handoffQaEnabled: true });
  models.delete(model);
  const done = await studio.executeRun(run.runId);
  expect(done.status, done.error ?? '').toBe('completed');
  expect(authenticated.every(Boolean)).toBe(true);
  expect(calls.filter(role => role === 'router').length).toBeGreaterThanOrEqual(2);
  expect(calls.filter(role => role !== 'router')).toEqual(['owner', 'judge']);
  expect(script.answers.join(' ')).toContain(productAnswer);
  expect(prompts[calls.indexOf('owner')]).toContain('retain receipts for 90 days');
  expect(prompts.filter((_, i) => calls[i] !== 'owner').join(' ')).not.toContain('retain receipts for 90 days');
  expect(prompts.join(' ')).not.toContain('UNPUBLISHED_FIXTURE');
  const dir = studio.store.runDir(run.runId);
  const verdict = JSON.parse(fs.readFileSync(path.join(dir, 'verdict/results.json'), 'utf8'));
  expect(verdict.arms['agent-default'].handoffQa.passed).toBe(1);
  for (const file of ['state.json', 'verdict/results.json', 'verdict/REPORT.en.md', 'models/local-chat.json']) {
    expect(fs.readFileSync(path.join(dir, file), 'utf8').includes(secret)).toBe(false);
  }
  expect(script.calls.every(c => !c.blind)).toBe(true);
}, 15000);

it('keeps only numeric HTTP status and Retry-After, discarding private headers and errors', async () => {
  const url = await mock((_request, response) => response.writeHead(429, { 'retry-after': '17', 'x-private': secret }).end(secret));
  const error = await httpCompletion(model(url), { messages: [{ role: 'user', content: 'hello' }] }).catch(e => e);
  expect(error).toMatchObject({ status: 429, retryAfterSec: 17 });
  expect(JSON.stringify(error) + error.message).not.toContain(secret);
  expect(Object.hasOwn(error, 'headers')).toBe(false);
  expect(Object.hasOwn(error, 'body')).toBe(false);
});

it.each(['code', 'type', 'rate', 'oversized'])('classifies a blind HTTP 429 without exposing its body (%s)', async field => {
  const quota = field === 'code' || field === 'type';
  const error = field === 'oversized' ? { code: 'insufficient_quota', message: secret.repeat(2000) } :
    { [field]: 'insufficient_quota', message: secret };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ error }, { status: 429 }));
  const wait = vi.fn(async () => {});
  const run = modelRunner(() => model('https://example.invalid'));
  const failure = await withBackoffPolicy({ wait }, () => run({ ...input(), blind: true })).catch(e => e);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toMatch(quota ? /quota exhausted/i : /HTTP 429.*retries exhausted/i);
  expect(JSON.stringify(failure) + failure.message).not.toContain(secret);
  expect(fetch).toHaveBeenCalledTimes(quota ? 1 : 4);
  expect(wait).toHaveBeenCalledTimes(quota ? 0 : 3);
});

it('distinguishes the blind HTTP deadline from caller cancellation', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    const signal = init!.signal!;
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    throw new Error('Request interrupted.');
  });
  const run = modelRunner(() => model('https://example.invalid'));
  await expect(run({ ...input(), blind: true, timeoutSec: 0.01 })).rejects.toMatchObject({ name: 'TimeoutError' });
  const controller = new AbortController();
  const pending = run({ ...input(), blind: true, abortSignal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
});

it('keeps the numeric status when the provider error stream cannot be cancelled', async () => {
  const body = new ReadableStream({ cancel() { throw new Error(secret); } });
  const response = new Response(body, { status: 429, headers: { 'retry-after': '19' } });
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response);
  try {
    const error = await httpCompletion(model('https://example.invalid'), {
      messages: [{ role: 'user', content: 'hello' }],
    }).catch(e => e);
    expect(error).toMatchObject({ status: 429, retryAfterSec: 19 });
    expect(JSON.stringify(error) + error.message).not.toContain(secret);
    expect(body.locked).toBe(false);
  } finally { fetch.mockRestore(); }
});

describe('local CLI check provider', () => {
  it('rejects other routes, methods, credentials and malformed requests without reaching the handler', async () => {
    const answer = vi.fn((res: http.ServerResponse) => res.end('accepted'));
    const provider = loopbackFixture('/fixture', answer, secret);
    const origin = await provider.listen();
    const url = origin + '/fixture';
    const valid = { method: 'POST', headers: { authorization: 'Bearer ' + secret }, body: '{}' };
    try {
      expect(new URL(origin).hostname).toBe('127.0.0.1');
      expect((await fetch(url + '/extra', valid)).status).toBe(403);
      expect((await fetch(url, { headers: valid.headers })).status).toBe(403);
      expect((await fetch(url, { ...valid, headers: {} })).status).toBe(403);
      for (const body of ['{"unfinished"', '[]', 'null']) {
        const rejected = await fetch(url, { ...valid, body });
        expect(rejected.status).toBe(400);
        expect(await rejected.text()).toBe('');
      }
      expect(answer).not.toHaveBeenCalled();
      expect(await (await fetch(url, valid)).text()).toBe('accepted');
      expect(answer).toHaveBeenCalledTimes(1);
    } finally {
      provider.close();
    }
    await expect(fetch(url, valid)).rejects.toThrow();
  });

  it('serves complete, ordered tool and assistant events with each check\'s token counts', async () => {
    let calls = 0;
    const provider = loopbackFixture('/responses', (res, input) => {
      if (input.tool) streamReply(res, ++calls, { cmd: 'echo 界' }, 100, 10);
      else streamReply(res, ++calls, { text: 'DONE' }, 20, 5);
    });
    try {
      const origin = await provider.listen();
      expect((await fetch(origin + '/reject', { method: 'POST' })).status).toBe(404);
      for (const tool of [true, false]) {
        const reply = await fetch(origin + '/responses', { method: 'POST', body: JSON.stringify({ tool }) });
        expect(reply.headers.get('content-type')).toBe('text/event-stream');
        const events = (await reply.text()).trim().split('\n\n').map((record, index) => {
          const [event, data] = record.split('\n');
          const payload = JSON.parse(data.slice('data: '.length));
          expect(event).toBe('event: ' + payload.type);
          expect(payload.sequence_number).toBe(index + 1);
          return payload;
        });
        expect(events.map(e => e.type)).toEqual(['response.created', 'response.output_item.added',
          'response.output_item.done', 'response.completed']);
        const id = tool ? 'resp_1' : 'resp_2';
        expect(events[0].response).toEqual({ id, status: 'in_progress' });
        expect(events[1].item).toMatchObject({ status: 'in_progress', ...(tool ? { arguments: '' } : { content: [] }) });
        const item = events[2].item;
        expect(item).toEqual(tool
          ? { type: 'function_call', name: 'exec_command', id: 'fc_1', call_id: 'call_1',
              arguments: '{"cmd":"echo 界"}', status: 'completed' }
          : { type: 'message', id: 'msg_2', role: 'assistant', phase: 'final_answer', status: 'completed',
              content: [{ type: 'output_text', text: 'DONE', annotations: [] }] });
        expect(events[3].response).toEqual({ id, status: 'completed', output: [item], usage: {
          input_tokens: tool ? 100 : 20, output_tokens: tool ? 10 : 5, total_tokens: tool ? 110 : 25,
          input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
        } });
      }
    } finally {
      provider.close();
    }
  });
});

it('keeps parallel calls and adjacent assistant text in one Chat turn', async () => {
  let received;
  const endpoint = await mock((_, res, data) => {
    received = data.messages;
    res.end(JSON.stringify({ choices: [{ message: { content: 'Done.' } }] }));
  });
  const entry = model(endpoint, { bridge: true });
  const bridge = await startModelBridge(entry);
  const call = (call_id: string) => ({ type: 'function_call', name: 'read', call_id, arguments: '{}' });
  const reply = (call_id: string) => ({ type: 'function_call_output', call_id, output: call_id });
  const tool = (id: string) => ({ id, type: 'function', function: { name: 'read', arguments: '{}' } });
  try {
    const response = await fetch(bridge.base + '/responses', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: entry.id, input: [...messages, { role: 'assistant', content: 'Reading' },
        call('a'), { type: 'reasoning' }, call('b'), reply('a'), reply('b'), call('c'),
        { role: 'assistant', content: [{ type: 'output_text', text: 'Again' }] }, reply('c')] }) });
    expect(await response.text()).toContain('response.completed');
    expect(received).toEqual([...messages, { role: 'assistant', content: 'Reading', tool_calls: [tool('a'), tool('b')] },
      { role: 'tool', tool_call_id: 'a', content: 'a' }, { role: 'tool', tool_call_id: 'b', content: 'b' },
      { role: 'assistant', content: 'Again', tool_calls: [tool('c')] }, { role: 'tool', tool_call_id: 'c', content: 'c' }]);
  } finally { bridge.close(); }
});

it('uses only the current bridge request to set HTTP failure status', async () => {
  const endpoint = await mock((_, res) => res.writeHead(429).end());
  const entry = model(endpoint, { bridge: true });
  const bridge = await startModelBridge(entry);
  try {
    const send = (id: string) => fetch(bridge.base + '/responses', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: id, input: 'Hello' }) });
    expect((await send(entry.id)).status).toBe(429);
    expect((await send('invalid')).status).toBe(502);
    expect(bridge.failure).toBeUndefined();
  } finally { bridge.close(); }
});
it('exposes incomplete HTTP finish reasons instead of completing partial text', async () => {
  for (const finish_reason of ['length', 'content_filter']) {
    const endpoint = await mock((_, res) => res.end(JSON.stringify({ choices: [{ finish_reason, message: { content: 'Partial' } }] })));
    await expect(httpCompletion(model(endpoint), { messages })).rejects.toThrow(finish_reason);
  }
});

it('retries ephemeral decisions without resuming a discarded session', async () => {
  for (const ephemeral of [true, false]) {
    const sessions: TurnOptions['resumeThreadId'][] = [];
    await withBackoffPolicy({ wait: async () => {} }, () => retryTurn(async opts => {
      sessions.push(opts.resumeThreadId);
      return result(sessions.length === 1 ? '' : 'Done', 'session-1');
    }, { ...input(), ephemeral }));
    expect.soft(sessions).toEqual([undefined, ephemeral ? undefined : 'session-1']);
  }
});

it.each(['length', 'content_filter'])('stops bridged exec retries on terminal finish %s', async finish_reason => {
  let requests = 0;
  const entry = model(await mock((_, res) => {
    requests++;
    res.end(JSON.stringify({ choices: [{ finish_reason, message: { content: 'Partial' } }] }));
  }), { bridge: true });
  const statuses: number[] = [];
  const run = modelRunner(() => entry, async opts => {
    const response = await fetch(opts.provider!.base + '/responses', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: entry.id, input: 'Hello' }) });
    statuses.push(response.status);
    await response.text();
    return { ...result(''), ok: false, errors: ['HTTP ' + response.status] };
  });
  await expect(withBackoffPolicy({ wait: async () => {} }, () => retryTurn(run, input()))).rejects.toThrow(finish_reason);
  expect(requests).toBe(1);
  expect(statuses[0]).toBeGreaterThanOrEqual(400);
  expect(statuses[0]).toBeLessThan(500);
});

it('rejects oversized serialized models before creating or replacing a definition', () => {
  const store = new ModelStore(root);
  const values = Array.from({ length: 64 }, (_, n) => 'a'.repeat(228) + n);
  const properties = Object.fromEntries(Array.from({ length: 18 }, (_, n) => ['choice' + n,
    { type: 'string', default: values[0], enum: values }]));
  const large = ModelSchema.parse({ ...definition(), paramsSchema: { type: 'object', properties } });
  expect(Buffer.byteLength(JSON.stringify(large, null, 2))).toBeGreaterThan(262144);
  expect.soft(() => store.create(large)).toThrow(/size|large|bytes/i);
  const other = store.create({ ...definition(), id: 'keep-model' });
  expect.soft(() => store.update(other.id, { ...large, id: other.id })).toThrow(/size|large|bytes/i);
  expect(store.resolve(other.id)).toEqual(other);
});

it.each(['length', 'content_filter', 'cancel', 'retry', 'throw', 'multiple'])('accounts for rejected bridge receipts once on %s', async mode => {
  let requests = 0;
  const entry = model(await mock((_, res) => {
    const accepted = ++requests === 2 && mode !== 'multiple';
    res.end(JSON.stringify({ choices: [{ finish_reason: accepted ? 'stop' : mode === 'content_filter' ? mode : 'length',
      message: { content: 'Answer' } }], usage: accepted ? { prompt_tokens: 4200, completion_tokens: 600 }
      : { prompt_tokens: 123, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 23 } } }));
  }), { bridge: true });
  const controller = new AbortController();
  const run = modelRunner(() => entry, async opts => {
    const send = async () => {
      const response = await fetch(opts.provider!.base + '/responses', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: entry.id, input: 'Hello' }) });
      await response.text();
      return response.status;
    };
    expect(await send()).toBe(422);
    if (mode === 'multiple') expect(await send()).toBe(422);
    if (mode === 'throw') throw new Error('Runner stopped');
    if (mode === 'cancel') controller.abort();
    if (mode === 'retry') {
      expect(await send()).toBe(200);
      return result('Answer');
    }
    return { ...result('', 'thread', 0), ok: false, cancelled: controller.signal.aborted };
  });
  const charges: number[] = [];
  const pending = retryTurn(run, { ...input(), abortSignal: controller.signal,
    onInterruptedUsage: usage => { charges.push(usage.totalTokens); } },
    partial => { charges.push(partial.usage.totalTokens); });
  if (mode === 'retry') {
    expect((await pending).usage).toMatchObject({ totalTokens: 4930, cachedInputTokens: 1223 });
    expect(charges).toEqual([]);
  } else {
    await expect(pending).rejects.toThrow(mode === 'throw' ? 'Runner stopped' : mode === 'cancel' ? /abort/i : mode === 'multiple' ? 'length' : mode);
    expect(charges).toEqual([mode === 'multiple' ? 260 : 130]);
  }
});

it.each(['length', 'stop'])('persists bridge usage against the arm budget before a retry on %s', async reason => {
  makeTrack(root);
  let requests = 0;
  const endpoint = await mock((_, res) => {
    requests++;
    res.end(JSON.stringify({ choices: [{ finish_reason: requests === 1 ? reason : 'length', message: { content: 'Partial' } }],
      usage: { prompt_tokens: 1490, completion_tokens: 10 } }));
  });
  const entry = new ModelStore(root).create({ ...definition(endpoint), bridge: true });
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    const response = await fetch(opts.provider!.base + '/responses', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: entry.id, input: 'Hello' }) });
    await response.text();
    return { ...result('', 'thread', 0), ok: false };
  } });
  const { runId } = studio.createRun({ ...runInput, model: entry.id, maxTotalTokens: 1000, autoGrade: false });
  await studio.executeRun(runId);
  expect(requests).toBe(1);
  expect(studio.store.loadState(runId)!.arms['agent-default']).toMatchObject({
    exitReason: 'budget_exceeded', onboarding: { usage: { totalTokens: 1500 } },
  });
});

it('keeps the latest rejection when an older HTTP request finishes last', async () => {
  let older: http.ServerResponse | undefined;
  const endpoint = await mock((_, res) => {
    if (!older) { older = res; return; }
    res.end(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: 'Partial' } }],
      usage: { prompt_tokens: 123, completion_tokens: 7 } }));
  });
  const entry = model(endpoint, { bridge: true });
  const bridge = await startModelBridge(entry);
  const send = () => fetch(bridge.base + '/responses', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: entry.id, input: 'Hello' }) });
  try {
    const first = send();
    await vi.waitFor(() => expect(older).toBeDefined());
    expect((await send()).status).toBe(422);
    older!.writeHead(429).end();
    expect((await first).status).toBe(429);
    expect(bridge.rejectedUsage.totalTokens).toBe(130);
    expect(bridge.failure?.finishReason).toBe('length');
  } finally { bridge.close(); }
});

it('checks echoed HTTP credentials as sent after trimming header whitespace', async () => {
  vi.stubEnv('D2B_FIXTURE_API_KEY', '  ' + secret + '  ');
  let sent: string | undefined;
  const endpoint = await mock((req, res) => {
    sent = req.headers.authorization;
    res.end(JSON.stringify({ choices: [{ message: { content: sent?.split(' ').at(-1) } }] }));
  });
  await expect.soft(httpCompletion(model(endpoint), { messages })).rejects.toThrow(/HTTP model request failed/);
  expect(sent).toBe('Bearer ' + secret);
  expect(redactSecrets(secret)).not.toContain(secret);
});

it('rejects percent-encoded credentials in both model metadata and parameters', () => {
  const value = secret + '/data+more=';
  vi.stubEnv('D2B_FIXTURE_API_KEY', value);
  const entry = model(definition().endpoint, { paramsSchema: {
    type: 'object', properties: { style: { type: 'string', default: 'short' } },
  } });
  expect(parameterValues(entry, { style: 'normal' })).toEqual({ style: 'normal' });
  const encoded = encodeURIComponent(value);
  for (const form of [encoded, encoded.toLowerCase()]) {
    expect.soft(ModelSchema.safeParse({ ...entry, displayName: 'chat ' + form }).success).toBe(false);
    expect.soft(() => parameterValues(entry, { style: form })).toThrow(/credentials/);
  }
});

it('discovers long slugs and subsequent CLI models despite invalid neighboring entries', () => {
  vi.stubEnv('PATH', root);
  const long = 'a'.repeat(101);
  const models = ['before', long, '../invalid', 'after'].map(slug => ({ slug, visibility: 'list' }));
  const cli = path.join(root, 'codex');
  write(cli, "#!/bin/sh\necho '" + JSON.stringify({ models }) + "'\n");
  fs.chmodSync(cli, 0o700);
  for (let n = 0; n < 2; n++) {
    const { records } = discoverCliModels();
    expect(records.map(r => r.id)).toEqual(['before', long, 'after']);
    expect(records[1].displayName.length).toBeLessThanOrEqual(100);
  }
});

it.each(['duplicate', 'syntax'])('rejects invalid tool calls before SSE and accounts for usage: %s', async issue => {
  const call = (id: string, args = '{}') => ({ id, type: 'function', function: { name: 'read', arguments: args } });
  const tool_calls = issue === 'duplicate' ? [call('c1'), call('c1')] : [call('c1', '{')];
  const entry = model(await mock((_, res) => res.end(JSON.stringify({
    choices: [{ message: { content: null, tool_calls } }], usage: { prompt_tokens: 19, completion_tokens: 4 },
  }))), { bridge: true });
  const bridge = await startModelBridge(entry);
  try {
    const response = await fetch(bridge.base + '/responses', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: entry.id, input: 'Read' }) });
    expect.soft(response.status).toBe(502);
    expect.soft(await response.text()).not.toContain('response.output_item');
    expect(bridge.rejectedUsage.totalTokens).toBe(23);
  } finally { bridge.close(); }
});

it('rejects credential parameter names but round-trips plural token counts', () => {
  const spec = (key: string) => ({ ...definition(), paramsSchema: { type: 'object',
    properties: { [key]: { type: 'integer', default: 120 } } } });
  for (const key of ['max_token', 'access_token', 'client_secret']) {
    expect.soft(ModelSchema.safeParse(spec(key)).success).toBe(false);
  }
  const store = new ModelStore(root);
  for (const key of ['max_tokens', 'max_output_tokens', 'max_completion_tokens']) {
    const item = store.create({ ...spec(key), id: key.replaceAll('_', '-') });
    expect(store.resolve(item.id).paramsSchema.properties[key].default).toBe(120);
  }
});

it('rejects compact definitions whose formatted snapshot would exceed the limit', () => {
  const values = Array.from({ length: 64 }, (_, n) => 'a'.repeat(214) + n);
  const properties = Object.fromEntries(Array.from({ length: 18 }, (_, n) => ['option' + n,
    { type: 'string', default: values[0], enum: values }]));
  const record = ModelSchema.parse({ ...definition(), paramsSchema: { type: 'object', properties } });
  const bytes = JSON.stringify(record);
  expect(Buffer.byteLength(bytes)).toBeLessThanOrEqual(262144);
  expect(Buffer.byteLength(JSON.stringify(record, null, 2))).toBeGreaterThan(262144);
  write(path.join(root, 'models/custom', record.id + '.json'), bytes);
  const store = new ModelStore(root);
  expect.soft(store.list().models.some(m => m.id === record.id)).toBe(false);
  expect(() => store.resolve(record.id)).toThrow();
});

it.each(['models', 'harnesses'])('recovers interrupted exclusive publication for %s', async kind => {
  const { HarnessStore } = await import('../src/core/harness-registry.js');
  const { harnessTemplate } = await import('../src/core/harness-contract.js');
  const models = new ModelStore(root), harnesses = new HarnessStore(root);
  const record = kind === 'models' ? models.create(definition()) : harnesses.register(harnessTemplate);
  const dir = path.join(root, kind, 'custom');
  const file = path.join(dir, record.id + '.json'), temp = path.join(dir, '.write-' + randomUUID());
  const get = () => kind === 'models' ? models.resolve(record.id) : harnesses.get(record.id);
  fs.linkSync(file, temp);
  expect(get()).toEqual(record);
  expect(fs.existsSync(temp)).toBe(false);
  fs.linkSync(file, temp);
  (kind === 'models' ? models : harnesses).delete(record.id);
  expect(fs.existsSync(file) || fs.existsSync(temp)).toBe(false);
});

it('rejects model IDs that would redact a pin or pricing entry', () => {
  for (const id of ['token', 'chat-token', 'sk-local']) {
    expect.soft(ModelSchema.safeParse({ ...definition(), id }).success, id).toBe(false);
  }
});

it('rejects redacted parameter keys without changing plural token parameters', () => {
  const spec = (...names: string[]) => ({ ...definition(), bridge: true, paramsSchema: { type: 'object',
    properties: Object.fromEntries(names.map(key => [key, { type: 'integer', default: 30 }])) } });
  for (const group of [['ghp_enabled'], ['ghp_a', 'ghp_b'], ['AKIA' + '0123456789ABCDEF']]) {
    expect.soft(ModelSchema.safeParse(spec(...group)).success).toBe(false);
  }
  makeTrack(root);
  const item = new ModelStore(root).create(spec('max_tokens', 'max_output_tokens'));
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun({ ...runInput, model: item.id });
  const saved = studio.store.loadState(run.runId)!;
  expect(saved.config.modelParams).toEqual({ max_tokens: 30, max_output_tokens: 30 });
  expect(runModel(studio.store.runDir(run.runId), saved, item.id)).toEqual(item);
});

it('rejects redacted integration, profile and track identifiers at registration', async () => {
  const { HarnessId, setId } = await import('../src/core/catalog-schema.js');
  const { ArmIdSchema } = await import('../src/core/types.js');
  const { ProfileIdSchema } = await import('../src/core/profiles.js');
  for (const key of [HarnessId, ArmIdSchema, ProfileIdSchema, setId]) {
    for (const id of ['sk-local', 'ghp_enabled', 'chat-token']) expect.soft(key.safeParse(id).success, id).toBe(false);
  }
  for (const id of ['codex-cli', 'claude-code', 'opencode']) expect(HarnessId.parse(id)).toBe(id);
  expect(ArmIdSchema.parse('agent-default')).toBe('agent-default');
  expect(setId.parse('mini-oracle-ts')).toBe('mini-oracle-ts');
});

it('reserves the HTTP prompt and derived reasoning effort fields', () => {
  for (const key of ['prompt', 'reasoning_effort']) {
    const properties = { [key]: { type: 'string', default: 'medium' } };
    expect.soft(ModelSchema.safeParse({ ...definition(), paramsSchema: { type: 'object', properties } }).success).toBe(false);
  }
});

it.each(['agent', 'profile', 'conflict'])('pins replay models by role when overriding the %s', async role => {
  const { replayTask } = await import('../src/engine/replay.js');
  const { RunStore } = await import('../src/core/store.js');
  makeTrack(root);
  const store = new ModelStore(root), profiles = new ProfileStore(root);
  const endpoint = await mock((_req, res) => {
    const content = JSON.stringify({ intent: 'completed', question: '' });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  const record = store.create({ ...definition(endpoint), bridge: true });
  const base = profiles.get('strict-po');
  const po = profiles.create({ ...base, id: 'local-po', router: { ...base.router, model: record.id },
    owner: { ...base.owner, model: record.id } });
  const fake = new ScriptedCodex(), studio = fake.studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, ...(role === 'agent' ? { profileId: po.id } :
    { model: record.id, modelParams: { samples: 3 } }) }).runId);
  expect(run.status, run.error ?? undefined).toBe('completed');
  const options = { arm: 'agent-default', task: 'task-01', ...(role === 'agent' ? { model: 'gpt-6-luna' } :
    { profile: role === 'profile' ? 'busy-founder' : po.id }) };
  if (role === 'profile') store.delete(record.id);
  else store.update(record.id, { ...record, endpoint: endpoint + '/changed' });
  write(path.join(root, '.codex/auth.json'), '{}\n');
  const pending = replayTask(studio, run.runId, options, { turnRunner: fake.run });
  if (role === 'conflict') {
    await expect(pending).rejects.toThrow(/conflict|different definitions/i);
    return;
  }
  const replay = await pending;
  expect(replay.valid, replay.error ?? undefined).toBe(true);
  const snapshots = new RunStore(path.join(root, 'debug-replays'));
  const child = snapshots.loadState(replay.replayId)!;
  expect(runModel(snapshots.runDir(replay.replayId), child, record.id)).toEqual(record);
  expect(child.modelPins![record.id]).toEqual(run.modelPins![record.id]);
  if (role === 'profile') {
    expect(child.config.modelParams).toEqual(run.config.modelParams);
    expect(child.config.reasoningEffort).toBe(run.config.reasoningEffort);
  }
}, 30000);

describe('stable registry identifiers', () => {
  it('rejects redacted versions, cohorts and rubric IDs', async () => {
    const { TrackVersionSchema } = await import('../src/core/catalog-schema.js');
    const { HandoffQaItemSchema, RunConfigSchema } = await import('../src/core/types.js');
    const { rememberSecret } = await import('../src/core/codex-home.js');
    const rubric = { question: 'Where?', semanticFacts: ['Here'], requireCitations: true };
    const known = 'reserved-rubric-example';
    rememberSecret(known);
    for (const id of ['sk-beta', 'ghp_demo', 'AKIA' + '0123456789ABCDEF', known]) {
      expect.soft(TrackVersionSchema.safeParse('1.0.0-rc.' + id).success).toBe(false);
      expect.soft(HandoffQaItemSchema.safeParse({ ...rubric, id }).success).toBe(false);
    }
    for (const cohortId of ['sk-alpha', 'ghp_demo', 'chat-token', 'constructor']) {
      expect.soft(RunConfigSchema.safeParse({ ...runInput, cohortId }).success).toBe(false);
    }
    expect(TrackVersionSchema.parse('1.0.0-rc.beta')).toBe('1.0.0-rc.beta');
    expect(RunConfigSchema.parse({ ...runInput, cohortId: 'group-1' }).cohortId).toBe('group-1');
    expect(HandoffQaItemSchema.parse({ ...rubric, id: 'qa-1' }).id).toBe('qa-1');
  });

  it.each(['constructor', 'prototype', 'chat-token'])('rejects ambiguous model keys in profiles and models: %s', id => {
    const po = new ProfileStore(root).get('strict-po');
    expect.soft(ModelSchema.safeParse({ ...definition(), id }).success).toBe(false);
    for (const role of ['router', 'owner'] as const) {
      expect.soft(ProfileSchema.safeParse({ ...po, [role]: { ...po[role], model: id } }).success).toBe(false);
    }
  });

  it('ignores inherited price entries', async () => {
    const { estimateCharges } = await import('../src/core/run-cost.js');
    const { parseTurnUsage } = await import('../src/core/types.js');
    makeTrack(root);
    const state = new ScriptedCodex().studio(root).createRun(runInput);
    state.pricing = {};
    expect(estimateCharges(state, [['constructor', parseTurnUsage({ input_tokens: 7 })]]))
      .toEqual({ estimatedUsd: null, partial: true });
  });

  it.each(['default', 'enum'])('rejects local studio paths in parameter %s on creation and update', kind => {
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'home'));
    const local = path.join(root, 'workspace');
    const registry = new ModelStore(local);
    const literal = path.join(local, 'example');
    const mode = { type: 'string', default: kind === 'default' ? literal : 'plain',
      ...(kind === 'enum' && { enum: ['plain', literal] }) };
    const record = { ...definition(), paramsSchema: { type: 'object', properties: { mode } } };
    expect.soft(() => registry.create({ ...record, id: 'new-model' })).toThrow();
    registry.create(definition());
    expect(() => registry.update(record.id, record)).toThrow();
  });

  it('rejects a known local credential before registering or persisting identities', async () => {
    const { rememberSecret } = await import('../src/core/codex-home.js');
    const { HarnessStore } = await import('../src/core/harness-registry.js');
    const { harnessTemplate } = await import('../src/core/harness-contract.js');
    const collision = 'private-catalog-example';
    rememberSecret(collision);
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root), profiles = new ProfileStore(root);
    expect.soft(() => profiles.create({ ...profiles.get('strict-po'), id: collision })).toThrow();
    expect.soft(() => new HarnessStore(root).register({ ...harnessTemplate, id: collision })).toThrow();
    expect.soft(() => studio.createRun({ ...runInput, cohortId: collision })).toThrow();
    expect(studio.store.listRuns()).toHaveLength(0);
  });
});

it('forwards mapped reasoning effort from Responses when the parameter schema omits it', async () => {
  const seen: unknown[] = [];
  const endpoint = await mock((_, res, body) => {
    seen.push(body.level);
    res.end(JSON.stringify({ choices: [{ message: { content: 'Done.' } }] }));
  });
  const entry = model(endpoint, { bridge: true, preProcess: { body: { messages: 'messages', tools: 'tools', reasoning_effort: 'level' } } });
  const bridge = await startModelBridge(entry);
  try {
    for (const effort of ['high', 'unknown']) {
      const res = await fetch(bridge.base + '/responses', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: entry.id, input: messages, reasoning: { effort } }) });
      expect(await res.text()).toContain('response.completed');
    }
    expect(seen).toEqual(['high', undefined]);
  } finally { bridge.close(); }
});

it('stable registry identifiers reject a generated run ID that would be masked on disk', async () => {
  const { rememberSecret } = await import('../src/core/codex-home.js');
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  rememberSecret(runInput.trackId + '-2033-05-06T01-02-03');
  vi.setSystemTime(new Date('2033-05-06T01:02:03Z'));
  try {
    expect.soft(() => studio.createRun(runInput)).toThrow(/identifier.*credential/i);
    expect(studio.store.runIds()).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it.each(['empty', 'throw', 'partial', 'cancel', 'mixed', 'complete'])('retains successful bridge receipts after %s CLI output', async mode => {
  const { parseTurnUsage } = await import('../src/core/types.js');
  let count = 0;
  const entry = model(await mock((_, res) => {
    const rejected = ++count === 2 && mode === 'mixed';
    res.end(JSON.stringify({ choices: [{ finish_reason: rejected ? 'length' : 'stop', message: { content: 'Output' } }],
      usage: { prompt_tokens: 1490, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 90 } } }));
  }), { bridge: true });
  const charges: number[] = [];
  const run = modelRunner(() => entry, async opts => {
    for (let i = 0; i < (['partial', 'mixed'].includes(mode) ? 2 : 1); i++) {
      const res = await fetch(opts.provider!.base + '/responses', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: entry.id, input: 'Hello' }) });
      expect(res.status).toBe(i && mode === 'mixed' ? 422 : 200);
      await res.text();
    }
    if (mode === 'throw') throw new Error('CLI exited');
    const usage = ['complete', 'partial'].includes(mode)
      ? parseTurnUsage({ input_tokens: 1490, cached_input_tokens: 90, output_tokens: 10 }) : result('', 'id', 0).usage;
    return { ...result('Output'), ok: mode === 'complete', cancelled: mode === 'cancel', usage };
  });
  const pending = run({ ...input(), onInterruptedUsage: u => { charges.push(u.totalTokens); } });
  if (mode === 'throw') {
    await expect(pending).rejects.toThrow('CLI exited');
    expect(charges).toEqual([1500]);
  } else {
    expect((await pending).usage).toMatchObject({ totalTokens: count * 1500, cachedInputTokens: count * 90 });
    expect(charges).toEqual([]);
  }
});

it.each(['native', 'bridge'])('reports terminal usage once after Docker cleanup fails via %s', async route => {
  const entry = route === 'native' ? new ModelStore(root).resolve('gpt-6.3-astra') : model(await mock((_, res) => {
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 40, completion_tokens: 2 } }));
  }), { bridge: true });
  const charges: number[] = [];
  vi.spyOn(await import('../src/core/docker.js'), 'runDockerTurn').mockImplementation(async (opts, _, line) => {
    if (opts.provider) {
      const res = await fetch(opts.provider.base + '/responses', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: entry.id, input: 'Hello' }) });
      await res.text();
      expect(res.status).toBe(200);
    }
    const receipt = JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 40, output_tokens: 2 } });
    line(receipt);
    line(receipt);
    throw Error('cleanup failed');
  });
  await expect(modelRunner(() => entry)({ ...input(), model: entry.id, codexHome: path.join(root, 'isolated'),
    docker: { studioRoot: root, armDir: root },
    onInterruptedUsage: u => charges.push(u.totalTokens) })).rejects.toThrow('cleanup failed');
  expect(charges).toEqual([42]);
});

it.each(['"model_provider"', "'model_provider'", 'model_provider'])('isolates dotted provider headers for %s', async key => {
  const { extractActiveProviderBlock, createIsolatedCodexHome, codexProcessEnv, providerEnvironment } =
    await import('../src/core/codex-home.js');
  const { dockerAccess } = await import('../src/core/docker-provider.js');
  const source = path.join(root, '.codex'), targetDir = path.join(root, 'isolated');
  const header = 'env_http_headers."Authorization" = "D2B_FIXTURE_API_KEY"';
  const config = [key + ' = "local"', '[model_providers.local]', 'base_url = "http://127.0.0.1:9999"', header].join('\n');
  write(path.join(source, 'config.toml'), config);
  expect.soft(providerEnvironment(extractActiveProviderBlock(config).providerBlock).authenticated).toBe(true);
  expect.soft(providerEnvironment('http_headers.Authorization = "Bearer synthetic"').authenticated).toBe(true);
  createIsolatedCodexHome({ targetDir, model: 'demo' });
  expect.soft(codexProcessEnv(targetDir).D2B_FIXTURE_API_KEY).toBe(secret);
  expect(dockerAccess(targetDir)).toBe(true);
});

it('rejects truncation on the mapped choice after reporting its usage', async () => {
  const endpoint = await mock((_, res) => res.end(JSON.stringify({
    choices: [{ finish_reason: 'stop' }, { finish_reason: 'length', message: { content: 'partial' } }],
    usage: { prompt_tokens: 50, completion_tokens: 7 },
  })));
  const usage = vi.fn();
  const entry = model(endpoint, { postProcess: { content: 'choices.1.message.content', toolCalls: 'choices.1.message.tool_calls' } });
  await expect(httpCompletion(entry, { messages, onUsage: usage })).rejects.toMatchObject({ finishReason: 'length' });
  expect(usage).toHaveBeenCalledExactlyOnceWith({ input_tokens: 50, output_tokens: 7, cached_input_tokens: 0 });
});

it('rejects mixed choice indices during registration', () => {
  expect(ModelSchema.safeParse({ ...definition(), postProcess: { content: 'choices.1.message.content',
    toolCalls: 'choices.0.message.tool_calls' } }).success).toBe(false);
});

it('keeps the custom record manageable after CLI discovery recovers', () => {
  vi.stubEnv('PATH', root);
  const store = new ModelStore(root);
  store.create(definition());
  const cli = path.join(root, 'codex');
  write(cli, '#!/bin/sh\necho \'{"models":[{"slug":"local-chat","visibility":"list"}]}\'\n');
  fs.chmodSync(cli, 0o700);
  expect(discoverCliModels().records.map(m => m.id)).toContain('local-chat');
  expect.soft(store.list().models[0]).toMatchObject({ origin: 'custom', detected: true });
  store.update('local-chat', { ...definition(), displayName: 'Local edit' });
  expect(store.resolve('local-chat').displayName).toBe('Local edit');
  store.delete('local-chat');
  expect(store.resolve('local-chat').runner).toBe('codex-cli');
});

it('keeps the agent effort out of an unlevelled judge home and proof', async () => {
  makeTrack(root);
  const judge = new ModelStore(root).create({ id: 'simple-judge', displayName: 'Judge', runner: 'codex-cli',
    paramsSchema: { type: 'object', properties: {} } });
  const fake = new ScriptedCodex();
  const seen: string[] = [];
  const studio = new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    if (opts.model === judge.id) {
      seen.push(fs.readFileSync(path.join(opts.codexHome, 'config.toml'), 'utf8'));
      return result(JSON.stringify({ scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
        missedFacts: [], forbiddenHits: [], rationale: 'Verified.' }] }));
    }
    if (opts.outputSchemaPath?.endsWith('answer.schema.json')) return result(JSON.stringify({
      answers: [{ id: 'source', answer: 'A ready flag.', citations: ['ledger.mjs:1'] }],
    }));
    return fake.run(opts);
  } });
  const state = studio.createRun({ ...runInput, judgeModel: judge.id, handoffQaEnabled: true, autoGrade: false });
  await studio.executeRun(state.runId);
  const report = await studio.grade(state.runId);
  expect(seen).toHaveLength(1);
  expect.soft(seen[0]).not.toContain('model_reasoning_effort');
  expect(report.provenance.handoffJudge).toEqual({ model: judge.id, reasoningEffort: 'default' });
});

it('publishes each cumulative HTTP bridge receipt before the harness returns', async () => {
  const entry = model(await mock((_, res) => {
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'Answer' } }],
      usage: { prompt_tokens: 123, completion_tokens: 7 } }));
  }), { bridge: true });
  const seen: number[] = [];
  const run = modelRunner(() => entry, async opts => {
    for (let i = 1; i <= 2; i++) {
      const response = await fetch(opts.provider!.base + '/responses', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: entry.id, input: 'Hello' }) });
      await response.text();
      expect(seen.at(-1)).toBe(i * 130);
    }
    return result('Answer', 'thread', 0);
  });
  const turn = await run({ ...input(), onUsageProgress: tokens => seen.push(tokens) });
  expect(seen).toEqual([130, 260]);
  expect(turn.usage.totalTokens).toBe(260);
});

it('retries ephemeral read-only inspections without replaying edits', async () => {
  const inspection = { ...result(''), threadId: null, ok: false, status: 503,
    commands: [{ command: 'git log -1', exitCode: 0, status: 'completed' as const }] };
  const opts = { ...input(), sandbox: 'read-only' as const, ephemeral: true };
  const charge = vi.fn();
  const run = vi.fn();
  const retry = () => withBackoffPolicy({ wait: async () => {} }, () => retryTurn(run, opts, charge));
  run.mockResolvedValueOnce({ ...inspection, fileChanges: [{ path: 'edited', kind: 'update' }] });
  await expect(retry()).rejects.toThrow(/without a resumable session/);
  expect(run).toHaveBeenCalledTimes(1);
  run.mockReset().mockResolvedValueOnce(inspection).mockResolvedValue(result('Answer'));
  charge.mockClear();
  await expect(retry()).resolves.toMatchObject({ finalMessage: 'Answer' });
  expect(charge).toHaveBeenCalledExactlyOnceWith(inspection);
  expect(run).toHaveBeenCalledTimes(2);
});

it('rejects line breaks and control bytes in HTTP credentials during readiness', async () => {
  const { validModelCredential } = await import('../src/core/models.js');
  for (const key of ['bad\nkey', 'bad\rkey', 'bad\x01key', 'bad\n']) {
    vi.stubEnv('D2B_FIXTURE_API_KEY', key);
    expect.soft(validModelCredential('D2B_FIXTURE_API_KEY', 'http-adapter')).toBeUndefined();
  }
});

it('preserves workflow and model dictionary entries named like headers', async () => {
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const run = studio.createRun(runInput);
  const state = studio.store.loadState(run.runId)!;
  const id = 'x-tokenizer';
  const arm = state.arms['agent-default'];
  state.config.arms = [id];
  state.arms = { [id]: { ...arm, armId: id } };
  state.modelPins['x-session-manager'] = 'a'.repeat(64);
  studio.store.saveState(state);
  const saved = studio.store.loadState(run.runId);
  expect(saved?.arms[id].armId).toBe(id);
  expect(saved?.modelPins).toEqual(state.modelPins);
  const { redactValue } = await import('../src/core/codex-home.js');
  expect(redactValue({ headers: { [id]: 'sensitive' } }).headers[id]).toBe('[REDACTED]');
});

it('checks model pins against original bytes before decoding', async () => {
  const { saveModels } = await import('../src/core/models.js');
  const item = model(definition().endpoint, { displayName: 'Example \uFFFD' });
  const dir = path.join(root, 'snapshot');
  const modelPins = saveModels(dir, [item]);
  const state = { modelPins } as Parameters<typeof runModel>[1];
  expect(runModel(dir, state, item.id)).toEqual(item);
  const file = path.join(dir, 'models', item.id + '.json');
  const bytes = fs.readFileSync(file);
  const pos = bytes.indexOf('\uFFFD');
  expect(pos).toBeGreaterThan(0);
  fs.writeFileSync(file, Buffer.concat([bytes.subarray(0, pos), Buffer.of(255), bytes.subarray(pos + 3)]));
  expect(() => runModel(dir, state, item.id)).toThrow();
  const { hashBuffer } = await import('../src/core/hash.js');
  state.modelPins[item.id] = hashBuffer(fs.readFileSync(file));
  expect(() => runModel(dir, state, item.id)).toThrow();
});

it('updates and deletes percent-encoded custom model IDs via HTTP (S5 P2-8)', async () => {
  const { createStudioServer } = await import('../src/server/index.js');
  const { server } = createStudioServer(root, { detached: false });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const id = 'local:7b';
  const encoded = encodeURIComponent(id);
  const record = {
    id,
    displayName: 'Local 7B',
    runner: 'codex-cli',
    paramsSchema: { type: 'object', properties: {}, additionalProperties: false },
  };
  try {
    const created = await fetch(`${base}/api/models`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(record),
    });
    expect(created.status).toBe(201);

    const updated = await fetch(`${base}/api/models/${encoded}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...record, displayName: 'Local 7B Updated' }),
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual({ model: { id, displayName: 'Local 7B Updated' } });

    const bad = await fetch(`${base}/api/models/%E0%A4%A`, {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(bad.status).toBe(400);

    const removed = await fetch(`${base}/api/models/${encoded}`, {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(removed.status).toBe(200);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('detects URLSearchParams form-encoded credentials including plus-encoded spaces in containsCredential', async () => {
  const { containsCredential } = await import('../src/core/models.js');
  expect(containsCredential('{"url":"https://api.invalid?key=my+space+secret"}', 'my space secret')).toBe(true);
  expect(containsCredential('{"url":"https://api.invalid?key=tok%21en%281%29%7e"}', 'tok!en(1)~')).toBe(true);
  expect(containsCredential('{"url":"https://api.invalid?key=unrelated"}', 'my space secret')).toBe(false);
});
