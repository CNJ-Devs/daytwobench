import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { armFindings, languagesOf, modelFindings, modelRoles, poWarnings, setFindings } from '../src/core/compatibility.js';
import { hostFindings } from '../src/core/host-requirements.js';
import { hashBuffer, hashDir } from '../src/core/hash.js';
import { git, gitHead } from '../src/core/git.js';
import { BUILTIN_ARM_IDS, LaunchRequestSchema } from '../src/core/types.js';
import { effectivePolicy } from '../src/engine/task-runtime.js';
import { SetEditor, setTemplate } from '../src/core/set-editor.js';
import { OperatorNotes } from '../src/core/operator-notes.js';
import { preflightRun } from '../src/engine/preflight.js';
import { HarnessStore } from '../src/core/harness-registry.js';
import { runModel, ModelStore } from '../src/core/models.js';
import { ProfileStore } from '../src/core/profiles.js';
import { Overrides } from '../src/core/overrides.js';
import { workflowExample } from '../src/core/workflow-example.js';
import { WorkflowStore, prepareWorkflowDraft } from '../src/adapters/declarative.js';
import { bindFixture, fixtures, fixtureIds } from './fixture-workflows.js';
import { getAdapter, checkAdapterReadiness } from '../src/adapters/registry.js';
import { cloneWorkflow } from '../src/adapters/materialize.js';
import { loadExamManifest } from '../src/gate/exam-gate.js';
import { auditForge, mergeChecks } from '../src/forge/audit.js';
import { taskCommits } from '../src/core/provenance.js';
import { inspectGitHistory, packGitHistory } from '../src/core/git-evidence.js';
import { readForge, receiptFor } from '../src/forge/forge-cli.mjs';
import { planSuite } from '../src/engine/suite.js';
import { resumePoint } from '../src/engine/checkpoint.js';
import { makeTrack, ScriptedCodex, runInput, write, trackId } from './bench-fixture.js';

let root: string;
const base = { kind: 'brownfield' as const, language: 'TS (client) + Py (server)', tasks: [{ expectsOwnerDecision: true }],
  capabilities: ['fixtures', 'search'] };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-suite-check-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

describe('declarative compatibility', () => {
  it.each([
    ['TypeScript (Node.js, v22) + Python (3.12)', ['typescript', 'python']],
    ['Python (ASGI)', ['python']], ['TS / TSX, py3', ['typescript', 'python']],
    ['C++ / C#, rs', ['c++', 'c#', 'rust']], ['Go (module (service)) / JS', ['go', 'javascript']],
  ] as const)('derives normalized languages from %s', (language, expected) => {
    expect(languagesOf({ language })).toEqual(expected);
  });
  it('respects explicit languages, capabilities, start kind and any/all semantics', () => {
    expect(languagesOf({ ...base, languages: ['kt', 'GoLang'] })).toEqual(['kotlin', 'go']);
    expect(armFindings(base, { languages: ['typescript'] }, 'x')).toEqual([]);
    expect(armFindings(base, { languages: ['ts'], languageMatch: 'all', kinds: ['greenfield'],
      requiredCapabilities: ['payments'], excludedCapabilities: ['search'] }, 'x').map(x => x.code))
      .toEqual(['language', 'kind', 'capability_required', 'capability_excluded']);
    expect(armFindings(base, undefined, 'x')).toEqual([]);
    expect(setFindings({ ...base, requirements: { sandboxes: ['docker'] } }, 'seatbelt')[0].code).toBe('set_sandbox');
    expect(hostFindings({ hostTools: ['missing-command-that-cannot-exist'], minNodeMajor: 900, minPythonMinor: '999.99' })
      .map(f => f.code)).toEqual(['host_tool', 'node_version', 'python_version']);
  });
  it('keeps human decisions advisory while blocking unknown and miscast models', () => {
    expect(poWarnings(base, false)[0].code).toBe('po_disabled');
    expect(poWarnings({ ...base, hasKnowledge: false }, true, true).map(w => w.code)).toEqual(['automatic', 'knowledge_missing']);
    expect(poWarnings(base, false, true).map(w => w.code)).toEqual(['automatic']);
    expect(poWarnings({ ...base, hasKnowledge: false }, true)[0].code).toBe('knowledge_missing');
    const profile = new ProfileStore(root).get('strict-po');
    const store = new ModelStore(root);
    const aux = store.create({ id: 'scoring-only', displayName: 'QA', runner: 'http-adapter',
      endpoint: 'https://example.invalid/api', paramsSchema: { type: 'object', properties: {} } });
    expect(modelRoles(aux)).toEqual(['auxiliary']);
    expect(modelRoles({ runner: 'http-adapter', bridge: true })).toContain('agent');
    const models = store.list().models;
    expect(modelFindings(models, { model: aux.id, judgeModel: 'ghost' }, profile).map(f => f.code)).toEqual(['auxiliary_only', 'model_missing']);
    profile.owner.model = 'small-fixture'; profile.owner.reasoningEffort = 'persistent';
    profile.router.model = 'ghost-router';
    expect(modelFindings(models, { model: 'small-fixture', reasoningEffort: 'high', judgeReasoningEffort: 'persistent' }, profile)
      .map(f => [f.role, f.code])).toEqual([['agent', 'effort'], ['judge', 'effort'], ['router', 'model_missing'], ['owner', 'effort']]);
  });
  it('plans the same policy used by workers without replacing explicit zeroes or inventing overrides', async () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const profiles = new ProfileStore(root);
    const inherited = { maxOuterTurns: 4, onCap: 'stop' as const, idleStallMinutes: 5, maxEnvRecoveryNudges: 1 };
    const profile = profiles.create({
      ...profiles.get('strict-po'), id: 'bounded', loopPolicy: { ...inherited, taskTimeoutSec: 6 },
    });
    const input = { ...runInput, profileId: profile.id };
    const overrides = {
      maxOuterTurns: 0, onCap: 'graceful_wrapup' as const, idleStallMinutes: 0, maxEnvRecoveryNudges: 0, taskTimeoutSec: 0,
    };
    expect(LaunchRequestSchema.parse(input)).toEqual(input);
    for (const request of [input, { ...input, ...overrides }]) {
      const plan = await studio.planRun(request);
      const state = studio.createRun(request);
      const policy = effectivePolicy(state.config, state.profile);
      const expected = request === input ? { ...inherited, taskTimeoutSec: 6 } : overrides;
      expect({ ...policy, taskTimeoutSec: state.config.taskTimeoutSec }).toEqual(expected);
      expect(plan.config).toMatchObject(expected);
      if (request === input) {
        expect(state.config).not.toHaveProperty('onCap');
        expect(state.config).not.toHaveProperty('maxEnvRecoveryNudges');
      }
    }
  });
  it('keeps the workflow pin stable when compatibility fields are omitted', () => {
    const plain = prepareWorkflowDraft(workflowExample);
    expect(plain.pin).toBe('845ffe7324c502a96b328335d69413003e13935f6e07d0efb86c1b04d8f021a2');
    expect(prepareWorkflowDraft({ ...workflowExample, compatibility: { languages: ['js'] } }).pin).not.toEqual(plain.pin);
    expect(() => prepareWorkflowDraft({ ...workflowExample, compatibility: { languageMatch: 'other' } })).toThrow();
  });
  it('plans every track × arm, blocks by default and records each explicit exclusion', async () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const editor = new SetEditor(root, studio.tracksRoot);
    await editor.clone(trackId, 'python-set');
    const next = editor.read('python-set');
    await editor.write({ ...next, languages: ['py'] }, 'python-set');
    const adapter = await studio.workflows.createDraft({ ...workflowExample, compatibility: { languages: ['js'] } });
    const config = { trackIds: [trackId, 'python-set'], arms: ['agent-default', adapter.id], dryRun: true };
    const plan = await planSuite(studio, config);
    expect(plan.ready).toBe(false);
    expect(plan.matrix.map(r => r.ready)).toEqual([true, false]);
    expect(() => studio.createRun({ ...runInput, trackId: 'python-set', arms: [adapter.id] })).toThrow(/language/);
    const explicit = await planSuite(studio, { ...config, skipIncompatibleArms: true });
    expect(explicit.ready).toBe(true);
    const allRejected = { ...config, arms: [adapter.id], skipIncompatibleArms: true };
    const partial = await planSuite(studio, allRejected);
    expect(partial.ready).toBe(true);
    expect(partial.matrix[1]).toMatchObject({ ready: false, excluded: true, arms: [], skipped: [{ armId: adapter.id }] });
    expect((await planSuite(studio, { ...allRejected, trackIds: ['python-set'] })).ready).toBe(false);
    expect((await planSuite(studio, { ...allRejected, trackIds: [trackId, 'missing'] })).ready).toBe(false);
    expect(explicit.matrix[1].skipped).toMatchObject([{ armId: adapter.id, findings: [{ code: 'language' }] }]);
    expect(studio.store.listRuns()).toEqual([]);
  });
});

