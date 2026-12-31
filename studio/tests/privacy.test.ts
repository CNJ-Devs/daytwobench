import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createIsolatedCodexHome, extractActiveProviderBlock, openPrivateOutput, redactSecrets, redactValue, registerProviderSecrets, sealIsolatedCodexHome,
} from '../src/core/codex-home.js';
import { runCodexTurn } from '../src/core/codex-runner.js';
import type { TurnOptions } from '../src/core/harness.js';
import { spawnManaged, type ManagedRunOptions } from '../src/core/process.js';

vi.mock('../src/core/process.js', async original => ({
  ...await original<typeof import('../src/core/process.js')>(), spawnManaged: vi.fn(),
}));
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), spawnSync: vi.fn(() => ({ status: 0 })),
}));

let root: string;
let source: string;
let home: string;
const spawn = vi.mocked(spawnManaged);
const success = {
  exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: false, elapsedMs: 17,
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-privacy-'));
  source = path.join(root, '.codex');
  home = path.join(root, 'isolated');
  fs.mkdirSync(source);
  vi.stubEnv('HOME', root);
  vi.stubEnv('CODEX_HOME', source);
  spawn.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function createHome(model = 'fixture-model') {
  return createIsolatedCodexHome({ targetDir: home, sourceCodexHome: source, model, reasoningEffort: 'persistent' });
}

function config(bearer: string, profile: string) {
  return [
    'model_provider = "active-local" # active',
    '[mcp_servers.personal]',
    'command = "private-tool"',
    '[model_providers.active-local]',
    'name = "Fixture #1"',
    'experimental_bearer_token = ' + JSON.stringify(bearer),
    'http_headers = { "X-Example-Access-Token" = ' + JSON.stringify(profile) + ' }',
    '[model_providers.inactive]',
    'experimental_bearer_token = "unselected-value"',
    '[plugins.personal]',
    'enabled = true',
  ].join('\n');
}

function mode(file: string) {
  return fs.statSync(file).mode & 0o777;
}

function turn(): TurnOptions {
  return {
    codexHome: home, cwd: root, model: 'fixture-model', reasoningEffort: 'high',
    sandbox: 'workspace-write', timeoutSec: 1, prompt: 'fixture prompt',
    rawJsonlPath: path.join(root, 'output', 'trace.jsonl'),
    lastMessagePath: path.join(root, 'output', 'last.md'),
  };
}

describe('provider credentials', () => {
  it('loads only the active source provider lazily and remembers escaped values', () => {
    const bearer = 'opaque#"fake\\path$1+/=';
    const profile = 'private fixture "example" #\\end';
    expect(redactSecrets('')).toBe('');
    const file = path.join(source, 'config.toml');
    fs.writeFileSync(file, config(bearer, profile));
    expect(redactSecrets('prefix ' + bearer + ' suffix')).toBe('prefix [REDACTED] suffix');
    fs.unlinkSync(file);
    expect(redactSecrets(profile)).toBe('[REDACTED]');
    expect(redactSecrets('trace ' + JSON.stringify(profile))).toBe('trace "[REDACTED]"');
    expect(redactSecrets('unselected-value')).toBe('unselected-value');
  });

  it('supports quoted providers, literal strings, Unicode escapes and nested header tables', () => {
    registerProviderSecrets(String.raw`model_provider = 'custom'
[model_providers."custom"]
experimental_bearer_token = "bear\u0023opaque"
[model_providers.custom.http_headers]
'x-example-access-token' = 'literal\path"fixture'
Authorization = "Bearer standalone-fake"
[model_providers.other]
experimental_bearer_token = "inactive-fake"`);
    expect(redactSecrets('bear#opaque standalone-fake literal\\path"fixture inactive-fake'))
      .toBe('[REDACTED] [REDACTED] [REDACTED] inactive-fake');
  });

  it('reads custom authentication headers from the active table without masking usage or ordinary IDs', () => {
    registerProviderSecrets([
      'model_provider = "example"',
      '[model_providers.example]',
      'http_headers = { X-Example-Key = "opaque-fixture", X-Example-Session = "second-fixture" }',
      '[model_providers.unused.http_headers]',
      'X-Example-Key = "not-selected"',
    ].join('\n'));
    expect(redactSecrets('opaque-fixture second-fixture not-selected')).toBe('[REDACTED] [REDACTED] not-selected');
    const usage = { id: 'task-09', totalTokens: 83, input_tokens: 57, 'X-Request-Id': 'abc' };
    expect(redactValue(usage)).toEqual(usage);
    expect(redactSecrets('X-Example-Api-Key: confidential')).toBe('X-Example-Api-Key: [REDACTED]');
  });

  it.each(['sk-fixture', 'ghp_example', 'github_pat_example', 'xoxb-example',
    '-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----',
    '-----BEGIN EC PRIVATE KEY-----\ntruncated'])('masks standard credential form %# without local configuration', value => {
    expect(redactSecrets('before ' + value)).toBe('before [REDACTED]');
  });

  it('masks the complete credential when one value is a prefix of another', () => {
    const prefix = 'fixture-overlap';
    const extended = prefix + '-private"tail\\end';
    registerProviderSecrets(config(prefix, extended));
    const nested = JSON.stringify(JSON.stringify(extended));
    expect(redactSecrets('trace ' + extended)).toBe('trace [REDACTED]');
    expect(redactSecrets('trace ' + nested)).not.toMatch(/fixture-overlap|private|tail/);
  });

  it('redacts nested JSON, schema text, and sensitive keys without altering unrelated data', () => {
    const original = {
      notes: [{ message: 'Authorization: Bearer secret+/=' }, 'value "quoted" \\ ok'],
      headers: { 'X-Example-Access-Token': 'unusual "token" with spaces' },
      result: JSON.stringify({ answer: 'experimental_bearer_token = "fake\\"value"', ok: true }),
      nested: [null, 81, false, { api_key: 12345, authorization: ['opaque'] }],
    };
    const safe = redactValue(original);
    expect(safe.headers['X-Example-Access-Token']).toBe('[REDACTED]');
    expect(safe.notes[0]).toEqual({ message: 'Authorization: [REDACTED]' });
    expect(safe.notes[1]).toEqual(original.notes[1]);
    expect(JSON.parse(safe.result)).toEqual({ answer: 'experimental_bearer_token = [REDACTED]', ok: true });
    expect(safe.nested).toEqual([null, 81, false, { api_key: '[REDACTED]', authorization: '[REDACTED]' }]);
    expect(original.nested[3]).toEqual({ api_key: 12345, authorization: ['opaque'] });
    expect(JSON.parse(redactSecrets(JSON.stringify(original)))).toEqual(safe);
  });

  it.each([
    String.raw`config: experimental_bearer_token = "fake\"quoted-tail"`,
    String.raw`trace: \"x-example-access-token\": \"fake\\\"quoted-tail\"`,
    "http_headers = { 'x-example-access-token' = 'fake quoted-tail' }",
    'x-example-access-token: fake quoted-tail',
    'Authorization: Basic fakequoted-tail==',
    'Authorization: Bearer fakequoted-tail+/=',
    'Bearer fakequoted-tail+/=',
    'Cookie: example=fakequoted-tail', 'Set-Cookie: example=fakequoted-tail', 'X-Auth: fakequoted-tail',
  ])('masks arbitrary credential text in fixture %#', (input) => {
    expect(redactSecrets(input)).not.toMatch(/fake|quoted-tail/);
  });
});

describe('private Codex homes', () => {
  it('removes only isolated authentication material and can reinitialize without losing sessions', () => {
    const auth = path.join(source, 'auth.json');
    const raw = config('private-test-bearer', 'private-test-profile');
    fs.writeFileSync(auth, 'test fixture');
    fs.writeFileSync(path.join(source, 'config.toml'), raw);
    home = path.join(root, 'run', '.codex-home');
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(createHome().authLinked).toBe(true);
      const evidence = path.join(home, 'sessions', 'fixture.jsonl');
      if (!attempt) fs.writeFileSync(evidence, 'evidence');
      sealIsolatedCodexHome(home);
      sealIsolatedCodexHome(home);
      expect(fs.lstatSync(path.join(home, 'auth.json'), { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.readFileSync(path.join(home, 'config.toml'), 'utf8')).not.toMatch(/provider|private-test/);
      expect(fs.readFileSync(evidence, 'utf8')).toBe('evidence');
      expect(fs.readFileSync(auth, 'utf8')).toBe('test fixture');
      expect(fs.readFileSync(path.join(source, 'config.toml'), 'utf8')).toBe(raw);
    }
  });

  it('seals provider configuration if linking isolated authentication fails', () => {
    home = path.join(root, 'run', '.codex-home');
    fs.writeFileSync(path.join(source, 'auth.json'), 'synthetic auth');
    fs.writeFileSync(path.join(source, 'config.toml'), config('private-test-bearer', 'private-test-profile'));
    const link = vi.spyOn(fs, 'symlinkSync').mockImplementationOnce(() => { throw new Error('link failed'); });
    try { expect(createHome).toThrow('link failed'); } finally { link.mockRestore(); }
    expect(fs.readFileSync(path.join(home, 'config.toml'), 'utf8')).not.toMatch(/provider|private-test/);
    expect(fs.existsSync(path.join(home, 'auth.json'))).toBe(false);
    expect(fs.readFileSync(path.join(source, 'auth.json'), 'utf8')).toBe('synthetic auth');
  });

  it('resolves the host executable before applying an arm PATH', async () => {
    const host = path.join(root, 'tools');
    const arm = path.join(root, 'arm');
    for (const dir of [host, arm]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'codex'), 'fixture', { mode: 0o700 });
    }
    vi.stubEnv('PATH', host);
    vi.stubEnv('UNRELATED_SERVICE_KEY', 'never-inherit');
    vi.stubEnv('CODEX_THREAD_ID', 'personal-thread');
    createHome();
    spawn.mockResolvedValue(success);
    await runCodexTurn({ ...turn(), env: { PATH: arm } });
    expect(spawn.mock.calls[0][0].cmd).toBe(path.join(host, 'codex'));
    expect(spawn.mock.calls[0][0].env?.PATH).toBe(arm);
    expect(spawn.mock.calls[0][0].env?.HOME).toBe(path.join(home, 'shell-home'));
    expect(spawn.mock.calls[0][0].env).not.toHaveProperty('UNRELATED_SERVICE_KEY');
    expect(spawn.mock.calls[0][0].env).not.toHaveProperty('CODEX_THREAD_ID');
  });

  it('preserves the active provider and auth link, restores permissions and leaves local skills alone', () => {
    fs.writeFileSync(path.join(source, 'config.toml'), config('opaque-fake', 'profile-fake'));
    const auth = path.join(source, 'auth.json');
    fs.writeFileSync(auth, 'fake auth', { mode: 0o640 });
    const sessions = path.join(home, 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    const file = path.join(home, 'config.toml');
    fs.writeFileSync(file, 'obsolete', { mode: 0o644 });
    const skill = path.join(home, 'skills', 'fixture');
    fs.mkdirSync(skill, { recursive: true });
    expect(createHome().authLinked).toBe(true);
    expect(createHome().authLinked).toBe(false);
    expect(fs.readlinkSync(path.join(home, 'auth.json'))).toBe(auth);
    expect([mode(home), mode(sessions), mode(file)]).toEqual([0o700, 0o700, 0o600]);
    expect(fs.existsSync(skill)).toBe(true);
    expect(fs.readFileSync(auth, 'utf8')).toBe('fake auth');
    const isolated = fs.readFileSync(file, 'utf8');
    expect(isolated.includes('name = "Fixture #1"')).toBe(true);
    expect(isolated.includes('profile-fake')).toBe(true);
    expect(/private-tool|plugins|unselected-value/.test(isolated)).toBe(false);
  });

  it('ignores nested selectors and table-shaped strings and rejects config injection', () => {
    const decoy = `description = """
model_provider = "decoy"
[model_providers.decoy]
"""
[profiles.test]
model_provider = "decoy"
[model_providers.decoy]
name = "never"`;
    expect(extractActiveProviderBlock(decoy).providerBlock).toBe('');
    expect(() => createHome('model"\n[hooks]\ncommand = "fake')).toThrow();
    expect(() => createHome('model\rnotify = []')).toThrow();
    expect(() => createIsolatedCodexHome({
      targetDir: source, sourceCodexHome: source, model: 'fixture', reasoningEffort: 'low',
    })).toThrow();
    expect(fs.readdirSync(source)).toEqual([]);
  });

  it.each(['home', 'parent', 'sessions', 'config.toml', 'auth.json', 'hardlink'])('refuses a linked %s', (entry) => {
    const victim = path.join(root, 'victim');
    fs.mkdirSync(victim);
    const file = path.join(victim, 'keep');
    fs.writeFileSync(file, 'untouched');
    const originalMode = mode(file);
    if (entry === 'home' || entry === 'parent') {
      fs.symlinkSync(victim, home);
      if (entry === 'parent') home = path.join(home, 'subdir');
    } else {
      fs.mkdirSync(home);
      if (entry === 'hardlink') fs.linkSync(file, path.join(home, 'config.toml'));
      else fs.symlinkSync(entry === 'sessions' ? victim : file, path.join(home, entry));
    }
    expect(() => createHome()).toThrow();
    expect(fs.readdirSync(victim)).toEqual(['keep']);
    expect(fs.readFileSync(file, 'utf8')).toBe('untouched');
    expect(mode(file)).toBe(originalMode);
  });
});

describe('Codex JSONL output', () => {
  it('registers a resumed config and sanitizes every sink before writing, including schema output', async () => {
    const secret = 'saved#"credential\\unique';
    const profile = 'saved-profile-fixture';
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'config.toml'), config(secret, profile));
    const events: Record<string, unknown>[] = [];
    const opts = turn();
    const schema = path.join(root, 'answer.schema.json');
    const answer = JSON.stringify({ answer: 'a "quoted" ' + secret, count: 2, nested: [{ authorization: profile }] });
    spawn.mockImplementation(async ({ onStdoutLine, onStderrLine, args, env, stdin }) => {
      expect(args.slice(0, 3)).toEqual(['exec', 'resume', 'thread-fixture']);
      expect(args).not.toContain('--dangerously-bypass-hook-trust');
      expect(args).toContain('features.hooks=false');
      expect(args).toContain('features.skip_host_skill_discovery=true');
      const disableIdx = args.indexOf('--disable');
      expect(disableIdx).toBeGreaterThanOrEqual(0);
      expect(args.slice(disableIdx, disableIdx + 2)).toEqual(['--disable', 'defer_async_user_messaging']);
      expect(args).not.toContain('features.defer_async_user_messaging=false');
      expect(args).toContain(schema);
      expect(args).not.toContain('-o');
      expect(args).not.toContain('-C');
      expect(args).not.toContain('-s');
      expect(env?.CODEX_HOME === home && env.TEST_RUN_DIR === 'test-directory' && env.FORGE_DIR === 'forge').toBe(true);
      expect(stdin === opts.prompt).toBe(true);
      onStdoutLine?.('not-json ' + secret);
      onStdoutLine?.('{"broken": "' + profile);
      const send = (ev: unknown) => onStdoutLine?.(JSON.stringify(ev));
      send({ type: 'thread.started', thread_id: 'thread-fixture' });
      send({ type: 'item.completed', item: { type: 'command_execution', command: 'echo ' + profile, exit_code: 0 } });
      send({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: secret }] } });
      send({ type: 'item.completed', item: { type: 'error', severity: 'warning', message: secret } });
      send({ type: 'turn.failed', error: { message: profile } });
      send({ type: 'turn.started' });
      send({ type: 'item.completed', item: { type: 'agent_message', text: answer } });
      send({ type: 'turn.completed', usage: { input_tokens: 30, cached_input_tokens: 21, output_tokens: 5 } });
      onStderrLine?.('warning ' + secret);
      return success;
    });
    const result = await runCodexTurn({
      ...opts, resumeThreadId: 'thread-fixture', outputSchemaPath: schema, onEvent: (ev) => events.push(ev),
      env: { CODEX_HOME: 'override', TEST_RUN_DIR: 'test-directory', FORGE_DIR: 'forge' },
    });
    expect(result.threadId).toBe('thread-fixture');
    expect(result.usage.totalTokens).toBe(35);
    expect(result.usage.uncachedInputTokens).toBe(9);
    expect(result.errors).toEqual(['[REDACTED]']);
    expect(result.warnings).toEqual(['[REDACTED]']);
    expect(events.at(-1)).toEqual({ type: 'stderr', message: 'warning [REDACTED]' });
    const log = fs.readFileSync(opts.rawJsonlPath!, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(log).toEqual(events.slice(0, -1));
    expect(JSON.stringify([events, result, log])).not.toMatch(/credential|saved-profile-fixture|broken/);
    expect(fs.readFileSync(opts.lastMessagePath!, 'utf8')).toBe(result.finalMessage);
    expect(JSON.parse(result.finalMessage)).toEqual({ answer: 'a "quoted" [REDACTED]', count: 2, nested: [{ authorization: '[REDACTED]' }] });
    expect([mode(opts.rawJsonlPath!), mode(opts.lastMessagePath!)]).toEqual([0o600, 0o600]);
  });

  it('rejects a changed thread on resume before accepting its messages', async () => {
    const opts = turn();
    const onEvent = vi.fn();
    spawn.mockImplementation(async ({ onStdoutLine }) => {
      onStdoutLine?.(JSON.stringify({ type: 'thread.started', thread_id: 'different' }));
      onStdoutLine?.(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'wrong thread' } }));
      return success;
    });
    await expect(runCodexTurn({ ...opts, resumeThreadId: 'expected', onEvent })).rejects.toThrow();
    expect(onEvent).not.toHaveBeenCalled();
    expect(fs.readFileSync(opts.rawJsonlPath!, 'utf8')).toBe('');
    expect(fs.readFileSync(opts.lastMessagePath!, 'utf8')).toBe('');
  });

  it.each(['.codex', '.claude', '.opencode'])('keeps %s outside the evidence and isolated-home trees', async name => {
    const personal = path.join(root, name);
    const evidence = path.join(personal, 'trace.jsonl');
    const target = path.join(personal, 'run-home');
    spawn.mockResolvedValue(success);
    await expect(runCodexTurn({ ...turn(), rawJsonlPath: evidence })).rejects.toThrow();
    expect(() => createIsolatedCodexHome({ targetDir: target, model: 'test', reasoningEffort: 'medium' })).toThrow();
    expect(spawn).not.toHaveBeenCalled();
    expect(fs.existsSync(evidence)).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('rejects a shared transcript and last-message target before truncation', async () => {
    const opts = turn();
    const file = opts.rawJsonlPath!;
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{"type":"turn.started"}\n');
    spawn.mockResolvedValue(success);
    await expect(runCodexTurn({ ...opts, lastMessagePath: file })).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('{"type":"turn.started"}\n');
  });

  it('fails a malformed usage frame before it can corrupt the token budget', async () => {
    const opts = turn();
    const onEvent = vi.fn();
    spawn.mockImplementation(async ({ onStdoutLine }) => {
      onStdoutLine?.(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 'not a count' } }));
      return success;
    });
    await expect(runCodexTurn({ ...opts, onEvent })).rejects.toThrow('Could not process Codex output');
    expect(onEvent).not.toHaveBeenCalled();
    expect(fs.readFileSync(opts.lastMessagePath!, 'utf8')).toBe('');
  });

  it('retains exec flags and appends valid events without reusing a stale last message', async () => {
    const opts = turn();
    fs.mkdirSync(path.dirname(opts.lastMessagePath!));
    fs.writeFileSync(opts.lastMessagePath!, 'stale');
    fs.writeFileSync(opts.rawJsonlPath!, '{}\n');
    spawn.mockImplementation(async ({ args, onStdoutLine }) => {
      expect(args).toContain('exec');
      expect(args).toContain('-C');
      expect(args).toContain('--add-dir');
      expect(args).toContain('--skip-git-repo-check');
      expect(args).toContain('--ephemeral');
      const disableIdx = args.indexOf('--disable');
      expect(disableIdx).toBeGreaterThanOrEqual(0);
      expect(args.slice(disableIdx, disableIdx + 2)).toEqual(['--disable', 'defer_async_user_messaging']);
      expect(args).not.toContain('features.defer_async_user_messaging=false');
      expect(args).not.toContain('-o');
      onStdoutLine?.('{"type":"turn.completed"}');
      return success;
    });
    const result = await runCodexTurn({ ...opts, skipGitRepoCheck: true, ephemeral: true, addDirs: [root] });
    expect(result.finalMessage).toBe('');
    expect(fs.readFileSync(opts.lastMessagePath!, 'utf8')).toBe('');
    expect(fs.readFileSync(opts.rawJsonlPath!, 'utf8')).toBe('{}\n{"type":"turn.completed"}\n');
  });

  it.each(['rawJsonlPath', 'lastMessagePath'] as const)('refuses linked %s before spawning', async (key) => {
    const opts = turn();
    const file = path.join(root, 'other');
    fs.writeFileSync(file, 'untouched');
    fs.mkdirSync(path.dirname(opts[key]!));
    for (const link of [fs.symlinkSync, fs.linkSync]) {
      link(file, opts[key]!);
      await expect(runCodexTurn(opts)).rejects.toThrow();
      fs.unlinkSync(opts[key]!);
    }
    expect(spawn).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('untouched');
  });

  it.each([true, false])('never truncates a path replaced between inspection and opening (exists %s)', exists => {
    const file = path.join(fs.realpathSync(root), 'answer.txt');
    const replacement = path.join(root, 'replacement');
    if (exists) fs.writeFileSync(file, 'old');
    fs.writeFileSync(replacement, 'keep');
    const oldMode = mode(replacement);
    const open = fs.openSync;
    const swapped = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (target === file) fs.renameSync(replacement, file);
      return open(target, flags, mode);
    });
    expect(() => fs.closeSync(openPrivateOutput(file))).toThrow();
    swapped.mockRestore();
    expect(fs.readFileSync(file, 'utf8')).toBe('keep');
    expect(mode(file)).toBe(oldMode);
  });

  it('refuses output inside the source home and rechecks links on resume', async () => {
    const auth = path.join(source, 'auth.json');
    fs.writeFileSync(auth, 'placeholder');
    createHome();
    const opts = { ...turn(), resumeThreadId: 'existing-thread' };
    await expect(runCodexTurn({ ...opts, lastMessagePath: auth })).rejects.toThrow();
    const redirect = path.join(root, 'redirect');
    fs.symlinkSync(source, redirect);
    await expect(runCodexTurn({ ...opts, rawJsonlPath: path.join(redirect, 'auth.json') })).rejects.toThrow();
    fs.unlinkSync(path.join(home, 'config.toml'));
    fs.linkSync(auth, path.join(home, 'config.toml'));
    await expect(runCodexTurn(opts)).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
    expect(fs.readFileSync(auth, 'utf8')).toBe('placeholder');
  });

  it('redacts thrown process errors', async () => {
    registerProviderSecrets(config('error-value-fixture', 'profile-error-fixture'));
    spawn.mockRejectedValue(new Error('spawn failed: error-value-fixture'));
    await expect(runCodexTurn(turn())).rejects.toThrow('spawn failed: [REDACTED]');
  });
});

