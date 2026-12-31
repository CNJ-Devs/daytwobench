import { DiagnosticError } from './diagnostics.js';
import { runIdPattern } from './patterns.js';
import { turnWorkspace } from '../forge/boundary.js';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TurnOptions } from './harness.js';
import { defaultHarness } from './harness-contract.js';
import { isTurnEnd, turnReceipt } from './harness-events.js';
import type { ExternalHarnessDefinition } from './harness-registry.js';
import { isRecord, optionalJson } from './input.js';
import { readField } from './model-contract.js';
import type { HarnessModel, ModelParameters } from './models.js';
import { dockerProvider, harnessProvider, ModelBridge } from './docker-provider.js';
import { deadlines, emptyProcess, maxLineBytes, probeTimeout, type ManagedRunResult } from './process.js';
import { StaticToolEnv } from './workflow-runtime.js';
import { checkedDirectory, readLocalFile } from './safe-files.js';
import { version } from './release-info.js';

export const defaultDockerImage = 'daytwobench-studio:' + version;
type ExternalTurn = { record: ExternalHarnessDefinition; model: HarnessModel; params?: ModelParameters; runtimeDigest?: string };
export function selectedImage() {
  const image = process.env.DAYTWOBENCH_DOCKER_IMAGE ?? defaultDockerImage;
  if (!/^[a-z0-9][a-z0-9._-]{0,120}(:[a-zA-Z0-9_][a-zA-Z0-9._-]{0,100})?$/.test(image))
    throw new DiagnosticError('error.invalidImage');
  return image;
}
const bridgeLabel = 'io.daytwobench.bridge';
const bridgeVersion = 1;
const containerUid = process.getuid?.() || 1000;
const containerGid = process.getgid?.() || 1000;
type Context = { studioRoot: string; armDir: string };

// A personal Docker CLI config can inject proxy credentials into every run.
// Use a fresh, absent config path and only the local Unix daemon endpoint.
export function dockerEnv(): NodeJS.ProcessEnv {
  const host = process.env.DOCKER_HOST;
  if (host && !host.startsWith('unix:///')) throw new Error('A local Docker socket is required.');
  return {
    PATH: process.env.PATH, DOCKER_HOST: host,
    DOCKER_CONFIG: path.join(os.tmpdir(), 'd2b-docker-' + randomUUID()),
  };
}

function docker(args: string[], timeout = 5000, maxBuffer = 4096) {
  return execFileSync('docker', args, {
    env: dockerEnv(), encoding: 'utf8', timeout, killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'ignore'], maxBuffer,
  }).trim();
}

const infoArgs = ['info', '--format', '{{.OSType}}/{{.Architecture}}'];
const inspectArgs = (image: string) => ['image', 'inspect', '--format',
  '{{.Os}}/{{.Architecture}} {{index .Config.Labels "' + bridgeLabel + '"}} {{.Id}} {{index .Config.Labels "io.daytwobench.harnesses"}}', image];
const daemonError = 'Docker requires a reachable local Linux daemon on amd64 or arm64.';
function platformName(value: string) {
  const platform = value.replace('/x86_64', '/amd64').replace('/aarch64', '/arm64');
  if (!/^linux\/(amd64|arm64)$/.test(platform)) throw new Error(daemonError);
  return platform;
}
function imageMetadata(platform: string, info: string, program: string | null) {
  const [target, version, id, tools] = info.split(' ');
  if (target !== platform || !/^sha256:[0-9a-f]{64}$/.test(id)) throw new Error();
  if (version !== String(bridgeVersion)) throw new Error();
  const validVersion = /^\d{1,6}\.\d{1,6}(?:\.\d{1,6})?(?:-[a-zA-Z0-9.-]{1,48})?$/;
  const label = tools?.split(',').find(part => {
    if (program !== null) return part.startsWith(program + '=');
    const sep = part.indexOf('=');
    return sep > 0 && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,79}$/.test(part.slice(0, sep)) && validVersion.test(part.slice(sep + 1));
  });
  const cli = label?.slice(label.indexOf('=') + 1);
  if (!cli || !validVersion.test(cli)) throw new Error();
  return { id, bridge: bridgeVersion, version: cli };
}
const missingImage = (image: string, program: string) =>
  'Build the compatible local ' + image + ' image with ' + program + ' before starting a Docker turn.';

