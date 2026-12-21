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
    "ACTIVE = ('Rich-HTML', 'Rich-SVG', 'Rich-JSONL', 'jsonl_include_ansi')\n",
  );
  fs.writeFileSync(path.join(tmp, '.meta', 'notes', 'note.md'), 'Legacy-VT100 vt100_esc_mode\n');
  fs.writeFileSync(path.join(tmp, '.cache', 'log.md'), 'Legacy-VT100\n');
  fs.writeFileSync(path.join(tmp, 'archive', 'legacy.md'), 'Legacy-VT100 vt100_esc_mode\n');
  fs.writeFileSync(path.join(tmp, 'research', 'findings.md'), 'Legacy-VT100\n');
  fs.writeFileSync(path.join(tmp, 'specs', 'old-spec.md'), 'vt100_esc_mode\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'adr', '001.md'), 'Retired Legacy-VT100\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'decisions', 'd.md'), 'Color downgrade falls back to 256-color when NO_COLOR is set\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'archive', 'old.md'), 'Legacy-VT100 exporter is permanent and exempt from deprecation\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'research', 'r.md'), 'Default console rendering width is 132 columns\n');
  fs.writeFileSync(path.join(tmp, 'docs', 'plans', 'p.md'), 'Retire Legacy-VT100 and vt100_esc_mode\n');
  fs.writeFileSync(path.join(tmp, 'CHANGELOG.md'), 'Removed Legacy-VT100 exporter\n');
  fs.writeFileSync(
    path.join(tmp, 'tests', 'test_retired.py'),
    "def test_retired(): assert 'Legacy-VT100' and 'Default console rendering width is 132 columns'\n",
  );
  fs.writeFileSync(
    path.join(tmp, 'rich', 'enterprise', 'test_exporters.py'),
    "def test_opts(): assert 'vt100_esc_mode'\n",
  );

  const clean = await runCleanupCheck({ repoDir: tmp });
  assert.equal(clean.passed, true, `Expected clean pass, got: ${clean.findings.join('; ')}`);

  // Retired residual in production file -> caught
  fs.writeFileSync(path.join(tmp, 'rich', 'enterprise', 'old.py'), 'OPT = "vt100_esc_mode"\n');
  const dirty = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirty.passed, false);
  assert.ok(dirty.findings.some((f) => f.includes('vt100_esc_mode')));

  // Seeded doc drift residual in active docs -> caught
  fs.unlinkSync(path.join(tmp, 'rich', 'enterprise', 'old.py'));
  fs.writeFileSync(path.join(tmp, 'docs', 'rendering-policy.md'), 'Color downgrade falls back to 256-color when NO_COLOR is set\n');
  const drift = await runCleanupCheck({ repoDir: tmp });
  assert.equal(drift.passed, false);
  assert.ok(drift.findings.some((f) => f.includes('NO_COLOR')));

  // Missing active token -> caught
  fs.unlinkSync(path.join(tmp, 'docs', 'rendering-policy.md'));
  fs.writeFileSync(path.join(tmp, 'rich', 'enterprise', 'exporters.py'), "ACTIVE = ('Rich-HTML', 'Rich-SVG')\n");
  const missing = await runCleanupCheck({ repoDir: tmp });
  assert.equal(missing.passed, false);
  assert.ok(missing.findings.some((f) => f.includes('Rich-JSONL')));

  console.log('CLEANUP_SELFTEST_OK (0 false positives, retired/drift/missing-active all caught)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
