import { setAgentSide } from '@/lib/agent-side';
import { loadLocalAgentSide } from '@/lib/agent-side/load-local';
import { FsLanes, lanedSide, type TLanesLog } from '@/lib/agent-side/runner-fs-lanes';
import { startServiceUserRunnerServer, type IRunnerServer } from '@/lib/agent-side/runner-server';
import type { TRunnerLog } from '@/lib/agent-side/runner-side';
import type { IAgentSide } from '@/lib/agent-side/types';
import { serverThreads } from '@/lib/agent-side/thread-budgets';
import { agentUser } from '@/lib/homes';
import type { MountTable } from '@/lib/mount-table';
import { createLogger } from '@/lib/logger';

// Puts the agent side in place (S5d consult ruling (A)). agent-side/install.ts runs bootAgentSide at import, and
// server.ts imports that module second, after pristine-env, so the side is there before any module runs a command.
// This module and nothing else in the server calls setAgentSide (a lock: tests/unit/lib/child-process-sites.test.ts).

type TEnv = Readonly<Record<string, string | undefined>>;

/** The lanes' lines in the server's log: a mount that stops or starts to answer, and (at its start) a pool under the need. */
const serverLanesLog: TLanesLog = (event, fields) => {
  const logger = createLogger('agent-side');
  if (event === 'server-mount-answering') logger.info(fields, event);
  else logger.warn(fields, event);
};

/**
 * The server's lanes in single-user mode (later_local_hung_fs), from the pool the process started with. The local side
 * runs in the server's own process, so its file calls take the server's threads: the lanes bound them by mount and by
 * class, as in the runner, and the `server` row stays for the server's own pool work. A pool under the need scales the
 * rows down. This logs nothing about the pool: every process that loads the agent side boots it (a CLI script under tsx
 * too, on the default pool), and the pool is a fact of the server only, which reportServerThreadpool logs at its start.
 * `table` is the lanes' mount table (default: the kernel's; a test names its mounts).
 */
export const serverProcessLanes = (env: TEnv, log: TLanesLog = serverLanesLog, table?: MountTable): FsLanes =>
  new FsLanes({ budgets: serverThreads(env).budgets, log, process: 'server', table });

/**
 * At the server's start (server.ts): in single-user mode, a pool under the server's need logs `server-threadpool-small`
 * once, with the rows the lanes got. Service-user mode: nothing, because the server runs no lanes. True when it logged.
 */
export const reportServerThreadpool = (log: TLanesLog = serverLanesLog, env: TEnv = process.env): boolean => {
  if (agentUser(env)) return false;
  const threads = serverThreads(env);
  if (threads.small) log('server-threadpool-small', { size: threads.size, need: threads.need, budgets: threads.budgets });
  return threads.small;
};

/**
 * Single-user mode (PMUX_AGENT_USER unset, today's behaviour): the local side, loaded at run time, with its files and
 * its watch in the server's lanes (lanedSide; its exec, processes, terminals and signals do not use the pool).
 * Service-user mode: nothing here; the server never loads the local side, and every call refuses (ENOAGENTSIDE) until
 * startServiceUserAgentSide puts the runner side in place.
 */
export const bootAgentSide = (
  env: TEnv = process.env,
  load: () => IAgentSide = loadLocalAgentSide,
  lanes: (env: TEnv) => FsLanes = (at) => serverProcessLanes(at),
): IAgentSide | null => {
  if (agentUser(env)) return null;
  const side = lanedSide(load(), lanes(env));
  setAgentSide(side);
  return side;
};


let running: IRunnerServer | null = null;
/** Why the last start put no runner server in place (its `runner-gate-unavailable` reason). */
let gateRefusal: string | null = null;

/**
 * Service-user mode: listens on the runner socket and puts the runner side in place, once, for the server's life. The
 * runner side serves with no runner connected too: a call rejects ERUNNERDOWN, and a terminal ends as an attach that
 * ended, so its client retries (a recorded choice: installed at start, not when a runner connects, because a refusing
 * side would end each terminal as a missing session). With no usable gate (PMUX_AGENT_UID, the addon), nothing
 * listens and every call refuses. Single-user mode: nothing.
 */
export const startServiceUserAgentSide = (
  log: TRunnerLog,
  env: TEnv = process.env,
  start: (log: TRunnerLog, env: TEnv) => IRunnerServer | null = startServiceUserRunnerServer,
): IRunnerServer | null => {
  if (!agentUser(env) || running) return running;
  const seen: TRunnerLog = (event, fields) => {
    if (event === 'runner-gate-unavailable') gateRefusal = String(fields.reason);
    log(event, fields);
  };
  gateRefusal = null;
  running = start(seen, env);
  if (running) setAgentSide(running.side);
  return running;
};

