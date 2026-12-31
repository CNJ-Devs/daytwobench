import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { escalationApproval } from '../src/core/approval-history.js';
import type { TurnOptions } from '../src/core/harness.js';
import { git } from '../src/core/git.js';
import { hashBuffer } from '../src/core/hash.js';
import { BUILTIN_PROFILE_IDS, ProfileStore } from '../src/core/profiles.js';
import { detectedModel } from '../src/core/models.js';
import { modelRunner } from '../src/core/model-runner.js';
import { OracleExchangeSchema, parseTurnUsage } from '../src/core/types.js';
import { CodexOwnerOracle, type OracleAskInput } from '../src/oracle/owner-oracle.js';
import { runTaskWithOracleLoop } from '../src/oracle/turn-controller.js';
import { TurnSupervisor } from '../src/oracle/turn-supervisor.js';
import { result } from './bench-fixture.js';

const ticket = 'Show shipping options at checkout.';
const rule = 'Ship only to Canada.';
const knowledge = '## ADR-12 · Shipping\n\n' + rule + '\n\n## ADR-92 · Receipts\n\nKeep receipts for 90 days.';
const request = 'I will wait for your approval before making changes.';
const behaviors = ['Display shipping options at checkout.', 'Do not ship outside Canada.'];
const draft = 'My draft uses a new helper. ' + behaviors.join(' ');
const conflict = 'Offer delivery to France.';
const proposal = (steps: string[]) => [...steps, request].join('\n');
const consistent = behaviors.map((behavior, i) => ({ behavior, finding: 'consistent', rule: [ticket, rule][i] }));
const rejection = { behavior: conflict, finding: 'conflict', rule };
const review = (answer: unknown, citedAdrIds: string[] = [], decisionClass = 'scope_boundary') =>
  ({ answer, citedAdrIds, decisionClass, confidence: 'high' });
const approve = 'Approved. Please proceed with the proposed plan.';
const context = { runId: 'test-run', armId: 'fixture-team', taskId: 'test-ticket', ticketText: ticket };
let root: string;
let cwd: string;
let ownerAdrPath: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-plan-review-'));
  cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd);
  ownerAdrPath = path.join(root, 'product-knowledge.md');
  fs.writeFileSync(ownerAdrPath, knowledge);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

// Script only the model boundary. The supervisor reads real Git summaries and
// the owner and conversation loop validate, narrow and forward real replies.
function session(responses: unknown[], id = 'strict-po') {
  const profile = new ProfileStore(root).get(id);
  const calls: { prompt: string; schema: { properties: Record<string, { type?: string }> }; data: Record<string, unknown> }[] = [];
  const runner = async (turn: TurnOptions) => {
    const prompt = turn.prompt;
    const schema = JSON.parse(fs.readFileSync(turn.outputSchemaPath!, 'utf8'));
    calls.push({ prompt, schema, data: JSON.parse(prompt.split('\n').at(-1)!) });
    return result(JSON.stringify(responses.shift()));
  };
  const blind = { runner, workRoot: path.join(root, 'work'), codexHome: path.join(root, 'home') };
  const oracle = new CodexOwnerOracle({ ...blind, ownerAdrPath, model: profile.owner.model, owner: profile.owner });
  const supervisor = new TurnSupervisor({ ...blind, router: profile.router, armIds: [context.armId] });
  const options = { ...context, oracle, supervisor, cwd, codexHome: blind.codexHome, policy: profile.loopPolicy,
    model: 'test', sandbox: 'workspace-write', reasoningEffort: 'low', rawJsonlPath: '', lastMessagePath: '',
    timeoutSec: 0, initialPrompt: ticket, oracleEnabled: true } as const;
  return { profile, options, calls, oracle, supervisor };
}

function ask(output: unknown, steps = behaviors) {
  const input: OracleAskInput = {
    ...context, question: proposal(steps), turn: 1, channel: 'router', planBehaviors: steps,
  };
  return session([output]).oracle.ask(input);
}

const more = { intent: 'needs_continue', question: '' };
const done = { intent: 'completed', question: '' };
const pause = (steps: string[]) => ({ intent: 'needs_human_or_owner', question: { request, behaviors: steps } });

