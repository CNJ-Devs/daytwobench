import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { checkedDirectory, readLocalFile } from './safe-files.js';

export function livePid(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; } // Only ESRCH proves the owner is gone.
}

export function ownerPid(dir: string, file: string) {
  const text = readLocalFile(path.join(dir, file), 64)?.trim();
  if (!text) return 0;
  if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw Object.assign(new Error('Unrecognized run lock.'), { code: 'EEXIST' });
  }
  return Number(text);
}

export function foregroundOwner(dir: string) {
  if (livePid(ownerPid(dir, '.grading.lock'))) return 'grading';
  if (livePid(ownerPid(dir, '.run.lock'))) return 'running';
}

const ownerRecord = z.object({ pid: z.number().int().positive().safe(), token: z.string().uuid() }).strict();

// Atomic directory publication avoids an empty lock file during initialization.
// Only reap a dead owner. An unrecognized lock always fails closed.
export async function locked<T>(file: string, work: () => Promise<T> | T, timeout = 15000, signal?: AbortSignal): Promise<T> {
  for (const ready of acquire(file, performance.now() + timeout, 0, signal)) {
    if (ready) return await work();
    await delay(25);
  }
  throw new Error('Local lock acquisition failed.');
}

// Synchronous publishers fail fast on contention instead of blocking the event loop.
export function tryLocked<T>(file: string, work: () => T, busy: () => never): T {
  for (const ready of acquire(file, performance.now() + 15000, 0)) {
    if (ready) return work();
    break;
  }
  return busy();
}

// The generator holds ownership across the caller's work, including async work.
// Returning from either loop closes it and releases the same generation.
function* acquire(file: string, deadline: number, depth: number, signal?: AbortSignal): Generator<boolean> {
  const parent = checkedDirectory(path.dirname(file), true)!;
  const lock = path.join(parent, path.basename(file));
  const token = randomUUID();
  const temp = path.join(parent, '.d2b-lock-' + token);
  fs.mkdirSync(temp, { mode: 0o700 });
  const owner = JSON.stringify({ pid: process.pid, token });
  try {
    fs.writeFileSync(path.join(temp, 'owner'), owner, { flag: 'wx', mode: 0o600 });
    for (;;) {
      signal?.throwIfAborted();
      // A POSIX rename would otherwise replace an empty directory of unknown ownership.
      if (!fs.lstatSync(lock, { throwIfNoEntry: false })) {
        try { fs.renameSync(temp, lock); break; }
        catch (error) {
          if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
      }
      const generation = fs.lstatSync(lock, { throwIfNoEntry: false });
      let old: string | undefined;
      try { old = readLocalFile(path.join(lock, 'owner'), 256); }
      catch (error) {
        // A releasing owner renames the whole directory. Never retry a
        // malformed file or unsafe path in the same generation.
        const current = fs.lstatSync(lock, { throwIfNoEntry: false });
        const changed = generation?.isDirectory() && (!current ||
          current.isDirectory() && (generation.dev !== current.dev || generation.ino !== current.ino));
        if (performance.now() >= deadline || (!changed && (error as NodeJS.ErrnoException).code !== 'ENOENT')) throw error;
        continue;
      }
      if (old) {
        const previous = ownerRecord.parse(JSON.parse(old));
        if (!livePid(previous.pid)) {
          // Elect one reaper for this exact generation before renaming. A
          // delayed contender must never move the new owner's directory.
          const reaper = path.join(parent, '.reap-' + (depth ? depth + '-' : '') + previous.token);
          // Publish a complete PID record for the reaper too. If it dies,
          // the same protocol elects a successor for that generation.
          if (performance.now() >= deadline) throw new Error('Lock recovery is still in progress.');
          for (const ready of acquire(reaper, deadline, depth + 1, signal)) {
            if (!ready) { yield false; continue; }
            if (readLocalFile(path.join(lock, 'owner'), 256) !== old) break;
            const stale = path.join(parent, '.d2b-expired-' + token);
            fs.renameSync(lock, stale);
            if (readLocalFile(path.join(stale, 'owner'), 256) !== old) throw new Error('The local lock owner changed.');
            fs.unlinkSync(path.join(stale, 'owner'));
            fs.rmdirSync(stale);
          }
          continue;
        }
      }
      // Old reapers had no PID record. Only an expired, empty reaper may
      // be removed. rmdir cannot remove the new generation's owner file.
      if (!old && depth && Date.now() - (fs.lstatSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 2000) {
        try { fs.rmdirSync(lock); continue; }
        catch (error) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
      }
      if (performance.now() >= deadline) throw new Error('Another local operation is still in progress.');
      yield false;
    }
    try { yield true; }
    finally {
      if (readLocalFile(path.join(lock, 'owner'), 256) === owner) {
        fs.renameSync(lock, temp);
      }
    }
  } finally {
    if (checkedDirectory(temp)) {
      fs.rmSync(path.join(temp, 'owner'), { force: true });
      fs.rmdirSync(temp);
    }
  }
}
