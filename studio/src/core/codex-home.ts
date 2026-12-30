import { DiagnosticError } from './diagnostics.js';
import { sourceLiterals } from './code-lexer.js';
import { parseToml, stringifyToml, type TomlTable } from './parsers.js';
import { isRecord, optionalJson } from './input.js';
import { asciiControl, awsAccessKey, credentialKey, personalDirectoryName, protectedDigest, sensitiveName, serviceToken, sha256Pattern } from './patterns.js';
import { builtInHarnesses } from './harness-contract.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalPath as absolute, checkedDirectory, withRegularFile } from './safe-files.js';
import { efforts } from './profile-contract.js';
import { sandboxModes } from './tool-contract.js';
import { metricFormats } from '../grader/metric-model.js';
import type { ReasoningEffort, TokenUsage } from './types.js';

const MASK = '[REDACTED]';
const assignment = new RegExp(String.raw`\b(${credentialKey}|x-[\w-]+)\b(?:\\*["'])?\s*[:=]\s*`, 'gi');
const accessKey = new RegExp(awsAccessKey.source, 'g');
const tokenPattern = new RegExp(serviceToken.source, 'gi');
const knownSecrets = new Set<string>();
let longestFirst: string[] = [];
let loadedSource: string | undefined;

export function rememberUrlForms(secrets: Set<string>, value: string) {
  if (/[\uD800-\uDFFF]/u.test(value)) return;
  const encoded = encodeURIComponent(value);
  if (encoded !== value) secrets.add(encoded);
  const form = new URLSearchParams([['', value]]).toString().slice(1);
  if (form !== value) secrets.add(form);
}

// Comparison only. Keep offsets and literal case intact, including when the
// last escape is split after its first hex digit by the streaming bridge.
export function credentialAt(text: string, at: number, secret: string, partial = false) {
  if (text.startsWith(secret, at)) return true;
  if (text.length - at < secret.length) {
    if (!partial) return false;
    if (secret.startsWith(text.slice(at))) return true;
  }
  const escape = secret.indexOf('%');
  if (escape < 0 || text[at + escape] !== '%') return false;
  const candidate = text.slice(at, at + secret.length);
  return secret.startsWith(candidate.replace(/%[\da-f](?:[\da-f]|$)/gi, hex => hex.toUpperCase()));
}

export function credentialIndex(text: string, secret: string, from = 0) {
  const escape = secret.indexOf('%');
  if (escape < 0) return text.indexOf(secret, from);
  const prefix = secret.slice(0, escape + 1);
  for (let at = text.indexOf(prefix, from); at >= 0; at = text.indexOf(prefix, at + 1)) {
    if (credentialAt(text, at, secret)) return at;
  }
  return -1;
}

export function rememberSecret(value: string) {
  if (!value || value === MASK) return;
  // Keep short path fragments intact in general diagnostics.
  if (value.length >= 8) rememberUrlForms(knownSecrets, value);
  // Traces can quote a shell command containing an escaped config string.
  let literal = value;
  for (let depth = 0; depth <= 2; depth++) {
    knownSecrets.add(literal);
    const escaped = JSON.stringify(literal).slice(1, -1);
    if (escaped === literal) break;
    literal = escaped;
  }
  const authorization = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value);
  if (authorization) rememberSecret(authorization[1]);
}

function parseConfig(raw: string) {
  try { return parseToml(raw, { integersAsBigInt: true }); }
  catch {
    // Parser diagnostics include source lines, which can contain credentials.
    throw new Error('Invalid Codex configuration');
  }
}

export function isTable(value: unknown): value is TomlTable {
  return isRecord(value) && !(value instanceof Date);
}

export function selectProvider(config: TomlTable) {
  const providerName = typeof config.model_provider === 'string' ? config.model_provider : '';
  const providers = config.model_providers;
  const selected = providerName && isTable(providers) && Object.hasOwn(providers, providerName)
    ? providers[providerName] : undefined;
  return { providerName, provider: isTable(selected) ? selected : undefined };
}

