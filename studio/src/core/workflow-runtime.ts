import { isPrototypeKey, dependencyPattern, multilineControl, singleLineControl } from './patterns.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { redactSecrets } from './codex-home.js';
import { hashBuffer } from './hash.js';
import { runOffline, runOfflineProbe } from './offline.js';
import { CatalogError, relativeFile } from './packs.js';
import { safeText } from './profiles.js';
import { canonicalPath, checkedDirectory } from './safe-files.js';
import { ToolId, ToolStore, overlap } from './tools.js';
import { sandboxes } from './catalog-schema.js';
import { readinessMessages, sandboxModes } from './tool-contract.js';
import type { FailedCheck, MissingTool, ReadinessCode, RuntimeStatus, SandboxMode } from './tool-contract.js';

// Paths inside an instruction (including flag values) must be portable too.
export function portableText(value: string) {
  const text = value.normalize('NFKC').replaceAll('\\/', '/');
  return safeText(text) && redactSecrets(text) === text &&
    !multilineControl.test(text) && !/file:\/\/|:(?:\/[^\s/]|~[\\/])/i.test(text) &&
    !/(?:^|[\s"'\x60=,;(<\x5b])(?:\/\S|~[\\/]|[A-Za-z]:[\\/]|\\\\|\$HOME|\$\{HOME\}|%USERPROFILE%)/i.test(text);
}

// Loader hooks, proxy settings and interpreter startup files can redirect even an otherwise trusted offline tool.
const reservedEnvironment = [
  /^(?:PATH|HOME|SHELL|BASH_ENV|ENV|IFS|CDPATH|FPATH|ZDOTDIR|TMP|TMPDIR|TEMP|USER|LOGNAME|PWD|OLDPWD)$/i,
  /^(?:RUSTC_WRAPPER|RUSTC_WORKSPACE_WRAPPER|RUSTUP_HOME|CARGO_HOME|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB)$/i,
  /^(?:JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH|GCONV_PATH|BASHOPTS|SHELLOPTS|KSH_ENV)$/i,
  /^(?:ALL_PROXY|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|LANG|LC_ALL|CI|NO_COLOR|NODE_OPTIONS|NPM_CONFIG_OFFLINE)$/i,
  /^(?:CODEX|OPENAI|DAYTWOBENCH|FORGE|ISSUE|DYLD|LD|GIT|NODE|BASH|ZSH|XDG|NPM_CONFIG|SSH|AWS|BUNDLE|GEM|PYTHON|GITLAB|GITHUB)_/i,
  /^PYTHON(?:PATH|HOME|STARTUP|INSPECT|BREAKPOINT|USERBASE)/i,
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTHORIZATION|API_?KEY|PRIVATE_KEY)(?:_|$)/i,
];
const variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,95}$/)
  .refine(key => !reservedEnvironment.some(name => name.test(key)) && !isPrototypeKey(key));
const literal = z.string().max(2048).refine(v => portableText(v) && !singleLineControl.test(v) && !/^[/\\]/.test(v.trimStart()));
export const StaticToolEnv = z.record(variable, literal).refine(env => Object.keys(env).length <= 48);
const needs = z.array(z.string().max(512).refine(v => relativeFile(v) && portableText(v))).max(128);
const tool = z.object({
  id: ToolId,
  kind: z.enum(['bin-dir', 'data-dir']),
  prependPath: z.boolean().optional(),
  envVar: variable.optional(),
  requiredFiles: needs.optional(),
  requiredPaths: needs.optional(),
  description: z.string().trim().min(1).max(512).refine(portableText).optional(),
}).strict().refine(t => t.kind === 'bin-dir' || t.prependPath === undefined);
const probe = z.object({
  id: ToolId, tool: ToolId,
  command: z.string().regex(dependencyPattern).refine(v => relativeFile(v) && portableText(v)),
  args: z.array(literal.refine(v => !/(?:^|[\\/=:])\.\.(?:[\\/]|$)/.test(v))).max(64).default([]),
  timeoutMs: z.number().int().min(1).max(10000).default(3000),
}).strict();

