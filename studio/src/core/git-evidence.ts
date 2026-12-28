import { hasLocalHomePath, embeddedCredential, isGitOid, privateKeyHeader, sensitiveFilePart } from './patterns.js';
import fs from 'node:fs';
import path from 'node:path';
import { listFilesSorted } from './hash.js';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { deflateSync, inflateSync } from 'node:zlib';
import { isUtf8 } from 'node:buffer';
import type { CommitMap } from './provenance-model.js';
import { archiveLimit, verified } from './evidence-archive.js';
import { containsProviderSecret } from './codex-home.js';
import { gitDatabase, gitEvidenceEnv, mergeStatus, setGitIdentity, type CommitRecord } from './git.js';

type ArmHistory = CommitMap[string];
type ObjectData = { kind: 'commit' | 'tree' | 'blob'; data: Buffer };
type TreeEntry = { id: string; name: string; directory: boolean; executable: boolean };
const identity = '# v2 git bundle\n';
const sha256Identity = '# v3 git bundle\n@object-format=sha256\n';
export const proofTip = (history: ArmHistory) => history.lastMergedCommit ?? history.onboardingCommit ?? history.seedCommit;

// A cancelled task can stop either side of its first attempt.
export function validTaskStatus(task: ArmHistory['tasks'][string], previous: string | null, attempted?: boolean) {
  if (task.postCommit) return attempted !== false && ['passed', 'failed', 'cancelled'].includes(task.status);
  if (task.preCommit != null && (!isGitOid(task.preCommit) || task.preCommit !== previous)) return false;
  if (attempted === false && (task.preCommit || task.headSha !== undefined || task.prNumber !== undefined)) return false;
  if (task.status === 'cancelled') return true;
  if (task.status === 'failed') return attempted !== false;
  return attempted !== true && !task.preCommit && (task.status === 'pending' || task.status === 'not_reached');
}

export function packGitHistory(repo: string, tip: string) {
  verified(isGitOid(tip) && gitDatabase(repo));
  // All reachable history, no prerequisites, no object reuse and no deltas.
  // This is a normal Git bundle with a deliberately small verification grammar.
  const pack = execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    'pack-objects', '--stdout', '--revs', '--threads=1', '--window=0', '--depth=0', '--no-reuse-delta', '--no-reuse-object'], {
    cwd: repo, input: tip + '\n', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: archiveLimit, timeout: 120_000,
    env: gitEvidenceEnv(),
  });
  return Buffer.concat([Buffer.from((tip.length === 40 ? identity : sha256Identity) + tip + ' refs/heads/evidence\n\n'), pack]);
}

