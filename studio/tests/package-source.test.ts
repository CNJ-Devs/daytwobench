import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it } from 'vitest';

const project = 'daytwobench-studio';
const filename = `${project}-0.1.0-source.tar.gz`;
const archive = `release/${filename}`;
const script = 'scripts/package-source.mjs';
const included = [
  'LICENSE',
  '.gitignore', 'AGENTS.md', 'README.md', 'THIRD_PARTY_NOTICES.md',
  'README.ja.md', 'README.ko.md', 'README.es.md', 'README.de.md', 'README.zh-CN.md',
  'daytwobench', 'docs/agent-cli.md', 'docs/tracks.md', 'models/README.md',
  'workflows/README.md', 'workflows/example/workflow.json', 'workflows/example/assets/guide.md',
  'profiles/strict-po.json', 'profiles/busy-founder.json', 'profiles/collaborative-tl.json',
  'docs/docker.md', 'docker/Dockerfile', 'docker/bridge.mjs',
  'package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'tsconfig.check.json', 'tsconfig.tests.json',
  'vitest.config.ts', 'docs/forge.md',
  'src/cli.ts', 'src/forge/tool.mjs', 'src/forge/tool.d.mts', 'tests/example.test.ts', 'official-registry.json', 'harnesses/README.md',
  'scripts/build.ts', script, 'tracks/mini-oracle-ts/exam.json',
  'tracks/mini-oracle-ts/tasks/task-01.md', 'tracks/mini-oracle-ts/seed/src/demo.mjs',
  'tracks/mini-oracle-ts/seed/package.json', 'tracks/mini-oracle-ts/seed/docs/operations.md',
  'tracks/mini-oracle-ts/graders/handoff-qa.json', 'tracks/mini-oracle-ts/product-knowledge.md',
  'web/components.json', 'web/index.html', 'web/package.json', 'web/pnpm-lock.yaml',
  'web/playwright.config.ts', 'web/tsconfig.json', 'web/vite.config.ts', 'web/src/App.tsx',
  'web/src/components/ui/button.tsx', 'web/src/i18n/en.ts', 'web/src/lib/client.ts', 'web/src/styles/app.css',
  'web/tests/app.spec.ts', 'web/public/daytwobench-mark-light.svg', 'web/public/daytwobench-mark-dark.svg',
  'web/public/daytwobench-banner.png', 'web/public/daytwobench-avatar.svg', 'web/public/daytwobench-mark-mono.svg', 'web/public/appearance.js',
];

let temp: string;
const path = (file: string) => join(temp, 'project', file);
function put(file: string, content = file) {
  mkdirSync(dirname(path(file)), { recursive: true });
  writeFileSync(path(file), content);
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'd2b-source-'));
  for (const file of included) put(file);
  put('LICENSE', readFileSync(existsSync('../LICENSE') ? '../LICENSE' : 'LICENSE', 'utf8'));
  put('package.json', JSON.stringify({ name: project, version: '0.1.0', bin: { daytwobench: './daytwobench' } }));
  put('web/package.json', JSON.stringify({ version: '0.1.0' }));
  put('official-registry.json', JSON.stringify({
    version: '0.1.0', engineDigest: 'a'.repeat(64), releaseId: 'v0.1.0-' + 'a'.repeat(16),
  }));
  put('harnesses/custom/private-agent.json', 'must stay local');
  copyFileSync(new URL('../scripts/package-source.mjs', import.meta.url), path(script));
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

function bundle(success = true) {
  const result = spawnSync(process.execPath, [script], { cwd: path('.'), env: {}, encoding: 'utf8' });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(success ? 0 : 1);
  if (!success) expect(result.stderr).toContain('Unsafe or unexpected release path');
}

it('validates the real checkout, operator guides and executable CLI without writing a release', () => {
  const output = execFileSync(process.execPath, [join(process.cwd(), script), '--check'], { cwd: temp, encoding: 'utf8' });
  expect(JSON.parse(output)).toMatchObject({ valid: true, version: '0.1.0', filename });
  expect(existsSync(join(temp, 'release'))).toBe(false);
  const check = spawnSync('./daytwobench', ['doctor'], { env: { HOME: temp, PATH: process.env.PATH }, encoding: 'utf8' });
  expect(check.status).toBe(0);
  expect(JSON.parse(check.stdout).supportedNode).toBe(true);
  expect(readFileSync('docs/agent-cli.md', 'utf8')).toContain('links.live');
  expect(readFileSync('docs/tracks.md', 'utf8')).toContain('POST /api/tracks/import');
});

