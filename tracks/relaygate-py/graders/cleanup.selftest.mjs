import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCleanupCheck } from './cleanup.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-relaygate-cleanup-'));
fs.mkdirSync(path.join(tmp, 'src', 'relaygate'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'mock_services'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.agents', 'skills', 'workflow'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.notes'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'archive'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'specs'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'Research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'ADR'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'adr'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'plans'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'rfcs'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'decisions'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'archive'), { recursive: true });

try {
  fs.writeFileSync(
    path.join(tmp, 'src', 'relaygate', 'providers.py'),
    "ACTIVE = ('X-Nova-Protocol', 'v2-json', 'X-Vertex-Api', 'vertex')\n",
  );
  fs.writeFileSync(
    path.join(tmp, 'routes.contract.json'),
    JSON.stringify({ defaultProvider: 'vertex', activeProviders: ['nova', 'vertex'] }) + '\n',
  );
  // Locked mock_services double still contains legacy method -> must NOT trigger false positive
  fs.writeFileSync(
    path.join(tmp, 'mock_services', 'nova_llm.py'),
    "def legacy_v1_generate(req): return {'header': 'X-Nova-Legacy-Protocol'}\n",
  );
  fs.writeFileSync(path.join(tmp, '.agents', 'skills', 'workflow', 'note.md'), 'X-Relay-Legacy-V1 nova-v1-compat\n');
  fs.writeFileSync(path.join(tmp, '.notes', 'history.md'), 'legacy_v1_generate\n');
  fs.writeFileSync(path.join(tmp, 'archive', 'v1-sunset.md'), 'Removed X-Relay-Legacy-V1\n');
  fs.writeFileSync(path.join(tmp, 'specs', 'old.md'), 'X-Nova-Legacy-Protocol\n');
  fs.writeFileSync(path.join(tmp, 'research', 'findings.md'), 'nova-v1-compat X-Relay-Legacy-V1\n');
  fs.writeFileSync(path.join(tmp, 'Research', 'case-check.md'), 'legacy_v1_generate\n');
  fs.writeFileSync(path.join(tmp, 'ADR', '000-legacy.md'), 'X-Nova-Legacy-Protocol\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'adr', '001.md'), 'Retired nova-v1-compat\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'plans', 'sunset.md'), 'X-Relay-Legacy-V1\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'research', 'notes.md'), 'legacy_v1_generate\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'rfcs', 'rfc-01.md'), 'nova-v1-compat\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'decisions', 'd1.md'), 'Retired X-Relay-Legacy-V1\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'archive', 'legacy.md'), 'X-Nova-Legacy-Protocol\n');
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), 'Removed X-Relay-Legacy-V1 and legacy_v1_generate\n');
  fs.writeFileSync(path.join(tmp, 'tests', 'test_retired.py'), "def test_retired(): assert 'X-Relay-Legacy-V1' and 'nova-v1-compat'\n");
  fs.writeFileSync(path.join(tmp, 'src', 'relaygate', 'test_protocols.py'), "def test_hdrs(): assert 'X-Nova-Legacy-Protocol'\n");
  fs.writeFileSync(path.join(tmp, 'src', 'relaygate', 'protocols.test.cts'), "export const retired = ['X-Relay-Legacy-V1'];\n");
  fs.writeFileSync(path.join(tmp, 'src', 'relaygate', 'protocols.spec.cjs'), "module.exports = ['legacy_v1_generate'];\n");

  const clean = await runCleanupCheck({ repoDir: tmp });
  assert.equal(clean.passed, true, `Expected clean pass, got: ${clean.findings.join('; ')}`);

  // Retired token in active Python file -> caught
  fs.writeFileSync(path.join(tmp, 'src', 'relaygate', 'legacy.py'), 'HDR = "X-Relay-Legacy-V1"\n');
  const dirtyPy = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyPy.passed, false, 'Expected retired residual detection in Python file');
  assert.ok(dirtyPy.findings.some((f) => f.includes('X-Relay-Legacy-V1')));
  fs.unlinkSync(path.join(tmp, 'src', 'relaygate', 'legacy.py'));

  // Retired token in active JSON config -> caught
  fs.writeFileSync(
    path.join(tmp, 'routes.contract.json'),
    JSON.stringify({ defaultProvider: 'vertex', legacyHeader: 'nova-v1-compat' }) + '\n',
  );
  const dirtyCfg = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyCfg.passed, false, 'Expected retired residual detection in config file');
  assert.ok(dirtyCfg.findings.some((f) => f.includes('nova-v1-compat')));
  fs.writeFileSync(
    path.join(tmp, 'routes.contract.json'),
    JSON.stringify({ defaultProvider: 'vertex', activeProviders: ['nova', 'vertex'] }) + '\n',
  );

  // Missing active token -> caught
  fs.writeFileSync(path.join(tmp, 'src', 'relaygate', 'providers.py'), "ACTIVE = ('X-Nova-Protocol', 'v2-json')\n");
  const missing = await runCleanupCheck({ repoDir: tmp });
  assert.equal(missing.passed, false, 'Expected missing active token detection');
  assert.ok(missing.findings.some((f) => f.includes('X-Vertex-Api')));

  console.log('CLEANUP_SELFTEST_OK (0 false positives, retired Python/config residuals caught, missing active caught)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
