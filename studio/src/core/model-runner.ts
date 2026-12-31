import { codexHarness, externalHarness, type TurnOptions, type TurnResult, type TurnRunner } from './harness.js';
import { defaultHarness } from './harness-contract.js';
import { isExternalHarness, runHarness } from './harness-registry.js';
import { describeHarness, registeredHarness, verifyBinary } from './harness-runtime.js';
import { retryTurn } from './backoff.js';
import { CompatibilityError, modelFindings } from './compatibility.js';
import path from 'node:path';
import { httpCompletion, startModelBridge } from './http-model.js';
import { ModelStore, parameterValues, runModel, saveModels, type ModelRecord, type HttpModel, type ModelParameters } from './models.js';
import { readLocalJson } from './safe-files.js';
import { requireValid } from './packs.js';
import { createIsolatedCodexHome, prepareEmptyRuntime, redactSecrets } from './codex-home.js';
import { addUsage, emptyUsage, parseTurnUsage, ReasoningEffortSchema, type RunState, type RunConfig } from './types.js';
import type { Profile } from './profiles.js';

export function selectedModelIds(config: RunConfig, profile: Profile) {
  return new Set([config.model, profile.router.model, profile.owner.model, config.judgeModel]);
}

// Validate and pin the same records, even if a registration changes during preparation.
export function resolveModels(studioRoot: string, profile: Profile, config: RunConfig,
  selected = registeredHarness(studioRoot, config.harness), explicitEffort?: RunConfig['reasoningEffort']) {
  const registry = new ModelStore(studioRoot);
  const { models } = registry.list();
  const issues = modelFindings(models, { ...config, reasoningEffort: explicitEffort }, profile, describeHarness(selected));
  if (issues.length) throw new CompatibilityError(issues);
  const ids = selectedModelIds(config, profile);
  const records = [...ids].map(id => registry.resolve(id, models));
  bindAgentParameters(records[0], config, explicitEffort);
  const customModels = models.filter(m => m.origin === 'custom' && ids.has(m.id)).map(m => m.id);
  return { customModels, save: (dir: string) => saveModels(dir, records) };
}

export function bindAgentParameters(main: ModelRecord, config: RunConfig, explicitEffort?: RunConfig['reasoningEffort']) {
  requireValid(main.runner !== 'http-adapter' || main.bridge, 'Enable the Codex bridge to use an HTTP model as the agent.');
  const values = { ...config.modelParams };
  if (main.paramsSchema.properties.reasoningEffort && explicitEffort && values.reasoningEffort === undefined) {
    values.reasoningEffort = explicitEffort;
  }
  try { config.modelParams = parameterValues(main, values); }
  catch { throw new CompatibilityError([{ code: 'model_parameter', role: 'agent', detail: main.id }]); }
  if (config.modelParams.reasoningEffort) config.reasoningEffort = ReasoningEffortSchema.parse(config.modelParams.reasoningEffort);
}

// The persisted benchmark default is not a CLI override for models without levels.
export function agentEffort(state: RunState, dir: string) {
  const model = runModel(dir, state, state.config.model);
  return model.runner === 'codex-cli' && !model.paramsSchema.properties.reasoningEffort
    ? undefined : state.config.reasoningEffort;
}

type RuntimeRoles = { stage?: boolean; gate?: boolean; judge?: string };

export function needsCodexRuntime(state: RunState, dir: string, { stage, gate, judge }: RuntimeRoles) {
  const { config, profile } = state;
  if ((stage || judge) && (config.harness ?? defaultHarness) === defaultHarness) return true;
  const native = (id: string) => runModel(dir, state, id).runner === 'codex-cli';
  return !!((stage && native(profile.router.model)) ||
    ((gate || (stage && config.oracleEnabled)) && native(profile.owner.model)) ||
    (judge && native(judge)));
}

export function prepareRunRuntime(state: RunState, dir: string, roles: RuntimeRoles, targetDir = state.codexHomeDir) {
  if (!needsCodexRuntime(state, dir, roles)) return prepareEmptyRuntime(targetDir);
  createIsolatedCodexHome({ targetDir, model: state.config.model, reasoningEffort: agentEffort(state, dir) });
}

async function auxiliary(model: HttpModel, opts: TurnOptions, rejected?: TurnOptions['onInterruptedUsage']): Promise<TurnResult> {
  const started = performance.now();
  const schema = opts.outputSchemaPath ? readLocalJson(opts.outputSchemaPath, 1024 * 1024, null) : undefined;
  const signals = opts.abortSignal ? [opts.abortSignal] : [];
  if (opts.timeoutSec > 0) signals.push(AbortSignal.timeout(Math.min(opts.timeoutSec * 1000, 2_147_483_647)));
  const signal = AbortSignal.any(signals);
  let usage = emptyUsage();
  try {
    const chat = await httpCompletion(model, { messages: [{ role: 'user', content: opts.prompt }],
      schema, effort: opts.reasoningEffort, signal,
      onUsage: raw => { usage = parseTurnUsage(raw); } });
    const { message } = chat.choices[0];
    requireValid(!message.tool_calls.length && message.content.trim(), 'The auxiliary model must return a text response.');
    return {
      ok: true, exitCode: 0, cancelled: false, timedOut: false, threadId: null, usage,
      finalMessage: redactSecrets(message.content), elapsedMs: Math.round(performance.now() - started), warnings: [], errors: [],
      commands: [], fileChanges: [], rawJsonlPath: null,
    };
  } catch (error) {
    if (usage.totalTokens) rejected?.(usage);
    signal.throwIfAborted(); // Keep a local timeout distinct from caller cancellation.
    throw error;
  }
}

