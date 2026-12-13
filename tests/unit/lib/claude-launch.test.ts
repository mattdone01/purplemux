import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  prepareNewClaude,
  relaunchWaitingAgent,
  restartClaude,
  retryClaude,
  startClaude,
  type IClaudeLaunchActions,
} from '@/lib/claude-launch';
import {
  dropPendingRestart,
  expirePendingRestart,
  forgetPendingRestart,
  forgetPendingRestartOfSession,
  PENDING_RESTART_LIMIT_MS,
  putBackPendingRestart,
  takePendingRestart,
  waitForShell,
  type IPendingAgentRestart,
} from '@/lib/waiting-agent-restarts';

// #188 r3 (4), #195 r1: a claude command goes only to the tab that the person clicked in, and only into its shell. The
// commands that wait for a shell are one list for every panel, and an old one is never typed.

const NOW = 1_700_000_000_000;
const SHELL = 'bash|~/code';
const CLAUDE = 'claude|~/code';
const A = { tabId: 'tab-a', sessionName: 'pt-a' };
const B = { tabId: 'tab-b', sessionName: 'pt-b' };
const pendingIn = (tab: typeof A, over: Partial<IPendingAgentRestart> = {}): IPendingAgentRestart =>
  ({ ...tab, command: `claude ${tab.tabId}`, resumeSessionId: null, sentAt: NOW, ...over });
const inShell = (tab: typeof A) => takePendingRestart({ ...tab, title: SHELL });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  for (const { tabId } of [A, B]) forgetPendingRestart(tabId);
});
afterEach(() => { vi.useRealTimers(); });

/** A panel that shows tab-a with a running claude, and records what is typed, with the tab it goes to. */
const makePanel = (over: Partial<IClaudeLaunchActions> = {}) => {
  const log: string[] = [];
  const state = { pane: { ...A } as { tabId: string | null; sessionName: string | null }, title: CLAUDE, open: true, recorded: true, submitted: true };
  const actions: IClaudeLaunchActions = {
    pane: () => ({ ...state.pane }),
    title: () => state.title,
    ensureInstalled: async () => { log.push('installed'); return true; },
    buildClaudeCommand: async (tabId, id) => { log.push(`build ${tabId} ${id}`); return `claude ${id ?? 'new'}`; },
    send: (data) => {
      if (state.open) log.push(`type ${state.pane.tabId} ${JSON.stringify(data)}`);
      return state.open;
    },
    showStarting: (tabId) => { log.push(`starting ${tabId}`); },
    showNotStarted: (pending) => { log.push(`not started ${pending.tabId}`); },
    recordLaunch: async (tabId) => { log.push(`record ${tabId}`); return state.recorded; },
    submitCodex: async (intent) => { log.push(`submit ${intent.tabId} ${intent.generation}`); return state.submitted; },
    ...over,
  };
  return { log, state, actions };
};

