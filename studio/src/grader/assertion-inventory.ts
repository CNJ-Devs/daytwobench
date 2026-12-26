import fs from 'node:fs';
import path from 'node:path';
import type { ExamManifest, ArmVerdict, AssertionResult } from '../core/types.js';
import { initRepoFromSeed } from '../core/git.js';
import { EvidenceCollision, type graderWorker } from './worker.js';

export function missingAssertions(required: Set<string>, rows: AssertionResult[]) {
  const observed = new Set(rows.map(r => r.id));
  return [...required].filter(id => !observed.has(id));
}

// Unattempted tasks earn zero credit. Discover the rubric's identities on
// a clean seed, without publishing its labels or executing an unfinished tree.
export async function assertionInventory(trackDir: string, manifest: ExamManifest, scratch: string,
  deliveries: ArmVerdict['delivery']['taskResults'][], grader: ReturnType<typeof graderWorker>, signal?: AbortSignal) {
  const inventory = new Map<string, Set<string>>();
  for (const task of manifest.tasks) {
    const ids = new Set(deliveries.flatMap(results => results[task.id]?.assertions.map(row => row.id) ?? []));
    if (!manifest.graders.assertionsScript) manifest.verifyCommands.forEach((_, i) => ids.add('verify-' + (i + 1)));
    else {
      const seed = path.join(scratch, 'inventory-' + task.id);
      initRepoFromSeed(path.join(trackDir, manifest.seedDir), seed);
      try {
        const result = await grader.runTaskAssertions({ repoDir: seed, taskId: task.id, evaluatedAtTaskId: task.id });
        for (const row of result) ids.add(row.id);
      } catch (error) {
        if (error instanceof EvidenceCollision) throw error;
        signal?.throwIfAborted();
        if (!ids.size) throw new Error('Cannot establish assertion coverage for ' + task.id + '.');
      } finally { fs.rmSync(seed, { recursive: true, force: true }); }
    }
    if (!ids.size) throw new Error('The rubric returned no assertions for ' + task.id + '.');
    inventory.set(task.id, ids);
  }
  return inventory;
}
