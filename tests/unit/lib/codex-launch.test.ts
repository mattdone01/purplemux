import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ICodexBrowserLaunchIntent } from '@/lib/codex-browser-launch';
import { CODEX_QUIT_SUBMIT_DELAY_MS, launchCodex, notStartedMessage, retryCodex, type ICodexLaunchActions } from '@/lib/codex-launch';
import { forgetPendingRestart, takePendingRestart, waitForShell } from '@/lib/waiting-agent-restarts';

// The pane can show another tab between the text and its Enter. Nothing of one tab's launch may reach the other tab.

const NOW = 1_700_000_000_000;
const SHELL = 'bash|~/code';
const CODEX = 'codex|~/code';
const A = { tabId: 'tab-a', sessionName: 'pt-a' };
const B = { tabId: 'tab-b', sessionName: 'pt-b' };
const intent: ICodexBrowserLaunchIntent = { ...A, command: 'codex', generation: 'gen-1', workspaceId: 'ws-1', resumeSessionId: 's-1', preparedAt: NOW - 5_000 };
const waiting = () => takePendingRestart({ ...A, title: SHELL });
const claudeWaits = () => waitForShell({ ...A, command: 'claude', resumeSessionId: null, sentAt: NOW });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  forgetPendingRestart('tab-a');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A panel that shows tab-a with a running codex, and records what is sent, with the tab it goes to. */
const makePanel = (over: Partial<ICodexLaunchActions> = {}) => {
  const log: string[] = [];
  const state = { pane: { ...A } as { tabId: string | null; sessionName: string | null }, title: CODEX, open: true, runs: true };
  const actions: ICodexLaunchActions = {
    pane: () => ({ ...state.pane }),
    title: () => state.title,
    agentRuns: () => state.runs,
    send: (data) => {
      if (state.open) log.push(`type ${state.pane.tabId} ${JSON.stringify(data)}`);
      return state.open;
    },
    pressEnter: async ({ tabId, sessionName }) => { log.push(`enter ${tabId} ${sessionName}`); },
    submit: async ({ tabId, generation }) => { log.push(`submit ${tabId} ${generation}`); },
    showStarting: (tabId) => { log.push(`starting ${tabId}`); },
    ...over,
  };
  return { log, state, actions };
};

describe('launchCodex', () => {
  it('tells a running agent to quit, with the Enter after its text; the launch waits for the shell', async () => {
    const { log, actions } = makePanel();
    const done = launchCodex(intent, actions);
    await vi.advanceTimersByTimeAsync(CODEX_QUIT_SUBMIT_DELAY_MS - 1);
    expect(log).toEqual(['type tab-a "/quit"', 'starting tab-a']);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(log).toEqual(['type tab-a "/quit"', 'starting tab-a', 'type tab-a "\\r"']);
    // Its age counts from the prepare, as the server's does.
    expect(waiting()).toEqual({ pending: { ...A, command: 'codex', resumeSessionId: 's-1', sentAt: NOW - 5_000, codex: intent }, expired: false });
  });

  it.each([
    ['another tab', { pane: { ...B } }],
    ['another session of the tab', { pane: { ...A, sessionName: 'pt-a2' } }],
    ['a closed socket', { open: false }],
  ])('sends the Enter by name when the pane has %s by then', async (_name, change) => {
    const { log, state, actions } = makePanel();
    const done = launchCodex(intent, actions);
    Object.assign(state, change);
    await vi.advanceTimersByTimeAsync(CODEX_QUIT_SUBMIT_DELAY_MS);
    await done;
    expect(log).toEqual(['type tab-a "/quit"', 'starting tab-a', 'enter tab-a pt-a']);
    expect(waiting()?.pending.codex).toBe(intent);
  });

  it('fails, and nothing waits, when the Enter by name was not confirmed', async () => {
    const { state, actions } = makePanel({ pressEnter: async () => { throw new Error('409'); } });
    const done = expect(launchCodex(intent, actions)).rejects.toThrow('409');
    state.pane = { ...B };
    await vi.advanceTimersByTimeAsync(CODEX_QUIT_SUBMIT_DELAY_MS);
    await done;
    expect(waiting()).toBeNull();
  });

  it('fails, and the launch does not wait, when /quit was not sent; an older command waits on', async () => {
    const { log, state, actions } = makePanel();
    state.open = false;
    claudeWaits();
    await expect(launchCodex(intent, actions)).rejects.toThrow('not connected');
    expect(log).toEqual([]);
    expect(waiting()?.pending.command).toBe('claude');
  });

  it.each([
    ['no agent runs', { runs: false }],
    ['the title names a shell', { title: SHELL }],
    ['the pane shows another tab', { pane: { ...B } }],
    ['the pane shows another session', { pane: { ...A, sessionName: 'pt-a2' } }],
  ])('gives the launch to the server at once when %s, types nothing, and no older command waits', async (_name, change) => {
    const { log, state, actions } = makePanel();
    Object.assign(state, change);
    claudeWaits();
    await launchCodex(intent, actions);
    expect(log).toEqual(['starting tab-a', 'submit tab-a gen-1']);
    expect(waiting()).toBeNull();
  });
});

describe('retryCodex', () => {
  const { preparedAt: _preparedAt, ...served } = intent;
  const prepared = { ...served, generation: 'gen-2' };
  const stubPrepare = () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({ ok: true, json: async () => prepared }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('prepares the same session again, and submits that launch', async () => {
    const fetchMock = stubPrepare();
    const { log, state, actions } = makePanel();
    state.title = SHELL;
    await retryCodex(intent, actions);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({ workspaceId: 'ws-1', tabId: 'tab-a', resumeSessionId: 's-1' });
    expect(log).toEqual(['starting tab-a', 'submit tab-a gen-2']);
  });

  it('never tells an agent to quit that started during the wait: the server decides', async () => {
    const { log, state, actions } = makePanel();
    state.title = SHELL;
    vi.stubGlobal('fetch', async () => { state.title = CODEX; return { ok: true, json: async () => prepared }; });
    await retryCodex(intent, actions);
    expect(log).toEqual(['starting tab-a', 'submit tab-a gen-2']);
  });

  // The server types only into the launch's own tab, and only into a shell there (#203 r1 (3)).
  it.each([['a program runs', {}], ['the pane shows another tab', { title: SHELL, pane: { ...B } }]])('gives the launch to the server when %s, and types nothing', async (_name, change) => {
    stubPrepare();
    const { log, state, actions } = makePanel();
    Object.assign(state, change);
    await retryCodex(intent, actions);
    expect(log).toEqual(['starting tab-a', 'submit tab-a gen-2']);
  });
});

describe('notStartedMessage', () => {
  const t = (key: string, values?: Record<string, string>) => `${key}${values ? ` ${JSON.stringify(values)}` : ''}`;
  const pending = { ...A, command: 'codex', resumeSessionId: null, sentAt: NOW };

  it('names the tab of a codex that did not start again; a tab the panel lacks gets the plain message; claude its own', () => {
    expect(notStartedMessage({ ...pending, codex: intent }, [{ id: 'tab-a', name: 'build' }], t)).toBe('codexNotStartedAgainIn {"tab":"build"}');
    expect(notStartedMessage({ ...pending, codex: intent }, [{ id: 'tab-b', name: 'other' }], t)).toBe('codexNotStartedAgain');
    expect(notStartedMessage(pending, [{ id: 'tab-a', name: 'build' }], t)).toBe('claudeNotStartedAgain');
  });
});
