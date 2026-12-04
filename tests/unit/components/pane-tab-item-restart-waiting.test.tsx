import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import terminal from '../../../messages/en/terminal.json';
import orchestration from '../../../messages/en/orchestration.json';
import PaneTabItem from '@/components/features/workspace/pane-tab-item';
import { forgetPendingRestart, takePendingRestart, waitForShell } from '@/lib/waiting-agent-restarts';

// #195 r3 (1): the tab menu can restart a tab that the pane does not show. No terminal of it closes then, so the accepted
// restart itself drops the claude command that waits for the tab's shell. The menu items are captured, and one is clicked.

const menu = vi.hoisted(() => ({ clicks: [] as Array<() => void> }));
vi.mock('@/components/ui/context-menu', () => ({
  ContextMenu: ({ children }: { children: ReactNode }) => children,
  ContextMenuTrigger: () => null,
  ContextMenuContent: ({ children }: { children: ReactNode }) => children,
  ContextMenuItem: ({ onClick }: { onClick: () => void }) => { menu.clicks.push(onClick); return null; },
}));
vi.mock('@/hooks/use-layout', async (importOriginal) => {
  const { useLayoutStore } = await importOriginal<typeof import('@/hooks/use-layout')>();
  return { useLayoutStore: (select: (state: unknown) => unknown) => select({ ...useLayoutStore.getState(), workspaceId: 'ws-a' }) };
});

const noop = () => {};
const clickRestart = () => {
  menu.clicks = [];
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ terminal, orchestration }}>
      <PaneTabItem
        tab={{ id: 'tab-a', sessionName: 'pt-a', name: 'a', order: 0, panelType: 'terminal' }}
        isActive={false} isDragging={false} dropSide={null} onSwitch={noop} onDelete={noop} onRename={noop} onFocusPane={noop}
        onDragStart={noop} onDragEnd={noop} onDragOver={noop} onDragLeave={noop}
      />
    </NextIntlClientProvider>,
  );
  expect(menu.clicks).toHaveLength(1);
  menu.clicks[0]();
};
const waits = (tab: string) => takePendingRestart({ tabId: `tab-${tab}`, sessionName: `pt-${tab}`, title: 'bash|~' }) !== null;

afterEach(() => {
  vi.unstubAllGlobals();
  for (const tabId of ['tab-a', 'tab-b']) forgetPendingRestart(tabId);
});

describe('a restart from the tab menu, and the claude command that waits for the tab', () => {
  it.each([
    ['an accepted restart drops it', 200, { ok: true, resumed: true }, false],
    ['a refused one (tab-busy) restarts nothing: it waits on', 409, { code: 'tab-busy', error: 'the tab is mid-turn' }, true],
  ])('%s', async (_name, status, body, stillWaits) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
    vi.stubGlobal('fetch', fetchMock);
    for (const tab of ['a', 'b']) waitForShell({ tabId: `tab-${tab}`, sessionName: `pt-${tab}`, command: 'claude', resumeSessionId: null, sentAt: Date.now() });
    clickRestart();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/tabs/tab-a/restart'), expect.anything());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(waits('a')).toBe(stillWaits);
    expect(waits('b')).toBe(true);
  });
});
