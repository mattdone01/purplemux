import type { TCliState } from '@/types/timeline';

/** Whether a tab's agent process runs: `inactive` is "agent process gone"; `unknown` is not known to run. */
export const isAgentRunning = (cliState: TCliState | undefined): boolean =>
  cliState !== undefined && cliState !== 'inactive' && cliState !== 'unknown';
