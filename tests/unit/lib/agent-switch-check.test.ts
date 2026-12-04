import fs from 'fs';
import path from 'path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PaneAgentModePrompt from '@/components/features/workspace/pane-agent-mode-prompt';
import { applyAgentCheckResult, type IAgentCheckResponse } from '@/lib/agent-check';
import {
  checkBeforeAgentSwitch,
  runAgentModeSwitch,
  SECOND_INTERRUPT_MS,
  type IAgentSwitchActions,
} from '@/lib/agent-switch-check';
import type { TAgentPanelType } from '@/lib/agent-panel-types';
import { forgetPendingRestart, takePendingRestart } from '@/lib/waiting-agent-restarts';

// #188 r1 (1), r2: the agent-mode switch sends ^C twice and starts a new command. It asks check-agent first, and only
// the prompt's own agent, known to run, is restarted. Both panels call `runAgentModeSwitch`.

const store = vi.hoisted(() => ({ setDetectedAgent: vi.fn() }));
vi.mock('@/hooks/use-tab-store', () => ({ default: { getState: () => store } }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));

const answer = (status: number, body: unknown) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const running = (over: Record<string, unknown> = {}) =>
  answer(200, { running: true, sessionId: 's-new', resumable: true, providerPanelType: 'claude-code', ...over });

/** The command that waits for tab-a, taken off the shared list. */
const waitingForA = () => takePendingRestart({ tabId: 'tab-a', sessionName: 'pt-a', title: 'bash|~' })?.pending ?? null;

beforeEach(() => {
  store.setDetectedAgent.mockClear();
  forgetPendingRestart('tab-a');
});

describe('checkBeforeAgentSwitch', () => {
  it('restarts only the agent of the prompt, with the session the check names', async () => {
    const fetchCheck = vi.fn(running());
    expect(await checkBeforeAgentSwitch('pt a&b', 'claude-code', fetchCheck)).toEqual({ kind: 'restart', resumeSessionId: 's-new' });
    expect(fetchCheck).toHaveBeenCalledWith('/api/check-agent?session=pt%20a%26b');
    expect(await checkBeforeAgentSwitch('s', 'claude-code', running({ resumable: false }))).toEqual({ kind: 'restart', resumeSessionId: null });
    expect(await checkBeforeAgentSwitch('s', 'claude-code', running({ sessionId: null }))).toEqual({ kind: 'restart', resumeSessionId: null });
  });

  it.each([
    ['no agent runs', answer(200, { running: false, sessionId: null })],
    ['another agent runs', running({ providerPanelType: 'codex-cli' })],
  ])('closes the prompt when %s', async (_name, fetchCheck) => {
    expect(await checkBeforeAgentSwitch('s', 'claude-code', fetchCheck)).toEqual({ kind: 'close' });
  });

  it.each([
    ['an unknown session', answer(503, { error: 'read-failed', code: 'unreadable' }), 'unknown'],
    ['a runner that is down', answer(503, { error: 'read-failed', code: 'ERUNNERDOWN' }), 'runner'],
    ['a refused read', answer(503, { error: 'read-failed', code: 'EACCES' }), 'access'],
    ['another failed answer', answer(500, { running: true, providerPanelType: 'claude-code' }), 'unknown'],
    ['a failed answer with no JSON', answer(502, '<html>'), 'unknown'],
    ['an answer with no JSON', answer(200, '<html>'), 'unknown'],
    ['an answer that names no state', answer(200, {}), 'unknown'],
    ['a running agent of no known kind', running({ providerPanelType: 'other' }), 'unknown'],
    ['no answer', async () => { throw new TypeError('fetch failed'); }, 'unknown'],
  ] as const)('refuses the restart for %s', async (_name, fetchCheck, reason) => {
    expect(await checkBeforeAgentSwitch('s', 'claude-code', fetchCheck)).toEqual({ kind: 'refused', reason });
  });
});

