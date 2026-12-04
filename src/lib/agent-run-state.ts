import { getProcessArgs, processState, readChildPids } from '@/lib/process-utils';

/**
 * Whether an agent runs in a pane, with a third answer (S5b2-2d, #188 r2 (1)): `unknown` when none of the processes
 * matched and the arguments of at least one that may still run, or the children of one, could not be read.
 */
export type TAgentRunState = 'running' | 'not-running' | 'unknown';

/** The processes of a pane: its children and theirs. `complete` is false when a listing failed, so one may be missing. */
export interface IPaneProcesses {
  pids: number[];
  complete: boolean;
}

export const paneProcesses = async (panePid: number, preloadedChildPids?: number[]): Promise<IPaneProcesses> => {
  const direct = preloadedChildPids ?? await readChildPids(panePid);
  if (!direct) return { pids: [], complete: false };
  const grand = await Promise.all(direct.map((pid) => readChildPids(pid)));
  return { pids: [...direct, ...grand.flatMap((pids) => pids ?? [])], complete: !grand.includes(null) };
};

/**
 * The first process whose arguments match: it decides, whatever else could not be read. Without one, `unknown` when a
 * process may be missing from the list or may run with arguments no read gave, else null.
 */
export const findAgentProcess = async (
  { pids, complete }: IPaneProcesses,
  matches: (args: string) => boolean,
): Promise<{ pid: number; args: string } | 'unknown' | null> => {
  let unknown = !complete;
  for (const pid of pids) {
    const args = await getProcessArgs(pid);
    if (args === null) {
      // A process that is known to be gone is none.
      if (await processState(pid) !== 'gone') unknown = true;
    } else if (args && matches(args)) {
      return { pid, args };
    }
  }
  return unknown ? 'unknown' : null;
};

export const agentRunState = async (processes: IPaneProcesses, matches: (args: string) => boolean): Promise<TAgentRunState> => {
  const found = await findAgentProcess(processes, matches);
  if (found === null) return 'not-running';
  return found === 'unknown' ? 'unknown' : 'running';
};
