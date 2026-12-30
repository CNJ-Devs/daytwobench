import { isGitOid, taskIdPattern } from '../core/patterns.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mergeChecks, verifiedReceipt } from '../forge/audit.js';
import { git, gitDatabase, gitHead, gitIsClean, setGitIdentity } from '../core/git.js';
import { hashBuffer } from '../core/hash.js';
import { checkedDirectory, readLocalFile, writeLocalFile } from '../core/safe-files.js';
import { readForge, validateForge, type ForgeStore } from '../forge/forge-cli.mjs';
import { CatalogError } from '../core/packs.js';
import type { ArmContext } from '../adapters/base.js';
import { checkpointCli, forgeDir, provisionForge, recordCliMigration } from '../forge/runtime.js';
import { addUsage, emptyUsage, type ArmRunState, type ExamManifest, type TaskRunRecord, type TaskManifestEntry } from '../core/types.js';

export function pendingRun(dir: string, manifest: ExamManifest) {
  return {
    trackId: manifest.trackId, trackVersion: manifest.trackVersion, trackTitle: manifest.title,
    status: 'created' as const, createdAt: new Date().toISOString(), startedAt: null, finishedAt: null,
    codexHomeDir: path.join(dir, '.codex-home'), hasVerdict: false, error: null,
  };
}

export function pendingArm(armId: string, identity: Pick<ArmRunState, 'displayName' | 'paradigm'>,
  repoDir: string, tasks: TaskRunRecord[], prefix?: ArmRunState): ArmRunState {
  return {
    armId, displayName: identity.displayName, paradigm: identity.paradigm, repoDir, tasks,
    status: 'pending', startedAt: null, finishedAt: null, error: null,
    ...(prefix && { seedCommit: prefix.seedCommit, protectedBaseline: prefix.protectedBaseline }),
    onboarding: prefix?.onboarding ?? {
      status: 'pending',
      provisioningMs: 0,
      agentMs: 0,
      elapsedMs: 0,
      usage: emptyUsage(),
      postCommit: null,
      promptSha256: null,
      binIntegrityBefore: [],
      binIntegrityAfter: [],
      trackedFilesAdded: 0,
      trackedFilesDeleted: 0,
      activeMdDelta: 0,
      metaOrSpecMdDelta: 0,
      skillMdDelta: 0,
      error: null,
    },
  };
}

// A retry retains the attempt counter, but the next managed issue needs a fresh ticket digest. A branch starts a new attempt history.
export function pendingTask(task: Pick<TaskManifestEntry, 'id' | 'title' | 'order'> | TaskRunRecord): TaskRunRecord {
  const previous = 'taskId' in task ? task : undefined;
  return {
    taskId: 'id' in task ? task.id : task.taskId, order: task.order, title: task.title,
    status: 'pending', attempt: previous?.attempt ?? 0, threadId: null,
    preCommit: null, postCommit: null, elapsedMs: 0, startedAt: null, finishedAt: null,
    turns: 0, oracleTurns: 0, usage: emptyUsage(), oracleUsage: emptyUsage(),
    promptSha256: previous?.promptSha256 ?? null, ticketSha256: null,
    binIntegrityBefore: [], binIntegrityAfter: [], commandCount: 0, lastMessage: '', error: null,
  };
}

// A normal clone exposes future solutions through remote refs and loose objects.
// Fetch the selected prefix only, with no tags, remotes, alternates or FETCH_HEAD.
export function checkoutPrefix(repo: string, source: string, before: string) {
  ensure(isGitOid(before) && gitDatabase(source));
  ensure(checkedDirectory(repo, true) && !fs.readdirSync(repo).length);
  git(repo, ['init', '-q', '--template=', '-b', 'main']);
  git(repo, ['fetch', '--no-tags', '--no-write-fetch-head', '--', source, before]);
  git(repo, ['reset', '--hard', before]);
  setGitIdentity(repo);
  ensure(git(repo, ['rev-parse', 'HEAD']) === before);
}

