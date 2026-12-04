import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { installShellOf, RUNNER_LOGIN_SHELL } from '@/lib/install-server';

// S5d: the install terminal's login shell. Single-user mode keeps this server's user's shell. In service-user mode
// the runner's side chooses the agents' user's: its $SHELL, else its passwd entry, else /bin/sh.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Runs the runner's launch line with /bin/echo standing in for the shell, so the line prints what it would exec. */
const launch = (env: Record<string, string>, passwdShell: string): string => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-install-shell-'));
  dirs.push(bin);
  fs.writeFileSync(path.join(bin, 'getent'), `#!/bin/sh\nprintf 'agents:x:1:1::/home/agents:%s\\n' '${passwdShell}'\n`, { mode: 0o755 });
  const childEnv: Record<string, string | undefined> = { PATH: `${bin}:/usr/bin:/bin`, ...env };
  const r = spawnSync('/bin/sh', ['-c', RUNNER_LOGIN_SHELL], {
    env: childEnv as NodeJS.ProcessEnv,
    encoding: 'utf-8',
    timeout: 10_000,
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
};

describe('the install shell', () => {
  it('single-user mode: this server user\'s shell, as a login shell, with SHELL set to it', () => {
    const chosen = installShellOf('local');
    expect(chosen.args).toEqual(['-il']);
    expect(chosen.env).toEqual({ SHELL: chosen.file });
  });

  it('service-user mode: /bin/sh runs the launch line on the runner\'s side, and no SHELL of this server goes with it', () => {
    expect(installShellOf('runner')).toEqual({ file: '/bin/sh', args: ['-c', RUNNER_LOGIN_SHELL] });
  });

  it.skipIf(process.platform !== 'linux')('the launch line execs the runner user\'s $SHELL as a login shell', () => {
    expect(launch({ SHELL: '/bin/echo' }, '/bin/false')).toBe('-il');
  });

  it.skipIf(process.platform !== 'linux')('with no $SHELL or an empty one, the passwd entry\'s shell', () => {
    expect(launch({}, '/bin/echo')).toBe('-il');
    expect(launch({ SHELL: '' }, '/bin/echo')).toBe('-il');
  });
});
