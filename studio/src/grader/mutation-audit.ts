import type { Expression } from '@babel/parser';
import { maskSource, scriptSyntax, sourceParts } from '../core/code-lexer.js';
import { listFilesSorted } from '../core/hash.js';
import fs from 'node:fs';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { directoryPack, requireValid, type Pack } from '../core/packs.js';
import { canonicalPath, readLocalFile, writeLocalFile, checkedDirectory, withLocalFile } from '../core/safe-files.js';
import { testFile } from '../core/patterns.js';

type Callee = Extract<Expression, { type: 'CallExpression' }>['callee'];
const registrations = new Set(['test', 'it', 'describe', 'suite', 'default']);
const modifiers = new Set(['only', 'skip', 'todo', 'each', 'concurrent', 'sequential', 'serial', 'parallel', 'skipIf', 'runIf']);

function nameOf(key: { type: string; name?: string; value?: unknown }, computed = false) {
  if (key.type === 'StringLiteral') return String(key.value);
  return !computed && key.type === 'Identifier' ? key.name! : '';
}

// A suite protects its entire body but only the individual registrations count as cases.
export function scriptTests(file: string, source: string) {
  const bindings = new Map([...registrations].map(name => [name, name]));
  const tests = new Map<Callee, { start: number; end: number; isCase: boolean }>();
  function resolve(node: Callee) {
    let member = '', modified = false;
    while (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression' ||
           node.type === 'TSAsExpression' || node.type === 'TSNonNullExpression' || node.type === 'TSTypeAssertion' ||
           node.type === 'TSSatisfiesExpression' || node.type === 'TSInstantiationExpression') {
      if ('expression' in node) { node = node.expression; continue; }
      const key = nameOf(node.property, node.computed);
      if (modifiers.has(key)) modified = true;
      else if (!member && registrations.has(key)) member = key;
      else if (key !== 'default') return;
      node = node.object;
    }
    let base;
    if (node.type === 'Identifier') base = bindings.get(node.name);
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require' &&
        node.arguments[0]?.type === 'StringLiteral' && node.arguments[0].value === 'node:test') base = 'default';
    if (!member || base === '*' || base === 'default') return member || base;
    // Protect explicit modifiers on unbound namespaces without counting arbitrary obj.test().
    if (modified) return 'modified';
  }
  for (const node of scriptSyntax(file, source)?.nodes ?? []) {
    const { start, end } = node;
    if (node.type === 'ImportDeclaration' && node.source.value === 'node:test' && node.importKind !== 'type') {
      for (const spec of node.specifiers) {
        if (spec.type === 'ImportSpecifier' && spec.importKind === 'type') continue;
        const name = spec.type === 'ImportSpecifier' ? nameOf(spec.imported) :
          spec.type === 'ImportDefaultSpecifier' ? 'default' : '*';
        bindings.set(spec.local.name, name);
      }
    } else if (node.type === 'VariableDeclaration') {
      for (const { id, init } of node.declarations) {
        const kind = init && resolve(init);
        if (!kind) continue;
        if (id.type === 'Identifier') bindings.set(id.name, kind);
        if (id.type === 'ObjectPattern' && (kind === 'default' || kind === '*')) for (const prop of id.properties) {
          if (prop.type !== 'ObjectProperty') continue;
          const local = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value;
          if (local.type === 'Identifier') bindings.set(local.name, nameOf(prop.key, prop.computed));
        }
      }
    } else if (node.type === 'IfStatement') {
      const { test } = node;
      if (test.type === 'MemberExpression' && test.object.type === 'MetaProperty' && test.object.meta.name === 'import' &&
          nameOf(test.property, test.computed) === 'vitest') tests.set(test, { start, end: node.consequent.end!, isCase: false });
    } else if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
      // The outer call of test.each(rows)(name, callback) includes the actual assertion.
      let callee = node.callee;
      if (callee.type === 'CallExpression' && callee.callee.type === 'MemberExpression') callee = callee.callee;
      if (callee.type === 'TaggedTemplateExpression') callee = callee.tag;
      const kind = resolve(callee);
      if (!kind || tests.has(callee) || (!registrations.has(kind) && kind !== 'modified')) continue;
      tests.set(callee, { start, end, isCase: kind === 'test' || kind === 'it' || kind === 'default' });
    }
  }
  return [...tests.values()].sort((a, b) => a.start - b.start);
}

