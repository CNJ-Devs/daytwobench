import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';

export const root = path.resolve(import.meta.dirname, '../..');
type Fixtures = { ui: { id: string }; analysis: { ids: string[] }; 'harness-ui': { ids: Record<string, string> } };

// Each server validates its own empty HOME before creating a run. No operator settings are inherited.
export function useStudio<K extends keyof Fixtures>(name: K, ready: (value: Fixtures[K] & { base: string; home: string }) => void) {
  let child: ChildProcess, home: string;
  test.beforeAll(async () => {
    if (name === 'harness-ui') test.setTimeout(90_000);
    home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `d2b-${name}-`));
    child = fork(path.join(root, 'tests', name + '-server.ts'), [], {
      cwd: root, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: ['--import', 'tsx'],
      env: { HOME: home, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8' },
    });
    const [result] = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => {
      throw new Error(name + ' server stopped before it was ready.');
    })]);
    expect(result.base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    ready({ ...result, home });
  });
  test.afterAll(async () => {
    if (child?.connected) {
      const exit = once(child, 'exit');
      child.send('stop');
      await exit;
    }
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });
}
