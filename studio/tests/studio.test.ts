import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtureAdapters, bindFixture } from './fixture-workflows.js';
import { ADAPTER_LIST, checkAdapterReadiness } from '../src/adapters/registry.js';
import { createIsolatedCodexHome, extractActiveProviderBlock, redactSecrets } from '../src/core/codex-home.js';
import { commitAllChanges, extractCommitMessage, git, initRepoFromSeed } from '../src/core/git.js';
import { hashBuffer, hashDir, hashFile, hashInspectedFile, verifyDirIntegrity, verifyFileIntegrity } from '../src/core/hash.js';
import { emptyUsage } from '../src/core/types.js';
import { runExamGate } from '../src/gate/exam-gate.js';
import { verifyCitationExists } from '../src/grader/handoff-qa.js';
import { runTaskWithOracleLoop } from '../src/oracle/turn-controller.js';
import { createStudioServer } from '../src/server/index.js';

const STUDIO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-' + prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('codex-home isolation & secret redaction', () => {
  it('extracts only the active provider block and strips MCP/plugins/hooks', () => {
    const sample = `
approval_policy = "on-request"
model_provider = "custom_local"

[mcp_servers.private_tool]
url = "https://secret.example/mcp"

[model_providers.custom_local]
name = "Local"
experimental_bearer_token = "opaque-provider-secret"

[model_providers.other]
name = "Other"
`;
    const extracted = extractActiveProviderBlock(sample);
    expect(extracted.providerName).toBe('custom_local');
    expect(extracted.providerBlock).toContain('name = "Local"');
    expect(extracted.providerBlock).not.toContain('private_tool');
    expect(extracted.providerBlock).not.toContain('Other');

    const fakeSrc = mkTmp('codex-src-');
    const dst = mkTmp('codex-dst-');
    fs.writeFileSync(path.join(fakeSrc, 'config.toml'), sample);
    fs.writeFileSync(path.join(fakeSrc, 'auth.json'), '{"ok":true}');
    const res = createIsolatedCodexHome({
      targetDir: dst,
      model: 'gpt-6.3-astra',
      reasoningEffort: 'persistent',
      sourceCodexHome: fakeSrc,
    });
    expect(res.authLinked).toBe(true);
    const cfg = fs.readFileSync(path.join(dst, 'config.toml'), 'utf8');
    expect(cfg).toContain('model_reasoning_effort = "persistent"');
    expect(cfg).toContain('approval_policy = "never"');
    expect(cfg).not.toContain('mcp_servers');
  });

  it('redacts tokens and bearer strings', () => {
    const out = redactSecrets('experimental_bearer_token = "opaque-token-fixture" Authorization: Bearer xyz.123');
    expect(out).not.toContain('opaque-token-fixture');
    expect(out).not.toContain('xyz.123');
    expect(out).toContain('[REDACTED]');
  });
});