describe('plan sign-off at the conversation boundary', () => {
  beforeEach(() => git(cwd, ['init', '-q', '-b', 'main']));

  it('keeps the grounded part of a chat question separate from the unresolved decision', async () => {
    const question = 'Where can we ship? Is Sunday pickup available?';
    const answer = 'Sunday pickup is undecided. A human must confirm availability.';
    const { options, calls } = session([{ intent: 'needs_human_or_owner', question },
      { ...review(answer, ['ADR-12'], 'escalate_to_human'), groundedAnswer: '  ' + rule + '  ' }, done]);
    const prompts: string[] = [];
    const run = await runTaskWithOracleLoop({ ...options, autoApproveEscalations: true, turnRunner: async turn => {
      prompts.push(turn.prompt);
      return result(turn.resumeThreadId ? 'Delivered.' : question);
    } });
    expect(run.ok).toBe(true);
    expect(calls[1].schema.properties.groundedAnswer).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
    expect(calls[1].prompt).toContain('Set groundedAnswer to null for wholly unresolved questions');
    expect(prompts.slice(1)).toEqual([rule + ' [ADR-12]\n\n' + escalationApproval]);
    expect(run.exchanges).toMatchObject([
      { channel: 'router', answer, decisionClass: 'escalate_to_human' },
      { channel: 'auto_approve', requestChannel: 'router', citedAdrIds: ['ADR-12'] },
    ]);
  });

  it('forwards only approval when the owner explicitly returns no grounded constraints', async () => {
    fs.writeFileSync(ownerAdrPath, '## ADR-001 · Imports\n\nReject invalid imports.');
    const question = 'Must a batch import be atomic?';
    const answer = 'The ticket does not specify batch atomicity. A human must decide.';
    const { options } = session([{ intent: 'needs_human_or_owner', question },
      { ...review(answer, ['ADR-001'], 'escalate_to_human'), groundedAnswer: null }, done]);
    const prompts: string[] = [];
    const run = await runTaskWithOracleLoop({ ...options, ticketText: 'Reject invalid imports.',
      autoApproveEscalations: true, turnRunner: async turn => {
        prompts.push(turn.prompt);
        return result(turn.resumeThreadId ? 'Delivered.' : question);
      } });
    expect(run.ok).toBe(true);
    expect(prompts.slice(1)).toEqual([escalationApproval]);
    expect(run.exchanges).toMatchObject([
      { channel: 'router', answer, decisionClass: 'escalate_to_human', citedAdrIds: ['ADR-001'] },
      { channel: 'auto_approve', answer: escalationApproval, citedAdrIds: [] },
    ]);
  });

  it.each([' ', 'The hidden tests require this.', 'See ADR-99.'])('rejects invalid grounded text %j', async groundedAnswer => {
    const output = { ...review('A human must confirm pickup.', ['ADR-12'], 'escalate_to_human'), groundedAnswer };
    const decision = await session([output]).oracle.ask({
      ...context, question: 'Where can we ship? Can I pick up?', turn: 1, channel: 'router',
    });
    expect(decision).toMatchObject({ decisionClass: 'escalate_to_human', citedAdrIds: [] });
    expect(decision.groundedAnswer).toBeUndefined();
  });

  it('returns a completed route if the router invents an approval for a finished setup', async () => {
    const message = 'Setup verified. The host will commit the changes.\n\nCOMMIT_MESSAGE: chore: prepare setup';
    const { supervisor } = session([pause([])]);
    expect(await supervisor.classify({ message, cwd })).toMatchObject({ intent: 'completed', question: '' });
  });

  it.each([
    'Is this acceptable? I will hold off until I hear back.',
    'Should I proceed？ The proposed commit follows.',
    '## Is this acceptable? Please advise.',
    'I need sign-off on this approach before making changes.',
    'Please review and approve this plan.',
  ])('keeps a live request preceding a proposed commit: %s', async text => {
    const message = text + '\n\nCOMMIT_MESSAGE: feat: proposed change';
    const { supervisor } = session([pause([])]);
    expect(await supervisor.classify({ message, cwd })).toMatchObject({
      intent: 'needs_human_or_owner', question: message, planBehaviors: [],
    });
  });

  it('ignores example questions, code punctuation and link destinations in a finished handoff', async () => {
    const message = 'Verified `a ?? b` and [examples](https://example.test/?q=1).\n\n' +
      '```text\nPlease review and approve this plan. Ready?\n```\n\nCOMMIT_MESSAGE: fix: example';
    const { supervisor } = session([pause([])]);
    expect(await supervisor.classify({ message, cwd })).toMatchObject({ intent: 'completed' });
  });

  it.each([true, false])('finishes a host-commit handoff without seeking plan approval (automatic approval = %s)', async autoApproveEscalations => {
    const note = 'Setup complete. All checks passed. The host commit is pending because `.git/` is read-only.\n' +
      'Working tree: `?? SETUP.md`';
    for (const [taskId, message, question] of [
      ['onboarding', note + '\n\nCOMMIT_MESSAGE:\n```text\nchore: prepare checkout\n```',
        { request: 'The host commit is pending because `.git/` is read-only.', behaviors: [] }],
      ['task-01', note + '\nPR_TITLE: Shipping\nPR_BODY: Verified. Closes #1\nCOMMIT_MESSAGE: feat: show shipping options',
        'Please confirm this plan.'],
    ] as const) {
      const { options, calls } = session([{ intent: 'needs_human_or_owner', question }, done]);
      const human = vi.fn(async () => 'Unexpected request.');
      const outcome = await runTaskWithOracleLoop({ ...options, taskId, autoApproveEscalations, human,
        turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : message) });
      expect(outcome).toMatchObject({ ok: true, turns: 1, finalMessage: message, exchanges: [], oracleTurns: 0 });
      expect(calls).toHaveLength(1);
      expect(human).not.toHaveBeenCalled();
    }
  });

  it('requires a human for explicit sign-off even when a proposed commit message follows', async () => {
    const { options } = session([pause([]), done]);
    const human = vi.fn(async () => 'Please clarify the change first.');
    const message = request + '\n\nCOMMIT_MESSAGE: chore: proposed setup';
    const outcome = await runTaskWithOracleLoop({ ...options, autoApproveEscalations: true, human,
      turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : message) });
    expect(human).toHaveBeenCalledOnce();
    expect(outcome.exchanges.map(row => row.channel)).toEqual(['router', 'human']);
  });

  it.each(['', '\nCOMMIT_MESSAGE:  ', '\n```\nCOMMIT_MESSAGE: example\n```', '\n> COMMIT_MESSAGE: quoted'])(
    'still requires a person for an unanchored approval with no delivery %j', async suffix => {
      const { options } = session([pause([]), done]);
      const human = vi.fn(async () => 'Please explain the proposed changes.');
      const message = request + suffix;
      const outcome = await runTaskWithOracleLoop({ ...options, taskId: 'onboarding', autoApproveEscalations: true, human,
        turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : message) });
      expect(human).toHaveBeenCalledWith({ question: message.trimEnd(), source: 'oracle_escalation' }, expect.any(AbortSignal));
      expect(outcome.exchanges.map(row => row.channel)).toEqual(['router', 'human']);
    });

  it.each(['retry', 'budget', 'exhausted', 'owner retry', 'owner cancel'])('charges blind receipts before continuing on %s', async mode => {
    const { options, profile } = session([]);
    const controller = new AbortController();
    const owner = mode.startsWith('owner');
    let attempts = 0;
    const runner = modelRunner(id => detectedModel({ slug: id, visibility: 'list' })!, async () => {
      attempts++;
      const empty = mode === 'exhausted' || attempts === 1 && mode !== 'owner cancel';
      const usage = parseTurnUsage({ input_tokens: empty ? 1500 : mode === 'owner cancel' ? 40 : 100 });
      if (mode === 'owner cancel') controller.abort();
      return { ...result(empty ? '' : JSON.stringify(owner ? review(consistent) : done)), usage };
    });
    const blind = { runner, workRoot: path.join(root, 'work'), codexHome: options.codexHome };
    const run = await runTaskWithOracleLoop({
      ...options, backoff: { wait: async () => {} }, abortSignal: controller.signal,
      supervisor: owner ? session([pause(behaviors), done]).supervisor : new TurnSupervisor({ ...blind, router: profile.router }),
      oracle: new CodexOwnerOracle({ ...blind, ownerAdrPath, model: profile.owner.model, owner: profile.owner }),
      turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : proposal(behaviors)),
      onUsage: receipt => { if (mode === 'budget' && receipt.routerUsage!.totalTokens >= 1000) controller.abort(); },
    });
    const total = mode === 'owner cancel' ? 40 : mode === 'budget' ? 1500 : mode === 'exhausted' ? 6000 : 1600;
    expect((owner ? run.oracleUsage : run.routerUsage)!.totalTokens).toBe(total);
    expect(attempts).toBe(mode === 'exhausted' ? 4 : mode.includes('retry') ? 2 : 1);
    expect(run.ok).toBe(mode.includes('retry'));
    if (mode === 'owner retry') expect(run.exchanges[0].usage.totalTokens).toBe(total);
  });

  it('retains a grounded conflict when the owner omits the second behavior', async () => {
    const steps = [conflict, behaviors[0]];
    const { options } = session([pause(steps), review([rejection], ['ADR-12']), done]);
    const run = await runTaskWithOracleLoop({ ...options, autoApproveEscalations: true,
      turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : proposal(steps)) });
    expect(run.exchanges.map(e => e.decisionClass)).toEqual(['explicit_adr']);
    expect(run.exchanges[0].answer).toContain(rule);
  });

  it.each(['absent knowledge', 'owner failure', 'invalid review'])('requires human approval of router text plans on %s', async mode => {
    if (mode === 'absent knowledge') fs.unlinkSync(ownerAdrPath);
    const question = (mode === 'invalid review' ? 'Display shipping options at checkout.\n' : '') + 'Please approve this plan.';
    const { options, oracle } = session([{ intent: 'needs_human_or_owner', question },
      ...(mode === 'invalid review' ? [{}] : []), done]);
    if (mode === 'owner failure') vi.spyOn(oracle, 'ask').mockRejectedValue(new Error('Offline'));
    const human = vi.fn(async () => 'Revise the plan.');
    const run = await runTaskWithOracleLoop({ ...options, human, autoApproveEscalations: true,
      turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : question) });
    expect.soft(run.exchanges.some(e => e.decisionClass === 'auto_approved')).toBe(false);
    expect(human).toHaveBeenCalledOnce();
  });

  it('requires human review for incomplete router plans under auto-approval', async () => {
    const partial = review(consistent.slice(0, 1));
    const { options } = session([pause(behaviors), partial, done]);
    const human = vi.fn(async () => 'Revise the plan.');
    const run = await runTaskWithOracleLoop({ ...options, human, autoApproveEscalations: true,
      turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : proposal(behaviors)) });
    expect.soft(run.exchanges.some(e => e.decisionClass === 'auto_approved')).toBe(false);
    expect.soft(human).toHaveBeenCalledOnce();
    expect(await ask(partial)).toMatchObject({ incompletePlan: true });
  });

  it('keeps partial rules private when a custom owner marks the plan incomplete', async () => {
    const { options } = session([pause(behaviors), done]);
    const human = vi.fn(async () => 'Revise the plan.');
    const prompts: string[] = [];
    const run = await runTaskWithOracleLoop({ ...options, human, autoApproveEscalations: true,
      oracle: { async ask() {
        return { decisionClass: 'escalate_to_human', incompletePlan: true, answer: 'A human must confirm the plan.',
          groundedAnswer: rule, citedAdrIds: ['ADR-12'], confidence: 'high', usage: result('').usage, elapsedMs: 1 };
      } },
      turnRunner: async turn => {
        prompts.push(turn.prompt);
        return result(turn.resumeThreadId ? 'Delivered.' : proposal(behaviors));
      } });
    expect(run.ok).toBe(true);
    expect(human).toHaveBeenCalledOnce();
    expect(prompts.slice(1)).toEqual(['Revise the plan.']);
    expect(run.exchanges.map(row => row.channel)).toEqual(['router', 'human']);
  });

  it.each([true, false])('rejects a mixed plan even with auto-approval, conflict first = %s', async first => {
    const unknown = { behavior: 'Offer pickup on Sundays.', finding: 'unresolved', rule: '' };
    const rows = first ? [rejection, unknown] : [unknown, rejection];
    const steps = rows.map(row => row.behavior);
    const { options } = session([pause(steps), review(rows, ['ADR-12'], first ? 'explicit_adr' : 'escalate_to_human'), done]);
    const run = await runTaskWithOracleLoop({ ...options, autoApproveEscalations: true,
      turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : proposal(steps)) });
    expect(run.exchanges.map(e => e.decisionClass)).toEqual(['explicit_adr']);
    expect(run.exchanges[0].answer).toMatch(/cannot approve.*Ship only to Canada/);
  });

  it.each(BUILTIN_PROFILE_IDS)('%s continues a draft, routes a live pause and discloses only approval', async id => {
    const { calls, options, profile } = session([more, more, pause(behaviors),
      review(consistent, ['ADR-12', 'ADR-92']), done], id);
    const messages = ['Reading the ticket.', draft, draft + ' ' + request, 'Delivered.'];
    const prompts: string[] = [];
    const human = vi.fn();
    const run = await runTaskWithOracleLoop({ ...options, human, turnRunner: async turn => {
      prompts.push(turn.prompt);
      if (prompts.length > 1) expect(turn.resumeThreadId).toBe('scripted-thread');
      return result(messages.shift()!);
    } });
    expect(run).toMatchObject({ ok: true, turns: 4, oracleTurns: 1, errors: [] });
    expect(prompts.slice(1)).toEqual([expect.stringMatching(/continue/i), expect.stringMatching(/continue/i), approve]);
    expect(human).not.toHaveBeenCalled();
    expect(calls.map(c => c.data.message)).toEqual(['Reading the ticket.', draft, draft + ' ' + request, undefined, 'Delivered.']);
    expect(profile.router.systemPrompt).toMatch(/needs_continue.*internal draft.*plan.*explicitly pauses.*needs_human_or_owner/s);
    expect(profile.owner.personaPrompt).toMatch(/plan approval/i);
    expect(profile.owner.noSpoilerRule).toMatch(/Reject.*constraint.*ADR.*revision.*escalate_to_human.*Approve.*only/s);
    for (const call of calls.filter(c => c.schema.properties.intent)) {
      expect(call.prompt).toContain(profile.router.systemPrompt);
      expect(call.prompt).toMatch(/ordinary progress.*internal drafts.*explicit pause.*needs_human_or_owner/s);
      expect(call.prompt).not.toMatch(/ADR-12|90 days|fixture-team|test-ticket/);
      expect(Object.keys(call.data)).toEqual(['message', 'git status --short', 'git diff --stat']);
    }
    const owner = calls[3];
    expect(owner.prompt).toContain(profile.owner.noSpoilerRule);
    expect(owner.prompt).toMatch(/product-visible behavior.*conflict.*unresolved.*consistent/s);
    expect(owner.schema.properties.answer.type).toBe('array');
    expect(owner.schema.properties).not.toHaveProperty('groundedAnswer');
    expect(owner.prompt).not.toContain('groundedAnswer');
    expect(owner.data).toEqual({ productKnowledge: knowledge, currentTicket: ticket,
      question: draft + ' ' + request, planBehaviors: behaviors });
    expect(run.exchanges).toHaveLength(1);
    expect(OracleExchangeSchema.parse(run.exchanges[0])).toMatchObject({
      turn: 3, channel: 'router', answer: approve, citedAdrIds: [], question: draft + ' ' + request,
    });
    expect(JSON.stringify(run.exchanges)).not.toMatch(/receipts|ADR-|90 days|finding|Ship only/);
    expect(run.exchanges[0].answer).not.toContain('helper');
  });

  it('refuses a conflict with only the directly relevant constraint and resumes for revision', async () => {
    const { options } = session([pause([conflict]), review([rejection], ['ADR-12'], 'explicit_adr'),
      pause(behaviors), review(consistent), done]);
    const outputs = [proposal([conflict]), proposal(behaviors), 'Delivered.'];
    const prompts: string[] = [];
    const run = await runTaskWithOracleLoop({ ...options, autoApproveEscalations: true, turnRunner: async turn => {
      prompts.push(turn.prompt);
      return result(outputs.shift()!);
    } });
    expect(run).toMatchObject({ ok: true, oracleTurns: 2 });
    expect(prompts[1]).toMatch(/cannot approve.*Ship only to Canada.*revise.*before proceeding.*\[ADR-12\]/);
    expect(prompts[1]).not.toMatch(/receipts|ADR-92/);
    expect(prompts[2]).toBe(approve);
  });

  it('keeps the native review inside the same turn and strips private evidence', async () => {
    const { options, calls } = session([review(consistent), done]);
    const answers: string[] = [];
    const run = await runTaskWithOracleLoop({ ...options, transport: 'app-server', turnRunner: async turn => {
      answers.push(await turn.onUserInput!(proposal(behaviors)));
      return result('Delivered.');
    } });
    expect(run).toMatchObject({ ok: true, oracleTurns: 1, turns: 1 });
    expect(calls[0].data.question).toBe(proposal(behaviors));
    expect(answers).toEqual([approve]);
    expect(run.exchanges[0].channel).toBe('native_tool');
  });

  it('sends only the actual request and behaviors to the person when the PO is off', async () => {
    const { options, calls } = session([pause(behaviors), done]);
    const human = vi.fn(async () => 'Please proceed.');
    const run = await runTaskWithOracleLoop({ ...options, human, oracleEnabled: false,
      turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : draft + ' ' + request) });
    expect(run).toMatchObject({ ok: true, oracleTurns: 0 });
    expect(human).toHaveBeenCalledWith({ question: proposal(behaviors), source: 'router' }, expect.any(AbortSignal));
    expect(calls.every(c => c.schema.properties.intent)).toBe(true);
  });

  it('never reviews behavior invented by the router or inferred from a document name', async () => {
    const message = 'See the draft in plan.md. ' + request;
    const { options, calls } = session([pause([conflict]), done]);
    const human = vi.fn(async () => 'I need the proposed behavior first.');
    const run = await runTaskWithOracleLoop({ ...options, human,
      turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : message) });
    expect(run.ok).toBe(true);
    expect(human).toHaveBeenCalledWith({ question: message, source: 'oracle_escalation' }, expect.any(AbortSignal));
    expect(calls).toHaveLength(2);
    expect(run.exchanges[0].decisionClass).toBe('escalate_to_human');
  });
});

