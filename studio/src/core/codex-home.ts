import { DiagnosticError } from './diagnostics.js';
import { optionalJson } from './input.js';
import { asciiControl, awsAccessKey, credentialKey, personalDirectoryName, protectedDigest, sensitiveName, serviceToken } from './patterns.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalPath as absolute, checkedDirectory, withRegularFile } from './safe-files.js';
import { efforts } from './profile-contract.js';
import type { ReasoningEffort } from './types.js';

const MASK = '[REDACTED]';
const assignment = new RegExp(String.raw`\b${credentialKey}\b(?:\\*["'])?\s*[:=]\s*`, 'gi');
const accessKey = new RegExp(awsAccessKey.source, 'g');
const tokenPattern = new RegExp(serviceToken.source, 'gi');
const knownSecrets = new Set<string>();
let longestFirst: string[] = [];
let loadedSource: string | undefined;

export function rememberUrlForms(secrets: Set<string>, value: string) {
  if (/[\uD800-\uDFFF]/u.test(value)) return;
  const encoded = encodeURIComponent(value);
  if (encoded !== value) {
    secrets.add(encoded);
    secrets.add(encoded.replace(/%[0-9A-F]{2}/g, escape => escape.toLowerCase()));
  }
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

// Keep strings intact when stripping comments and locating table boundaries.
// A table header inside an unrelated multiline string must never select a provider.
function* tomlStatements(raw: string, separator = '\n') {
  let start = 0, depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    // Split inline fields only at their own level, including nested header tables.
    if (separator === ',' && (c === '{' || c === '[')) depth++;
    if (separator === ',' && (c === '}' || c === ']')) depth--;
    if (c === '#' || (c === separator && !depth)) {
      yield raw.slice(start, i).trim();
      if (c === '#') {
        i = raw.indexOf('\n', i);
        if (i < 0) return;
      }
      start = i + 1;
    } else if (c === '"' || c === "'") {
      const delimiter = raw.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      i += delimiter.length;
      for (; i < raw.length && !raw.startsWith(delimiter, i); i++) {
        if (c === '"' && raw[i] === '\\') {
          if (raw[i + 1] === 'x' || raw[i + 1] === 'e') throw new Error('Invalid TOML 1.0 escape');
          i++;
        } else if (raw[i] === '\n' && delimiter.length === 1) throw new Error('Invalid Codex configuration');
      }
      if (i >= raw.length) throw new Error('Invalid Codex configuration');
      i += delimiter.length - 1;
      if (delimiter.length === 3) {
        while (raw[i + 1] === c) i++;
      }
    }
  }
  yield raw.slice(start).trim();
}

