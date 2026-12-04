import { describe, expect, it, vi } from 'vitest';
import { closeWorkspaceSessions, sessionsOfWorkspace, tabIdFromSessionName } from '@/lib/workspace-sessions';

describe('workspace sessions (G3, fault d)', () => {
  it('reads the tab id at the end of a session name, and refuses a name without one', () => {
    expect(tabIdFromSessionName('pt-ws-lxdAlh-pane-AbC12-tab-emuZG_')).toBe('tab-emuZG_');
    expect(tabIdFromSessionName('pt-ws--h_bHL-pane-a-tab-b-tab-c9')).toBe('tab-c9');
    expect(tabIdFromSessionName('pt-ws-lxdAlh-pane-AbC12')).toBeNull();
    expect(tabIdFromSessionName('pt-ws-x-pane-y-tab-')).toBeNull();
    expect(tabIdFromSessionName('pt-ws-x-pane-y-tab-a b')).toBeNull();
  });

  it('matches the exact workspace id, never a prefix of another', () => {
    const names = ['pt-ws-ab-pane-p-tab-1', 'pt-ws-abc-pane-p-tab-2', 'pt-ws-ab', 'other'];
    expect(sessionsOfWorkspace(names, 'ws-ab')).toEqual(['pt-ws-ab-pane-p-tab-1']);
  });

  it('closes each unlisted session with its tab id, skips the listed ones, and reports a failure without throwing', async () => {
    const killSession = vi.fn(async (name: string) => {
      if (name.endsWith('tab-bad')) throw new Error('no answer');
      return null;
    });
    const closes = await closeWorkspaceSessions('ws-ab', new Set(['pt-ws-ab-pane-p-tab-listed']), {
      listSessions: async () => ['pt-ws-ab-pane-p-tab-listed', 'pt-ws-ab-pane-p-tab-stray', 'pt-ws-ab-pane-p-tab-bad', 'pt-ws-live-pane-p-tab-z'],
      killSession,
    });
    expect(killSession.mock.calls).toEqual([
      ['pt-ws-ab-pane-p-tab-stray', { tabId: 'tab-stray' }],
      ['pt-ws-ab-pane-p-tab-bad', { tabId: 'tab-bad' }],
    ]);
    expect(closes).toEqual([
      { session: 'pt-ws-ab-pane-p-tab-stray', tabId: 'tab-stray', outcome: 'closed' },
      { session: 'pt-ws-ab-pane-p-tab-bad', tabId: 'tab-bad', outcome: 'failed', error: 'no answer' },
    ]);
  });

  it('an unknown session list closes nothing and reports one failure that says why (S5d r1 gate)', async () => {
    const killSession = vi.fn(async () => null);
    expect(await closeWorkspaceSessions('ws-ab', new Set(), { listSessions: async () => null, killSession })).toEqual([{
      session: null, tabId: null, outcome: 'failed',
      error: 'the session list is unknown (the agent side did not answer); no session of this workspace was closed',
    }]);
    expect(killSession).not.toHaveBeenCalled();
  });

  it('no session of the workspace: nothing is closed', async () => {
    const killSession = vi.fn(async () => null);
    expect(await closeWorkspaceSessions('ws-ab', new Set(), { listSessions: async () => [], killSession })).toEqual([]);
    expect(killSession).not.toHaveBeenCalled();
  });
});
