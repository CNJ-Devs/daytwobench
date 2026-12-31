import { maxLineBytes } from './process.js';
import { isRecord } from './input.js';
import { readField, tokenCount } from './model-contract.js';
import { addUsage, emptyUsage, parseTurnUsage, type CommandTrace, type FileChangeTrace } from './types.js';
import { redactSecrets, turnCounters } from './codex-home.js';
import type { ExternalHarnessDefinition } from './harness-registry.js';

type Json = Record<string, unknown>;
const obj = (value: unknown): Json => isRecord(value) ? value : {};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const str = (v: unknown) => typeof v === 'string' ? v : '';
const publicId = (id: unknown) => typeof id === 'string' ? redactSecrets(id) : typeof id === 'number' ? id : undefined;
export function isEventItem(value: unknown): value is Json & { type: string } {
  return isRecord(value) && typeof value.type === 'string' && !!value.type.trim();
}
export function isTurnEnd(type: unknown) {
  return type === 'turn.completed' || type === 'turn.failed' || type === 'turn.cancelled';
}
// Validate the complete receipt, including cached and combined counts. Keep
// only counters that were actually supplied, never arbitrary provider fields.
export function turnReceipt(raw: unknown) {
  const usage = parseTurnUsage(raw);
  const receipt: Record<string, number> = {};
  if (isRecord(raw)) for (const [field, key] of Object.entries(turnCounters)) {
    if (Object.hasOwn(raw, field)) receipt[field] = usage[key];
  }
  return { usage, receipt };
}
export function resetsReply(type: unknown) {
  return ['agent_message', 'command_execution', 'file_change', 'file_read', 'tool_call', 'mcp_tool_call'].includes(str(type));
}

const userInputTools = new Set(['request_user_input', 'request_user_input_async']);
const waitTools = new Set(['sleep', 'sleep_tool', 'clock.sleep']);
export function toolCallName(item: unknown) {
  if (!isRecord(item) || item.type !== 'tool_call') return '';
  return (str(item.name).trim() || str(item.tool).trim()).toLowerCase();
}
export function isUserInputToolItem(item: unknown) {
  return userInputTools.has(toolCallName(item));
}
export function isWaitOrInputToolItem(item: unknown) {
  if (!isRecord(item)) return false;
  if (item.type === 'sleep') return true;
  const name = toolCallName(item);
  return waitTools.has(name) || userInputTools.has(name);
}
export function itemResetsReply(item: Json) {
  return resetsReply(item.type) && !isWaitOrInputToolItem(item);
}

const shells = new Set(['bash', 'shell', 'terminal']);
const actionFailed = (status: unknown) =>
  status === 'failed' || status === 'declined' || status === 'cancelled' || status === 'error';
// Unknown tools may have side effects even without a path or a completion event.
const readTools = new Set(['read', 'readfile', 'read_file']);
export function mayChangeWorkspace(item: Json) {
  return item.type === 'command_execution' || item.type === 'file_change' || item.type === 'mcp_tool_call' ||
    item.type === 'tool_call' && !readTools.has(toolCallName(item)) && !isWaitOrInputToolItem(item);
}

