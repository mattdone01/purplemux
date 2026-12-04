import path from 'path';
import { agentRealOfDeepest } from '@/lib/agent-real-path';
import { realOfDeepest, segment, serverStateDir } from '@/lib/confine';
import type { IAgentConfinedRule, IAgentReadRule } from '@/lib/agent-side/types';
import { deniedJobFolders, deniedPathReason } from '@/lib/job-file-policy';
import { agentHome, agentUser } from '@/lib/homes';

/**
 * A seat's handoff file (ADR-0036, `tab create --handoff <path>`): the server reads it back into the seat's own
 * messages and writes a checkpoint beside it, so its path is confined like any other path a request names (S10 review
 * r1 F1, r2 A). It must lie strictly inside one of the seat's roots: a workspace directory, the seat's working
 * directory when that lies in a workspace directory, or the workspace's seats folder
 * `~/.purplemux/workspaces/<ws>/seats`, where ADR-0036 §7 puts it by convention. It must also pass the denied folders
 * of a job file (`job-file-policy.ts`): `~/.purplemux` except this seats folder, `/proc`, `/sys`, `/dev`,
 * `/run/credentials`, the tmux socket folders, and the server's whole home with `PMUX_AGENT_USER`. On this host the agent
 * side reads and writes the file as the agents' user (S5b2-2d part 7c-4), so the kernel lets it open only what that user
 * may open: there is no owner rule.
 */
export const seatsDir = (workspaceId: string): string =>
  path.join(agentHome(), '.purplemux', 'workspaces', segment(workspaceId), 'seats');

const isInsideOrSame = (root: string, target: string): boolean =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

const isStrictlyInside = (root: string, target: string): boolean => target !== root && isInsideOrSame(root, target);

/**
 * The real path of an agents' folder or file (a workspace directory, the cwd, the seats folder, the handoff), as the
 * agents' user resolves it (S5b2-2d part 7c-4): the server's own fs never reads the agents' folders.
 */
const realOf = (file: string): Promise<string> => agentRealOfDeepest(file);

/** The real path of the server's own state folder, which the server resolves itself: it is no agents' folder. */
const realServerState = (): Promise<string> => {
  const resolved = path.resolve(/* turbopackIgnore: true */ serverStateDir());
  return realOfDeepest(resolved, path.parse(resolved).root);
};

/** An absolute folder in its normal form: a stored `//` or a trailing `/.` is gone (the agent side takes no other). */
const normalFolder = (dir: string): string => path.resolve(/* turbopackIgnore: true */ dir);

/**
 * The roots a seat's handoff file may be in: the workspace directories, the cwd only when it lies in one of them (real
 * paths here; normalized paths for a `remote` seat, whose links the server cannot resolve), absolute ones only, each
 * once and in normal form (S5c-2 review r2 (2): a stored `/a//b` passes the agent side's path grammar); the seats folder
 * is always the last.
 */
export const handoffRoots = async (
  workspaceId: string, cwd: string | null | undefined, directories: readonly string[], remote = false,
): Promise<string[]> => {
  const dirs = directories.filter((dir) => path.isAbsolute(dir)).map(normalFolder);
  const judge = remote ? async (dir: string) => path.resolve(/* turbopackIgnore: true */ dir) : realOf;
  let cwdRoot: string[] = [];
  if (typeof cwd === 'string' && path.isAbsolute(cwd)) {
    const at = await judge(cwd);
    const within = await Promise.all(dirs.map(async (dir) => isInsideOrSame(await judge(dir), at)));
    if (within.some(Boolean)) cwdRoot = [normalFolder(cwd)];
  }
  return [...new Set([...cwdRoot, ...dirs])].concat(seatsDir(workspaceId));
};

/**
 * The real seats folder that the denied server state does not refuse: the one place there a handoff may be (#217 r1
 * (1)). Only in single-user mode, where the seats folder is `~/.purplemux/workspaces/<ws>/seats` of the server's own
 * home; in service-user mode it is in the agents' home, outside the server state, so nothing is exempt. The seats
 * folder (the last root) must lie in the server state by name, and the agents' user must resolve it to the server's
 * real state plus the same relative path. An agent that makes the seats folder, or a folder above it, a link to another
 * place in the state (its logs) gets no exemption, so a read or a write there is refused.
 */
