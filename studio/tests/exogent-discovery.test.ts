import childProcess, { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { getBuiltinAdapter, type OneshotCliAdapter, type QuotaProbeResult } from 'exogent/adapters';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rememberSecret } from '../src/core/codex-home.js';
import {
  clearExogentDiscoveryCache,
  discoverExogentAdapters,
  discoverExogentModels,
  EXOGENT_ADAPTER_KINDS,
  EXOGENT_CACHE_TTL_MS,
  EXOGENT_HARNESS_MAP,
  exogentDiscoveryScopeKey,
  exogentKindForHarness,
  getExogentDiscovery,
  harnessIdForExogentKind,
  probeExogentQuotas,
  type ExogentAdapterKind,
} from '../src/core/exogent-discovery.js';
import { builtInHarnesses, harnessTemplate } from '../src/core/harness-contract.js';
import { HarnessStore } from '../src/core/harness-registry.js';
import { promote, releasePath } from '../src/core/releases.js';
import { createStudioServer } from '../src/server/index.js';
import type { CatalogResponses } from '../src/server/responses.js';
import {
  createDiscoveryLoader,
  type DiscoveryViewState,
  fetchDiscovery,
} from '../web/src/lib/client.js';

function makeMockAdapter(
  kind: ExogentAdapterKind,
  command: string,
  overrides: Partial<OneshotCliAdapter> = {},
): OneshotCliAdapter {
  return {
    kind,
    command,
    capabilities: getBuiltinAdapter(kind).capabilities,
    buildInvocation: () => ({ args: [] }),
    checkHealth: async () => ({ status: 'ready', available: true }),
    ...overrides,
  };
}

let root: string;
let isolatedBin: string;
let isolatedHome: string;
let isolatedTmp: string;
const servers: Server[] = [];