describe('local copies and checkpoints', () => {
  it('rejects a merge with the recorded parents and receipt but a different verified tree', async () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
    const arm = state.arms['agent-default'];
    const dir = path.dirname(arm.repoDir);
    const task = arm.tasks[0];
    expect(resumePoint(arm, {})?.count).toBe(1);
    const file = path.join(dir, 'checkpoints/forge-after-task-01.json');
    const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
    const pr = snapshot.forge.pullRequests[0];
    const other = git(arm.repoDir, ['commit-tree', task.preCommit + '^{tree}',
      '-p', task.preCommit!, '-p', task.headSha!, '-m', 'Unverified merge']);
    expect(git(arm.repoDir, ['show', '-s', '--format=%P', other])).toBe(task.preCommit + ' ' + task.headSha);
    pr.mergeCommitSha = other;
    snapshot.postCommit = other;
    task.postCommit = other;
    const bytes = JSON.stringify(snapshot);
    task.checkpointSha256 = hashBuffer(bytes);
    write(file, bytes);
    const receipt = path.join(dir, 'forge/receipts/1.json');
    fs.chmodSync(receipt, 0o600);
    write(receipt, JSON.stringify(receiptFor(pr, other)));
    expect(() => resumePoint(arm, { fromCheckpoint: true })).toThrow(/checkpoint verification/i);
  });

  it.each(['wrong base', 'duplicate reference', 'mismatched references'])(
    'rejects a matching tree and receipt with %s across audit, checkpoint and archive',
    async problem => {
      const track = makeTrack(root);
      const studio = new ScriptedCodex().studio(root);
      const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
      const arm = state.arms['agent-default'];
      const repo = arm.repoDir, dir = path.dirname(repo);
      const task = arm.tasks[0];
      const file = path.join(dir, 'checkpoints/forge-after-task-01.json');
      const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
      const pr = snapshot.forge.pullRequests[0];
      const tree = task.headSha + '^{tree}';
      if (problem === 'wrong base') {
        task.headSha = git(repo, ['commit-tree', tree, '-p', arm.seedCommit!, '-m', 'Different parent']);
        pr.headSha = task.headSha;
      }
      const trailer = problem === 'wrong base' ? 'Refs: #1' :
        problem === 'duplicate reference' ? 'Refs: #1\nRefs: #1' : 'Refs: #2\n  Refs: #1';
      const merge = git(repo, ['commit-tree', tree, '-p', task.preCommit!, '-p', task.headSha!, '-m', 'Merge\n\n' + trailer]);
      expect(git(repo, ['show', '-s', '--format=%T', merge])).toBe(git(repo, ['rev-parse', tree]));
      git(repo, ['update-ref', 'refs/heads/main', merge, task.postCommit!]);
      const bytes = JSON.stringify(snapshot).replaceAll(task.postCommit!, merge);
      task.postCommit = merge;
      task.checkpointSha256 = hashBuffer(bytes);
      write(file, bytes);
      write(path.join(dir, 'forge/state/issues.json'), JSON.stringify(JSON.parse(bytes).forge));
      const receipt = path.join(dir, 'forge/receipts/1.json');
      fs.chmodSync(receipt, 0o600);
      write(receipt, JSON.stringify(receiptFor(pr, merge)));

      const result = auditForge(dir, arm, loadExamManifest(track));
      const archive = packGitHistory(repo, merge);
      const history = taskCommits(state)[arm.armId];
      expect(() => inspectGitHistory(archive, history)).toThrow(/Forge merge/);
      expect(() => resumePoint(arm, { fromCheckpoint: true })).toThrow(/checkpoint verification/i);
      expect(result.valid).toBe(false);
      expect(result.autoClosed).toEqual({ passed: 0, total: 1, rate: 0 });
      expect(result.problems).toEqual([problem === 'wrong base'
        ? 'PR #1 does not match the verified mainline merge.' : 'PR #1 has no unique mainline reference.']);
    },
  );

  it('reads multiline merge history in bounded batches and rejects partial or out-of-order Git records', async () => {
    const manifest = loadExamManifest(makeTrack(root));
    const studio = new ScriptedCodex().studio(root);
    const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
    const arm = state.arms['agent-default'];
    const repo = arm.repoDir, dir = path.dirname(repo);
    expect(auditForge(dir, { ...arm, tasks: [...arm.tasks, arm.tasks[0]] }, manifest).valid).toBe(false);
    const source = readForge(path.join(dir, 'forge')).pullRequests[0];
    const tree = git(repo, ['rev-parse', source.headSha + '^{tree}']);
    let prior = source.baseSha!;
    const entries = Array.from({ length: 9 }, (_, index) => {
      const number = index + 1, taskId = 'task-0' + number;
      const baseSha = prior;
      const headSha = git(repo, ['commit-tree', tree, '-p', baseSha, '-m', 'Change ' + number]);
      const body = ['Merge ' + number, '', [headSha, tree, baseSha].join(' '), '', 'Refs: #' + number].join('\n');
      const mergeCommitSha = git(repo, ['commit-tree', tree, '-p', baseSha, '-p', headSha, '-m', body]);
      prior = mergeCommitSha;
      return {
        pr: { ...source, taskId, number, baseSha, headSha, mergeCommitSha, headBranch: 'feat/' + taskId },
        record: { ...arm.tasks[0], taskId, prNumber: number, preCommit: baseSha, headSha, postCommit: mergeCommitSha },
      };
    });
    const requests = entries.map(e => e.pr);
    const read = vi.spyOn(await import('../src/core/git.js'), 'gitRaw');
    const { merged, check } = mergeChecks(repo, requests);
    expect(merged).toEqual(requests);
    for (const { record, pr } of entries) expect(check(record, pr, pr.baseSha)).toBe('verified');
    expect(read).toHaveBeenCalledTimes(2);
    const first = read.mock.results[0].value as string;
    read.mockReturnValueOnce(first.slice(0, -1));
    expect(() => mergeChecks(repo, requests)).toThrow(/incomplete/i);
    const fields = first.split('\0');
    read.mockReturnValueOnce([...fields.slice(2, 4), ...fields.slice(0, 2), ...fields.slice(4)].join('\0'));
    expect(() => mergeChecks(repo, requests)).toThrow(/invalid commit/i);
  });

  it('refuses a changed manifest pin between catalog lookup and cloning', async () => {
    const mount = path.join(root, 'mounted');
    const id = 'fixture-alpha';
    const original = path.join(mount, id);
    fs.cpSync(path.join(fixtures, id), original, { recursive: true });
    const store = new WorkflowStore(root, mount);
    const catalog = store.list();
    const file = path.join(original, 'workflow.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    write(file, JSON.stringify({ ...manifest, pin: 'a'.repeat(64) }));
    vi.spyOn(store, 'list').mockReturnValueOnce(catalog);
    await expect(cloneWorkflow(root, store, id, 'copy')).rejects.toThrow(/package|digest/i);
    expect(fs.existsSync(path.join(root, 'workflows/custom/copy'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).pin).toBe('a'.repeat(64));
  });

  it.each([...BUILTIN_ARM_IDS, ...fixtureIds])('materializes %s with its exact prompt contract and verifiable assets', async id => {
    const project = root;
    const store = new WorkflowStore(root, fixtures);
    const source = getAdapter(id, store.list());
    bindFixture(root);
    const saved = await cloneWorkflow(project, store, id, id + '-copy');
    expect(saved.forkedFrom?.id).toEqual(id);
    const adapter = store.list().find(a => a.id === saved.id)!;
    const ctx = { studioRoot: project, runDir: root, armDir: path.join(root, 'arm'),
      repoDir: path.join(root, 'arm/repo'), taskIssueId: 7 };
    const manifest = loadExamManifest(makeTrack(root));
    const task = manifest.tasks[0];
    expect(adapter.buildOnboardingPrompt(ctx, manifest)).toEqual(source.buildOnboardingPrompt(ctx, manifest));
    expect(adapter.buildTaskPrompt(ctx, manifest, task, 'Public ticket')).toEqual(source.buildTaskPrompt(ctx, manifest, task, 'Public ticket'));
    expect(adapter.buildReworkPrompt(ctx, manifest, task, 'Failed check')).toEqual(source.buildReworkPrompt(ctx, manifest, task, 'Failed check'));
    const failingTask = { ...task, title: '{{taskId}} · $& — 代入' };
    const failure = 'Check ${value} failed: {{title}} / $1';
    expect(adapter.buildReworkPrompt(ctx, manifest, failingTask, failure))
      .toEqual(source.buildReworkPrompt(ctx, manifest, failingTask, failure));
    fs.mkdirSync(ctx.repoDir, { recursive: true });
    expect((await checkAdapterReadiness(root, adapter)).ready).toBe(true);
    const runtime = await adapter.provision(ctx);
    expect(runtime.integrity.every(x => x.matched)).toBe(true);
    if (id === 'fixture-cli') expect(runtime.env.PATH?.split(':')[0]).toContain('tool-input');
    for (const asset of saved.assets) expect(fs.existsSync(path.join(ctx.repoDir, asset.mount))).toBe(true);
    const { displayName, description, paradigm, prompts, color } = saved;
    expect(store.update(saved.id, { displayName, description, paradigm, prompts, color, compatibility: { languages: ['go'] } }).pin)
      .not.toBe(saved.pin);
    store.delete(saved.id);
    expect(store.list().some(a => a.id === saved.id)).toBe(false);
  });
  it.each(['product-knowledge.md', 'Product-Knowledge.md'])('does not claim the existing ticket %s as a new brief', async filename => {
    const editor = new SetEditor(root, path.join(root, 'tracks'));
    const id = setTemplate.trackId;
    await editor.write({ ...setTemplate, tasks: [{ id: 'task-01', title: 'Export', ticket: 'Export active accounts.' }] });
    const dir = path.join(root, 'tracks/custom', id);
    const manifest = path.join(dir, 'exam.json');
    const raw = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    fs.renameSync(path.join(dir, raw.tasks[0].file), path.join(dir, filename));
    raw.tasks[0].file = filename;
    write(manifest, JSON.stringify(raw));
    const draft = editor.read(id);
    expect(draft.knowledge).toBe('');
    await editor.write({ ...draft, title: 'Updated title' }, id);
    const before = hashDir(dir);
    await expect(editor.write({ ...editor.read(id), knowledge: 'Product policy' }, id)).rejects.toThrow(/already in use/);
    expect(hashDir(dir)).toEqual(before);
    expect(editor.read(id).tasks[0].ticket).toBe('Export active accounts.');
  });
  it('defaults new drafts, preserves an omitted edit version and validates version changes atomically', async () => {
    const editor = new SetEditor(root, path.join(root, 'tracks'));
    const id = setTemplate.trackId;
    const created = await editor.write({ ...setTemplate, trackVersion: undefined,
      tasks: [{ id: 'task-01', title: 'Export', ticket: 'Export active accounts.' }] });
    expect(created.trackVersion).toBe('0.1.0');
    const dir = path.join(root, 'tracks/custom', id);
    const keys = Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'exam.json'), 'utf8')));
    expect(keys[keys.indexOf('trackId') + 1]).toBe('trackVersion');
    const draft = editor.read(id);
    await editor.write({ ...draft, trackVersion: '0.1.0-rc.1' }, id);
    const update = editor.read(id);
    expect(update.trackVersion).toBe('0.1.0-rc.1');
    expect(update.digest).not.toBe(draft.digest);
    await expect(editor.write({ ...update, trackVersion: '1.2.3+build' }, id)).rejects.toThrow(/trackVersion/);
    expect(hashDir(dir)).toBe(update.digest);
    await editor.write({ ...update, title: 'Revised title', trackVersion: undefined }, id);
    expect(editor.read(id).trackVersion).toBe(update.trackVersion);
    expect((await editor.clone(id, 'release-candidate')).trackVersion).toBe(update.trackVersion);
  });

  it('retains an implicit knowledge file when editing a package without a declared brief', async () => {
    const editor = new SetEditor(root, path.join(root, 'tracks'));
    const id = setTemplate.trackId;
    await editor.write({ ...setTemplate, tasks: [{ id: 'task-01', title: 'Export', ticket: 'Export active accounts.' }] });
    const dir = path.join(root, 'tracks/custom', id);
    write(path.join(dir, 'owner-adr.md'), 'Active accounts only.');
    const draft = editor.read(id);
    expect(draft.knowledge).toBe('Active accounts only.');
    await editor.write({ ...draft, knowledge: 'Include new accounts.' }, id);
    expect(fs.readFileSync(path.join(dir, 'owner-adr.md'), 'utf8')).toBe('Include new accounts.');
    expect(fs.existsSync(path.join(dir, 'product-knowledge.md'))).toBe(false);
  });
  it('preserves source bytes, rejects stale drafts and forged script or epoch changes, and permits verified edits', async () => {
    const original = makeTrack(root, 3);
    const hash = hashDir(original);
    const editor = new SetEditor(root, path.dirname(original));
    const copy = await editor.clone(trackId, 'new-set');
    expect(copy.forkedFrom).toEqual({ id: trackId, officialDigest: hash });
    expect(() => editor.read(trackId)).toThrow(/read-only/);
    const draft = editor.read('new-set');
    await expect(editor.write({ ...draft, graders: {} }, 'new-set')).rejects.toThrow();
    await expect(editor.write({ ...draft, verifyCommands: ['exit 0'] }, 'new-set')).rejects.toThrow();
    await expect(editor.write({ ...draft, tasks: draft.tasks.map((t, i) => ({ ...t, epoch: i === 1 ? 'B' : 'A' })) }, 'new-set')).rejects.toThrow();
    const tasks = draft.tasks.reverse().map(t => ({ ...t, tags: ['billing'] }));
    expect((await editor.write({ ...draft, knowledge: 'Product scope', tasks }, 'new-set')).tasks[0].id).toBe('task-03');
    await expect(editor.write(draft, 'new-set')).rejects.toThrow(/changed/);
    expect(editor.read('new-set').knowledge).toBe('Product scope');
    editor.remove('new-set');
    expect(hashDir(original)).toBe(hash);
  });
  it('retries from the last verified merge, even with a dirty branch and stale Forge store', async () => {
    makeTrack(root, 2);
    const scripted = new ScriptedCodex();
    const run = scripted.run;
    let fail = true;
    scripted.run = async opts => {
      const answer = await run(opts);
      if (fail && opts.env?.FORGE_CLI && answer.finalMessage.includes('Closes #2')) {
        fs.appendFileSync(path.join(opts.cwd, 'ledger.mjs'), '??');
        fail = false;
      }
      return answer;
    };
    const studio = scripted.studio(root);
    const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
    const arm = state.arms['agent-default'];
    expect(arm.tasks.map(t => t.status)).toEqual(['passed', 'failed']);
    const file = path.join(path.dirname(arm.repoDir), 'checkpoints/forge-after-task-01.json');
    const valid = fs.readFileSync(file, 'utf8');
    write(file, valid + ' ');
    await expect(studio.checkRetryTools(state.runId)).rejects.toThrow(/verification failed/);
    write(file, valid);
    expect(resumePoint(arm, {})?.count).toBe(1);
    write(path.join(arm.repoDir, 'temporary.local'), 'unfinished');
    write(path.join(path.dirname(arm.repoDir), 'forge/state/issues.json'), 'bad state');
    const done = await studio.retryRun(state.runId, { armId: arm.armId, fromCheckpoint: true, autoGrade: false });
    expect(done.status, done.arms['agent-default'].error ?? '').toBe('completed');
    expect(done.arms['agent-default'].tasks[0]).toEqual(arm.tasks[0]);
    expect(done.arms['agent-default'].tasks[1].attempt).toEqual(2);
    expect(done.resumedFrom?.[0]).toMatchObject({ taskId: 'task-01', full: false });
    expect(scripted.calls.filter(o => o.prompt.startsWith('# Repository setup'))).toHaveLength(1);
    expect(readForge(path.join(path.dirname(arm.repoDir), 'forge')).pullRequests.map(pr => pr.state)).toEqual(['merged', 'merged']);
    expect(git(arm.repoDir, ['status', '--short'])).toBe('');
    expect(gitHead(arm.repoDir)).toBe(done.arms['agent-default'].finalHead);
  });
  it('keeps mutable operator metadata separate and hidden originals available to existing runs', async () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const state = studio.createRun(runInput);
    const local = new Overrides(root);
    local.set('workflow', 'agent-default', true);
    expect(() => studio.createRun(runInput)).toThrow(/hidden/);
    expect((await studio.executeRun(state.runId)).status).toBe('completed');
    const dir = studio.store.runDir(state.runId);
    const evidence = path.join(dir, 'verdict/results.json');
    const before = fs.readFileSync(evidence);
    const notes = new OperatorNotes(dir);
    notes.meta({ name: 'Pilot', notes: 'Review', tags: ['a', 'a'] });
    expect(notes.meta().tags).toEqual(['a']);
    notes.cells(state, { armId: 'agent-default', taskId: 'task-01', starred: true, note: 'review later' });
    expect(() => notes.cells(state, { armId: 'agent-default', taskId: 'task-88', starred: true })).toThrow();
    expect(fs.readFileSync(evidence)).toEqual(before);
    expect(local.restore()).toEqual({});
  });
});

