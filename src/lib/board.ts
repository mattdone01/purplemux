import { STUCK_LIMIT } from '@/lib/constraint';
import { FINDER_STALE_MS, readFinderResult } from '@/lib/constraint-tick';
import { createLogger } from '@/lib/logger';
import type { IMissionWatchAnswer } from '@/lib/mission-control-store';
import type { IBoard, IBoardNeedsYou, IBoardReceiptRow, IBoardReceipts } from '@/types/constraint';
import type { ICuratorBoard } from '@/types/curator';
import type { ILedgerExperiment } from '@/types/ledger';

const log = createLogger('board');

type TOpenItem = Omit<IBoardNeedsYou, 'blocked'>;

const readOpenItems = async (workspaceId: string): Promise<TOpenItem[] | null> => {
  try {
    return (await import('@/lib/mission-control-store')).getMissionControlStore().openItemTitles(workspaceId);
  } catch (err) {
    log.warn({ workspaceId }, `board: Mission Control unreadable (${err instanceof Error ? err.message : String(err)})`);
    return null;
  }
};

/**
 * The board's receipt lines (mc-receipts §2, the shape R3 reads): the workspace's owner answers not received over
 * 2 min (oldest answer first), received and not done over 24 h (oldest receipt first), and the count of live pins.
 * Pure. An orphaned answer (design §8) is in none of them: it has no live workspace, so no board of its own.
 */
export const boardReceipts = (all: readonly IMissionWatchAnswer[], workspaceId: string): IBoardReceipts => {
  const row = (answer: IMissionWatchAnswer): IBoardReceiptRow => ({
    itemId: answer.itemId,
    answerId: answer.answerId,
    title: answer.title,
    answeredAt: answer.receipt.answeredAt,
    receivedAt: answer.receipt.receivedAt,
    state: answer.receipt.state,
  });
  const owners = all.filter((answer) => answer.owner && answer.workspaceId === workspaceId);
  const notReceived = owners.filter((answer) => answer.receipt.state === 'late' || answer.receipt.state === 'no-receiver')
    .sort((a, b) => a.receipt.answeredAt - b.receipt.answeredAt).map(row);
  const overdue = owners.filter((answer) => answer.receipt.state === 'overdue' || answer.receipt.state === 'pin-ended')
    .sort((a, b) => (a.receipt.receivedAt as number) - (b.receipt.receivedAt as number)).map(row);
  const pinned = owners.filter((answer) => answer.receipt.state === 'pinned').length;
  return { notReceived, overdue, pinned, counts: { notReceived: notReceived.length, overdue: overdue.length, pinned } };
};

const readReceipts = async (workspaceId: string, now: number): Promise<IBoardReceipts | null> => {
  try {
    const view = await (await import('@/lib/mission-receivers')).readReceiverView();
    const answers = (await import('@/lib/mission-control-store')).getMissionControlStore().watchAnswers(now, view);
    return boardReceipts(answers, workspaceId);
  } catch (err) {
    log.warn({ workspaceId }, `board: receipts unreadable (${err instanceof Error ? err.message : String(err)})`);
    return null;
  }
};

/** Experiments with no verdict yet (ADR-HFL-03); null when the ledger cannot be read. */
const readExperiments = async (workspaceId: string): Promise<ILedgerExperiment[] | null> => {
  try {
    return (await import('@/lib/ledger-store')).getLedgerStore().experiments(workspaceId).filter((experiment) => experiment.verdict === null);
  } catch (err) {
    log.warn({ workspaceId }, `board: experiments unreadable (${err instanceof Error ? err.message : String(err)})`);
    return null;
  }
};

const readCurator = async (workspaceId: string, now: number): Promise<ICuratorBoard | null> => {
  try {
    return await (await import('@/lib/curator-service')).readCuratorBoard(workspaceId, now);
  } catch (err) {
    log.warn({ workspaceId }, `board: curator unreadable (${err instanceof Error ? err.message : String(err)})`);
    return null;
  }
};

/**
 * One workspace's board (ADR-0034): the finder's cached answer, Mission Control's open items with
 * what each blocks, and the running experiments. `holders` limits the stuck list to the items those
 * holders hold (`board show --mine`); the cap of 50 oldest applies after that filter, and
 * `stuckTotal` says how many matched.
 */
export const readBoard = async (workspaceId: string, now: number, holders: readonly string[] | null = null): Promise<IBoard> => {
  const [finder, open, experiments, curator, receipts] = await Promise.all([
    readFinderResult(workspaceId, now), readOpenItems(workspaceId), readExperiments(workspaceId), readCurator(workspaceId, now),
    readReceipts(workspaceId, now),
  ]);
  const stuck = holders ? finder.stuck.filter((item) => item.holder !== null && holders.includes(item.holder)) : finder.stuck;
  const blocks = finder.ownerBlocks;
  const needsYou = open?.map((item) => ({ ...item, blocked: blocks && Object.hasOwn(blocks, item.id) ? blocks[item.id] : null })) ?? null;
  const ageMs = Math.max(0, now - finder.generatedAt);
  return {
    ...finder, workspaceId, stuck: stuck.slice(0, STUCK_LIMIT), stuckTotal: stuck.length, needsYou, experiments, ageMs,
    staleSince: ageMs > FINDER_STALE_MS ? finder.generatedAt : null, curator, receipts,
  };
};
