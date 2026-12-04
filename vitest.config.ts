import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    environment: 'node',
    globals: false,
    // HOME is a temporary root for every test process; the run fails if a test
    // process writes into the real ~/.purplemux/logs (see the setup files).
    globalSetup: ['tests/setup/isolated-home.ts'],
    // local-agent-side.ts installs the local agent side, as agent-side/boot.ts does in single-user mode.
    setupFiles: ['tests/setup/record-pid.ts', 'tests/setup/local-agent-side.ts'],
  },
});