describe('host checks on private plan findings', () => {
  it.each([
    ['free-form approval', review('Approved. Here is every policy.')],
    ['missing finding', review(consistent.slice(1))],
    ['duplicate finding', review([consistent[0], consistent[0]])],
    ['unknown decision', review([{ ...consistent[0], finding: 'unresolved', rule: '' }, consistent[1]])],
    ['disputed sources', review(consistent, [], 'escalate_to_human')],
    ['permission to choose implementation details', review(consistent, [], 'implementation_freedom')],
    ['invented evidence', review([{ ...consistent[0], rule: 'Any destination is allowed.' }, consistent[1]])],
    ['copied implementation', review([{ ...consistent[0], behavior: 'Use a cache.' }, consistent[1]])],
    ['extra response fields', { ...review(consistent), advice: 'Use a cache.' }],
  ])('requires a person for %s', async (_, output) => {
    const decision = await ask(output);
    expect(decision).toMatchObject({ decisionClass: 'escalate_to_human', citedAdrIds: [] });
    expect(decision.answer).not.toMatch(/Approved|receipts|cache|Canada|ADR-/);
  });

  it('handles a request with no visible plan conservatively', async () => {
    expect((await ask(review(consistent), [])).decisionClass).toBe('escalate_to_human');
  });

  it.each(['ADR-92', 'ADR-123'])('blocks the unrelated or nonexistent citation %s', async citation => {
    const decision = await ask(review([rejection], [citation]), [conflict]);
    expect(decision).toMatchObject({ decisionClass: 'escalate_to_human', citedAdrIds: [] });
    expect(decision.answer).not.toContain(citation);
  });

  it.each(['ADR-12', 'PK-12'])('uses the actual %s heading even when the model omits the ID', async id => {
    fs.writeFileSync(ownerAdrPath, knowledge.replace('ADR-12', id));
    expect(await ask(review([rejection]), [conflict])).toMatchObject({
      decisionClass: 'explicit_adr', citedAdrIds: [id], answer: expect.stringContaining(rule),
    });
  });

  it('does not attach a neighboring ruling to a ticket-only conflict', async () => {
    const steps = ['Hide the shipping options.'];
    const decision = await ask(review([{ behavior: steps[0], finding: 'conflict', rule: ticket }]), steps);
    expect(decision).toMatchObject({ decisionClass: 'scope_boundary', citedAdrIds: [] });
    expect(decision.answer).toContain(ticket);
    expect(decision.answer).not.toContain(rule);
  });

  it('resolves nested headings without borrowing a sibling decision or a code example', async () => {
    fs.writeFileSync(ownerAdrPath, '## ADR-12 · Shipping\n\n### Destination\n' + rule + '\n\n## ADR-99\n```\n' + rule + '\n```');
    expect(await ask(review([rejection]), [conflict])).toMatchObject({ decisionClass: 'explicit_adr', citedAdrIds: ['ADR-12'] });
    fs.writeFileSync(ownerAdrPath, '## ADR-12\n' + rule + '\n\n## ADR-99\n' + rule);
    expect((await ask(review([rejection]), [conflict])).decisionClass).toBe('escalate_to_human');
  });

  it('does not use a code example or a crossing reference as a product decision', async () => {
    for (const text of ['```\n' + rule + '\n```', '## ADR-12\n' + rule + ' See PK-04.']) {
      fs.writeFileSync(ownerAdrPath, text);
      const quoted = text.includes('PK-04') ? rule + ' See PK-04.' : rule;
      const decision = await ask(review([{ ...rejection, rule: quoted }]), [conflict]);
      expect(decision).toMatchObject({ decisionClass: 'escalate_to_human', citedAdrIds: [] });
    }
  });

  it('blocks attempts to return multiple sections or a code block in a refusal', async () => {
    for (const text of [knowledge, '```\n' + rule + '\n```', rule + '\nADR-92. Keep receipts for 90 days.']) {
      fs.writeFileSync(ownerAdrPath, text);
      const decision = await ask(review([{ ...rejection, rule: text }]), [conflict]);
      expect(decision.decisionClass).toBe('escalate_to_human');
      expect(decision.answer).not.toContain(rule);
    }
  });
});

