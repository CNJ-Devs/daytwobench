import { MAX_TEXT_INPUT_CHARS } from '../core/input-limits.js';
import { multilineControl, sha256Pattern, taskIdPattern } from '../core/patterns.js';
import path from 'node:path';
import { z } from 'zod';
import { hashBuffer } from '../core/hash.js';
import { readLocalFile } from '../core/safe-files.js';
import { safeText } from '../core/profiles.js';
import { redactSecrets } from '../core/codex-home.js';
import { emptyUsage, type RunState } from '../core/types.js';
import type { RunStore } from '../core/store.js';

export const decisionText = z.string().trim().min(1).max(MAX_TEXT_INPUT_CHARS)
  .refine(s => !multilineControl.test(s) && safeText(s) && redactSecrets(s) === s,
    'Omit local paths, credentials and control characters from the decision.');
const decision = z.object({ question: z.string().min(1).max(MAX_TEXT_INPUT_CHARS),
  questionSha256: z.string().regex(sha256Pattern).optional(), answer: decisionText }).strict();

export function readBranchDecision(store: RunStore, state: RunState, armId: string, taskId: string) {
  const origin = state.branchedFrom;
  if (!origin || origin.armId !== armId || !taskIdPattern.test(taskId)) return;
  const direct = origin.fromTaskId === taskId;
  if (direct ? !origin.decisionOverrideApplied : !Object.hasOwn(state.inheritedDecisionHashes ?? {}, taskId)) return;
  const digest = direct ? state.branchDecisionSha256 : state.inheritedDecisionHashes?.[taskId];
  const file = direct ? 'branch-decision.json' : 'branch-decisions/' + taskId + '.json';
  const bytes = readLocalFile(path.join(store.runDir(state.runId), file), 512 * 1024);
  if (!bytes || hashBuffer(bytes) !== digest) throw new Error('Branch decision has changed.');
  return { bytes, ...decision.parse(JSON.parse(bytes)) };
}

// The correction is a signed-off supplement to this ticket, never a mutation of
// the source manifest or a replacement for the PO on unrelated questions.
export function recordCorrection(store: RunStore, runId: string, armId: string, taskId: string,
  { question, questionSha256, answer }: z.infer<typeof decision>) {
  store.recordOracleExchange({
    runId, armId, taskId, turn: 1, channel: 'decision_override', decisionClass: 'corrected_decision',
    question, questionSha256, answer, confidence: 'high', citedAdrIds: [], elapsedMs: 0, usage: emptyUsage(), timestamp: new Date().toISOString(),
  });
}

export function correctionForTask(store: RunStore, state: RunState, armId: string, taskId: string) {
  const saved = readBranchDecision(store, state, armId, taskId);
  if (!saved) return;
  const { question, questionSha256, answer } = saved;
  return { question, questionSha256, answer, supplement: '\n\nHuman decision for this ticket (supersedes any earlier answer on this point):\n' + answer };
}

export function captureCorrections(store: RunStore, state: RunState, from = 0) {
  const decisions = new Map<string, NonNullable<ReturnType<typeof correctionForTask>>>();
  const armId = state.branchedFrom?.armId;
  if (armId) {
    for (const { taskId } of state.arms[armId].tasks.slice(from)) {
      const correction = correctionForTask(store, state, armId, taskId);
      if (correction) decisions.set(taskId, correction);
    }
  }
  return decisions;
}
