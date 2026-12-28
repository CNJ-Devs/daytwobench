import { DiagnosticError } from './diagnostics.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { directoryNames, withLocalFile } from './safe-files.js';
import type { IntegrityObject } from './types.js';
import type { Pack } from './packs.js';

export function hashBuffer(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function hashDescriptor(fd: number) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let bytes: number;
  while ((bytes = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, bytes));
  return hash.digest('hex');
}

export function hashFile(filePath: string) {
  return hashInspectedFile(filePath, fs.lstatSync(filePath));
}

// Installed executables may be hard-linked by a package manager. Hash the
// inspected file, never a link or replacement found after discovery.
export function hashInspectedFile(filePath: string, expected: fs.Stats) {
  if (!expected.isFile()) throw new Error('Expected a regular file to hash.');
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (expected.ino !== opened.ino || expected.dev !== opened.dev ||
        expected.size !== opened.size || expected.ctimeMs !== opened.ctimeMs) {
      throw new Error('File changed before hashing.');
    }
    return hashDescriptor(fd);
  } finally { fs.closeSync(fd); }
}

export const digestExclusions = ['.git', 'node_modules'] as const;

interface HashDirOptions {
  ignoreDirs?: string[];
  allowSymlinks?: boolean;
  captureText?: Map<string, string | undefined>;
  captureTree?: { prefix: string; files: Pack };
  visitDirectory?: (relative: string) => void;
}

export function listFilesSorted(rootDir: string, options: HashDirOptions = {}): string[] {
  const ignore = new Set(options.ignoreDirs ?? digestExclusions);
  const results: string[] = [];

  function walk(cur: string) {
    for (const name of directoryNames(cur)) {
      const full = path.join(cur, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        if (options.allowSymlinks) continue;
        throw new DiagnosticError('gate.noSymlinks');
      }
      // Check the entry itself before excluding a dependency or metadata tree.
      if (name.includes('\\')) throw new DiagnosticError('gate.unsafeFile');
      if (ignore.has(name)) continue;
      if (stat.isDirectory()) {
        options.visitDirectory?.(path.relative(rootDir, full));
        walk(full);
      }
      else if (stat.isFile()) results.push(path.relative(rootDir, full));
      else throw new DiagnosticError('gate.regularFiles');
    }
  }

  walk(rootDir);
  return results.sort();
}

// Seed identity includes Git's executable bit. Public directory digests remain content-only.
export function seedDigest(root: string | Pack, modeRoot?: string) {
  const hash = crypto.createHash('sha256');
  if (typeof root !== 'string') {
    for (const [name, bytes] of root) {
      hash.update(name).update('\0').update(root.executables?.has(name) ? 'x' : '-').update(hashBuffer(bytes));
    }
    return hash.digest('hex');
  }
  for (const name of listFilesSorted(root)) {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    // Git applies checkout attributes to bytes but records only owner execute.
    // Preserve the source contract for group- or other-only execution as well.
    const source = !modeRoot || root === modeRoot ? stat : fs.lstatSync(path.join(modeRoot, name));
    if (!source.isFile()) throw new DiagnosticError('gate.regularFiles');
    hash.update(name).update('\0').update(source.mode & 0o111 ? 'x' : '-').update(hashInspectedFile(file, stat));
  }
  return hash.digest('hex');
}

export function hashDir(rootDir: string, options: HashDirOptions = {}): string {
  const { captureTree } = options;
  const files = listFilesSorted(rootDir, { ...options, visitDirectory: rel => {
    options.visitDirectory?.(rel);
    if (captureTree && rel.startsWith(captureTree.prefix)) {
      (captureTree.files.directories ??= new Set()).add(rel.slice(captureTree.prefix.length));
    }
  } });
  const h = crypto.createHash('sha256');
  for (const rel of files) {
    const full = path.join(rootDir, rel);
    h.update(`file:${rel}\0`);
    const tree = captureTree && rel.startsWith(captureTree.prefix) ? captureTree : undefined;
    if (tree || options.captureText?.has(rel)) {
      const bytes = withLocalFile(full, fd => {
        if (tree && (fs.fstatSync(fd).mode & 0o111)) {
          (tree.files.executables ??= new Set()).add(rel.slice(tree.prefix.length));
        }
        return fs.readFileSync(fd);
      });
      if (!bytes) throw new DiagnosticError('error.changedTrack');
      h.update(bytes);
      if (tree) tree.files.set(rel.slice(tree.prefix.length), bytes);
      if (options.captureText?.has(rel)) options.captureText.set(rel, bytes.toString('utf8'));
    } else h.update(fs.readFileSync(full));
    h.update('\0');
  }
  return h.digest('hex');
}

function verifyDigest(target: string, expectedSha256: string, digest: (file: string) => string): IntegrityObject {
  const checkedAt = new Date().toISOString();
  const present = fs.existsSync(target);
  const actualSha256 = present ? digest(target) : 'MISSING';
  return { matched: present && actualSha256 === expectedSha256, expectedSha256, actualSha256, checkedAt, target };
}

export function verifyFileIntegrity(target: string, expectedSha256: string) {
  return verifyDigest(target, expectedSha256, hashFile);
}

export function verifyDirIntegrity(target: string, expectedSha256: string, options?: HashDirOptions) {
  return verifyDigest(target, expectedSha256, dir => hashDir(dir, options));
}
