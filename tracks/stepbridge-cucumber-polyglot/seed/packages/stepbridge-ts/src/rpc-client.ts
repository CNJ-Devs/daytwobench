import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export const STEPBRIDGE_RPC_V1 = 'STEPBRIDGE_RPC_V1';

interface InFlightCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

export class LegacyRpcV1Bridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private inflight = new Map<number, InFlightCall>();
  private closed = false;
  private readonly repoRoot: string;

  constructor(repoRoot: string = DEFAULT_REPO_ROOT) {
    this.repoRoot = repoRoot;
  }

  private ensureWorker(): ChildProcessWithoutNullStreams {
    if (this.closed) {
      throw new Error('PyWorkerClient is closed');
    }
    if (this.child) return this.child;

    const pyRun = path.join(this.repoRoot, 'scripts', 'py-run.mjs');
    const worker = path.join(this.repoRoot, 'services', 'py-worker', 'worker.py');
    const child = spawn(process.execPath, [pyRun, worker], {
      cwd: this.repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    this.child = child;

    const rl = readline.createInterface({ input: child.stdout });
    this.rl = rl;
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: { id?: number; result?: Record<string, unknown>; error?: { code?: number; message?: string } };
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (typeof msg.id !== 'number') return;
      const entry = this.inflight.get(msg.id);
      if (!entry) return;
      this.inflight.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message ?? `RPC error ${msg.error.code ?? -1}`));
      } else {
        entry.resolve(msg.result ?? {});
      }
    });

    child.on('exit', (code) => {
      this.child = null;
      this.rl?.close();
      this.rl = null;
      const err = new Error(`Python worker exited with code ${code ?? 'null'}`);
      for (const entry of this.inflight.values()) entry.reject(err);
      this.inflight.clear();
    });

    return child;
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const child = this.ensureWorker();
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      this.inflight.set(id, { resolve, reject });
      child.stdin.write(payload, (err) => {
        if (err) {
          this.inflight.delete(id);
          reject(err);
        }
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.child;
    if (!child) return;
    this.rl?.close();
    this.rl = null;
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 2000);
      timer.unref();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
