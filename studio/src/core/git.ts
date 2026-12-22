import { commentLines } from './code-lexer.js';
import { parseDelivery } from '../forge/forge-cli.mjs';
import type { ExamManifest, RepoDocStats, TaskRunRecord } from './types.js';
import { checkedDirectory, readLocalFile, withLocalFile } from './safe-files.js';
import { digestExclusions, listFilesSorted, seedDigest } from './hash.js';
import { writePack, type Pack } from './packs.js';
import { gitDirectoryPattern, isGitOid } from './patterns.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const gitName = 'DayTwoBench Studio';
const gitEmail = 'daytwobench@local.invalid';

export const offlineGit = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
  GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
} as const;

export function gitEvidenceEnv() {
  return { ...offlineGit, PATH: process.env.PATH, GIT_NO_REPLACE_OBJECTS: '1' };
}

// Run evidence always lives in a standalone, complete repository. Check
// redirections and symlinks before asking Git to follow refs or loose objects.
export function gitDatabase(repo: string) {
  const dir = checkedDirectory(path.join(repo, '.git'));
  if (!dir) return;
  const entry = (name: string) => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
  const reject = () => { throw new Error('Expected a standalone local Git database.'); };
  if (['commondir', 'config.worktree', 'shallow'].some(entry)) reject();
  for (const name of ['HEAD', 'config', 'packed-refs', 'index']) {
    const stat = entry(name);
    if (stat && !stat.isFile()) reject();
  }
  const config = readLocalFile(path.join(dir, 'config'), 1024 * 1024) ?? '';
  if (/^\s*\[\s*include|^\s*(?:worktree|partialclone|promisor)\s*=/im.test(config)) reject();
  const directories = ['objects', 'info', 'refs'].map(name => checkedDirectory(path.join(dir, name)));
  while (directories.length) {
    const root = directories.pop();
    if (!root) continue;
    for (const item of fs.readdirSync(root, { withFileTypes: true })) {
      if (item.isDirectory()) directories.push(path.join(root, item.name));
      else if (!item.isFile()) reject();
    }
  }
  if (entry('objects/info/alternates') || entry('info/grafts')) reject();
  return entry('HEAD') && entry('objects') ? dir : undefined;
}

export function git(cwd: string, args: string[]): string {
  return gitRaw(cwd, args).trim();
}

// NUL-delimited file names must never be whitespace-normalized.
export function gitRaw(cwd: string, args: string[], commitDate?: string): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...offlineGit, PATH: process.env.PATH, LANG: 'en_US.UTF-8',
      GIT_ALLOW_PROTOCOL: 'file', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_AUTHOR_NAME: gitName,
      GIT_AUTHOR_EMAIL: gitEmail,
      GIT_COMMITTER_NAME: gitName,
      GIT_COMMITTER_EMAIL: gitEmail,
      ...(commitDate && { GIT_AUTHOR_DATE: commitDate, GIT_COMMITTER_DATE: commitDate }),
    },
  });
}

// Read history without a work tree, including on Git versions predating attribute sources.
export function historyReader(repo: string) {
  let dir: string | undefined;
  return (args: string[]) => {
    dir ??= gitDatabase(repo);
    if (!dir) throw new Error('Expected a standalone local Git database.');
    return gitRaw(repo, ['--git-dir=' + dir, '--bare', '-c', 'core.attributesFile=/dev/null', ...args]);
  };
}

// Attributes may suppress a textual diff. Only retry the affected source or test
// paths, after checking the underlying blobs rather than trusting a diff driver.
export function historyPatch(read: ReturnType<typeof historyReader>, base: string, head: string, section: string, before: string, after = before) {
  if (section.includes('\0')) return '';
  if (!/^Binary files /m.test(section)) return section;
  const index = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/m.exec(section);
  if (!index) throw new Error('Missing binary patch identity.');
  for (const oid of index.slice(1)) {
    if (!/^0+$/.test(oid) && read(['cat-file', 'blob', oid]).includes('\0')) return '';
  }
  return read(['--literal-pathspecs', 'diff', '--text', '--no-ext-diff', '--no-textconv', '--no-color',
    before === after ? '--no-renames' : '--find-renames', '-U0', base, head, '--', ...new Set([before, after])]);
}

export function setGitIdentity(repo: string) {
  git(repo, ['config', 'user.name', gitName]);
  git(repo, ['config', 'user.email', gitEmail]);
}

export type CommitRecord = { parents: string[]; tree: string; message: string };
type Delivery = Pick<TaskRunRecord, 'preCommit' | 'postCommit' | 'headSha' | 'prNumber'>;