const checkpointFailure = () => new CatalogError('Checkpoint verification failed. Inspect the saved run or request a full retry.', 409);
function ensure(condition: unknown): asserts condition {
  if (!condition) throw checkpointFailure();
}
type Stage = ArmRunState['onboarding'] | TaskRunRecord;
function snapshotLocation(armDir: string, stage: Stage) {
  const taskId = 'taskId' in stage ? stage.taskId : undefined;
  ensure(taskId === undefined || taskIdPattern.test(taskId));
  const file = path.join(armDir, 'checkpoints', 'forge-after-' + (taskId ?? 'onboarding') + '.json');
  return { taskId, file };
}

const checkpointLimit = 64 * 1024 * 1024;

export function checkpoint(armDir: string, stage: Stage) {
  ensure(stage.status === 'running' && isGitOid(stage.postCommit));
  const { taskId, file } = snapshotLocation(armDir, stage);
  const forge = readForge(path.join(armDir, 'forge'));
  const bytes = JSON.stringify({ taskId, postCommit: stage.postCommit, forge }) + '\n';
  if (Buffer.byteLength(bytes) > checkpointLimit) throw new Error('Forge checkpoint exceeds the 64 MiB limit.');
  writeLocalFile(file, bytes);
  stage.checkpointSha256 = hashBuffer(bytes);
  return 'passed' as const;
}

function readCheckpoint(dir: string, stage: Stage) {
  ensure(stage.status === 'passed' && stage.postCommit && isGitOid(stage.postCommit));
  const { taskId, file } = snapshotLocation(dir, stage);
  const bytes = readLocalFile(file, checkpointLimit);
  ensure(bytes && hashBuffer(bytes) === stage.checkpointSha256);
  const data = JSON.parse(bytes);
  ensure(data.taskId === taskId && data.postCommit === stage.postCommit);
  return { postCommit: stage.postCommit, forge: validateForge(data.forge) };
}

export interface ResumePoint { count: number; postCommit: string; taskId: string; forge: ForgeStore }

export function restorePrefix(ctx: ArmContext, source: ArmRunState, point: ResumePoint) {
  checkoutPrefix(ctx.repoDir, source.repoDir, point.postCommit);
  provisionForge(ctx, point.forge);
  recordCliMigration(forgeDir(ctx), source, point.count);
  for (const pr of point.forge.pullRequests) {
    if (pr.state !== 'merged') continue;
    const receipt = verifiedReceipt(path.dirname(source.repoDir), pr);
    ensure(receipt);
    const target = path.join(ctx.armDir, receipt.relative);
    writeLocalFile(target, receipt.bytes);
    fs.chmodSync(target, 0o444);
  }
}

export function verifiedPrefix(arm: ArmRunState, count: number): ResumePoint {
  try {
    const dir = path.dirname(arm.repoDir);
    ensure(gitDatabase(arm.repoDir) && arm.seedCommit);
    const start = readCheckpoint(dir, arm.onboarding);
    ensure(!start.forge.pullRequests.some(pr => pr.state === 'merged') &&
      git(arm.repoDir, ['show', '-s', '--format=%P', start.postCommit]) === arm.seedCommit);
    if (count === 0) return { count, taskId: 'onboarding', ...start };
    const task = arm.tasks[count - 1];
    const { postCommit, forge } = readCheckpoint(dir, task);
    const { merged, check } = mergeChecks(arm.repoDir, forge.pullRequests);
    ensure(merged.length === count);
    let base = start.postCommit;
    for (const [index, t] of arm.tasks.slice(0, count).entries()) {
      const pr = t.prNumber ? forge.pullRequests[t.prNumber - 1] : undefined;
      if (t !== task) {
        const snapshot = readCheckpoint(dir, t).forge;
        ensure(snapshot.pullRequests.filter(item => item.state === 'merged').length === index + 1);
        for (const prior of arm.tasks.slice(0, index + 1)) {
          const item = prior.prNumber && snapshot.pullRequests[prior.prNumber - 1];
          ensure(item && item.state === 'merged' && item.taskId === prior.taskId && item.mergeCommitSha === prior.postCommit);
        }
      }
      ensure(t.status === 'passed' && t.postCommit && pr?.taskId === t.taskId && pr.state === 'merged' &&
        pr.closingIssues.includes(t.issueId!) && check(t, pr, base) === 'verified');
      ensure(verifiedReceipt(dir, pr));
      base = t.postCommit;
    }
    return { count, postCommit, taskId: task.taskId, forge };
  } catch { throw checkpointFailure(); }
}