describe('catalog consistency within one operation', () => {
  it('pins the verified model and its origin even if the next catalog read would return a different endpoint', () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const registry = new ModelStore(root);
    const record = registry.create({ id: 'scoped-agent', displayName: 'Scoped agent', runner: 'http-adapter',
      endpoint: 'https://example.invalid/original', bridge: true,
      paramsSchema: { type: 'object', properties: {} },
      pricing: { inputPer1M: 2, cachedInputPer1M: 1, outputPer1M: 3 } });
    const first = registry.list();
    registry.update(record.id, { ...record, endpoint: 'https://example.invalid/replaced', pricing: undefined });
    const read = vi.spyOn(ModelStore.prototype, 'list').mockReturnValueOnce(first);
    const harness = vi.spyOn(HarnessStore.prototype, 'get');
    const run = studio.createRun({ ...runInput, model: record.id });
    const frozen = runModel(studio.store.runDir(run.runId), run, record.id);
    expect(frozen).toEqual(record);
    expect(run.customModels).toEqual([record.id]);
    expect(run.pricing).toEqual({ [record.id]: record.pricing });
    expect(read).toHaveBeenCalledTimes(1);
    expect(harness).toHaveBeenCalledTimes(1);
    const fresh = studio.createRun({ ...runInput, model: record.id });
    expect(fresh.modelPins[record.id]).not.toBe(run.modelPins[record.id]);
    expect(fresh.pricing).toBeUndefined();
  });

  it('blocks a mounted set with a different manifest ID in planning, preflight and creation', async () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const file = path.join(root, 'tracks', trackId, 'exam.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    write(file, JSON.stringify({ ...manifest, trackId: 'different-set' }));
    const review = await preflightRun(studio, runInput, false);
    expect(review).toMatchObject({ ready: false, findings: [{ code: 'set_missing', detail: trackId }] });
    expect(studio.listTracks()).toEqual([]);
    expect(() => studio.createRun(runInput)).toThrow('Catalog ID does not match exam.json.');
    await expect(studio.planRun(runInput)).rejects.toThrow('Catalog ID does not match exam.json.');
    expect(studio.store.runIds()).toEqual([]);
  });

  it('uses one catalog for credential and role checks and never caches it across preflights', async () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const registry = new ModelStore(root);
    const model = registry.create({ id: 'review-agent', displayName: 'Review', runner: 'http-adapter', bridge: true,
      endpoint: 'https://example.invalid/model', paramsSchema: { type: 'object', properties: {} } });
    const first = registry.list();
    registry.delete(model.id);
    const read = vi.spyOn(ModelStore.prototype, 'list').mockReturnValueOnce(first);
    const profiles = vi.spyOn(ProfileStore.prototype, 'list');
    const input = { ...runInput, model: model.id };
    const initial = await preflightRun(studio, input);
    expect(initial.findings.some(f => f.code === 'model_missing')).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(profiles).toHaveBeenCalledTimes(1);
    const next = await preflightRun(studio, input);
    expect(next.findings).toContainEqual({ code: 'model_missing', role: 'agent', detail: model.id });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('checks tools and interpreter versions inside the pinned Docker image once per plan', async () => {
    const dir = makeTrack(root);
    const requirements = { hostTools: ['sh'], minNodeMajor: 20, minPythonMinor: '3.10' };
    write(path.join(dir, 'exam.json'), JSON.stringify({ ...loadExamManifest(dir), requirements }));
    const image = 'sha256:' + 'b'.repeat(64);
    const docker = path.join(root, 'docker');
    write(docker, `#!/bin/sh
case "$1" in
  info) echo linux/arm64 ;;
  image) [ ! -f "$0.missing" ] || exit 1; echo 'linux/arm64 1 ${image} codex=1.2.3' ;;
  run) printf '%s' "$*" | tr '\\n' ' ' >> "$0.calls"; echo >> "$0.calls"; echo '{"tools":["node","python3"],"node":18,"python":"3.9"}' ;;
  *) exit 1 ;;
esac`);
    const python = path.join(root, 'python3');
    write(python, '#!/bin/sh\necho 3 11\n');
    for (const file of [docker, python]) fs.chmodSync(file, 0o700);
    vi.stubEnv('PATH', root + path.delimiter + process.env.PATH);
    vi.stubEnv('DAYTWOBENCH_PYTHON', python);
    try {
      const studio = new ScriptedCodex().studio(root);
      expect((await preflightRun(studio, { ...runInput, isolationMode: 'seatbelt' }, false)).ready).toBe(true);
      expect(fs.existsSync(docker + '.calls')).toBe(false);
      const input = { ...runInput, isolationMode: 'docker' as const };
      await new SetEditor(root, studio.tracksRoot).clone(trackId, 'second-set');
      const matrix = await planSuite(studio, {
        arms: input.arms, isolationMode: 'docker', trackIds: [trackId, 'second-set'], profileIds: ['strict-po', 'busy-founder'],
      });
      const issues = [{ code: 'host_tool', detail: 'sh' }, { code: 'node_version', detail: '20' }, { code: 'python_version', detail: '3.10' }];
      expect.soft(matrix.matrix.map(row => row.findings)).toEqual([issues, issues, issues, issues]);
      const calls = () => fs.readFileSync(docker + '.calls', 'utf8').trim().split('\n');
      expect(calls()).toHaveLength(1);
      for (const flag of ['--rm', '--network none', '--read-only', '--pull never', '--entrypoint /bin/sh', image]) {
        expect(calls()[0]).toContain(flag);
      }
      expect((await preflightRun(studio, input, false)).findings).toEqual(issues);
      expect(() => studio.createRun(input)).toThrow(/host_tool/);
      expect(calls()).toHaveLength(3);
      write(docker + '.missing', '');
      expect((await preflightRun(studio, input, false)).findings.map(f => f.code)).toEqual(['sandbox_unavailable']);
      expect(calls()).toHaveLength(3);
    } finally { vi.unstubAllEnvs(); }
  });

  it('checks host requirements once per set and plan and never carries authorization into a launch', async () => {
    const manifest = path.join(makeTrack(root), 'exam.json');
    write(manifest, JSON.stringify({ ...loadExamManifest(path.dirname(manifest)), requirements: { minPythonMinor: '3.9' } }));
    const python = path.join(root, 'python3');
    const version = (minor: number) => {
      write(python, '#!/bin/sh\nprintf x >> "$0.calls"\necho 3 ' + minor + '\n');
      fs.chmodSync(python, 0o700);
    };
    const count = () => fs.readFileSync(python + '.calls', 'utf8').length;
    const studio = new ScriptedCodex().studio(root);
    const matrix = { trackIds: [trackId], arms: runInput.arms, dryRun: true,
      modelIds: ['gpt-6.3-astra', 'small-fixture'], profileIds: ['strict-po', 'busy-founder'] };
    vi.stubEnv('DAYTWOBENCH_PYTHON', python);
    try {
      version(10);
      expect((await planSuite(studio, matrix)).eligibleRuns).toBe(4);
      const suiteProbes = count();
      expect((await studio.planRun(runInput)).ready).toBe(true);
      const singleProbes = count() - suiteProbes;
      version(8);
      expect(() => studio.createRun(runInput)).toThrow(/python_version/);
      const rejected = await planSuite(studio, matrix);
      expect(rejected.eligibleRuns).toBe(0);
      expect(rejected.matrix.map(row => row.findings)).toEqual(Array.from({ length: 4 },
        () => [{ code: 'python_version', detail: '3.9' }]));
      expect(rejected.matrix[0].findings[0]).not.toBe(rejected.matrix[1].findings[0]);
      expect(studio.store.listRuns()).toEqual([]);
      expect([suiteProbes, singleProbes, count()]).toEqual([1, 1, 4]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('evaluates the whole suite against one model and profile catalog while checking each role', async () => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root);
    const models = vi.spyOn(ModelStore.prototype, 'list');
    const profiles = vi.spyOn(ProfileStore.prototype, 'list');
    const harnesses = vi.spyOn(HarnessStore.prototype, 'list');
    const workflows = vi.spyOn(studio.workflows, 'list');
    const input = { trackIds: [trackId], arms: runInput.arms, dryRun: true,
      modelIds: ['gpt-6.3-astra', 'missing-model'], profileIds: ['strict-po', 'busy-founder'] };
    const planned = await planSuite(studio, input);
    expect(planned.matrix.map(row => row.ready)).toEqual([true, true, false, false]);
    expect(planned.eligibleRuns).toBe(2);
    expect(planned.matrix[3].findings).toContainEqual({ code: 'model_missing', role: 'agent', detail: 'missing-model' });
    expect(models).toHaveBeenCalledTimes(1);
    expect(profiles).toHaveBeenCalledTimes(1);
    expect(harnesses).toHaveBeenCalledTimes(1);
    expect(workflows).toHaveBeenCalledTimes(1);
  });
});

it('places new tickets outside a seed directory named tasks', async () => {
  const dir = makeTrack(root);
  const exam = path.join(dir, 'exam.json');
  const raw = JSON.parse(fs.readFileSync(exam, 'utf8'));
  fs.renameSync(path.join(dir, 'seed'), path.join(dir, 'tasks'));
  delete raw.graders.assertionsScript;
  write(exam, JSON.stringify({ ...raw, seedDir: 'tasks' }));
  const editor = new SetEditor(root, path.dirname(dir));
  await editor.clone(trackId, 'safe-copy');
  const draft = editor.read('safe-copy');
  const seed = path.join(root, 'tracks/custom/safe-copy/tasks');
  const before = hashDir(seed);
  await editor.write({ ...draft, tasks: [...draft.tasks, { ...draft.tasks[0], id: 'task-02', ticket: 'Another task.' }] }, 'safe-copy');
  expect.soft(hashDir(seed)).toBe(before);
  expect(editor.read('safe-copy').tasks[1].ticket).toBe('Another task.');
});

it('keeps distinct adjacent epoch IDs with identical display titles across edits', async () => {
  const dir = makeTrack(root, 2);
  const exam = path.join(dir, 'exam.json');
  const raw = JSON.parse(fs.readFileSync(exam, 'utf8'));
  for (const epoch of raw.epochs) epoch.title = 'Maintenance';
  write(exam, JSON.stringify(raw));
  const editor = new SetEditor(root, path.dirname(dir));
  await editor.clone(trackId, 'epoch-copy');
  const draft = editor.read('epoch-copy');
  const saved = await editor.write({ ...draft, title: 'Revised' }, 'epoch-copy');
  expect(saved.epochs).toEqual(raw.epochs);
});

it('P1 review verifies and refreshes the old Forge CLI on a mixed-release retry', async () => {
  makeTrack(root);
  const fake = new ScriptedCodex('blocked'), studio = fake.studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const arm = state.arms['agent-default'], dir = path.dirname(arm.repoDir);
  expect(arm.onboarding.status).toBe('passed');
  const cli = path.join(dir, 'forge/forge-cli.mjs'), current = fs.readFileSync(cli);
  const old = Buffer.concat([current, Buffer.from('\n// previous engine\n')]);
  fs.chmodSync(cli, 0o700);
  fs.writeFileSync(cli, old);
  for (const step of [arm.onboarding, ...arm.tasks]) for (const r of [...step.binIntegrityBefore, ...step.binIntegrityAfter]) {
    if (r.target.endsWith('/forge-cli.mjs')) r.expectedSha256 = r.actualSha256 = hashBuffer(old);
  }
  const original = structuredClone(arm.onboarding);
  state.execution!.engineDigest = 'e'.repeat(64);
  state.execution!.releaseId = state.releaseId = 'v0.1.0-eeeeeeeeeeeeeeee';
  studio.store.saveState(state);
  fake.scenario = 'complete';
  fs.appendFileSync(cli, '// unexpected change');
  await expect(studio.retryRun(state.runId, { fromCheckpoint: true })).rejects.toThrow(/checkpoint verification/i);
  expect(fs.readFileSync(cli).equals(current)).toBe(false);
  fs.writeFileSync(cli, old);
  const done = await studio.retryRun(state.runId, { fromCheckpoint: true, autoGrade: true });
  expect(done.status, done.arms[arm.armId].error ?? '').toBe('completed');
  expect(done.arms[arm.armId].onboarding).toEqual(original);
  expect(fs.readFileSync(cli).equals(current)).toBe(true);
  const { readVerdict } = await import('../src/core/bundle.js');
  expect(readVerdict(root, state.runId).report.provenance.deviations).toContain('mixed_release_resume');
}, 60000);

async function previousCli(blocked: boolean) {
  makeTrack(root, 1, true);
  const studio = new ScriptedCodex(blocked ? 'blocked' : 'complete').studio(root);
  const run = await studio.executeRun(studio.createRun({ ...runInput, autoGrade: false }).runId);
  const arm = run.arms['agent-default'], cli = path.join(path.dirname(arm.repoDir), 'forge/forge-cli.mjs');
  const current = fs.readFileSync(cli), old = Buffer.concat([current, Buffer.from('\n// earlier version\n')]);
  fs.chmodSync(cli, 0o700);
  fs.writeFileSync(cli, old);
  for (const step of [arm.onboarding, ...arm.tasks]) for (const r of [...step.binIntegrityBefore, ...step.binIntegrityAfter]) {
    if (r.target.endsWith('/forge-cli.mjs')) r.expectedSha256 = r.actualSha256 = hashBuffer(old);
  }
  run.execution!.engineDigest = 'd'.repeat(64);
  run.execution!.releaseId = run.releaseId = 'v0.1.0-dddddddddddddddd';
  studio.store.saveState(run);
  return { studio, run, arm, cli, old, current };
}

it('verifies the original and disposable Forge CLIs independently during rework', async () => {
  const { studio, run, arm, cli, old } = await previousCli(false);
  const { readVerdict } = await import('../src/core/bundle.js');
  await studio.grade(run.runId, { runRework: true, maxReworkRounds: 1 });
  const { report } = readVerdict(root, run.runId);
  expect(fs.readFileSync(cli)).toEqual(old);
  expect(report.integrityFailures ?? []).toEqual([]);
  expect(report.arms[arm.armId].rework.rounds[0].commit).toBeTruthy();
}, 60000);

it('binds a resumed CLI replacement to its old and new digest before the next receipt', async () => {
  const { arm, cli, old, current } = await previousCli(true);
  const { restorePoint, verifiedPrefix, resumePoint } = await import('../src/engine/checkpoint.js');
  restorePoint(arm, verifiedPrefix(arm, 0));
  expect(fs.readFileSync(cli)).toEqual(current);
  expect(resumePoint(arm, {})?.count).toBe(0);
  const migration = path.join(path.dirname(cli), 'cli-migration.json');
  expect(fs.existsSync(migration)).toBe(true);
  const receipt = JSON.parse(fs.readFileSync(migration, 'utf8'));
  expect(receipt).toMatchObject({ from: hashBuffer(old), to: hashBuffer(current) });
  for (const key of ['from', 'to']) {
    write(migration, JSON.stringify({ ...receipt, [key]: '0'.repeat(64) }));
    expect(() => resumePoint(arm, {})).toThrow(/checkpoint/i);
  }
  fs.unlinkSync(migration);
  expect(() => resumePoint(arm, {})).toThrow(/checkpoint/i);
}, 60000);

it('survives interrupted three-version Forge migration on either side of publication', async () => {
  const { arm, cli, old, current } = await previousCli(true);
  const { checkpointCli } = await import('../src/forge/runtime.js');
  const middle = Buffer.concat([old, Buffer.from('// intermediate CLI\n')]);
  fs.writeFileSync(cli, middle);
  const migration = path.join(path.dirname(cli), 'cli-migration.json');
  const receipt = { from: hashBuffer(old), to: hashBuffer(middle) };
  write(migration, JSON.stringify(receipt));
  expect(checkpointCli(arm)).toBe(true);
  write(migration, JSON.stringify({ ...receipt, from: '0'.repeat(64) }));
  expect(checkpointCli(arm)).toBe(false);
  write(migration, JSON.stringify(receipt));
  const rename = fs.renameSync;
  const fault = vi.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
    if (dest === cli) throw new Error('interrupted replacement');
    rename(src, dest);
  });
  try { expect(() => checkpointCli(arm, 0)).toThrow('interrupted replacement'); }
  finally { fault.mockRestore(); }
  expect(JSON.parse(fs.readFileSync(migration, 'utf8'))).toMatchObject(receipt);
  expect(checkpointCli(arm)).toBe(true);
  fs.writeFileSync(cli, current);
  expect(checkpointCli(arm)).toBe(true);
  expect(checkpointCli(arm, 0)).toBe(true);
  expect(JSON.parse(fs.readFileSync(migration, 'utf8'))).toMatchObject({ from: receipt.from, to: hashBuffer(current) });
  fs.writeFileSync(cli, 'unrecorded');
  expect(checkpointCli(arm)).toBe(false);
}, 60000);

