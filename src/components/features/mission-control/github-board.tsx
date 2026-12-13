import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import Link from 'next/link';
import { AlertCircle, AlertTriangle, ExternalLink, Plus, RefreshCw, X } from 'lucide-react';
import useSWR from 'swr';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { aedtTime, ageText } from '@/components/features/mission-control/board-model';
import {
  aedtDay, closeTimeText, durationStatText, flowText, inProgressText, inProgressTotal, medianCellText, netText, readAgeText, readErrorLabel, repoStateLabel, waitReasonLabel,
  windowLabel, windowOf,
} from '@/components/features/mission-control/github-board-model';
import { IDLE_FLAG_MS, idleOf } from '@/lib/github-board/metrics';
import { IN_PROGRESS_RULE } from '@/lib/github-board/query';
import useMissionSwrCache from '@/hooks/use-mission-swr-cache';
import { cn } from '@/lib/utils';
import { GITHUB_WINDOWS } from '@/types/github-board';
import type {
  IGithubBoard, IGithubBoardResponse, IGithubDailyPoint, IGithubItemRow, IGithubList, IGithubRepoBoard, IGithubSection, IGithubWindowMetrics, TGithubWindow,
} from '@/types/github-board';

// The GitHub flow board (MC-1): what the watched repositories did in a window, the work waiting for the owner, the
// pull requests nobody touched, and the milestones. It reads the server's cached GitHub read; the only writes are
// add and remove of a watched repository.

export const GITHUB_BOARD_URL = '/api/mission-control/github-board';
/** The server reads GitHub every 10 min; the face asks the server for its cache every minute while visible. */
export const GITHUB_BOARD_REFRESH_MS = 60_000;

const readJson = async <T,>(url: string): Promise<T> => {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error || response.statusText || 'Request failed');
  }
  return response.json() as Promise<T>;
};

const GITHUB_BOARD_CACHE_MAX_AGE_MS = 15 * 60_000;
const POLL = {
  refreshInterval: GITHUB_BOARD_REFRESH_MS, refreshWhenHidden: false,
  revalidateOnFocus: true,
  dedupingInterval: 30_000,
  keepPreviousData: true,
} as const;

const Section = ({ id, title, note, children }: { id: string; title: string; note?: ReactNode; children: ReactNode }) => (
  <section aria-labelledby={`gh-${id}-heading`} className="min-w-0 space-y-3 rounded-lg border bg-card/50 p-3 sm:p-4" data-gh-section={id}>
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <h3 id={`gh-${id}-heading`} className="text-sm font-semibold">{title}</h3>
      {note && <span className="text-xs text-muted-foreground">{note}</span>}
    </div>
    {children}
  </section>
);

const Muted = ({ children }: { children: ReactNode }) => <p className="text-sm text-muted-foreground">{children}</p>;

const NotAvailable = ({ reason }: { reason: string | null }) => (
  <p className="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground" data-not-available>Not available: {reason ?? 'no reason given'}.</p>
);

// ─── flow tiles ───────────────────────────────────────────────────────────

const Tile = ({ label, children, tone = 'neutral', id }: { label: string; children: ReactNode; tone?: 'neutral' | 'red'; id: string }) => (
  <div className={cn('min-w-0 rounded-md border px-3 py-2', tone === 'red' ? 'border-ui-red/40 bg-ui-red/10' : 'bg-background/40')} data-gh-tile={id} data-tone={tone}>
    <div className={cn('flex items-center gap-1 text-xs', tone === 'red' ? 'text-ui-red' : 'text-muted-foreground')}>
      {tone === 'red' && <AlertTriangle className="h-3.5 w-3.5" aria-hidden />}{label}
    </div>
    <div className="mt-1 text-sm tabular-nums">{children}</div>
  </div>
);

