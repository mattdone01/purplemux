import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { INotificationAlertMessage } from '@/types/status';

const warning = vi.hoisted(() => vi.fn());
const info = vi.hoisted(() => vi.fn());
const push = vi.hoisted(() => vi.fn(async () => true));

vi.mock('sonner', () => ({ toast: { warning, info } }));
vi.mock('next/router', () => ({ default: { push } }));

import { showNotificationAlert } from '@/hooks/use-agent-status';
import { resetMissionCacheForTests, subscribeMissionUpdates } from '@/lib/mission-control-cache';

describe('status socket alerts', () => {
  beforeEach(() => {
    warning.mockReset();
    info.mockReset();
    push.mockClear();
    resetMissionCacheForTests();
  });

  it('ignores completion alerts owned by the configured subscriber and presents only missing coverage', () => {
    const completion: INotificationAlertMessage = {
      type: 'notification:alert',
      alert: {
        id: 'alert-complete',
        seq: 1,
        kind: 'review',
        tabId: 'worker',
        workspaceId: 'ws-1',
        workspaceName: 'Payments',
        tabName: 'worker',
        providerId: 'codex',
        isOrchestrator: false,
        title: 'Task Complete',
        body: 'Review the result',
        at: 41,
      },
    };
    const missing: INotificationAlertMessage = {
      type: 'notification:alert',
      alert: {
        id: 'alert-1',
        seq: 1,
        kind: 'orchestrator-missing',
        tabId: '',
        workspaceId: 'ws-1',
        workspaceName: 'Payments',
        tabName: '',
        providerId: 'claude',
        isOrchestrator: false,
        title: 'Orchestrator Missing',
        body: 'Work remains but no orchestrator is designated.',
        at: 42,
      },
    };

    showNotificationAlert(completion);
    showNotificationAlert(missing);

    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith('Orchestrator Missing', {
      id: 'alert-1',
      description: 'Work remains but no orchestrator is designated.',
    });
  });

  it('shows a flag alert for any tab role, with the flag text and a link to Mission Control (ADR-0032)', () => {
    const flag: INotificationAlertMessage = {
      type: 'notification:alert',
      alert: {
        id: 'alert-flag',
        seq: 3,
        kind: 'flag',
        tabId: 'worker',
        workspaceId: 'ws-1',
        workspaceName: 'Payments',
        tabName: 'worker',
        providerId: 'claude',
        isOrchestrator: false,
        title: 'Flag Raised',
        body: 'worker: busy with no activity for 37 min',
        at: 43,
        flag: { source: 'fleet', rule: 'stall', subject: 'worker', text: 'busy with no activity for 37 min' },
      },
    };

    showNotificationAlert(flag);

    expect(warning).toHaveBeenCalledTimes(1);
    const [title, options] = warning.mock.calls[0] as [string, { id: string; description: string; action: { label: string; onClick: () => void } }];
    expect(title).toBe('Flag Raised · Payments');
    expect(options.id).toBe('alert-flag');
    expect(options.description).toBe('worker: busy with no activity for 37 min');
    expect(options.action.label).toBe('Mission Control');
    options.action.onClick();
    expect(push).toHaveBeenCalledWith('/mission-control');
  });

  it('titles a flag toast without a workspace name by its title alone, and ignores a kind it does not know', () => {
    const base = {
      id: 'a', seq: 1, tabId: 't', workspaceId: 'ws-1', workspaceName: '', tabName: 't', providerId: 'claude' as const,
      isOrchestrator: true, title: 'Flag Raised', body: 'landing holds 12 items (threshold 10)', at: 1,
    };
    showNotificationAlert({ type: 'notification:alert', alert: { ...base, kind: 'flag' } });
    expect(warning).toHaveBeenCalledWith('Flag Raised', expect.objectContaining({ description: 'landing holds 12 items (threshold 10)' }));
    warning.mockReset();
    showNotificationAlert({ type: 'notification:alert', alert: { ...base, kind: 'a-future-kind' as never } });
    expect(warning).not.toHaveBeenCalled();
  });

  it('shows a mission-reply alert with a link that opens the item page (ADR-0051 §4)', () => {
    showNotificationAlert({
      type: 'notification:alert',
      alert: {
        id: 'alert-reply', seq: 9, kind: 'mission-reply', tabId: 'worker', workspaceId: 'ws-1', workspaceName: 'Payments',
        tabName: 'worker', providerId: 'claude', isOrchestrator: false, title: 'Send the note', body: 'Priya approved.', at: 50,
        itemId: 'item a',
      },
    });
    expect(warning).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith('Send the note · Payments', expect.objectContaining({ id: 'alert-reply', description: 'Priya approved.' }));
    const options = info.mock.calls[0][1] as { action: { onClick: () => void } };
    options.action.onClick();
    expect(push).toHaveBeenCalledWith('/mission-control?view=answers&item=item%20a');
  });

  it('emits a Mission Control refresh signal on attention-opened, mission-reply, and mission-unreceived alerts only', () => {
    const signals: unknown[] = [];
    const unsubscribe = subscribeMissionUpdates((signal) => { signals.push(signal); });
    const base = {
      id: 'a', seq: 1, tabId: 't', workspaceId: 'ws-1', workspaceName: 'Payments', tabName: 't',
      providerId: 'claude' as const, isOrchestrator: true, title: 'T', body: 'B', at: 100, itemId: 'q-1',
    };
    try {
      showNotificationAlert({ type: 'notification:alert', alert: { ...base, kind: 'flag' } });
      showNotificationAlert({ type: 'notification:alert', alert: { ...base, kind: 'attention-opened' } });
      showNotificationAlert({ type: 'notification:alert', alert: { ...base, kind: 'mission-reply' } });
      showNotificationAlert({ type: 'notification:alert', alert: { ...base, kind: 'mission-unreceived' } });
    } finally {
      unsubscribe();
    }
    expect(signals).toEqual([
      { source: 'alert', workspaceId: 'ws-1', itemId: 'q-1', at: 100 },
      { source: 'alert', workspaceId: 'ws-1', itemId: 'q-1', at: 100 },
      { source: 'alert', workspaceId: 'ws-1', itemId: 'q-1', at: 100 },
    ]);
  });
});
