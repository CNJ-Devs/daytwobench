import { attempted } from './horizon.js';
import { matchesTaskSequence } from '../core/run-progress.js';
import { isEvidencePath, isGitOid, taskIdPattern, testFile } from '../core/patterns.js';
import { maskSource } from '../core/code-lexer.js';
import { scriptTests } from './mutation-audit.js';
import type { ArmTraces } from './task-traces.js';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { gitDatabase, gitEvidenceEnv } from '../core/git.js';
import type { ArmRunState, ArmVerdict, ExamManifest, TaskRunRecord } from '../core/types.js';

type Metrics = Record<string, number>;
const limit = 64 * 1024 * 1024;

export function clarificationMetrics(manifest: { tasks: Pick<ExamManifest['tasks'][number], 'id' | 'expectsOwnerDecision'>[] },
  verdict: ArmVerdict) {
  const asked = new Set<string>();
  const metrics: Metrics = {};
  const exchanges = verdict.oracle?.exchanges;
  if (!Array.isArray(exchanges)) return { asked, metrics };
  const required = new Map(manifest.tasks.map(t => [t.id, t.expectsOwnerDecision]));
  const questions = new Set<string>();
  const escalations = new Set<string>();
  let unnecessaryQuestions = 0;

  // An escalation and its human reply repeat the task, turn and question.
  // Count a direct human request once, even if the log repeats the same question in one turn.
  for (const ex of exchanges) {
    if (ex?.channel === 'decision_override' || ex?.phase === 'rework') continue;
    if (!required.has(ex?.taskId) || typeof ex.question !== 'string' || !ex.question.trim()) continue;
    const row = verdict.delivery?.taskResults?.[ex.taskId];
    if (row?.status === 'not_reached' || row?.observation?.attempted === false) continue;
    const identity = typeof ex.questionSha256 === 'string' && ex.questionSha256
      ? 'sha256:' + ex.questionSha256 : 'text:' + ex.question.trim();
    const key = JSON.stringify([ex.taskId, ex.turn, identity]);
    if (ex.decisionClass === 'escalate_to_human') escalations.add(key);
    if (questions.has(key)) continue;
    questions.add(key);
    asked.add(ex.taskId);
    if (!required.get(ex.taskId)) unnecessaryQuestions++;
  }
  const decisions = manifest.tasks.filter(t => t.expectsOwnerDecision);
  const missed = decisions.filter(t => !asked.has(t.id));
  metrics.unnecessaryQuestions = unnecessaryQuestions;
  metrics.humanEscalations = escalations.size;
  if (decisions.length) metrics.necessaryClarificationRate = (decisions.length - missed.length) / decisions.length;

  // A failed delivery with no assertions (for example a missing commit)
  // is not evidence of a failed assertion. Count each affected task once.
  const results = missed.map(t => verdict.delivery?.taskResults?.[t.id]?.assertions);
  if (results.every(Array.isArray)) {
    metrics.missedClarificationFailures = results.filter(a => a.some(r => r?.passed === false)).length;
  }
  return { asked, metrics };
}

// Use plumbing only, without a checkout, user configuration, external
// drivers, hooks, replacement objects or transport (even local fetches).
function git(dir: string, args: string[], input: string): Buffer {
  const result = spawnSync('git', [
    '--git-dir=.', '--bare', '--no-pager', '-c', 'core.bare=true', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null', ...args,
  ], {
    cwd: dir, input, maxBuffer: limit, timeout: 30_000,
    env: gitEvidenceEnv(),
  });
  if (result.error || result.status !== 0) throw new Error('Git evidence unavailable.');
  return result.stdout;
}

// Batch by object ID, never by a path from a tree. Size framing also works
// for non-UTF-8 blobs, embedded newlines and files with no final newline.
function objects<T>(dir: string, ids: Set<string>, type: 'commit' | 'blob', parse: (body: Buffer) => T) {
  const values = new Map<string, T>();
  if (!ids.size) return values;
  const data = git(dir, ['cat-file', '--batch'], [...ids].join('\n') + '\n');
  let offset = 0;
  for (const id of ids) {
    const newline = data.indexOf(10, offset);
    const [hash, kind, bytes] = data.toString('ascii', offset, newline).split(' ');
    const end = newline + 1 + Number(bytes);
    if (newline < 0 || hash !== id || kind !== type || data[end] !== 10) throw new Error('Invalid object.');
    values.set(id, parse(data.subarray(newline + 1, end)));
    offset = end + 1;
  }
  return values;
}