const FlowTiles = ({ metrics, inProgress }: { metrics: IGithubWindowMetrics; inProgress: string | null }) => (
  <div className="grid gap-2 min-[600px]:grid-cols-2 xl:grid-cols-3">
    <Tile id="issue-flow" label={metrics.redFlag ? 'Red flag: more issues opened than closed' : 'Issues opened vs closed'} tone={metrics.redFlag ? 'red' : 'neutral'}>
      {flowText(metrics)}{metrics.netChange !== null && <span className="text-muted-foreground"> · net {netText(metrics.netChange)}</span>}
    </Tile>
    <Tile id="in-progress" label="Issues in progress (open now)">
      {inProgress === null ? 'not available: no repository with issues was read' : inProgress}
      <span className="block text-xs text-muted-foreground">{IN_PROGRESS_RULE}</span>
    </Tile>
    <Tile id="prs" label="Pull requests">
      {metrics.prsOpened} opened · {metrics.prsMerged} merged · {metrics.prsClosedUnmerged} closed unmerged
    </Tile>
    <Tile id="merge-time" label="Time to merge">{durationStatText(metrics.timeToMerge)}</Tile>
    <Tile id="close-time" label="Time to close an issue">{closeTimeText(metrics.timeToCloseIssue)}</Tile>
  </div>
);

// ─── repositories ─────────────────────────────────────────────────────────

const RepoRow = ({ repo, selectedWindow, onRemove, pending }: { repo: IGithubRepoBoard; selectedWindow: TGithubWindow; onRemove: (repo: string) => void; pending: boolean }) => {
  const m = windowOf(repo.windows, selectedWindow);
  const remove = (
    <Button type="button" variant="ghost" size="sm" className="h-7 px-2" aria-label={`Stop watching ${repo.repo}`} disabled={pending} onClick={() => onRemove(repo.repo)}>
      <X className="h-3.5 w-3.5" />
    </Button>
  );
  const name = (
    <a href={`https://github.com/${repo.repo}`} target="_blank" rel="noreferrer" className="font-medium hover:underline">{repo.repo}</a>
  );
  if (repo.state !== 'data' || !m) {
    return (
      <tr className="border-t align-top" data-gh-repo={repo.repo} data-gh-repo-state={repo.state}>
        <td className="py-2 pr-3">{name}</td>
        <td colSpan={6} className="py-2 pr-3 text-muted-foreground">
          <span className={cn('mr-1 font-medium', repo.state === 'refused' || repo.state === 'failed' ? 'text-ui-red' : '')}>{repoStateLabel(repo.state)}:</span>
          {repo.reason ?? 'no reason given'}
        </td>
        <td className="py-2 text-right">{remove}</td>
      </tr>
    );
  }
  return (
    <tr className="border-t align-top tabular-nums" data-gh-repo={repo.repo} data-gh-repo-state={repo.state}>
      <td className="py-2 pr-3">{name}</td>
      {repo.issuesEnabled === false ? (
        <td colSpan={3} className="py-2 pr-3 text-muted-foreground" data-gh-issues-off>Issues are turned off on GitHub</td>
      ) : (
        <>
          <td className={cn('py-2 pr-3', m.redFlag && 'text-ui-red')} data-gh-red-flag={m.redFlag ? '' : undefined}>
            {m.redFlag && <AlertTriangle className="mr-1 inline h-3.5 w-3.5" aria-label="red flag" />}{flowText(m)}
          </td>
          <td className="py-2 pr-3">{netText(m.netChange)}</td>
          <td className="py-2 pr-3">{inProgressText(repo)}</td>
        </>
      )}
      <td className="py-2 pr-3">{m.prsOpened} / {m.prsMerged} / {m.prsClosedUnmerged}</td>
      <td className="py-2 pr-3">{medianCellText(m.timeToMerge)}</td>
      <td className="py-2 pr-3">{repo.openIssues ?? '—'} / {repo.openPrs ?? '—'}</td>
      <td className="py-2 text-right">{remove}</td>
    </tr>
  );
};

