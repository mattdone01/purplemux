import { createLogger } from '@/lib/logger';
import type { IRemoteResumeRecord, TRemoteResumeOutcome } from '@/lib/remote-resume-record';
import type { TStrictRuntimeObservation } from '@/lib/process-utils';
import type { TSessionPresence } from '@/lib/tmux';
import type { TRestartSessionResult } from '@/lib/layout-store';
import type { ITab } from '@/types/terminal';

// The remote resume (ADR-0052; it supersedes ADR-0022 §13's boot auto-resume clause). After a restart of this server,
// each remote claude-code tab gets its agent back, with its session, from served state only:
//   - the remote session lives and claude runs in it: nothing is typed (only this host restarted);
//   - the session lives, claude is absent and the pane holds a shell: the resume is typed (the local rule);
//   - the session is gone (the remote host restarted): the session is revived, then the resume is typed;
//   - the host does not answer: nothing is created or typed, and the host is tried again later.
// The resume line is the remote kit's own launch line with `--resume <id>` (`launchAgentInTab`). It runs after the
// local resume, outside the workspace mapping guard, one tab at a time per host, under each tab's dispatch lock.
// Every outcome goes to the log and to the tab's in-memory record (`tab status`, fleet status).

const log = createLogger('remote-resume');

export const SAFE_SHELLS: ReadonlySet<string> = new Set(['bash', 'zsh', 'fish', 'sh', 'dash']);
/** A remote tab's whole pass: past it, nothing more is typed. */
export const TAB_DEADLINE_MS = 45_000;
/** After a revival, the pane's shell starts over ssh: env, sh, then the login shell and its profile. */
export const SHELL_WAIT_MS = 10_000;
export const SHELL_POLL_MS = 250;
/** After the resume line, claude must show in the pane within this time, or the resume did not start. */
export const START_WAIT_MS = 15_000;
export const START_POLL_MS = 1_000;
/** The retry of a host that did not answer: these delays, then the last one again, until 24 h. */
export const RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000];
export const RETRY_STOP_AFTER_MS = 24 * 60 * 60_000;

export interface IRemoteResumeTab {
  workspaceId: string;
  paneId: string;
  tab: ITab;
}

export type TClaudeInstalled = 'yes' | 'no' | 'unknown';

export interface IRemoteResumeDeps {
  now: () => number;
  /** When this server process started: a launch stamp from before it belongs to a launch that is over. */
  serverStartedAt: number;
  sleep: (ms: number) => Promise<void>;
  /** Every tab of every workspace, read from the layouts now: the pass's targets, and the shared-id check per tab. */
  listTabs: () => Promise<IRemoteResumeTab[]>;
  /** The tab as the layout holds it now; null once it is gone. */
  findTab: (workspaceId: string, tabId: string) => Promise<IRemoteResumeTab | null>;
  /** The tab's dispatch lock (`withAgentDispatchLock`): no paste or launch lands between the reads and the typing. */
  withDispatchLock: <T>(workspaceId: string, tab: ITab, work: () => Promise<T>) => Promise<T>;
  registerHost: (sessionName: string, host: string) => void;
  readSessionId: (tab: ITab) => string | null;
  presence: (sessionName: string) => Promise<TSessionPresence>;
  observeClaude: (sessionName: string) => Promise<TStrictRuntimeObservation>;
  paneCommand: (sessionName: string) => Promise<string | null>;
  claudeInstalled: (host: string) => Promise<TClaudeInstalled>;
  /** Before a resume into a session that lived: its kit still runs, and its prompt copy is current. */
  prepareKit: (sessionName: string, host: string, workspaceId: string) => Promise<void>;
  /** `restartTabSessionUnguarded`: the revival with the tab's cwd, named cwd and identity. */
  revive: (workspaceId: string, paneId: string, tabId: string) => Promise<TRestartSessionResult>;
  /** `launchAgentInTab` with the claude provider and this session id, the target lock held. */
  launch: (entry: IRemoteResumeTab, sessionId: string) => Promise<void>;
  isHostSilent: (err: unknown) => boolean;
  record: (tabId: string, record: IRemoteResumeRecord) => void;
}

