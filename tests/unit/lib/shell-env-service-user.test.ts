import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const SERVER_ENV = vi.hoisted((): Record<string, string | undefined> => ({}));
vi.mock('@/lib/pristine-env', () => ({ PRISTINE_ENV: SERVER_ENV }));

/** later_tab_node_compile_cache: the agents' home, as homes.ts would read it (the user's passwd entry in service-user mode). */
const AGENT_HOME = vi.hoisted(() => ({ value: '/home/agent' as string | Error }));
vi.mock('@/lib/homes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/homes')>()),
  agentHome: () => {
    if (AGENT_HOME.value instanceof Error) throw AGENT_HOME.value;
    return AGENT_HOME.value;
  },
}));

const { buildShellLaunchCommand, LOCAL_ENV_FILE_MISSING_LINE } = await import('@/lib/shell-env');

const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const LOADER = `if [ -f "$1" ]; then set -a; . "$1"; set +a; rm -f "$1"; else echo ${shQuote(LOCAL_ENV_FILE_MISSING_LINE)} >&2; fi; exec "$2" -l`;
const ENV_FILE = '/home/agent/.purplemux/tab-env/pt-ws-a-p-tab-A';
const EXTRA = { PMUX_TAB_ID: 'tab-A', PMUX_WORKSPACE_ID: 'ws-a' };

const sentinelValues = Object.values(SENTINEL);

beforeEach(() => {
  for (const key of Object.keys(SERVER_ENV)) delete SERVER_ENV[key];
  Object.assign(SERVER_ENV, SENTINEL);
  AGENT_HOME.value = '/home/agent';
});

/** The test's own copy of the backslash-free quoting: each `'` is `'"'"'`. */
const plainQuote = (s: string): string => `'${s.replace(/['\\]/g, (c) => (c === "'" ? `'"'"'` : `'\\\\'`))}'`;

/**
 * A default shell that quotes as fish does (a backslash before `'` or `\` inside single quotes is an escape) and has
 * no `${...}` form (#170 r1 finding 1). It splits `-c <string>` into words and execs them; `$NAME` expands.
 */
const FAKE_DEFAULT_SHELL = String.raw`#!/usr/bin/env python3
import os, sys
if len(sys.argv) != 3 or sys.argv[1] != '-c':
    sys.exit('fake shell: only -c <string>')
s = sys.argv[2]
words, cur, inword, i = [], '', False, 0
def name_at(j):
    k = j
    while k < len(s) and (s[k].isalnum() or s[k] == '_'):
        k += 1
    return s[j:k], k
while i < len(s):
    c = s[i]
    if c == "'":
        i, inword = i + 1, True
        while s[i] != "'":
            if s[i] == '\\' and s[i + 1] in "'\\":
                i += 1
            cur, i = cur + s[i], i + 1
        i += 1
    elif c == '"':
        i, inword = i + 1, True
        while s[i] != '"':
            if s[i] == '$':
                if s[i + 1] == '{':
                    sys.exit('fake shell: the brace form is not one of this shell')
                name, i = name_at(i + 1)
                cur += os.environ.get(name, '')
                continue
            if s[i] == '\\':
                i += 1
            cur, i = cur + s[i], i + 1
        i += 1
    elif c == '$':
        if s[i + 1] == '{':
            sys.exit('fake shell: the brace form is not one of this shell')
        name, i = name_at(i + 1)
        cur, inword = cur + os.environ.get(name, ''), True
    elif c == '\\':
        cur, inword, i = cur + s[i + 1], True, i + 2
    elif c == ' ':
        if inword:
            words.append(cur)
        cur, inword, i = '', False, i + 1
    else:
        cur, inword, i = cur + c, True, i + 1
if inword:
    words.append(cur)
os.execvp(words[0], words)
`;