const WatchForm = ({ onAdd, pending, error }: { onAdd: (repo: string) => Promise<boolean>; pending: boolean; error: string | null }) => {
  const [repo, setRepo] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (repo.trim() && await onAdd(repo)) setRepo('');
  };
  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-2 sm:flex-row sm:items-center" aria-label="Watch a repository">
      <Input value={repo} onChange={(event) => setRepo(event.target.value)} placeholder="owner/name or a github.com URL" aria-label="Repository to watch" className="h-8 sm:max-w-xs" disabled={pending} />
      <Button type="submit" size="sm" variant="outline" disabled={pending || !repo.trim()}><Plus className="h-4 w-4" />Watch</Button>
      {error && <span role="alert" className="text-sm text-ui-red">{error}</span>}
    </form>
  );
};

// ─── lists ────────────────────────────────────────────────────────────────

const listNote = (list: IGithubList): string | null => {
  if (!list.truncated) return null;
  return list.total === null ? `showing ${list.rows.length}; GitHub holds more` : `showing ${list.rows.length} of ${list.total}`;
};

const ItemRows = ({ rows, servedAt, idle = false }: { rows: IGithubItemRow[]; servedAt: number; idle?: boolean }) => (
  <ul className="divide-y text-sm">
    {rows.map((row) => {
      const idleness = idleOf(row.updatedAt, servedAt);
      return (
        <li key={row.url} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 py-1.5" data-gh-item={`${row.repo}#${row.number}`}>
          <span className="text-xs text-muted-foreground">{row.repo}</span>
          <a href={row.url} target="_blank" rel="noreferrer" className="min-w-0 break-words hover:underline">#{row.number} {row.title}</a>
          {row.reasons.length > 0 && <span className="text-xs text-muted-foreground">({row.reasons.map(waitReasonLabel).join(', ')})</span>}
          <span className="ml-auto text-xs tabular-nums text-muted-foreground">
            {idle
              ? <span className={cn(idleness.flagged && 'font-medium text-ui-red')} data-gh-idle-flag={idleness.flagged ? '' : undefined}>idle {ageText(idleness.idleMs)}{idleness.flagged ? ' (over 72 h)' : ''}</span>
              : <>age {ageText(servedAt - row.createdAt)}</>}
          </span>
        </li>
      );
    })}
  </ul>
);

const WaitingForMe = ({ section, owner, servedAt }: { section: IGithubSection<{ prs: IGithubList; issues: IGithubList }>; owner: string; servedAt: number }) => {
  if (!section.data) return <NotAvailable reason={section.reason} />;
  const { prs, issues } = section.data;
  return (
    <div className="space-y-3">
      <div>
        <h4 className="text-xs font-medium text-muted-foreground">Pull requests: review requested of {owner}, or assigned ({prs.total ?? `${prs.rows.length}+`}){listNote(prs) ? ` · ${listNote(prs)}` : ''}</h4>
        {prs.rows.length ? <ItemRows rows={prs.rows} servedAt={servedAt} /> : <Muted>No open pull request waits for {owner}.</Muted>}
      </div>
      <div>
        <h4 className="text-xs font-medium text-muted-foreground">Issues assigned to {owner} ({issues.total}){listNote(issues) ? ` · ${listNote(issues)}` : ''}</h4>
        {issues.rows.length ? <ItemRows rows={issues.rows} servedAt={servedAt} /> : <Muted>No open issue is assigned to {owner}.</Muted>}
      </div>
    </div>
  );
};

const NoActivity = ({ section, servedAt }: { section: IGithubSection<IGithubList>; servedAt: number }) => {
  if (!section.data) return <NotAvailable reason={section.reason} />;
  const list = section.data;
  const flagged = list.rows.filter((row) => servedAt - row.updatedAt > IDLE_FLAG_MS).length;
  return (
    <div className="space-y-2">
      <Muted>{list.total ?? list.rows.length} open pull request{list.total === 1 ? '' : 's'} with no update for over 24 h; {flagged} shown over 72 h{listNote(list) ? ` · ${listNote(list)}` : ''}.</Muted>
      {list.rows.length > 0 && <ItemRows rows={list.rows} servedAt={servedAt} idle />}
    </div>
  );
};

