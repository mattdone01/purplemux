import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alertFor } from '@/lib/alert-policy';
import type { ICaller } from '@/lib/caller';
import { buildFcmMessage } from '@/lib/fcm-channel';
import { buildReceiverView } from '@/lib/mission-receivers';
import { onMissionReceiverEvent, reportMissionReceiverEvent, type TMissionReceiverEvent } from '@/lib/mission-receiver-events';
import { PHONE_FALLBACK_KEY, WATCHDOG_KEY, parseSwitch, readWatchdogSwitches, watchdogValueRefusal } from '@/lib/mission-watchdog-config';
import type { IAlert } from '@/types/status';

// mc-receipts R2b: the parts around the watchdog — its two switches, the receiver read, the receiver events, and the
// `mission-unreceived` push kind.

let directory = '';
let home: ReturnType<typeof vi.spyOn>;
const admin: ICaller = { scope: { type: 'admin' } as ICaller['scope'], workspaceId: null, tabId: null, tabName: null, verified: false, identity: 'none', admin: true };
const orchestrator: ICaller = {
  scope: { type: 'workspace', workspaceId: 'ws-a' } as ICaller['scope'], workspaceId: 'ws-a', tabId: 'tab-o', tabName: 'o', verified: true, identity: 'launch', admin: false,
};
const authority = { isWorkspaceOrchestrator: vi.fn(async () => true), now: () => 1 };

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-watchdog-parts-'));
  home = vi.spyOn(os, 'homedir').mockReturnValue(directory);
  delete (globalThis as Record<string, unknown>).__ptFleetConfigLock;
});

