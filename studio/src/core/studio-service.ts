import http from 'node:http';
import { Readable } from 'node:stream';
import { uuidPattern } from './patterns.js';
import { parsePort } from './port.js';
import { assetRoot } from './workspace.js';
import { version } from './release-info.js';
import fs from 'node:fs';
import path from 'node:path';
import { launchDetached } from './process.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { hashBuffer } from './hash.js';
import { checkedDirectory, readLocalFile } from './safe-files.js';

export class CommandError extends Error {
  constructor(public code: string, message: string, public findings?: unknown) { super(message); }
}

interface ServiceOptions {
  root: string;
  port: number;
  tracksDir?: string;
  workflowsDir?: string;
  registryFile?: string;
  base?: string;
  deadline?: number;
}

// Identify the mounted directory, including aliases, without serializing a path.
function directoryId(dir: string) {
  const stat = fs.statSync(dir, { throwIfNoEntry: false });
  return stat?.isDirectory() ? hashBuffer('studio-dir:' + stat.dev + ':' + stat.ino).slice(0, 24) : null;
}

function registryId(file: string) {
  const data = readLocalFile(file, 2 * 1024 * 1024);
  if (!data) throw new CommandError('invalid_catalog', 'The data registry is missing.');
  return hashBuffer(data);
}
export function studioIdentity(root: string, tracksDir: string, workflowsDir?: string, managed = false, registryFile?: string) {
  return {
    app: 'DayTwoBench Studio', version, instanceId: randomUUID(), managed, reportViews: true,
    workspaceId: directoryId(root), tracksId: directoryId(tracksDir),
    workflowsId: workflowsDir ? directoryId(workflowsDir) : null,
    registryId: registryFile ? registryId(registryFile) : null,
  };
}
type Identity = ReturnType<typeof studioIdentity>;

function validateIdentity(value: Identity, options: ServiceOptions) {
  if (value?.app !== 'DayTwoBench Studio' || !value.workspaceId ||
      value.workspaceId !== directoryId(options.root) || typeof value.instanceId !== 'string' ||
      !uuidPattern.test(value.instanceId)) {
    throw new CommandError('port_conflict', 'This port is not serving this Studio workspace. Check --port or choose a free port.');
  }
  for (const [option, id] of [[options.tracksDir, value.tracksId], [options.workflowsDir, value.workflowsId]] as const) {
    if (option !== undefined && (!id || directoryId(option) !== id)) {
      throw new CommandError('catalog_conflict', 'The running Studio uses a different catalog. Use its mounts or choose another port.');
    }
  }
  if (options.registryFile && value.registryId !== registryId(options.registryFile)) {
    throw new CommandError('catalog_conflict', 'The running Studio uses a different benchmark data registry.');
  }
  return value;
}

export const longBudget = 600_000;

// Node fetch has a shorter independent response-header deadline. Use the
// loopback HTTP client directly, with one signal covering headers and body.
export function longRequest(url: string, init: {
  method: string; signal: AbortSignal; headers: Record<string, string>; body?: string;
}, timeout = longBudget) {
  return new Promise<Response>((resolve, reject) => {
    const req = http.request(url, {
      method: init.method, headers: init.headers, signal: init.signal, timeout, agent: false,
    }, res => {
      try {
        resolve(new Response(Readable.toWeb(res) as ReadableStream, {
          status: res.statusCode, headers: { 'content-type': res.headers['content-type'] ?? '' },
        }));
      } catch (error) { res.destroy(); reject(error); }
    });
    req.once('error', reject);
    req.once('timeout', () => req.destroy(new Error('Studio request timed out.')));
    req.end(init.body);
  });
}

