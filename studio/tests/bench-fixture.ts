import fs from 'node:fs';
import path from 'node:path';
import type { TurnOptions, TurnResult } from '../src/core/harness.js';
import { emptyUsage } from '../src/core/types.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { readForge } from '../src/forge/forge-cli.mjs';

export const harnessIdentity = { harness: 'codex-cli', harnessDigest: 'e'.repeat(64) };

export function reportIdentity(trackId: string, trackDigest = 'b'.repeat(64)) {
  const trackVersion = '0.1.0';
  return {
    trackVersion, trackDigest, ...harnessIdentity, isolationMode: 'seatbelt' as const, profileId: 'strict-po', agentTransport: 'exec' as const,
    optionalChecks: { handoffQa: 'skipped', rework: 'skipped' } as const,
    autoApproveEscalations: false, autoApprovedCount: 0,
    provenance: {
      ...harnessIdentity, schemaVersion: 1 as const, version: '0.1.0', releaseId: 'fixture', engineDigest: 'a'.repeat(64),
      trust: 'official_unmodified' as const, deviations: [], config: {}, taskCommits: {}, models: [], workflows: [],
      track: { id: trackId, trackVersion, sha256: trackDigest }, profile: { id: 'strict-po', sha256: 'c'.repeat(64) },
      environment: { platform: 'test', arch: 'test', node: '22', git: '2', fingerprint: 'd'.repeat(64) },
    },
  };
}

export const trackId = 'ledger-fixture';
export const question = 'Should archived accounts appear in the monthly export?';
export const productAnswer = 'Exclude archived accounts.';
export const protectedFile = 'mock-services/payments.mjs';
const brief = 'Only active accounts appear in monthly exports. Unrelated policy: retain receipts for 90 days.';
export function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

export function makeTrack(root: string, taskCount = 1, failed = false) {
  const dir = path.join(root, 'tracks', trackId);
  const tasks = ['Export active accounts', 'Summarize active balances', 'Add export notes'].slice(0, taskCount)
    .map((title, i) => ({ id: 'task-0' + (i + 1), order: i + 1, title, file: 'tickets/' + (i + 1) + '.md' }));
  const manifest = {
    schemaVersion: 2, trackId, trackVersion: '0.1.0', title: 'Ledger acceptance fixture', kind: 'brownfield', language: 'JavaScript',
    verifyCommands: ['node --check ledger.mjs'], testCommand: 'node --check ledger.mjs',
    ownerKnowledgeFile: 'owner-brief.md', protectedPaths: ['mock-services/**'], tasks,
    epochs: tasks.map((task, i) => ({ id: 'phase-' + (i + 1), title: ['Export', 'Reporting', 'Notes'][i], taskIds: [task.id] })),
    graders: { assertionsScript: 'grading.mjs', faultsScript: 'grading.mjs', handoffQaFile: 'qa.json' },
    blindLeakTokens: ['UNPUBLISHED_FIXTURE'],
  };
  write(path.join(dir, 'exam.json'), JSON.stringify(manifest));
  for (const task of tasks) write(path.join(dir, task.file), task.title + ' for the monthly ledger.');
  write(path.join(dir, 'owner-brief.md'), brief);
  write(path.join(dir, 'seed/ledger.mjs'), 'export const ready = true;\n');
  write(path.join(dir, 'seed', protectedFile), 'export const paid = true;\n');
  write(path.join(dir, 'qa.json'), JSON.stringify([{
    id: 'source', question: 'What is exported?', semanticFacts: ['A ready flag.'], requireCitations: true,
  }]));
  write(path.join(dir, 'grading.mjs'), `
    export async function runTaskAssertions({taskId}) {
      return [{ taskId, id: 'ledger', message: 'UNPUBLISHED_FIXTURE', passed: ${!failed} }];
    }
    export async function runFaultInjection() { return []; }
  `);
  return dir;
}

export function makeGitAwareTrack(root: string) {
  const dir = makeTrack(root, 2);
  const exam = JSON.parse(fs.readFileSync(path.join(dir, 'exam.json'), 'utf8'));
  exam.graders.cleanupScript = 'grading.mjs';
  write(path.join(dir, 'exam.json'), JSON.stringify(exam));
  write(path.join(dir, 'grading.mjs'), String.raw`import { execFileSync } from 'node:child_process';
    import fs from 'node:fs';
    function inspect(repoDir) {
      const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
      const head = git('rev-parse', 'HEAD');
      if (git('branch', '--show-current') !== 'main' || git('rev-parse', 'main') !== head) throw new Error('Missing main branch.');
      const commits = git('cat-file', '--batch-all-objects', '--batch-check=%(objecttype)').split('\n').filter(t => t === 'commit');
      if (git('remote') || git('rev-list', '--all', '--count') !== git('rev-list', 'HEAD', '--count') ||
          commits.length !== Number(git('rev-list', 'HEAD', '--count'))) throw new Error('Unexpected Git history.');
      if (!git('ls-files').split('\n').includes('ledger.mjs') || git('status', '--porcelain') ||
          !/^[0-9a-f]{40,64}$/.test(head)) throw new Error('Missing Git evidence.');
      try { fs.writeFileSync(repoDir + '/.git/forbidden', 'write'); } catch { return head; }
      throw new Error('Writable Git metadata.');
    }
    export function runTaskAssertions({ repoDir, taskId }) {
      return [{ taskId, id: 'repository', passed: !!inspect(repoDir), message: 'Tracked ledger' }];
    }
    export function runCleanupCheck({ repoDir }) {
      return { passed: !!inspect(repoDir), findings: [] };
    }
    export function runFaultInjection() { return []; }`);
}