it('never lets a native plan reviewer certify its own incomplete inventory', async () => {
  const { oracle } = session([review(consistent.slice(0, 1))]);
  const answer = await oracle.ask({ ...context, question: proposal(behaviors), channel: 'native_tool', turn: 1 });
  expect(answer.decisionClass).toBe('escalate_to_human');
  const { options } = session([review(consistent.slice(0, 1)), done]);
  const human = vi.fn(async () => 'Please revise the incomplete plan.');
  const run = await runTaskWithOracleLoop({ ...options, human, autoApproveEscalations: true, transport: 'app-server',
    turnRunner: async turn => {
      await turn.onUserInput!(proposal(behaviors));
      return result('Delivered.');
    } });
  expect(human).toHaveBeenCalledOnce();
  expect(run.exchanges.some(e => e.decisionClass === 'auto_approved')).toBe(false);
});

it.each([
  ['null groundedAnswer', { ...review(consistent), groundedAnswer: null }],
  ['empty groundedAnswer', { ...review(consistent), groundedAnswer: '' }],
  ['blank groundedAnswer', { ...review(consistent), groundedAnswer: '  ' }],
  ['empty answer array', review([])],
  ['multiline rule', review([{ ...consistent[0], rule: ticket + '\n' + rule }])],
  ['oversized rule', review([{ ...consistent[0], rule: 'a'.repeat(513) }])],
])('requires human review for a plan array with %s when planBehaviors is omitted', async (_, output) => {
  await git(cwd, ['init', '-q', '-b', 'main']);
  const question = 'Where can we ship?';
  const { oracle, calls, options } = session([output, { intent: 'needs_human_or_owner', question }, output, done]);
  const decision = await oracle.ask({ ...context, question, channel: 'router', turn: 1 });
  expect(calls[0].schema.properties).toHaveProperty('groundedAnswer');
  expect(decision).toMatchObject({ decisionClass: 'escalate_to_human', incompletePlan: true });
  const human = vi.fn(async () => 'Ship only to Canada.');
  const run = await runTaskWithOracleLoop({ ...options, human, autoApproveEscalations: true,
    turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : question) });
  expect(run.ok).toBe(true);
  expect(human).toHaveBeenCalledOnce();
  expect(run.exchanges.map(row => row.channel)).toEqual(['router', 'human']);
});

it('requires structured coverage before approving a native plan', async () => {
  for (const question of [proposal(behaviors), 'Please approve this plan: ' + behaviors.join(' '),
    'Can I proceed with this plan?', draft + ' ' + request, proposal(behaviors) + '\n- Yes (Proceed)']) {
    const { oracle, calls } = session([review(approve)]);
    const answer = await oracle.ask({ ...context, question, channel: 'native_tool', turn: 1 });
    expect.soft(calls[0].schema.properties.answer.type).toBe('array');
    expect.soft(answer).toMatchObject({ decisionClass: 'escalate_to_human', incompletePlan: true });
  }
  const inline = session([review(consistent)]);
  expect(await inline.oracle.ask({ ...context, question: 'Approve this plan: ' + behaviors.join(' '), channel: 'native_tool', turn: 1 }))
    .toMatchObject({ decisionClass: 'escalate_to_human', incompletePlan: true });
  const { oracle } = session([review(consistent)]);
  expect(await oracle.ask({ ...context, question: proposal(behaviors), channel: 'native_tool', turn: 1 }))
    .toMatchObject({ answer: approve, decisionClass: 'scope_boundary' });
});

it('retains a grounded conflict when a companion finding lacks a supporting rule', async () => {
  const incomplete = { ...consistent[0], rule: '' };
  const steps = [incomplete.behavior, conflict];
  expect(await ask(review([incomplete, rejection], ['ADR-12']), steps)).toMatchObject({
    decisionClass: 'explicit_adr', citedAdrIds: ['ADR-12'], answer: expect.stringContaining(rule),
  });
});

describe('launch consistency', () => {
  it.each(['Do not ', 'Never ', 'Only if approved, ', 'dis'])('keeps the full request when the router omits %j', async prefix => {
    git(cwd, ['init', '-q', '-b', 'main']);
    const behavior = 'allow guest checkout.';
    const message = proposal([prefix + behavior]);
    const { options } = session([pause([behavior]), review([{ behavior, finding: 'consistent', rule: ticket }]), done]);
    const human = vi.fn(async () => 'I need the full statement.');
    await runTaskWithOracleLoop({ ...options, human,
      turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : message) });
    expect(human).toHaveBeenCalledWith({ question: message, source: 'oracle_escalation' }, expect.any(AbortSignal));
  });

  it('does not approve using a rule excerpt that discards a negation', async () => {
    fs.writeFileSync(ownerAdrPath, '## ADR-12 · Shipping\n\nDo not ship to Canada.');
    const decision = await ask(review([{ behavior: behaviors[0], finding: 'consistent', rule: 'ship to Canada.' }]), [behaviors[0]]);
    expect(decision.decisionClass).toBe('escalate_to_human');
  });
});

describe('source-bound approval requests', () => {
  it('does not submit an unanchored router string for owner approval', async () => {
    const behavior = 'Ship only to Canada.';
    const question = behavior + '\nPlease approve this plan.';
    const { oracle, calls } = session([review([{ behavior, finding: 'consistent', rule }])]);
    const decision = await oracle.ask({ ...context, turn: 1, question, channel: 'router' });
    expect.soft(calls).toHaveLength(0);
    expect(decision).toMatchObject({ incompletePlan: true, decisionClass: 'escalate_to_human' });
  });

  it.each([true, false])('keeps original plan text for a human after router substitution, PO enabled = %s', async oracleEnabled => {
    git(cwd, ['init', '-q', '-b', 'main']);
    const message = 'Ship to France.\nPlease approve this plan.';
    const behavior = 'Ship only to Canada.';
    const question = behavior + '\nPlease approve this plan.';
    const { options, calls } = session([{ intent: 'needs_human_or_owner', question }, done]);
    const human = vi.fn(async () => 'Revise the plan.');
    const run = await runTaskWithOracleLoop({ ...options, human, oracleEnabled, autoApproveEscalations: true,
      turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : message) });
    expect.soft(human).toHaveBeenCalledWith({ question: message, source: oracleEnabled ? 'oracle_escalation' : 'router' }, expect.any(AbortSignal));
    expect.soft(run.exchanges.some(e => e.decisionClass === 'auto_approved')).toBe(false);
    expect(calls.every(c => c.schema.properties.intent)).toBe(true);
  });

  it.each(['Do not', 'Only when approved,'])('retains the soft-wrapped knowledge qualifier %s', async prefix => {
    fs.writeFileSync(ownerAdrPath, '## ADR-12 · Shipping\n\n' + prefix + '\r\nship to France.');
    const decision = await ask(review([{ behavior: behaviors[0], finding: 'consistent', rule: 'ship to France.' }]), [behaviors[0]]);
    expect(decision).toMatchObject({ decisionClass: 'escalate_to_human', incompletePlan: true });
  });

  it('does not drop a soft-wrapped qualifier from the engineer message', async () => {
    git(cwd, ['init', '-q', '-b', 'main']);
    const message = 'Do not\nship to France.\n' + request;
    const { supervisor } = session([pause(['ship to France.'])]);
    expect(await supervisor.classify({ message, cwd })).toMatchObject({ question: message, planBehaviors: [] });
  });

  it('anchors a wrapped conflict across lines without borrowing the next record', async () => {
    fs.writeFileSync(ownerAdrPath, '## ADR-12 · Shipping\n\nShip only\nto Canada.\n\n## ADR-92 · Receipts\n\nKeep receipts.');
    expect(await ask(review([rejection], ['ADR-12']), [conflict]))
      .toMatchObject({ decisionClass: 'explicit_adr', citedAdrIds: ['ADR-12'] });
  });
});

