import type { IAgentExecError, IAgentFiles, IAgentSide, IAgentWatch } from '@/lib/agent-side/types';

// The agent side when none is installed (S5d consult ruling (A)): every call fails with ENOAGENTSIDE. The server never
// falls back to running a command in its own process; agent-side/boot.ts installs the local side in single-user mode,
// and the runner server installs the runner side in service-user mode.

const refusal = (): IAgentExecError =>
  Object.assign(new Error('no agent side is installed'), { code: 'ENOAGENTSIDE', killed: false, signal: null }) as IAgentExecError;

const rejects = (): Promise<never> => Promise.reject(refusal());
const throws = (): never => {
  throw refusal();
};

const files: IAgentFiles = {
  read: rejects,
  write: rejects,
  stat: rejects,
  list: rejects,
  realpath: rejects,
  readlink: rejects,
  rm: rejects,
  mkdir: rejects,
  symlink: rejects,
  rename: rejects,
  chmod: rejects,
  createConfined: rejects,
  tail: rejects,
};

/** A watch that never arms: its ready rejects ENOAGENTSIDE, and no handler runs. */
const refusedWatch = (): IAgentWatch => {
  const ready = rejects();
  ready.catch(() => {});
  return { ready, close: () => {} };
};

export const REFUSING_AGENT_SIDE: IAgentSide = {
  kind: 'none',
  isLive: () => false,
  exec: rejects,
  signal: rejects,
  process: throws,
  pty: throws,
  watch: refusedWatch,
  files,
  proc: rejects,
  procFind: rejects,
};

/**
 * The codes of a call that did not run because no agent side could take it: nothing installed (ENOAGENTSIDE), no runner
 * connected (ERUNNERDOWN), or the runner connection ended (ERUNNERLOST). Such a failure says nothing about the command:
 * a caller that asks whether a session exists reads it as "unknown", never as "absent".
 */
export const AGENT_SIDE_DOWN_CODES: ReadonlySet<string> = new Set(['ENOAGENTSIDE', 'ERUNNERDOWN', 'ERUNNERLOST']);

export const isAgentSideDown = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && AGENT_SIDE_DOWN_CODES.has(code);
};
