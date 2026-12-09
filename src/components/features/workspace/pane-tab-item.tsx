import { toast } from 'sonner';
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from '@/components/ui/alert-dialog';
import { useState, useRef, useEffect } from 'react';
import type { ReactNode } from 'react';
import { X, Globe, GitCompareArrows, History, Crown, RotateCcw, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import ClaudeCodeIcon from '@/components/icons/claude-code-icon';
import OpenAIIcon from '@/components/icons/openai-icon';
import GrokIcon from '@/components/icons/grok-icon';
import AgyIcon from '@/components/icons/agy-icon';
import { isAgentPanelType } from '@/lib/agent-panel-types';
import ProcessIcon from '@/components/icons/process-icon';
import { cn } from '@/lib/utils';
import type { ITab } from '@/types/terminal';
import TabStatusIndicator from '@/components/features/workspace/tab-status-indicator';
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
} from '@/components/ui/context-menu';
import { useLayoutStore } from '@/hooks/use-layout';
import useWorkspaceStore from '@/hooks/use-workspace-store';
import { patchWorkspaceOrchestration } from '@/lib/orchestration-client';
import GrantBadge from '@/components/features/workspace/grant-badge';
import { requestTabRestart } from '@/lib/tab-restart-client';
import { forgetPendingRestart } from '@/lib/waiting-agent-restarts';

interface IPaneTabItemProps {
  tab: ITab;
  isActive: boolean;
  isDragging: boolean;
  dropSide: 'left' | 'right' | null;
  displayTitle?: string;
  currentProcess?: string;
  modeSwitcher?: ReactNode;
  onSwitch: () => void;
  onDelete: () => void;
  onRename: (name: string) => void;
  onFocusPane: () => void;
  onDragStart: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
}

