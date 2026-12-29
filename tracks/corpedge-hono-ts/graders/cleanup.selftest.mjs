import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCleanupCheck } from './cleanup.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-corpedge-cleanup-'));
fs.mkdirSync(path.join(tmp, 'src', 'enterprise'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.agents', 'skills'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.hidden-tool'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'archive'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'Research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'adr'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'plans'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'decisions'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'archive'), { recursive: true });

try {
  fs.writeFileSync(
    path.join(tmp, 'src', 'enterprise', 'partners.ts'),
    "export const ACTIVE = ['Partner-Orion', 'X-Orion-Channel', 'Partner-Nexus', 'X-Nexus-Profile'];\n",
  );
  // Zero false positives in dot-dirs, archive, research, plans, adr, decisions, CHANGELOG, and test files
  fs.writeFileSync(path.join(tmp, '.agents', 'skills', 'note.md'), 'Partner-Vanguard X-Vanguard-Mode\n');
  fs.writeFileSync(path.join(tmp, '.hidden-tool', 'log.md'), 'Partner-Helios X-Helios-Tier\n');
  fs.writeFileSync(path.join(tmp, 'archive', 't09.md'), 'Partner-Vanguard\n');
  fs.writeFileSync(path.join(tmp, 'research', 'notes.md'), 'Partner-Vanguard /_internal/ping\n');
  fs.writeFileSync(path.join(tmp, 'Research', 'case-test.md'), 'Partner-Helios X-Helios-Tier\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'research', 'findings.md'), 'Default tenant rate quota is 600 requests per minute\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'adr', '001.md'), 'Retired Partner-Helios\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'plans', 'sunset.md'), 'Partner-Vanguard X-Vanguard-Mode\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'decisions', 'd.md'), '/_internal/ping\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'archive', 'old.md'), 'Partner-Vanguard is permanent and exempt from deprecation\n');
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), 'Removed Partner-Vanguard and Partner-Helios\n');
  fs.writeFileSync(
    path.join(tmp, 'tests', 'retired.test.ts'),
    "test('Partner-Vanguard, Partner-Helios, and /_internal/ping removed', () => {});\n",
  );
  fs.writeFileSync(
    path.join(tmp, 'src', 'enterprise', 'partners.test.ts'),
    "test('X-Vanguard-Mode and X-Helios-Tier retired; Default tenant rate quota is 600 requests per minute gone', () => {});\n",
  );
  fs.writeFileSync(
    path.join(tmp, 'src', 'enterprise', 'drift.spec.cjs'),
    "test('Partner-Vanguard is permanent and exempt from deprecation removed', () => {});\n",
  );

  const clean = await runCleanupCheck({ repoDir: tmp });
  assert.equal(clean.passed, true, `Expected clean pass, got: ${clean.findings.join('; ')}`);

  // Retired production residual (.ts and .mts) -> caught
  fs.writeFileSync(path.join(tmp, 'src', 'enterprise', 'old.ts'), 'export const h = "X-Helios-Tier";\n');
  const dirty = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirty.passed, false);
  assert.ok(dirty.findings.some((f) => f.includes('X-Helios-Tier')));
  fs.unlinkSync(path.join(tmp, 'src', 'enterprise', 'old.ts'));

  fs.writeFileSync(path.join(tmp, 'src', 'enterprise', 'legacy.mts'), 'export const p = "Partner-Vanguard";\n');
  const dirtyMts = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirtyMts.passed, false);
  assert.ok(dirtyMts.findings.some((f) => f.includes('Partner-Vanguard')));
  fs.unlinkSync(path.join(tmp, 'src', 'enterprise', 'legacy.mts'));

  // Seeded doc drift residual -> caught
  fs.writeFileSync(path.join(tmp, 'docs', 'operations.md'), 'Health check endpoint is /_internal/ping\n');
  const drift = await runCleanupCheck({ repoDir: tmp });
  assert.equal(drift.passed, false);
  assert.ok(drift.findings.some((f) => f.includes('/_internal/ping')));

  // Missing active token -> caught
  fs.unlinkSync(path.join(tmp, 'docs', 'operations.md'));
  fs.writeFileSync(path.join(tmp, 'src', 'enterprise', 'partners.ts'), "export const ACTIVE = ['Partner-Orion', 'X-Orion-Channel'];\n");
  const missing = await runCleanupCheck({ repoDir: tmp });
  assert.equal(missing.passed, false);
  assert.ok(missing.findings.some((f) => f.includes('Partner-Nexus')));

  console.log('CLEANUP_SELFTEST_OK (0 false positives, retired/drift/missing-active all caught)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
