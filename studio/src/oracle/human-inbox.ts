import { MAX_TEXT_INPUT_CHARS } from '../core/input-limits.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { redactSecrets } from '../core/codex-home.js';
import { checkedDirectory, readLocalJson, writeLocalFile } from '../core/safe-files.js';
import { findStep } from '../core/run-progress.js';
import type { RunStore } from '../core/store.js';
import { PendingQuestionSchema, type ArmId, type PendingQuestion, type RunState } from '../core/types.js';

export const ReplySchema = z.object({ answer: z.string().trim().min(1).max(MAX_TEXT_INPUT_CHARS) }).strict();
// Validate against the wire contract without losing Markdown indentation to a trim transform.
export const inboxQuestion = PendingQuestionSchema.extend({
  question: z.string().refine(text => PendingQuestionSchema.shape.question.safeParse(text).success),
});
type HumanRequest = Pick<PendingQuestion, 'question' | 'source'> & { isBlocking?: boolean };
export type HumanHandler = (request: HumanRequest, signal?: AbortSignal) => Promise<string>;
const listeners = new Map<string, () => void>();

function inbox(store: RunStore, runId: string) {
  return checkedDirectory(path.join(store.runDir(runId), 'human-inbox'), true)!;
}

// The web server and CLI may be separate local processes. The nonce identifies
// one pending question across retries, restarts of the UI, and simultaneous tabs.
export function submitReply(store: RunStore, runId: string, armId: ArmId, taskId: string, answer: string, expectedId?: string) {
  const state = store.loadState(runId);
  if (!state || !['running', 'grading'].includes(state.status)) return false;
  const task = findStep(state.arms[armId], taskId);
  if (task?.status !== 'awaiting_human') return false;
  const pending = inboxQuestion.safeParse(task.pendingQuestion);
  if (!pending.success || (expectedId !== undefined && pending.data.id !== expectedId)) return false;
  const text = redactSecrets(ReplySchema.parse({ answer }).answer);
  const dir = path.join(inbox(store, runId), pending.data.id);
  // Publish a complete, nonempty directory atomically. POSIX rename can
  // replace an empty legacy claim, but never another writer's answer.
  const temp = fs.mkdtempSync(path.join(path.dirname(dir), '.reply-'));
  const file = path.join(dir, 'answer.json');
  try {
    writeLocalFile(path.join(temp, 'answer.json'), JSON.stringify({ answer: text }), false);
    fs.renameSync(temp, dir);
  } catch (error) {
    if (['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  listeners.get(file)?.();
  return true;
}

export async function awaitHumanReply(store: RunStore, state: RunState, armId: ArmId, taskId: string,
  request: HumanRequest, signal?: AbortSignal, origin?: { phase: 'rework' }): Promise<string> {
  signal?.throwIfAborted();
  const task = findStep(state.arms[armId], taskId);
  if (!task || task.pendingQuestion) throw new Error('The task cannot accept another question.');
  const previous = task.status;
  const pending = inboxQuestion.parse({
    phase: origin?.phase ?? 'delivery',
    id: randomUUID(), source: request.source, question: redactSecrets(request.question), timestamp: new Date().toISOString(),
  });
  const file = path.join(inbox(store, state.runId), pending.id, 'answer.json');
  task.pendingQuestion = pending;
  task.status = 'awaiting_human';
  const notify = () => store.publishStepStatus(state, armId, task, { ...origin, pendingQuestion: task.pendingQuestion });
  try {
    notify();
    const answer = await new Promise<string>((resolve, reject) => {
      let fallback: NodeJS.Timeout;
      const stop = () => {
        clearInterval(fallback);
        listeners.delete(file);
        signal?.removeEventListener('abort', abort);
      };
      const abort = () => { stop(); reject(new Error('Human reply cancelled.')); };
      const check = () => {
        try {
          const value = ReplySchema.optional().parse(readLocalJson(file, 256 * 1024));
          if (!value) return;
          stop();
          resolve(redactSecrets(value.answer));
        } catch {
          stop();
          reject(new Error('Invalid or unsafe human reply.'));
        }
      };
      listeners.set(file, check);
      fallback = setInterval(check, 250);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      else check();
    });
    store.emitEvent(state.runId, 'human.reply', { ...origin, source: pending.source, questionId: pending.id }, armId, taskId);
    return answer;
  } finally {
    if (task.pendingQuestion?.id === pending.id) {
      delete task.pendingQuestion;
      task.status = previous;
      notify();
    }
  }
}
