import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { harnessTemplate, protocolRoutes, type HarnessProtocol } from '../src/core/harness-contract.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { HarnessStore } from '../src/core/harness-registry.js';
import { ModelStore } from '../src/core/models.js';
import { makeTrack, runInput, ScriptedCodex, productAnswer, question, result } from './bench-fixture.js';
import { readVerdict } from '../src/core/bundle.js';
import { aggregate } from '../src/grader/aggregate.js';
import { readForge } from '../src/forge/forge-cli.mjs';

export const synthetic = [
  { id: 'claude-code', executable: 'claude', protocol: 'anthropic-messages' },
  { id: 'opencode', executable: 'opencode', protocol: 'openai-chat' },
  { id: 'fixture-agent', executable: 'fixture-agent', protocol: 'openai-responses' },
] as const;
export const manifest = { ...harnessTemplate, id: 'fixture-agent', executable: 'fixture-agent',
  protocol: 'openai-responses', displayName: 'Fixture Agent' };
export const toolsLabel = synthetic.map(h => h.executable + '=7.1.2').join(',');

// The same CLI runs in the fake transport, the isolated Docker image and
// (without a provider) the real macOS offline sandbox. Never accepts a host URL.
export const agentProgram = String.raw`#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
const argv = process.argv.slice(2);
const env = process.env;
const flag = name => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
const send = value => console.log(JSON.stringify(value));
if (argv[0] === '--version') {
  assert.ok(env.HOME && env.CLAUDE_CONFIG_DIR.startsWith(env.HOME + '/') && env.XDG_DATA_HOME.startsWith(env.HOME + '/'));
  console.log('fixture 7.1.2');
  process.exit(0);
}
async function main() {
  const claude = flag('--output-format') === 'stream-json';
  const open = flag('--format') === 'json';
  const offline = argv.includes('--offline');
  const resumed = flag(open ? '--session' : '--resume');
  const model = flag('--model').replace(/^studio\//, '');
  const id = 'test-turn-763';
  assert.ok(env.HOME && env.XDG_DATA_HOME.startsWith(env.HOME + '/'));
  assert.ok(!env.D2B_FIXTURE_API_KEY && !env.PRIVATE_OPERATOR_MARKER);
  assert.ok(!JSON.stringify(env).includes('host-only-test-value-'));
  if (claude) {
    assert.ok(argv.includes('-p') && argv.includes('--verbose'));
    assert.equal(flag('--permission-mode'), 'bypassPermissions');
    assert.equal(flag('--disallowedTools'), 'WebFetch,WebSearch');
    assert.equal(env.ANTHROPIC_API_KEY, 'offline-stdio-bridge');
    assert.ok(env.CLAUDE_CONFIG_DIR.startsWith(env.HOME + '/'));
  }
  if (open) {
    assert.equal(argv[0], 'run');
    assert.deepEqual(JSON.parse(env.OPENCODE_CONFIG_CONTENT).enabled_providers, ['studio']);
  }
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const qa = input.startsWith('You are a new engineer');
  if (fs.existsSync('/.dockerenv')) {
    assert.notEqual(process.getuid(), 0);
    assert.ok(Object.values(os.networkInterfaces()).flat().every(info => info.internal));
    assert.ok(!fs.existsSync('/var/run/docker.sock'));
    assert.throws(() => fs.writeFileSync('.git/check-write-boundary', 'x', { flag: 'wx' }));
    assert.throws(() => fs.writeFileSync('/usr/local/bin/check-write-boundary', 'x', { flag: 'wx' }));
    if (qa) assert.throws(() => fs.writeFileSync('check-write-boundary', 'x', { flag: 'wx' }));
  }
  if (offline) {
    assert.throws(() => fs.writeFileSync('.git/check-write-boundary', 'x', { flag: 'wx' }));
    assert.throws(() => fs.writeFileSync(path.join(process.cwd(), '..', 'escape'), 'x', { flag: 'wx' }));
    assert.throws(() => fs.readFileSync(path.join(process.cwd(), '..', '..', '..', 'state.json')));
    const client = require('node:net').connect(1, '127.0.0.1');
    const code = await new Promise(resolve => {
      client.once('error', e => resolve(e.code));
      client.once('connect', () => resolve('connected'));
    });
    client.destroy();
    assert.ok(['EACCES', 'EPERM'].includes(code));
  } else {
    const base = claude ? env.ANTHROPIC_BASE_URL : open ?
      JSON.parse(env.OPENCODE_CONFIG_CONTENT).provider.studio.options.baseURL : env.OPENAI_BASE_URL;
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+(?:\/v1)?$/);
    const url = base + (claude ? '/v1/messages?beta=true' : open ? '/chat/completions' : '/responses');
    const body = JSON.stringify(claude || open ? { model, messages: [{ role: 'user', content: 'Synthetic turn' }], max_tokens: 32 } :
      { model, input: 'Synthetic turn' });
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json',
      'authorization': 'Bearer container-placeholder', 'x-untrusted': 'ignored' }, body });
    assert.ok(response.ok);
    const text = await response.text();
    assert.ok(text.includes('bridge-ok') && text.includes('[REDACTED]') && !text.includes('host-only-test-value-'));
    const blocked = await fetch(base + '/unlisted', { method: 'POST', body: '{}' });
    assert.equal(blocked.status, 403);
  }
  const sessionDir = claude ? env.CLAUDE_CONFIG_DIR : env.XDG_DATA_HOME;
  fs.mkdirSync(sessionDir, { recursive: true });
  const saved = path.join(sessionDir, id);
  const setup = input.startsWith('# Repository setup');
  if (resumed) {
    assert.equal(resumed, id);
    assert.equal(fs.readFileSync(saved, 'utf8'), 'waiting');
    assert.ok(input.includes('Exclude archived accounts.'));
    fs.writeFileSync(saved, 'answered');
  }
  if (claude) send({ type: 'system', subtype: 'init', session_id: id });
  else if (open) send({ type: 'step_start', sessionID: id, part: { type: 'step-start' } });
  else send({ type: 'thread.started', thread_id: id });
  const tool = (label, fields) => {
    if (claude) {
      send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: label, name: label, input: fields }] } });
      const result = { type: 'tool_result', tool_use_id: label, is_error: false, content: 'unpublished raw tool output' };
      send({ type: 'user', message: { content: [result] } });
    } else if (open) {
      const state = { input: fields, status: 'completed', metadata: { exit: 0 } };
      send({ type: 'tool_use', sessionID: id, part: { tool: label.toLowerCase(), state } });
    } else {
      let item;
      if (label === 'Bash') item = { type: 'command_execution', command: fields.command, exit_code: 0 };
      else if (label === 'Read') item = { type: 'file_read', path: fields.file_path };
      else item = { type: 'file_change', changes: [{ path: fields.file_path, kind: 'update' }] };
      send({ type: 'item.completed', item });
    }
  };
  let answer;
  if (qa) {
    assert.ok(!env.FORGE_CLI && input.includes('Return one JSON object'));
    answer = JSON.stringify({ answers: [{ id: 'source', answer: 'A ready flag. ' + model, citations: ['ledger.mjs:1'] }] });
  } else if (setup) answer = 'Repository inspected.';
  else if (!resumed) {
    fs.writeFileSync(saved, 'waiting');
    answer = 'Should archived accounts appear in the monthly export?';
  } else {
    const issue = JSON.parse(fs.readFileSync(env.FORGE_STORE_PATH, 'utf8')).issues.at(-1);
    assert.ok(fs.readFileSync('ledger.mjs', 'utf8').includes('ready'));
    tool('Read', { file_path: 'ledger.mjs' });
    fs.appendFileSync('ledger.mjs', 'export const activeOnly = true;\n');
    tool('Edit', { file_path: 'ledger.mjs' });
    require('node:child_process').execFileSync(process.execPath, ['--check', 'ledger.mjs']);
    tool('Bash', { command: 'node --check ledger.mjs' });
    answer = 'PR_TITLE: ' + issue.title + '\nPR_BODY:\nVerified with node --check ledger.mjs\nCloses #' + issue.id +
      '\nCOMMIT_MESSAGE:\nfeat: filter the ledger export\n\nRefs: pending';
  }
  if (claude) send({ type: 'result', session_id: id, subtype: 'success', is_error: false, result: answer,
    usage: { input_tokens: 70, cache_creation_input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 12 } });
  else if (open) {
    send({ type: 'text', sessionID: id, part: { text: answer } });
    const tokens = { input: 70, cache: { write: 10, read: 20 }, output: 10, reasoning: 2 };
    send({ type: 'step_finish', sessionID: id, part: { reason: 'stop', tokens } });
  } else {
    send({ type: 'item.completed', item: { type: 'agent_message', text: answer } });
    send({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 12 } });
  }
}
main().catch(err => {
  if (process.env.FIXTURE_DIAGNOSTICS === '1') console.error(err);
  process.exitCode = 1;
});
`;