it('uses a disposable probe home and reports checks only with mocked Codex and git', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => { });
  const error = vi.spyOn(console, 'error').mockImplementation(() => { });
  let isolated = '';
  spawn.mockImplementation(async (opts: ManagedRunOptions) => {
    isolated = opts.env!.CODEX_HOME!;
    fs.writeFileSync(path.join(isolated, 'sessions', 'fixture.jsonl'), '');
    opts.onStderrLine?.('private-diagnostic');
    opts.onStdoutLine?.('{"type":"thread.started","thread_id":"private-thread"}');
    opts.onStdoutLine?.('{"type":"item.completed","item":{"type":"agent_message","text":"AMBER_472 COBALT_991 private-text"}}');
    opts.onStdoutLine?.('{"type":"turn.completed"}');
    return success;
  });
  await import('../scripts/probe-codex-isolation.js');
  expect(spawn).toHaveBeenCalledTimes(3);
  expect(fs.existsSync(path.dirname(isolated))).toBe(false);
  expect(error).not.toHaveBeenCalled();
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-|AMBER_|COBALT_|CODEX_HOME/);
  expect(log).toHaveBeenCalledWith('ALL_ISOLATION_PROBES_OK');
});

it('removes percent-encoded registered credentials from transcripts and public diagnostics', async () => {
  const { rememberSecret } = await import('../src/core/codex-home.js');
  const { publicOutput } = await import('../src/core/public-output.js');
  for (const prefix of ['', 'Bearer ', 'Basic ']) {
    const secret = 'fixture' + prefix.length + '/path+data==';
    rememberSecret(prefix + secret);
    for (const text of [secret, prefix + secret]) {
      const url = 'https://example.invalid/' + encodeURIComponent(text) + '/trace';
      expect(redactSecrets(url)).toBe('https://example.invalid/[REDACTED]/trace');
      expect(publicOutput({ url }, root).url).toBe('https://example.invalid/[REDACTED]/trace');
    }
  }
  rememberSecret('x/y');
  expect(redactSecrets('x%2Fy')).toBe('x%2Fy');
});

