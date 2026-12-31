import { TrackVersionSchema } from './catalog-schema.js';
import { isRecord, optionalJson } from './input.js';
import { safeIdPattern, sha256Pattern, unsafeProcessPath, uuidPattern } from './patterns.js';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafeId } from './tracks.js';
import { ArmIdSchema, ArmStatusSchema, ExecutionOptionsSchema, InterruptedUsageSchema, LaunchRequestSchema, OracleExchangeSchema,
  PauseReasonSchema, RunStatusSchema, TokenUsageSchema } from './types.js';
import { foregroundOwner, livePid } from './ownership-lock.js';
import { workerRecord } from './worker-channel.js';
import { checkedDirectory, FileReplaced, readLocalJson, withLocalFile, writeLocalFile } from './safe-files.js';
import { openPrivateOutput, redactValue } from './codex-home.js';
import { isTerminalRun, stepId, type RunStep } from './run-progress.js';
import type { ArmId, ArmRunState, OracleExchange, RunState, StudioEvent, TaskRunRecord } from './types.js';

const indexedConfig = LaunchRequestSchema.pick({ arms: true, cohortId: true, trial: true, trials: true, model: true }).strip();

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
function readLog<T>(file: string, parse: (value: unknown) => T | undefined, tail = 0,
  stop?: (entry: T, blockOffset: number) => boolean): T[] {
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
        if (!entry) continue;
        entries.push(entry);
        if (stop?.(entry, end + start) || (tail > 0 && entries.length >= tail)) return entries.reverse();
      }
    }
    return entries.reverse();
  }) ?? [];
}

export class RunStore extends EventEmitter {
  public readonly runsRoot: string;
  // The canonical checkout path identifies the run and arm even when a
  // checkpoint retry replaces the in-memory arm with a fresh object.
  private readonly traceRoots = new Map<string, string>();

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

  // Absolute trace operands refer to the checkout at recording time. Keep
  // that label off the live state and never use it for filesystem access.
  public traceRoot(arm: ArmRunState) {
    return this.traceRoots.get(arm.repoDir);
  }

  public saveState(state: RunState) {
    const arms = { ...state.arms };
    for (const [id, arm] of Object.entries(arms)) {
      // A full retry starts onboarding again and discards every previous trace.
      if (arm.status === 'pending' && arm.onboarding?.status === 'pending') this.traceRoots.delete(arm.repoDir);
      const recorded = this.traceRoot(arm);
      if (recorded) arms[id] = { ...arm, repoDir: recorded };
    }
    writeJsonAtomic(this.statePath(state.runId), { ...state, arms });
  }

  // Subscribers can immediately reload the announced status from another process.
  // Publish only the fields for this transition, never the entire mutable record.
  public publishRunStatus(state: RunState,
    details?: Partial<Pick<RunState, 'error' | 'hasVerdict'>> & { retryingArms?: ArmId[] }) {
    this.saveState(state);
    this.emitEvent(state.runId, 'run.status', {
      status: state.status, ...(state.pauseReason && { pauseReason: state.pauseReason }), ...details,
    });
  }

  public publishArmStatus(state: RunState, arm: ArmRunState,
    details?: Partial<Pick<ArmRunState, 'error' | 'exitReason' | 'pauseRequested' | 'pauseReason'>>) {
    this.saveState(state);
    this.emitEvent(state.runId, 'arm.status', { status: arm.status, ...details }, arm.armId);
  }

  public publishStepStatus(state: RunState, armId: ArmId, step: RunStep,
    details?: Partial<Pick<TaskRunRecord, 'attempt' | 'pendingQuestion' | 'elapsedMs' | 'usage' | 'oracleTurns' | 'error'>> & { phase?: 'rework' }) {
    this.saveState(state);
    this.emitEvent(state.runId, 'task.status', { status: step.status, ...details }, armId, stepId(step));
  }

  public loadState(runId: string): RunState | null {
    return this.stateRecord(runId) ?? null;
  }

  // A receipt acknowledges an accepted request even if a checkout later
  // becomes unusable. Only the matching POST may replay this snapshot.
  public recordedLaunch(keyHash: string) {
    for (const runId of this.runIds()) {
      const state = this.stateRecord(runId, keyHash);
      if (state) return state;
    }
  }

