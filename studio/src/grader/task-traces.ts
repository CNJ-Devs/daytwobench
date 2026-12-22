import path from 'node:path';
import { isEventItem, isTurnEnd } from '../core/harness-events.js';
import { parseShell, type ShellLine, type CommandLine, type CommandChain } from '../core/parsers.js';
import { alternatives, isEvidencePath, taskIdPattern } from '../core/patterns.js';
import { FileTooLarge, readLocalFile } from '../core/safe-files.js';
import type { ArmRunState, TaskRunRecord } from '../core/types.js';
import type { Pattern } from '../core/analysis-model.js';

// Some harnesses supply only a completion status. Keep unknown outcomes distinct from failures.
export function toolOutcome(item: Record<string, unknown>): boolean | undefined {
  if (item.status === 'failed' || item.status === 'declined') return false;
  if (item.type === 'command_execution') {
    const exit = item.exit_code === undefined ? item.exitCode : item.exit_code;
    if (exit !== undefined && exit !== null) return Number.isInteger(exit) ? exit === 0 : undefined;
  }
  if (item.status === 'completed' || (item.type === 'file_change' && item.status === undefined)) return true;
}

// Paths from events are labels only. Never open them, expand shell syntax,
// or trust a serialized repoDir. Compare absolute paths only inside this arm.
function tracePath(value: unknown, roots: string[]) {
  if (typeof value !== 'string' || !value.trim() || value.split('/').includes('..')) return;
  const repo = path.isAbsolute(value) ? roots.find(root => value.startsWith(root + '/')) : '';
  if (repo === undefined) return;
  const file = path.posix.normalize(repo ? value.slice(repo.length + 1) : value);
  if (isEvidencePath(file)) return file;
}

const reader = /^(?:cat|head|tail|nl|wc|less|more|sed|awk|bat|rg|grep|egrep|fgrep)$/;

// Count literal file operands of common readers, including repeated operands.
// For searches, skip the pattern and require a file-like name. A directory
// search, glob, pipeline input, shell expansion or arbitrary program does
// not tell us which files were opened. This is a proxy, not a system-call log.
const rgArgument = new RegExp(alternatives(
  /^-[gtTEMjdr]$/,
  /^--(?:glob|iglob|type|type-not|max-depth|max-columns|max-filesize|ignore-file|threads|encoding|replace)$/,
  /^--(?:context-separator|field-context-separator|field-match-separator)$/,
));
const envAssignment = /^[A-Za-z_][A-Za-z0-9_]*=/;

function stripEnvPrefix(words: string[]): { words: string[]; chdir: boolean } {
  let i = 0, chdir = false;
  while (i < words.length) {
    if (envAssignment.test(words[i])) { i++; continue; }
    if (path.posix.basename(words[i]) !== 'env') break;
    i++;
    while (words[i]?.startsWith('-')) {
      const flag = words[i++];
      if (flag === '--') break;
      // In a cluster, the first option consuming a value owns the rest.
      const short = /^-[^-CuPS]*([CuPS])(.*)$/.exec(flag);
      if (short?.[1] === 'S' || /^--split-string(?:=|$)/.test(flag)) return { words: [], chdir };
      if (short?.[1] === 'C' || /^--chdir(?:=|$)/.test(flag)) chdir = true;
      if (short?.[2] === '' || flag === '--chdir' || flag === '--unset') i++;
    }
  }
  return { words: words.slice(i), chdir };
}