it('requires a Codex completion with no failed terminal event despite a zero exit', async () => {
  for (const terminal of [[], ['turn.failed'], ['turn.failed', 'turn.completed'], ['turn.completed', 'turn.started'], ['turn.completed']]) {
    spawn.mockImplementationOnce(async ({ onStdoutLine }) => {
      onStdoutLine!(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Checking' } }));
      for (const type of terminal) onStdoutLine!(JSON.stringify({ type }));
      return success;
    });
    expect.soft((await runCodexTurn(turn())).ok).toBe(terminal.join() === 'turn.completed');
  }
});
it('retains the terminal status after preliminary text in a failed turn', async () => {
  spawn.mockImplementationOnce(async ({ onStdoutLine }) => {
    onStdoutLine!(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Checking' } }));
    onStdoutLine!(JSON.stringify({ type: 'turn.failed' }));
    return { ...success, exitCode: 1, status: 429, retryAfterSec: 10 };
  });
  expect(await runCodexTurn(turn())).toMatchObject({ ok: false, status: 429, retryAfterSec: 10 });
});

it('returns native exec cancellation and the final receipt without retrying', async () => {
  const { retryTurn, withBackoffPolicy } = await import('../src/core/backoff.js');
  spawn.mockImplementation(async ({ onStdoutLine }) => {
    onStdoutLine!(JSON.stringify({ type: 'turn.cancelled', usage: { input_tokens: 30, output_tokens: 4 } }));
    return success;
  });
  const run = withBackoffPolicy({ wait: async () => {} }, () => retryTurn(runCodexTurn, turn()));
  await expect.soft(run).resolves.toMatchObject({ ok: false, cancelled: true, usage: { totalTokens: 34 } });
  expect(spawn).toHaveBeenCalledOnce();
});

it('selects inline environment headers only on the active provider and redacts their values', async () => {
  const { codexProcessEnv } = await import('../src/core/codex-home.js');
  vi.stubEnv('FIXTURE_HEADER', 'opaque-private-value');
  vi.stubEnv('OTHER_HEADER', 'other-private-value');
  vi.stubEnv('NODE_UNSAFE', 'must-not-pass');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.toml'), [
    'model_provider = "local"', '[model_providers.local]',
    'env_http_headers = { "X-Example-Access-Token" = "FIXTURE_HEADER", Blocked = "NODE_UNSAFE", Note = "a, Fake = \'OTHER_HEADER\', b" }',
    '[model_providers.other]', 'env_http_headers = { User = "OTHER_HEADER" }',
  ].join('\n'));
  const child = codexProcessEnv(home);
  expect.soft(child.FIXTURE_HEADER).toBe('opaque-private-value');
  expect(child.NODE_UNSAFE).toBeUndefined();
  expect(child.OTHER_HEADER).toBeUndefined();
  expect(redactSecrets('opaque-private-value')).toBe('[REDACTED]');
});

