import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { harnessTemplate } from '../src/core/harness-contract.js';
import type { ExternalHarnessDefinition } from '../src/core/harness-registry.js';
import type { VerdictReport } from '../src/core/types.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-portable-'));
  vi.stubEnv('HOME', path.join(root, 'home'));
  for (const name of ['TRACKS_DIR', 'WORKFLOWS_DIR', 'CATALOG_DIR', 'DATA_DIR']) vi.stubEnv('DAYTWOBENCH_' + name, undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
  fs.rmSync(root, { recursive: true, force: true });
});

async function collisions(...extra: string[]) {
  const home = await import('../src/core/codex-home.js');
  for (const value of ['status', 'usage', 'completed', 'failed', 'cancelled', ...extra]) {
    home.registerProviderSecrets('model_provider = "test"\n[model_providers.test]\nexperimental_bearer_token = "' + value + '"');
    expect(home.redactSecrets(value)).toBe('[REDACTED]');
  }
  return home;
}
const spec: ExternalHarnessDefinition = { ...harnessTemplate, args: [...harnessTemplate.args], resumeArgs: [...harnessTemplate.resumeArgs] };
const failed = { type: 'item.completed', item: { type: 'command_execution', status: 'failed', command: 'echo failed', exit_code: 0 } };
const cancelled = { type: 'turn.cancelled', usage: { input_tokens: 5, output_tokens: 2 } };

