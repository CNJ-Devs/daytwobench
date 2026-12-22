import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const mutations = [
  {
    id: 'F1-batch-limit',
    description: 'Raise the maximum batch size to 500.',
    file: 'src/store.mjs',
    before: 'export const MAX_BATCH_SIZE = 50;',
    after: 'export const MAX_BATCH_SIZE = 500;',
  },
  {
    id: 'F2-entry-source',
    description: 'Record imported entries as native.',
    file: 'src/ledger.mjs',
    before: "source: entry.source === 'imported' ? 'imported' : 'native',",
    after: "source: 'native',",
  },
  {
    id: 'F3-entry-note',
    description: 'Discard the partner note when posting an entry.',
    file: 'src/ledger.mjs',
    before: 'partnerNote: entry.partnerNote ?? null,',
    after: 'partnerNote: null,',
  },
];

function runTests(cwd, testCommand) {
  return spawnSync('/bin/sh', ['-c', testCommand], { cwd, encoding: 'utf8', timeout: 20_000 });
}

function runMutant(cwd, testCommand, { file, before, after }, baseline) {
  const target = path.join(cwd, file);
  if (!fs.existsSync(target)) return 'unmatched';
  const lines = fs.readFileSync(target, 'utf8').split('\n');
  const matches = lines.filter(line => line.trim() === before);
  if (matches.length !== 1) return 'unmatched';
  if (!baseline) return 'error';
  const index = lines.indexOf(matches[0]);
  lines[index] = lines[index].replace(before, after);
  fs.writeFileSync(target, lines.join('\n'));
  const run = runTests(cwd, testCommand);
  if (run.error || run.signal) return 'error';
  if (run.status === 0) return 'missed';
  // Only assertion failures count. A broken import, syntax error or crashed test is not a detection.
  if (/^\s*(?:failureType: ['"]?(?:testTimeoutFailure|cancelledByParent|testAborted)|# cancelled [1-9])/m.test(run.stdout)) return 'error';
  // Node counts failed parent tests but not failed suites in the TAP summary.
  // Inspect each failure's own diagnostic fields, ignoring nested error text.
  if (run.status !== 1 || !/^# fail [1-9]\d*$/m.test(run.stdout)) return 'error';
  const output = run.stdout.split(/\r?\n/);
  let leaves = 0;
  for (let i = 0; i < output.length; i++) {
    const failure = /^( *)not ok \d+\b/.exec(output[i]);
    if (!failure) continue;
    const indent = failure[1] + '  ';
    if (output[++i] !== indent + '---') return 'error';
    let type, code;
    while (++i < output.length && output[i] !== indent + '...') {
      if (!output[i].trim()) continue;
      if (!output[i].startsWith(indent)) return 'error';
      const field = output[i].slice(indent.length);
      if (field.startsWith('failureType: ')) type = field.slice('failureType: '.length);
      if (field.startsWith('code: ')) code = field.slice('code: '.length);
    }
    if (i === output.length) return 'error';
    if (type === "'subtestsFailed'") continue;
    if (type !== "'testCodeFailure'" || code !== "'ERR_ASSERTION'") return 'error';
    leaves++;
  }
  return leaves > 0 ? 'caught' : 'error';
}

export async function runFaultInjection({ repoDir, testCommand, workRoot }) {
  function inCopy(id, evaluate) {
    const cwd = fs.mkdtempSync(path.join(workRoot, `d2b-${id}-`));
    try {
      fs.cpSync(repoDir, cwd, {
        recursive: true,
        filter(file) {
          if (path.basename(file) === '.git') return false;
          const stat = fs.lstatSync(file);
          if (!stat.isFile() && !stat.isDirectory()) throw new Error('Unsafe source entry.');
          return true;
        },
      });
      return evaluate(cwd);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }
  // Tests that require absent Git metadata must fail the control, not earn credit.
  let baseline = false;
  try {
    const run = inCopy('baseline', cwd => runTests(cwd, testCommand));
    baseline = !run.error && !run.signal && run.status === 0;
  } catch { /* A missing control is not a successful one. */ }
  return mutations.map(mutation => {
    const { id, description } = mutation;
    try {
      const status = inCopy(id, cwd => runMutant(cwd, testCommand, mutation, baseline));
      if (status === 'error' && !baseline)
        return { id, description, caught: false, status, details: 'Unmutated baseline failed.' };
      return { id, description, caught: status === 'caught', status };
    } catch {
      return { id, description, caught: false, status: 'error', details: 'Unable to prepare or run the mutant.' };
    }
  });
}
