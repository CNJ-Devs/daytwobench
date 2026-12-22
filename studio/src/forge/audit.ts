import { hashBuffer } from '../core/hash.js';
import { matchesTaskSequence } from '../core/run-progress.js';
import { isGitOid } from '../core/patterns.js';
import { readLocalFile } from '../core/safe-files.js';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { git, gitRaw, mergeStatus, type CommitRecord } from '../core/git.js';
import type { ArmRunState, ExamManifest, TaskRunRecord } from '../core/types.js';
import { checkReference, readForge, receiptFor, type PullRequest } from './forge-cli.mjs';

function ratio(passed: number, total: number) {
  return { passed, total, rate: total > 0 ? passed / total : null };
}

export function validForgeRatios(forge: ForgeAudit, tasks: number, merged: number) {
  // A merged PR may close several issues. Every unmerged task still leaves at least one gap.
  const closed = forge.autoClosed;
  const { issueCount, openIssueCount, prCount } = forge;
  if (![issueCount, openIssueCount, prCount, forge.mergedPrs, forge.evaluatedCommits, tasks, merged].every(n => Number.isSafeInteger(n) && n >= 0) ||
      merged > tasks || forge.mergedPrs > prCount || openIssueCount > issueCount || typeof forge.valid !== 'boolean') return false;
  if (forge.valid) {
    // Host-managed task issues close once. Each PR can also close each
    // additional issue once, even if it was reopened after a previous merge.
    const available = issueCount - openIssueCount;
    const maxClosures = merged + merged * (available - merged);
    if (forge.problems.length || forge.mergedPrs !== merged || prCount < merged || available < merged ||
        forge.refs.passed !== merged || forge.evidence.passed !== merged ||
        closed.total - closed.passed !== tasks - merged || closed.passed < merged ||
        closed.passed > maxClosures) return false;
  }
  return forge.evaluatedCommits === merged &&
    forge.refs.total === tasks && forge.evidence.total === tasks && forge.refs.passed <= merged &&
    forge.evidence.passed <= merged && closed.total >= tasks && closed.total - closed.passed >= tasks - merged &&
    (merged > 0 || closed.passed === 0) &&
    [forge.refs, forge.evidence, forge.autoClosed].every(({ passed, total, rate }) =>
      Number.isSafeInteger(passed) && Number.isSafeInteger(total) && passed >= 0 && passed <= total &&
      rate === ratio(passed, total).rate);
}

export const receiptLimit = 8 * 1024 * 1024;

// Return the verified bytes so a branch never performs a second, unchecked copy.
export function verifiedReceipt(armDir: string, pr: PullRequest, maxBytes = receiptLimit) {
  const relative = 'forge/receipts/' + pr.number + '.json';
  try {
    const bytes = readLocalFile(path.join(armDir, relative), maxBytes);
    if (bytes && pr.mergeCommitSha && isDeepStrictEqual(JSON.parse(bytes), receiptFor(pr, pr.mergeCommitSha)))
      return { relative, bytes };
  } catch { /* A missing or unreadable receipt cannot prove a merge. */ }
}

export function mergeChecks(repo: string, requests: PullRequest[]) {
  const merged = requests.filter(pr => pr.state === 'merged');
  const ids = [...new Set(merged.flatMap(pr => [pr.mergeCommitSha, pr.headSha]))];
  if (!ids.every(isGitOid)) throw new Error('Invalid merge history.');
  const commits = new Map<string, CommitRecord>();
  // Bound the output of each Git process. NUL separates multiline messages
  // from metadata. Reject missing, extra or reordered records before use.
  const batchSize = 16;
  for (let start = 0; start < ids.length; start += batchSize) {
    const batch = ids.slice(start, start + batchSize);
    const fields = gitRaw(repo, ['show', '-s', '-z', '--no-walk=unsorted', '--no-show-signature',
      '--no-notes', '--format=%H %T %P%x00%B', ...batch, '--']).split('\0');
    if (fields.pop() !== '' || fields.length !== batch.length * 2) throw new Error('Incomplete merge history.');
    for (const [i, id] of batch.entries()) {
      const [sha, tree, ...parents] = fields[2 * i].split(' ');
      if (sha !== id || !isGitOid(tree) || !parents.every(isGitOid)) throw new Error('Invalid commit record.');
      commits.set(id, { tree, parents, message: fields[2 * i + 1] });
    }
  }
  function check(task: TaskRunRecord, pr: PullRequest, prior: string | null) {
    if (task.preCommit !== pr.baseSha || task.headSha !== pr.headSha || task.postCommit !== pr.mergeCommitSha ||
        task.prNumber !== pr.number || task.taskId !== pr.taskId || pr.headBranch !== 'feat/' + task.taskId) return 'invalid';
    return mergeStatus(commits, task, prior);
  }
  return { merged, check };
}