const exemptSeats = async (roots: readonly string[], realRoots: readonly string[]): Promise<string | undefined> => {
  const named = roots.at(-1);
  const real = realRoots.at(-1);
  if (agentUser() !== undefined || named === undefined || real === undefined) return undefined;
  const state = path.resolve(/* turbopackIgnore: true */ serverStateDir());
  const seats = normalFolder(named);
  if (!isStrictlyInside(state, seats)) return undefined;
  const expected = path.join(/* turbopackIgnore: true */ await realServerState(), path.relative(state, seats));
  return real === expected ? real : undefined;
};

/** Why the real path is not a local handoff, or null: strictly inside a real root, and in no denied folder. */
const refusalAmong = async (realTarget: string, roots: readonly string[], realRoots: readonly string[]): Promise<string | null> => {
  if (!realRoots.some((root) => isStrictlyInside(root, realTarget))) return 'it is in none of the seat\'s roots';
  return deniedPathReason(realTarget, undefined, await exemptSeats(roots, realRoots));
};

const localRefusal = async (realTarget: string, roots: readonly string[]): Promise<string | null> =>
  refusalAmong(realTarget, roots, await Promise.all(roots.map(realOf)));

/**
 * `localRefusal` as plain data for `agentSide().files.createConfined` (S5b1 review r1 F1): the seat's roots, the denied
 * folders of a job file, each by its name and by the server's real path (S5b2-2d part 7c-4: the agents' user may not
 * resolve the server's own folders), and the seats folder they do not refuse. The agent side judges the opened file by it.
 */
export const handoffCreateRule = async (roots: readonly string[]): Promise<IAgentConfinedRule> => ({
  roots: roots.map(normalFolder),
  denied: await deniedJobFolders(),
  exempt: await exemptSeats(roots, await Promise.all(roots.map(realOf))),
});

/**
 * The read rule of a local handoff whose real path is `realTarget` (S5b2-2d part 7c-4), for `agentSide().files.tail`:
 * the first root whose real path holds it, the denied folders by name and by the server's real path, and the seats folder
 * as the one allowed folder when they hold it. Null when `localRefusal` refuses the real path. The agent side judges the
 * OPENED file by the rule again, so a link or a folder swapped after this check reads nothing.
 */
export const handoffReadRule = async (realTarget: string, roots: readonly string[]): Promise<IAgentReadRule | null> => {
  const realRoots = await Promise.all(roots.map(realOf));
  if ((await refusalAmong(realTarget, roots, realRoots)) !== null) return null;
  const at = realRoots.findIndex((root) => isStrictlyInside(root, realTarget));
  const seats = await exemptSeats(roots, realRoots);
  return { root: normalFolder(roots[at]), denied: await deniedJobFolders(), ...(seats === undefined ? {} : { allowed: [seats] }) };
};

/** The local rule on a real path, before a file is opened or made (`localRefusal`). */
export const isLocalHandoffAllowed = async (realTarget: string, roots: readonly string[]): Promise<boolean> =>
  (await localRefusal(realTarget, roots)) === null;

/**
 * Why `file` may not be the seat's handoff, or null when it may. On this host the file is judged on real paths (the
 * deepest existing part, as the file and the seats folder need not exist yet), so a link cannot lead out. On a remote
 * host the server cannot resolve links; the normalized path must lie lexically inside a root, and the remote side
 * runs as the agent's own account there.
 */
export const handoffRefusal = async (file: string, roots: readonly string[], remote: boolean): Promise<string | null> => {
  const target = path.resolve(/* turbopackIgnore: true */ file);
  const refusal = (why: string) =>
    `handoff must be inside the tab's working directory, a workspace directory or ${roots.at(-1)}; ${why}; got ${JSON.stringify(file)}`;
  if (remote) {
    return roots.some((root) => isStrictlyInside(path.resolve(/* turbopackIgnore: true */ root), target))
      ? null : refusal('it is in none of the seat\'s roots');
  }
  const why = await localRefusal(await realOf(target), roots);
  return why === null ? null : refusal(why);
};