afterEach(() => {
  home.mockRestore();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('mission.watchdog and mission.watchdog.phone-fallback', () => {
  it('reads unset as on, and on and off as themselves', () => {
    expect(parseSwitch(WATCHDOG_KEY, null)).toEqual({ on: true, problem: null });
    expect(parseSwitch(WATCHDOG_KEY, 'off')).toEqual({ on: false, problem: null });
    expect(parseSwitch(WATCHDOG_KEY, ' on ')).toEqual({ on: true, problem: null });
  });

  it('runs an invalid value as on and names it: a config fault never silences the alarm', () => {
    expect(parseSwitch(PHONE_FALLBACK_KEY, 'disabled')).toEqual({ on: true, problem: 'mission.watchdog.phone-fallback is "disabled", not on or off; it runs as on' });
  });

  it('refuses a write that is not on or off, naming what it got; another key passes', () => {
    expect(watchdogValueRefusal(WATCHDOG_KEY, 'warn')).toBe('mission.watchdog must be on or off, got "warn"');
    expect(watchdogValueRefusal(PHONE_FALLBACK_KEY, 'off')).toBeNull();
    expect(watchdogValueRefusal('mission.receipt.mode', 'anything')).toBeNull();
  });

  it('the admin token sets both keys, the read sees them, and a bad value is refused at write', async () => {
    const { putValue } = await import('@/lib/fleet-config-http');
    expect(await readWatchdogSwitches()).toEqual({ enabled: true, phoneFallback: true });
    await putValue(admin, PHONE_FALLBACK_KEY, { value: 'off' }, authority);
    expect(await readWatchdogSwitches()).toEqual({ enabled: true, phoneFallback: false });
    await putValue(admin, WATCHDOG_KEY, { value: 'off' }, authority);
    expect(await readWatchdogSwitches()).toEqual({ enabled: false, phoneFallback: false });
    await expect(putValue(admin, WATCHDOG_KEY, { value: 'block' }, authority))
      .rejects.toMatchObject({ code: 'config-invalid', message: expect.stringContaining('mission.watchdog must be on or off, got "block"') });
  });

  it('an orchestrator may not set them: mission.* is the admin token\'s', async () => {
    const { putValue } = await import('@/lib/fleet-config-http');
    await expect(putValue(orchestrator, WATCHDOG_KEY, { value: 'off' }, authority)).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('the receiver view (design §3, §8)', () => {
  const sources = {
    workspaces: async () => [
      { id: 'ws-a', orchestration: { enabled: true, orchestratorTabId: 'tab-orch' } },
      { id: 'ws-b', orchestration: { enabled: false, orchestratorTabId: 'tab-b' } },
    ],
    layoutTabs: async () => [{ workspaceId: 'ws-a', tabId: 'tab-orch' }, { workspaceId: 'ws-a', tabId: 'tab-idle' }, { workspaceId: 'ws-a', tabId: 'tab-off' }],
    status: (tabId: string) => ({
      'tab-orch': { workspaceId: 'ws-a', agentSessionId: 's-1', cliState: 'busy' },
      'tab-idle': { workspaceId: 'ws-a', agentSessionId: null, cliState: 'idle' },
      'tab-off': { workspaceId: 'ws-a', agentSessionId: 's-2', cliState: 'inactive' },
      'tab-elsewhere': { workspaceId: 'ws-a', agentSessionId: 's-3', cliState: 'idle' },
    } as Record<string, { workspaceId: string; agentSessionId: string | null; cliState: string }>)[tabId],
  };

  it('lists the store\'s workspaces, the enabled orchestrators, and a tab live only with a running session in its layout', async () => {
    const view = await buildReceiverView(sources);
    expect([...(view.listed ?? [])]).toEqual(['ws-a', 'ws-b']);
    expect([view.orchestratorOf('ws-a'), view.orchestratorOf('ws-b'), view.orchestratorOf('ws-gone')]).toEqual(['tab-orch', null, null]);
    expect(['tab-orch', 'tab-idle', 'tab-off', 'tab-elsewhere'].map((tab) => view.isLive('ws-a', tab))).toEqual([true, false, false, false]);
    expect(view.isLive('ws-b', 'tab-orch')).toBe(false);
  });

  it('an unreadable store lists nothing as gone (listed null); unreadable layouts make no tab live', async () => {
    const view = await buildReceiverView({ ...sources, workspaces: async () => { throw new Error('EACCES'); }, layoutTabs: async () => { throw new Error('EIO'); } });
    expect(view.listed).toBeNull();
    expect(view.isLive('ws-a', 'tab-orch')).toBe(false);
  });
});

describe('receiver events (design §4)', () => {
  it('reaches the one listener; a report with none, or a listener that throws, never fails the reporter', () => {
    const event: TMissionReceiverEvent = { kind: 'compact', workspaceId: 'ws-a', tabId: 'tab-orch', at: 1 };
    expect(() => reportMissionReceiverEvent(event)).not.toThrow();
    const seen: TMissionReceiverEvent[] = [];
    const off = onMissionReceiverEvent((e) => seen.push(e));
    reportMissionReceiverEvent(event);
    off();
    reportMissionReceiverEvent(event);
    expect(seen).toEqual([event]);
    const offThrow = onMissionReceiverEvent(() => { throw new Error('listener fault'); });
    expect(() => reportMissionReceiverEvent(event)).not.toThrow();
    offThrow();
  });
});

describe('the mission-unreceived push (design §2)', () => {
  const base = { tabId: 'tab-orch', workspaceId: 'ws-a', workspaceName: 'Invented', tabName: '', providerId: 'claude' as const, isOrchestrator: false, at: 1, itemId: 'item-a' };

  it('has its fixed title, the server-made body, the item, and high priority on FCM', () => {
    const draft = alertFor({ ...base, kind: 'mission-unreceived', detail: 'Your answer on "Invented" (09:00 AEDT) has not been picked up after 5 min.' });
    expect(draft).toMatchObject({ kind: 'mission-unreceived', title: 'Mission Control: answer not picked up', body: 'Your answer on "Invented" (09:00 AEDT) has not been picked up after 5 min.', itemId: 'item-a' });
    expect(buildFcmMessage({ ...draft, id: 'a-1', seq: 1 } as IAlert, {}, 't').message.android.priority).toBe('high');
  });

  it('a body with no detail reads a neutral sentence, never empty', () => {
    expect(alertFor({ ...base, kind: 'mission-unreceived' }).body).toBe('An answer of yours has not been picked up.');
  });
});