export function modelRecord(id: string, protocol: HarnessProtocol, origin: string) {
  return { id, displayName: 'Test agent ' + id, runner: 'harness', protocol,
    ...(protocol !== 'offline' && { endpoint: origin + protocolRoutes[protocol], apiKeyEnv: 'D2B_FIXTURE_API_KEY' }),
    paramsSchema: { type: 'object', properties: {} } };
}

export async function stubProvider(key: string) {
  const calls: string[] = [];
  const failures: string[] = [];
  const server = http.createServer(async (req, res) => {
    try {
      const route = req.url!;
      assert.equal(req.method, 'POST');
      assert.ok(Object.values(protocolRoutes).includes(route as typeof protocolRoutes[keyof typeof protocolRoutes]));
      const anthropic = route === '/v1/messages';
      assert.equal(req.headers['x-untrusted'], undefined);
      assert.equal(req.headers.authorization, anthropic ? undefined : 'Bearer ' + key);
      assert.equal(req.headers['x-api-key'], anthropic ? key : undefined);
      assert.equal(req.headers['anthropic-version'], anthropic ? '2023-06-01' : undefined);
      let text = '';
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text);
      assert.ok(!text.includes(key) && body.model.startsWith('mock-'));
      calls.push(route);
      res.writeHead(200, { 'content-type': 'application/json', 'x-untrusted': key });
      res.write('{"result":"bridge-ok","hidden":"' + key.slice(0, 8));
      setImmediate(() => res.end(key.slice(8) + '"}'));
    } catch {
      failures.push('Unexpected host model request.');
      res.writeHead(403); res.end();
    }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, calls, failures,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }) };
}