it('verifies a prefix when the first draft PR merges second', async () => {
  makeTrack(root, 2);
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun(runInput).runId, { autoGrade: false });
  const arm = state.arms['agent-default'], dir = path.dirname(arm.repoDir);
  const snapshots = arm.tasks.map(t => path.join(dir, 'checkpoints/forge-after-' + t.taskId + '.json'));
  const [a, b] = snapshots.map(file => JSON.parse(fs.readFileSync(file, 'utf8')));
  const [first, second] = b.forge.pullRequests;
  first.number = 2;
  second.number = 1;
  // The host binds each merge message to its PR number, independently of the issue ID.
  let base = first.baseSha;
  for (const [i, pr] of [first, second].entries()) {
    const tree = pr.headSha + '^{tree}';
    if (i) pr.headSha = git(arm.repoDir, ['commit-tree', tree, '-p', base, '-m', 'Deliver task']);
    pr.baseSha = base;
    pr.mergeCommitSha = git(arm.repoDir, ['commit-tree', tree, '-p', base, '-p', pr.headSha, '-m', 'Refs: #' + pr.number]);
    Object.assign(arm.tasks[i], { preCommit: base, headSha: pr.headSha, postCommit: pr.mergeCommitSha });
    base = [a, b][i].postCommit = pr.mergeCommitSha;
  }
  b.forge.pullRequests = [second, first];
  a.forge.pullRequests = [{ ...second, state: 'open', taskId: null, checks: [], headSha: null, baseSha: null,
    mergeCommitSha: null, mergedAt: null, body: 'Draft', linkedIssues: [], closingIssues: [] }, first];
  a.forge.nextPrNumber = 3;
  for (const [i, pr] of [first, second].entries()) {
    arm.tasks[i].prNumber = pr.number;
    const text = JSON.stringify([a, b][i]);
    arm.tasks[i].checkpointSha256 = hashBuffer(text);
    write(snapshots[i], text);
    const receipt = path.join(dir, 'forge/receipts/' + pr.number + '.json');
    fs.chmodSync(receipt, 0o600);
    write(receipt, JSON.stringify(receiptFor(pr, pr.mergeCommitSha)));
  }
  expect(resumePoint(arm, { fromCheckpoint: true })?.count).toBe(2);
  a.forge.pullRequests[1].taskId = 'task-02';
  const damaged = JSON.stringify(a);
  arm.tasks[0].checkpointSha256 = hashBuffer(damaged);
  write(snapshots[0], damaged);
  expect(() => resumePoint(arm, {})).toThrow(/checkpoint/i);
});

