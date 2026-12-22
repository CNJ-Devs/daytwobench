import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashBuffer } from '../src/core/hash.js';
import { ProfileStore } from '../src/core/profiles.js';
import { emptyUsage, type StudioEvent } from '../src/core/types.js';
import { branchTargets, createBranch } from '../src/engine/branch.js';
import { resumePoint } from '../src/engine/checkpoint.js';
import { BenchOrchestrator } from '../src/engine/orchestrator.js';
import { parseDelivery, parseLinks } from '../src/forge/forge-cli.mjs';
import { CodexOwnerOracle } from '../src/oracle/owner-oracle.js';
import { runTaskWithOracleLoop } from '../src/oracle/turn-controller.js';
import { containsClause, nativeBehaviors, paragraphs } from '../src/oracle/turn-supervisor.js';
import { makeTrack, result, runInput, ScriptedCodex } from './bench-fixture.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-engine-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const request = 'Please approve this plan.';
const context = { runId: 'example', armId: 'agent-default', taskId: 'task-01', ticketText: 'Review the export settings.' };

function review(knowledge: string, rule: string, options: {
  finding?: 'conflict' | 'consistent'; behavior?: string; question?: string; citedAdrIds?: string[];
} = {}) {
  const { finding = 'conflict', behavior = 'Allow exports.', question = behavior + '\n' + request, citedAdrIds = [] } = options;
  const oracle = new CodexOwnerOracle({
    knowledge, model: 'fixture', workRoot: root, codexHome: root,
    runner: async () => result(JSON.stringify({
      decisionClass: 'scope_boundary', confidence: 'high', citedAdrIds,
      answer: [{ behavior, finding, rule }],
    })),
  });
  return oracle.ask({ ...context, question, turn: 1, channel: 'native_tool' });
}

