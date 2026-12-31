import { singleLineControl, unsafeProcessPath } from './patterns.js';
import { isRecord } from './input.js';
import { HarnessId, mappedPath } from './catalog-schema.js';
import { sandboxModes, type SandboxMode } from './tool-contract.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createDefinition, definitionIds, readLocalFile, recoverPublication, writeLocalFile } from './safe-files.js';
import { CatalogError, requireValid } from './packs.js';
import { publicOutput } from './public-output.js';
import { portableText } from './workflow-runtime.js';
import { hashBuffer } from './hash.js';
import { executable } from './host-requirements.js';
import { runOffline } from './offline.js';
import { builtInHarnesses, defaultHarness, protocols } from './harness-contract.js';
import type { RunState } from './types.js';

const program = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,79}$/)
  .refine(name => {
    const executable = name.replace(/\.exe$/i, '');
    return !/^(?:(?:ba|da|z|k|c|tc|fi)?sh|env|node|bun|deno|python[\d.]*|perl|php|ruby|osascript|powershell|pwsh|cmd)$/i.test(executable) &&
      !/^(?:xargs|sudo|doas|git|docker|npx|pnpm|npm|yarn|ssh|curl|wget|open|launchctl)$/i.test(executable);
  });
const placeholders = /\{\{(?:model|sessionId|baseUrl)\}\}/g;
function portableLine(value: string) {
  const literal = value.replace(/\{\{baseUrl\}\}(?=\/)/g, 'provider').replace(placeholders, '');
  return portableText(value) && portableText(literal) &&
    !/[{\[]\/\S/.test(literal);
}
const text = z.string().trim().min(1).max(96).refine(v => !singleLineControl.test(v));
const argument = z.string().min(1).max(256).refine(v => !singleLineControl.test(v) && !/[\\\x60$;|&<>]/.test(v) &&
  !/(?:^|[/:=])\.\.(?:\/|$)|--(?:auth|api[-_]?key|token|secret|password|headers?|config|settings)(?:$|=)/i.test(v) &&
  !/[{}]/.test(v.replace(placeholders, '')));
const envName = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)
  .refine(key => !/^(?:PATH|HOME|USER|ENV|SHELL|IFS|PWD|TMP|TEMP|TMPDIR|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|BASH_ENV)$/.test(key) &&
    !/^(?:GIT|XDG|NODE|DYLD|LD|BASH|ZSH|SSH|DAYTWOBENCH|ISSUE|FORGE|CODEX|NPM|PYTHON|RUBY|PERL)_/.test(key));
const field = mappedPath(120, 8);
const mappings = z.object({
  sessionId: field, text: field, inputTokens: field.optional(), cachedTokens: field.optional(),
  outputTokens: field.optional(), command: field.optional(), exitCode: field.optional(),
  fileEdited: field.optional(), fileRead: field.optional(), error: field.optional(),
}).strict();

const nativeHarnessFields = z.object({
  schemaVersion: z.literal(1),
  id: z.literal(defaultHarness),
  displayName: text,
  executable: z.literal('codex'),
  protocol: z.literal('openai-responses'),
  events: z.literal('normalized-jsonl'),
  providerEnv: z.object({ baseUrl: z.literal('OPENAI_BASE_URL') }).strict(),
}).strict();

const externalHarnessFields = z.object({
  schemaVersion: z.literal(1), id: HarnessId, displayName: text, executable: program,
  protocol: z.enum(protocols),
  events: z.enum(['normalized-jsonl', 'claude-jsonl', 'opencode-jsonl', 'mapped-jsonl']),
  fields: mappings.optional(),
  args: z.array(argument).max(48),
  resumeArgs: z.array(argument).min(1).max(16),
  providerEnv: z.object({
    baseUrl: envName.refine(k => /_(?:BASE_URL|API_BASE|ENDPOINT)$/.test(k)),
    apiKey: envName.refine(k => /_(?:API_KEY|TOKEN)$/.test(k)).optional(),
  }).strict().optional(),
}).strict();
export type NativeHarnessDefinition = z.infer<typeof nativeHarnessFields>;
export type ExternalHarnessDefinition = z.infer<typeof externalHarnessFields>;
export type HarnessDefinition = NativeHarnessDefinition | ExternalHarnessDefinition;
export function isExternalHarness(record: HarnessDefinition): record is ExternalHarnessDefinition {
  return 'args' in record;
}

export function portableHarness(spec: HarnessDefinition, root: string) {
  // Only an exact, public built-in is independent of local redaction.
  const known = builtInDefinition(spec.id);
  if (known && JSON.stringify(spec) === JSON.stringify(known)) return structuredClone(known);
  // Provider bindings are validated environment names. Filter their string values
  // separately so that the field named apiKey is never mistaken for a secret.
  const portable = publicOutput(spec, root);
  if (isExternalHarness(spec) && spec.providerEnv?.apiKey && isExternalHarness(portable) && portable.providerEnv) {
    portable.providerEnv.apiKey = publicOutput(spec.providerEnv.apiKey, root);
  }
  return portable;
}

function checkBindings(value: ExternalHarnessDefinition, ctx: z.RefinementCtx) {
  const all = [...value.args, ...value.resumeArgs];
  if (!value.resumeArgs.some(a => a.includes('{{sessionId}}')) || value.args.some(a => a.includes('{{sessionId}}')) ||
      (value.events === 'mapped-jsonl') !== !!value.fields ||
      (value.protocol === 'offline' && (value.providerEnv || all.some(a => a.includes('{{baseUrl}}')))) ||
      (value.protocol !== 'offline' && !value.providerEnv && !value.args.some(a => a.includes('{{baseUrl}}'))) ||
      (value.protocol !== 'offline' && !value.args.some(a => a.includes('{{model}}')))) {
    ctx.addIssue({ code: 'custom', message: 'Check model, provider, event mapping and session arguments.' });
  }
}

// Built-in constants and frozen copies have a fixed identity on every host.
// Only operator-supplied definitions must pass local credential and path checks.
const nativeBuiltinSchema = nativeHarnessFields;
const externalBuiltinSchema = externalHarnessFields.extend({ id: z.enum(['claude-code', 'opencode']) }).superRefine(checkBindings);
export const HarnessSchema = externalHarnessFields.superRefine(checkBindings).superRefine((value, ctx) => {
  if (![value.displayName, ...value.args, ...value.resumeArgs].every(portableLine) ||
      JSON.stringify(portableHarness(value, path.sep)) !== JSON.stringify(value)) {
    ctx.addIssue({ code: 'custom', message: 'Use portable harness fields.' });
  }
});

const builtin: readonly HarnessDefinition[] = [
  nativeBuiltinSchema.parse({
    schemaVersion: 1, id: defaultHarness, displayName: 'Codex CLI', executable: 'codex',
    protocol: 'openai-responses', events: 'normalized-jsonl',
    providerEnv: { baseUrl: 'OPENAI_BASE_URL' },
  }),
  ...[
    { id: 'claude-code', displayName: 'Claude Code', executable: 'claude', protocol: 'anthropic-messages',
      events: 'claude-jsonl', args: ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions',
        '--disallowedTools', 'WebFetch,WebSearch', '--strict-mcp-config', '--setting-sources', 'user', '--model', '{{model}}'],
      resumeArgs: ['--resume', '{{sessionId}}'], providerEnv: { baseUrl: 'ANTHROPIC_BASE_URL', apiKey: 'ANTHROPIC_API_KEY' } },
    { id: 'opencode', displayName: 'OpenCode', executable: 'opencode', protocol: 'openai-chat',
      events: 'opencode-jsonl', args: ['run', '--format', 'json', '--model', 'studio/{{model}}'],
      resumeArgs: ['--session', '{{sessionId}}'], providerEnv: { baseUrl: 'OPENAI_BASE_URL' } },
  ].map(v => externalBuiltinSchema.parse({ schemaVersion: 1, ...v })),
];
export const builtIn = (id: string) => builtInHarnesses.some(key => key === id);
export function builtInDefinition(id: typeof defaultHarness): NativeHarnessDefinition;
export function builtInDefinition(id: 'claude-code' | 'opencode'): ExternalHarnessDefinition;
export function builtInDefinition(id: string): HarnessDefinition | undefined;
export function builtInDefinition(id: string): HarnessDefinition | undefined {
  return builtin.find(h => h.id === id);
}
export function harnessDigest(record: HarnessDefinition) {
  const schema = record.id === defaultHarness ? nativeBuiltinSchema
    : builtIn(record.id) ? externalBuiltinSchema : HarnessSchema;
  return hashBuffer(JSON.stringify(schema.parse(record)));
}
export const harnessSandboxes = (h: HarnessDefinition): SandboxMode[] =>
  (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec') && (h.id === defaultHarness || h.protocol === 'offline')) ||
  (process.platform === 'linux' && h.id === defaultHarness && fs.existsSync('/usr/bin/bwrap'))
    ? [...sandboxModes] : ['docker'];

export function checkHarness(input: unknown, root?: string) {
  const parsed = HarnessSchema.safeParse(input);
  requireValid(parsed.success && !builtIn(parsed.data.id) &&
    !builtin.some(b => b.executable === parsed.data.executable.toLowerCase()),
    'Invalid harness. Use a unique ID, a dedicated CLI executable, literal arguments and a resume mapping.');
  const { displayName, args, resumeArgs } = parsed.data;
  if (root) {
    const paths = [path.resolve(root)];
    if (fs.existsSync(root)) paths.push(fs.realpathSync.native(root));
    requireValid([displayName, ...args, ...resumeArgs].every(s => !paths.some(p => s.replace(placeholders, '').includes(p))),
      'Omit local workspace paths from harness definitions.');
  }
  return parsed.data;
}
export class HarnessStore {
  private readonly directory: string;
  constructor(private readonly root: string) { this.directory = path.resolve(root, 'harnesses/custom'); }
  list() {
    const records: HarnessDefinition[] = [...builtin];
    for (const id of definitionIds(this.directory)) {
      if (!HarnessId.safeParse(id).success || builtIn(id)) continue;
      try { records.push(this.get(id)); } catch { /* Invalid or linked definitions are never runnable. */ }
    }
    return records;
  }
  get(id = defaultHarness as string) {
    const native = builtInDefinition(id);
    if (native) return native;
    requireValid(HarnessId.safeParse(id).success, 'Invalid harness ID.');
    const file = path.join(this.directory, id + '.json');
    recoverPublication(file);
    const raw = readLocalFile(file, 64 * 1024);
    requireValid(raw, 'Register the harness before starting a run.');
    const record = checkHarness(JSON.parse(raw), this.root);
    requireValid(record.id === id, 'Harness ID does not match its filename.');
    return record;
  }
  register(input: unknown) {
    const record = checkHarness(input, this.root);
    return createDefinition(this.directory, record, error =>
      (error as NodeJS.ErrnoException).code === 'EEXIST'
        ? new CatalogError('Harness ID already exists.', 409, 'importConflict')
        : new CatalogError('Harness could not be saved.', 409));
  }
  delete(id: string, expectedDigest?: string) {
    requireValid(!builtIn(id) && HarnessId.safeParse(id).success, 'Only custom harnesses can be removed.');
    const current = this.get(id);
    if (expectedDigest !== undefined && expectedDigest !== harnessDigest(current))
      throw new CatalogError('The harness changed. Reload it before deleting.', 409, 'importConflict');
    fs.unlinkSync(path.join(this.directory, id + '.json'));
  }
}

export function saveHarness(dir: string, record: HarnessDefinition) {
  writeLocalFile(path.join(dir, 'harness.json'), JSON.stringify(record, null, 2) + '\n');
  return { harness: record.id, harnessDigest: harnessDigest(record) };
}
export function runHarness(dir: string, state: Pick<RunState, 'config' | 'harnessDigest' | 'harness'>) {
  const id = state.config.harness ?? defaultHarness;
  const raw = readLocalFile(path.join(dir, 'harness.json'), 64 * 1024);
  requireValid(raw, 'Missing frozen harness definition.');
  const value = JSON.parse(raw);
  const record = isRecord(value) && value.id === defaultHarness
    ? nativeBuiltinSchema.parse(value)
    : isRecord(value) && typeof value.id === 'string' && builtIn(value.id)
      ? externalBuiltinSchema.parse(value)
      : builtIn(id) ? HarnessSchema.parse(value) : checkHarness(value);
  requireValid(id === state.harness && record.id === id && harnessDigest(record) === state.harnessDigest &&
    (!builtIn(id) || harnessDigest(builtInDefinition(id)!) === state.harnessDigest), 'Harness snapshot changed.');
  return record;
}
export function hostProgram(record: HarnessDefinition) {
  const file = executable(record.executable);
  if (!file) return;
  try {
    const binary = fs.realpathSync(file);
    const stat = fs.statSync(binary);
    if (!stat.isFile() || unsafeProcessPath.test(binary)) return;
    return { binary, stat, fingerprint: [binary, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':') };
  } catch { return; } // A missing or unreadable executable cannot supply a verified identity.
}

const versions = new Map<string, Promise<string | undefined>>();
export function detectHarness(record: HarnessDefinition): Promise<string | undefined> {
  const host = hostProgram(record);
  if (!host) return Promise.resolve(undefined);
  const key = record.id + ':' + host.fingerprint;
  const pending = versions.get(key);
  if (pending) return pending;
  const result = (async () => {
    const work = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-harness-probe-'));
    try {
      // Custom version probes get only the program bytes. Granting their containing
      // directory could expose unrelated files when a user places a CLI in HOME.
      let binary = host.binary;
      const read: string[] = [];
      if (builtIn(record.id)) read.push(path.dirname(binary));
      else {
        const copy = path.join(work, record.executable);
        await fs.promises.copyFile(binary, copy, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
        await fs.promises.chmod(copy, 0o500);
        binary = copy;
      }
      if (record.id === defaultHarness && host.binary.endsWith('.js')) read.push(path.resolve(path.dirname(host.binary), '../..'));
      const probe = await runOffline({ cmd: '/usr/bin/env',
        args: ['HOME=' + work, 'CODEX_HOME=' + work + '/codex', 'CLAUDE_CONFIG_DIR=' + work + '/claude',
          'XDG_CONFIG_HOME=' + work + '/config', 'XDG_STATE_HOME=' + work + '/state', 'XDG_DATA_HOME=' + work + '/data',
          'XDG_CACHE_HOME=' + work + '/cache', 'OPENCODE_DISABLE_AUTOUPDATE=1', 'OPENCODE_DISABLE_MODELS_FETCH=1',
          'DISABLE_AUTOUPDATER=1', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1', binary, '--version'],
        cwd: work, read, write: [work], timeoutMs: 4000, captureLimit: 1024 });
      if (probe.exitCode === 0 && !probe.signal && !probe.timedOut && !probe.cancelled)
        return (probe.stdout + '\n' + probe.stderr).match(/\b\d{1,6}\.\d{1,6}(?:\.\d{1,6})?\b/)?.[0];
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  })().catch(() => undefined); // Keep probe paths private and retry an unverified version on the next lookup.
  if (versions.size > 128) versions.clear();
  versions.set(key, result);
  void result.then(version => { if (!version && versions.get(key) === result) versions.delete(key); });
  return result;
}