const quotedKey = /"(?:[^"\\\r\n]|\\(?:["\\btnfr]|u[\da-fA-F]{4}|U[\da-fA-F]{8}))*"|'[^'\r\n]*'/;
const providerKey = String.raw`([\w-]+|${quotedKey.source})`;
const providerSetting = new RegExp(String.raw`^${providerKey}\s*=\s*("""[\s\S]*"""|'''[\s\S]*'''|${quotedKey.source})$`);
const providersInline = new RegExp(String.raw`^${providerKey}\s*=\s*\{([\s\S]*)\}$`);
const providersHeader = new RegExp(String.raw`^\[\s*${providerKey}\s*\]$`);
const providerHeader = new RegExp(String.raw`^\[\s*${providerKey}\s*\.\s*${providerKey}(?:\s*\.\s*${providerKey})?\s*\]$`);
const dottedProvider = new RegExp(String.raw`^${providerKey}\s*\.\s*${providerKey}\s*(?:\.\s*([\s\S]+)|=\s*\{([\s\S]*)\})$`);
const decodeKey = (key: string) => /^["']/.test(key) ? tomlString(key) : key;
function providerMatch(pattern: RegExp, line: string, key = 'model_providers') {
  const match = pattern.exec(line);
  if (match && decodeKey(match[1]) === key) return match;
}
function providerTable(line: string) {
  const match = providerMatch(providerHeader, line);
  if (!match) return;
  const table = decodeKey(match[3] ?? '');
  if (!match[3] || ['http_headers', 'env_http_headers', 'query_params'].includes(table)) {
    return { name: decodeKey(match[2]), table };
  }
}

export function extractActiveProviderBlock(rawToml: string): { providerName: string; providerBlock: string } {
  let providerName = '';
  let root = true;
  let providers = false;
  let active = false;
  const dotted: RegExpExecArray[] = [];
  const collected: string[] = [];
  for (const line of tomlStatements(rawToml)) {
    if (!line) continue;
    if (line.startsWith('[')) {
      root = false;
      providers = !!providerMatch(providersHeader, line);
      active = !!providerName && providerTable(line)?.name === providerName;
    } else if (root || providers) {
      const provider = root && providerMatch(providerSetting, line, 'model_provider');
      if (provider) providerName = tomlString(provider[2]);
      const inline = root && providerMatch(providersInline, line);
      const entries = inline ? tomlStatements(inline[2], ',') : [line];
      for (const entry of entries) {
        const field = providerMatch(dottedProvider, providers || inline ? 'model_providers.' + entry : entry);
        if (field) dotted.push(field);
      }
    }
    if (active) collected.push(line);
  }
  const fields = dotted.filter(m => decodeKey(m[2]) === providerName)
    .flatMap(([, , , field, entries]) => field ? [field] : [...tomlStatements(entries, ',')]);
  if (fields.length) collected.unshift('[model_providers.' + JSON.stringify(providerName) + ']', ...fields);
  return { providerName, providerBlock: collected.join('\n') };
}

function tomlString(token: string): string {
  const multiline = token.startsWith('"""') || token.startsWith("'''");
  const value = multiline ? token.slice(3, -3).replace(/^\r?\n/, '') : token.slice(1, -1);
  if (token[0] === "'") return value;
  return value.replace(/\\(U[\da-fA-F]{8}|u[\da-fA-F]{4}|[ \t]*\r?\n[ \t\r\n]*|[\s\S])/g, (_, escape: string) => {
    if (multiline && escape.includes('\n')) return '';
    if (escape.length > 1) {
      const point = parseInt(escape.slice(1), 16);
      if (point >= 0xd800 && point <= 0xdfff) throw new Error('Invalid TOML Unicode scalar');
      return String.fromCodePoint(point);
    }
    if (!/["\\btnfr]/.test(escape)) throw new Error('Invalid TOML 1.0 escape');
    return ({ b: '\b', t: '\t', n: '\n', f: '\f', r: '\r' } as Record<string, string>)[escape] ?? escape;
  });
}

function rememberProviderBlock(block: string) {
  let table = '';
  for (const entry of tomlStatements(block)) {
    if (entry.startsWith('[')) {
      table = providerTable(entry)?.table ?? '';
      continue;
    }
    // Environment references name variables. codexProcessEnv registers their resolved values.
    if (table === 'env_http_headers') continue;
    const field = !table && (headerFieldPath.exec(entry) ?? providerField.exec(entry));
    if (field && ['env_key', 'bearer_token_env_var', 'env_http_headers'].includes(decodeKey(field[1]))) continue;
    rememberProviderLiterals(entry);
  }
}

function rememberProviderLiterals(block: string) {
  // Tokenize keys and strings so an assignment inside another string isn't a credential.
  const tokens = /"""(?:\\[\s\S]|(?!""")[^\\])*?"""{1,3}|'''[\s\S]*?'''{1,3}|"(?:\\.|[^"\\])*"|'[^']*'|[\w-]+|[^\s]/g;
  let key = '';
  let expectingSecret = false;
  for (const [token] of block.matchAll(tokens)) {
    const quoted = token.startsWith('"') || token.startsWith("'");
    const value = quoted ? tomlString(token) : token;
    if (expectingSecret && quoted) {
      rememberSecret(value);
      rememberSecret(token.slice(1, -1));
    }
    expectingSecret = token === '=' && sensitiveName.test(key);
    key = value;
  }
}

/** Register the credentials from a saved isolated config before reading recorded events. */
export function registerProviderSecrets(rawToml: string): void {
  rememberProviderBlock(extractActiveProviderBlock(rawToml).providerBlock);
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
    if (text.includes(secret)) text = text.replaceAll(secret, MASK);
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
      const safe = redactValue(parsed);
      return JSON.stringify(safe) === JSON.stringify(parsed) ? text : JSON.stringify(safe);
    }
  }

  // Quoted TOML/headers may contain whitespace, escaped quotes and punctuation.
  // Unquoted headers and truncated quoted values have no reliable delimiter.
  let result = '';
  let offset = 0;
  for (const match of text.matchAll(assignment)) {
    if (match.index < offset) continue;
    const start = match.index + match[0].length;
    const tail = text.slice(start);
    const value = /^(?:\[REDACTED\]|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'[^']*'|[^\r\n]+)/.exec(tail);
    if (!value) continue;
    result += text.slice(offset, start) + MASK;
    offset = start + value[0].length;
  }
  return maskCredentials(result + text.slice(offset)).replace(bearer, 'Bearer [REDACTED]');
}

const bearer = /\bBearer\s+([^\s,;"']+)/gi;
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

/** Return a sanitized copy of JSON data without mutating live application state. */
export function redactValue<T>(value: T): T {
  return redactField(value) as T;
}

function redactField(value: unknown, parent?: string): unknown {
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (!value || typeof value !== 'object') return value;
  const protectedFiles = parent === 'protectedBaseline' || parent === 'protectedObserved';
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    const digest = protectedFiles && typeof child === 'string' && protectedDigest.test(child);
    return [redactSecrets(key), !digest && sensitiveName.test(key) ? MASK : redactField(child, key)];
  }));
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

const headerFieldPath = new RegExp(String.raw`^${providerKey}\s*\.\s*([\s\S]+)$`);
const providerField = new RegExp(String.raw`^${providerKey}\s*=\s*([\s\S]+)$`);
export function credentialHeader(name: string) {
  return /auth|key|token|secret|cookie|credential|signature|session/i.test(name) &&
    !/^(?:x-)?(?:max-(?:input-|output-|completion-)?tokens|token-(?:limit|budget|policy)|ratelimit-(?:limit|remaining|reset)-tokens)$/i.test(name);
}

export function populatedHeader(name: string, value: string | undefined) {
  return !!value?.trim() && (name.toLowerCase() !== 'authorization' || !/^(?:Bearer|Basic)$/i.test(value.trim()));
}

export function providerEnvironment(block: string) {
  const env: NodeJS.ProcessEnv = {};
  const credentials = new Set<string>();
  let table = '', missing = false, authenticated = false;
  function field(entry: string, section: string) {
    const dotted = !section && headerFieldPath.exec(entry);
    if (dotted) {
      const name = decodeKey(dotted[1]);
      if (name === 'env_http_headers' || name === 'http_headers') field(dotted[2], name);
      return;
    }
    const match = providerField.exec(entry);
    if (!match) return;
    const key = decodeKey(match[1]), raw = match[2];
    if (!section && (key === 'env_http_headers' || key === 'http_headers') && raw.startsWith('{') && raw.endsWith('}')) {
      for (const part of tomlStatements(raw.slice(1, -1), ',')) field(part, key);
      return;
    }
    const text = /^["']/.test(raw) ? tomlString(raw) : '';
    const header = /^(?:authorization|[\w-]*(?:api[-_]key|token))$/i.test(key);
    if (section === 'env_http_headers' || (!section && (key === 'env_key' || key === 'bearer_token_env_var'))) {
      const value = providerVariable(text);
      if (!value || !populatedHeader(key, value)) { missing = true; return; }
      env[text] = value;
      if (!section || credentialHeader(key)) credentials.add(text);
      if (!section || header) authenticated = true;
    } else if (populatedHeader(key, text) && (section === 'http_headers' && header || !section && key === 'experimental_bearer_token')) {
      authenticated = true;
    }
  }
  for (const entry of tomlStatements(block)) {
    if (entry.startsWith('[')) table = providerTable(entry)?.table ?? '';
    else field(entry, table);
  }
  return { env, credentials, missing, authenticated };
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
    const block = extractActiveProviderBlock(readConfig(file, true)).providerBlock;
    const provider = providerEnvironment(block);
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
  const { providerName, providerBlock } = extractActiveProviderBlock(readConfig(path.join(source, 'config.toml')));
  rememberProviderBlock(providerBlock);
  validateCodexModel(opts.model, opts.reasoningEffort);
  const lines = [
    'approval_policy = "never"',
    'sandbox_mode = "workspace-write"',
    `model = ${JSON.stringify(opts.model)}`,
  ];
  if (opts.reasoningEffort) lines.push(`model_reasoning_effort = "${opts.reasoningEffort}"`);
  if (providerName && providerBlock) {
    lines.push(`model_provider = ${JSON.stringify(providerName)}`, '', '[model_providers]', providerBlock);
  }
  const { auth, sourceAuth, linked, config } = prepareHome(opts.targetDir, source);
  const target = absolute(opts.targetDir);
  if (path.basename(target) === '.codex-home') activeHomes.add(target);
  if (opts.sourceCodexHome) sourceHomes.set(target, path.resolve(source));
  else sourceHomes.delete(target);
  const authLinked = !linked && fs.existsSync(sourceAuth);
  try {
    const fd = openPrivateOutput(config);
    try {
      fs.writeFileSync(fd, lines.join('\n') + '\n');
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