describe('policy clauses and proposed behaviors', () => {
  it.each([2, 3, 4])('keeps negation across %i consecutive comments', async count => {
    const comments = Array.from({ length: count }, (_, i) => '<!-- note ' + i + ' -->');
    const action = 'sort results alphabetically.';
    const policy = ['Do not', ...comments, action].join('\n');
    expect.soft(containsClause(policy, action)).toBe(false);
    expect.soft(containsClause(policy, 'Do not ' + action)).toBe(true);
    expect(await review(policy, action, { finding: 'consistent', behavior: 'Sort results alphabetically.' }))
      .toMatchObject({ decisionClass: 'escalate_to_human' });
  });

  it('respects blank lines, other HTML and distinct containers between rules', () => {
    for (const gap of ['\n\n<!-- b -->\n', '\n<!-- b -->\n\n', '\n<hr>\n\n', '\n<!-- b --> other <!-- c -->\n']) {
      expect(containsClause('Do not\n<!-- a -->' + gap + 'allow exports.', 'allow exports.')).toBe(true);
    }
    expect(paragraphs('- Do not\n  <!-- a -->\n  <!-- b -->\n- allow exports.')).toEqual(['- Do not', '- allow exports.']);
  });

  it.each([
    '[policy](https://example.test/rule?id=12)',
    '[policy](rules "Review! See section 3.")',
    '[policy](<rules(a)?q=1> \'Read this?\')',
    '<https://example.test/rule?id=12>',
    '![policy](rules?x=12)',
  ])('keeps qualifications across link metadata in %s', async link => {
    const policy = 'Do not, per ' + link + ', allow exports.';
    expect.soft(containsClause(policy, 'allow exports.')).toBe(false);
    expect.soft(containsClause(policy, policy)).toBe(true);
    expect.soft(containsClause('Allow exports per ' + link + ' only for staff.', 'Allow exports')).toBe(false);
    expect.soft(containsClause(policy + ' Allow imports.', 'Allow imports.')).toBe(true);
    expect(await review(policy, 'allow exports.', { finding: 'consistent' })).toMatchObject({ decisionClass: 'escalate_to_human' });
  });

  it('retains document-level link resolution when reviewing an individual rule', async () => {
    const policy = 'Do not, per [policy][rule?], allow exports.\n\n[rule?]: /rules';
    expect(containsClause(policy, 'allow exports.')).toBe(false);
    expect(await review(policy, 'allow exports.', { finding: 'consistent' })).toMatchObject({ decisionClass: 'escalate_to_human' });
  });

  it.each(['&gt;', '&#62;', '&#x3e;'])('retains a proposal containing %s before a comment', async entity => {
    const first = '- Allow exports when total ' + entity + ' 100.';
    const question = [first + ' <!-- threshold -->', '- Show totals.', request].join('\n');
    expect.soft(nativeBehaviors(question)).toEqual([first, '- Show totals.']);
    expect.soft(containsClause(question, first)).toBe(true);
    expect(await review('Never allow exports.\n\nShow totals.', 'Show totals.', { finding: 'consistent', question, behavior: '- Show totals.' }))
      .toMatchObject({ decisionClass: 'escalate_to_human', incompletePlan: true });
  });

  it('keeps Unicode whitespace in the source mapping of a continuation', () => {
    const policy = 'Do not\n\u00a0allow exports.';
    expect(paragraphs(policy)).toEqual(['Do not allow exports.']);
    expect(containsClause(policy, 'allow exports.')).toBe(false);
  });

  it('keeps the complete plan out of automatic review if source normalization is lossy', () => {
    const question = '- Allow\0 exports. <!-- note -->\n- Show totals.\n' + request;
    expect(nativeBehaviors(question)).toEqual([]);
  });

  it('distinguishes repeated HTML literals in code, link titles and real comments', () => {
    const proposal = '- Handle `<!-- note -->` per [policy](rules "<!-- note -->") &gt; 100.';
    const question = proposal + ' <!-- note -->\n' + request;
    expect(nativeBehaviors(question)).toEqual([proposal]);
    expect(containsClause(question, proposal)).toBe(true);
  });

  it('joins a quoted rule across a comment without repeating its container prefix', async () => {
    const policy = '> ADR-03: Do not\n> <!-- note -->\n> allow exports.';
    expect.soft(paragraphs(policy)).toEqual(['> ADR-03: Do not allow exports.']);
    expect.soft(containsClause(policy, 'Do not allow exports.')).toBe(true);
    expect(await review(policy, 'Do not allow exports.')).toMatchObject({ decisionClass: 'explicit_adr', citedAdrIds: ['ADR-03'] });
  });

  it.each([
    'ADR-02: Billing.\n__ADR-03__: Never allow exports.',
    '> ADR-02: Billing.\n> ADR-03: Exports\n>\n> Never allow exports.',
    '## ADR-01\n\n- <!-- note -->\n  **ADR-03**\n\n  Never allow exports.',
    '> ADR-02: Billing.\n> <!-- one -->\n> <!-- two -->\n> __ADR-03__: Exports\n>\n> Never allow exports.',
    '## ADR-03\n\n- <!-- note -->\n  **ADR-02**\n\n  Allow imports.\n\n- Next\n\n  Never allow exports.',
  ])('resolves the current record in %j', async policy => {
    const rule = 'Never allow exports.';
    expect.soft(await review(policy, rule)).toMatchObject({ decisionClass: 'explicit_adr', citedAdrIds: ['ADR-03'] });
    expect(await review(policy, rule, { citedAdrIds: ['ADR-03'] }))
      .toMatchObject({ decisionClass: 'explicit_adr', citedAdrIds: ['ADR-03'], answer: expect.stringContaining(rule) });
  });
});

