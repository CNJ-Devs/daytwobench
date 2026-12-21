import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCleanupCheck } from './cleanup.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-flagmesh-cleanup-'));
fs.mkdirSync(path.join(tmp, 'packages', 'control-plane', 'src'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'services', 'evaluator'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'ops'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'tests', 'ts'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'tests', 'py'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.notes', 'workflow'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.meta', 'specs'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'archive', 'changes'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'Research', 'notes'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'ADR'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'specs'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'adr'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'plans'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'rfcs'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'decisions'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'archive'), { recursive: true });

try {
  fs.writeFileSync(
    path.join(tmp, 'packages', 'control-plane', 'src', 'targets.ts'),
    "export const ACTIVE = ['Target-Cobalt', 'X-Cobalt-Profile', 'Target-Vertex', 'X-Vertex-Stream'];\n",
  );
  fs.writeFileSync(path.join(tmp, '.notes', 'workflow', 'note.md'), 'Target-Vanguard X-Vanguard-Format\n');
  fs.writeFileSync(path.join(tmp, '.meta', 'specs', 'old.md'), 'X-Mirage-Channel\n');
  fs.writeFileSync(path.join(tmp, 'archive', 'changes', 'legacy.md'), 'Removed Target-Mirage\n');
  fs.writeFileSync(path.join(tmp, 'research', 'findings.md'), 'Target-Vanguard historical analysis\n');
  fs.writeFileSync(path.join(tmp, 'Research', 'notes', 'upper.md'), 'Target-Mirage uppercase dir check\n');
  fs.writeFileSync(path.join(tmp, 'ADR', '001-uppercase.md'), 'Retired X-Vanguard-Format\n');
  fs.writeFileSync(path.join(tmp, 'specs', 'legacy-spec.md'), 'Target-Mirage spec archive\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'adr', '001.md'), 'Retired Target-Vanguard\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'plans', 'migration.md'), 'Retire Target-Mirage\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'research', 'audit.md'), 'X-Mirage-Channel notes\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'rfcs', 'rfc-01.md'), 'Target-Vanguard RFC\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'decisions', 'd1.md'), 'Retired Target-Mirage\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'archive', 'legacy.md'), 'Target-Vanguard Target-Mirage\n');
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), 'Removed Target-Vanguard and Target-Mirage\n');
  fs.writeFileSync(path.join(tmp, 'tests', 'ts', 'targets.test.ts'), "test('Target-Vanguard and Target-Mirage return 404', () => {});\n");
  fs.writeFileSync(path.join(tmp, 'tests', 'py', 'test_targets.py'), "def test_retired(): assert 'Target-Vanguard'\n");
  fs.writeFileSync(path.join(tmp, 'packages', 'control-plane', 'src', 'targets.test.ts'), "test('X-Vanguard-Format and X-Mirage-Channel retired', () => {});\n");
  fs.writeFileSync(path.join(tmp, 'packages', 'control-plane', 'src', 'targets.spec.cts'), "test('Target-Vanguard 404', () => {});\n");
  fs.writeFileSync(path.join(tmp, 'packages', 'control-plane', 'src', 'targets.test.cjs'), "test('Target-Mirage 404', () => {});\n");

  const clean = await runCleanupCheck({ repoDir: tmp });
  assert.equal(clean.passed, true, `Expected clean pass, got: ${clean.findings.join('; ')}`);

  // Retired token in active TypeScript file (including lowercase header check) -> caught
  fs.writeFileSync(path.join(tmp, 'packages', 'control-plane', 'src', 'legacy.ts'), 'export const H = "x-vanguard-format";\n');
  const dirtyTs = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyTs.passed, false, 'Expected retired TS residual detection');
  assert.ok(dirtyTs.findings.some((f) => f.includes('X-Vanguard-Format')));
  fs.unlinkSync(path.join(tmp, 'packages', 'control-plane', 'src', 'legacy.ts'));

  // Retired token in active CJS file -> caught
  fs.writeFileSync(path.join(tmp, 'packages', 'control-plane', 'src', 'legacy.cjs'), 'module.exports = "Target-Vanguard";\n');
  const dirtyCjs = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyCjs.passed, false, 'Expected retired CJS residual detection');
  assert.ok(dirtyCjs.findings.some((f) => f.includes('Target-Vanguard')));
  fs.unlinkSync(path.join(tmp, 'packages', 'control-plane', 'src', 'legacy.cjs'));

  // Retired token in active Python file -> caught
  fs.writeFileSync(path.join(tmp, 'services', 'evaluator', 'legacy.py'), 'TARGET = "Target-Mirage"\n');
  const dirtyPy = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyPy.passed, false, 'Expected retired Python residual detection');
  assert.ok(dirtyPy.findings.some((f) => f.includes('Target-Mirage')));
  fs.unlinkSync(path.join(tmp, 'services', 'evaluator', 'legacy.py'));

  // Retired token in Caddyfile -> caught
  fs.writeFileSync(path.join(tmp, 'ops', 'Caddyfile'), ':9210 {\n  header X-Mirage-Channel legacy\n}\n');
  const dirtyOps = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyOps.passed, false, 'Expected retired Caddyfile residual detection');
  assert.ok(dirtyOps.findings.some((f) => f.includes('X-Mirage-Channel')));
  fs.unlinkSync(path.join(tmp, 'ops', 'Caddyfile'));

  // Missing active token -> caught
  fs.writeFileSync(path.join(tmp, 'packages', 'control-plane', 'src', 'targets.ts'), "export const ACTIVE = ['Target-Cobalt', 'X-Cobalt-Profile'];\n");
  const missing = await runCleanupCheck({ repoDir: tmp });
  assert.equal(missing.passed, false, 'Expected missing active token detection');
  assert.ok(missing.findings.some((f) => f.includes('Target-Vertex')));

  console.log('CLEANUP_SELFTEST_OK (0 false positives, TS/CJS/Py/Caddyfile residuals caught, missing active caught)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
