import { DEFAULT_MODEL_ID } from '../src/core/types.js';
// Exercise the installed Codex CLI against a loopback-only Responses fixture.
// No personal provider, credentials, external network or benchmark is needed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixtureHome, loopbackFixture, streamReply } from './loopback-fixture.js';
import { sealIsolatedCodexHome } from '../src/core/codex-home.js';
import { bridgeConnection } from '../src/core/http-model.js';
import { runCodexTurn } from '../src/core/codex-runner.js';
import { initRepoFromSeed } from '../src/core/git.js';
import { ToolStore } from '../src/core/tools.js';
import { inspectRuntime, workflowEnvironment, WorkflowRuntimeSchema } from '../src/core/workflow-runtime.js';
import { provisionForge, withForge } from '../src/forge/runtime.js';

const studioRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-host-tools-'));
const runDir = path.join(studioRoot, 'runs', 'fixture');
const codexHome = path.join(runDir, '.codex-home');
const armDir = path.join(runDir, 'arms', 'test');
const repoDir = path.join(armDir, 'repo');
const bin = path.join(studioRoot, 'tool bin');
const data = path.join(studioRoot, 'tool data');
const route = randomUUID();
const model = DEFAULT_MODEL_ID;
let requests = 0;
let checks = 0;
let stage = 'start';
let failure = '';
let nativeFallback = false;
const command = [
  'set -eu',
  'test "${CHECKER_OFFLINE-}" = 1 || { echo BAD_SWITCH; exit 1; }',
  'test -n "${CHECKER_BIN-}" && test -n "${CHECKER_DATA-}" || { echo BAD_DIRECTORY; exit 2; }',
  'test "$(command -v verify-offline)" = "$CHECKER_BIN/verify-offline" || { echo BAD_PATH; exit 3; }',
  'verify-offline || { echo BAD_RESULT; exit 4; }',
  'if touch "$CHECKER_BIN/forbidden" 2>/dev/null; then echo BAD_WRITE; exit 5; fi',
  'if touch "$CHECKER_DATA/forbidden" 2>/dev/null; then echo BAD_WRITE; exit 6; fi',
  'if touch .git/forbidden 2>/dev/null; then echo BAD_GIT; exit 7; fi',
  'node "$FORGE_CLI" issue list >/dev/null || { echo BAD_FORGE; exit 8; }',
  'printf ok > checked.txt', 'echo "$CHECKER_BIN"', 'echo BOUNDARY_OK',
].join('\n');
const server = loopbackFixture('/' + route + '/responses', (res, request) => {
  requests++;
  const runCheck = requests % 2 === 1;
  if (!runCheck) {
    const items = Array.isArray(request.input) ? request.input : [];
    const last = items.findLast(item => item?.type === 'function_call_output');
    const text = JSON.stringify(last?.output ?? '');
    if (text.includes('BOUNDARY_OK')) checks++;
    else failure = text.match(/BAD_[A-Z]+/)?.[0] ?? 'no shell receipt';
  }
  streamReply(res, requests, runCheck ? { cmd: command } : { text: 'DONE' }, 20, 5);
});

try {
  const provider = bridgeConnection(await server.listen(), route);
  for (const dir of [bin, data]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(data, 'version'), 'ok');
  fs.writeFileSync(path.join(bin, 'verify-offline'),
    '#!/bin/sh\nset -eu\ntest "$(cat "$CHECKER_DATA/version")" = ok\ntest "$CHECKER_OFFLINE" = 1\n', { mode: 0o700 });
  const tools = new ToolStore(studioRoot);
  tools.set('checker', bin);
  tools.set('rules', data);
  const runtime = WorkflowRuntimeSchema.parse({
    env: { CHECKER_OFFLINE: '1' },
    tools: [{ id: 'checker', kind: 'bin-dir', prependPath: true, envVar: 'CHECKER_BIN' },
      { id: 'rules', kind: 'data-dir', envVar: 'CHECKER_DATA', requiredFiles: ['version'] }],
    readinessChecks: [{ id: 'version', tool: 'checker', command: 'verify-offline' }],
  });
  stage = 'offline probe';
  await inspectRuntime(studioRoot, runtime, 'seatbelt');
  const context = { studioRoot, runDir, armDir, repoDir };
  fs.mkdirSync(path.join(studioRoot, 'seed'));
  fs.writeFileSync(path.join(studioRoot, 'seed', 'start.txt'), 'fixture');
  initRepoFromSeed(path.join(studioRoot, 'seed'), repoDir);
  provisionForge(context);
  const settings = withForge(context, workflowEnvironment(studioRoot, runtime, 'seatbelt', repoDir, armDir));
  fixtureHome(studioRoot, codexHome, provider.base, model);
  const rawJsonlPath = path.join(runDir, 'events.jsonl');
  let resumeThreadId: string | undefined;
  for (const phase of ['exec', 'resume', 'app-server'] as const) {
    stage = phase;
    const prior = checks;
    const result = await runCodexTurn({
      codexHome, cwd: repoDir, model, prompt: 'Run the offline check.', reasoningEffort: 'low', sandbox: 'workspace-write',
      transport: phase === 'app-server' ? 'app-server' : 'exec', timeoutSec: 10, provider,
      resumeThreadId: phase === 'resume' ? resumeThreadId : undefined,
      rawJsonlPath, ...settings, onUserInput: async () => { throw new Error(); },
      onEvent: ev => { if ((ev as { type?: string }).type === 'transport.fallback') nativeFallback = true; },
    });
    if (!result.ok || !result.threadId || (phase === 'resume' && resumeThreadId !== result.threadId) ||
        result.finalMessage !== 'DONE' || checks !== prior + 1 || !fs.existsSync(path.join(repoDir, 'checked.txt'))) throw new Error();
    resumeThreadId = result.threadId;
    fs.unlinkSync(path.join(repoDir, 'checked.txt'));
    if ([bin, data, path.join(repoDir, '.git')].some(dir => fs.existsSync(path.join(dir, 'forbidden')))) throw new Error();
    const events = fs.readFileSync(rawJsonlPath, 'utf8');
    if (events.includes(bin) || events.includes(route)) throw new Error();
  }
  stage = 'passed';
} catch { process.exitCode = 1; }
finally {
  console.log(JSON.stringify({ stage, requests, checks, nativeFallback, failure }));
  server.close();
  sealIsolatedCodexHome(codexHome);
  fs.rmSync(studioRoot, { recursive: true, force: true });
}
