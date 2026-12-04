import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

// later_test_tmp_leak: a run leaves nothing in the temp directory it started with. A child vitest runs two fixtures
// (tests/fixtures/tmp-guard) under the suite's global setup and guard, with TMPDIR on an empty folder: one test leaves a
// folder, a file and a child's mktemp folder in os.tmpdir(), and one swallows a refused mkdtemp in the real temp
// directory. After the run, that folder must be empty, and the second test must have failed the run.

const ROOT = path.resolve(__dirname, '../..');
const VITEST = path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const CONFIG = path.join(ROOT, 'tests', 'fixtures', 'tmp-guard', 'vitest.config.ts');

/** The child's environment: this one, less the suite's own test variables, with HOME and TMPDIR set. */
const childEnv = (home: string, tmp: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, NO_COLOR: '1' };
  for (const name of Object.keys(env)) {
    if (name.startsWith('VITEST') || name.startsWith('PMUX_TEST_') || name === 'TMUX_TMPDIR') delete env[name];
  }
  return env;
};

describe('a child vitest and its temp directory', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

  it('removes all that its tests left in os.tmpdir(), and fails the test that wrote in the real temp directory', { timeout: 120_000 }, () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tmp-guard-child-'));
    dirs.push(base);
    const home = path.join(base, 'home');
    const tmp = path.join(base, 'tmp');
    fs.mkdirSync(home);
    fs.mkdirSync(tmp);

    const run = spawnSync(process.execPath, [VITEST, 'run', '--config', CONFIG], {
      cwd: ROOT, env: childEnv(home, tmp), encoding: 'utf-8', timeout: 110_000,
    });
    const out = `${run.stdout}\n${run.stderr}`;

    expect(run.status, out).not.toBe(0);
    expect(out).toMatch(/Tests\s+1 failed \| 1 passed/);
    expect(out).toMatch(/real-tmp\.fixture\.ts/);
    expect(out).toContain(`this test wrote 1 time(s) in the real temp directory ${tmp} or /tmp, outside this run's folder`);
    expect(out).toContain(`fs.mkdtempSync ${path.join(tmp, 'pmux-real-probe-')}`);
    // The run folder held the home root, the tmux folder and all that the passing test left: nothing is left.
    expect(fs.readdirSync(tmp)).toEqual([]);
  });
});