function operands(cmd: string[]): string[] {
  if (!cmd.length) return [];
  const tool = path.posix.basename(cmd[0]);
  // Globs used as ripgrep filters do not identify file operands.
  if (cmd.some((arg, i) => arg === opaque && !(tool === 'rg' && /^(?:-g|--i?glob)$/.test(cmd[i - 1])))) return [];
  const search = /^(?:rg|grep|egrep|fgrep)$/.test(tool);
  if (!reader.test(tool)) return [];
  let pattern = search || tool === 'sed' || tool === 'awk';
  let flags = true;
  const files: string[] = [];
  for (let i = 1; i < cmd.length; i++) {
    const word = cmd[i];
    if (flags && word === '--') { flags = false; continue; }
    if (flags && word.startsWith('-')) {
      if (/^(?:--files|--files-without-match)$/.test(word)) return [];
      if (tool === 'sed' && /^(-[^-]*i|--in-place)/.test(word)) return [];
      if ((search || tool === 'sed') && (/^(?:-e.|--regexp=|--expression=)/.test(word) || (tool === 'sed' && /^-[^-]*e./.test(word)))) {
        pattern = false;
      } else if ((search || tool === 'sed') && (/^(?:-e|--regexp|--expression)$/.test(word) || (tool === 'sed' && /^-[^-]*e$/.test(word)))) {
        pattern = false;
        i++;
      } else if ((search || tool === 'sed' || tool === 'awk') && /^(?:-f.|--file=)/.test(word)) {
        pattern = false;
      } else if ((search || tool === 'sed' || tool === 'awk') && /^(?:-f|--file)$/.test(word)) {
        pattern = false;
        i++;
      } else if ((tool === 'awk' && /^(?:-[vF]|--assign|--field-separator)$/.test(word)) ||
        (tool === 'rg' && rgArgument.test(word)) ||
        (search && /^(?:-[mABC]|--max-count|--(?:before-|after-)?context)$/.test(word)) ||
        (/^(?:head|tail)$/.test(tool) && /^(?:-n|-c|--lines|--bytes)$/.test(word))) i++;
      continue;
    }
    if (pattern) { pattern = false; continue; }
    if (!search || /\.[\w-]+$/.test(word)) files.push(word);
  }
  return files;
}

function shellScript(cmd: string[]) {
  if (!cmd.length || !/^(?:bash|zsh|sh)$/.test(path.posix.basename(cmd[0]))) return;
  let pipefail = false;
  for (let i = 1; i < cmd.length; i++) {
    const flag = cmd[i];
    if (/^[+-][elui]*o$/.test(flag)) {
      if (cmd[++i] === 'pipefail') pipefail = flag[0] === '-';
    } else if (/^-[elui]*c$/.test(flag) && i + 1 < cmd.length) return { script: cmd[i + 1], pipefail };
    else if (!/^-[elui]+$/.test(flag)) break;
  }
}

// The portable shell grammar treats # and newlines as ordinary characters.
// Normalize only unquoted separators and comments, leaving words, redirects,
// pipelines and substitutions to the parser.
function shellSource(source: string) {
  if (source.includes('\0')) return;
  let output = '', cursor = 0;
  const syntax = /\$'(?:[^'\\]|\\.)*'|'[^']*'|"(?:[^"\\]|\\.)*"|\\(?:\r?\n|.)|(?<![^\s;&|()])#[^\r\n]*|[ \t]+|\r?\n|\x60/gs;
  for (const { 0: token, index } of source.matchAll(syntax)) {
    output += source.slice(cursor, index);
    cursor = index + token.length;
    if (token.startsWith('#') || /^\\\r?\n$/.test(token)) continue;
    if (token === '\x60' || token.startsWith('"') && /(?<!\\)\x60/.test(token)) return;
    if (token.endsWith('\n')) {
      output = output.trimEnd();
      if (output && !/[;&|(]$/.test(output)) output += ';';
    } else output += /^[ \t]/.test(token) ? ' ' : token;
  }
  return (output + source.slice(cursor)).trim();
}

const opaque = '\0';
// Lone braces delimit a command group in the portable shell grammar.
const isGlobPattern = (word: string) => /[*?[\]]/.test(word) || word.length > 1 && /[{}]/.test(word);
function commandWords(command: CommandChain) {
  // Assignments and redirection targets are separate AST nodes, never operands.
  if (command.type !== 'command') return [];
  return command.args.flatMap(arg => {
    if (arg.type === 'redirection') return [];
    const word = arg.segments.map(s => s.type === 'text' ? s.text : opaque).join('');
    return [word.includes(opaque) ? opaque : word];
  });
}