it.each([undefined, { other: './daytwobench' }, { daytwobench: './different' }, { daytwobench: './daytwobench', other: './other' }])(
  'rejects a missing, renamed or ambiguous CLI entry point (%#)', bin => {
    put('package.json', JSON.stringify({ name: project, version: '0.1.0', bin }));
    bundle(false);
    expect(existsSync(path(archive))).toBe(false);
  });

it('ships exactly the source list in a portable tar with anonymous, stable metadata', () => {
  for (const file of ['models/custom/example.json', 'tracks/custom/extra/exam.json', 'workflows/custom/extra/workflow.json',
    'profiles/custom/review.json', 'profiles/private.json',
    '.local/transport.json', '.local/tools/bindings.json',
    'docs/ACCEPTANCE.md', 'docs/screenshots/ui.png', '.env', 'web/.env',
    'web/dist/app.js', 'tracks/unregistered/exam.json', 'release/prior.tar.gz',
    '.agents/skills/fixture/SKILL.md', 'skills/fixture/SKILL.md']) {
    put(file, 'excluded fixture');
  }
  for (const dir of ['runs', 'vendor', '.git', 'node_modules', 'web/node_modules', 'dist']) {
    symlinkSync('missing-fixture', path(dir));
  }
  put('src/cli.ts', 'a'.repeat(512));
  put('web/src/styles/app.css', '');
  bundle();
  const tar = (...args: string[]) => execFileSync('tar', args, { cwd: path('.'), env: {}, encoding: 'utf8' });
  expect(tar('-tzf', archive).trim().split('\n')).toEqual(
    [...included].sort().map(file => `${project}/${file}`),
  );
  expect(tar('-xOzf', archive, `${project}/src/cli.ts`)).toBe('a'.repeat(512));
  const gzip = readFileSync(path(archive));
  const digest = createHash('sha256').update(gzip).digest('hex');
  expect(readFileSync(path(archive + '.sha256'), 'utf8')).toBe(`${digest}  ${filename}\n`);
  const bytes = gunzipSync(gzip);
  expect(bytes.includes('excluded fixture')).toBe(false);
  let offset = 0;
  for (const file of [...included].sort()) {
    const header = bytes.subarray(offset, offset + 512);
    expect(header.toString('ascii', 100, 108)).toBe(file === 'daytwobench' ? '0000755\0' : '0000644\0');
    expect(header.toString('ascii', 108, 124)).toBe('0000000\0'.repeat(2));
    expect(header.toString('ascii', 136, 148)).toBe('00000000000\0');
    expect(header.subarray(265, 329)).toEqual(Buffer.alloc(64));
    const size = parseInt(header.toString('ascii', 124, 135), 8);
    expect(bytes.subarray(offset + 512, offset + 512 + size)).toEqual(readFileSync(path(file)));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  expect(bytes.subarray(offset)).toEqual(Buffer.alloc(1024));
});

it('produces identical bytes on rerun despite changed source metadata', () => {
  bundle();
  const first = readFileSync(path(archive));
  chmodSync(path('src/cli.ts'), 0o755);
  utimesSync(path('src/cli.ts'), 12345, 12345);
  bundle();
  expect(readFileSync(path(archive))).toEqual(first);
  expect(readdirSync(path('release')).sort()).toEqual([filename, filename + '.sha256']);
});

it.each([
  'src/.hidden.ts', 'tests/credentials.ts', 'scripts/access-token.mjs', 'src/core/auth.ts',
  'tracks/mini-oracle-ts/seed/.env', 'tracks/mini-oracle-ts/secret.json', 'web/src/local.ts',
  'tracks/mini-oracle-ts/seed/profile.json', 'tracks/mini-oracle-ts/notes.md',
  'web/src/lib/apiKey.ts', 'scripts/id_ecdsa.mjs', 'web/public/bundle.min.js',
  'web/public/screenshot.png', 'web/public/unreviewed.svg', 'web/public/other.js', 'web/tests/output.log', 'scripts/build.js', 'src/unknown/file.ts',
  'src/vendor/copied.ts', 'web/src/node_modules/dependency.ts', 'src/dist/generated.ts',
])('rejects unexpected or sensitive input %s', file => {
  put(file, 'excluded fixture');
  bundle(false);
  expect(existsSync(path('release'))).toBe(false);
});

it.each(['daytwobench', 'tsconfig.check.json', 'tsconfig.tests.json', 'docs/tracks.md', 'docs/forge.md', 'docs/docker.md', 'harnesses/README.md',
  'docs/agent-cli.md', 'README.md', 'README.ko.md', 'profiles', 'docker', 'models', 'models/README.md',
    'web/public/daytwobench-mark-light.svg', 'web/public/daytwobench-mark-dark.svg',
  'web/public/daytwobench-avatar.svg', 'web/public/daytwobench-mark-mono.svg', 'web/public/daytwobench-banner.png',
  'workflows/README.md', 'workflows/example/workflow.json', 'workflows/example/assets/guide.md',
  'profiles/strict-po.json', 'src/cli.ts', 'src/forge', 'web', 'docs', 'tracks', 'tracks/mini-oracle-ts'])(
  'rejects a symlink at %s even when the target is valid', file => {
    const target = join(temp, 'moved');
    renameSync(path(file), target);
    symlinkSync(target, path(file));
    bundle(false);
    expect(existsSync(path('release'))).toBe(false);
  },
);

it.each(['package.json', 'web/src/App.tsx'])('rejects a hardlinked %s', file => {
  linkSync(path(file), join(temp, 'other'));
  bundle(false);
  expect(existsSync(path('release'))).toBe(false);
});

it.each(['web/package.json', 'official-registry.json'])('rejects version drift in %s before packaging', file => {
  const data = JSON.parse(readFileSync(path(file), 'utf8'));
  put(file, JSON.stringify({ ...data, version: '0.0.1' }));
  bundle(false);
  expect(existsSync(path('release'))).toBe(false);
});

it('rejects a release ID that disagrees with the engine fingerprint', () => {
  const file = 'official-registry.json';
  const data = JSON.parse(readFileSync(path(file), 'utf8'));
  put(file, JSON.stringify({ ...data, engineDigest: 'b'.repeat(64) }));
  bundle(false);
});

it('rejects a version containing path components', () => {
  put('package.json', JSON.stringify({ name: project, version: '0.0.1/../../other' }));
  bundle(false);
  expect(existsSync(path('release'))).toBe(false);
});

it('refuses to write through a linked release directory', () => {
  const outside = join(temp, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, path('release'));
  bundle(false);
  expect(readdirSync(outside)).toEqual([]);
});

it.each(['symlink', 'hardlink', 'directory'])('rejects a %s output before replacing either file', kind => {
  const outside = join(temp, 'outside');
  writeFileSync(outside, 'untouched');
  put(archive, 'previous');
  const sidecar = path(archive + '.sha256');
  if (kind === 'directory') mkdirSync(sidecar);
  else if (kind === 'hardlink') linkSync(outside, sidecar);
  else symlinkSync(outside, sidecar);
  bundle(false);
  expect(readFileSync(outside, 'utf8')).toBe('untouched');
  expect(readFileSync(path(archive), 'utf8')).toBe('previous');
});

it('checks ustar file names before returning a successful dry run', () => {
  const check = () => spawnSync(process.execPath, [script, '--check'], { cwd: path('.'), env: {}, encoding: 'utf8' });
  put('src/' + 'a'.repeat(97) + '.ts');
  expect(check().status).toBe(0);
  const long = 'src/' + 'a'.repeat(98) + '.ts';
  put(long);
  const invalid = check();
  expect(invalid.status).toBe(1);
  expect(invalid.stderr).toContain('Unsafe or unexpected release path: ' + long);
  expect(existsSync(path('release'))).toBe(false);
});

it('P2 E20 removes deleted modules before recording the runtime file list', () => {
  const command = JSON.parse(readFileSync('package.json', 'utf8')).scripts['build:server'];
  put('package.json', JSON.stringify({ type: 'module' }));
  symlinkSync(join(process.cwd(), 'node_modules'), path('node_modules'), 'dir');
  put('tsconfig.json', JSON.stringify({ compilerOptions: { outDir: 'dist', types: [] }, files: ['src/cli.ts'] }));
  put('src/cli.ts', 'export const ready = true;');
  for (const name of ['scripts/copy-runtime.mjs', 'src/core/parsers.ts', 'src/forge/forge-cli.mjs',
    'src/forge/forge-cli.d.mts', 'src/grader/site-client.mjs']) {
    put(name);
    copyFileSync(name, path(name));
  }
  put('dist/retired.js');
  execFileSync('/bin/sh', ['-ec', command], { cwd: path('.'),
    env: { ...process.env, PATH: join(process.cwd(), 'node_modules/.bin') + ':' + process.env.PATH } });
  const files = JSON.parse(readFileSync(path('dist/runtime-files.json'), 'utf8'));
  expect(files).toContain('cli.js');
  expect(files).toContain('core/parsers.js');
  rmSync(path('node_modules'));
  execFileSync(process.execPath, ['--no-global-search-paths', 'dist/core/parsers.js'], { cwd: path('.'), env: {} });
  expect(files).not.toContain('retired.js');
  expect(existsSync(path('dist/retired.js'))).toBe(false);
}, 20000);

it('resolves local Markdown links and heading anchors inside the standalone source tree', () => {
  const docs: string[] = [];
  const collect = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith('.') &&
        !['node_modules', 'dist', 'release', 'runs', 'test-results', 'playwright-report'].includes(entry.name)) collect(file);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) docs.push(file);
    }
  };
  collect('.');
  expect(docs).toContain('README.md');
  const broken: string[] = [];
  const headings = new Map<string, Set<string>>();
  const content = (file: string) => readFileSync(file, 'utf8').replace(/^\x60{3}[\s\S]*?^\x60{3}.*$/gm, '');
  for (const doc of docs) {
    for (const [, href] of content(doc).matchAll(/\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(href)) continue;
      const [target, anchor] = href.split('#');
      const file = target ? join(dirname(doc), decodeURIComponent(target.split('?')[0])) : doc;
      if (file.startsWith('../') || !existsSync(file)) { broken.push(doc + ': ' + href); continue; }
      if (!anchor) continue;
      if (!headings.has(file)) {
        const ids = new Set<string>();
        for (const [, title] of content(file).matchAll(/^#{1,6}\s+(.+)$/gm)) {
          const slug = title.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-');
          let id = slug;
          for (let n = 1; ids.has(id); n++) id = slug + '-' + n;
          ids.add(id);
        }
        headings.set(file, ids);
      }
      if (!headings.get(file)!.has(decodeURIComponent(anchor))) broken.push(doc + ': ' + href);
    }
  }
  expect(broken).toEqual([]);
});

