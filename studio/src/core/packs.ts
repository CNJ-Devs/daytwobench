import { packLimits } from './input-limits.js';
import type { MessageParams } from './diagnostics.js';
import { optionalJson } from './input.js';
import { portableKey, personalDirectoryName, embeddedCredential, privateKeyHeader, invalidPathEnd, safeIdPattern, sensitiveFilePart, sensitivePath, unsafePathChar } from './patterns.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import { checkedDirectory, directoryNames, withRegularFile } from './safe-files.js';
import { containsProviderSecret, redactCredentials, redactSecrets } from './codex-home.js';

export { packLimits } from './input-limits.js';
export class CatalogError extends Error {
  constructor(message?: string, readonly status = 400,
    readonly code = status === 409 ? 'catalog_conflict' : message ? 'invalid_catalog' : 'importUnsafe',
    readonly params?: MessageParams) { super(message ?? 'Invalid or unsafe package.'); }
}
export function requireValid(condition: unknown, message?: string, code?: string): asserts condition {
  if (!condition) throw new CatalogError(message, 400, code);
}
// Keep mode metadata separate from the bytes used for package digests.
export type Pack = Map<string, Buffer> & { executables?: Set<string>; directories?: Set<string> };
export function relativeFile(name: string) {
  const parts = name.split('/');
  return name.length <= 512 && parts.length <= 24 && !unsafePathChar.test(name) &&
    parts.every(part => part.length > 0 && !invalidPathEnd.test(part) &&
      !sensitiveFilePart.test(part.normalize('NFKC')) && !/^node_modules$/i.test(part));
}

export { portableKey };

// Reject a file used as another file's parent, regardless of upload order or
// the host's case and Unicode normalization rules.
export function packagePaths(message?: string) {
  const files = new Set<string>();
  const directories = new Set<string>();
  return (name: string, directory = false) => {
    const key = portableKey(name);
    requireValid(relativeFile(name) && !files.has(key) && (directory || !directories.has(key)), message);
    for (let index = key.indexOf('/'); index >= 0; index = key.indexOf('/', index + 1)) {
      const parent = key.slice(0, index);
      requireValid(!files.has(parent), message);
      directories.add(parent);
    }
    (directory ? directories : files).add(key);
  };
}

