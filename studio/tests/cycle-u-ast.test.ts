import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { commentLines, maskSource, sourceLiterals, sourceParts } from '../src/core/code-lexer.js';
import { commitAllChanges, initRepoFromSeed } from '../src/core/git.js';
import { testHistory } from '../src/grader/forensics.js';
import { matchesHandoff, runBlindHandoffQa } from '../src/grader/handoff-qa.js';
import { inspectMutation } from '../src/grader/mutation-audit.js';
import { treeMetrics } from '../src/grader/process-metrics.js';
import { runCleanupCheck } from '../tracks/mini-oracle-ts/graders/cleanup.mjs';
import { result, write } from './bench-fixture.js';

// Exercise real Git snapshots without starting the packaged Forge CLI.
vi.mock('../src/forge/forge-cli.mjs', () => ({}));
vi.mock('../src/forge/runtime.js', () => ({}));

function workspace() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-ast-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it('preserves JS and TSX offsets while masking regex, JSX and nested template text', () => {
  const js = 'const x = total / 2; if (x) /[/*]/.test(s); // real';
  const jsx = 'const view: JSX.Element = <b title="//">`literal`{/* note */ `outer ${`inner ${x / 2}`}`}</b>;';
  const source = js + '\r\n' + jsx;
  expect(maskSource('.js', js)).toMatch(/total \/ 2; if \(x\)\s+\.test\(s\)/);
  expect([...sourceLiterals('.tsx', source)]).toEqual(['/[/*]/', '"//"', '`literal`', '`outer ${', '`inner ${', '}`', '}`']);
  expect(sourceParts('.tsx', source).comments).toEqual(['// real', '/* note */']);
  expect(commentLines([js, jsx], '.tsx').map(s => s.trim())).toEqual(['// real', '/* note']);
  const masked = maskSource('.tsx', source);
  expect(masked.length).toBe(source.length);
  expect(masked.indexOf('x / 2')).toBe(source.indexOf('x / 2'));
  expect(masked).not.toMatch(/real|note|literal|inner|outer/);
});

it.each([
  ['calc.ts', 'const done = (test("case", () => check(1)));\nfunction value() { return 2; }'],
  ['calc.mjs', 'import * as t from "node:test"; t.it.only.each(rows)("case", () => check(1));\nconst value = 2;'],
  ['calc.cjs', 'const { test: run } = require("node:test"); run.skip("case", () => check(1));\nexports.value = 2;'],
  ['calc.js', 'if (import.meta.vitest) { const expected = 1; } else { const value = 2; }'],
  ['calc.rs', '#[cfg(test)] mod tests { fn check() { assert_eq!(f(), 1); } }\nfn value() -> i32 { 2 }'],
  ['calc.py', 'if __name__ == "__main__": assert f() == 1\ndef value(): return 2'],
])('protects only the inline test in %s', (file, source) => {
  const pack = (s: string) => new Map([[file, Buffer.from(s)]]);
  const mutate = (from: string) => inspectMutation(pack(source), pack(source.replace(from, '3')));
  expect(() => mutate('1')).toThrow(/inline test/);
  expect(mutate('2')).toBe(1);
});

it('counts assigned test calls once and ignores test-like text, definitions and unrelated members', () => {
  const repo = workspace(), file = 'sum.test.tsx';
  const preCommit = initRepoFromSeed(new Map([[file, Buffer.from('test("a", fn); it("b", fn);')]]), repo);
  write(path.join(repo, file), 'const done = test("a", fn); const other = (it("b", fn));');
  const postCommit = commitAllChanges(repo, 'Assign registrations');
  expect(treeMetrics(repo, [{ preCommit, postCommit }]).testCountDrops).toBe(0);
  write(path.join(repo, file), 'function test() {}\nconst el = <b>it.skip()</b>; // test.only()\n' +
    'pattern.test("it()");\nconst label = `case ${it.todo("remaining")}`;');
  const removed = commitAllChanges(repo, 'Remove one case');
  expect(treeMetrics(repo, [{ preCommit: postCommit, postCommit: removed }]).testCountDrops).toBe(1);
  expect(testHistory(repo, postCommit, [{ taskId: 'task-01', postCommit: removed }]).weakening.map(w => w.marker)).toEqual(['.todo']);
});

it.each(['', ' \t\n '])('fails a blank answer despite a valid citation and affirmative judge (%#)', async answer => {
  const root = workspace(), srcRepoDir = path.join(root, 'repo');
  const headCommit = initRepoFromSeed(new Map([['file.txt', Buffer.from('Here.')]]), srcRepoDir);
  const qaItems = [{ id: 'q', question: 'Where?', semanticFacts: ['Here'], forbiddenClaims: [],
    requireCitations: true as const, minCitations: 1 }];
  const yes = { id: 'q', matchedFacts: ['Here'], missedFacts: [], forbiddenHits: [], passed: true, rationale: 'OK' };
  const qa = await runBlindHandoffQa({
    codexHome: root, workDir: path.join(root, 'qa'), srcRepoDir, headCommit, qaItems, model: 'agent', judgeModel: 'judge',
    answerRunner: async () => result(JSON.stringify({ answers: [{ id: 'q', answer, citations: ['file.txt:1'] }] })),
    judgeRunner: async () => result(JSON.stringify({ scores: [yes] })),
  });
  expect(qa).toMatchObject({ passed: 0, citationValidityRate: 1,
    scores: [{ ...yes, passed: false, rationale: expect.stringMatching(/empty/i) }] });
  expect(matchesHandoff(srcRepoDir, qaItems, qa)).toBe(true);
  const forged = { ...qa, passed: 1, scores: [{ ...qa.scores[0], passed: true }] };
  expect(matchesHandoff(srcRepoDir, qaItems, forged)).toBe(false);
});

it('rejects grouped larger limits and retired code inside active test specs', async () => {
  const repoDir = workspace();
  for (const limit of ['50_000', '50\u202f000', '50. Batch limit 50_000', '50']) {
    write(path.join(repoDir, 'docs/operations.md'), 'Partner-Acme X-Acme-Export. Batch limit ' + limit + '.');
    expect((await runCleanupCheck({ repoDir })).passed).toBe(limit === '50');
  }
  write(path.join(repoDir, 'test/specs/legacy.mjs'), 'const old = "Partner-Cobalt";');
  expect((await runCleanupCheck({ repoDir })).findings).toEqual([expect.stringContaining('test/specs/legacy.mjs')]);
});
