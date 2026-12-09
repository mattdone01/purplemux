import type { IMoney, TFleetAlert, TGhSkip } from '@/types/fleet-cost';

// The fleet & cost view's words (MC-2). Pure: every served token reaches the face through a map here, and a token
// not in a map reads as a neutral word.

export const FLEET_URL = '/api/mission-control/fleet';
export const FLEET_REFRESH_MS = 60_000;

const own = (map: Readonly<Record<string, string>>, key: string | null): string | null =>
  (key !== null && Object.hasOwn(map, key) ? map[key] : null);

const BOX_STATES: Readonly<Record<string, string>> = {
  pending: 'Starting', running: 'Running', stopping: 'Stopping', stopped: 'Stopped', 'shutting-down': 'Terminating', terminated: 'Terminated',
};
export const boxStateLabel = (state: string): string => own(BOX_STATES, state) ?? 'State not in the label map';

const TIERS: Readonly<Record<string, string>> = { floor: 'Floor (kept)', elastic: 'Elastic', retired: 'Retired', day: 'Day' };
export const tierLabel = (tier: string | null): string => (tier === null ? 'No tier tag' : own(TIERS, tier) ?? 'Tier not in the label map');

const ROLES: Readonly<Record<string, string>> = { dense: 'Tests and small jobs', queue: 'Merge queue', mixed: 'Mixed' };
export const roleLabel = (role: string | null): string => (role === null ? 'No role tag' : own(ROLES, role) ?? 'Role not in the label map');

const PROVIDERS: Readonly<Record<string, string>> = { claude: 'Claude', codex: 'Codex', grok: 'Grok', agy: 'Antigravity' };
export const providerLabel = (providerId: string | null): string =>
  (providerId === null ? 'Agent not known' : own(PROVIDERS, providerId) ?? 'Other agent');

const EFFORTS: Readonly<Record<string, string>> = {
  low: 'low effort', medium: 'medium effort', high: 'high effort', xhigh: 'xhigh effort', max: 'max effort',
};
export const effortLabel = (effort: string | null): string => (effort === null ? 'effort not pinned' : own(EFFORTS, effort) ?? 'effort not in the label map');

/** A model id is a name the owner reads as is (`claude-opus-5-5`); none pinned says so. */
export const modelLabel = (model: string | null): string => model ?? 'model not pinned';

const ALERTS: Readonly<Record<TFleetAlert, string>> = { 'over-cap': 'Over the cap', 'idle-spend': 'Idle spend' };
export const alertLabel = (alert: string): string => own(ALERTS, alert) ?? 'Alert';

const GH_SKIPS: Readonly<Record<TGhSkip, string>> = {
  floor: "the shared GitHub budget is low (under the reader's floor)",
  cap: 'the reader used its own hourly cap of GitHub calls',
  share: 'the repos other than the pool repo used their share of the hourly cap of GitHub calls (the rest is kept for the pool repo)',
  'no-rate': 'the reader could not read the shared GitHub budget',
  'back-off': 'GitHub answered "rate limited", so the reader backs off',
  unsaved: 'the reader could not save its count of GitHub calls',
  'no-count': 'the reader has no saved count of its GitHub calls (a first start, or a lost or damaged file), so it counts this hour as spent',
};
/** Why the GitHub reader made no call, in words (FC1). */
export const ghSkipLabel = (skip: string): string => own(GH_SKIPS, skip) ?? 'a reason not in the label map';

export const usd = (n: number): string => {
  if (n >= 100) return `$${Math.round(n).toLocaleString('en-AU')}`;
  return `$${n.toFixed(2)}`;
};

/** An estimate as the face shows it: `~$20.22`, or "not available" plus the reason. */
export const moneyText = (money: IMoney): string => (money.usd === null ? `not available: ${money.why ?? 'no reason given'}` : `~${usd(money.usd)}`);

export const hoursText = (hours: number): string => (hours < 10 ? hours.toFixed(1) : String(Math.round(hours)));

export const bytesText = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(0)} GB`;
