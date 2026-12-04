import { assertWatchRequest } from '@/lib/agent-side/local-watch';
import { MAX_WATCHES } from '@/lib/agent-side/protocol';
import type { RunnerConnection } from '@/lib/agent-side/runner-side';
import type { IAgentWatch, IAgentWatchHandlers, IAgentWatchRequest } from '@/lib/agent-side/types';
import { createLogger } from '@/lib/logger';

// The server's watch registry for service-user mode (S5 Q2 ruling (a)). Identical watches share one runner watch, with
// a count of subscribers. The registry outlives a runner: when a runner connects, every watch is armed on it again, and
// each subscriber that held an armed watch gets one onChange (one fire per arm), so a write in the gap is read. A
// subscriber's first arm settles its `ready` instead; the caller reads then, as in single-user mode. With no runner a
// watch waits, unarmed, for one: its `ready` does not reject for the runner's absence.

const log = createLogger('agent-watch');

interface ISubscriber {
  handlers: IAgentWatchHandlers;
  /** The settle of `ready`, until it settles. */
  settle: { resolve: () => void; reject: (error: Error) => void } | null;
}

interface IEntry {
  key: string;
  request: IAgentWatchRequest;
  subscribers: Set<ISubscriber>;
  /** The connection the watch is armed, or arming, on; null while it waits for a runner. */
  connection: RunnerConnection | null;
  /** The runner's id for this arm: a new one each arm, never used again. */
  w: number;
  armed: boolean;
}

/** After a full queue (`busy`, nothing sent), the arm is tried again this much later on the same runner. */
export const WATCH_BUSY_RETRY_MS = 1_000;

const codedError = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** Calls one handler; a handler that throws is logged and does not stop the connection or the other subscribers. */
const call = (handler: (() => void) | undefined): void => {
  if (!handler) return;
  try {
    handler();
  } catch (error) {
    log.error({ err: (error as Error)?.message }, 'agent watch handler threw');
  }
};

export class RunnerWatchRegistry {
  private readonly entries = new Map<string, IEntry>();
  private readonly byW = new Map<number, IEntry>();
  private nextW = 1;
  private connection: RunnerConnection | null = null;

  get size(): number {
    return this.entries.size;
  }

  watch(request: IAgentWatchRequest, handlers: IAgentWatchHandlers): IAgentWatch {
    let subscriber: ISubscriber | null = null;
    let entry: IEntry | null = null;
    const ready = new Promise<void>((resolve, reject) => {
      try {
        assertWatchRequest(request);
      } catch (error) {
        reject(error);
        return;
      }
      const key = JSON.stringify([request.kind, request.path, request.name ?? null]);
      entry = this.entries.get(key) ?? null;
      if (!entry && this.entries.size >= MAX_WATCHES) {
        reject(codedError('ELIMIT', `the server holds ${MAX_WATCHES} agent watches`));
        return;
      }
      subscriber = { handlers, settle: null };
      if (entry?.armed) {
        resolve();
      } else {
        subscriber.settle = { resolve, reject };
      }
      if (!entry) {
        entry = {
          key,
          request: { path: request.path, kind: request.kind, ...(request.name === undefined ? {} : { name: request.name }) },
          subscribers: new Set(),
          connection: null,
          w: 0,
          armed: false,
        };
        this.entries.set(key, entry);
        entry.subscribers.add(subscriber);
        // Armed after watch() returns: no handler runs before the caller holds the handle.
        const created = entry;
        queueMicrotask(() => {
          if (this.entries.get(created.key) === created && this.connection?.isOpen && !created.connection) this.arm(created, this.connection);
        });
        return;
      }
      entry.subscribers.add(subscriber);
    });
    ready.catch(() => {});
    return {
      ready,
      close: () => {
        const ended = subscriber;
        const from = entry as IEntry | null;
        subscriber = null;
        if (!ended || !from) return;
        from.subscribers.delete(ended);
        // As in single-user mode, a watch closed before it armed settles its ready, armed or not.
        ended.settle?.resolve();
        ended.settle = null;
        if (from.subscribers.size === 0) this.remove(from);
      },
    };
  }

