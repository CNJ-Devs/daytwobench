import { registerGroup, waitForGroupExit } from './managed-groups.js';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';

export const maxLineBytes = 8 * 1024 * 1024;

export interface ManagedRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  idleStalled?: boolean;
  lineOverflow?: boolean;
  cancelled: boolean;
  elapsedMs: number;
}

export interface ManagedRunOptions {
  cmd: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
  idleStallMinutes?: number;
  captureLimit?: number;
  failOnOverflow?: boolean;
  abortSignal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export const emptyProcess: Readonly<ManagedRunResult> = {
  exitCode: null, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: false, elapsedMs: 0,
};

// Child process timeouts must be integers. Zero would disable the timeout.
export function probeTimeout(limitMs: number, deadline = Infinity) {
  return Math.max(1, Math.min(limitMs, Math.ceil(deadline - performance.now())));
}

// Both the control plane and run workers must survive the calling shell.
// Each caller checks its own readiness proof, including when the child exits early.
export function launchDetached(cwd: string, args: string[], generation?: string, mounts?: {
  base?: string; tracksDir?: string; workflowsDir?: string;
}) {
  const env = { ...process.env };
  if (mounts) {
    env.DAYTWOBENCH_CATALOG_DIR = mounts.base;
    env.DAYTWOBENCH_TRACKS_DIR = mounts.tracksDir;
    env.DAYTWOBENCH_WORKFLOWS_DIR = mounts.workflowsDir;
  }
  if (generation) env.DAYTWOBENCH_LAUNCH_TOKEN = generation;
  for (const name of ['DATA', 'CATALOG', 'TRACKS', 'WORKFLOWS']) {
    const key = 'DAYTWOBENCH_' + name + '_DIR';
    const value = env[key];
    if (value?.trim()) env[key] = path.resolve(value);
  }
  const child = spawn(process.execPath, args, { cwd, env, detached: true, stdio: 'ignore' });
  let failed = false;
  child.once('error', () => { failed = true; });
  child.unref();
  return {
    pid: child.pid, deadline: performance.now() + 15_000,
    async terminate() {
      if (!child.pid || child.pid <= 1 || failed || child.exitCode !== null || child.signalCode !== null) return;
      child.ref();
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch { child.kill('SIGKILL'); }
      await exited;
    },
    alive: () => !failed && child.exitCode === null && child.signalCode === null,
  };
}

// A single monotonic clock covers both limits. Blocking questions pause the
// wall budget, and even partial output counts as activity for the idle limit.
export function deadlines(wallMs = 0, idleMinutes = 0, expired: (idle: boolean) => void, start = performance.now()) {
  const wall = wallMs > 0 ? wallMs : Infinity;
  const idle = idleMinutes > 0 ? idleMinutes * 60_000 : Infinity;
  let pausedAt: number | undefined;
  let excluded = 0, last = 0;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const elapsed = () => (pausedAt ?? performance.now()) - start - excluded;
  const due = () => Math.min(wall, last + idle);
  function arm() {
    const delay = due() - elapsed();
    if (stopped || pausedAt !== undefined || !Number.isFinite(delay)) return;
    // Node clamps a delay above 2^31-1 to 1 ms. Recheck long and early timers.
    timer = setTimeout(() => {
      const next = due();
      if (elapsed() < next) return arm();
      stopped = true;
      expired(next < wall);
    }, Math.min(2_147_483_647, Math.max(1, Math.ceil(delay))));
  }
  arm();
  return {
    elapsed,
    // Activity can only postpone the idle limit. Never postpone the wall timer.
    progress() { if (idle !== Infinity) last = elapsed(); },
    pause() { pausedAt ??= performance.now(); clearTimeout(timer); },
    resume() {
      if (pausedAt === undefined) return;
      excluded += performance.now() - pausedAt;
      pausedAt = undefined;
      last = elapsed();
      arm();
    },
    stop() { stopped = true; clearTimeout(timer); },
  };
}

export function spawnManaged(opts: ManagedRunOptions): Promise<ManagedRunResult> {
  if (opts.abortSignal?.aborted) return Promise.resolve({ ...emptyProcess, cancelled: true });
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn(opts.cmd, opts.args, {
      cwd: opts.cwd, env: opts.env ?? process.env, detached: true, stdio: 'pipe',
    });
    const result = { ...emptyProcess, idleStalled: false };
    const pgid = child.pid ?? -1;
    let unregister: ReturnType<typeof registerGroup>;
    let settled = false;
    let inputFailed = false, overflow = false, lineOverflow = false, verifyGroupExit = false;
    let drainTimer: NodeJS.Timeout | undefined;
    let forceTimer: NodeJS.Timeout | undefined;
    // This is our own freshly detached group. A synchronous process inventory
    // on every cancellation would serialize parallel deadlines on a busy host.
    function terminate() {
      timers.stop();
      if (pgid <= 1 || settled || forceTimer) return;
      function signal(name: NodeJS.Signals) {
        try { process.kill(-pgid, name); }
        catch { child.kill(name); } // If the group disappeared, still signal the direct child.
      }
      signal('SIGTERM');
      forceTimer = setTimeout(() => { if (!settled) signal('SIGKILL'); }, 600);
    }
    const timers = deadlines(opts.timeoutMs, opts.idleStallMinutes, idle => {
      result.timedOut = true;
      result.idleStalled = idle;
      terminate();
    }, started);
    const onAbort = () => {
      result.cancelled = true;
      terminate();
    };
    opts.abortSignal?.addEventListener('abort', onAbort, { once: true });

    function capture(stream: Readable, key: 'stdout' | 'stderr', onLine?: (line: string) => void) {
      let pending = '', pendingBytes = 0, bytes = 0;
      stream.setEncoding('utf8').on('data', (chunk: string) => {
        if (overflow) return;
        timers.progress();
        if (opts.failOnOverflow && opts.captureLimit && (bytes += Buffer.byteLength(chunk)) > opts.captureLimit) {
          overflow = true;
          terminate();
          return;
        }
        result[key] += chunk;
        if (opts.captureLimit) result[key] = result[key].slice(-opts.captureLimit);
        if (!onLine) return;
        const parts = chunk.split('\n');
        for (const [index, part] of parts.entries()) {
          pendingBytes += Buffer.byteLength(part);
          if (pendingBytes > maxLineBytes) {
            overflow = lineOverflow = true;
            pending = '';
            terminate();
            return;
          }
          pending += part;
          if (index < parts.length - 1) {
            onLine(pending.replace(/\r$/, ''));
            pending = '';
            pendingBytes = 0;
          }
        }
      });
      return () => { if (pending) onLine?.(pending); };
    }
    const flushOut = capture(child.stdout, 'stdout', opts.onStdoutLine);
    const flushErr = capture(child.stderr, 'stderr', opts.onStderrLine);
    function finish(exitCode: number | null, signal: NodeJS.Signals | null) {
      if (settled) return;
      settled = true;
      clearTimeout(drainTimer);
      clearTimeout(forceTimer);
      timers.stop();
      opts.abortSignal?.removeEventListener('abort', onAbort);
      flushOut();
      flushErr();
      if (opts.stdin && (inputFailed || !child.stdin.writableFinished)) {
        if (exitCode === 0) exitCode = -1;
        result.stderr += '\nCould not deliver command input.';
      }
      if (lineOverflow) {
        result.lineOverflow = true;
        result.stderr += '\nProcess line exceeded byte limit.';
      }
      if (overflow && exitCode === 0) exitCode = -1;
      const done = () => resolve({ ...result, exitCode, signal, elapsedMs: Math.round(timers.elapsed()) });
      const cleanup = unregister?.() ?? (pgid > 1 && (result.cancelled || result.timedOut || verifyGroupExit) ? waitForGroupExit(pgid) : undefined);
      if (!cleanup) return done();
      cleanup.then(done, () => {
        result.stderr += '\nUnable to confirm managed process group cleanup.';
        result.cancelled = true;
        done();
      });
    }
    child.stdin.on('error', () => { inputFailed = true; });
    try { unregister = registerGroup(pgid); }
    catch {
      result.stderr += '\nUnable to register the managed process group.';
      onAbort();
    }
    child.stdin.end(result.cancelled ? undefined : opts.stdin);
    child.on('error', error => {
      result.stderr += '\nspawn error: ' + error.message;
      finish(-1, null);
    });
    child.on('exit', (code, signal) => {
      timers.stop();
      // A descendant in a different group may still hold the pipes open.
      // Let buffered output drain normally, but never depend on its close.
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, 100);
      // A detached group can outlive its leader, even after closing all pipes.
      // Do not let a background worker continue writing during verification.
      if (pgid <= 1) return;
      try { process.kill(-pgid, 'SIGKILL'); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EPERM') {
          // macOS can briefly report EPERM while the last member is in SZOMB state.
          // Confirm the group reaches ESRCH before settling instead of cancelling immediately.
          verifyGroupExit = true;
        } else if (code !== 'ESRCH') {
          result.stderr += '\nUnable to stop the managed process group.';
          result.cancelled = true;
        }
      }
    });
    child.on('close', finish);
  });
}

export async function withInterrupt<T>(work: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGHUP', interrupt);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try { return await work(controller.signal); }
  finally {
    process.off('SIGHUP', interrupt);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}