describe('the waiting claude commands', () => {
  it('gives each command once, to its own tab and session; the other tab keeps its own', () => {
    waitForShell(pendingIn(A));
    waitForShell(pendingIn(B));
    expect(inShell(B)).toEqual({ pending: pendingIn(B), expired: false });
    expect(inShell(B)).toBeNull();
    expect(inShell(A)).toEqual({ pending: pendingIn(A), expired: false });
  });

  it.each([
    ['another session of the tab', { ...A, sessionName: 'pt-b', title: SHELL }],
    ['no session', { tabId: 'tab-a', sessionName: null, title: SHELL }],
    ['no tab', { tabId: null, sessionName: 'pt-a', title: SHELL }],
    ['claude in the pane', { ...A, title: CLAUDE }],
    ['another program in the pane', { ...A, title: 'vim|~' }],
    ['no title yet', { ...A, title: '' }],
  ])('keeps the command for %s', (_name, pane) => {
    waitForShell(pendingIn(A));
    expect(takePendingRestart(pane)).toBeNull();
    expect(inShell(A)?.pending).toEqual(pendingIn(A));
  });

  it('a command is good up to the limit, and expired after it; an expired one is off the list', () => {
    waitForShell(pendingIn(A));
    expect(takePendingRestart({ ...A, title: SHELL }, NOW + PENDING_RESTART_LIMIT_MS)?.expired).toBe(false);
    waitForShell(pendingIn(A));
    expect(takePendingRestart({ ...A, title: SHELL }, NOW + PENDING_RESTART_LIMIT_MS + 1)?.expired).toBe(true);
    expect(inShell(A)).toBeNull();
  });

  it('an agent session that started in the tab expires the command at once, in that tab only; a newer command is good', () => {
    waitForShell(pendingIn(A));
    waitForShell(pendingIn(B));
    expirePendingRestart('tab-a');
    expirePendingRestart('tab-unknown');
    expect(inShell(A)).toEqual({ pending: pendingIn(A), expired: true });
    expect(inShell(B)?.expired).toBe(false);
    waitForShell(pendingIn(A));
    expirePendingRestart('tab-a');
    waitForShell(pendingIn(A, { command: 'claude newer' }));
    expect(inShell(A)?.expired).toBe(false);
  });

  it('an overtaken command past the limit is dropped with no message, and is off the list', async () => {
    const { log, state, actions } = makePanel();
    state.title = SHELL;
    for (const [age, messages] of [[PENDING_RESTART_LIMIT_MS, ['not started tab-a']], [PENDING_RESTART_LIMIT_MS + 1, []]] as const) {
      log.length = 0;
      waitForShell(pendingIn(A, { sentAt: NOW - age }));
      expirePendingRestart('tab-a');
      await relaunchWaitingAgent(actions, { record: false });
      expect(log).toEqual(messages);
      vi.setSystemTime(NOW - age);
      expect(inShell(A)).toBeNull();
      vi.setSystemTime(NOW);
    }
  });

  it('a restart of one session drops the command of that session only', () => {
    waitForShell(pendingIn(A));
    waitForShell(pendingIn(B));
    forgetPendingRestartOfSession('pt-a');
    expect(inShell(A)).toBeNull();
    expect(inShell(B)?.pending).toEqual(pendingIn(B));
  });

  it('a drop or a put-back leaves a newer command of the same tab; a put-back keeps its age', () => {
    const older = pendingIn(A);
    const newer = pendingIn(A, { command: 'claude newer' });
    waitForShell(newer);
    dropPendingRestart(older);
    putBackPendingRestart(older);
    expect(inShell(A)?.pending).toBe(newer);
    putBackPendingRestart(older);
    expect(takePendingRestart({ ...A, title: SHELL }, NOW + PENDING_RESTART_LIMIT_MS + 1)).toEqual({ pending: older, expired: true });
    waitForShell(older);
    dropPendingRestart(older);
    expect(inShell(A)).toBeNull();
  });
});

describe('prepareNewClaude', () => {
  it('builds the command for the tab of the click, new or with a session to resume', async () => {
    const panel = makePanel();
    expect(await prepareNewClaude(A, null, panel.actions)).toEqual({ ...A, command: 'claude new', resumeSessionId: null });
    expect(await prepareNewClaude(A, 's-1', panel.actions)).toEqual({ ...A, command: 'claude s-1', resumeSessionId: 's-1' });
    expect(panel.log).toEqual(['installed', 'build tab-a null', 'installed', 'build tab-a s-1']);
  });

  it.each([['tab', { tabId: 'tab-b' }], ['session', { sessionName: 'pt-b' }]])(
    'does nothing when the pane showed another %s before the call (the wait of the caller)', async (_name, moved) => {
      const panel = makePanel();
      Object.assign(panel.state.pane, moved);
      expect(await prepareNewClaude(A, null, panel.actions)).toBeNull();
      expect(panel.log).toEqual([]);
    });

  it.each([['tab', { tabId: 'tab-b' }], ['session', { sessionName: 'pt-b' }]])(
    'builds no command when the pane shows another %s after the install check', async (_name, moved) => {
      const panel = makePanel();
      panel.actions.ensureInstalled = async () => { Object.assign(panel.state.pane, moved); return true; };
      expect(await prepareNewClaude(A, null, panel.actions)).toBeNull();
      expect(panel.log).toEqual([]);
    });

  it.each([['tab', { tabId: 'tab-b' }], ['session', { sessionName: 'pt-b' }]])(
    'gives no command when the pane shows another %s after the build', async (_name, moved) => {
      const panel = makePanel();
      panel.actions.buildClaudeCommand = async () => { Object.assign(panel.state.pane, moved); return 'claude'; };
      expect(await prepareNewClaude(A, null, panel.actions)).toBeNull();
    });

  it('gives nothing when claude is not installed, the command cannot be built, or no session is connected', async () => {
    expect(await prepareNewClaude(A, null, makePanel({ ensureInstalled: async () => false }).actions)).toBeNull();
    expect(await prepareNewClaude(A, null, makePanel({ buildClaudeCommand: async () => null }).actions)).toBeNull();
    const panel = makePanel();
    panel.state.pane = { tabId: 'tab-a', sessionName: null };
    expect(await prepareNewClaude(panel.state.pane, null, panel.actions)).toBeNull();
    expect(panel.log).toEqual([]);
  });
});

