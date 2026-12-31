#!/usr/bin/env node
import { withInterrupt } from './core/process.js';
import { launchDefaults } from './core/launch-contract.js';
import { reportTrack } from './core/track-identity.js';
import { DEFAULT_STUDIO_PORT, parsePort, portGuidance } from './core/port.js';
import fs from 'node:fs';
import { commandMounts, workspace } from './core/workspace.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { runAgentCli } from './agent-cli.js';
import { redactSecrets } from './core/codex-home.js';
import { checkAdapterReadiness } from './adapters/registry.js';
import { publicOutput, withCatalogRoots } from './core/public-output.js';
import { Sandbox } from './core/catalog-schema.js';
import { pinWorkflow } from './adapters/declarative.js';
import { ModelStore } from './core/models.js';
import { resolveCatalogTrack } from './core/catalog.js';
import { assertSafeId } from './core/tracks.js';
import { DEFAULT_PROFILE_ID } from './core/profiles.js';
import { ArmIdSchema, BUILTIN_ARM_IDS, DEFAULT_MODEL_ID, maxRunConcurrency, modelParams, ReasoningEffortSchema, type ArmId } from './core/types.js';
import { BenchOrchestrator } from './engine/orchestrator.js';
import { openRunChannel } from './engine/detached.js';
import { locked } from './core/ownership-lock.js';
import { loadExamManifest, checkCatalogTrack } from './gate/exam-gate.js';
import { gradeRun } from './grader/runner.js';
import { createStudioServer } from './server/index.js';

const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const switches = new Set([
  'skip-llm-gate', 'skip-gate', 'no-grade', 'managed', 'auto-approve-escalations',
  'preserve-handoff-qa', 'skip-handoff-qa', 'skip-rework', 'run-rework', 'run-handoff-qa',
]);
const usage = {
  gate: 'gate <trackId> [--skip-llm-gate] [--model <id>]',
  run: `run <trackId> [--arms <ids>] [--harness <id>] [--model <id>] [--effort <level>] [--model-params <json>]
    [--concurrency <n>] [--profile <id>] [--oracle on|off] [--auto-approve-escalations] [--sandbox seatbelt|docker]
    [--timeout <seconds>] [--idle-stall-minutes <n>] [--max-outer-turns <n>] [--max-total-tokens <n>] [--max-consecutive-failures <n>]
    [--rework on|off] [--max-rework-rounds 0|1|2] [--handoff-qa on|off] [--judge-model <id>] [--skip-gate] [--disable-metrics <ids>] [--no-grade]`,
  grade: `grade <runId> [--skip-handoff-qa | --preserve-handoff-qa | --run-handoff-qa [--judge-model <id>]]
    [--skip-rework | --run-rework [--max-rework-rounds 1|2]] [--disable-metrics <ids>]`,
};

const allowed: Record<string, string[]> = {
  models: [], tracks: [], 'workflow-pin': [], workflows: ['sandbox'],
  gate: ['model', 'skip-llm-gate'],
  run: ['arms', 'harness', 'model', 'effort', 'model-params', 'concurrency', 'profile', 'oracle', 'sandbox', 'timeout', 'auto-approve-escalations',
    'max-outer-turns', 'max-total-tokens', 'max-consecutive-failures', 'idle-stall-minutes', 'rework', 'max-rework-rounds', 'handoff-qa', 'judge-model',
    'skip-gate', 'disable-metrics', 'no-grade'],
  grade: ['judge-model', 'preserve-handoff-qa', 'skip-handoff-qa', 'skip-rework', 'run-rework', 'run-handoff-qa', 'rework',
    'handoff-qa', 'max-rework-rounds', 'disable-metrics'],
  ui: ['port', 'managed'],
};
const common = ['tracks-dir', 'workflows-dir', 'data-dir', 'default-catalog-dir', 'registry'];
const options = Object.fromEntries([...common, ...Object.values(allowed).flat()].map(name =>
  [name, { type: switches.has(name) ? 'boolean' as const : 'string' as const }]));
const unexpected = 'Unknown option or unexpected argument. Use --help. For static preflight, use ./daytwobench plan.';

function modelParameters(input?: string) {
  if (input === undefined) return;
  try {
    const params = modelParams.parse(JSON.parse(input));
    if (Object.keys(params).length <= 24) return params;
  } catch { /* A parser error can contain a fragment of the input. */ }
  throw new Error('Use a JSON object of scalar values for --model-params.');
}

