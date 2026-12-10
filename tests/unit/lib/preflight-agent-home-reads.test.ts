import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentFiles } from '@/lib/agent-side/types';
import type { IAgentPreflight, IAgentProvider } from '@/lib/providers/types';
import type { IRuntimePreflightResult } from '@/types/preflight';

// S5b2-2d part 4 (the 2d-4 consult ruling): the claude, grok and codex preflight read the agents' home through the agent
// side. A check the side could not read is unknown (loggedIn null, `unread` names it): a launch answers read-failed and
// the page shows the failed preflight, never "not installed", "not logged in", an install or a PATH fix.

const mockHome = vi.hoisted(() => ({ value: '' }));
const cmd = vi.hoisted(() => ({ ok: new Set<string>(), which: '' }));

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/preflight', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/preflight')>()),
  getShellPath: async () => '/usr/bin:/bin',
}));
// `<tool> --version` answers only for the tools in cmd.ok; `which` answers cmd.which.
vi.mock('@/lib/child-process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/child-process')>()),
  execFile: (file: string, args: string[], _options: unknown, callback: (error: Error | null, out?: { stdout: string; stderr: string }) => void) => {
    if (file === 'which') {
      if (cmd.which) callback(null, { stdout: `${cmd.which}\n`, stderr: '' });
      else callback(Object.assign(new Error('no'), { code: 1 }));
      return;
    }
    if (cmd.ok.has(file) && args[0] === '--version') callback(null, { stdout: `${file} 1.2.3\n`, stderr: '' });
    else callback(Object.assign(new Error(`no ${file}`), { code: 'ENOENT' }));
  },
}));

const sideFiles = async (): Promise<IAgentFiles> => (await import('@/lib/agent-side')).agentSide().files;
const failStat = async (file: string, code: string) => {
  const files = await sideFiles();
  const real = files.stat.bind(files);
  return vi.spyOn(files, 'stat').mockImplementation((async (target: string, options?: { follow?: boolean }) => {
    if (target === file) throw Object.assign(new Error(code), { code });
    return real(target, options);
  }) as never);
};
const touch = async (file: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '');
};
const home = (...parts: string[]) => path.join(mockHome.value, ...parts);

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-preflight-'));
  cmd.ok.clear();
  cmd.which = '';
  delete process.env.XAI_API_KEY;
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.XAI_API_KEY;
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

describe('the claude preflight', () => {
  const preflight = async () => (await import('@/lib/providers/claude/preflight')).runClaudePreflight();

  it('not installed and no known binary is not installed and not logged in, with nothing unread', async () => {
    expect(await preflight()).toEqual({ installed: false, version: null, binaryPath: null, loggedIn: false });
  });

  it('a known binary and ~/.claude are found through the agent side', async () => {
    await touch(home('.local', 'bin', 'claude'));
    await fs.mkdir(home('.claude'));
    const stat = vi.spyOn(await sideFiles(), 'stat');
    expect(await preflight()).toEqual({ installed: false, version: null, binaryPath: home('.local', 'bin'), loggedIn: true });
    expect(stat.mock.calls.map(([file]) => file)).toEqual([home('.local', 'bin', 'claude'), home('.claude')]);
  });

  it.each(['EACCES', 'ERUNNERDOWN'])('a binary path the side cannot stat (%s) is unread, never "not installed"', async (code) => {
    await failStat(home('.local', 'bin', 'claude'), code);
    expect(await preflight()).toEqual({ installed: false, version: null, binaryPath: null, loggedIn: null, unread: { check: 'binaryPath', code } });
  });

  it('an installed claude whose ~/.claude the side cannot stat is logged in unknown', async () => {
    cmd.ok.add('claude');
    await failStat(home('.claude'), 'EIO');
    expect(await preflight()).toEqual({ installed: true, version: '1.2.3', binaryPath: null, loggedIn: null, unread: { check: 'loggedIn', code: 'EIO' } });
  });

  it('an installed claude with no ~/.claude is not logged in', async () => {
    cmd.ok.add('claude');
    expect(await preflight()).toEqual({ installed: true, version: '1.2.3', binaryPath: null, loggedIn: false });
  });
});

