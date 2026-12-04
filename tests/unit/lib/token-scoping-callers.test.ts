import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { NextApiRequest } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ICaller } from '@/lib/caller';

// Token scoping: a service token is a caller with no tab that reads the fleet lists; a pane gets the workspace token
// only when it gets no tab token, and none in service-user mode.

const mockHome = vi.hoisted(() => ({ value: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/config-store', () => ({ getDangerouslySkipPermissions: vi.fn(async () => false) }));

const resetGlobals = () => {
  const g = globalThis as Record<string, unknown>;
  for (const key of ['__ptServiceTokens', '__ptWorkspaceTokens', '__ptCliToken', '__ptTabTokens']) delete g[key];
};

const tabCaller = { scope: { type: 'workspace', workspaceId: 'ws-a' }, workspaceId: 'ws-a', tabId: 'tab-a', tabName: null, verified: true,
  identity: 'launch', admin: false } as unknown as ICaller;

beforeEach(async () => {
  resetGlobals();
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-token-callers-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  resetGlobals();
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

describe('a service token caller', () => {
  it('resolves to a caller with no workspace or tab, not admin, named by its service', async () => {
    const { issueServiceToken } = await import('@/lib/service-token');
    const { resolveCaller } = await import('@/lib/caller');
    const { token } = issueServiceToken({ name: 'board-collect', routes: ['standing-orders'], createdBy: 'admin' });
    const caller = await resolveCaller({ method: 'GET', url: '/api/cli/standing-orders?all=1', headers: { 'x-pmux-token': token }, query: {} } as unknown as NextApiRequest);
    expect(caller).toMatchObject({ workspaceId: null, tabId: null, verified: false, identity: 'none', admin: false, service: 'board-collect' });
    const off = await resolveCaller({ method: 'GET', url: '/api/cli/tabs', headers: { 'x-pmux-token': token }, query: {} } as unknown as NextApiRequest);
    expect(off).toBeNull();
  });

  it('reads the fleet lists the admin token reads; a tab reads its own workspace only', async () => {
    const { readsFleet } = await import('@/lib/caller');
    expect(readsFleet({ admin: true })).toBe(true);
    expect(readsFleet({ admin: false, service: 'board-collect' })).toBe(true);
    expect(readsFleet({ admin: false })).toBe(false);
    const { listStandingOrders } = await import('@/lib/standing-orders-service');
    const service = { ...tabCaller, workspaceId: null, tabId: null, identity: 'none', verified: false, service: 'board-collect' } as unknown as ICaller;
    await expect(listStandingOrders(service, 'ws-b', false)).resolves.toMatchObject({ orders: expect.any(Array) });
    await expect(listStandingOrders(service, null, true)).resolves.toMatchObject({ orders: expect.any(Array) });
    await expect(listStandingOrders(tabCaller, 'ws-b', false)).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('the workspace token in a pane', () => {
  it('goes to a pane with no tab token, and to no pane that has one', async () => {
    const { paneWorkspaceToken } = await import('@/lib/tmux');
    const { getWorkspaceToken } = await import('@/lib/workspace-token');
    expect(paneWorkspaceToken('ws-a', {})).toEqual({ PMUX_TOKEN: getWorkspaceToken('ws-a') });
    expect(paneWorkspaceToken('ws-a', { PMUX_TAB_TOKEN: 'tab-token' })).toEqual({});
  });

  it('is minted for a pane with a tab token too, so a shell outside a tab can read it for -w (a fresh host)', async () => {
    const { paneWorkspaceToken } = await import('@/lib/tmux');
    const minted = () => (globalThis as { __ptWorkspaceTokens?: Record<string, string> }).__ptWorkspaceTokens?.['ws-new'];
    expect(minted()).toBeUndefined();
    expect(paneWorkspaceToken('ws-new', { PMUX_TAB_TOKEN: 'tab-token' })).toEqual({});
    expect(minted()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('goes to no pane in service-user mode', async () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    const { paneWorkspaceToken } = await import('@/lib/tmux');
    expect(paneWorkspaceToken('ws-a', {})).toEqual({});
  });
});
