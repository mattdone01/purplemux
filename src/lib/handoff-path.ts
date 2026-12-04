import type fs from 'fs';
import path from 'path';
import { realOfDeepest, segment, serverStateDir } from '@/lib/confine';
import type { IAgentConfinedRule } from '@/lib/agent-side/types';
import { deniedJobRoots, deniedPathReason, descriptorRefusal } from '@/lib/job-file-policy';
import { agentHome } from '@/lib/homes';

/**
 * A seat's handoff file (ADR-0036, `tab create --handoff <path>`): the server reads it back into the seat's own
 * messages and writes a checkpoint beside it, so its path is confined like any other path a request names (S10 review
 * r1 F1, r2 A). It must lie strictly inside one of the seat's roots: a workspace directory, the seat's working
 * directory when that lies in a workspace directory, or the workspace's seats folder
 * `~/.purplemux/workspaces/<ws>/seats`, where ADR-0036 §7 puts it by convention. It must also pass the rule of a job
 * file (`job-file-policy.ts`): no denied folder (`~/.purplemux` except this seats folder, `/proc`, `/sys`, `/dev`,
 * `/run/credentials`, the tmux socket folder; the whole home with `PMUX_AGENT_USER`), and with `PMUX_AGENT_USER` a
 * file the agent's user owns.
 */
export const seatsDir = (workspaceId: string): string =>
  path.join(agentHome(), '.purplemux', 'workspaces', segment(workspaceId), 'seats');

const isInsideOrSame = (root: string, target: string): boolean =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

const isStrictlyInside = (root: string, target: string): boolean => target !== root && isInsideOrSame(root, target);

const realOf = (file: string): Promise<string> => {
  const resolved = path.resolve(/* turbopackIgnore: true */ file);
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

/** The real seats folder (the last root) when it lies in the server state: the one place there a handoff may be. */
const exemptSeats = async (realRoots: readonly string[]): Promise<string | undefined> => {
  const seats = realRoots.at(-1);
  return seats !== undefined && isStrictlyInside(await realOf(serverStateDir()), seats) ? seats : undefined;
};

/** Why the real path is not a local handoff, or null: strictly inside a root, and in no denied folder. */
const localRefusal = async (realTarget: string, roots: readonly string[]): Promise<string | null> => {
  const realRoots = await Promise.all(roots.map(realOf));
  if (!realRoots.some((root) => isStrictlyInside(root, realTarget))) return 'it is in none of the seat\'s roots';
  return deniedPathReason(realTarget, undefined, await exemptSeats(realRoots));
};

/**
 * `localRefusal` as plain data for `agentSide().files.createConfined` (S5b1 review r1 F1): the seat's roots, the denied
 * folders of a job file, and the seats folder they do not refuse. The agent side judges the opened file by it.
 */
export const handoffCreateRule = async (roots: readonly string[]): Promise<IAgentConfinedRule> => ({
  roots: roots.map(normalFolder),
  denied: deniedJobRoots().map(normalFolder),
  exempt: await exemptSeats(await Promise.all(roots.map(realOf))),
});

/** The local rule on a real path, before a file is opened or made (`localRefusal`). */
export const isLocalHandoffAllowed = async (realTarget: string, roots: readonly string[]): Promise<boolean> =>
  (await localRefusal(realTarget, roots)) === null;

/** The local rule on an opened descriptor: `isLocalHandoffAllowed`, and the owner rule of a job file. */
export const isHandoffDescriptorAllowed = async (realPath: string, stat: fs.Stats, roots: readonly string[]): Promise<boolean> =>
  (await isLocalHandoffAllowed(realPath, roots))
  && (await descriptorRefusal(realPath, stat, undefined, await exemptSeats(await Promise.all(roots.map(realOf))))) === null;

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
