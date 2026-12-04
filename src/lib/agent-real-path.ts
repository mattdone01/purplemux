import path from 'path';
import { agentSide } from '@/lib/agent-side';

/**
 * The real path of `target` as the agents' user resolves it (S5b2-2d part 7c): the real path of its deepest existing
 * part, asked of `agentSide().files.realpath`, with the rest appended. With no part of it there below `/`, `/` is the
 * deepest. Only ENOENT walks up: any other rejection (EACCES, ELOOP, ENOTDIR, a side that is down) goes to the caller,
 * which decides what a path it cannot resolve means. The agent-side form of confine.ts `realOfDeepest(target, '/')`:
 * the server's own fs never reads the agents' folders.
 */
export const agentRealOfDeepest = async (target: string): Promise<string> => {
  const tail: string[] = [];
  let current = path.resolve(/* turbopackIgnore: true */ target);
  for (;;) {
    try {
      const real = await agentSide().files.realpath(current);
      return tail.length ? path.join(/* turbopackIgnore: true */ real, ...tail.reverse()) : real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      tail.push(path.basename(current));
      current = parent;
    }
  }
};
