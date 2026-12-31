import path from 'node:path';
import type { probeAppServerHandshake } from './app-server.js';
import { hostBinary } from './host-requirements.js';
import { isRecord } from './input.js';
import { sessionFiles } from './probe-files.js';
import { canonicalPath, readLocalFile, writeLocalFile } from './safe-files.js';

export function installedCli() {
  const binary = hostBinary('codex');
  if (!binary) return;
  const { file, stat } = binary;
  return { file, fingerprint: [stat.dev, stat.ino, stat.size, stat.mtimeMs].join('-') };
}
export const cliFingerprint = () => installedCli()?.fingerprint;

function transportPath(root: string) {
  return path.join(root, '.local', 'transport.json');
}

function readTransportRecord(root: string): Record<string, unknown> | undefined {
  try {
    const text = readLocalFile(transportPath(root), 8192);
    if (!text) return undefined;
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// Opt in only after a same-turn handshake on the currently installed binary.
export function agentTransport(root: string): 'app-server' | 'exec' {
  const record = readTransportRecord(root);
  const native = record && isRecord(record.native) ? record.native : undefined;
  if (native?.status === 'passed' && record?.personalSessionsAdded === 0 &&
      typeof record.fingerprint === 'string' && record.fingerprint && record.fingerprint === cliFingerprint()) {
    return 'app-server';
  }
  return 'exec';
}

export interface EnsureAgentTransportOptions {
  signal?: AbortSignal;
  probe?: typeof probeAppServerHandshake;
  binary?: () => ReturnType<typeof installedCli>;
  sessionFiles?: () => Set<string>;
}

type InflightProbe = {
  promise: Promise<'app-server' | 'exec'>;
  controller: AbortController;
  waiters: number;
};

const inflight = new Map<string, InflightProbe>();

function waitForProbe(key: string, entry: InflightProbe, signal?: AbortSignal): Promise<'app-server' | 'exec'> {
  if (!signal) {
    entry.waiters += 1;
    return entry.promise.finally(() => { entry.waiters = Math.max(0, entry.waiters - 1); });
  }
  signal.throwIfAborted();
  entry.waiters += 1;
  return new Promise<'app-server' | 'exec'>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0) {
        if (inflight.get(key) === entry) inflight.delete(key);
        entry.controller.abort(signal.reason);
      }
      reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      value => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        reject(error);
      },
    );
  });
}

export async function ensureAgentTransport(
  root: string,
  opts: EnsureAgentTransportOptions = {},
): Promise<'app-server' | 'exec'> {
  opts.signal?.throwIfAborted();
  const getBinary = opts.binary ?? installedCli;
  const binary = getBinary();
  if (!binary) return 'exec';
  const initialFingerprint = binary.fingerprint;

  const existing = readTransportRecord(root);
  const existingNative = existing && isRecord(existing.native) ? existing.native : undefined;
  if (existing?.fingerprint === initialFingerprint && typeof existingNative?.status === 'string') {
    return existingNative.status === 'passed' && existing.personalSessionsAdded === 0 ? 'app-server' : 'exec';
  }

  const key = canonicalPath(root);
  let entry = inflight.get(key);
  if (entry?.controller.signal.aborted) entry = undefined;
  if (!entry) {
    const controller = new AbortController();
    const getSessions = opts.sessionFiles ?? sessionFiles;
    const created: InflightProbe = {
      controller,
      waiters: 0,
      promise: Promise.resolve().then(async (): Promise<'app-server' | 'exec'> => {
        if (controller.signal.aborted) {
          throw controller.signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
        }
        let before: Set<string>;
        try {
          before = getSessions();
        } catch {
          return 'exec';
        }
        let result: { status: 'passed' | 'unavailable'; elapsedMs: number };
        try {
          const runProbe = opts.probe ?? (await import('./app-server.js')).probeAppServerHandshake;
          result = await runProbe(binary.file, { abortSignal: controller.signal });
        } catch (error) {
          if (controller.signal.aborted) throw error;
          result = { status: 'unavailable', elapsedMs: 0 };
        }
        if (controller.signal.aborted) {
          throw controller.signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
        }
        let after: Set<string>;
        try {
          after = getSessions();
        } catch {
          return 'exec';
        }
        const personalSessionsAdded = [...after].filter(name => !before.has(name)).length;
        const finalFingerprint = getBinary()?.fingerprint;
        if (!finalFingerprint || finalFingerprint !== initialFingerprint) return 'exec';

        const status = result.status === 'passed' && personalSessionsAdded === 0 ? 'passed' : 'unavailable';
        const prior = readTransportRecord(root);
        const preserved = prior?.fingerprint === initialFingerprint ? prior : {};
        const record = {
          ...preserved,
          native: { status, checkedAt: new Date().toISOString(), elapsedMs: result.elapsedMs },
          personalSessionsAdded,
          fingerprint: initialFingerprint,
        };
        try {
          writeLocalFile(transportPath(root), JSON.stringify(record, null, 2) + '\n');
        } catch {
          return 'exec';
        }
        return status === 'passed' ? 'app-server' : 'exec';
      }),
    };
    entry = created;
    inflight.set(key, entry);
    void entry.promise.finally(() => {
      if (inflight.get(key) === created) inflight.delete(key);
    }).catch(() => { /* Handled by awaiting callers. */ });
  }

  return waitForProbe(key, entry, opts.signal);
}