function sanitize(message: string): string {
  return redactSecrets(stripVTControlCharacters(message))
    .replace(/((?:api[_-]?key|password|bearer_token|access_token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,]+)/gi, '$1[REDACTED]')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .slice(0, 1000);
}

function reportError(err: unknown): void {
  console.error(sanitize(err instanceof Error ? err.message : 'DayTwoBench Studio command failed.'));
  process.exitCode = 1;
}

function uiPort(value = String(DEFAULT_STUDIO_PORT)): number {
  const port = parsePort(value);
  if (port === undefined) throw new Error('Invalid --port. ' + portGuidance);
  return port;
}

function foreground<T>(work: (signal: AbortSignal) => Promise<T>) {
  return withInterrupt(async signal => {
    try { return await work(signal); }
    finally { if (signal.aborted) process.exitCode = 1; }
  });
}

export async function main(argv: string[]) {
  if (argv[0] === 'agent') return runAgentCli(argv.slice(1), CODE_ROOT);
  if (['pause', 'pause-arm', 'resume', 'resume-arm', 'cancel', 'cancel-arm'].includes(argv[0]))
    return runAgentCli(argv, CODE_ROOT);
  const args = argv.includes('--help') || argv.includes('-h') ? [] : argv;
  // Node handles inline and separate values. Inspect tokens for the foreground
  // CLI's diagnostics, including duplicate switches and missing string values.
  const { positionals: pos, tokens } = parseArgs({ args, options, allowPositionals: true, strict: false, tokens: true });
  const flags: Record<string, string> = Object.create(null);
  for (const token of tokens) {
    if (token.kind === 'positional') continue;
    if (token.kind !== 'option' || !token.rawName.startsWith('--')) throw new Error(unexpected);
    const { name, value, inlineValue, index } = token;
    if (Object.hasOwn(flags, name)) throw new Error('Use each option only once.');
    if (switches.has(name)) {
      if (inlineValue && value !== 'true') throw new Error(`Use --${name} without a value.`);
    } else if (!inlineValue && (value ?? args[index + 1])?.startsWith('--') !== false) {
      throw new Error(`Unknown option or missing value for --${name}. Use --help. For static preflight, use ./daytwobench plan.`);
    }
    flags[name] = value ?? 'true';
  }
  const cmd = pos[0];
  const STUDIO_ROOT = workspace(CODE_ROOT, flags['data-dir']);
  if (Object.hasOwn(allowed, cmd)) {
    const names = new Set([...allowed[cmd], ...common]);
    const maxArgs = ['gate', 'run', 'grade', 'workflow-pin'].includes(cmd) ? 2 : 1;
    if (Object.keys(flags).some(name => !names.has(name)) || pos.length > maxArgs) {
      throw new Error(unexpected);
    }
    for (const [name, value] of Object.entries(flags)) {
      if (!value.trim()) throw new Error(`Missing value for --${name}.`);
    }
    for (const name of ['rework', 'handoff-qa']) {
      if (flags[name] === 'true') flags[name] = 'on';
      if (flags[name] === 'false') flags[name] = 'off';
      if (flags[name] !== undefined && !['on', 'off'].includes(flags[name])) {
        throw new Error(`Use --${name} on or --${name} off.`);
      }
    }
  }
  const mounts = commandMounts({ tracksDir: flags['tracks-dir'], workflowsDir: flags['workflows-dir'],
    base: flags['default-catalog-dir'], registry: flags.registry });
  const publicRoots = [STUDIO_ROOT, CODE_ROOT, mounts.tracksDir, mounts.workflowsDir, mounts.base]
    .map(dir => dir && path.resolve(dir));
  const orchestrator = () => new BenchOrchestrator(STUDIO_ROOT, mounts.tracksDir ?? null, {}, mounts.workflowsDir ?? null, undefined, mounts.registryFile ?? null);

  switch (cmd) {
    case 'workflow-pin': {
      if (!pos[1]) throw new Error('Supply a workflow directory.');
      try { console.log(pinWorkflow(pos[1])); }
      catch { throw new Error('Invalid workflow directory, manifest or assets.'); }
      break;
    }
    case 'workflows': {
      const mode = Sandbox.parse(flags.sandbox ?? launchDefaults.isolationMode);
      await foreground(async signal => {
        const list = [];
        for (const adapter of orchestrator().adapters()) {
          signal.throwIfAborted();
          list.push({ id: adapter.id, displayName: adapter.displayName,
            ...await checkAdapterReadiness(STUDIO_ROOT, adapter, mode, false, signal) });
        }
        console.log(JSON.stringify(publicOutput(list, publicRoots), null, 2));
      });
      break;
    }
    case 'models': {
      const { cliAvailable, models } = new ModelStore(STUDIO_ROOT).list();
      console.log(JSON.stringify({ cliAvailable, models: models.map(({ id, displayName, runner, origin, detected, paramsSchema }) =>
        ({ id, displayName, runner, origin, detected, paramsSchema })) }, null, 2));
      break;
    }
    case 'tracks': {
      const studio = orchestrator();
      console.log(JSON.stringify(publicOutput(studio.listTracks(), [...publicRoots, studio.tracksRoot]), null, 2));
      break;
    }
    case 'gate': {
      const trackId = pos[1];
      if (!trackId) throw new Error('Usage: pnpm bench ' + usage.gate);
      const trackDir = resolveCatalogTrack(STUDIO_ROOT, orchestrator().tracksRoot, trackId);
      const report = await foreground(signal => checkCatalogTrack(new ModelStore(STUDIO_ROOT), trackDir, trackId, {
        model: flags.model, skipLlmGate: flags['skip-llm-gate'] === 'true',
      }, signal, STUDIO_ROOT));
      const gateRoots = [...publicRoots, path.dirname(trackDir), trackDir];
      console.log(JSON.stringify(publicOutput(report, gateRoots), (_, value) => typeof value === 'string' ? sanitize(value) : value, 2));
      if (report.status === 'BLOCKED') process.exitCode = 1;
      break;
    }
    case 'run': {
      const trackId = pos[1];
      if (!trackId) throw new Error('Usage: pnpm bench ' + usage.run);
      assertSafeId(trackId, 'track');
      const arms = (flags.arms ? flags.arms.split(',') : BUILTIN_ARM_IDS)
        .map((s) => ArmIdSchema.parse(s.trim()) as ArmId);
      const effort = ReasoningEffortSchema.optional().parse(flags.effort);
      if (flags.oracle !== undefined && !['on', 'off'].includes(flags.oracle)) throw new Error('Use --oracle on or --oracle off.');
      const sandbox = Sandbox.safeParse(flags.sandbox ?? launchDefaults.isolationMode);
      if (!sandbox.success) throw new Error('Use --sandbox seatbelt or --sandbox docker.');
      const isolationMode = sandbox.data;
      const orch = orchestrator();
      const numberOption = (key: string) => flags[key] === undefined ? undefined : Number(flags[key]);
      const input = {
        trackId,
        arms,
        model: flags.model ?? DEFAULT_MODEL_ID, harness: flags.harness,
        profileId: flags.profile ?? DEFAULT_PROFILE_ID, isolationMode,
        judgeModel: flags['judge-model'] ?? flags.model ?? DEFAULT_MODEL_ID,
        reasoningEffort: effort, modelParams: modelParameters(flags['model-params']),
        concurrency: Number(flags.concurrency ?? Math.min(arms.length, maxRunConcurrency)),
        oracleEnabled: flags.oracle !== 'off', autoApproveEscalations: flags['auto-approve-escalations'] === 'true',
        disabledMetrics: flags['disable-metrics']?.split(','),
        maxTotalTokens: numberOption('max-total-tokens'),
        maxConsecutiveFailures: numberOption('max-consecutive-failures'),
        maxOuterTurns: numberOption('max-outer-turns'),
        idleStallMinutes: numberOption('idle-stall-minutes'),
        reworkEnabled: flags.rework !== 'off',
        maxReworkRounds: Number(flags['max-rework-rounds'] ?? launchDefaults.maxReworkRounds),
        handoffQaEnabled: flags['handoff-qa'] !== 'off',
        taskTimeoutSec: numberOption('timeout'),
        skipGate: flags['skip-gate'] === 'true', autoGrade: flags['no-grade'] !== 'true',
      } as const;
      const finalState = await foreground(async signal => {
        await orch.checkLaunchTools(input, signal);
        signal.throwIfAborted();
        const state = orch.createRun(input);
        const lock = path.join(orch.store.runDir(state.runId), '.owner.lock');
        const close = await locked(lock, () => openRunChannel(orch, state.runId, state.releaseId!), undefined, signal)
          .catch((error: NodeJS.ErrnoException) => {
            if (error.syscall !== 'listen' || !['EPERM', 'EACCES', 'EAFNOSUPPORT'].includes(error.code ?? '')) throw error;
            console.error('Studio controls are unavailable on this host. Use Ctrl-C to stop the run.');
          });
        try {
          console.log(`Started run: ${state.runId}`);
          return await withCatalogRoots(STUDIO_ROOT, [mounts.workflowsDir], () => orch.executeRun(state.runId, {
            skipHandoffQa: flags['handoff-qa'] === 'off', skipRework: flags.rework === 'off',
          }, signal));
        } finally { await close?.(); }
      });
      console.log(JSON.stringify({
        runId: finalState.runId,
        trackId: finalState.trackId, trackVersion: finalState.trackVersion, trackDigest: finalState.trackDigest,
        status: finalState.status,
        pauseReason: finalState.pauseReason,
        hasVerdict: finalState.hasVerdict,
        error: finalState.error && sanitize(finalState.error),
      }, null, 2));
      if (finalState.status === 'failed') process.exitCode = 1;
      break;
    }
    case 'grade': {
      const runId = pos[1];
      if (!runId) throw new Error('Usage: pnpm bench ' + usage.grade);
      assertSafeId(runId, 'run');
      const orch = orchestrator();
      const state = orch.store.loadState(runId);
      if (!state || state.runId !== runId) throw new Error('Run not found or invalid run ID.');
      const manifest = loadExamManifest(resolveCatalogTrack(STUDIO_ROOT, orch.tracksRoot, state.trackId));
      if (manifest.trackId !== state.trackId) throw new Error('Manifest track ID does not match the run.');
      const report = await foreground(abortSignal => gradeRun({
        abortSignal,
        studioRoot: STUDIO_ROOT,
        tracksRoot: orch.tracksRoot, workflowsDir: orch.workflows.external ?? null, registryFile: orch.registryFile,
        store: orch.store,
        runId,
        runRework: flags['run-rework'] === 'true' || flags.rework === 'on',
        judgeModel: flags['judge-model'],
        runHandoffQa: flags['run-handoff-qa'] === 'true' || flags['handoff-qa'] === 'on',
        maxReworkRounds: flags['max-rework-rounds'] ? Number(flags['max-rework-rounds']) : undefined,
        skipHandoffQa: flags['skip-handoff-qa'] === 'true' || flags['handoff-qa'] === 'off',
        preserveHandoffQa: flags['preserve-handoff-qa'] === 'true',
        disabledMetrics: flags['disable-metrics']?.split(','),
        skipRework: flags['skip-rework'] === 'true' || flags.rework === 'off',
      }));
      console.log(JSON.stringify({ runId, ...reportTrack(report), audit: report.audit.status, arms: Object.keys(report.arms) }, null, 2));
      break;
    }
    case 'ui': {
      const port = uiPort(flags.port);
      if (flags.managed === 'true') (await import('./core/releases.js')).adoptController(STUDIO_ROOT);
      const { server } = createStudioServer(STUDIO_ROOT, {
        orchestrator: orchestrator(), detached: import.meta.url.endsWith('.js'), managed: flags.managed === 'true',
      });
      server.once('error', reportError);
      withCatalogRoots(STUDIO_ROOT, [mounts.workflowsDir], () => server.listen(port, '127.0.0.1', () => {
        console.log(`DayTwoBench Studio running at http://127.0.0.1:${port}`);
      }));
      break;
    }
    default: {
      if (cmd !== undefined || (argv.length && !argv.includes('-h') && !argv.includes('--help'))) {
        throw new Error('Unknown command. Run bench --help for available commands.');
      }
      console.log(`DayTwoBench Studio CLI
Commands:
  agent help                 See ./daytwobench help for the JSON CLI and launch fields
  pause|resume|cancel <runId>                         Control a Studio run
  pause-arm|resume-arm|cancel-arm <runId> <armId>    Control one workflow
  Use --max-total-tokens <n> with resume or resume-arm to raise a token limit.
  models
  tracks
  workflows [--sandbox seatbelt|docker]
  workflow-pin <directory>
  ${usage.gate}
  ${usage.run}
  ${usage.grade}
  ui [--port ${DEFAULT_STUDIO_PORT}]

The gate can call a model unless you pass --skip-llm-gate. The default model is ${DEFAULT_MODEL_ID}.
Run defaults to ${BUILTIN_ARM_IDS.join(',')} with one worker per selected arm, up to ${maxRunConcurrency}. Use --concurrency to override it.
Use --data-dir <path> to separate writable data from the installation.
Use --workflows-dir <path> to include additional read-only workflows.
Use --tracks-dir <path> to override DAYTWOBENCH_TRACKS_DIR.
Use --default-catalog-dir <path> for tracks/, workflows/ and registry.json, or --registry <file> for a data registry.
Only use trusted track directories. Graders and verification commands execute local code.`);
    }
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(reportError);
}
