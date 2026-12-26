import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createIssue, emptyForge, mergePR, publishPR, type ForgeStore } from '../src/forge/forge-cli.mjs';
import { packGitHistory } from '../src/core/git-evidence.js';
import { inspectForge, prDiff } from '../src/forge/inspect.js';

let root: string;
let arm: string;
let repo: string;
let store: ForgeStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-forge-inspect-'));
  arm = path.join(root, 'arms', 'test');
  repo = path.join(arm, 'repo');
  store = emptyForge();
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function write(file: string, data: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

function save() {
  write(path.join(arm, 'forge/state/issues.json'), JSON.stringify(store));
}

function issue(title = 'Support Unicode') {
  return createIssue(store, { title, body: 'Details', labels: ['type:feature', 'status:ready'] });
}

function git(...args: string[]) {
  return execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });
}

function init() {
  fs.mkdirSync(repo, { recursive: true });
  git('init', '-q', '-b', 'main');
}

function commit(message: string) {
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD').trim();
}

function publish(baseSha: string, headSha: string, body = 'Closes #1') {
  return publishPR(store, {
    taskId: 'task', title: 'Implement feature', body, headBranch: 'feat/test', baseSha, headSha,
    checks: [{ command: 'test', exitCode: 0, passed: true, elapsedMs: 20, output: 'passed' }],
  });
}