describe('startClaude', () => {
  it('types the command, and no older command of the tab waits any more', async () => {
    const panel = makePanel();
    waitForShell(pendingIn(A));
    waitForShell(pendingIn(B));
    await startClaude(A, 's-1', panel.actions);
    expect(panel.log).toEqual(['installed', 'build tab-a s-1', 'type tab-a "claude s-1\\r"', 'starting tab-a']);
    expect(inShell(A)).toBeNull();
    expect(inShell(B)).not.toBeNull();
  });

  it('types nothing into another tab, and says nothing starts when the socket is not open', async () => {
    const moved = makePanel();
    moved.state.pane = { ...B };
    await startClaude(A, null, moved.actions);
    expect(moved.log).toEqual([]);
    const closed = makePanel();
    closed.state.open = false;
    await startClaude(A, null, closed.actions);
    expect(closed.log).toEqual(['installed', 'build tab-a null']);
  });
});

describe('restartClaude', () => {
  it('sends /exit, and the command waits for the shell from that moment', async () => {
    const panel = makePanel();
    await restartClaude(A, panel.actions);
    expect(panel.log).toEqual(['installed', 'build tab-a null', 'type tab-a "/exit\\r"', 'starting tab-a']);
    expect(inShell(A)?.pending).toEqual({ ...A, command: 'claude new', resumeSessionId: null, sentAt: NOW });
  });

  it('keeps no command when /exit was not sent', async () => {
    const panel = makePanel();
    panel.state.open = false;
    await restartClaude(A, panel.actions);
    expect(panel.log).toEqual(['installed', 'build tab-a null']);
    expect(inShell(A)).toBeNull();
  });
});

describe('relaunchWaitingAgent', () => {
  it('another panel, mounted later, types the command of its tab once the shell is there', async () => {
    const first = makePanel();
    await restartClaude(A, first.actions);
    const second = makePanel();
    await relaunchWaitingAgent(second.actions, { record: false });
    expect(second.log).toEqual([]);
    second.state.title = SHELL;
    await relaunchWaitingAgent(second.actions, { record: false });
    await relaunchWaitingAgent(second.actions, { record: false });
    expect(second.log).toEqual(['type tab-a "claude new\\r"']);
  });

  it('types at once without a record, so nothing can change before it', () => {
    const panel = makePanel();
    panel.state.title = SHELL;
    waitForShell(pendingIn(A));
    void relaunchWaitingAgent(panel.actions, { record: false });
    expect(panel.log).toEqual(['type tab-a "claude tab-a\\r"']);
  });

  it('records the launch first when asked', async () => {
    const panel = makePanel();
    panel.state.title = SHELL;
    waitForShell(pendingIn(A));
    await relaunchWaitingAgent(panel.actions, { record: true });
    expect(panel.log).toEqual(['record tab-a', 'type tab-a "claude tab-a\\r"']);
  });

  it('never types an expired command: it says so', async () => {
    const panel = makePanel();
    panel.state.title = SHELL;
    waitForShell(pendingIn(A, { sentAt: NOW - PENDING_RESTART_LIMIT_MS - 1 }));
    await relaunchWaitingAgent(panel.actions, { record: true });
    await relaunchWaitingAgent(panel.actions, { record: true });
    expect(panel.log).toEqual(['not started tab-a']);
  });

  it('a late session start of the old claude: the command is not typed, and Retry starts the same session', async () => {
    const { log, state, actions } = makePanel();
    const pending = pendingIn(A, { resumeSessionId: 'S1' });
    waitForShell(pending);
    expirePendingRestart('tab-a');
    state.title = SHELL;
    await relaunchWaitingAgent(actions, { record: false });
    expect(log).toEqual(['not started tab-a']);
    await retryClaude(pending, actions);
    expect(log.slice(1)).toEqual(['installed', 'build tab-a S1', 'type tab-a "claude S1\\r"', 'starting tab-a']);
  });

  it('says so when the launch was not recorded', async () => {
    const panel = makePanel();
    Object.assign(panel.state, { title: SHELL, recorded: false });
    waitForShell(pendingIn(A));
    await relaunchWaitingAgent(panel.actions, { record: true });
    expect(panel.log).toEqual(['record tab-a', 'not started tab-a']);
    expect(inShell(A)).toBeNull();
  });

  it.each([
    ['the pane shows another tab', { pane: { ...B } }],
    ['another program runs', { title: 'vim|~' }],
    ['the socket is not open', { open: false }],
  ])('the command waits on when %s after the record', async (_name, change) => {
    const panel = makePanel();
    panel.state.title = SHELL;
    panel.actions.recordLaunch = async () => { Object.assign(panel.state, change); return true; };
    waitForShell(pendingIn(A));
    await relaunchWaitingAgent(panel.actions, { record: true });
    expect(panel.log).toEqual([]);
    expect(inShell(A)?.pending).toEqual(pendingIn(A));
  });
});

