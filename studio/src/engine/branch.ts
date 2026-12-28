import { describe, DiagnosticError } from '../core/diagnostics.js';
import { redactSecrets, unchangedByRedaction } from '../core/codex-home.js';
import { withSetWrite } from '../core/catalog.js';
import { sha256Pattern } from '../core/patterns.js';
import { sameTrack } from '../core/track-identity.js';
import { clearedGate, initialChecks, matchesTaskSequence } from '../core/run-progress.js';
import { TaskIdSchema } from '../core/catalog-schema.js';
import { MAX_TEXT_INPUT_CHARS } from '../core/input-limits.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ArmIdSchema, OracleExchangeSchema, RunConfigSchema, type RunState, type ArmRunState, type PendingQuestion } from '../core/types.js';
import { inboxQuestion } from '../oracle/human-inbox.js';
import { attempted } from '../grader/horizon.js';
import { engineIdentity } from '../core/release-info.js';
import { canonical, profileDigest, rememberExecution } from '../core/provenance.js';
import { MetricNames } from '../grader/metrics.js';
import { readVerdict } from '../core/bundle.js';
import { isRecord, optionalJson } from '../core/input.js';
import { readLocalFile, writeLocalFile } from '../core/safe-files.js';
import { displayPath, publicOutput } from '../core/public-output.js';
import { hashDir, hashBuffer, seedDigest } from '../core/hash.js';
import { ProfileSchema } from '../core/profiles.js';
import { runModel, saveModels } from '../core/models.js';
import { CatalogError } from '../core/packs.js';
import { workerRecord } from '../core/worker-channel.js';
import { foregroundOwner, livePid, locked } from '../core/ownership-lock.js';
import { saveHarness, runHarness } from '../core/harness-registry.js';
import { loadExamManifest } from '../gate/exam-gate.js';
import { runAdapter, requireReadyAdapters } from '../adapters/registry.js';
import { isWorkflowAdapter, snapshotWorkflow } from '../adapters/declarative.js';
import { customRoot } from '../core/catalog.js';
import { checkPinned } from './compat-check.js';
import { checkProtectedFiles } from './task-runtime.js';
import { pendingArm, pendingRun, pendingTask, restorePrefix, verifiedPrefix, type ResumePoint } from './checkpoint.js';
import { decisionText, readBranchDecision } from './branch-decision.js';
import type { ArmAdapter } from '../adapters/base.js';
import type { BenchOrchestrator } from './orchestrator.js';

export const parentDigest = (state: RunState) => hashBuffer(canonical(state));

// The store validates the original checkout label when loading a relocated run.
function decisionRoots(studio: BenchOrchestrator, runId: string, arm: ArmRunState) {
  const recorded = studio.store.traceRoot(arm);
  const suffix = '/runs/' + runId + '/arms/' + arm.armId + '/repo';
  return [studio.studioRoot, studio.tracksRoot, studio.workflows.external ?? undefined, customRoot(studio.studioRoot),
    recorded?.endsWith(suffix) ? recorded.slice(0, -suffix.length) : undefined];
}

// Resolve once per task from the same delivery history for the preview and the locked branch.
export function branchTargets(studio: BenchOrchestrator, state: RunState,
  exchanges = studio.store.readOracleExchanges(state)) {
  const latest = new Map(exchanges.filter(e => e.phase !== 'rework').map(e => [e.armId + '/' + e.taskId, e]));
  const unanswered = new Map<string, PendingQuestion>();
  const repairs = new Set<string>();
  // A cancelled question disappears from the inbox. Stream the timeline without retaining command output.
  let offset = 0, after = 0, grading = false;
  for (;;) {
    const batch = studio.store.replayEvents(state.runId, after, offset, event => {
      after = event.seq;
      const data = event.payload;
      if (!isRecord(data)) return true;
      if (event.type === 'run.status') {
        grading = data.status === 'grading';
        if (Array.isArray(data.retryingArms)) {
          for (const key of unanswered.keys()) if (data.retryingArms.includes(key.split('/')[0])) unanswered.delete(key);
        }
      }
      if (!event.armId || !event.taskId) return true;
      const repair = data.phase === 'rework' || (!data.phase && grading);
      const key = event.armId + '/' + event.taskId;
      if (event.type === 'task.status' && data.pendingQuestion) {
        const pending = inboxQuestion.parse(data.pendingQuestion);
        if (repair || pending.phase === 'rework') repairs.add(pending.id);
        else unanswered.set(key, pending);
      } else if (!repair && (event.type === 'oracle.qa' ||
          event.type === 'human.reply' && data.questionId === unanswered.get(key)?.id ||
          event.type === 'task.status' && data.status === 'running' && 'attempt' in data)) unanswered.delete(key);
      return true;
    });
    if (!batch?.more) break;
    offset = batch.offset;
  }
  const reset = new Set(state.resumedFrom?.map(entry => entry.armId));
  return Object.values(state.arms).flatMap(arm => arm.tasks.map(task => {
    const { armId } = arm;
    const key = armId + '/' + task.taskId;
    const live = task.pendingQuestion;
    // State is saved before the retry event. The old timeline can still end
    // with a pending question from a task this attempt has never reached.
    if (reset.has(armId) && !attempted(task)) unanswered.delete(key);
    // Legacy rework borrowed a merged step without tagging the pending object.
    const pending = live && !repairs.has(live.id) && (live.phase === 'delivery' || !live.phase && !task.postCommit)
      ? live : unanswered.get(key);
    const prior = pending ? undefined : latest.get(key);
    const question = pending?.question ?? prior?.question ?? task.title;
    const questionSha256 = prior?.questionSha256 ?? hashBuffer(redactSecrets(question.trimEnd()));
    const display = displayPath(question.trimEnd(), decisionRoots(studio, state.runId, arm)).slice(0, MAX_TEXT_INPUT_CHARS);
    return { armId, taskId: task.taskId, question: display, questionSha256,
      answer: prior?.answer, unanswered: !!pending, ...(!pending && !prior && { ticket: true }) };
  }));
}