export function auditForge(armDir: string, arm: ArmRunState, manifest: ExamManifest) {
  const root = path.join(armDir, 'forge');
  const repo = path.join(armDir, 'repo');
  const problems: string[] = [];
  const total = manifest.tasks.length;
  const evaluatedCommits = arm.tasks.filter(task => task.postCommit).length;
  const stats = {
    valid: false, issueCount: 0, openIssueCount: 0, prCount: 0, mergedPrs: 0,
    evaluatedCommits, refs: ratio(0, total), evidence: ratio(0, total), autoClosed: ratio(0, total), problems,
  };
  try {
    if (!matchesTaskSequence(arm, manifest)) throw new Error('Invalid task sequence.');
    const store = readForge(root);
    stats.valid = true;
    stats.issueCount = store.issues.length;
    stats.openIssueCount = store.issues.filter(issue => issue.state === 'open').length;
    stats.prCount = store.pullRequests.length;
    const { merged, check } = mergeChecks(repo, store.pullRequests);
    stats.mergedPrs = merged.length;
    const main = git(repo, ['rev-list', '--first-parent', 'refs/heads/main', '--']).split('\n');
    const mainline = new Set(main);
    const issues = new Map(store.issues.map(issue => [issue.id, issue]));
    const mergedTasks = new Set(merged.map(pr => pr.taskId));
    let refs = 0, complete = 0, closed = 0, expectedClosures = 0;
    let prior = arm.onboarding.postCommit ?? arm.seedCommit ?? null;
    const requiredMerges = arm.status === 'completed' ? total : evaluatedCommits;
    for (const [index, task] of manifest.tasks.entries()) {
      const rec = arm.tasks[index];
      if (rec.issueId !== undefined || rec.ticketSha256) {
        const ticket = issues.get(rec.issueId!);
        if (!ticket || ticket.title !== task.title.trim() || rec.ticketSha256 && hashBuffer(ticket.body) !== rec.ticketSha256) {
          problems.push(task.id + ' has a missing or altered managed issue.');
        }
      }
      if (arm.status !== 'completed' && !rec.postCommit && !mergedTasks.has(task.id)) {
        expectedClosures++;
        continue;
      }
      const pr = rec.prNumber ? store.pullRequests[rec.prNumber - 1] : undefined;
      if (pr?.state !== 'merged' || pr.taskId !== task.id || !pr.mergeCommitSha) {
        problems.push(`${task.id} has no matching merged PR.`);
        expectedClosures++;
        continue;
      }
      const { mergeCommitSha: sha, number } = pr;
      const status = mainline.has(sha) ? check(rec, pr, prior) : 'invalid';
      if (status === 'verified') refs++;
      else if (status === 'reference') problems.push(`PR #${number} has no unique mainline reference.`);
      else problems.push(`PR #${number} does not match the verified mainline merge.`);
      prior = sha;
      const verified = pr.checks.length === manifest.verifyCommands.length &&
        pr.checks.every((c, i) => c.command === manifest.verifyCommands[i] && c.passed && c.exitCode === 0) &&
        verifiedReceipt(armDir, pr);
      if (!verified) problems.push(`PR #${number} checks do not match the host receipt.`);
      const body = pr.body.replace(/\b(?:closes|fixes|refs)\s+#\d+/gi, '').trim();
      if (verified && body && (manifest.verifyCommands.some(cmd => body.includes(cmd)) ||
          /\b(test(?:ed|ing|s)?|checks?|verification|verified|passed|validated|validation|green)\b|验证|测试/i.test(body))) {
        complete++;
      } else if (verified) problems.push(`PR #${number} has no verification evidence in its description.`);
      const reference = checkReference(pr, sha);
      const targets = new Set([...pr.closingIssues, rec.issueId]);
      expectedClosures += targets.size;
      for (const id of targets) {
        const issue = id ? issues.get(id) : undefined;
        if (id && pr.closingIssues.includes(id) &&
          issue?.state === 'closed' && issue.closeReason === 'completed' &&
          issue.comments.some(c => c.body === reference || c.body.includes(`Merged PR #${number} in ${sha}`) &&
            pr.checks.every(check => c.body.includes(check.command)))) {
          // A matching issue comment cannot substitute for either independent proof.
          if (verified && status === 'verified') closed++;
        } else problems.push(`PR #${number} is missing a verified closure for Issue #${id ?? '?'}.`);
      }
    }
    if (prior !== main[0] || merged.length !== requiredMerges) problems.push('Merged PR count or main tip differs from the task sequence.');
    stats.refs = ratio(refs, total);
    stats.evidence = ratio(complete, total);
    stats.autoClosed = ratio(closed, expectedClosures);
  } catch {
    problems.push('Forge data, Git objects or host receipts are missing or invalid.');
  }
  stats.valid = stats.valid && !problems.length;
  return stats;
}

export type ForgeAudit = ReturnType<typeof auditForge>;
