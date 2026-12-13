import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The deployer role (deploy.deployer, token scoping): an unscoped tab list from the launch-verified tab it names
// covers every workspace; any other tab token sees only the workspaces it may read.

const scope = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
const deployer = vi.hoisted(() => ({ value: 'ws-a/tab-d' }));

vi.mock('@/lib/workspace-layout-read', () => ({ readWorkspaceLayout: vi.fn(async () => ({ root: {} })) }));
vi.mock('@/lib/layout-store', () => ({ addTabToPane: vi.fn(), getLayout: vi.fn(), isAgentPanelType: () => false }));
vi.mock('@/lib/layout-tree', () => ({ collectPanes: vi.fn(() => [{ tabs: [{ id: 'tab-x', name: 'x', sessionName: 's', panelType: 'terminal' }] }]) }));
vi.mock('@/lib/workspace-store', () => ({
  getWorkspaceById: vi.fn(async (id: string) => ({ id, directories: ['/repo'] })),
  getWorkspaces: vi.fn(async () => ({ workspaces: [{ id: 'ws-a' }, { id: 'ws-b' }] })),
}));
vi.mock('@/lib/cli-utils', () => ({
  authorizeWorkspace: vi.fn(),
  canAccessWorkspace: vi.fn(async (s: { workspaceId?: string }, id: string) => s.workspaceId === id),
  resolveFirstPaneId: vi.fn(),
}));
vi.mock('@/lib/workspace-token', () => ({ resolveCliScope: vi.fn(() => scope.value) }));
vi.mock('@/lib/token-scope-config', () => ({ isDeployerTab: vi.fn(async (ws: string, tab: string) => `${ws}/${tab}` === deployer.value) }));
vi.mock('@/lib/providers', () => ({ getProviderByPanelType: vi.fn(() => null) }));
vi.mock('@/lib/agent-availability', () => ({ checkAgentAvailabilityForPanelType: vi.fn(), toAgentAvailabilityError: vi.fn() }));
vi.mock('@/lib/agent-effort', () => ({ isValidReasoningForPanelType: vi.fn(), reasoningErrorForPanelType: vi.fn() }));
vi.mock('@/lib/claude-command', () => ({ buildClaudeFlags: vi.fn(), isValidModelName: vi.fn() }));
vi.mock('@/lib/providers/grok', () => ({ grokProvider: { buildLaunchCommand: vi.fn() } }));
vi.mock('@/lib/providers/agy', () => ({ agyProvider: { buildLaunchCommand: vi.fn() } }));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => ({ getAllForClient: () => ({}) }) }));
vi.mock('@/lib/agent-dispatch-policy', () => ({ checkAgentDispatchPolicy: vi.fn() }));
vi.mock('@/lib/tab-token', () => ({ tabIdentityOf: vi.fn(() => 'launch') }));
vi.mock('@/lib/providers/codex/managed-launch', () => ({
  prepareCodexManagedLaunch: vi.fn(), submitCodexManagedLaunch: vi.fn(), waitForCodexManagedLaunch: vi.fn(),
}));

const listedWorkspaces = async (): Promise<string[]> => {
  const { default: handler } = await import('@/pages/api/cli/tabs');
  let body: { tabs: Array<{ workspaceId: string }> } = { tabs: [] };
  const res = {
    status() { return this; },
    json(payload: typeof body) { body = payload; return this; },
    setHeader() { return this; },
  } as unknown as NextApiResponse;
  await handler({ method: 'GET', headers: {}, query: {} } as unknown as NextApiRequest, res);
  return body.tabs.map((t) => t.workspaceId);
};

describe('GET /api/cli/tabs for the deployer tab', () => {
  beforeEach(() => { deployer.value = 'ws-a/tab-d'; });

  it('lists every workspace for the launch-verified tab deploy.deployer names', async () => {
    scope.value = { type: 'workspace', workspaceId: 'ws-a', tabId: 'tab-d', tabVerified: true };
    expect(await listedWorkspaces()).toEqual(['ws-a', 'ws-b']);
  });

  it('lists only its own workspace for the same tab when it is not launch-verified', async () => {
    scope.value = { type: 'workspace', workspaceId: 'ws-a', tabId: 'tab-d', tabVerified: false };
    expect(await listedWorkspaces()).toEqual(['ws-a']);
  });

  it('lists only its own workspace for another tab, and for any tab when deploy.deployer is unset', async () => {
    scope.value = { type: 'workspace', workspaceId: 'ws-a', tabId: 'tab-other', tabVerified: true };
    expect(await listedWorkspaces()).toEqual(['ws-a']);
    deployer.value = '';
    scope.value = { type: 'workspace', workspaceId: 'ws-a', tabId: 'tab-d', tabVerified: true };
    expect(await listedWorkspaces()).toEqual(['ws-a']);
  });
});
