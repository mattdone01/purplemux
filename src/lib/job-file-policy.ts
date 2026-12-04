import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { isPathConfinementError, openChecked, realOfDeepest, serverStateDir, type IVerifiedFile } from '@/lib/confine';

/**
 * A background job's stderr and exit-code files (`tab bg add --stderr-file/--exit-code-file`, S10 review r1 F2). A
 * seat names them anywhere it writes: a scratch folder, /tmp, a repository. The server reads their tail back to the
 * tab, so a name is refused when it reaches what the server holds and the seat must not: the server's state (tokens,
 * keys, logs), the kernel's files (/proc, /sys, /dev), systemd credentials, and the tmux socket folder. The check runs
 * on real paths when the job registers, and again on the opened descriptor when the tail is read.
 *
 * Once the agents run as their own user (`PMUX_AGENT_USER`, set by the install), the file must also belong to that
 * user and never to the server's, and the server's whole home is refused. Today one user runs both, so the home is
 * not refused: the seats' scratch folders (~/.cache/claude-tmp) are under it.
 */

const AGENT_USER_ENV = 'PMUX_AGENT_USER';

/** The tmux socket folder of this server, as tmux.ts names it. */
const tmuxSocketDir = (): string => path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${os.userInfo().uid}`);

/** The folders a job file may never be in, before real paths: the list above, plus the home with an agent user. */
export const deniedJobRoots = (agentUser: string | undefined = process.env[AGENT_USER_ENV]): string[] => [
  serverStateDir(),
  '/proc',
  '/sys',
  '/dev',
  '/run/credentials',
  tmuxSocketDir(),
  ...(agentUser ? [os.homedir()] : []),
];

/**
 * The uid of `PMUX_AGENT_USER` (a name in /etc/passwd, or a number): undefined when it is not set, null when it is set
 * and cannot be resolved, so the caller refuses every file rather than reading with no owner rule.
 */
export const agentUid = async (agentUser: string | undefined = process.env[AGENT_USER_ENV]): Promise<number | null | undefined> => {
  if (!agentUser) return undefined;
  if (/^\d+$/.test(agentUser)) return Number(agentUser);
  try {
    const passwd = await fsp.readFile('/etc/passwd', 'utf-8');
    const line = passwd.split('\n').find((entry) => entry.split(':')[0] === agentUser);
    const uid = line ? Number(line.split(':')[2]) : NaN;
    return Number.isInteger(uid) ? uid : null;
  } catch {
    return null;
  }
};

const isInsideOrSame = (root: string, target: string): boolean =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The real path of each denied folder that exists; a folder that does not exist is also kept by its own name. */
const realDenied = async (roots: readonly string[]): Promise<string[]> =>
  (await Promise.all(roots.map(async (root) => [root, await fsp.realpath(root).catch(() => root)]))).flat();

/** The reason `realPath` is refused, or null: it is one of the denied folders or inside one. */
const deniedReason = async (realPath: string, roots: readonly string[]): Promise<string | null> => {
  const denied = await realDenied(roots);
  const hit = denied.find((root) => isInsideOrSame(root, realPath));
  return hit ? `it is in ${hit}, which a job file may not be in` : null;
};

/**
 * Why `file` may not be a job file, or null when it may: an absolute path with no NUL whose real path (the deepest
 * existing parent's, for a file not yet written) is in no denied folder. With an agent user that cannot be resolved,
 * every file is refused.
 */
export const jobFileRefusal = async (file: unknown, agentUser: string | undefined = process.env[AGENT_USER_ENV]): Promise<string | null> => {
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
export const openJobFile = async (file: string, agentUser: string | undefined = process.env[AGENT_USER_ENV]): Promise<IVerifiedFile | null> => {
  const uid = await agentUid(agentUser);
  if (uid === null) return null;
  const roots = deniedJobRoots(agentUser);
  try {
    return await openChecked(file, async (realPath, stat: fs.Stats) => {
      if ((await deniedReason(realPath, roots)) !== null) return false;
      if (uid === undefined) return true;
      return stat.uid === uid && stat.uid !== process.getuid?.();
    });
  } catch (error) {
    if (isPathConfinementError(error) || (error as NodeJS.ErrnoException).code !== undefined) return null;
    throw error;
  }
};
