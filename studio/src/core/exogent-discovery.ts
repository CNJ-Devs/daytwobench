import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getBuiltinAdapter,
  listModels,
  probeQuota,
  resolveExecutablePath,
  type AdapterProfile,
  type DiscoveredModel,
  type ListModelsOptions,
  type ListModelsResult,
  type OneshotCliAdapter,
  type QuotaCredits,
  type QuotaProbeKind,
  type QuotaProbeResult,
  type QuotaProbeStatus,
  type QuotaUsageStats,
  type QuotaWindow,
} from 'exogent/adapters';
import { prepareIsolatedProfile, type IsolatedAppConfig } from 'exogent/isolation';
import {
  codexProcessEnv,
  createIsolatedCodexHome,
  credentialIndex,
  prepareEmptyRuntime,
  redactSecrets,
  rememberUrlForms,
  sealIsolatedCodexHome,
} from './codex-home.js';
import { hashBuffer } from './hash.js';
import { probeTimeout } from './process.js';
import { publicOutput, type PublicRoot } from './public-output.js';

export const EXOGENT_ADAPTER_KINDS = [
  'codex',
  'antigravity',
  'claude',
  'opencode',
  'cursor',
] as const;

export type ExogentAdapterKind = (typeof EXOGENT_ADAPTER_KINDS)[number];

export const EXOGENT_HARNESS_MAP = {
  codex: 'codex-cli',
  antigravity: 'antigravity',
  claude: 'claude-code',
  opencode: 'opencode',
  cursor: 'cursor',
} as const satisfies Record<ExogentAdapterKind, string>;

export type ExogentHarnessId = (typeof EXOGENT_HARNESS_MAP)[ExogentAdapterKind];

export const EXOGENT_CACHE_TTL_MS = 60_000;
export const DEFAULT_EXOGENT_TIMEOUT_MS = 4_000;

const HARNESS_TO_KIND = new Map<string, ExogentAdapterKind>(
  (Object.entries(EXOGENT_HARNESS_MAP) as [ExogentAdapterKind, ExogentHarnessId][]).map(
    ([kind, harnessId]) => [harnessId, kind],
  ),
);

const QUOTA_STATUSES = new Set<string>(['ok', 'needs_auth', 'unavailable', 'unsupported', 'error']);
const QUOTA_KINDS = new Set<string>(['quota', 'plan_only', 'usage_stats', 'unsupported']);
const ISOLATION_BASELINE_KEYS = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'NO_COLOR',
  ...(process.platform === 'win32' ? ['SYSTEMROOT', 'COMSPEC'] : []),
];
const CODEX_ENV_ALLOWLIST = [
  'PATH',
  'SHELL',
  'TERM',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TZ',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
] as const;
const RESERVED_ISOLATION_ENV_KEYS = [
  'HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'OPENCODE_CONFIG_DIR',
  'CURSOR_CONFIG_DIR',
  'TMPDIR',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
] as const;
const PROBE_DIR_ENV_KEYS = [
  'HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'OPENCODE_CONFIG_DIR',
  'CURSOR_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
] as const;

const ANSI_ESCAPE =
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const HELP_OUTPUT_LIMIT = 512 * 1024;
const MAX_SCRUB_DEPTH = 32;
const USAGE_OR_HELP_TEXT = new RegExp(
  '\\b(?:usage:|options:|flags:|commands:|unknown (?:sub)?command|' +
    'unrecognized (?:sub)?command|invalid (?:sub)?command|no such (?:sub)?command|' +
    'unknown (?:option|flag)|unrecognized arguments?|unsupported (?:option|flag))\\b',
  'i',
);
const SECRET_ENV_NAME =
  /(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE[_-]?KEY|SESSION|BEARER)/i;
const NON_SECRET_ENV_NAME = new RegExp(
  '^(?:MAX_(?:INPUT_|OUTPUT_|COMPLETION_)?TOKENS|TOKEN_(?:LIMIT|BUDGET|POLICY)|' +
    'PATH|HOME|CODEX_HOME|CLAUDE_CONFIG_DIR|OPENCODE_CONFIG_DIR|CURSOR_CONFIG_DIR|' +
    'TMPDIR|TEMP|TMP|SHELL|USER|LOGNAME|LANG|LC_ALL|LC_CTYPE|TERM|TZ|SSH_AUTH_SOCK)$',
  'i',
);
const CACHE_CONTEXT_ENV_NAME = new RegExp(
  '^(?:HOME|USER|LOGNAME|PATH|CODEX_.*|CLAUDE_.*|OPENCODE_.*|CURSOR_.*|AGY_.*|' +
    'ANTIGRAVITY_.*|XDG_.*|OPENAI_.*|ANTHROPIC_.*|GEMINI_.*|GOOGLE_.*|GROK_.*|XAI_.*|' +
    '.*_(?:API_KEY|TOKEN|SECRET|AUTH|CREDENTIAL|SESSION|BASE_URL|API_BASE|ENDPOINT|' +
    'ACCOUNT|PROFILE|HOME|CONFIG|DIR))$',
  'i',
);

export function harnessIdForExogentKind(kind: string): ExogentHarnessId | undefined {
  if (!Object.hasOwn(EXOGENT_HARNESS_MAP, kind)) return undefined;
  return EXOGENT_HARNESS_MAP[kind as ExogentAdapterKind];
}

export function exogentKindForHarness(harnessId: string): ExogentAdapterKind | undefined {
  return HARNESS_TO_KIND.get(harnessId);
}

export function isExogentProbeDisabled(env?: NodeJS.ProcessEnv): boolean {
  if (process.env.DAYTWOBENCH_DISABLE_EXOGENT_PROBE === '1') return true;
  return env?.DAYTWOBENCH_DISABLE_EXOGENT_PROBE === '1';
}

export type ExogentIsolationContext = IsolatedAppConfig;

export interface ExogentDiscoveryOptions {
  adapterKinds?: readonly ExogentAdapterKind[];
  refresh?: boolean;
  timeoutMs?: number;
  includeQuota?: boolean;
  adapters?: Partial<Record<ExogentAdapterKind, OneshotCliAdapter>>;
  profiles?: Partial<Record<ExogentAdapterKind, AdapterProfile>>;
  isolation?: ExogentIsolationContext;
  resolveExecutable?: (command: string, env?: NodeJS.ProcessEnv) => string | undefined;
  env?: NodeJS.ProcessEnv;
  root?: PublicRoot;
  now?: () => number;
}

export interface ExogentAdapterDiscovery {
  kind: ExogentAdapterKind;
  harnessId: ExogentHarnessId;
  command: string;
  detected: boolean;
  executable?: string;
}

export interface ExogentDiscoveredModel {
  id: string;
  label?: string;
  provider?: string;
  default?: boolean;
  efforts?: string[];
}

export interface ExogentModelDiscovery {
  kind: ExogentAdapterKind;
  harnessId: ExogentHarnessId;
  supported: boolean;
  models: ExogentDiscoveredModel[];
  reason?: string;
}