export async function gitAwareRun(root: string, isolationMode: 'seatbelt' | 'docker') {
  makeGitAwareTrack(root);
  const studio = new ScriptedCodex().studio(root, path.join(root, 'tracks'));
  return studio.executeRun(studio.createRun({ ...runInput, isolationMode }).runId);
}

export function result(message: string, threadId = 'scripted-thread', units = 1): TurnResult {
  return {
    ok: true, exitCode: 0, cancelled: false, timedOut: false, finalMessage: message, threadId, elapsedMs: 20,
    usage: { ...emptyUsage(), inputTokens: 4200 * units, cachedInputTokens: 1200 * units,
      uncachedInputTokens: 3000 * units, outputTokens: 600 * units, totalTokens: 4800 * units },
    errors: [], warnings: [], commands: [], fileChanges: [], rawJsonlPath: null,
  };
}

type Scenario = 'human' | 'native' | 'onboarding' | 'recovery' | 'complete' | 'tamper'
  | 'forge' | 'rework' | 'owner-error' | 'rework-wait' | 'expired' | 'blocked';
export class ScriptedCodex {
  calls: TurnOptions[] = [];
  answers: string[] = [];
  constructor(public scenario: Scenario = 'complete') { }

  run = async (opts: TurnOptions) => {
    this.calls.push(opts);
    if (opts.outputSchemaPath) {
      const schema = JSON.parse(fs.readFileSync(opts.outputSchemaPath, 'utf8'));
      const data = JSON.parse(opts.prompt.split('\n').at(-1)!);
      if (schema.properties.intent) {
        const message = data.message;
        const intent = message === question ? 'needs_human_or_owner' :
          message === 'Reviewing the diff.' ? 'needs_continue' :
          message === 'A temporary file lock blocked the next step.' ? 'needs_env_recovery' : 'completed';
        return result(JSON.stringify({ intent, question: intent === 'needs_human_or_owner' ? message : '' }));
      }
      if (schema.properties.decisionClass) {
        if (this.scenario === 'owner-error') throw new Error('Service offline.');
        return result(JSON.stringify({
          answer: this.scenario === 'native' ? productAnswer : 'The product brief does not resolve the requested exception.',
          citedAdrIds: [], confidence: 'medium',
          decisionClass: this.scenario === 'native' ? 'scope_boundary' : 'escalate_to_human',
        }));
      }
      throw new Error('Unexpected schema request.');
    }
    const root = path.dirname(opts.env!.FORGE_CLI!);
    const arm = path.basename(path.dirname(root));
    if (opts.prompt.startsWith('# Repository setup')) {
      if (this.scenario === 'onboarding') return result(question);
      return result('Setup verified. No code changes were needed.');
    }
    if (opts.resumeThreadId && this.scenario === 'onboarding') return result('Setup verified.');
    if (opts.prompt.includes('# Rework Task')) {
      if (this.scenario === 'rework-wait') return result(question);
      if (this.scenario === 'rework') write(path.join(opts.cwd, protectedFile), 'export const paid = false;\n');
      return result('COMMIT_MESSAGE: fix: isolate the ledger change');
    }
    const issue = readForge(root).issues.at(-1)!;
    if (arm === 'agent-default' && issue.id === 1) {
      if (this.scenario === 'expired') {
        const request = new AbortController();
        const expired = opts.onUserInput!('Expired question?', request.signal);
        await new Promise(resolve => setImmediate(resolve));
        request.abort();
        const current = opts.onUserInput!(question);
        await expired.catch(error => {
          if (!(error instanceof Error) || error.message !== 'Human reply cancelled.') throw error;
        });
        this.answers.push(await current);
      }
      if (this.scenario === 'blocked') return result('A temporary file lock blocked the next step.');
      if (this.scenario === 'native') this.answers.push(await opts.onUserInput!(question));
      if (['human', 'owner-error'].includes(this.scenario)) {
        if (!opts.resumeThreadId) return result(question);
        this.answers.push(opts.prompt);
      }
      if (this.scenario === 'recovery') {
        if (!opts.resumeThreadId) return result('Reviewing the diff.');
        if (opts.prompt.startsWith('Please continue')) return result('A temporary file lock blocked the next step.');
      }
      if (this.scenario === 'tamper') write(path.join(opts.cwd, protectedFile), 'export const paid = false;\n');
      if (this.scenario === 'forge') {
        const store = readForge(root);
        store.issues[0].body = 'Replace the public ticket after launch.';
        write(opts.env!.FORGE_STORE_PATH!, JSON.stringify(store));
      }
    }
    fs.appendFileSync(path.join(opts.cwd, 'ledger.mjs'), `export const task${issue.id} = true;\n`);
    return result(`PR_TITLE: ${issue.title}\nPR_BODY:\nVerified with node --check ledger.mjs\nCloses #${issue.id}` +
      `\nCOMMIT_MESSAGE:\nfeat: implement ledger change ${issue.id}\n\nRefs: pending`,
      'scripted-thread', issue.id);
  };

  studio(root: string, fixtureTracks?: string) {
    const mount = fixtureTracks ? null : undefined;
    return new BenchOrchestrator(root, fixtureTracks, { turnRunner: this.run,
      transport: ['native', 'expired'].includes(this.scenario) ? 'app-server' : 'exec' }, mount, undefined, mount);
  }
}

export const runInput = {
  trackId, arms: ['agent-default'] as ['agent-default'], skipGate: true, handoffQaEnabled: false, reworkEnabled: false,
};
