import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { agentRealOfDeepest } from '@/lib/agent-real-path';
import type { IAgentReadRule } from '@/lib/agent-side/types';
import { serverStateDir } from '@/lib/confine';
import { agentUser as agentUserOfEnv, serverHome } from '@/lib/homes';
import { agentTmuxSocketDir, ownTmuxSocketDir } from '@/lib/tmux-socket-dir';

/**
 * A background job's stderr and exit-code files (`tab bg add --stderr-file/--exit-code-file`, S10 review r1 F2). A
 * seat names them anywhere it writes: a scratch folder, /tmp, a repository. The server reads their tail back to the
 * tab, so a name is refused when it reaches what the server holds and the seat must not: the server's state (tokens,
 * keys, logs), the kernel's files (/proc, /sys, /dev), systemd credentials, and the tmux socket folder. The check runs
 * on real paths when the job registers, and again on the opened descriptor when the tail is read.
 *
 * The agent side reads the file as the agents' user (S5b2-2d part 7c-4), so the kernel lets it open only what that user
 * may open. With `PMUX_AGENT_USER` (set by the install, when the agents run as their own user) the server's whole home is
 * denied too, and a PMUX_AGENT_USER that names no user refuses every file before the agent side is asked. Without
 * PMUX_AGENT_USER (a single-user install) the home is not denied.
 *
 * The same denied folders judge a seat's handoff file (`handoff-path.ts`, S10 review r2 A), with the workspace's seats
 * folder exempt from the denied folders that hold it.
 */

const AGENT_USER_ENV = 'PMUX_AGENT_USER';

/** A blank name is no name, here as in homes.ts (S5e r1 F6). */
const named = (agentUser: string | undefined): string | undefined => agentUser?.trim() || undefined;

/**
 * The tmux socket folders: the agents' (in service-user mode, /tmp/tmux-<agent uid>, as tmux.ts names it), and the
 * server's own, which stays denied in every mode.
 */
const tmuxSocketDirs = (): string[] => {
  const own = ownTmuxSocketDir(process.env, os.userInfo().uid);
  const agents = agentTmuxSocketDir(process.env, os.userInfo().uid);
  return agents === own ? [own] : [agents, own];
};

/** The folders a job file may never be in, before real paths: the list above, plus the home with an agent user. */
export const deniedJobRoots = (agentUser: string | undefined = agentUserOfEnv()): string[] => [
  serverStateDir(),
  '/proc',
  '/sys',
  '/dev',
  '/run/credentials',
  ...tmuxSocketDirs(),
  ...(named(agentUser) ? [serverHome()] : []),
];

/**
 * The uid of `PMUX_AGENT_USER` (a name in /etc/passwd, or a number): undefined when it is not set, null when it is set
 * and cannot be resolved, so the caller refuses every file rather than reading with no owner rule.
 */
export const agentUid = async (agentUser: string | undefined = agentUserOfEnv()): Promise<number | null | undefined> => {
  const user = named(agentUser);
  if (!user) return undefined;
  if (/^\d+$/.test(user)) return Number(user);
  try {
    const passwd = await fsp.readFile('/etc/passwd', 'utf-8');
    const line = passwd.split('\n').find((entry) => entry.split(':')[0] === user);
    const uid = line ? Number(line.split(':')[2]) : NaN;
    return Number.isInteger(uid) ? uid : null;
  } catch {
    return null;
  }
};

/**
 * The reason a PMUX_AGENT_USER that names no user on this host refuses every agents' file, or null when it names one or
 * is not set. Every caller checks it before it asks the agent side anything (#217 r1 (4)).
 */
export const agentUserRefusal = async (agentUser: string | undefined = agentUserOfEnv()): Promise<string | null> =>
  ((await agentUid(agentUser)) === null ? `${AGENT_USER_ENV}=${agentUser} names no user on this host` : null);

/**
 * The reason of a job file's or a handoff's check that the agent side refused (#217 r1 (5)): a PMUX_AGENT_USER with no
 * usable home (`AgentHomeError`), or a real path that the agents' user cannot resolve (EACCES, ELOOP, ENOTDIR). The
 * caller answers it as a refusal with this reason. A check that could not run (`couldNotRun`) is no refusal.
 */