it.each(['start', 'retry'])('uses only verified ticket and owner bytes throughout a %s', async mode => {
  const { BenchOrchestrator } = await import('../src/engine/orchestrator.js');
  const track = makeTrack(root, 2);
  const ticket = path.join(track, 'tickets/1.md'), owner = path.join(track, 'owner-brief.md');
  const initial = [ticket, owner].map(file => fs.readFileSync(file, 'utf8'));
  const fake = new ScriptedCodex('native');
  const observed: string[] = [];
  const studio = new BenchOrchestrator(root, undefined, { transport: 'app-server', turnRunner: async opts => {
    if (opts.prompt.startsWith('# Repository setup')) {
      write(ticket, 'Unreviewed replacement ticket');
      write(owner, 'Unreviewed replacement knowledge');
    }
    if (opts.outputSchemaPath && opts.prompt.includes('"productKnowledge"')) {
      const data = JSON.parse(opts.prompt.split('\n').at(-1)!);
      observed.push(data.currentTicket, data.productKnowledge);
      write(ticket, initial[0]); write(owner, initial[1]);
    }
    return fake.run(opts);
  } });
  const state = studio.createRun({ ...runInput, autoGrade: false, oracleEnabled: true });
  if (mode === 'retry') {
    state.status = state.arms['agent-default'].status = 'failed';
    studio.store.saveState(state);
  }
  const run = mode === 'retry' ? await studio.retryRun(state.runId, { full: true }) : await studio.executeRun(state.runId);
  expect(run.status, run.error ?? '').toBe('completed');
  expect.soft(observed).toEqual(initial);
  expect.soft(run.arms['agent-default'].tasks[0].ticketSha256).toBe(hashBuffer(initial[0]));
  expect(fake.calls.some(c => c.prompt.includes('Unreviewed replacement'))).toBe(false);
});

it('rejects a stale suite preview before an excluded set can double the launch', async () => {
  const { createStudioServer } = await import('../src/server/index.js');
  makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const editor = new SetEditor(root, studio.tracksRoot);
  await editor.clone(trackId, 'other-set');
  await editor.write({ ...editor.read('other-set'), languages: ['py'] }, 'other-set');
  const adapter = await studio.workflows.createDraft({ ...workflowExample, compatibility: { languages: ['js'] } });
  const request = { trackIds: [trackId, 'other-set'], arms: [adapter.id], skipIncompatibleArms: true, trials: 3, skipGate: true };
  const { server } = createStudioServer(root, { orchestrator: studio });
  const execute = vi.spyOn(studio, 'executeRun').mockImplementation(async id => studio.store.loadState(id)!);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback port.');
    const post = (options: object) => fetch('http://127.0.0.1:' + address.port + '/api/suites', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, ...options }) });
    const plan = await (await post({ dryRun: true })).json();
    expect(plan.eligibleRuns).toBe(3);
    expect.soft(plan.planDigest).toMatch(/^[a-f0-9]{64}$/);
    expect((await (await post({ dryRun: true })).json()).planDigest).toBe(plan.planDigest);
    await editor.write({ ...editor.read('other-set'), languages: ['js'] }, 'other-set');
    const next = await (await post({ dryRun: true })).json();
    expect(next.eligibleRuns).toBe(6);
    expect.soft(next.planDigest).not.toBe(plan.planDigest);
    const stale = await post({ expectedPlanDigest: plan.planDigest });
    expect.soft(stale.status).toBe(409);
    expect.soft(execute).not.toHaveBeenCalled();
    expect(studio.store.runIds()).toEqual([]);
    const accepted = await (await post({ expectedPlanDigest: next.planDigest })).json();
    expect(accepted.runIds).toHaveLength(6);
  } finally { server.closeAllConnections(); server.close(); }
});

it('binds the suite preview to selected catalog revisions with unchanged eligibility', async () => {
  const dir = makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const presets = new ProfileStore(root);
  const profile = presets.create({ ...presets.get('strict-po'), id: 'review-preview' });
  const registry = new ModelStore(root);
  const model = registry.create({ id: 'review-model', displayName: 'Review model', runner: 'http-adapter',
    endpoint: 'https://example.invalid/original', bridge: true, paramsSchema: { type: 'object', properties: {} } });
  const workflow = await studio.workflows.createDraft(workflowExample);
  const plan = () => planSuite(studio, { trackIds: [trackId], arms: [workflow.id], profileId: profile.id,
    model: model.id, judgeModel: 'gpt-6.3-astra', dryRun: true });
  const before = await plan();
  write(path.join(dir, 'tickets/1.md'), 'Updated scope.');
  const changed = await plan();
  presets.update(profile.id, { ...profile, name: 'Edited profile' });
  const edited = await plan();
  registry.update(model.id, { ...model, endpoint: 'https://example.invalid/revised' });
  const redirected = await plan();
  const { displayName, description, paradigm, prompts } = workflow;
  studio.workflows.update(workflow.id, { displayName, description, paradigm, prompts, color: '#abcdef' });
  const plans = [before, changed, edited, redirected, await plan()];
  expect(plans.map(p => p.eligibleRuns)).toEqual([1, 1, 1, 1, 1]);
  expect(new Set(plans.map(p => p.planDigest)).size).toBe(5);
  expect(JSON.stringify(plans)).not.toContain('example.invalid');
});

