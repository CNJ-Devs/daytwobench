import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCleanupCheck } from './cleanup.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-meterline-cleanup-'));
fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.hidden-notes', 'workflow'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.tooling', 'specs'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'archive', 'retired'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'Plans'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'adr'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'decisions'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'plans'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'rfcs'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'archive'), { recursive: true });

try {
  // Active partners present + retired tokens ONLY inside dotfiles, archive, research, adr, plans, rfcs, history & tests -> PASS
  fs.writeFileSync(
    path.join(tmp, 'src', 'exports.ts'),
    "export const PARTNERS = ['Partner-Acme', 'X-Acme-Export', 'Partner-Kestrel', 'X-Kestrel-Mode'];\n",
  );
  fs.writeFileSync(path.join(tmp, '.hidden-notes', 'workflow', 'note.md'), 'Partner-BetaCorp X-BetaCorp-Batch\n');
  fs.writeFileSync(path.join(tmp, '.tooling', 'specs', 'old.md'), 'Partner-Delta X-Delta-Contract\n');
  fs.writeFileSync(path.join(tmp, 'archive', 'retired', 't14.md'), 'Removed Partner-BetaCorp\n');
  fs.writeFileSync(path.join(tmp, 'research', 'notes.md'), 'Historical Partner-BetaCorp X-BetaCorp-Batch analysis\n');
  fs.writeFileSync(path.join(tmp, 'Plans', 'migration.md'), 'Upper-case Plans dir Partner-Delta\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'adr', '001.md'), 'Retired Partner-BetaCorp\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'decisions', 'd1.md'), 'Retired X-Delta-Contract\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'plans', 'old.md'), 'Partner-Delta X-Delta-Contract\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'research', 'postmortem.md'), 'Partner-BetaCorp Partner-Delta\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'rfcs', 'rfc-2.md'), 'Partner-BetaCorp\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'archive', 'legacy.md'), 'Partner-BetaCorp Partner-Delta\n');
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), 'Removed Partner-BetaCorp and Partner-Delta\n');
  fs.writeFileSync(path.join(tmp, 'tests', 'retired.test.ts'), "test('Partner-BetaCorp and Partner-Delta return 404', () => {});\n");
  fs.writeFileSync(path.join(tmp, 'src', 'exports.test.ts'), "test('X-BetaCorp-Batch and X-Delta-Contract retired', () => {});\n");
  fs.writeFileSync(path.join(tmp, 'src', 'exports.spec.cjs'), "test('X-Delta-Contract retired in cjs test', () => {});\n");

  const cleanRes = await runCleanupCheck({ repoDir: tmp });
  assert.equal(cleanRes.passed, true, `Expected clean pass, got: ${cleanRes.findings.join('; ')}`);

  // Real production residual (.ts and .mts) -> MUST FAIL
  fs.writeFileSync(path.join(tmp, 'src', 'legacy.ts'), 'export const hdr = "X-BetaCorp-Batch";\n');
  const dirtyRes = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyRes.passed, false, 'Expected retired residual detection');
  assert.ok(dirtyRes.findings.some((f) => f.includes('X-BetaCorp-Batch')));

  fs.unlinkSync(path.join(tmp, 'src', 'legacy.ts'));
  fs.writeFileSync(path.join(tmp, 'src', 'legacy.mts'), 'export const partner = "Partner-Delta";\n');
  const dirtyMts = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyMts.passed, false, 'Expected retired residual detection in .mts');
  assert.ok(dirtyMts.findings.some((f) => f.includes('Partner-Delta')));

  // Missing active token -> MUST FAIL
  fs.unlinkSync(path.join(tmp, 'src', 'legacy.mts'));
  fs.writeFileSync(
    path.join(tmp, 'src', 'exports.ts'),
    "export const PARTNERS = ['Partner-Acme', 'X-Acme-Export'];\n",
  );
  const missingActive = await runCleanupCheck({ repoDir: tmp });
  assert.equal(missingActive.passed, false, 'Expected missing active token detection');
  assert.ok(missingActive.findings.some((f) => f.includes('Partner-Kestrel')));

  console.log('CLEANUP_SELFTEST_OK (0 false positives, retired residual caught, missing active caught)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
