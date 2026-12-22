import os from 'node:os';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Leave headroom for Git, isolated subprocesses and watchdog timers on laptops.
    maxWorkers: Math.min(6, Math.max(2, os.availableParallelism())),
    environment: 'node',
    setupFiles: ['./tests/offline-setup.ts'],
    include: ['tests/**/*.test.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
