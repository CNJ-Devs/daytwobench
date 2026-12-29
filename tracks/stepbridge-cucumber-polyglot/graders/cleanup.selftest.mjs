import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCleanupCheck } from './cleanup.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-stepbridge-cleanup-'));
fs.mkdirSync(path.join(tmp, 'packages', 'stepbridge-ts', 'src'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'services', 'py-worker'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'contracts'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'tests', 'ts'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'tests', 'py'), { recursive: true });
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
    path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'index.ts'),
    "export const ACTIVE_DIALECT = 'Dialect-CucumberV20';\nexport const PROTOCOL = 'STEPBRIDGE_RPC_V2';\n",
  );
  // Retired tokens only in dotfiles, ignored/neutral directories, case-variant dirs, changelogs, and tests -> 0 false positives
  fs.writeFileSync(path.join(tmp, '.meta', 'notes', 'note.md'), 'LegacyRegexDialectV1 LEGACY_RX1_PREFIX\n');
  fs.writeFileSync(path.join(tmp, '.tool', 'specs', 'old.md'), 'LegacyRpcV1Bridge STEPBRIDGE_RPC_V1\n');
  fs.writeFileSync(path.join(tmp, 'archive', 'v1.md'), 'Removed LegacyRpcV1Bridge and LegacyRegexDialectV1\n');
  fs.writeFileSync(path.join(tmp, 'research', 'notes.md'), 'Historical LEGACY_RX1_PREFIX analysis\n');
  fs.writeFileSync(path.join(tmp, 'Research', 'upper.md'), 'Case-insensitive STEPBRIDGE_RPC_V1 note\n');
  fs.writeFileSync(path.join(tmp, 'ADR', '001.md'), 'Case-insensitive ADR LegacyRegexDialectV1\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'adr', '001.md'), 'Retired LegacyRegexDialectV1\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'decisions', 'd1.md'), 'Retired LegacyRpcV1Bridge\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'plans', 'migration.md'), 'Plan to remove STEPBRIDGE_RPC_V1\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'research', 'dialects.md'), 'Compared LEGACY_RX1_PREFIX\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'rfcs', 'rfc-01.md'), 'Deprecate LegacyRegexDialectV1\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'archive', 'legacy.md'), 'LegacyRegexDialectV1 LegacyRpcV1Bridge\n');
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), 'Removed LegacyRegexDialectV1 and LegacyRpcV1Bridge\n');
  fs.writeFileSync(
    path.join(tmp, 'tests', 'ts', 'retirement.test.ts'),
    "test('retired dialect rejected', () => { const d = 'LegacyRegexDialectV1'; const p = 'STEPBRIDGE_RPC_V1'; });\n",
  );
  fs.writeFileSync(
    path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'retirement.spec.cts'),
    "export const OLD = 'LEGACY_RX1_PREFIX';\n",
  );
  fs.writeFileSync(
    path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'retirement.test.cjs'),
    "module.exports = 'LegacyRpcV1Bridge';\n",
  );
  fs.writeFileSync(
    path.join(tmp, 'tests', 'py', 'test_v1_reject.py'),
    'OLD_PROTO = "STEPBRIDGE_RPC_V1"\n',
  );

  const clean = await runCleanupCheck({ repoDir: tmp });
  assert.equal(clean.passed, true, `Expected clean pass, got: ${clean.findings.join('; ')}`);

  // Retired token in active TypeScript file -> caught
  fs.writeFileSync(path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'old.ts'), 'export const D = "LegacyRegexDialectV1";\n');
  const dirtyTs = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyTs.passed, false, 'Expected retired TS residual detection');
  assert.ok(dirtyTs.findings.some((f) => f.includes('LegacyRegexDialectV1')));
  fs.unlinkSync(path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'old.ts'));

  // Retired token in active .cjs file (case-insensitive) -> caught
  fs.writeFileSync(path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'old.cjs'), 'module.exports = "legacy_rx1_prefix";\n');
  const dirtyCjs = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyCjs.passed, false, 'Expected retired CJS residual detection');
  assert.ok(dirtyCjs.findings.some((f) => f.includes('LEGACY_RX1_PREFIX')));
  fs.unlinkSync(path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'old.cjs'));

  // Retired token in active Python file -> caught
  fs.writeFileSync(path.join(tmp, 'services', 'py-worker', 'old.py'), 'BRIDGE = "LegacyRpcV1Bridge"\n');
  const dirtyPy = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyPy.passed, false, 'Expected retired Python residual detection');
  assert.ok(dirtyPy.findings.some((f) => f.includes('LegacyRpcV1Bridge')));
  fs.unlinkSync(path.join(tmp, 'services', 'py-worker', 'old.py'));

  // Retired token in contract JSON -> caught
  fs.writeFileSync(path.join(tmp, 'contracts', 'rpc-protocol.json'), '{"protocolToken": "STEPBRIDGE_RPC_V1"}\n');
  const dirtyJson = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyJson.passed, false, 'Expected retired JSON residual detection');
  assert.ok(dirtyJson.findings.some((f) => f.includes('STEPBRIDGE_RPC_V1')));
  fs.unlinkSync(path.join(tmp, 'contracts', 'rpc-protocol.json'));

  // Missing active token -> caught
  fs.writeFileSync(path.join(tmp, 'packages', 'stepbridge-ts', 'src', 'index.ts'), "export const ACTIVE_DIALECT = 'Dialect-CucumberV20';\n");
  const missing = await runCleanupCheck({ repoDir: tmp });
  assert.equal(missing.passed, false, 'Expected missing active token detection');
  assert.ok(missing.findings.some((f) => f.includes('STEPBRIDGE_RPC_V2')));

  console.log('CLEANUP_SELFTEST_OK (0 false positives, TS/CJS/Py/JSON residuals caught, missing active caught)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