export const unresolvedReason = (error: unknown): string => {
  if (error instanceof Error && error.name === 'AgentHomeError') return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  return `the agents' user cannot resolve its real path (${typeof code === 'string' && code !== '' ? code : 'unreadable'})`;
};

const isInsideOrSame = (root: string, target: string): boolean =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/**
 * The real path of each denied folder that exists; a folder that does not exist is also kept by its own name. One at a
 * time: on the agent side one file call holds at most one pool thread (the runner's mount lanes, #219 r1 (2)).
 */
const realDenied = async (roots: readonly string[]): Promise<string[]> => {
  const out: string[] = [];
  for (const root of roots) out.push(root, await fsp.realpath(root).catch(() => root));
  return out;
};

/**
 * The denied folders as an agent-side rule takes them (S5b2-2d part 7c-4): each by its name and by the real path the
 * server resolves, absolute and in normal form, each once. The agent side resolves each again as the agents' user; a
 * folder that user cannot resolve (the server's own state) is still denied by the server's real path of it.
 */
export const deniedJobFolders = async (agentUser: string | undefined = agentUserOfEnv()): Promise<string[]> =>
  [...new Set((await realDenied(deniedJobRoots(agentUser))).map((dir) => path.resolve(/* turbopackIgnore: true */ dir)))];

/** The rule of a job file's tail: anywhere (`/`) but the denied folders, judged by the agent side on the opened file. */
export const jobFileReadRule = async (agentUser: string | undefined = agentUserOfEnv()): Promise<IAgentReadRule> =>
  ({ root: '/', denied: await deniedJobFolders(agentUser) });

const isStrictlyInside = (root: string, target: string): boolean => target !== root && isInsideOrSame(root, target);

/**
 * The reason `realPath` is refused, or null: it is one of the denied folders or inside one. `exempt` is a real folder
 * that a denied folder holding it does not refuse (the handoff's seats folder in the server state).
 */
export const deniedReason = async (realPath: string, roots: readonly string[], exempt?: string): Promise<string | null> => {
  const denied = await realDenied(roots);
  const hit = denied.find((root) =>
    isInsideOrSame(root, realPath) && !(exempt !== undefined && isInsideOrSame(root, exempt) && isStrictlyInside(exempt, realPath)));
  return hit ? `it is in ${hit}, which a file a seat names may not be in` : null;
};

/** The denied-folder rule alone, on a real path (no descriptor yet): for a check before a file is opened or made. */
export const deniedPathReason = async (
  realPath: string, agentUser: string | undefined = agentUserOfEnv(), exempt?: string,
): Promise<string | null> => deniedReason(realPath, deniedJobRoots(agentUser), exempt);

/**
 * Why `file` may not be a job file, or null when it may: an absolute path with no NUL whose real path (the deepest
 * existing parent's, for a file not yet written) is in no denied folder. With an agent user that cannot be resolved,
 * every file is refused, and nothing is asked.
 *
 * On this host the real path is the agents' user's (S5b2-2d part 7c-4): the file is the agent's, so the server's fs
 * never resolves it. A real path the agent side cannot give rejects with its code (EACCES, ELOOP, ENOTDIR, a side that
 * is down): no verdict is made without it. A job on a `remote` host is judged on its normalized path, with no call:
 * this host cannot resolve that host's links, and the remote read runs as the agent's own account there.
 */
export const jobFileRefusal = async (
  file: unknown, agentUser: string | undefined = agentUserOfEnv(), remote = false,
): Promise<string | null> => {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return 'it must be an absolute path';
  if (file.includes('\0')) return 'it holds a NUL byte';
  const unknownUser = await agentUserRefusal(agentUser);
  if (unknownUser !== null) return unknownUser;
  const target = remote ? path.resolve(/* turbopackIgnore: true */ file) : await agentRealOfDeepest(file);
  return deniedReason(target, deniedJobRoots(agentUser));
};
