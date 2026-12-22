import { EntryId } from './catalog-schema.js';
import path from 'node:path';
import { z } from 'zod';
import { readStored, writeLocalFile } from './safe-files.js';
import { requireValid } from './packs.js';

export const CatalogKind = z.enum(['workflow', 'profile', 'model', 'set']);
export type CatalogKind = z.infer<typeof CatalogKind>;
const schema = z.record(CatalogKind, z.array(EntryId).max(2048));
export class Overrides {
  private file: string;
  constructor(root: string) { this.file = path.join(root, 'overrides/hidden.json'); }
  list() { return readStored<z.infer<typeof schema>>(schema, this.file, 1024 * 1024, {}); }
  visible<T>(kind: CatalogKind, entries: T[], id: (entry: T) => string) {
    const hidden = new Set(this.list()[kind]);
    return entries.filter(entry => !hidden.has(id(entry)));
  }
  set(kind: CatalogKind, id: string, hidden: boolean) {
    EntryId.parse(id);
    const current = this.list();
    const next = new Set(current[kind] ?? []);
    if (hidden) next.add(id); else next.delete(id);
    current[kind] = [...next].sort();
    writeLocalFile(this.file, JSON.stringify(schema.parse(current), null, 2) + '\n');
    return current;
  }
  restore(kind?: CatalogKind, id?: string) {
    if (kind && id) return this.set(kind, id, false);
    requireValid(!id);
    const current = this.list();
    const remaining = kind ? { ...current, [kind]: [] } : {};
    writeLocalFile(this.file, JSON.stringify(remaining, null, 2) + '\n');
    return remaining;
  }
}