describe('launch consistency', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('masks real and symlinked studio and home paths without matching path suffixes', async () => {
    const { displayPath, publicOutput } = await import('../src/core/public-output.js');
    const real = path.join(root, 'physical'), alias = path.join(root, 'alias');
    fs.mkdirSync(path.join(real, 'studio'), { recursive: true });
    fs.symlinkSync(real, alias);
    vi.mocked(os.homedir).mockReturnValue(alias);
    const workspace = path.join(alias, 'studio');
    for (const dir of [real, alias]) {
      expect(publicOutput({ [dir + '/studio/runs']: dir + '/other' }, workspace)).toEqual({ './runs': '~/other' });
      expect(displayPath('file://' + dir + '/studio/a x' + dir + '/studio/a', workspace)).toBe('file://./a x' + dir + '/studio/a');
    }
  });

  it('fits test concurrency to a three-core runner', async () => {
    vi.spyOn(os, 'availableParallelism').mockReturnValue(3);
    const config = await import('../vitest.config.js');
    expect(config.default.test?.maxWorkers).toBe(3);
  });

  it.each(['http_headers', 'env_http_headers'])('preserves quoted provider subtable %s', async table => {
    const { extractActiveProviderBlock, codexProcessEnv } = await import('../src/core/codex-home.js');
    const { dockerProvider } = await import('../src/core/docker-provider.js');
    const home = path.join(root, '.codex'), env = 'DTB_TEST_HEADER';
    const value = 'Bearer synthetic-header';
    vi.stubEnv(env, value);
    const config = 'model_provider="team.dev"\n[model_providers."team.dev"]\nbase_url="https://provider.invalid/v1"\n' +
      '[model_providers."team.dev"."' + table + '"]\nAuthorization="' + (table.startsWith('env') ? env : value) + '"\n';
    write(path.join(home, 'config.toml'), config);
    expect(extractActiveProviderBlock(config).providerBlock).toContain('Authorization');
    if (table.startsWith('env')) expect(codexProcessEnv(home)[env]).toBe(value);
    expect(dockerProvider(home).headers.get('authorization')).toBe(value);
  });

  it.each(['[model_providers.local.env_http_headers]\nAuthorization="DTB_TEST_HEADER"',
    'env_http_headers = { Authorization = "DTB_TEST_HEADER" }'])('checks the referenced provider variable in %s', async entry => {
    const { accessFindings } = await import('../src/engine/preflight.js');
    const studio = new ScriptedCodex().studio(root);
    write(path.join(root, '.codex/config.toml'), 'model_provider="local"\n[model_providers.local]\n' + entry);
    const missing = () => accessFindings(studio, runInput).some(f => f.code === 'credentials_missing');
    vi.stubEnv('DTB_TEST_HEADER', undefined);
    expect(missing()).toBe(true);
    vi.stubEnv('DTB_TEST_HEADER', 'Bearer fixture-value');
    expect(missing()).toBe(false);
  });

  it('retries transient CLI discovery without replacing the executable', async () => {
    const { discoverCliModels } = await import('../src/core/models.js');
    const cli = path.join(root, 'codex');
    write(cli, '#!/bin/sh\nif ! test -f "$0.ready"; then touch "$0.ready"; exit 1; fi\n' +
      'echo \'{"models":[{"slug":"recovered","visibility":"list"}]}\'\n');
    fs.chmodSync(cli, 0o700);
    vi.stubEnv('PATH', root + path.delimiter + process.env.PATH);
    expect(discoverCliModels().records).toEqual([]);
    expect(discoverCliModels().records.map(m => m.id)).toEqual(['recovered']);
  });

  it.each(['timeout', 'invalid response'])('reaps only its own unready service on %s', async mode => {
    const { ensureStudio } = await import('../src/core/studio-service.js');
    const terminate = vi.fn(async () => {});
    const refused = { cause: { code: 'ECONNREFUSED' } };
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(refused).mockRejectedValue(mode === 'timeout' ? refused : Error()));
    vi.spyOn(await import('../src/core/releases.js'), 'controlInstallation').mockResolvedValue(root);
    write(path.join(root, 'dist/cli.js'), '');
    write(path.join(root, 'web/dist/index.html'), '');
    vi.spyOn(await import('../src/core/process.js'), 'launchDetached').mockReturnValue({
      pid: undefined, deadline: mode === 'timeout' ? 0 : performance.now() + 2000, terminate, alive: () => true,
    });
    await expect(ensureStudio({ root, port: 38921 }, true)).rejects.toMatchObject({ code: 'start_failed' });
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('does not distribute unscoped parameters across suite models', async () => {
    makeTrack(root);
    const plan = await planSuite(new ScriptedCodex().studio(root), {
      trackIds: [trackId], arms: runInput.arms, modelIds: ['gpt-6.3-astra', 'small-fixture'], modelParams: { serviceTier: 'fast' },
    });
    expect(plan.matrix.map(row => row.config.modelParams)).toEqual([undefined, undefined]);
  });

  it('rejects prototype set names and reserved workflow names', async () => {
    const { setId } = await import('../src/core/catalog-schema.js');
    for (const name of ['constructor', 'prototype']) expect.soft(setId.safeParse(name).success).toBe(false);
    expect(() => prepareWorkflowDraft({ ...workflowExample, id: 'custom' })).toThrow();
  });

  it('checks replacement manifest bytes before mutating a workflow package', async () => {
    const { packLimits } = await import('../src/core/packs.js');
    const store = new WorkflowStore(root);
    const { id, displayName, paradigm, color, prompts } = await store.createDraft(workflowExample);
    const file = path.join(root, 'workflows/custom', id, 'workflow.json');
    const original = fs.readFileSync(file);
    const bytes = packLimits.bytes;
    try {
      Object.assign(packLimits, { bytes: original.length + 1 });
      expect(() => store.update(id, { displayName, paradigm, color, prompts, description: 'a'.repeat(1000) })).toThrow();
      expect(fs.readFileSync(file)).toEqual(original);
    } finally { Object.assign(packLimits, { bytes }); }
  });

  it.each(['duplicate', 'extra'])('rejects a persisted %s arm', mode => {
    makeTrack(root);
    const studio = new ScriptedCodex().studio(root), state = studio.createRun(runInput);
    const id = state.config.arms[0];
    if (mode === 'duplicate') state.config.arms.push(id);
    else state.arms.other = { ...state.arms[id], armId: 'other' };
    studio.store.saveState(state);
    expect(studio.store.loadState(state.runId)).toBeNull();
  });
});

describe('launch consistency for effective model effort', () => {
  it.each(['low', 'high'] as const)('dispatches %s-only gate, agent and independent judge at their pinned levels', async effort => {
    const { result } = await import('./bench-fixture.js');
    makeTrack(root);
    const model = new ModelStore(root).create({ id: 'fixed-level', runner: 'codex-cli', displayName: 'Fixed',
      paramsSchema: { type: 'object', properties: { reasoningEffort: { type: 'string', enum: [effort], default: effort } } } });
    const profiles = new ProfileStore(root), preset = profiles.get('strict-po');
    const profile = profiles.create({ ...preset, id: 'fixed-owner', owner: { ...preset.owner, model: model.id, reasoningEffort: effort } });
    const fake = new ScriptedCodex(), original = fake.run;
    const seen: unknown[] = [];
    fake.run = async opts => {
      const fields = opts.outputSchemaPath && JSON.parse(fs.readFileSync(opts.outputSchemaPath, 'utf8')).properties;
      if (fields?.findings || fields?.answers || fields?.scores) {
        seen.push([opts.model, opts.reasoningEffort]);
        return result(JSON.stringify(fields.findings ? { status: 'PASS', findings: [] } : fields.answers ?
          { answers: [{ id: 'source', answer: 'A ready flag.', citations: ['ledger.mjs:1'] }] } :
          { scores: [{ id: 'source', passed: true, matchedFacts: ['A ready flag.'], missedFacts: [], forbiddenHits: [], rationale: 'Supported.' }] }));
      }
      return original(opts);
    };
    const studio = fake.studio(root);
    const run = studio.createRun({ ...runInput, skipGate: false, handoffQaEnabled: true, profileId: profile.id, model: model.id,
      judgeModel: 'gpt-6.3-astra', judgeReasoningEffort: 'xhigh' });
    const state = await studio.executeRun(run.runId);
    expect(state.status, state.error ?? '').toBe('completed');
    expect(seen).toEqual([[model.id, effort], [model.id, effort], ['gpt-6.3-astra', 'xhigh']]);
  });

  it('omits unadvertised CLI effort in both the home and the dispatched turn', async () => {
    makeTrack(root);
    const model = new ModelStore(root).create({ id: 'no-level', runner: 'codex-cli', displayName: 'No levels',
      paramsSchema: { type: 'object', properties: {} } });
    const fake = new ScriptedCodex(), original = fake.run;
    const calls: unknown[] = [];
    fake.run = async opts => {
      if (opts.model === model.id) calls.push([opts.reasoningEffort,
        fs.readFileSync(path.join(opts.codexHome, 'config.toml'), 'utf8').includes('model_reasoning_effort')]);
      return original(opts);
    };
    const studio = fake.studio(root);
    const run = studio.createRun({ ...runInput, model: model.id, judgeModel: 'gpt-6.3-astra', autoGrade: false });
    expect((await studio.executeRun(run.runId)).status).toBe('completed');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls).toEqual(calls.map(() => [undefined, false]));
  });
});

it('launch consistency refuses a mandatory Docker effort for a CLI with no levels', async () => {
  const { detectedModel } = await import('../src/core/models.js');
  const model = detectedModel({ slug: 'no-level', visibility: 'list' })!;
  const models = [model, ...new ModelStore(root).list().models];
  const profile = new ProfileStore(root).get('strict-po');
  expect(modelFindings(models, { model: model.id, judgeModel: 'gpt-6.3-astra', isolationMode: 'docker' }, profile))
    .toContainEqual(expect.objectContaining({ role: 'agent', code: 'harness_model' }));
});