type TTabResult = 'done' | 'host-silent';

/** A pass's targets: the remote claude-code tabs, and the agent session ids that more than one tab holds. */
export const remoteTargets = (tabs: readonly IRemoteResumeTab[], readSessionId: (tab: ITab) => string | null): {
  targets: IRemoteResumeTab[];
  sharedIds: Map<string, string[]>;
} => {
  const holders = new Map<string, string[]>();
  for (const { tab } of tabs) {
    const id = tab.panelType ? readSessionId(tab) : null;
    if (id) holders.set(id, [...(holders.get(id) ?? []), tab.id]);
  }
  const sharedIds = new Map([...holders].filter(([, ids]) => ids.length > 1));
  return { targets: tabs.filter(({ tab }) => !!tab.host && tab.panelType === 'claude-code'), sharedIds };
};

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * One remote tab. Returns `host-silent` when ssh gave no answer, so the caller stops the host's pass and retries it;
 * every other end is recorded and returns `done`. Every fact it acts on is read inside the tab's dispatch lock.
 */
export const resumeRemoteTab = async (entry: IRemoteResumeTab, deps: IRemoteResumeDeps): Promise<TTabResult> => {
  const host = entry.tab.host as string;
  const tabId = entry.tab.id;
  const note = (outcome: TRemoteResumeOutcome, reason: string | null): TTabResult => {
    deps.record(tabId, { outcome, reason, host, at: deps.now() });
    const line = `remote resume of ${tabId} on ${host}: ${outcome}${reason ? ` (${reason})` : ''}`;
    if (outcome === 'live' || outcome === 'resumed') log.info(line); else log.warn(line);
    return 'done';
  };
  const ended = (observed: Exclude<TObserved, 'absent'>): TTabResult => {
    if (observed === 'live') return note('live', null);
    if (observed === 'host-silent') return 'host-silent';
    return note('skipped', observed.reason);
  };

  return deps.withDispatchLock(entry.workspaceId, entry.tab, async (): Promise<TTabResult> => {
    const deadline = deps.now() + TAB_DEADLINE_MS;
    const fresh = await deps.findTab(entry.workspaceId, tabId);
    if (!fresh || fresh.tab.host !== host) return 'done';
    const { tab } = fresh;
    const sessionId = deps.readSessionId(tab);
    if (!sessionId) return note('skipped', 'no session id recorded; a resume would start a new conversation');
    if (tab.role) return note('skipped', `the ${tab.role} role does not run on a remote host`);
    const { sharedIds } = remoteTargets(await deps.listTabs(), deps.readSessionId);
    const others = (sharedIds.get(sessionId) ?? []).filter((id) => id !== tabId);
    if (others.length > 0) return note('skipped', `its session id is also held by ${others.join(', ')}; two resumes would write one transcript`);
    // Another path launched this tab since this server started (a restart, an orchestrator's respawn): its line may be
    // in the pane before claude shows, so a shell read now would type a second line into the new claude. A stamp from
    // before the start belongs to a launch that is over (a priorUnknown stamp is never cleared).
    const launchAt = tab.orchestrationActivity?.launch?.at;
    if ((launchAt !== undefined && launchAt > deps.serverStartedAt) || (tab.lastRestartAt ?? 0) > deps.serverStartedAt) {
      return note('skipped', 'launched by another path; nothing typed');
    }
    const name = tab.sessionName;
    // Before the first tmux call: a session this host has not mapped would be read as local (session-host.ts).
    deps.registerHost(name, host);
    try {
      const presence = await deps.presence(name);
      if (presence === 'unknown') return 'host-silent';
      if (presence === 'present') {
        // A live agent costs one read: no install probe, no kit check.
        const first = await observeClaude(name, deps);
        if (first !== 'absent') return ended(first);
        const installed = await deps.claudeInstalled(host);
        if (installed === 'unknown') return 'host-silent';
        if (installed === 'no') return note('skipped', `claude is not installed on ${host}`);
        await deps.prepareKit(name, host, entry.workspaceId);
        // The pane reads that decide the typing come after the ssh work, and the line follows at once (the local rule).
        const observed = await observeClaude(name, deps);
        if (observed !== 'absent') return ended(observed);
        const command = await deps.paneCommand(name);
        if (!command || !SAFE_SHELLS.has(command)) return note('skipped', `${command ?? 'an unknown process'} runs in the pane; nothing typed`);
      } else {
        const installed = await deps.claudeInstalled(host);
        if (installed === 'unknown') return 'host-silent';
        // Nothing is created: a claude-code tab with no claude would show a bare shell.
        if (installed === 'no') return note('skipped', `claude is not installed on ${host}; the session was not revived`);
        const revived = await deps.revive(entry.workspaceId, fresh.paneId, tabId);
        if (!revived.found) return 'done';
        // The session belongs to the directory it ran in: a resume in HOME would be another project.
        if (revived.cwdLost) return note('skipped', `its directory is gone on ${host}; the pane started in HOME and nothing was typed`);
        if (!(await waitForShell(name, deadline, deps))) return note('skipped', `the revived pane showed no shell within ${SHELL_WAIT_MS / 1000} s; nothing typed`);
      }
      if (deps.now() > deadline) return note('skipped', 'the pass ran past its time before the resume line; nothing typed');
      await deps.launch(fresh, sessionId);
      return (await waitForClaude(name, deps)) ? note('resumed', null) : note('failed', `claude did not start within ${START_WAIT_MS / 1000} s of the resume line`);
    } catch (err) {
      if (deps.isHostSilent(err)) return 'host-silent';
      return note('failed', message(err));
    }
  });
};

