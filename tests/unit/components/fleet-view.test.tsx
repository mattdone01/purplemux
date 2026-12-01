import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FleetViewContent } from '@/components/features/mission-control/fleet-view';
import {
  alertLabel, boxStateLabel, effortLabel, moneyText, providerLabel, roleLabel, tierLabel,
} from '@/components/features/mission-control/fleet-model';
import { boardViewOf } from '@/components/features/mission-control/board-model';
import type { IFleetCostView, IRunnerPoolView } from '@/types/fleet-cost';

const NOW = Date.parse('2026-12-01T23:00:00Z');
const HOUR = 3_600_000;

const pool: IRunnerPoolView & { state: 'read'; readAt: number } = {
  state: 'read',
  readAt: NOW - 60_000,
  boxes: [
    { id: 'i-0cefda2fc592ef174', name: 'v2-ci-ec2-v38-01', type: 'm7i.8xlarge', state: 'running', tier: 'elastic', role: 'dense', launchedAt: NOW - 2 * HOUR, stoppedAt: null, drain: false },
    { id: 'i-0aaa', name: null, type: 'm7i.8xlarge', state: 'stopped', tier: 'floor', role: 'queue', launchedAt: NOW - 30 * HOUR, stoppedAt: NOW - 20 * HOUR, drain: true },
  ],
  totals: {
    running: 1, inService: 2, cap: 10, overCap: false, boxHoursToday: 2, boxHours7d: 12,
    usdPerHourNow: { usd: 2.07, why: null }, usdToday: { usd: 4.3, why: null },
    projectedUsdPerDay: { usd: 49.73, why: null }, projectedUsdPerMonth: { usd: 1512.66, why: null },
  },
  basis: { instanceUsdPerHour: { 'm7i.8xlarge': 2.016 }, ebsGbPerBox: 200, gp3UsdPerGbMonth: 0.096, hoursPerMonth: 730 },
  billed: { state: 'refused', reason: 'ce:GetCostAndUsage denied for agent-run-dev', readAt: NOW },
};

const view = (overrides: Partial<IFleetCostView> = {}): IFleetCostView => ({
  generatedAt: NOW,
  headline: {
    boxesUp: 1, usdPerHour: { usd: 2.07, why: null }, usdToday: { usd: 4.3, why: null }, agentTabs: 5, machines: 2, alerts: [],
  },
  pool,
  github: {
    state: 'read', readAt: NOW - 60_000,
    repos: [
      { repo: 'NomuPay/treasury-management', state: 'read', reason: null, readAt: NOW, runs7d: 2500, runsWithJobs7d: 900, listedSince: NOW - 3 * 24 * HOUR, listComplete: false },
      { repo: 'mattdone01/purplemux-mobile', state: 'refused', reason: 'not readable by the agent account (HTTP 404)', readAt: NOW, runs7d: 0, runsWithJobs7d: 0, listedSince: null, listComplete: false },
    ],
    labels: [
      { label: 'ubuntu-latest-8-core', selfHosted: false, inProgress: 2, queued: 1, minutes24h: 300, minutes7d: 2000, usd24h: { usd: 6.6, why: null }, usd7d: { usd: 44, why: null } },
      { label: 'v2-ci-ec2', selfHosted: true, inProgress: 3, queued: 0, minutes24h: 900, minutes7d: 6000, usd24h: { usd: null, why: 'self-hosted' }, usd7d: { usd: null, why: 'self-hosted' } },
    ],
    poolJobsActive: 3,
    totals: { usd24h: { usd: 6.6, why: null }, usd7d: { usd: 44, why: null } },
    basis: { usdPerMinute: { 'ubuntu-latest-8-core': 0.022 }, poolLabels: ['v2-ci-ec2'] },
  },
  agents: {
    state: 'read', readAt: NOW,
    hosts: [
      {
        host: 'mdserver1', local: true, tabs: 4, busy: 3, idle: 1, unknown: 0,
        groups: [{ providerId: 'claude', model: 'claude-opus-5-5', effort: 'high', busy: 3, idle: 1, unknown: 0 }],
        metrics: { state: 'measured', threads: 32, load1: 5.25, memTotalBytes: 64 * 1024 ** 3, memAvailableBytes: 24 * 1024 ** 3, readAt: NOW },
      },
      {
        host: 'ai-server', local: false, tabs: 1, busy: 0, idle: 0, unknown: 1,
        groups: [{ providerId: 'codex', model: null, effort: null, busy: 0, idle: 0, unknown: 1 }],
        metrics: { state: 'not-measured', reason: 'read failed (ssh timeout)' },
      },
    ],
  },
  ai: { state: 'read', readAt: NOW, todayUsd: 12.5, weekUsd: 80.25, todayTokens: 2_000_000, weekTokens: 12_400_000, index: 'ready', error: null },
  idleSince: null,
  ...overrides,
});

