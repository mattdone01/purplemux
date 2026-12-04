import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTheme } from 'next-themes';
import { useTranslations } from 'next-intl';
import { ChevronDown, ChevronRight, FileText } from 'lucide-react';
import { DiffView, DiffModeEnum, getLang } from '@git-diff-view/react';
import { parseMultiFileDiff, getDisplayName, buildFileDiffString, type IGitDiffFile } from '@/lib/parse-git-diff';
import {
  errorCodeOf,
  fileCardKey,
  fileContentQuery,
  fileContentView,
  type IFileContentAnswer,
  type IFileContentNoteLine,
  type IFileContentView,
} from '@/lib/file-content-view';
import useConfigStore from '@/hooks/use-config-store';
import useIsMobile from '@/hooks/use-is-mobile';

type TViewMode = 'split' | 'unified';

interface IDiffFileListProps {
  diff: string;
  viewMode: TViewMode;
  sessionName: string;
  oldRef?: string;
  newRef?: string;
  /**
   * Reads the diff again: the action for a file that is not in its worktree or ref now, or that changed after the diff.
   * The card does not ask again itself: a new diff that names other blobs or counts is a new card (fileCardKey), which
   * asks once; a diff that reads the same keeps the card and its answer (#222 r1 (3)). Absent: no such button.
   */
  onRefreshDiff?: () => void;
  /**
   * The panel's count of explicit refreshes (#222 r2 (3)), part of each card's key: it moves with the new diff, so a Refresh
   * makes new cards that read their files again. Absent: 0.
   */
  refreshToken?: number;
}

const DIFF_FONT_SIZE: Record<string, number> = {
  normal: 11,
  large: 13,
  'x-large': 15,
};

