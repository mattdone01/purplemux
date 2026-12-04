import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The child run of tests/unit/test-tmp-guard-child.test.ts: the fixtures in this folder only, under the same global
// setup and the same guard as the suite, so that the run folder and the temp guard are what the child run shows.
export default defineConfig({
  root: fileURLToPath(new URL('../../..', import.meta.url)),
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('../../../src', import.meta.url)),
    },
  },
  test: {
    include: ['tests/fixtures/tmp-guard/*.fixture.ts'],
    environment: 'node',
    globals: false,
    globalSetup: ['tests/setup/isolated-home.ts'],
    setupFiles: ['tests/setup/real-home-guard.ts', 'tests/setup/record-pid.ts'],
  },
});
