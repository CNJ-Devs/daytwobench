import { alternatives, asciiControl } from '../core/patterns.js';
import { isTerminalRun } from '../core/run-progress.js';
import fs from 'node:fs';
import path from 'node:path';
import { git, gitDatabase, gitRaw } from '../core/git.js';
import { checkedDirectory } from '../core/safe-files.js';
import { foregroundOwner, locked } from '../core/ownership-lock.js';
import { workerRecord } from '../core/worker-channel.js';
import { CatalogError } from '../core/packs.js';
import { RunStore } from '../core/store.js';
import type { BenchOrchestrator } from './orchestrator.js';

function directoryBytes(dir: string) {
  let bytes = 0;
  const walk = (folder: string) => {
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isFile()) bytes += fs.lstatSync(full).size;
    }
  };
  if (checkedDirectory(dir)) walk(dir);
  return bytes;
}
const cache = new RegExp('(?:^|/)(?:' + alternatives(
  /node_modules|__pycache__|\.pytest_cache|\.ruff_cache|\.mypy_cache|\.cache/,
  /\.turbo|\.next|\.vite|\.parcel-cache|coverage|target|dist|build/,
) + ')/|\\.(?:py[co]|tsbuildinfo)$');
function candidates(repo: string) {
  // Without --exclude-standard, Git reports ignored and unignored untracked
  // entries. No tracked path, unknown scratch file or link is eligible.
  const files = gitRaw(repo, ['ls-files', '--others', '-z']).split('\0').filter(Boolean);
  return files.flatMap(name => {
    if (!cache.test(name) || asciiControl.test(name) || name.includes('\ufffd')) return [];
    const parts = name.split('/');
    if (parts.some(part => !part || part === '.' || part === '..' || part === '.git')) return [];
    const file = path.join(repo, name);
    if (!checkedDirectory(path.dirname(file))) return [];
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.nlink === 1 ? [{ file, bytes: stat.size, ino: stat.ino, dev: stat.dev }] : [];
  });
}

export async function pruneRun(studio: Pick<BenchOrchestrator, 'store' | 'isActive'>, runId: string, dryRun = true) {
  const { store } = studio;
  const dir = store.runDir(runId);
  if (!store.loadState(runId)) throw new CatalogError('Run not found.', 404);
  return locked(path.join(dir, '.owner.lock'), () => {
    const state = store.loadState(runId);
    if (!state || !isTerminalRun(state) || studio.isActive(runId) || foregroundOwner(dir) || workerRecord(store, runId)) {
      throw new CatalogError('Only a terminal run without a live worker can be pruned.', 409);
    }
    const beforeBytes = directoryBytes(dir);
    const repos = Object.values(state.arms).map(a => a.repoDir).filter(gitDatabase);
    const files = repos.flatMap(candidates);
    const removableBytes = files.reduce((sum, f) => sum + f.bytes, 0);
    if (!dryRun) {
      for (const f of files) {
        checkedDirectory(path.dirname(f.file));
        const stat = fs.lstatSync(f.file);
        if (stat.ino !== f.ino || stat.dev !== f.dev || stat.nlink !== 1 || !stat.isFile()) throw new CatalogError('A cache path changed during pruning.', 409);
        fs.unlinkSync(f.file);
      }
      for (const repo of repos) git(repo, ['-c', 'gc.autoDetach=false', '-c', 'gc.reflogExpire=never',
        '-c', 'gc.reflogExpireUnreachable=never', '-c', 'gc.worktreePruneExpire=never', 'gc', '--no-prune', '--quiet']);
    }
    const afterBytes = dryRun ? beforeBytes : directoryBytes(dir);
    return { runId, dryRun, beforeBytes, removableBytes, files: files.length, afterBytes, reclaimedBytes: beforeBytes - afterBytes };
  });
}
export function pruneOffline(root: string, runId: string, dryRun: boolean) {
  return pruneRun({ store: new RunStore(path.join(root, 'runs')), isActive: () => false }, runId, dryRun);
}