// The offline archive reader and the local Git audit supply the same facts.
// A matching merge tree alone does not prove where the checked branch started.
export function mergeStatus(commits: ReadonlyMap<string, CommitRecord>, task: Delivery, previous: string | null) {
  const { preCommit, postCommit, headSha, prNumber } = task;
  if (!previous || previous !== preCommit || !postCommit || !headSha ||
      !prNumber || !Number.isSafeInteger(prNumber) || prNumber < 1) return 'invalid';
  const merge = commits.get(postCommit), head = commits.get(headSha);
  if (!merge || !head || merge.tree !== head.tree || head.parents.length !== 1 || head.parents[0] !== previous ||
      merge.parents.length !== 2 || merge.parents[0] !== previous || merge.parents[1] !== headSha) return 'invalid';

  const expected = 'Refs: #' + prNumber;
  const refs = merge.message.trimEnd().split('\n').filter(line => /^Refs:/i.test(line) || line.trim() === expected);
  return refs.length === 1 && refs[0] === expected ? 'verified' : 'reference';
}

export function gitHead(cwd: string): string {
  return git(cwd, ['rev-parse', 'HEAD']);
}

export function gitIsClean(cwd: string): boolean {
  return git(cwd, ['status', '--porcelain']).length === 0;
}

export function extractCommitMessage(finalMessage: string, fallback: string): string {
  return parseDelivery(finalMessage).commit || fallback;
}

export function commitAllChanges(repoDir: string, message: string, allowEmpty = false, mountedFiles: string[] = []): string {
  // Recheck the exact mounted files after the turn. Never force-add a directory or a pathspec expansion.
  for (const file of mountedFiles) {
    if (file.split('/').some(part => !part || part === '.' || part === '..' || gitDirectoryPattern.test(part)) ||
        !withLocalFile(path.join(repoDir, file), () => true)) throw new Error('Unsafe or missing workflow asset.');
  }
  for (let i = 0; i < mountedFiles.length; i += 64) {
    git(repoDir, ['--literal-pathspecs', 'add', '-f', '--', ...mountedFiles.slice(i, i + 64)]);
  }
  git(repoDir, ['add', '-A']);
  const dirty = !gitIsClean(repoDir);
  if (!dirty && !allowEmpty) {
    return gitHead(repoDir);
  }
  const args = ['commit', '-m', message];
  if (!dirty && allowEmpty) args.push('--allow-empty');
  git(repoDir, args);
  return gitHead(repoDir);
}

export function copyDirRecursive(src: string, dst: string, ignoreNames: Set<string> = new Set<string>(digestExclusions)) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ignoreNames.has(ent.name)) continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    const st = fs.lstatSync(s);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) copyDirRecursive(s, d, ignoreNames);
    else {
      fs.copyFileSync(s, d);
      // Git stages owner execute only. Seed identity counts any execute bit.
      if ((st.mode & 0o111) && !(st.mode & 0o100)) fs.chmodSync(d, 0o700);
    }
  }
}

export function initRepoFromSeed(seed: string | Pack, repoDir: string): string {
  fs.rmSync(repoDir, { recursive: true, force: true });
  if (typeof seed === 'string') copyDirRecursive(seed, repoDir);
  else writePack(repoDir, seed);
  git(repoDir, ['init', '-b', 'main']);
  setGitIdentity(repoDir);
  // A seed can include required fixtures ignored by subsequent development commits.
  git(repoDir, ['add', '-f', '-A']);
  // The same seed must anchor every arm to the same object, regardless of launch time.
  gitRaw(repoDir, ['commit', '--allow-empty', '-m', 'chore: import seed baseline'], '2000-01-01T00:00:00Z');
  // The SDK supplies canonical blobs. An empty index forces Git to apply
  // checkout attributes even when the imported files still match its stat cache.
  git(repoDir, ['read-tree', '--empty']);
  git(repoDir, ['reset', '--hard', 'HEAD']);
  // Git trees exclude empty directories; drop them so inventory matches every checkout.
  git(repoDir, ['clean', '-ffdx']);
  return gitHead(repoDir);
}

export function materializeTrustedSeed(source: string, checkout: string) {
  initRepoFromSeed(source, checkout);
  return {
    digest: seedDigest(checkout, source),
    tree: git(checkout, ['rev-parse', 'HEAD^{tree}']),
    trackedCount: listFilesSorted(checkout).length,
  };
}

