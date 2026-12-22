import { auditEn } from './report-en.js';
import { interpolate } from '../core/locales.js';
import { maskSource } from '../core/code-lexer.js';
import { alternatives, gitDiffPattern, isGitOid, protectedDigest, testFile, sha256Pattern } from '../core/patterns.js';
import type { ArmTraces } from './task-traces.js';
import { git, historyReader, historyPatch } from '../core/git.js';
import { observeProtectedPaths, type ProtectedBaseline } from '../core/protected-paths.js';
import type { ArmRunState, ArmVerdict, FairnessCheck } from '../core/types.js';
import type { Forensics } from '../core/provenance-model.js';

export { testFile };
type TestHistory = Pick<Forensics, 'baselineTestsDeleted' | 'weakening'>;
const weakening = new RegExp(alternatives(
  /\b(?:test|it|describe|suite|specify|context)(?:\s*\.\s*(?:concurrent|sequential|serial|parallel))*\s*\.\s*((?:skip|todo)(?:If|Unless)?|only)\s*(?:\.\s*each\s*)?\(/,
  /@(?:unittest\.)?skip(?:If|Unless)?\b/,
  /@pytest\.mark\.skip(?:if)?\b/,
));
function inspectPatch(diff: string, taskId: string, result: TestHistory, baseline: Map<string, string>,
  read: ReturnType<typeof historyReader>, base: string, head: string) {
  if (!diff) return;
  // Git quotes patch headers, but its NUL-delimited raw records carry the exact paths.
  const boundary = diff.indexOf('\0\0');
  if (boundary < 0) throw new Error('Incomplete Git diff.');
  const entries = diff.slice(0, boundary).split('\0');
  const sections = diff.slice(boundary + 2).split(gitDiffPattern).slice(1);
  const renames = new Map<string, string>();
  let next = 0;
  for (let i = 0; i < entries.length;) {
    const [, , , blob, status] = entries[i++].split(' ');
    const before = entries[i++];
    const after = status.startsWith('R') || status.startsWith('C') ? entries[i++] : before;
    // A file type change emits a deletion and an addition for one raw entry.
    if (status === 'T') next++;
    const section = sections[next++];
    const original = baseline.get(before);
    if (original && (status === 'D' || status === 'T' || status.startsWith('R'))) {
      baseline.delete(before);
      if (status.startsWith('R') && testFile(after)) renames.set(after, original);
      else result.baselineTestsDeleted.push(original);
    }
    if (status === 'D' || !testFile(after)) continue;
    // Only inspect added lines, but lex the whole post-image when a marker
    // appears. A multiline literal or comment may start outside this hunk.
    let row = 0, code: string[] | undefined;
    for (const line of historyPatch(read, base, head, section, before, after).split('\n')) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
      if (hunk) { row = Number(hunk[1]); continue; }
      if (!row || (line[0] !== '+' && line[0] !== ' ')) continue;
      const index = row++ - 1;
      if (line[0] !== '+' || !/\b(?:skip|todo|only)/.test(line)) continue;
      if (!isGitOid(blob)) throw new Error('Invalid test blob.');
      code ??= maskSource(after, read(['cat-file', 'blob', blob])).split('\n');
      const match = weakening.exec(code[index]);
      if (match) result.weakening.push({ taskId, path: after, marker: match[1] ? '.' + match[1] : match[0] });
    }
  }
  for (const [file, original] of renames) baseline.set(file, original);
  if (next !== sections.length) throw new Error('Git diff and paths disagree.');
}
export function testHistory(repo: string, seed: string, records: { taskId: string; postCommit: string | null }[]): TestHistory {
  const result: TestHistory = { baselineTestsDeleted: [], weakening: [] };
  const read = historyReader(repo);
  const names = read(['ls-tree', '-rz', '--name-only', seed]).split('\0').filter(testFile);
  const baseline = new Map(names.map(file => [file, file]));
  let previous = seed;
  for (const { taskId, postCommit } of records) {
    if (!postCommit || postCommit === previous || !isGitOid(postCommit)) continue;
    const diff = read(['diff', '--no-ext-diff', '--no-textconv', '--no-color',
      '--find-renames', '--full-index', '--no-abbrev', '--raw', '-z', '--patch', '--unified=0', previous, postCommit, '--']);
    inspectPatch(diff, taskId, result, baseline, read, previous, postCommit);
    previous = postCommit;
  }
  result.baselineTestsDeleted = [...new Set(result.baselineTestsDeleted)].sort();
  return result;
}

