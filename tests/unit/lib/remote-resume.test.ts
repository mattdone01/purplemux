import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RETRY_STOP_AFTER_MS, SHELL_WAIT_MS, START_WAIT_MS, TAB_DEADLINE_MS, remoteTargets, resetRemoteResumeRetries, resumeRemoteTab,
  retryDelay, runRemoteResumePass, type IRemoteResumeDeps, type IRemoteResumeTab, type TClaudeInstalled,
} from '@/lib/remote-resume';
import type { IRemoteResumeRecord } from '@/lib/remote-resume-record';
import type { TStrictRuntimeObservation } from '@/lib/process-utils';
import type { TSessionPresence } from '@/lib/tmux';
import type { ITab } from '@/types/terminal';

// ADR-0052: a remote claude-code tab gets its agent back after a restart of this server, from served state only.

const SID = '01a008c1-bb96-71d1-9769-b63ff478fd9f';
const T0 = 1_796_338_800_000;

const remoteTab = (id: string, host = 'host-b', over: Partial<ITab> = {}): IRemoteResumeTab => ({
  workspaceId: 'ws-a',
  paneId: 'pane-p',
  tab: {
    id, name: id, order: 0, sessionName: `pt-ws-a-pane-p-${id}`, panelType: 'claude-code', host, cwd: '/srv/invented',
    agentState: { providerId: 'claude', sessionId: SID, jsonlPath: null, summary: null }, ...over,
  },
});

interface IWorld {
  tabs: IRemoteResumeTab[];
  presence: Map<string, TSessionPresence>;
  claude: Map<string, TStrictRuntimeObservation[]>;
  pane: Map<string, Array<string | null>>;
  installed: Map<string, TClaudeInstalled>;
  cwdLost: Set<string>;
  calls: string[];
  records: Map<string, IRemoteResumeRecord>;
  clock: number;
}

const harness = () => {
  const w: IWorld = {
    tabs: [], presence: new Map(), claude: new Map(), pane: new Map(), installed: new Map(), cwdLost: new Set(), calls: [], records: new Map(), clock: T0,
  };
  const next = <T>(queue: T[] | undefined, fallback: T): T => (queue && queue.length > 1 ? queue.shift() as T : queue?.[0] ?? fallback);
  const deps: IRemoteResumeDeps = {
    now: () => w.clock,
    sleep: async (ms) => { w.clock += ms; },
    listTabs: async () => w.tabs,
    findTab: async (_ws, tabId) => w.tabs.find((entry) => entry.tab.id === tabId) ?? null,
    withDispatchLock: async (_ws, tab, work) => { w.calls.push(`lock:${tab.id}`); try { return await work(); } finally { w.calls.push(`unlock:${tab.id}`); } },
    registerHost: (name, host) => { w.calls.push(`register:${name}@${host}`); },
    readSessionId: (tab) => tab.agentState?.sessionId ?? null,
    presence: async (name) => { w.calls.push(`presence:${name}`); return w.presence.get(name) ?? 'absent'; },
    observeClaude: async (name) => { w.calls.push(`observe:${name}`); return next(w.claude.get(name), { state: 'absent', reason: 'no claude' }); },
    paneCommand: async (name) => next(w.pane.get(name), 'bash'),
    claudeInstalled: async (host) => { w.calls.push(`installed:${host}`); return w.installed.get(host) ?? 'yes'; },
    prepareKit: async (name) => { w.calls.push(`kit:${name}`); },
    revive: async (_ws, _pane, tabId) => { w.calls.push(`revive:${tabId}`); return { found: true, cwdLost: w.cwdLost.has(tabId) }; },
    launch: async (entry, sessionId) => {
      w.calls.push(`launch:${entry.tab.id}:${sessionId}`);
      // A launch clears the record, as launchAgentInTab does.
      w.records.delete(entry.tab.id);
    },
    isHostSilent: (err) => err instanceof Error && err.message.startsWith('silent'),
    record: (tabId, record) => { w.records.set(tabId, record); },
  };
  return { w, deps };
};

const typed = (w: IWorld) => w.calls.filter((call) => call.startsWith('launch:'));