export interface ExogentQuotaDiscovery {
  kind: ExogentAdapterKind;
  harnessId: ExogentHarnessId;
  status: QuotaProbeStatus;
  quotaKind: QuotaProbeKind;
  windows: QuotaWindow[];
  exhausted: boolean;
  checkedAt: string;
  plan?: string;
  credits?: QuotaCredits;
  usageStats?: QuotaUsageStats;
  reason?: string;
}

export interface ExogentDiscoverySnapshot {
  enabled: boolean;
  adapters: ExogentAdapterDiscovery[];
  models: ExogentModelDiscovery[];
  quotas?: ExogentQuotaDiscovery[];
  checkedAt: string;
}

type StoredValue<T> = { generation: number; expiresAt: number; value: T };
const MAX_CACHE_ENTRIES = 128;
let globalNextGen = 1;

class ScopedProbeCache<T> {
  private readonly values = new Map<string, StoredValue<T>>();
  private readonly latestRefreshGen = new Map<string, number>();
  private readonly normalFlights = new Map<string, Promise<T>>();
  private readonly refreshFlights = new Map<string, Promise<T>>();
  private clearEpoch = 0;

  clear(): void {
    this.clearEpoch += 1;
    this.values.clear();
    this.latestRefreshGen.clear();
    this.normalFlights.clear();
    this.refreshFlights.clear();
  }

  private isBusy(key: string): boolean {
    return this.normalFlights.has(key) || this.refreshFlights.has(key);
  }

  private evictIdleValue(): void {
    if (this.values.size < MAX_CACHE_ENTRIES) return;
    for (const candidate of this.values.keys()) {
      if (!this.isBusy(candidate)) {
        this.values.delete(candidate);
        this.latestRefreshGen.delete(candidate);
        return;
      }
    }
  }

  private recordRefreshGen(key: string, gen: number): void {
    if (!this.latestRefreshGen.has(key) && this.latestRefreshGen.size >= MAX_CACHE_ENTRIES * 2) {
      for (const candidate of this.latestRefreshGen.keys()) {
        if (!this.isBusy(candidate) && !this.values.has(candidate)) {
          this.latestRefreshGen.delete(candidate);
          break;
        }
      }
    }
    this.latestRefreshGen.set(key, gen);
  }

  private commit(key: string, epoch: number, generation: number, value: T, expiresAt: number): void {
    if (epoch !== this.clearEpoch) return;
    if ((this.latestRefreshGen.get(key) ?? 0) > generation) return;
    const existing = this.values.get(key);
    if (existing && existing.generation > generation) return;
    if (!existing) this.evictIdleValue();
    this.values.set(key, { generation, expiresAt, value: structuredClone(value) });
  }

  readSync(key: string, nowMs: number, refresh?: boolean): T | undefined {
    if (refresh) return undefined;
    const hit = this.values.get(key);
    if (!hit) return undefined;
    if (nowMs >= hit.expiresAt) {
      this.values.delete(key);
      return undefined;
    }
    return structuredClone(hit.value);
  }

  beginWrite(key: string, refresh?: boolean): { epoch: number; gen: number } {
    const gen = globalNextGen++;
    if (refresh) this.recordRefreshGen(key, gen);
    return { epoch: this.clearEpoch, gen };
  }

  writeSync(
    key: string,
    value: T,
    nowMs: number,
    refresh?: boolean,
    ticket?: { epoch: number; gen: number },
  ): void {
    const active = ticket ?? this.beginWrite(key, refresh);
    this.commit(key, active.epoch, active.gen, value, nowMs + EXOGENT_CACHE_TTL_MS);
  }

  async run(
    key: string,
    nowMs: number,
    refresh: boolean | undefined,
    compute: () => Promise<T>,
  ): Promise<T> {
    if (!refresh) {
      const hit = this.readSync(key, nowMs, false);
      if (hit !== undefined) return hit;
      const activeRefresh = this.refreshFlights.get(key);
      if (activeRefresh) return structuredClone(await activeRefresh);
      const activeNormal = this.normalFlights.get(key);
      if (activeNormal) return structuredClone(await activeNormal);

      const epoch = this.clearEpoch;
      const gen = globalNextGen++;
      const promise = (async () => {
        const computed = await compute();
        this.commit(key, epoch, gen, computed, nowMs + EXOGENT_CACHE_TTL_MS);
        return computed;
      })();
      this.normalFlights.set(key, promise);
      try {
        return structuredClone(await promise);
      } finally {
        if (this.normalFlights.get(key) === promise) this.normalFlights.delete(key);
      }
    }

    const epoch = this.clearEpoch;
    const gen = globalNextGen++;
    this.recordRefreshGen(key, gen);
    const promise = (async () => {
      const computed = await compute();
      this.commit(key, epoch, gen, computed, nowMs + EXOGENT_CACHE_TTL_MS);
      return computed;
    })();
    this.refreshFlights.set(key, promise);
    try {
      return structuredClone(await promise);
    } finally {
      if (this.refreshFlights.get(key) === promise) this.refreshFlights.delete(key);
    }
  }
}

const adapterCache = new ScopedProbeCache<ExogentAdapterDiscovery>();
const modelCache = new ScopedProbeCache<ExogentModelDiscovery>();
const quotaCache = new ScopedProbeCache<ExogentQuotaDiscovery>();
const snapshotMetaCache = new ScopedProbeCache<string>();
const asyncHelpCache = new ScopedProbeCache<string>();
const objectStamps = new WeakMap<object, number>();
let nextObjectStamp = 1;

function stampOf(target: object | undefined, fallback: string): string {
  if (!target) return fallback;
  let stamp = objectStamps.get(target);
  if (!stamp) {
    stamp = nextObjectStamp++;
    objectStamps.set(target, stamp);
  }
  return `ref:${stamp}`;
}

export function clearExogentDiscoveryCache(): void {
  adapterCache.clear();
  modelCache.clear();
  quotaCache.clear();
  snapshotMetaCache.clear();
  asyncHelpCache.clear();
}

function resolveKinds(kinds?: readonly ExogentAdapterKind[]): ExogentAdapterKind[] {
  if (!kinds) return [...EXOGENT_ADAPTER_KINDS];
  const seen = new Set<ExogentAdapterKind>();
  for (const kind of kinds) {
    if (Object.hasOwn(EXOGENT_HARNESS_MAP, kind)) seen.add(kind);
  }
  return [...seen];
}

function resolveTimeoutMs(timeoutMs?: number): number {
  const requested = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
    ? Math.max(1, Math.floor(timeoutMs))
    : DEFAULT_EXOGENT_TIMEOUT_MS;
  return probeTimeout(requested);
}

function remainingBudgetMs(deadline: number): number {
  return Math.max(1, Math.ceil(deadline - performance.now()));
}

