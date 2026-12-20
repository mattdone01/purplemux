import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { Plus, WifiOff } from 'lucide-react';
import { useTranslations } from 'next-intl';
import Spinner from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import type { IDiffSettings, ITab, TPanelType } from '@/types/terminal';
import WebBrowserPanel from '@/components/features/workspace/web-browser-panel';
import DiffPanel from '@/components/features/workspace/diff-panel';
import useTerminal from '@/hooks/use-terminal';
import useTerminalWebSocket from '@/hooks/use-terminal-websocket';
import useTabMetadataStore from '@/hooks/use-tab-metadata-store';
import TerminalContainer from '@/components/features/workspace/terminal-container';
import ConnectionStatus from '@/components/features/workspace/connection-status';
import MobileClaudeCodePanel from '@/components/features/mobile/mobile-claude-code-panel';
import MobileCodexPanel from '@/components/features/mobile/mobile-codex-panel';
import MobileGrokPanel from '@/components/features/mobile/mobile-grok-panel';
import { fetchGrokLaunchCommand } from '@/lib/providers/grok/client';
import MobileAgyPanel from '@/components/features/mobile/mobile-agy-panel';
import { fetchAgyLaunchCommand } from '@/lib/providers/agy/client';
import { panelTypeForProviderId } from '@/lib/agent-panel-types';
import AgentSessionsPanel from '@/components/features/workspace/agent-sessions-panel';
import MobileTerminalToolbar from '@/components/features/mobile/mobile-terminal-toolbar';
import PaneAgentModePrompt from '@/components/features/workspace/pane-agent-mode-prompt';
import { formatTabTitle, isShellProcess } from '@/lib/tab-title';
import { isAppShortcut, isClearShortcut, isFocusInputShortcut, isShiftEnter } from '@/lib/keyboard-shortcuts';
import type { TCliState } from '@/types/timeline';
import useTerminalTheme from '@/hooks/use-terminal-theme';
import useTabStore, { getInitialTabStateFromLayoutTab, selectSessionView } from '@/hooks/use-tab-store';
import { useLayoutStore } from '@/hooks/use-layout';
import useConfigStore, { type TGitAskProvider } from '@/hooks/use-config-store';
import { resolveLineHeight } from '@/lib/terminal-line-height';
import { normalizeAgentTerminalSize, resolveLiveResize } from '@/lib/terminal-size';
import useTrustPromptDetector from '@/hooks/use-trust-prompt-detector';
import useCodexUpdatePromptDetector from '@/hooks/use-codex-update-prompt-detector';
import { useAgentInstallCheck, type TAgentInstallProvider } from '@/hooks/use-agent-install-check';
import { fetchClaudeLaunchCommand } from '@/lib/providers/claude/client';
import {
  prepareCodexBrowserLaunch,
  submitCodexBrowserLaunch,
  type ICodexBrowserLaunchIntent,
} from '@/lib/codex-browser-launch';
import { launchCodex, notStartedMessage, retryCodex, type ICodexLaunchActions } from '@/lib/codex-launch';
import { sessionEndStep } from '@/lib/session-end';
import { sendWebPrompt } from '@/lib/web-prompt-client';
import { toast } from 'sonner';
import type { IAgentSessionEntry } from '@/hooks/use-agent-sessions';
import {
  applyAgentCheckResult,
  isAgentPanelType,
  type IAgentCheckResponse,
  type TAgentPanelType,
} from '@/lib/agent-check';
import { runAgentModeSwitch } from '@/lib/agent-switch-check';
import {
  relaunchWaitingAgent,
  restartClaude,
  retryClaude,
  showsTarget,
  startClaude,
  type IClaudeLaunchActions,
} from '@/lib/claude-launch';
import { isReadFailedBody, READ_FAILURE_LABEL_KEYS } from '@/lib/timeline-read-failure';
import { reloadForReconnectRecovery } from '@/lib/ws-reload-recovery';


interface ITermActions {
  write: (data: Uint8Array) => void;
  reset: () => void;
  fit: () => { cols: number; rows: number };
  focus: () => void;
  getBufferText: () => string;
}

interface IWsActions {
  sendStdin: (data: string) => boolean;
  sendResize: (cols: number, rows: number) => void;
  armSelection: () => void;
  requestSelection: () => Promise<string>;
}

interface IAgentModePrompt {
  tabId: string;
  providerId: string;
  displayName: string;
  panelType: TAgentPanelType;
  sessionId: string | null;
  resumable: boolean;
}

const NOOP_TERM_ACTIONS: ITermActions = {
  write: () => {},
  reset: () => {},
  fit: () => ({ cols: 40, rows: 24 }),
  focus: () => {},
  getBufferText: () => '',
};

const NOOP_WS_ACTIONS: IWsActions = {
  sendStdin: () => false,
  sendResize: () => {},
  armSelection: () => {},
  requestSelection: () => Promise.resolve(''),
};

interface IMobileSurfaceViewProps {
  paneId: string;
  tabs: ITab[];
  activeTabId: string | null;
  panelType: TPanelType;
  onCreateTab: (paneId: string, panelType?: TPanelType, command?: string) => Promise<ITab | null>;
  onDeleteTab: (paneId: string, tabId: string) => Promise<void>;
  onSwitchTab: (paneId: string, tabId: string) => void;
  onRemoveTabLocally: (paneId: string, tabId: string) => void;
  onUpdateTabPanelType: (paneId: string, tabId: string, panelType: TPanelType) => void;
  onUpdateDiffSettings: (patch: Partial<IDiffSettings>) => void;
  onCliStateChange?: (state: TCliState) => void;
  onOpenNewTabDialog?: () => void;
}