describe('hash & full-object binIntegrity', () => {
  it('returns full SHA-256 objects and rejects tampered files', () => {
    const dir = mkTmp('hash-test-');
    const file = path.join(dir, 'bin.txt');
    fs.writeFileSync(file, 'hello world');
    const ok = verifyFileIntegrity(file, hashDir(dir) ? verifyFileIntegrity(file, '').expectedSha256 : '');
    const actualSha = ok.actualSha256;
    const match = verifyFileIntegrity(file, actualSha);
    expect(match.matched).toBe(true);
    expect(typeof match.expectedSha256).toBe('string');
    expect(typeof match.actualSha256).toBe('string');
    expect(match.checkedAt).toBeTruthy();

    fs.writeFileSync(file, 'tampered!');
    const fail = verifyFileIntegrity(file, actualSha);
    expect(fail.matched).toBe(false);
    expect(fail.actualSha256).not.toBe(actualSha);
  });

  it('hashes installed files across blocks and rejects a different file at a previously inspected path', () => {
    const dir = mkTmp('file-digest-');
    const executable = path.join(dir, 'program');
    const alias = path.join(dir, 'installed');
    const contents = Buffer.alloc(320 * 1024 + 3, 0x8f);
    fs.writeFileSync(executable, contents);
    fs.linkSync(executable, alias);
    const expected = fs.statSync(alias);
    expect(hashInspectedFile(alias, expected)).toBe(hashBuffer(contents));
    fs.unlinkSync(alias);
    fs.writeFileSync(alias, contents);
    expect(() => hashInspectedFile(alias, expected)).toThrow(/changed/);
    fs.unlinkSync(alias);
    fs.symlinkSync(executable, alias);
    expect(() => hashFile(alias)).toThrow();
    expect(hashFile(executable)).toBe(hashBuffer(contents));
  });

  it('verifies directory digests deterministically', () => {
    const dir = mkTmp('dir-hash-');
    fs.writeFileSync(path.join(dir, 'a.txt'), '1');
    fs.writeFileSync(path.join(dir, 'b.txt'), '2');
    const digest = hashDir(dir);
    expect(verifyDirIntegrity(dir, digest).matched).toBe(true);
    fs.writeFileSync(path.join(dir, 'b.txt'), '3');
    expect(verifyDirIntegrity(dir, digest).matched).toBe(false);
  });
});

describe('offline adapter provisioning & integrity', () => {
  it('provisions the control and every installed pack, and reports absent packs as unavailable', async () => {
    const local = mkTmp('adapter-input-');
    bindFixture(local);
    const seedDir = path.join(STUDIO_ROOT, 'tracks', 'mini-oracle-ts', 'seed');
    expect(ADAPTER_LIST.map(a => a.id)).toEqual(['agent-default']);
    expect(fixtureAdapters()).toHaveLength(5);
    for (const adapter of fixtureAdapters()) {
      const meta = await checkAdapterReadiness(local, adapter);
      const builtin = adapter.id === 'agent-default';
      expect(meta.ready, adapter.id).toBe(true);
      const runDir = mkTmp(`adapter-${adapter.id}-`);
      const armDir = path.join(runDir, 'arm');
      const repoDir = path.join(armDir, 'repo');
      initRepoFromSeed(seedDir, repoDir);
      const ctx = { studioRoot: local, runDir, armDir, repoDir };
      const prov = await adapter.provision(ctx);
      if (!builtin) expect(prov.integrity.length).toBeGreaterThan(0);
      expect(prov.integrity.every((o) => o.matched)).toBe(true);
      const after = adapter.verifyIntegrity(ctx);
      if (!builtin) expect(after.length).toBeGreaterThan(0);
      expect(after.every((o) => o.matched)).toBe(true);
    }
  });
});