/** A panel that shows tab-a (session pt-a) in terminal mode with an open prompt, and records what the switch does. */
const makePanel = (over: Partial<IAgentSwitchActions> = {}) => {
  const log: string[] = [];
  const pane = { tabId: 'tab-a', sessionName: 'pt-a', panelType: 'terminal' };
  const state = { promptOpen: true, socketOpen: true, inFlight: [] as string[][] };
  const actions: IAgentSwitchActions = {
    connected: true,
    inFlight: new Set(),
    onInFlightChange: (ids) => { state.inFlight.push([...ids]); },
    pane: () => ({ ...pane }),
    isPromptOpen: () => state.promptOpen,
    closePrompt: () => { state.promptOpen = false; log.push('close'); },
    changePanel: (next) => { pane.panelType = next; log.push(`panel ${next}`); },
    showRefusal: (reason) => { log.push(`refused ${reason}`); },
    ensureInstalled: async (provider) => { log.push(`installed ${provider}`); return true; },
    launchCodex: async (id) => { log.push(`codex ${id}`); },
    buildClaudeCommand: async (tabId, id) => { log.push(`build ${tabId} ${id}`); return `claude ${id}`; },
    showStarting: (tabId) => { log.push(`starting ${tabId}`); },
    sendInterrupt: () => {
      if (state.socketOpen) log.push(`^C ${pane.tabId}/${pane.sessionName}`);
      return state.socketOpen;
    },
    fetchCheck: running(),
    ...over,
  };
  const run = async (panelType: TAgentPanelType = 'claude-code') => {
    const done = runAgentModeSwitch({ tabId: 'tab-a', panelType }, actions);
    await vi.advanceTimersByTimeAsync(SECOND_INTERRUPT_MS);
    await done;
  };
  return { log, pane, state, actions, run };
};

