import path from 'path';
import { agentSide } from '@/lib/agent-side';

// A workspace's own files in the agents' home: its prompt and its seats folder (S5e r1 F5). They belong to the agents'
// user, so the agent side removes them (S5c-2): in service-user mode, the runner. layout-store keeps only the server's
// own state and calls this module (a module is one side or the other, S5b1 r2).

/** Removes the prompt and the seats folder of the workspace whose agent-home folder is `dir`. */
export const removeAgentWorkspaceFiles = async (dir: string): Promise<void> => {
  const { files } = agentSide();
  await files.rm(path.join(dir, 'claude-prompt.md'), { force: true });
  await files.rm(path.join(dir, 'seats'), { recursive: true, force: true });
};