describe('relaunchWaitingAgent with a codex launch', () => {
  const codex = { command: 'codex', generation: 'gen-1', workspaceId: 'ws-1', ...A, resumeSessionId: null, preparedAt: NOW };

  it.each([true, false])('submits it to the server once, types nothing and records nothing (record %s)', async (record) => {
    const panel = makePanel();
    waitForShell(pendingIn(A, { codex }));
    await relaunchWaitingAgent(panel.actions, { record });
    expect(panel.log).toEqual([]);
    panel.state.title = SHELL;
    await relaunchWaitingAgent(panel.actions, { record });
    await relaunchWaitingAgent(panel.actions, { record });
    expect(panel.log).toEqual(['submit tab-a gen-1']);
  });

  it('a submit that the server refused says so, with Retry, and nothing waits', async () => {
    const panel = makePanel();
    Object.assign(panel.state, { title: SHELL, submitted: false });
    waitForShell(pendingIn(A, { codex }));
    await relaunchWaitingAgent(panel.actions, { record: false });
    expect(panel.log).toEqual(['submit tab-a gen-1', 'not started tab-a']);
    expect(inShell(A)).toBeNull();
  });

  it('never submits an expired one: it says so', async () => {
    const panel = makePanel();
    panel.state.title = SHELL;
    waitForShell(pendingIn(A, { codex, sentAt: NOW - PENDING_RESTART_LIMIT_MS - 1 }));
    await relaunchWaitingAgent(panel.actions, { record: true });
    expect(panel.log).toEqual(['not started tab-a']);
  });
});

describe('retryClaude', () => {
  const pending = pendingIn(A, { resumeSessionId: 's-1' });

  it('builds the command again for the same session, and types it into the shell', async () => {
    const panel = makePanel();
    panel.state.title = SHELL;
    await retryClaude(pending, panel.actions);
    expect(panel.log).toEqual(['installed', 'build tab-a s-1', 'type tab-a "claude s-1\\r"', 'starting tab-a']);
  });

  it('types nothing when a program runs, before or after the waits, or when the pane shows another tab', async () => {
    const runs = makePanel();
    await retryClaude(pending, runs.actions);
    expect(runs.log).toEqual([]);
    const starts = makePanel();
    starts.state.title = SHELL;
    starts.actions.buildClaudeCommand = async () => { starts.state.title = CLAUDE; return 'claude'; };
    await retryClaude(pending, starts.actions);
    expect(starts.log).toEqual(['installed']);
    const moved = makePanel();
    Object.assign(moved.state, { title: SHELL, pane: { ...B } });
    await retryClaude(pending, moved.actions);
    expect(moved.log).toEqual([]);
  });
});

const ROOT = path.resolve(__dirname, '../../..');
const between = (source: string, from: string, to: string): string => {
  const start = source.indexOf(from);
  expect(start, from).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return source.slice(start, end);
};

