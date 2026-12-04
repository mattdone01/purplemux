import { describe, expect, it, vi } from 'vitest';
import { holdsOwnerChat, servedOrphanedTotals } from '@/lib/mission-orphaned-scope';
import type { TRoleResolution } from '@/lib/role-holders';
import type { TCliScope } from '@/lib/workspace-token';

// mc-receipts R8c: the CLI snapshot serves the fleet's orphaned totals to the tab that holds owner-chat, and the read
// workspace's own to every other caller, with orphanedScope saying which.

const held = (workspaceId: string, tabId: string): TRoleResolution => ({
  role: 'owner-chat', status: 'held', source: 'mission.opener.owner-chat',
  holder: { workspaceId, workspaceName: null, tabId, tabName: null, live: true },
});
const unheld: TRoleResolution = { role: 'owner-chat', status: 'unheld', reason: 'owner-chat-unset', detail: 'mission.opener.owner-chat is unset', source: 'mission.opener.owner-chat', workspaceId: null };
const FLEET = { orphanedTotal: 205, orphanedByWorkspace: [{ workspaceId: 'ws-gone-a', count: 200 }, { workspaceId: 'ws-gone-b', count: 5 }] };
const OWN = { orphanedTotal: 0, orphanedByWorkspace: [] };
const holderTab: TCliScope = { type: 'workspace', workspaceId: 'ws-owner', tabId: 'tab-chat', tabVerified: true };

const deps = (role: TRoleResolution | Error) => ({
  ownerChat: vi.fn(async () => { if (role instanceof Error) throw role; return role; }),
  fleetTotals: vi.fn(async () => FLEET),
});

describe('the orphaned totals of the CLI snapshot (R8c)', () => {
  it('the owner-chat holder\'s tab reads the fleet totals, scope fleet', async () => {
    const d = deps(held('ws-owner', 'tab-chat'));
    expect(await servedOrphanedTotals(holderTab, OWN, d)).toEqual({ ...FLEET, orphanedScope: 'fleet' });
  });

  it.each<[string, TCliScope]>([
    ['another tab in the holder\'s workspace', { type: 'workspace', workspaceId: 'ws-owner', tabId: 'tab-other', tabVerified: true }],
    ['the same tab id in another workspace', { type: 'workspace', workspaceId: 'ws-elsewhere', tabId: 'tab-chat', tabVerified: true }],
    ['the holder\'s tab with a hook-taken token (not launch-bound)', { type: 'workspace', workspaceId: 'ws-owner', tabId: 'tab-chat', tabIdentity: 'hook' }],
    ['the holder\'s workspace token (no tab)', { type: 'workspace', workspaceId: 'ws-owner' }],
    ['the admin token', { type: 'admin' }],
    ['a service token', { type: 'service', name: 'owner-page', workspaces: [] } as TCliScope],
  ])('%s reads the workspace\'s own totals, scope workspace, and no fleet read', async (_name, scope) => {
    const d = deps(held('ws-owner', 'tab-chat'));
    expect(await servedOrphanedTotals(scope, OWN, d)).toEqual({ ...OWN, orphanedScope: 'workspace' });
    expect(d.fleetTotals).not.toHaveBeenCalled();
    // A caller with no tab token cannot be the holder's tab: no role read is made for it.
    expect(d.ownerChat).toHaveBeenCalledTimes('tabId' in scope && scope.tabId ? 1 : 0);
  });

  it('nobody holds owner-chat, or the role cannot be read: the workspace\'s own totals', async () => {
    for (const role of [unheld, new Error('fleet config unreadable')]) {
      const d = deps(role);
      expect(await servedOrphanedTotals(holderTab, OWN, d)).toEqual({ ...OWN, orphanedScope: 'workspace' });
      expect(d.fleetTotals).not.toHaveBeenCalled();
    }
  });

  it('a fleet read that fails serves the workspace\'s totals, never an error (r1 N2)', async () => {
    const d = { ownerChat: vi.fn(async () => held('ws-owner', 'tab-chat')), fleetTotals: vi.fn(async () => { throw new Error('database is locked'); }) };
    expect(await servedOrphanedTotals(holderTab, OWN, d)).toEqual({ ...OWN, orphanedScope: 'workspace' });
    expect(d.fleetTotals).toHaveBeenCalledTimes(1);
  });

  it('a snapshot with no totals (an older store) serves zeros, never undefined', async () => {
    expect(await servedOrphanedTotals({ type: 'admin' }, {}, deps(unheld))).toEqual({ orphanedTotal: 0, orphanedByWorkspace: [], orphanedScope: 'workspace' });
  });

  it('holdsOwnerChat needs the holder\'s tab id and workspace together', () => {
    expect(holdsOwnerChat(holderTab, held('ws-owner', 'tab-chat'))).toBe(true);
    expect(holdsOwnerChat(holderTab, held('ws-owner', 'tab-x'))).toBe(false);
    expect(holdsOwnerChat(holderTab, held('ws-x', 'tab-chat'))).toBe(false);
    expect(holdsOwnerChat(holderTab, unheld)).toBe(false);
    expect(holdsOwnerChat({ type: 'workspace', workspaceId: 'ws-owner', tabId: 'tab-chat', tabIdentity: 'hook' }, held('ws-owner', 'tab-chat'))).toBe(false);
  });
});
