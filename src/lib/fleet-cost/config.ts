import { GITHUB_WATCH_REPOS_KEY, parseWatchedRepos } from '@/lib/github-board/config';
import type { IFleetConfigState } from '@/types/fleet-config';

// The fleet & cost view's settings (MC-2), read from the fleet config (ADR-0019) at each read, so a price change needs
// no restart. Every key has a default; a malformed value falls back to the default and says so in `warnings`. The
// watched repositories are the GitHub board's one list (`github.watch.repos`, MC-1): the owner edits it in one place.

export const COST_KEYS = {
  awsProfile: 'cost.aws.profile',
  awsRegion: 'cost.aws.region',
  poolCap: 'cost.aws.pool-cap',
  instancePricePrefix: 'cost.aws.price.',
  ebsGbPerBox: 'cost.aws.ebs-gb-per-box',
  gp3UsdPerGbMonth: 'cost.aws.gp3-usd-per-gb-month',
  ghPricePrefix: 'cost.gh.price.',
  ghPoolLabels: 'cost.gh.pool-labels',
  ghPoolRepos: 'cost.gh.pool-repos',
} as const;

/**
 * Public on-demand Linux price of an m7i.8xlarge in Asia Pacific (Singapore), USD per hour: 2.016. Source: the AWS
 * public price map behind https://aws.amazon.com/ec2/pricing/on-demand/ (b0.p.awsstatic.com meteredUnitMaps
 * `ec2-ondemand-without-sec-sel/Asia Pacific (Singapore)/Linux`, publication date 2026-12-01T19:55:09Z), read
 * 2026-12-01. Override per type with `cost.aws.price.<instance type>`.
 */
export const DEFAULT_INSTANCE_USD_PER_HOUR: Readonly<Record<string, number>> = { 'm7i.8xlarge': 2.016 };

/**
 * gp3 storage in Asia Pacific (Singapore), USD per GB-month: 0.096. Source: the AWS public price map behind
 * https://aws.amazon.com/ebs/pricing/ (meteredUnitMaps `ec2/USD/current/ebs.json`, "Storage General Purpose gp3 GB Mo",
 * publication date 2026-12-01T19:55:09Z), read 2026-12-01. Baseline IOPS and throughput are free and not counted.
 */
export const DEFAULT_GP3_USD_PER_GB_MONTH = 0.096;
/** launch.sh: every pool box has one 200 GB gp3 volume. */
export const DEFAULT_EBS_GB_PER_BOX = 200;
/** The owner's cap, RC-038 (launch.sh `POOL_CAP`, default 10). */
export const DEFAULT_POOL_CAP = 10;
/** AWS prices a month as 730 hours. */
export const HOURS_PER_MONTH = 730;

/**
 * GitHub-hosted runner list prices, USD per minute. Source: https://docs.github.com/en/billing/reference/actions-runner-pricing,
 * read 2026-12-01: Linux 2-core x64 $0.006, Linux 8-core x64 $0.022, Windows 2-core $0.010, macOS 3- or 4-core $0.062.
 * `ubuntu-latest-8-core` is the organization's larger-runner label; it is priced as Linux 8-core x64 (an inference from
 * its name). The org's included minutes are not readable (the billing API answers 403 to the agent account), so the
 * estimate is the list price before them.
 */
export const DEFAULT_GH_USD_PER_MINUTE: Readonly<Record<string, number>> = {
  'ubuntu-latest': 0.006,
  'ubuntu-24.04': 0.006,
  'ubuntu-22.04': 0.006,
  'ubuntu-latest-8-core': 0.022,
  'windows-latest': 0.010,
  'windows-2025': 0.010,
  'windows-2022': 0.010,
  'macos-latest': 0.062,
  'macos-15': 0.062,
  'macos-14': 0.062,
  'macos-13': 0.062,
};

/**
 * The standard GitHub-hosted labels: free on a public repository. The same pricing page: "Larger runners are not free
 * for public repositories" (standard runners are), read 2026-12-01. A larger-runner label is never in this list.
 */
export const STANDARD_FREE_ON_PUBLIC: readonly string[] = [
  'ubuntu-latest', 'ubuntu-24.04', 'ubuntu-22.04', 'windows-latest', 'windows-2025', 'windows-2022',
  'macos-latest', 'macos-15', 'macos-14', 'macos-13',
];