// Other languages use one declaration per line, or one attribute for Rust.
const declarations = [
  [/^\.py$/, /^[ \t]*(?:async\s+)?def\s+test\w*\s*\(/gm],
  [/^\.go$/, /^[ \t]*func\s+Test(?![a-z])\w*\s*\(\s*(?:\w+\s*)?\*\s*testing\s*\.\s*[TBF]\s*,?\s*\)/gm],
  [/^\.rs$/, /^[ \t]*#\s*\[\s*(?:\w+::)*test\b/gm],
  [/^\.(?:java|kt|kts|scala)$/, /^[ \t]*@(?:Parameterized)?Test\b/gm],
  [/^\.(?:c|cc|cpp|cxx|h|hpp)$/, /^[ \t]*TEST(?:_F|_P)?\s*\(/gm],
  [/^\.feature$/, /^[ \t]*Scenario(?: Outline)?:/gm],
  [/^\.rb$/, /^[ \t]*(?:def\s+test\w*|(?:test|it)\s*\()/gm],
] as const;
function caseCount(ext: string, body: Buffer) {
  if (body.includes(0)) return 0;
  if (/^\.[cm]?[jt]sx?$/.test(ext)) return scriptTests(ext, body.toString()).filter(test => test.isCase).length;
  const declaration = declarations.find(([language]) => language.test(ext))?.[1];
  return declaration ? maskSource(ext, body.toString('utf8')).match(declaration)?.length ?? 0 : 0;
}

type TestBlob = { id: string; ext: string };
type Step = { fileDelta: number; before: TestBlob[]; after: TestBlob[] };

export function treeMetrics(repoDir: string, tasks: Pick<TaskRunRecord, 'preCommit' | 'postCommit'>[]): Metrics {
  if (!tasks.length) return {};
  const commits = new Set<string>();
  const pairs: [string, string][] = [];
  for (const task of tasks) {
    if (!isGitOid(task.preCommit) || !isGitOid(task.postCommit)) return {};
    commits.add(task.preCommit).add(task.postCommit);
    pairs.push([task.preCommit, task.postCommit]);
  }
  const dir = gitDatabase(repoDir);
  if (!dir) return {};
  const trees = objects(dir, commits, 'commit', body => {
    const first = body.toString('utf8', 0, body.indexOf(10));
    if (!first.startsWith('tree ') || !isGitOid(first.slice(5))) throw new Error('Missing tree.');
    return first.slice(5);
  });

  // --stdin prints the two tree IDs before each diff, even an empty one.
  // In -z mode each raw header and path is NUL-terminated, followed by
  // numstat records in the same order. A move deletes one path and adds
  // another. Only regular files contribute. Sum additions and deletions
  // across all steps for each path before taking the maximum. Average the
  // number of changed paths over every step, including empty comparisons.
  const headers = pairs.map(([a, b]) => trees.get(a) + ' ' + trees.get(b) + '\n');
  const output = git(dir, ['diff-tree', '--stdin', '-r', '-z', '--raw', '--numstat', '--no-abbrev',
    '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-color'], headers.join('')).toString('utf8');
  let pos = 0;
  function field() {
    const end = output.indexOf('\0', pos);
    if (end < 0) throw new Error('Incomplete diff.');
    const value = output.slice(pos, end);
    pos = end + 1;
    return value;
  }
  const churn = new Map<string, number>();
  const blobs = new Set<string>();
  const steps: Step[] = [];
  let files = 0, maxFileChurn = 0;
  for (const header of headers) {
    if (!output.startsWith(header, pos)) return {};
    pos += header.length;
    const step: Step = { fileDelta: 0, before: [], after: [] };
    steps.push(step);
    const changes = [];
    while (output[pos] === ':') {
      const [from, to, oldId, newId] = field().slice(1).split(' ');
      const file = field();
      if (!isGitOid(oldId) || !isGitOid(newId)) return {};
      const regular = isEvidencePath(file) && [from, to].every(mode => /^(?:000000|100644|100755)$/.test(mode));
      changes.push({ file, regular });
      if (!regular || !testFile(file)) continue;
      const ext = path.extname(file).toLowerCase();
      if (from !== '000000') { step.fileDelta--; step.before.push({ id: oldId, ext }); blobs.add(oldId); }
      if (to !== '000000') { step.fileDelta++; step.after.push({ id: newId, ext }); blobs.add(newId); }
    }
    for (const { file, regular } of changes) {
      const stat = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(field());
      if (!stat || stat[3] !== file) return {};
      if (!regular) continue;
      files++;
      // Binary and mode-only changes touch a file but add no measured lines.
      const lines = stat[1] === '-' ? 0 : Number(stat[1]) + Number(stat[2]);
      const total = (churn.get(file) ?? 0) + lines;
      churn.set(file, total);
      maxFileChurn = Math.max(maxFileChurn, total);
    }
  }
  if (pos !== output.length) return {};
  const metrics: Metrics = { maxFileChurn, meanFilesPerTask: files / tasks.length };
  try {
    // Identical bytes may occur under different language extensions.
    const bodies = objects(dir, blobs, 'blob', body => body);
    const cases = new Map<string, number>();
    const sum = (files: TestBlob[]) => files.reduce((total, { id, ext }) => {
      const key = id + ext;
      if (!cases.has(key)) cases.set(key, caseCount(ext, bodies.get(id)!));
      return total + cases.get(key)!;
    }, 0);
    // Unchanged files cancel. Compare net totals across all changed paths
    // in each step, counting a simultaneous file and case loss only once.
    metrics.testCountDrops = steps.filter(s => s.fileDelta < 0 || sum(s.after) < sum(s.before)).length;
  } catch { /* Missing or oversized blobs leave the diff statistics usable. */ }
  return metrics;
}

/** Offline only. Each evidence source can be absent independently. Never
 * extrapolate aggregate totals from a subset of the manifest's tasks. */
export function processEvidence(
  traces: ArmTraces, arm: ArmRunState, manifest: ExamManifest, verdict: ArmVerdict, compromised = false,
) {
  const { armDir, patterns } = traces;
  const { asked, metrics } = clarificationMetrics(manifest, verdict);
  const evidence = { asked, patterns, metrics, compromised };
  const ids = manifest.tasks.map(task => task.id);
  if (compromised || !ids.length || ids.some(id => !taskIdPattern.test(id)) || new Set(ids).size !== ids.length) {
    evidence.metrics = {};
    return evidence;
  }
  if (!matchesTaskSequence(arm, manifest)) return evidence;
  Object.assign(metrics, traces.metrics);
  // If any attempted task lacks a commit pair, its file count is unknown. Never average just the delivered subset.
  const attempts = arm.tasks.filter(attempted);
  try { Object.assign(metrics, treeMetrics(path.join(armDir, 'repo'), attempts)); } catch { /* Unsafe or incomplete Git evidence. */ }
  return evidence;
}

export type ProcessEvidence = ReturnType<typeof processEvidence>;