type TObserved = 'absent' | 'live' | 'host-silent' | { reason: string };

/** The strict observation of claude in a live session: only `absent` lets the resume go on. */
const observeClaude = async (name: string, deps: IRemoteResumeDeps): Promise<TObserved> => {
  const observed = await deps.observeClaude(name);
  if (observed.state === 'present') return 'live';
  if (observed.state === 'absent') return 'absent';
  if (observed.sshFailed) return 'host-silent';
  return { reason: `the pane's processes could not be read (${observed.reason}); nothing typed` };
};

const waitForShell = async (name: string, deadline: number, deps: IRemoteResumeDeps): Promise<boolean> => {
  const until = Math.min(deps.now() + SHELL_WAIT_MS, deadline);
  for (;;) {
    const command = await deps.paneCommand(name);
    if (command && SAFE_SHELLS.has(command)) return true;
    if (deps.now() + SHELL_POLL_MS > until) return false;
    await deps.sleep(SHELL_POLL_MS);
  }
};

const waitForClaude = async (name: string, deps: IRemoteResumeDeps): Promise<boolean> => {
  const until = deps.now() + START_WAIT_MS;
  for (;;) {
    if ((await deps.observeClaude(name)).state === 'present') return true;
    if (deps.now() + START_POLL_MS > until) return false;
    await deps.sleep(START_POLL_MS);
  }
};

/** One host's pass: its tabs one at a time; at the first silence the rest wait for the retry. */
const resumeHost = async (host: string, entries: readonly IRemoteResumeTab[], deps: IRemoteResumeDeps): Promise<'done' | 'host-silent'> => {
  for (const [index, entry] of entries.entries()) {
    if ((await resumeRemoteTab(entry, deps)) === 'host-silent') {
      for (const waiting of entries.slice(index)) {
        deps.record(waiting.tab.id, { outcome: 'retrying', reason: `${host} did not answer over ssh; tried again later`, host, at: deps.now() });
      }
      log.warn(`remote resume: ${host} did not answer; ${entries.length - index} tab(s) wait for the retry`);
      return 'host-silent';
    }
  }
  return 'done';
};

