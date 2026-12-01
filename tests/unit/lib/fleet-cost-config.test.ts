import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GH_USD_PER_MINUTE, DEFAULT_INSTANCE_USD_PER_HOUR, DEFAULT_POOL_LABELS, parseFleetCostConfig,
} from '@/lib/fleet-cost/config';
import { DEFAULT_WATCHED_REPOS } from '@/lib/github-board/config';
import type { IFleetConfigState } from '@/types/fleet-config';

const configWith = (values: Record<string, string>): IFleetConfigState => ({
  values: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, version: 1, setAt: 0, setBy: { workspaceId: null, tabId: null, admin: true } }])),
  versions: {},
  history: [],
});

describe('fleet cost config', () => {
  it('defaults to the Dev profile and region, the cap of 10 and the public list prices', () => {
    const config = parseFleetCostConfig(configWith({}));
    expect(config).toMatchObject({
      awsProfile: 'mdone-aws-nomupay-dev', awsRegion: 'ap-southeast-1', poolCap: 10, ebsGbPerBox: 200, gp3UsdPerGbMonth: 0.096, warnings: [],
    });
    expect(config.instanceUsdPerHour).toEqual(DEFAULT_INSTANCE_USD_PER_HOUR);
    expect(config.instanceUsdPerHour['m7i.8xlarge']).toBe(2.016);
    expect(config.ghUsdPerMinute).toEqual(DEFAULT_GH_USD_PER_MINUTE);
    expect(config.ghRepos).toEqual(DEFAULT_WATCHED_REPOS);
    expect(config.poolLabels).toEqual(DEFAULT_POOL_LABELS);
  });

  it('reads every key the config sets', () => {
    const config = parseFleetCostConfig(configWith({
      'cost.aws.profile': 'other-profile', 'cost.aws.region': 'us-east-1', 'cost.aws.pool-cap': '12',
      'cost.aws.price.c7i.large': '0.1', 'cost.gh.price.ubuntu-latest': '0.008', 'github.watch.repos': 'a/b, c/d,a/b',
      'cost.gh.pool-labels': 'x,y', 'cost.aws.ebs-gb-per-box': '100', 'cost.aws.gp3-usd-per-gb-month': '0.08',
    }));
    expect(config).toMatchObject({
      awsProfile: 'other-profile', awsRegion: 'us-east-1', poolCap: 12, ghRepos: ['a/b', 'c/d'], poolLabels: ['x', 'y'],
      ebsGbPerBox: 100, gp3UsdPerGbMonth: 0.08, warnings: [],
    });
    expect(config.instanceUsdPerHour).toMatchObject({ 'm7i.8xlarge': 2.016, 'c7i.large': 0.1 });
    expect(config.ghUsdPerMinute['ubuntu-latest']).toBe(0.008);
  });

  it('falls back to the default for a malformed value and says which', () => {
    const config = parseFleetCostConfig(configWith({
      'cost.aws.profile': '--debug x', 'cost.aws.pool-cap': '10.5', 'cost.aws.price.m7i.8xlarge': 'free', 'github.watch.repos': 'ok/repo,not a repo',
    }));
    expect(config.awsProfile).toBe('mdone-aws-nomupay-dev');
    expect(config.poolCap).toBe(10);
    expect(config.instanceUsdPerHour['m7i.8xlarge']).toBe(2.016);
    expect(config.ghRepos).toEqual(['ok/repo']);
    // The watched list is MC-1's: its parser drops a malformed name; the warning is the board's, not this view's.
    expect(config.warnings).toHaveLength(3);
    for (const key of ['cost.aws.profile', 'cost.aws.pool-cap', 'cost.aws.price.m7i.8xlarge']) {
      expect(config.warnings.some((warning) => warning.startsWith(key))).toBe(true);
    }
  });

  it('does not read a key from the object prototype', () => {
    expect(parseFleetCostConfig(configWith({})).instanceUsdPerHour).not.toHaveProperty('constructor', expect.any(Number));
  });
});
