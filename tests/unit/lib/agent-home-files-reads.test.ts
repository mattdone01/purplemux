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
    expect(warn).toHaveBeenCalledWith({ code: 'EACCES' }, 'claude credentials unreadable: no usage poll this round');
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