it('ignores late exec messages and duplicate receipts until a new turn starts', async () => {
  const message = (text: string) => ({ type: 'item.completed', item: { type: 'agent_message', text } });
  const end = { type: 'turn.completed', usage: { input_tokens: 30, output_tokens: 4 } };
  spawn.mockImplementationOnce(async ({ onStdoutLine }) => {
    for (const event of [message('First'), end, end, { type: 'turn.started' }, message('Final'), end, message('Late'), end])
      onStdoutLine!(JSON.stringify(event));
    return success;
  });
  const events: Record<string, unknown>[] = [];
  expect(await runCodexTurn({ ...turn(), onEvent: e => events.push(e) }))
    .toMatchObject({ ok: true, finalMessage: 'Final', usage: { totalTokens: 68 } });
  expect(events.filter(e => e.type === 'turn.completed')).toHaveLength(2);
  expect(JSON.stringify(events)).not.toContain('Late');
});

it('rejects malformed, inconsistent and cumulatively unsafe exec receipts', async () => {
  const { parseTurnUsage } = await import('../src/core/types.js');
  for (const usage of ['bad', null, { input_tokens: 4, cached_input_tokens: 5 }]) {
    expect.soft(() => parseTurnUsage(usage)).toThrow();
  }
  spawn.mockImplementationOnce(async ({ onStdoutLine }) => {
    for (const input_tokens of [Number.MAX_SAFE_INTEGER, 1]) {
      onStdoutLine!(JSON.stringify({ type: 'turn.started' }));
      onStdoutLine!(JSON.stringify({ type: 'turn.completed', usage: { input_tokens } }));
    }
    return success;
  });
  await expect(runCodexTurn(turn())).rejects.toThrow(/process Codex output/);
});

describe('public data round trips', () => {
  it.each(['protectedBaseline', 'protectedObserved'])('preserves only valid digests under %s', async name => {
    const { rememberSecret } = await import('../src/core/codex-home.js');
    const hashes = { token: 'a'.repeat(64), cookie: '100755:' + 'b'.repeat(64) };
    const key = 'synthetic-private-filename';
    rememberSecret(key);
    expect.soft(redactValue({ [name]: hashes })).toEqual({ [name]: hashes });
    expect(redactValue({ token: 1, [name]: { cookie: 'private', [key]: hashes.token } }))
      .toEqual({ token: '[REDACTED]', [name]: { cookie: '[REDACTED]', '[REDACTED]': hashes.token } });
  });

  it.each(['src/home/index.tsx:1', 'app/Users/a.ts'])('keeps relative citations intact in %s', async citation => {
    const { displayPath } = await import('../src/core/public-output.js');
    for (const separator of ['', ' ', ':', '=', '(', '[', '"', ';']) {
      const text = separator + '/Users/alice/repo /home/bob/repo ' + citation;
      expect.soft(displayPath(text, root)).toBe(separator + '~/repo ~/repo ' + citation);
    }
  });

  it.each(['threadId', 'repoDir', 'socketPath'])('preserves the model key %s without exposing private fields', async key => {
    const { publicOutput } = await import('../src/core/public-output.js');
    const modelPins = { [key]: 'c'.repeat(64) };
    const price = { inputPer1M: 1, cachedInputPer1M: 0, outputPer1M: 2 };
    const pricing = { [key]: { ...price, repoDir: '/private' } };
    expect(publicOutput({ modelPins, pricing, [key]: 'private', modelParams: { threadId: '/home/feed' } }, root))
      .toEqual({ modelPins, pricing: { [key]: price }, modelParams: { threadId: '~' } });
  });
});

it('public data round trips when a repository path contains the exact home or studio directory', async () => {
  const { displayPath } = await import('../src/core/public-output.js');
  const workspace = path.join(root, 'studio');
  for (const [absolute, display] of [[root, '~'], [workspace, '.']]) {
    const relative = 'src' + absolute + '/view.ts:1';
    expect.soft(displayPath(relative + ' (' + absolute + '/file)', workspace)).toBe(relative + ' (' + display + '/file)');
  }
});

