import { describe, expect, it, vi } from 'vitest';
import type { IAttentionAlertDeps } from '@/lib/attention-alerts';
import { alertMissionReply, dispatchMissionReplyAlert, type IMissionReplyAlertInput } from '@/lib/mission-reply-alerts';
import type { ITab, IWorkspace } from '@/types/terminal';

const workspace = { id: 'ws-a', name: 'Alpha', directories: ['/work/alpha'], orchestration: { enabled: true, orchestratorTabId: 'tab-orch' } } as unknown as IWorkspace;

const deps = (overrides: Partial<IAttentionAlertDeps> = {}) => {
  const dispatch = vi.fn(async () => undefined);
  const all: IAttentionAlertDeps = {
    workspace: async () => workspace,
    findTab: async (_ws, tabId) => ({ id: tabId, name: `name-${tabId}`, panelType: 'claude-code' } as unknown as ITab),
    providerOf: async () => 'claude',
    dispatch,
    ...overrides,
  };
  return { all, dispatch };
};

const input = (overrides: Partial<IMissionReplyAlertInput> = {}): IMissionReplyAlertInput => ({
  item: { id: 'item-a', workspaceId: 'ws-a', title: 'Send the note to Priya' },
  comment: { author: 'agent', text: 'Priya approved the note.\nDetails follow.', createdAt: 1_800_000_000_000 },
  created: true,
  tabId: 'tab-asker',
  ...overrides,
});

describe('mission-reply alerts (ADR-0051 §4)', () => {
  it('sends one alert per new agent reply: kind, itemId, the item title, the reply first line', async () => {
    const { all, dispatch } = deps();
    const draft = await dispatchMissionReplyAlert(input(), all);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(draft).toEqual({
      kind: 'mission-reply',
      tabId: 'tab-asker',
      workspaceId: 'ws-a',
      workspaceName: 'Alpha',
      tabName: 'name-tab-asker',
      providerId: 'claude',
      isOrchestrator: false,
      title: 'Send the note to Priya',
      body: 'Priya approved the note.',
      at: 1_800_000_000_000,
      itemId: 'item-a',
    });
    expect(dispatch).toHaveBeenCalledWith(draft, { workspaceDir: '/work/alpha' });
  });

  it('sends nothing for an owner comment or a replayed agent comment', async () => {
    const { all, dispatch } = deps();
    expect(await dispatchMissionReplyAlert(input({ comment: { author: 'owner', text: 'yes', createdAt: 1 } }), all)).toBeNull();
    expect(await dispatchMissionReplyAlert(input({ created: false }), all)).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('skips blank leading lines, says so for an attachment-only reply, and names the orchestrator when no tab is known', async () => {
    const { all } = deps();
    expect((await dispatchMissionReplyAlert(input({ comment: { author: 'agent', text: '\n  \n  Second line first', createdAt: 1 } }), all))?.body)
      .toBe('Second line first');
    const attachmentOnly = await dispatchMissionReplyAlert(input({ comment: { author: 'agent', text: '', createdAt: 1 }, tabId: null }), all);
    expect(attachmentOnly).toMatchObject({ body: 'The agent replied with an attachment.', tabId: 'tab-orch', isOrchestrator: true });
  });

  it('cuts a long title and body at a word, and falls back to a fixed title for an empty one', async () => {
    const { all } = deps();
    const long = 'word '.repeat(60);
    const draft = await dispatchMissionReplyAlert(input({ item: { id: 'item-a', workspaceId: 'ws-a', title: long }, comment: { author: 'agent', text: long, createdAt: 1 } }), all);
    expect(Array.from(draft?.title ?? '').length).toBeLessThanOrEqual(100);
    expect(draft?.title.endsWith('…')).toBe(true);
    expect(draft?.body.endsWith('…')).toBe(true);
    const untitled = await dispatchMissionReplyAlert(input({ item: { id: 'item-a', workspaceId: 'ws-a', title: '  ' } }), all);
    expect(untitled?.title).toBe('Mission Control: new reply');
  });

  it('contains a failed dispatch: the caller never sees it', async () => {
    const { all } = deps({ dispatch: vi.fn(async () => { throw new Error('push down'); }) });
    await expect(alertMissionReply(input(), all)).resolves.toBeNull();
  });
});
