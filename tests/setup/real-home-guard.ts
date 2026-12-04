import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterAll, afterEach } from 'vitest';
import { executableRoots, homeGuardInstalled, homeGuardTest, installHomeGuard, recordHomeGuardViolation, takeHomeGuardViolations } from './home-guard';

// Installs the real-home guard (tests/setup/home-guard.ts) in this worker, first of the setup files, so it is in place
// before any module of a test is imported. A test may use the temporary home root, the temp directory and this
// repository, and may read the PATH folders and the node install; any other path under the real home is refused, and
// the test that named it fails.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const realHome = process.env.PMUX_TEST_REAL_HOME;
const root = process.env.PMUX_TEST_HOME_ROOT;
if (realHome && root) {
  // Installed once per worker process; the hooks below are registered for every test file.
  if (!homeGuardInstalled(fs)) {
    const refused = homeGuardTest(realHome, [root, os.tmpdir(), REPO_ROOT], executableRoots(process.env.PATH, process.execPath));
    installHomeGuard(fs as unknown as Record<string, unknown>, fs.promises as unknown as Record<string, unknown>, refused, recordHomeGuardViolation);
    // `import { readFileSync } from 'fs'` reads the module's ESM bindings: point them at the wrapped calls.
    syncBuiltinESMExports();
  }

  const failOnViolations = (when: string) => {
    const found = takeHomeGuardViolations();
    if (found.length === 0) return;
    const shown = [...new Set(found.map((v) => `fs.${v.call} ${v.path}`))].slice(0, 5).join('; ');
    throw new Error(`${when} called fs ${found.length} time(s) on a path under the real home ${realHome}. The guard refused each call. `
      + `Use the worker's temporary HOME, os.tmpdir() or a mock. First: ${shown}`);
  };
  afterEach(() => failOnViolations('this test'));
  afterAll(() => failOnViolations('this file (outside a test)'));
}
