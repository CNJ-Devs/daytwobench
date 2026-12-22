import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import type { ArmContext } from '../adapters/base.js';
import { cloneRepoAtCommit, commitAllChanges, git, gitHead, gitIsClean } from '../core/git.js';
import { redactSecrets } from '../core/codex-home.js';
import { checkedDirectory } from '../core/safe-files.js';
import { runTrackOffline } from '../core/offline.js';
import type { SandboxMode } from '../core/tool-contract.js';
import { dockerVerifier, type VerificationOwner } from '../grader/docker-offline.js';
import type { TaskManifestEntry } from '../core/types.js';
import { createIssue, mergePR, parseDelivery, parseLinks, publishPR, readForge, receiptFor, updateForge, type Check, type PullRequest } from './forge-cli.mjs';
import { receiptLimit } from './audit.js';
import { forgeDir, forgeIntegrity } from './runtime.js';

export function startTask(ctx: ArmContext, task: TaskManifestEntry, ticket: string) {
  const repo = ctx.repoDir;
  if (git(repo, ['branch', '--show-current']) !== 'main' || !gitIsClean(repo)) {
    throw new Error('Task start requires a clean main branch.');
  }
  const baseSha = gitHead(repo);
  const branch = `feat/${task.id}`;
  const issue = updateForge(forgeDir(ctx), store => createIssue(store, {
    title: task.title, body: ticket, labels: ['type:feature', 'status:ready'],
  }));
  git(repo, ['switch', '-q', '-c', branch, 'main']);
  return { baseSha, branch, issueId: issue.id };
}

export { parseDelivery };

// The verified head must stay immutable. Link the real number on the two-parent
// mainline merge, keeping workflow-specific prose and trailers from the author.
export function linkedMessage(message: string, number: number) {
  const ref = `Refs: #${number}`;
  if (/^[ \t]*Refs:[^\r\n]*$/im.test(message)) {
    let used = false;
    return message.replace(/^[ \t]*Refs:[^\r\n]*$/gim, () => {
      if (used) return '';
      used = true;
      return ref;
    }).trim();
  }
  return `${message.trim()}\n\n${ref}`;
}

// Keep a diagnostic tail without splitting a code point. JSON escaping also
// consumes the receipt budget, including quotes, backslashes and controls.
function outputTail(output: string, limit: number) {
  if (Buffer.byteLength(JSON.stringify(output)) - 2 <= limit) return output;
  const chars = Array.from(output.slice(-limit));
  let bytes = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    bytes += Buffer.byteLength(JSON.stringify(chars[i])) - 2;
    if (bytes > limit) return chars.slice(i + 1).join('');
  }
  return chars.join('');
}

