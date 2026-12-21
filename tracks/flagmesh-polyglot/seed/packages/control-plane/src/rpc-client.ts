import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

interface PendingCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

export class EvaluatorRpcClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private closed = false;
  private readonly repoRoot: string;

  constructor(repoRoot: string = REPO_ROOT) {
    this.repoRoot = repoRoot;
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.closed) {
      throw new Error('EvaluatorRpcClient is closed');
    }
    if (this.child) return this.child;

    const pyRun = path.join(this.repoRoot, 'scripts', 'py-run.mjs');
    const worker = path.join(this.repoRoot, 'services', 'evaluator', 'worker.py');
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
      const call = this.pending.get(msg.id);
      if (!call) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        call.reject(new Error(msg.error.message ?? `RPC error ${msg.error.code ?? -1}`));
      } else {
        call.resolve(msg.result ?? {});
      }
    });

    child.on('exit', (code) => {
      this.child = null;
      this.rl?.close();
      this.rl = null;
      const err = new Error(`Evaluator worker exited with code ${code ?? 'null'}`);
      for (const call of this.pending.values()) call.reject(err);
      this.pending.clear();
    });

    return child;
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const child = this.ensureStarted();
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      child.stdin.write(payload, (err) => {
        if (err) {
          this.pending.delete(id);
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
