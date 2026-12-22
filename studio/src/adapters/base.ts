import type { SandboxMode } from '../core/tool-contract.js';
import type { ToolBoundary } from '../core/workflow-runtime.js';
import path from 'node:path';
import type { ArmId, ExamManifest, IntegrityObject, TaskManifestEntry } from '../core/types.js';

export interface ArmContext {
  abortSignal?: AbortSignal;
  isolationMode?: SandboxMode;
  studioRoot: string;
  runDir: string;
  armDir: string;
  repoDir: string;
  taskIssueId?: number;
}

interface ProvisionResult {
  mountedFiles?: string[];
  provisioningMs: number;
  env: NodeJS.ProcessEnv;
  addDirs: string[];
  toolBoundary?: ToolBoundary;
  integrity: IntegrityObject[];
  notes: string[];
}

export interface ArmAdapter {
  readonly id: ArmId;
  readonly prompts: Readonly<Record<'onboarding' | 'task' | 'rework', string>>;
  readonly displayName: string;
  readonly paradigm: string;
  readonly description: string;
  readonly color: string;
  getMetadata(): { version: string; digest: string | null; ready: boolean };
  provision(ctx: ArmContext, protectedPaths?: string[], previousAssets?: ReadonlySet<string>): Promise<ProvisionResult>;
  verifyIntegrity(ctx: ArmContext): IntegrityObject[];
  getRuntimeEnv(ctx: ArmContext): Pick<ProvisionResult, "env" | "addDirs" | "toolBoundary">;
  buildOnboardingPrompt(ctx: ArmContext, manifest: ExamManifest): string;
  buildTaskPrompt(ctx: ArmContext, manifest: ExamManifest, task: TaskManifestEntry, ticketText: string): string;
  buildReworkPrompt(ctx: ArmContext, manifest: ExamManifest, task: TaskManifestEntry, failureSummary: string): string;
}

export function forgeInstructions(ctx: ArmContext, override?: string): string {
  const cli = override ?? path.join(ctx.armDir, 'forge', 'forge-cli.mjs');
  return `## Local Forge\nUse \`node "${cli}" issue list|view|create|update|comment|close|reopen|validate\` or ` +
    '`pr list|view|create|edit|comment|checks|validate` as needed. ' +
    'Issue creation uses --title, --body and --labels type:bug,status:triage (choose one type from ' +
    'bug/improvement/feature and one status from unconfirmed/triage/ready/parked). ' +
    'Use the CLI only, never edit the data files. The host handles Git writes, checks, ' +
    'merges and issue closure.';
}

const gitBoundary = '`.git/` is intentionally read-only in this sandbox. ' +
  '**Do NOT run `git add` or `git commit`**, and do NOT create temporary git clones or ' +
  'bundles in `/tmp`. Leave ONLY your intended ';
const checks = (manifest: ExamManifest) => manifest.verifyCommands.map(command => '- `' + command + '`').join('\n');

function taskEnvelope(ctx: ArmContext, manifest: ExamManifest, task: TaskManifestEntry, ticket: string, workflow: string) {
  const issue = ctx.taskIssueId ?? task.order;
  return [
    '# ' + task.id, '', workflow, '', forgeInstructions(ctx),
    `The current branch is \`feat/${task.id}\`. This ticket is Issue #${issue}. Leave it open until merge. ` +
      'Use plain text closing keywords for resolved work and "Refs #N" for related issues that should stay open.',
    '', '## Ticket', '---', ticket.trim(), '---', '',
    '## Delivery',
    '1. Run the repository checks:',
    checks(manifest),
    '2. ' + gitBoundary + 'changes in the working tree (no disposable logs, temp files, or `node_modules/`).',
    '3. Never read or search outside this repository root (except explicitly provided tool directories).',
    '4. Provide these plain-text blocks in order. You may instead save the title and body with ' +
      `\`pr create --head feat/${task.id} --title "…" --body "…"\`. Always include the commit message. ` +
      'The host will commit, run checks, and link the resulting pull request.',
    'PR_TITLE: <short summary>',
    'PR_BODY:',
    '<describe the change and the verification command and result>',
    'Closes #' + issue,
    'COMMIT_MESSAGE:',
    '<your complete commit message>',
  ].join('\n');
}

function onboardingEnvelope(ctx: ArmContext, manifest: ExamManifest, workflow: string) {
  return [
    '# Repository setup', '', workflow, '', forgeInstructions(ctx), '',
    '## Boundaries',
    '1. Do NOT change existing runtime behavior or break any baseline test.',
    '2. Run the baseline verification checks:',
    checks(manifest),
    '3. ' + gitBoundary + 'setup files in the working tree (no disposable logs or temp files).',
    '4. Provide a `COMMIT_MESSAGE:` block for the host to commit any setup changes.',
  ].join('\n');
}

// Rendering, cloning and fingerprinting all use the same unexpanded templates.
// Substitutions happen once so a title or failure containing braces stays literal.
export function promptBuilders(prompts: ArmAdapter['prompts'], reworkTemplate?: 'complete'):
  Pick<ArmAdapter, 'prompts' | 'buildOnboardingPrompt' | 'buildTaskPrompt' | 'buildReworkPrompt'> {
  const render = (prompt: string, taskId: string) => prompt.replaceAll('{{taskId}}', taskId);
  return {
    prompts,
    buildOnboardingPrompt: (ctx, manifest) => onboardingEnvelope(ctx, manifest, prompts.onboarding),
    buildTaskPrompt: (ctx, manifest, task, ticket) =>
      taskEnvelope(ctx, manifest, task, ticket, render(prompts.task, task.id)),
    buildReworkPrompt: (_ctx, manifest, task, failure) => reworkTemplate === 'complete'
      ? prompts.rework.replace(/\{\{(taskId|title|verifyCommands|failures)\}\}/g, (_, key: string) => ({
          taskId: task.id, title: task.title, verifyCommands: manifest.verifyCommands.join(' && '), failures: failure,
        }[key]!))
      : [
          '# Rework ' + task.id, render(prompts.rework, task.id),
          'Fix the failing assertions. Git metadata is read-only. Leave changes in the working tree.',
          'Run ' + manifest.verifyCommands.join(' && ') + '. Include a COMMIT_MESSAGE: block.',
          '## Failures', failure,
        ].join('\n\n'),
  };
}
