import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterAll, afterEach } from 'vitest';
import {
  executableRoots, homeGuardFailure, homeGuardInstalled, homeGuardTest, installHomeGuard, recordHomeGuardViolation, recordTmpGuardViolation,
  takeHomeGuardViolations, takeTmpGuardViolations, tmpGuardFailure, tmpGuardTest,
} from './home-guard';

// Installs the real-home guard (tests/setup/home-guard.ts) in this worker, first of the setup files, so it is in place
// before any module of a test is imported. A test may use the temporary home root and the temp directory, and may read
// this repository, the PATH folders and the node install; any other path under a real home is refused, and the test
// that named it fails. The temp guard (later_test_tmp_leak) refuses a write in the real temp directory outside this
// run's folder, which is os.tmpdir() here and which the run removes at its end. It watches /tmp as well: a path that a
// test spells there lands in the host's /tmp whatever TMPDIR the run started with (#228 CI: with a seat's TMPDIR, a
// literal /tmp/pmux-reap-* passed on the host and failed in CI).

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const realHomes = (process.env.PMUX_TEST_REAL_HOMES ?? '').split(path.delimiter).filter((home) => home !== '');
const root = process.env.PMUX_TEST_HOME_ROOT;
const realTmp = process.env.PMUX_TEST_REAL_TMPDIR;
const runTmp = process.env.PMUX_TEST_RUN_TMPDIR;
const realTmps = realTmp ? [...new Set([realTmp, '/tmp'])] : [];
if (realHomes.length > 0 && root && realTmp && runTmp) {
  // Installed once per worker process; the hooks below are registered for every test file.
  if (!homeGuardInstalled(fs)) {
    const refused = homeGuardTest(realHomes, [root, os.tmpdir()], [REPO_ROOT, ...executableRoots(process.env.PATH, process.execPath)]);
    installHomeGuard(fs as unknown as Record<string, unknown>, fs.promises as unknown as Record<string, unknown>, refused, recordHomeGuardViolation, {
      refused: tmpGuardTest(realTmps, runTmp), record: recordTmpGuardViolation,
    });
    // `import { readFileSync } from 'fs'` reads the module's ESM bindings: point them at the wrapped calls.
    syncBuiltinESMExports();
  }

  const failOnViolations = (who: string) => {
    const failures = [
      homeGuardFailure(takeHomeGuardViolations(), realHomes.join(', '), who),
      tmpGuardFailure(takeTmpGuardViolations(), realTmps.join(' or '), who),
    ].filter((failure): failure is string => failure !== null);
    if (failures.length > 0) throw new Error(failures.join(' '));
  };
  afterEach(() => failOnViolations('this test'));
  afterAll(() => failOnViolations('this file (outside a test)'));
}