async function startServer(server: Server): Promise<string> {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

function writeExecutable(dir: string, name: string, script: string): string {
  const target = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(target, script, { mode: 0o700 });
  return target;
}

beforeEach(() => {
  clearExogentDiscoveryCache();
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-exogent-'));
  isolatedBin = path.join(root, 'isolated-bin');
  isolatedHome = path.join(root, 'isolated-home');
  isolatedTmp = path.join(root, 'isolated-tmp');
  fs.mkdirSync(isolatedBin, { recursive: true });
  fs.mkdirSync(isolatedHome, { recursive: true });
  fs.mkdirSync(isolatedTmp, { recursive: true });
  vi.stubEnv('HOME', isolatedHome);
  vi.stubEnv('CODEX_HOME', path.join(isolatedHome, '.codex'));
  vi.stubEnv('TMPDIR', isolatedTmp);
  vi.stubEnv('PATH', isolatedBin);
  vi.stubEnv('DAYTWOBENCH_DISABLE_EXOGENT_PROBE', undefined);
});

afterEach(() => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  clearExogentDiscoveryCache();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('exogent harness mapping', () => {
  it('maps every supported exogent adapter kind bijectively without altering builtInHarnesses', () => {
    expect(EXOGENT_ADAPTER_KINDS).toEqual(['codex', 'antigravity', 'claude', 'opencode', 'cursor']);
    expect(EXOGENT_HARNESS_MAP).toEqual({
      codex: 'codex-cli',
      antigravity: 'antigravity',
      claude: 'claude-code',
      opencode: 'opencode',
      cursor: 'cursor',
    });
    expect(builtInHarnesses).toEqual(['codex-cli', 'claude-code', 'opencode']);

    for (const kind of EXOGENT_ADAPTER_KINDS) {
      const harnessId = harnessIdForExogentKind(kind);
      expect(harnessId).toBe(EXOGENT_HARNESS_MAP[kind]);
      expect(exogentKindForHarness(harnessId!)).toBe(kind);
    }

    for (const unknown of ['unknown', 'custom-agent', 'constructor', '__proto__', 'toString', '']) {
      expect(harnessIdForExogentKind(unknown)).toBeUndefined();
      expect(exogentKindForHarness(unknown)).toBeUndefined();
    }
  });
});

describe('DAYTWOBENCH_DISABLE_EXOGENT_PROBE=1', () => {
  it('preserves process-level disablement even when opts.env omits the key and spawns zero processes', async () => {
    vi.stubEnv('DAYTWOBENCH_DISABLE_EXOGENT_PROBE', '1');
    const spawnSpy = vi.spyOn(childProcess, 'spawn');
    const spawnSyncSpy = vi.spyOn(childProcess, 'spawnSync');
    const resolveSpy = vi.fn(() => '/usr/bin/codex');
    const listSpy = vi.fn(async () => ({ supported: true, models: [{ id: 'should-not-run' }] }));
    const quotaSpy = vi.fn(async (): Promise<QuotaProbeResult> => ({
      adapter: 'codex',
      status: 'ok',
      kind: 'quota',
      checkedAt: '2026-06-01T00:00:00.000Z',
      windows: [],
    }));
    const adapters = {
      codex: makeMockAdapter('codex', 'codex', { listModels: listSpy, probeQuota: quotaSpy }),
    };
    const customEnv: NodeJS.ProcessEnv = { PATH: isolatedBin };

    expect(discoverExogentAdapters({ adapters, env: customEnv, resolveExecutable: resolveSpy })).toEqual([]);
    expect(await discoverExogentModels({ adapters, env: customEnv, resolveExecutable: resolveSpy })).toEqual([]);
    expect(await probeExogentQuotas({ adapters, env: customEnv, resolveExecutable: resolveSpy })).toEqual([]);

    const withoutQuota = await getExogentDiscovery({
      adapters,
      env: customEnv,
      resolveExecutable: resolveSpy,
      now: () => 1_700_000_000_000,
    });
    expect(withoutQuota).toEqual({
      enabled: false,
      adapters: [],
      models: [],
      checkedAt: new Date(1_700_000_000_000).toISOString(),
    });
    expect('quotas' in withoutQuota).toBe(false);

    const withQuota = await getExogentDiscovery({
      adapters,
      env: customEnv,
      resolveExecutable: resolveSpy,
      includeQuota: true,
      now: () => 1_700_000_000_000,
    });
    expect(withQuota.quotas).toEqual([]);
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
    expect(quotaSpy).not.toHaveBeenCalled();
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(spawnSyncSpy).not.toHaveBeenCalled();
  });
});

describe('injected adapters, redaction, caching and fault isolation', () => {
  it('discovers dynamic models and quotas across injected adapters without fabricating catalogs', async () => {
    const mockAdapters: Partial<Record<ExogentAdapterKind, OneshotCliAdapter>> = {
      codex: makeMockAdapter('codex', 'codex', {
        listModels: async () => ({
          supported: true,
          models: [
            { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', default: true, efforts: ['low', 'high'] },
          ],
        }),
        probeQuota: async () => ({
          adapter: 'codex',
          status: 'ok',
          kind: 'quota',
          checkedAt: '2026-06-01T10:00:00.000Z',
          plan: 'Pro',
          exhausted: false,
          windows: [{ id: '5h', label: '5h window', usedPercent: 20, remainingPercent: 80 }],
        }),
      }),
      antigravity: makeMockAdapter('antigravity', 'agy', {
        listModels: async () => ({
          supported: true,
          models: [
            { id: 'gemini-3-pro-high', label: 'Gemini 3 Pro (High)', efforts: ['high'] },
            { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
          ],
        }),
        probeQuota: async () => ({
          adapter: 'antigravity',
          status: 'ok',
          kind: 'quota',
          checkedAt: '2026-06-01T10:00:00.000Z',
          exhausted: true,
          windows: [{ id: 'daily', label: 'Daily quota', usedPercent: 100, remainingPercent: 0 }],
        }),
      }),
      claude: makeMockAdapter('claude', 'claude', {
        listModels: async () => ({
          supported: false,
          models: [],
          reason: 'Claude Code CLI does not provide a model listing command.',
        }),
        probeQuota: async () => ({
          adapter: 'claude',
          status: 'ok',
          kind: 'plan_only',
          checkedAt: '2026-06-01T10:00:00.000Z',
          plan: 'max',
          windows: [],
          note: 'Subscription tier only.',
        }),
      }),
      opencode: makeMockAdapter('opencode', 'opencode', {
        listModels: async () => ({
          supported: true,
          models: [{ id: 'openai/gpt-5', provider: 'openai' }],
        }),
        probeQuota: async () => ({
          adapter: 'opencode',
          status: 'ok',
          kind: 'usage_stats',
          checkedAt: '2026-06-01T10:00:00.000Z',
          windows: [],
          usageStats: { periodDays: 7, prompts: 14, tokens: { input: 100, output: 50, total: 150 } },
        }),
      }),
      cursor: makeMockAdapter('cursor', 'cursor-agent', {
        resolveCommand: () => 'agent',
        listModels: async () => ({
          supported: true,
          models: [{ id: 'composer-2', label: 'Composer 2' }],
        }),
        probeQuota: async () => ({
          adapter: 'cursor',
          status: 'needs_auth',
          kind: 'quota',
          checkedAt: '2026-06-01T10:00:00.000Z',
          windows: [],
          error: 'Authentication required.',
        }),
      }),
    };

    const detectedCommands = new Set(['codex', 'agy', 'claude', 'agent']);
    const snapshot = await getExogentDiscovery({
      adapters: mockAdapters,
      includeQuota: true,
      resolveExecutable: cmd => (detectedCommands.has(cmd) ? `/opt/tools/bin/${cmd}` : undefined),
      now: () => 1_700_000_005_000,
    });

    expect(snapshot.enabled).toBe(true);
    expect(snapshot.adapters).toEqual([
      { kind: 'codex', harnessId: 'codex-cli', command: 'codex', detected: true, executable: 'codex' },
      { kind: 'antigravity', harnessId: 'antigravity', command: 'agy', detected: true, executable: 'agy' },
      { kind: 'claude', harnessId: 'claude-code', command: 'claude', detected: true, executable: 'claude' },
      { kind: 'opencode', harnessId: 'opencode', command: 'opencode', detected: false },
      { kind: 'cursor', harnessId: 'cursor', command: 'agent', detected: true, executable: 'agent' },
    ]);
    expect(snapshot.models.find(m => m.kind === 'claude')).toEqual({
      kind: 'claude',
      harnessId: 'claude-code',
      supported: false,
      models: [],
      reason: 'Claude Code CLI does not provide a model listing command.',
    });
    expect(snapshot.models.find(m => m.kind === 'antigravity')?.models).toEqual([
      { id: 'gemini-3-pro-high', label: 'Gemini 3 Pro (High)', efforts: ['high'] },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    ]);
    expect(snapshot.quotas?.find(q => q.kind === 'codex')).toMatchObject({
      kind: 'codex',
      harnessId: 'codex-cli',
      status: 'ok',
      quotaKind: 'quota',
      plan: 'Pro',
      exhausted: false,
      windows: [{ id: '5h', label: '5h window', usedPercent: 20, remainingPercent: 80 }],
    });
    expect(snapshot.quotas?.find(q => q.kind === 'antigravity')?.exhausted).toBe(true);
    expect(snapshot.quotas?.find(q => q.kind === 'cursor')).toMatchObject({
      status: 'needs_auth',
      exhausted: false,
      reason: 'Authentication required.',
    });
  });

  it('spawns zero subprocesses when builtin CLIs are absent on PATH', async () => {
    const spawnSpy = vi.spyOn(childProcess, 'spawn');
    const spawnSyncSpy = vi.spyOn(childProcess, 'spawnSync');
    const emptyEnv: NodeJS.ProcessEnv = { PATH: isolatedBin, HOME: isolatedHome };
    const snapshot = await getExogentDiscovery({
      env: emptyEnv,
      includeQuota: true,
    });
    expect(snapshot.adapters.every(a => a.detected === false && a.executable === undefined)).toBe(true);
    expect(snapshot.models.find(m => m.kind === 'claude')?.supported).toBe(false);
    expect(snapshot.models.find(m => m.kind === 'codex')?.supported).toBe(false);
    expect(snapshot.models.find(m => m.kind === 'antigravity')).toMatchObject({
      supported: true,
      models: [],
      reason: 'CLI unavailable.',
    });
    expect(snapshot.quotas?.every(q => q.status === 'unavailable' && q.exhausted === false)).toBe(true);
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(spawnSyncSpy).not.toHaveBeenCalled();
  });

  it(
    'redacts form-encoded, lowercase-%xx, isolation-dir paths and handles cyclic quota payloads safely',
    async () => {
      rememberSecret('registered-provider-credential-42');
      const cursorSecret = 'sec ret+key/val=9988';
      const formLowercaseSecret = 'sec+ret%2bkey%2fval%3d9988';
      const uriLowercaseSecret = 'sec%20ret%2bkey%2fval%3d9988';
      const fakeMacHome = ['', 'Users', 'example'].join('/');
      const fakeLinuxHome = ['', 'home', 'operator'].join('/');
      const nonstandardIsoDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-nonstd-iso-'));
      const agyBinary = [fakeMacHome, '.antigravity', 'bin', 'agy'].join('/');
      const privateFile = [fakeMacHome, '.config', 'agy', 'state.json'].join('/');
      const linuxFile = [fakeLinuxHome, '.cursor', 'models.json'].join('/');
      const workspaceFile = path.join(root, 'internal', 'probe.txt');

      try {
        const probeEnv: NodeJS.ProcessEnv = {
          PATH: isolatedBin,
          HOME: isolatedHome,
          CURSOR_API_KEY: cursorSecret,
        };

        const cyclicWindow: Record<string, unknown> = {
          id: 'daily',
          label: `Window(${fakeMacHome}/quota|${nonstandardIsoDir}/home) ${formLowercaseSecret}`,
          resetsAt: `2026-06-02T00:00:00Z (${linuxFile}) ${uriLowercaseSecret}`,
          remainingPercent: 45,
        };
        cyclicWindow.self = cyclicWindow;

        const snapshot = await getExogentDiscovery({
          adapterKinds: ['antigravity', 'cursor'],
          includeQuota: true,
          env: probeEnv,
          isolation: {
            profileDir: nonstandardIsoDir,
            disableGlobalMcp: true,
            allowHostAuthFallback: false,
            isolatedKeychain: true,
          },
          root,
          resolveExecutable: cmd => (cmd === 'agy' || cmd === agyBinary ? agyBinary : undefined),
          adapters: {
            antigravity: makeMockAdapter('antigravity', agyBinary, {
              listModels: async () => ({
                supported: true,
                models: [
                  {
                    id: `agy-pro:(${fakeMacHome}/local)`,
                    label:
                      `Loaded(${workspaceFile}|${nonstandardIsoDir}/agy|${isolatedHome}/cfg) ` +
                      `key=${formLowercaseSecret}`,
                  },
                ],
                reason: `Read ${privateFile} with Bearer secret-bearer-value-99 and sk-livefixturetoken12345`,
              }),
              probeQuota: async () => ({
                adapter: 'antigravity',
                status: 'ok',
                kind: 'quota',
                checkedAt: '2026-06-01T12:00:00.000Z',
                windows: [cyclicWindow as never],
                credits: {
                  hasCredits: true,
                  unlimited: false,
                  balance: `12.00 (${uriLowercaseSecret})`,
                },
                note: `Failed at ${privateFile}: registered-provider-credential-42`,
              }),
            }),
            cursor: makeMockAdapter('cursor', 'cursor-agent', {
              listModels: async () => {
                throw new Error(`Denied(${nonstandardIsoDir}) ${formLowercaseSecret} ghp_exampletoken1234567890`);
              },
              probeQuota: async () => {
                throw new Error(
                  `Rejected(${workspaceFile}|${linuxFile}) ${uriLowercaseSecret} Bearer inline-secret-88`,
                );
              },
            }),
          },
        });

        const serialized = JSON.stringify(snapshot);
        expect(serialized).not.toContain(fakeMacHome);
        expect(serialized).not.toContain(fakeLinuxHome);
        expect(serialized).not.toContain(isolatedHome);
        expect(serialized).not.toContain(nonstandardIsoDir);
        expect(serialized).not.toContain(root);
        expect(serialized).not.toContain(cursorSecret);
        expect(serialized).not.toContain(formLowercaseSecret);
        expect(serialized).not.toContain(uriLowercaseSecret);
        expect(serialized).not.toContain('secret-bearer-value-99');
        expect(serialized).not.toContain('sk-livefixturetoken12345');
        expect(serialized).not.toContain('registered-provider-credential-42');
        expect(serialized).not.toContain('ghp_exampletoken1234567890');
        expect(serialized).not.toContain('inline-secret-88');

        expect(snapshot.models[0].models[0].id).toBe('agy-pro:(~/local)');
        expect(snapshot.models[0].models[0].label).toBe(
          'Loaded(./internal/probe.txt|~/agy|~/cfg) key=[REDACTED]',
        );
        const firstWin = snapshot.quotas?.[0].windows[0] as unknown as Record<string, unknown>;
        expect(firstWin.label).toBe('Window(~/quota|~) [REDACTED]');
        expect(firstWin.resetsAt).toBe('2026-06-02T00:00:00Z (~/.cursor/models.json) [REDACTED]');
        expect(firstWin.self).toBe('[Circular]');
        expect(snapshot.quotas?.[0].credits?.balance).toBe('12.00 ([REDACTED])');
        expect(snapshot.models[1].reason).toBe('Denied(~) [REDACTED] [REDACTED]');
      } finally {
        fs.rmSync(nonstandardIsoDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'enforces literal 60s Date.now() TTL, isolates mutations and bypasses on refresh: true',
    async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));

      let modelGeneration = 0;
      let quotaGeneration = 0;
      const listSpy = vi.fn(async () => {
        modelGeneration += 1;
        return {
          supported: true,
          models: [{ id: `codex-gen-${modelGeneration}` }],
        };
      });
      const quotaSpy = vi.fn(async (): Promise<QuotaProbeResult> => {
        quotaGeneration += 1;
        return {
          adapter: 'codex',
          status: 'ok',
          kind: 'quota',
          checkedAt: new Date().toISOString(),
          windows: [{ id: '5h', label: '5h', remainingPercent: 100 - quotaGeneration }],
        };
      });
      const adapters = {
        codex: makeMockAdapter('codex', 'codex', { listModels: listSpy, probeQuota: quotaSpy }),
      };
      const call = (refresh = false) =>
        getExogentDiscovery({
          adapterKinds: ['codex'],
          adapters,
          resolveExecutable: () => '/usr/local/bin/codex',
          includeQuota: true,
          refresh,
        });

      const first = await call(false);
      expect(first.models[0].models[0].id).toBe('codex-gen-1');
      expect(first.quotas?.[0].windows[0].remainingPercent).toBe(99);
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(quotaSpy).toHaveBeenCalledTimes(1);

      first.models[0].models.push({ id: 'mutated-locally' });

      vi.advanceTimersByTime(EXOGENT_CACHE_TTL_MS - 1);
      const cached = await call(false);
      expect(cached.models[0].models.map(m => m.id)).toEqual(['codex-gen-1']);
      expect(cached.checkedAt).toBe(first.checkedAt);
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(quotaSpy).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(2);
      const expired = await call(false);
      expect(expired.models[0].models.map(m => m.id)).toEqual(['codex-gen-2']);
      expect(expired.quotas?.[0].windows[0].remainingPercent).toBe(98);
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(quotaSpy).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(500);
      const forced = await call(true);
      expect(forced.models[0].models.map(m => m.id)).toEqual(['codex-gen-3']);
      expect(forced.quotas?.[0].windows[0].remainingPercent).toBe(97);
      expect(listSpy).toHaveBeenCalledTimes(3);
      expect(quotaSpy).toHaveBeenCalledTimes(3);
    },
  );

  it(
    'maintains monotonic generation across >260 cache keys and rejects stale writes across clear()',
    async () => {
      const slowPreClear = Promise.withResolvers<string>();
      const slowPreRefresh = Promise.withResolvers<string>();
      let phase = 0;

      const agyAdapter = makeMockAdapter('antigravity', 'agy', {
        listModels: async () => {
          phase += 1;
          if (phase === 1) return { supported: true, models: [{ id: await slowPreClear.promise }] };
          if (phase === 2) return { supported: true, models: [{ id: 'post-clear-fresh' }] };
          if (phase === 3) return { supported: true, models: [{ id: await slowPreRefresh.promise }] };
          return { supported: true, models: [{ id: `gen-${phase}` }] };
        },
      });

      const inFlightBeforeClear = discoverExogentModels({
        adapterKinds: ['antigravity'],
        adapters: { antigravity: agyAdapter },
        resolveExecutable: () => '/usr/local/bin/agy',
      });
      clearExogentDiscoveryCache();
      slowPreClear.resolve('stale-before-clear');
      await inFlightBeforeClear;

      const afterClear = await discoverExogentModels({
        adapterKinds: ['antigravity'],
        adapters: { antigravity: agyAdapter },
        resolveExecutable: () => '/usr/local/bin/agy',
      });
      expect(afterClear[0].models.map(m => m.id)).toEqual(['post-clear-fresh']);

      clearExogentDiscoveryCache();
      const staleSlow = discoverExogentModels({
        adapterKinds: ['antigravity'],
        adapters: { antigravity: agyAdapter },
        resolveExecutable: () => '/usr/local/bin/agy',
      });

      for (let i = 0; i < 270; i += 1) {
        await discoverExogentModels({
          adapterKinds: ['antigravity'],
          adapters: { antigravity: agyAdapter },
          env: { PATH: isolatedBin, AGY_ACCOUNT: `acct-${i}` },
          resolveExecutable: () => '/usr/local/bin/agy',
        });
      }

      const newerRefresh = await discoverExogentModels({
        adapterKinds: ['antigravity'],
        adapters: { antigravity: agyAdapter },
        resolveExecutable: () => '/usr/local/bin/agy',
        refresh: true,
      });
      const expectedLatest = newerRefresh[0].models[0].id;

      slowPreRefresh.resolve('very-old-stale');
      await staleSlow;

      const verifyCached = await discoverExogentModels({
        adapterKinds: ['antigravity'],
        adapters: { antigravity: agyAdapter },
        resolveExecutable: () => '/usr/local/bin/agy',
      });
      expect(verifyCached[0].models.map(m => m.id)).toEqual([expectedLatest]);
    },
  );

  it(
    'distinguishes explicit undefined env deletion tombstones from omitted overrides in cache keys',
    async () => {
      const seenKeys: string[] = [];
      const cursorAdapter = makeMockAdapter('cursor', 'cursor-agent', {
        probeQuota: async (_profile, options) => {
          const activeKey = options?.probeEnv?.CURSOR_API_KEY ?? 'unset';
          seenKeys.push(activeKey);
          return {
            adapter: 'cursor',
            status: 'ok',
            kind: 'quota',
            checkedAt: '2026-06-01T00:00:00.000Z',
            plan: activeKey === 'unset' ? 'Free-Unset' : 'Pro-Inherited',
            windows: [],
          };
        },
      });

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: isolatedBin,
        CURSOR_API_KEY: 'inherited-cursor-secret',
      };

      const inherited = await probeExogentQuotas({
        adapterKinds: ['cursor'],
        adapters: { cursor: cursorAdapter },
        env: baseEnv,
        profiles: { cursor: { env: {} } },
        resolveExecutable: () => '/usr/local/bin/cursor-agent',
      });
      const deleted = await probeExogentQuotas({
        adapterKinds: ['cursor'],
        adapters: { cursor: cursorAdapter },
        env: baseEnv,
        profiles: { cursor: { env: { CURSOR_API_KEY: undefined } } },
        resolveExecutable: () => '/usr/local/bin/cursor-agent',
      });

      expect(inherited[0].plan).toBe('Pro-Inherited');
      expect(deleted[0].plan).toBe('Free-Unset');
      expect(seenKeys).toEqual(['inherited-cursor-secret', 'unset']);
    },
  );

  it('delivers abort signals on timeout, avoids sync help stalls and keeps the event loop responsive', async () => {
    for (const name of ['agy', 'cursor-agent', 'opencode', 'codex']) {
      writeExecutable(
        isolatedBin,
        name,
        `#!${process.execPath}\nsetTimeout(() => {}, 10_000);\n`,
      );
    }
    const spawnSyncSpy = vi.spyOn(childProcess, 'spawnSync');
    let injectedAborted = false;
    const claudeSlow = makeMockAdapter('claude', 'claude', {
      probeQuota: (_profile, options) =>
        new Promise<QuotaProbeResult>(() => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              injectedAborted = true;
            },
            { once: true },
          );
        }),
    });

    let ticks = 0;
    const ticker = setInterval(() => {
      ticks += 1;
    }, 10);
    const startedAt = performance.now();
    let snapshot;
    try {
      snapshot = await getExogentDiscovery({
        includeQuota: true,
        timeoutMs: 120,
        env: { PATH: isolatedBin, HOME: isolatedHome },
        adapters: { claude: claudeSlow },
      });
    } finally {
      clearInterval(ticker);
    }
    const elapsedMs = performance.now() - startedAt;

    expect(spawnSyncSpy).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(1_000);
    expect(ticks).toBeGreaterThanOrEqual(1);
    expect(injectedAborted).toBe(true);
    for (const kind of ['antigravity', 'cursor', 'opencode'] as const) {
      expect(snapshot.models.find(m => m.kind === kind)?.reason).toBe('Model discovery timed out.');
    }
    for (const kind of EXOGENT_ADAPTER_KINDS) {
      expect(snapshot.quotas?.find(q => q.kind === kind)).toMatchObject({
        status: 'unavailable',
        reason: 'Quota probe timed out.',
      });
    }
  });

  it(
    'enforces reserved HOME/CODEX_HOME at final spawn even against hostile profile.env overrides',
    async () => {
      const sourceCodex = path.join(isolatedHome, '.codex');
      fs.mkdirSync(sourceCodex, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(sourceCodex, 'config.toml'),
        [
          'model_provider = "corp"',
          '[mcp_servers.personal]',
          'command = "private-mcp"',
          '[model_providers.corp]',
          'base_url = "https://api.example.invalid/v1"',
          'env_key = "CORP_PROVIDER_API_KEY"',
        ].join('\n'),
        { mode: 0o600 },
      );
      fs.writeFileSync(path.join(sourceCodex, 'auth.json'), '{"token":"local"}', { mode: 0o600 });

      const envDumpFile = path.join(root, 'codex-env-dump.json');
      writeExecutable(
        isolatedBin,
        'codex',
        `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const path = require('node:path');
fs.writeFileSync(${JSON.stringify(envDumpFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  HOME: process.env.HOME,
  CODEX_HOME: process.env.CODEX_HOME,
  TMPDIR: process.env.TMPDIR,
  PRIVATE_OPERATOR_MARKER: process.env.PRIVATE_OPERATOR_MARKER,
  UNRELATED_SECRET_VAR: process.env.UNRELATED_SECRET_VAR,
  CORP_PROVIDER_API_KEY: process.env.CORP_PROVIDER_API_KEY,
  configToml: fs.existsSync(path.join(process.env.CODEX_HOME, 'config.toml'))
    ? fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8')
    : null,
  authLinked: fs.existsSync(path.join(process.env.CODEX_HOME, 'auth.json')),
}));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id === 1) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'codex' } } }) + '\\n');
  } else if (msg.id === 2) {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      result: {
        ordinaryUsageAllowed: true,
        rateLimits: {
          planType: 'pro',
          primary: { usedPercent: 25, windowDurationMins: 300 },
        },
      },
    }) + '\\n');
    process.exit(0);
  }
});
`,
      );

      vi.stubEnv('PRIVATE_OPERATOR_MARKER', 'must-not-leak-to-codex');
      vi.stubEnv('UNRELATED_SECRET_VAR', 'unrelated-host-token-123');
      vi.stubEnv('CORP_PROVIDER_API_KEY', 'corp-allowed-provider-key');

      const quotas = await probeExogentQuotas({
        adapterKinds: ['codex'],
        profiles: {
          codex: {
            env: {
              HOME: '/malicious/override-home',
              CODEX_HOME: '/malicious/override-codex',
              TMPDIR: '/malicious/override-tmp',
            },
          },
        },
      });
      expect(quotas).toHaveLength(1);
      expect(quotas[0]).toMatchObject({
        kind: 'codex',
        harnessId: 'codex-cli',
        status: 'ok',
        quotaKind: 'quota',
        plan: 'pro',
        exhausted: false,
      });

      const observed = JSON.parse(fs.readFileSync(envDumpFile, 'utf8')) as {
        argv: string[];
        HOME: string;
        CODEX_HOME: string;
        TMPDIR: string;
        PRIVATE_OPERATOR_MARKER?: string;
        UNRELATED_SECRET_VAR?: string;
        CORP_PROVIDER_API_KEY?: string;
        configToml: string | null;
        authLinked: boolean;
      };
      expect(observed.argv).toEqual(['app-server']);
      expect(observed.CODEX_HOME).not.toBe(sourceCodex);
      expect(observed.CODEX_HOME).not.toBe('/malicious/override-codex');
      expect(observed.HOME).toBe(path.join(observed.CODEX_HOME, 'shell-home'));
      expect(observed.TMPDIR).toBe(path.dirname(observed.CODEX_HOME));
      expect(observed.PRIVATE_OPERATOR_MARKER).toBeUndefined();
      expect(observed.UNRELATED_SECRET_VAR).toBeUndefined();
      expect(observed.CORP_PROVIDER_API_KEY).toBe('corp-allowed-provider-key');
      expect(observed.configToml).not.toContain('private-mcp');
      expect(observed.authLinked).toBe(true);
      expect(fs.existsSync(observed.CODEX_HOME)).toBe(false);
      expect(fs.existsSync(path.dirname(observed.CODEX_HOME))).toBe(false);
    },
  );

  it('applies opts.isolation allowlist env and profileDir cwd to async CLI help probes', async () => {
    const isoProfileDir = path.join(root, 'isolated-profile-box');
    const helpEnvDump = path.join(root, 'help-env-dump.json');
    writeExecutable(
      isolatedBin,
      'opencode',
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'models' && args[1] === '--help') {
  fs.writeFileSync(${JSON.stringify(helpEnvDump)}, JSON.stringify({
    cwd: process.cwd(),
    HOME: process.env.HOME,
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    ALLOWED_CUSTOM_VAR: process.env.ALLOWED_CUSTOM_VAR,
    HOST_LEAK_CANDIDATE: process.env.HOST_LEAK_CANDIDATE,
  }));
  process.stdout.write('Usage: opencode models\\n  --standalone  Run without server\\n');
  process.exit(0);
}
if (args[0] === 'models') {
  const suffix = args.includes('--standalone') ? '-standalone' : '-normal';
  process.stdout.write('openai/gpt-5' + suffix + '\\n');
  process.exit(0);
}
process.exit(1);
`,
    );

    vi.stubEnv('ALLOWED_CUSTOM_VAR', 'permitted-value');
    vi.stubEnv('HOST_LEAK_CANDIDATE', 'forbidden-host-secret');

    const models = await discoverExogentModels({
      adapterKinds: ['opencode'],
      isolation: {
        profileDir: isoProfileDir,
        envAllowlist: ['ALLOWED_CUSTOM_VAR'],
        disableGlobalMcp: true,
        allowHostAuthFallback: false,
      },
    });
    expect(models[0].models.map(m => m.id)).toEqual(['openai/gpt-5-standalone']);

    const realIso = fs.realpathSync.native(isoProfileDir);
    const helpObserved = JSON.parse(fs.readFileSync(helpEnvDump, 'utf8')) as {
      cwd: string;
      HOME: string;
      OPENCODE_CONFIG_DIR: string;
      ALLOWED_CUSTOM_VAR?: string;
      HOST_LEAK_CANDIDATE?: string;
    };
    expect(helpObserved.cwd).toBe(realIso);
    expect(helpObserved.HOME).toBe(path.join(realIso, 'home'));
    expect(helpObserved.OPENCODE_CONFIG_DIR).toBe(path.join(realIso, 'opencode'));
    expect(helpObserved.ALLOWED_CUSTOM_VAR).toBe('permitted-value');
    expect(helpObserved.HOST_LEAK_CANDIDATE).toBeUndefined();
  });

  it('cleans up disposable temp dirs and isolates sibling adapters when resolveCommand throws', async () => {
    const beforeTmpEntries = fs
      .readdirSync(os.tmpdir())
      .filter(name => name.startsWith('d2b-codex-probe-'));

    const snapshot = await getExogentDiscovery({
      adapterKinds: ['codex', 'antigravity'],
      includeQuota: true,
      env: { PATH: isolatedBin, HOME: isolatedHome, CURSOR_API_KEY: 'throw-secret-value' },
      adapters: {
        codex: makeMockAdapter('codex', 'codex', {
          resolveCommand: () => {
            throw new Error(`Resolver failed in ${isolatedHome} with throw-secret-value`);
          },
        }),
        antigravity: makeMockAdapter('antigravity', 'agy', {
          listModels: async () => ({ supported: true, models: [{ id: 'gemini-3-pro-high' }] }),
          probeQuota: async () => ({
            adapter: 'antigravity',
            status: 'ok',
            kind: 'quota',
            checkedAt: '2026-06-01T00:00:00.000Z',
            windows: [{ id: '5h', label: '5h', remainingPercent: 92 }],
          }),
        }),
      },
      resolveExecutable: () => '/usr/local/bin/tool',
    });

    const afterTmpEntries = fs
      .readdirSync(os.tmpdir())
      .filter(name => name.startsWith('d2b-codex-probe-'));
    expect(afterTmpEntries).toEqual(beforeTmpEntries);

    const codexQuota = snapshot.quotas?.find(q => q.kind === 'codex');
    expect(codexQuota).toMatchObject({
      status: 'error',
      reason: 'Resolver failed in ~ with [REDACTED]',
    });
    const agyModels = snapshot.models.find(m => m.kind === 'antigravity');
    expect(agyModels?.models.map(m => m.id)).toEqual(['gemini-3-pro-high']);
    expect(snapshot.quotas?.find(q => q.kind === 'antigravity')?.status).toBe('ok');

    const executableThrowSnapshot = await getExogentDiscovery({
      adapterKinds: ['codex', 'antigravity'],
      includeQuota: true,
      refresh: true,
      env: { PATH: isolatedBin, HOME: isolatedHome, CURSOR_API_KEY: 'exec-secret-value' },
      adapters: {
        antigravity: makeMockAdapter('antigravity', 'agy', {
          listModels: async () => ({ supported: true, models: [{ id: 'gemini-3-pro-high' }] }),
          probeQuota: async () => ({
            adapter: 'antigravity',
            status: 'ok',
            kind: 'quota',
            checkedAt: '2026-06-01T00:00:00.000Z',
            windows: [{ id: '5h', label: '5h', remainingPercent: 90 }],
          }),
        }),
      },
      resolveExecutable: cmd => {
        if (cmd === 'codex') {
          throw new Error(`Lookup crash in ${isolatedHome} with exec-secret-value`);
        }
        return '/usr/local/bin/agy';
      },
    });

    const finalTmpEntries = fs
      .readdirSync(os.tmpdir())
      .filter(name => name.startsWith('d2b-codex-probe-'));
    expect(finalTmpEntries).toEqual(beforeTmpEntries);
    expect(executableThrowSnapshot.quotas?.find(q => q.kind === 'codex')).toMatchObject({
      status: 'error',
      reason: 'Lookup crash in ~ with [REDACTED]',
    });
    expect(executableThrowSnapshot.quotas?.find(q => q.kind === 'antigravity')?.status).toBe('ok');
  });

  it('redacts pre-flight credentials even when env secrets rotate mid-probe', async () => {
    const rotatingEnv: NodeJS.ProcessEnv = {
      PATH: isolatedBin,
      HOME: isolatedHome,
      CURSOR_API_KEY: 'pre-rotation-cursor-secret',
    };

    const snapshot = await getExogentDiscovery({
      adapterKinds: ['cursor', 'antigravity'],
      includeQuota: true,
      env: rotatingEnv,
      resolveExecutable: () => '/usr/local/bin/tool',
      adapters: {
        cursor: makeMockAdapter('cursor', 'cursor-agent', {
          listModels: async () => {
            const captured = rotatingEnv.CURSOR_API_KEY;
            await new Promise(resolve => setTimeout(resolve, 15));
            rotatingEnv.CURSOR_API_KEY = 'post-rotation-cursor-secret';
            return {
              supported: true,
              models: [{ id: 'composer-2', label: `Model(${captured}/${rotatingEnv.CURSOR_API_KEY})` }],
            };
          },
          probeQuota: async () => {
            const captured = rotatingEnv.CURSOR_API_KEY;
            await new Promise(resolve => setTimeout(resolve, 20));
            return {
              adapter: 'cursor',
              status: 'ok',
              kind: 'quota',
              checkedAt: '2026-06-01T00:00:00.000Z',
              plan: `Plan(${captured})`,
              windows: [{ id: 'm', label: `Win(${rotatingEnv.CURSOR_API_KEY})`, remainingPercent: 50 }],
            };
          },
        }),
        antigravity: makeMockAdapter('antigravity', 'agy', {
          listModels: async () => ({ supported: true, models: [] }),
          probeQuota: async () => {
            await new Promise(resolve => setTimeout(resolve, 10));
            throw new Error('Failed with pre-rotation-cursor-secret');
          },
        }),
      },
    });

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('pre-rotation-cursor-secret');
    expect(serialized).not.toContain('post-rotation-cursor-secret');
    expect(snapshot.models.find(m => m.kind === 'cursor')?.models[0]?.label).toBe(
      'Model([REDACTED]/[REDACTED])',
    );
    expect(snapshot.quotas?.find(q => q.kind === 'cursor')?.plan).toBe('Plan([REDACTED])');
    expect(snapshot.quotas?.find(q => q.kind === 'antigravity')?.reason).toBe(
      'Failed with [REDACTED]',
    );
  });

  it('includes isolation allowlisted env values and distinguishes omitted vs empty baseEnvKeys', async () => {
    const isoDir = path.join(root, 'iso-digest-profile');
    fs.mkdirSync(isoDir, { recursive: true });

    const allowlistDigestA = exogentDiscoveryScopeKey({
      adapterKinds: ['antigravity'],
      env: { PATH: isolatedBin, TENANT_SLOT_ID: 'slot-alpha' },
      isolation: {
        profileDir: isoDir,
        envAllowlist: ['TENANT_SLOT_ID'],
        disableGlobalMcp: true,
        allowHostAuthFallback: false,
      },
    });
    const allowlistDigestB = exogentDiscoveryScopeKey({
      adapterKinds: ['antigravity'],
      env: { PATH: isolatedBin, TENANT_SLOT_ID: 'slot-beta' },
      isolation: {
        profileDir: isoDir,
        envAllowlist: ['TENANT_SLOT_ID'],
        disableGlobalMcp: true,
        allowHostAuthFallback: false,
      },
    });
    expect(allowlistDigestA).not.toBe(allowlistDigestB);

    const omittedBaseDigest = exogentDiscoveryScopeKey({
      adapterKinds: ['antigravity'],
      env: {},
      isolation: {
        profileDir: isoDir,
        disableGlobalMcp: true,
        allowHostAuthFallback: false,
      },
    });
    const emptyBaseDigest = exogentDiscoveryScopeKey({
      adapterKinds: ['antigravity'],
      env: {},
      isolation: {
        profileDir: isoDir,
        baseEnvKeys: [],
        disableGlobalMcp: true,
        allowHostAuthFallback: false,
      },
    });
    expect(omittedBaseDigest).not.toBe(emptyBaseDigest);

    let listCalls = 0;
    const adapters = {
      antigravity: makeMockAdapter('antigravity', 'agy', {
        listModels: async profile => {
          listCalls += 1;
          return {
            supported: true,
            models: [{ id: `m-${listCalls}-${profile.env?.TENANT_SLOT_ID ?? 'isolated'}` }],
          };
        },
      }),
    };
    await discoverExogentModels({
      adapterKinds: ['antigravity'],
      adapters,
      env: { PATH: isolatedBin, TENANT_SLOT_ID: 'slot-alpha' },
      isolation: {
        profileDir: isoDir,
        envAllowlist: ['TENANT_SLOT_ID'],
        disableGlobalMcp: true,
        allowHostAuthFallback: false,
      },
    });
    await discoverExogentModels({
      adapterKinds: ['antigravity'],
      adapters,
      env: { PATH: isolatedBin, TENANT_SLOT_ID: 'slot-beta' },
      isolation: {
        profileDir: isoDir,
        envAllowlist: ['TENANT_SLOT_ID'],
        disableGlobalMcp: true,
        allowHostAuthFallback: false,
      },
    });
    await discoverExogentModels({
      adapterKinds: ['antigravity'],
      adapters,
      env: { PATH: isolatedBin, TENANT_SLOT_ID: 'slot-beta' },
      isolation: {
        profileDir: isoDir,
        baseEnvKeys: [],
        envAllowlist: ['TENANT_SLOT_ID'],
        disableGlobalMcp: true,
        allowHostAuthFallback: false,
      },
    });
    expect(listCalls).toBe(3);
  });

  it('handles CODEX_HOME pointing to a regular file without ENOTDIR failing discovery', async () => {
    const regularFile = path.join(root, 'codex-regular-file');
    fs.writeFileSync(regularFile, 'not-a-directory', 'utf8');

    const envWithFileCodexHome: NodeJS.ProcessEnv = {
      PATH: isolatedBin,
      HOME: isolatedHome,
      CODEX_HOME: regularFile,
    };

    expect(() =>
      exogentDiscoveryScopeKey({
        env: envWithFileCodexHome,
        includeQuota: true,
      }),
    ).not.toThrow();

    const snapshot = await getExogentDiscovery({
      adapterKinds: ['codex', 'antigravity'],
      includeQuota: true,
      env: envWithFileCodexHome,
      adapters: {
        antigravity: makeMockAdapter('antigravity', 'agy', {
          listModels: async () => ({ supported: true, models: [{ id: 'gemini-3-pro-high' }] }),
          probeQuota: async () => ({
            adapter: 'antigravity',
            status: 'ok',
            kind: 'quota',
            checkedAt: '2026-06-01T00:00:00.000Z',
            windows: [{ id: '5h', label: '5h', remainingPercent: 88 }],
          }),
        }),
      },
    });

    expect(snapshot.enabled).toBe(true);
    expect(snapshot.quotas?.find(q => q.kind === 'codex')?.status).toBe('unavailable');
    expect(snapshot.quotas?.find(q => q.kind === 'antigravity')?.status).toBe('ok');
    expect(snapshot.models.find(m => m.kind === 'antigravity')?.models[0]?.id).toBe(
      'gemini-3-pro-high',
    );
  });

  it('does not repopulate asyncHelpCache when clearExogentDiscoveryCache runs mid-probe', async () => {
    const helpCounterFile = path.join(root, 'help-probe-count.txt');
    fs.writeFileSync(helpCounterFile, '0', 'utf8');
    writeExecutable(
      isolatedBin,
      'opencode',
      [
        `#!${process.execPath}`,
        'const fs = require("node:fs");',
        `const counterPath = ${JSON.stringify(helpCounterFile)};`,
        'const args = process.argv.slice(2);',
        'if (args.includes("--help")) {',
        '  const next = Number(fs.readFileSync(counterPath, "utf8")) + 1;',
        '  fs.writeFileSync(counterPath, String(next));',
        '  setTimeout(() => {',
        '    process.stdout.write("Options:\\n  --standalone  Run without server\\n");',
        '    process.exit(0);',
        '  }, 45);',
        '} else {',
        '  process.stdout.write("openai/gpt-5\\n");',
        '  process.exit(0);',
        '}',
      ].join('\n'),
    );

    const probeEnv: NodeJS.ProcessEnv = { PATH: isolatedBin, HOME: isolatedHome };
    const firstFlight = discoverExogentModels({
      adapterKinds: ['opencode'],
      env: probeEnv,
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    clearExogentDiscoveryCache();
    const firstResult = await firstFlight;
    expect(firstResult[0]?.models.map(m => m.id)).toEqual(['openai/gpt-5']);
    expect(Number(fs.readFileSync(helpCounterFile, 'utf8'))).toBe(1);

    const secondResult = await discoverExogentModels({
      adapterKinds: ['opencode'],
      env: probeEnv,
    });
    expect(secondResult[0]?.models.map(m => m.id)).toEqual(['openai/gpt-5']);
    expect(Number(fs.readFileSync(helpCounterFile, 'utf8'))).toBe(2);
  });
});

