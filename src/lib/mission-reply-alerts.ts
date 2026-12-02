import { alertFor, isOrchestratorTab, type TAlertDraft } from '@/lib/alert-policy';
import { attentionAlertDeps, type IAttentionAlertDeps } from '@/lib/attention-alerts';
import { createLogger } from '@/lib/logger';
import type { IMissionComment } from '@/types/mission-control';
import type { TAlertProviderId } from '@/types/status';

// `mission-reply` alerts (ADR-0051 §4): one device alert per new agent reply on a Mission Control item, through the
// same alert and push path as `attention-opened`. The alert carries `itemId`, the item's title as its title, and the
// reply's first line as its body. An owner comment, and a replayed agent comment, send nothing.

const log = createLogger('mission-reply-alerts');

export interface IMissionReplyAlertInput {
  item: { id: string; workspaceId: string; title: string };
  comment: Pick<IMissionComment, 'author' | 'text' | 'createdAt'>;
  /** False when the comment was a replay of an earlier submission: it alerted then. */
  created: boolean;
  /** The replying tab, when the CLI token names one; else the workspace's orchestrator names the alert. */
  tabId: string | null;
}

/** Send the alert for one new agent reply; null when the comment does not alert. */
export const dispatchMissionReplyAlert = async (input: IMissionReplyAlertInput, deps: IAttentionAlertDeps): Promise<TAlertDraft | null> => {
  if (!input.created || input.comment.author !== 'agent') return null;
  const workspace = await deps.workspace(input.item.workspaceId).catch(() => null);
  const tabId = input.tabId ?? workspace?.orchestration?.orchestratorTabId ?? '';
  const tab = tabId ? await deps.findTab(input.item.workspaceId, tabId).catch(() => null) : null;
  const providerId = tab ? await deps.providerOf(tab).catch((): TAlertProviderId => 'claude') : 'claude';
  const draft = alertFor({
    kind: 'mission-reply',
    tabId,
    workspaceId: input.item.workspaceId,
    workspaceName: workspace?.name ?? '',
    tabName: tab?.name ?? '',
    providerId,
    isOrchestrator: tabId ? isOrchestratorTab({ id: tabId }, workspace) : false,
    at: input.comment.createdAt,
    itemId: input.item.id,
    itemTitle: input.item.title,
    replyText: input.comment.text,
  });
  await deps.dispatch(draft, { workspaceDir: workspace?.directories[0] ?? null });
  return draft;
};

/** Called without await from the CLI comment route: the reply's answer never waits on a notification channel. */
export const alertMissionReply = (input: IMissionReplyAlertInput, deps: IAttentionAlertDeps = attentionAlertDeps()): Promise<TAlertDraft | null> =>
  dispatchMissionReplyAlert(input, deps).catch((error) => {
    log.warn(`mission-reply alert failed for ${input.item.workspaceId}/${input.item.id}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
