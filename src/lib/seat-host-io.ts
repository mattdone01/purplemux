import { execFile } from '@/lib/child-process';
import path from 'path';
import { promisify } from 'util';
import { HandoffRefused, SeatHostUnreachable } from '@/lib/context-lifecycle';
import { describeRemoteFailure, isSshFailure, runSsh, runSshBuffer, shQuote } from '@/lib/remote-host';
import { GIT_FACTS_SCRIPT, parseGitFacts, sha256 } from '@/lib/rotation-checkpoint';
import { HANDOFF_MAX_BYTES } from '@/lib/handoff-check';
import { randomBytes } from 'crypto';
import { agentSide } from '@/lib/agent-side';
import { agentRealOfDeepest } from '@/lib/agent-real-path';
import { AGENT_TAIL_MAX_BYTES } from '@/lib/agent-side/types';
import { PathConfinementError } from '@/lib/confine';
import { handoffCreateRule, handoffReadRule, handoffRefusal, handoffRoots, isLocalHandoffAllowed } from '@/lib/handoff-path';
import { agentUid, agentUserRefusal } from '@/lib/job-file-policy';
import { AgentHomeError } from '@/lib/homes';
import { failureCode } from '@/lib/transcript-source';
import { couldNotRun } from '@/lib/worker-event-validators';
import { isSideEagain } from '@/lib/agent-side/server-made';
import type { ISeatTab } from '@/types/context-lifecycle';
import type { IGitFacts, IRotationCheckpoint } from '@/types/rotation-checkpoint';
import type { ITab } from '@/types/terminal';

// vel-D5: a seat's files and git facts on the host the tab runs on. A local seat reads this host; a remote seat
// (ADR-0022) goes over ssh. Only the transport failing is `SeatHostUnreachable`; the rotation waits on it.

const execFileAsync = promisify(execFile);
const IO_TIMEOUT_MS = 15_000;
const MAX_FILE_BYTES = 1024 * 1024;

export const checkpointCopyPath = (handoffPath: string): string => `${handoffPath}.checkpoint.json`;

/** The checker's own size refusal (`handoff-check.ts`), for a file too long to read whole: over `cap` bytes. */
export class HandoffTooLarge extends HandoffRefused {
  constructor(cap: number = MAX_FILE_BYTES) {
    super(`size over ${cap} bytes (expected at most ${HANDOFF_MAX_BYTES}, 12 KB)`);
    this.name = 'HandoffTooLarge';
  }
}

/**
 * A seat's call on this host's agent side (S5b2-2d part 7c-4). A call that could not run (the side is down, busy or
 * late: `couldNotRun`) is this host not answering, as ssh failing is for a remote seat: `SeatHostUnreachable`, and the
 * rotation waits. Without it the rotation would read a failed check, and `placeCheckpoint` would write the handoff again.
 * An EAGAIN that the side answered for one file (`isSideEagain`, #217 r2 (2)) is that file's answer and goes to the
 * caller: only an EAGAIN that this server made (a full runner queue) is the host not answering.
 */
export const onAgentSide = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (err) {
    if (couldNotRun(err) && !isSideEagain(err)) throw new SeatHostUnreachable(`the agent side on this host did not answer for ${what} (${failureCode(err)})`);
    throw err;
  }
};

/**
 * The roots of a seat's handoff (`handoffRoots`), for the rotation. A local seat's are real paths from the agent side:
 * a side that does not answer is `SeatHostUnreachable` (`onAgentSide`), so the rotation waits. A PMUX_AGENT_USER that
 * names no user is an `AgentHomeError` with its reason before the side is asked (#217 r1 (4)): the seats folder is in
 * that user's home, so no root can be named.
 */
export const seatHandoffRoots = async (
  workspaceId: string, cwd: string | null, directories: readonly string[], remote: boolean,
): Promise<string[]> => {
  const unknownUser = await agentUserRefusal();
  if (unknownUser !== null) throw new AgentHomeError(unknownUser);
  return onAgentSide(`the handoff roots in ${workspaceId}`, () => handoffRoots(workspaceId, cwd, directories, remote));
};

const MAX_BUFFER = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

export interface ISeatPlaceDeps {
  /** The tab in its workspace layout; null when the layout does not name it; throws when it cannot be read. */
  findTab: (sessionName: string, workspaceId: string) => Promise<ITab | null>;
  /** The live working directory of a local session. */
  sessionCwd: (sessionName: string) => Promise<string | null>;
}

/**
 * Where a seat runs and in which directory (review r1 F3). The seat's own host wins when it is known: a remote seat
 * never falls back to this host because a layout read failed. A seat whose host is not known (`undefined`, an entry
 * registered before its first poll) takes it from its layout; when that cannot be read the seat waits.
 */
