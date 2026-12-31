import { deadlines } from '../core/process.js';
import { ModelRequestError, providerLimitReason, retryTurn, withBackoffPolicy, type BackoffPolicy } from '../core/backoff.js';
import { ExecutionFaultError, isExecutionFaultError, type ExecutionFault } from '../core/execution-fault.js';
import { hashBuffer } from '../core/hash.js';
import { decisionQuestion } from '../core/public-output.js';
import { redactSecrets } from '../core/codex-home.js';
import { codexHarness, type TurnOptions, type TurnResult, type TurnRunner } from '../core/harness.js';
import type { Profile } from '../core/profiles.js';
import { addUsage, emptyUsage, type ArmId, type OracleExchange, type RequestChannel, type TokenUsage } from '../core/types.js';
import { forgeConversation, type ForgeBinding, type ForgeEntry } from '../forge/conversation.js';
import type { HumanHandler } from './human-inbox.js';
import { buildOracleExchange, type OracleBackend, type OracleDecision } from './owner-oracle.js';
import { nativeBehaviors, resolveHandoff, type SupervisorBackend, type TurnIntent } from './turn-supervisor.js';
import { escalationApproval } from '../core/approval-history.js';
import { sleepGuard } from './sleep-guard.js';

export interface MultiTurnTaskOptions extends Pick<TurnOptions,
  'codexHome' | 'cwd' | 'model' | 'reasoningEffort' | 'addDirs' | 'toolBoundary' | 'env' | 'timeoutSec' |
  'transport' | 'docker' | 'abortSignal' | 'onEvent' | 'onUsageProgress'> {
  runId: string;
  armId: ArmId;
  taskId: string;
  sandbox: 'workspace-write';
  initialPrompt: string;
  ticketText: string;
  rawJsonlPath: string;
  lastMessagePath: string;
  oracleEnabled: boolean;
  autoApproveEscalations?: boolean;
  studioRoot?: string;
  catalogRoots?: readonly (string | undefined)[];
  branchDecision?: { question: string; questionSha256?: string; answer: string };
  oracle: OracleBackend | null;
  supervisor: SupervisorBackend;
  forge?: ForgeBinding;
  policy: Profile['loopPolicy'];
  human?: HumanHandler;
  backoff?: Pick<BackoffPolicy, 'wait' | 'random'>;
  turnRunner?: TurnRunner;
  onOracleExchange?: (ex: OracleExchange) => void;
  onWaitingOracle?: (waiting: boolean) => void;
  onUsage?: (result: Pick<MultiTurnTaskResult, 'usage' | 'routerUsage' | 'oracleUsage'>, agentReceipt?: boolean) => void;
  onRoute?: (intent: TurnIntent, turn: number) => void;
  verifyBoundary?: () => void;
}

export interface MultiTurnTaskResult extends Pick<TurnResult,
  'ok' | 'threadId' | 'usage' | 'elapsedMs' | 'finalMessage' | 'commands' | 'fileChanges' |
  'errors' | 'warnings' | 'timedOut' | 'cancelled'> {
  exitReason?: 'cap_reached' | 'task_failed';
  fault?: ExecutionFault;
  turns: number;
  oracleTurns: number;
  oracleUsage: TokenUsage;
  routerUsage?: TokenUsage;
  exchanges: OracleExchange[];
}

const continuePrompt = 'Please continue the work and finish the handoff.';
const recoverPrompt = 'Please retry the interrupted step within the current permissions, then continue.';
const wrapPrompt = 'Please wrap up now. Verify what you can and send the final handoff, including any remaining limitations.';

function formatCitations(ids: string[]) {
  return ids.length ? ` [${ids.join(', ')}]` : '';
}