it('launch consistency uses a standalone gate model default without a profile', async () => {
  const { checkCatalogTrack } = await import('../src/gate/exam-gate.js');
  const { codexHarness } = await import('../src/core/harness.js');
  const { result } = await import('./bench-fixture.js');
  const models = new ModelStore(root);
  const model = models.create({ id: 'gate-low', runner: 'codex-cli', displayName: 'Gate low',
    paramsSchema: { type: 'object', properties: { reasoningEffort: { type: 'string', enum: ['low'], default: 'low' } } } });
  const runner = vi.spyOn(codexHarness, 'runTurn').mockResolvedValue(result('{"status":"PASS","findings":[]}'));
  const gate = await checkCatalogTrack(models, makeTrack(root), trackId, { model: model.id });
  expect(gate.status).toBe('PASS');
  expect(runner).toHaveBeenCalledWith(expect.objectContaining({ model: model.id, reasoningEffort: 'low' }));
});

it('retains root dotted provider settings in isolated homes', async () => {
  const { createIsolatedCodexHome, providerEnvironment } = await import('../src/core/codex-home.js');
  const config = 'model_providers.local.base_url = "https://example.invalid"\nmodel_provider = "local"\nmodel_providers.local.http_headers.Authorization = "Bearer fixture-provider"';
  write(path.join(root, '.codex/config.toml'), config);
  const targetDir = path.join(root, 'private');
  createIsolatedCodexHome({ targetDir, model: 'test' });
  const saved = fs.readFileSync(path.join(targetDir, 'config.toml'), 'utf8');
  expect(saved).toContain('https://example.invalid');
  expect(providerEnvironment(saved).authenticated).toBe(true);
});

it('rejects an empty authorization scheme in native provider readiness', async () => {
  const { providerEnvironment } = await import('../src/core/codex-home.js');
  expect(providerEnvironment('http_headers = { Authorization = "Bearer   " }').authenticated).toBe(false);
});

it('excludes a tool visible only to the login shell from offline requirements', () => {
  const command = path.join(root, 'custom-only-tool');
  write(command, '#!/bin/sh\nexit 0');
  fs.chmodSync(command, 0o700);
  vi.stubEnv('PATH', root + path.delimiter + process.env.PATH);
  try { expect(hostFindings({ hostTools: ['custom-only-tool'] })).toEqual([{ code: 'host_tool', detail: 'custom-only-tool' }]); }
  finally { vi.unstubAllEnvs(); }
});

it('requires bubblewrap for native Linux verification', async () => {
  const { harnessSandboxes } = await import('../src/core/harness-registry.js');
  const cli = new HarnessStore(root).get('codex-cli');
  const exists = fs.existsSync;
  vi.spyOn(fs, 'existsSync').mockImplementation(file => file !== '/usr/bin/bwrap' && exists(file));
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect(harnessSandboxes(cli)).toEqual(['docker']);
  } finally { Object.defineProperty(process, 'platform', descriptor); }
});

it('excludes protected workflow mounts before a suite starts', async () => {
  const dir = makeTrack(root);
  const file = path.join(dir, 'exam.json');
  const exam = JSON.parse(fs.readFileSync(file, 'utf8'));
  exam.protectedPaths.push('.guides/**');
  write(file, JSON.stringify(exam));
  const { installFixtures } = await import('./fixture-workflows.js');
  installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  const arms = ['agent-default', 'fixture-alpha'];
  const plan = await planSuite(studio, { trackIds: [trackId], arms, dryRun: true, skipIncompatibleArms: true });
  expect(plan.matrix[0].arms).toEqual(['agent-default']);
  expect(plan.matrix[0].skipped[0].armId).toBe('fixture-alpha');
  expect(() => studio.createRun({ ...runInput, arms })).toThrow();
});

it.each(['prose', 'masked', 'unchanged', 'stale'])('protects the set editing round trip for %s', async mode => {
  const track = makeTrack(root);
  const id = 'custom-ledger';
  if (mode === 'masked') write(path.join(track, 'tickets/1.md'), 'Send Bearer sample with the request.');
  const editor = new SetEditor(root, path.dirname(track));
  await editor.clone(trackId, id);
  const file = path.join(root, 'tracks/custom', id, 'exam.json');
  const bytes = JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')));
  write(file, bytes);
  const draft = editor.read(id);
  if (mode === 'unchanged') {
    await editor.write(draft, id);
    expect.soft(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(editor.read(id).digest).toBe(draft.digest);
  } else if (mode === 'prose') {
    const text = 'Use Bearer authentication';
    draft.tasks[0].ticket = text;
    await editor.write({ ...draft, knowledge: text }, id);
    expect(editor.read(id)).toMatchObject({ knowledge: text, tasks: [{ ticket: text }] });
  } else if (mode === 'masked') {
    const { draftJson } = await import('../src/core/set-editor.js');
    const preview = JSON.parse(draftJson(draft));
    expect(preview.tasks[0].ticket).toContain('[REDACTED]');
    preview.tasks[0].ticket += ' More context.';
    await expect(editor.write(preview, id)).rejects.toThrow();
    expect(editor.read(id).tasks[0].ticket).toBe(draft.tasks[0].ticket);
  } else {
    await editor.write({ ...draft, title: 'Updated' }, id);
    const conflict = { status: 409, code: 'set_changed' };
    await expect.soft(editor.write(draft, id)).rejects.toMatchObject(conflict);
    expect(() => editor.remove(id, draft.digest)).toThrow(expect.objectContaining(conflict));
  }
});

it('keeps provider table dotted assignments in the isolated configuration', async () => {
  const { createIsolatedCodexHome, providerEnvironment } = await import('../src/core/codex-home.js');
  write(path.join(root, '.codex/config.toml'), [
    'model_provider = "local"', '[model_providers]', 'other.base_url = "https://other.invalid"',
    'local.base_url = "https://chosen.invalid"', '"local".experimental_bearer_token = "fixture-provider"',
    '[other]', 'local.base_url = "https://unrelated.invalid"',
  ].join('\n'));
  const targetDir = path.join(root, 'private');
  createIsolatedCodexHome({ targetDir, model: 'test' });
  const saved = fs.readFileSync(path.join(targetDir, 'config.toml'), 'utf8');
  expect(saved).toContain('https://chosen.invalid');
  expect(saved).not.toMatch(/other\.invalid|unrelated\.invalid/);
  expect(providerEnvironment(saved).authenticated).toBe(true);
});

it.each(['add', 'delete', 'rename'])('locks scripted task IDs against %s while keeping content editable', async action => {
  const editor = new SetEditor(root, path.dirname(makeTrack(root, 2)));
  const id = 'fixed-grader';
  await editor.clone(trackId, id);
  const draft = editor.read(id);
  draft.tasks[0].title = 'Revised title';
  await editor.write(draft, id);
  const saved = editor.read(id);
  expect(saved.tasks[0].title).toBe('Revised title');
  const tasks = [...saved.tasks];
  if (action !== 'add') tasks.pop();
  if (action !== 'delete') tasks.push({ ...saved.tasks[1], id: 'task-03' });
  await expect(editor.write({ ...saved, tasks }, id)).rejects.toThrow(/task IDs/i);
  expect(editor.read(id)).toEqual(saved);
});

it.each([
  ['[model_providers]\nteam = ', true],
  ['model_providers.team = ', true],
  ['["model_providers"]\n"team".', false],
  ["'model_providers'.'team'.", false],
  ['["model_providers"."team"]\n', false],
] as const)('isolates inline and quoted provider settings from %s', async (prefix, inline) => {
  const { createIsolatedCodexHome, providerEnvironment, redactSecrets } = await import('../src/core/codex-home.js');
  const { execFileSync } = await import('node:child_process');
  const secret = 'fixture' + path.basename(root);
  const fields = ['name = "Team, Inc."', 'base_url = "https://chosen.invalid"',
    'experimental_bearer_token = "' + secret + '"', 'env_key = "EXAMPLE_KEY_VAR"',
    'env_http_headers = { "X-Token" = "EXAMPLE_HEADER_VAR", User = "EXAMPLE_USER_VAR" }'];
  const key = prefix.split('\n').at(-1);
  const body = inline ? '{ ' + fields.join(', ') + ' }' : fields.join('\n' + key);
  write(path.join(root, '.codex/config.toml'), 'model_provider = "team"\n' + prefix + body + '\n[other]\nname = "Unrelated"');
  const targetDir = path.join(root, 'private');
  createIsolatedCodexHome({ targetDir, model: 'test' });
  const saved = fs.readFileSync(path.join(targetDir, 'config.toml'), 'utf8');
  const parsed = JSON.parse(execFileSync('python3', ['-IS', '-c',
    'import json,sys,tomllib;print(json.dumps(tomllib.loads(sys.stdin.read())))'], { input: saved, encoding: 'utf8' }));
  expect(parsed.model_providers?.team).toMatchObject({ name: 'Team, Inc.', base_url: 'https://chosen.invalid',
    env_http_headers: { User: 'EXAMPLE_USER_VAR' } });
  expect(saved).not.toContain('Unrelated');
  expect(providerEnvironment(saved).authenticated).toBe(true);
  expect(redactSecrets(secret)).not.toContain(secret);
  expect(redactSecrets('EXAMPLE_KEY_VAR EXAMPLE_HEADER_VAR')).toBe('EXAMPLE_KEY_VAR EXAMPLE_HEADER_VAR');
});

it('uses the offline Python path instead of an ambient shadow interpreter', () => {
  const shadow = path.join(root, 'python3');
  write(shadow, '#!/bin/sh\ntouch "$0.called"\necho 99 99\n');
  fs.chmodSync(shadow, 0o700);
  vi.stubEnv('DAYTWOBENCH_PYTHON', undefined);
  vi.stubEnv('PATH', root + path.delimiter + process.env.PATH);
  try {
    expect(hostFindings({ minPythonMinor: '99.99' })).toEqual([{ code: 'python_version', detail: '99.99' }]);
    expect(fs.existsSync(shadow + '.called')).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});

it('rejects a single-track digest in a suite request', async () => {
  const track = makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  await expect(planSuite(studio, { trackIds: [trackId], arms: runInput.arms,
    expectedTrackDigest: hashDir(track), dryRun: true })).rejects.toThrow(/expectedTrackDigest/);
});

it('blocks drifted track digests at the HTTP preflight boundary', async () => {
  const { createStudioServer } = await import('../src/server/index.js');
  const dir = makeTrack(root), studio = new ScriptedCodex().studio(root);
  const { server } = createStudioServer(root, { orchestrator: studio });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback port.');
    const body = JSON.stringify({ ...runInput, expectedTrackDigest: hashDir(dir) });
    const post = () => fetch('http://127.0.0.1:' + address.port + '/api/preflight', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    expect((await (await post()).json()).ready).toBe(true);
    write(path.join(dir, 'tickets/1.md'), 'Updated ticket');
    const stale = await post();
    expect(stale.status).toBe(409);
    expect((await stale.json()).ready).not.toBe(true);
  } finally { server.close(); }
});

it('skips only implicit judges when handoff is off', () => {
  const store = new ModelStore(root), profile = new ProfileStore(root).get('strict-po');
  const model = store.create({ id: 'high-agent', runner: 'codex-cli', displayName: 'High',
    paramsSchema: { type: 'object', properties: { reasoningEffort: { type: 'string', enum: ['high'], default: 'high' } } } });
  const config = { model: model.id, reasoningEffort: 'high' as const, handoffQaEnabled: false };
  const models = store.list().models;
  expect(modelFindings(models, config, profile)).toEqual([]);
  expect(modelFindings(models, { ...config, judgeModel: 'unknown-judge' }, profile)).toContainEqual(
    expect.objectContaining({ role: 'judge', code: 'model_missing' }));
});

it('blocks seed collisions with workflow mounts in preflight and suite planning', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'seed/.guides/alpha.md'), 'Seed guide');
  const { installFixtures } = await import('./fixture-workflows.js');
  installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  const arms = ['agent-default', 'fixture-alpha'];
  const review = await preflightRun(studio, { ...runInput, arms }, false);
  const plan = await planSuite(studio, { trackIds: [trackId], arms, dryRun: true, skipIncompatibleArms: true });
  expect.soft(review.findings).toContainEqual(expect.objectContaining({ code: 'workflow_unavailable', armId: 'fixture-alpha' }));
  expect.soft(plan.matrix[0].arms).toEqual(['agent-default']);
  expect(() => studio.createRun({ ...runInput, arms })).toThrow();
});

