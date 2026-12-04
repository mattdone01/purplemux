import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterAll, afterEach } from 'vitest';
import {
  executableRoots, homeGuardFailure, homeGuardInstalled, homeGuardTest, installHomeGuard, recordHomeGuardViolation, takeHomeGuardViolations,
} from './home-guard';

// Installs the real-home guard (tests/setup/home-guard.ts) in this worker, first of the setup files, so it is in place
// before any module of a test is imported. A test may use the temporary home root and the temp directory, and may read
// this repository, the PATH folders and the node install; any other path under a real home is refused, and the test
// that named it fails.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const realHomes = (process.env.PMUX_TEST_REAL_HOMES ?? '').split(path.delimiter).filter((home) => home !== '');
const root = process.env.PMUX_TEST_HOME_ROOT;
if (realHomes.length > 0 && root) {
  // Installed once per worker process; the hooks below are registered for every test file.
  if (!homeGuardInstalled(fs)) {
    const refused = homeGuardTest(realHomes, [root, os.tmpdir()], [REPO_ROOT, ...executableRoots(process.env.PATH, process.execPath)]);
    installHomeGuard(fs as unknown as Record<string, unknown>, fs.promises as unknown as Record<string, unknown>, refused, recordHomeGuardViolation);
    // `import { readFileSync } from 'fs'` reads the module's ESM bindings: point them at the wrapped calls.
    syncBuiltinESMExports();
  }

  const failOnViolations = (who: string) => {
    const failure = homeGuardFailure(takeHomeGuardViolations(), realHomes.join(', '), who);
    if (failure) throw new Error(failure);
  };
  afterEach(() => failOnViolations('this test'));
  afterAll(() => failOnViolations('this file (outside a test)'));
}
