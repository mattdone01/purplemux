import type { TProcRequest } from '@/lib/agent-side/proc-wire';
import type { IAgentExecError, IAgentProc } from '@/lib/agent-side/types';

// The proc reads in flight to the runner, by pid (later_runner_proc D3). A read of /proc/<pid>/cmdline or environ takes
// the target's memory lock, so a process in D state hangs it: the runner's thread stays held after the server's deadline,
// and each further read of that pid would hold one more (64 held calls drop the runner, which ends every terminal). So:
// - two identical reads of one pid (the same fields, env names and expectStart) share one read, held or not;
// - a different read of a pid that has an `argv` or `env` read in flight or held waits behind it and takes no slot;
// - each caller keeps its own deadline: only a read that reaches it fails (ETIMEDOUT), never a healthy one.
// When a held read ends (its late answer, or the end of the connection), its waiters and the reads behind it go again.

/** Sends one read to the runner, with its deadline; a read abandoned at the deadline rejects with `held`. */
export type TProcSend = (request: TProcRequest, answerMs: number) => Promise<IAgentProc>;

export interface IProcFlightClock {
  now: () => number;
  setTimeout: (run: () => void, ms: number) => NodeJS.Timeout;
  clearTimeout: (timer: NodeJS.Timeout) => void;
}

const REAL_CLOCK: IProcFlightClock = {
  now: () => performance.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer),
};

interface IWaiter {
  deadline: number;
  timer: NodeJS.Timeout;
  settled: boolean;
  resolve: (record: IAgentProc) => void;
  reject: (error: Error) => void;
}

interface IFlight {
  request: TProcRequest;
  waiters: Set<IWaiter>;
  /** A read of cmdline or environ: the reads that can hang. A different read of the pid waits behind it. */
  gates: boolean;
}

interface IPidReads {
  flights: Map<string, IFlight>;
  /** Different reads behind a gating flight, in their order. */
  behind: Array<{ request: TProcRequest; waiter: IWaiter }>;
}

/** The key of identical reads: the pid, the fields and env names in one order, and the start time expected. */
export const procFlightKey = (request: TProcRequest): string =>
  JSON.stringify([request.pid, [...request.fields].sort(), [...(request.env ?? [])].sort(), request.expectStart ?? null]);

const gatesOf = (request: TProcRequest): boolean => request.fields.includes('argv') || request.fields.includes('env');

const lateError = (ms: number): IAgentExecError =>
  Object.assign(new Error(`no proc answer in ${ms} ms`), { code: 'ETIMEDOUT', killed: false, signal: null }) as IAgentExecError;

export class ProcFlights {
  private readonly pids = new Map<number, IPidReads>();

  constructor(
    private readonly send: TProcSend,
    private readonly answerMs: number,
    private readonly clock: IProcFlightClock = REAL_CLOCK,
  ) {}

  /** The reads of `pid` in flight or held, by key (for the tests and the board). */
  flightsOf(pid: number): number {
    return this.pids.get(pid)?.flights.size ?? 0;
  }

  /** One read for a caller, with its own deadline of `answerMs`. */
  read(request: TProcRequest): Promise<IAgentProc> {
    return new Promise<IAgentProc>((resolve, reject) => {
      const waiter: IWaiter = {
        deadline: this.clock.now() + this.answerMs,
        settled: false,
        resolve,
        reject,
        timer: this.clock.setTimeout(() => this.expire(request.pid, waiter), this.answerMs),
      };
      this.place(request, waiter);
    });
  }

  /** Joins an identical read, waits behind a gating read, or sends a new one. */
  private place(request: TProcRequest, waiter: IWaiter): void {
    const reads = this.pids.get(request.pid) ?? { flights: new Map<string, IFlight>(), behind: [] };
    this.pids.set(request.pid, reads);
    const key = procFlightKey(request);
    const same = reads.flights.get(key);
    if (same) {
      same.waiters.add(waiter);
      return;
    }
    if ([...reads.flights.values()].some((flight) => flight.gates)) {
      reads.behind.push({ request, waiter });
      return;
    }
    this.launch(reads, key, request, new Set([waiter]));
  }

  private launch(reads: IPidReads, key: string, request: TProcRequest, waiters: Set<IWaiter>): void {
    const flight: IFlight = { request, waiters, gates: gatesOf(request) };
    reads.flights.set(key, flight);
    // The read may run as long as its latest caller waits: an earlier caller fails at its own deadline.
    const now = this.clock.now();
    const answerMs = Math.max(1, Math.ceil(Math.max(...[...waiters].map((waiter) => waiter.deadline - now))));
    this.send(request, answerMs).then(
      (record) => {
        for (const waiter of flight.waiters) this.settle(waiter, () => waiter.resolve(structuredClone(record)));
        this.end(reads, key, request.pid);
      },
      (error: IAgentExecError) => {
        if (error?.held) {
          // The runner still holds the read: identical reads keep joining it, different ones wait behind it. When it
          // ends, its callers that still wait send it again, and the reads behind it go.
          void error.held.then(() => {
            const left = new Set([...flight.waiters].filter((waiter) => !waiter.settled));
            reads.flights.delete(key);
            if (left.size > 0) this.launch(reads, key, request, left);
            this.release(reads, request.pid);
          });
          return;
        }
        for (const waiter of flight.waiters) this.settle(waiter, () => waiter.reject(error));
        this.end(reads, key, request.pid);
      },
    );
  }

  /** The flight `key` ended: the reads behind it go. */
  private end(reads: IPidReads, key: string, pid: number): void {
    reads.flights.delete(key);
    this.release(reads, pid);
  }

  /** Places again each read behind a gating flight of `pid`, in its order; forgets a pid with nothing left. */
  private release(reads: IPidReads, pid: number): void {
    if ([...reads.flights.values()].some((flight) => flight.gates)) {
      this.forget(reads, pid);
      return;
    }
    const behind = reads.behind.splice(0).filter(({ waiter }) => !waiter.settled);
    for (const { request, waiter } of behind) this.place(request, waiter);
    this.forget(reads, pid);
  }

  private forget(reads: IPidReads, pid: number): void {
    reads.behind = reads.behind.filter(({ waiter }) => !waiter.settled);
    if (reads.flights.size === 0 && reads.behind.length === 0 && this.pids.get(pid) === reads) this.pids.delete(pid);
  }

  /** A caller's own deadline: its read fails, and every other read goes on. */
  private expire(pid: number, waiter: IWaiter): void {
    this.settle(waiter, () => waiter.reject(lateError(this.answerMs)));
    const reads = this.pids.get(pid);
    if (reads) this.forget(reads, pid);
  }

  private settle(waiter: IWaiter, run: () => void): void {
    if (waiter.settled) return;
    waiter.settled = true;
    this.clock.clearTimeout(waiter.timer);
    run();
  }
}
