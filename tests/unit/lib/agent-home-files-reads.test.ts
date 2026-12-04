import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentFiles } from '@/lib/agent-side/types';

// S5b2-2d (home files): the claude credentials and the statusline settings are read through the agent side; an absent
// file is none, an unreadable one is unknown (never none). The server's own port and rate-limit cache are never read
// from the agents' home.

const mockHome = vi.hoisted(() => ({ value: '' }));
const workspaces = vi.hoisted(() => ({ dirs: [] as string[] }));
const warn = vi.hoisted(() => vi.fn());

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/workspace-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workspace-store')>()),
  getWorkspaces: vi.fn(async () => ({ workspaces: [{ id: 'ws-1', name: 'w', directories: workspaces.dirs }] })),
}));

const ROOT = path.resolve(__dirname, '../../..');

const writeFile = async (file: string, content: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
};

const sideFiles = async (): Promise<IAgentFiles> => (await import('@/lib/agent-side')).agentSide().files;

/** The agent side's tail fails with `code` for `target` only. */
const failTail = async (target: string, code: string) => {
  const files = await sideFiles();
  const real = files.tail.bind(files);
  return vi.spyOn(files, 'tail').mockImplementation(async (file, request) => {
    if (file === target) throw Object.assign(new Error(code), { code });
    return real(file, request);
  });
};

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-home-files-'));
  workspaces.dirs = [];
  warn.mockClear();
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

describe('the server port (server-port)', () => {
  it('is PORT, else 8022: a port file in the agents\' home is theirs, never read by the server', async () => {
    await writeFile(path.join(mockHome.value, '.purplemux', 'port'), '9123\n');
    const { readServerPort } = await import('@/lib/server-port');
    vi.stubEnv('PORT', '8444');
    expect(readServerPort()).toBe(8444);
    vi.stubEnv('PORT', '');
    expect(readServerPort()).toBe(8022);
    vi.stubEnv('PORT', 'x1');
    expect(readServerPort()).toBe(8022);
  });
});

