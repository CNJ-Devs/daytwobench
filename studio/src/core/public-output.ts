import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets, redactValue } from './codex-home.js';
import { MAX_TEXT_INPUT_CHARS } from './input-limits.js';
import { absolutePathEnd, absolutePathStart, httpHomeRoute, localHomePath } from './patterns.js';
import { privateFields } from '../grader/metrics.js';

export { privateFields };

const portableHome = new RegExp(localHomePath.source, 'gm');
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Apply the same boundary to actual host directories and portable home paths.
function absolutePath(short: string) {
  return (match: string, offset: number, source: string) => {
    const after = source.slice(offset + match.length);
    // Emphasis may wrap a path. An underscore inside a URL is not a boundary.
    while (offset > 0 && /[*_]/.test(source[offset - 1])) offset--;
    if (short !== './' && !absolutePathEnd.test(after)) return match;
    return absolutePathStart.test(source.slice(Math.max(0, offset - 12), offset)) ? short : match;
  };
}

/** Pure portable-home masking shared with validation so saved text never drifts on output. */
export function maskPortableHome(value: string): string {
  const routes = [...value.matchAll(httpHomeRoute)].map(m => [m.index!, m.index! + m[0].length] as const);
  if (!routes.length) return value.replace(portableHome, '$1~');
  return value.replace(portableHome, (match, prefix: string, offset: number) => {
    const start = offset + prefix.length;
    return routes.some(([from, to]) => start >= from && start < to) ? match : prefix + '~';
  });
}

export type PublicRoot = string | readonly (string | null | undefined)[] | undefined;

// Grader helpers also format identifiers while building inventories and
// checking replays. Scope the mounts to this operation, including parallel runs.
const catalogs = new AsyncLocalStorage<{ workspace: string; roots: string[] }>();
export function withCatalogRoots<T>(workspace: string, mounts: readonly (string | undefined)[], work: () => T): T {
  const base = path.resolve(workspace);
  const active = catalogs.getStore();
  const roots = new Set(active?.workspace === base ? active.roots : []);
  for (const mount of mounts) {
    if (!mount) continue;
    const dir = path.resolve(mount);
    if (dir !== base) roots.add(dir);
  }
  return catalogs.run({ workspace: base, roots: [...roots] }, work);
}

function pathFormatter(root?: PublicRoot) {
  const home = os.homedir();
  const homeNames = new Set<string>();
  const registerHome = (dir: string) => {
    const trimmed = dir.replace(/[\\/]+$/, '');
    if (trimmed && trimmed !== path.parse(trimmed).root) homeNames.add(trimmed);
  };
  registerHome(home);
  try { registerHome(fs.realpathSync.native(home)); } catch { /* Ignore missing home directory. */ }
  const foldCase = process.platform === 'darwin' || process.platform === 'win32';
  const homeFolded = new Set([...homeNames].map(name => foldCase ? name.toLowerCase() : name));
  const isHome = (name: string) => homeFolded.has(foldCase ? name.toLowerCase() : name);

  const rootReplacements = new Map<string, string>();
  const roots = Array.isArray(root) ? [...root] : root ? [root] : [];
  const active = catalogs.getStore();
  if (active && roots.some(dir => dir && path.resolve(dir) === active.workspace)) roots.push(...active.roots);
  function addRoot(dir: string, suffix: string, replacement: string) {
    const register = (name: string) => {
      const trimmed = name.replace(/[\\/]+$/, '');
      if (trimmed && trimmed !== path.parse(trimmed).root && !isHome(trimmed)) {
        rootReplacements.set(trimmed + suffix, replacement);
      }
    };
    register(dir);
    try { register(fs.realpathSync.native(dir)); } catch { /* A saved path may no longer exist. */ }
  }
  for (const entry of roots) {
    if (!entry) continue;
    const studio = entry.replace(/[\\/]+$/, '');
    addRoot(studio, '', '.');
    addRoot(studio, path.sep, './');
  }
  const rootPaths = [...rootReplacements].sort(([a], [b]) => b.length - a.length);
  const homePaths = [...homeNames].sort((a, b) => b.length - a.length);
  return (value: string) => {
    let text = redactSecrets(value);
    for (const [dir, replacement] of rootPaths) {
      text = text.replaceAll(dir, absolutePath(replacement));
    }
    for (const dir of homePaths) {
      text = text.replace(new RegExp(escapeRegex(dir), 'gi'), absolutePath('~'));
    }
    return maskPortableHome(text);
  };
}

export function decisionQuestion(text: string, root: PublicRoot = '') {
  return pathFormatter(root)(text.trim()).slice(0, MAX_TEXT_INPUT_CHARS);
}

export function displayPath(value: string, root?: PublicRoot) {
  return pathFormatter(root)(value);
}

// Use a single serialization boundary for API responses, SSE, Markdown inputs
// and portable verdicts. JSON keys may also contain tool-produced paths.
export function publicOutput<T>(body: T, root?: PublicRoot, modelCatalog = false): T {
  return redactValue(body, { format: pathFormatter(root), privateFields, modelCatalog });
}

export function publicJson(body: unknown, root?: PublicRoot, modelCatalog = false) {
  return JSON.stringify(publicOutput(body, root, modelCatalog));
}