// No DOM renderer exists for these two panels, so the pins hold their wiring to the functions above.
describe.each(['src/components/features/workspace/pane-container.tsx', 'src/components/features/mobile/mobile-surface-view.tsx'])('%s', (file) => {
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8');

  it('types a claude command only through the shared functions, with the live refs', () => {
    const actions = between(source, 'const claudeActions = useMemo', ']);');
    for (const line of ['pane: readPane,', 'title: () => lastTitleRef.current,', 'send: sendStdin,', 'recordLaunch: markAgentLaunch,', 'void retryClaude(pending, claudeActionsRef.current)']) {
      expect(actions).toContain(line);
    }
    expect(source.match(/fetchClaudeLaunchCommand\(/g)).toHaveLength(1);
    expect(source).not.toContain("sendStdin('/exit");
    // Grok's and Agy's commands are the two left here.
    expect(source.match(/endStdin\(`/g)).toHaveLength(2);
    expect(source).not.toContain('waiting-agent-restarts');
  });

  it.each([
    ['the mode switcher', 'const handleStartAgentRequest = ', 'window.addEventListener', "provider === 'claude' && !showsTarget(target, readPane())", 'startClaude(target, null, claudeActions)'],
    ['New from the session list', 'const handleNewClaudeFromSessionList = ', '}, [', '!showsTarget(target, readPane())', 'startClaude(target, null, claudeActions)'],
    ['resume from the session list', 'const handleSelectAgentSession = ', '}, [', '!showsTarget(target, readPane())', 'startClaude(target, session.sessionId, claudeActions)'],
  ])('%s reads the pane before its first wait, and starts claude only there', (_name, from, to, guard, start) => {
    const body = between(source, from, to);
    const read = body.indexOf('const target = readPane();');
    expect(read).toBeGreaterThanOrEqual(0);
    expect(body.indexOf('await ')).toBeGreaterThan(read);
    expect(body.indexOf(guard)).toBeGreaterThan(body.indexOf('await '));
    expect(body.indexOf(start)).toBeGreaterThan(body.indexOf(guard));
  });

  it('New and Restart take the pane of the click; a title change and a quit relaunch what waits', () => {
    expect(between(source, 'const handleNewClaudeSession = ', '}, [')).toContain('startClaude(readPane(), null, claudeActions)');
    expect(between(source, 'const handleRestartClaudeSession = ', '}, [')).toContain('restartClaude(readPane(), claudeActions)');
    const title = between(source, 'onTitleChange: (title) => {', 'fetch(');
    expect(title.indexOf('relaunchAgentRef.current({ record: false })')).toBeGreaterThan(title.indexOf('lastTitleRef.current = title;'));
    expect(source).toContain('void relaunchWaitingAgent(claudeActions, { record: true });\n  }, [agentProcess, claudeActions, status]);');
  });

  it('a claude that did not start again shows the session list of its own tab, and the message', () => {
    const body = between(source, 'showNotStarted: (pending) => {', 'recordLaunch:');
    expect(body.indexOf("useTabStore.getState().setSessionView(pending.tabId, 'session-list');")).toBeGreaterThanOrEqual(0);
    expect(body).toMatch(/toast\.error\(notStartedMessage\(pending, tabsRef\.current, tt?\)/);
  });

  it('a browser tab leaves no session connected, so the tab before it connects again and its waiting command is typed', () => {
    const effect = between(source, "if (tab.panelType === 'web-browser') {", 'connect(tab.sessionName');
    const browser = between(effect, "if (tab.panelType === 'web-browser') {", 'return;');
    expect(browser).toContain('connectedSessionRef.current = null;');
    expect(browser).toContain("lastTitleRef.current = '';");
    expect(effect.indexOf('reset()')).toBeGreaterThan(effect.indexOf('if (connectedSessionRef.current === tab.sessionName) return;'));
  });

  it('a panel that is gone shows no session', () => {
    expect(source).toContain('useEffect(() => () => { connectedSessionRef.current = null; }, []);');
  });

  it('every locale names the agent that did not start again', () => {
    for (const locale of fs.readdirSync(path.join(ROOT, 'messages'))) {
      const terminal = JSON.parse(fs.readFileSync(path.join(ROOT, 'messages', locale, 'terminal.json'), 'utf8')) as Record<string, string>;
      expect(terminal.claudeNotStartedAgain, locale).toBeTruthy();
      expect(terminal.codexNotStartedAgain, locale).toBeTruthy();
      expect(terminal.codexNotStartedAgainIn, locale).toContain('{tab}');
    }
  });
});
