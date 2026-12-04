import { isReadFailedBody, readFailureReason, type TReadFailureReason } from '@/lib/timeline-read-failure';

/**
 * What the agent-mode switch may do (S5b2-2d, #188 r1 (1)). The switch restarts the agent in the pane: two ^C, then a
 * new command. It asks check-agent once more first, and only an answer that names the pane's state lets it restart. A
 * check the server could not finish (503 read-failed), any other failed answer, or no answer refuses the restart, so
 * no new session starts over a running one whose session is unknown.
 */
export type TAgentSwitchCheck = { kind: 'restart' } | { kind: 'refused'; reason: TReadFailureReason };

export const checkBeforeAgentSwitch = async (
  sessionName: string,
  fetchCheck: (url: string) => Promise<Response> = (url) => fetch(url),
): Promise<TAgentSwitchCheck> => {
  let response: Response;
  try {
    response = await fetchCheck(`/api/check-agent?session=${encodeURIComponent(sessionName)}`);
  } catch {
    return { kind: 'refused', reason: 'unknown' };
  }
  const body: unknown = await response.json().catch(() => null);
  // The served reason when the body carries the contract's field; any other failed answer is a read error too.
  if (isReadFailedBody(body)) return { kind: 'refused', reason: readFailureReason(body.code) };
  if (!response.ok) return { kind: 'refused', reason: 'unknown' };
  return { kind: 'restart' };
};