describe('the claude credentials (claude-usage-poller)', () => {
  const credentials = () => path.join(mockHome.value, '.claude', '.credentials.json');

  it('reads the token through the agent side; an absent file, or one with no token, is none', async () => {
    const { readClaudeCredentials } = await import('@/lib/claude-usage-poller');
    expect(await readClaudeCredentials()).toEqual({ kind: 'none' });
    await writeFile(credentials(), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-1' } }));
    const tail = vi.spyOn(await sideFiles(), 'tail');
    expect(await readClaudeCredentials()).toEqual({ kind: 'token', token: 'tok-1' });
    expect(tail.mock.calls.map(([file]) => file)).toEqual([credentials()]);
    await writeFile(credentials(), JSON.stringify({ claudeAiOauth: {} }));
    expect(await readClaudeCredentials()).toEqual({ kind: 'none' });
    await writeFile(credentials(), '{ not json');
    expect(await readClaudeCredentials()).toEqual({ kind: 'none' });
  });

  it('a refused read, or an agent side that is down, is unreadable, never none; the poll then fetches nothing', async () => {
    await writeFile(credentials(), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-1' } }));
    const { readClaudeCredentials, pollClaudeUsageOnce } = await import('@/lib/claude-usage-poller');
    const tail = await failTail(credentials(), 'EACCES');
    expect(await readClaudeCredentials()).toEqual({ kind: 'unreadable', code: 'EACCES' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(await pollClaudeUsageOnce()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith({ code: 'EACCES' }, 'claude credentials unreadable: no usage poll until they are readable');
    tail.mockRestore();
    vi.spyOn(await sideFiles(), 'tail').mockRejectedValue(Object.assign(new Error('no agent side'), { code: 'ENOAGENTSIDE' }));
    expect(await readClaudeCredentials()).toEqual({ kind: 'unreadable', code: 'ENOAGENTSIDE' });
  });

  it('refuses a credentials file that is a link out of the agent home', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-cred-outside-'));
    try {
      await writeFile(path.join(outside, 'c.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'stolen' } }));
      await fs.mkdir(path.dirname(credentials()), { recursive: true });
      await fs.symlink(path.join(outside, 'c.json'), credentials());
      const { readClaudeCredentials } = await import('@/lib/claude-usage-poller');
      expect(await readClaudeCredentials()).toMatchObject({ kind: 'unreadable' });
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});

describe('the statusline settings (statusline route)', () => {
  const userSettings = () => path.join(mockHome.value, '.claude', 'settings.json');
  const project = () => path.join(mockHome.value, 'repo');
  const projectSettings = (name = 'settings.json') => path.join(project(), '.claude', name);
  const command = (cmd: string) => JSON.stringify({ statusLine: { type: 'command', command: cmd } });
  const read = async () => {
    const { readUserStatusLineCommand } = await import('@/pages/api/status/statusline');
    return readUserStatusLineCommand({ workspace: { project_dir: project() } });
  };

  beforeEach(async () => {
    await fs.mkdir(project(), { recursive: true });
    workspaces.dirs = [project()];
  });

  it('reads in order through the agent side: the project\'s local settings, its settings, then the user\'s', async () => {
    expect(await read()).toBeNull();
    await writeFile(userSettings(), command('user-cmd'));
    const tail = vi.spyOn(await sideFiles(), 'tail');
    expect(await read()).toBe('user-cmd');
    expect(tail.mock.calls.map(([file]) => file)).toEqual([projectSettings('settings.local.json'), projectSettings(), userSettings()]);
    await writeFile(projectSettings(), command('project-cmd'));
    expect(await read()).toBe('project-cmd');
    await writeFile(projectSettings('settings.local.json'), command('local-cmd'));
    expect(await read()).toBe('local-cmd');
  });

  it('a file that names no command, or does not parse, passes to the next one', async () => {
    await writeFile(userSettings(), command('user-cmd'));
    await writeFile(projectSettings('settings.local.json'), '{ not json');
    await writeFile(projectSettings(), JSON.stringify({ model: 'x' }));
    expect(await read()).toBe('user-cmd');
  });

  it('a refused file stops the search: the command is unknown, so no later file names it', async () => {
    await writeFile(userSettings(), command('user-cmd'));
    await writeFile(projectSettings(), command('project-cmd'));
    await failTail(projectSettings(), 'EACCES');
    const { StatusLineSettingsUnreadableError } = await import('@/pages/api/status/statusline');
    await expect(read()).rejects.toBeInstanceOf(StatusLineSettingsUnreadableError);
    await expect(read()).rejects.toMatchObject({ file: projectSettings(), code: 'EACCES' });
  });

  it('an agent side that is down stops the search too', async () => {
    await writeFile(userSettings(), command('user-cmd'));
    vi.spyOn(await sideFiles(), 'tail').mockRejectedValue(Object.assign(new Error('no agent side'), { code: 'ENOAGENTSIDE' }));
    await expect(read()).rejects.toMatchObject({ file: projectSettings('settings.local.json'), code: 'ENOAGENTSIDE' });
  });

  it('a refused user settings file is unknown too, never no command', async () => {
    await writeFile(userSettings(), command('user-cmd'));
    await failTail(userSettings(), 'EIO');
    await expect(read()).rejects.toMatchObject({ code: 'EIO' });
  });
});

describe('linked settings and credentials (#180 r1: a dotfile manager links them)', () => {
  const claude = () => path.join(mockHome.value, '.claude');
  const userSettings = () => path.join(claude(), 'settings.json');
  const credentials = () => path.join(claude(), '.credentials.json');
  const project = () => path.join(mockHome.value, 'repo');
  const projectSettings = (name = 'settings.json') => path.join(project(), '.claude', name);
  const command = (cmd: string) => JSON.stringify({ statusLine: { type: 'command', command: cmd } });
  const read = async (projectDir = project()) => {
    const { readUserStatusLineCommand } = await import('@/pages/api/status/statusline');
    return readUserStatusLineCommand({ workspace: { project_dir: projectDir } });
  };
  const LINK_OUT = /outside the agent home .*Keep the file, or the target of its link, inside the agent home/;
  const outsideDirs: string[] = [];
  const outside = async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-link-out-'));
    outsideDirs.push(dir);
    return dir;
  };

  beforeEach(async () => {
    await fs.mkdir(project(), { recursive: true });
    workspaces.dirs = [project()];
  });

  afterEach(async () => {
    for (const dir of outsideDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
  });

  it('a settings file linked to a file inside the agent home is read', async () => {
    const target = path.join(mockHome.value, 'dotfiles', 'claude-settings.json');
    await writeFile(target, command('user-cmd'));
    await fs.mkdir(claude(), { recursive: true });
    await fs.symlink(target, userSettings());
    expect(await read()).toBe('user-cmd');
  });

  it('a settings file linked out of the agent home is refused, with one line that names the cause and the remedy', async () => {
    const target = path.join(await outside(), 'settings.json');
    await writeFile(target, command('foreign-cmd'));
    await fs.mkdir(claude(), { recursive: true });
    await fs.symlink(target, userSettings());
    await expect(read()).rejects.toMatchObject({ name: 'StatusLineSettingsUnreadableError', file: userSettings(), code: 'path-outside-root' });
    await expect(read()).rejects.toMatchObject({ code: 'path-outside-root' });
    const lines = warn.mock.calls.filter(([, message]) => LINK_OUT.test(String(message)));
    expect(lines).toEqual([[{ file: userSettings(), code: 'path-outside-root' }, expect.stringMatching(LINK_OUT)]]);
  });

  it('a refused settings file whose stat then fails is unreadable, never absent', async () => {
    const target = path.join(await outside(), 'settings.json');
    await writeFile(target, command('foreign-cmd'));
    await fs.mkdir(claude(), { recursive: true });
    await fs.symlink(target, userSettings());
    const files = await sideFiles();
    vi.spyOn(files, 'stat').mockRejectedValue(Object.assign(new Error('EIO'), { code: 'EIO' }));
    await expect(read()).rejects.toMatchObject({ file: userSettings(), code: 'EIO' });
  });

  it('a settings file linked into the server\'s state is refused', async () => {
    const target = path.join(mockHome.value, '.purplemux', 'other.json');
    await writeFile(target, command('state-cmd'));
    await fs.mkdir(claude(), { recursive: true });
    await fs.symlink(target, userSettings());
    await expect(read()).rejects.toMatchObject({ code: 'path-outside-root' });
  });

  it('a link with no target is absent', async () => {
    await fs.mkdir(claude(), { recursive: true });
    await fs.symlink(path.join(mockHome.value, 'dotfiles', 'gone.json'), userSettings());
    expect(await read()).toBeNull();
  });

  it('~/.claude linked out of the agent home: the settings and the credentials are refused, never absent', async () => {
    const away = await outside();
    await writeFile(path.join(away, 'settings.json'), command('foreign-cmd'));
    await writeFile(path.join(away, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-away' } }));
    await fs.symlink(away, claude());
    await expect(read()).rejects.toMatchObject({ file: userSettings(), code: 'path-outside-root' });
    expect(warn.mock.calls.filter(([, message]) => LINK_OUT.test(String(message)))).toHaveLength(1);
    const { readClaudeCredentials } = await import('@/lib/claude-usage-poller');
    expect(await readClaudeCredentials()).toEqual({ kind: 'unreadable', code: 'path-outside-root' });
  });

  it('a link into the home is refused when it sits in a ~/.claude that links out (the link must sit in its place)', async () => {
    const target = path.join(mockHome.value, 'dotfiles', 'claude-settings.json');
    await writeFile(target, command('user-cmd'));
    const away = await outside();
    await fs.symlink(target, path.join(away, 'settings.json'));
    await fs.symlink(away, claude());
    await expect(read()).rejects.toMatchObject({ file: userSettings(), code: 'path-outside-root' });
  });

  it('~/.claude linked to a folder inside the agent home reads as before', async () => {
    const dotfiles = path.join(mockHome.value, 'dotfiles', 'claude');
    await writeFile(path.join(dotfiles, 'settings.json'), command('user-cmd'));
    await fs.symlink(dotfiles, claude());
    expect(await read()).toBe('user-cmd');
  });

  it('credentials linked inside the home are read; linked out of it, or into the server\'s state, are unreadable', async () => {
    const { readClaudeCredentials } = await import('@/lib/claude-usage-poller');
    const inHome = path.join(mockHome.value, 'dotfiles', 'creds.json');
    await writeFile(inHome, JSON.stringify({ claudeAiOauth: { accessToken: 'tok-home' } }));
    await fs.mkdir(claude(), { recursive: true });
    await fs.symlink(inHome, credentials());
    expect(await readClaudeCredentials()).toEqual({ kind: 'token', token: 'tok-home' });
    await fs.rm(credentials());
    const state = path.join(mockHome.value, '.purplemux', 'creds.json');
    await writeFile(state, JSON.stringify({ claudeAiOauth: { accessToken: 'tok-state' } }));
    await fs.symlink(state, credentials());
    expect(await readClaudeCredentials()).toEqual({ kind: 'unreadable', code: 'path-outside-root' });
  });

  it('a project settings file linked inside the home is read; linked out of it stops the search', async () => {
    const inHome = path.join(mockHome.value, 'dotfiles', 'project.json');
    await writeFile(inHome, command('project-cmd'));
    await writeFile(userSettings(), command('user-cmd'));
    await fs.mkdir(path.dirname(projectSettings()), { recursive: true });
    await fs.symlink(inHome, projectSettings());
    expect(await read()).toBe('project-cmd');
    const target = path.join(await outside(), 'project.json');
    await writeFile(target, command('foreign-cmd'));
    await fs.symlink(target, projectSettings('settings.local.json'));
    await expect(read()).rejects.toMatchObject({ file: projectSettings('settings.local.json'), code: 'path-outside-root' });
  });

  it('a folder in place of a settings file is absent: the next file is read', async () => {
    await fs.mkdir(projectSettings('settings.local.json'), { recursive: true });
    await writeFile(projectSettings(), command('project-cmd'));
    expect(await read()).toBe('project-cmd');
    await fs.rm(projectSettings(), { force: true });
    await writeFile(userSettings(), command('user-cmd'));
    expect(await read()).toBe('user-cmd');
  });

  it('a project whose settings folder cannot be read stops the search, never the user\'s command', async () => {
    await writeFile(userSettings(), command('user-cmd'));
    const dir = path.dirname(projectSettings());
    await fs.mkdir(dir, { recursive: true });
    await fs.chmod(dir, 0o000);
    try {
      await expect(read()).rejects.toMatchObject({ file: projectSettings('settings.local.json'), code: 'EACCES' });
    } finally {
      await fs.chmod(dir, 0o755);
    }
  });

  it('a project reached through a link is read in the workspace directory that holds its real path', async () => {
    const other = path.join(mockHome.value, 'other');
    await fs.mkdir(other, { recursive: true });
    workspaces.dirs = [other, project()];
    await writeFile(projectSettings(), command('project-cmd'));
    const alias = path.join(mockHome.value, 'alias');
    await fs.symlink(project(), alias);
    expect(await read(alias)).toBe('project-cmd');
  });

  it('a project outside every workspace directory is not read, and the user\'s command runs', async () => {
    const away = await outside();
    await writeFile(path.join(away, '.claude', 'settings.json'), command('foreign-cmd'));
    await writeFile(userSettings(), command('user-cmd'));
    expect(await read(away)).toBe('user-cmd');
  });

  it('a refusal is logged once per file: another tab\'s clean read does not log it again', async () => {
    const other = path.join(mockHome.value, 'other');
    await fs.mkdir(other, { recursive: true });
    workspaces.dirs = [project(), other];
    await writeFile(userSettings(), command('user-cmd'));
    await writeFile(projectSettings(), command('project-cmd'));
    await failTail(projectSettings(), 'EIO');
    const refusals = () => warn.mock.calls.filter(([fields]) => (fields as { file?: string }).file === projectSettings());
    await expect(read()).rejects.toMatchObject({ code: 'EIO' });
    expect(await read(other)).toBe('user-cmd');
    await expect(read()).rejects.toMatchObject({ code: 'EIO' });
    expect(refusals()).toHaveLength(1);
  });
});

describe('the unreadable credentials log (#180 r1 (6))', () => {
  it('logs once per run of unreadable rounds, and again after a readable round', async () => {
    const credentials = path.join(mockHome.value, '.claude', '.credentials.json');
    await writeFile(credentials, JSON.stringify({ claudeAiOauth: {} }));
    const { pollClaudeUsageOnce } = await import('@/lib/claude-usage-poller');
    const lines = () => warn.mock.calls.filter(([, message]) => String(message).startsWith('claude credentials'));
    const tail = await failTail(credentials, 'EACCES');
    await pollClaudeUsageOnce();
    await pollClaudeUsageOnce();
    expect(lines()).toHaveLength(1);
    tail.mockRestore();
    expect(await pollClaudeUsageOnce()).toBe(false);
    await failTail(credentials, 'EACCES');
    await pollClaudeUsageOnce();
    expect(lines()).toHaveLength(2);
  });
});

describe('no agent reads the rate-limit cache (S5b2-2d ruling)', () => {
  const sources = async (dir: string): Promise<string[]> => {
    const out: string[] = [];
    for (const entry of await fs.readdir(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...await sources(rel));
      else if (/\.(ts|tsx|js|cjs|mjs|sh)$/.test(entry.name)) out.push(rel);
    }
    return out;
  };

  it('only the cache module names the file: no agent-side code, script template or bin/ script does', async () => {
    const files = [...await sources('src'), ...await sources('bin'), ...await sources('scripts')];
    const naming: string[] = [];
    for (const file of files) {
      const text = await fs.readFile(path.join(ROOT, file), 'utf-8');
      if (text.includes('rate-limits.json') || /\bRATE_LIMITS_FILE\b/.test(text)) naming.push(file);
    }
    expect(naming).toEqual(['src/lib/rate-limits-cache.ts']);
  });
});
