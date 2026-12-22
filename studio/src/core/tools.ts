import { isPrototypeKey, sensitiveFilePart, singleLineControl, slugPattern } from './patterns.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { checkedDirectory, directoryNames, readLocalJson, writeLocalFile } from './safe-files.js';
import { CatalogError, requireValid } from './packs.js';
import { rememberSecret } from './codex-home.js';
import type { ToolBinding } from './tool-contract.js';
import { safeText } from './profiles.js';

export const ToolId = z.string().regex(slugPattern)
  .refine(id => !isPrototypeKey(id) && safeText(id));
const bindingsSchema = z.record(ToolId, z.string().min(1).max(4096));
const prefix = 'DAYTWOBENCH_TOOL_';
const toolVariable = (id: string) => prefix + id.toUpperCase().replaceAll('-', '_');
const toolPathError = 'Use an existing, dedicated tool directory without links or sensitive files.';

const inside = (dir: string, candidate: string) => dir === candidate || candidate.startsWith(dir + path.sep);
export const overlap = (a: string, b: string) => inside(a, b) || inside(b, a);

function protectPath(dir: string) {
  if (!path.isAbsolute(dir) || dir === path.parse(dir).root) return;
  rememberSecret(dir);
  if (process.platform === 'darwin') rememberSecret(dir.replace(/^\/private\/(tmp|var)(?=\/)/, '/$1'));
}

// A hard link created outside the tree changes the file's link count without
// changing its parent. A directory timestamp cannot certify the previous scan.
function validateTree(dir: string) {
  const before = fs.lstatSync(dir);
  requireValid(before.isDirectory(), toolPathError);
  for (const name of directoryNames(dir)) {
    requireValid(!sensitiveFilePart.test(name) && !singleLineControl.test(name), toolPathError);
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) validateTree(file);
    else requireValid(stat.isFile() && stat.nlink === 1, toolPathError);
  }
  const after = fs.lstatSync(dir);
  requireValid(before.dev === after.dev && before.ino === after.ino &&
    before.ctimeMs === after.ctimeMs && before.mtimeMs === after.mtimeMs, toolPathError);
}

function validateDirectory(root: string, value: string) {
  try {
    requireValid(path.isAbsolute(value) && !/[\\:\x00-\x1f\x7f-\x9f]/.test(value) &&
      !value.split('/').some(part => part === '..' || part === '.' || sensitiveFilePart.test(part)), toolPathError);
    const dir = checkedDirectory(value);
    requireValid(dir && dir !== path.parse(dir).root && fs.realpathSync(dir) === dir, toolPathError);
    const workspace = fs.realpathSync(root);
    const home = path.resolve(os.homedir());
    requireValid(!inside(dir, workspace) && !inside(dir, home) && !inside(dir, fs.realpathSync(os.tmpdir())) &&
      !['runs', '.local'].some(name => overlap(dir, path.join(workspace, name))), toolPathError);
    validateTree(dir);
    // Redact both spellings before agent output, errors or traces can be stored.
    protectPath(dir);
    return dir;
  } catch { throw new CatalogError(toolPathError, 400, 'tool_unsafe_directory'); }
}

type LocalBinding = ToolBinding & { directory?: string };

export class ToolStore {
  private file: string;
  constructor(private root: string, private environment: NodeJS.ProcessEnv = process.env) {
    this.file = path.join(root, '.local', 'tools', 'bindings.json');
  }
  // Mask names even if a tool was removed from disk since the last run.
  registerPrivatePaths() {
    try { Object.values(this.read()).forEach(protectPath); }
    catch { /* Invalid registries disable tool-dependent workflows only. */ }
    for (const [name, dir] of Object.entries(this.environment)) {
      if (name.startsWith(prefix) && dir) protectPath(dir);
    }
  }
  private read() {
    try { return bindingsSchema.parse(readLocalJson(this.file, 1024 * 1024, {})); }
    catch { throw new CatalogError('The local tool registry is invalid or unsafe.', 409); }
  }
  private write(data: Record<string, string>) {
    try {
      const json = JSON.stringify(bindingsSchema.parse(data), null, 2) + '\n';
      requireValid(Buffer.byteLength(json) <= 1024 * 1024);
      writeLocalFile(this.file, json);
    } catch { throw new CatalogError('Could not update the local tool registry.', 409); }
  }
  private binding(id: string, entries: Record<string, string>): LocalBinding {
    ToolId.parse(id);
    const local = Object.hasOwn(entries, id);
    const value = local ? entries[id] : this.environment[toolVariable(id)];
    const result: ToolBinding = { id, source: local ? 'binding' : value ? 'environment' : 'none', bound: !!value, valid: false };
    if (!value) return result;
    try { return { ...result, directory: validateDirectory(this.root, value), valid: true }; }
    catch { return result; } // Report an invalid binding without exposing the private path.
  }
  resolve(id: string) { return this.binding(id, this.read()); }
  list(declared: string[] = []) {
    const entries = this.read();
    const ids = new Set([...Object.keys(entries), ...declared]);
    for (const variable of Object.keys(this.environment)) {
      if (!variable.startsWith(prefix) || [...ids].some(id => toolVariable(id) === variable)) continue;
      const id = variable.slice(prefix.length).toLowerCase().replaceAll('_', '-');
      if (ToolId.safeParse(id).success && toolVariable(id) === variable) ids.add(id);
    }
    return [...ids].sort().map(id => {
      const { directory: _, ...binding } = this.binding(id, entries);
      return binding;
    });
  }
  set(id: string, value: string) {
    ToolId.parse(id);
    const entries = this.read();
    const dir = validateDirectory(this.root, value);
    this.write({ ...entries, [id]: dir });
    return { id, bound: true, valid: true, source: 'binding' as const };
  }
  unset(id: string): ToolBinding {
    ToolId.parse(id);
    const entries = this.read();
    if (!Object.hasOwn(entries, id)) throw new CatalogError('This tool has no saved local binding.', 404);
    delete entries[id];
    this.write(entries);
    const { directory: _, ...result } = this.binding(id, entries);
    return result;
  }
}
