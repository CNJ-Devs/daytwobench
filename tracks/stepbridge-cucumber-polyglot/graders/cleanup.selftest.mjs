import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCleanupCheck } from './cleanup.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-stepbridge-cleanup-'));
fs.mkdirSync(path.join(tmp, 'packages', 'stepbridge-ts', 'src'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'services', 'py-worker'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'ops'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'tests', 'ts'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.meta', 'notes'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.tool', 'specs'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'archive'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'Research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'ADR'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'adr'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'decisions'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'plans'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'rfcs'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'archive'), { recursive: true });

try {
  fs.writeFileSync(
    path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'connectors.ts'),
    "export const ACTIVE = ['Connector-Jira', 'X-Jira-Schema', 'Connector-Allure', 'X-Allure-Format'];\n",
  );
  // Retired tokens in ignored/neutral directories, dotfiles, case-variant dirs, changelogs, and tests -> 0 false positives
  fs.writeFileSync(path.join(tmp, '.meta', 'notes', 'note.md'), 'Connector-LegacyXml X-LegacyXml-Mode\n');
  fs.writeFileSync(path.join(tmp, '.tool', 'specs', 'old.md'), 'X-Zephyr-Feed\n');
  fs.writeFileSync(path.join(tmp, 'archive', 't18.md'), 'Removed Connector-Zephyr\n');
  fs.writeFileSync(path.join(tmp, 'research', 'notes.md'), 'Historical Connector-LegacyXml\n');
  fs.writeFileSync(path.join(tmp, 'Research', 'upper.md'), 'Case-insensitive Connector-Zephyr\n');
  fs.writeFileSync(path.join(tmp, 'ADR', '001.md'), 'Case-insensitive ADR Connector-LegacyXml\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'adr', '001.md'), 'Retired Connector-LegacyXml\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'decisions', 'd1.md'), 'Retired Connector-Zephyr\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'plans', 'migration.md'), 'Plan to remove X-Zephyr-Feed\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'research', 'connectors.md'), 'Compared Connector-LegacyXml\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'rfcs', 'rfc-01.md'), 'Deprecate X-LegacyXml-Mode\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'archive', 'legacy.md'), 'Connector-LegacyXml Connector-Zephyr\n');
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), 'Removed Connector-LegacyXml and Connector-Zephyr\n');
  fs.writeFileSync(
    path.join(tmp, 'tests', 'ts', 'connectors.test.ts'),
    "test('retired connectors return 404', () => { const urls = ['/v1/connectors/Connector-LegacyXml/export', '/v1/connectors/Connector-Zephyr/export']; });\n",
  );
  fs.writeFileSync(
    path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'connectors.test.ts'),
    "test('retired headers gone', () => { const hdrs = ['X-LegacyXml-Mode', 'X-Zephyr-Feed']; });\n",
  );
  fs.writeFileSync(
    path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'legacy.spec.cts'),
    "export const T = 'Connector-LegacyXml';\n",
  );
  fs.writeFileSync(
    path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'legacy.test.cjs'),
    "module.exports = 'X-Zephyr-Feed';\n",
  );

  const clean = await runCleanupCheck({ repoDir: tmp });
  assert.equal(clean.passed, true, `Expected clean pass, got: ${clean.findings.join('; ')}`);

  // Retired token in active TypeScript file -> caught
  fs.writeFileSync(path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'old.ts'), 'export const H = "X-LegacyXml-Mode";\n');
  const dirtyTs = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyTs.passed, false, 'Expected retired TS residual detection');
  assert.ok(dirtyTs.findings.some((f) => f.includes('X-LegacyXml-Mode')));
  fs.unlinkSync(path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'old.ts'));

  // Retired token in active .cjs file (case-insensitive header check) -> caught
  fs.writeFileSync(path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'old.cjs'), 'module.exports = "x-zephyr-feed";\n');
  const dirtyCjs = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyCjs.passed, false, 'Expected retired CJS residual detection');
  assert.ok(dirtyCjs.findings.some((f) => f.includes('X-Zephyr-Feed')));
  fs.unlinkSync(path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'old.cjs'));

  // Retired token in active Python file -> caught
  fs.writeFileSync(path.join(tmp, 'services', 'py-worker', 'old.py'), 'CONN = "Connector-Zephyr"\n');
  const dirtyPy = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyPy.passed, false, 'Expected retired Python residual detection');
  assert.ok(dirtyPy.findings.some((f) => f.includes('Connector-Zephyr')));
  fs.unlinkSync(path.join(tmp, 'services', 'py-worker', 'old.py'));

  // Retired token in Caddyfile -> caught
  fs.writeFileSync(path.join(tmp, 'ops', 'Caddyfile'), ':9320 {\n  header X-Zephyr-Feed old\n}\n');
  const dirtyOps = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyOps.passed, false, 'Expected retired Caddyfile residual detection');
  assert.ok(dirtyOps.findings.some((f) => f.includes('X-Zephyr-Feed')));
  fs.unlinkSync(path.join(tmp, 'ops', 'Caddyfile'));

  // Missing active token -> caught
  fs.writeFileSync(path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'connectors.ts'), "export const ACTIVE = ['Connector-Jira', 'X-Jira-Schema'];\n");
  const missing = await runCleanupCheck({ repoDir: tmp });
  assert.equal(missing.passed, false, 'Expected missing active token detection');
  assert.ok(missing.findings.some((f) => f.includes('Connector-Allure')));

  console.log('CLEANUP_SELFTEST_OK (0 false positives, TS/CJS/Py/Caddyfile residuals caught, missing active caught)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