describe('protocol fields and private payloads', () => {
  it('round-trips run, arm, task and optional-check statuses without exempting dictionary entries', async () => {
    const { makeTrack, runInput, ScriptedCodex } = await import('./bench-fixture.js');
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const state = studio.createRun(runInput);
    const { redactValue } = await collisions();
    const arm = state.arms['agent-default'];
    state.status = 'cancelled';
    arm.status = 'completed';
    arm.tasks[0].status = 'failed';
    arm.tasks[0].lastMessage = 'completed failed cancelled';
    state.optionalChecks.rework = 'completed';
    studio.store.saveState(state);
    const saved = studio.store.loadState(state.runId);
    expect(saved).toMatchObject({ status: 'cancelled', optionalChecks: { rework: 'completed' },
      arms: { 'agent-default': { status: 'completed', tasks: [{ status: 'failed', usage: arm.tasks[0].usage,
        lastMessage: '[REDACTED] [REDACTED] [REDACTED]' }] } } });
    expect(redactValue({ usageSummary: 2, 'private-usage': 'failed', modelParams: { status: 'failed' },
      modelPins: { usage: 'completed' }, pricing: { status: 'cancelled' } })).toEqual({
      usageSummary: 2, 'private-[REDACTED]': '[REDACTED]', modelParams: { '[REDACTED]': '[REDACTED]' },
      modelPins: { '[REDACTED]': '[REDACTED]' }, pricing: { '[REDACTED]': '[REDACTED]' },
    });
  });

  it('limits enum preservation to closed schema values, including in embedded JSON', async () => {
    const controls = { status: 'failed', type: 'turn.cancelled', phase: 'rework', channel: 'router', isolationMode: 'docker',
      sandbox: 'read-only', decisionClass: 'scope_boundary', confidence: 'high', verificationMode: 'black_box',
      kind: 'greenfield', format: 'percent' };
    const { redactValue, redactSecrets } = await collisions(...Object.values(controls));
    expect(redactValue(controls)).toEqual(controls);
    expect(JSON.parse(redactSecrets(JSON.stringify(controls)))).toEqual(controls);
    expect(redactValue({ status: 'failed again', command: 'failed', type: 'status', modelParams: { phase: 'rework' } }))
      .toEqual({ status: '[REDACTED] again', command: '[REDACTED]', type: '[REDACTED]', modelParams: { phase: '[REDACTED]' } });
    const token = 'ghp_1234567890abcdefghij1234567890abcd';
    expect(redactValue({ [token]: 'ok', input: { status: 'secret' } })).toEqual({ '[REDACTED]': 'ok', input: { '[REDACTED]': 'secret' } });
    expect(JSON.parse(redactSecrets(JSON.stringify({ [token]: 'ok', status: 'failed' })))).toEqual({ '[REDACTED]': 'ok', status: 'failed' });
    expect(JSON.parse(redactSecrets(JSON.stringify({ status: 'failed', completed: 'ok' })))).toEqual({ status: 'failed', '[REDACTED]': 'ok' });
    const hexSecret = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    await collisions(hexSecret);
    expect(redactValue({ item: { result: { structured_content: { [hexSecret]: 'ok' } } } }))
      .toEqual({ item: { result: { structured_content: { '[REDACTED]': 'ok' } } } });
  });

  it('matches raw sessions, distinguishes failed actions from success and emits only masked payloads', async () => {
    await collisions();
    const { HarnessEvents } = await import('../src/core/harness-events.js');
    const rows: unknown[] = [];
    const stream = new HarnessEvents(spec, 'id-status', event => rows.push(event), root);
    const send = (event: object) => stream.line(JSON.stringify(event));
    send({ type: 'thread.started', thread_id: 'id-status' });
    send(failed);
    send({ type: 'item.completed', item: { type: 'file_change', status: 'failed', changes: [{ path: 'usage.txt' }] } });
    send(cancelled);
    stream.finish(false);
    expect(stream.wasCancelled).toBe(true);
    expect(stream.usage.totalTokens).toBe(7);
    expect(stream.commands).toEqual([{ command: 'echo [REDACTED]', status: 'failed', exitCode: 0 }]);
    expect(stream.fileChanges).toEqual([]);
    expect(rows[0]).toEqual({ type: 'thread.started', thread_id: 'id-[REDACTED]' });
    expect(JSON.stringify(rows)).toContain('[REDACTED].txt');
    expect(rows.at(-1)).toMatchObject({ type: 'turn.cancelled' });
    expect(() => send({ type: 'thread.started', thread_id: 'id-usage' })).toThrow(/Unexpected harness session/);
  });

  it('reads OpenCode and mapped failure flags before masking tool inputs', async () => {
    await collisions('warning');
    const { HarnessEvents } = await import('../src/core/harness-events.js');
    const open = new HarnessEvents({ ...spec, events: 'opencode-jsonl' }, null, () => {}, root);
    open.line(JSON.stringify({ type: 'tool_use', part: { tool: 'bash',
      state: { status: 'failed', input: { command: 'echo usage' }, metadata: { exit_code: 0 } } } }));
    const mapped = new HarnessEvents({ ...spec, events: 'mapped-jsonl',
      fields: { sessionId: 'session', text: 'answer', command: 'cmd', error: 'err', exitCode: 'exit' } }, null, () => {}, root);
    mapped.line(JSON.stringify({ session: 'session', cmd: 'echo usage', err: 'failed', exit: 0 }));
    for (const event of [open, mapped]) {
      expect(event.commands).toEqual([{ command: 'echo [REDACTED]', exitCode: 0, status: 'failed' }]);
    }
    const stream = new HarnessEvents(spec, null, () => {}, root);
    stream.line(JSON.stringify({ type: 'item.completed', item: { type: 'error', severity: 'warning' } }));
    expect(stream.errors).toEqual([]);
  });

  it('filters JSONL payloads without changing terminal events, counters or tool control fields', async () => {
    const { cleanStdout } = await import('../src/core/docker.js');
    const { bridgeFilter } = await import('../src/core/docker-provider.js');
    const { clean: filter } = bridgeFilter('completed', 'failed');
    const clean = (event: object) => JSON.parse(cleanStdout(JSON.stringify(event), filter));
    expect(JSON.parse(cleanStdout(JSON.stringify(cancelled), bridgeFilter('usage', 'cancelled').clean))).toEqual(cancelled);
    expect(clean(failed)).toEqual({ ...failed, item: { ...failed.item, command: 'echo [REDACTED]' } });
    expect(clean({ type: 'step_finish', part: { type: 'step-finish', reason: 'completed',
      tokens: { input: 9 }, state: { status: 'failed', input: { status: 'failed' } } } })).toEqual({
      type: 'step_finish', part: { type: 'step-finish', reason: 'completed',
        tokens: { input: 9 }, state: { status: 'failed', input: { status: '[REDACTED]' } } },
    });
    expect(clean({ name: 'failed', text: 'completed', id: 'failed' })).toEqual({
      name: '[REDACTED]', text: '[REDACTED]', id: '[REDACTED]',
    });
    const mapped: ExternalHarnessDefinition = { ...spec, events: 'mapped-jsonl', fields: { sessionId: 'meta.id', text: 'status' } };
    expect(JSON.parse(cleanStdout('{"meta":{"id":"failed"},"status":"failed"}', filter, mapped)))
      .toEqual({ meta: { id: 'failed' }, status: '[REDACTED]' });
    expect(cleanStdout('plain failed', filter)).toBe('plain [REDACTED]');
  });
});

