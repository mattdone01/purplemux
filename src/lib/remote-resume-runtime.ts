import { createLogger } from '@/lib/logger';
import { getProviderByPanelType } from '@/lib/providers';
import { RemoteHostError } from '@/lib/remote-host';
import { registerSessionHost } from '@/lib/session-host';
import { onTabClosed } from '@/lib/tab-lifecycle';
import { runRemoteResumePass, type IRemoteResumeDeps, type IRemoteResumeTab, type TClaudeInstalled } from '@/lib/remote-resume';
import { clearRemoteResumeRecord, setRemoteResumeRecord } from '@/lib/remote-resume-record';

// The server's dependencies of the remote resume (ADR-0052) and its start. Loaded by server.ts only, never by the
// tmux reset route: a reset kills this host's tmux server, which leaves every remote session as it was.

const log = createLogger('remote-resume');

/** The spool drain may bring a newer session id; the resume waits for it this long at most. */
export const SPOOL_WAIT_MS = 10_000;
const INSTALL_PROBE_TIMEOUT_MS = 10_000;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The install probe runs claude's lookup as the pane does: the remote user's login shell, the kit's `bin` first on
 * PATH. `ssh … sh` reads no login profile, so a plain lookup can answer wrong either way.
 */
export const claudeInstalledCommand = (kitBin: string, quote: (s: string) => string): string =>
  `"\${SHELL:-/bin/sh}" -l -c ${quote(`PATH=${kitBin}:"$PATH" command -v claude >/dev/null 2>&1`)}`;

export const defaultRemoteResumeDeps = (): IRemoteResumeDeps => ({
  now: Date.now,
  serverStartedAt: Date.now() - Math.round(process.uptime() * 1000),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  listTabs: async () => {
    const [{ getWorkspaces }, { readLayoutFile, resolveLayoutFile, collectPanes }] = await Promise.all([
      import('@/lib/workspace-store'),
      import('@/lib/layout-store'),
    ]);
    const tabs: IRemoteResumeTab[] = [];
    for (const ws of (await getWorkspaces()).workspaces) {
      const layout = await readLayoutFile(resolveLayoutFile(ws.id));
      if (!layout) continue;
      for (const pane of collectPanes(layout.root)) for (const tab of pane.tabs) tabs.push({ workspaceId: ws.id, paneId: pane.id, tab });
    }
    return tabs;
  },
  findTab: async (workspaceId, tabId) => (await import('@/lib/cli-utils')).findTab(workspaceId, tabId),
  withDispatchLock: async (workspaceId, tab, work) =>
    (await import('@/lib/agent-dispatch-policy')).withAgentDispatchLock(workspaceId, tab, () => work()),
  registerHost: registerSessionHost,
  readSessionId: (tab) => getProviderByPanelType(tab.panelType)?.readSessionId(tab) ?? null,
  presence: async (name) => (await import('@/lib/tmux')).sessionPresence(name),
  observeClaude: async (name) => (await import('@/lib/tmux')).observeRemoteProviderProcess(name, 'claude'),
  // An ssh failure throws RemoteHostError: the host is retried, never read as "not a shell" (ADR-0052 §3).
  paneCommand: async (name) => (await import('@/lib/tmux')).remotePaneCommand(name),
  claudeInstalled: async (host): Promise<TClaudeInstalled> => {
    const [{ runSsh, isSshFailure, shQuote }, { remoteKitPath }] = await Promise.all([import('@/lib/remote-host'), import('@/lib/remote-kit')]);
    try {
      await runSsh(host, claudeInstalledCommand(remoteKitPath('bin'), shQuote), { timeoutMs: INSTALL_PROBE_TIMEOUT_MS });
      return 'yes';
    } catch (err) {
      return isSshFailure(err) ? 'unknown' : 'no';
    }
  },
  prepareKit: async (name, host, workspaceId) => {
    const tmux = await import('@/lib/tmux');
    await tmux.probeRemoteKit(name);
    // A stale prompt copy loads struck orders; it does not stop the resume.
    try {
      const { defaultPromptRefreshDeps } = await import('@/lib/workspace-prompt-refresh');
      const prompt = defaultPromptRefreshDeps();
      await prompt.writeLocal(workspaceId);
      await tmux.pushRemotePrompt(host, workspaceId, await prompt.readLocal(workspaceId));
    } catch (err) {
      log.warn(`remote resume: the prompt copy of ${workspaceId} on ${host} was not refreshed: ${message(err)}`);
    }
  },
  revive: async (workspaceId, paneId, tabId) => (await import('@/lib/layout-store')).restartTabSessionUnguarded(workspaceId, paneId, tabId),
  launch: async ({ workspaceId, tab }, sessionId) => {
    const { launchAgentInTab } = await import('@/lib/agent-launch');
    const provider = getProviderByPanelType('claude-code');
    if (!provider) throw new Error('no claude provider');
    await launchAgentInTab({
      workspaceId,
      tabId: tab.id,
      sessionName: tab.sessionName,
      panelType: tab.panelType,
      host: tab.host,
      trustCwd: tab.trustCwd,
      agentLaunchConfig: tab.agentLaunchConfig,
      role: tab.role,
      previewOrigin: tab.previewOrigin,
      pgService: tab.pgService,
    }, { provider, resumeSessionId: sessionId, targetLockHeld: true });
  },
  isHostSilent: (err) => err instanceof RemoteHostError,
  record: setRemoteResumeRecord,
});

export interface IRemoteResumeStartDeps {
  /** One pass over every remote tab (`runRemoteResumePass`). */
  run: () => Promise<void>;
  onTabClosed: (handler: (tabId: string) => void) => void;
  clearRecord: (tabId: string) => void;
}

const defaultStartDeps = (): IRemoteResumeStartDeps => ({
  run: () => runRemoteResumePass(defaultRemoteResumeDeps()),
  onTabClosed: (handler) => onTabClosed((event) => handler(event.tabId)),
  clearRecord: clearRemoteResumeRecord,
});

/**
 * The remote phase with its dependencies: a closed tab's record is cleared from now on; the pass runs once `after`
 * settles (the local resume) and the first hook spool drain did (at most `SPOOL_WAIT_MS`). It returns at once: the
 * boot never awaits it, and a failure is logged.
 */
export const beginRemoteResume = (after: Promise<unknown>, spoolDrained: Promise<unknown>, deps: IRemoteResumeStartDeps): void => {
  deps.onTabClosed((tabId) => deps.clearRecord(tabId));
  void (async () => {
    await after.catch(() => {});
    await Promise.race([spoolDrained.catch(() => {}), new Promise((resolve) => { setTimeout(resolve, SPOOL_WAIT_MS).unref?.(); })]);
    await deps.run();
  })().catch((err) => log.error(`remote resume failed: ${message(err)}`));
};

const g = globalThis as unknown as { __ptRemoteResumeStarted?: boolean };

/** server.ts's start of the remote phase (ADR-0052 §2). A second call does nothing. */
export const startRemoteResume = (after: Promise<unknown>, spoolDrained: Promise<unknown>): void => {
  if (g.__ptRemoteResumeStarted) return;
  g.__ptRemoteResumeStarted = true;
  beginRemoteResume(after, spoolDrained, defaultStartDeps());
};
