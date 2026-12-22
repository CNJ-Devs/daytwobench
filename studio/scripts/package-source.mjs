import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname } from 'node:path/posix';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

if (process.argv.length > 2 && (process.argv.length !== 3 || process.argv[2] !== '--check')) {
  throw new Error('Usage: node scripts/package-source.mjs [--check]');
}
process.chdir(fileURLToPath(new URL('../', import.meta.url)));

const project = 'daytwobench-studio';
const files = new Map();
const required = [
  '.gitignore', 'AGENTS.md', 'README.md', 'THIRD_PARTY_NOTICES.md',
  'README.ja.md', 'README.ko.md', 'README.es.md', 'README.de.md', 'README.zh-CN.md',
  'daytwobench', 'docs/agent-cli.md', 'docs/tracks.md', 'models/README.md',
  'workflows/README.md', 'workflows/example/workflow.json', 'workflows/example/assets/guide.md',
  'profiles/strict-po.json', 'profiles/busy-founder.json', 'profiles/collaborative-tl.json',
  'docs/docker.md', 'docker/Dockerfile', 'docker/bridge.mjs',
  'package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'tsconfig.check.json', 'tsconfig.tests.json',
  'vitest.config.ts', 'docs/forge.md',
  'web/components.json', 'web/index.html', 'web/package.json',
  'web/pnpm-lock.yaml', 'web/playwright.config.ts', 'web/tsconfig.json', 'web/vite.config.ts',
];

function check(ok, path) {
  if (!ok) throw new Error(`Unsafe or unexpected release path: ${path}`);
}

function directory(path) {
  check(lstatSync(path).isDirectory(), path);
}

