import { digestExclusions } from './hash.js';
import { DiagnosticError } from './diagnostics.js';
import { invalidPathEnd, portableKey, unsafePathChar } from './patterns.js';
import { SafeIdSchema } from './catalog-schema.js';
import { catalogMounts } from './workspace.js';
import { checkedDirectory } from './safe-files.js';
import fs from 'node:fs';
import path from 'node:path';

export function resolveTracksRoot(studioRoot: string, override: string | null | undefined = catalogMounts().tracksDir): string {
  let configured = override ?? undefined;
  if (configured === undefined) {
    // Published sets live beside Studio. A standalone source archive carries only examples.
    const core = path.resolve(studioRoot, '../tracks');
    const local = path.resolve(studioRoot, 'tracks');
    configured = fs.lstatSync(core, { throwIfNoEntry: false }) ? core : local;
    // A new standalone data directory may be empty. Existing fallback paths
    // receive the same real-directory and symlink checks as explicit mounts.
    if (configured === local && !fs.lstatSync(local, { throwIfNoEntry: false })) return local;
  }
  if (!configured.trim()) throw new Error('A non-empty tracks directory is required. Check --tracks-dir or DAYTWOBENCH_TRACKS_DIR.');
  const root = path.resolve(configured);
  try {
    const canonical = checkedDirectory(root);
    if (canonical) return canonical;
  } catch {
    throw new Error('Unsafe tracks directory. Choose a real directory without symlinks using --tracks-dir or DAYTWOBENCH_TRACKS_DIR.');
  }
  throw new Error('Tracks directory not found. Check --tracks-dir or DAYTWOBENCH_TRACKS_DIR.');
}

export function assertSafeId(id: string, kind: 'track' | 'run'): void {
  if (!SafeIdSchema.safeParse(id).success) {
    throw new Error(`Invalid ${kind} ID. Start with a letter or digit and use only letters, digits, underscores and hyphens.`);
  }
}

export function assertTrackDirectory(trackDir: string): void {
  let directory: string | undefined;
  try { directory = checkedDirectory(trackDir); }
  catch { throw new Error('Track directory must not contain a symlink or non-directory.'); }
  if (!directory) throw new DiagnosticError('error.trackMissing');
}

export function resolveTrackDir(tracksRoot: string, trackId: string): string {
  assertSafeId(trackId, 'track');
  const dir = path.resolve(tracksRoot, trackId);
  assertTrackDirectory(dir);
  return dir;
}

// Inspect each component before descending. A dangling link is invalid even if
// the file it points to is absent. Ordinary missing files get gate findings.
export function checkTrackPath(trackDir: string, relative: string, kind: 'file' | 'directory', rejectAliases = false): boolean {
  const parts = relative.split('/');
  if (unsafePathChar.test(relative) || parts.some(part => !part || invalidPathEnd.test(part) ||
      digestExclusions.some(name => name === part.toLowerCase()))) {
    throw new Error('Unsafe track path. Use a relative path without empty, dot, parent or digest-excluded segments.');
  }
  let current = trackDir;
  for (const [index, part] of parts.entries()) {
    const spelling = Buffer.from(part);
    const names = fs.readdirSync(current, { encoding: 'buffer' });
    if (rejectAliases && names.some(name => !name.equals(spelling) && portableKey(name.toString()) === portableKey(part)))
      throw new Error('Track path has a conflicting spelling.');
    if (!names.some(name => name.equals(spelling))) return false;
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isSymbolicLink()) throw new Error('Track paths must not contain symlinks.');
    const directory = index < parts.length - 1 || kind === 'directory';
    if (directory ? !stat.isDirectory() : !stat.isFile()) {
      throw new Error(`Invalid track path. Expected a ${directory ? 'directory' : 'regular file'}.`);
    }
  }
  return true;
}
