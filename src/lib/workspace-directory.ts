import path from 'path';
import { agentSide } from '@/lib/agent-side';
import type { TDirectoryStat } from '@/lib/path-safety';

// A workspace's project directory is in the agents' home, so the server reads and makes it through the agent side
// (S5b2; the S5b1 r2 note): workspace-store keeps only the server's own state. The path is resolved first, as the
// workspace list compares it (`findPrimaryDirOwner`), because the agent side takes only a normalized absolute path.

/** What is at `directory` in the agents' home: a directory, something else, or nothing (also a refused read). */
export const statWorkspaceDirectory = async (directory: string): Promise<TDirectoryStat> => {
  try {
    const stat = await agentSide().files.stat(path.resolve(directory));
    return stat.kind === 'dir' ? 'directory' : 'file';
  } catch {
    return 'missing';
  }
};

/** Makes `directory` and its missing parents in the agents' home. */
export const createWorkspaceDirectory = (directory: string): Promise<void> =>
  agentSide().files.mkdir(path.resolve(directory), { recursive: true });