  // Only a valid, unpublished suite draft returns undefined. Corruption returns null.
  private stateRecord(runId: string, receiptKey?: string): RunState | null | undefined {
    const p = this.statePath(runId);
    try {
      let state: RunState | undefined;
      for (let retry = 0; ; retry++) {
        try { state = readLocalJson(p, Infinity) as RunState | undefined; break; }
        catch (error) {
          if (!(error instanceof FileReplaced) || retry >= 3) throw error;
        }
      }
      if (state?.runId !== runId || typeof state.createdAt !== 'string' || !Number.isFinite(Date.parse(state.createdAt))) return null;
      if (receiptKey !== undefined && state.launchReceipt?.keyHash !== receiptKey) return null;
      if (!RunStatusSchema.safeParse(state.status).success) return null;
      if (state.continuation !== undefined && !ExecutionOptionsSchema.strict().safeParse(state.continuation).success) return null;
      // Require the persisted execution fields consumed by Live and cost estimates.
      // Older profiles can omit newer optional policy fields.
      const { profile, optionalChecks } = state;
      if (typeof profile?.id !== 'string' || typeof profile.name !== 'string' ||
          typeof profile.owner?.model !== 'string' || typeof profile.router?.model !== 'string' ||
          !isRecord(profile.loopPolicy)) return null;
      const statuses = ['pending', 'skipped', 'completed'];
      if (!statuses.includes(optionalChecks?.rework) || !statuses.includes(optionalChecks?.handoffQa)) return null;
      // Never trust serialized absolute paths, especially after moving a run.
      const runDir = this.runDir(runId);
      state.codexHomeDir = path.join(runDir, '.codex-home');
      assertSafeId(state.trackId, 'track');
      TrackVersionSchema.parse(state.trackVersion);
      if (typeof state.trackDigest !== 'string' || !sha256Pattern.test(state.trackDigest)) return null;
      const arms = receiptKey === undefined ? indexedConfig.parse(state.config).arms :
        LaunchRequestSchema.shape.arms.parse(state.config.arms);
      if (receiptKey === undefined && state.trackTitle !== undefined && typeof state.trackTitle !== 'string') return null;
      if (!isRecord(state.arms) || Object.keys(state.arms).length !== arms.length) return null;
      const taskStatuses = ['pending', 'running', 'waiting_oracle', 'awaiting_human', 'passed', 'failed', 'cancelled'];
      for (const id of arms) {
        if (!Object.hasOwn(state.arms, id)) return null;
        const arm = state.arms[id];
        if (!isRecord(arm) || id !== arm.armId ||
            typeof arm.displayName !== 'string' || !arm.displayName.trim() ||
            typeof arm.paradigm !== 'string' || !ArmStatusSchema.safeParse(arm.status).success ||
            (arm.pauseRequested !== undefined && typeof arm.pauseRequested !== 'boolean') ||
            ((arm.status === 'paused' || arm.pauseReason !== undefined) && !PauseReasonSchema.safeParse(arm.pauseReason).success) ||
            (arm.interruptedUsage !== undefined && !InterruptedUsageSchema.safeParse(arm.interruptedUsage).success) ||
            (arm.maxTotalTokens !== undefined && !LaunchRequestSchema.shape.maxTotalTokens.safeParse(arm.maxTotalTokens).success) ||
            !isRecord(arm.onboarding) || !taskStatuses.includes(arm.onboarding.status) ||
            !Array.isArray(arm.tasks) || !arm.tasks.every(t =>
              isRecord(t) && typeof t.taskId === 'string' && !!t.taskId &&
              typeof t.title === 'string' && taskStatuses.includes(t.status))) return null;
        if (![arm.onboarding, ...arm.tasks].every(t => TokenUsageSchema.safeParse(t.usage).success)) return null;
        const recorded = arm.repoDir;
        arm.repoDir = path.join(runDir, 'arms', id, 'repo');
        if (typeof recorded === 'string' && recorded !== arm.repoDir && path.isAbsolute(recorded) &&
            !unsafeProcessPath.test(recorded) && path.normalize(recorded) === recorded &&
            recorded.endsWith('/' + runId + '/arms/' + id + '/repo')) this.traceRoots.set(arm.repoDir, recorded);
        else this.traceRoots.delete(arm.repoDir);
        if (receiptKey === undefined) checkedDirectory(arm.repoDir);
      }
      // A retry may publish the same suite with different member IDs.
      if (state.status === 'created' && state.suiteId) {
        const receipt = readLocalJson(this.suitePath(state.suiteId), suiteReceiptLimit);
        if (receipt === undefined) return;
        if (!isRecord(receipt) || receipt.suiteId !== state.suiteId || !Array.isArray(receipt.runIds) ||
            !receipt.runIds.length || !receipt.runIds.every(id => typeof id === 'string' && safeIdPattern.test(id))) return null;
        if (!receipt.runIds.includes(runId)) return;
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

  // Unlike the display list, destructive operations need positive evidence of inactivity.
  public runUsage(trackId?: string, local?: (id: string) => boolean) {
    let referenced = false;
    try {
      for (const id of this.runIds()) {
        const state = this.stateRecord(id);
        if (state === null) return { active: true, referenced: true };
        if (state && trackId && state.trackId !== trackId) continue;
        if (local?.(id) || foregroundOwner(this.runDir(id)) || livePid(workerRecord(this, id)?.pid ?? 0))
          return { active: true, referenced: true };
        if (!state) continue;
        referenced = true;
        if (!isTerminalRun(state)) return { active: true, referenced };
      }
    } catch {
      // An unsafe lock or unreadable workspace cannot prove the set is free.
      return { active: true, referenced: true };
    }
    return { active: false, referenced };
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

  // Start replay at a whole-line boundary at or before the desired sequence.
  public recentCursor(runId: string, tail: number) {
    let offset = 0;
    const events = readLog(this.eventsPath(runId), value => this.event(runId, value), tail, (_, start) => {
      offset = start;
      return false;
    });
    return { offset, seq: (events[0]?.seq ?? 1) - 1 };
  }

  public taskEvents(runId: string, armId: string, taskId: string) {
    return readLog(this.eventsPath(runId), value => {
      const event = this.event(runId, value);
      if (event?.armId === armId && event.taskId === taskId &&
          (event.type === 'task.route' || event.type === 'task.status')) return event;
    }, 0, e => e.type === 'task.status' && isRecord(e.payload) &&
      e.payload.status === 'running' && Number.isInteger(e.payload.attempt));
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

  public readOracleExchanges(run: string | RunState, armId?: string): OracleExchange[] {
    const runId = typeof run === 'string' ? run : run.runId;
    const armsDir = path.join(this.runDir(runId), 'arms');
    if (!checkedDirectory(armsDir)) return [];
    const state = typeof run === 'string' ? this.loadState(runId) : run;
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
