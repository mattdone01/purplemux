import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

// later_test_home_isolation, #182 r1 (1): the guard's afterEach and afterAll fail a run whose code swallowed the
// refusal. A child vitest runs two fixtures (tests/fixtures/home-guard) under the suite's global setup and guard, with
// HOME on an invented folder: one test swallows a refused write, and one file makes a refused call outside any test.

const ROOT = path.resolve(__dirname, '../..');
const VITEST = path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const CONFIG = path.join(ROOT, 'tests', 'fixtures', 'home-guard', 'vitest.config.ts');

/** The child's environment: this one, less the suite's own test variables, with HOME and TMPDIR set. */
const childEnv = (home: string, tmp: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, TMPDIR: tmp, NO_COLOR: '1' };
  for (const name of Object.keys(env)) {
    if (name.startsWith('VITEST') || name.startsWith('PMUX_TEST_') || name === 'TMUX_TMPDIR') delete env[name];
  }
  return env;
};

describe('a child vitest under the guard', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

  it('fails the test that swallowed a refused write, and the file that made a refused call outside a test', { timeout: 120_000 }, () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'home-guard-child-'));
    dirs.push(base);
    // The invented home is no folder of the child's temp directory, which the guard allows.
    const home = path.join(base, 'home');
    const tmp = path.join(base, 'tmp');
    fs.mkdirSync(home);
    fs.mkdirSync(tmp);

    const run = spawnSync(process.execPath, [VITEST, 'run', '--config', CONFIG], {
      cwd: ROOT, env: childEnv(home, tmp), encoding: 'utf-8', timeout: 110_000,
    });
    const out = `${run.stdout}\n${run.stderr}`;

    expect(run.status, out).not.toBe(0);
    expect(out).toMatch(/swallowed\.fixture\.ts/);
    expect(out).toContain(`this test called fs 1 time(s) on a path under the real home ${home}`);
    expect(out).toContain(`fs.writeFileSync ${path.join(home, 'swallowed-probe.json')}`);
    expect(out).toContain(`this file (outside a test) called fs 1 time(s) on a path under the real home ${home}`);
    expect(out).toContain(`fs.readdirSync ${home}`);
    expect(fs.existsSync(path.join(home, 'swallowed-probe.json'))).toBe(false);
  });
});