/**
 * The repos whose jobs run on the pool: launch.sh registers each box's runners to NomuPay/treasury-management (tag
 * `repo`). The idle rule needs every one of them read; they are read even when they are not watched.
 */
export const DEFAULT_POOL_REPOS: readonly string[] = ['NomuPay/treasury-management'];

/** The scaler's own labels (runner-pool `scaler/index.py`: TESTS, SMALL, QUEUE). Their cost is the EC2 pool's. */
export const DEFAULT_POOL_LABELS: readonly string[] = ['v2-ci-ec2', 'v2-ci-ec2-small', 'v2-ci-ec2-queue'];

export interface IFleetCostConfig {
  awsProfile: string;
  awsRegion: string;
  poolCap: number;
  instanceUsdPerHour: Record<string, number>;
  ebsGbPerBox: number;
  gp3UsdPerGbMonth: number;
  ghRepos: string[];
  ghUsdPerMinute: Record<string, number>;
  poolLabels: string[];
  poolRepos: string[];
  warnings: string[];
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const raw = (state: IFleetConfigState, key: string): string | null =>
  (Object.hasOwn(state.values, key) ? state.values[key].value.trim() : null);

const list = (value: string): string[] => [...new Set(value.split(',').map((part) => part.trim()).filter(Boolean))];

const positive = (value: string | null): number | null => {
  if (value === null || !/^\d+(\.\d+)?$/.test(value)) return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const prices = (state: IFleetConfigState, prefix: string, defaults: Readonly<Record<string, number>>, warnings: string[]) => {
  const out: Record<string, number> = { ...defaults };
  for (const key of Object.keys(state.values)) {
    if (!key.startsWith(prefix)) continue;
    const name = key.slice(prefix.length);
    const price = positive(raw(state, key));
    if (price === null) warnings.push(`${key}: not a positive number, ignored`);
    else out[name] = price;
  }
  return out;
};

/** The settings as the config holds them, each falling back to its default. Pure. */
export const parseFleetCostConfig = (state: IFleetConfigState): IFleetCostConfig => {
  const warnings: string[] = [];
  const name = (key: string, fallback: string): string => {
    const value = raw(state, key);
    if (value === null) return fallback;
    if (NAME.test(value)) return value;
    warnings.push(`${key}: ${JSON.stringify(value)} is not a name, the default ${fallback} is used`);
    return fallback;
  };
  const number = (key: string, fallback: number, whole = false): number => {
    const value = raw(state, key);
    if (value === null) return fallback;
    const n = positive(value);
    if (n !== null && (!whole || Number.isInteger(n))) return n;
    warnings.push(`${key}: ${JSON.stringify(value)} is not a ${whole ? 'whole ' : ''}positive number, the default ${fallback} is used`);
    return fallback;
  };
  const labels = raw(state, COST_KEYS.ghPoolLabels);
  const poolRepos = raw(state, COST_KEYS.ghPoolRepos);
  return {
    awsProfile: name(COST_KEYS.awsProfile, 'mdone-aws-nomupay-dev'),
    awsRegion: name(COST_KEYS.awsRegion, 'ap-southeast-1'),
    poolCap: number(COST_KEYS.poolCap, DEFAULT_POOL_CAP, true),
    instanceUsdPerHour: prices(state, COST_KEYS.instancePricePrefix, DEFAULT_INSTANCE_USD_PER_HOUR, warnings),
    ebsGbPerBox: number(COST_KEYS.ebsGbPerBox, DEFAULT_EBS_GB_PER_BOX),
    gp3UsdPerGbMonth: number(COST_KEYS.gp3UsdPerGbMonth, DEFAULT_GP3_USD_PER_GB_MONTH),
    ghRepos: parseWatchedRepos(raw(state, GITHUB_WATCH_REPOS_KEY)),
    ghUsdPerMinute: prices(state, COST_KEYS.ghPricePrefix, DEFAULT_GH_USD_PER_MINUTE, warnings),
    poolLabels: labels === null ? [...DEFAULT_POOL_LABELS] : list(labels),
    poolRepos: poolRepos === null ? [...DEFAULT_POOL_REPOS] : parseWatchedRepos(poolRepos),
    warnings,
  };
};
