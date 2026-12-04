import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { FleetViewContent, retryFleet, shownFleetError } from '@/components/features/mission-control/fleet-view';
import {
  alertLabel, boxStateLabel, effortLabel, ghSkipLabel, moneyText, providerLabel, roleLabel, tierLabel,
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
      { repo: 'NomuPay/treasury-management', state: 'read', reason: null, readAt: NOW, skip: null, skipUntil: null, runs7d: 2500, runsWithJobs7d: 2500, activeRunsUnread: 0, coverSince: NOW - 8 * 24 * HOUR, publicRepo: false },
      { repo: 'mattdone01/purplemux', state: 'read', reason: null, readAt: NOW, skip: null, skipUntil: null, runs7d: 12, runsWithJobs7d: 12, activeRunsUnread: 0, coverSince: NOW - 8 * 24 * HOUR, publicRepo: true },
      { repo: 'mattdone01/purplemux-mobile', state: 'refused', reason: 'not readable by the agent account (HTTP 404)', readAt: NOW, skip: null, skipUntil: null, runs7d: 0, runsWithJobs7d: 0, activeRunsUnread: 0, coverSince: null, publicRepo: false },
    ],
    labels: [
      { label: 'ubuntu-latest-8-core', selfHosted: false, inProgress: 2, queued: 1, minutes24h: 300, minutes7d: 2000, freeMinutes7d: 0, usd24h: { usd: 6.6, why: null }, usd7d: { usd: 44, why: null } },
      { label: 'ubuntu-latest', selfHosted: false, inProgress: 0, queued: 0, minutes24h: 10, minutes7d: 40, freeMinutes7d: 40, usd24h: { usd: 0, why: null }, usd7d: { usd: 0, why: null } },
      { label: 'v2-ci-ec2', selfHosted: true, inProgress: 3, queued: 0, minutes24h: 900, minutes7d: 6000, freeMinutes7d: 0, usd24h: { usd: null, why: 'self-hosted' }, usd7d: { usd: null, why: 'self-hosted' } },
    ],
    poolJobsActive: 3,
    poolJobsWhy: null,
    poolJobsNotRead: [],
    coverage: {
      since24h: null, since7d: null, unreadRuns: 0,
      excluded: [{ repo: 'mattdone01/purplemux-mobile', state: 'refused', reason: 'not readable by the agent account (HTTP 404)' }],
      listedThrough: null, paused: null,
    },
    totals: { usd24h: { usd: 6.6, why: null }, usd7d: { usd: 44, why: null } },
    basis: { usdPerMinute: { 'ubuntu-latest-8-core': 0.022 }, poolLabels: ['v2-ci-ec2'], freeOnPublic: ['ubuntu-latest'] },
  },
  agents: {
    state: 'read', readAt: NOW,
    hosts: [
      {
        host: 'mdserver1', local: true, tabs: 4, busy: 3, idle: 1, notRunning: 2,
        groups: [{ providerId: 'claude', model: 'claude-opus-5-5', effort: 'high', busy: 3, idle: 1 }],
        metrics: { state: 'measured', threads: 32, load1: 5.25, memTotalBytes: 64 * 1024 ** 3, memAvailableBytes: 24 * 1024 ** 3, readAt: NOW },
      },
      {
        host: 'ai-server', local: false, tabs: 1, busy: 0, idle: 1, notRunning: 0,
        groups: [{ providerId: 'codex', model: null, effort: null, busy: 0, idle: 1 }],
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

  it('r2 N4: a failed Retry shows its error until SWR brings fresh data, then the error clears', async () => {
    const old = view();
    const put = vi.fn(async () => {});
    const failure = await retryFleet(async () => { throw new Error('HTTP 502'); }, put, old);
    expect(put).not.toHaveBeenCalled();
    expect(failure).toEqual({ message: 'Retry failed: HTTP 502', over: old });
    // Over the same answer, the Retry's error shows.
    expect(render({ view: old, error: shownFleetError(failure, old, undefined) })).toContain('Live refresh failed: Retry failed: HTTP 502.');
    // SWR's own refresh succeeds: fresh data, and the stale Retry error is gone.
    const fresh = view({ generatedAt: NOW + 60_000 });
    expect(shownFleetError(failure, fresh, undefined)).toBeNull();
    expect(render({ view: fresh, error: shownFleetError(failure, fresh, undefined) })).not.toContain('Live refresh failed');
    // A later SWR failure still shows its own error.
    expect(shownFleetError(failure, fresh, new Error('timeout'))).toBe('timeout');
  });

  it('r2 N4: a Retry that reads puts the answer in the cache and leaves no error', async () => {
    const fresh = view({ generatedAt: NOW + 60_000 });
    const put = vi.fn(async () => {});
    expect(await retryFleet(async () => fresh, put, view())).toBeNull();
    expect(put).toHaveBeenCalledWith(fresh);
    expect(shownFleetError(null, fresh, undefined)).toBeNull();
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

  it('FC1 first deploy: a paused GitHub section says why there are no fresh figures and when the next call runs; no Retry, no zeros', () => {
    const html = render({ view: view({ github: { state: 'paused', reason: 'no-count', until: NOW + HOUR, readAt: NOW } }) });
    const plain = /data-fleet-section="github".*?<\/section>/.exec(html.replace(/<!-- -->/g, ''))![0];
    expect(html).toContain('data-gh-paused="no-count"');
    expect(plain).toContain('No fresh GitHub figures yet: the reader has no saved count of its GitHub calls (a first start, or a lost or damaged file), so it counts this hour as spent. The next call is at Wed 2 Dec 11:00 AEDT or later.');
    expect(plain).not.toContain('Read failed');
    expect(plain).not.toContain('Retry');
    expect(plain).not.toContain('Hosted runners:');
    expect(plain).not.toContain('$0');
  });

  it('FC1: a paused section names each reason word in words, and a failed save names no time', () => {
    const paused = (reason: string) => render({ view: view({ github: { state: 'paused', reason: reason as 'cap', until: NOW + HOUR, readAt: NOW } }) })
      .replace(/<!-- -->/g, '').replace(/&quot;/g, '"');
    expect(paused('unsaved')).toContain('No fresh GitHub figures yet: the reader could not save its count of GitHub calls. The next call runs when a save of the count works.');
    expect(paused('back-off')).toContain('GitHub answered "rate limited", so the reader backs off. The next call is at Wed 2 Dec 11:00 AEDT or later.');
    expect(paused('constructor')).toContain('No fresh GitHub figures yet: a reason not in the label map.');
    const cut = render({ view: view({ github: { ...view().github, coverage: { ...(view().github as { coverage: object }).coverage, paused: { reason: 'unsaved', until: NOW } } } as IFleetCostView['github'] }) }).replace(/<!-- -->/g, '');
    expect(cut).toContain('GitHub reads stopped early: the reader could not save its count of GitHub calls. The next call runs when a save of the count works.');
  });

  it('shows a failed GitHub read with its reason and a Retry', () => {
    const html = render({ view: view({ github: { state: 'failed', reason: 'gh did not answer in time', readAt: NOW, repos: [] } }) });
    expect(html).toContain('data-not-read="failed"');
    expect(html).toContain('Read failed: gh did not answer in time');
    expect(html).toContain('Retry');
  });

  it('FC1 review r1, 5: a failed section with repo rows names each repo and why in words and AEDT, never a UTC time', () => {
    const base = view().github;
    if (base.state !== 'read') throw new Error('fixture');
    const [tm, pm] = base.repos;
    const repos = [
      { ...tm, state: 'refused' as const, reason: 'not readable by the agent account (HTTP 404)', readAt: NOW },
      { ...pm, state: 'failed' as const, reason: 'rate limited: no GitHub call until 2026-12-02T00:00:00Z', readAt: null, skip: 'back-off' as const, skipUntil: NOW + HOUR },
    ];
    const served = 'NomuPay/treasury-management: not readable by the agent account (HTTP 404); mattdone01/purplemux: rate limited: no GitHub call until 2026-12-02T00:00:00Z';
    const html = render({ view: view({ github: { state: 'failed', reason: served, readAt: NOW, repos } }) }).replace(/<!-- -->/g, '').replace(/&quot;/g, '"');
    expect(html).toContain(
      'Read failed: NomuPay/treasury-management: not readable by the agent account (HTTP 404); mattdone01/purplemux: GitHub answered "rate limited", so the reader backs off; the next call is at Wed 2 Dec 11:00 AEDT or later',
    );
    expect(html).not.toMatch(/\d{4}-\d\d-\d\dT/);
    expect(html).toContain('Retry');
  });

  it('FC1 review r1, 4: a paused section\'s header says "checked", not "read": no call was made', () => {
    const header = (github: IFleetCostView['github']) => /data-fleet-section="github".*?data-read-at[^>]*>(.*?)<\/span>/
      .exec(render({ view: view({ github }) }).replace(/<!-- -->/g, ''))![1];
    expect(header({ state: 'paused', reason: 'cap', until: NOW + HOUR, readAt: NOW - 60_000 })).toBe('checked Wed 2 Dec 09:59 AEDT (1m ago)');
    expect(header(view().github)).toBe('read Wed 2 Dec 09:59 AEDT (1m ago)');
  });
});

describe('fleet view: data', () => {
  it('heads the page with boxes, $/h, $ today and tabs on machines', () => {
    const html = render();
    expect(html).toContain('1 runner box up · ~$2.07/h · ~$4.30 today · 5 live agent tabs on 2 machines');
    expect(html).toContain('data-fleet-headline="ok"');
    expect(html).not.toContain('data-headline-why');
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

  it('r1 nit: says why a headline figure is missing, once', () => {
    const why = 'ec2:DescribeInstances denied for agent-read-dev';
    const html = render({ view: view({ headline: { boxesUp: null, usdPerHour: { usd: null, why }, usdToday: { usd: null, why }, agentTabs: null, machines: null, alerts: [] } }) });
    expect(html).toContain('runner boxes: not available · $/h not available · today not available · agent tabs: not available');
    expect(html.split(`Not available: ${why}`)).toHaveLength(2);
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

  it('shows a refused repo as a refusal row, and the totals say they are partial and name it', () => {
    const html = render();
    expect(html).toContain('data-repo-state="refused"');
    expect(html).toContain('not readable — not readable by the agent account (HTTP 404); not in the totals');
    expect(html).toContain('Partial: excludes mattdone01/purplemux-mobile (not readable).');
    expect(html).toContain('2500 runs tracked since Tue 24 Nov 10:00 AEDT, jobs read for 2500');
    expect(html).toContain('Hosted runners: ~$6.60 in 24 h · ~$44.00 in 7 days');
    expect(html).toContain('Pool jobs queued or running now: 3.');
    expect(html).toContain('in the pool');
  });

  it('r1 F6: shows a public repo\'s free minutes', () => {
    const html = render();
    expect(html).toContain('40 min free (public repo)');
    expect(html).toContain('12 runs tracked since Tue 24 Nov 10:00 AEDT, jobs read for 12 · public');
  });

  it('r1 F2: says "since" when a window is not covered yet, and "at least" while runs are unread', () => {
    const base = view().github;
    if (base.state !== 'read') throw new Error('fixture');
    const since = NOW - 3 * HOUR;
    const html = render({ view: view({ github: { ...base, coverage: { ...base.coverage, since7d: since, unreadRuns: 7 } } }) });
    expect(html).toContain('at least ~$6.60 in 24 h');
    expect(html).toContain('at least ~$44.00 since Wed 2 Dec 07:00 AEDT (the in 7 days window is not covered yet)');
    expect(html).toContain('Jobs of 7 runs not read yet: the minutes and $ are a lower bound.');
  });

  it('FC1: a cycle the budget cut: the paused line, "at least" from a repo not listed, and the row says since when and why', () => {
    const base = view().github;
    if (base.state !== 'read') throw new Error('fixture');
    const listed = NOW - 20 * 60_000;
    const repos = base.repos.map((repo) => (repo.repo === 'NomuPay/treasury-management' ? { ...repo, skip: 'cap' as const, readAt: listed } : repo));
    const html = render({ view: view({ github: { ...base, repos, coverage: { ...base.coverage, listedThrough: listed, paused: { reason: 'cap', until: NOW + 40 * 60_000 } } } }) });
    expect(html).toContain('Hosted runners: at least ~$6.60 in 24 h · at least ~$44.00 in 7 days');
    expect(html).toContain('GitHub reads stopped early: the reader used its own hourly cap of GitHub calls. The next call is at Wed 2 Dec 10:40 AEDT or later.');
    expect(html).toContain(
      'Runs created after Wed 2 Dec 09:40 AEDT are not listed yet in every repo: the minutes and $ are a lower bound, and those repos show their running and queued jobs as they were then.',
    );
    expect(html).toContain('2500 runs tracked since Tue 24 Nov 10:00 AEDT, jobs read for 2500 · not listed since Wed 2 Dec 09:40 AEDT: the reader used its own hourly cap of GitHub calls');
    expect(html).not.toContain('data-hosted-unread');
  });

  it('FC1: a pause with every repo listed in this cycle says only that reads stopped; no pause and no gap say nothing', () => {
    const base = view().github;
    if (base.state !== 'read') throw new Error('fixture');
    const html = render({ view: view({ github: { ...base, coverage: { ...base.coverage, paused: { reason: 'floor', until: NOW + 15 * 60_000 } } } }) });
    expect(html).toContain("GitHub reads stopped early: the shared GitHub budget is low (under the reader&#x27;s floor). The next call is at Wed 2 Dec 10:15 AEDT or later.");
    expect(html).not.toContain('data-hosted-listed-through');
    expect(html).toContain('Hosted runners: ~$6.60 in 24 h · ~$44.00 in 7 days');
    const plain = render();
    expect(plain).not.toContain('data-hosted-paused');
    expect(plain).not.toContain('data-hosted-listed-through');
  });

  it('FC1: a repo the budget skipped before its first listing reads "not read" with the reason in words, never the token', () => {
    const base = view().github;
    if (base.state !== 'read') throw new Error('fixture');
    const reason = 'rate limited: no GitHub call until 2026-12-02T00:00:00Z';
    const repos = base.repos.map((repo) => (repo.repo === 'mattdone01/purplemux' ? { ...repo, state: 'failed' as const, reason, readAt: null, skip: 'back-off' as const } : repo));
    const excluded = [...base.coverage.excluded, { repo: 'mattdone01/purplemux', state: 'failed' as const, reason }];
    const html = render({ view: view({ github: { ...base, repos, coverage: { ...base.coverage, excluded, paused: { reason: 'back-off', until: NOW + HOUR } } } }) });
    expect(html).toContain('not read — GitHub answered &quot;rate limited&quot;, so the reader backs off; not in the totals');
    expect(html).toContain('Partial: excludes mattdone01/purplemux-mobile (not readable), mattdone01/purplemux (not read).');
    expect(html).not.toContain('back-off');
    const failed = base.repos.map((repo) => (repo.repo === 'mattdone01/purplemux' ? { ...repo, state: 'failed' as const, reason: 'gh did not answer in time' } : repo));
    const plain = render({ view: view({ github: { ...base, repos: failed, coverage: { ...base.coverage, excluded: [{ repo: 'mattdone01/purplemux', state: 'failed', reason: 'gh did not answer in time' }] } } }) });
    expect(plain).toContain('read failed — gh did not answer in time; not in the totals');
    expect(plain).toContain('Partial: excludes mattdone01/purplemux (read failed).');
  });

  it('r1 F3: says the pool jobs are not known, and why', () => {
    const base = view().github;
    if (base.state !== 'read') throw new Error('fixture');
    const html = render({ view: view({ github: { ...base, poolJobsActive: null, poolJobsWhy: 'no pool repo is set (cost.gh.pool-repos)' } }) });
    expect(html).toContain('Pool jobs queued or running: not known — no pool repo is set (cost.gh.pool-repos). The idle rule waits for them.');
  });

  it('FC1 review r1, 5: the pool jobs not known names each pool repo and why in words and AEDT, never a UTC time', () => {
    const base = view().github;
    if (base.state !== 'read') throw new Error('fixture');
    const [tm, pm, mobile] = base.repos;
    const notRead = [
      { ...tm, skip: 'back-off' as const, skipUntil: NOW + HOUR, reason: 'rate limited: no GitHub call until 2026-12-02T00:00:00Z' },
      { ...pm, activeRunsUnread: 2 },
      { ...mobile, activeRunsUnread: 1 },
      { ...pm, repo: 'o/one', activeRunsUnread: 1 },
    ];
    const html = render({ view: view({ github: { ...base, poolJobsActive: null, poolJobsNotRead: notRead } }) }).replace(/&quot;/g, '"');
    expect(html).toContain([
      'Pool jobs queued or running: not known — NomuPay/treasury-management not read this cycle: GitHub answered "rate limited", so the reader backs off; the next call is at Wed 2 Dec 11:00 AEDT or later',
      'mattdone01/purplemux: the jobs of 2 runs queued or running are not read yet',
      'mattdone01/purplemux-mobile not read this cycle: not readable by the agent account (HTTP 404)',
      'o/one: the jobs of 1 run queued or running are not read yet. The idle rule waits for them.',
    ].join('; '));
    expect(html).not.toMatch(/\d{4}-\d\d-\d\dT/);
  });

  it('r1 nit: a table cell with no estimate says why', () => {
    const base = view().github;
    if (base.state !== 'read') throw new Error('fixture');
    const why = 'no per-minute price for windows-11-arm (set cost.gh.price.windows-11-arm)';
    const labels = [{ label: 'windows-11-arm', selfHosted: false, inProgress: 0, queued: 0, minutes24h: 5, minutes7d: 5, freeMinutes7d: 0, usd24h: { usd: null, why }, usd7d: { usd: null, why } }];
    const html = render({ view: view({ github: { ...base, labels, totals: { usd24h: { usd: null, why }, usd7d: { usd: null, why } } } }) });
    expect(html).toContain(`not available: ${why}`);
    expect(html).toContain(`in 24 h: not available: ${why}`);
  });

  it('shows live agent tabs per machine, exited ones apart, and "not measured" for a host with no metrics', () => {
    const html = render();
    expect(html).toContain('mdserver1 (this server)');
    expect(html).toContain('4 live agent tabs · 3 busy · 1 idle · 2 exited or state unknown (not counted)');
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
    expect(ghSkipLabel('cap')).toBe('the reader used its own hourly cap of GitHub calls');
    expect(ghSkipLabel('no-count')).toBe('the reader has no saved count of its GitHub calls (a first start, or a lost or damaged file), so it counts this hour as spent');
    expect(ghSkipLabel('unsaved')).toBe('the reader could not save its count of GitHub calls');
    expect(ghSkipLabel('share')).toBe('the repos other than the pool repo used their share of the hourly cap of GitHub calls (the rest is kept for the pool repo)');
    expect(ghSkipLabel('no-rate')).toBe('the reader could not read the shared GitHub budget');
    expect(ghSkipLabel('constructor')).toBe('a reason not in the label map');
  });

  it('opens the fleet view from ?view=fleet', () => {
    expect(boardViewOf({ view: 'fleet' })).toBe('fleet');
  });
});