const render = (props: Partial<Parameters<typeof FleetViewContent>[0]> = {}) =>
  renderToStaticMarkup(<FleetViewContent view={view()} loading={false} error={null} now={NOW} onRetry={() => {}} {...props} />);

describe('fleet view: states', () => {
  it('shows a skeleton while the first answer loads', () => {
    expect(render({ view: undefined, loading: true })).toContain('data-fleet-state="loading"');
  });

  it('shows the failure and a Retry when the first answer fails', () => {
    const html = render({ view: undefined, error: 'Mission Control is not reachable' });
    expect(html).toContain('data-fleet-state="failed"');
    expect(html).toContain('The fleet view did not load: Mission Control is not reachable.');
    expect(html).toContain('Retry');
  });

  it('keeps the last answer and says a live refresh failed', () => {
    const html = render({ error: 'timeout' });
    expect(html).toContain('data-fleet-state="data"');
    expect(html).toContain('Live refresh failed: timeout. Showing the last answer.');
  });

  it('shows a section not read yet as such, never as zeros', () => {
    const html = render({ view: view({ pool: { state: 'pending' }, github: { state: 'pending' } }) });
    expect(html).toContain('Not read yet: the server reads this every 2 min.');
    expect(html).toContain('not read yet</span>');
    expect(html).not.toContain('0 running now');
  });

  it('shows a refused pool read as a refusal with its reason and no Retry', () => {
    const html = render({ view: view({ pool: { state: 'refused', reason: 'ec2:DescribeInstances denied for agent-read-dev', readAt: NOW } }) });
    expect(html).toContain('data-not-read="refused"');
    expect(html).toContain('Not readable: ec2:DescribeInstances denied for agent-read-dev');
  });

  it('shows a failed GitHub read with its reason and a Retry', () => {
    const html = render({ view: view({ github: { state: 'failed', reason: 'gh did not answer in time', readAt: NOW } }) });
    expect(html).toContain('data-not-read="failed"');
    expect(html).toContain('Read failed: gh did not answer in time');
    expect(html).toContain('Retry');
  });
});

