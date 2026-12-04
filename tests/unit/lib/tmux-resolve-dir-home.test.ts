import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRISTINE_ENV } from '@/lib/pristine-env';

// later_S8a4_notes item (2): a tab cwd that no longer exists falls back to a home. The pane starts on the agent side,
// so in service-user mode that home is the agents', never the server's own HOME.

const state = vi.hoisted(() => ({ dirs: new Set<string>(), down: '', agentHome: (): string => '/home/agent' }));

vi.mock('@/lib/agent-side', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent-side')>()),
  agentSide: () => ({
    files: {
      stat: async (p: string) => {
        if (state.down) throw Object.assign(new Error('the agent side is down'), { code: state.down });
        if (!state.dirs.has(p)) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        return { kind: 'dir' };
      },
    },
  }),
}));

vi.mock('@/lib/homes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/homes')>()),
  agentHome: () => state.agentHome(),
}));

const { resolveExistingDir } = await import('@/lib/tmux');

describe('resolveExistingDir: the fallback home', () => {
  beforeEach(() => {
    state.dirs = new Set(['/', '/work']);
    state.down = '';
    state.agentHome = () => '/home/agent';
  });
  afterEach(() => vi.unstubAllEnvs());

  it('an existing cwd, or its nearest existing parent, is kept in every mode', async () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    expect(await resolveExistingDir('/work')).toBe('/work');
    expect(await resolveExistingDir('/work/gone/deeper')).toBe('/work');
  });

  it('in service-user mode, no cwd and a lost cwd fall back to the agents\' home', async () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    state.dirs = new Set();
    expect(await resolveExistingDir()).toBe('/home/agent');
    expect(await resolveExistingDir('/gone/x')).toBe('/home/agent');
    expect(PRISTINE_ENV.HOME).not.toBe('/home/agent');
  });

  it('in service-user mode, an agent home that cannot be resolved refuses rather than name the server\'s home', async () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    state.agentHome = () => {
      throw new Error('PMUX_AGENT_USER=agent names no user with a home on this host');
    };
    await expect(resolveExistingDir()).rejects.toThrow('names no user');
    // The home is read only when it is needed: an existing cwd still resolves.
    expect(await resolveExistingDir('/work/gone')).toBe('/work');
  });

  it.each(['ENOAGENTSIDE', 'ERUNNERDOWN', 'ERUNNERLOST'])('an agent side that is down (%s) is no answer: it rethrows, never a home (#170 r1 nit 4)', async (code) => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    state.down = code;
    await expect(resolveExistingDir('/work/x')).rejects.toMatchObject({ code });
  });

  it('in single-user mode the fallback is the server\'s HOME, as before', async () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    state.dirs = new Set();
    expect(await resolveExistingDir()).toBe(PRISTINE_ENV.HOME || '/');
    expect(await resolveExistingDir('/gone/x')).toBe(PRISTINE_ENV.HOME || '/');
  });
});