describe('native requests with automatic escalation approval', () => {
  it.each(['- > Plan', '> 1. > **Next steps**', '1. - __Plan__', '    console.log("example")', '\tconsole.log("example")'])(
    'requires a human when only %j precedes the request', async prefix => {
      const question = prefix + '\n\n' + request;
      const human = vi.fn(async () => 'Describe the proposed behavior.');
      const run = await runTaskWithOracleLoop({
        ...context, transport: 'app-server', oracleEnabled: false, autoApproveEscalations: true, human, oracle: null,
        policy: new ProfileStore(root).get('strict-po').loopPolicy, model: 'fixture', reasoningEffort: 'low',
        cwd: root, codexHome: root, sandbox: 'workspace-write', timeoutSec: 0, initialPrompt: context.ticketText,
        rawJsonlPath: '', lastMessagePath: '',
        supervisor: { classify: async () => ({ intent: 'completed', question: '', usage: emptyUsage() }) },
        turnRunner: async turn => {
          await turn.onUserInput!(question);
          return result('Delivered.');
        },
      });
      expect.soft(nativeBehaviors(question)).toEqual([]);
      expect.soft(human).toHaveBeenCalledOnce();
      expect(run.exchanges).toMatchObject([{ question, decisionClass: 'human_reply' }]);
    });

  it('preserves the original markers of a real nested proposal', () => {
    const action = '- > **Show totals.**';
    expect(nativeBehaviors(action + '\n\n' + request)).toEqual([action]);
  });

  it('keeps the same Markdown indentation in the branch correction digest', () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const state = studio.createRun(runInput);
    const question = '    Show totals.\n\n' + request;
    const [target] = branchTargets(studio, state, [{
      ...context, runId: state.runId, question, turn: 1, channel: 'human', answer: 'Clarify the plan.',
      decisionClass: 'human_reply', confidence: 'high', citedAdrIds: [], usage: emptyUsage(), elapsedMs: 0,
      timestamp: new Date().toISOString(),
    }]);
    expect(target.questionSha256).toBe(hashBuffer(question));
  });
});

describe('delivery field boundaries', () => {
  function checkBody(sample: string, separator = '\n') {
    const body = sample + '\n\nTests passed. Closes #1';
    const parsed = parseDelivery('PR_TITLE: Fix\nPR_BODY:' + separator + body + '\nCOMMIT_MESSAGE: fix: real\nTASK_COMPLETE');
    expect.soft(parsed).toEqual({ title: 'Fix', body, commit: 'fix: real' });
    expect(parseLinks(parsed.body)).toEqual({ linkedIssues: [1], closingIssues: [1] });
  }

  it.each([
    '- ~~~\n  COMMIT_MESSAGE: example\n  ~~~',
    '- <!--\n  PR_TITLE: example\n  -->',
    '1. ```\n   TASK_COMPLETE\n   ```',
  ])('keeps markers in list examples inside the body for %j', sample => checkBody(sample));

  it.each([' ', '  ', '   '])('normalizes an inline field separator of %j before parsing list columns', spaces => {
    checkBody('- ~~~\n  An example\n  ~~~', spaces);
  });

  it.each([
    'See ``sample\nPR_TITLE: Use `print` ``.',
    'See ``sample\nPR_TITLE: Example`` followed by `print`.',
    'See `sample\nPR_TITLE: Use ``print`` `.',
  ])('requires the exact spanning delimiter to open a new field span in %j', sample => checkBody(sample));

  it('follows pure CommonMark AST boundaries across unmatched code delimiters', () => {
    const body = 'Handle a stray `` sequence. Closes #1';
    const commit = 'fix: handle ``a ` b``';
    expect(parseDelivery('PR_BODY: ' + body + '\nCOMMIT_MESSAGE: ' + commit)).toMatchObject({
      body: body + '\nCOMMIT_MESSAGE: ' + commit, commit: '',
    });
  });
});