export function validateText(text: string, prose = false) {
  const local = /(?:^|[\s"'=:])\/(?:Users|home)\/[^/\s]+\//im;
  for (const [, name] of text.matchAll(/~\/(\.[\w-]+)/g)) {
    requireValid(!personalDirectoryName.test(name), 'Remove credentials and local home paths before importing.', 'importUnsafe');
  }
  const assignment = /\b(?:password|api[_-]?key|private[_-]?key|(?:access|bearer|profile)[_-]?token)["']?\s*[:=]\s*["']?[a-z0-9_.+-]{5,}/i;
  requireValid(![local, privateKeyHeader, embeddedCredential, assignment].some(pattern => pattern.test(text)),
    'Remove credentials and local home paths before importing.', 'importUnsafe');
  requireValid((prose ? redactCredentials : redactSecrets)(text) === text, 'Remove credentials before importing.', 'importUnsafe');
}

export function validatePackFile(name: string, bytes: Buffer, installed = false) {
  validateText(name);
  const raw = bytes.toString('utf8');
  requireValid(!containsProviderSecret(raw));
  if (installed) {
    // An already installed set can contain authentication tests and parsers.
    // Only unchanged bytes take this route. Imported or edited text is checked independently.
    requireValid(!privateKeyHeader.test(raw) && !embeddedCredential.test(raw) &&
      !/\/(?:Users|home)\/[^/\s]+\/|\bBearer\s+[a-z0-9_.+-]{20,}/i.test(raw));
    return;
  }
  validateText(raw);
  if (!/\.json$/i.test(name) || !raw.includes('\\')) return;
  // A JSON escape can conceal a path or credential from a raw byte scan.
  // Inspect the decoded representation too, including property names.
  const decoded = optionalJson(raw);
  if (decoded !== undefined) validateText(JSON.stringify(decoded));
}

function collect(installed = false) {
  const files: Pack = new Map();
  const claim = packagePaths();
  let size = 0;
  function add(file: string, content: Buffer, executable = false) {
    claim(file);
    size += content.length;
    requireValid(files.size < packLimits.files && content.length <= packLimits.fileBytes && size <= packLimits.bytes);
    validatePackFile(file, content, installed);
    files.set(file, content);
    if (executable) (files.executables ??= new Set()).add(file);
  }
  function addDirectory(name: string) {
    claim(name, true);
    validateText(name);
    (files.directories ??= new Set()).add(name);
  }
  return { files, add, addDirectory };
}

export function directoryPack(source: string, installed = false): Pack {
  requireValid(path.isAbsolute(source) && !/(?:^|[\\/])\.\.?(?:[\\/]|$)|\\|\0/.test(source));
  const root = checkedDirectory(source);
  requireValid(root && root !== path.parse(root).root && !sensitivePath(root));
  const { files, add, addDirectory } = collect(installed);
  let nodes = 0;
  function visit(dir: string, prefix = '') {
    const parent = checkedDirectory(dir);
    requireValid(parent === dir);
    const names = directoryNames(dir).sort();
    if (prefix && !names.length) addDirectory(prefix.slice(0, -1));
    for (const name of names) {
      const relative = prefix + name;
      requireValid(relativeFile(relative) && ++nodes <= packLimits.nodes);
      const target = path.join(dir, name);
      const stat = fs.lstatSync(target);
      if (stat.isDirectory()) visit(target, relative + '/');
      else {
        requireValid(stat.size <= packLimits.fileBytes);
        withRegularFile(target, stat, (fd, opened) => {
          requireValid(opened.size === stat.size && checkedDirectory(dir) === dir);
          add(relative, fs.readFileSync(fd), !!(opened.mode & 0o111));
        });
      }
    }
  }
  visit(root);
  return files;
}

const encodedFiles = z.array(z.object({
  path: z.string().max(512), data: z.string(), executable: z.boolean().optional(),
}).strict()).min(1).max(packLimits.files);
const zipFiles = z.array(z.union([encodedFiles.element.required(),
  z.object({ path: z.string().max(512), directory: z.literal(true) }).strict()])).min(1).max(packLimits.nodes);
const importRequest = z.union([
  z.object({ path: z.string().min(1).max(4096) }).strict(),
  z.object({ files: encodedFiles }).strict(),
  z.object({ zip: z.string().min(1) }).strict(),
]);

// zipfile is used only as a bounded decoder. It never extracts or writes a member.
// All names and bytes pass the same validation as the directory upload path.
const decodeZip = String.raw`
import base64, io, json, stat, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    members = archive.infolist()
    if len(members) > ${packLimits.nodes}: raise ValueError()
    total, count, files = 0, 0, []
    for m in members:
        mode = stat.S_IFMT(m.external_attr >> 16)
        name = m.orig_filename
        if mode not in (0,stat.S_IFREG,stat.S_IFDIR) or name != m.filename or m.flag_bits & 1: raise ValueError()
        if name.startswith('/') or '\\' in name or ':' in name or any(p in ('','.','..') for p in name.rstrip('/').split('/')): raise ValueError()
        if m.is_dir():
            if mode == stat.S_IFREG or m.file_size: raise ValueError()
            files.append(dict(path=name[:-1], directory=True))
            continue
        total += m.file_size
        count += 1
        if count > ${packLimits.files} or total > ${packLimits.bytes} or m.file_size > ${packLimits.fileBytes}: raise ValueError()
        data = archive.read(m)
        if len(data) != m.file_size: raise ValueError()
        executable = bool((m.external_attr >> 16) & 0o111)
        files.append(dict(path=name, data=base64.b64encode(data).decode(), executable=executable))
    print(json.dumps(files))
`;
function decode(text: string, limit: number) {
  requireValid(text.length <= Math.ceil(limit / 3) * 4);
  const bytes = Buffer.from(text, 'base64');
  requireValid(bytes.length <= limit && bytes.toString('base64') === text);
  return bytes;
}
export function importPack(value: unknown, manifest: 'exam.json' | 'workflow.json'): Pack {
  try {
    const request = importRequest.parse(value);
    if ('path' in request) {
      requireValid(path.isAbsolute(request.path) && !request.path.split('/').includes('..'));
      const dir = checkedDirectory(request.path);
      requireValid(dir && fs.lstatSync(path.join(dir, manifest)).isFile(), 'Missing package manifest.');
      return directoryPack(dir);
    }
    const list = 'files' in request ? request.files : zipFiles.parse(JSON.parse(execFileSync('python3', ['-I', '-B', '-c', decodeZip], {
      input: decode(request.zip, packLimits.bytes), encoding: 'utf8', maxBuffer: 48 * 1024 * 1024,
      timeout: 8000, killSignal: 'SIGKILL', env: { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin' },
      stdio: ['pipe', 'pipe', 'ignore'],
    })));
    const prefix = list.some(f => f.path === manifest) ? '' : list[0].path.split('/')[0] + '/';
    const { files, add, addDirectory } = collect();
    const nodes = new Set<string>();
    for (const entry of list) {
      if ('directory' in entry && entry.path + '/' === prefix) continue;
      requireValid(relativeFile(entry.path) && entry.path.startsWith(prefix));
      const name = entry.path.slice(prefix.length);
      for (let node = name; node && !nodes.has(node); node = node.slice(0, Math.max(0, node.lastIndexOf('/')))) {
        nodes.add(node);
        requireValid(nodes.size <= packLimits.nodes);
      }
      if ('directory' in entry) {
        addDirectory(name);
        continue;
      }
      add(name, decode(entry.data, packLimits.fileBytes), entry.executable);
    }
    requireValid(files.has(manifest), 'Missing package manifest.');
    return files;
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    throw new CatalogError('Cannot import the package. Check its manifest, contents and file permissions.');
  }
}

export function writePack(root: string, files: Pack) {
  const dir = checkedDirectory(root, true)!;
  for (const name of files.directories ?? []) {
    requireValid(relativeFile(name));
    checkedDirectory(path.join(dir, name), true);
  }
  for (const [name, data] of files) {
    requireValid(relativeFile(name));
    const file = path.join(dir, name);
    checkedDirectory(path.dirname(file), true);
    fs.writeFileSync(file, data, { flag: 'wx', mode: files.executables?.has(name) ? 0o700 : 0o600 });
  }
}

export async function registerPack<T>(directory: string, files: Pack, verify: (stage: string) =>
  Promise<{ id: string; data: T }>, commit: (id: string, publish: () => void) => void = (_, publish) => publish()) {
  const root = checkedDirectory(directory, true)!;
  const stage = fs.mkdtempSync(path.join(root, '.d2b-incoming-'));
  try {
    writePack(stage, files);
    const { id, data } = await verify(stage);
    commit(id, () => {
      requireValid(safeIdPattern.test(id) && checkedDirectory(directory) === root);
      const to = path.join(root, id);
      if (fs.lstatSync(to, { throwIfNoEntry: false })) throw new CatalogError('This ID is already registered.', 409, 'importConflict');
      fs.renameSync(stage, to);
    });
    return data;
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    throw new CatalogError();
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}
