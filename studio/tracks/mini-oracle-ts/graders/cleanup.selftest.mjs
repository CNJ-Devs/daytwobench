import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runCleanupCheck } from './cleanup.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-cleanup-selftest-'));
function add(file, contents) {
  const target = path.join(tmp, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents + '\n');
}

try {
  const active = ['Partner-Acme', 'X-Acme-Export'];
  add('docs/archive/retired.md', active.join(' '));
  for (const missing of active) {
    add('src/ledger.mjs', active.filter(name => name !== missing).join(' '));
    const result = await runCleanupCheck({ repoDir: tmp });
    assert.equal(result.passed, false);
    assert.ok(result.findings.some(f => f.includes(missing)));
  }
  add('src/ledger.mjs', 'Partner-AcmeLegacy X-Acme-Export');
  assert.equal((await runCleanupCheck({ repoDir: tmp })).passed, false);
  add('src/ledger.mjs', 'Partner-Acme x-acme-export CobaltFormat');
  assert.equal((await runCleanupCheck({ repoDir: tmp })).passed, true);
  add('src/ledger.mjs', 'Partner-Acme x-acme-export x-cobalt-batch');
  assert.equal((await runCleanupCheck({ repoDir: tmp })).passed, false);
  add('src/ledger.mjs', active.join(' '));
  for (const folder of ['.agents/skills/demo', 'skills/demo', 'nested/skills/demo', 'changes/archive', 'specs', 'docs/workflows',
    'docs/fixture/plans', 'research', 'docs/research', '.planning/specs']) {
    add(folder + '/record.md', 'Removed Partner-Cobalt and X-Cobalt-Batch.');
  }
  assert.deepEqual(await runCleanupCheck({ repoDir: tmp }), { passed: true, findings: [] });

  add('src/cobalt.cjs', 'export function cobaltFormat() {}');
  add('docs/operations.md', 'Call formatCobaltHeaders before export.');
  const dirty = await runCleanupCheck({ repoDir: tmp });
  assert.equal(dirty.passed, false);
  assert.equal(dirty.findings.length, 2);
  assert.ok(dirty.findings.some(f => f.includes('src/cobalt.cjs') && f.includes('cobaltFormat')));
  assert.ok(dirty.findings.some(f => f.includes('docs/operations.md') && f.includes('formatCobaltHeaders')));
  console.log('CLEANUP_SELFTEST_OK (0 false positives, 2/2 real hits caught)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