// Inspect the shared image once, then check each requested executable independently.
export async function imageCatalog(programs: string[]) {
  const until = performance.now() + 5000;
  const query = async (args: string[]) => (await promisify(execFile)('docker', args, {
    env: dockerEnv(), encoding: 'utf8', timeout: probeTimeout(5000, until), killSignal: 'SIGKILL', maxBuffer: 4096,
  })).stdout.trim();
  const result = new Map<string, { dockerReady: boolean; dockerVersion?: string; dockerReason?: string }>();
  const names = new Set(programs);
  if (!names.size) return result;
  const unavailable = (reason: string) => {
    for (const name of names) result.set(name, { dockerReady: false, dockerReason: reason });
    return result;
  };
  let image: string;
  try { image = selectedImage(); }
  catch (error) { return unavailable((error as Error).message); }
  let platform: string;
  try { platform = platformName(await query(infoArgs)); }
  catch { return unavailable(daemonError); }
  const info = await query(inspectArgs(image)).catch(() => ''); // Missing metadata fails each image check below.
  for (const name of names) {
    try {
      const runtime = imageMetadata(platform, info, name);
      result.set(name, { dockerReady: true, dockerVersion: runtime.version });
    } catch { result.set(name, { dockerReady: false, dockerReason: missingImage(image, name) }); }
  }
  return result;
}

class DockerUnavailable extends Error {
  constructor(readonly code: 'docker_daemon' | 'docker_image', readonly image: string, message: string) { super(message); }
}

export function imageRuntime(program: string | null = 'codex', until?: number) {
  const image = selectedImage();
  const budget = () => probeTimeout(5000, until);
  let platform: string;
  try { platform = platformName(docker(infoArgs, budget())); }
  catch { throw new DockerUnavailable('docker_daemon', image, daemonError); }
  try { return imageMetadata(platform, docker(inspectArgs(image), budget()), program); }
  catch { throw new DockerUnavailable('docker_image', image, missingImage(image, program ?? 'a versioned harness')); }
}
// Inspect the image's PATH once without passing a track's tool names to a shell.
export function imageTools(id: string, until?: number) {
  const name = 'daytwobench-requirements-' + randomUUID();
  const script = `
    const fs = require('node:fs'), tools = new Set();
    for (const dir of process.env.PATH.split(':')) {
      if (!dir.startsWith('/') || !fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        const file = dir + '/' + name;
        try {
          fs.accessSync(file, fs.constants.X_OK);
          if (fs.statSync(file).isFile()) tools.add(name);
        } catch { /* Broken links and inaccessible files are not tools. */ }
      }
    }
    let python = '';
    if (tools.has('python3')) {
      try {
        python = require('node:child_process').execFileSync('python3',
          ['-IS', '-c', 'import sys;print("%s.%s" % sys.version_info[:2])'], { encoding: 'utf8', timeout: 2000 }).trim();
      } catch { /* No usable interpreter. */ }
    }
    console.log(JSON.stringify({ tools: [...tools], node: Number(process.versions.node.split('.')[0]), python }));
  `;
  try {
    const raw = docker(['run', '--rm', '--name', name, '--pull', 'never', '--network', 'none', '--read-only',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '64', '--log-driver', 'none',
      '--user', containerUid + ':' + containerGid, '--entrypoint', '/bin/sh', id, '-c', 'exec node -e "$1"', 'probe', script],
    probeTimeout(5000, until), 256 * 1024);
    const { tools, node, python } = JSON.parse(raw);
    if (!Array.isArray(tools) || !tools.every(t => typeof t === 'string') ||
        !Number.isSafeInteger(node) || typeof python !== 'string') throw new Error();
    return { tools: new Set<string>(tools), node: Number(node), python: String(python) };
  } catch {
    try { docker(['rm', '--force', name], 1000); } catch { /* --rm already handled a completed probe. */ }
    throw new Error('Cannot inspect the local Docker image requirements.');
  }
}

export function preflight(until?: number, program = 'codex') {
  return imageRuntime(program, until).id;
}

