import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { diffAnswerView, type TDiffAnswerView } from '@/lib/diff-scope-view';
import { ArrowLeft, GitBranch, GitMerge } from 'lucide-react';
import Spinner from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import type { ICommitLogEntry } from '@/lib/git-log';
import { compactFromNow, absoluteTime } from '@/lib/compact-time';
import DiffFileList from '@/components/features/workspace/diff-file-list';

type TViewMode = 'split' | 'unified';

interface IDiffHistoryViewProps {
  sessionName: string;
  refreshToken: number;
  viewMode: TViewMode;
}

interface IGitLogResponse {
  isGitRepo: boolean;
  head?: string;
  branch?: string;
  upstreamHash?: string | null;
  commits?: ICommitLogEntry[];
}

interface ICommitDetail {
  commit: {
    hash: string;
    shortHash: string;
    subject: string;
    body: string;
    author: string;
    email: string;
    timestamp: number;
    parents: string[];
  };
  diff: string;
}

const PAGE_SIZE = 50;

const DiffHistoryView = ({ sessionName, refreshToken, viewMode }: IDiffHistoryViewProps) => {
  const t = useTranslations('diff');

  const [commits, setCommits] = useState<ICommitLogEntry[]>([]);
  const [upstreamHash, setUpstreamHash] = useState<string | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);

  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [detail, setDetail] = useState<ICommitDetail | null>(null);
  // later_diff_denied_folders: the commit's answer read as the local diff's is (diffAnswerView); a 404 stays not found.
  const [detailView, setDetailView] = useState<TDiffAnswerView>({ kind: 'read', withheld: false });
  const [detailRetry, setDetailRetry] = useState(0);
  const [detailLoading, setDetailLoading] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  const fetchPage = useCallback(async (skip: number, signal: AbortSignal): Promise<IGitLogResponse | null> => {
    const res = await fetch(
      `/api/layout/git-log?session=${sessionName}&limit=${PAGE_SIZE}&skip=${skip}`,
      { signal },
    );
    if (!res.ok) return null;
    return res.json();
  }, [sessionName]);

  useEffect(() => {
    const controller = new AbortController();
    setInitialLoading(true);
    fetchPage(0, controller.signal)
      .then((json) => {
        if (controller.signal.aborted) return;
        if (!json) {
          setCommits([]);
          setUpstreamHash(null);
          setHasMore(false);
          return;
        }
        const list = json.commits ?? [];
        setCommits(list);
        setUpstreamHash(json.upstreamHash ?? null);
        setHasMore(list.length >= PAGE_SIZE);
      })
      .catch((err) => {
        if ((err as Error).name !== 'AbortError') {
          setCommits([]);
          setHasMore(false);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setInitialLoading(false);
      });
    return () => controller.abort();
  }, [fetchPage, refreshToken]);

  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore || initialLoading) return;
    setLoadingMore(true);
    const controller = new AbortController();
    try {
      const json = await fetchPage(commits.length, controller.signal);
      if (controller.signal.aborted) return;
      if (!json) {
        setHasMore(false);
        return;
      }
      const next = json.commits ?? [];
      setCommits((prev) => [...prev, ...next]);
      setHasMore(next.length >= PAGE_SIZE);
    } catch (err) {
      if ((err as Error).name !== 'AbortError') setHasMore(false);
    } finally {
      setLoadingMore(false);
    }
  }, [commits.length, fetchPage, hasMore, initialLoading, loadingMore]);

  useEffect(() => {
    const root = scrollRef.current;
    const target = sentinelRef.current;
    if (!root || !target) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) loadMore();
      },
      { root, rootMargin: '200px' },
    );
    io.observe(target);
    return () => io.disconnect();
  }, [loadMore]);

  useEffect(() => {
    if (!selectedHash) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    setDetailLoading(true);
    fetch(`/api/layout/commit-diff?session=${sessionName}&hash=${selectedHash}`, { signal: controller.signal })
      .then(async (res) => {
        if (res.status === 404) return { view: { kind: 'read', withheld: false } as TDiffAnswerView, json: null };
        const json: unknown = res.ok ? await res.json() : null;
        return { view: diffAnswerView(res.ok, json), json: res.ok ? (json as ICommitDetail) : null };
      })
      .then(({ view, json }) => {
        if (controller.signal.aborted) return;
        setDetailView(view);
        setDetail(view.kind === 'read-failed' ? null : json);
      })
      .catch((err) => {
        if ((err as Error).name !== 'AbortError') {
          setDetailView({ kind: 'read-failed' });
          setDetail(null);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setDetailLoading(false);
      });
    return () => controller.abort();
  }, [sessionName, selectedHash, refreshToken, detailRetry]);

  const aheadHashes = useMemo(() => {
    if (!upstreamHash) return new Set<string>();
    const set = new Set<string>();
    for (const c of commits) {
      if (c.hash === upstreamHash) break;
      set.add(c.hash);
    }
    return set;
  }, [commits, upstreamHash]);

  return (
    <div className="relative h-full">
      {selectedHash && (
        <div className="absolute inset-0 z-10 flex flex-col bg-card">
          <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
            <button
              type="button"
              onClick={() => setSelectedHash(null)}
              className="flex h-6 items-center gap-1 rounded px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
              title={t('back')}
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              {t('back')}
            </button>

            {detail && (
              <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px]">
                <span className="shrink-0 font-mono text-ui-purple">{detail.commit.shortHash}</span>
                <span className="shrink-0 text-muted-foreground">·</span>
                <span className="truncate text-foreground" title={detail.commit.subject}>
                  {detail.commit.subject}
                </span>
                <span className="shrink-0 text-muted-foreground">·</span>
                <span className="shrink-0 text-muted-foreground" title={detail.commit.email}>
                  {detail.commit.author}
                </span>
                <span className="shrink-0 text-muted-foreground">·</span>
                <span
                  className="shrink-0 tabular-nums text-muted-foreground"
                  title={absoluteTime(detail.commit.timestamp)}
                >
                  {compactFromNow(detail.commit.timestamp)}
                </span>
              </div>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-auto">
            {detailLoading && !detail ? (
              <div className="flex h-full items-center justify-center">
                <Spinner className="h-5 w-5 text-muted-foreground" />
              </div>
            ) : detailView.kind === 'read-failed' ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                <span>{t('diffReadFailed')}</span>
                <Button variant="outline" size="sm" onClick={() => setDetailRetry((n) => n + 1)}>{t('fileRetry')}</Button>
              </div>
            ) : detailView.kind === 'refused' ? (
              <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
                {t(detailView.key)}
              </div>
            ) : detail ? (
              <>
                {detailView.withheld && <div className="px-3 pt-2 text-[11px] text-muted-foreground">{t('diffWithheld')}</div>}
                {detail.diff ? (
                  <DiffFileList
                    diff={detail.diff}
                    viewMode={viewMode}
                    sessionName={sessionName}
                    oldRef={detail.commit.parents[0] ?? 'HEAD'}
                    newRef={detail.commit.hash}
                  />
                ) : (
                  <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                    {t('noChanges')}
                  </div>
                )}
              </>
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                {t('commitNotFound')}
              </div>
            )}
          </div>
        </div>
      )}

      <div ref={scrollRef} className="h-full overflow-auto">
        {initialLoading ? (
          <div className="flex h-full items-center justify-center">
            <Spinner className="h-5 w-5 text-muted-foreground" />
          </div>
        ) : commits.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <div className="flex flex-col items-center gap-3 text-muted-foreground">
              <GitBranch className="h-10 w-10 opacity-20" />
              <span className="text-sm">{t('noCommits')}</span>
            </div>
          </div>
        ) : (
          <>
            <div className="flex flex-col px-2 py-1 font-mono text-xs">
              {commits.map((c, i) => {
                const isHead = i === 0;
                const isAhead = aheadHashes.has(c.hash);
                const isLast = i === commits.length - 1;
                return (
                  <button
                    type="button"
                    key={c.hash}
                    onClick={() => setSelectedHash(c.hash)}
                    className="group relative flex items-start gap-2 rounded px-2 py-1 text-left hover:bg-accent/40"
                  >
                    <div className="relative flex w-4 shrink-0 flex-col items-center">
                      {c.isMerge ? (
                        <GitMerge
                          className={cn(
                            'mt-[3px] h-3 w-3',
                            isAhead ? 'text-ui-blue' : 'text-foreground/70',
                          )}
                        />
                      ) : (
                        <span
                          className={cn(
                            'mt-[6px] h-1.5 w-1.5 rounded-full',
                            isAhead ? 'bg-ui-blue' : 'bg-foreground/50',
                          )}
                        />
                      )}
                      {!isLast && (
                        <span className="mt-[2px] flex-1 border-l border-border" />
                      )}
                    </div>

                    <div className="flex min-w-0 flex-1 items-baseline gap-2">
                      <span className="shrink-0 text-ui-purple">{c.shortHash}</span>
                      <span className="min-w-0 flex-1 truncate text-foreground" title={c.subject}>
                        {c.subject}
                      </span>
                      {isHead && (
                        <span className="shrink-0 rounded bg-accent px-1 text-[10px] text-foreground">
                          HEAD
                        </span>
                      )}
                      {isAhead && !isHead && (
                        <span className="shrink-0 rounded bg-ui-blue/15 px-1 text-[10px] text-ui-blue">
                          {t('ahead')}
                        </span>
                      )}
                      <span
                        className="w-8 shrink-0 text-right tabular-nums text-muted-foreground"
                        title={absoluteTime(c.timestamp)}
                      >
                        {compactFromNow(c.timestamp)}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {hasMore && (
              <div
                ref={sentinelRef}
                className="flex h-10 items-center justify-center text-muted-foreground"
              >
                {loadingMore && <Spinner className="h-4 w-4" />}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};

export default DiffHistoryView;