it.each(['"team.dev"', "'team.dev'", '"team\\u002edev"'])('isolates the quoted provider %s and its nested tables', key => {
  const secret = 'quoted-provider-example';
  const lines = ['[model_providers.' + key + ']', 'base_url = "https://example.invalid"',
    '[model_providers."team.dev".http_headers]', 'Authorization = "Bearer ' + secret + '"',
    "[model_providers.'team.dev'.env_http_headers]", 'X = "SAMPLE_KEY"',
    '[model_providers.' + key + '.query_params]', 'mode = "test"'];
  const raw = ['model_provider = ' + key, ...lines, '[model_providers.team.dev]', 'unrelated = true'].join('\n');
  const { providerName, providerBlock } = extractActiveProviderBlock(raw);
  expect(providerName).toBe('team.dev');
  expect(parse(providerBlock)).toEqual({ model_providers: { 'team.dev': {
    base_url: 'https://example.invalid',
    http_headers: { Authorization: 'Bearer ' + secret },
    env_http_headers: { X: 'SAMPLE_KEY' },
    query_params: { mode: 'test' },
  } } });
  registerProviderSecrets(raw);
  expect(redactSecrets(secret)).toBe('[REDACTED]');
  expect(() => extractActiveProviderBlock('model_provider = "unterminated')).toThrow();
});

it('forwards custom metadata without registering its value as a provider secret', async () => {
  const { codexProcessEnv, containsProviderSecret } = await import('../src/core/codex-home.js');
  vi.stubEnv('EXAMPLE_METADATA', 'agent-default');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.toml'), [
    'model_provider = "local"', '[model_providers.local]',
    'env_http_headers = { "X-Example" = "EXAMPLE_METADATA" }',
  ].join('\n'));
  expect(codexProcessEnv(home).EXAMPLE_METADATA).toBe('agent-default');
  expect(containsProviderSecret('agent-default')).toBe(false);
  expect(redactSecrets('agent-default')).toBe('agent-default');
});

it('keeps sibling directories distinct at a home path boundary', async () => {
  const { displayPath, publicOutput } = await import('../src/core/public-output.js');
  const home = os.homedir(), sibling = home + '-ci/project';
  expect.soft(displayPath(sibling, home + '/data')).toBe(sibling);
  expect(publicOutput([sibling, home + '/project'], home + '/data')).toEqual([sibling, '~/project']);
});

it('redacts quoted home roots without consuming delimiters or matching a prefix', async () => {
  const { displayPath } = await import('../src/core/public-output.js');
  const portable = '/Users/' + 'alice';
  for (const dir of [os.homedir(), portable]) {
    for (const end of ['"', "'", ')', ',', ';', ':', ']', '}']) {
      expect(displayPath('HOME="' + dir + end, source)).toBe('HOME="~' + end);
    }
  }
  expect(displayPath(os.homedir() + '2', source)).toBe(os.homedir() + '2');
  expect(displayPath(portable + '2/file', source)).toBe('~/file');
});

it.each(['model_providers', '"model_providers"', "'model_providers'"])(
  'isolates root inline providers under %s and registers only their active literals', key => {
    const secret = 'inline-test-' + key.length;
    const raw = [key + ' = { other = { name = "Unused" }, team = { name = "Team", base_url = "https://example.invalid", ' +
      'http_headers = { Authorization = "Bearer ' + secret + '", Mode = "a,b" } } }', 'model_provider = "team"'].join('\n');
    fs.writeFileSync(path.join(source, 'config.toml'), raw);
    createHome();
    const isolated = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    expect.soft(isolated).toContain('name = "Team"');
    expect.soft(isolated).toContain('Mode = "a,b"');
    expect(isolated).not.toContain('Unused');
    expect(redactSecrets(secret)).toBe('[REDACTED]');
  });

it.each(['"""team"""', "'''team'''", '"""\nte\\\n  am"""'])('reads a multiline provider selector %s', selector => {
  const raw = 'model_provider = ' + selector + '\n[model_providers.team]\nname = "Team"';
  expect(extractActiveProviderBlock(raw)).toEqual({ providerName: 'team', providerBlock: raw.slice(raw.indexOf('[')) });
});

it.each([['\\x74eam', 'team'], ['t\\eam', 't\u001bam']])(
  'isolates TOML 1.1 escapes in %s and masks both spellings of the credential', (sourceName, decoded) => {
    const raw = [
      'model_provider = "' + sourceName + '"',
      '[model_providers."' + sourceName + '"]',
      'name = "' + sourceName + '"',
      'experimental_bearer_token = "fixture-' + sourceName + '-credential"',
    ].join('\n');
    const { providerName, providerBlock } = extractActiveProviderBlock(raw);
    expect(providerName).toBe(decoded);
    expect(providerBlock).not.toMatch(/\\[xe]/);
    expect(parse(providerBlock)).toEqual({ model_providers: { [decoded]: {
      name: decoded, experimental_bearer_token: 'fixture-' + decoded + '-credential',
    } } });
    registerProviderSecrets(raw);
    for (const value of [sourceName, decoded]) {
      expect(redactSecrets('leak fixture-' + value + '-credential')).toBe('leak [REDACTED]');
    }
    fs.writeFileSync(path.join(source, 'config.toml'), raw);
    createHome();
    const isolated = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    expect(isolated).not.toMatch(/\\[xe]/);
    expect(parse(isolated)).toMatchObject({ model_provider: decoded, ...parse(providerBlock) });
  });

it.each([{ type: 'agent_message', text: '  ' }, { type: 'agent_message', text: 42 },
  { type: 'command_execution', command: 'git status' }, { type: 'tool_call', name: 'read' },
  { type: 'file_read', path: 'a' }, { type: 'file_change', changes: [{ path: 'b' }] }])(
  'drops native progress after $type', async item => {
    spawn.mockImplementation(async ({ onStdoutLine }) => {
      for (const data of [{ type: 'agent_message', text: 'Starting' }, item])
        onStdoutLine?.(JSON.stringify({ type: 'item.completed', item: data }));
      onStdoutLine?.('{"type":"turn.completed"}');
      return success;
    });
    expect(await runCodexTurn(turn())).toMatchObject({ finalMessage: '', ok: false });
  });

it('masks bare studio paths and punctuated or backtick-delimited homes', async () => {
  const { publicOutput } = await import('../src/core/public-output.js');
  const workspace = path.join(root, 'studio');
  const homePath = '/Users/alice.smith';
  const quoted = (s: string) => '\x60' + s + '\x60';
  expect(publicOutput([quoted(workspace), workspace, workspace + '/src', quoted(homePath),
    homePath + '. ' + root + '! ' + workspace + '?', workspace + '-other'], workspace))
    .toEqual([quoted('.'), '.', './src', quoted('~'), '~. ~! .?', '~/studio-other']);
});

it('redacts raw multiline spellings of active credentials without retaining unrelated providers', () => {
  const literal = 'long-\\x74oken\nsecond-line';
  const inactive = 'other-\\x74oken';
  registerProviderSecrets([
    'model_provider = "active"',
    '[model_providers.other]',
    'experimental_bearer_token = "' + inactive + '"',
    '[model_providers.active]',
    'metadata = \'path\\\' # "unmatched quote',
    'experimental_bearer_token = """' + literal + '"""',
  ].join('\n'));
  for (const secret of [literal, 'long-token\nsecond-line']) expect(redactSecrets(secret)).toBe('[REDACTED]');
  for (const value of [inactive, 'other-token']) expect(redactSecrets(value)).toBe(value);
});

