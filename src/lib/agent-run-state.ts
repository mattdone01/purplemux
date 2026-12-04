import { getProcessArgs, processState } from '@/lib/process-utils';

/**
 * Whether an agent runs in a pane, with a third answer (S5b2-2d, #188 r2 (1)): `unknown` when none of the processes
 * matched and the arguments of at least one that may still run could not be read.
 */
export type TAgentRunState = 'running' | 'not-running' | 'unknown';

/** The first process whose arguments match decides; a process that is known to be gone is none. */
export const agentRunState = async (
  pids: readonly number[],
  matches: (args: string) => boolean,
): Promise<TAgentRunState> => {
  let unknown = false;
  for (const pid of pids) {
    const args = await getProcessArgs(pid);
    if (args === null) {
      if (await processState(pid) !== 'gone') unknown = true;
    } else if (args && matches(args)) {
      return 'running';
    }
  }
  return unknown ? 'unknown' : 'not-running';
};