describe('HTTP discovery routes, standalone bundle and client state loader', () => {
  it(
    'serves GET /api/discovery, scopes HTTP refresh coalescing by account and enriches GET /api/harnesses',
    async () => {
      const scopeA = exogentDiscoveryScopeKey({
        env: { PATH: isolatedBin, CURSOR_API_KEY: 'acct-1' },
        includeQuota: true,
      });
      const scopeB = exogentDiscoveryScopeKey({
        env: { PATH: isolatedBin, CURSOR_API_KEY: 'acct-2' },
        includeQuota: true,
      });
      expect(scopeA).not.toBe(scopeB);

      const harnessStore = new HarnessStore(root);
      harnessStore.register({
        ...harnessTemplate,
        id: 'cursor',
        displayName: 'Cursor CLI',
        executable: 'cursor-agent',
      });
      harnessStore.register({
        ...harnessTemplate,
        id: 'unrelated-agent',
        displayName: 'Unrelated Agent',
        executable: 'unrelated-agent',
      });

      let probeCalls = 0;
      let activeAccount = 'acct-initial';
      const dynamicEnv: NodeJS.ProcessEnv = {
        PATH: isolatedBin,
        HOME: isolatedHome,
      };
      Object.defineProperty(dynamicEnv, 'CURSOR_API_KEY', {
        enumerable: true,
        get: () => activeAccount,
      });

      let releaseAlpha: (() => void) | undefined;
      const alphaGate = new Promise<void>(resolve => { releaseAlpha = resolve; });
      let betaEntered: (() => void) | undefined;
      const betaStarted = new Promise<void>(resolve => { betaEntered = resolve; });
      const fakeHome = ['', 'Users', 'example'].join('/');
      const discovery = {
        env: dynamicEnv,
        resolveExecutable: (cmd: string) =>
          cmd === 'codex' || cmd === 'agy' || cmd === 'cursor-agent'
            ? `${fakeHome}/bin/${cmd}`
            : undefined,
        adapters: {
          codex: makeMockAdapter('codex', 'codex', {
            listModels: async () => ({
              supported: true,
              models: [{ id: 'gpt-5.3-codex', efforts: ['medium', 'high'] }],
            }),
            probeQuota: async (_profile, options) => {
              const acct = options?.probeEnv?.CURSOR_API_KEY ?? 'none';
              const callNumber = ++probeCalls;
              if (callNumber === 2) {
                await alphaGate;
              } else if (callNumber === 3) {
                betaEntered?.();
              } else {
                await new Promise(resolve => setTimeout(resolve, 25));
              }
              return {
                adapter: 'codex',
                status: 'ok',
                kind: 'quota',
                checkedAt: '2026-06-01T16:00:00.000Z',
                plan: `Plan-${acct}`,
                exhausted: false,
                windows: [{ id: '5h', label: '5h', remainingPercent: 85 - callNumber }],
              };
            },
          }),
          antigravity: makeMockAdapter('antigravity', 'agy', {
            listModels: async () => ({
              supported: true,
              models: [{ id: 'gemini-3-pro-high' }],
            }),
            probeQuota: async () => ({
              adapter: 'antigravity',
              status: 'ok',
              kind: 'quota',
              checkedAt: '2026-06-01T16:00:00.000Z',
              exhausted: false,
              windows: [{ id: 'daily', label: `Daily(${fakeHome}/q)`, remainingPercent: 60 }],
              note: `Config at ${fakeHome}/.agy/settings.json sk-testsecretvalue98765`,
            }),
          }),
          claude: makeMockAdapter('claude', 'claude', {
            listModels: async () => ({ supported: false, models: [], reason: 'Unsupported.' }),
            probeQuota: async () => ({
              adapter: 'claude',
              status: 'needs_auth',
              kind: 'plan_only',
              checkedAt: '2026-06-01T16:00:00.000Z',
              windows: [],
              error: 'Sign in required.',
            }),
          }),
          opencode: makeMockAdapter('opencode', 'opencode', {
            listModels: async () => ({ supported: true, models: [] }),
            probeQuota: async () => ({
              adapter: 'opencode',
              status: 'unavailable',
              kind: 'usage_stats',
              checkedAt: '2026-06-01T16:00:00.000Z',
              windows: [],
              error: 'CLI unavailable.',
            }),
          }),
          cursor: makeMockAdapter('cursor', 'cursor-agent', {
            listModels: async () => ({ supported: true, models: [{ id: 'composer-2' }] }),
            probeQuota: async () => ({
              adapter: 'cursor',
              status: 'ok',
              kind: 'quota',
              checkedAt: '2026-06-01T16:00:00.000Z',
              plan: 'Pro',
              exhausted: false,
              windows: [{ id: 'monthly', label: 'Monthly', remainingPercent: 72 }],
            }),
          }),
        },
      };

      const { server } = createStudioServer(root, { discovery });
      const base = await startServer(server);

      const basicRes = await fetch(`${base}/api/discovery`);
      expect(basicRes.status).toBe(200);
      const basic = (await basicRes.json()) as CatalogResponses['discovery'];
      expect(basic.enabled).toBe(true);
      expect('quotas' in basic).toBe(false);
      expect(probeCalls).toBe(0);

      const quotaRes = await fetch(`${base}/api/discovery?quota=1`);
      expect(quotaRes.status).toBe(200);
      const withQuotaText = await quotaRes.text();
      expect(withQuotaText).not.toContain(fakeHome);
      expect(withQuotaText).not.toContain('sk-testsecretvalue98765');
      expect(withQuotaText).not.toContain('acct-initial');
      expect(probeCalls).toBe(1);

      const plainHarnessesRes = await fetch(`${base}/api/harnesses`);
      expect(plainHarnessesRes.status).toBe(200);
      const plainHarnesses = (await plainHarnessesRes.json()) as CatalogResponses['harness'];
      for (const entry of plainHarnesses.harnesses) {
        expect('quota' in entry).toBe(false);
      }

      const quotaHarnessesRes = await fetch(`${base}/api/harnesses?quota=1`);
      expect(quotaHarnessesRes.status).toBe(200);
      const quotaHarnesses = (await quotaHarnessesRes.json()) as CatalogResponses['harness'];
      expect(probeCalls).toBe(1);
      expect(quotaHarnesses.harnesses.find(h => h.id === 'codex-cli')?.quota).toMatchObject({
        kind: 'codex',
        harnessId: 'codex-cli',
        status: 'ok',
      });
      const unrelatedHarness = quotaHarnesses.harnesses.find(h => h.id === 'unrelated-agent');
      expect(unrelatedHarness && 'quota' in unrelatedHarness).toBe(false);

      activeAccount = 'acct-alpha-secret';
      const sameScopeA = fetch(`${base}/api/discovery?refresh=1&quota=1`).then(r => r.json());
      const sameScopeB = fetch(`${base}/api/discovery?refresh=1&quota=1`).then(r => r.json());
      await new Promise(resolve => setTimeout(resolve, 80));
      activeAccount = 'acct-beta-secret';
      const diffScopeC = fetch(`${base}/api/discovery?refresh=1&quota=1`).then(r => r.json());
      await betaStarted;
      releaseAlpha?.();

      const [resA, resB, resC] = (await Promise.all([
        sameScopeA,
        sameScopeB,
        diffScopeC,
      ])) as CatalogResponses['discovery'][];
      expect(probeCalls).toBe(3);
      expect(resA.quotas?.find(q => q.kind === 'codex')?.windows[0].remainingPercent).toBe(
        resB.quotas?.find(q => q.kind === 'codex')?.windows[0].remainingPercent,
      );
      expect(resC.quotas?.find(q => q.kind === 'codex')?.windows[0].remainingPercent).not.toBe(
        resA.quotas?.find(q => q.kind === 'codex')?.windows[0].remainingPercent,
      );
    },
  );

  it(
    'imports and serves discovery from a promoted standalone release with only zod',
    async () => {
      const bundledCode = fs.readFileSync('dist/core/exogent-discovery.js', 'utf8');
      const specifiers = [
        ...Array.from(bundledCode.matchAll(/\bfrom\s+["']([^"']+)["']/g), m => m[1]),
        ...Array.from(bundledCode.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g), m => m[1]),
      ];
      expect(specifiers.some(s => s.includes('exogent') || s.includes('node_modules'))).toBe(false);
      expect(
        specifiers.every(
          s =>
            s.startsWith('node:') ||
            ['./codex-home.js', './hash.js', './process.js', './public-output.js'].includes(s),
        ),
      ).toBe(true);
      expect(bundledCode).not.toContain('node_modules/exogent');
      expect(bundledCode).not.toContain('@agentclientprotocol');

      const promoted = await promote(root);
      const dir = releasePath(root, promoted.releaseId);
      expect(fs.existsSync(path.join(dir, 'node_modules/zod'))).toBe(true);
      expect(fs.existsSync(path.join(dir, 'node_modules/exogent'))).toBe(false);

      const checkScript = [
        "import { once } from 'node:events';",
        "import { createStudioServer } from './dist/server/index.js';",
        'const dataDir = process.env.D2B_TEST_DATA;',
        'const { server } = createStudioServer(dataDir);',
        "server.listen(0, '127.0.0.1');",
        "await once(server, 'listening');",
        'const port = server.address().port;',
        'const res = await fetch(`http://127.0.0.1:${port}/api/discovery?quota=1`);',
        'const body = await res.json();',
        'server.closeAllConnections();',
        'server.close();',
        'console.log(JSON.stringify({ status: res.status, enabled: body.enabled, count: body.adapters.length }));',
      ].join('\n');

      const dataDir = path.join(root, 'standalone-data');
      fs.mkdirSync(dataDir, { recursive: true });
      const out = execFileSync(
        process.execPath,
        ['--no-global-search-paths', '--input-type=module', '-e', checkScript],
        {
          cwd: dir,
          encoding: 'utf8',
          env: {
            HOME: isolatedHome,
            PATH: isolatedBin,
            TMPDIR: root,
            D2B_TEST_DATA: dataDir,
          },
        },
      );
      expect(JSON.parse(out)).toEqual({ status: 200, enabled: true, count: 5 });
    },
  );

  it(
    'surfaces initial failure state in createDiscoveryLoader, aborts superseded calls and recovers on retry',
    async () => {
      const states: DiscoveryViewState[] = [];
      const signals: AbortSignal[] = [];
      let callCount = 0;
      const slowSecond = Promise.withResolvers<CatalogResponses['discovery']>();

      const loader = createDiscoveryLoader(
        state => states.push({ ...state }),
        async opts => {
          callCount += 1;
          if (opts?.signal) signals.push(opts.signal);
          if (callCount === 1) throw new TypeError('Initial network failure');
          if (callCount === 2) return slowSecond.promise;
          return {
            enabled: true,
            adapters: [],
            models: [],
            quotas: [],
            checkedAt: '2026-06-01T00:00:00.000Z',
          };
        },
      );

      await loader.load(false);
      expect(loader.getState()).toEqual({
        discovery: undefined,
        probing: false,
        failed: true,
      });

      const pendingSecond = loader.load(true);
      expect(loader.getState().probing).toBe(true);
      const third = loader.load(true);
      expect(signals[1]?.aborted).toBe(true);
      await third;
      slowSecond.resolve({
        enabled: false,
        adapters: [],
        models: [],
        checkedAt: '2026-01-01T00:00:00.000Z',
      });
      await pendingSecond;

      expect(loader.getState()).toMatchObject({
        probing: false,
        failed: false,
        discovery: { enabled: true, checkedAt: '2026-06-01T00:00:00.000Z' },
      });
      expect(states.length).toBeGreaterThanOrEqual(4);
      loader.dispose();
    },
  );

  it('builds expected discovery query URLs in fetchDiscovery', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', async (url: string | URL | Request) => {
      requestedUrls.push(String(url));
      return new Response(
        JSON.stringify({
          enabled: true,
          adapters: [],
          models: [],
          quotas: [],
          checkedAt: '2026-06-01T00:00:00.000Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    await fetchDiscovery();
    await fetchDiscovery({ quota: true });
    await fetchDiscovery({ refresh: true, quota: true });
    expect(requestedUrls).toEqual([
      '/api/discovery',
      '/api/discovery?quota=1',
      '/api/discovery?refresh=1&quota=1',
    ]);
  });
});
