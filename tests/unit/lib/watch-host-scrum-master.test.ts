import { describe, expect, it, vi } from 'vitest';
import type { ICaller } from '@/lib/caller';

// W1: the runtime's Scrum Master check for the host watch list is the existing one (`scrumMasterSnapshot`, ADR-0045):
// the launch-verified manager tab of the current portfolio selection. No new kind of token.

const snapshot = vi.hoisted(() => ({ calls: [] as unknown[], answer: null as unknown }));
vi.mock('@/lib/scrum-master-access', () => ({
  scrumMasterSnapshot: async (scope: unknown) => {
    snapshot.calls.push(scope);
    return snapshot.answer;
  },
}));
vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

describe('the host watch list: the runtime asks the Scrum Master check with the caller\'s own scope', () => {
  it('passes the caller scope to scrumMasterSnapshot, and reads a null snapshot as not the Scrum Master', async () => {
    const { defaultWatchDeps } = await import('@/lib/watch-manager');
    const deps = await defaultWatchDeps();
    const scope = { type: 'workspace', workspaceId: 'ws-sm', tabId: 'tab-sm', tabVerified: true };
    const sm = { scope, workspaceId: 'ws-sm', tabId: 'tab-sm', admin: false } as unknown as ICaller;
    snapshot.answer = null;
    expect(await deps.scrumMaster!(sm)).toBe(false);
    snapshot.answer = { actor: 'owner', updatedAt: 1, selection: { managerWorkspaceId: 'ws-sm', managerTabId: 'tab-sm', workspaceIds: [] } };
    expect(await deps.scrumMaster!(sm)).toBe(true);
    expect(snapshot.calls).toEqual([scope, scope]);
  });
});