export const branchOptions = z.object({
  expectedQuestionSha256: z.string().regex(sha256Pattern).optional(),
  expectedParentDigest: z.string().regex(sha256Pattern).optional(),
  armId: ArmIdSchema, fromTaskId: TaskIdSchema, decisionOverride: decisionText.optional(),
}).strict();
type BranchOptions = z.input<typeof branchOptions>;
function requireBranch(value: unknown, message = 'A verified checkpoint immediately before this task is required.'): asserts value {
  if (!value) throw new CatalogError(message, 409);
}

function requireInactive(studio: BenchOrchestrator, source: RunState) {
  const record = workerRecord(studio.store, source.runId);
  const busy = foregroundOwner(studio.store.runDir(source.runId)) || studio.isActive(source.runId) || (record && livePid(record.pid));
  requireBranch(!busy && source.status !== 'created', 'Wait for the source run to stop before branching.');
}

// Branches and isolated replays start at exactly the same verified boundary.
export function taskSource(studio: BenchOrchestrator, parent: RunState, armId: string, taskId: string) {
  const track = studio.trackDir(parent.trackId);
  const manifest = loadExamManifest(track);
  requireBranch(sameTrack(parent, { ...manifest, trackDigest: hashDir(track) }) &&
    (!parent.seedIdentity || parent.seedIdentity === seedDigest(path.join(track, manifest.seedDir))),
    'Restore the original evaluation set before branching.');
  const source = parent.arms[armId];
  const index = manifest.tasks.findIndex(t => t.id === taskId);
  requireBranch(index >= 0 && matchesTaskSequence(source, manifest));
  const point = verifiedPrefix(source, index);
  requireBranch(!source.tasks[index].preCommit || source.tasks[index].preCommit === point.postCommit);
  requireBranch(parent.modelPins && parent.profile, 'The run is missing its model or profile snapshot.');
  const saved = parent.hasVerdict ? readVerdict(studio.studioRoot, parent.runId) : undefined;
  if (saved) {
    const proof = saved.report.provenance;
    const { disabledMetrics: original, ...launch } = parent.config;
    const { disabledMetrics, autoGrade: recordedAuto, ...recorded } = proof.config;
    const excluded = MetricNames.optional().safeParse(disabledMetrics);
    const pins = Object.fromEntries(proof.models.map(m => [m.id, m.sha256]));
    requireBranch(canonical(saved.state) === canonical(parent) && proof.track.sha256 === parent.trackDigest &&
      canonical(recorded) === canonical(launch) && excluded.success &&
      (recordedAuto === undefined || (parent.autoGrade === false && recordedAuto === false)) &&
      (original ?? []).every(id => excluded.data?.includes(id)) && profileDigest(parent.profile) === proof.profile.sha256 &&
      canonical(pins) === canonical(parent.modelPins) && proof.harness === parent.harness &&
      proof.harnessDigest === parent.harnessDigest && proof.harnessRuntimeDigest === parent.harnessRuntimeDigest,
    'The source state no longer matches its verdict.');
    const pin = parent.workflowPins?.[armId];
    if (pin) requireBranch(proof.workflows.find(w => w.id === armId)?.sha256 === pin);
  }

  const from = studio.store.runDir(parent.runId);
  function snapshot(dir: string, adapter: ArmAdapter, modelPins?: RunState['modelPins']) {
    return {
      ...pendingRun(dir, manifest), trackDigest: parent.trackDigest, seedIdentity: parent.seedIdentity,
      ...saveHarness(dir, runHarness(from, parent)), harnessRuntimeDigest: parent.harnessRuntimeDigest,
      harnessVersion: parent.harnessVersion, agentTransport: parent.agentTransport,
      workflowPins: isWorkflowAdapter(adapter) ? { [adapter.id]: snapshotWorkflow(adapter, dir) } : {},
      modelPins: modelPins ?? saveModels(dir, Object.keys(parent.modelPins).map(k => runModel(from, parent, k))),
    };
  }
  return { source, index, manifest, point, verdict: saved?.report, snapshot };
}