it.each(['track', 'mode', 'profile'])('invalidates a preflight after asynchronous %s drift', async kind => {
  const dir = makeTrack(root);
  const studio = new ScriptedCodex().studio(root);
  const file = path.join(dir, 'seed/ledger.mjs');
  const pending = preflightRun(studio, runInput, false, 5000);
  if (kind === 'mode') fs.chmodSync(file, 0o755);
  else if (kind === 'track') fs.appendFileSync(file, '\n');
  else {
    const profiles = new ProfileStore(root);
    const all = profiles.list();
    vi.spyOn(ProfileStore.prototype, 'list').mockReturnValue(all.map(p => ({ ...p, name: p.name + ' changed' })));
  }
  await expect(pending).rejects.toMatchObject({ status: 409, code: 'preflightTrackChanged' });
});

it('omits unsupported reasoning effort from both headings and fairness observations', async () => {
  makeTrack(root);
  const model = new ModelStore(root).create({ id: 'basic-cli', runner: 'codex-cli', displayName: 'Basic',
    paramsSchema: { type: 'object', properties: {} } });
  const studio = new ScriptedCodex().studio(root);
  const state = await studio.executeRun(studio.createRun({ ...runInput, model: model.id, judgeModel: 'gpt-6.3-astra' }).runId);
  const { readVerdict } = await import('../src/core/bundle.js');
  const { renderMarkdownReport, reportLocales } = await import('../src/grader/report.js');
  const { report } = readVerdict(root, state.runId);
  expect.soft(JSON.stringify(report.audit)).not.toContain('effort=persistent');
  for (const lang of reportLocales) expect(renderMarkdownReport(report, lang).split('\n')[2]).not.toContain('persistent');
});

it('preserves two saved epoch boundaries during a simultaneous rename', async () => {
  const dir = makeTrack(root, 2), exam = path.join(dir, 'exam.json');
  const raw = JSON.parse(fs.readFileSync(exam, 'utf8'));
  for (const epoch of raw.epochs) epoch.title = 'Phase';
  write(exam, JSON.stringify(raw));
  const editor = new SetEditor(root, path.dirname(dir));
  await editor.clone(trackId, 'renamed-copy');
  const draft = editor.read('renamed-copy');
  const saved = await editor.write({ ...draft, tasks: draft.tasks.map(t => ({ ...t, epoch: 'Revised' })) }, 'renamed-copy');
  expect(saved.epochs).toEqual(raw.epochs.map((e: object) => ({ ...e, title: 'Revised' })));
});

it('recovers a complete interrupted set replacement without overwriting the current set', async () => {
  const { catalogTracks, customRoot } = await import('../src/core/catalog.js');
  const mounted = path.dirname(makeTrack(root)), editor = new SetEditor(root, mounted);
  const id = 'lost-copy';
  await editor.clone(trackId, id);
  const dir = path.join(customRoot(root), id);
  const backup = path.join(customRoot(root), '.d2b-previous-abcdefab-1234-4321-8def-0123456789ab');
  fs.renameSync(dir, backup);
  expect(catalogTracks(root, mounted).some(s => s.trackId === id)).toBe(true);
  expect(fs.existsSync(backup)).toBe(false);
  fs.cpSync(dir, backup, { recursive: true });
  const before = editor.read(id);
  await editor.write({ ...before, title: 'Current' }, id);
  catalogTracks(root, mounted);
  expect(editor.read(id).title).toBe('Current');
  expect(fs.existsSync(backup)).toBe(false);
  fs.cpSync(dir, backup, { recursive: true });
  fs.renameSync(dir, path.join(root, 'held'));
  fs.unlinkSync(path.join(backup, 'seed/ledger.mjs'));
  fs.rmSync(path.join(backup, 'seed'), { recursive: true });
  expect(catalogTracks(root, mounted).some(s => s.trackId === id)).toBe(false);
  expect(fs.existsSync(dir)).toBe(false);
});

it('retires replaced backups before deleting an installed set', async () => {
  const { catalogTracks, customRoot } = await import('../src/core/catalog.js');
  const mounted = path.dirname(makeTrack(root)), editor = new SetEditor(root, mounted);
  const id = 'new-set';
  await editor.clone(trackId, id);
  const dir = path.join(customRoot(root), id);
  const backup = path.join(customRoot(root), '.d2b-previous-abcdefab-1234-4321-8def-0123456789ab');
  fs.cpSync(dir, backup, { recursive: true });
  editor.remove(id);
  expect(catalogTracks(root, mounted).some(s => s.trackId === id)).toBe(false);
  expect(fs.existsSync(backup)).toBe(false);
});

it('rejects case variants of mounted files in the seed', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'seed/.guides/Alpha.md'), 'Seed guide');
  const { installFixtures } = await import('./fixture-workflows.js');
  installFixtures(root, ['fixture-alpha']);
  const studio = new ScriptedCodex().studio(root);
  const review = await preflightRun(studio, { ...runInput, arms: ['fixture-alpha'] }, false);
  expect(review.findings).toContainEqual(expect.objectContaining({ code: 'workflow_unavailable', armId: 'fixture-alpha' }));
  expect(() => studio.createRun({ ...runInput, arms: ['fixture-alpha'] })).toThrow();
});

it('warns when owner knowledge contains only whitespace', async () => {
  const dir = makeTrack(root);
  write(path.join(dir, 'owner-brief.md'), '  \n\t\n');
  const studio = new ScriptedCodex().studio(root);
  const review = await preflightRun(studio, { ...runInput, oracleEnabled: true }, false);
  expect(review.warnings.map(w => w.code)).toContain('knowledge_missing');
});

it('uses the judge model default reasoningEffort when medium is omitted from its enum', () => {
  const highOnly = new ModelStore(root).create({
    id: 'high-only-judge', displayName: 'High Only Judge', runner: 'codex-cli',
    paramsSchema: {
      type: 'object', additionalProperties: false,
      properties: { reasoningEffort: { type: 'string', enum: ['high', 'xhigh'], default: 'high' } },
    },
  });
  const models = [highOnly, ...new ModelStore(root).list().models.filter(m => m.id !== highOnly.id)];
  const profile = new ProfileStore(root).get('strict-po');
  expect(modelFindings(models, { model: 'gpt-6.3-astra', handoffQaEnabled: true, judgeModel: highOnly.id }, profile)).toEqual([]);
  expect(modelFindings(models, { model: 'gpt-6.3-astra', handoffQaEnabled: true, judgeModel: highOnly.id, judgeReasoningEffort: 'low' }, profile))
    .toContainEqual(expect.objectContaining({ role: 'judge', code: 'effort' }));
});

it('validates explicit judgeReasoningEffort even when handoffQaEnabled is false and judgeModel is omitted', () => {
  const lowOnly = new ModelStore(root).create({
    id: 'low-only-agent', displayName: 'Low Only', runner: 'codex-cli',
    paramsSchema: {
      type: 'object', additionalProperties: false,
      properties: { reasoningEffort: { type: 'string', enum: ['low'], default: 'low' } },
    },
  });
  const unlevelled = new ModelStore(root).create({
    id: 'unlevelled-codex', displayName: 'Unlevelled', runner: 'codex-cli',
    paramsSchema: { type: 'object', properties: {} },
  });
  const models = [lowOnly, unlevelled, ...new ModelStore(root).list().models.filter(m => m.id !== lowOnly.id && m.id !== unlevelled.id)];
  const profile = new ProfileStore(root).get('strict-po');
  expect(modelFindings(models, { model: lowOnly.id, reasoningEffort: 'low', handoffQaEnabled: false, judgeReasoningEffort: 'persistent' }, profile))
    .toContainEqual(expect.objectContaining({ role: 'judge', code: 'effort' }));
  expect(modelFindings(models, { model: unlevelled.id, handoffQaEnabled: false, judgeReasoningEffort: 'high' }, profile))
    .toContainEqual(expect.objectContaining({ role: 'judge', code: 'effort' }));
  // Valid explicit judgeReasoningEffort with handoffQaEnabled: false remains allowed.
  expect(modelFindings(models, { model: lowOnly.id, reasoningEffort: 'low', handoffQaEnabled: false, judgeReasoningEffort: 'low' }, profile)).toEqual([]);
});