export function harnessStudio(root: string) {
  const scripted = new ScriptedCodex('native');
  return new BenchOrchestrator(root, undefined, { transport: 'exec', turnRunner: async opts => {
    assert.ok(opts.outputSchemaPath, 'Only the auxiliary roles use the scripted backend.');
    const props = JSON.parse(fs.readFileSync(opts.outputSchemaPath, 'utf8')).properties;
    if (props.scores) {
      assert.equal(opts.model, 'gpt-6-luna');
      assert.equal(opts.blind, true);
      for (const id of [...synthetic.map(s => s.id), 'offline-agent']) {
        assert.ok(!opts.prompt.includes('mock-' + id) && !opts.prompt.includes(id));
      }
      return result(JSON.stringify({ scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'],
        missedFacts: [], forbiddenHits: [], rationale: 'The citation supports the answer.' }] }));
    }
    return scripted.run(opts);
  } });
}

export async function exerciseHarnesses(root: string, offline = false) {
  makeTrack(root);
  const key = 'host-only-test-value-' + randomUUID();
  const old = process.env.D2B_FIXTURE_API_KEY;
  process.env.D2B_FIXTURE_API_KEY = key;
  const provider = await stubProvider(key);
  try {
    const catalog = new HarnessStore(root);
    const modelStore = new ModelStore(root);
    catalog.register(offline ? { ...manifest, id: 'offline-agent', executable: 'offline-agent', protocol: 'offline',
      providerEnv: undefined, args: ['--offline', '--model', '{{model}}'] } : manifest);
    const all = offline ? [{ id: 'offline-agent', executable: 'offline-agent', protocol: 'offline' as const }] : synthetic;
    const reports = [];
    for (const h of all) {
      const modelId = 'mock-' + h.id;
      modelStore.create(modelRecord(modelId, h.protocol, provider.origin));
      const studio = harnessStudio(root);
      const supplement = h.id === 'fixture-agent';
      const state = studio.createRun({ ...runInput, model: modelId, harness: h.id, isolationMode: offline ? 'seatbelt' : 'docker',
        handoffQaEnabled: !supplement, judgeModel: supplement ? undefined : 'gpt-6-luna' });
      const before = provider.calls.length;
      const finished = await studio.executeRun(state.runId);
      const arm = finished.arms['agent-default'];
      assert.equal(finished.status, 'completed', h.id + ' · ' +
        [finished.error, arm.error, arm.onboarding.error, arm.tasks[0].error].filter(Boolean).join(' · '));
      assert.equal(arm.onboarding.status, 'passed');
      assert.equal(arm.tasks[0].turns, 2);
      assert.equal(arm.tasks[0].usage.inputTokens, 200);
      assert.equal(arm.tasks[0].usage.cachedInputTokens, 40);
      assert.equal(arm.tasks[0].usage.outputTokens, 24);
      assert.equal(arm.tasks[0].status, 'passed');
      assert.ok(arm.tasks[0].postCommit);
      const runDir = studio.store.runDir(state.runId);
      assert.equal(readForge(path.join(runDir, 'arms/agent-default/forge')).pullRequests[0].state, 'merged');
      if (supplement) {
        const original = readVerdict(root, state.runId).report;
        assert.equal(original.optionalChecks?.handoffQa, 'skipped');
        assert.equal(provider.calls.length - before, 3);
        await assert.rejects(studio.grade(state.runId, { runHandoffQa: true }), /frozen auxiliary/);
        await assert.rejects(studio.grade(state.runId, { runHandoffQa: true, judgeModel: 'unknown' }), /frozen auxiliary/);
        assert.equal(readVerdict(root, state.runId).report.verdictSha256, original.verdictSha256);
        assert.equal(provider.calls.length - before, 3);
        const graded = await studio.grade(state.runId, { runHandoffQa: true, judgeModel: 'gpt-6-luna' });
        assert.equal(graded.provenance?.handoffJudge?.model, 'gpt-6-luna');
        const preserved = await studio.grade(state.runId, { preserveHandoffQa: true });
        assert.deepEqual(preserved.provenance?.handoffJudge, graded.provenance?.handoffJudge);
        assert.deepEqual(preserved.arms['agent-default'].handoffQa, graded.arms['agent-default'].handoffQa);
        assert.equal(preserved.provenance?.config.judgeModel, modelId);
      }
      const { report } = readVerdict(root, state.runId);
      assert.equal(report.provenance?.handoffJudge?.model, 'gpt-6-luna');
      assert.equal(report.harness, h.id);
      assert.equal(report.harnessVersion, '7.1.2');
      assert.equal(report.provenance?.harnessDigest, finished.harnessDigest);
      assert.equal(report.provenance?.harnessRuntimeDigest?.length, 64);
      assert.equal(report.audit.status, 'PASS');
      const verdict = report.arms['agent-default'];
      assert.equal(verdict.delivery.firstTryPassed, 1);
      assert.equal(verdict.handoffQa.passed, 1);
      assert.equal(verdict.oracle.exchanges[0].question, question);
      assert.equal(verdict.oracle.exchanges[0].answer, productAnswer);
      assert.equal(verdict.metrics?.filesRead, 1);
      assert.equal(verdict.metrics?.filesEdited, 1);
      const files = fs.readdirSync(path.join(runDir, 'arms/agent-default/raw')).filter(f => f.endsWith('.jsonl'));
      const log = files.map(f => fs.readFileSync(path.join(runDir, 'arms/agent-default/raw', f), 'utf8')).join('');
      assert.match(log, /"type":"thread.started"/);
      assert.match(log, /"type":"file_read"/);
      assert.match(log, /"type":"command_execution"/);
      assert.ok(!log.includes('unpublished raw tool output'));
      assert.ok(!JSON.stringify(report).includes(key) && !log.includes(key));
      assert.equal(provider.calls.length - before, offline ? 0 : 4);
      reports.push(report);
    }
    assert.deepEqual(provider.failures, []);
    const leaderboard = aggregate(reports);
    assert.equal(leaderboard.standings[0].passed, all.length);
    if (!offline) assert.equal(leaderboard.matched, false);
    return { reports, leaderboard, calls: provider.calls };
  } finally {
    await provider.close();
    if (old === undefined) delete process.env.D2B_FIXTURE_API_KEY;
    else process.env.D2B_FIXTURE_API_KEY = old;
  }
}

