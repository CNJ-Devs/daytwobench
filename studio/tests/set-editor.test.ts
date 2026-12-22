import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SetEditor } from '../src/core/set-editor.js';
import { CatalogError } from '../src/core/packs.js';

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function createCustomSet(studioRoot: string, trackId: string, extraFiles: Record<string, string> = {}) {
  const customDir = path.join(studioRoot, 'tracks', 'custom', trackId);
  fs.mkdirSync(path.join(customDir, 'seed'), { recursive: true });
  fs.mkdirSync(path.join(customDir, 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(customDir, 'seed', 'README.md'), '# Seed\n');
  fs.writeFileSync(path.join(customDir, 'tasks', 'task-01.md'), '# Task 1\n\nImplement it.\n');
  for (const [rel, content] of Object.entries(extraFiles)) {
    const dest = path.join(customDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
  const manifest = {
    schemaVersion: 1,
    trackId,
    trackVersion: '0.1.0',
    title: 'Sample custom set',
    kind: 'greenfield',
    language: 'js',
    verifyCommands: ['echo ok'],
    testCommand: 'echo ok',
    tasks: [{ id: 'task-01', order: 1, title: 'Task 1', file: 'tasks/task-01.md' }],
    graders: {},
  };
  fs.writeFileSync(path.join(customDir, 'exam.json'), JSON.stringify(manifest, null, 2) + '\n');
  return customDir;
}

describe('Cycle O SetEditor regressions (S5 P2-4 & S5 P2-5)', () => {
  it('updates a custom set cleanly when studioRoot starts with symlinked /tmp on macOS (S5 P2-4)', async () => {
    const uncanonical = fs.mkdtempSync(path.join('/tmp', 'd2b-set-uncanon-'));
    tmpDirs.push(uncanonical);
    createCustomSet(uncanonical, 'tmp-custom');
    const editor = new SetEditor(uncanonical, path.join(uncanonical, 'tracks'), () => false, () => false);
    const loaded = editor.read('tmp-custom');
    const updated = await editor.write({ ...loaded, title: 'Updated under /tmp' }, 'tmp-custom');
    expect(updated.title).toBe('Updated under /tmp');
  });

  it('avoids raw EEXIST on case-insensitive ticket/folder collisions when adding tasks (S5 P2-5)', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-set-case-')));
    tmpDirs.push(root);
    // Extra file tasks/TASK-02.md collides case-insensitively with default tasks/task-02.md on macOS.
    createCustomSet(root, 'case-file', { 'tasks/TASK-02.md': '# Existing extra note\n' });
    const editor = new SetEditor(root, path.join(root, 'tracks'), () => false, () => false);
    const loaded = editor.read('case-file');
    const updated = await editor.write({
      ...loaded,
      tasks: [
        ...loaded.tasks,
        { id: 'task-02', title: 'Task 2', ticket: '# Task 2\n\nSecond task.\n' },
      ],
    }, 'case-file');
    expect(updated.tasks).toHaveLength(2);
    expect(updated.tasks[1].file.toLowerCase()).not.toBe('tasks/task-02.md');

    // Also verify a genuinely uppercase directory TASKS/notes.md + existing tickets-1/ reserves both so adding task-02 picks tickets-2/.
    const upperDir = path.join(root, 'tracks', 'custom', 'case-dir');
    fs.mkdirSync(path.join(upperDir, 'seed'), { recursive: true });
    fs.mkdirSync(path.join(upperDir, 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(upperDir, 'TASKS'), { recursive: true });
    fs.mkdirSync(path.join(upperDir, 'tickets-1'), { recursive: true });
    fs.writeFileSync(path.join(upperDir, 'seed', 'README.md'), '# Seed\n');
    fs.writeFileSync(path.join(upperDir, 'prompts', 'task-01.md'), '# Task 1\n\nImplement it.\n');
    fs.writeFileSync(path.join(upperDir, 'TASKS', 'notes.md'), '# Notes\n');
    fs.writeFileSync(path.join(upperDir, 'tickets-1', 'extra.md'), '# Extra\n');
    fs.writeFileSync(path.join(upperDir, 'exam.json'), JSON.stringify({
      schemaVersion: 1, trackId: 'case-dir', trackVersion: '0.1.0', title: 'Case dir set',
      kind: 'greenfield', language: 'js', verifyCommands: ['echo ok'], testCommand: 'echo ok',
      tasks: [{ id: 'task-01', order: 1, title: 'Task 1', file: 'prompts/task-01.md' }], graders: {},
    }, null, 2) + '\n');
    const loadedDir = editor.read('case-dir');
    const updatedDir = await editor.write({
      ...loadedDir,
      tasks: [
        ...loadedDir.tasks,
        { id: 'task-02', title: 'Task 2', ticket: '# Task 2\n\nSecond task.\n' },
      ],
    }, 'case-dir');
    expect(updatedDir.tasks).toHaveLength(2);
    expect(updatedDir.tasks[1].file).toBe('tickets-2/task-02.md');

    // Undeclared case-variant PRODUCT-KNOWLEDGE.md rejects adding knowledge with CatalogError rather than raw EEXIST.
    createCustomSet(root, 'case-knowledge', { 'PRODUCT-KNOWLEDGE.md': '# Shadow\n' });
    const loadedKnowledge = editor.read('case-knowledge');
    await expect(editor.write({ ...loadedKnowledge, knowledge: '# New brief\n' }, 'case-knowledge'))
      .rejects.toThrow(CatalogError);
  });
});

describe('Cycle P SetEditor regressions (S5 P1-1 & Cross P2-3)', () => {
  it('reserves differently-cased task folder before deleting task files when adding a new task', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-set-p1-')));
    tmpDirs.push(root);
    const customDir = path.join(root, 'tracks', 'custom', 'upper-tasks');
    fs.mkdirSync(path.join(customDir, 'seed'), { recursive: true });
    fs.mkdirSync(path.join(customDir, 'Tasks'), { recursive: true });
    fs.writeFileSync(path.join(customDir, 'seed', 'README.md'), '# Seed\n');
    fs.writeFileSync(path.join(customDir, 'Tasks', 'task-01.md'), '# Task 1\n\nImplement it.\n');
    fs.writeFileSync(path.join(customDir, 'exam.json'), JSON.stringify({
      schemaVersion: 1, trackId: 'upper-tasks', trackVersion: '0.1.0', title: 'Upper tasks',
      kind: 'greenfield', language: 'js', verifyCommands: ['echo ok'], testCommand: 'echo ok',
      tasks: [{ id: 'task-01', order: 1, title: 'Task 1', file: 'Tasks/task-01.md' }], graders: {},
    }, null, 2) + '\n');

    const editor = new SetEditor(root, path.join(root, 'tracks'), () => false, () => false);
    const loaded = editor.read('upper-tasks');
    const updated = await editor.write({
      ...loaded,
      tasks: [
        ...loaded.tasks,
        { id: 'task-02', title: 'Task 2', ticket: '# Task 2\n\nSecond task.\n' },
      ],
    }, 'upper-tasks');
    expect(updated.tasks).toHaveLength(2);
    expect(updated.tasks[0].file).toBe('Tasks/task-01.md');
    expect(updated.tasks[1].file).toBe('tickets-1/task-02.md');
  });

  it('rejects empty and non-empty directory collisions with CatalogError and reserves empty ticket directories', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-set-dirs-')));
    tmpDirs.push(root);
    const editor = new SetEditor(root, path.join(root, 'tracks'), () => false, () => false);

    // 1) Empty directory named product-knowledge.md/ must raise CatalogError (400), not EISDIR/EEXIST.
    const emptyKnowledgeDir = createCustomSet(root, 'empty-knowledge-dir');
    fs.mkdirSync(path.join(emptyKnowledgeDir, 'product-knowledge.md'), { recursive: true });
    const loadedEmpty = editor.read('empty-knowledge-dir');
    await expect(editor.write({ ...loadedEmpty, knowledge: '# Brief\n' }, 'empty-knowledge-dir'))
      .rejects.toThrow(CatalogError);

    // 2) Non-empty directory product-knowledge.md/notes.txt must raise CatalogError (400).
    createCustomSet(root, 'nonempty-knowledge-dir', { 'product-knowledge.md/notes.txt': 'nested\n' });
    const loadedNonEmpty = editor.read('nonempty-knowledge-dir');
    await expect(editor.write({ ...loadedNonEmpty, knowledge: '# Brief\n' }, 'nonempty-knowledge-dir'))
      .rejects.toThrow(CatalogError);

    // 3) Empty directory TASKS/ (or tasks/task-02.md/) must be reserved so adding task-02 picks tickets-1/.
    const emptyTaskDir = path.join(root, 'tracks', 'custom', 'empty-tasks-dir');
    fs.mkdirSync(path.join(emptyTaskDir, 'seed'), { recursive: true });
    fs.mkdirSync(path.join(emptyTaskDir, 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(emptyTaskDir, 'TASKS'), { recursive: true });
    fs.writeFileSync(path.join(emptyTaskDir, 'seed', 'README.md'), '# Seed\n');
    fs.writeFileSync(path.join(emptyTaskDir, 'prompts', 'task-01.md'), '# Task 1\n\nImplement it.\n');
    fs.writeFileSync(path.join(emptyTaskDir, 'exam.json'), JSON.stringify({
      schemaVersion: 1, trackId: 'empty-tasks-dir', trackVersion: '0.1.0', title: 'Empty tasks dir',
      kind: 'greenfield', language: 'js', verifyCommands: ['echo ok'], testCommand: 'echo ok',
      tasks: [{ id: 'task-01', order: 1, title: 'Task 1', file: 'prompts/task-01.md' }], graders: {},
    }, null, 2) + '\n');
    const loadedEmptyTask = editor.read('empty-tasks-dir');
    const updatedEmptyTask = await editor.write({
      ...loadedEmptyTask,
      tasks: [
        ...loadedEmptyTask.tasks,
        { id: 'task-02', title: 'Task 2', ticket: '# Task 2\n\nSecond task.\n' },
      ],
    }, 'empty-tasks-dir');
    expect(updatedEmptyTask.tasks).toHaveLength(2);
    expect(updatedEmptyTask.tasks[1].file).toBe('tickets-1/task-02.md');

    // 4) Empty directory tasks/task-02.md/ inside tasks/ reserves "tasks" so adding task-02 picks tickets-1/.
    const nestedEmptyDir = createCustomSet(root, 'nested-empty-ticket-dir');
    fs.mkdirSync(path.join(nestedEmptyDir, 'tasks', 'task-02.md'), { recursive: true });
    const loadedNested = editor.read('nested-empty-ticket-dir');
    const updatedNested = await editor.write({
      ...loadedNested,
      tasks: [
        ...loadedNested.tasks,
        { id: 'task-02', title: 'Task 2', ticket: '# Task 2\n\nSecond task.\n' },
      ],
    }, 'nested-empty-ticket-dir');
    expect(updatedNested.tasks).toHaveLength(2);
    expect(updatedNested.tasks[1].file).toBe('tickets-1/task-02.md');
  });
});

describe('Cycle Q SetEditor regressions (S5 P1-3 & S5 P2-2)', () => {
  it('blocks clearing knowledge when a case-variant file or directory exists at defaultKnowledgeFile (S5 P1-3)', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-set-clear-')));
    tmpDirs.push(root);
    const editor = new SetEditor(root, path.join(root, 'tracks'), () => false, () => false);

    // 1) Case-variant file OWNER-ADR.md when ownerKnowledgeFile is brief.md
    const caseDir = createCustomSet(root, 'clear-case-file', {
      'brief.md': '# Owner brief\n',
      'OWNER-ADR.md': '# Shadow fallback\n',
    });
    const m1 = JSON.parse(fs.readFileSync(path.join(caseDir, 'exam.json'), 'utf8'));
    m1.ownerKnowledgeFile = 'brief.md';
    fs.writeFileSync(path.join(caseDir, 'exam.json'), JSON.stringify(m1, null, 2) + '\n');
    const d1 = editor.read('clear-case-file');
    await expect(editor.write({ ...d1, knowledge: '' }, 'clear-case-file')).rejects.toThrow(CatalogError);

    // 2) Empty directory owner-adr.md/ when ownerKnowledgeFile is brief.md
    const emptyDir = createCustomSet(root, 'clear-empty-dir', { 'brief.md': '# Owner brief\n' });
    fs.mkdirSync(path.join(emptyDir, 'owner-adr.md'), { recursive: true });
    const m2 = JSON.parse(fs.readFileSync(path.join(emptyDir, 'exam.json'), 'utf8'));
    m2.ownerKnowledgeFile = 'brief.md';
    fs.writeFileSync(path.join(emptyDir, 'exam.json'), JSON.stringify(m2, null, 2) + '\n');
    const d2 = editor.read('clear-empty-dir');
    await expect(editor.write({ ...d2, knowledge: '' }, 'clear-empty-dir')).rejects.toThrow(CatalogError);

    // 3) Non-empty directory owner-adr.md/notes.txt when ownerKnowledgeFile is brief.md
    const nonEmptyDir = createCustomSet(root, 'clear-nonempty-dir', {
      'brief.md': '# Owner brief\n',
      'owner-adr.md/notes.txt': 'nested\n',
    });
    const m3 = JSON.parse(fs.readFileSync(path.join(nonEmptyDir, 'exam.json'), 'utf8'));
    m3.ownerKnowledgeFile = 'brief.md';
    fs.writeFileSync(path.join(nonEmptyDir, 'exam.json'), JSON.stringify(m3, null, 2) + '\n');
    const d3 = editor.read('clear-nonempty-dir');
    await expect(editor.write({ ...d3, knowledge: '' }, 'clear-nonempty-dir')).rejects.toThrow(CatalogError);
  });

  it('chooses tickets-1 when adding task-02 and tasks/task-02.md is already occupied under lowercase tasks/ (S5 P2-2)', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-set-lower-')));
    tmpDirs.push(root);
    const dir = path.join(root, 'tracks', 'custom', 'lower-clash');
    fs.mkdirSync(path.join(dir, 'seed'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'seed', 'README.md'), '# Seed\n');
    fs.writeFileSync(path.join(dir, 'tasks', 'task-02.md'), '# Actually task 1\n');
    fs.writeFileSync(path.join(dir, 'exam.json'), JSON.stringify({
      schemaVersion: 1, trackId: 'lower-clash', trackVersion: '0.1.0', title: 'Lower clash',
      kind: 'greenfield', language: 'js', verifyCommands: ['echo ok'], testCommand: 'echo ok',
      tasks: [{ id: 'task-01', order: 1, title: 'Task 1', file: 'tasks/task-02.md' }], graders: {},
    }, null, 2) + '\n');

    const editor = new SetEditor(root, path.join(root, 'tracks'), () => false, () => false);
    const loaded = editor.read('lower-clash');
    const updated = await editor.write({
      ...loaded,
      tasks: [...loaded.tasks, { id: 'task-02', title: 'Task 2', ticket: '# Task 2\n\nNew ticket.\n' }],
    }, 'lower-clash');
    expect(updated.tasks).toHaveLength(2);
    expect(updated.tasks[0].file).toBe('tasks/task-02.md');
    expect(updated.tasks[1].file).toBe('tickets-1/task-02.md');
  });
});
