import { useState } from 'react';
import type { ReactNode } from 'react';
import { AlertCircle, AlertTriangle, RefreshCw } from 'lucide-react';
import useSWR from 'swr';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { aedtTime, ageText } from '@/components/features/mission-control/board-model';
import {
  FLEET_REFRESH_MS, FLEET_URL, alertLabel, boxStateLabel, bytesText, effortLabel, ghSkipLabel, hoursText, modelLabel, moneyText,
  providerLabel, roleLabel, tierLabel, usd,
} from '@/components/features/mission-control/fleet-model';
import { formatTokenCount } from '@/lib/claude-tokens';
import useMissionSwrCache from '@/hooks/use-mission-swr-cache';
import { cn } from '@/lib/utils';
import type {
  IAgentHostRow, IAiSpendView, IFleetCostView, IFleetHeadline, IGhHostedView, IGhPaused, IGhRepoRow, IMoney, IRunnerPoolView, TFleetSection,
} from '@/types/fleet-cost';

// Mission Control's fleet & cost view (MC-2): what runs, on how many machines, and what it costs. Read only.

const HOUR_MS = 3_600_000;

/** A section with its read time. `checked`: the server looked, but made no call (a paused GitHub section). */
const Frame = ({ id, title, readAt, now, checked = false, children }: { id: string; title: string; readAt: number | null; now: number; checked?: boolean; children: ReactNode }) => (
  <section aria-labelledby={`fleet-${id}-heading`} className="min-w-0 space-y-3 rounded-lg border bg-card/50 p-3 sm:p-4" data-fleet-section={id}>
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <h3 id={`fleet-${id}-heading`} className="text-sm font-semibold">{title}</h3>
      <span className="text-xs text-muted-foreground" data-read-at>
        {readAt === null ? 'not read yet' : `${checked ? 'checked' : 'read'} ${aedtTime(readAt)} (${ageText(now - readAt)} ago)`}
      </span>
    </div>
    {children}
  </section>
);

const Muted = ({ children }: { children: ReactNode }) => <p className="break-words text-sm text-muted-foreground">{children}</p>;

/** A section the server could not read: a refusal or a failure, with its reason; never an empty measurement. */
const NotRead = ({ section, onRetry, why }: { section: Exclude<TFleetSection<object>, { state: 'read' }>; onRetry: () => void; why?: string }) => {
  if (section.state === 'pending') return <Muted>Not read yet: the server reads this every 2 min.</Muted>;
  return (
    <div className={cn('flex flex-wrap items-start gap-2 text-sm', section.state === 'refused' ? 'text-ui-amber' : 'text-ui-red')} data-not-read={section.state}>
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{section.state === 'refused' ? 'Not readable' : 'Read failed'}: {why ?? section.reason}</span>
      {section.state === 'failed' && <Button size="sm" variant="outline" onClick={onRetry}><RefreshCw className="h-3.5 w-3.5" />Retry</Button>}
    </div>
  );
};

/** When the next GitHub call can run. A failed save or rate read names no time: the next call waits for it to work. */
const NEXT_CALL_UNTIMED: Readonly<Record<string, string>> = {
  unsaved: 'the next call runs when a save of the count works',
  'no-rate': 'the next call runs when the shared budget reads',
};
const nextCallPhrase = (pause: { reason: string; until: number }): string => (Object.hasOwn(NEXT_CALL_UNTIMED, pause.reason)
  ? NEXT_CALL_UNTIMED[pause.reason]
  : `the next call is at ${aedtTime(pause.until)} or later`);
const nextCallText = (pause: { reason: string; until: number }): string => {
  const phrase = nextCallPhrase(pause);
  return `${phrase[0].toUpperCase()}${phrase.slice(1)}.`;
};

/** Why a repo has no fresh figures, in words: a skip by its label and next call (AEDT), else the served reason. */
export const ghRepoWhy = (row: Pick<IGhRepoRow, 'skip' | 'skipUntil' | 'reason'>): string => {
  if (row.skip === null) return row.reason ?? 'no reason given';
  return row.skipUntil === null ? ghSkipLabel(row.skip) : `${ghSkipLabel(row.skip)}; ${nextCallPhrase({ reason: row.skip, until: row.skipUntil })}`;
};