// Rebase only path-bearing trace fields. Preserve malformed evidence for the
// grader, and never treat a sibling checkout or a parent traversal as local.
function inheritTrace(raw: string, repo: string, target: string) {
  const prefix = repo + '/';
  const encoded = JSON.stringify(repo).slice(1, -1);
  const rebase = (file: unknown) => typeof file === 'string' && file.startsWith(prefix) && !file.split('/').includes('..')
    ? target + file.slice(repo.length) : file;
  return raw.split('\n').map(line => {
    if (!line.includes(encoded)) return line;
    let event;
    try { event = JSON.parse(line); } catch { return line; }
    const item = event?.item;
    if (item?.type === 'file_read') item.path = rebase(item.path);
    else if (item?.type === 'file_change' && Array.isArray(item.changes)) {
      for (const change of item.changes) if (change?.path) change.path = rebase(change.path);
    } else if (item?.type === 'command_execution' && typeof item.command === 'string') {
      item.command = item.command.replaceAll(repo, (value: string, offset: number, cmd: string) =>
        (!offset || /[\s"'=;(:,]/.test(cmd[offset - 1])) && /^["']?\//.test(cmd.slice(offset + value.length))
          ? target : value);
    } else return line;
    return JSON.stringify(event);
  }).join('\n');
}

// Never copy the checkout, writable Forge state, private homes, annotations,
// recovery attempts, grading output or any later task into the new run.
function inheritPrefix(studio: BenchOrchestrator, parent: RunState, state: RunState, source: ArmRunState, point: ResumePoint,
  verdict: ReturnType<typeof taskSource>['verdict']) {
  const { store } = studio;
  const runDir = store.runDir(state.runId), armId = source.armId;
  const from = path.dirname(source.repoDir), repoDir = state.arms[armId].repoDir;
  const to = path.dirname(repoDir);
  // Use the serialized location as a trace label only. Never open a recorded path.
  const old = store.traceRoot(source);
  const roots = decisionRoots(studio, parent.runId, source);
  restorePrefix({ studioRoot: studio.studioRoot, runDir, armDir: to, repoDir, isolationMode: state.isolationMode }, source, point);
  const inherited = [{ ...source.onboarding, taskId: 'onboarding' }, ...source.tasks.slice(0, point.count)];
  for (const task of inherited) {
    const id = task.taskId;
    for (const [relative, digest] of [
      ['checkpoints/forge-after-' + id + '.json', task.checkpointSha256],
      ['prompts/' + id + '.txt', task.promptSha256],
      ['raw/' + id + '.jsonl', null], ['last/' + id + '.md', null],
    ] as const) {
      const data = readLocalFile(path.join(from, relative));
      if (digest || relative.startsWith('checkpoints/')) requireBranch(data && hashBuffer(data) === digest);
      if (data === undefined) continue;
      let copy = data;
      if (relative.startsWith('raw/')) {
        copy = inheritTrace(data, source.repoDir, repoDir);
        if (old) copy = inheritTrace(copy, old, repoDir);
      }
      writeLocalFile(path.join(to, relative), copy);
    }
    const log = readLocalFile(store.oracleLogPath(parent.runId, armId, id));
    if (log || verdict) {
      const records = (log ?? '').split(/\r?\n/).flatMap((line, index, lines) => {
        if (!line) return [];
        let raw: unknown;
        try { raw = JSON.parse(line); }
        catch (error) {
          if (index === lines.length - 1) return []; // Interrupted append without a newline.
          // A later append may have separated a torn repair from the next complete record.
          // Never excuse a complete but invalid or misattributed exchange.
          const next = optionalJson(lines[index + 1]);
          const truncated = error instanceof SyntaxError && (/unexpected end|unterminated/i.test(error.message) ||
            error.message.includes('position ' + line.length + ' '));
          if (truncated && /^\s*\{/.test(line) && isRecord(next) &&
              (next.phase === 'rework' || /"phase"\s*:\s*"rew(?:o(?:r(?:k"?)?)?)?$/.test(line))) return [];
          throw error;
        }
        const ex = OracleExchangeSchema.parse(raw);
        requireBranch(ex.armId === armId && ex.taskId === id && ex.runId === parent.runId);
        return ex.phase === 'rework' ? [] : [ex];
      });
      if (verdict) {
        const expected = verdict.arms[armId].oracle.exchanges.filter(ex => ex.taskId === id && ex.phase !== 'rework');
        requireBranch(canonical(publicOutput(records, roots)) === canonical(expected),
          'Delivery exchanges do not match the saved verdict. Restore the original decision logs.');
      }
      if (records.length) writeLocalFile(store.oracleLogPath(state.runId, armId, id),
        records.map(ex => JSON.stringify({ ...ex, runId: state.runId })).join('\n') + '\n');
    }
  }
  const tasks = new Set(inherited.map(t => t.taskId));
  // Older event logs lack explicit phases. Keep the status fallback for them.
  const starts = new Map<string, number>();
  let grading = false;
  const events = store.readEvents(parent.runId, 0).filter(e => {
    if (e.runId !== parent.runId) return false;
    const data = e.payload && typeof e.payload === 'object' ? e.payload : {};
    if (e.type === 'run.status' && 'status' in data) grading = data.status === 'grading';
    if (grading || e.armId !== armId || e.type === 'grade.progress' || ('phase' in data && data.phase === 'rework')) return false;
    // Retry archives transcripts but leaves the run-wide event log intact.
    if (e.type === 'arm.status' && 'status' in data && data.status === 'onboarding') starts.set('onboarding', e.seq);
    if (!e.taskId || !tasks.has(e.taskId)) return false;
    if (e.type === 'task.status' && 'status' in data && data.status === 'running' && 'attempt' in data) {
      starts.set(e.taskId, e.seq);
    }
    return true;
  });
  const retained = events.filter(e => e.seq >= (starts.get(e.taskId!) ?? 0));
  if (retained.length) writeLocalFile(store.eventsPath(state.runId), retained.map((event, i) => {
    const payload = event.payload && typeof event.payload === 'object' && 'runId' in event.payload ?
      { ...event.payload, runId: state.runId } : event.payload;
    return JSON.stringify({ ...event, runId: state.runId, seq: i + 1, payload });
  }).join('\n') + '\n');
}

