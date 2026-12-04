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

export type TResetStepStatus = 'pending' | 'running' | 'done' | 'error';

export const RESET_SETTLE_DELAY_MS = 800;
export const RESET_REDIRECT_DELAY_MS = 600;

export interface IResetRunDeps {
  /** `POST /api/tmux/reset`. */
  postReset: () => Promise<Pick<Response, 'ok' | 'json'>>;
  sleep: (ms: number) => Promise<void>;
  navigate: (url: string) => void;
  /** The page left (the effect was cleaned up): no state is set from then on. */
  isCancelled: () => boolean;
  updateStep: (index: number, status: TResetStepStatus) => void;
  /** The reset failed: the page shows its sentence, and the served reason under it when there is one. */
  fail: (reason: string | null) => void;
}

/**
 * The reset page's three steps: let the old connections close, reset tmux, then go home. A failed reset marks step 2
 * as an error and stops: never "done", and no redirect.
 */
export const runTmuxReset = async (deps: IResetRunDeps): Promise<void> => {
  deps.updateStep(0, 'running');
  await deps.sleep(RESET_SETTLE_DELAY_MS);
  if (deps.isCancelled()) return;
  deps.updateStep(0, 'done');

  deps.updateStep(1, 'running');
  let reason: string | null = null;
  let ok = false;
  try {
    const res = await deps.postReset();
    ok = res.ok;
    // A 503 says nothing was reset; a 500 may have stopped partway. The served reason tells them apart.
    if (!ok) reason = await readResetFailureReason(res);
  } catch {
    ok = false;
  }
  if (deps.isCancelled()) return;
  if (!ok) {
    deps.updateStep(1, 'error');
    deps.fail(reason);
    return;
  }
  deps.updateStep(1, 'done');

  deps.updateStep(2, 'done');
  await deps.sleep(RESET_REDIRECT_DELAY_MS);
  if (deps.isCancelled()) return;
  deps.navigate('/');
};
