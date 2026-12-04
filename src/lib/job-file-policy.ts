import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { isPathConfinementError, openChecked, realOfDeepest, serverStateDir, type IVerifiedFile } from '@/lib/confine';
import { agentUser as agentUserOfEnv, serverHome } from '@/lib/homes';
import { agentTmuxSocketDir, ownTmuxSocketDir } from '@/lib/tmux-socket-dir';

/**
 * A background job's stderr and exit-code files (`tab bg add --stderr-file/--exit-code-file`, S10 review r1 F2). A
 * seat names them anywhere it writes: a scratch folder, /tmp, a repository. The server reads their tail back to the
 * tab, so a name is refused when it reaches what the server holds and the seat must not: the server's state (tokens,
 * keys, logs), the kernel's files (/proc, /sys, /dev), systemd credentials, and the tmux socket folder. The check runs
 * on real paths when the job registers, and again on the opened descriptor when the tail is read.
 *
 * With `PMUX_AGENT_USER` (set by the install, when the agents run as their own user), the file must also belong to
 * that user and never to the server's, and the server's whole home is refused. Without PMUX_AGENT_USER (a single-user
 * install) the home is not refused.
 *
 * The same rule judges a seat's handoff file (`seat-host-io.ts`, S10 review r2 A): `descriptorRefusal` on the opened
 * descriptor, with the workspace's seats folder exempt from the denied folders that hold it.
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

/**
 * Why the opened descriptor at `realPath` with `stat` may not be read, or null when it may: the denied folders (with
 * `exempt` as in `deniedReason`) and, with an agent user, the owner rule: the agent's uid and never the server's.
 */
export const descriptorRefusal = async (
  realPath: string, stat: fs.Stats, agentUser: string | undefined = agentUserOfEnv(), exempt?: string,
): Promise<string | null> => {
  const uid = await agentUid(agentUser);
  if (uid === null) return `${AGENT_USER_ENV}=${agentUser} names no user on this host`;
  const denied = await deniedReason(realPath, deniedJobRoots(agentUser), exempt);
  if (denied) return denied;
  if (uid === undefined) return null;
  if (stat.uid !== uid) return `it belongs to uid ${stat.uid}, not to ${AGENT_USER_ENV} (uid ${uid})`;
  return stat.uid === process.getuid?.() ? 'it belongs to the server\'s user' : null;
};

/** The denied-folder rule alone, on a real path (no descriptor yet): for a check before a file is opened or made. */
export const deniedPathReason = async (
  realPath: string, agentUser: string | undefined = agentUserOfEnv(), exempt?: string,
): Promise<string | null> => deniedReason(realPath, deniedJobRoots(agentUser), exempt);

/**
 * Why `file` may not be a job file, or null when it may: an absolute path with no NUL whose real path (the deepest
 * existing parent's, for a file not yet written) is in no denied folder. With an agent user that cannot be resolved,
 * every file is refused.
 */
export const jobFileRefusal = async (file: unknown, agentUser: string | undefined = agentUserOfEnv()): Promise<string | null> => {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return 'it must be an absolute path';
  if (file.includes('\0')) return 'it holds a NUL byte';
  if ((await agentUid(agentUser)) === null) return `${AGENT_USER_ENV}=${agentUser} names no user on this host`;
  const resolved = path.resolve(/* turbopackIgnore: true */ file);
  return deniedReason(await realOfDeepest(resolved, path.parse(resolved).root), deniedJobRoots(agentUser));
};

/**
 * Opens a job file to read its tail, judged on the opened descriptor: a regular file, its real path in no denied
 * folder, and with an agent user, owned by that user and not by the server's. Null when it is refused or missing.
 */
export const openJobFile = async (file: string, agentUser: string | undefined = agentUserOfEnv()): Promise<IVerifiedFile | null> => {
  try {
    return await openChecked(file, async (realPath, stat: fs.Stats) => (await descriptorRefusal(realPath, stat, agentUser)) === null);
  } catch (error) {
    if (isPathConfinementError(error) || (error as NodeJS.ErrnoException).code !== undefined) return null;
    throw error;
  }
};