function checkCli(arm: ArmRunState, refreshAt?: number) {
  try { ensure(checkpointCli(arm, refreshAt)); }
  catch { throw checkpointFailure(); }
}

export function resumePoint(arm: ArmRunState, options: { full?: boolean; fromCheckpoint?: boolean }) {
  if (options.full) return null;
  const end = arm.tasks.findIndex(t => t.status !== 'passed');
  const count = end < 0 ? arm.tasks.length : end;
  if ((count ? arm.tasks[count - 1] : arm.onboarding).checkpointSha256) {
    const point = verifiedPrefix(arm, count);
    checkCli(arm);
    return point;
  }
  if (count || arm.onboarding.status === 'passed') throw checkpointFailure();
  if (options.fromCheckpoint) throw new CatalogError('No verified checkpoint is available for this workflow.', 409);
  return null;
}

// A paused delivery has no disposable completed suffix. Only an unstarted arm
// or an interrupted first setup can legitimately have no checkpoint.
export function pausedPoint(arm: ArmRunState) {
  const point = resumePoint(arm, {});
  const rest = arm.tasks.slice(point?.count ?? 0);
  ensure(rest.every(t => t.status === 'pending' && !t.postCommit && !t.checkpointSha256));
  try {
    if (!point) {
      ensure(arm.onboarding.status === 'pending' && !arm.onboarding.postCommit && !arm.onboarding.checkpointSha256 &&
        rest.every(t => !t.preCommit && !t.startedAt && !t.issueId));
      if (arm.pauseReason === 'operator') {
        ensure(!arm.seedCommit && !fs.existsSync(arm.repoDir));
        return null;
      }
      ensure(arm.seedCommit && gitDatabase(arm.repoDir));
    }
    // An interrupted feature branch may be dirty. Never roll back a later mainline.
    ensure(git(arm.repoDir, ['rev-parse', 'refs/heads/main']) === (point?.postCommit ?? arm.seedCommit));
    if (point && arm.pauseReason === 'operator') {
      const forge = readForge(path.join(path.dirname(arm.repoDir), 'forge'));
      ensure(gitHead(arm.repoDir) === point.postCommit && gitIsClean(arm.repoDir) &&
        git(arm.repoDir, ['branch', '--show-current']) === 'main' && isDeepStrictEqual(forge, point.forge));
    }
  } catch { throw checkpointFailure(); }
  return point;
}

// Unverified turns still consumed the arm's budget. Keep their charges separate
// from the next task's fresh session and from every verified receipt.
export function interruptedUsage(arm: ArmRunState, point: ResumePoint | null) {
  const usage = arm.interruptedUsage ?? { usage: emptyUsage(), routerUsage: emptyUsage(), oracleUsage: emptyUsage() };
  const interrupted = point ? arm.tasks.slice(point.count) : [arm.onboarding, ...arm.tasks];
  let prior = usage;
  for (const step of interrupted) {
    prior = {
      usage: addUsage(prior.usage, step.usage),
      routerUsage: addUsage(prior.routerUsage, step.routerUsage ?? emptyUsage()),
      oracleUsage: addUsage(prior.oracleUsage, step.oracleUsage ?? emptyUsage()),
    };
  }
  return prior;
}

