import { DEFAULT_ARM_ID } from '../src/core/launch-contract.js';
// A fully disposable run exercises the real host lifecycle without using a provider.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strict as assert } from 'node:assert';
import { auditForge } from '../src/forge/audit.js';
import { git } from '../src/core/git.js';
import { loadExamManifest, runExamGate } from '../src/gate/exam-gate.js';
import { exportBundle, verifyBundle } from '../src/core/bundle.js';
import { installCatalogFixture } from '../tests/fixture-catalog.js';
import { installFixtures } from '../tests/fixture-workflows.js';
import { makeTrack, runInput, ScriptedCodex } from '../tests/bench-fixture.js';

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-smoke-'));
const restore = installCatalogFixture();
try {
  process.env.HOME = root;
  for (const key of Object.keys(process.env)) if (/^(?:DAYTWOBENCH_|CODEX_|ANTHROPIC_|OPENAI_)/.test(key)) delete process.env[key];
  const dir = makeTrack(root, 2);
  const manifest = loadExamManifest(dir);
  const gate = await runExamGate(dir, { skipLlmGate: true });
  assert.equal(gate.status, 'PASS');
  installFixtures(root);
  const fake = new ScriptedCodex('native');
  const studio = fake.studio(root, path.dirname(dir));
  const input = { ...runInput, arms: [DEFAULT_ARM_ID, 'fixture-alpha', 'fixture-cli'], concurrency: 3 };
  await studio.checkLaunchTools(input);
  const state = await studio.executeRun(studio.createRun(input).runId);
  assert.equal(state.status, 'completed', state.error ?? 'Run did not complete');
  assert.equal(state.hasVerdict, true);
  const arms = Object.values(state.arms).map(arm => {
    const forge = auditForge(path.dirname(arm.repoDir), arm, manifest);
    assert.ok(forge.valid && forge.refs.rate === 1 && forge.evidence.rate === 1 && forge.autoClosed.rate === 1);
    assert.equal(git(arm.repoDir, ['branch', '--format=%(refname:short)']), 'main');
    assert.equal(arm.tasks.length, 2);
    assert.ok(arm.tasks.every((t, i) => t.postCommit && t.prNumber === i + 1));
    return { id: arm.armId, merged: forge.mergedPrs };
  });
  const bundle = path.join(root, 'evidence.tar.gz');
  exportBundle(root, state.runId, bundle);
  const check = await verifyBundle(bundle);
  assert.equal(check.status, 'VERIFIED');
  const regrade = await verifyBundle(bundle, { regrade: true, tracksDir: path.dirname(dir), sandbox: 'seatbelt' });
  assert.equal(regrade.status, 'VERIFIED');
  assert.equal(regrade.mode, 'regrade');
  for (const source of [gate, state, check, regrade]) {
    assert.equal(source.trackId, manifest.trackId);
    assert.equal(source.trackVersion, manifest.trackVersion);
    assert.equal(source.trackDigest, gate.manifestSha256);
  }
  assert.ok(!fs.existsSync(path.join(root, '.codex/sessions')));
  console.log(JSON.stringify({ status: 'PASS', gate: gate.status, arms, decisions: fake.answers.length,
    trackId: check.trackId, trackVersion: check.trackVersion, trackDigest: check.trackDigest,
    verification: check.status, regrade: regrade.status, providerRequests: 0 }, null, 2));
} finally {
  restore();
  fs.rmSync(root, { recursive: true, force: true });
}