// State is published last. Until that atomic write the new directory cannot
// appear in discovery, and every failure removes only this attempt's files.
export async function createBranch(studio: BenchOrchestrator, runId: string, input: BranchOptions) {
  return (await reserveBranch(studio, runId, input)).state;
}

// The child state is the receipt. Publish it under the parent's lock before
// dispatch, so a concurrent request or a restart can only replay that child.
export async function reserveBranch(studio: BenchOrchestrator, runId: string, input: unknown,
  key?: string, preflight?: (parent: RunState) => void) {
  const { store } = studio;
  const body = branchOptions.parse(input);
  if (!store.loadState(runId)) throw new CatalogError(describe('error.runMissing'), 404, 'error.runMissing');
  const receipt = key ? { keyHash: hashBuffer('branch/' + runId + '/' + key.toLowerCase()), inputHash: hashBuffer(canonical(body)) } : undefined;
  return locked(path.join(store.runDir(runId), '.owner.lock'), async () => {
    const parent = store.loadState(runId);
    requireBranch(parent, 'Choose an existing workflow with Local Forge history.');
    const id = parent.trackId + '-branch-' + (receipt?.keyHash.slice(0, 32) ?? randomUUID());
    requireBranch(unchangedByRedaction(id), 'The branch identifier conflicts with a local credential.');
    const dir = store.runDir(id);
    if (receipt && fs.lstatSync(store.statePath(id), { throwIfNoEntry: false })) {
      const state = store.loadState(id);
      if (state?.branchedFrom?.runId !== runId || state.launchReceipt?.keyHash !== receipt.keyHash ||
          state.launchReceipt.inputHash !== receipt.inputHash) throw new DiagnosticError('error.requestConflict');
      return { state, created: false };
    }
    requireBranch(!body.expectedParentDigest || body.expectedParentDigest === parentDigest(parent),
      'The source run changed. Review it before branching.');
    preflight?.(parent);
    // Only the holder of this parent lock can prepare the deterministic child.
    // A published (even unreadable) state or an ownership record is never a draft.
    if (receipt && fs.existsSync(dir)) {
      const draftFiles = new Set(['arms', 'models', 'workflows', 'harness.json', 'branch-decision.json', 'branch-decisions', 'events.jsonl']);
      requireBranch(!studio.isActive(id) && fs.readdirSync(dir).every(f => draftFiles.has(f) || /^\.write-[a-f0-9-]{36}$/.test(f)),
        'Cannot replace an owned or published branch.');
      fs.rmSync(dir, { recursive: true });
    }
    return { state: await branchUnderLock(studio, parent, body, id, receipt), created: true };
  });
}

