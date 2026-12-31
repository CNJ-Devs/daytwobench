import { slugPattern } from './patterns.js';
import path from 'node:path';
import { runCodexTurn } from './codex-runner.js';
import { recordTurn } from './turn-output.js';
import { harnessSupportsModel, defaultHarness } from './harness-contract.js';
import { HarnessEvents, sessionId } from './harness-events.js';
import type { ExternalHarnessDefinition } from './harness-registry.js';
import { verifyBinary } from './harness-runtime.js';
import { runOfflineAgent } from './harness-seatbelt.js';
import { runDockerTurn } from './docker.js';
import { readLocalFile } from './safe-files.js';
import { requireValid } from './packs.js';
import type { HarnessModel, ModelParameters } from './models.js';
import type { CommandTrace, FileChangeTrace, ReasoningEffort, TokenUsage } from './types.js';

export interface TurnOptions {
  codexHome: string;
  provider?: ReturnType<typeof import('./http-model.js').bridgeConnection>;
  verbosity?: string;
  serviceTier?: 'fast';
  reasoningSummary?: string;
  cwd: string;
  model: string;
  reasoningEffort?: ReasoningEffort;
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  skipGitRepoCheck?: boolean;
  ephemeral?: boolean;
  addDirs?: string[];
  env?: NodeJS.ProcessEnv;
  toolBoundary?: import('./workflow-runtime.js').ToolBoundary;
  prompt: string;
  outputSchemaPath?: string;
  lastMessagePath?: string;
  rawJsonlPath?: string;
  controllerTurn?: number;
  resumeThreadId?: string | null;
  nativeUsage?: import('./app-server.js').NativeUsage;
  timeoutSec: number;
  idleStallMinutes?: number;
  blind?: boolean;
  onInterruptedUsage?: (cumulative: TokenUsage) => void;
  transport?: 'exec' | 'app-server';
  onUserInput?: (question: string, requestSignal?: AbortSignal, isBlocking?: boolean) => Promise<string>;
  docker?: { studioRoot: string; armDir: string; runtimeDigest?: string };
  abortSignal?: AbortSignal;
  /** Cumulative tokens in this attempt, for interruption only. */
  onUsageProgress?: (tokens: number) => void;
  onEvent?: (ev: Record<string, unknown>) => void;
}

export interface TurnResult {
  status?: number;
  finishReason?: 'length' | 'content_filter';
  retryAfterSec?: number;
  transportInterrupted?: boolean;
  resumeFailed?: boolean;
  startFailure?: 'rejected' | 'unconfirmed';
  performedWork?: boolean;
  protocolError?: boolean;
  lineOverflow?: boolean;
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  idleStalled?: boolean;
  awaitingUserInput?: boolean;
  cancelled: boolean;
  threadId: string | null;
  finalMessage: string;
  usage: TokenUsage;
  elapsedMs: number;
  warnings: string[];
  errors: string[];
  commands: CommandTrace[];
  fileChanges: FileChangeTrace[];
  rawJsonlPath: string | null;
}

export type TurnRunner = (options: TurnOptions) => Promise<TurnResult>;
interface AgentHarness {
  readonly id: string;
  runTurn: TurnRunner;
}
export const codexHarness: AgentHarness = { id: defaultHarness, runTurn: runCodexTurn };

export function externalHarness(record: ExternalHarnessDefinition, model: HarnessModel, context: {
  dir: string; armId: string; docker: boolean; runtimeDigest?: string; params?: ModelParameters;
}): AgentHarness {
  requireValid(harnessSupportsModel(record, model), 'The model is incompatible with this harness.');
  requireValid(slugPattern.test(context.armId));
  const armDir = path.join(context.dir, 'arms', context.armId);
  return {
    id: record.id,
    async runTurn(options: TurnOptions) {
      requireValid(options.model === model.id && !options.blind && !options.provider &&
        (!options.resumeThreadId || sessionId.test(options.resumeThreadId)) &&
        (!options.docker || (context.docker && path.resolve(options.docker.armDir) === armDir)),
        'Invalid harness invocation.');
      let prompt = options.prompt;
      if (options.outputSchemaPath) {
        const schema = readLocalFile(options.outputSchemaPath, 256 * 1024);
        requireValid(schema && options.ephemeral && options.sandbox === 'read-only');
        prompt += '\n\nReturn one JSON object conforming to this schema:\n' + JSON.stringify(JSON.parse(schema));
      }
      const opts = { ...options, prompt };
      return recordTurn(opts, async emit => {
        const stream = new HarnessEvents(record, opts.resumeThreadId, emit, opts.cwd, opts.onUsageProgress);
        let malformed = false;
        const line = (value: string) => {
          try { stream.line(value, malformed); } catch { malformed = true; }
        };
        // CLI stderr may contain full provider diagnostics. Keep only a count.
        let warnings = 0;
        const stderr = (s: string) => { if (s.trim()) warnings++; };
        if (!context.docker) verifyBinary(record, context.runtimeDigest);
        try {
          const res = context.docker ?
            await runDockerTurn(opts, opts.docker ?? { studioRoot: path.dirname(path.dirname(context.dir)), armDir },
              line, stderr, { record, model, params: context.params, runtimeDigest: context.runtimeDigest }) :
            await runOfflineAgent(record, opts, armDir, line, stderr);
          if (malformed) stream.errors.push('Malformed event or mismatched session ID.');
          const success = !stream.wasCancelled && !res.cancelled && !res.timedOut && res.exitCode === 0;
          const transportInterrupted = !res.cancelled && !res.timedOut && !malformed && stream.interrupted &&
            (res.exitCode === 0 || !!stream.threadId || 'status' in res);
          if (success && !transportInterrupted && (stream.missingSession || !opts.ephemeral && !stream.threadId)) {
            malformed = true;
            stream.errors.push('The agent did not report a resumable session.');
          }
          const stalledMessage = !malformed && !stream.errors.length && stream.awaitingUserInput && !stream.wasCancelled &&
            (res.cancelled || res.timedOut) ? stream.finalMessage : '';
          stream.finish(success);
          return {
            ok: success && !stream.errors.length && !!stream.finalMessage.trim(),
            process: stream.wasCancelled ? { ...res, cancelled: true } : res, threadId: stream.threadId,
            finalMessage: stream.finalMessage || stalledMessage, usage: stream.usage,
            warnings: warnings ? ['The CLI wrote diagnostics to stderr.'] : [], errors: stream.errors,
            commands: stream.commands, fileChanges: stream.fileChanges, performedWork: stream.performedWork,
            transportInterrupted, finishReason: stream.finishReason, ...(malformed && { protocolError: true }),
            ...(stream.awaitingUserInput && !malformed && { awaitingUserInput: true }),
          };
        } catch (error) {
          if (stream.usage.totalTokens) opts.onInterruptedUsage?.(stream.usage);
          throw error;
        }
      });
    },
  };
}
