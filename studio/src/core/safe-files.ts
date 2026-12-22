import { modelIdPattern } from './patterns.js';
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function canonicalPath(file: string) {
  const absolute = path.resolve(file);
  return process.platform === 'darwin' ? absolute.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1') : absolute;
}

// Only macOS's root-owned /tmp and /var aliases are permitted. Check each
// parent before creating a child, including when reopening an imported run.
export function checkedDirectory(dir: string, create = false): string | undefined {
  const target = canonicalPath(dir);
  let current = path.parse(target).root;
  for (const name of target.slice(current.length).split(path.sep)) {
    current = path.join(current, name);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      if (!create) return undefined;
      try { fs.mkdirSync(current, { mode: 0o700 }); }
      catch (error) {
        // Two workers can create the same parent. Never accept a link from the winner.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !fs.lstatSync(current).isDirectory()) throw error;
      }
    } else if (!stat.isDirectory()) throw new Error('Unsafe directory in the local evidence path.');
  }
  return target;
}

// Lossy decoding could make two distinct entries refer to the same path.
export function directoryNames(dir: string) {
  return fs.readdirSync(dir, { encoding: 'buffer' }).map(entry => {
    if (!isUtf8(entry)) throw new Error('Invalid file name encoding.');
    return entry.toString();
  });
}

function regular(stat: fs.Stats) {
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected an unlinked, regular evidence file.');
}

// Only a regular-to-regular replacement can be retried by state readers.
export class FileReplaced extends Error {}
export class FileTooLarge extends Error {}

// Keep the file inspected by the caller bound to the descriptor it reads.
export function withRegularFile<T>(target: string, expected: fs.Stats, read: (fd: number, opened: fs.Stats) => T) {
  regular(expected);
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (opened.isFile() && opened.nlink === 0) throw new FileReplaced('File retired while opening.');
    regular(opened);
    if (expected.dev !== opened.dev || expected.ino !== opened.ino) throw new FileReplaced('File changed while opening.');
    return read(fd, opened);
  } finally { fs.closeSync(fd); }
}

export function withLocalFile<T>(file: string, read: (fd: number, size: number) => T, maxBytes = Infinity) {
  const parent = checkedDirectory(path.dirname(file));
  if (!parent) return;
  const target = path.join(parent, path.basename(file));
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;
  return withRegularFile(target, stat, (fd, opened) => {
    if (opened.size > maxBytes) throw new FileTooLarge('Evidence file changed or is too large.');
    return read(fd, opened.size);
  });
}

export function readLocalFile(file: string, maxBytes = Infinity) {
  return withLocalFile(file, fd => fs.readFileSync(fd, 'utf8'), maxBytes);
}

export function readLocalUtf8(file: string, limit: number) {
  return withLocalFile(file, fd =>
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(fd)), limit);
}

// An empty or truncated file is corruption. Only a missing entry can use the default.
export function readLocalJson(file: string, limit: number, missing?: unknown): unknown {
  const text = readLocalUtf8(file, limit);
  return text === undefined ? missing : JSON.parse(text);
}

// Invalid persisted data is a local evidence failure, separate from request validation.
export function readStored<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  file: string, limit: number, missing: T): T {
  const parsed = schema.safeParse(readLocalJson(file, limit, missing));
  if (!parsed.success) throw new Error('Invalid local evidence.');
  return parsed.data;
}

export function writeLocalFile(file: string, text: string, createParent = true, mode: 'replace' | 'exclusive' = 'replace') {
  const parent = checkedDirectory(path.dirname(file), createParent);
  if (!parent) throw new Error('Missing output directory.');
  const target = path.join(parent, path.basename(file));
  if (mode === 'replace') {
    const old = fs.lstatSync(target, { throwIfNoEntry: false });
    if (old) regular(old);
  }
  const temp = path.join(parent, '.write-' + randomUUID());
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, text);
    const disk = fs.lstatSync(temp);
    regular(disk);
    const opened = fs.fstatSync(fd);
    if (disk.ino !== opened.ino || disk.dev !== opened.dev || checkedDirectory(parent) !== parent) {
      throw new Error('Output path changed.');
    }
    // Publishing a new definition must fail if another creator won the race.
    if (mode === 'exclusive') fs.linkSync(temp, target);
    else fs.renameSync(temp, target);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
  }
}

// An exclusive publish can be interrupted between linking the completed
// file and retiring its temporary name. Only that same inode is recoverable.
export function recoverPublication(file: string) {
  const dir = checkedDirectory(path.dirname(file));
  if (!dir) return;
  const target = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!target?.isFile() || target.nlink !== 2 || target.uid !== process.getuid?.()) return;
  for (const name of fs.readdirSync(dir)) {
    if (!/^\.write-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(name)) continue;
    const temp = path.join(dir, name);
    const other = fs.lstatSync(temp, { throwIfNoEntry: false });
    if (other?.isFile() && other.dev === target.dev && other.ino === target.ino && other.nlink === 2) {
      fs.rmSync(temp, { force: true });
      return;
    }
  }
}

// The caller validates record IDs and applies its own policy for damaged entries.
export function definitionIds(dir: string): string[] {
  const directory = checkedDirectory(dir);
  return directory ? fs.readdirSync(directory).sort().filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)) : [];
}

export function createDefinition<T extends { id: string }>(
  dir: string, record: T, failure: (error: unknown) => unknown, serialize = (value: T) => JSON.stringify(value, null, 2) + '\n',
) {
  if (!modelIdPattern.test(record.id)) throw new Error('Invalid definition ID.');
  const json = serialize(record);
  const file = path.join(dir, record.id + '.json');
  try {
    writeLocalFile(file, json, true, 'exclusive');
    return record;
  } catch (error) { throw failure(error); }
}