export function extractActiveProviderBlock(rawToml: string): { providerName: string; providerBlock: string } {
  const { providerName, provider } = selectProvider(parseConfig(rawToml));
  const providerBlock = provider
    ? stringifyToml({ model_providers: { [providerName]: provider } }, { numbersAsFloat: true }).trimEnd() : '';
  return { providerName, providerBlock };
}

// The broad header test belongs only to HTTP names, never to general fields like totalTokens.
function secretField(key: string, headers = false) {
  return sensitiveName.test(key) || headers && credentialHeader(key);
}

function rememberProvider(provider: TomlTable | undefined, raw: string) {
  if (!provider) return;
  const secrets = new Set<string>();
  function visit(value: unknown, secret = false, headers = false) {
    if (typeof value === 'string' && secret) secrets.add(value);
    else if (Array.isArray(value)) {
      for (const item of value) visit(item, secret, headers);
    } else if (isTable(value)) {
      for (const [key, child] of Object.entries(value)) {
        // Variable names are public. codexProcessEnv registers their resolved values.
        if (value === provider && ['env_key', 'bearer_token_env_var', 'env_http_headers'].includes(key)) continue;
        visit(child, secret || secretField(key, headers), headers || key === 'http_headers' || key === 'query_params');
      }
    }
  }
  visit(provider);
  for (const value of secrets) rememberSecret(value);

  // Only the selected table determines what is secret. Also mask non-JSON
  // spellings of those values if a trace quotes the original configuration.
  if (!secrets.size || !/\\[exuU]/.test(raw)) return;
  for (const literal of sourceLiterals('config.toml', raw)) {
    if (!literal.startsWith('"') || !literal.includes('\\')) continue;
    try {
      const { value } = parseToml('value = ' + literal);
      if (typeof value === 'string' && secrets.has(value)) {
        const width = literal.startsWith('"""') ? 3 : 1;
        rememberSecret(literal.slice(width, -width));
      }
    } catch { /* Only complete literals can provide an additional spelling. */ }
  }
}

/** Register the credentials from a saved isolated config before reading recorded events. */
export function registerProviderSecrets(rawToml: string): void {
  rememberProvider(selectProvider(parseConfig(rawToml)).provider, rawToml);
}

function loadSourceOnce() {
  const source = path.join(os.homedir(), '.codex', 'config.toml');
  if (loadedSource === source) return;
  loadedSource = source;
  try {
    registerProviderSecrets(readConfig(source));
  } catch {
    // Saved events still pass through static redaction when the provider config is unavailable.
  }
}

function replaceKnown(text: string): string {
  if (longestFirst.length !== knownSecrets.size) {
    longestFirst = [...knownSecrets].sort((a, b) => b.length - a.length);
  }
  for (const secret of longestFirst) {
    let at = credentialIndex(text, secret);
    if (at < 0) continue;
    let start = 0, result = '';
    do {
      result += text.slice(start, at) + MASK;
      start = at + secret.length;
      at = credentialIndex(text, secret, start);
    } while (at >= 0);
    text = result + text.slice(start);
  }
  return text;
}