const UNSET_SENTINEL = { __unset__: true } as const;
type SerializedEnvEntry = [string, string | typeof UNSET_SENTINEL];

function sortedRecordEntries(
  record: Readonly<Record<string, string | undefined>> | undefined,
  filter?: (key: string) => boolean,
): SerializedEnvEntry[] {
  if (!record) return [];
  const entries: SerializedEnvEntry[] = [];
  for (const key of Object.keys(record)) {
    if (!Object.hasOwn(record, key)) continue;
    if (filter && !filter(key)) continue;
    const val = record[key];
    entries.push([key, val === undefined ? UNSET_SENTINEL : val]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries;
}

function statSignature(file: string): string {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return 'absent';
    return `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'err';
    return `unreadable:${code}`;
  }
}

function sourceCodexDir(env: NodeJS.ProcessEnv): string {
  if (typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim()) {
    return path.resolve(env.CODEX_HOME);
  }
  const home = typeof env.HOME === 'string' && env.HOME.trim() ? env.HOME : os.homedir();
  return path.resolve(home, '.codex');
}

function mergeProbeEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  profileEnv?: AdapterProfile['env'],
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string') merged[key] = value;
  }
  if (profileEnv) {
    for (const key of Object.keys(profileEnv)) {
      if (!Object.hasOwn(profileEnv, key)) continue;
      const value = profileEnv[key];
      if (value === undefined) delete merged[key];
      else merged[key] = value;
    }
  }
  merged.NO_COLOR = '1';
  return merged;
}

function kindCacheKey(kind: ExogentAdapterKind, opts?: ExogentDiscoveryOptions): string {
  const baseEnv = opts?.env ?? process.env;
  const profile = opts?.profiles?.[kind];
  const mergedEnv = mergeProbeEnvironment(baseEnv, profile?.env);
  const adapter = opts?.adapters?.[kind] ?? getBuiltinAdapter(kind);
  const adapterRef = stampOf(opts?.adapters?.[kind], 'builtin');
  const resolver = opts?.resolveExecutable ?? resolveExecutablePath;
  let resolvedExecutable = '';
  try {
    const rawCmd = profile?.command
      ?? (adapter.resolveCommand ? adapter.resolveCommand(profile ?? {}, mergedEnv) : adapter.command);
    resolvedExecutable = resolver(rawCmd, mergedEnv) ?? '';
  } catch {
    resolvedExecutable = '__resolver_error__';
  }
  const profileContext = profile
    ? {
        command: profile.command ?? '',
        commandArgs: profile.commandArgs ?? [],
        extraArgs: profile.extraArgs ?? [],
        model: profile.model ?? '',
        effort: profile.effort ?? '',
        antigravityCommand: profile.antigravityCommand ?? '',
        env: sortedRecordEntries(profile.env),
      }
    : null;
  const allowlistedKeys = new Set<string>();
  if (opts?.isolation) {
    const rawBase = Array.isArray(opts.isolation.baseEnvKeys)
      ? opts.isolation.baseEnvKeys
      : opts.isolation.baseEnvKeys === undefined
        ? ISOLATION_BASELINE_KEYS
        : [];
    const rawExtra = Array.isArray(opts.isolation.envAllowlist)
      ? opts.isolation.envAllowlist
      : [];
    for (const name of [...rawBase, ...rawExtra]) {
      if (typeof name !== 'string' || !name) continue;
      allowlistedKeys.add(process.platform === 'win32' ? name.toUpperCase() : name);
    }
  }
  const envContext = sortedRecordEntries(
    baseEnv,
    key =>
      CACHE_CONTEXT_ENV_NAME.test(key) ||
      allowlistedKeys.has(process.platform === 'win32' ? key.toUpperCase() : key),
  );
  const isolation = opts?.isolation
    ? {
        profileDir: opts.isolation.profileDir,
        envAllowlist: Array.isArray(opts.isolation.envAllowlist)
          ? [...opts.isolation.envAllowlist].sort()
          : [],
        baseEnvKeys:
          opts.isolation.baseEnvKeys === undefined
            ? null
            : Array.isArray(opts.isolation.baseEnvKeys)
              ? [...opts.isolation.baseEnvKeys].sort()
              : '__invalid__',
        allowlistedEnv: [...allowlistedKeys].sort().map((k): SerializedEnvEntry => [
          k,
          Object.hasOwn(baseEnv, k) && baseEnv[k] !== undefined ? baseEnv[k]! : UNSET_SENTINEL,
        ]),
        envOverrides: sortedRecordEntries(opts.isolation.envOverrides),
        disableGlobalMcp: opts.isolation.disableGlobalMcp ?? true,
        allowHostAuthFallback: opts.isolation.allowHostAuthFallback ?? false,
        isolatedKeychain: Boolean(opts.isolation.isolatedKeychain),
      }
    : null;
  let codexAuthSig = '';
  if (kind === 'codex') {
    const codexDir = sourceCodexDir(baseEnv);
    codexAuthSig = [
      statSignature(path.join(codexDir, 'auth.json')),
      statSignature(path.join(codexDir, 'config.toml')),
    ].join('|');
  }
  const digest = hashBuffer(
    JSON.stringify([
      kind,
      adapterRef,
      resolvedExecutable,
      profileContext,
      envContext,
      isolation,
      codexAuthSig,
    ]),
  );
  return `${kind}:${digest}`;
}

export function exogentDiscoveryScopeKey(opts?: ExogentDiscoveryOptions): string {
  const kinds = resolveKinds(opts?.adapterKinds);
  return hashBuffer(
    JSON.stringify([
      Boolean(opts?.includeQuota) ? 1 : 0,
      kinds.map(kind => kindCacheKey(kind, opts)),
    ]),
  );
}

interface RedactionContext {
  root?: PublicRoot;
  secrets: string[];
  homes: string[];
  roots: string[];
}

function addSecretForms(sink: Set<string>, raw: string | undefined): void {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (trimmed.length < 4) return;
  let literal = trimmed;
  for (let depth = 0; depth <= 2; depth++) {
    if (literal.length >= 4) sink.add(literal);
    const escaped = JSON.stringify(literal).slice(1, -1);
    if (escaped === literal) break;
    literal = escaped;
  }
  rememberUrlForms(sink, trimmed);
}

function collectEnvSecrets(
  source: Readonly<Record<string, string | undefined>> | undefined,
  sink: Set<string>,
): void {
  if (!source) return;
  for (const [key, value] of Object.entries(source)) {
    if (!value || NON_SECRET_ENV_NAME.test(key)) continue;
    if (SECRET_ENV_NAME.test(key)) addSecretForms(sink, value);
  }
}

function registerPathVariant(sink: Set<string>, dir: string | null | undefined): void {
  if (!dir || typeof dir !== 'string') return;
  const trimmed = dir.trim().replace(/[\\/]+$/, '');
  if (!trimmed || trimmed === '/' || /^[A-Za-z]:$/.test(trimmed)) return;
  sink.add(trimmed);
  try {
    const real = fs.realpathSync.native(trimmed).replace(/[\\/]+$/, '');
    if (real && real !== '/' && !/^[A-Za-z]:$/.test(real)) sink.add(real);
  } catch {
    // Non-existent synthetic path.
  }
}

function collectProbeDirs(
  source: Readonly<Record<string, string | undefined>> | undefined,
  sink: Set<string>,
): void {
  if (!source) return;
  for (const key of PROBE_DIR_ENV_KEYS) {
    if (typeof source[key] === 'string') registerPathVariant(sink, source[key]);
  }
}

function buildRedactionContext(
  opts?: ExogentDiscoveryOptions,
  extraDirs?: readonly string[],
  baseCtx?: RedactionContext,
  extraEnv?: NodeJS.ProcessEnv,
): RedactionContext {
  const secretSet = new Set<string>(baseCtx?.secrets);
  collectEnvSecrets(process.env, secretSet);
  collectEnvSecrets(opts?.env, secretSet);
  collectEnvSecrets(extraEnv, secretSet);
  collectEnvSecrets(opts?.isolation?.envOverrides, secretSet);
  if (opts?.profiles) {
    for (const profile of Object.values(opts.profiles)) {
      collectEnvSecrets(profile?.env, secretSet);
    }
  }
  const secrets = [...secretSet].sort((a, b) => b.length - a.length);

  const homeSet = new Set<string>(baseCtx?.homes);
  registerPathVariant(homeSet, os.homedir());
  collectProbeDirs(process.env, homeSet);
  collectProbeDirs(opts?.env, homeSet);
  collectProbeDirs(extraEnv, homeSet);
  collectProbeDirs(opts?.isolation?.envOverrides, homeSet);
  if (opts?.isolation?.profileDir) registerPathVariant(homeSet, opts.isolation.profileDir);
  if (opts?.profiles) {
    for (const profile of Object.values(opts.profiles)) {
      collectProbeDirs(profile?.env, homeSet);
    }
  }
  for (const dir of extraDirs ?? []) registerPathVariant(homeSet, dir);
  const homes = [...homeSet].sort((a, b) => b.length - a.length);

  const foldCase = process.platform === 'darwin' || process.platform === 'win32';
  const homeCompare = new Set(homes.map(h => (foldCase ? h.toLowerCase() : h)));
  const rootSet = new Set<string>();
  for (const inherited of baseCtx?.roots ?? []) {
    const key = foldCase ? inherited.toLowerCase() : inherited;
    if (!homeCompare.has(key)) rootSet.add(inherited);
  }
  const rawRoots = Array.isArray(opts?.root) ? opts.root : opts?.root ? [opts.root] : [];
  for (const candidate of rawRoots) {
    if (!candidate) continue;
    const temp = new Set<string>();
    registerPathVariant(temp, candidate);
    for (const resolved of temp) {
      const key = foldCase ? resolved.toLowerCase() : resolved;
      if (!homeCompare.has(key)) rootSet.add(resolved);
    }
  }
  const roots = [...rootSet].sort((a, b) => b.length - a.length);
  return { root: opts?.root ?? baseCtx?.root, secrets, homes, roots };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceCredential(text: string, secret: string): string {
  let at = credentialIndex(text, secret);
  if (at < 0) return text;
  let start = 0;
  let out = '';
  while (at >= 0) {
    out += text.slice(start, at) + '[REDACTED]';
    start = at + secret.length;
    at = credentialIndex(text, secret, start);
  }
  return out + text.slice(start);
}

function scrubString(raw: string, ctx: RedactionContext): string {
  let text = raw;
  for (const secret of ctx.secrets) text = replaceCredential(text, secret);
  text = redactSecrets(text);

  const homeFlags = process.platform === 'darwin' || process.platform === 'win32' ? 'gi' : 'g';
  for (const homeDir of ctx.homes) {
    text = text.replace(new RegExp(escapeRegExp(homeDir), homeFlags), '~');
  }
  for (const rootDir of ctx.roots) {
    if (text.includes(rootDir + path.sep)) text = text.replaceAll(rootDir + path.sep, './');
    if (text.includes(rootDir)) text = text.replaceAll(rootDir, '.');
  }
  text = text.replace(
    /(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]+Users[\\/]+|\/Users\/)([^/\\\s"'\x60<>),;:\]}]+)/gi,
    '~',
  );
  text = text.replace(
    /(?<!\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s)(?<![A-Za-z0-9])\/home\/([^/\\\s"'\x60<>),;:\]}]+)/gi,
    '~',
  );
  for (const secret of ctx.secrets) text = replaceCredential(text, secret);
  return redactSecrets(text);
}

function isPreservedStructuralValue(key: string | undefined, value: string): boolean {
  if (key === 'kind') return Object.hasOwn(EXOGENT_HARNESS_MAP, value);
  if (key === 'harnessId') return HARNESS_TO_KIND.has(value);
  if (key === 'status') return QUOTA_STATUSES.has(value);
  if (key === 'quotaKind') return QUOTA_KINDS.has(value);
  return false;
}

function scrubDeep(
  value: unknown,
  ctx: RedactionContext,
  ancestors: WeakSet<object>,
  depth = 0,
  key?: string,
): unknown {
  if (typeof value === 'string') {
    return isPreservedStructuralValue(key, value) ? value : scrubString(value, ctx);
  }
  if (!value || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[Circular]';
  if (depth >= MAX_SCRUB_DEPTH) return '[Truncated]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => scrubDeep(item, ctx, ancestors, depth + 1));
    }
    const out: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(value)) {
      if (child === undefined) continue;
      const safeKey = /^[a-z][A-Za-z0-9_]*$/.test(k) ? k : scrubString(k, ctx);
      out[safeKey] = scrubDeep(child, ctx, ancestors, depth + 1, k);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function scrubValue<T>(
  value: T,
  opts?: ExogentDiscoveryOptions,
  extraDirs?: readonly string[],
  baseCtx?: RedactionContext,
): T {
  const ctx = buildRedactionContext(opts, extraDirs, baseCtx);
  return scrubDeep(value, ctx, new WeakSet<object>()) as T;
}

function sanitizeOutput<T>(
  value: T,
  opts?: ExogentDiscoveryOptions,
  baseCtx?: RedactionContext,
): T {
  return publicOutput(scrubValue(value, opts, undefined, baseCtx), opts?.root);
}

function commandBasename(raw: string, ctx: RedactionContext): string {
  const normalized = raw.trim().replace(/\\/g, '/');
  const base = path.posix.basename(normalized);
  return scrubString(base || normalized, ctx);
}

function errorReason(
  error: unknown,
  fallback: string,
  opts?: ExogentDiscoveryOptions,
  extraDirs?: readonly string[],
  baseCtx?: RedactionContext,
): string {
  const raw = error instanceof Error && error.message.trim() ? error.message.trim() : fallback;
  return scrubString(raw, buildRedactionContext(opts, extraDirs, baseCtx));
}

function killChildGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (pid && pid > 1 && process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // Fall back to direct child kill.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Already exited.
  }
}

interface PreparedExecution {
  env: NodeJS.ProcessEnv;
  lockedEnv: Record<string, string>;
  sanitizedProfile: AdapterProfile;
  effectiveIsolation?: ExogentIsolationContext;
  cwd?: string;
  extraDirs: string[];
  cleanup: () => void;
}

function stripReservedProfileEnv(
  profile: AdapterProfile,
  reserved: ReadonlySet<string>,
): AdapterProfile {
  if (!profile.env) return profile;
  const filtered: Record<string, string | undefined> = {};
  for (const key of Object.keys(profile.env)) {
    if (!Object.hasOwn(profile.env, key) || reserved.has(key)) continue;
    filtered[key] = profile.env[key];
  }
  return { ...profile, env: filtered };
}

function buildEffectiveIsolation(
  isolation: ExogentIsolationContext,
  baseEnv: NodeJS.ProcessEnv,
): ExogentIsolationContext {
  if (baseEnv === process.env) return isolation;
  const allowed = [
    ...(isolation.baseEnvKeys ?? ISOLATION_BASELINE_KEYS),
    ...(isolation.envAllowlist ?? []),
  ];
  const baseOverrides: Record<string, string | undefined> = {};
  for (const name of allowed) {
    const key = process.platform === 'win32' ? name.toUpperCase() : name;
    baseOverrides[key] = Object.hasOwn(baseEnv, key) ? baseEnv[key] : undefined;
  }
  return {
    ...isolation,
    envOverrides: {
      ...baseOverrides,
      ...(isolation.envOverrides ?? {}),
    },
  };
}

function prepareExecutionContext(
  kind: ExogentAdapterKind,
  profile: AdapterProfile,
  opts: ExogentDiscoveryOptions | undefined,
  forQuota: boolean,
): PreparedExecution {
  const baseEnv = opts?.env ?? process.env;
  if (opts?.isolation) {
    const effectiveIsolation = buildEffectiveIsolation(opts.isolation, baseEnv);
    const isolated = prepareIsolatedProfile(effectiveIsolation, kind, profile.env);
    const lockedEnv: Record<string, string> = {};
    for (const key of RESERVED_ISOLATION_ENV_KEYS) {
      if (typeof isolated.env[key] === 'string') lockedEnv[key] = isolated.env[key];
    }
    const sanitizedProfile = stripReservedProfileEnv(profile, new Set(Object.keys(lockedEnv)));
    return {
      env: isolated.env,
      lockedEnv,
      sanitizedProfile,
      effectiveIsolation,
      cwd: isolated.profileDir,
      extraDirs: [isolated.profileDir],
      cleanup: () => {},
    };
  }

  if (forQuota && kind === 'codex') {
    const tempRoot = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), 'd2b-codex-probe-'),
    );
    try {
      const codexHome = path.join(tempRoot, '.codex-home');
      const sourceHome = sourceCodexDir(baseEnv);
      let initialized = false;
      try {
        createIsolatedCodexHome({
          targetDir: codexHome,
          model: 'codex-probe',
          sourceCodexHome: sourceHome,
        });
        initialized = true;
      } catch {
        prepareEmptyRuntime(codexHome);
      }

      const reserved = new Set<string>([
        'HOME',
        'CODEX_HOME',
        'TMPDIR',
        'TEMP',
        'TMP',
        'USERPROFILE',
      ]);
      const sanitizedProfile = stripReservedProfileEnv(profile, reserved);
      const allowlisted: NodeJS.ProcessEnv = { NO_COLOR: '1' };
      for (const key of CODEX_ENV_ALLOWLIST) {
        const val = baseEnv[key];
        if (typeof val === 'string') allowlisted[key] = val;
      }
      if (sanitizedProfile.env) {
        for (const key of Object.keys(sanitizedProfile.env)) {
          if (!Object.hasOwn(sanitizedProfile.env, key)) continue;
          const val = sanitizedProfile.env[key];
          if (val === undefined) delete allowlisted[key];
          else allowlisted[key] = val;
        }
      }
      const isolatedBase = codexProcessEnv(codexHome);
      const inheritProcessEnv = baseEnv === process.env;
      const shellHome = isolatedBase.HOME ?? path.join(codexHome, 'shell-home');
      const lockedEnv: Record<string, string> = {
        HOME: shellHome,
        CODEX_HOME: codexHome,
        TMPDIR: tempRoot,
      };
      const env: NodeJS.ProcessEnv = {
        ...allowlisted,
        ...(inheritProcessEnv && isolatedBase.OPENAI_API_KEY
          ? { OPENAI_API_KEY: isolatedBase.OPENAI_API_KEY }
          : {}),
        ...lockedEnv,
      };
      for (const [key, val] of Object.entries(isolatedBase)) {
        if (!Object.hasOwn(env, key) && !CODEX_ENV_ALLOWLIST.includes(key as never)) {
          if (inheritProcessEnv || baseEnv[key] !== undefined) {
            env[key] = baseEnv[key] ?? val;
          }
        }
      }
      if (baseEnv.PATH !== undefined) env.PATH = baseEnv.PATH;
      else delete env.PATH;
      Object.assign(env, lockedEnv);

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        try {
          if (initialized) sealIsolatedCodexHome(codexHome);
        } catch {
          // Best-effort seal before deleting tempRoot.
        }
        fs.rmSync(tempRoot, { recursive: true, force: true });
      };
      return {
        env,
        lockedEnv,
        sanitizedProfile,
        cwd: tempRoot,
        extraDirs: [tempRoot, codexHome, shellHome],
        cleanup,
      };
    } catch (error) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      throw error;
    }
  }

  return {
    env: mergeProbeEnvironment(baseEnv, profile.env),
    lockedEnv: {},
    sanitizedProfile: profile,
    extraDirs: [],
    cleanup: () => {},
  };
}

type AsyncHelpOutcome =
  | { status: 'ok'; text: string }
  | { status: 'timed_out' }
  | { status: 'unavailable' }
  | { status: 'empty_failure' }
  | { status: 'failed'; text: string };

async function probeCliHelpAsync(
  scopeKey: string,
  command: string,
  commandArgs: readonly string[],
  helpArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
  timeoutMs: number,
  nowMs: number,
  signal: AbortSignal,
  cacheNonZero: boolean,
  refresh?: boolean,
  resolveExec?: (command: string, env?: NodeJS.ProcessEnv) => string | undefined,
): Promise<AsyncHelpOutcome> {
  if (signal.aborted) return { status: 'timed_out' };
  const commandPath = resolveExec
    ? resolveExec(command, env)
    : resolveExecutablePath(command, env, cwd);
  if (!commandPath) return { status: 'unavailable' };
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(commandPath, { throwIfNoEntry: false });
  } catch {
    return { status: 'unavailable' };
  }
  if (!stat?.isFile()) return { status: 'unavailable' };

  const cacheKey = hashBuffer(
    JSON.stringify([
      scopeKey,
      commandPath,
      stat.mtimeMs,
      stat.size,
      commandArgs,
      helpArgs,
      cwd ?? '',
    ]),
  );
  const cached = asyncHelpCache.readSync(cacheKey, nowMs, refresh);
  if (cached !== undefined) return { status: 'ok', text: cached };
  const writeTicket = asyncHelpCache.beginWrite(cacheKey, refresh);

  return new Promise<AsyncHelpOutcome>(resolve => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let totalBytes = 0;
    let child: ChildProcess;

    const finish = (outcome: AsyncHelpOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };

    try {
      child = spawn(commandPath, [...commandArgs, ...helpArgs], {
        env,
        ...(cwd !== undefined ? { cwd } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch {
      resolve({ status: 'unavailable' });
      return;
    }

    const onAbort = () => {
      timedOut = true;
      killChildGroup(child);
      finish({ status: 'timed_out' });
    };

    const timer = setTimeout(onAbort, Math.max(1, Math.min(timeoutMs, 3_000)));
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (totalBytes >= HELP_OUTPUT_LIMIT) return;
      totalBytes += chunk.length;
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      if (totalBytes >= HELP_OUTPUT_LIMIT) return;
      totalBytes += chunk.length;
      stderr += chunk;
    });
    child.once('error', () => finish(timedOut ? { status: 'timed_out' } : { status: 'unavailable' }));
    child.once('close', (code, exitSignal) => {
      if (timedOut) {
        finish({ status: 'timed_out' });
        return;
      }
      if (exitSignal) {
        finish({ status: 'unavailable' });
        return;
      }
      const text = [stdout, stderr].filter(Boolean).join('\n').replace(ANSI_ESCAPE, '');
      if (code !== 0 && !text.trim()) {
        finish({ status: 'empty_failure' });
        return;
      }
      if (code !== 0 && !cacheNonZero && !USAGE_OR_HELP_TEXT.test(text)) {
        finish({ status: 'failed', text });
        return;
      }
      asyncHelpCache.writeSync(cacheKey, text, nowMs, refresh, writeTicket);
      finish({ status: 'ok', text });
    });
  });
}

function createManagedTransport(
  exec: PreparedExecution,
  controller: AbortController,
  appendStandalone = false,
): NonNullable<ListModelsOptions['spawnTransport']> {
  return (spec, start) => {
    const args = appendStandalone && !(spec.args ?? []).includes('--standalone')
      ? [...(spec.args ?? []), '--standalone']
      : spec.args;
    const child = start({
      ...spec,
      ...(!spec.cwd && exec.cwd ? { cwd: exec.cwd } : {}),
      ...(args ? { args } : {}),
      clearEnv: true,
      envOverrides: {
        ...exec.env,
        ...(spec.envOverrides ?? {}),
        ...exec.lockedEnv,
      },
    });
    const kill = () => killChildGroup(child);
    if (controller.signal.aborted) kill();
    else controller.signal.addEventListener('abort', kill, { once: true });
    child.once('close', () => controller.signal.removeEventListener('abort', kill));
    return child;
  };
}

async function withBoundedTimeout<T>(
  work: () => Promise<T>,
  timeoutMs: number,
  onTimeout: () => T,
): Promise<{ value: T; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work().then(value => ({ value, timedOut: false })),
      new Promise<{ value: T; timedOut: boolean }>(resolve => {
        timer = setTimeout(() => resolve({ value: onTimeout(), timedOut: true }), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function defaultQuotaKind(kind: ExogentAdapterKind): QuotaProbeKind {
  if (kind === 'claude') return 'plan_only';
  if (kind === 'opencode') return 'usage_stats';
  return 'quota';
}

function quotaHelpArgs(kind: ExogentAdapterKind): readonly string[] | undefined {
  if (kind === 'antigravity' || kind === 'cursor') return ['usage', '--help'];
  if (kind === 'opencode') return ['stats', '--help'];
  return undefined;
}

function probeSingleAdapterRaw(
  kind: ExogentAdapterKind,
  opts?: ExogentDiscoveryOptions,
  nowMs = opts?.now?.() ?? Date.now(),
  outerCtx?: RedactionContext,
): ExogentAdapterDiscovery {
  const key = kindCacheKey(kind, opts);
  const cached = adapterCache.readSync(key, nowMs, opts?.refresh);
  if (cached) return cached;

  const harnessId = EXOGENT_HARNESS_MAP[kind];
  const env = mergeProbeEnvironment(opts?.env ?? process.env, opts?.profiles?.[kind]?.env);
  const adapter = opts?.adapters?.[kind] ?? getBuiltinAdapter(kind);
  const profile = opts?.profiles?.[kind] ?? {};
  const resolver = opts?.resolveExecutable ?? resolveExecutablePath;
  const ctx = outerCtx ?? buildRedactionContext(opts);

  let entry: ExogentAdapterDiscovery;
  try {
    const rawCommand = profile.command
      ?? (adapter.resolveCommand ? adapter.resolveCommand(profile, env) : adapter.command);
    const command = commandBasename(rawCommand || adapter.command, ctx);
    const resolved = resolver(rawCommand, env);
    const executable = resolved ? commandBasename(resolved, ctx) : undefined;
    entry = {
      kind,
      harnessId,
      command,
      detected: Boolean(resolved),
      ...(executable ? { executable } : {}),
    };
  } catch {
    entry = {
      kind,
      harnessId,
      command: commandBasename(adapter.command, ctx),
      detected: false,
    };
  }
  adapterCache.writeSync(key, entry, nowMs, opts?.refresh);
  return entry;
}

function normalizeModel(item: DiscoveredModel): ExogentDiscoveredModel | undefined {
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  if (!id) return undefined;
  const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : undefined;
  const provider = typeof item.provider === 'string' && item.provider.trim()
    ? item.provider.trim()
    : undefined;
  const efforts = Array.isArray(item.efforts)
    ? item.efforts.filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
    : undefined;
  return {
    id,
    ...(label ? { label } : {}),
    ...(provider ? { provider } : {}),
    ...(item.default === true ? { default: true } : {}),
    ...(efforts && efforts.length > 0 ? { efforts } : {}),
  };
}

async function discoverSingleModelsRaw(
  kind: ExogentAdapterKind,
  opts?: ExogentDiscoveryOptions,
  nowMs = opts?.now?.() ?? Date.now(),
  outerCtx?: RedactionContext,
): Promise<ExogentModelDiscovery> {
  const preFlightCtx = buildRedactionContext(opts, undefined, outerCtx);
  const key = kindCacheKey(kind, opts);
  return modelCache.run(key, nowMs, opts?.refresh, async () => {
    const harnessId = EXOGENT_HARNESS_MAP[kind];
    const injected = opts?.adapters?.[kind];
    const adapter = injected ?? getBuiltinAdapter(kind);
    const profile = opts?.profiles?.[kind] ?? {};
    const timeoutMs = resolveTimeoutMs(opts?.timeoutMs);
    const deadline = performance.now() + timeoutMs;
    const controller = new AbortController();
    let exec: PreparedExecution | undefined;
    let probeCtx = preFlightCtx;

    try {
      exec = prepareExecutionContext(kind, profile, opts, false);
      probeCtx = buildRedactionContext(opts, exec.extraDirs, preFlightCtx, exec.env);
      const effectiveCommand = exec.sanitizedProfile.command
        ?? (adapter.resolveCommand
          ? adapter.resolveCommand(exec.sanitizedProfile, exec.env)
          : adapter.command);
      if (!injected && kind !== 'claude' && kind !== 'codex') {
        const resolver = opts?.resolveExecutable ?? resolveExecutablePath;
        if (!resolver(effectiveCommand, exec.env)) {
          return {
            kind,
            harnessId,
            supported: Boolean(adapter.listModels),
            models: [],
            reason: adapter.listModels
              ? 'CLI unavailable.'
              : `Adapter ${kind} does not support model discovery.`,
          };
        }
      }
      const effectiveProfile: AdapterProfile = injected
        ? exec.sanitizedProfile
        : { ...exec.sanitizedProfile, command: effectiveCommand };

      let appendStandalone = false;
      if (!injected && kind === 'opencode') {
        const help = await probeCliHelpAsync(
          key,
          effectiveCommand,
          effectiveProfile.commandArgs ?? [],
          ['models', '--help'],
          exec.env,
          exec.cwd,
          remainingBudgetMs(deadline),
          nowMs,
          controller.signal,
          true,
          opts?.refresh,
          opts?.resolveExecutable,
        );
        if (help.status === 'timed_out') {
          controller.abort();
          return {
            kind,
            harnessId,
            supported: true,
            models: [],
            reason: 'Model discovery timed out.',
          };
        }
        if (help.status === 'ok' && /(?:^|[\s,])--standalone\b/.test(help.text)) {
          appendStandalone = true;
        }
      }

      const activeExec = exec;
      const budget = remainingBudgetMs(deadline);
      const { value: raw } = await withBoundedTimeout<ListModelsResult>(
        () =>
          listModels(adapter, effectiveProfile, {
            timeoutMs: budget,
            ...(activeExec.effectiveIsolation ? { isolation: activeExec.effectiveIsolation } : {}),
            ...(!injected
              ? { spawnTransport: createManagedTransport(activeExec, controller, appendStandalone) }
              : {}),
          }),
        budget,
        () => {
          controller.abort();
          return {
            supported: Boolean(adapter.listModels),
            models: [],
            reason: 'Model discovery timed out.',
          };
        },
      );

      const models: ExogentDiscoveredModel[] = [];
      for (const candidate of raw.models ?? []) {
        const normalized = normalizeModel(candidate);
        if (normalized) models.push(normalized);
      }
      const reason = typeof raw.reason === 'string' && raw.reason.trim()
        ? raw.reason.trim()
        : undefined;
      return scrubValue(
        {
          kind,
          harnessId,
          supported: Boolean(raw.supported),
          models,
          ...(reason ? { reason } : {}),
        },
        opts,
        exec.extraDirs,
        probeCtx,
      );
    } catch (error) {
      controller.abort();
      return {
        kind,
        harnessId,
        supported: Boolean(adapter.listModels),
        models: [],
        reason: errorReason(error, 'Model discovery failed.', opts, exec?.extraDirs, probeCtx),
      };
    } finally {
      exec?.cleanup();
    }
  });
}

function computeExhausted(raw: QuotaProbeResult, windows: readonly QuotaWindow[]): boolean {
  if (typeof raw.exhausted === 'boolean') return raw.exhausted;
  if (!windows.length) return false;
  return windows.every(
    w =>
      (typeof w.remainingPercent === 'number' && w.remainingPercent <= 0) ||
      (typeof w.usedPercent === 'number' && w.usedPercent >= 100),
  );
}

async function probeSingleQuotaRaw(
  kind: ExogentAdapterKind,
  opts?: ExogentDiscoveryOptions,
  nowMs = opts?.now?.() ?? Date.now(),
  outerCtx?: RedactionContext,
): Promise<ExogentQuotaDiscovery> {
  const preFlightCtx = buildRedactionContext(opts, undefined, outerCtx);
  const key = kindCacheKey(kind, opts);
  return quotaCache.run(key, nowMs, opts?.refresh, async () => {
    const harnessId = EXOGENT_HARNESS_MAP[kind];
    const checkedAt = new Date(nowMs).toISOString();
    const injected = opts?.adapters?.[kind];
    const adapter = injected ?? getBuiltinAdapter(kind);
    const profile = opts?.profiles?.[kind] ?? {};
    const timeoutMs = resolveTimeoutMs(opts?.timeoutMs);
    const deadline = performance.now() + timeoutMs;
    const controller = new AbortController();
    let exec: PreparedExecution | undefined;
    let probeCtx = preFlightCtx;
    let probeFlight: Promise<QuotaProbeResult> | undefined;
    let timedOut = false;

    try {
      exec = prepareExecutionContext(kind, profile, opts, true);
      probeCtx = buildRedactionContext(opts, exec.extraDirs, preFlightCtx, exec.env);
      const effectiveCommand = exec.sanitizedProfile.command
        ?? (adapter.resolveCommand
          ? adapter.resolveCommand(exec.sanitizedProfile, exec.env)
          : adapter.command);
      if (!injected) {
        const resolver = opts?.resolveExecutable ?? resolveExecutablePath;
        if (!resolver(effectiveCommand, exec.env)) {
          return {
            kind,
            harnessId,
            status: adapter.probeQuota ? 'unavailable' : 'unsupported',
            quotaKind: adapter.probeQuota ? defaultQuotaKind(kind) : 'unsupported',
            windows: [],
            exhausted: false,
            checkedAt,
            reason: adapter.probeQuota
              ? 'CLI unavailable.'
              : `Adapter ${kind} does not support quota probing.`,
          };
        }
      }
      const effectiveProfile: AdapterProfile = injected
        ? exec.sanitizedProfile
        : { ...exec.sanitizedProfile, command: effectiveCommand };

      let cliHelp: string | undefined;
      let skipCliProbe = false;
      const helpArgs = !injected ? quotaHelpArgs(kind) : undefined;
      if (helpArgs) {
        const help = await probeCliHelpAsync(
          key,
          effectiveCommand,
          effectiveProfile.commandArgs ?? [],
          helpArgs,
          exec.env,
          exec.cwd,
          remainingBudgetMs(deadline),
          nowMs,
          controller.signal,
          false,
          opts?.refresh,
          opts?.resolveExecutable,
        );
        if (help.status === 'timed_out') {
          controller.abort();
          return {
            kind,
            harnessId,
            status: 'unavailable',
            quotaKind: defaultQuotaKind(kind),
            windows: [],
            exhausted: false,
            checkedAt,
            reason: 'Quota probe timed out.',
          };
        }
        if (help.status === 'unavailable' || help.status === 'empty_failure') {
          return {
            kind,
            harnessId,
            status: 'unavailable',
            quotaKind: defaultQuotaKind(kind),
            windows: [],
            exhausted: false,
            checkedAt,
            reason: 'CLI unavailable.',
          };
        }
        if (help.status === 'ok') cliHelp = help.text;
        else skipCliProbe = true;
      }

      const activeExec = exec;
      const budget = remainingBudgetMs(deadline);
      const outcome = await withBoundedTimeout<QuotaProbeResult>(
        () => {
          probeFlight = probeQuota(adapter, effectiveProfile, {
            timeoutMs: budget,
            signal: controller.signal,
            probeEnv: activeExec.env,
            ...(cliHelp !== undefined ? { cliHelp } : {}),
            ...(skipCliProbe ? { skipCliProbe: true } : {}),
            ...(activeExec.effectiveIsolation ? { isolation: activeExec.effectiveIsolation } : {}),
            ...(!injected
              ? { spawnTransport: createManagedTransport(activeExec, controller) }
              : {}),
          });
          return probeFlight;
        },
        budget,
        () => {
          controller.abort();
          return {
            adapter: kind,
            status: 'unavailable',
            kind: defaultQuotaKind(kind),
            checkedAt,
            windows: [],
            error: 'Quota probe timed out.',
          };
        },
      );
      timedOut = outcome.timedOut;
      const raw = outcome.value;
      const windows = Array.isArray(raw.windows) ? [...raw.windows] : [];
      const exhausted = computeExhausted(raw, windows);
      const resolvedCheckedAt = typeof raw.checkedAt === 'string' && raw.checkedAt.trim()
        ? raw.checkedAt.trim()
        : checkedAt;
      const plan = typeof raw.plan === 'string' && raw.plan.trim() ? raw.plan.trim() : undefined;
      const rawReason = typeof raw.error === 'string' && raw.error.trim()
        ? raw.error.trim()
        : typeof raw.note === 'string' && raw.note.trim()
          ? raw.note.trim()
          : undefined;

      return scrubValue(
        {
          kind,
          harnessId,
          status: raw.status,
          quotaKind: raw.kind,
          windows,
          exhausted,
          checkedAt: resolvedCheckedAt,
          ...(plan ? { plan } : {}),
          ...(raw.credits ? { credits: raw.credits } : {}),
          ...(raw.usageStats ? { usageStats: raw.usageStats } : {}),
          ...(rawReason ? { reason: rawReason } : {}),
        },
        opts,
        exec.extraDirs,
        probeCtx,
      );
    } catch (error) {
      controller.abort();
      return {
        kind,
        harnessId,
        status: 'error',
        quotaKind: defaultQuotaKind(kind),
        windows: [],
        exhausted: false,
        checkedAt,
        reason: errorReason(error, 'Quota probe failed.', opts, exec?.extraDirs, probeCtx),
      };
    } finally {
      if (exec) {
        const activeExec = exec;
        if (!timedOut || !probeFlight) {
          activeExec.cleanup();
        } else {
          void probeFlight.then(
            () => activeExec.cleanup(),
            () => activeExec.cleanup(),
          );
          const fallback = setTimeout(() => activeExec.cleanup(), 500);
          fallback.unref?.();
        }
      }
    }
  });
}

export function discoverExogentAdapters(opts?: ExogentDiscoveryOptions): ExogentAdapterDiscovery[] {
  if (isExogentProbeDisabled(opts?.env)) return [];
  const capturedCtx = buildRedactionContext(opts);
  const nowMs = opts?.now?.() ?? Date.now();
  const entries = resolveKinds(opts?.adapterKinds).map(kind =>
    probeSingleAdapterRaw(kind, opts, nowMs, capturedCtx),
  );
  return sanitizeOutput(entries, opts, capturedCtx);
}

export async function discoverExogentModels(
  opts?: ExogentDiscoveryOptions,
): Promise<ExogentModelDiscovery[]> {
  if (isExogentProbeDisabled(opts?.env)) return [];
  const capturedCtx = buildRedactionContext(opts);
  const nowMs = opts?.now?.() ?? Date.now();
  const kinds = resolveKinds(opts?.adapterKinds);
  const entries = await Promise.all(
    kinds.map(kind => discoverSingleModelsRaw(kind, opts, nowMs, capturedCtx)),
  );
  return sanitizeOutput(entries, opts, capturedCtx);
}

export async function probeExogentQuotas(
  opts?: ExogentDiscoveryOptions,
): Promise<ExogentQuotaDiscovery[]> {
  if (isExogentProbeDisabled(opts?.env)) return [];
  const capturedCtx = buildRedactionContext(opts);
  const nowMs = opts?.now?.() ?? Date.now();
  const kinds = resolveKinds(opts?.adapterKinds);
  const entries = await Promise.all(
    kinds.map(kind => probeSingleQuotaRaw(kind, opts, nowMs, capturedCtx)),
  );
  return sanitizeOutput(entries, opts, capturedCtx);
}

export async function getExogentDiscovery(
  opts?: ExogentDiscoveryOptions,
): Promise<ExogentDiscoverySnapshot> {
  const capturedCtx = buildRedactionContext(opts);
  const nowMs = opts?.now?.() ?? Date.now();
  const includeQuota = Boolean(opts?.includeQuota);
  if (isExogentProbeDisabled(opts?.env)) {
    return sanitizeOutput(
      {
        enabled: false,
        adapters: [],
        models: [],
        ...(includeQuota ? { quotas: [] } : {}),
        checkedAt: new Date(nowMs).toISOString(),
      },
      opts,
      capturedCtx,
    );
  }

  const kinds = resolveKinds(opts?.adapterKinds);
  const batchKey = exogentDiscoveryScopeKey(opts);
  const adapters = kinds.map(kind => probeSingleAdapterRaw(kind, opts, nowMs, capturedCtx));
  const [models, quotas, checkedAt] = await Promise.all([
    Promise.all(kinds.map(kind => discoverSingleModelsRaw(kind, opts, nowMs, capturedCtx))),
    includeQuota
      ? Promise.all(kinds.map(kind => probeSingleQuotaRaw(kind, opts, nowMs, capturedCtx)))
      : Promise.resolve(undefined),
    snapshotMetaCache.run(batchKey, nowMs, opts?.refresh, async () => new Date(nowMs).toISOString()),
  ]);

  return sanitizeOutput(
    {
      enabled: true,
      adapters,
      models,
      ...(quotas ? { quotas } : {}),
      checkedAt,
    },
    opts,
    capturedCtx,
  );
}
