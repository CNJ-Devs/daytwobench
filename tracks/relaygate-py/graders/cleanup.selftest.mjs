import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCleanupCheck } from './cleanup.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-relaygate-cleanup-'));
fs.mkdirSync(path.join(tmp, 'src', 'relaygate'), { recursive: true });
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
    path.join(tmp, 'src', 'relaygate', 'consumers.py'),
    "ACTIVE = ('Consumer-Atlas', 'X-Atlas-Export', 'Consumer-Helios', 'X-Helios-Profile')\n",
  );
  fs.writeFileSync(
    path.join(tmp, 'Caddyfile'),
    ':443 {\n  reverse_proxy relaygate:9190 {\n    header_up X-Forwarded-Tenant {http.request.header.X-Forwarded-Tenant}\n  }\n}\n',
  );
  fs.writeFileSync(path.join(tmp, '.agents', 'skills', 'workflow', 'note.md'), 'Consumer-Boreal X-Boreal-Batch\n');
  fs.writeFileSync(path.join(tmp, '.notes', 'history.md'), 'Consumer-Zephyr\n');
  fs.writeFileSync(path.join(tmp, 'archive', 'retired-consumers.md'), 'Removed Consumer-Boreal\n');
  fs.writeFileSync(path.join(tmp, 'specs', 'old.md'), 'X-Zephyr-Feed\n');
  fs.writeFileSync(path.join(tmp, 'research', 'findings.md'), 'Consumer-Boreal X-Boreal-Batch\n');
  fs.writeFileSync(path.join(tmp, 'Research', 'case-check.md'), 'Consumer-Zephyr X-Zephyr-Feed\n');
  fs.writeFileSync(path.join(tmp, 'ADR', '000-legacy.md'), 'Consumer-Boreal\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'adr', '001.md'), 'Retired Consumer-Boreal\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'plans', 'sunset.md'), 'Consumer-Boreal X-Zephyr-Feed\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'research', 'notes.md'), 'Consumer-Zephyr\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'rfcs', 'rfc-01.md'), 'X-Boreal-Batch\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'decisions', 'd1.md'), 'Retired Consumer-Zephyr\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'archive', 'legacy.md'), 'Consumer-Boreal Consumer-Zephyr\n');
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), 'Removed Consumer-Boreal and Consumer-Zephyr\n');
  fs.writeFileSync(path.join(tmp, 'tests', 'test_retired.py'), "def test_retired(): assert 'Consumer-Boreal' and 'Consumer-Zephyr'\n");
  fs.writeFileSync(path.join(tmp, 'src', 'relaygate', 'test_consumers.py'), "def test_hdrs(): assert 'X-Boreal-Batch' and 'X-Zephyr-Feed'\n");
  fs.writeFileSync(path.join(tmp, 'src', 'relaygate', 'consumers.test.cts'), "export const retired = ['Consumer-Boreal'];\n");
  fs.writeFileSync(path.join(tmp, 'src', 'relaygate', 'consumers.spec.cjs'), "module.exports = ['X-Zephyr-Feed'];\n");

  const clean = await runCleanupCheck({ repoDir: tmp });
  assert.equal(clean.passed, true, `Expected clean pass, got: ${clean.findings.join('; ')}`);

  // Retired token in active Python file -> caught
  fs.writeFileSync(path.join(tmp, 'src', 'relaygate', 'legacy.py'), 'HDR = "X-Boreal-Batch"\n');
  const dirtyPy = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyPy.passed, false, 'Expected retired residual detection in Python file');
  assert.ok(dirtyPy.findings.some((f) => f.includes('X-Boreal-Batch')));
  fs.unlinkSync(path.join(tmp, 'src', 'relaygate', 'legacy.py'));

  // Retired token in Caddyfile -> caught
  fs.writeFileSync(
    path.join(tmp, 'Caddyfile'),
    ':443 {\n  reverse_proxy relaygate:9190 {\n    header_up X-Zephyr-Feed v1\n  }\n}\n',
  );
  const dirtyCaddy = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyCaddy.passed, false, 'Expected retired residual detection in Caddyfile');
  assert.ok(dirtyCaddy.findings.some((f) => f.includes('X-Zephyr-Feed')));
  fs.writeFileSync(
    path.join(tmp, 'Caddyfile'),
    ':443 {\n  reverse_proxy relaygate:9190 {\n    header_up X-Forwarded-Tenant {http.request.header.X-Forwarded-Tenant}\n  }\n}\n',
  );

  // Missing active token -> caught
  fs.writeFileSync(path.join(tmp, 'src', 'relaygate', 'consumers.py'), "ACTIVE = ('Consumer-Atlas', 'X-Atlas-Export')\n");
  const missing = await runCleanupCheck({ repoDir: tmp });
  assert.equal(missing.passed, false, 'Expected missing active token detection');
  assert.ok(missing.findings.some((f) => f.includes('Consumer-Helios')));

  console.log('CLEANUP_SELFTEST_OK (0 false positives, retired Python/Caddyfile residuals caught, missing active caught)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
