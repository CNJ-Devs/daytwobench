import { isTerminalRun } from './run-progress.js';
import { releaseIdPattern, sha256Pattern } from './patterns.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { checkedDirectory, readLocalFile, readLocalJson, writeLocalFile } from './safe-files.js';
import { engineDigest, installation, productionEntry, productionFile, profileFiles, runtimeDependency, releaseIdFor, requireProductionBuild } from './release-info.js';
import { RunStore } from './store.js';
import { locked, livePid } from './ownership-lock.js';
import { workerRecord } from './worker-channel.js';
import { hashDir, hashFile } from './hash.js';

const idSchema = z.string().regex(releaseIdPattern);
const marker = z.object({ releaseId: idSchema, version: z.string().regex(/^\d+\.\d+\.\d+$/),
  engineDigest: z.string().regex(sha256Pattern), registrySha256: z.string().regex(sha256Pattern).optional(),
  digestVersion: z.literal(2).optional(),
  createdAt: z.string().datetime() }).strict();
const pointer = z.object({ releaseId: idSchema, keepPrevious: z.number().int().nonnegative().default(0),
  history: z.array(idSchema).default([]) }).strict();
const pointerLimit = 1024 * 1024;
const base = (root: string) => path.join(root, 'releases');
export const releasePath = (root: string, id: string) => path.join(base(root), idSchema.parse(id));
const currentFile = (root: string) => path.join(base(root), 'current.json');
function readPointer(root: string) {
  return pointer.optional().parse(readLocalJson(currentFile(root), pointerLimit));
}
const currentRelease = (root: string) => readPointer(root)?.releaseId;
function identity(from: string, legacy = false, includeNotices = true) {
  requireProductionBuild(from);
  const { version } = z.object({ version: marker.shape.version }).parse(readLocalJson(path.join(from, 'package.json'), 1024 * 1024));
  // Old snapshots still bind the full registry through their immutable tree fingerprint.
  const digest = engineDigest(from, false, legacy ? '' : undefined, includeNotices);
  const registrySha256 = legacy ? undefined : hashFile(path.join(from, 'official-registry.json'));
  return { releaseId: idSchema.parse(releaseIdFor(version, digest)), version, engineDigest: digest, registrySha256 };
}
function snapshotIdentity(dir: string, m: z.infer<typeof marker>) {
  // Snapshots created before THIRD_PARTY_NOTICES.md joined the engine digest
  // omit digestVersion; their complete contents remain bound by .fingerprint.
  const includeNotices = m.digestVersion === 2;
  const actual = identity(dir, !m.registrySha256, includeNotices);
  if (!includeNotices && actual.engineDigest !== m.engineDigest) {
    const withNotices = identity(dir, !m.registrySha256, true);
    if (withNotices.engineDigest === m.engineDigest) return withNotices;
  }
  return actual;
}
function inspect(dir: string, verify = false) {
  const m = marker.parse(readLocalJson(path.join(dir, 'release.json'), 4096));
  if (m.releaseId !== path.basename(dir) || m.releaseId !== releaseIdFor(m.version, m.engineDigest))
    throw new Error('Inconsistent release record.');
  if (verify) {
    const actual = snapshotIdentity(dir, m);
    if (actual.registrySha256 !== m.registrySha256) throw new Error('Release registry changed.');
    if (actual.releaseId !== m.releaseId || actual.engineDigest !== m.engineDigest) throw new Error('Release engine changed.');
    const expected = readLocalFile(path.join(dir, '.fingerprint'), 100);
    if (expected !== hashDir(dir, { ignoreDirs: ['.fingerprint'] })) throw new Error('Release contents changed.');
  }
  return m;
}