describe('runAgentModeSwitch', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('restarts a running claude: the panel, the command of the fresh session, then two ^C', async () => {
    const panel = makePanel();
    await panel.run();
    expect(panel.log).toEqual(['close', 'panel claude-code', 'installed claude', 'build tab-a s-new', '^C tab-a/pt-a', 'starting tab-a', '^C tab-a/pt-a']);
    expect(waitingForA()).toEqual({ tabId: 'tab-a', sessionName: 'pt-a', command: 'claude s-new', resumeSessionId: 's-new', sentAt: Date.now() - SECOND_INTERRUPT_MS });
  });

  it('keeps no command when the socket is not open for the first ^C, or for the second one', async () => {
    const first = makePanel();
    first.state.socketOpen = false;
    await first.run();
    expect(first.log).toEqual(['close', 'panel claude-code', 'installed claude', 'build tab-a s-new']);
    expect(waitingForA()).toBeNull();
    const second = makePanel({ showStarting: () => { second.state.socketOpen = false; } });
    await second.run();
    expect(second.log.filter((line) => line.startsWith('^C'))).toHaveLength(1);
    expect(waitingForA()).toBeNull();
  });

  it.each([
    ['tab', { tabId: 'tab-b' }],
    ['session', { sessionName: 'pt-b' }],
  ])('builds no command when the pane shows another %s after the install check', async (_name, moved) => {
    const panel = makePanel();
    panel.actions.ensureInstalled = async () => { Object.assign(panel.pane, moved); return true; };
    await panel.run();
    expect(panel.log).toEqual(['close', 'panel claude-code']);
  });

  it.each([
    ['is refused and keeps the prompt when the pane is unknown', answer(503, { error: 'read-failed', code: 'unreadable' }), ['refused unknown'], true],
    ['only closes the prompt when no agent runs', answer(200, { running: false }), ['close'], false],
    ['only closes the prompt when another agent runs', running({ providerPanelType: 'grok-cli' }), ['close'], false],
  ] as const)('%s', async (_name, fetchCheck, log, promptOpen) => {
    const panel = makePanel({ fetchCheck });
    await panel.run();
    expect(panel.log).toEqual(log);
    expect(panel.state.promptOpen).toBe(promptOpen);
  });

  it('a Retry after a refusal runs the switch, also when the prompt is no longer open', async () => {
    const panel = makePanel({ fetchCheck: answer(503, { error: 'read-failed', code: 'unreadable' }) });
    await panel.run();
    panel.state.promptOpen = false;
    panel.actions.fetchCheck = running();
    await panel.run();
    expect(panel.log.filter((line) => line.startsWith('^C'))).toHaveLength(2);
  });

  it('a Retry after a switch that worked does nothing', async () => {
    const panel = makePanel();
    await panel.run();
    const count = panel.log.length;
    await panel.run();
    expect(panel.log).toHaveLength(count);
  });

  it('a second click during the check does nothing; the tab is in flight until the last ^C', async () => {
    let release: (response: Response) => void = () => {};
    const fetchCheck = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; }));
    const panel = makePanel({ fetchCheck });
    const first = runAgentModeSwitch({ tabId: 'tab-a', panelType: 'claude-code' }, panel.actions);
    await runAgentModeSwitch({ tabId: 'tab-a', panelType: 'claude-code' }, panel.actions);
    expect(fetchCheck).toHaveBeenCalledTimes(1);
    expect(panel.state.inFlight).toEqual([['tab-a']]);
    release(await running()());
    await vi.advanceTimersByTimeAsync(SECOND_INTERRUPT_MS);
    await first;
    expect(panel.log.filter((line) => line.startsWith('^C'))).toHaveLength(2);
    expect(panel.state.inFlight).toEqual([['tab-a'], []]);
  });

  it('a switch of one tab does not block another, and one that throws ends', async () => {
    const panel = makePanel({ ensureInstalled: async () => { throw new Error('x'); } });
    panel.actions.inFlight.add('tab-b');
    await expect(runAgentModeSwitch({ tabId: 'tab-a', panelType: 'claude-code' }, panel.actions)).rejects.toThrow('x');
    expect([...panel.actions.inFlight]).toEqual(['tab-b']);
  });

  it.each([
    ['tab', { tabId: 'tab-b' }],
    ['session', { sessionName: 'pt-b' }],
  ])('does nothing more when the pane shows another %s after the check', async (_name, moved) => {
    const panel = makePanel();
    panel.actions.fetchCheck = async () => { Object.assign(panel.pane, moved); return running()(); };
    await panel.run();
    expect(panel.log).toEqual([]);
  });

  it('does nothing more when the person closes the prompt during the check', async () => {
    const panel = makePanel();
    panel.actions.fetchCheck = async () => { panel.state.promptOpen = false; return running()(); };
    await panel.run();
    expect(panel.log).toEqual([]);
  });

  it.each([
    ['tab', { tabId: 'tab-b' }],
    ['session', { sessionName: 'pt-b' }],
  ])('sends no ^C when the pane shows another %s while the command is built', async (_name, moved) => {
    const panel = makePanel();
    panel.actions.buildClaudeCommand = async () => { Object.assign(panel.pane, moved); return 'claude'; };
    await panel.run();
    expect(panel.log.filter((line) => line.startsWith('^C'))).toEqual([]);
    expect(waitingForA()).toBeNull();
  });

  it.each([
    ['tab', { tabId: 'tab-b' }],
    ['session', { sessionName: 'pt-b' }],
  ])('sends no second ^C to another %s, and drops the command', async (_name, moved) => {
    const panel = makePanel();
    const sendInterrupt = panel.actions.sendInterrupt;
    panel.actions.sendInterrupt = () => { const sent = sendInterrupt(); Object.assign(panel.pane, moved); return sent; };
    await panel.run();
    expect(panel.log.filter((line) => line.startsWith('^C'))).toEqual(['^C tab-a/pt-a']);
    expect(waitingForA()).toBeNull();
  });

  it('sends nothing when claude is not installed or its command cannot be built', async () => {
    const absent = makePanel({ ensureInstalled: async () => false });
    await absent.run();
    const failed = makePanel({ buildClaudeCommand: async () => null });
    await failed.run();
    for (const panel of [absent, failed]) expect(panel.log.some((line) => /^(\^C|starting)/.test(line))).toBe(false);
  });

  it('hands codex the fresh session, and changes only the panel of a running grok', async () => {
    const codex = makePanel({ fetchCheck: running({ providerPanelType: 'codex-cli' }) });
    await codex.run('codex-cli');
    expect(codex.log).toEqual(['close', 'panel codex-cli', 'installed codex', 'codex s-new']);
    const grok = makePanel({ fetchCheck: running({ providerPanelType: 'grok-cli' }) });
    await grok.run('grok-cli');
    expect(grok.log).toEqual(['close', 'panel grok-cli']);
  });

  it('changes only the panel when the terminal is not connected, with no check', async () => {
    const fetchCheck = vi.fn(running());
    const panel = makePanel({ connected: false, fetchCheck });
    await panel.run();
    expect(panel.log).toEqual(['close', 'panel claude-code']);
    expect(fetchCheck).not.toHaveBeenCalled();
  });
});