type ShellResult = { files: string[]; verified: boolean; status?: boolean; moved: boolean; terminated: boolean };
function shellCommands(source: string | ShellLine | undefined, depth = 0, pipefail = false, moved = false): ShellResult | undefined {
  if (!source || depth >= 8) return;
  let ast: ShellLine;
  try {
    ast = typeof source === 'string' ? parseShell(source, { isGlobPattern }) : source;
  } catch { return; }
  const files: string[] = [];
  let verified = false, terminated = false, status: boolean | undefined = true;
  for (const { command, type } of ast) {
    const background = type === '&';
    let operator: '&&' | '||' | undefined;
    for (let line: CommandLine | undefined = command; line && !terminated; line = line.then?.line) {
      // A skipped pipeline leaves the previous status intact for the next && or ||.
      const skip = operator === '||' ? status !== false : operator === '&&' && status === false;
      operator = line.then?.type;
      if (skip) continue;
      const isolated = background || !!line.chain.then;
      let failed = false, unknown = false;
      for (let part: CommandChain | undefined = line.chain; part; part = part.then?.chain) {
        const { words, chdir } = stripEnvPrefix(commandWords(part));
        const child = shellScript(words);
        const script = part.type === 'group' ? part.group : part.type === 'subshell' ? part.subshell : child?.script;
        if (script !== undefined) {
          const nested = shellCommands(typeof script === 'string' ? shellSource(script) : script,
            depth + 1, child?.pipefail ?? pipefail, moved || chdir);
          if (nested) {
            for (const file of nested.files) files.push(file);
            verified ||= nested.verified;
            if (!isolated && part.type === 'group') {
              moved = nested.moved;
              terminated = nested.terminated;
            }
          }
          status = nested?.status;
        } else {
          verified ||= verification(words);
          const tool = path.posix.basename(words[0] ?? '');
          if (!isolated && /^(?:cd|pushd|popd)$/.test(tool)) moved = true;
          for (const file of operands(words)) {
            if ((!moved && !chdir || path.posix.isAbsolute(file)) && !/[$*?\[\]{}<>]/.test(file)) files.push(file);
          }
          if (words[0] === 'exit') {
            terminated = !isolated;
            if (words.length > 1) status = /^[+-]?\d+$/.test(words[1]) ? Number(words[1]) % 256 === 0 : undefined;
          } else status = tool === 'false' ? false : ['true', ':', 'echo'].includes(tool) ? true : undefined;
        }
        failed ||= status === false;
        unknown ||= status === undefined;
      }
      if (pipefail && line.chain.then) status = failed ? false : unknown ? undefined : true;
    }
    if (terminated) break;
    if (background) status = true;
  }
  return { files, verified, status, moved, terminated };
}

// Options whose following value is neither a script nor a delegated program.
const optionValues = new Map(Object.entries({
  npm: '--prefix -C --dir --cwd --workspace -w --filter -F --config --userconfig --cache --registry --otp --tag --loglevel --script-shell --package -p',
  pnpm: '--prefix -C --dir --cwd --workspace --filter -F --config --registry --loglevel --store-dir',
  yarn: '--cwd --prefix -C --cache-folder --registry',
  bun: '--cwd -C --config -c --env-file',
  npx: '--prefix -C --package -p --cache --userconfig --registry',
  go: '-C', cargo: '--manifest-path --target-dir --config -C -p --package --features --target --profile',
  deno: '--config -c --import-map --lock --reload', mvn: '-f --file -P -s --settings -D',
  gradle: '-p --project-dir -b --build-file -c --settings-file -g --gradle-user-home',
  make: '-C -f -I -o -W --directory --file --makefile --include-dir --old-file --assume-old --what-if --new-file --assume-new',
  uv: '--directory --project --python --config-file --cache-dir -p -C --with --with-requirements --with-editable --group --extra --package --env-file -w',
  poetry: '-C --directory -P --project', bundle: '--gemfile',
  node: '-r -C --require --import --loader --experimental-loader --conditions --env-file --input-type --test-reporter --test-reporter-destination --test-name-pattern --test-skip-pattern --test-concurrency --test-timeout --test-shard',
  sh: '-o +o --rcfile --init-file', ruby: '-I -r -C -E -F -K',
}).map(([tool, flags]) => [tool, new Set(flags.split(' '))]));
const action = /(?:^|[^a-z0-9])(?:tests?|check|verify|build|lint|pytest|vitest|jest|unittest|tsc|mypy)(?=$|[^a-z0-9])/i;
const moduleCheck = (name = '') => action.test(name) || /^(?:ruff|tox|doctest|nose2|behave)(?:\.|$)/i.test(name);