/** Why a pool repo leaves the pool's jobs not known this cycle, in words, never a UTC time (FC1 review r1, 5). */
export const poolRowWhy = (row: IGhRepoRow): string => (row.state === 'read' && row.skip === null
  ? `${row.repo}: the jobs of ${row.activeRunsUnread} run${row.activeRunsUnread === 1 ? '' : 's'} queued or running are not read yet`
  : `${row.repo} not read this cycle: ${ghRepoWhy(row)}`);

/** The GitHub section before any repo has figures, while the budget stops every read (FC1): why, never an empty measurement. */
const GhPausedNote = ({ section }: { section: IGhPaused }) => (
  <div className="flex flex-wrap items-start gap-2 text-sm text-ui-amber" data-gh-paused={section.reason}>
    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
    <span className="min-w-0 flex-1 break-words">
      No fresh GitHub figures yet: {ghSkipLabel(section.reason)}. {nextCallText(section)}
    </span>
  </div>
);

/** A failed GitHub section with repo rows, in words: each repo and why, never a UTC time (FC1 review r1, 5). */
const ghFailedWhy = (section: IFleetCostView['github']): string | undefined => {
  if (section.state !== 'failed' || section.repos.length === 0) return undefined;
  return section.repos.map((repo) => `${repo.repo}: ${ghRepoWhy(repo)}`).join('; ');
};

const readAtOf = (section: TFleetSection<object> | IGhPaused): number | null => (section.state === 'pending' ? null : section.readAt);

export const HeadlineStrip = ({ headline }: { headline: IFleetHeadline }) => {
  const red = headline.alerts.length > 0;
  const parts = [
    headline.boxesUp === null ? 'runner boxes: not available' : `${headline.boxesUp} runner box${headline.boxesUp === 1 ? '' : 'es'} up`,
    headline.usdPerHour.usd === null ? '$/h not available' : `~${usd(headline.usdPerHour.usd)}/h`,
    headline.usdToday.usd === null ? 'today not available' : `~${usd(headline.usdToday.usd)} today`,
    headline.agentTabs === null || headline.machines === null
      ? 'agent tabs: not available'
      : `${headline.agentTabs} live agent tab${headline.agentTabs === 1 ? '' : 's'} on ${headline.machines} machine${headline.machines === 1 ? '' : 's'}`,
  ];
  // Each missing figure says why, once (review r1, nit 7).
  const whys = [...new Set([headline.usdPerHour.why, headline.usdToday.why].filter((why): why is string => why !== null))];
  return (
    <div className={cn('rounded-lg border p-3 text-sm', red ? 'border-ui-red/40 bg-ui-red/10 text-ui-red' : 'bg-card/50')} data-fleet-headline={red ? 'red' : 'ok'}>
      <p className="font-semibold tabular-nums">{parts.join(' · ')}</p>
      {whys.map((why) => <p key={why} className="mt-1 text-xs" data-headline-why>Not available: {why}</p>)}
      {headline.alerts.map((alert) => (
        <p key={alert.alert} className="mt-1 flex items-center gap-1" data-fleet-alert={alert.alert}>
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />{alertLabel(alert.alert)}: {alert.reason}
        </p>
      ))}
      <p className="mt-1 text-xs text-muted-foreground">Every $ figure is an estimate from list prices, not a bill.</p>
    </div>
  );
};

const Cell = ({ children, className }: { children: ReactNode; className?: string }) => <td className={cn('px-2 py-1 align-top', className)}>{children}</td>;
const Head = ({ children }: { children: ReactNode }) => <th className="px-2 py-1 text-left font-medium text-muted-foreground">{children}</th>;

