import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// later_S8a4_notes item (2), consult-S8a4-2-pane-env.md ruling (a) amended: in service-user mode the agents' tmux runs
// a local pane's command, so no value of the server's own env reaches it. The account keys expand on the tmux side, as
// a remote pane's do (ADR-0022), and the shell is the tmux side's $SHELL. Single-user mode is byte-for-byte today's.

const SENTINEL = vi.hoisted(() => ({
  HOME: '/srv/server-home',
  USER: 'server-user',
  LOGNAME: 'server-logname',
  SHELL: '/usr/sbin/nologin',
  PATH: '/srv/server-bin:/usr/bin',
  TERM: 'server-term',
  COLORTERM: 'server-colorterm',
  LANG: 'server-lang',
  TMPDIR: '/srv/server-tmp',
  SSH_AUTH_SOCK: '/srv/server-agent.sock',
  SSH_CONNECTION: 'server-ssh-connection',
  SSH_TTY: '/dev/server-tty',
  DISPLAY: 'server-display',
  WAYLAND_DISPLAY: 'server-wayland',
  XDG_RUNTIME_DIR: '/run/user/998',
  TZ: 'server-tz',
  LC_ALL: 'server-lc-all',
  NOT_INHERITED: 'server-other',
}));

vi.mock('@/lib/pristine-env', () => ({ PRISTINE_ENV: Object.freeze({ ...SENTINEL }) }));

const { buildShellLaunchCommand, LOCAL_ENV_FILE_MISSING_LINE } = await import('@/lib/shell-env');

const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const LOADER = `if [ -f "$1" ]; then set -a; . "$1"; set +a; rm -f "$1"; else echo ${shQuote(LOCAL_ENV_FILE_MISSING_LINE)} >&2; fi; exec "$2" -l`;
const ENV_FILE = '/home/agent/.purplemux/tab-env/pt-ws-a-p-tab-A';
const EXTRA = { PMUX_TAB_ID: 'tab-A', PMUX_WORKSPACE_ID: 'ws-a' };

const sentinelValues = Object.values(SENTINEL);

describe('a local pane\'s command in service-user mode', () => {
  afterEach(() => vi.unstubAllEnvs());

  const head = 'env -i TMUX="$TMUX" TMUX_PANE="$TMUX_PANE" HOME="$HOME" USER="$USER" LOGNAME="$LOGNAME" SHELL="$SHELL" '
    + 'LANG="$LANG" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" PATH=\'/usr/bin:/bin:/usr/sbin:/sbin\' TERM=\'xterm-256color\' '
    + 'COLORTERM=\'truecolor\' PMUX_TAB_ID=\'tab-A\' PMUX_WORKSPACE_ID=\'ws-a\'';

  it('without an env file: the account keys and the shell come from the tmux side', () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    const command = buildShellLaunchCommand(EXTRA);
    expect(command).toBe(`${head} "\${SHELL:-/bin/sh}" -l`);
    for (const value of sentinelValues) expect(command).not.toContain(value);
  });

  it('with an env file: the local loader, the file as a literal path, and the tmux side\'s $SHELL as $2', () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    const command = buildShellLaunchCommand(EXTRA, ENV_FILE);
    expect(command).toBe(`${head} sh -c ${shQuote(LOADER)} pmux-tab '${ENV_FILE}' "\${SHELL:-/bin/sh}"`);
    for (const value of sentinelValues) expect(command).not.toContain(value);
  });
});

describe('the service-user command, run by sh as tmux runs it', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('the pane gets the tmux side\'s HOME and shell, the tab env from its file, and the file is removed', () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-env-'));
    try {
      const shell = path.join(dir, 'agent-shell');
      fs.writeFileSync(shell, '#!/bin/sh\necho "args=$* home=$HOME user=$USER path=$PATH term=$TERM token=$PMUX_TAB_TOKEN tab=$PMUX_TAB_ID tz=${TZ-unset}"\n', { mode: 0o755 });
      const envFile = path.join(dir, 'tab-env');
      fs.writeFileSync(envFile, 'PMUX_TAB_TOKEN=t-123\n');
      const tmuxSide: NodeJS.ProcessEnv = { HOME: '/home/agent', USER: 'agent', LOGNAME: 'agent', SHELL: shell, PATH: '/usr/bin:/bin', TZ: 'agent-tz', NODE_ENV: 'test' };
      const run = spawnSync('/bin/sh', ['-c', buildShellLaunchCommand(EXTRA, envFile)], { env: tmuxSide, encoding: 'utf-8' });
      expect(run.stderr).toBe('');
      expect(run.stdout.trim()).toBe('args=-l home=/home/agent user=agent path=/usr/bin:/bin:/usr/sbin:/sbin term=xterm-256color token=t-123 tab=tab-A tz=unset');
      expect(fs.existsSync(envFile)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a local pane\'s command in single-user mode is today\'s', () => {
  afterEach(() => vi.unstubAllEnvs());

  const head = 'env -i TMUX="$TMUX" TMUX_PANE="$TMUX_PANE" HOME=\'/srv/server-home\' USER=\'server-user\' '
    + 'LOGNAME=\'server-logname\' SHELL=\'/usr/sbin/nologin\' PATH=\'/usr/bin:/bin:/usr/sbin:/sbin\' TERM=\'xterm-256color\' '
    + 'COLORTERM=\'truecolor\' LANG=\'server-lang\' TMPDIR=\'/srv/server-tmp\' SSH_AUTH_SOCK=\'/srv/server-agent.sock\' '
    + 'SSH_CONNECTION=\'server-ssh-connection\' SSH_TTY=\'/dev/server-tty\' DISPLAY=\'server-display\' '
    + 'WAYLAND_DISPLAY=\'server-wayland\' XDG_RUNTIME_DIR=\'/run/user/998\' TZ=\'server-tz\' LC_ALL=\'server-lc-all\' '
    + 'PMUX_TAB_ID=\'tab-A\' PMUX_WORKSPACE_ID=\'ws-a\'';

  it('the server\'s own account values and shell, without and with an env file', () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    expect(buildShellLaunchCommand(EXTRA)).toBe(`${head} '/usr/sbin/nologin' -l`);
    expect(buildShellLaunchCommand(EXTRA, ENV_FILE)).toBe(`${head} sh -c ${shQuote(LOADER)} pmux-tab '${ENV_FILE}' '/usr/sbin/nologin'`);
  });
});