function copyProduction(from: string, stage: string) {
  // COPYFILE_FICLONE uses clonefile on APFS and falls back to a physical copy.
  // Publish regular files only. Never follow arbitrary dependencies or user packs.
  const copy = (rel: string, source = path.join(from, rel)) => {
    const dest = path.join(stage, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.cpSync(source, dest, { recursive: true, mode: fs.constants.COPYFILE_FICLONE, errorOnExist: true, force: false,
      filter(file) {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() && !stat.isDirectory()) throw new Error('Unsafe release input.');
        if (!productionEntry(path.basename(file))) return false;
        const relative = path.relative(source, file);
        return !relative || (stat.isDirectory() ? rel !== 'web/dist' || !file.endsWith('.map') : productionFile(rel, relative));
      } });
  };
  for (const file of ['package.json', 'daytwobench', 'dist', 'web/dist', 'official-registry.json', 'THIRD_PARTY_NOTICES.md',
    ...profileFiles]) copy(file);
  requireProductionBuild(stage);
  copy('node_modules/zod', runtimeDependency(from));
}
function freeze(dir: string) {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const filename = path.join(dir, item.name);
    if (item.isDirectory()) freeze(filename);
    else if (item.isFile()) fs.chmodSync(filename, fs.lstatSync(filename).mode & 0o111 ? 0o555 : 0o444);
    else throw new Error('Invalid release entry.');
  }
}

