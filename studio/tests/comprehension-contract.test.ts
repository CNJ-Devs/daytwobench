import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { agentCommand } from '../src/agent-cli.js';
import { HandoffQaItemSchema, TaskManifestEntrySchema } from '../src/core/types.js';
import { hashDir } from '../src/core/hash.js';
import { loadAssessment, loadExamManifest, runExamGate } from '../src/gate/exam-gate.js';
import { makeTrack, trackId, write } from './bench-fixture.js';

const item = { id: 'q', question: 'Which rule applies?', semanticFacts: ['the rule'], requireCitations: true };
let root: string;
let dir: string;
function save(name: string, value: unknown) {
  write(path.join(dir, name), JSON.stringify(value));
}
function tasks(modes: (string | undefined)[], file = true) {
  const exam = JSON.parse(fs.readFileSync(path.join(dir, 'exam.json'), 'utf8'));
  for (const [i, mode] of modes.entries()) exam.tasks[i].verificationMode = mode;
  if (!file) delete exam.graders.handoffQaFile;
  save('exam.json', exam);
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-schema-'));
  dir = makeTrack(root, 3);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('retains the minimal shape and accepts the three Core modes without adding a default field', () => {
  const manifest = loadExamManifest(dir);
  expect(manifest.tasks[0]).not.toHaveProperty('verificationMode');
  expect(HandoffQaItemSchema.parse(item)).not.toHaveProperty('taskIds');
  for (const verificationMode of ['unknown', 'open-rubric', 'HYBRID', '', null, 0, ['black_box']]) {
    expect(TaskManifestEntrySchema.safeParse({ ...manifest.tasks[0], verificationMode }).success).toBe(false);
  }
  tasks(['black_box', 'hybrid', 'open_rubric']);
  save('qa.json', [{ ...item, taskIds: ['task-02', 'task-03'] }, { ...item, id: 'q2', taskIds: ['task-03'] }]);
  const exam = loadAssessment(dir);
  expect(exam.manifest.tasks.map(t => t.verificationMode)).toEqual(['black_box', 'hybrid', 'open_rubric']);
  expect(exam.rubric[0].taskIds).toEqual(['task-02', 'task-03']);
  expect(JSON.stringify(exam.manifest)).not.toContain(item.question);
});

it.each([[], ['task-1'], ['task-01', 'task-01'], ['task-01', 'task-000'], [1], ['../task-01']].map(taskIds => ({ taskIds })))(
  'rejects malformed or duplicate task links $taskIds', ({ taskIds }) => {
    expect(HandoffQaItemSchema.safeParse({ ...item, taskIds }).success).toBe(false);
  });
it('keeps rubric items strict and citations mandatory', () => {
  for (const extra of [{ regex: 'yes' }, { unknown: true }, { requireCitations: false }]) {
    expect(HandoffQaItemSchema.safeParse({ ...item, ...extra }).success).toBe(false);
  }
});
it.each(['open_rubric', 'hybrid'])('blocks %s without exact coverage, including a missing rubric declaration', async mode => {
  tasks([mode, 'black_box']);
  for (const questions of [[item], [{ ...item, taskIds: ['task-02'] }], [{ ...item, taskIds: ['task-01', 'task-99'] }]]) {
    save('qa.json', questions);
    expect(() => loadExamManifest(dir)).toThrow(/taskIds/);
    const gate = await runExamGate(dir, { staticOnly: true });
    expect(gate.status).toBe('BLOCKED');
    expect(gate.checks).toContainEqual(expect.objectContaining({ id: 'handoff-qa-rubric', status: 'FAIL' }));
  }
  tasks([mode], false);
  expect((await runExamGate(dir, { staticOnly: true })).status).toBe('BLOCKED');
  tasks(['black_box'], false);
  expect((await runExamGate(dir, { staticOnly: true })).status).toBe('PASS');
});

it.each(['', '[]', '[{}]', JSON.stringify([item, item])])('blocks an invalid or duplicate rubric before a run (%#)', async raw => {
  write(path.join(dir, 'qa.json'), raw);
  expect(() => loadAssessment(dir)).toThrow();
  const gate = await runExamGate(dir, { staticOnly: true });
  expect(gate.status).toBe('BLOCKED');
  expect(gate.checks).toContainEqual(expect.objectContaining({ id: 'handoff-qa-rubric', status: 'FAIL' }));
});

it('checks a mounted catalog from the agent CLI without a server or writes to the set', async () => {
  const catalog = path.dirname(dir);
  const studio = path.join(root, 'studio');
  tasks(['open_rubric', 'hybrid']);
  save('qa.json', [{ ...item, taskIds: ['task-01', 'task-02'] }]);
  const before = hashDir(dir);
  const command = ['gate', trackId, '--skip-llm-gate'];
  for (const args of [command, [...command, '--tracks-dir', catalog]]) {
    await expect(agentCommand(args, undefined, studio)).resolves.toMatchObject({
      status: 'PASS', ready: true, llmAuditRan: false, manifestSha256: before,
    });
  }
  expect(hashDir(dir)).toEqual(before);
  expect(fs.existsSync(studio)).toBe(false);
  save('qa.json', [item]);
  await expect(agentCommand(command, undefined, studio)).resolves.toMatchObject({ status: 'BLOCKED', ready: false });
  await expect(agentCommand(['gate', '../outside'], undefined, studio)).rejects.toThrow();
  await expect(agentCommand(['view', 'sample', '--skip-llm-gate'], undefined, studio)).rejects.toThrow();
});
