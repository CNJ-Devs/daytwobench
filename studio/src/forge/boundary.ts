import fs from 'node:fs';
import { gradeDirectoryPattern, reworkDirectoryPattern } from '../core/patterns.js';
import type { TurnOptions } from '../core/harness.js';
import { forgeLayout } from './runtime.js';
import path from 'node:path';
import { readLocalFile } from '../core/safe-files.js';
import { isDeepStrictEqual } from 'node:util';
import { readForge, readReworkForge, type Issue, type PullRequest } from './forge-cli.mjs';

// Both sandboxes derive access from the run layout. A read-only request must
// never fall through to writable mounts, even when it names a real task repo.
export function turnWorkspace(arm: string, repo: string, opts: Pick<TurnOptions, 'sandbox' | 'ephemeral' | 'env'>) {
  const run = path.dirname(path.dirname(arm));
  const parent = path.dirname(repo);
  const grading = (dir: string) => path.dirname(dir) === run && gradeDirectoryPattern.test(path.basename(dir));
  if (opts.sandbox === 'read-only' && opts.ephemeral && path.basename(repo) === 'repo' &&
      /^qa-[a-f\d-]{36}$/.test(path.basename(parent)) && grading(path.dirname(parent))) {
    return { readOnly: true } as const;
  }
  const rework = repo !== path.join(arm, 'repo');
  if (opts.sandbox !== 'workspace-write' || (rework &&
      (!grading(parent) || !path.basename(repo).startsWith('rw-' + path.basename(arm) + '-')))) {
    throw new Error('Unexpected offline workspace.');
  }

  const layout = forgeLayout(arm, rework ? path.dirname(opts.env?.FORGE_CLI ?? '') : undefined);
  for (const [key, expected] of Object.entries(layout.env)) {
    if (opts.env?.[key] !== undefined && opts.env[key] !== expected) throw new Error('Invalid Forge binding.');
  }
  const { root, env } = layout;
  const pin = rework ? path.join(root, 'rework-pin.json') : undefined;
  if (pin) {
    if (path.dirname(root) !== fs.realpathSync('/tmp') || !reworkDirectoryPattern.test(path.basename(root)))
      throw new Error('Invalid rework directory.');
    const data = JSON.parse(readLocalFile(pin, 4096) ?? '{}');
    if (data?.mode !== 'rework' || data.allowedStore !== env.FORGE_STORE_PATH || Object.keys(data).length !== 2)
      throw new Error('Invalid rework pin.');
  }
  return { readOnly: false, ...layout, pin } as const;
}

// An agent may append comments, file its own issues and edit unpublished drafts.
// Only the host may modify task tickets, publish checks or authorize a merge.
function unchanged(before: Issue | PullRequest, after?: Issue | PullRequest) {
  if (!after) return false;
  const { comments, updatedAt, ...original } = before;
  const { comments: now, updatedAt: timestamp, ...other } = after;
  return isDeepStrictEqual(original, other) && isDeepStrictEqual(comments, now.slice(0, comments.length)) &&
    (timestamp === updatedAt || now.length > comments.length);
}

export function guardForge(root: string, taskIssues: number[], rework = false) {
  const read = rework ? readReworkForge : readForge;
  const controls = rework ? ['forge-cli.mjs', 'rework-pin.json'].map(name => {
    const file = path.join(root, name);
    const value = readLocalFile(file, 1024 * 1024);
    if (!value) throw new Error('Missing rework controls.');
    return { file, value };
  }) : [];
  const before = read(root);
  const managed = before.issues.filter(issue => taskIssues.includes(issue.id));
  const published = before.pullRequests.filter(pr => pr.taskId !== null);
  return () => {
    if (controls.some(({ file, value }) => readLocalFile(file, 1024 * 1024) !== value)) {
      throw new Error('Rework controls changed.');
    }
    const after = read(root);
    if (managed.length !== taskIssues.length || managed.some(issue =>
      !unchanged(issue, after.issues.find(candidate => candidate.id === issue.id))) ||
      published.length !== after.pullRequests.filter(pr => pr.taskId !== null).length ||
      published.some(pr => !unchanged(pr, after.pullRequests.find(candidate => candidate.number === pr.number)))) {
      throw new Error('Host-managed Forge state changed during an agent turn.');
    }
  };
}
