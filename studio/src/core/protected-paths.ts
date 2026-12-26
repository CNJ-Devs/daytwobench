import { gitDirectoryPattern, protectedDigest, unsafePathChar } from './patterns.js';
import { hashDescriptor } from './hash.js';
import fs from 'node:fs';
import path from 'node:path';
import { checkedDirectory, directoryNames, withRegularFile } from './safe-files.js';

/** Repository-relative SHA-256 digests. Executable files carry their Git mode prefix. */
export type ProtectedBaseline = Record<string, string>;

function gitMetadata(name: string): boolean {
  return gitDirectoryPattern.test(name);
}

/**
 * Patterns are case-sensitive and rooted at the repository. Each component
 * contains letters, numbers, internal spaces or . _ + @ - and two wildcards:
 * '*' matches zero or more characters and '?' matches one, including dots.
 * A whole '**' component matches zero or more components. No escapes, ranges,
 * alternation or negation. Git metadata is excluded even from wildcard matches.
 */
export function validateProtectedPattern(pattern: string): boolean {
  return typeof pattern === 'string' && pattern.split('/').every(part =>
    part.length > 0 && part.trim() === part && part !== '.' && part !== '..' && !gitMetadata(part) &&
    /^[\p{L}\p{N} ._+@*?-]+$/u.test(part) && (part === '**' || !part.includes('**')),
  );
}

// Retry only the last star, avoiding exponential regex backtracking.
function matchesName(pattern: string, name: string): boolean {
  const chars = Array.from(name);
  const tokens = Array.from(pattern);
  let i = 0, j = 0, star = -1, retry = 0;
  while (i < chars.length) {
    if (tokens[j] === '*') {
      star = j++;
      retry = i;
    } else if (tokens[j] === '?' || tokens[j] === chars[i]) {
      i++;
      j++;
    } else if (star >= 0) {
      j = star + 1;
      i = ++retry;
    } else {
      return false;
    }
  }
  while (tokens[j] === '*') j++;
  return j === tokens.length;
}

// Keep the remaining patterns for each directory. An empty suffix matches
// the entry itself. Any nonempty suffix can protect a descendant.
function expand(patterns: Set<string>): Set<string> {
  for (const pattern of patterns) {
    if (pattern === '**' || pattern.startsWith('**/')) patterns.add(pattern.slice(3));
  }
  return patterns;
}

function advance(patterns: Set<string>, name: string): Set<string> {
  const next = new Set<string>();
  for (const pattern of patterns) {
    if (!pattern) continue;
    const slash = pattern.indexOf('/');
    const head = slash < 0 ? pattern : pattern.slice(0, slash);
    if (head === '**') next.add(pattern);
    else if (matchesName(head, name)) next.add(slash < 0 ? '' : pattern.slice(slash + 1));
  }
  return expand(next);
}

function compile(patterns: string[]): Set<string> {
  for (const pattern of patterns) {
    if (!validateProtectedPattern(pattern)) throw new Error('Unsafe protected path pattern.');
  }
  return expand(new Set(patterns));
}

export function overlapsProtectedPaths(files: Iterable<string>, patterns: string[]): boolean {
  const initial = compile(patterns);
  for (const file of files) if (file.split('/').reduce(advance, initial).has('')) return true;
  return false;
}

function safeName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !gitMetadata(name) && !unsafePathChar.test(name);
}

function validateBaseline(baseline: ProtectedBaseline, patterns: Set<string>) {
  if (!baseline || typeof baseline !== 'object' ||
      (Object.getPrototypeOf(baseline) !== Object.prototype && Object.getPrototypeOf(baseline) !== null)) {
    throw new Error('Invalid protected baseline.');
  }
  for (const [file, digest] of Object.entries(baseline)) {
    const parts = file.split('/');
    if (!parts.every(safeName) || !parts.reduce(advance, patterns).has('') ||
        typeof digest !== 'string' || !protectedDigest.test(digest)) {
      throw new Error('Unsafe protected baseline entry.');
    }
  }
}

// Scan a quiescent offline tree directly, including ignored files. Never use a
// baseline path to open a file. A link at a possible parent is itself unsafe,
// even when the glob has no seed matches.
function scan(root: string, patterns: Set<string>) {
  const files = new Map<string, string>();
  const unsafe = new Set<string>();
  function walk(directory: string, prefix: string, pending: Set<string>) {
    for (const name of directoryNames(directory)) {
      if (gitMetadata(name)) continue;
      const next = advance(pending, name);
      if (!next.size) continue;
      const relative = prefix + name;
      const full = path.join(directory, name);
      try {
        if (!safeName(name)) throw new Error('Unsafe file name.');
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) throw new Error('Unexpected symlink.');
        if (stat.isDirectory()) {
          if (next.size > 1 || !next.has('')) walk(full, relative + '/', next);
        } else if (next.has('')) {
          files.set(relative, withRegularFile(full, stat, (fd, opened) =>
            (opened.mode & 0o100 ? '100755:' : '') + hashDescriptor(fd)));
        }
      } catch {
        unsafe.add(relative);
      }
    }
  }
  try {
    const directory = checkedDirectory(root);
    if (!directory) throw new Error('Missing root.');
    walk(directory, '', patterns);
  } catch {
    unsafe.add('.');
  }
  return { files, unsafe };
}

// A failed observation must not erase readable siblings. Trusted baselines remain all-or-nothing.
export function observeProtectedPaths(root: string, patterns: string[]): ProtectedBaseline {
  return Object.fromEntries(scan(root, compile(patterns)).files);
}

export function captureProtectedPaths(root: string, patterns: string[]): ProtectedBaseline {
  const { files, unsafe } = scan(root, compile(patterns));
  if (unsafe.size) throw new Error(`Unsafe or unreadable protected path: ${unsafe.values().next().value}`);
  return Object.fromEntries(files);
}

/** Include unsafe parents and missing descendants. A lone dot denotes the root. */
export function changedProtectedPaths(root: string, patterns: string[], baseline: ProtectedBaseline): string[] {
  const compiled = compile(patterns);
  validateBaseline(baseline, compiled);
  const { files, unsafe: changed } = scan(root, compiled);
  for (const [file, digest] of files) {
    if (!Object.hasOwn(baseline, file) || baseline[file] !== digest) changed.add(file);
  }
  for (const file of Object.keys(baseline)) {
    if (!files.has(file)) changed.add(file);
  }
  return [...changed].sort();
}