describe('the grok and codex logins', () => {
  it('grok: auth.json through the agent side; absent is false, unreadable is its code; XAI_API_KEY needs no read', async () => {
    const { checkGrokLogin } = await import('@/lib/providers/grok/preflight');
    const auth = home('.grok', 'auth.json');
    expect(await checkGrokLogin(auth)).toBe(false);
    await touch(auth);
    expect(await checkGrokLogin(auth)).toBe(true);
    const stat = await failStat(auth, 'EACCES');
    expect(await checkGrokLogin(auth)).toEqual({ code: 'EACCES' });
    process.env.XAI_API_KEY = 'invented-key';
    stat.mockClear();
    expect(await checkGrokLogin(auth)).toBe(true);
    expect(stat).not.toHaveBeenCalled();
  });

  it('grok provider: an installed grok whose login is unreadable is loggedIn null with the code', async () => {
    cmd.ok.add('grok');
    cmd.which = '/opt/grok/bin/grok';
    const { GROK_AUTH_PATH } = await import('@/lib/providers/grok/paths');
    await failStat(GROK_AUTH_PATH, 'ENOAGENTSIDE');
    const { grokProvider } = await import('@/lib/providers/grok');
    expect(await grokProvider.preflight()).toMatchObject({ installed: true, loggedIn: null, unread: { check: 'loggedIn', code: 'ENOAGENTSIDE' } });
  });

  it('codex provider: auth.json absent is false, unreadable is null with the code', async () => {
    cmd.ok.add('codex');
    const { codexProvider } = await import('@/lib/providers/codex');
    expect(await codexProvider.preflight()).toMatchObject({ installed: true, loggedIn: false });
    await failStat(home('.codex', 'auth.json'), 'EACCES');
    expect(await codexProvider.preflight()).toMatchObject({ installed: true, loggedIn: null, unread: { check: 'loggedIn', code: 'EACCES' } });
  });

  it('grok: ~/.grok/bin goes first on PATH and nowhere later, so its grok wins and `which` names it', async () => {
    const { withGrokBin, GROK_BIN_DIR } = await import('@/lib/providers/grok/preflight');
    expect(withGrokBin('/usr/bin:/bin')).toBe(`${GROK_BIN_DIR}:/usr/bin:/bin`);
    expect(withGrokBin(`/opt/other:${GROK_BIN_DIR}:/bin`)).toBe(`${GROK_BIN_DIR}:/opt/other:/bin`);
  });

  it('the runtime preflight carries an unread login as null with its code', async () => {
    cmd.ok.add('grok');
    const { GROK_AUTH_PATH } = await import('@/lib/providers/grok/paths');
    await failStat(GROK_AUTH_PATH, 'EACCES');
    // The real module (no getShellPath stub): its providers import it, and a partial mock re-enters that cycle.
    vi.doUnmock('@/lib/preflight');
    const { getRuntimePreflightStatus } = await import('@/lib/preflight');
    const result = await getRuntimePreflightStatus();
    expect(result.grok).toMatchObject({ installed: true, loggedIn: null, unread: { check: 'loggedIn', code: 'EACCES' } });
    expect(result.claude).not.toHaveProperty('unread');
  });

  it('the runtime preflight carries an unread claude binary path, which the install check reads', async () => {
    await failStat(home('.local', 'bin', 'claude'), 'EIO');
    vi.doUnmock('@/lib/preflight');
    const { getRuntimePreflightStatus } = await import('@/lib/preflight');
    const result = await getRuntimePreflightStatus();
    expect(result.claude).toMatchObject({ installed: false, binaryPath: null, loggedIn: null, unread: { check: 'binaryPath', code: 'EIO' } });
    const { agentInstallBlocker } = await import('@/lib/agent-install-blocker');
    expect(agentInstallBlocker(result, 'claude')).toBe('preflight-failed');
  });
});