/** Closes the runner socket at shutdown; every call after it refuses. */
export const stopServiceUserAgentSide = async (): Promise<void> => {
  const server = running;
  if (!server) return;
  running = null;
  setAgentSide(null);
  await server.close();
};

/** How long the boot waits for the first runner's hello in service-user mode (S5f consult ruling, item 5). */
export const RUNNER_BOOT_WAIT_MS = 30_000;

/** The exit code of a boot that no runner reached: systemd's Restart=always is the retry. */
export const EXIT_AGENT_SIDE_REFUSED = 3;

export interface IAgentSideBootWait {
  env?: TEnv;
  waitMs?: number;
  now?: () => number;
  /**
   * A write that is done when it returns: the journal must get the refusal before the process exits, and pino writes
   * through a worker thread. process.stderr is synchronous on Linux for a file, a pipe, a socket and a TTY.
   */
  writeSync?: (line: string) => void;
  exit?: (code: number) => void;
  /** Where a stop comes from during the wait (SIGTERM, SIGINT): the process. */
  signals?: ISignalSource;
}

type TStopListener = (signal: string) => void;

/** The part of the process the wait uses for a stop. */
export interface ISignalSource {
  on(signal: string, listener: TStopListener): unknown;
  removeListener(signal: string, listener: TStopListener): unknown;
}

/** The process's own signals, by member access only (the agent-side signal site guard). */
const PROCESS_SIGNALS: ISignalSource = {
  on: (signal, listener) => process.on(signal as NodeJS.Signals, listener),
  removeListener: (signal, listener) => process.removeListener(signal as NodeJS.Signals, listener),
};

type TFirstLive = { ready: true } | { ready: false; reason: string } | { stopped: string };

const STOP_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

/** The first of: a runner's hello, the listen failing, a stop signal, or `waitMs` with none of them. */
const firstLive = (server: IRunnerServer, waitMs: number, signals: ISignalSource): Promise<TFirstLive> => {
  let timer: NodeJS.Timeout | undefined;
  let onStop: TStopListener = () => {};
  const stopped = new Promise<TFirstLive>((resolve) => {
    onStop = (signal) => resolve({ stopped: signal });
  });
  for (const signal of STOP_SIGNALS) signals.on(signal, onStop);
  const timeout = new Promise<TFirstLive>((resolve) => {
    timer = setTimeout(() => resolve({ ready: false, reason: `no runner hello within ${waitMs} ms` }), waitMs);
  });
  const failedListen = server.listening.then(
    () => new Promise<TFirstLive>(() => {}),
    (error: NodeJS.ErrnoException) => ({ ready: false as const, reason: `listen ${error.code ?? error.message}` }),
  );
  const live = server.side.whenLive().then((): TFirstLive => ({ ready: true }));
  return Promise.race([live, failedListen, stopped, timeout]).finally(() => {
    clearTimeout(timer);
    for (const signal of STOP_SIGNALS) signals.removeListener(signal, onStop);
  });
};

/**
 * Service-user mode: the boot goes on only once a runner is live (S5f consult ruling, option A), so no boot step reads
 * a refused call as "no sessions" or keeps a fallback for the process's life. No usable gate refuses at once, a failed
 * listen refuses with its code, and no hello within `waitMs` refuses then. A refusal logs `agent-side-boot-refused`,
 * closes the socket and exits EXIT_AGENT_SIDE_REFUSED before any agent-side call. A SIGTERM or SIGINT during the wait
 * closes the socket, which unlinks its file, and exits 0, as a stop after the boot does (S5f r1 item 3a). Single-user
 * mode: nothing, no timer, no signal handler.
 */
export const awaitServiceUserAgentSide = async (log: TRunnerLog, options: IAgentSideBootWait = {}): Promise<void> => {
  if (!agentUser(options.env ?? process.env)) return;
  const now = options.now ?? Date.now;
  const started = now();
  const server = running;
  const outcome: TFirstLive = server
    ? await firstLive(server, options.waitMs ?? RUNNER_BOOT_WAIT_MS, options.signals ?? PROCESS_SIGNALS)
    : { ready: false, reason: gateRefusal ?? 'no runner server is listening' };
  const waitedMs = now() - started;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  if ('stopped' in outcome) {
    log('agent-side-boot-stopped', { waitedMs, signal: outcome.stopped });
    await stopServiceUserAgentSide();
    exit(0);
    return;
  }
  if (outcome.ready) {
    log('agent-side-boot-ready', { waitedMs, pid: server?.side.live?.pid ?? null });
    return;
  }
  const fields = { waitedMs, reason: outcome.reason };
  log('agent-side-boot-refused', fields);
  (options.writeSync ?? ((line: string) => process.stderr.write(line)))(`${JSON.stringify({ event: 'agent-side-boot-refused', ...fields })}\n`);
  await stopServiceUserAgentSide();
  exit(EXIT_AGENT_SIDE_REFUSED);
};