export const resolveSeatPlace = async (seat: ISeatTab, sessionName: string | null, deps: ISeatPlaceDeps): Promise<{ host: string | null; cwd: string | null }> => {
  let tab: ITab | null = null;
  let layoutError: unknown = null;
  if (sessionName) {
    try {
      tab = await deps.findTab(sessionName, seat.workspaceId);
    } catch (err) {
      layoutError = err;
    }
  }
  let host: string | null;
  if (seat.host !== undefined) host = seat.host;
  else if (tab) host = tab.host ?? null;
  else {
    const why = layoutError instanceof Error ? layoutError.message : sessionName ? 'its layout does not name it' : 'it has no session';
    throw new SeatHostUnreachable(`the host of seat ${seat.tabName} is not known (${why})`);
  }
  const live = !host && sessionName ? await deps.sessionCwd(sessionName) : null;
  return { host, cwd: live ?? tab?.cwd ?? null };
};

export interface ISeatHostIoDeps {
  runSsh: typeof runSsh;
  runSshBuffer: typeof runSshBuffer;
  runLocal: (args: readonly string[]) => Promise<string>;
}

const realDeps: ISeatHostIoDeps = {
  runSsh,
  runSshBuffer,
  runLocal: async (args) => (await execFileAsync('sh', ['-c', GIT_FACTS_SCRIPT, 'sh', ...args], { timeout: IO_TIMEOUT_MS })).stdout,
};

// A BOM is kept, so the checker refuses it as v2's does (ADR-0036 F6).
const decode = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

const unreachable = (host: string, err: unknown): SeatHostUnreachable =>
  new SeatHostUnreachable(`remote host ${host} did not answer over ssh (${describeRemoteFailure(err)})`);

