import os from 'os';
import path from 'path';
import { realOfDeepest, segment } from '@/lib/confine';

/**
 * A seat's handoff file (ADR-0036, `tab create --handoff <path>`): the server reads it back into the seat's own
 * messages and writes a checkpoint beside it, so its path is confined like any other path a request names (S10 review
 * r1 F1). It must lie strictly inside one of the seat's roots: its working directory, its workspace's directories, or
 * the workspace's seats folder `~/.purplemux/workspaces/<ws>/seats`, where ADR-0036 §7 puts it by convention.
 */
export const seatsDir = (workspaceId: string): string =>
  path.join(os.homedir(), '.purplemux', 'workspaces', segment(workspaceId), 'seats');

/** The roots a seat's handoff file may be in: absolute ones only, each once. */
export const handoffRoots = (workspaceId: string, cwd: string | null | undefined, directories: readonly string[]): string[] =>
  [...new Set([cwd, ...directories].filter((dir): dir is string => typeof dir === 'string' && path.isAbsolute(dir)))]
    .concat(seatsDir(workspaceId));

const isStrictlyInside = (root: string, target: string): boolean =>
  target !== root && target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/**
 * Why `file` may not be the seat's handoff, or null when it may. On this host both sides are judged on real paths (the
 * deepest existing part, as the file and the seats folder need not exist yet), so a link cannot lead out. On a remote
 * host the server cannot resolve links; the normalized path must lie lexically inside a root, and the remote side
 * runs as the agent's own account there.
 */
export const handoffRefusal = async (file: string, roots: readonly string[], remote: boolean): Promise<string | null> => {
  const target = path.resolve(/* turbopackIgnore: true */ file);
  const refusal = `handoff must be inside the tab's working directory, a workspace directory or ${roots.at(-1)}; got ${JSON.stringify(file)}`;
  if (remote) return roots.some((root) => isStrictlyInside(path.resolve(/* turbopackIgnore: true */ root), target)) ? null : refusal;
  const realTarget = await realOfDeepest(target, path.parse(target).root);
  for (const root of roots) {
    const resolved = path.resolve(/* turbopackIgnore: true */ root);
    if (isStrictlyInside(await realOfDeepest(resolved, path.parse(resolved).root), realTarget)) return null;
  }
  return refusal;
};
