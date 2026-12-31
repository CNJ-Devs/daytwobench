import { isRecord, optionalJson } from './input.js';
import { isEventItem, isTurnEnd, isUserInputToolItem, itemResetsReply, mayChangeWorkspace, turnReceipt } from './harness-events.js';
import { cliChoices } from './model-contract.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  codexProcessEnv, prepareCodexTurn, redactSecrets, redactValue, validateCodexModel,
} from './codex-home.js';
import { responseStatus } from './backoff.js';
import { executable } from './host-requirements.js';
import { overlap } from './tools.js';
import { checkedDirectory } from './safe-files.js';
import { spawnManaged, type ManagedRunResult } from './process.js';
import { recordTurn } from './turn-output.js';
import { addUsage, emptyUsage, type CommandTrace, type FileChangeTrace, type TokenUsage } from './types.js';
import type { TurnOptions, TurnResult } from './harness.js';

// Resolve the host tool before applying any arm-specific PATH entries.
function hostCodex() {
  // An absolute fallback fails closed when the CLI is unavailable.
  return executable('codex') ?? path.join(path.dirname(process.execPath), 'codex');
}

// A tool may provide a program named node or codex. Keep the bootstrap
// PATH under host control. Only the sandboxed shell gets the declared PATH.
export function agentProcessEnv(opts: TurnOptions) {
  if (!opts.toolBoundary?.readOnlyDirs.length) return codexProcessEnv(opts.codexHome, opts.env);
  const { PATH: _, ...runtime } = opts.env ?? {};
  return codexProcessEnv(opts.codexHome, runtime);
}

export function providerSettings(opts: TurnOptions) {
  const flags: string[] = [];
  const dirs = opts.toolBoundary?.readOnlyDirs;
  if (dirs?.length) {
    const writable = [opts.cwd, opts.codexHome, ...(opts.addDirs ?? []).map(dir => path.resolve(opts.cwd, dir))]
      .map(dir => fs.realpathSync(dir));
    if (opts.docker || opts.sandbox !== 'workspace-write' || dirs.some(dir =>
      checkedDirectory(dir) !== dir || writable.some(root => overlap(root, dir)))) {
      throw new Error('A tool directory cannot be a writable sandbox root.');
    }
    flags.push('-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
      '-c', 'sandbox_workspace_write.exclude_slash_tmp=true');
    if (opts.env?.PATH) flags.push('-c', 'shell_environment_policy.set.PATH=' + JSON.stringify(opts.env.PATH));
  }
  if (opts.verbosity) {
    if (!cliChoices.verbosity.includes(opts.verbosity)) throw new Error('Invalid model verbosity.');
    flags.push('-c', 'model_verbosity=' + JSON.stringify(opts.verbosity));
  }
  if (opts.serviceTier) {
    if (opts.serviceTier !== 'fast') throw new Error('Invalid model speed.');
    flags.push('-c', 'service_tier="fast"');
  }
  if (opts.reasoningSummary) {
    if (!cliChoices.reasoningSummary.includes(opts.reasoningSummary)) throw new Error('Invalid reasoning summary.');
    flags.push('-c', 'model_reasoning_summary=' + JSON.stringify(opts.reasoningSummary));
  }
  if (opts.provider) {
    const base = opts.provider.base;
    if (!/^http:\/\/127\.0\.0\.1:\d+\/[\da-f-]{36}$/.test(base)) throw new Error('Unsafe model bridge.');
    flags.push('-c', 'model_provider="daytwobench_local"');
    for (const [name, value] of Object.entries({
      name: 'DayTwoBench', base_url: base, wire_api: 'responses', requires_openai_auth: false, supports_websockets: false,
    })) flags.push('-c', 'model_providers.daytwobench_local.' + name + '=' + JSON.stringify(value));
  }
  return flags;
}

function buildCodexArgs(opts: TurnOptions): string[] {
  const args = opts.resumeThreadId ? ['exec', 'resume', opts.resumeThreadId] : ['exec'];
  args.push(...providerSettings(opts), '-m', opts.model);
  if (opts.reasoningEffort) args.push('-c', `model_reasoning_effort=${opts.reasoningEffort}`);
  args.push(
    '-c', 'features.skip_host_skill_discovery=true',
    '-c', 'features.hooks=false',
    '-c', 'approval_policy="never"',
    '--disable', 'defer_async_user_messaging',
  );
  if (opts.blind) {
    for (const feature of ['shell_tool', 'unified_exec', 'plugins', 'apps', 'multi_agent', 'browser_use', 'computer_use', 'image_generation', 'code_mode']) {
      args.push('-c', `features.${feature}=false`);
    }
    args.push('-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0');
  }

  if (!opts.resumeThreadId) {
    args.push('-s', opts.sandbox, '-C', opts.cwd);
    for (const dir of opts.addDirs ?? []) args.push('--add-dir', dir);
  }

  if (opts.skipGitRepoCheck) args.push('--skip-git-repo-check');
  if (opts.ephemeral) args.push('--ephemeral');
  if (opts.outputSchemaPath) args.push('--output-schema', opts.outputSchemaPath);

  args.push('--json', '-');
  return args;
}