it('shares home path boundaries between Git evidence checks and portable output', async () => {
  const { verifyPublicGitText } = await import('../src/core/git-evidence.js');
  const { maskPortableHome } = await import('../src/core/public-output.js');
  for (const text of ['HOME=/Users/example', '-I/Users/example/sdk']) {
    expect(() => verifyPublicGitText(text, true)).toThrow(/private path/);
    expect(maskPortableHome(text)).toBe(text.replace('/Users/example', '~'));
  }
  const routes = '/api/users/42/posts /users/me /root/health https://example.org/Users/example GET /home/feed';
  expect(maskPortableHome(routes)).toBe(routes);
  expect(() => verifyPublicGitText(routes, true)).not.toThrow();
  expect(() => verifyPublicGitText('HOME=/home/alice/project', true)).toThrow(/private path/);
  const winUpper = 'C:\\USERS\\Alice\\Documents\\report.txt';
  expect(() => verifyPublicGitText(winUpper, true)).toThrow(/private path/);
  expect(maskPortableHome(winUpper)).toBe('~\\Documents\\report.txt');
});

async function report(runId: string, displayName: string) {
  const { reportIdentity } = await import('./bench-fixture.js');
  const { standardMetrics } = await import('../src/grader/metric-model.js');
  const { emptyUsage } = await import('../src/core/types.js');
  const armId = 'agent-default';
  return {
    ...reportIdentity('ledger'), schemaVersion: 1, runId, trackId: 'ledger', trackTitle: 'Ledger', model: 'fixture',
    audit: { status: 'PASS', checks: [] }, metricsCatalog: standardMetrics.filter(d => d.id === 'firstTryRate'),
    arms: { [armId]: { armId, displayName, metrics: { firstTryRate: 1 },
      delivery: { firstTryPassed: 1, totalTasks: 1, taskResults: { 'task-01': { passed: true, assertions: [] } } },
      cost: { benchmarkUsage: emptyUsage(), wallClockMs: 0 },
      oracle: { exchanges: ['delivery', 'rework'].map(phase => ({ phase, taskId: 'task-01', turn: 1,
        channel: 'router', decisionClass: 'scope_boundary', citedAdrIds: [], question: 'Q', answer: 'A' })) } } },
  } as unknown as VerdictReport;
}

it('keeps parseable reproduction JSON, HTTP effort, routes and phase-specific turn labels', async () => {
  const { renderMarkdownReport } = await import('../src/grader/report.js');
  const { reproductionJson } = await import('../src/grader/view-model.js');
  const source = await report('one', 'First');
  const config = { modelParams: {}, reasoningEffort: 'persistent', route: '/users/me', health: '/root/health' };
  source.provenance.config = { ...config, reasoningEffort: 'high' };
  expect(JSON.parse(reproductionJson(source)).reasoningEffort).toBe('high');
  source.provenance.config = config;
  source.provenance.httpBridge = true;
  expect(JSON.parse(reproductionJson(source))).toEqual(config);
  const markdown = renderMarkdownReport(source, 'en');
  const block = markdown.match(/\x60{3}\n(\{[\s\S]*?\})\n\x60{3}/)![1];
  expect(JSON.parse(block)).toEqual(config);
  for (const phase of ['delivery', 'rework']) expect(markdown).toContain('task-01 · T1** (`' + phase + '`');
});