function createSnapshot(root: string, from: string) {
  const engine = identity(from);
  const dest = releasePath(root, engine.releaseId);
  if (checkedDirectory(dest)) {
    const saved = inspect(dest, true);
    if (engine.registrySha256 !== saved.registrySha256) throw new Error('Release registry changed.');
    return saved;
  }
  const stage = path.join(base(root), '.d2b-stage-' + randomUUID());
  fs.mkdirSync(stage, { mode: 0o700 });
  try {
    copyProduction(from, stage);
    const m = marker.parse({ ...engine, digestVersion: 2, createdAt: new Date().toISOString() });
    const copied = identity(stage);
    if (copied.engineDigest !== m.engineDigest || copied.registrySha256 !== m.registrySha256)
      throw new Error('Engine changed while copying.');
    writeLocalFile(path.join(stage, 'release.json'), JSON.stringify(m) + '\n');
    writeLocalFile(path.join(stage, '.fingerprint'), hashDir(stage, { ignoreDirs: ['.fingerprint'] }));
    freeze(stage);
    fs.renameSync(stage, dest);
    return m;
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

export function listReleases(root: string) {
  const { current, releases } = inventory(root, currentRelease(root));
  return { current, releases };
}

function inventory(root: string, current?: string) {
  const dir = checkedDirectory(base(root));
  let uncertain = false;
  if (!dir) return { current, releases: [], uncertain };
  const refs = new Map<string, Set<string>>();
  const pin = (id: string | undefined, ref: string) => {
    if (!id) return;
    if (!refs.has(id)) refs.set(id, new Set());
    refs.get(id)!.add(ref);
  };
  pin(current, 'current');
  const store = new RunStore(path.join(root, 'runs'));
  for (const id of store.runIds()) {
    // A live worker owns its build even if the run state or socket is temporarily unavailable.
    const worker = workerRecord(store, id);
    if (worker && livePid(worker.pid)) pin(worker.releaseId, id);
    const run = store.loadState(id);
    if (!run) uncertain = true;
    else if (!isTerminalRun(run)) pin(run.releaseId ?? run.execution?.releaseId, id);
  }
  const releases = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && idSchema.safeParse(e.name).success)
    .map(e => inspect(path.join(dir, e.name))).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map(m => ({ ...m, current: current === m.releaseId, refCount: refs.get(m.releaseId)?.size ?? 0 }));
  return { current, releases, uncertain };
}

function collect(root: string, keepPrevious = 0, activateId?: string) {
  const prior = readPointer(root);
  const current = activateId ?? prior?.releaseId;
  const list = inventory(root, current);
  const installed = new Set(list.releases.map(m => m.releaseId));
  const history = [...new Set(prior ? [prior.releaseId, ...prior.history] : [])]
    .filter(id => id !== current && installed.has(id));
  const rank = new Map(history.map((id, i) => [id, i]));
  // Preserve creation order as the fallback for snapshots predating activation history.
  const stale = list.uncertain ? [] : list.releases.filter(m => m.refCount === 0)
    .sort((a, b) => (rank.get(a.releaseId) ?? rank.size) - (rank.get(b.releaseId) ?? rank.size))
    .slice(keepPrevious);
  for (const m of stale) inspect(releasePath(root, m.releaseId), true);
  if (activateId) {
    const data = JSON.stringify(pointer.parse({ releaseId: activateId, keepPrevious, history })) + '\n';
    if (Buffer.byteLength(data) > pointerLimit) throw new Error('Release history is too large.');
    writeLocalFile(currentFile(root), data);
  }
  const removed: string[] = [];
  for (const m of stale) {
    try {
      fs.rmSync(releasePath(root, m.releaseId), { recursive: true });
      removed.push(m.releaseId);
    } catch (error) {
      if (!activateId) throw error; // A committed activation leaves housekeeping to autoCollect.
    }
  }
  return { current, removed };
}
export function underReleaseLock<T>(root: string, action: () => T | Promise<T>) {
  return locked(path.join(base(root), '.gc.lock'), action, 30000);
}
export function collectReleases(root: string, keepPrevious = 0) {
  return underReleaseLock(root, () => collect(root, keepPrevious));
}
export async function autoCollect(root: string) {
  try { if (checkedDirectory(base(root))) await underReleaseLock(root, () => collect(root, readPointer(root)?.keepPrevious)); }
  catch { /* Never remove unverified files or fail a run during housekeeping. */ }
}
function activate(root: string, releaseId: string, keepPrevious: number) {
  return { releaseId, ...collect(root, keepPrevious, releaseId) };
}
export function promote(root: string, keepPrevious = 0, from = installation) {
  return underReleaseLock(root, () => activate(root, createSnapshot(root, from).releaseId, keepPrevious));
}
export function rollback(root: string, id: string, keepPrevious = 0) {
  return underReleaseLock(root, () => {
    inspect(releasePath(root, id), true);
    return activate(root, id, keepPrevious);
  });
}
export function pinWorkerRelease(root: string, from = installation) {
  const m = path.dirname(from) === base(root) ? inspect(from, true) : createSnapshot(root, from);
  if (!currentRelease(root)) writeLocalFile(currentFile(root), JSON.stringify({ releaseId: m.releaseId }) + '\n');
  return m;
}

// A controller can outlive an atomic promotion. Give it a disposable APFS
// clone so collecting an unused release cannot remove its lazy imports or UI.
export async function controlInstallation(root: string, fallback: string) {
  if (!currentRelease(root)) return fallback;
  return underReleaseLock(root, () => {
    const id = currentRelease(root);
    if (!id) return fallback;
    const source = releasePath(root, id);
    const selected = inspect(source, true);
    const parent = checkedDirectory(path.join(root, '.local/controllers'), true)!;
    for (const e of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!e.isDirectory() || !z.string().uuid().safeParse(e.name).success) continue;
      const dir = path.join(parent, e.name), owner = Number(readLocalFile(path.join(dir, '.controller'), 30));
      if (Number.isSafeInteger(owner) && owner > 0 && !livePid(owner)) fs.rmSync(dir, { recursive: true, force: true });
    }
    const code = path.join(parent, randomUUID());
    fs.mkdirSync(code, { mode: 0o700 });
    try {
      // Clone the complete verified snapshot, including data required by that build.
      const fingerprint = readLocalFile(path.join(source, '.fingerprint'), 100);
      fs.cpSync(source, code, { recursive: true, mode: fs.constants.COPYFILE_FICLONE,
        errorOnExist: true, force: false, filter(file) {
          const stat = fs.lstatSync(file);
          if (!stat.isDirectory() && !stat.isFile()) throw new Error('Unsafe release entry.');
          return true;
        } });
      if (hashDir(code, { ignoreDirs: ['.fingerprint'] }) !== fingerprint)
        throw new Error('Release contents changed during startup.');
      if (selected.engineDigest !== snapshotIdentity(code, selected).engineDigest) throw new Error('The selected build changed during startup.');
      freeze(code);
      writeLocalFile(path.join(code, '.controller'), String(process.pid));
      return code;
    } catch (error) {
      fs.rmSync(code, { recursive: true, force: true });
      throw error;
    }
  });
}

export function adoptController(root: string, code = installation) {
  const dir = path.resolve(code), parent = path.join(root, '.local/controllers');
  if (path.dirname(dir) !== parent || !z.string().uuid().safeParse(path.basename(dir)).success) return;
  const marker = path.join(dir, '.controller');
  if (!readLocalFile(marker, 30)) throw new Error('Missing controller ownership.');
  const pid = String(process.pid);
  writeLocalFile(marker, pid);
  process.once('exit', () => {
    try { if (readLocalFile(marker, 30) === pid) fs.rmSync(dir, { recursive: true, force: true }); }
    catch { /* Keep an unrecognized directory intact. */ }
  });
}