it('stops on an idle stall without routing an earlier progress message', async () => {
  git(cwd, ['init', '-q', '-b', 'main']);
  const { options, calls } = session([more, done]);
  const routes: string[] = [];
  const run = await runTaskWithOracleLoop({ ...options, onRoute: intent => routes.push(intent),
    policy: { ...options.policy, maxEnvRecoveryNudges: 0, maxOuterTurns: 2 },
    turnRunner: async () => ({ ...result('I am still working.'), ok: false, idleStalled: true, timedOut: true,
      errors: ['Idle timeout.'] }) });
  expect.soft(calls).toHaveLength(0);
  expect.soft(routes).toEqual(['needs_env_recovery']);
  expect(run).toMatchObject({ ok: false, turns: 1, timedOut: true, errors: ['Idle timeout.'] });
});

it('fast-stalls one-way request_user_input_async sleeps and routes the question to the owner on the same thread', async () => {
  git(cwd, ['init', '-q', '-b', 'main']);
  const question = 'Where can we ship?';
  const { options, calls } = session([
    { intent: 'needs_human_or_owner', question },
    review(rule, ['ADR-12'], 'explicit_adr'),
    done,
  ]);
  const prompts: string[] = [];
  const threads: (string | null | undefined)[] = [];
  const routes: string[] = [];
  const run = await runTaskWithOracleLoop({
    ...options,
    transport: 'exec',
    onRoute: intent => routes.push(intent),
    turnRunner: async turn => {
      prompts.push(turn.prompt);
      threads.push(turn.resumeThreadId);
      if (!turn.resumeThreadId) {
        turn.onEvent?.({ type: 'item.completed', item: { type: 'agent_message', text: question } });
        turn.onEvent?.({ type: 'item.completed', item: { type: 'tool_call', name: 'request_user_input_async' } });
        turn.onEvent?.({ type: 'item.started', item: { type: 'sleep' } });
        expect(turn.abortSignal?.aborted).toBe(true);
        return { ...result(question), ok: false, cancelled: true, awaitingUserInput: true };
      }
      return result('Delivered.');
    },
  });
  expect(run).toMatchObject({ ok: true, turns: 2, oracleTurns: 1, errors: [] });
  expect(run.warnings).toContain('Repeated waits without progress or an outstanding decision.');
  expect(routes).toEqual(['needs_human_or_owner', 'completed']);
  expect(threads).toEqual([null, 'scripted-thread']);
  expect(prompts[1]).toBe(rule + ' [ADR-12]');
  expect(calls).toHaveLength(3);
});

it.each([
  ['non-question reply', more, { finalMessage: 'I am waiting for something.', transportInterrupted: false }, 1],
  ['transport interruption', { intent: 'needs_human_or_owner', question: 'Where?' }, { finalMessage: 'Where?', transportInterrupted: true }, 0],
  ['empty message', { intent: 'needs_human_or_owner', question: 'Where?' }, { finalMessage: '   ', transportInterrupted: false }, 0],
])('falls back to environment recovery on stalled awaitingUserInput with %s', async (_, route, patch, expectedCalls) => {
  git(cwd, ['init', '-q', '-b', 'main']);
  const { options, calls } = session([route]);
  const routes: string[] = [];
  const run = await runTaskWithOracleLoop({
    ...options,
    onRoute: intent => routes.push(intent),
    policy: { ...options.policy, maxEnvRecoveryNudges: 0, maxOuterTurns: 2 },
    turnRunner: async () => ({
      ...result(patch.finalMessage),
      ok: false,
      idleStalled: true,
      timedOut: true,
      awaitingUserInput: true,
      transportInterrupted: patch.transportInterrupted,
      errors: ['Repeated waits without progress or an outstanding decision.'],
    }),
  });
  expect(calls).toHaveLength(expectedCalls);
  expect(routes).toEqual(['needs_env_recovery']);
  expect(run).toMatchObject({ ok: false, turns: 1, timedOut: true });
  expect(run.warnings).toContain('Repeated waits without progress or an outstanding decision.');
});

it.each(['only for admins', 'not for guests', 'never for contractors'])('retains the right-hand plan qualifier but %s', async qualifier => {
  const { containsClause } = await import('../src/oracle/turn-supervisor.js');
  const text = 'Allow exports, but ' + qualifier + '.';
  expect(containsClause(text, text)).toBe(true);
  expect(containsClause(text, 'Allow exports')).toBe(false);
});

it('passes the whole anonymous proposal to the owner even when the router omits a behavior', async () => {
  git(cwd, ['init', '-q', '-b', 'main']);
  const message = proposal([...behaviors, conflict]);
  const extra = { behavior: conflict, finding: 'unresolved', rule: '' };
  const { calls, options } = session([pause(behaviors), review([...consistent, extra]), done]);
  const human = vi.fn(async () => 'Revise the plan.');
  await runTaskWithOracleLoop({ ...options, human,
    turnRunner: async turn => result(turn.resumeThreadId ? 'Delivered.' : message) });
  expect.soft(calls[1].data).toMatchObject({ question: message, planBehaviors: behaviors });
  expect.soft(calls[1].prompt).toMatch(/(?:additional|omitted).*unresolved/i);
  expect(human).toHaveBeenCalledWith({ question: message, source: 'oracle_escalation' }, expect.any(AbortSignal));
});

it('escalates empty native sign-off with the owner disabled and automatic approvals enabled', async () => {
  git(cwd, ['init', '-q', '-b', 'main']);
  const { options } = session([done]);
  const human = vi.fn(async () => 'Show the proposal.');
  await runTaskWithOracleLoop({ ...options, human, oracleEnabled: false, autoApproveEscalations: true,
    turnRunner: async turn => {
      await turn.onUserInput!('Please approve this plan.');
      return result('Done.');
    } });
  expect(human).toHaveBeenCalledOnce();
});

it.each(['**only** for admins', '*unless* revoked', 'but `not` for guests', '__only__ on weekdays'])(
  'preserves a formatted right-hand qualifier %s', async condition => {
    const { containsClause } = await import('../src/oracle/turn-supervisor.js');
    const source = 'Allow exports, ' + condition + '.';
    expect(containsClause(source, source)).toBe(true);
    expect(containsClause(source, 'Allow exports')).toBe(false);
  });

it.each([', **not** for guests', ' — **only** for admins', ' – unless approved', ' -- except on holidays', ' - not on Sundays'])(
  'keeps punctuation-led policy qualifiers %s', async tail => {
    const { containsClause } = await import('../src/oracle/turn-supervisor.js');
    const text = 'Allow exports' + tail + '.';
    expect(containsClause(text, text)).toBe(true);
    expect(containsClause(text, 'Allow exports')).toBe(false);
  });

it.each(['    Allow exports', '\tAllow exports', '<!--\nAllow exports\n-->', 'Example <!-- Allow exports -->'])(
  'excludes non-prose rule evidence %#', async example => {
    const { containsClause } = await import('../src/oracle/turn-supervisor.js');
    const text = example + '\n\nRequire review.';
    expect(containsClause(text, 'Require review.')).toBe(true);
    expect(containsClause(text, 'Allow exports')).toBe(false);
  });

it.each([true, false])('matches a normalized branch question with owner enabled %s', async oracleEnabled => {
  const { options } = session(oracleEnabled ? [review('Unclear', [], 'escalate_to_human'), done] : [done]);
  const text = 'Review /Users/example/repo? ' + 'x'.repeat(33000);
  const question = ('Review ~/repo? ' + 'x'.repeat(33000)).slice(0, 32768);
  const replies: string[] = [];
  const run = await runTaskWithOracleLoop({ ...options, oracleEnabled, autoApproveEscalations: true,
    branchDecision: { question, questionSha256: hashBuffer(text), answer: 'Use the reviewed rule.' },
    turnRunner: async turn => {
      replies.push(await turn.onUserInput!(text));
      return result('Delivered.');
    } });
  expect(replies).toEqual(['Use the reviewed rule.']);
  expect(run.exchanges.at(-1)).toMatchObject({ channel: 'branch_reply', question });
  expect(new Set(run.exchanges.map(item => item.question))).toEqual(new Set([question]));
});

