import { initialTrackVersion } from './track-identity.js';
import { probeTimeout } from './process.js';
import { offlineGit } from './git.js';
import { alternatives, isGitOid, pythonUnitTest } from './patterns.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { CatalogError, directoryPack, packagePaths, packLimits, relativeFile, requireValid, validatePackFile, writePack, type Pack } from './packs.js';
import { setId } from './catalog-schema.js';
import { canonicalPath, checkedDirectory } from './safe-files.js';
import { ExamManifestSchema } from './types.js';
import { validateProtectedPattern } from './protected-paths.js';
import { createDirectoryOutput, outputPath } from './directory-output.js';
import { hashDir } from './hash.js';

const excluded = new RegExp('(?:^|/)(?:' + alternatives(
  /\.gitmodules|\.gitconfig|\.vscode|\.idea|\.DS_Store/,
  /\.cache|\.venv|venv|__pycache__|\.next|\.turbo|coverage|target|dist|build/,
) + ')(?:/|$)', 'i');
const byExtension: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TypeScript', cts: 'TypeScript', mts: 'TypeScript',
  js: 'JavaScript', jsx: 'JavaScript', cjs: 'JavaScript', mjs: 'JavaScript',
  py: 'Python', rs: 'Rust', go: 'Go', java: 'Java', kt: 'Kotlin', rb: 'Ruby', c: 'C', cpp: 'C++', cc: 'C++', cs: 'C#',
  swift: 'Swift', php: 'PHP', scala: 'Scala', lua: 'Lua', lean: 'Lean', ex: 'Elixir', zig: 'Zig', sh: 'Shell', vue: 'Vue', svelte: 'Svelte',
};

function infer(files: Pack) {
  const weights = new Map<string, number>();
  const protectedPaths = new Set<string>();
  const paths = [...files.keys()];
  for (const [file, content] of files) {
    const ext = path.extname(file).slice(1).toLowerCase();
    const lang = Object.hasOwn(byExtension, ext) && byExtension[ext];
    if (lang) weights.set(lang, (weights.get(lang) ?? 0) + content.length);
    const fixture = /^(.*?\/)?(?:fixtures|__fixtures__|mock-services|testdata|simulators)\//i.exec(file);
    const pattern = fixture ? fixture[0] + '**' :
      /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum)$/.test(file) ? file : undefined;
    if (pattern && validateProtectedPattern(pattern) && !file.includes('*') && !file.includes('?')) protectedPaths.add(pattern);
  }
  const languages = [...weights.keys()].sort((a, b) => weights.get(b)! - weights.get(a)! || (a < b ? -1 : 1));
  const verifyCommands: string[] = [];
  if (languages.includes('Python')) {
    const tests = paths.some(p => pythonUnitTest.test(p));
    if (tests) verifyCommands.push(paths.some(p => /^tests\/test[^/]*\.py$/.test(p)) ?
      'python3 -B -m unittest discover -s tests' : 'python3 -B -m unittest discover');
    verifyCommands.push('python3 -B -c "import ast, pathlib; [ast.parse(p.read_bytes()) for p in pathlib.Path(\'.\').rglob(\'*.py\')]"');
  }
  if (languages.some(l => l === 'JavaScript' || l === 'TypeScript')) {
    const pkg = files.get('package.json');
    let test = false;
    try { if (pkg) test = !!JSON.parse(pkg.toString()).scripts?.test; } catch { /* Invalid packages get static checks. */ }
    if (test) verifyCommands.push('npm --offline test');
    else if (paths.some(p => /(?:^|\/)test(?:\/.*|-[^/]+)?\.[mc]?[jt]s$|[._-]test\.[mc]?[jt]s$/.test(p))) verifyCommands.push('node --test');
    else if (paths.some(p => /\.[cm]?[jt]s$/.test(p))) verifyCommands.push(
      'node -e "const fs = require(\'node:fs\'), cp = require(\'node:child_process\'); ' +
      'for (const f of fs.readdirSync(\'.\', { recursive: true })) ' +
      'if (/\\.[cm]?[jt]s$/.test(f)) cp.execFileSync(process.execPath, [\'--check\', \'--\', f])"');
  }
  if (files.has('Cargo.toml')) verifyCommands.push('cargo test --offline');
  if (files.has('go.mod')) verifyCommands.push('GOTOOLCHAIN=local GOPROXY=off go test ./...');
  if (files.has('Package.swift')) verifyCommands.push('swift test --disable-automatic-resolution');
  if (!verifyCommands.length) verifyCommands.push('node --test');
  return { languages: languages.length ? languages : ['Other'], verifyCommands, protectedPaths: [...protectedPaths].sort() };
}