export async function runCodexTurn(opts: TurnOptions): Promise<TurnResult> {
  try {
    validateCodexModel(opts.model, opts.reasoningEffort);
    if (opts.ephemeral && opts.resumeThreadId) opts = { ...opts, resumeThreadId: undefined };
    if (opts.resumeThreadId?.startsWith('-')) throw new Error('Invalid Codex thread ID');
    const source = prepareCodexTurn(opts.codexHome);
    return await recordTurn(opts, emit => executeTurn(opts, emit), source);
  } catch (error) {
    throw new Error(redactSecrets(error instanceof Error ? error.message : 'Codex turn failed'));
  }
}

async function executeTurn(opts: TurnOptions, emit: NonNullable<TurnOptions['onEvent']>) {
  let rawThreadId: string | null = opts.resumeThreadId ?? null;
  let threadId: string | null = opts.resumeThreadId ? redactSecrets(opts.resumeThreadId) : null;
  let finalMessage = '';
  let performedWork = false;
  let awaitingUserInput = false;
  let completed = false, failed = false, cancelled = false, terminal = false;
  let activeThread: boolean = false, malformed: boolean = false, identityMismatch: boolean = false;
  let usage: TokenUsage = emptyUsage();
  const warnings: string[] = [];
  let terminalStatus: number | undefined, diagnosticStatus: number | undefined;
  const errors: string[] = [];
  const commands: CommandTrace[] = [];
  const fileChanges: FileChangeTrace[] = [];

  const args = buildCodexArgs(opts);
  const childEnv = opts.docker ? undefined : agentProcessEnv(opts);
  let appServer = !opts.docker && opts.transport === 'app-server' && !!opts.onUserInput;

  // Stream callbacks run outside the spawn promise. Report failures through the
  // caller instead of letting an uncaught exception dump the offending event.
  let streamError: Error | undefined;
  const guarded = (consume: (line: string) => void) => (line: string) => {
    try {
      consume(line);
    } catch {
      streamError ??= new Error('Could not process Codex output');
    }
  };

  function malformedEvent() {
    malformed = failed = true;
    finalMessage = '';
    awaitingUserInput = false;
    errors.push('Malformed Codex event.');
  }
  const onLine = guarded(line => {
    if (identityMismatch) return;
    if (!line.trimStart().startsWith('{')) return;
    const raw = optionalJson(line);
    if (!isRecord(raw)) {
      if (activeThread && !terminal && !malformed) malformedEvent();
      return;
    }
    const rawType = typeof raw.type === 'string' ? raw.type : undefined;
    const closing = isTurnEnd(rawType);
    // Drain only accounting boundaries after a sink or protocol failure. Never call that sink again.
    if ((streamError || malformed) && rawType !== 'turn.started' && !closing) return;
    if (rawType === 'turn.started') {
      activeThread = true;
      terminal = false;
    }
    if (terminal && rawType !== 'thread.started') return;
    if ((rawType === 'item.started' || rawType === 'item.completed') && !isEventItem(raw.item)) return malformedEvent();
    if (closing) terminal = true;
    const billed = closing && raw.usage !== undefined ? turnReceipt(raw.usage) : undefined;
    if (billed) delete raw.usage;
    const event = redactValue(raw);
    if (billed) {
      event.usage = billed.receipt;
      usage = addUsage(usage, billed.usage);
      // Model bridges and app-server report live totals themselves.
      if (billed.usage.totalTokens && !streamError && !opts.provider && !appServer) opts.onUsageProgress?.(usage.totalTokens);
    }
    const rawItem = isRecord(raw.item) ? raw.item : undefined;
    const item = isRecord(event.item) ? event.item : undefined;
    if (rawType === 'thread.started') {
      const id = raw.thread_id;
      if (typeof id !== 'string' || !id.trim() || id.startsWith('-') || (rawThreadId && rawThreadId !== id)) {
        identityMismatch = true;
        throw new Error('Unexpected Codex thread.');
      }
      rawThreadId = id;
      threadId = redactSecrets(id);
      activeThread = true;
    } else if ((rawType === 'item.started' || rawType === 'item.completed') && rawItem && item) {
      activeThread = true;
      if (itemResetsReply(rawItem)) {
        finalMessage = '';
        if (rawItem.type !== 'agent_message') awaitingUserInput = false;
      }
      if (!appServer && isUserInputToolItem(rawItem)) awaitingUserInput = true;
      performedWork ||= mayChangeWorkspace(rawItem);
      if (rawType === 'item.started') return emit(event);
      if (rawItem.type === 'agent_message') {
        if (rawItem.status === 'failed' || rawItem.status === 'declined') {
          failed = true;
          errors.push('The agent reported a failed answer.');
        } else if (typeof item.text === 'string' && item.text.trim()) finalMessage = item.text;
      } else if (rawItem.type === 'command_execution') {
        commands.push({
          command: String(item.command ?? ''),
          exitCode: typeof rawItem.exit_code === 'number' ? rawItem.exit_code : null,
          status: rawItem.status === 'declined' ? 'failed' : String(rawItem.status ?? ''),
        });
      } else if (rawItem.type === 'file_change' && rawItem.status !== 'declined' && rawItem.status !== 'failed' && Array.isArray(item.changes)) {
        for (const change of item.changes) {
          if (change?.path) fileChanges.push({ path: String(change.path), kind: change.kind ? String(change.kind) : undefined });
        }
      } else if (rawItem.type === 'error') {
        const messages = rawItem.severity === 'warning' ? warnings : errors;
        messages.push(String(item.message ?? ''));
      }
    } else if (rawType === 'turn.started') {
      completed = false;
      finalMessage = '';
      awaitingUserInput = false;
    } else if (rawType === 'turn.cancelled') {
      cancelled = true;
      awaitingUserInput = false;
    } else if (rawType === 'turn.completed') {
      completed = true;
      awaitingUserInput = false;
    } else if (rawType === 'error' || rawType === 'turn.failed') {
      if (rawType === 'turn.failed') {
        failed = true;
        awaitingUserInput = false;
      }
      const detail = isRecord(event.error) ? event.error.message : undefined;
      const message = String(event.message ?? detail ?? JSON.stringify(event));
      if (failed) terminalStatus = responseStatus(message);
      errors.push(message);
    }
    if (!streamError && !malformed) emit(event);
  });
  const onErrorLine = guarded(line => {
    if (streamError) return;
    const code = responseStatus(line);
    if (code) diagnosticStatus = code;
    const message = code ? 'HTTP ' + code : redactSecrets(line);
    if (message.trim()) opts.onEvent?.({ type: 'stderr', message });
  });
  const exec = () => spawnManaged({
    cmd: hostCodex(), args, cwd: opts.cwd, env: childEnv, stdin: opts.prompt,
    timeoutMs: opts.timeoutSec > 0 ? opts.timeoutSec * 1000 : undefined,
    idleStallMinutes: opts.idleStallMinutes, captureLimit: 64 * 1024, abortSignal: opts.abortSignal,
    onStdoutLine: onLine, onStderrLine: onErrorLine,
  });
  let res: ManagedRunResult & Pick<TurnResult, 'status' | 'resumeFailed' | 'startFailure'>;
  try {
    if (opts.docker) {
      const { runDockerTurn } = await import('./docker.js');
      res = await runDockerTurn(opts, opts.docker, onLine, onErrorLine);
    } else if (appServer) {
      const { runAppServerTurn, NativeUnavailableError } = await import('./app-server.js');
      try {
        res = await runAppServerTurn(opts, hostCodex(), onLine, onErrorLine, text => {
          if (!malformed && !streamError) finalMessage = redactSecrets(text);
        });
      } catch (error) {
        // Never replay a turn after agent work may have started.
        if (!(error instanceof NativeUnavailableError) || opts.abortSignal?.aborted) throw error;
        opts.onEvent?.({ type: 'transport.fallback', transport: 'exec' });
        appServer = false;
        res = await exec();
      }
    } else {
      res = await exec();
    }
    if (streamError) throw streamError;
  } catch (error) {
    // A bridged model accounts for its own HTTP receipts on failure.
    if (!opts.provider && usage.totalTokens) opts.onInterruptedUsage?.(usage);
    throw error;
  }

  if (res.exitCode !== 0 || failed) res.status ??= terminalStatus ?? diagnosticStatus;
  return {
    process: cancelled ? { ...res, cancelled: true } : res,
    ok: !cancelled && completed && !!finalMessage.trim() && !failed && res.exitCode === 0 && !res.timedOut && !res.cancelled,
    ...(res.resumeFailed && { resumeFailed: true }),
    ...(res.startFailure && { startFailure: res.startFailure }),
    ...(Boolean(malformed) && { protocolError: true }),
    ...(Boolean(awaitingUserInput) && { awaitingUserInput: true }),
    transportInterrupted: !terminal && !res.cancelled && !res.timedOut && !errors.length,
    threadId, finalMessage, usage, warnings, errors, commands, fileChanges, performedWork,
  };
}
