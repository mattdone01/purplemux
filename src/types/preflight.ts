export interface IToolStatus {
  installed: boolean;
  version: string | null;
}

export interface ICodexStatus extends IToolStatus {
  binaryPath: string | null;
}

/** grok reports the same shape as codex; aliased so the provider reads naturally. */
export type IGrokStatus = ICodexStatus;
export type IAgyStatus = ICodexStatus;

/**
 * A preflight check the agent side could not read (S5b2-2d; the 2d-4 consult ruling): which check, and its code. Its
 * field is then unknown (loggedIn null), never false.
 */
export interface IPreflightUnread {
  check: 'binaryPath' | 'loggedIn';
  code: string;
}

/** The preflight's login fields for a login check's answer: unknown is null, with the code in `unread`. */
export const loginFields = (login: boolean | { code: string }): { loggedIn: boolean | null; unread?: IPreflightUnread } =>
  (typeof login === 'boolean' ? { loggedIn: login } : { loggedIn: null, unread: { check: 'loggedIn', code: login.code } });

export interface IAgentRuntimeToolStatus extends IToolStatus {
  binaryPath: string | null;
  /** null: the check could not be read (`unread` says which and why). */
  loggedIn?: boolean | null;
  unread?: IPreflightUnread;
}

export interface IPreflightResult {
  tmux: IToolStatus & { compatible: boolean };
  git: IToolStatus;
  brew?: IToolStatus;
  clt?: { installed: boolean };
}

export interface IRuntimePreflightResult {
  tmux: IToolStatus & { compatible: boolean };
  git: IToolStatus;
  claude: IAgentRuntimeToolStatus;
  codex: IAgentRuntimeToolStatus;
  grok: IAgentRuntimeToolStatus;
  agy: IAgentRuntimeToolStatus;
}

export const isRuntimeOk = (status: IRuntimePreflightResult): boolean =>
  status.tmux.installed && status.tmux.compatible && status.git.installed;