function redactText(text: string): string {
  // Decode JSON embedded in a scalar (including schema-constrained agent responses).
  // Never substitute directly into a serialized object or its escape sequences.
  const trimmed = text.trim();
  if (knownSecrets.has(text) || knownSecrets.has(trimmed)) return MASK;
  if (/^[{\["]/.test(trimmed) && /[}\]"]$/.test(trimmed)) {
    const parsed = optionalJson(trimmed); // Mixed prose still goes through the text filters below.
    if (parsed !== undefined) {
      const safe = redactValue(parsed, undefined, true);
      return JSON.stringify(safe) === JSON.stringify(parsed) ? text : JSON.stringify(safe);
    }
  }

  // Quoted TOML/headers may contain whitespace, escaped quotes and punctuation.
  // Unquoted headers and truncated quoted values have no reliable delimiter.
  let result = '';
  let offset = 0;
  for (const match of text.matchAll(assignment)) {
    if (match.index < offset || !secretField(match[1], /^x-/i.test(match[1]))) continue;
    const start = match.index + match[0].length;
    const tail = text.slice(start);
    const value = /^(?:\[REDACTED\]|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'[^']*'|[^\r\n]+)/.exec(tail);
    if (!value) continue;
    result += text.slice(offset, start) + MASK;
    offset = start + value[0].length;
  }
  return maskCredentials(result + text.slice(offset))
    .replace(bearer, 'Bearer [REDACTED]')
    .replace(queryCredential, '$1' + MASK);
}

const bearer = /\bBearer\s+([^\s,;"'|]+)/gi;
const queryCredential = /([?&](?:key|auth|sig|signature|session)=)(?:\[REDACTED\]|[^&\s#"'`<>|,;)\]]+)/gi;
function maskCredentials(text: string): string {
  loadSourceOnce();
  return replaceKnown(text)
    .replace(tokenPattern, MASK)
    .replace(accessKey, MASK)
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gi, MASK);
}

// Public tickets discuss authentication in prose. Logs always use the strict filter above.
export function redactCredentials(text: string): string {
  return maskCredentials(text).replace(bearer, (match, word: string) =>
    /^[A-Za-z][a-z]{1,18}[.?!:]?$/.test(word) && !/^(?:sample|secret|password|placeholder|example)\b/i.test(word)
      ? match : 'Bearer [REDACTED]');
}

export function containsProviderSecret(text: string) {
  loadSourceOnce();
  return replaceKnown(text) !== text;
}

export function redactSecrets(text: string): string {
  if (!text) return text;
  loadSourceOnce();
  return redactText(text);
}

export function unchangedByRedaction(id: string) {
  return redactSecrets(id) === id;
}

// Only closed values have protocol meaning. A matching word in prose or in a
// caller-defined dictionary is still subject to the normal credential filter.
const protocolValues: Record<string, readonly string[]> = {
  status: ['created', 'gating', 'pending', 'onboarding', 'running', 'waiting_oracle', 'awaiting_human', 'grading',
    'completed', 'failed', 'cancelled', 'passed', 'declined', 'not_reached', 'unknown', 'skipped',
    'inProgress', 'in_progress', 'interrupted', 'caught', 'missed', 'unmatched', 'error', 'PASS', 'FAIL', 'WARN',
    'BLOCK', 'BLOCKED', 'EXPORTED', 'VERIFIED', 'MISMATCH', 'TAMPERED'],
  type: ['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'turn.cancelled', 'context.compacted',
    'item.started', 'item.completed', 'agent_message', 'command_execution', 'file_change', 'file_read', 'tool_call',
    'mcp_tool_call', 'error', 'stderr', 'run.status', 'arm.status', 'task.status', 'task.route', 'human.reply',
    'forge.updated', 'codex.event', 'oracle.qa', 'gate.done', 'grade.progress', 'log', 'transport.fallback',
    'agent', 'command', 'file', 'decision', 'route', 'failure', 'fairness', 'forensics',
    'object', 'array', 'string', 'integer', 'number', 'boolean'],
  phase: ['delivery', 'rework', 'assertions', 'faults', 'handoff-qa', 'commentary', 'partial_answer', 'final_answer'],
  channel: ['native_tool', 'router', 'forge_issue', 'forge_pr', 'human', 'auto_approve', 'decision_override', 'branch_reply'],
  requestChannel: ['native_tool', 'router', 'forge_issue', 'forge_pr'],
  isolationMode: sandboxModes, sandbox: [...sandboxModes, 'workspace-write', 'read-only', 'danger-full-access'],
  decisionClass: ['explicit_adr', 'scope_boundary', 'out_of_scope_defer', 'implementation_freedom', 'escalate_to_human',
    'human_reply', 'auto_approved', 'corrected_decision'],
  confidence: ['high', 'medium'],
  verificationMode: ['black_box', 'open_rubric', 'hybrid'],
  kind: ['greenfield', 'brownfield', 'add', 'delete', 'update', 'bin-dir', 'data-dir', 'report-view', 'benchmark-data'],
  format: metricFormats,
};

function secretKey(key: string) {
  loadSourceOnce();
  if (serviceToken.test(key) || awsAccessKey.test(key)) return true;
  if (key.length < 16) return false;
  if (knownSecrets.has(key)) return true;
  for (const secret of knownSecrets) if (secret.length >= 16 && key.includes(secret)) return true;
  return false;
}

function protocolKey(parent: string | undefined, key: string) {
  return Object.hasOwn(protocolValues, key) || (parent === 'optionalChecks' && (key === 'handoffQa' || key === 'rework'));
}

function protocolValue(parent: string | undefined, key: string, value: unknown) {
  if (typeof value !== 'string') return false;
  if (parent === 'optionalChecks' && (key === 'handoffQa' || key === 'rework'))
    return ['pending', 'skipped', 'completed'].includes(value);
  return Object.hasOwn(protocolValues, key) && protocolValues[key].includes(value);
}

/** Persistence and public output share the same field and dictionary rules. */
export function redactValue<T>(body: T, output?: {
  format: (value: string) => string; privateFields: ReadonlySet<string>; modelCatalog: boolean;
}, embedded = false): T {
  const format = output?.format ?? redactSecrets;
  const modelCatalog = output?.modelCatalog ?? true;
  // Only the matching public constant in a run or verdict identity is fixed.
  // The same string in messages, parameters or unrelated objects remains private.
  const identity = isRecord(body) && typeof body.harnessDigest === 'string' && sha256Pattern.test(body.harnessDigest) ? body : undefined;
  const harness = identity && builtInHarnesses.find(id => id === identity.harness);
  const proof = isRecord(identity?.provenance) ? identity.provenance : undefined;
  function clean(value: unknown, scope?: 'names' | 'params' | 'nested', parent?: string): unknown {
    if (typeof value === 'string') return format(value);
    const nested = scope === 'params' || scope === 'nested';
    if (Array.isArray(value)) return value.map(item => clean(item, nested ? 'nested' : undefined));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
      // Dictionary entries are model or parameter names. Their values still use the normal field filters.
      .filter(([key, child]) => !output?.privateFields.has(key) || scope === 'names' || protectedFileDigest(parent, child) ||
        (scope === 'params' && ['string', 'number', 'boolean'].includes(typeof child))).map(([key, child]) => {
        if (harness && key === 'harness' && child === harness &&
            (value === body || value === identity?.config || value === proof || value === proof?.config)) return [key, harness];
        const next = nested || scope === 'names' ? 'nested' : key === 'modelParams' ? 'params' :
          key === 'modelPins' || key === 'pricing' || key === 'profileDigests' ? 'names' :
          key === 'properties' && parent === 'paramsSchema' ? modelCatalog ? 'names' : 'nested' :
          key === 'result' && parent === 'item' ||
          ['protectedBaseline', 'protectedObserved', 'input', 'metadata', 'headers', 'http_headers',
            'query_params', 'env', 'arguments'].includes(key) ? 'nested' : undefined;
        const fixed = !scope && !protectedFileDigest(parent, child) &&
          (protocolKey(parent, key) || (!embedded && /^[a-z][A-Za-z0-9_]*$/.test(key) && !secretKey(key)));
        const field = maskField(parent, key, child);
        return [fixed ? key : format(key), fixed && protocolValue(parent, key, field) ? field : clean(field, next, key)];
      }));
    return value;
  }
  return clean(body) as T;
}

export const turnCounters = {
  input_tokens: 'inputTokens', cached_input_tokens: 'cachedInputTokens',
  output_tokens: 'outputTokens', reasoning_output_tokens: 'reasoningOutputTokens',
} as const satisfies Record<string, keyof TokenUsage>;

export function protectedFileDigest(parent: string | undefined, value: unknown) {
  return (parent === 'protectedBaseline' || parent === 'protectedObserved') &&
    typeof value === 'string' && protectedDigest.test(value);
}

// Inspect the original field name before any display formatting can change it.
export function maskField(parent: string | undefined, key: string, child: unknown) {
  if (protectedFileDigest(parent, child)) return child;
  // Apply fuzzy header matching by container, never by a list of known business dictionaries.
  const headers = !!parent && /^(?:(?:http|request|response)[_-]?)?headers$|^(?:env|credentials|query[_-]?params)$/i.test(parent);
  // Callers can also supply a standalone header bag with compact names.
  const standalone = !parent && typeof child === 'string' && /^x-.*(?:token|signature|auth|secret|key|credential|cookie|session)$/i.test(key);
  return secretField(key, headers || standalone) ? MASK : child;
}

interface IsolatedCodexHomeOptions {
  targetDir: string;
  model: string;
  reasoningEffort?: ReasoningEffort;
  sourceCodexHome?: string;
}

interface IsolatedCodexHomeResult {
  codexHomeDir: string;
  providerName: string;
  authLinked: boolean;
  skipHostSkillDiscovery: boolean;
}

const unsafePath = () => new Error('Unsafe Codex isolation or output path');

function personalDirectory(file: string) {
  const relative = path.relative(absolute(os.homedir()), file);
  return personalDirectoryName.test(relative.split(path.sep, 1)[0]);
}

function checkOwner(stat: fs.Stats) {
  if (process.getuid && stat.uid !== process.getuid()) throw unsafePath();
}

function ensureDirectory(dir: string, makePrivate = false) {
  let resolved: string;
  try { resolved = checkedDirectory(dir, true)!; }
  catch { throw unsafePath(); }
  if (!makePrivate) return;
  if (resolved === path.parse(resolved).root || resolved === absolute(os.homedir())) throw unsafePath();
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    checkOwner(fs.fstatSync(fd));
    fs.fchmodSync(fd, 0o700);
  } finally {
    fs.closeSync(fd);
  }
}

function checkFile(stat: fs.Stats) {
  if (!stat.isFile() || stat.nlink !== 1) throw unsafePath();
  checkOwner(stat);
}

function readConfig(file: string, secure = false): string {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return '';
  checkFile(stat);
  return withRegularFile(file, stat, (fd, opened) => {
    checkOwner(opened);
    if (secure) fs.fchmodSync(fd, 0o600);
    return fs.readFileSync(fd, 'utf8');
  });
}

/** Open without truncating until the descriptor is verified, including for existing logs. */
export function openPrivateOutput(file: string, append = false, sourceHome?: string, distinctFrom?: number): number {
  const resolved = absolute(file);
  if (personalDirectory(resolved) ||
      (sourceHome && resolved.startsWith(absolute(sourceHome) + path.sep))) throw unsafePath();
  ensureDirectory(path.dirname(resolved));
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (stat) checkFile(stat);
  const { O_RDWR, O_WRONLY, O_CREAT, O_EXCL, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const flags = (append ? O_RDWR | O_APPEND : O_WRONLY) | O_NOFOLLOW | O_NONBLOCK;
  const fd = fs.openSync(resolved, stat ? flags : flags | O_CREAT | O_EXCL, 0o600);
  try {
    const opened = fs.fstatSync(fd);
    checkFile(opened);
    if (stat && (stat.dev !== opened.dev || stat.ino !== opened.ino)) throw unsafePath();
    if (distinctFrom !== undefined) {
      const other = fs.fstatSync(distinctFrom);
      if (opened.dev === other.dev && opened.ino === other.ino) throw unsafePath();
    }
    fs.fchmodSync(fd, 0o600);
    if (!append) fs.ftruncateSync(fd);
    else if (opened.size) {
      // Preserve an interrupted JSONL record without joining it to the next write.
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, opened.size - 1);
      if (last[0] !== 10) fs.writeSync(fd, '\n');
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function prepareHome(target: string, source: string) {
  const home = absolute(target);
  const personal = absolute(source);
  if (home === personal || home.startsWith(personal + path.sep) || personal.startsWith(home + path.sep) ||
      personalDirectory(home)) throw unsafePath();
  ensureDirectory(home, true);
  ensureDirectory(path.join(home, 'sessions'), true);
  const auth = path.join(home, 'auth.json');
  const stat = fs.lstatSync(auth, { throwIfNoEntry: false });
  const sourceAuth = path.resolve(source, 'auth.json');
  if (stat && (!stat.isSymbolicLink() || fs.readlinkSync(auth) !== sourceAuth)) {
    throw unsafePath();
  }
  return { auth, sourceAuth, linked: Boolean(stat), config: path.join(home, 'config.toml') };
}

const sourceHomes = new Map<string, string>();
const activeHomes = new Set<string>();

/** Retain session evidence, but remove the live provider and the local auth link. */
export function sealIsolatedCodexHome(target: string) {
  const home = absolute(target);
  if (!activeHomes.has(home)) return;
  const source = sourceHomes.get(home) ?? path.join(os.homedir(), '.codex');
  const { auth, config, linked } = prepareHome(home, source);
  if (linked) fs.unlinkSync(auth);
  const fd = openPrivateOutput(config, false, source);
  try {
    fs.writeFileSync(fd, 'approval_policy = "never"\nsandbox_mode = "workspace-write"\n');
  } finally { fs.closeSync(fd); }
  activeHomes.delete(home);
  sourceHomes.delete(home);
}

/** Revalidate existing homes and register their provider even after a process restart. */
export function prepareCodexTurn(home: string): string {
  const source = sourceHomes.get(absolute(home)) ?? path.join(os.homedir(), '.codex');
  const { config } = prepareHome(home, source);
  registerProviderSecrets(readConfig(config, true));
  return source;
}

export function providerVariable(name: string) {
  if (typeof name !== 'string' || !/^[A-Z][A-Z0-9_]+$/.test(name) ||
      /^(?:CODEX_|NODE_|DYLD_|LD_|GIT_|HOME$|BASH_ENV$|ENV$)/.test(name)) return;
  const value = process.env[name];
  if (value?.trim()) return value;
}

export function credentialHeader(name: string) {
  name = name.replaceAll('_', '-');
  return /auth|key|token|secret|cookie|credential|signature|session/i.test(name) &&
    !/^(?:x-)?(?:max-(?:input-|output-|completion-)?tokens|token-(?:limit|budget|policy)|ratelimit-(?:limit|remaining|reset)-tokens)$/i.test(name);
}

export function populatedHeader(name: string, value: string | undefined) {
  return !!value?.trim() && (name.toLowerCase() !== 'authorization' || !/^(?:Bearer|Basic)$/i.test(value.trim()));
}

function environmentFor(provider: TomlTable = {}) {
  const env: NodeJS.ProcessEnv = {};
  const credentials = new Set<string>();
  let missing = false, authenticated = false;
  function variable(name: unknown, header?: string) {
    if (typeof name !== 'string') { missing = true; return; }
    const value = providerVariable(name);
    if (!value || !populatedHeader(header ?? '', value)) { missing = true; return; }
    env[name] = value;
    if (header === undefined || credentialHeader(header)) {
      credentials.add(name);
      authenticated = true;
    }
  }
  for (const field of ['env_key', 'bearer_token_env_var']) {
    if (Object.hasOwn(provider, field)) variable(provider[field]);
  }
  if (isTable(provider.env_http_headers)) {
    for (const [key, name] of Object.entries(provider.env_http_headers)) variable(name, key);
  }
  const token = provider.experimental_bearer_token;
  if (typeof token === 'string' && token.trim()) authenticated = true;
  for (const field of ['http_headers', 'query_params']) {
    const entries = provider[field];
    if (!isTable(entries)) continue;
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value === 'string' && credentialHeader(key) && populatedHeader(key, value)) authenticated = true;
    }
  }
  return { env, credentials, missing, authenticated };
}

export function providerEnvironment(block: string) {
  const config = parseConfig(block);
  // Accept both isolated single-provider tables and bare provider settings.
  if (!isTable(config.model_providers)) return environmentFor(config);
  if (config.model_provider !== undefined) return environmentFor(selectProvider(config).provider);
  const providers = Object.values(config.model_providers);
  return environmentFor(providers.length === 1 && isTable(providers[0]) ? providers[0] : undefined);
}

// Keep workstation sessions, tool hooks and unrelated service credentials out
// of child processes. Only an explicitly selected provider can request an env key.
export function codexProcessEnv(home: string, runtime: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SHELL', 'TERM', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const file = path.join(home, 'config.toml');
  if (fs.existsSync(file)) {
    const provider = environmentFor(selectProvider(parseConfig(readConfig(file, true))).provider);
    for (const name of provider.credentials) rememberSecret(provider.env[name]!);
    Object.assign(env, provider.env);
  }
  const shellHome = path.join(home, 'shell-home');
  ensureDirectory(shellHome, true);
  return { ...env, ...runtime, HOME: shellHome, CODEX_HOME: home };
}

export function validateCodexModel(model: unknown, effort?: ReasoningEffort): asserts model is string {
  if ((effort !== undefined && !efforts.includes(effort)) || typeof model !== 'string' ||
      !model.trim() || model.startsWith('-') || asciiControl.test(model)) throw new DiagnosticError('error.invalidModel');
}

export function prepareEmptyRuntime(target: string) {
  ensureDirectory(target, true);
}

export function createIsolatedCodexHome(opts: IsolatedCodexHomeOptions): IsolatedCodexHomeResult {
  const source = opts.sourceCodexHome ?? path.join(os.homedir(), '.codex');
  const raw = readConfig(path.join(source, 'config.toml'));
  const { providerName, provider } = selectProvider(parseConfig(raw));
  rememberProvider(provider, raw);
  validateCodexModel(opts.model, opts.reasoningEffort);
  const isolated = stringifyToml({
    approval_policy: 'never',
    sandbox_mode: 'workspace-write',
    model: opts.model,
    model_reasoning_effort: opts.reasoningEffort,
    ...(provider && { model_provider: providerName, model_providers: { [providerName]: provider } }),
  }, { numbersAsFloat: true });
  const { auth, sourceAuth, linked, config } = prepareHome(opts.targetDir, source);
  const target = absolute(opts.targetDir);
  if (path.basename(target) === '.codex-home') activeHomes.add(target);
  if (opts.sourceCodexHome) sourceHomes.set(target, path.resolve(source));
  else sourceHomes.delete(target);
  const authLinked = !linked && fs.existsSync(sourceAuth);
  try {
    const fd = openPrivateOutput(config);
    try {
      fs.writeFileSync(fd, isolated);
    } finally {
      fs.closeSync(fd);
    }
    if (authLinked) fs.symlinkSync(sourceAuth, auth);
  } catch (error) {
    // Provider material must not survive an interrupted initialization.
    if (activeHomes.has(target)) sealIsolatedCodexHome(target);
    throw error;
  }
  return {
    codexHomeDir: opts.targetDir,
    providerName: providerName || 'default',
    authLinked,
    skipHostSkillDiscovery: true,
  };
}

/** A detached owner can disappear before its finally block is reached. Only
 * seal a run-scoped home whose parent and provider files pass the same checks. */
export function sealAbandonedHome(target: string) {
  if (path.basename(target) !== '.codex-home' || !fs.lstatSync(target, { throwIfNoEntry: false })) return;
  const home = absolute(target);
  prepareHome(home, path.join(os.homedir(), '.codex'));
  activeHomes.add(home);
  sealIsolatedCodexHome(home);
}