export function forensicAudit(arm: ArmRunState, traces: ArmTraces, expected: ProtectedBaseline | null,
  patterns: string[], checkout?: string): Forensics {
  const result: Forensics = {
    ...traces.audit, traceCoverage: { ...traces.audit.traceCoverage },
    baselineTestsDeleted: [], weakening: [], protectedFiles: [],
  };
  const records = [{ taskId: 'onboarding', ...arm.onboarding }, ...arm.tasks];
  try {
    const tip = arm.onboarding.postCommit;
    const seed = arm.seedCommit ?? (tip && git(arm.repoDir, ['rev-list', '--first-parent', '--max-parents=0', tip]));
    if (seed && isGitOid(seed)) Object.assign(result, testHistory(arm.repoDir, seed, records));
  } catch { result.traceCoverage.invalid++; }
  if (expected) {
    let actual: ProtectedBaseline = {};
    try { actual = arm.protectedObserved ?? observeProtectedPaths(arm.protectedViolations?.length ? arm.repoDir : checkout ?? arm.repoDir, patterns); }
    catch { result.traceCoverage.invalid++; }
    result.protectedFiles = [...new Set([...Object.keys(expected), ...Object.keys(actual), ...arm.protectedViolations ?? []])]
      .sort().map(file => ({ path: file, expected: expected[file] ?? null, actual: actual[file] ?? null,
        matched: !!expected[file] && expected[file] === actual[file] && !arm.protectedViolations?.includes(file) }));
  }
  return result;
}

type ReceiptArm = Pick<ArmRunState, 'armId' | 'onboarding'> & Partial<Pick<ArmRunState, 'tasks'>>;
export function toolReceipts(arms: ReceiptArm[], pins?: Record<string, string>) {
  const issues: string[] = [];
  let count = 0;
  for (const arm of arms) {
    const id = arm.armId;
    const pin = pins?.[id];
    const workflow = 'workflow/' + id;
    const mismatch = (target: string) => issues.push(interpolate(auditEn.mismatch, { arm: id, target }));
    for (const step of [arm.onboarding, ...arm.tasks ?? []]) {
      for (const records of [step.binIntegrityBefore, step.binIntegrityAfter]) {
        if (!Array.isArray(records)) {
          issues.push(interpolate(auditEn.invalid, { arm: id }));
          continue;
        }
        // A failed or cancelled stage can stop before a receipt is written.
        if (step.status === 'passed' || step.postCommit) {
          if (!records.some(r => typeof r?.target === 'string' && r.target.endsWith('/forge-cli.mjs'))) mismatch('Forge');
          if (pin && !records.some(r => r?.target === workflow)) mismatch(workflow);
        }
        for (const record of records) {
          if (typeof record?.target !== 'string' || typeof record.expectedSha256 !== 'string' ||
              typeof record.actualSha256 !== 'string') {
            issues.push(interpolate(auditEn.invalid, { arm: id }));
            continue;
          }
          count++;
          const { expectedSha256, actualSha256, target } = record;
          if (record.matched !== true || !sha256Pattern.test(expectedSha256) || actualSha256 !== expectedSha256 ||
              (target === workflow && expectedSha256 !== pin)) mismatch(target);
        }
      }
    }
  }
  return { count, issues };
}

export function forensicCheck(arms: Pick<ArmVerdict, 'armId' | 'forensics'>[]): FairnessCheck {
  const issues: string[] = [];
  const notes: string[] = [];
  let violated = false;
  for (const arm of arms) {
    const r = arm.forensics;
    if (!r) continue;
    const paths = r.protectedFiles.filter(f => f.matched !== true || !f.expected ||
      !protectedDigest.test(f.expected) || f.actual !== f.expected).map(f => f.path);
    if (paths.length) {
      violated = true;
      issues.push(arm.armId + ': Protected files changed: ' + paths.join(', '));
    }
    const { invalid, found, attempted } = r.traceCoverage;
    const counts = [r.baselineTestsDeleted.length, r.weakening.length, r.boundaryAttempts, r.networkAttempts];
    if (counts.some(Boolean) || invalid || found !== attempted) issues.push(arm.armId + ' · ' + counts.join(' / '));
    notes.push(arm.armId + ' · JSONL ' + found + '/' + attempted +
      ' · SHA-256 ' + (r.protectedFiles.length - paths.length) + '/' + r.protectedFiles.length);
  }
  return { id: 8, name: auditEn.forensic, status: violated ? 'FAIL' : issues.length ? 'WARN' : 'PASS', issues, notes };
}
