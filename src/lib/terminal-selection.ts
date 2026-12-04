/**
 * Copy-on-select without a terminal clipboard escape.
 *
 * tmux runs with `set-clipboard off` (src/config/tmux.conf): a program in a pane can never
 * write the user's clipboard. A mouse drag in copy-mode puts the selection in a paste buffer
 * named `pmuxsel<N>`. The web client asks for that buffer inside the mouse-up that ended the
 * drag, so every clipboard write follows a user gesture.
 *
 * The client sends ARM on the mouse-down and COPY on the mouse-up. ARM records the selection
 * buffers that already exist; COPY waits for one that did not, returns its text and deletes the
 * selection buffers. A COPY with no ARM before it returns nothing.
 */

/** The paste-buffer prefix the copy-mode mouse bindings use. tmux.conf must name the same. */
export const SELECTION_BUFFER_PREFIX = 'pmuxsel';

export const SELECTION_TAKE_TIMEOUT_MS = 1_200;
export const SELECTION_POLL_INTERVAL_MS = 40;

export interface ISelectionBufferPort {
  /** Every paste-buffer name on the session's tmux server. */
  list: () => Promise<string[]>;
  read: (name: string) => Promise<string>;
  remove: (name: string) => Promise<void>;
}

export interface ISelectionTrackerOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ISelectionTracker {
  arm: () => Promise<void>;
  take: () => Promise<string>;
}

const SELECTION_NAME = new RegExp(`^${SELECTION_BUFFER_PREFIX}(\\d+)$`);

/** The numeric order of a selection buffer name, or null for any other buffer. */
export const selectionBufferOrder = (name: string): number | null => {
  const match = SELECTION_NAME.exec(name);
  return match ? Number(match[1]) : null;
};

const selectionNames = (names: string[]): string[] => names.filter((name) => selectionBufferOrder(name) !== null);

const newest = (names: string[]): string =>
  names.reduce((best, name) => ((selectionBufferOrder(name) ?? -1) > (selectionBufferOrder(best) ?? -1) ? name : best));

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const createSelectionTracker = (
  port: ISelectionBufferPort,
  { timeoutMs = SELECTION_TAKE_TIMEOUT_MS, pollIntervalMs = SELECTION_POLL_INTERVAL_MS, now = Date.now, sleep = defaultSleep }: ISelectionTrackerOptions = {},
): ISelectionTracker => {
  let armed: Set<string> | null = null;

  const listSelections = async (): Promise<string[]> => selectionNames(await port.list().catch(() => []));

  const arm = async () => {
    armed = new Set(await listSelections());
  };

  const take = async (): Promise<string> => {
    const before = armed;
    armed = null;
    if (!before) return '';
    const deadline = now() + timeoutMs;
    for (;;) {
      const names = await listSelections();
      const fresh = names.filter((name) => !before.has(name));
      if (fresh.length > 0) {
        const text = await port.read(newest(fresh)).catch(() => '');
        await Promise.all(names.map((name) => port.remove(name).catch(() => {})));
        return text;
      }
      if (now() >= deadline) return '';
      await sleep(pollIntervalMs);
    }
  };

  return { arm, take };
};
