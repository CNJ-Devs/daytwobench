import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets, redactValue } from './codex-home.js';
import { MAX_TEXT_INPUT_CHARS } from './input-limits.js';
import { privateFields } from '../grader/metrics.js';

export { privateFields };

// Apply the same boundary to actual host directories and portable home paths.
function absolutePath(short: string) {
  return (match: string, offset: number, source: string) => {
    const after = source.slice(offset + match.length);
    if (short !== './' && !/^(?:[#|/\\\s"'`<>),;:\]}]|[.?!](?=[\s"'\x60<>),;:\]}]|$)|$)/.test(after)) return match;
    return !offset || /[\s"'`<>:=(\[,;{]/.test(source[offset - 1]) || source.slice(offset - 7, offset) === 'file://'
      ? short : match;
  };
}

function pathFormatter(root: string) {
  const replacements = new Map<string, string>();
  function add(dir: string, suffix: string, replacement: string) {
    const register = (name: string) => {
      if (name && name !== path.parse(name).root) replacements.set(name + suffix, replacement);
    };
    register(dir);
    try { register(fs.realpathSync.native(dir)); } catch { /* A saved path may no longer exist. */ }
  }
  add(os.homedir(), '', '~');
  const studio = root.replace(/[\\/]+$/, '');
  add(studio, '', '.');
  add(studio, path.sep, './');
  const paths = [...replacements].sort(([a], [b]) => b.length - a.length);
  return (value: string) => {
    let text = redactSecrets(value);
    for (const [dir, replacement] of paths) text = text.replaceAll(dir, absolutePath(replacement));
    return text.replace(/\/(?:Users|home)\/[^/\\\s"'`<>),;:\]}]+?(?=[/\\\s"'`<>),;:\]}]|[.?!](?=[\s"'\x60<>),;:\]}]|$)|$)/g, absolutePath('~'));
  };
}

export function decisionQuestion(text: string, root = '') {
  return pathFormatter(root)(text.trim()).slice(0, MAX_TEXT_INPUT_CHARS);
}

export function displayPath(value: string, root: string) {
  return pathFormatter(root)(value);
}

// Use a single serialization boundary for API responses, SSE, Markdown inputs
// and portable verdicts. JSON keys may also contain tool-produced paths.
export function publicOutput<T>(body: T, root: string, modelCatalog = false): T {
  const format = pathFormatter(root);
  function clean(value: unknown, scope?: 'schema' | 'names' | 'params' | 'nested'): unknown {
    if (typeof value === 'string') return format(value);
    const nested = scope === 'params' || scope === 'nested';
    if (Array.isArray(value)) return value.map(item => clean(item, nested ? 'nested' : undefined));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
      // Dictionary entries are model or parameter names. Their values still use the normal field filters.
      .filter(([key, child]) => !privateFields.has(key) || scope === 'names' ||
        (scope === 'params' && ['string', 'number', 'boolean'].includes(typeof child))).map(([key, child]) => {
        const next = nested || scope === 'names' ? 'nested' : key === 'modelParams' ? 'params' :
          key === 'modelPins' || key === 'pricing' || key === 'profileDigests' ? 'names' :
          modelCatalog && key === 'paramsSchema' ? 'schema' : scope === 'schema' && key === 'properties' ? 'names' : undefined;
        return [format(key), clean(child, next)];
      }));
    return value;
  }
  return clean(redactValue(body)) as T;
}

export function publicJson(body: unknown, root: string, modelCatalog = false) {
  return JSON.stringify(publicOutput(body, root, modelCatalog));
}