const provision = probe.omit({ id: true }).extend({
  command: probe.shape.command.optional(),
  timeoutMs: z.number().int().min(1).max(60_000).default(10_000),
}).strict();

export const WorkflowRuntimeSchema = z.object({
  env: StaticToolEnv.optional(),
  tools: z.array(tool).max(16).optional(),
  sandboxes: sandboxes.optional(),
  readinessChecks: z.array(probe).max(8).optional(),
  provisionCommands: z.array(provision).min(1).max(8).optional(),
}).strict().superRefine((runtime, ctx) => {
  const { tools = [], readinessChecks = [], sandboxes = sandboxModes } = runtime;
  const unique = (items: readonly string[]) => new Set(items).size === items.length;
  const variables = [...Object.keys(runtime.env ?? {}), ...tools.flatMap(t => t.envVar ? [t.envVar] : [])];
  if (!unique(tools.map(t => t.id)) || !unique(readinessChecks.map(c => c.id)) || !unique(sandboxes) ||
      !unique(variables.map(v => v.toUpperCase())) ||
      [...readinessChecks, ...runtime.provisionCommands ?? []].some(c => !tools.some(t => t.id === c.tool && t.kind === 'bin-dir'))) {
    ctx.addIssue({ code: 'custom', message: 'Use unique names and reference a declared binary directory for each check.' });
  }
});
type WorkflowRuntime = z.infer<typeof WorkflowRuntimeSchema>;
export interface ToolBoundary {
  /** Host-only. Pass to the runner, never to an API or saved state. */
  readOnlyDirs: string[];
  staticEnv: Record<string, string>;
}
export function readiness(code: ReadinessCode | null = null, supportedSandboxes: SandboxMode[] = [...sandboxModes],
  missingTools: MissingTool[] = [], failedChecks: FailedCheck[] = []): RuntimeStatus {
  return { ready: !code, supportedSandboxes, missingTools, failedChecks, reasonCode: code, reason: code ? readinessMessages[code] : null };
}

function checkPath(dir: string, file: string, directoryAllowed: boolean) {
  try {
    const full = path.join(dir, file);
    if (!relativeFile(file) || checkedDirectory(path.dirname(full)) !== path.dirname(full)) return;
    const stat = fs.lstatSync(full);
    if ((!(stat.isFile() && stat.nlink === 1) && !(directoryAllowed && stat.isDirectory())) || fs.realpathSync(full) !== full) return;
    fs.accessSync(full, fs.constants.R_OK);
    return [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs];
  } catch { return; } // A required tool path must be readable and stable.
}

type Job = { id: string; file: string; args: string[]; timeoutMs: number };
type Prepared = {
  status: RuntimeStatus; env: Record<string, string>; binDirs: string[]; read: string[];
  jobs: Job[]; commands: Job[]; runtimeKey: string; signature: string;
};

