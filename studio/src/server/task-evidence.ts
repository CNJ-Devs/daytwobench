import { isRecord, optionalJson } from '../core/input.js';
import path from 'node:path';
import { readLocalFile } from '../core/safe-files.js';
import { readVerdict } from '../core/bundle.js';
import { CatalogError } from '../core/packs.js';
import { MAX_TEXT_INPUT_CHARS } from '../core/input-limits.js';
import { attempted } from '../grader/horizon.js';
import { toolOutcome } from '../grader/task-traces.js';
import { taskDiff } from '../forge/inspect.js';
import { publicOutput } from '../core/public-output.js';
import type { RunStore } from '../core/store.js';
import type { TurnEntry } from '../core/analysis-model.js';

export function commandText(raw: unknown) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && raw.every(part => typeof part === 'string')) return raw.join(' ');
}

export function checkTaskRevision(revision: URLSearchParams, postCommit: string | null, verdictSha256?: string) {
  // Older run records may only have the digest in the verified report.
  if (revision.getAll('postCommit').some(value => value !== postCommit) ||
      (verdictSha256 !== undefined && revision.getAll('verdictSha256').some(value => value !== verdictSha256))) {
    throw new CatalogError('Task evidence changed. Reload the verdict.', 409, 'evidence_changed');
  }
}

export function taskEvidence(root: string, store: RunStore, runId: string, armId: string, taskId: string, kind: string,
  revision?: URLSearchParams) {
  const { report, state, dir } = readVerdict(root, runId);
  const task = state.arms[armId].tasks.find(t => t.taskId === taskId)!;
  // readVerdict verified this task history against the same publication.
  if (revision) checkTaskRevision(revision, task.postCommit, report.verdictSha256);
  const armDir = path.join(dir, 'arms', armId);
  if (kind === 'diff') {
    const { preCommit, postCommit } = report.provenance.taskCommits[armId].tasks[taskId];
    const diff = preCommit && postCommit ? taskDiff(armDir, preCommit, postCommit) : null;
    return publicOutput({ preCommit, postCommit, diff }, root);
  }
  const entries: TurnEntry[] = [];
  if (!attempted(task) && report.arms[armId]?.delivery.taskResults[taskId]?.status === 'not_reached') return { entries };
  let turn = 0, ended = false;
  function add(type: TurnEntry['type'], text: unknown, passed?: boolean, n = turn) {
    if (typeof text !== 'string' || !text.trim()) return;
    const limit = type === 'decision' ? MAX_TEXT_INPUT_CHARS * 2 + 1 : 16384;
    entries.push({ turn: Math.max(1, n), type, text: text.length > limit ? text.slice(0, limit) + '…' : text, passed });
  }
  const raw = readLocalFile(path.join(armDir, 'raw', taskId + '.jsonl'), 64 * 1024 * 1024);
  for (const line of raw?.split('\n') ?? []) {
    const event = optionalJson(line);
    if (!isRecord(event)) continue;
    // An explicit start and a preceding terminal event describe the same boundary.
    const interrupted = event.type === 'turn.failed' || event.type === 'turn.cancelled';
    const terminal = event.type === 'turn.completed' || interrupted;
    if (typeof event.controllerTurn === 'number' && Number.isSafeInteger(event.controllerTurn) && event.controllerTurn > 0) {
      turn = event.controllerTurn;
      ended = false;
    } else if (event.type === 'turn.started' || ((!turn || ended) && (terminal || event.type === 'item.completed'))) {
      turn++;
      ended = false;
    }
    if (terminal) ended = true;
    if (interrupted) {
      const detail = isRecord(event.error) ? event.error.message : undefined;
      add('failure', detail ?? event.message, false);
    }
    const item = event.item;
    if (event.type !== 'item.completed' || !isRecord(item)) continue;
    if (item.type === 'command_execution') add('command', commandText(item.command), toolOutcome(item));
    if (item.type === 'agent_message') add('agent', item.text);
    if (item.type === 'file_change' && Array.isArray(item.changes)) {
      for (const change of item.changes) add('file', change?.path, toolOutcome(item));
    }
  }
  if (!entries.some(e => e.type === 'agent')) add('agent', task.lastMessage, undefined, task.turns);
  if (task.error) add('failure', task.error, false, task.turns);
  // Retries can reuse the attempt number. The latest explicit start defines
  // the current delivery window, including resumes after an oracle question.
  for (const event of task.startedAt ? store.taskEvents(runId, armId, taskId) : []) {
    const p = event.payload;
    if (!isRecord(p)) continue;
    if (event.type === 'task.status' && ['passed', 'failed', 'cancelled'].includes(String(p.status))) break;
    if (event.type !== 'task.route' || (p.phase !== undefined && p.phase !== 'delivery') ||
        (p.attempt !== undefined && p.attempt !== task.attempt)) continue;
    if (typeof p.turn === 'number' && Number.isInteger(p.turn)) add('route', p.intent, undefined, p.turn);
  }
  for (const exchange of report.arms[armId]?.oracle?.exchanges ?? []) {
    if (exchange.taskId === taskId && exchange.phase !== 'rework') add('decision', exchange.question + '\n' + exchange.answer, undefined, exchange.turn);
  }
  return publicOutput({ entries: entries.sort((a, b) => a.turn - b.turn) }, root);
}
