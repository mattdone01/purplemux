import { MAX_WATCHES, ProtocolError, WATCH_TICK_MS, type IUnwatchWire, type IWatchWire, type IWireError } from '@/lib/agent-side/protocol';
import type { IAgentSide, IAgentWatch } from '@/lib/agent-side/types';

// The runner's watches (S5 Q2 ruling (a)): each `watch` request arms a watch on the runner's own side. An event sends
// only the watch id, at most once a tick (one pending bit per watch), and only after the watch's ok answer. After an
// `unwatch` answer, nothing more is sent for that id.

interface IHeldWatch {
  handle: IAgentWatch;
  /** The ok answer went out: events for the watch may go out too. */
  armed: boolean;
  /** An event came since the last tick. */
  changed: boolean;
  /** The side ended the watch before its ok answer: the answer is an error, not an ok (#153 r1 F5). */
  lostArming: boolean;
}

/** The answer to a watch the side ended while it armed. */
export const WATCH_LOST_ARMING_CODE = 'EWATCHLOST';

export class RunnerWatchHost {
  private readonly watches = new Map<number, IHeldWatch>();
  private tick: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(
    private readonly side: IAgentSide,
    private readonly send: (message: object) => void,
    private readonly wireErrorOf: (error: unknown) => IWireError,
    private readonly tickMs: number = WATCH_TICK_MS,
  ) {}

  get size(): number {
    return this.watches.size;
  }

  /**
   * Arms `request.w`; the promise settles when its answer is sent. A `w` the server already uses breaks the protocol:
   * that throws here, synchronously, so the session ends (#153 r1 F3).
   */
  watch(request: IWatchWire): Promise<void> {
    if (this.watches.has(request.w)) throw new ProtocolError(`watch ${request.w} is already in use`);
    return this.arm(request);
  }

  private async arm(request: IWatchWire): Promise<void> {
    const { id, w } = request;
    if (this.watches.size >= MAX_WATCHES) {
      this.send({ t: 'res', id, ok: false, err: { message: `the runner holds ${MAX_WATCHES} watches`, code: 'ELIMIT' } });
      return;
    }
    const held: IHeldWatch = {
      armed: false,
      changed: false,
      lostArming: false,
      handle: this.side.watch(
        { path: request.path, kind: request.kind, ...(request.name === undefined ? {} : { name: request.name }) },
        {
          onChange: () => {
            if (this.watches.get(w) !== held) return;
            held.changed = true;
            this.schedule();
          },
          onLost: () => {
            if (this.watches.get(w) !== held) return;
            this.watches.delete(w);
            if (held.armed) this.send({ t: 'lost', w });
            else held.lostArming = true;
          },
        },
      ),
    };
    this.watches.set(w, held);
    try {
      await held.handle.ready;
    } catch (error) {
      if (this.watches.get(w) === held) this.watches.delete(w);
      this.send({ t: 'res', id, ok: false, err: this.wireErrorOf(error) });
      return;
    }
    if (held.lostArming) {
      // The side ended it while it armed: no watch is held, so the answer is an error.
      held.handle.close();
      this.send({ t: 'res', id, ok: false, err: { message: 'the watch ended while it armed', code: WATCH_LOST_ARMING_CODE } });
      return;
    }
    if (this.watches.get(w) !== held) {
      // Ended by an unwatch while it armed: the server reads nothing from this answer.
      held.handle.close();
      this.send({ t: 'res', id, ok: true });
      return;
    }
    held.armed = true;
    this.send({ t: 'res', id, ok: true });
    // An event while it armed goes out on the next tick, after the answer.
    if (held.changed) this.schedule();
  }

  /** Ends `request.w`, armed or arming; an id the runner does not hold (lost already) is answered ok. */
  unwatch(request: IUnwatchWire): void {
    const held = this.watches.get(request.w);
    if (held) {
      this.watches.delete(request.w);
      held.handle.close();
    }
    this.send({ t: 'res', id: request.id, ok: true });
  }

  /** The connection ended: every watch ends, and nothing more is sent. */
  closeAll(): void {
    this.closed = true;
    if (this.tick) clearTimeout(this.tick);
    this.tick = null;
    for (const held of this.watches.values()) held.handle.close();
    this.watches.clear();
  }

  private schedule(): void {
    if (this.tick || this.closed) return;
    this.tick = setTimeout(() => {
      this.tick = null;
      this.flush();
    }, this.tickMs);
  }

  private flush(): void {
    for (const [w, held] of this.watches) {
      if (!held.armed || !held.changed) continue;
      held.changed = false;
      this.send({ t: 'chg', w });
    }
  }
}