describe('a local pane\'s command in service-user mode', () => {
  afterEach(() => vi.unstubAllEnvs());

  const head = 'env -i TMUX="$TMUX" TMUX_PANE="$TMUX_PANE" HOME="$HOME" USER="$USER" LOGNAME="$LOGNAME" SHELL="$SHELL" '
    + 'LANG="$LANG" XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" PATH=\'/usr/bin:/bin:/usr/sbin:/sbin\' TERM=\'xterm-256color\' '
    + 'COLORTERM=\'truecolor\' NODE_COMPILE_CACHE=\'/home/agent/.cache/node-compile-cache\' PMUX_TAB_ID=\'tab-A\' PMUX_WORKSPACE_ID=\'ws-a\'';

  it('without an env file: one /bin/sh -c word; the account keys and the shell come from the tmux side', () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    const command = buildShellLaunchCommand(EXTRA);
    expect(command).toBe(`/bin/sh -c ${plainQuote(`${head} "\${SHELL:-/bin/sh}" -l`)}`);
    for (const value of sentinelValues) expect(command).not.toContain(value);
    expect(command).not.toContain('\\');
  });

  it('with an env file: the local loader, the file as a literal path, and the tmux side\'s $SHELL as $2', () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    const command = buildShellLaunchCommand(EXTRA, ENV_FILE);
    const inner = `${head} sh -c ${plainQuote(LOADER)} pmux-tab '${ENV_FILE}' "\${SHELL:-/bin/sh}"`;
    expect(command).toBe(`/bin/sh -c ${plainQuote(inner)}`);
    for (const value of sentinelValues) expect(command).not.toContain(value);
    expect(command).not.toContain('\\');
  });
});