const Milestones = ({ repos }: { repos: IGithubRepoBoard[] }) => {
  const read = repos.filter((repo) => repo.state === 'data' && repo.milestones);
  if (!read.length) return <NotAvailable reason="no watched repository could be read" />;
  return (
    <div className="space-y-3">
      {read.map((repo) => (
        <div key={repo.repo} data-gh-milestones={repo.repo}>
          <h4 className="text-xs font-medium text-muted-foreground">{repo.repo}</h4>
          {repo.milestones!.length === 0 ? <Muted>No open milestone.</Muted> : (
            <ul className="divide-y text-sm">
              {repo.milestones!.map((ms) => (
                <li key={ms.url} className="flex flex-wrap items-baseline gap-x-3 py-1.5" data-gh-milestone-overdue={ms.overdue ? '' : undefined}>
                  <a href={ms.url} target="_blank" rel="noreferrer" className="hover:underline">{ms.title}</a>
                  <span className={cn('text-xs', ms.overdue ? 'font-medium text-ui-red' : 'text-muted-foreground')}>
                    {ms.dueOn === null ? 'no due date' : `due ${aedtDay(ms.dueOn)}`}{ms.overdue ? ' · overdue' : ''}
                  </span>
                  <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                    {ms.open} open · {ms.closed} closed · {ms.percentDone === null ? 'empty' : `${ms.percentDone}% done`}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {repo.milestonesMore > 0 && <Muted>{repo.milestonesMore} more open milestone{repo.milestonesMore === 1 ? '' : 's'} on GitHub.</Muted>}
        </div>
      ))}
    </div>
  );
};

// ─── the daily chart ──────────────────────────────────────────────────────

const CHART_W = 720;
const CHART_H = 180;
const PAD = { top: 12, right: 92, bottom: 22, left: 36 };

/** A round top for the y axis: 1, 2 or 5 times a power of ten, at least the largest value. */
export const niceMax = (max: number): number => {
  if (max <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  return [1, 2, 5, 10].map((step) => step * power).find((v) => v >= max)!;
};

const DailyChart = ({ points }: { points: IGithubDailyPoint[] }) => {
  const [hover, setHover] = useState<number | null>(null);
  const top = niceMax(Math.max(0, ...points.map((p) => Math.max(p.opened, p.closed))));
  const innerW = CHART_W - PAD.left - PAD.right;
  const innerH = CHART_H - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (points.length > 1 ? (i / (points.length - 1)) * innerW : innerW / 2);
  const y = (v: number) => PAD.top + innerH - (v / top) * innerH;
  const line = (key: 'opened' | 'closed') => points.map((p, i) => `${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join(' ');
  const last = points[points.length - 1];
  const step = points.length > 1 ? innerW / (points.length - 1) : innerW;
  const shown = hover === null ? null : points[hover];
  const totalOpened = points.reduce((s, p) => s + p.opened, 0);
  const totalClosed = points.reduce((s, p) => s + p.closed, 0);
  return (
    <figure className="space-y-2 [--gh-closed:#f47230] [--gh-opened:#257de0] dark:[--gh-closed:#e76624] dark:[--gh-opened:#338ced]" data-gh-daily>
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5"><span aria-hidden className="inline-block h-0.5 w-4 rounded bg-[var(--gh-opened)]" />Opened ({totalOpened} in 30 days)</span>
        <span className="flex items-center gap-1.5"><span aria-hidden className="inline-block h-0.5 w-4 rounded bg-[var(--gh-closed)]" />Closed ({totalClosed} in 30 days)</span>
        <span aria-live="polite" className="ml-auto min-h-4 text-foreground" data-gh-daily-tooltip>
          {shown ? `${aedtDay(shown.dayStart)}: ${shown.opened} opened, ${shown.closed} closed` : 'Point at a day for its counts.'}
        </span>
      </figcaption>
      <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} className="h-auto w-full" role="img"
        aria-label={`Issues opened and closed per AEDT day, last 30 days: ${totalOpened} opened, ${totalClosed} closed.`} onMouseLeave={() => setHover(null)}>
        {[0, top / 2, top].map((v) => (
          <g key={v}>
            <line x1={PAD.left} x2={CHART_W - PAD.right} y1={y(v)} y2={y(v)} className="stroke-border" strokeWidth={1} />
            <text x={PAD.left - 6} y={y(v) + 4} textAnchor="end" className="fill-muted-foreground text-[11px] tabular-nums">{v}</text>
          </g>
        ))}
        {[0, Math.floor((points.length - 1) / 2), points.length - 1].map((i) => (
          <text key={i} x={x(i)} y={CHART_H - 6} textAnchor="middle" className="fill-muted-foreground text-[11px]">{aedtDay(points[i].dayStart).split(' ').slice(1).join(' ')}</text>
        ))}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + innerH} className="stroke-muted-foreground" strokeWidth={1} />}
        <polyline points={line('opened')} fill="none" stroke="var(--gh-opened)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        <polyline points={line('closed')} fill="none" stroke="var(--gh-closed)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {hover !== null && (['opened', 'closed'] as const).map((key) => (
          <circle key={key} cx={x(hover)} cy={y(points[hover][key])} r={4} fill={`var(--gh-${key})`} className="stroke-background" strokeWidth={2} />
        ))}
        <text x={CHART_W - PAD.right + 8} y={y(last.opened) + 4} className="fill-foreground text-[11px]">Opened {last.opened}</text>
        <text x={CHART_W - PAD.right + 8} y={y(last.closed) + (Math.abs(y(last.closed) - y(last.opened)) < 12 ? 16 : 4)} className="fill-foreground text-[11px]">Closed {last.closed}</text>
        {points.map((p, i) => (
          <rect key={p.dayStart} x={x(i) - step / 2} y={PAD.top} width={step} height={innerH} fill="transparent" onMouseEnter={() => setHover(i)} data-gh-day={i} />
        ))}
      </svg>
      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground">Table view</summary>
        <table className="mt-2 w-full tabular-nums">
          <thead><tr className="text-left text-muted-foreground"><th className="pr-3 font-normal">Day (AEDT)</th><th className="pr-3 font-normal">Opened</th><th className="font-normal">Closed</th></tr></thead>
          <tbody>{points.map((p) => <tr key={p.dayStart} className="border-t"><td className="pr-3">{aedtDay(p.dayStart)}</td><td className="pr-3">{p.opened}</td><td>{p.closed}</td></tr>)}</tbody>
        </table>
      </details>
    </figure>
  );
};

// ─── the board ────────────────────────────────────────────────────────────

export interface IGithubBoardContentProps {
  response?: IGithubBoardResponse;
  error: string | null;
  refreshing?: boolean;
  onRetry: () => void;
  onAdd: (repo: string) => Promise<boolean>;
  onRemove: (repo: string) => void;
  pending: boolean;
  changeError: string | null;
  selectedWindow: TGithubWindow;
  onWindow: (window: TGithubWindow) => void;
}

const LoadFailure = ({ error, onRetry }: { error: string; onRetry: () => void }) => (
  <div role="alert" className="flex flex-col gap-3 rounded-lg border border-ui-red/20 bg-ui-red/5 px-4 py-3 text-sm text-ui-red sm:flex-row sm:items-center sm:justify-between">
    <span className="flex min-w-0 items-start gap-2"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /><span className="min-w-0 break-words">The GitHub board could not load: {error}.</span></span>
    <Button type="button" variant="outline" size="sm" onClick={onRetry} className="w-full shrink-0 sm:w-auto"><RefreshCw className="h-4 w-4" />Retry</Button>
  </div>
);

const Header = ({ board, refreshing = false, onRefresh }: { board: IGithubBoard; refreshing?: boolean; onRefresh?: () => void }) => {
  const age = readAgeText(board);
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <div>
        <h2 className="text-sm font-semibold">GitHub flow</h2>
        <p className="text-xs text-muted-foreground">
          {board.watched.length} watched repositor{board.watched.length === 1 ? 'y' : 'ies'}
          {board.readAs ? ` · read as ${board.readAs}` : ''}
          {board.nextReadAt !== null ? ` · next read ${aedtTime(board.nextReadAt)}` : ''}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn('flex items-center gap-1 text-xs', age.stale ? 'text-ui-amber' : 'text-muted-foreground')} data-gh-read-age>
          {age.stale && <AlertTriangle className="h-3.5 w-3.5" />}{age.text}
        </span>
        {onRefresh && (
          <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={refreshing} aria-label="Refresh GitHub board">
            <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
            Refresh
          </Button>
        )}
      </div>
    </div>
  );
};

export const GithubBoardContent = (props: IGithubBoardContentProps) => {
  const { response, error, refreshing = false, onRetry, onAdd, onRemove, pending, changeError, selectedWindow, onWindow } = props;
  const previous = (
    <p className="text-xs text-muted-foreground">
      <Link href="/mission-control?view=legacy-board" shallow className="underline-offset-2 hover:underline" data-view-link="legacy-board">Previous board</Link>
      {' '}(the constraint finder, pulse and flow) stays one tap away.
    </p>
  );
  if (!response) {
    return (
      <div className="space-y-4" data-github-board="">
        {error ? <LoadFailure error={error} onRetry={onRetry} /> : (
          <div role="status" aria-live="polite" className="space-y-3"><span className="sr-only">Loading the GitHub board…</span><Skeleton className="h-24 w-full" /><Skeleton className="h-40 w-full" /></div>
        )}
        {previous}
      </div>
    );
  }
  const { board } = response;
  const totals = windowOf(board.totals, selectedWindow);
  const issuesOff = board.repos.filter((repo) => repo.issuesEnabled === false).map((repo) => repo.repo);
  return (
    <div className="space-y-5" data-github-board="">
      <Header board={board} refreshing={refreshing} onRefresh={onRetry} />
      {error && (
        <p role="status" className="flex items-start gap-2 rounded-md border border-ui-red/20 bg-ui-red/5 px-3 py-2 text-sm text-ui-red">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /><span className="min-w-0 break-words">Live refresh failed: {error}. Showing the last answer.</span>
        </p>
      )}
      {board.lastError?.code === 'rate-limited' && board.lastError.retryAt !== null && (
        <p className="text-xs text-ui-amber">{readErrorLabel('rate-limited')}: the next read waits until {aedtTime(board.lastError.retryAt)}.</p>
      )}
      <div role="group" aria-label="Window" className="flex gap-1">
        {GITHUB_WINDOWS.map((w) => (
          <Button key={w} type="button" size="sm" variant={w === selectedWindow ? 'secondary' : 'ghost'} aria-pressed={w === selectedWindow} onClick={() => onWindow(w)} data-gh-window={w}>{windowLabel(w)}</Button>
        ))}
      </div>
      <Section id="flow" title={`All watched repositories · ${windowLabel(selectedWindow).toLowerCase()}`}
        note={[
          board.totalsExclude.length ? `not counted: ${board.totalsExclude.join(', ')}` : null,
          issuesOff.length ? `issues turned off: ${issuesOff.join(', ')}` : null,
        ].filter(Boolean).join(' · ') || undefined}>
        {totals ? <FlowTiles metrics={totals} inProgress={inProgressTotal(board.repos)} /> : <NotAvailable reason={board.totalsReason} />}
      </Section>
      <Section id="repos" title="Per repository" note="issues opened vs closed · net · in progress · PRs opened / merged / closed unmerged · median merge · open issues / PRs">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="pb-1 pr-3 font-normal">Repository</th><th className="pb-1 pr-3 font-normal">Issues</th><th className="pb-1 pr-3 font-normal">Net</th>
                <th className="pb-1 pr-3 font-normal">In progress</th><th className="pb-1 pr-3 font-normal">PRs</th><th className="pb-1 pr-3 font-normal">Median merge</th>
                <th className="pb-1 pr-3 font-normal">Open</th><th className="pb-1 font-normal"><span className="sr-only">Remove</span></th>
              </tr>
            </thead>
            <tbody>{board.repos.map((repo) => <RepoRow key={repo.repo} repo={repo} selectedWindow={selectedWindow} onRemove={onRemove} pending={pending} />)}</tbody>
          </table>
        </div>
        <WatchForm onAdd={onAdd} pending={pending} error={changeError} />
      </Section>
      <div className="grid min-w-0 gap-4 min-[900px]:grid-cols-2">
        <Section id="waiting" title={`Waiting for ${board.ownerLogin}`}>
          <WaitingForMe section={board.waitingForMe} owner={board.ownerLogin} servedAt={board.servedAt} />
        </Section>
        <Section id="idle" title="No activity">
          <NoActivity section={board.noActivity} servedAt={board.servedAt} />
        </Section>
      </div>
      <Section id="daily" title="Issues opened vs closed per day (AEDT), last 30 days"
        note={board.readCovers.length && board.readCovers.join(',') !== board.watched.join(',') ? `covers the last read's list: ${board.readCovers.join(', ')}` : undefined}>
        {board.daily.data && board.daily.data.length ? <DailyChart points={board.daily.data} /> : <NotAvailable reason={board.daily.reason ?? 'no day was read'} />}
      </Section>
      <Section id="milestones" title="Open milestones">
        <Milestones repos={board.repos} />
      </Section>
      <p className="flex items-center gap-1 text-xs text-muted-foreground">
        <ExternalLink className="h-3.5 w-3.5" aria-hidden />Opened and closed-unmerged counts come from GitHub search. Merged and closed counts, and their times, are exact: every merged pull request and closed issue of the last 30 days is read.
      </p>
      {previous}
    </div>
  );
};

const errorText = (error: unknown): string | null => (error ? (error instanceof Error ? error.message : String(error)) : null);

const GithubBoard = () => {
  const swr = useSWR<IGithubBoardResponse>(GITHUB_BOARD_URL, readJson, POLL);
  useMissionSwrCache('github-board', swr.data, swr.mutate, GITHUB_BOARD_CACHE_MAX_AGE_MS, GITHUB_BOARD_REFRESH_MS);
  const [selectedWindow, setSelectedWindow] = useState<TGithubWindow>('7d');
  const [pending, setPending] = useState(false);
  const [changeError, setChangeError] = useState<string | null>(null);
  const change = async (action: 'add' | 'remove', repo: string): Promise<boolean> => {
    setPending(true);
    setChangeError(null);
    try {
      const response = await fetch(GITHUB_BOARD_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ action, repo, ...(swr.data ? { expectedVersion: swr.data.watchVersion } : {}) }),
      });
      const body = await response.json().catch(() => ({})) as IGithubBoardResponse & { error?: string };
      if (!response.ok) {
        setChangeError(`${action === 'add' ? 'Not added' : 'Not removed'}: ${body.error || response.statusText || 'the request failed'}`);
        if (response.status === 409) void swr.mutate();
        return false;
      }
      await swr.mutate(body, { revalidate: false });
      return true;
    } catch (err) {
      setChangeError(`${action === 'add' ? 'Not added' : 'Not removed'}: ${err instanceof Error ? err.message : 'the request failed'}`);
      return false;
    } finally {
      setPending(false);
    }
  };
  return (
    <GithubBoardContent response={swr.data} error={errorText(swr.error)} refreshing={swr.isValidating} onRetry={() => void swr.mutate()}
      onAdd={(repo) => change('add', repo)} onRemove={(repo) => void change('remove', repo)} pending={pending} changeError={changeError}
      selectedWindow={selectedWindow} onWindow={setSelectedWindow} />
  );
};

export default GithubBoard;