it.each(['dotted', 'escaped', 'table', 'inline'])('resolves multiline provider credentials and structural keys in %s form', async style => {
  const { codexProcessEnv, providerEnvironment } = await import('../src/core/codex-home.js');
  const name = 'FIXTURE_SESSION_VALUE';
  vi.stubEnv(name, 'opaque-header-fixture');
  const prefix = style === 'dotted' ? 'model_providers' : '"model_provid\\u0065rs"';
  const fields = ['"base_\\u0075rl" = """https://fixture.invalid/\nv1"""',
    '"experimental_bearer_tok\\u0065n" = """fixture-\nopaque-value"""',
    '"env_http_hea\\u0064ers".Authorization = """\n' + name + '"""'];
  const body = style === 'table' ? ['[' + prefix + '.team]', ...fields] : style === 'inline'
    ? [prefix + ' = { team = { "env_http_hea\\u0064ers" = { Authorization = "' + name + '" } } }']
    : fields.map(field => prefix + '.team.' + field);
  const text = [style === 'dotted' ? 'model_provider = "team"' : '"model_provid\\u0065r" = "team"', ...body].join('\n');
  fs.writeFileSync(path.join(source, 'config.toml'), text);
  const { providerBlock } = extractActiveProviderBlock(text);
  expect.soft(providerEnvironment(providerBlock).env[name]).toBe('opaque-header-fixture');
  createHome();
  expect.soft(codexProcessEnv(home)[name]).toBe('opaque-header-fixture');
  expect.soft(redactSecrets(name)).toBe(name);
  if (style !== 'inline') {
    expect.soft(providerBlock).toContain('https://fixture.invalid/');
    expect(redactSecrets('fixture-\nopaque-value')).not.toContain('opaque-value');
  }
});

it.each(['command_execution', 'file_change', 'file_read', 'tool_call', 'mcp_tool_call', 'completed MCP'])(
  'retires native progress on action boundary %s', async type => {
    spawn.mockImplementation(async ({ onStdoutLine: send }) => {
      send?.('{"type":"item.completed","item":{"type":"agent_message","text":"Working"}}');
      send?.(JSON.stringify(type === 'completed MCP' ? { type: 'item.completed', item: { type: 'mcp_tool_call' } }
        : { type: 'item.started', item: { type } }));
      send?.('{"type":"turn.completed"}');
      return success;
    });
    expect(await runCodexTurn(turn())).toMatchObject({ finalMessage: '', ok: false });
  });

it('does not replay a native MCP action without a session', async () => {
  const { retryTurn, withBackoffPolicy } = await import('../src/core/backoff.js');
  spawn.mockImplementation(async ({ onStdoutLine }) => {
    onStdoutLine?.('{"type":"item.completed","item":{"type":"mcp_tool_call","tool":"save"}}');
    return success;
  });
  await expect(withBackoffPolicy({ wait: async () => {} }, () => retryTurn(runCodexTurn, turn())))
    .rejects.toThrow(/without a resumable session/);
  expect(spawn).toHaveBeenCalledOnce();
});

it.each(['failed', 'declined'])('rejects a native answer marked %s', async status => {
  spawn.mockImplementation(async ({ onStdoutLine }) => {
    onStdoutLine?.(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', status, text: 'Done' } }));
    onStdoutLine?.('{"type":"turn.completed"}');
    return success;
  });
  expect(await runCodexTurn(turn())).toMatchObject({ finalMessage: '', ok: false });
});

it('stops on the first oversized native event with a bounded diagnostic', async () => {
  const { retryTurn, withBackoffPolicy } = await import('../src/core/backoff.js');
  const real = await vi.importActual<typeof import('../src/core/process.js')>('../src/core/process.js');
  spawn.mockImplementation(async opts => real.spawnManaged({ ...opts, cmd: process.execPath,
    args: ['-e', "process.stdout.write('a'.repeat(8388609))"] }));
  await expect(withBackoffPolicy({ wait: async () => {} }, () => retryTurn(runCodexTurn, turn())))
    .rejects.toThrow(/line.*limit/i);
  expect(spawn).toHaveBeenCalledOnce();
});

it.each(['`.`', '"!"', '(?)'])('masks a punctuated home before a closing delimiter %s', async wrapper => {
  const { publicOutput } = await import('../src/core/public-output.js');
  const name = os.homedir();
  const studio = path.join(name, 'studio');
  expect(publicOutput(wrapper[0] + name + wrapper.slice(1), studio)).toBe(wrapper[0] + '~' + wrapper.slice(1));
  expect(publicOutput(name + '.other', studio)).toBe(name + '.other');
  expect(publicOutput(wrapper[0] + '/home/fixture.user' + wrapper.slice(1), studio)).toBe(wrapper[0] + '~' + wrapper.slice(1));
});

it('masks accepted compact provider headers without registering metadata or variable names', async () => {
  const { providerEnvironment, credentialHeader } = await import('../src/core/codex-home.js');
  const key = 'X-AccessToken';
  const headers = 'http_headers = { "X-AccessToken" = "syntheticMarker123", X-Profile = "default" }';
  expect(credentialHeader(key)).toBe(true);
  expect(providerEnvironment(headers).authenticated).toBe(true);
  expect.soft(redactValue({ [key]: 'opaque' })).toEqual({ [key]: '[REDACTED]' });
  expect.soft(redactSecrets(key + ': unknown')).toBe(key + ': [REDACTED]');
  expect.soft(redactSecrets('X-ClientSignature: unknown')).toBe('X-ClientSignature: [REDACTED]');
  expect.soft(redactValue({ 'X-ClientSignature': 'opaque' })).toEqual({ 'X-ClientSignature': '[REDACTED]' });
  registerProviderSecrets(['model_provider = "team"', '[model_providers.team]', headers,
    'env_http_headers = { "X-AccessToken" = "EXAMPLE_ACCESS_TOKEN" }'].join('\n'));
  expect.soft(redactValue('syntheticMarker123')).toBe('[REDACTED]');
  registerProviderSecrets('model_provider = "team"\n[model_providers.team.http_headers]\nClientToken = "compactFixture456"');
  expect.soft(redactSecrets('compactFixture456')).toBe('[REDACTED]');
  expect(redactSecrets('default EXAMPLE_ACCESS_TOKEN')).toBe('default EXAMPLE_ACCESS_TOKEN');
  expect(redactSecrets('X-Token-Budget: 12')).toBe('X-Token-Budget: 12');
  expect(redactValue({ 'X-Token-Budget': 12, 'X-Profile': 'default' })).toEqual({ 'X-Token-Budget': 12, 'X-Profile': 'default' });
});

it('recovers native progress without a terminal event but never replays a completed silent command', async () => {
  const { retryTurn, withBackoffPolicy } = await import('../src/core/backoff.js');
  const retry = () => withBackoffPolicy({ wait: async () => {} }, () => retryTurn(runCodexTurn, turn()));
  spawn.mockImplementation(async ({ onStdoutLine: send }) => {
    send?.('{"type":"thread.started","thread_id":"session"}');
    send?.('{"type":"item.completed","item":{"type":"command_execution","command":"ls","exit_code":0}}');
    send?.('{"type":"turn.completed"}');
    return success;
  });
  await expect.soft(retry()).resolves.toMatchObject({ ok: false, transportInterrupted: false });
  expect.soft(spawn).toHaveBeenCalledOnce();
  spawn.mockClear();
  spawn.mockImplementationOnce(async ({ onStdoutLine: send }) => {
    send?.('{"type":"item.completed","item":{"type":"agent_message","text":"Working"}}');
    return success;
  });
  await expect(retry()).resolves.toMatchObject({ finalMessage: '', transportInterrupted: false });
  expect(spawn).toHaveBeenCalledTimes(2);
});

it('masks personal paths in patches and table cells without rewriting relative filenames', async () => {
  const { publicOutput } = await import('../src/core/public-output.js');
  const dir = '/' + 'Users/example/project';
  expect(publicOutput(['+' + dir, '-' + dir, '|Path|' + dir + '|', 'lib-a/file.ts'], root))
    .toEqual(['+~/project', '-~/project', '|Path|~/project|', 'lib-a/file.ts']);
});

it('preserves a Bearer table heading while redacting actual bearer credentials', async () => {
  const { redactSecrets } = await import('../src/core/codex-home.js');
  const header = '| Metric | HTTP Bearer | Other |';
  expect(redactSecrets(header)).toBe(header);
  expect(redactSecrets('| Bearer synthetic-value |')).toBe('| Bearer [REDACTED] |');
});

it('rejects inconsistent parent spellings in portable packages', async () => {
  const { packagePaths } = await import('../src/core/packs.js');
  for (const directory of [false, true]) {
    const add = packagePaths();
    add('seed/src/a.js');
    add('seed/src/b.js');
    expect(() => add(directory ? 'seed/SRC' : 'seed/SRC/c.js', directory)).toThrow();
  }
});

it('masks mixed-case percent escapes without folding literal credential characters', async () => {
  const { rememberSecret } = await import('../src/core/codex-home.js');
  rememberSecret('Bearer Pair/alpha+beta=/end');
  const encoded = 'Pair%2falpha%2Bbeta%3d%2Fend';
  expect(redactSecrets('route=' + encoded + '&other=' + encoded.toLowerCase()))
    .toBe('route=[REDACTED]&other=' + encoded.toLowerCase());
});

it('masks paths attached to compiler options without rewriting URLs', async () => {
  const { displayPath } = await import('../src/core/public-output.js');
  const dir = '/' + ['home', 'example', 'project'].join('/');
  const url = 'https://example.invalid/-I' + dir;
  expect(displayPath('cc -I' + dir + '/include -L' + dir + '/lib ' + url + ' lib-I' + dir, ''))
    .toBe('cc -I~/project/include -L~/project/lib ' + url + ' lib-I' + dir);
});

it.each(['**', '_', '__'])('formats emphasized paths between %s without rewriting URLs', async mark => {
  const { publicOutput } = await import('../src/core/public-output.js');
  const home = '/home/' + 'fixture';
  const dir = home + '/studio';
  const decorate = (value: string) => mark + value + mark;
  const url = 'https://example.invalid/abc_' + dir + '/data';
  expect(publicOutput([decorate(dir + '/arms/one'), decorate(home), decorate(dir), url], dir))
    .toEqual([decorate('./arms/one'), decorate('~'), decorate('.'), url]);
});

it('preserves business identifiers across report dictionaries while masking actual headers', async () => {
  const { publicOutput } = await import('../src/core/public-output.js');
  const studio = os.homedir();
  const values = { 'x-tokenCount': 12, 'x-keywords': 5 };
  const maps = Object.fromEntries(['arms', 'modelPins', 'metrics', 'metricProbes', 'tasks', 'observations', 'customMetrics', 'series']
    .map(name => [name, values]));
  const report = { maps, headers: { 'X-AccessToken': 'private' } };
  expect(redactValue(report)).toEqual({ maps, headers: { 'X-AccessToken': '[REDACTED]' } });
  expect(publicOutput(report, studio).maps).toEqual(maps);
});

it('does not charge usage from a rejected foreign Codex thread on resume', async () => {
  const onInterruptedUsage = vi.fn();
  spawn.mockImplementation(async ({ onStdoutLine: send }) => {
    send?.(JSON.stringify({ type: 'thread.started', thread_id: 'other' }));
    send?.(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2400, output_tokens: 20 } }));
    return success;
  });
  await expect(runCodexTurn({ ...turn(), resumeThreadId: 'existing', onInterruptedUsage })).rejects.toThrow();
  expect(onInterruptedUsage).not.toHaveBeenCalled();
});

