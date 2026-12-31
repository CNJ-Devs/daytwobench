import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelRequestError, retryTurn, withBackoffPolicy } from '../src/core/backoff.js';
import {
  ExecutionFaultError,
  isBlockingInfraFault,
  isExecutionFaultError,
  type ExecutionFault,
} from '../src/core/execution-fault.js';
import { git } from '../src/core/git.js';
import type { TurnOptions, TurnResult } from '../src/core/harness.js';
import { emptyUsage } from '../src/core/types.js';
import { comment, createIssue, emptyForge, readForge, updateForge } from '../src/forge/forge-cli.mjs';
import { forgeLayout, provisionForge } from '../src/forge/runtime.js';
import { CodexOwnerOracle, type OracleAskInput } from '../src/oracle/owner-oracle.js';
import { runTaskWithOracleLoop } from '../src/oracle/turn-controller.js';
import { TurnSupervisor } from '../src/oracle/turn-supervisor.js';
import { result } from './bench-fixture.js';

let root: string;
let cwd: string;
let workRoot: string;
let codexHome: string;
let ownerAdrPath: string;

const usage = { ...emptyUsage(), inputTokens: 8, uncachedInputTokens: 8, outputTokens: 2, totalTokens: 10 };
const router = { model: 'router-model', reasoningEffort: 'low', systemPrompt: 'Route blockers.' } as const;
const policy = { maxOuterTurns: 4, onCap: 'stop' as const, maxEnvRecoveryNudges: 2, idleStallMinutes: 0 };
const oracleInput: OracleAskInput = {
  runId: 'run-1',
  armId: 'agent-default',
  taskId: 'task-01',
  turn: 1,
  channel: 'router',
  ticketText: 'Export active accounts.',
  question: 'Should archived accounts be excluded?',
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-execution-fault-')));
  cwd = path.join(root, 'repo');
  workRoot = path.join(root, 'work');
  codexHome = path.join(root, 'codex-home');
  ownerAdrPath = path.join(root, 'knowledge.md');
  fs.mkdirSync(cwd, { recursive: true });
  git(cwd, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(ownerAdrPath, 'ADR-01: Only active accounts appear in monthly exports.');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function baseTurnOptions(): TurnOptions {
  return {
    codexHome,
    cwd,
    model: 'test-model',
    reasoningEffort: 'low',
    sandbox: 'workspace-write',
    prompt: 'Implement the feature.',
    timeoutSec: 60,
  };
}

function fakeBlind(output: unknown, overrides: Partial<TurnResult> = {}) {
  const runner = vi.fn(async (): Promise<TurnResult> => {
    if (output instanceof Error) throw output;
    return {
      ok: true,
      exitCode: 0,
      cancelled: false,
      timedOut: false,
      threadId: 'blind-thread',
      finalMessage: typeof output === 'string' ? output : JSON.stringify(output),
      usage,
      elapsedMs: 1,
      errors: [],
      warnings: [],
      commands: [],
      fileChanges: [],
      rawJsonlPath: null,
      ...overrides,
    };
  });
  return { runner, codexHome, workRoot, ownerAdrPath, model: 'test-owner' };
}

describe('execution-fault helpers', () => {
  it('distinguishes blocking infrastructure faults from cancelled and agent outcomes', () => {
    const quota = new ExecutionFaultError({ category: 'provider_limit', reason: 'quota_exhausted' }, 'Quota exhausted.');
    expect(isExecutionFaultError(quota)).toBe(true);
    expect(isExecutionFaultError(new Error('plain'))).toBe(false);
    expect(isBlockingInfraFault(quota.fault)).toBe(true);
    expect(isBlockingInfraFault({ category: 'infrastructure', reason: 'transport', source: 'oracle' })).toBe(true);
    expect(isBlockingInfraFault({ category: 'cancelled' })).toBe(false);
    expect(isBlockingInfraFault({ category: 'agent_outcome' })).toBe(false);
    expect(isBlockingInfraFault(undefined)).toBe(false);
  });
});

describe('backoff retryTurn typed ExecutionFault propagation', () => {
  it('fast-fails status-less usage limit errors with zero waits and provider_limit/quota_exhausted', async () => {
    const waits: number[] = [];
    const interrupted = vi.fn();
    const runner = vi.fn(async (): Promise<TurnResult> => ({
      ...result(''),
      ok: false,
      exitCode: 1,
      errors: ['You’ve hit your usage limit. Try again at Jan 6th, 2027 9:39 AM.'],
    }));
    let caught: unknown;
    try {
      await withBackoffPolicy({ wait: async ms => { waits.push(ms); } }, () =>
        retryTurn(runner, baseTurnOptions(), interrupted));
    } catch (error) {
      caught = error;
    }
    expect(runner).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([]);
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(isExecutionFaultError(caught)).toBe(true);
    expect((caught as ExecutionFaultError).fault).toEqual({
      category: 'provider_limit',
      reason: 'quota_exhausted',
    });
    expect((caught as ExecutionFaultError).message).toBe('Provider quota exhausted.');
  });

  it('preserves quota_exhausted even when unresumable work occurred before quota depletion', async () => {
    const runner = vi.fn(async (): Promise<TurnResult> => ({
      ...result(''),
      ok: false,
      threadId: null,
      performedWork: true,
      errors: ['You’ve hit your usage limit. Try again later.'],
    }));
    await expect(retryTurn(runner, baseTurnOptions())).rejects.toMatchObject({
      name: 'ExecutionFaultError',
      fault: { category: 'provider_limit', reason: 'quota_exhausted' },
      message: 'Provider quota exhausted.',
    });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('retries transient HTTP 429 three times and throws provider_limit/rate_limited when exhausted', async () => {
    const waits: number[] = [];
    const runner = vi.fn(async (): Promise<TurnResult> => ({
      ...result(''),
      ok: false,
      status: 429,
      errors: ['HTTP 429'],
    }));
    await expect(
      withBackoffPolicy({ random: () => 0.5, wait: async ms => { waits.push(ms); } }, () =>
        retryTurn(runner, baseTurnOptions())),
    ).rejects.toMatchObject({
      name: 'ExecutionFaultError',
      fault: { category: 'provider_limit', reason: 'rate_limited', status: 429 },
      message: 'HTTP 429. Model transport retries exhausted.',
    });
    expect(runner).toHaveBeenCalledTimes(4);
    expect(waits).toEqual([5000, 15000, 45000]);
  });

  it('throws typed infrastructure faults for transport, rejected, protocol, and unconfirmed failures', async () => {
    const run = (turn: Partial<TurnResult>) =>
      withBackoffPolicy({ wait: async () => {} }, () =>
        retryTurn(async () => ({ ...result(''), ok: false, ...turn }), baseTurnOptions()));

    await expect(run({ status: 503 })).rejects.toMatchObject({
      name: 'ExecutionFaultError',
      fault: { category: 'infrastructure', reason: 'transport', status: 503 },
      message: 'HTTP 503. Model transport retries exhausted.',
    });
    await expect(run({ status: 403 })).rejects.toMatchObject({
      name: 'ExecutionFaultError',
      fault: { category: 'infrastructure', reason: 'rejected', status: 403 },
      message: 'HTTP 403. Model request rejected.',
    });
    await expect(run({ protocolError: true })).rejects.toMatchObject({
      name: 'ExecutionFaultError',
      fault: { category: 'infrastructure', reason: 'protocol' },
    });
    await expect(run({ startFailure: 'unconfirmed' })).rejects.toMatchObject({
      name: 'ExecutionFaultError',
      fault: { category: 'infrastructure', reason: 'unconfirmed' },
    });
    await expect(run({ threadId: null, performedWork: true, errors: ['ECONNRESET'] })).rejects.toMatchObject({
      name: 'ExecutionFaultError',
      fault: { category: 'infrastructure', reason: 'unresumable' },
      message: 'Transport interrupted after work began without a resumable session.',
    });
    await expect(run({ finishReason: 'length', status: 422 })).rejects.toBeInstanceOf(ModelRequestError);
  });
});

describe('TurnSupervisor typed ExecutionFault propagation', () => {
  it.each([
    [
      'quota_exhausted',
      '',
      { ok: false, errors: ['You’ve hit your usage limit. Try again later.'] },
      { category: 'provider_limit', reason: 'quota_exhausted' } satisfies ExecutionFault,
      'HTTP 429. Provider quota exhausted.',
    ],
    [
      'rate_limited',
      '',
      { ok: false, status: 429 },
      { category: 'provider_limit', reason: 'rate_limited' } satisfies ExecutionFault,
      'HTTP 429. Provider rate limit reached.',
    ],
    [
      'timed_out',
      '',
      { ok: false, timedOut: true },
      { category: 'infrastructure', reason: 'timeout', source: 'supervisor' } satisfies ExecutionFault,
      'Turn supervisor request timed out.',
    ],
    [
      'transport',
      new ModelRequestError(503),
      {},
      { category: 'infrastructure', reason: 'transport', source: 'supervisor' } satisfies ExecutionFault,
      'Turn supervisor transport failed.',
    ],
  ])('throws ExecutionFaultError on %s', async (_label, output, overrides, expectedFault, expectedMessage) => {
    const blind = fakeBlind(output, overrides);
    const onInvalidUsage = vi.fn();
    let caught: unknown;
    try {
      await new TurnSupervisor({ ...blind, router }).classify({ cwd, message: 'Done.', onInvalidUsage });
    } catch (error) {
      caught = error;
    }
    expect(isExecutionFaultError(caught)).toBe(true);
    expect((caught as ExecutionFaultError).fault).toEqual(expectedFault);
    expect((caught as ExecutionFaultError).message).toBe(expectedMessage);
  });
});

describe('CodexOwnerOracle typed ExecutionFault propagation', () => {
  it.each([
    [
      'quota_exhausted',
      '',
      { ok: false, errors: ['You’ve hit your usage limit. Try again at Jan 6th, 2027 9:39 AM.'] },
      { category: 'provider_limit', reason: 'quota_exhausted' } satisfies ExecutionFault,
      'HTTP 429. Provider quota exhausted.',
    ],
    [
      'rate_limited',
      '',
      { ok: false, status: 429 },
      { category: 'provider_limit', reason: 'rate_limited' } satisfies ExecutionFault,
      'HTTP 429. Provider rate limit reached.',
    ],
    [
      'transport (503)',
      new ModelRequestError(503),
      {},
      { category: 'infrastructure', reason: 'transport', source: 'oracle' } satisfies ExecutionFault,
      'Owner service transport failed.',
    ],
    [
      'timed_out',
      '',
      { ok: false, timedOut: true },
      { category: 'infrastructure', reason: 'timeout', source: 'oracle' } satisfies ExecutionFault,
      'Owner service request timed out.',
    ],
  ])('throws typed ExecutionFaultError on %s and preserves usage', async (_label, output, overrides, expectedFault, expectedMessage) => {
    const blind = fakeBlind(output, overrides);
    const onUsage = vi.fn();
    let caught: unknown;
    try {
      await new CodexOwnerOracle(blind).ask({ ...oracleInput, onUsage });
    } catch (error) {
      caught = error;
    }
    expect(isExecutionFaultError(caught)).toBe(true);
    expect((caught as ExecutionFaultError).fault).toEqual(expectedFault);
    expect((caught as ExecutionFaultError).message).toBe(expectedMessage);
    if (expectedFault.reason !== 'transport') {
      expect(onUsage).toHaveBeenCalledWith(usage);
    }
  });

  it('throws AbortError when cancelled', async () => {
    const blind = fakeBlind('', { ok: false, cancelled: true });
    await expect(new CodexOwnerOracle(blind).ask(oracleInput)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('still returns escalate_to_human on invalid JSON and missing citations', async () => {
    const invalidJson = await new CodexOwnerOracle(fakeBlind('not valid json')).ask(oracleInput);
    expect(invalidJson.decisionClass).toBe('escalate_to_human');

    const missingCitation = await new CodexOwnerOracle(fakeBlind({
      answer: 'Follow ADR-99.',
      citedAdrIds: ['ADR-99'],
      decisionClass: 'explicit_adr',
      confidence: 'high',
      groundedAnswer: null,
    })).ask(oracleInput);
    expect(missingCitation.decisionClass).toBe('escalate_to_human');
  });
});

describe('runTaskWithOracleLoop fault propagation under autoApproveEscalations', () => {
  const oracleFaults: [string, ExecutionFaultError][] = [
    ['quota_exhausted', new ExecutionFaultError({ category: 'provider_limit', reason: 'quota_exhausted' }, 'HTTP 429. Provider quota exhausted.')],
    ['rate_limited', new ExecutionFaultError({ category: 'provider_limit', reason: 'rate_limited' }, 'HTTP 429. Provider rate limit reached.')],
    ['transport', new ExecutionFaultError({ category: 'infrastructure', reason: 'transport', source: 'oracle' }, 'Owner service transport failed.')],
    ['timed_out', new ExecutionFaultError({ category: 'infrastructure', reason: 'timeout', source: 'oracle' }, 'Owner service request timed out.')],
  ];

  it.each(oracleFaults)('does not auto-approve or swallow oracle %s on direct router path', async (_label, faultError) => {
    const outcome = await runTaskWithOracleLoop({
      runId: 'run-1',
      armId: 'agent-default',
      taskId: 'task-01',
      codexHome,
      cwd,
      model: 'test-model',
      reasoningEffort: 'low',
      sandbox: 'workspace-write',
      initialPrompt: 'Implement feature.',
      ticketText: 'Export active accounts.',
      rawJsonlPath: '',
      lastMessagePath: '',
      timeoutSec: 0,
      oracleEnabled: true,
      autoApproveEscalations: true,
      policy,
      supervisor: {
        classify: async () => ({
          intent: 'needs_human_or_owner',
          question: 'Should archived accounts be excluded?',
          usage: emptyUsage(),
        }),
      },
      oracle: {
        ask: async () => { throw faultError; },
      },
      turnRunner: async () => result('Should archived accounts be excluded?'),
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.cancelled).toBe(false);
    expect(outcome.fault).toEqual(faultError.fault);
    expect(outcome.exchanges).toEqual([]);
    expect(outcome.errors[0]).toBe(faultError.message);
  });

  it('propagates oracle ExecutionFaultError on forge_issue path without posting auto_approved', async () => {
    const armDir = path.join(root, 'arm');
    const db = emptyForge();
    createIssue(db, { title: 'Ledger', body: 'Export', labels: ['type:feature', 'status:ready'] });
    provisionForge({ studioRoot: root, runDir: root, armDir, repoDir: cwd }, db);
    const dir = forgeLayout(armDir).root;
    const faultError = new ExecutionFaultError(
      { category: 'infrastructure', reason: 'transport', source: 'oracle' },
      'Owner service transport failed.',
    );

    const outcome = await runTaskWithOracleLoop({
      runId: 'run-1',
      armId: 'agent-default',
      taskId: 'task-01',
      codexHome,
      cwd,
      model: 'test-model',
      reasoningEffort: 'low',
      sandbox: 'workspace-write',
      initialPrompt: 'Implement feature.',
      ticketText: 'Export active accounts.',
      rawJsonlPath: '',
      lastMessagePath: '',
      timeoutSec: 0,
      forge: { root: dir, rework: false },
      oracleEnabled: true,
      autoApproveEscalations: true,
      policy,
      supervisor: {
        classify: async ({ message, forge }) => ({
          intent: forge ? 'needs_human_or_owner' : 'completed',
          question: forge ? message : '',
          usage: emptyUsage(),
        }),
      },
      oracle: {
        ask: async () => { throw faultError; },
      },
      turnRunner: async () => {
        updateForge(dir, store => comment(store.issues[0], 'Should archived accounts be excluded?'));
        return result('Done.');
      },
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.cancelled).toBe(false);
    expect(outcome.fault).toEqual(faultError.fault);
    expect(outcome.exchanges).toEqual([]);
    expect(readForge(dir).issues[0].comments.map(c => c.body)).toEqual(['Should archived accounts be excluded?']);
  });

  it('propagates oracle ExecutionFaultError on native_tool path even if the runner converts rejection to a failed turn', async () => {
    const faultError = new ExecutionFaultError(
      { category: 'provider_limit', reason: 'quota_exhausted' },
      'HTTP 429. Provider quota exhausted.',
    );
    let attempts = 0;
    const outcome = await runTaskWithOracleLoop({
      runId: 'run-1',
      armId: 'agent-default',
      taskId: 'task-01',
      codexHome,
      cwd,
      model: 'test-model',
      reasoningEffort: 'low',
      sandbox: 'workspace-write',
      initialPrompt: 'Implement feature.',
      ticketText: 'Export active accounts.',
      rawJsonlPath: '',
      lastMessagePath: '',
      timeoutSec: 0,
      oracleEnabled: true,
      autoApproveEscalations: true,
      policy,
      supervisor: {
        classify: async () => ({ intent: 'completed', question: '', usage: emptyUsage() }),
      },
      oracle: {
        ask: async () => { throw faultError; },
      },
      turnRunner: async opts => {
        attempts++;
        try {
          await opts.onUserInput!('Should archived accounts be excluded?');
        } catch {
          return { ...result(''), ok: false, errors: ['Could not obtain user input.'] };
        }
        return result('Done.');
      },
    });

    expect(attempts).toBe(1);
    expect(outcome.ok).toBe(false);
    expect(outcome.cancelled).toBe(false);
    expect(outcome.fault).toEqual(faultError.fault);
    expect(outcome.exchanges).toEqual([]);
  });

  it('fails immediately on non-status provider rate limit returned by a custom turnRunner', async () => {
    let attempts = 0;
    const outcome = await runTaskWithOracleLoop({
      runId: 'run-1',
      armId: 'agent-default',
      taskId: 'task-01',
      codexHome,
      cwd,
      model: 'test-model',
      reasoningEffort: 'low',
      sandbox: 'workspace-write',
      initialPrompt: 'Implement feature.',
      ticketText: 'Export active accounts.',
      rawJsonlPath: '',
      lastMessagePath: '',
      timeoutSec: 0,
      oracleEnabled: false,
      policy,
      supervisor: {
        classify: async () => ({ intent: 'completed', question: '', usage: emptyUsage() }),
      },
      oracle: null,
      turnRunner: async () => {
        attempts++;
        return { ...result(''), ok: false, errors: ['Rate limit exceeded'] };
      },
    });

    expect(attempts).toBe(1);
    expect(outcome.ok).toBe(false);
    expect(outcome.fault).toEqual({ category: 'provider_limit', reason: 'rate_limited' });
  });

  it.each([
    [
      'finish_reason',
      new ModelRequestError(undefined, undefined, false, 'length'),
      { category: 'infrastructure', reason: 'finish_reason' } satisfies ExecutionFault,
    ],
    [
      'rejected',
      new ModelRequestError(403),
      { category: 'infrastructure', reason: 'rejected', status: 403 } satisfies ExecutionFault,
    ],
  ])('sets result.fault on ModelRequestError (%s)', async (_label, error, expectedFault) => {
    const outcome = await runTaskWithOracleLoop({
      runId: 'run-1',
      armId: 'agent-default',
      taskId: 'task-01',
      codexHome,
      cwd,
      model: 'test-model',
      reasoningEffort: 'low',
      sandbox: 'workspace-write',
      initialPrompt: 'Implement feature.',
      ticketText: 'Export active accounts.',
      rawJsonlPath: '',
      lastMessagePath: '',
      timeoutSec: 0,
      oracleEnabled: false,
      policy,
      supervisor: {
        classify: async () => ({ intent: 'completed', question: '', usage: emptyUsage() }),
      },
      oracle: null,
      turnRunner: async () => { throw error; },
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.fault).toEqual(expectedFault);
  });
});