export async function verifyHead(repo: string, head: string, { commands, timeoutSec, sandbox, signal, owner }:
  Pick<DeliveryInput, 'commands' | 'timeoutSec' | 'sandbox' | 'signal' | 'owner'>) {
  const offline = sandbox === 'docker' ? dockerVerifier(owner) : runTrackOffline;
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-checks-'));
  const checks: Check[] = [];
  try {
    for (const [index, command] of commands.entries()) {
      if (signal?.aborted) break;
      // Every check sees the same pinned input, independent of earlier checks.
      const cwd = path.join(root, 'repo-' + index);
      cloneRepoAtCommit(repo, cwd, head);
      const res = await offline({
        cmd: '/bin/sh', args: ['-c', command], cwd, write: [cwd],
        read: sandbox === 'docker' ? [path.join(cwd, '.git')] : undefined,
        timeoutMs: timeoutSec * 1000, abortSignal: signal,
      });
      const modified = git(cwd, ['diff', '--name-only', '--no-ext-diff', 'HEAD', '--']).length > 0;
      fs.rmSync(cwd, { recursive: true, force: true });
      const code = res.cancelled || res.timedOut || modified ? null : res.exitCode;
      let reason = '';
      if (res.cancelled) reason = 'Cancelled';
      else if (res.timedOut) reason = 'Timed out';
      else if (modified) reason = 'Tracked files changed during verification.';
      else if (res.signal) reason = 'Terminated by ' + res.signal;
      const output = redactSecrets(stripVTControlCharacters([res.stdout, res.stderr, reason].filter(Boolean).join('\n'))).trim();
      checks.push({ command, passed: code === 0, exitCode: code, elapsedMs: res.elapsedMs, output: outputTail(output, 4000) });
    }
    // Reserve the fixed-size hashes and PR number. Never truncate a command or its result.
    const overhead = Buffer.byteLength(JSON.stringify(checks.map(c => ({ ...c, output: '' })))) + 1024;
    if (overhead >= receiptLimit) throw new Error('Verification metadata exceeds the checkpoint limit.');
    const share = Math.floor((receiptLimit - overhead) / Math.max(1, checks.length));
    if (share < 4000) for (const check of checks) check.output = outputTail(check.output, share);
    return checks;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

interface DeliveryInput {
  ctx: ArmContext;
  task: TaskManifestEntry;
  started: ReturnType<typeof startTask>;
  message: string;
  commands: string[];
  timeoutSec: number;
  sandbox: SandboxMode;
  owner: VerificationOwner;
  signal?: AbortSignal;
}

export async function deliverTask(input: DeliveryInput): Promise<PullRequest> {
  const { ctx, task, started: { branch, baseSha, issueId }, signal } = input;
  const repo = ctx.repoDir;
  const root = forgeDir(ctx);
  const assertBase = () => {
    if (git(repo, ['branch', '--show-current']) !== branch || git(repo, ['rev-parse', '--verify', 'refs/heads/main']) !== baseSha) {
      throw new Error('The task branch or main moved outside the orchestrator.');
    }
    if (!forgeIntegrity(ctx).matched) throw new Error('The Forge CLI changed during execution.');
  };
  assertBase();
  if (gitHead(repo) !== baseSha) throw new Error('The agent changed Git history.');
  const parsed = parseDelivery(redactSecrets(input.message));
  const store = readForge(root);
  const draft = store.pullRequests.find(pr => pr.state === 'open' && pr.headBranch === branch && pr.taskId === null);
  const title = redactSecrets(parsed.title || draft?.title || '');
  const body = redactSecrets(parsed.body || draft?.body || '');
  if (!title || !body || !parsed.commit) {
    throw new Error('Missing PR title, body or commit message.');
  }
  const issue = store.issues.find(i => i.id === issueId);
  if (issue?.state !== 'open') throw new Error('Task issue must stay open until merge.');
  const closing = parseLinks(body).closingIssues;
  // Do not silently turn a reference into a close or manufacture agent evidence.
  const original = parsed.commit.replace(/^Refs:[ \t]*(?:#PR|pending|none|tbd|PR[ \t]+#(?:pending|tbd|\d+|<n>))[ \t]*$/gim, '').trim();
  if (!original) throw new Error('Empty commit message.');
  if (gitIsClean(repo)) throw new Error('No changes to submit for the task.');
  const headSha = commitAllChanges(repo, original);
  const checks = await verifyHead(repo, headSha, input);
  assertBase();
  if (gitHead(repo) !== headSha || !gitIsClean(repo)) throw new Error('Working tree changed after verification.');
  const pr = updateForge(root, db => publishPR(db, {
    taskId: task.id, headBranch: branch, title, body, baseSha, headSha, checks,
  }));
  git(repo, ['switch', '-q', 'main']);
  if (signal?.aborted || !checks.length || checks.length !== input.commands.length ||
    checks.some(c => !c.passed) || !closing.includes(issueId)) return pr;

  // Hold the same lock as the CLI from final validation through closure.
  const merged = updateForge(root, db => {
    const published = db.pullRequests.find(p => p.number === pr.number);
    if (!isDeepStrictEqual(pr, published) || !db.issues.some(i => i.id === issueId && i.state === 'open') ||
        gitHead(repo) !== baseSha || git(repo, ['rev-parse', '--verify', 'refs/heads/' + branch]) !== headSha ||
        git(repo, ['branch', '--show-current']) !== 'main' || !gitIsClean(repo)) {
      throw new Error('The published PR or its branch changed before merge.');
    }
    const receipts = checkedDirectory(path.join(root, 'receipts'));
    if (!receipts) throw new Error('Missing host receipts directory.');
    const file = path.join(receipts, `${pr.number}.json`);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error('A receipt already exists for this PR.');
    if (Buffer.byteLength(JSON.stringify(receiptFor(pr, headSha))) + 1 >= receiptLimit)
      throw new Error('Verification receipt exceeds the checkpoint limit.');
    git(repo, ['merge', '--no-ff', '--no-edit', '-m', linkedMessage(parsed.commit, pr.number), headSha]);
    const mergeCommitSha = gitHead(repo);
    fs.writeFileSync(file, JSON.stringify(receiptFor(pr, mergeCommitSha)) + '\n', { flag: 'wx', mode: 0o400 });
    return mergePR(db, pr.number, mergeCommitSha);
  });
  git(repo, ['branch', '-d', branch]);
  return merged;
}