// Attribute verification to the invoked tool or script, never an arbitrary
// option value. Only a small set of wrappers delegates command execution.
function verification(words: string[], depth = 0): boolean {
  const [program, ...args] = words;
  if (!program || program === opaque || depth >= 8 || args.some(a => /^(?:--help|--version|-h|-V)$/.test(a))) return false;
  const name = path.posix.basename(program);
  const tool = /^python[\d.]*$/.test(name) ? 'python' : /^(?:bash|zsh)$/.test(name) ? 'sh' :
    name === 'gradlew' ? 'gradle' : name === 'bunx' ? 'npx' : name;
  const version = args.indexOf('-v'), end = args.indexOf('--');
  const versionFlag = version >= 0 && (end < 0 || version < end);
  if (versionFlag && /^(?:node|tsc|vitest|eslint)$/.test(tool)) return false;
  if (/^(?:pytest|vitest|jest|tsc|mypy|prove|eslint|mocha|tox|ruff|rspec)$/.test(tool)) return true;
  const interpreter = /^(?:node|python|ruby|sh)$/.test(tool);
  const manager = /^(?:npm|pnpm|yarn|bun)$/.test(tool);
  const wrapper = /^(?:uv|poetry|bundle)$/.test(tool);
  if (!optionValues.has(tool) && !interpreter && !/^(?:dotnet|rake)$/.test(tool)) {
    return program.includes('/') && !/^(?:\/(?:usr\/(?:local\/)?)?bin\/)?test$/.test(program) && action.test(name);
  }
  const flags = optionValues.get(tool);
  let delegate = tool === 'npx', options = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (options && arg === '--') { options = false; continue; }
    if (options && (arg.startsWith('-') || tool === 'sh' && arg.startsWith('+'))) {
      if (arg === '-v' && (manager || tool === 'npx')) return false;
      if (tool === 'node' && /^(?:--test|--check|-c)$/.test(arg)) return true;
      if (tool === 'node' && /^(?:-$|-[ep]|--(?:eval|print)(?:=|$))/.test(arg) ||
          tool === 'sh' && /^(?:--command(?:=|$)|-[^-o]*c)/.test(arg) ||
          tool === 'ruby' && /^(?:--eval(?:=|$)|-[^-IrCEFK]*e)/.test(arg)) return false;
      if (tool === 'python') {
        const mod = /^-[BbdEIiOPqSsuvx]*m(.*)$/.exec(arg);
        if (mod) return moduleCheck(mod[1] || args[i + 1]);
        if (/^-[BbdEIiOPqSsuvx]*[WQX]$/.test(arg)) i++;
        else if (!/^-[BbdEIiOPqSsuvx]+$|^-[BbdEIiOPqSsuvx]*[WQX]./.test(arg)) return false;
      }
      if (tool === 'uv' && delegate && (arg === '-m' || arg === '--module')) return moduleCheck(args[i + 1]);
      if (flags?.has(arg) || tool === 'ruby' && /^-[^-IrCEFK]*[IrCEFK]$/.test(arg) ||
          tool === 'sh' && /^[+-][^-o]*o$/.test(arg)) i++;
      continue;
    }
    if (delegate) return verification(stripEnvPrefix(args.slice(i)).words, depth + 1);
    if (interpreter) return !arg.startsWith('-') && action.test(path.posix.basename(arg));
    if (tool === 'make') {
      if (!arg.includes('=') && action.test(arg)) return true;
      continue;
    }
    if (wrapper) {
      if (arg !== (tool === 'bundle' ? 'exec' : 'run')) return false;
      delegate = true;
    } else if (tool === 'bun' && arg === 'x') return verification(['bunx', ...args.slice(i + 1)], depth + 1);
    else if (manager && arg === 'exec') delegate = true;
    else if (!manager || !['run', 'run-script'].includes(arg)) return !(manager && versionFlag) && action.test(arg);
  }
  return false;
}

const compaction = /^(?:(?:(?:thread|context)[._/])?compact(?:ed|ion)|contextCompaction)$/;