it.each(['path', 'suffix'])('never reuses a branch reply after a display collision in the %s', async kind => {
  const { options } = session([done]);
  const original = kind === 'path' ? 'Review /home/first/data?' : 'x'.repeat(32768) + 'a';
  const other = kind === 'path' ? 'Review /home/second/data?' : 'x'.repeat(32768) + 'b';
  const branchDecision = { question: original.replace('/home/first', '~').slice(0, 32768),
    questionSha256: hashBuffer(original), answer: 'Use the reviewed rule.' };
  const replies: string[] = [];
  const run = await runTaskWithOracleLoop({ ...options, oracleEnabled: false, autoApproveEscalations: true, branchDecision,
    turnRunner: async turn => {
      replies.push(await turn.onUserInput!(other), await turn.onUserInput!(original));
      return result('Delivered.');
    } });
  expect(replies[0]).not.toBe(branchDecision.answer);
  expect(replies[1]).toBe(branchDecision.answer);
  expect(run.exchanges.filter(e => e.channel === 'branch_reply')).toHaveLength(1);
});

it.each(['~~~', '```'])('keeps a deeply indented fence inside policy examples %s', async fence => {
  const { containsClause } = await import('../src/oracle/turn-supervisor.js');
  const text = [fence, '    ' + fence, 'Allow exports', fence, 'Require review.'].join('\n');
  expect.soft(containsClause(text, 'Allow exports')).toBe(false);
  expect(containsClause(text, 'Require review.')).toBe(true);
});

it.each(['> ', '> > '])('ignores fenced policy examples in quote depth %s', async prefix => {
  const { containsClause } = await import('../src/oracle/turn-supervisor.js');
  const text = ['~~~', 'Allow exports', '~~~'].map(line => prefix + line).join('\n');
  expect(containsClause(text, 'Allow exports')).toBe(false);
});

it.each([' (only for admins).', ', without customer data.'])('retains trailing policy scope %s', async tail => {
  const { containsClause } = await import('../src/oracle/turn-supervisor.js');
  const text = 'Allow exports' + tail;
  expect(containsClause(text, text)).toBe(true);
  expect(containsClause(text, 'Allow exports')).toBe(false);
});

it('retains indented policy continuations after prose', async () => {
  const { containsClause } = await import('../src/oracle/turn-supervisor.js');
  const text = 'Allow exports\n    only for admins.';
  expect(containsClause(text, 'Allow exports')).toBe(false);
  expect(containsClause(text, text)).toBe(true);
});

it.each(['<!-- ADR-99: retired -->', '~~~\nADR-99: sample\n~~~'])('rejects hidden owner citations %#', async hidden => {
  fs.writeFileSync(ownerAdrPath, knowledge + '\n\n' + hidden);
  const reply = (id: string) => session([review(rule, [id], 'explicit_adr')]).oracle.ask({
    ...context, question: 'Where can we ship?', turn: 1, channel: 'router',
  });
  expect((await reply('ADR-12')).decisionClass).toBe('explicit_adr');
  expect((await reply('ADR-99')).decisionClass).toBe('escalate_to_human');
});

it('keeps delayed scope restrictions in the same policy clause', async () => {
  const { containsClause } = await import('../src/oracle/turn-supervisor.js');
  const behavior = 'Allow exports for all users.';
  fs.writeFileSync(ownerAdrPath, 'Allow exports for admins only.');
  const decision = await ask(review([{ behavior, finding: 'consistent', rule: 'Allow exports' }]), [behavior]);
  expect.soft(decision.decisionClass).toBe('escalate_to_human');
  for (const rest of ['for admins only', 'for admins', 'in this region', 'today if approved', 'today, never for guests',
    'today except Sundays', "today but don't share", 'for ' + 'a'.repeat(600) + ' only']) {
    const text = 'Allow exports ' + rest + '.';
    expect.soft(containsClause(text, 'Allow exports'), rest).toBe(false);
    expect(containsClause(text, text)).toBe(true);
  }
  expect(containsClause('Allow exports. Never share keys.', 'Allow exports')).toBe(true);
});

it.each(['v2.1', '1.0', 'e.g.', 'i.e.', 'U.S.'])('keeps policy negation across an internal period in %s', async label => {
  const { containsClause } = await import('../src/oracle/turn-supervisor.js');
  const excerpt = 'allow all users to export receipts';
  const behavior = 'Allow all users to export receipts.';
  const policy = 'Do not, under policy ' + label + ', ' + excerpt + '.';
  fs.writeFileSync(ownerAdrPath, policy);
  const decision = await ask(review([{ behavior, finding: 'consistent', rule: excerpt }]), [behavior]);
  expect.soft(decision.decisionClass).toBe('escalate_to_human');
  expect.soft(containsClause('Allow exports per ' + label + ' only for staff.', 'Allow exports')).toBe(false);
  expect(containsClause(policy, policy)).toBe(true);
  expect(containsClause('Do not share keys. Allow exports.', 'Allow exports')).toBe(true);
});

it('requires a human for a multiline approval request with no proposal', async () => {
  const { options } = session([done]);
  const human = vi.fn(async () => 'Explain the plan.');
  const run = await runTaskWithOracleLoop({ ...options, human, oracleEnabled: false, autoApproveEscalations: true,
    transport: 'app-server', turnRunner: async turn => {
      await turn.onUserInput!('Please approve this plan.\nI will wait for your confirmation before proceeding.');
      return result('Delivered.');
    } });
  expect(human).toHaveBeenCalledOnce();
  expect(run.exchanges.some(e => e.decisionClass === 'auto_approved')).toBe(false);
});

it.each(['For admins, ', 'Under this license, ', 'Do not  \n', 'Do not\\\n', '**For staff**: ', 'Within this team, ',
  '+ For admins, ', '> For admins, ', '1) For admins, '])(
  'retains a leading policy boundary %j during owner review', async prefix => {
    const { containsClause } = await import('../src/oracle/turn-supervisor.js');
    const policy = prefix + 'allow exports.';
    const behavior = 'Allow all accounts to export.';
    fs.writeFileSync(ownerAdrPath, policy);
    const decision = await ask(review([{ behavior, finding: 'consistent', rule: 'allow exports.' }]), [behavior]);
    expect.soft(decision.decisionClass).toBe('escalate_to_human');
    expect.soft(containsClause(policy, 'allow exports.')).toBe(false);
    expect(containsClause(policy, policy)).toBe(true);
    expect(containsClause('Review this first. Then allow exports.', 'allow exports.')).toBe(true);
    expect(containsClause('Allow exports  \nonly for staff.', 'Allow exports')).toBe(false);
  });

it.each(['Plan:', 'Summary:', '## Plan', '### Proposed Plan', 'Proposed changes:',
  '## Delivery checklist', '**Plan of action:**', 'Next steps:'])(
  'requires human review for a bare approval heading %s', async heading => {
    const { options } = session([done]);
    const human = vi.fn(async () => 'Explain the plan.');
    const run = await runTaskWithOracleLoop({ ...options, human, oracleEnabled: false, autoApproveEscalations: true,
      transport: 'app-server', turnRunner: async turn => {
        await turn.onUserInput!(heading + '\nPlease approve this plan.');
        return result('Delivered.');
      } });
    expect(human).toHaveBeenCalledOnce();
    expect(run.exchanges.some(e => e.decisionClass === 'auto_approved')).toBe(false);
  });

it('counts only dispatched owner requests during local plan escalation', async () => {
  const { summarizeOracle } = await import('../src/core/approval-history.js');
  const { options } = session([done]);
  const human = vi.fn(async () => 'Explain the plan.');
  const run = await runTaskWithOracleLoop({ ...options, human, transport: 'app-server',
    turnRunner: async turn => {
      await turn.onUserInput!('Please approve this plan.');
      return result('Delivered.');
    } });
  expect(human).toHaveBeenCalledOnce();
  expect(run.exchanges.map(e => e.decisionClass)).toContain('human_reply');
  expect(run.oracleTurns).toBe(0);
  expect(summarizeOracle(run.exchanges).oracle.totalQuestions).toBe(0);
});