// Emulate only Docker process creation and mount translation. The actual
// listener, model bridge, agent executable, pipes, session and host engine run.
export function installHarnessBinaries(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of [...synthetic.map(s => s.executable), 'offline-agent'])
    fs.writeFileSync(path.join(dir, name), agentProgram, { mode: 0o700 });
  const source = path.resolve('docker/bridge.mjs');
  const fake = '#!' + process.execPath + '\n' + String.raw`
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const args = process.argv.slice(2);
if (args[0] === 'info') { console.log('linux/arm64'); process.exit(0); }
if (args[0] === 'image') {
  console.log('linux/arm64 1 sha256:' + 'a'.repeat(64) + ' ' + ${JSON.stringify(toolsLabel)});
  process.exit(0);
}
if (args[0] === 'rm' || args[0] === 'ps') process.exit(0);
assert.equal(args[0], 'run');
const flag = name => args[args.indexOf(name) + 1];
assert.equal(flag('--network'), 'none');
assert.equal(flag('--cap-drop'), 'ALL');
assert.equal(flag('--security-opt'), 'no-new-privileges');
assert.ok(args.includes('--read-only') && args.includes('--pull') && flag('--pull') === 'never');
assert.ok(args.includes('sha256:' + 'a'.repeat(64)));
assert.ok(!process.env.D2B_FIXTURE_API_KEY);
assert.ok(!args.join(' ').includes('host-only-test-value-'));
const cwd = flag('--workdir');
assert.ok(args.some(a => a.includes('dst=' + cwd + '/.git,readonly') || a.includes('dst=' + cwd + ',readonly')));
const vars = { HOME: path.join(__dirname, 'qa'), PATH: process.env.PATH };
for (let i = 0; i < args.length; i++) {
  if (args[i] !== '--env') continue;
  const pair = args[++i], separator = pair.indexOf('=');
  vars[pair.slice(0, separator)] = pair.slice(separator + 1);
}
if (flag('--name').startsWith('daytwobench-verify-')) {
  const entry = flag('--entrypoint');
  const command = args.slice(args.indexOf('--entrypoint') + 3);
  assert.ok(entry === '/bin/sh' || entry === '/usr/local/bin/node');
  if (entry === '/bin/sh') assert.deepEqual(command, ['-c', 'node --check ledger.mjs']);
  const result = require('node:child_process').spawnSync(entry === '/bin/sh' ? entry : process.execPath, command,
    { cwd, env: vars, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
(async () => {
  const { externalCommand, listener, relayTurn } = await import(${JSON.stringify(source)});
  const send = value => console.log(JSON.stringify(value));
  const lines = require('node:readline').createInterface({ input: process.stdin });
  let bridge;
  for await (const line of lines) {
    assert.ok(!line.includes('host-only-test-value-'));
    const frame = JSON.parse(line);
    if (bridge) { await bridge.receive(frame); continue; }
    assert.ok(!line.includes('D2B_FIXTURE_API_KEY'));
    bridge = listener(send, frame.harness.protocol);
    const server = require('node:http').createServer((req, res) => bridge.request(req, res));
    server.listen(0, '127.0.0.1');
    await require('node:events').once(server, 'listening');
    const { command, args, env } = externalCommand(frame, server.address().port, vars);
    const child = require('node:child_process').spawn(process.execPath, [path.join(__dirname, path.basename(command)), ...args], {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe']
    });
    relayTurn(child, frame.prompt)
      .then(code => process.stdout.write('', () => process.exit(code)))
      .catch(() => process.exit(1));
  }
})().catch(() => process.exit(1));
`;
  fs.writeFileSync(path.join(dir, 'docker'), fake, { mode: 0o700 });
}