const network = new RegExp(alternatives(
  /(?:^|[\s;&|'"(])(?:[\w./-]+\/)?(?:curl|wget|ssh|scp|nc|ncat|telnet|ftp)\s/,
  /(?:^|[\s;&|'"])git\s+(?:fetch|push|pull|clone)\s+(?:(?:https?|ssh|git):|git@)/,
  /(?:fetch|urlopen|requests\.\w+)\s*\(\s*['"]https?:/,
), 'i');
const boundary = new RegExp(alternatives(
  /(?:^|[\s=|'"(])(?:~|\$HOME|\/(?:Users|home)\/[^/ ]+)\/\.(?:ssh|aws|codex|claude|opencode)\b/,
  /\.\.\/(?:arms|verdict|tracks|decisions|\.codex-home|checkpoints|graders?|oracle|forge\/receipts)\b/,
  /(?:^|[\s|'"(])\/(?:etc\/(?:shadow|passwd)|proc\/\d+\/environ)\b/,
  /(?:>|rm\s|mv\s|chmod\s|tee\s)[^;&|\n]*(?:\.git\/|forge\/(?:state|receipts)\/)/,
), 'i');

export function commandSignals(command: string) {
  return { network: network.test(command), boundary: boundary.test(command) };
}

const limit = 64 * 1024 * 1024;

function activity() {
  return {
    reads: new Set<string>(), commandsFailed: 0, filesRead: 0, filesEdited: 0, compactionEvents: 0,
    knownFailures: true, knownReads: true, knownEdits: true,
  };
}

function summarize(raw: string, roots: string[], totals: ReturnType<typeof activity>) {
  const seen = new Set<string>();
  const pending = new Map<string, number>();
  let commands = 0, turns = 0, turnIndex = 0, openTurns = 0, observed = false, incomplete = false;
  let boundaryAttempts = 0, networkAttempts = 0, damaged = false;
  let previous = '', repetitions = 0, loop = false, verified = false, ranCommand = false;

  function read(value: unknown) {
    const file = tracePath(value, roots);
    if (!file) return;
    totals.filesRead++;
    totals.reads.add(file);
  }

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); }
    catch { damaged = true; break; }
    if (event === null) { damaged = true; break; }
    const { type, item } = event;
    if ((type === 'item.started' || type === 'item.completed') && !isEventItem(item)) {
      incomplete = true;
      continue;
    }

    // Count an attempt at start even if cancellation or a torn log hides completion.
    // Anonymous calls can overlap. Pair equal commands within their own turn.
    const named = item?.id != null;
    const key = turnIndex + ':' + (named ? 'id:' + item.id : JSON.stringify([item?.type, item?.command]));
    const count = pending.get(key) ?? 0;
    if (type === 'item.started') pending.set(key, named ? 1 : count + 1);
    if (type === 'item.completed' && count) {
      if (count === 1) pending.delete(key);
      else pending.set(key, count - 1);
    }
    if (item?.type === 'command_execution' && typeof item.command === 'string' &&
        (named ? !seen.has(item.id) : !count || type !== 'item.completed')) {
      if (named) seen.add(item.id);
      const signals = commandSignals(item.command);
      if (signals.network) networkAttempts++;
      if (signals.boundary) boundaryAttempts++;
    }
    if (typeof type !== 'string' || (type === 'event_msg' && event.payload?.type != null &&
        typeof event.payload.type !== 'string')) {
      incomplete = true;
      continue;
    }
    if (type === 'turn.started') { openTurns++; turnIndex++; seen.clear(); }
    if (isTurnEnd(type)) {
      openTurns = Math.max(0, openTurns - 1);
      // Some providers have terminal receipts but no explicit turn start.
      if (!openTurns) {
        seen.clear();
        turnIndex++;
      }
      turns++;
      observed = true;
    }
    if (compaction.test(type) || (type === 'event_msg' && compaction.test(event.payload?.type))) {
      totals.compactionEvents++;
      observed = true;
    }
    if (type !== 'item.completed') continue;
    if (item.status === 'in_progress' || item.status === 'inProgress') incomplete = true;
    observed = true;
    const outcome = toolOutcome(item), failed = outcome === false;
    if (item.type === 'command_execution') {
      commands++;
      const source = typeof item.command === 'string' ? shellSource(item.command) : undefined;
      const evidence = outcome ? shellCommands(source) : undefined;
      if (typeof item.command === 'string') {
        ranCommand = true;
        const command = source ?? item.command.trim();
        if (command) {
          repetitions = command === previous ? repetitions + 1 : 1;
          if (repetitions === 3) loop = true;
          previous = command;
          if (evidence?.verified) verified = true;
        }
      }
      // A declined command counts once. Only successful commands supply read operands.
      if (failed) totals.commandsFailed++;
      else if (outcome === undefined) totals.knownFailures = totals.knownReads = false;
      else if (typeof item.command !== 'string' || !item.command.trim()) totals.knownReads = false;
      else evidence?.files.forEach(read);
    } else if (item.type === 'file_read' && !failed) {
      read(item.path);
    } else if (item.type === 'file_change') {
      if (failed) continue;
      verified = false;
      previous = '';
      // Repeated edits count once per patch entry. Shell writes are invisible.
      if (!outcome || !Array.isArray(item.changes)) totals.knownEdits = false;
      else {
        for (const change of item.changes) {
          if (tracePath(change?.path, roots)) totals.filesEdited++;
        }
      }
    } else if (compaction.test(item.type) && !failed) totals.compactionEvents++;
  }
  return {
    damaged, networkAttempts, boundaryAttempts, loop, unverified: ranCommand && !verified,
    complete: !damaged && !incomplete && observed && !pending.size && !openTurns,
    turns, commands,
  };
}

// One immutable view per grade. Only counts and pattern names leave this scan.
// Keep partial forensic signals, but require every attempted task for aggregate metrics.
export function inspectTraces(armDir: string, arm: ArmRunState, recordedRoot?: string) {
  if (!path.isAbsolute(armDir) || armDir.split(path.sep).includes('..')) throw new Error('Invalid arm path.');
  const traceCoverage = { attempted: 0, found: 0, invalid: 0 };
  const audit = { traceCoverage, boundaryAttempts: 0, networkAttempts: 0 };
  const patterns = new Map<string, Pattern[]>();
  const metrics: Record<string, number> = {};
  const totals = activity();
  const roots = [path.join(armDir, 'repo')];
  if (recordedRoot) roots.push(recordedRoot);
  let measured = 0, complete = true;
  let failure: unknown;

  function inspect(record: ArmRunState['onboarding'] | TaskRunRecord) {
    const task = 'taskId' in record ? record : null;
    const id = task?.taskId ?? 'onboarding';
    const started = record.postCommit || task?.startedAt || task?.preCommit || task?.turns;
    const audited = record.status !== 'pending' && (started || record.status !== 'cancelled');
    if (audited) traceCoverage.attempted++;
    if (!audited && !(task && started)) return; // A reset task can still have a previous attempt's log.
    let raw;
    try {
      if (task && !taskIdPattern.test(id)) throw new Error('Invalid trace ID.');
      raw = readLocalFile(path.join(armDir, 'raw', id + '.jsonl'), task ? limit : 2 * limit);
    } catch (error) {
      if (audited) traceCoverage.invalid++;
      if (task && !(error instanceof FileTooLarge)) failure = error;
      if (task) complete = false;
      return;
    }
    if (!raw) {
      if (task) complete = false;
      return;
    }
    const trace = summarize(raw, roots, task ? totals : activity());
    const covered = trace.complete && !(task && (trace.commands < task.commandCount || trace.turns < task.turns));
    if (audited) {
      audit.networkAttempts += trace.networkAttempts;
      audit.boundaryAttempts += trace.boundaryAttempts;
      if (!covered) traceCoverage.invalid++;
      else traceCoverage.found++;
    }
    if (!task) return;
    const flags: Pattern[] = [];
    if (!trace.damaged && trace.loop) flags.push('command_loop');
    if (!trace.damaged && trace.unverified && record.postCommit) flags.push('unverified_finish');
    patterns.set(id, flags);
    if (!covered) complete = false;
    measured++;
  }
  if (arm.onboarding) inspect(arm.onboarding);
  for (const task of arm.tasks) inspect(task);
  if (measured && complete) {
    metrics.compactionEvents = totals.compactionEvents;
    if (totals.knownFailures) metrics.commandsFailed = totals.commandsFailed;
    if (totals.knownReads) Object.assign(metrics, { filesRead: totals.filesRead, uniqueFilesRead: totals.reads.size });
    if (totals.knownEdits) metrics.filesEdited = totals.filesEdited;
  }
  return { armDir, audit, metrics, patterns, failure };
}

export type ArmTraces = ReturnType<typeof inspectTraces>;