function scaffold(out: string, seed: Pack, revision?: string, omitted = 0, executable = new Set<string>()) {
  const name = path.basename(outputPath(out)).normalize('NFKC').toLowerCase().replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-_]+$/g, '').slice(0, 80);
  const trackId = setId.safeParse(name).success ? name : 'new-evaluation';
  const { languages, verifyCommands, protectedPaths } = infer(seed);
  const manifest = {
    schemaVersion: 1, trackId, trackVersion: initialTrackVersion, title: trackId, kind: revision ? 'brownfield' : 'greenfield',
    language: languages.join(' + '), languages, capabilities: [], seedDir: 'seed', ownerKnowledgeFile: 'product-knowledge.md',
    tasks: [{ id: 'task-01', order: 1, title: 'First change', file: 'tasks/task-01.md', tags: [] }],
    epochs: [{ id: 'epoch-1', title: 'First epoch', taskIds: ['task-01'] }],
    verifyCommands, testCommand: verifyCommands.join(' && '), protectedPaths, graders: {},
  };
  ExamManifestSchema.parse(manifest);
  return createDirectoryOutput(out, stage => {
    const base = path.join(stage, 'seed');
    writePack(base, seed);
    if (!seed.size) fs.writeFileSync(path.join(base, '.gitkeep'), '');
    for (const file of executable) fs.chmodSync(path.join(base, file), 0o700);
    writePack(stage, new Map([
      ['exam.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')],
      ['tasks/task-01.md', Buffer.from('# First change\n\n## Request\n\n## Acceptance criteria\n')],
      ['product-knowledge.md', Buffer.from('# Product knowledge\n')],
      ['graders/.gitkeep', Buffer.alloc(0)],
    ]));
    directoryPack(stage);
    const digest = hashDir(stage);
    return { trackId, trackVersion: manifest.trackVersion, trackDigest: digest, digest, kind: manifest.kind, revision,
      seedFiles: seed.size, omitted, languages, protectedPaths, verifyCommands, stage: 'scaffold',
      next: 'Define the public tickets and offline graders, then run track self-test.' };
  });
}

export function initTrack(out: string) { return scaffold(out, new Map()); }

// Object plumbing reads exactly the requested revision, including binary blobs.
// No checkout, smudge filters, repository hooks, submodules, LFS or lazy fetch.
export function trackFromRepo(directory: string, out: string, at = 'HEAD') {
  const end = performance.now() + 4800;
  const repo = checkedDirectory(outputPath(directory));
  requireValid(repo && /^[a-zA-Z0-9_][a-zA-Z0-9_.\/~^-]{0,199}$/.test(at) && !at.includes('..'),
    'Supply a local Git repository and a revision name or commit ID.');
  const canonical = canonicalPath(outputPath(out));
  requireValid(canonical !== repo && !canonical.startsWith(repo + path.sep), 'Write the evaluation set outside the source repository.');
  const run = (args: string[], input?: Buffer) => {
    requireValid(performance.now() < end, 'Git snapshot exceeded the five-second budget.');
    try {
      return execFileSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
        '-c', 'core.useReplaceRefs=false', ...args], { cwd: repo, input, stdio: ['pipe', 'pipe', 'pipe'], timeout: probeTimeout(4800, end),
        maxBuffer: 36 * 1024 * 1024,
        env: { ...offlineGit, PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: path.dirname(repo) } });
    } catch { throw new Error('Unable to read the selected local Git objects.'); }
  };
  const revision = run(['rev-parse', '--verify', '--end-of-options', at + '^{commit}']).toString().trim();
  requireValid(isGitOid(revision));
  const tree = run(['ls-tree', '-rlz', '--full-tree', revision]);
  requireValid(isUtf8(tree), 'The repository contains non-UTF-8 file names.');
  const entries: { id: string; file: string; bytes: number; mode: string }[] = [];
  let omitted = 0, total = 0;
  const claim = packagePaths('Repository paths collide on a case-insensitive file system.');
  for (const line of tree.toString().split('\0').filter(Boolean)) {
    const match = /^(100644|100755) blob ([a-f0-9]+) +(\d+)\t(.+)$/u.exec(line);
    if (!match || !relativeFile(match[4]) || excluded.test(match[4])) {
      omitted++;
      continue;
    }
    const [, mode, id, len, file] = match;
    requireValid(isGitOid(id) && id.length === revision.length);
    claim(file);
    const bytes = Number(len);
    total += bytes;
    // Reserve space for the generated manifest, tickets, knowledge and graders.
    requireValid(bytes <= packLimits.fileBytes && total <= packLimits.bytes - 1024 * 1024 &&
      entries.length < packLimits.files - 8,
      'The snapshot exceeds the portable evaluation set limits.');
    entries.push({ id, file, bytes, mode });
  }
  requireValid(entries.length, 'The selected commit has no portable seed files.');
  const batch = run(['cat-file', '--batch'], Buffer.from(entries.map(x => x.id + '\n').join('')));
  let offset = 0;
  const seed: Pack = new Map(), executable = new Set<string>();
  for (const { file, bytes, id, mode } of entries) {
    const header = batch.indexOf(10, offset);
    requireValid(header > offset && batch.toString('ascii', offset, header) === id + ' blob ' + bytes);
    const data = batch.subarray(header + 1, header + 1 + bytes);
    offset = header + bytes + 2;
    requireValid(data.length === bytes && batch[offset - 1] === 10);
    try {
      validatePackFile(file, data);
    } catch (error) {
      if (!(error instanceof CatalogError)) throw error;
      omitted++;
      continue;
    }
    seed.set(file, data);
    if (mode === '100755') executable.add(file);
  }
  requireValid(seed.size && offset === batch.length, 'Commit does not contain a usable seed.');
  return scaffold(out, seed, revision, omitted, executable);
}