interface IRetryState {
  timers: Map<string, ReturnType<typeof setTimeout>>;
  firstSilentAt: Map<string, number>;
  attempts: Map<string, number>;
  running: Set<string>;
}

const g = globalThis as unknown as { __ptRemoteResumeRetry?: IRetryState };
if (!g.__ptRemoteResumeRetry) g.__ptRemoteResumeRetry = { timers: new Map(), firstSilentAt: new Map(), attempts: new Map(), running: new Set() };
const retry = g.__ptRemoteResumeRetry;

/** The delay before retry `attempt` (0-based): 30 s, 1, 2, 5 min, then every 5 min. */
export const retryDelay = (attempt: number): number => RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];

/**
 * A pass over the remote tabs, read from the layouts now: every host, or `onlyHost`. Hosts run in parallel; a host
 * that did not answer gets one timer (never two), and after 24 h of silence its tabs read `skipped`.
 */
export const runRemoteResumePass = async (deps: IRemoteResumeDeps, onlyHost?: string): Promise<void> => {
  const { targets } = remoteTargets(await deps.listTabs(), deps.readSessionId);
  const byHost = new Map<string, IRemoteResumeTab[]>();
  for (const entry of targets) {
    const host = entry.tab.host as string;
    if (onlyHost !== undefined && host !== onlyHost) continue;
    byHost.set(host, [...(byHost.get(host) ?? []), entry]);
  }
  if (onlyHost !== undefined && !byHost.has(onlyHost)) forgetHost(onlyHost);
  await Promise.all([...byHost].map(async ([host, entries]) => {
    if (retry.running.has(host)) return;
    retry.running.add(host);
    try {
      const outcome = await resumeHost(host, entries, deps);
      if (outcome === 'done') forgetHost(host);
      else scheduleRetry(host, entries, deps);
    } catch (err) {
      log.error(`remote resume of ${host} failed: ${message(err)}`);
    } finally {
      retry.running.delete(host);
    }
  }));
};

const forgetHost = (host: string): void => {
  const timer = retry.timers.get(host);
  if (timer) clearTimeout(timer);
  retry.timers.delete(host);
  retry.firstSilentAt.delete(host);
  retry.attempts.delete(host);
};

const scheduleRetry = (host: string, entries: readonly IRemoteResumeTab[], deps: IRemoteResumeDeps): void => {
  if (retry.timers.has(host)) return;
  const now = deps.now();
  const first = retry.firstSilentAt.get(host) ?? now;
  retry.firstSilentAt.set(host, first);
  if (now - first >= RETRY_STOP_AFTER_MS) {
    for (const entry of entries) {
      deps.record(entry.tab.id, { outcome: 'skipped', reason: `${host} did not answer for 24 h; the resume stopped`, host, at: now });
    }
    log.warn(`remote resume: ${host} did not answer for 24 h; no more retries`);
    retry.firstSilentAt.delete(host);
    retry.attempts.delete(host);
    return;
  }
  const attempt = retry.attempts.get(host) ?? 0;
  retry.attempts.set(host, attempt + 1);
  const timer = setTimeout(() => {
    retry.timers.delete(host);
    void runRemoteResumePass(deps, host);
  }, retryDelay(attempt));
  timer.unref?.();
  retry.timers.set(host, timer);
};

/** For tests: no timer or memory of a silent host is left behind. */
export const resetRemoteResumeRetries = (): void => {
  for (const timer of retry.timers.values()) clearTimeout(timer);
  retry.timers.clear();
  retry.firstSilentAt.clear();
  retry.attempts.clear();
  retry.running.clear();
};
