import { setId } from './catalog-schema.js';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafeId, resolveTrackDir } from './tracks.js';
import { checkedDirectory } from './safe-files.js';
import { hashDir, seedDigest } from './hash.js';
import { tryLocked } from './ownership-lock.js';
import { CatalogError, directoryPack, importPack, registerPack, requireValid } from './packs.js';
import { loadExamManifest, runExamGate } from '../gate/exam-gate.js';

const previousSet = /^\.d2b-previous-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

// A crash between the two publication renames leaves only the previous pack.
// Never choose between ambiguous copies or displace an installed directory.
function restorePreviousSets(root: string) {
  const dir = checkedDirectory(customRoot(root));
  if (!dir) return;
  const candidates = new Map<string, string[]>();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !previousSet.test(entry.name)) continue;
    const source = path.join(dir, entry.name);
    try {
      directoryPack(source, true);
      const id = setId.parse(loadExamManifest(source).trackId);
      const copies = candidates.get(id) ?? [];
      copies.push(source);
      candidates.set(id, copies);
    } catch { /* Leave incomplete backups alone. */ }
  }
  for (const [id, copies] of candidates) {
    const target = path.join(dir, id);
    if (!fs.lstatSync(target, { throwIfNoEntry: false })) {
      if (copies.length === 1) fs.renameSync(copies[0], target);
      continue;
    }
    // A complete replacement supersedes all previous copies, even across deletion.
    try {
      directoryPack(target, true);
      loadExamManifest(target, id);
    } catch { continue; }
    for (const source of copies) fs.rmSync(source, { recursive: true });
  }
}

export function withSetWrite<T>(root: string, work: () => T): T {
  return tryLocked(path.join(root, '.sets.lock'), () => {
    restorePreviousSets(root);
    return work();
  }, () => {
    throw new CatalogError('The set is busy.', 409, 'set_changed');
  });
}

export function requireCurrent(current: boolean) {
  if (!current) throw new CatalogError('The evaluation set changed. Reload it.', 409, 'set_changed');
}

export function readSetSnapshot(dir: string, id: string) {
  const digest = hashDir(dir);
  const manifest = loadExamManifest(dir, id);
  const seedIdentity = seedDigest(path.join(dir, manifest.seedDir));
  requireCurrent(hashDir(dir) === digest);
  return { manifest, digest, seedIdentity };
}

export const customRoot = (root: string) => path.resolve(root, 'tracks/custom');
export function resolveCatalogTrack(studioRoot: string, tracksRoot: string, id: string) {
  assertSafeId(id, 'track');
  const mounted = fs.lstatSync(path.join(tracksRoot, id), { throwIfNoEntry: false });
  return resolveTrackDir(mounted ? tracksRoot : customRoot(studioRoot), id);
}

export function catalogTracks(studioRoot: string, tracksRoot: string) {
  const custom = checkedDirectory(customRoot(studioRoot));
  if (custom && fs.readdirSync(custom).some(name => previousSet.test(name))) {
    return withSetWrite(studioRoot, () => listSets(studioRoot, tracksRoot));
  }
  return listSets(studioRoot, tracksRoot);
}

function listSets(studioRoot: string, tracksRoot: string) {
  const ids = new Set<string>();
  for (const dir of [checkedDirectory(tracksRoot), checkedDirectory(customRoot(studioRoot))]) {
    if (!dir) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) ids.add(entry.name);
    }
  }
  // A broken mount still reserves its ID. Only advertise the package that opening it will resolve.
  const entries = [];
  for (const id of ids) {
    try {
      const dir = resolveCatalogTrack(studioRoot, tracksRoot, id);
      const { manifest, digest, seedIdentity } = readSetSnapshot(dir, id);
      entries.push({ ...manifest, trackDigest: digest, seedIdentity, custom: path.dirname(dir) === customRoot(studioRoot) });
    }
    catch { /* An invalid pack does not disable valid siblings. */ }
  }
  return entries;
}

export function requireAvailableTrack(studioRoot: string, tracksRoot: string, id: string) {
  requireValid(setId.safeParse(id).success, 'Invalid evaluation set ID.');
  if ([tracksRoot, path.resolve(studioRoot, 'tracks')].some(root => fs.lstatSync(path.join(root, id), { throwIfNoEntry: false }))) {
    throw new CatalogError('This evaluation set ID is reserved or already registered.', 409, 'importConflict');
  }
}

export async function importTrack(studioRoot: string, tracksRoot: string, body: unknown) {
  const files = importPack(body, 'exam.json');
  return registerPack(customRoot(studioRoot), files, async stage => {
    const data = loadExamManifest(stage);
    const id = data.trackId;
    requireAvailableTrack(studioRoot, tracksRoot, id);
    const report = await runExamGate(stage, { studioRoot, expectedTrackId: id, skipLlmGate: true, staticOnly: true });
    requireValid(report.status === 'PASS', 'Static preflight failed. Check the tickets, rubric and required files.', 'importGate');
    return { id, data };
  }, (id, publish) => withSetWrite(studioRoot, () => {
    requireAvailableTrack(studioRoot, tracksRoot, id);
    publish();
  }));
}
