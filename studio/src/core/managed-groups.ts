import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { ownerPid } from './ownership-lock.js';
import { readLocalJson, writeLocalFile } from './safe-files.js';
import { z } from 'zod';

// Only Studio's direct child groups inside an owned run participate. Never enumerate
// host processes, detached controllers or workers belonging to another run.
export const managedRun = new AsyncLocalStorage<string>();
export const groupRecord = /^\.managed-([1-9]\d*)\.json$/;
const receipt = z.object({
  owner: z.number().int().positive(), pgid: z.number().int().min(2).max(2147483647),
  started: z.string().min(1), run: z.string(),
}).strict();

function present(pgid: number) {
  try { process.kill(-pgid, 0); return true; }
  catch (error) {
    // macOS can briefly report EPERM while the last member is being reaped.
    // Only ESRCH confirms the group is gone.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// A stale PID alone is insufficient authority to signal a process group.
function leader(pgid: number) {
  try {
    const row = execFileSync('/bin/ps', ['-p', String(pgid), '-o', 'pgid=,uid=,lstart='], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, env: { LC_ALL: 'C', TZ: 'UTC' },
    }).trim().split(/\s+/);
    if (Number(row[0]) === pgid && Number(row[1]) === process.getuid?.() && row.length > 2) return row.slice(2).join(' ');
  } catch { /* The child may already have exited. */ }
  if (present(pgid)) throw new Error('Cannot identify the managed process group.');
}

export async function waitForGroupExit(pgid: number) {
  for (let i = 0; i < 40 && present(pgid); i++) await wait(25);
  if (present(pgid)) throw new Error('The managed process group is still active.');
}

async function forget(file: string, pgid: number) {
  await waitForGroupExit(pgid);
  fs.rmSync(file, { force: true });
}

export function registerGroup(pgid: number) {
  const dir = managedRun.getStore();
  if (!dir || pgid <= 1) return;
  const started = leader(pgid);
  if (!started) return;
  const file = path.join(dir, '.managed-' + pgid + '.json');
  writeLocalFile(file, JSON.stringify({ owner: process.pid, pgid, started, run: path.basename(dir) }), false);
  return () => forget(file, pgid);
}

// The caller holds .owner.lock and has ruled out a live run or grading owner.
export async function stopAbandonedGroups(dir: string) {
  for (const name of fs.readdirSync(dir)) {
    const match = groupRecord.exec(name);
    if (!match) continue;
    const file = path.join(dir, name);
    const { pgid, owner, started, run } = receipt.parse(readLocalJson(file, 512));
    if (pgid !== Number(match[1]) || pgid === process.pid || run !== path.basename(dir)) throw new Error('Invalid managed group.');
    if (present(pgid)) {
      if (![ownerPid(dir, '.run.lock'), ownerPid(dir, '.grading.lock')].includes(owner)) {
        throw new Error('Managed process ownership changed.');
      }
      const current = leader(pgid);
      if (current) {
        if (current !== started) throw new Error('Managed group leader changed.');
        try { process.kill(-pgid, 'SIGKILL'); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ESRCH' && code !== 'EPERM') throw error;
        }
      }
    }
    await forget(file, pgid);
  }
}
