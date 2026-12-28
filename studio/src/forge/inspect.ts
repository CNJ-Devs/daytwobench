import { isEvidencePath, isGitOid, reservedSegment } from '../core/patterns.js';
import { gitDatabase, gitEvidenceEnv } from '../core/git.js';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { checkedDirectory } from '../core/safe-files.js';
import { emptyForge, readForge, type PullRequest } from './forge-cli.mjs';

type Anchor = {
  sha: string;
  path: string;
  line: number;
  prNumber: number;
  preview: string;
};

type Commit = { sha: string; subject: string; body: string; createdAt: string; parents: string[] };

function directory(dir: string): string | null {
  if (!path.isAbsolute(dir) || dir.includes('\0') || dir.split(path.sep).some(part =>
    reservedSegment.test(part))) throw new Error('Invalid arm path');
  return checkedDirectory(dir) ?? null;
}

function database(armDir: string) {
  const arm = directory(armDir);
  const state = arm && directory(path.join(arm, 'forge', 'state'));
  if (!state || !fs.lstatSync(path.join(state, 'issues.json'), { throwIfNoEntry: false })) return emptyForge();
  return readForge(path.dirname(state));
}

function repository(armDir: string) {
  const repo = directory(path.join(armDir, 'repo'));
  return repo && gitDatabase(repo) ? repo : null;
}

// Keep Git independent of the caller's environment and never discover a parent repository.
function git(repo: string, command: 'log' | 'diff', args: string[], options?: { head: string; summary: boolean }) {
  const result = spawnSync('git', [
    '--no-pager', '--git-dir=.git', '--work-tree=.', '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null',
    ...(options?.summary ? ['-c', 'core.quotePath=false'] : []),
    command, '--no-ext-diff', '--no-textconv', '--no-color', ...args,
  ], {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
    env: {
      ...gitEvidenceEnv(),
      // Later checkouts can change .gitattributes, including which files Git treats as binary.
      GIT_ATTR_SOURCE: options?.head,
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (command === 'diff' && /fatal: (bad revision|bad object|unable to resolve revision)/.test(result.stderr)) return null;
    throw new Error(`Could not read Git ${command}`);
  }
  return result.stdout;
}

function history(repo: string): Commit[] {
  const log = git(repo, 'log', [
    '--all', '--topo-order', '--no-show-signature', '--no-notes', '-z',
    '--format=%H%x00%s%x00%b%x00%cI%x00%P', '--',
  ]);
  const fields = (log ?? '').split('\0');
  const commits: Commit[] = [];
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const [sha, subject, body, createdAt, parents] = fields.slice(i, i + 5);
    commits.push({ sha, subject, body: body.replace(/\n$/, ''), createdAt, parents: parents ? parents.split(' ') : [] });
  }
  return commits;
}

const exclusions = ['.git', '.codex-home'].flatMap(name => [
  `:(exclude,glob,icase)**/${name}`, `:(exclude,glob,icase)**/${name}/**`,
]);

function diff(repo: string, pr: PullRequest, summary: boolean) {
  // validateForge restricts both endpoints to full hex object IDs or a null draft pair.
  if (!pr.baseSha || !pr.headSha) return null;
  return git(repo, 'diff', [
    '--submodule=short', ...(summary ? ['--numstat', '--patch', '-U2', '--src-prefix=a/', '--dst-prefix=b/'] : []),
    `${pr.baseSha}^{commit}`, `${pr.headSha}^{commit}`, '--', ...exclusions,
  ], { head: pr.headSha, summary });
}

// Reconstruct just the relevant side of each hunk. Its context is already from
// the pinned blob, even for deleted files and lines without a trailing newline.
function anchorsFor(patch: string, pr: PullRequest): Anchor[] {
  const anchors: Anchor[] = [];
  for (const file of patch.split('\ndiff --git ')) {
    const [header, ...hunks] = file.split('\n@@ ');
    if (/^(?:.* mode |index \S+ )(?:120000|160000)$/m.test(header)) continue;
    const before = /^--- a\/([^\t\n]+)\t?$/m.exec(header)?.[1];
    const after = /^\+\+\+ b\/([^\t\n]+)\t?$/m.exec(header)?.[1];
    for (const hunk of hunks) {
      const [range, ...lines] = hunk.split('\n');
      const match = /^-(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(range);
      const added = lines.some(line => line.startsWith('+'));
      const source = added ? after : before;
      const sha = added ? pr.headSha : pr.baseSha;
      if (!match || !source || !sha || /^[-:]/.test(source) || !isEvidencePath(source)) continue;
      const marker = added ? '+' : '-';
      const side = lines.filter(line => line.startsWith(marker) || line.startsWith(' '));
      const index = side.findIndex(line => line.startsWith(marker));
      if (index < 0) continue;
      const preview = side.slice(Math.max(0, index - 2), index + 3).map(line => line.slice(1)).join('\n');
      anchors.push({ sha, path: source, line: Number(match[added ? 2 : 1]) + index, prNumber: pr.number, preview });
    }
  }
  return anchors;
}

export function inspectForge(armDir: string) {
  const store = database(armDir);
  const repo = repository(armDir);
  const issues = store.issues.map(issue => ({ ...issue, anchors: [] as Anchor[] }));
  const byId = new Map(issues.map(issue => [issue.id, issue]));
  const pullRequests = store.pullRequests.map(pr => {
    const diffstat = { files: 0, additions: 0, deletions: 0 };
    const output = repo && diff(repo, pr, true);
    if (output) {
      // Git quotes tabs and line breaks in numstat paths, including rename pairs.
      const boundary = output.indexOf('\n\n');
      for (const row of output.slice(0, boundary).split('\n')) {
        const [added, removed] = row.split('\t');
        diffstat.files++;
        if (added !== '-') diffstat.additions += Number(added);
        if (removed !== '-') diffstat.deletions += Number(removed);
      }
      if (pr.linkedIssues.length) {
        const anchors = anchorsFor(output.slice(boundary + 2), pr);
        for (const id of pr.linkedIssues) byId.get(id)!.anchors.push(...anchors);
      }
    }
    return { ...pr, diffstat };
  });
  return { issues, pullRequests, commits: repo ? history(repo) : [] };
}

export function prDiff(armDir: string, number: number): string | null {
  return prPatch(armDir, number)?.diff ?? null;
}

export function prPatch(armDir: string, number: number) {
  if (!Number.isSafeInteger(number) || number < 1) return null;
  const pr = database(armDir).pullRequests.find(item => item.number === number);
  if (!pr?.baseSha || !pr.headSha) return null;
  const repo = repository(armDir);
  const patch = repo && diff(repo, pr, false);
  return patch == null ? null : { baseSha: pr.baseSha, headSha: pr.headSha, diff: patch };
}

/** Resolve only the attested task range. Ignore uncommitted workspace changes. */
export function taskDiff(armDir: string, base: string, head: string) {
  if (![base, head].every(isGitOid)) throw new Error('Expected full commit IDs.');
  const repo = repository(armDir);
  if (!repo) return null;
  const merge = history(repo).find(c => c.sha === head);
  if (!merge || merge.parents[0] !== base) throw new Error('The evidence range does not match Git history.');
  return git(repo, 'diff', ['--submodule=short', '--unified=3', '--src-prefix=a/', '--dst-prefix=b/',
    base + '^{commit}', head + '^{commit}', '--', ...exclusions], { head, summary: false });
}
