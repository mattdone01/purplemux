import { isAgentRunning } from '@/lib/agent-running';
import type { IAgentHostRow, IAgentTabGroup } from '@/types/fleet-cost';
import type { TPoolHostRead } from '@/types/pool';
import type { TCliState } from '@/types/timeline';

// Agent tabs per machine (MC-2): each live agent tab on its host (ADR-0022: a tab without `host` runs here), busy or
// idle from its status, grouped by provider, model and effort; and the host's CPU and memory from the last pool read.
// A tab is live while its agent process runs (`isAgentRunning`); an exited agent, or one whose state is not known, is
// counted apart and never as live (review r1, 4). A host the pool did not measure says "not measured", never 0.

export interface IAgentTabFact {
  host: string | null;
  providerId: string | null;
  model: string | null;
  effort: string | null;
  /** The served cliState; null when the status manager holds none for the tab. */
  cliState: string | null;
}

const BUSY = new Set(['busy', 'needs-input']);

type TActivity = 'busy' | 'idle' | 'notRunning';

export const activityOf = (cliState: string | null): TActivity => {
  if (!isAgentRunning((cliState ?? undefined) as TCliState | undefined)) return 'notRunning';
  return BUSY.has(cliState as string) ? 'busy' : 'idle';
};

const metricsOf = (read: TPoolHostRead | undefined): IAgentHostRow['metrics'] => {
  if (!read) return { state: 'not-measured', reason: 'not a pool host: no read of its CPU or memory' };
  if (read.state !== 'known') return { state: 'not-measured', reason: read.reason };
  return {
    state: 'measured', threads: read.metrics.threads, load1: read.metrics.load1,
    memTotalBytes: read.metrics.memTotalBytes, memAvailableBytes: read.metrics.memAvailableBytes, readAt: read.readAt,
  };
};

/**
 * One row per host that has a live agent tab or is a pool host. The local host comes first, then by name. `localName`
 * names this host as the pool reader does.
 */
export const agentHostRows = (tabs: readonly IAgentTabFact[], poolReads: readonly TPoolHostRead[], localName: string): IAgentHostRow[] => {
  const reads = new Map(poolReads.map((read) => [read.host, read]));
  const hosts = new Set<string>([localName, ...poolReads.map((read) => read.host)]);
  for (const tab of tabs) hosts.add(tab.host ?? localName);
  return [...hosts].map((host): IAgentHostRow => {
    const own = tabs.filter((tab) => (tab.host ?? localName) === host);
    const groups = new Map<string, IAgentTabGroup>();
    const counts = { busy: 0, idle: 0, notRunning: 0 };
    for (const tab of own) {
      const activity = activityOf(tab.cliState);
      counts[activity] += 1;
      if (activity === 'notRunning') continue;
      const key = JSON.stringify([tab.providerId, tab.model, tab.effort]);
      const group = groups.get(key) ?? { providerId: tab.providerId, model: tab.model, effort: tab.effort, busy: 0, idle: 0 };
      group[activity] += 1;
      groups.set(key, group);
    }
    return {
      host,
      local: host === localName,
      tabs: counts.busy + counts.idle,
      ...counts,
      groups: [...groups.values()].sort((a, b) => (b.busy + b.idle) - (a.busy + a.idle)),
      metrics: metricsOf(reads.get(host)),
    };
  }).sort((a, b) => Number(b.local) - Number(a.local) || a.host.localeCompare(b.host));
};