const MOBILE_FONT_SIZE = 11;

const MobileSurfaceView = ({
  paneId,
  tabs,
  activeTabId,
  panelType,
  onCreateTab,
  onDeleteTab,
  onSwitchTab,
  onRemoveTabLocally: _onRemoveTabLocally,
  onUpdateTabPanelType,
  onUpdateDiffSettings,
  onCliStateChange,
  onOpenNewTabDialog,
}: IMobileSurfaceViewProps) => {
  const t = useTranslations('mobile');
  const tt = useTranslations('terminal');
  const tl = useTranslations('timeline');
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const isClaudeCode = panelType === 'claude-code';
  const isCodex = panelType === 'codex-cli';
  const isGrok = panelType === 'grok-cli';
  const isAgy = panelType === 'agy-cli';
  const isAgentSessionList = panelType === 'agent-sessions';
  const isAgentPanel = isAgentPanelType(panelType);
  const usesHiddenTerminal = isAgentPanel || isAgentSessionList;
  const isWebBrowser = panelType === 'web-browser';
  const isDiff = panelType === 'diff';
  const { ensureAgentInstalled, installDialogs } = useAgentInstallCheck();

  const activeTabCwd = useTabMetadataStore(
    (state) => (activeTabId ? state.metadata[activeTabId]?.cwd : undefined),
  );
  const layoutWsId = useLayoutStore((state) => state.workspaceId);
  const diffSettings = useLayoutStore((state) => state.layout?.diffSettings);

  const { theme: terminalTheme } = useTerminalTheme();
  const configLineHeight = useConfigStore((s) => s.lineHeight);
  const configLineHeightCustom = useConfigStore((s) => s.lineHeightCustom);
  const [hasEverConnected, setHasEverConnected] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [showTerminal, setShowTerminal] = useState(true);

  const termActionsRef = useRef<ITermActions>(NOOP_TERM_ACTIONS);
  const wsActionsRef = useRef<IWsActions>(NOOP_WS_ACTIONS);
  const connectedSessionRef = useRef<string | null>(null);
  const prevConnectedTabIdRef = useRef<string | null>(null);
  const closingTabIdRef = useRef<string | null>(null);
  const [attemptedTabId, setAttemptedTabId] = useState<string | null>(null);

  const showTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waitingForResizeRef = useRef(false);

  const tabsRef = useRef(tabs);
  const activeTabIdRef = useRef(activeTabId);

  useEffect(() => {
    tabsRef.current = tabs;
    activeTabIdRef.current = activeTabId;
  });

  const fetchAndUpdateCwd = useCallback(async () => {
    const tabId = activeTabIdRef.current;
    const tab = tabId ? tabsRef.current.find((t) => t.id === tabId) : null;
    if (!tab) return;
    try {
      const res = await fetch(`/api/layout/cwd?session=${tab.sessionName}`);
      if (!res.ok) return;
      const { cwd } = await res.json();
      if (cwd) useTabMetadataStore.getState().setCwd(tab.id, cwd);
    } catch { /* ignore */ }
  }, []);

  const clearRef = useRef<() => void>(() => {});
  const focusInputRef = useRef<(() => void) | undefined>(undefined);
  const setInputValueRef = useRef<((v: string) => void) | undefined>(undefined);

  const relaunchAgentRef = useRef<(opts: { record: boolean }) => Promise<void>>(async () => {});
  const pendingAgentInputRef = useRef<{ text: string; provider: TGitAskProvider } | null>(null);
  const codexRelaunchRef = useRef<() => void | Promise<void>>(() => {});
  const lastTitleRef = useRef('');
  const agentProcess = useTabStore((s) => activeTabId ? s.tabs[activeTabId]?.agentProcess ?? null : null);
  const claudeSessionId = useTabStore((s) => activeTabId ? s.tabs[activeTabId]?.agentSessionId ?? null : null);
  const sessionView = useTabStore((s) => activeTabId ? selectSessionView(s.tabs, activeTabId) : null);
  const claudeCliState = useTabStore((s) => activeTabId ? s.tabs[activeTabId]?.cliState ?? 'inactive' : 'inactive');
  const agentModeShownTabsRef = useRef<Set<string>>(new Set());
  const [agentModePrompt, setAgentModePrompt] = useState<IAgentModePrompt | null>(null);
  const agentModePromptRef = useRef<IAgentModePrompt | null>(null);
  const agentSwitchesRef = useRef(new Set<string>());
  const [switchingTabIds, setSwitchingTabIds] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    agentModePromptRef.current = agentModePrompt;
  }, [agentModePrompt]);

  const handleAgentCheckResult = useCallback((tabId: string, data: IAgentCheckResponse) => {
    // A check the server could not finish names no state (S5b2-2d): the prompt stays as it is.
    if (isReadFailedBody(data)) return;
    if (data.running !== true || !isAgentPanelType(data.providerPanelType)) {
      setAgentModePrompt((prev) => (prev?.tabId === tabId ? null : prev));
      return;
    }

    const providerId = typeof data.providerId === 'string' && data.providerId
      ? data.providerId
      : data.providerPanelType;
    const promptKey = `${tabId}:${providerId}`;
    if (agentModeShownTabsRef.current.has(promptKey)) return;
    agentModeShownTabsRef.current.add(promptKey);

    const displayName = typeof data.providerDisplayName === 'string' && data.providerDisplayName
      ? data.providerDisplayName
      : providerId;
    setAgentModePrompt({
      tabId,
      providerId,
      displayName,
      panelType: data.providerPanelType,
      sessionId: typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : null,
      resumable: data.resumable === true,
    });
  }, []);

  const { trustPrompt, onTerminalData: onTrustData, onTrustResponse } = useTrustPromptDetector({
    enabled: (isClaudeCode || isCodex) && claudeCliState === 'inactive',
    getBufferText: () => termActionsRef.current.getBufferText(),
    sendStdin: (data) => wsActionsRef.current.sendStdin(data),
  });
  const {
    updatePrompt: codexUpdatePrompt,
    onTerminalData: onCodexUpdateData,
    onRespond: onCodexUpdateResponse,
  } = useCodexUpdatePromptDetector({
    enabled: isCodex && claudeCliState === 'inactive',
    scopeKey: activeTabId,
    getBufferText: () => termActionsRef.current.getBufferText(),
    sendStdin: (data) => wsActionsRef.current.sendStdin(data),
    onUpdated: () => { void codexRelaunchRef.current(); },
  });

  const handleCliStateChange = useCallback((state: TCliState) => {
    onCliStateChange?.(state);
  }, [onCliStateChange]);

   
  const handleInputVisibleChange = useCallback((_visible: boolean) => {}, []);

  const handleCustomKeyEvent = useCallback((event: KeyboardEvent): boolean => {
    if (isAppShortcut(event)) {
      event.preventDefault();
      if (isClearShortcut(event)) clearRef.current();
      if (isFocusInputShortcut(event)) focusInputRef.current?.();
      return false;
    }
    if (isShiftEnter(event)) {
      event.preventDefault();
      wsActionsRef.current.sendStdin('\n');
      return false;
    }
    return true;
  }, []);

  const sendEffectiveResize = useCallback((cols: number, rows: number) => {
    if (isAgentPanel) {
      const { size } = normalizeAgentTerminalSize(cols, rows, true, null);
      wsActionsRef.current.sendResize(size.cols, size.rows);
      return;
    }
    const next = resolveLiveResize(cols, rows);
    if (next) wsActionsRef.current.sendResize(next.cols, next.rows);
  }, [isAgentPanel]);

  const { terminalRef, write, clear, reset, fit, focus, isReady, getBufferText } = useTerminal({
    theme: terminalTheme.colors,
    onSelectionArm: () => wsActionsRef.current.armSelection(),
    requestSelection: () => wsActionsRef.current.requestSelection(),
    fontSize: isAgentPanel ? undefined : MOBILE_FONT_SIZE,
    lineHeight: resolveLineHeight(configLineHeight, configLineHeightCustom),
    onInput: (data) => wsActionsRef.current.sendStdin(data),
    onResize: (cols, rows) => {
      sendEffectiveResize(cols, rows);
      if (waitingForResizeRef.current) {
        if (showTimerRef.current) clearTimeout(showTimerRef.current);
        showTimerRef.current = setTimeout(() => {
          waitingForResizeRef.current = false;
          setShowTerminal(true);
        }, 200);
      }
    },
    onTitleChange: (title) => {
      const tabId = activeTabIdRef.current;
      if (!tabId) return;
      const activeTab = tabsRef.current.find((t) => t.id === tabId);
      if (!activeTab) return;
      if (activeTab.panelType === 'web-browser' || activeTab.panelType === 'agent-sessions') return;
      if (title === lastTitleRef.current) return;
      lastTitleRef.current = title;
      const formatted = formatTabTitle(title, activeTab?.panelType);
      useTabMetadataStore.getState().setTitle(tabId, formatted);
      void relaunchAgentRef.current({ record: false });
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (tab) {
        const prevCheckedAt = useTabStore.getState().tabs[tabId]?.agentProcessCheckedAt ?? 0;
        fetch(`/api/check-agent?session=${tab.sessionName}`)
          .then((res) => res.json())
          .then((data: IAgentCheckResponse) => {
            if (activeTab?.panelType === 'terminal') handleAgentCheckResult(tabId, data);
            const running = data.running === true && isAgentPanelType(data.providerPanelType);
            const current = useTabStore.getState().tabs[tabId];
            if (current && current.agentProcessCheckedAt !== prevCheckedAt) {
              if (current.agentProcess !== running) {
                setTimeout(() => {
                  fetch(`/api/check-agent?session=${tab.sessionName}`)
                    .then((r) => r.json())
                    .then((retryData: IAgentCheckResponse) => {
                      if (activeTab?.panelType === 'terminal') handleAgentCheckResult(tabId, retryData);
                      applyAgentCheckResult(tabId, retryData);
                    })
                    .catch(() => {});
                }, 500);
              }
              return;
            }
            applyAgentCheckResult(tabId, data);
          })
          .catch(() => {});
      }
      fetchAndUpdateCwd();
    },
    customKeyEventHandler: handleCustomKeyEvent,
  });

  useEffect(() => {
    clearRef.current = clear;
  });

  const handleSessionEnded = useCallback(async (sessionName: string) => {
    if (closingTabIdRef.current) return;

    const step = sessionEndStep(tabsRef.current, activeTabIdRef.current, sessionName);
    if (!step) return;

    closingTabIdRef.current = step.closeTabId;
    if (step.showTabId) onSwitchTab(paneId, step.showTabId);
    try {
      await onDeleteTab(paneId, step.closeTabId);
    } finally {
      closingTabIdRef.current = null;
    }
  }, [paneId, onSwitchTab, onDeleteTab]);

  const {
    status,
    retryCount,
    lostAttachNotice,
    disconnectReason,
    connect,
    reconnect,
    sendStdin,
    sendWebStdin,
    sendResize,
    armSelection,
    requestSelection,
  } = useTerminalWebSocket({
    onData: (data) => {
      termActionsRef.current.write(data);
      onTrustData();
      onCodexUpdateData();
    },
    onConnected: (open) => {
      setHasEverConnected(true);
      setAttemptedTabId(activeTabIdRef.current);
      prevConnectedTabIdRef.current = activeTabIdRef.current;
      const tabId = activeTabIdRef.current;
      if (tabId) useTabStore.getState().setTerminalConnected(tabId, true);
      const { cols, rows } = termActionsRef.current.fit();
      sendEffectiveResize(cols, rows);
      // After a lost attach the session is read again only once an attach holds (later_runner_down_ui (4)).
      if (!open.reattaching) fetchAndUpdateCwd();
    },
    onReattached: fetchAndUpdateCwd,
    onSessionEnded: handleSessionEnded,
  });

  useEffect(() => {
    termActionsRef.current = { write, reset, fit, focus, getBufferText };
    wsActionsRef.current = { sendStdin, sendResize, armSelection, requestSelection };
  });

  useEffect(() => {
    if (!isReady) connectedSessionRef.current = null;
  }, [isReady]);

  useEffect(() => {
    if (!isReady || !activeTabId) return;
    const tab = tabs.find((t) => t.id === activeTabId);
    if (!tab) return;
    if (tab.panelType === 'web-browser') {
      connectedSessionRef.current = null;
      lastTitleRef.current = '';
      return;
    }
    if (connectedSessionRef.current === tab.sessionName) return;

    if (connectedSessionRef.current !== null) reset();

    const tabStore = useTabStore.getState();
    const existingTabState = tabStore.tabs[activeTabId];

    tabStore.initTab(activeTabId, {
      terminalConnected: false,
      panelType: tab.panelType,
      ...(!existingTabState ? getInitialTabStateFromLayoutTab(tab) : {}),
    });

    connectedSessionRef.current = tab.sessionName;
    connect(tab.sessionName);
  }, [isReady, activeTabId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const tabId = activeTabIdRef.current;
    if (!tabId) return;
    useTabStore.getState().setTerminalConnected(tabId, status === 'connected');
  }, [status]);

  useEffect(() => {
    if (status === 'disconnected' && hasEverConnected) {
      setAttemptedTabId(activeTabIdRef.current);
    }
  }, [status, hasEverConnected]);

  useEffect(() => {
    if (
      status === 'disconnected' &&
      hasEverConnected &&
      prevConnectedTabIdRef.current &&
      prevConnectedTabIdRef.current !== activeTabId &&
      tabs.some((t) => t.id === prevConnectedTabIdRef.current)
    ) {
      connectedSessionRef.current = null;
      onSwitchTab(paneId, prevConnectedTabIdRef.current);
    }
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!isReady || status !== 'connected') return;
    const timer = setTimeout(() => {
      const { cols, rows } = fit();
      sendEffectiveResize(cols, rows);
    }, 300);
    return () => clearTimeout(timer);
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (isAgentPanel) {
      waitingForResizeRef.current = false;
      if (showTimerRef.current) clearTimeout(showTimerRef.current);
      fetchAndUpdateCwd();
      return;
    }
    if (isReady && status === 'connected') {
      waitingForResizeRef.current = true;
      queueMicrotask(() => setShowTerminal(false));
      showTimerRef.current = setTimeout(() => {
        waitingForResizeRef.current = false;
        setShowTerminal(true);
      }, 200);
      return () => {
        if (showTimerRef.current) clearTimeout(showTimerRef.current);
        waitingForResizeRef.current = false;
      };
    }
    queueMicrotask(() => setShowTerminal(true));
  }, [isAgentPanel]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleCreateTab = useCallback(async () => {
    setIsCreating(true);
    await onCreateTab(paneId);
    setIsCreating(false);
  }, [paneId, onCreateTab]);

  const readPane = useCallback(() => {
    const tabId = activeTabIdRef.current;
    const tab = tabsRef.current.find((item) => item.id === tabId);
    return { tabId, sessionName: connectedSessionRef.current, panelType: tab?.panelType ?? 'terminal' };
  }, []);

  // A panel that is gone shows no tab: what still waits in it builds and sends nothing.
  useEffect(() => () => { connectedSessionRef.current = null; }, []);

  const buildClaudeCommand = useCallback(async (tabId: string, resumeSessionId: string | null) => {
    try {
      return await fetchClaudeLaunchCommand(layoutWsId, resumeSessionId, tabId);
    } catch {
      toast.error(tt('resumeFailed'));
      return null;
    }
  }, [layoutWsId, tt]);

  const markAgentLaunch = useCallback(async (tabId: string, options?: { resetAgentSession?: boolean; panelType?: 'claude-code' | 'grok-cli' | 'agy-cli' }) => {
    return fetch('/api/status/agent-launch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tabId, resetAgentSession: options?.resetAgentSession === true, panelType: options?.panelType ?? 'claude-code' }),
    }).then((response) => response.ok).catch(() => false);
  }, []);

  const showAgentStarting = useCallback((tabId: string) => useTabStore.getState().setSessionView(tabId, 'check'), []);

  // Each guard and send of a codex launch is in codex-launch.ts, for both panels.
  const codexActions = useMemo<ICodexLaunchActions>(() => ({
    pane: readPane,
    title: () => lastTitleRef.current,
    agentRuns: (tabId) => useTabStore.getState().tabs[tabId]?.agentProcess === true,
    send: sendStdin,
    pressEnter: (intent) => sendWebPrompt(intent, '', { enterOnly: true }),
    submit: submitCodexBrowserLaunch,
    showStarting: showAgentStarting,
  }), [readPane, sendStdin, showAgentStarting]);

  const claudeActionsRef = useRef<IClaudeLaunchActions | null>(null);
  // #195 r1: each wait, guard and send of a claude command is in claude-launch.ts, for both panels.
  const claudeActions = useMemo<IClaudeLaunchActions>(() => ({
    pane: readPane,
    title: () => lastTitleRef.current,
    ensureInstalled: ensureAgentInstalled,
    buildClaudeCommand,
    send: sendStdin,
    showStarting: showAgentStarting,
    showNotStarted: (pending) => {
      useTabStore.getState().setSessionView(pending.tabId, 'session-list');
      toast.error(notStartedMessage(pending, tabsRef.current, tt), {
        action: {
          label: tt('retryAction'),
          onClick: () => {
            if (pending.codex) void retryCodex(pending.codex, codexActions).catch(() => toast.error(tt('codexLaunchFailed')));
            else if (claudeActionsRef.current) void retryClaude(pending, claudeActionsRef.current);
          },
        },
      });
    },
    recordLaunch: markAgentLaunch,
    submitCodex: (intent) => submitCodexBrowserLaunch(intent).then(() => true, () => false),
  }), [buildClaudeCommand, codexActions, ensureAgentInstalled, markAgentLaunch, readPane, sendStdin, showAgentStarting, tt]);

  useEffect(() => {
    claudeActionsRef.current = claudeActions;
    relaunchAgentRef.current = (opts) => relaunchWaitingAgent(claudeActions, opts);
  }, [claudeActions]);

  const handleNewClaudeSession = useCallback(async () => {
    if (status === 'connected') await startClaude(readPane(), null, claudeActions);
  }, [claudeActions, readPane, status]);

  const handleRestartClaudeSession = useCallback(async () => {
    if (status === 'connected') await restartClaude(readPane(), claudeActions);
  }, [claudeActions, readPane, status]);

  const prepareCodexLaunch = useCallback((resumeSessionId: string | null) => {
    if (!layoutWsId || !activeTabId) throw new Error('Codex launch target is unavailable');
    return prepareCodexBrowserLaunch({ workspaceId: layoutWsId, tabId: activeTabId, resumeSessionId });
  }, [activeTabId, layoutWsId]);

  const continueCodexBrowserLaunch = useCallback(
    (intent: ICodexBrowserLaunchIntent) => launchCodex(intent, codexActions),
    [codexActions],
  );

  const handleNewCodexSession = useCallback(async () => {
    if (status !== 'connected' || !activeTabId) return;
    if (!await ensureAgentInstalled('codex')) return;
    try {
      const intent = await prepareCodexLaunch(null);
      await continueCodexBrowserLaunch(intent);
    } catch {
      toast.error(tt('codexLaunchFailed'));
    }
  }, [status, activeTabId, continueCodexBrowserLaunch, ensureAgentInstalled, prepareCodexLaunch, tt]);

  const handleNewGrokSession = useCallback(async () => {
    if (status !== 'connected' || !activeTabId) return;
    if (!await ensureAgentInstalled('grok')) return;
    let command: string;
    try {
      command = await fetchGrokLaunchCommand();
    } catch {
      toast.error(tt('grokLaunchFailed'));
      return;
    }
    const sessionName = connectedSessionRef.current;
    if (!await markAgentLaunch(activeTabId, { resetAgentSession: true, panelType: 'grok-cli' })) return;
    if (activeTabIdRef.current !== activeTabId || connectedSessionRef.current !== sessionName) return;
    useTabStore.getState().setSessionView(activeTabId, 'timeline');
    sendStdin(`${command}\r`);
  }, [status, sendStdin, activeTabId, ensureAgentInstalled, markAgentLaunch, tt]);

  const handleNewClaudeFromSessionList = useCallback(async () => {
    if (!activeTabId) return;
    const target = readPane();
    if (!await ensureAgentInstalled('claude') || !showsTarget(target, readPane())) return;
    onUpdateTabPanelType(paneId, activeTabId, 'claude-code');
    if (status === 'connected') await startClaude(target, null, claudeActions);
  }, [activeTabId, claudeActions, ensureAgentInstalled, onUpdateTabPanelType, paneId, readPane, status]);

  const handleNewCodexFromSessionList = useCallback(async () => {
    if (!activeTabId) return;
    if (!await ensureAgentInstalled('codex')) return;
    onUpdateTabPanelType(paneId, activeTabId, 'codex-cli');
    void handleNewCodexSession();
  }, [activeTabId, ensureAgentInstalled, handleNewCodexSession, onUpdateTabPanelType, paneId]);

  const handleNewAgySession = useCallback(async () => {
    if (status !== 'connected' || !activeTabId) return;
    if (!await ensureAgentInstalled('agy')) return;
    let command: string;
    try {
      command = await fetchAgyLaunchCommand();
    } catch {
      toast.error(tt('agyLaunchFailed'));
      return;
    }
    const sessionName = connectedSessionRef.current;
    if (!await markAgentLaunch(activeTabId, { resetAgentSession: true, panelType: 'agy-cli' })) return;
    if (activeTabIdRef.current !== activeTabId || connectedSessionRef.current !== sessionName) return;
    useTabStore.getState().setSessionView(activeTabId, 'timeline');
    sendStdin(`${command}\r`);
  }, [status, sendStdin, activeTabId, ensureAgentInstalled, markAgentLaunch, tt]);

  const handleSelectAgentSession = useCallback(async (session: IAgentSessionEntry) => {
    if (status !== 'connected' || !activeTabId) return;
    const target = readPane();
    if (!await ensureAgentInstalled(session.provider)) return;

    if (session.provider === 'codex') {
      onUpdateTabPanelType(paneId, activeTabId, 'codex-cli');
      useTabStore.getState().setSessionView(activeTabId, 'check');
      try {
        const intent = await prepareCodexLaunch(session.sessionId);
        await continueCodexBrowserLaunch(intent);
      } catch {
        toast.error(tt('codexLaunchFailed'));
      }
      return;
    }

    if (!showsTarget(target, readPane())) return;
    onUpdateTabPanelType(paneId, activeTabId, 'claude-code');
    await startClaude(target, session.sessionId, claudeActions);
  }, [activeTabId, claudeActions, continueCodexBrowserLaunch, ensureAgentInstalled, onUpdateTabPanelType, paneId, prepareCodexLaunch, readPane, status, tt]);

  const handleRelaunchCodexSession = useCallback(async () => {
    if (status !== 'connected' || !activeTabId) return;
    if (!await ensureAgentInstalled('codex')) return;
    try {
      const intent = await prepareCodexLaunch(null);
      await continueCodexBrowserLaunch(intent);
    } catch {
      toast.error(tt('codexLaunchFailed'));
    }
  }, [status, activeTabId, continueCodexBrowserLaunch, ensureAgentInstalled, prepareCodexLaunch, tt]);

  useEffect(() => {
    codexRelaunchRef.current = handleRelaunchCodexSession;
  }, [handleRelaunchCodexSession]);

  const handleRestartCodexSession = useCallback(async () => {
    if (status !== 'connected' || !activeTabId) return;
    if (!await ensureAgentInstalled('codex')) return;
    try {
      const intent = await prepareCodexLaunch(null);
      await continueCodexBrowserLaunch(intent);
    } catch {
      toast.error(tt('codexLaunchFailed'));
      return;
    }
  }, [status, activeTabId, continueCodexBrowserLaunch, ensureAgentInstalled, prepareCodexLaunch, tt]);

  useEffect(() => {
    const handleStartAgentRequest = (event: Event) => {
      const detail = (event as CustomEvent<{
        tabId?: string;
        provider?: string;
      }>).detail;
      if (detail?.tabId !== activeTabId) return;
      const provider = detail.provider;
      const nextPanelType = panelTypeForProviderId(provider);
      if (!provider || !nextPanelType) return;
      const target = readPane();
      void (async () => {
        if (!await ensureAgentInstalled(provider as TAgentInstallProvider)) return;
        if (provider === 'claude' && !showsTarget(target, readPane())) return;
        onUpdateTabPanelType(paneId, activeTabId, nextPanelType);
        if (provider === 'codex') {
          void handleNewCodexSession();
          return;
        }
        if (provider === 'grok') {
          void handleNewGrokSession();
          return;
        }
        if (provider === 'agy') {
          void handleNewAgySession();
          return;
        }
        if (status === 'connected') void startClaude(target, null, claudeActions);
      })();
    };

    window.addEventListener('purplemux-start-agent', handleStartAgentRequest);
    return () => window.removeEventListener('purplemux-start-agent', handleStartAgentRequest);
  }, [activeTabId, claudeActions, ensureAgentInstalled, handleNewAgySession, handleNewCodexSession, handleNewGrokSession, onUpdateTabPanelType, paneId, readPane, status]);

  useEffect(() => {
    if (agentProcess === true || status !== 'connected' || !isShellProcess(lastTitleRef.current)) return;
    void relaunchWaitingAgent(claudeActions, { record: true });
  }, [agentProcess, claudeActions, status]);

  useEffect(() => {
    if (!activeTabId || agentProcess !== true || panelType !== 'terminal') {
      setAgentModePrompt(null);
      return;
    }
    if (agentModePrompt?.tabId !== activeTabId) return;
  }, [activeTabId, agentProcess, panelType, agentModePrompt]);

  useEffect(() => {
    if (!activeTabId || agentProcess !== true || panelType !== 'terminal') return;
    if (agentModePrompt?.tabId === activeTabId) return;
    const sessionName = activeTab?.sessionName;
    if (!sessionName) return;

    let cancelled = false;
    fetch(`/api/check-agent?session=${sessionName}`)
      .then((res) => res.json())
      .then((data: IAgentCheckResponse) => {
        if (!cancelled) handleAgentCheckResult(activeTabId, data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeTabId, activeTab?.sessionName, agentProcess, panelType, agentModePrompt?.tabId, handleAgentCheckResult]);

  const switchToAgentModeRef = useRef<(prompt: IAgentModePrompt) => Promise<void>>(async () => {});
  // S5b2-2d (#188 r1 (1), r2): the order and the guards of the switch are in `runAgentModeSwitch`, for both panels.
  const switchToAgentMode = useCallback((prompt: IAgentModePrompt) => runAgentModeSwitch(prompt, {
    connected: status === 'connected',
    inFlight: agentSwitchesRef.current,
    onInFlightChange: setSwitchingTabIds,
    pane: readPane,
    isPromptOpen: () => agentModePromptRef.current?.tabId === prompt.tabId,
    closePrompt: () => setAgentModePrompt(null),
    changePanel: (next) => onUpdateTabPanelType(paneId, prompt.tabId, next),
    showRefusal: (reason) => toast.error(tt('agentSwitchReadFailed'), {
      description: tl(READ_FAILURE_LABEL_KEYS[reason]),
      action: { label: tt('retryAction'), onClick: () => void switchToAgentModeRef.current(prompt) },
    }),
    ensureInstalled: ensureAgentInstalled,
    launchCodex: async (resumeSessionId) => {
      try {
        const intent = await prepareCodexLaunch(resumeSessionId);
        await continueCodexBrowserLaunch(intent);
      } catch {
        toast.error(tt('codexLaunchFailed'));
      }
    },
    buildClaudeCommand,
    showStarting: showAgentStarting,
    sendInterrupt: () => sendStdin('\x03'),
  }), [buildClaudeCommand, continueCodexBrowserLaunch, ensureAgentInstalled, onUpdateTabPanelType, paneId, prepareCodexLaunch, readPane, sendStdin, showAgentStarting, status, tt, tl]);

  useEffect(() => {
    switchToAgentModeRef.current = switchToAgentMode;
  }, [switchToAgentMode]);

  const handleSwitchToAgentMode = useCallback(() => {
    if (agentModePrompt) void switchToAgentMode(agentModePrompt);
  }, [agentModePrompt, switchToAgentMode]);

  const handleSendToAgent = useCallback(async (text: string, provider: TGitAskProvider) => {
    if (!activeTabId) return;
    if (!await ensureAgentInstalled(provider)) return;
    pendingAgentInputRef.current = { text, provider };
    onUpdateTabPanelType(paneId, activeTabId, provider === 'codex' ? 'codex-cli' : 'claude-code');
  }, [activeTabId, ensureAgentInstalled, paneId, onUpdateTabPanelType]);

  useEffect(() => {
    const handleGitAgentRequest = (event: Event) => {
      const detail = (event as CustomEvent<{
        paneId?: string;
        text?: string;
        provider?: TGitAskProvider;
      }>).detail;
      if (detail?.paneId !== paneId || !detail.text || !detail.provider) return;
      void handleSendToAgent(detail.text, detail.provider);
    };

    window.addEventListener('purplemux-send-to-agent', handleGitAgentRequest);
    return () => window.removeEventListener('purplemux-send-to-agent', handleGitAgentRequest);
  }, [paneId, handleSendToAgent]);

  useEffect(() => {
    const pending = pendingAgentInputRef.current;
    if (!pending) return;
    const targetPanelType: TPanelType = pending.provider === 'codex' ? 'codex-cli' : 'claude-code';
    if (panelType !== targetPanelType) return;
    pendingAgentInputRef.current = null;
    const timer = window.setTimeout(() => {
      setInputValueRef.current?.(pending.text);
      focusInputRef.current?.();
    }, 100);
    return () => window.clearTimeout(timer);
  }, [panelType]);

  const handleWebUrlChange = useCallback((url: string) => {
    if (!activeTabId || !layoutWsId) return;
    fetch(`/api/layout/pane/${paneId}/tabs/${activeTabId}?workspace=${layoutWsId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ webUrl: url }),
    }).catch(() => {});
  }, [activeTabId, paneId, layoutWsId]);

  const noTabs = tabs.length === 0;
  const ready = isWebBrowser || isDiff || isAgentSessionList || (isReady && status === 'connected' && !noTabs);
  const isFirstConnectionForTab =
    activeTabId !== null && attemptedTabId !== activeTabId;

  const autoRestartedTabsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (status !== 'disconnected' || disconnectReason !== 'session-not-found') return;
    if (isFirstConnectionForTab) return;
    if (!activeTabId || !activeTab) return;
    const effectivePanelType = activeTab.panelType ?? 'terminal';
    if (effectivePanelType !== 'terminal') return;
    if (activeTab.lastCommand) return;
    if (autoRestartedTabsRef.current.has(activeTabId)) return;
    autoRestartedTabsRef.current.add(activeTabId);
    (async () => {
      const ok = await useLayoutStore.getState().restartTabInPane(paneId, activeTabId);
      if (ok) reconnect();
    })();
  }, [status, disconnectReason, activeTabId, activeTab, isFirstConnectionForTab, paneId, reconnect]);

  return (
    <div
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      style={{
        backgroundColor: terminalTheme.colors.background,
        overscrollBehavior: 'none',
      }}
    >
      {isWebBrowser && activeTabId && (
        <WebBrowserPanel
          key={activeTabId}
          tabId={activeTabId}
          initialUrl={activeTab?.webUrl}
          onUrlChange={handleWebUrlChange}
        />
      )}

      {isDiff && activeTab && (
        <DiffPanel
          key={activeTab.sessionName}
          sessionName={activeTab.sessionName}
          onSendToAgent={handleSendToAgent}
          settings={diffSettings}
          onSettingsChange={onUpdateDiffSettings}
        />
      )}

      {isAgentSessionList && activeTab && (
        <AgentSessionsPanel
          key={activeTab.sessionName}
          sessionName={activeTab.sessionName}
          cwd={activeTabCwd || activeTab.cwd}
          onSelectSession={handleSelectAgentSession}
          onNewClaudeSession={handleNewClaudeFromSessionList}
          onNewCodexSession={handleNewCodexFromSessionList}
        />
      )}

      {isClaudeCode && activeTab && (
        <MobileClaudeCodePanel
          tabId={activeTabId ?? undefined}
          wsId={layoutWsId ?? undefined}
          sessionName={activeTab.sessionName}
          claudeSessionId={claudeSessionId}
          cwd={activeTabCwd}
          sendStdin={sendWebStdin}
          terminalWsConnected={status === 'connected'}
          focusTerminal={focus}
          focusInputRef={focusInputRef}
          setInputValueRef={setInputValueRef}
          onCliStateChange={handleCliStateChange}
          onInputVisibleChange={handleInputVisibleChange}
          onRestartSession={handleRestartClaudeSession}
          onNewSession={handleNewClaudeSession}
          trustPrompt={trustPrompt}
          onTrustResponse={onTrustResponse}
        />
      )}

      {isCodex && activeTab && (
        <MobileCodexPanel
          tabId={activeTabId ?? undefined}
          wsId={layoutWsId ?? undefined}
          sessionName={activeTab.sessionName}
          cwd={activeTabCwd || activeTab.cwd}
          sendStdin={sendWebStdin}
          terminalWsConnected={status === 'connected'}
          focusTerminal={focus}
          focusInputRef={focusInputRef}
          setInputValueRef={setInputValueRef}
          onNewSession={handleNewCodexSession}
          onRestart={handleRestartCodexSession}
          updatePrompt={codexUpdatePrompt}
          onUpdatePromptResponse={onCodexUpdateResponse}
          trustPrompt={trustPrompt}
          onTrustResponse={onTrustResponse}
        />
      )}

      {isGrok && activeTab && (
        <MobileGrokPanel
          tabId={activeTabId ?? undefined}
          wsId={layoutWsId ?? undefined}
          sessionName={activeTab.sessionName}
          sendStdin={sendWebStdin}
          terminalWsConnected={status === 'connected'}
          focusTerminal={focus}
          focusInputRef={focusInputRef}
          setInputValueRef={setInputValueRef}
          onNewSession={handleNewGrokSession}
        />
      )}

      {isAgy && activeTab && (
        <MobileAgyPanel
          tabId={activeTabId ?? undefined}
          wsId={layoutWsId ?? undefined}
          sessionName={activeTab.sessionName}
          sendStdin={sendWebStdin}
          terminalWsConnected={status === 'connected'}
          focusTerminal={focus}
          focusInputRef={focusInputRef}
          setInputValueRef={setInputValueRef}
          onNewSession={handleNewAgySession}
        />
      )}

      {!isWebBrowser && !isDiff && (
        <TerminalContainer
          ref={terminalRef}
          className={cn(
            !usesHiddenTerminal && 'transition-opacity duration-150',
            usesHiddenTerminal ? 'absolute inset-0 pointer-events-none opacity-0' : 'min-h-0 flex-1',
            !usesHiddenTerminal && ready && showTerminal ? 'opacity-100' : '',
            !usesHiddenTerminal && (!ready || !showTerminal) ? 'opacity-0' : '',
          )}
        />
      )}

      {!isAgentPanel && !isWebBrowser && !isDiff && !isAgentSessionList && status === 'connected' && (
        <MobileTerminalToolbar sendStdin={sendWebStdin} terminalConnected={status === 'connected'} />
      )}

      {agentModePrompt && agentModePrompt.tabId === activeTabId && panelType === 'terminal' && (
        <PaneAgentModePrompt
          modeName={agentModePrompt.displayName}
          onSwitch={handleSwitchToAgentMode}
          switching={switchingTabIds.has(agentModePrompt.tabId)}
          onDismiss={() => setAgentModePrompt(null)}
          className="bottom-28"
        />
      )}

      {noTabs && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3">
          <Button className="gap-1.5" onClick={onOpenNewTabDialog ?? handleCreateTab} disabled={isCreating}>
            {isCreating ? (
              <Spinner className="h-3 w-3" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
            {tt('openNewTab')}
          </Button>
        </div>
      )}


      {!noTabs && !isWebBrowser && status === 'disconnected' && !isFirstConnectionForTab && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3">
          <WifiOff className="h-5 w-5 text-muted-foreground" />
          <span className="text-sm text-muted-foreground">
            {disconnectReason === 'max-connections'
              ? t('disconnectedMaxConnections')
              : disconnectReason === 'pty-error'
                ? t('disconnectedPtyError')
                : disconnectReason === 'session-not-found'
                  ? tt('disconnectedSessionNotFound')
                  : t('cannotConnectServer')}
          </span>
          {disconnectReason === 'session-not-found' && activeTabId ? (
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={async () => {
                  const ok = await useLayoutStore.getState().restartTabInPane(paneId, activeTabId);
                  if (ok) reconnect();
                }}
              >
                {t('restart')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onDeleteTab(paneId, activeTabId)}
              >
                {tt('closeTabLabel')}
              </Button>
            </div>
          ) : disconnectReason === 'reconnect-exhausted' ? (
            <Button variant="outline" size="sm" onClick={() => reloadForReconnectRecovery('terminal')}>
              {t('restart')}
            </Button>
          ) : (
            <Button variant="outline" size="sm" onClick={reconnect}>
              {t('reconnect')}
            </Button>
          )}
        </div>
      )}

      {!noTabs && !isWebBrowser && !isDiff && !(isAgentPanel && sessionView === 'check') && (
        <ConnectionStatus
          status={status}
          retryCount={retryCount}
          lostAttachNotice={lostAttachNotice}
          disconnectReason={disconnectReason}
          onReconnect={reconnect}
        />
      )}
      {installDialogs}
    </div>
  );
};

export default MobileSurfaceView;