function inlineTests(file: string, source: string) {
  if (/\.py$/i.test(file)) return pythonTests(source, maskSource(file, source, text => /^['"]__main__['"]$/.test(text)));
  if (/\.rs$/i.test(file)) return rustTests(source, maskSource(file, source));
  const tests: string[] = [];
  let covered = 0;
  for (const { start, end } of scriptTests(file, source)) {
    if (start < covered) continue;
    tests.push(source.slice(start, end));
    covered = end;
  }
  return tests.join('\n');
}

// A test item can end in a body or a semicolon (an out-of-line module).
function rustTests(source: string, code: string) {
  const attribute = /#\s*\[\s*(?:cfg\s*\(\s*test\s*\)|(?:\w+::)*test)\s*\]/g;
  const tests: string[] = [];
  let match;
  while ((match = attribute.exec(code))) {
    let depth = 0, end = attribute.lastIndex;
    while (end < code.length) {
      const c = code[end++];
      if ('([{'.includes(c)) depth++;
      if (')]}'.includes(c)) depth--;
      if (!depth && (c === '}' || c === ';')) break;
    }
    tests.push(source.slice(match.index, end));
    attribute.lastIndex = end;
  }
  return tests.join('\n');
}

function pythonTests(source: string, code: string) {
  const raw = source.split('\n'), lines = code.split('\n');
  const tests: string[] = [];
  for (let i = 0; i < lines.length;) {
    const start = i, indent = lines[i].search(/\S/);
    const main = /^\s*if\s+__name__\s*==\s*["']__main__["']\s*:/.test(lines[i]);
    if (!main && !/^\s*(?:(?:async\s+)?def\s+test_\w*\s*\(|class\s+\w+\s*\([^)]*\bTestCase\b)/.test(lines[i])) {
      i++;
      continue;
    }
    // Only a colon outside signature brackets starts the body, possibly on the same line.
    let depth = 0;
    do {
      if (depth >= 0) for (const c of lines[i]) {
        if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) depth--;
        else if (c === ':' && !depth) { depth = -1; break; }
      }
      i++;
    } while (i < lines.length && (depth >= 0 || !lines[i].trim() || lines[i].search(/\S/) > indent));
    if (!main || /\b(?:unittest|pytest|doctest|assert)\b|\btest_\w*\s*\(/.test(lines.slice(start, i).join('\n'))) {
      tests.push(raw.slice(start, i).join('\n'));
    }
  }
  return tests.join('\n');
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
    const original = data.toString(), mutated = next.toString();
    const before = sourceParts(name, original), after = sourceParts(name, mutated);
    let nextComment = 0;
    for (const comment of before.comments) {
      nextComment = after.comments.indexOf(comment, nextComment) + 1;
      requireValid(nextComment, 'A mutant rewrote an existing comment.');
    }
    requireValid(before.compact !== after.compact, 'A fault changed only comments or whitespace.');
    requireValid(inlineTests(name, original) === inlineTests(name, mutated), 'A fault changed an inline test region.');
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
  let resolvedWorkRoot = canonicalPath(workRoot);
  try { resolvedWorkRoot = fs.realpathSync(resolvedWorkRoot); } catch { /* workRoot may not exist yet */ }
  const out = path.join(resolvedWorkRoot, name);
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
  /^([ \\t]+)---[ \\t]*\\r?\\n(?:(?:^\\1(?!---[ \\t]*\\r?$|\\.\\.\\.[ \\t]*\\r?$)[^\\n]*|^(?!\\1)[ \\t]*\\r?)\\n)*^\\1\\.\\.\\.[ \\t]*\\r?$/gm,
  (block, indent) => {
    const lines = block.split(/\\r?\\n/);
    let code = null;
    for (const line of lines) {
      if (!line.startsWith(indent + 'code:')) continue;
      if (code !== null) return block;
      code = line.slice(indent.length + 5).trim().replace(/^(['"])(.*)\\1$/, '$2');
    }
    if (code !== 'ERR_ASSERTION') return block;
    const outLines = [];
    let inError = false;
    for (const line of lines) {
      if (inError) {
        const ws = line.search(/\\S/);
        if (ws < 0 || ws > indent.length) continue;
        inError = false;
      }
      if (line.startsWith(indent + 'error:')) {
        const rest = line.slice(indent.length + 6).trim();
        if (/^(?:[|>][-+]?\\d*|[|>][1-9]\\d*[-+]?)$/.test(rest)) inError = true;
        continue;
      }
      outLines.push(line);
    }
    return outLines.join('\\n');
  }
);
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
// A Python TypeError inside a called function or a Node TAP testCodeFailure
// TypeError is not a module-load error. Direct module failures and loader
// ERR_* codes are still rejected.
const exceptions = output
  .replace(/(^Traceback \\(most recent call last\\):\\n(?:[ \\t][^\\n]*\\n)+)TypeError:/gm, '$1')
  .replace(/^([ \\t]+)---[ \\t]*\\n(?:^\\1(?!---[ \\t]*$|\\.\\.\\.[ \\t]*$)[^\\n]*\\n)*^\\1\\.\\.\\.[ \\t]*$/gm, (block, indent) => {
    const lines = block.split('\\n');
    let failureType = null;
    let hasExitCode = false;
    let hasModuleFrame = false;
    let inStack = false;
    for (const line of lines) {
      if (inStack) {
        if (line.search(/\\S/) > indent.length) {
          if (/node:internal\\/modules\\//.test(line)) hasModuleFrame = true;
          continue;
        }
        inStack = false;
      }
      if (!line.startsWith(indent)) continue;
      const body = line.slice(indent.length);
      if (body.startsWith('failureType:')) {
        if (failureType !== null) return block;
        failureType = body.slice(12).trim().replace(/^(['"])(.*)\\1$/, '$2');
      } else if (body.startsWith('exitCode:')) {
        hasExitCode = true;
      } else if (body.startsWith('stack:')) {
        const rest = body.slice(6).trim();
        if (/^[|>][-+]?\\d*$/.test(rest)) inStack = true;
        else if (/node:internal\\/modules\\//.test(rest)) hasModuleFrame = true;
      }
    }
    if (failureType !== 'testCodeFailure' || hasExitCode || hasModuleFrame) return block;
    return lines.map(line =>
      line.startsWith(indent + 'name:') && /^['"]?TypeError['"]?$/.test(line.slice(indent.length + 5).trim()) ? '' : line
    ).join('\\n');
  });
// Match exception diagnostics, not names in source excerpts or expected exceptions.
const goDiagnostic = /^(?:(?:FAIL\\s+.*\\[(?:build|setup) failed\\]|(?:build|setup) failed)\\s*$|panic: test timed out after )/im;
const goFailure = output.split('\\n').some(line => {
  if (!line.startsWith('{')) return false;
  try {
    const event = JSON.parse(line);
    return event.Action === 'build-fail' || (event.Action === 'fail' && !!event.FailedBuild) ||
      (event.Action === 'output' && goDiagnostic.test(event.Output));
  } catch { return false; }
});
// Fatal bootstrap diagnostics end with the Node version even for thrown primitives.
// TAP failure records do not. A top-level assertion is still a real test.
const startup = /^(?:# )?Node\\.js v\\d+\\.\\d+\\.\\d+/m.test(diagnostics) &&
  /^(?:# )?(?:node:internal\\/|(?:file:\\/\\/|\\/).+:\\d+|\\s+at .+ \\(node:internal\\/)/m.test(diagnostics) &&
  !/^(?:# )?AssertionError\\b/m.test(diagnostics);
const pythonUsage = /^usage: [^\\n]*python/im.test(output) || /Try \`python -h'/i.test(output);
const runnerInvocationError =
  /^Could not find '[^'\\n]+'$/.test(output.trim()) ||
  /^node: (?:bad option:|invalid value for |missing argument for |unknown option\\b)/m.test(output) ||
  /^node: \\S+ (?:requires an argument|is not allowed in NODE_OPTIONS)/m.test(output) ||
  /^(?:\\/(?:usr\\/)?bin\\/)?(?:sh|bash|dash|zsh):(?:\\d+:)? [^\\n]{0,200}(?:syntax error|Syntax error:|[Bb]ad substitution)/m
    .test(output) ||
  /^(?:\\/(?:usr\\/)?bin\\/)?(?:sh|bash|dash|zsh):(?:\\d+:)? [^\\n]{0,200}(?:unexpected end of file|unterminated quoted string)/m
    .test(output) ||
  /^(?:\\/(?:usr\\/)?bin\\/)?(?:sh|bash|dash|zsh):(?:\\d+:)? [^\\n]{0,200}parse error near/m.test(output) ||
  (pythonUsage &&
    (/^unknown option:? -/im.test(output) || /^Argument expected for the -[A-Za-z] option$/m.test(output))) ||
  /^(?:[^\\n:]{0,200}\\/)?python[\\d.]*(?: -m [^\\n:]{1,100})?: (?:can't open file |No module named )/im.test(output) ||
  /^(?:[^\\n:]{0,200}\\/)?python[\\d.]*(?: -m [^\\n:]{1,100})?: (?:unrecognized|unknown) option/im.test(output) ||
  /^(?:[^\\n:]{0,200}\\/)?python[\\d.]*(?: -m [^\\n:]{1,100})?: error: (?:unrecognized arguments|invalid choice|argument )/im
    .test(output) ||
  /^(?:ERROR: usage:|pytest: error:|INTERNALERROR>)|^=+ no tests ran in |^collected 0 items\\b/m.test(output) ||
  (/^flag provided but not defined: -/m.test(output) &&
    (/^Usage of [^\\n]*\\.test:/m.test(output) || /^flag provided but not defined: -test\\./m.test(output))) ||
  /^(?:no Go files in |pattern [^\\n]{1,200} matches no packages|go \\S+: unknown command$)/m.test(output) ||
  /^go(?: test)?: (?:unknown (?:flag|subcommand)|go\\.mod file not found|cannot find main module)/m.test(output) ||
  (/^error: (?:unexpected argument |unrecognized subcommand )/m.test(output) && /^Usage: cargo\\b/m.test(output)) ||
  (/^error: no such command: /m.test(output) && /cargo --list/.test(output)) ||
  /^error: (?:could not find \`Cargo\\.toml\`|failed to parse manifest\\b|no targets specified in the manifest)/m
    .test(output) ||
  (/^CACError: Unknown option\\b/m.test(output) && /\\bvitest\\b/i.test(output)) ||
  /^(?:● )?Unrecognized CLI (?:Option|Parameter)(?:\\(s\\)|s)?(?:[:\\s]|$)/m.test(output) ||
  /^No (?:tests|test files) found, exiting with code 1/m.test(output) ||
  /^(?:npm (?:ERR!|error) Missing script:|[^\\n]{0,120}\\bERR_PNPM_(?:NO_SCRIPT|NO_IMPORTER_MANIFEST_FOUND)\\b)/m
    .test(output);
const invalid = startup || goFailure || runnerInvocationError ||
  /^\\s*(?:failureType: ['"]?(?:testTimeoutFailure|cancelledByParent|testAborted)|# cancelled [1-9])/m.test(output) ||
  /^(?:.*\\berror TS\\d+:|.+:\\d+(?::\\d+)?: (?:fatal )?error:|error: expected )/m.test(output) ||
  /(?:Undefined symbols for architecture|undefined reference to\\b|\\bld:\\s*error:|\\blinker command failed\\b|\\bcollect2:\\s*error:\\s*ld returned\\b)/i.test(output) ||
  /^(?:[ℹ✖]\\s*)?\\s*cancelled\\s+[1-9]|\\btestTimeoutFailure\\b/m.test(output) ||
  status === 13 || status === 64 || status === 124 || goDiagnostic.test(output) ||
  /^(?:timeout: |.*\\b(?:compilation|build) failed:)/im.test(output) || /Detected unsettled top-level await/i.test(output) ||
  /^(?:# )?\\s*(?:E\\s+|name: ['"])?(?:SyntaxError|IndentationError|TabError|RangeError|TypeError|ReferenceError|URIError|EvalError|ImportError|ModuleNotFoundError)(?: \\[ERR_[A-Z0-9_]+\\])?(?::|['"]?\\s*$)/m.test(exceptions) ||
  moduleFailure || /^(?:_*\\s*ERROR collecting |ERROR: .*\\bunittest\\.loader\\._FailedTest\\b|.+:\\d+: in <module>\\s*$)/m.test(output) ||
  /\\[ERR_(?:PACKAGE_IMPORT_NOT_DEFINED|UNKNOWN_MODULE_FORMAT|PACKAGE_PATH_NOT_EXPORTED)\\]/.test(codes) ||
  /\\[ERR_INVALID_(?:MODULE_SPECIFIER|PACKAGE_CONFIG|PACKAGE_TARGET|FILE_URL_HOST|FILE_URL_PATH)\\]/.test(codes) ||
  /\\[ERR_IMPORT_ATTRIBUTE_(?:MISSING|TYPE_INCOMPATIBLE|UNSUPPORTED)\\]/.test(codes) ||
  /\\[ERR_UNSUPPORTED_(?:ESM_URL_SCHEME|RESOLVE_REQUEST|IMPORT_ATTRIBUTE)\\]/.test(codes) ||
  /^(?:# )?\\s*(?:error:\\s*['"]?)?Error: Cannot find module\\b/m.test(output) ||
  /command not found|\\bMODULE_NOT_FOUND\\b|ERR_MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ERR_UNKNOWN_FILE_EXTENSION|ERR_UNSUPPORTED_DIR_IMPORT|ERR_UNKNOWN_BUILTIN_MODULE/.test(output) ||
  // Node module crashes have a stack outside TAP assertion diagnostics.
  /^(?:# )?(?!AssertionError\\b)(?:[\\w$]+Error|DOMException|Error \\[\\w+Error\\])(?: \\[[^\\r\\n\\]]+\\])?(?::[^\\r\\n]*)?\\r?\\n(?:# )?\\s+at /m.test(diagnostics) ||
  /\\buncaught(?:Exception| error| exception)|unhandled(?:PromiseRejection| rejection)|^(?:# )?(?:Aggregate)?Error(?:$|: )/im.test(diagnostics);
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
      let controls = 0, strippedMutation = false, strippedControl = false;
      for (const entry of entries) {
        const dir = path.join(out, entry);
        const check = JSON.parse(readLocalFile(path.join(dir, 'status.json'), 4096) ?? '{}');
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
        const snapshot = directoryPack(before);
        // A grader may first run one passing, byte-identical control in the
        // same workspace layout. It never counts as a tested mutation.
        if (check.status === 0 && snapshot.size === base.size && [...base].every(([file, bytes]) =>
          snapshot.get(file)?.equals(bytes) && !!base.executables?.has(file) === !!snapshot.executables?.has(file))) {
          controls++;
          strippedControl = !git;
          continue;
        }
        requireValid(Number.isInteger(check.status) && check.status > 0 && check.status < 125 && check.invalid === false,
          'A mutated test run passed or failed to execute correctly.');
        inspectMutation(base, snapshot);
        if (!git) strippedMutation = true;
      }
      requireValid(controls <= 1 && entries.length - controls === expected,
        'Every fault must run the supplied test command once on its own mutant.');
      return { needsStrippedControl: strippedMutation && !strippedControl };
    },
  };
}
