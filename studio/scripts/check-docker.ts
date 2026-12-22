import { DEFAULT_ARM_ID } from '../src/core/launch-contract.js';
import { DEFAULT_MODEL_ID } from '../src/core/types.js';
// Exercise the production container and CLI without a provider, credentials or external network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readField } from '../src/core/model-contract.js';
import { fixtureHome, loopbackFixture, streamReply } from './loopback-fixture.js';
import { sealIsolatedCodexHome } from '../src/core/codex-home.js';
import { runCodexTurn } from '../src/core/codex-runner.js';
import { dockerHealth, imageRuntime } from '../src/core/docker.js';
import { exportBundle, readVerdict, verifyBundle } from '../src/core/bundle.js';
import { gitAwareRun } from '../tests/bench-fixture.js';
import { installCatalogFixture } from '../tests/fixture-catalog.js';
import { initRepoFromSeed } from '../src/core/git.js';
import { emptyForge } from '../src/forge/forge-cli.mjs';
import { createReworkForge, provisionForge, withForge } from '../src/forge/runtime.js';

const studioRoot = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'd2b-docker-check-'));
const runDir = path.join(studioRoot, 'run');
const codexHome = path.join(runDir, '.codex-home');
const armDir = path.join(runDir, 'arms', DEFAULT_ARM_ID);
const repoDir = path.join(armDir, 'repo');
const ctx = { armDir, repoDir, studioRoot, runDir };
const vendor = path.join(studioRoot, 'vendor');
const model = DEFAULT_MODEL_ID;
let calls = 0;
let toolChecks = 0;
let parameterChecks = 0;
let resumed = false;
let rework: string | undefined;
let outcome = 'preflight';
const command = [
  'set -eu', 'test "$(id -u)" != 0',
  'node -e \x27if (Object.values(require("node:os").networkInterfaces()).flat().some(i => !i.internal)) process.exit(42)\x27',
  'if touch .git/forbidden 2>/dev/null; then exit 43; fi',
  'test ! -e ' + vendor,
  'test ! -e "$CODEX_HOME/auth.json"', 'test ! -e ' + codexHome + '/config.toml',
  'node "$FORGE_CLI" issue list >/dev/null',
  'node -e \x27const s = require("node:net").createServer(); s.listen(0, "127.0.0.1", () => s.close())\x27',
  'printf ok > boundary.txt', 'echo BOUNDARY_OK',
].join('\n');
const server = loopbackFixture('/responses', (res, request, body) => {
  ++calls;
  if (request.service_tier === 'priority' && readField(request, 'reasoning.effort') === 'high' &&
      readField(request, 'reasoning.summary') === 'concise' && readField(request, 'text.verbosity') === 'high') parameterChecks++;
  const runCheck = calls === 1 || calls === 4;
  if ((calls === 2 || calls === 5) && Array.isArray(request.input) && request.input.some(item =>
    item?.type === 'function_call_output' && item.output?.includes('BOUNDARY_OK'))) toolChecks++;
  if (body.includes('SECOND_TURN') && body.includes('FIRST_DONE')) resumed = true;
  const text = body.includes('SECOND_TURN') ? 'SECOND_DONE' : 'FIRST_DONE';
  streamReply(res, calls, runCheck ? { cmd: command } : { text }, 100, 10);
});

try {
  const health = dockerHealth();
  if (!health.available) throw new Error(health.reason ?? 'Docker is unavailable.');
  const image = imageRuntime();
  if (!image.version) {
    outcome = 'runtime version';
    throw new Error('Could not identify the Docker runtime.');
  }
  const origin = await server.listen();
  fs.mkdirSync(vendor);
  fixtureHome(studioRoot, codexHome, origin, model);
  initRepoFromSeed(fileURLToPath(new URL('../tracks/mini-oracle-ts/seed', import.meta.url)), repoDir);
  provisionForge(ctx);
  const base = { codexHome, cwd: repoDir, sandbox: 'workspace-write', docker: { studioRoot, armDir },
    model, reasoningEffort: 'high', serviceTier: 'fast', reasoningSummary: 'concise', verbosity: 'high',
      timeoutSec: 15, ...withForge(ctx, { env: {}, addDirs: [] }),
  } as const;
  outcome = 'first turn';
  const first = await runCodexTurn({ ...base, prompt: 'FIRST_TURN' });
  if (!first.ok || !first.threadId || first.finalMessage !== 'FIRST_DONE') throw new Error('Delivery failed.');
  outcome = 'read-only mounts, local shell and loopback';
  if (!toolChecks || !fs.existsSync(path.join(repoDir, 'boundary.txt')) || fs.existsSync(path.join(repoDir, '.git', 'forbidden')) ||
      fs.existsSync(path.join(vendor, 'forbidden'))) throw new Error('Mount verification failed.');
  outcome = 'thread resume';
  const second = await runCodexTurn({ ...base, prompt: 'SECOND_TURN', resumeThreadId: first.threadId });
  if (!second.ok || second.threadId !== first.threadId || !resumed || second.finalMessage !== 'SECOND_DONE') throw new Error('Resume failed.');
  outcome = 'pinned rework';
  const cwd = path.join(runDir, 'd2b-grade-fixture', `rw-${DEFAULT_ARM_ID}-task-01-r1`);
  fs.cpSync(repoDir, cwd, { recursive: true });
  fs.unlinkSync(path.join(cwd, 'boundary.txt'));
  rework = createReworkForge(ctx, emptyForge());
  const last = await runCodexTurn({ ...base, cwd, ...withForge(ctx, { env: {}, addDirs: [] }, rework), prompt: 'REWORK' });
  if (!last.ok || last.finalMessage !== 'FIRST_DONE' || toolChecks < 2 || !fs.existsSync(path.join(cwd, 'boundary.txt'))) throw new Error('Rework failed.');
  if (parameterChecks !== calls) { outcome = 'model parameters'; throw new Error('Parameter mismatch.'); }
  outcome = 'Git-aware delivery and regrade';
  const restore = installCatalogFixture({ realDocker: true });
  try {
    const root = path.join(studioRoot, 'git-verification');
    const run = await gitAwareRun(root, 'docker');
    if (run.status !== 'completed' || readVerdict(root, run.runId).report.arms[DEFAULT_ARM_ID].delivery.firstTryPassed !== 2)
      throw new Error('Git-aware grading failed.');
    const archive = path.join(root, 'evidence.tar.gz');
    exportBundle(root, run.runId, archive);
    const replay = await verifyBundle(archive, { regrade: true, tracksDir: path.join(root, 'tracks'), sandbox: 'docker' });
    if (replay.status !== 'VERIFIED' || replay.mode !== 'regrade' || !('verifiedTasks' in replay) ||
        replay.verifiedTasks !== 2 || replay.replays !== 1 || replay.verifiedHeads !== 1 || replay.sandbox !== 'docker')
      throw new Error('Git-aware regrade failed.');
  } finally { restore(); }
  outcome = 'passed';
} catch {
  process.exitCode = 1;
} finally {
  console.log(JSON.stringify({ outcome, localRequests: calls, toolChecks, parameterChecks, resumed }));
  server.close();
  sealIsolatedCodexHome(codexHome);
  if (rework) fs.rmSync(rework, { recursive: true, force: true });
  fs.rmSync(studioRoot, { recursive: true, force: true });
}
