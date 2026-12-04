// The `tab restart` answer (ADR-0028; architecture §4.3). The CLI route and the
// cookie route answer the same body; the phone mirrors it (story 15).

/**
 * `cwd-lost`: the tab's cwd was gone, so the session started in a parent directory (a remote tab: in HOME) and the
 * agent started fresh. `remote` is no longer sent (ADR-0052: a remote tab resumes); it stays in the type for an older
 * client.
 */
export type TRestartResumeSkipped = 'clear' | 'no-session' | 'remote' | 'cwd-lost';

export interface IRestartReaped {
  killed: number;
  survivors: number;
  /** The reap could not read a list it needed (later_reap_protected_set): not every process is known to be gone. */
  unread?: 'protected-set' | 'targets';
}

export interface IRestartTabAnswer {
  ok: true;
  workspaceId: string;
  tabId: string;
  resumed: boolean;
  resumeSkipped?: TRestartResumeSkipped;
  identity: 'launch' | 'hook' | 'none';
  reaped: IRestartReaped;
  launchState?: 'active' | 'held';
}
