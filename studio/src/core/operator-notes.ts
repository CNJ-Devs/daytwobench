import path from 'node:path';
import { z } from 'zod';
import { readStored, writeLocalFile } from './safe-files.js';
import { safeText } from './profiles.js';
import { redactSecrets } from './codex-home.js';
import { requireValid } from './packs.js';
import type { RunState } from './types.js';

const text = (n: number) => z.string().trim().max(n).refine(v => safeText(v) && redactSecrets(v) === v);
const metadata = z.object({ name: text(160), tags: z.array(text(64).refine(Boolean)).max(48), notes: text(16384) }).strict();
const annotation = z.object({ starred: z.boolean(), note: text(8192) }).strict();
const cells = z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}\/task-\d{2}$/), annotation);
export type RunMeta = z.infer<typeof metadata>;
export class OperatorNotes {
  constructor(private dir: string) { }
  summary(): RunMeta {
    try { return this.meta(); }
    catch { return { name: '', tags: [], notes: '' }; } // Never hide immutable run results.
  }
  meta(patch?: unknown): RunMeta {
    const file = path.join(this.dir, 'meta.json');
    const base = readStored<RunMeta>(metadata, file, 128 * 1024, { name: '', tags: [], notes: '' });
    if (patch === undefined) return base;
    const next = { ...base, ...metadata.partial().parse(patch) };
    next.tags = [...new Set(next.tags)];
    writeLocalFile(file, JSON.stringify(next, null, 2) + '\n', false);
    return next;
  }
  cells(state: RunState, update?: unknown) {
    const file = path.join(this.dir, 'annotations.json');
    const values = readStored<z.infer<typeof cells>>(cells, file, 16 * 1024 * 1024, {});
    if (update === undefined) return values;
    const { armId, taskId, ...changes } = annotation.partial().extend({ armId: z.string(), taskId: z.string() }).strict().parse(update);
    requireValid(Object.hasOwn(state.arms, armId) && state.arms[armId].tasks.some(t => t.taskId === taskId), 'Unknown verdict cell.');
    const key = armId + '/' + taskId;
    const next = { ...{ starred: false, note: '' }, ...values[key], ...changes };
    if (next.starred || next.note) values[key] = next;
    else delete values[key];
    const json = JSON.stringify(cells.parse(values), null, 2) + '\n';
    requireValid(Buffer.byteLength(json) <= 16 * 1024 * 1024);
    writeLocalFile(file, json, false);
    return values;
  }
}