describe('the remote resume (ADR-0052)', () => {
  beforeEach(() => resetRemoteResumeRetries());
  afterEach(() => { resetRemoteResumeRetries(); vi.useRealTimers(); });

  it('a live remote agent (only this server restarted): no keys are typed, nothing is created, the tab reads live', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-live');
    w.tabs = [entry];
    w.presence.set(entry.tab.sessionName, 'present');
    w.claude.set(entry.tab.sessionName, [{ state: 'present', identity: 'p' }]);
    await runRemoteResumePass(deps);
    expect(typed(w)).toEqual([]);
    expect(w.calls.some((call) => call.startsWith('revive:') || call.startsWith('kit:'))).toBe(false);
    expect(w.records.get('tab-live')).toMatchObject({ outcome: 'live', reason: null, host: 'host-b' });
  });

  it('a dead remote session (the remote host restarted): it is revived, the shell awaited, the resume typed, and claude seen', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-dead');
    w.tabs = [entry];
    const name = entry.tab.sessionName;
    w.presence.set(name, 'absent');
    // The revived pane's foreground passes env and sh before the login shell; claude shows on the second read.
    w.pane.set(name, ['env', 'sh -l', 'zsh']);
    w.claude.set(name, [{ state: 'absent', reason: 'starting' }, { state: 'present', identity: 'p' }]);
    await runRemoteResumePass(deps);
    const order = w.calls.filter((call) => !call.startsWith('observe:'));
    expect(order).toEqual([
      'lock:tab-dead', `register:${name}@host-b`, `presence:${name}`, 'installed:host-b', 'revive:tab-dead', `launch:tab-dead:${SID}`, 'unlock:tab-dead',
    ]);
    expect(w.records.get('tab-dead')).toMatchObject({ outcome: 'resumed', reason: null });
  });

  it('an unreachable host: nothing is created or typed, the tab reads retrying, and another host still resumes', async () => {
    const { w, deps } = harness();
    const silent = remoteTab('tab-s1', 'host-down');
    const silent2 = remoteTab('tab-s2', 'host-down', { agentState: { providerId: 'claude', sessionId: '11a008c1-bb96-71d1-9769-b63ff478fd9f', jsonlPath: null, summary: null } });
    const other = remoteTab('tab-ok', 'host-b', { agentState: { providerId: 'claude', sessionId: '21a008c1-bb96-71d1-9769-b63ff478fd9f', jsonlPath: null, summary: null } });
    w.tabs = [silent, silent2, other];
    w.presence.set(silent.tab.sessionName, 'unknown');
    w.claude.set(other.tab.sessionName, [{ state: 'absent', reason: 'starting' }, { state: 'present', identity: 'p' }]);
    vi.useFakeTimers();
    await runRemoteResumePass(deps);
    // One silence decides the host: its second tab costs no ssh call.
    expect(w.calls.filter((call) => call.startsWith('presence:'))).toEqual([`presence:${silent.tab.sessionName}`, `presence:${other.tab.sessionName}`]);
    expect(w.calls.some((call) => call === 'revive:tab-s1' || call.startsWith('launch:tab-s'))).toBe(false);
    for (const id of ['tab-s1', 'tab-s2']) expect(w.records.get(id)).toMatchObject({ outcome: 'retrying', reason: 'host-down did not answer over ssh; tried again later' });
    expect(w.records.get('tab-ok')?.outcome).toBe('resumed');
  });

  it('a host that answers on the retry: the retry re-reads the layouts and resumes', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-r', 'host-late');
    w.tabs = [entry];
    w.presence.set(entry.tab.sessionName, 'unknown');
    vi.useFakeTimers();
    await runRemoteResumePass(deps);
    expect(typed(w)).toEqual([]);
    w.presence.set(entry.tab.sessionName, 'absent');
    w.claude.set(entry.tab.sessionName, [{ state: 'present', identity: 'p' }]);
    await vi.advanceTimersByTimeAsync(retryDelay(0));
    expect(typed(w)).toEqual([`launch:tab-r:${SID}`]);
    expect(w.records.get('tab-r')?.outcome).toBe('resumed');
  });

  it('the retry backs off 30 s, 1, 2 and 5 min, then every 5 min, and stops after 24 h of silence', async () => {
    expect([0, 1, 2, 3, 4, 50].map(retryDelay)).toEqual([30_000, 60_000, 120_000, 300_000, 300_000, 300_000]);
    const { w, deps } = harness();
    const entry = remoteTab('tab-gone', 'host-gone');
    w.tabs = [entry];
    w.presence.set(entry.tab.sessionName, 'unknown');
    vi.useFakeTimers();
    await runRemoteResumePass(deps);
    expect(vi.getTimerCount()).toBe(1);
    // Another pass while the timer waits adds no second timer.
    await runRemoteResumePass(deps, 'host-gone');
    expect(vi.getTimerCount()).toBe(1);
    w.clock += RETRY_STOP_AFTER_MS;
    await vi.advanceTimersByTimeAsync(retryDelay(1));
    expect(vi.getTimerCount()).toBe(0);
    expect(w.records.get('tab-gone')).toMatchObject({ outcome: 'skipped', reason: 'host-gone did not answer for 24 h; the resume stopped' });
  });

  it('no session id: not resumed, and the tab says why; no ssh call is made', async () => {
    const { w, deps } = harness();
    w.tabs = [remoteTab('tab-new', 'host-b', { agentState: undefined })];
    await runRemoteResumePass(deps);
    expect(w.calls).toEqual([]);
    expect(w.records.get('tab-new')).toMatchObject({ outcome: 'skipped', reason: 'no session id recorded; a resume would start a new conversation' });
  });

  it('claude not installed on the remote host: nothing is revived or typed', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-noclaude', 'host-bare');
    w.tabs = [entry];
    w.installed.set('host-bare', 'no');
    await runRemoteResumePass(deps);
    expect(w.calls.some((call) => call.startsWith('revive:') || call.startsWith('launch:'))).toBe(false);
    expect(w.records.get('tab-noclaude')).toMatchObject({ outcome: 'skipped', reason: 'claude is not installed on host-bare; the session was not revived' });
  });

  it('claude not installed, in a live session that holds a shell: nothing is typed', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-shell-bare', 'host-bare');
    w.tabs = [entry];
    w.presence.set(entry.tab.sessionName, 'present');
    w.installed.set('host-bare', 'no');
    await runRemoteResumePass(deps);
    expect(typed(w)).toEqual([]);
    expect(w.records.get('tab-shell-bare')).toMatchObject({ outcome: 'skipped', reason: 'claude is not installed on host-bare' });
  });

  it('a live session whose pane holds a shell and no claude: the kit is checked, then the resume is typed', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-shell');
    w.tabs = [entry];
    const name = entry.tab.sessionName;
    w.presence.set(name, 'present');
    w.claude.set(name, [{ state: 'absent', reason: 'no claude' }, { state: 'present', identity: 'p' }]);
    await runRemoteResumePass(deps);
    expect(w.calls.filter((call) => call.startsWith('kit:') || call.startsWith('launch:') || call.startsWith('revive:'))).toEqual([`kit:${name}`, `launch:tab-shell:${SID}`]);
    expect(w.records.get('tab-shell')?.outcome).toBe('resumed');
  });

  it('a live session where another process runs: nothing is typed, and the process is named', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-vim');
    w.tabs = [entry];
    w.presence.set(entry.tab.sessionName, 'present');
    w.pane.set(entry.tab.sessionName, ['vim']);
    await runRemoteResumePass(deps);
    expect(typed(w)).toEqual([]);
    expect(w.records.get('tab-vim')).toMatchObject({ outcome: 'skipped', reason: 'vim runs in the pane; nothing typed' });
  });

  it('a process table that cannot be read on the host: nothing is typed; an ssh failure there waits for the retry', async () => {
    const { w, deps } = harness();
    const unread = remoteTab('tab-unread');
    w.tabs = [unread];
    w.presence.set(unread.tab.sessionName, 'present');
    w.claude.set(unread.tab.sessionName, [{ state: 'unknown', reason: 'process table unreadable' }]);
    await runRemoteResumePass(deps);
    expect(w.records.get('tab-unread')).toMatchObject({ outcome: 'skipped', reason: "the pane's processes could not be read (process table unreadable); nothing typed" });
    w.claude.set(unread.tab.sessionName, [{ state: 'unknown', reason: 'ssh', sshFailed: true }]);
    vi.useFakeTimers();
    await runRemoteResumePass(deps);
    expect(w.records.get('tab-unread')?.outcome).toBe('retrying');
    expect(typed(w)).toEqual([]);
  });

  it('a tab another path launched since the pass began: nothing is read or typed', async () => {
    const { w, deps } = harness();
    const restarted = remoteTab('tab-restarted', 'host-b', { lastRestartAt: T0 });
    const launching = remoteTab('tab-launching', 'host-b', {
      agentState: { providerId: 'claude', sessionId: '31a008c1-bb96-71d1-9769-b63ff478fd9f', jsonlPath: null, summary: null },
      orchestrationActivity: { launch: { at: T0 - 1 } } as ITab['orchestrationActivity'],
    });
    w.tabs = [restarted, launching];
    await runRemoteResumePass(deps);
    expect(w.calls.filter((call) => call.startsWith('presence:') || call.startsWith('launch:'))).toEqual([]);
    for (const id of ['tab-restarted', 'tab-launching']) expect(w.records.get(id)).toMatchObject({ outcome: 'skipped', reason: 'launched by another path; nothing typed' });
  });

  it('the same session id in two tabs: neither is resumed, and each names the other', async () => {
    const { w, deps } = harness();
    const local: IRemoteResumeTab = { workspaceId: 'ws-a', paneId: 'pane-p', tab: { ...remoteTab('tab-local').tab, host: undefined } };
    w.tabs = [remoteTab('tab-one'), remoteTab('tab-two', 'host-c'), local];
    await runRemoteResumePass(deps);
    expect(w.calls).toEqual([]);
    expect(w.records.get('tab-one')?.reason).toBe('its session id is also held by tab-two, tab-local; two resumes would write one transcript');
    expect(w.records.get('tab-two')?.reason).toBe('its session id is also held by tab-one, tab-local; two resumes would write one transcript');
    expect(w.records.has('tab-local')).toBe(false);
  });

  it('a revival whose host lost the cwd: the pane stays in HOME and nothing is typed', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-nocwd');
    w.tabs = [entry];
    w.cwdLost.add('tab-nocwd');
    await runRemoteResumePass(deps);
    expect(typed(w)).toEqual([]);
    expect(w.records.get('tab-nocwd')).toMatchObject({ outcome: 'skipped', reason: 'its directory is gone on host-b; the pane started in HOME and nothing was typed' });
  });

  it('a revived pane with no shell within 10 s: nothing is typed', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-slow');
    w.tabs = [entry];
    w.pane.set(entry.tab.sessionName, ['env']);
    await runRemoteResumePass(deps);
    expect(typed(w)).toEqual([]);
    expect(w.records.get('tab-slow')).toMatchObject({ outcome: 'skipped', reason: `the revived pane showed no shell within ${SHELL_WAIT_MS / 1000} s; nothing typed` });
  });

  it('claude does not show within 15 s of the resume line: the tab reads failed, never resumed', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-nostart');
    w.tabs = [entry];
    await runRemoteResumePass(deps);
    expect(typed(w)).toEqual([`launch:tab-nostart:${SID}`]);
    expect(w.records.get('tab-nostart')).toMatchObject({ outcome: 'failed', reason: `claude did not start within ${START_WAIT_MS / 1000} s of the resume line` });
  });

  it('past the tab deadline before the line: nothing is typed', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-late');
    w.tabs = [entry];
    deps.claudeInstalled = async () => { w.clock += TAB_DEADLINE_MS + 1; return 'yes'; };
    w.presence.set(entry.tab.sessionName, 'present');
    await runRemoteResumePass(deps);
    expect(typed(w)).toEqual([]);
    expect(w.records.get('tab-late')).toMatchObject({ outcome: 'skipped', reason: 'the pass ran past its time before the resume line; nothing typed' });
  });

  it('a silent-host error from any step waits for the retry; another error is recorded as failed', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-err');
    w.tabs = [entry];
    deps.revive = async () => { throw new Error('silent: host-b did not answer'); };
    vi.useFakeTimers();
    await runRemoteResumePass(deps);
    expect(w.records.get('tab-err')?.outcome).toBe('retrying');
    resetRemoteResumeRetries();
    deps.revive = async () => { throw new Error('remote session broke'); };
    await runRemoteResumePass(deps);
    expect(w.records.get('tab-err')).toMatchObject({ outcome: 'failed', reason: 'remote session broke' });
  });

  it('a role tab is never resumed on a remote host', async () => {
    const { w, deps } = harness();
    w.tabs = [remoteTab('tab-role', 'host-b', { role: 'evaluator' as ITab['role'] })];
    await runRemoteResumePass(deps);
    expect(w.calls).toEqual([]);
    expect(w.records.get('tab-role')?.outcome).toBe('skipped');
  });

  it('a tab gone, or moved off the host, before the lock: nothing is done', async () => {
    const { w, deps } = harness();
    const entry = remoteTab('tab-moved');
    deps.findTab = async () => null;
    w.tabs = [entry];
    expect(await resumeRemoteTab(entry, T0, new Map(), deps)).toBe('done');
    expect(w.calls).toEqual(['lock:tab-moved', 'unlock:tab-moved']);
  });

  it('targets: remote claude-code tabs only; a terminal or local tab is never a target', () => {
    const terminal = remoteTab('tab-term', 'host-b', { panelType: 'terminal', agentState: undefined });
    const local: IRemoteResumeTab = { workspaceId: 'ws-a', paneId: 'pane-p', tab: { ...remoteTab('tab-l').tab, host: undefined, agentState: undefined } };
    const { targets } = remoteTargets([remoteTab('tab-r'), terminal, local], (tab) => tab.agentState?.sessionId ?? null);
    expect(targets.map((entry) => entry.tab.id)).toEqual(['tab-r']);
  });
});