describe('OwnerOracle turn controller', () => {
  it('routes a natural question to the owner and resumes the same thread to completion', async () => {
    const dir = mkTmp('oracle-loop-');
    const seenThreads: Array<string | null | undefined> = [];
    const asked: string[] = [];

    const result = await runTaskWithOracleLoop({
      runId: 'test-run',
      armId: 'fixture-alpha',
      taskId: 'task-02',
      codexHome: dir,
      cwd: dir,
      model: 'gpt-6.3-astra',
      reasoningEffort: 'persistent',
      sandbox: 'workspace-write',
      initialPrompt: 'Do task 02',
      ticketText: 'Confirm imported account handling',
      rawJsonlPath: path.join(dir, 'raw.jsonl'),
      lastMessagePath: path.join(dir, 'last.md'),
      timeoutSec: 30,
      oracleEnabled: true,
      policy: { maxOuterTurns: 3, onCap: 'graceful_wrapup', maxEnvRecoveryNudges: 1, idleStallMinutes: 0 },
      supervisor: { async classify({ message }) {
        return message.endsWith('?')
          ? { intent: 'needs_human_or_owner', question: message, usage: emptyUsage() }
          : { intent: 'completed', question: '', usage: emptyUsage() };
      } },
      oracle: {
        async ask(input) {
          asked.push(input.question);
          return {
            answer: 'Exclude surcharge on imported entries and set imported: true.',
            citedAdrIds: ['ADR-02'],
            decisionClass: 'explicit_adr',
            confidence: 'high',
            usage: { ...emptyUsage(), inputTokens: 100, uncachedInputTokens: 100, outputTokens: 20, totalTokens: 120 },
            elapsedMs: 12,
          };
        },
      },
      turnRunner: async (opts) => {
        seenThreads.push(opts.resumeThreadId);
        if (!opts.resumeThreadId) {
          return {
            ok: true,
            exitCode: 0,
            timedOut: false,
            cancelled: false,
            threadId: 'thread-abc',
            finalMessage: 'Should imported entries incur the 150 cent Acme fee?',
            usage: { ...emptyUsage(), inputTokens: 200, uncachedInputTokens: 200, outputTokens: 30, totalTokens: 230 },
            elapsedMs: 50,
            warnings: [],
            errors: [],
            commands: [],
            fileChanges: [],
            rawJsonlPath: null,
          };
        }
        expect(opts.prompt).toContain('ADR-02');
        return {
          ok: true,
          exitCode: 0,
          timedOut: false,
          cancelled: false,
          threadId: 'thread-abc',
          finalMessage: 'Implemented and verified.',
          usage: { ...emptyUsage(), inputTokens: 150, uncachedInputTokens: 150, outputTokens: 40, totalTokens: 190 },
          elapsedMs: 40,
          warnings: [],
          errors: [],
          commands: [],
          fileChanges: [],
          rawJsonlPath: null,
        };
      },
    });

    expect(result.ok).toBe(true);
    expect(result.turns).toBe(2);
    expect(result.oracleTurns).toBe(1);
    expect(seenThreads).toEqual([null, 'thread-abc']);
    expect(asked[0]).toContain('150 cent');
    expect(result.exchanges[0].citedAdrIds).toEqual(['ADR-02']);
    expect(result.usage.totalTokens).toBe(420);
    expect(result.oracleUsage.totalTokens).toBe(120);
  });
});