export function dockerHealth(until?: number, program = 'codex') {
  try {
    preflight(until, program);
    return { available: true, reason: null, image: selectedImage() };
  } catch (error) {
    if (error instanceof DockerUnavailable) return {
      available: false, reason: error.message, image: error.image, code: error.code, params: { image: error.image, program },
    };
    // An invalid tag may itself contain private input. Never echo it.
    if (error instanceof DiagnosticError) return { available: false, reason: error.message, code: error.code };
    throw error;
  }
}

function mountPlan(opts: TurnOptions, context: Context, external?: ExternalTurn) {
  const args: string[] = [];
  const isolatedHome = checkedDirectory(opts.codexHome);
  if (!isolatedHome) throw new Error();
  const bind = (target: string, readonly: boolean, file = false) => {
    if (!path.isAbsolute(target) || target === '/' || /[,":\x00-\x1f]/.test(target)) throw new Error();
    if (file) {
      if (readLocalFile(target, 1024 * 1024) === undefined) throw new Error();
    } else {
      const dir = checkedDirectory(target);
      if (!dir || isolatedHome === dir || isolatedHome.startsWith(dir + path.sep)) throw new Error();
    }
    args.push('--mount', 'type=bind,src=' + target + ',dst=' + target + (readonly ? ',readonly' : ''));
  };
  const arm = path.resolve(context.armDir);
  const cwd = opts.cwd;
  if (!checkedDirectory(arm) || !checkedDirectory(context.studioRoot) || cwd !== path.resolve(cwd)) throw new Error();
  const workspace = turnWorkspace(arm, cwd, opts);
  if (workspace.readOnly) {
    bind(cwd, true);
    if (!external) {
      // Codex requires an existing home at startup. Never reuse the arm's session for a blind answer.
      const home = '/tmp/d2b-codex-home';
      args.push('--tmpfs', home + ':rw,nosuid,nodev,mode=0700,uid=' + containerUid + ',gid=' + containerGid + ',size=64m',
        '--env', 'CODEX_HOME=' + home, '--env', 'PATH=/usr/local/bin:/usr/bin:/bin');
    }
    return args;
  }
  bind(cwd, false);
  bind(path.join(cwd, '.git'), true);

  const { root, state, cli, pin } = workspace;
  if (pin) {
    bind(root, false);
    bind(cli, true, true);
    bind(pin, true, true);
  } else {
    bind(root, true);
    bind(state, false);
    if (readLocalFile(cli, 1024 * 1024) === undefined) throw new Error();
  }

  const home = path.join(pin ? root : arm, external ? '.harness-home' : '.codex-home');
  if (!checkedDirectory(home, true) ||
      fs.lstatSync(path.join(home, 'auth.json'), { throwIfNoEntry: false }) ||
      fs.lstatSync(path.join(home, 'config.toml'), { throwIfNoEntry: false })) throw new Error();
  bind(home, false);

  // Host tool paths never cross the container boundary. A runtime without
  // external tools may use validated, portable static switches.
  if (opts.toolBoundary?.readOnlyDirs.length) throw new Error('Host tool bindings are not supported in Docker.');
  const env = {
    ...StaticToolEnv.parse(opts.toolBoundary?.staticEnv ?? {}),
    ...(external ? { DAYTWOBENCH_AGENT_HOME: home } : { CODEX_HOME: home }),
    ...workspace.env,
    PATH: '/usr/local/bin:/usr/bin:/bin',
  };
  for (const [name, value] of Object.entries(env)) args.push('--env', name + '=' + value);
  return args;
}

// Keep the adapter's control vocabulary and correlation IDs intact until it
// validates the event. Payloads (including tool input) are filtered as strings,
// so credentials cannot consume a JSON delimiter, property name or number.
const actionFields = ['type', 'status', 'reason', 'severity', 'exit_code', 'exitCode'];
const eventFields = [...actionFields, 'subtype', 'thread_id', 'session_id', 'sessionID'];
const blockFields = ['type', 'id', 'name', 'tool_use_id'];

export function cleanStdout(line: string, clean: ReturnType<typeof dockerProvider>['clean'], spec?: ExternalHarnessDefinition) {
  const raw = optionalJson(line);
  if (!isRecord(raw)) return clean(line);
  const protocol = spec?.events ?? 'normalized-jsonl';
  if (protocol === 'normalized-jsonl' && isTurnEnd(raw.type) && raw.usage !== undefined) {
    // Accept decimal counters before filtering and discard arbitrary receipt metadata.
    try { raw.usage = turnReceipt(raw.usage).receipt; }
    catch { raw.usage = null; } // The adapter rejects a malformed receipt.
  }
  const controls = new Map<unknown, readonly string[]>();
  if (protocol === 'mapped-jsonl' && spec?.fields) {
    const fields = spec.fields.sessionId.split('.');
    const key = fields.pop()!;
    controls.set(fields.length ? readField(raw, fields.join('.')) : raw, [key]);
  } else {
    controls.set(raw, eventFields);
    if (isRecord(raw.item)) controls.set(raw.item, [...actionFields, 'name']);
    if (isRecord(raw.part)) {
      controls.set(raw.part, [...actionFields, 'sessionID', 'id', 'callID', 'tool']);
      controls.set(raw.part.state, actionFields);
    }
    if (isRecord(raw.message)) {
      controls.set(raw.message, ['id']);
      if (Array.isArray(raw.message.content)) for (const block of raw.message.content) controls.set(block, blockFields);
    }
  }
  return JSON.stringify(raw, function (key, value) {
    return typeof value === 'string' && !controls.get(this)?.includes(key) ? clean(value) : value;
  });
}

export async function runDockerTurn(
  opts: TurnOptions, context: Context, onLine: (line: string) => void, onErrorLine: (line: string) => void,
  external?: ExternalTurn,
): Promise<ManagedRunResult & { status?: number; retryAfterSec?: number }> {
  const started = performance.now();
  const result = { ...emptyProcess };
  if (opts.abortSignal?.aborted) return { ...result, cancelled: true };
  const imageId = preflight(undefined, external?.record.executable);
  const pinned = external?.runtimeDigest ?? opts.docker?.runtimeDigest;
  if (pinned && imageId !== 'sha256:' + pinned) throw new Error('The pinned Docker image changed.');
  if (external && (external.record.id === defaultHarness || external.record.protocol !== external.model.protocol ||
      external.model.id !== opts.model)) throw new Error('Model does not match the selected harness.');
  let mounts: string[];
  try {
    mounts = mountPlan(opts, context, external);
  } catch {
    throw new Error('Unsafe or missing Docker workspace, session directory or Forge mount.');
  }
  const provider = external ? harnessProvider(external.model, external.params) :
    { ...(opts.provider ?? dockerProvider(opts.codexHome)), model: opts.model };
  const name = 'daytwobench-' + randomUUID();
  const args = [
    'run', '--rm', '--init', '--interactive', '--name', name, '--network', 'none', '--pull', 'never',
    '--log-driver', 'none', '--label', 'io.daytwobench.run=' + path.basename(path.dirname(path.dirname(context.armDir))),
    '--read-only', '--security-opt', 'no-new-privileges', '--cap-drop', 'ALL',
    '--tmpfs', '/tmp:rw,nosuid,nodev,mode=1777,size=1g',
    '--user', containerUid + ':' + containerGid,
    '--workdir', opts.cwd, ...mounts,
    '--entrypoint', '/usr/local/bin/node', imageId, '/opt/daytwobench/bridge.mjs',
  ];
  const init = JSON.stringify({
    type: 'init', ...(external && { harness: external.record }), model: opts.model, effort: opts.reasoningEffort, verbosity: opts.verbosity,
    serviceTier: opts.serviceTier, reasoningSummary: opts.reasoningSummary, prompt: opts.prompt,
    resume: opts.resumeThreadId, skipGit: opts.skipGitRepoCheck, ephemeral: opts.ephemeral,
  });
  const cleanProtocol = 'cleanProtocol' in provider ? provider.cleanProtocol ?? provider.clean : provider.clean;
  const command = JSON.stringify(args);
  if (cleanProtocol(init) !== init || cleanProtocol(command) !== command) {
    throw new Error('Refusing to send provider credentials to Docker.');
  }

  const child = spawn('docker', args, { env: dockerEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  return new Promise<ManagedRunResult>((resolve, reject) => {
    let stopping = false;
    const send = (frame: Record<string, unknown>) => new Promise<void>((accept, reject) => {
      if (stopping) { reject(); return; }
      timers.progress();
      child.stdin.write(JSON.stringify(frame) + '\n', error => error ? reject() : accept());
    });
    const bridge = new ModelBridge(provider, send);
    const stop = (cause: 'cancel' | 'timeout' | 'idle' | 'overflow' | 'error') => {
      if (stopping) return;
      stopping = true;
      timers.stop();
      result.cancelled = cause === 'cancel';
      result.timedOut = cause === 'timeout' || cause === 'idle';
      result.idleStalled = cause === 'idle';
      if (cause === 'overflow') {
        result.lineOverflow = true;
        result.stderr = 'Process line exceeded byte limit.';
      } else if (cause === 'error') {
        result.stderr = 'Docker transport failed.';
      }
      bridge.close();
      child.stdin.destroy();
      child.kill('SIGKILL');
    };
    const fail = () => stop('error');
    const overflow = () => stop('overflow');
    const cancel = () => stop('cancel');
    const timers = deadlines(opts.timeoutSec * 1000, opts.idleStallMinutes, idle => stop(idle ? 'idle' : 'timeout'));
    opts.abortSignal?.addEventListener('abort', cancel, { once: true });
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stderr.on('error', fail);
    child.stderr.on('data', () => { if (!stopping) timers.progress(); }); // Discard Docker diagnostics.

    let pending = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stopping) return;
      try {
        timers.progress();
        const frameLimit = 40 * 1024 * 1024;
        pending += chunk;
        let end: number;
        while ((end = pending.indexOf('\n')) !== -1 && !stopping) {
          const encoded = pending.slice(0, end);
          if (Buffer.byteLength(encoded) > frameLimit) return overflow();
          const frame = JSON.parse(encoded);
          if ((frame.type === 'stdout' || frame.type === 'stderr') && typeof frame.line === 'string' &&
              Buffer.byteLength(frame.line) > maxLineBytes) return overflow();
          pending = pending.slice(end + 1);
          timers.progress();
          if (frame.type === 'stdout' && typeof frame.line === 'string') onLine(cleanStdout(frame.line, cleanProtocol, external?.record));
          else if (frame.type === 'stderr' && typeof frame.line === 'string') onErrorLine(provider.clean(frame.line));
          else void bridge.handle(frame).catch(fail);
        }
        if (pending.length > frameLimit / 3 && Buffer.byteLength(pending) > frameLimit) overflow();
      } catch { fail(); }
    });
    child.once('close', (code, signal) => {
      timers.stop();
      opts.abortSignal?.removeEventListener('abort', cancel);
      bridge.close();
      const interrupted = stopping;
      stopping = true;
      if (interrupted || code !== 0 || pending) {
        // Killing the attached CLI alone can leave its container running.
        try { removeContainer(name); }
        catch (error) { reject(error); return; }
        if (!result.cancelled && !result.timedOut && !result.lineOverflow) {
          result.stderr = 'Docker agent or bridge failed.';
          try { onErrorLine(result.stderr); } catch { /* The output callback may have failed. */ }
        }
      }
      result.exitCode = code === 0 && (interrupted || pending) ? 1 : code;
      result.signal = signal;
      result.elapsedMs = Math.round(performance.now() - started);
      resolve({ ...result, ...bridge.failure });
    });
    child.stdin.write(init + '\n');
  });
}

export function removeContainer(name: string) {
  try { docker(['rm', '--force', name], 3000); }
  catch {
    // --rm may have won the race. An unreachable daemon is not proof of cleanup.
    try {
      if (!docker(['ps', '--all', '--filter', 'name=^/' + name + '$', '--format', '{{.Names}}'])) return;
    } catch { /* Fail closed below. */ }
    throw new Error('Docker could not confirm removal of the isolated container. Inspect ' + name + ' before retrying.');
  }
}

export function cleanupRunContainers(runId: string) {
  if (!runIdPattern.test(runId)) throw new Error('Invalid container ownership label.');
  const ids = docker(['ps', '--all', '--filter', 'label=io.daytwobench.run=' + runId, '--format', '{{.ID}}'])
    .split(/\s+/).filter(Boolean);
  if (!ids.every(id => /^[a-f0-9]{12,64}$/.test(id))) throw new Error('Unexpected Docker container list.');
  if (ids.length) docker(['rm', '--force', ...ids]);
  return ids.length;
}