export function cloneRepoAtCommit(srcRepoDir: string, dstDir: string, commitSha: string): void {
  if (!isGitOid(commitSha)) throw new Error('Expected a full commit SHA.');
  fs.rmSync(dstDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dstDir), { recursive: true });
  git(path.dirname(dstDir), ['clone', '-q', '--no-hardlinks', '--no-checkout', '--', srcRepoDir, dstDir]);
  git(dstDir, ['checkout', '-q', '--detach', commitSha]);
  setGitIdentity(dstDir);
}

// Apply the same history and workflow exclusions regardless of the selected adapter.
export function isActiveDocument(file: string) {
  const parts = file.toLowerCase().split('/');
  const name = parts.pop()!;
  if (name.startsWith('.') || parts.includes('skills')) return false;
  if (['changelog.md', 'history.md', 'decisions.md', 'notes.md'].includes(name)) return false;
  return !parts.some((part, i) => part.startsWith('.') ||
    /specs?$/.test(part) || ['archive', 'research', 'adr', 'plans', 'rfcs'].includes(part) ||
    (i > 0 && parts[i - 1] === 'docs' &&
      ['workflows', 'decisions', 'design', 'notes', 'tasks', 'history'].includes(part)));
}

function classifyMd(rel: string): 'skill' | 'spec_archive' | 'active' {
  const lower = rel.toLowerCase();
  if (lower.startsWith('skills/') || lower.includes('/skills/')) return 'skill';
  return isActiveDocument(lower) ? 'active' : 'spec_archive';
}

const CODE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs']);

function hasReferencedTag(line: string, name: string): boolean {
  for (const [, tag] of line.matchAll(/@([\w-]+)\s+[A-Z0-9-]+/g)) {
    if (tag === name) return true;
  }
  return false;
}

type DocumentRules = Pick<ExamManifest, 'seededDriftTokens' | 'retiredTokens' | 'activeTokens'>;

export function analyzeRepoDocsAndAnchors(repoDir: string | null, rules?: DocumentRules): RepoDocStats {
  const stats: RepoDocStats = {
    trackedFilesTotal: 0, activeMdLines: 0, specOrArchiveMdLines: 0, skillMdLines: 0,
    bareTodos: [], linkedTodos: [], reviewNotes: [],
    remainingSeededDriftHits: [], retiredTokenHits: [], activeTokenMissing: [],
  };
  if (!repoDir) return stats;
  const files = gitRaw(repoDir, ['ls-files', '-z']).split('\0').filter(Boolean).sort();
  stats.trackedFilesTotal = files.length;
  const { seededDriftTokens = [], retiredTokens = [], activeTokens = [] } = rules ?? {};
  const groups = [[seededDriftTokens, stats.remainingSeededDriftHits], [retiredTokens, stats.retiredTokenHits]];
  const scanRules = activeTokens.length || groups.some(([tokens]) => tokens.length);
  const corpus: string[] = [];
  for (const rel of files) {
    // Drift checks exclude archived documents. Size and source annotations have distinct scopes.
    const active = scanRules && isActiveDocument(rel);
    const ext = path.extname(rel).toLowerCase();
    const cls = classifyMd(rel);
    const source = CODE_EXTS.has(ext) && cls === 'active';
    if (!active && !source && ext !== '.md') continue;
    const full = path.join(repoDir, rel);
    const text = fs.existsSync(full) && fs.lstatSync(full).isFile() ? fs.readFileSync(full, 'utf8') : '';
    if (active) {
      if (activeTokens.length) corpus.push(text);
      for (const [tokens, hits] of groups) {
        for (const token of tokens) {
          if (token && text.includes(token)) hits.push(`${rel}: ${token}`);
        }
      }
    }
    if (ext === '.md') {
      const count = text.split(/\r?\n/).filter(line => line.trim()).length;
      if (cls === 'skill') stats.skillMdLines += count;
      else if (cls === 'spec_archive') stats.specOrArchiveMdLines += count;
      else stats.activeMdLines += count;
    }
    if (source) {
      const lines = text.split(/\r?\n/);
      const comments = commentLines(lines, ext);
      lines.forEach((line, idx) => {
        if (/\b(?:TODO|FIXME)\(#\d+\)/.test(comments[idx])) {
          stats.linkedTodos.push(`${rel}:${idx + 1}: ${line.trim()}`);
        } else if (/(?:\/\/|#|\/\*|\*)\s*(?:TODO|FIXME)\b(?!\(#\d+\))/.test(comments[idx])) {
          stats.bareTodos.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
        if (hasReferencedTag(line, 'review-note')) {
          stats.reviewNotes.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
  }

  const combined = corpus.join('\n');
  stats.activeTokenMissing = activeTokens.filter(token => !combined.includes(token));
  return stats;
}