async function branchUnderLock(studio: BenchOrchestrator, parent: RunState, input: BranchOptions, id: string,
  launchReceipt?: RunState['launchReceipt']) {
  const { armId, fromTaskId, decisionOverride } = input;
  const { store, studioRoot: root } = studio;
  const { runId } = parent;
  requireBranch(parent.config.arms.includes(armId), 'Choose an existing workflow with Local Forge history.');
  requireInactive(studio, parent);
  requireBranch(clearedGate(parent), 'The source run did not clear its evaluation set gate.');
  const { manifest, source, point, index, verdict, snapshot } = taskSource(studio, parent, armId, fromTaskId);
  const target = decisionOverride || input.expectedQuestionSha256
    ? branchTargets(studio, parent).find(t => t.armId === armId && t.taskId === fromTaskId) : undefined;
  requireBranch(!input.expectedQuestionSha256 || input.expectedQuestionSha256 === target?.questionSha256,
    'The question changed. Review it before branching.');
  const parentDir = store.runDir(runId);
  const adapter = runAdapter(armId, parentDir, parent.workflowPins);
  const config = RunConfigSchema.parse({ ...parent.config, arms: [armId], concurrency: 1,
    cohortId: undefined, trial: undefined, trials: undefined });
  const profile = ProfileSchema.parse(parent.profile);
  const dir = store.runDir(id);
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    const repoDir = path.join(dir, 'arms', armId, 'repo');
    const state: RunState = {
      runId: id, launchReceipt, ...snapshot(dir, adapter), config, profile, isolationMode: config.isolationMode,
      autoGrade: parent.autoGrade,
      originalEngineDigest: parent.originalEngineDigest, originalReleaseId: parent.originalReleaseId, execution: parent.execution,
      pricing: parent.pricing, customModels: parent.customModels,
      branchedFrom: { runId, armId, fromTaskId, decisionOverrideApplied: Boolean(decisionOverride) },
      sourceVerdictSha256: verdict?.verdictSha256,
      optionalChecks: initialChecks(config),
      arms: { [armId]: pendingArm(armId, source, repoDir,
        [...source.tasks.slice(0, index), ...manifest.tasks.slice(index).map(pendingTask)], source) },
      gateStatus: parent.gateStatus,
    };
    rememberExecution(state, engineIdentity());
    state.releaseId = state.execution!.releaseId;
    checkPinned(studio, state, manifest, [armId]);
    await studio.checkPinnedTools(state);
    requireReadyAdapters(root, [armId], () => runAdapter(armId, dir, state.workflowPins), config.isolationMode);
    for (const { taskId } of source.tasks.slice(0, index)) {
      const data = readBranchDecision(store, parent, armId, taskId)?.bytes;
      if (!data) continue;
      (state.inheritedDecisionHashes ??= {})[taskId] = hashBuffer(data);
      writeLocalFile(path.join(dir, 'branch-decisions', taskId + '.json'), data);
    }
    inheritPrefix(studio, parent, state, source, point, verdict);
    checkProtectedFiles(state, manifest, armId, fromTaskId, repoDir);
    if (decisionOverride && target) {
      const { question, questionSha256 } = target;
      const data = JSON.stringify({ question, questionSha256, answer: decisionOverride }) + '\n';
      state.branchDecisionSha256 = hashBuffer(data);
      writeLocalFile(path.join(dir, 'branch-decision.json'), data);
    }
    withSetWrite(root, () => {
      requireInactive(studio, parent);
      requireBranch(canonical(store.loadState(runId)) === canonical(parent), 'The source run changed while branching.');
      const track = studio.trackDir(parent.trackId);
      requireBranch(hashDir(track) === parent.trackDigest &&
        (!parent.seedIdentity || seedDigest(path.join(track, manifest.seedDir)) === parent.seedIdentity),
        'The evaluation set changed while branching.');
      store.saveState(state);
    });
    return state;
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