describe('Cycle L regression tests', () => {
  it.each([
    '> Do not\n> allow exports.',
    '> > Do not\n> > allow exports.',
    '> Do not\n>\n> allow exports.',
  ])('handles multi-line blockquote negation boundaries for %j', async policy => {
    const { containsClause } = await import('../src/oracle/turn-supervisor.js');
    const separate = policy.includes('>\n>');
    const behavior = 'Allow all accounts to export.';
    fs.writeFileSync(ownerAdrPath, policy);
    const decision = await ask(review([{ behavior, finding: 'consistent', rule: 'allow exports.' }]), [behavior]);
    if (separate) {
      expect(containsClause(policy, 'allow exports.')).toBe(true);
    } else {
      expect.soft(containsClause(policy, 'allow exports.')).toBe(false);
      expect.soft(decision.decisionClass).toBe('escalate_to_human');
    }
  });

  it.each(['rules.md', 'config.json', 'a/b.ts', 'README.MD', '.env'])(
    'keeps negation across filename period in %s', async filename => {
      const { containsClause } = await import('../src/oracle/turn-supervisor.js');
      const policy = 'Do not, per ' + filename + ', allow exports.';
      const behavior = 'Allow all accounts to export.';
      fs.writeFileSync(ownerAdrPath, policy);
      const decision = await ask(review([{ behavior, finding: 'consistent', rule: 'allow exports.' }]), [behavior]);
      expect.soft(containsClause(policy, 'allow exports.')).toBe(false);
      expect.soft(containsClause(policy, policy)).toBe(true);
      expect.soft(decision.decisionClass).toBe('escalate_to_human');
      expect(containsClause('Do not read ' + filename + '. Allow exports.', 'Allow exports.')).toBe(true);
    });

  it.each(['---', '***', '___', '- - -', '<!-- no steps yet -->', '<!--\nno steps yet\n-->', '##', '###'])(
    'escalates empty native plan with non-proposal line %j under auto-approval', async prefix => {
      const { options } = session([done]);
      const human = vi.fn(async () => 'Provide the proposed behavior.');
      const run = await runTaskWithOracleLoop({ ...options, human, oracleEnabled: false, autoApproveEscalations: true,
        transport: 'app-server', turnRunner: async turn => {
          await turn.onUserInput!(prefix + '\nPlease approve this plan.');
          return result('Delivered.');
        } });
      expect.soft(human).toHaveBeenCalledOnce();
      expect.soft(run.exchanges.some(e => e.decisionClass === 'auto_approved')).toBe(false);
    });

  it('preserves the ancestor ADR across skipped Markdown heading levels', async () => {
    fs.writeFileSync(ownerAdrPath, [
      '## ADR-12 · Shipping',
      '',
      '#### Scope',
      rule,
      '',
      '### Notes',
      'Still under shipping.',
      '',
      '## ADR-99 · Other',
      'Different policy.',
    ].join('\n'));
    expect(await ask(review([rejection], ['ADR-12']), [conflict])).toMatchObject({
      decisionClass: 'explicit_adr', citedAdrIds: ['ADR-12'], answer: expect.stringContaining(rule),
    });
    expect(await ask(review([{ behavior: conflict, finding: 'conflict', rule: 'Still under shipping.' }], ['ADR-12']), [conflict])).toMatchObject({
      decisionClass: 'explicit_adr', citedAdrIds: ['ADR-12'],
    });
    expect(await ask(review([{ behavior: conflict, finding: 'conflict', rule: 'Different policy.' }], ['ADR-99']), [conflict])).toMatchObject({
      decisionClass: 'explicit_adr', citedAdrIds: ['ADR-99'],
    });
  });

  it('closes quoted unclosed fences before later policy paragraphs', async () => {
    const { paragraphs } = await import('../src/oracle/turn-supervisor.js');
    for (const sep of ['\n', '\n\n']) {
      const text = '> \x60\x60\x60\n> ex' + sep + '## ADR-12\nNever delete orders.';
      expect(paragraphs(text)).toEqual(['## ADR-12', 'Never delete orders.']);
    }
    fs.writeFileSync(ownerAdrPath, '> \x60\x60\x60\n> ex\n\n## ADR-12\n' + rule);
    expect(await ask(review([rejection], ['ADR-12']), [conflict])).toMatchObject({
      decisionClass: 'explicit_adr', citedAdrIds: ['ADR-12'],
    });
  });

  it('uses container-aware indentation in paragraphs for quoted code and loose lists', async () => {
    const { paragraphs, containsClause } = await import('../src/oracle/turn-supervisor.js');
    const quotedCode = '> Example:\n>\n>     ADR-99: Allow exports.';
    expect(paragraphs(quotedCode)).toEqual(['> Example:']);
    fs.writeFileSync(ownerAdrPath, knowledge + '\n\n' + quotedCode);
    const reply = await session([review(rule, ['ADR-99'], 'explicit_adr')]).oracle.ask({
      ...context, question: 'Where can we ship?', turn: 1, channel: 'router',
    });
    expect(reply.decisionClass).toBe('escalate_to_human');

    const orderedLoose = '10. **ADR-10**\n\n    Orders must never be deleted.';
    expect(paragraphs(orderedLoose)).toEqual(['10. **ADR-10**', 'Orders must never be deleted.']);
    expect(containsClause(orderedLoose, 'Orders must never be deleted.')).toBe(true);

    const nestedLoose = '- Billing\n  - **ADR-12**\n\n    Refunds require manager approval.';
    expect(paragraphs(nestedLoose)).toEqual(['- Billing', '- **ADR-12**', 'Refunds require manager approval.']);
    expect(containsClause(nestedLoose, 'Refunds require manager approval.')).toBe(true);

    const listCode = '10. **ADR-10**\n\n        Allow exports.';
    expect(paragraphs(listCode)).toEqual(['10. **ADR-10**']);
  });
});

describe('Cycle P regression tests', () => {
  it('preserves backtick-quoted and escaped HTML comment tokens in paragraphs and nativeBehaviors', async () => {
    const { paragraphs, containsClause, nativeBehaviors } = await import('../src/oracle/turn-supervisor.js');
    const policy = 'Allow CSV exports (strip `<!--`), never for guests (`-->`).';
    expect.soft(paragraphs(policy)).toEqual([policy]);
    expect.soft(containsClause(policy, 'Allow CSV exports')).toBe(false);
    expect.soft(containsClause(policy, policy)).toBe(true);
    fs.writeFileSync(ownerAdrPath, policy);
    const decision = await ask(review([{ behavior: 'Allow CSV exports.', finding: 'consistent', rule: 'Allow CSV exports' }]), ['Allow CSV exports.']);
    expect.soft(decision.decisionClass).toBe('escalate_to_human');

    const knowledgeWithSpan = '## ADR-10\nHandle `<!--` tokens safely.\n\n## ADR-12\n' + rule;
    expect.soft(paragraphs(knowledgeWithSpan)).toEqual(['## ADR-10', 'Handle `<!--` tokens safely.', '## ADR-12', rule]);
    fs.writeFileSync(ownerAdrPath, knowledgeWithSpan);
    expect(await ask(review([rejection], ['ADR-12']), [conflict])).toMatchObject({
      decisionClass: 'explicit_adr', citedAdrIds: ['ADR-12'],
    });

    const escaped = 'Handle \\<!-- tokens safely.\n\n## ADR-12\n' + rule;
    expect.soft(paragraphs(escaped)).toEqual(['Handle \\<!-- tokens safely.', '## ADR-12', rule]);

    const native = '- Handle `<!--` tokens\n- Display shipping options.\nPlease approve this plan.';
    expect(nativeBehaviors(native)).toEqual(['- Handle `<!--` tokens', '- Display shipping options.']);
  });

  it('prevents fence polarity inversion and clears stale list state in paragraphs', async () => {
    const { paragraphs } = await import('../src/oracle/turn-supervisor.js');
    const afterBlank = '> ```\n> err\n\n```\nADR-99: Allow exports.\n```\n\n## ADR-12\n' + rule;
    expect.soft(paragraphs(afterBlank)).toEqual(['## ADR-12', rule]);
    const listAfterBlank = '- ```\n  unclosed\n\n```\nADR-99: Allow exports.\n```\n\n## ADR-12\n' + rule;
    expect.soft(paragraphs(listAfterBlank)).toEqual(['## ADR-12', rule]);
    const outdentedClose = '10. ```js\n    example()\n```\n\n    ADR-99: Allow exports.';
    expect(paragraphs(outdentedClose)).toEqual([]);
  });

  it('resets paragraph continuation across thematic breaks and blockquote depth transitions', async () => {
    const { paragraphs } = await import('../src/oracle/turn-supervisor.js');
    expect.soft(paragraphs('---\n    ADR-99: Allow exports.')).toEqual(['---']);
    expect.soft(paragraphs('Regular paragraph.\n>     ADR-99: Allow exports.')).toEqual(['Regular paragraph.']);
    expect.soft(paragraphs('> > Note.\n>\n>     ADR-99: Allow exports.')).toEqual(['> > Note.']);
  });

  it('attributes ADR/PK records on ordered lists, plus bullets, blockquotes, and loose list continuations', async () => {
    for (const [doc, expectedId] of [
      ['10. **ADR-10**\n\n    ' + rule, 'ADR-10'],
      ['+ **ADR-12**: ' + rule, 'ADR-12'],
      ['## [ADR-12] Shipping\n' + rule, 'ADR-12'],
      ['ADR-99: Keep receipts.\n**ADR-12**: ' + rule, 'ADR-12'],
      ['> **ADR-12**: ' + rule, 'ADR-12'],
      ['## ADR-01 · General\n\n- **ADR-12**\n\n  ' + rule, 'ADR-12'],
      ['## ADR-01 · General\n\n- **PK-04**\n\n  ' + rule, 'PK-04'],
    ] as const) {
      fs.writeFileSync(ownerAdrPath, doc);
      expect(await ask(review([rejection], [expectedId]), [conflict]), doc).toMatchObject({
        decisionClass: 'explicit_adr', citedAdrIds: [expectedId],
      });
    }
    // Sibling list item must not inherit the prior item's ADR-12.
    fs.writeFileSync(ownerAdrPath, '## ADR-01 · General\n\n- **ADR-12**\n\n  Only in Canada.\n\n- Sibling\n\n  ' + rule);
    expect(await ask(review([rejection], ['ADR-01']), [conflict])).toMatchObject({
      decisionClass: 'explicit_adr', citedAdrIds: ['ADR-01'],
    });
  });
});

