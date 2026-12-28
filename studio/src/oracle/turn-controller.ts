import { deadlines } from '../core/process.js';
import { retryTurn, withBackoffPolicy, type BackoffPolicy } from '../core/backoff.js';
import { hashBuffer } from '../core/hash.js';
import { decisionQuestion } from '../core/public-output.js';
import { redactSecrets } from '../core/codex-home.js';
import { codexHarness, type TurnOptions, type TurnResult, type TurnRunner } from '../core/harness.js';
import type { Profile } from '../core/profiles.js';
import { addUsage, emptyUsage, type ArmId, type OracleExchange, type TokenUsage } from '../core/types.js';
import type { HumanHandler } from './human-inbox.js';
import { buildOracleExchange, type OracleBackend, type OracleDecision } from './owner-oracle.js';
import { nativeBehaviors, type SupervisorBackend, type TurnIntent } from './turn-supervisor.js';
import { escalationApproval } from '../core/approval-history.js';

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

interface MultiTurnTaskResult extends Pick<TurnResult,
  'ok' | 'threadId' | 'usage' | 'elapsedMs' | 'finalMessage' | 'commands' | 'fileChanges' |
  'errors' | 'warnings' | 'timedOut' | 'cancelled'> {
  exitReason?: 'cap_reached' | 'task_failed';
  turns: number;
  oracleTurns: number;
  oracleUsage: TokenUsage;
  routerUsage?: TokenUsage;
  exchanges: OracleExchange[];
}

const continuePrompt = 'Please continue the work and finish the handoff.';
const recoverPrompt = 'Please retry the interrupted step within the current permissions, then continue.';
const wrapPrompt = 'Please wrap up now. Verify what you can and send the final handoff, including any remaining limitations.';