describe('the launch availability', () => {
  const PROVIDERS = { claude: 'claude-code', grok: 'grok-cli' } as const;
  const availability = async (id: keyof typeof PROVIDERS, status: IAgentPreflight) => {
    const providers = await import('@/lib/providers');
    const real = providers.getProviderByPanelType(PROVIDERS[id]) as IAgentProvider;
    vi.spyOn(real, 'preflight').mockResolvedValue(status);
    const { checkAgentAvailabilityForPanelType, toAgentAvailabilityError } = await import('@/lib/agent-availability');
    const answer = await checkAgentAvailabilityForPanelType(PROVIDERS[id]);
    return { answer, body: answer.ok ? null : toAgentAvailabilityError(answer) };
  };
  const base = { installed: true, version: '1.2.3', binaryPath: null };

  it('grok: an unread login is 503 read-failed with the code; only a login known false is 409 not logged in', async () => {
    const unread = await availability('grok', { ...base, loggedIn: null, unread: { check: 'loggedIn', code: 'EACCES' } });
    expect(unread.answer).toMatchObject({ ok: false, status: 503, code: 'read-failed', readCode: 'EACCES', suggestedCommand: null });
    expect(unread.body).toMatchObject({ error: 'read-failed', code: 'EACCES' });
    const out = await availability('grok', { ...base, loggedIn: false });
    expect(out.answer).toMatchObject({ ok: false, status: 409, code: 'agent-not-logged-in' });
    expect((await availability('grok', { ...base, loggedIn: true })).answer.ok).toBe(true);
  });

  it('claude: an unread binary path is 503 read-failed with no command; an absent one is 409 not installed with the install', async () => {
    const unread = await availability('claude', { ...base, installed: false, loggedIn: null, unread: { check: 'binaryPath', code: 'ERUNNERDOWN' } });
    expect(unread.answer).toMatchObject({ ok: false, status: 503, code: 'read-failed', readCode: 'ERUNNERDOWN', suggestedCommand: null });
    const absent = await availability('claude', { ...base, installed: false, loggedIn: false });
    expect(absent.answer).toMatchObject({ ok: false, status: 409, code: 'agent-not-installed', suggestedCommand: 'claude' });
    expect(absent.body).not.toHaveProperty('code');
  });
});

describe('the install check blocker (agent-install-blocker, read by use-agent-install-check)', () => {
  const tool = { installed: true, version: '1', binaryPath: null };
  const status = (over: Partial<IRuntimePreflightResult>): IRuntimePreflightResult => ({
    tmux: { installed: true, version: '3', compatible: true }, git: { installed: true, version: '2' },
    claude: tool, codex: tool, grok: { ...tool, loggedIn: true }, agy: { ...tool, loggedIn: true }, ...over,
  });

  it('an unread check is a failed preflight, never the log-in, install or PATH prompt', async () => {
    const { agentInstallBlocker } = await import('@/lib/agent-install-blocker');
    expect(agentInstallBlocker(status({ grok: { ...tool, loggedIn: null, unread: { check: 'loggedIn', code: 'EACCES' } } }), 'grok')).toBe('preflight-failed');
    expect(agentInstallBlocker(status({ claude: { ...tool, installed: false, loggedIn: null, unread: { check: 'binaryPath', code: 'EIO' } } }), 'claude')).toBe('preflight-failed');
    expect(agentInstallBlocker(null, 'codex')).toBe('preflight-failed');
  });

  it('a known state keeps its prompt', async () => {
    const { agentInstallBlocker } = await import('@/lib/agent-install-blocker');
    expect(agentInstallBlocker(status({}), 'grok')).toBe('none');
    expect(agentInstallBlocker(status({ grok: { ...tool, loggedIn: false } }), 'grok')).toBe('grok-not-logged-in');
    expect(agentInstallBlocker(status({ grok: { ...tool, installed: false } }), 'grok')).toBe('grok-missing');
    expect(agentInstallBlocker(status({ codex: { ...tool, installed: false } }), 'codex')).toBe('codex-missing');
    expect(agentInstallBlocker(status({ claude: { ...tool, installed: false, binaryPath: '/x/bin' } }), 'claude')).toBe('claude-path');
    expect(agentInstallBlocker(status({ claude: { ...tool, installed: false } }), 'claude')).toBe('claude-install');
    expect(agentInstallBlocker(status({}), 'claude')).toBe('none');
  });
});