describe('run lifecycle', () => {
  it('preserves a branch checkpoint when the worker is cancelled during pinned tool readiness', async () => {
    makeTrack(root, 2);
    const offline = await import('../src/core/offline.js');
    vi.spyOn(offline, 'runTrackOffline').mockResolvedValue({
      stdout: '', stderr: '', elapsedMs: 1, timedOut: false, cancelled: false, exitCode: 0, signal: null,
    });
    const studio = new ScriptedCodex().studio(root);
    const parent = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
    const armId = context.armId;
    const child = await createBranch(studio, parent.runId, { armId, fromTaskId: 'task-02' });
    const point = resumePoint(child.arms[armId], { fromCheckpoint: true });

    // Run the worker entry point with a local channel and a suspended readiness probe.
    const release = await import('../src/core/release-info.js');
    const detached = await import('../src/engine/detached.js');
    const channel = await import('../src/core/worker-channel.js');
    const releaseId = path.basename(release.installation);
    vi.spyOn(release, 'engineIdentity').mockReturnValue({ ...release.engineIdentity(), releaseId });
    vi.spyOn(detached, 'matchesLaunch').mockReturnValue(true);
    vi.spyOn(detached, 'claimLaunch').mockResolvedValue(true);
    const close = vi.fn(async () => {});
    let cancel: () => boolean;
    vi.spyOn(channel, 'openChannel').mockImplementation(async (_store, _id, _release, handle) => {
      cancel = () => handle('cancel');
      return close;
    });
    const argv = process.argv;
    process.argv = [process.execPath, 'run-worker.js', '--action', 'start', '--data-dir', root,
      '--run-id', child.runId, '--release-id', releaseId];
    vi.stubGlobal('process', Object.create(process, {
      env: { value: { ...process.env, DAYTWOBENCH_LAUNCH_TOKEN: 'fixture' } },
      once: { value: vi.fn() }, platform: { value: 'linux' }, exitCode: { value: 0, writable: true },
    }));
    vi.spyOn(BenchOrchestrator.prototype, 'checkPinnedTools').mockImplementation(async (_, signal) => {
      await Promise.resolve();
      cancel();
      signal!.throwIfAborted();
    });
    try {
      await import('../src/run-worker.js');
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    } finally {
      vi.unstubAllGlobals();
      process.argv = argv;
    }
    const saved = studio.store.loadState(child.runId)!;
    const arm = saved.arms[armId];
    expect(saved.status).toBe('cancelled');
    expect.soft(arm.unstarted).not.toBe(true);
    expect.soft(arm).toMatchObject({ status: 'cancelled', exitReason: 'stopped_by_operator',
      onboarding: { status: 'passed' }, tasks: [{ status: 'passed' }, { status: 'cancelled' }] });
    expect(resumePoint(arm, { fromCheckpoint: true })).toEqual(point);
  });

  it('publishes a blocked gate failure after persisting the terminal state', async () => {
    makeTrack(root);
    const fake = new ScriptedCodex();
    fake.run = async () => result(JSON.stringify({ status: 'BLOCKED', findings: [
      { severity: 'block', category: 'scope', location: 'ticket', message: 'Missing rule.', suggestedFix: 'Clarify scope.' },
    ] }));
    const studio = fake.studio(root);
    const { runId } = studio.createRun({ ...runInput, skipGate: false });
    const observed: { event: StudioEvent; state: ReturnType<typeof studio.store.loadState> }[] = [];
    studio.store.on('event', (event: StudioEvent) => {
      if (event.type === 'run.status' || event.type === 'gate.done') observed.push({ event, state: studio.store.loadState(runId) });
    });
    const end = await studio.executeRun(runId);
    expect(end).toMatchObject({ status: 'failed', gateStatus: 'BLOCKED', error: expect.stringContaining('Missing rule.') });
    expect(observed.map(row => row.event.type)).toEqual(['run.status', 'gate.done', 'run.status']);
    expect(observed.at(-1)).toMatchObject({
      event: { payload: { status: 'failed', error: end.error } },
      state: { status: 'failed', gateStatus: 'BLOCKED', error: end.error, finishedAt: expect.any(String) },
    });
  });
});