export function verifyPublicGitText(text: string, exporting: boolean) {
  const assignment = /\b(?:password|api[_-]?key|private[_-]?key|(?:access|bearer|profile)[_-]?token)["']?\s*[:=]\s*["'][a-z0-9_.+-]{8,}/i;
  const auth = /https?:\/\/[^\s/@:]+:[^\s/@]+@|\bBearer\s+[a-z0-9_.+-]{14,}/i;
  verified(!hasLocalHomePath(text) && ![privateKeyHeader, embeddedCredential, assignment, auth].some(pattern => pattern.test(text)) &&
    (!exporting || !containsProviderSecret(text)), 'Git history contains a private path or credential. The original commits cannot be safely published.');
}

function readObjects(bundle: Buffer, tip: string, exporting: boolean, budget: { bytes: number }) {
  const prefix = Buffer.from((tip.length === 40 ? identity : sha256Identity) + tip + ' refs/heads/evidence\n\n');
  verified(isGitOid(tip) && bundle.subarray(0, prefix.length).equals(prefix));
  const width = tip.length / 2;
  const format = width === 20 ? 'sha1' : 'sha256';
  const pack = bundle.subarray(prefix.length, -width);
  verified(pack.toString('ascii', 0, 4) === 'PACK' && pack.readUInt32BE(4) === 2);
  verified(createHash(format).update(pack).digest().equals(bundle.subarray(-width)), 'Git pack checksum mismatch.');
  const count = pack.readUInt32BE(8);
  verified(count > 0 && count <= 250_000);
  const objects = new Map<string, ObjectData>();
  let offset = 12;
  const kinds = [null, 'commit', 'tree', 'blob'] as const;
  for (let index = 0; index < count; ++index) {
    let byte = pack[offset++];
    const kind = kinds[(byte >> 4) & 7];
    verified(kind, 'Unsupported Git object type.');
    let size = byte & 15;
    let shift = 4;
    while (byte & 128) {
      verified(offset < pack.length && shift < 32);
      byte = pack[offset++];
      size += (byte & 127) * 2 ** shift;
      shift += 7;
    }
    budget.bytes -= size;
    verified(size <= 64 * 1024 * 1024 && budget.bytes >= 0);
    const info = inflateSync(pack.subarray(offset), { info: true, maxOutputLength: Math.max(1, size) }) as unknown as
      { buffer: Buffer; engine: { bytesWritten: number } };
    verified(info.engine.bytesWritten > 0 && info.buffer.length === size);
    offset += info.engine.bytesWritten;
    const id = createHash(format).update(kind + ' ' + size + '\0').update(info.buffer).digest('hex');
    verified(!objects.has(id));
    if (kind !== 'tree') verifyPublicGitText(info.buffer.toString('utf8'), exporting);
    objects.set(id, { kind, data: info.buffer });
  }
  verified(offset === pack.length);
  return objects;
}

function readTree(bytes: Buffer, width: number, exporting: boolean) {
  const entries: TreeEntry[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < bytes.length;) {
    const space = bytes.indexOf(32, i);
    const end = bytes.indexOf(0, space + 1);
    verified(space > i && end > space + 1 && end + 1 + width <= bytes.length);
    const mode = bytes.toString('utf8', i, space);
    const raw = bytes.subarray(space + 1, end);
    verified(['40000', '100644', '100755'].includes(mode) && isUtf8(raw), 'Git links and non-regular entries cannot be exported.');
    const name = raw.toString();
    // Inspect every reachable tree component, including names deleted before the tip.
    verifyPublicGitText(name, exporting);
    const key = name.normalize('NFKC').toLowerCase();
    verified(!seen.has(key) && !/[\\/: \t]$|[\\/:\0-\x1f\x7f]|\.$/.test(key) &&
      !sensitiveFilePart.test(key),
      'Unsafe or private Git path.');
    seen.add(key);
    const id = bytes.toString('hex', end + 1, end + 1 + width);
    entries.push({ id, name, directory: mode === '40000', executable: mode === '100755' });
    i = end + 1 + width;
  }
  return entries;
}

// No process, Git command, working tree, hooks, checkout filters or network
// access are needed for static verification of an untrusted archive.
export function inspectGitHistory(bundle: Buffer, history: ArmHistory, exporting = false, budget = { bytes: archiveLimit * 2 }) {
  const tip = proofTip(history);
  verified(tip && history.seedCommit && isGitOid(history.seedCommit));
  const objects = readObjects(bundle, tip, exporting, budget);
  const commits = new Map<string, CommitRecord>();
  const trees = new Map<string, TreeEntry[]>();
  const visited = new Set<string>();
  const queue = [{ id: tip, expected: 'commit' }];
  for (let i = 0; i < queue.length; i++) {
    const { id, expected } = queue[i];
    const object = objects.get(id);
    verified(object?.kind === expected, 'Missing or invalid reachable Git object.');
    if (visited.has(id)) continue;
    visited.add(id);
    if (expected === 'commit') {
      const raw = object.data.toString('utf8');
      const end = raw.indexOf('\n\n');
      const head = raw.slice(0, end).split('\n');
      const tree = head[0].slice(5);
      const parents = head.filter(s => s.startsWith('parent ')).map(s => s.slice(7));
      verified(end > 0 && head[0].startsWith('tree ') && isGitOid(tree) && parents.length <= 2 && parents.every(isGitOid));
      if (!parents.length) verified(id === history.seedCommit, 'Unexpected Git root.');
      commits.set(id, { parents, tree, message: raw.slice(end + 2) });
      queue.push({ id: tree, expected: 'tree' }, ...parents.map(p => ({ id: p, expected: 'commit' })));
    } else if (expected === 'tree') {
      const entries = readTree(object.data, tip.length / 2, exporting);
      trees.set(id, entries);
      for (const entry of entries) queue.push({ id: entry.id, expected: entry.directory ? 'tree' : 'blob' });
    }
    verified(queue.length <= 1_000_000);
  }
  verified(visited.size === objects.size && commits.get(history.seedCommit)?.parents.length === 0);
  let previous = history.onboardingCommit ?? history.seedCommit;
  if (previous !== history.seedCommit) {
    const onboarding = commits.get(previous);
    verified(onboarding?.parents.length === 1 && onboarding.parents[0] === history.seedCommit, 'Invalid onboarding history.');
  }
  let last: string | null = null;
  let incomplete = false;
  for (const task of Object.values(history.tasks)) {
    verified(validTaskStatus(task, previous), 'Invalid task history status.');
    if (!task.postCommit) {
      incomplete = true;
      continue;
    }
    verified(!incomplete, 'The task sequence does not match the mainline.');
    verified(mergeStatus(commits, task, previous) === 'verified', 'Invalid Forge merge.');
    previous = last = task.postCommit;
  }
  verified(previous === tip && last === history.lastMergedCommit);
  return {
    commits: commits.size, tip, seedTree: commits.get(history.seedCommit)!.tree,
    checkout(id: string, target: string) {
      const commit = commits.get(id);
      verified(commit && !fs.existsSync(target));
      const files = new Set<string>();
      let total = 0;
      let count = 0;
      function walk(tree: string, dir: string, depth: number) {
        verified(depth <= 64 && ++count <= 250_000);
        fs.mkdirSync(dir, { mode: 0o700 });
        for (const entry of trees.get(tree)!) {
          const dest = path.join(dir, entry.name);
          if (entry.directory) walk(entry.id, dest, depth + 1);
          else {
            const bytes = objects.get(entry.id)!.data;
            total += bytes.length;
            verified(total <= archiveLimit && ++count <= 250_000);
            fs.writeFileSync(dest, bytes, { flag: 'wx', mode: entry.executable ? 0o700 : 0o600 });
            files.add((entry.executable ? '100755 ' : '100644 ') + entry.id + ' 0\t' + path.relative(target, dest));
          }
        }
      }
      walk(commit.tree, target, 0);

      // Only verified ancestors and their trees enter the disposable repository.
      // Neither the bundle nor the host supplies Git configuration, filters or hooks.
      const db = path.join(target, '.git');
      fs.mkdirSync(db, { mode: 0o700 });
      const run = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null',
        '-c', 'core.fsmonitor=false', '-c', 'core.symlinks=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args],
        { cwd: target, env: gitEvidenceEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 120_000, maxBuffer: archiveLimit });
      run('init', '-q', '--template=', '--object-format=' + (id.length === 40 ? 'sha1' : 'sha256'));
      const reachable = new Set([id]);
      for (const oid of reachable) {
        const record = commits.get(oid);
        if (record) {
          reachable.add(record.tree);
          for (const parent of record.parents) reachable.add(parent);
        }
        for (const entry of trees.get(oid) ?? []) reachable.add(entry.id);
        const { kind, data } = objects.get(oid)!;
        const dir = path.join(db, 'objects', oid.slice(0, 2));
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const bytes = Buffer.concat([Buffer.from(kind + ' ' + data.length + '\0'), data]);
        fs.writeFileSync(path.join(dir, oid.slice(2)), deflateSync(bytes, { level: 1 }), { flag: 'wx', mode: 0o400 });
      }
      fs.writeFileSync(path.join(db, 'refs/heads/main'), id + '\n', { flag: 'wx', mode: 0o600 });
      fs.writeFileSync(path.join(db, 'HEAD'), 'ref: refs/heads/main\n');
      setGitIdentity(target);
      run('read-tree', id);
      const index = run('ls-files', '--stage', '-z').split('\0');
      verified(index.pop() === '' && index.every(row => files.delete(row)) && !files.size, 'Git index mismatch.');
      // Apply Git's built-in checkout conversions only after proving the entire index.
      run('checkout-index', '-a', '-f');
      const paths = new Map(index.map(row => [row.slice(row.indexOf('\t') + 1), row.startsWith('100755 ')]));
      let size = 0;
      for (const relative of listFilesSorted(target, { ignoreDirs: ['.git'] })) {
        const file = path.join(target, relative);
        const stat = fs.lstatSync(file);
        size += stat.size;
        verified(paths.get(relative) === Boolean(stat.mode & 0o100), 'Unexpected checkout mode.');
        verified(paths.delete(relative) && stat.isFile() && stat.nlink === 1 && size <= archiveLimit, 'Unexpected checkout contents.');
        fs.chmodSync(file, stat.mode & 0o100 ? 0o700 : 0o600);
      }
      verified(!paths.size, 'Incomplete Git checkout.');
    },
  };
}