export const PoolSection = ({ pool, idleSince, now }: { pool: IRunnerPoolView; idleSince: number | null; now: number }) => {
  const t = pool.totals;
  const types = Object.entries(pool.basis.instanceUsdPerHour).map(([type, price]) => `${type} $${price}/h`).join(', ');
  return (
    <div className="space-y-3">
      <div className="grid gap-1 text-sm sm:grid-cols-2">
        <p className={cn(t.overCap && 'font-semibold text-ui-red')} data-pool-count>
          {t.running} running now · {t.inService} in service against the cap of {t.cap}{t.overCap ? ' (over the cap)' : ''}
        </p>
        <p>Box-hours: {hoursText(t.boxHoursToday)} today (Sydney time) · {hoursText(t.boxHours7d)} in 7 days</p>
        <p>Now: {moneyText(t.usdPerHourNow)}/h · today: {moneyText(t.usdToday)}</p>
        <p>At the current count: {moneyText(t.projectedUsdPerDay)}/day · {moneyText(t.projectedUsdPerMonth)}/month</p>
        {idleSince !== null && <p className="text-ui-amber" data-pool-idle>No pool job queued or running for at least {ageText(now - idleSince)}.</p>}
      </div>
      {pool.boxes.length === 0 ? <Muted>No box carries the tag purpose=gh-runner-pool.</Muted> : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs tabular-nums">
            <thead><tr><Head>Box</Head><Head>Type</Head><Head>State</Head><Head>Tier</Head><Head>Role</Head><Head>Launched</Head><Head>Up</Head></tr></thead>
            <tbody>
              {pool.boxes.map((box) => (
                <tr key={box.id} className="border-t" data-box={box.id}>
                  <Cell><span className="font-mono">{box.id}</span>{box.name && <span className="block text-muted-foreground">{box.name}</span>}</Cell>
                  <Cell>{box.type}</Cell>
                  <Cell>{boxStateLabel(box.state)}{box.drain ? ' (draining)' : ''}</Cell>
                  <Cell>{tierLabel(box.tier)}</Cell>
                  <Cell>{roleLabel(box.role)}</Cell>
                  <Cell>{box.launchedAt === null ? 'not available' : aedtTime(box.launchedAt)}</Cell>
                  <Cell>{['pending', 'running'].includes(box.state) && box.launchedAt !== null ? `${hoursText((now - box.launchedAt) / HOUR_MS)} h` : '—'}</Cell>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-muted-foreground" data-billed={pool.billed.state}>
        {pool.billed.state === 'read'
          ? `Billed cost, Dev account, all services, month to date: ${usd(pool.billed.usdMonthToDate)}.`
          : `Actual billed cost: not readable — ${pool.billed.reason}.`}
      </p>
      <p className="text-xs text-muted-foreground">
        Estimate: on-demand Linux {types || 'no price set'}, plus {pool.basis.ebsGbPerBox} GB gp3 per box at ${pool.basis.gp3UsdPerGbMonth}/GB-month
        ({pool.basis.hoursPerMonth} h a month) while the box exists. Box-hours count each box from its last start; a box
        terminated over an hour ago, and earlier runs of a box, are not seen.
      </p>
    </div>
  );
};

const rowMoney = (money: IMoney, selfHosted: boolean): string => {
  if (money.usd !== null) return `~${usd(money.usd)}`;
  return selfHosted ? 'in the pool' : `not available: ${money.why ?? 'no reason given'}`;
};

/**
 * A hosted total with its coverage: "at least" while it is a lower bound (runs unread, or runs not listed yet), "since"
 * when the window is not covered yet.
 */
export const hostedFigure = (money: IMoney, window: string, since: number | null, lowerBound: boolean): string => {
  if (money.usd === null) return `${window}: not available: ${money.why ?? 'no reason given'}`;
  const scope = since === null ? window : `since ${aedtTime(since)} (the ${window} window is not covered yet)`;
  return `${lowerBound ? 'at least ' : ''}~${usd(money.usd)} ${scope}`;
};

/** A repo in the figures that the last cycle did not list: since when, and why (FC1). */
const repoSkipText = (repo: IGhRepoRow): string => {
  if (repo.skip === null) return '';
  return ` · not listed since ${repo.readAt === null ? 'its last read' : aedtTime(repo.readAt)}: ${ghSkipLabel(repo.skip)}`;
};

export const GithubSection = ({ github }: { github: IGhHostedView }) => {
  const c = github.coverage;
  const lowerBound = c.unreadRuns > 0 || c.listedThrough !== null;
  // A repo the budget skipped before its first listing is not read, not failed: its row gives the reason (FC1).
  const skipped = new Set(github.repos.filter((repo) => repo.skip !== null).map((repo) => repo.repo));
  const excludedWord = (repo: { repo: string; state: 'refused' | 'failed' }): string => {
    if (repo.state === 'refused') return 'not readable';
    return skipped.has(repo.repo) ? 'not read' : 'read failed';
  };
  return (
    <div className="space-y-3">
      <p className="text-sm" data-hosted-totals>
        Hosted runners: {hostedFigure(github.totals.usd24h, 'in 24 h', c.since24h, lowerBound)} · {hostedFigure(github.totals.usd7d, 'in 7 days', c.since7d, lowerBound)}
      </p>
      {c.paused !== null && (
        <p className="text-xs text-ui-amber" data-hosted-paused>
          GitHub reads stopped early: {ghSkipLabel(c.paused.reason)}. {nextCallText(c.paused)}
        </p>
      )}
      {c.listedThrough !== null && (
        <p className="text-xs text-ui-amber" data-hosted-listed-through>
          Runs created after {aedtTime(c.listedThrough)} are not listed yet in every repo: the minutes and $ are a lower bound,
          and those repos show their running and queued jobs as they were then.
        </p>
      )}
      {c.unreadRuns > 0 && (
        <p className="text-xs text-ui-amber" data-hosted-unread>Jobs of {c.unreadRuns} run{c.unreadRuns === 1 ? '' : 's'} not read yet: the minutes and $ are a lower bound.</p>
      )}
      {c.excluded.length > 0 && (
        <p className="text-xs text-ui-amber" data-hosted-partial>
          Partial: excludes {c.excluded.map((repo) => `${repo.repo} (${excludedWord(repo)})`).join(', ')}.
        </p>
      )}
      <p className="text-xs text-muted-foreground" data-pool-jobs>
        {github.poolJobsActive === null
          ? `Pool jobs queued or running: not known — ${github.poolJobsNotRead.length
            ? github.poolJobsNotRead.map(poolRowWhy).join('; ')
            : github.poolJobsWhy ?? 'no reason given'}. The idle rule waits for them.`
          : `Pool jobs queued or running now: ${github.poolJobsActive}.`}
      </p>
      {github.labels.length === 0 ? <Muted>No job in the readable repos in the covered window.</Muted> : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs tabular-nums">
            <thead><tr><Head>Runner label</Head><Head>Running</Head><Head>Queued</Head><Head>Minutes 24 h</Head><Head>Minutes 7 d</Head><Head>Est. 24 h</Head><Head>Est. 7 d</Head></tr></thead>
            <tbody>
              {github.labels.map((row) => (
                <tr key={row.label} className="border-t" data-label={row.label}>
                  <Cell>
                    <span className="font-mono">{row.label}</span>
                    {row.selfHosted && <span className="block text-muted-foreground">self-hosted pool</span>}
                    {row.freeMinutes7d > 0 && <span className="block text-muted-foreground">{row.freeMinutes7d} min free (public repo)</span>}
                  </Cell>
                  <Cell>{row.inProgress}</Cell>
                  <Cell>{row.queued}</Cell>
                  <Cell>{row.minutes24h}</Cell>
                  <Cell>{row.minutes7d}</Cell>
                  <Cell>{rowMoney(row.usd24h, row.selfHosted)}</Cell>
                  <Cell>{rowMoney(row.usd7d, row.selfHosted)}</Cell>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ul className="space-y-0.5 text-xs">
        {github.repos.map((repo) => (
          <li key={repo.repo} className={cn(repo.state === 'refused' ? 'text-ui-amber' : repo.state === 'failed' ? 'text-ui-red' : 'text-muted-foreground')} data-repo={repo.repo} data-repo-state={repo.state}>
            <span className="font-mono">{repo.repo}</span>: {repo.state === 'read'
              ? `${repo.runs7d} runs tracked${repo.coverSince === null ? '' : ` since ${aedtTime(repo.coverSince)}`}, jobs read for ${repo.runsWithJobs7d}${repo.publicRepo ? ' · public' : ''}${repoSkipText(repo)}`
              : `${repo.state === 'refused' ? 'not readable' : repo.skip !== null ? 'not read' : 'read failed'} — ${repo.skip !== null ? ghSkipLabel(repo.skip) : repo.reason}; not in the totals`}
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        Estimate: each job rounded up to the minute, at {Object.entries(github.basis.usdPerMinute).map(([label, price]) => `${label} $${price}/min`).join(', ')}
        {' '}(GitHub list prices); standard runners on a public repo are free. Included minutes and discounts are not readable
        (the billing API refuses the agent account), so this is before them.
      </p>
    </div>
  );
};

const metricsText = (host: IAgentHostRow): string => {
  if (host.metrics.state === 'not-measured') return `CPU and memory: not measured — ${host.metrics.reason}`;
  const m = host.metrics;
  return `load ${m.load1.toFixed(1)} on ${m.threads} threads · ${bytesText(m.memTotalBytes - m.memAvailableBytes)} of ${bytesText(m.memTotalBytes)} memory used`;
};

export const AgentsSection = ({ hosts }: { hosts: IAgentHostRow[] }) => (
  <div className="grid gap-3 sm:grid-cols-2">
    {hosts.map((host) => (
      <div key={host.host} className="space-y-1 rounded-md border p-2 text-sm" data-host={host.host}>
        <p className="font-medium">{host.host}{host.local ? ' (this server)' : ''}</p>
        <p>{host.tabs} live agent tab{host.tabs === 1 ? '' : 's'} · {host.busy} busy · {host.idle} idle{host.notRunning ? ` · ${host.notRunning} exited or state unknown (not counted)` : ''}</p>
        <p className={cn('text-xs', host.metrics.state === 'measured' ? 'text-muted-foreground' : 'text-ui-amber')} data-host-metrics={host.metrics.state}>{metricsText(host)}</p>
        <ul className="text-xs text-muted-foreground">
          {host.groups.map((group) => (
            <li key={`${group.providerId}-${group.model}-${group.effort}`}>
              {providerLabel(group.providerId)} · {modelLabel(group.model)} · {effortLabel(group.effort)}: {group.busy + group.idle} ({group.busy} busy)
            </li>
          ))}
        </ul>
      </div>
    ))}
  </div>
);

const aiUsd = (n: number | null): string => (n === null ? 'not priced' : `~${usd(n)}`);

export const AiSection = ({ ai }: { ai: IAiSpendView }) => (
  <div className="space-y-1 text-sm">
    <p>Today (UTC day): {aiUsd(ai.todayUsd)} · {formatTokenCount(ai.todayTokens)} tokens</p>
    <p>Last 7 days: {aiUsd(ai.weekUsd)} · {formatTokenCount(ai.weekTokens)} tokens</p>
    {ai.index !== 'ready' && <p className="text-xs text-ui-amber">The spend index is {ai.index === 'indexing' ? 'still indexing: the figures are partial' : 'not available'}.</p>}
    {ai.error && <p className="text-xs text-ui-amber">{ai.error}</p>}
    <p className="text-xs text-muted-foreground">Claude, Codex and Grok, from the local transcripts (the spend tile on the board reads the same index).</p>
  </div>
);

export interface IFleetViewContentProps {
  view: IFleetCostView | undefined;
  loading: boolean;
  error: string | null;
  /** The answer's own time: every age on the face is measured from it. */
  now: number;
  onRetry: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
}

export const FleetViewContent = ({ view, loading, error, now, onRetry, onRefresh, refreshing = false }: IFleetViewContentProps) => {
  if (!view && loading) {
    return <div className="space-y-3" data-fleet-state="loading"><Skeleton className="h-16 w-full" /><Skeleton className="h-48 w-full" /></div>;
  }
  if (!view) {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-ui-red/30 bg-ui-red/5 p-3 text-sm text-ui-red" data-fleet-state="failed">
        <AlertCircle className="h-4 w-4" /><span className="flex-1">The fleet view did not load: {error ?? 'no answer'}.</span>
        <Button size="sm" variant="outline" onClick={onRetry}><RefreshCw className="h-3.5 w-3.5" />Retry</Button>
      </div>
    );
  }
  return (
    <div className="space-y-4" data-fleet-state="data">
      {error && <p className="text-sm text-ui-red">Live refresh failed: {error}. Showing the last answer.</p>}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1"><HeadlineStrip headline={view.headline} /></div>
        {onRefresh && (
          <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={refreshing} aria-label="Refresh fleet view" className="shrink-0">
            <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
            Refresh
          </Button>
        )}
      </div>
      <Frame id="pool" title="CI runner pool (EC2, Dev)" readAt={readAtOf(view.pool)} now={now}>
        {view.pool.state === 'read' ? <PoolSection pool={view.pool} idleSince={view.idleSince} now={now} /> : <NotRead section={view.pool} onRetry={onRetry} />}
      </Frame>
      <Frame id="github" title="GitHub-hosted runners" readAt={readAtOf(view.github)} now={now} checked={view.github.state === 'paused'}>
        {view.github.state === 'read'
          ? <GithubSection github={view.github} />
          : view.github.state === 'paused' ? <GhPausedNote section={view.github} /> : <NotRead section={view.github} onRetry={onRetry} why={ghFailedWhy(view.github)} />}
      </Frame>
      <Frame id="agents" title="Agent tabs by machine" readAt={readAtOf(view.agents)} now={now}>
        {view.agents.state === 'read' ? <AgentsSection hosts={view.agents.hosts} /> : <NotRead section={view.agents} onRetry={onRetry} />}
      </Frame>
      <Frame id="ai" title="AI spend" readAt={readAtOf(view.ai)} now={now}>
        {view.ai.state === 'read' ? <AiSection ai={view.ai} /> : <NotRead section={view.ai} onRetry={onRetry} />}
      </Frame>
    </div>
  );
};

const readFleet = async (url: string): Promise<IFleetCostView> => {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error || response.statusText || 'Fleet view unavailable');
  }
  return response.json() as Promise<IFleetCostView>;
};

/** A Retry that failed, and the answer that was on the page when it failed. */
export interface IRetryFailure {
  message: string;
  over: IFleetCostView | undefined;
}

/**
 * One Retry: read now and put the answer in SWR's cache, or say why not. SWR's `mutate` does not set the hook's error,
 * so a failed Retry carries its own (review r1, nit 7).
 */
export const retryFleet = async (
  read: () => Promise<IFleetCostView>,
  put: (fresh: IFleetCostView) => Promise<unknown>,
  over: IFleetCostView | undefined,
): Promise<IRetryFailure | null> => {
  try {
    await put(await read());
    return null;
  } catch (err) {
    return { message: `Retry failed: ${err instanceof Error ? err.message : String(err)}`, over };
  }
};

/**
 * The error line: a failed Retry shows only while the answer it failed over is still the one on the page. Fresh data
 * from SWR's own refresh clears it (review r2, N4); then SWR's error, if any, shows.
 */
export const shownFleetError = (failure: IRetryFailure | null, data: IFleetCostView | undefined, error: unknown): string | null => {
  if (failure && failure.over === data) return failure.message;
  if (!error) return null;
  return error instanceof Error ? error.message : String(error);
};

const FLEET_CACHE_MAX_AGE_MS = 10 * 60_000;

const FleetView = () => {
  const { data, error, isLoading, isValidating, mutate } = useSWR<IFleetCostView>(FLEET_URL, readFleet, {
    refreshInterval: FLEET_REFRESH_MS,
    refreshWhenHidden: false,
    revalidateOnFocus: true,
    dedupingInterval: 15_000,
    keepPreviousData: true,
  });
  useMissionSwrCache('fleet-view', data, mutate, FLEET_CACHE_MAX_AGE_MS, 30_000);
  const [retryFailure, setRetryFailure] = useState<IRetryFailure | null>(null);
  const retry = async () => {
    setRetryFailure(await retryFleet(() => readFleet(`${FLEET_URL}?refresh=1`), (fresh) => mutate(fresh, { revalidate: false }), data));
  };
  return (
    <FleetViewContent
      view={data} loading={isLoading && !data} error={shownFleetError(retryFailure, data, error)} now={data?.generatedAt ?? 0}
      onRetry={() => { void retry(); }}
      onRefresh={() => { void mutate(); }}
      refreshing={isValidating}
    />
  );
};

export default FleetView;