describe('the service-user command, run as tmux runs it: through the default shell', () => {
  afterEach(() => vi.unstubAllEnvs());

  const expected = (odd: string): string => 'args=-l home=/home/agent user=agent path=/usr/bin:/bin:/usr/sbin:/sbin '
    + `term=xterm-256color token=t-123 tab=tab-A odd=${odd} tz=unset`;

  const runThrough = (defaultShell: (dir: string) => string, odd = 'a\'b\\c"d') => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-env-'));
    try {
      const shell = path.join(dir, 'agent-shell');
      fs.writeFileSync(shell, '#!/bin/sh\nprintf \'%s\\n\' "args=$* home=$HOME user=$USER path=$PATH term=$TERM token=$PMUX_TAB_TOKEN tab=$PMUX_TAB_ID odd=$PMUX_ODD tz=${TZ-unset}"\n', { mode: 0o755 });
      const envFile = path.join(dir, 'tab-env');
      fs.writeFileSync(envFile, 'PMUX_TAB_TOKEN=t-123\n');
      const tmuxSide: NodeJS.ProcessEnv = { HOME: '/home/agent', USER: 'agent', LOGNAME: 'agent', SHELL: shell, PATH: '/usr/bin:/bin', TZ: 'agent-tz', NODE_ENV: 'test' };
      const command = buildShellLaunchCommand({ ...EXTRA, PMUX_ODD: odd }, envFile);
      const run = spawnSync(defaultShell(dir), ['-c', command], { env: tmuxSide, encoding: 'utf-8' });
      return { run, removed: !fs.existsSync(envFile) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const fake = (dir: string): string => {
    const file = path.join(dir, 'fish-like');
    fs.writeFileSync(file, FAKE_DEFAULT_SHELL, { mode: 0o755 });
    return file;
  };

  it('a POSIX default shell: the pane gets the tmux side\'s HOME and shell, the tab env from its file, and the file is removed', () => {
    const { run, removed } = runThrough(() => '/bin/sh');
    expect(run.stderr).toBe('');
    expect(run.stdout.trim()).toBe(expected('a\'b\\c"d'));
    expect(removed).toBe(true);
  });

  it('a default shell with no ${...} form and fish\'s quoting starts the same pane', () => {
    const { run, removed } = runThrough(fake);
    expect(run.stderr).toBe('');
    expect(run.stdout.trim()).toBe(expected('a\'b\\c"d'));
    expect(removed).toBe(true);
  });

  // #170 r2: a value's own backslash, at the end, before a quote, and doubled, reaches the pane as it is.
  it.each([['a\\'], ['x\\\'y'], ['a\\\\b']])('the value %s reaches the pane unchanged through /bin/sh and the fish-like shell', (odd) => {
    for (const shell of [() => '/bin/sh', fake]) {
      const { run, removed } = runThrough(shell, odd);
      expect(run.stderr).toBe('');
      expect(run.stdout.trim()).toBe(expected(odd));
      expect(removed).toBe(true);
    }
  });

  it('a value with a newline is refused with a reason', () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    expect(() => buildShellLaunchCommand({ ...EXTRA, PMUX_ODD: 'a\nb' })).toThrow('holds a newline');
  });

  it('that fake shell refuses the command unwrapped: the wrap is what makes it parse', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pane-env-'));
    try {
      const run = spawnSync(fake(dir), ['-c', `env -i HOME="$HOME" "\${SHELL:-/bin/sh}" -l`], { encoding: 'utf-8' });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('the brace form is not one of this shell');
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
    + 'NODE_COMPILE_CACHE=\'/srv/server-home/.cache/node-compile-cache\' PMUX_TAB_ID=\'tab-A\' PMUX_WORKSPACE_ID=\'ws-a\'';

  it('the server\'s own account values and shell, without and with an env file', () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    AGENT_HOME.value = '/srv/server-home';
    expect(buildShellLaunchCommand(EXTRA)).toBe(`${head} '/usr/sbin/nologin' -l`);
    expect(buildShellLaunchCommand(EXTRA, ENV_FILE)).toBe(`${head} sh -c ${shQuote(LOADER)} pmux-tab '${ENV_FILE}' '/usr/sbin/nologin'`);
  });
});

describe('Node\'s compile cache is on disk in the agents\' home, never in /tmp (later_tab_node_compile_cache)', () => {
  afterEach(() => vi.unstubAllEnvs());

  /** The values the command names; a service-user command quotes its inner word again (`'` is `'"'"'` there). */
  const cacheOf = (command: string): string[] => [...command.replaceAll(`'"'"'`, "'").matchAll(/NODE_COMPILE_CACHE='([^']*)'/g)].map((m) => m[1]);

  it('single-user mode: the server\'s home (agentHome), with and without an env file', () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    AGENT_HOME.value = '/srv/server-home';
    expect(cacheOf(buildShellLaunchCommand(EXTRA))).toEqual(['/srv/server-home/.cache/node-compile-cache']);
    expect(cacheOf(buildShellLaunchCommand(EXTRA, ENV_FILE))).toEqual(['/srv/server-home/.cache/node-compile-cache']);
  });

  it('single-user mode: a value the server already has is kept, never replaced', () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    SERVER_ENV.NODE_COMPILE_CACHE = '/srv/own-cache';
    expect(cacheOf(buildShellLaunchCommand(EXTRA))).toEqual(['/srv/own-cache']);
  });

  it('single-user mode: an empty value is no value, so the pane gets the home folder', () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    AGENT_HOME.value = '/srv/server-home';
    SERVER_ENV.NODE_COMPILE_CACHE = '';
    expect(cacheOf(buildShellLaunchCommand(EXTRA))).toEqual(['/srv/server-home/.cache/node-compile-cache']);
  });

  it('service-user mode: the agents\' home, never the server\'s value or its home', () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    SERVER_ENV.NODE_COMPILE_CACHE = '/srv/own-cache';
    const command = buildShellLaunchCommand(EXTRA, ENV_FILE);
    expect(cacheOf(command)).toEqual(['/home/agent/.cache/node-compile-cache']);
    expect(command).not.toContain('/srv/');
  });

  it('a value the tab env names wins: the server\'s list never overrides the caller', () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    expect(cacheOf(buildShellLaunchCommand({ ...EXTRA, NODE_COMPILE_CACHE: '/srv/tab-cache' }))).toEqual(['/srv/tab-cache']);
  });

  it('an agents\' home that cannot be read costs the variable, never the pane', () => {
    for (const user of ['', 'agent']) {
      vi.stubEnv('PMUX_AGENT_USER', user);
      AGENT_HOME.value = new Error('passwd unreadable');
      const command = buildShellLaunchCommand(EXTRA, ENV_FILE);
      expect(cacheOf(command)).toEqual([]);
      expect(command).toContain('pmux-tab');
    }
  });

  it('the pane\'s shell gets it: the service-user command run through sh', () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    const command = buildShellLaunchCommand({}).replace('"${SHELL:-/bin/sh}" -l', '/usr/bin/env');
    const tmuxSide: NodeJS.ProcessEnv = { HOME: '/home/agent', PATH: '/usr/bin:/bin', NODE_ENV: 'test' };
    const run = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf-8', env: tmuxSide });
    expect(run.stdout.split('\n')).toContain('NODE_COMPILE_CACHE=/home/agent/.cache/node-compile-cache');
  });
});