it.each([['--check --check'], ['--unknown'], ['--check other']])('refuses unsafe release arguments %s before writing', args => {
  put(archive, 'previous');
  const result = spawnSync(process.execPath, [script, ...args.split(' ')], { cwd: path('.'), env: {}, encoding: 'utf8' });
  expect.soft(result.status).toBe(1);
  expect(readFileSync(path(archive)).equals(Buffer.from('previous'))).toBe(true);
});

it.each(['registry', 'tracks-dir', 'workflows-dir'])('rejects blank provenance options for %s before reading a build', key => {
  for (const value of ['', '   ']) {
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/provenance.ts', 'verify', '--' + key, value],
      { encoding: 'utf8', env: { HOME: temp, PATH: process.env.PATH } });
    expect.soft(run.status).toBe(1);
    expect.soft(run.stderr).toContain('Supply a nonempty path for --' + key);
  }
});

it('ships the project license from the checkout and supports standalone rebuilds', () => {
  const license = readFileSync(existsSync('../LICENSE') ? '../LICENSE' : 'LICENSE', 'utf8');
  rmSync(path('LICENSE'));
  put('../LICENSE', license);
  bundle();
  const first = readFileSync(path(archive));
  const names = execFileSync('tar', ['-tzf', archive], { cwd: path('.'), encoding: 'utf8' });
  expect(names.split('\n')).toContain(project + '/LICENSE');
  expect(execFileSync('tar', ['-xOzf', archive, project + '/LICENSE'], { cwd: path('.'), encoding: 'utf8' })).toBe(license);
  renameSync(path('../LICENSE'), path('LICENSE'));
  bundle();
  expect(readFileSync(path(archive))).toEqual(first);
});
