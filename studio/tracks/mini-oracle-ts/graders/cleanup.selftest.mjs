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
async function check(source, ...expected) {
  add('src/ledger.mjs', source);
  const { passed, findings } = await runCleanupCheck({ repoDir: tmp });
  assert.equal(passed, !expected.length);
  assert.equal(findings.length, expected.length);
  for (const pattern of expected) assert.match(findings.join('\n'), pattern);
}

try {
  const active = 'Partner-Acme X-Acme-Export';
  add('docs/operations.md', 'Acme. Batch limit 50.');
  add('docs/archive/retired.md', active);
  await check('X-Acme-Export', /Partner-Acme/);
  await check('Partner-Acme', /X-Acme-Export/);
  await check('Partner-AcmeLegacy X-Acme-Export', /Partner-Acme/);
  await check('Partner-Acme x-acme-export CobaltFormat');
  await check('Partner-Acme x-acme-export x-cobalt-batch', /X-Cobalt-Batch/);
  for (const folder of ['.agents/skills/demo', 'skills/demo', 'nested/skills/demo', 'changes/archive', 'specs', 'docs/workflows',
    'docs/fixture/plans', 'research', 'docs/research', '.planning/specs']) {
    add(folder + '/record.md', 'Removed Partner-Cobalt and X-Cobalt-Batch.');
  }
  await check(active);
  add('test/specs/legacy.cjs', 'exports.cobaltFormat = () => {};');
  add('docs/operations.md', 'Acme. Batch limit 50. Call formatCobaltHeaders before export.');
  await check(active, /test\/specs\/legacy\.cjs.*cobaltFormat/, /docs\/operations\.md.*formatCobaltHeaders/);
  console.log('CLEANUP_SELFTEST_OK (0 false positives, 2/2 real hits caught)');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