// Prepare every replacement off the live paths. A failed save must also undo
// Git cleanup, transcript archival and CLI migration, not just the last rename.
export function commitResume(runDir: string, targets: { arm: ArmRunState; armDir: string; point: ResumePoint | null }[],
  save: () => void) {
  const stage = fs.mkdtempSync(path.join(runDir, '.resume-'));
  const moves: [string, string][] = [];
  let archive: string | undefined;
  let moved = 0;
  try {
    for (const { arm, armDir, point } of targets) {
      if (!point) {
        if (checkedDirectory(armDir)) {
          if (!archive) {
            archive = path.join(runDir, 'attempts');
            if (!checkedDirectory(archive)) moves.push([fs.mkdtempSync(path.join(stage, 'attempts-')), archive]);
          }
          moves.push([armDir, path.join(archive, randomUUID())]);
        }
        continue;
      }
      const candidate = path.join(stage, arm.armId);
      const next = { ...arm, repoDir: path.join(candidate, 'repo') };
      // Operator pauses already have a clean checkout. Only Forge can change.
      const clean = arm.pauseReason === 'operator';
      const source = clean ? path.join(armDir, 'forge') : armDir;
      const replacement = clean ? path.join(candidate, 'forge') : candidate;
      fs.cpSync(source, replacement, { recursive: true, mode: fs.constants.COPYFILE_FICLONE,
        filter(file) {
          if (file === arm.repoDir) return false; // Never copy an interrupted work tree.
          const stat = fs.lstatSync(file);
          ensure(stat.isDirectory() || stat.isFile() && stat.nlink === 1);
          return true;
        },
      });
      checkCli(next, point.count);
      if (!clean) {
        checkoutPrefix(next.repoDir, arm.repoDir, point.postCommit);
        restoreArtifacts(next, point);
      }
      moves.push([source, path.join(stage, randomUUID())], [replacement, source]);
    }
    for (const [from, to] of moves) {
      fs.renameSync(from, to);
      moved++;
    }
    save();
  } catch (error) {
    const failures = [];
    while (moved) {
      const [from, to] = moves[--moved];
      try { fs.renameSync(to, from); }
      catch (failure) { failures.push(failure); }
    }
    // Never delete the only surviving copy if the filesystem also rejects rollback.
    if (failures.length) throw new AggregateError([error, ...failures], 'Could not restore the paused workflows.');
    fs.rmSync(stage, { recursive: true, force: true });
    throw error;
  }
  fs.rmSync(stage, { recursive: true, force: true });
}

// Keep previous logs for inspection, outside the active attempt's transcript.
export function restorePoint(arm: ArmRunState, point: ResumePoint) {
  checkCli(arm, point.count);
  const repo = arm.repoDir;
  ensure(gitDatabase(repo));
  git(repo, ['switch', '--discard-changes', '-q', 'main']);
  git(repo, ['reset', '--hard', point.postCommit]);
  git(repo, ['clean', '-ffdx']);
  const branches = new Set(git(repo, ['branch', '--format=%(refname:short)']).split('\n'));
  for (const task of arm.tasks.slice(point.count)) {
    ensure(taskIdPattern.test(task.taskId));
    const branch = 'feat/' + task.taskId;
    if (branches.has(branch)) git(repo, ['branch', '-D', branch]);
  }
  restoreArtifacts(arm, point);
}

function restoreArtifacts(arm: ArmRunState, point: ResumePoint) {
  const dir = path.dirname(arm.repoDir);
  const archive = path.join(dir, 'attempts', randomUUID());
  const save = (file: string) => {
    const source = path.join(dir, file);
    if (!checkedDirectory(path.dirname(source))) return;
    const stat = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!stat) return;
    ensure(stat.isFile() && stat.nlink === 1);
    const dest = path.join(archive, file);
    checkedDirectory(path.dirname(dest), true);
    fs.renameSync(source, dest);
  };
  for (const task of arm.tasks.slice(point.count)) {
    ensure(taskIdPattern.test(task.taskId));
    for (const [folder, ext] of [['raw', 'jsonl'], ['last', 'md'], ['oracle', 'jsonl'], ['prompts', 'txt']]) {
      save(folder + '/' + task.taskId + '.' + ext);
    }
    save('checkpoints/forge-after-' + task.taskId + '.json');
  }
  const receipts = checkedDirectory(path.join(dir, 'forge/receipts'));
  ensure(receipts);
  for (const name of fs.readdirSync(receipts)) if (/^\d+\.json$/.test(name) &&
    !point.forge.pullRequests.some(pr => pr.state === 'merged' && name === pr.number + '.json')) save('forge/receipts/' + name);
  const previous = path.join(dir, 'forge/state');
  // A previous restore may have archived the database before it could publish the snapshot.
  if (checkedDirectory(previous)) {
    checkedDirectory(archive, true);
    fs.renameSync(previous, path.join(archive, 'forge-state'));
  }
  writeLocalFile(path.join(previous, 'issues.json'), JSON.stringify(point.forge) + '\n');
  readForge(path.join(dir, 'forge'));
}
