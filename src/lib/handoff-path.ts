import os from 'os';
import path from 'path';
import { realOfDeepest, segment, serverStateDir } from '@/lib/confine';

/**
 * A seat's handoff file (ADR-0036, `tab create --handoff <path>`): the server reads it back into the seat's own
 * messages and writes a checkpoint beside it, so its path is confined like any other path a request names (S10 review
 * r1 F1). It must lie strictly inside one of the seat's roots: its working directory, its workspace's directories, or
 * the workspace's seats folder `~/.purplemux/workspaces/<ws>/seats`, where ADR-0036 §7 puts it by convention. The rest
 * of the server's state (`~/.purplemux`: tokens, keys, logs) is refused even when a workspace directory holds it, so a
 * workspace on the home folder cannot bring the server's own files into a seat.
 */
export const seatsDir = (workspaceId: string): string =>
  path.join(os.homedir(), '.purplemux', 'workspaces', segment(workspaceId), 'seats');

/** The roots a seat's handoff file may be in: absolute ones only, each once; the seats folder is always the last. */
export const handoffRoots = (workspaceId: string, cwd: string | null | undefined, directories: readonly string[]): string[] =>
  [...new Set([cwd, ...directories].filter((dir): dir is string => typeof dir === 'string' && path.isAbsolute(dir)))]
    .concat(seatsDir(workspaceId));

const isStrictlyInside = (root: string, target: string): boolean =>
  target !== root && target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

const realOf = (file: string): Promise<string> => {
  const resolved = path.resolve(/* turbopackIgnore: true */ file);
  return realOfDeepest(resolved, path.parse(resolved).root);
};

/**
 * The local rule on a real path: strictly inside one of `roots` (real paths, the deepest existing part), and when it is
 * in the server's state, strictly inside the seats folder (the last root), itself in the server's state.
 */
export const isLocalHandoffAllowed = async (realTarget: string, roots: readonly string[]): Promise<boolean> => {
  const realRoots = await Promise.all(roots.map(realOf));
  if (!realRoots.some((root) => isStrictlyInside(root, realTarget))) return false;
  const state = await realOf(serverStateDir());
  if (realTarget !== state && !isStrictlyInside(state, realTarget)) return true;
  const seats = realRoots.at(-1);
  return seats !== undefined && isStrictlyInside(state, seats) && isStrictlyInside(seats, realTarget);
};

/**
 * Why `file` may not be the seat's handoff, or null when it may. On this host the file is judged on real paths (the
 * deepest existing part, as the file and the seats folder need not exist yet) by `isLocalHandoffAllowed`, so a link
 * cannot lead out. On a remote host the server cannot resolve links; the normalized path must lie lexically inside a
 * root, and the remote side runs as the agent's own account there.
 */
export const handoffRefusal = async (file: string, roots: readonly string[], remote: boolean): Promise<string | null> => {
  const target = path.resolve(/* turbopackIgnore: true */ file);
  const refusal = `handoff must be inside the tab's working directory, a workspace directory or ${roots.at(-1)}, and not in the server's state outside that seats folder; got ${JSON.stringify(file)}`;
  if (remote) return roots.some((root) => isStrictlyInside(path.resolve(/* turbopackIgnore: true */ root), target)) ? null : refusal;
  return (await isLocalHandoffAllowed(await realOf(target), roots)) ? null : refusal;
};
