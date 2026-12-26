import { parsePort } from '../src/core/port.js';
import { defineConfig } from '@playwright/test';

// Never let browser fixtures send writes to an operator's running Studio.
const port = parsePort(process.env.DAYTWOBENCH_UI_PORT ?? 4189);
if (port === undefined) throw new Error('Invalid test port');
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests',
  timeout: 45_000,
  expect: { timeout: 5000 },
  workers: 3,
  reporter: 'list',
  use: {
    baseURL,
    actionTimeout: 6000,
    channel: process.env.DAYTWOBENCH_BROWSER || undefined,
    locale: 'en-US',
    viewport: { width: 1440, height: 960 },
    reducedMotion: 'reduce',
    trace: 'off',
  },
  webServer: {
    cwd: '..',
    command: `node --import tsx tests/workbench-server.ts ${port}`,
    url: baseURL + '/api/health',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
