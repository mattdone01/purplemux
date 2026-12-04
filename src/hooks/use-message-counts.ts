import { useEffect, useState } from 'react';
import type { IFetchAnswer } from '@/lib/timeline-read-failure';

export interface IMessageCounts {
  userCount: number;
  assistantCount: number;
  toolCount: number;
  toolBreakdown: Record<string, number>;
}

const isMessageCounts = (body: unknown): body is IMessageCounts => {
  if (typeof body !== 'object' || body === null) return false;
  const { userCount, assistantCount, toolCount, toolBreakdown } = body as Partial<Record<keyof IMessageCounts, unknown>>;
  return [userCount, assistantCount, toolCount].every((count) => typeof count === 'number')
    && typeof toolBreakdown === 'object' && toolBreakdown !== null;
};

/** Counts, with the transcript they were read from. */
export interface IHeldMessageCounts {
  jsonlPath: string;
  counts: IMessageCounts;
}

/**
 * The counts held for `jsonlPath`, or null (#176 r1 (1)): counts read from another transcript, such as the session
 * before, are never shown for this one. A failed read keeps the last counts of the same transcript only.
 */
export const messageCountsFor = (held: IHeldMessageCounts | null, jsonlPath: string | null): IMessageCounts | null =>
  held !== null && jsonlPath !== null && held.jsonlPath === jsonlPath ? held.counts : null;

/**
 * The counts in an answer, or null: a failure (the read-failed 503 included), or a body that is not counts. A null
 * keeps the counts the client had: a read that failed is never zero messages (later_timeline_empty_on_error).
 */
export const readMessageCountsAnswer = async (res: IFetchAnswer): Promise<IMessageCounts | null> => {
  if (!res.ok) return null;
  try {
    const body = await res.json();
    return isMessageCounts(body) ? body : null;
  } catch {
    return null;
  }
};

const useMessageCounts = (
  jsonlPath: string | null,
  enabled: boolean,
): IMessageCounts | null => {
  const [held, setHeld] = useState<IHeldMessageCounts | null>(null);

  useEffect(() => {
    if (!enabled || !jsonlPath) return;

    let cancelled = false;
    const controller = new AbortController();

    fetch(`/api/timeline/message-counts?jsonlPath=${encodeURIComponent(jsonlPath)}`, {
      signal: controller.signal,
    })
      .then((res) => readMessageCountsAnswer(res))
      .then((data) => {
        if (!cancelled && data) setHeld({ jsonlPath, counts: data });
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [jsonlPath, enabled]);

  return messageCountsFor(held, jsonlPath);
};

export default useMessageCounts;
