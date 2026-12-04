import { watch as fsWatch } from 'fs';
import type { FSWatcher } from 'fs';
import { assertAgentPath, assertEntryName } from '@/lib/agent-side/local-files';
import type { IAgentSignalRequest, IAgentWatch, IAgentWatchHandlers, IAgentWatchRequest, TAgentSignal } from '@/lib/agent-side/types';

// The local side's watch and signal (S5b2): fs.watch and process.kill, behind the calls a runner answers in service-user
// mode (S5 Q2 ruling (a)). A watch handler gets no event content; a signal goes only to a real process or group.

const SIGNALS: ReadonlySet<TAgentSignal> = new Set(['SIGTERM', 'SIGKILL', 'SIGCONT']);

/** The one fs.watch shape the local side uses: a path and a listener that gets the entry name. */
export type TWatchFn = (path: string, listener: (event: string, filename: string | null) => void) => FSWatcher;

const nodeWatch: TWatchFn = (path, listener) => fsWatch(path, (event, filename) => listener(event, filename));

/**
 * A watch built on `watchFn`: armed when `ready` settles, or rejected in `ready` when the request is bad or fs.watch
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
    assertAgentPath(request.path);
    if (request.kind !== 'file' && request.kind !== 'dir') throw new TypeError(`agent-side watch kind: ${String(request.kind)}`);
    if (request.name !== undefined) {
      if (request.kind !== 'dir') throw new TypeError('agent-side watch: a name needs kind dir');
      assertEntryName(request.name);
    }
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

/** Sends `signal` to `pid` (or to the group it leads); refuses a pid that is not one real process (0, 1, < 0). */
export const localSignal = async (request: IAgentSignalRequest): Promise<void> => {
  const { pid, signal, group } = request;
  if (!Number.isSafeInteger(pid) || pid < 2) throw new TypeError(`agent-side signal pid must be an integer above 1: ${String(pid)}`);
  if (!SIGNALS.has(signal)) throw new TypeError(`agent-side signal: ${String(signal)}`);
  process.kill(group ? -pid : pid, signal);
};
