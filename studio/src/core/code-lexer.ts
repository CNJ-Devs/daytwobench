import type { Expression, File, ParserPlugin } from '@babel/parser';
import { parseBabel } from './parsers.js';

type Span = { start: number; end: number; comment: boolean };
type ScriptNode = Expression | File['program']['body'][number] |
  { type: 'DirectiveLiteral' | 'JSXText' } | { type: 'TemplateElement'; tail: boolean };

// Visit parents before their children without recursing on long expression chains.
function* nodes(root: object): Generator<ScriptNode & { start: number; end: number }> {
  const queue = [root];
  for (const parent of queue) for (const child of Object.values(parent).flat()) {
    if (!child?.type) continue;
    queue.push(child);
    yield child;
  }
}

export function scriptSyntax(file: string, source: string) {
  if (!/\.[cm]?[jt]sx?$/i.test(file)) return;
  const plugins: ParserPlugin[] = ['decorators-legacy'];
  if (/\.[cm]?tsx?$/i.test(file)) plugins.push('typescript');
  if (!/\.[cm]?ts$/i.test(file)) plugins.push('jsx');
  try {
    const ast = parseBabel(source, { sourceType: 'unambiguous', plugins, attachComment: false, allowReturnOutsideFunction: true });
    const comments = (ast.comments ?? []).map(c => ({ start: c.start!, end: c.end!, comment: true }));
    return { comments, nodes: nodes(ast.program) };
  } catch { /* Incomplete source can still be scanned for comments and strings. */ }
}

function spans(file: string, source: string, byLine = false): Iterable<Span> {
  const script = scriptSyntax(file, source);
  if (!script) return scan(file, source, byLine);
  const ranges = script.comments;
  for (const node of script.nodes) {
    const { start, end, type } = node;
    if (type === 'TemplateElement') {
      // Include the delimiters, leaving each interpolation open to further inspection.
      ranges.push({ start: start - 1, end: end + (node.tail ? 1 : 2), comment: false });
    } else if (type === 'StringLiteral' || type === 'DirectiveLiteral' || type === 'RegExpLiteral' || type === 'JSXText') {
      ranges.push({ start, end, comment: false });
    }
  }
  return ranges.sort((a, b) => a.start - b.start);
}

function* scan(file: string, source: string, byLine: boolean) {
  const hash = /\.(?:py|rb|sh|pl|ya?ml|toml|r)$/i.test(file);
  const rust = /\.rs$/i.test(file), toml = /\.toml$/i.test(file), go = /\.go$/i.test(file);
  // Match whole Rust characters so a lifetime like 'a cannot start a string.
  const tokens = hash ? /"""|'''|["'\x60#]/g : rust
    ? /\b[bc]?r(#*)"|'(?:[^'\\\r\n]|\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|.))'|"|\/[/*]/gu
    : /["'\x60]|\/[/*]/g;
  let match;
  while ((match = tokens.exec(source))) {
    const [token, hashes] = match, start = match.index;
    const comment = token === '#' || token.startsWith('/');
    let end = tokens.lastIndex;
    if (token === '/*') {
      let depth = 1;
      while (end < source.length && depth) {
        if (rust && source.startsWith('/*', end)) { depth++; end += 2; }
        else if (source.startsWith('*/', end)) { depth--; end += 2; }
        else end++;
      }
    } else if (comment || hashes !== undefined) {
      const closer = comment ? '\n' : '"' + hashes;
      const close = source.indexOf(closer, end);
      end = close < 0 ? source.length : close + (comment ? 0 : closer.length);
    } else if (!rust || token === '"') {
      const raw = go && token === '\x60' || toml && token[0] === "'";
      while (end < source.length) {
        if (source.startsWith(token, end)) {
          end += token.length;
          if (toml && token.length === 3) for (let n = 0; n < 2 && source[end] === token[0]; n++) end++;
          break;
        }
        if (byLine && !rust && token.length === 1 && token !== '\x60' && source[end] === '\n') break;
        end += source[end] === '\\' && !raw ? 2 : 1;
      }
    }
    tokens.lastIndex = Math.min(end, source.length);
    yield { start, end: tokens.lastIndex, comment };
  }
}

// Preserve line breaks and UTF-16 offsets for comparison with the original source.
export function maskSource(file: string, source: string, keep?: (literal: string) => boolean) {
  let masked = '', offset = 0;
  for (const { start, end, comment } of spans(file, source)) {
    const text = source.slice(start, end);
    masked += source.slice(offset, start);
    masked += !comment && keep?.(text) ? text : text.replace(/[^\r\n]+/g, run => ' '.repeat(run.length));
    offset = end;
  }
  return masked + source.slice(offset);
}

export function* sourceLiterals(file: string, source: string) {
  for (const { start, end, comment } of spans(file, source)) {
    if (!comment) yield source.slice(start, end);
  }
}

// Annotation counts use physical lines, including the interior of block comments.
export function commentLines(lines: string[], ext: string) {
  const source = lines.join('\n'), comments = lines.map(() => '');
  let row = 0, offset = 0;
  for (const { start, end, comment } of spans(ext, source, true)) {
    if (!comment) continue;
    while (offset + lines[row].length < start) offset += lines[row++].length + 1;
    const text = source.slice(start, end), block = text.startsWith('/*');
    const parts = block ? text.slice(2, text.endsWith('*/') ? -2 : undefined).split('\n') : [text];
    parts.forEach((part, i) => { comments[row + i] += (block ? ' /*' : ' ') + part; });
  }
  return comments;
}

export function sourceParts(file: string, source: string) {
  const comments: string[] = [];
  let code = '', compact = '', offset = 0;
  function append(end: number) {
    const part = source.slice(offset, end);
    code += part;
    compact += part.replace(/\s+/g, '');
  }
  for (const { start, end, comment } of spans(file, source)) {
    append(start);
    const text = source.slice(start, end);
    if (comment) comments.push(text);
    else { code += text; compact += text; }
    offset = end;
  }
  append(source.length);
  // Python's block structure survives stripping comments and blank lines.
  if (/\.py$/i.test(file)) {
    const indents = code.split(/\r?\n/).filter(line => line.trim()).map(line => line.match(/^[ \t]*/)![0]);
    compact += JSON.stringify(indents);
  }
  return { comments, code, compact };
}
