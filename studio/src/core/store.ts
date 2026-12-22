import { TrackVersionSchema } from './catalog-schema.js';
import { isRecord, optionalJson } from './input.js';
import { safeIdPattern, sha256Pattern, uuidPattern } from './patterns.js';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafeId } from './tracks.js';
import { ArmIdSchema, LaunchRequestSchema, OracleExchangeSchema } from './types.js';
import { checkedDirectory, readLocalJson, withLocalFile, writeLocalFile } from './safe-files.js';
import { openPrivateOutput, redactValue } from './codex-home.js';
import { stepId, type RunStep } from './run-progress.js';
import type { ArmId, ArmRunState, OracleExchange, RunState, StudioEvent, TaskRunRecord } from './types.js';

export const suiteReceiptLimit = 64 * 1024 * 1024;

export function writeJsonAtomic(filePath: string, data: unknown, limit?: number) {
  const json = JSON.stringify(redactValue(data), null, 2) + '\n';
  if (limit !== undefined && Buffer.byteLength(json) > limit) throw new Error('Receipt exceeds the storage limit.');
  writeLocalFile(filePath, json);
}

export function appendJsonl(filePath: string, obj: unknown) {
  const fd = openPrivateOutput(filePath, true);
  try { fs.writeFileSync(fd, JSON.stringify(redactValue(obj)) + '\n'); }
  finally { fs.closeSync(fd); }
}

// Work backward in whole UTF-8 lines. An interrupted record may span several
// blocks. Stop as soon as the requested number of valid entries is available.
function readLog<T>(file: string, parse: (value: unknown) => T | undefined, tail = 0): T[] {
  return withLocalFile(file, (fd, end) => {
    const entries: T[] = [];
    const parts: Buffer[] = [];
    while (end > 0) {
      const block = Buffer.allocUnsafe(Math.min(end, 16 * 1024));
      end -= block.length;
      if (fs.readSync(fd, block, 0, block.length, end) !== block.length) throw new Error('Log changed during read.');
      const start = end ? block.indexOf(10) : 0;
      if (start < 0) { parts.push(block); continue; }
      parts.push(block.subarray(start));
      const lines = Buffer.concat(parts.reverse()).toString('utf8').split('\n');
      parts.length = 0;
      if (start) parts.push(block.subarray(0, start));
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].trim()) continue;
        const value = optionalJson(lines[i]);
        if (value === undefined) continue;
        const entry = parse(value);
        if (entry) entries.push(entry);
        if (tail > 0 && entries.length >= tail) return entries.reverse();
      }
    }
    return entries.reverse();
  }) ?? [];
}

export class RunStore extends EventEmitter {
  public readonly runsRoot: string;

  constructor(runsRoot: string) {
    super();
    this.runsRoot = checkedDirectory(runsRoot, true)!;
    this.setMaxListeners(100);
  }

  public runDir(runId: string): string {
    assertSafeId(runId, 'run');
    const root = path.join(this.runsRoot, runId);
    checkedDirectory(root);
    return root;
  }

  public statePath(runId: string): string {
    return path.join(this.runDir(runId), 'state.json');
  }

  public eventsPath(runId: string): string {
    return path.join(this.runDir(runId), 'events.jsonl');
  }

  public oracleLogPath(runId: string, armId: string, taskId: string): string {
    ArmIdSchema.parse(armId);
    assertSafeId(taskId, 'track');
    return path.join(this.runDir(runId), 'arms', armId, 'oracle', `${taskId}.jsonl`);
  }

  public suitePath(id: string) {
    if (!uuidPattern.test(id)) throw new Error('Invalid suite ID.');
    return path.join(path.dirname(this.runsRoot), 'suites', id + '.json');
  }

  public saveState(state: RunState) {
    writeJsonAtomic(this.statePath(state.runId), state);
  }

  // Subscribers can immediately reload the announced status from another process.
  // Publish only the fields for this transition, never the entire mutable record.
  public publishRunStatus(state: RunState,
    details?: Partial<Pick<RunState, 'error' | 'hasVerdict'>> & { retryingArms?: ArmId[] }) {
    this.saveState(state);
    this.emitEvent(state.runId, 'run.status', { status: state.status, ...details });
  }

  public publishArmStatus(state: RunState, arm: ArmRunState, details?: Partial<Pick<ArmRunState, 'error' | 'exitReason'>>) {
    this.saveState(state);
    this.emitEvent(state.runId, 'arm.status', { status: arm.status, ...details }, arm.armId);
  }

  public publishStepStatus(state: RunState, armId: ArmId, step: RunStep,
    details?: Partial<Pick<TaskRunRecord, 'attempt' | 'pendingQuestion' | 'elapsedMs' | 'usage' | 'oracleTurns' | 'error'>> & { phase?: 'rework' }) {
    this.saveState(state);
    this.emitEvent(state.runId, 'task.status', { status: step.status, ...details }, armId, stepId(step));
  }

