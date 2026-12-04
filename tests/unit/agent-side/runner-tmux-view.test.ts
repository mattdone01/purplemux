import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { RUNNER_REFUSED_EXIT, runnerTmuxViewProblem } from '@/lib/agent-side/runner-tmux-view';

// S8a-4 ruling: the runner refuses to start when it would look for tmux in another folder than /tmp, where the live
// server listens. A runner in a private /tmp is PF13's (the user manager's view is closed to the runner: EACCES).

const ROOT = path.resolve(__dirname, '../../..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 's8a4-runner-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** The runner entry's environment: only what a unit gives it, never this test process's. */
const unitEnv = (extra: Record<string, string>): NodeJS.ProcessEnv =>
  ({ NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: scratch, PMUX_RUNNER_SOCKET: path.join(scratch, 'none.sock'), ...extra });

const lines = (text: string): Array<Record<string, unknown>> =>
  text.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as Record<string, unknown>);

describe('the runner start guard (S8a-4)', () => {
  it('passes with TMUX_TMPDIR unset or empty (tmux reads empty as unset), and refuses any other value', () => {
    expect(runnerTmuxViewProblem({})).toBeNull();
    expect(runnerTmuxViewProblem({ TMUX_TMPDIR: '' })).toBeNull();
    expect(runnerTmuxViewProblem({ TMUX_TMPDIR: '/var/tmp' })).toEqual({
      reason: 'TMUX_TMPDIR is set, so tmux would look for its server outside /tmp, where the live one listens',
      measured: 'TMUX_TMPDIR=/var/tmp',
      expected: 'TMUX_TMPDIR unset (the unit has UnsetEnvironment=TMUX_TMPDIR)',
    });
    expect(runnerTmuxViewProblem({ TMUX_TMPDIR: '/tmp' })).not.toBeNull();
  });

  it('the entry exits 3 with one log line before any dial when TMUX_TMPDIR is set', () => {
    const done = spawnSync(TSX, [path.join(ROOT, 'runner.ts')], { env: unitEnv({ TMUX_TMPDIR: '/var/tmp' }), encoding: 'utf-8', timeout: 60_000 });
    expect(done.status, done.stderr).toBe(RUNNER_REFUSED_EXIT);
    expect(lines(done.stderr).map(({ time: _time, ...rest }) => rest)).toEqual([{
      event: 'runner-tmux-view-refused',
      reason: 'TMUX_TMPDIR is set, so tmux would look for its server outside /tmp, where the live one listens',
      measured: 'TMUX_TMPDIR=/var/tmp',
      expected: 'TMUX_TMPDIR unset (the unit has UnsetEnvironment=TMUX_TMPDIR)',
    }]);
  });

  it('the entry dials when TMUX_TMPDIR is unset', async () => {
    const child = spawn(TSX, [path.join(ROOT, 'runner.ts')], { env: unitEnv({}), stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no dial line: ${err}`)), 60_000);
        child.stderr!.on('data', (chunk: Buffer) => {
          err += chunk.toString();
          if (err.includes('runner-dial-failed')) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    } finally {
      child.kill('SIGTERM');
    }
    expect(lines(err)[0]).toMatchObject({ event: 'runner-dial-failed', socket: path.join(scratch, 'none.sock'), code: 'ENOENT' });
    expect(err).not.toContain('runner-tmux-view-refused');
  }, 70_000);
});