const DiffFileList = ({ diff, viewMode, sessionName, oldRef = 'HEAD', newRef = 'WORKTREE', onRefreshDiff, refreshToken = 0 }: IDiffFileListProps) => {
  const { resolvedTheme } = useTheme();
  const theme: 'light' | 'dark' = resolvedTheme === 'light' ? 'light' : 'dark';
  const isMobile = useIsMobile();
  const fontSize = useConfigStore((s) => s.fontSize);
  const diffFontSize = DIFF_FONT_SIZE[fontSize] ?? DIFF_FONT_SIZE.normal;

  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

  const toggle = useCallback((key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const files = useMemo(() => {
    if (!diff) return [];
    return parseMultiFileDiff(diff).map((f, i) => {
      const displayName = getDisplayName(f);
      return {
        key: `${displayName}#${i}`,
        source: f,
        displayName,
      };
    });
  }, [diff]);

  const totals = useMemo(() => {
    let add = 0;
    let del = 0;
    for (const f of files) {
      add += f.source.additions;
      del += f.source.deletions;
    }
    return { files: files.length, add, del };
  }, [files]);

  const effectiveMode: TViewMode = isMobile ? 'unified' : viewMode;

  if (files.length === 0) return null;

  return (
    <div className="flex flex-col gap-2 p-2 text-xs">
      <div className="flex items-center gap-3 px-1 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1">
          <FileText className="h-3 w-3" />
          {totals.files}
        </span>
        {totals.add > 0 && <span className="text-ui-teal">+{totals.add}</span>}
        {totals.del > 0 && <span className="text-ui-red">-{totals.del}</span>}
      </div>

      {files.map((f) => {
        return (
          <FileDiffCard
            key={fileCardKey(f.key, f.source, refreshToken)}
            file={f.source}
            displayName={f.displayName}
            isCollapsed={collapsed.has(f.key)}
            onToggle={() => toggle(f.key)}
            sessionName={sessionName}
            oldRef={oldRef}
            newRef={newRef}
            viewMode={effectiveMode}
            theme={theme}
            isMobile={isMobile}
            diffFontSize={diffFontSize}
            onRefreshDiff={onRefreshDiff}
          />
        );
      })}
    </div>
  );
};

interface IFileDiffCardProps {
  file: IGitDiffFile;
  displayName: string;
  isCollapsed: boolean;
  onToggle: () => void;
  sessionName: string;
  oldRef: string;
  newRef: string;
  viewMode: TViewMode;
  theme: 'light' | 'dark';
  isMobile: boolean;
  diffFontSize: number;
  onRefreshDiff?: () => void;
}

/** One line of the note, in the face's words: the side's name, then its reason (never a code or git's words). */
const NoteLine = ({ line }: { line: IFileContentNoteLine }) => {
  const t = useTranslations('diff');
  const side = line.side === null ? null : line.side === 'worktree' ? t('fileSideWorktree') : line.side.ref;
  return (
    <li className="break-words">
      {side !== null && <span className="font-mono">{side}: </span>}
      {t(line.key, line.values)}
    </li>
  );
};

interface IFileContentNoteProps {
  note: NonNullable<IFileContentView['note']>;
  action: IFileContentView['action'];
  onRetry: () => void;
  /** Absent (the history view): a note whose action is a refresh shows no button. */
  onRefreshDiff?: () => void;
}

/** Why the whole file is not shown: a heading, a line per side or for the request, and the one action that can help. */
export const FileContentNote = ({ note, action, onRetry, onRefreshDiff }: IFileContentNoteProps) => {
  const t = useTranslations('diff');
  const button = action === 'retry' ? { label: t('fileRetry'), onClick: onRetry }
    : action === 'refresh' && onRefreshDiff ? { label: t('fileRefreshDiff'), onClick: onRefreshDiff }
      : null;
  return (
    <div role="status" data-testid="file-content-note" className="flex items-start gap-2 border-b border-border px-3 py-1 text-[11px] text-muted-foreground">
      <div className="min-w-0">
        <span>{t(note.heading)}</span>
        <ul>
          {note.lines.map((line, i) => <NoteLine key={i} line={line} />)}
        </ul>
      </div>
      {button && (
        <button
          type="button"
          data-testid="file-content-action"
          onClick={button.onClick}
          className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-foreground hover:bg-accent"
        >
          {button.label}
        </button>
      )}
    </div>
  );
};

const FileDiffCard = ({
  file,
  displayName,
  isCollapsed,
  onToggle,
  sessionName,
  oldRef,
  newRef,
  viewMode,
  theme,
  isMobile,
  diffFontSize,
  onRefreshDiff,
}: IFileDiffCardProps) => {
  const renderable = !file.isBinary && file.hunks.length > 0;
  const lang = getLang(displayName);

  const [view, setView] = useState<IFileContentView | null>(null);
  const [fetched, setFetched] = useState(false);
  const content = view?.content ?? null;

  // Each side's path and the blob id the diff named for it (later_diff_blob_ids). The ids are part of the card's key
  // (fileCardKey), so a diff that names other blobs is a new card, and this card asks once.
  const query = fileContentQuery(file, sessionName, oldRef, newRef)?.toString() ?? null;

  useEffect(() => {
    if (isCollapsed || fetched || !renderable) return;
    if (query === null) return;

    const controller = new AbortController();
    fetch(`/api/layout/file-content?${query}`, { signal: controller.signal })
      .then(async (res) => {
        // A failed request's body names its code beside its error text; a body that does not parse names none.
        const outcome = res.ok
          ? { kind: 'answer' as const, answer: (await res.json()) as IFileContentAnswer }
          : { kind: 'http' as const, status: res.status, code: errorCodeOf(await res.json().catch(() => null)) };
        setFetched(true);
        setView(fileContentView(outcome, oldRef, newRef));
      })
      .catch((err) => {
        if ((err as Error).name === 'AbortError') return;
        setFetched(true);
        setView(fileContentView({ kind: 'network' }, oldRef, newRef));
      });

    return () => controller.abort();
  }, [isCollapsed, fetched, renderable, query, oldRef, newRef]);

  const data = useMemo(() => {
    if (!renderable) return null;
    return {
      oldFile: {
        fileName: file.oldName,
        fileLang: lang,
        content: content?.oldContent,
      },
      newFile: {
        fileName: file.newName,
        fileLang: lang,
        content: content?.newContent,
      },
      hunks: [buildFileDiffString(file)],
    };
  }, [renderable, file, lang, content]);

  return (
    <div className="overflow-hidden rounded border border-border bg-card">
      <button
        type="button"
        onClick={onToggle}
        className="sticky top-0 z-10 flex w-full items-center gap-2 border-b border-border bg-secondary px-3 py-1.5 text-left hover:bg-accent"
      >
        {isCollapsed
          ? <ChevronRight className="h-3 w-3 shrink-0 text-muted-foreground" />
          : <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />}
        <span className="truncate font-mono text-xs text-foreground">{displayName}</span>
        {file.isNew && <span className="rounded bg-ui-teal/15 px-1 text-[10px] text-ui-teal">NEW</span>}
        {file.isDeleted && <span className="rounded bg-ui-red/15 px-1 text-[10px] text-ui-red">DEL</span>}
        {file.isRenamed && <span className="rounded bg-ui-blue/15 px-1 text-[10px] text-ui-blue">RENAME</span>}
        <span className="ml-auto flex items-center gap-2 text-[11px]">
          {file.additions > 0 && <span className="text-ui-teal">+{file.additions}</span>}
          {file.deletions > 0 && <span className="text-ui-red">-{file.deletions}</span>}
        </span>
      </button>
      {!isCollapsed && view?.note && (
        <FileContentNote
          note={view.note}
          action={view.action}
          onRetry={() => { setView(null); setFetched(false); }}
          onRefreshDiff={onRefreshDiff}
        />
      )}
      {!isCollapsed && (
        data ? (
          <DiffView
            data={data}
            diffViewMode={viewMode === 'unified' ? DiffModeEnum.Unified : DiffModeEnum.Split}
            diffViewTheme={theme}
            diffViewHighlight
            diffViewWrap={isMobile}
            diffViewFontSize={diffFontSize}
          />
        ) : (
          <div className="px-3 py-2 text-muted-foreground">
            {file.isBinary ? 'Binary file' : 'No diff content'}
          </div>
        )
      )}
    </div>
  );
};

export default DiffFileList;