describe('Forge inspection', () => {
  it('handles missing arms, uninitialized directories, unborn branches and drafts without writing', () => {
    const empty = { issues: [], pullRequests: [], commits: [] };
    expect(inspectForge(arm)).toEqual(empty);
    expect(prDiff(arm, 1)).toBeNull();
    expect(fs.existsSync(arm)).toBe(false);
    fs.mkdirSync(repo, { recursive: true });
    expect(inspectForge(arm)).toEqual(empty);
    init();
    expect(inspectForge(arm)).toEqual(empty);
    issue();
    const draft = publish('a'.repeat(40), 'b'.repeat(40));
    save();
    expect(prDiff(arm, 1)).toBeNull();
    expect(inspectForge(arm).issues[0].anchors).toEqual([]);
    Object.assign(draft, { taskId: null, headSha: null, baseSha: null, checks: [] });
    save();
    expect(inspectForge(arm).pullRequests).toEqual([{ ...draft, diffstat: { files: 0, additions: 0, deletions: 0 } }]);
    expect(prDiff(arm, 1)).toBeNull();
    expect(prDiff(arm, 2)).toBeNull();
    expect(prDiff(arm, NaN)).toBeNull();
  });

  it('pins linked issues, stats and raw diffs to the published commits across a merge and later edits', () => {
    init();
    const source = 'src/hello 世界.ts';
    const initial = ['zero', 'one', 'two', 'old', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
    write(path.join(repo, source), initial.join('\n') + '\n');
    write(path.join(repo, 'deleted file'), '  deleted\nlast line');
    write(path.join(repo, 'data.bin'), Buffer.from([0, 10, 1]));
    const base = commit('Seed');
    const edited = [...initial];
    edited[3] = '  changed  ';
    edited[10] = '\tfinal  ';
    write(path.join(repo, source), edited.join('\n') + '\n');
    fs.unlinkSync(path.join(repo, 'deleted file'));
    write(path.join(repo, 'data.bin'), Buffer.from([0, 11, 2]));
    const head = commit('Feature\n\n  Explanation\n\nRefs: #1');
    const expected = git('diff', '--no-ext-diff', '--no-textconv', '--no-color', base, head, '--');
    expect(expected.endsWith('\n')).toBe(true);
    issue();
    issue('Referenced only');
    issue('Independent');
    const pr = publish(base, head, 'Closes #1, refs #2');
    save();
    const published = inspectForge(arm);
    expect(prDiff(arm, 1)).toBe(expected);
    expect(published.pullRequests).toEqual([{ ...pr, diffstat: { files: 3, additions: 2, deletions: 4 } }]);
    const anchors = [
      { path: 'deleted file', sha: base, line: 1, prNumber: 1, preview: '  deleted\nlast line' },
      { path: source, sha: head, line: 4, prNumber: 1, preview: 'one\ntwo\n  changed  \nfour\nfive' },
      { path: source, sha: head, line: 11, prNumber: 1, preview: 'eight\nnine\n\tfinal  ' },
    ];
    expect(published.issues.map(i => i.anchors)).toEqual([anchors, anchors, []]);

    // Construct the merge's two-parent history without switching the checkout.
    const merge = git('commit-tree', head + '^{tree}', '-p', base, '-p', head, '-m', 'Merge feature').trim();
    git('update-ref', 'refs/heads/main', merge, head);
    mergePR(store, 1, merge);
    save();
    write(path.join(repo, source), 'unrelated revision\n');
    write(path.join(repo, '.gitattributes'), '*.ts -diff\n');
    const latest = commit('Later work');
    write(path.join(repo, source), 'uncommitted work\n');
    const board = inspectForge(arm);
    expect(board.issues).toEqual(store.issues.map((item, i) => ({ ...item, anchors: i === 2 ? [] : anchors })));
    expect(board.pullRequests).toEqual([{ ...pr, diffstat: { files: 3, additions: 2, deletions: 4 } }]);
    expect(board.commits.map(c => c.sha)).toEqual([latest, merge, head, base]);
    expect(board.commits[1].parents).toEqual([base, head]);
    expect(board.commits[2]).toEqual({
      sha: head, subject: 'Feature', body: '  Explanation\n\nRefs: #1',
      createdAt: git('log', '-1', '--format=%cI', head).trim(), parents: [base],
    });
    expect(board.commits[3].parents).toEqual([]);
    expect(prDiff(arm, 1)).toBe(expected);
    expect(fs.readFileSync(path.join(repo, source), 'utf8')).toBe('uncommitted work\n');
    expect(git('rev-parse', 'HEAD').trim()).toBe(latest);
  });

  it('uses real rename paths and deletion coordinates, excluding protected content and Git helpers', () => {
    init();
    write(path.join(repo, 'old name'), 'keep\n  remove\nmore\ncontent\n');
    write(path.join(repo, '.gitattributes'), '* diff=unsafe\n');
    const base = commit('Start');
    fs.renameSync(path.join(repo, 'old name'), path.join(repo, 'new 名'));
    write(path.join(repo, 'new 名'), 'keep\nmore\ncontent\n');
    write(path.join(repo, '.codex-home/secret'), 'forbidden');
    write(path.join(repo, 'nested/.codex-home/secret'), 'forbidden');
    write(path.join(repo, 'added'), '  first\n  next\n');
    const head = commit('Rename');
    git('config', 'diff.external', 'nonexistent-external-helper');
    git('config', 'diff.unsafe.textconv', 'nonexistent-textconv-helper');
    issue();
    publish(base, head);
    save();
    const board = inspectForge(arm);
    expect(board.pullRequests[0].diffstat).toEqual({ files: 2, additions: 2, deletions: 1 });
    expect(board.issues[0].anchors).toEqual([
      { sha: head, path: 'added', line: 1, preview: '  first\n  next', prNumber: 1 },
      { sha: base, path: 'old name', line: 2, preview: 'keep\n  remove\nmore\ncontent', prNumber: 1 },
    ]);
    expect(prDiff(arm, 1)).toContain('rename from old name');
    expect(prDiff(arm, 1)).not.toContain('forbidden');
  });

  it('ignores unrelated issue stores and never fills in missing Forge fields', () => {
    const item = issue();
    const json = JSON.stringify({ nextId: 2, issues: [item] });
    const file = path.join(arm, 'state/issues.json');
    write(file, json);
    expect(inspectForge(arm)).toEqual({ issues: [], pullRequests: [], commits: [] });
    expect(fs.readFileSync(file, 'utf8')).toBe(json);
    expect(fs.existsSync(path.join(arm, 'forge'))).toBe(false);
    write(path.join(arm, 'forge/state/issues.json'), json);
    expect(() => inspectForge(arm)).toThrow();
    save();
    expect(inspectForge(arm).issues).toEqual([{ ...item, anchors: [] }]);
  });

  it('keeps PRs separate and skips symlink and unsafe path anchors without reading their targets', () => {
    init();
    write(path.join(repo, 'source'), 'original\n');
    const base = commit('Seed');
    write(path.join(root, 'private'), 'never displayed');
    fs.symlinkSync(path.join(root, 'private'), path.join(repo, 'link'));
    write(path.join(repo, '--option'), 'option\n');
    write(path.join(repo, 'source'), 'revision\n');
    const head = commit('Change');
    issue();
    publish(base, head);
    publish(head, head, 'Refs #1');
    save();
    const board = inspectForge(arm);
    expect(board.issues[0].anchors).toEqual([
      { sha: head, path: 'source', line: 1, preview: 'revision', prNumber: 1 },
    ]);
    expect(board.pullRequests.map(pr => pr.diffstat)).toEqual([
      { files: 3, additions: 3, deletions: 1 },
      { files: 0, additions: 0, deletions: 0 },
    ]);
    expect(prDiff(arm, 1)).not.toContain('never displayed');
    expect(prDiff(arm, 2)).toBe('');
  });

  it.each(['', 'repo', 'repo/.git', 'repo/.git/objects', 'repo/.git/config', 'forge', 'forge/state', 'forge/state/issues.json',
    'repo/.git/info', 'repo/.git/objects/info', 'repo/.git/refs'])('rejects symlinks at arm/%s', relative => {
    const target = path.join(root, 'elsewhere');
    if (relative.endsWith('.json')) write(target, JSON.stringify(emptyForge()));
    else fs.mkdirSync(target);
    const link = path.join(arm, relative);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
    expect(() => inspectForge(arm)).toThrow();
  });

  it.each(['nested-link', 'external-config', 'alternate-objects', 'replacement-history'])(
    'refuses redirected Git metadata before inspection and export (%s)', kind => {
      init();
      write(path.join(repo, 'source.ts'), 'export const ok = true;\n');
      const tip = commit('add source');
      expect(inspectForge(arm).commits[0].sha).toBe(tip);
      expect(packGitHistory(repo, tip).length).toBeGreaterThan(0);
      const metadata = path.join(repo, '.git');
      if (kind === 'nested-link') {
        fs.symlinkSync(path.join(root, 'absent'), path.join(metadata, 'refs/heads/untrusted'));
      } else if (kind === 'external-config') {
        git('config', 'include.path', path.join(root, 'outside-config'));
      } else if (kind === 'alternate-objects') {
        write(path.join(metadata, 'objects/info/alternates'), path.join(root, 'objects') + '\n');
      } else {
        write(path.join(metadata, 'info/grafts'), tip + '\n');
      }
      expect(() => inspectForge(arm)).toThrow(/Git|evidence/);
      expect(() => packGitHistory(repo, tip)).toThrow(/Git|evidence/);
    });

  it('refuses traversal, Git redirection files and invalid revisions', () => {
    expect(() => inspectForge(arm + '/../other')).toThrow();
    write(path.join(repo, '.git'), 'gitdir: ../outside\n');
    expect(() => inspectForge(arm)).toThrow();
    issue();
    const pr = publish('a'.repeat(40), 'b'.repeat(40));
    pr.headSha = '--output=unsafe';
    save();
    expect(() => inspectForge(arm)).toThrow(/SHA/);
    expect(() => prDiff(arm, 1)).toThrow(/SHA/);
  });
});