function add(path, name = path) {
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink === 1, path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    check(opened.dev === stat.dev && opened.ino === stat.ino && opened.nlink === 1, path);
    files.set(name, readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

// Only descend into named source directories, even inside an allowed tree.
const sensitive = /auth|credential|secret|token|password|passwd|cookie|session|private|personal|screenshot|api[_-]?key/i;
const reserved = /(?:^|[._-])(?:env|environment|keys?|id_rsa|id_ed25519|id_ecdsa|id_dsa|local|pem|p12|pfx|ssh|npmrc|netrc|backup|dump|log|min)(?:[._-]|$)/i;
function tree(root, allowed, directories = [], relative = '') {
  const dir = relative ? `${root}/${relative}` : root;
  directory(dir);
  for (const name of readdirSync(dir)) {
    const child = relative ? `${relative}/${name}` : name;
    if (directories.includes(child)) {
      tree(root, allowed, directories, child);
    } else {
      const path = `${dir}/${name}`;
      check(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(name) &&
        allowed.test(child) && !sensitive.test(name) && !reserved.test(name), path);
      add(path);
    }
  }
}

for (const path of ['docs', 'docker', 'profiles', 'models', 'workflows', 'workflows/example',
  'workflows/example/assets', 'web', 'tracks']) directory(path);
for (const path of required) add(path);
// A standalone distribution carries the same license at its root.
add(lstatSync('LICENSE', { throwIfNoEntry: false }) ? 'LICENSE' : '../LICENSE', 'LICENSE');
const license = files.get('LICENSE').toString('utf8');
check(license.startsWith('MIT License') && license.includes('Permission is hereby granted, free of charge') &&
  license.includes('THE SOFTWARE IS PROVIDED "AS IS"'), 'LICENSE');
const { name, version, bin } = JSON.parse(files.get('package.json'));
check(bin?.daytwobench === './daytwobench' && Object.keys(bin).length === 1, 'package.json');
check(name === project && typeof version === 'string' && /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version), 'package.json');
add('official-registry.json');
check(JSON.parse(files.get('web/package.json')).version === version, 'web/package.json');
const registry = JSON.parse(files.get('official-registry.json'));
check(registry.version === version && /^[0-9a-f]{64}$/.test(registry.engineDigest) &&
  registry.releaseId === 'v' + version + '-' + registry.engineDigest.slice(0, 16), 'official-registry.json');
const filename = `${project}-${version}-source.tar.gz`;
directory('harnesses');
add('harnesses/README.md');
tree('src', /\.(ts|mjs|d\.mts)$/, [
  'adapters', 'core', 'engine', 'forge', 'gate', 'grader', 'oracle', 'server',
]);
const synthetic = ['fixture-alpha', 'fixture-beta', 'fixture-cli', 'fixture-gamma'].map(id => 'fixtures/workflows/' + id);
tree('tests', /^(?:[\w.-]+\.ts|fixtures\/workflows\/fixture-[a-z]+\/(?:guide\.md|workflow\.json))$/, [
  'fixtures', 'fixtures/workflows', ...synthetic,
]);
tree('scripts', /\.(ts|mjs)$/);
const trackSource = new RegExp([
  /\.(ts|mjs)$/.source,
  /^(?:exam\.json|product-knowledge\.md|graders\/handoff-qa\.json|tasks\/task-\d+\.md)$/.source,
  /^seed\/(?:package\.json|docs\/operations\.md)$/.source,
].join('|'));
tree('tracks/mini-oracle-ts', trackSource, [
  'graders', 'tasks', 'seed', 'seed/docs', 'seed/src', 'seed/test',
]);
tree('web/src', /\.(tsx?|css)$/, ['components', 'components/ui', 'i18n', 'lib', 'pages', 'styles']);
tree('web/tests', /\.tsx?$/);
// Only reviewed browser assets belong in source distributions.
const browserAssets = [
  'appearance.js', 'daytwobench-banner.png', 'daytwobench-avatar.svg',
  'daytwobench-mark-light.svg', 'daytwobench-mark-dark.svg', 'daytwobench-mark-mono.svg',
];
directory('web/public');
for (const entry of readdirSync('web/public')) check(browserAssets.includes(entry), 'web/public/' + entry);
for (const entry of browserAssets) add('web/public/' + entry);

for (const [path, data] of files) {
  const full = `${project}/${path}`;
  check(Buffer.byteLength(basename(full)) <= 100 && Buffer.byteLength(dirname(full)) <= 155 && data.length < 8 ** 11, path);
}

// Validate the actual release tree in the offline test suite without creating a bundle.
if (process.argv.length === 3 && process.argv[2] === '--check') {
  console.log(JSON.stringify({ valid: true, version, filename, files: files.size }));
  process.exit(0);
}

// POSIX ustar, regular files only. Zero-filled UID, GID, mtime and owner names.
const blocks = [];
for (const path of [...files.keys()].sort()) {
  const data = files.get(path);
  const header = Buffer.alloc(512);
  const full = `${project}/${path}`;
  header.write(basename(full), 0);
  header.write((path === 'daytwobench' ? '0000755\0' : '0000644\0') + '0000000\0'.repeat(2), 100);
  header.write(data.length.toString(8).padStart(11, '0'), 124);
  header.write('00000000000', 136);
  header.fill(0x20, 148, 156); // The checksum field counts as spaces during summation.
  header.write('0', 156);
  header.write('ustar\0' + '00', 257);
  header.write(dirname(full), 345);
  const sum = header.reduce((a, b) => a + b, 0);
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  blocks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
}
blocks.push(Buffer.alloc(1024));
const archive = gzipSync(Buffer.concat(blocks), { level: 9 });
archive[9] = 255; // Omit the compressor's host OS.
const hash = createHash('sha256').update(archive).digest('hex');
const outputs = [[filename, archive], [`${filename}.sha256`, `${hash}  ${filename}\n`]];

if (!lstatSync('release', { throwIfNoEntry: false })) mkdirSync('release');
directory('release');
for (const [file] of outputs) {
  const dest = `release/${file}`;
  const stat = lstatSync(dest, { throwIfNoEntry: false });
  check(!stat || (stat.isFile() && stat.nlink === 1), dest);
}
const staging = mkdtempSync('release/.d2b-source-');
try {
  for (const [file, data] of outputs) writeFileSync(`${staging}/${file}`, data, { flag: 'wx' });
  for (const [file] of outputs) renameSync(`${staging}/${file}`, `release/${file}`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
console.log(`release/${filename}`);
