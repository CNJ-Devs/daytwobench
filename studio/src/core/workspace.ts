import { asciiControl, releaseIdPattern, sensitivePath } from './patterns.js';
import path from 'node:path';
import fs from 'node:fs';
import { checkedDirectory } from './safe-files.js';
import { installation } from './release-info.js';

// Mutable catalogs and evidence belong to a workspace. Code, UI and pinned
// assets come from the current process's immutable installation. By default,
// an embedded Studio uses its project directory as the workspace.
const assets = new Map<string, string>();
export function workspace(defaultRoot: string, override = process.env.DAYTWOBENCH_DATA_DIR) {
  if (override === undefined) {
    const dir = path.resolve(defaultRoot);
    if (path.basename(path.dirname(dir)) !== 'releases' || !releaseIdPattern.test(path.basename(dir))) return dir;
    // A CLI invoked from an installed release still owns the parent data directory.
    override = path.dirname(path.dirname(dir));
  }
  if (!override.trim() || asciiControl.test(override)) throw new Error('Supply a valid data directory.');
  const absolute = path.resolve(override);
  if (absolute === path.parse(absolute).root || sensitivePath(absolute)) {
    throw new Error('Choose a dedicated, non-personal data directory.');
  }
  const root = checkedDirectory(absolute, true)!;
  assets.set(root, path.resolve(installation));
  return root;
}
export function assetRoot(root: string) {
  return assets.get(path.resolve(root)) ?? root;
}

// Catalog mounts are read-only inputs. Never copy them into a release or overwrite
// user packages. An explicit mount overrides the corresponding default directory.
type Mounts = { tracksDir?: string; workflowsDir?: string; base?: string; registry?: string };
export function commandMounts(options: Mounts) {
  const explicit = options.base !== undefined || options.tracksDir !== undefined || options.workflowsDir !== undefined;
  return catalogMounts(options, !explicit);
}

export function catalogMounts(options: Mounts = {}, inherit = true) {
  const env = inherit ? process.env : {};
  const base = options.base ?? env.DAYTWOBENCH_CATALOG_DIR;
  if (base !== undefined && (!base.trim() || asciiControl.test(base))) throw new Error('Invalid default catalog directory.');
  const root = base === undefined ? undefined : checkedDirectory(path.resolve(base));
  if (base !== undefined && !root) throw new Error('The default catalog directory is missing.');
  const sub = (name: string) => root && checkedDirectory(path.join(root, name));
  const catalog = root && path.join(root, 'registry.json');
  const registry = options.registry ?? (catalog && fs.lstatSync(catalog, { throwIfNoEntry: false }) ? catalog : undefined);
  if (registry !== undefined && (!registry.trim() || asciiControl.test(registry))) throw new Error('Invalid data registry.');
  return {
    base: root,
    tracksDir: options.tracksDir ?? env.DAYTWOBENCH_TRACKS_DIR ?? sub('tracks'),
    workflowsDir: options.workflowsDir ?? env.DAYTWOBENCH_WORKFLOWS_DIR ?? sub('workflows'),
    registryFile: registry === undefined ? undefined : path.resolve(registry),
  };
}
