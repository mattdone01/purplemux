// What the remote resume did for each remote agent tab (ADR-0052), kept in memory only: `tab status` and the fleet
// status serve it, so a skip is explained on the tab as well as in the log. A launch, a restart or a close clears
// it, so a record never outlives the state it describes; a server restart starts with none.

/** live: the agent ran, nothing was typed. resumed: the resume line was typed and claude started. */
export type TRemoteResumeOutcome = 'live' | 'resumed' | 'skipped' | 'retrying' | 'failed';

export interface IRemoteResumeRecord {
  outcome: TRemoteResumeOutcome;
  /** Why, in words; null for `live` and `resumed`. */
  reason: string | null;
  host: string;
  at: number;
}

const g = globalThis as unknown as { __ptRemoteResumeRecords?: Map<string, IRemoteResumeRecord> };
if (!g.__ptRemoteResumeRecords) g.__ptRemoteResumeRecords = new Map();
const records = g.__ptRemoteResumeRecords;

export const setRemoteResumeRecord = (tabId: string, record: IRemoteResumeRecord): void => {
  records.set(tabId, record);
};

export const remoteResumeRecordOf = (tabId: string): IRemoteResumeRecord | null => records.get(tabId) ?? null;

export const clearRemoteResumeRecord = (tabId: string): void => {
  records.delete(tabId);
};