export function modelRunner(resolve: (id: string) => ModelRecord, runner = codexHarness.runTurn,
  params: ModelParameters = {}): TurnRunner {
  const invoke = async (opts: TurnOptions, rejected?: TurnOptions['onInterruptedUsage']) => {
    const model = resolve(opts.model);
    if (model.runner === 'codex-cli') {
      const { verbosity, serviceTier, reasoningSummary } = parameterValues(model, params);
      const level = model.paramsSchema.properties.reasoningEffort;
      const reasoningEffort = level ? opts.reasoningEffort ?? ReasoningEffortSchema.parse(level.default) : undefined;
      requireValid(!level || reasoningEffort && level.enum?.includes(reasoningEffort), 'Unsupported reasoning effort.');
      return runner({
        ...opts, reasoningEffort, onInterruptedUsage: rejected ?? opts.onInterruptedUsage,
        ...(typeof verbosity === 'string' ? { verbosity } : {}),
        ...(serviceTier === 'fast' ? { serviceTier } : {}),
        ...(typeof reasoningSummary === 'string' ? { reasoningSummary } : {}),
      });
    }
    requireValid(model.runner === 'http-adapter', 'Harness models cannot be used for auxiliary calls.');
    if (opts.blind) return auxiliary(model, opts, rejected);
    const provider = await startModelBridge(model, params, opts.abortSignal, opts.onUsageProgress);
    try {
      const turn = await runner({ ...opts, provider });
      // The CLI may have reported only a prefix of the successful requests.
      // Preserve complete CLI receipts, including their cache breakdown.
      const observed = addUsage(turn.usage, provider.rejectedUsage);
      const answer = { ...turn, usage: observed.totalTokens < provider.billedUsage.totalTokens ? provider.billedUsage : observed };
      if (provider.failure && (!answer.ok || !answer.finalMessage.trim())) {
        const { finishReason, status, code } = provider.failure;
        return { ...answer, finishReason, status: finishReason ? 422 : status,
          ...(code && { errors: [...answer.errors, code] }),
          retryAfterSec: provider.failure.retryAfterSec, transportInterrupted: provider.failure.interrupted };
      }
      return answer;
    } catch (error) {
      // There is no TurnResult for retryTurn to charge when the harness throws.
      if (provider.billedUsage.totalTokens) opts.onInterruptedUsage?.(provider.billedUsage);
      throw error;
    } finally { provider.close(); }
  };
  return async opts => {
    if (!opts.blind) return invoke(opts);
    let interrupted = emptyUsage();
    function charge(usage: TurnResult['usage']) {
      interrupted = addUsage(interrupted, usage);
      opts.onInterruptedUsage?.(interrupted);
    }
    const turn = await retryTurn(attempt => invoke(attempt, charge), opts, partial => charge(partial.usage));
    return { ...turn, usage: addUsage(interrupted, turn.usage) };
  };
}
export function runModelRunner(state: RunState, runDir: string, override?: TurnRunner, agent = false, armId?: string): TurnRunner {
  const dir = path.resolve(runDir);
  const resolve = (id: string) => runModel(dir, state, id);
  if (!agent) return modelRunner(resolve, override);
  const record = runHarness(dir, state);
  if (isExternalHarness(record)) {
    const model = resolve(state.config.model);
    requireValid(model.runner === 'harness' && armId && Object.hasOwn(state.arms, armId), 'Missing harness model or arm.');
    return externalHarness(record, model, { dir, armId, docker: state.isolationMode === 'docker',
      runtimeDigest: state.harnessRuntimeDigest, params: state.config.modelParams }).runTurn;
  }
  const run = override ?? codexHarness.runTurn;
  return modelRunner(resolve, opts => {
    if (state.isolationMode === 'docker' && !opts.docker) {
      requireValid(armId && Object.hasOwn(state.arms, armId) && opts.ephemeral && opts.sandbox === 'read-only',
        'Missing Docker workspace for the agent turn.');
      // Handoff answers see only the checkout. The schema stays outside the mount.
      let prompt = opts.prompt;
      if (opts.outputSchemaPath) {
        const schema = readLocalJson(opts.outputSchemaPath, 256 * 1024);
        requireValid(schema);
        prompt += '\n\nReturn one JSON object conforming to this schema:\n' + JSON.stringify(schema);
      }
      return run({ ...opts, prompt, docker: {
        studioRoot: path.dirname(path.dirname(dir)), armDir: path.join(dir, 'arms', armId), runtimeDigest: state.harnessRuntimeDigest,
      } });
    }
    if (!override && !opts.docker) verifyBinary(record, state.harnessRuntimeDigest);
    return run(opts.docker ? { ...opts, docker: { ...opts.docker, runtimeDigest: state.harnessRuntimeDigest } } : opts);
  }, state.config.modelParams);
}
