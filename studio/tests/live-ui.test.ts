import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, expect, test } from 'vitest';
import { emptyUsage, type OracleExchange, type RunState } from '../src/core/types.js';
import { liveMetrics } from '../web/src/lib/live-metrics.js';
import { runRevision } from '../web/src/lib/client.js';
import { filterRuns, runStatuses } from '../web/src/lib/runs.js';
import { makeTrack, runInput, ScriptedCodex } from './bench-fixture.js';

let sample: RunState;
beforeAll(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-live-ui-'));
  try {
    makeTrack(root, 3);
    sample = new ScriptedCodex().studio(root).createRun(runInput);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('active runs precede blocked runs and the picker retains exactly one current run', () => {
  const blocked: RunState = { ...sample, runId: 'stopped', gateStatus: 'BLOCKED', status: 'failed' };
  const running: RunState = { ...sample, runId: 'running', status: 'running', trackId: 'other' };
  const grading: RunState = { ...sample, runId: 'grading', status: 'grading' };
  const runs = [blocked, running, grading];
  expect(filterRuns(runs, 'all', '')).toEqual([running, grading, blocked]);
  expect(runs[0]).toBe(blocked);
  expect(filterRuns(runs, 'active', ' OTHER ')).toEqual([running]);
  expect(filterRuns(runs, 'blocked', '', running)).toEqual([running, blocked]);
  expect(filterRuns(runs, 'grading', '', grading)).toEqual([grading]);
  expect(filterRuns([], 'all', '', running)).toEqual([running]);
  expect(filterRuns(runs, 'all', 'unlisted')).toEqual([]);
});

test('live metrics preserve task denominators and count only recorded delivery usage and owner questions', () => {
  const state = structuredClone(sample);
  expect(liveMetrics({ ...state, arms: {} })).toEqual([]);
  expect(liveMetrics(state)[0].questions).toBeUndefined();
  const arm = state.arms['agent-default'];
  const peer = structuredClone(arm);
  peer.armId = 'peer';
  state.arms.peer = peer;
  state.status = 'running';
  arm.status = 'running';
  arm.onboarding.elapsedMs = 300;
  arm.onboarding.usage.totalTokens = 10;
  const [first, second] = arm.tasks;
  first.status = 'passed';
  first.usage.totalTokens = 20;
  first.routerUsage = { ...emptyUsage(), totalTokens: 3 };
  first.oracleUsage.totalTokens = 5;
  first.elapsedMs = 1100;
  second.status = 'waiting_oracle';
  const entry: OracleExchange = {
    runId: state.runId, armId: arm.armId, taskId: first.taskId, timestamp: state.createdAt,
    turn: 1, channel: 'router', question: 'Which account?', answer: 'Active', decisionClass: 'scope_boundary',
    citedAdrIds: [], confidence: 'high', usage: emptyUsage(), elapsedMs: 1,
  };
  const rows = liveMetrics(state, [entry, { ...entry, localOnly: true },
    { ...entry, channel: 'human', decisionClass: 'human_reply' }, { ...entry, channel: 'native_tool' }]);
  expect(rows).toEqual([
    { id: arm.armId, status: 'running', passed: 1, total: 3, tokens: 38, elapsed: 1400, questions: 2 },
    { id: 'peer', status: 'pending', passed: 0, total: 3, tokens: 0, elapsed: 0, questions: 0 },
  ]);
  state.status = 'grading';
  arm.status = 'completed';
  expect(liveMetrics(state, [])[0]).toMatchObject({ passed: 2, total: 3, questions: 0 });
});

test('paused runs stay filterable and refresh as a single arm progresses', () => {
  const state = structuredClone(sample);
  const arm = state.arms['agent-default'];
  state.status = arm.status = 'paused';
  state.pauseReason = arm.pauseReason = 'operator';
  state.arms.peer = { ...structuredClone(arm), armId: 'peer' };
  expect(runStatuses).toContain('paused');
  expect(filterRuns([sample, state], 'paused', '')).toEqual([state]);
  const paused = runRevision(state);
  expect(runRevision(structuredClone(state))).toBe(paused);
  arm.tasks[0].status = 'passed';
  const progressed = runRevision(state);
  expect(progressed).not.toBe(paused);
  arm.status = 'completed';
  expect(runRevision(state)).not.toBe(progressed);
  expect(liveMetrics(state)[1]).toMatchObject({ status: 'paused', pauseReason: 'operator' });
});

test.each([-1000, NaN, Infinity])('invalid stage time %s cannot produce an invalid comparison bar', elapsed => {
  const state = structuredClone(sample);
  const arm = state.arms['agent-default'];
  arm.onboarding.elapsedMs = elapsed;
  arm.onboarding.usage.totalTokens = elapsed;
  expect(liveMetrics(state)[0]).toMatchObject({ elapsed: 0, tokens: 0 });
});
