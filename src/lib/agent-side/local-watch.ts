import { watch as fsWatch } from 'fs';
import type { FSWatcher } from 'fs';
import { assertAgentPath, assertEntryName } from '@/lib/agent-side/local-files';
import { assertAgentSignal } from '@/lib/agent-side/signal';
import type { IAgentSignalRequest, IAgentWatch, IAgentWatchHandlers, IAgentWatchRequest } from '@/lib/agent-side/types';

// The local side's watch and signal (S5b2): fs.watch and process.kill, behind the calls a runner answers in service-user
// mode (S5 Q2 ruling (a)). A watch handler gets no event content; a signal goes only to a real process or group.

/** The one fs.watch shape the local side uses: a path and a listener that gets the entry name. */
export type TWatchFn = (path: string, listener: (event: string, filename: string | null) => void) => FSWatcher;

const nodeWatch: TWatchFn = (path, listener) => fsWatch(path, (event, filename) => listener(event, filename));

/** Throws (a TypeError) for a watch request no side arms; the runner side checks with it too, so both modes refuse alike. */
export const assertWatchRequest = (request: IAgentWatchRequest): void => {
  assertAgentPath(request.path);
  if (request.kind !== 'file' && request.kind !== 'dir') throw new TypeError(`agent-side watch kind: ${String(request.kind)}`);
  if (request.name !== undefined) {
    if (request.kind !== 'dir') throw new TypeError('agent-side watch: a name needs kind dir');
    assertEntryName(request.name);
  }
};

/**
 * A watch built on `watchFn`, armed after watch() returns: armed when `ready` settles, or rejected in `ready` when the request is bad or fs.watch
 * refuses (ENOENT, EACCES). After `close()`, or after the first error (which calls `onLost` once), no handler runs.
 */
export const localWatchWith = (watchFn: TWatchFn) => (request: IAgentWatchRequest, handlers: IAgentWatchHandlers): IAgentWatch => {
  let ended = false;
  let watcher: FSWatcher | null = null;
  const end = () => {
    ended = true;
    watcher?.close();
  };
  const ready = (async () => {
    assertWatchRequest(request);
    // Arm after watch() returns: no handler runs before the caller holds the handle (the IAgentWatchHandlers rule).
    await Promise.resolve();
    if (ended) return;
    watcher = watchFn(request.path, (_event, filename) => {
      if (ended) return;
      if (request.name !== undefined && filename !== request.name) return;
      handlers.onChange();
    });
    watcher.on('error', () => {
      if (ended) return;
      end();
      handlers.onLost?.();
    });
  })();
  ready.catch(() => { ended = true; });
  return { ready, close: end };
};

export const localWatch = localWatchWith(nodeWatch);

/** Sends `signal` to `pid` (or to the group it leads); refuses, with EINVAL, what `assertAgentSignal` refuses. */
export const localSignal = async (request: IAgentSignalRequest): Promise<void> => {
  assertAgentSignal(request);
  const { pid, signal, group } = request;
  process.kill(group ? -pid : pid, signal);
};
