import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutStore } from '@/hooks/use-layout';
import useTabStore from '@/hooks/use-tab-store';
import type { ILastEvent } from '@/types/status';
import { forgetPendingRestart, takePendingRestart, waitForShell } from '@/lib/waiting-agent-restarts';

// #195 r1 (2), r2 (3): a claude command that waits for a shell goes when its tab closes. When an agent session starts in
// the tab, the command is not typed any more, but it is kept for the message and Retry.

const event = (name: ILastEvent['name'], seq: number): ILastEvent => ({ name, at: 1, seq });
const update = (over: Record<string, unknown> = {}) => ({ cliState: 'idle' as const, workspaceId: 'ws', ...over });
const inShell = () => takePendingRestart({ tabId: 'tab-a', sessionName: 'pt-a', title: 'bash|~' });
const stillWaits = () => inShell()?.expired === false;

beforeEach(() => {
  forgetPendingRestart('tab-a');
  useTabStore.setState({ tabs: {} });
  useTabStore.getState().initTab('tab-a', { workspaceId: 'ws', eventSeq: 4 });
  waitForShell({ tabId: 'tab-a', sessionName: 'pt-a', command: 'claude', resumeSessionId: null, sentAt: Date.now() });
});

describe('a waiting claude command and the tab store', () => {
  it.each([
    ['the tab is removed', () => useTabStore.getState().removeTab('tab-a')],
    ['the server says that the tab is gone', () => useTabStore.getState().updateFromServer('tab-a', update({ cliState: null }) as never)],
  ])('goes when %s', (_name, act) => {
    act();
    expect(inShell()).toBeNull();
  });

  it.each([
    ['a new session starts (event)', () => useTabStore.getState().applyHookEvent('tab-a', event('session-start', 5))],
    ['a new session starts (update)', () => useTabStore.getState().updateFromServer('tab-a', update({ lastEvent: event('session-start', 5), eventSeq: 5 }))],
    ['a new session started (sync)', () => useTabStore.getState().syncAllFromServer({ 'tab-a': update({ lastEvent: event('session-start', 5), eventSeq: 5 }) })],
  ])('is kept, but expired, when %s', (_name, act) => {
    act();
    expect(inShell()).toMatchObject({ pending: { command: 'claude' }, expired: true });
  });

  it.each([
    ['another tab is removed', () => useTabStore.getState().removeTab('tab-b')],
    ['the known session start comes again (event)', () => useTabStore.getState().applyHookEvent('tab-a', event('session-start', 4))],
    ['the known session start comes again (update)', () => useTabStore.getState().updateFromServer('tab-a', update({ lastEvent: event('session-start', 4), eventSeq: 4 }))],
    ['the known session start comes again (sync)', () => useTabStore.getState().syncAllFromServer({ 'tab-a': update({ lastEvent: event('session-start', 4), eventSeq: 4 }) })],
    ['the old claude ends its turn', () => useTabStore.getState().applyHookEvent('tab-a', event('stop', 5))],
  ])('stays when %s', (_name, act) => {
    act();
    expect(stillWaits()).toBe(true);
  });
});

describe('a waiting claude command and a tab restart', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([[200, false], [409, true]])('an answer %i leaves it waiting: %s', async (status, waits) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status })));
    expect(await useLayoutStore.getState().restartTabInPane('pane-1', 'tab-a')).toBe(!waits);
    expect(stillWaits()).toBe(waits);
  });
});