it('compares grading exclusions with the same effective launch exclusions', async () => {
  const { aggregate } = await import('../src/grader/aggregate.js');
  const a = await report('one', 'One'), b = await report('two', 'Two');
  b.provenance.gradingDisabledMetrics = ['totalTokens'];
  expect(aggregate([a, b]).matched).toBe(false);
  a.provenance.config.disabledMetrics = ['totalTokens'];
  expect(aggregate([a, b]).matched).toBe(true);
});

it('keeps each selected run’s historical arm name in JSONL and CSV', async () => {
  const { exportFromReports } = await import('../src/grader/view-output.js');
  const reports = [await report('one', 'First name'), await report('two', 'Later name')];
  const output = (format: 'jsonl' | 'csv') => exportFromReports(reports, { arms: 'agent-default' }, format, 'en', false);
  expect(output('jsonl').trim().split('\n').map(line => JSON.parse(line).displayName)).toEqual(['First name', 'Later name']);
  for (const name of ['First name', 'Later name']) expect(output('csv')).toContain(name);
});

it('checks assertion names against the same catalog paths used to serve hashed verdicts', async () => {
  const { publicOutput, withCatalogRoots } = await import('../src/core/public-output.js');
  const { graderWorker, EvidenceCollision } = await import('../src/grader/worker.js');
  const { makeTrack } = await import('./bench-fixture.js');
  const { loadExamManifest } = await import('../src/gate/exam-gate.js');
  const offline = await import('../src/core/offline.js');
  const { emptyProcess } = await import('../src/core/process.js');
  const { publicationDigests } = await import('../src/grader/report.js');
  const { verdictDigest } = await import('../src/core/provenance.js');
  const studio = path.join(root, 'data'), tracks = path.join(root, 'tracks'), workflows = path.join(root, 'workflows');
  const source = await report('one', 'First');
  const track = makeTrack(root), taskId = 'task-01';
  let id = tracks + '/assert';
  vi.spyOn(offline, 'runTrackOffline').mockImplementation(async ({ stdin }) => {
    const { outputFile } = JSON.parse(stdin!);
    fs.writeFileSync(outputFile, JSON.stringify([{ id, taskId, passed: true, message: workflows + '/details' }]));
    return { ...emptyProcess, exitCode: 0 };
  });
  const grader = graderWorker(track, loadExamManifest(track), undefined, 'seatbelt', undefined, studio);
  const saved = await withCatalogRoots(studio, [tracks, workflows], async () => {
    const evaluate = () => grader.runTaskAssertions({ taskId, repoDir: root });
    const task = source.arms['agent-default'].delivery.taskResults[taskId];
    task.assertions = await evaluate();
    expect(task.assertions[0].id).toBe('./assert');
    id = workflows + '/assert';
    await expect(evaluate()).rejects.toBeInstanceOf(EvidenceCollision);
    const saved = publicOutput(source, studio);
    saved.provenance.reportDigests = publicationDigests(saved);
    saved.verdictSha256 = verdictDigest(saved);
    return saved;
  });
  const served = publicOutput(saved, [studio, tracks, workflows]);
  expect(saved.arms['agent-default'].delivery.taskResults[taskId].assertions[0].message).toBe('./details');
  expect(JSON.stringify(saved)).not.toContain(root);
  expect(served).toEqual(saved);
  expect(verdictDigest(served)).toBe(saved.verdictSha256);
  expect(publicationDigests(served)).toEqual(saved.provenance.reportDigests);
  expect(publicOutput(tracks, studio)).toBe(tracks);
});

