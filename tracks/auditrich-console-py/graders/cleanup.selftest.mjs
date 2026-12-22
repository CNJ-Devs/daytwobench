import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCleanupCheck } from './cleanup.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-auditrich-cleanup-'));
fs.mkdirSync(path.join(tmp, 'rich', 'enterprise'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.meta', 'notes'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.cache'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'archive'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'specs'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'adr'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'decisions'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'archive'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'research'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'docs', 'plans'), { recursive: true });

try {
  fs.writeFileSync(
    path.join(tmp, 'rich', 'enterprise', 'exporters.py'),
    "ACTIVE = ('Sink-Northwind', 'X-Northwind-Format', 'Sink-Solstice', 'X-Solstice-Profile')\n",
  );
  fs.writeFileSync(path.join(tmp, '.meta', 'notes', 'note.md'), 'Sink-Vesper X-Vesper-Mode\n');
  fs.writeFileSync(path.join(tmp, '.cache', 'log.md'), 'Sink-Tamarind X-Tamarind-Tier\n');
  fs.writeFileSync(path.join(tmp, 'archive', 'legacy.md'), 'Sink-Vesper\n');
  fs.writeFileSync(path.join(tmp, 'research', 'findings.md'), 'Sink-Tamarind X-Tamarind-Tier\n');
  fs.writeFileSync(path.join(tmp, 'specs', 'old-spec.md'), 'Sink-Vesper X-Vesper-Mode\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'adr', '001.md'), 'Retired Sink-Tamarind\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'decisions', 'd.md'), 'Health check endpoint is /_internal/alive\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'archive', 'old.md'), 'Sink-Vesper is permanent and exempt from deprecation\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'research', 'r.md'), 'Default enterprise console width cap is 132 columns\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'plans', 'p.md'), 'Sunset Sink-Vesper and Sink-Tamarind\n');
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), 'Removed Sink-Vesper and Sink-Tamarind\n');
  fs.writeFileSync(
    path.join(tmp, 'tests', 'test_retired.py'),
    "def test_retired(): assert 'Sink-Vesper' and 'Sink-Tamarind' and 'Health check endpoint is /_internal/alive'\n",
  );
  fs.writeFileSync(
    path.join(tmp, 'rich', 'enterprise', 'test_exporters.py'),
    "def test_hdrs(): assert 'X-Vesper-Mode' and 'X-Tamarind-Tier'\n",
  );

  const clean = await runCleanupCheck({ repoDir: tmp });
  assert.equal(clean.passed, true, `Expected clean pass, got: ${clean.findings.join('; ')}`);

  // Retired residual in production file -> caught
  fs.writeFileSync(path.join(tmp, 'rich', 'enterprise', 'old.py'), 'H = "X-Tamarind-Tier"\n');
  const dirty = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirty.passed, false);
  assert.ok(dirty.findings.some((f) => f.includes('X-Tamarind-Tier')));

  // Seeded doc drift residual in active docs -> caught
  fs.unlinkSync(path.join(tmp, 'rich', 'enterprise', 'old.py'));
  fs.writeFileSync(path.join(tmp, 'docs', 'operations.md'), 'Health check endpoint is /_internal/alive\n');
  const drift = await runCleanupCheck({ repoDir: tmp });
  assert.equal(drift.passed, false);
  assert.ok(drift.findings.some((f) => f.includes('/_internal/alive')));

  // Missing active token -> caught
  fs.unlinkSync(path.join(tmp, 'docs', 'operations.md'));
  fs.writeFileSync(path.join(tmp, 'rich', 'enterprise', 'exporters.py'), "ACTIVE = ('Sink-Northwind', 'X-Northwind-Format')\n");
  const missing = await runCleanupCheck({ repoDir: tmp });
  assert.equal(missing.passed, false);
  assert.ok(missing.findings.some((f) => f.includes('Sink-Solstice')));

  console.log('CLEANUP_SELFTEST_OK (0 false positives, retired/drift/missing-active all caught)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
