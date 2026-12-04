import { beforeEach, describe, expect, it, vi } from 'vitest';

// The S5d r1 gate: the Scrum Master's coverage check reads this host's session list once. An unknown list (null) is
// no snapshot: each coordinator's own session is asked instead (hasSession). Until part 2, hasSession answers false on
// a runner fault, which refuses the read (403): it fails safe, but the coordinator is not yet told apart from gone.

const fx = vi.hoisted(() => ({
  listSessions: vi.fn(async (): Promise<string[] | null> => []),
  hasSession: vi.fn(async () => true),
}));
const WS = { id: 'ws-root', name: 'Root', directories: [], orchestration: { enabled: true, orchestratorTabId: 'tab-root' } };
const SELECTION = { managerWorkspaceId: 'ws-root', managerTabId: 'tab-root', workspaceIds: ['ws-root'] };

vi.mock('@/lib/tmux', () => ({ listSessions: fx.listSessions, hasSession: fx.hasSession }));
vi.mock('@/lib/workspace-store', () => ({ getWorkspaces: async () => ({ workspaces: [WS] }), getWorkspaceById: async () => WS }));
vi.mock('@/lib/layout-store', () => ({
  readLayoutFile: async () => ({ root: {} }),
  resolveLayoutFile: () => '/nonexistent',
  collectAllTabs: () => [{ id: 'tab-root', sessionName: 'pt-ws-root-pane-1-tab-root' }],
}));
vi.mock('@/lib/tab-token', () => ({
  getTabTokenRecord: () => ({ workspaceId: 'ws-root', sessionName: 'pt-ws-root-pane-1-tab-root' }),
  tabIdentityOf: () => 'launch',
}));
vi.mock('@/lib/portfolio-store', () => ({ getPortfolioStore: () => ({ currentSelection: () => ({ selection: SELECTION }) }) }));
vi.mock('@/lib/mission-control-store', () => ({ getMissionControlStore: vi.fn() }));
vi.mock('@/lib/notes-service', () => ({ getNotesService: vi.fn() }));
vi.mock('@/lib/notes-store', () => ({ NOTE_BODY_MAX_BYTES: 1, readNotesState: vi.fn() }));
vi.mock('@/lib/watch-store', () => ({ mutateWatches: vi.fn() }));

describe('the Scrum Master coverage check and the session list (S5d r1 gate)', () => {
  beforeEach(() => { fx.listSessions.mockReset(); fx.hasSession.mockReset(); });

  it('a known list decides from the snapshot, with no per-tab read', async () => {
    fx.listSessions.mockResolvedValue(['pt-ws-root-pane-1-tab-root']);
    const { requirePortfolioCoverage } = await import('@/lib/portfolio-service');
    await expect(requirePortfolioCoverage('ws-root')).resolves.toEqual(SELECTION);
    expect(fx.hasSession).not.toHaveBeenCalled();
  });

  it('an unknown list asks each coordinator\'s own session: live passes, gone is refused', async () => {
    fx.listSessions.mockResolvedValue(null);
    fx.hasSession.mockResolvedValue(true);
    const { requirePortfolioCoverage } = await import('@/lib/portfolio-service');
    await expect(requirePortfolioCoverage('ws-root')).resolves.toEqual(SELECTION);
    expect(fx.hasSession).toHaveBeenCalledWith('pt-ws-root-pane-1-tab-root');
    fx.hasSession.mockResolvedValue(false);
    await expect(requirePortfolioCoverage('ws-root')).rejects.toMatchObject({ status: 403 });
  });
});
