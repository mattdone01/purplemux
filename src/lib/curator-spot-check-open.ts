import type { TCuratorLabelTask } from '@/types/curator';
import { CURATOR_SPOT_CHECK_EVENT_PREFIX } from '@/lib/mission-control-validation';
import type { IMissionOpenRunBinding } from '@/lib/mission-control-store';

// The curator spot-check item (ADR-0038; story 16 consult), opened by the server (review G1 r1, finding 5). The CLI
// used to post the server's draft through the events route as the asking tab's own event, so in block mode the owner
// gate refused it (no owner chat, no ownerItem). The server now opens the item from its own draft under its own event
// prefix, as the other server producers do: the exemption is the route, and no tab can pass it for another item.

/** The run's attention.opened at revision 0 (a new item), with the owner review that makes it visible. */
export const spotCheckEvent = (input: {
  draft: { itemId: string; question: Record<string, unknown> };
  run: { runId: string; bindingGeneration: number; tabId: string };
  workspaceId: string;
  task: TCuratorLabelTask;
  now: number;
}) => ({
  type: 'attention.opened' as const,
  eventId: `${CURATOR_SPOT_CHECK_EVENT_PREFIX}${input.draft.itemId}`,
  schemaVersion: 1 as const,
  workspaceId: input.workspaceId,
  runId: input.run.runId,
  expectedRevision: 0,
  producerAt: input.now,
  bindingGeneration: input.run.bindingGeneration,
  payload: {
    itemId: input.draft.itemId,
    ...input.draft.question,
    humanReview: {
      humanNeed: 'decision' as const,
      humanReason: input.task === 'classify-owner-message'
        ? 'Only the owner can say whether these labels of their own messages are right.'
        : 'Only the owner can say whether these asks were really covered by the standing order.',
      handling: `The curator gate reads this answer before ${input.task} may route.`,
      reviewerTabId: input.run.tabId,
    },
  },
});

export class SpotCheckRunRefusal extends Error {}

/** The one bound run the item opens on: `runId` when given, else the workspace's only bound run. */
export const spotCheckRun = (runs: readonly IMissionOpenRunBinding[], workspaceId: string, runId?: string): IMissionOpenRunBinding => {
  const run = runId ? runs.find((r) => r.runId === runId) : runs.length === 1 ? runs[0] : undefined;
  if (!run) {
    throw new SpotCheckRunRefusal(`--run must name one bound run of ${workspaceId}: ${runs.map((r) => r.runId).join(', ') || 'none is bound'}`);
  }
  return run;
};

export interface ISpotCheckOpenDeps {
  openRuns: (workspaceId: string) => IMissionOpenRunBinding[];
  draft: (task: TCuratorLabelTask, workspaceId: string, now: number) => Promise<{
    itemId: string; question: Record<string, unknown>; perClass: Record<string, number>; skippedSecret: number;
  }>;
  apply: (workspaceId: string, events: unknown[], options: { serverPrefix: string }) => Promise<unknown>;
  commit: (task: TCuratorLabelTask, workspaceId: string, itemId: string) => Promise<unknown>;
  now: () => number;
}

/** Draw, open as the server, then record the number map: what `purplemux curator spot-check open` asks for. */
export const openSpotCheckItem = async (deps: ISpotCheckOpenDeps, task: TCuratorLabelTask, workspaceId: string, runId?: string) => {
  const run = spotCheckRun(deps.openRuns(workspaceId), workspaceId, runId);
  const now = deps.now();
  const draft = await deps.draft(task, workspaceId, now);
  const event = spotCheckEvent({
    draft, run: { runId: run.runId, bindingGeneration: run.binding.generation, tabId: run.binding.tabId }, workspaceId, task, now,
  });
  const posted = await deps.apply(workspaceId, [event], { serverPrefix: CURATOR_SPOT_CHECK_EVENT_PREFIX });
  const committed = await deps.commit(task, workspaceId, draft.itemId);
  return { itemId: draft.itemId, runId: run.runId, perClass: draft.perClass, skippedSecret: draft.skippedSecret, posted, committed };
};

export const spotCheckOpenDeps = async (): Promise<ISpotCheckOpenDeps> => {
  const { getMissionControlStore } = await import('@/lib/mission-control-store');
  return {
    openRuns: (workspaceId) => getMissionControlStore().listOpenRunBindings(workspaceId),
    draft: async (task, workspaceId, now) => (await import('@/lib/curator-service')).draftSpotCheck(task, workspaceId, now),
    // No opener: the item is the server's (as a standing-order proposal is), so the asking tab's own NEEDS-DECISION
    // and `mc ask` items stay its own.
    apply: async (workspaceId, events, options) => (await import('@/lib/mission-control-events')).applyMissionEventBatch(workspaceId, events, null, options),
    commit: async (task, workspaceId, itemId) => (await import('@/lib/curator-service')).commitSpotCheck(task, workspaceId, itemId),
    now: () => Date.now(),
  };
};
