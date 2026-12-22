// Exercise the installed CLI against a loopback-only Chat Completions stub.
// No account, personal Codex home, external provider or real exam is used.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixtureHome, loopbackFixture } from './loopback-fixture.js';
import { sealIsolatedCodexHome } from '../src/core/codex-home.js';
import { ModelSchema } from '../src/core/models.js';
import { modelRunner } from '../src/core/model-runner.js';
import { initRepoFromSeed } from '../src/core/git.js';

const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-http-check-'));
const dir = (name: string) => path.join(base, name);
const key = randomUUID();
process.env.D2B_BRIDGE_FIXTURE_KEY = key;
let calls = 0, tools = false, resumed = false;
let outcome = 'startup';
const server = loopbackFixture('/fixture', (res, request, body) => {
  if (body.includes(key) || !Array.isArray(request.turns) || request.model !== 'd2b-fixture' || request.temperature !== 0.2) {
    res.writeHead(400).end(); return;
  }
  calls++;
  tools ||= Array.isArray(request.tools) && request.tools.some(item => item?.type === 'function');
  resumed ||= body.includes('FOLLOW_UP') && body.includes('FIRST_DONE');
  res.end(JSON.stringify({ result: { text: resumed ? 'RESUMED' : 'FIRST_DONE' }, usage: { prompt_tokens: 14, completion_tokens: 2 } }));
}, key);
try {
  const origin = await server.listen();
  const model = ModelSchema.parse({
    id: 'd2b-fixture', displayName: 'Loopback fixture', runner: 'http-adapter', bridge: true,
    endpoint: origin + '/fixture', apiKeyEnv: 'D2B_BRIDGE_FIXTURE_KEY',
    paramsSchema: { type: 'object', properties: { temperature: { type: 'number', default: 0.2 } } },
    preProcess: { body: { model: 'model', messages: 'turns', tools: 'tools', temperature: 'temperature' } },
    postProcess: { content: 'result.text' },
  });
  fs.mkdirSync(dir('seed')); fs.writeFileSync(dir('seed/file.txt'), 'Local fixture.\n');
  initRepoFromSeed(dir('seed'), dir('repo'));
  const options = { codexHome: dir('.codex-home'), cwd: dir('repo'), model: model.id,
    sandbox: 'read-only', timeoutSec: 10, reasoningEffort: 'low' } as const;
  fixtureHome(base, options.codexHome, origin + '/reject', model.id);
  const run = modelRunner(() => model);
  outcome = 'exec';
  const first = await run({ ...options, prompt: 'Return FIRST_DONE.' });
  if (!first.ok || first.finalMessage !== 'FIRST_DONE' || !first.threadId) throw new Error();
  outcome = 'resume';
  const second = await run({ ...options, prompt: 'FOLLOW_UP', resumeThreadId: first.threadId });
  if (!second.ok || !resumed || second.finalMessage !== 'RESUMED' || second.threadId !== first.threadId || !tools) throw new Error();
  outcome = 'passed';
} catch {
  process.exitCode = 1;
} finally {
  console.log(JSON.stringify({ outcome, localRequests: calls, tools, resumed }));
  delete process.env.D2B_BRIDGE_FIXTURE_KEY;
  server.close();
  sealIsolatedCodexHome(dir('.codex-home'));
  fs.rmSync(base, { recursive: true, force: true });
}