export const sessionId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,191}$/;
// Only emit the common event vocabulary. Raw provider responses, chain-of-thought,
// tool results, headers and environment dumps are never copied into evidence.
export class HarnessEvents {
  threadId: string | null;
  finalMessage = '';
  finishReason?: 'length' | 'content_filter';
  usage = emptyUsage();
  performedWork = false;
  awaitingUserInput = false;
  commands: CommandTrace[] = [];
  fileChanges: FileChangeTrace[] = [];
  errors: string[] = [];
  private readonly pending = new Map<string, Json>();
  private started = false;
  private delivered = false;
  private terminal = false;
  private receiptsOnly = false;
  private foreignSession = false;
  private rawSession?: string;
  private cancelled = false;
  get wasCancelled() { return this.cancelled; }
  private readonly claudeReceipts = new Map<string, number[]>();
  private stepIds = new Set<string>();
  private openCodeText = '';
  constructor(private readonly spec: ExternalHarnessDefinition, resume: string | null | undefined,
    private readonly emit: (value: Json) => void, private readonly cwd: string,
    private readonly progress?: (tokens: number) => void) {
    if (resume && !sessionId.test(resume)) throw new Error('Invalid harness session.');
    this.rawSession = resume ?? undefined;
    this.threadId = resume ? redactSecrets(resume) : null;
  }
  private item(type: string, data: Json) { this.emit({ type: 'item.completed', item: { type, ...data } }); }
  private session(value: unknown) {
    if (value === undefined || value === null) return;
    const id = str(value);
    this.foreignSession = !sessionId.test(id) || (!!this.rawSession && id !== this.rawSession);
    if (this.foreignSession) throw new Error('Unexpected harness session.');
    this.rawSession = id;
    // After a protocol error, bind subsequent receipts without publishing a resumable session.
    if (this.receiptsOnly) return;
    this.threadId = redactSecrets(id);
    if (!this.started) {
      this.started = true;
      this.emit({ type: 'thread.started', thread_id: this.threadId });
    }
  }
  private message(text: unknown) {
    if (this.receiptsOnly) return;
    if (typeof text !== 'string' || !text.trim()) return;
    this.finalMessage = redactSecrets(text);
    this.item('agent_message', { text: this.finalMessage });
  }
  private cost(input: unknown, read: unknown, output: unknown, reasoning?: unknown, write?: unknown, inclusive = false) {
    const cached = tokenCount(read);
    const gross = inclusive ? tokenCount(input) : tokenCount(input) + cached + tokenCount(write);
    this.usage = addUsage(this.usage, parseTurnUsage({ input_tokens: gross, cached_input_tokens: Math.min(cached, gross),
      output_tokens: tokenCount(output), reasoning_output_tokens: tokenCount(reasoning) }));
    if (gross || output) this.progress?.(this.usage.totalTokens);
  }
  private path(file: unknown) {
    const name = str(file);
    return name.startsWith(this.cwd + '/') ? name.slice(this.cwd.length + 1) : name;
  }
  private command(raw: unknown, code: unknown, failed = false, completed = false, id?: string | number) {
    const command = redactSecrets(str(raw));
    if (!command.trim()) return;
    const invalidCode = code !== undefined && code !== null && (typeof code !== 'number' || !Number.isInteger(code));
    const exitCode = typeof code === 'number' && Number.isInteger(code) ? code : null;
    const status = failed || (exitCode !== null && exitCode !== 0) ? 'failed' :
      !invalidCode && (exitCode === 0 || completed) ? 'completed' : 'unknown';
    this.commands.push({ command, exitCode, status });
    this.item('command_execution', { command, exit_code: exitCode, status, ...(id !== undefined && { id: publicId(id) }) });
  }
  private file(raw: unknown, read: boolean, failed = false, kind = 'update') {
    const path = redactSecrets(this.path(raw));
    if (!path.trim()) return;
    const status = failed ? 'failed' : 'completed';
    if (read) this.item('file_read', { path, status });
    else {
      const change = { path, kind: ['add', 'delete', 'update'].includes(kind) ? kind : redactSecrets(kind) };
      if (!failed) this.fileChanges.push(change);
      this.item('file_change', { changes: [change], status });
    }
  }
  private commandStarted(command: unknown, id: unknown) {
    if (str(command).trim()) this.emit({ type: 'item.started',
      item: { type: 'command_execution', command: redactSecrets(str(command)), id: publicId(id) } });
  }
  private toolStarted(name: unknown, value: unknown, id?: string) {
    if (shells.has(str(name).toLowerCase())) this.commandStarted(obj(value).command, id);
  }
  private tool(name: unknown, value: unknown, failed: boolean, code?: unknown, completed = false, id?: string) {
    const input = obj(value);
    const tool = str(name).toLowerCase();
    const file = input.file_path ?? input.filePath ?? input.path;
    failed ||= Number.isInteger(code) && code !== 0;
    if (shells.has(tool)) {
      this.command(str(input.command).trim() ? input.command : '[' + tool + ']', code, failed, completed, id);
    } else if (str(file).trim() && readTools.has(tool)) this.file(file, true, failed);
    else if (str(file).trim() && ['edit', 'write', 'multiedit', 'notebookedit', 'write_file'].includes(tool)) this.file(file, false, failed);
    else if (tool) {
      const label = redactSecrets(str(name));
      this.item('tool_call', { name: (label === name ? redactSecrets(tool) : label).slice(0, 100), status: failed ? 'failed' : 'completed' });
    }
  }
  private failed() { if (!this.errors.length) this.errors.push('The agent reported a failed turn.'); }
  private observedCacheWrite = false;
  private claudeCost(value: unknown, messageId?: string) {
    const u = obj(value);
    const fields = [u.input_tokens, u.cache_read_input_tokens, u.output_tokens, u.cache_creation_input_tokens];
    const counts = fields.map(tokenCount);
    if (messageId === undefined) {
      // A complete terminal receipt supersedes the provisional per-message totals.
      if (this.usage.totalTokens && (counts.reduce((sum, n) => sum + n, 0) < this.usage.totalTokens ||
          this.usage.cachedInputTokens > 0 && fields[1] === undefined || this.observedCacheWrite && fields[3] === undefined ||
          fields.some((v, i) => v !== counts[i] && !(i % 2 && v === undefined)))) return;
      this.usage = emptyUsage();
    } else if (messageId) {
      // A CLI can repeat a message for each content block with growing counters.
      const previous = this.claudeReceipts.get(messageId) ?? [0, 0, 0, 0];
      this.claudeReceipts.set(messageId, counts.map((n, i) => Math.max(n, previous[i])));
      for (const [i, n] of counts.entries()) counts[i] = Math.max(0, n - previous[i]);
    }
    this.observedCacheWrite ||= counts[3] > 0;
    this.cost(counts[0], counts[1], counts[2], undefined, counts[3]);
  }
  private claude(event: Json) {
    if (!this.delivered || this.rawSession) this.session(event.session_id);
    if (this.delivered || this.foreignSession) return;
    if (!this.receiptsOnly && event.type === 'system' && event.subtype === 'compact_boundary') this.emit({ type: 'context.compacted' });
    if (event.type === 'assistant' || event.type === 'user') {
      const message = obj(event.message);
      if (event.type === 'assistant') this.claudeCost(message.usage, str(message.id));
      if (this.receiptsOnly) return;
      for (const item of list(message.content)) {
        const block = obj(item);
        if (event.type === 'assistant' && block.type === 'text') this.message(block.text);
        if (block.type === 'tool_use' && typeof block.id === 'string') {
          this.performedWork ||= !readTools.has(str(block.name).toLowerCase());
          if (!this.pending.has(block.id)) this.toolStarted(block.name, block.input, block.id);
          this.pending.set(block.id, block);
        }
        if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          const use = this.pending.get(block.tool_use_id);
          if (use) {
            const result = obj(event.tool_use_result);
            this.tool(use.name, use.input, block.is_error === true || result.interrupted === true, result.exitCode ?? result.exit_code, true, block.tool_use_id);
            this.pending.delete(block.tool_use_id);
          }
        }
      }
    }
    if (event.type === 'result') {
      this.claudeCost(event.usage);
      const result = redactSecrets(str(event.result));
      if (event.is_error === true || event.subtype && event.subtype !== 'success') this.failed();
      else if (!result.trim()) this.failed();
      else if (result !== this.finalMessage) this.message(result);
      this.delivered = true;
    }
  }
  private opencode(event: Json) {
    const part = obj(event.part);
    this.session(event.sessionID);
    this.session(part.sessionID);
    if (this.foreignSession || (this.receiptsOnly && event.type !== 'step_finish')) return;
    if (event.type === 'error') this.failed();
    if (event.type === 'text') {
      this.delivered = false;
      this.finalMessage = '';
      // A credential may straddle fragments. Only publish the assembled text.
      this.openCodeText += str(part.text);
    }
    if (event.type === 'step_start' || event.type === 'tool_use') {
      this.openCodeText = '';
      this.finalMessage = '';
      this.delivered = false;
    }
    if (event.type === 'tool_use') {
      this.performedWork ||= !readTools.has(str(part.tool).toLowerCase());
      const state = obj(part.state);
      const id = str(part.callID) || str(part.id) || undefined;
      if (state.status === 'running') this.toolStarted(part.tool, state.input, id);
      else if (state.status !== 'pending') {
        const meta = obj(state.metadata);
        this.tool(part.tool, state.input, actionFailed(state.status),
          meta.exit ?? meta.exitCode ?? meta.exit_code, state.status === 'completed', id);
      }
    }
    if (event.type === 'step_finish') {
      const id = str(part.id);
      if (id && this.stepIds.has(id)) return;
      if (id) this.stepIds.add(id);
      const u = obj(part.tokens), cache = obj(u.cache);
      this.cost(u.input, cache.read, tokenCount(u.output) + tokenCount(u.reasoning), u.reasoning, cache.write);
      if (this.openCodeText) this.message(this.openCodeText);
      this.openCodeText = '';
      this.delivered = part.reason !== 'tool-calls' && part.reason !== 'tool-use';
      if (!this.delivered) this.finalMessage = '';
      if (part.reason === 'error') this.failed();
      if (part.reason === 'length' || part.reason === 'content-filter') {
        this.finishReason = part.reason === 'length' ? 'length' : 'content_filter';
        this.errors.push('Incomplete OpenCode step: ' + part.reason);
      }
    }
    if (event.type === 'compaction') this.emit({ type: 'context.compacted' });
  }
  private normalized(event: Json) {
    this.session(event.thread_id);
    if (this.foreignSession) return;
    if (event.type === 'turn.started') {
      if (!this.receiptsOnly) {
        // Close a preceding turn without duplicating its accumulated usage.
        if (this.terminal) this.emit({ type: this.cancelled ? 'turn.cancelled' : this.errors.length ? 'turn.failed' : 'turn.completed' });
        this.emit({ type: 'turn.started' });
      }
      this.terminal = this.delivered = false;
      this.finalMessage = '';
      this.awaitingUserInput = false;
    }
    if (this.terminal) throw new Error('Unexpected event after turn termination.');
    if (event.type === 'turn.cancelled') this.cancelled = true;
    if (event.type === 'turn.failed' || event.type === 'turn.cancelled' || event.type === 'error') this.failed();
    if (isTurnEnd(event.type)) {
      const receipt = parseTurnUsage(event.usage);
      this.usage = addUsage(this.usage, receipt);
      if (receipt.totalTokens) this.progress?.(this.usage.totalTokens);
      this.awaitingUserInput = false;
      this.terminal = this.delivered = true;
      return;
    }
    if (this.receiptsOnly) return;
    if (event.type === 'context.compacted') this.emit({ type: event.type });
    if (event.type === 'item.started' || event.type === 'item.completed') {
      if (!isEventItem(event.item)) throw new Error('Invalid harness item.');
      if (itemResetsReply(event.item)) {
        this.finalMessage = '';
        if (event.item.type !== 'agent_message') this.awaitingUserInput = false;
      }
      if (isUserInputToolItem(event.item)) this.awaitingUserInput = true;
      this.performedWork ||= mayChangeWorkspace(event.item);
      const item = event.item;
      const id = typeof item.id === 'string' || typeof item.id === 'number' ? item.id : undefined;
      if (event.type === 'item.started') {
        if (item.type === 'command_execution') this.commandStarted(item.command, id);
        return;
      }
      const failed = actionFailed(item.status);
      if (item.type === 'agent_message') {
        if (failed) this.failed();
        else this.message(item.text);
      }
      else if (item.type === 'command_execution') {
        this.command(item.command, item.exit_code ?? item.exitCode, failed, item.status === 'completed', id);
      }
      else if (item.type === 'file_change') for (const raw of list(item.changes)) {
        const change = obj(raw);
        this.file(change.path, false, failed, str(change.kind) || 'update');
      }
      else if (item.type === 'file_read') this.file(item.path, true, failed);
      else if (item.type === 'mcp_tool_call') this.item('mcp_tool_call', { status: failed ? 'failed' : 'completed' });
      else if (item.type === 'tool_call') {
        const input = obj(item.input);
        const code = item.exit_code ?? item.exitCode ?? input.exit_code ?? input.exitCode;
        this.tool(toolCallName(item), input, failed, code, item.status === 'completed');
      }
      else if (item.type === 'error' && item.severity !== 'warning') this.failed();
    }
  }
  private mapped(raw: Json) {
    const fields = this.spec.fields!;
    // Preserve numeric receipts and the failure bit, never raw error text.
    const failed = Boolean(readField(raw, fields.error));
    const code = readField(raw, fields.exitCode);
    const count = (path?: string) => tokenCount(readField(raw, path));
    const input = count(fields.inputTokens), cached = count(fields.cachedTokens), output = count(fields.outputTokens);
    const rawText = readField(raw, fields.text);
    const hasText = typeof rawText === 'string' && rawText.trim().length > 0;
    const field = (name: keyof typeof fields) => str(readField(raw, fields[name]));
    this.session(readField(raw, fields.sessionId));
    if (this.foreignSession) return;
    this.cost(input, cached, output, undefined, undefined, true);
    if (this.receiptsOnly) return;
    if (failed) this.failed();
    const command = field('command'), read = field('fileRead'), edited = field('fileEdited');
    const action = command.trim() || read.trim() || edited.trim();
    // A standalone empty reply retires progress. Null placeholders on usage events do not.
    const receipt = [fields.inputTokens, fields.cachedTokens, fields.outputTokens].some(path => readField(raw, path) != null);
    if (action || hasText || typeof rawText === 'string' && !receipt) {
      this.finalMessage = '';
      this.delivered = false;
    }
    this.command(command, code, failed);
    this.file(read, true, failed);
    this.file(edited, false, failed);
    if (hasText) {
      this.message(rawText);
      this.delivered = true;
    }
  }
  line(line: string, receiptsOnly = false) {
    this.receiptsOnly = receiptsOnly;
    if (Buffer.byteLength(line, 'utf8') > maxLineBytes) throw new Error('Harness event too large.');
    if (!line.trim()) return;
    const raw: unknown = JSON.parse(line);
    if (!isRecord(raw)) throw new Error('Expected a JSON object for each harness event.');
    // Parse receipts against the original protocol keys. Each adapter sanitizes
    // session IDs, messages and tool payloads before retaining or emitting them.
    switch (this.spec.events) {
      case 'mapped-jsonl': return this.mapped(raw);
      case 'claude-jsonl': return this.claude(raw);
      case 'opencode-jsonl': return this.opencode(raw);
      case 'normalized-jsonl': return this.normalized(raw);
    }
  }
  // A missing terminal event without an explicit failure is an interrupted stream.
  // Capture this before finish() converts all incomplete turns into failure events.
  get interrupted() {
    return !this.terminal && this.errors.length === 0 && (!this.delivered || !this.finalMessage.trim());
  }
  get missingSession() {
    return this.spec.events === 'mapped-jsonl' && !!this.spec.fields?.sessionId && !!this.threadId && !this.started;
  }
  finish(success: boolean) {
    if (this.spec.events === 'opencode-jsonl' && this.openCodeText.trim() && !this.delivered) this.message(this.openCodeText);
    this.openCodeText = '';
    if (!success || this.missingSession || !this.delivered || !this.finalMessage.trim() || this.pending.size) this.failed();
    const u = this.usage;
    const usage = { input_tokens: u.inputTokens, cached_input_tokens: u.cachedInputTokens,
      output_tokens: u.outputTokens, reasoning_output_tokens: u.reasoningOutputTokens };
    if (this.errors.length) {
      this.finalMessage = '';
      this.emit({ type: this.cancelled ? 'turn.cancelled' : 'turn.failed', usage, error: { message: redactSecrets(this.errors[0]) } });
    } else this.emit({ type: 'turn.completed', usage });
  }
}
