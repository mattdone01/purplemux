import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// later_reap_protected_set: the close route hands on a reap whose list could not be read, so the CLI never prints it as a
// clean one.

const cli = vi.hoisted(() => ({ authorizeWorkspace: vi.fn(), authorizeWorkspaceInput: vi.fn(), findTab: vi.fn() }));
const layout = vi.hoisted(() => ({ closeTab: vi.fn(), setTabReportOn: vi.fn(), setTabReportsTo: vi.fn(), updateTabAgentLaunchConfig: vi.fn() }));

vi.mock('@/lib/cli-utils', () => cli);
vi.mock('@/lib/layout-store', () => layout);

const REAP = { reaper: 'linux', envMarker: 'present', killed: [], survivors: [], unknown: [] };

const close = async () => {
  const state = { statusCode: 0, body: undefined as unknown };
  const res = {
    status(code: number) { state.statusCode = code; return this; },
    json(payload: unknown) { state.body = payload; return this; },
    setHeader() { return this; },
  } as unknown as NextApiResponse;
  const { default: handler } = await import('@/pages/api/cli/tabs/[tabId]');
  await handler({ method: 'DELETE', query: { workspaceId: 'ws-1', tabId: 'tab-c' } } as unknown as NextApiRequest, res);
  return state;
};

describe('DELETE /api/cli/tabs/<tabId>: the reap it answers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cli.authorizeWorkspace.mockResolvedValue({ type: 'workspace', workspaceId: 'ws-1' });
    cli.findTab.mockResolvedValue({ workspaceId: 'ws-1', paneId: 'pane-a', tab: { id: 'tab-c' } });
  });

  it.each(['protected-set', 'targets'] as const)('a reap whose list could not be read answers unread %s', async (unread) => {
    layout.closeTab.mockResolvedValue({ ok: true, reap: { ...REAP, unread } });
    expect(await close()).toEqual({ statusCode: 200, body: { ok: true, ...REAP, unread } });
  });

  it('a reap that read every list answers no unread field', async () => {
    layout.closeTab.mockResolvedValue({ ok: true, reap: REAP });
    expect(await close()).toEqual({ statusCode: 200, body: { ok: true, ...REAP } });
  });
});
