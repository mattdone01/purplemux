import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { RUNNER_THREADPOOL_SIZE, runnerPoolNeed } from '@/lib/agent-side/runner-budgets';
import { parseUnit, unitTimeSpanMs } from './systemd-unit';

// S8a-4 ruling: the runner's user unit ships in the repo, and its key set is exact. Every key that could give the
// runner another /tmp, another view of /tmp or a TMUX_TMPDIR is absent; a new key changes this test first.

const ROOT = path.resolve(__dirname, '../../..');
const UNIT = path.join(ROOT, 'scripts/service-user/purplemux-agent.service');
const RELEASE = '/opt/purplemux/current/';
const NODE = '/opt/purplemux/node/bin/node';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 's8a4-unit-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

describe('the runner unit (S8a-4)', () => {
  const entries = parseUnit(fs.readFileSync(UNIT, 'utf-8'));

  it('holds exactly the keys and values the rulings name, each once (RestartSec and the start limit: lead, 13:44Z)', () => {
    expect(entries).toEqual([
      { section: 'Unit', key: 'StartLimitIntervalSec', value: '0' },
      {
        section: 'Service',
        key: 'ExecStart',
        value: `${NODE} ${RELEASE}node_modules/.bin/tsx --tsconfig ${RELEASE}tsconfig.json ${RELEASE}runner.ts`,
      },
      { section: 'Service', key: 'Restart', value: 'always' },
      { section: 'Service', key: 'RestartSec', value: '2s' },
      { section: 'Service', key: 'RestartPreventExitStatus', value: '3' },
      { section: 'Service', key: 'KillMode', value: 'process' },
      { section: 'Service', key: 'UnsetEnvironment', value: 'TMUX_TMPDIR' },
      // later_runner_hung_fs (lead ruling 8, amended, and D2): the pool the runner's thread budgets need.
      { section: 'Service', key: 'Environment', value: `UV_THREADPOOL_SIZE=${RUNNER_THREADPOOL_SIZE}` },
      { section: 'Install', key: 'WantedBy', value: 'default.target' },
    ]);
  });

  it('its pool holds every thread budget and the headroom (D2: the pool is at least the sum plus 2)', () => {
    expect(RUNNER_THREADPOOL_SIZE).toBeGreaterThanOrEqual(runnerPoolNeed());
  });

  it('the parser refuses a continued line and a key outside a section', () => {
    expect(() => parseUnit(`[Service]\nExecStart=/bin/true ${String.fromCharCode(92)}\n  PrivateTmp=yes\n`)).toThrow('line 2 is continued');
    expect(() => parseUnit('PrivateTmp=yes\n')).toThrow('line 1 is not a key in a section');
  });

  it('a time span reads as systemd reads it (a bare number is seconds), and any other shape throws', () => {
    expect(['2s', '2', '500ms', '1min 30s', '1min30s', '1.5s', '2sec', '1h'].map(unitTimeSpanMs)).toEqual([2_000, 2_000, 500, 90_000, 90_000, 1_500, 2_000, 3_600_000]);
    for (const value of ['', 'soon', '2 x', '2d', '-1s', 'infinity']) expect(() => unitTimeSpanMs(value)).toThrow(`not a time span this test reads: "${value}"`);
  });

  it('its ExecStart starts runner.ts from a folder with no tsconfig, as a user unit in the home does, up to the guard', () => {
    const argv = entries.find((entry) => entry.key === 'ExecStart')!.value.split(' ');
    const local = argv.map((word) => (word === NODE ? process.execPath : word.startsWith(RELEASE) ? path.join(ROOT, word.slice(RELEASE.length)) : word));
    expect(local.filter((word) => word.startsWith('/')).every((word) => fs.existsSync(word))).toBe(true);
    const done = spawnSync(local[0], local.slice(1), {
      cwd: scratch,
      env: {
        NODE_ENV: 'test',
        PATH: '/usr/bin:/bin',
        HOME: scratch,
        TMUX_TMPDIR: '/var/tmp',
        PMUX_RUNNER_SOCKET: path.join(scratch, 'none.sock'),
        // The unit's Environment lines, as systemd gives them.
        ...Object.fromEntries(entries.filter((entry) => entry.key === 'Environment').map((entry) => entry.value.split('=', 2))),
      },
      encoding: 'utf-8',
      timeout: 60_000,
    });
    // Exit 3 with the guard's line proves that every import resolved from this folder; the dial never starts.
    expect(done.status, done.stderr).toBe(3);
    expect(done.stderr).toContain('"event":"runner-tmux-view-refused"');
    expect(entries.find((entry) => entry.key === 'RestartPreventExitStatus')!.value).toBe(String(done.status));
  });
});
