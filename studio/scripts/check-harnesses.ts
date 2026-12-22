// Offline integration against a local, already prepared runtime. No package
// downloads, developer credentials or persistent Docker tags are required.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { defaultDockerImage, dockerEnv } from '../src/core/docker.js';
import { installCatalogFixture } from '../tests/fixture-catalog.js';
import { agentProgram, exerciseHarnesses, toolsLabel, synthetic } from '../tests/harness-fixtures.js';

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-docker-harness-'));
const context = path.join(root, 'context');
const image = 'daytwobench-fixture:' + randomUUID();
const base = defaultDockerImage;
const env = dockerEnv();
const docker = (...args: string[]) => execFileSync('docker', args, {
  encoding: 'utf8', timeout: 120000, env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024,
}).trim();
let built = false;
let phase = 'local image check';
let restore: (() => void) | undefined;
const sentinel = ['.codex', '.claude', '.opencode'];
try {
  assert.match(docker('image', 'inspect', '--format', '{{.Id}}', base), /^sha256:[a-f0-9]{64}$/);
  phase = 'private test workspace';
  process.env.HOME = path.join(root, 'home');
  for (const key of ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'])
    process.env[key] = path.join(process.env.HOME, key.toLowerCase());
  for (const folder of sentinel)
    fs.mkdirSync(path.join(process.env.HOME, folder, 'sessions'), { recursive: true, mode: 0o700 });
  for (const key of Object.keys(process.env))
    if (/(?:TOKEN|SECRET|API_KEY)$/.test(key) || /^DAYTWOBENCH_/.test(key)) delete process.env[key];
  restore = installCatalogFixture({ realDocker: true });
  fs.mkdirSync(context, { mode: 0o700 });
  fs.copyFileSync('docker/bridge.mjs', path.join(context, 'bridge.mjs'));
  fs.writeFileSync(path.join(context, 'fixture'), agentProgram, { mode: 0o755 });
  // Remove npm's launcher symlinks before COPY can follow them into the installed clients.
  const targets = synthetic.map(h => '/usr/local/bin/' + h.executable);
  fs.writeFileSync(path.join(context, 'Dockerfile'), [
    'FROM ' + base,
    'USER root',
    'RUN rm -f ' + targets.join(' '),
    'COPY bridge.mjs /opt/daytwobench/bridge.mjs',
    ...targets.map(target => 'COPY fixture ' + target),
    'LABEL io.daytwobench.bridge="1" io.daytwobench.harnesses="' + toolsLabel + '"',
    'USER node', '',
  ].join('\n'));
  phase = 'offline fixture build';
  docker('build', '--network', 'none', '--pull=false', '--tag', image, context);
  built = true;
  process.env.DAYTWOBENCH_DOCKER_IMAGE = image;
  phase = 'networkless turns, bridge and Forge';
  const { reports, leaderboard, calls } = await exerciseHarnesses(root);
  phase = 'post-run inspection';
  assert.equal(docker('ps', '--all', '--filter', 'ancestor=' + image, '--format', '{{.ID}}'), '');
  for (const folder of sentinel) {
    assert.deepEqual(fs.readdirSync(path.join(process.env.HOME, folder)), ['sessions']);
    assert.deepEqual(fs.readdirSync(path.join(process.env.HOME, folder, 'sessions')), []);
  }
  console.log(JSON.stringify({
    status: 'PASS', harnesses: reports.map(r => r.harness), requests: calls.length,
    passed: leaderboard.standings[0].passed, network: 'none', personalWrites: 0, remainingContainers: 0,
  }));
} catch (e) {
  const detail = e instanceof assert.AssertionError ? e.message.replaceAll(root, '<temp>').slice(0, 380) : 'Check the local daemon and prebuilt base image.';
  console.error('Offline harness check failed during ' + phase + '. ' + detail);
  process.exitCode = 1;
} finally {
  restore?.();
  try {
    if (built) docker('image', 'rm', image);
  } catch {
    console.error('The disposable harness image could not be removed: ' + image);
    process.exitCode = 1;
  }
  fs.rmSync(root, { recursive: true, force: true });
}