describe('exam-gate & citation verifier', () => {
  it('passes deterministic gate on the portable mini-oracle-ts example', async () => {
    const trackDir = path.join(STUDIO_ROOT, 'tracks', 'mini-oracle-ts');
    const report = await runExamGate(trackDir, { skipLlmGate: true });
    expect(report.status).toBe('PASS');
    expect(report.checks.find((c) => c.id === 'cleanup-selftest')?.status).toBe('PASS');
    expect(report.checks.find((c) => c.id === 'blind-leak')?.status).toBe('PASS');
    expect(report.checks.find((c) => c.id === 'handoff-qa-rubric')?.status).toBe('PASS');
  });

  it('blocks tracks with blind leaks or regex-only Collaborative Comprehension', async () => {
    const dir = mkTmp('bad-track-');
    fs.mkdirSync(path.join(dir, 'seed'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'graders'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'owner-adr.md'), '# ADR');
    fs.writeFileSync(path.join(dir, 'seed', 'index.js'), 'const x = "LEAK_ME";\n');
    fs.writeFileSync(path.join(dir, 'tasks', 'task-01.md'), '# Task 1');
    fs.writeFileSync(path.join(dir, 'graders', 'assertions.mjs'), 'export function runTaskAssertions() { return []; }');
    fs.writeFileSync(path.join(dir, 'graders', 'faults.mjs'), 'export function runFaultInjection() { return []; }');
    fs.writeFileSync(path.join(dir, 'graders', 'handoff-qa.json'), JSON.stringify([{ id: 'Q1', question: 'q', regex: 'foo' }]));
    fs.writeFileSync(
      path.join(dir, 'exam.json'),
      JSON.stringify({
        schemaVersion: 1,
        trackId: 'bad',
        trackVersion: '0.1.0',
        title: 'Bad',
        kind: 'brownfield',
        language: 'js',
        verifyCommands: ['echo ok'],
        testCommand: 'echo ok',
        tasks: [{ id: 'task-01', order: 1, title: 'T1', file: 'tasks/task-01.md' }],
        graders: {
          assertionsScript: 'graders/assertions.mjs',
          faultsScript: 'graders/faults.mjs',
          handoffQaFile: 'graders/handoff-qa.json',
        },
        blindLeakTokens: ['LEAK_ME'],
      }),
    );
    const report = await runExamGate(dir, { skipLlmGate: true });
    expect(report.status).toBe('BLOCKED');
    expect(report.checks.find((c) => c.id === 'blind-leak')?.status).toBe('FAIL');
    expect(report.checks.find((c) => c.id === 'handoff-qa-rubric')?.status).toBe('FAIL');
  });

  it('rejects directory citations and commits outside the evaluated mainline', () => {
    const seed = mkTmp('citation-source-'), repo = mkTmp('citation-main-');
    fs.mkdirSync(path.join(seed, 'src'));
    fs.writeFileSync(path.join(seed, 'src/file'), 'delivered\n');
    const base = initRepoFromSeed(seed, repo);
    git(repo, ['switch', '-c', 'failed-task']);
    fs.writeFileSync(path.join(repo, 'src/file'), 'future\n');
    const failed = commitAllChanges(repo, 'unmerged work');
    git(repo, ['switch', 'main']);
    for (const ref of [base + ':src/', base + ':src\\', 'src/file/', 'src/file\\', failed, failed.slice(0, 9),
      failed + ':src/file#future', 'failed-task:src/file', base + ':src//file']) {
      expect.soft(verifyCitationExists(repo, ref), ref).toBe(false);
    }
    expect(verifyCitationExists(repo, base + ':src/file#delivered')).toBe(true);
  });

  it('resolves commit and file citations against the named Git object without exposing Git metadata', () => {
    const seed = mkTmp('citation-seed-'), repo = mkTmp('citation-repo-');
    const file = 'src/app.mjs';
    fs.mkdirSync(path.join(seed, 'src'));
    fs.writeFileSync(path.join(seed, file), 'first\nhistorical\n');
    const first = initRepoFromSeed(seed, repo);
    fs.writeFileSync(path.join(repo, file), 'current\n');
    const head = commitAllChanges(repo, 'change the answer');
    git(repo, ['replace', first, head]);
    expect(verifyCitationExists(path.join(repo, 'src'), first)).toBe(false);
    for (const ref of [first, first.slice(0, 8), head, first + ':' + file + '#historical', first + ':' + file + ':2',
      'HEAD~1:' + file + '#L2', head + ':' + file + '#current']) {
      expect(verifyCitationExists(repo, ref), ref).toBe(true);
    }
    for (const ref of ['deadbeef', 'deadbeef:' + file, first + ':' + file + '#current', head + ':' + file + ':2',
      '.git/HEAD', '.GIT/config', first + ':.git/config', first + ':src', git(repo, ['rev-parse', 'HEAD:' + file])]) {
      expect(verifyCitationExists(repo, ref), ref).toBe(false);
    }
  });

  it('verifies file, line, and symbol citations accurately', () => {
    const repo = mkTmp('cite-test-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'line1\nexport function postBatch() {}\nline3\n');
    expect(verifyCitationExists(repo, 'src/app.mjs:2')).toBe(true);
    expect(verifyCitationExists(repo, 'src/app.mjs#postBatch')).toBe(true);
    expect(verifyCitationExists(repo, 'abc1234:src/app.mjs#postBatch')).toBe(false);
    expect(verifyCitationExists(repo, 'src/app.mjs#doesNotExist')).toBe(false);
    expect(verifyCitationExists(repo, 'src/app.mjs:999')).toBe(false);
    expect(verifyCitationExists(repo, '../etc/passwd')).toBe(false);
    for (const suffix of [':1-3', '#L1-L3', '#L2-3', ':2:1', ':2#postBatch']) {
      expect(verifyCitationExists(repo, 'src/app.mjs' + suffix), suffix).toBe(true);
    }
    for (const suffix of [':3-2', ':2-999', ':abc', ':0', ':1:0', '#L0', '#L3-L2', '#L1-L999', '#L4', '#']) {
      expect(verifyCitationExists(repo, 'src/app.mjs' + suffix), suffix).toBe(false);
    }
    const ref = 'a'.repeat(64);
    expect(verifyCitationExists(repo, ref + ':src/app.mjs#L1')).toBe(false);
    for (let size = 41; size < 64; size++) {
      expect(verifyCitationExists(repo, ref.slice(0, size) + ':src/app.mjs#L1')).toBe(false);
    }
    fs.symlinkSync(path.join(repo, 'src'), path.join(repo, 'alias'));
    expect(verifyCitationExists(repo, 'alias/app.mjs:1')).toBe(false);
    expect(verifyCitationExists(repo, path.join(repo, 'src/app.mjs'))).toBe(false);
  });
});

describe('parent-managed git commits & COMMIT_MESSAGE extraction', () => {
  it('extracts plain/fenced COMMIT_MESSAGE blocks preserving trailers and falls back cleanly', () => {
    const plain = `Done.\nCOMMIT_MESSAGE:\nfeat: add batch\n\nWhat: add postBatch\nWhy: idempotency\nRefs: None\nTASK_COMPLETE`;
    expect(extractCommitMessage(plain, 'fallback')).toBe('feat: add batch\n\nWhat: add postBatch\nWhy: idempotency\nRefs: None');

    const fenced = `All green.\nCOMMIT_MESSAGE:\n\`\`\`text\nchore: init\n\nWhat: setup\nWhy: onboarding\nRefs: None\n\`\`\`\n\nTASK_COMPLETE`;
    expect(extractCommitMessage(fenced, 'fallback')).toBe('chore: init\n\nWhat: setup\nWhy: onboarding\nRefs: None');

    expect(extractCommitMessage('Done.\nTASK_COMPLETE', 'fallback msg')).toBe('fallback msg');
  });

  it('commits dirty working trees deterministically and skips empty commits unless allowed', () => {
    const repo = mkTmp('git-commit-');
    const seed = path.join(STUDIO_ROOT, 'tracks', 'mini-oracle-ts', 'seed');
    const base = initRepoFromSeed(seed, repo);
    expect(commitAllChanges(repo, 'noop', false)).toBe(base);
    const emptySha = commitAllChanges(repo, 'chore: onboarding empty', true);
    expect(emptySha).not.toBe(base);
    fs.writeFileSync(path.join(repo, 'NEW.txt'), 'hello\n');
    const featSha = commitAllChanges(repo, 'feat: add file\n\nWhat: NEW.txt\nWhy: test\nRefs: None', false);
    expect(featSha).not.toBe(emptySha);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('');
  });
});

describe('HTTP server API routes', () => {
  it('serves health, adapters and tracks safely', async () => {
    const { server } = createStudioServer(STUDIO_ROOT, { tracksDir: path.join(STUDIO_ROOT, 'tracks') });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      const health = await fetch(`${base}/api/health`).then((r) => r.json());
      expect(health.ok).toBe(true);
      const adapters = await fetch(`${base}/api/adapters`).then((r) => r.json());
      expect(adapters.adapters.map((a: any) => a.id)).toEqual(['agent-default']);
      const tracks = await fetch(`${base}/api/tracks`).then((r) => r.json());
      expect(tracks.tracks.some((t: any) => t.trackId === 'mini-oracle-ts')).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

it('checks a citation symbol inside its line span and rejects conflicting anchors', () => {
  const repo = mkTmp('combined-citations-');
  fs.writeFileSync(path.join(repo, 'app.mjs'), 'const other = 1;\nexport function postBatch() {}\n');
  for (const suffix of [':2#postBatch', ':1-2#postBatch', ':02#L2-L2']) {
    expect(verifyCitationExists(repo, 'app.mjs' + suffix)).toBe(true);
  }
  for (const suffix of [':1#postBatch', ':1#L2', ':1-2#L2']) {
    expect.soft(verifyCitationExists(repo, 'app.mjs' + suffix)).toBe(false);
  }
});

it('accepts only whole symbol citations including dollar and underscore boundaries', () => {
  const repo = mkTmp('cite-symbol-');
  fs.writeFileSync(path.join(repo, 'entry.mjs'), 'function postEntry() {}\nconst $fee_total = 0;\n');
  for (const symbol of ['postEnt', 'ostEntr', 'fee_total', '$fee', 'total'])
    expect.soft(verifyCitationExists(repo, 'entry.mjs#' + symbol)).toBe(false);
  expect(verifyCitationExists(repo, './entry.mjs#postEntry')).toBe(true);
  expect(verifyCitationExists(repo, 'entry.mjs:2#$fee_total')).toBe(true);
});

it.each(['postEntry', '数'])('rejects an embedded Unicode symbol fragment %s', symbol => {
  const repo = mkTmp('cite-word-');
  fs.writeFileSync(path.join(repo, 'entry.mjs'), 'const 前postEntry = 数值;');
  expect(verifyCitationExists(repo, 'entry.mjs#' + symbol)).toBe(false);
  expect(verifyCitationExists(repo, 'entry.mjs#前postEntry')).toBe(true);
});

it.each(['ostEntry(', '('])('rejects punctuation fragments in handoff symbol citations %s', label => {
  const repo = mkTmp('cite-fragment-');
  fs.writeFileSync(path.join(repo, 'entry.mjs'), 'function postEntry() {}\n');
  expect(verifyCitationExists(repo, 'entry.mjs#' + label)).toBe(false);
  expect(verifyCitationExists(repo, 'entry.mjs#postEntry')).toBe(true);
});

describe('Cycle L web-server regression checks', () => {
  it('allows individual retry on a healthy failed arm when a sibling arm has a non-rework integrity failure (S5 P2-3)', async () => {
    const progress = await import('../src/core/run-progress.js') as typeof import('../src/core/run-progress.js') & {
      canRetryArm?: (run: unknown, armId: string) => boolean;
    };
    const empty = { inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
    const state = {
      runId: 'run-p2-3',
      status: 'failed',
      gateStatus: 'PASS',
      hasVerdict: false,
      optionalChecks: { rework: 'skipped', handoffQa: 'skipped' },
      integrityFailures: ['a/task-01: protected path changed'],
      config: { skipGate: false, arms: ['a', 'b'], model: 'gpt-6.3-astra', concurrency: 2, idleStallMinutes: 5 },
      arms: {
        a: { armId: 'a', displayName: 'Arm A', paradigm: 'direct', status: 'failed', onboarding: { status: 'passed', elapsedMs: 1, usage: empty }, tasks: [], error: 'integrity' },
        b: { armId: 'b', displayName: 'Arm B', paradigm: 'direct', status: 'failed', onboarding: { status: 'passed', elapsedMs: 1, usage: empty }, tasks: [], error: 'timeout' },
      },
    };
    expect(typeof progress.canRetryArm).toBe('function');
    expect(progress.requiresFullRetry(state as never)).toBe(true);
    expect(progress.requiresFullRetry(state as never, 'a')).toBe(true);
    expect(progress.requiresFullRetry(state as never, 'b')).toBe(false);
    expect(progress.canRetryArm!(state, 'a')).toBe(false);
    expect(progress.canRetryArm!(state, 'b')).toBe(true);

    // Sibling rework integrity failure blocks individual retry on arm b.
    const reworkDamaged = { ...state, integrityFailures: [], arms: { ...state.arms, a: { ...state.arms.a, reworkIntegrityFailure: true } } };
    expect(progress.canRetryArm!(reworkDamaged, 'b')).toBe(false);
  });

  it('preserves delivery progress counts and suppresses false inactivity warnings during rework (S5 P2-4)', async () => {
    const { runProgress } = await import('../src/core/run-progress.js');
    const { estimateRun } = await import('../src/core/run-cost.js');
    const empty = { inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
    const stale = new Date(Date.now() - 10 * 60_000).toISOString();
    const makeRun = (status: 'passed' | 'waiting_oracle' | 'awaiting_human') => ({
      runId: 'run-p2-4',
      status: 'grading',
      createdAt: stale,
      trackId: 'mini-oracle-ts',
      trackVersion: '0.1.0',
      trackDigest: 'a'.repeat(64),
      gateStatus: 'PASS',
      hasVerdict: false,
      isolationMode: 'seatbelt',
      optionalChecks: { rework: 'pending', handoffQa: 'skipped' },
      profile: { id: 'strict-po', name: 'Strict PO', owner: { model: 'm' }, router: { model: 'm' }, loopPolicy: {} },
      config: { skipGate: false, arms: ['agent-default'], model: 'gpt-6.3-astra', concurrency: 1, idleStallMinutes: 5 },
      arms: {
        'agent-default': {
          armId: 'agent-default',
          displayName: 'Agent Default',
          paradigm: 'direct',
          status: 'completed',
          startedAt: stale,
          finishedAt: stale,
          repoDir: '/tmp/unused',
          error: null,
          onboarding: { status: 'passed', elapsedMs: 1000, usage: empty, lastActivityAt: stale },
          tasks: [{
            taskId: 'task-01', order: 1, title: 'First task', status, postCommit: 'b'.repeat(40),
            elapsedMs: 1000, usage: empty, lastActivityAt: stale, startedAt: stale, finishedAt: stale,
            ...(status === 'awaiting_human' ? {
              pendingQuestion: { id: '00000000-0000-4000-8000-000000000001', phase: 'rework', source: 'router', question: 'Clarify?', timestamp: stale },
            } : {}),
          }],
        },
      },
    });
    for (const status of ['passed', 'waiting_oracle', 'awaiting_human', 'passed'] as const) {
      const run = makeRun(status) as never;
      const summary = runProgress(run, 'http://127.0.0.1:4189', true);
      expect(summary.progress.passed, status).toBe(1);
      expect(summary.progress.finished, status).toBe(1);
      const est = estimateRun(run, Date.now());
      expect(est.activity.some(a => a.warning), status).toBe(false);
    }
  });

  it('rejects saving an edited masked epoch title while preserving an exact masked echo (S5 P2-5)', async () => {
    const { SetEditor } = await import('../src/core/set-editor.js');
    const studioRoot = fs.realpathSync(mkTmp('set-editor-p2-5-'));
    const mounted = path.join(studioRoot, 'tracks');
    const customDir = path.join(mounted, 'custom', 'masked-epoch');
    fs.mkdirSync(path.join(customDir, 'seed'), { recursive: true });
    fs.mkdirSync(path.join(customDir, 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(customDir, 'seed/README.md'), '# Seed\n');
    fs.writeFileSync(path.join(customDir, 'tasks/task-01.md'), '# Task 1\n\nImplement the feature.\n');
    const secretEpoch = 'Bearer aB1234.cD-456';
    const manifest = {
      schemaVersion: 1,
      trackId: 'masked-epoch',
      trackVersion: '0.1.0',
      title: 'Masked epoch set',
      kind: 'greenfield',
      language: 'js',
      verifyCommands: ['echo ok'],
      testCommand: 'echo ok',
      epochs: [{ id: 'epoch-1', title: secretEpoch, taskIds: ['task-01'] }],
      tasks: [{ id: 'task-01', order: 1, title: 'Task 1', file: 'tasks/task-01.md' }],
      graders: {},
    };
    fs.writeFileSync(path.join(customDir, 'exam.json'), JSON.stringify(manifest, null, 2) + '\n');
    const editor = new SetEditor(studioRoot, mounted, () => false, () => false);
    const loaded = editor.read('masked-epoch');

    // Editing the masked epoch title to include "[REDACTED]" must be rejected.
    await expect(editor.write({
      ...loaded,
      tasks: loaded.tasks.map(t => ({ ...t, epoch: 'Bearer [REDACTED] v2' })),
    }, 'masked-epoch')).rejects.toThrow(/masked content|REDACTED/i);

    // Exact masked echo must preserve the original epoch title.
    const saved = await editor.write({
      ...loaded,
      title: 'Masked epoch set updated',
      tasks: loaded.tasks.map(t => ({ ...t, epoch: 'Bearer [REDACTED]' })),
    }, 'masked-epoch');
    expect(saved.epochs?.[0].title).toBe(secretEpoch);
  });

  it('rejects saved runs with malformed arm fields in RunStore.loadState (S5 P2-6)', async () => {
    const { RunStore } = await import('../src/core/store.js');
    const runsRoot = mkTmp('store-p2-6-');
    const store = new RunStore(runsRoot);
    const runId = 'run-p2-6';
    const runDir = path.join(runsRoot, runId);
    fs.mkdirSync(path.join(runDir, 'arms', 'agent-default', 'repo'), { recursive: true });
    const empty = { inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
    const valid = {
      runId,
      status: 'completed',
      createdAt: new Date().toISOString(),
      trackId: 'mini-oracle-ts',
      trackVersion: '0.1.0',
      trackDigest: 'a'.repeat(64),
      optionalChecks: { rework: 'skipped', handoffQa: 'skipped' },
      profile: { id: 'strict-po', name: 'Strict PO', owner: { model: 'm' }, router: { model: 'm' }, loopPolicy: {} },
      config: { arms: ['agent-default'], model: 'gpt-6.3-astra' },
      arms: {
        'agent-default': {
          armId: 'agent-default',
          displayName: 'Agent Default',
          paradigm: 'direct',
          status: 'completed',
          onboarding: { status: 'passed', elapsedMs: 0, usage: empty },
          tasks: [{ taskId: 'task-01', title: 'Task 1', status: 'passed', elapsedMs: 0, usage: empty }],
        },
      },
    };
    const save = (data: unknown) => fs.writeFileSync(path.join(runDir, 'state.json'), JSON.stringify(data));
    save(valid);
    expect(store.loadState(runId)?.arms['agent-default'].displayName).toBe('Agent Default');

    for (const badDisplayName of [undefined, null, 42, '', '   ']) {
      const broken = structuredClone(valid) as Record<string, any>;
      if (badDisplayName === undefined) delete broken.arms['agent-default'].displayName;
      else broken.arms['agent-default'].displayName = badDisplayName;
      save(broken);
      expect(store.loadState(runId), String(badDisplayName)).toBeNull();
    }

    for (const patch of [
      (s: Record<string, any>) => { delete s.arms['agent-default'].status; },
      (s: Record<string, any>) => { delete s.arms['agent-default'].paradigm; },
      (s: Record<string, any>) => { delete s.arms['agent-default'].tasks[0].title; },
      (s: Record<string, any>) => { delete s.arms['agent-default'].tasks[0].status; },
    ]) {
      const broken = structuredClone(valid) as Record<string, any>;
      patch(broken);
      save(broken);
      expect(store.loadState(runId)).toBeNull();
    }
  });
});