  /** A runner is ready: every watch is armed on it. */
  attach(connection: RunnerConnection): void {
    if (this.connection === connection) return;
    this.connection = connection;
    connection.onWatchEvent((w, event) => this.onEvent(w, event));
    for (const entry of this.entries.values()) {
      this.forget(entry);
      this.arm(entry, connection);
    }
  }

  /** The runner left: every watch is unarmed and waits for the next one. */
  detach(connection: RunnerConnection): void {
    if (this.connection !== connection) return;
    this.connection = null;
    for (const entry of this.entries.values()) if (entry.connection === connection) this.forget(entry);
  }

  private forget(entry: IEntry): void {
    if (entry.w) this.byW.delete(entry.w);
    entry.connection = null;
    entry.armed = false;
  }

  private arm(entry: IEntry, connection: RunnerConnection): void {
    const w = this.nextW;
    this.nextW += 1;
    entry.w = w;
    entry.connection = connection;
    entry.armed = false;
    this.byW.set(w, entry);
    const current = () => this.entries.get(entry.key) === entry && entry.w === w && entry.connection === connection;
    // The connection classifies the end of the arm by its own state and timer, never by a code the runner sent
    // (#153 r1 F4), and says `armed` in the same read as the ok answer (F2).
    connection.armWatch(w, entry.request, {
      armed: () => {
        if (!current()) return;
        entry.armed = true;
        // One fire per arm: a first arm settles ready (the caller reads then); a re-arm calls onChange once.
        for (const subscriber of [...entry.subscribers]) {
          if (subscriber.settle) {
            const { resolve } = subscriber.settle;
            subscriber.settle = null;
            resolve();
          } else if (entry.subscribers.has(subscriber)) {
            call(subscriber.handlers.onChange);
          }
        }
      },
      failed: (why) => {
        if (!current()) return;
        if (why === 'lost') {
          // The runner went away: the next one arms it.
          this.forget(entry);
          return;
        }
        this.byW.delete(w);
        if (!(connection.isOpen && this.connection === connection)) {
          this.forget(entry);
          return;
        }
        // No answer in time (the connection ended that arm with an unwatch): a new arm now. A full queue sent nothing:
        // a new arm a little later. Neither is a refusal.
        if (why === 'timeout') {
          this.arm(entry, connection);
          return;
        }
        entry.w = 0;
        setTimeout(() => {
          if (this.entries.get(entry.key) === entry && entry.w === 0 && entry.connection === connection && connection.isOpen) {
            this.arm(entry, connection);
          }
        }, WATCH_BUSY_RETRY_MS);
      },
      refused: (error) => {
        if (!current()) return;
        // The path refused (ENOENT, EACCES, ELIMIT, ...): a first arm rejects ready; an armed watch is lost.
        this.drop(entry);
        for (const subscriber of entry.subscribers) {
          if (subscriber.settle) subscriber.settle.reject(error);
          else call(subscriber.handlers.onLost);
          subscriber.settle = null;
        }
      },
    });
  }

  private onEvent(w: number, event: 'chg' | 'lost'): void {
    const entry = this.byW.get(w);
    if (!entry?.armed) return;
    if (event === 'chg') {
      for (const subscriber of [...entry.subscribers]) if (entry.subscribers.has(subscriber)) call(subscriber.handlers.onChange);
      return;
    }
    this.drop(entry);
    for (const subscriber of entry.subscribers) call(subscriber.handlers.onLost);
  }

  /** The entry leaves the registry; its runner watch ends. */
  private remove(entry: IEntry): void {
    if (this.entries.get(entry.key) !== entry) return;
    const { connection, w } = entry;
    this.drop(entry);
    if (connection?.isOpen && w) connection.unwatch(w);
  }

  private drop(entry: IEntry): void {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    this.forget(entry);
  }
}
