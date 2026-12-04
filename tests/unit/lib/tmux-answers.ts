/** tmux's answers to a read that fails, as measured on tmux 3.6 (later_local_presence_unknown): the exact stderr, exit 1. */

export const coded = (code: string | number, stderr = '', over: Record<string, unknown> = {}) =>
  Object.assign(new Error(`failed ${code}`), { code, stderr, killed: false, signal: null, ...over });

const SOCKET = '/tmp/tmux-1000/purple';

/** tmux's own word that there is nothing: absence, on either side. */
export const ABSENT_ANSWERS: ReadonlyArray<readonly [string, () => Error]> = [
  ['no such session', () => coded(1, "can't find session: pt-x\n")],
  ['no server yet: no socket folder or file', () => coded(1, `error connecting to ${SOCKET} (No such file or directory)\n`)],
  ['a server that ended and left its socket', () => coded(1, `no server running on ${SOCKET}\n`)],
];

/** Every other failure says nothing about the sessions: unknown, on either side, after one call. */
export const UNKNOWN_ANSWERS: ReadonlyArray<readonly [string, () => Error]> = [
  ['a socket folder that refuses', () => coded(1, `error connecting to ${SOCKET} (Permission denied)\n`)],
  ['a socket folder that others may use', () => coded(1, 'directory /tmp/tmux-1000 has unsafe permissions\n')],
  ['a socket path that is too long', () => coded(1, `error connecting to ${SOCKET} (File name too long)\n`)],
  ['a failure with no word from tmux', () => coded(1)],
  ['a timeout', () => coded('ETIMEDOUT', '', { killed: true, signal: 'SIGTERM' })],
  ['a timeout after the word of an absent session', () => coded(1, "can't find session: pt-x\n", { killed: true, signal: 'SIGTERM' })],
  ['a timeout after the word of no server', () => coded(1, `no server running on ${SOCKET}\n`, { killed: true, signal: 'SIGTERM' })],
  ['no tmux command', () => coded('ENOENT')],
  ['no process left to start it', () => coded('EAGAIN')],
  ['the runner is down', () => coded('ERUNNERDOWN')],
  ['the runner was lost during the call', () => coded('ERUNNERLOST')],
  ['no agent side is installed', () => coded('ENOAGENTSIDE')],
];

/** The server ended during the call: the read asks again. */
export const SERVER_EXIT = () => coded(1, 'server exited unexpectedly\n');