function resolve(root: string, runtime: WorkflowRuntime, mode: SandboxMode): Prepared {
  const services = runtime.tools ?? [];
  const enabled = runtime.sandboxes ?? sandboxModes;
  const supported = enabled.filter(s => s !== 'docker' || !services.length);
  const env = { ...runtime.env };
  const toolDirs = new Map<string, string>();
  const read: string[] = [], binDirs: string[] = [];
  const jobs: Job[] = [], commands: Job[] = [], missing: MissingTool[] = [], failed: FailedCheck[] = [];
  const stamps: unknown[] = [];
  const runtimeKey = hashBuffer(JSON.stringify([canonicalPath(root), mode, runtime]));
  const result = (code: ReadinessCode | null): Prepared => ({
    status: readiness(code, supported, missing, failed), env, read, binDirs, jobs, commands,
    runtimeKey, signature: hashBuffer(JSON.stringify([runtimeKey, read, stamps])),
  });
  if (!enabled.includes(mode)) return result('sandbox_unsupported');
  if (mode === 'docker' && services.length) return result('docker_tools');
  const store = new ToolStore(root);
  for (const declaration of services) {
    const { id, description } = declaration;
    const miss = (reason: MissingTool['reason']) => missing.push({ id, description, reason });
    let binding;
    try { binding = store.resolve(id); } catch { miss('unsafe_directory'); continue; }
    const dir = binding.directory;
    if (!dir) { miss(binding.bound ? 'unsafe_directory' : 'unbound'); continue; }
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) { miss('unsafe_directory'); continue; }
    stamps.push([stat.dev, stat.ino, stat.ctimeMs]);
    const files = (declaration.requiredFiles ?? []).map(file => checkPath(dir, file, false));
    const paths = (declaration.requiredPaths ?? []).map(file => checkPath(dir, file, true));
    if (files.some(item => !item)) { miss('required_file'); continue; }
    if (paths.some(item => !item)) { miss('required_path'); continue; }
    stamps.push(files, paths);
    toolDirs.set(id, dir);
    read.push(dir);
    if (declaration.prependPath) binDirs.push(dir);
    if (declaration.envVar) env[declaration.envVar] = dir;
  }
  if (missing.length) return result('missing_tools');
  const checks = (runtime.readinessChecks ?? []).map(check => ({ ...check, execute: false }));
  const setup = (runtime.provisionCommands ?? []).map((c, i) => ({
    ...c, command: c.command ?? c.tool, id: 'provision-' + (i + 1), execute: true,
  }));
  for (const check of [...checks, ...setup]) {
    const dir = toolDirs.get(check.tool)!;
    const file = path.join(dir, check.command);
    const fingerprint = checkPath(dir, check.command, false);
    if (!fingerprint) { failed.push({ id: check.id, reason: 'command_missing' }); continue; }
    try { fs.accessSync(file, fs.constants.X_OK); }
    catch { failed.push({ id: check.id, reason: 'not_executable' }); continue; }
    stamps.push(fingerprint);
    (check.execute ? commands : jobs).push({ id: check.id, file, args: check.args, timeoutMs: check.timeoutMs });
  }
  return result(failed.length ? 'failed_checks' : null);
}

// Only the async path runs probes. A synchronous launch with no matching
// evidence fails closed. Neither the evidence nor the binding paths are saved.
// A launch can check arbitrarily many workflows before the synchronous pass.
// Replace stale tool evidence for this runtime only, never another workflow's.
const results = new Map<string, { signature: string; failures: FailedCheck[] }>();
const active = new Map<string, Promise<FailedCheck[]>>();
export async function inspectRuntime(root: string, runtime: WorkflowRuntime, mode: SandboxMode, force = false, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const prepared = resolve(root, runtime, mode);
  const { runtimeKey, signature, jobs, env, binDirs, read, status } = prepared;
  if (!status.ready || !jobs.length || (!force && results.get(runtimeKey)?.signature === signature)) return;
  // Only probes without a caller-owned cancellation lifetime can be shared.
  const running = !signal && active.get(signature);
  if (running) { await running; return; }
  const work = async () => {
    const failures: FailedCheck[] = [];
    for (const { id, ...job } of jobs) {
      signal?.throwIfAborted();
      const reason = await runOfflineProbe({ ...job, env, binDirs, read, abortSignal: signal });
      signal?.throwIfAborted();
      if (reason) failures.push({ id, reason });
    }
    return failures;
  };
  const pending = work();
  if (!signal) active.set(signature, pending);
  try {
    const failed = await pending;
    signal?.throwIfAborted();
    // A slow probe for a replaced tool must not overwrite a newer result.
    if (resolve(root, runtime, mode).signature === signature) results.set(runtimeKey, { signature, failures: failed });
  } finally { if (!signal) active.delete(signature); }
}