function legacyConstraints(answer: string) {
  const sentences = answer.trim().split(/(?<=[.!?])\s+|[\r\n]+/);
  const rules = sentences.filter(sentence =>
    !/\bhuman\s+(?:clarification|decision|confirmation|approval|input|review)\b/i.test(sentence) &&
    !/\b(?:a human must|(?:requires?|needs?) a human|(?:confirmed|decided|approved|clarified) by a human)\b(?!-)/i.test(sentence) &&
    !/\b(?:is|are|remains?) (?:unresolved|undecided|unclear|unspecified)[.!?]?$/i.test(sentence));
  // Only recover rules from a recognizable mixed reply. An unrecognized
  // escalation on its own is not evidence of a product constraint.
  return rules.length < sentences.length ? rules.join(' ').trim() : '';
}

export async function runTaskWithOracleLoop(opts: MultiTurnTaskOptions): Promise<MultiTurnTaskResult> {
  const runner = opts.turnRunner ?? codexHarness.runTurn;
  const result: MultiTurnTaskResult = {
    ok: false, threadId: null, turns: 0, oracleTurns: 0, usage: emptyUsage(), routerUsage: emptyUsage(),
    oracleUsage: emptyUsage(), elapsedMs: 0, finalMessage: '', commands: [], fileChanges: [],
    errors: [], warnings: [], exchanges: [], timedOut: false, cancelled: false,
  };
  const expiry = new AbortController();
  const forgeFailure = new AbortController();
  const signal = AbortSignal.any([expiry.signal, forgeFailure.signal, ...(opts.abortSignal ? [opts.abortSignal] : [])]);
  const expire = () => expiry.abort(new Error('The task time budget expired.'));
  const clock = deadlines(opts.timeoutSec * 1000, 0, expire);
  let recovery = 0;
  let wrapSent = false;
  let transport = opts.transport;
  const nativeUsage = transport === 'app-server' ? {} : undefined;
  let prompt = opts.initialPrompt;
  function checkBudget() {
    if (opts.timeoutSec > 0 && clock.elapsed() >= opts.timeoutSec * 1000) expire();
    signal.throwIfAborted();
  }
  function remaining() {
    checkBudget();
    return opts.timeoutSec > 0 ? Math.max(.001, opts.timeoutSec - clock.elapsed() / 1000) : 0;
  }
  async function pause<T>(work: () => Promise<T>) {
    checkBudget();
    clock.pause();
    try { return await work(); }
    finally { clock.resume(); }
  }
  const policy: BackoffPolicy = {
    ...opts.backoff, pause,
    notify: info => opts.onEvent?.({ type: 'transport.backoff', ...info }),
  };
  const log = (exchange: OracleExchange) => {
    // The escalation and its corrective reply must count as one question.
    if (opts.branchDecision) {
      if (opts.branchDecision.questionSha256) exchange.questionSha256 = hashBuffer(exchange.question);
      exchange.question = decisionQuestion(exchange.question, opts.catalogRoots ?? opts.studioRoot);
    }
    result.exchanges.push(exchange);
    opts.onOracleExchange?.(exchange);
  };

  // Retry notifications and the final receipt are cumulative for one decision.
  // Replace that decision's contribution without charging earlier attempts twice.
  function decisionUsage(key: 'routerUsage' | 'oracleUsage') {
    const before = result[key]!;
    return (total: TokenUsage) => {
      result[key] = addUsage(before, total);
      opts.onUsage?.(result);
    };
  }

  async function classify(message: string, active: AbortSignal, forge?: ForgeEntry) {
    const recordRouter = decisionUsage('routerUsage');
    const route = await withBackoffPolicy(forge ? { ...policy, pause: undefined } : policy, () => opts.supervisor.classify({
      message, cwd: opts.cwd, abortSignal: active,
      ...(forge && { forge: { channel: forge.channel, labels: forge.labels } }),
      onInvalidUsage: recordRouter, onInterruptedUsage: recordRouter,
    }));
    recordRouter(route.usage);
    checkBudget();
    active.throwIfAborted();
    // Apply the same delivery rule to alternate supervisor backends.
    return resolveHandoff(message, opts.oracleEnabled || !route.directQuestion ? route : { ...route, question: route.directQuestion });
  }

  // Native and Forge interactions stay inside the agent turn. A routed
  // decision resumes that same thread. All use the same escalation chain.
  async function answer(text: string, channel: RequestChannel,
    { request, planBehaviors, isBlocking = true }: { request?: AbortSignal; planBehaviors?: string[]; isBlocking?: boolean }) {
    const active = request ?? signal;
    active.throwIfAborted();
    // Leading indentation can make the first line a Markdown code block.
    const question = redactSecrets(text.trimEnd());
    if (!question.trim()) throw new Error('A decision request must contain a question.');
    const input = {
      runId: opts.runId, armId: opts.armId, taskId: opts.taskId, turn: result.turns,
      channel, question, ticketText: opts.ticketText, abortSignal: active, ...(planBehaviors && { planBehaviors }),
    };
    const proposed = planBehaviors ?? nativeBehaviors(question);
    let incompletePlan = channel === 'native_tool' ? proposed?.length === 0 : !!proposed && !planBehaviors?.length;
    let escalation: OracleDecision | undefined;
    if (opts.oracleEnabled && incompletePlan) {
      log({ ...buildOracleExchange(input, { answer: 'A human must confirm what the proposed plan would change.',
        citedAdrIds: [], decisionClass: 'escalate_to_human', confidence: 'medium', usage: emptyUsage(),
        elapsedMs: 0, incompletePlan: true }), localOnly: true });
    } else if (opts.oracleEnabled) {
      opts.onWaitingOracle?.(true);
      const recordOwner = decisionUsage('oracleUsage');
      let observed = emptyUsage();
      const onUsage = (total: TokenUsage) => { observed = total; recordOwner(total); };
      let decision: OracleDecision;
      try {
        if (!opts.oracle) throw new Error('No owner service.');
        const backoff = isBlocking ? policy : { ...policy, pause: undefined };
        decision = await withBackoffPolicy(backoff, () => opts.oracle!.ask({ ...input, onUsage }));
        observed = decision.usage;
        if (!decision.answer?.trim()) throw new Error('No product decision.');
        if (decision.decisionClass === 'escalate_to_human' && !decision.incompletePlan) escalation = decision;
      } catch (error) {
        if (active.aborted || (error instanceof Error && error.name === 'AbortError') || isExecutionFaultError(error)) {
          throw error;
        }
        decision = { answer: 'A human decision is required.', decisionClass: 'escalate_to_human',
          citedAdrIds: [], confidence: 'medium', elapsedMs: 0, usage: observed,
          incompletePlan: !!planBehaviors || !!nativeBehaviors(question) };
      } finally { opts.onWaitingOracle?.(false); }
      incompletePlan = !!decision.incompletePlan;
      recordOwner(decision.usage);
      checkBudget();
      active.throwIfAborted();
      result.oracleTurns++;
      log(buildOracleExchange(input, decision));
      if (decision.decisionClass !== 'escalate_to_human') {
        return redactSecrets(decision.answer.trim() + formatCitations(decision.citedAdrIds));
      }
    }
    // A repeated escalation on the corrected point already has an explicit
    // human answer. Do not approve it a second time or apply it to other issues.
    const correction = opts.branchDecision;
    if (correction && (correction.questionSha256 ? correction.questionSha256 === hashBuffer(question)
      : correction.question.trimEnd() === question)) {
      log({ ...inputForLog(input), channel: 'branch_reply', requestChannel: channel,
        answer: correction.answer,
        citedAdrIds: [], decisionClass: 'corrected_decision', confidence: 'high', usage: emptyUsage(),
        elapsedMs: 0, timestamp: new Date().toISOString() });
      return correction.answer;
    }
    if (opts.autoApproveEscalations === true && !incompletePlan) {
      active.throwIfAborted();
      const grounded = escalation
        ? (escalation.groundedAnswer !== undefined ? (escalation.groundedAnswer?.trim() || '') : legacyConstraints(escalation.answer))
        : '';
      const citedAdrIds = grounded && escalation ? escalation.citedAdrIds : [];
      // The audit records the fixed approval separately from the owner's rules.
      log({ ...inputForLog(input), channel: 'auto_approve', requestChannel: channel, answer: escalationApproval,
        ...(planBehaviors?.length && { planBehaviors: planBehaviors.map(redactSecrets) }),
        citedAdrIds, decisionClass: 'auto_approved', confidence: 'high', usage: emptyUsage(),
        elapsedMs: 0, timestamp: new Date().toISOString() });
      return grounded ? redactSecrets(grounded + formatCitations(citedAdrIds) + '\n\n' + escalationApproval) : escalationApproval;
    }
    const human = opts.human;
    if (!human) throw new Error('Human reply handler unavailable.');
    const start = performance.now();
    const ask = () => human({
      question, source: opts.oracleEnabled ? 'oracle_escalation' : channel === 'native_tool' ? channel : 'router',
      ...(!isBlocking && { isBlocking }),
    }, active);
    const response = await (isBlocking ? pause(ask) : ask());
    const reply = redactSecrets(response.trim());
    active.throwIfAborted();
    if (!reply) throw new Error('The human answer was empty.');
    log({ ...inputForLog(input), channel: 'human', answer: reply, citedAdrIds: [], decisionClass: 'human_reply',
      ...((channel === 'forge_issue' || channel === 'forge_pr') && { requestChannel: channel }),
      confidence: 'high', usage: emptyUsage(), elapsedMs: Math.round(performance.now() - start), timestamp: new Date().toISOString() });
    return reply;
  }
  function inputForLog(input: { turn: number; question: string }) {
    return { runId: opts.runId, armId: opts.armId, taskId: opts.taskId, turn: input.turn, question: input.question };
  }

  const chargeAgent = (usage: TokenUsage) => {
    result.usage = addUsage(result.usage, usage);
    opts.onUsage?.(result, true);
  };
  const record = (turn: TurnResult) => {
    result.threadId = turn.threadId ?? result.threadId;
    chargeAgent(turn.usage);
    result.finalMessage = redactSecrets(turn.finalMessage);
    result.commands.push(...turn.commands);
    result.fileChanges.push(...turn.fileChanges);
    result.warnings.push(...turn.warnings);
  };
  async function runAttempt(run: TurnOptions, conversation?: ReturnType<typeof forgeConversation>) {
    const attempt = new AbortController();
    const active = AbortSignal.any([signal, attempt.signal]);
    const revisions = new Map<number, AbortController>();
    const guard = sleepGuard({ allowAsyncUserInput: !opts.docker && transport === 'app-server' });
    let stalled = false;
    // Serialize native and Forge decisions and drain them before the next attempt.
    let answers = Promise.resolve();
    let pending = 0;
    function enqueue<T>(work: () => Promise<T>) {
      pending++;
      const response = answers.then(work).finally(() => { pending--; guard.reset(); });
      answers = response.then(() => undefined, () => undefined); // The caller receives the original rejection.
      return response;
    }
    function poll() {
      if (!conversation || active.aborted) return;
      try {
        for (const entry of conversation.poll()) {
          const revision = entry.index === -1 ? new AbortController() : undefined;
          if (revision) {
            // An issue edit withdraws only that version's pending decision.
            revisions.get(entry.number)?.abort();
            revisions.set(entry.number, revision);
          }
          const request = revision ? AbortSignal.any([active, revision.signal]) : active;
          enqueue(async () => {
            request.throwIfAborted();
            const route = await classify(entry.message, request, entry);
            if (route.intent !== 'needs_human_or_owner') return;
            if (entry.index === -1) poll();
            request.throwIfAborted();
            const reply = await answer(route.question, entry.channel, {
              planBehaviors: route.planBehaviors, request, isBlocking: false,
            });
            request.throwIfAborted();
            conversation.reply(entry, reply);
          }).catch(error => {
            if (attempt.signal.aborted && !revision?.signal.aborted) conversation.requeue(entry);
            else if (!request.aborted) forgeFailure.abort(error);
          });
        }
      } catch {
        forgeFailure.abort(new Error('Could not read the active Forge conversation.'));
      }
    }
    let turn: TurnResult | undefined;
    const timer = conversation && setInterval(poll, 250);
    try {
      turn = await runner({ ...run, transport, abortSignal: active,
        onEvent(event) {
          run.onEvent?.(event);
          if (active.aborted || !guard.stalled(event) || pending) return;
          poll(); // A new question may have arrived since the last timer tick.
          if (!pending && !active.aborted) {
            stalled = true;
            attempt.abort();
          }
        },
        onUserInput(question, request, isBlocking) {
          poll();
          const local = request ? AbortSignal.any([active, request]) : active;
          return enqueue(() => answer(question, 'native_tool', { request: local, isBlocking })).catch(error => {
            if (isExecutionFaultError(error) && !local.aborted) forgeFailure.abort(error);
            throw error;
          });
        },
      });
    } finally {
      if (!turn || !turn.ok || turn.cancelled || turn.timedOut) attempt.abort();
      // The last question can itself change during classification or a human
      // wait. Keep polling until its replacement has also drained.
      poll();
      do {
        await answers;
        poll();
      } while (pending);
      clearInterval(timer);
    }
    if (stalled) return { ...turn, ok: false, cancelled: false, timedOut: true, idleStalled: true,
      errors: ['Repeated waits without progress or an outstanding decision.'] };
    return turn;
  }
  try {
    checkBudget();
    const conversation = opts.forge && forgeConversation(opts.forge);
    for (;;) {
      checkBudget();
      result.turns++;
      const turn = await withBackoffPolicy(policy, () => retryTurn(run => runAttempt(run, conversation), {
        codexHome: opts.codexHome, cwd: opts.cwd, model: opts.model, reasoningEffort: opts.reasoningEffort,
        sandbox: opts.sandbox, addDirs: opts.addDirs, env: opts.env, toolBoundary: opts.toolBoundary, prompt, transport,
        docker: opts.docker, controllerTurn: result.turns, rawJsonlPath: opts.rawJsonlPath, lastMessagePath: opts.lastMessagePath,
        nativeUsage, resumeThreadId: result.threadId, timeoutSec: opts.timeoutSec, idleStallMinutes: opts.policy.idleStallMinutes,
        abortSignal: signal, onUsageProgress: opts.onUsageProgress, onInterruptedUsage: chargeAgent,
        onEvent: event => {
          if (event.type === 'transport.fallback') transport = 'exec';
          opts.onEvent?.(event);
        },
      }, partial => {
        record(partial);
        checkBudget();
        opts.verifyBoundary?.();
      }, remaining));
      record(turn);
      checkBudget();
      if (turn.cancelled || signal?.aborted) {
        result.cancelled = true;
        result.fault = { category: 'cancelled' };
        if (!signal?.aborted) result.errors.push(redactSecrets(turn.errors[0] || 'The harness cancelled this turn.'));
        break;
      }
      opts.verifyBoundary?.();
      if (turn.timedOut && !turn.idleStalled) {
        result.timedOut = true;
        throw new Error('The task time budget expired.');
      }
      if (!turn.ok && !turn.timedOut) {
        const limit = providerLimitReason(turn.errors.join(' '), false, turn.status);
        if (limit) {
          throw new ExecutionFaultError(
            { category: 'provider_limit', reason: limit, ...(turn.status !== undefined && { status: turn.status }) },
            limit === 'quota_exhausted' ? 'Provider quota exhausted.' : 'Provider rate limit reached.',
          );
        }
      }
      let intent: TurnIntent;
      let question = '';
      let planBehaviors: string[] | undefined;
      const stalledQuestion = !turn.ok && !turn.transportInterrupted && !!turn.idleStalled &&
        !!turn.awaitingUserInput && !!result.finalMessage.trim();
      if (stalledQuestion) {
        result.warnings.push(...turn.errors);
        const route = await classify(result.finalMessage, signal);
        if (route.intent === 'needs_human_or_owner') {
          intent = route.intent;
          question = route.question;
          planBehaviors = route.planBehaviors;
        } else {
          intent = 'needs_env_recovery';
        }
      } else if (!turn.ok && (turn.transportInterrupted || turn.idleStalled || !result.finalMessage.trim())) {
        // Progress emitted before an idle stall is not a request to continue.
        result.warnings.push(...turn.errors);
        intent = 'needs_env_recovery';
      } else {
        const route = await classify(result.finalMessage, signal);
        intent = !turn.ok && route.intent === 'completed' ? 'needs_env_recovery' : route.intent;
        question = route.question;
        planBehaviors = route.planBehaviors;
      }
      opts.onRoute?.(intent, result.turns);
      if (intent === 'completed') { result.ok = turn.ok; break; }
      if (wrapSent) {
        result.exitReason = 'cap_reached';
        throw new Error('Work remained unfinished after the final handoff turn.');
      }
      if (intent === 'needs_env_recovery') {
        if (recovery >= opts.policy.maxEnvRecoveryNudges) {
          result.timedOut = !!turn.idleStalled;
          result.exitReason = result.timedOut ? 'cap_reached' : 'task_failed';
          throw new Error(turn.errors[0] || 'The environment did not recover within the retry budget.');
        }
        recovery++;
      }
      const capped = opts.policy.maxOuterTurns > 0 && result.turns >= opts.policy.maxOuterTurns;
      if (capped && opts.policy.onCap === 'stop') {
        result.exitReason = 'cap_reached';
        throw new Error('The outer turn limit was reached.');
      }
      if (!result.threadId && intent !== 'needs_env_recovery') throw new Error('Cannot continue without a thread ID.');
      const pendingPrompt = turn.resumeFailed || turn.startFailure === 'rejected' || !result.threadId;
      if (intent === 'needs_human_or_owner') prompt = await answer(question, 'router', { planBehaviors });
      else if (intent === 'needs_env_recovery') {
        // A resumed thread alone does not mean it received the pending decision.
        if (!pendingPrompt) prompt = recoverPrompt;
      } else prompt = continuePrompt;
      if (capped) {
        wrapSent = true;
        prompt = intent === 'needs_human_or_owner' || pendingPrompt ? `${prompt}\n\n${wrapPrompt}` : wrapPrompt;
      }
    }
  } catch (error) {
    result.cancelled = !!opts.abortSignal?.aborted;
    if (expiry.signal.aborted) result.timedOut = true;
    if (result.timedOut && !result.cancelled) result.exitReason = 'cap_reached';
    const faultError = isExecutionFaultError(error) ? error
      : isExecutionFaultError(forgeFailure.signal.reason) ? forgeFailure.signal.reason : undefined;
    if (result.cancelled) {
      result.fault = { category: 'cancelled' };
    } else if (faultError) {
      result.fault = faultError.fault;
    } else if (error instanceof ModelRequestError) {
      result.fault = {
        category: 'infrastructure',
        reason: error.finishReason ? 'finish_reason' : 'rejected',
        ...(error.status !== undefined && { status: error.status }),
      };
    } else if (error instanceof Error && error.name === 'AbortError') {
      result.fault = { category: 'cancelled' };
    }
    const displayError = faultError ?? error;
    result.errors.push(result.cancelled ? 'Cancelled.' : expiry.signal.aborted ? 'The task time budget expired.' :
      redactSecrets(displayError instanceof Error ? displayError.message : 'The agent turn failed.'));
  }
  clock.stop();
  result.elapsedMs = Math.round(clock.elapsed());
  return result;
}