it('preserves token accounting when a provider credential matches a substring of protocol keys', async () => {
  const { rememberSecret } = await import('../src/core/codex-home.js');
  rememberSecret('token');
  const events: Record<string, unknown>[] = [];
  spawn.mockImplementation(async ({ onStdoutLine: send }) => {
    send?.(JSON.stringify({ type: 'thread.started', thread_id: 'acct-thread' }));
    send?.(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done' } }));
    send?.(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2400, output_tokens: 20 } }));
    return success;
  });
  const result = await runCodexTurn({ ...turn(), onEvent: ev => events.push(ev) });
  expect(result.ok).toBe(true);
  expect(result.usage.totalTokens).toBe(2420);
  expect(result.usage.inputTokens).toBe(2400);
  expect(result.usage.outputTokens).toBe(20);
  expect(events.find(e => e.type === 'turn.completed')?.usage).toEqual({ input_tokens: 2400, output_tokens: 20 });
});

it('rejects a malformed JSON event during an active turn instead of accepting stale progress', async () => {
  spawn.mockImplementation(async ({ onStdoutLine: send }) => {
    send?.(JSON.stringify({ type: 'thread.started', thread_id: 'active-thread' }));
    send?.(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Starting.' } }));
    send?.('{"type":"item.completed","item":{"type":"command_execution"');
    send?.(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
    return success;
  });
  const result = await runCodexTurn(turn());
  expect(result.ok).toBe(false);
  expect(result.finalMessage).toBe('');
  expect(result.protocolError).toBe(true);
  expect(result.errors.length).toBeGreaterThan(0);
});

it('masks @-prefixed absolute file references in public output', async () => {
  const { publicOutput } = await import('../src/core/public-output.js');
  const studio = '/' + ['Users', 'example', 'work'].join('/');
  expect(publicOutput('See @' + studio + '/a.txt', studio)).toBe('See @./a.txt');
  expect(publicOutput('See @/home/alice/a.txt', studio)).toBe('See @~/a.txt');
});

it('preserves adjacent Markdown table cells when masking portable home paths', async () => {
  const { publicOutput } = await import('../src/core/public-output.js');
  const studio = '/' + ['Users', 'example', 'work'].join('/');
  expect(publicOutput(['|Path|/home/alice|OK|', '|Path|/home/alice|NO|'], studio))
    .toEqual(['|Path|~|OK|', '|Path|~|NO|']);
});

it('resolves relative addDirs against opts.cwd when validating tool boundaries', async () => {
  const { providerSettings } = await import('../src/core/codex-runner.js');
  const base = fs.realpathSync(root);
  const workDir = path.join(base, 'workspace');
  const extraDir = path.join(base, 'sibling-extra');
  const toolDir = path.join(base, 'readonly-tool');
  const homeDir = path.join(base, 'codex-home');
  for (const dir of [workDir, extraDir, toolDir, homeDir]) fs.mkdirSync(dir, { recursive: true });
  const baseOpts = {
    codexHome: homeDir, cwd: workDir, model: 'test-model', sandbox: 'workspace-write' as const,
    timeoutSec: 5, prompt: 'Work.', toolBoundary: { readOnlyDirs: [toolDir], staticEnv: {} },
  };
  expect(providerSettings({ ...baseOpts, addDirs: ['../sibling-extra'] }))
    .toContain('sandbox_workspace_write.exclude_tmpdir_env_var=true');
  expect(() => providerSettings({ ...baseOpts, addDirs: ['../readonly-tool'] }))
    .toThrow(/writable sandbox root/i);
});

it('preserves provider isolation and redaction across multiline nested TOML arrays', async () => {
  const { extractActiveProviderBlock, providerEnvironment } = await import('../src/core/codex-home.js');
  const rootNested = [
    'commands = [',
    '  # [comment-bracket]',
    '  ["git", "status"]',
    ']',
    'model_provider = "custom"',
    '[model_providers.custom]',
    'base_url = "https://api.example.invalid/v1"',
    'experimental_bearer_token = "nested-root-secret-98765"',
  ].join('\n');
  const extractedRoot = extractActiveProviderBlock(rootNested);
  expect(extractedRoot.providerName).toBe('custom');
  expect(extractedRoot.providerBlock).toContain('nested-root-secret-98765');
  registerProviderSecrets(rootNested);
  expect(redactSecrets('leak nested-root-secret-98765')).toBe('leak [REDACTED]');

  const bodyNested = [
    'model_provider = "custom"',
    '[model_providers.custom]',
    'scopes = [',
    '  # comment with ] and [',
    '  ["responses"]',
    ']',
    'base_url = "https://api.example.invalid/v1"',
    'experimental_bearer_token = "nested-body-secret-22222"',
    'env_key = "CUSTOM_NESTED_KEY"',
  ].join('\n');
  const extractedBody = extractActiveProviderBlock(bodyNested);
  expect(extractedBody.providerName).toBe('custom');
  expect(parse(extractedBody.providerBlock)).toMatchObject({ model_providers: { custom: { scopes: [['responses']] } } });
  expect(extractedBody.providerBlock).toContain('nested-body-secret-22222');
  registerProviderSecrets(bodyNested);
  expect(redactSecrets('leak nested-body-secret-22222')).toBe('leak [REDACTED]');
  vi.stubEnv('CUSTOM_NESTED_KEY', 'nested-env-secret-33333');
  try {
    expect(providerEnvironment(extractedBody.providerBlock).authenticated).toBe(true);
  } finally { vi.unstubAllEnvs(); }
});

it('registers query_params credentials for redaction across table, inline, and dotted TOML forms', () => {
  const tableToml = [
    'model_provider = "gemini"',
    '[model_providers.gemini]',
    'base_url = "https://api.example.invalid/v1"',
    '[model_providers.gemini.query_params]',
    'key = "query-table-secret-1111"',
    'auth = "query-auth-secret-2222"',
    'signature = "query-sig-secret-3333"',
  ].join('\n');
  const inlineToml = [
    'model_provider = "inlineqp"',
    '[model_providers.inlineqp]',
    'base_url = "https://api.example.invalid/v1"',
    'query_params = { key = "query-inline-secret-4444", version = "v2-public" }',
  ].join('\n');
  const dottedToml = [
    'model_provider = "dottedqp"',
    '[model_providers.dottedqp]',
    'base_url = "https://api.example.invalid/v1"',
    'query_params.key = "query-dotted-secret-5555"',
  ].join('\n');
  for (const cfg of [tableToml, inlineToml, dottedToml]) registerProviderSecrets(cfg);
  for (const secret of [
    'query-table-secret-1111', 'query-auth-secret-2222', 'query-sig-secret-3333',
    'query-inline-secret-4444', 'query-dotted-secret-5555',
  ]) {
    expect(redactSecrets('https://api.example.invalid/responses?key=' + secret)).toBe('https://api.example.invalid/responses?key=[REDACTED]');
  }
  expect(redactSecrets('version=v2-public')).toBe('version=v2-public');
});

it('resolves bare DAYTWOBENCH_PYTHON names via offlinePath instead of ambient PATH shims', async () => {
  const { configuredPython } = await import('../src/core/host-requirements.js');
  const shimDir = path.join(fs.realpathSync(root), 'ambient-shims');
  fs.mkdirSync(shimDir, { recursive: true });
  for (const name of ['python3', 'python3.99']) {
    fs.writeFileSync(path.join(shimDir, name), '#!/bin/sh\necho 3 12\n', { mode: 0o700 });
  }
  vi.stubEnv('PATH', shimDir + path.delimiter + (process.env.PATH ?? ''));
  try {
    vi.stubEnv('DAYTWOBENCH_PYTHON', 'python3');
    const resolved = configuredPython();
    expect(resolved).toBeDefined();
    expect(path.dirname(resolved!)).not.toBe(shimDir);
    vi.stubEnv('DAYTWOBENCH_PYTHON', 'python3.99');
    expect(() => configuredPython()).toThrow(/DAYTWOBENCH_PYTHON/);
  } finally { vi.unstubAllEnvs(); }
});

it('recognizes query_params authentication across table, inline, and dotted TOML forms in providerEnvironment', async () => {
  const { extractActiveProviderBlock, providerEnvironment } = await import('../src/core/codex-home.js');
  for (const cfg of [
    'model_provider = "gemini"\n[model_providers.gemini]\nbase_url = "https://api.example.invalid/v1"\n[model_providers.gemini.query_params]\nkey = "gemini-qp-secret"\n',
    'model_provider = "gemini"\n[model_providers.gemini]\nbase_url = "https://api.example.invalid/v1"\nquery_params = { key = "inline-qp-secret" }\n',
    'model_provider = "gemini"\n[model_providers.gemini]\nbase_url = "https://api.example.invalid/v1"\nquery_params.key = "dotted-qp-secret"\n',
  ]) {
    const { providerBlock } = extractActiveProviderBlock(cfg);
    expect(providerEnvironment(providerBlock).authenticated, cfg).toBe(true);
  }
  const nonAuth = extractActiveProviderBlock(
    'model_provider = "azure"\n[model_providers.azure]\nbase_url = "https://api.example.invalid/v1"\nquery_params = { "api-version" = "2025-01-01" }\n',
  ).providerBlock;
  expect(providerEnvironment(nonAuth).authenticated).toBe(false);
});

it('redacts URLSearchParams form-encoded secrets and compact URL query credentials', async () => {
  const { rememberSecret } = await import('../src/core/codex-home.js');
  rememberSecret('qp secret!1(2)~');
  const formEncoded = new URLSearchParams([['key', 'qp secret!1(2)~']]).toString();
  expect(redactSecrets('https://gateway.invalid/v1/responses?' + formEncoded))
    .toBe('https://gateway.invalid/v1/responses?key=[REDACTED]');
  expect(redactSecrets('raw form value: qp+secret%211%282%29%7e'))
    .toBe('raw form value: [REDACTED]');
  expect(redactSecrets('https://gateway.invalid/v1?api-version=2025-01-01&key=short1&auth=a2&sig=s3&signature=s4&session=s5#end'))
    .toBe('https://gateway.invalid/v1?api-version=2025-01-01&key=[REDACTED]&auth=[REDACTED]&sig=[REDACTED]&signature=[REDACTED]&session=[REDACTED]#end');
  // Ordinary prose assignments without URL query prefixes remain intact.
  expect(redactSecrets('key = primary, auth = ok, session = 3')).toBe('key = primary, auth = ok, session = 3');
});

it('redacts sensitive fields inside structured query_params and queryParams objects', () => {
  expect(redactValue({
    query_params: { key: 'k1', auth: 'a1', signature: 'sig1', session: 'ses1', 'api-version': '2025-01-01' },
    queryParams: { key: 'k2', auth: 'a2', 'api-version': '2025-01-01' },
  })).toEqual({
    query_params: { key: '[REDACTED]', auth: '[REDACTED]', signature: '[REDACTED]', session: '[REDACTED]', 'api-version': '2025-01-01' },
    queryParams: { key: '[REDACTED]', auth: '[REDACTED]', 'api-version': '2025-01-01' },
  });
});

it('preserves finalMessage and awaitingUserInput across wait/input tools in exec turns until workspace work runs', async () => {
  spawn.mockImplementationOnce(async ({ onStdoutLine }) => {
    for (const item of [
      { type: 'agent_message', text: 'Should we ship only to Canada?' },
      { type: 'tool_call', name: 'request_user_input_async' },
      { type: 'sleep' },
      { type: 'tool_call', tool: 'clock.sleep' },
    ]) onStdoutLine?.(JSON.stringify({ type: 'item.completed', item }));
    return { ...success, exitCode: null, cancelled: true };
  });
  expect(await runCodexTurn(turn())).toMatchObject({
    ok: false,
    cancelled: true,
    finalMessage: 'Should we ship only to Canada?',
    awaitingUserInput: true,
    performedWork: false,
  });

  spawn.mockImplementationOnce(async ({ onStdoutLine }) => {
    for (const item of [
      { type: 'agent_message', text: 'Should we ship only to Canada?' },
      { type: 'tool_call', name: 'request_user_input_async' },
      { type: 'command_execution', command: 'git status', exit_code: 0, status: 'completed' },
    ]) onStdoutLine?.(JSON.stringify({ type: 'item.completed', item }));
    onStdoutLine?.('{"type":"turn.completed"}');
    return success;
  });
  const cleared = await runCodexTurn(turn());
  expect(cleared).toMatchObject({ ok: false, finalMessage: '', performedWork: true });
  expect(cleared.awaitingUserInput).toBeUndefined();

  spawn.mockImplementationOnce(async ({ onStdoutLine }) => {
    for (const item of [
      { type: 'agent_message', text: 'Should we ship only to Canada?' },
      { type: 'tool_call', name: 'request_user_input_async' },
    ]) onStdoutLine?.(JSON.stringify({ type: 'item.completed', item }));
    onStdoutLine?.('{"type":"turn.completed"}');
    return success;
  });
  const finished = await runCodexTurn(turn());
  expect(finished).toMatchObject({ ok: true, finalMessage: 'Should we ship only to Canada?', performedWork: false });
  expect(finished.awaitingUserInput).toBeUndefined();
});
