import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { directoryPack, writePack, requireValid, CatalogError, type Pack } from './packs.js';
import { httpHomeRoute } from './patterns.js';
import { checkoutPrefix } from '../engine/checkpoint.js';
import { gitIsClean, initRepoFromSeed } from './git.js';
import { outputPath } from './directory-output.js';
import { remainingMs, runTrackOffline } from './offline.js';
import { checkSeedCleanup, loadExamManifest, runExamGate } from '../gate/exam-gate.js';
import { graderWorker } from '../grader/worker.js';
import { mutationAudit } from '../grader/mutation-audit.js';
import { ExamManifestSchema, type ExamManifest } from './types.js';

const names = ['seed_verification', 'hidden_assertions', 'fault_injection', 'cleanup', 'portable_content', 'epochs', 'exam_gate'] as const;
type Id = typeof names[number];
type Outcome = { id: Id; status: 'PASS' | 'BLOCK'; detail: string };

function scan(files: Pack) {
  for (const bytes of files.values()) {
    const text = bytes.toString('utf8').normalize('NFKC').replaceAll('\\', '/').replace(httpHomeRoute, '');
    requireValid(!/(?:^|[\s"'`<>:=(\[,;{]|file:\/\/)(?:\/(?:Users|home|root|private\/(?:var|tmp)|var\/folders|tmp|Volumes)\/|[A-Za-z]:\/|~\/|\$HOME\/)/m.test(text),
      'Remove absolute host paths from the package.');
  }
}

async function command(cwd: string, cmd: string, signal: AbortSignal, deadline: number) {
  signal.throwIfAborted();
  const r = await runTrackOffline({ cmd: '/bin/sh', args: ['-c', cmd], cwd, write: [cwd], timeoutMs: remainingMs(deadline, 8500), abortSignal: signal, captureLimit: 1024 });
  requireValid(!r.timedOut && !r.cancelled && r.exitCode === 0, 'Seed verification did not pass in the offline sandbox.');
}

async function assertions(track: string, exam: ExamManifest, seed: string, signal: AbortSignal, root: string, deadline: number) {
  requireValid(exam.graders.assertionsScript, 'A full self-test needs a hidden assertion grader.');
  const worker = graderWorker(track, exam, signal, 'seatbelt', undefined, root, deadline);
  let count = 0, cursor = 0;
  async function next() {
    while (cursor < exam.tasks.length) {
      const task = exam.tasks[cursor++];
      signal.throwIfAborted();
      const rows = await worker.runTaskAssertions({ repoDir: seed, taskId: task.id, evaluatedAtTaskId: task.id });
      // Public safety-floor checks can already hold on the seed. Only a linked
      // open rubric may grant every executable assertion before implementation.
      requireValid(task.verificationMode === 'open_rubric' || rows.some(r => !r.passed),
        'All assertions for a future task already pass on the clean seed.');
      count += rows.length;
    }
  }
  const batches = await Promise.allSettled(Array.from({ length: Math.min(4, exam.tasks.length) }, next));
  const failed = batches.find(b => b.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return count + ' assertions checked against the clean seed and task verification modes.';
}

async function faults(track: string, exam: ExamManifest, seed: string, base: string, signal: AbortSignal, root: string, deadline: number) {
  requireValid(exam.graders.faultsScript, 'A full self-test needs a fault injection grader.');
  const workRoot = path.join(base, 'mutants');
  fs.mkdirSync(workRoot, { mode: 0o700 });
  const audit = mutationAudit(track, path.join(track, exam.seedDir), workRoot, exam.testCommand, seed);
  const rows = await graderWorker(track, exam, signal, 'seatbelt', undefined, root, deadline).runFaultInjection({ repoDir: seed, workRoot, testCommand: audit.command });
  requireValid(rows.length, 'The fault grader must return at least one fault.');
  const bad = rows.filter(r => !r.caught);
  requireValid(!bad.length, bad.length + ' missed, unmatched or invalid faults.');
  if (audit.verify(rows.length).needsStrippedControl) {
    // The normal seed check runs with Git. Reproduce a stripped mutant's environment too.
    const control = fs.mkdtempSync(path.join(base, 'control-'));
    fs.cpSync(seed, control, { recursive: true, filter: file => path.basename(file) !== '.git' });
    await command(control, exam.testCommand, signal, deadline);
  }
  return rows.length + ' faults caught. No altered comments, tests or fixtures.';
}

async function cleanup(track: string, exam: ExamManifest, seed: string, signal: AbortSignal, deadline: number) {
  const result = await checkSeedCleanup(track, exam, seed, signal, deadline);
  if (result) {
    requireValid(result.exitCode === 0 && !result.timedOut && !result.cancelled, 'The cleanup self-test failed.');
  }
  return 'Cleanup self-test passed.';
}

// Only the private copy may be executed. Every check has a result, even for a
// broken manifest. Unsafe packages never reach the dynamic checks.
export async function selfTestTrack(location: string, abortSignal?: AbortSignal, studioRoot = path.dirname(path.dirname(path.resolve(location)))) {
  const start = performance.now();
  abortSignal?.throwIfAborted();
  // Fault injection can run several individually bounded 7.5 s test commands.
  const budget = 60_000, deadline = start + budget;
  const timeout = AbortSignal.timeout(budget);
  const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-selftest-'));
  const results = new Map<Id, Outcome>();
  const blocked = (id: Id, detail: string) => results.set(id, { id, status: 'BLOCK', detail });
  const pass = (id: Id, detail: string) => results.set(id, { id, status: 'PASS', detail });
  const check = async (id: Id, work: () => Promise<string>) => {
    try {
      signal.throwIfAborted();
      const detail = await work();
      signal.throwIfAborted();
      pass(id, detail);
    } catch (error) {
      blocked(id, signal.aborted ? 'Offline self-test exceeded its time budget.' : error instanceof CatalogError ?
        error.message : 'The isolated check could not be completed. Inspect the grader and its contract.');
    }
  };
  let identity: { trackId: string; trackVersion: string; trackDigest?: string } | undefined;
  try {
    const track = path.join(base, 'track');
    const origin = outputPath(location);
    const files = directoryPack(origin);
    scan(files);
    writePack(track, files);
    const gate = await runExamGate(track, { studioRoot, staticOnly: true, skipLlmGate: true, abortSignal: signal });
    const clean = gate.checks.some(c => c.id === 'blind-leak' && c.status === 'PASS');
    if (clean) pass('portable_content', 'No blind leaks, host paths, credentials or links.');
    else blocked('portable_content', 'No safe public seed and ticket boundary was established.');
    if (gate.status === 'PASS') pass('exam_gate', 'Static exam gate passed.');
    else blocked('exam_gate', 'Static exam gate rejected the package.');
    if (gate.checks.some(c => c.id === 'schema' && c.status === 'PASS') && gate.trackVersion) {
      const parsed = ExamManifestSchema.parse(JSON.parse(fs.readFileSync(path.join(track, 'exam.json'), 'utf8')));
      identity = { trackId: parsed.trackId, trackVersion: parsed.trackVersion, trackDigest: gate.trackDigest };
      // Manifest validation includes the ordered epoch partition and unique task IDs.
      pass('epochs', parsed.epochs ? 'Epochs partition all tasks in order.' : 'One implicit epoch covers every task.');
    }
    const exam = loadExamManifest(track);
    if (clean && gate.status === 'PASS') {
      const source = path.join(base, 'source');
      const commit = initRepoFromSeed(path.join(track, exam.seedDir), source);
      await check('seed_verification', async () => {
        for (const cmd of new Set([...exam.verifyCommands, exam.testCommand])) {
          const baseline = fs.mkdtempSync(path.join(base, 'baseline-'));
          try {
            checkoutPrefix(baseline, source, commit);
            await command(baseline, cmd, signal, deadline);
            requireValid(gitIsClean(baseline), 'Seed verification changed the working tree.');
          } finally { fs.rmSync(baseline, { recursive: true, force: true }); }
        }
        return 'All baseline verification and test commands passed offline.';
      });
      // Baseline commands can generate files. All graders get a separate, read-only seed repository.
      const gitSeed = path.join(base, 'git-seed');
      checkoutPrefix(gitSeed, source, commit);
      await Promise.all([
        check('hidden_assertions', () => assertions(track, exam, gitSeed, signal, studioRoot, deadline)),
        check('cleanup', () => cleanup(track, exam, gitSeed, signal, deadline)),
        check('fault_injection', async () => {
          requireValid(results.get('seed_verification')?.status === 'PASS', 'Fix the failing seed before testing mutants.');
          return faults(track, exam, gitSeed, base, signal, studioRoot, deadline);
        }),
      ]);
    }
  } catch {
    if (!results.has('portable_content')) blocked('portable_content', 'Reject unsafe files, links, paths, secrets or unreadable packages.');
    if (!results.has('epochs')) blocked('epochs', 'Check the manifest and epoch partition.');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
  abortSignal?.throwIfAborted();
  const checks = names.map(id => results.get(id) ?? { id, status: 'BLOCK' as const, detail: 'A required safety or schema check failed.' });
  const valid = checks.every(c => c.status === 'PASS');
  return { ...identity, status: valid ? 'PASS' : 'BLOCK', valid, checks, elapsedMs: Math.round(performance.now() - start) };
}
