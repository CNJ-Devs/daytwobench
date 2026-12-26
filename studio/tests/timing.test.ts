import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-timing-'));
  fs.writeFileSync(path.join(dir, 'pnpm'), '#!/bin/sh\nprintf "%s\\n" "$*" >> steps\n[ "$1" != "$FAIL_STEP" ]\n', { mode: 0o700 });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function timing(fail: string, ...args: string[]) {
  return spawnSync(process.execPath, [path.resolve('scripts/test-timing.mjs'), ...args], {
    cwd: dir, env: { PATH: dir, FAIL_STEP: fail }, encoding: 'utf8',
  });
}

it('times the release checks in order, even without a prebuilt engine', () => {
  const result = timing('');
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('offline acceptance: PASS');
  expect(fs.readFileSync(path.join(dir, 'steps'), 'utf8')).toBe('build\ntypecheck\nprovenance:verify\ntest\ntest:ui\nsmoke\npackage:source --check\n');
});

it('stops at the first failed check and reports a nonzero status', () => {
  const result = timing('test');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('test failed');
  expect(fs.readFileSync(path.join(dir, 'steps'), 'utf8')).toBe('build\ntypecheck\nprovenance:verify\ntest\n');
});

it('validates optional timing budgets before starting and enforces a supplied budget', () => {
  const invalid = timing('', '--budget-sec', 'NaN');
  expect(invalid.status).toBe(1);
  expect(fs.existsSync(path.join(dir, 'steps'))).toBe(false);
  const exceeded = timing('', '--budget-sec', '0.000001');
  expect(exceeded.status).toBe(1);
  expect(exceeded.stderr).toContain('budget was exceeded');
});

it('defaults to the bundled browser and honors explicit channel overrides', () => {
  for (const channel of [undefined, '', 'chromium']) {
    const env = { ...process.env };
    if (channel === undefined) delete env.DAYTWOBENCH_BROWSER;
    else env.DAYTWOBENCH_BROWSER = channel;
    const probe = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "import config from './web/playwright.config.ts'; console.log(config.use.channel ?? 'bundled')"], { env, encoding: 'utf8' });
    expect(probe.status, probe.stderr).toBe(0);
    expect(probe.stdout.trim()).toBe(channel || 'bundled');
  }
});

it('rejects aliases of the engine registry before processing an external catalog', () => {
  const alias = path.join(dir, 'release');
  fs.symlinkSync(process.cwd(), alias, 'dir');
  for (const file of ['Official-Registry.json', path.join(alias, 'official-registry.json')]) {
    const check = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/provenance.ts', 'verify', '--registry', file], { encoding: 'utf8' });
    expect(check.stderr).toContain('Use a separate benchmark data registry.');
  }
});
