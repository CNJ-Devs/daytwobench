import { locales } from './locales.js';
import { sensitivePath, singleLineControl, slugPattern } from './patterns.js';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { checkedDirectory } from './safe-files.js';
import { hashBuffer } from './hash.js';

export const archiveLimit = 256 * 1024 * 1024;
const block = 512;
const pad = (size: number) => (block - (size % block)) % block;

export function verified(ok: unknown, message = 'Invalid evidence structure.'): asserts ok {
  if (!ok) throw new Error(message);
}

// Only regular files in the documented evidence namespace are valid. Neither
// the reader nor the verifier delegates parsing or extraction to a shell.
const evidenceNames = new Set([
  'manifest.json', 'results.json', 'provenance.json', 'harness.json', 'audit.jsonl',
  ...locales.map(code => 'REPORT.' + code + '.md'),
]);
function safeName(name: string) {
  if (evidenceNames.has(name)) return true;
  const id = /^history\/([^/]+)\.bundle$/.exec(name)?.[1];
  return !!id && slugPattern.test(id);
}

function header(name: string, size: number, accept = safeName) {
  verified(accept(name) && size >= 0 && size <= archiveLimit);
  const buf = Buffer.alloc(block);
  const octal = (n: number, width: number) => n.toString(8).padStart(width - 1, '0') + '\0';
  buf.write(name);
  buf.write(octal(0o600, 8), 100);
  buf.write(octal(0, 8), 108);
  buf.write(octal(0, 8), 116);
  buf.write(octal(size, 12), 124);
  buf.write(octal(0, 12), 136);
  buf.fill(32, 148, 156);
  buf[156] = 48;
  buf.write('ustar\0' + '00', 257);
  const sum = buf.reduce((a, b) => a + b, 0);
  buf.write(octal(sum, 7) + ' ', 148);
  return buf;
}

export const encoded = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
export function encodeArchive(files: Map<string, Buffer>) { return compress(files, safeName); }

// Publication archives have a separate closed vocabulary. Evidence decoding
// and checksum validation continue to accept evidence names only.
export function encodeFigures(files: Map<string, Buffer>) {
  return compress(files, name =>
    /^(?:horizon-survival|maintenance-tax|pareto|metric-[a-zA-Z][\w.-]{0,79})\.svg$/.test(name) ||
    /^(?:leaderboard|paired-tests|workflow-by-[a-z-]+)\.tex$/.test(name) || name === 'repro-manifest.json');
}
function compress(files: Map<string, Buffer>, accept: (name: string) => boolean) {
  const chunks: Buffer[] = [];
  let size = 2 * block;
  for (const [name, data] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    size += block + data.length + pad(data.length);
    verified(size <= archiveLimit, 'Evidence exceeds the archive size limit.');
    chunks.push(header(name, data.length, accept), data, Buffer.alloc(pad(data.length)));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(2 * block)]), { level: 6 });
}

export function readArchive(file: string) {
  const dir = checkedDirectory(path.dirname(file));
  verified(dir);
  const fd = fs.openSync(path.join(dir, path.basename(file)), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const st = fs.fstatSync(fd);
    verified(st.isFile() && st.size <= archiveLimit && st.size > 0);
    bytes = fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
  const tar = gunzipSync(bytes, { maxOutputLength: archiveLimit });
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + block <= tar.length && tar[offset]) {
    const h = tar.subarray(offset, offset + block);
    const name = h.toString('utf8', 0, 100).split('\0')[0];
    const size = parseInt(h.toString('ascii', 124, 135), 8);
    verified(!entries.has(name) && entries.size < 1024 && Number.isSafeInteger(size) && header(name, size).equals(h));
    offset += block;
    verified(offset + size <= tar.length && tar.subarray(offset + size, offset + size + pad(size)).every(n => n === 0));
    entries.set(name, tar.subarray(offset, offset + size));
    offset += size + pad(size);
  }
  verified(offset + 2 * block === tar.length && tar.subarray(offset).every(n => n === 0));
  return entries;
}
export const checksums = (files: Map<string, Buffer>) =>
  Object.fromEntries([...files].filter(([k]) => k !== 'manifest.json').map(([k, data]) => [k, hashBuffer(data)]));

export function writeNew(file: string, bytes: Buffer | string) {
  verified(!singleLineControl.test(file) && !sensitivePath(path.resolve(file)), 'Unsafe export path.');
  const parent = checkedDirectory(path.dirname(file), true)!;
  const target = path.join(parent, path.basename(file));
  const fd = fs.openSync(target, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); }
  catch (e) { fs.unlinkSync(target); throw e; }
  finally { fs.closeSync(fd); }
}