async function probe(origin: string, options: ServiceOptions) {
  try {
    const remaining = (options.deadline ?? Infinity) - performance.now();
    if (remaining <= 0) throw new CommandError('unavailable', 'The Studio health check timed out.');
    const response = await fetch(origin + '/api/health', {
      redirect: 'error', signal: AbortSignal.timeout(Math.min(3000, Math.ceil(remaining))), headers: { Origin: origin },
    });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) throw new Error();
    const health = await response.json() as Identity & { ok: boolean };
    if (health?.ok !== true) throw new Error();
    return validateIdentity(health, options);
  } catch (err) {
    if (err instanceof CommandError) throw err;
    if ((err as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED') return null;
    throw new CommandError('port_conflict', 'The local port did not return a valid Studio health check. Check --port.');
  }
}

export async function ensureStudio(options: ServiceOptions, autoStart: boolean) {
  const { port, root, tracksDir, workflowsDir } = options;
  if (typeof port !== 'number' || parsePort(port) === undefined) {
    throw new CommandError('invalid_input', 'Choose a local port from 1 to 65535.');
  }
  const origin = 'http://127.0.0.1:' + port;
  for (const dir of [tracksDir, workflowsDir]) {
    if (dir !== undefined && (!dir.trim() || !directoryId(dir))) {
      throw new CommandError('invalid_catalog', 'Check the supplied catalog directory.');
    }
  }
  const existing = await probe(origin, options);
  if (existing) return { origin, started: false, identity: existing };
  if (!autoStart) throw new CommandError('not_running', 'Studio is not running on this port. Use up to serve the saved workspace.');
  const { controlInstallation } = await import('./releases.js');
  const code = await controlInstallation(root, assetRoot(root));
  const entry = path.join(code, 'dist', 'cli.js');
  if (![entry, path.join(code, 'web/dist/index.html')].every(f => fs.lstatSync(f, { throwIfNoEntry: false })?.isFile())) {
    throw new CommandError('setup_required', 'Run ./daytwobench setup to install and build Studio.');
  }
  const args = [entry, 'ui', '--managed', '--port', String(port), '--data-dir', root];
  if (options.base) args.push('--default-catalog-dir', options.base);
  if (tracksDir) args.push('--tracks-dir', path.resolve(tracksDir));
  if (options.registryFile) args.push('--registry', path.resolve(options.registryFile));
  if (workflowsDir) args.push('--workflows-dir', path.resolve(workflowsDir));
  // Concurrent callers converge on the single listening server.
  const child = launchDetached(root, args, undefined, options);
  const deadline = Math.min(child.deadline, options.deadline ?? Infinity);
  try {
    do {
      await delay(100);
      const identity = await probe(origin, { ...options, deadline });
      if (identity) return { origin, started: child.alive(), identity };
    } while (child.alive() && performance.now() < deadline);
  } catch { /* An invalid readiness response also leaves our own child unconfirmed. */ }
  await child.terminate();
  throw new CommandError('start_failed', 'Studio did not become ready. Check doctor, the catalog directories and the local port.');
}

// A browser can read health but cannot create this per-request file. There is
// no persistent shutdown credential, PID file or signal to an unknown process.
export async function withStopProof<T>(root: string, identity: Identity, stop: (proof: string) => Promise<T>) {
  if (!identity.managed) throw new CommandError('unmanaged', 'Stop a foreground Studio in its original terminal.');
  const dir = checkedDirectory(path.join(root, '.local'), true)!;
  const proof = randomUUID();
  const file = path.join(dir, 'stop-' + proof);
  fs.writeFileSync(file, identity.instanceId, { flag: 'wx', mode: 0o600 });
  try { return await stop(proof); }
  finally { fs.unlinkSync(file); }
}

export function matchesStopProof(root: string, identity: Identity, proof: unknown): boolean {
  if (!identity.managed || typeof proof !== 'string' || !uuidPattern.test(proof)) return false;
  try { return readLocalFile(path.join(root, '.local', 'stop-' + proof), 64) === identity.instanceId; }
  catch { return false; } // No readable proof means no authority to stop the server.
}
