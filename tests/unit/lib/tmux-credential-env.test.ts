import * as rawChildProcess from 'child_process';
import { randomBytes } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { clearAuthCredentials, setAuthCredentials } from '@/lib/auth-secret-holder';
import { CREDENTIAL_ENV_NAMES } from '@/lib/child-env';
import { execFile } from '@/lib/child-process';
import { splitPaneEnv, writeLocalTabEnvFile } from '@/lib/local-tab-env';
import { buildShellLaunchCommand } from '@/lib/shell-env';

// S2 hardening, run for real on a throwaway tmux socket (never the server's own): a tmux server that this process
// starts holds no credential in its global environment, and a pane gets its token from the one-time file, with no
// token on its launch command. Every value here is invented.

const hasTmux = (() => {
  try {
    rawChildProcess.execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return process.platform === 'linux';
  } catch {
    return false;
  }
})();

type TRun = (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
/** Through the agent side, with the bound every caller names (S5a r1 F3). */
const run: TRun = (file, args) => promisify(execFile)(file, args, { timeout: 15_000 });
const rawRun: TRun = (file, args) => promisify(rawChildProcess.execFile)(file, args);
const id = randomBytes(4).toString('hex');
const SOCK = `pmux-s2-test-${id}`;
const CONTROL_SOCK = `pmux-s2-control-${id}`;
const TAB_TOKEN = `invented-tab-token-${id}`;
const WS_TOKEN = `invented-ws-token-${id}`;
const SESSION_KEY = `invented-session-key-${id}-0123456789abcdef`;
const saved = { ...process.env };
let dir = '';

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-s2-'));
  // The credentials are in this process's environment, as when the server starts with them set; the holder has the key.
  Object.assign(process.env, { NEXTAUTH_SECRET: SESSION_KEY, AUTH_PASSWORD: 'scrypt:invented', INIT_PASSWORD: 'invented-init-password', PMUX_TOKEN: WS_TOKEN });
  setAuthCredentials({ passwordHash: 'scrypt:invented', secret: SESSION_KEY });
});

afterAll(async () => {
  for (const sock of [SOCK, CONTROL_SOCK]) await rawRun('tmux', ['-L', sock, 'kill-server']).catch(() => {});
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  clearAuthCredentials();
  fs.rmSync(dir, { recursive: true, force: true });
});

const globalEnv = async (runner: TRun, sock: string): Promise<string> => (await runner('tmux', ['-L', sock, 'show-environment', '-g'])).stdout;

describe.skipIf(!hasTmux)('a tmux server and a pane started by the server', { timeout: 30_000 }, () => {
  it('the control: tmux started with the credentials in its environment does show them (so the check below can see one)', async () => {
    await rawRun('tmux', ['-L', CONTROL_SOCK, '-f', '/dev/null', 'new-session', '-d', '-s', 'control', 'sleep 60']);
    expect(await globalEnv(rawRun, CONTROL_SOCK)).toContain(`NEXTAUTH_SECRET=${SESSION_KEY}`);
  });

  it('show-environment -g holds no credential name or value; the pane gets its token from the one-time file only', async () => {
    const { argv, secret } = splitPaneEnv({ PMUX_TAB_ID: 'tab-s2', PMUX_TAB_TOKEN: TAB_TOKEN, PMUX_TOKEN: WS_TOKEN });
    expect(Object.keys(secret).sort()).toEqual(['PMUX_TAB_TOKEN', 'PMUX_TOKEN']);
    const envFile = await writeLocalTabEnvFile('pt-ws-s2-pane-p1-tab-s2', secret, dir);
    expect(fs.statSync(envFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    const command = buildShellLaunchCommand(argv, envFile);
    await run('tmux', ['-L', SOCK, '-f', '/dev/null', 'new-session', '-d', '-s', 's2', '-x', '80', '-y', '24', command]);

    const shown = await globalEnv(run, SOCK);
    for (const name of CREDENTIAL_ENV_NAMES) expect(shown).not.toMatch(new RegExp(`^-?${name}(=|$)`, 'm'));
    for (const value of [SESSION_KEY, WS_TOKEN, TAB_TOKEN, 'scrypt:invented', 'invented-init-password']) expect(shown).not.toContain(value);

    const started = (await run('tmux', ['-L', SOCK, 'list-panes', '-a', '-F', '#{pane_pid} #{pane_start_command}'])).stdout;
    expect(started).toContain('PMUX_TAB_ID=');
    expect(started).not.toContain('PMUX_TAB_TOKEN=');
    expect(started).not.toContain('PMUX_TOKEN=');
    expect(started).not.toContain(TAB_TOKEN);
    expect(started).not.toContain(WS_TOKEN);

    const panePid = Number(started.trim().split(' ')[0]);
    await vi.waitFor(() => {
      expect(fs.existsSync(envFile)).toBe(false);
      const environ = fs.readFileSync(`/proc/${panePid}/environ`, 'utf-8').split('\0');
      expect(environ).toContain(`PMUX_TAB_TOKEN=${TAB_TOKEN}`);
      expect(environ).toContain('PMUX_TAB_ID=tab-s2');
    }, { timeout: 10_000, interval: 100 });
  });
});
