import type { SandboxMode } from '../core/tool-contract.js';
import { parseProbe } from './metrics.js';
import fs from 'node:fs';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readLocalFile } from '../core/safe-files.js';
import { pathToFileURL } from 'node:url';
import { dockerVerifier, type VerificationOwner } from './docker-offline.js';
import { remainingMs, runTrackOffline } from '../core/offline.js';
import { redactValue } from '../core/codex-home.js';
import { publicOutput } from '../core/public-output.js';
import {
  AssertionResultsSchema, CleanupResultSchema, FaultResultsSchema,
  type AssertionResult, type ExamManifest, type FaultResult,
} from '../core/types.js';

const worker = `
  import fs from 'node:fs';
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const write = fs.writeFileSync;
  // Capture the intrinsics before loading any submission. Only primitives
  // go through stringify, so inherited toJSON hooks cannot rewrite results.
  const quote = JSON.stringify, keys = Object.keys, array = Array.isArray;
  const property = Object.getOwnPropertyDescriptor, own = Object.hasOwn;
  function encode(value) {
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return quote(value);
    if (typeof value === 'bigint') throw new TypeError('Invalid JSON number');
    if (typeof value !== 'object') return undefined;
    const list = array(value);
    const names = list ? null : keys(value);
    let output = list ? '[' : '{', separator = '';
    for (let i = 0, n = list ? value.length : names.length; i < n; i++) {
      const key = list ? i : names[i];
      const field = property(value, key);
      if (field && !own(field, 'value')) throw new TypeError('Unexpected accessor');
      const child = field && field.enumerable ? encode(field.value) : undefined;
      if (!list && child === undefined) continue;
      output += separator + (list ? '' : quote(key) + ':') + (child ?? 'null');
      separator = ',';
    }
    return output + (list ? ']' : '}');
  }
  const module = await import(input.url);
  const action = input.method === 'runMetricProbe' ? module.runMetricProbe ?? module.default : module[input.method];
  const result = await action(input.context);
  write(input.outputFile, encode(result), { flag: 'wx', mode: 0o600 });
`;

export class EvidenceCollision extends Error {}

// Distinct source IDs must remain distinct in the portable report, including across replays.
export function portableId(id: string, root: string, seen: Map<string, string>) {
  const name = publicOutput(id, root);
  if (seen.has(name) && seen.get(name) !== id) throw new EvidenceCollision('Distinct grader IDs collide in public evidence.');
  seen.set(name, id);
  return name;
}

export function graderWorker(trackDir: string, manifest: ExamManifest, abortSignal?: AbortSignal,
  sandbox: SandboxMode = 'seatbelt', owner?: VerificationOwner, publicRoot?: string, deadline = Infinity) {
  // Seed discovery, first deliveries, replays and repairs must agree on each task's public IDs.
  const taskIds = new Map<string, Map<string, string>>();
  function evidence<T extends { id: string }>(rows: T[], taskId?: string) {
    if (!publicRoot) return redactValue(rows);
    const ids = (taskId ? taskIds.get(taskId) : undefined) ?? new Map<string, string>();
    if (taskId) taskIds.set(taskId, ids);
    return rows.map(row => {
      const id = portableId(row.id, publicRoot, ids);
      return { ...redactValue(row), id };
    });
  }
  const offline = sandbox === 'docker' ? dockerVerifier(owner) : runTrackOffline;
  async function run(script: string, method: string, context: { repoDir: string; workRoot?: string }, write: string[] = [], timeoutMs = 120_000) {
    abortSignal?.throwIfAborted();
    const entry = path.join(trackDir, script);
    // Submitted modules can print after the rubric returns. Keep stdout out of the result channel.
    const output = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-result-'));
    try {
      const outputFile = path.join(output, randomUUID());
      const result = await offline({
        cmd: process.execPath, args: ['--input-type=module', '-e', worker],
        cwd: context.repoDir, read: [trackDir], write: [...write, output],
        stdin: JSON.stringify({ url: pathToFileURL(entry).href, method, context, outputFile }),
        abortSignal, timeoutMs: remainingMs(deadline, timeoutMs), captureLimit: 4096,
      });
      abortSignal?.throwIfAborted();
      if (result.cancelled || result.timedOut || result.exitCode !== 0) throw new Error('Isolated grader failed: ' + method);
      try {
        return JSON.parse(readLocalFile(outputFile, 4 * 1024 * 1024) ?? '') as unknown;
      } catch { throw new Error('Invalid isolated grader response: ' + method); }
    } finally { fs.rmSync(output, { recursive: true, force: true }); }
  }
  const { graders } = manifest;
  return {
    async runTaskAssertions(context: { repoDir: string; taskId: string; evaluatedAtTaskId?: string }): Promise<AssertionResult[]> {
      const evaluation = { ...context, evaluatedAtTaskId: context.evaluatedAtTaskId ?? context.taskId };
      if (!graders.assertionsScript) {
        // The caller supplies a disposable checkout at the evaluated commit.
        const rows: AssertionResult[] = [];
        for (const [index, command] of manifest.verifyCommands.entries()) {
          const check = await offline({ cmd: '/bin/sh', args: ['-c', command], cwd: context.repoDir,
            write: [context.repoDir], abortSignal, timeoutMs: remainingMs(deadline, 120_000), captureLimit: 4096 });
          abortSignal?.throwIfAborted();
          const passed = !check.cancelled && !check.timedOut && check.exitCode === 0;
          rows.push({ id: 'verify-' + (index + 1), taskId: context.taskId, passed,
            message: passed ? 'Verification passed.' : 'Verification failed.' });
        }
        return rows;
      }
      const rows = AssertionResultsSchema.safeParse(await run(graders.assertionsScript, 'runTaskAssertions', evaluation));
      if (!rows.success || rows.data.some(row => row.taskId !== context.taskId)) {
        throw new Error('Invalid assertion results.');
      }
      return evidence(rows.data, context.taskId);
    },
    async runFaultInjection(context: { repoDir: string; workRoot: string; testCommand: string }): Promise<FaultResult[]> {
      if (!graders.faultsScript) return [];
      const rows = FaultResultsSchema.safeParse(await run(graders.faultsScript, 'runFaultInjection', context, [context.workRoot]));
      if (!rows.success) throw new Error('Invalid fault injection results.');
      return evidence(rows.data);
    },
    async runMetricProbe(id: string, repoDir: string) {
      const probe = manifest.metricProbes?.find(item => item.id === id);
      if (!probe) throw new Error('Unknown metric probe.');
      const context = { id, repoDir };
      return parseProbe(id, redactValue(await run(probe.script, 'runMetricProbe', context)));
    },
    async runCleanupCheck(context: { repoDir: string; phase?: 'seed' }, timeoutMs?: number) {
      const result = CleanupResultSchema.safeParse(redactValue(await run(graders.cleanupScript!, 'runCleanupCheck', context, [], timeoutMs)));
      if (!result.success) throw new Error('Invalid cleanup results.');
      const { passed, findings } = result.data;
      return { passed, findings: publicOutput(findings, context.repoDir) };
    },
  };
}