const PaneTabItem = ({
  tab,
  isActive,
  isDragging,
  dropSide,
  displayTitle,
  currentProcess,
  modeSwitcher,
  onSwitch,
  onDelete,
  onRename,
  onFocusPane,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
}: IPaneTabItemProps) => {
  const t = useTranslations('terminal');
  const to = useTranslations('orchestration');
  const wsId = useLayoutStore((s) => s.workspaceId);
  const orchestration = useWorkspaceStore((s) => s.workspaces.find((w) => w.id === wsId)?.orchestration);
  const isAgentTab = isAgentPanelType(tab.panelType);
  const isOrchestrator = !!orchestration?.enabled && orchestration.orchestratorTabId === tab.id;
  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState('');
  const [replacement, setReplacement] = useState<{ incumbent: string; revision: number } | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [busyRestart, setBusyRestart] = useState<{ clear: boolean } | null>(null);
  const canRestart = isAgentTab || !tab.panelType || tab.panelType === 'terminal';
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isEditing) {
      requestAnimationFrame(() => inputRef.current?.select());
    }
  }, [isEditing]);

  const startEditing = () => {
    setIsEditing(true);
    setEditName(tab.name);
  };

  const confirmRename = () => {
    const trimmed = editName.trim();
    setIsEditing(false);
    if (trimmed !== tab.name) {
      onRename(trimmed);
    }
  };

  const typeDisplayName = tab.panelType === 'agent-sessions' ? t('sessionList') : '';
  const displayName = tab.name || typeDisplayName || displayTitle || '';

  const applyDesignation = async (revision: number, replace: boolean) => {
    if (!wsId) return;
    try {
      await patchWorkspaceOrchestration(wsId, isOrchestrator && !replace
        ? { enabled: false, orchestratorTabId: null } : { enabled: true, orchestratorTabId: tab.id },
      { expectedRevision: revision, mode: replace ? 'replace' : 'update' });
    } catch (error) { toast.error(error instanceof Error ? error.message : 'Unable to change orchestration'); }
  };
  const handleToggleOrchestrator = () => {
    const revision = orchestration?.revision ?? 0;
    if (orchestration?.orchestratorTabId && orchestration.orchestratorTabId !== tab.id) {
      setReplacement({ incumbent: orchestration.orchestratorTabId, revision });
    } else void applyDesignation(revision, false);
  };

  const runRestart = async (clear: boolean, interrupt = false) => {
    if (!wsId || restarting) return;
    setRestarting(true);
    const outcome = await requestTabRestart(wsId, tab.id, { clear, interrupt });
    setRestarting(false);
    if (outcome.ok) {
      // The pane may show another tab: then no terminal of this one closes with 4002 (#195 r3 (1)).
      forgetPendingRestart(tab.id);
      toast.success(outcome.answer.resumed ? t('tabRestarted') : t('tabRestartedFresh'));
    } else if (outcome.code === 'tab-busy') {
      setBusyRestart({ clear });
    } else {
      toast.error(outcome.message);
    }
  };

  const tabEl = (
    <div
      data-tab-id={tab.id}
      role="tab"
      aria-selected={isActive}
      aria-busy={restarting}
      tabIndex={isActive ? 0 : -1}
      className={cn(
        'group relative flex min-w-[104px] max-w-[170px] cursor-pointer items-center gap-1 border-b-2 px-2 text-xs select-none',
        isActive && modeSwitcher && 'min-w-[136px] max-w-[210px] pr-1',
        isActive
          ? 'border-b-accent-color bg-secondary text-foreground'
          : 'border-b-transparent text-muted-foreground hover:bg-accent hover:text-foreground',
        isDragging && 'opacity-30',
      )}
      onClick={() => {
        if (!isEditing && !isActive) onSwitch();
        onFocusPane();
      }}
      onDoubleClick={startEditing}
      draggable={!isEditing}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
    >
      {dropSide === 'left' && (
        <div className="absolute top-1 bottom-1 left-0 w-0.5 bg-ui-blue" />
      )}

      {isEditing ? (
        <input
          ref={inputRef}
          className="w-full min-w-0 border-b border-accent-color bg-transparent text-xs text-foreground outline-none"
          value={editName}
          onChange={(e) => setEditName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') confirmRename();
            if (e.key === 'Escape') setIsEditing(false);
          }}
          onBlur={confirmRename}
          onClick={(e) => e.stopPropagation()}
        />
      ) : (
        <>
          {restarting ? (
            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-muted-foreground" aria-label={t('restartingTab')} />
          ) : (
            <TabStatusIndicator tabId={tab.id} panelType={tab.panelType} />
          )}
          {isOrchestrator && (
            <Crown className="h-3 w-3 shrink-0 text-ui-amber" aria-label={to('orchestratorBadge')} />
          )}
          <GrantBadge workspaceId={wsId} tabId={tab.id} />
          {tab.panelType === 'claude-code' ? (
            <ClaudeCodeIcon className="mx-0.5 h-3 w-3 shrink-0" />
          ) : tab.panelType === 'codex-cli' ? (
            <OpenAIIcon className="mx-0.5 h-3 w-3 shrink-0 text-foreground" aria-label="Codex" />
          ) : tab.panelType === 'grok-cli' ? (
            <GrokIcon className="mx-0.5 h-3 w-3 shrink-0 text-foreground" aria-label="Grok" />
          ) : tab.panelType === 'agy-cli' ? (
            <AgyIcon className="mx-0.5 h-3 w-3 shrink-0 text-foreground" aria-label="Antigravity" />
          ) : tab.panelType === 'web-browser' ? (
            <Globe className="mx-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
          ) : tab.panelType === 'diff' ? (
            <GitCompareArrows className="mx-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
          ) : tab.panelType === 'agent-sessions' ? (
            <History className="mx-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
          ) : (
            <ProcessIcon
              process={currentProcess ?? displayTitle}
              className="mx-0.5 h-3 w-3 shrink-0 text-muted-foreground"
            />
          )}
          <span
            className={cn(
              'mr-1 min-w-0 truncate',
              displayName ? 'opacity-100' : 'opacity-0',
            )}
          >
            {displayName}
          </span>
          {isActive && modeSwitcher}
        </>
      )}

      <button
        className={cn(
          '-mr-0.5 flex h-6 w-6 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground',
          isActive ? 'visible' : 'invisible group-hover:visible',
        )}
        onClick={(e) => {
          e.stopPropagation();
          onDelete();
        }}
        aria-label={t('closeTabLabel')}
      >
        <X className="h-3 w-3" />
      </button>

      {dropSide === 'right' && (
        <div className="absolute top-1 right-0 bottom-1 w-0.5 bg-ui-blue" />
      )}
    </div>
  );

  if (!canRestart) return tabEl;

  return (
    <>
    <ContextMenu>
      <ContextMenuTrigger render={tabEl} />
      <ContextMenuContent>
        {isAgentTab && (
          <ContextMenuItem onClick={handleToggleOrchestrator}>
            <Crown className="mr-2 h-3.5 w-3.5" />
            {isOrchestrator ? to('unsetOrchestrator') : to('setAsOrchestrator')}
          </ContextMenuItem>
        )}
        <ContextMenuItem disabled={restarting} onClick={() => void runRestart(false)}>
          <RotateCcw className="mr-2 h-3.5 w-3.5" />
          {t('restartTab')}
        </ContextMenuItem>
        {isAgentTab && (
          <ContextMenuItem disabled={restarting} onClick={() => void runRestart(true)}>
            <RotateCcw className="mr-2 h-3.5 w-3.5" />
            {t('restartTabFresh')}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
    <AlertDialog open={replacement !== null} onOpenChange={(open) => { if (!open) setReplacement(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Replace the coordinator?</AlertDialogTitle>
          <AlertDialogDescription>Current coordinator: {replacement?.incumbent}. Its runtime may be live or unknown. Replacing it leaves its process running.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => { if (replacement) void applyDesignation(replacement.revision, true); setReplacement(null); }}>Replace coordinator</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <AlertDialog open={busyRestart !== null} onOpenChange={(open) => { if (!open) setBusyRestart(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>The tab is mid-turn</AlertDialogTitle>
          <AlertDialogDescription>Restarting it now abandons the current turn. The audit log records the abandoned turn.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => { if (busyRestart) void runRestart(busyRestart.clear, true); setBusyRestart(null); }}>Interrupt and restart</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </>
  );
};

export default PaneTabItem;