  public loadState(runId: string): RunState | null {
    const p = this.statePath(runId);
    try {
      const state = readLocalJson(p, Infinity) as RunState | undefined;
      if (state?.runId !== runId || typeof state.createdAt !== 'string' || !Number.isFinite(Date.parse(state.createdAt))) return null;
      // A new suite becomes visible as a whole when its queue receipt is published.
      // Finished evidence remains portable without a queue or control plane.
      if (state.status === 'created' && state.suiteId) {
        const receipt = readLocalJson(this.suitePath(state.suiteId), 64 * 1024 * 1024);
        if (!isRecord(receipt) || receipt.suiteId !== state.suiteId ||
            !Array.isArray(receipt.runIds) || !receipt.runIds.includes(runId)) return null;
      }
      // Never trust serialized absolute paths, especially after moving a run.
      const runDir = this.runDir(runId);
      state.codexHomeDir = path.join(runDir, '.codex-home');
      assertSafeId(state.trackId, 'track');
      TrackVersionSchema.parse(state.trackVersion);
      if (typeof state.trackDigest !== 'string' || !sha256Pattern.test(state.trackDigest)) return null;
      const arms = LaunchRequestSchema.shape.arms.parse(state.config.arms);
      if (!isRecord(state.arms) || Object.keys(state.arms).length !== arms.length) return null;
      for (const id of arms) {
        if (!Object.hasOwn(state.arms, id)) return null;
        const arm = state.arms[id];
        if (id !== arm.armId || !isRecord(arm.onboarding) || !Array.isArray(arm.tasks) || !arm.tasks.every(isRecord)) return null;
        arm.repoDir = path.join(runDir, 'arms', id, 'repo');
        checkedDirectory(arm.repoDir);
      }
      return state;
    } catch {
      // Unreadable state cannot be listed or used as proof of ownership.
      return null;
    }
  }

  public runIds() {
    if (!fs.existsSync(this.runsRoot)) return [];
    return fs.readdirSync(this.runsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && safeIdPattern.test(entry.name)).map(entry => entry.name);
  }

  public listRuns(): RunState[] {
    return this.runIds().map(id => this.loadState(id)).filter((state): state is RunState => !!state)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public emitEvent(runId: string, type: StudioEvent['type'], payload: unknown, armId?: string, taskId?: string): StudioEvent {
    // A controller can regain ownership after a detached worker has appended events.
    const nextSeq = (this.readEvents(runId, 1)[0]?.seq ?? 0) + 1;
    if (!Number.isSafeInteger(nextSeq)) throw new Error('Invalid event sequence.');
    const ev: StudioEvent = {
      seq: nextSeq,
      runId,
      ts: new Date().toISOString(),
      type,
      armId,
      taskId,
      payload: redactValue(payload),
    };
    appendJsonl(this.eventsPath(runId), ev);
    this.emit(`run:${runId}`, ev);
    this.emit('event', ev);
    return ev;
  }

  public readEvents(runId: string, tail = 200): StudioEvent[] {
    return readLog(this.eventsPath(runId), value => this.event(runId, value), tail);
  }

  private event(runId: string, value: unknown) {
    const event = value as StudioEvent | null;
    if (event?.runId === runId && Number.isSafeInteger(event.seq) && event.seq > 0 &&
        typeof event.type === 'string' && typeof event.ts === 'string') return event;
  }

  // A reconnect may be arbitrarily far behind. Keep a byte cursor and stop
  // at a complete record so polling never skips an unfinished append.
  public replayEvents(runId: string, after: number, offset: number, send: (event: StudioEvent) => boolean) {
    return withLocalFile(this.eventsPath(runId), (fd, end) => {
      if (offset === end) return { offset, more: false };
      if (offset > end) offset = 0;
      const block = Buffer.allocUnsafe(64 * 1024);
      const parts: Buffer[] = [];
      let count = 0;
      for (let pos = offset; pos < end;) {
        const size = fs.readSync(fd, block, 0, Math.min(end - pos, block.length), pos);
        if (!size) throw new Error('Log changed during read.');
        let start = 0;
        for (let i = 0; i < size; i++) {
          if (block[i] !== 10) continue;
          parts.push(block.subarray(start, i));
          const row = this.event(runId, optionalJson(Buffer.concat(parts).toString('utf8')));
          parts.length = 0;
          start = i + 1;
          offset = pos + start;
          if (row && row.seq > after) {
            after = row.seq;
            if (!send(row) || ++count >= 250) return { offset, more: offset < end };
          }
        }
        pos += size;
        if (pos - offset > 64 * 1024 * 1024) throw new Error('Oversized event record.');
        if (start < size) parts.push(Buffer.from(block.subarray(start, size)));
      }
      return { offset, more: false };
    });
  }

  public recordOracleExchange(ex: OracleExchange) {
    appendJsonl(this.oracleLogPath(ex.runId, ex.armId, ex.taskId), ex);
    this.emitEvent(ex.runId, 'oracle.qa', ex, ex.armId, ex.taskId);
  }

  public readOracleExchanges(runId: string, armId?: string): OracleExchange[] {
    const armsDir = path.join(this.runDir(runId), 'arms');
    if (!checkedDirectory(armsDir)) return [];
    const state = this.loadState(runId);
    const targetArms = armId ? [armId] : fs.readdirSync(armsDir);
    const out: OracleExchange[] = [];
    for (const a of targetArms) {
      if (!ArmIdSchema.safeParse(a).success) continue;
      // A retry publishes its reset before archiving the old suffix. A crash in
      // that window must not turn an unreached task into a clarification.
      const reset = state?.resumedFrom?.some(r => r.armId === a) ? state.arms[a] : undefined;
      const reached = reset && new Set(reset.tasks.filter(t => t.startedAt || t.preCommit || t.postCommit).map(t => t.taskId));
      if (reset?.startedAt || reset?.onboarding.postCommit) reached?.add('onboarding');
      const oDir = path.join(armsDir, a, 'oracle');
      if (!checkedDirectory(oDir)) continue;
      for (const f of fs.readdirSync(oDir).sort()) {
        if (!f.endsWith('.jsonl')) continue;
        if (reached && !reached.has(f.slice(0, -'.jsonl'.length))) continue;
        const exchanges = readLog(path.join(oDir, f), value => {
          const parsed = OracleExchangeSchema.safeParse(value);
          if (!parsed.success) return;
          const row = parsed.data;
          if (row.runId === runId && row.armId === a && row.taskId + '.jsonl' === f) return row;
        });
        for (const row of exchanges) out.push(row);
      }
    }
    return out.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }
}
