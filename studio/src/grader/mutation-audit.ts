import { listFilesSorted } from '../core/hash.js';
import { alternatives } from '../core/patterns.js';
import fs from 'node:fs';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { directoryPack, requireValid, type Pack } from '../core/packs.js';
import { readLocalFile, writeLocalFile, checkedDirectory, withLocalFile } from '../core/safe-files.js';
import { testFile } from '../core/patterns.js';

const testRegion = new RegExp(alternatives(
  /#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/,
  /^\s*if\s+(?:import\.meta\.vitest|__name__\s*==\s*["']__main__["'])/,
  /(?:^|[;{}])\s*(?:[$\w]+\s*\.\s*)?(?:describe|it|test|suite)(?:\s*\.\s*(?:only|skip|todo|each))*\s*\(/,
), 'm');

// Keep strings opaque so that URLs and quoted delimiters are not mistaken for
// comments. Preserve existing comments even if a mutation adds an explanation.
function sourceParts(file: string, source: string) {
  const hash = /\.(?:py|rb|sh|pl|ya?ml|toml|r)$/i.test(file);
  const comments: string[] = [];
  let code = '', compact = '', i = 0, from = 0;
  const append = (end: number) => {
    const part = source.slice(from, end);
    code += part;
    compact += part.replace(/\s+/g, '');
    from = end;
  };
  while (i < source.length) {
    const c = source[i], next = source[i + 1];
    if (c === '"' || c === "'" || c.charCodeAt(0) === 96) {
      append(i);
      const q = hash && source.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      i += q.length;
      while (i < source.length && !source.startsWith(q, i)) i += source[i] === '\\' ? 2 : 1;
      i += q.length;
      const literal = source.slice(from, i);
      code += literal;
      compact += literal;
      from = i;
    } else if ((hash && c === '#') || (!hash && c === '/' && (next === '/' || next === '*'))) {
      const block = c === '/' && next === '*';
      const end = source.indexOf(block ? '*/' : '\n', i + 1);
      const after = end < 0 ? source.length : end + (block ? 2 : 0);
      append(i);
      comments.push(source.slice(i, after));
      from = i = after;
    } else i++;
  }
  append(source.length);
  // Python's block structure survives stripping comments and blank lines.
  if (/\.py$/i.test(file)) {
    const indents = code.split(/\r?\n/).filter(line => line.trim()).map(line => line.match(/^[ \t]*/)![0]);
    compact += JSON.stringify(indents);
  }
  return { comments, code, compact };
}

export function inspectMutation(base: Pack, mutation: Pack) {
  let edits = 0;
  requireValid(base.size === mutation.size, 'A mutant added or removed files.');
  for (const [name, data] of base) {
    const next = mutation.get(name);
    requireValid(next, 'A mutant removed a seed file.');
    requireValid(!!base.executables?.has(name) === !!mutation.executables?.has(name), 'A mutant changed file permissions.');
    if (data.equals(next)) continue;
    requireValid(isUtf8(next) && isUtf8(data) && !testFile(name) &&
      !/^(?:package\.json|(?:vitest|jest|playwright|karma|cypress)\.config\.[^/]+)$/i.test(path.basename(name)) &&
      !/(?:^|\/)(?:tests?|__tests__|specs?|fixtures?|__fixtures__|mocks?|mock-[^/]+|__mocks__|testdata)\/|(?:^|\/)(?:test|spec|conftest)\.[^/]+$|\.(?:snap|test|spec)\./i.test(name),
    'A fault must affect source code, never a co-located test or fixture.');
    const before = sourceParts(name, data.toString()), after = sourceParts(name, next.toString());
    let nextComment = 0;
    for (const comment of before.comments) {
      nextComment = after.comments.indexOf(comment, nextComment) + 1;
      requireValid(nextComment, 'A mutant rewrote an existing comment.');
    }
    requireValid(before.compact !== after.compact, 'A fault changed only comments or whitespace.');
    const region = (s: string) => { const i = s.search(testRegion); return i < 0 ? '' : s.slice(i); };
    requireValid(region(before.code) === region(after.code), 'A fault changed an inline test region.');
    edits++;
  }
  requireValid(edits, 'The mutation did not change any source code.');
  return edits;
}

// Some fault scripts remove each mutant as soon as its tests finish. Record a
// byte snapshot immediately before invoking the real test command, in the same
// offline child. There is no trust in a reported "caught" flag without evidence.
export function mutationAudit(track: string, seed: string, workRoot: string, testCommand: string, gitSeed: string) {
  // Compare mutants to the bytes Git supplied to the grader, including EOL
  // conversion. Keep the portable seed's validated names as the allowlist.
  const base = directoryPack(seed);
  for (const name of base.keys()) {
    const bytes = withLocalFile(path.join(gitSeed, name), fd => {
      if (fs.fstatSync(fd).mode & 0o100) (base.executables ??= new Set()).add(name);
      else base.executables?.delete(name);
      return fs.readFileSync(fd);
    });
    requireValid(bytes, 'A seed file was not checked out.');
    base.set(name, bytes);
  }
  const script = path.join(track, '.d2b-mutation-audit.mjs');
  const name = '.checked-mutants';
  const out = path.join(workRoot, name);
  const scriptSource = `import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
const out = ${JSON.stringify(out)};
const root = fs.realpathSync(process.cwd());
if (!root.startsWith(path.dirname(out) + path.sep) || root.startsWith(out)) process.exit(125);
const saved = path.join(out, randomUUID());
fs.mkdirSync(saved, { recursive: true });
fs.cpSync(root, path.join(saved, 'before'), { recursive: true, verbatimSymlinks: true });
const run = spawnSync('/bin/sh', ['-c', ${JSON.stringify(testCommand)}], { cwd: root, timeout: 7500, maxBuffer: 1048576 });
const status = run.error || run.signal || run.status === null ? 125 : run.status;
// YAML assertion values may quote diagnostics as data, including block scalars.
let valueIndent = -1;
const tap = (String(run.stderr) + '\\n' + String(run.stdout)).replace(
  /^([ \\t]+)---\\r?\\n[\\s\\S]*?^\\1\\.\\.\\.[ \\t]*$/gm, block =>
    /^[ \\t]+code: ['"]?ERR_ASSERTION['"]?\\s*$/m.test(block)
      ? block.replace(/^([ \\t]+)error: (?:[|>][-+]?\\r?\\n(?:\\1[ \\t][^\\n]*\\n|\\r?\\n)*|[^\\n]*)/m, '') : block);
const output = tap.split(/\\r?\\n/).filter(line => {
  const indent = line.search(/\\S/);
  if (indent < 0 || (valueIndent >= 0 && indent > valueIndent)) return false;
  valueIndent = /^(?:expected|actual|operator):/.test(line.slice(indent)) ? indent : -1;
  return valueIndent < 0;
}).join('\\n');
const codes = output.replace(/^[ \\t]*code:[ \\t]*['"]?(ERR_[A-Z0-9_]+)['"]?[ \\t]*$/gm, '[$1]');
// unittest labels a test-time arithmetic failure "ERROR". Only discard
// that heading for a real division traceback, never a loader diagnostic.
const diagnostics = output.replace(/^ERROR: test\\w* \\([^\\r\\n]+\\)\\r?\\n(?=-{5,}\\r?\\nTraceback \\(most recent call last\\):\\r?\\n(?:[ \\t][^\\n]*\\n)+ZeroDivisionError: )/gm, '');
// A single module frame may call a tested function. A second module
// frame means that an imported module failed during initialization.
const moduleFailure = output.split('Traceback (most recent call last):').some(trace => {
  const frames = [...trace.matchAll(/^[ \\t]*File .+, line \\d+, in ([^\\r\\n]+)$/gm)];
  const modules = frames.filter(frame => frame[1].trim() === '<module>');
  if (modules.length > 1) return true;
  if (!modules.length || modules[0] !== frames.at(-1)) return false;
  return !/^AssertionError(?::|\\s*$)/m.test(trace);
});
// A Python TypeError inside a called function is not a Node loader error.
// Direct module failures are still rejected above.
const exceptions = output.replace(/(^Traceback \\(most recent call last\\):\\n(?:[ \\t][^\\n]*\\n)+)TypeError:/gm, '$1');
// Match exception diagnostics, not names in source excerpts or expected exceptions.
const goFailure = output.split('\\n').some(line => {
  if (!line.startsWith('{')) return false;
  try {
    const event = JSON.parse(line);
    return event.Action === 'build-fail' || (event.Action === 'fail' && !!event.FailedBuild) ||
      (event.Action === 'output' && /^(?:FAIL\\s+.*\\[(?:build|setup) failed\\]|(?:build|setup) failed)\\s*$/im.test(event.Output));
  } catch { return false; }
});
const invalid = goFailure || /^\\s*(?:failureType: ['"]?(?:testTimeoutFailure|cancelledByParent|testAborted)|# cancelled [1-9])/m.test(output) ||
  /^(?:.*\\berror TS\\d+:|.+:\\d+(?::\\d+)?: (?:fatal )?error:|error: expected )/m.test(output) ||
  /^(?:[ℹ✖]\\s*)?\\s*cancelled\\s+[1-9]|\\btestTimeoutFailure\\b/m.test(output) ||
  status === 13 || status === 124 || /^(?:FAIL\\s+.*\\[(?:build|setup) failed\\]|(?:build|setup) failed)\\s*$/im.test(output) ||
  /^(?:timeout: |.*\\b(?:compilation|build) failed:|panic: test timed out after )/im.test(output) || /Detected unsettled top-level await/i.test(output) ||
  /^(?:# )?\\s*(?:E\\s+|name: ['"])?(?:SyntaxError|IndentationError|TabError|RangeError|TypeError|ReferenceError|URIError|EvalError|ImportError|ModuleNotFoundError)(?: \\[ERR_[A-Z0-9_]+\\])?(?::|['"]?\\s*$)/m.test(exceptions) ||
  moduleFailure || /^(?:_*\\s*ERROR collecting |ERROR: .*\\bunittest\\.loader\\._FailedTest\\b|.+:\\d+: in <module>\\s*$)/m.test(output) ||
  /\\[ERR_(?:PACKAGE_IMPORT_NOT_DEFINED|UNKNOWN_MODULE_FORMAT|PACKAGE_PATH_NOT_EXPORTED)\\]/.test(codes) ||
  /\\[ERR_INVALID_(?:MODULE_SPECIFIER|PACKAGE_CONFIG|PACKAGE_TARGET|FILE_URL_HOST|FILE_URL_PATH)\\]/.test(codes) ||
  /\\[ERR_IMPORT_ATTRIBUTE_(?:MISSING|TYPE_INCOMPATIBLE|UNSUPPORTED)\\]/.test(codes) ||
  /\\[ERR_UNSUPPORTED_(?:ESM_URL_SCHEME|RESOLVE_REQUEST|IMPORT_ATTRIBUTE)\\]/.test(codes) ||
  /^(?:# )?\\s*(?:error:\\s*['"]?)?Error: Cannot find module\\b/m.test(output) ||
  /command not found|\\bMODULE_NOT_FOUND\\b|ERR_MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ERR_UNKNOWN_FILE_EXTENSION|ERR_UNSUPPORTED_DIR_IMPORT|ERR_UNKNOWN_BUILTIN_MODULE/.test(output) ||
  /\\buncaught(?:Exception| error| exception)|unhandled(?:PromiseRejection| rejection)|^(?:# )?Error(?:$|: )/im.test(diagnostics);
fs.writeFileSync(path.join(saved, 'status.json'), JSON.stringify({ status, invalid }));
if (run.stdout) process.stdout.write(run.stdout);
if (run.stderr) process.stderr.write(run.stderr);
process.exitCode = status;`;
  requireValid(!fs.existsSync(script), 'The SDK audit filename is reserved.');
  writeLocalFile(script, scriptSource);
  // A simple argv works both with shell execution and split-argv graders.
  requireValid(/^[/\w.-]+$/.test(script), 'Use a temporary directory with shell-safe path components.');
  return {
    command: 'node ' + script,
    verify(expected: number) {
      const database = path.join(gitSeed, '.git');
      const metadata = listFilesSorted(database, { ignoreDirs: [] });
      const folder = checkedDirectory(out);
      const entries = folder ? fs.readdirSync(folder) : [];
      requireValid(entries.length === expected, 'Every fault must run the supplied test command once on its own mutant.');
      for (const entry of entries) {
        const dir = path.join(out, entry);
        const check = JSON.parse(readLocalFile(path.join(dir, 'status.json'), 4096) ?? '{}');
        requireValid(Number.isInteger(check.status) && check.status > 0 && check.status < 125 && check.invalid === false,
          'A mutated test run passed or failed to execute correctly.');
        const before = path.join(dir, 'before');
        // A fault grader can copy the entire checkout. Only identical Git metadata may accompany the source.
        const git = checkedDirectory(path.join(before, '.git'));
        if (git) {
          const files = listFilesSorted(git, { ignoreDirs: [] });
          requireValid(files.length === metadata.length && files.every((name, index) => {
            if (name !== metadata[index]) return false;
            const original = fs.readFileSync(path.join(database, name));
            return withLocalFile(path.join(git, name), fd => original.equals(fs.readFileSync(fd)), original.length);
          }), 'A mutant changed Git metadata.');
          fs.rmSync(git, { recursive: true });
        }
        inspectMutation(base, directoryPack(before));
      }
    },
  };
}
