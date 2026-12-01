import { appendCoordinationAudit } from '@/lib/coordination-audit';
import { FleetConfigError, mutateFleetConfig, setValue, valueOf } from '@/lib/fleet-config-store';
import { GITHUB_WATCH_REPOS_KEY, addWatchedRepo, parseWatchedRepos, removeWatchedRepo } from '@/lib/github-board/config';
import type { IFleetConfigSetter } from '@/types/fleet-config';

// Add or remove a watched repository from the board (MC-1). The signed-in owner writes `github.watch.repos` through
// the fleet-config store, under its one lock, with the version the board showed; the change is audited like every
// fleet-config write. The first change of an unset key starts from the default list.

export type TWatchAction = 'add' | 'remove';

export interface IWatchChange {
  action: TWatchAction;
  repo: string;
  /** The version the board showed; a change since then is refused (409), never overwritten. */
  expectedVersion?: number;
}

/** The owner's signed-in session: the setter the store records for a write from Mission Control. */
const HUMAN_SETTER: IFleetConfigSetter = { workspaceId: null, tabId: null, admin: true };

export const changeWatchedRepos = async (change: IWatchChange, actor: string, now: number): Promise<{ watched: string[]; version: number; changed: boolean }> => {
  const reason = `Mission Control (${actor}): ${change.action} ${change.repo.trim()}`;
  const { state, change: recorded } = await mutateFleetConfig((s) => {
    const current = parseWatchedRepos(valueOf(s, GITHUB_WATCH_REPOS_KEY)?.value);
    const next = change.action === 'add' ? addWatchedRepo(current, change.repo) : removeWatchedRepo(current, change.repo);
    if (!next.ok) throw new FleetConfigError('config-invalid', next.reason);
    return setValue(s, { key: GITHUB_WATCH_REPOS_KEY, value: next.repos.join(','), expectedVersion: change.expectedVersion, reason }, HUMAN_SETTER, now);
  });
  if (recorded) {
    await appendCoordinationAudit({
      event: 'fleet-config-set', key: recorded.key, oldValue: recorded.oldValue, newValue: recorded.newValue, version: recorded.version, reason,
      by: { ...HUMAN_SETTER, human: actor },
    });
  }
  const stored = valueOf(state, GITHUB_WATCH_REPOS_KEY);
  return { watched: parseWatchedRepos(stored?.value), version: stored?.version ?? 0, changed: recorded !== null };
};