describe('PaneAgentModePrompt', () => {
  const html = (switching: boolean) => renderToStaticMarkup(
    createElement(PaneAgentModePrompt, { modeName: 'Claude', switching, onSwitch: () => {}, onDismiss: () => {} }),
  );

  it('disables the switch button while the switch runs', () => {
    expect(html(true)).toMatch(/<button[^>]*\sdisabled=""[^>]*>switchMode/);
    expect(html(false)).not.toMatch(/\sdisabled=""/);
  });
});

describe('applyAgentCheckResult', () => {
  it('keeps the last known agent on a read failure; an answered check sets it', () => {
    expect(applyAgentCheckResult('tab-a', { error: 'read-failed', code: 'unreadable' } as IAgentCheckResponse)).toBeNull();
    expect(store.setDetectedAgent).not.toHaveBeenCalled();
    expect(applyAgentCheckResult('tab-a', { running: false, checkedAt: 5 })).toEqual({ running: false, checkedAt: 5 });
    expect(store.setDetectedAgent).toHaveBeenCalledWith('tab-a', { running: false, checkedAt: 5 });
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

describe.each(['src/components/features/workspace/pane-container.tsx', 'src/components/features/mobile/mobile-surface-view.tsx'])('%s', (file) => {
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8');

  it('the switch goes through the shared function only, with the live refs, Retry and the disabled button', () => {
    const body = between(source, 'const switchToAgentMode = useCallback', 'switchToAgentModeRef.current = switchToAgentMode;');
    expect(body).toContain('=> runAgentModeSwitch(prompt, {');
    expect(body).not.toContain('await checkBeforeAgentSwitch');
    expect(body).toContain('pane: readPane,');
    const pane = between(source, 'const readPane = useCallback', '}, []);');
    expect(pane).toContain('const tabId = activeTabIdRef.current;');
    expect(pane).toContain('sessionName: connectedSessionRef.current');
    expect(body).toContain('READ_FAILURE_LABEL_KEYS[reason]');
    expect(body).toContain('switchToAgentModeRef.current(prompt)');
    expect(source.match(/sendStdin\('\\x03'\)/g)).toHaveLength(1);
    expect(source).toContain('switching={switchingTabIds.has(agentModePrompt.tabId)}');
  });

  it('a check that could not read the session leaves the prompt as it is', () => {
    const body = between(source, 'const handleAgentCheckResult = useCallback', 'setAgentModePrompt(');
    expect(body).toContain('if (isReadFailedBody(data)) return;');
  });

  it('every locale names the refusal', () => {
    for (const locale of fs.readdirSync(path.join(ROOT, 'messages'))) {
      const terminal = JSON.parse(fs.readFileSync(path.join(ROOT, 'messages', locale, 'terminal.json'), 'utf8')) as Record<string, string>;
      expect(terminal.agentSwitchReadFailed, locale).toBeTruthy();
      expect(terminal.retryAction, locale).toBeTruthy();
    }
  });
});
