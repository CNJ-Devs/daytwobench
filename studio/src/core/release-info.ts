import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { sensitiveFilePart } from './patterns.js';
import { listFilesSorted } from './hash.js';
import { BUILTIN_PROFILE_IDS } from './profiles.js';
import { readLocalFile, readLocalJson } from './safe-files.js';

export const installation = fileURLToPath(new URL('../../', import.meta.url));
const project = JSON.parse(fs.readFileSync(path.join(installation, 'package.json'), 'utf8'));
export const version: string = project.version;

export function requireProductionBuild(root = installation) {
  const required = new Set<string>();
  const incomplete = () => new Error('Incomplete production build. Run pnpm build first.');
  let modules: unknown;
  try {
    const pkg = readLocalJson(path.join(root, 'package.json'), 1024 * 1024) as { version?: string; studioRuntimeFiles?: unknown };
    // Older snapshots have only the server and Vite manifests. Both are
    // mandatory below, even if the package lists no additional static files.
    const files = pkg?.studioRuntimeFiles === undefined && typeof pkg?.version === 'string'
      ? ['dist/runtime-files.json', 'web/dist/index.html'] : pkg?.studioRuntimeFiles;
    if (!Array.isArray(files) || !files.length) throw incomplete();
    for (const name of files) {
      if (typeof name !== 'string' || !/^(?:web\/)?dist\/[\w./-]+$/.test(name) ||
          name.split('/').some(part => !part || part === '.' || part === '..')) throw incomplete();
      required.add(name);
    }
    modules = readLocalJson(path.join(root, 'dist/runtime-files.json'), Infinity);
  } catch { throw incomplete(); }
  if (!Array.isArray(modules) || !modules.length) throw incomplete();
  for (const name of modules) {
    if (typeof name !== 'string' || !/^[\w-]+(?:\/[\w-]+)*\.m?js$/.test(name)) throw incomplete();
    required.add('dist/' + name);
  }
  const source = path.join(root, 'src');
  if (fs.existsSync(source)) {
    for (const file of listFilesSorted(source)) {
      if (/\.(ts|mjs)$/.test(file) && !file.endsWith('.d.ts')) required.add('dist/' + file.replace(/\.ts$/, '.js'));
    }
  }
  const manifest = path.join(root, 'web/dist/.vite/manifest.json');
  if (!fs.lstatSync(manifest, { throwIfNoEntry: false })?.isFile()) throw incomplete();
  type Chunk = { file: string; css?: string[]; assets?: string[]; imports?: string[]; dynamicImports?: string[] };
  const chunks: Record<string, Chunk> = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const entry = chunks['index.html']?.file;
  if (!entry?.endsWith('.js')) throw incomplete();
  for (const chunk of Object.values(chunks)) {
    for (const key of [...chunk.imports ?? [], ...chunk.dynamicImports ?? []]) {
      if (!Object.hasOwn(chunks, key)) throw incomplete();
    }
    for (const asset of [chunk.file, ...chunk.css ?? [], ...chunk.assets ?? []]) {
      if (!/^assets\/[\w.-]+$/.test(asset)) throw incomplete();
      required.add('web/dist/' + asset);
    }
  }
  for (const name of required) {
    const file = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    if (!file?.isFile() || !file.size) throw incomplete();
  }
  const html = fs.readFileSync(path.join(root, 'web/dist/index.html'), 'utf8');
  if (!html.includes('src="/' + entry + '"')) throw incomplete();
}

export function runtimeDependency(root: string) {
  const dir = fs.realpathSync(path.join(root, 'node_modules/zod'));
  if (!dir.startsWith(fs.realpathSync(root) + path.sep + 'node_modules' + path.sep)) throw new Error('Unsafe runtime dependency.');
  return dir;
}

export function productionEntry(name: string) {
  return !sensitiveFilePart.test(name.normalize('NFKC')) && !['.bin', '.DS_Store', '__pycache__'].includes(name);
}

const coreEngineFiles = ['package.json', 'daytwobench'];
const engineFiles = [...coreEngineFiles, 'THIRD_PARTY_NOTICES.md'];

export function protectedEnginePaths(root = installation) {
  return ['dist', 'src', 'web/dist', 'profiles', 'node_modules/zod', ...engineFiles]
    .map(name => path.join(root, name)).filter(name => fs.existsSync(name)).map(name => fs.realpathSync.native(name));
}

export const profileFiles = BUILTIN_PROFILE_IDS.map(id => 'profiles/' + id + '.json');

export function productionFile(tree: string, file: string) {
  if (!file.split(path.sep).every(productionEntry)) return false;
  if (tree === 'web/dist') return !file.split(path.sep).some(part => part.endsWith('.map'));
  return tree !== 'dist' || /\.(js|mjs)$/.test(file) || file === 'runtime-files.json';
}

export function engineDigest(root = installation, source = false, registryText?: string, includeNotices = true) {
  const dist = path.join(root, 'dist');
  const runtime = !source && fs.existsSync(dist) ? 'dist' : 'src';
  const files = listFilesSorted(path.join(root, runtime), { ignoreDirs: [] }).filter(f =>
    runtime === 'dist' ? productionFile(runtime, f) && f !== 'runtime-files.json' : /\.(?:ts|mjs)$/.test(f)).map(f => runtime + '/' + f);
  if (!files.length) throw new Error('The engine build is empty.');
  if (runtime === 'dist') {
    files.push('dist/runtime-files.json');
    for (const file of includeNotices ? engineFiles : coreEngineFiles) {
      if (fs.existsSync(path.join(root, file))) files.push(file);
    }
    if (fs.existsSync(path.join(root, 'node_modules/zod'))) {
      for (const file of listFilesSorted(runtimeDependency(root), { ignoreDirs: [] })) {
        if (file.split(path.sep).every(productionEntry)) files.push('node_modules/zod/' + file);
      }
    }
  }
  files.push(...profileFiles.filter(file => fs.existsSync(path.join(root, file))));
  // A production UI-only change must also create a new immutable release.
  const ui = path.join(root, 'web/dist');
  if (runtime === 'dist' && fs.existsSync(ui)) {
    files.push(...listFilesSorted(ui, { ignoreDirs: [] }).filter(f => productionFile('web/dist', f)).map(f => 'web/dist/' + f));
  }
  const hash = createHash('sha256');
  for (const name of files.sort()) {
    const file = path.join(root, name);
    if (!fs.lstatSync(file).isFile()) throw new Error('Unsafe engine entry.');
    const bytes = fs.readFileSync(file);
    hash.update(name).update('\0').update(String(bytes.length)).update('\0').update(bytes);
  }
  if (runtime === 'dist') {
    // The two generated identity fields cannot participate in their own digest.
    const text = registryText ?? readLocalFile(path.join(root, 'official-registry.json'), 2 * 1024 * 1024);
    if (text) hash.update('official-registry.json\0').update(text
      .replace(/("releaseId"\s*:\s*)"[^"]*"/, '$1""')
      .replace(/("engineDigest"\s*:\s*)"[^"]*"/, '$1""'));
  }
  return hash.digest('hex');
}
export const releaseIdFor = (version: string, digest: string) => 'v' + version + '-' + digest.slice(0, 16);
export function engineIdentity(built = false, registryText?: string) {
  const digest = engineDigest(installation, !built && import.meta.url.endsWith('.ts'), registryText);
  return { engineDigest: digest, releaseId: releaseIdFor(version, digest), version };
}