export async function runTaskWithOracleLoop(opts: MultiTurnTaskOptions): Promise<MultiTurnTaskResult> {
  const runner = opts.turnRunner ?? codexHarness.runTurn;
  const result: MultiTurnTaskResult = {
    ok: false, threadId: null, turns: 0, oracleTurns: 0, usage: emptyUsage(), routerUsage: emptyUsage(),
    oracleUsage: emptyUsage(), elapsedMs: 0, finalMessage: '', commands: [], fileChanges: [],
    errors: [], warnings: [], exchanges: [], timedOut: false, cancelled: false,
  };
  const expiry = new AbortController();
  const signal = opts.abortSignal ? AbortSignal.any([opts.abortSignal, expiry.signal]) : expiry.signal;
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

  // A native interaction stays inside the current agent turn. A routed
  // decision resumes that same thread. Both use the same escalation chain.
  async function answer(text: string, channel: 'native_tool' | 'router',
    { request, planBehaviors, isBlocking = true }: { request?: AbortSignal; planBehaviors?: string[]; isBlocking?: boolean }) {
    const active = request ? AbortSignal.any([signal, request]) : signal;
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
      } catch {
        decision = { answer: 'A human decision is required.', decisionClass: 'escalate_to_human',
          citedAdrIds: [], confidence: 'medium', elapsedMs: 0, usage: observed,
          incompletePlan: !!planBehaviors || !!nativeBehaviors(question) };
      } finally { opts.onWaitingOracle?.(false); }
      incompletePlan = !!decision.incompletePlan;
      recordOwner(decision.usage);
      result.oracleTurns++;
      log(buildOracleExchange(input, decision));
      checkBudget();
      active.throwIfAborted();
      if (decision.decisionClass !== 'escalate_to_human') {
        const citations = decision.citedAdrIds.length ? ` [${decision.citedAdrIds.join(', ')}]` : '';
        return redactSecrets(decision.answer.trim() + citations);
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
      log({ ...inputForLog(input), channel: 'auto_approve', requestChannel: channel, answer: escalationApproval,
        ...(planBehaviors?.length && { planBehaviors: planBehaviors.map(redactSecrets) }),
        citedAdrIds: [], decisionClass: 'auto_approved', confidence: 'high', usage: emptyUsage(),
        elapsedMs: 0, timestamp: new Date().toISOString() });
      return escalationApproval;
    }
    const human = opts.human;
    if (!human) throw new Error('Human reply handler unavailable.');
    const start = performance.now();
    const ask = () => human({
      question, source: opts.oracleEnabled ? 'oracle_escalation' : channel, ...(!isBlocking && { isBlocking }),
    }, active);
    const response = await (isBlocking ? pause(ask) : ask());
    const reply = redactSecrets(response.trim());
    active.throwIfAborted();
    if (!reply) throw new Error('The human answer was empty.');
    log({ ...inputForLog(input), channel: 'human', answer: reply, citedAdrIds: [], decisionClass: 'human_reply',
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
  // A server can retire a nonblocking request and immediately issue a new one.
  // Wait for the previous inbox and its concurrency slot to unwind before reuse.
  let answers = Promise.resolve();
  function nativeInput(question: string, request?: AbortSignal, isBlocking?: boolean) {
    const response = answers.then(() => answer(question, 'native_tool', { request, isBlocking }));
    answers = response.then(() => undefined, () => undefined); // The caller receives the original rejection.
    return response;
  }
  try {
    for (;;) {
      checkBudget();
      result.turns++;
      const turn = await withBackoffPolicy(policy, () => retryTurn(run => runner({ ...run, transport }), {
        codexHome: opts.codexHome, cwd: opts.cwd, model: opts.model, reasoningEffort: opts.reasoningEffort,
        sandbox: opts.sandbox, addDirs: opts.addDirs, env: opts.env, toolBoundary: opts.toolBoundary, prompt, transport,
        docker: opts.docker, controllerTurn: result.turns, rawJsonlPath: opts.rawJsonlPath, lastMessagePath: opts.lastMessagePath,
        nativeUsage, resumeThreadId: result.threadId, timeoutSec: opts.timeoutSec, idleStallMinutes: opts.policy.idleStallMinutes,
        abortSignal: signal, onUsageProgress: opts.onUsageProgress, onUserInput: nativeInput, onInterruptedUsage: chargeAgent,
        onEvent: event => {
          if (event.type === 'transport.fallback') transport = 'exec';
          opts.onEvent?.(event);
        },
      }, partial => {
        record(partial);
        checkBudget();
        opts.verifyBoundary?.();
      }, remaining));
      await answers;
      record(turn);
      checkBudget();
      if (turn.cancelled || signal?.aborted) {
        result.cancelled = true;
        if (!signal?.aborted) result.errors.push(redactSecrets(turn.errors[0] || 'The harness cancelled this turn.'));
        break;
      }
      opts.verifyBoundary?.();
      if (turn.timedOut && !turn.idleStalled) {
        result.timedOut = true;
        throw new Error('The task time budget expired.');
      }
      let intent: TurnIntent;
      let question = '';
      let planBehaviors: string[] | undefined;
      if (!turn.ok && (turn.transportInterrupted || turn.idleStalled || !result.finalMessage.trim())) {
        // Progress emitted before an idle stall is not a request to continue.
        result.warnings.push(...turn.errors);
        intent = 'needs_env_recovery';
      } else {
        const recordRouter = decisionUsage('routerUsage');
        const route = await withBackoffPolicy(policy, () => opts.supervisor.classify({
          message: result.finalMessage, cwd: opts.cwd, abortSignal: signal,
          onInvalidUsage: recordRouter, onInterruptedUsage: recordRouter,
        }));
        recordRouter(route.usage);
        checkBudget();
        intent = !turn.ok && route.intent === 'completed' ? 'needs_env_recovery' : route.intent;
        question = opts.oracleEnabled ? route.question : route.directQuestion ?? route.question;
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
    result.errors.push(result.cancelled ? 'Cancelled.' : expiry.signal.aborted ? 'The task time budget expired.' :
      redactSecrets(error instanceof Error ? error.message : 'The agent turn failed.'));
  }
  await answers;
  clock.stop();
  result.elapsedMs = Math.round(clock.elapsed());
  return result;
}
