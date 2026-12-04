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
    // Load-safe budgets (later_flake_load_timing): under a full-suite load of about 40, a cold module transform alone
    // took 10.5 s (2.1 s idle), and suites that spawn the CLI or import route modules per test passed 5 s. A hang still
    // fails, later.
    testTimeout: 20_000,
    hookTimeout: 30_000,
    globals: false,
    // HOME is a temporary root for every test process; the run fails if a test
    // process writes into the real ~/.purplemux/logs (see the setup files).
    globalSetup: ['tests/setup/isolated-home.ts'],
    // local-agent-side.ts installs the local agent side, as agent-side/boot.ts does in single-user mode.
    // real-home-guard.ts comes first: it refuses any fs path under the real home before a test module loads.
    setupFiles: ['tests/setup/real-home-guard.ts', 'tests/setup/record-pid.ts', 'tests/setup/local-agent-side.ts'],
  },
});
