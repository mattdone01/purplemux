/**
 * The served reason of a refused tmux reset (`POST /api/tmux/reset`), or null. A 503 `tmux-state-unknown` carries one
 * ("nothing was reset": safe to retry); a 500 carries none, and the page keeps its generic sentence.
 */
export const resetFailureReason = (body: unknown): string | null => {
  if (!body || typeof body !== 'object' || !Object.prototype.hasOwnProperty.call(body, 'reason')) return null;
  const { reason } = body as { reason: unknown };
  return typeof reason === 'string' && reason.trim() !== '' ? reason : null;
};

/** Reads a non-ok answer's body for its reason; a body that is not JSON has none. */
export const readResetFailureReason = async (res: Pick<Response, 'json'>): Promise<string | null> => {
  try {
    return resetFailureReason(await res.json());
  } catch {
    return null;
  }
};