function checked(data: Prepared) {
  const { jobs, signature, status } = data;
  if (!status.ready || !jobs.length) return status;
  const result = results.get(data.runtimeKey);
  if (result?.signature !== signature) return readiness('unchecked', status.supportedSandboxes, [], jobs.map(j => ({ id: j.id, reason: 'not_checked' })));
  const { failures } = result;
  // Never expose the mutable cache that authorizes a later launch.
  if (!failures.length) return status;
  return readiness('failed_checks', status.supportedSandboxes, [], failures.map(f => ({ ...f })));
}
export function runtimeReadiness(root: string, runtime: WorkflowRuntime | undefined, mode: SandboxMode): RuntimeStatus {
  return runtime ? checked(resolve(root, runtime, mode)) : readiness();
}

function boundRuntime(root: string, runtime: WorkflowRuntime, mode: SandboxMode, repoDir: string, armDir: string) {
  const data = resolve(root, runtime, mode);
  const status = checked(data);
  if (!status.ready) throw new CatalogError(status.reason!);
  if (data.read.some(dir => [repoDir, armDir].some(write => write && overlap(dir, canonicalPath(write))))) {
    throw new CatalogError('A tool directory overlaps a writable workspace.');
  }
  return data;
}

export function workflowEnvironment(root: string, runtime: WorkflowRuntime | undefined, mode: SandboxMode,
  repoDir: string, armDir: string) {
  if (!runtime) return { env: {}, addDirs: [] };
  const data = boundRuntime(root, runtime, mode, repoDir, armDir);
  const env: NodeJS.ProcessEnv = { ...data.env };
  if (data.binDirs.length) {
    env.PATH = [...data.binDirs, ...(process.env.PATH ?? '').split(path.delimiter).filter(p => path.isAbsolute(p))].join(path.delimiter);
  }
  const toolBoundary: ToolBoundary = { readOnlyDirs: data.read, staticEnv: { ...runtime.env } };
  return { env, addDirs: [], toolBoundary };
}

// Resolve the pinned executable again at installation. Readiness never runs setup.
// The offline sandbox owns the environment and a private scratch directory.
// env receives individual argv entries, never a shell program or a command line.
export async function provisionRuntime(ctx: import('../adapters/base.js').ArmContext, runtime?: WorkflowRuntime) {
  if (!runtime?.provisionCommands?.length) return;
  const { studioRoot, repoDir, armDir, isolationMode = 'seatbelt' } = ctx;
  if (!repoDir || !armDir) throw new CatalogError('Missing provisioning workspace.');
  const data = boundRuntime(studioRoot, runtime, isolationMode, repoDir, armDir);
  const parent = checkedDirectory(armDir, true)!;
  const home = fs.mkdtempSync(path.join(parent, '.d2b-provision-'));
  try {
    const env: Record<string, string> = { ...data.env, HOME: home,
      PATH: [...data.binDirs, path.dirname(fs.realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin'].join(path.delimiter),
      XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'),
      XDG_CACHE_HOME: path.join(home, 'cache'), XDG_STATE_HOME: path.join(home, 'state'),
      npm_config_cache: path.join(home, 'npm') };
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'npm_config_cache']) {
      fs.mkdirSync(env[key], { mode: 0o700 });
    }
    for (const job of data.commands) {
      ctx.abortSignal?.throwIfAborted();
      const before = resolve(studioRoot, runtime, isolationMode);
      if (!before.status.ready || before.signature !== data.signature) throw new CatalogError('The tool binding changed during provisioning.');
      const result = await runOffline({ cmd: '/usr/bin/env', cwd: repoDir, read: data.read, write: [repoDir, home],
        args: ['-u', 'CODEX_HOME', ...Object.entries(env).map(([key, value]) => key + '=' + value), job.file, ...job.args],
        timeoutMs: job.timeoutMs, abortSignal: ctx.abortSignal, captureLimit: 1024 });
      ctx.abortSignal?.throwIfAborted();
      if (result.exitCode !== 0 || result.timedOut || result.cancelled) {
        throw new CatalogError('Offline workflow setup ' + job.id + (result.timedOut ? ' timed out.' : ' failed.'));
      }
    }
  } finally { fs.rmSync(home, { force: true, recursive: true }); }
}
