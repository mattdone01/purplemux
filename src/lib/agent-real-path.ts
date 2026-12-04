import path from 'path';
import { agentSide } from '@/lib/agent-side';
import type { IAgentFiles } from '@/lib/agent-side/types';

export interface IAgentRealOptions {
  /** The side to ask; `agentSide().files` when not given (a remote transcript's copy is asked of the server's own). */
  files?: IAgentFiles;
  /**
   * The folders the walk may not climb out of, by their words or their real paths (#210 r1 (7)): when the next part up
   * is in none of them, the answer is the path itself, in normal form, which no rule of those folders passes.
   */
  stopAt?: readonly string[];
}

const isInsideOrSame = (root: string, target: string): boolean =>
  target === root || target.startsWith(root === path.sep ? root : root + path.sep);

/**
 * The real path of `target` as the agents' user resolves it (S5b2-2d part 7c): the real path of its deepest existing
 * part, asked of the agent side's `realpath`, with the rest appended. With no part of it there below `/`, `/` is the
 * deepest, unless `stopAt` ends the walk first. Only ENOENT walks up: any other rejection (EACCES, ELOOP, ENOTDIR, a side
 * that is down) goes to the caller, which decides what a path it cannot resolve means. The agent-side form of confine.ts
 * `realOfDeepest(target, '/')`: the server's own fs never reads the agents' folders. The one walk of the agents' real
 * paths: the handoff, the job files, the codex hook transcript and the transcript rules (`path-validation.ts`) use it.
 */
export const agentRealOfDeepest = async (target: string, options: IAgentRealOptions = {}): Promise<string> => {
  const files = options.files ?? agentSide().files;
  const resolved = path.resolve(/* turbopackIgnore: true */ target);
  const stops = options.stopAt?.map((root) => path.resolve(/* turbopackIgnore: true */ root));
  const tail: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      return path.join(/* turbopackIgnore: true */ await files.realpath(current), ...tail);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (stops && !stops.some((root) => isInsideOrSame(root, parent))) return resolved;
      if (parent === current) throw error;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
};