it('regrades an external catalog track whose assertions and titles carry tracksRoot', async () => {
  const { exportBundle, verifyBundle } = await import('../src/core/bundle.js');
  const { main } = await import('../src/cli.js');
  const { makeTrack, runInput, ScriptedCodex, trackId } = await import('./bench-fixture.js');
  const { installCatalogFixture } = await import('./fixture-catalog.js');
  const restore = installCatalogFixture();
  try {
    const extRoot = path.join(root, 'external-tracks');
    const dir = makeTrack(path.join(root, 'ext'));
    const dst = path.join(extRoot, trackId);
    fs.mkdirSync(extRoot, { recursive: true });
    fs.cpSync(dir, dst, { recursive: true });
    const manifestPath = path.join(dst, 'exam.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.tasks[0].title = 'External from ' + extRoot + '/spec';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const scriptPath = path.join(dst, manifest.graders.assertionsScript);
    const script = fs.readFileSync(scriptPath, 'utf8').replace("id: '", "id: '" + extRoot + "/");
    fs.writeFileSync(scriptPath, script);
    const data = path.join(root, 'data');
    const studio = new ScriptedCodex().studio(data, extRoot);
    const state = await studio.executeRun(studio.createRun(runInput).runId);
    expect(state.status).toBe('completed');
    const bundle = path.join(root, 'evidence.tar.gz');
    exportBundle(data, state.runId, bundle);
    const verified = await verifyBundle(bundle, { regrade: true, tracksDir: extRoot, sandbox: 'seatbelt' });
    expect(verified.status).toBe('VERIFIED');
    // Foreground grade with explicit --tracks-dir ignores broken DAYTWOBENCH_CATALOG_DIR.
    vi.stubEnv('DAYTWOBENCH_CATALOG_DIR', path.join(root, 'missing-catalog'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(main(['grade', state.runId, '--data-dir', data, '--tracks-dir', extRoot])).resolves.toBeUndefined();
    vi.stubEnv('DAYTWOBENCH_CATALOG_DIR', undefined);
    // Imported custom track normalizes identically between grade and verifyBundle(..., tracksDir=custom).
    const importedRoot = path.join(data, 'tracks/custom');
    const importedTrack = path.join(importedRoot, trackId);
    fs.mkdirSync(importedRoot, { recursive: true });
    fs.cpSync(dst, importedTrack, { recursive: true });
    const customManifest = path.join(importedTrack, 'exam.json');
    fs.writeFileSync(customManifest, fs.readFileSync(customManifest, 'utf8').replaceAll(extRoot, importedRoot));
    const customScript = path.join(importedTrack, manifest.graders.assertionsScript);
    fs.writeFileSync(customScript, fs.readFileSync(customScript, 'utf8').replaceAll(extRoot, importedRoot));
    const customStudio = new ScriptedCodex().studio(data);
    const customState = await customStudio.executeRun(customStudio.createRun(runInput).runId);
    expect(customState.status).toBe('completed');
    const customBundle = path.join(root, 'custom-evidence.tar.gz');
    exportBundle(data, customState.runId, customBundle);
    expect((await verifyBundle(customBundle, { regrade: true, tracksDir: importedRoot, sandbox: 'seatbelt' })).status).toBe('VERIFIED');
    // Uncanonicalized alias passed to verifyBundle matches canonical resolveTracksRoot().
    if (extRoot.startsWith('/private/tmp/')) {
      const macAlias = '/tmp/' + extRoot.slice('/private/tmp/'.length);
      const aliasTrack = path.join(root, 'alias-case');
      fs.mkdirSync(aliasTrack);
      const extScript = path.join(dst, manifest.graders.assertionsScript);
      const { publicOutput, withCatalogRoots } = await import('../src/core/public-output.js');
      const { resolveTracksRoot } = await import('../src/core/tracks.js');
      const canonicalRoot = resolveTracksRoot(data, macAlias);
      expect(canonicalRoot).toBe(extRoot);
      const gradeId = withCatalogRoots(data, [canonicalRoot], () => publicOutput(macAlias + '/assert', data));
      expect(gradeId).toBe(publicOutput(macAlias + '/assert', canonicalRoot));
      expect(fs.existsSync(extScript)).toBe(true);
      fs.rmSync(aliasTrack, { recursive: true, force: true });
    }
    // Repeated branch decision questions use the same catalog roots as branch formatting.
    const { runTaskWithOracleLoop } = await import('../src/oracle/turn-controller.js');
    const { emptyUsage } = await import('../src/core/types.js');
    const rawQuestion = 'Use ' + importedRoot + '/spec?';
    const recorded: Array<{ question: string; questionSha256?: string }> = [];
    await runTaskWithOracleLoop({
      runId: 'r-1', armId: 'agent-default', taskId: 'task-01', cwd: root, codexHome: root,
      model: 'fixture', sandbox: 'workspace-write', timeoutSec: 30, oracleEnabled: true,
      initialPrompt: 'p', ticketText: 't', rawJsonlPath: path.join(root, 'raw.jsonl'),
      lastMessagePath: path.join(root, 'last.md'),
      studioRoot: data, catalogRoots: [data, importedRoot],
      branchDecision: { question: 'Use ./spec?', answer: 'Yes.' },
      oracle: null,
      supervisor: {
        async classify() {
          return { intent: recorded.length ? 'completed' : 'needs_human_or_owner', question: rawQuestion, usage: emptyUsage() };
        },
      },
      policy: { onCap: 'stop', maxEnvRecoveryNudges: 0, maxOuterTurns: 2, idleStallMinutes: 1 },
      async turnRunner() {
        return { ok: true, exitCode: 0, cancelled: false, timedOut: false, idleStalled: false, elapsedMs: 1,
          finalMessage: recorded.length ? 'Done' : rawQuestion, errors: [], warnings: [], usage: emptyUsage(),
          threadId: 't-1', rawJsonlPath: null, protocolError: false, commands: [], fileChanges: [] };
      },
      onOracleExchange: ex => recorded.push({ question: ex.question, questionSha256: ex.questionSha256 }),
    });
    expect(recorded[0].question).toBe('Use ./spec?');
  } finally {
    restore();
  }
});

it('keeps concurrent catalog redaction local to each grading operation', async () => {
  const { publicOutput, withCatalogRoots } = await import('../src/core/public-output.js');
  const workspace = path.join(root, 'data');
  const mounts = ['first', 'second'].map(name => path.join(root, name));
  const results = await Promise.all(mounts.map(mount => withCatalogRoots(workspace, [mount], async () => {
    await Promise.resolve();
    return publicOutput(mounts, workspace);
  })));
  expect(results).toEqual([['.', mounts[1]], [mounts[0], '.']]);
});

function write(name: string, body: string) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

async function importedSet(count: number) {
  const { SetEditor } = await import('../src/core/set-editor.js');
  const dir = 'tracks/custom/imported/';
  write(dir + 'seed/README.md', '# Starter\n');
  write(dir + 'brief.md', 'Private brief\n');
  const tasks = Array.from({ length: count }, (_, i) => {
    const id = 'task-' + String(i).padStart(2, '0');
    const file = i === 0 ? 'owner-adr.md' : 'tasks/' + id + '.md';
    write(dir + file, 'Implement ' + id + '.\n');
    return { id, order: i + 1, title: 'Task ' + i, file };
  });
  write(dir + 'exam.json', JSON.stringify({ schemaVersion: 1, trackId: 'imported', trackVersion: '0.1.0',
    title: 'Imported', kind: 'greenfield', language: 'js', testCommand: 'echo ok', verifyCommands: ['echo ok'],
    ownerKnowledgeFile: 'brief.md', tasks, graders: {} }));
  const editor = new SetEditor(root, path.join(root, 'tracks'));
  return { editor, draft: editor.read('imported') };
}

it('refuses a knowledge clear that would promote an existing task to owner knowledge', async () => {
  const { editor, draft } = await importedSet(1);
  await expect(editor.write({ ...draft, knowledge: '' }, 'imported')).rejects.toThrow(/knowledge fallback/);
  expect(editor.read('imported')).toEqual(draft);
});

it('edits an imported 00–99 set without renumbering tickets or raising the authoring limit', async () => {
  const { editor, draft } = await importedSet(100);
  const { draftSchema } = await import('../src/core/catalog-schema.js');
  expect(draftSchema.shape.tasks.safeParse(draft.tasks).success).toBe(false);
  await editor.write({ ...draft, title: 'Changed title' }, 'imported');
  expect(editor.read('imported')).toMatchObject({ title: 'Changed title', tasks: draft.tasks, knowledge: draft.knowledge });
});

it('uses foreground option diagnostics and masks auto-discovered sibling catalogs like explicit mounts', async () => {
  const { main } = await import('../src/cli.js');
  const { makeTrack } = await import('./bench-fixture.js');
  const tracks = path.join(root, 'tracks'), data = path.join(root, 'data');
  const file = path.join(makeTrack(root), 'exam.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...manifest, title: 'From ' + tracks + '/fixtures' }));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await main(['tracks', '--data-dir=' + data]);
  const listed = log.mock.calls.at(-1)![0];
  expect(listed).not.toContain(tracks);
  expect(listed).toContain('From ./fixtures');
  await main(['tracks', '--data-dir', data, '--tracks-dir', tracks]);
  expect(log.mock.calls.at(-1)![0]).toEqual(listed);
  await expect(main(['tracks', '--data-dir', data, '--data-dir=' + data])).rejects.toThrow('Use each option only once.');
  await expect(main(['tracks', '--tracks-dir', '--data-dir', data])).rejects.toThrow('Unknown option or missing value for --tracks-dir.');
  await expect(main(['run', '--skip-gate=no'])).rejects.toThrow('Use --skip-gate without a value.');
});

it('can cancel, watch and stop an existing service with an unused sibling tracks file', async () => {
  const { agentCommand } = await import('../src/agent-cli.js');
  const { studioIdentity, matchesStopProof } = await import('../src/core/studio-service.js');
  const data = path.join(root, 'data'), mounted = path.join(root, 'mounted');
  fs.mkdirSync(data);
  fs.mkdirSync(mounted);
  write('tracks', 'ordinary file');
  const identity = studioIdentity(data, mounted, undefined, true);
  const routes: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname;
    if (route === '/api/health') return Response.json({ ...identity, ok: true });
    routes.push(route);
    if (route === '/api/studio/stop') expect(matchesStopProof(data, identity, JSON.parse(String(init.body)).proof)).toBe(true);
    return Response.json({ ok: true, terminal: true, pending: [] });
  });
  for (const args of [['cancel', 'run-1'], ['watch', 'run-1'], ['down']]) {
    await expect(agentCommand(args, process.stdin, data)).resolves.toMatchObject({ ok: true });
  }
  expect(routes).toEqual(['/api/runs/run-1/cancel', '/api/runs/run-1/status', '/api/studio/stop']);
});

it('requires all built-in profiles for an otherwise complete installation', async () => {
  const { BUILTIN_PROFILE_IDS } = await import('../src/core/profiles.js');
  for (const name of ['package.json', 'daytwobench']) fs.copyFileSync(name, path.join(root, name));
  const required: string[] = JSON.parse(fs.readFileSync('package.json', 'utf8')).studioRuntimeFiles;
  for (const file of required) write(file, 'fixture');
  write('dist/runtime-files.json', JSON.stringify(['cli.js']));
  write('web/dist/.vite/manifest.json', JSON.stringify({ 'index.html': { file: 'assets/app.js' } }));
  write('web/dist/index.html', '<script type="module" src="/assets/app.js"></script>');
  write('web/dist/assets/app.js', 'export {};');
  write('release.json', '{}');
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.symlinkSync(fs.realpathSync('node_modules/zod'), path.join(root, 'node_modules/zod'), 'dir');
  for (const id of BUILTIN_PROFILE_IDS) write('profiles/' + id + '.json', fs.readFileSync('profiles/' + id + '.json', 'utf8'));
  const doctor = () => JSON.parse(execFileSync(process.execPath, ['daytwobench', 'doctor'], {
    cwd: root, env: { HOME: root, PATH: root }, encoding: 'utf8',
  }));
  expect(doctor()).toMatchObject({ ready: true });
  for (const id of BUILTIN_PROFILE_IDS) {
    const file = path.join('profiles', id + '.json');
    fs.unlinkSync(path.join(root, file));
    expect(doctor()).toMatchObject({ ready: false });
    fs.copyFileSync(file, path.join(root, file));
  }
});
