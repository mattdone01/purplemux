import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { ArrowLeft, MessageSquare, Paperclip, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { aedtTime } from '@/components/features/mission-control/board-model';
import {
  HISTORY_FILTERS,
  historyFilterOf,
  historyRequestUrl,
  itemPageUrl,
  itemStateLabel,
} from '@/components/features/mission-control/answers-model';
import { MissionReadError, ReadFailure, readMissionJson } from '@/components/features/mission-control/mission-thread';
import useMissionSwrCache from '@/hooks/use-mission-swr-cache';
import { subscribeMissionUpdates } from '@/lib/mission-control-cache';
import type { IMissionHistoryResponse, IMissionHistoryRow, TMissionHistoryState } from '@/types/mission-control';

// The History page of the Answers section (ADR-0051 §7): search, a state filter, 20 per page and "Older".

const SEARCH_DEBOUNCE_MS = 300;

export type THistoryState =
  | { kind: 'loading' }
  | { kind: 'refused'; reason: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'data'; rows: IMissionHistoryRow[]; total: number; nextCursor: string | null; olderLoading: boolean; olderError: string | null };

export const HistoryRow = ({ row }: { row: IMissionHistoryRow }) => (
  <li data-history-row={row.id}>
    <Link href={itemPageUrl(row.id)} shallow className="block min-w-0 rounded-lg border p-3 hover:bg-muted/40">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="rounded bg-muted px-1.5 py-0.5">{itemStateLabel(row.state, row.closedAs)}</span>
        <span>{row.workspaceName ?? `workspace ${row.workspaceId} (no longer in the layout)`}</span>
        <span>Asked {aedtTime(row.askedAt)}</span>
        <span>{row.answeredAt === null ? 'Not answered' : `Answered ${aedtTime(row.answeredAt)}`}</span>
        {row.replyCount > 0 && <span className="inline-flex items-center gap-1"><MessageSquare className="h-3 w-3" />{row.replyCount}</span>}
        {row.attachmentCount > 0 && <span className="inline-flex items-center gap-1"><Paperclip className="h-3 w-3" />{row.attachmentCount}</span>}
        {row.unreadReplies > 0 && <span className="rounded bg-ui-blue/15 px-1.5 py-0.5 text-ui-blue" data-unread={row.unreadReplies}>{row.unreadReplies} new</span>}
      </div>
      <p className="mt-1 break-words text-sm font-medium">{row.title}</p>
      {row.answerSummary && <p className="mt-0.5 break-words text-xs text-muted-foreground">{row.answerSummary}</p>}
    </Link>
  </li>
);

export const MissionHistoryView = ({
  query,
  filter,
  state,
  onQuery,
  onFilter,
  onOlder,
  onRetry,
}: {
  query: string;
  filter: TMissionHistoryState;
  state: THistoryState;
  onQuery: (query: string) => void;
  onFilter: (filter: TMissionHistoryState) => void;
  onOlder: () => void;
  onRetry: () => void;
}) => {
  let body;
  if (state.kind === 'loading') {
    body = (
      <div role="status" aria-live="polite" className="space-y-2">
        <span className="sr-only">Loading history…</span>
        <Skeleton className="h-16 w-full" /><Skeleton className="h-16 w-full" /><Skeleton className="h-16 w-full" />
      </div>
    );
  } else if (state.kind === 'refused') {
    body = <p role="alert" className="rounded-md border border-ui-amber/30 bg-ui-amber/5 px-3 py-2 text-sm" data-history-refused>
      The server refused this read: {state.reason}. Sign in again to see the history.
    </p>;
  } else if (state.kind === 'failed') {
    body = <ReadFailure text={`History could not load: ${state.reason}.`} onRetry={onRetry} />;
  } else if (state.rows.length === 0) {
    body = <p className="rounded-lg border border-dashed px-4 py-8 text-center text-sm text-muted-foreground" data-history-empty>
      {query.trim() ? `Nothing matches "${query.trim()}".` : 'No items in this state.'}
    </p>;
  } else {
    body = (
      <>
        <p className="text-xs text-muted-foreground" data-history-count>Showing {state.rows.length} of {state.total}</p>
        <ul className="space-y-2">{state.rows.map((row) => <HistoryRow key={row.id} row={row} />)}</ul>
        {state.olderError && <ReadFailure text={`Older items could not load: ${state.olderError}.`} onRetry={onOlder} />}
        {state.nextCursor && !state.olderError && (
          <Button type="button" variant="outline" size="sm" onClick={onOlder} disabled={state.olderLoading} data-history-older>
            {state.olderLoading ? 'Loading…' : 'Older'}
          </Button>
        )}
      </>
    );
  }
  return (
    <section className="min-w-0 space-y-3" aria-labelledby="history-heading" data-history-page>
      <Link href="/mission-control?view=answers" shallow className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
        <ArrowLeft className="h-3.5 w-3.5" />Answers
      </Link>
      <h2 id="history-heading" className="text-sm font-semibold">History</h2>
      <div className="flex flex-col gap-2 sm:flex-row">
        <label className="relative min-w-0 flex-1">
          <span className="sr-only">Search the questions, answers and replies</span>
          <Search className="pointer-events-none absolute top-2.5 left-2.5 h-4 w-4 text-muted-foreground" />
          <input type="search" value={query} onChange={(event) => onQuery(event.target.value)} maxLength={200}
            placeholder="Search questions, answers and replies" className="w-full rounded-md border bg-background py-2 pr-3 pl-8 text-sm" data-history-search />
        </label>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          State
          <select value={filter} onChange={(event) => onFilter(historyFilterOf(event.target.value))}
            className="rounded-md border bg-background px-2 py-2 text-sm text-foreground" data-history-filter>
            {HISTORY_FILTERS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
      </div>
      {body}
    </section>
  );
};

const failureState = (error: unknown): THistoryState => {
  const reason = error instanceof Error ? error.message : 'the read failed';
  const status = error instanceof MissionReadError ? error.status : 0;
  return status === 401 || status === 403 ? { kind: 'refused', reason } : { kind: 'failed', reason };
};

interface IOlderPages {
  /** The first page's URL these pages follow; a new search or filter makes them stale. */
  key: string;
  rows: IMissionHistoryRow[];
  nextCursor: string | null;
  loading: boolean;
  error: string | null;
}

/** The page's state from the first page's read and the older pages that follow it. */
export const historyStateOf = (
  first: { data: IMissionHistoryResponse | undefined; error: unknown },
  older: IOlderPages | null,
): THistoryState => {
  if (!first.data) return first.error ? failureState(first.error) : { kind: 'loading' };
  return {
    kind: 'data',
    rows: [...first.data.rows, ...(older?.rows ?? [])],
    total: older ? Math.max(first.data.total, older.rows.length + first.data.rows.length) : first.data.total,
    nextCursor: older ? older.nextCursor : first.data.nextCursor,
    olderLoading: older?.loading ?? false,
    olderError: older?.error ?? null,
  };
};

const HISTORY_CACHE_MAX_AGE_MS = 10 * 60_000;

/** The History page: a new search or filter reads the first page; "Older" appends the next. A stale answer is dropped. */
const MissionHistoryPage = () => {
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [filter, setFilter] = useState<TMissionHistoryState>('closed');
  const [olderPages, setOlderPages] = useState<IOlderPages | null>(null);
  const key = historyRequestUrl({ q: debounced, state: filter, before: null });
  const first = useSWR<IMissionHistoryResponse>(key, readMissionJson, {
    revalidateOnFocus: false,
    keepPreviousData: false,
    dedupingInterval: 10_000,
  });
  const cacheKey = !debounced.trim() && filter === 'closed' ? 'history:closed' : null;
  useMissionSwrCache(cacheKey, first.data, first.mutate, HISTORY_CACHE_MAX_AGE_MS, 15_000);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const older = olderPages?.key === key ? olderPages : null;
  const hasOlder = older !== null;
  const { mutate: mutateFirst } = first;
  useEffect(() => {
    if (hasOlder) return;
    return subscribeMissionUpdates(() => {
      if (!document.hidden) void mutateFirst();
    });
  }, [hasOlder, mutateFirst]);
  const state = historyStateOf(first, older);

  const loadOlder = useCallback(async () => {
    if (state.kind !== 'data' || !state.nextCursor) return;
    const pageKey = key;
    const base: IOlderPages = older ?? { key: pageKey, rows: [], nextCursor: state.nextCursor, loading: false, error: null };
    setOlderPages({ ...base, loading: true, error: null });
    try {
      const page = await readMissionJson<IMissionHistoryResponse>(historyRequestUrl({ q: debounced, state: filter, before: state.nextCursor }));
      // A late answer for an earlier search is stored under its own key, and the render ignores it.
      setOlderPages({ key: pageKey, rows: [...base.rows, ...page.rows], nextCursor: page.nextCursor, loading: false, error: null });
    } catch (error) {
      setOlderPages({ ...base, loading: false, error: error instanceof Error ? error.message : 'the read failed' });
    }
  }, [debounced, filter, key, older, state]);

  return (
    <MissionHistoryView query={query} filter={filter} state={state} onQuery={setQuery} onFilter={setFilter}
      onOlder={() => void loadOlder()} onRetry={() => void first.mutate()} />
  );
};

export default MissionHistoryPage;