describe('fleet view: data', () => {
  it('heads the page with boxes, $/h, $ today and tabs on machines', () => {
    const html = render();
    expect(html).toContain('1 runner box up · ~$2.07/h · ~$4.30 today · 5 agent tabs on 2 machines');
    expect(html).toContain('data-fleet-headline="ok"');
  });

  it('turns the headline red with each alert and its reason', () => {
    const html = render({ view: view({ headline: { ...view().headline, alerts: [
      { alert: 'over-cap', reason: '11 boxes in service, over the cap of 10' },
      { alert: 'idle-spend', reason: '3 boxes up with no pool job queued or running for at least 31 min' },
    ] } }) });
    expect(html).toContain('data-fleet-headline="red"');
    expect(html).toContain('Over the cap: 11 boxes in service, over the cap of 10');
    expect(html).toContain('Idle spend: 3 boxes up with no pool job queued or running for at least 31 min');
  });

  it('says why a headline figure is missing', () => {
    const html = render({ view: view({ headline: { boxesUp: null, usdPerHour: { usd: null, why: 'x' }, usdToday: { usd: null, why: 'x' }, agentTabs: null, machines: null, alerts: [] } }) });
    expect(html).toContain('runner boxes: not available · $/h not available · today not available · agent tabs: not available');
  });

  it('shows each box with its labels, AEDT launch time and hours up, and the estimates and their basis', () => {
    const html = render();
    expect(html).toContain('1 running now · 2 in service against the cap of 10');
    expect(html).toContain('i-0cefda2fc592ef174');
    expect(html).toContain('Running');
    expect(html).toContain('Stopped (draining)');
    expect(html).toContain('Floor (kept)');
    expect(html).toContain('Merge queue');
    expect(html).toContain('Wed 2 Dec 08:00 AEDT');
    expect(html).toContain('2.0 h');
    expect(html).toContain('~$49.73/day');
    expect(html).toContain('~$1,513/month');
    expect(html).toContain('Actual billed cost: not readable — ce:GetCostAndUsage denied for agent-run-dev.');
    expect(html).toContain('m7i.8xlarge $2.016/h');
  });

  it('shows a refused repo as a refusal row kept out of the totals, and the coverage of a repo still listing', () => {
    const html = render();
    expect(html).toContain('data-repo-state="refused"');
    expect(html).toContain('not readable — not readable by the agent account (HTTP 404); not in the totals');
    expect(html).toContain('2500 runs listed in 7 days so far (still listing back), jobs read for 900');
    expect(html).toContain('~$6.60 in 24 h · ~$44.00 in 7 days');
    expect(html).toContain('in the pool');
  });

  it('shows agent tabs per machine, and "not measured" for a host with no metrics', () => {
    const html = render();
    expect(html).toContain('mdserver1 (this server)');
    expect(html).toContain('4 agent tabs · 3 busy · 1 idle');
    expect(html).toContain('load 5.3 on 32 threads · 40 GB of 64 GB memory used');
    expect(html).toContain('Claude · claude-opus-5-5 · high effort: 4 (3 busy)');
    expect(html).toContain('CPU and memory: not measured — read failed (ssh timeout)');
    expect(html).toContain('Codex · model not pinned · effort not pinned: 1 (0 busy)');
  });

  it('shows the AI spend for today and 7 days, and says when the index is partial', () => {
    expect(render()).toContain('Today (UTC day): ~$12.50');
    expect(render()).toContain('Last 7 days: ~$80.25');
    const partial = render({ view: view({ ai: { state: 'read', readAt: NOW, todayUsd: null, weekUsd: null, todayTokens: 0, weekTokens: 0, index: 'indexing', error: null } }) });
    expect(partial).toContain('not priced');
    expect(partial).toContain('still indexing: the figures are partial');
  });

  it('shows the idle clock on the pool', () => {
    expect(render({ view: view({ idleSince: NOW - 45 * 60_000 }) })).toContain('No pool job queued or running for at least 45m.');
  });
});

describe('fleet labels', () => {
  it('maps every served token to a word, with a neutral fallback', () => {
    expect(boxStateLabel('shutting-down')).toBe('Terminating');
    expect(boxStateLabel('constructor')).toBe('State not in the label map');
    expect(tierLabel(null)).toBe('No tier tag');
    expect(tierLabel('toString')).toBe('Tier not in the label map');
    expect(roleLabel('dense')).toBe('Tests and small jobs');
    expect(providerLabel('grok')).toBe('Grok');
    expect(providerLabel('other')).toBe('Other agent');
    expect(effortLabel('xhigh')).toBe('xhigh effort');
    expect(alertLabel('nope')).toBe('Alert');
    expect(moneyText({ usd: null, why: 'no price' })).toBe('not available: no price');
  });

  it('opens the fleet view from ?view=fleet', () => {
    expect(boardViewOf({ view: 'fleet' })).toBe('fleet');
  });
});