export const createSeatHostIo = (deps: ISeatHostIoDeps = realDeps) => {
  /**
   * The file as UTF-8 text; throws when it is missing or not UTF-8, `SeatHostUnreachable` when ssh fails or this host's
   * agent side does not answer. On this host the agent side reads the file as the agents' user (S5b2-2d part 7c-4), in
   * one tail of at most AGENT_TAIL_MAX_BYTES from the start: a file over that size is `HandoffTooLarge`, as the checker
   * refuses over 12 KB anyway. A file that got shorter during the read is read once more; short again, it is
   * `HandoffRefused` ("the file changed during the read"), never too large (#217 r1 (3)). The real path must pass the seat's `roots` and the denied folders first (S10 review r1 F1), and
   * the side judges the OPENED descriptor by the same rule (`handoffReadRule`) and never follows a link in the last part,
   * so a link or a swapped folder never brings another file's text into the seat. A PMUX_AGENT_USER that names no user
   * refuses the read before the agent side is asked.
   */
  const readFile = async (host: string | null, file: string, roots: readonly string[]): Promise<string> => {
    if (!host) {
      if (!path.isAbsolute(file) || (await agentUid()) === null) throw new PathConfinementError('outside-root', roots[0] ?? '');
      const target = path.resolve(/* turbopackIgnore: true */ file);
      return onAgentSide(target, async () => {
        const rule = await handoffReadRule(await agentRealOfDeepest(target), roots);
        if (!rule) throw new PathConfinementError('outside-root', roots[0] ?? '');
        const readWhole = () => agentSide().files.tail(target, { offset: 0, maxBytes: AGENT_TAIL_MAX_BYTES, rule });
        let read = await readWhole();
        if (read.size > AGENT_TAIL_MAX_BYTES) throw new HandoffTooLarge(AGENT_TAIL_MAX_BYTES);
        // A file that got shorter during the read (#217 r1 (3)) is read once more; short again, it is no handoff yet.
        if (read.end < read.size) read = await readWhole();
        if (read.size > AGENT_TAIL_MAX_BYTES) throw new HandoffTooLarge(AGENT_TAIL_MAX_BYTES);
        if (read.end < read.size) throw new HandoffRefused('the file changed during the read');
        return decode(read.data);
      });
    }
    // A remote file is judged on its normalized path: the server cannot resolve links on the other host.
    if (await handoffRefusal(file, roots, true)) throw new PathConfinementError('outside-root', roots[0] ?? '');
    let bytes: Buffer;
    try {
      // One byte past the cap tells a file that is too long from one that fits, and never fills the buffer.
      bytes = await deps.runSshBuffer(host, `head -c ${MAX_FILE_BYTES + 1} -- ${shQuote(file)}`, { timeoutMs: IO_TIMEOUT_MS, maxBytes: MAX_FILE_BYTES + 1 });
    } catch (err) {
      // A full buffer is the file's size, not the network (review r1 F4).
      if ((err as { code?: unknown } | null)?.code === MAX_BUFFER) throw new HandoffTooLarge();
      if (isSshFailure(err)) throw unreachable(host, err);
      throw new Error(`${file} cannot be read on ${host} (${describeRemoteFailure(err)})`);
    }
    if (bytes.length > MAX_FILE_BYTES) throw new HandoffTooLarge();
    return decode(bytes);
  };

  /**
   * Written whole or not at all: a temporary file beside it, then a rename. On this host the file must pass
   * `isLocalHandoffAllowed` on real paths before the folder is made (S10 review r1 F1); the real path of its folder is the
   * agents' user's (S5b2-2d part 7c-4). The temporary file has a random name and is made by the agent side's
   * `createConfined` (`O_EXCL | O_NOFOLLOW`), and its OPENED descriptor must pass the same rule (`handoffCreateRule`)
   * before a byte is written (r2 B). The rename replaces a link in the last part, never follows it. An agent side that
   * does not answer is `SeatHostUnreachable` (`onAgentSide`).
   */
  const writeFile = async (host: string | null, file: string, content: string, roots: readonly string[]): Promise<void> => {
    if (!host) {
      if (!path.isAbsolute(file)) throw new PathConfinementError('outside-root', roots[0] ?? '');
      const target = path.resolve(/* turbopackIgnore: true */ file);
      return onAgentSide(target, async () => {
        const folder = path.dirname(target);
        const realTarget = path.join(/* turbopackIgnore: true */ await agentRealOfDeepest(folder), path.basename(target));
        if (!(await isLocalHandoffAllowed(realTarget, roots))) throw new PathConfinementError('outside-root', roots[0] ?? '');
        const files = agentSide().files;
        await files.mkdir(folder, { recursive: true });
        const temporary = path.join(/* turbopackIgnore: true */ folder, `.${path.basename(target)}.${randomBytes(8).toString('hex')}.tmp`);
        await files.createConfined(temporary, content, await handoffCreateRule(roots));
        try {
          await files.rename(temporary, target);
        } catch (err) {
          await files.rm(temporary, { force: true }).catch(() => undefined);
          throw err;
        }
      });
    }
    if (await handoffRefusal(file, roots, true)) throw new PathConfinementError('outside-root', roots[0] ?? '');
    const target = shQuote(file);
    try {
      await deps.runSsh(host, `umask 077; mkdir -p -- "$(dirname -- ${target})" && cat > ${target}.tmp.$$ && mv -f -- ${target}.tmp.$$ ${target}`,
        { timeoutMs: IO_TIMEOUT_MS, input: content });
    } catch (err) {
      if (isSshFailure(err)) throw unreachable(host, err);
      throw new Error(`${file} cannot be written on ${host} (${describeRemoteFailure(err)})`);
    }
  };

  const gitFacts = async (host: string | null, cwd: string | null, expectedHead: string | null): Promise<IGitFacts> => {
    const args = [cwd ?? '', expectedHead ?? ''];
    if (!host) return { ...parseGitFacts(await deps.runLocal(args), cwd), host: null };
    try {
      const { stdout } = await deps.runSsh(host, `sh -s -- ${args.map(shQuote).join(' ')}`, { timeoutMs: IO_TIMEOUT_MS, input: GIT_FACTS_SCRIPT });
      return { ...parseGitFacts(stdout, cwd), host };
    } catch (err) {
      if (isSshFailure(err)) throw unreachable(host, err);
      throw new Error(`git facts on ${host} failed (${describeRemoteFailure(err)})`);
    }
  };

  /**
   * The checkpoint as a plain file beside the handoff and, with `restoreHandoff`, the handoff written back when it is
   * missing or differs from the checkpoint's. Answers whether the handoff was written.
   */
  const placeCheckpoint = async (
    host: string | null, checkpoint: IRotationCheckpoint, restoreHandoff: boolean, roots: readonly string[],
  ): Promise<{ restored: boolean }> => {
    await writeFile(host, checkpointCopyPath(checkpoint.handoffPath), `${JSON.stringify(checkpoint, null, 2)}\n`, roots);
    if (!restoreHandoff) return { restored: false };
    let current: string | null;
    try {
      current = await readFile(host, checkpoint.handoffPath, roots);
    } catch (err) {
      if (err instanceof SeatHostUnreachable) throw err;
      current = null;
    }
    if (current !== null && sha256(current) === checkpoint.handoffDigest) return { restored: false };
    await writeFile(host, checkpoint.handoffPath, checkpoint.handoffText, roots);
    return { restored: true };
  };

  return { readFile, writeFile, gitFacts, placeCheckpoint };
};

export type TSeatHostIo = ReturnType<typeof createSeatHostIo>;