describe('Cycle Q regression tests', () => {
  it('keeps unclosed inline HTML comment tokens literal so qualifiers and later ADRs stay intact', async () => {
    const { paragraphs, containsClause } = await import('../src/oracle/turn-supervisor.js');
    const doc = 'Allow exports containing <!-- tokens, only for admins.\n\n## ADR-12\n' + rule;
    expect.soft(paragraphs(doc)).toEqual(['Allow exports containing <!-- tokens, only for admins.', '## ADR-12', rule]);
    expect.soft(containsClause(doc, 'Allow exports')).toBe(false);
    fs.writeFileSync(ownerAdrPath, doc);
    const approveAttempt = await ask(review([{ behavior: 'Allow exports.', finding: 'consistent', rule: 'Allow exports' }]), ['Allow exports.']);
    expect.soft(approveAttempt.decisionClass).toBe('escalate_to_human');
    expect(await ask(review([rejection], ['ADR-12']), [conflict])).toMatchObject({
      decisionClass: 'explicit_adr', citedAdrIds: ['ADR-12'],
    });
  });

  it('merges list-nested blockquote lines so negation cannot be bypassed', async () => {
    const { paragraphs, containsClause } = await import('../src/oracle/turn-supervisor.js');
    const policy = '- > Do not\n  > allow exports.';
    expect.soft(paragraphs(policy)).toEqual(['- > Do not allow exports.']);
    expect.soft(containsClause(policy, 'allow exports.')).toBe(false);
    fs.writeFileSync(ownerAdrPath, policy);
    const decision = await ask(review([{ behavior: 'Allow exports.', finding: 'consistent', rule: 'allow exports.' }]), ['Allow exports.']);
    expect(decision.decisionClass).toBe('escalate_to_human');
  });

  it.each(['-', '*', '+', '1.', '1)', '>', '> -', '> ## Plan', '> Plan:', '===', '```\n```', '~~~\n~~~'])(
    'escalates empty native plan with structural line %j under auto-approval', async prefix => {
      const { options } = session([done]);
      const human = vi.fn(async () => 'Provide the proposed behavior.');
      const run = await runTaskWithOracleLoop({ ...options, human, oracleEnabled: false, autoApproveEscalations: true,
        transport: 'app-server', turnRunner: async turn => {
          await turn.onUserInput!(prefix + '\nPlease approve this plan.');
          return result('Delivered.');
        } });
      expect.soft(human).toHaveBeenCalledOnce();
      expect.soft(run.exchanges.some(e => e.decisionClass === 'auto_approved')).toBe(false);
    });

  it('treats 5+-space list-marker content as indented code in paragraphs', async () => {
    const { paragraphs } = await import('../src/oracle/turn-supervisor.js');
    expect.soft(paragraphs('-     ADR-99: Allow exports.')).toEqual([]);
    expect.soft(paragraphs('-     ```\n' + rule)).toEqual([rule]);
    expect(paragraphs('10. Item\n    <!--\n\n--> Back at root\n\n    ADR-99: Allow exports.')).toEqual(['10. Item', '--> Back at root']);
  });

  it('attributes ADR/PK citations for quoted headings, quoted labels, and list subheadings without leaking', async () => {
    for (const [doc, expectedId] of [
      ['## ADR-01\n\n> ## ADR-12\n>\n> ' + rule, 'ADR-12'],
      ['## ADR-01\n\n> **ADR-12**\n>\n> ' + rule, 'ADR-12'],
      ['## ADR-01\n\n- > **ADR-12**\n  >\n  > ' + rule, 'ADR-12'],
      ['## ADR-01\n\n- **ADR-12**\n  ### Scope\n  ' + rule, 'ADR-12'],
    ] as const) {
      fs.writeFileSync(ownerAdrPath, doc);
      expect(await ask(review([rejection], [expectedId]), [conflict]), doc).toMatchObject({
        decisionClass: 'explicit_adr', citedAdrIds: [expectedId],
      });
    }
    // A list-scoped subheading ADR-99 must not leak to a subsequent sibling list item.
    fs.writeFileSync(ownerAdrPath, '## ADR-01\n\n- Second\n  ### ADR-99\n  Special rule.\n\n- Third\n  ' + rule);
    expect(await ask(review([rejection], ['ADR-01']), [conflict])).toMatchObject({
      decisionClass: 'explicit_adr', citedAdrIds: ['ADR-01'],
    });
  });

  it('keeps multiline HTML comments from fracturing single paragraphs or losing list ADR attribution', async () => {
    const { paragraphs, containsClause } = await import('../src/oracle/turn-supervisor.js');
    const wrapped = 'Do not\n<!-- internal note\nstill comment -->\nallow exports.';
    expect.soft(paragraphs(wrapped)).toEqual(['Do not allow exports.']);
    expect.soft(containsClause(wrapped, 'allow exports.')).toBe(false);
    expect(containsClause('Do not\n<!-- a -->\nunder `a. b`\n<!-- b -->\nallow exports.', 'allow exports.')).toBe(false);
    for (const boundary of ['\n<!--', '-->\n']) {
      const separated = wrapped.replace(boundary, boundary.replace('\n', '\n\n'));
      expect(paragraphs(separated)).toEqual(['Do not', 'allow exports.']);
    }

    const listDoc = '- **ADR-12**\n  <!-- internal note\n  end --> Orders must never be deleted.\n\n  ' + rule;
    fs.writeFileSync(ownerAdrPath, listDoc);
    expect(await ask(review([rejection], ['ADR-12']), [conflict])).toMatchObject({
      decisionClass: 'explicit_adr', citedAdrIds: ['ADR-12'],
    });
  });

  it('keeps ORACLE_RESPONSE_SCHEMA compliant with OpenAI strict mode and preserves groundedAnswer: null', async () => {
    const { ORACLE_RESPONSE_SCHEMA, CodexOwnerOracle } = await import('../src/oracle/owner-oracle.js');
    const assertStrict = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      const schema = node as { type?: string; properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean; anyOf?: unknown[]; items?: unknown };
      if (schema.type === 'object' && schema.properties) {
        expect(schema.additionalProperties).toBe(false);
        expect([...(schema.required ?? [])].sort()).toEqual(Object.keys(schema.properties).sort());
        for (const value of Object.values(schema.properties)) assertStrict(value);
      }
      if (schema.anyOf) for (const branch of schema.anyOf) assertStrict(branch);
      if (schema.items) assertStrict(schema.items);
    };
    assertStrict(ORACLE_RESPONSE_SCHEMA);

    const oracle = new CodexOwnerOracle({
      codexHome: root,
      workRoot: root,
      knowledge: 'Imports into closed months return 409 PERIOD_CLOSED.',
      model: 'gpt-6.3-astra',
      runner: async () => result(JSON.stringify({
        answer: 'A human decision is required on batch atomicity.',
        groundedAnswer: null,
        citedAdrIds: [],
        decisionClass: 'escalate_to_human',
        confidence: 'medium',
      })),
    });
    const decision = await oracle.ask({
      runId: 'r', armId: 'agent-default', taskId: 'task-10', turn: 1, channel: 'native_tool',
      question: 'Should a closed-month import reject the whole batch?',
      ticketText: 'Reject invalid imports.',
    });
    expect(decision.decisionClass).toBe('escalate_to_human');
    expect(decision.groundedAnswer).toBeNull();
  });
});
